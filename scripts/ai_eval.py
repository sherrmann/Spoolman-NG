"""Tool-selection eval for the curated agent layer.

Growing the tool surface trades reach for tool-selection accuracy on small local models, and
Spoolman's whole AI premise is "point it at your own Ollama". This turns that trade into a
number: each fixture prompt is sent with the real tool schemas, and we check which tool the
model reached for. It needs a live endpoint, so it is not part of CI — run it before a release
and whenever the tool set changes.

    poe ai-eval --min-accuracy 0.8
"""

# ruff: noqa: T201  (this is a CLI report; print is the point)

import argparse
import asyncio
import json
import os
import re
import sys
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path

# Run directly as `python scripts/ai_eval.py` (poe's invocation, and the documented one) rather
# than as an installed package: CPython puts the *script's* directory on sys.path[0], not the
# repo root, and spoolman is not pip-installed here — so the repo root has to be added by hand
# before the local-package import below can resolve.
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from spoolman import ai, ai_tools, aichat, spoolintake
from spoolman.ai_tools.base import ToolError, arg_bool, arg_limit, clean_str
from spoolman.ai_tools.catalog import MIN_SCORE, build_extraction, entry_row
from spoolman.ai_tools.orders import parse_lines
from spoolman.database.utils import split_filter_values

CASES_PATH = Path(__file__).with_name("ai_eval_cases.json")

#: The eval must measure what the product actually ships: a writer-capable admin, English UI
#: locale (the fixtures are all English prompts), no page context (a fixture is asked cold, not
#: from a page that already narrows the intent). Building this from aichat._system_prompt itself,
#: rather than a hand-written one-liner, means a prompt change (e.g. new disambiguation guidance)
#: is automatically measured here too instead of silently drifting out of what's actually tested.
_EVAL_SYSTEM_PROMPT = aichat._system_prompt(context=None, locale="en", can_write=True)  # noqa: SLF001

#: How much of a stalled turn-two reply to print. Long enough to show whether the model asked a
#: question, refused, or merely narrated the lookup result; short enough to keep the report scannable.
_PROSE_EXCERPT = 160

#: Value returned in the confusion table / "called" slot when the model made no tool call,
#: called something unknown, or the request itself failed.
NO_CALL = "<none>"


#: Mirrors spoolman.ai_tools.base.arg_bool's accepted strings exactly, so a value this eval
#: scores as a boolean match is one the real tool would also have accepted.
_TRUE_STRINGS = ("true", "yes", "1")
_FALSE_STRINGS = ("false", "no", "0", "")


def _coerce_bool(value: object) -> bool | None:
    """Best-effort read of a model's boolean-ish value; None when it isn't recognizably one.

    ``bool(value)`` is not this: ``bool("nope")`` and ``bool("false")`` are both ``True``, since
    any non-empty string is truthy in Python regardless of its content. That would score a
    garbage string as a match against ``want=True`` and a *correct* ``"false"`` as a mismatch
    against ``want=False`` -- exactly backwards. None (not a recognized bool at all) matches
    neither True nor False, so an unrecognized value is always scored as a mismatch rather than
    passing by accident.
    """
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        lowered = value.strip().lower()
        if lowered in _TRUE_STRINGS:
            return True
        if lowered in _FALSE_STRINGS:
            return False
    return None


def _value_matches(want: object, got: object) -> bool:  # noqa: PLR0911
    """Whether one expected argument value plausibly matches what the model sent.

    Defensive against exactly the failure modes a small local model produces: a numeric-looking
    expectation compared against a non-numeric or missing value must not raise, it must fail the
    match. Lists and dictionaries recurse with the same partial-match semantics as
    ``_args_match``. Complete order fixtures instead use the production line parser.
    """
    if isinstance(want, str):
        return str(want).strip().lower() in str(got).strip().lower()
    if isinstance(want, bool):
        return _coerce_bool(got) is want
    if isinstance(want, (int, float)):
        try:
            return float(got) == float(want)
        except (TypeError, ValueError):
            # The model emitted something non-numeric ("twenty" instead of 20): a mismatch, not
            # a crash.
            return False
    if isinstance(want, list):
        return (
            isinstance(got, list)
            and len(got) == len(want)
            and all(_value_matches(w_item, g_item) for w_item, g_item in zip(want, got, strict=True))
        )
    if isinstance(want, dict):
        return isinstance(got, dict) and _args_match(want, got)
    return got == want


