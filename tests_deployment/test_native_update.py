"""Native update-path e2e (#271): scripts/update.sh upgrades a real older install.

Installs the *previous* published release in a clean Debian container (exactly what a
user on an older version has), then runs the working-tree scripts/update.sh and
asserts: the version moved to the latest release, `.env` survived, the new zip's
requirements.txt arrived, pip exists in the venv afterwards (the Moonraker enabler,
even when the old installer never seeded it), and the server still starts.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import TYPE_CHECKING

import pytest

from tests_deployment.conftest import previous_release
from tests_deployment.helpers import Container, wait_for

if TYPE_CHECKING:
    from collections.abc import Iterator

    from tests_deployment.conftest import Release

pytestmark = pytest.mark.usefixtures("docker")

UPDATE_SH = Path(__file__).parent.parent / "scripts" / "update.sh"


@pytest.fixture(scope="module")
def old_install(cache_dir: Path, release: Release) -> Iterator[tuple[Container, str]]:
    """Provide a Debian container running an install of the previous release."""
    prev_tag, prev_zip = previous_release(cache_dir, release.tag)
    box = Container(image="debian:trixie").start()
    try:
        # Use trixie's Python to recreate a working previous release. Older locks predate
        # Python 3.15 wheels; the fresh-install suite covers uv's automatic download.
        box.exec(
            "apt-get update && apt-get install -y --no-install-recommends ca-certificates curl unzip procps python3",
            timeout=600,
        )
        box.copy_in(prev_zip, "/root/spoolman.zip")
        box.exec("unzip -q /root/spoolman.zip -d /root/Spoolman", timeout=120)
        install = box.exec(
            "UV_PYTHON_PREFERENCE=only-system bash scripts/install.sh -systemd=no",
            workdir="/root/Spoolman",
            timeout=900,
            check=False,
            input_text="y\n",
        )
        if install.returncode != 0:
            pytest.fail(f"install of {prev_tag} failed:\n{(install.stdout + install.stderr)[-2000:]}")
        yield box, prev_tag
    finally:
        box.remove()


def test_update_sh_upgrades_to_the_latest_release(old_install: tuple[Container, str], release: Release) -> None:
    box, prev_tag = old_install
    if release.local:
        pytest.skip("update.sh downloads published releases; not applicable to a local zip")

    # Real data created under the OLD release — the update must migrate, not lose it.
    box.exec(
        "nohup bash scripts/start.sh > /root/old-start.log 2>&1 & disown",
        workdir="/root/Spoolman",
        detach=True,
    )

    def _old_healthy() -> bool:
        probe = box.exec("curl -sf http://localhost:7912/api/v1/health", check=False, timeout=15)
        return probe.returncode == 0

    wait_for(_old_healthy, timeout=180, what=f"the {prev_tag} install to serve on :7912")
    box.exec(
        "curl -sf -X POST -H 'Content-Type: application/json' "
        '-d \'{"name":"upgrade PLA","material":"PLA","density":1.24,"diameter":1.75,"weight":1000}\' '
        "http://localhost:7912/api/v1/filament",
        timeout=30,
    )
    spool_body = box.exec(
        "curl -sf -X POST -H 'Content-Type: application/json' -d '{\"filament_id\":1}' "
        "http://localhost:7912/api/v1/spool",
        timeout=30,
    ).stdout
    assert json.loads(spool_body)["id"] == 1, spool_body
    box.exec("pkill -f 'uvicorn spoolman.main' || true", check=False)

    # A user customization that the update must not touch.
    box.exec("echo '# e2e-preserve-marker' >> /root/Spoolman/.env")
    # Keep the script under test outside the install so the zip cannot replace it
    # between a failed attempt and its retry.
    box.copy_in(UPDATE_SH, "/root/update.sh")
    failed = box.exec(
        "UV_PROJECT_ENVIRONMENT=/dev/null/venv bash /root/update.sh",
        workdir="/root/Spoolman",
        timeout=900,
        check=False,
    )
    assert failed.returncode != 0, "update.sh reported success after dependency sync failed"
    info = json.loads(box.exec("cat /root/Spoolman/release_info.json").stdout)
    assert info["version"] == prev_tag, "a partial update must remain eligible for retry"

    update = box.exec("bash /root/update.sh", workdir="/root/Spoolman", timeout=900, check=False)
    assert update.returncode == 0, f"update.sh failed:\n{(update.stdout + update.stderr)[-2500:]}"

    info = json.loads(box.exec("cat /root/Spoolman/release_info.json").stdout)
    assert info["version"] == release.tag, f"still on {info['version']} (was {prev_tag})"
    assert box.exec("test -f /root/Spoolman/requirements.txt", check=False).returncode == 0
    assert box.exec("grep -q e2e-preserve-marker /root/Spoolman/.env", check=False).returncode == 0, (
        ".env was not preserved across the update"
    )
    # Even when the old installer never seeded pip, the update must leave one (#263).
    assert box.exec("/root/Spoolman/.venv/bin/pip --version", check=False).returncode == 0

    # Idempotence: a second run is a no-op.
    again = box.exec("bash scripts/update.sh", workdir="/root/Spoolman", timeout=300, check=False)
    assert again.returncode == 0
    assert "Already up to date" in again.stdout

    box.exec(
        "nohup bash scripts/start.sh > /root/start.log 2>&1 & disown",
        workdir="/root/Spoolman",
        detach=True,
    )

    def _healthy() -> bool:
        probe = box.exec("curl -sf http://localhost:7912/api/v1/health", check=False, timeout=15)
        return probe.returncode == 0 and "healthy" in probe.stdout

    try:
        wait_for(_healthy, timeout=180, what="the updated install to serve on :7912")
    except TimeoutError:
        log = box.exec("tail -c 2000 /root/start.log", check=False).stdout
        pytest.fail(f"updated server did not become healthy; start.log tail:\n{log}")

    # The database created under the old release survived the upgrade + migrations.
    spool = json.loads(box.exec("curl -sf http://localhost:7912/api/v1/spool/1", timeout=30).stdout)
    assert spool["filament"]["name"] == "upgrade PLA", spool
