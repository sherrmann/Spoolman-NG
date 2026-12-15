import { getJson } from '$lib/api/http';
import { parseSetting, type SettingResponse } from '$lib/api/settings';
import { paperSize } from './paper';
import {
	DEFAULT_LAYOUT,
	type LabelDesign,
	type LabelElement,
	type PaperName,
	type PrintLayout,
	type QrElement
} from './types';

// Convert Classic print presets into Svelte label designs. The designer uses
// the Classic print grid to size a QR-and-text layout, and each preset's entity
// determines how its legacy field paths are interpreted.

// --- v1 shapes (subset we read) --------------------------------------------
// Mirrors client/src/pages/printing/printing.tsx.

interface V1PrintSettings {
	id?: string;
	name?: string;
	margin?: { top: number; bottom: number; left: number; right: number };
	printerMargin?: { top: number; bottom: number; left: number; right: number };
	spacing?: { horizontal: number; vertical: number };
	columns?: number;
	rows?: number;
	skipItems?: number;
	itemCopies?: number;
	paperSize?: string;
	customPaperSize?: { width: number; height: number };
	borderShowMode?: 'none' | 'border' | 'grid';
}
interface V1LabelSettings {
	showContent?: boolean;
	showQRCodeMode?: 'no' | 'simple' | 'withIcon';
	qrErrorLevel?: QrElement['ec'];
	qrSize?: number;
	qrPadding?: number;
	qrPlacement?: 'left' | 'top' | 'bottom';
	barcode1d?: 'none' | 'code128';
	customQrPayload?: string;
	textSize?: number;
	printSettings?: V1PrintSettings;
}
export interface V1Preset {
	template?: string;
	labelSettings?: V1LabelSettings;
}

// The v1 default template (used when a preset stored no explicit template), before
// path rewriting. Kept verbatim from spoolQrCodePrintingDialog.tsx.
const V1_SPOOL_DEFAULT_TEMPLATE = `**{filament.vendor.name} - {filament.name}
#{id} - {filament.material}**
Spool Weight: {filament.spool_weight} g
{ET: {filament.settings_extruder_temp} °C}
{BT: {filament.settings_bed_temp} °C}
{Lot Nr: {lot_nr}}
{{comment}}
{filament.comment}
{filament.vendor.comment}`;

// The separate Classic filament dialog renders these paths on the filament itself.
const V1_FILAMENT_DEFAULT_TEMPLATE = `**{vendor.name} - {name}
#{id} - {material}**
{Diameter: {diameter} mm}
{Weight: {weight} g}
{Spool Weight: {spool_weight} g}
{ET: {settings_extruder_temp} °C}
{BT: {settings_bed_temp} °C}
{Article: {article_number}}
{{comment}}
{comment}
{vendor.comment}`;

// v1 placeholder path → v2 resolver path (see labels/template.ts). Paths already
// identical in both (filament.name/material/price/density/diameter/weight/comment,
// filament.registered) are omitted — they pass through unchanged. Paths with no v2
// equivalent (e.g. remaining_length, archived) are left as-is and resolve to "?".
const PATH_MAP: Record<string, string> = {
	// Spool
	id: 'spool.id',
	registered: 'spool.registered',
	first_used: 'spool.firstUsed',
	last_used: 'spool.lastUsed',
	location: 'spool.location',
	article_number: 'spool.articleNumber',
	spool_type: 'spool.spoolType',
	lot_nr: 'spool.lot',
	comment: 'spool.comment',
	price: 'spool.price',
	remaining_weight: 'spool.remaining',
	initial_weight: 'spool.initial',
	used_weight: 'spool.used',
	// v1 offered the spool's own tare weight as a bare `spool_weight`. It had no v2
	// equivalent until the spool gained the field back (#1013), so a migrated design
	// using it resolved to "?".
	spool_weight: 'spool.spoolWeight',
	// Filament
	'filament.spool_weight': 'filament.spoolWeight',
	'filament.settings_extruder_temp': 'filament.nozzleTemp',
	'filament.settings_bed_temp': 'filament.bedTemp',
	'filament.color_hex': 'filament.color',
	'filament.article_number': 'filament.articleNumber',
	'filament.external_id': 'filament.externalId',
	// Vendor (v1 nested it under filament)
	'filament.vendor.name': 'vendor.name',
	'filament.vendor.comment': 'vendor.comment',
	'filament.vendor.empty_spool_weight': 'vendor.emptyWeight',
	'filament.vendor.external_id': 'vendor.externalId',
	'filament.vendor.registered': 'vendor.registered'
};

