import type { BarcodeElement, LabelElement, LabelKind, QrElement } from './types';
import { resolveCodeTemplate, resolveTemplate, type LabelBinding } from './template';
import { qrContent, qrPathData } from './qr';
import { code128Bars } from '$lib/ng/code128';

// The editor and print export share these Konva shape specs in millimeters.
// Codes contain a white background, a module path, and an optional QR logo.

export interface RenderContext {
	/** Bound spool/filament data; when absent the design renders in "template" preview. */
	binding?: LabelBinding;
	baseUrl: string;
	/** Whether the design labels spools or filaments. Defaults to `spool`. */
	kind?: LabelKind;
	/** Set for print rasters so Code 128 uses whole printer dots per module. */
	pxPerMm?: number;
}

export type ShapeSpec =
	| { kind: 'rect'; config: Record<string, unknown> }
	| { kind: 'text'; config: Record<string, unknown> }
	| {
			kind: 'textclip';
			x: number;
			y: number;
			width: number;
			clipHeight: number;
			config: Record<string, unknown>;
	  }
	| { kind: 'code'; x: number; y: number; width: number; height: number; pathData: string; logo: boolean };

const PLACEHOLDER_SWATCH = '#9aa0a6';

// Ring thickness (mm) for the swatch's definition border. The printed/canvas
// swatch is intentionally flat (no gloss) — the glossy sheen lives only in the
// on-screen Swatch.svelte chip — but the ring keeps light colours legible
// against a white label.
const SWATCH_RING = 0.12;

/** Builds the flat colour rect config (fill + definition ring) for a swatch. */
function swatchConfig(x: number, y: number, width: number, height: number, radius: number, colors: string[]) {
	const config: Record<string, unknown> = {
		x,
		y,
		width,
		height,
		cornerRadius: radius,
		stroke: 'rgba(0,0,0,0.35)',
		strokeWidth: SWATCH_RING
	};
	if (colors.length === 0) {
		config.fill = PLACEHOLDER_SWATCH;
	} else if (colors.length === 1) {
		config.fill = colors[0];
	} else {
		// Even gradient stops across the width for multi-color filaments.
		const stops: (number | string)[] = [];
		colors.forEach((hex, i) => {
			stops.push(colors.length === 1 ? 0 : i / (colors.length - 1), hex);
		});
		config.fillLinearGradientStartPoint = { x: 0, y: 0 };
		config.fillLinearGradientEndPoint = { x: width, y: 0 };
		config.fillLinearGradientColorStops = stops;
	}
	return config;
}

/** Geometry (in mm, relative to the QR's top-left) for a centred logo. */
export function qrLogoBox(size: number) {
	// Square (not rounded) so the white backing fully covers the QR modules
	// behind it right into the corners — a rounded corner would carve away
	// white area there and let the black modules peek through.
	const pad = size * 0.285;
	const logo = size * 0.25;
	return {
		pad,
		padXY: (size - pad) / 2,
		logo,
		logoXY: (size - logo) / 2
	};
}

function codeContent(el: QrElement | BarcodeElement, ctx: RenderContext): string {
	const subjectId =
		ctx.kind === 'filament'
			? ctx.binding?.filament?.id
			: ctx.kind === 'location'
				? ctx.binding?.location?.id
				: ctx.binding?.spool?.id;
	if (el.type === 'barcode' && el.encoding === 'custom' && ctx.binding && subjectId !== undefined) {
		return resolveCodeTemplate(el.urlTemplate ?? '', ctx.binding, String(subjectId));
	}
	return qrContent(el, subjectId ?? 0, ctx, subjectId === undefined ? undefined : ctx.binding);
}

const BARCODE_QUIET_MODULES = 10;

function barcodeGeometry(el: BarcodeElement, ctx: RenderContext) {
	const bars = code128Bars(codeContent(el, ctx));
	const columns = bars.length + 2 * BARCODE_QUIET_MODULES;
	const scale = ctx.pxPerMm;
	if (!scale) return { bars, moduleWidth: el.w / columns, left: 0 };
	const firstDot = Math.ceil(el.x * scale);
	const lastDot = Math.floor((el.x + el.w) * scale);
	const dotsPerModule = Math.floor((lastDot - firstDot) / columns);
	const padding = Math.floor((lastDot - firstDot - dotsPerModule * columns) / 2);
	return { bars, moduleWidth: dotsPerModule / scale, left: (firstDot + padding) / scale - el.x };
}

