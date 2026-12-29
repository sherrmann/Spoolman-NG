"""Integration tests for the data import endpoint (issue #55).

Drives POST /api/v1/import/{entity} over the in-process harness: the create/upsert/skip modes, the
all-or-nothing transaction (a bad row commits nothing), dry-run, missing foreign keys, both body
formats, and a full export -> import round-trip that reuses the real /export output.
"""

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from spoolman.database import tag as tag_db

VENDOR = "/api/v1/vendor"
FIL = "/api/v1/filament"
SPOOL = "/api/v1/spool"
IMPORT = "/api/v1/import"
EXPORT = "/api/v1/export"


async def _count(client: AsyncClient, resource: str) -> int:
    resp = await client.get(resource)
    assert resp.status_code == 200, resp.text
    return len(resp.json())


async def _import(client: AsyncClient, entity: str, body: str, **params: object) -> dict:
    resp = await client.post(f"{IMPORT}/{entity}", params=params, content=body)
    assert resp.status_code == 200, resp.text
    return resp.json()


async def test_import_json_creates_vendors(client: AsyncClient):
    body = '[{"name": "Acme"}, {"name": "Globex", "comment": "hi"}]'
    result = await _import(client, "vendor", body, fmt="json", mode="create")
    assert result["created"] == 2
    assert result["errors"] == []
    assert await _count(client, VENDOR) == 2


async def test_import_csv_creates_vendors(client: AsyncClient):
    body = "name,comment\nAcme,first\nGlobex,second\n"
    result = await _import(client, "vendor", body, fmt="csv", mode="create")
    assert result["created"] == 2
    names = {v["name"] for v in (await client.get(VENDOR)).json()}
    assert names == {"Acme", "Globex"}


async def test_import_filament_links_existing_vendor(client: AsyncClient):
    vendor = (await client.post(VENDOR, json={"name": "Acme"})).json()
    body = f'[{{"name": "PLA", "density": 1.24, "diameter": 1.75, "vendor.id": {vendor["id"]}}}]'
    result = await _import(client, "filament", body, fmt="json", mode="create")
    assert result["created"] == 1
    filaments = (await client.get(FIL)).json()
    assert filaments[0]["vendor"]["id"] == vendor["id"]


async def test_import_missing_foreign_key_is_all_or_nothing(client: AsyncClient):
    body = '[{"name": "PLA", "density": 1.24, "diameter": 1.75, "vendor.id": 9999}]'
    result = await _import(client, "filament", body, fmt="json", mode="create")
    assert result["created"] == 0
    assert any("9999" in e for e in result["errors"])
    assert await _count(client, FIL) == 0


async def test_import_bad_row_rolls_back_the_whole_batch(client: AsyncClient):
    # Second row has no name (required) -> the whole import must be rejected, nothing committed.
    body = '[{"name": "Good"}, {"comment": "nameless"}]'
    result = await _import(client, "vendor", body, fmt="json", mode="create")
    assert result["created"] == 0
    assert len(result["errors"]) == 1
    assert await _count(client, VENDOR) == 0


async def test_dry_run_reports_counts_without_committing(client: AsyncClient):
    body = '[{"name": "Acme"}, {"name": "Globex"}]'
    result = await _import(client, "vendor", body, fmt="json", mode="create", dry_run=True)
    assert result["created"] == 2
    assert result["dry_run"] is True
    assert await _count(client, VENDOR) == 0


async def test_upsert_updates_existing_and_inserts_new(client: AsyncClient):
    existing = (await client.post(VENDOR, json={"name": "Original"})).json()
    body = f'[{{"id": {existing["id"]}, "name": "Renamed"}}, {{"name": "Brand New"}}]'
    result = await _import(client, "vendor", body, fmt="json", mode="upsert")
    assert result["updated"] == 1
    assert result["created"] == 1
    refreshed = (await client.get(f"{VENDOR}/{existing['id']}")).json()
    assert refreshed["name"] == "Renamed"


