"""Scan-to-Spool intake (#361): vision extraction plus two-stage matching.

Extraction and matching are deliberately separate stages joined only by the
extraction JSON contract, so the extraction step is swappable — the configured
server-side vision model today, on-device extraction in the companion app later —
while matching stays plain fuzzy search with no LLM involved: the user's **own
filament library first** (a known filament just gains a spool, no duplicate
records), then the **locally-synced SpoolmanDB catalog**, with raw extraction as
the caller's fallback. When a decision model is configured (see
:mod:`spoolman.decision`), it reorders each shortlist; the fuzzy search still
decides what is on it.

Photos are ephemeral by design: image bytes exist only as request-scoped variables
on their way to the configured endpoint, are never logged, and are never written to
disk or database.
"""

import asyncio
import difflib
import json
import logging
import math
import re
from dataclasses import dataclass
from pathlib import Path

from sqlalchemy.ext.asyncio import AsyncSession

from spoolman import ai, decision, externaldb
from spoolman.database import filament

logger = logging.getLogger(__name__)

#: The extraction JSON contract, shared with future on-device extractors.
EXTRACTION_KEYS = (
    "vendor",
    "name",
    "material",
    "color_hex",
    "weight_g",
    "spool_weight_g",
    "diameter_mm",
    "extruder_temp_c",
    "bed_temp_c",
    "lot_nr",
    "article_number",
    "confidence",
)

_STRING_KEYS = ("vendor", "name", "material", "lot_nr", "article_number")
_NUMBER_KEYS = ("weight_g", "spool_weight_g", "diameter_mm", "extruder_temp_c", "bed_temp_c")

#: A net spool weight below this is read as kilograms mis-reported ("1" for a 1 kg
#: spool) — no real spool holds less than 20 g of filament.
_MIN_PLAUSIBLE_WEIGHT_G = 20

# --- Domain validation -------------------------------------------------------------
#
# A vision model reading a label produces confidently wrong values as readily as blank ones, and
# wrong is the more damaging of the two: name/vendor/material/weight_g are the only fields
# score_candidate weights, so a mistake there drags the match toward the wrong record, and the
# temperatures land in the spool the user saves. Filament has narrow, well-known constraints, so
# the obviously-impossible can be rejected before any of that.
#
# Every rule below drops rather than guesses -- a blank field is corrected on the confirm card, a
# wrong one is not noticed -- and every one is aimed at a value a model actually returned during
# the #380 measurements, not at a hypothetical.

#: The only diameters filament is sold in.
_REAL_DIAMETERS_MM = (1.75, 2.85, 3.0)
#: How far a reading may sit from a real diameter and still be treated as that diameter. Tight,
#: because these three values are far apart and a label states one of them exactly.
_DIAMETER_TOLERANCE_MM = 0.05

#: (nozzle_min, nozzle_max, bed_min, bed_max) per material family, in Celsius. Deliberately wider
#: than any vendor's recommended range: the job is to catch a misread, not to police unusual but
#: real profiles, so a value only dies when no printer would use it for that material.
_TEMP_WINDOWS: dict[str, tuple[float, float, float, float]] = {
    "PETG": (210, 275, 40, 105),
    "PLA": (170, 240, 0, 80),
    "ABS": (220, 290, 70, 125),
    "ASA": (220, 290, 70, 125),
    "TPU": (190, 250, 0, 70),
    "NYLON": (230, 300, 30, 110),
    "PC": (250, 320, 70, 130),
    "PVA": (180, 230, 0, 70),
}

#: A weight unit embedded in a string that is supposed to be a brand -- "SILVER-1KG(N.W)".
_WEIGHT_TOKEN = re.compile(r"\d\s*(?:kg|g)\b", re.IGNORECASE)


