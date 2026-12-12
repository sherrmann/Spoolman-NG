export function parseWeightRange(value: string): [number | undefined, number | undefined] | null {
	const parts = value.split(':');
	const number = /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
	if (parts.some((part) => part && !number.test(part))) return null;
	if (parts.length !== 2 || parts.every((part) => !part)) return null;
	const [minimum, under] = parts.map((part) => (part ? Number(part) : undefined));
	if ([minimum, under].some((n) => n !== undefined && (!Number.isFinite(n) || n < 0))) return null;
	if (minimum !== undefined && under !== undefined && minimum > under) return null;
	return [minimum, under];
}

export function weightRangeLabel(value: string): string {
	const bounds = parseWeightRange(value);
	if (!bounds) return value;
	const [minimum, under] = bounds;
	return [minimum !== undefined ? `≥ ${minimum} g` : '', under !== undefined ? `< ${under} g` : '']
		.filter(Boolean)
		.join(', ');
}
