import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./config', () => ({ API_BASE: 'http://spoolman.test/api/v1' }));

import { inventory } from '$lib/stores/inventory.svelte';
import { mapFilament, mapVendor } from './map';
import { SPOOL_GROUP_PAGE_SIZE, spoolSource } from './spoolSource';
import type { SpoolQuery } from './types';

// GET /location only knows locations that hold a spool, so an idle toolhead set up
// as a dashboard card could not be picked for a spool (#1261).

const setting = (value: unknown) => ({ value: JSON.stringify(value), is_set: true, type: 'object' });

function serve(locations: string[], settings: Record<string, unknown> | null) {
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url: string) => {
			if (url.endsWith('/location')) return Response.json(locations);
			if (settings === null) return new Response('{}', { status: 500 });
			return Response.json(settings);
		})
	);
}

afterEach(() => vi.unstubAllGlobals());

describe('locationChoices', () => {
	it('adds the empty locations kept as dashboard cards', async () => {
		serve(['Shelf', 'Printer 1'], {
			dashboard_groups: setting({ location: ['Toolhead 1', 'Shelf', ''], material: ['PLA'] })
		});
		expect(await spoolSource.locationChoices()).toEqual(['Printer 1', 'Shelf', 'Toolhead 1']);
	});

	it("reads the old client's saved locations when the dashboard has none", async () => {
		serve(['Shelf'], { locations: setting(['Toolhead 2']) });
		expect(await spoolSource.locationChoices()).toEqual(['Shelf', 'Toolhead 2']);
	});

	it('still offers the locations in use when settings fail to load', async () => {
		serve(['Shelf'], null);
		expect(await spoolSource.locationChoices()).toEqual(['Shelf']);
	});
});

describe('importExternalFilament', () => {
	const ext = {
		id: 'Prusa_PLA',
		manufacturer: 'Prusa',
		name: 'PLA',
		material: 'PLA',
		density: 1.24,
		diameter: 1.75,
		weight: 1000
	};
	type ApiVendor = { id: number; name: string; external_id?: string };

	function serveImport(vendors: ApiVendor[], filamentIds: string[] = []) {
		const fetch = vi.fn(async (url: string, init?: RequestInit) => {
			const parsed = new URL(url);
			const resource = parsed.pathname.split('/').pop();
			if (init?.method === 'POST') {
				const body = JSON.parse(init.body as string);
				if (resource === 'vendor') {
					const vendor = { id: 100, ...body };
					vendors.push(vendor);
					return Response.json(vendor);
				}
				return Response.json({ id: 200, ...body, vendor: vendors.find((v) => v.id === body.vendor_id) });
			}
			const rows =
				resource === 'vendor' ? vendors : filamentIds.map((external_id, i) => ({ id: i + 1, external_id }));
			const term = parsed.searchParams.get('external_id');
			if (term === null) return Response.json(rows);
			return Response.json(
				rows.filter((row) =>
					term.startsWith('"') && term.endsWith('"')
						? row.external_id === term.slice(1, -1)
						: row.external_id?.toLowerCase().includes(term.toLowerCase())
				)
			);
		});
		vi.stubGlobal('fetch', fetch);
		return fetch;
	}

	it('reuses a hand-made vendor with the same name in different case without editing it', async () => {
		const vendor = { id: 10, name: 'pRUSA' };
		const fetch = serveImport([vendor]);
		expect((await spoolSource.importExternalFilament(ext)).vendorId).toBe('10');
		expect(vendor).toEqual({ id: 10, name: 'pRUSA' });
		expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
		expect(fetch.mock.calls.every(([, init]) => !['PATCH', 'PUT'].includes(init?.method ?? ''))).toBe(true);
	});

	it('prefers an exact external_id over a matching name', async () => {
		const fetch = serveImport([
			{ id: 10, name: 'Prusa' },
			{ id: 20, name: 'Renamed manufacturer', external_id: 'Prusa' }
		]);
		expect((await spoolSource.importExternalFilament(ext)).vendorId).toBe('20');
		expect(fetch.mock.calls.map(([url]) => new URL(url).searchParams.get('external_id'))).toEqual([
			'"Prusa_PLA"',
			'"Prusa"',
			null
		]);
	});

	it('does not reuse substring external_ids for vendors or filaments', async () => {
		const vendors = [{ id: 10, name: 'Prusament', external_id: 'Prusament' }];
		const fetch = serveImport(vendors, ['Prusa_PLA_Plus']);
		const imported = await spoolSource.importExternalFilament(ext);
		expect(imported.id).toBe('200');
		expect(imported.vendorId).toBe('100');
		expect(vendors[1]).toEqual({ id: 100, name: 'Prusa', external_id: 'Prusa' });
		expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(2);
	});

	it('returns an already imported filament without creating anything', async () => {
		const fetch = serveImport([], [ext.id]);
		expect((await spoolSource.importExternalFilament(ext)).id).toBe('1');
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(new URL(fetch.mock.calls[0][0]).searchParams.get('external_id')).toBe('"Prusa_PLA"');
	});

	it('imports temperature ranges without inventing preferred temperatures or missing bounds', async () => {
		const fetch = serveImport([{ id: 10, name: 'Prusa' }]);
		const filament = await spoolSource.importExternalFilament({
			...ext,
			extruder_temp_min: 205,
			extruder_temp_max: 220,
			bed_temp_min: 0,
			bed_temp_max: null
		});
		const request = fetch.mock.calls.find(([, init]) => init?.method === 'POST');
		const body = JSON.parse(request?.[1]?.body as string);
		expect(body).toMatchObject({
			settings_extruder_temp_min: 205,
			settings_extruder_temp_max: 220,
			settings_bed_temp_min: 0
		});
		expect(body).not.toHaveProperty('settings_extruder_temp');
		expect(body).not.toHaveProperty('settings_bed_temp');
		expect(body).not.toHaveProperty('settings_bed_temp_max');
		expect(filament).toMatchObject({ nozzleTempMin: 205, nozzleTempMax: 220, bedTempMin: 0 });
	});
});

