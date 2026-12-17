"""Exercise the Home filament read on each supported database engine."""

from typing import Any

import httpx

from .conftest import URL


def test_home_filaments_include_vendor_and_active_stock(random_filament: dict[str, Any]) -> None:
    """Read the same labels and stock totals as the full filament endpoint."""
    filament_id = random_filament["id"]
    spool = (
        httpx.post(f"{URL}/api/v1/spool", json={"filament_id": filament_id, "used_weight": 125})
        .raise_for_status()
        .json()
    )
    try:
        catalog = httpx.get(f"{URL}/api/v1/filament/{filament_id}").raise_for_status().json()
        compact = httpx.get(f"{URL}/api/v1/stats/home-filaments").raise_for_status().json()
        row = next(item for item in compact if item["id"] == filament_id)
        fields = ("id", "name", "material", "price", "remaining_weight")
        assert row == {
            **{field: catalog[field] for field in fields},
            "vendor": {field: catalog["vendor"][field] for field in ("id", "name")},
        }
        assert row["remaining_weight"] == 875
    finally:
        httpx.delete(f"{URL}/api/v1/spool/{spool['id']}").raise_for_status()
