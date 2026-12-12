import { expect, it } from 'vitest';
import { languages } from '$lib/i18n/languages';
import { isLocale } from '$lib/paraglide/runtime';
import * as m from '$lib/paraglide/messages';
import { isLocale as isNgLocale } from '$lib/paraglide-ng/runtime';
import { loading } from '$lib/paraglide-ng/messages';
import hr from '../../../locales/hr/common.json';
import hrNg from '../../../locales-ng/hr.json';

it('offers Croatian in Settings and renders the selected catalogue', () => {
	expect(isLocale('hr')).toBe(true);
	expect(languages.hr).toEqual({ name: 'Hrvatski', code: 'hr-HR' });
	expect(m['settings.language.label']({}, { locale: 'hr' })).toBe(hr['settings.language.label']);
});

it('keeps Croatian selected for fork messages and falls back to English where needed', () => {
	expect(isNgLocale('hr')).toBe(true);
	expect(loading({}, { locale: 'hr' })).toBe(
		'loading' in hrNg ? hrNg.loading : loading({}, { locale: 'en' })
	);
});
