import { describe, expect, it } from 'vitest';
import { barcodeOverlapsCode, barcodePrintProblem, elementToShape } from './render';
import { presetToDesign } from './migrateV1';
import { resolveCodeTemplate, type LabelBinding } from './template';
import type { BarcodeElement } from './types';

const barcode: BarcodeElement = {
	id: 'barcode',
	type: 'barcode',
	x: 6.5,
	y: 1,
	w: 20.5,
	h: 5,
	encoding: 'scheme'
};
const binding = { spool: { id: 42 } } as LabelBinding;
const ctx = { baseUrl: '', binding, pxPerMm: 300 / 25.4 };

describe('Code 128 print geometry', () => {
	it('rejects a label that would lose part of its quiet zone to fractional-dot clipping', () => {
		expect(barcodePrintProblem(barcode, ctx, { w: 27, h: 10 })).toBe('size');
		expect(barcodePrintProblem({ ...barcode, w: 20.6 }, ctx, { w: 27.1, h: 10 })).toBeUndefined();
	});

	it('aligns black bars to whole dots at a fractionally positioned element', () => {
		const element = { ...barcode, w: 38.75 };
		const spec = elementToShape(element, ctx);
		if (spec.kind !== 'code') throw new Error('Expected a barcode shape');
		const runs = [...spec.pathData.matchAll(/M([\d.]+) 0H([\d.]+)V/g)];
		expect(runs.length).toBeGreaterThan(60);
		for (const [, start, end] of runs) {
			for (const offset of [start, end]) {
				const dot = (element.x + Number(offset)) * ctx.pxPerMm;
				expect(dot).toBeCloseTo(Math.round(dot), 8);
			}
		}
		expect(Number(runs[0][1]) * ctx.pxPerMm).toBeGreaterThanOrEqual(10);
		expect((element.w - Number(runs.at(-1)![2])) * ctx.pxPerMm).toBeGreaterThanOrEqual(10);
	});

	it('detects intersecting code boxes but allows touching edges', () => {
		const other = { ...barcode, id: 'other', y: barcode.y + barcode.h };
		expect(barcodeOverlapsCode(barcode, [barcode, other])).toBe(false);
		expect(barcodeOverlapsCode(barcode, [barcode, { ...other, y: other.y - 0.1 }])).toBe(true);
	});

	it('blocks unresolved and unsupported payload fields while preserving optional fields', () => {
		const custom = { ...barcode, w: 40, encoding: 'custom', urlTemplate: 'item/{id}{/{spool.lot}}' } as const;
		const label = { w: 50, h: 10 };
		expect(barcodePrintProblem(custom, ctx, label)).toBeUndefined();
		expect(barcodePrintProblem({ ...custom, urlTemplate: 'item/{spool.lot}' }, ctx, label)).toBe('payload');
		expect(barcodePrintProblem({ ...custom, urlTemplate: 'item/{id:0.00}' }, ctx, label)).toBe('payload');
	});

	it('preserves literal punctuation, repeated tokens and exact large IDs', () => {
		const id = '9223372036854775807';
		const bound = { spool: { id, lot: 'ABC$&' } } as LabelBinding;
		expect(resolveCodeTemplate('**{id}**/{spool.id}/{id}/{{spool.lot}}', bound, id)).toBe(
			'**9223372036854775807**/9223372036854775807/9223372036854775807/ABC$&'
		);
	});

	it('keeps the Classic formatted integer ID as a canonical decimal ID', () => {
		const design = presetToDesign({
			labelSettings: { barcode1d: 'code128', customQrPayload: 'WEB+SPOOLMAN:S-{id:0}' }
		});
		expect(design.elements.find((el) => el.type === 'barcode')).toMatchObject({
			urlTemplate: 'WEB+SPOOLMAN:S-{spool.id}'
		});
	});
});
