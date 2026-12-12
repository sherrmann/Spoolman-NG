"""Passkey enrollment, sign-in and self-service for the current built-in account."""

import json
import logging
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime, timezone
from hashlib import sha256
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from fido2.webauthn import (
    AttestedCredentialData,
    AuthenticationResponse,
    PublicKeyCredentialUserEntity,
    RegistrationResponse,
    ResidentKeyRequirement,
    UserVerificationRequirement,
)
from pydantic import BaseModel, Field, StringConstraints, field_serializer
from sqlalchemy import case, delete, select, update
from sqlalchemy.exc import IntegrityError

from spoolman import webauthn
from spoolman.api.v1.auth import AccountDatabase, LoginResponse, finish_login
from spoolman.auth import auth_state
from spoolman.database import user as user_db
from spoolman.database.models import Passkey, User
from spoolman.database.utils import utc_now

router = APIRouter(prefix="/auth/webauthn", tags=["auth"])
logger = logging.getLogger(__name__)
RP = Annotated[webauthn.RelyingParty, Depends(webauthn.relying_party)]
Label = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80)]
EncodedID = Annotated[str, StringConstraints(min_length=1, max_length=1364)]  # 1023 bytes, base64url
UV = UserVerificationRequirement.REQUIRED


class CredentialLabel(BaseModel):
    label: Label


class CredentialInfo(CredentialLabel):
    id: str
    created: datetime
    last_used: datetime | None

    @field_serializer("created", "last_used")
    def utc_timestamp(self, value: datetime | None) -> datetime | None:
        """Database timestamps are naive UTC. Include the offset for browser date formatting."""
        return value.replace(tzinfo=timezone.utc) if value else None


class BrowserResponse(BaseModel):
    """Only forward ceremony fields used by the verifier. Bound binary data before parsing."""

    clientDataJSON: str = Field(max_length=8192)  # noqa: N815


class Attestation(BrowserResponse):
    attestationObject: str = Field(max_length=65536)  # noqa: N815
    transports: list[Annotated[str, StringConstraints(min_length=1, max_length=64)]] = Field(
        default_factory=list, max_length=16
    )


class Assertion(BrowserResponse):
    authenticatorData: str = Field(max_length=8192)  # noqa: N815
    signature: str = Field(max_length=2048)
    userHandle: str = Field(max_length=86)  # noqa: N815


class Credential(BaseModel):
    id: EncodedID
    rawId: EncodedID  # noqa: N815
    type: Literal["public-key"]


class RegistrationCredential(Credential):
    response: Attestation


class LoginCredential(Credential):
    response: Assertion


class Completion(BaseModel):
    ceremony_id: str = Field(min_length=1, max_length=64)


class Register(Completion, CredentialLabel):
    credential: RegistrationCredential


class Login(Completion):
    credential: LoginCredential


async def current_account(request: Request, db: AccountDatabase) -> User:
    """Admit a signed account session, including a readonly account managing its own keys."""
    principal = getattr(request.state, "principal", None)
    if principal is not None and principal.built_in:
        user = await user_db.get_by_username(db, principal.name)
        if user is not None and user.passkey_handle == principal.account_handle:
            return user
    raise HTTPException(401, "Sign in to a built-in account to manage passkeys.")


Account = Annotated[User, Depends(current_account)]


@contextmanager
def _verify_response() -> Iterator[None]:
    """Translate parsing and verification errors at the upstream, untrusted-input boundary."""
    try:
        yield
    except Exception as exc:  # Malformed CBOR, COSE, JSON or an invalid ceremony/signature.
        raise HTTPException(400, "Passkey verification failed.") from exc


@router.post("/register/begin")
async def register_begin(db: AccountDatabase, account: Account, rp: RP) -> dict:
    """Start enrollment with a stable random user handle and exclude existing credentials."""
    existing = (
        await db.execute(
            select(Passkey.attested_data, Passkey.transports).where(
                Passkey.user_handle == account.passkey_handle, Passkey.origin == rp.origin
            )
        )
    ).all()
    options, state = rp.verifier().register_begin(
        PublicKeyCredentialUserEntity(
            id=bytes.fromhex(account.passkey_handle), name=account.username, display_name=account.username
        ),
        credentials=[AttestedCredentialData(key.attested_data) for key in existing],
        resident_key_requirement=ResidentKeyRequirement.REQUIRED,
        user_verification=UV,
    )
    result = dict(options)
    # Preserve the browser's complete hint list, including newer transport names
    # that our verifier's AuthenticatorTransport enum may not recognize yet.
    for descriptor, key in zip(result["publicKey"]["excludeCredentials"], existing, strict=True):
        if key.transports:
            descriptor["transports"] = json.loads(key.transports)
    return {"ceremony_id": webauthn.registrations.begin(rp.origin, account.passkey_handle, state), **result}


