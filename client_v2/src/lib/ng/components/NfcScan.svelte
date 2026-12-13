<script lang="ts">
	import { onDestroy } from 'svelte';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import Button from '$components/Button.svelte';
	import { isApiId, type EntityId } from '$lib/api/entityId';
	import { findTagHolder } from '$lib/api/tags';
	import { libraryHref } from '$lib/library/params';
	import * as m from '$lib/paraglide/messages';
	import { scanner } from '$lib/stores/scanner.svelte';
	import { NfcError, readNdefTag } from '$lib/utils/nfc';
	import { classifyBrowserNfc } from '../browserNfc';
	import { apiErrorMessage } from '../errors';
	import { ng } from '../i18n';
	import { decodedNfcTag, nfcCreateFromTag, nfcRead, type NfcScannedTag } from '../nfcApi';
	import type { ScannedEntity } from '../scanCodes';

	let {
		mode,
		canCreate,
		onclose
	}: {
		mode: 'browser' | 'server';
		canCreate: boolean;
		onclose: () => void;
	} = $props();
	let pending = $state<'read' | 'create' | null>(null);
	let error = $state('');
	let uncertainCreate = $state(false);
	let unknownTag = $state(false);
	let tag = $state<NfcScannedTag | null>(null);
	let panel = $state<HTMLDivElement | null>(null);
	const createAvailable = $derived(canCreate && !!tag?.uid);

	const controller = new AbortController();
	const { signal } = controller;
	let lastBrowserUid = '';
	onDestroy(() => controller.abort());

	$effect(() => {
		if (mode !== 'browser') return;
		scanner.browserNfcActive = true;
		return () => scanner.finishBrowserNfc(lastBrowserUid);
	});

	function openEntity(kind: ScannedEntity['kind'], id: EntityId) {
		onclose();
		if (kind === 'location') {
			void goto(resolve(`/location/show/${id}`));
			return;
		}
		// eslint-disable-next-line svelte/no-navigation-without-resolve -- libraryHref resolves the base path.
		void goto(libraryHref(kind, String(id)));
	}

	async function readBrowserTag() {
		const result = classifyBrowserNfc(await readNdefTag(signal));
		if (signal.aborted) return;
		lastBrowserUid = result.serialNumber;
		if (result.kind === 'conflict') {
			error = ng.nfc_browser_scan_conflicting_records();
			return;
		}
		if (result.kind === 'entity') {
			openEntity(result.entity.kind, result.entity.id);
			return;
		}
		const holder = result.uid ? await findTagHolder(result.uid, signal) : undefined;
		if (signal.aborted) return;
		if (holder) {
			const id = holder.kind === 'spool' ? holder.spool.id : holder.filament.id;
			openEntity(holder.kind, id);
			return;
		}
		if (result.kind === 'tigertag') {
			const data = result.data;
			const color_hex = [data.color_r, data.color_g, data.color_b]
				.map((channel) => channel.toString(16).padStart(2, '0'))
				.join('');
			const diameter_mm =
				({ 1: 1.75, 2: 2.85, 56: 1.75, 57: 2.85 } as Record<number, number>)[data.id_diameter] ?? 0;
			tag = { format: result.format, data: { ...data, color_hex, diameter_mm }, uid: result.uid };
		} else {
			unknownTag = true;
		}
	}

	const browserErrors = {
		unsupported: ng.nfc_unsupported,
		insecureContext: m['tags.nfc.insecureContext'],
		notAllowed: m['tags.nfc.notAllowed'],
		notSupported: m['tags.nfc.notSupported'],
		notReadable: m['tags.nfc.notReadable'],
		unknown: m['tags.nfc.unknown']
	};

	async function readTag() {
		if (pending || signal.aborted) return;
		// The disabled action would otherwise leave keyboard focus outside the dialog.
		panel?.focus({ preventScroll: true });
		pending = 'read';
		error = '';
		uncertainCreate = false;
		unknownTag = false;
		tag = null;
		try {
			if (mode === 'browser') {
				await readBrowserTag();
				return;
			}
			const result = await nfcRead(signal);
			if (signal.aborted) return;
			if (!result.success) {
				error = result.message || ng.nfc_error_read_failed();
			} else if (result.spool_id && isApiId(result.spool_id)) {
				openEntity('spool', result.spool_id);
			} else {
				tag = decodedNfcTag(result);
				unknownTag = tag === null;
			}
		} catch (e) {
			if (!signal.aborted)
				error =
					e instanceof NfcError ? browserErrors[e.reason]() : apiErrorMessage(e, ng.nfc_error_read_failed());
		} finally {
			if (!signal.aborted) pending = null;
		}
	}

	function createFailed(reason: string) {
		tag = null;
		error = reason;
		uncertainCreate = true;
	}

	async function createSpool() {
		if (pending || signal.aborted || !canCreate || !tag?.uid) return;
		// Keep the scanned identity with the preview data so the API can link the created spool.
		const payload = { ...tag, uid: tag.uid };
		panel?.focus({ preventScroll: true });
		pending = 'create';
		error = '';
		try {
			const result = await nfcCreateFromTag(payload, signal);
			if (signal.aborted) return;
			if (result.success && result.spool_id && isApiId(result.spool_id)) {
				openEntity('spool', result.spool_id);
			} else {
				createFailed(result.message || ng.nfc_create_error());
			}
		} catch (e) {
			if (!signal.aborted) createFailed(apiErrorMessage(e, ng.nfc_create_error()));
		} finally {
			if (!signal.aborted) pending = null;
		}
	}
