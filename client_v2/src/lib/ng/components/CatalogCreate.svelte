<script lang="ts">
	import Button from '$components/Button.svelte';
	import Plus from '@lucide/svelte/icons/plus';
	import { onMount, tick } from 'svelte';
	import { select } from '$lib/library/params';
	import { currentUserIsAdmin } from '$lib/ng/me';
	import { page } from '$app/state';
	import { replaceState } from '$app/navigation';
	import { ng } from '$lib/ng/i18n';
	import type { Filament } from '$lib/types';
	import { scanFields, scanParams } from '$lib/ng/filamentBookmark';
	import CatalogCreateModal from './CatalogCreateModal.svelte';

	interface Props {
		kind: 'vendor' | 'filament';
		open?: boolean;
		onfilament?: (filament: Filament) => void;
		disabled?: boolean;
	}
	let { kind, open = $bindable(false), onfilament, disabled = false }: Props = $props();
	let prefill = $state.raw<URLSearchParams>();
	let allowed = $state(false);
	let opener: HTMLElement | undefined;
	let label = $derived(kind === 'vendor' ? ng.home_create_vendor() : ng.home_create_filament());
	onMount(() => {
		void currentUserIsAdmin().then((admin) => (allowed = admin));
	});

	// Consume the explicit creation request without adding a history entry.
	// Cancelling, refreshing or returning from an inspector should leave a normal list.
	$effect(() => {
		if (!allowed || onfilament || page.url.searchParams.get('create') !== kind) return;
		const url = new URL(page.url);
		url.searchParams.delete('create');
		if (kind === 'filament') {
			prefill = scanParams(url.searchParams);
			for (const key of scanFields) url.searchParams.delete(key);
		}
		// The absolute URL is already under the deployed base path.
		// eslint-disable-next-line svelte/no-navigation-without-resolve
		replaceState(url, page.state);
		open = true;
	});

	async function close() {
		open = false;
		prefill = undefined;
		await tick();
		opener?.focus();
	}
	function choseFilament(f: Filament) {
		void close();
		if (onfilament) onfilament(f);
		else select('filament', f.id);
	}
	function choseVendor(id: string) {
		void close();
		select('vendor', id);
	}
</script>

{#if allowed}
	<Button
		variant="outline"
		title={label}
		ariaLabel={label}
		{disabled}
		onclick={(e) => {
			opener = e.currentTarget as HTMLElement;
			open = true;
		}}
	>
		<Plus size={14} />{label}
	</Button>
	{#if open}
		<CatalogCreateModal
			{prefill}
			{kind}
			{label}
			onclose={close}
			onfilament={choseFilament}
			onvendor={choseVendor}
		/>
	{/if}
{/if}