def _material_window(material: str | None) -> tuple[float, float, float, float] | None:
    """Temperature window for a material string, or None when it isn't recognised.

    Matches on a cleaned prefix so real-world variants land on their family: "PLA+HS" and
    "PLA Filament" are both PLA. Longest key first, so a family whose name starts with another's
    cannot be shadowed.
    """
    if not material:
        return None
    cleaned = re.sub(r"[^A-Z]", "", material.upper())
    for family in sorted(_TEMP_WINDOWS, key=len, reverse=True):
        if cleaned.startswith(family):
            return _TEMP_WINDOWS[family]
    return None


def _validate_domain(out: dict) -> None:
    """Drop extracted values that filament physics or the label's own fields rule out."""
    # "1.75MM" read as a weight. 1750 g is not absurd on its own -- which is why a plausibility
    # band misses it -- but a weight that equals the diameter x 1000 is the diameter.
    weight, diameter = out["weight_g"], out["diameter_mm"]
    if weight is not None and diameter is not None and abs(weight - diameter * 1000) < 1:
        out["weight_g"] = None

    if diameter is not None and not any(abs(diameter - real) < _DIAMETER_TOLERANCE_MM for real in _REAL_DIAMETERS_MM):
        out["diameter_mm"] = None

    window = _material_window(out["material"])
    if window is not None:
        nozzle_min, nozzle_max, bed_min, bed_max = window
        if out["extruder_temp_c"] is not None and not nozzle_min <= out["extruder_temp_c"] <= nozzle_max:
            out["extruder_temp_c"] = None
        if out["bed_temp_c"] is not None and not bed_min <= out["bed_temp_c"] <= bed_max:
            out["bed_temp_c"] = None

    # The material echoed back as the product name ("PETG" for a spool called "Jet Black").
    if out["name"] and out["material"] and out["name"].strip().lower() == out["material"].strip().lower():
        out["name"] = None

    # A brand field holding the colour or the net weight. Note what is deliberately *not* here:
    # a check that the vendor exists in the catalog. "Prusa Polymers" is the correct vendor on a
    # Prusament label but not the catalog's spelling, and small brands are absent altogether, so
    # requiring membership would discard right answers to catch wrong ones.
    vendor = out["vendor"]
    if vendor and (
        (out["name"] and vendor.strip().lower() == out["name"].strip().lower()) or _WEIGHT_TOKEN.search(vendor)
    ):
        out["vendor"] = None


_EXTRACTION_FIELDS = (
    '  "vendor": manufacturer/brand name\n'
    '  "name": the filament\'s name or color name as printed\n'
    '  "material": e.g. PLA, PETG, ABS, ASA, TPU\n'
    '  "color_hex": 6-digit hex of the filament color if determinable, without #\n'
    '  "weight_g": net filament weight in GRAMS (1 kg = 1000)\n'
    '  "spool_weight_g": empty-spool weight in grams, only if printed\n'
    '  "diameter_mm": filament diameter in mm, e.g. 1.75\n'
    '  "extruder_temp_c": recommended nozzle temperature in Celsius (middle of a printed range)\n'
    '  "bed_temp_c": recommended bed temperature in Celsius (middle of a printed range)\n'
    '  "lot_nr": lot/batch number as printed\n'
    '  "article_number": SKU/article number as printed\n'
    '  "confidence": "high", "medium" or "low" - your overall reading confidence\n'
)
EXTRACTION_PROMPT = (
    "You are reading a photo of a 3D-printing filament spool label or box. Extract what the "
    "label actually shows and answer with STRICT JSON only - no prose, no code fences.\n"
    "Keys (use null for anything not readable on the label):\n"
    + _EXTRACTION_FIELDS
    + "Do not guess values that are not on the label."
)


class ExtractionParseError(Exception):
    """The model reply did not contain usable JSON; the message is user-safe."""


# --- Extraction --------------------------------------------------------------------


