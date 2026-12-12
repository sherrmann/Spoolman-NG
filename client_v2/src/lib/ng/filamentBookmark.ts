// Only copy fields the Classic scan handoff supplies. Never interpret an arbitrary
// query as an API payload or forward its return URL to another page.
export const scanFields = [
	'article_number',
	'name',
	'material',
	'color_hex',
	'weight',
	'spool_weight',
	'extruder_temp',
	'bed_temp',
	'from_scan'
] as const;

export function scanParams(query: URLSearchParams) {
	const fields = new URLSearchParams();
	for (const key of scanFields) {
		const value = query.get(key);
		if (value) fields.set(key, value);
	}
	return fields;
}

export function scannedFilament(query: URLSearchParams) {
	function numeric(key: string) {
		const value = query.get(key)?.trim() ?? '';
		return /^\d+(?:\.\d+)?$/.test(value) && Number.isFinite(Number(value)) ? value : '';
	}
	const color = (query.get('color_hex') ?? '').replace(/^#/, '');
	return {
		fields: {
			name: query.get('name') ?? '',
			material: query.get('material') ?? '',
			articleNumber: query.get('article_number') ?? '',
			colors: /^[A-Fa-f0-9]{6}$/.test(color) ? [color] : [],
			nozzleTemp: numeric('extruder_temp'),
			bedTemp: numeric('bed_temp')
		},
		weights: { weight: numeric('weight') || '1000', spoolWeight: numeric('spool_weight') }
	};
}
