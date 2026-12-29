"""Data import endpoint — the inverse of /export (issue #55).

Accepts a raw CSV or JSON body in the exact shape produced by /export (flat rows with dot-separated
keys), validates every row with the existing *Parameters models, and applies them to the database in
a single all-or-nothing transaction. If any row fails validation or references a missing foreign key,
nothing is written and the errors are returned. A dry run validates and reports the would-be counts
without committing.
"""

import csv
import logging
from datetime import datetime
from typing import Annotated, Any, NamedTuple

from fastapi import APIRouter, Depends, Query, Request
from pydantic import BaseModel, Field, ValidationError
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from spoolman import externaldb
from spoolman import import_spoolstock as spoolstock
from spoolman.api.v1.filament import FilamentParameters
from spoolman.api.v1.spool import SpoolParameters
from spoolman.api.v1.vendor import VendorParameters
from spoolman.database import models
from spoolman.database import tag as tag_db
from spoolman.database import vendor as vendor_db
from spoolman.database.database import get_db_session
from spoolman.database.utils import utc_now, utc_timezone_naive
from spoolman.exceptions import TagConflictError
from spoolman.extra_fields import (
    EntityType,
    ExtraField,
    ExtraFieldType,
    get_extra_fields_for_write,
    validate_extra_field_dict,
)
from spoolman.import_data import ImportFormat, ImportMode, ImportResult, parse_body, unflatten_row
from spoolman.math import color_hex_to_hue
from spoolman.tags import normalize_uid

logger = logging.getLogger(__name__)

router = APIRouter(
    prefix="/import",
    tags=["import"],
)

# ruff: noqa: D103


class ImportResponse(BaseModel):
    created: int = Field(description="Number of rows inserted (or that would be inserted on a dry run).")
    updated: int = Field(description="Number of existing rows updated (upsert mode).")
    skipped: int = Field(description="Number of rows skipped (skip_existing mode).")
    dry_run: bool = Field(description="Whether this was a dry run — if true, nothing was committed.")
    errors: list[str] = Field(description="Per-row errors. Non-empty means nothing was committed.")


# Per-entity import configuration: which *Parameters model validates a row, which foreign-key columns
# a dotted export key maps to, and which columns to ignore (computed/aggregate/read-only).
_FK_MAP: dict[str, dict[str, str]] = {
    "vendor": {},
    "filament": {"vendor.id": "vendor_id"},
    "spool": {"filament.id": "filament_id"},
}
_IGNORE: dict[str, set[str]] = {
    "vendor": {"registered", "filament_count", "spool_count"},
    "filament": {"registered", "spool_count", "remaining_weight"},
    "spool": {"registered", "remaining_weight", "used_length", "remaining_length"},
}
#: The multi_color_hexes column's length; FilamentParameters does not check it.
MULTI_COLOR_HEXES_MAX = 128

_PARAMS = {
    "vendor": VendorParameters,
    "filament": FilamentParameters,
    "spool": SpoolParameters,
}


def _now() -> datetime:
    return utc_now().replace(microsecond=0)


async def _build_vendor(
    db: AsyncSession,  # noqa: ARG001  (kept for a uniform builder signature; vendors have no foreign keys)
    data: dict[str, Any],
    existing: models.Vendor | None,
) -> models.Vendor:
    extra = data.pop("extra", None)
    obj = existing or models.Vendor(registered=_now())
    for key, value in data.items():
        setattr(obj, key, value)
    if extra is not None:
        obj.extra = [models.VendorField(key=k, value=v) for k, v in extra.items()]
    return obj


async def _build_filament(db: AsyncSession, data: dict[str, Any], existing: models.Filament | None) -> models.Filament:
    extra = data.pop("extra", None)
    vendor_id = data.pop("vendor_id", None)
    direction = data.pop("multi_color_direction", None)
    # tags=[] for the reason _build_spool gives below.
    obj = existing or models.Filament(registered=_now(), tags=[])
    for key, value in data.items():
        setattr(obj, key, value)
    obj.multi_color_direction = direction.value if direction is not None else None
    if vendor_id is None:
        obj.vendor = None
    else:
        vendor = await db.get(models.Vendor, vendor_id)
        if vendor is None:
            raise LookupError(f"vendor with id {vendor_id} does not exist")
        obj.vendor = vendor
    if extra is not None:
        obj.extra = [models.FilamentField(key=k, value=v) for k, v in extra.items()]
    return obj


