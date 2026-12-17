import { compareIds, entityId, type EntityId } from '$lib/api/entityId';
/**
 * API access for the endpoints only this fork's backend serves.
 *
 * Deliberately built on upstream's `api/http` and `api/map` rather than a parallel fetch layer:
 * base-URL resolution, the x-total-count paging header and the 401 forward-auth reload are all
 * handled there, and a second copy would drift from them.
 */
import { getJson, getList, patchJson, postJson, putJson, deleteResource, HttpError } from '$lib/api/http';
import { mapFilament, mapSpool, mapVendor } from '$lib/api/map';
import type { Spool, Vendor } from '$lib/types';
import type {
	ArriveBody,
	ForkFilament,
	HomeFilament,
	HomeSpool,
	HomeVendor,
	Location,
	LocationBody,
	NewOrderBody,
	OnOrderInfo,
	Order,
	OrderPatchBody,
	Printer,
	PrinterBody,
	Shop,
	UsageBucket,
	UsageStat
} from './types';
import { mapPrinter } from './printers';

type Json = Record<string, unknown>;

const num = (v: unknown): number | undefined => (v === null || v === undefined ? undefined : Number(v));

function mapOnOrder(value: unknown): OnOrderInfo | undefined {
	if (value == null) return undefined;
	const onOrder = value as Json;
	return { orderId: entityId(onOrder.order_id), orderedAt: String(onOrder.ordered_at) };
}

function mapForkFilament(f: Json): ForkFilament {
	return {
		...mapFilament(f),
		remainingWeight: num(f.remaining_weight),
		onOrder: mapOnOrder(f.on_order)
	};
}

export async function getFilamentOnOrder(id: string, signal?: AbortSignal): Promise<OnOrderInfo | undefined> {
	const filament = await getJson<Json>(`/filament/${id}`, {}, signal);
	return mapOnOrder(filament.on_order);
}

function mapShop(s: Json): Shop {
	return {
		id: entityId(s.id),
		name: String(s.name),
		homepage: s.homepage == null ? undefined : String(s.homepage),
		shipsTo: s.ships_to == null ? undefined : String(s.ships_to),
		comment: s.comment == null ? undefined : String(s.comment)
	};
}

function mapOrder(o: Json): Order {
	const lines = Array.isArray(o.lines) ? (o.lines as Json[]) : [];
	const shop = o.shop as Json | null | undefined;
	return {
		id: entityId(o.id),
		orderedAt: String(o.ordered_at),
		orderNumber: o.order_number == null ? undefined : String(o.order_number),
		url: o.url == null ? undefined : String(o.url),
		comment: o.comment == null ? undefined : String(o.comment),
		shop: shop == null ? undefined : mapShop(shop),
		state: o.state === 'arrived' ? 'arrived' : 'open',
		lines: lines.map((l) => ({
			id: entityId(l.id),
			// String, to match the id type upstream's Filament uses: CockroachDB ids exceed
			// what a JS number represents exactly, so they are never narrowed to one.
			filamentId: String(l.filament_id),
			quantity: Number(l.quantity),
			pricePerUnit: num(l.price_per_unit),
			arrivedAt: l.arrived_at == null ? undefined : String(l.arrived_at)
		}))
	};
}

/** Every non-archived spool. The dashboard aggregates over all of them, so it does not page. */
export async function listAllSpools(signal?: AbortSignal): Promise<Spool[]> {
	const page = await getList('/spool', { allow_archived: 'false' }, signal);
	return (page.items as Json[]).map(mapSpool);
}

interface HomeSpoolRow {
	id: EntityId;
	filament_id: EntityId;
	initial_weight: number | null;
	remaining_weight: number | null;
	location: string | null;
	price: number | null;
	registered: string;
	last_used: string | null;
}

export async function listHomeSpools(signal?: AbortSignal): Promise<HomeSpool[]> {
	const rows = await getJson<HomeSpoolRow[]>('/stats/home-spools', {}, signal);
	return rows.map((row) => ({
		id: row.id,
		filamentId: String(row.filament_id),
		initial: row.initial_weight ?? 0,
		remaining: row.remaining_weight ?? 0,
		location: row.location ?? '',
		price: row.price ?? undefined,
		registered: row.registered,
		lastUsed: row.last_used ?? undefined
	}));
}

