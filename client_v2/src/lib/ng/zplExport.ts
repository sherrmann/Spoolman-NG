import type { LabelExportFormat, RenderedLabel } from '$lib/labels/export/types';
import { ng } from './i18n';
import { bitmapToZpl } from './zplBitmap';

async function encodeZpl(label: RenderedLabel): Promise<Uint8Array> {
	const image = new Image();
	image.src = label.dataUrl;
	await image.decode();
	const canvas = document.createElement('canvas');
	canvas.width = image.naturalWidth;
	canvas.height = image.naturalHeight;
	const pixels = canvas.getContext('2d');
	if (!pixels) throw new Error('Could not read the label image');
	pixels.drawImage(image, 0, 0);
	const bitmap = pixels.getImageData(0, 0, canvas.width, canvas.height);
	return new TextEncoder().encode(bitmapToZpl(bitmap));
}

export const zplFormat: LabelExportFormat = {
	id: 'zpl',
	extension: 'zpl',
	mimeType: 'text/plain',
	zipLevel: 6,
	zipThreshold: 1,
	label: () => 'ZPL',
	description: ({ w, h }) => ng.labels_export_zpl_description({ w, h }),
	encode: encodeZpl
};