describe('createFilament', () => {
	it.each([undefined, 0, 0.5])('sends optional numeric values unchanged: %s', async (value) => {
		const fetch = vi.fn(async (_url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			expect(body.spool_weight).toBe(value);
			expect(body.price).toBe(value);
			expect(body.settings_extruder_temp).toBe(value);
			expect(body.settings_bed_temp).toBe(value);
			return Response.json({ id: 1, ...body });
		});
		vi.stubGlobal('fetch', fetch);
		await spoolSource.createFilament({
			name: 'Test',
			vendorName: '',
			material: 'PLA',
			density: 1.24,
			diameter: 1.75,
			colors: [],
			spoolWeight: value,
			price: value,
			nozzleTemp: value,
			bedTemp: value
		});
		expect(fetch).toHaveBeenCalledOnce();
	});
});

describe('listGroups', () => {
	it('keeps cache order and the latest manufacturer when several groups share one', async () => {
		const savedFilaments = inventory.filaments;
		const savedVendors = inventory.vendors;
		const first = '9007199254740992';
		const second = '9007199254740993';
		try {
			inventory.filaments = [mapFilament({ id: second, name: 'Old' })];
			inventory.vendors = [mapVendor({ id: 7, name: 'Keep' })];
			const query = { sort: [], filters: {}, limit: 20, offset: 0, lowThreshold: 150 };
			const groups = [
				{ id: first, name: 'PLA', vendor: { id: first, name: 'Earlier' } },
				{ id: second, name: 'PETG', vendor: { id: first, name: 'Latest' } },
				{ id: 3, name: 'Unbranded' }
			].map((filament) => ({ group_by: 'filament', key: String(filament.id), filament }));
			vi.stubGlobal(
				'fetch',
				vi
					.fn()
					.mockResolvedValueOnce(Response.json(groups))
					.mockResolvedValueOnce(
						Response.json([{ group_by: 'vendor', key: second, vendor: { id: second, name: 'Direct' } }])
					)
			);

			const page = await spoolSource.listGroups({ ...query, field: 'filament' });
			expect(page.items.map((group) => group.key)).toEqual([first, second, '3']);
			expect(inventory.filaments.map(({ id, name }) => [id, name])).toEqual([
				[second, 'PETG'],
				[first, 'PLA'],
				['3', 'Unbranded']
			]);
			await spoolSource.listGroups({ ...query, field: 'vendor' });
			expect(inventory.vendors.map(({ id, name }) => [id, name])).toEqual([
				['7', 'Keep'],
				[first, 'Latest'],
				[second, 'Direct']
			]);
		} finally {
			inventory.filaments = savedFilaments;
			inventory.vendors = savedVendors;
		}
	});

	it('leaves the cache untouched when a superseded group response finishes', async () => {
		const savedFilaments = inventory.filaments;
		const savedVendors = inventory.vendors;
		const controller = new AbortController();
		const response = Promise.withResolvers<Response>();
		const fetch = vi.fn(async () => response.promise);
		vi.stubGlobal('fetch', fetch);
		try {
			const result = spoolSource.listGroups({
				field: 'filament',
				filters: {},
				sort: [],
				limit: 20,
				offset: 0,
				lowThreshold: 150,
				signal: controller.signal
			});
			const rejected = expect(result).rejects.toMatchObject({ name: 'AbortError' });
			expect(fetch).toHaveBeenCalledOnce();
			controller.abort();
			response.resolve(
				Response.json([
					{
						group_by: 'filament',
						key: '8123',
						filament: {
							id: 8123,
							name: 'Superseded filament',
							vendor: { id: 8124, name: 'Superseded vendor' }
						}
					}
				])
			);
			await rejected;
			expect(inventory.filamentById('8123')).toBeUndefined();
			expect(inventory.vendorById('8124')).toBeUndefined();
		} finally {
			inventory.filaments = savedFilaments;
			inventory.vendors = savedVendors;
		}
	});
});

