"""Bambu bridge wire contracts (#56), exercised against the SQLite-backed API.

Request shapes come from HaspelSync v1.4.2 (src/spoolman.js) and SpoolmanSync
0beb062 (app/src/lib/api/spoolman.ts). Printer telemetry is outside this harness.
"""

import json

from httpx import AsyncClient

SPOOL = "/api/v1/spool"
TRAY_UUID = "00112233445566778899aabbccddeeff"


async def _filament_id(client: AsyncClient) -> int:
    response = await client.post("/api/v1/filament", json={"density": 1.24, "diameter": 1.75, "weight": 1000})
    response.raise_for_status()
    return response.json()["id"]


async def test_haspelsync_recognizes_archived_spool_after_booking_usage(client: AsyncClient):
    # HaspelSync creates a partly used spool and links the AMS tray_uuid as a native tag.
    created = await client.post(
        SPOOL,
        json={
            "filament_id": await _filament_id(client),
            "initial_weight": 1000,
            "used_weight": 680,
            "first_used": 1794355200000,
        },
    )
    created.raise_for_status()
    spool_id = created.json()["id"]
    path = f"{SPOOL}/{spool_id}"
    (await client.post(f"{path}/tag", json={"uid": TRAY_UUID, "format": "bambu"})).raise_for_status()

    # useSpoolWeight books grams and stamps last_used in a separate request.
    booked = await client.put(f"{path}/use", json={"use_weight": 15.5})
    booked.raise_for_status()
    assert booked.json()["remaining_weight"] == 304.5
    (await client.patch(path, json={"last_used": "2026-11-12T12:00:00Z"})).raise_for_status()
    (await client.patch(path, json={"archived": True})).raise_for_status()

    # A spool can still sit in the AMS after archiving. The bridge checks archived tags
    # as well, so the next report can identify the same spool rather than create another.
    assert (await client.get(SPOOL)).json() == []
    archived = await client.get(SPOOL, params={"allow_archived": "true"})
    archived.raise_for_status()
    [spool] = archived.json()
    assert spool["id"] == spool_id
    assert spool["archived"] is True
    assert spool["remaining_weight"] == 304.5
    assert spool["last_used"].startswith("2026-11-12T12:00:00")
    assert [(tag["uid"], tag["format"]) for tag in spool["tags"]] == [(TRAY_UUID.upper(), "bambu")]


async def test_spoolmansync_unloading_preserves_spool_identity_and_usage(client: AsyncClient):
    for key in ("active_tray", "tag"):
        response = await client.post(f"/api/v1/field/spool/{key}", json={"name": key, "field_type": "text"})
        response.raise_for_status()
    created = await client.post(SPOOL, json={"filament_id": await _filament_id(client)})
    created.raise_for_status()
    path = f"{SPOOL}/{created.json()['id']}"
    # addSpoolTag stores the spool serial separately from the changing slot assignment.
    tag = json.dumps(TRAY_UUID)
    (await client.patch(path, json={"extra": {"tag": tag}})).raise_for_status()
    tray = json.dumps("ams_1_tray_2")
    assigned = await client.patch(path, json={"extra": {"active_tray": tray}, "location": "AMS 1 Tray 2"})
    assigned.raise_for_status()
    assert assigned.json()["extra"] == {"active_tray": tray, "tag": tag}
    (await client.put(f"{path}/use", json={"use_weight": 42.5})).raise_for_status()
    (await client.patch(path, json={"extra": {"active_tray": None}, "location": None})).raise_for_status()

    stored = await client.get(path)
    stored.raise_for_status()
    spool = stored.json()
    assert spool["extra"] == {"tag": tag}
    assert spool.get("location") is None
    assert spool["remaining_weight"] == 957.5
