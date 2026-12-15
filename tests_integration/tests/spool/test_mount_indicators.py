"""Round-trip spool mount indicators through the API and grouped inventory queries."""

from typing import Any

import httpx

from ..conftest import URL

SPOOLS = f"{URL}/api/v1/spool"


def test_spool_mount_indicators_are_independent_and_filterable(random_filament: dict[str, Any]) -> None:
    """Match explicit flag values in both inventory rows and group previews."""
    filament_id = random_filament["id"]
    scope = {"filament.id": filament_id}
    spool_ids = []

    def create(**properties: bool) -> dict:
        item = httpx.post(SPOOLS, json={"filament_id": filament_id, **properties}).raise_for_status().json()
        spool_ids.append(item["id"])
        return item

    try:
        legacy = create()
        refill = create(unmounted_refill=True, reusable_spool=False)
        mounted = create(unmounted_refill=False, reusable_spool=True)
        both = create(unmounted_refill=True, reusable_spool=True)
        create(unmounted_refill=True, reusable_spool=True, archived=True)

        assert "unmounted_refill" not in legacy
        assert "reusable_spool" not in legacy

        filtered = httpx.get(SPOOLS, params={**scope, "unmounted_refill": "false"}).raise_for_status()
        assert [row["id"] for row in filtered.json()] == [mounted["id"]]

        matched = httpx.get(
            SPOOLS,
            params={**scope, "unmounted_refill": "true", "reusable_spool": "true"},
        ).raise_for_status()
        assert [row["id"] for row in matched.json()] == [both["id"]]

        page = httpx.get(SPOOLS, params={**scope, "unmounted_refill": "true", "limit": 1}).raise_for_status()
        assert len(page.json()) == 1
        assert page.headers["x-total-count"] == "2"

        groups = httpx.get(
            f"{SPOOLS}/group",
            params={**scope, "group_by": "filament", "unmounted_refill": "true", "preview": "true"},
        ).raise_for_status()
        (group,) = groups.json()
        assert group["spool_count"] == 2
        assert groups.headers["x-total-spools"] == "2"
        assert {member["id"] for member in group["spools"]} == {refill["id"], both["id"]}

        incompatible = httpx.get(
            f"{SPOOLS}/group",
            params={**scope, "group_by": "filament", "reusable_spool": "false", "include_empty": "true"},
        )
        assert incompatible.status_code == 400

        url = f"{SPOOLS}/{both['id']}"
        edited = httpx.patch(url, json={"comment": "Edited by an older client"}).raise_for_status().json()
        assert edited["unmounted_refill"] is True
        assert edited["reusable_spool"] is True
        cleared = httpx.patch(url, json={"unmounted_refill": None}).raise_for_status().json()
        assert "unmounted_refill" not in cleared
        assert cleared["reusable_spool"] is True

        exported = httpx.get(f"{URL}/api/v1/export/spools", params={"fmt": "json"}).raise_for_status().json()
        (record,) = [row for row in exported if row["id"] == refill["id"]]
        assert record["unmounted_refill"] is True
        assert record["reusable_spool"] is False
    finally:
        for spool_id in spool_ids:
            httpx.delete(f"{SPOOLS}/{spool_id}").raise_for_status()