describe('listFilamentGroupSpools', () => {
	const first = '9223372036854775708';
	const second = '9223372036854775709';
	const firstSpool = '9007199254741100';
	const secondSpool = '9007199254741101';
	const thirdSpool = '9007199254741102';
	const firstVendor = '9007199254741200';
	let saved: Pick<typeof inventory, 'spools' | 'filaments' | 'vendors'>;

	beforeEach(() => {
		saved = { spools: inventory.spools, filaments: inventory.filaments, vendors: inventory.vendors };
	});
	afterEach(() => {
		Object.assign(inventory, saved);
	});

	function query(id: string, signal = new AbortController().signal): SpoolQuery & { signal: AbortSignal } {
		return {
			filters: { location: ['Shelf A'] },
			sort: [
				{ field: 'last_used', dir: 'desc' },
				{ field: 'id', dir: 'asc' }
			],
			groupScope: { field: 'filament', key: id },
			allowArchived: true,
			limit: SPOOL_GROUP_PAGE_SIZE,
			offset: 0,
			lowThreshold: 150,
			signal
		};
	}
	const spool = (id: string, filament: string, vendor = firstVendor) =>
		`{"id":${id},"filament":{"id":${filament},"name":"Fixture","vendor":{"id":${vendor},"name":"Test"}}}`;
	const page = (...rows: string[]) =>
		new Response(`[${rows.join(',')}]`, { headers: { 'x-total-count': String(rows.length) } });
	const readIds = (url: string) => new URL(url).searchParams.get('filament.id');

	it('partitions interleaved rows in wire order using exact 64-bit IDs', async () => {
		const fetch = vi.fn<(url: string) => Promise<Response>>(async () =>
			page(spool(firstSpool, first), spool(secondSpool, second), spool(thirdSpool, first))
		);
		vi.stubGlobal('fetch', fetch);
		const [left, right] = await Promise.all([
			spoolSource.listFilamentGroupSpools(query(first), 2, 1),
			spoolSource.listFilamentGroupSpools(query(second), 1, 1)
		]);
		expect(fetch).toHaveBeenCalledOnce();
		expect(Object.fromEntries(new URL(fetch.mock.calls[0][0]).searchParams)).toEqual({
			'filament.id': `${first},${second}`,
			allow_archived: 'true',
			limit: '4',
			location: '"Shelf A"',
			offset: '0',
			sort: 'last_used:desc,id:asc'
		});
		expect(left.items.map(({ id, filamentId }) => [id, filamentId])).toEqual([
			[firstSpool, first],
			[thirdSpool, first]
		]);
		expect(right.items.map(({ id, filamentId }) => [id, filamentId])).toEqual([[secondSpool, second]]);
	});

	it('cancels one group independently and leaves its rows and relations out of the cache', async () => {
		const firstRead = new AbortController();
		const issued = Promise.withResolvers<AbortSignal>();
		const response = Promise.withResolvers<Response>();
		const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
			if (!init?.signal) throw new Error('Expected an abortable combined fetch');
			issued.resolve(init.signal);
			return response.promise;
		});
		vi.stubGlobal('fetch', fetch);
		const left = spoolSource.listFilamentGroupSpools(query(first, firstRead.signal), 1, 1);
		const right = spoolSource.listFilamentGroupSpools(query(second), 1, 1);
		const leftFailure = expect(left).rejects.toMatchObject({ name: 'AbortError' });
		const sharedSignal = await issued.promise;
		firstRead.abort();
		await leftFailure;
		expect(sharedSignal.aborted).toBe(false);
		response.resolve(page(spool(firstSpool, first), spool(secondSpool, second, '9007199254741201')));
		expect((await right).items.map(({ id }) => id)).toEqual([secondSpool]);
		expect(fetch).toHaveBeenCalledOnce();
		expect(inventory.spoolById(firstSpool)).toBeUndefined();
		expect(inventory.filamentById(first)).toBeUndefined();
		expect(inventory.vendorById(firstVendor)).toBeUndefined();
		expect(inventory.spoolById(secondSpool)?.filamentId).toBe(second);
	});

	it.each([400, 414, 422, 'same total, changed counts'])(
		'reads each original scope after %s',
		async (reason) => {
			const fetch = vi.fn(async (url: string) => {
				const id = readIds(url);
				if (id === first) return page(spool(firstSpool, first));
				if (id === second) return page(spool(secondSpool, second));
				return typeof reason === 'number'
					? Response.json({}, { status: reason })
					: page(spool(firstSpool, first), spool(thirdSpool, first));
			});
			vi.stubGlobal('fetch', fetch);
			const [left, right] = await Promise.all([
				spoolSource.listFilamentGroupSpools(query(first), 1, 1),
				spoolSource.listFilamentGroupSpools(query(second), 1, 1)
			]);
			expect(fetch.mock.calls.map(([url]) => readIds(url))).toEqual([`${first},${second}`, first, second]);
			for (const [url] of fetch.mock.calls.slice(1)) {
				expect(Object.fromEntries(new URL(url).searchParams)).toMatchObject({
					limit: '8',
					offset: '0',
					location: '"Shelf A"'
				});
			}
			expect(left.items.map(({ id }) => id)).toEqual([firstSpool]);
			expect(right.items.map(({ id }) => id)).toEqual([secondSpool]);
			expect(inventory.spoolById(thirdSpool)).toBeUndefined();
		}
	);

	it.each([401, 403, 429, 503, 'network'])(
		'rejects both groups without extra requests on %s',
		async (failure) => {
			const fetch = vi.fn(async () => {
				if (typeof failure !== 'number') throw new TypeError('Failed to fetch');
				return Response.json({}, { status: failure, headers: { 'www-authenticate': 'Bearer' } });
			});
			vi.stubGlobal('fetch', fetch);
			const outcomes = await Promise.allSettled([
				spoolSource.listFilamentGroupSpools(query(first), 1, 1),
				spoolSource.listFilamentGroupSpools(query(second), 1, 1)
			]);
			expect(outcomes.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
			expect(fetch).toHaveBeenCalledOnce();
		}
	);

	it('keeps requests outside the first eight-row window separate', async () => {
		const fetch = vi.fn(async () => page());
		vi.stubGlobal('fetch', fetch);
		await Promise.all([
			spoolSource.listFilamentGroupSpools({ ...query(first), limit: 9 }, 2, 1),
			spoolSource.listFilamentGroupSpools({ ...query(second), limit: 9 }, 2, 1)
		]);
		expect(fetch).toHaveBeenCalledTimes(2);
	});
});

