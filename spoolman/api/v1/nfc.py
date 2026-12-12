"""NFC tag reader/writer API endpoints."""

import asyncio
import base64
import json
import logging
from typing import TYPE_CHECKING, Annotated

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from spoolman.database import filament as filament_db
from spoolman.database import spool as spool_db
from spoolman.database import vendor as vendor_db
from spoolman.database.database import get_db_session
from spoolman.database.models import Filament
from spoolman.env import is_nfc_enabled
from spoolman.exceptions import TagConflictError

if TYPE_CHECKING:
    from spoolman.database.models import Spool
    from spoolman.externaldb import ExternalFilament
    from spoolman.nfc_service import NfcService
    from spoolman.tigertag_codec import TigerTagData

router = APIRouter(
    prefix="/nfc",
    tags=["nfc"],
)


logger = logging.getLogger(__name__)


class NfcStatusResponse(BaseModel):
    """Response for NFC status endpoint."""

    enabled: bool = Field(description="Whether server-side NFC is enabled.")
    status: str = Field(description="Reader status: 'connected', 'disconnected', 'disabled', etc.")


class TigerTagDataResponse(BaseModel):
    """Decoded TigerTag data from an NFC tag."""

    id_tigertag: int = 0
    id_product: int = 0
    id_material: int = 0
    id_diameter: int = 0
    id_brand: int = 0
    color_hex: str = ""
    weight: int = 0
    nozzle_temp: int = 0
    bed_temp: int = 0
    drying_temp: int = 0
    drying_duration: int = 0
    timestamp: int = 0
    user_message: str = ""
    diameter_mm: float = 0.0


class QidiTagDataResponse(BaseModel):
    """Decoded Qidi tag data from a MIFARE Classic tag."""

    material_code: int = 0
    color_code: int = 0
    manufacturer_code: int = 1
    material_name: str = ""
    material_type: str = ""
    color_name: str = ""
    color_hex: str = ""


class NfcReadResponse(BaseModel):
    """Response for NFC read endpoint."""

    success: bool
    tag_format: str | None = None
    tag_data: TigerTagDataResponse | None = None
    qidi_data: QidiTagDataResponse | None = None
    spool_id: int | None = None
    nfc_tag_uid: str | None = None
    raw_data_b64: str | None = None
    message: str = ""


class NfcEncodeRequest(BaseModel):
    """Request body for NFC encode endpoint."""

    spool_id: int = Field(description="The spool ID to encode as TigerTag binary.")
    user_message: str = Field(default="", max_length=28, description="Optional user message (max 28 chars).")


class NfcEncodeResponse(BaseModel):
    """Response for NFC encode endpoint."""

    success: bool
    binary_b64: str = Field(default="", description="Base64-encoded 144-byte TigerTag binary.")
    message: str = ""


class NfcWriteRequest(BaseModel):
    """Request body for NFC write endpoint."""

    spool_id: int = Field(description="The spool ID to encode onto the NFC tag.")
    tag_format: str = Field(default="tigertag", description="Tag format to write: 'tigertag' or 'qidi'.")
    user_message: str = Field(
        default="", max_length=28, description="Optional user message (max 28 chars, TigerTag only)."
    )


class NfcWriteResponse(BaseModel):
    """Response for NFC write endpoint."""

    success: bool
    nfc_tag_uid: str | None = None
    message: str = ""


@router.get(
    "/status",
    name="Get NFC reader status",
)
async def nfc_status() -> NfcStatusResponse:
    """Get the status of the server-side NFC reader."""
    if not is_nfc_enabled():
        return NfcStatusResponse(enabled=False, status="disabled")

    try:
        from spoolman.nfc_service import nfc_service

        # get_status() may trigger a reconnect (_ensure_connected -> _try_connect ->
        # nfc.ContactlessFrontend), which opens the USB device and blocks. Run it off
        # the event loop so a slow/hanging reader open cannot freeze the whole server.
        status = await asyncio.to_thread(nfc_service.get_status)
        return NfcStatusResponse(enabled=True, status=status)
    except Exception:
        logger.exception("Error getting NFC status")
        return NfcStatusResponse(enabled=True, status="error")


@router.post(
    "/read",
    name="Read NFC tag",
)
async def nfc_read(
    db: Annotated[AsyncSession, Depends(get_db_session)],
) -> NfcReadResponse:
    """Read an NFC tag via the server-side reader, auto-detecting tag type.

    Supports TigerTag (NTAG213), TigerTag+ (NTAG213), and Qidi (MIFARE Classic 1K).
    """
    if not is_nfc_enabled():
        return NfcReadResponse(success=False, message="NFC is not enabled on the server.")

    try:
        from spoolman.nfc_service import nfc_service

        # nfcpy talks to the reader synchronously and blocks until a tag is presented or the timeout
        # elapses; run it off the event loop so a pending read does not freeze the whole server.
        result = await asyncio.to_thread(nfc_service.read_tag_auto, timeout=10.0)
        if result is None:
            return NfcReadResponse(success=False, message="No tag detected. Please place a tag on the reader.")

        uid_hex = result.uid.hex() if result.uid else None

        if result.tag_type == "mifare_classic":
            return await _handle_qidi_read(db, result.data, uid_hex)
        # Default to NTAG213 / TigerTag
        return await _handle_tigertag_read(db, result.data, uid_hex)

    except Exception:
        logger.exception("Error reading NFC tag")
        return NfcReadResponse(success=False, message="Failed to read NFC tag.")


