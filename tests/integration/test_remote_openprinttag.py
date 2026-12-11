"""Remote-reader scans of the public MIT-licensed Prusa sample in the OpenPrintTag specification."""

import asyncio
import base64
from pathlib import Path

import pytest
from httpx import AsyncClient

from spoolman.database import tag as tag_db
from spoolman.exceptions import ItemCreateError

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


async def test_remote_reader_previews_creates_and_reuses_product(client: AsyncClient) -> None:
    body = scan_body("04AABBCC")
    preview = await client.post(SCAN, json=body)
    assert preview.status_code == 200
    info = preview.json()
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
