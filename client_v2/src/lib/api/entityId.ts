import { parse } from 'lossless-json';

/**
 * Keep ordinary ids numeric, but preserve all digits of a 64-bit CockroachDB
 * key. FastAPI's integer fields also accept exact decimal strings. Never
 * convert a large id back through Number when building a request or cache key.
 */
export type EntityId = number | string;

export function entityId(value: unknown): EntityId {
	if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
	if (typeof value === 'string' && /^\d+$/.test(value)) {
		const n = Number(value);
		return Number.isSafeInteger(n) ? n : value.replace(/^0+(?=\d)/, '');
	}
	throw new RangeError('Invalid or imprecise entity id');
}

/**
 * Validate a selected reference before sending a write. Reject partial numbers,
 * exponents and padded strings instead of guessing which record they mean.
 */
export function referenceId(input: string): EntityId {
	const id = input.trim();
	if (!/^(0|[1-9]\d*)$/.test(id)) throw new Error('Invalid entity id.');
	const result = entityId(id);
	if (!isApiId(result)) throw new RangeError('Entity id exceeds the signed 64-bit range.');
	return result;
}

// A raw v1 integer ID is decoded as a number unless it exceeds the safe
// range. Keep rejecting arbitrary strings in error bodies and duplicate hints.
export function isApiId(value: unknown): value is EntityId {
	if (typeof value === 'number') return Number.isSafeInteger(value);
	return (
		typeof value === 'string' &&
		/^[1-9]\d{15,18}$/.test(value) &&
		!Number.isSafeInteger(Number(value)) &&
		BigInt(value) <= 9223372036854775807n
	);
}

/** Compare canonical decimal ids without subtracting rounded JS numbers. */
export function compareIds(a: EntityId, b: EntityId): number {
	const left = String(a);
	const right = String(b);
	return left.length - right.length || (left < right ? -1 : left > right ? 1 : 0);
}

/**
 * A JSON.parse reviver receives an already rounded number on older browsers.
 * Stay on the native fast path unless the text contains a possible unsafe
 * integer literal. Parse tokens, never replace digits inside user strings.
 * Field names come from the v1 API. Preserve ids in arrays and at the root
 * too. Measurements, including unusually large whole weights, stay numeric.
 */
export function parseApiJson(text: string): unknown {
	if (!/(?:^|[[:,])\s*-?\d{16,}(?=\s*(?:[,}\]]|$))/.test(text)) return JSON.parse(text);
	return parse(
		text,
		(key, value) => {
			if (typeof value !== 'bigint') return value;
			return key === '' || /(?:^|_)id$|^\d+$/.test(key) ? String(value) : Number(value);
		},
		(token) => {
			const n = Number(token);
			return !Number.isSafeInteger(n) && /^-?\d+$/.test(token) ? BigInt(token) : n;
		}
	);
}

export async function readApiJson(response: Response): Promise<unknown> {
	return parseApiJson(await response.text());
}
