"""Provision the pinned KeePassDX provider on a fresh Android review emulator."""

from __future__ import annotations

import hashlib
import os
import re
import subprocess
import time
import xml.etree.ElementTree as ET
from pathlib import Path

PACKAGE = "com.kunzisoft.keepass.free"
APK_SHA256 = "0fb6f7cdfbda68563e7ee252a292b330e9b911383d8d34331c060d2a24cc2157"
APK = Path(os.environ["SPOOLMAN_ANDROID_TEST_PROVIDER_APK"])
PASSWORD = os.environ["SPOOLMAN_ANDROID_TEST_VAULT_PASSWORD"]
PIN = os.getenv("SPOOLMAN_ANDROID_TEST_PIN", "")
SDK = Path(os.environ["ANDROID_HOME"])
ADB = SDK / "platform-tools" / "adb"
ARTIFACTS = Path(os.getenv("SPOOLMAN_ANDROID_ARTIFACTS", "android-passkey-artifacts"))
DOCUMENTS = {"com.android.documentsui", "com.google.android.documentsui"}
SETTINGS = {"android", "com.android.settings", "com.android.credentialmanager", "com.google.android.gms"}

def adb(*args: str) -> bytes:
    return subprocess.check_output([ADB, "-e", *args], timeout=25)

def hierarchy() -> ET.Element:
    path = "/sdcard/keepassdx-test-window.xml"
    adb("shell", "rm", "-f", path)
    adb("shell", "uiautomator", "dump", path)
    return ET.fromstring(adb("exec-out", "cat", path))

def labels(node: ET.Element) -> set[str]:
    return {node.get("text", "").strip(), node.get("content-desc", "").strip()}

def await_node(predicate, description: str, seconds: int = 50) -> ET.Element:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        try:
            match = next((node for node in hierarchy().iter("node") if predicate(node)), None)
            if match is not None:
                return match
        except (subprocess.SubprocessError, ET.ParseError):
            pass
        time.sleep(1)
    raise TimeoutError(f"Provisioning did not show {description}")

