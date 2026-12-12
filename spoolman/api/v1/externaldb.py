"""External database API."""

import asyncio
import json
import logging
import os
import re
from pathlib import Path
from typing import Annotated

import httpx
from fastapi import APIRouter, HTTPException, Query, Response
from fastapi.responses import FileResponse, JSONResponse
from pydantic import ValidationError

from spoolman import filecache, measured_swatches
from spoolman.env import is_tigertag_enabled
from spoolman.externaldb import ExternalFilament, ExternalMaterial, get_filaments_file, get_materials_file
from spoolman.tigertagdb import get_tigertag_filaments_file

router = APIRouter(
    prefix="/external",
    tags=["external"],
)


logger = logging.getLogger(__name__)


@router.get("/measured-swatches", name="Find measured swatches on FilamentColors.xyz")
async def find_measured_swatches(
    manufacturer: Annotated[str, Query(min_length=1, max_length=100)],
    color: Annotated[str, Query(min_length=1, max_length=100)],
) -> measured_swatches.SearchResult:
    """Search a bounded page on explicit request. Choosing a result is a separate form action."""
    manufacturer, color = manufacturer.strip(), color.strip()
    if not manufacturer or not color:
        raise HTTPException(status_code=422, detail="Enter a manufacturer and color name.")
    try:
        return await asyncio.wait_for(measured_swatches.lookup.search(manufacturer, color), timeout=12)
    except (measured_swatches.ProviderUnavailableError, asyncio.TimeoutError) as exc:
        raise HTTPException(status_code=503, detail="FilamentColors.xyz is unavailable.") from exc


DEFAULT_3DFP_BASE_URL = "https://3dfilamentprofiles.com"


def get_3dfp_base_url() -> str:
    """Get the base URL for 3D Filament Profiles lookups.

    Overridable via EXTERNAL_3DFP_URL so tests (and users behind proxies/mirrors)
    can point profile imports somewhere other than the live third-party site.
    """
    return os.getenv("EXTERNAL_3DFP_URL", DEFAULT_3DFP_BASE_URL).rstrip("/")


def _load_filament_source(path: Path, source: str) -> list[dict]:
    """Read a filament JSON cache file, tagging each entry with its source. Returns [] on any error."""
    try:
        if not path.exists():
            return []
        data = json.loads(path.read_bytes())
        for entry in data:
            # Not setdefault: the synced SpoolmanDB file is written through ExternalFilament, so
            # every entry already carries "source": null, which setdefault would leave alone.
            if entry.get("source") is None:
                entry["source"] = source
    except Exception:
        logger.exception("Failed to load %s filaments", source)
        return []
    return data


def _validate_external_filament(entry: dict) -> ExternalFilament | None:
    """Validate one raw entry; return None (and log) if it does not conform."""
    try:
        return ExternalFilament.model_validate(entry)
    except ValidationError:
        logger.warning("Skipping malformed external filament entry: %s", entry.get("id", "<unknown>"))
        return None


@router.get(
    "/filament",
    name="Get all external filaments",
    response_model_exclude_none=True,
)
async def filaments(
    manufacturer: Annotated[
        str | None,
        Query(description="Filter by manufacturer (case-insensitive substring)."),
    ] = None,
    name: Annotated[
        str | None,
        Query(description="Filter by filament name (case-insensitive substring)."),
    ] = None,
    material: Annotated[
        str | None,
        Query(description="Filter by material (case-insensitive substring)."),
    ] = None,
    color_hex: Annotated[
        str | None,
        Query(description="Filter by exact single-colour hex, with or without a leading '#'."),
    ] = None,
    diameter: Annotated[
        float | None,
        Query(description="Filter by exact filament diameter in mm."),
    ] = None,
    weight: Annotated[
        float | None,
        Query(description="Filter by exact net spool weight in grams."),
    ] = None,
    external_id: Annotated[
        str | None,
        Query(alias="id", description="Filter by exact external filament ID."),
    ] = None,
) -> list[ExternalFilament]:
    """Get all external filaments from all sources, optionally filtered.

    All filters are optional and combined with AND; text filters are case-insensitive
    substring matches. Passing none reproduces the previous "return everything" behaviour,
    so this stays backward compatible while letting constrained clients (ESP32/Bambu-tag
    readers) fetch a narrow slice instead of the whole multi-MB catalog. Issue #108.
    """
    merged: list[dict] = _load_filament_source(get_filaments_file(), "spoolmandb")
    if is_tigertag_enabled():
        merged.extend(_load_filament_source(get_tigertag_filaments_file(), "tigertag"))

    # Return validated models so FastAPI applies the declared response_model (validation +
    # exclude_none) instead of emitting the raw merged dicts; malformed entries are dropped above
    # rather than 500-ing the whole endpoint.
    result = [model for model in (_validate_external_filament(e) for e in merged) if model is not None]

    if manufacturer is not None:
        needle = manufacturer.lower()
        result = [f for f in result if needle in f.manufacturer.lower()]
    if name is not None:
        needle = name.lower()
        result = [f for f in result if needle in f.name.lower()]
    if material is not None:
        needle = material.lower()
        result = [f for f in result if needle in f.material.lower()]
    if color_hex is not None:
        needle = color_hex.lstrip("#").lower()
        result = [f for f in result if f.color_hex is not None and f.color_hex.lower() == needle]
    if diameter is not None:
        result = [f for f in result if f.diameter == diameter]
    if weight is not None:
        result = [f for f in result if f.weight == weight]
    if external_id is not None:
        result = [f for f in result if f.id == external_id]

    return result


