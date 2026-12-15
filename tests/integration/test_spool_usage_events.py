"""Integration tests for the persisted spool usage/adjustment log and idempotency (#50, #60, #98).

Drives the real PUT /use, PUT /measure, PATCH /spool and GET /spool/{id}/events endpoints against
the temp DB, asserting the events recorded and that an Idempotency-Key makes a retry a no-op.
"""

import asyncio
import json

import pytest
from httpx import AsyncClient

from spoolman.database import spool as spool_db

FIL = "/api/v1/filament"
SPOOL = "/api/v1/spool"


async def _make_spool(client: AsyncClient, initial_weight: float = 1000, spool_weight: float = 200) -> dict:
    fil = await client.post(FIL, json={"density": 1.24, "diameter": 1.75, "name": "PLA"})
    assert fil.status_code == 200, fil.text
    sp = await client.post(
        SPOOL,
        json={"filament_id": fil.json()["id"], "initial_weight": initial_weight, "spool_weight": spool_weight},
    )
    assert sp.status_code == 200, sp.text
    return sp.json()


async def _events(client: AsyncClient, spool_id: int) -> list[dict]:
    resp = await client.get(f"{SPOOL}/{spool_id}/events")
    assert resp.status_code == 200, resp.text
    return resp.json()


async def test_use_by_weight_records_a_use_event(client: AsyncClient):
    spool = await _make_spool(client)
    resp = await client.put(f"{SPOOL}/{spool['id']}/use", json={"use_weight": 100, "comment": "test print"})
    assert resp.status_code == 200, resp.text

    events = await _events(client, spool["id"])
    assert len(events) == 1
    assert events[0]["event_type"] == "use"
    assert events[0]["delta"] == 100
    assert events[0]["comment"] == "test print"
    assert events[0]["spool_id"] == spool["id"]


async def test_use_by_length_records_an_event(client: AsyncClient):
    spool = await _make_spool(client)
    resp = await client.put(f"{SPOOL}/{spool['id']}/use", json={"use_length": 1000})
    assert resp.status_code == 200, resp.text
    events = await _events(client, spool["id"])
    assert len(events) == 1
    assert events[0]["event_type"] == "use"
    assert events[0]["delta"] > 0


async def test_measure_records_a_measure_event_with_gross_weight(client: AsyncClient):
    spool = await _make_spool(client, initial_weight=1000, spool_weight=200)
    # Gross now 900 → net used = (1000+200) - 900 = 300.
    resp = await client.put(f"{SPOOL}/{spool['id']}/measure", json={"weight": 900})
    assert resp.status_code == 200, resp.text

    events = await _events(client, spool["id"])
    assert len(events) == 1
    assert events[0]["event_type"] == "measure"
    assert events[0]["measured_weight"] == 900
    assert events[0]["delta"] == 300


@pytest.mark.parametrize("initial_weight", [None, 0])
async def test_spool_created_from_measurement_keeps_its_gross_weight(client: AsyncClient, initial_weight: float | None):
    filament = await client.post(FIL, json={"density": 1.24, "diameter": 1.75, "weight": 1000, "spool_weight": 100})
    assert filament.is_success, filament.text
    body = {"filament_id": filament.json()["id"], "measured_weight": 800, "initial_weight": initial_weight}
    created = await client.post(SPOOL, json=body)
    assert created.is_success, created.text
    spool = created.json()
    assert spool["initial_weight"] == 1000
    assert spool["remaining_weight"] == 700
    assert "first_used" not in spool
    (event,) = await _events(client, spool["id"])
    assert (event["event_type"], event["measured_weight"], event["delta"]) == ("measure", 800, 0)

    url = f"{SPOOL}/{spool['id']}"
    assert (await client.put(f"{url}/use", json={"use_weight": 50})).is_success
    assert (await client.put(f"{url}/use", json={"use_weight": -5})).is_success
    corrected = await client.patch(url, json={"spool_weight": 150})
    assert corrected.is_success, corrected.text
    assert corrected.json()["remaining_weight"] == 605

    assert (await client.patch(url, json={"remaining_weight": 600})).is_success
    corrected = await client.patch(url, json={"spool_weight": 140})
    assert corrected.is_success, corrected.text
    assert corrected.json()["remaining_weight"] == 600


@pytest.mark.parametrize("other_weight", ["used_weight", "remaining_weight"])
async def test_creation_with_measurement_rejects_an_absolute_weight(client: AsyncClient, other_weight: str):
    filament = await client.post(FIL, json={"density": 1.24, "diameter": 1.75, "weight": 1000})
    assert filament.is_success, filament.text
    body = {"filament_id": filament.json()["id"], "measured_weight": 800, other_weight: 0}
    refused = await client.post(SPOOL, json=body)
    assert refused.status_code == 400
    assert (await client.get(SPOOL)).json() == []


