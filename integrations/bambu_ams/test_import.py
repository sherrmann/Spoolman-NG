"""Exercise the installed CLI, a TLS MQTT broker and a migrated, authenticated Spoolman API."""

# ruff: noqa: S101, PLR2004 -- test assertions and synthetic inventory quantities

from __future__ import annotations

import asyncio
import json
import os
import secrets
import shutil
import sqlite3
import sys
from pathlib import Path
from typing import TYPE_CHECKING

import httpx
import pytest
import pytest_asyncio

from .__main__ import main
from .test_transport import ACCESS_CODE, SERIAL, printer_broker, publish_reports

if TYPE_CHECKING:
    from collections.abc import AsyncIterator

    from amqtt.broker import Broker

ROOT = Path(__file__).resolve().parents[2]
UUID = "00112233445566778899AABBCCDDEEFF"
FIELD = "bambu_ams_snapshot"


@pytest_asyncio.fixture
async def api(tmp_path: Path, unused_tcp_port: int) -> AsyncIterator[httpx.AsyncClient]:
    """Start the locked backend in its own environment, apart from the test broker's dependencies."""
    python = ROOT / ".venv" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    (tmp_path / "client/dist").mkdir(parents=True)  # API-only test, no SPA requests.
    (tmp_path / "client/dist/index.html").write_text("<!doctype html>", encoding="utf-8")
    shutil.copyfile(ROOT / "pyproject.toml", tmp_path / "pyproject.toml")
    token = secrets.token_hex()
    url = f"http://127.0.0.1:{unused_tcp_port}/spoolman/api/v1/"
    env = {
        **{k: v for k, v in os.environ.items() if not k.startswith("SPOOLMAN_")},
        "PATH": str(python.parent) + os.pathsep + os.environ["PATH"],
        "PYTHONPATH": str(ROOT),
        "SPOOLMAN_DIR_DATA": str(tmp_path / "data"),
        "SPOOLMAN_BASE_PATH": "/spoolman",
        "SPOOLMAN_API_TOKEN": token,
        "SPOOLMAN_UPDATE_CHECK": "FALSE",
        "EXTERNAL_DB_URL": "",
    }
    process = await asyncio.create_subprocess_exec(
        str(python),
        "-m",
        "uvicorn",
        "spoolman.main:app",
        "--host",
        "127.0.0.1",
        "--port",
        str(unused_tcp_port),
        cwd=tmp_path,
        env=env,
    )
    try:
        async with httpx.AsyncClient(base_url=url, headers={"Authorization": f"Bearer {token}"}, trust_env=False) as c:
            for _ in range(240):
                if process.returncode is not None:
                    pytest.fail(f"Spoolman exited during setup ({process.returncode})")
                try:
                    if (await c.get("health")).is_success:
                        break
                except httpx.ConnectError:
                    pass
                await asyncio.sleep(0.25)
            else:
                pytest.fail("Spoolman startup timed out")
            yield c
    finally:
        if process.returncode is None:
            process.terminate()
        await process.wait()


def _report(tag_slot: int, *, reverse: bool = False) -> bytes:
    trays = [{"id": str(i), "tray_type": "PETG", "remain": 83} for i in range(4)]
    trays[tag_slot]["tray_uuid"] = UUID
    ams = {
        "ams_exist_bits": "1",
        "tray_exist_bits": "3",
        "ams": [{"id": "0", "tray": trays[::-1] if reverse else trays}],
    }
    return json.dumps({"print": {"msg": 0, "command": "push_status", "ams": ams}}).encode()


