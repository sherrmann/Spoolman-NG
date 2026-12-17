"""Helper functions for interacting with filament database objects."""

import hashlib
import logging
from collections.abc import Sequence
from datetime import datetime
from enum import Enum

import sqlalchemy
from sqlalchemy import case, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import joinedload, lazyload, selectinload

from spoolman.api.v1.models import EventType, Filament, FilamentEvent, Finish, MultiColorDirection, Pattern, SpoolType
from spoolman.database import models, vendor
from spoolman.database.extra_field_query import apply_extra_field_filters_and_sort
from spoolman.database.utils import (
    LIKE_ESCAPE,
    SortOrder,
    add_where_clause_int_in,
    add_where_clause_int_opt,
    add_where_clause_str,
    add_where_clause_str_opt,
    any_of,
    escape_like,
    order_by_expression,
    parse_nested_field,
    split_filter_values,
    utc_now,
    utc_timezone_naive,
)
from spoolman.exceptions import ItemDeleteError, ItemNotFoundError
from spoolman.extra_field_registry import EntityType
from spoolman.math import color_hex_to_hue, delta_e, hex_to_rgb, rgb_to_lab
from spoolman.tags import normalize_uid
from spoolman.ws import websocket_manager


async def create(
    *,
    db: AsyncSession,
    density: float,
    diameter: float,
    name: str | None = None,
    vendor_id: int | None = None,
    material: str | None = None,
    price: float | None = None,
    weight: float | None = None,
    spool_weight: float | None = None,
    article_number: str | None = None,
    comment: str | None = None,
    settings_extruder_temp: int | None = None,
    settings_bed_temp: int | None = None,
    settings_extruder_temp_min: int | None = None,
    settings_extruder_temp_max: int | None = None,
    settings_bed_temp_min: int | None = None,
    settings_bed_temp_max: int | None = None,
    spool_type: SpoolType | None = None,
    finish: Finish | None = None,
    pattern: Pattern | None = None,
    translucent: bool | None = None,
    glow: bool | None = None,
    color_hex: str | None = None,
    multi_color_hexes: str | None = None,
    multi_color_direction: MultiColorDirection | None = None,
    external_id: str | None = None,
    low_stock_threshold: float | None = None,
    reserve_count: int | None = None,
    extra: dict[str, str] | None = None,
    commit: bool = True,
) -> models.Filament:
    """Add a new filament to the database."""
    vendor_item: models.Vendor | None = None
    if vendor_id is not None:
        vendor_item = await vendor.get_by_id(db, vendor_id)
        # default spool weight from vendor
        if spool_weight is None and vendor_item.empty_spool_weight is not None:
            spool_weight = vendor_item.empty_spool_weight

    filament = models.Filament(
        name=name,
        registered=utc_now().replace(microsecond=0),
        vendor=vendor_item,
        material=material,
        price=price,
        density=density,
        diameter=diameter,
        weight=weight,
        spool_weight=spool_weight,
        article_number=article_number,
        comment=comment,
        settings_extruder_temp=settings_extruder_temp,
        settings_bed_temp=settings_bed_temp,
        settings_extruder_temp_min=settings_extruder_temp_min,
        settings_extruder_temp_max=settings_extruder_temp_max,
        settings_bed_temp_min=settings_bed_temp_min,
        settings_bed_temp_max=settings_bed_temp_max,
        spool_type=spool_type.value if spool_type is not None else None,
        finish=finish.value if finish is not None else None,
        pattern=pattern.value if pattern is not None else None,
        translucent=translucent,
        glow=glow,
        color_hex=color_hex,
        multi_color_hexes=multi_color_hexes,
        multi_color_direction=multi_color_direction.value if multi_color_direction is not None else None,
        color_hue=color_hex_to_hue(color_hex, multi_color_hexes),
        external_id=external_id,
        low_stock_threshold=low_stock_threshold,
        reserve_count=reserve_count,
        extra=[models.FilamentField(key=k, value=v) for k, v in (extra or {}).items()],
        # Explicitly empty, for the reason spoolman.database.spool.create gives: a selectin
        # collection that was never populated is unloaded after the commit, and Filament.from_db
        # would then lazy-load it from async code and raise MissingGreenlet.
        tags=[],
    )
    db.add(filament)
    if not commit:
        await db.flush()
        return filament
    await db.commit()
    await filament_changed(filament, EventType.ADDED)
    return filament


