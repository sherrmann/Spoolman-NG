<script lang="ts">
	import { type EntityId } from '$lib/api/entityId';
	/* eslint-disable svelte/no-navigation-without-resolve --
	   Every href below goes through libraryHref() from $lib/library/params, which already
	   resolves against the deploy base path; resolving again here would double-apply it. See
	   routes/lowstock/+page.svelte for the same pattern. */
	// The page a scanned `WEB+SPOOLMAN:L-<id>` location label lands on (#103): one Location
	// entity's name, comment, custom-field values and spool count, plus the spools currently AT
	// that location.
	//
	// "Currently at" is found the same way the board (routes/dashboard) does it: by matching
	// `spool.location` -- a plain name STRING -- against this row's own `name`. There is no
	// foreign key between the two (see $lib/ng/types's `Location` doc comment), so this page
	// never writes a spool's location and a rename made on /locations never "moves" anything
	// here -- it just changes which spools this page's filter happens to match.
	//
	// Not the location board: read-only over the spool list, and no drag/drop. It exists for the
	// registry entity and for someone arriving via a scanned label, not for reassigning spools.
	// No print button either -- location label printing is handled separately.
	import { untrack } from 'svelte';
	import { isAbortError, HttpError } from '$lib/api/http';
	import { live } from '$lib/api/live';
	import { spoolSource } from '$lib/api/spoolSource';
	import { getLocation } from '$lib/ng/api';
	import { fields } from '$lib/stores/fields.svelte';
	import { inventory } from '$lib/stores/inventory.svelte';
	import { ng } from '$lib/ng/i18n';
	import { getFilamentName, getWeightPct } from '$lib/ng/analytics';
	import { weightAuto } from '$lib/utils/format';
	import { libraryHref } from '$lib/library/params';
	import Field from '$components/Field.svelte';
	import FieldGrid from '$components/FieldGrid.svelte';
	import ExtraFieldInput from '$components/ExtraFieldInput.svelte';
	import SectionLabel from '$components/SectionLabel.svelte';
	import ProgressBar from '$components/ProgressBar.svelte';
	import type { Location } from '$lib/ng/types';
	import type { Spool } from '$lib/types';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	let id = $derived(data.id);

	// --- the location itself + its field definitions ------------------------------------

	let location = $state<Location | undefined>();
	// From the shared, cached definitions store; see routes/locations/+page.svelte.
	let fieldDefs = $derived(fields.get('location'));
	let locationLoaded = $state(false);
	let locationError = $state(false);
	// A stale/mistyped id (an old QR label for a row that's since been deleted) -- distinct
	// from a transient load failure, so the message actually explains what's wrong.
	let notFound = $state(false);

	let locController = new AbortController();
	let locationRefreshTimer: ReturnType<typeof setTimeout> | undefined;

	async function loadLocation(signal: AbortSignal, locId: EntityId) {
		locationError = false;
		notFound = false;
		try {
			// Field definitions update independently of the location route ID.
			untrack(() => fields.ensure('location'));
			const result = await getLocation(locId, signal);
			if (!signal.aborted) location = result;
		} catch (e) {
			if (isAbortError(e, signal)) return;
			if (e instanceof HttpError && e.status === 404) {
				location = undefined;
				notFound = true;
			} else {
				console.error('Failed to load location', e);
				locationError = true;
			}
		} finally {
			if (!signal.aborted) locationLoaded = true;
		}
	}

	function refreshLocation() {
		clearTimeout(locationRefreshTimer);
		locController.abort();
		locController = new AbortController();
		loadLocation(locController.signal, id);
	}

	$effect(() => {
		location = undefined;
		locationLoaded = false;
		refreshLocation();
		return () => {
			clearTimeout(locationRefreshTimer);
			locController.abort();
		};
	});

	// Keep the same socket when navigating between details.
	$effect(() =>
		live.subscribe('location', {}, (event) => {
			if (event.id !== id) return;
			// A superseded read could otherwise start a spool query for the old name.
			locController.abort();
			clearTimeout(locationRefreshTimer);
			locationRefreshTimer = setTimeout(refreshLocation, 400);
		})
	);

	// --- spools currently at this location -----------------------------------------------

	let locationName = $derived(location?.id === id ? location.name : undefined);
	let spoolsHere = $state<Spool[]>([]);
	let spoolsLoaded = $state(false);
	let spoolsError = $state(false);

	let spoolController = new AbortController();

	async function loadSpools(name: string, signal: AbortSignal) {
		try {
			const result = await spoolSource.listLocationSpools(name, signal);
			if (signal.aborted) return;
			spoolsHere = result;
			spoolsError = false;
		} catch (e) {
			if (isAbortError(e, signal)) return;
			console.error('Failed to load spools', e);
			spoolsError = true;
		} finally {
			if (!signal.aborted) spoolsLoaded = true;
		}
	}

	function refreshSpools() {
		const name = locationName;
		if (name === undefined) return;
		spoolController.abort();
		spoolController = new AbortController();
		loadSpools(name, spoolController.signal);
	}

	// Only a name change affects the match. A sensor update leaves the spool list alone.
	$effect(() => {
		spoolsHere = [];
		spoolsLoaded = false;
		spoolsError = false;
		refreshSpools();
		return () => spoolController.abort();
	});
</script>

<svelte:head>
	<title>{location ? location.name : ng.locations_location()} | Spoolman</title>
</svelte:head>