async def _build_spool(db: AsyncSession, data: dict[str, Any], existing: models.Spool | None) -> models.Spool:
    extra = data.pop("extra", None)
    filament_id = data.pop("filament_id", None)
    # remaining_weight is a computed view; the raw used_weight from the export is authoritative.
    data.pop("remaining_weight", None)
    for time_key in ("first_used", "last_used"):
        if isinstance(data.get(time_key), datetime):
            data[time_key] = utc_timezone_naive(data[time_key])
    # tags=[] for the same reason extra is always assigned below: an unset relationship on a
    # freshly-constructed object is a pending lazy-load, not an already-loaded empty collection.
    obj = existing or models.Spool(registered=_now(), used_weight=0, tags=[])
    for key, value in data.items():
        setattr(obj, key, value)
    if filament_id is not None:
        filament = await db.get(models.Filament, filament_id)
        if filament is None:
            raise LookupError(f"filament with id {filament_id} does not exist")
        obj.filament = filament
    elif existing is None:
        raise LookupError("spool row is missing filament.id")
    if extra is not None:
        obj.extra = [models.SpoolField(key=k, value=v) for k, v in extra.items()]
    return obj


_BUILDERS = {
    "vendor": _build_vendor,
    "filament": _build_filament,
    "spool": _build_spool,
}
_MODELS = {
    "vendor": models.Vendor,
    "filament": models.Filament,
    "spool": models.Spool,
}


class SpoolstockImportResponse(BaseModel):
    vendors_created: int = Field(description="Manufacturers created (or that would be, on a dry run).")
    filaments_created: int = Field(description="Filaments created (or that would be, on a dry run).")
    filaments_reused: int = Field(description="Filaments that existed before the import and were used as they are.")
    spools_created: int = Field(description="Spools created (or that would be, on a dry run).")
    spools_skipped: int = Field(
        description=(
            "Rows skipped because an earlier import, or an earlier row of this file, already brought that spool in."
        ),
    )
    dry_run: bool = Field(description="Whether this was a dry run; if true, nothing was committed.")
    errors: list[str] = Field(description="Per-row errors. Non-empty means nothing was committed.")


def _material_densities() -> dict[str, float]:
    """Densities by material name from the cached SpoolmanDB materials file, or {} without one."""
    path = externaldb.get_materials_file()
    try:
        materials = externaldb.ExternalMaterialsFile.model_validate_json(path.read_bytes())
    except (OSError, ValueError):
        return {}
    return {m.material.strip().casefold(): m.density for m in materials}


def _filament_key(vendor_key: str, data: dict[str, Any]) -> tuple:
    return (
        vendor_key,
        (data.get("name") or "").strip().casefold(),
        (data.get("material") or "").strip().casefold(),
        data.get("diameter"),
        data.get("weight"),
    )


class _Variant(NamedTuple):
    """Identity within one manufacturer, name, material, diameter and weight."""

    upc: str
    colours: str

    def compatible(self, other: "_Variant") -> bool:
        """Reject contradictory data instead of choosing whichever colour appeared first."""
        if self.upc and other.upc and self.upc != other.upc:
            return False
        if self.colours and other.colours and self.colours != other.colours:
            if self.upc and self.upc == other.upc:
                raise ValueError(f"conflicting colours for UPC {self.upc!r}; check filament.color_hex_codes")
            return False
        return True


def _match_existing(
    variant: _Variant,
    imported: dict[_Variant, models.Filament],
    candidates: list[models.Filament],
    previously_imported: set[int],
) -> models.Filament | None:
    # Called only for a new variant. A partial row overlapping a more specific row would
    # otherwise silently take the first one's values (or discard the more specific values).
    if any(variant.compatible(other) for other in imported):
        raise ValueError("ambiguous filament in file; supply consistent filament.upc and filament.color_hex_codes")

    matches = []
    for candidate in candidates:
        colour = (candidate.multi_color_hexes or candidate.color_hex or "").upper()
        other = _Variant((candidate.article_number or "").strip(), colour)
        # Never discard a supplied UPC by linking to a record without an article number.
        if variant.upc and not other.upc:
            continue
        if variant.compatible(other):
            matches.append(candidate)

    if len(matches) > 1:
        raise ValueError("ambiguous existing filament; check article numbers and colours in the inventory and file")
    if not matches:
        return None
    # A single older record without colour information can still be reused, but it
    # cannot stand in for two different colours in this file.
    match = matches[0]
    uncoloured = not (match.color_hex or match.multi_color_hexes)
    if match in imported.values() or (variant.colours and uncoloured and match.id in previously_imported):
        raise ValueError("ambiguous existing filament; set its colour in the inventory before importing")
    return match