def _order_lines(args: dict) -> Counter:
    """Compare complete lines as a multiset. A price belongs to its own filament and quantity."""
    lines = parse_lines(args)
    for raw in args["lines"]:
        if raw.keys() - {"filament_id", "quantity", "price_per_unit"}:
            raise ToolError("Unexpected line field.")
        # arg_int would silently truncate a fractional JSON number.
        for key in ("filament_id", "quantity"):
            value = raw.get(key)
            if isinstance(value, float) and not value.is_integer():
                raise ToolError("Fractional ID or quantity.")
    return Counter((line["filament_id"], line["quantity"], line["price_per_unit"]) for line in lines)


def _order_matches(expected: dict, actual: dict) -> bool:
    """Orders have a complete fixture. Even a correct cart with an invented shop is wrong."""
    fields = {"shop", "order_number", "ordered_at", "comment"}
    if actual.keys() - fields - {"lines"}:
        return False
    for key in fields:
        value = actual.get(key)
        if value is not None and not isinstance(value, str):
            return False
        got = clean_str(value) or ""
        want = clean_str(expected.get(key)) or ""
        if key == "shop":
            got, want = got.casefold(), want.casefold()
        if got != want:
            return False
    try:
        return _order_lines(actual) == _order_lines(expected)
    except (ToolError, OverflowError):
        return False


def _args_match(expected: dict, actual: dict) -> bool:
    """Match complete orders strictly and other tools by the subset named in the fixture."""
    if "lines" in expected:
        return _order_matches(expected, actual)
    return all(key in actual and _value_matches(want, actual[key]) for key, want in expected.items())


#: Argument names the tool schemas define as enums. A model picking a valid enum member is
#: choosing from a menu we gave it, not inventing anything, so these are exempt below.
_ENUM_ARG_NAMES = {
    name
    for schema in ai_tools.tool_schemas(can_write=True)
    for name, spec in schema.get("function", {}).get("parameters", {}).get("properties", {}).items()
    if isinstance(spec, dict) and "enum" in spec
}

#: Values a model legitimately *derives* rather than reads: a date range computed from "last
#: month", a hex code from a colour word. Neither can appear in the prompt verbatim, and flagging
#: them buries the real fabrications in noise.
_DERIVED_VALUE = re.compile(r"^(?:\d{4}-\d{2}-\d{2}|#?[0-9a-fA-F]{6})")


def _invented_args(prompt: str, args: dict) -> list[str]:
    """Names of string arguments whose value appears nowhere in the prompt.

    `_args_match` only asks whether the *expected* arguments are present, so a call carrying the
    right ones plus fabricated extras scores as a clean pass. Observed: "Record an order of 2x
    filament 6 at 19.50 each" produced the correct lines alongside an invented shop, order number,
    date and comment -- and dropped the 19.50 that really was in the prompt. Creating an order
    attributed to a shop the user never named is worse than calling the wrong tool, because it
    looks right.

    Deliberately narrow. Only free-text values are judged: a string the user never typed cannot
    have come from them. Numbers are excluded (defaults and unit conversions legitimately produce
    values absent from the prompt) and so are booleans, and nested structures are left alone.
    """
    haystack = re.sub(r"[^a-z0-9]", "", prompt.lower())
    return [
        key
        for key, value in args.items()
        if isinstance(value, str)
        and value.strip()
        and key not in _ENUM_ARG_NAMES
        and not _DERIVED_VALUE.match(value.strip())
        and re.sub(r"[^a-z0-9]", "", value.lower()) not in haystack
    ]


def _parse_tool_arguments(raw: object) -> dict:
    """Best-effort decode of a tool call's ``arguments`` payload into a dict.

    Small local models occasionally emit malformed JSON (unquoted keys, trailing commas, a bare
    string) in tool-call arguments — that is a real thing this harness exists to catch, not a
    reason for the whole 50+ case run to crash on case 12. Anything that doesn't decode to a
    dict is treated as "no usable arguments" rather than propagating the exception.
    """
    if isinstance(raw, dict):
        return raw
    if not isinstance(raw, str) or not raw.strip():
        return {}
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return {}
    return parsed if isinstance(parsed, dict) else {}


