import { describe, expect, it } from 'vitest';
import { filamentPresetToDesign, migrateTemplate, presetToDesign } from './migrateV1';
import { qrContent } from './qr';
import { resolveTemplate, type LabelBinding } from './template';

// migrateV1 rewrites label templates and print presets that users authored in the
// v1 client. It runs unattended at first load and its output is what they see in
// the designer afterwards, so a silent mistranslation here quietly damages work
// they can't get back. These tests pin the parts that are easy to break: the token
// rewriting table, and the guards that keep a hand-edited preset from producing a
// nonsensical design.

describe('migrateTemplate', () => {
	it('rewrites bare spool paths', () => {
		expect(migrateTemplate('{id}')).toBe('{spool.id}');
		expect(migrateTemplate('{article_number} {spool_type}')).toBe('{spool.articleNumber} {spool.spoolType}');
		expect(migrateTemplate('{lot_nr}')).toBe('{spool.lot}');
		expect(migrateTemplate('{remaining_weight}')).toBe('{spool.remaining}');
	});

	it('lifts vendor out from under filament', () => {
		expect(migrateTemplate('{filament.vendor.name}')).toBe('{vendor.name}');
		expect(migrateTemplate('{filament.vendor.empty_spool_weight}')).toBe('{vendor.emptyWeight}');
	});

	it('rewrites snake_case filament fields to camelCase', () => {
		expect(migrateTemplate('{filament.settings_extruder_temp}')).toBe('{filament.nozzleTemp}');
		expect(migrateTemplate('{filament.spool_weight}')).toBe('{filament.spoolWeight}');
	});

	// v1's two tare weights are different fields, and a label that printed the
	// spool's own must not silently start printing its filament's (#1013).
	it("keeps the spool's own tare weight apart from its filament's", () => {
		expect(migrateTemplate('{spool_weight}')).toBe('{spool.spoolWeight}');
		expect(migrateTemplate('{filament.spool_weight}')).toBe('{filament.spoolWeight}');
	});

	it('leaves paths that are already identical in both versions', () => {
		for (const t of ['{filament.name}', '{filament.material}', '{filament.density}']) {
			expect(migrateTemplate(t)).toBe(t);
		}
	});

	it('prefixes extra fields, keeping vendor extras distinct from spool extras', () => {
		expect(migrateTemplate('{extra.foo}')).toBe('{spool.extra.foo}');
		expect(migrateTemplate('{filament.vendor.extra.bar}')).toBe('{vendor.extra.bar}');
	});

	it('rewrites paths inside the wrapped {prefix{path}suffix} form', () => {
		expect(migrateTemplate('{Lot Nr: {lot_nr}}')).toBe('{Lot Nr: {spool.lot}}');
		expect(migrateTemplate('{ET: {filament.settings_extruder_temp} °C}')).toBe(
			'{ET: {filament.nozzleTemp} °C}'
		);
	});

	it('rewrites every occurrence, not just the first', () => {
		expect(migrateTemplate('{id} and {id}')).toBe('{spool.id} and {spool.id}');
	});

	it('preserves surrounding literal text and markup', () => {
		expect(migrateTemplate('**{filament.vendor.name} - {filament.name}\n#{id}**')).toBe(
			'**{vendor.name} - {filament.name}\n#{spool.id}**'
		);
	});

	it('leaves a path with no v2 equivalent alone rather than mangling it', () => {
		// These resolve to "?" at render time; the important thing is that migration
		// doesn't turn them into some other valid field.
		expect(migrateTemplate('{remaining_length}')).toBe('{remaining_length}');
		expect(migrateTemplate('{archived}')).toBe('{archived}');
	});

	it('handles an empty template', () => {
		expect(migrateTemplate('')).toBe('');
	});

	it('does not rewrite a v1 path that is only a prefix of a token', () => {
		// `{id}` must not match inside `{identifier}`.
		expect(migrateTemplate('{identifier}')).toBe('{identifier}');
	});
});