# Declared before "/{entity}", which would otherwise take "spoolstock" as an entity name.
@router.post(
    "/spoolstock",
    name="Import a Spoolstock export",
    description=(
        "Import a Spoolstock CSV export: one row per spool, with its filament and manufacturer in "
        "dotted columns. Manufacturers are matched by name and filaments by manufacturer, name, "
        "material, diameter, weight, UPC and colours. Ambiguous matches are reported as row errors. "
        "Each spool keeps its Spoolstock id in its comment, and a second import of the same file "
        "skips the spools it already brought in. A material without a density takes SpoolmanDB's "
        "value when that catalogue has been downloaded. The import is one all-or-nothing "
        "transaction; use dry_run=true to see what it would do."
    ),
)
async def import_spoolstock(  # noqa: C901, PLR0912, PLR0915
    *,
    request: Request,
    db: Annotated[AsyncSession, Depends(get_db_session)],
    dry_run: Annotated[bool, Query(description="Validate and report counts without committing.")] = False,
) -> SpoolstockImportResponse:
    def respond(**counts: int) -> SpoolstockImportResponse:
        zero = {
            "vendors_created": 0,
            "filaments_created": 0,
            "filaments_reused": 0,
            "spools_created": 0,
            "spools_skipped": 0,
        }
        return SpoolstockImportResponse(**{**zero, **counts}, dry_run=dry_run, errors=errors)

    errors: list[str] = []
    try:
        rows = spoolstock.parse_csv((await request.body()).decode("utf-8"))
    except (ValueError, UnicodeDecodeError, csv.Error) as exc:
        errors.append(f"Could not read the file: {exc}")
        return respond()

    comments = await db.execute(
        select(models.Spool.filament_id, models.Spool.comment).where(
            models.Spool.comment.contains(spoolstock.SPOOL_ID_MARKER),
        ),
    )
    previously_imported: set[int] = set()
    already: set[str] = set()
    for filament_id, comment in comments:
        if ids := spoolstock.imported_ids([comment]):
            previously_imported.add(filament_id)
            already.update(ids)
    densities: dict[str, float] | None = None
    vendors: dict[str, models.Vendor] = {}
    existing: dict[tuple, list[models.Filament]] = {}
    imported: dict[tuple, dict[_Variant, models.Filament]] = {}
    counts = dict.fromkeys(
        ("vendors_created", "filaments_created", "filaments_reused", "spools_created", "spools_skipped"),
        0,
    )

    for index, row in enumerate(rows, start=2):  # row 1 is the header, as a spreadsheet numbers it
        try:
            mapped = spoolstock.map_row(row)
            if mapped.short_id in already:
                counts["spools_skipped"] += 1
                continue
            if mapped.density_missing:
                if densities is None:
                    densities = _material_densities()
                material = (mapped.filament.get("material") or "").strip()
                density = densities.get(material.casefold())
                if density is None:
                    raise ValueError(  # noqa: TRY301 - reported per row like the validation errors
                        f"no density for material '{material or '(none)'}'; add filament.material.density to the row",
                    )
                mapped.filament["density"] = density
            filament_data = FilamentParameters.model_validate(mapped.filament).model_dump(exclude_unset=True)
            spool_data = SpoolParameters.model_validate({**mapped.spool, "filament_id": 0}).model_dump(
                exclude_unset=True,
            )
            spool_data.pop("filament_id")

            hexes = filament_data.get("multi_color_hexes")
            if hexes is not None and len(hexes) > MULTI_COLOR_HEXES_MAX:
                raise ValueError(  # noqa: TRY301
                    f"too many colours ({len(hexes.split(','))}) for one filament's colour list "
                    f"of {MULTI_COLOR_HEXES_MAX} characters",
                )

            vendor_key = mapped.vendor_name.strip().casefold()
            vendor = vendors.get(vendor_key)
            if vendor is None:
                VendorParameters.model_validate({"name": mapped.vendor_name})
                vendor_id = await vendor_db.find_id_by_exact_name(db, mapped.vendor_name)
                vendor = await db.get(models.Vendor, vendor_id) if vendor_id is not None else None
                if vendor is None:
                    vendor = models.Vendor(name=mapped.vendor_name, registered=_now(), extra=[])
                    db.add(vendor)
                    counts["vendors_created"] += 1
                else:
                    # Index the original inventory once per manufacturer, before autoflush
                    # can make a new filament appear as an existing candidate.
                    candidates = await db.execute(select(models.Filament).where(models.Filament.vendor_id == vendor.id))
                    for candidate in candidates.unique().scalars():
                        key = _filament_key(
                            vendor_key,
                            {
                                "name": candidate.name,
                                "material": candidate.material,
                                "diameter": candidate.diameter,
                                "weight": candidate.weight,
                            },
                        )
                        existing.setdefault(key, []).append(candidate)
                vendors[vendor_key] = vendor

            key = _filament_key(vendor_key, filament_data)
            variant = _Variant(
                filament_data.get("article_number") or "",
                filament_data.get("multi_color_hexes") or filament_data.get("color_hex") or "",
            )
            variants = imported.setdefault(key, {})
            filament = variants.get(variant)
            if filament is None:
                filament = _match_existing(variant, variants, existing.get(key, []), previously_imported)
                if filament is not None:
                    counts["filaments_reused"] += 1
            if filament is None:
                direction = filament_data.pop("multi_color_direction", None)
                filament = models.Filament(registered=_now(), tags=[], extra=[], vendor=vendor, **filament_data)
                filament.multi_color_direction = direction.value if direction is not None else None
                filament.color_hue = color_hex_to_hue(filament.color_hex, filament.multi_color_hexes)
                db.add(filament)
                counts["filaments_created"] += 1
            variants[variant] = filament

            db.add(
                models.Spool(
                    registered=_now(),
                    tags=[],
                    extra=[],
                    filament=filament,
                    **{"used_weight": 0, **spool_data},
                ),
            )
            already.add(mapped.short_id)
            counts["spools_created"] += 1
        except (ValidationError, ValueError) as exc:
            errors.append(f"Row {index}: {exc}")

    if errors and not dry_run:
        await db.rollback()
        return respond()
    if dry_run:
        await db.rollback()
    else:
        await db.commit()
    return respond(**counts)