async function listFilamentRows(signal?: AbortSignal): Promise<Json[]> {
	const page = await getList('/filament', {}, signal);
	return page.items as Json[];
}

export async function listAllFilaments(signal?: AbortSignal): Promise<ForkFilament[]> {
	return (await listFilamentRows(signal)).map(mapForkFilament);
}

function mapFilamentsWithVendors(rows: Json[]): { filaments: ForkFilament[]; vendors: Vendor[] } {
	const vendors = new Map<string, Vendor>();
	for (const row of rows) {
		const vendor = row.vendor as Json | undefined;
		if (vendor == null) continue;
		const id = String(vendor.id);
		if (!vendors.has(id)) vendors.set(id, mapVendor(vendor));
	}
	return { filaments: rows.map(mapForkFilament), vendors: [...vendors.values()] };
}

/** Each embedded manufacturer is enough to label its filaments. */
export async function listFilamentsWithVendors(
	signal?: AbortSignal
): Promise<{ filaments: ForkFilament[]; vendors: Vendor[] }> {
	return mapFilamentsWithVendors(await listFilamentRows(signal));
}

export async function listHomeFilaments(
	signal?: AbortSignal
): Promise<{ filaments: HomeFilament[]; vendors: HomeVendor[] }> {
	return mapFilamentsWithVendors(await getJson<Json[]>('/stats/home-filaments', {}, signal));
}

export async function listOrders(signal?: AbortSignal): Promise<Order[]> {
	const page = await getList('/order', {}, signal);
	return (page.items as Json[]).map(mapOrder);
}

export async function listVendorCount(signal?: AbortSignal): Promise<number> {
	const page = await getList('/vendor', { limit: 1, offset: 0 }, signal);
	return page.total;
}

export async function lowStockCount(signal?: AbortSignal): Promise<number> {
	const result = await getJson<{ count: number }>('/stats/low-stock-count', {}, signal);
	return result.count;
}

export async function usageStats(bucket: UsageBucket, signal?: AbortSignal): Promise<UsageStat[]> {
	const rows = await getJson<Json[]>('/stats/usage', { bucket }, signal);
	return rows.map((r) => ({
		period: String(r.period),
		consumedWeight: Number(r.consumed_weight),
		cost: Number(r.cost)
	}));
}

/**
 * The global low-stock fallback, in grams. Settings are stored as JSON-encoded strings, and a
 * value of 0 or less disables the fallback entirely -- so a filament is only ever "low" against
 * its own threshold. Returns 0 when the setting is unreadable, which disables it the same way.
 */
export async function lowStockFallbackG(signal?: AbortSignal): Promise<number> {
	try {
		const setting = await getJson<Json>('/setting/low_stock_fallback_g', {}, signal);
		const parsed = Number(JSON.parse(String(setting.value)));
		return Number.isFinite(parsed) ? parsed : 0;
	} catch {
		return 0;
	}
}

/**
 * Set or clear a filament's own low-stock threshold, in grams. `null` clears it, which drops the
 * filament back to the global fallback rather than making it never-low.
 */
export async function setLowStockThreshold(filamentId: string, grams: number | null): Promise<void> {
	await patchJson(`/filament/${filamentId}`, { low_stock_threshold: grams });
}

export async function listShops(signal?: AbortSignal): Promise<Shop[]> {
	const page = await getList('/shop', {}, signal);
	return (page.items as Json[]).map(mapShop);
}

/**
 * Resolve a shop name typed into the picker to an id, creating the shop when it is new.
 *
 * Matching is case-insensitive on the trimmed name, so "Prusa" and " prusa " reuse one shop
 * rather than quietly accumulating near-duplicates. A 409 means another tab created the same
 * shop between the read and the write; refetching and matching by name is correct there, where
 * failing would lose an order the user has already filled in.
 */