/** Rewrite a v1 template's `{path}` tokens to the v2 field paths. */
export function migrateTemplate(template: string): string {
	let out = template;
	// Extra-field prefixes: v1 spool extras are bare `extra.*`; vendor extras are
	// nested under filament. Do the longer vendor form first.
	out = out.split('{filament.vendor.extra.').join('{vendor.extra.');
	out = out.split('{extra.').join('{spool.extra.');
	// Fixed paths. A path always sits inside its own braces (both the bare `{path}`
	// and the wrapped `{prefix{path}suffix}` forms), so replacing `{v1}` → `{v2}`
	// is unambiguous.
	for (const [v1, v2] of Object.entries(PATH_MAP)) {
		out = out.split(`{${v1}}`).join(`{${v2}}`);
	}
	return out;
}

const FILAMENT_PATH_MAP: Record<string, string> = {
	id: 'filament.id',
	registered: 'filament.registered',
	name: 'filament.name',
	material: 'filament.material',
	price: 'filament.price',
	density: 'filament.density',
	diameter: 'filament.diameter',
	weight: 'filament.weight',
	spool_weight: 'filament.spoolWeight',
	article_number: 'filament.articleNumber',
	comment: 'filament.comment',
	settings_extruder_temp: 'filament.nozzleTemp',
	settings_bed_temp: 'filament.bedTemp',
	color_hex: 'filament.color',
	external_id: 'filament.externalId',
	'vendor.empty_spool_weight': 'vendor.emptyWeight',
	'vendor.external_id': 'vendor.externalId'
};

function migrateFilamentTemplate(template: string): string {
	// Only replace whole innermost tokens. Vendor extras and normalized paths can
	// pass through. vendor.id, multi_color_hexes, multi_color_direction and general
	// Classic formatting have no direct Svelte resolver and stay in the template.
	return template.replace(/\{([^{}]+)\}/g, (token, path: string) => {
		if (/^id:0+$/.test(path)) return '{filament.id}';
		if (path.startsWith('extra.')) return `{filament.${path}}`;
		return Object.hasOwn(FILAMENT_PATH_MAP, path) ? `{${FILAMENT_PATH_MAP[path]}}` : token;
	});
}

/** Map a v1 paper name to the closest v2 paper + custom dimensions. */
function mapPaper(ps: V1PrintSettings): { paper: PaperName; custom: { w: number; h: number } } {
	const known: PaperName[] = ['A4', 'A3', 'A5', 'Letter', 'Legal'];
	const custom = {
		w: ps.customPaperSize?.width ?? DEFAULT_LAYOUT.custom.w,
		h: ps.customPaperSize?.height ?? DEFAULT_LAYOUT.custom.h
	};
	const size = ps.paperSize ?? 'A4';
	// v2 dropped Tabloid — carry it over as a custom size so the sheet stays right.
	if (size === 'Tabloid') return { paper: 'custom', custom: { w: 279, h: 432 } };
	if (size === 'custom') return { paper: 'custom', custom };
	if (known.includes(size as PaperName)) return { paper: size as PaperName, custom };
	return { paper: 'A4', custom };
}

