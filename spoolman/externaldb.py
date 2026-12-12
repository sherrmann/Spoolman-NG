"""Functions for syncing data from an external database of manufacturers, filaments, materials, etc."""

import datetime
import logging
import os
import sqlite3
from collections.abc import Iterator
from enum import Enum
from pathlib import Path
from urllib.parse import urljoin

import anysqlite
import hishel
import httpx
from hishel.httpx import AsyncCacheClient, AsyncCacheTransport
from pydantic import BaseModel, Field, RootModel, ValidationError, field_validator
from scheduler.asyncio.scheduler import Scheduler

from spoolman import filecache
from spoolman.env import get_cache_dir
from spoolman.purchase_options import PurchaseCatalog

logger = logging.getLogger(__name__)


DEFAULT_EXTERNAL_DB_URL = "https://sherrmann.github.io/SpoolmanDB/"
DEFAULT_EXTERNAL_DB_NAME = "SpoolmanDB"
DEFAULT_SYNC_INTERVAL = 3600

purchase_catalog = PurchaseCatalog()

offline_policy = hishel.SpecificationPolicy(cache_options=hishel.CacheOptions(allow_stale=True))


def _build_in_memory_cache_storage() -> hishel.AsyncSqliteStorage:
    """Build a hishel storage backed by a private in-memory SQLite database.

    hishel treats ``database_path`` as a real filesystem path: it resolves the value to
    ``<cache_dir>/<name>``, so ``database_path=":memory:"`` does NOT open an in-memory
    database — it tries to create a file literally named ``:memory:`` (invalid on Windows
    NTFS, and a stray real file on POSIX). Instead we hand hishel a ready-made in-memory
    connection so it never resolves a path. Construction is synchronous (this runs at
    import time), so we wrap a plain ``sqlite3`` connection in anysqlite's async wrapper
    rather than awaiting ``anysqlite.connect``. ``check_same_thread=False`` is required
    because anysqlite drives the connection from its worker-thread pool.
    """
    connection = anysqlite.Connection(sqlite3.connect(":memory:", check_same_thread=False))
    return hishel.AsyncSqliteStorage(connection=connection)


try:
    cache_dir = get_cache_dir()
    cache_dir.mkdir(parents=True, exist_ok=True)
    cache_path = cache_dir / "hishel.sqlite"
    # AsyncSqliteStorage opens the database lazily, so touch the file now to surface an
    # unwritable cache directory here and fall back to an in-memory cache instead of
    # failing on the first sync (the old AsyncFileStorage raised at construction time).
    cache_path.touch(exist_ok=True)
    cache_storage = hishel.AsyncSqliteStorage(database_path=cache_path)
except OSError:
    logger.warning(
        "Failed to setup disk-based cache, the path %s may not be writable. Using in-memory cache instead as fallback.",
        str(get_cache_dir().resolve()),
    )
    cache_storage = _build_in_memory_cache_storage()


class SpoolType(Enum):
    PLASTIC = "plastic"
    CARDBOARD = "cardboard"
    METAL = "metal"


class Finish(Enum):
    MATTE = "matte"
    GLOSSY = "glossy"


class MultiColorDirection(Enum):
    COAXIAL = "coaxial"
    LONGITUDINAL = "longitudinal"


class Pattern(Enum):
    MARBLE = "marble"
    SPARKLE = "sparkle"


