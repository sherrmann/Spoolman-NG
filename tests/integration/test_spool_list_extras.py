"""Spool lists, exports and update events carry every level's extra fields, once per spool (#300).

The three extra-field collections are loaded with one IN query each rather than joined into the
list query. Joined, each spool came back once per spool extra x filament extra x vendor extra;
these tests pin that the result is still exactly one row per spool with all of its values.
"""

import json
from unittest.mock import AsyncMock

from httpx import AsyncClient
from starlette.websockets import WebSocket, WebSocketState

from spoolman.ws import websocket_manager
from tests.integration.conftest import QueryCounter

FIELD = "/api/v1/field"


async def _field(client: AsyncClient, entity: str, key: str) -> None:
    response = await client.post(f"{FIELD}/{entity}/{key}", json={"name": key, "field_type": "text"})
    assert response.status_code == 200, response.text


async def _seed(client: AsyncClient) -> list[int]:
    for entity in ("vendor", "filament", "spool"):
        for n in (1, 2):
            await _field(client, entity, f"{entity}_x{n}")
    vendor = await client.post(
        "/api/v1/vendor",
        json={"name": "Extras Co", "extra": {"vendor_x1": '"v1"', "vendor_x2": '"v2"'}},
    )
    filament = await client.post(
        "/api/v1/filament",
        json={
            "name": "Extras PLA",
            "vendor_id": vendor.json()["id"],
            "density": 1.24,
            "diameter": 1.75,
            "extra": {"filament_x1": '"f1"', "filament_x2": '"f2"'},
        },
    )
    ids = []
    for n in range(3):
        spool = await client.post(
            "/api/v1/spool",
            json={
                "filament_id": filament.json()["id"],
                "extra": {"spool_x1": json.dumps(f"s{n}"), "spool_x2": json.dumps(f"t{n}")},
            },
        )
        assert spool.status_code == 200, spool.text
        ids.append(spool.json()["id"])
    return ids


async def test_spool_list_returns_each_spool_once_with_all_extras(client: AsyncClient) -> None:
    ids = await _seed(client)

    response = await client.get("/api/v1/spool", params={"limit": 2, "sort": "id:asc"})
    page = response.json()

    assert response.headers["x-total-count"] == "3"
    assert [s["id"] for s in page] == ids[:2]
    for n, spool in enumerate(page):
        assert spool["extra"] == {"spool_x1": f'"s{n}"', "spool_x2": f'"t{n}"'}
        assert spool["filament"]["extra"] == {"filament_x1": '"f1"', "filament_x2": '"f2"'}
        assert spool["filament"]["vendor"]["extra"] == {"vendor_x1": '"v1"', "vendor_x2": '"v2"'}


async def test_spool_detail_and_move_keep_extras_and_tags_without_calibration_history(
    client: AsyncClient, query_counter: QueryCounter
) -> None:
    ids = await _seed(client)
    await _field(client, "printer", "owner")
    printer = await client.post("/api/v1/printer", json={"name": "Mk4", "extra": {"owner": '"Ada"'}})
    spool_path = f"/api/v1/spool/{ids[0]}"
    assigned = await client.patch(spool_path, json={"printer_id": printer.raise_for_status().json()["id"]})
    expected = assigned.raise_for_status().json()
    assert expected["printer"]["extra"] == {"owner": '"Ada"'}
    filament = expected["filament"]
    for path, item, uid in [
        (spool_path, expected, "04A1B2C3D4E5F6"),
        (f"/api/v1/filament/{filament['id']}", filament, "04F6E5D4C3B2A1"),
    ]:
        tag = await client.post(f"{path}/tag", json={"uid": uid, "format": "ntag"})
        item["tags"] = [tag.raise_for_status().json()]

    sessions = "/api/v1/calibration/session"
    session = await client.post(sessions, json={"filament_id": filament["id"], "printer_name": "Mk4"})
    session_id = session.raise_for_status().json()["id"]
    step = await client.post(f"{sessions}/{session_id}/step", json={"step_type": "temperature"})
    step.raise_for_status()

    query_counter.reset()
    detail = await client.get(spool_path)
    assert detail.raise_for_status().json() == expected
    assert query_counter.count == 1
    assert "calibration_session" not in query_counter.statements[0].lower()
    assert "calibration_step_result" not in query_counter.statements[0].lower()

    socket = AsyncMock(spec=WebSocket)
    socket.client = None
    socket.client_state = WebSocketState.CONNECTED
    socket.application_state = WebSocketState.CONNECTED
    changes = {"location": "Dry box", "archived": True}
    websocket_manager.connect(("spool",), socket)
    try:
        query_counter.reset()
        moved = await client.patch(spool_path, json=changes)
    finally:
        websocket_manager.disconnect(("spool",), socket)

    expected.update(changes)
    assert moved.raise_for_status().json() == expected
    (message,) = socket.send_text.await_args_list
    event = json.loads(message.args[0])
    assert (event["resource"], event["type"], event["payload"]) == ("spool", "updated", expected)
    statements = [sql.lower() for sql in query_counter.statements]
    assert not any("calibration_session" in sql or "calibration_step_result" in sql for sql in statements)


