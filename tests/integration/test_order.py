"""Integration tests for the Order / OrderLine entities (#298 Phase 1).

An order groups the lines of one bulk reorder. State (open/arrived) is derived from the lines, not
stored. A PATCH that includes `lines` fully replaces the line set; omitting it leaves lines alone.
Deleting an order cascades its lines; deleting a shop referenced by an order, or a filament
referenced by an order line, is restricted.
"""

import asyncio

import pytest
from httpx import AsyncClient

from spoolman.exceptions import ItemNotFoundError
from tests.integration.conftest import QueryCounter

ORDER = "/api/v1/order"
SHOP = "/api/v1/shop"
FIL = "/api/v1/filament"


async def _filament(client: AsyncClient, name: str = "PLA") -> int:
    resp = await client.post(FIL, json={"density": 1.24, "diameter": 1.75, "name": name})
    assert resp.status_code == 200, resp.text
    return resp.json()["id"]


async def test_order_crud_round_trip(client: AsyncClient):
    shop_id = (await client.post(SHOP, json={"name": "3DJake"})).json()["id"]
    fid = await _filament(client)

    created = (
        await client.post(
            ORDER,
            json={
                "shop_id": shop_id,
                "order_number": "4711",
                "lines": [{"filament_id": fid, "quantity": 2, "price_per_unit": 19.9}],
            },
        )
    ).json()
    assert created["shop"]["name"] == "3DJake"
    assert created["order_number"] == "4711"
    assert created["state"] == "open"
    assert len(created["lines"]) == 1
    assert created["lines"][0]["quantity"] == 2
    assert created["lines"][0]["price_per_unit"] == 19.9
    assert created["lines"][0].get("arrived_at") is None
    assert created["ordered_at"]  # defaulted to now
    order_id = created["id"]

    got = await client.get(f"{ORDER}/{order_id}")
    assert got.status_code == 200
    assert got.json()["state"] == "open"

    listed = await client.get(ORDER)
    assert listed.headers["x-total-count"] == "1"
    assert [o["id"] for o in listed.json()] == [order_id]


async def test_order_detail_does_not_load_filament_inventory(client: AsyncClient, query_counter: QueryCounter):
    shop = (await client.post(SHOP, json={"name": "Direct"})).raise_for_status().json()
    fid = await _filament(client)
    for _ in range(2):
        (await client.post("/api/v1/spool", json={"filament_id": fid})).raise_for_status()
    lines = [
        {"filament_id": fid, "quantity": 2, "price_per_unit": 0},
        {"filament_id": fid, "quantity": 1, "arrived_at": "2026-07-01T12:00:00Z"},
    ]
    created = (await client.post(ORDER, json={"shop_id": shop["id"], "lines": lines})).raise_for_status().json()

    query_counter.reset()
    response = await client.get(f"{ORDER}/{created['id']}")
    assert response.raise_for_status().json() == created
    assert query_counter.count == 1
    sql = query_counter.statements[0].lower()
    assert "join spool " not in sql
    assert "join filament " not in sql

    # The in-process fixture lets the production 404 exception propagate.
    with pytest.raises(ItemNotFoundError, match="No order with ID"):
        await client.get(f"{ORDER}/{created['id'] + 1}")


async def test_order_zero_lines_is_arrived_equivalent(client: AsyncClient):
    created = (await client.post(ORDER, json={"comment": "note only"})).json()
    assert created["lines"] == []
    assert created["state"] == "arrived"
    assert (await client.get(f"{ORDER}/{created['id']}")).json() == created


async def test_patch_lines_full_replace(client: AsyncClient):
    fid_a = await _filament(client, "A")
    fid_b = await _filament(client, "B")
    order = (await client.post(ORDER, json={"lines": [{"filament_id": fid_a, "quantity": 1}]})).json()

    patched = await client.patch(
        f"{ORDER}/{order['id']}",
        json={"lines": [{"filament_id": fid_b, "quantity": 3}]},
    )
    assert patched.status_code == 200
    lines = patched.json()["lines"]
    assert len(lines) == 1
    assert lines[0]["filament_id"] == fid_b
    assert lines[0]["quantity"] == 3


async def test_patch_without_lines_leaves_them_untouched(client: AsyncClient):
    fid = await _filament(client)
    order = (await client.post(ORDER, json={"lines": [{"filament_id": fid, "quantity": 2}]})).json()
    patched = await client.patch(f"{ORDER}/{order['id']}", json={"comment": "updated"})
    assert patched.status_code == 200
    assert patched.json()["comment"] == "updated"
    assert len(patched.json()["lines"]) == 1


