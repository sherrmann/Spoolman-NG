"""Tests for the Android Digital Asset Links endpoint.

The companion app can only run passkey (WebAuthn) ceremonies when the Relying
Party's domain vouches for it via /.well-known/assetlinks.json. Spoolman serves
that file itself so deployments where Spoolman's own host is the RP ID need no
manual file hosting. Cover the statement shape, the empty default allowlist,
explicit operator grants, and the route
reachable at the true domain root even though the SPA catch-all is mounted there.
"""

from pathlib import Path

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from spoolman import env
from spoolman.assetlinks import (
    ANDROID_PACKAGE_NAME,
    build_assetlinks,
    register_assetlinks_route,
)
from spoolman.client import SinglePageApplication

# Any well-formed SHA-256 fingerprint (32 colon-separated hex pairs).
TRUSTED_FP = ":".join(["AB"] * 32)
DEBUG_FP = "FA:C6:17:45:DC:09:03:78:6F:B9:ED:E6:2A:96:2B:39:9F:73:48:F0:BB:6F:89:9B:83:32:66:75:91:03:3B:9C"


def test_default_does_not_delegate_app_links_or_credentials(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.delenv("SPOOLMAN_ANDROID_CERT_FINGERPRINTS", raising=False)
    assert build_assetlinks() == []


def test_explicitly_trusted_signer_gets_both_relations(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("SPOOLMAN_ANDROID_CERT_FINGERPRINTS", TRUSTED_FP)
    # get_login_creds is the credential grant; handle_all_urls is what
    # Bitwarden (via Google's assetlinks:check API) requires — see assetlinks.py.
    payload = build_assetlinks()
    assert payload == [
        {
            "relation": [
                "delegate_permission/common.handle_all_urls",
                "delegate_permission/common.get_login_creds",
            ],
            "target": {
                "namespace": "android_app",
                "package_name": ANDROID_PACKAGE_NAME,
                "sha256_cert_fingerprints": [TRUSTED_FP],
            },
        },
    ]


def test_configured_fingerprints_are_normalized_and_deduped(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("SPOOLMAN_ANDROID_CERT_FINGERPRINTS", f" {TRUSTED_FP.lower()} ,{TRUSTED_FP}")
    assert build_assetlinks()[0]["target"]["sha256_cert_fingerprints"] == [TRUSTED_FP]


def test_debug_signer_is_only_returned_when_explicitly_configured(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("SPOOLMAN_ANDROID_CERT_FINGERPRINTS", DEBUG_FP)
    assert build_assetlinks()[0]["target"]["sha256_cert_fingerprints"] == [DEBUG_FP]


def test_blank_env_entries_are_ignored(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("SPOOLMAN_ANDROID_CERT_FINGERPRINTS", " , ,")
    assert env.get_android_cert_fingerprints() == []


def test_malformed_fingerprint_raises_value_error(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("SPOOLMAN_ANDROID_CERT_FINGERPRINTS", "not-a-fingerprint")
    with pytest.raises(ValueError, match="SPOOLMAN_ANDROID_CERT_FINGERPRINTS"):
        env.get_android_cert_fingerprints()


def test_unset_env_returns_empty_list(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.delenv("SPOOLMAN_ANDROID_CERT_FINGERPRINTS", raising=False)
    assert env.get_android_cert_fingerprints() == []


def _make_app(dist: Path, base_path: str = "") -> FastAPI:
    """Replicate main.py exactly: the route BEFORE the SPA mount, mounted at base_path.

    main.py mounts at the raw base_path — the empty string for root deploys, not
    "/" — and Starlette compiles Mount("") and Mount("/") differently, so the
    fidelity matters for the shadowing assertions below.
    """
    app = FastAPI()
    register_assetlinks_route(app)
    app.mount(base_path, SinglePageApplication(directory=str(dist), base_path=base_path))
    return app


def _make_dist(tmp_path: Path) -> Path:
    dist = tmp_path / "dist"
    dist.mkdir()
    (dist / "index.html").write_text("<html>spoolman</html>", encoding="utf-8")
    return dist


async def test_route_wins_over_the_spa_catch_all_at_root(tmp_path: Path):
    app = _make_app(_make_dist(tmp_path))
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.get("/.well-known/assetlinks.json")
        assert resp.status_code == 200
        assert resp.headers["content-type"].startswith("application/json")
        assert resp.json() == build_assetlinks()
        # The SPA still owns everything else.
        index = await client.get("/")
        assert index.status_code == 200
        assert "spoolman" in index.text


async def test_route_stays_at_the_true_root_under_a_base_path(tmp_path: Path):
    # Android fetches the file at the domain root regardless of SPOOLMAN_BASE_PATH.
    app = _make_app(_make_dist(tmp_path), base_path="/spoolman")
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.get("/.well-known/assetlinks.json")
        assert resp.status_code == 200
        assert resp.json() == build_assetlinks()


def test_registering_after_a_root_mount_fails_loudly(tmp_path: Path):
    # The route must beat the SPA catch-all; if a refactor flips the order in
    # main.py, the server must refuse to start rather than silently serve
    # index.html for the well-known path.
    app = FastAPI()
    app.mount("", SinglePageApplication(directory=str(_make_dist(tmp_path)), base_path=""))
    with pytest.raises(RuntimeError, match="catch-all mount"):
        register_assetlinks_route(app)


def test_sub_path_mounts_do_not_trip_the_ordering_guard(tmp_path: Path):
    # main.py mounts /api/v1 before this route — only root catch-alls shadow.
    app = FastAPI()
    app.mount("/api/v1", FastAPI())
    register_assetlinks_route(app)
    app.mount("", SinglePageApplication(directory=str(_make_dist(tmp_path)), base_path=""))


def test_malformed_env_fails_at_startup_not_per_request(monkeypatch: pytest.MonkeyPatch):
    # A typo in the env var must fail registration (server boot), not turn the
    # public endpoint into a permanent 500.
    monkeypatch.setenv("SPOOLMAN_ANDROID_CERT_FINGERPRINTS", "oops")
    with pytest.raises(ValueError, match="SPOOLMAN_ANDROID_CERT_FINGERPRINTS"):
        register_assetlinks_route(FastAPI())
