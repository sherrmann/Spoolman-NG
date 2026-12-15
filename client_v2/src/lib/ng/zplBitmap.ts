// ZPL II ^GF limits both byte counts to 99,999. ^FO limits the origin to 32,000 dots.
const MAX_FIELD_BYTES = 99_999;
const MAX_FIELD_ORIGIN = 32_000;
const HEX_BYTES = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, '0').toUpperCase());

/** Convert an 8-bit RGBA raster to ZPL. The raster is already sized in printer dots. */
export function bitmapToZpl({ data, width, height }: Pick<ImageData, 'data' | 'width' | 'height'>): string {
	if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
		throw new RangeError('A ZPL bitmap needs positive whole-dot dimensions.');
	}
	if (data.length !== width * height * 4) {
		throw new RangeError('The RGBA byte count does not match the ZPL bitmap dimensions.');
	}

	// Pad each row with white bits, keeping the leftmost pixel in the most significant bit.
	const bytesPerRow = Math.ceil(width / 8);
	const rowsPerField = Math.floor(MAX_FIELD_BYTES / bytesPerRow);
	if (rowsPerField === 0) throw new RangeError('One bitmap row exceeds the ZPL graphic field size.');
	const lastFieldOrigin = Math.floor((height - 1) / rowsPerField) * rowsPerField;
	if (lastFieldOrigin > MAX_FIELD_ORIGIN) {
		throw new RangeError('The bitmap needs a ZPL field origin beyond 32,000 dots.');
	}

	const packed = new Uint8Array(bytesPerRow * height);
	for (let row = 0; row < height; row++) {
		for (let col = 0; col < width; col++) {
			const pixel = (row * width + col) * 4;
			// Match Classic's luminance and alpha cutoffs. Transparent pixels stay white.
			if (data[pixel + 3] < 128) continue;
			const luminance = 0.299 * data[pixel] + 0.587 * data[pixel + 1] + 0.114 * data[pixel + 2];
			if (luminance < 128) packed[row * bytesPerRow + Math.floor(col / 8)] |= 0x80 >> (col % 8);
		}
	}

	const commands = ['^XA'];
	for (let top = 0; top < height; top += rowsPerField) {
		const bottom = Math.min(top + rowsPerField, height);
		const bytes = packed.subarray(top * bytesPerRow, bottom * bytesPerRow);
		const hex = Array.from(bytes, (byte) => HEX_BYTES[byte]).join('');
		commands.push(`^FO0,${top}`, `^GFA,${bytes.length},${bytes.length},${bytesPerRow},${hex}`, '^FS');
	}
	commands.push('^XZ');
	return commands.join('\n');
}
