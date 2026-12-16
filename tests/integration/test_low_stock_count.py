"""The compact badge uses the instance fallback and each filament's explicit threshold."""

from httpx import AsyncClient

from spoolman.database import database, models
from spoolman.database.utils import utc_now
from tests.integration.conftest import QueryCounter

COUNT = "/api/v1/stats/low-stock-count"
FALLBACK = "low_stock_fallback_g"


async def _filament(client: AsyncClient, **fields: float) -> int:
    response = await client.post("/api/v1/filament", json={"density": 1.24, "diameter": 1.75, **fields})
    return response.raise_for_status().json()["id"]


async def _expect_count(client: AsyncClient, expected: int) -> None:
    response = await client.get(COUNT)
    assert response.raise_for_status().json() == {"count": expected}


async def test_low_stock_count_fallback_for_empty_unknown_and_known_stock(
    client: AsyncClient, query_counter: QueryCounter
) -> None:
    await _expect_count(client, 0)
    await _filament(client)  # No spools means zero remaining.
    await _expect_count(client, 1)

    for fields in ({}, {"weight": 200.0}, {"weight": 201.0}):
        filament_id = await _filament(client, **fields)
        (await client.post("/api/v1/spool", json={"filament_id": filament_id})).raise_for_status()
    # Unknown initial weight contributes zero. The default includes 200 g and excludes 201 g.
    query_counter.reset()
    await _expect_count(client, 3)
    assert query_counter.count == 2

    await _filament(client, low_stock_threshold=0)
    await _filament(client, low_stock_threshold=1)
    await _expect_count(client, 4)

    (await client.post(f"/api/v1/setting/{FALLBACK}", json="201")).raise_for_status()
    await _expect_count(client, 5)
    (await client.post(f"/api/v1/setting/{FALLBACK}", json="0")).raise_for_status()
    await _expect_count(client, 1)

    # Legacy rows may contain values outside the setting's expected numeric format.
    async with database.get_session_maker()() as session:
        for raw in ("malformed", "1e309"):
            await session.merge(models.Setting(key=FALLBACK, value=raw, last_updated=utc_now()))
            await session.commit()
            await _expect_count(client, 1)