async def get_by_id(db: AsyncSession, filament_id: int, *, for_response: bool = False) -> models.Filament:
    """Get a filament object from the database by the unique ID."""
    # The detail endpoint computes stock in a separate aggregate query. Load only
    # the relationships Filament.from_db reads, avoiding one joined row per spool.
    options = (
        [
            lazyload("*"),
            joinedload(models.Filament.vendor).joinedload(models.Vendor.extra),
            joinedload(models.Filament.extra),
            joinedload(models.Filament.tags),
        ]
        if for_response
        else [joinedload("*")]
    )
    filament = await db.get(models.Filament, filament_id, options=options)
    if filament is None:
        raise ItemNotFoundError(f"No filament with ID {filament_id} found.")
    return filament


def _build_search_filters(search: str) -> list:
    """Build search filter conditions for filament search.

    Supports comma-separated terms, exact matching (quoted strings), fuzzy matching,
    and numeric ID matching.

    Args:
        search: Comma-separated search query with optional quoted exact-match terms.

    Returns:
        List of SQLAlchemy filter conditions to be combined with OR.

    """
    search_conditions = []
    for value_part in split_filter_values(search):
        if len(value_part) == 0:
            continue

        if value_part[0] == '"' and value_part[-1] == '"':
            exact_value = value_part[1:-1]
            search_conditions.extend(
                [
                    models.Vendor.name == exact_value,
                    models.Filament.name == exact_value,
                    models.Filament.material == exact_value,
                    models.Filament.article_number == exact_value,
                ],
            )
            if exact_value.lstrip("-").isdigit():
                search_conditions.append(models.Filament.id == int(exact_value))
        else:
            # Wildcards in value_part are escaped, so a search of "%" looks for a literal
            # percent sign instead of matching every row.
            fuzzy_value = f"%{escape_like(value_part)}%"
            search_conditions.extend(
                [
                    models.Vendor.name.ilike(fuzzy_value, escape=LIKE_ESCAPE),
                    models.Filament.name.ilike(fuzzy_value, escape=LIKE_ESCAPE),
                    models.Filament.material.ilike(fuzzy_value, escape=LIKE_ESCAPE),
                    models.Filament.article_number.ilike(fuzzy_value, escape=LIKE_ESCAPE),
                    sqlalchemy.cast(models.Filament.id, sqlalchemy.String).ilike(fuzzy_value, escape=LIKE_ESCAPE),
                ],
            )

    return search_conditions


# Aggregate sort keys understood by find(); they don't map to a Filament column but to the
# per-filament spool rollup below (issues #49 / #53).
_AGGREGATE_SORT_FIELDS = frozenset({"spool_count", "remaining_weight"})


def _active_spool_condition() -> sqlalchemy.ColumnElement[bool]:
    """Match spools that count towards in-stock aggregates: not archived (archived is false or null)."""
    return sqlalchemy.or_(models.Spool.archived.is_(False), models.Spool.archived.is_(None))


def _remaining_weight_per_spool() -> sqlalchemy.ColumnElement[float]:
    """Per-spool remaining weight, clamped at 0, matching Spool.from_db's estimate.

    Uses the spool's own initial_weight when set, otherwise falls back to the filament's full-spool
    weight — the same precedence the single-spool read path uses.
    """
    net = func.coalesce(models.Spool.initial_weight, models.Filament.weight) - models.Spool.used_weight
    return case((net > 0, net), else_=0.0)


def _filament_aggregate_subquery() -> sqlalchemy.Subquery:
    """Subquery of (filament_id, spool_count, remaining_weight) grouped over non-archived spools."""
    return (
        select(
            models.Spool.filament_id.label("filament_id"),
            func.count(models.Spool.id).label("spool_count"),
            func.coalesce(func.sum(_remaining_weight_per_spool()), 0.0).label("remaining_weight"),
        )
        .join(models.Filament, models.Filament.id == models.Spool.filament_id)
        .where(_active_spool_condition())
        .group_by(models.Spool.filament_id)
        .subquery()
    )


