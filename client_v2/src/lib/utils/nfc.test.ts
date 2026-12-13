import { afterEach, describe, expect, it, vi } from 'vitest';
import { ndefScanSupported, readNdefTag, readTagUid, type NdefTagRead } from './nfc';

let scanSignal: AbortSignal | undefined;
let reading: ((ev: FakeTagEvent) => void) | undefined;
let readingError: (() => void) | undefined;
let scanError: DOMException | undefined;

interface FakeTagEvent {
	serialNumber: string;
	message?: { records: NdefTagRead['records'] };
}

class FakeReader {
	addEventListener(type: string, cb: (ev: FakeTagEvent) => void) {
		if (type === 'reading') reading = cb;
		if (type === 'readingerror') readingError = () => cb({ serialNumber: '' });
	}
	scan({ signal }: { signal: AbortSignal }) {
		scanSignal = signal;
		return scanError ? Promise.reject(scanError) : Promise.resolve();
	}
}

function stubTopLevelWindow(isSecureContext: boolean) {
	vi.stubGlobal('window', {
		NDEFReader: FakeReader,
		isSecureContext,
		get top() {
			return window;
		}
	});
}

afterEach(() => {
	vi.unstubAllGlobals();
	scanSignal = reading = undefined;
	readingError = scanError = undefined;
});

describe('readTagUid', () => {
	it('aborts the reader once the first UID arrives', async () => {
		vi.stubGlobal('window', { NDEFReader: FakeReader, isSecureContext: true });
		const caller = new AbortController();
		const promise = readTagUid(caller.signal);
		expect(scanSignal?.aborted).toBe(false);
		reading?.({ serialNumber: '04:aa' });
		await expect(promise).resolves.toBe('04:aa');
		expect(scanSignal?.aborted).toBe(true);
		expect(caller.signal.aborted).toBe(false);
	});

	it('aborts the reader when the caller aborts', async () => {
		vi.stubGlobal('window', { NDEFReader: FakeReader, isSecureContext: true });
		const caller = new AbortController();
		const promise = readTagUid(caller.signal);
		caller.abort();
		await expect(promise).rejects.toBeDefined();
		expect(scanSignal?.aborted).toBe(true);
	});

	it('does not start the reader when the caller already aborted', async () => {
		vi.stubGlobal('window', { NDEFReader: FakeReader, isSecureContext: true });
		const caller = new AbortController();
		caller.abort();
		await expect(readTagUid(caller.signal)).rejects.toBeDefined();
		expect(scanSignal).toBeUndefined();
	});

	it('keeps waiting for a UID after a transient reading error', async () => {
		stubTopLevelWindow(true);
		const result = readTagUid(new AbortController().signal);
		readingError?.();
		expect(scanSignal?.aborted).toBe(false);
		reading?.({ serialNumber: '04:aa' });
		await expect(result).resolves.toBe('04:aa');
	});
});

describe('readNdefTag', () => {
	it('returns only the first tap and preserves the original record views', async () => {
		stubTopLevelWindow(true);
		const caller = new AbortController();
		const data = new DataView(new ArrayBuffer(12), 3, 6);
		const records = [{ recordType: 'text', encoding: 'utf-8', data }];

		const result = readNdefTag(caller.signal);
		expect(ndefScanSupported()).toBe(true);
		expect(scanSignal?.aborted).toBe(false);
		reading?.({ serialNumber: '04:aa', message: { records } });
		expect(scanSignal?.aborted).toBe(true);
		reading?.({ serialNumber: '04:bb', message: { records: [] } });

		const tag = await result;
		expect(tag.serialNumber).toBe('04:aa');
		expect(tag.records[0]?.data).toBe(data);
		expect(caller.signal.aborted).toBe(false);
	});

	it('rejects with the caller’s abort reason and stops listening', async () => {
		stubTopLevelWindow(true);
		const caller = new AbortController();
		const result = readNdefTag(caller.signal);
		const closing = new Error('Scanner closed');
		caller.abort(closing);
		reading?.({ serialNumber: '04:aa', message: { records: [] } });
		await expect(result).rejects.toBe(closing);
		expect(scanSignal?.aborted).toBe(true);
	});

	it('refuses framed and insecure windows without starting NFC', async () => {
		const caller = new AbortController();
		vi.stubGlobal('window', { NDEFReader: FakeReader, isSecureContext: true, top: {} });
		expect(ndefScanSupported()).toBe(false);
		await expect(readNdefTag(caller.signal)).rejects.toMatchObject({ reason: 'unsupported' });

		stubTopLevelWindow(false);
		expect(ndefScanSupported()).toBe(false);
		await expect(readNdefTag(caller.signal)).rejects.toMatchObject({ reason: 'insecureContext' });
		expect(scanSignal).toBeUndefined();
	});

	it('reports permission denial and releases the scan', async () => {
		stubTopLevelWindow(true);
		scanError = new DOMException('Permission denied', 'NotAllowedError');
		await expect(readNdefTag(new AbortController().signal)).rejects.toMatchObject({ reason: 'notAllowed' });
		expect(scanSignal?.aborted).toBe(true);
	});

	it('reports an unreadable tap and releases the scan', async () => {
		stubTopLevelWindow(true);
		const result = readNdefTag(new AbortController().signal);
		readingError?.();
		await expect(result).rejects.toMatchObject({ reason: 'notReadable' });
		expect(scanSignal?.aborted).toBe(true);
	});
});