export async function ensureShop(name: string): Promise<EntityId> {
	const trimmed = name.trim();
	const matches = (shops: Shop[]) => shops.find((s) => s.name.trim().toLowerCase() === trimmed.toLowerCase());

	const existing = matches(await listShops());
	if (existing) return existing.id;

	try {
		const created = await postJson<Json>('/shop', { name: trimmed });
		return entityId(created.id);
	} catch (e) {
		if (e instanceof HttpError && e.status === 409) {
			const raced = matches(await listShops());
			if (raced) return raced.id;
		}
		throw e;
	}
}

export async function createOrder(body: NewOrderBody): Promise<Order> {
	return mapOrder(await postJson<Json>('/order', body));
}

export async function getOrder(orderId: EntityId, signal?: AbortSignal): Promise<Order> {
	return mapOrder(await getJson<Json>(`/order/${orderId}`, {}, signal));
}

export async function updateOrder(orderId: EntityId, body: OrderPatchBody): Promise<Order> {
	return mapOrder(await patchJson<Json>(`/order/${orderId}`, body));
}

export async function deleteOrder(orderId: EntityId): Promise<void> {
	await deleteResource(`/order/${orderId}`);
}

/**
 * Mark lines of an order arrived, optionally creating the spools they represent.
 *
 * Omitting `lines` arrives everything outstanding in full; a line with a quantity below its
 * outstanding count is a partial arrival, which the server splits.
 */
export async function arriveOrder(orderId: EntityId, body: ArriveBody): Promise<void> {
	const response = await postJson<{ spools?: unknown[] } | null>(`/order/${orderId}/arrive`, body);
	if (!Array.isArray(response?.spools)) throw new Error('Unexpected order receipt response');
}

/**
 * Storage locations, for choosing where spools created on arrival should live.
 *
 * `/locations` (plural) is the Location *entity* registry -- rows with an id, which is what
 * `POST /order/{id}/arrive` means by `location_id`. Not to be confused with `/location`
 * (singular), which returns the distinct `Spool.location` strings and has no ids at all:
 * asking that one for entities yields a list of `{ id: NaN, name: 'undefined' }`.
 */
export async function listLocations(signal?: AbortSignal): Promise<Location[]> {
	const page = await getList('/locations', {}, signal);
	return (page.items as Json[]).map(mapLocation);
}

function mapLocation(l: Json): Location {
	return {
		id: entityId(l.id),
		name: String(l.name),
		comment: l.comment == null ? undefined : String(l.comment),
		registered: l.registered == null ? undefined : String(l.registered),
		spoolCount: l.spool_count == null ? undefined : Number(l.spool_count),
		extra: (l.extra as Record<string, string> | undefined) ?? {}
	};
}

export async function getLocation(id: EntityId, signal?: AbortSignal): Promise<Location> {
	return mapLocation(await getJson<Json>(`/locations/${id}`, {}, signal));
}

export async function createLocation(body: LocationBody): Promise<Location> {
	return mapLocation(await postJson<Json>('/locations', body));
}

/**
 * PATCH a location row.
 *
 * `extra` REPLACES the whole custom-field map rather than merging key by key -- measured, not
 * assumed: a row holding `{probe_a, probe_b}` PATCHed with only `probe_a` comes back holding
 * only `probe_a`. So a caller editing one field must still send every other field's current
 * value, exactly the way buildOrderPatchBody has to resend every order line (see
 * ./orderEditBody's module comment). Omitting a key is how a field gets CLEARED, which is why
 * LocationFieldsModal drops cleared keys instead of sending an explicit null.
 */
export async function updateLocation(id: EntityId, body: LocationBody): Promise<Location> {
	return mapLocation(await patchJson<Json>(`/locations/${id}`, body));
}

export async function deleteLocation(id: EntityId): Promise<void> {
	await deleteResource(`/locations/${id}`);
}

