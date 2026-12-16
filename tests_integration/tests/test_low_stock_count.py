"""Exercise low-stock counts through the real server on every supported database."""

from typing import Any

import httpx

from .conftest import URL

API = f"{URL}/api/v1"


def _count() -> int:
    return httpx.get(f"{API}/stats/low-stock-count").raise_for_status().json()["count"]


def test_low_stock_count_uses_total_active_stock_and_outstanding_orders(random_filament: dict[str, Any]) -> None:
    filament_id = random_filament["id"]
    filament = f"{API}/filament/{filament_id}"
    httpx.patch(filament, json={"low_stock_threshold": 0}).raise_for_status()
    baseline = _count()

    cleanup: list[str] = []
    try:
        for fields in ({"used_weight": 900}, {"used_weight": 899}, {"used_weight": 1025}, {"archived": True}):
            spool = httpx.post(f"{API}/spool", json={"filament_id": filament_id, **fields}).raise_for_status().json()
            cleanup.append(f"{API}/spool/{spool['id']}")
        # Exercise the initial-weight fallback on the first spool and per-spool clamping on the third.
        httpx.patch(cleanup[0], json={"initial_weight": None}).raise_for_status()
        httpx.patch(filament, json={"low_stock_threshold": 200}).raise_for_status()
        assert _count() == baseline  # 100 + 101 + 0 g, with the full archived spool excluded.

        httpx.patch(cleanup[1], json={"used_weight": 900}).raise_for_status()
        assert _count() == baseline + 1

        order = (
            httpx.post(f"{API}/order", json={"lines": [{"filament_id": filament_id, "quantity": 2}]})
            .raise_for_status()
            .json()
        )
        order_url = f"{API}/order/{order['id']}"
        cleanup.append(order_url)
        assert _count() == baseline

        httpx.post(
            f"{order_url}/arrive",
            json={"lines": [{"line_id": order["lines"][0]["id"], "quantity": 1}], "create_spools": False},
        ).raise_for_status()
        assert _count() == baseline

        httpx.post(f"{order_url}/arrive", json={"create_spools": False}).raise_for_status()
        assert _count() == baseline + 1
    finally:
        for path in reversed(cleanup):
            httpx.delete(path).raise_for_status()


def test_low_stock_count_matches_filament_api_at_a_fractional_boundary(random_filament: dict[str, Any]) -> None:
    filament_id = random_filament["id"]
    filament = f"{API}/filament/{filament_id}"
    httpx.patch(filament, json={"low_stock_threshold": 0}).raise_for_status()
    baseline = _count()
    spool = (
        httpx.post(f"{API}/spool", json={"filament_id": filament_id, "initial_weight": 100.3}).raise_for_status().json()
    )
    try:
        httpx.patch(filament, json={"low_stock_threshold": 100.3}).raise_for_status()
        row = httpx.get(filament).raise_for_status().json()
        expected = row["remaining_weight"] <= row["low_stock_threshold"]
        assert _count() == baseline + int(expected)
    finally:
        httpx.delete(f"{API}/spool/{spool['id']}").raise_for_status()