<div class="page scroll-y">
	{#if !locationLoaded}
		<div class="state">{ng.loading()}</div>
	{:else if notFound}
		<div class="state">
			<!-- No dedicated ng.* string for "this id doesn't exist" (as opposed to a transient
			     load failure, which locations_fields_load_error covers) -- hardcoded English. -->
			<p>{ng.locations_show_not_found()}</p>
		</div>
	{:else if locationError}
		<div class="state error">
			<p>{ng.locations_fields_load_error()}</p>
			<button class="retry" onclick={refreshLocation}>{ng.buttons_refresh()}</button>
		</div>
	{:else if location}
		<div class="header">
			<h1>{location.name}</h1>
		</div>

		<!-- Wider than FieldGrid's 120px default: "Spools stored here" (and its translations)
		     overflow that and collide with the value. -->
		<FieldGrid labelWidth="160px">
			<Field label={ng.locations_show_comment()}>
				<span>{location.comment || '—'}</span>
			</Field>
			<Field label={ng.locations_show_spool_count()}>
				<span class="mono">{location.spoolCount ?? spoolsHere.length}</span>
			</Field>
		</FieldGrid>

		{#if fieldDefs.length > 0}
			<div>
				<SectionLabel>{ng.settings_extra_fields_tab()}</SectionLabel>
				<FieldGrid>
					{#each fieldDefs as def (def.key)}
						<Field label={def.name}>
							<ExtraFieldInput field={def} value={location.extra[def.key]} onchange={() => {}} readonly />
						</Field>
					{/each}
				</FieldGrid>
			</div>
		{/if}

		<div>
			<SectionLabel>{ng.locations_show_spools_here()}</SectionLabel>

			{#if !spoolsLoaded}
				<div class="state">{ng.loading()}</div>
			{:else if spoolsError}
				<div class="state error">
					<p>{ng.locations_load_error()}</p>
					<button class="retry" onclick={refreshSpools}>{ng.buttons_refresh()}</button>
				</div>
			{:else if spoolsHere.length === 0}
				<p class="empty">{ng.locations_show_no_spools()}</p>
			{:else}
				<div class="columns-header">
					<span class="ch-id">{ng.spool_fields_id()}</span>
					<span class="ch-filament">{ng.spool_fields_filament()}</span>
					<span class="ch-weight">{ng.spool_fields_remaining_weight()}</span>
				</div>
				<ul class="list">
					{#each spoolsHere as spool (spool.id)}
						{@const filament = inventory.filamentById(spool.filamentId)}
						<li class="row">
							<!-- Stretched-row link: `.row` is position:relative, `.spool-link` carries the
							     visible content and its ::after covers the whole row. No other interactive
							     element sits in this row, so nothing else needs raising above it. -->
							<a class="spool-link" href={libraryHref('spool', String(spool.id))}>
								<span class="spool-id mono">#{spool.id}</span>
								<span class="spool-name">{filament ? getFilamentName(filament, inventory.vendors) : '—'}</span
								>
								<span class="spool-weight">
									<ProgressBar value={filament ? getWeightPct(spool) : 0} width="40px" height={4} />
									<span class="mono">{weightAuto(spool.remaining)}</span>
								</span>
							</a>
						</li>
					{/each}
				</ul>
			{/if}
		</div>
	{/if}
</div>

<style>
	.page {
		max-width: 900px;
		width: 100%;
		margin: 0 auto;
		padding: 20px 22px 40px;
		display: flex;
		flex-direction: column;
		gap: 8px;
	}

	.header h1 {
		margin: 0 0 16px;
		font-size: 20px;
		font-weight: 800;
		letter-spacing: -0.02em;
	}

	.state {
		flex: 1;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 12px;
		padding: 48px 0;
		color: var(--text-faint);
		font-size: 13px;
	}
	.state.error p {
		margin: 0;
	}
	.retry {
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

	.empty {
		text-align: center;
		padding: 32px 0;
		color: var(--text-faint);
		font-size: 13px;
	}

	.columns-header {
		display: flex;
		align-items: center;
		gap: 16px;
		padding: 0 16px 8px;
		font-size: 11px;
		font-weight: 700;
		text-transform: uppercase;
		letter-spacing: 0.08em;
		color: var(--text-faint);
	}
	.ch-id {
		width: 60px;
		flex: none;
	}
	.ch-filament {
		flex: 1;
	}
	.ch-weight {
		width: 120px;
		flex: none;
		text-align: right;
	}

	.list {
		display: flex;
		flex-direction: column;
		gap: 8px;
		/* These rows are a semantic list -- `getByRole("listitem")` is how the browser tests
		   address them -- but not a bulleted one. `display: flex` does NOT suppress an <li>'s
		   ::marker in Chromium, so without this every row rendered a disc, indented 40px by the
		   UA stylesheet's padding-inline-start. Measured via getComputedStyle, not guessed: the
		   markers sat in the list's padding against a matching background and were easy to miss
		   on every page but the narrow one. */
		list-style: none;
		margin: 0;
		padding: 0;
	}

	.row {
		position: relative;
		border-radius: var(--radius-lg);
		background: var(--surface);
		border: 1px solid var(--border);
	}
	.row:hover {
		background: var(--surface-raised);
	}

	.spool-link {
		display: flex;
		align-items: center;
		gap: 16px;
		width: 100%;
		padding: 12px 16px;
		color: inherit;
		text-decoration: none;
	}
	.spool-link::after {
		content: '';
		position: absolute;
		inset: 0;
		border-radius: inherit;
	}
	.spool-link:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: -2px;
	}

	.spool-id {
		width: 60px;
		flex: none;
		color: var(--text-faint);
		font-size: 12.5px;
	}
	.spool-name {
		flex: 1;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: 13.5px;
		font-weight: 600;
	}
	.spool-weight {
		width: 120px;
		flex: none;
		display: flex;
		align-items: center;
		justify-content: flex-end;
		gap: 8px;
		font-size: 12.5px;
	}

	@media (max-width: 600px) {
		.ch-id,
		.spool-id {
			display: none;
		}
		.spool-weight :global(.track) {
			display: none;
		}
	}
</style>