async def _handle_tigertag_read(
    db: AsyncSession,
    raw_data: bytes,
    uid_hex: str | None,
) -> NfcReadResponse:
    """Process a TigerTag NTAG213 read result."""
    from spoolman.tigertag_codec import TIGERTAG_PRO_V1, decode_ntag213
    from spoolman.tigertag_lookup import find_spool_by_tigertag

    tag_data = decode_ntag213(raw_data)

    tag_response = TigerTagDataResponse(
        id_tigertag=tag_data.id_tigertag,
        id_product=tag_data.id_product,
        id_material=tag_data.id_material,
        id_diameter=tag_data.id_diameter,
        id_brand=tag_data.id_brand,
        color_hex=tag_data.color_hex,
        weight=tag_data.weight,
        nozzle_temp=tag_data.nozzle_temp,
        bed_temp=tag_data.bed_temp,
        drying_temp=tag_data.drying_temp,
        drying_duration=tag_data.drying_duration,
        timestamp=tag_data.timestamp,
        user_message=tag_data.user_message,
        diameter_mm=tag_data.diameter_mm,
    )

    spool = await find_spool_by_tigertag(db, tag_data, uid_hex=uid_hex)
    spool_id = spool.id if spool else None
    detected_format = "tigertag+" if tag_data.id_tigertag == TIGERTAG_PRO_V1 else "tigertag"

    return NfcReadResponse(
        success=True,
        tag_format=detected_format,
        tag_data=tag_response,
        spool_id=spool_id,
        nfc_tag_uid=uid_hex,
        raw_data_b64=base64.b64encode(raw_data).decode("ascii"),
        message="Tag read successfully." if spool_id else "Tag read but no matching spool found.",
    )


async def _handle_qidi_read(
    db: AsyncSession,
    raw_data: bytes,
    uid_hex: str | None,
) -> NfcReadResponse:
    """Process a Qidi MIFARE Classic read result."""
    from spoolman.qidi_codec import decode_qidi_block
    from spoolman.qidi_lookup import find_spool_by_qidi_tag

    if not raw_data:
        return NfcReadResponse(
            success=False,
            tag_format="qidi",
            nfc_tag_uid=uid_hex,
            message="Failed to read MIFARE Classic block. Authentication may have failed.",
        )

    tag_data = decode_qidi_block(raw_data)

    qidi_response = QidiTagDataResponse(
        material_code=tag_data.material_code,
        color_code=tag_data.color_code,
        manufacturer_code=tag_data.manufacturer_code,
        material_name=tag_data.material_name,
        material_type=tag_data.material_type,
        color_name=tag_data.color_name,
        color_hex=tag_data.color_hex,
    )

    spool = await find_spool_by_qidi_tag(db, tag_data, tag_uid_hex=uid_hex)
    spool_id = spool.id if spool else None

    return NfcReadResponse(
        success=True,
        tag_format="qidi",
        qidi_data=qidi_response,
        spool_id=spool_id,
        nfc_tag_uid=uid_hex,
        raw_data_b64=base64.b64encode(raw_data).decode("ascii") if raw_data else None,
        message="Qidi tag read successfully." if spool_id else "Qidi tag read but no matching spool found.",
    )


@router.post(
    "/write",
    name="Write NFC tag",
)
async def nfc_write(
    request: NfcWriteRequest,
    db: Annotated[AsyncSession, Depends(get_db_session)],
) -> NfcWriteResponse:
    """Encode spool data and write to an NFC tag.

    Supports writing as TigerTag (NTAG213) or Qidi (MIFARE Classic 1K).
    """
    if not is_nfc_enabled():
        return NfcWriteResponse(success=False, message="NFC is not enabled on the server.")

    try:
        from sqlalchemy import select
        from sqlalchemy.orm import selectinload

        from spoolman.database.models import Filament, Spool
        from spoolman.nfc_service import nfc_service

        stmt = (
            select(Spool)
            .options(selectinload(Spool.filament).selectinload(Filament.vendor))
            .where(Spool.id == request.spool_id)
        )
        result = await db.execute(stmt)
        spool = result.unique().scalar_one_or_none()

        if spool is None:
            return NfcWriteResponse(success=False, message=f"Spool with ID {request.spool_id} not found.")

        if request.tag_format == "qidi":
            return await _handle_qidi_write(nfc_service, spool)
        return await _handle_tigertag_write(nfc_service, spool, request.user_message)

    except Exception:
        logger.exception("Error writing NFC tag")
        return NfcWriteResponse(success=False, message="Failed to write NFC tag.")


async def _handle_tigertag_write(nfc_service: "NfcService", spool: "Spool", user_message: str) -> NfcWriteResponse:
    """Write TigerTag format to NTAG213."""
    from spoolman.tigertag_codec import encode_ntag213
    from spoolman.tigertag_lookup import map_spool_to_tigertag

    tag_data = map_spool_to_tigertag(spool)
    tag_data.user_message = user_message
    raw_data = encode_ntag213(tag_data)

    success = await asyncio.to_thread(nfc_service.write_tag, raw_data)
    if success:
        return NfcWriteResponse(success=True, message="TigerTag written successfully.")
    return NfcWriteResponse(success=False, message="Failed to write tag. Ensure NTAG213 tag is placed on reader.")


async def _handle_qidi_write(nfc_service: "NfcService", spool: "Spool") -> NfcWriteResponse:
    """Write Qidi format to MIFARE Classic 1K."""
    from spoolman.qidi_codec import encode_qidi_block
    from spoolman.qidi_lookup import map_spool_to_qidi

    tag_data = map_spool_to_qidi(spool)
    raw_data = encode_qidi_block(tag_data)

    uid = await asyncio.to_thread(nfc_service.write_mifare_classic_block, raw_data)
    if uid is not None:
        uid_hex = uid.hex()
        return NfcWriteResponse(success=True, nfc_tag_uid=uid_hex, message="Qidi tag written successfully.")
    return NfcWriteResponse(
        success=False,
        message="Failed to write Qidi tag. Ensure MIFARE Classic 1K tag is placed on reader.",
    )