async def test_skip_existing_leaves_existing_untouched(client: AsyncClient):
    existing = (await client.post(VENDOR, json={"name": "Original"})).json()
    body = f'[{{"id": {existing["id"]}, "name": "Should Not Apply"}}, {{"name": "Fresh"}}]'
    result = await _import(client, "vendor", body, fmt="json", mode="skip_existing")
    assert result["skipped"] == 1
    assert result["created"] == 1
    refreshed = (await client.get(f"{VENDOR}/{existing['id']}")).json()
    assert refreshed["name"] == "Original"


async def test_create_mode_ignores_id_and_always_inserts(client: AsyncClient):
    existing = (await client.post(VENDOR, json={"name": "Original"})).json()
    body = f'[{{"id": {existing["id"]}, "name": "Copy"}}]'
    result = await _import(client, "vendor", body, fmt="json", mode="create")
    assert result["created"] == 1
    assert result["updated"] == 0
    # Original still present, plus the new copy.
    assert await _count(client, VENDOR) == 2


async def test_unknown_entity_is_reported_not_crashed(client: AsyncClient):
    result = await _import(client, "widget", "[]", fmt="json", mode="create")
    assert result["created"] == 0
    assert any("widget" in e for e in result["errors"])


async def test_export_then_import_roundtrip_preserves_spool(client: AsyncClient):
    # Build vendor -> filament -> spool, consume some, then export all three and re-import via upsert.
    vendor = (await client.post(VENDOR, json={"name": "Acme", "empty_spool_weight": 200})).json()
    filament = (
        await client.post(
            FIL,
            json={"name": "PLA", "density": 1.24, "diameter": 1.75, "weight": 1000, "vendor_id": vendor["id"]},
        )
    ).json()
    spool = (await client.post(SPOOL, json={"filament_id": filament["id"], "initial_weight": 1000})).json()
    await client.put(f"{SPOOL}/{spool['id']}/use", json={"use_weight": 250})

    before = (await client.get(f"{SPOOL}/{spool['id']}")).json()

    # Export each level as JSON and re-import with upsert (ids are preserved in the same DB).
    for entity in ("vendors", "filaments", "spools"):
        exported = (await client.get(f"{EXPORT}/{entity}", params={"fmt": "json"})).text
        singular = entity[:-1]
        result = await _import(client, singular, exported, fmt="json", mode="upsert")
        assert result["errors"] == [], f"{entity}: {result['errors']}"
        assert result["updated"] >= 1

    after = (await client.get(f"{SPOOL}/{spool['id']}")).json()
    assert after["used_weight"] == pytest.approx(before["used_weight"])
    assert after["remaining_weight"] == pytest.approx(before["remaining_weight"])
    assert after["filament"]["id"] == filament["id"]
    # No duplicate rows were created by the round-trip.
    assert await _count(client, VENDOR) == 1
    assert await _count(client, FIL) == 1


@pytest.mark.parametrize("mode", ["upsert", "skip_existing"])
async def test_generated_ids_never_match_later_source_rows(client: AsyncClient, mode: str) -> None:
    # On an empty SQLite database the first insert receives id 1. It did not exist before the file.
    body = "id,name\n99,First\n1,Second\n"
    preview = await _import(client, "vendor", body, fmt="csv", mode=mode, dry_run=True)
    assert (preview["created"], preview["updated"], preview["skipped"]) == (2, 0, 0)
    assert await _import(client, "vendor", body, fmt="csv", mode=mode) == {**preview, "dry_run": False}
    assert {v["name"] for v in (await client.get(VENDOR)).json()} == {"First", "Second"}


@pytest.mark.parametrize("mode", ["upsert", "skip_existing"])
async def test_foreign_key_lookups_cannot_expose_new_ids_to_later_rows(client: AsyncClient, mode: str) -> None:
    first = (await client.post(VENDOR, json={"name": "First manufacturer"})).json()
    second = (await client.post(VENDOR, json={"name": "Second manufacturer"})).json()
    # Resolving the second vendor must not flush the first filament (whose generated ID will be 1).
    body = (
        "id,name,density,diameter,vendor.id\n"
        f"99,A,1.24,1.75,{first['id']}\n"
        f"98,B,1.24,1.75,{second['id']}\n"
        f"1,C,1.24,1.75,{second['id']}\n"
    )
    preview = await _import(client, "filament", body, fmt="csv", mode=mode, dry_run=True)
    assert (preview["created"], preview["updated"], preview["skipped"]) == (3, 0, 0)
    assert await _count(client, FIL) == 0
    assert await _import(client, "filament", body, fmt="csv", mode=mode) == {**preview, "dry_run": False}
    assert {f["name"]: f["vendor"]["id"] for f in (await client.get(FIL)).json()} == {
        "A": first["id"],
        "B": second["id"],
        "C": second["id"],
    }


