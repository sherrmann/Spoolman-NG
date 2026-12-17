"""Helper functions for interacting with spool database objects."""

import hashlib
import json
import logging
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal
from typing import Any
from uuid import uuid4

import sqlalchemy
from sqlalchemy import ColumnElement, Numeric, case, func
from sqlalchemy.exc import NoResultFound
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import ColumnProperty, contains_eager, joinedload, lazyload, selectinload
from sqlalchemy.sql.functions import coalesce

from spoolman import env
from spoolman.api.v1.models import (
    MAX_SAFE_INTEGER,
    EventType,
    Spool,
    SpoolEvent,
    SpoolGroupPreviewFilament,
    SpoolGroupPreviewSpool,
    SpoolPackaging,
    SpoolType,
    _normalize_stored_color_hex,
    _normalize_stored_multi_color_hexes,
)
from spoolman.database import filament, models, printer
from spoolman.database.extra_field_query import (
    ExtraFieldJoin,
    apply_extra_field_filters_and_sort,
    apply_spool_related_extra_filters,
    extra_field_join,
    extra_field_sort_expr,
    extra_field_value_text,
)
from spoolman.database.utils import (
    LIKE_ESCAPE,
    SortOrder,
    add_where_clause_int,
    add_where_clause_int_opt,
    add_where_clause_str,
    add_where_clause_str_opt,
    any_of,
    escape_like,
    order_by_clauses,
    order_by_expression,
    parse_nested_field,
    split_filter_values,
    utc_now,
    utc_timezone_naive,
)
from spoolman.exceptions import (
    ItemCreateError,
    ItemNotFoundError,
    SpoolMeasureError,
    SpoolTransferConflictError,
    SpoolUsageChangedError,
)
from spoolman.extra_field_registry import EXTRA_FIELD_PREFIX, EntityType, ExtraField, ExtraFieldType, get_extra_fields
from spoolman.math import weight_from_length
from spoolman.tags import normalize_uid
from spoolman.ws import websocket_manager

logger = logging.getLogger(__name__)

# Weights are rounded to 6 decimal places (1 microgram) wherever they're written, to strip float64
# representation noise (e.g. 0.30000000000000004 from summing 0.1 + 0.2) without discarding real
# sub-gram increments — a slicer can legitimately report ~0.03 g per layer, which is still six
# orders of magnitude above this floor (#377).
WEIGHT_ROUND_DECIMALS = 6

# The SQL type every rounded weight expression carries. 18 total digits leaves 12 for the integer
# part — orders of magnitude more than any real spool weight in grams — with WEIGHT_ROUND_DECIMALS
# digits after the point. Shared by _round6 and by the zero-clamp literal in
# _used_weight_after_refill so that both branches of that CASE have the same type (see _round6).
WEIGHT_NUMERIC = Numeric(18, WEIGHT_ROUND_DECIMALS)


def _round6(expr: sqlalchemy.ColumnElement[float]) -> sqlalchemy.ColumnElement[float]:
    """Round a float SQL expression to WEIGHT_ROUND_DECIMALS places, portable across dialects.

    PostgreSQL (and CockroachDB, which follows PostgreSQL semantics here) has no two-argument
    ``round(double precision, integer)`` overload — only ``round(numeric, integer)`` — so a bare
    ``func.round(expr, 6)`` compiles and passes on SQLite/MySQL/MariaDB, then fails on
    PostgreSQL/CockroachDB with "function round(double precision, integer) does not exist". This
    codebase already hit this exact class of non-portable-two-argument-function bug once with
    ``func.max`` (see location.py's ``get_weight_aggregates``); the fix is the same idea — cast to
    Numeric first, so ``round`` resolves to the two-argument overload on every backend.

    The value this returns is therefore NUMERIC-typed, not double precision, and there is
    deliberately no cast back to Float. Where the rounded value is assigned straight to the column
    (``UPDATE ... SET used_weight = round(...)`` — the consumption path in use_weight_safe) that
    outer cast really is redundant: the assignment coerces to the column's type on every backend
    anyway, and on MySQL/MariaDB ``CAST(... AS FLOAT)`` isn't supported at all, so SQLAlchemy drops
    it from the compiled SQL and emits a warning for nothing.

    It is *not* redundant when the rounded value sits inside a ``CASE`` alongside another branch,
    which is what the refill path in _used_weight_after_refill builds. CockroachDB requires every
    branch of a ``CASE`` to resolve to the same type and rejects a mixed NUMERIC/FLOAT8 one outright
    ("incompatible value type: expected $5::FLOAT8 to be of type decimal, found type float");
    PostgreSQL, SQLite and MySQL/MariaDB all accept the mismatch, so only the CockroachDB leg of the
    integration matrix ever catches it. Rather than reintroduce the outer cast (and the MySQL
    warning) purely to reconcile the branches, _used_weight_after_refill casts its zero-clamp
    literal to WEIGHT_NUMERIC so both branches agree at the source — do not "simplify" that cast
    away. tests/test_spool_weight_sql_types.py guards both halves of this.
    """
    numeric_expr = sqlalchemy.cast(expr, WEIGHT_NUMERIC)
    return func.round(numeric_expr, WEIGHT_ROUND_DECIMALS)


def _used_weight_after_refill(weight: float) -> sqlalchemy.ColumnElement[float]:
    """Build the used_weight expression for a refill (``weight < 0``), clamped at zero.

    Both branches are deliberately WEIGHT_NUMERIC-typed: the rounded one because _round6 produces
    NUMERIC, the zero-clamp because CockroachDB rejects a ``CASE`` whose branches disagree on type.
    See _round6's docstring for the full reasoning.
    """
    new_used_weight = models.Spool.used_weight + weight
    return case(
        (new_used_weight >= 0.0, _round6(new_used_weight)),
        else_=sqlalchemy.cast(0.0, WEIGHT_NUMERIC),  # Set used_weight to 0 if the result would be negative
    )


async def build(
    *,
    db: AsyncSession,
    filament_id: int,
    remaining_weight: float | None = None,
    initial_weight: float | None = None,
    spool_weight: float | None = None,
    used_weight: float | None = None,
    first_used: datetime | None = None,
    last_used: datetime | None = None,
    price: float | None = None,
    location: str | None = None,
    printer_id: int | None = None,
    article_number: str | None = None,
    spool_type: SpoolType | None = None,
    unmounted_refill: bool | None = None,
    reusable_spool: bool | None = None,
    lot_nr: str | None = None,
    comment: str | None = None,
    archived: bool = False,
    diameter: float | None = None,
    extra: dict[str, str] | None = None,
) -> models.Spool:
    """Build a spool and stage it in the session, WITHOUT committing or notifying.

    This is the object-construction half of :func:`create`: it validates the filament (and optional
    printer) FKs, derives the weights and adds the row to the session. The caller owns the commit and
    the ADDED websocket event. :func:`create` does both for the single-spool case; the order arrival
    flow (#322) stages several spools together with the order-line mutations and commits them as one
    transaction, so a mid-way failure can't leave lines arrived with only some of their spools.
    """
    filament_item = await filament.get_by_id(db, filament_id)

    # #75: validate the optional printer assignment (no DB-level FK), so a bad id is a clean 404.
    # Assign the loaded object (not the raw id) so the printer relationship is populated for the
    # post-commit spool_changed payload without an async lazy-load.
    printer_item = await printer.get_by_id(db, printer_id) if printer_id is not None else None

    # Set spool_weight to spool_weight if spool_weight is not null and spool_weight not provided
    if spool_weight is None and filament_item.spool_weight is not None:
        spool_weight = filament_item.spool_weight

    # Calculate initial_weight if not provided
    if initial_weight is None and filament_item.weight is not None:
        initial_weight = filament_item.weight

    if used_weight is None:
        if remaining_weight is not None:
            if initial_weight is None or initial_weight == 0:
                raise ItemCreateError(
                    "remaining_weight can only be used if the initial_weight is "
                    "defined or the filament has a weight set.",
                )
            used_weight = max(initial_weight - remaining_weight, 0)
        else:
            used_weight = 0

    # Strip float64 representation noise regardless of which branch above set used_weight —
    # including a caller-supplied value, which can carry the same noise (#377).
    used_weight = round(used_weight, WEIGHT_ROUND_DECIMALS)

    # Convert datetime values to UTC and remove timezone info
    if first_used is not None:
        first_used = utc_timezone_naive(first_used)
    if last_used is not None:
        last_used = utc_timezone_naive(last_used)

    spool = models.Spool(
        filament=filament_item,
        registered=utc_now().replace(microsecond=0),
        initial_weight=initial_weight,
        spool_weight=spool_weight,
        used_weight=used_weight,
        price=price,
        first_used=first_used,
        last_used=last_used,
        location=location,
        article_number=article_number,
        spool_type=spool_type.value if spool_type is not None else None,
        unmounted_refill=unmounted_refill,
        reusable_spool=reusable_spool,
        lot_nr=lot_nr,
        comment=comment,
        archived=archived,
        diameter=diameter,
        printer=printer_item,
        extra=[models.SpoolField(key=k, value=v) for k, v in (extra or {}).items()],
        # Explicitly populated (even empty), not left unset: an unset relationship on a
        # freshly-constructed object stays a pending lazy-load rather than an already-loaded
        # empty collection, and accessing it from the async post-commit path (spool_changed's
        # Spool.from_db) would raise MissingGreenlet instead of a lazy DB round trip.
        tags=[],
    )
    db.add(spool)
    return spool


async def create(
    *,
    db: AsyncSession,
    filament_id: int,
    remaining_weight: float | None = None,
    initial_weight: float | None = None,
    spool_weight: float | None = None,
    used_weight: float | None = None,
    measured_weight: float | None = None,
    first_used: datetime | None = None,
    last_used: datetime | None = None,
    price: float | None = None,
    location: str | None = None,
    printer_id: int | None = None,
    article_number: str | None = None,
    spool_type: SpoolType | None = None,
    unmounted_refill: bool | None = None,
    reusable_spool: bool | None = None,
    lot_nr: str | None = None,
    comment: str | None = None,
    archived: bool = False,
    diameter: float | None = None,
    extra: dict[str, str] | None = None,
) -> models.Spool:
    """Add a spool and record any initial scale reading in the same transaction."""
    spool = await build(
        db=db,
        filament_id=filament_id,
        remaining_weight=remaining_weight,
        initial_weight=initial_weight,
        spool_weight=spool_weight,
        used_weight=used_weight,
        first_used=first_used,
        last_used=last_used,
        price=price,
        location=location,
        printer_id=printer_id,
        article_number=article_number,
        spool_type=spool_type,
        unmounted_refill=unmounted_refill,
        reusable_spool=reusable_spool,
        lot_nr=lot_nr,
        comment=comment,
        archived=archived,
        diameter=diameter,
        extra=extra,
    )
    if measured_weight is not None:
        vendor = spool.filament.vendor
        tare = _resolve_tare(
            spool.spool_weight,
            spool.filament.spool_weight,
            vendor.empty_spool_weight if vendor else None,
        )
        net_weight = max(measured_weight - (tare or 0.0), 0.0)
        initial_weight = spool.initial_weight or spool.filament.weight or 0.0
        spool.initial_weight = max(initial_weight, net_weight)
        spool.used_weight = round(spool.initial_weight - net_weight, WEIGHT_ROUND_DECIMALS)
        await db.flush()
        # This reading establishes the starting weight. The filament was used before registration.
        _record_usage_event(db, spool.id, "measure", 0.0, measured_weight=measured_weight)
    await db.commit()
    await spool_changed(spool, EventType.ADDED)
    return spool


