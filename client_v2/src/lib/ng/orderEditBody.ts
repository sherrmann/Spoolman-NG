import { referenceId, type EntityId } from '$lib/api/entityId';
/**
 * Pure PATCH /order/{id} body builders for the order edit view.
 *
 * Framework-free, like orderBody.ts, so the shape can be unit-tested against hand-computed
 * oracles without mounting a component.
 *
 * The backend (spoolman/api/v1/order.py `update`) replaces the *entire* line set whenever `lines`
 * is present in the PATCH body (`replace_lines = "lines" in patch_data`) — there is no per-line
 * patch. Send the full line set and its original receipt state for an actual quantity or price
 * edit. Metadata edits omit both so concurrent receipts survive.
 *
 * This is also *why* the edit path differs from orderBody.ts's create path on blank optional
 * fields: buildNewOrderBody OMITS a blank order_number/url/comment (a brand-new order simply never
 * had one). buildOrderPatchBody instead sends an explicit `null` for a cleared field, because this
 * is an edit of an order that may already have a value set — omitting the key would leave the old
 * value in place rather than clearing it. Don't "simplify" these two into one convention; they
 * answer different questions ("what should exist" vs. "what should this become").
 */
// The wire shapes live in ./types beside the other contracts, so there is one definition of
// what the server is sent rather than one per builder.
import type { OrderLine, OrderPatchBody, OrderPatchLine } from './types';

/** One edited order line, in this client's domain shape: filament ids are strings here (see orderBody.ts). */
export interface OrderEditLineInput {
	filamentId: string;
	quantity: number;
	pricePerUnit?: number;
	arrivedAt?: string;
}

export interface LineEdit {
	quantity: number;
	pricePerUnit?: number;
}

function toWirePatchLine(line: OrderEditLineInput): OrderPatchLine {
	const id = referenceId(line.filamentId);
	const wire: OrderPatchLine = { filament_id: id, quantity: line.quantity };
	if (line.pricePerUnit !== undefined) wire.price_per_unit = line.pricePerUnit;
	if (line.arrivedAt !== undefined) wire.arrived_at = line.arrivedAt;
	return wire;
}

/**
 * Return a full replacement when an outstanding line changed. Arrived lines retain their values.
 */
export function buildEditedLines(
	originalLines: OrderLine[],
	edits: Record<EntityId, LineEdit>
): OrderEditLineInput[] | undefined {
	let changed = false;
	const lines = originalLines.map((line) => {
		if (line.arrivedAt) {
			return {
				filamentId: line.filamentId,
				quantity: line.quantity,
				pricePerUnit: line.pricePerUnit,
				arrivedAt: line.arrivedAt
			};
		}
		const edit = edits[line.id];
		const quantity = edit ? edit.quantity : line.quantity;
		const pricePerUnit = edit ? edit.pricePerUnit : line.pricePerUnit;
		changed ||= quantity !== line.quantity || pricePerUnit !== line.pricePerUnit;
		return {
			filamentId: line.filamentId,
			quantity,
			pricePerUnit
		};
	});
	return changed ? lines : undefined;
}

/** Trims a header text field to its sent value, or `null` when it's blank (clears the field). */
function trimmedOrNull(value: string): string | null {
	const trimmed = value.trim();
	return trimmed ? trimmed : null;
}

/**
 * PATCH /order/{id} body for the edit view's header + lines. Header text fields are always sent
 * (blank clears them via an explicit `null`) rather than omitted, since this is an edit of an
 * existing order, not a create — see the module doc comment above for why that's not the same
 * convention as orderBody.ts.
 */
export function buildOrderPatchBody(
	header: {
		shopId: EntityId | null;
		orderedAt: string;
		orderNumber: string;
		url: string;
		comment: string;
	},
	originalLines: OrderLine[],
	edits: Record<EntityId, LineEdit>
): OrderPatchBody {
	const lines = buildEditedLines(originalLines, edits);
	return {
		shop_id: header.shopId,
		ordered_at: header.orderedAt,
		order_number: trimmedOrNull(header.orderNumber),
		url: trimmedOrNull(header.url),
		comment: trimmedOrNull(header.comment),
		...(lines === undefined
			? {}
			: {
					lines: lines.map(toWirePatchLine),
					expected_lines: originalLines.map((line) => ({
						line_id: line.id,
						quantity: line.quantity,
						arrived: line.arrivedAt !== undefined
					}))
				})
	};
}