async def count_low_stock(db: AsyncSession, fallback_g: float) -> int:
    """Count low-stock filaments with no outstanding orders."""
    material = models.Filament
    line = models.OrderLine
    aggregates = _filament_aggregate_subquery()
    # Build one set of outstanding filament IDs so SQLite scans order lines once.
    on_order = (
        select(line.filament_id).join(models.Order, models.Order.id == line.order_id).where(line.arrived_at.is_(None))
    )
    stmt = (
        select(material.low_stock_threshold, aggregates.c.remaining_weight)
        .select_from(material)
        .outerjoin(aggregates, aggregates.c.filament_id == material.id)
        .where(material.id.not_in(on_order))
    )
    # Compare the same Python floats the filament API sends to the browser. A database can
    # deserialize a stored FLOAT and a SUM over FLOATs with different precision.
    count = 0
    for explicit, remaining in (await db.execute(stmt)).all():
        threshold = fallback_g if explicit is None else float(explicit)
        if threshold > 0 and float(remaining or 0.0) <= threshold:
            count += 1
    return count


async def get_aggregates(db: AsyncSession, filament_ids: list[int]) -> dict[int, tuple[int, float]]:
    """Return {filament_id: (spool_count, remaining_weight)} for the given filaments.

    Filaments with no non-archived spools are reported as (0, 0.0) rather than omitted. Runs as a
    single grouped query over the given ids, keeping the list read path free of an N+1 pattern.
    """
    if not filament_ids:
        return {}
    stmt = (
        select(
            models.Spool.filament_id,
            func.count(models.Spool.id),
            func.coalesce(func.sum(_remaining_weight_per_spool()), 0.0),
        )
        .join(models.Filament, models.Filament.id == models.Spool.filament_id)
        .where(_active_spool_condition(), models.Spool.filament_id.in_(filament_ids))
        .group_by(models.Spool.filament_id)
    )
    rows = await db.execute(stmt)
    found = {int(fid): (int(count), float(remaining)) for fid, count, remaining in rows.all()}
    return {fid: found.get(fid, (0, 0.0)) for fid in filament_ids}


async def get_on_order(db: AsyncSession, filament_ids: list[int]) -> dict[int, tuple[int, datetime]]:
    """Return {filament_id: (order_id, ordered_at)} for the OLDEST open order containing each filament.

    "Open" for a filament means the order has an un-arrived (arrived_at IS NULL) line for it. Filaments
    with nothing outstanding are omitted. Oldest is by ordered_at, tie-broken by order id. One query
    keeps the list read path free of an N+1 pattern (mirrors get_aggregates).
    """
    if not filament_ids:
        return {}
    stmt = (
        select(models.OrderLine.filament_id, models.Order.id, models.Order.ordered_at)
        .join(models.Order, models.Order.id == models.OrderLine.order_id)
        .where(models.OrderLine.arrived_at.is_(None), models.OrderLine.filament_id.in_(filament_ids))
        .order_by(models.OrderLine.filament_id, models.Order.ordered_at.asc(), models.Order.id.asc())
    )
    rows = (await db.execute(stmt)).all()
    result: dict[int, tuple[int, datetime]] = {}
    for fid, oid, ordered_at in rows:
        if int(fid) not in result:  # first row per filament is the oldest (ordered_at asc)
            result[int(fid)] = (int(oid), ordered_at)
    return result


