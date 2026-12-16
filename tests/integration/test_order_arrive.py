"""Integration tests for POST /order/{id}/arrive (#298 Phase 1).

Arrival marks lines arrived (arrived_at = now); a quantity lower than a line's count SPLITS it into an
arrived part and a still-open remainder. With create_spools=true, one spool per arriving unit is
created, carrying the line's price_per_unit (and an optional location by id). Lines omitted = every
still-outstanding line.
"""

import asyncio

import pytest
from httpx import AsyncClient

from spoolman.database import models, spool
from spoolman.database import order as order_db
from spoolman.database.database import get_session_maker
from tests.integration.conftest import QueryCounter

ORDER = "/api/v1/order"
FIL = "/api/v1/filament"
SPOOL = "/api/v1/spool"
LOC = "/api/v1/locations"


async def _filament(client: AsyncClient, name: str) -> int:
    resp = await client.post(FIL, json={"density": 1.24, "diameter": 1.75, "name": name, "weight": 1000})
    assert resp.status_code == 200, resp.text
    return resp.json()["id"]


async def test_arrive_whole_order_creates_spools_with_price(client: AsyncClient):
    # The spec scenario: an order of 4 white + 1 black, all delivered at once.
    white = await _filament(client, "White")
    black = await _filament(client, "Black")
    order = (
        await client.post(
            ORDER,
            json={
                "lines": [
                    {"filament_id": white, "quantity": 4, "price_per_unit": 20.0},
                    {"filament_id": black, "quantity": 1, "price_per_unit": 25.0},
                ]
            },
        )
    ).json()

    resp = await client.post(f"{ORDER}/{order['id']}/arrive", json={"create_spools": True})
    assert resp.status_code == 200, resp.text
    spools = resp.json()["spools"]
    assert len(spools) == 5  # 4 + 1
    prices = sorted(s["price"] for s in spools)
    assert prices == [20.0, 20.0, 20.0, 20.0, 25.0]

    # The order derives to 'arrived'; every line has arrived_at.
    got = (await client.get(f"{ORDER}/{order['id']}")).json()
    assert got["state"] == "arrived"
    assert all(line["arrived_at"] is not None for line in got["lines"])
    # And the spools really exist.
    assert (await client.get(SPOOL)).headers["x-total-count"] == "5"


async def test_partial_arrival_splits_line(client: AsyncClient):
    white = await _filament(client, "White")
    order = (
        await client.post(ORDER, json={"lines": [{"filament_id": white, "quantity": 4, "price_per_unit": 20.0}]})
    ).json()
    line_id = order["lines"][0]["id"]

    resp = await client.post(
        f"{ORDER}/{order['id']}/arrive",
        json={"lines": [{"line_id": line_id, "quantity": 2}], "create_spools": True},
    )
    assert resp.status_code == 200, resp.text
    assert len(resp.json()["spools"]) == 2

    got = (await client.get(f"{ORDER}/{order['id']}")).json()
    assert got["state"] == "open"  # 2 still outstanding
    quantities = sorted((line["quantity"], line.get("arrived_at") is not None) for line in got["lines"])
    # One arrived line of 2, one open line of 2.
    assert quantities == [(2, False), (2, True)]


async def test_arrival_reloads_an_order_seen_before_the_lock(client: AsyncClient):
    """The assistant reads the order in the same session before receiving all remaining lines."""
    fid = await _filament(client, "White")
    order = (await client.post(ORDER, json={"lines": [{"filament_id": fid, "quantity": 3}]})).json()
    async with get_session_maker()() as db:
        previous = await order_db.get_by_id(db, order["id"])
        body = {"lines": [{"line_id": previous.lines[0].id, "quantity": 1}], "create_spools": True}
        response = await client.post(f"{ORDER}/{order['id']}/arrive", json=body)
        assert response.status_code == 200, response.text
        remaining = await order_db.arrive(db=db, order_id=previous.id, create_spools=True)
        assert len(remaining) == 2
    assert (await client.get(SPOOL)).headers["x-total-count"] == "3"


