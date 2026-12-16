import { describe, it, expect } from "vitest";
import { parseJsonWithBigIntIds } from "../../utils/bigintJson";
import { buildEditedLines, buildOrderPatchBody, type OriginalOrderLine } from "./orderEditBody";

describe("buildEditedLines", () => {
  it("omits untouched lines and edits that restore the original values", () => {
    const original = [
      { id: 1, filament_id: 10, quantity: 3, price_per_unit: 0 },
      { id: 2, filament_id: 11, quantity: 2 },
    ];
    expect(buildEditedLines(original, {})).toBeUndefined();
    expect(buildEditedLines(original, { 1: { quantity: 3, price_per_unit: 0 }, 2: { quantity: 2 } })).toBeUndefined();
  });

  it("applies changes to the matching outstanding line and preserves arrived lines", () => {
    const original = [
      { id: 1, filament_id: 10, quantity: 3, price_per_unit: 19.9, arrived_at: "2026-07-01T00:00:00Z" },
      { id: 2, filament_id: 11, quantity: 2, price_per_unit: 5, arrived_at: undefined },
    ];
    const result = buildEditedLines(original, { 2: { quantity: 4, price_per_unit: 7.5 } });
    expect(result).toEqual([
      { filament_id: 10, quantity: 3, price_per_unit: 19.9, arrived_at: "2026-07-01T00:00:00Z" },
      { filament_id: 11, quantity: 4, price_per_unit: 7.5 },
    ]);
  });

  it("ignores an edit keyed to an arrived line's id (arrived lines are read-only)", () => {
    const original = [
      { id: 1, filament_id: 10, quantity: 3, price_per_unit: 19.9, arrived_at: "2026-07-01T00:00:00Z" },
    ];
    const result = buildEditedLines(original, { 1: { quantity: 99, price_per_unit: 1 } });
    expect(result).toBeUndefined();
  });

  it.each([
    [0, undefined],
    [undefined, 0],
  ])("distinguishes a zero price from a blank price (%s → %s)", (originalPrice, price) => {
    const original = [{ id: 1, filament_id: 10, quantity: 3, price_per_unit: originalPrice }];
    const result = buildEditedLines(original, { 1: { quantity: 3, price_per_unit: price } });
    expect(result).toEqual([{ filament_id: 10, quantity: 3, price_per_unit: price }]);
  });

  it("omits lines for an order with no lines", () => {
    expect(buildEditedLines([], {})).toBeUndefined();
  });
});

describe("buildOrderPatchBody", () => {
  const original = [{ id: 1, filament_id: 10, quantity: 2, price_per_unit: 19.9 }];

  it("sends both replacement lines and the full opening snapshot when a line changes", () => {
    const lines = parseJsonWithBigIntIds(`[
      {"id":9007199254740992,"filament_id":10,"quantity":3,"price_per_unit":19.9},
      {"id":9007199254740993,"filament_id":10,"quantity":1,"price_per_unit":19.9,"arrived_at":"2026-07-01T00:00:00Z"}
    ]`) as OriginalOrderLine[];
    expect(
      buildOrderPatchBody(
        {
          shopId: 5,
          orderedAt: "2026-07-01T00:00:00Z",
          orderNumber: "4711",
          url: "https://shop/4711",
          comment: "Backordered",
        },
        lines,
        { "9007199254740992": { quantity: 2, price_per_unit: 19.9 } },
      ),
    ).toEqual({
      shop_id: 5,
      ordered_at: "2026-07-01T00:00:00Z",
      order_number: "4711",
      url: "https://shop/4711",
      comment: "Backordered",
      lines: [
        { filament_id: 10, quantity: 2, price_per_unit: 19.9 },
        { filament_id: 10, quantity: 1, price_per_unit: 19.9, arrived_at: "2026-07-01T00:00:00Z" },
      ],
      expected_lines: [
        { line_id: "9007199254740992", quantity: 3, arrived: false },
        { line_id: "9007199254740993", quantity: 1, arrived: true },
      ],
    });
  });

  it("nulls out order_number/url/comment when they were cleared (blank/whitespace), and shop_id when no shop is chosen", () => {
    const body = buildOrderPatchBody(
      { shopId: null, orderedAt: "2026-07-19T00:00:00Z", orderNumber: "  ", url: "", comment: "   " },
      original,
      { 1: { quantity: 2, price_per_unit: 19.9 } },
    );
    expect(body).toEqual({
      shop_id: null,
      ordered_at: "2026-07-19T00:00:00Z",
      order_number: null,
      url: null,
      comment: null,
    });
    expect(body).not.toHaveProperty("lines");
    expect(body).not.toHaveProperty("expected_lines");
  });

  it("trims order_number/url/comment before sending them", () => {
    expect(
      buildOrderPatchBody(
        { shopId: 1, orderedAt: "2026-07-19T00:00:00Z", orderNumber: " 4711 ", url: " https://x ", comment: " hi " },
        original,
        {},
      ),
    ).toEqual({
      shop_id: 1,
      ordered_at: "2026-07-19T00:00:00Z",
      order_number: "4711",
      url: "https://x",
      comment: "hi",
    });
  });

  it("keeps a cleared price on the replacement only and matches the original line ID and quantity", () => {
    const body = buildOrderPatchBody(
      { shopId: 1, orderedAt: "2026-07-19T00:00:00Z", orderNumber: "", url: "", comment: "" },
      original,
      { 1: { quantity: 2 } },
    );
    expect(JSON.parse(JSON.stringify(body))).toEqual(
      expect.objectContaining({
        lines: [{ filament_id: 10, quantity: 2 }],
        expected_lines: [{ line_id: 1, quantity: 2, arrived: false }],
      }),
    );
    expect(original[0].price_per_unit).toBe(19.9);
  });
});
