"""Moving logged usage updates both spools and their history together."""

import asyncio

import pytest
from httpx import AsyncClient
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

from spoolman.database.database import get_session_maker
from spoolman.exceptions import ItemNotFoundError

SPOOL = "/api/v1/spool"


async def _fixture(client: AsyncClient) -> tuple[int, int]:
    filament = await client.post("/api/v1/filament", json={"density": 1.24, "diameter": 1.75, "weight": 1000})
    filament.raise_for_status()
    source = await client.post(SPOOL, json={"filament_id": filament.json()["id"], "used_weight": 80})
    target = await client.post(SPOOL, json={"filament_id": filament.json()["id"], "used_weight": 20})
    source.raise_for_status()
    target.raise_for_status()
    return source.json()["id"], target.json()["id"]


async def _assert_state(client: AsyncClient, ids: tuple[int, int], used: tuple[float, float], *, count: int) -> None:
    for spool_id, expected in zip(ids, used, strict=True):
        item = (await client.get(f"{SPOOL}/{spool_id}")).json()
        events = (await client.get(f"{SPOOL}/{spool_id}/events")).json()
        assert item["used_weight"] == expected
        assert len(events) == count


async def test_concurrent_retries_move_usage_once(client: AsyncClient):
    source, target = await _fixture(client)
    url = f"{SPOOL}/{source}/transfer-usage"
    headers = {"Idempotency-Key": "retryable"}
    body = {"target_id": target, "weight": 35}

    first, second = await asyncio.gather(
        client.post(url, json=body, headers=headers),
        client.post(url, json=body, headers=headers),
    )
    for response in (first, second):
        assert response.is_success, response.text
        assert response.json()["source"]["used_weight"] == 45
        assert response.json()["target"]["used_weight"] == 55
    assert sorted(response.headers.get("Idempotency-Replayed", "") for response in (first, second)) == ["", "true"]
    for spool_id, counterpart, delta in ((source, target, -35), (target, source, 35)):
        events = (await client.get(f"{SPOOL}/{spool_id}/events")).json()
        assert len(events) == 1
        assert events[0]["event_type"] == "transfer"
        assert events[0]["delta"] == delta
        assert events[0]["related_spool_id"] == counterpart

    changed = await client.post(url, json={**body, "weight": 10}, headers=headers)
    assert changed.status_code == 409
    await _assert_state(client, (source, target), (45, 55), count=1)


async def test_refused_transfers_leave_both_spools_unchanged(client: AsyncClient):
    source, target = await _fixture(client)
    url = f"{SPOOL}/{source}/transfer-usage"
    headers = {"Idempotency-Key": "refused"}
    for target_id, weight, status in ((target, 81, 409), (source, 10, 400), (2**63, 10, 422)):
        response = await client.post(url, json={"target_id": target_id, "weight": weight}, headers=headers)
        assert response.status_code == status, response.text
    # The disposable ASGI app omits the production ItemNotFoundError handler.
    with pytest.raises(ItemNotFoundError):
        await client.post(url, json={"target_id": 9999, "weight": 10}, headers=headers)
    await _assert_state(client, (source, target), (80, 20), count=0)


async def test_transfer_rolls_back_if_credit_history_cannot_be_written(client: AsyncClient):
    source, target = await _fixture(client)
    async with get_session_maker().begin() as db:
        await db.execute(
            text(
                """
                CREATE TRIGGER refuse_credit BEFORE INSERT ON spool_usage_event
                WHEN NEW.event_type = 'transfer' AND NEW.delta > 0
                BEGIN SELECT RAISE(ABORT, 'Test rejected credit history entry'); END
                """
            )
        )

    with pytest.raises(IntegrityError, match="Test rejected credit history entry"):
        await client.post(
            f"{SPOOL}/{source}/transfer-usage",
            json={"target_id": target, "weight": 35},
            headers={"Idempotency-Key": "transaction"},
        )
    await _assert_state(client, (source, target), (80, 20), count=0)
