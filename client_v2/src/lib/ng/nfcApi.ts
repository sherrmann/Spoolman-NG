import type { EntityId } from '$lib/api/entityId';
/**
 * Reading and writing the data stored on NFC tags using the server's reader.
 *
 * Device operations can answer 200 with `success: false` and a human-readable `message`,
 * including when NFC is disabled or no tag was detected.
 */
import { getJson, postJson } from '$lib/api/http';
import { isTigerTag, type TigerTagBinaryData } from '$lib/ng/tigertagCodec';

/** Which binary layout to write. Qidi is server-only: MIFARE Classic is out of Web NFC's reach. */
export type TagFormat = 'tigertag' | 'qidi';

export interface NfcStatus {
	/** Whether the server was built and configured to talk to a reader at all. */
	enabled: boolean;
	/** 'connected' | 'disconnected' | 'disabled' | 'error', per the reader's own report. */
	status: string;
}

export interface NfcWriteResult {
	success: boolean;
	nfcTagUid?: string;
	message: string;
}

export interface NfcEncodeResult {
	success: boolean;
	/** Base64 of the 144-byte TigerTag payload. Empty when `success` is false. */
	binaryB64: string;
	message: string;
}

interface TigerTagReadData extends Pick<
	TigerTagBinaryData,
	| 'id_tigertag'
	| 'id_product'
	| 'id_material'
	| 'id_diameter'
	| 'id_brand'
	| 'weight'
	| 'nozzle_temp'
	| 'bed_temp'
	| 'drying_temp'
	| 'drying_duration'
	| 'timestamp'
	| 'user_message'
> {
	color_hex: string;
	diameter_mm: number;
}

interface QidiReadData {
	material_code: number;
	color_code: number;
	manufacturer_code: number;
	material_name: string;
	material_type: string;
	color_name: string;
	color_hex: string;
}

interface NfcSpoolResult {
	success: boolean;
	spool_id: EntityId | null;
	message: string;
}

interface NfcReadResult extends NfcSpoolResult {
	tag_format: string | null;
	nfc_tag_uid: string | null;
	tag_data: TigerTagReadData | null;
	qidi_data: QidiReadData | null;
}

type NfcScannedTagData =
	{ format: 'tigertag' | 'tigertag+'; data: TigerTagReadData } | { format: 'qidi'; data: QidiReadData };

export type NfcScannedTag = NfcScannedTagData & { uid: string | null };

type Json = Record<string, unknown>;

/**
 * Whether a server-side reader is present, and what it says about itself.
 *
 * Reported rather than inferred: server writing is only offered when this says the reader is
 * there, and an unreachable status endpoint has to read as "no reader" instead of throwing the
 * whole modal away -- browser writing and the raw-binary download both still work without one.
 */
export async function nfcStatus(signal?: AbortSignal): Promise<NfcStatus> {
	try {
		const res = await getJson<Json>('/nfc/status', {}, signal);
		return { enabled: Boolean(res.enabled), status: String(res.status ?? 'error') };
	} catch {
		return { enabled: false, status: 'error' };
	}
}

/** Wait for a physical tap on the server's reader. Matching and binding happen on the server. */
export function nfcRead(signal: AbortSignal): Promise<NfcReadResult> {
	return postJson<NfcReadResult>('/nfc/read', undefined, {}, signal);
}

/** Only offer creation for identifiable filament data. The reader also returns arbitrary NFC blocks. */
export function decodedNfcTag(result: NfcReadResult): NfcScannedTag | null {
	const { tag_format: format, nfc_tag_uid: reportedUid, tag_data: tiger, qidi_data: qidi } = result;
	// The reader reports bytes as unseparated hex. The backend stores at most 64 digits.
	const uid =
		typeof reportedUid === 'string' && /^(?:[0-9a-f]{2}){1,32}$/i.test(reportedUid) ? reportedUid : null;
	if ((format === 'tigertag' || format === 'tigertag+') && tiger && isTigerTag(tiger.id_tigertag)) {
		return { format, data: tiger, uid };
	}
	if (
		format === 'qidi' &&
		qidi?.manufacturer_code === 1 &&
		qidi.material_code >= 1 &&
		qidi.material_code <= 50 &&
		qidi.color_code >= 1 &&
		qidi.color_code <= 24
	) {
		return { format, data: qidi, uid };
	}
	return null;
}

export function nfcCreateFromTag(
	tag: NfcScannedTagData & { uid: string },
	signal: AbortSignal
): Promise<NfcSpoolResult> {
	const { format, data, uid } = tag;
	const body =
		format === 'qidi'
			? { tag_type: format, material_code: data.material_code, color_code: data.color_code }
			: {
					tag_type: 'tigertag',
					id_product: data.id_product,
					id_material: data.id_material,
					id_diameter: data.id_diameter,
					id_brand: data.id_brand,
					color_hex: data.color_hex,
					weight: data.weight,
					nozzle_temp: data.nozzle_temp,
					bed_temp: data.bed_temp,
					drying_temp: data.drying_temp,
					drying_duration: data.drying_duration,
					diameter_mm: data.diameter_mm,
					timestamp: data.timestamp
				};
	return postJson<NfcSpoolResult>('/nfc/create-from-tag', { ...body, nfc_tag_uid: uid }, {}, signal);
}

/**
 * Write a spool onto the tag currently sitting on the server's reader.
 *
 * `userMessage` is a TigerTag-only field capped at 28 characters by the server, and is dropped
 * for Qidi rather than sent and ignored -- a Qidi tag stores material and colour and nothing
 * else, so sending a message there would suggest it was kept.
 */
export async function nfcWrite(
	spoolId: EntityId,
	tagFormat: TagFormat,
	userMessage: string
): Promise<NfcWriteResult> {
	const body: Json = { spool_id: spoolId, tag_format: tagFormat };
	if (tagFormat === 'tigertag' && userMessage) body.user_message = userMessage;
	const res = await postJson<Json>('/nfc/write', body);
	return {
		success: Boolean(res.success),
		nfcTagUid: res.nfc_tag_uid == null ? undefined : String(res.nfc_tag_uid),
		message: String(res.message ?? '')
	};
}

/**
 * Produce the TigerTag binary for a spool without writing anything.
 *
 * No reader is involved, which is the point: this is the escape hatch for a desktop or iOS
 * user, whose browser has no Web NFC at all, to take the exact bytes to an external tool.
 */
export async function nfcEncode(spoolId: EntityId, userMessage: string): Promise<NfcEncodeResult> {
	const res = await postJson<Json>('/nfc/encode', { spool_id: spoolId, user_message: userMessage });
	return {
		success: Boolean(res.success),
		binaryB64: String(res.binary_b64 ?? ''),
		message: String(res.message ?? '')
	};
}
