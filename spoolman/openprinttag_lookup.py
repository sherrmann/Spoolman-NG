"""OpenPrintTag to Spoolman spool matching and auto-creation."""

import logging

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from spoolman.database import filament as filament_db
from spoolman.database import tag as tag_db
from spoolman.database import vendor as vendor_db
from spoolman.database.models import Filament, Spool
from spoolman.openprinttag_codec import OpenPrintTagData
from spoolman.tags import normalize_uid, require_whole_bytes

logger = logging.getLogger(__name__)

OPENPRINTTAG_FORMAT = "openprinttag"


def _uid_hex(tag_data: OpenPrintTagData) -> str | None:
    """Return the physical NFC-V tag UID reported alongside this tag's memory, if any."""
    return tag_data.nfc_tag_uid.hex() if tag_data.nfc_tag_uid else None


async def _bind_uid(db: AsyncSession, spool_id: int, uid_hex: str) -> None:
    """Best-effort: remember this physical tag's UID against the spool it resolved to."""
    try:
        uid = normalize_uid(uid_hex)
    except ValueError:
        return
    await tag_db.try_link(db=db, spool_id=spool_id, uid=uid, tag_format=OPENPRINTTAG_FORMAT)


async def find_spool_by_openprinttag(
    db: AsyncSession,
    tag_data: OpenPrintTagData,
    auto_bind: bool = True,
) -> Spool | None:
    """Find a Spoolman spool matching OpenPrintTag data.

    Matching strategy (in order):
    1. Exact match by this tag's own hardware UID, via the `tag` table.
    2. Match by external_id == "opt_{instance_uuid}" — exact physical spool
    3. Match by external_id == "opt_pkg_{package_uuid}" — same product

    Strategies 2 and 3 return the most recent non-archived spool for the matched filament. When
    auto_bind is True and either matches, this tag's UID -- if known -- is bound to that spool
    for future exact matches.
    """
    uid_hex = _uid_hex(tag_data)

    if uid_hex:
        try:
            uid = normalize_uid(uid_hex)
        except ValueError:
            uid = None
        if uid is not None:
            spool = await tag_db.find_spool_by_uid(db, uid)
            if spool is not None:
                logger.debug("OpenPrintTag exact match: spool %d via tag uid %s", spool.id, uid)
                return spool

    for instance_uuid in tag_data.instance_uuids_for_lookup:
        external_id = f"opt_{instance_uuid}"
        spool = await _find_spool_by_filament_external_id(db, external_id)
        if spool is not None:
            if auto_bind and uid_hex:
                await _bind_uid(db, spool.id, uid_hex)
            return spool

    if tag_data.package_uuid:
        external_id = f"opt_pkg_{tag_data.package_uuid}"
        spool = await _find_spool_by_filament_external_id(db, external_id)
        if spool is not None:
            if auto_bind and uid_hex:
                await _bind_uid(db, spool.id, uid_hex)
            return spool

    return None


async def create_spool_from_openprinttag(db: AsyncSession, tag_data: OpenPrintTagData) -> tuple[Spool, bool]:
    """Create a filament and spool from OpenPrintTag data.

    Creates or finds the vendor, creates a filament with the tag's material data,
    and creates a spool linked to it. Binds this tag's physical UID if known.

    Returns the spool now holding the tag and whether it was created here. If another spool
    claimed the UID first, that spool is returned.

    Raises:
        ValueError: If the UID is not a whole number of bytes. Nothing has been created.
        TagConflictError: If the UID is held by a filament. No spool is created.

    """
    # Settled before anything is written, so a UID that cannot be bound is refused without
    # leaving a spool behind.
    uid = None
    uid_hex = _uid_hex(tag_data)
    if uid_hex:
        try:
            uid = normalize_uid(uid_hex)
        except ValueError:
            uid = None
        if uid is not None:
            require_whole_bytes(uid)

    external_ids = [f"opt_{value}" for value in tag_data.instance_uuids_for_lookup]

    filament_id: int | None = None

    # Check if filament already exists (shouldn't if find didn't match, but be safe)
    if external_ids:
        stmt = (
            select(Filament.id)
            .where(Filament.external_id.in_(external_ids))
            .order_by((Filament.external_id == external_ids[0]).desc(), Filament.id)
            .limit(1)
        )
        filament_id = await db.scalar(stmt)

    if filament_id is None:
        vendor_id = None
        if tag_data.brand_name:
            vendor_id = await vendor_db.find_or_create_by_name(db, tag_data.brand_name)

        if tag_data.material_name:
            name = tag_data.material_name
        elif tag_data.material_type and tag_data.brand_name:
            name = f"{tag_data.brand_name} {tag_data.material_type}"
        elif tag_data.material_type:
            name = tag_data.material_type
        else:
            name = "OpenPrintTag Unknown"

        # Determine extruder temp (use min as the setting)
        extruder_temp = tag_data.min_print_temperature
        bed_temp = tag_data.min_bed_temperature

        db_filament = await filament_db.create(
            db=db,
            density=tag_data.density or 1.24,
            diameter=tag_data.effective_diameter,
            name=name,
            vendor_id=vendor_id,
            material=tag_data.material_type,
            weight=tag_data.effective_weight,
            spool_weight=tag_data.empty_container_weight,
            color_hex=tag_data.primary_color_hex,
            settings_extruder_temp=extruder_temp,
            settings_bed_temp=bed_temp,
            external_id=external_ids[0] if external_ids else None,
        )

        filament_id = db_filament.id

    return await tag_db.create_and_link_spool(
        db=db,
        filament_id=filament_id,
        uid=uid,
        tag_format=OPENPRINTTAG_FORMAT,
        used_weight=tag_data.consumed_weight or 0.0,
    )


async def _find_spool_by_filament_external_id(db: AsyncSession, external_id: str) -> Spool | None:
    """Find the most recent non-archived spool whose filament has the given external_id."""
    stmt = (
        select(Spool)
        .join(Spool.filament)
        .options(selectinload(Spool.filament).selectinload(Filament.vendor))
        .where(Filament.external_id == external_id)
        .where(Spool.archived.is_(False))
        .order_by(Spool.registered.desc())
        .limit(1)
    )
    result = await db.execute(stmt)
    return result.unique().scalar_one_or_none()