describe('listFilamentPage', () => {
	it.each(['asc', 'desc'] as const)(
		'requests a bounded page in %s order and caches its relations',
		async (dir) => {
			const fetch = vi.fn(async () =>
				Response.json([{ id: 1201, name: 'Page filament', vendor: { id: 1201, name: 'Page vendor' } }], {
					headers: { 'X-Total-Count': '1500' }
				})
			);
			vi.stubGlobal('fetch', fetch);
			const signal = new AbortController().signal;
			const page = await spoolSource.listFilamentPage({
				sort: [{ field: 'id', dir }],
				limit: 100,
				offset: 100,
				signal
			});
			expect(fetch).toHaveBeenCalledExactlyOnceWith(
				`http://spoolman.test/api/v1/filament?sort=id%3A${dir}&limit=100&offset=100`,
				{ signal }
			);
			expect(page.total).toBe(1500);
			expect(page.items.map((f) => f.id)).toEqual(['1201']);
			expect(inventory.filamentById('1201')).toEqual(page.items[0]);
			expect(inventory.vendorById('1201')?.name).toBe('Page vendor');
		}
	);

	it('keeps the preview batch API returning an array', async () => {
		const fetch = vi.fn(async () => Response.json([{ id: 1, name: 'Preview' }]));
		vi.stubGlobal('fetch', fetch);
		expect((await spoolSource.listFilaments(8)).map((f) => f.id)).toEqual(['1']);
		expect(fetch).toHaveBeenCalledExactlyOnceWith(
			'http://spoolman.test/api/v1/filament?sort=id%3Adesc&limit=8&offset=0',
			{ signal: undefined }
		);
	});
});

