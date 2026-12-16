import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('$lib/api/settings', () => ({
	getSettings: async () => ({}),
	setSetting: async () => {},
	parseSetting: <T>(_: unknown, fallback: T) => fallback
}));

const { settings } = await import('./settings.svelte');

function storeThreshold(value: string | null) {
	vi.stubGlobal('localStorage', {
		getItem: () => value,
		setItem: () => {}
	});
}

describe('low-stock threshold', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		settings.lowThreshold = 150;
	});

	it('keeps a stored 0 across a reload', async () => {
		storeThreshold('0');
		await settings.load();
		expect(settings.lowThreshold).toBe(0);
	});

	it('reads a stored threshold', async () => {
		storeThreshold('42.5');
		await settings.load();
		expect(settings.lowThreshold).toBe(42.5);
	});

	it('falls back to the default for nothing stored or garbage', async () => {
		for (const bad of [null, '', 'NaN', 'abc', '-5', 'Infinity']) {
			storeThreshold(bad);
			await settings.load();
			expect(settings.lowThreshold, String(bad)).toBe(150);
		}
	});
});

describe('price formatting', () => {
	afterEach(() => {
		settings.currency = 'EUR';
		settings.roundPrices = false;
	});

	it('refreshes the formatter when currency or rounding changes', async () => {
		function expected(currency: string, digits: number) {
			return new Intl.NumberFormat(undefined, {
				style: 'currency',
				currency,
				minimumFractionDigits: digits,
				maximumFractionDigits: digits
			}).format(19.75);
		}

		expect(settings.formatPrice(19.75)).toBe(expected('EUR', 2));
		await settings.setCurrency('CHF');
		expect(settings.formatPrice(19.75)).toBe(expected('CHF', 2));
		await settings.setRoundPrices(true);
		expect(settings.formatPrice(19.75)).toBe(expected('CHF', 0));
	});

	it('keeps the numeric fallback and recovers when the currency is corrected', async () => {
		await settings.setCurrency('invalid');
		expect(settings.formatPrice(19.75)).toBe('19.75 invalid');
		await settings.setRoundPrices(true);
		expect(settings.formatPrice(19.75)).toBe('20 invalid');
		await settings.setCurrency('USD');
		expect(settings.formatPrice(19.75)).toBe(
			new Intl.NumberFormat(undefined, {
				style: 'currency',
				currency: 'USD',
				minimumFractionDigits: 0,
				maximumFractionDigits: 0
			}).format(19.75)
		);
	});
});