async def _import_choices(db: AsyncSession, entity: str, rows: list[dict[str, Any]]) -> list[ExtraField]:
    """Lock declared destination choices only for imports that carry extra fields."""
    if not any(key == "extra" or str(key).startswith("extra.") for row in rows for key in row):
        return []
    fields = await get_extra_fields_for_write(db, EntityType(entity))
    return [field for field in fields if field.field_type == ExtraFieldType.choice]


def _tag_uids(entity: str, value: Any) -> list[str]:  # noqa: ANN401
    """Read a row's `tags` cell. The *Parameters models have no such field, so it is checked here."""
    if not value or entity == "vendor":
        return []
    if not isinstance(value, str):
        raise ValueError("tags must be a comma-separated string of UIDs")  # noqa: TRY004
    return [normalize_uid(uid) for uid in value.split(",") if uid.strip()]


async def _match_spool_by_tag(
    db: AsyncSession,
    data: dict[str, Any],
    uids: list[str],
    tags: tag_db.ImportTags,
) -> models.Spool | None:
    """Find the spool that a row without a known id describes, by the tags already linked to it."""
    spool = await tag_db.match_for_import(db, uids, tags)
    # A sticker can move to a new spool. Without an id, a different filament means that it did, or
    # that the file is wrong; either way this is not the spool to overwrite.
    if spool is not None and spool.filament_id != data["filament_id"]:
        raise TagConflictError(
            f"The tags are linked to spool {spool.id}, which has filament {spool.filament_id}. "
            "Unlink them from it, or give this row its id.",
        )
    return spool


def _check_reached_once(reached: dict[models.Base, bool], obj: models.Base, *, by_tag: bool) -> None:
    """Refuse a second row for one spool when either was matched by tag; the last would win unseen.

    Repeating an id is visible in the file, and is left as it is.
    """
    if obj in reached and (by_tag or reached[obj]):
        raise ValueError(f"an earlier row already updates spool {obj.id}")
    reached[obj] = by_tag


