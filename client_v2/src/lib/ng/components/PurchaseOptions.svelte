<script lang="ts">
	import { onDestroy } from 'svelte';
	import Button from '$components/Button.svelte';
	import { getJson } from '$lib/api/http';
	import { parseSetting, type SettingResponse } from '$lib/api/settings';
	import { settings } from '$lib/stores/settings.svelte';
	import { ng } from '$lib/ng/i18n';
	import * as m from '$lib/paraglide/messages';

	let { filamentId, filamentName }: { filamentId: string; filamentName: string } = $props();
	const titleId = $props.id();
	type Option = { store: string; url: string; ships_to: string[] };
	let request: AbortController | undefined;
	let result = $state<ReturnType<typeof lookup>>();
	let dialog = $state<HTMLDialogElement>();

	async function lookup(signal: AbortSignal) {
		const [options, setting] = await Promise.all([
			getJson<Option[]>(`/filament/${filamentId}/purchase-options`, {}, signal),
			getJson<SettingResponse>('/setting/purchase_regions', {}, signal).catch(() => undefined)
		]);
		const regions = parseSetting<unknown>(setting, null);
		return {
			options: options.filter((option) => /^https?:\/\//i.test(option.url)),
			regions: Array.isArray(regions) && regions.every((r) => typeof r === 'string') ? regions : null
		};
	}

	function load() {
		request?.abort();
		request = new AbortController();
		result = lookup(request.signal);
	}

	function show(node: HTMLDialogElement) {
		node.showModal();
	}

	function closed() {
		request?.abort();
		result = undefined;
	}

	onDestroy(() => request?.abort());
</script>

{#if settings.loaded && settings.purchaseLinksEnabled !== false}
	<Button variant="outline" onclick={load}>{ng.purchase_options_button()}</Button>
{/if}
{#if result && settings.purchaseLinksEnabled !== false}
	<dialog bind:this={dialog} use:show aria-labelledby={titleId} onclose={closed}>
		<h2 id={titleId}>{ng.purchase_options_title({ filament: filamentName || `#${filamentId}` })}</h2>
		{#await result}
			<p role="status">{ng.purchase_options_loading()}</p>
		{:then data}
			<p>
				{data.regions === null
					? ng.purchase_options_filter_unknown()
					: ng.purchase_options_filter({
							regions: data.regions.join(', ') || ng.purchase_options_all_regions()
						})}
			</p>
			{#if data.options.length}
				<p>{ng.purchase_options_availability()}</p>
				<ul>
					{#each data.options as option (option)}
						<li>
							<strong>{option.store}</strong>
							<!-- External catalog destinations are already absolute. -->
							<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
							<a href={option.url} target="_blank" rel="noopener noreferrer">{option.url}</a>
							<span>
								{option.ships_to.length
									? ng.purchase_options_ships_to({ regions: option.ships_to.join(', ') })
									: ng.purchase_options_shipping_unknown()}
							</span>
						</li>
					{/each}
				</ul>
			{:else}
				<p>{ng.purchase_options_empty()}</p>
			{/if}
		{:catch}
			<p role="alert">{ng.purchase_options_error()}</p>
			<Button variant="outline" onclick={load}>{ng.buttons_refresh()}</Button>
		{/await}
		<Button variant="outline" onclick={() => dialog?.close()}>{m['buttons.close']()}</Button>
	</dialog>
{/if}

<style>
	dialog {
		width: min(28rem, calc(100% - 2rem));
		max-height: 80dvh;
		overflow: auto;
		overflow-wrap: anywhere;
		border: 1px solid var(--border-strong);
		border-radius: var(--radius-lg);
		background: var(--bg);
		color: var(--text);
		padding: 20px;
		text-align: left;
	}
	dialog::backdrop {
		background: rgba(0, 0, 0, 0.6);
	}
	h2 {
		font-size: 16px;
		margin: 0;
	}
	ul {
		list-style: none;
		padding: 0;
	}
	li {
		display: grid;
		gap: 4px;
		padding: 10px 0;
		border-top: 1px solid var(--border);
	}
	li span {
		font-size: 12px;
		color: var(--text-dim);
	}
</style>
