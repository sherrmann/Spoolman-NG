"""Choice removal must check the current values on every entity, including archived spools."""

import asyncio
import json

import pytest
from httpx import AsyncClient
from sqlalchemy import event

from spoolman import extra_field_registry as registry
from spoolman.database import database
from spoolman.database import setting as db_setting
from spoolman.settings import parse_setting

API = "/api/v1"
USED = 'Brass "satin" é'
DEFINITION = {"name": "Finish", "field_type": "choice", "choices": ["Brass", USED, "Gloss"], "multi_choice": False}


@pytest.mark.parametrize("entity", ["vendor", "filament", "spool", "printer", "location"])
@pytest.mark.parametrize("multi", [False, True])
async def test_only_unused_choices_can_be_removed(client: AsyncClient, entity: str, *, multi: bool) -> None:
    field = f"{API}/field/{entity}/finish"
    path = f"{API}/locations" if entity == "location" else f"{API}/{entity}"
    definition = {**DEFINITION, "multi_choice": multi}
    assert (await client.post(field, json=definition)).status_code == 200
    body = {"name": "Sample"}
    if entity == "filament":
        body.update({"diameter": 1.75, "density": 1.24})
    if entity == "spool":
        filament = (await client.post(f"{API}/filament", json={"diameter": 1.75, "density": 1.24})).json()
        body = {"filament_id": filament["id"], "archived": True}
    # Escaped and literal Unicode spellings mean the same thing. Duplicate selections count once.
    value = [USED, USED] if multi else USED
    created = await client.post(path, json={**body, "extra": {"finish": json.dumps(value)}})
    assert created.status_code == 200, created.text
    item = f"{path}/{created.json()['id']}"

    reduced = {**definition, "choices": [USED, "Gloss"]}
    saved = await client.post(field, json=reduced)
    assert saved.status_code == 200, saved.text
    assert saved.json()[0]["choices"] == [USED, "Gloss"]

    without_used = {**definition, "choices": ["Gloss"]}
    rejected = await client.post(field, json=without_used)
    assert rejected.status_code == 400
    assert f"still used by 1 {entity}" in rejected.json()["message"]
    assert USED in rejected.json()["message"]
    assert (await client.get(f"{API}/field/{entity}")).json()[0]["choices"] == [USED, "Gloss"]

    updated = await client.patch(item, json={"extra": {"finish": json.dumps(["Gloss"] if multi else "Gloss")}})
    assert updated.status_code == 200, updated.text
    assert (await client.post(field, json=without_used)).status_code == 200
    assert (await client.patch(item, json={"extra": {"finish": json.dumps(value)}})).status_code == 400
    # Explicit deletion of the entire field still removes its values, including archived items.
    assert (await client.delete(field)).status_code == 200
    assert (await client.get(item)).json()["extra"] == {}


async def test_defaults_must_be_cleared_or_changed(client: AsyncClient) -> None:
    field = f"{API}/field/spool/finish"
    definition = {**DEFINITION, "multi_choice": True, "default_value": json.dumps(["Brass"])}
    assert (await client.post(field, json=definition)).status_code == 200
    reduced = {**definition, "choices": ["Gloss"]}
    assert (await client.post(field, json=reduced)).status_code == 400
    assert (await client.post(field, json={**reduced, "default_value": None})).status_code == 200


async def test_setting_and_import_share_removal_guard(client: AsyncClient) -> None:
    field = f"{API}/field/vendor/finish"
    setting = f"{API}/setting/extra_fields_vendor"
    assert (await client.post(field, json=DEFINITION)).status_code == 200
    for name in ("A", "B"):
        body = {"name": name, "extra": {"finish": json.dumps(USED, ensure_ascii=name == "A")}}
        assert (await client.post(f"{API}/vendor", json=body)).status_code == 200
    reduced = {**DEFINITION, "entity_type": "vendor", "key": "finish", "choices": ["Gloss"]}
    for value in (json.dumps([reduced]), "[]", "null"):
        rejected = await client.post(setting, json=value)
        assert rejected.status_code == 400
        assert "still used by 2 vendors" in rejected.json()["message"]
    reduced["choices"] = [USED]
    assert (await client.post(setting, json=json.dumps([reduced]))).status_code == 200
    for dry_run in (True, False):
        imported = await client.post(
            f"{API}/import/vendor",
            params={"fmt": "json", "dry_run": dry_run},
            json=[{"name": "C", "extra.finish": json.dumps("Gloss")}],
        )
        assert imported.status_code == 200
        assert "valid choice" in imported.json()["errors"][0]
    assert len((await client.get(f"{API}/vendor")).json()) == 2


async def test_concurrent_writer_rechecks_after_choice_removal(client: AsyncClient) -> None:
    # Simulate a separate worker committing a removal while the local read cache is still stale.
    field = f"{API}/field/vendor/finish"
    assert (await client.post(field, json=DEFINITION)).status_code == 200
    async with database.get_session_maker()() as db:
        await registry.get_extra_fields_for_write(db, registry.EntityType.vendor)
        attempted = asyncio.Event()

        def record_attempt(*_args: object) -> None:
            attempted.set()

        # Wait for the second connection to actually reach SQLite, without timing assumptions.
        event.listen(db.get_bind(), "before_cursor_execute", record_attempt, once=True)
        pending = asyncio.create_task(
            client.post(f"{API}/vendor", json={"name": "Sample", "extra": {"finish": json.dumps(USED)}})
        )
        await asyncio.wait_for(attempted.wait(), timeout=5)
        event.remove(db.get_bind(), "before_cursor_execute", record_attempt)
        assert not pending.done()
        reduced = {**DEFINITION, "entity_type": "vendor", "key": "finish", "choices": ["Gloss"]}
        await db_setting.update(db=db, definition=parse_setting("extra_fields_vendor"), value=json.dumps([reduced]))
        saved = await asyncio.wait_for(pending, timeout=10)
    assert saved.status_code == 400, saved.text
    assert (await client.get(f"{API}/vendor")).json() == []


async def test_field_deletion_clears_its_values_before_notifying_clients(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    finish = f"{API}/field/vendor/finish"
    shape = f"{API}/field/vendor/shape"
    assert (await client.post(finish, json=DEFINITION)).status_code == 200
    assert (await client.post(shape, json=DEFINITION)).status_code == 200
    values = {"finish": json.dumps(USED), "shape": json.dumps("Gloss")}
    vendor = (await client.post(f"{API}/vendor", json={"name": "Sample", "extra": values})).json()
    item = f"{API}/vendor/{vendor['id']}"
    observed = []

    async def observe_change(*_args: object) -> None:
        observed.append((await client.get(item)).json()["extra"])

    monkeypatch.setattr(db_setting, "setting_changed", observe_change)
    assert (await client.delete(finish)).status_code == 200
    assert observed == [{"shape": values["shape"]}]
    assert (await client.delete(finish)).status_code == 404
    assert (await client.get(item)).json()["extra"] == observed[0]