class ExternalFilament(BaseModel):
    id: str = Field(description="A unique ID for this filament.", examples=["polymaker_pla_polysonicblack_1000_175"])
    manufacturer: str = Field(description="Filament manufacturer.", examples=["Polymaker"])
    name: str = Field(description="Filament name.", examples=["Polysonic\u2122 Black"])
    material: str = Field(description="Filament material.", examples=["PLA"])
    density: float = Field(description="Density in g/cm3.", examples=[1.23])
    weight: float = Field(description="Net weight of a single spool.", examples=[1000])
    spool_weight: float | None = Field(default=None, description="Weight of an empty spool.", examples=[140])
    spool_type: SpoolType | None = Field(None, description="Type of spool.", examples=[SpoolType.PLASTIC])
    diameter: float = Field(description="Filament in mm.", examples=[1.75])
    color_hex: str | None = Field(
        default=None,
        description="Filament color code in hex format, for single-color filaments.",
        examples=["2c3232"],
    )
    color_hexes: list[str] | None = Field(
        default=None,
        description="For multi-color filaments. List of hex color codes in hex format.",
        examples=[["2c3232", "5f5f5f"]],
    )
    extruder_temp: int | None = Field(default=None, description="Extruder/nozzle temperature in °C.", examples=[210])
    bed_temp: int | None = Field(default=None, description="Bed temperature in °C.", examples=[50])
    extruder_temp_min: int | None = Field(
        default=None,
        description="Low end of the recommended extruder temperature range in °C.",
        examples=[205],
    )
    extruder_temp_max: int | None = Field(
        default=None,
        description="High end of the recommended extruder temperature range in °C.",
        examples=[225],
    )
    bed_temp_min: int | None = Field(
        default=None,
        description="Low end of the recommended bed temperature range in °C.",
        examples=[50],
    )
    bed_temp_max: int | None = Field(
        default=None,
        description="High end of the recommended bed temperature range in °C.",
        examples=[60],
    )
    finish: Finish | None = Field(default=None, description="Finish of the filament.", examples=[Finish.MATTE])
    multi_color_direction: MultiColorDirection | None = Field(
        default=None,
        description="Direction of multi-color filaments.",
        examples=[MultiColorDirection.COAXIAL],
    )
    pattern: Pattern | None = Field(default=None, description="Pattern of the filament.", examples=[Pattern.MARBLE])
    translucent: bool = Field(default=False, description="Whether the filament is translucent.")
    glow: bool = Field(default=False, description="Whether the filament is glow-in-the-dark.")
    source: str | None = Field(default=None, description="Data source: 'spoolmandb' or 'tigertag'.")
    eans: list[str] | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
        description="Catalog barcodes for this packaged spool variant.",
    )

    @field_validator("eans", mode="before")
    @classmethod
    def valid_eans(cls, value: object) -> list[str] | None:
        """Ignore unusable optional barcodes without dropping the filament from the inventory catalog."""
        if not isinstance(value, list):
            return None
        return [ean for ean in value if isinstance(ean, str) and ean.isascii() and ean.isdecimal()] or None


class ExternalFilamentsFile(RootModel):
    root: list[ExternalFilament]

    def __iter__(self) -> Iterator[ExternalFilament]:
        """Iterate over the filaments."""
        return iter(self.root)

    def __getitem__(self, index: int) -> ExternalFilament:
        """Get a specific filament by index."""
        return self.root[index]


class ExternalMaterial(BaseModel):
    material: str = Field(examples=["PLA"])
    density: float = Field(examples=[1.24])
    extruder_temp: int | None = Field(default=None, description="Extruder/nozzle temperature in °C.", examples=[210])
    bed_temp: int | None = Field(default=None, description="Bed temperature in °C.", examples=[50])


class ExternalMaterialsFile(RootModel):
    root: list[ExternalMaterial]

    def __iter__(self) -> Iterator[ExternalMaterial]:
        """Iterate over the materials."""
        return iter(self.root)

    def __getitem__(self, index: int) -> ExternalMaterial:
        """Get a specific material by index."""
        return self.root[index]


def get_external_db_url() -> str:
    """Get the external database URL from environment variables. Defaults to DEFAULT_EXTERNAL_DB_URL."""
    return os.getenv("EXTERNAL_DB_URL", DEFAULT_EXTERNAL_DB_URL)


def get_external_db_name() -> str:
    """Get the display name for the external filament library. Defaults to DEFAULT_EXTERNAL_DB_NAME.

    Operators can point EXTERNAL_DB_URL at their own catalog; this lets them label it accordingly
    in the UI instead of showing the "SpoolmanDB" default.
    """
    return os.getenv("EXTERNAL_DB_NAME", DEFAULT_EXTERNAL_DB_NAME)


def get_external_db_sync_interval() -> int:
    """Get the external database sync interval from environment variables. Defaults to DEFAULT_SYNC_INTERVAL."""
    raw = os.getenv("EXTERNAL_DB_SYNC_INTERVAL")
    if raw is None:
        return DEFAULT_SYNC_INTERVAL
    try:
        return int(raw)
    except ValueError:
        logger.warning(
            "Invalid EXTERNAL_DB_SYNC_INTERVAL value %r, falling back to default of %d seconds.",
            raw,
            DEFAULT_SYNC_INTERVAL,
        )
        return DEFAULT_SYNC_INTERVAL


