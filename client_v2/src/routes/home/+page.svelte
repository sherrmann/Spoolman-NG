<script lang="ts">
	import { onMount } from 'svelte';
	import { currentUserIsAdmin } from '$lib/ng/me';
	/* eslint-disable svelte/no-navigation-without-resolve --
	   Every href below is either libraryHref()/resolve() from $lib/library/params (already
	   base-path aware) or a local constant built the same way; resolving again would double-
	   apply the base path. See routes/dashboard/+page.svelte for the same pattern. */
	import { resolve } from '$app/paths';
	import { catalogHref, libraryHref } from '$lib/library/params';
	import { live } from '$lib/api/live';
	import { isAbortError } from '$lib/api/http';
	import { listHomeSpools, listVendorCount } from '$lib/ng/api';
	import { loadSharedLowStockInputs, retirePendingLowStockInputs } from '$lib/ng/lowStockInputs';
	import { ng, plural } from '$lib/ng/i18n';
	import { parseTrans } from '$lib/ng/trans';
	import * as m from '$lib/paraglide/messages';
	import {
		computeLowStock,
		distinctMaterialCount,
		getFilamentName,
		getSpoolName,
		locationBreakdown,
		materialBreakdown,
		recentSpools,
		registeredWithinDays,
		STALE_ALERT_DAYS,
		STALE_WARN_DAYS,
		staleSpools,
		totalRemainingWeight,
		totalValue,
		vendorBreakdown,
		type LowStockRow
	} from '$lib/ng/analytics';
	import type { HomeFilament, HomeSpool, HomeVendor } from '$lib/ng/types';
	import { settings } from '$lib/stores/settings.svelte';
	import { ui } from '$lib/stores/ui.svelte';
	import { formatDurationShort } from '$lib/utils/datetime';
	import { inventoryTotal, weightAuto } from '$lib/utils/format';
	import { truncTitle } from '$lib/actions/truncated';
	import Swatch from '$components/Swatch.svelte';
	import BreakdownBar from '$lib/ng/components/BreakdownBar.svelte';
	import Timeline from '$lib/ng/components/Timeline.svelte';
	import UsageChart from '$lib/ng/components/UsageChart.svelte';
	import ThresholdEdit from '$lib/ng/components/ThresholdEdit.svelte';
	import PurchaseOptions from '$lib/ng/components/PurchaseOptions.svelte';
	import OrderedPill from '$lib/ng/components/OrderedPill.svelte';
	import MarkOrderedDialog from '$lib/ng/components/MarkOrderedDialog.svelte';
	import { lowStockBadge } from '$lib/ng/lowStockBadge.svelte';
	import Database from '@lucide/svelte/icons/database';
	import Highlighter from '@lucide/svelte/icons/highlighter';
	import Store from '@lucide/svelte/icons/store';
	import ShoppingBag from '@lucide/svelte/icons/shopping-bag';
	import TriangleAlert from '@lucide/svelte/icons/triangle-alert';
	import LayoutGrid from '@lucide/svelte/icons/layout-grid';
	import FlaskConical from '@lucide/svelte/icons/flask-conical';
	import ChartArea from '@lucide/svelte/icons/chart-area';
	import MapPin from '@lucide/svelte/icons/map-pin';

	// Ported from client/src/pages/home/index.tsx. That page reads straight off refine's
	// per-resource `useList` cache; this client has no such cache for the fork's own
	// aggregates, so the lists below are fetched directly (see $lib/ng/api) and kept
	// live the same way routes/dashboard/+page.svelte does — a spool/filament/vendor event
	// schedules one debounced reload rather than patching each derived view by hand, which
	// would mean teaching every KPI/breakdown/timeline below its own patch rule.

	// --- data loading --------------------------------------------------------

	// Each inventory read replaces this snapshot. The dashboard only reads its rows.
	let spools = $state.raw<HomeSpool[]>([]);
	let filaments = $state<HomeFilament[]>([]);
	let vendors = $state<HomeVendor[]>([]);
	let vendorCount = $state(0);
	let fallbackG = $state(0);

	let loaded = $state(false);
	let loadError = $state(false);

	let controller = new AbortController();
	let inventoryNeedsLoad = true;
	let refreshTimer: ReturnType<typeof setTimeout> | null = null;
	let inventoryRefreshQueued = false;

	async function loadDashboard(signal: AbortSignal, includeInventory: boolean) {
		try {
			const [inputs, inventory] = await Promise.all([
				loadSharedLowStockInputs(signal),
				includeInventory ? Promise.all([listHomeSpools(signal), listVendorCount(signal)]) : undefined
			]);
			if (signal.aborted) return;
			if (inventory) {
				[spools, vendorCount] = inventory;
				inventoryNeedsLoad = false;
			}
			filaments = inputs.filaments;
			vendors = inputs.vendors;
			fallbackG = inputs.fallbackG;
			loadError = false;
		} catch (e) {
			if (isAbortError(e, signal)) return;
			console.error('Failed to load dashboard data', e);
			loadError = true;
		} finally {
			if (!signal.aborted) loaded = true;
		}
	}

	function startLoad(includeInventory = true) {
		controller.abort();
		controller = new AbortController();
		// If an order event interrupts an inventory read, the new load still needs that inventory.
		inventoryNeedsLoad ||= includeInventory;
		void loadDashboard(controller.signal, inventoryNeedsLoad);
	}

	function refresh() {
		refreshDashboard(true);
	}

	function refreshDashboard(includeInventory: boolean) {
		const queuedInventory = takeQueuedInventoryRefresh();
		lowStockBadge.refresh();
		startLoad(includeInventory || queuedInventory);
	}

	function takeQueuedInventoryRefresh(): boolean {
		if (refreshTimer) clearTimeout(refreshTimer);
		refreshTimer = null;
		const refreshInventory = inventoryRefreshQueued;
		inventoryRefreshQueued = false;
		return refreshInventory;
	}

	$effect(() => {
		startLoad();
		const scheduleRefresh = (includeInventory: boolean) => {
			inventoryRefreshQueued ||= includeInventory;
			retirePendingLowStockInputs();
			if (refreshTimer) clearTimeout(refreshTimer);
			refreshTimer = setTimeout(() => {
				startLoad(takeQueuedInventoryRefresh());
			}, 400);
		};
		const scheduleInventoryRefresh = () => scheduleRefresh(true);
		const offSpool = live.subscribe('spool', {}, scheduleInventoryRefresh);
		const offFilament = live.subscribe('filament', {}, scheduleInventoryRefresh);
		const offVendor = live.subscribe('vendor', {}, scheduleInventoryRefresh);
		const offOrder = live.subscribe('order', {}, () => scheduleRefresh(false));
		return () => {
			offSpool();
			offFilament();
			offVendor();
			offOrder();
			takeQueuedInventoryRefresh();
			controller.abort();
		};
	});

	let hasSpools = $derived(spools.length > 0);

	// --- analytics (pure logic lives in $lib/ng/analytics, unit-tested there) ----------

	let filamentById = $derived(new Map(filaments.map((f) => [f.id, f])));
	let lowStock = $derived(computeLowStock(filaments, fallbackG));
	let hasLowStock = $derived(lowStock.count > 0);
	let totalRemaining = $derived(totalRemainingWeight(spools));
	let totalVal = $derived(totalValue(spools, filaments));
	let distinctMaterials = $derived(distinctMaterialCount(filaments));
	let registeredThisMonth = $derived(registeredWithinDays(spools, 30));
	let materialData = $derived(materialBreakdown(spools, filaments));
	let vendorData = $derived(vendorBreakdown(spools, filaments, vendors));
	let locationData = $derived(locationBreakdown(spools, ng.locations_no_location()));
	let topVendorName = $derived(vendorData[0]?.[0] ?? '-');
	let weightParts = $derived(inventoryTotal(totalRemaining).split(' '));

	function spoolDetail(spool: HomeSpool): string {
		const material = filamentById.get(spool.filamentId)?.material ?? '';
		return `${material} · ${weightAuto(spool.remaining)} · ${spool.location || ng.locations_no_location()}`;
	}

	function daysSince(iso: string): number {
		return (Date.now() - new Date(iso).getTime()) / 86_400_000;
	}

	let recentEntries = $derived(
		recentSpools(spools).map((spool, idx) => ({
			id: spool.id,
			href: libraryHref('spool', String(spool.id)),
			name: getSpoolName(spool, filaments, vendors),
			detail: spoolDetail(spool),
			timeLabel: m['library.dateFilter.ago']({ span: formatDurationShort(spool.lastUsed) }),
			active: idx === 0,
			color: idx === 0 ? 'var(--accent)' : undefined
		}))
	);

	let staleEntries = $derived(
		staleSpools(spools).map(({ spool, staleSince, neverUsed }) => {
			const days = daysSince(staleSince);
			const color =
				days >= STALE_ALERT_DAYS
					? 'var(--danger-soft)'
					: days >= STALE_WARN_DAYS
						? 'var(--unused-text)'
						: undefined;
			const ago = m['library.dateFilter.ago']({ span: formatDurationShort(staleSince) });
			return {
				id: spool.id,
				href: libraryHref('spool', String(spool.id)),
				name: getSpoolName(spool, filaments, vendors),
				detail: spoolDetail(spool),
				timeLabel: neverUsed ? `${ng.home_never_used()} · ${ago}` : ago,
				color
			};
		})
	);

	/** Rank tier for a breakdown/location row: 0 highlights the top row, 1 the next couple. */
	function tier(idx: number): 0 | 1 | 2 {
		return idx === 0 ? 0 : idx < 3 ? 1 : 2;
	}

	// US1 "Mark as ordered" dialog (#298), reused as-is from the full Low Stock page
	// (routes/lowstock/+page.svelte). Mounted only while a filament is actually chosen,
	// same reasoning as there.
	let markOrderedFilament = $state<HomeFilament | undefined>();

	// The catalog counts include entries without any spools, so link to the full catalogs.
	const spoolListHref = `${resolve('/')}?group=none`;
	const filamentListHref = catalogHref('filaments');
	const vendorListHref = catalogHref('manufacturers');
	const locationBoardHref = `${resolve('/dashboard')}?by=location`;

	// home.description names a <helpPageLink>, which now has a real route to point at. Parsed
	// with the same reader the Help page uses ($lib/ng/trans) rather than the index-slicing
	// this replaces: that only ever handled one hard-coded tag, and silently dropped the link
	// entirely if a translation spelled it differently.
	let description = $derived.by(() => {
		const [block] = parseTrans(ng.home_description());
		return block?.kind === 'block' ? block.inline : [];
	});
	const helpHref = resolve('/help');

	// --- tabs ------------------------------------------------------------------------

	type TabKey = 'lowstock' | 'swatches' | 'materials' | 'vendors' | 'usage';
	let activeTab = $state<TabKey | null>(null);

	// Chooses the opening tab once, the first time data is in hand — same "uncontrolled
	// default" as upstream's antd Tabs `defaultActiveKey`, so a live update that later
	// clears the low-stock count doesn't rip the tab out from under whoever is reading it.
	$effect(() => {
		if (activeTab === null && loaded && !loadError) activeTab = hasLowStock ? 'lowstock' : 'materials';
	});
	let canCreate = $state(false);
	onMount(() => {
		void currentUserIsAdmin().then((admin) => (canCreate = admin));
	});
