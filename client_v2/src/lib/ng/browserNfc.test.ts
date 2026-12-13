import { describe, expect, it } from 'vitest';
import type { NdefReadRecord } from '$lib/utils/nfc';
import { classifyBrowserNfc } from './browserNfc';
import { TIGERTAG_MAKER_V1, TIGERTAG_PRO_V1 } from './tigertagCodec';

function textRecord(recordType: 'url' | 'text', value: string, encoding?: string): NdefReadRecord {
	const bytes = new TextEncoder().encode(value);
	const buffer = new ArrayBuffer(bytes.length + 12);
	new Uint8Array(buffer, 4).set(bytes);
	return { recordType, encoding, data: new DataView(buffer, 4, bytes.length) };
}

function tigerTag(idProduct: number, magic = TIGERTAG_MAKER_V1): NdefReadRecord {
	const data = new DataView(new ArrayBuffer(160), 8, 144);
	data.setUint32(0, magic);
	data.setUint32(4, idProduct);
	data.setUint16(8, 7);
	data.setUint32(20, (1000 << 8) | 1);
	return { recordType: 'tigertag.io:maker', data };
}

describe('classifyBrowserNfc', () => {
	it('returns an exact local entity identity from a URL view, with no external URL', () => {
		const serialNumber = '04:aB:00:ff';
		const result = classifyBrowserNfc({
			serialNumber,
			records: [textRecord('url', 'https://printer.example/spoolman/spool/show/9007199254740993', 'utf-16')]
		});
		expect(result).toEqual({
			kind: 'entity',
			entity: { kind: 'spool', id: '9007199254740993' },
			serialNumber,
			uid: '04AB00FF'
		});
	});

	it('decodes text records with their declared encoding', () => {
		const text = 'web+spoolman:f-42';
		const data = new DataView(new ArrayBuffer(text.length * 2));
		for (let i = 0; i < text.length; i++) data.setUint16(i * 2, text.charCodeAt(i), true);
		expect(
			classifyBrowserNfc({ serialNumber: '', records: [{ recordType: 'text', encoding: 'utf-16', data }] })
		).toEqual({
			kind: 'entity',
			entity: { kind: 'filament', id: '42' },
			serialNumber: '',
			uid: null
		});
	});

	it.each([
		[TIGERTAG_MAKER_V1, 'tigertag'],
		[TIGERTAG_PRO_V1, 'tigertag+']
	] as const)('decodes a supported TigerTag payload from the record’s byte range', (magic, format) => {
		expect(classifyBrowserNfc({ serialNumber: '04-AB-00-FF', records: [tigerTag(42, magic)] })).toMatchObject(
			{
				kind: 'tigertag',
				format,
				data: { id_tigertag: magic, id_product: 42, id_material: 7, weight: 1000 },
				uid: '04AB00FF'
			}
		);
	});

	it('keeps valid data but withholds a UID when the serial is missing or malformed', () => {
		for (const serialNumber of ['', '4:aa', '04:aa-bb', '04:za', 'abc', 'aa'.repeat(33)]) {
			expect(classifyBrowserNfc({ serialNumber, records: [tigerTag(42)] })).toMatchObject({
				kind: 'tigertag',
				serialNumber,
				uid: null
			});
		}
		expect(classifyBrowserNfc({ serialNumber: 'ab'.repeat(32), records: [] }).uid).toBe('AB'.repeat(32));
	});

	it('ignores unreadable, unrelated, and unsupported records', () => {
		const records = [
			textRecord('url', 'javascript:alert(1)'),
			textRecord('text', 'web+spoolman:s-9223372036854775808'),
			textRecord('text', 'web+spoolman:s-1', 'not-an-encoding'),
			{ recordType: 'text', data: null },
			{ recordType: 'tigertag.io:maker', data: new DataView(new ArrayBuffer(144), 0, 8) },
			tigerTag(42, 0),
			tigerTag(0),
			{ recordType: 'unknown', data: tigerTag(42).data }
		];
		expect(classifyBrowserNfc({ serialNumber: '04aB', records })).toEqual({
			kind: 'unknown',
			serialNumber: '04aB',
			uid: '04AB'
		});
		expect(
			classifyBrowserNfc({ serialNumber: '', records: [...records, textRecord('text', 'web+spoolman:s-77')] })
		).toMatchObject({ kind: 'entity', entity: { kind: 'spool', id: '77' } });
	});

	it('accepts duplicate records that identify one target', () => {
		const records = [
			textRecord('text', 'web+spoolman:s-0042'),
			textRecord('url', 'https://example.com/spool/show/42')
		];
		expect(classifyBrowserNfc({ serialNumber: '', records })).toMatchObject({
			kind: 'entity',
			entity: { kind: 'spool', id: '42' }
		});
	});

	it('rejects conflicting records in either order without offering a UID for writes', () => {
		const spoolLink = textRecord('text', 'web+spoolman:s-42');
		for (const records of [
			[spoolLink, textRecord('url', 'https://example.com/spool/show/43')],
			[tigerTag(42), tigerTag(43)],
			[spoolLink, tigerTag(42)]
		]) {
			for (const orderedRecords of [records, [...records].reverse()]) {
				expect(classifyBrowserNfc({ serialNumber: '04:ab', records: orderedRecords })).toEqual({
					kind: 'conflict',
					serialNumber: '04:ab',
					uid: null
				});
			}
		}
	});
});