async def get_by_id(
    db: AsyncSession, spool_id: int, *, lock_weight: bool = False, for_response: bool = False
) -> models.Spool:
    """Get a spool object from the database by the unique ID."""
    if lock_weight:
        await _lock_sqlite_spool(db, spool_id)
        # Lock only the spool, then load its relationships separately. PostgreSQL does not
        # permit FOR UPDATE over the nullable side of a join.
        spool = await db.scalar(
            sqlalchemy.select(models.Spool)
            .options(selectinload("*"))
            .where(models.Spool.id == sqlalchemy.bindparam("spool_id", spool_id, type_=sqlalchemy.BigInteger))
            .with_for_update()
            .execution_options(populate_existing=True)
        )
    elif for_response:
        # Spool.from_db includes the filament and printer, but joining the filament's
        # calibration sessions and steps multiplies rows for data the endpoint never returns.
        spool = await db.get(
            models.Spool,
            spool_id,
            options=[
                lazyload("*"),
                joinedload(models.Spool.filament).options(
                    joinedload(models.Filament.vendor).joinedload(models.Vendor.extra),
                    joinedload(models.Filament.extra),
                    joinedload(models.Filament.tags),
                ),
                joinedload(models.Spool.printer).joinedload(models.Printer.extra),
                joinedload(models.Spool.extra),
                joinedload(models.Spool.tags),
            ],
        )
    else:
        spool = await db.get(models.Spool, spool_id, options=[joinedload("*")])
    if spool is None:
        raise ItemNotFoundError(f"No spool with ID {spool_id} found.")
    return spool


async def find_packaging(db: AsyncSession, article_number: str) -> SpoolPackaging | None:
    """Resolve a scanned package without guessing between conflicting filaments or spool materials."""
    catalogue_ids = set(
        await db.scalars(sqlalchemy.select(models.Filament.id).where(models.Filament.article_number == article_number))
    )
    variants = (
        await db.execute(
            sqlalchemy.select(models.Spool.filament_id, models.Spool.spool_type)
            .join(models.Spool.filament)
            .where(coalesce(models.Spool.article_number, models.Filament.article_number) == article_number)
            .distinct()
        )
    ).all()
    filament_ids = catalogue_ids | {row.filament_id for row in variants}
    if not filament_ids:
        return None
    if len(filament_ids) > 1:
        return SpoolPackaging(article_number=article_number)

    filament_id = filament_ids.pop()
    materials = {row.spool_type for row in variants}
    material = materials.pop() if len(materials) == 1 else None
    return SpoolPackaging(
        filament_id=filament_id,
        article_number=None if filament_id in catalogue_ids else article_number,
        spool_type=SpoolType(material) if material is not None else None,
    )


# SQLite can reject a long OR nested in the catalogue subquery even when the original
# flat expression fits. Keep the subquery for short searches and the original query
# shape and alternative limit for longer ones.
_SQLITE_CATALOG_SEARCH_TERMS = 16


def _build_search_filters(search: str) -> list[ColumnElement[bool]]:
    """Build exact or fuzzy match alternatives across spool and catalogue fields (#51)."""
    catalog_fields = (models.Vendor.name, models.Filament.name, models.Filament.material)
    spool_fields = (
        coalesce(models.Spool.article_number, models.Filament.article_number),
        models.Spool.comment,
        models.Spool.lot_nr,
        models.Spool.location,
    )
    catalog_conditions: list[ColumnElement[bool]] = []
    search_conditions: list[ColumnElement[bool]] = []
    terms = [term for term in split_filter_values(search) if term]
    sqlite = env.get_database_type() in (None, env.DatabaseType.SQLITE)
    use_flat_search = sqlite and len(terms) > _SQLITE_CATALOG_SEARCH_TERMS
    catalog_target = search_conditions if use_flat_search else catalog_conditions
    for value_part in terms:
        if value_part[0] == '"' and value_part[-1] == '"':
            exact_value = value_part[1:-1]
            catalog_target.extend(field == exact_value for field in catalog_fields)
            search_conditions.extend(field == exact_value for field in spool_fields)
            if exact_value.lstrip("-").isdigit():
                search_conditions.append(models.Spool.id == int(exact_value))
        else:
            # Wildcards in value_part are escaped, so a search of "%" looks for a literal
            # percent sign instead of matching every row.
            fuzzy_value = f"%{escape_like(value_part)}%"
            catalog_target.extend(field.ilike(fuzzy_value, escape=LIKE_ESCAPE) for field in catalog_fields)
            search_conditions.extend(field.ilike(fuzzy_value, escape=LIKE_ESCAPE) for field in spool_fields)
            # A numeric ID contains no ASCII letters. Preserve SQLite's long-search expression
            # budget and its treatment of embedded NULs in LIKE patterns.
            skip_id_match = (
                sqlite
                and not use_flat_search
                and "\x00" not in value_part
                and any(char.isascii() and char.isalpha() for char in value_part)
            )
            if not skip_id_match:
                search_conditions.append(
                    sqlalchemy.cast(models.Spool.id, sqlalchemy.String).ilike(fuzzy_value, escape=LIKE_ESCAPE)
                )

    if catalog_conditions:
        # A filament's catalogue fields apply to every spool of it. Find matching filament IDs
        # independently so the database can evaluate those terms once per filament (#300).
        matching_filaments = (
            sqlalchemy.select(models.Filament.id)
            .outerjoin(models.Filament.vendor)
            .where(any_of(catalog_conditions, "search"))
            .correlate(None)
        )
        search_conditions.insert(0, models.Spool.filament_id.in_(matching_filaments))

    return search_conditions


def _apply_mount_filters(
    stmt: sqlalchemy.Select, *, unmounted_refill: bool | None, reusable_spool: bool | None
) -> sqlalchemy.Select:
    """Apply the same nullable indicator semantics to rows, counts and previews."""
    for column, value in (
        (models.Spool.unmounted_refill, unmounted_refill),
        (models.Spool.reusable_spool, reusable_spool),
    ):
        if value is not None:
            stmt = stmt.where(column.is_(value))
    return stmt


async def find(  # noqa: C901, PLR0912, PLR0915
    *,
    db: AsyncSession,
    search: str | None = None,
    remaining_weight_range: tuple[float | None, float | None] | None = None,
    article_number: str | None = None,
    filament_name: str | None = None,
    filament_id: int | Sequence[int] | None = None,
    filament_material: str | None = None,
    filament_multi_color_direction: str | None = None,
    vendor_name: str | None = None,
    vendor_id: int | Sequence[int] | None = None,
    location: str | None = None,
    lot_nr: str | None = None,
    tag: str | None = None,
    unmounted_refill: bool | None = None,
    reusable_spool: bool | None = None,
    allow_archived: bool = False,
    archived: bool | None = None,
    extra_field_filters: dict[str, str] | None = None,
    sort_by: dict[str, SortOrder] | None = None,
    limit: int | None = None,
    offset: int = 0,
) -> tuple[list[models.Spool], int]:
    """Find a list of spool objects by search criteria.

    Sort by a field by passing a dict with the field name as key and the sort order as value.
    The field name can contain nested fields, e.g. filament.name.

    Returns a tuple containing the list of items and the total count of matching items.
    """
    stmt = (
        sqlalchemy.select(models.Spool)
        .join(models.Spool.filament, isouter=True)
        .join(models.Filament.vendor, isouter=True)
        .options(
            contains_eager(models.Spool.filament).contains_eager(models.Filament.vendor),
            # Eager-load the optional printer (#75) so the list's Spool.from_db doesn't lazy-load it,
            # and its extra fields by IN query, for the same reason as the collections below.
            joinedload(models.Spool.printer).selectinload(models.Printer.extra),
            # The extra-field collections are joined by default (models.py). Joined here they
            # multiply: each spool came back once per spool extra x filament extra x vendor
            # extra, 27 rows with three of each, which made listing and exporting thousands of
            # spools slow (#300). One IN query per collection returns the same objects.
            selectinload(models.Spool.extra),
            contains_eager(models.Spool.filament).selectinload(models.Filament.extra),
            contains_eager(models.Spool.filament)
            .contains_eager(models.Filament.vendor)
            .selectinload(models.Vendor.extra),
        )
    )

    if tag is not None:
        # An inner join rather than a subquery, so the list query and the count query stay in
        # sync automatically: they share this statement. `uid` is unique, so at most one tag row
        # can match and the join cannot multiply result rows -- which is why the contains_eager
        # chain for filament/vendor above is unaffected.
        #
        # The join condition also does the filtering: a tag that points at something other than a
        # spool has a null `spool_id`, which matches no spool, so such a UID finds nothing here
        # rather than finding the wrong thing.
        stmt = stmt.join(models.Tag, models.Tag.spool_id == models.Spool.id).where(
            models.Tag.uid == normalize_uid(tag),
        )

    stmt = add_where_clause_int(stmt, models.Spool.filament_id, filament_id)
    stmt = add_where_clause_int_opt(stmt, models.Filament.vendor_id, vendor_id)
    stmt = add_where_clause_str(stmt, models.Vendor.name, vendor_name)
    stmt = add_where_clause_str_opt(stmt, models.Filament.name, filament_name)
    stmt = add_where_clause_str_opt(stmt, models.Filament.material, filament_material)
    stmt = add_where_clause_str_opt(stmt, models.Filament.multi_color_direction, filament_multi_color_direction)
    stmt = add_where_clause_str_opt(stmt, models.Spool.location, location)
    if article_number is not None:
        stmt = stmt.where(coalesce(models.Spool.article_number, models.Filament.article_number) == article_number)
    stmt = add_where_clause_str_opt(stmt, models.Spool.lot_nr, lot_nr)
    stmt = _apply_mount_filters(stmt, unmounted_refill=unmounted_refill, reusable_spool=reusable_spool)

    if search is not None:
        search_conditions = _build_search_filters(search)
        if search_conditions:
            stmt = stmt.where(any_of(search_conditions, "search"))

    remaining_expr = coalesce(models.Spool.initial_weight, models.Filament.weight) - models.Spool.used_weight
    if remaining_weight_range is not None:
        minimum, under = remaining_weight_range
        # Inventory displays an overused spool as zero and an unknown initial weight as null.
        displayed_remaining = sqlalchemy.case((remaining_expr < 0, 0), else_=remaining_expr)
        if minimum is not None:
            stmt = stmt.where(displayed_remaining >= minimum)
        if under is not None:
            stmt = stmt.where(displayed_remaining < under)

    if archived is not None:
        # Explicit archived-state filter: true → only archived, false → only active.
        # Overrides allow_archived, which merely widens the default active-only view.
        if archived:
            stmt = stmt.where(models.Spool.archived.is_(True))
        else:
            stmt = stmt.where(
                sqlalchemy.or_(
                    models.Spool.archived.is_(False),
                    models.Spool.archived.is_(None),
                ),
            )
    elif not allow_archived:
        # Since the archived field is nullable, and default is false, we need to check for both false or null
        stmt = stmt.where(
            sqlalchemy.or_(
                models.Spool.archived.is_(False),
                models.Spool.archived.is_(None),
            ),
        )

    total_count = None

    stmt = await apply_extra_field_filters_and_sort(
        db=db,
        stmt=stmt,
        base_obj=models.Spool,
        entity_type=EntityType.spool,
        extra_field_filters=extra_field_filters,
        sort_by=sort_by,
    )

    if sort_by is not None:
        for fieldstr, order in sort_by.items():
            # Check if this is a custom field sort
            if fieldstr.startswith("extra."):
                continue

            sorts = []
            if fieldstr == "remaining_weight":
                sorts.append(remaining_expr)
            elif fieldstr == "remaining_length":
                # Simplified weight -> length formula. Absolute value is not correct but the proportionality
                # is still kept, which means the sort order is correct. #101: prefer the per-spool diameter
                # override when set (coalesce), matching the from_db length math.
                spool_diameter = coalesce(models.Spool.diameter, models.Filament.diameter)
                sorts.append(
                    (coalesce(models.Spool.initial_weight, models.Filament.weight) - models.Spool.used_weight)
                    / models.Filament.density
                    / (spool_diameter * spool_diameter),
                )
            elif fieldstr == "used_length":
                spool_diameter = coalesce(models.Spool.diameter, models.Filament.diameter)
                sorts.append(
                    models.Spool.used_weight / models.Filament.density / (spool_diameter * spool_diameter),
                )
            elif fieldstr == "filament.combined_name":
                sorts.append(models.Vendor.name)
                sorts.append(models.Filament.name)
            elif fieldstr == "price":
                sorts.append(coalesce(models.Spool.price, models.Filament.price))
            else:
                sorts.append(parse_nested_field(models.Spool, fieldstr))

            stmt = stmt.order_by(*(order_by_expression(f, order) for f in sorts))

    if limit is not None:
        total_count_stmt = stmt.with_only_columns(func.count(), maintain_column_froms=True).order_by(None)
        total_count = (await db.execute(total_count_stmt)).scalar()
        stmt = stmt.offset(offset).limit(limit)

    rows = await db.execute(
        stmt,
        execution_options={"populate_existing": True},
    )
    result = list(rows.unique().scalars().all())
    if total_count is None:
        total_count = len(result)

    return result, total_count


