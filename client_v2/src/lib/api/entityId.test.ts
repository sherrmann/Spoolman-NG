import { afterEach, describe, expect, it, vi } from 'vitest';
import { inventory } from '$lib/stores/inventory.svelte';
import { parseSpoolCode } from '$lib/utils/spoolCode';
import { parseLibraryState, selectHref } from '$lib/library/params';
import { compareIds, entityId, parseApiJson, referenceId } from './entityId';
import { mapSpool } from './map';
import { spoolSource } from './spoolSource';

vi.mock('./config', () => ({ API_BASE: 'http://spoolman.test/api/v1' }));

// Adjacent keys which would collapse to the same JS number if parsed natively.
const v = '1134663890672549889';
const f = '1134663890672549890';
const s = '1134663890672549891';
const second = '1134663890672549892';
const vendor = `{"id":${v},"name":"Acme"}`;
const filament = `{"id":${f},"name":"Ocean","vendor":${vendor}}`;
const spool = `{"id":${s},"filament":${filament},"remaining_weight":123.45}`;

afterEach(() => {
	vi.unstubAllGlobals();
	inventory.spools = [];
	inventory.filaments = [];
	inventory.vendors = [];
});

describe('64-bit inventory identifiers', () => {
	it('keeps integer ids exact without changing ordinary numbers, decimals or quoted text', () => {
		expect(
			parseApiJson(
				`[1, 9007199254740991, 9007199254740992, -${v}, ${s}, 1.12345678901234567, 1e-10, "\\"id\\":${s}", "001234567890123456789"]`
			)
		).toEqual([
			1,
			Number.MAX_SAFE_INTEGER,
			'9007199254740992',
			'-' + v,
			s,
			Number('1.12345678901234567'),
			1e-10,
			'"id":' + s,
			'001234567890123456789'
		]);
		expect(parseApiJson(`{"filament_id":${f},"remaining_weight":${v}}`)).toEqual({
			filament_id: f,
			remaining_weight: Number(v)
		});
		expect(parseApiJson('  ' + v + '\n')).toBe(v);
		expect(entityId('42')).toBe(42);
		expect(entityId('000' + s)).toBe(s);
		expect(() => entityId('1e2')).toThrow(RangeError);
		expect(referenceId('9223372036854775807')).toBe('9223372036854775807');
		expect(() => referenceId('9223372036854775808')).toThrow(RangeError);
		expect(entityId('9007199254740991')).toBe(Number.MAX_SAFE_INTEGER);
		expect(() => entityId(Number(v))).toThrow(RangeError);
		expect([second, s, 100, 2].sort(compareIds)).toEqual([2, 100, s, second]);
	});

	it('keeps list, nested relations, selectors, deep links, QR and live deletes distinct', async () => {
		inventory.spools = [
			mapSpool({ id: second, filament: { id: f }, remaining_weight: 10 }),
			mapSpool({ id: 42, filament: { id: f }, remaining_weight: 88 })
		];
		const refreshed = spool
			.replace(s, second)
			.replace('Ocean', 'Ocean updated')
			.replace('Acme', 'Acme updated');
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response(`[${spool},${refreshed}]`))
		);
		const page = await spoolSource.listSpools({
			filters: {},
			sort: [],
			limit: 20,
			offset: 0,
			lowThreshold: 10
		});
		expect(page.items.map((row) => row.id)).toEqual([s, second]);
		expect(inventory.spools.map((row) => [row.id, row.remaining])).toEqual([
			[second, 123.45],
			[42, 88],
			[s, 123.45]
		]);
		expect(inventory.spoolById(s)?.remaining).toBe(123.45);
		expect(inventory.spoolById(s)?.filamentId).toBe(f);
		expect(inventory.filamentById(f)?.vendorId).toBe(v);
		expect(inventory.filamentById(f)?.name).toBe('Ocean updated');
		expect(inventory.vendorById(v)?.name).toBe('Acme updated');
		const url = selectHref(new URLSearchParams(), 'spool', s);
		expect(parseLibraryState(new URLSearchParams(url)).selection).toEqual({ kind: 'spool', id: s });
		expect(parseLibraryState(new URLSearchParams('?sel=spool:invalid')).selection).toBeNull();
		expect(parseSpoolCode(`WEB+SPOOLMAN:S-${s}`)).toEqual({ kind: 'spool', id: s });
		expect(parseSpoolCode(`https://example.org/filament/show/${f}`)).toEqual({ kind: 'filament', id: f });
		expect(parseSpoolCode('WEB+SPOOLMAN:S-9223372036854775808')).toBeNull();
		inventory.ingest({ resource: 'spool', type: 'deleted', id: s });
		expect(inventory.spoolById(s)).toBeUndefined();
		expect(inventory.spoolById(second)?.id).toBe(second);
	});

	it('round trips vendor → filament → spool through reads, creation and both relationship edits', async () => {
		const requests: [string, string, unknown][] = [];
		const responses = [`[${vendor}]`, filament, spool, filament, spool, spool, `[${filament}]`];
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string, init: RequestInit) => {
				requests.push([
					init.method ?? 'GET',
					new URL(url).pathname,
					init.body ? JSON.parse(String(init.body)) : null
				]);
				return new Response(responses.shift());
			})
		);
		const created = await spoolSource.createFilament({
			name: 'Ocean',
			vendorName: 'Acme',
			material: 'PLA',
			density: 1.24,
			diameter: 1.75,
			colors: []
		});
		const row = await spoolSource.createSpool({ filament_id: entityId(created.id) });
		await spoolSource.saveFilament(created.id, { vendorId: created.vendorId });
		await spoolSource.saveSpool(row.id, { filamentId: created.id });
		expect((await spoolSource.fetchSpool(row.id))?.id).toBe(s);
		expect((await spoolSource.filamentOptions())[0].value).toBe(f);
		expect(requests).toEqual([
			['GET', '/api/v1/vendor', null],
			['POST', '/api/v1/filament', expect.objectContaining({ vendor_id: v, diameter: 1.75 })],
			['POST', '/api/v1/spool', { filament_id: f }],
			['PATCH', '/api/v1/filament/' + f, { vendor_id: v }],
			['PATCH', '/api/v1/spool/' + s, { filament_id: f }],
			['GET', '/api/v1/spool/' + s, null],
			['GET', '/api/v1/filament', null]
		]);
	});
});
