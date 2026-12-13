"""Creating a spool from a tag while something else claims the same tag (cf. upstream #1210).

The create paths check the UID, then write the new spool and UID in one transaction. A
reader retry or a manual bind that claims the UID first must leave only the winning spool.
"""

import asyncio
import base64

import pytest
from httpx import AsyncClient
from sqlalchemy import text

from spoolman.api.v1 import nfc
from spoolman.api.v1.models import EventType, SpoolEvent
from spoolman.database import models
from spoolman.database import tag as tag_db
from spoolman.database.database import get_db_session, get_session_maker
from spoolman.ws import websocket_manager
from tests.nfc.test_openprinttag_codec import _build_memory, _build_payload

FIL = "/api/v1/filament"
SPOOL = "/api/v1/spool"
NFC = "/api/v1/nfc"
UID = "04AABBCCDDEE01"


@pytest.fixture(autouse=True)
def _fresh_create_lock(monkeypatch: pytest.MonkeyPatch) -> None:
    """Give each test its own create lock.

    An asyncio.Lock binds to the event loop it is first contended on, and every test runs on a
    new loop, so the module's lock would fail any later test that contends it again.
    """
    monkeypatch.setattr(nfc, "_AUTO_CREATE_LOCK", asyncio.Lock())


async def _make_spool(client: AsyncClient) -> tuple[int, int]:
    fil = await client.post(FIL, json={"density": 1.24, "diameter": 1.75, "name": "Elsewhere"})
    assert fil.status_code == 200, fil.text
    sp = await client.post(SPOOL, json={"filament_id": fil.json()["id"]})
    assert sp.status_code == 200, sp.text
    return fil.json()["id"], sp.json()["id"]


async def _spool_ids(client: AsyncClient) -> set[int]:
    return {s["id"] for s in (await client.get(SPOOL)).json()}


async def _filament_ids(client: AsyncClient) -> set[int]:
    return {f["id"] for f in (await client.get(FIL)).json()}


async def _holder(uid: str) -> models.Spool | models.Filament | None:
    async for db in get_db_session():
        return await tag_db.find_by_uid(db, uid)
    return None


def _hide_competing_claim(monkeypatch: pytest.MonkeyPatch, *, until_insert: bool = False) -> None:
    """Let a real prebound UID appear after the request's initial reads."""
    real_link = tag_db._link  # noqa: SLF001
    real_get = tag_db._get_tag_by_uid  # noqa: SLF001
    linking = False
    first_link_read = True

    async def link_after_competitor(*args, **kwargs):  # noqa: ANN002, ANN003, ANN202
        nonlocal linking
        linking = True
        return await real_link(*args, **kwargs)

    async def get_competing_claim(db, uid):  # noqa: ANN001, ANN202
        nonlocal first_link_read
        if not linking:
            return None
        if until_insert and first_link_read:
            first_link_read = False
            return None
        return await real_get(db, uid)

    monkeypatch.setattr(tag_db, "_link", link_after_competitor)
    monkeypatch.setattr(tag_db, "_get_tag_by_uid", get_competing_claim)


def _openprinttag_b64() -> str:
    payload, _, _, _ = _build_payload({9: 0})  # material type: PLA
    return base64.b64encode(_build_memory(payload)).decode()


CREATE_REQUESTS = {
    "tigertag": lambda: (
        f"{NFC}/create-from-tag",
        {"tag_type": "tigertag", "id_product": 41, "id_material": 7, "nfc_tag_uid": UID},
    ),
    "qidi": lambda: (
        f"{NFC}/create-from-tag",
        {"tag_type": "qidi", "material_code": 4, "color_code": 6, "nfc_tag_uid": UID},
    ),
    "openprinttag": lambda: (
        f"{NFC}/lookup",
        {"raw_data_b64": _openprinttag_b64(), "tag_type": "openprinttag", "auto_create": True, "nfc_tag_uid": UID},
    ),
}


