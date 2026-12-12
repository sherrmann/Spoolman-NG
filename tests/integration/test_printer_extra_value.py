"""Conditional updates to one declared printer extra field over ASGI and SQLite."""

import asyncio

import pytest
from httpx import AsyncClient

from spoolman.api.v1.models import PrinterEvent
from spoolman.exceptions import ItemNotFoundError
from spoolman.ws import websocket_manager


async def printer_with_fields(client: AsyncClient) -> str:
    for key in ("slots", "owner"):
        response = await client.post(f"/api/v1/field/printer/{key}", json={"name": key, "field_type": "text"})
        assert response.status_code == 200, response.text
    created = await client.post("/api/v1/printer", json={"name": "Test", "extra": {"owner": '"Ada"'}})
    assert created.status_code == 200, created.text
    return f"/api/v1/printer/{created.json()['id']}"


async def test_write_refreshed_printer_and_notify_after_commit(client: AsyncClient, monkeypatch: pytest.MonkeyPatch):
    printer = await printer_with_fields(client)
    events = []

    async def observe(topic: tuple[str, ...], event: PrinterEvent) -> None:
        stored = (await client.get(printer)).json()["extra"]
        events.append((topic, event.type.value, event.payload.extra, stored))

    monkeypatch.setattr(websocket_manager, "send", observe)
    endpoint = f"{printer}/extra/slots"
    for expected, value in ((None, '"blue"'), ('"blue"', '"Blue"')):
        response = await client.put(endpoint, json={"value": value, "expected_value": expected})
        assert response.status_code == 200, response.text
        extra = {"owner": '"Ada"', "slots": value}
        assert response.json()["extra"] == extra
        assert events[-1] == (("printer", str(response.json()["id"])), "updated", extra, extra)

    stale = await client.put(endpoint, json={"value": '"wrong"', "expected_value": '"blue"'})
    assert stale.status_code == 409
    assert len(events) == 2
    assert (await client.get(printer)).json()["extra"] == {"owner": '"Ada"', "slots": '"Blue"'}


@pytest.mark.parametrize("expected", [None, '"old"'])
async def test_competing_writes_have_one_winner(client: AsyncClient, expected: str | None):
    printer = await printer_with_fields(client)
    endpoint = f"{printer}/extra/slots"
    if expected is not None:
        assert (await client.put(endpoint, json={"expected_value": None, "value": expected})).status_code == 200
    results = await asyncio.gather(
        *(client.put(endpoint, json={"value": value, "expected_value": expected}) for value in ('"A"', '"B"'))
    )
    assert sorted(result.status_code for result in results) == [200, 409]
    winner = next(result.json()["extra"] for result in results if result.status_code == 200)
    assert (await client.get(printer)).json()["extra"] == winner
    assert winner["owner"] == '"Ada"'


async def test_concurrent_edits_to_different_fields_survive(client: AsyncClient):
    printer = await printer_with_fields(client)
    slots, owner = await asyncio.gather(
        client.put(f"{printer}/extra/slots", json={"expected_value": None, "value": '"A"'}),
        client.put(f"{printer}/extra/owner", json={"expected_value": '"Ada"', "value": '"Sal"'}),
    )
    assert slots.status_code == owner.status_code == 200
    assert (await client.get(printer)).json()["extra"] == {"slots": '"A"', "owner": '"Sal"'}
    # The original whole-printer edit still replaces the supplied extras map.
    patched = await client.patch(printer, json={"extra": {"owner": '"Ada"'}})
    assert patched.json()["extra"] == {"owner": '"Ada"'}


async def test_require_existing_field_valid_value_and_explicit_expectation(client: AsyncClient):
    printer = await printer_with_fields(client)
    for key, body, code in (
        ("unknown", {"value": '"blue"', "expected_value": None}, 400),
        ("slots", {"value": "12", "expected_value": None}, 400),
        ("slots", {"value": "blue", "expected_value": None}, 400),
        ("slots", {"value": '"blue"'}, 422),
        ("slots", {"value": '"blue"', "expected_value": '"missing"'}, 409),
    ):
        response = await client.put(f"{printer}/extra/{key}", json=body)
        assert response.status_code == code, response.text
    # The production sub-app maps this domain exception to 404.
    for expected in (None, '"missing"'):
        with pytest.raises(ItemNotFoundError):
            await client.put("/api/v1/printer/999999/extra/slots", json={"value": '"blue"', "expected_value": expected})
    assert (await client.get(printer)).json()["extra"] == {"owner": '"Ada"'}