async def find(  # noqa: C901
    *,
    db: AsyncSession,
    ids: list[int] | None = None,
    search: str | None = None,
    vendor_name: str | None = None,
    vendor_id: int | Sequence[int] | None = None,
    name: str | None = None,
    material: str | None = None,
    article_number: str | None = None,
    external_id: str | None = None,
    tag: str | None = None,
    extra_field_filters: dict[str, str] | None = None,
    sort_by: dict[str, SortOrder] | None = None,
    limit: int | None = None,
    offset: int = 0,
) -> tuple[list[models.Filament], int]:
    """Find a list of filament objects by search criteria.

    Sort by a field by passing a dict with the field name as key and the sort order as value.
    The field name can contain nested fields, e.g. vendor.name.

    Returns a tuple containing the list of items and the total count of matching items.
    """
    # The join supports vendor filters and sorting. Loading vendors separately avoids
    # multiplying filament extra-field rows by vendor extra-field rows.
    stmt = (
        select(models.Filament).options(selectinload(models.Filament.vendor)).join(models.Filament.vendor, isouter=True)
    )

    stmt = add_where_clause_int_in(stmt, models.Filament.id, ids)
    stmt = add_where_clause_int_opt(stmt, models.Filament.vendor_id, vendor_id)
    stmt = add_where_clause_str(stmt, models.Vendor.name, vendor_name)
    stmt = add_where_clause_str_opt(stmt, models.Filament.name, name)
    stmt = add_where_clause_str_opt(stmt, models.Filament.material, material)
    stmt = add_where_clause_str_opt(stmt, models.Filament.article_number, article_number)
    stmt = add_where_clause_str_opt(stmt, models.Filament.external_id, external_id)
    if tag is not None:
        # The mirror of the spool endpoint's filter: only a tag linked to the filament itself
        # matches, never one on its spools. `uid` is unique, so the join cannot multiply rows,
        # and the count query below shares this statement so it stays in step. normalize_uid
        # raises ValueError on a non-hex UID, which the endpoint turns into a 400.
        stmt = stmt.join(models.Tag, models.Tag.filament_id == models.Filament.id).where(
            models.Tag.uid == normalize_uid(tag),
        )
    if search is not None:
        search_conditions = _build_search_filters(search)
        if search_conditions:
            stmt = stmt.where(any_of(search_conditions, "search"))

    total_count = None

    stmt = await apply_extra_field_filters_and_sort(
        db=db,
        stmt=stmt,
        base_obj=models.Filament,
        entity_type=EntityType.filament,
        extra_field_filters=extra_field_filters,
        sort_by=sort_by,
    )

    # Sorting by a per-filament aggregate (#49 spool_count / #53 remaining_weight) needs the rollup
    # subquery joined in. It is a left join on a filament_id-grouped derived table, so it adds at most
    # one row per filament and does not disturb the pagination count below.
    aggregate_subq: sqlalchemy.Subquery | None = None
    if sort_by is not None and _AGGREGATE_SORT_FIELDS.intersection(sort_by):
        aggregate_subq = _filament_aggregate_subquery()
        stmt = stmt.outerjoin(aggregate_subq, aggregate_subq.c.filament_id == models.Filament.id)

    if sort_by is not None:
        for fieldstr, order in sort_by.items():
            # Check if this is a custom field sort
            if fieldstr.startswith("extra."):
                continue

            if fieldstr == "spool_count" and aggregate_subq is not None:
                stmt = stmt.order_by(order_by_expression(func.coalesce(aggregate_subq.c.spool_count, 0), order))
                continue
            if fieldstr == "remaining_weight" and aggregate_subq is not None:
                stmt = stmt.order_by(
                    order_by_expression(func.coalesce(aggregate_subq.c.remaining_weight, 0.0), order),
                )
                continue

            field = parse_nested_field(models.Filament, fieldstr)
            stmt = stmt.order_by(order_by_expression(field, order))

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


async def update(
    *,
    db: AsyncSession,
    filament_id: int,
    data: dict,
) -> models.Filament:
    """Update the fields of a filament object."""
    filament = await get_by_id(db, filament_id, for_response=True)
    for k, v in data.items():
        if k == "vendor_id":
            if v is None:
                filament.vendor = None
            else:
                filament.vendor = await vendor.get_by_id(db, v)
        elif k == "extra":
            extra = v or {}  # `"extra": null` changes nothing, the same as leaving it out
            # Merged per key like a spool's (#233): keys present are replaced, a None value
            # deletes the key, keys not mentioned stay. The Svelte client saves one field at a
            # time, so replacing the whole set lost the others (upstream issue 1141).
            filament.extra = [f for f in filament.extra if f.key not in extra]
            filament.extra.extend(
                [models.FilamentField(key=k2, value=v2) for k2, v2 in extra.items() if v2 is not None]
            )
        elif isinstance(v, Enum):
            # Enum-typed fields (multi_color_direction #74, spool_type/finish/pattern #91) are stored
            # as their string value. A None (cleared) value falls through to the plain setattr below.
            setattr(filament, k, v.value)
        elif isinstance(v, datetime):
            setattr(filament, k, utc_timezone_naive(v))
        else:
            setattr(filament, k, v)
    # Keep the sortable hue (#113) in sync when either colour field changes; recomputed from the
    # post-update values so a change to color_hex or multi_color_hexes is always reflected.
    if "color_hex" in data or "multi_color_hexes" in data:
        filament.color_hue = color_hex_to_hue(filament.color_hex, filament.multi_color_hexes)
    await db.commit()
    await filament_changed(filament, EventType.UPDATED)
    # Spool payloads embed their filament, so refresh spool subscribers too (#130). Lazy import
    # because spool.py imports this module. No-op when nothing is subscribed to spool events.
    from spoolman.database import spool  # noqa: PLC0415

    await spool.notify_spools_of_filament_change(db, filament.id)
    return filament