function mapLayout(ps: V1PrintSettings): PrintLayout {
	const { paper, custom } = mapPaper(ps);
	return {
		mode: 'sheet',
		// v1 had no DPI setting and could only export PNG, so migrated designs start
		// at the defaults for both.
		dpi: DEFAULT_LAYOUT.dpi,
		exportFormat: DEFAULT_LAYOUT.exportFormat,
		paper,
		custom,
		landscape: false,
		// v1 users paired negative margins with a printer margin to pull an oversized
		// grid cell back onto a label-sized page. Clamped, the safe-zone alone gives the
		// same inset and the label is sized to the paper instead of that cell (#1149).
		margin: {
			t: Math.max(0, ps.margin?.top ?? DEFAULT_LAYOUT.margin.t),
			b: Math.max(0, ps.margin?.bottom ?? DEFAULT_LAYOUT.margin.b),
			l: Math.max(0, ps.margin?.left ?? DEFAULT_LAYOUT.margin.l),
			r: Math.max(0, ps.margin?.right ?? DEFAULT_LAYOUT.margin.r)
		},
		safe: {
			t: ps.printerMargin?.top ?? 0,
			b: ps.printerMargin?.bottom ?? 0,
			l: ps.printerMargin?.left ?? 0,
			r: ps.printerMargin?.right ?? 0
		},
		columns: Math.max(1, Math.round(ps.columns ?? 3)),
		spacing: { h: ps.spacing?.horizontal ?? 0, v: ps.spacing?.vertical ?? 0 },
		skip: Math.max(0, ps.skipItems ?? 0),
		copies: Math.max(1, ps.itemCopies ?? 1),
		// v2 has no separate "grid" mode; fold it into a plain border.
		border: ps.borderShowMode === 'none' ? 'none' : 'border'
	};
}

/**
 * Recreate the v1 label size, which was derived from the grid rather than stored:
 * the usable area split into columns × rows, minus the spacing. Guarded so a
 * degenerate preset can't produce a zero/negative canvas.
 */
function deriveLabelSize(ps: V1PrintSettings, layout: PrintLayout): { w: number; h: number } {
	const page = paperSize(layout);
	const cols = layout.columns;
	const rows = Math.max(1, Math.round(ps.rows ?? 8));
	const usableW = page.w - layout.margin.l - layout.margin.r;
	const usableH = page.h - layout.margin.t - layout.margin.b;
	const w = (usableW - layout.spacing.h) / cols - layout.spacing.h;
	const h = (usableH - layout.spacing.v) / rows - layout.spacing.v;
	const round = (n: number) => Math.round(n * 10) / 10;
	return { w: Math.max(10, round(w)), h: Math.max(8, round(h)) };
}

function filamentQrLayout(
	ls: V1LabelSettings,
	label: { w: number; h: number },
	contentTop: number,
	showText: boolean
) {
	const pad = 1;
	const above = ls.qrPlacement === 'top';
	const below = ls.qrPlacement === 'bottom';
	const stacked = above || below;
	const width = label.w - 2 * pad - (showText && !stacked ? 5 : 0);
	const height = label.h - contentTop - pad - (showText && stacked ? 4 : 0);
	const available = Math.max(1, Math.min(width, height));
	const padding = Math.min(Math.max(0, ls.qrPadding ?? 2), (available - 1) / 2);
	const auto = showText ? (stacked ? height / 2 : Math.max(6, label.w * 0.45)) : available;
	const size = Math.min(Math.max(1, ls.qrSize ?? auto), available - 2 * padding);
	const x = stacked ? (label.w - size) / 2 : pad + padding;
	const y = above
		? contentTop + padding
		: below
			? label.h - pad - padding - size
			: contentTop + (label.h - contentTop - pad - size) / 2;

	return {
		qr: { x, y, size },
		textX: stacked ? pad : x + size + padding + pad,
		textY: above ? y + size + padding + pad : contentTop,
		textH: below ? Math.max(0.5, y - padding - pad - contentTop) : undefined
	};
}

