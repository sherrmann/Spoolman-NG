"""Built-in account ownership, middleware and WebAuthn contract on a mounted instance."""

import json
from collections.abc import AsyncIterator
from copy import deepcopy
from functools import partialmethod
from pathlib import Path

import pytest
from fastapi import FastAPI
from fido2.server import Fido2Server
from fido2.utils import websafe_decode
from httpx import ASGITransport, AsyncClient
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession

from spoolman import webauthn
from spoolman.api.v1 import auth, passkeys
from spoolman.auth import auth_state, install_auth
from spoolman.database import user as user_db
from spoolman.database.database import get_session_maker
from spoolman.database.models import Passkey, User
from spoolman.users import hash_password, mint_token

BASE = "/spoolman/api/v1"
AUTH = BASE + "/auth"
RP = AUTH + "/webauthn"


@pytest.fixture
async def api(client: AsyncClient, monkeypatch: pytest.MonkeyPatch) -> AsyncIterator[AsyncClient]:  # noqa: ARG001
    # The shared integration client fixture supplies its disposable SQLite database.
    monkeypatch.setattr(auth_state, "user_roles", {})
    monkeypatch.setattr(auth_state, "user_handles", {})
    monkeypatch.setattr(auth_state, "accounts_enabled", False)
    monkeypatch.setattr(auth_state, "static_token", None)
    monkeypatch.setattr(auth_state, "signing_secret", b"synthetic-passkey-test-secret")
    monkeypatch.setattr(webauthn, "registrations", webauthn.Ceremonies())
    monkeypatch.setattr(webauthn, "logins", webauthn.Ceremonies())
    monkeypatch.delenv("SPOOLMAN_WEBAUTHN_ORIGIN", raising=False)
    routes = FastAPI()
    routes.include_router(auth.router)
    routes.include_router(passkeys.router)
    install_auth(routes)
    app = FastAPI()
    app.mount(BASE, routes)
    async with AsyncClient(transport=ASGITransport(app), base_url="http://localhost:7912") as session:
        yield session


async def _account(api: AsyncClient, name: str, *, admin: dict | None = None) -> dict:
    data = {"username": name, "password": "synthetic-password", "role": "readonly" if admin else "admin"}
    assert (await api.post(AUTH + "/users", headers=admin, json=data)).is_success
    login = await api.post(AUTH + "/login", json=data)
    return {"Authorization": "Bearer " + login.json()["access_token"]}


async def test_open_login_and_self_service_boundaries(api: AsyncClient, monkeypatch: pytest.MonkeyPatch):
    assert (await api.post(RP + "/login/begin")).status_code == 404
    assert (await api.post(RP + "/register/begin")).status_code == 401
    admin = await _account(api, "admin")
    # A real account may have the same name as the middleware's machine principal.
    reader = await _account(api, "api-token", admin=admin)
    monkeypatch.setattr(auth_state, "static_token", "synthetic-machine-token")
    for headers in ({}, {"Authorization": "Bearer synthetic-machine-token"}):
        assert (await api.post(RP + "/register/begin", headers=headers)).status_code == 401
        assert (await api.get(RP + "/credentials", headers=headers)).status_code == 401
    machine = await api.get(AUTH + "/me", headers={"Authorization": "Bearer synthetic-machine-token"})
    assert machine.json()["built_in"] is False
    assert (await api.get(AUTH + "/me", headers=reader)).json()["built_in"] is True
    assert machine.json()["passkey_reauth_required"] is False
    legacy = {
        "Authorization": "Bearer " + mint_token("api-token", "readonly", auth_state.signing_secret, ttl_seconds=600)
    }
    legacy_me = (await api.get(AUTH + "/me", headers=legacy)).json()
    assert legacy_me["built_in"] is False
    assert legacy_me["passkey_reauth_required"] is True
    assert (await api.post(RP + "/register/begin", headers=legacy)).status_code == 401
    assert (await api.get(RP + "/credentials", headers=reader)).json() == []
    assert (await api.post(AUTH + "/users", headers=reader, json={})).status_code == 403
    registration = (await api.post(RP + "/register/begin", headers=reader)).json()["publicKey"]
    assert registration["authenticatorSelection"]["residentKey"] == "required"
    assert registration["authenticatorSelection"]["userVerification"] == "required"
    assert registration["rp"]["id"] == "localhost"
    second = (await api.post(RP + "/register/begin", headers=reader)).json()["publicKey"]
    assert second["user"]["id"] == registration["user"]["id"]
    assert second["challenge"] != registration["challenge"]
    login = (await api.post(RP + "/login/begin")).json()["publicKey"]
    assert login["userVerification"] == "required"
    assert not login.get("allowCredentials")
    assert (await api.post(RP + "/login/complete", json={})).status_code == 422
    assert (await api.post(RP + "/register/complete", json={})).status_code == 401
    assert (await api.get(RP + "/login/begin")).status_code == 401


