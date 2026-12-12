"""Remaining-weight range shared by the inventory API and natural-language search."""

import math


def parse_remaining_weight_range(value: str) -> tuple[float | None, float | None]:
    """Read `minimum:under` in grams, with either bound optional."""
    lower, sep, upper = value.partition(":")
    if not sep or not (lower or upper):
        raise ValueError("Expected minimum:under in grams, with at least one bound.")
    try:
        minimum = float(lower) if lower else None
        under = float(upper) if upper else None
    except ValueError as exc:
        raise ValueError("Remaining-weight bounds must be numbers in grams.") from exc
    if any(bound is not None and (not math.isfinite(bound) or bound < 0) for bound in (minimum, under)):
        raise ValueError("Remaining-weight bounds must be finite and nonnegative.")
    if minimum is not None and under is not None and minimum > under:
        raise ValueError("The minimum remaining weight cannot exceed the exclusive upper bound.")
    return minimum, under
