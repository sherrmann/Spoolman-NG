import type { FilterChip } from './params';

const COLOR_THRESHOLD = 20;

const CHAT_MATCH_PROPS = {
	material: 'match.material',
	vendor: 'match.vendor',
	location: 'match.location',
	lot_nr: 'match.lot'
} as const;

export function parseColorFilter(value: string) {
	const match = /^#?([0-9a-f]{6})(?::([0-9]+(?:\.[0-9]+)?))?$/i.exec(value);
	if (!match) return null;
	const threshold = match[2] === undefined ? COLOR_THRESHOLD : Number(match[2]);
	if (threshold > 100) return null;
	return { hex: match[1], threshold };
}

export function spoolSearchFilters(
	search: unknown,
	color: unknown,
	threshold = COLOR_THRESHOLD
): FilterChip[] {
	const filters: FilterChip[] = [];
	if (typeof search === 'string' && search.trim()) filters.push({ prop: 'search', value: search.trim() });
	if (typeof color === 'string') {
		const parsed = parseColorFilter(color.trim());
		if (parsed && Number.isFinite(threshold) && threshold >= 0 && threshold <= 100) {
			filters.push({ prop: 'color', value: `${parsed.hex}:${threshold}` });
		}
	}
	return filters;
}

export function hasFlatOnlySpoolFilters(filters: FilterChip[]): boolean {
	return filters.some(({ prop }) => prop === 'search' || prop === 'color' || prop === 'remainingWeight');
}

export function chatSpoolFilters(echo: Record<string, unknown> | undefined) {
	const filters: FilterChip[] = [];
	if (!echo) return { filters, showArchived: false };
	for (const [key, prop] of Object.entries(CHAT_MATCH_PROPS)) {
		const value = echo[key];
		if (typeof value === 'string' && value.trim()) filters.push({ prop, value: value.trim() });
	}
	const threshold =
		typeof echo.color_similarity_threshold === 'number' ? echo.color_similarity_threshold : COLOR_THRESHOLD;
	filters.push(...spoolSearchFilters(echo.query, echo.color_hex, threshold));
	return { filters, showArchived: echo.include_archived === true };
}