def _used_weight_from_remaining(initial_weight: float | None, remaining_weight: float) -> float:
    """Derive used_weight from a caller-supplied remaining_weight, as used by update()'s PATCH handling."""
    if initial_weight is None:
        raise ItemCreateError("remaining_weight can only be used if initial_weight is set.")
    return max(initial_weight - remaining_weight, 0)


async def _lock_sqlite_spool(db: AsyncSession, spool_id: int) -> None:
    """Serialize a SQLite weight read with writes, where SELECT FOR UPDATE is unavailable."""
    # SQLite has no SELECT FOR UPDATE. Begin its write transaction before reading the weight.
    if db.get_bind().dialect.name == "sqlite":
        await db.execute(
            sqlalchemy.update(models.Spool)
            .where(models.Spool.id == spool_id)
            .values(used_weight=models.Spool.used_weight)
        )


async def _correct_measurement_tare(db: AsyncSession, spool: models.Spool) -> None:
    """Use the latest measurement as the baseline until a manual weight edit supersedes it."""
    event = models.SpoolUsageEvent
    timeline = sqlalchemy.select(event).where(event.spool_id == spool.id)
    anchor = await db.scalar(
        timeline.where(event.event_type.in_(("measure", "update", "reset")))
        .order_by(event.time.desc(), event.id.desc())
        .limit(1)
        .with_for_update()
    )
    if anchor is None or anchor.event_type != "measure" or anchor.measured_weight is None:
        return

    vendor = spool.filament.vendor
    tare = _resolve_tare(spool.spool_weight, spool.filament.spool_weight, vendor.empty_spool_weight if vendor else None)
    net = max(anchor.measured_weight - (tare or 0.0), 0.0)
    initial_weight = spool.initial_weight or spool.filament.weight or 0.0
    if net > initial_weight or spool.initial_weight == 0:
        # A gross measurement can exceed the initial weight, just as it can in measure().
        initial_weight = max(net, initial_weight)
        spool.initial_weight = initial_weight
    used_weight = initial_weight - net

    deltas = await db.scalars(
        sqlalchemy.select(event.delta)
        .where(
            event.spool_id == spool.id,
            event.event_type.in_(("use", "transfer")),
            sqlalchemy.or_(event.time > anchor.time, sqlalchemy.and_(event.time == anchor.time, event.id > anchor.id)),
        )
        .order_by(event.time, event.id)
        .with_for_update()
    )
    for delta in deltas:
        # Replay each recorded adjustment with the same zero floor as a live refill.
        used_weight = round(max(used_weight + delta, 0.0), WEIGHT_ROUND_DECIMALS)
    spool.used_weight = round(used_weight, WEIGHT_ROUND_DECIMALS)


async def _apply_spool_patch(db: AsyncSession, spool: models.Spool, data: dict) -> None:
    """Apply edits to the loaded spool before recording any weight changes."""
    for k, v in data.items():
        if k == "filament_id":
            spool.filament = await filament.get_by_id(db, v)
            # If there is no initial_weight, calculate it from the filament weight
            if spool.initial_weight is None and spool.filament.weight is not None:
                spool.initial_weight = spool.filament.weight

        elif k == "remaining_weight":
            new_used_weight = _used_weight_from_remaining(spool.initial_weight, v)
            # Rounded like every other used_weight write path (#377): the subtraction can carry
            # the same float64 noise as the SQL accumulator in use_weight_safe does.
            spool.used_weight = round(new_used_weight, WEIGHT_ROUND_DECIMALS)
        elif k == "used_weight":
            # A caller can also set used_weight directly (#377): round it the same way.
            spool.used_weight = round(v, WEIGHT_ROUND_DECIMALS)
        elif isinstance(v, datetime):
            setattr(spool, k, utc_timezone_naive(v))
        elif k == "extra":
            extra = v or {}  # `"extra": null` changes nothing, the same as leaving it out
            # Merge semantics (#233): keys present are replaced, a None value deletes the
            # key, keys not mentioned stay. Filaments and vendors merge the same way.
            spool.extra = [f for f in spool.extra if f.key not in extra]
            spool.extra.extend([models.SpoolField(key=k2, value=v2) for k2, v2 in extra.items() if v2 is not None])
        elif k == "printer_id":
            # #75: validate the reassignment (no DB-level FK) and set the relationship object so the
            # post-commit spool_changed payload has it loaded; a null clears the assignment.
            spool.printer = await printer.get_by_id(db, v) if v is not None else None
        else:
            setattr(spool, k, v)


async def update(
    *,
    db: AsyncSession,
    spool_id: int,
    data: dict,
    expected_usage: tuple[float, datetime | None, datetime | None] | None = None,
) -> models.Spool:
    """Update the fields of a spool object."""
    weight_fields = {"spool_weight", "initial_weight", "filament_id", "remaining_weight", "used_weight"}
    spool = await get_by_id(
        db,
        spool_id,
        lock_weight=expected_usage is not None or bool(weight_fields.intersection(data)),
        for_response=True,
    )
    if expected_usage is not None and expected_usage != (spool.used_weight, spool.first_used, spool.last_used):
        raise SpoolUsageChangedError
    used_before = spool.used_weight
    initial_before = spool.initial_weight
    tare_before = spool.spool_weight
    filament_before = spool.filament_id
    await _apply_spool_patch(db, spool, data)
    if (
        "remaining_weight" in data
        or "used_weight" in data
        or spool.initial_weight != initial_before
        or ("filament_id" in data and data["filament_id"] != filament_before)
    ):
        # An explicit absolute weight edit replaces the measurement even when its delta is zero.
        _record_usage_event(db, spool_id, "update", spool.used_weight - used_before)
    elif spool.spool_weight != tare_before:
        await _correct_measurement_tare(db, spool)
        if spool.used_weight != used_before or spool.initial_weight != initial_before:
            _record_usage_event(db, spool_id, "tare", spool.used_weight - used_before)
    await db.commit()
    await spool_changed(spool, EventType.UPDATED)
    return spool


async def edit_recorded_usage(
    *,
    db: AsyncSession,
    spool_id: int,
    weight: float,
    relative: bool,
    expected: tuple[str, float] | None = None,
) -> tuple[float, float, str]:
    """Return the old and persisted used weights and the committed edit's revision."""
    spool = await get_by_id(db, spool_id, lock_weight=True)
    before = spool.used_weight
    if expected is not None:
        usage = models.SpoolUsageEvent
        latest_revision = await db.scalar(
            sqlalchemy.select(usage.undo_revision)
            .where(usage.spool_id == spool_id)
            .order_by(usage.time.desc(), usage.id.desc())
            .limit(1)
            .with_for_update()
        )
        # Also compare the stored weight: an import can change it without adding a history row.
        if (latest_revision, before) != expected:
            raise SpoolUsageChangedError

    after = max(before + weight, 0.0) if relative else max(weight, 0.0)
    if relative:
        initial = spool.initial_weight
        if initial is None and spool.filament is not None:
            initial = spool.filament.weight
        if initial is not None:
            after = min(after, initial)
    await _apply_spool_patch(db, spool, {"used_weight": after})
    # SQLite can reuse IDs after a spool and its history are removed.
    revision = uuid4().hex
    await db.flush()
    await db.refresh(spool, attribute_names=["used_weight"])
    after = spool.used_weight
    _record_usage_event(db, spool_id, "update", after - before, undo_revision=revision)
    await db.commit()
    await spool_changed(spool, EventType.UPDATED)
    return before, after, revision


async def delete(db: AsyncSession, spool_id: int) -> None:
    """Delete a spool object."""
    spool = await get_by_id(db, spool_id)
    # Remove usage events explicitly: SQLite doesn't enforce the FK's ON DELETE CASCADE, and there
    # is no ORM relationship (see models.SpoolUsageEvent) to cascade them. Same transaction as the
    # spool delete. Issue #50.
    await db.execute(
        sqlalchemy.delete(models.SpoolUsageEvent).where(models.SpoolUsageEvent.spool_id == spool_id),
    )
    await db.delete(spool)
    # Commit before notifying so the deletion is durable and visible to subsequent
    # requests; post-commit notification must be the last, infallible step.
    await db.commit()
    await spool_changed(spool, EventType.DELETED)


