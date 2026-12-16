"""Export leaves out the to-many relationships it has no cell format for.

A filament's calibration sessions are a list of related rows. Written as-is they came out as
`[<spoolman.database.models.CalibrationSession object at 0x…>]`, in the filament export and in
every spool's `filament.` columns. Collections with a rule (extra fields, tags) are still written.
"""

import csv
import io

import pytest
from httpx import AsyncClient
from sqlalchemy import inspect

from spoolman.database import models
from spoolman.export import COLLAPSED_COLLECTIONS, _export_attributes, _uncollapsed_collections, banned_attrs


@pytest.mark.parametrize("fmt", ["csv", "json"])
async def test_calibration_sessions_are_not_written_as_object_reprs(client: AsyncClient, fmt: str):
    fil = (await client.post("/api/v1/filament", json={"density": 1.24, "diameter": 1.75, "name": "PLA"})).json()
    await client.post("/api/v1/spool", json={"filament_id": fil["id"]})
    resp = await client.post("/api/v1/calibration/session", json={"filament_id": fil["id"], "printer_name": "Mk4"})
    assert resp.status_code == 200, resp.text

    for entity in ("filaments", "spools"):
        body = (await client.get(f"/api/v1/export/{entity}", params={"fmt": fmt})).text

        assert "object at 0x" not in body, entity
        assert "calibration_sessions" not in body, entity
        # The row itself is still there.
        assert "PLA" in body, entity


def test_only_collections_with_a_rule_are_written():
    """A to-many relationship added later is left out until someone decides how it should look."""
    for model in (models.Spool, models.Filament, models.Vendor, models.Printer):
        collections = {r.key for r in inspect(model).relationships if r.uselist}
        skipped_collections = collections - COLLAPSED_COLLECTIONS
        assert _uncollapsed_collections(model) == skipped_collections
        # Keep the fields and their order identical to the previous per-row discovery.
        skipped = banned_attrs | skipped_collections
        legacy = tuple(name for name in dir(model()) if not name.startswith("_") and name not in skipped)
        assert _export_attributes(model) == legacy
    assert "calibration_sessions" in _uncollapsed_collections(models.Filament)


async def test_csv_export_leaves_a_blank_cell_for_a_missing_extra_field(client: AsyncClient) -> None:
    response = await client.post("/api/v1/field/spool/shelf", json={"name": "Shelf", "field_type": "text"})
    response.raise_for_status()
    filament = (
        (await client.post("/api/v1/filament", json={"name": "PLA", "density": 1.24, "diameter": 1.75}))
        .raise_for_status()
        .json()
    )
    spools = []
    for extra in ({"shelf": '"A, left"'}, {}):
        response = await client.post("/api/v1/spool", json={"filament_id": filament["id"], "extra": extra})
        spools.append(response.raise_for_status().json()["id"])

    response = await client.get("/api/v1/export/spools", params={"fmt": "csv"})
    reader = csv.DictReader(io.StringIO(response.raise_for_status().text))
    rows = {row["id"]: row for row in reader}
    assert reader.fieldnames == sorted(reader.fieldnames or [])
    assert rows[str(spools[0])]["extra.shelf"] == '"A, left"'
    assert rows[str(spools[1])]["extra.shelf"] == ""
    assert rows[str(spools[1])]["filament.name"] == "PLA"


@pytest.mark.parametrize("fmt", ["csv", "json"])
async def test_export_reuses_current_filament_values_only_within_one_request(client: AsyncClient, fmt: str) -> None:
    """Editing a shared filament must change both spool rows in the next download."""
    filament = (await client.post("/api/v1/filament", json={"name": "Blue", "density": 1.24, "diameter": 1.75})).json()
    for _ in range(2):
        response = await client.post("/api/v1/spool", json={"filament_id": filament["id"]})
        assert response.is_success, response.text

    async def exported_names() -> list[str]:
        response = await client.get("/api/v1/export/spools", params={"fmt": fmt})
        assert response.is_success, response.text
        rows = response.json() if fmt == "json" else list(csv.DictReader(io.StringIO(response.text)))
        return [row["filament.name"] for row in rows]

    assert await exported_names() == ["Blue", "Blue"]
    response = await client.patch(f"/api/v1/filament/{filament['id']}", json={"name": "Green"})
    assert response.is_success, response.text
    assert await exported_names() == ["Green", "Green"]
