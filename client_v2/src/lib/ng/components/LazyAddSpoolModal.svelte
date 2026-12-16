<script lang="ts">
	import Button from '$components/Button.svelte';
	import { ng } from '$lib/ng/i18n';
	import * as m from '$lib/paraglide/messages';
	import { toasts } from '$lib/stores/toasts.svelte';
	import { ui } from '$lib/stores/ui.svelte';

	let AddSpoolModal = $state<typeof import('$components/AddSpoolModal.svelte').default>();
	let pendingDialog = $state<HTMLDialogElement>();
	let loading = false;

	$effect(() => {
		if (!ui.addModalOpen || AddSpoolModal || loading) return;
		loading = true;
		void import('$components/AddSpoolModal.svelte')
			.then(({ default: component }) => {
				pendingDialog?.close();
				AddSpoolModal = component;
			})
			.catch(() => {
				if (!ui.addModalOpen) return;
				cancelPending();
				toasts.error(ng.spool_form_add_load_failed());
			})
			.finally(() => (loading = false));
	});

	$effect(() => {
		if (pendingDialog && !pendingDialog.open) pendingDialog.showModal();
	});

	function cancelPending() {
		pendingDialog?.close();
		ui.closeAddModal();
	}
</script>

{#if AddSpoolModal}
	<AddSpoolModal
		open={ui.addModalOpen}
		presetFilamentId={ui.addModalFilamentId}
		duplicateFilamentId={ui.addModalDuplicateId}
		presetArticleNumber={ui.addModalArticleNumber}
		presetIntake={ui.addModalIntake}
		onclose={() => ui.closeAddModal()}
	/>
{:else if ui.addModalOpen}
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