async def count_order_line_references(db: AsyncSession, filament_id: int) -> int:
    """How many order lines reference this filament. Deletion is restricted while any do (#298)."""
    return (
        await db.scalar(select(func.count(models.OrderLine.id)).where(models.OrderLine.filament_id == filament_id))
    ) or 0


async def count_spools(db: AsyncSession, filament_id: int) -> int:
    """Total spool count for this filament, archived included -- the true blast radius of a delete.

    Unlike get_aggregates (which deliberately excludes archived spools to answer "what's in stock"),
    this counts every spool row that a delete's cascade will destroy.
    """
    return (await db.scalar(select(func.count(models.Spool.id)).where(models.Spool.filament_id == filament_id))) or 0


async def delete(db: AsyncSession, filament_id: int) -> None:
    """Delete a filament object, and every spool (archived included) that belongs to it.

    Restricted while any order line references the filament (#298). FKs are not enforced on SQLite in
    this codebase, so that reference is checked explicitly rather than via a DB IntegrityError. Spools
    are a different story: Spool.filament_id is NOT NULL and the ORM relationship carries no delete
    cascade, so leaving them in place would make the ORM try to null that column on flush and fail
    with an IntegrityError the instant the filament has any spool at all -- the ordinary case for a
    real delete, not an edge case. Their usage events are cleaned up explicitly first, same as
    spool.delete: SQLite doesn't enforce the FK's ON DELETE CASCADE, and there is no ORM relationship
    (see models.SpoolUsageEvent) to cascade them. Spools are fetched with an explicit query rather
    than via the ``spools`` relationship: on an async session, touching an unloaded relationship
    attribute tries to lazy-load synchronously and raises ``MissingGreenlet``.
    """
    filament = await get_by_id(db, filament_id)
    line_count = await count_order_line_references(db, filament_id)
    if line_count:
        raise ItemDeleteError(f"Cannot delete filament {filament_id}: {line_count} order line(s) reference it.")
    # joinedload("*") mirrors spool.get_by_id: Spool.from_db (needed below, to notify per-spool
    # subscribers) reads spool.filament/.printer, and those are unloaded on a plain select().
    spools_result = await db.execute(
        select(models.Spool).options(joinedload("*")).where(models.Spool.filament_id == filament_id),
    )
    spools = spools_result.unique().scalars().all()
    if spools:
        # A correlated subquery rather than a Python list of ids bound one-per-parameter: SQLite
        # builds older than ~2021 cap bound variables around 999, which a filament with more spools
        # than that would exceed.
        spool_ids_subq = select(models.Spool.id).where(models.Spool.filament_id == filament_id)
        await db.execute(
            sqlalchemy.delete(models.SpoolUsageEvent).where(models.SpoolUsageEvent.spool_id.in_(spool_ids_subq)),
        )
        for spool in spools:
            await db.delete(spool)
    # The reference photo (#88) has no ORM relationship (see models.Image), so its row is cleaned up
    # explicitly here; a failed commit rolls both deletes back together.
    if filament.image_id is not None:
        image = await db.get(models.Image, filament.image_id)
        if image is not None:
            await db.delete(image)
    await db.delete(filament)
    try:
        await db.commit()  # Flush immediately so any errors are propagated in this request.
        await filament_changed(filament, EventType.DELETED)
        # Every cascaded spool is its own websocket resource (mirrors spool.delete's own DELETED
        # event): without this, a live client keeps showing rows for spools that no longer exist.
        # Safe post-commit because the session maker sets expire_on_commit=False, same as spool.delete
        # relies on. Lazy import because spool.py imports this module (matches update, above).
        from spoolman.database import spool  # noqa: PLC0415

        for deleted_spool in spools:
            await spool.spool_changed(deleted_spool, EventType.DELETED)
    except IntegrityError as exc:
        await db.rollback()
        raise ItemDeleteError("Failed to delete filament.") from exc