/**
 * The registry row for a location name, created empty on first use.
 *
 * Locations on the board are `Spool.location` STRINGS; an entity row only has to exist once
 * someone wants to hang custom fields off that name. The name filter on `/locations` is a
 * partial, case-insensitive match, so the exact-name row is picked out of whatever it returns
 * rather than trusting the first hit.
 *
 * Measured, because it decides the shape of this function: the backend puts NO uniqueness
 * constraint on `location.name` -- POSTing the same name twice returns 200 twice and leaves two
 * rows. So there is no 409 to catch, and unlike ensureShop() this cannot lean on one. Two tabs
 * racing here really can produce a duplicate; findLocationByName takes the LOWEST id so that
 * every client afterwards converges on the same row rather than splitting custom-field values
 * across both. Callers that create from user input (the registry page) reject a duplicate name
 * up front, which is what keeps the race window down to genuinely concurrent writes.
 */
export async function getOrCreateLocationByName(name: string): Promise<Location> {
	return (await findLocationByName(name)) ?? (await createLocation({ name }));
}

/** The exact-name row with the lowest id, or undefined. See getOrCreateLocationByName. */
export async function findLocationByName(name: string, signal?: AbortSignal): Promise<Location | undefined> {
	const page = await getList('/locations', { name }, signal);
	return (page.items as Json[])
		.map(mapLocation)
		.filter((l) => l.name === name)
		.sort((a, b) => compareIds(a.id, b.id))[0];
}

// --- printers (#75 / #413) -------------------------------------------------------------------

/**
 * Every printer, by name. The list is small by nature (a printer is a physical machine), so
 * it is not paged; the API's default limit is unbounded.
 */
export async function listPrinters(signal?: AbortSignal): Promise<Printer[]> {
	const rows = await getJson<Json[]>('/printer', { sort: 'name:asc' }, signal);
	return rows.map(mapPrinter);
}

export async function createPrinter(body: PrinterBody): Promise<Printer> {
	return mapPrinter(await postJson<Json>('/printer', body));
}

export async function updatePrinter(id: EntityId, body: PrinterBody): Promise<Printer> {
	return mapPrinter(await patchJson<Json>(`/printer/${id}`, body));
}

/** Spools assigned to the printer are unassigned by the server, not deleted. */
export async function deletePrinter(id: EntityId): Promise<void> {
	await deleteResource(`/printer/${id}`);
}

/**
 * The printer a spool is assigned to, if any.
 *
 * Upstream's `Spool` type has no printer field and its mapper drops the nested object, so the
 * inspector asks for the one spool it is showing rather than widening the vendored type.
 */
export async function spoolPrinterId(spoolId: EntityId, signal?: AbortSignal): Promise<EntityId | undefined> {
	const s = await getJson<Json>(`/spool/${spoolId}`, {}, signal);
	const printer = s.printer as Json | null | undefined;
	return printer == null ? undefined : entityId(printer.id);
}

/** Assign a spool to a printer, or `null` to unassign it. */
export async function setSpoolPrinter(spoolId: EntityId, printerId: EntityId | null): Promise<void> {
	await patchJson(`/spool/${spoolId}`, { printer_id: printerId });
}

/**
 * Record one weigh-in reading for a spool, safe to repeat (#412 step 2).
 *
 * The same three calls the inspector's Adjust panel makes through spoolSource, plus an
 * Idempotency-Key. A retry after a lost response must not consume the filament a second time:
 * the server records the key with the first request that commits, and answers a repeat with the
 * spool as it stands instead of applying it again. The caller keeps one key per spool across
 * retries and draws a new one only when it moves on.
 */
export async function recordReading(
	spoolId: EntityId,
	mode: 'length' | 'weight' | 'measured_weight',
	value: number,
	idempotencyKey: string
): Promise<Spool> {
	const headers = { 'Idempotency-Key': idempotencyKey };
	const updated =
		mode === 'measured_weight'
			? await putJson<Json>(`/spool/${spoolId}/measure`, { weight: value }, headers)
			: await putJson<Json>(
					`/spool/${spoolId}/use`,
					mode === 'length' ? { use_length: value } : { use_weight: value },
					headers
				);
	return mapSpool(updated);
}
