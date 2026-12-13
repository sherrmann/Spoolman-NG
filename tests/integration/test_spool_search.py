"""Integration tests for the spool `search` query param (issue #51).

Mirrors the filament search test: seed spools through the real POST endpoints, then drive
GET /spool?search=… and assert the returned rows. The search spans the spool's own comment,
lot number and location plus the linked filament's vendor/name/material/article number.
"""

import pytest
from httpx import AsyncClient

FIL = "/api/v1/filament"
VENDOR = "/api/v1/vendor"
SPOOL = "/api/v1/spool"


async def _search_ids(client: AsyncClient, query: str) -> set[int]:
    resp = await client.get(SPOOL, params={"search": query})
    assert resp.status_code == 200, resp.text
    return {s["id"] for s in resp.json()}


@pytest.fixture
async def seeded(client: AsyncClient) -> dict[str, int]:
    vendor = (await client.post(VENDOR, json={"name": "Prusa Research"})).json()
    pla = (
        await client.post(
            FIL,
            json={
                "density": 1.24,
                "diameter": 1.75,
                "name": "Galaxy Black",
                "material": "PLA",
                "vendor_id": vendor["id"],
            },
        )
    ).json()
    petg = (
        await client.post(FIL, json={"density": 1.27, "diameter": 1.75, "name": "Clear", "material": "PETG"})
    ).json()

    spool_a = (
        await client.post(SPOOL, json={"filament_id": pla["id"], "comment": "top shelf", "lot_nr": "LOT123"})
    ).json()
    spool_b = (await client.post(SPOOL, json={"filament_id": petg["id"], "location": "Drybox A"})).json()
    return {"a": spool_a["id"], "b": spool_b["id"]}


async def test_search_matches_linked_filament_fields(client: AsyncClient, seeded: dict[str, int]):
    assert await _search_ids(client, "galaxy") == {seeded["a"]}
    assert await _search_ids(client, "petg") == {seeded["b"]}
    assert await _search_ids(client, "prusa") == {seeded["a"]}


async def test_search_matches_spool_own_text(client: AsyncClient, seeded: dict[str, int]):
    assert await _search_ids(client, "top shelf") == {seeded["a"]}
    assert await _search_ids(client, "LOT123") == {seeded["a"]}
    assert await _search_ids(client, "drybox") == {seeded["b"]}


async def test_search_is_case_insensitive(client: AsyncClient, seeded: dict[str, int]):
    assert await _search_ids(client, "GALAXY") == {seeded["a"]}


async def test_comma_terms_are_ored(client: AsyncClient, seeded: dict[str, int]):
    assert await _search_ids(client, "galaxy,drybox") == {seeded["a"], seeded["b"]}


async def test_numeric_term_matches_spool_id(client: AsyncClient, seeded: dict[str, int]):
    assert await _search_ids(client, str(seeded["a"])) == {seeded["a"]}


async def test_empty_search_returns_everything(client: AsyncClient, seeded: dict[str, int]):
    assert await _search_ids(client, "") == {seeded["a"], seeded["b"]}


async def test_malformed_search_is_200_not_500(client: AsyncClient):
    resp = await client.get(SPOOL, params={"search": '"unterminated'})
    assert resp.status_code == 200, resp.text


async def test_wildcards_in_search_are_matched_literally(client: AsyncClient, seeded: dict[str, int]):  # noqa: ARG001
    """A search of "%" or "_" must not act as a SQL LIKE wildcard and match every row."""
    assert await _search_ids(client, "%") == set()
    assert await _search_ids(client, "_") == set()


@pytest.mark.parametrize("extra_terms", [0, 13, 14])
async def test_mixed_catalog_and_spool_matches_keep_page_totals(
    client: AsyncClient, seeded: dict[str, int], extra_terms: int
):
    filament = await client.post(FIL, json={"name": "Clear% Spool", "density": 1.27, "diameter": 1.75})
    assert filament.status_code == 200, filament.text
    spool = await client.post(SPOOL, json={"filament_id": filament.json()["id"]})
    assert spool.status_code == 200, spool.text

    # One spool matches both the exact vendor and its own comment. The other has no
    # vendor and matches a literal percent; the fixture's plain "Clear" does not.
    search = ",".join(['"Prusa Research"', "cLeAr%", '"top shelf"', *(f"omit{i}" for i in range(extra_terms))])
    expected = sorted([seeded["a"], spool.json()["id"]])
    for offset in range(len(expected) + 1):
        response = await client.get(SPOOL, params={"search": search, "sort": "id:asc", "limit": 1, "offset": offset})
        assert response.status_code == 200, response.text
        assert response.headers["x-total-count"] == "2"
        assert [row["id"] for row in response.json()] == expected[offset : offset + 1]


async def test_search_preserves_the_sqlite_alternative_limit(client: AsyncClient):
    # Each fuzzy term expands to eight alternatives before the catalogue and spool fields split.
    for term_count, status in [(112, 200), (113, 400)]:
        response = await client.get(SPOOL, params={"search": ",".join(f"term{i}" for i in range(term_count))})
        assert response.status_code == status, response.text
        if status == 400:
            assert "'search' filter asks for too many alternatives" in response.json()["message"]