@pytest.mark.parametrize("received", [1, 3])
async def test_stale_line_edit_preserves_receipt(client: AsyncClient, received: int):
    fid = await _filament(client)
    original = {"filament_id": fid, "quantity": 3, "price_per_unit": 20}
    order = (await client.post(ORDER, json={"lines": [original], "comment": "before"})).json()
    url = f"{ORDER}/{order['id']}"
    line_id = order["lines"][0]["id"]
    receipt = await client.post(
        f"{url}/arrive", json={"lines": [{"line_id": line_id, "quantity": received}], "create_spools": True}
    )
    assert receipt.status_code == 200, receipt.text
    current = (await client.get(url)).json()

    edit = {
        "comment": "stale",
        "lines": [{**original, "price_per_unit": 25}],
        "expected_lines": [{"line_id": line_id, "quantity": 3, "arrived": False}],
    }
    rejected = await client.patch(url, json=edit)
    assert rejected.status_code == 409, rejected.text
    assert (await client.get(url)).json() == current
    assert (await client.get("/api/v1/spool")).headers["x-total-count"] == str(received)


async def test_guarded_line_edit_requires_a_complete_unique_snapshot(client: AsyncClient):
    fid = await _filament(client)
    line = {"filament_id": fid, "quantity": 2}
    order = (await client.post(ORDER, json={"lines": [line, line]})).json()
    url = f"{ORDER}/{order['id']}"
    first, second = ({"line_id": str(row["id"]), "quantity": 2, "arrived": False} for row in order["lines"])
    edit = {"lines": [{**line, "quantity": 5}]}
    for snapshot, status in [
        ([], 409),
        ([first], 409),
        ([first, second, second], 400),
        ([first, {**second, "line_id": str(2**63 - 1)}], 409),
        ([first, {**second, "quantity": 3}], 409),
        ([first, {**second, "arrived": True}], 409),
        ([first, {**second, "quantity": 0}], 422),
    ]:
        response = await client.patch(url, json={**edit, "expected_lines": snapshot})
        assert response.status_code == status, response.text
    assert (await client.get(url)).json() == order
    response = await client.patch(url, json={**edit, "expected_lines": [second, first]})
    assert response.status_code == 200, response.text
    assert [row["quantity"] for row in response.json()["lines"]] == [5]


async def test_concurrent_guarded_receipt_and_line_edit_have_one_winner(client: AsyncClient):
    fid = await _filament(client)
    line = {"filament_id": fid, "quantity": 3}
    order = (await client.post(ORDER, json={"lines": [line]})).json()
    url = f"{ORDER}/{order['id']}"
    line_id = order["lines"][0]["id"]
    receipt = {"lines": [{"line_id": line_id, "quantity": 1, "expected_quantity": 3}], "create_spools": True}
    edit = {
        "lines": [{**line, "quantity": 4}],
        "expected_lines": [{"line_id": line_id, "quantity": 3, "arrived": False}],
    }
    received, edited = await asyncio.gather(client.post(f"{url}/arrive", json=receipt), client.patch(url, json=edit))
    assert sorted([received.status_code, edited.status_code]) == [200, 409]
    rows = (await client.get(url)).json()["lines"]
    stock = (await client.get("/api/v1/spool")).headers["x-total-count"]
    if received.status_code == 200:
        assert stock == "1"
        assert sorted((row["quantity"], bool(row.get("arrived_at"))) for row in rows) == [(1, True), (2, False)]
    else:
        assert stock == "0"
        assert rows == edited.json()["lines"]
        assert [row["quantity"] for row in rows] == [4]


async def test_delete_order_cascades_lines(client: AsyncClient):
    fid = await _filament(client)
    order = (await client.post(ORDER, json={"lines": [{"filament_id": fid, "quantity": 2}]})).json()
    assert (await client.delete(f"{ORDER}/{order['id']}")).status_code == 200
    assert (await client.get(ORDER)).headers["x-total-count"] == "0"
    # The filament is now deletable — no order line references it anymore.
    assert (await client.delete(f"{FIL}/{fid}")).status_code == 200


async def test_delete_shop_restricted_while_order_references_it(client: AsyncClient):
    shop_id = (await client.post(SHOP, json={"name": "Locked"})).json()["id"]
    await client.post(ORDER, json={"shop_id": shop_id})
    blocked = await client.delete(f"{SHOP}/{shop_id}")
    assert blocked.status_code == 409, blocked.text


async def test_delete_filament_restricted_while_order_line_references_it(client: AsyncClient):
    fid = await _filament(client)
    await client.post(ORDER, json={"lines": [{"filament_id": fid, "quantity": 1}]})
    blocked = await client.delete(f"{FIL}/{fid}")
    # 409, unified with shop delete's referenced-cannot-delete status (#320).
    assert blocked.status_code == 409, blocked.text
    assert "order line" in blocked.json()["message"]
