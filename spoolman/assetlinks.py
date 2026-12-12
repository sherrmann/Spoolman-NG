"""The Digital Asset Links statement list served at /.well-known/assetlinks.json.

Android only lets the companion app run passkey (WebAuthn) ceremonies for a web
Relying Party when the RP's domain vouches for the app via this file (relation
delegate_permission/common.get_login_creds naming the app package and signing
cert). A built-in account uses its Spoolman domain as its RP ID. For an external
login portal, a proxy can expose this endpoint on the portal's RP ID domain.
Android fetches the exact host, follows no redirects, and requires
Content-Type: application/json.
"""

from fastapi import FastAPI
from fastapi.responses import JSONResponse
from starlette.routing import Mount

from spoolman import env

ANDROID_PACKAGE_NAME = "app.spoolman.companion"


def build_assetlinks() -> list[dict]:
    """Delegate to app signing identities explicitly trusted by this operator."""
    # The released APK currently uses a publicly known debug key. Do not
    # publish it by default, including as a handle_all_urls-only statement:
    # some credential providers also use that relation as their trust check.
    fingerprints = list(dict.fromkeys(env.get_android_cert_fingerprints()))
    if not fingerprints:
        return []
    return [
        {
            # Both relations, per Google's credential-sharing docs. get_login_creds
            # is the credential-delegation grant; handle_all_urls is what
            # third-party providers actually check today (Bitwarden queries
            # Google's assetlinks:check API for handle_all_urls ONLY and shows
            # "Passkeys not supported for this app" without it). It has no other
            # effect unless the app also declares matching app-link intent
            # filters, which the companion app does not.
            "relation": [
                "delegate_permission/common.handle_all_urls",
                "delegate_permission/common.get_login_creds",
            ],
            "target": {
                "namespace": "android_app",
                "package_name": ANDROID_PACKAGE_NAME,
                "sha256_cert_fingerprints": fingerprints,
            },
        },
    ]


WELL_KNOWN_PATH = "/.well-known/assetlinks.json"


def register_assetlinks_route(app: FastAPI) -> None:
    """Register the well-known route. Must run BEFORE the SPA catch-all is mounted.

    The path is deliberately not prefixed with SPOOLMAN_BASE_PATH: Android looks
    for the file at the true domain root only. The statement list is built here,
    once — a malformed SPOOLMAN_ANDROID_CERT_FINGERPRINTS fails the server at
    startup instead of turning every request to this public endpoint into a 500.
    """
    for route in app.routes:
        if isinstance(route, Mount) and WELL_KNOWN_PATH.startswith(route.path):
            raise RuntimeError(
                f"register_assetlinks_route must run before the catch-all mount at '{route.path}', "
                "which would shadow the well-known path.",
            )
    payload = build_assetlinks()

    @app.get(WELL_KNOWN_PATH)
    def get_assetlinks() -> JSONResponse:
        """Return the Android Digital Asset Links statement list."""
        return JSONResponse(content=payload)