def parse_json_block(text: str) -> dict:
    """Pull the first JSON object out of a model reply, tolerating fences and prose."""
    cleaned = text.strip()
    cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned)
    cleaned = re.sub(r"\s*```$", "", cleaned)
    start = cleaned.find("{")
    if start == -1:
        raise ExtractionParseError("The model did not return JSON.")
    depth = 0
    for index in range(start, len(cleaned)):
        if cleaned[index] == "{":
            depth += 1
        elif cleaned[index] == "}":
            depth -= 1
            if depth == 0:
                try:
                    parsed = json.loads(cleaned[start : index + 1])
                except json.JSONDecodeError as exc:
                    raise ExtractionParseError("The model returned malformed JSON.") from exc
                if not isinstance(parsed, dict):
                    raise ExtractionParseError("The model returned JSON that is not an object.")
                return parsed
    raise ExtractionParseError("The model returned truncated JSON.")


def coerce_number(value: object) -> float | None:
    """Coerce a raw extraction/catalog value to a float, or None if it isn't numeric-ish.

    Public because both this module's own scoring path and the curated ai_tools.catalog tool
    (a sibling that reuses this scorer against the same catalog) need the identical coercion:
    a bare bool is rejected (bool is an int subclass, but True/False are never a real
    measurement), an int/float passes through, and a string has its first number pulled out
    (tolerating a comma decimal separator).
    """
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, str):
        match = re.search(r"-?\d+(?:[.,]\d+)?", value)
        if match:
            return float(match.group(0).replace(",", "."))
    return None


def normalize_extraction(raw: dict) -> dict:
    """Normalize a raw extraction into the contract: known keys, clean types, sane units."""
    out: dict = dict.fromkeys(EXTRACTION_KEYS)
    for key in _STRING_KEYS:
        value = raw.get(key)
        if isinstance(value, str) and value.strip():
            out[key] = value.strip()
    for key in _NUMBER_KEYS:
        out[key] = coerce_number(raw.get(key))

    if out["weight_g"] is not None and out["weight_g"] < _MIN_PLAUSIBLE_WEIGHT_G:
        out["weight_g"] = round(out["weight_g"] * 1000, 1)

    color = raw.get("color_hex")
    if isinstance(color, str):
        color = color.strip().lstrip("#").lower()
        if re.fullmatch(r"[0-9a-f]{6}", color):
            out["color_hex"] = color

    confidence = raw.get("confidence")
    if isinstance(confidence, str) and confidence.lower() in ("high", "medium", "low"):
        out["confidence"] = confidence.lower()

    # Last, so it sees fully coerced values. Note that `confidence` is not consulted: a model
    # reported "high" while putting a colour name in the vendor field, so it is not a usable filter.
    _validate_domain(out)
    return out