async def test_concurrent_partial_receipts_apply_once(client: AsyncClient):
    white = await _filament(client, "White")
    order = (await client.post(ORDER, json={"lines": [{"filament_id": white, "quantity": 3}]})).json()
    url = f"{ORDER}/{order['id']}/arrive"
    line_id = order["lines"][0]["id"]
    body = {"lines": [{"line_id": line_id, "quantity": 1, "expected_quantity": 3}], "create_spools": True}

    responses = await asyncio.gather(client.post(url, json=body), client.post(url, json=body))
    assert sorted(resp.status_code for resp in responses) == [200, 409]
    # An identical retry after a lost response must not receive another unit either.
    assert (await client.post(url, json=body)).status_code == 409
    got = (await client.get(f"{ORDER}/{order['id']}")).json()
    assert sorted((line["quantity"], bool(line.get("arrived_at"))) for line in got["lines"]) == [(1, True), (2, False)]
    assert (await client.get(SPOOL)).headers["x-total-count"] == "1"

    # The next delivery can receive the remaining units against the refreshed quantity.
    remainder = {"lines": [{"line_id": line_id, "expected_quantity": 2}], "create_spools": True}
    assert (await client.post(url, json=remainder)).status_code == 200
    assert (await client.post(url, json=remainder)).status_code == 409
    assert (await client.get(SPOOL)).headers["x-total-count"] == "3"


async def test_stale_or_removed_line_rejects_whole_receipt(client: AsyncClient, query_counter: QueryCounter):
    white = await _filament(client, "White")
    black = await _filament(client, "Black")
    lines = [{"filament_id": white, "quantity": 2}, {"filament_id": black, "quantity": 2}]
    order = (await client.post(ORDER, json={"lines": lines})).json()
    url = f"{ORDER}/{order['id']}"
    first, second = sorted(line["id"] for line in order["lines"])
    body = {
        "lines": [{"line_id": first, "expected_quantity": 2}, {"line_id": second, "expected_quantity": 3}],
        "create_spools": True,
    }
    query_counter.reset()
    assert (await client.post(f"{url}/arrive", json=body)).status_code == 409
    # Lock the parent, then check both lines before any order read or stock write.
    assert len(query_counter.statements) == 3
    assert query_counter.statements[0].startswith("UPDATE purchase_order ")
    assert all(statement.startswith("UPDATE order_line ") for statement in query_counter.statements[1:])
    assert (await client.get(url)).json() == order
    assert (await client.get(SPOOL)).headers["x-total-count"] == "0"

    assert (await client.patch(url, json={"lines": []})).status_code == 200
    assert (await client.post(f"{url}/arrive", json=body)).status_code == 409
    assert (await client.get(SPOOL)).headers["x-total-count"] == "0"


async def test_invalid_receipt_is_not_a_stale_line_conflict(client: AsyncClient):
    white = await _filament(client, "White")
    order = (await client.post(ORDER, json={"lines": [{"filament_id": white, "quantity": 2}]})).json()
    url = f"{ORDER}/{order['id']}/arrive"
    line = {"line_id": order["lines"][0]["id"], "quantity": 1}
    for lines, status in [
        ([line, line], 400),
        ([{**line, "expected_quantity": 0}], 422),
        ([{**line, "expected_quantity": 2**63}], 422),
        ([{**line, "line_id": 2**63, "expected_quantity": 2}], 422),
        ([{**line, "expected_quantity": 2, "quantity": 3}], 400),
    ]:
        resp = await client.post(url, json={"lines": lines, "create_spools": True})
        assert resp.status_code == status, resp.text
    assert (await client.get(f"{ORDER}/{order['id']}")).json() == order
    assert (await client.get(SPOOL)).headers["x-total-count"] == "0"


async def test_arrive_without_create_spools_makes_no_spools(client: AsyncClient):
    white = await _filament(client, "White")
    order = (await client.post(ORDER, json={"lines": [{"filament_id": white, "quantity": 3}]})).json()
    resp = await client.post(f"{ORDER}/{order['id']}/arrive", json={"create_spools": False})
    assert resp.status_code == 200, resp.text
    assert resp.json()["spools"] == []
    assert (await client.get(SPOOL)).headers["x-total-count"] == "0"
    assert (await client.get(f"{ORDER}/{order['id']}")).json()["state"] == "arrived"


