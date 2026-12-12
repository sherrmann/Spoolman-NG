import type { LibraryState } from '$lib/library/params';
import { weightRangeLabel } from '$lib/library/weightRange';
import { parseColorFilter } from '$lib/library/spoolSearchFilters';

const FILTER_LABELS: Readonly<Record<string, string>> = {
	filament: 'Filament',
	material: 'Material',
	vendor: 'Manufacturer',
	vendorId: 'Manufacturer ID',
	direction: 'Color direction',
	location: 'Location',
	lot: 'Lot'
};

export function libraryChatContext(state: LibraryState): string {
	const page = {
		spools: 'Spools list',
		filaments: 'Filament catalogue',
		manufacturers: 'Manufacturer catalogue'
	}[state.view];
	const parts = [page, `Archive scope: ${state.showArchived ? 'both' : 'active'}`];
	if (state.filters.some(({ prop }) => prop === 'search')) parts.push('Free-text filter active');
	for (const { prop, value } of state.filters) {
		if (prop === 'remainingWeight') {
			parts.push(`Remaining weight: ${weightRangeLabel(value)}`);
			continue;
		}
		if (prop === 'color') {
			const color = parseColorFilter(value);
			if (color) parts.push(`Color: #${color.hex} (similarity threshold ${color.threshold})`);
			continue;
		}
		const field = prop.replace(/^match\./, '');
		if (Object.hasOwn(FILTER_LABELS, field)) {
			// eslint-disable-next-line no-control-regex -- Exclude control characters from provider context.
			parts.push(`${FILTER_LABELS[field]}: ${value.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 64)}`);
		}
	}
	return parts.join('; ');
}

export function routeChatContext(route: string | null): string | undefined {
	switch (route) {
		case '/dashboard':
		case '/home':
			return 'Dashboard';
		case '/locations':
			return 'Locations list';
		case '/lowstock':
			return 'Low-stock view';
		case '/orders':
			return 'Orders list';
		case '/settings':
			return 'Settings';
		case '/help':
			return 'Help';
		case '/labels':
			return 'Labels';
		case '/calibration':
			return 'Calibration';
		default:
			return undefined;
	}
}