async def get_usage_events(
    db: AsyncSession,
    spool_id: int,
    limit: int | None = None,
    offset: int = 0,
) -> tuple[list[models.SpoolUsageEvent], int]:
    """Return a spool's usage events, most recent first, with the total count (#50)."""
    base = sqlalchemy.select(models.SpoolUsageEvent).where(models.SpoolUsageEvent.spool_id == spool_id)
    total = (
        await db.execute(
            sqlalchemy.select(func.count()).select_from(base.order_by(None).subquery()),
        )
    ).scalar_one()
    stmt = base.order_by(models.SpoolUsageEvent.time.desc(), models.SpoolUsageEvent.id.desc())
    if limit is not None:
        stmt = stmt.offset(offset).limit(limit)
    rows = await db.execute(stmt)
    return list(rows.scalars().all()), total


async def find_usage_event_by_key(
    db: AsyncSession,
    spool_id: int,
    idempotency_key: str,
    *,
    lock: bool = False,
) -> models.SpoolUsageEvent | None:
    """Return a prior usage event for this spool with the given idempotency key, if any (#60)."""
    stmt = sqlalchemy.select(models.SpoolUsageEvent).where(
        models.SpoolUsageEvent.spool_id == spool_id,
        models.SpoolUsageEvent.idempotency_key == idempotency_key,
    )
    if lock:
        stmt = stmt.with_for_update()
    return (await db.execute(stmt)).scalars().first()


def _record_usage_event(
    db: AsyncSession,
    spool_id: int,
    event_type: str,
    delta: float,
    *,
    measured_weight: float | None = None,
    comment: str | None = None,
    idempotency_key: str | None = None,
    related_spool_id: int | None = None,
    transfer_request_hash: str | None = None,
    undo_revision: str | None = None,
) -> None:
    """Stage a usage-event row in the current session (#50).

    Added — not committed — so it lands in the same transaction as the weight mutation it records.
    `delta` is the change actually applied to used_weight (sign: consumed positive, refilled
    negative), i.e. exactly what use_weight_safe returns.
    """
    db.add(
        models.SpoolUsageEvent(
            spool_id=spool_id,
            time=utc_now().replace(microsecond=0),
            event_type=event_type,
            delta=delta,
            measured_weight=measured_weight,
            comment=comment,
            idempotency_key=idempotency_key,
            related_spool_id=related_spool_id,
            transfer_request_hash=transfer_request_hash,
            undo_revision=undo_revision,
        ),
    )


async def transfer_usage(
    db: AsyncSession,
    source_id: int,
    target_id: int,
    weight: Decimal,
    *,
    idempotency_key: str,
    comment: str | None = None,
) -> tuple[models.Spool, models.Spool, bool]:
    """Move logged use from the source to the target with one inventory transaction."""
    if source_id == target_id:
        raise ItemCreateError("Choose two different spools.")
    request_hash = hashlib.sha256(
        json.dumps([target_id, format(weight.normalize(), "f"), comment]).encode()
    ).hexdigest()

    # A -> B and B -> A must acquire locks in the same order.
    low_id, high_id = sorted((source_id, target_id))
    low = await get_by_id(db, low_id, lock_weight=True)
    high = await get_by_id(db, high_id, lock_weight=True)
    source, target = (low, high) if source_id == low_id else (high, low)
    prior = await find_usage_event_by_key(db, source_id, idempotency_key, lock=True)
    if prior is not None:
        if prior.transfer_request_hash != request_hash:
            raise SpoolTransferConflictError("This idempotency key was already used for a different adjustment.")
        return source, target, True

    grams = float(weight)
    if grams > source.used_weight:
        raise SpoolTransferConflictError("The source spool has less recorded usage than the requested transfer.")

    source_used = round(source.used_weight - grams, WEIGHT_ROUND_DECIMALS)
    target_used = round(target.used_weight + grams, WEIGHT_ROUND_DECIMALS)
    if (
        Decimal(str(grams)) != weight
        or target_used > MAX_SAFE_INTEGER
        or round(source.used_weight - source_used, WEIGHT_ROUND_DECIMALS) != grams
        or round(target_used - target.used_weight, WEIGHT_ROUND_DECIMALS) != grams
    ):
        raise SpoolTransferConflictError("The current spool weights cannot represent this transfer.")
    source.used_weight = source_used
    target.used_weight = target_used
    await db.flush()
    for item, intended in ((source, source_used), (target, target_used)):
        await db.refresh(item, attribute_names=["used_weight"])
        if round(item.used_weight, WEIGHT_ROUND_DECIMALS) != intended:
            # Float precision can differ between databases. Roll back both updates if
            # storage lost any of the requested adjustment.
            await db.rollback()
            raise SpoolTransferConflictError("The database cannot store this transfer at the requested precision.")
    _record_usage_event(
        db,
        source_id,
        "transfer",
        -grams,
        comment=comment,
        idempotency_key=idempotency_key,
        related_spool_id=target_id,
        transfer_request_hash=request_hash,
    )
    _record_usage_event(db, target_id, "transfer", grams, comment=comment, related_spool_id=source_id)
    await db.commit()
    await spool_changed(source, EventType.UPDATED, {"weight_delta": -grams})
    await spool_changed(target, EventType.UPDATED, {"weight_delta": grams})
    return source, target, False


async def use_weight_safe(db: AsyncSession, spool_id: int, weight: float) -> float:
    """Consume filament from a spool by weight in a way that is safe against race conditions.

    Args:
        db (AsyncSession): Database session
        spool_id (int): Spool ID
        weight (float): Filament weight to consume, in grams

    Returns:
        float: The actual change applied to used_weight after clamping at zero. This equals
            ``weight`` unless the result would have gone negative, in which case used_weight is
            clamped to 0 and the returned delta is only what was actually consumed.

    """
    # Consumption (weight >= 0) can never trigger the clamp at zero, so the applied delta always
    # equals the requested weight. Keep this path a single atomic UPDATE with no preceding read:
    # adding a read-before-write here turns concurrent uses into read/write transactions that
    # deadlock (MariaDB) or hit serialization retries (CockroachDB SERIALIZABLE), losing updates.
    # The accumulator is rounded in SQL (see _round6) rather than read back and rounded in Python,
    # for the same reason: rounding here must not turn this into a read-then-write (#377).
    if weight >= 0:
        await db.execute(
            sqlalchemy.update(models.Spool)
            .where(models.Spool.id == spool_id)
            .values(used_weight=_round6(models.Spool.used_weight + weight)),
        )
        return weight

    # Refill (weight < 0) may clamp used_weight at 0, so read the prior value to report the real
    # applied delta. Refills are not part of the high-concurrency hot path.
    await _lock_sqlite_spool(db, spool_id)
    used_before = (
        await db.execute(
            sqlalchemy.select(models.Spool.used_weight).where(models.Spool.id == spool_id).with_for_update()
        )
    ).scalar_one_or_none()
    await db.execute(
        sqlalchemy.update(models.Spool)
        .where(models.Spool.id == spool_id)
        .values(used_weight=_used_weight_after_refill(weight)),
    )
    if used_before is None:
        return weight  # Spool not found; caller's get_by_id will raise ItemNotFoundError.
    return round(max(0.0, used_before + weight), WEIGHT_ROUND_DECIMALS) - used_before


async def use_weight(
    db: AsyncSession,
    spool_id: int,
    weight: float,
    *,
    event_type: str = "use",
    measured_weight: float | None = None,
    comment: str | None = None,
    idempotency_key: str | None = None,
) -> models.Spool:
    """Consume filament from a spool by weight.

    Increases the used_weight attribute of the spool.
    Updates the first_used and last_used attributes where appropriate.
    Records a usage event in the same transaction (#50). measure() passes event_type="measure"
    (plus the gross measured_weight) so the record reflects the real caller rather than "use".

    Args:
        db (AsyncSession): Database session
        spool_id (int): Spool ID
        weight (float): Filament weight to consume, in grams
        event_type (str): Usage event type to record ("use" or, from measure(), "measure").
        measured_weight (float | None): Gross measured weight to store on the event (measure only).
        comment (str | None): Optional comment to record with the event.
        idempotency_key (str | None): Optional key stored with the event to make the call replay-safe.

    Returns:
        models.Spool: Updated spool object

    """
    weight_delta = await use_weight_safe(db, spool_id, weight)

    spool = await get_by_id(db, spool_id)

    if spool.first_used is None:
        spool.first_used = utc_now().replace(microsecond=0)
    spool.last_used = utc_now().replace(microsecond=0)

    _record_usage_event(
        db,
        spool_id,
        event_type,
        weight_delta,
        measured_weight=measured_weight,
        comment=comment,
        idempotency_key=idempotency_key,
    )
    await db.commit()
    await spool_changed(spool, EventType.UPDATED, {"weight_delta": weight_delta})
    return spool


async def use_length(
    db: AsyncSession,
    spool_id: int,
    length: float,
    *,
    comment: str | None = None,
    idempotency_key: str | None = None,
) -> models.Spool:
    """Consume filament from a spool by length.

    Increases the used_weight attribute of the spool.
    Updates the first_used and last_used attributes where appropriate.
    Records a usage event in the same transaction (#50).

    Args:
        db (AsyncSession): Database session
        spool_id (int): Spool ID
        length (float): Length of filament to consume, in mm
        comment (str | None): Optional comment to record with the event.
        idempotency_key (str | None): Optional key stored with the event to make the call replay-safe.

    Returns:
        models.Spool: Updated spool object

    """
    # Get the effective diameter (per-spool override when set, else the filament's — #101) and density.
    result = await db.execute(
        sqlalchemy.select(
            coalesce(models.Spool.diameter, models.Filament.diameter),
            models.Filament.density,
        )
        .join(models.Spool, models.Spool.filament_id == models.Filament.id)
        .where(models.Spool.id == spool_id),
    )
    try:
        filament_info = result.one()
    except NoResultFound as exc:
        raise ItemNotFoundError("Filament not found for spool.") from exc

    # Calculate and use weight
    weight = weight_from_length(
        length=length,
        diameter=filament_info[0],
        density=filament_info[1],
    )
    weight_delta = await use_weight_safe(db, spool_id, weight)

    # Get spool with new weight and update first_used and last_used
    spool = await get_by_id(db, spool_id)

    if spool.first_used is None:
        spool.first_used = utc_now().replace(microsecond=0)
    spool.last_used = utc_now().replace(microsecond=0)

    _record_usage_event(db, spool_id, "use", weight_delta, comment=comment, idempotency_key=idempotency_key)
    await db.commit()
    await spool_changed(spool, EventType.UPDATED, {"weight_delta": weight_delta})
    return spool


def _resolve_tare(spool_tare: float | None, filament_tare: float | None, vendor_tare: float | None) -> float | None:
    """Pick the tare measure() subtracts: the spool's, else the filament's, else the vendor's.

    Each level is taken as stored, 0 included, and only a missing tare walks up to the next. A 0
    is a real value: a refill wound on no spool (upstream 7fbe604cc), or a refill filament, which
    is created with an explicit 0 and must not inherit its vendor's spool. Filament creation
    snapshots the vendor's tare by the same rule.
    """
    if spool_tare is not None:
        return spool_tare
    if filament_tare is not None:
        return filament_tare
    return vendor_tare


