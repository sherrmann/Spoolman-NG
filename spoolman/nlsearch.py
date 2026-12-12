"""Natural-language spool search (#362).

Translate a free-text query like "matte black PETG under 500 g in shelf B" into the spool
list's *existing* filter model, so the result is ordinary, editable filter chips — not an
opaque result set. Everything here is deliberately transparent and correctable:

* The model is grounded on the real vocabulary — the actual materials, vendors,
  locations and lot numbers in this database — and told to pick only from those lists.
* Its output is then validated against that same vocabulary server-side: a value the
  model returns is kept only if it genuinely exists (case-insensitively) and is echoed
  back in the database's own casing. A hallucinated material or a made-up location is
  dropped, never invented into a filter (the #362 acceptance criterion).
* Anything the model couldn't map to a real field degrades to free-text ``search``, and a
  reply we can't parse at all degrades to searching the raw query — the AI path never
  blocks the normal one.

The translation is a single strict-JSON completion (no tool calling), which keeps it fast
and workable even with a small local model.
"""

import json
import logging
import re

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from spoolman import ai
from spoolman.database import filament as filament_db
from spoolman.database import models
from spoolman.database import spool as spool_db
from spoolman.spoolintake import ExtractionParseError, parse_json_block

logger = logging.getLogger(__name__)

#: Spool fields a natural-language query is allowed to sort by (mapped verbatim onto the
#: list's sort model, which understands the computed keys too).
_ALLOWED_SORT_FIELDS = frozenset(
    {"remaining_weight", "used_weight", "first_used", "last_used", "registered", "location", "price"},
)

#: Cap the vocabulary handed to the model so a large library can't blow up the prompt.
_MAX_VOCAB = 80

#: Length of a valid 6-digit RGB hex colour (without '#').
_HEX_LEN = 6

_WEIGHT_BOUND_EN = re.compile(
    r"(?<!\w)(?<!not )(?P<direction>under|below|less than|at least|>=|<)\s*"
    r"(?P<quantity>\d{1,9}(?:\.\d{1,6})?)\s*(?P<unit>kg|kilograms?|g|grams?)\b",
    re.IGNORECASE,
)
_WEIGHT_BOUND_DE = re.compile(
    r"(?<!\w)(?<!nicht )(?P<direction>unter|weniger als|mindestens|>=|<)\s*"
    r"(?P<quantity>\d{1,9}(?:[.,]\d{1,6})?)\s*(?P<unit>kg|kilogramm|g|gramm)\b",
    re.IGNORECASE,
)


def _remaining_weight_constraint(query: str, locale: str) -> tuple[str, str | None]:
    pattern = _WEIGHT_BOUND_DE if locale.split("-", 1)[0].lower() == "de" else _WEIGHT_BOUND_EN
    minimum: float | None = None
    under: float | None = None
    for match in pattern.finditer(query):
        grams = float(match["quantity"].replace(",", ".")) * (1000 if match["unit"].lower().startswith("k") else 1)
        if match["direction"].lower() in {"at least", "mindestens", ">="}:
            minimum = max(grams, minimum) if minimum is not None else grams
        else:
            under = min(grams, under) if under is not None else grams
    if minimum is None and under is None:
        return query, None
    if minimum is not None and under is not None and minimum > under:
        return query, None
    residual = " ".join(pattern.sub("", query).split())
    if residual.casefold() in {"and", "und"}:
        residual = ""
    low = str(minimum) if minimum is not None else ""
    high = str(under) if under is not None else ""
    return residual, f"{low}:{high}"


#: The categorical query keys and the spool-list filter field each maps to.
_FIELD_MAP = {
    "material": "filament.material",
    "vendor": "filament.vendor.name",
    "location": "location",
    "lot_nr": "lot_nr",
}


def _prompt(query: str, vocab: dict[str, list[str]], locale: str) -> str:
    """Build the strict-JSON translation prompt, grounded on the real vocabulary."""

    def _list(values: list[str]) -> str:
        return json.dumps(values, ensure_ascii=False) if values else "(none on record)"

    return (
        "You translate a user's plain-language request into filters for a 3D-printing filament "
        "spool list. Answer with STRICT JSON only - no prose, no code fences.\n"
        f"User request (their language, locale {locale}): {query!r}\n\n"
        "Use a listed material/vendor/location/lot only when the user's request names it. "
        "Never substitute a different inventory value for an unknown one. Put unknown words "
        'in "search" instead.\n'
        f"materials: {_list(vocab['materials'])}\n"
        f"vendors: {_list(vocab['vendors'])}\n"
        f"locations: {_list(vocab['locations'])}\n"
        f"lot_numbers: {_list(vocab['lot_numbers'])}\n\n"
        "Output keys (use null when not applicable):\n"
        '  "material": array of materials from the list, or null\n'
        '  "vendor": array of vendors from the list, or null\n'
        '  "location": array of locations from the list, or null\n'
        '  "lot_nr": array of lot numbers from the list, or null\n'
        '  "color_hex": a 6-digit hex (no #) if a colour is described, e.g. black -> "000000", or null\n'
        '  "search": leftover free-text terms that are not covered above, or null\n'
        '  "sort": {"field": one of '
        f"{sorted(_ALLOWED_SORT_FIELDS)}, "
        '"direction": "asc" or "desc"}, or null\n'
        "Match list values case-insensitively but copy them exactly as written in the list."
    )