# --- tags: the comma-separated UIDs the export writes for a spool or a filament ---

UID_FRONT = "04A1B2C3D4E5F6"
UID_BACK = "04A1B2C3D4E5F7"


async def _filament(client: AsyncClient) -> int:
    return (await client.post(FIL, json={"name": "PLA", "density": 1.24, "diameter": 1.75})).json()["id"]


async def _spool(client: AsyncClient, filament_id: int, *uids: str) -> int:
    spool_id = (await client.post(SPOOL, json={"filament_id": filament_id})).json()["id"]
    for uid in uids:
        resp = await client.post(f"{SPOOL}/{spool_id}/tag", json={"uid": uid, "format": "ntag"})
        assert resp.status_code == 201, resp.text
    return spool_id


async def _uids(client: AsyncClient, resource: str, row_id: int) -> set[str]:
    return {tag["uid"] for tag in (await client.get(f"{resource}/{row_id}")).json()["tags"]}


async def test_import_links_every_tag_and_the_spool_is_found_by_each(client: AsyncClient):
    fil = await _filament(client)
    # Any spelling a reader produces, stray spaces and a repeated UID included.
    body = f'filament.id,tags\n{fil},"04:a1:b2:c3:d4:e5:f6, 04-A1-B2-C3-D4-E5-F7,{UID_FRONT}"\n{fil},\n'

    result = await _import(client, "spool", body, fmt="csv")

    assert (result["created"], result["errors"]) == (2, [])
    spools = (await client.get(SPOOL)).json()
    assert [{tag["uid"] for tag in spool["tags"]} for spool in spools] == [{UID_FRONT, UID_BACK}, set()]
    for uid in (UID_FRONT, UID_BACK):
        assert [s["id"] for s in (await client.get(SPOOL, params={"tag": uid})).json()] == [spools[0]["id"]]


@pytest.mark.parametrize("fmt", ["csv", "json"])
@pytest.mark.parametrize(("resource", "entity"), [(SPOOL, "spool"), (FIL, "filament")])
async def test_export_then_import_restores_tags(client: AsyncClient, resource: str, entity: str, fmt: str):
    fil = await _filament(client)
    row_id = await _spool(client, fil) if entity == "spool" else fil
    for uid in (UID_FRONT, UID_BACK):
        await client.post(f"{resource}/{row_id}/tag", json={"uid": uid})
    exported = (await client.get(f"{EXPORT}/{entity}s", params={"fmt": fmt})).text
    for uid in (UID_FRONT, UID_BACK):
        await client.delete(f"{resource}/{row_id}/tag/{uid}")
    assert await _uids(client, resource, row_id) == set()

    # The second pass finds the tags already linked to this row, which is not a conflict.
    for _ in range(2):
        result = await _import(client, entity, exported, fmt=fmt, mode="upsert")
        assert (result["updated"], result["errors"]) == (1, [])
        assert await _uids(client, resource, row_id) == {UID_FRONT, UID_BACK}


@pytest.mark.parametrize(("cell", "expected"), [("", {UID_FRONT}), (UID_BACK, {UID_FRONT, UID_BACK})])
async def test_upsert_never_unlinks_a_tag(client: AsyncClient, cell: str, expected: set[str]):
    fil = await _filament(client)
    spool = await _spool(client, fil, UID_FRONT)

    result = await _import(client, "spool", f"id,filament.id,tags\n{spool},{fil},{cell}\n", fmt="csv", mode="upsert")

    assert (result["updated"], result["errors"]) == (1, [])
    assert await _uids(client, SPOOL, spool) == expected
    # What was known about the tag it already had is kept too.
    tags = (await client.get(f"{SPOOL}/{spool}")).json()["tags"]
    assert {tag["uid"]: tag.get("format") for tag in tags}[UID_FRONT] == "ntag"


