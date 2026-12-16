"""Check receipt locking and matched-row counts on every supported database."""

from concurrent.futures import ThreadPoolExecutor
from typing import Any

import httpx

from .conftest import URL

ORDER = f"{URL}/api/v1/order"
SPOOL = f"{URL}/api/v1/spool"


def test_concurrent_partial_receipts_apply_once(random_filament: dict[str, Any]) -> None:
    """Only a refreshed confirmation may receive another unit of the same order line."""
    filament_id = random_filament["id"]

    def spool_ids() -> list[int]:
        response = httpx.get(SPOOL, params={"filament.id": filament_id})
        return [row["id"] for row in response.raise_for_status().json() if row["filament"]["id"] == filament_id]

    created = httpx.post(ORDER, json={"lines": [{"filament_id": filament_id, "quantity": 3}]})
    order = created.raise_for_status().json()
    url = f"{ORDER}/{order['id']}"
    try:
        line = {"line_id": order["lines"][0]["id"], "quantity": 1, "expected_quantity": 3}
        body = {"lines": [line], "create_spools": True}
        large_mismatch = {**body, "lines": [{**line, "expected_quantity": 2**31}]}
        assert httpx.post(f"{url}/arrive", json=large_mismatch).status_code == 409
        missing_line = {**body, "lines": [{**line, "line_id": 2**63 - 1}]}
        assert httpx.post(f"{url}/arrive", json=missing_line).status_code == 409
        assert not spool_ids()

        # Keep the suite's authentication wrapper on both concurrent requests.
        with ThreadPoolExecutor(max_workers=2) as pool:
            pending = [pool.submit(httpx.post, f"{url}/arrive", json=body, timeout=15) for _ in range(2)]
            results = [future.result() for future in pending]
        assert sorted(r.status_code for r in results) == [200, 409], [r.text for r in results]
        assert len(spool_ids()) == 1
        refreshed = httpx.get(url).raise_for_status().json()
        remaining = [row for row in refreshed["lines"] if not row.get("arrived_at")]
        assert [(row["id"], row["quantity"]) for row in remaining] == [(line["line_id"], 2)]

        line["expected_quantity"] = remaining[0]["quantity"]
        httpx.post(f"{url}/arrive", json=body).raise_for_status()
        assert len(spool_ids()) == 2
    finally:
        httpx.delete(url).raise_for_status()
        for spool_id in spool_ids():
            httpx.delete(f"{SPOOL}/{spool_id}").raise_for_status()
