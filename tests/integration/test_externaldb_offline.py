"""New installations can access the material picker before the first sync."""

from pathlib import Path

import httpx
import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from spoolman import externaldb, filecache
from spoolman.api.v1.externaldb import router


async def test_cold_material_picker_recovers_without_restart(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setattr(filecache, "get_cache_dir", lambda: tmp_path)
    app = FastAPI()
    app.include_router(router, prefix="/api/v1")
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.get("/api/v1/external/material")
        assert response.status_code == 200
        assert response.json() == []
        assert response.headers["cache-control"] == "no-store"
        assert not externaldb.get_materials_file().exists()
        filecache.update_file("materials.json", b'[{"name":"PLA","density":1.24}]')
        ready = await client.get("/api/v1/external/material")
        assert ready.status_code == 200
        assert ready.json()[0]["name"] == "PLA"


@pytest.mark.parametrize("offline", [True, False])
async def test_failed_material_download_preserves_both_files(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture, *, offline: bool
) -> None:
    monkeypatch.setattr(filecache, "get_cache_dir", lambda: tmp_path)
    for filename in ("materials.json", "filaments.json"):
        filecache.update_file(filename, b"[ ]")

    async def download(url: str) -> bytes:
        if url.endswith("filaments.json"):
            return b"[]"
        if offline:
            raise httpx.ConnectError("private-url")
        return b"invalid-private-body"

    monkeypatch.setattr(externaldb, "_download_file", download)
    await externaldb._sync()  # noqa: SLF001
    assert "Keeping existing cache" in caplog.text
    assert "private-" not in caplog.text
    assert externaldb.get_materials_file().read_bytes() == b"[ ]"
    assert externaldb.get_filaments_file().read_bytes() == b"[ ]"