async def measure(
    db: AsyncSession,
    spool_id: int,
    weight: float,
    *,
    comment: str | None = None,
    idempotency_key: str | None = None,
) -> models.Spool:
    """Record usage based on current gross weight of spool.

    Increases the used_weight attribute of the spool.
    Updates the first_used and last_used attributes where appropriate.
    The recorded usage event is tagged type="measure" and carries the gross measured weight (#50).

    Args:
        db (AsyncSession): Database session
        spool_id (int): Spool ID
        weight (float): Length of filament to consume, in mm
        comment (str | None): Optional comment to record with the event.
        idempotency_key (str | None): Optional key stored with the event to make the call replay-safe.

    Returns:
        models.Spool: Updated spool object

    """
    await _lock_sqlite_spool(db, spool_id)
    spool_result = await db.execute(
        sqlalchemy.select(models.Spool.initial_weight, models.Spool.used_weight, models.Spool.spool_weight)
        .where(models.Spool.id == spool_id)
        .with_for_update(),
    )

    try:
        spool_info = spool_result.one()
    except NoResultFound as exc:
        raise SpoolMeasureError("Spool not found.") from exc

    initial_weight = spool_info[0]
    spool_weight = spool_info[2]
    if initial_weight is None or initial_weight == 0 or spool_weight is None:
        # Get filament weight and spool_weight, and the vendor's tare as the last resort. The
        # vendor's empty_spool_weight is copied into a filament only when the filament is
        # created, so a tare the vendor gained afterwards never reached filaments that already
        # existed and this used to fall through to zero (upstream #1117). Walking up to the
        # vendor here resolves the tare the same way the create path does.
        result = await db.execute(
            sqlalchemy.select(models.Filament.weight, models.Filament.spool_weight, models.Vendor.empty_spool_weight)
            .join(models.Spool, models.Spool.filament_id == models.Filament.id)
            .outerjoin(models.Vendor, models.Vendor.id == models.Filament.vendor_id)
            .where(models.Spool.id == spool_id),
        )
        try:
            filament_info = result.one()
        except NoResultFound as exc:
            raise ItemNotFoundError("Filament not found for spool.") from exc

        spool_weight = _resolve_tare(spool_weight, filament_info[1], filament_info[2])

        if initial_weight is None or initial_weight == 0:
            initial_weight = filament_info[0] if filament_info[0] is not None else 0

    if initial_weight is None or initial_weight == 0:
        raise SpoolMeasureError("Initial weight is not set.")

    if spool_weight is None:
        # No tare weight on the spool or its filament (#229): treat it as 0, matching the
        # remaining-weight math everywhere else, instead of crashing on None arithmetic.
        spool_weight = 0

    initial_gross_weight = initial_weight + spool_weight

    # if the measurement is greater than the initial weight, set the initial weight to the measurement
    if weight > initial_gross_weight:
        return await reset_initial_weight(
            db,
            spool_id,
            weight - spool_weight,
            event_type="measure",
            measured_weight=weight,
            comment=comment,
            idempotency_key=idempotency_key,
        )

    # Calculate the current net weight
    current_use = initial_gross_weight - spool_info[1]

    # Calculate the weight used since last measure
    weight_to_use = current_use - weight

    # If the measured weight is less than the empty weight, use the rest of the spool
    if (initial_gross_weight - weight_to_use) < spool_weight:
        weight_to_use = current_use - spool_weight

    return await use_weight(
        db,
        spool_id,
        weight_to_use,
        event_type="measure",
        measured_weight=weight,
        comment=comment,
        idempotency_key=idempotency_key,
    )


async def find_locations(
    *,
    db: AsyncSession,
) -> list[str]:
    """Find a list of spool locations by searching for distinct values in the spool table."""
    stmt = sqlalchemy.select(models.Spool.location).distinct()
    rows = await db.execute(stmt)
    return [row[0] for row in rows.all() if row[0] is not None]


async def find_lot_numbers(
    *,
    db: AsyncSession,
) -> list[str]:
    """Find a list of spool lot numbers by searching for distinct values in the spool table."""
    stmt = sqlalchemy.select(models.Spool.lot_nr).distinct()
    rows = await db.execute(stmt)
    return [row[0] for row in rows.all() if row[0] is not None]


async def spool_changed(spool: models.Spool, typ: EventType, delta: dict | None = None) -> None:
    """Notify websocket clients that a spool has changed."""
    try:
        spool = Spool.from_db(spool)
        await websocket_manager.send(
            ("spool", str(spool.id)),
            SpoolEvent(type=typ, resource="spool", date=utc_now(), payload=spool, payload_extras=delta),
        )
    except Exception:
        # Important to have a catch-all here since we don't want to stop the call if this fails.
        logger.exception("Failed to send websocket message")


async def _notify_spools(db: AsyncSession, stmt: sqlalchemy.Select) -> None:
    """Emit a synthetic spool 'updated' event for every spool matched by `stmt` (#130).

    The spool websocket payload embeds its filament (and the filament's vendor), so a spool-only
    subscriber's cached view silently goes stale when that filament or vendor is edited. These
    synthetic events are refresh plumbing so such subscribers re-read the spool; they are not a
    durable contract. Gated on there being at least one spool subscriber and batch-loading the
    affected spools, so an edit costs nothing (one cheap tree check, no query) when nobody listens.
    """
    if not websocket_manager.has_subscribers(("spool",)):
        return
    # Batch-load collections separately so extras and tags do not multiply spool rows.
    result = await db.execute(stmt.options(selectinload("*")))
    for spool in result.unique().scalars().all():
        await spool_changed(spool, EventType.UPDATED)


async def notify_spools_of_filament_change(db: AsyncSession, filament_id: int) -> None:
    """Re-emit spool events for every spool of the given filament (#130)."""
    await _notify_spools(db, sqlalchemy.select(models.Spool).where(models.Spool.filament_id == filament_id))


async def notify_spools_of_vendor_change(db: AsyncSession, vendor_id: int) -> None:
    """Re-emit spool events for every spool whose filament belongs to the given vendor (#130)."""
    await _notify_spools(
        db,
        sqlalchemy.select(models.Spool).where(
            models.Spool.filament_id.in_(
                sqlalchemy.select(models.Filament.id).where(models.Filament.vendor_id == vendor_id),
            ),
        ),
    )


async def reset_initial_weight(
    db: AsyncSession,
    spool_id: int,
    weight: float,
    *,
    event_type: str = "measure",
    measured_weight: float | None = None,
    comment: str | None = None,
    idempotency_key: str | None = None,
) -> models.Spool:
    """Reset inital weight to new weight and used_weight to 0.

    Records a usage event whose delta is the drop in used_weight (used_weight goes to 0). Only
    called from measure() today, hence the "measure" default event type. Issue #50.
    """
    spool = await get_by_id(db, spool_id, lock_weight=True)

    delta = -spool.used_weight
    spool.initial_weight = weight
    spool.used_weight = 0
    _record_usage_event(
        db,
        spool_id,
        event_type,
        delta,
        measured_weight=measured_weight,
        comment=comment,
        idempotency_key=idempotency_key,
    )
    await db.commit()
    await spool_changed(spool, EventType.UPDATED)
    return spool


async def rename_location(
    *,
    db: AsyncSession,
    current_name: str,
    new_name: str,
) -> None:
    """Rename all spools with the current location name to the new name."""
    await db.execute(
        sqlalchemy.update(models.Spool).where(models.Spool.location == current_name).values(location=new_name),
    )
    await db.commit()


# ---------------------------------------------------------------------------------------------
# Spool grouping (GET /spool/group) and field-value rename (PATCH /spool/field/{field}).
# Ported from upstream's spoolman/database/spool.py (find_groups / rename_field_value), adapted to
# this fork's filter surface: no first_used/last_used/registered range filters (none exist
# elsewhere on this fork's spool endpoints yet). filament_multi_color_direction and include_empty
# were added later, because the vendored client sends them. filament/vendor extra
# field filters ARE wired in, via the already-ported apply_spool_related_extra_filters.
# ---------------------------------------------------------------------------------------------

# Mirrors the Spool.location column width, so an over-long rename is a 400 and not a 500.
LOCATION_MAX_LENGTH = 64

# The built-in axes a group_by (or a field rename) can name, and the column each groups on.
GROUP_BY_COLUMNS = {
    "filament": models.Spool.filament_id,
    "vendor": models.Filament.vendor_id,
    "material": models.Filament.material,
    "location": models.Spool.location,
}

# The two axes keyed by an entity id rather than by a value, and the column that names each
# group. The rest (material, location, extra fields) are their own title.
ENTITY_GROUP_BY_TITLES = {
    "filament": models.Filament.name,
    "vendor": models.Vendor.name,
}

# The group key and title of the two axes include_empty can list, which select FROM the entity
# itself (see _entities_with_their_spools_stmt) rather than reading it off the spools.
EMPTY_GROUP_COLUMNS = {
    "filament": (models.Filament.id, models.Filament.name),
    "vendor": (models.Vendor.id, models.Vendor.name),
}

# Extra fields whose value is a single plain string, and which can therefore be grouped on and
# renamed by value. Multi-choice is excluded because its value is a JSON *array*: two spools
# with overlapping-but-unequal selections are neither the same value nor cleanly different
# ones, and there is no single value to match or write.
SINGLE_VALUE_EXTRA_FIELD_TYPES = (ExtraFieldType.text, ExtraFieldType.choice)


def _blank_as_null(col: ColumnElement) -> ColumnElement:
    """Fold an empty string into NULL, so a value-keyed axis has ONE "no value" group.

    A spool with no value for a string field can spell that as NULL or as an empty string, and
    the two are distinct to the database -- left alone they become two groups the client can only
    render as the same "unassigned" one. Filtering already treats both as unset (see
    add_where_clause_str_opt and the empty branch of add_where_clause_extra_field), so grouping
    has to agree or a group's count will not match the spools that group's filter returns.
    """
    return func.nullif(col, "")


def _extra_field_key(spool_fields: Sequence[ExtraField], reference: str) -> str:
    """Resolve an `extra.<key>` reference to its bare key, rejecting fields that can't carry one.

    Shared by grouping and by renaming a value, which need the same guarantee: the field exists,
    and one spool has exactly one plain string in it.
    """
    field_key = reference[len(EXTRA_FIELD_PREFIX) :]
    field = next((f for f in spool_fields if f.key == field_key), None)
    if field is None:
        raise ValueError(f"Unknown spool extra field '{field_key}'.")
    is_multi_choice = field.field_type == ExtraFieldType.choice and field.multi_choice
    if field.field_type not in SINGLE_VALUE_EXTRA_FIELD_TYPES or is_multi_choice:
        raise ValueError(
            f"Spool extra field '{field_key}' does not hold a single plain value. "
            f"Only text and single-choice fields do.",
        )
    return field_key


