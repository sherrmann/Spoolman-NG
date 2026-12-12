"""User-requested measured swatch searches using the public FilamentColors.xyz API."""

import asyncio
import json
import logging
import time
from email.utils import parsedate_to_datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Annotated, Literal

import httpx
from pydantic import BaseModel, Field

from spoolman.env import get_cache_dir

BASE_URL = "https://filamentcolors.xyz"
PAGE_SIZE = 15
MAX_RESPONSE_BYTES = 256 * 1024
MAX_QUERIES = 64
MIN_BACKOFF = 60
CHECK_INTERVAL = 24 * 60 * 60
logger = logging.getLogger(__name__)

_Name = Annotated[str, Field(min_length=1, max_length=300)]
_Id = Annotated[int, Field(strict=True, gt=0)]


class Candidate(BaseModel):
    id: _Id
    manufacturer: _Name
    name: _Name
    material: Annotated[str, Field(max_length=300)]
    color_hex: Annotated[str, Field(pattern=r"^[0-9A-F]{6}$")]
    url: str


class SearchResult(BaseModel):
    candidates: list[Candidate]
    truncated: bool


class _Version(BaseModel):
    db_version: Literal[1]
    db_last_modified: int


class _NamedItem(BaseModel):
    name: _Name


class _Swatch(BaseModel):
    id: _Id
    manufacturer: _NamedItem
    color_name: _Name
    filament_type: _NamedItem | None
    hex_color: Annotated[str, Field(pattern=r"^(?:[a-fA-F0-9]{6})?$")]

    def candidate(self) -> Candidate:
        """Keep the swatch identity and the original measured RGB channels."""
        return Candidate(
            id=self.id,
            manufacturer=self.manufacturer.name,
            name=self.color_name,
            material=self.filament_type.name if self.filament_type else "",
            color_hex=self.hex_color.upper(),
            url=f"{BASE_URL}/swatch/{self.id}/",
        )


class _Page(BaseModel):
    count: Annotated[int, Field(ge=0)]
    results: Annotated[list[_Swatch], Field(max_length=PAGE_SIZE)]


class _Cache(BaseModel):
    version: _Version | None = None
    checked: float = 0
    queries: dict[str, SearchResult] = Field(default_factory=dict, max_length=MAX_QUERIES)


def _read_cache() -> _Cache:
    try:
        return _Cache.model_validate_json((get_cache_dir() / "measured-swatches.json").read_bytes())
    except (OSError, ValueError):
        return _Cache()


def _save_cache(data: bytes) -> None:
    try:
        directory = get_cache_dir()
        directory.mkdir(exist_ok=True, parents=True)
        with TemporaryDirectory(dir=directory) as temp:
            temp_file = Path(temp) / "measured-swatches.json"
            temp_file.write_bytes(data)
            temp_file.replace(directory / temp_file.name)
    except OSError:
        logger.warning("Could not persist the measured swatch cache", exc_info=True)


async def _persist(cache: _Cache) -> None:
    # Cancelling an await cannot stop a running filesystem thread. Keep the caller's lock until
    # its atomic replace has finished so an older snapshot cannot supersede a newer one.
    write = asyncio.create_task(asyncio.to_thread(_save_cache, cache.model_dump_json().encode()))
    try:
        await asyncio.shield(write)
    except asyncio.CancelledError:
        await write
        raise


class ProviderUnavailableError(Exception):
    """The public API is unavailable or returned an unsupported response."""


async def _get_json(client: httpx.AsyncClient, path: str, params: dict[str, str] | None = None) -> bytes:
    async with client.stream("GET", path, params=params) as response:
        response.raise_for_status()
        body = bytearray()
        async for chunk in response.aiter_bytes():
            if len(body) + len(chunk) > MAX_RESPONSE_BYTES:
                raise ProviderUnavailableError
            body.extend(chunk)
        return bytes(body)


def _backoff(exc: Exception) -> float:
    """Honor both HTTP forms of Retry-After, with a minimum one-minute quiet period."""
    if isinstance(exc, httpx.HTTPStatusError):
        retry_after = exc.response.headers.get("Retry-After")
        if retry_after:
            try:
                seconds = (
                    int(retry_after)
                    if retry_after.isdecimal()
                    else parsedate_to_datetime(retry_after).timestamp() - time.time()
                )
                return max(MIN_BACKOFF, float(seconds))
            except (OverflowError, ValueError, TypeError):
                pass
    return MIN_BACKOFF


async def _fetch_page(client: httpx.AsyncClient, manufacturer: str, color: str) -> SearchResult:
    params = {
        "manufacturer__name__icontains": manufacturer,
        "color_name__icontains": color,
        "page_size": str(PAGE_SIZE),
    }
    page = _Page.model_validate_json(await _get_json(client, "/api/swatch/", params))
    return SearchResult(
        candidates=[swatch.candidate() for swatch in page.results if swatch.hex_color],
        truncated=page.count > len(page.results),
    )


class SwatchLookup:
    """Keep bounded, versioned query results across clients and server restarts."""

    def __init__(self) -> None:
        """Load persisted results lazily on the first user search."""
        self._cache: _Cache | None = None
        self._lock = asyncio.Lock()
        self._retry_at = 0.0

    async def search(self, manufacturer: str, color: str) -> SearchResult:
        """Return one filtered page. Concurrent searches share the cache and provider connection budget."""
        key = json.dumps([manufacturer.lower(), color.lower()])
        async with self._lock:
            if self._cache is None:
                self._cache = await asyncio.to_thread(_read_cache)
            cache = self._cache
            check_due = not 0 <= time.time() - cache.checked < CHECK_INTERVAL
            if not check_due and key in cache.queries:
                return cache.queries[key]
            if time.monotonic() < self._retry_at:
                raise ProviderUnavailableError
            try:
                async with httpx.AsyncClient(
                    base_url=BASE_URL, timeout=5, headers={"User-Agent": "Spoolman-NG"}
                ) as client:
                    if check_due:
                        version = _Version.model_validate_json(await _get_json(client, "/api/version/"))
                        if version != cache.version:
                            cache.queries.clear()
                            cache.version = version
                        cache.checked = time.time()
                    if key not in cache.queries:
                        result = await _fetch_page(client, manufacturer, color)
                        if len(cache.queries) >= MAX_QUERIES:
                            del cache.queries[next(iter(cache.queries))]
                        cache.queries[key] = result
            except asyncio.CancelledError:
                # The caller's total deadline may expire during an otherwise responsive byte stream.
                self._retry_at = time.monotonic() + MIN_BACKOFF
                raise
            except (httpx.HTTPError, ValueError, ProviderUnavailableError) as exc:
                # A refusal, rate limit, offline instance or invalid payload must not trigger automatic retries.
                self._retry_at = time.monotonic() + _backoff(exc)
                raise ProviderUnavailableError from exc
            await _persist(cache)
            return cache.queries[key]


lookup = SwatchLookup()
