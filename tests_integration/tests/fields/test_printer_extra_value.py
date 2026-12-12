"""Verify compare-and-set printer fields on every supported database."""

from contextlib import ExitStack

import httpx

from ..conftest import URL, assert_httpx_code, assert_httpx_success


def test_printer_extra_field_compares_exact_stored_text():
    """A case-insensitive database collation must still reject a stale expectation."""
    field = f"{URL}/api/v1/field/printer/tray_probe"
    with ExitStack() as cleanup:
        response = httpx.post(field, json={"name": "Tray probe", "field_type": "text"})
        assert_httpx_success(response)
        cleanup.callback(httpx.delete, field)
        created = httpx.post(f"{URL}/api/v1/printer", json={"name": "AMS test printer"})
        assert_httpx_success(created)
        printer = f"{URL}/api/v1/printer/{created.json()['id']}"
        cleanup.callback(httpx.delete, printer)
        value_url = f"{printer}/extra/tray_probe"
        first = httpx.put(value_url, json={"expected_value": None, "value": '"Red"'})
        assert_httpx_success(first)

        for expectation in (None, '"red"'):
            stale = httpx.put(value_url, json={"expected_value": expectation, "value": '"Blue"'})
            assert_httpx_code(stale, 409)
        stored = httpx.get(printer)
        assert_httpx_success(stored)
        assert stored.json()["extra"]["tray_probe"] == '"Red"'

        updated = httpx.put(value_url, json={"expected_value": '"Red"', "value": '"Blue"'})
        assert_httpx_success(updated)
        assert updated.json()["extra"]["tray_probe"] == '"Blue"'
