"""Functions for exporting data."""

import io
from collections.abc import Iterable
from enum import Enum
from typing import Annotated
from urllib.parse import quote

from fastapi import APIRouter, Depends, Query, Response
from fastapi.responses import JSONResponse
from sqlalchemy.ext.asyncio import AsyncSession

from spoolman.api.v1.models import Spool
from spoolman.database import filament, spool, vendor
from spoolman.database.database import get_db_session
from spoolman.database.models import Base
from spoolman.export import dump_as_csv, dump_as_json
from spoolman.export_simplyprint import simplyprint_row
from spoolman.slicer_profiles import SlicerFormat, generate_slicer_profile

# ruff: noqa: D103
router = APIRouter(
    prefix="/export",
    tags=["export"],
)


class ExportFormat(Enum):
    CSV = "csv"
    JSON = "json"


@router.get(
    "/spools",
    name="Export spools",
    description="Export the list of spools in various formats. Filament and vendor data is included.",
)
async def export_spools(
    *,
    db: Annotated[AsyncSession, Depends(get_db_session)],
    fmt: ExportFormat,
    allow_archived: Annotated[
        bool,
        Query(description="Whether to include archived spools in the export."),
    ] = True,
) -> Response:
    all_spools, _ = await spool.find(db=db, allow_archived=allow_archived)
    return await _export(all_spools, fmt, "spools")


@router.get(
    "/filaments",
    name="Export filaments",
    description="Export the list of filaments in various formats. Vendor data is included.",
)
async def export_filaments(
    *,
    db: Annotated[AsyncSession, Depends(get_db_session)],
    fmt: ExportFormat,
) -> Response:
    all_filaments, _ = await filament.find(db=db)
    return await _export(all_filaments, fmt, "filaments")


@router.get(
    "/vendors",
    name="Export vendors",
    description="Export the list of vendors in various formats.",
)
async def export_vendors(
    *,
    db: Annotated[AsyncSession, Depends(get_db_session)],
    fmt: ExportFormat,
) -> Response:
    all_vendors, _ = await vendor.find(db=db)
    return await _export(all_vendors, fmt, "vendors")


@router.get(
    "/simplyprint",
    name="Export spools for SimplyPrint",
    description=(
        "Export the non-archived spools as a JSON array in the format SimplyPrint's Filament Manager "
        "imports (#312). Multi-colour spools export their single colour only (none when the filament has just a "
        "colour list), and extra fields and tags are not included."
    ),
)
async def export_simplyprint(
    *,
    db: Annotated[AsyncSession, Depends(get_db_session)],
) -> Response:
    active_spools, _ = await spool.find(db=db, allow_archived=False)
    return JSONResponse(
        content=[simplyprint_row(Spool.from_db(item)) for item in active_spools],
        headers={"Content-Disposition": 'attachment; filename="spoolman-export.json"'},
    )


@router.get(
    "/filament/{filament_id}/slicer",
    name="Export a filament as a slicer profile",
    description=(
        "Generate a native slicer filament profile for a single filament (#76): a PrusaSlicer / "
        "SuperSlicer config (prusa), an OrcaSlicer / Bambu Studio preset (orca), or a Cura material "
        "(cura). Only the fields Spoolman tracks are emitted; the rest use the slicer's defaults."
    ),
)
async def export_filament_slicer(
    *,
    db: Annotated[AsyncSession, Depends(get_db_session)],
    filament_id: int,
    slicer: Annotated[SlicerFormat, Query(description="Target slicer format.")],
) -> Response:
    fil = await filament.get_by_id(db, filament_id)
    filename, content, media_type = generate_slicer_profile(fil, slicer)
    disposition = (
        f'attachment; filename="{filename}"'
        if filename.isascii()
        else f"attachment; filename*=UTF-8''{quote(filename, safe='')}"
    )
    return Response(
        content=content,
        media_type=media_type,
        headers={"Content-Disposition": disposition},
    )


async def _export(objects: Iterable[Base], fmt: ExportFormat, name: str) -> Response:
    """Export the objects in various formats."""
    buffer = io.StringIO()
    media_type = ""

    if fmt == ExportFormat.CSV:
        media_type = "text/csv"
        await dump_as_csv(objects, buffer)
    elif fmt == ExportFormat.JSON:
        media_type = "application/json"
        await dump_as_json(objects, buffer)
    else:
        raise ValueError(f"Unknown export format: {fmt}")

    return Response(
        content=buffer.getvalue(),
        media_type=media_type,
        # Offer it as a download with a sensible name rather than letting the browser render it.
        # `name` is a fixed literal per endpoint, never user input.
        headers={"Content-Disposition": f'attachment; filename="{name}.{fmt.value}"'},
    )