def tap(node: ET.Element) -> None:
    x1, y1, x2, y2 = map(int, re.findall(r"-?\d+", node.attrib["bounds"]))
    adb("shell", "input", "tap", str((x1 + x2) // 2), str((y1 + y2) // 2))

def click(values: set[str], packages: set[str] | None = None) -> None:
    owners = packages or {PACKAGE}
    normalized = {value.casefold() for value in values}
    tap(await_node(lambda node: node.get("package") in owners
                   and bool({label.casefold() for label in labels(node)} & normalized),
                   "one of " + ", ".join(sorted(values))))

def create_vault_button(node: ET.Element) -> bool:
    return (node.get("package") == PACKAGE
            and node.get("resource-id", "").endswith(":id/create_database_button")
            and node.get("enabled") == "true")

def document_save_button(node: ET.Element) -> bool:
    return (node.get("package") in DOCUMENTS and node.get("enabled") == "true"
            and (node.get("resource-id") == "android:id/button1"
                 or "save" in {label.casefold() for label in labels(node)}))

def master_key_confirmation(node: ET.Element) -> bool:
    return (node.get("package") == PACKAGE and node.get("resource-id") == "android:id/button1"
            and node.get("enabled") == "true" and "OK" in labels(node))

def secret(*args: str) -> None:
    try:
        adb(*args)
    except (OSError, subprocess.SubprocessError):
        raise RuntimeError("Could not set a synthetic emulator credential.") from None

def install() -> None:
    if adb("shell", "getprop", "ro.kernel.qemu").strip() != b"1":
        raise RuntimeError("Credential provider provisioning is restricted to a disposable emulator.")
    api = int(adb("shell", "getprop", "ro.build.version.sdk").strip())
    if api < 34:
        raise RuntimeError("Credential Provider support needs Android API 34 or newer.")
    if hashlib.sha256(APK.read_bytes()).hexdigest() != APK_SHA256:
        raise RuntimeError("The Android provider APK does not match the pinned upstream release digest.")
    if not re.fullmatch(r"[A-Za-z0-9_-]{8,100}", PASSWORD):
        raise RuntimeError("Use a disposable ASCII vault password with at least eight characters.")
    adb("install", str(APK))
    if not adb("shell", "pm", "path", PACKAGE).strip().startswith(b"package:"):
        raise RuntimeError("The pinned APK did not install the expected KeePassDX Free package.")
    if PIN:
        if not re.fullmatch(r"\d{4,8}", PIN):
            raise RuntimeError("Use a disposable numeric emulator PIN.")
        # The host workflow must provide a fresh AVD. An existing lock is never reset here.
        secret("shell", "locksettings", "set-pin", PIN)

def new_vault() -> None:
    resolved = adb(
        "shell", "cmd", "package", "resolve-activity", "--brief",
        "-a", "android.intent.action.CREATE_DOCUMENT",
        "-c", "android.intent.category.OPENABLE", "-t", "application/x-keepass",
    ).decode()
    matches = [
        line.strip() for line in resolved.splitlines()
        if line.strip().split("/", 1)[0] in DOCUMENTS
    ]
    if not matches:
        raise RuntimeError("No system DocumentsUI activity resolves the KeePass vault creation intent.")
    print("Resolved system vault file picker: " + matches[0], flush=True)
    adb("shell", "monkey", "-p", PACKAGE, "1")
    tap(await_node(create_vault_button, "the KeePassDX create database button"))
    try:
        await_node(lambda node: node.get("package") in DOCUMENTS, "the system file picker", seconds=12)
    except TimeoutError:
        # The first-launch education overlay can intercept the first tap. Retry only
        # if the same enabled KeePassDX create control is actually still visible.
        tap(await_node(create_vault_button, "the KeePassDX create button after education"))
    tap(await_node(document_save_button, "the enabled system file picker Save button"))
    for field in ("password_edit_text", "password_confirmation"):
        resource_id = f"{PACKAGE}:id/{field}"
        # The soft keyboard moves the repeat field after the first input gains focus.
        tap(await_node(
            lambda node: node.get("resource-id") == resource_id and node.get("password") == "true",
            f"the secure vault field {field}",
        ))
        await_node(
            lambda node: node.get("resource-id") == resource_id and node.get("focused") == "true",
            f"focus on the secure vault field {field}",
        )
        secret("shell", "input", "text", PASSWORD)
    tap(await_node(master_key_confirmation, "the enabled KeePassDX master-key confirmation"))
    await_node(lambda node: node.get("package") == PACKAGE and bool(labels(node) & {"Add entry", "More options"}),
               "the initialized vault")

def choose_provider() -> None:
    click({"More options"})
    click({"App settings", "Settings"})
    click({"Form filling"})
    click({"Credential provider service"})
    root = hierarchy()
    preferred = next(
        (node for node in root.iter("node") if node.get("package") in SETTINGS
         and "Preferred service" in labels(node)),
        None,
    )
    if preferred is not None:
        tap(preferred)
    click({"KeePassDX"}, SETTINGS)
    deadline = time.monotonic() + 35
    while time.monotonic() < deadline:
        services = b" ".join(
            adb("shell", "settings", "get", "secure", key)
            for key in ("credential_service", "credential_service_primary")
        ).decode()
        if PACKAGE in services:
            break
        root = hierarchy()
        confirmation = next(
            (node for node in root.iter("node") if node.get("package") in SETTINGS
             and labels(node) & {"OK", "Trust", "Use KeePassDX"}),
            None,
        )
        if confirmation is not None:
            tap(confirmation)
        time.sleep(1)
    else:
        raise RuntimeError("Android did not record KeePassDX as an enabled Credential Manager provider.")
    # Open the vault afresh from the later passkey ceremony so the provider uses its user verification mode.
    adb("shell", "am", "force-stop", PACKAGE)

def main() -> None:
    install()
    new_vault()
    choose_provider()
    print("Pinned KeePassDX Free 4.6.0 installed, disposable vault created, and Android Credential Manager provider selected.")

if __name__ == "__main__":
    try:
        main()
    except Exception:
        ARTIFACTS.mkdir(parents=True, exist_ok=True)
        try:
            root = hierarchy()
            for node in root.iter("node"):
                for attr in ("text", "content-desc"):
                    if attr in node.attrib:
                        value = "(redacted)" if node.get("password") == "true" else node.get(attr, "")
                        for value_to_remove in (PASSWORD, PIN, os.getenv("SPOOLMAN_ANDROID_TEST_PASSWORD", "")):
                            if value_to_remove:
                                value = value.replace(value_to_remove, "(redacted)")
                        node.set(attr, value)
            (ARTIFACTS / "provider-hierarchy.xml").write_bytes(ET.tostring(root))
            foreground = adb("shell", "dumpsys", "activity", "activities").decode(errors="replace")
            activities = re.findall(r"mResumedActivity:.*?\b([\w.]+/[\w.$]+)\b", foreground)
            print("Foreground Android activity: " + (activities[-1] if activities else "unavailable"))
        except (OSError, subprocess.SubprocessError, ET.ParseError):
            pass
        raise
