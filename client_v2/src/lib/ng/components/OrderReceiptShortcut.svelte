<script lang="ts">
	import { onMount, tick } from 'svelte';
	import Button from '$components/Button.svelte';
	import type { EntityId } from '$lib/api/entityId';
	import { isAbortError } from '$lib/api/http';
	import { live } from '$lib/api/live';
	import { spoolSource } from '$lib/api/spoolSource';
	import { inventory } from '$lib/stores/inventory.svelte';
	import { toasts } from '$lib/stores/toasts.svelte';
	import type { Filament } from '$lib/types';
	import { getFilamentOnOrder, getOrder } from '$lib/ng/api';
	import { ng } from '$lib/ng/i18n';
	import { lowStockBadge } from '$lib/ng/lowStockBadge.svelte';
	import { currentUserIsAdmin } from '$lib/ng/me';
	import type { OnOrderInfo, Order } from '$lib/ng/types';
	import type ArriveModal from './ArriveModal.svelte';

	interface Props {
		filamentId: string;
		active: boolean;
		disabled: boolean;
		onfocusform: () => void;
	}
	let { filamentId, active = $bindable(false), disabled, onfocusform }: Props = $props();

	let onOrder = $state<OnOrderInfo>();
	let receipt = $state<{ Dialog: typeof ArriveModal; order: Order; filaments: Filament[] }>();
	let canReceive = $state(false);
	let pendingOpen = $state.raw<{ orderId: EntityId; controller: AbortController }>();
	let summaryRequest: AbortController | undefined;
	let opener: HTMLElement | null = null;

	onMount(() => {
		void currentUserIsAdmin().then((admin) => (canReceive = admin));
	});

	function refreshSummary() {
		summaryRequest?.abort();
		summaryRequest = new AbortController();
		const { signal } = summaryRequest;
		void getFilamentOnOrder(filamentId, signal)
			.then((result) => {
				if (!signal.aborted) onOrder = result;
			})
			.catch((error: unknown) => {
				if (!isAbortError(error, signal)) console.error('Failed to load the filament order', error);
			});
	}

	$effect(() => {
		if (!canReceive) return;
		refreshSummary();
		const unsubscribe = live.subscribe('order', {}, (event) => {
			if (pendingOpen && String(pendingOpen.orderId) === String(event.id)) {
				pendingOpen.controller.abort();
				pendingOpen = undefined;
			}
			refreshSummary();
		});
		return () => {
			unsubscribe();
			summaryRequest?.abort();
			pendingOpen?.controller.abort();
			active = false;
		};
	});

	async function openReceipt(event: MouseEvent) {
		if (!onOrder || pendingOpen || active || disabled) return;
		const { orderId } = onOrder;
		opener = event.currentTarget as HTMLElement;
		const request = { orderId, controller: new AbortController() };
		pendingOpen = request;
		const { signal } = request.controller;
		try {
			const [{ default: Dialog }, order] = await Promise.all([
				import('./ArriveModal.svelte'),
				getOrder(orderId, signal)
			]);
			if (signal.aborted || disabled || onOrder?.orderId !== orderId) return;
			if (!order.lines.some((line) => line.filamentId === filamentId && !line.arrivedAt)) {
				refreshSummary();
				return;
			}
			const lineIds = new Set(order.lines.map((line) => line.filamentId));
			const filaments = await Promise.all(
				Array.from(lineIds, (id) => inventory.filamentById(id) ?? spoolSource.fetchFilament(id, signal))
			);
			if (signal.aborted || disabled || onOrder?.orderId !== orderId) return;
			receipt = { Dialog, order, filaments: filaments.filter((filament) => filament !== undefined) };
			active = true;
		} catch (error) {
			if (isAbortError(error, signal)) return;
			refreshSummary();
			toasts.error(ng.orders_arrive_error());
		} finally {
			if (pendingOpen === request) pendingOpen = undefined;
		}
	}

	function refreshReceiptContext() {
		if (summaryRequest?.signal.aborted) return;
		onOrder = undefined;
		refreshSummary();
		lowStockBadge.refresh();
	}

	function closeReceipt() {
		receipt = undefined;
		active = false;
		void tick().then(() => {
			if (opener?.isConnected) opener.focus();
			else onfocusform();
		});
	}
</script>

{#if onOrder}
	<div class="order-banner">
		<span role="status">{ng.orders_banner({ id: String(onOrder.orderId) })}</span>
		<Button variant="outline" disabled={disabled || Boolean(pendingOpen)} onclick={openReceipt}>
			{ng.orders_mark_arrived()}
		</Button>
	</div>
{/if}

{#if receipt}
	{@const Dialog = receipt.Dialog}
	<Dialog
		order={receipt.order}
		filaments={receipt.filaments}
		vendors={inventory.vendors}
		onclose={closeReceipt}
		onrefresh={refreshReceiptContext}
	/>
{/if}

<style>
	.order-banner {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		justify-content: space-between;
		gap: 8px 12px;
		padding: 8px 12px;
		border: 1px solid var(--border);
		border-radius: var(--radius);
	}

	@media (pointer: coarse) {
		.order-banner :global(button) {
			min-height: 44px;
		}
	}
</style>
