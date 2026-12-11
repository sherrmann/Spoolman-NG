"""Check native update outcomes with a local release zip and a simulated systemd service."""

import json
import os
import subprocess
import sys
from pathlib import Path
from zipfile import ZipFile

import pytest

UPDATE_SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "update.sh"
pytestmark = pytest.mark.skipif(sys.platform != "linux", reason="the native installer targets Linux")


def _executable(path: Path, body: str) -> None:
    path.write_text(f"#!/bin/sh\nset -eu\n{body}\n")
    path.chmod(0o755)


@pytest.mark.parametrize(
    ("outcome", "returncode", "installed"),
    [("success", 0, "v2"), ("sync-failure", 23, "v1"), ("restart-failure", 42, "v1"), ("service-stop", 143, "v2")],
)
def test_update_publishes_version_before_restart(tmp_path: Path, outcome: str, returncode: int, installed: str) -> None:
    marker = tmp_path / "release_info.json"
    marker.write_text(json.dumps({"version": "v1"}))
    (tmp_path / "pyproject.toml").touch()
    with ZipFile(tmp_path / "release.zip", "w") as release:
        release.writestr("release_info.json", json.dumps({"version": "v2"}))
        release.writestr("scripts/start.sh", "#!/bin/sh\n")

    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    _executable(bin_dir / "curl", 'cp release.zip "$4"')
    _executable(bin_dir / "uv", '[ "$1" != sync ] || [ "$OUTCOME" != sync-failure ] || exit 23')
    _executable(bin_dir / "sudo", 'exec "$@"')
    _executable(
        bin_dir / "systemctl",
        """
case "$1" in
    list-unit-files) echo 'Spoolman.service enabled' ;;
    try-restart)
        cp release_info.json seen-at-restart.json
        case "$OUTCOME" in
            restart-failure) exit 42 ;;
            service-stop) kill -TERM "$PPID" ;;
        esac
        ;;
esac
""",
    )
    env = {**os.environ, "PATH": f"{bin_dir}:{os.environ['PATH']}", "OUTCOME": outcome, "TMPDIR": str(tmp_path)}
    command = ["/bin/bash", str(UPDATE_SCRIPT), "--tag", "v2"]
    result = subprocess.run(command, cwd=tmp_path, env=env, capture_output=True, text=True, check=False, timeout=15)
    assert result.returncode == returncode, result.stdout + result.stderr
    assert json.loads(marker.read_text())["version"] == installed
    seen = tmp_path / "seen-at-restart.json"
    if outcome == "sync-failure":
        assert not seen.exists()
    else:
        assert json.loads(seen.read_text())["version"] == "v2"
    assert not list(tmp_path.glob(".release_info.*"))
    assert not list(tmp_path.glob("tmp.*.zip"))

    if installed == "v1":
        subprocess.run(command, cwd=tmp_path, env={**env, "OUTCOME": "success"}, check=True, timeout=15)
        assert json.loads(marker.read_text())["version"] == "v2"
