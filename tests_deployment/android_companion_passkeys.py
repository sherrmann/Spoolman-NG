"""Standard built-in passkey ceremony on a disposable Android WebView emulator."""

from __future__ import annotations

import json
import os
import re
import subprocess
import time
import xml.etree.ElementTree as ET
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

APP = "app.spoolman.companion"
SDK = Path(os.environ["ANDROID_HOME"])
ADB = SDK / "platform-tools" / "adb"
ORIGIN = os.environ["SPOOLMAN_ANDROID_TEST_ORIGIN"].rstrip("/")
USERNAME = os.environ["SPOOLMAN_ANDROID_TEST_USERNAME"]
PASSWORD = os.environ["SPOOLMAN_ANDROID_TEST_PASSWORD"]
ROLE = os.getenv("SPOOLMAN_ANDROID_TEST_ROLE", "readonly")
PIN = os.getenv("SPOOLMAN_ANDROID_TEST_PIN", "")
VAULT_PASSWORD = os.getenv("SPOOLMAN_ANDROID_TEST_VAULT_PASSWORD", "")
KEEPASSDX = "com.kunzisoft.keepass.free"
APK = Path(os.environ["SPOOLMAN_ANDROID_TEST_APK"])
LABEL = "Android-passkey-review"
ARTIFACTS = Path(os.getenv("SPOOLMAN_ANDROID_ARTIFACTS", "android-passkey-artifacts"))

def adb(*args: str) -> bytes:
    return subprocess.check_output([ADB, "-e", *args], timeout=30)

def hierarchy() -> ET.Element:
    path = "/sdcard/spoolman-passkey-window.xml"
    adb("shell", "rm", "-f", path)
    adb("shell", "uiautomator", "dump", path)
    return ET.fromstring(adb("exec-out", "cat", path))

def fields(node: ET.Element) -> set[str]:
    return {node.get("text", "").strip(), node.get("content-desc", "").strip()}

def named(label: str):
    return lambda node: label in fields(node)

def find(root: ET.Element, predicate, *, web: bool = False) -> ET.Element | None:
    nodes = root.iter("node")
    if web:
        view = next((node for node in nodes if node.get("class") == "android.webkit.WebView"), None)
        nodes = view.iter("node") if view is not None else iter(())
    return next((node for node in nodes if predicate(node)), None)

def wait_for(predicate, description: str, *, web: bool = False, seconds: int = 65) -> ET.Element:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        try:
            node = find(hierarchy(), predicate, web=web)
            if node is not None:
                return node
        except (ET.ParseError, subprocess.SubprocessError):
            pass
        time.sleep(1)
    raise TimeoutError(f"Android did not show {description}")

