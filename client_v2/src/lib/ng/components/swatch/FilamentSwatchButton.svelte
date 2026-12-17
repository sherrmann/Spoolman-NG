<script lang="ts">
	/**
	 * Spoolman NG fork addition (#415 step 3): the filament inspector's "3D-printable swatch"
	 * icon, beside duplicate and delete. Load the 3MF download dialog when the user opens it.
	 */
	import Button from '$components/Button.svelte';
	import Box from '@lucide/svelte/icons/box';
	import { onDestroy } from 'svelte';
	import type { Filament } from '$lib/types';
	import { ng } from '$lib/ng/i18n';
	import { toasts } from '$lib/stores/toasts.svelte';
	import LazyModal from '../LazyModal.svelte';

	let { filament }: { filament: Filament } = $props();
	let open = $state(false);
	function close() {
		open = false;
	}
	onDestroy(close);
</script>

<Button
	variant="ghost"
	title={ng.filament_swatch_title()}
	ariaLabel={ng.filament_swatch_title()}
	onclick={() => (open = true)}><Box size={15} /></Button
>
<LazyModal
	{open}
	load={() => import('./SwatchDownloadDialog.svelte')}
	onCancel={close}
	onLoadError={() => toasts.error(ng.filament_swatch_load_failed())}
>
	{#snippet children(SwatchDownloadDialog)}
		{#if open}
			<SwatchDownloadDialog {filament} onclose={close} />
		{/if}
	{/snippet}
</LazyModal>
