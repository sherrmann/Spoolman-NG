import { describe, expect, it } from 'vitest';
import { code128Bars } from './code128';

function runWidths(modules: boolean[]): string {
	let widths = '';
	for (let start = 0; start < modules.length;) {
		let end = start + 1;
		while (end < modules.length && modules[end] === modules[start]) end++;
		widths += String(end - start);
		start = end;
	}
	return widths;
}

describe('code128Bars', () => {
	it('encodes Start B, both data symbols, the weighted checksum, and Stop', () => {
		const modules = code128Bars('AB');
		// A = 33, B = 34. The checksum is (104 + 33 + 2 × 34) mod 103 = 102.
		expect(runWidths(modules)).toBe('211214' + '111323' + '131123' + '411131' + '2331112');
		expect(modules[0]).toBe(true);
		expect(modules.at(-1)).toBe(true);
		expect(modules).toHaveLength(57);
	});

	it('keeps the endpoints of printable ASCII, including a leading space', () => {
		expect(runWidths(code128Bars(' ~'))).toBe('211214' + '212222' + '131141' + '411212' + '2331112');
	});

	it('preserves each digit of a 64-bit Spoolman spool code', () => {
		const scheme =
			'311321 132113 131123 231212 213113 313121 133121 133121 132131 113123 111323 113321 321221 213113 122132';
		const id =
			'321122 223211 223211 221132 221132 312131 223211 123122 221132 223112 311222 213212 221231 312131 312131 213212 311222 123122 312131';
		expect(runWidths(code128Bars('WEB+SPOOLMAN:S-9223372036854775807'))).toBe(
			['211214', scheme, id, '221114', '2331112'].join('').replaceAll(' ', '')
		);
	});

	it('encodes a base-path URL with an exact filament ID', () => {
		const payload = 'https://printer.example/spoolman/filament/show/9007199254740993';
		const modules = code128Bars(payload);
		expect(modules).toHaveLength(11 * (payload.length + 2) + 13);
		// The last digits 0993, checksum 78, and Stop.
		expect(
			runWidths(modules).endsWith('123122' + '321122' + '321122' + '221132' + '241112' + '2331112')
		).toBe(true);
	});

	it.each(['', 'WEB+SPOOLMAN:S-4é2', 'A\u0000B', 'A\nB', 'A\u007fB', 'A🙂B'])(
		'rejects an empty or unsupported payload without changing it (%j)',
		(payload) => {
			expect(code128Bars(payload)).toEqual([]);
		}
	);
});
