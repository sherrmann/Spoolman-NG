<script lang="ts">
	import LazyModal from './LazyModal.svelte';
	import { ng } from '$lib/ng/i18n';
	import { photoIntake } from '$lib/ng/photoIntake.svelte';
	import { toasts } from '$lib/stores/toasts.svelte';
</script>

<LazyModal
	open={photoIntake.open}
	load={() => import('./PhotoIntakeModal.svelte')}
	onCancel={() => photoIntake.close()}
	onLoadError={() => toasts.error(ng.intake_load_failed())}
>
	{#snippet children(PhotoIntakeModal)}
		<PhotoIntakeModal />
	{/snippet}
</LazyModal>