@pytest.mark.parametrize("kind", sorted(CREATE_REQUESTS))
async def test_failed_tag_insert_leaves_no_spool_and_the_request_can_be_retried(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch, kind: str
):
    url, body = CREATE_REQUESTS[kind]()
    events: list[SpoolEvent] = []

    async def record_event(_topic, event):  # noqa: ANN001, ANN202
        if isinstance(event, SpoolEvent):
            events.append(event)

    monkeypatch.setattr(websocket_manager, "send", record_event)
    async with get_session_maker().begin() as db:
        await db.execute(
            text("""
                CREATE TRIGGER refuse_tag BEFORE INSERT ON tag
                BEGIN SELECT RAISE(ABORT, 'Test rejected tag'); END
            """)
        )

    try:
        failed = await client.post(url, json=body)
        assert failed.status_code == 200, failed.text
        assert failed.json()["success"] is False
        assert await _spool_ids(client) == set()
        assert await _holder(UID) is None
        assert events == []
        if kind == "qidi":
            assert await _filament_ids(client) == set()
    finally:
        async with get_session_maker().begin() as db:
            await db.execute(text("DROP TRIGGER refuse_tag"))

    retried = (await client.post(url, json=body)).json()
    assert retried["success"], retried
    assert (await client.post(url, json=body)).json()["spool_id"] == retried["spool_id"]
    assert await _spool_ids(client) == {retried["spool_id"]}
    holder = await _holder(UID)
    assert isinstance(holder, models.Spool)
    assert holder.id == retried["spool_id"]
    (added,) = events
    assert added.type == EventType.ADDED
    assert added.payload.id == holder.id
    assert [tag.uid for tag in added.payload.tags] == [UID]


@pytest.mark.parametrize("kind", sorted(CREATE_REQUESTS))
async def test_a_spool_claiming_the_tag_first_wins_and_no_duplicate_is_left(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    kind: str,
):
    _, winner_id = await _make_spool(client)
    spools_before = await _spool_ids(client)
    filaments_before = await _filament_ids(client)

    async with get_session_maker().begin() as db:
        await tag_db.link_spool(db=db, spool_id=winner_id, uid=UID)
    _hide_competing_claim(monkeypatch)
    url, body = CREATE_REQUESTS[kind]()

    resp = await client.post(url, json=body)

    assert resp.json()["success"] is True, resp.text
    assert resp.json()["spool_id"] == winner_id
    assert "created" not in resp.json()["message"]
    assert await _spool_ids(client) == spools_before
    if kind == "qidi":
        # A Qidi filament is made for the one spool and rolls back with it.
        assert await _filament_ids(client) == filaments_before
    holder = await _holder(UID)
    assert isinstance(holder, models.Spool)
    assert holder.id == winner_id


@pytest.mark.parametrize("kind", sorted(CREATE_REQUESTS))
async def test_a_filament_claiming_the_tag_first_refuses_and_leaves_no_spool(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    kind: str,
):
    filament_id, _ = await _make_spool(client)
    spools_before = await _spool_ids(client)

    async with get_session_maker().begin() as db:
        await tag_db.link_filament(db=db, filament_id=filament_id, uid=UID)
    _hide_competing_claim(monkeypatch)
    url, body = CREATE_REQUESTS[kind]()

    resp = await client.post(url, json=body)

    assert resp.json()["success"] is False
    assert f"filament {filament_id}" in resp.json()["message"]
    assert resp.json().get("spool_id") is None
    assert await _spool_ids(client) == spools_before
    holder = await _holder(UID)
    assert isinstance(holder, models.Filament)
    assert holder.id == filament_id


@pytest.mark.parametrize("tag_type", ["tigertag", "qidi"])
async def test_concurrent_create_from_tag_submits_make_one_spool(
    client: AsyncClient,
    tag_type: str,
):
    spools_before = await _spool_ids(client)
    _, body = CREATE_REQUESTS[tag_type]()

    responses = await asyncio.gather(*(client.post(f"{NFC}/create-from-tag", json=body) for _ in range(5)))

    assert all(r.json()["success"] for r in responses), [r.text for r in responses]
    ids = {r.json()["spool_id"] for r in responses}
    assert len(ids) == 1
    assert await _spool_ids(client) == spools_before | ids
    holder = await _holder(UID)
    assert isinstance(holder, models.Spool)
    assert {holder.id} == ids


async def test_a_claim_caught_only_by_the_unique_index_is_resolved_the_same_way(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
):
    """The link's first read misses the competing tag, so the insert hits the unique index."""
    _, winner_id = await _make_spool(client)
    spools_before = await _spool_ids(client)
    async with get_session_maker().begin() as db:
        await tag_db.link_spool(db=db, spool_id=winner_id, uid=UID)
    _hide_competing_claim(monkeypatch, until_insert=True)
    url, body = CREATE_REQUESTS["tigertag"]()

    resp = await client.post(url, json=body)

    assert resp.json()["success"] is True, resp.text
    assert resp.json()["spool_id"] == winner_id
    assert await _spool_ids(client) == spools_before
