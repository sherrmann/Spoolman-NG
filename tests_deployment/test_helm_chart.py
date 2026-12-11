"""Helm chart e2e (#274/#277): install charts/spoolman-ng into a throwaway k3d cluster.

Installs the default and documented /spoolman releases (#304) in one k3d cluster
with the published image. Waits for readiness with a PVC and non-root security
context, then checks each release's API through a service port-forward.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path
from typing import TYPE_CHECKING

import pytest

from tests_deployment.helpers import http_get, run, wait_for

if TYPE_CHECKING:
    from collections.abc import Iterator

pytestmark = pytest.mark.usefixtures("docker")

CLUSTER = "spoolman-deploy-helm"
CHART = str(Path(__file__).parent.parent / "charts" / "spoolman-ng")
PORT = 18081


def _tools() -> dict[str, str] | None:
    tools = {name: shutil.which(name) for name in ("helm", "k3d", "kubectl")}
    return None if None in tools.values() else tools  # type: ignore[return-value]


@pytest.fixture(scope="module")
def cluster(tmp_path_factory: pytest.TempPathFactory) -> Iterator[dict[str, str]]:
    """Create a throwaway k3d cluster; yields the env (isolated KUBECONFIG) for kubectl/helm."""
    tools = _tools()
    if tools is None:
        pytest.skip("helm, k3d, and kubectl are required (see tests_deployment/README.md)")
    env = {**os.environ, "KUBECONFIG": str(tmp_path_factory.mktemp("kube") / "config")}
    run([tools["k3d"], "cluster", "delete", CLUSTER], check=False, timeout=120)
    # First run pulls the k3s node image (~250 MB).
    proc = subprocess.run(
        [tools["k3d"], "cluster", "create", CLUSTER, "--wait", "--timeout", "180s"],
        env=env,
        capture_output=True,
        text=True,
        timeout=600,
        check=False,
    )
    if proc.returncode != 0:
        pytest.fail(f"k3d cluster create failed:\n{proc.stdout[-1500:]}\n{proc.stderr[-1500:]}")
    try:
        yield env
    finally:
        if not os.environ.get("SPOOLMAN_DEPLOY_KEEP"):
            subprocess.run(
                [tools["k3d"], "cluster", "delete", CLUSTER], env=env, capture_output=True, timeout=180, check=False
            )


@pytest.mark.parametrize(
    ("release_name", "base_path"),
    [pytest.param("e2e", "", id="root"), pytest.param("e2e-subpath", "/spoolman", id="subpath")],
)
def test_chart_installs_and_serves(cluster: dict[str, str], release_name: str, base_path: str) -> None:
    tools = _tools()
    assert tools
    env = cluster
    name = f"{release_name}-spoolman-ng"
    health_path = f"{base_path}/api/v1/health"
    values = []
    if base_path:
        values = ["--set", f"env.SPOOLMAN_BASE_PATH={base_path}", "--set", f"probes.path={health_path}"]

    # SPOOLMAN_IMAGE (repo:tag) lets CI point the chart at a candidate image; default
    # is the published :latest, matching the other suites.
    image = os.environ.get("SPOOLMAN_IMAGE", "ghcr.io/sherrmann/spoolman-ng:latest")
    repo, _, tag = image.rpartition(":")
    # --wait exercises the readiness probe, the PVC bind, and the non-root context.
    proc = subprocess.run(
        [
            tools["helm"],
            "install",
            release_name,
            CHART,
            "--set",
            f"image.repository={repo}",
            "--set",
            f"image.tag={tag}",
            *values,
            "--wait",
            "--timeout",
            "6m",
        ],
        env=env,
        capture_output=True,
        text=True,
        timeout=420,
        check=False,
    )
    if proc.returncode != 0:
        events = subprocess.run(
            [tools["kubectl"], "get", "events", "--sort-by=.lastTimestamp"],
            env=env,
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
        pytest.fail(f"helm install failed:\n{proc.stderr[-1500:]}\nevents:\n{events.stdout[-1500:]}")

    deployed = subprocess.run(
        [tools["kubectl"], "get", "deployment", name, "-o", "json"],
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
        check=True,
    )
    deployment = json.loads(deployed.stdout)
    assert deployment["status"]["readyReplicas"] == 1
    container = next(c for c in deployment["spec"]["template"]["spec"]["containers"] if c["name"] == "spoolman")
    for probe in ("readinessProbe", "livenessProbe"):
        http_get_probe = container[probe]["httpGet"]
        assert http_get_probe["path"] == health_path, probe
        assert http_get_probe["port"] == "http", probe

    forward = subprocess.Popen(
        [tools["kubectl"], "port-forward", f"svc/{name}", f"{PORT}:80"],
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        url = f"http://127.0.0.1:{PORT}"
        wait_for(
            lambda: http_get(f"{url}{health_path}", timeout=3)[0] == 200,
            timeout=60,
            what=f"{name} to answer at {health_path} through the port-forward",
        )
        assert forward.poll() is None, f"kubectl port-forward exited for {name}"
        status, body = http_get(f"{url}{health_path}", timeout=5)
        assert status == 200
        assert json.loads(body)["status"] == "healthy"
        status, body = http_get(f"{url}{base_path}/api/v1/info", timeout=5)
        assert status == 200
        info = json.loads(body)
        assert info["version"], info
        if base_path:
            status, body = http_get(f"{url}/api/v1/health", timeout=5)
            assert status == 404, (status, body)
    finally:
        forward.terminate()
        forward.wait(timeout=10)