# The merged catalog, parsed once and kept until a source file changes. Paired with each
# entry's lowercased "manufacturer name material" search text, built once rather than per
# search: a search pages through the whole catalog, once per page.
#
# The key holds each source file's mtime and size, how many times this process has rewritten it
# (a filesystem with one-second mtime granularity reports the same stamp for two writes of the
# same size in the same second; the stat still catches a write from another process), and
# whether TigerTag is enabled, since that decides which sources are merged.
_Stamp = tuple[float, int, int]
_CatalogKey = tuple[_Stamp | None, _Stamp | None, bool]
_catalog_cache: tuple[_CatalogKey, list[tuple[str, ExternalFilament]]] | None = None


def _file_stamp(path: Path) -> _Stamp | None:
    try:
        stat = path.stat()
    except OSError:
        return None
    return (stat.st_mtime, stat.st_size, filecache.generation(path.name))


def _load_search_catalog() -> list[tuple[str, ExternalFilament]]:
    """Return the merged SpoolmanDB and TigerTag catalog with each entry's search text."""
    global _catalog_cache  # noqa: PLW0603
    tigertag = is_tigertag_enabled()
    key: _CatalogKey = (
        _file_stamp(get_filaments_file()),
        _file_stamp(get_tigertag_filaments_file()) if tigertag else None,
        tigertag,
    )
    if _catalog_cache is None or _catalog_cache[0] != key:
        merged = _load_filament_source(get_filaments_file(), "spoolmandb")
        if tigertag:
            merged.extend(_load_filament_source(get_tigertag_filaments_file(), "tigertag"))
        models = [model for model in (_validate_external_filament(e) for e in merged) if model is not None]
        _catalog_cache = (key, [(f"{f.manufacturer} {f.name} {f.material}".lower(), f) for f in models])
    return _catalog_cache[1]


def search_filaments(query: str, limit: int, offset: int = 0) -> tuple[list[ExternalFilament], int]:
    """Search the merged external catalog: every whitespace-separated word must appear.

    Words match case-insensitively as substrings of "manufacturer name material". Matches
    keep catalog order (SpoolmanDB first, then TigerTag), so `offset` and `limit` page
    through them consistently. Returns the requested page and the total number of matches.
    """
    words = query.lower().split()
    if not words:
        return [], 0
    matches = [f for haystack, f in _load_search_catalog() if all(word in haystack for word in words)]
    return matches[offset : offset + limit], len(matches)


@router.get(
    "/filament/search",
    name="Search external filaments",
    response_model_exclude_none=True,
)
async def search_external_filaments(
    response: Response,
    query: Annotated[
        str,
        Query(
            description="Search query, matched word by word against manufacturer, name and material.",
            examples=["polymaker pla"],
        ),
    ],
    limit: Annotated[
        int,
        Query(ge=1, le=100, description="Maximum number of results to return."),
    ] = 20,
    offset: Annotated[
        int,
        Query(ge=0, description="Number of matches to skip, for paging through the results."),
    ] = 0,
) -> list[ExternalFilament]:
    """Search the external filament catalog (SpoolmanDB, plus TigerTag when enabled).

    Filters server-side so a client does not have to download the whole catalog to search
    it. The total number of matches is returned in the x-total-count header.
    """
    items, total = search_filaments(query, limit, offset)
    response.headers["x-total-count"] = str(total)
    return items


@router.get(
    "/material",
    name="Get all external materials",
    response_model_exclude_none=True,
    response_model=list[ExternalMaterial],
)
async def materials() -> Response:
    """Get all external materials, or an empty list before the first successful sync."""
    path = get_materials_file()
    if not path.is_file():
        # Match /filament on a new or disconnected installation. Never cache a cold start.
        return JSONResponse([], headers={"Cache-Control": "no-store"})
    return FileResponse(path=path, media_type="application/json")


