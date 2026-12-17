import type { Vendor } from '$lib/types';
import { listFilamentsWithVendors, lowStockFallbackG } from './api';
import type { ForkFilament } from './types';

interface LowStockInputs {
	filaments: ForkFilament[];
	vendors: Vendor[];
	fallbackG: number;
}

async function fetchInputs(signal: AbortSignal): Promise<LowStockInputs> {
	const [inventory, fallbackG] = await Promise.all([
		listFilamentsWithVendors(signal),
		lowStockFallbackG(signal)
	]);
	return { ...inventory, fallbackG };
}

interface PendingRequest {
	controller: AbortController;
	promise: Promise<LowStockInputs>;
	waiters: number;
	pending: boolean;
}

let pendingInputs: PendingRequest | undefined;

function retire(request: PendingRequest): void {
	if (pendingInputs === request) pendingInputs = undefined;
}

function start(): PendingRequest {
	const controller = new AbortController();
	const request: PendingRequest = {
		controller,
		waiters: 0,
		pending: true,
		promise: fetchInputs(controller.signal).finally(() => {
			request.pending = false;
			retire(request);
		})
	};
	return request;
}

/** The badge and pages can share pending reads on mount or after a live event. */
export async function loadSharedLowStockInputs(signal: AbortSignal): Promise<LowStockInputs> {
	signal.throwIfAborted();
	const request = (pendingInputs ??= start());
	request.waiters++;
	return new Promise((resolve, reject) => {
		const abort = () => {
			request.waiters--;
			if (request.waiters === 0 && request.pending) {
				retire(request);
				request.controller.abort();
			}
			reject(signal.reason);
		};
		signal.addEventListener('abort', abort, { once: true });
		void request.promise.then(
			(inputs) => {
				signal.removeEventListener('abort', abort);
				resolve(inputs);
			},
			(error: unknown) => {
				signal.removeEventListener('abort', abort);
				reject(error);
			}
		);
	});
}

/** Retire reads begun before a live change. Existing waiters may finish. */
export function retirePendingLowStockInputs(): void {
	pendingInputs = undefined;
}

/** A retry or explicit refresh starts its own reads. */
export function loadFreshLowStockInputs(signal: AbortSignal): Promise<LowStockInputs> {
	retirePendingLowStockInputs();
	return fetchInputs(signal);
}