describe('presetToDesign', () => {
	it('falls back to the v1 default template when the preset stored none', () => {
		const d = presetToDesign({});
		const text = d.elements.find((e) => e.type === 'text');
		// The default template must arrive already migrated, not in v1 form.
		expect(text?.type === 'text' && text.template).toContain('{vendor.name}');
		expect(text?.type === 'text' && text.template).not.toContain('{filament.vendor.name}');
	});

	it('maps layout fields across essentially 1-1', () => {
		const { layout } = presetToDesign({
			labelSettings: {
				printSettings: {
					margin: { top: 1, bottom: 2, left: 3, right: 4 },
					printerMargin: { top: 5, bottom: 6, left: 7, right: 8 },
					spacing: { horizontal: 9, vertical: 10 },
					columns: 4,
					skipItems: 2,
					itemCopies: 3
				}
			}
		});
		expect(layout.margin).toEqual({ t: 1, b: 2, l: 3, r: 4 });
		expect(layout.safe).toEqual({ t: 5, b: 6, l: 7, r: 8 });
		expect(layout.spacing).toEqual({ h: 9, v: 10 });
		expect(layout.columns).toBe(4);
		expect(layout.skip).toBe(2);
		expect(layout.copies).toBe(3);
	});

	it('carries Tabloid over as a custom sheet since v2 dropped it', () => {
		const { layout } = presetToDesign({
			labelSettings: { printSettings: { paperSize: 'Tabloid' } }
		});
		expect(layout.paper).toBe('custom');
		expect(layout.custom).toEqual({ w: 279, h: 432 });
	});

	it('keeps a known paper size and falls back to A4 for an unknown one', () => {
		expect(presetToDesign({ labelSettings: { printSettings: { paperSize: 'A5' } } }).layout.paper).toBe('A5');
		expect(presetToDesign({ labelSettings: { printSettings: { paperSize: 'B7' } } }).layout.paper).toBe('A4');
	});

	it('folds v1 grid borders into a plain border, and keeps none as none', () => {
		const border = (m: 'none' | 'border' | 'grid') =>
			presetToDesign({ labelSettings: { printSettings: { borderShowMode: m } } }).layout.border;
		expect(border('grid')).toBe('border');
		expect(border('border')).toBe('border');
		expect(border('none')).toBe('none');
	});

	it('clamps a degenerate preset instead of producing a zero or negative canvas', () => {
		// A hand-edited preset with absurd values must still yield a usable label.
		const d = presetToDesign({
			labelSettings: {
				printSettings: { columns: 0, rows: 0, margin: { top: 500, bottom: 500, left: 500, right: 500 } }
			}
		});
		expect(d.label.w).toBeGreaterThan(0);
		expect(d.label.h).toBeGreaterThan(0);
		expect(d.layout.columns).toBeGreaterThanOrEqual(1);
	});

	it('clamps v1 negative margins so the label matches the paper (#1149)', () => {
		// A real preset: -20mm margins with a 1.5mm printer margin on a 62x34 roll.
		// Carried over raw, the derived label came out 102x74.
		const d = presetToDesign({
			labelSettings: {
				printSettings: {
					paperSize: 'custom',
					customPaperSize: { width: 62, height: 34 },
					columns: 1,
					rows: 1,
					margin: { top: -20, bottom: -20, left: -20, right: -20 },
					printerMargin: { top: 1.5, bottom: 1.5, left: 1.5, right: 1.5 }
				}
			}
		});
		expect(d.layout.margin).toEqual({ t: 0, b: 0, l: 0, r: 0 });
		expect(d.layout.safe).toEqual({ t: 1.5, b: 1.5, l: 1.5, r: 1.5 });
		expect(d.label).toEqual({ w: 62, h: 34 });
	});

	it('omits the QR element when v1 had the QR turned off', () => {
		const d = presetToDesign({ labelSettings: { showQRCodeMode: 'no' } });
		expect(d.elements.some((e) => e.type === 'qr')).toBe(false);
		expect(d.elements.some((e) => e.type === 'text')).toBe(true);
	});

	it('omits the text element when v1 had content turned off', () => {
		const d = presetToDesign({ labelSettings: { showContent: false } });
		expect(d.elements.some((e) => e.type === 'text')).toBe(false);
		expect(d.elements.some((e) => e.type === 'qr')).toBe(true);
	});

	it('carries the QR logo flag only for the withIcon mode', () => {
		const logo = (mode: 'simple' | 'withIcon') => {
			const qr = presetToDesign({ labelSettings: { showQRCodeMode: mode } }).elements.find(
				(e) => e.type === 'qr'
			);
			return qr?.type === 'qr' && qr.logo;
		};
		expect(logo('withIcon')).toBe(true);
		expect(logo('simple')).toBe(false);
	});

	it('places the text to the right of the QR when both are shown', () => {
		const d = presetToDesign({ labelSettings: { showQRCodeMode: 'simple' } });
		const qr = d.elements.find((e) => e.type === 'qr');
		const text = d.elements.find((e) => e.type === 'text');
		if (qr?.type !== 'qr' || text?.type !== 'text') throw new Error('expected both elements');
		expect(text.x).toBeGreaterThan(qr.x + qr.size - 1);
		expect(text.w).toBeGreaterThan(0);
	});

	it('keeps Code 128 when the Classic QR and label text are disabled', () => {
		const design = presetToDesign({
			labelSettings: { barcode1d: 'code128', showQRCodeMode: 'no', showContent: false }
		});
		expect(design.elements).toEqual([
			expect.objectContaining({
				type: 'barcode',
				encoding: 'scheme',
				x: 1,
				y: 1,
				w: design.label.w - 2,
				h: design.label.h - 2
			})
		]);
	});

	it('preserves the same Classic custom payload on both codes and reserves a barcode band', () => {
		const design = presetToDesign({
			labelSettings: { barcode1d: 'code128', customQrPayload: 's/{id}/{filament.vendor.name}/{lot_nr}' }
		});
		const [barcode, qr, text] = design.elements;
		if (barcode.type !== 'barcode' || qr.type !== 'qr' || text.type !== 'text') {
			throw new Error('Expected the barcode, QR and text');
		}
		const urlTemplate = 's/{spool.id}/{vendor.name}/{spool.lot}';
		expect(barcode).toMatchObject({ encoding: 'custom', urlTemplate });
		expect(qr).toMatchObject({ encoding: 'custom', urlTemplate });
		const bottom = barcode.y + barcode.h;
		expect(qr.y).toBeGreaterThan(bottom);
		expect(text.y).toBeGreaterThan(bottom);
	});

	it('gives each design a distinct id shared by its elements', () => {
		const a = presetToDesign({});
		const b = presetToDesign({});
		expect(a.id).not.toBe(b.id);
		for (const e of a.elements) expect(e.id.startsWith(a.id)).toBe(true);
	});

	it('names the design from the preset, falling back when the name is blank', () => {
		expect(presetToDesign({ labelSettings: { printSettings: { name: 'Shelf' } } }).name).toBe('Shelf');
		expect(presetToDesign({ labelSettings: { printSettings: { name: '' } } }).name).toBe('Imported label');
	});

	it('keeps the existing first-run import scoped to spool designs', () => {
		expect(presetToDesign({}).kind).toBe('spool');
	});

	it('retains the existing scheme QR for spool presets with a custom payload and no barcode', () => {
		const design = presetToDesign({ labelSettings: { customQrPayload: 'custom/{id}', qrErrorLevel: 'Q' } });
		expect(design.elements[0]).toMatchObject({ type: 'qr', encoding: 'scheme', ec: 'H' });
	});
});

