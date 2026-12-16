import { describe, expect, it } from 'vitest';
import { buildArriveBody } from './arriveBody';

describe('buildArriveBody', () => {
	it('guards the displayed count for partial and full lines, and drops unselected lines', () => {
		const body = buildArriveBody(
			[
				{ lineId: 1, quantity: 2, outstanding: 4, selected: true }, // partial -> split
				{ lineId: 2, quantity: 1, outstanding: 1, selected: true }, // full -> no quantity
				{ lineId: 3, quantity: 3, outstanding: 3, selected: false } // unchecked -> omitted
			],
			true,
			7
		);
		expect(body).toEqual({
			lines: [
				{ line_id: 1, quantity: 2, expected_quantity: 4 },
				{ line_id: 2, expected_quantity: 1 }
			],
			create_spools: true,
			location_id: 7
		});
	});

	it('omits location_id when no location chosen and drops zero-quantity lines', () => {
		const body = buildArriveBody([{ lineId: 1, quantity: 0, outstanding: 2, selected: true }], false);
		expect(body).toEqual({ lines: [], create_spools: false });
	});
});
