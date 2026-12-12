"""WebAuthn relying-party policy and short-lived, one-use ceremony state."""

import re
import secrets
from collections import OrderedDict
from dataclasses import dataclass
from ipaddress import ip_address
from time import monotonic
from urllib.parse import urlsplit

from fastapi import HTTPException, Request
from fido2 import server
from fido2.cose import ES256, RS256
from fido2.rpid import verify_rp_id
from fido2.webauthn import PublicKeyCredentialRpEntity

from spoolman import env

CEREMONY_SECONDS = 120
_MAX_PENDING = 512
ALGORITHMS = (ES256.ALGORITHM, RS256.ALGORITHM)
_DNS_NAME = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*")


@dataclass(frozen=True)
class RelyingParty:
    """The exact browser origin accepted for this credential and its RP ID."""

    origin: str
    hostname: str

    def verifier(self) -> server.Fido2Server:
        """Construct the maintained upstream verifier with our origin and algorithm policy."""
        rp = PublicKeyCredentialRpEntity(id=self.hostname, name="Spoolman")
        # 2.3 adds an explicit iframe policy. On 2.2.1 (Python 3.10) we check
        # cross_origin on the parsed client data before calling either complete routine.
        policy = {"verify_top_origin": server.reject_cross_origin} if hasattr(server, "reject_cross_origin") else {}
        verifier = server.Fido2Server(rp, verify_origin=lambda value: value == self.origin, **policy)
        verifier.allowed_algorithms = [p for p in verifier.allowed_algorithms if p.alg in ALGORITHMS]
        verifier.timeout = CEREMONY_SECONDS * 1000
        return verifier


def relying_party(request: Request) -> RelyingParty:
    """Resolve a single browser origin, independent of the API mount path.

    TLS terminators can preserve Host, including the external port. A proxy that
    rewrites it can pin the public origin. Forwarded headers never select an RP.
    """
    configured = env.get_webauthn_origin()
    host = request.headers.get("host", "")
    candidate = configured or f"https://{host}"
    try:
        rp = _parse_origin(candidate, localhost_scheme=None if configured else request.url.scheme)
    except ValueError as exc:
        raise HTTPException(400, "Passkeys require a valid HTTPS domain or localhost origin.") from exc
    if request.headers.get("origin", rp.origin) != rp.origin:
        raise HTTPException(403, "The browser origin does not match this passkey relying party.")
    return rp


def _parse_origin(candidate: str, *, localhost_scheme: str | None) -> RelyingParty:
    parsed = urlsplit(candidate)
    hostname = parsed.hostname or ""
    if (
        not _DNS_NAME.fullmatch(hostname)
        or len(hostname) > 253  # noqa: PLR2004
        or not re.fullmatch(r"[A-Za-z0-9.-]+(?::[0-9]+)?", parsed.netloc)
        or parsed.path
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError
    try:
        ip_address(hostname)
    except ValueError:
        pass
    else:
        raise ValueError
    scheme = parsed.scheme
    if localhost_scheme and hostname == "localhost":
        scheme = localhost_scheme
    port = parsed.port
    authority = hostname if port is None or (scheme, port) in {("https", 443), ("http", 80)} else f"{hostname}:{port}"
    origin = f"{scheme}://{authority}"
    if not verify_rp_id(hostname, origin) or (scheme == "http" and hostname != "localhost"):
        raise ValueError
    return RelyingParty(origin, hostname)


@dataclass
class Ceremony:
    expires: float
    origin: str
    account_handle: str | None
    state: dict


class Ceremonies:
    """Bounded FIFO for one ceremony type in the application's single event loop."""

    def __init__(self) -> None:
        """Keep only pending challenges. Restarting cancels outstanding prompts."""
        self._pending: OrderedDict[str, Ceremony] = OrderedDict()

    def begin(self, origin: str, account_handle: str | None, state: dict) -> str:
        """Remember the verifier's state and return an independent opaque lookup key."""
        now = monotonic()
        while self._pending:
            first = next(iter(self._pending.values()))
            if first.expires > now and len(self._pending) < _MAX_PENDING:
                break
            self._pending.popitem(last=False)
        key = secrets.token_urlsafe(32)
        self._pending[key] = Ceremony(now + CEREMONY_SECONDS, origin, account_handle, state)
        return key

    def consume(self, key: str, origin: str, account_handle: str | None) -> dict:
        """Consume exactly once and require the same origin, purpose and account."""
        item = self._pending.pop(key, None)
        if (
            item is None
            or item.expires <= monotonic()
            or (item.origin, item.account_handle) != (origin, account_handle)
        ):
            raise HTTPException(400, "This passkey prompt is no longer valid. Start again.")
        return item.state


registrations = Ceremonies()
logins = Ceremonies()
