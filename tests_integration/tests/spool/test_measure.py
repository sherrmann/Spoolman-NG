"""Integration tests for the Spool API endpoint."""

from datetime import datetime, timezone
from typing import Any

import httpx
import pytest

from ..conftest import URL


@pytest.mark.parametrize("measurement", [246, 500, 600, 1000])
def test_measure_spool(random_filament: dict[str, Any], measurement: float):
    """Test using a spool in the database."""
    # Setup
    random_filament["weight"]
    spool_weight = 246
    start_weight = 1000
    result = httpx.post(
        f"{URL}/api/v1/spool",
        json={
            "filament_id": random_filament["id"],
            "remaining_weight": start_weight,
            "initial_weight": start_weight,
            "spool_weight": spool_weight,
        },
    )
    result.raise_for_status()
    spool = result.json()

    # Execute
    result = httpx.put(
        f"{URL}/api/v1/spool/{spool['id']}/measure",
        json={
            "weight": measurement,
        },
    )
    result.raise_for_status()

    # Verify
    spool = result.json()
    # remaining_weight should be clamped so it's never negative, but used_weight should not be clamped to the net weight
    expected_use = min(start_weight - (measurement - spool_weight), start_weight)
    assert spool["used_weight"] == pytest.approx(expected_use)
    expected_remaining = max(measurement - spool_weight, 0)
    assert spool["remaining_weight"] == pytest.approx(expected_remaining)
    # Verify that first_used has been updated
    diff = abs((datetime.now(tz=timezone.utc) - datetime.fromisoformat(spool["first_used"])).total_seconds())
    assert diff < 60

    # Verify that last_used has been updated
    diff = abs((datetime.now(tz=timezone.utc) - datetime.fromisoformat(spool["last_used"])).total_seconds())
    assert diff < 60

    # Clean up
    httpx.delete(f"{URL}/api/v1/spool/{spool['id']}").raise_for_status()


@pytest.mark.parametrize("measurement", [1500])  # 1500 is more than the initial weight
def test_measure_spool_higher_initial(random_filament: dict[str, Any], measurement: float):
    """Test using a spool in the database."""
    # Setup
    random_filament["weight"]
    spool_weight = 246
    start_weight = 1000
    result = httpx.post(
        f"{URL}/api/v1/spool",
        json={
            "filament_id": random_filament["id"],
            "remaining_weight": start_weight,
            "initial_weight": start_weight,
            "spool_weight": spool_weight,
        },
    )
    result.raise_for_status()
    spool = result.json()

    # Execute
    result = httpx.put(
        f"{URL}/api/v1/spool/{spool['id']}/measure",
        json={
            "weight": measurement,
        },
    )
    # Update is invalid if the weight is more than the initial weight
    result.raise_for_status()

    # Verify
    spool = result.json()
    # remaining_weight should be clamped so it's never negative,
    # but used_weight should not be clamped to the net weight
    expected_use = 0
    expected_initial_weight = measurement - spool_weight
    expected_remaining = max(measurement - spool_weight, 0)

    assert spool["used_weight"] == pytest.approx(expected_use)
    assert spool["remaining_weight"] == pytest.approx(expected_remaining)
    assert spool["initial_weight"] == pytest.approx(expected_initial_weight)
    # Clean up
    httpx.delete(f"{URL}/api/v1/spool/{spool['id']}").raise_for_status()


@pytest.mark.parametrize(
    "measurements",
    [[1244, 1233, 1200], [1000, 900, 800], [1000, 1000, 1000], [1000, 900, 800, 815]],
)
def test_measure_spool_sequence(random_filament: dict[str, Any], measurements: list[float]):
    """Test using a spool in the database."""
    # Setup
    random_filament["weight"]
    spool_weight = 246
    start_weight = 1009
    initial_weight = start_weight + spool_weight
    current_weight = initial_weight
    result = httpx.post(
        f"{URL}/api/v1/spool",
        json={
            "filament_id": random_filament["id"],
            "remaining_weight": start_weight,
            "initial_weight": start_weight,
            "spool_weight": spool_weight,
        },
    )
    result.raise_for_status()
    spool = result.json()

    for m in measurements:
        # Execute
        result = httpx.put(
            f"{URL}/api/v1/spool/{spool['id']}/measure",
            json={
                "weight": m,
            },
        )
        result.raise_for_status()

        # Verify
        spool = result.json()
        # remaining_weight should be clamped so it's never negative,
        # but used_weight should not be clamped to the net weight
        expected_use = min(initial_weight - m, initial_weight - spool_weight)
        assert spool["used_weight"] == pytest.approx(expected_use)
        expected_remaining = max(m - spool_weight, 0)
        assert spool["remaining_weight"] == pytest.approx(expected_remaining)
        # Verify that first_used has been updated
        diff = abs((datetime.now(tz=timezone.utc) - datetime.fromisoformat(spool["first_used"])).total_seconds())
        assert diff < 60

        # Verify that last_used has been updated
        diff = abs((datetime.now(tz=timezone.utc) - datetime.fromisoformat(spool["last_used"])).total_seconds())
        assert diff < 60

        current_weight = current_weight - expected_use

    # Clean up
    httpx.delete(f"{URL}/api/v1/spool/{spool['id']}").raise_for_status()