@router.post(
    "/encode",
    name="Encode spool as TigerTag binary",
)
async def nfc_encode(
    request: NfcEncodeRequest,
    db: Annotated[AsyncSession, Depends(get_db_session)],
) -> NfcEncodeResponse:
    """Encode spool data as TigerTag Maker binary. Returns base64-encoded 144-byte payload.

    This endpoint does not require NFC hardware — it just generates the binary data.
    """
    try:
        from sqlalchemy import select
        from sqlalchemy.orm import selectinload

        from spoolman.database.models import Filament, Spool
        from spoolman.tigertag_codec import encode_ntag213
        from spoolman.tigertag_lookup import map_spool_to_tigertag

        stmt = (
            select(Spool)
            .options(selectinload(Spool.filament).selectinload(Filament.vendor))
            .where(Spool.id == request.spool_id)
        )
        result = await db.execute(stmt)
        spool = result.unique().scalar_one_or_none()

        if spool is None:
            return NfcEncodeResponse(success=False, message=f"Spool with ID {request.spool_id} not found.")

        tag_data = map_spool_to_tigertag(spool)
        tag_data.user_message = request.user_message
        raw_data = encode_ntag213(tag_data)

        return NfcEncodeResponse(
            success=True,
            binary_b64=base64.b64encode(raw_data).decode("ascii"),
            message="Encoded successfully.",
        )

    except Exception:
        logger.exception("Error encoding TigerTag data")
        return NfcEncodeResponse(success=False, message="Failed to encode TigerTag data.")


class OpenPrintTagDataResponse(BaseModel):
    """Decoded OpenPrintTag data from an NFC-V tag."""

    instance_uuid: str | None = None
    package_uuid: str | None = None
    brand_uuid: str | None = None
    material_uuid: str | None = None
    brand_name: str | None = None
    material_name: str | None = None
    material_type: str | None = None
    material_class: str | None = None
    primary_color_hex: str | None = None
    density: float | None = None
    filament_diameter: float | None = None
    nominal_netto_full_weight: float | None = None
    actual_netto_full_weight: float | None = None
    empty_container_weight: float | None = None
    consumed_weight: float | None = None
    min_print_temperature: int | None = None
    max_print_temperature: int | None = None
    min_bed_temperature: int | None = None
    max_bed_temperature: int | None = None
    drying_temperature: int | None = None
    drying_time: int | None = None


class NfcLookupRequest(BaseModel):
    """Request body for looking up a spool from external NFC data."""

    raw_data_b64: str | None = Field(default=None, description="Base64-encoded raw tag memory.")
    id_product: int | None = Field(default=None, description="TigerTag product/spool ID to look up directly.")
    tag_type: str | None = Field(
        default=None,
        description="Tag type: 'tigertag', 'openprinttag', 'qidi', or null for auto-detect.",
    )
    nfc_tag_uid: str | None = Field(default=None, description="Hex-encoded NFC tag UID (for binding/UUID derivation).")
    auto_create: bool = Field(default=False, description="Auto-create spool if no match found.")


class NfcLookupResponse(BaseModel):
    """Response for NFC lookup endpoint."""

    success: bool
    spool_id: int | None = None
    tag_format: str | None = None
    tag_data: TigerTagDataResponse | None = None
    openprinttag_data: OpenPrintTagDataResponse | None = None
    qidi_data: QidiTagDataResponse | None = None
    message: str = ""


def _detect_tag_format(raw_data: bytes, tag_type: str | None) -> str:
    """Auto-detect tag format from raw bytes, or use explicit tag_type."""
    if tag_type in ("tigertag", "tigertag+", "openprinttag", "qidi"):
        return tag_type
    # NFC-V capability container starts with 0xE1
    if len(raw_data) >= 1 and raw_data[0] == 0xE1:
        return "openprinttag"
    # Check for Qidi format: exactly 16 bytes, bytes 3-15 zero, valid codes
    if len(raw_data) == 16:
        from spoolman.qidi_codec import is_valid_qidi_block

        if is_valid_qidi_block(raw_data):
            return "qidi"
    return "tigertag"


# Serializes auto-creating lookups: without it, two concurrent scans of the same unknown tag
# could both miss the tag_db lookup and both create a spool before either commits a `tag` row.
# The lock is per-process, which matches how Spoolman ships (a single uvicorn worker in the
# Docker entrypoint, the native install, and `poe run`); multi-worker/replica deployments could
# still race. DB-level enforcement alone doesn't close this on its own: the `tag` table's unique
# index on `uid` stops two rows claiming the same UID, but by the time the loser's insert fails
# the duplicate spool has already been created -- the lock is what prevents that in the first
# place when a physical UID is known, and it is the *only* guard for a payload that carries no
# recoverable identity (no product/timestamp, no instance/package UUID) and no reported UID
# either -- see the "no stable identity" caveat on POST /nfc/lookup.
_AUTO_CREATE_LOCK = asyncio.Lock()


