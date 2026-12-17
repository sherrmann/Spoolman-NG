"""The Home filament projection preserves the catalog and stock values the UI needs."""

from datetime import UTC, datetime

from httpx import AsyncClient

from spoolman.database import database, models
from tests.integration.conftest import QueryCounter

HOME_FILAMENTS = "/api/v1/stats/home-filaments"


async def test_home_filaments_empty(client: AsyncClient) -> None:
    response = await client.get(HOME_FILAMENTS)
    assert response.raise_for_status().json() == []


async def test_home_filaments_match_catalog(client: AsyncClient, query_counter: QueryCounter) -> None:
    large_id = 9_007_199_254_740_993
    ordered_at = datetime(2026, 2, 1, 6, 55, 12, 123000, tzinfo=UTC)
    registered = ordered_at.replace(tzinfo=None)
    vendor = models.Vendor(id=large_id, registered=registered, name="Colorworks", comment="Full list only")
    rich = models.Filament(
        id=large_id,
        registered=registered,
        name="Two tone",
        material="PLA",
        price=0,
        density=1.24,
        diameter=1.75,
        weight=1000,
        vendor=vendor,
        multi_color_hexes="#aabbccdd,invalid, 112233 ",
        multi_color_direction="longitudinal",
        low_stock_threshold=0,
    )
    archived = models.Filament(id=3, registered=registered, density=1.24, diameter=1.75, color_hex="#ab12cd")
    weightless = models.Filament(id=1, registered=registered, density=1.24, diameter=1.75, color_hex="invalid")
    async with database.get_session_maker()() as session:
        session.add_all(
            (
                rich,
                archived,
                weightless,
                models.Spool(filament=rich, registered=registered, used_weight=250, archived=None),
                models.Spool(filament=rich, registered=registered, initial_weight=100, used_weight=200, archived=False),
                models.Spool(
                    filament=archived, registered=registered, initial_weight=100, used_weight=0, archived=True
                ),
                models.Spool(filament=weightless, registered=registered, used_weight=0, archived=False),
                models.Order(
                    id=large_id + 1,
                    registered=registered,
                    ordered_at=registered,
                    lines=[models.OrderLine(filament=rich, quantity=1)],
                ),
                models.Order(
                    id=large_id,
                    registered=registered,
                    ordered_at=registered,
                    lines=[
                        models.OrderLine(filament=rich, quantity=2),
                        models.OrderLine(filament=rich, quantity=1, arrived_at=registered),
                    ],
                ),
                models.Order(
                    id=1,
                    registered=registered,
                    ordered_at=registered.replace(year=2025),
                    lines=[models.OrderLine(filament=rich, quantity=1, arrived_at=registered)],
                ),
            ),
        )
        await session.commit()

    full = (await client.get("/api/v1/filament", params={"sort": "id:asc"})).raise_for_status().json()
    query_counter.reset()
    actual = (await client.get(HOME_FILAMENTS)).raise_for_status().json()
    assert query_counter.count == 3
    assert actual == [
        {"id": 1, "remaining_weight": 0},
        {"id": 3, "color_hex": "AB12CD", "remaining_weight": 0},
        {
            "id": large_id,
            "name": "Two tone",
            "material": "PLA",
            "price": 0,
            "multi_color_hexes": "AABBCCDD,112233",
            "multi_color_direction": "longitudinal",
            "low_stock_threshold": 0,
            "remaining_weight": 750,
            "on_order": {"order_id": large_id, "ordered_at": full[2]["on_order"]["ordered_at"]},
            "vendor": {"id": large_id, "name": "Colorworks"},
        },
    ]
    assert datetime.fromisoformat(actual[2]["on_order"]["ordered_at"]) == ordered_at
    for compact, catalog in zip(actual, full, strict=True):
        for key, value in compact.items():
            expected = {field: catalog[key][field] for field in value} if key == "vendor" else catalog[key]
            assert value == expected