async def _resolve_group_by(
    db: AsyncSession,
    group_by: str,
) -> tuple[ColumnElement, ColumnElement, ExtraFieldJoin | None]:
    """Resolve a group_by into the column to group on, the column to title groups by, and any join.

    Grouping is either on a built-in column or on one of the spool's extra fields. The latter
    lives in its own table, so it comes with a join the caller has to apply once the SELECT exists.
    """
    if group_by.startswith(EXTRA_FIELD_PREFIX):
        field_key = _extra_field_key(await get_extra_fields(db, EntityType.spool), group_by)
        join = extra_field_join(EntityType.spool, field_key)
        # The value is the group's title as well; there is no separate entity to name it.
        col = _blank_as_null(join.value)
        return col, col, join
    if group_by in ENTITY_GROUP_BY_TITLES:
        # Keyed by entity id, which has no blank spelling; the entity names the group.
        return GROUP_BY_COLUMNS[group_by], ENTITY_GROUP_BY_TITLES[group_by], None
    if group_by in GROUP_BY_COLUMNS:
        # material/location: the value is the group's title, and a blank one is no value.
        col = _blank_as_null(GROUP_BY_COLUMNS[group_by])
        return col, col, None
    raise ValueError(
        f"Invalid group_by field '{group_by}'. Must be one of {sorted(GROUP_BY_COLUMNS)} "
        f"or '{EXTRA_FIELD_PREFIX}<spool extra field key>'.",
    )


@dataclass
class SpoolGroupResult:
    """One aggregated spool group, with the grouped entity hydrated for its header."""

    key: object
    spool_count: int
    in_use_count: int
    total_remaining_weight: float
    last_used: datetime | None
    filament: models.Filament | None
    vendor: models.Vendor | None
    # Only for group_by=vendor: the number of distinct filaments behind the group.
    filament_count: int | None = None
    # Only with `preview` (see find_groups): a few of the group's members, for the list to draw.
    spools: list[SpoolGroupPreviewSpool] | None = None
    filaments: list[SpoolGroupPreviewFilament] | None = None


@dataclass
class SpoolGroupsPage:
    """One page of groups plus the totals over ALL matching groups (before pagination)."""

    groups: list[SpoolGroupResult]
    total_count: int
    # Sums of the per-group aggregates across every matching group, not just this page, so a list
    # can show "N spools, X g" for the whole result without fetching it.
    total_spools: int
    total_remaining_weight: float


# How many members a group's `preview` carries. The list draws a row of pips / swatches per group,
# and a few are enough to recognise the group by; the full set is one spool/filament search away.
# Capped in Python after one query rather than in SQL, which would need a window function.
PREVIEW_SPOOL_LIMIT = 5
PREVIEW_FILAMENT_LIMIT = 4


def _axis_columns(group_by: str) -> tuple[ColumnElement, ...]:
    """Extra columns only some axes select, so every other axis' SQL stays exactly as it was."""
    if group_by == "vendor":
        return (func.count(sqlalchemy.distinct(models.Filament.id)).label("filament_count"),)
    return ()


def _group_aggregates() -> tuple[ColumnElement, ColumnElement, ColumnElement, ColumnElement]:
    """Build the four per-group aggregates as SQL expressions.

    Mirrors the remaining-weight formula used by Spool.from_db (including its max(..., 0) clamp,
    so an over-used spool contributes 0 rather than a negative number) so the group total agrees
    with what a client would compute by summing the individual spools itself.
    """
    remaining_expr = coalesce(
        coalesce(models.Spool.initial_weight, models.Filament.weight) - models.Spool.used_weight,
        0.0,
    )
    remaining_expr = case((remaining_expr < 0, 0.0), else_=remaining_expr)
    return (
        # COUNT of the spool's id, not COUNT(*): the row an empty group is made of (include_empty)
        # has a filament but no spool, and counting rows would score that phantom as one spool.
        func.count(models.Spool.id).label("spool_count"),
        func.count(case((models.Spool.used_weight > 0, models.Spool.id))).label("in_use_count"),
        # Rounded like every other weight expression in this file: summing floats across a
        # group accumulates error, so an exact 1700 g can surface as 1699.9999999999998. Only
        # the outermost sum is wrapped -- both coalesce branches above stay float, so no CASE
        # or COALESCE ends up with one NUMERIC and one FLOAT8 branch, which CockroachDB
        # rejects outright. See _round6's docstring.
        _round6(coalesce(func.sum(remaining_expr), 0.0)).label("total_remaining_weight"),
        # Named apart from the `last_used` filter parameter: this is the group's aggregate.
        func.max(models.Spool.last_used).label("last_used"),
    )


def _not_archived() -> ColumnElement:
    """Match spools that are not archived.

    `archived` is nullable with a default of false, so "not archived" means false OR null. Shared
    because it lands in two places: a WHERE for the spool-driven group query, and the JOIN
    condition of the filament-driven one behind include_empty (see find_groups).
    """
    return sqlalchemy.or_(models.Spool.archived.is_(False), models.Spool.archived.is_(None))


def _apply_group_filament_filters(
    stmt: sqlalchemy.Select,
    *,
    filament_id_column: ColumnElement,
    vendor_id_column: ColumnElement = models.Filament.vendor_id,
    filament_name: str | None,
    filament_id: int | Sequence[int] | None,
    filament_material: str | None,
    filament_multi_color_direction: str | None,
    vendor_name: str | None,
    vendor_id: int | Sequence[int] | None,
) -> sqlalchemy.Select:
    """Apply the group filters that describe the FILAMENT, whatever the query selects from.

    These are the conditions a filament can answer with no spool involved, which is what the
    include_empty query needs. `filament_id_column` is Spool.filament_id when selecting spools
    and Filament.id when selecting filaments. `vendor_id_column` likewise: the vendor-listing query
    selects FROM Vendor, where a vendor with no filaments has a NULL Filament.vendor_id, so a
    `vendor.id` filter must test Vendor.id there or it would drop the very manufacturers that mode
    exists to list. Assumes Filament and Vendor are already joined.
    """
    stmt = add_where_clause_int(stmt, filament_id_column, filament_id)
    stmt = add_where_clause_int_opt(stmt, vendor_id_column, vendor_id)
    stmt = add_where_clause_str(stmt, models.Vendor.name, vendor_name)
    stmt = add_where_clause_str_opt(stmt, models.Filament.name, filament_name)
    stmt = add_where_clause_str_opt(stmt, models.Filament.material, filament_material)
    return add_where_clause_str_opt(stmt, models.Filament.multi_color_direction, filament_multi_color_direction)


def _apply_group_filters(
    stmt: sqlalchemy.Select,
    *,
    filament_name: str | None,
    filament_id: int | Sequence[int] | None,
    filament_material: str | None,
    filament_multi_color_direction: str | None,
    vendor_name: str | None,
    vendor_id: int | Sequence[int] | None,
    location: str | None,
    lot_nr: str | None,
    unmounted_refill: bool | None,
    reusable_spool: bool | None,
    allow_archived: bool,
) -> sqlalchemy.Select:
    """Join spool -> filament -> vendor and apply the filters find_groups shares with find().

    A private, find_groups-only helper -- find() inlines these same joins and where clauses
    itself, and is left untouched (see this port's additive-only constraint) rather than being
    refactored to share this builder.
    """
    stmt = stmt.join(models.Spool.filament, isouter=True).join(models.Filament.vendor, isouter=True)
    stmt = _apply_group_filament_filters(
        stmt,
        filament_id_column=models.Spool.filament_id,
        filament_name=filament_name,
        filament_id=filament_id,
        filament_material=filament_material,
        filament_multi_color_direction=filament_multi_color_direction,
        vendor_name=vendor_name,
        vendor_id=vendor_id,
    )
    stmt = add_where_clause_str_opt(stmt, models.Spool.location, location)
    stmt = add_where_clause_str_opt(stmt, models.Spool.lot_nr, lot_nr)
    stmt = _apply_mount_filters(stmt, unmounted_refill=unmounted_refill, reusable_spool=reusable_spool)
    if not allow_archived:
        stmt = stmt.where(_not_archived())
    return stmt


def _reject_spool_scoped_filters(
    group_by: str,
    *,
    location: str | None,
    lot_nr: str | None,
    unmounted_refill: bool | None,
    reusable_spool: bool | None,
    extra_field_filters: dict[str, str] | None,
) -> None:
    """Refuse an include_empty query on an unsupported axis or with filters on the spools themselves.

    "Which of these filaments are on Shelf A" has no answer for a filament that is nowhere: the
    filter would either drop every empty group (making the flag a no-op) or return the whole
    catalogue as empty. Both are worse than saying so, and the same holds for a manufacturer.
    The Svelte client never sends the flag together with such a filter.
    """
    if group_by not in EMPTY_GROUP_COLUMNS:
        raise ValueError(
            f"include_empty is only supported when grouping by filament or vendor, not by '{group_by}'.",
        )
    named = [
        name
        for name, value in (
            ("location", location),
            ("lot_nr", lot_nr),
            ("unmounted_refill", unmounted_refill),
            ("reusable_spool", reusable_spool),
        )
        if value is not None
    ]
    if extra_field_filters:
        named.append("spool extra fields")
    if named:
        raise ValueError(
            f"include_empty cannot be combined with filters on the spools themselves "
            f"({', '.join(named)}); a filament with no spools has no value for them.",
        )


def _entities_with_their_spools_stmt(
    *,
    group_by: str,
    columns: tuple[ColumnElement, ...],
    allow_archived: bool,
    filament_name: str | None,
    filament_id: int | Sequence[int] | None,
    filament_material: str | None,
    filament_multi_color_direction: str | None,
    vendor_name: str | None,
    vendor_id: int | Sequence[int] | None,
) -> sqlalchemy.Select:
    """Select every matching filament (or vendor) with its spools outer-joined on, aggregates and all.

    The inverse of the usual group query: rows come from the filaments (or the vendors), so an
    entity with no spools still produces one, and _group_aggregates is written to come out as
    zero for it.
    The archived rule is the one spool condition that reaches this query, and it rides in the
    JOIN rather than the WHERE: hiding a filament's archived spools must leave the filament
    standing as an empty group, where a WHERE would delete its row.
    """
    join_cond = [models.Spool.filament_id == models.Filament.id]
    if not allow_archived:
        join_cond.append(_not_archived())
    if group_by == "vendor":
        # Vendor first, filaments and spools hanging off it by outer joins: a manufacturer with no
        # filaments is a row of NULLs for both, which the aggregates score as zero. No FULL OUTER
        # JOIN needed, and none available on MySQL. Filament filters then land in the WHERE and so
        # drop a vendor with no matching filament -- "the manufacturers of these filaments".
        stmt = (
            sqlalchemy.select(models.Vendor.id.label("group_key"), *columns)
            .select_from(models.Vendor)
            .outerjoin(models.Filament, models.Filament.vendor_id == models.Vendor.id)
            .outerjoin(models.Spool, sqlalchemy.and_(*join_cond))
        )
        vendor_id_column = models.Vendor.id
    else:
        stmt = (
            sqlalchemy.select(models.Filament.id.label("group_key"), *columns)
            .select_from(models.Filament)
            .outerjoin(models.Spool, sqlalchemy.and_(*join_cond))
            .join(models.Filament.vendor, isouter=True)
        )
        vendor_id_column = models.Filament.vendor_id
    return _apply_group_filament_filters(
        stmt,
        filament_id_column=models.Filament.id,
        vendor_id_column=vendor_id_column,
        filament_name=filament_name,
        filament_id=filament_id,
        filament_material=filament_material,
        filament_multi_color_direction=filament_multi_color_direction,
        vendor_name=vendor_name,
        vendor_id=vendor_id,
    )