async def test_browser_vector_session_ownership_and_revocation(api: AsyncClient, monkeypatch: pytest.MonkeyPatch):  # noqa: PLR0915
    """Replay a public Chromium CTAP2 fixture with fixed challenges, through the real verifier."""
    vector = json.loads((Path(__file__).parent / "fixtures" / "passkey-chromium.json").read_text(encoding="utf-8"))
    api.base_url = vector["origin"]
    admin = await _account(api, "admin")
    reader = await _account(api, "reader", admin=admin)
    async with get_session_maker()() as db:
        account = await user_db.get_by_username(db, "reader")
        account.passkey_handle = websafe_decode(vector["user_handle"]).hex()
        await db.commit()
    reader_login = await api.post(AUTH + "/login", json={"username": "reader", "password": "synthetic-password"})
    reader = {"Authorization": "Bearer " + reader_login.json()["access_token"]}
    for method, challenge in [
        ("register_begin", "registration_challenge"),
        ("authenticate_begin", "assertion_challenge"),
    ]:
        original = getattr(Fido2Server, method)
        monkeypatch.setattr(Fido2Server, method, partialmethod(original, challenge=websafe_decode(vector[challenge])))

    async def enroll() -> dict:
        begin = await api.post(RP + "/register/begin", headers=reader)
        assert begin.json()["publicKey"]["challenge"] == vector["registration_challenge"]
        return {
            "ceremony_id": begin.json()["ceremony_id"],
            "credential": vector["registration"],
            "label": "Test device",
        }

    async def assertion() -> dict:
        begin = await api.post(RP + "/login/begin")
        assert begin.json()["publicKey"]["challenge"] == vector["assertion_challenge"]
        return {"ceremony_id": begin.json()["ceremony_id"], "credential": vector["assertion"]}

    # Only the same account can complete its own enrollment, even if the caller is an admin.
    assert (await api.post(RP + "/register/complete", json=await enroll(), headers=admin)).status_code == 400
    completed = await api.post(RP + "/register/complete", json=await enroll(), headers=reader)
    assert completed.status_code == 200, completed.text
    key = completed.json()
    assert key["last_used"] is None
    excluded = (await api.post(RP + "/register/begin", headers=reader)).json()["publicKey"]["excludeCredentials"]
    assert excluded == [
        {"type": "public-key", "id": vector["registration"]["id"], "transports": ["internal"]},
    ]
    assert (await api.post(RP + "/register/complete", json=await enroll(), headers=reader)).status_code == 409
    endpoint = RP + "/credentials/" + key["id"]
    assert (await api.get(RP + "/credentials", headers=admin)).json() == []
    assert (await api.delete(endpoint, headers=admin)).status_code == 404
    assert (await api.put(endpoint, json={"label": "Other account"}, headers=admin)).status_code == 404
    assert (await api.put(endpoint, json={"label": "Phone"}, headers=reader)).json()["label"] == "Phone"
    # A response with a failed signature must never
    # mark the credential used or issue a bearer token.
    invalid = await assertion()
    invalid["credential"] = deepcopy(vector["assertion"])
    invalid["credential"]["response"]["signature"] = "AA"
    refused = await api.post(RP + "/login/complete", json=invalid)
    assert refused.status_code == 400
    assert "access_token" not in refused.json()
    assert (await api.get(RP + "/credentials", headers=reader)).json()[0]["last_used"] is None
    signed = await assertion()
    login = await api.post(RP + "/login/complete", json=signed)
    assert login.status_code == 200, login.text
    assert login.json()["username"] == "reader"
    assert login.json()["role"] == "readonly"
    session = {"Authorization": "Bearer " + login.json()["access_token"]}
    assert (await api.get(AUTH + "/me", headers=session)).json()["built_in"] is True
    assert (await api.get(RP + "/credentials", headers=session)).json()[0]["last_used"]
    assert (await api.post(RP + "/login/complete", json=signed)).status_code == 400
    async with get_session_maker()() as db:
        stored = await db.get(Passkey, key["id"])
        assert stored.sign_count == 2
    assert (await api.delete(endpoint, headers=session)).status_code == 204
    assert (await api.post(RP + "/login/complete", json=await assertion())).status_code == 400
    assert (await api.get(RP + "/credentials", headers=reader)).json() == []
    # Deleting an account also removes its credentials on SQLite, including installations
    # where the driver does not enable database-level FK enforcement.
    assert (await api.post(RP + "/register/complete", json=await enroll(), headers=reader)).is_success
    accounts = (await api.get(AUTH + "/users", headers=admin)).json()
    reader_id = next(a["id"] for a in accounts if a["username"] == "reader")
    assert (await api.delete(f"{AUTH}/users/{reader_id}", headers=admin)).is_success
    async with get_session_maker()() as db:
        assert await db.get(Passkey, key["id"]) is None
    replacement = await _account(api, "reader", admin=admin)
    assert (await api.get(RP + "/credentials", headers=session)).status_code == 401
    assert (await api.post(RP + "/register/begin", headers=reader)).status_code == 401
    assert (await api.get(RP + "/credentials", headers=replacement)).json() == []


