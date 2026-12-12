"""Preview or record one operator-selected, single-spool Repetier-Server print."""

# ruff: noqa: INP001 -- standalone connector, runnable without installing Spoolman.

from __future__ import annotations

import argparse
import hashlib
import http.client
import json
import math
import os
import sys
from datetime import datetime, timezone
from http import HTTPStatus
from typing import Any
from urllib.parse import quote, urlencode, urlsplit

PAGE_SIZE = 50


def request(
    base: str,
    path: str,
    headers: dict[str, str],
    *,
    data: dict[str, Any] | None = None,
) -> tuple[Any, bool]:
    """Read JSON or PUT usage. Keep each credential on its configured origin."""
    url = urlsplit(base)
    if (
        url.scheme not in {"http", "https"}
        or not url.hostname
        or url.username is not None
        or url.password is not None
        or url.query
        or url.fragment
    ):
        msg = "Use a base http(s) URL without embedded credentials, query or fragment."
        raise ValueError(msg)
    transport = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
    connection = transport(url.hostname, url.port, timeout=20)
    try:
        resource = url.path.rstrip("/") + path
        method = "GET" if data is None else "PUT"
        connection.request(method, resource, body=None if data is None else json.dumps(data), headers=headers)
        response = connection.getresponse()
        if not HTTPStatus.OK <= response.status < HTTPStatus.MULTIPLE_CHOICES:
            msg = f"{method} {path.split('?')[0]} on {url.hostname} returned HTTP {response.status}."
            raise ValueError(msg)
        return json.load(response), response.getheader("Idempotency-Replayed") == "true"
    finally:
        connection.close()


def find_run(base: str, printer: str, run: int, headers: dict[str, str]) -> dict[str, Any]:
    """Find an exact history ID within the selected printer's paginated records."""
    start = 0
    while True:
        query = {"uuid": "", "start": start, "limit": PAGE_SIZE, "slug": printer, "allPrinter": False}
        path = f"/printer/api/{quote(printer, safe='')}?" + urlencode({"a": "historyList", "data": json.dumps(query)})
        page, _ = request(base, path, headers)
        for row in page["list"]:
            if row["id"] == run and row["printerSlug"] == printer:
                return row
        start += len(page["list"])
        if not page["list"] or start >= page["total"]:
            msg = f"Run {run} was not found in the history for {printer!r}."
            raise ValueError(msg)


def report(args: argparse.Namespace) -> None:
    """Show the selected source run and destination spool before an optional replay-safe write."""
    key = os.environ.get("REPETIER_API_KEY")
    if not key:
        msg = "Set REPETIER_API_KEY to a Repetier-Server API key with history access."
        raise ValueError(msg)
    source_headers = {"x-api-key": key}
    info, _ = request(args.repetier, "/printer/info", source_headers)
    source_uuid = info.get("serveruuid")
    if not isinstance(source_uuid, str) or not source_uuid.strip():
        msg = "The source did not provide a stable Repetier server UUID."
        raise ValueError(msg)
    row = find_run(args.repetier, args.printer, args.run, source_headers)
    if type(row["status"]) is not int or row["status"] != 1:
        msg = f"Run {args.run} has status {row['status']}; only finished runs (1) can be recorded."
        raise ValueError(msg)
    length = row["filament"]
    started, ended = row["startTime"], row["endTime"]
    valid_numbers = all(type(value) in (int, float) and math.isfinite(value) for value in (length, started, ended))
    if not valid_numbers or length <= 0 or not 0 < started <= ended:
        msg = "The run has no positive, finite filament length or valid completed time interval."
        raise ValueError(msg)

    token = os.environ.get("SPOOLMAN_TOKEN")
    target_headers = {"Authorization": f"Bearer {token}"} if token else {}
    spool_path = f"/api/v1/spool/{args.spool}"
    spool, _ = request(args.spoolman, spool_path, target_headers)
    if spool["id"] != args.spool:
        msg = "The response does not identify the requested spool."
        raise ValueError(msg)
    summary = {
        "printer": args.printer,
        "run": args.run,
        "file": row["filename"],
        "started_utc": datetime.fromtimestamp(started, tz=timezone.utc).isoformat(),
        "filament_mm": length,
        "spool": spool["id"],
        "filament": spool["filament"].get("name"),
    }
    sys.stdout.write(json.dumps(summary, ensure_ascii=True) + "\n")
    if not args.record_single_spool:
        return

    schema, _ = request(args.spoolman, "/api/v1/openapi.json", target_headers)
    parameters = schema["paths"]["/spool/{spool_id}/use"]["put"].get("parameters", [])
    if not any(p.get("in") == "header" and p.get("name", "").lower() == "idempotency-key" for p in parameters):
        msg = "The destination does not advertise replay-safe spool usage."
        raise ValueError(msg)
    identity = json.dumps([source_uuid, args.printer, args.run, float(started).hex()]).encode()
    target_headers.update(
        {"Idempotency-Key": "repetier:" + hashlib.sha256(identity).hexdigest(), "Content-Type": "application/json"}
    )
    _, replayed = request(
        args.spoolman,
        spool_path + "/use",
        target_headers,
        data={"use_length": length, "comment": f"Repetier {args.printer}, run {args.run}"},
    )
    sys.stdout.write("Already recorded for this spool.\n" if replayed else "Recorded for this spool.\n")


def main() -> int:
    """Read command-line arguments and report any connection or data errors."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repetier", required=True, help="Repetier-Server base URL")
    parser.add_argument("--printer", required=True, help="Repetier printer slug")
    parser.add_argument("--run", required=True, type=int, help="Finished history ID")
    parser.add_argument("--spoolman", required=True, help="Spoolman NG base URL")
    parser.add_argument("--spool", required=True, type=int, help="Spoolman spool ID that supplied this entire print")
    parser.add_argument(
        "--record-single-spool",
        action="store_true",
        help="Confirm all reported filament came from this spool and record it",
    )
    try:
        report(parser.parse_args())
    except (OSError, http.client.HTTPException, ValueError, KeyError, TypeError, OverflowError) as error:
        sys.stderr.write(f"{error}\n")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
