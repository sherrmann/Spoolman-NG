import { afterEach, describe, expect, it } from 'vitest';
import { getLocale, locales, overwriteGetLocale } from '$lib/paraglide-ng/runtime';
import { confidenceLabel, statusLabel } from './calibrationLabels';
import { optionText } from './filamentCatalogueText';
import { plural } from './i18n';
import { messageGroup } from './messageGroup';
import { swatchStyleName } from './swatchText';

const catalogues = import.meta.glob<Record<string, string>>('../../../locales-ng/*.json', {
	eager: true,
	import: 'default'
});
const english = catalogues['../../../locales-ng/en.json'];
const previousLocale = getLocale;
afterEach(() => overwriteGetLocale(previousLocale));

describe('feature message lookups', () => {
	it.each(locales)('preserves labels and plural forms in %s', (locale) => {
		overwriteGetLocale(() => locale);
		const words = catalogues[`../../../locales-ng/${locale}.json`];
		const translated = (key: string) => words[key] ?? english[key];
		expect(statusLabel('complete')).toBe(translated('calibration_status_complete'));
		expect(optionText('finish', 'matte')).toBe(translated('filament_finish_options_matte'));
		expect(swatchStyleName('classic')).toBe(translated('filament_swatch_styles_classic'));
		for (const count of [0, 1, 2, 3, 5, 11, 21, 1.5, 1_000_000]) {
			const category = new Intl.PluralRules(locale).select(count);
			const text = translated(`home_kpi_materials_${category}`) ?? translated('home_kpi_materials_other');
			expect(plural('home_kpi_materials', count)).toBe(text.replaceAll('{count}', String(count)));
		}
	});

	it('retains raw labels for unknown products, styles, counts and calibration options', () => {
		expect(confidenceLabel('unlisted')).toBe('calibration_confidence_unlisted');
		expect(optionText('pattern', 'unlisted')).toBe('unlisted');
		expect(swatchStyleName('unlisted')).toBe('unlisted');
		expect(plural('unlisted', 2)).toBe('unlisted');
		overwriteGetLocale(() => 'en');
		expect(plural('spool_bulk_applied_partial', 2, { failed: 3 })).toBe('Updated 2 spools, 3 failed.');
	});

	it('distinguishes a missing translation from an intentionally empty one', () => {
		const lookup = messageGroup({ sample: { absent: () => 'absent', empty: () => '' } });
		expect(lookup('absent')).toBeUndefined();
		expect(lookup('unknown')).toBeUndefined();
		expect(lookup('toString')).toBeUndefined();
		expect(lookup('empty')).toBe('');
	});
});
