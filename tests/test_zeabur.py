"""A domain-bound template needs its own credential on the first boot (#335)."""

from pathlib import Path

import pytest
import yaml


@pytest.mark.parametrize("filename", ["template.yaml", "template-postgres.yaml"])
def test_zeabur_service_token(filename: str):
    path = Path(__file__).resolve().parents[1] / "integrations" / "zeabur" / filename
    services = yaml.safe_load(path.read_text(encoding="utf-8"))["spec"]["services"]
    [app] = [service for service in services if service.get("domainKey")]
    assert app["name"] == "spoolman-ng"
    env = app["spec"]["env"]
    # Zeabur generates PASSWORD per service. Sharing a database password or
    # exporting the machine token to the rest of the project is unnecessary.
    assert "PASSWORD" not in env
    token = env["SPOOLMAN_API_TOKEN"]
    assert token["default"] == "${PASSWORD}"
    assert not token.get("expose")
    [credential] = [item for item in app["spec"]["instructions"] if "${SPOOLMAN_API_TOKEN}" in item["content"]]
    assert credential["type"] == "PASSWORD"
