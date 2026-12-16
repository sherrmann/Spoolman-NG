import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	arriveOrder,
	createOrder,
	deleteLocation,
	ensureShop,
	getOrder,
	listLocations,
	updateOrder
} from './api';
import { buildNewOrderBody } from './orderBody';
import { buildOrderPatchBody } from './orderEditBody';
import { buildArriveBody } from './arriveBody';
import { deleteUser, listUsers, updateUser } from './usersApi';
vi.mock('$lib/api/config', () => ({ API_BASE: 'http://spoolman.test/api/v1' }));
afterEach(() => vi.unstubAllGlobals());

function serve(responses: string[]) {
	const calls: [string, string, unknown][] = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url: string, init: RequestInit) => {
			calls.push([
				init.method ?? 'GET',
				url.split('/api/v1')[1],
				init.body ? JSON.parse(String(init.body)) : null
			]);
			return new Response(responses.shift());
		})
	);
	return calls;
}
describe('related 64-bit database references', () => {
	it('keeps the order, shop, line, filament and arrival location exact', async () => {
		const shopId = '1235493415056769025';
		const orderId = '1235493417140781057';
		const lineId = '1235493418684284929';
		const filamentId = '1235491467233722369';
		const locationId = '1235493415684931585';
		const orderedAt = '2026-12-12T23:00:00Z';
		const shop = `{"id":${shopId},"name":"Test merchant"}`;
		const order = `{"id":${orderId},"ordered_at":"${orderedAt}","shop":${shop},"lines":[{"id":${lineId},"filament_id":${filamentId},"quantity":2,"price_per_unit":0}]}`;
		const calls = serve([
			'[]',
			shop,
			order,
			order,
			order,
			`[{"id":${locationId},"name":"Inventory room"}]`,
			'{"spools":[]}',
			'{}'
		]);
		const merchant = await ensureShop('Test merchant');
		const created = await createOrder(
			buildNewOrderBody({
				orderedAt,
				shopId: merchant,
				lines: [{ filamentId, quantity: 2, pricePerUnit: 0 }]
			})
		);
		const current = await getOrder(created.id);
		const updated = await updateOrder(
			current.id,
			buildOrderPatchBody(
				{ orderedAt, shopId: current.shop!.id, orderNumber: '', url: '', comment: '' },
				current.lines,
				{ [lineId]: { quantity: 3, pricePerUnit: 0 } }
			)
		);
		const [location] = await listLocations();
		await arriveOrder(
			updated.id,
			buildArriveBody(
				[{ lineId: updated.lines[0].id, quantity: 1, outstanding: 3, selected: true }],
				true,
				location.id
			)
		);
		await deleteLocation(location.id);
		expect(calls.slice(2)).toEqual([
			[
				'POST',
				'/order',
				{
					ordered_at: orderedAt,
					shop_id: shopId,
					lines: [{ filament_id: filamentId, quantity: 2, price_per_unit: 0 }]
				}
			],
			['GET', '/order/' + orderId, null],
			[
				'PATCH',
				'/order/' + orderId,
				expect.objectContaining({
					shop_id: shopId,
					lines: [{ filament_id: filamentId, quantity: 3, price_per_unit: 0 }],
					expected_lines: [{ line_id: lineId, quantity: 2, arrived: false }]
				})
			],
			['GET', '/locations', null],
			[
				'POST',
				'/order/' + orderId + '/arrive',
				{
					lines: [{ line_id: lineId, quantity: 1, expected_quantity: 3 }],
					create_spools: true,
					location_id: locationId
				}
			],
			['DELETE', '/locations/' + locationId, null]
		]);
	});
	it('requires a receipt response before treating arrival as confirmed', async () => {
		serve(['{}']);
		await expect(arriveOrder(1, { lines: [], create_spools: false })).rejects.toThrow(
			'Unexpected order receipt response'
		);
	});
	it('targets the exact selected account on update and deletion', async () => {
		const a = '1235493415056769025';
		const b = '1235493415056769026';
		const first = `{"id":${a},"username":"first","role":"admin"}`;
		const second = `{"id":${b},"username":"second","role":"read"}`;
		const calls = serve([`[${first},${second}]`, second, '{}']);
		const users = await listUsers();
		await updateUser(users[1].id, { role: 'read' });
		await deleteUser(users[0].id);
		expect(calls.slice(1)).toEqual([
			['PUT', '/auth/users/' + b, { role: 'read' }],
			['DELETE', '/auth/users/' + a, null]
		]);
	});
});
