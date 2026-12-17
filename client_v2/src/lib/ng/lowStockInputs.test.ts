import { afterEach, expect, it, vi } from 'vitest';
import { loadSharedLowStockInputs, retirePendingLowStockInputs } from './lowStockInputs';

vi.mock('$lib/api/config', () => ({ API_BASE: 'http://spoolman.test/api/v1' }));
afterEach(() => vi.unstubAllGlobals());

const INPUTS = ['/api/v1/stats/home-filaments', '/api/v1/setting/low_stock_fallback_g'];

it('preserves exact IDs and deduplicates embedded manufacturers', async () => {
	vi.stubGlobal('fetch', (url: string) => {
		const { pathname } = new URL(url);
		if (pathname === INPUTS[0]) {
			return Promise.resolve(
				new Response(
					`[
						{"id":9007199254740992,"remaining_weight":0,"low_stock_threshold":0,"price":0,
						 "multi_color_hexes":"AABBCCDD,112233","multi_color_direction":"longitudinal",
						 "vendor":{"id":9223372036854775806,"name":"Maker"},
						 "on_order":{"order_id":9223372036854775807,"ordered_at":"2026-07-10T00:00:00Z"}},
						{"id":9007199254740993,"remaining_weight":40,"low_stock_threshold":null,
						 "vendor":{"id":9223372036854775806,"name":"Maker"},"on_order":null},
						{"id":9223372036854775807,"remaining_weight":0}
					]`
				)
			);
		}
		if (pathname === INPUTS[1]) return Promise.resolve(Response.json({ value: '150' }));
		throw new Error(`Unexpected request: ${pathname}`);
	});

	const { filaments, vendors } = await loadSharedLowStockInputs(new AbortController().signal);
	expect(filaments.map((filament) => filament.id)).toEqual([
		'9007199254740992',
		'9007199254740993',
		'9223372036854775807'
	]);
	expect(filaments[0]).toMatchObject({
		price: 0,
		lowStockThreshold: 0,
		remainingWeight: 0,
		colors: ['#AABBCCDD', '#112233'],
		multiColorDirection: 'longitudinal'
	});
	expect(filaments[1].lowStockThreshold).toBeUndefined();
	expect(filaments.map((filament) => filament.onOrder)).toEqual([
		{ orderId: '9223372036854775807', orderedAt: '2026-07-10T00:00:00Z' },
		undefined,
		undefined
	]);
	expect(filaments.map((filament) => filament.vendorId)).toEqual([
		'9223372036854775806',
		'9223372036854775806',
		''
	]);
	expect(vendors.map(({ id, name }) => ({ id, name }))).toEqual([
		{ id: '9223372036854775806', name: 'Maker' }
	]);
});

function holdReads() {
	const issued: { path: string; signal: AbortSignal; reply(fallbackG: number): void }[] = [];
	vi.stubGlobal('fetch', (url: string, { signal }: RequestInit) => {
		if (!signal) throw new Error('Expected an abort signal');
		const { pathname: path } = new URL(url);
		// Let even cancelled reads finish late so the tests can exercise the cleanup race.
		return new Promise<Response>((resolve) => {
			issued.push({
				path,
				signal,
				reply: (value) => resolve(Response.json(path === INPUTS[1] ? { value: String(value) } : []))
			});
		});
	});
	return issued;
}

it('lets one startup waiter leave and starts a new batch after the other finishes', async () => {
	const issued = holdReads();
	const controller = new AbortController();
	const leaving = loadSharedLowStockInputs(controller.signal);
	const staying = loadSharedLowStockInputs(new AbortController().signal);
	expect(issued.map(({ path }) => path)).toEqual(INPUTS);

	const aborted = expect(leaving).rejects.toMatchObject({ name: 'AbortError' });
	controller.abort();
	await aborted;
	expect(issued.every(({ signal }) => !signal.aborted)).toBe(true);
	issued.forEach((read) => read.reply(175));
	await expect(staying).resolves.toEqual({ filaments: [], vendors: [], fallbackG: 175 });

	const later = loadSharedLowStockInputs(new AbortController().signal);
	expect(issued.map(({ path }) => path)).toEqual([...INPUTS, ...INPUTS]);
	issued.slice(INPUTS.length).forEach((read) => read.reply(200));
	await expect(later).resolves.toMatchObject({ fallbackG: 200 });
});

it('aborts and detaches a startup batch immediately when the last waiter leaves', async () => {
	const issued = holdReads();
	const controller = new AbortController();
	const leaving = loadSharedLowStockInputs(controller.signal);
	const aborted = expect(leaving).rejects.toMatchObject({ name: 'AbortError' });
	controller.abort();
	expect(issued).toHaveLength(INPUTS.length);
	expect(issued.every(({ signal }) => signal.aborted)).toBe(true);

	const next = loadSharedLowStockInputs(new AbortController().signal);
	expect(issued).toHaveLength(INPUTS.length * 2);
	issued.slice(0, INPUTS.length).forEach((read) => read.reply(125));
	issued.slice(INPUTS.length).forEach((read) => read.reply(225));
	await aborted;
	await expect(next).resolves.toMatchObject({ fallbackG: 225 });
});

it('shares fresh reads after retiring prior inputs even if those inputs finish first', async () => {
	const issued = holdReads();
	const original = loadSharedLowStockInputs(new AbortController().signal);
	retirePendingLowStockInputs();
	const refresh = loadSharedLowStockInputs(new AbortController().signal);
	const next = loadSharedLowStockInputs(new AbortController().signal);
	expect(issued.map(({ path }) => path)).toEqual([...INPUTS, ...INPUTS]);

	issued.slice(0, INPUTS.length).forEach((read) => read.reply(100));
	await expect(original).resolves.toMatchObject({ fallbackG: 100 });
	const joinedNext = loadSharedLowStockInputs(new AbortController().signal);
	expect(issued).toHaveLength(INPUTS.length * 2);

	issued.slice(INPUTS.length).forEach((read) => read.reply(200));
	await expect(refresh).resolves.toMatchObject({ fallbackG: 200 });
	await expect(next).resolves.toMatchObject({ fallbackG: 200 });
	await expect(joinedNext).resolves.toMatchObject({ fallbackG: 200 });
});

it('excludes reads started before a live event while its refresh is pending', async () => {
	const issued = holdReads();
	const badge = loadSharedLowStockInputs(new AbortController().signal);

	retirePendingLowStockInputs();
	const mountingPage = loadSharedLowStockInputs(new AbortController().signal);
	expect(issued).toHaveLength(INPUTS.length * 2);

	issued.slice(INPUTS.length).forEach((read) => read.reply(200));
	await expect(mountingPage).resolves.toMatchObject({ fallbackG: 200 });
	issued.slice(0, INPUTS.length).forEach((read) => read.reply(100));
	await expect(badge).resolves.toMatchObject({ fallbackG: 100 });
});
