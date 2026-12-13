/** Interpret the NDEF records exposed by the browser. Entity codes return local identities. */
import type { NdefReadRecord, NdefTagRead } from '$lib/utils/nfc';
import { parseEntityScan, type ScannedEntity } from './scanCodes';
import { decodeTigerTag, isTigerTag, TIGERTAG_PRO_V1, type TigerTagBinaryData } from './tigertagCodec';

type RecognizedRecord =
	| { kind: 'entity'; entity: ScannedEntity }
	| { kind: 'tigertag'; format: 'tigertag' | 'tigertag+'; data: TigerTagBinaryData };

export type BrowserNfcResult = (
	((RecognizedRecord | { kind: 'unknown' }) & { uid: string | null }) | { kind: 'conflict'; uid: null }
) & { serialNumber: string };

function canonicalUid(serialNumber: string): string | null {
	const input = serialNumber.trim();
	// Browsers may separate bytes with colons or hyphens. Validate before joining them.
	const contiguous = /^(?:[0-9a-f]{2}){1,32}$/i;
	const separated = /^[0-9a-f]{2}([:-])[0-9a-f]{2}(?:\1[0-9a-f]{2}){0,30}$/i;
	return contiguous.test(input) || separated.test(input) ? input.replace(/[:-]/g, '').toUpperCase() : null;
}

function classifyRecord({ recordType, encoding, data }: NdefReadRecord): RecognizedRecord | null {
	if (!data) return null;
	try {
		if (recordType === 'url' || recordType === 'text') {
			const decoder = new TextDecoder(recordType === 'text' ? (encoding ?? 'utf-8') : 'utf-8', {
				fatal: true
			});
			const entity = parseEntityScan(decoder.decode(data));
			return entity ? { kind: 'entity', entity } : null;
		}
		if (recordType === 'tigertag.io:maker') {
			// A DataView can be a subrange of a larger buffer. The codec starts at byte zero of its input.
			const payload = new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
			const tag = decodeTigerTag(payload.buffer);
			if (isTigerTag(tag.id_tigertag) && tag.id_product > 0) {
				return {
					kind: 'tigertag',
					format: tag.id_tigertag === TIGERTAG_PRO_V1 ? 'tigertag+' : 'tigertag',
					data: tag
				};
			}
		}
	} catch {
		// Malformed records do not invalidate a separate supported record on the same tag.
	}
	return null;
}

export function classifyBrowserNfc({ serialNumber, records }: NdefTagRead): BrowserNfcResult {
	let match: RecognizedRecord | null = null;
	for (const record of records) {
		const candidate = classifyRecord(record);
		if (!candidate) continue;
		// A TigerTag product ID belongs to a different namespace than a Spoolman entity ID.
		if (match && JSON.stringify(match) !== JSON.stringify(candidate)) {
			return { kind: 'conflict', serialNumber, uid: null };
		}
		match ??= candidate;
	}
	return { ...(match ?? { kind: 'unknown' }), serialNumber, uid: canonicalUid(serialNumber) };
}