async def _create_spool_from_tigertag(  # noqa: C901, PLR0912, PLR0915
    db: AsyncSession,
    tag_data: "TigerTagData",
    nfc_tag_uid: str | None = None,
) -> tuple["Spool", bool]:
    """Create a filament and spool from decoded TigerTag data.

    Resolution order for filament data:
    1. Existing filament with matching external_id
    2. Real-time TigerTag API lookup (requires tag UID + product_id)
    3. TigerTag product cache (by internal API id)
    4. Brand/material name resolution from cached lookup tables
    5. Fallback to raw tag data with generic name

    Returns the spool now holding the tag and whether it was created here: if another spool
    claimed the UID first, the new one is deleted again and that spool is returned instead.

    Raises:
        ValueError: If the UID is not a whole number of bytes. Nothing has been created.
        TagConflictError: If the UID is held by a filament. The new spool has been deleted.

    """
    from spoolman.database import tag as tag_db
    from spoolman.tags import normalize_uid, require_whole_bytes

    # Settled before anything is written, so a UID that cannot be bound is refused without
    # leaving a spool behind. A UID that is not hex at all is skipped as before.
    uid = None
    if nfc_tag_uid:
        try:
            uid = normalize_uid(nfc_tag_uid)
        except ValueError:
            uid = None
        if uid is not None:
            require_whole_bytes(uid)

    external_id = f"tigertag_{tag_data.id_product}" if tag_data.id_product > 0 else None

    existing_filament = None
    if external_id:
        existing_filament = await _find_filament_by_external_id(db, external_id)

    if existing_filament:
        filament_id = existing_filament.id
    else:
        ext_filament = None

        # Strategy 1: Real-time TigerTag API lookup (tag UID + product_id)
        if nfc_tag_uid and tag_data.id_product > 0:
            from spoolman.tigertagdb import lookup_product_by_tag

            ext_filament = await lookup_product_by_tag(nfc_tag_uid, tag_data.id_product)

        # Strategy 2: Product cache (by internal API id)
        if ext_filament is None and tag_data.id_product > 0:
            ext_filament = _lookup_tigertag_product(tag_data.id_product)

        if ext_filament:
            vendor_id = await vendor_db.find_or_create_by_name(db, ext_filament.manufacturer)
            db_filament = await filament_db.create(
                db=db,
                density=ext_filament.density,
                diameter=ext_filament.diameter,
                name=ext_filament.name,
                vendor_id=vendor_id,
                material=ext_filament.material,
                weight=ext_filament.weight,
                color_hex=ext_filament.color_hex,
                settings_extruder_temp=ext_filament.extruder_temp,
                settings_bed_temp=ext_filament.bed_temp,
                external_id=external_id,
            )
            filament_id = db_filament.id
        else:
            # Strategy 3: Resolve brand/material names from TigerTag API caches
            from spoolman.tigertagdb import (
                lookup_brand_name,
                lookup_material_density,
                lookup_material_name,
            )

            brand_name = lookup_brand_name(tag_data.id_brand) if tag_data.id_brand > 0 else None
            material_name = lookup_material_name(tag_data.id_material) if tag_data.id_material > 0 else None
            density = lookup_material_density(tag_data.id_material) if tag_data.id_material > 0 else None
            diameter = tag_data.diameter_mm if tag_data.diameter_mm > 0 else 1.75

            parts = []
            if brand_name:
                parts.append(brand_name)
            if material_name:
                parts.append(material_name)
            if not parts:
                parts.append(f"TigerTag {external_id or 'Unknown'}")
            filament_name = " ".join(parts)

            vendor_id = None
            if brand_name:
                vendor_id = await vendor_db.find_or_create_by_name(db, brand_name)

            db_filament = await filament_db.create(
                db=db,
                density=density or 1.24,
                diameter=diameter,
                name=filament_name,
                vendor_id=vendor_id,
                material=material_name,
                weight=float(tag_data.weight) if tag_data.weight > 0 else None,
                color_hex=tag_data.color_hex if tag_data.color_hex and tag_data.color_hex != "000000" else None,
                settings_extruder_temp=tag_data.nozzle_temp if tag_data.nozzle_temp > 0 else None,
                settings_bed_temp=tag_data.bed_temp if tag_data.bed_temp > 0 else None,
                external_id=external_id,
            )
            filament_id = db_filament.id

    db_spool = await spool_db.create(db=db, filament_id=filament_id)

    if uid is not None:
        # A filament or vendor created above stays if the spool is undone: catalogue entries,
        # not stock, and the winning spool may well share them.
        winner = await tag_db.link_new_spool(db=db, spool_id=db_spool.id, uid=uid, tag_format="tigertag")
        if winner is not None:
            return winner, False
        logger.info("Bound new spool %d to TigerTag uid %s", db_spool.id, uid)

    return db_spool, True


@router.post(
    "/lookup",
    name="Look up spool from NFC tag data",
)
async def nfc_lookup(
    request: NfcLookupRequest,
    db: Annotated[AsyncSession, Depends(get_db_session)],
) -> NfcLookupResponse:
    """Look up a spool from externally-read NFC tag data.

    Auto-detects tag format (TigerTag, OpenPrintTag, or Qidi) from raw bytes,
    or accepts an explicit tag_type. Designed for Klipper/Moonraker
    integrations where the NFC reader is attached to the printer.
    """
    if not request.raw_data_b64 and request.id_product is None:
        return NfcLookupResponse(
            success=False,
            message="Provide either raw_data_b64 or id_product.",
        )

    # Direct id_product lookup (TigerTag shortcut)
    if request.id_product is not None and not request.raw_data_b64:
        return await _lookup_tigertag_by_id(db, request.id_product, uid_hex=request.nfc_tag_uid)

    try:
        raw_data = base64.b64decode(request.raw_data_b64)
    except Exception:
        return NfcLookupResponse(success=False, message="Invalid base64 in raw_data_b64.")

    tag_format = _detect_tag_format(raw_data, request.tag_type)

    if request.auto_create:
        async with _AUTO_CREATE_LOCK:
            # The ownership check reads the DB. Start its transaction snapshot
            # after the preceding reader has finished creating and binding the spool.
            refusal = await _auto_create_refusal(db, request.nfc_tag_uid)
            if refusal is not None:
                return refusal
            return await _dispatch_lookup(db, tag_format, raw_data, request)
    return await _dispatch_lookup(db, tag_format, raw_data, request)


async def _auto_create_refusal(db: AsyncSession, nfc_tag_uid: str | None) -> NfcLookupResponse | None:
    """Say why auto_create cannot go ahead for this tag, or None if it can.

    A spool created by a lookup is found again by the UID of the tag that created it. Where
    that cannot work, every later identical scan would create another spool, silently
    duplicating inventory for as long as the client kept scanning; refusing says what is wrong,
    where inventing a substitute identity would keep a broken integration quiet while
    corrupting the very data it writes.
    """
    if not nfc_tag_uid:
        return NfcLookupResponse(
            success=False,
            message=(
                "auto_create requires nfc_tag_uid: without the tag's UID the created spool could not be found again."
            ),
        )
    from spoolman.tags import normalize_uid, require_whole_bytes

    try:
        require_whole_bytes(normalize_uid(nfc_tag_uid))
    except ValueError as e:
        # Not a UID a new tag could be linked under, so the spool could not be bound to it either.
        return NfcLookupResponse(success=False, message=f"auto_create refused: {e}")
    refusal = await _filament_tag_refusal(db, nfc_tag_uid)
    if refusal is not None:
        return NfcLookupResponse(success=False, message=f"auto_create refused: {refusal}")
    return None


async def _filament_tag_refusal(db: AsyncSession, uid_hex: str | None) -> str | None:
    """Say why a spool must not be created from a tag that identifies a filament, or None.

    A spool created from a tag is found again by that tag's UID. A UID linked to a filament can
    never be linked to the new spool too, so every later identical request would create another
    spool, unbound, duplicating inventory.
    """
    held_by = await _filament_holding_uid(db, uid_hex)
    if held_by is None:
        return None
    return (
        f"tag {uid_hex} is linked to filament {held_by}, not to a spool, "
        "so a spool created from it could not be found again."
    )