async def get_image(db: AsyncSession, filament_id: int) -> models.Image:
    """Get the reference photo of a filament (#88).

    Loads the filament without its relationships — the image read path serves raw bytes and never
    needs vendor/spools/extra — then addresses the image row directly by the pointer.
    """
    filament = await db.get(models.Filament, filament_id)
    if filament is None:
        raise ItemNotFoundError(f"No filament with ID {filament_id} found.")
    image = await db.get(models.Image, filament.image_id) if filament.image_id is not None else None
    if image is None:
        raise ItemNotFoundError(f"Filament with ID {filament_id} has no image.")
    return image


async def set_image(db: AsyncSession, filament_id: int, *, data: bytes, content_type: str) -> models.Filament:
    """Attach or replace the reference photo of a filament (#88).

    A replace writes a NEW image row and deletes the old one rather than updating in place, so the
    pointer changes together with the content and a concurrent reader never sees half-replaced
    bytes. Notifies filament (and embedded-filament spool) subscribers so lists refresh live.
    """
    filament = await get_by_id(db, filament_id)
    old_image_id = filament.image_id
    image = models.Image(
        registered=utc_now().replace(microsecond=0),
        content_type=content_type,
        size=len(data),
        etag=hashlib.sha256(data).hexdigest(),
        data=data,
    )
    db.add(image)
    await db.flush()  # Assigns image.id so the pointer can move to it in the same transaction.
    filament.image_id = image.id
    if old_image_id is not None:
        old_image = await db.get(models.Image, old_image_id)
        if old_image is not None:
            await db.delete(old_image)
    await db.commit()
    await filament_changed(filament, EventType.UPDATED)
    from spoolman.database import spool  # noqa: PLC0415 — spool.py imports this module

    await spool.notify_spools_of_filament_change(db, filament.id)
    return filament


async def delete_image(db: AsyncSession, filament_id: int) -> None:
    """Remove the reference photo of a filament (#88)."""
    filament = await get_by_id(db, filament_id)
    if filament.image_id is None:
        raise ItemNotFoundError(f"Filament with ID {filament_id} has no image.")
    image = await db.get(models.Image, filament.image_id)
    filament.image_id = None
    if image is not None:
        await db.delete(image)
    await db.commit()
    await filament_changed(filament, EventType.UPDATED)
    from spoolman.database import spool  # noqa: PLC0415 — spool.py imports this module

    await spool.notify_spools_of_filament_change(db, filament.id)


logger = logging.getLogger(__name__)


async def find_materials(
    *,
    db: AsyncSession,
) -> list[str]:
    """Find a list of filament materials by searching for distinct values in the filament table."""
    stmt = select(models.Filament.material).distinct()
    rows = await db.execute(stmt)
    return [row[0] for row in rows.all() if row[0] is not None]


async def find_article_numbers(
    *,
    db: AsyncSession,
) -> list[str]:
    """Find a list of filament article numbers by searching for distinct values in the filament table."""
    stmt = select(models.Filament.article_number).distinct()
    rows = await db.execute(stmt)
    return [row[0] for row in rows.all() if row[0] is not None]


async def find_by_color(
    *,
    db: AsyncSession,
    color_query_hex: str,
    similarity_threshold: float = 25,
) -> list[models.Filament]:
    """Find a list of filament objects by similarity to a color.

    This performs a server-side search, where all filaments are loaded into memory, making it not so efficient.
    The similarity threshold is a value between 0 and 100, where 0 means the colors must be identical and 100 means
    pretty much all colors are considered similar.
    """
    filaments, _ = await find(db=db)

    color_query_lab = rgb_to_lab(hex_to_rgb(color_query_hex))

    found_filaments: list[models.Filament] = []
    for filament in filaments:
        if filament.color_hex is not None:
            colors = [filament.color_hex]
        elif filament.multi_color_hexes is not None:
            colors = filament.multi_color_hexes.split(",")
        else:
            continue

        for color in colors:
            color_lab = rgb_to_lab(hex_to_rgb(color))
            if delta_e(color_query_lab, color_lab) <= similarity_threshold:
                found_filaments.append(filament)
                break

    return found_filaments


async def filament_changed(filament: models.Filament, typ: EventType) -> None:
    """Notify websocket clients that a filament has changed."""
    try:
        await websocket_manager.send(
            ("filament", str(filament.id)),
            FilamentEvent(
                type=typ,
                resource="filament",
                date=utc_now(),
                payload=Filament.from_db(filament),
            ),
        )
    except Exception:
        # Important to have a catch-all here since we don't want to stop the call if this fails.
        logger.exception("Failed to send websocket message")