async def test_export_has_one_row_per_spool_with_every_levels_extras(client: AsyncClient) -> None:
    ids = await _seed(client)

    rows = (await client.get("/api/v1/export/spools", params={"fmt": "json"})).json()

    assert sorted(r["id"] for r in rows) == ids
    row = next(r for r in rows if r["id"] == ids[1])
    assert row["extra.spool_x1"] == '"s1"'
    assert row["filament.extra.filament_x2"] == '"f2"'
    assert row["filament.vendor.extra.vendor_x1"] == '"v1"'


async def test_vendor_update_sends_one_complete_event_per_matching_spool(client: AsyncClient) -> None:
    ids = await _seed(client)
    spool_path = f"/api/v1/spool/{ids[0]}"
    original = await client.get(spool_path)
    assert original.status_code == 200, original.text
    filament = original.json()["filament"]

    spool_uid = "04A1B2C3D4E5F6"
    filament_uid = "04F6E5D4C3B2A1"
    for path, uid in [(spool_path, spool_uid), (f"/api/v1/filament/{filament['id']}", filament_uid)]:
        tagged = await client.post(f"{path}/tag", json={"uid": uid, "format": "ntag"})
        assert tagged.status_code == 201, tagged.text

    archived = await client.patch(f"/api/v1/spool/{ids[-1]}", json={"archived": True})
    assert archived.status_code == 200, archived.text

    unrelated = await client.post("/api/v1/filament", json={"density": 1.24, "diameter": 1.75})
    assert unrelated.status_code == 200, unrelated.text
    unrelated_spool = await client.post("/api/v1/spool", json={"filament_id": unrelated.json()["id"]})
    assert unrelated_spool.status_code == 200, unrelated_spool.text

    socket = AsyncMock(spec=WebSocket)
    socket.client = None
    socket.client_state = WebSocketState.CONNECTED
    socket.application_state = WebSocketState.CONNECTED
    websocket_manager.connect(("spool",), socket)
    try:
        updated = await client.patch(
            f"/api/v1/vendor/{filament['vendor']['id']}",
            json={"name": "Renamed Extras Co", "extra": {"vendor_x1": '"revised"'}},
        )
        assert updated.status_code == 200, updated.text
    finally:
        websocket_manager.disconnect(("spool",), socket)

    events = [json.loads(call.args[0]) for call in socket.send_text.await_args_list]
    assert sorted(event["payload"]["id"] for event in events) == sorted(ids)
    for event in events:
        assert (event["resource"], event["type"]) == ("spool", "updated")
        payload = event["payload"]
        assert payload["filament"]["vendor"]["name"] == "Renamed Extras Co"
        assert payload["filament"]["vendor"]["extra"] == {"vendor_x1": '"revised"', "vendor_x2": '"v2"'}
        assert [tag["uid"] for tag in payload["filament"]["tags"]] == [filament_uid]
        assert [tag["uid"] for tag in payload["tags"]] == ([spool_uid] if payload["id"] == ids[0] else [])
        assert payload["archived"] == (payload["id"] == ids[-1])
        current = await client.get(f"/api/v1/spool/{payload['id']}")
        assert current.status_code == 200, current.text
        assert payload == current.json()