async def _filament_holding_uid(db: AsyncSession, uid_hex: str | None) -> int | None:
    """Return the id of the filament this tag UID is linked to, if it is linked to one."""
    if not uid_hex:
        return None
    from spoolman.database import models
    from spoolman.database import tag as tag_db

    try:
        target = await tag_db.find_by_uid(db, uid_hex)
    except ValueError:
        return None
    return target.id if isinstance(target, models.Filament) else None


async def _dispatch_lookup(
    db: AsyncSession,
    tag_format: str,
    raw_data: bytes,
    request: NfcLookupRequest,
) -> NfcLookupResponse:
    """Route a decoded-format lookup to the matching handler."""
    if tag_format == "openprinttag":
        return await _lookup_openprinttag(db, raw_data, request.nfc_tag_uid, request.auto_create)
    if tag_format == "qidi":
        return await _lookup_qidi(db, raw_data, request.nfc_tag_uid, request.auto_create)
    return await _lookup_tigertag(db, raw_data, request.nfc_tag_uid, request.auto_create)


async def _lookup_tigertag(
    db: AsyncSession,
    raw_data: bytes,
    nfc_tag_uid: str | None = None,
    auto_create: bool = False,
) -> NfcLookupResponse:
    """Handle TigerTag lookup from raw binary data."""
    try:
        from spoolman.tigertag_codec import TIGERTAG_PRO_V1, decode_ntag213
        from spoolman.tigertag_lookup import find_spool_by_tigertag

        tag_data = decode_ntag213(raw_data)
        spool = await find_spool_by_tigertag(db, tag_data, uid_hex=nfc_tag_uid)

        if spool is None and auto_create:
            spool, created = await _create_spool_from_tigertag(db, tag_data, nfc_tag_uid=nfc_tag_uid)
            # Not created when another spool claimed the tag first; that one is the answer.
            msg = f"Spool auto-created with ID {spool.id}." if created else "Spool found."
        elif spool is not None:
            msg = "Spool found."
        else:
            msg = "No matching spool found."

        spool_id = spool.id if spool else None

        # Distinguish TigerTag Maker vs TigerTag+ in the response
        detected_format = "tigertag+" if tag_data.id_tigertag == TIGERTAG_PRO_V1 else "tigertag"

        tag_response = TigerTagDataResponse(
            id_tigertag=tag_data.id_tigertag,
            id_product=tag_data.id_product,
            id_material=tag_data.id_material,
            id_diameter=tag_data.id_diameter,
            id_brand=tag_data.id_brand,
            color_hex=tag_data.color_hex,
            weight=tag_data.weight,
            nozzle_temp=tag_data.nozzle_temp,
            bed_temp=tag_data.bed_temp,
            drying_temp=tag_data.drying_temp,
            drying_duration=tag_data.drying_duration,
            timestamp=tag_data.timestamp,
            user_message=tag_data.user_message,
            diameter_mm=tag_data.diameter_mm,
        )

        return NfcLookupResponse(
            success=True,
            spool_id=spool_id,
            tag_format=detected_format,
            tag_data=tag_response,
            message=msg,
        )
    except TagConflictError as e:
        # Something other than a spool holds the tag, a filament say; a spool would have been returned.
        return NfcLookupResponse(success=False, tag_format="tigertag", message=f"auto_create refused: {e}")
    except Exception:
        logger.exception("Error in TigerTag lookup")
        return NfcLookupResponse(success=False, tag_format="tigertag", message="Failed to decode TigerTag data.")


async def _lookup_tigertag_by_id(db: AsyncSession, id_product: int, uid_hex: str | None = None) -> NfcLookupResponse:
    """Handle TigerTag lookup by direct id_product."""
    try:
        from spoolman.tigertag_codec import TigerTagData
        from spoolman.tigertag_lookup import find_spool_by_tigertag

        tag_data = TigerTagData(id_product=id_product)
        spool = await find_spool_by_tigertag(db, tag_data, uid_hex=uid_hex)
        spool_id = spool.id if spool else None

        return NfcLookupResponse(
            success=True,
            spool_id=spool_id,
            tag_format="tigertag",
            message="Spool found." if spool_id else "No matching spool found.",
        )
    except Exception:
        logger.exception("Error in TigerTag ID lookup")
        return NfcLookupResponse(success=False, tag_format="tigertag", message="Failed to look up TigerTag ID.")


async def _lookup_openprinttag(
    db: AsyncSession,
    raw_data: bytes,
    nfc_tag_uid_hex: str | None,
    auto_create: bool,
) -> NfcLookupResponse:
    """Handle OpenPrintTag lookup from raw NFC-V memory."""
    try:
        from spoolman.openprinttag_codec import decode_nfcv_memory
        from spoolman.openprinttag_lookup import (
            create_spool_from_openprinttag,
            find_spool_by_openprinttag,
        )

        nfc_uid = bytes.fromhex(nfc_tag_uid_hex) if nfc_tag_uid_hex else None
        tag_data = decode_nfcv_memory(raw_data, nfc_tag_uid=nfc_uid)

        spool = await find_spool_by_openprinttag(db, tag_data)

        if spool is None and auto_create:
            spool, created = await create_spool_from_openprinttag(db, tag_data)
            # Not created when another spool claimed the tag first; that one is the answer.
            msg = f"Spool auto-created with ID {spool.id}." if created else "Spool found."
        elif spool is not None:
            msg = "Spool found."
        else:
            msg = "No matching spool found."

        spool_id = spool.id if spool else None

        opt_response = OpenPrintTagDataResponse(
            instance_uuid=tag_data.effective_instance_uuid,
            package_uuid=tag_data.package_uuid,
            brand_uuid=tag_data.effective_brand_uuid,
            material_uuid=tag_data.material_uuid,
            brand_name=tag_data.brand_name,
            material_name=tag_data.material_name,
            material_type=tag_data.material_type,
            material_class=tag_data.material_class,
            primary_color_hex=tag_data.primary_color_hex,
            density=tag_data.density,
            filament_diameter=tag_data.filament_diameter,
            nominal_netto_full_weight=tag_data.nominal_netto_full_weight,
            actual_netto_full_weight=tag_data.actual_netto_full_weight,
            empty_container_weight=tag_data.empty_container_weight,
            consumed_weight=tag_data.consumed_weight,
            min_print_temperature=tag_data.min_print_temperature,
            max_print_temperature=tag_data.max_print_temperature,
            min_bed_temperature=tag_data.min_bed_temperature,
            max_bed_temperature=tag_data.max_bed_temperature,
            drying_temperature=tag_data.drying_temperature,
            drying_time=tag_data.drying_time,
        )

        return NfcLookupResponse(
            success=True,
            spool_id=spool_id,
            tag_format="openprinttag",
            openprinttag_data=opt_response,
            message=msg,
        )
    except TagConflictError as e:
        # Something other than a spool holds the tag, a filament say; a spool would have been returned.
        return NfcLookupResponse(success=False, tag_format="openprinttag", message=f"auto_create refused: {e}")
    except Exception:
        logger.exception("Error in OpenPrintTag lookup")
        return NfcLookupResponse(
            success=False, tag_format="openprinttag", message="Failed to decode OpenPrintTag data."
        )