</script>

<div class="panel" tabindex="-1" bind:this={panel}>
	<p><bdi>{mode === 'browser' ? ng.nfc_browser_scan_prompt() : ng.nfc_server_scan_prompt()}</bdi></p>
	<div>
		<Button variant={createAvailable ? 'outline' : 'primary'} onclick={readTag} disabled={pending !== null}>
			<bdi>{ng.nfc_server_scan_action()}</bdi>
		</Button>
	</div>
	<div role="status">
		{#if pending === 'read'}
			<p><bdi>{ng.nfc_reading()}</bdi></p>
		{:else if pending === 'create'}
			<p><bdi>{ng.nfc_creating_spool()}</bdi></p>
		{:else if tag}
			<p>
				<bdi
					>{!canCreate
						? ng.nfc_no_match()
						: tag.uid
							? ng.nfc_create_from_tag_description()
							: ng.nfc_server_scan_missing_uid()}</bdi
				>
			</p>
		{:else if unknownTag}
			<p><bdi>{ng.nfc_unknown_tag_data()}</bdi></p>
		{/if}
	</div>
	{#if error}
		<div class="error" role="alert">
			<p><bdi>{error}</bdi></p>
			{#if uncertainCreate}
				<p><bdi>{ng.nfc_server_scan_uncertain_create()}</bdi></p>
			{/if}
		</div>
	{/if}

	{#if tag}
		<dl>
			<dt>{ng.nfc_tag_format()}</dt>
			<dd>
				<bdi dir="ltr"
					>{tag.format === 'qidi' ? 'Qidi' : tag.format === 'tigertag+' ? 'TigerTag+' : 'TigerTag'}</bdi
				>
			</dd>
			{#if tag.uid}
				<dt>{m['tags.modal.uidLabel']()}</dt>
				<dd><bdi dir="ltr">{tag.uid}</bdi></dd>
			{/if}
			{#if tag.format === 'qidi'}
				<dt>{ng.nfc_tag_material()}</dt>
				<dd><bdi>{tag.data.material_name}</bdi></dd>
				<dt>{ng.nfc_tag_color()}</dt>
				<dd><bdi>{tag.data.color_name}</bdi></dd>
				<dt>{ng.nfc_tag_material_type()}</dt>
				<dd><bdi>{tag.data.material_type}</bdi></dd>
			{:else}
				{#if tag.data.color_hex}
					<dt>{ng.nfc_tag_color()}</dt>
					<dd><bdi dir="ltr">#{tag.data.color_hex}</bdi></dd>
				{/if}
				{#if tag.data.diameter_mm > 0}
					<dt>{ng.nfc_tag_diameter()}</dt>
					<dd><bdi dir="ltr">{tag.data.diameter_mm} mm</bdi></dd>
				{/if}
				{#if tag.data.weight > 0}
					<dt>{ng.nfc_tag_weight()}</dt>
					<dd><bdi dir="ltr">{tag.data.weight} g</bdi></dd>
				{/if}
				{#if tag.data.nozzle_temp > 0}
					<dt>{ng.nfc_tag_nozzle_temp()}</dt>
					<dd><bdi dir="ltr">{tag.data.nozzle_temp} °C</bdi></dd>
				{/if}
				{#if tag.data.bed_temp > 0}
					<dt>{ng.nfc_tag_bed_temp()}</dt>
					<dd><bdi dir="ltr">{tag.data.bed_temp} °C</bdi></dd>
				{/if}
			{/if}
		</dl>
		{#if createAvailable}
			<div>
				<Button onclick={createSpool} disabled={pending !== null}>
					<bdi>{ng.nfc_create_from_tag()}</bdi>
				</Button>
			</div>
		{/if}
	{/if}
</div>

<style>
	.panel {
		display: flex;
		flex-direction: column;
		gap: 10px;
		padding: 14px 20px 20px;
		font-size: 13px;
	}
	.panel :global(button) {
		white-space: normal;
	}
	[role='status']:empty {
		position: absolute;
	}
	p,
	dl,
	dd {
		margin: 0;
	}
	dl {
		display: grid;
		grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
		gap: 6px 12px;
		padding: 10px;
		background: var(--surface-2);
		border-radius: var(--radius);
		overflow-wrap: anywhere;
	}
	dt {
		color: var(--text-muted);
	}
	.error {
		color: var(--danger);
		overflow-wrap: anywhere;
	}
	.error p + p {
		margin-top: 6px;
	}
</style>
