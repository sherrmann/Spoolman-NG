<script lang="ts">
	import LazyModal from './LazyModal.svelte';
	import { ng } from '$lib/ng/i18n';
	import { toasts } from '$lib/stores/toasts.svelte';
	import { ui } from '$lib/stores/ui.svelte';
</script>

<LazyModal
	open={ui.addModalOpen}
	load={() => import('$components/AddSpoolModal.svelte')}
	onCancel={() => ui.closeAddModal()}
	onLoadError={() => toasts.error(ng.spool_form_add_load_failed())}
>
	{#snippet children(AddSpoolModal)}
		<AddSpoolModal
			open={ui.addModalOpen}
			presetFilamentId={ui.addModalFilamentId}
			duplicateFilamentId={ui.addModalDuplicateId}
			presetArticleNumber={ui.addModalArticleNumber}
			presetIntake={ui.addModalIntake}
			onclose={() => ui.closeAddModal()}
		/>
	{/snippet}
</LazyModal>
