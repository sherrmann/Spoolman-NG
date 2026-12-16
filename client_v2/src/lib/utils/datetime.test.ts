import { expect, it, vi } from 'vitest';
import { formatDate } from './datetime';

const locale = vi.hoisted(() => ({ current: 'en' }));
vi.mock('$lib/paraglide/runtime', () => ({ getLocale: () => locale.current }));

it('formats timestamps in the active locale and local time zone', () => {
	const timestamp = '2026-01-14T00:15:00+14:00';
	const options = { month: 'short', day: 'numeric', year: 'numeric' } as const;
	for (const [lang, code] of [
		['en', 'en-GB'],
		['fa', 'fa-IR'],
		['en', 'en-GB']
	]) {
		locale.current = lang;
		const expected = new Intl.DateTimeFormat(code, options).format(new Date(timestamp));
		expect(formatDate(timestamp)).toBe(expected);
	}
});

it('leaves absent and invalid timestamps for the caller to label', () => {
	for (const timestamp of [undefined, null, '', 'not a date']) {
		expect(formatDate(timestamp)).toBeUndefined();
	}
});