async def _lookup_qidi(
    db: AsyncSession,
    raw_data: bytes,
    nfc_tag_uid_hex: str | None,
    auto_create: bool,
) -> NfcLookupResponse:
    """Handle Qidi tag lookup from raw MIFARE Classic block data."""
    try:
        from spoolman.qidi_codec import decode_qidi_block
        from spoolman.qidi_lookup import create_spool_from_qidi_tag, find_spool_by_qidi_tag

        tag_data = decode_qidi_block(raw_data)
        spool = await find_spool_by_qidi_tag(db, tag_data, tag_uid_hex=nfc_tag_uid_hex)

        if spool is None and auto_create:
            spool, created = await create_spool_from_qidi_tag(db, tag_data, tag_uid_hex=nfc_tag_uid_hex)
            # Not created when another spool claimed the tag first; that one is the answer.
            msg = f"Spool auto-created with ID {spool.id}." if created else "Spool found."
        elif spool is not None:
            msg = "Spool found."
        else:
            msg = "No matching spool found."

        spool_id = spool.id if spool else None

        qidi_response = QidiTagDataResponse(
            material_code=tag_data.material_code,
            color_code=tag_data.color_code,
            manufacturer_code=tag_data.manufacturer_code,
            material_name=tag_data.material_name,
            material_type=tag_data.material_type,
            color_name=tag_data.color_name,
            color_hex=tag_data.color_hex,
        )

        return NfcLookupResponse(
            success=True,
            spool_id=spool_id,
            tag_format="qidi",
            qidi_data=qidi_response,
            message=msg,
        )
    except TagConflictError as e:
        # Something other than a spool holds the tag, a filament say; a spool would have been returned.
        return NfcLookupResponse(success=False, tag_format="qidi", message=f"auto_create refused: {e}")
    except Exception:
        logger.exception("Error in Qidi tag lookup")
        return NfcLookupResponse(success=False, tag_format="qidi", message="Failed to decode Qidi tag data.")


class NfcBindRequest(BaseModel):
    """Request body for binding an NFC tag to an existing spool."""

    spool_id: int = Field(description="The spool ID to bind the tag to.")
    raw_data_b64: str | None = Field(default=None, description="Base64-encoded raw tag memory.")
    tag_type: str | None = Field(default=None, description="Tag type: 'tigertag', 'qidi', or null for auto-detect.")
    id_product: int = Field(default=0, description="TigerTag product ID (used with timestamp for manual binding).")
    timestamp: int = Field(default=0, description="TigerTag timestamp (seconds since 2000-01-01).")
    nfc_tag_uid: str | None = Field(default=None, description="Hex-encoded NFC tag UID.")


class NfcBindResponse(BaseModel):
    """Response for NFC bind endpoint."""

    success: bool
    nfc_tag_id: str | None = None
    tag_data: TigerTagDataResponse | None = None
    qidi_data: QidiTagDataResponse | None = None
    message: str = ""


@router.post(
    "/bind",
    name="Bind NFC tag to existing spool",
)
async def nfc_bind(
    request: NfcBindRequest,
    db: Annotated[AsyncSession, Depends(get_db_session)],
) -> NfcBindResponse:
    """Bind a scanned NFC tag to an existing spool.

    For TigerTag: accepts raw binary or explicit id_product + timestamp.
    For Qidi: requires nfc_tag_uid (MIFARE Classic hardware UID).
    """
    try:
        from sqlalchemy.orm import selectinload

        from spoolman.database.models import Spool

        stmt = (
            select(Spool)
            .options(
                selectinload(Spool.filament).selectinload(Filament.vendor),
                selectinload(Spool.extra),
            )
            .where(Spool.id == request.spool_id)
        )
        result = await db.execute(stmt)
        spool = result.unique().scalar_one_or_none()
        if spool is None:
            return NfcBindResponse(success=False, message=f"Spool with ID {request.spool_id} not found.")

        tag_type = request.tag_type
        if tag_type == "qidi" or (
            tag_type is None and request.nfc_tag_uid and not request.raw_data_b64 and request.id_product == 0
        ):
            # Qidi binding by UID
            return await _bind_qidi(db, spool, request)

        # TigerTag binding
        return await _bind_tigertag(db, spool, request)

    except Exception:
        logger.exception("Error binding NFC tag to spool")
        return NfcBindResponse(success=False, message="Failed to bind NFC tag to spool.")


