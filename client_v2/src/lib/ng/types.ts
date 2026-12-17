import type { EntityId } from '$lib/api/entityId';
/**
 * Domain types for entities that exist only in this fork.
 *
 * Upstream's `$lib/types` covers spools, filaments and vendors; it has no notion of purchase
 * orders, usage history or low-stock thresholds, because upstream's backend has none. These
 * extend rather than replace it, so a fork page can pass a `ForkFilament` to any upstream
 * component that takes a `Filament`.
 */
import type { Filament, Spool, Vendor } from '$lib/types';

/** The active-spool fields read by the Home dashboard. */
export type HomeSpool = Pick<
	Spool,
	'id' | 'filamentId' | 'initial' | 'remaining' | 'location' | 'price' | 'registered' | 'lastUsed'
>;

export interface ForkFilament extends Filament {
	/** Server-computed total remaining weight across this filament's spools, in grams. */
	remainingWeight?: number;
	/** The oldest order with an outstanding line for this filament. */
	onOrder?: OnOrderInfo;
}

/** Catalog fields used by Home and Low Stock. */
export type HomeFilament = Pick<
	ForkFilament,
	| 'id'
	| 'vendorId'
	| 'name'
	| 'material'
	| 'price'
	| 'colors'
	| 'multiColorDirection'
	| 'lowStockThreshold'
	| 'remainingWeight'
	| 'onOrder'
>;

export type HomeVendor = Pick<Vendor, 'id' | 'name'>;

export interface OnOrderInfo {
	orderId: EntityId;
	orderedAt: string;
}

export interface OrderLine {
	id: EntityId;
	filamentId: string;
	quantity: number;
	pricePerUnit?: number;
	/** ISO timestamp; undefined means the line is still outstanding. */
	arrivedAt?: string;
}

export interface Order {
	id: EntityId;
	orderedAt: string;
	orderNumber?: string;
	url?: string;
	comment?: string;
	/** The shop this was placed with, when one was recorded. */
	shop?: Shop;
	lines: OrderLine[];
	/** Derived server-side: 'open' while any line is un-arrived. */
	state: 'open' | 'arrived';
}

/** One time bucket from GET /stats/usage. */
export interface UsageStat {
	/** Bucket start label: YYYY-MM-DD (day/week), YYYY-MM (month) or YYYY (year). */
	period: string;
	consumedWeight: number;
	cost: number;
}

export type UsageBucket = 'day' | 'week' | 'month' | 'year';

/** A shop an order was placed with. Fork-only, like orders themselves. */
export interface Shop {
	id: EntityId;
	name: string;
	homepage?: string;
	shipsTo?: string;
	comment?: string;
}

/**
 * Write shape for POST /order, as built by ./orderBody.
 *
 * Wire keys use snake_case. Large integer references are sent as decimal
 * strings for validation by v1, just like other inventory references.
 */
export interface NewOrderBody {
	ordered_at: string;
	shop_id?: EntityId;
	order_number?: string;
	url?: string;
	comment?: string;
	lines: { filament_id: EntityId; quantity: number; price_per_unit?: number }[];
}

/**
 * Write shape for PATCH /order/{id}.
 *
 * Deliberately unlike NewOrderBody: blank optional fields are sent as explicit `null` because
 * that is how the API clears them, where the create path omits them instead. And `lines`
 * replaces the entire line set whenever it is present -- the API has no per-line endpoint -- so
 * an edit must resend every line, arrived ones included.
 */
export interface OrderPatchBody {
	shop_id: EntityId | null;
	ordered_at: string;
	order_number: string | null;
	url: string | null;
	comment: string | null;
	lines?: OrderPatchLine[];
	expected_lines?: { line_id: EntityId; quantity: number; arrived: boolean }[];
}

/** One line as sent on a PATCH: an already-arrived line resends its arrived_at verbatim. */
export interface OrderPatchLine {
	filament_id: EntityId;
	quantity: number;
	price_per_unit?: number;
	arrived_at?: string;
}

/** Write shape for POST /order/{id}/arrive. */
export interface ArriveBody {
	/** Omitted entirely means "arrive everything outstanding, in full". */
	lines?: { line_id: EntityId; quantity?: number; expected_quantity?: number }[];
	create_spools: boolean;
	location_id?: EntityId;
}

/**
 * A Location ENTITY row (`/api/v1/locations`). Fork-only (#103).
 *
 * Not to be confused with `Spool.location`, which is a plain `String(64)` column holding a name.
 * There is no foreign key between the two: this registry exists so a location name can carry
 * custom fields and a scannable identity, and a spool is matched to it by string equality. That
 * is also why upstream's /dashboard can be the location BOARD without knowing this table exists
 * -- it only ever reads and writes the spool's own string.
 *
 * `spoolCount` is a server-computed aggregate present on the list and detail endpoints only.
 */
export interface Location {
	id: EntityId;
	name: string;
	comment?: string;
	registered?: string;
	spoolCount?: number;
	/** Custom-field values, JSON-encoded per key, exactly as the API stores them. */
	extra: Record<string, string>;
}

/** Write shape for POST /locations and PATCH /locations/{id}. */
export interface LocationBody {
	name?: string;
	comment?: string | null;
	extra?: Record<string, string>;
}

/**
 * A printer (`/api/v1/printer`, #75). Fork-only: upstream's backend has no printer entity.
 *
 * `spoolCount` is a server-side aggregate of non-archived spools assigned to it, present on
 * the list and detail endpoints only; a printer nested in a spool payload never carries it.
 * Nullable fields are ABSENT from the JSON rather than null (`response_model_exclude_none`).
 */
export interface Printer {
	id: EntityId;
	name: string;
	comment?: string;
	registered?: string;
	spoolCount?: number;
	/** Custom-field values, JSON-encoded per key, exactly as the API stores them. */
	extra: Record<string, string>;
}

/** Write shape for POST /printer and PATCH /printer/{id}. `null` clears the comment. */
export interface PrinterBody {
	name?: string;
	comment?: string | null;
}

/** A user account (`/api/v1/auth/users`, #52). Fork-only. */
export interface User {
	id: EntityId;
	username: string;
	role: string;
}
