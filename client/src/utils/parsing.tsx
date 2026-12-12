import React from "react";

/**
 * Insert blankspace thousands separator into a number
 * Supports both period or comma as decimal separator
 * @param input
 * @returns
 */
export function formatNumberWithSpaceSeparator(input: string): string {
  const isPeriodDecimalSeparator = input.indexOf(".") > -1;

  const parts = input.split(isPeriodDecimalSeparator ? "." : ",");

  const integerPart = parts[0];
  const decimalPart = parts[1] || "";

  // Add the thousands separator (blank space) to the integer part
  const formattedIntegerPart = integerPart.replace(/\B(?=(\d{3})+(?!\d))/g, " ");

  // Combine the formatted integer and decimal parts
  const suffix = decimalPart ? (isPeriodDecimalSeparator ? "." : ",") + decimalPart : "";
  const formattedNumber = formattedIntegerPart + suffix;

  return formattedNumber;
}

/**
 * Number formatter compatible with Ant Design's InputNumber component, handling UX properly.
 * @param value
 * @param info
 * @returns
 */
export function formatNumberOnUserInput(
  value: number | string | undefined,
  info: { userTyping: boolean; input: string },
): string {
  if (info.userTyping) {
    return info.input;
  }
  return numberFormatter(value);
}

/**
 * Number formatter that nicely formats numbers with correct decimal separator based on locale
 * Always uses blank space as thousands separator to prevent confusion with the decimal separator
 * @param value
 * @returns
 */
export function numberFormatter(value: number | string | undefined): string {
  // Use an explicit empty check rather than truthiness so a legitimate 0 is
  // rendered as "0" instead of a blank field (which looks like state loss for
  // fields where 0 is common, e.g. printing margins/spacing).
  const numeric = value === undefined || value === "" ? NaN : Number(value);
  const formattedValue = Number.isFinite(numeric)
    ? numeric.toLocaleString(undefined, {
        useGrouping: false, // Disable thousands separator and do it manually instead so it's always spaces
      })
    : "";

  return formatNumberWithSpaceSeparator(formattedValue);
}

/**
 * Number parser that supports both comma and dot as decimal separator
 * @param value
 * @returns
 */
export function numberParser(value: string | undefined): number {
  // Convert comma to dot
  value = value?.replace(",", ".");

  // Remove all non-digit characters
  value = value?.replace(/[^\d.-]/g, "");

  // Parse as float
  return parseFloat(value || "0");
}

/**
 * Number parser that supports both comma and dot as decimal separator
 * Same as numberParser but allows empty values. numberParser will always return a valid number
 * this one returns an empty string if the value is empty
 * @param value
 * @returns
 */
export function numberParserAllowEmpty(value: string | undefined): number | string {
  // Convert comma to dot
  value = value?.replace(",", ".");

  // Remove all non-digit characters
  value = value?.replace(/[^\d.-]/g, "");

  if (value === "" || value === undefined) {
    return "";
  }

  // Parse as float
  return parseFloat(value);
}

/**
 * Enrich text with links
 * @param text
 * @returns
 */
export function enrichText(text: string | undefined) {
  // Regular expression to match URLs
  const urlRegex =
    /(https?:\/\/(?:www\.|(?!www))[a-zA-Z0-9][a-zA-Z0-9-]+[a-zA-Z0-9]\.[^\s]{2,}|www\.[a-zA-Z0-9][a-zA-Z0-9-]+[a-zA-Z0-9]\.[^\s]{2,}|https?:\/\/(?:www\.|(?!www))[a-zA-Z0-9]+\.[^\s]{2,}|www\.[a-zA-Z0-9]+\.[^\s]{2,})/gi;

  // Split the input text by URLs
  const parts = (text ?? "").split(urlRegex);

  // Convert URLs to <a> tags
  const elements = parts.map((part, index) => {
    if (part.match(urlRegex)) {
      return (
        <a href={part} key={index} target="_blank" rel="noopener noreferrer">
          {part}
        </a>
      );
    } else {
      return <React.Fragment key={index}>{part}</React.Fragment>;
    }
  });

  return <>{elements}</>;
}

/**
 * Formats the weight in grams to either kilograms or grams based on the provided precision.
 *
 * Defensive coercion (#377): weights can arrive as a string (e.g. an upstream JSON-parsing bug
 * that mistakes a noisy float for an oversized integer) despite the declared `number` type, and
 * `"...".toFixed` throwing crashed the whole home page. Coerce once up front, following the same
 * `Number(value)` + `Number.isFinite` pattern as `numberFormatter` above; non-finite input
 * degrades to a benign 0 instead of throwing.
 *
 * @param {number|string|null|undefined} weightInGrams - The weight in grams to be formatted.
 * @param {number} [precision=2] - The precision of the formatting (number of decimal places).
 * @return {string} The formatted weight with the appropriate unit (kg or g).
 */
