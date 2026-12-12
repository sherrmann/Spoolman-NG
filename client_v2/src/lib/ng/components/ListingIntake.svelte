<script lang="ts">
	import { onMount } from 'svelte';
	import Button from '$components/Button.svelte';
	import { HttpError, postJson } from '$lib/api/http';
	import { scanToSpoolEnabled } from '$lib/ng/aiApi';
	import { ng } from '$lib/ng/i18n';
	import type { SpoolIntakeExtraction } from '$lib/ng/spoolIntake';

	let { onpreview }: { onpreview: (extraction: SpoolIntakeExtraction) => void } = $props();
	let enabled = $state(false);
	let text = $state('');
	let busy = $state(false);
	let error = $state('');
	const controller = new AbortController();

	onMount(() => {
		void scanToSpoolEnabled(controller.signal).then((on) => {
			if (!controller.signal.aborted) enabled = on;
		});
		return () => controller.abort();
	});

	async function preview() {
		if (busy || !text.trim()) return;
		busy = true;
		error = '';
		try {
			const fields = await postJson<SpoolIntakeExtraction>('/ai/spool-intake/listing', { text: text.trim() });
			if (!controller.signal.aborted) onpreview(fields);
		} catch (e) {
			if (!controller.signal.aborted)
				error =
					e instanceof HttpError && e.status === 422 ? ng.intake_listing_empty() : ng.intake_listing_failed();
		} finally {
			busy = false;
		}
	}
</script>

{#if enabled}
	<details>
		<summary>{ng.intake_listing_title()}</summary>
		<p>{ng.intake_listing_hint()}</p>
		<label
			>{ng.intake_listing_text()}<textarea bind:value={text} disabled={busy} maxlength="8000" rows="4"
			></textarea></label
		>
		<Button variant="outline" disabled={busy || !text.trim()} onclick={preview}
			>{ng.intake_listing_preview()}</Button
		>
		{#if error}<p role="alert">{error}</p>{/if}
	</details>
{/if}

<style>
	summary {
		cursor: pointer;
	}
	label,
	textarea {
		display: block;
		width: 100%;
	}
	textarea {
		resize: vertical;
		margin: 4px 0 8px;
	}
	p {
		color: var(--text-muted);
		font-size: 13px;
	}
	[role='alert'] {
		color: var(--danger);
	}
</style>
