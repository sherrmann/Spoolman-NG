<script lang="ts">
	import { tick, untrack } from 'svelte';
	import GroupHeader from './GroupHeader.svelte';
	import Plus from '@lucide/svelte/icons/plus';
	// Spoolman NG fork seam (#412): upstream's row plus a selection checkbox.
	import SpoolRow from '$lib/ng/components/library/SpoolRow.svelte';
	import UnusedRow from './UnusedRow.svelte';
	import type { Spool } from '$lib/types';
	import type { GroupSummary } from '$lib/api/types';
	import type { LibraryState } from '$lib/library/params';
	import * as params from '$lib/library/params';
	import { groupUnusedByFilament, spoolToVM } from '$lib/utils/library';
	import { buildScopedSpoolQuery } from '$lib/api/query';
	import { SPOOL_GROUP_PAGE_SIZE, spoolSource } from '$lib/api/spoolSource';
	import { isAbortError } from '$lib/api/http';
	import { inventory } from '$lib/stores/inventory.svelte';
	import { settings } from '$lib/stores/settings.svelte';
	import { collapsedGroups, groupId } from '$lib/stores/collapsedGroups.svelte';
	import { weightAuto } from '$lib/utils/format';
	import * as m from '$lib/paraglide/messages';

	interface Props {
		group: GroupSummary;
		/** Current Library state (sort/filters/search) for the scoped query. */
		libraryState: LibraryState;
		/** Bumped by the parent on live events to force a per-group refetch. */
		revision: number;
		scrollRoot: HTMLDivElement | undefined;
		deferRows: boolean;
	}
	let { group, libraryState, revision, scrollRoot, deferRows }: Props = $props();

	const PAGE = SPOOL_GROUP_PAGE_SIZE;
	const MORE = 20;
	let spools = $state<Spool[]>([]);
	let loading = $state(false);
	let loadingMore = $state(false);

	// The spool list can be folded away behind its header, per group and remembered
	// across visits (see stores/collapsedGroups).
	let id = $derived(groupId(group.field, group.key));
	let collapsed = $derived(collapsedGroups.has(id));

	// A filament the library holds no spools of, listed so that "I have none of
	// this" is visible rather than silently absent (#1092). There is nothing under
	// the header, so there is nothing to fetch, fold or page through either.
	let noSpools = $derived(group.spoolCount === 0);

	let el: HTMLDivElement | undefined = $state();
	let nearby = $state(false);
	let canLoad = $derived(!deferRows || nearby);
	$effect(() => {
		nearby = false;
		if (!deferRows || !el || !scrollRoot) return;
		if (typeof IntersectionObserver === 'undefined') {
			nearby = true;
			return;
		}
		const observer = new IntersectionObserver(
			(entries) => {
				const entry = entries.at(-1);
				if (entry) nearby = entry.isIntersecting;
			},
			{ root: scrollRoot, rootMargin: '220px 0px' }
		);
		observer.observe(el);
		return () => observer.disconnect();
	});

	async function toggle() {
		const collapsing = !collapsed;
		collapsedGroups.toggle(id);
		if (!collapsing) return;
		// Folding a long group away removes everything you were looking at, and the
		// browser then clamps the scroller to the shorter content — leaving you
		// somewhere else in the library entirely. Pull the group you just collapsed
		// back into view; `nearest` makes this a no-op when it never left.
		await tick();
		el?.scrollIntoView({ block: 'nearest' });
	}

	// The parent's keyed {#each} recreates this component when the group identity
	// changes, so the loaded window naturally resets; persisting groups keep it.

	// Keep rendered rows as the group leaves the viewport. On return, reuse the
	// loaded window if the query and live revision still match. A reload keeps
	// as many spools as were already shown, including any appended by Show more.
	let query = $derived(buildScopedSpoolQuery(libraryState, group, PAGE, 0));
	let scopeKey = $derived(JSON.stringify([revision, group.spoolCount, group.totalRemaining, query]));
	let reqId = 0;
	let loadedKey: string | undefined;
	let baseRequest: { key: string; controller: AbortController } | undefined;
	function cancelBaseRequest() {
		if (!baseRequest) return;
		baseRequest.controller.abort();
		baseRequest = undefined;
		loading = false;
	}

	$effect(() => () => baseRequest?.controller.abort());
	$effect(() => {
		if (collapsed || noSpools) {
			cancelBaseRequest();
			loadedKey = undefined;
			return;
		}
		if (!canLoad && !baseRequest) return;
		const key = scopeKey;
		if (baseRequest && baseRequest.key !== key) cancelBaseRequest();
		// An earlier group can expand and move this one below the margin.
		// Keep a request with the current scope in flight in that case.
		if (!canLoad || key === loadedKey || baseRequest) return;
		const ctrl = new AbortController();
		const request = (baseRequest = { key, controller: ctrl });
		const want = untrack(() => spools.length) || PAGE;
		reqId++;
		loading = true;
		const scoped = { ...untrack(() => query), limit: want, signal: ctrl.signal };
		const rows =
			want === PAGE && group.field === 'filament' && group.spoolCount <= PAGE
				? spoolSource.listFilamentGroupSpools(scoped, group.spoolCount, revision)
				: spoolSource.listSpools(scoped);
		rows
			.then((page) => {
				if (baseRequest === request && !ctrl.signal.aborted) {
					spools = page.items;
					loadedKey = key;
				}
			})
			.catch((e) => {
				if (!isAbortError(e, ctrl.signal)) console.error('Failed to load group spools', e);
			})
			.finally(() => {
				if (baseRequest === request) {
					baseRequest = undefined;
					loading = false;
				}
			});
	});

	// "Show more" pages in only the NEXT slice (offset = what we already have) and
	// appends it, so each click is a constant-size request rather than re-fetching
	// an ever-growing window from offset 0. Disabled while a base load is running so
	// its append can't race the replace. Cancel it when the group or its query
	// changes, the group collapses, or the row unmounts.
	let moreCtrl: AbortController | undefined = $state();
	$effect(() => {
		const ctrl = moreCtrl;
		if (!ctrl) return;
		void scopeKey;
		void collapsed;
		return () => ctrl.abort();
	});

	async function loadMore() {
		if (loading || loadingMore) return;
		loadingMore = true;
		const ctrl = (moreCtrl = new AbortController());
		const mine = reqId;
		const key = scopeKey;
		try {
			const page = await spoolSource.listSpools({
				...query,
				limit: MORE,
				offset: spools.length,
				signal: ctrl.signal
			});
			// Drop the result if a base reload superseded us while we were waiting.
			if (mine === reqId && key === scopeKey && !collapsed && !ctrl.signal.aborted) {
				spools = [...spools, ...page.items];
			}
		} catch (e) {
			if (!isAbortError(e, ctrl.signal)) console.error('Failed to load more group spools', e);
		} finally {
			moreCtrl = undefined;
			loadingMore = false;
		}
	}

	let inUse = $derived(
		spools.filter((s) => !s.unused).map((s) => spoolToVM(s, inventory, settings.lowThreshold))
	);
	// One collapsed summary row per filament: the row speaks for its whole pile
	// ("Jade White ×6, 1000 g each"), which only holds within a single filament.
	let unusedByFilament = $derived(
		groupUnusedByFilament(
			spools.filter((s) => s.unused).map((s) => spoolToVM(s, inventory, settings.lowThreshold))
		)
	);
	let moreCount = $derived(group.spoolCount - spools.length);
	let showSwatch = $derived(group.field !== 'filament');

	let header = $derived({
		title: group.title,
		subtitle: group.subtitle,
		badge: group.badge,
		// Filament groups always name their manufacturer — as a link where there is
		// one to link to, and otherwise as a note that there isn't.
		vendorName: group.field === 'filament' ? (group.vendorName ?? m['add.noManufacturer']()) : undefined,
		colors: group.colors,
		direction: group.direction,
		meta: weightAuto(group.totalRemaining),
		count: m['library.groupSpools']({ count: group.spoolCount })
	});

	// A group header links to its entity's inspector only where the group *is* an
	// entity — filament and vendor. Material/location groups have nothing to open.
	let headerHref = $derived(
		group.field === 'filament'
			? params.selectHrefFromState(libraryState, 'filament', group.key)
			: group.field === 'vendor'
				? params.selectHrefFromState(libraryState, 'vendor', group.key)
				: undefined
	);

	// The second destination in a filament header: its manufacturer. This is the
	// only route to a vendor that doesn't go through a menu, the search box, or an
	// inspector you had to know to open first (#989).
	let vendorHref = $derived(
		group.field === 'filament' && group.vendorId
			? params.selectHrefFromState(libraryState, 'vendor', group.vendorId)
			: undefined
	);