@pytest.mark.parametrize("legacy", [False, True])
async def test_password_login_refuses_an_account_changed_during_authentication(
    api: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    *,
    legacy: bool,
):
    await _account(api, "reader")
    if legacy:
        async with get_session_maker()() as db:
            user = await user_db.get_by_username(db, "reader")
            user.passkey_handle = None
            await db.commit()

    original = user_db.touch_last_login

    async def complete_after_reset(db: AsyncSession, user: User) -> bool:
        # A separate admin transaction resets the password after it was checked.
        async with get_session_maker()() as other:
            account = await user_db.get_by_username(other, "reader")
            account.password_hash = hash_password("replacement-password")
            await other.commit()
        return await original(db, user)

    monkeypatch.setattr(user_db, "touch_last_login", complete_after_reset)
    result = await api.post(AUTH + "/login", json={"username": "reader", "password": "synthetic-password"})
    # A concurrent reset either invalidates the original password row or
    # produces a serialization conflict. Neither result can issue a session.
    assert (result.status_code, result.json()["detail"]) in {
        (401, "The account changed. Sign in again."),
        (409, "Account data changed during this request. Start again."),
    }
    assert "access_token" not in result.json()
    if legacy:
        async with get_session_maker()() as db:
            account = await user_db.get_by_username(db, "reader")
            assert account.passkey_handle is None


async def test_serializable_login_conflict_asks_for_a_new_attempt(api: AsyncClient, monkeypatch: pytest.MonkeyPatch):
    await _account(api, "reader")

    class SerializationConflictError(Exception):
        sqlstate = "40001"

    async def concurrent_update(_db: AsyncSession, _user: User) -> bool:
        raise DBAPIError(None, None, SerializationConflictError())

    monkeypatch.setattr(user_db, "touch_last_login", concurrent_update)
    response = await api.post(AUTH + "/login", json={"username": "reader", "password": "synthetic-password"})
    assert response.status_code == 409
    assert "access_token" not in response.json()
