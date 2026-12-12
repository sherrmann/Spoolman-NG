<script lang="ts">
	import { onDestroy } from 'svelte';
	import { getJson } from '$lib/api/http';
	import Button from '$lib/components/Button.svelte';
	import { ng } from '$lib/ng/i18n';
	import * as m from '$lib/paraglide/messages';

	interface Candidate {
		id: number;
		manufacturer: string;
		name: string;
		material: string;
		color_hex: string;
		url: string;
	}

	let {
		manufacturer,
		name,
		onselect
	}: { manufacturer: string; name: string; onselect: (hex: string) => void } = $props();

	let open = $state(false);
	let toggleButton: HTMLButtonElement;
	let maker = $state('');
	let color = $state('');
	let loading = $state(false);
	let failed = $state(false);
	let result = $state<{ candidates: Candidate[]; truncated: boolean } | null>(null);
	let request: AbortController | undefined;

	function clear() {
		request?.abort();
		loading = false;
		failed = false;
		result = null;
	}

	onDestroy(() => request?.abort());

	function toggle() {
		clear();
		open = !open;
		if (open) {
			maker = manufacturer.trim().slice(0, 100);
			color = name.trim().slice(0, 100);
		}
	}

	async function search() {
		clear();
		const controller = new AbortController();
		request = controller;
		loading = true;
		try {
			const matches = await getJson<{ candidates: Candidate[]; truncated: boolean }>(
				'/external/measured-swatches',
				{ manufacturer: maker.trim(), color: color.trim() },
				controller.signal
			);
			if (!controller.signal.aborted) result = matches;
		} catch {
			if (!controller.signal.aborted) failed = true;
		} finally {
			if (!controller.signal.aborted) loading = false;
		}
	}

	function submitOnEnter(event: KeyboardEvent) {
		if (event.key !== 'Enter' || event.isComposing) return;
		event.preventDefault();
		if (!loading && maker.trim() && color.trim()) void search();
	}
</script>

<div class="lookup">
	<button type="button" class="toggle" bind:this={toggleButton} aria-expanded={open} onclick={toggle}>
		{ng.filament_measured_swatches_lookup()}
	</button>
	{#if open}
		<div class="query">
			<label
				>{m['filament.fields.vendor']()}<input
					maxlength="100"
					bind:value={maker}
					oninput={clear}
					onkeydown={submitOnEnter}
				/></label
			>
			<label
				>{ng.filament_measured_swatches_color_name()}<input
					maxlength="100"
					bind:value={color}
					oninput={clear}
					onkeydown={submitOnEnter}
				/></label
			>
			<Button variant="outline" disabled={loading || !maker.trim() || !color.trim()} onclick={search}
				>{m['common.search']()}</Button
			>
		</div>
		<p class="credit">
			{ng.filament_measured_swatches_credit()} ·
			<a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noreferrer">CC BY 4.0</a>
		</p>
		<div role="status">
			{#if loading}
				{m['add.searching']()}
			{:else if failed}
				{ng.filament_measured_swatches_unavailable()}
			{:else if result && !result.candidates.length}
				{ng.filament_measured_swatches_empty()}
			{/if}
			{#if result?.truncated}
				{ng.filament_measured_swatches_truncated()}
			{/if}
		</div>
		{#if result?.candidates.length}
			<ul>
				{#each result.candidates as candidate (candidate.id)}
					<li>
						<span class="swatch" aria-hidden="true" style:background-color={'#' + candidate.color_hex}></span>
						<span
							>{[candidate.manufacturer, candidate.name, candidate.material, '#' + candidate.color_hex]
								.filter(Boolean)
								.join(' · ')}</span
						>
						<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- External swatch permalink provided by our backend. -->
						<a href={candidate.url} target="_blank" rel="noreferrer"
							>{ng.filament_measured_swatches_source()}</a
						>
						<Button
							variant="outline"
							onclick={() => {
								onselect(candidate.color_hex);
								toggle();
								toggleButton.focus();
							}}>{ng.filament_measured_swatches_use()}</Button
						>
					</li>
				{/each}
			</ul>
		{/if}
	{/if}
</div>

<style>
	.lookup {
		margin-top: 8px;
		font-size: 12px;
		color: var(--text-muted);
	}
	.toggle {
		background: none;
		border: 0;
		color: var(--accent-link);
		padding: 3px 0;
		font: inherit;
		cursor: pointer;
	}
	.query,
	li {
		display: flex;
		flex-wrap: wrap;
		align-items: end;
		gap: 8px;
		margin-top: 8px;
	}
	label {
		display: grid;
		gap: 3px;
		max-width: 100%;
		flex: 1 1 110px;
	}
	input {
		min-width: 0;
		width: 100%;
		border: 1px solid var(--border-strong);
		border-radius: 6px;
		padding: 6px;
		background: var(--input-bg);
		color: var(--text);
		font: inherit;
	}
	.credit {
		margin: 6px 0;
	}
	a {
		color: var(--accent-link);
	}
	ul {
		list-style: none;
		padding: 0;
		margin: 0;
	}
	li {
		align-items: center;
		overflow-wrap: anywhere;
		border-top: 1px solid var(--border);
		padding-top: 8px;
	}
	.swatch {
		display: inline-block;
		width: 22px;
		height: 22px;
		border: 1px solid var(--border-strong);
		border-radius: 4px;
	}
</style>