async def _download_file(url: str) -> bytes:
    """Download a file from a URL and return the contents as a string.

    Uses a file-based cache.
    """
    try:
        async with AsyncCacheClient(storage=cache_storage) as client:
            response = await client.get(url)
    except httpx.TransportError as error:
        # A disconnected installation can reuse a previous response if its cache
        # directives permit it. A cache miss should propagate the original error.
        def unavailable(_request: httpx.Request, cause: httpx.TransportError = error) -> httpx.Response:
            raise cause

        transport = AsyncCacheTransport(httpx.MockTransport(unavailable), storage=cache_storage, policy=offline_policy)
        async with httpx.AsyncClient(transport=transport) as client:
            response = await client.get(url)
    response.raise_for_status()
    return response.read()


def _parse_filaments_from_bytes(data: bytes) -> ExternalFilamentsFile:
    """Parse a bytes string into a list of ExternalFilament objects."""
    return ExternalFilamentsFile.parse_raw(data)


def _parse_materials_from_bytes(data: bytes) -> ExternalMaterialsFile:
    """Parse a bytes string into a list of ExternalMaterial objects."""
    return ExternalMaterialsFile.parse_raw(data)


def _write_to_local_cache(filename: str, data: bytes) -> None:
    """Write data to the local cache."""
    filecache.update_file(filename, data)


def get_filaments_file() -> Path:
    """Get the path to the filaments file."""
    return filecache.get_file("filaments.json")


def get_materials_file() -> Path:
    """Get the path to the materials file."""
    return filecache.get_file("materials.json")


async def _sync_purchase_options(url: str, filaments: ExternalFilamentsFile) -> PurchaseCatalog:
    """Read the optional sibling artifact. Older catalogs provide only filaments and materials."""
    try:
        data = await _download_file(urljoin(url, "purchase_options.json"))
        return PurchaseCatalog.parse(data, ((f.id, f.eans) for f in filaments if f.eans))
    except httpx.HTTPStatusError as exc:
        if exc.response.status_code != httpx.codes.NOT_FOUND:
            logger.warning("Purchase options unavailable: HTTP %d", exc.response.status_code)
    except (httpx.RequestError, ValidationError):
        logger.warning("Could not load the purchase options catalog.")
    return PurchaseCatalog()


async def _sync() -> None:
    global purchase_catalog  # noqa: PLW0603
    logger.info("Syncing external DB.")

    url = get_external_db_url()

    try:
        filaments = _parse_filaments_from_bytes(await _download_file(urljoin(url, "filaments.json")))
        materials = _parse_materials_from_bytes(await _download_file(urljoin(url, "materials.json")))
    except (httpx.HTTPError, ValidationError) as exc:
        # Scheduler jobs may run while offline. Keep the last complete pair and retry
        # on the normal schedule. A feed URL or response can contain private details.
        logger.warning("External catalog unavailable (%s). Keeping existing cache.", type(exc).__name__)
        return

    _write_to_local_cache("filaments.json", filaments.json().encode())
    _write_to_local_cache("materials.json", materials.json().encode())
    purchase_catalog = await _sync_purchase_options(url, filaments)

    logger.info(
        "External DB synced. Filaments: %d, Materials: %d",
        len(filaments.root),
        len(materials.root),
    )


def schedule_tasks(scheduler: Scheduler) -> None:
    """Schedule tasks to be executed by the provided scheduler.

    Args:
        scheduler: The scheduler to use for scheduling tasks.

    """
    if len(get_external_db_url().strip()) == 0:
        logger.info("External DB URL is empty. Skipping sync.")
        return

    logger.info("Scheduling external DB sync.")

    # Run once on startup
    scheduler.once(datetime.timedelta(seconds=0), _sync)  # type: ignore[arg-type]

    sync_interval = get_external_db_sync_interval()
    if sync_interval > 0:
        scheduler.cyclic(datetime.timedelta(seconds=sync_interval), _sync)  # type: ignore[arg-type]
    else:
        logger.info("Sync interval is 0, skipping periodic sync of external db.")