@router.get(
    "/profile/{profile_id}",
    name="Get external filament by 3D Filament Profiles ID",
    response_model_exclude_none=True,
)
async def profile(profile_id: str) -> dict:
    """Fetch filament data from 3dfilamentprofiles.com."""
    if not profile_id.isdigit():
        raise HTTPException(status_code=400, detail="Invalid profile ID; expected a numeric ID.")
    url = f"{get_3dfp_base_url()}/filament/details/{profile_id}"
    try:
        headers = {
            "User-Agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
            )
        }
        async with httpx.AsyncClient() as client:
            response = await client.get(url, follow_redirects=True, headers=headers)
            response.raise_for_status()
            html = response.text
    except httpx.HTTPError as e:
        logger.exception("Failed to fetch filament profile %s", profile_id)
        raise HTTPException(status_code=400, detail="Failed to fetch filament profile") from e

    data = parse_3dfp_html(html)
    if data is None:
        raise HTTPException(status_code=404, detail="Filament profile information not found in HTML")
    return data


def parse_3dfp_html(html: str) -> dict | None:  # noqa: C901, PLR0912, PLR0915
    r"""Parse a 3dfilamentprofiles.com details page into a filament data dict.

    The page embeds the profile as escaped JSON (``\"brand_name\":\"...\"``).
    Returns the extracted fields, or ``None`` when no recognisable brand line is
    present (the caller maps that to a 404). Pure: no network or file I/O, so it
    can be unit-tested against fixture HTML.
    """
    data: dict = {}

    for line in html.splitlines():
        if '\\"brand_name\\":\\"' in line:
            brand_match = re.search(r'\\"brand_name\\":\\"([^"\\]+)\\"', line)
            if not brand_match or not brand_match.group(1).strip():
                continue

            data["manufacturer"] = brand_match.group(1).strip()

            material_match = re.search(r'\\"material\\":\\"([^"\\]+)\\"', line)
            if material_match:
                data["material"] = material_match.group(1)

            material_type_match = re.search(r'\\"material_type\\":\\"([^"\\]+)\\"', line)
            if material_type_match:
                data["material_type"] = material_type_match.group(1)

            color_match = re.search(r'\\"color\\":\\"([^"\\]+)\\"', line)
            if color_match:
                data["color"] = color_match.group(1)

            rgb_match = re.search(r'\\"rgb\\":\\"#([^"\\]+)\\"', line)
            if rgb_match:
                data["color_hex"] = rgb_match.group(1)

            density_match = re.search(r'\\"density\\":([\d\.]+)', line)
            if density_match:
                data["density"] = float(density_match.group(1))

            diameter_match = re.search(r'\\"diameter\\":([\d\.]+)', line)
            if diameter_match:
                data["diameter"] = float(diameter_match.group(1)) / 1000.0

            weight_match = re.search(r'\\"nominal_weight\\":([\d\.]+)', line)
            if weight_match:
                data["weight"] = float(weight_match.group(1))

            spool_weight_match = re.search(r'\\"spool_weight\\":([\d\.]+)', line)
            if spool_weight_match:
                data["spool_weight"] = float(spool_weight_match.group(1))

            # Keep the midpoint as the single recommended value (so existing consumers are unchanged)
            # but also carry the manufacturer's min/max range through instead of discarding it (#112).
            temp_max_match = re.search(r'\\"temp_max\\":([\d\.]+)', line)
            temp_min_match = re.search(r'\\"temp_min\\":([\d\.]+)', line)
            if temp_max_match and temp_min_match:
                temp_min = int(temp_min_match.group(1))
                temp_max = int(temp_max_match.group(1))
                data["extruder_temp"] = (temp_max + temp_min) // 2
                data["extruder_temp_min"] = temp_min
                data["extruder_temp_max"] = temp_max

            bed_temp_max_match = re.search(r'\\"bed_temp_max\\":([\d\.]+)', line)
            bed_temp_min_match = re.search(r'\\"bed_temp_min\\":([\d\.]+)', line)
            if bed_temp_max_match and bed_temp_min_match:
                bed_temp_min = int(bed_temp_min_match.group(1))
                bed_temp_max = int(bed_temp_max_match.group(1))
                data["bed_temp"] = (bed_temp_max + bed_temp_min) // 2
                data["bed_temp_min"] = bed_temp_min
                data["bed_temp_max"] = bed_temp_max

            name_parts = []
            if "color" in data:
                name_parts.append(data["color"])
            if data.get("material_type"):
                name_parts.append(data["material_type"])
            if "material" in data:
                name_parts.append(data["material"])
            if name_parts:
                data["name"] = " ".join(name_parts)

            # Check for multi-color in the full HTML
            data_color_match = re.search(r'data-color="([^"]+)"', html)
            if data_color_match:
                color_hexes_raw = data_color_match.group(1).replace(" ", "").split(",")
                if len(color_hexes_raw) > 1:
                    data["color_hexes"] = [c.lstrip("#") for c in color_hexes_raw]
                    # By default use longitudinal for gradual or coaxial, since we
                    # can't tell, but coaxial is a good fallback for multi-color.
                    data["multi_color_direction"] = "coaxial"
                elif len(color_hexes_raw) == 1:
                    data["color_hex"] = color_hexes_raw[0].lstrip("#")

            return data

    return None