/** Build the barcode, QR and text elements for a Classic preset. */
function buildElements(
	ls: V1LabelSettings,
	id: string,
	size: { w: number; h: number },
	template: string,
	{ ec, ...code }: Pick<QrElement, 'encoding' | 'urlTemplate' | 'ec'>,
	filament: boolean
): LabelElement[] {
	const pad = 1;
	const mode = ls.showQRCodeMode ?? 'withIcon';
	const showQr = mode !== 'no';
	const showText = ls.showContent !== false;
	const elements: LabelElement[] = [];

	let contentTop = pad;
	if (ls.barcode1d === 'code128') {
		const height = showQr || showText ? Math.min(5, (size.h - 3 * pad) / 3) : size.h - 2 * pad;
		elements.push({
			id: id + '-barcode',
			type: 'barcode',
			x: pad,
			y: pad,
			w: size.w - 2 * pad,
			h: height,
			...code
		});
		contentTop += height + pad;
	}

	let textX = pad;
	let textY = contentTop;
	let textH: number | undefined;
	if (showQr) {
		const availableHeight = size.h - contentTop - pad;
		const qrSize = Math.min(Math.max(6, size.w * 0.45), availableHeight);
		const geometry = filament
			? filamentQrLayout(ls, size, contentTop, showText)
			: {
					qr: { x: pad, y: contentTop + (availableHeight - qrSize) / 2, size: qrSize },
					textX: pad + qrSize + pad,
					textY: contentTop,
					textH: undefined
				};
		elements.push({
			id: `${id}-qr`,
			type: 'qr',
			...geometry.qr,
			ec,
			...code,
			logo: mode === 'withIcon'
		});
		textX = geometry.textX;
		textY = geometry.textY;
		textH = geometry.textH;
	}

	if (showText) {
		elements.push({
			id: `${id}-t`,
			type: 'text',
			x: textX,
			y: textY,
			...(textH !== undefined ? { maxH: textH } : {}),
			w: Math.max(4, size.w - textX - pad),
			fontSize: ls.textSize ?? 3,
			bold: false,
			align: 'left',
			color: '#000000',
			wrap: true,
			template
		});
	}
	return elements;
}

let counter = 0;
function uid(): string {
	if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
	return `v1-${Date.now()}-${counter++}`;
}

function convertPreset(preset: V1Preset, kind: 'spool' | 'filament', id: string): LabelDesign {
	const ls = preset.labelSettings ?? {};
	const ps = ls.printSettings ?? {};
	const layout = mapLayout(ps);
	const label = deriveLabelSize(ps, layout);
	const filament = kind === 'filament';
	const migrate = filament ? migrateFilamentTemplate : migrateTemplate;
	const template = migrate(
		preset.template ?? (filament ? V1_FILAMENT_DEFAULT_TEMPLATE : V1_SPOOL_DEFAULT_TEMPLATE)
	);
	const code: Pick<QrElement, 'encoding' | 'urlTemplate'> =
		ls.customQrPayload && (filament || ls.barcode1d === 'code128')
			? { encoding: 'custom', urlTemplate: migrate(ls.customQrPayload.replace(/\{id:0+\}/g, '{id}')) }
			: { encoding: 'scheme' };

	return {
		id,
		name: ps.name || 'Imported label',
		kind,
		label,
		elements: buildElements(
			ls,
			id,
			label,
			template,
			{ ...code, ec: filament ? (ls.qrErrorLevel ?? 'H') : 'H' },
			filament
		),
		layout
	};
}

/** Convert a single Classic spool preset into a Svelte design. */
export function presetToDesign(preset: V1Preset): LabelDesign {
	return convertPreset(preset, 'spool', uid());
}

/** Convert a Classic filament preset, optionally reusing an identity supplied by the importer. */
export function filamentPresetToDesign(preset: V1Preset, id = uid()): LabelDesign {
	return convertPreset(preset, 'filament', id);
}

/**
 * Read the v1 `print_presets` setting and convert it to v2 designs. Returns an
 * empty array when v1 was never used or on any error — this runs unattended at
 * first load and must never throw.
 */
export async function importV1Presets(): Promise<LabelDesign[]> {
	try {
		const s = await getJson<SettingResponse>('/setting/print_presets');
		if (!s?.is_set) return [];
		const presets = parseSetting<V1Preset[]>(s, []);
		if (!Array.isArray(presets) || presets.length === 0) return [];
		return presets.map(presetToDesign);
	} catch (e) {
		console.error('Failed to import v1 print presets', e);
		return [];
	}
}