@router.post(
    "/{entity}",
    name="Import data",
    description=(
        "Import vendors, filaments or spools from a CSV or JSON body in the same flat, dot-separated "
        "shape produced by the matching /export endpoint. The whole import is one all-or-nothing "
        "transaction: if any row fails validation or references a missing foreign key, nothing is "
        "written and the errors are returned. Use dry_run=true to validate without committing.\n\n"
        "A spool's or filament's `tags` column holds comma-separated NFC/RFID tag UIDs, which are linked "
        "to it. Tags it already holds stay linked, also when the column is empty. A UID linked to "
        "something else is an error for that row. In upsert and skip_existing modes, a row whose id is "
        "missing or unknown matches the spool that its tags are already linked to."
    ),
)
async def import_entity(  # noqa: C901, PLR0912, PLR0915
    *,
    request: Request,
    db: Annotated[AsyncSession, Depends(get_db_session)],
    entity: str,
    fmt: Annotated[ImportFormat, Query(description="Body format.")],
    mode: Annotated[
        ImportMode,
        Query(
            description=(
                "Match rows by the destination IDs present before this import, then spools by tag. "
                "Use upsert and skip_existing only when the file and destination share an ID space. "
                "Create ignores the row ID. "
                "All modes use destination IDs for vendor.id and filament.id."
            ),
        ),
    ] = ImportMode.CREATE,
    dry_run: Annotated[bool, Query(description="Validate and report counts without committing.")] = False,
) -> ImportResponse:
    if entity not in _PARAMS:
        return ImportResponse(created=0, updated=0, skipped=0, dry_run=dry_run, errors=[f"Unknown entity '{entity}'."])

    raw = (await request.body()).decode("utf-8")
    try:
        rows = parse_body(raw, fmt)
    except (ValueError, UnicodeDecodeError) as exc:
        return ImportResponse(created=0, updated=0, skipped=0, dry_run=dry_run, errors=[f"Could not parse body: {exc}"])

    params_model = _PARAMS[entity]
    fk_map = _FK_MAP[entity]
    ignore = _IGNORE[entity]
    builder = _BUILDERS[entity]
    orm_model = _MODELS[entity]

    result = ImportResult(dry_run=dry_run)
    choice_fields = await _import_choices(db, entity, rows)
    tags = await tag_db.load_for_import(db) if any(row.get("tags") for row in rows) else {}
    reached: dict[models.Base, bool] = {}

    for index, row in enumerate(rows):
        try:
            parsed = unflatten_row(row, fk_map=fk_map, ignore=ignore)
            validated = params_model.model_validate(parsed.params)
            data = validated.model_dump(exclude_unset=True)
            uids = _tag_uids(entity, parsed.params.get("tags"))

            # A lookup (including the builder's foreign key lookup) normally flushes
            # pending inserts. Their auto-generated IDs must never cause a later source
            # row to overwrite or skip a record created earlier in this same file.
            with db.no_autoflush:
                existing = None
                if parsed.source_id is not None and mode != ImportMode.CREATE:
                    existing = await db.get(orm_model, parsed.source_id)
                by_tag = existing is None and entity == "spool" and mode != ImportMode.CREATE
                if by_tag:
                    existing = await _match_spool_by_tag(db, data, uids, tags)

                if existing is not None and mode == ImportMode.SKIP_EXISTING:
                    result.skipped += 1
                    continue

                if existing is not None:
                    _check_reached_once(reached, existing, by_tag=by_tag)

                # Exports can carry unknown definitions. Only enforce declared destination choices.
                extra = data.get("extra") or {}
                validate_extra_field_dict(choice_fields, {f.key: extra[f.key] for f in choice_fields if f.key in extra})
                obj = await builder(db, data, existing)
                tag_db.stage_for_import(obj, uids, tags)
            db.add(obj)
            if existing is not None:
                result.updated += 1
            else:
                result.created += 1
        except (ValidationError, ValueError, LookupError, TagConflictError) as exc:
            result.errors.append(f"Row {index}: {exc}")

    if not result.errors and not dry_run:
        try:
            await db.commit()
        except IntegrityError:
            # Most likely someone linked one of these tags, or deleted a row this file refers to, since the check.
            logger.warning("The database refused an import.", exc_info=True)
            result.errors.append(
                "The database refused the import, probably because the inventory changed in the meantime. "
                "Nothing was written.",
            )

    if result.errors and not dry_run:
        # All-or-nothing: a real run that hit any error applied nothing, so report zero counts.
        await db.rollback()
        result.created = 0
        result.updated = 0
        result.skipped = 0
    elif dry_run:
        # Nothing is committed, but the counts report what a real run would have applied.
        await db.rollback()

    return ImportResponse(
        created=result.created,
        updated=result.updated,
        skipped=result.skipped,
        dry_run=result.dry_run,
        errors=result.errors,
    )