@router.post("/register/complete")
async def register_complete(body: Register, db: AccountDatabase, account: Account, rp: RP) -> CredentialInfo:
    """Verify enrollment and bind the credential to the account that began it."""
    state = webauthn.registrations.consume(body.ceremony_id, rp.origin, account.passkey_handle)
    with _verify_response():
        response = RegistrationResponse.from_dict(body.credential.model_dump())
        if response.response.client_data.cross_origin:
            raise ValueError
        auth = rp.verifier().register_complete(state, response)
        data = auth.credential_data
        if (
            data is None
            or not data.credential_id
            or data.credential_id != response.raw_id
            or data.public_key[3] not in webauthn.ALGORITHMS
            or (auth.is_backed_up() and not auth.is_backup_eligible())
        ):
            raise ValueError
    key = Passkey(
        id=sha256(data.credential_id).hexdigest(),
        user_handle=account.passkey_handle,
        user_id=account.id,
        origin=rp.origin,
        attested_data=bytes(data),
        transports=json.dumps(body.credential.response.transports) if body.credential.response.transports else None,
        sign_count=auth.counter,
        backup_eligible=auth.is_backup_eligible(),
        backed_up=auth.is_backed_up(),
        label=body.label,
        created=utc_now(),
    )
    # Serialize the insert against account deletion even on SQLite databases
    # without FK enforcement. A deleted/recreated username has a different handle.
    owner = await db.execute(
        update(User).where(User.passkey_handle == account.passkey_handle).values(passkey_handle=User.passkey_handle)
    )
    if owner.rowcount != 1:
        raise HTTPException(401, "The account that started enrollment no longer exists.")
    db.add(key)
    try:
        await db.commit()
    except IntegrityError as exc:
        await db.rollback()
        raise HTTPException(409, "This passkey could not be added to the account.") from exc
    return CredentialInfo.model_validate(key, from_attributes=True)


@router.post("/login/begin")
async def login_begin(rp: RP) -> dict:
    """Start a discoverable-credential login without disclosing any account names or keys."""
    if not auth_state.accounts_enabled:
        raise HTTPException(404, "Built-in accounts are disabled.")
    options, state = rp.verifier().authenticate_begin(user_verification=UV)
    return {"ceremony_id": webauthn.logins.begin(rp.origin, None, state), **dict(options)}


@router.post("/login/complete")
async def login_complete(body: Login, db: AccountDatabase, rp: RP) -> LoginResponse:
    """Verify the assertion against its registered key and issue a normal account session."""
    state = webauthn.logins.consume(body.ceremony_id, rp.origin, None)
    with _verify_response():
        response = AuthenticationResponse.from_dict(body.credential.model_dump())
    pair = (
        await db.execute(
            select(Passkey, User)
            .join(User, User.id == Passkey.user_id)
            .where(
                Passkey.id == sha256(response.raw_id).hexdigest(),
                Passkey.origin == rp.origin,
                User.passkey_handle == Passkey.user_handle,
            ),
        )
    ).one_or_none()
    if pair is None:
        raise HTTPException(400, "Passkey verification failed.")
    key, user = pair
    assertion = response.response
    auth = assertion.authenticator_data
    with _verify_response():
        if (
            assertion.user_handle != bytes.fromhex(user.passkey_handle)
            or assertion.client_data.cross_origin
            or auth.is_backup_eligible() != key.backup_eligible
            or (auth.is_backed_up() and not key.backup_eligible)
        ):
            raise ValueError
        rp.verifier().authenticate_complete(state, [AttestedCredentialData(key.attested_data)], response)
    if key.sign_count and auth.counter <= key.sign_count:
        logger.warning("Passkey signature counter did not advance for account %s", user.id)
    # Never decrease the high-water mark on concurrent sign-ins. Revocation racing
    # the verification must win if its delete has already committed.
    result = await db.execute(
        update(Passkey)
        .where(Passkey.id == key.id, Passkey.user_handle == user.passkey_handle)
        .values(
            last_used=utc_now(),
            backed_up=auth.is_backed_up(),
            sign_count=case((Passkey.sign_count < auth.counter, auth.counter), else_=Passkey.sign_count),
        )
    )
    if result.rowcount != 1:
        raise HTTPException(400, "Passkey verification failed.")
    return await finish_login(db, user)


@router.get("/credentials")
async def credentials(db: AccountDatabase, account: Account) -> list[CredentialInfo]:
    """List only the current account's credential metadata."""
    keys = await db.scalars(
        select(Passkey).where(Passkey.user_handle == account.passkey_handle).order_by(Passkey.created, Passkey.id)
    )
    return [CredentialInfo.model_validate(key, from_attributes=True) for key in keys]


@router.put("/credentials/{credential_id}")
async def rename(credential_id: str, body: CredentialLabel, db: AccountDatabase, account: Account) -> CredentialInfo:
    """Give an enrolled credential a recognizable label."""
    changed = await db.execute(
        update(Passkey)
        .where(
            Passkey.id == credential_id,
            Passkey.user_handle == account.passkey_handle,
        )
        .values(label=body.label)
    )
    if changed.rowcount != 1:
        raise HTTPException(404, "Passkey not found.")
    key = await db.get(Passkey, credential_id)
    result = CredentialInfo.model_validate(key, from_attributes=True)
    await db.commit()
    return result


@router.delete("/credentials/{credential_id}", status_code=204)
async def revoke(credential_id: str, db: AccountDatabase, account: Account) -> None:
    """Prevent future sign-ins with this credential."""
    removed = await db.execute(
        delete(Passkey).where(
            Passkey.id == credential_id,
            Passkey.user_handle == account.passkey_handle,
        )
    )
    if removed.rowcount != 1:
        raise HTTPException(404, "Passkey not found.")
    await db.commit()
