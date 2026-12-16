// Pure PATCH /order/{id} body builders for the order details/edit modal (gate-feedback item #5).
// Kept framework-free, like orderBody.ts, so the shape can be unit-tested against hand-computed
// oracles without touching antd/refine.
//
// The backend replaces the entire line set when `lines` is present. Omit it for metadata-only
// changes so a receipt recorded since the dialog opened is preserved.

export interface OrderEditLineInput {
  filament_id: number;
  quantity: number;
  price_per_unit?: number;
  arrived_at?: string;
}

export interface OrderPatchBody {
  shop_id: number | null;
  ordered_at: string;
  order_number: string | null;
  url: string | null;
  comment: string | null;
  lines?: OrderEditLineInput[];
}

export interface OriginalOrderLine {
  id: number;
  filament_id: number;
  quantity: number;
  price_per_unit?: number;
  arrived_at?: string;
}

export interface LineEdit {
  quantity: number;
  price_per_unit?: number;
}

/**
 * When an outstanding line changed, build the full replacement array and preserve arrived lines.
 */
export function buildEditedLines(
  originalLines: OriginalOrderLine[],
  edits: Record<number, LineEdit>,
): OrderEditLineInput[] | undefined {
  const hasEdits = originalLines.some((line) => {
    const edit = edits[line.id];
    return (
      !line.arrived_at &&
      edit !== undefined &&
      (edit.quantity !== line.quantity || edit.price_per_unit !== (line.price_per_unit ?? undefined))
    );
  });
  if (!hasEdits) return undefined;

  return originalLines.map((line) => {
    if (line.arrived_at) {
      return {
        filament_id: line.filament_id,
        quantity: line.quantity,
        price_per_unit: line.price_per_unit,
        arrived_at: line.arrived_at,
      };
    }
    const edit = edits[line.id];
    return {
      filament_id: line.filament_id,
      quantity: edit ? edit.quantity : line.quantity,
      price_per_unit: edit ? edit.price_per_unit : line.price_per_unit,
    };
  });
}

/** Trims a header text field to its sent value, or `null` when it's blank (clears the field). */
function trimmedOrNull(value: string): string | null {
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/**
 * PATCH /order/{id} body. Blank header fields clear via explicit nulls.
 */
export function buildOrderPatchBody(
  header: {
    shopId: number | null;
    orderedAt: string;
    orderNumber: string;
    url: string;
    comment: string;
  },
  lines?: OrderEditLineInput[],
): OrderPatchBody {
  return {
    shop_id: header.shopId,
    ordered_at: header.orderedAt,
    order_number: trimmedOrNull(header.orderNumber),
    url: trimmedOrNull(header.url),
    comment: trimmedOrNull(header.comment),
    ...(lines === undefined ? {} : { lines: lines.map((l) => ({ ...l })) }),
  };
}