export function barcodePrintProblem(
	el: BarcodeElement,
	ctx: RenderContext,
	label: { w: number; h: number }
): 'payload' | 'size' | undefined {
	const { bars, moduleWidth } = barcodeGeometry(el, ctx);
	if (bars.length === 0) return 'payload';
	if (
		!(moduleWidth > 0 && el.h > 0 && el.x >= 0 && el.y >= 0) ||
		el.x + el.w > label.w ||
		el.y + el.h > label.h
	) {
		return 'size';
	}
}

/** Code backgrounds are opaque. Keep either code clear of the other's quiet zone. */
export function barcodeOverlapsCode(barcode: BarcodeElement, elements: LabelElement[]): boolean {
	return elements.some((other) => {
		if (other.id === barcode.id || (other.type !== 'qr' && other.type !== 'barcode')) return false;
		const width = other.type === 'qr' ? other.size : other.w;
		const height = other.type === 'qr' ? other.size : other.h;
		return (
			barcode.x < other.x + width &&
			other.x < barcode.x + barcode.w &&
			barcode.y < other.y + height &&
			other.y < barcode.y + barcode.h
		);
	});
}

function barcodePath(el: BarcodeElement, ctx: RenderContext): string {
	const { bars, moduleWidth, left } = barcodeGeometry(el, ctx);
	if (!(moduleWidth > 0 && el.h > 0)) return '';
	const path: string[] = [];
	for (let i = 0; i < bars.length; i++) {
		if (!bars[i]) continue;
		const start = i;
		while (bars[i + 1]) i++;
		const x = left + (start + BARCODE_QUIET_MODULES) * moduleWidth;
		const end = x + (i - start + 1) * moduleWidth;
		path.push(`M${x} 0H${end}V${el.h}H${x}Z`);
	}
	return path.join('');
}

export function elementToShape(el: LabelElement, ctx: RenderContext): ShapeSpec {
	switch (el.type) {
		case 'qr':
			return {
				kind: 'code',
				x: el.x,
				y: el.y,
				width: el.size,
				height: el.size,
				pathData: qrPathData(codeContent(el, ctx), el.ec, el.size),
				logo: el.logo
			};
		case 'barcode':
			return {
				kind: 'code',
				x: el.x,
				y: el.y,
				width: el.w,
				height: el.h,
				pathData: barcodePath(el, ctx),
				logo: false
			};
		case 'text': {
			const text = ctx.binding
				? resolveTemplate(el.template, ctx.binding)
				: el.template.replace(/\*\*(.*?)\*\*/gs, '$1');
			const common = {
				text,
				fontSize: el.fontSize,
				fontStyle: el.bold ? 'bold' : 'normal',
				fontFamily: 'sans-serif',
				align: el.align,
				fill: el.color,
				lineHeight: 1.15
			};
			// Default (undefined) wraps, for backward compatibility with older designs.
			if (el.wrap !== false) {
				return {
					kind: 'text',
					config: { x: el.x, y: el.y, width: el.w, height: el.maxH, wrap: 'word', ...common }
				};
			}
			// No wrap: keep each line on one line and clip horizontal overflow to `w`.
			const lines = Math.max(1, text.split('\n').length);
			const clipHeight = Math.min(el.maxH ?? Infinity, el.fontSize * 1.15 * lines + el.fontSize * 0.3);
			// Pin the text height so the transformer box matches the clip (Konva
			// otherwise reports the wrapped height even with wrap disabled).
			return {
				kind: 'textclip',
				x: el.x,
				y: el.y,
				width: el.w,
				clipHeight,
				config: { x: 0, y: 0, width: el.w, height: clipHeight, wrap: 'none', ...common }
			};
		}
		case 'swatch': {
			const colors = ctx.binding?.filament?.colors ?? [];
			return { kind: 'rect', config: swatchConfig(el.x, el.y, el.w, el.h, el.radius, colors) };
		}
		case 'rect': {
			return {
				kind: 'rect',
				config: {
					x: el.x,
					y: el.y,
					width: el.w,
					height: el.h,
					cornerRadius: el.radius,
					fill: el.fill || undefined,
					stroke: el.stroke || undefined,
					strokeWidth: el.strokeWidth
				}
			};
		}
	}
}