async def test_skip_existing_does_not_link_tags_to_the_skipped_row(client: AsyncClient):
    fil = await _filament(client)
    spool = await _spool(client, fil)
    body = f"id,filament.id,tags\n{spool},{fil},{UID_FRONT}\n"
    result = await _import(client, "spool", body, fmt="csv", mode="skip_existing")
    assert (result["skipped"], result["errors"]) == (1, [])
    assert await _uids(client, SPOOL, spool) == set()


@pytest.mark.parametrize("dry_run", [True, False])
@pytest.mark.parametrize(
    ("holder", "mode"),
    [("spool", "create"), ("filament", "create"), ("filament", "upsert"), ("filament", "skip_existing")],
)
async def test_a_tag_linked_elsewhere_is_refused_and_nothing_is_written(
    client: AsyncClient, *, holder: str, mode: str, dry_run: bool
):
    fil = await _filament(client)
    if holder == "spool":
        held_by = await _spool(client, fil, UID_FRONT)
    else:
        held_by = fil
        await client.post(f"{FIL}/{fil}/tag", json={"uid": UID_FRONT})
    before = await _count(client, SPOOL)

    # The first row is fine by itself; the second claims the tag for a new spool.
    body = f"filament.id,tags\n{fil},{UID_BACK}\n{fil},{UID_FRONT}\n"
    result = await _import(client, "spool", body, fmt="csv", mode=mode, dry_run=dry_run)

    assert result["errors"] == [f"Row 1: Tag {UID_FRONT} is already linked to {holder} {held_by}."]
    assert await _count(client, SPOOL) == before
    assert (await client.get(SPOOL, params={"tag": UID_BACK})).json() == []


@pytest.mark.parametrize("dry_run", [True, False])
@pytest.mark.parametrize("mode", ["create", "upsert", "skip_existing"])
async def test_one_new_tag_on_two_rows_is_refused(client: AsyncClient, *, mode: str, dry_run: bool):
    fil = await _filament(client)
    body = f"filament.id,tags\n{fil},{UID_FRONT}\n{fil},04:a1:b2:c3:d4:e5:f6\n"
    result = await _import(client, "spool", body, fmt="csv", mode=mode, dry_run=dry_run)
    assert result["errors"] == [f"Row 1: Tag {UID_FRONT} is already used by an earlier row."]
    assert await _count(client, SPOOL) == 0


async def test_dry_run_links_nothing(client: AsyncClient):
    fil = await _filament(client)
    spool = await _spool(client, fil)
    body = f"id,filament.id,tags\n{spool},{fil},{UID_FRONT}\n,{fil},{UID_BACK}\n"
    result = await _import(client, "spool", body, fmt="csv", mode="upsert", dry_run=True)
    assert (result["updated"], result["created"], result["errors"]) == (1, 1, [])
    assert await _uids(client, SPOOL, spool) == set()
    assert await _count(client, SPOOL) == 1


@pytest.mark.parametrize(
    ("tags", "message"),
    [
        ('"not-a-uid"', "must be hexadecimal"),
        ('"4A1B2C3D4E5F6"', "odd number of hex digits"),  # a spreadsheet dropped the leading zero
        ('[{"uid": "04A1B2C3D4E5F6"}]', "comma-separated string"),
    ],
)
async def test_an_invalid_tag_is_a_row_error(client: AsyncClient, tags: str, message: str):
    fil = await _filament(client)
    result = await _import(client, "spool", f'[{{"filament.id": {fil}, "tags": {tags}}}]', fmt="json")
    assert len(result["errors"]) == 1
    assert message in result["errors"][0]
    assert await _count(client, SPOOL) == 0


