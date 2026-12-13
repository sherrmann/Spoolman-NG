import { afterEach, expect, it, vi } from 'vitest';
import {
	loadFreshLowStockInputs,
	loadInitialLowStockInputs,
	retireInitialLowStockInputs
} from './lowStockInputs';

vi.mock('$lib/api/config', () => ({ API_BASE: 'http://spoolman.test/api/v1' }));
afterEach(() => vi.unstubAllGlobals());

const INPUTS = ['/api/v1/filament', '/api/v1/order', '/api/v1/setting/low_stock_fallback_g'];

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
				reply: (value) => resolve(Response.json(path === INPUTS[2] ? { value: String(value) } : []))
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
	await expect(staying).resolves.toEqual({ filaments: [], orders: [], fallbackG: 175 });

	const later = loadInitialLowStockInputs(new AbortController().signal);
	expect(issued.map(({ path }) => path)).toEqual([...INPUTS, ...INPUTS]);
	issued.slice(3).forEach((read) => read.reply(200));
	await expect(later).resolves.toMatchObject({ fallbackG: 200 });
});

it('aborts and detaches a startup batch immediately when the last waiter leaves', async () => {
	const issued = holdReads();
	const controller = new AbortController();
	const leaving = loadInitialLowStockInputs(controller.signal);
	const aborted = expect(leaving).rejects.toMatchObject({ name: 'AbortError' });
	controller.abort();
	expect(issued).toHaveLength(3);
	expect(issued.every(({ signal }) => signal.aborted)).toBe(true);

	const next = loadInitialLowStockInputs(new AbortController().signal);
	expect(issued).toHaveLength(6);
	issued.slice(0, 3).forEach((read) => read.reply(125));
	issued.slice(3).forEach((read) => read.reply(225));
	await aborted;
	await expect(next).resolves.toMatchObject({ fallbackG: 225 });
});

it('retires prior startup reads on a refresh without detaching the next startup batch', async () => {
	const issued = holdReads();
	const original = loadInitialLowStockInputs(new AbortController().signal);
	const refresh = loadFreshLowStockInputs(new AbortController().signal);
	const next = loadInitialLowStockInputs(new AbortController().signal);
	expect(issued.map(({ path }) => path)).toEqual([...INPUTS, ...INPUTS, ...INPUTS]);

	issued.slice(0, 3).forEach((read) => read.reply(100));
	await expect(original).resolves.toMatchObject({ fallbackG: 100 });
	const joinedNext = loadInitialLowStockInputs(new AbortController().signal);
	expect(issued).toHaveLength(9);

	issued.slice(3, 6).forEach((read) => read.reply(200));
	issued.slice(6).forEach((read) => read.reply(300));
	await expect(refresh).resolves.toMatchObject({ fallbackG: 200 });
	await expect(next).resolves.toMatchObject({ fallbackG: 300 });
	await expect(joinedNext).resolves.toMatchObject({ fallbackG: 300 });
});

it('excludes reads started before a live event while its refresh is pending', async () => {
	const issued = holdReads();
	const badge = loadInitialLowStockInputs(new AbortController().signal);

	retireInitialLowStockInputs();
	const mountingPage = loadInitialLowStockInputs(new AbortController().signal);
	expect(issued).toHaveLength(6);

	issued.slice(3).forEach((read) => read.reply(200));
	await expect(mountingPage).resolves.toMatchObject({ fallbackG: 200 });
	issued.slice(0, 3).forEach((read) => read.reply(100));
	await expect(badge).resolves.toMatchObject({ fallbackG: 100 });
});
