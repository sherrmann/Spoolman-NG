"""FilamentColors.xyz lookup through the same read-only route used by the two filament forms."""

import asyncio
import threading
from collections.abc import AsyncIterator
from pathlib import Path

import httpx
import pytest
import respx
from fastapi import FastAPI

from spoolman import measured_swatches as swatches
from spoolman.api.v1 import externaldb

VERSION = f"{swatches.BASE_URL}/api/version/"
PAGE = f"{swatches.BASE_URL}/api/swatch/"
ROUTE = "/api/v1/external/measured-swatches"
QUERY = {"manufacturer": "Prusa", "color": "Orange"}
STAMP = {"db_version": 1, "db_last_modified": 1586021667}


def swatch(number: int, name: str, hex_color: str) -> dict:
    # SwatchSerializer, ManufacturerSerializer and FilamentTypeSerializer, owner revision ce2eedd5.
    return {
        "id": number,
        "slug": f"signal-orange-{number}",
        "manufacturer": {"id": 5, "name": "Prusa", "website": "https://example.org"},
        "color_name": name,
        "filament_type": {"id": 1, "name": "PLA", "parent_type": {"name": "PLA"}},
        "hex_color": hex_color,
        "closest_pantone_1": {"code": "123", "hex_color": "#AAAAAA"},
    }


def page(*rows: dict, total: int | None = None) -> dict:
    return {"count": len(rows) if total is None else total, "results": list(rows), "next": None, "previous": None}


@pytest.fixture
async def client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> AsyncIterator[httpx.AsyncClient]:
    monkeypatch.setattr(swatches, "get_cache_dir", lambda: tmp_path)
    monkeypatch.setattr(swatches, "lookup", swatches.SwatchLookup())
    app = FastAPI()
    app.include_router(externaldb.router, prefix="/api/v1")
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as test_client:
        yield test_client


async def test_ambiguous_measured_candidates_and_permanent_links(
    client: httpx.AsyncClient, respx_mock: respx.MockRouter
):
    respx_mock.get(VERSION).respond(json=STAMP)
    # Numeric swatch detail links are supported by the owner's _get_swatch_args.
    rows = [
        swatch(1, "Signal Orange", "ff7700"),
        swatch(2, "Orange Silk", "FF8000") | {"filament_type": None},
        swatch(3, "Unmeasured", ""),
    ]
    upstream = respx_mock.get(PAGE).respond(json=page(*rows, total=18))
    reply = await client.get(ROUTE, params=QUERY)
    assert reply.status_code == 200
    assert reply.json() == {
        "candidates": [
            {
                "id": 1,
                "manufacturer": "Prusa",
                "name": "Signal Orange",
                "material": "PLA",
                "color_hex": "FF7700",
                "url": f"{swatches.BASE_URL}/swatch/1/",
            },
            {
                "id": 2,
                "manufacturer": "Prusa",
                "name": "Orange Silk",
                "material": "",
                "color_hex": "FF8000",
                "url": f"{swatches.BASE_URL}/swatch/2/",
            },
        ],
        "truncated": True,
    }
    assert dict(upstream.calls.last.request.url.params) == {
        "manufacturer__name__icontains": "Prusa",
        "color_name__icontains": "Orange",
        "page_size": "15",
    }
    assert upstream.call_count == 1


async def test_empty_page_and_normalized_cache_survive_restart(
    client: httpx.AsyncClient,
    respx_mock: respx.MockRouter,
    monkeypatch: pytest.MonkeyPatch,
):
    version = respx_mock.get(VERSION).respond(json=STAMP)
    upstream = respx_mock.get(PAGE).respond(json=page())
    replies = await asyncio.gather(*(client.get(ROUTE, params=QUERY) for _ in range(3)))
    assert all(r.json() == {"candidates": [], "truncated": False} for r in replies)
    monkeypatch.setattr(swatches, "lookup", swatches.SwatchLookup())
    assert (await client.get(ROUTE, params={"manufacturer": " prusa ", "color": "ORANGE"})).json() == replies[0].json()
    assert upstream.call_count == version.call_count == 1