async def _bind_tigertag(  # noqa: PLR0911
    db: AsyncSession,
    spool: "Spool",
    request: NfcBindRequest,
) -> NfcBindResponse:
    """Handle TigerTag binding.

    Binding a physical tag now always requires its hardware UID (request.nfc_tag_uid): the
    `tag` table this fork's NFC subsystem reads and writes through is keyed on the UID alone
    (see spoolman.database.tag / spoolman.tags), so id_product+timestamp on their own -- while
    still accepted for building the informational `nfc_tag_id` label and `tag_data` echo -- can
    no longer be persisted as a binding by themselves.
    """
    from spoolman.exceptions import TagConflictError
    from spoolman.tigertag_codec import TigerTagData, decode_ntag213
    from spoolman.tigertag_lookup import bind_spool_to_tigertag, make_nfc_tag_id

    tag_response = None
    if request.raw_data_b64:
        try:
            raw_data = base64.b64decode(request.raw_data_b64)
        except Exception:
            return NfcBindResponse(success=False, message="Invalid base64 in raw_data_b64.")
        tag_data = decode_ntag213(raw_data)
        tag_response = TigerTagDataResponse(
            id_tigertag=tag_data.id_tigertag,
            id_product=tag_data.id_product,
            id_material=tag_data.id_material,
            id_diameter=tag_data.id_diameter,
            id_brand=tag_data.id_brand,
            color_hex=tag_data.color_hex,
            weight=tag_data.weight,
            nozzle_temp=tag_data.nozzle_temp,
            bed_temp=tag_data.bed_temp,
            drying_temp=tag_data.drying_temp,
            drying_duration=tag_data.drying_duration,
            timestamp=tag_data.timestamp,
            user_message=tag_data.user_message,
            diameter_mm=tag_data.diameter_mm,
        )
    elif request.id_product > 0 and request.timestamp > 0:
        tag_data = TigerTagData(id_product=request.id_product, timestamp=request.timestamp)
    else:
        return NfcBindResponse(
            success=False,
            message="Provide either raw_data_b64 or both id_product and timestamp.",
        )

    if not request.nfc_tag_uid:
        return NfcBindResponse(
            success=False,
            message="TigerTag binding requires nfc_tag_uid (the physical tag's hardware UID).",
        )

    # Informational only from here on -- matching and binding go through the UID.
    nfc_tag_id = make_nfc_tag_id(tag_data)

    try:
        bound = await bind_spool_to_tigertag(db, spool, request.nfc_tag_uid)
    except ValueError as e:
        return NfcBindResponse(success=False, message=str(e))
    except TagConflictError as e:
        return NfcBindResponse(success=False, message=str(e))

    if bound:
        return NfcBindResponse(
            success=True,
            nfc_tag_id=nfc_tag_id,
            tag_data=tag_response,
            message=f"Tag bound to spool {request.spool_id}.",
        )
    return NfcBindResponse(
        success=True,
        nfc_tag_id=nfc_tag_id,
        tag_data=tag_response,
        message=f"Spool {request.spool_id} is already bound to this tag.",
    )


async def _bind_qidi(db: AsyncSession, spool: "Spool", request: NfcBindRequest) -> NfcBindResponse:
    """Handle Qidi tag binding by UID."""
    from spoolman.exceptions import TagConflictError
    from spoolman.qidi_lookup import bind_spool_to_qidi_tag, make_nfc_tag_id

    if not request.nfc_tag_uid:
        return NfcBindResponse(
            success=False,
            message="Qidi tag binding requires nfc_tag_uid (MIFARE Classic hardware UID).",
        )

    # Informational only from here on -- matching and binding go through the UID.
    nfc_tag_id = make_nfc_tag_id(request.nfc_tag_uid)

    qidi_response = None
    if request.raw_data_b64:
        try:
            from spoolman.qidi_codec import decode_qidi_block

            raw_data = base64.b64decode(request.raw_data_b64)
            tag_data = decode_qidi_block(raw_data)
            qidi_response = QidiTagDataResponse(
                material_code=tag_data.material_code,
                color_code=tag_data.color_code,
                manufacturer_code=tag_data.manufacturer_code,
                material_name=tag_data.material_name,
                material_type=tag_data.material_type,
                color_name=tag_data.color_name,
                color_hex=tag_data.color_hex,
            )
        except Exception:
            pass  # Non-fatal: we can still bind without decoded data

    try:
        bound = await bind_spool_to_qidi_tag(db, spool, request.nfc_tag_uid)
    except ValueError as e:
        return NfcBindResponse(success=False, message=str(e))
    except TagConflictError as e:
        return NfcBindResponse(success=False, message=str(e))

    if bound:
        return NfcBindResponse(
            success=True,
            nfc_tag_id=nfc_tag_id,
            qidi_data=qidi_response,
            message=f"Qidi tag bound to spool {request.spool_id}.",
        )
    return NfcBindResponse(
        success=True,
        nfc_tag_id=nfc_tag_id,
        qidi_data=qidi_response,
        message=f"Spool {request.spool_id} is already bound to this tag.",
    )


class NfcCreateFromTagRequest(BaseModel):
    """Request body for creating a spool from decoded tag data."""

    tag_type: str = Field(default="tigertag", description="Tag type: 'tigertag' or 'qidi'.")
    # TigerTag fields
    id_product: int = Field(default=0, description="TigerTag product ID.")
    id_material: int = Field(default=0, description="TigerTag material type ID.")
    id_diameter: int = Field(default=0, description="TigerTag diameter ID (56=1.75mm, 221=2.85mm).")
    id_brand: int = Field(default=0, description="TigerTag brand ID.")
    color_hex: str = Field(default="", description="Color hex string (without #).")
    weight: int = Field(default=0, description="Filament weight in grams.")
    nozzle_temp: int = Field(default=0, description="Nozzle temperature in C.")
    nozzle_temp_max: int = Field(default=0, description="Max nozzle temperature in C.")
    bed_temp: int = Field(default=0, description="Bed temperature in C.")
    bed_temp_max: int = Field(default=0, description="Max bed temperature in C.")
    drying_temp: int = Field(default=0, description="Drying temperature in C.")
    drying_duration: int = Field(default=0, description="Drying duration in hours.")
    diameter_mm: float = Field(default=0.0, description="Diameter in mm (decoded from id_diameter).")
    timestamp: int = Field(default=0, description="TigerTag timestamp (seconds since 2000-01-01).")
    # Qidi fields
    material_code: int = Field(default=0, description="Qidi material code (1-50).")
    color_code: int = Field(default=0, description="Qidi color code (1-24).")
    # Common
    nfc_tag_uid: str | None = Field(default=None, description="Hex-encoded NFC tag UID.")


