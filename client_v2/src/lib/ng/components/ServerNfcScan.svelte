<script lang="ts">
	import { onDestroy } from 'svelte';
	import { goto } from '$app/navigation';
	import Button from '$components/Button.svelte';
	import { isApiId, type EntityId } from '$lib/api/entityId';
	import { libraryHref } from '$lib/library/params';
	import * as m from '$lib/paraglide/messages';
	import { apiErrorMessage } from '../errors';
	import { ng } from '../i18n';
	import { decodedNfcTag, nfcCreateFromTag, nfcRead, type NfcScannedTag } from '../nfcApi';

	let { onclose }: { onclose: () => void } = $props();
	let pending = $state<'read' | 'create' | null>(null);
	let error = $state('');
	let uncertainCreate = $state(false);
	let unknownTag = $state(false);
	let tag = $state<NfcScannedTag | null>(null);

	const controller = new AbortController();
	const { signal } = controller;
	onDestroy(() => controller.abort());

	function openSpool(id: EntityId) {
		onclose();
		// eslint-disable-next-line svelte/no-navigation-without-resolve -- libraryHref resolves the base path.
		void goto(libraryHref('spool', String(id)));
	}

	async function readTag() {
		if (pending || signal.aborted) return;
		pending = 'read';
		error = '';
		uncertainCreate = false;
		unknownTag = false;
		tag = null;
		try {
			const result = await nfcRead(signal);
			if (signal.aborted) return;
			if (!result.success) {
				error = result.message || ng.nfc_error_read_failed();
			} else if (result.spool_id && isApiId(result.spool_id)) {
				openSpool(result.spool_id);
			} else {
				tag = decodedNfcTag(result);
				unknownTag = tag === null;
			}
		} catch (e) {
			if (!signal.aborted) error = apiErrorMessage(e, ng.nfc_error_read_failed());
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
		if (pending || signal.aborted || !tag?.uid) return;
		// Keep the scanned identity with the preview data so the API can link the created spool.
		const payload = { ...tag, uid: tag.uid };
		pending = 'create';
		error = '';
		try {
			const result = await nfcCreateFromTag(payload, signal);
			if (signal.aborted) return;
			if (result.success && result.spool_id && isApiId(result.spool_id)) {
				openSpool(result.spool_id);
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

<div class="panel">
	<p><bdi>{ng.nfc_server_scan_prompt()}</bdi></p>
	<div>
		<Button variant={tag?.uid ? 'outline' : 'primary'} onclick={readTag} disabled={pending !== null}>
			<bdi>{ng.nfc_server_scan_action()}</bdi>
		</Button>
	</div>
	<div role="status">
		{#if pending === 'read'}
			<p><bdi>{ng.nfc_reading()}</bdi></p>
		{:else if pending === 'create'}
			<p><bdi>{ng.nfc_creating_spool()}</bdi></p>
		{:else if tag}
			<p><bdi>{tag.uid ? ng.nfc_create_from_tag_description() : ng.nfc_server_scan_missing_uid()}</bdi></p>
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
		{#if tag.uid}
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