describe('filamentOptions', () => {
	it('preserves cache order and exact IDs while labelling options from the latest vendor data', async () => {
		const higherFilament = '9223372036854775807';
		const lowerFilament = '9223372036854775806';
		const vendor = '9007199254740993';
		const otherVendor = '9007199254740992';
		const savedFilaments = inventory.filaments;
		const savedVendors = inventory.vendors;
		try {
			inventory.filaments = [
				mapFilament({ id: 51, name: 'Keep first' }),
				mapFilament({ id: 20, name: 'Old filament' }),
				mapFilament({ id: 43, name: 'Keep last' })
			];
			inventory.vendors = [
				mapVendor({ id: 91, name: 'Keep first' }),
				mapVendor({ id: vendor, name: 'Old vendor' }),
				mapVendor({ id: 92, name: 'Keep last' })
			];

			// Keep the large IDs as raw JSON numbers so normal Number conversion would lose digits.
			const fetch = vi.fn(async (url: string) => {
				expect(url).toBe('http://spoolman.test/api/v1/filament');
				return new Response(`[
					{"id":${higherFilament},"name":"Twin","material":"PLA","vendor":{"id":${vendor},"name":"Earlier"}},
					{"id":7,"name":"No vendor"},
					{"id":${lowerFilament},"name":"Twin","material":"PETG","vendor":{"id":${vendor},"name":"Intermediate"}},
					{"id":20,"name":"Replacement","vendor":{"id":${vendor},"name":"Final vendor","comment":"Latest"}},
					{"id":26,"name":"Fresh","vendor":{"id":${otherVendor},"name":"Other vendor"}}
				]`);
			});
			vi.stubGlobal('fetch', fetch);

			const options = await spoolSource.filamentOptions();
			expect(fetch).toHaveBeenCalledOnce();
			expect(options).toHaveLength(5);
			expect(inventory.filaments.map(({ id, name }) => [id, name])).toEqual([
				['51', 'Keep first'],
				['20', 'Replacement'],
				['43', 'Keep last'],
				[higherFilament, 'Twin'],
				['7', 'No vendor'],
				[lowerFilament, 'Twin'],
				['26', 'Fresh']
			]);
			expect(inventory.vendors.map(({ id, name }) => [id, name])).toEqual([
				['91', 'Keep first'],
				[vendor, 'Final vendor'],
				['92', 'Keep last'],
				[otherVendor, 'Other vendor']
			]);
			expect(inventory.vendorById(vendor)?.comment).toBe('Latest');
			expect(options.filter((option) => option.label === 'Final vendor Twin')).toMatchObject([
				{ value: higherFilament, meta: 'PLA' },
				{ value: lowerFilament, meta: 'PETG' }
			]);
			expect(options.find((option) => option.value === '7')?.label).toBe('? No vendor');
		} finally {
			inventory.filaments = savedFilaments;
			inventory.vendors = savedVendors;
		}
	});
});

describe('vendorNames', () => {
	it('lists a name shared by two vendors once', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () =>
				Response.json([
					{ id: 1, name: 'Polymaker', registered: '2024-01-01T00:00:00Z', extra: {} },
					{ id: 2, name: 'Polymaker', registered: '2024-01-01T00:00:00Z', extra: {} },
					{ id: 3, name: 'Prusament', registered: '2024-01-01T00:00:00Z', extra: {} }
				])
			)
		);
		expect(await spoolSource.vendorNames()).toEqual(['Polymaker', 'Prusament']);
	});
});
