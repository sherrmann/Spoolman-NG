"""The conditions under which the external Repetier reference may charge a spool."""

import argparse
import json
from unittest.mock import Mock
from urllib.parse import parse_qs, urlsplit

import pytest

from integrations.repetier import report_usage as connector


def test_searches_pages_for_the_exact_printer_and_history_id(monkeypatch: pytest.MonkeyPatch):
    other = {"printerSlug": "other", "id": 42}
    desired = {"printerSlug": "mk3", "id": 42}
    http = Mock(side_effect=[({"list": [other], "total": 2}, False), ({"list": [desired], "total": 2}, False)])
    monkeypatch.setattr(connector, "request", http)
    assert connector.find_run("http://test", "mk3", 42, {}) == desired
    queries = [json.loads(parse_qs(urlsplit(call.args[1]).query)["data"][0]) for call in http.call_args_list]
    assert [q["start"] for q in queries] == [0, 1]
    assert all(q["slug"] == "mk3" and not q["allPrinter"] for q in queries)


@pytest.mark.parametrize(("status", "length"), [(0, 37.5), (2, 12.5), (1, 0), (1, float("nan")), (1, True)])
def test_rejects_ongoing_aborted_or_invalid_usage(monkeypatch: pytest.MonkeyPatch, status: int, length: float):
    args = argparse.Namespace(
        repetier="http://source", printer="mk3", run=9, spoolman="http://dest", spool=4, record_single_spool=True
    )
    source = {"id": 9, "printerSlug": "mk3", "status": status, "filament": length, "startTime": 8, "endTime": 10}
    http = Mock(return_value=({"serveruuid": "fixture"}, False))
    monkeypatch.setenv("REPETIER_API_KEY", "fixture")
    monkeypatch.setattr(connector, "request", http)
    monkeypatch.setattr(connector, "find_run", Mock(return_value=source))
    with pytest.raises(ValueError, match=r"finished runs|finite filament length"):
        connector.report(args)
    assert http.call_count == 1


def test_requires_advertised_replay_support_to_write(monkeypatch: pytest.MonkeyPatch):
    spool_id = 9007199254740993
    args = argparse.Namespace(
        repetier="http://source", printer="mk3", run=9, spoolman="http://dest", spool=spool_id, record_single_spool=True
    )
    source = {"filename": "copy.gcode", "status": 1, "filament": 37.5, "startTime": 8, "endTime": 10}
    http = Mock(
        side_effect=[
            ({"serveruuid": "fixture"}, False),
            ({"id": spool_id, "filament": {"name": "test"}}, False),
            ({"paths": {"/spool/{spool_id}/use": {"put": {}}}}, False),
        ]
    )
    monkeypatch.setenv("REPETIER_API_KEY", "fixture")
    monkeypatch.setattr(connector, "request", http)
    monkeypatch.setattr(connector, "find_run", Mock(return_value=source))
    with pytest.raises(ValueError, match="replay-safe"):
        connector.report(args)
    assert http.call_args_list[1].args[1] == "/api/v1/spool/9007199254740993"
    assert all("data" not in call.kwargs for call in http.call_args_list)


def test_retries_keep_the_key_and_reprints_get_a_new_one(monkeypatch: pytest.MonkeyPatch):
    args = argparse.Namespace(
        repetier="http://source", printer="mk3", run=7, spoolman="http://dest", spool=4, record_single_spool=False
    )
    row = {"filename": "repeat", "filament": 37.5, "status": 1, "startTime": 8, "endTime": 10}
    info = ({"serveruuid": "fixture"}, False)
    spool = ({"id": 4, "filament": {"name": "test"}}, False)
    schema = (
        {"paths": {"/spool/{spool_id}/use": {"put": {"parameters": [{"in": "header", "name": "Idempotency-Key"}]}}}},
        False,
    )
    http = Mock(side_effect=[info, spool] + [info, spool, schema, ({}, False)] * 3)
    monkeypatch.setenv("REPETIER_API_KEY", "fixture")
    monkeypatch.setattr(connector, "request", http)
    monkeypatch.setattr(connector, "find_run", Mock(return_value=row))

    connector.report(args)
    assert http.call_count == 2
    args.record_single_spool = True
    for run_id in (7, 7, 8):
        args.run = run_id
        connector.report(args)

    writes = [call for call in http.call_args_list if "data" in call.kwargs]
    first, retry, reprint = [call.args[2]["Idempotency-Key"] for call in writes]
    assert first == retry
    assert first != reprint
    assert all(call.kwargs["data"]["use_length"] == 37.5 for call in writes)
