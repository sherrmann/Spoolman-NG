"""Exchange one hosted job's synthetic account without publishing its plaintext."""

import argparse
import hashlib
import ipaddress
import json
import os
import re
import secrets
import subprocess
import sys
import time
from pathlib import Path
from urllib.error import URLError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

ORIGIN = "https://spoolman-passkey-test.sherrmann.ch"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def opener():
    return build_opener(ProxyHandler({}), NoRedirect())


def runner_addresses() -> list[str]:
    addresses: list[str] = []
    for flag, url in (("-4", "https://api.ipify.org"), ("-6", "https://api6.ipify.org")):
        result = subprocess.run(
            ["curl", "--noproxy", "*", flag, "--silent", "--fail", "--max-time", "8", url],
            text=True,
            capture_output=True,
            check=False,
        )
        if result.returncode == 0:
            address = ipaddress.ip_address(result.stdout.strip())
            if not address.is_global or address.is_multicast:
                raise SystemExit("runner egress service returned a non-public address")
            addresses.append(address.compressed)
    if not addresses:
        raise SystemExit("could not determine a public egress address for this runner")
    return addresses


def prepare(
    public_key: Path, revision: str, private: Path, public: Path, *,
    apk: Path, signing: Path, mobile_tree: str,
) -> None:
    if not re.fullmatch(r"[0-9a-f]{40}", revision):
        raise SystemExit("approved candidate revision must be a full Git SHA")
    if not re.fullmatch(r"[0-9a-f]{40}", mobile_tree):
        raise SystemExit("mobile source tree must be a full Git object ID")
    certificates = re.findall(
        r"^Signer #\d+ certificate SHA-256 digest:[ \t]*([0-9a-fA-F]{64})[ \t]*$",
        signing.read_text(), re.MULTILINE,
    )
    if len(certificates) != 1:
        raise SystemExit("candidate APK must have exactly one verified signing certificate")
    with apk.open("rb") as file:
        apk_hash = hashlib.file_digest(file, "sha256").hexdigest()
    public.mkdir(mode=0o700, exist_ok=False)
    account = {
        "username": "passkey-stage-" + secrets.token_hex(6),
        "password": secrets.token_hex(24),
        "role": "readonly",
    }
    pin = str(secrets.randbelow(900000) + 100000)
    vault_password = secrets.token_hex(18)
    if os.getenv("GITHUB_ACTIONS") == "true":
        print("::add-mask::" + account["password"], flush=True)
        print("::add-mask::" + pin, flush=True)
        print("::add-mask::" + vault_password, flush=True)
    encrypted = public / "runner-account.rsa"
    subprocess.run(
        [
            "openssl", "pkeyutl", "-encrypt", "-pubin", "-inkey", str(public_key),
            "-pkeyopt", "rsa_padding_mode:oaep", "-pkeyopt", "rsa_oaep_md:sha256",
            "-pkeyopt", "rsa_mgf1_md:sha256", "-out", str(encrypted),
        ],
        input=json.dumps(account, separators=(",", ":")).encode(),
        check=True,
    )
    with open(private, "x", opener=lambda path, flags: os.open(path, flags, 0o600)) as file:
        json.dump({"account": account, "pin": pin, "revision": revision, "vault_password": vault_password}, file)
    (public / "handoff.json").write_text(json.dumps({
        "run_id": os.getenv("GITHUB_RUN_ID"),
        "run_attempt": os.getenv("GITHUB_RUN_ATTEMPT"),
        "public_key_file_sha256": hashlib.sha256(public_key.read_bytes()).hexdigest(),
        "origin": ORIGIN,
        "candidate_revision": revision,
        "mobile_tree": mobile_tree,
        "apk_sha256": apk_hash,
        "apk_certificate": ":".join(re.findall(r"..", certificates[0].upper())),
        "runner_public_ips": runner_addresses(),
    }, indent=2) + "\n")