async def test_arrive_with_location_id_sets_spool_location(client: AsyncClient):
    white = await _filament(client, "White")
    loc = (await client.post(LOC, json={"name": "Dry Box 1"})).json()
    order = (await client.post(ORDER, json={"lines": [{"filament_id": white, "quantity": 1}]})).json()
    resp = await client.post(
        f"{ORDER}/{order['id']}/arrive",
        json={"create_spools": True, "location_id": loc["id"]},
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["spools"][0]["location"] == "Dry Box 1"


async def test_arrive_quantity_exceeding_line_is_rejected(client: AsyncClient):
    white = await _filament(client, "White")
    order = (
        await client.post(ORDER, json={"lines": [{"filament_id": white, "quantity": 4, "price_per_unit": 20.0}]})
    ).json()
    line_id = order["lines"][0]["id"]

    resp = await client.post(
        f"{ORDER}/{order['id']}/arrive",
        json={"lines": [{"line_id": line_id, "quantity": 5}], "create_spools": True},
    )
    assert resp.status_code == 400, resp.text

    got = (await client.get(f"{ORDER}/{order['id']}")).json()
    assert got["state"] == "open"
    line = next(line for line in got["lines"] if line["id"] == line_id)
    assert line["quantity"] == 4
    assert line.get("arrived_at") is None
    assert (await client.get(SPOOL)).headers["x-total-count"] == "0"


@pytest.mark.parametrize("failure", [RuntimeError, asyncio.CancelledError])
async def test_spool_creation_failure_rolls_back_line_arrival(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch, failure: type[BaseException]
):
    """A failure while creating spools must not strand lines as arrived (#322).

    Line arrival and spool creation are one transaction. If spool creation blows up part-way, the
    whole arrival rolls back: the order stays fully outstanding, no spools linger, and a retry
    arrives it cleanly. (Before the fix, the lines committed first and re-arrive would reject them.)
    """
    white = await _filament(client, "White")
    order = (
        await client.post(ORDER, json={"lines": [{"filament_id": white, "quantity": 3, "price_per_unit": 20.0}]})
    ).json()

    body: dict[str, object] = {"create_spools": True}
    if failure is asyncio.CancelledError:
        body["lines"] = [{"line_id": order["lines"][0]["id"], "expected_quantity": 3}]
    real_build = spool.build
    calls = {"n": 0}

    async def flaky_build(**kwargs: object) -> models.Spool:
        calls["n"] += 1
        if calls["n"] == 2:  # fail mid-loop, after the first spool has already been staged
            raise failure("boom: simulated mid-loop spool failure")
        return await real_build(**kwargs)

    monkeypatch.setattr(spool, "build", flaky_build)

    with pytest.raises(failure, match="boom"):
        await client.post(f"{ORDER}/{order['id']}/arrive", json=body)

    monkeypatch.undo()

    # Nothing was half-committed: the line is still fully outstanding and no spool survived.
    got = (await client.get(f"{ORDER}/{order['id']}")).json()
    assert got["state"] == "open"
    assert all(line.get("arrived_at") is None for line in got["lines"])
    assert (await client.get(SPOOL)).headers["x-total-count"] == "0"

    # The order arrives cleanly on retry — the earlier failure left no residue to block it.
    resp = await client.post(f"{ORDER}/{order['id']}/arrive", json=body)
    assert resp.status_code == 200, resp.text
    assert len(resp.json()["spools"]) == 3
    got = (await client.get(f"{ORDER}/{order['id']}")).json()
    assert got["state"] == "arrived"
    assert (await client.get(SPOOL)).headers["x-total-count"] == "3"


async def test_canonical_mixed_arrival_then_second_arrival(client: AsyncClient):
    # The spec's canonical scenario: 4 white + 1 black ordered.
    white = await _filament(client, "White")
    black = await _filament(client, "Black")
    order = (
        await client.post(
            ORDER,
            json={
                "lines": [
                    {"filament_id": white, "quantity": 4, "price_per_unit": 20.0},
                    {"filament_id": black, "quantity": 1, "price_per_unit": 25.0},
                ]
            },
        )
    ).json()
    white_line = next(line for line in order["lines"] if line["filament_id"] == white)
    black_line = next(line for line in order["lines"] if line["filament_id"] == black)

    # First arrival: 2 of the 4 white plus the whole black line.
    resp = await client.post(
        f"{ORDER}/{order['id']}/arrive",
        json={
            "lines": [{"line_id": white_line["id"], "quantity": 2}, {"line_id": black_line["id"]}],
            "create_spools": True,
        },
    )
    assert resp.status_code == 200, resp.text
    spools = resp.json()["spools"]
    assert len(spools) == 3  # 2 white + 1 black
    assert sorted(s["price"] for s in spools) == [20.0, 20.0, 25.0]

    got = (await client.get(f"{ORDER}/{order['id']}")).json()
    assert got["state"] == "open"  # 2 white units still outstanding
    quantities = sorted((line["quantity"], line.get("arrived_at") is not None) for line in got["lines"])
    assert quantities == [(1, True), (2, False), (2, True)]

    # Second arrival: lines omitted arrives every still-outstanding line (the remaining white 2).
    resp = await client.post(f"{ORDER}/{order['id']}/arrive", json={"create_spools": True})
    assert resp.status_code == 200, resp.text
    spools = resp.json()["spools"]
    assert len(spools) == 2
    assert all(s["price"] == 20.0 for s in spools)

    got = (await client.get(f"{ORDER}/{order['id']}")).json()
    assert got["state"] == "arrived"
    assert all(line["arrived_at"] is not None for line in got["lines"])
    assert (await client.get(SPOOL)).headers["x-total-count"] == "5"