export function formatWeight(weightInGrams: number | string | null | undefined, precision: number = 2): string {
  const numeric = weightInGrams == null ? NaN : Number(weightInGrams);
  const grams = Number.isFinite(numeric) ? numeric : 0;
  if (grams >= 1000) {
    const kilograms = removeTrailingZeros((grams / 1000).toFixed(precision));
    return `${kilograms} kg`;
  } else {
    return `${removeTrailingZeros(grams.toFixed(precision))} g`;
  }
}

/** Round aggregate inventory to the nearest tenth of a kg before formatting. */
export function formatInventoryTotal(grams: number): string {
  return formatWeight(grams >= 1000 ? Math.round(grams / 100) * 100 : grams, 1);
}

/**
 * Formats a weight for compact "N left" style displays (#298 gate-feedback): whole grams (no
 * decimal) below 1000 g, kilograms with exactly one decimal place at and above 1000 g — e.g.
 * "100 g" / "1.5 kg". `formatWeight` already owns the g/kg unit conversion but takes a single
 * precision for both branches, which can't give grams 0 decimals and kilograms 1 at the same
 * time — this is a thin wrapper that just picks the right precision per branch.
 *
 * @param {number|string|null|undefined} weightInGrams - The weight in grams to be formatted.
 * @return {string} The formatted weight with the appropriate unit (kg or g).
 */
export function formatWeightCompact(weightInGrams: number | string | null | undefined): string {
  // Same defensive coercion as formatWeight (#377) — needed here too since the branch precision
  // is picked before delegating, based on a `>=` comparison that a garbage string would fail silently.
  const numeric = weightInGrams == null ? NaN : Number(weightInGrams);
  const grams = Number.isFinite(numeric) ? numeric : 0;
  return formatWeight(grams, grams >= 1000 ? 1 : 0);
}

/**
 * Formats the length in millimeters to either meters or millimeters based on the provided precision.
 *
 * Defensive coercion (#377): same rationale as formatWeight above. The mm branch also used to
 * interpolate its raw input unrounded, which both skipped the coercion and let float64 noise
 * (e.g. `999.9999999999999`) render verbatim instead of at the requested precision.
 *
 * @param {number|string|null|undefined} lengthInMillimeter - The length in millimeters to be formatted.
 * @param {number} [precision=2] - The precision of the formatting (number of decimal places).
 * @return {string} The formatted length with the appropriate unit (m or mm).
 */
export function formatLength(lengthInMillimeter: number | string | null | undefined, precision: number = 2): string {
  const numeric = lengthInMillimeter == null ? NaN : Number(lengthInMillimeter);
  const mm = Number.isFinite(numeric) ? numeric : 0;
  if (mm >= 1000) {
    const meters = removeTrailingZeros((mm / 1000).toFixed(precision));
    return `${meters} m`;
  } else {
    return `${removeTrailingZeros(mm.toFixed(precision))} mm`;
  }
}

/**
 * When unit scaling is enabled (#85), auto-scale a large gram/millimeter value to kg/m for display,
 * returning the new value, unit and a decimal cap. Non-base units, values below 1000, or scaling off
 * pass straight through unchanged. Kept separate from formatWeight/formatLength (which return baked
 * strings) so callers can still run the number through toLocaleString for locale-aware digit grouping.
 */
export function scaleUnitValue(
  value: number,
  unit: string,
  scale: boolean,
): { value: number; unit: string; maxDecimals?: number } {
  if (scale && value >= 1000) {
    if (unit === "g") return { value: value / 1000, unit: "kg", maxDecimals: 2 };
    if (unit === "mm") return { value: value / 1000, unit: "m", maxDecimals: 2 };
  }
  return { value, unit };
}

/**
 * Removes trailing zeros from a numeric string, including unnecessary decimal points.
 *
 * This function takes a string representation of a number and removes any trailing zeros
 * after the decimal point. If the number ends with a decimal point followed by only zeros,
 * the entire decimal portion is removed.
 *
 * @param num - The numeric string to process.
 * @returns The numeric string with trailing zeros removed.
 *
 * @example
 * ```typescript
 * removeTrailingZeros("123.45000"); // Returns "123.45"
 * removeTrailingZeros("100.000");   // Returns "100"
 * removeTrailingZeros("0.0000");    // Returns "0"
 * ```
 */
function removeTrailingZeros(num: string): string {
  return num.replace(/(\.\d*?[1-9])0+|\.0*$/, "$1");
}