async def test_creation_rolls_back_if_the_measurement_cannot_be_saved(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
):
    filament = await client.post(FIL, json={"density": 1.24, "diameter": 1.75, "weight": 1000})
    assert filament.is_success, filament.text

    def cannot_record(*_args: object, **_kwargs: object) -> None:
        raise RuntimeError("Measurement write failed")

    monkeypatch.setattr(spool_db, "_record_usage_event", cannot_record)
    with pytest.raises(RuntimeError, match="Measurement write failed"):
        await client.post(SPOOL, json={"filament_id": filament.json()["id"], "measured_weight": 800})
    assert (await client.get(SPOOL)).json() == []


async def test_patch_used_weight_records_an_update_event(client: AsyncClient):
    spool = await _make_spool(client)
    await client.put(f"{SPOOL}/{spool['id']}/use", json={"use_weight": 100})
    # The "reset usage" action (#77) is a PATCH of used_weight back to 0.
    resp = await client.patch(f"{SPOOL}/{spool['id']}", json={"used_weight": 0})
    assert resp.status_code == 200, resp.text

    events = await _events(client, spool["id"])
    types = [e["event_type"] for e in events]
    assert "update" in types
    update = next(e for e in events if e["event_type"] == "update")
    assert update["delta"] == -100  # used_weight 100 → 0


async def test_reset_rejects_a_changed_usage_snapshot(client: AsyncClient):
    spool = await _make_spool(client)
    url = f"{SPOOL}/{spool['id']}"
    await client.put(f"{url}/use", json={"use_weight": 100})
    before = (await client.get(url)).json()

    # The timestamp can change even when the confirmed weight is still equal.
    await client.patch(url, json={"last_used": "2030-01-02T12:00:00Z"})
    current = (await client.get(url)).json()
    events_before = await _events(client, spool["id"])
    reset = {"used_weight": 0, "first_used": None, "last_used": None}
    stale = {field: before.get(field) for field in reset}
    for invalid in ({**stale, "used_weight": True}, {**stale, "first_used": "0001-01-01T00:00:00+01:00"}):
        result = await client.patch(url, json=reset, params={"expected_usage": json.dumps(invalid)})
        assert result.status_code == 422
    refused = await client.patch(url, json=reset, params={"expected_usage": json.dumps(stale)})
    assert refused.status_code == 409
    assert (await client.get(url)).json() == current
    assert await _events(client, spool["id"]) == events_before

    confirmed = {field: current.get(field) for field in reset}
    applied = await client.patch(url, json=reset, params={"expected_usage": json.dumps(confirmed)})
    assert applied.status_code == 200, applied.text
    assert applied.json()["used_weight"] == 0
    assert "first_used" not in applied.json()
    assert "last_used" not in applied.json()
    events = await _events(client, spool["id"])
    assert events[1:] == events_before
    assert events[0]["event_type"] == "update"
    assert events[0]["delta"] == -100


async def test_tare_correction_preserves_the_measurement_and_later_adjustments(client: AsyncClient):
    spool = await _make_spool(client, initial_weight=1000, spool_weight=100)
    url = f"{SPOOL}/{spool['id']}"
    assert (await client.put(f"{url}/measure", json={"weight": 800})).is_success
    assert (await client.put(f"{url}/use", json={"use_weight": 50})).is_success
    used = await client.put(f"{url}/use", json={"use_weight": -5})
    assert used.json()["remaining_weight"] == 655

    for tare, remaining in ((150, 605), (125, 630), (125, 630)):
        corrected = await client.patch(url, json={"spool_weight": tare})
        assert corrected.is_success, corrected.text
        assert corrected.json()["remaining_weight"] == remaining
        for key in ("first_used", "last_used"):
            assert corrected.json()[key] == used.json()[key]
    corrections = [event["delta"] for event in await _events(client, spool["id"]) if event["event_type"] == "tare"]
    assert corrections == [-25, 50]

    # Setting the same number explicitly still replaces the measurement as the reference.
    override = await client.patch(url, json={"remaining_weight": 630})
    assert override.is_success, override.text
    corrected = await client.patch(url, json={"spool_weight": 140})
    assert corrected.json()["remaining_weight"] == 630


