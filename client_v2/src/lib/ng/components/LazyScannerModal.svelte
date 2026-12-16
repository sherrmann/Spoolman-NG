<script lang="ts">
	import LazyModal from './LazyModal.svelte';
	import { ng } from '$lib/ng/i18n';
	import { toasts } from '$lib/stores/toasts.svelte';
	import { ui } from '$lib/stores/ui.svelte';
</script>

<LazyModal
	open={ui.scannerOpen}
	load={() => import('$components/QrScannerModal.svelte')}
	onCancel={() => ui.closeScanner()}
	onLoadError={() => toasts.error(ng.scanner_load_failed())}
>
	{#snippet children(QrScannerModal)}
		<QrScannerModal open={ui.scannerOpen} onclose={() => ui.closeScanner()} />
	{/snippet}
</LazyModal>
