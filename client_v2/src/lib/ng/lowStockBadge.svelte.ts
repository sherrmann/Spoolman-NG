/**
 * The count behind the red pill on the "Low Stock" nav tab (#417).
 *
 * It is a module singleton rather than per-component state because `NavTabs` renders twice --
 * once in the desktop row of the top bar and once in its mobile row (see TopBar.svelte) -- and
 * both are mounted at all times on every page. The badge can share pending reads with Home
 * or Low Stock on mount and after a live event. Other routes fetch the count alone.
 *
 * The count is the same one the Low Stock page's own header maths produces: flagged filaments
 * that are NOT already on an open order (`lowStockNotOnOrderCount`), which is React parity --
 * a filament somebody has already reordered needs no further attention, so it must not keep the
 * pill lit. That deliberately differs from the dashboard KPI, which counts everything flagged.
 *
 * Kept free of any DOM or component API so the maths below is importable in vitest.
 */
import { untrack } from 'svelte';
import { page } from '$app/state';
import { isAbortError } from '$lib/api/http';
import { live } from '$lib/api/live';
import { computeLowStock, lowStockNotOnOrderCount } from './analytics';
import { lowStockCount } from './api';
import { loadSharedLowStockInputs, retirePendingLowStockInputs } from './lowStockInputs';
import type { ForkFilament } from './types';

/** Live events arrive in bursts (one per spool of a filament); coalesce them, as the pages do. */
const REFRESH_DEBOUNCE_MS = 400;

/**
 * The badge number for one snapshot of the data: how many low-stock filaments are still
 * waiting on somebody. Pure, so the semantics can be pinned without a fetch or a component.
 */
export function badgeCount(filaments: ForkFilament[], fallbackG: number): number {
	return lowStockNotOnOrderCount(computeLowStock(filaments, fallbackG));
}

class LowStockBadge {
	/**
	 * Filaments needing attention. 0 until the first load lands, so nothing flashes on startup;
	 * the badge hides at 0, so "not loaded yet" and "nothing is low" look the same on purpose.
	 */
	count = $state(0);

	/**
	 * Whether a load has been asked for at all -- done, in flight, or failed -- which is what
	 * makes `ensure()` a no-op after the first caller.
	 *
	 * Deliberately NOT `$state`: `ensure()` is called from a component
	 * `$effect`, and a reactive read there would re-run that effect when the first load lands --
	 * tearing down the live subscriptions and their websockets and rebuilding them for nothing.
	 */
	private requested = false;
	/** The in-flight load, so `refresh()` can supersede it and a second `ensure()` can skip. */
	private controller: AbortController | null = null;
	/** How many mounted badges want the live subscriptions; the last one out turns them off. */
	private subscribers = 0;
	private offLive: (() => void)[] = [];
	private timer: ReturnType<typeof setTimeout> | null = null;

	/** Load once. A second caller, on the page's other `NavTabs`, is a no-op. */
	ensure(): void {
		if (this.requested) return;
		this.requested = true;
		void this.load();
	}

	/**
	 * Refresh after a write or retry. Home and Low Stock can join this new batch.
	 */
	refresh(): void {
		// This read covers live events already queued before the mutation returned.
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		retirePendingLowStockInputs();
		this.reload();
	}

	private reload(): void {
		this.requested = true;
		this.controller?.abort();
		void this.load();
	}

	/**
	 * Subscribe to the live channels that can change the count, returning the unsubscribe.
	 * Reference-counted: the mounted badges share the subscriptions, and the timer
	 * and the sockets go away only when the last of them is gone.
	 */
	start(): () => void {
		this.subscribers++;
		if (this.subscribers === 1) {
			const schedule = () => {
				// A page can mount before the timer fires and needs post-event data.
				retirePendingLowStockInputs();
				if (this.timer) clearTimeout(this.timer);
				this.timer = setTimeout(() => {
					this.timer = null;
					this.reload();
				}, REFRESH_DEBOUNCE_MS);
			};
			// Stock, thresholds and outstanding orders can all change the count.
			this.offLive = [
				live.subscribe('spool', {}, schedule),
				live.subscribe('filament', {}, schedule),
				live.subscribe('order', {}, schedule)
			];
		}
		let stopped = false;
		return () => {
			if (stopped) return; // a component teardown must not decrement twice
			stopped = true;
			this.subscribers--;
			if (this.subscribers > 0) return;
			for (const off of this.offLive) off();
			this.offLive = [];
			if (this.timer) clearTimeout(this.timer);
			this.timer = null;
			if (this.controller) {
				// The last badge releases its pending read. A later mount can try again.
				this.controller.abort();
				this.controller = null;
				this.requested = false;
			}
		};
	}

	private async load(): Promise<void> {
		const controller = new AbortController();
		this.controller = controller;
		const { signal } = controller;
		try {
			// A navigation changes which read we need next, while the live subscriptions
			// belong to the shell. Reading the route untracked keeps them connected.
			const routeId = untrack(() => page.route.id);
			let count: number;
			if (routeId === '/home' || routeId === '/lowstock') {
				const { filaments, fallbackG } = await loadSharedLowStockInputs(signal);
				count = badgeCount(filaments, fallbackG);
			} else {
				count = await lowStockCount(signal);
			}
			if (!signal.aborted) this.count = count;
		} catch (e) {
			// Ignore a cancelled load and keep the last known count.
			if (isAbortError(e, signal)) return;
			// Leave the last known count standing: a pill that vanished on a transient network
			// blip would read as "nothing is low any more", which is the wrong thing to say.
			console.error('Failed to load the low stock badge count', e);
		} finally {
			// Only if nothing has superseded this load in the meantime.
			if (this.controller === controller) this.controller = null;
		}
	}
}

export const lowStockBadge = new LowStockBadge();
