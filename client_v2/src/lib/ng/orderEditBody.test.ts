import { describe, expect, it } from 'vitest';
import { buildEditedLines, buildOrderPatchBody } from './orderEditBody';
import type { OrderLine } from './types';

describe('buildEditedLines', () => {
	it('omits the line replacement when drafts match the original quantities and prices', () => {
		const original: OrderLine[] = [
			{ id: 1, filamentId: '10', quantity: 3, pricePerUnit: 19.9, arrivedAt: '2026-07-01T00:00:00Z' },
			{ id: 2, filamentId: '11', quantity: 2, pricePerUnit: undefined, arrivedAt: undefined }
		];
		expect(buildEditedLines(original, { 2: { quantity: 2, pricePerUnit: undefined } })).toBeUndefined();
	});

	it('applies edits (quantity/pricePerUnit) only to the matching un-arrived line', () => {
		const original: OrderLine[] = [
			{ id: 1, filamentId: '10', quantity: 3, pricePerUnit: 19.9, arrivedAt: '2026-07-01T00:00:00Z' },
			{ id: 2, filamentId: '11', quantity: 2, pricePerUnit: 5, arrivedAt: undefined }
		];
		const result = buildEditedLines(original, { 2: { quantity: 4, pricePerUnit: 7.5 } });
		expect(result).toEqual([
			{ filamentId: '10', quantity: 3, pricePerUnit: 19.9, arrivedAt: '2026-07-01T00:00:00Z' },
			{ filamentId: '11', quantity: 4, pricePerUnit: 7.5 }
		]);
	});

	it("ignores an edit keyed to an arrived line's id (arrived lines are read-only)", () => {
		const original: OrderLine[] = [
			{ id: 1, filamentId: '10', quantity: 3, pricePerUnit: 19.9, arrivedAt: '2026-07-01T00:00:00Z' }
		];
		expect(buildEditedLines(original, { 1: { quantity: 99, pricePerUnit: 1 } })).toBeUndefined();
	});

	it('includes a replacement when a price is cleared with the quantity unchanged', () => {
		const original: OrderLine[] = [
			{ id: 1, filamentId: '10', quantity: 3, pricePerUnit: 19.9, arrivedAt: undefined }
		];
		const result = buildEditedLines(original, { 1: { quantity: 3, pricePerUnit: undefined } });
		expect(result).toEqual([{ filamentId: '10', quantity: 3, pricePerUnit: undefined }]);
	});

	it('omits the line replacement for an order with no lines', () => {
		expect(buildEditedLines([], {})).toBeUndefined();
	});
});

describe('buildOrderPatchBody', () => {
	const lines: OrderLine[] = [{ id: 1, filamentId: '10', quantity: 3, pricePerUnit: 19.9 }];
	const edits = { 1: { quantity: 2, pricePerUnit: 19.9 } };

	it('sends metadata without lines unless a replacement is supplied', () => {
		const header = {
			shopId: null,
			orderedAt: '2026-07-01T00:00:00Z',
			orderNumber: '',
			url: '',
			comment: 'Note'
		};
		const body = buildOrderPatchBody(header, lines, {});
		expect(body).not.toHaveProperty('lines');
		expect(body).not.toHaveProperty('expected_lines');
	});

	it('builds a full PATCH body with shop, order number, url and comment set', () => {
		expect(
			buildOrderPatchBody(
				{
					shopId: 5,
					orderedAt: '2026-07-01T00:00:00Z',
					orderNumber: '4711',
					url: 'https://shop/4711',
					comment: 'Backordered'
				},
				lines,
				edits
			)
		).toEqual({
			shop_id: 5,
			ordered_at: '2026-07-01T00:00:00Z',
			order_number: '4711',
			url: 'https://shop/4711',
			comment: 'Backordered',
			lines: [{ filament_id: 10, quantity: 2, price_per_unit: 19.9 }],
			expected_lines: [{ line_id: 1, quantity: 3, arrived: false }]
		});
	});

	it('nulls out order_number/url/comment when they were cleared (blank/whitespace), and shop_id when no shop is chosen', () => {
		expect(
			buildOrderPatchBody(
				{ shopId: null, orderedAt: '2026-07-19T00:00:00Z', orderNumber: '  ', url: '', comment: '   ' },
				lines,
				edits
			)
		).toEqual({
			shop_id: null,
			ordered_at: '2026-07-19T00:00:00Z',
			order_number: null,
			url: null,
			comment: null,
			lines: [{ filament_id: 10, quantity: 2, price_per_unit: 19.9 }],
			expected_lines: [{ line_id: 1, quantity: 3, arrived: false }]
		});
	});

	it('trims order_number/url/comment before sending them', () => {
		expect(
			buildOrderPatchBody(
				{
					shopId: 1,
					orderedAt: '2026-07-19T00:00:00Z',
					orderNumber: ' 4711 ',
					url: ' https://x ',
					comment: ' hi '
				},
				lines,
				edits
			)
		).toEqual({
			shop_id: 1,
			ordered_at: '2026-07-19T00:00:00Z',
			order_number: '4711',
			url: 'https://x',
			comment: 'hi',
			lines: [{ filament_id: 10, quantity: 2, price_per_unit: 19.9 }],
			expected_lines: [{ line_id: 1, quantity: 3, arrived: false }]
		});
	});

	it('includes the exact snapshot of both arrived and outstanding lines without changing the originals', () => {
		const arrived = {
			id: '9223372036854775807',
			filamentId: '11',
			quantity: 1,
			arrivedAt: '2026-07-18T00:00:00Z'
		};
		const body = buildOrderPatchBody(
			{ shopId: 1, orderedAt: '2026-07-19T00:00:00Z', orderNumber: '', url: '', comment: '' },
			[...lines, arrived],
			edits
		);
		expect(lines).toEqual([{ id: 1, filamentId: '10', quantity: 3, pricePerUnit: 19.9 }]);
		expect(body.lines).toEqual([
			{ filament_id: 10, quantity: 2, price_per_unit: 19.9 },
			{ filament_id: 11, quantity: 1, arrived_at: arrived.arrivedAt }
		]);
		expect(body.expected_lines).toEqual([
			{ line_id: 1, quantity: 3, arrived: false },
			{ line_id: arrived.id, quantity: 1, arrived: true }
		]);
	});
});
