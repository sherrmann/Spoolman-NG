<script lang="ts">
	import PackageOpen from '@lucide/svelte/icons/package-open';
	import Recycle from '@lucide/svelte/icons/recycle';
	import type { Spool } from '$lib/types';
	import { ng } from '$lib/ng/i18n';

	let { spool }: { spool: Pick<Spool, 'unmountedRefill' | 'reusableSpool'> } = $props();
</script>

{#if spool.unmountedRefill || spool.reusableSpool}
	<span class="indicators">
		{#if spool.unmountedRefill}
			<span role="img" aria-label={ng.spool_unmounted_refill()} title={ng.spool_unmounted_refill()}>
				<PackageOpen size={14} aria-hidden="true" />
			</span>
		{/if}
		{#if spool.reusableSpool}
			<span role="img" aria-label={ng.spool_reusable_spool()} title={ng.spool_reusable_spool()}>
				<Recycle size={14} aria-hidden="true" />
			</span>
		{/if}
	</span>
{/if}

<style>
	.indicators {
		display: inline-flex;
		flex: none;
		align-items: center;
		gap: 3px;
		color: var(--accent-link);
	}
	.indicators > span {
		display: inline-flex;
	}
</style>
