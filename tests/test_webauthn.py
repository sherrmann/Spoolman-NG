"""Relying-party origin and one-shot challenge contracts for built-in passkeys."""

import pytest
from fastapi import HTTPException, Request

from spoolman import webauthn


def _request(host: str, **headers: str) -> Request:
    items = {"host": host, **headers}
    return Request(
        {
            "type": "http",
            "scheme": "http",
            "path": "/spoolman/api/v1/auth/webauthn/login/begin",
            "headers": [(k.encode(), v.encode()) for k, v in items.items()],
        }
    )


@pytest.mark.parametrize(
    ("host", "origin", "hostname"),
    [
        ("localhost:7912", "http://localhost:7912", "localhost"),
        ("spools.example.org:8443", "https://spools.example.org:8443", "spools.example.org"),
        ("spools.example.org:443", "https://spools.example.org", "spools.example.org"),
    ],
)
def test_external_host_scopes_rp_independent_of_mount(
    monkeypatch: pytest.MonkeyPatch, host: str, origin: str, hostname: str
):
    monkeypatch.delenv("SPOOLMAN_WEBAUTHN_ORIGIN", raising=False)
    request = _request(host, origin=origin, **{"x-forwarded-host": "proxy.internal"})
    assert webauthn.relying_party(request) == webauthn.RelyingParty(origin, hostname)


def test_rewritten_host_requires_exact_configured_public_origin(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("SPOOLMAN_WEBAUTHN_ORIGIN", "https://spools.example.org:9443")
    rp = webauthn.relying_party(_request("backend:8000", origin="https://spools.example.org:9443"))
    assert rp.hostname == "spools.example.org"
    for origin in (
        "https://spools.example.org",
        "https://other.spools.example.org:9443",
        "http://spools.example.org:9443",
    ):
        with pytest.raises(HTTPException) as error:
            webauthn.relying_party(_request("backend:8000", origin=origin))
        assert error.value.status_code == 403


@pytest.mark.parametrize(
    "origin",
    [
        "http://spools.local",
        "https://192.0.2.1",
        "https://[::1]",
        "https://spools.example.org/app",
        "https://*.example.org",
        "https://spools.example.org:65536",
        "https://user@spools.example.org",
    ],
)
def test_invalid_pinned_origin(monkeypatch: pytest.MonkeyPatch, origin: str):
    monkeypatch.setenv("SPOOLMAN_WEBAUTHN_ORIGIN", origin)
    with pytest.raises(HTTPException) as error:
        webauthn.relying_party(_request("localhost"))
    assert error.value.status_code == 400


def test_one_shot_expiry_origin_account_and_capacity(monkeypatch: pytest.MonkeyPatch):
    clock = [0]
    monkeypatch.setattr(webauthn, "monotonic", lambda: clock[0])
    monkeypatch.setattr(webauthn, "_MAX_PENDING", 2)
    store = webauthn.Ceremonies()
    origin = "https://spools.example.org"
    state = {"challenge": "state from the verifier"}
    first, second, third = [store.begin(origin, "account", state) for _ in range(3)]
    with pytest.raises(HTTPException):
        store.consume(first, origin, "account")
    with pytest.raises(HTTPException):
        store.consume(second, origin, "other")
    assert store.consume(third, origin, "account") == state
    with pytest.raises(HTTPException):
        store.consume(third, origin, "account")
    with pytest.raises(HTTPException):
        store.consume(store.begin(origin, None, state), "https://other.example.org", None)
    expiring = store.begin(origin, None, state)
    clock[0] += webauthn.CEREMONY_SECONDS
    with pytest.raises(HTTPException):
        store.consume(expiring, origin, None)
