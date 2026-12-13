"""Functionality for exporting data in various format."""

import csv
import json
from collections.abc import Iterable
from typing import TYPE_CHECKING, Any

from sqlalchemy import inspect

from spoolman.database import models

if TYPE_CHECKING:
    from _typeshed import SupportsWrite

banned_attrs = {"awaitable_attrs", "metadata", "registry", "spools", "filaments"}

# To-many relationships the flattener knows how to put in a cell. Every other one is left out: a
# row describes one entity, and a list of related rows written as-is comes out as
# `[<spoolman.database.models.CalibrationSession object at 0x…>]` in CSV and JSON alike. Leaving
# them out by default means a relationship added later cannot start doing that unnoticed.
COLLAPSED_COLLECTIONS = {"extra", "tags"}


def _uncollapsed_collections(obj: models.Base) -> set[str]:
    """Names of `obj`'s to-many relationships that have no rule for becoming a cell."""
    return {rel.key for rel in inspect(type(obj)).relationships if rel.uselist} - COLLAPSED_COLLECTIONS


# A spreadsheet treats a cell starting with any of these as a formula, so a vendor named
# `=cmd|' /C calc'!A0` executes when the export is opened (CWE-1236). Prefixing with a single
# quote makes the spreadsheet read it as literal text; the quote is not part of the value.
FORMULA_PREFIXES = ("=", "+", "-", "@", "\t", "\r")


def escape_csv_value(value: Any) -> Any:  # noqa: ANN401
    """Neutralize a value that a spreadsheet would otherwise interpret as a formula.

    Only strings are escaped. Numbers reach the writer as numeric types, so a negative number
    cannot be mistaken for a formula and must not grow a stray quote.

    Args:
        value: The cell value.

    Returns:
        Any: The value, prefixed with a single quote if it would be read as a formula.

    """
    if isinstance(value, str) and value.startswith(FORMULA_PREFIXES):
        return "'" + value
    return value


async def flatten_sqlalchemy_object(obj: models.Base, parent_key: str = "", sep: str = ".") -> dict[str, Any]:
    """Recursively flattens a SQLAlchemy object into a dictionary with dot-separated keys."""
    return await _flatten(obj, parent_key, sep, {})


async def _flatten(
    obj: models.Base,
    parent_key: str,
    sep: str,
    related: dict[tuple[models.Base, str], dict[str, Any]],
) -> dict[str, Any]:
    """Reuse flattened relationships shared by rows in the same export."""
    fields = {}
    skipped = banned_attrs | _uncollapsed_collections(obj)
    # Attributes the query has not loaded yet. Only these go through awaitable_attrs, which
    # starts a greenlet per access: done for every attribute of every row, that was most of the
    # time an export of thousands of spools took (#300), for values already in memory.
    unloaded = inspect(obj).unloaded
    for attr in dir(obj):
        # Check if the attribute is a column or a relationship
        if not attr.startswith("_") and attr not in skipped:
            value = await getattr(obj.awaitable_attrs, attr) if attr in unloaded else getattr(obj, attr)

            if attr == "extra":
                # Handle extra fields
                for v in value:
                    fields[f"{parent_key}extra.{v.key}"] = v.value
                continue

            if attr == "tags":
                # A collection, like `extra`, so it needs collapsing into a cell rather than
                # being left as a list of ORM objects: CSV and JSON would both write their repr.
                # Tags, a spool's or a filament's, have no keys to spread across columns, so
                # they become one comma-separated list of UIDs.
                fields[f"{parent_key}tags"] = ",".join(v.uid for v in value)
                continue

            # Handle nested SQLAlchemy objects
            if isinstance(value, models.Base):
                prefix = f"{parent_key}{attr}{sep}"
                key = (value, prefix)
                if key not in related:
                    related[key] = await _flatten(value, prefix, sep, related)
                fields.update(related[key])
            else:
                # Use only columns and simple data types
                fields[f"{parent_key}{attr}"] = value
    return fields


async def _flatten_rows(objects: Iterable[models.Base]) -> list[dict[str, Any]]:
    # Multiple spools often share a filament and vendor. The ORM identity map already gives us
    # the same related instances. Reuse their exported fields for this request only.
    related: dict[tuple[models.Base, str], dict[str, Any]] = {}
    return [await _flatten(obj, "", ".", related) for obj in objects]


async def dump_as_csv(sqlalchemy_objects: Iterable[models.Base], writer: "SupportsWrite[str]") -> None:
    """Export a list of objects as CSV to a writer. Nested objects are flattened with dot-separated keys."""
    # Flatten each object and get all column names
    all_flattened = await _flatten_rows(sqlalchemy_objects)

    # Collect all unique headers across flattened objects
    headers = set()
    for flattened_obj in all_flattened:
        headers.update(flattened_obj.keys())

    headers = sorted(headers)  # Sort headers for consistent column ordering

    # Write to CSV. Header names need no escaping: they are either fixed attribute names or
    # extra-field keys, which are constrained to ^[a-z0-9_]+$.
    csv_writer = csv.DictWriter(writer, fieldnames=headers)
    csv_writer.writeheader()
    for flattened_obj in all_flattened:
        csv_writer.writerow({key: escape_csv_value(value) for key, value in flattened_obj.items()})


async def dump_as_json(sqlalchemy_objects: Iterable[models.Base], writer: "SupportsWrite[str]") -> None:
    """Export a list of objects as JSON to a writer. Nested objects are flattened with dot-separated keys."""
    # Flatten each object and get all column names
    all_flattened = await _flatten_rows(sqlalchemy_objects)

    # Encode in one call so Python can use its native JSON encoder.
    writer.write(json.dumps(all_flattened, default=str))
