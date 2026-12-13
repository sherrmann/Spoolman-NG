"""Remote-reader scans of the public MIT-licensed Prusa sample in the OpenPrintTag specification."""

import asyncio
import base64
from pathlib import Path

import pytest
from httpx import AsyncClient

from spoolman.database import tag as tag_db
from spoolman.exceptions import ItemCreateError
from tests.nfc.test_openprinttag_codec import _build_memory, _build_ndef_record

SCAN = "/api/v1/tag/scan"
# docs_src/sample_data/sample_tag.bin from OpenPrintTag/openprinttag-specification
SAMPLE = Path(__file__).parents[1] / "fixtures/openprinttag/prusa_sample_tag.bin"


def scan_body(uid: str, *, create: bool = False) -> dict:
    return {
        "uid": uid,
        "format": "OpenPrintTag",
        "payload_b64": base64.b64encode(SAMPLE.read_bytes()).decode("ascii"),
        "create": create,
    }


@pytest.mark.parametrize("send_format", [True, False])
async def test_remote_reader_previews_creates_and_reuses_product(client: AsyncClient, *, send_format: bool) -> None:
    body = scan_body("04AABBCC")
    if not send_format:
        del body["format"]
    preview = await client.post(SCAN, json=body)
    assert preview.status_code == 200
    info = preview.json()
    assert info["format"] == ("OpenPrintTag" if send_format else "openprinttag")
    assert info["payload_b64"] == body["payload_b64"]
    assert info["decoded"]["vendor_name"] == "Prusament"
    assert info["decoded"]["name"] == "PLA Galaxy Black"
    assert info["decoded"]["material"] == "PLA"
    assert info["matched_spool_id"] is None
    assert info["created"] is False
    assert (await client.get("/api/v1/spool")).json() == []

    body["create"] = True
    creation = await client.post(SCAN, json=body)
    assert creation.status_code == 200
    first = creation.json()
    assert first["created"]
    assert first["spool"]["used_weight"] == 0
    assert first["spool"]["initial_weight"] == 1012
    assert first["spool"]["filament"]["weight"] == 1000
    assert first["spool"]["filament"]["color_hex"] == "3D3E3D"
    assert first["spool"]["filament"]["settings_extruder_temp"] == 220

    again = (await client.post(SCAN, json=body)).json()
    assert again["created"] is False
    assert again["matched_spool_id"] == first["matched_spool_id"]
    assert again["spool"]["tags"][0]["format"] == "openprinttag"

    second = (await client.post(SCAN, json=scan_body("04AABBDD", create=True))).json()
    assert second["created"]
    assert second["matched_spool_id"] != first["matched_spool_id"]
    assert second["spool"]["filament"]["id"] == first["spool"]["filament"]["id"]

    fid = first["spool"]["filament"]["id"]
    link = await client.post(f"/api/v1/filament/{fid}/tag", json={"uid": "04AABBEE"})
    assert link.is_success
    held = (await client.post(SCAN, json=scan_body("04AABBEE", create=True))).json()
    assert held["created"] is False
    assert held["matched_filament_id"] == fid
    assert len((await client.get("/api/v1/spool")).json()) == 2


async def test_reader_format_takes_priority_over_payload(client: AsyncClient) -> None:
    body = scan_body("04AABBCC", create=True)
    for explicit in ("qidi", "new-format", " "):
        result = (await client.post(SCAN, json={**body, "format": explicit})).json()
        assert result["format"] == explicit
        assert "decoded" not in result
        assert not result["created"]
    assert (await client.get("/api/v1/spool")).json() == []