@pytest.mark.parametrize("mode", ["upsert", "skip_existing"])
async def test_tag_lookups_cannot_expose_new_ids_to_later_rows(client: AsyncClient, mode: str):
    fil = await _filament(client)
    known = await _spool(client, fil, UID_BACK)
    # Matching the second row by its tag must not flush the first spool, which will get the next ID.
    body = f"id,filament.id,comment,tags\n99,{fil},A,{UID_FRONT}\n98,{fil},B,{UID_BACK}\n{known + 1},{fil},C,\n"
    result = await _import(client, "spool", body, fmt="csv", mode=mode)
    assert (result["created"], result["updated"] + result["skipped"], result["errors"]) == (2, 1, [])
    assert {"A", "C"} <= {s.get("comment") for s in (await client.get(SPOOL)).json()}


async def test_a_tag_linked_during_the_import_is_reported_and_nothing_is_written(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
):
    fil = await _filament(client)
    winner = await _spool(client, fil)
    load_for_import = tag_db.load_for_import

    async def lose_the_race(db: AsyncSession) -> tag_db.ImportTags:
        tags = await load_for_import(db)
        resp = await client.post(f"{SPOOL}/{winner}/tag", json={"uid": UID_FRONT})
        assert resp.status_code == 201, resp.text
        return tags

    monkeypatch.setattr(tag_db, "load_for_import", lose_the_race)
    result = await _import(client, "spool", f"filament.id,tags\n{fil},{UID_FRONT}\n", fmt="csv")

    assert result["created"] == 0
    assert "refused the import" in result["errors"][0]
    assert await _count(client, SPOOL) == 1
    assert await _uids(client, SPOOL, winner) == {UID_FRONT}


@pytest.mark.parametrize("mode", ["create", "upsert", "skip_existing"])
async def test_a_filament_is_linked_to_its_tag_but_not_matched_by_it(client: AsyncClient, mode: str):
    body = f"name,density,diameter,tags\nPLA,1.24,1.75,{UID_FRONT}\n"
    assert (await _import(client, "filament", body, fmt="csv", mode=mode))["errors"] == []
    [filament] = (await client.get(FIL, params={"tag": UID_FRONT})).json()
    result = await _import(client, "filament", body, fmt="csv", mode=mode)
    assert result["errors"] == [f"Row 0: Tag {UID_FRONT} is already linked to filament {filament['id']}."]


@pytest.mark.parametrize("source_id", ["", "999"])
async def test_importing_the_same_scans_twice_adds_the_spools_once(client: AsyncClient, source_id: str):
    # A scanner knows a new spool's tags but not its id, or has an id from somewhere else.
    fil = await _filament(client)
    first = f"id,filament.id,used_weight,tags\n{source_id},{fil},100,{UID_FRONT}\n,{fil},0,A0000001\n"
    result = await _import(client, "spool", first, fmt="csv", mode="upsert")
    assert (result["created"], result["updated"], result["errors"]) == (2, 0, [])
    ids = {s["id"] for s in (await client.get(SPOOL)).json()}

    # The next scan also read the tag on the spool's other side: one known tag is enough.
    second = first.replace("100", "150").replace(UID_FRONT, f'"{UID_BACK},{UID_FRONT}"')
    preview = await _import(client, "spool", second, fmt="csv", mode="upsert", dry_run=True)
    result = await _import(client, "spool", second, fmt="csv", mode="upsert")

    assert (result["created"], result["updated"], result["errors"]) == (0, 2, [])
    assert preview == {**result, "dry_run": True}
    assert {s["id"] for s in (await client.get(SPOOL)).json()} == ids
    [spool] = (await client.get(SPOOL, params={"tag": UID_BACK})).json()
    assert spool["used_weight"] == 150
    assert {tag["uid"] for tag in spool["tags"]} == {UID_FRONT, UID_BACK}


@pytest.mark.parametrize("rows", [("", ""), ("{id}", ""), ("", "{id}")])
async def test_two_rows_that_reach_one_spool_by_tag_are_refused(client: AsyncClient, rows: tuple[str, str]):
    fil = await _filament(client)
    spool = await _spool(client, fil, UID_FRONT, UID_BACK)
    first, second = (source_id.format(id=spool) for source_id in rows)
    # Both sides of one spool scanned as two rows: which weight is right is not ours to guess.
    body = f"id,filament.id,used_weight,tags\n{first},{fil},100,{UID_FRONT}\n{second},{fil},900,{UID_BACK}\n"
    result = await _import(client, "spool", body, fmt="csv", mode="upsert")
    assert result["errors"] == [f"Row 1: an earlier row already updates spool {spool}"]
    assert (await client.get(f"{SPOOL}/{spool}")).json()["used_weight"] == 0

    result = await _import(client, "spool", body, fmt="csv", mode="skip_existing")
    assert (result["skipped"], result["errors"]) == (2, [])