async def test_tare_correction_respects_the_clamp_at_each_adjustment(client: AsyncClient):
    spool = await _make_spool(client, initial_weight=1000, spool_weight=100)
    url = f"{SPOOL}/{spool['id']}"
    assert (await client.put(f"{url}/measure", json={"weight": 1050})).is_success
    assert (await client.put(f"{url}/use", json={"use_weight": -25})).is_success
    assert (await client.put(f"{url}/use", json={"use_weight": 20})).is_success

    corrected = await client.patch(url, json={"spool_weight": 60})
    assert corrected.is_success, corrected.text
    assert corrected.json()["remaining_weight"] == 980


async def test_tare_edit_and_concurrent_use_both_apply(client: AsyncClient):
    spool = await _make_spool(client, initial_weight=1000, spool_weight=100)
    url = f"{SPOOL}/{spool['id']}"
    assert (await client.put(f"{url}/measure", json={"weight": 800})).is_success
    correction, consumption = await asyncio.gather(
        client.patch(url, json={"spool_weight": 150}),
        client.put(f"{url}/use", json={"use_weight": 50}),
    )
    assert correction.is_success, correction.text
    assert consumption.is_success, consumption.text
    final = await client.get(url)
    assert final.json()["remaining_weight"] == 600
    assert sum(event["delta"] for event in await _events(client, spool["id"])) == 400


async def test_idempotency_key_makes_use_a_no_op_on_retry(client: AsyncClient):
    spool = await _make_spool(client)
    headers = {"Idempotency-Key": "abc-123"}

    first = await client.put(f"{SPOOL}/{spool['id']}/use", json={"use_weight": 100}, headers=headers)
    assert first.status_code == 200
    assert first.json()["used_weight"] == 100
    assert "idempotency-replayed" not in {k.lower() for k in first.headers}

    second = await client.put(f"{SPOOL}/{spool['id']}/use", json={"use_weight": 100}, headers=headers)
    assert second.status_code == 200
    # Not double-counted, and flagged as a replay.
    assert second.json()["used_weight"] == 100
    assert second.headers.get("Idempotency-Replayed") == "true"

    # Exactly one event was recorded.
    assert len(await _events(client, spool["id"])) == 1


@pytest.mark.parametrize(
    ("action", "body", "used"),
    [("use", {"use_weight": 100}, 100), ("measure", {"weight": 1100}, 100)],
)
async def test_a_key_that_loses_the_race_is_a_replay_not_a_crash(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch, action: str, body: dict, used: float
):
    """Two requests with one key can both pass the lookup before either commits.

    The second then fails on the unique constraint instead. The endpoint rolls back and answers as a
    replay; reloading the spool after the rollback used to raise MissingGreenlet, a 500.
    """
    spool = await _make_spool(client)
    headers = {"Idempotency-Key": "raced"}

    async def not_seen_yet(*_args: object) -> None:
        return None

    monkeypatch.setattr(spool_db, "find_usage_event_by_key", not_seen_yet)

    first = await client.put(f"{SPOOL}/{spool['id']}/{action}", json=body, headers=headers)
    second = await client.put(f"{SPOOL}/{spool['id']}/{action}", json=body, headers=headers)

    assert first.status_code == 200, first.text
    assert second.status_code == 200, second.text
    assert second.headers.get("Idempotency-Replayed") == "true"
    assert second.json()["used_weight"] == pytest.approx(used)
    assert len(await _events(client, spool["id"])) == 1


async def test_different_keys_both_apply(client: AsyncClient):
    spool = await _make_spool(client)
    await client.put(f"{SPOOL}/{spool['id']}/use", json={"use_weight": 100}, headers={"Idempotency-Key": "k1"})
    resp = await client.put(f"{SPOOL}/{spool['id']}/use", json={"use_weight": 50}, headers={"Idempotency-Key": "k2"})
    assert resp.json()["used_weight"] == 150
    assert len(await _events(client, spool["id"])) == 2


async def test_use_without_new_fields_is_unchanged(client: AsyncClient):
    """A Moonraker-shaped body (no comment, no header) still works and records an event."""
    spool = await _make_spool(client)
    resp = await client.put(f"{SPOOL}/{spool['id']}/use", json={"use_weight": 42})
    assert resp.status_code == 200, resp.text
    assert resp.json()["used_weight"] == 42
    events = await _events(client, spool["id"])
    assert len(events) == 1
    # comment is null → omitted by response_model_exclude_none.
    assert events[0].get("comment") is None


async def test_events_are_paginated_most_recent_first(client: AsyncClient):
    spool = await _make_spool(client)
    for _ in range(3):
        await client.put(f"{SPOOL}/{spool['id']}/use", json={"use_weight": 10})

    resp = await client.get(f"{SPOOL}/{spool['id']}/events", params={"limit": 2, "offset": 0})
    assert resp.status_code == 200, resp.text
    assert resp.headers["x-total-count"] == "3"
    assert len(resp.json()) == 2
