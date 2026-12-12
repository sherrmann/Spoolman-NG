import { referenceId, type EntityId } from '$lib/api/entityId';
import type { LabelKind } from '$lib/labels/types';

const kinds = ['spool', 'filament', 'location'] as const;

export interface PrintTarget {
	kind: LabelKind;
	ids: EntityId[];
}

// Carry only selection keys. Classic's return path is unrelated to label content.
export function labelSearch(kind: LabelKind, source: URLSearchParams): string {
	const query = new URLSearchParams({ kind });
	for (const type of kinds) {
		const key = type + 's';
		for (const id of source.getAll(key)) query.append(key, id);
	}
	return query.toString();
}

/** Parse Classic repeated keys and Svelte's comma-separated spool links. A bad
 * entry rejects the entire batch. Never reinterpret a partial list as a request. */
export function printTarget(query: URLSearchParams): PrintTarget | null | 'invalid' {
	const requested = query.getAll('kind');
	const present = kinds.filter((kind) => query.has(kind + 's'));
	if (!requested.length && !present.length) return null;
	const kind = kinds.find((k) => k === (requested[0] ?? present[0]));
	if (!kind || requested.length > 1 || present.some((k) => k !== kind)) return 'invalid';
	try {
		const ids = query.getAll(kind + 's').flatMap((entry) => entry.split(',').map(referenceId));
		return { kind, ids: Array.from(new Set(ids)) };
	} catch {
		return 'invalid';
	}
}
