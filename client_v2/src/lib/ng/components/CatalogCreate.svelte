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
	import { mapFilament } from '$lib/api/map';
	import { fields } from '$lib/stores/fields.svelte';
	import { toasts } from '$lib/stores/toasts.svelte';
	import CatalogCreateModal, {
		type CatalogCloneSource,
		type VendorCloneSource
	} from './CatalogCreateModal.svelte';

	interface Props {
		kind: 'vendor' | 'filament';
		open?: boolean;
		onfilament?: (filament: Filament) => void;
		disabled?: boolean;
	}
	let { kind, open = $bindable(false), onfilament, disabled = false }: Props = $props();
	let prefill = $state.raw<URLSearchParams>();
	let cloneSource = $state.raw<CatalogCloneSource>();
	let allowed = $state(false);
	let opener: HTMLElement | undefined;
	let label = $derived(kind === 'vendor' ? ng.home_create_vendor() : ng.home_create_filament());
	const cloneTitles = { vendor: ng.vendor_titles_clone, filament: ng.filament_titles_clone };
	const cloneErrors = {
		vendor: ng.vendor_form_clone_load_failed,
		filament: ng.filament_form_clone_load_failed
	};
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
		if (cloneSource) {
			cloneSource = undefined;
			open = false;
		}
	});
	onDestroy(cancelCloneLookup);

	async function readClone(
		id: string,
		entity: Props['kind'],
		signal: AbortSignal
	): Promise<CatalogCloneSource> {
		if (entity === 'vendor') {
			return { kind: entity, vendor: await getJson<VendorCloneSource>(`/vendor/${id}`, {}, signal) };
		}
		// Keep stored values where the display model fills in missing names and numbers.
		const raw = await getJson<{
			name?: string | null;
			vendor?: { name?: string | null } | null;
			weight?: number | null;
			price?: number | null;
		}>(`/filament/${id}`, {}, signal);
		return {
			kind: entity,
			filament: { ...mapFilament(raw), name: raw.name ?? '' },
			vendorName: raw.vendor?.name ?? '',
			weight: raw.weight ?? undefined,
			price: raw.price ?? undefined
		};
	}

	async function loadClone(rawId: string, href: string, entity: Props['kind']) {
		cancelCloneLookup();
		const controller = new AbortController();
		cloneRequest = controller;
		try {
			const id = referenceId(rawId);
			if (!id) throw new RangeError('Clone source ID must be positive');
			const required = entity === 'vendor' ? (['vendor'] as const) : (['vendor', 'filament'] as const);
			const [source] = await Promise.all([
				readClone(String(id), entity, controller.signal),
				Promise.all(required.map((item) => (fields.isLoaded(item) ? undefined : fields.load(item))))
			]);
			if (!required.every((item) => fields.isLoaded(item))) throw new Error('Field definitions unavailable');
			if (!controller.signal.aborted && window.location.href === href) {
				cloneSource = source;
				open = true;
			}
		} catch {
			if (!controller.signal.aborted && window.location.href === href) {
				toasts.error(cloneErrors[entity]());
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
		const clone = url.searchParams.get('clone');
		url.searchParams.delete('create');
		if (kind === 'filament') {
			prefill = clone === null ? scanParams(url.searchParams) : undefined;
			for (const key of scanFields) url.searchParams.delete(key);
		}
		if (clone !== null) url.searchParams.delete('clone');
		// The absolute URL is already under the deployed base path.
		// eslint-disable-next-line svelte/no-navigation-without-resolve
		replaceState(url, page.state);
		if (clone === null) open = true;
		else void loadClone(clone, url.href, kind);
	});

	async function close() {
		open = false;
		prefill = undefined;
		cloneSource = undefined;
		await tick();
		opener?.focus();
	}
	function choseFilament(f: Filament) {
		if (!open) return;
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
			{cloneSource}
			{kind}
			label={cloneSource ? cloneTitles[cloneSource.kind]() : label}
			onclose={close}
			onfilament={choseFilament}
			onvendor={choseVendor}
		/>
	{/if}
{/if}