async def test_version_controls_invalidation(
    client: httpx.AsyncClient,
    respx_mock: respx.MockRouter,
    monkeypatch: pytest.MonkeyPatch,
):
    version = respx_mock.get(VERSION).mock(
        side_effect=[
            httpx.Response(200, json=stamp) for stamp in [STAMP, STAMP, STAMP | {"db_last_modified": 1586021668}]
        ]
    )
    upstream = respx_mock.get(PAGE).mock(
        side_effect=[
            httpx.Response(200, json=page()),
            httpx.Response(200, json=page(swatch(3, "Neon Orange", "FF9900"))),
        ]
    )
    monkeypatch.setattr(swatches, "CHECK_INTERVAL", 0)
    for expected_count in [0, 0, 1]:
        reply = await client.get(ROUTE, params=QUERY)
        assert len(reply.json()["candidates"]) == expected_count
    assert version.call_count == 3
    assert upstream.call_count == 2


@pytest.mark.parametrize("failure", [403, 429, 503, "offline", "malformed", "oversized"])
async def test_unavailable_provider_and_no_automatic_retries(
    client: httpx.AsyncClient,
    respx_mock: respx.MockRouter,
    failure: str | int,
):
    respx_mock.get(VERSION).respond(json=STAMP)
    upstream = respx_mock.get(PAGE)
    if failure == "offline":
        upstream.mock(side_effect=httpx.ConnectError("offline"))
    elif failure == "malformed":
        upstream.respond(json={"data": []})
    elif failure == "oversized":
        upstream.respond(content=b" " * (swatches.MAX_RESPONSE_BYTES + 1))
    else:
        upstream.respond(status_code=failure, headers={"Retry-After": "3600"})
    for query in (QUERY, QUERY | {"color": "Yellow"}):
        reply = await client.get(ROUTE, params=query)
        assert reply.status_code == 503
        assert "unavailable" in reply.json()["detail"]
    assert upstream.call_count == 1


async def test_rejects_unsupported_schema_without_swatch_request(
    client: httpx.AsyncClient, respx_mock: respx.MockRouter
):
    respx_mock.get(VERSION).respond(json=STAMP | {"db_version": 2})
    assert (await client.get(ROUTE, params=QUERY)).status_code == 503
    assert len(respx_mock.calls) == 1


@pytest.mark.parametrize(
    "query", [{}, QUERY | {"manufacturer": " "}, QUERY | {"color": ""}, QUERY | {"color": "a" * 101}]
)
async def test_no_provider_request_for_incomplete_queries(
    client: httpx.AsyncClient,
    respx_mock: respx.MockRouter,
    query: dict,
):
    assert (await client.get(ROUTE, params=query)).status_code == 422
    assert not respx_mock.calls


async def test_cancellation_preserves_write_order(
    client: httpx.AsyncClient,
    respx_mock: respx.MockRouter,
    monkeypatch: pytest.MonkeyPatch,
):
    started, finish = threading.Event(), threading.Event()
    snapshots = []

    def save(data: bytes) -> None:
        if not started.is_set():
            started.set()
            assert finish.wait(timeout=5)
        snapshots.append(data)

    monkeypatch.setattr(swatches, "_save_cache", save)
    respx_mock.get(VERSION).respond(json=STAMP)
    respx_mock.get(PAGE).respond(json=page())
    first = asyncio.create_task(swatches.lookup.search("Prusa", "Orange"))
    assert await asyncio.to_thread(started.wait, 5)
    first.cancel()
    second = asyncio.create_task(client.get(ROUTE, params=QUERY | {"color": "Green"}))
    try:
        # Let both requests advance while the older filesystem write is still in flight.
        await asyncio.sleep(0)
        assert not first.done()
    finally:
        finish.set()
    with pytest.raises(asyncio.CancelledError):
        await first
    assert (await second).status_code == 200
    assert len(snapshots) == 2
    assert b"green" not in snapshots[0]
    assert b"green" in snapshots[1]


async def test_slow_stream_deadline_enters_backoff(
    client: httpx.AsyncClient,
    respx_mock: respx.MockRouter,
):
    started = asyncio.Event()
    respx_mock.get(VERSION).respond(json=STAMP)

    requests = []

    async def slow_response(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        started.set()
        await asyncio.Event().wait()
        raise AssertionError("the provider request should have been cancelled")

    respx_mock.get(PAGE).mock(side_effect=slow_response)
    pending = asyncio.create_task(client.get(ROUTE, params=QUERY))
    await asyncio.wait_for(started.wait(), timeout=5)
    pending.cancel()
    with pytest.raises(asyncio.CancelledError):
        await pending
    assert (await client.get(ROUTE, params=QUERY)).status_code == 503
    assert len(requests) == 1
