<script lang="ts" generics="Modal">
	import type { Snippet } from 'svelte';
	import Button from '$components/Button.svelte';
	import { ng } from '$lib/ng/i18n';
	import * as m from '$lib/paraglide/messages';

	let {
		open,
		load,
		onCancel,
		onLoadError,
		children
	}: {
		open: boolean;
		load: () => Promise<{ default: Modal }>;
		onCancel: () => void;
		onLoadError: () => void;
		children: Snippet<[Modal]>;
	} = $props();

	let modal = $state<Modal>();
	let pendingDialog = $state<HTMLDialogElement>();
	let loading = false;

	$effect(() => {
		if (!open || modal || loading) return;
		loading = true;
		void load()
			.then(({ default: component }) => {
				pendingDialog?.close();
				modal = component;
			})
			.catch(() => {
				if (!open) return;
				cancelPending();
				onLoadError();
			})
			.finally(() => (loading = false));
	});

	$effect(() => {
		if (pendingDialog && !pendingDialog.open) pendingDialog.showModal();
	});

	function cancelPending() {
		pendingDialog?.close();
		onCancel();
	}
</script>

{#if modal}
	{@render children(modal)}
{:else if open}
	<dialog
		bind:this={pendingDialog}
		aria-label={ng.loading()}
		oncancel={(event) => {
			event.preventDefault();
			cancelPending();
		}}
	>
		<p role="status">{ng.loading()}…</p>
		<Button variant="outline" onclick={cancelPending}>{m['buttons.cancel']()}</Button>
	</dialog>
{/if}

<style>
	dialog {
		max-width: calc(100% - 32px);
		padding: 16px;
		border: 1px solid var(--border);
		border-radius: var(--radius-md);
		background: var(--surface-2);
		color: var(--text);
	}
	dialog::backdrop {
		background: rgb(0 0 0 / 0.6);
	}
	p {
		margin: 0 0 12px;
	}
</style>
