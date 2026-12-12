<script lang="ts">
	import { printTarget } from '$lib/ng/printBookmark';
	import { resolve } from '$app/paths';
	import { untrack } from 'svelte';
	import { page } from '$app/stores';
	import Button from '$components/Button.svelte';
	import LabelDesigner from '$components/labels/LabelDesigner.svelte';
	import PrintLayoutPanel from '$components/labels/PrintLayoutPanel.svelte';
	import { labelDesigns } from '$lib/stores/labelDesigns.svelte';
	import { toasts } from '$lib/stores/toasts.svelte';
	import { labelKind, setDesignKind, type LabelDesign } from '$lib/labels/types';
	import * as m from '$lib/paraglide/messages';
	import { ng } from '$lib/ng/i18n';
	import Plus from '@lucide/svelte/icons/plus';

	const parsed = $derived(printTarget($page.url.searchParams));
	const target = $derived(parsed === 'invalid' ? null : parsed);
	const designs = $derived(
		target ? labelDesigns.designs.filter((d) => labelKind(d) === target?.kind) : labelDesigns.designs
	);
	const typeName = $derived(
		target?.kind === 'location'
			? ng.locations_location()
			: target?.kind === 'filament'
				? m['labels.typeFilament']()
				: m['labels.typeSpool']()
	);

	let selectedId = $state<string | null>(null);
	let working = $state<LabelDesign | null>(null);
	let tab = $state<'design' | 'print'>(untrack(() => target) ? 'print' : 'design');
	let saving = $state(false);
	let loadingDesigns = $state(true);
	let savedSnapshot = $state('');

	// Keep-alive: once a tab has been visited, keep it mounted (just hidden) so
	// switching tabs doesn't reset its local state (selected spools, search, etc).
	let visitedDesign = $state(untrack(() => tab) === 'design');
	let visitedPrint = $state(untrack(() => tab) === 'print');
	$effect(() => {
		if (tab === 'design') visitedDesign = true;
		else visitedPrint = true;
	});

	$effect(() => {
		// A new URL can reuse this page. Never carry an old pending choice across requests.
		selectedId = null;
		working = null;
		if (parsed === 'invalid') return;
		tab = target ? 'print' : 'design';
		let current = true;
		loadingDesigns = true;
		void labelDesigns.load().then(() => {
			if (!current) return;
			loadingDesigns = false;
			if (selectedId === null && designs.length) selectDesign(designs[0].id);
		});
		return () => {
			current = false;
		};
	});

	function clone(d: LabelDesign): LabelDesign {
		return structuredClone($state.snapshot(d)) as LabelDesign;
	}

	function selectDesign(id: string) {
		const d = designs.find((x) => x.id === id);
		if (!d) return;
		selectedId = id;
		working = clone(d);
		savedSnapshot = JSON.stringify(working);
	}

	const dirty = $derived(working !== null && JSON.stringify(working) !== savedSnapshot);

	async function newDesign() {
		// Spoolman NG fork addition (#481): create() refuses while the designs cannot be read (it
		// retries the read first), so say why nothing happened; clicking again retries once more.
		let d: LabelDesign;
		try {
			d = await labelDesigns.create(target?.kind);
		} catch (e) {
			console.error('Failed to create design', e);
			toasts.error(m['library.apiError']());
			return;
		}
		selectDesign(d.id);
		tab = 'design';
	}
	async function duplicate() {
		if (!selectedId) return;
		// Spoolman NG fork addition (#481): the store refuses changes while the designs cannot be read.
		try {
			const d = await labelDesigns.duplicate(selectedId);
			if (d) selectDesign(d.id);
		} catch (e) {
			console.error('Failed to duplicate design', e);
			toasts.error(m['library.apiError']());
		}
	}
	async function remove() {
		if (!selectedId) return;
		if (!confirm(m['labels.deleteConfirm']())) return;
		try {
			await labelDesigns.remove(selectedId);
		} catch (e) {
			console.error('Failed to delete design', e);
			toasts.error(m['library.apiError']());
			return;
		}
		selectedId = null;
		working = null;
		if (designs.length > 0) selectDesign(designs[0].id);
	}
	async function save() {
		if (!working) return;
		saving = true;
		try {
			await labelDesigns.save(clone(working));
			savedSnapshot = JSON.stringify(working);
		} catch (e) {
			console.error('Failed to save design', e);
		} finally {
			saving = false;
		}
	}
</script>

<svelte:head>
	<title>{m['documentTitle.labels.list']()}</title>
</svelte:head>