async def _cli(broker: Broker, config: Path, token: str, payload: bytes, *args: str) -> dict:
    process = await asyncio.create_subprocess_exec(
        sys.executable,
        "-m",
        "integrations.bambu_ams",
        str(config),
        *args,
        cwd=ROOT,
        env={**os.environ, "SPOOLMAN_API_TOKEN": token, "BAMBU_ACCESS_CODE": ACCESS_CODE},
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        await publish_reports(broker, [b'{"print":{"command":"push_status","msg":1}}', payload])
        out, err = await asyncio.wait_for(process.communicate(), timeout=20)
        if process.returncode:
            raise RuntimeError(err.decode())
        return json.loads(out)
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()


async def test_preview_apply_and_restarted_import(api: httpx.AsyncClient, tmp_path: Path) -> None:
    """Preview, assign and reread after a spool move using a fresh importer process each time."""
    assert (await api.get("printer", headers={"Authorization": ""})).status_code == httpx.codes.UNAUTHORIZED
    (await api.post(f"field/printer/{FIELD}", json={"field_type": "text", "name": "AMS snapshot"})).raise_for_status()
    printer = (await api.post("printer", json={"name": "Fixture printer", "comment": "keep"})).raise_for_status().json()
    filament = (await api.post("filament", json={"density": 1.24, "diameter": 1.75, "weight": 1000})).raise_for_status()
    spool_ids = []
    for _ in range(2):
        spool = (await api.post("spool", json={"filament_id": filament.json()["id"]})).raise_for_status().json()
        spool_ids.append(spool["id"])
    tagged, manual = spool_ids
    token = api.headers["Authorization"].removeprefix("Bearer ")
    path = f"printer/{printer['id']}"
    async with printer_broker(tmp_path) as (broker, port, ca):
        config = tmp_path / "printer.json"
        config.write_text(
            json.dumps(
                {
                    "host": "127.0.0.1",
                    "port": port,
                    "serial": SERIAL,
                    "tls_name": SERIAL,
                    "ca_file": ca.name,
                    "spoolman_url": str(api.base_url).removesuffix("/api/v1/"),
                    "printer_id": printer["id"],
                    "spools_by_uuid": {UUID.lower(): tagged},
                }
            ),
            encoding="utf-8",
        )
        preview = await _cli(broker, config, token, _report(0))
        assert preview["trays"]["0/0"]["spool_id"] == tagged
        assert "spool_id" not in preview["trays"]["0/1"]
        assert FIELD not in (await api.get(path)).json()["extra"]
        first = await _cli(broker, config, token, _report(0), "--assign", f"0/1={manual}", "--apply")
        assert first["trays"]["0/1"]["spool_id"] == manual
        assert json.loads(json.loads((await api.get(path)).json()["extra"][FIELD])) == first
        moved = await _cli(broker, config, token, _report(1, reverse=True), "--apply")
        (await api.patch(f"spool/{manual}", json={"archived": True})).raise_for_status()
        with pytest.raises(RuntimeError, match="is archived"):
            await _cli(broker, config, token, _report(1), "--assign", f"0/0={manual}", "--apply")
    stored = (await api.get(path)).raise_for_status().json()
    assert stored["comment"] == "keep"
    assert json.loads(json.loads(stored["extra"][FIELD])) == moved
    assert moved["trays"]["0/1"]["spool_id"] == tagged
    assert "spool_id" not in moved["trays"]["0/0"]
    assert moved["trays"]["0/2"] == {"occupied": False}
    with sqlite3.connect(tmp_path / "data/spoolman.db") as db:
        saved = db.execute("SELECT value FROM printer_field WHERE printer_id=? AND key=?", (printer["id"], FIELD))
        assert json.loads(json.loads(saved.fetchone()[0])) == moved
    for spool_id in spool_ids:
        assert (await api.get(f"spool/{spool_id}")).json()["remaining_weight"] == 1000
        assert (await api.get(f"spool/{spool_id}/events")).json() == []


@pytest.mark.parametrize(
    ("extra", "message"),
    [
        ('"spools_by_uuid":{"abc":1,"abc":2}', "repeated key"),
        ('"spools_by_uuid":{"abc":2}', "32-digit"),
        ('"spoolman_url":"http://host:bad"', "Invalid Spoolman URL"),
    ],
)
def test_configuration_errors_before_connect(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture,
    extra: str,
    message: str,
) -> None:
    """A config error exits cleanly before prompting for credentials or connecting."""
    url = "" if extra.startswith('"spoolman_url"') else '"spoolman_url":"http://host",'
    config = tmp_path / "invalid.json"
    config.write_text('{"host":"fixture","serial":"TEST","printer_id":1,' + url + extra + "}", encoding="utf-8")
    monkeypatch.setattr(sys, "argv", ["bambu_ams", str(config)])
    assert main() == 1
    assert message in capsys.readouterr().err