def tap(node: ET.Element) -> None:
    x1, y1, x2, y2 = map(int, re.findall(r"-?\d+", node.attrib["bounds"]))
    adb("shell", "input", "tap", str((x1 + x2) // 2), str((y1 + y2) // 2))

def write(value: str) -> None:
    if not re.fullmatch(r"[a-zA-Z0-9_./:@-]+", value):
        raise ValueError("Use an ASCII synthetic test input without spaces or shell punctuation.")
    try:
        adb("shell", "input", "text", value)
    except (subprocess.SubprocessError, OSError):
        raise RuntimeError("Android could not enter a synthetic test input.") from None

def click(label: str, *, web: bool = True) -> None:
    tap(wait_for(named(label), label, web=web))

def companion_auth_continue(node: ET.Element) -> bool:
    return (node.get("package") == APP and node.get("resource-id") == "android:id/button1"
            and node.get("enabled") == "true" and "CONTINUE" in fields(node))

def web_login_submit(node: ET.Element) -> bool:
    return (node.get("class") == "android.widget.Button" and node.get("clickable") == "true"
            and node.get("enabled") == "true" and "Log in" in fields(node))

def keyboard_visible() -> bool:
    state = adb("shell", "dumpsys", "input_method").decode(errors="replace")
    return bool(re.search(r"\b(?:mInputShown|mIsInputViewShown)=true\b", state))

def dismiss_visible_keyboard() -> None:
    if not keyboard_visible():
        return
    adb("shell", "input", "keyevent", "KEYCODE_BACK")
    deadline = time.monotonic() + 5
    while keyboard_visible():
        if time.monotonic() >= deadline:
            raise TimeoutError("Android did not hide its active input method.")
        time.sleep(0.3)
    print("Android input method was visible and is now closed.", flush=True)

def passkey_region(node: ET.Element) -> bool:
    return node.get("class") == "android.view.View" and "My passkeys" in fields(node)

def passkey_name_input(region: ET.Element) -> ET.Element | None:
    inputs = [
        node for node in region.iter("node")
        if node.get("class") == "android.widget.EditText" and node.get("password") == "false"
        and node.get("enabled") == "true"
    ]
    return inputs[0] if len(inputs) == 1 else None

def settings_tab(label: str):
    # Ant's menu item includes its icon's accessibility label before the visible label.
    return lambda node: node.get("class") in {"android.view.MenuItem", "android.widget.Button"} and any(
        value == label or value.endswith(f" {label}") for value in fields(node)
    )

def diagnose_webview() -> None:
    wait_for(lambda node: node.get("class") == "android.webkit.WebView", "the sandbox WebView")
    pid = adb("shell", "pidof", APP).decode().strip()
    if not pid.isdecimal():
        raise RuntimeError("Expected exactly one disposable companion process.")
    port = adb("forward", "tcp:0", f"localabstract:webview_devtools_remote_{pid}").decode().strip()
    if not port.isdecimal():
        raise RuntimeError("ADB did not return a local WebView diagnostic port.")
    try:
        subprocess.run(
            ["node", Path(__file__).with_name("android_passkey_webview_probe.mjs"), port, ORIGIN],
            check=True, timeout=30,
        )
        android = adb("shell", "dumpsys", "webviewupdate").decode(errors="replace")
        for line in android.splitlines():
            if "Current WebView package" in line:
                print(line.strip(), flush=True)
    finally:
        adb("forward", "--remove", f"tcp:{port}")

def screenshot(name: str) -> None:
    ARTIFACTS.mkdir(parents=True, exist_ok=True)
    (ARTIFACTS / f"{name}.png").write_bytes(adb("exec-out", "screencap", "-p"))

def get_json(url: str, data: dict | None = None, token: str | None = None):
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    with urlopen(Request(url, None if data is None else json.dumps(data).encode(), headers), timeout=15) as response:
        return json.load(response)

def check_domain_and_signing() -> str:
    url = urlsplit(ORIGIN)
    if (
        url.scheme != "https" or not url.hostname or url.path or url.query or url.fragment
        or url.username is not None or url.password is not None
    ):
        raise ValueError("An exact, test-owned HTTPS origin is required.")
    if adb("shell", "getprop", "ro.kernel.qemu").strip() != b"1":
        raise RuntimeError("This review must run on a disposable emulator.")
    configured = os.getenv("SPOOLMAN_ANDROID_TEST_APKSIGNER")
    signer = [Path(configured)] if configured else sorted(SDK.glob("build-tools/*/apksigner"), reverse=True)
    if not signer:
        raise RuntimeError("Android Build Tools with apksigner are required.")
    signing = subprocess.check_output([signer[0], "verify", "--print-certs", APK], text=True, timeout=30)
    fingerprints = re.findall(r"^Signer #\d+ certificate SHA-256 digest:[ \t]*([0-9a-fA-F]{64})[ \t]*$", signing, re.M)
    if len(fingerprints) != 1:
        raise RuntimeError("Could not verify exactly one signing certificate on the installed APK.")
    expected = fingerprints[0].lower()
    with urlopen(ORIGIN + "/.well-known/assetlinks.json", timeout=15) as response:
        if response.geturl() != ORIGIN + "/.well-known/assetlinks.json":
            raise RuntimeError("Digital Asset Links redirected.")
        if response.headers.get_content_type() != "application/json":
            raise RuntimeError("Digital Asset Links did not return application/json.")
        statements = json.load(response)
    relations = {"delegate_permission/common.handle_all_urls", "delegate_permission/common.get_login_creds"}
    if not any(
        relations <= set(row.get("relation", ()))
        and row.get("target", {}).get("namespace") == "android_app"
        and row.get("target", {}).get("package_name") == APP
        and expected in {item.replace(":", "").lower() for item in row["target"].get("sha256_cert_fingerprints", ())}
        for row in statements
    ):
        raise RuntimeError("The publicly trusted RP has no DAL statement for this APK's signing fingerprint.")
    token = get_json(ORIGIN + "/api/v1/auth/login", {"username": USERNAME, "password": PASSWORD})["access_token"]
    profile = get_json(ORIGIN + "/api/v1/auth/me", token=token)
    if (profile["username"], profile["role"]) != (USERNAME, ROLE):
        raise RuntimeError("The disposable test account did not have the requested role.")
    return token

def password_login() -> None:
    user = wait_for(
        lambda node: node.get("class") == "android.widget.EditText" and node.get("password") == "false",
        "the built-in username input",
        web=True,
    )
    tap(user)
    wait_for(
        lambda node: node.get("class") == "android.widget.EditText" and node.get("password") == "false"
        and node.get("focused") == "true",
        "focus on the WebView username field", web=True,
    )
    write(USERNAME)
    password = wait_for(lambda node: node.get("password") == "true", "the password input", web=True)
    tap(password)
    wait_for(lambda node: node.get("password") == "true" and node.get("focused") == "true",
             "focus on the WebView password field", web=True)
    write(PASSWORD)
    get_json(ORIGIN + "/api/v1/auth/status?stage_probe=webview-password-submit")
    print(f"Submitting through the focused password field. Android IME visible: {keyboard_visible()}", flush=True)
    # Classic explicitly binds Enter in the password field to normal form submission.
    adb("shell", "input", "keyevent", "KEYCODE_ENTER")
    if web_login_closed(seconds=10):
        return
    dismiss_visible_keyboard()
    tap(wait_for(web_login_submit, "the enabled WebView Log in button after keyboard dismissal", web=True))
    if not web_login_closed(seconds=50):
        raise TimeoutError("Password submission did not close the WebView login dialog.")

def web_login_closed(*, seconds: int) -> bool:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        try:
            root = hierarchy()
        except (subprocess.SubprocessError, ET.ParseError):
            continue
        webview = find(root, lambda node: node.get("class") == "android.webkit.WebView")
        if webview is not None and find(
            webview, lambda node: node.get("class") == "android.app.Dialog" and "Log in" in fields(node)
        ) is None:
            return True
        time.sleep(1)
    return False

def open_settings() -> None:
    deadline = time.monotonic() + 40
    while time.monotonic() < deadline:
        try:
            root = hierarchy()
        except (subprocess.SubprocessError, ET.ParseError):
            continue
        settings = find(root, named("Settings"), web=True)
        if settings is not None:
            tap(settings)
            return
        for label in ("bars", "More", "Menu", "Open menu"):
            menu = find(root, named(label), web=True)
            if menu is not None:
                tap(menu)
                tap(wait_for(named("Settings"), "Settings in the opened navigation", web=True))
                return
        time.sleep(1)
    raise TimeoutError("The authenticated WebView did not expose its Settings navigation.")

def open_passkeys() -> ET.Element:
    open_settings()
    if find(hierarchy(), passkey_region, web=True) is None:
        tap(wait_for(settings_tab("My passkeys"), "the personal My passkeys settings tab", web=True))
    return wait_for(passkey_region, "the rendered personal passkeys region", web=True)

def credential_prompt(completed, *, operation: str) -> None:
    # Drive only recognized system-owned Credential Manager or screen-lock controls.
    # The emulator image and Google Play services may present different layouts.
    system = {"android", "com.android.systemui", "com.android.settings", "com.google.android.gms",
              "com.google.android.ext.services", "com.android.credentialmanager"}
    accept = {"Continue", "Create", "Use passkey", "Sign in", USERNAME}
    if VAULT_PASSWORD:
        accept.update({"KeePassDX", "KeePassDX Credential Provider", "Save passkey in new entry"})
    entered_vault = False
    reported = False
    entered_pin = False
    deadline = time.monotonic() + 90
    while time.monotonic() < deadline:
        if completed():
            if not reported:
                raise RuntimeError(f"{operation} finished without an observed Android Credential Manager surface.")
            return
        try:
            root = hierarchy()
        except (subprocess.SubprocessError, ET.ParseError):
            continue
        candidates = [node for node in root.iter("node") if node.get("package") in system]
        labels = set().union(*(fields(node) for node in candidates))
        if any("sign in to your google account" in label.lower() or "no credential provider" in label.lower()
               for label in labels):
            raise RuntimeError("Android needs a configured Credential Manager passkey provider on this emulator.")
        # Some confirmation layouts use an EditText, while others use a numeric keypad.
        if any("passkey" in label.lower() for label in labels):
            reported = True
        if VAULT_PASSWORD and reported:
            provider = [node for node in root.iter("node") if node.get("package") == KEEPASSDX]
            if provider:
                password_field = next(
                    (node for node in provider if node.get("password") == "true"
                     and node.get("class") == "android.widget.EditText"), None,
                )
                if password_field is not None and not entered_vault:
                    tap(password_field)
                    wait_for(
                        lambda node: node.get("package") == KEEPASSDX and node.get("password") == "true"
                        and node.get("focused") == "true",
                        "focus in the selected KeePassDX provider's unlock field",
                    )
                    write(VAULT_PASSWORD)
                    entered_vault = True
                    dismiss_visible_keyboard()
                    # Keyboard dismissal changes Android button bounds.
                    continue
                hostname = urlsplit(ORIGIN).hostname
                if password_field is not None:
                    action = next(
                        (node for node in provider if node.get("enabled") == "true"
                         and node.get("class") == "android.widget.Button"
                         and (fields(node) & {"Unlock", "Open"}
                              or (node.get("resource-id") == "android:id/button1" and "OK" in fields(node)))),
                        None,
                    )
                elif operation == "registration":
                    action = next(
                        (node for node in provider if node.get("enabled") == "true"
                         and node.get("clickable") == "true" and fields(node) & {
                            "Add entry", "Add Entry", "Save", "Validate", "Save passkey in new entry"
                        }),
                        None,
                    )
                else:
                    action = next(
                        (node for node in provider if hostname in fields(node) or ORIGIN in fields(node)),
                        None,
                    )
                if action is not None:
                    tap(action)
                time.sleep(1)
                continue
        if reported and PIN and not entered_pin and any("pin" in label.lower() for label in labels):
            pin_entry = next((node for node in candidates if node.get("class") == "android.widget.EditText"), None)
            if pin_entry is not None:
                tap(pin_entry)
                write(PIN)
                adb("shell", "input", "keyevent", "KEYCODE_ENTER")
                entered_pin = True
            else:
                digits = {
                    digit: next((node for node in candidates if digit in fields(node)), None) for digit in PIN
                }
                if all(digits.values()):
                    for digit in PIN:
                        tap(digits[digit])
                    entered_pin = True
            if entered_pin:
                reported = True
                time.sleep(1)
                continue
        if reported:
            for node in candidates:
                if fields(node) & accept and node.get("enabled") == "true" and node.get("clickable") == "true":
                    tap(node)
                    break
        time.sleep(1)
    raise TimeoutError(f"Android did not complete {operation}. Check the saved hierarchy for provider or verification prompts.")

def main() -> None:
    token = check_domain_and_signing()
    credentials_url = ORIGIN + "/api/v1/auth/webauthn/credentials"
    if get_json(credentials_url, token=token):
        raise RuntimeError("Use a fresh test account with no existing passkeys.")
    adb("shell", "monkey", "-p", APP, "1")
    server = wait_for(lambda node: node.get("class") == "android.widget.EditText", "first-run server input")
    tap(server)
    write(ORIGIN)
    adb("shell", "input", "keyevent", "KEYCODE_ENTER")
    wait_for(
        lambda node: node.get("package") == APP and "Server requires authentication" in fields(node),
        "the companion's native authentication alert",
    )
    tap(wait_for(companion_auth_continue, "the companion's native Continue action"))
    if os.getenv("SPOOLMAN_ANDROID_TEST_WEBVIEW_DIAGNOSTIC") == "1":
        diagnose_webview()
        return
    wait_for(named("Sign in with a passkey"), "the built-in passkey login button", web=True)
    password_login()
    region = open_passkeys()
    print("Completed the companion's native onboarding and password login in its WebView.", flush=True)
    label = passkey_name_input(region)
    if label is None:
        raise RuntimeError("The personal passkeys region did not contain exactly one enabled edit field.")
    tap(label)
    wait_for(
        lambda node: passkey_region(node) and (entry := passkey_name_input(node)) is not None
        and entry.get("focused") == "true",
        "focus in the personal passkeys edit field", web=True,
    )
    if value := label.get("text", ""):
        adb("shell", "input", "keyevent", "KEYCODE_MOVE_END")
        for _ in value:
            adb("shell", "input", "keyevent", "KEYCODE_DEL")
    write(LABEL)
    dismiss_visible_keyboard()
    tap(wait_for(
        lambda node: node.get("class") == "android.widget.Button" and node.get("enabled") == "true"
        and "Add passkey" in fields(node),
        "the enabled Add passkey button", web=True,
    ))
    credential_prompt(lambda: bool(get_json(credentials_url, token=token)), operation="registration")
    rows = get_json(credentials_url, token=token)
    if [row["label"] for row in rows] != [LABEL] or rows[0]["last_used"] is not None:
        raise RuntimeError("The enrolled credential did not have the expected label and initial usage state.")
    print("The expected passkey is enrolled on the synthetic account and has not been used yet.", flush=True)
    screenshot("enrolled")
    click("Log out")
    click("Sign in with a passkey")
    credential_prompt(
        lambda: any(row["last_used"] for row in get_json(credentials_url, token=token)),
        operation="passkey sign-in",
    )
    open_passkeys()
    wait_for(named(LABEL), "the enrolled credential in the newly authenticated WebView", web=True)
    wait_for(named("Log out"), "the authenticated account action", web=True)
    if ROLE == "readonly" and find(hierarchy(), settings_tab("Users"), web=True) is not None:
        raise RuntimeError("The read-only WebView exposed the administrator's Users tab.")
    screenshot("signed-in")
    last_used = get_json(credentials_url, token=token)[0]["last_used"]
    print(f"Android WebView enrolled and signed in with the same synthetic {ROLE} account. Server last_used: {last_used}")

if __name__ == "__main__":
    try:
        main()
    except Exception:
        ARTIFACTS.mkdir(parents=True, exist_ok=True)
        try:
            root = hierarchy()
            verification_visible = any(
                node.get("password") == "true"
                or node.get("package") not in {APP, None}
                for node in root.iter("node")
            )
            for node in root.iter("node"):
                for attribute in ("text", "content-desc"):
                    value = node.get(attribute, "")
                    if node.get("password") == "true":
                        value = "(redacted)"
                    else:
                        for secret in (PASSWORD, PIN, VAULT_PASSWORD):
                            if secret:
                                value = value.replace(secret, "(redacted)")
                    if attribute in node.attrib:
                        node.set(attribute, value)
            (ARTIFACTS / "hierarchy.xml").write_bytes(ET.tostring(root))
            if not verification_visible:
                screenshot("failure")
        except (OSError, subprocess.SubprocessError, ET.ParseError):
            pass
        raise