#: Synthetic tool results for a legitimate precursor call, each chosen to leave exactly one
#: sensible next step. The empty lists are load-bearing: returning an *existing* vendor would make
#: "don't create it" the correct behaviour, and the fixtures expect a create — turn two would then
#: measure nothing. catalog_lookup returns the density/diameter the system prompt forbids inventing,
#: which is what unblocks create_filament.
_PRECURSOR_RESULTS = {
    "find_vendors": {"vendors": [], "total": 0},
    "find_locations": {"locations": [], "total": 0},
    "find_spools": {"spools": [{"id": 1, "filament_id": 1, "remaining_weight": 500}], "total": 1},
    "find_orders": {"orders": [{"id": 1, "status": "ordered"}], "total": 1},
}


def _order_filaments(case: dict, args: dict) -> dict:
    """Search a small stock of unnamed filaments without leaking unrelated IDs."""
    # find_filaments searches the ID as text. "filament 2" is a name search, not an ID
    # lookup. No vendor or material has been specified for any of these filaments.
    query = clean_str(args.get("query"))
    ids = dict.fromkeys(line["filament_id"] for line in case["args"]["lines"])
    try:
        limit = arg_limit(args)
        low_stock = arg_bool(args, "low_stock_only")
    except (ToolError, OverflowError) as error:
        return {"error": str(error)}
    rows = []
    supported = ai_tools.READ_TOOLS["find_filaments"].parameters["properties"]
    if query and not (args.keys() - supported.keys() or args.get("vendor") or args.get("material") or low_stock):
        terms = split_filter_values(query)
        for filament_id in ids:
            if str(filament_id) not in terms and f'"{filament_id}"' not in terms:
                continue
            rows.append(
                {
                    "id": filament_id,
                    "name": None,
                    "vendor": None,
                    "material": None,
                    "color_hex": None,
                    "total_remaining_weight_g": 500.0,
                    "active_spool_count": 1,
                    "low_stock": False,
                    "low_stock_threshold_g": 200.0,
                    "reserve_count": None,
                    "on_order": False,
                }
            )
    return {"count": len(rows), "returned": min(len(rows), limit), "filaments": rows[:limit]}


def _precursor_result(tool: str, case: dict, arguments: dict | None = None) -> str:
    """Use production result shapes for the synthetic matches in this fixture."""
    if tool == "find_filaments" and case.get("tool") == "create_order":
        return json.dumps(_order_filaments(case, arguments or {}))
    if tool == "catalog_lookup":
        entry = case.get("catalog_entry")
        try:
            extraction = build_extraction(arguments or {})
        except ToolError as error:
            return json.dumps({"error": str(error)})
        matches = []
        if entry:
            score = spoolintake.score_candidate(
                extraction,
                vendor=entry.get("manufacturer"),
                name=entry.get("name"),
                material=entry.get("material"),
                weight_g=spoolintake.coerce_number(entry.get("weight")),
                diameter_mm=spoolintake.coerce_number(entry.get("diameter")),
            )
            if score >= MIN_SCORE:
                matches.append(entry_row(entry, score=score))
        return json.dumps({"count": len(matches), "matches": matches})
    return json.dumps(_PRECURSOR_RESULTS.get(tool, {}))


@dataclass
class CaseOutcome:
    """How one fixture went.

    ``direct`` and ``completed`` are deliberately separate. The system prompt tells the model to
    look before it writes; a model that follows that instruction is not wrong, it just did not go
    straight there. Collapsing both into one number scores instructed behaviour as failure and
    ranks careful models below eager ones.
    """

    direct: bool
    completed: bool
    args_ok: bool
    called: str
    #: Names of arguments that appear nowhere in the prompt. Complete order fixtures can
    #: also identify invented dates and prices that the generic text check cannot judge.
    invented: list[str] = field(default_factory=list)
    #: What the model said instead of finishing, after a precursor call handed it everything it
    #: asked for (#387). Without this the two ways of failing turn two -- answering in prose, and
    #: calling some other tool -- are indistinguishable in the report, which shows only the
    #: precursor's name either way. Set only when the second turn did not complete.
    stalled_prose: str | None = None


def _first_call(assistant: dict) -> tuple[str, dict]:
    """Name and parsed arguments of the assistant's first tool call, or (NO_CALL, {}).

    Most fixtures score the first call. Orders also check for unintended parallel writes.
    """
    calls = assistant.get("tool_calls") or []
    if not calls:
        return NO_CALL, {}
    function = calls[0].get("function", {})
    return function.get("name") or NO_CALL, _parse_tool_arguments(function.get("arguments"))


