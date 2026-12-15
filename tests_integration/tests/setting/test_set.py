"""Integration tests for the Vendor API endpoint."""

import json

import httpx

from ..conftest import URL


def test_set_currency():
    """Test setting the currency setting."""
    # Execute
    result = httpx.post(
        f"{URL}/api/v1/setting/currency",
        json='"SEK"',
    )
    result.raise_for_status()

    # Verify
    setting = result.json()
    assert setting == {
        "value": '"SEK"',
        "is_set": True,
        "type": "string",
    }

    # Cleanup
    result = httpx.post(
        f"{URL}/api/v1/setting/currency",
        json="",
    )
    result.raise_for_status()


def test_unset_currency():
    """Test un-setting the currency setting."""
    # Execute set
    result = httpx.post(
        f"{URL}/api/v1/setting/currency",
        json='"SEK"',
    )
    result.raise_for_status()

    # Verify set
    setting = result.json()
    assert setting == {
        "value": '"SEK"',
        "is_set": True,
        "type": "string",
    }

    # Execute unset
    result = httpx.post(
        f"{URL}/api/v1/setting/currency",
        json="",
    )
    result.raise_for_status()

    # Verify unset
    setting = result.json()
    assert setting == {
        "value": '"EUR"',
        "is_set": False,
        "type": "string",
    }


def test_set_unknown():
    """Test setting an invalid setting."""
    # Execute
    result = httpx.post(
        f"{URL}/api/v1/setting/not-a-setting",
        json='"SEK"',
    )
    assert result.status_code == 404


def test_set_currency_wrong_type():
    """Test setting the currency setting with the wrong type."""
    # Execute
    result = httpx.post(
        f"{URL}/api/v1/setting/currency",
        json=123,
    )
    assert result.status_code == 422


def test_set_big_value():
    """Test setting a setting to a long string which should be saved correctly."""
    long_string = "a" * (2**16 - 1 - 2)  # Backend guarantees that it can handle strings up to 65535 characters long.
    # Remove 2 characters to account for the quotes.

    # Execute
    result = httpx.post(
        f"{URL}/api/v1/setting/currency",
        json=json.dumps(long_string),
    )
    result.raise_for_status()

    # Verify
    result = httpx.get(f"{URL}/api/v1/setting/currency")
    result.raise_for_status()
    setting = result.json()
    assert setting == {
        "value": json.dumps(long_string),
        "is_set": True,
        "type": "string",
    }

    # Cleanup
    result = httpx.post(
        f"{URL}/api/v1/setting/currency",
        json="",
    )
    result.raise_for_status()


def test_label_design_save_requires_an_exact_snapshot():
    """Work with a legacy POST client without replacing its more recent design."""
    path = f"{URL}/api/v1/setting/label_designs"
    before = httpx.get(path)
    before.raise_for_status()
    saved = before.json()
    original = json.dumps([{"id": "d1", "name": "Original"}])
    edited = json.dumps([{"id": "d1", "name": "original"}])
    assert httpx.post(path, json=original).status_code == 200
    try:
        assert httpx.post(path, json=edited).status_code == 200
        rejected = httpx.patch(path, json={"expected": original, "value": "[]"})
        assert rejected.status_code == 409
        assert httpx.get(path).json()["value"] == edited

        different_whitespace = httpx.patch(path, json={"expected": edited + " ", "value": "[]"})
        assert different_whitespace.status_code == 409
        accepted = httpx.patch(path, json={"expected": edited, "value": "[]"})
        assert accepted.status_code == 200
        assert httpx.get(path).json()["value"] == "[]"
    finally:
        httpx.post(path, json=saved["value"] if saved["is_set"] else "").raise_for_status()
