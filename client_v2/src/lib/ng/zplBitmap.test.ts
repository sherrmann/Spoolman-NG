import { describe, expect, it } from 'vitest';
import { bitmapToZpl } from './zplBitmap';

function bitmap(width: number, height: number) {
	const data = new Uint8ClampedArray(width * height * 4);
	return { data, width, height };
}

describe('bitmapToZpl', () => {
	it('packs rows leftmost bit first and pads each row with white', () => {
		const image = bitmap(9, 2);
		for (const black of [0, 7, 8, 10]) image.data[black * 4 + 3] = 255;

		expect(bitmapToZpl(image)).toBe('^XA\n^FO0,0\n^GFA,4,4,2,81804000\n^FS\n^XZ');
	});

	it('applies the Classic RGBA luminance cutoff and treats low alpha as white', () => {
		const image = bitmap(6, 1);
		image.data.set([
			0,
			0,
			0,
			0, // transparent black
			0,
			0,
			0,
			127, // below the alpha cutoff
			0,
			0,
			0,
			128, // at the alpha cutoff
			255,
			0,
			0,
			255, // dark red
			0,
			255,
			0,
			255, // light green
			129,
			129,
			129,
			255 // above the luminance cutoff
		]);

		expect(bitmapToZpl(image)).toContain('^GFA,1,1,1,30');
	});

	it('fits exactly 99,999 bytes into one graphic field', () => {
		// 123 bytes per (padded) row × 813 rows.
		const commands = bitmapToZpl(bitmap(977, 813)).split('\n');
		expect(commands).toHaveLength(5);
		expect(commands[1]).toBe('^FO0,0');
		const [command, transmitted, graphic, stride, pixels] = commands[2].split(',');
		expect([command, transmitted, graphic, stride]).toEqual(['^GFA', '99999', '99999', '123']);
		expect(pixels).toHaveLength(199_998);
		expect(/^0+$/.test(pixels)).toBe(true);
	});

	it('splits only between rows and places each field at its original top row', () => {
		// 101 bytes per row allows 990 complete rows per field (99,990 bytes).
		const image = bitmap(801, 1981);
		for (const [row, col] of [
			[0, 0],
			[989, 800],
			[990, 7],
			[1979, 800],
			[1980, 1]
		]) {
			image.data[(row * image.width + col) * 4 + 3] = 255;
		}

		const commands = bitmapToZpl(image).split('\n');
		expect(commands.filter((line) => line.startsWith('^FO'))).toEqual(['^FO0,0', '^FO0,990', '^FO0,1980']);
		const graphics = commands.filter((line) => line.startsWith('^GFA')).map((line) => line.split(','));
		expect(graphics.map((field) => field.slice(1, 4))).toEqual([
			['99990', '99990', '101'],
			['99990', '99990', '101'],
			['101', '101', '101']
		]);
		expect(
			graphics.map(([, , , , pixels]) => ({
				first: pixels.slice(0, 2),
				last: pixels.slice(-2),
				hexChars: pixels.length,
				middleIsWhite: /^0*$/.test(pixels.slice(2, -2))
			}))
		).toEqual([
			{ first: '80', last: '80', hexChars: 199_980, middleIsWhite: true },
			{ first: '01', last: '80', hexChars: 199_980, middleIsWhite: true },
			{ first: '40', last: '00', hexChars: 202, middleIsWhite: true }
		]);
		expect(commands.filter((line) => line === '^FS')).toHaveLength(3);
		expect(commands[0]).toBe('^XA');
		expect(commands.at(-1)).toBe('^XZ');
	});

	it('rejects invalid raster dimensions and incomplete RGBA data', () => {
		expect(() => bitmapToZpl(bitmap(0, 1))).toThrow(RangeError);
		expect(() => bitmapToZpl({ ...bitmap(1, 1), width: 2 })).toThrow(RangeError);
	});
});