async def test_any_one_known_tag_finds_the_spool(client: AsyncClient):
    # Bambu spools carry a tag on each side, and both hold the same 16-byte roll number.
    fil, roll = await _filament(client), "00112233445566778899AABBCCDDEEFF"
    for uid in (UID_FRONT, UID_BACK):
        body = f'id,filament.id,tags\n,{fil},"{uid},{roll}"\n'
        assert (await _import(client, "spool", body, fmt="csv", mode="upsert"))["errors"] == []
    [spool] = (await client.get(SPOOL)).json()
    assert {tag["uid"] for tag in spool["tags"]} == {UID_FRONT, UID_BACK, roll}


async def test_skip_existing_skips_a_spool_known_by_its_tag(client: AsyncClient):
    fil = await _filament(client)
    spool = await _spool(client, fil, UID_FRONT)
    body = f'filament.id,comment,tags\n{fil},Changed,"{UID_FRONT},{UID_BACK}"\n{fil},New,A0000001\n'
    result = await _import(client, "spool", body, fmt="csv", mode="skip_existing")
    assert (result["created"], result["skipped"], result["errors"]) == (1, 1, [])
    assert "comment" not in (await client.get(f"{SPOOL}/{spool}")).json()
    assert await _uids(client, SPOOL, spool) == {UID_FRONT}


async def test_a_known_id_wins_over_the_tag_and_a_contradiction_is_refused(client: AsyncClient):
    fil = await _filament(client)
    first = await _spool(client, fil, UID_FRONT)
    second = await _spool(client, fil, UID_BACK)
    body = f"id,filament.id,tags\n{first},{fil},{UID_BACK}\n"
    result = await _import(client, "spool", body, fmt="csv", mode="upsert")
    assert result["errors"] == [f"Row 0: Tag {UID_BACK} is already linked to spool {second}."]


@pytest.mark.parametrize("mode", ["upsert", "skip_existing"])
async def test_tags_of_two_spools_on_one_row_are_refused(client: AsyncClient, mode: str):
    fil = await _filament(client)
    await _spool(client, fil, UID_FRONT)
    second = await _spool(client, fil, UID_BACK)
    body = f'filament.id,tags\n{fil},"{UID_FRONT},{UID_BACK}"\n'
    result = await _import(client, "spool", body, fmt="csv", mode=mode)
    assert result["errors"] == [f"Row 0: Tag {UID_BACK} is already linked to spool {second}."]


@pytest.mark.parametrize("mode", ["upsert", "skip_existing"])
async def test_a_tag_does_not_match_a_spool_of_another_filament(client: AsyncClient, mode: str):
    fil, other = await _filament(client), await _filament(client)
    spool = await _spool(client, fil, UID_FRONT)

    # A sticker moved to a new spool must not overwrite the record of the old one.
    result = await _import(client, "spool", f"filament.id,tags\n{other},{UID_FRONT}\n", fmt="csv", mode=mode)
    assert f"linked to spool {spool}, which has filament {fil}" in result["errors"][0]
    assert (await client.get(f"{SPOOL}/{spool}")).json()["filament"]["id"] == fil

    # With the spool's id the change of filament is explicit, as it is without tags.
    body = f"id,filament.id,tags\n{spool},{other},{UID_FRONT}\n"
    assert (await _import(client, "spool", body, fmt="csv", mode="upsert"))["errors"] == []
    assert (await client.get(f"{SPOOL}/{spool}")).json()["filament"]["id"] == other


async def test_an_unquoted_tag_list_is_reported(client: AsyncClient):
    fil = await _filament(client)
    result = await _import(client, "spool", f"filament.id,tags\n{fil},{UID_FRONT},{UID_BACK}\n", fmt="csv")
    assert any("more cells than the header" in error for error in result["errors"])
    assert await _count(client, SPOOL) == 0