<div class="page scroll-y">
	<div class="wrap">
		<div class="title">{m['labels.designerTitle']()}</div>
		<div class="subtitle">{m['labels.designerDesc']()}</div>

		{#if parsed === 'invalid'}
			<p role="alert">{ng.printing_bookmark_invalid()}</p>
		{:else if target && loadingDesigns}
			<p role="status">{m.loading()}</p>
		{:else if target && !labelDesigns.loaded}
			<p role="alert">{m['library.apiError']()}</p>
			<Button onclick={() => window.location.reload()}>{ng.buttons_refresh()}</Button>
		{:else}
			{#if target}
				<p>{m['labels.labelType']()} · {typeName}</p>
			{/if}
			<div class="toolbar">
				<select
					aria-label={m['labels.selectDesign']()}
					value={selectedId ?? ''}
					onchange={(e) => selectDesign(e.currentTarget.value)}
					disabled={designs.length === 0}
				>
					{#if designs.length === 0}
						<option value="">{m['labels.noDesignsOption']()}</option>
					{/if}
					{#each designs as d (d.id)}
						<option value={d.id}>{d.name}</option>
					{/each}
				</select>

				{#if working}
					<input class="name" bind:value={working.name} placeholder={m['labels.designName']()} />
				{/if}

				<div class="spacer"></div>

				<Button variant="outline" onclick={newDesign}><Plus size={15} /> {m['labels.new']()}</Button>
				{#if working}
					<Button variant="outline" onclick={duplicate}>{m['labels.duplicate']()}</Button>
					<Button variant="outline" onclick={remove}>{m['buttons.delete']()}</Button>
					<Button onclick={save} disabled={saving || !dirty}
						>{saving ? m['labels.saving']() : dirty ? m['buttons.save']() : m['labels.saved']()}</Button
					>
				{/if}
			</div>

			{#if working}
				{#if !target}
					<div class="type-row">
						<span class="type-label">{m['labels.labelType']()}</span>
						<div class="seg">
							<button
								class:active={(working.kind ?? 'spool') === 'spool'}
								onclick={() => working && setDesignKind(working, 'spool')}>{m['labels.typeSpool']()}</button
							>
							<button
								class:active={working.kind === 'filament'}
								onclick={() => working && setDesignKind(working, 'filament')}
								>{m['labels.typeFilament']()}</button
							>
							<!-- Spoolman NG fork addition (#84): storage-location labels, carrying the `L-<id>`
					     QR scheme this fork's React client has printed since that issue. Its label comes
					     from the fork's own catalogue; upstream has no string for a kind it has no
					     concept of. -->
							<button
								class:active={working.kind === 'location'}
								onclick={() => working && setDesignKind(working, 'location')}
								>{ng.locations_location()}</button
							>
						</div>
						<!-- Upstream's hint describes only the filament kind ("Filament labels leave out
				     spool-only fields..."), which says nothing useful while the Location kind is
				     selected. Swap in the fork's own sentence for that case rather than leaving a
				     hint that describes a different button. -->
						<span class="type-hint">
							{working.kind === 'location' ? ng.locations_print_label_hint() : m['labels.typeHint']()}
						</span>
					</div>
				{/if}
				<div class="tabs">
					<button class:active={tab === 'design'} onclick={() => (tab = 'design')}
						>{m['labels.tabDesign']()}</button
					>
					<button class:active={tab === 'print'} onclick={() => (tab = 'print')}
						>{m['labels.tabPrint']()}</button
					>
				</div>

				{#if visitedDesign}
					<div class:hidden={tab !== 'design'}>
						<LabelDesigner bind:design={working} />
					</div>
				{/if}
				{#if visitedPrint}
					<div class:hidden={tab !== 'print'}>
						{#key target}<PrintLayoutPanel design={working} {target} />{/key}
					</div>
				{/if}
			{:else}
				<div class="blank">
					<p>{target ? ng.printing_bookmark_no_design() : m['labels.blank']()}</p>
					<Button onclick={newDesign}
						><Plus size={15} />
						{target ? m['labels.new']() + ' · ' + typeName : m['labels.createFirst']()}</Button
					>
				</div>
			{/if}
		{/if}
		{#if parsed}
			<p><a href={resolve('/labels')}>{m['labels.designerTitle']()}</a></p>
		{/if}
	</div>
</div>

<style>
	.page {
		flex: 1;
		min-height: 0;
	}
	.wrap {
		max-width: 1040px;
		margin: 0 auto;
		padding: 28px 24px 60px;
	}
	.title {
		font-size: 20px;
		font-weight: 600;
	}
	.subtitle {
		color: var(--text-dim);
		font-size: 13px;
		margin: 6px 0 20px;
		max-width: 640px;
		line-height: 1.5;
	}
	.toolbar {
		display: flex;
		align-items: center;
		gap: 10px;
		margin-bottom: 18px;
		flex-wrap: wrap;
	}
	.toolbar select,
	.name {
		border: 1px solid var(--border-strong);
		background: none;
		border-radius: 7px;
		padding: 8px 10px;
		color: var(--text);
		font-size: 13px;
		font-family: inherit;
	}
	.name {
		flex: 1;
		min-width: 160px;
		max-width: 280px;
	}
	.toolbar select:focus,
	.name:focus {
		outline: none;
		border-color: var(--accent);
	}
	.spacer {
		flex: 1;
	}
	.type-row {
		display: flex;
		align-items: center;
		gap: 12px;
		flex-wrap: wrap;
		margin-bottom: 16px;
	}
	.type-label {
		font-size: 12px;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		color: var(--text-dim);
	}
	.type-row .seg {
		display: flex;
		border: 1px solid var(--border-strong);
		border-radius: 7px;
		overflow: hidden;
	}
	.type-row .seg button {
		background: none;
		border: none;
		color: var(--text-dim);
		padding: 6px 14px;
		font-size: 12.5px;
		cursor: pointer;
	}
	.type-row .seg button.active {
		background: var(--accent-wash);
		color: var(--accent-soft);
		font-weight: 600;
	}
	.type-hint {
		font-size: 11.5px;
		color: var(--text-dim);
		flex: 1;
		min-width: 180px;
	}
	.tabs {
		display: flex;
		gap: 4px;
		margin-bottom: 20px;
		border-bottom: 1px solid var(--border);
	}
	.tabs button {
		background: none;
		border: none;
		border-bottom: 2px solid transparent;
		color: var(--text-dim);
		padding: 8px 14px;
		font-size: 13px;
		cursor: pointer;
		margin-bottom: -1px;
	}
	.tabs button.active {
		color: var(--accent-soft);
		border-bottom-color: var(--accent);
		font-weight: 600;
	}
	.hidden {
		display: none;
	}
	.blank {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 16px;
		padding: 80px 0;
		color: var(--text-dim);
	}
</style>