async def _spools_grouped_stmt(
    *,
    db: AsyncSession,
    group_by: str,
    columns: tuple[ColumnElement, ...],
    filament_name: str | None,
    filament_id: int | Sequence[int] | None,
    filament_material: str | None,
    filament_multi_color_direction: str | None,
    vendor_name: str | None,
    vendor_id: int | Sequence[int] | None,
    location: str | None,
    lot_nr: str | None,
    unmounted_refill: bool | None,
    reusable_spool: bool | None,
    allow_archived: bool,
    extra_field_filters: dict[str, str] | None,
) -> tuple[sqlalchemy.Select, ColumnElement, ColumnElement]:
    """Build the usual group query, reading its groups off the matching spools.

    Returns the statement (filtered, not yet grouped) with the column to group on and the one
    that titles each group.
    """
    group_col, title_col, extra_join = await _resolve_group_by(db, group_by)
    stmt = _apply_group_filters(
        sqlalchemy.select(group_col.label("group_key"), *columns),
        filament_name=filament_name,
        filament_id=filament_id,
        filament_material=filament_material,
        filament_multi_color_direction=filament_multi_color_direction,
        vendor_name=vendor_name,
        vendor_id=vendor_id,
        location=location,
        lot_nr=lot_nr,
        unmounted_refill=unmounted_refill,
        reusable_spool=reusable_spool,
        allow_archived=allow_archived,
    )
    if extra_join is not None:
        stmt = extra_join.apply(stmt, models.Spool.id)
    stmt = await apply_extra_field_filters_and_sort(
        db=db,
        stmt=stmt,
        base_obj=models.Spool,
        entity_type=EntityType.spool,
        extra_field_filters=extra_field_filters,
        sort_by=None,
    )
    return stmt, group_col, title_col


_EXTRA_SORT_PREFIXES = (
    ("filament.vendor.extra.", EntityType.vendor),
    ("filament.extra.", EntityType.filament),
)


async def _entity_sort_exprs(
    db: AsyncSession,
    stmt: sqlalchemy.Select,
    sort_by: dict[str, SortOrder] | None,
) -> tuple[sqlalchemy.Select, dict[str, list[ColumnElement]]]:
    """Resolve `filament.*` / `filament.vendor.*` sort keys to aggregate expressions.

    Columns are wrapped in MIN() so they stay valid aggregates on every axis (the value is constant
    within a filament group, and a vendor column within a vendor group). Extra fields are
    outer-joined (one row per entity and key, so no aggregate changes) and ordered typed like the
    entity endpoints do. Anything that doesn't resolve -- a key off the filament, a column or extra
    field that doesn't exist, a relationship rather than a column -- is skipped, the way
    find_groups has always ignored a sort key it doesn't know: rejecting what the endpoint used to
    accept would break callers.
    """
    exprs: dict[str, list[ColumnElement]] = {}
    definitions: dict[EntityType, dict[str, ExtraField]] = {}
    for key in sort_by or {}:
        if key.startswith("group."):
            continue
        extra = next(((p, t) for p, t in _EXTRA_SORT_PREFIXES if key.startswith(p)), None)
        if extra is None:
            if not key.startswith("filament."):
                continue
            try:
                attr = parse_nested_field(models.Spool, key)
            except ValueError:
                continue
            # parse_nested_field resolves any attribute -- relationships (filament.extra) and plain
            # class attributes (filament.metadata) too; only a column can be aggregated and ordered by.
            if not isinstance(getattr(attr, "property", None), ColumnProperty):
                continue
            # PostgreSQL has no MIN(boolean), and this fork's filaments have boolean columns
            # (translucent, glow); as an integer it sorts false, true on every backend.
            if isinstance(attr.type, sqlalchemy.Boolean):
                exprs[key] = [func.min(sqlalchemy.cast(attr, sqlalchemy.Integer))]
            else:
                exprs[key] = [func.min(attr)]
            continue
        prefix, entity_type = extra
        extra_key = key.removeprefix(prefix)
        if entity_type not in definitions:
            definitions[entity_type] = {f.key: f for f in await get_extra_fields(db, entity_type)}
        field = definitions[entity_type].get(extra_key)
        if field is None:
            continue
        join = extra_field_join(entity_type, extra_key)
        stmt = join.apply(stmt, models.Vendor.id if entity_type == EntityType.vendor else models.Filament.id)
        exprs[key] = [func.min(extra_field_sort_expr(join.value, field.field_type))]
    return stmt, exprs


def _case_folded(exprs: list[ColumnElement]) -> list[ColumnElement]:
    """Lower-case the text expressions among a sort's, as order_by_expression does for lists (#63).

    order_by_clauses only places NULLs; on its own, SQLite's binary collation would sort "Zoo"
    before "alpha". The group sorts are aggregates (MIN of a name, of a filament column, of an
    extra-field value), which keep their argument's type, so the text ones are recognisable here.
    """
    return [func.lower(e) if isinstance(getattr(e, "type", None), sqlalchemy.String) else e for e in exprs]


def _order_groups(
    stmt: sqlalchemy.Select,
    order_exprs: dict[str, list[ColumnElement]],
    sort_by: dict[str, SortOrder] | None,
    *,
    default_expr: ColumnElement,
    group_col: ColumnElement,
) -> sqlalchemy.Select:
    """Order the groups by the requested fields, defaulting to the title, with a total-order tiebreak."""
    applied_sort = False
    if sort_by:
        for fieldstr, order in sort_by.items():
            exprs = order_exprs.get(fieldstr)
            if exprs is None:
                continue
            stmt = stmt.order_by(*order_by_clauses(_case_folded(exprs), order))
            applied_sort = True
    if not applied_sort:
        stmt = stmt.order_by(*order_by_clauses(_case_folded([default_expr]), SortOrder.ASC))
    # Break ties on the grouped column itself, so paging partitions the groups instead of
    # dropping or repeating one.
    return stmt.order_by(group_col.asc())


async def find_groups(
    *,
    db: AsyncSession,
    group_by: str,
    filament_name: str | None = None,
    filament_id: int | Sequence[int] | None = None,
    filament_material: str | None = None,
    filament_multi_color_direction: str | None = None,
    vendor_name: str | None = None,
    vendor_id: int | Sequence[int] | None = None,
    location: str | None = None,
    lot_nr: str | None = None,
    unmounted_refill: bool | None = None,
    reusable_spool: bool | None = None,
    allow_archived: bool = False,
    extra_field_filters: dict[str, str] | None = None,
    filament_extra_field_filters: dict[str, str] | None = None,
    vendor_extra_field_filters: dict[str, str] | None = None,
    sort_by: dict[str, SortOrder] | None = None,
    limit: int | None = None,
    offset: int = 0,
    include_empty: bool = False,
    preview: bool = False,
) -> SpoolGroupsPage:
    """Group matching spools by one axis and return per-group aggregates.

    Aggregation, group ordering and pagination happen in the database. Pagination is over
    groups, so a group is never split across pages and its aggregates are always complete.

    `include_empty` adds the filaments (group_by="filament") or manufacturers (group_by="vendor")
    that match but hold no matching spools, as groups of zero (upstream issue 1092, fork #444).
    Grouping normally reads its groups off the spools, so a filament nobody owns a spool of cannot
    produce one and vanishes -- which reads as "in stock" when it means the opposite. The flag
    selects FROM the entity and outer-joins the spools onto it instead; ordering, paging and
    hydration are the same code either way. Only those two axes support it, and only without
    spool-level filters. For vendor it lists the manufacturers, so the group of filaments with NO
    manufacturer (key null) does not appear in that mode.

    `group_by="vendor"` groups also carry `filament_count`, the distinct filaments behind the
    group: with include_empty every matching filament of the manufacturer, otherwise only those
    that have a matching spool.

    `preview` attaches a few members to each group on the filament and vendor axes (see
    _attach_previews); other axes ignore it.

    Returns the requested page of groups plus the totals over all matching groups.
    """
    aggregates = _group_aggregates()
    spool_count, in_use_count, total_remaining, last_used_agg = aggregates
    columns = (*aggregates, *_axis_columns(group_by))
    # The filters the spool-driven query applies, kept in one place because the preview query has
    # to apply exactly the same ones.
    spool_filters: dict[str, Any] = {
        "filament_name": filament_name,
        "filament_id": filament_id,
        "filament_material": filament_material,
        "filament_multi_color_direction": filament_multi_color_direction,
        "vendor_name": vendor_name,
        "vendor_id": vendor_id,
        "location": location,
        "lot_nr": lot_nr,
        "unmounted_refill": unmounted_refill,
        "reusable_spool": reusable_spool,
        "allow_archived": allow_archived,
    }

    if include_empty:
        _reject_spool_scoped_filters(
            group_by,
            location=location,
            lot_nr=lot_nr,
            unmounted_refill=unmounted_refill,
            reusable_spool=reusable_spool,
            extra_field_filters=extra_field_filters,
        )
        group_col, title_col = EMPTY_GROUP_COLUMNS[group_by]
        stmt = _entities_with_their_spools_stmt(
            group_by=group_by,
            columns=columns,
            allow_archived=allow_archived,
            filament_name=filament_name,
            filament_id=filament_id,
            filament_material=filament_material,
            filament_multi_color_direction=filament_multi_color_direction,
            vendor_name=vendor_name,
            vendor_id=vendor_id,
        )
    else:
        stmt, group_col, title_col = await _spools_grouped_stmt(
            db=db,
            group_by=group_by,
            columns=columns,
            extra_field_filters=extra_field_filters,
            **spool_filters,
        )
    # A filament's (or its vendor's) extra fields describe the filament, so they apply either
    # way -- reached through the spool in one query and off the filament directly in the other.
    # In the vendor listing that makes them WHERE conditions on the outer-joined filament, so a
    # filter on an extra field also drops a filament-less vendor (its Filament.id is NULL).
    stmt = await apply_spool_related_extra_filters(
        db=db,
        stmt=stmt,
        filament_filters=filament_extra_field_filters,
        vendor_filters=vendor_extra_field_filters,
        link_column=models.Filament.id if include_empty else models.Spool.filament_id,
    )
    stmt = stmt.group_by(group_col)

    # Total number of matching groups (before pagination), and the sums of two aggregates over
    # them, all from the one query over the grouped subquery. SUM of no rows is NULL, folded to
    # zero in Python rather than with COALESCE: CockroachDB sums an INT column to DECIMAL and
    # rejects an int or float literal as the COALESCE fallback. The sums come back as DECIMAL on
    # PostgreSQL and CockroachDB, hence the conversions below.
    grouped = stmt.order_by(None).subquery()
    count_stmt = sqlalchemy.select(
        func.count(),
        func.sum(grouped.c.spool_count),
        func.sum(grouped.c.total_remaining_weight),
    ).select_from(grouped)
    total_count, total_spools, total_remaining_sum = (await db.execute(count_stmt)).one()

    # Group ordering. Every option is an aggregate (or the grouped column), so no non-grouped
    # bare column is referenced -- portable across SQLite, PostgreSQL, MySQL and CockroachDB.
    # Each option is a list: `group.vendor_name` is the manufacturer's name and then its id, so
    # two vendors sharing a name do not interleave across pages. A filament with no manufacturer
    # is NULL on both and so goes last (order_by_clauses).
    order_exprs: dict[str, list[ColumnElement]] = {
        "group.spool_count": [spool_count],
        "group.in_use_count": [in_use_count],
        "group.total_remaining": [total_remaining],
        "group.last_used": [last_used_agg],
        "group.title": [func.min(title_col)],
        "group.vendor_name": [func.min(models.Vendor.name), func.min(models.Vendor.id)],
        "group.filament_count": [func.count(sqlalchemy.distinct(models.Filament.id))],
    }
    stmt, entity_exprs = await _entity_sort_exprs(db, stmt, sort_by)
    order_exprs.update(entity_exprs)
    stmt = _order_groups(stmt, order_exprs, sort_by, default_expr=func.min(title_col), group_col=group_col)

    if limit is not None:
        stmt = stmt.offset(offset).limit(limit)

    rows = (await db.execute(stmt)).all()

    # Hydrate the grouped entity for the header (filament/vendor). The value-keyed axes --
    # material, location, extra fields -- are their own header and need nothing.
    keys = [row.group_key for row in rows if row.group_key is not None]
    filament_map: dict[int, models.Filament] = {}
    vendor_map: dict[int, models.Vendor] = {}
    if group_by == "filament" and keys:
        fstmt = (
            sqlalchemy.select(models.Filament)
            .where(models.Filament.id.in_(keys))
            .options(
                # The two extra-field collections otherwise multiply each other in the header query.
                selectinload(models.Filament.extra),
                joinedload(models.Filament.vendor).selectinload(models.Vendor.extra),
            )
        )
        filament_map = {f.id: f for f in (await db.execute(fstmt)).unique().scalars().all()}
    elif group_by == "vendor" and keys:
        vstmt = sqlalchemy.select(models.Vendor).where(models.Vendor.id.in_(keys))
        vendor_map = {v.id: v for v in (await db.execute(vstmt)).unique().scalars().all()}

    results = [
        SpoolGroupResult(
            key=row.group_key,
            spool_count=int(row.spool_count or 0),
            in_use_count=int(row.in_use_count or 0),
            total_remaining_weight=float(row.total_remaining_weight or 0),
            last_used=row.last_used,
            filament=filament_map.get(row.group_key) if group_by == "filament" else None,
            vendor=vendor_map.get(row.group_key) if group_by == "vendor" else None,
            filament_count=int(row.filament_count or 0) if group_by == "vendor" else None,
        )
        for row in rows
    ]
    if preview and keys:
        if group_by == "filament":
            await _attach_spool_previews(
                db=db,
                results=results,
                keys=keys,
                spool_filters=spool_filters,
                extra_field_filters=extra_field_filters,
                filament_extra_field_filters=filament_extra_field_filters,
                vendor_extra_field_filters=vendor_extra_field_filters,
            )
        elif group_by == "vendor":
            await _attach_filament_previews(
                db=db,
                results=results,
                keys=keys,
                spool_filters=spool_filters,
                filament_extra_field_filters=filament_extra_field_filters,
                vendor_extra_field_filters=vendor_extra_field_filters,
            )
    return SpoolGroupsPage(
        groups=results,
        total_count=total_count,
        total_spools=int(total_spools or 0),
        total_remaining_weight=float(total_remaining_sum or 0),
    )


