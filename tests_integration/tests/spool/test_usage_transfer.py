"""Usage corrections move weight and history together across two spools."""

from collections.abc import Iterator
from typing import Any

import httpx
import pytest

from ..conftest import URL, assert_httpx_code

SPOOL = f"{URL}/api/v1/spool"


@pytest.fixture
def spool_pair(random_filament: dict[str, Any]) -> Iterator[tuple[int, int]]:
    ids: list[int] = []
    try:
        for used in (80, 20):
            response = httpx.post(
                SPOOL,
                json={
                    "filament_id": random_filament["id"],
                    "used_weight": used,
                    "first_used": "2023-01-02T00:00:00Z",
                    "last_used": "2023-01-03T00:00:00Z",
                },
            )
            response.raise_for_status()
            ids.append(response.json()["id"])
        yield ids[0], ids[1]
    finally:
        for spool_id in ids:
            httpx.delete(f"{SPOOL}/{spool_id}").raise_for_status()


def _assert_spool(spool_id: int, used: int, expected_events: list[tuple[int, int]]) -> None:
    spool = httpx.get(f"{SPOOL}/{spool_id}").raise_for_status().json()
    assert spool["used_weight"] == used
    assert spool["first_used"] == "2023-01-02T00:00:00Z"
    assert spool["last_used"] == "2023-01-03T00:00:00Z"
    events = httpx.get(f"{SPOOL}/{spool_id}/events").raise_for_status().json()
    assert [(e["event_type"], e["delta"], e["related_spool_id"]) for e in events] == [
        ("transfer", delta, counterpart) for delta, counterpart in expected_events
    ]


def test_usage_transfer_replay_returns_current_spools(spool_pair: tuple[int, int]) -> None:
    source, target = spool_pair
    url = f"{SPOOL}/{source}/transfer-usage"
    headers = {"Idempotency-Key": "first-print"}
    body = {"target_id": target, "weight": 35}
    first = httpx.post(url, json=body, headers=headers)
    first.raise_for_status()
    assert "Idempotency-Replayed" not in first.headers
    assert first.json()["source"]["id"] == source
    assert first.json()["target"]["id"] == target
    assert first.json()["source"]["used_weight"] == 45
    assert first.json()["target"]["used_weight"] == 55
    _assert_spool(source, 45, [(-35, target)])
    _assert_spool(target, 55, [(35, source)])

    second = httpx.post(url, json={**body, "weight": 5}, headers={"Idempotency-Key": "second-print"})
    second.raise_for_status()
    replay = httpx.post(url, json=body, headers=headers)
    replay.raise_for_status()
    assert replay.headers["Idempotency-Replayed"] == "true"
    assert replay.json()["source"]["used_weight"] == 40
    assert replay.json()["target"]["used_weight"] == 60
    assert_httpx_code(httpx.post(url, json={**body, "weight": 10}, headers=headers), 409)
    _assert_spool(source, 40, [(-5, target), (-35, target)])
    _assert_spool(target, 60, [(5, source), (35, source)])


def test_usage_transfer_requires_key_and_existing_target(spool_pair: tuple[int, int]) -> None:
    source, target = spool_pair
    url = f"{SPOOL}/{source}/transfer-usage"
    assert_httpx_code(httpx.post(url, json={"target_id": target, "weight": 35}), 422)
    missing = httpx.post(url, json={"target_id": 123456789, "weight": 35}, headers={"Idempotency-Key": "missing"})
    assert_httpx_code(missing, 404)
    _assert_spool(source, 80, [])
    _assert_spool(target, 20, [])


def test_usage_transfer_respects_storage_precision(spool_pair: tuple[int, int]) -> None:
    source, target = spool_pair
    httpx.patch(f"{SPOOL}/{target}", json={"used_weight": 0}).raise_for_status()
    target_history = httpx.get(f"{SPOOL}/{target}/events").raise_for_status().json()
    response = httpx.post(
        f"{SPOOL}/{source}/transfer-usage",
        json={"target_id": target, "weight": "0.000001"},
        headers={"Idempotency-Key": "very-small-correction"},
    )
    if response.status_code == 409:
        # Single-precision storage may lose a microgram at 80 g but retain it
        # at zero. In that case neither spool nor its history should change.
        _assert_spool(source, 80, [])
        assert httpx.get(f"{SPOOL}/{target}").raise_for_status().json()["used_weight"] == 0
        assert httpx.get(f"{SPOOL}/{target}/events").raise_for_status().json() == target_history
    else:
        response.raise_for_status()
        assert response.json()["source"]["used_weight"] == 79.999999
        assert response.json()["target"]["used_weight"] == 0.000001
