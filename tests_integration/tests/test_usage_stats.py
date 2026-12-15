"""Exercise usage aggregates through the real server on every supported database."""

from collections.abc import Iterator
from typing import Any

import httpx
import pytest

from .conftest import URL

SPOOL = f"{URL}/api/v1/spool"
USAGE = f"{URL}/api/v1/stats/usage"


@pytest.fixture
def usage_spools(random_filament: dict[str, Any]) -> Iterator[tuple[str, str, str]]:
    """Create separately priced spools and remove their event histories after the test."""
    paths: list[str] = []
    try:
        for override in ({}, {"price": 0}, {"initial_weight": 0}):
            spool = (
                httpx.post(SPOOL, json={"filament_id": random_filament["id"], "spool_weight": 200, **override})
                .raise_for_status()
                .json()
            )
            paths.append(f"{SPOOL}/{spool['id']}")
        # Creation snapshots the filament's initial weight. Clear it to exercise the stats fallback.
        httpx.patch(paths[0], json={"initial_weight": None}).raise_for_status()
        yield paths[0], paths[1], paths[2]
    finally:
        for path in paths:
            httpx.delete(path).raise_for_status()


def _daily_totals() -> dict[str, tuple[float, float]]:
    rows = httpx.get(USAGE, params={"bucket": "day"}).raise_for_status().json()
    return {row["period"]: (row["consumed_weight"], row["cost"]) for row in rows}


def _latest_event(path: str) -> dict[str, Any]:
    return httpx.get(f"{path}/events", params={"limit": 1}).raise_for_status().json()[0]


def test_daily_usage_aggregates_weights_and_costs(
    usage_spools: tuple[str, str, str], random_filament: dict[str, Any]
) -> None:
    """Count use and measurements, including refills, with the correct cost inputs."""
    paid, free, zero_net = usage_spools
    expected = _daily_totals()
    rate = random_filament["price"] / random_filament["weight"]
    gross = random_filament["weight"] + 200 - 125

    for path, event_type, body, weight, cost in (
        (paid, "measure", {"weight": gross}, 125.0, 125.0 * rate),
        (paid, "use", {"use_weight": -30.5}, -30.5, -30.5 * rate),
        (free, "use", {"use_weight": 40.25}, 40.25, 0.0),
        (zero_net, "use", {"use_weight": 10.75}, 10.75, 0.0),
    ):
        httpx.put(f"{path}/{event_type}", json=body).raise_for_status()
        event = _latest_event(path)
        assert event["event_type"] == event_type
        assert event["delta"] == pytest.approx(weight)
        # Use the actual server timestamp per event so a run crossing UTC midnight still works.
        day = event["time"][:10]
        prior_weight, prior_cost = expected.get(day, (0.0, 0.0))
        expected[day] = (prior_weight + weight, prior_cost + cost)

    httpx.patch(paid, json={"used_weight": 80}).raise_for_status()
    edit = _latest_event(paid)
    assert edit["event_type"] == "update"
    assert edit["delta"] == pytest.approx(-14.5)

    totals = _daily_totals()
    assert totals.keys() == expected.keys()
    for day, values in expected.items():
        assert totals[day] == pytest.approx(values)
