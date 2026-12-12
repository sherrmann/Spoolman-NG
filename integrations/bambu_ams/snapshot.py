"""Select a complete standard AMS report and resolve only operator-approved assignments."""

import re
from collections import Counter

SLOTS = range(4)
UUID_PATTERN = r"[0-9A-Fa-f]{32}"


def _indexed(rows: object) -> dict[int, dict] | None:
    """Index standard AMS units or trays by their reported ID, independent of order."""
    if not isinstance(rows, list):
        return None
    indexed = {}
    for row in rows:
        if not isinstance(row, dict) or str(row.get("id")) not in ("0", "1", "2", "3"):
            return None
        index = int(row["id"])
        if index in indexed:
            return None
        indexed[index] = row
    return indexed


def _mask(value: object, bits: int) -> int | None:
    if isinstance(value, str) and re.fullmatch(r"[0-9a-fA-F]{1,16}", value):
        parsed = int(value, 16)
        if parsed.bit_length() <= bits:
            return parsed
    return None


def _tray(row: dict, *, occupied: bool) -> dict:
    tray = {"occupied": occupied}
    if occupied:
        for field in ("tray_type", "tray_info_idx"):
            value = row.get(field)
            if isinstance(value, str) and 0 < len(value) <= 64:  # noqa: PLR2004
                tray[field] = value
        color = row.get("tray_color")
        if isinstance(color, str) and re.fullmatch(r"[0-9a-fA-F]{8}", color):
            tray["tray_color"] = color.upper()
        uid = row.get("tray_uuid")
        if isinstance(uid, str) and re.fullmatch(UUID_PATTERN, uid) and int(uid, 16):
            tray["tray_uuid"] = uid.upper()
    return tray


def standard_trays(payload: dict) -> dict[str, dict] | None:  # noqa: PLR0911
    """Return every standard tray or skip the entire unsupported/incomplete report."""
    report = payload.get("print")
    if not isinstance(report, dict) or report.get("command") != "push_status":
        return None
    if "msg" in report and (type(report["msg"]) is not int or report["msg"] != 0):
        return None
    ams = report.get("ams")
    if not isinstance(ams, dict) or _mask(ams.get("tray_reading_bits", "0"), 16) != 0:
        return None
    units = _indexed(ams.get("ams"))
    unit_mask = _mask(ams.get("ams_exist_bits"), 4)
    tray_mask = _mask(ams.get("tray_exist_bits"), 16)
    if units is None or tray_mask is None or unit_mask != sum(1 << unit for unit in units):
        return None
    trays = {}
    for unit in SLOTS:
        occupied = (tray_mask >> (4 * unit)) & 0xF
        if unit not in units:
            if occupied:
                return None
            continue
        rows = _indexed(units[unit].get("tray"))
        if rows is None or rows.keys() != set(SLOTS):
            return None
        for slot in SLOTS:
            trays[f"{unit}/{slot}"] = _tray(rows[slot], occupied=bool(occupied & (1 << slot)))
    return trays


def associate(trays: dict[str, dict], by_uuid: dict[str, int], by_slot: dict[str, int]) -> dict[str, dict]:
    """Associate a spool by configured UUID or explicit slot choice for this reading."""
    for slot in by_slot:
        if not trays.get(slot, {}).get("occupied"):
            raise ValueError(f"Cannot associate an empty or absent slot: {slot}")
    counts = Counter(tray.get("tray_uuid") for tray in trays.values())
    assigned = set()
    result = {}
    for slot, tray in trays.items():
        uid = tray.get("tray_uuid")
        known = by_uuid.get(uid) if uid and counts[uid] == 1 else None
        spool = by_slot.get(slot, known)
        if known is not None and spool != known:
            raise ValueError(f"Slot {slot} conflicts with the configured tray UUID association.")
        if spool is not None:
            if spool in assigned:
                raise ValueError(f"Spool {spool} was selected for more than one slot.")
            assigned.add(spool)
            result[slot] = {**tray, "spool_id": spool}
        else:
            result[slot] = tray
    return result
