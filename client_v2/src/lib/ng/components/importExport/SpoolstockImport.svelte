<script lang="ts">
	import Button from '$components/Button.svelte';
	import { apiErrorMessage } from '$lib/ng/errors';
	import { ng } from '$lib/ng/i18n';
	import { importSpoolstock, type SpoolstockImportResult } from '$lib/ng/importExport';
	import ImportResultView from './ImportResultView.svelte';

	let file = $state<File>();
	let busy = $state(false);
	let result = $state<SpoolstockImportResult>();
	let requestError = $state<string>();
	let canImport = $derived(
		result?.dry_run === true && result.errors.length === 0 && result.spools_created > 0
	);

	async function run(dryRun: boolean) {
		if (!file || busy || (!dryRun && !canImport)) return;
		busy = true;
		result = undefined;
		requestError = undefined;
		try {
			result = await importSpoolstock(file, dryRun);
		} catch (error) {
			requestError = apiErrorMessage(error);
		} finally {
			busy = false;
		}
	}

	function summary(r: SpoolstockImportResult): string {
		const counts = ng.settings_import_export_spoolstock_counts({
			vendors: r.vendors_created,
			newFilaments: r.filaments_created,
			reusedFilaments: r.filaments_reused,
			spools: r.spools_created,
			skipped: r.spools_skipped
		});
		return r.dry_run ? `${ng.settings_import_export_dry_run_prefix()} ${counts}` : counts;
	}
</script>

<section aria-labelledby="spoolstock-import-title">
	<h3 id="spoolstock-import-title">{ng.settings_import_export_spoolstock_title()}</h3>
	<p>{ng.settings_import_export_spoolstock_help()}</p>
	<label>
		<span>{ng.settings_import_export_spoolstock_file()}</span>
		<input
			type="file"
			accept=".csv,text/csv"
			disabled={busy}
			onchange={(event) => {
				file = event.currentTarget.files?.[0];
				result = undefined;
				requestError = undefined;
			}}
		/>
	</label>
	<div class="actions">
		<Button variant="outline" disabled={!file || busy} onclick={() => run(true)}>
			{ng.settings_import_export_spoolstock_preview()}
		</Button>
		<Button variant="primary" disabled={!canImport || busy} onclick={() => run(false)}>
			{ng.settings_import_export_spoolstock_commit()}
		</Button>
	</div>
	<div aria-busy={busy}>
		{#if requestError}
			<ImportResultView result={{ errors: [requestError], dryRun: false }} summary="" />
		{:else if result}
			<ImportResultView
				result={{ errors: result.errors, dryRun: result.dry_run }}
				summary={summary(result)}
			/>
		{/if}
	</div>
</section>

<style>
	h3 {
		margin: 0 0 4px;
		font-size: 14px;
	}
	p {
		margin: 0 0 10px;
		color: var(--muted);
		font-size: 12.5px;
	}
	label {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 4px;
		font-size: 12.5px;
	}
	input {
		min-width: 0;
		max-width: 100%;
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
		margin-top: 8px;
	}
</style>