async def test_unidentified_payloads_only_resolve_the_uid(client: AsyncClient) -> None:
    # Two different FFF records in the same NDEF message (MB on first, ME on last).
    pla = _build_ndef_record(bytes.fromhex("a0 a2 08 00 09 00"))
    petg = _build_ndef_record(bytes.fromhex("a0 a2 08 00 09 01"))

    def with_second_record(record: bytes) -> bytes:
        records = b"\x92" + pla[1:] + record
        return b"\xe1\x40\x00\x00\x03" + bytes([len(records)]) + records + b"\xfe"

    sample = SAMPLE.read_bytes()
    invalid = [
        sample[:165],  # complete main section, incomplete NDEF TLV
        sample[:6] + (157).to_bytes(2, "big") + sample[8:165],  # complete TLV, incomplete record
        sample.replace(b"application/vnd.openprinttag", b"application/vnd.someothertag"),
        _build_memory(bytes.fromhex("a2 00 00 08 00")),  # main offset points into metadata
        _build_memory(bytes.fromhex("a1 01 01 a1 08 00")),  # main map exceeds its declared size
        _build_memory(bytes.fromhex("a1 02 03 a1 08 00")),  # aux overlaps main
        _build_memory(bytes.fromhex("a0 a1 08 c0 00")),  # CBOR semantic tag
        with_second_record(b"\x52" + petg[1:]),  # conflicting material
        with_second_record(b"\x56\x00\x00"),  # unexpected chunk continuation
        b"\x01\x01\x01" + bytes(13),  # plausible Qidi block, no signature
    ]
    body = {"uid": "04AABBCC", "create": True}
    for payload in ["!invalid!", *(base64.b64encode(raw).decode("ascii") for raw in invalid)]:
        result = (await client.post(SCAN, json={**body, "payload_b64": payload})).json()
        assert "format" not in result
        assert "decoded" not in result
        assert result["matched_spool_id"] is None
        assert not result["created"]
    for entity in ("vendor", "filament", "spool"):
        assert (await client.get(f"/api/v1/{entity}")).json() == []

    linked = (await client.post(SCAN, json=scan_body("04AABBCC", create=True))).json()
    repeat = (await client.post(SCAN, json={**body, "payload_b64": "!invalid!"})).json()
    assert repeat["matched_spool_id"] == linked["spool"]["id"]
    assert not repeat["created"]


async def test_failed_link_rolls_back_new_catalogue_and_stock(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def refuse_link(*_args: object, **_kwargs: object) -> None:
        raise ItemCreateError("Simulated write failure")

    monkeypatch.setattr(tag_db, "_link", refuse_link)
    result = (await client.post(SCAN, json=scan_body("04AABBCC", create=True))).json()
    assert result["created"] is False
    assert result["matched_spool_id"] is None
    for entity in ("vendor", "filament", "spool"):
        assert (await client.get(f"/api/v1/{entity}")).json() == []


async def test_unknown_odd_uid_is_still_a_lookup(client: AsyncClient) -> None:
    result = await client.post(SCAN, json=scan_body("ABC", create=True))
    assert result.is_success
    assert result.json()["created"] is False
    assert (await client.get("/api/v1/vendor")).json() == []


async def test_simultaneous_readers_claim_a_uid_once(client: AsyncClient) -> None:
    body = scan_body("04AABBCC", create=True)
    a, b = await asyncio.gather(client.post(SCAN, json=body), client.post(SCAN, json=body))
    assert a.is_success
    assert b.is_success
    first, second = a.json(), b.json()
    assert first["matched_spool_id"] == second["matched_spool_id"]
    assert sorted([first["created"], second["created"]]) == [False, True]
    for entity in ("vendor", "filament", "spool"):
        assert len((await client.get(f"/api/v1/{entity}")).json()) == 1


async def test_reader_reuses_matching_color_entered_through_the_filament_api(client: AsyncClient) -> None:
    vendor = (await client.post("/api/v1/vendor", json={"name": "Prusament"})).json()
    product = {
        "vendor_id": vendor["id"],
        "name": "PLA Galaxy Black",
        "material": "PLA",
        "density": 1.24,
        "diameter": 1.75,
        "weight": 1000,
    }
    for color in ("FFFFFF", "3d3e3d"):
        res = await client.post("/api/v1/filament", json={**product, "color_hex": color})
        assert res.is_success
    match = res.json()
    assert match["color_hex"] == "3D3E3D"
    scan = (await client.post(SCAN, json=scan_body("04AABBCC", create=True))).json()
    assert scan["spool"]["filament"]["id"] == match["id"]
    assert len((await client.get("/api/v1/filament")).json()) == 2