async def _attach_spool_previews(
    *,
    db: AsyncSession,
    results: list[SpoolGroupResult],
    keys: list[int],
    spool_filters: dict[str, Any],
    extra_field_filters: dict[str, str] | None,
    filament_extra_field_filters: dict[str, str] | None,
    vendor_extra_field_filters: dict[str, str] | None,
) -> None:
    """Fill filament groups' `spools` from ONE query for the whole page, sliced per group in Python.

    The very same filter builder the group's aggregates went through, so a pip can never disagree
    with `spool_count`: whatever the group counted is what it may show. Only the columns the
    preview needs are selected, not whole ORM spools.
    """
    stmt = _apply_group_filters(
        sqlalchemy.select(
            models.Spool.id,
            models.Spool.filament_id,
            models.Spool.initial_weight,
            models.Spool.used_weight,
            models.Filament.weight,
        ),
        **spool_filters,
    ).where(models.Spool.filament_id.in_(keys))
    stmt = await apply_extra_field_filters_and_sort(
        db=db,
        stmt=stmt,
        base_obj=models.Spool,
        entity_type=EntityType.spool,
        extra_field_filters=extra_field_filters,
        sort_by=None,
    )
    stmt = await apply_spool_related_extra_filters(
        db=db,
        stmt=stmt,
        filament_filters=filament_extra_field_filters,
        vendor_filters=vendor_extra_field_filters,
        link_column=models.Spool.filament_id,
    )
    by_filament: dict[int, list[SpoolGroupPreviewSpool]] = {key: [] for key in keys}
    for row in (await db.execute(stmt.order_by(models.Spool.id.asc()))).all():
        members = by_filament[row.filament_id]
        if len(members) >= PREVIEW_SPOOL_LIMIT:
            continue
        # The same fallback and clamp as Spool.from_db, so a pip matches the spool endpoint.
        initial = row.initial_weight if row.initial_weight is not None else row.weight
        members.append(
            SpoolGroupPreviewSpool(
                id=row.id,
                initial_weight=initial,
                remaining_weight=None if initial is None else max(initial - row.used_weight, 0),
            ),
        )
    for group in results:
        if group.key is not None:
            group.spools = by_filament[group.key]


async def _attach_filament_previews(
    *,
    db: AsyncSession,
    results: list[SpoolGroupResult],
    keys: list[int],
    spool_filters: dict[str, Any],
    filament_extra_field_filters: dict[str, str] | None,
    vendor_extra_field_filters: dict[str, str] | None,
) -> None:
    """Fill vendor groups' `filaments` from ONE query for the whole page.

    Vendor groups preview the manufacturer's filaments that match the filament-level filters. In
    the spool-driven mode that is any such filament of the vendor, not only those with a matching
    spool: the preview is a swatch strip for the manufacturer, and `filament_count` is the number
    that says how many actually hold stock.
    """
    stmt = _apply_group_filament_filters(
        sqlalchemy.select(
            models.Filament.id,
            models.Filament.vendor_id,
            models.Filament.color_hex,
            models.Filament.multi_color_hexes,
            models.Filament.multi_color_direction,
        ).join(models.Filament.vendor, isouter=True),
        filament_id_column=models.Filament.id,
        filament_name=spool_filters["filament_name"],
        filament_id=spool_filters["filament_id"],
        filament_material=spool_filters["filament_material"],
        filament_multi_color_direction=spool_filters["filament_multi_color_direction"],
        vendor_name=spool_filters["vendor_name"],
        vendor_id=spool_filters["vendor_id"],
    ).where(models.Filament.vendor_id.in_(keys))
    stmt = await apply_spool_related_extra_filters(
        db=db,
        stmt=stmt,
        filament_filters=filament_extra_field_filters,
        vendor_filters=vendor_extra_field_filters,
        link_column=models.Filament.id,
    )
    by_vendor: dict[int, list[SpoolGroupPreviewFilament]] = {key: [] for key in keys}
    ordered = stmt.order_by(*order_by_clauses([models.Filament.name], SortOrder.ASC), models.Filament.id)
    for row in (await db.execute(ordered)).all():
        members = by_vendor[row.vendor_id]
        if len(members) < PREVIEW_FILAMENT_LIMIT:
            members.append(
                SpoolGroupPreviewFilament(
                    id=row.id,
                    color_hex=_normalize_stored_color_hex(row.color_hex),
                    multi_color_hexes=_normalize_stored_multi_color_hexes(row.multi_color_hexes),
                    multi_color_direction=row.multi_color_direction,
                ),
            )
    for group in results:
        if group.key is not None:
            group.filaments = by_vendor[group.key]


async def rename_field_value(
    *,
    db: AsyncSession,
    field: str,
    value: str,
    new_value: str,
) -> int:
    """Replace one value of one spool field wherever it occurs, in a single statement.

    rename_location generalised from location to the spool's other string fields, including its
    custom ones. A client that has grouped spools by a field can rename a whole group this way
    without reading out its members and patching them one at a time -- which it could only do
    for the spools it had actually paged in, and not atomically.

    Only fields the SPOOL owns can be renamed. A filament's material or vendor is a property of
    another entity: rewriting it "for these spools" would change filaments other spools share.

    Archived spools are included -- the value is the value, and skipping them would silently
    leave half the spools behind.

    Renaming onto a value that is already in use merges the two: each row is independently
    keyed by (spool_id, key) [for extra fields] or is just one spool's own location string, so
    two spools ending up with the same new value is not a collision -- it is simply both spools
    now sharing that value, same as if they had always matched.

    Like rename_location, no spool event is broadcast per row. The change is one statement over
    what may be hundreds of spools, and that fan-out is exactly what the websocket layer avoids
    elsewhere; other clients pick the change up on their next load.

    Returns the number of spools changed.
    """
    if field == "location":
        if len(new_value) > LOCATION_MAX_LENGTH:
            raise ValueError(f"A location can be at most {LOCATION_MAX_LENGTH} characters.")
        stmt = sqlalchemy.update(models.Spool).where(models.Spool.location == value).values(location=new_value)
    elif field.startswith(EXTRA_FIELD_PREFIX):
        field_key = _extra_field_key(await get_extra_fields(db, EntityType.spool), field)
        # Match on the DB-decoded scalar, so which JSON encoding wrote the value doesn't matter;
        # store the new one the way the rest of the API does.
        stmt = (
            sqlalchemy.update(models.SpoolField)
            .where(
                sqlalchemy.and_(
                    models.SpoolField.key == field_key,
                    extra_field_value_text(models.SpoolField.value) == value,
                ),
            )
            .values(value=json.dumps(new_value, ensure_ascii=False))
        )
    else:
        raise ValueError(
            f"Cannot rename values of '{field}'. Only fields the spool itself owns can be renamed: "
            f"location, or '{EXTRA_FIELD_PREFIX}<spool extra field key>'.",
        )

    result = await db.execute(stmt)
    await db.commit()
    return result.rowcount
