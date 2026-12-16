import { listAllFilaments, lowStockFallbackG } from './api';
import type { ForkFilament } from './types';

interface LowStockInputs {
	filaments: ForkFilament[];
	fallbackG: number;
}

async function fetchInputs(signal: AbortSignal): Promise<LowStockInputs> {
	const [filaments, fallbackG] = await Promise.all([listAllFilaments(signal), lowStockFallbackG(signal)]);
	return { filaments, fallbackG };
}

interface StartupRequest {
	controller: AbortController;
	promise: Promise<LowStockInputs>;
	waiters: number;
	pending: boolean;
}

let startup: StartupRequest | undefined;

function retire(request: StartupRequest): void {
	if (startup === request) startup = undefined;
}

function start(): StartupRequest {
	const controller = new AbortController();
	const request: StartupRequest = {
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

/** The badge and a mounting page can share pending reads. Settled results are never cached. */
export async function loadInitialLowStockInputs(signal: AbortSignal): Promise<LowStockInputs> {
	signal.throwIfAborted();
	const request = (startup ??= start());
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

/** Consumers mounting after an inventory change need a new request. Existing waiters may finish. */
export function retireInitialLowStockInputs(): void {
	startup = undefined;
}

/** A retry or refresh starts its own reads. */
export function loadFreshLowStockInputs(signal: AbortSignal): Promise<LowStockInputs> {
	retireInitialLowStockInputs();
	return fetchInputs(signal);
}
