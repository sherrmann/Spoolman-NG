"""Datetime extra-field filters compare instants with microsecond precision."""

import json

from httpx import AsyncClient


async def test_spool_datetime_extra_field_filter(client: AsyncClient):
    assert (
        await client.post("/api/v1/field/spool/opened", json={"name": "Opened", "field_type": "datetime"})
    ).is_success
    filament = await client.post("/api/v1/filament", json={"density": 1.24, "diameter": 1.75})
    filament.raise_for_status()
    spool_api = "/api/v1/spool"
    ids = []
    for date in (
        "2025-06-15T00:00:00.000Z",
        "2025-06-14T19:00:00-05:00",
        "2025-06-15T00:00:00.000001Z",
        "2025-02-30T00:00:00Z",
        None,
    ):
        created = await client.post(
            spool_api,
            json={"filament_id": filament.json()["id"], "extra": {"opened": json.dumps(date)} if date else {}},
        )
        assert created.is_success, created.text
        ids.append(created.json()["id"])

    for value, expected in (
        ("2025-06-15T02:00:00+02:00", ids[:2]),
        ("2025-06-15T00:00:00Z", ids[:2]),
        ("|2025-06-15T00:00:00Z", ids[:2]),
        ("2025-06-15T00:00:00.000001Z|", ids[2:3]),
        ('"2025-06-15T00:00:00",', [*ids[:2], ids[-1]]),
    ):
        result = await client.get(spool_api, params={"extra.opened": value})
        assert result.is_success, result.text
        assert {spool["id"] for spool in result.json()} == set(expected), value

    page = await client.get(spool_api, params={"extra.opened": "|2025-06-15T00:00:00Z", "limit": 1, "sort": "id:asc"})
    assert page.is_success, page.text
    assert page.headers["x-total-count"] == "2"
    assert [spool["id"] for spool in page.json()] == ids[:1]

    invalid = await client.get(spool_api, params={"extra.opened": "|2025-02-30"})
    assert invalid.status_code == 400