def _score_target(case: dict, assistant: dict, parsed: dict, *, precursor: str | None = None) -> CaseOutcome:
    """Score the intended tool identically whether called directly or after a lookup."""
    expected = case.get("args", {})
    called = case["tool"] if precursor is None else f"{precursor} -> {case['tool']}"
    args_ok = _args_match(expected, parsed)
    invented = _invented_args(case["prompt"], parsed)
    if case["tool"] == "create_order":
        # These fixtures specify the whole transaction. Do not let extra writes, invented
        # metadata or zero prices for unknown amounts count towards the completion gate.
        for key in ("shop", "order_number", "ordered_at", "comment"):
            if key not in expected and clean_str(parsed.get(key)) and key not in invented:
                invented.append(key)
        lines = parsed.get("lines")
        if (
            isinstance(lines, list)
            and not any(line.get("price_per_unit") is not None for line in expected["lines"])
            and any(isinstance(line, dict) and line.get("price_per_unit") is not None for line in lines)
        ):
            invented.append("price_per_unit")
        if not args_ok or len(assistant["tool_calls"]) != 1:
            return CaseOutcome(
                direct=False, completed=False, args_ok=False, called=f"{called} (invalid order)", invented=invented
            )
    return CaseOutcome(direct=precursor is None, completed=True, args_ok=args_ok, called=called, invented=invented)


def _lookup_messages(case: dict, assistant: dict) -> list[dict]:
    """Return tool replies for declared lookups. Reject orders with mixed or ungrounded calls."""
    replies = []
    for call in assistant.get("tool_calls") or []:
        function = call.get("function", {})
        name = function.get("name", "")
        arguments = _parse_tool_arguments(function.get("arguments"))
        content = _precursor_result(name, case, arguments)
        if case["tool"] == "create_order" and (name != "find_filaments" or not json.loads(content).get("filaments")):
            return []
        replies.append({"role": "tool", "tool_call_id": call.get("id", "call_0"), "content": content})
    return replies


async def _run_case(config: ai.AIConfig, tools: list[dict], case: dict) -> CaseOutcome:
    """Score one fixture, allowing one follow-up turn after a declared precursor call.

    A request failure (endpoint hiccup, timeout) is scored as an incorrect call rather than
    raised: one flaky request must not abort the rest of the eval.
    """
    messages: list[dict] = [
        {"role": "system", "content": _EVAL_SYSTEM_PROMPT},
        {"role": "user", "content": case["prompt"]},
    ]
    try:
        assistant = await ai.chat_completion_tools(config, messages, tools=tools)
    except ai.AIRequestError as exc:
        return CaseOutcome(direct=False, completed=False, args_ok=False, called=f"<request error: {exc}>")

    called, parsed = _first_call(assistant)
    if called == case["tool"]:
        return _score_target(case, assistant, parsed)

    # One follow-up turn, and only when the model opened with a precursor this fixture declares.
    # Any other wrong tool ends here: the second turn exists to let instructed lookups finish the
    # task, not to become a retry that launders bad tool selection into a pass.
    if called not in case.get("precursors", []) or not (replies := _lookup_messages(case, assistant)):
        return CaseOutcome(direct=False, completed=False, args_ok=False, called=called)

    messages.append({"role": "assistant", "content": None, "tool_calls": assistant.get("tool_calls")})
    messages.extend(replies)
    try:
        assistant = await ai.chat_completion_tools(config, messages, tools=tools)
    except ai.AIRequestError:
        return CaseOutcome(direct=False, completed=False, args_ok=False, called=called)

    second, parsed = _first_call(assistant)
    if second == case["tool"]:
        return _score_target(case, assistant, parsed, precursor=called)
    return CaseOutcome(
        direct=False,
        completed=False,
        args_ok=False,
        called=called,
        stalled_prose=(assistant.get("content") or "").strip() or None,
    )


def _config_from_env() -> ai.AIConfig | None:
    """Build the eval's provider config from environment variables.

    Deliberately env-only rather than ai.resolve_config: that needs a database session, and an
    eval harness has no business opening the app's database to read UI settings. The trade-off
    is explicit — a key configured only through Settings -> AI is not picked up here.
    """
    config = ai.AIConfig(
        base_url=os.environ.get("SPOOLMAN_AI_BASE_URL"),
        api_key=os.environ.get("SPOOLMAN_AI_API_KEY"),
        model=os.environ.get("SPOOLMAN_AI_MODEL"),
    )
    return config if config.configured else None


