"""Resolve regional reorder links through the catalog sync, settings API and filament API."""

import json
from pathlib import Path

import hishel
import pytest
import respx
from httpx import AsyncClient, ConnectError, Response

from spoolman import externaldb, filecache
from spoolman.exceptions import ItemNotFoundError

CATALOG = "https://catalog.example.test/library/"
EAN = "0012345678905"
FILAMENT = "/api/v1/filament"
ENABLED = "/api/v1/setting/purchase_links_enabled"
REGIONS = "/api/v1/setting/purchase_regions"
SHOP = {"store": "Example", "ships_to": ["CH", "DE"], "url": "https://shop.example.test/spool"}
SECOND_SHOP = {"store": "Other", "ships_to": ["US"], "url": "https://other.example.test/spool"}
CATALOG_FILAMENT = {
    "id": "spool",
    "manufacturer": "Test",
    "name": "Black",
    "material": "PLA",
    "weight": 1000,
    "density": 1.24,
    "diameter": 1.75,
    "eans": [EAN],
}


@pytest.fixture
def catalog(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("EXTERNAL_DB_URL", CATALOG)
    monkeypatch.setattr(filecache, "get_cache_dir", lambda: tmp_path)
    monkeypatch.setattr(externaldb, "cache_storage", hishel.AsyncSqliteStorage(database_path=tmp_path / "http.sqlite"))
    monkeypatch.setattr(externaldb, "purchase_catalog", externaldb.purchase_catalog)
    with respx.mock() as routes:
        routes.get(CATALOG + "filaments.json").respond(
            json=[
                CATALOG_FILAMENT,
                {**CATALOG_FILAMENT, "id": "no-gtin", "eans": None},
                {**CATALOG_FILAMENT, "id": "other-spool", "eans": ["00012345"]},
            ],
        )
        routes.get(CATALOG + "materials.json").respond(json=[])
        yield routes.get(CATALOG + "purchase_options.json")


async def _create(client: AsyncClient, **attributes: str) -> int:
    response = await client.post(FILAMENT, json={"density": 1.24, "diameter": 1.75, **attributes})
    assert response.status_code == 200, response.text
    return response.json()["id"]


async def _options(client: AsyncClient, filament_id: int) -> list[dict]:
    response = await client.get(f"{FILAMENT}/{filament_id}/purchase-options")
    assert response.status_code == 200, response.text
    return response.json()


async def test_missing_filament_uses_standard_not_found_error(client: AsyncClient):
    # The integration harness lets the exception through. The production v1 router maps it to 404.
    with pytest.raises(ItemNotFoundError, match="No filament with ID 7531"):
        await client.get(f"{FILAMENT}/7531/purchase-options")


async def test_disable_links_instance_wide_and_restore_region_filter(client: AsyncClient, catalog: respx.Route):
    catalog.respond(json=[{"ean": EAN, "options": [SHOP, SECOND_SHOP]}])
    await externaldb._sync()  # noqa: SLF001
    filament_id = await _create(client, article_number=EAN)
    assert (await client.get(ENABLED)).json()["value"] == "true"
    assert (await client.post(REGIONS, json=json.dumps(["CH"]))).status_code == 200
    assert (await client.post(ENABLED, json="false")).status_code == 200
    assert await _options(client, filament_id) == []
    with pytest.raises(ItemNotFoundError):
        await _options(client, 7531)
    assert (await client.post(ENABLED, json='"true"')).status_code == 400
    assert await _options(client, filament_id) == []
    assert (await client.post(ENABLED, json="true")).status_code == 200
    assert await _options(client, filament_id) == [SHOP]
    assert (await client.post(ENABLED, json="false")).status_code == 200
    assert (await client.post(ENABLED, json="null")).status_code == 200
    assert await _options(client, filament_id) == [SHOP]


async def test_resolve_sku_then_variant_and_filter_shipping_regions(client: AsyncClient, catalog: respx.Route):
    catalog.respond(
        json=[
            {
                "ean": EAN,
                "options": [
                    {**SHOP, "url": SHOP["url"] + "?ref=abc", "url_plain": SHOP["url"], "affiliate": True},
                    SECOND_SHOP,
                ],
            },
            {"ean": EAN, "options": [SHOP]},
            {"id": "other-spool", "options": [SECOND_SHOP]},
        ],
    )
    await externaldb._sync()  # noqa: SLF001
    explicit = await _create(client, article_number=EAN, external_id="other-spool")
    by_catalog_ean = await _create(client, external_id="spool")
    by_id = await _create(client, article_number="local-article-number", external_id="other-spool")
    unknown = await _create(client, article_number="12345678905")
    assert await _options(client, explicit) == [SHOP, SECOND_SHOP]
    assert await _options(client, by_catalog_ean) == [SHOP, SECOND_SHOP]
    assert await _options(client, by_id) == [SECOND_SHOP]
    assert await _options(client, unknown) == []

    assert (await client.post(REGIONS, json=json.dumps([" ch ", "EU"]))).status_code == 200
    assert await _options(client, explicit) == [SHOP]
    assert await _options(client, by_id) == []
    assert (await client.post(REGIONS, json=json.dumps([42]))).status_code == 400
    assert await _options(client, explicit) == [SHOP]
    assert (await client.post(REGIONS, json="null")).status_code == 200
    assert await _options(client, explicit) == [SHOP, SECOND_SHOP]


@pytest.mark.parametrize(
    "response",
    [
        Response(404),
        Response(503),
        ConnectError("catalog unavailable"),
        Response(200, content=b"incomplete"),
        Response(200, json=[{"options": [SHOP]}]),
        Response(200, json=[{"ean": EAN, "options": [{**SHOP, "affiliate": True}]}]),
        Response(200, json=[{"ean": EAN, "options": [{**SHOP, "url": "file:///example"}]}]),
    ],
    ids=[
        "older-catalog",
        "unavailable",
        "network-error",
        "invalid-json",
        "missing-identifier",
        "missing-plain-url",
        "invalid-url",
    ],
)
async def test_bad_optional_feed_clears_links_and_preserves_inventory_sync(
    client: AsyncClient,
    catalog: respx.Route,
    response: Response | ConnectError,
):
    first = Response(200, headers={"Cache-Control": "no-store"}, json=[{"ean": EAN, "options": [SHOP]}])
    catalog.mock(side_effect=[first, response])
    await externaldb._sync()  # noqa: SLF001
    filament_id = await _create(client, article_number=EAN)
    assert await _options(client, filament_id) == [SHOP]
    await externaldb._sync()  # noqa: SLF001
    assert catalog.call_count == 2
    assert await _options(client, filament_id) == []
    filaments = {f["id"]: f for f in json.loads(externaldb.get_filaments_file().read_bytes())}
    assert filaments["spool"]["eans"] == [EAN]
    assert "eans" not in filaments["no-gtin"]
    assert json.loads(externaldb.get_materials_file().read_bytes()) == []
