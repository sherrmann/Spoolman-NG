"""Run with python -m integrations.bambu_ams CONFIG [--apply]."""

import argparse
import json
import os
import re
import sys
from datetime import datetime, timezone
from getpass import getpass
from pathlib import Path
from typing import Annotated

import httpx
from pydantic import BaseModel, ConfigDict, Field, PositiveInt, field_validator

from .snapshot import UUID_PATTERN, associate, standard_trays
from .transport import receive_report

FIELD = "bambu_ams_snapshot"


class Config(BaseModel):
    """Operator-owned connection details and persistent, exact UUID associations."""

    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)

    host: Annotated[str, Field(min_length=1)]
    port: Annotated[int, Field(ge=1, le=65535)] = 8883
    serial: Annotated[str, Field(pattern=r"^[A-Za-z0-9]+$", max_length=64)]
    ca_file: str | None = None
    tls_name: str | None = None
    spoolman_url: str
    printer_id: PositiveInt
    spools_by_uuid: dict[str, PositiveInt] = Field(default_factory=dict)

    @field_validator("spoolman_url")
    @classmethod
    def installation_url(cls, value: str) -> str:
        """Allow installation paths, including reverse-proxy prefixes."""
        try:
            url = httpx.URL(value)
        except httpx.InvalidURL:
            raise ValueError("Invalid Spoolman URL.") from None
        if url.scheme not in {"http", "https"} or not url.host or url.userinfo or url.query or url.fragment:
            raise ValueError("Use an HTTP(S) Spoolman installation URL without credentials, query or fragment.")
        return value.rstrip("/")

    @field_validator("spools_by_uuid")
    @classmethod
    def normalize_uuids(cls, value: dict[str, int]) -> dict[str, int]:
        """Keep a single, explicit binding for each nonzero identifier."""
        normalized = {}
        for uid, spool in value.items():
            if not re.fullmatch(UUID_PATTERN, uid) or not int(uid, 16) or uid.upper() in normalized:
                raise ValueError("Each tray UUID must be a distinct nonzero 32-digit hexadecimal string.")
            normalized[uid.upper()] = spool
        return normalized


def _prior_value(client: httpx.Client, cfg: Config) -> str | None:
    printer = client.get(f"printer/{cfg.printer_id}").raise_for_status().json()
    previous = printer["extra"].get(FIELD)
    if previous is not None:
        # Printer text fields are themselves JSON-encoded strings on the wire.
        field = json.loads(previous)
        snapshot = json.loads(field) if isinstance(field, str) else None
        if not isinstance(snapshot, dict) or snapshot.get("serial") != cfg.serial:
            raise ValueError("The existing snapshot belongs to a different printer or has an unknown format.")
    return previous


def _unique_keys(pairs: list[tuple[str, object]]) -> dict:
    """Reject repeated keys so ambiguous configuration cannot silently select a spool."""
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("The configuration contains a repeated key.")
    return result


def import_once(
    client: httpx.Client,
    cfg: Config,
    access_code: str,
    manual: dict[str, int],
    *,
    timeout: float,
    apply: bool,
) -> dict:
    """Read one live report, validate spool references and optionally store one snapshot."""
    previous = _prior_value(client, cfg)
    trays = receive_report(
        cfg.host,
        cfg.port,
        cfg.serial,
        access_code,
        cfg.ca_file,
        timeout,
        standard_trays,
        tls_name=cfg.tls_name,
    )
    observed_at = datetime.now(timezone.utc).isoformat()
    trays = associate(trays, cfg.spools_by_uuid, manual)
    for tray in trays.values():
        if "spool_id" in tray:
            spool = client.get(f"spool/{tray['spool_id']}").raise_for_status().json()
            if spool.get("archived"):
                raise ValueError(f"Selected spool {tray['spool_id']} is archived.")
    snapshot = {"serial": cfg.serial, "observed_at": observed_at, "trays": trays}
    if apply:
        response = client.put(
            f"printer/{cfg.printer_id}/extra/{FIELD}",
            json={"value": json.dumps(json.dumps(snapshot, separators=(",", ":"))), "expected_value": previous},
        )
        if response.status_code == httpx.codes.CONFLICT:
            raise ValueError("The saved snapshot changed during capture. Run again to read a fresh report.")
        if response.status_code == httpx.codes.BAD_REQUEST:
            raise ValueError(f"Check that {FIELD} is a declared printer text field on the Spoolman server.")
        response.raise_for_status()
    return snapshot


def slot_choice(value: str) -> tuple[str, int]:
    """Parse a single zero-based AMS/tray to spool ID assignment."""
    match = re.fullmatch(r"([0-3]/[0-3])=([1-9][0-9]*)", value)
    if not match:
        raise argparse.ArgumentTypeError("use AMS/TRAY=SPOOL_ID, e.g. 0/1=42")
    return match[1], int(match[2])


def main() -> int:
    """Read a local configuration and run one operator-invoked import."""
    parser = argparse.ArgumentParser(description="Preview a live standard AMS snapshot. Use --apply to save it.")
    parser.add_argument("config", type=Path)
    parser.add_argument("--apply", action="store_true", help="save this reading on the selected Spoolman printer")
    parser.add_argument("--assign", type=slot_choice, action="append", default=[], metavar="AMS/TRAY=SPOOL_ID")
    parser.add_argument("--timeout", type=int, default=60, help="seconds to wait for a complete report (default 60)")
    args = parser.parse_args()
    manual = dict(args.assign)
    if len(manual) != len(args.assign) or args.timeout <= 0:
        parser.error("Use each slot once and supply a positive timeout.")
    try:
        cfg = Config.model_validate(json.loads(args.config.read_text(encoding="utf-8"), object_pairs_hook=_unique_keys))
        if cfg.ca_file:
            cfg.ca_file = str(args.config.parent / cfg.ca_file)
        access_code = os.getenv("BAMBU_ACCESS_CODE") or getpass("Printer LAN access code: ")
        token = os.getenv("SPOOLMAN_API_TOKEN")
        headers = {"Authorization": f"Bearer {token}"} if token else {}
        with httpx.Client(base_url=cfg.spoolman_url + "/api/v1/", headers=headers, timeout=10) as client:
            snapshot = import_once(client, cfg, access_code, manual, timeout=args.timeout, apply=args.apply)
    except (OSError, ValueError, httpx.HTTPError, EOFError, RuntimeError) as exc:
        sys.stderr.write(f"AMS import failed: {exc}\n")
        return 1
    sys.stdout.write(json.dumps(snapshot, indent=2) + "\n")
    sys.stderr.write("Saved snapshot.\n" if args.apply else "Preview only.\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