describe('filamentPresetToDesign', () => {
	const id = '9223372036854775807';
	const binding = {
		filament: {
			id,
			vendorId: '4',
			colors: ['#d4a2b1'],
			tags: [],
			density: 1.24,
			price: 0,
			registeredLabel: 'Dec 15',
			name: 'Test PLA',
			material: 'PLA',
			diameter: 1.75,
			weight: 1000,
			spoolWeight: 210,
			nozzleTemp: 205,
			bedTemp: 55,
			articleNumber: 'PLA-1',
			comment: 'Matte',
			extra: { lot: '"A12"' }
		},
		vendor: {
			id: '4',
			emptyWeight: 200,
			registeredLabel: 'Dec 15',
			name: 'Test Maker',
			comment: 'Store dry',
			extra: { code: '"TM"' }
		}
	} satisfies LabelBinding;

	it('uses the Classic filament default and targets the exact filament ID', () => {
		const design = filamentPresetToDesign(
			{ labelSettings: { printSettings: { name: 'Filament stock' } } },
			'imported'
		);
		expect(design).toMatchObject({ id: 'imported', name: 'Filament stock', kind: 'filament' });
		const [qr, text] = design.elements;
		if (qr.type !== 'qr' || text.type !== 'text') throw new Error('Expected QR and text elements');
		expect(qr).toMatchObject({ id: 'imported-qr', encoding: 'scheme', logo: true });
		expect(text.id).toBe('imported-t');
		expect(qrContent(qr, id, { baseUrl: '', kind: design.kind })).toBe(`WEB+SPOOLMAN:F-${id}`);
		expect(resolveTemplate(text.template, binding)).toBe(
			[
				'Test Maker - Test PLA',
				`#${id} - PLA`,
				'Diameter: 1.75 mm',
				'Weight: 1000 g',
				'Spool Weight: 210 g',
				'ET: 205 °C',
				'BT: 55 °C',
				'Article: PLA-1',
				'Matte',
				'Matte',
				'Store dry'
			].join('\n')
		);
	});

	it('rewrites bare and wrapped fields while retaining normalized and unsupported paths', () => {
		const template = [
			'{id:0}/{name}/{registered}/{material}/{price}/{density}/{diameter}/{weight}/{comment}',
			'{Tare: {spool_weight} g} {settings_extruder_temp}/{settings_bed_temp}/{article_number}/{color_hex}/{external_id}',
			'{extra.lot}/{vendor.extra.code}/{vendor.empty_spool_weight}/{vendor.external_id}',
			'{filament.id}/{filament.extra.lot}/{vendor.name}/{vendor.id}/{multi_color_hexes}/{multi_color_direction}'
		].join('\n');
		const design = filamentPresetToDesign({ template });

		expect(design.elements.find((e) => e.type === 'text')).toMatchObject({
			template: [
				'{filament.id}/{filament.name}/{filament.registered}/{filament.material}/{filament.price}/{filament.density}/{filament.diameter}/{filament.weight}/{filament.comment}',
				'{Tare: {filament.spoolWeight} g} {filament.nozzleTemp}/{filament.bedTemp}/{filament.articleNumber}/{filament.color}/{filament.externalId}',
				'{filament.extra.lot}/{vendor.extra.code}/{vendor.emptyWeight}/{vendor.externalId}',
				'{filament.id}/{filament.extra.lot}/{vendor.name}/{vendor.id}/{multi_color_hexes}/{multi_color_direction}'
			].join('\n')
		});
		expect(filamentPresetToDesign({ template: '' }).elements.find((e) => e.type === 'text')).toMatchObject({
			template: ''
		});
	});

	it.each(['none', 'code128'] as const)('keeps the custom payload with barcode set to %s', (barcode1d) => {
		const design = filamentPresetToDesign({
			labelSettings: {
				showContent: false,
				showQRCodeMode: 'simple',
				qrErrorLevel: 'Q',
				barcode1d,
				customQrPayload: 'F/{id:0}/{vendor.name}/{extra.lot}/{vendor.extra.code}'
			}
		});
		const urlTemplate = 'F/{filament.id}/{vendor.name}/{filament.extra.lot}/{vendor.extra.code}';
		const types = barcode1d === 'code128' ? ['barcode', 'qr'] : ['qr'];
		expect(design.elements.map((e) => e.type)).toEqual(types);
		expect(design.elements.find((e) => e.type === 'qr')).toMatchObject({ logo: false, ec: 'Q' });
		for (const el of design.elements) {
			if (el.type !== 'qr' && el.type !== 'barcode') throw new Error('Expected a code element');
			expect(el).toMatchObject({ encoding: 'custom', urlTemplate });
			expect(qrContent(el, id, { baseUrl: '', kind: design.kind }, binding)).toBe(
				`F/${id}/Test Maker/A12/TM`
			);
		}
	});

	it('keeps the default filament code when the preset shows only the barcode', () => {
		const design = filamentPresetToDesign({
			labelSettings: { customQrPayload: '', showQRCodeMode: 'no', showContent: false, barcode1d: 'code128' }
		});
		expect(design.elements).toEqual([expect.objectContaining({ type: 'barcode', encoding: 'scheme' })]);
		const [el] = design.elements;
		if (el.type !== 'barcode') throw new Error('Expected a barcode element');
		expect(qrContent(el, id, { baseUrl: '', kind: design.kind })).toBe(`WEB+SPOOLMAN:F-${id}`);
	});
});

describe('Classic filament QR placement', () => {
	it('keeps a specified QR size and bottom alignment', () => {
		const design = filamentPresetToDesign({
			template: Array.from({ length: 8 }, () => 'A full-width label line').join('\n'),
			labelSettings: { qrSize: 10, qrPadding: 2, qrPlacement: 'bottom' }
		});
		const qr = design.elements.find((el) => el.type === 'qr');
		const text = design.elements.find((el) => el.type === 'text');
		expect(qr).toMatchObject({ size: 10, x: (design.label.w - 10) / 2, y: design.label.h - 13 });
		if (!qr || !text) throw new Error('Expected the text element and QR code');
		expect(text.y + text.maxH!).toBeLessThanOrEqual(qr.y - 2);
	});
});
