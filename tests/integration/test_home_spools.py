"""The Home read preserves the spool data used by the dashboard."""

from httpx import AsyncClient

from spoolman.database import database, models
from tests.integration.conftest import QueryCounter

HOME_SPOOLS = "/api/v1/stats/home-spools"


async def test_home_spools_empty(client: AsyncClient) -> None:
    response = await client.get(HOME_SPOOLS)
    response.raise_for_status()
    assert response.json() == []


async def test_home_spools_match_the_full_active_inventory(client: AsyncClient, query_counter: QueryCounter) -> None:
    async def create(path: str, body: dict) -> dict:
        response = await client.post(f"/api/v1/{path}", json=body)
        response.raise_for_status()
        return response.json()

    material = await create("filament", {"density": 1.24, "diameter": 1.75, "weight": 1000, "price": 25})
    unknown = await create("filament", {"density": 1.24, "diameter": 1.75})
    inherited = await create(
        "spool",
        {
            "filament_id": material["id"],
            "used_weight": 250,
            "price": 0,
            "last_used": "2026-12-13T07:55:00.123+01:00",
            "location": "Dry box",
        },
    )
    zero = await create("spool", {"filament_id": material["id"], "initial_weight": 0, "used_weight": 12})
    missing = await create("spool", {"filament_id": unknown["id"]})
    await create("spool", {"filament_id": material["id"], "archived": True})

    large_id = 9_007_199_254_740_999
    async with database.get_session_maker()() as session:
        legacy = await session.get(models.Spool, inherited["id"])
        assert legacy is not None
        legacy.initial_weight = None
        legacy.archived = None
        large = await session.get(models.Spool, missing["id"])
        assert large is not None
        large.id = large_id
        await session.commit()

    full = await client.get("/api/v1/spool", params={"sort": "id:asc"})
    full.raise_for_status()
    query_counter.reset()
    compact = await client.get(HOME_SPOOLS)
    compact.raise_for_status()
    assert query_counter.count == 1
    expected = [
        {
            "id": row["id"],
            "filament_id": row["filament"]["id"],
            "initial_weight": row.get("initial_weight")
            if row.get("initial_weight") is not None
            else row["filament"].get("weight"),
            "remaining_weight": row.get("remaining_weight"),
            "location": row.get("location"),
            "price": row.get("price"),
            "registered": row["registered"],
            "last_used": row.get("last_used"),
        }
        for row in full.json()
    ]
    actual = compact.json()
    assert actual == expected
    assert [row["id"] for row in actual] == [inherited["id"], zero["id"], large_id]
    assert actual[0]["initial_weight"] == 1000
    assert actual[0]["remaining_weight"] == 750
    assert actual[0]["price"] == 0
    assert actual[1]["initial_weight"] == actual[1]["remaining_weight"] == 0
    assert actual[2]["initial_weight"] is actual[2]["remaining_weight"] is None
