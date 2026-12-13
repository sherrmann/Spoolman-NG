/** Scan payloads shared by the Svelte client and the Android companion. */

export interface ScannedEntity {
	kind: 'spool' | 'filament' | 'location';
	id: string;
}

const SCHEME_RE = /^web\+spoolman:(?<kind>[sfl])-(?<id>[0-9]+)$/i;
const URL_RE = /^https?:\/\/[^/]+(?:\/[^/]+)*\/(?<kind>spool|filament|location)\/show\/(?<id>[0-9]+)\/?$/i;
const MAX_ENTITY_ID = '9223372036854775807';

function entityKind(raw: string): ScannedEntity['kind'] {
	switch (raw.toLowerCase()[0]) {
		case 'f':
			return 'filament';
		case 'l':
			return 'location';
		default:
			return 'spool';
	}
}

/** Decode a generated label or deep link while keeping all digits of the database ID. */
export function parseEntityScan(raw: string): ScannedEntity | null {
	const text = raw.trim();
	const match = SCHEME_RE.exec(text) ?? URL_RE.exec(text);
	if (!match?.groups) return null;
	const id = match.groups.id.replace(/^0+(?=\d)/, '');
	if (id.length > MAX_ENTITY_ID.length || (id.length === MAX_ENTITY_ID.length && id > MAX_ENTITY_ID))
		return null;
	return { kind: entityKind(match.groups.kind), id };
}

/**
 * The reserved "clear this spool" payload (#132).
 *
 * Not an entity code -- it names no id. It exists so that separate integrations (a barcode
 * scanner feeding a printer, an ESPHome bridge, a label taped to the bench) can agree on ONE
 * value for "nothing is loaded now" instead of each inventing their own. The in-app scanner
 * recognises it so the scan is acknowledged rather than silently ignored, which is the whole
 * difference between a convention and a coincidence.
 */
export const CLEAR_PAYLOAD = 'WEB+SPOOLMAN:CLEAR';

/** Whether a scan is the reserved clear sentinel. Case-insensitive, like the entity codes. */
export function isClearScan(raw: string): boolean {
	return raw.trim().toLowerCase() === CLEAR_PAYLOAD.toLowerCase();
}

/**
 * Lengths a retail barcode comes in: EAN-8, UPC-A and UPC-E (both 12 digits once expanded),
 * EAN-13, and GTIN-14.
 */
const RETAIL_BARCODE_LENGTHS = new Set([8, 12, 13, 14]);

/**
 * Whether a scan that is NOT a Spoolman code looks like a manufacturer retail barcode (#97b).
 *
 * Deliberately a shape test, not a checksum: the point is to decide whether looking the value
 * up as an article number is worth a round trip, and a mis-scanned digit should still reach the
 * lookup (where it simply finds nothing) rather than being rejected here as malformed. A false
 * positive costs one query; a false negative silently drops a scan the user meant.
 */
export function looksLikeRetailBarcode(raw: string): boolean {
	const value = raw.trim();
	return /^[0-9]+$/.test(value) && RETAIL_BARCODE_LENGTHS.has(value.length);
}
