"""Integration tests for the Android Digital Asset Links endpoint."""

import httpx

from .conftest import URL


def test_default_install_has_no_android_credential_delegation():
    """The DAL file is served unauthenticated at the true domain root as JSON."""
    result = httpx.get(f"{URL}/.well-known/assetlinks.json")
    result.raise_for_status()

    assert result.headers["content-type"].startswith("application/json")
    # The stock installation has no operator-configured Android signing identity.
    assert result.json() == []