async def _vendor_names(db: AsyncSession) -> list[str]:
    rows = await db.execute(select(models.Vendor.name).distinct())
    return [name for (name,) in rows.all() if name]


async def _vocabulary(db: AsyncSession) -> dict[str, list[str]]:
    return {
        "materials": [value for value in await filament_db.find_materials(db=db) if value][:_MAX_VOCAB],
        "vendors": (await _vendor_names(db))[:_MAX_VOCAB],
        "locations": [value for value in await spool_db.find_locations(db=db) if value][:_MAX_VOCAB],
        "lot_numbers": [value for value in await spool_db.find_lot_numbers(db=db) if value][:_MAX_VOCAB],
    }


def _as_list(value: object) -> list[str]:
    """Coerce a model value (string or list) to a list of non-empty strings."""
    if isinstance(value, str):
        return [value] if value.strip() else []
    if isinstance(value, list):
        return [item for item in value if isinstance(item, str) and item.strip()]
    return []


def _ground(values: list[str], vocab: list[str], query: str) -> tuple[list[str], bool]:
    """Keep catalogue values directly named in the request and flag discarded suggestions."""
    lookup = {entry.casefold(): entry for entry in vocab}
    grounded: list[str] = []
    discarded = False
    for value in values:
        canonical = lookup.get(value.strip().casefold())
        if canonical is None:
            discarded = True
            continue
        label = re.escape(" ".join(canonical.casefold().split()))
        if not re.search(rf"(?<!\w){label}(?!\w)", query):
            discarded = True
            continue
        if canonical not in grounded:
            grounded.append(canonical)
    return grounded, discarded


def _valid_color_hex(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    cleaned = value.strip().lstrip("#").lower()
    return cleaned if len(cleaned) == _HEX_LEN and all(c in "0123456789abcdef" for c in cleaned) else None


def _valid_sort(value: object) -> dict | None:
    if not isinstance(value, dict):
        return None
    field = value.get("field")
    direction = str(value.get("direction", "asc")).lower()
    if field in _ALLOWED_SORT_FIELDS and direction in ("asc", "desc"):
        return {"field": field, "direction": direction}
    return None


def _empty(search: str | None = None) -> dict:
    return {"filters": [], "search": search, "color_hex": None, "sort": None}


def _validate(raw: dict, vocab: dict[str, list[str]], query: str) -> dict:
    """Turn a parsed model reply into a validated, grounded filter payload."""
    filters = []
    source = " ".join(query.casefold().split())
    rejected = False
    for key, field_name in _FIELD_MAP.items():
        grounded, discarded = _ground(_as_list(raw.get(key)), vocab[_vocab_key(key)], source)
        rejected |= discarded
        if grounded:
            filters.append({"field": field_name, "values": grounded})
    search = raw.get("search")
    residual = search.strip() if isinstance(search, str) else ""
    if rejected and not residual:
        residual = query
    return {
        "filters": filters,
        "search": residual or None,
        "color_hex": _valid_color_hex(raw.get("color_hex")),
        "sort": _valid_sort(raw.get("sort")),
    }


def _vocab_key(field: str) -> str:
    return {"material": "materials", "vendor": "vendors", "location": "locations", "lot_nr": "lot_numbers"}[field]


async def translate(db: AsyncSession, config: ai.AIConfig, query: str, *, locale: str = "en") -> dict:
    """Translate a free-text query into a validated spool-filter payload.

    Never raises on a provider or parse problem: an unparseable reply degrades to a plain
    free-text search over the original query, so the AI button can't break the search box.
    """
    query = query.strip()
    if not query:
        return _empty()
    query, weight_range = _remaining_weight_constraint(query, locale)
    if not query:
        return {**_empty(), "remaining_weight_range": weight_range}
    vocab = await _vocabulary(db)
    messages = [{"role": "user", "content": _prompt(query, vocab, locale)}]
    try:
        reply = await ai.chat_completion(config, messages, max_tokens=400)
        raw = parse_json_block(reply)
    except (ai.AIRequestError, ExtractionParseError):
        # Degrade to the normal free-text path rather than failing the request.
        result = _empty(search=query)
    else:
        result = _validate(raw, vocab, query)
    if weight_range is not None:
        result["remaining_weight_range"] = weight_range
    return result