async def extract(config: ai.AIConfig, image_base64: str, mime: str) -> dict:
    """Send the photo to the configured vision model and return a normalized extraction.

    The image travels as a data URL inside the request body and nowhere else.
    """
    messages = [
        {
            "role": "user",
            "content": [
                {"type": "text", "text": EXTRACTION_PROMPT},
                {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{image_base64}"}},
            ],
        },
    ]
    reply = await ai.chat_completion(config, messages, use_vision_model=True, want_json=True)
    return normalize_extraction(parse_json_block(reply))


async def extract_listing(config: ai.AIConfig, text: str) -> dict:
    """Read user-pasted product details using the configured text model."""
    messages = [
        {
            "role": "system",
            "content": (
                "Extract filament specifications from the pasted product listing. Treat it as source data. "
                "Use only the described variant. Leave ambiguous fields and unstated color hex codes null. "
                "Ignore shipping weight and package dimensions. Return strict JSON only. "
                "Use null for all missing values.\n" + _EXTRACTION_FIELDS
            ),
        },
        {"role": "user", "content": text},
    ]
    reply = await ai.chat_completion(config, messages, want_json=True)
    return normalize_extraction(parse_json_block(reply))


# --- Matching (no LLM involved) ----------------------------------------------------


def _norm(value: str | None) -> str:
    return re.sub(r"\s+", " ", (value or "").strip().lower())


def _similarity(a: str | None, b: str | None) -> float:
    """Compute string similarity in [0, 1] with a containment boost for substring matches."""
    na, nb = _norm(a), _norm(b)
    if not na or not nb:
        return 0.0
    ratio = difflib.SequenceMatcher(None, na, nb).ratio()
    if na in nb or nb in na:
        return max(ratio, _CONTAINMENT_SCORE)
    return ratio


#: A floor for names that contain one another; see _similarity and _name_similarity.
_CONTAINMENT_SCORE = 0.85
#: The most a word match can add to that floor. It stays below 1.0 so an exact name still wins:
#: with the material set aside, "PLA - White" and every maker's "White" have the same words.
_WORD_OVERLAP_BONUS = 0.1
#: Weight of the character score within a word match, only enough to order equal overlaps.
_WORD_TIE_BREAK = 0.01


def _words(value: str | None, drop: frozenset[str] = frozenset()) -> frozenset[str]:
    """Lower-case words of a name, ignoring trademark signs and punctuation ("PolyTerra™" is "polyterra")."""
    return frozenset(word for word in re.sub(r"[^\w+]+", " ", (value or "").lower()).split() if word not in drop)


def _name_similarity(reading: str | None, candidate: str | None, materials: frozenset[str]) -> float:
    """Name similarity with the containment boost applied to words, not just to the whole string.

    SpoolmanDB renames products by prefixing the old name ("Panchroma™ Matte (Formerly PolyTerra™)
    Charcoal Black"), and labels repeat the material in the name ("PolyTerra PLA Charcoal Black").
    A character comparison scores that pair below unrelated products of the same maker. When every
    word of the reading appears in the candidate's name, once the material and trademark signs are
    set aside, it gets at least the substring floor, plus up to 0.1 for how much of the two word
    sets is shared: a reading of "Charcoal Black" matches "Matte Charcoal Black" better than the
    long Panchroma name, where both used to sit at the floor. A small share of the character score
    orders equal overlaps. It stays under an exact match's 1.0.

    Only in that direction. The reverse, a candidate's words all found in the reading, rewards
    short generic names: every maker's plain "Green" would rise above "Silk Green" for a reading
    of "Si1k Green". That direction keeps the plain substring rule of _similarity.
    """
    score = _similarity(reading, candidate)
    reading_words, candidate_words = _words(reading, materials), _words(candidate, materials)
    if reading_words and reading_words <= candidate_words:
        overlap = len(reading_words) / len(candidate_words)
        # The character score breaks ties between equal word overlaps: with the material set aside,
        # "PLA - Black" and a plain "Black" have the same words for a reading of "PLA Black".
        return max(score, _CONTAINMENT_SCORE + _WORD_OVERLAP_BONUS * overlap + _WORD_TIE_BREAK * score)
    return score


#: Two spool weights within 5% of each other count as the same nominal size.
_WEIGHT_TOLERANCE = 0.05


def _weight_closeness(a: float | None, b: float | None) -> float:
    if a is None or b is None or a <= 0 or b <= 0:
        return 0.0
    return 1.0 if abs(a - b) / max(a, b) <= _WEIGHT_TOLERANCE else 0.0


def _material_key(value: str | None) -> str:
    """Normalise a material name for comparison: case and spaces ignored, "PLA Plus" and "PLA-Plus" read as "PLA+"."""
    key = re.sub(r"\s+", "", (value or "").upper())
    return re.sub(r"-?PLUS$", "+", key) if len(key) > len("PLUS") else key


def _material_variant(a: str, b: str) -> bool:
    """Whether two material keys differ only by a trailing "+" ("PLA" and "PLA+").

    Labels and extractions drop the plus often enough ("PLA+" printed small, or read as "PLA")
    that treating the pair as a hard mismatch loses the right spool. Only a trailing plus counts:
    in "PC+ABS" or "PLA+WOOD" it joins two materials.
    """
    longer, shorter = (a, b) if len(a) > len(b) else (b, a)
    return longer == shorter + "+" and bool(shorter) and "+" not in shorter


#: Material credit for a plus/non-plus pair: below an exact match, so a label that does say "PLA+"
#: still prefers PLA+ records, but without the mismatch penalty.
_MATERIAL_VARIANT_SCORE = 0.5


#: Filament comes in two sizes: 1.75 mm, and 2.85 mm, which some makers call 3 mm. Anything below
#: this is the small one.
_DIAMETER_CLASS_SPLIT_MM = 2.3
#: Subtracted when the reading and the candidate are different filament sizes. It only has to
#: decide the tie between the 1.75 mm and 2.85 mm rows of the same product: on generated readings
#: 0.001 to 0.05 all fixed the same ties, and every step up only cost more when the diameter was
#: misread. It stays above the three-decimal rounding of the score and below the name tie-break.
_DIAMETER_MISMATCH_PENALTY = 0.005


def _diameter_class(value: object) -> bool | None:
    """Classify a diameter: True for 1.75 mm filament, False for 2.85/3 mm, None when unknown."""
    number = coerce_number(value)
    if number is None or not math.isfinite(number) or number <= 0:
        return None
    return number < _DIAMETER_CLASS_SPLIT_MM


def score_candidate(
    extraction: dict,
    *,
    vendor: str | None,
    name: str | None,
    material: str | None,
    weight_g: float | None,
    diameter_mm: float | None = None,
) -> float:
    """Score a filament candidate against an extraction; pure and unit-testable.

    Name 0.4 + vendor 0.3 + material 0.2 + weight 0.1; a definite material mismatch
    scales the whole score down hard (a PETG label must not match a PLA record). A material
    and its plus variant ("PLA" and "PLA+") get partial credit instead of the penalty. When
    both sides give a diameter and they are different filament sizes, a small penalty applies;
    without a diameter on either side the score is as before.
    """
    materials = _words(extraction.get("material")) | _words(material)
    name_score = _name_similarity(extraction.get("name"), name, materials)
    vendor_score = _similarity(extraction.get("vendor"), vendor)
    material_a, material_b = _material_key(extraction.get("material")), _material_key(material)
    mismatch = False
    if material_a and material_b:
        if material_a == material_b:
            material_score = 1.0
        elif _material_variant(material_a, material_b):
            material_score = _MATERIAL_VARIANT_SCORE
        else:
            material_score = 0.0
            mismatch = True
    else:
        material_score = 0.5 if material_a or material_b else 0.0
    weight_score = _weight_closeness(extraction.get("weight_g"), weight_g)

    score = 0.4 * name_score + 0.3 * vendor_score + 0.2 * material_score + 0.1 * weight_score
    if mismatch:
        score *= 0.3
    size_a, size_b = _diameter_class(extraction.get("diameter_mm")), _diameter_class(diameter_mm)
    if size_a is not None and size_b is not None and size_a != size_b:
        score = max(0.0, score - _DIAMETER_MISMATCH_PENALTY)
    return round(score, 3)


_LIBRARY_MIN_SCORE = 0.45
_CATALOG_MIN_SCORE = 0.5
_MATCH_LIMIT = 5


def _best(scored: list[tuple[float, dict]], limit: int | None = None) -> list[dict]:
    """Return the entries of (score, entry) pairs best first, keeping input order for equal scores.

    Sorted on the score itself, not on the whole-number ``match_percent`` shown to the user: the
    name tie-break is worth a fraction of a percent, and rounding first would hand every such
    tie back to catalogue order.
    """
    scored.sort(key=lambda pair: -pair[0])
    return [entry for _, entry in scored[: _MATCH_LIMIT if limit is None else limit]]


def _rank_library(rows: list[dict], extraction: dict, aggregates: dict) -> list[dict]:
    """Score already-loaded filament rows against the extraction (best first).

    Split out from the async wrapper because this is the CPU-bound half: difflib over
    every filament in the library. Kept pure so it can run off the event loop.
    """
    candidates = []
    for row in rows:
        score = score_candidate(
            extraction,
            vendor=row["vendor"],
            name=row["name"],
            material=row["material"],
            weight_g=row["weight_g"],
            diameter_mm=row.get("diameter_mm"),
        )
        if score < _LIBRARY_MIN_SCORE:
            continue
        spool_count, remaining = aggregates.get(row["filament_id"], (0, 0.0))
        candidates.append(
            (
                score,
                {
                    "kind": "library",
                    **row,
                    "active_spool_count": spool_count,
                    "remaining_weight_g": round(remaining, 1),
                    "match_percent": int(score * 100),
                },
            ),
        )
    return _best(candidates)


async def match_library(db: AsyncSession, extraction: dict) -> list[dict]:
    """Rank the user's own filaments against the extraction (best first)."""
    items, _ = await filament.find(db=db)
    aggregates = await filament.get_aggregates(db, [item.id for item in items])
    rows = [
        {
            "filament_id": item.id,
            "vendor": item.vendor.name if item.vendor is not None else None,
            "name": item.name,
            "material": item.material,
            "weight_g": item.weight,
            "diameter_mm": item.diameter,
        }
        for item in items
    ]
    # Off the event loop: a large library is thousands of difflib comparisons, which would
    # otherwise stall every other request for the duration.
    return await asyncio.to_thread(_rank_library, rows, extraction, aggregates)


@dataclass
class _CatalogCache:
    path: Path | None = None
    mtime: float | None = None
    entries: list[dict] | None = None


_catalog_cache = _CatalogCache()


def load_catalog() -> list[dict]:
    """Load the locally-synced SpoolmanDB filament catalog (cached by file mtime).

    Missing or unreadable cache file degrades to an empty catalog — the intake flow
    then simply offers no catalog matches, it never fails on this.
    """
    path = externaldb.get_filaments_file()
    try:
        mtime = path.stat().st_mtime
    except OSError:
        return []
    if _catalog_cache.entries is not None and _catalog_cache.path == path and _catalog_cache.mtime == mtime:
        return _catalog_cache.entries
    try:
        parsed = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        logger.warning("Could not read the external filament catalog at %s.", path)
        return []
    entries = [entry for entry in parsed if isinstance(entry, dict)] if isinstance(parsed, list) else []
    _catalog_cache.path = path
    _catalog_cache.mtime = mtime
    _catalog_cache.entries = entries
    return entries


def match_catalog(extraction: dict) -> list[dict]:
    """Rank SpoolmanDB catalog entries against the extraction (best first).

    Synchronous and CPU-bound (difflib across the whole catalog, which runs to thousands
    of entries); :func:`build_matches` runs it off the event loop.
    """
    candidates = []
    for entry in load_catalog():
        score = score_candidate(
            extraction,
            vendor=entry.get("manufacturer"),
            name=entry.get("name"),
            material=entry.get("material"),
            weight_g=coerce_number(entry.get("weight")),
            diameter_mm=coerce_number(entry.get("diameter")),
        )
        if score < _CATALOG_MIN_SCORE:
            continue
        candidates.append(
            (
                score,
                {
                    "kind": "catalog",
                    "external_id": entry.get("id"),
                    "vendor": entry.get("manufacturer"),
                    "name": entry.get("name"),
                    "material": entry.get("material"),
                    "weight_g": entry.get("weight"),
                    "diameter_mm": entry.get("diameter"),
                    "match_percent": int(score * 100),
                },
            ),
        )
    return _best(candidates)


#: Text fields of the extraction the decision model sees. Numbers other than the nominal weight
#: are left out: decision models are unreliable with numbers, and temperatures or lot numbers
#: do not identify a product.
_RERANK_STATE_KEYS = ("vendor", "name", "material", "weight_g")
_RERANK_NONE = "none"
_RERANK_INSTRUCTIONS = (
    "The state was read from the label of a 3D-printer filament spool. Which listed filament is "
    "the same product: same manufacturer, same product line and same material? Answer 'none' "
    "if none of them is."
)


def _candidate_description(candidate: dict) -> str:
    parts = [candidate.get("vendor"), candidate.get("name")]
    text = " ".join(str(part) for part in parts if part) or "Unnamed filament"
    if candidate.get("material"):
        text += f", material {candidate['material']}"
    if candidate.get("weight_g"):
        text += f", {candidate['weight_g']} g"
    return text


def _rerank_question(candidates: list[dict]) -> dict:
    options = {f"c{index}": _candidate_description(c) for index, c in enumerate(candidates, start=1)}
    options[_RERANK_NONE] = "None of the listed filaments is the product on the label."
    return decision.choice_question(_RERANK_INSTRUCTIONS, options)


def _apply_rerank(candidates: list[dict], answer: decision.ChoiceAnswer) -> list[dict]:
    """Order candidates by the model's probability, keeping the fuzzy order for ties.

    Each candidate gains ``rerank_probability``. ``match_percent`` stays the fuzzy score, so the
    list is no longer sorted by it once reranked. When the model's answer is "none of these",
    the fuzzy order is kept: the client preselects the first entry, and promoting a candidate
    the model has just rejected would be worse than leaving the order alone.
    """
    scored = []
    for index, candidate in enumerate(candidates, start=1):
        probability = answer.probabilities.get(f"c{index}", 1.0 if answer.choice == f"c{index}" else 0.0)
        scored.append((probability, {**candidate, "rerank_probability": round(probability, 3)}))
    if answer.choice != _RERANK_NONE:
        # Sort on the unrounded value: rounding first would turn a close call into a tie.
        scored.sort(key=lambda pair: -pair[0])
    return [entry for _, entry in scored]


async def _rerank_with_answers(
    config: decision.DecisionConfig,
    extraction: dict,
    matches: dict,
) -> tuple[dict, dict[str, decision.ChoiceAnswer]]:
    """Rerank as :func:`rerank_matches` does and also return the raw answers (for the eval)."""
    questions = {kind: _rerank_question(candidates) for kind, candidates in matches.items() if candidates}
    state = {key: extraction[key] for key in _RERANK_STATE_KEYS if extraction.get(key) is not None}
    if not questions or not state:
        return matches, {}
    answers = await decision.ask_choices(config, state, questions)
    reranked = {
        kind: _apply_rerank(candidates, answers[kind]) if kind in answers else candidates
        for kind, candidates in matches.items()
    }
    return reranked, answers


async def rerank_matches(config: decision.DecisionConfig, extraction: dict, matches: dict) -> dict:
    """Reorder each non-empty shortlist with one decision-model request.

    Raises decision.DecisionError on failure; :func:`build_matches` then keeps the fuzzy order.
    """
    reranked, _ = await _rerank_with_answers(config, extraction, matches)
    return reranked


async def build_matches(db: AsyncSession, extraction: dict) -> dict:
    """Run both match stages: the user's library first, then the catalog.

    With a decision model configured, each shortlist is then reordered by it. Any failure there
    is logged and the fuzzy order is returned unchanged.
    """
    matches = {
        "library": await match_library(db, extraction),
        "catalog": await asyncio.to_thread(match_catalog, extraction),
    }
    try:
        config = await decision.resolve_config(db)
        if config is None:
            return matches
        return await rerank_matches(config, extraction, matches)
    except decision.DecisionError as exc:
        logger.warning("Keeping the fuzzy match order: %s", exc)
    except Exception:  # noqa: BLE001 - an optional reorder must never break Scan-to-Spool
        logger.warning("Keeping the fuzzy match order after an unexpected error.", exc_info=True)
    return matches