</script>

<svelte:head>
	<!-- Composed rather than taken from a documentTitle id: upstream keeps one id per route
	     holding the whole "Name | Spoolman" string, and those are untranslated in most locales.
	     Building it from the page name localizes the half that varies. -->
	<title>{ng.home_home()} | Spoolman</title>
</svelte:head>

<div class="page scroll-y">
	{#if !loaded}
		<div class="state">{ng.loading()}</div>
	{:else if loadError}
		<div class="state error">
			<h2>{ng.home_load_error_title()}</h2>
			<p>{ng.home_load_error_desc()}</p>
			<button class="retry" onclick={refresh}>{ng.buttons_refresh()}</button>
		</div>
	{:else if !hasSpools}
		<div class="empty-hero">
			<div class="empty-hero-icon"><Database size={40} /></div>
			<h2>{ng.home_welcome()}</h2>
			<p>
				{#each description as node, i (i)}
					{#if node.kind === 'tag' && node.name === 'helpPageLink'}<a href={helpHref}>{node.text}</a
						>{:else}{node.text}{/if}
				{/each}
			</p>
			{#if canCreate}
				<button class="empty-hero-btn" onclick={() => ui.openAddModal()}>{ng.spool_titles_create()}</button>
				<div class="new-catalog">
					<a href={resolve('/vendor/create')}>{ng.home_create_vendor()}</a>
					<a href={resolve('/filament/create')}>{ng.home_create_filament()}</a>
				</div>
			{/if}
		</div>
	{:else}
		<div class="kpi-grid">
			<a class="kpi-card" href={spoolListHref}>
				<Database class="kpi-bg-icon" />
				<div class="kpi-label">{ng.spool_spool()}</div>
				<div class="kpi-value">{spools.length}</div>
				<div class="kpi-footer" style="color:var(--success)">
					+{registeredThisMonth}
					{ng.home_kpi_this_month()}
				</div>
			</a>

			<a class="kpi-card" href={filamentListHref}>
				<Highlighter class="kpi-bg-icon" />
				<div class="kpi-label">{ng.filament_filament()}</div>
				<div class="kpi-value">{filaments.length}</div>
				<div class="kpi-footer" style="color:var(--accent-soft)">
					{plural('home_kpi_materials', distinctMaterials)}
				</div>
			</a>

			<a class="kpi-card" href={vendorListHref}>
				<Store class="kpi-bg-icon" />
				<div class="kpi-label">{ng.vendor_vendor()}</div>
				<div class="kpi-value">{vendorCount}</div>
				<div class="kpi-footer muted">{ng.home_kpi_top()}: {topVendorName}</div>
			</a>

			<a class="kpi-card" href={spoolListHref}>
				<ShoppingBag class="kpi-bg-icon" />
				<div class="kpi-label">{ng.home_total_weight()}</div>
				<div class="kpi-value">{weightParts[0]} <span class="kpi-unit">{weightParts[1]}</span></div>
				{#if lowStock.count > 0}
					<div class="kpi-footer danger">
						<TriangleAlert size={11} />
						{lowStock.count}
						{ng.home_low_stock().toUpperCase()}
					</div>
				{:else}
					<div class="kpi-footer muted">
						{ng.home_total_value()}: {settings.formatPrice(totalVal)}
					</div>
				{/if}
			</a>
		</div>

		<div class="main">
			<div class="left">
				<div class="tabbar" role="tablist">
					<button
						type="button"
						role="tab"
						id="tab-lowstock"
						aria-selected={activeTab === 'lowstock'}
						aria-controls="panel-lowstock"
						class="tab-btn"
						class:active={activeTab === 'lowstock'}
						onclick={() => (activeTab = 'lowstock')}
					>
						{#if hasLowStock}<TriangleAlert size={13} class="danger" />{/if}
						{ng.home_low_stock()}
					</button>
					<button
						type="button"
						role="tab"
						id="tab-swatches"
						aria-selected={activeTab === 'swatches'}
						aria-controls="panel-swatches"
						class="tab-btn"
						class:active={activeTab === 'swatches'}
						onclick={() => (activeTab = 'swatches')}
					>
						<LayoutGrid size={13} />
						{ng.home_all_spools()}
					</button>
					<button
						type="button"
						role="tab"
						id="tab-materials"
						aria-selected={activeTab === 'materials'}
						aria-controls="panel-materials"
						class="tab-btn"
						class:active={activeTab === 'materials'}
						onclick={() => (activeTab = 'materials')}
					>
						<FlaskConical size={13} />
						{ng.home_by_material()}
					</button>
					<button
						type="button"
						role="tab"
						id="tab-vendors"
						aria-selected={activeTab === 'vendors'}
						aria-controls="panel-vendors"
						class="tab-btn"
						class:active={activeTab === 'vendors'}
						onclick={() => (activeTab = 'vendors')}
					>
						<Store size={13} />
						{ng.home_by_vendor()}
					</button>
					<button
						type="button"
						role="tab"
						id="tab-usage"
						aria-selected={activeTab === 'usage'}
						aria-controls="panel-usage"
						class="tab-btn"
						class:active={activeTab === 'usage'}
						onclick={() => (activeTab = 'usage')}
					>
						<ChartArea size={13} />
						{ng.home_usage_tab()}
					</button>
				</div>

				<div class="panel-wrap">
					{#if activeTab === 'lowstock'}
						<div role="tabpanel" id="panel-lowstock" aria-labelledby="tab-lowstock" class="panel">
							{#if lowStock.count === 0}
								<p class="empty">{ng.home_all_stocked()}</p>
							{:else}
								{#if lowStock.explicit.length > 0}
									<div class="subhead">{ng.low_stock_section_explicit()}</div>
									<ul class="lowstock-list">
										{#each lowStock.explicit as row (row.filament.id)}
											{@render lowStockRow(row)}
										{/each}
									</ul>
								{/if}
								{#if lowStock.fallback.length > 0}
									<div class="subhead">{ng.low_stock_section_fallback({ grams: fallbackG })}</div>
									<ul class="lowstock-list">
										{#each lowStock.fallback as row (row.filament.id)}
											{@render lowStockRow(row)}
										{/each}
									</ul>
								{/if}
							{/if}
						</div>
					{:else if activeTab === 'swatches'}
						<div role="tabpanel" id="panel-swatches" aria-labelledby="tab-swatches" class="panel">
							{#if spools.length === 0}
								<p class="empty">{ng.home_no_spools()}</p>
							{:else}
								<div class="swatch-grid">
									{#each spools as spool (spool.id)}
										{@const filament = filamentById.get(spool.filamentId)}
										<a
											class="swatch-item"
											href={libraryHref('spool', String(spool.id))}
											title={getSpoolName(spool, filaments, vendors)}
										>
											<Swatch
												colors={filament?.colors}
												direction={filament?.multiColorDirection}
												size={30}
												radius={6}
											/>
										</a>
									{/each}
								</div>
							{/if}
						</div>
					{:else if activeTab === 'materials'}
						<div role="tabpanel" id="panel-materials" aria-labelledby="tab-materials" class="panel">
							<div class="bar-list">
								{#each materialData as [material, stat], i (material)}
									<BreakdownBar
										label={material}
										value={inventoryTotal(stat.weight)}
										pct={(stat.weight / (materialData[0]?.[1].weight || 1)) * 100}
										tier={tier(i)}
									/>
								{/each}
							</div>
						</div>
					{:else if activeTab === 'vendors'}
						<div role="tabpanel" id="panel-vendors" aria-labelledby="tab-vendors" class="panel">
							<div class="bar-list">
								{#each vendorData as [vendor, count], i (vendor)}
									<BreakdownBar
										label={vendor}
										value={plural('chat_cards_spools', count)}
										pct={(count / (vendorData[0]?.[1] || 1)) * 100}
										tier={tier(i)}
									/>
								{/each}
							</div>
						</div>
					{:else if activeTab === 'usage'}
						<div role="tabpanel" id="panel-usage" aria-labelledby="tab-usage" class="panel">
							<UsageChart />
						</div>
					{/if}
				</div>
			</div>

			<div class="right">
				<div class="right-section">
					<h3 class="section-title">{ng.home_recently_used()}</h3>
					{#if recentEntries.length === 0}
						<p class="empty">{ng.home_no_recent()}</p>
					{:else}
						<Timeline entries={recentEntries} />
					{/if}
				</div>

				<div class="right-section">
					<h3 class="section-title">{ng.home_gathering_dust()}</h3>
					{#if staleEntries.length === 0}
						<p class="empty">{ng.home_no_stale()}</p>
					{:else}
						<Timeline entries={staleEntries} />
					{/if}
				</div>

				<div class="right-section">
					<h3 class="section-title"><MapPin size={14} /> {ng.home_by_location()}</h3>
					<div class="location-list">
						{#each locationData as [loc, count], i (loc)}
							<a class="location-item" href={locationBoardHref}>
								<span class="loc-name" use:truncTitle>{loc}</span>
								<span class="loc-badge tier-{tier(i)}">{plural('chat_cards_spools', count)}</span>
							</a>
						{/each}
					</div>
				</div>
			</div>
		</div>
	{/if}
</div>

{#snippet lowStockRow(row: LowStockRow)}
	<!-- The row is a container, not a control: it holds a mark-ordered button and a threshold
	     editor, and an <a> may not contain interactive content. The name below is the real link,
	     stretched over the row in CSS, so the whole row stays clickable without the row itself
	     pretending to be a button. Same pattern as routes/lowstock/+page.svelte. -->
	<li class="lowstock-item">
		<span class="lowstock-left">
			<Swatch
				colors={row.filament.colors}
				direction={row.filament.multiColorDirection}
				size={40}
				radius={6}
			/>
			<span class="lowstock-info">
				<a class="name" use:truncTitle href={libraryHref('filament', row.filament.id)}
					>{getFilamentName(row.filament, vendors)}</a
				>
				<span class="material">{ng.spool_fields_material()}: {row.filament.material || '?'}</span>
			</span>
		</span>
		<span class="lowstock-right" onclick={(e) => e.stopPropagation()} role="none">
			<PurchaseOptions filamentId={row.filament.id} filamentName={getFilamentName(row.filament, vendors)} />
			{#if row.onOrder}
				<OrderedPill onOrder={row.onOrder} />
			{:else}
				<button class="mark-ordered-btn" onclick={() => (markOrderedFilament = row.filament)}>
					{ng.orders_mark_ordered()}
				</button>
			{/if}
			<span class="weight" class:actionable={!row.onOrder} class:on-order={!!row.onOrder}>
				{ng.low_stock_remaining_left({ amount: weightAuto(row.remaining) })}
			</span>
			<ThresholdEdit filamentId={row.filament.id} value={row.filament.lowStockThreshold} onSaved={refresh} />
		</span>
	</li>
{/snippet}

{#if markOrderedFilament}
	<MarkOrderedDialog
		filament={markOrderedFilament}
		{vendors}
		onclose={() => (markOrderedFilament = undefined)}
		onsuccess={() => {
			markOrderedFilament = undefined;
			refreshDashboard(false);
		}}
	/>
{/if}

<style>
	.page {
		max-width: 1400px;
		width: 100%;
		margin: 0 auto;
		padding: 20px 22px 40px;
		display: flex;
		flex-direction: column;
		flex: 1;
		min-height: 0;
	}

	.state {
		flex: 1;
		display: flex;
		align-items: center;
		justify-content: center;
		color: var(--text-faint);
		font-size: 13px;
	}
	.state.error {
		flex-direction: column;
		gap: 10px;
		text-align: center;
		color: var(--text-2);
	}
	.state.error h2 {
		margin: 0;
		font-size: 16px;
	}
	.state.error p {
		margin: 0;
		color: var(--text-dim);
		font-size: 13px;
		max-width: 360px;
	}
	.retry {
		margin-top: 6px;
		background: var(--accent-fill);
		color: #fff;
		border: none;
		border-radius: var(--radius);
		padding: 8px 16px;
		font-size: 13px;
		font-weight: 600;
		cursor: pointer;
	}
	.retry:hover {
		background: var(--accent-fill-hover);
	}

	.empty-hero {
		flex: 1;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		min-height: 60vh;
		text-align: center;
		gap: 0;
	}
	.empty-hero-icon {
		width: 88px;
		height: 88px;
		border-radius: 20px;
		display: flex;
		align-items: center;
		justify-content: center;
		margin-bottom: 28px;
		background: var(--accent-fill);
		color: #fff;
		box-shadow: 0 8px 32px rgba(0, 0, 0, 0.3);
	}
	.empty-hero h2 {
		font-size: 26px;
		font-weight: 800;
		letter-spacing: -0.03em;
		margin: 0 0 8px 0;
	}
	.empty-hero p {
		font-size: 14px;
		color: var(--text-dim);
		margin: 0 0 32px 0;
		max-width: 400px;
		line-height: 1.6;
	}
	.new-catalog {
		display: flex;
		justify-content: center;
		flex-wrap: wrap;
		gap: 4px 16px;
		margin-top: 12px;
	}
	.new-catalog a {
		display: inline-flex;
		align-items: center;
		min-height: 44px;
		color: var(--accent);
		font-weight: 600;
	}
	.empty-hero-btn {
		height: 48px;
		padding: 0 32px;
		font-size: 15px;
		font-weight: 700;
		border-radius: 10px;
		letter-spacing: 0.01em;
		border: none;
		background: var(--accent-fill);
		color: #fff;
		cursor: pointer;
		box-shadow: 0 4px 20px rgba(0, 0, 0, 0.3);
		transition:
			transform 0.15s ease,
			box-shadow 0.15s ease;
	}
	.empty-hero-btn:hover {
		background: var(--accent-fill-hover);
		transform: translateY(-2px);
		box-shadow: 0 8px 32px rgba(0, 0, 0, 0.4);
	}

	/* KPI grid */
	.kpi-grid {
		display: grid;
		grid-template-columns: repeat(4, 1fr);
		gap: 16px;
		margin-bottom: 16px;
		flex-shrink: 0;
	}
	@media (max-width: 1100px) {
		.kpi-grid {
			grid-template-columns: repeat(2, 1fr);
		}
	}
	@media (max-width: 768px) {
		.kpi-grid {
			gap: 8px;
		}
		.kpi-card {
			padding: 12px 14px;
		}
		.kpi-card :global(.kpi-bg-icon) {
			display: none;
		}
		.kpi-card .kpi-value {
			font-size: 22px;
		}
		.kpi-card .kpi-footer {
			margin-top: 8px;
		}
	}

	.kpi-card {
		display: block;
		padding: 20px 24px;
		border-radius: var(--radius-lg);
		background: var(--surface);
		border: 1px solid var(--border);
		position: relative;
		overflow: hidden;
		color: inherit;
		text-decoration: none;
		transition:
			transform 0.2s ease,
			box-shadow 0.2s ease;
	}
	.kpi-card:hover {
		color: inherit;
		transform: translateY(-2px);
		box-shadow: 0 8px 32px rgba(0, 0, 0, 0.25);
	}
	.kpi-card:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
	}
	.kpi-card :global(.kpi-bg-icon) {
		position: absolute;
		right: -4px;
		bottom: -10px;
		width: 80px;
		height: 80px;
		opacity: 0.05;
		pointer-events: none;
		transition: opacity 0.3s ease;
	}
	.kpi-card:hover :global(.kpi-bg-icon) {
		opacity: 0.09;
	}
	.kpi-label {
		font-size: 10px;
		text-transform: uppercase;
		font-weight: 700;
		letter-spacing: 0.12em;
		color: var(--text-faint);
		margin-bottom: 6px;
	}
	.kpi-value {
		font-size: 32px;
		font-weight: 800;
		letter-spacing: -0.03em;
		line-height: 1.1;
	}
	.kpi-unit {
		font-size: 14px;
		font-weight: 400;
		color: var(--text-faint);
	}
	.kpi-footer {
		margin-top: 16px;
		font-size: 10px;
		font-weight: 600;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		display: flex;
		align-items: center;
		gap: 4px;
	}
	.kpi-footer.muted {
		color: var(--text-faint);
	}
	.kpi-footer.danger {
		color: var(--danger-soft);
	}

	/* Main content: tabs left, static sections right */
	.main {
		flex: 1 1 0;
		min-height: 0;
		display: grid;
		/* Let long timeline names truncate inside the right column. */
		grid-template-columns: minmax(0, 2fr) minmax(0, 1fr);
		gap: 16px;
		overflow: hidden;
	}
	.left {
		display: flex;
		flex-direction: column;
		min-height: 0;
	}
	.tabbar {
		display: flex;
		flex-wrap: wrap;
		gap: 4px;
		margin-bottom: 12px;
		flex-shrink: 0;
	}
	.tab-btn {
		display: flex;
		align-items: center;
		gap: 6px;
		padding: 7px 12px;
		border-radius: var(--radius);
		border: none;
		background: none;
		color: var(--text-dim);
		font-size: 13px;
		font-family: inherit;
		cursor: pointer;
		white-space: nowrap;
	}
	.tab-btn:hover {
		color: var(--text);
		background: var(--accent-wash-soft);
	}
	.tab-btn.active {
		font-weight: 600;
		color: var(--accent-soft);
		background: var(--accent-wash);
	}
	.tab-btn :global(.danger) {
		color: var(--danger-soft);
	}
	.panel-wrap {
		flex: 1;
		min-height: 0;
		overflow: hidden;
	}
	.panel {
		height: 100%;
		overflow-y: auto;
		padding: 20px;
		border-radius: var(--radius-lg);
		background: var(--surface);
		border: 1px solid var(--border);
	}

	.empty {
		text-align: center;
		padding: 32px;
		color: var(--text-faint);
		font-size: 13px;
	}

	/* Low stock */
	.subhead {
		font-size: 10px;
		font-weight: 700;
		text-transform: uppercase;
		letter-spacing: 0.1em;
		color: var(--text-faint);
		margin: 16px 0 8px;
	}
	.subhead:first-child {
		margin-top: 0;
	}
	.lowstock-list {
		display: flex;
		flex-direction: column;
		gap: 8px;
		/* Drop the browser's default list indent: the rows are cards, not bullets, and the 40px
		   it adds is a sixth of a small phone's width. */
		list-style: none;
		margin: 0;
		padding: 0;
	}
	.lowstock-item {
		position: relative;
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 16px;
		width: 100%;
		padding: 12px 14px;
		border-radius: var(--radius);
		background: var(--surface-2);
		color: inherit;
		text-decoration: none;
		cursor: pointer;
		transition: background 0.15s ease;
	}
	.lowstock-item:hover {
		background: var(--surface-raised);
	}
	.lowstock-item:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: -2px;
	}
	.lowstock-left {
		display: flex;
		align-items: center;
		gap: 14px;
		min-width: 0;
		flex: 1;
	}
	.lowstock-info {
		display: flex;
		flex-direction: column;
		min-width: 0;
	}
	.lowstock-info .name {
		font-size: 13px;
		font-weight: 600;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.lowstock-info .material {
		font-size: 11px;
		color: var(--text-faint);
		margin-top: 2px;
	}
	.lowstock-item .name::after {
		content: '';
		position: absolute;
		inset: 0;
		border-radius: inherit;
	}
	.lowstock-right {
		position: relative;
		z-index: 1;
	}
	.lowstock-right {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		justify-content: flex-end;
		gap: 8px;
		flex-shrink: 0;
	}
	.mark-ordered-btn {
		white-space: nowrap;
		border: 1px solid var(--border-strong);
		background: none;
		color: var(--text-2);
		border-radius: var(--radius);
		padding: 5px 9px;
		font-size: 11.5px;
		font-weight: 500;
		font-family: inherit;
		cursor: pointer;
	}
	.mark-ordered-btn:hover {
		border-color: var(--accent);
		color: var(--text);
	}
	.weight {
		font-size: 13px;
		font-weight: 700;
		white-space: nowrap;
	}
	.weight.actionable {
		color: var(--danger-soft);
	}
	.weight.on-order {
		color: var(--text-faint);
	}
	/* On a phone the name, the order button, the weight and the threshold button do not fit on
	   one line, and the right-hand group refused to shrink, pushing the threshold button off the
	   screen. Put the actions on their own line under the name, as the Low Stock page does,
	   indented to line up with the name past the 40px swatch and its 14px gap. */
	@media (max-width: 700px) {
		.lowstock-item {
			flex-wrap: wrap;
			row-gap: 8px;
		}
		.lowstock-right {
			flex-basis: 100%;
			justify-content: flex-start;
			padding-left: 54px;
		}
	}

	/* All-spools swatch grid */
	.swatch-grid {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}
	.swatch-item {
		display: block;
		cursor: pointer;
		transition: transform 0.1s ease;
	}
	.swatch-item:hover,
	.swatch-item:focus-visible {
		transform: scale(1.18);
	}

	.bar-list {
		display: flex;
		flex-direction: column;
		gap: 20px;
	}

	/* Right column */
	.right {
		display: flex;
		flex-direction: column;
		gap: 16px;
		min-height: 0;
		/* Aligns with the left column's tab content, which sits below the tab bar. */
		padding-top: 42px;
	}
	.right-section {
		flex: 1;
		min-height: 0;
		overflow-y: auto;
		padding: 20px;
		border-radius: var(--radius-lg);
		background: var(--surface);
		border: 1px solid var(--border);
	}
	.section-title {
		font-size: 15px;
		font-weight: 700;
		margin: 0 0 18px;
		display: flex;
		align-items: center;
		gap: 6px;
	}

	.location-list {
		display: flex;
		flex-direction: column;
		gap: 6px;
	}
	.location-item {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		padding: 10px 14px;
		border-radius: var(--radius);
		background: var(--surface-2);
		color: inherit;
		text-decoration: none;
		transition: background 0.15s ease;
	}
	.location-item:hover {
		background: var(--surface-raised);
	}
	.location-item:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: -2px;
	}
	.loc-name {
		font-size: 13px;
		font-weight: 500;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.loc-badge {
		font-size: 10px;
		font-weight: 700;
		text-transform: uppercase;
		padding: 3px 10px;
		border-radius: 4px;
		letter-spacing: 0.02em;
		flex-shrink: 0;
	}
	.loc-badge.tier-0 {
		background: var(--accent-wash);
		color: var(--accent-soft);
	}
	.loc-badge.tier-1 {
		background: color-mix(in srgb, var(--success) 15%, transparent);
		color: var(--success);
	}
	.loc-badge.tier-2 {
		background: var(--surface-raised);
		color: var(--text-faint);
	}

	@media (max-width: 1024px) {
		.main {
			display: flex;
			flex-direction: column;
			overflow: visible;
			flex: none;
			height: auto;
		}
		.panel-wrap {
			overflow: visible;
		}
		.panel {
			height: auto;
			overflow-y: visible;
		}
		.right {
			padding-top: 0;
		}
		.right-section {
			flex: none;
			overflow-y: visible;
		}
	}
</style>
