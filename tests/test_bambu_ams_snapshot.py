"""Bambu LAN report selection and association. All payloads are synthetic."""

import pytest

from integrations.bambu_ams.snapshot import associate, standard_trays

UUID = "0123456789ABCDEF" * 2


def _unit(index: int) -> dict:
    # Deliberately reversed. Zero UUIDs and configured material may persist in an empty slot.
    return {
        "id": str(index),
        "tray": [
            {"id": str(slot), "tray_type": "PLA", "tray_color": "abcdef80", "tray_uuid": "0" * 32, "remain": 82}
            for slot in reversed(range(4))
        ],
    }


def _report(**changes: object) -> dict:
    return {"print": {"command": "push_status", "ams": {"ams_exist_bits": "1", "tray_exist_bits": "1", **changes}}}


def test_unit_and_slot_ids_and_hex_occupancy() -> None:
    units = [_unit(2), _unit(0)]
    units[0]["tray"][0]["tray_uuid"] = UUID.lower()
    trays = standard_trays(_report(ams=units, ams_exist_bits="5", tray_exist_bits="0000000000000801"))
    assert trays is not None
    assert len(trays) == 8
    assert trays["2/3"] == {"occupied": True, "tray_uuid": UUID, "tray_type": "PLA", "tray_color": "ABCDEF80"}
    assert trays["0/0"] == {"occupied": True, "tray_type": "PLA", "tray_color": "ABCDEF80"}
    assert trays["0/3"] == {"occupied": False}
    assert associate(trays, {UUID: 14}, {"0/0": 7})["2/3"]["spool_id"] == 14


@pytest.mark.parametrize(
    "payload",
    [
        {"print": {"command": "other"}},
        _report(ams={}),
        {"print": {"command": "push_status", "msg": 1, "ams": _report(ams=[_unit(0)])["print"]["ams"]}},
        {"print": {"command": "push_status", "ams": {"ams": []}}},
        _report(ams=[]),
        _report(ams=[{"id": "0", "tray": [{"id": "1"}]}]),
        _report(ams=[{"id": "0", "tray": [{"id": "1"}] * 4}]),
        _report(ams=[_unit(0), _unit(0)]),
        _report(ams=[_unit(0)], tray_exist_bits="10"),
        _report(ams=[_unit(0)], ams_exist_bits="10"),
        _report(ams=[_unit(128)]),
        _report(ams=[], ams_exist_bits="0", tray_exist_bits="nonhex"),
    ],
)
def test_delta_incomplete_or_unsupported_snapshot_is_ignored(payload: dict) -> None:
    assert standard_trays(payload) is None


def test_positive_report_of_no_ams_is_distinct_from_missing_telemetry() -> None:
    assert standard_trays(_report(ams=[], ams_exist_bits="0", tray_exist_bits="0")) == {}


def test_occupied_slot_with_incomplete_identification() -> None:
    unit = _unit(0)
    unit["tray"][3] = {"id": "0", "tray_color": "", "tray_type": "", "tray_uuid": "0"}
    trays = standard_trays(_report(ams=[unit]))
    assert trays is not None
    assert trays["0/0"] == {"occupied": True}


@pytest.mark.parametrize("reading_bits", ["1", "unknown"])
def test_pending_rfid_read_cannot_reuse_previous_uuid(reading_bits: str) -> None:
    unit = _unit(0)
    unit["tray"][3]["tray_uuid"] = UUID  # row id 0 still contains the old spool's UUID
    assert standard_trays(_report(ams=[unit], tray_reading_bits=reading_bits)) is None


def test_duplicate_uuid_needs_slot_confirmation() -> None:
    row = {"occupied": True, "tray_uuid": UUID}
    trays = {"0/1": row, "1/1": row}
    assert associate(trays, {UUID: 19}, {}) == trays
    mapped = associate(trays, {UUID: 19}, {"0/1": 19})
    assert mapped["0/1"]["spool_id"] == 19
    assert "spool_id" not in mapped["1/1"]


@pytest.mark.parametrize("manual", [{"0/0": 5}, {"0/2": 5}, {"0/1": 9}, {"0/3": 5}])
def test_conflicting_manual_binding_fails_as_a_whole(manual: dict[str, int]) -> None:
    trays = {"0/0": {"occupied": False}, "0/1": {"occupied": True, "tray_uuid": UUID}, "0/3": {"occupied": True}}
    with pytest.raises(ValueError, match=r"empty or absent|conflicts|more than one slot"):
        associate(trays, {UUID: 5}, manual)
