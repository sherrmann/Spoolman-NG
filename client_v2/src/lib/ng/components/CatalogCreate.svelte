<script lang="ts">
	import Button from '$components/Button.svelte';
	import Plus from '@lucide/svelte/icons/plus';
	import { onDestroy, onMount, tick } from 'svelte';
	import { select } from '$lib/library/params';
	import { currentUserIsAdmin } from '$lib/ng/me';
	import { page } from '$app/state';
	import { beforeNavigate, replaceState } from '$app/navigation';
	import { ng } from '$lib/ng/i18n';
	import type { Filament } from '$lib/types';
	import { scanFields, scanParams } from '$lib/ng/filamentBookmark';
	import { referenceId } from '$lib/api/entityId';
	import { getJson } from '$lib/api/http';
	import { fields } from '$lib/stores/fields.svelte';
	import { toasts } from '$lib/stores/toasts.svelte';
	import CatalogCreateModal, { type VendorCloneSource } from './CatalogCreateModal.svelte';

	interface Props {
		kind: 'vendor' | 'filament';
		open?: boolean;
		onfilament?: (filament: Filament) => void;
		disabled?: boolean;
	}
	let { kind, open = $bindable(false), onfilament, disabled = false }: Props = $props();
	let prefill = $state.raw<URLSearchParams>();
	let vendorClone = $state.raw<VendorCloneSource>();
	let allowed = $state(false);
	let opener: HTMLElement | undefined;
	let label = $derived(kind === 'vendor' ? ng.home_create_vendor() : ng.home_create_filament());
	let cloneRequest: AbortController | undefined;
	onMount(() => {
		void currentUserIsAdmin().then((admin) => (allowed = admin));
	});

	function cancelCloneLookup() {
		cloneRequest?.abort();
		cloneRequest = undefined;
	}
	beforeNavigate(() => {
		cancelCloneLookup();
		if (vendorClone) {
			vendorClone = undefined;
			open = false;
		}
	});
	onDestroy(cancelCloneLookup);

	async function loadVendorClone(rawId: string, href: string) {
		cancelCloneLookup();
		const controller = new AbortController();
		cloneRequest = controller;
		try {
			const id = referenceId(rawId);
			if (!id) throw new RangeError('Manufacturer ID must be positive');
			const [source] = await Promise.all([
				getJson<VendorCloneSource>(`/vendor/${id}`, {}, controller.signal),
				fields.isLoaded('vendor') ? Promise.resolve() : fields.load('vendor')
			]);
			if (!fields.isLoaded('vendor')) throw new Error('Manufacturer field definitions unavailable');
			if (!controller.signal.aborted && window.location.href === href) {
				vendorClone = source;
				open = true;
			}
		} catch {
			if (!controller.signal.aborted && window.location.href === href) {
				toasts.error(ng.vendor_form_clone_load_failed());
			}
		} finally {
			if (cloneRequest === controller) cloneRequest = undefined;
		}
	}

	// Consume the explicit creation request without adding a history entry.
	// Cancelling, refreshing or returning from an inspector should leave a normal list.
	$effect(() => {
		if (!allowed || onfilament || page.url.searchParams.get('create') !== kind) return;
		// Shallow replacements update the address bar before page.url is refreshed.
		const url = new URL(window.location.href);
		if (url.searchParams.get('create') !== kind) return;
		const clone = kind === 'vendor' ? url.searchParams.get('clone') : null;
		url.searchParams.delete('create');
		if (kind === 'filament') {
			prefill = scanParams(url.searchParams);
			for (const key of scanFields) url.searchParams.delete(key);
		}
		if (clone !== null) url.searchParams.delete('clone');
		// The absolute URL is already under the deployed base path.
		// eslint-disable-next-line svelte/no-navigation-without-resolve
		replaceState(url, page.state);
		if (clone === null) open = true;
		else void loadVendorClone(clone, url.href);
	});

	async function close() {
		open = false;
		prefill = undefined;
		vendorClone = undefined;
		await tick();
		opener?.focus();
	}
	function choseFilament(f: Filament) {
		void close();
		if (onfilament) onfilament(f);
		else select('filament', f.id);
	}
	function choseVendor(id: string) {
		if (!open) return;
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
			cancelCloneLookup();
			opener = e.currentTarget as HTMLElement;
			open = true;
		}}
	>
		<Plus size={14} />{label}
	</Button>
	{#if open}
		<CatalogCreateModal
			{prefill}
			{vendorClone}
			{kind}
			label={vendorClone ? ng.vendor_titles_clone() : label}
			onclose={close}
			onfilament={choseFilament}
			onvendor={choseVendor}
		/>
	{/if}
{/if}
