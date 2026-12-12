import { describe, expect, it } from "vitest";
import {
  formatLength,
  formatInventoryTotal,
  formatNumberWithSpaceSeparator,
  formatWeight,
  formatWeightCompact,
  scaleUnitValue,
  numberFormatter,
  numberParser,
  numberParserAllowEmpty,
} from "./parsing";

// Behavioral tests for the pure formatting/parsing helpers. The oracle is the
// documented input -> output contract (hand-computed expected strings/numbers),
// not a re-implementation of the code.
//
// Locale note: numberFormatter relies on Number.prototype.toLocaleString, whose
// decimal separator is locale-dependent. The Vitest/jsdom environment resolves
// to en-US (period decimal separator), so the expectations below assume a period
// decimal separator. The thousands separator is always a blank space because the
// helper disables grouping and re-inserts spaces manually, so that part is
// locale-stable.

describe("formatNumberWithSpaceSeparator", () => {
  it("inserts a blank-space thousands separator into the integer part", () => {
    expect(formatNumberWithSpaceSeparator("1234567")).toBe("1 234 567");
  });

  it("keeps a period decimal separator and only groups the integer part", () => {
    expect(formatNumberWithSpaceSeparator("1234.56")).toBe("1 234.56");
  });

  it("keeps a comma decimal separator when the input uses one", () => {
    expect(formatNumberWithSpaceSeparator("1234,56")).toBe("1 234,56");
  });

  it("leaves short numbers untouched", () => {
    expect(formatNumberWithSpaceSeparator("12")).toBe("12");
    expect(formatNumberWithSpaceSeparator("999")).toBe("999");
  });

  it("groups a negative integer without splitting the sign", () => {
    expect(formatNumberWithSpaceSeparator("-1234")).toBe("-1 234");
  });
});

describe("numberFormatter", () => {
  // Regression (TESTING_CANDIDATES 58b): a legitimate 0 must render as "0",
  // not blank. Truthiness checks would have blanked it out.
  it('renders a legitimate 0 as "0", not a blank field', () => {
    expect(numberFormatter(0)).toBe("0");
    expect(numberFormatter("0")).toBe("0");
  });

  it("returns an empty string for undefined and empty-string input", () => {
    expect(numberFormatter(undefined)).toBe("");
    expect(numberFormatter("")).toBe("");
  });

  it("formats a normal integer with blank-space thousands separators", () => {
    expect(numberFormatter(1234567)).toBe("1 234 567");
    expect(numberFormatter(42)).toBe("42");
  });

  it("formats a negative decimal, grouping the integer part only", () => {
    expect(numberFormatter(-1234.5)).toBe("-1 234.5");
  });

  it("accepts numeric strings equivalently to numbers", () => {
    expect(numberFormatter("1234567")).toBe("1 234 567");
  });

  it("returns an empty string for non-finite / non-numeric values", () => {
    expect(numberFormatter(NaN)).toBe("");
    expect(numberFormatter(Infinity)).toBe("");
    expect(numberFormatter("abc")).toBe("");
  });
});

describe("numberParser", () => {
  it("parses a formatted string (spaces + comma decimal) back to a number", () => {
    expect(numberParser("1 234,5")).toBe(1234.5);
  });

  it("parses a plain dotted decimal string", () => {
    expect(numberParser("1234.5")).toBe(1234.5);
  });

  it("parses negative numbers", () => {
    expect(numberParser("-42")).toBe(-42);
  });

  it("always returns a valid number, defaulting to 0 for empty/undefined/garbage", () => {
    expect(numberParser("")).toBe(0);
    expect(numberParser(undefined)).toBe(0);
    expect(numberParser("abc")).toBe(0);
  });
});

describe("numberParserAllowEmpty", () => {
  it("parses a formatted string back to a number like numberParser", () => {
    expect(numberParserAllowEmpty("1 234,5")).toBe(1234.5);
    expect(numberParserAllowEmpty("-42")).toBe(-42);
  });

  it("returns an empty string (not 0) for empty and undefined input", () => {
    expect(numberParserAllowEmpty("")).toBe("");
    expect(numberParserAllowEmpty(undefined)).toBe("");
  });

  it("returns an empty string for input that reduces to nothing after stripping", () => {
    // "abc" has no digits, so it collapses to "" and is treated as empty.
    expect(numberParserAllowEmpty("abc")).toBe("");
  });
});

describe("formatWeight", () => {
  it("keeps sub-kilogram weights in grams", () => {
    expect(formatWeight(500)).toBe("500 g");
    expect(formatWeight(999)).toBe("999 g");
    expect(formatWeight(0)).toBe("0 g");
  });

  it("switches to kilograms at and above 1000 g and trims trailing zeros", () => {
    expect(formatWeight(1000)).toBe("1 kg");
    expect(formatWeight(1500)).toBe("1.5 kg");
    expect(formatWeight(1250)).toBe("1.25 kg");
  });

  it("respects the precision argument", () => {
    expect(formatWeight(1234, 3)).toBe("1.234 kg");
    // Default precision is 2, so 1234 g rounds to 1.23 kg.
    expect(formatWeight(1234)).toBe("1.23 kg");
  });

  // #377: weightInGrams can arrive as a string despite the declared `number` type (an upstream
  // JSON-parsing bug mistook a noisy float for an oversized integer and stringified it), and
  // `"...".toFixed` throwing crashed the whole home page. formatWeight must coerce defensively
  // rather than propagate the crash.
  it("coerces a numeric string instead of crashing", () => {
    expect(formatWeight("500")).toBe("500 g");
    expect(formatWeight("0.30000000000000004")).toBe("0.3 g");
    expect(formatWeight("1500")).toBe("1.5 kg");
  });

  it("degrades non-finite input to a benign 0 instead of throwing", () => {
    expect(formatWeight(NaN)).toBe("0 g");
    expect(formatWeight("not a number")).toBe("0 g");
    expect(formatWeight(undefined)).toBe("0 g");
    expect(formatWeight(null)).toBe("0 g");
  });
});