class NfcCreateFromTagResponse(BaseModel):
    """Response for creating a spool from tag data."""

    success: bool
    spool_id: int | None = None
    message: str = ""


async def _find_filament_by_external_id(db: AsyncSession, external_id: str) -> Filament | None:
    """Find an existing filament by external_id."""
    stmt = select(Filament).where(Filament.external_id == external_id)
    result = await db.execute(stmt)
    return result.unique().scalar_one_or_none()


def _lookup_tigertag_product(id_product: int) -> "ExternalFilament | None":
    """Look up a product in the TigerTag external DB cache. Returns ExternalFilament or None."""
    try:
        from spoolman import filecache

        data = filecache.get_file_contents("tigertag_filaments.json")
        filaments = json.loads(data)
        target_id = f"tigertag_{id_product}"
        for f in filaments:
            if f.get("id") == target_id:
                from spoolman.externaldb import ExternalFilament

                return ExternalFilament(**f)
    except Exception:
        logger.debug("Could not look up TigerTag product %d in cache", id_product)
    return None


@router.post(
    "/create-from-tag",
    name="Create spool from tag data",
)
async def nfc_create_from_tag(
    request: NfcCreateFromTagRequest,
    db: Annotated[AsyncSession, Depends(get_db_session)],
) -> NfcCreateFromTagResponse:
    """Create a filament and spool from decoded NFC tag data.

    Supports both TigerTag and Qidi tag formats.
    """
    refusal = _odd_length_uid_refusal(request.nfc_tag_uid) or await _filament_tag_refusal(db, request.nfc_tag_uid)
    if refusal is not None:
        return NfcCreateFromTagResponse(success=False, message=f"Not created: {refusal}")
    try:
        # The same lock as auto-creating lookups: a double-tapped submit sends two of these at
        # once, and both would pass the existing-spool check before either had linked the tag.
        async with _AUTO_CREATE_LOCK:
            if request.tag_type == "qidi":
                return await _create_from_qidi_tag(db, request)
            return await _create_from_tigertag_tag(db, request)
    except TagConflictError as e:
        # The tag was linked to a filament after the check above; the new spool is already gone.
        return NfcCreateFromTagResponse(success=False, message=f"Not created: {e}")
    except Exception:
        logger.exception("Error creating spool from tag data")
        return NfcCreateFromTagResponse(success=False, message="Failed to create spool from tag data.")


def _odd_length_uid_refusal(uid_hex: str | None) -> str | None:
    """Say why a spool must not be created for a UID that is not whole bytes, or None.

    The created spool could never be linked to it, so every retry would create another. A UID
    that is not hex at all is left to the create helpers, which skip binding it as before.
    """
    if not uid_hex:
        return None
    from spoolman.tags import normalize_uid, require_whole_bytes

    try:
        uid = normalize_uid(uid_hex)
    except ValueError:
        return None
    try:
        require_whole_bytes(uid)
    except ValueError as e:
        return str(e)
    return None


async def _existing_spool_for_uid(db: AsyncSession, uid_hex: str | None) -> "Spool | None":
    """Retry/double-submit guard: find the spool this physical tag's UID is already bound to.

    The `tag` table is keyed on the UID alone, so without one there is nothing to check
    against and a retry cannot be distinguished from a first submission.
    """
    if not uid_hex:
        return None
    from spoolman.database import tag as tag_db
    from spoolman.tags import normalize_uid

    try:
        uid = normalize_uid(uid_hex)
    except ValueError:
        return None
    return await tag_db.find_spool_by_uid(db, uid)


async def _create_from_tigertag_tag(
    db: AsyncSession,
    request: NfcCreateFromTagRequest,
) -> NfcCreateFromTagResponse:
    """Create spool from TigerTag data."""
    from spoolman.tigertag_codec import TigerTagData

    tag_data = TigerTagData(
        id_product=request.id_product,
        id_material=request.id_material,
        id_diameter=request.id_diameter,
        id_brand=request.id_brand,
        weight=request.weight,
        nozzle_temp=request.nozzle_temp,
        nozzle_temp_max=request.nozzle_temp_max,
        bed_temp=request.bed_temp,
        bed_temp_max=request.bed_temp_max,
        drying_temp=request.drying_temp,
        drying_duration=request.drying_duration,
        timestamp=request.timestamp,
    )
    if request.color_hex:
        tag_data.color_hex = request.color_hex

    existing = await _existing_spool_for_uid(db, request.nfc_tag_uid)
    if existing is not None:
        return NfcCreateFromTagResponse(
            success=True,
            spool_id=existing.id,
            message=f"Spool {existing.id} is already bound to this tag.",
        )

    db_spool, created = await _create_spool_from_tigertag(db, tag_data, nfc_tag_uid=request.nfc_tag_uid)

    return NfcCreateFromTagResponse(
        success=True,
        spool_id=db_spool.id,
        message="Spool created successfully." if created else f"Spool {db_spool.id} is already bound to this tag.",
    )


async def _create_from_qidi_tag(
    db: AsyncSession,
    request: NfcCreateFromTagRequest,
) -> NfcCreateFromTagResponse:
    """Create spool from Qidi tag data."""
    from spoolman.qidi_codec import QidiTagData
    from spoolman.qidi_lookup import create_spool_from_qidi_tag

    tag_data = QidiTagData(
        material_code=request.material_code,
        color_code=request.color_code,
    )

    existing = await _existing_spool_for_uid(db, request.nfc_tag_uid)
    if existing is not None:
        return NfcCreateFromTagResponse(
            success=True,
            spool_id=existing.id,
            message=f"Spool {existing.id} is already bound to this tag.",
        )

    db_spool, created = await create_spool_from_qidi_tag(db, tag_data, tag_uid_hex=request.nfc_tag_uid)

    return NfcCreateFromTagResponse(
        success=True,
        spool_id=db_spool.id,
        message=(
            "Spool created from Qidi tag successfully."
            if created
            else f"Spool {db_spool.id} is already bound to this tag."
        ),
    )