@pytest.mark.parametrize("measurements", [[1244, 1233, 1200], [1000, 900, 800], [1000, 1000, 1000]])
def test_measure_spool_empty(random_empty_filament: dict[str, Any], measurements: list[float]):
    """Test using a spool in the database."""
    # Setup
    spool_weight = 246
    start_weight = 1000
    initial_weight = start_weight + spool_weight
    current_weight = initial_weight
    result = httpx.post(
        f"{URL}/api/v1/spool",
        json={
            "filament_id": random_empty_filament["id"],
            "remaining_weight": start_weight,
            "initial_weight": start_weight,
            "spool_weight": spool_weight,
        },
    )
    result.raise_for_status()
    spool = result.json()

    for m in measurements:
        # Execute
        result = httpx.put(
            f"{URL}/api/v1/spool/{spool['id']}/measure",
            json={
                "weight": m,
            },
        )
        result.raise_for_status()

        # Verify
        spool = result.json()
        # remaining_weight should be clamped so it's never negative,
        # but used_weight should not be clamped to the net weight
        expected_use = min(initial_weight - m, initial_weight - spool_weight)
        assert spool["used_weight"] == pytest.approx(expected_use)
        expected_remaining = max(m - spool_weight, 0)
        assert spool["remaining_weight"] == pytest.approx(expected_remaining)
        # Verify that first_used has been updated
        diff = abs((datetime.now(tz=timezone.utc) - datetime.fromisoformat(spool["first_used"])).total_seconds())
        assert diff < 60

        # Verify that last_used has been updated
        diff = abs((datetime.now(tz=timezone.utc) - datetime.fromisoformat(spool["last_used"])).total_seconds())
        assert diff < 60

        current_weight = current_weight - expected_use

    # Clean up
    httpx.delete(f"{URL}/api/v1/spool/{spool['id']}").raise_for_status()


def test_measure_spool_zero_spool_weight(random_filament: dict[str, Any]):
    """Test measuring a spool whose own empty spool weight is explicitly 0."""
    # Setup: a refill wound on no spool. The filament (and its vendor) know a tare weight,
    # but the spool's own 0 is a real value and must not fall back to theirs.
    assert random_filament["spool_weight"] > 0
    result = httpx.post(
        f"{URL}/api/v1/spool",
        json={
            "filament_id": random_filament["id"],
            "initial_weight": 1000,
            "spool_weight": 0,
        },
    )
    result.raise_for_status()
    spool = result.json()
    assert spool["spool_weight"] == 0

    # Execute
    result = httpx.put(
        f"{URL}/api/v1/spool/{spool['id']}/measure",
        json={
            "weight": 400,
        },
    )
    result.raise_for_status()

    # Verify
    spool = result.json()
    assert spool["used_weight"] == pytest.approx(600)
    assert spool["remaining_weight"] == pytest.approx(400)

    # Clean up
    httpx.delete(f"{URL}/api/v1/spool/{spool['id']}").raise_for_status()


@pytest.mark.parametrize("override", [{"used_weight": 400}, {"remaining_weight": 600}])
def test_correct_tare_after_measurement(random_filament: dict[str, Any], override: dict[str, int]) -> None:
    """A corrected tare preserves later use and refill until an absolute edit replaces the measurement."""
    created = httpx.post(
        f"{URL}/api/v1/spool",
        json={"filament_id": random_filament["id"], "initial_weight": 1000, "spool_weight": 100},
    )
    created.raise_for_status()
    url = f"{URL}/api/v1/spool/{created.json()['id']}"
    try:
        httpx.put(f"{url}/measure", json={"weight": 800}).raise_for_status()
        httpx.put(f"{url}/use", json={"use_weight": 50}).raise_for_status()
        refill = httpx.put(f"{url}/use", json={"use_weight": -5})
        refill.raise_for_status()
        assert refill.json()["remaining_weight"] == 655

        for _ in range(2):
            corrected = httpx.patch(url, json={"spool_weight": 150})
            corrected.raise_for_status()
            assert corrected.json()["remaining_weight"] == 605

        httpx.patch(url, json=override).raise_for_status()
        edited = httpx.patch(url, json={"spool_weight": 125})
        edited.raise_for_status()
        assert edited.json()["remaining_weight"] == 600
    finally:
        httpx.delete(url).raise_for_status()
