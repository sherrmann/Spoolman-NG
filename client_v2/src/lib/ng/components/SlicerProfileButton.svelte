<script lang="ts">
	import { onDestroy } from 'svelte';
	import Download from '@lucide/svelte/icons/download';
	import Button from '$components/Button.svelte';
	import type { EntityId } from '$lib/api/entityId';
	import { apiErrorMessage } from '$lib/ng/errors';
	import { ng } from '$lib/ng/i18n';
	import { downloadSlicerProfile, type SlicerFormat } from '$lib/ng/importExport';
	import * as m from '$lib/paraglide/messages';

	let { filamentId }: { filamentId: EntityId } = $props();
	const titleId = $props.id();
	const formats: { format: SlicerFormat; name: string }[] = [
		{ format: 'prusa', name: 'PrusaSlicer / SuperSlicer' },
		{ format: 'orca', name: 'OrcaSlicer / Bambu Studio' },
		{ format: 'cura', name: 'Cura' }
	];
	let dialog = $state<HTMLDialogElement>();
	let request = $state<AbortController>();
	let error = $state('');

	async function download(format: SlicerFormat) {
		if (request) return;
		const controller = new AbortController();
		request = controller;
		error = '';
		try {
			await downloadSlicerProfile(filamentId, format, controller.signal, close);
		} catch (e) {
			if (!controller.signal.aborted) error = apiErrorMessage(e);
		} finally {
			if (request === controller) request = undefined;
		}
	}

	function closed() {
		request?.abort();
		request = undefined;
		error = '';
	}

	function close() {
		closed();
		dialog?.close();
	}

	onDestroy(closed);
</script>

<Button
	variant="ghost"
	title={ng.filament_buttons_download_slicer()}
	ariaLabel={ng.filament_buttons_download_slicer()}
	onclick={(event) => {
		(event.currentTarget as HTMLElement).focus();
		dialog?.showModal();
	}}><Download size={15} /></Button
>

<dialog bind:this={dialog} aria-labelledby={titleId} oncancel={closed}>
	<h2 id={titleId}>{ng.filament_buttons_download_slicer()}</h2>
	<div class="formats" aria-busy={request !== undefined}>
		{#each formats as { format, name } (format)}
			<button
				type="button"
				class="format"
				aria-disabled={request !== undefined}
				onclick={() => download(format)}
			>
				{name}
			</button>
		{/each}
	</div>
	{#if error}<p class="error" role="alert">{error}</p>{/if}
	<Button variant="outline" onclick={close}>{m['buttons.close']()}</Button>
</dialog>

<style>
	dialog {
		width: min(25rem, calc(100% - 2rem));
		max-height: 80dvh;
		overflow: auto;
		overflow-wrap: anywhere;
		border: 1px solid var(--border-strong);
		border-radius: var(--radius-lg);
		background: var(--bg);
		color: var(--text);
		padding: 20px;
	}
	dialog::backdrop {
		background: rgba(0, 0, 0, 0.6);
	}
	h2 {
		font-size: 16px;
		margin: 0;
	}
	.formats {
		display: grid;
		gap: 8px;
		margin-block: 14px;
	}
	.format {
		min-height: 44px;
		padding: 8px 12px;
		border: 1px solid var(--border-strong);
		border-radius: var(--radius);
		background: var(--surface);
		color: var(--text);
		font: inherit;
		text-align: start;
		cursor: pointer;
	}
	.format:hover {
		border-color: var(--accent);
	}
	.format[aria-disabled='true'] {
		cursor: progress;
		opacity: 0.6;
	}
	.error {
		color: var(--danger-soft);
		font-size: 13px;
	}
</style>
