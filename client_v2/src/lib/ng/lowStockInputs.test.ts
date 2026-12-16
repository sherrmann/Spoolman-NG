import { afterEach, expect, it, vi } from 'vitest';
import {
	loadFreshLowStockInputs,
	loadInitialLowStockInputs,
	retireInitialLowStockInputs
} from './lowStockInputs';

vi.mock('$lib/api/config', () => ({ API_BASE: 'http://spoolman.test/api/v1' }));
afterEach(() => vi.unstubAllGlobals());

const INPUTS = ['/api/v1/filament', '/api/v1/setting/low_stock_fallback_g'];

it('preserves the exact order id in the filament summary', async () => {
	vi.stubGlobal('fetch', (url: string) => {
		const { pathname } = new URL(url);
		if (pathname === INPUTS[0]) {
			return Promise.resolve(
				new Response(
					'[{"id":1,"remaining_weight":40,"on_order":{"order_id":9223372036854775807,"ordered_at":"2026-07-10T00:00:00Z"}},{"id":2,"on_order":null}]'
				)
			);
		}
		if (pathname === INPUTS[1]) return Promise.resolve(Response.json({ value: '150' }));
		throw new Error(`Unexpected request: ${pathname}`);
	});

	const { filaments } = await loadInitialLowStockInputs(new AbortController().signal);
	expect(filaments.map((filament) => filament.onOrder)).toEqual([
		{ orderId: '9223372036854775807', orderedAt: '2026-07-10T00:00:00Z' },
		undefined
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
	const leaving = loadInitialLowStockInputs(controller.signal);
	const staying = loadInitialLowStockInputs(new AbortController().signal);
	expect(issued.map(({ path }) => path)).toEqual(INPUTS);

	const aborted = expect(leaving).rejects.toMatchObject({ name: 'AbortError' });
	controller.abort();
	await aborted;
	expect(issued.every(({ signal }) => !signal.aborted)).toBe(true);
	issued.forEach((read) => read.reply(175));
	await expect(staying).resolves.toEqual({ filaments: [], fallbackG: 175 });

	const later = loadInitialLowStockInputs(new AbortController().signal);
	expect(issued.map(({ path }) => path)).toEqual([...INPUTS, ...INPUTS]);
	issued.slice(INPUTS.length).forEach((read) => read.reply(200));
	await expect(later).resolves.toMatchObject({ fallbackG: 200 });
});

it('aborts and detaches a startup batch immediately when the last waiter leaves', async () => {
	const issued = holdReads();
	const controller = new AbortController();
	const leaving = loadInitialLowStockInputs(controller.signal);
	const aborted = expect(leaving).rejects.toMatchObject({ name: 'AbortError' });
	controller.abort();
	expect(issued).toHaveLength(INPUTS.length);
	expect(issued.every(({ signal }) => signal.aborted)).toBe(true);

	const next = loadInitialLowStockInputs(new AbortController().signal);
	expect(issued).toHaveLength(INPUTS.length * 2);
	issued.slice(0, INPUTS.length).forEach((read) => read.reply(125));
	issued.slice(INPUTS.length).forEach((read) => read.reply(225));
	await aborted;
	await expect(next).resolves.toMatchObject({ fallbackG: 225 });
});

it('retires prior startup reads on a refresh without detaching the next startup batch', async () => {
	const issued = holdReads();
	const original = loadInitialLowStockInputs(new AbortController().signal);
	const refresh = loadFreshLowStockInputs(new AbortController().signal);
	const next = loadInitialLowStockInputs(new AbortController().signal);
	expect(issued.map(({ path }) => path)).toEqual([...INPUTS, ...INPUTS, ...INPUTS]);

	issued.slice(0, INPUTS.length).forEach((read) => read.reply(100));
	await expect(original).resolves.toMatchObject({ fallbackG: 100 });
	const joinedNext = loadInitialLowStockInputs(new AbortController().signal);
	expect(issued).toHaveLength(INPUTS.length * 3);

	issued.slice(INPUTS.length, INPUTS.length * 2).forEach((read) => read.reply(200));
	issued.slice(INPUTS.length * 2).forEach((read) => read.reply(300));
	await expect(refresh).resolves.toMatchObject({ fallbackG: 200 });
	await expect(next).resolves.toMatchObject({ fallbackG: 300 });
	await expect(joinedNext).resolves.toMatchObject({ fallbackG: 300 });
});

it('excludes reads started before a live event while its refresh is pending', async () => {
	const issued = holdReads();
	const badge = loadInitialLowStockInputs(new AbortController().signal);

	retireInitialLowStockInputs();
	const mountingPage = loadInitialLowStockInputs(new AbortController().signal);
	expect(issued).toHaveLength(INPUTS.length * 2);

	issued.slice(INPUTS.length).forEach((read) => read.reply(200));
	await expect(mountingPage).resolves.toMatchObject({ fallbackG: 200 });
	issued.slice(0, INPUTS.length).forEach((read) => read.reply(100));
	await expect(badge).resolves.toMatchObject({ fallbackG: 100 });
});
