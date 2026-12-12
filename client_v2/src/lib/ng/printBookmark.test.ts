import { describe, it, expect } from 'vitest';
import { labelSearch, printTarget } from './printBookmark';

const parse = (s: string) => printTarget(new URLSearchParams(s));

describe('print bookmarks', () => {
	it('keeps exact IDs in order and ignores the Classic return path', () => {
		const query = labelSearch(
			'filament',
			new URLSearchParams(
				'filaments=9007199254740992&filaments=9007199254740993&filaments=1&return=https://example.test'
			)
		);
		expect(query).not.toContain('return');
		expect(parse(query)).toEqual({ kind: 'filament', ids: ['9007199254740992', '9007199254740993', 1] });
	});
	it('retains comma-separated direct spool links and removes duplicates', () => {
		expect(parse('spools=4,2&spools=2')).toEqual({ kind: 'spool', ids: [4, 2] });
		expect(parse('')).toBeNull();
		expect(parse('kind=location')).toEqual({ kind: 'location', ids: [] });
	});
	it.each([
		'spools=1,broken',
		'spools=2&spools=',
		'locations=9223372036854775808',
		'kind=spool&filaments=3',
		'kind=location&kind=location',
		'filaments=17&locations=8',
		'spools=1e5',
		'kind=vendor'
	])('rejects incomplete or mixed targets %s', (query) => {
		expect(parse(query)).toBe('invalid');
	});
});