def api(path: str, body: dict | None = None, token: str | None = None) -> dict:
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    payload = json.dumps(body).encode() if body is not None else None
    with opener().open(Request(ORIGIN + "/api/v1" + path, data=payload, headers=headers), timeout=10) as response:
        return json.load(response)


def wait_and_run(private: Path, driver: Path, apk: Path, provider_apk: Path | None) -> None:
    state = json.loads(private.read_text())
    deadline = time.monotonic() + 25 * 60
    print("Waiting up to 25 minutes for the restricted candidate and built-in accounts.", flush=True)
    while time.monotonic() < deadline:
        try:
            status = api("/auth/status")
            if status["auth_required"] and status["accounts_enabled"] and status.get("passkeys_enabled"):
                api("/health")
                break
        except (OSError, URLError, ValueError):
            pass
        time.sleep(10)
    else:
        raise SystemExit("restricted WebAuthn candidate did not become ready")

    account = state["account"]
    session = api("/auth/login", { key: account[key] for key in ("username", "password") })
    token = session["access_token"]
    if session["role"] != "readonly" or api("/info", token=token)["git_commit"] != state["revision"]:
        raise SystemExit("the reachable backend does not match the approved candidate and test role")
    print("Verified runner HTTPS access, a synthetic read-only login and exact backend revision.", flush=True)

    env = os.environ | {
        "SPOOLMAN_ANDROID_TEST_ORIGIN": ORIGIN,
        "SPOOLMAN_ANDROID_TEST_USERNAME": account["username"],
        "SPOOLMAN_ANDROID_TEST_PASSWORD": account["password"],
        "SPOOLMAN_ANDROID_TEST_ROLE": "readonly",
        "SPOOLMAN_ANDROID_TEST_PIN": state["pin"],
        "SPOOLMAN_ANDROID_TEST_APK": str(apk),
        "SPOOLMAN_ANDROID_ARTIFACTS": str(private.parent / "private-driver-artifacts"),
    }
    if provider_apk is None:
        adb = Path(os.environ["ANDROID_HOME"]) / "platform-tools" / "adb"
        # PIN stays in the ephemeral emulator and failed adb commands never print argv or output.
        lock = subprocess.run(
            [str(adb), "-e", "shell", "locksettings", "set-pin", state["pin"]], capture_output=True
        )
        if lock.returncode:
            raise SystemExit("the emulator could not enable its temporary PIN")
    else:
        env |= {
            "SPOOLMAN_ANDROID_TEST_PROVIDER_APK": str(provider_apk),
            "SPOOLMAN_ANDROID_TEST_VAULT_PASSWORD": state["vault_password"],
        }
        setup = driver.with_name("android_passkey_provider_setup.py")
        subprocess.run([sys.executable, str(setup)], env=env, check=True)
    subprocess.run([sys.executable, str(driver)], env=env, check=True)


def main() -> None:
    parser = argparse.ArgumentParser()
    modes = parser.add_subparsers(dest="mode", required=True)
    pre = modes.add_parser("prepare")
    pre.add_argument("public_key", type=Path)
    pre.add_argument("revision")
    pre.add_argument("private", type=Path)
    pre.add_argument("public", type=Path)
    pre.add_argument("--apk", type=Path, required=True)
    pre.add_argument("--signing", type=Path, required=True)
    pre.add_argument("--mobile-tree", required=True)
    run = modes.add_parser("wait-and-run")
    run.add_argument("private", type=Path)
    run.add_argument("driver", type=Path)
    run.add_argument("apk", type=Path)
    run.add_argument("--provider-apk", type=Path)
    args = parser.parse_args()
    if args.mode == "prepare":
        prepare(args.public_key, args.revision, args.private, args.public,
                apk=args.apk, signing=args.signing, mobile_tree=args.mobile_tree)
    else:
        wait_and_run(args.private, args.driver, args.apk, args.provider_apk)


if __name__ == "__main__":
    main()