describe("formatWeightCompact", () => {
  // Gate-feedback (#298): the Low Stock "N left" text on both surfaces (dashboard tab, Low
  // Stock page) needs whole grams below 1000 g but a single decimal place once it rolls over
  // into kilograms — a fixed precision (as plain formatWeight takes) can't give both branches
  // their own precision, so this thin wrapper picks the precision per branch instead.
  it("shows whole grams (no decimal) below 1000 g", () => {
    expect(formatWeightCompact(100)).toBe("100 g");
    expect(formatWeightCompact(999)).toBe("999 g");
    expect(formatWeightCompact(0)).toBe("0 g");
  });

  it("rounds fractional sub-kilogram grams to the nearest whole gram", () => {
    expect(formatWeightCompact(99.6)).toBe("100 g");
    expect(formatWeightCompact(99.4)).toBe("99 g");
  });

  it("shows kilograms with exactly one decimal place at and above 1000 g", () => {
    expect(formatWeightCompact(1000)).toBe("1 kg");
    expect(formatWeightCompact(1500)).toBe("1.5 kg");
    expect(formatWeightCompact(2000)).toBe("2 kg");
  });

  it("rounds sub-hectogram kilogram fractions to one decimal place", () => {
    expect(formatWeightCompact(1240)).toBe("1.2 kg");
    expect(formatWeightCompact(1260)).toBe("1.3 kg");
  });

  it("coerces a numeric string and degrades non-finite input to 0 (#377)", () => {
    expect(formatWeightCompact("500")).toBe("500 g");
    expect(formatWeightCompact("1500")).toBe("1.5 kg");
    expect(formatWeightCompact("not a number")).toBe("0 g");
  });
});

describe("formatLength", () => {
  it("keeps sub-meter lengths in millimeters (unrounded)", () => {
    expect(formatLength(500)).toBe("500 mm");
    expect(formatLength(999)).toBe("999 mm");
  });

  it("switches to meters at and above 1000 mm and trims trailing zeros", () => {
    expect(formatLength(1000)).toBe("1 m");
    expect(formatLength(1500)).toBe("1.5 m");
    // Default precision is 2, so 1234 mm rounds to 1.23 m.
    expect(formatLength(1234)).toBe("1.23 m");
  });

  it("respects the precision argument", () => {
    expect(formatLength(2500, 3)).toBe("2.5 m");
  });

  // #377: the mm branch used to interpolate its raw input unrounded, both skipping any
  // coercion and letting float64 noise render verbatim instead of at the requested precision.
  it("rounds a noisy sub-meter float to the requested precision instead of rendering it verbatim", () => {
    expect(formatLength(999.9999999999999)).toBe("1000 mm");
    expect(formatLength(500.567)).toBe("500.57 mm");
  });

  it("coerces a numeric string and degrades non-finite input to 0 instead of throwing", () => {
    expect(formatLength("500")).toBe("500 mm");
    expect(formatLength("1500")).toBe("1.5 m");
    expect(formatLength("not a number")).toBe("0 mm");
    expect(formatLength(undefined)).toBe("0 mm");
  });
});

describe("scaleUnitValue (#85)", () => {
  it("passes values through unchanged when scaling is off", () => {
    expect(scaleUnitValue(1500, "g", false)).toEqual({ value: 1500, unit: "g" });
    expect(scaleUnitValue(64374, "mm", false)).toEqual({ value: 64374, unit: "mm" });
  });

  it("scales grams to kilograms at and above 1000 when enabled", () => {
    expect(scaleUnitValue(1500, "g", true)).toEqual({ value: 1.5, unit: "kg", maxDecimals: 2 });
    expect(scaleUnitValue(1000, "g", true)).toEqual({ value: 1, unit: "kg", maxDecimals: 2 });
  });

  it("scales millimeters to meters at and above 1000 when enabled", () => {
    expect(scaleUnitValue(64374, "mm", true)).toEqual({ value: 64.374, unit: "m", maxDecimals: 2 });
  });

  it("leaves sub-1000 values in the base unit even when enabled", () => {
    expect(scaleUnitValue(999, "g", true)).toEqual({ value: 999, unit: "g" });
    expect(scaleUnitValue(1.75, "mm", true)).toEqual({ value: 1.75, unit: "mm" });
  });

  it("never scales a non-base unit (e.g. g/cm³, °C)", () => {
    expect(scaleUnitValue(2000, "g/cm³", true)).toEqual({ value: 2000, unit: "g/cm³" });
    expect(scaleUnitValue(1200, "°C", true)).toEqual({ value: 1200, unit: "°C" });
  });
});

it("rounds inventory totals consistently at the half-tenth boundary", () => {
  expect(formatInventoryTotal(2790)).toBe("2.8 kg");
  expect(formatInventoryTotal(2650)).toBe("2.7 kg");
  expect(formatInventoryTotal(2649)).toBe("2.6 kg");
  expect(formatInventoryTotal(790)).toBe("790 g");
});
