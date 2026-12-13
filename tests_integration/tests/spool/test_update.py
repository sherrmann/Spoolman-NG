"""Integration tests for the Spool API endpoint."""

import json
from typing import Any

import httpx
import pytest

from ..conftest import URL, length_from_weight


def test_reset_confirmed_spool_usage(random_filament: dict[str, Any]):
    """The reset only applies to the spool usage values the user confirmed."""
    spool = (
        httpx.post(
            f"{URL}/api/v1/spool",
            json={"filament_id": random_filament["id"], "initial_weight": 1000, "used_weight": 100},
        )
        .raise_for_status()
        .json()
    )
    url = f"{URL}/api/v1/spool/{spool['id']}"
    reset = {"used_weight": 0, "first_used": None, "last_used": None}
    try:
        snapshot = {field: spool.get(field) for field in reset}
        current = httpx.put(f"{url}/use", json={"use_weight": 25}).raise_for_status().json()
        refused = httpx.patch(url, json=reset, params={"expected_usage": json.dumps(snapshot)})
        assert refused.status_code == 409
        assert httpx.get(url).raise_for_status().json() == current

        snapshot = {field: current.get(field) for field in reset}
        updated = (
            httpx.patch(url, json=reset, params={"expected_usage": json.dumps(snapshot)}).raise_for_status().json()
        )
        assert updated["used_weight"] == 0
        assert updated["remaining_weight"] == 1000
        assert "first_used" not in updated
        assert "last_used" not in updated
        events = httpx.get(f"{url}/events").raise_for_status().json()
        assert [(e["event_type"], e["delta"]) for e in events] == [("update", -125), ("use", 25)]
    finally:
        httpx.delete(url).raise_for_status()


def test_update_spool(random_filament: dict[str, Any]):
    """Test updating a spool in the database."""
    # Setup
    result = httpx.post(
        f"{URL}/api/v1/spool",
        json={
            "filament_id": random_filament["id"],
            "remaining_weight": 1000,
            "location": "The Pantry",
            "lot_nr": "123456789",
        },
    )
    result.raise_for_status()
    spool = result.json()

    # Execute
    first_used = "2023-01-01T12:00:00+02:00"
    last_used = "2023-01-02T12:00:00+02:00"
    remaining_weight = 750
    location = "Living Room"
    lot_nr = "987654321"
    comment = "abcdefghåäö"
    archived = True
    price = 25
    result = httpx.patch(
        f"{URL}/api/v1/spool/{spool['id']}",
        json={
            "first_used": first_used,
            "last_used": last_used,
            "remaining_weight": remaining_weight,
            "location": location,
            "lot_nr": lot_nr,
            "comment": comment,
            "archived": archived,
            "price": price,
        },
    )
    result.raise_for_status()

    # Verify
    used_weight = random_filament["weight"] - remaining_weight
    used_length = length_from_weight(
        weight=used_weight,
        density=random_filament["density"],
        diameter=random_filament["diameter"],
    )
    remaining_length = length_from_weight(
        weight=remaining_weight,
        density=random_filament["density"],
        diameter=random_filament["diameter"],
    )

    spool = result.json()
    assert spool["first_used"] == "2023-01-01T10:00:00Z"
    assert spool["last_used"] == "2023-01-02T10:00:00Z"
    assert spool["remaining_weight"] == pytest.approx(remaining_weight)
    assert spool["used_weight"] == pytest.approx(used_weight)
    assert spool["remaining_length"] == pytest.approx(remaining_length)
    assert spool["used_length"] == pytest.approx(used_length)
    assert spool["location"] == location
    assert spool["lot_nr"] == lot_nr
    assert spool["comment"] == comment
    assert spool["archived"] == archived
    assert spool["price"] == price

    # Clean up
    httpx.delete(f"{URL}/api/v1/spool/{spool['id']}").raise_for_status()


def test_update_spool_weights(random_filament: dict[str, Any]):
    """Test updating a spool in the database."""
    # Setup
    result = httpx.post(
        f"{URL}/api/v1/spool",
        json={
            "filament_id": random_filament["id"],
            "remaining_weight": 1000,
            "initial_weight": 1255,
            "spool_weight": 246,
            "location": "The Pantry",
            "lot_nr": "123456789",
        },
    )
    result.raise_for_status()
    spool = result.json()

    # Execute
    first_used = "2023-01-01T12:00:00+02:00"
    last_used = "2023-01-02T12:00:00+02:00"
    remaining_weight = 750
    initial_weight = 1005
    spool_weight = 245
    location = "Living Room"
    lot_nr = "987654321"
    comment = "abcdefghåäö"
    archived = True
    price = 25
    result = httpx.patch(
        f"{URL}/api/v1/spool/{spool['id']}",
        json={
            "first_used": first_used,
            "last_used": last_used,
            "remaining_weight": remaining_weight,
            "location": location,
            "lot_nr": lot_nr,
            "comment": comment,
            "archived": archived,
            "price": price,
            "initial_weight": initial_weight,
            "spool_weight": spool_weight,
        },
    )
    result.raise_for_status()

    # Verify
    used_weight = initial_weight - remaining_weight
    used_length = length_from_weight(
        weight=used_weight,
        density=random_filament["density"],
        diameter=random_filament["diameter"],
    )
    remaining_length = length_from_weight(
        weight=remaining_weight,
        density=random_filament["density"],
        diameter=random_filament["diameter"],
    )

    spool = result.json()
    assert spool["first_used"] == "2023-01-01T10:00:00Z"
    assert spool["last_used"] == "2023-01-02T10:00:00Z"
    assert spool["initial_weight"] == pytest.approx(initial_weight)
    assert spool["spool_weight"] == pytest.approx(spool_weight)
    assert spool["remaining_weight"] == pytest.approx(remaining_weight)
    assert spool["used_weight"] == pytest.approx(used_weight)
    assert spool["remaining_length"] == pytest.approx(remaining_length)
    assert spool["used_length"] == pytest.approx(used_length)
    assert spool["location"] == location
    assert spool["lot_nr"] == lot_nr
    assert spool["comment"] == comment
    assert spool["archived"] == archived
    assert spool["price"] == price

    # Clean up
    httpx.delete(f"{URL}/api/v1/spool/{spool['id']}").raise_for_status()


def test_update_spool_both_used_and_remaining_weight(random_filament: dict[str, Any]):
    """Test updating a spool in the database."""
    # Setup
    result = httpx.post(
        f"{URL}/api/v1/spool",
        json={"filament_id": random_filament["id"]},
    )
    result.raise_for_status()
    spool = result.json()

    # Execute
    result = httpx.patch(
        f"{URL}/api/v1/spool/{spool['id']}",
        json={
            "remaining_weight": 750,
            "used_weight": 250,
        },
    )
    assert result.status_code == 400  # Cannot update both used and remaining weight

    # Clean up
    httpx.delete(f"{URL}/api/v1/spool/{spool['id']}").raise_for_status()


def test_update_spool_not_found(random_filament: dict[str, Any]):
    """Test updating a spool that does not exist."""
    # Execute
    result = httpx.patch(
        f"{URL}/api/v1/spool/123456789",
        json={"filament_id": random_filament["id"]},
    )
    assert result.status_code == 404
    message = result.json()["message"].lower()
    assert "spool" in message
    assert "id" in message
    assert "123456789" in message