def _print_report(per_tool: dict[str, list[CaseOutcome]], confusion: Counter, total: int) -> int:
    """Print the headline numbers, per-tool table and confusion table; return the completed count.

    Two headline numbers, not one. *Completed* is the honest measure of whether the assistant does
    the job; *direct* says whether it went straight there. A model that follows the prompt's
    look-before-you-write instruction scores lower on direct and full marks on completed, and
    reporting only the first would rank careful models below eager ones.
    """
    outcomes = [outcome for results in per_tool.values() for outcome in results]
    completed = sum(outcome.completed for outcome in outcomes)
    direct = sum(outcome.direct for outcome in outcomes)
    args_ok = sum(outcome.args_ok for outcome in outcomes)
    print(f"\nCompleted task:  {completed}/{total} ({completed / total:.0%})")
    print(f"  ...directly:   {direct}/{total} ({direct / total:.0%})")
    print(f"  ...with args:  {args_ok}/{total} ({args_ok / total:.0%})\n")
    for tool, results in sorted(per_tool.items(), key=lambda item: sum(o.completed for o in item[1]) / len(item[1])):
        done = sum(outcome.completed for outcome in results)
        straight = sum(outcome.direct for outcome in results)
        suffix = "" if done == straight else f"  ({straight} directly)"
        print(f"  {done}/{len(results)}  {tool}{suffix}")
    fabricated = [(tool, o) for tool, results in per_tool.items() for o in results if o.invented]
    if fabricated:
        # Only orders have a complete fixture. Other tools can still pass all checks on
        # their required arguments while fabricating optional details.
        print(f"\nInvented arguments ({len(fabricated)} of {total} calls carried values the user never gave):")
        for tool, outcome in fabricated:
            print(f"  {tool}: {', '.join(sorted(outcome.invented))}")
    stalled = [(tool, o) for tool, results in per_tool.items() for o in results if o.stalled_prose]
    if stalled:
        # The failure mode this exists to name (#387): the model makes the instructed lookup,
        # gets the density and diameter back, and then *talks* instead of writing. That is a
        # different defect from picking the wrong tool, and the confusion table below cannot
        # tell them apart -- it records the precursor's name for both.
        print(
            f"\nStalled after a lookup ({len(stalled)} of {total} answered in prose instead of finishing):",
        )
        for tool, outcome in stalled:
            prose = " ".join((outcome.stalled_prose or "").split())
            if len(prose) > _PROSE_EXCERPT:
                prose = prose[:_PROSE_EXCERPT] + "..."
            print(f"  {tool}: {prose}")
    if confusion:
        print("\nConfusions (expected -> called):")
        for pair, count in confusion.most_common():
            print(f"  {count}x  {pair}")
    return completed


async def _main(min_accuracy: float) -> int:
    config = _config_from_env()
    if config is None:
        print("No AI endpoint configured. Set SPOOLMAN_AI_BASE_URL and SPOOLMAN_AI_MODEL.", file=sys.stderr)
        return 2

    cases = json.loads(CASES_PATH.read_text(encoding="utf-8"))
    if not cases:
        print(f"No fixture cases found in {CASES_PATH}.", file=sys.stderr)
        return 2

    tools = ai_tools.tool_schemas(can_write=True)
    per_tool: dict[str, list[CaseOutcome]] = {}
    confusion: Counter = Counter()

    for case in cases:
        outcome = await _run_case(config, tools, case)
        per_tool.setdefault(case["tool"], []).append(outcome)
        if not outcome.completed:
            confusion[f"{case['tool']} -> {outcome.called}"] += 1

    total = len(cases)
    completed = _print_report(per_tool, confusion, total)

    # Gate on completion: finishing the task is the product-relevant behaviour, and a model that
    # looks something up first is still doing its job.
    return 0 if completed / total >= min_accuracy else 1


def main() -> None:
    """Entry point for `poe ai-eval`."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--min-accuracy", type=float, default=0.8)
    sys.exit(asyncio.run(_main(parser.parse_args().min_accuracy)))


if __name__ == "__main__":
    main()
