"""Physical spool variants may override the article number and spool type of their filament."""

import pytest
from httpx import AsyncClient


async def test_packaging_variants_remain_independent(client: AsyncClient):
    filament = (
        await client.post(
            "/api/v1/filament",
            json={"density": 1.24, "diameter": 1.75, "article_number": "001000", "spool_type": "plastic"},
        )
    ).json()
    default = (await client.post("/api/v1/spool", json={"filament_id": filament["id"]})).json()
    assert "article_number" not in default
    assert "spool_type" not in default
    override = (
        await client.post(
            "/api/v1/spool", json={"filament_id": filament["id"], "article_number": "000250", "spool_type": "cardboard"}
        )
    ).json()
    url = f"/api/v1/spool/{override['id']}"
    saved = (await client.get(url)).json()
    assert (saved["article_number"], saved["spool_type"]) == ("000250", "cardboard")
    assert (saved["filament"]["article_number"], saved["filament"]["spool_type"]) == ("001000", "plastic")
    for code, expected in [("001000", default["id"]), ("000250", override["id"])]:
        for params in [{"article_number": code}, {"search": f'"{code}"'}]:
            rows = (await client.get("/api/v1/spool", params=params)).json()
            assert [row["id"] for row in rows] == [expected]
    assert (await client.get("/api/v1/spool", params={"article_number": "250"})).json() == []
    exported = (await client.get("/api/v1/export/spools", params={"fmt": "json"})).json()
    row = next(item for item in exported if item["id"] == override["id"])
    assert (row["article_number"], row["filament.article_number"]) == ("000250", "001000")
    assert (row["spool_type"], row["filament.spool_type"]) == ("cardboard", "plastic")

    patched = (await client.patch(url, json={"spool_type": "metal"})).json()
    assert (patched["spool_type"], patched["article_number"]) == ("metal", "000250")
    cleared = (await client.patch(url, json={"spool_type": None, "article_number": None})).json()
    assert "spool_type" not in cleared
    assert "article_number" not in cleared
    rows = (await client.get("/api/v1/spool", params={"article_number": "001000"})).json()
    assert {row["id"] for row in rows} == {default["id"], override["id"]}
    await client.patch(url, json={"article_number": "000250"})
    blank = (await client.patch(url, json={"article_number": "  "})).json()
    assert "article_number" not in blank
    await client.patch(f"/api/v1/filament/{filament['id']}", json={"article_number": "NEW"})
    rows = (await client.get("/api/v1/spool", params={"article_number": "NEW"})).json()
    assert {row["id"] for row in rows} == {default["id"], override["id"]}


@pytest.mark.parametrize("field", [{"spool_type": "steel"}, {"article_number": "a" * 65}])
async def test_invalid_spool_variant_rejected(client: AsyncClient, field: dict[str, str]):
    response = await client.post("/api/v1/spool", json={"filament_id": 1, **field})
    assert response.status_code == 422


async def test_scanner_copies_only_unambiguous_packaging_including_archived(client: AsyncClient):
    async def scan(code: str) -> dict | None:
        response = await client.get("/api/v1/spool/packaging", params={"article_number": code})
        assert response.status_code == 200, response.text
        return response.json()

    async def filament(code: str) -> int:
        return (
            await client.post("/api/v1/filament", json={"density": 1, "diameter": 1.75, "article_number": code})
        ).json()["id"]

    fid = await filament("001001")
    assert await scan("00100") is None
    assert await scan("001001") == {"filament_id": fid}
    variant = {"filament_id": fid, "article_number": "001002", "spool_type": "cardboard"}
    await client.post("/api/v1/spool", json={**variant, "archived": True, "location": "old shelf", "used_weight": 99})
    assert await scan("001002") == variant
    await client.post("/api/v1/spool", json={**variant, "spool_type": "metal"})
    assert await scan("001002") == {"filament_id": fid, "article_number": "001002"}
    await filament("001002")
    assert await scan("001002") == {"article_number": "001002"}


@pytest.mark.parametrize("fmt", ["json", "csv"])
async def test_export_import_keeps_inherited_and_overridden_packaging(client: AsyncClient, fmt: str):
    fid = (
        await client.post(
            "/api/v1/filament",
            json={"density": 1, "diameter": 1.75, "article_number": "default", "spool_type": "plastic"},
        )
    ).json()["id"]
    for properties in [{}, {"article_number": "000250", "spool_type": "cardboard"}]:
        response = await client.post("/api/v1/spool", json={"filament_id": fid, **properties})
        assert response.status_code == 200, response.text
    exported = await client.get("/api/v1/export/spools", params={"fmt": fmt})
    result = await client.post("/api/v1/import/spool", params={"fmt": fmt, "mode": "create"}, content=exported.content)
    assert result.json()["errors"] == []
    assert result.json()["created"] == 2
    rows = (await client.get("/api/v1/spool")).json()
    assert sum("article_number" not in row and "spool_type" not in row for row in rows) == 2
    assert sum(row.get("article_number") == "000250" and row.get("spool_type") == "cardboard" for row in rows) == 2