</script>

<div bind:this={el}>
	<GroupHeader
		group={header}
		sticky
		href={headerHref}
		{vendorHref}
		{collapsed}
		{noSpools}
		ontoggle={toggle}
	/>
	{#if !collapsed && !noSpools}
		{#each inUse as vm (vm.spool.id)}
			<SpoolRow
				showLotNumbers={libraryState.showLotNumbers}
				{vm}
				{showSwatch}
				indent={26}
				context={group.field}
			/>
		{/each}
		{#each unusedByFilament as unused (unused[0].spool.id)}
			{#if unused.length === 1}
				<!-- A lone unused spool gains nothing from a collapsing header — it just
				     adds a click and a row — so render it inline like the used spools. -->
				<SpoolRow
					showLotNumbers={libraryState.showLotNumbers}
					vm={unused[0]}
					{showSwatch}
					indent={26}
					context={group.field}
				/>
			{:else}
				<UnusedRow
					showLotNumbers={libraryState.showLotNumbers}
					{unused}
					{showSwatch}
					indent={26}
					context={group.field}
				/>
			{/if}
		{/each}
		{#if moreCount > 0}
			<button class="more" onclick={loadMore} disabled={loading || loadingMore}
				><Plus size={13} /> {m['library.showMore']({ count: moreCount })}</button
			>
		{/if}
	{/if}
</div>

<style>
	.more {
		display: block;
		width: 100%;
		text-align: left;
		padding: 7px 14px 7px 40px;
		border: none;
		border-top: 1px solid var(--hairline);
		background: none;
		color: var(--accent-link);
		font-size: 11.5px;
		cursor: pointer;
		font-family: inherit;
	}
	.more:hover {
		background: var(--surface-2);
	}
	.more:disabled {
		cursor: default;
		opacity: 0.6;
	}
	.more:disabled:hover {
		background: none;
	}
</style>
