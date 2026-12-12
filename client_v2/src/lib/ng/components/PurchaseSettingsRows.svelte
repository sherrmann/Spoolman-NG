<script lang="ts">
	import Toggle from '$components/Toggle.svelte';
	import SettingRow from '$components/settings/SettingRow.svelte';
	import { setSetting } from '$lib/api/settings';
	import { ng } from '$lib/ng/i18n';
	import { currentUserIsAdmin } from '$lib/ng/me';
	import { settings } from '$lib/stores/settings.svelte';
	import { trackSave } from '$lib/utils/autosave';

	let savingVisibility = false;
	let savingRegions = $state(false);

	async function toggle(enabled: boolean) {
		if (savingVisibility) return;
		savingVisibility = true;
		await trackSave(
			setSetting('purchase_links_enabled', enabled).then(() => {
				settings.purchaseLinksEnabled = enabled;
			})
		);
		savingVisibility = false;
	}

	async function saveRegions(input: HTMLInputElement) {
		const regions = [
			...new Set(
				input.value
					.split(',')
					.map((label) => label.trim().toUpperCase())
					.filter(Boolean)
			)
		];
		savingRegions = true;
		await trackSave(
			setSetting('purchase_regions', regions).then(() => {
				settings.purchaseRegions = regions;
			})
		);
		input.value = settings.purchaseRegions.join(', ');
		savingRegions = false;
	}
</script>

{#if settings.purchaseLinksEnabled !== undefined}
	{#await currentUserIsAdmin() then admin}
		{#if admin}
			<SettingRow title={ng.purchase_options_enabled_label()} desc={ng.purchase_options_enabled_help()}>
				<Toggle
					checked={settings.purchaseLinksEnabled}
					onchange={toggle}
					ariaLabel={ng.purchase_options_enabled_label()}
				/>
			</SettingRow>
			<SettingRow title={ng.purchase_options_regions_label()} desc={ng.purchase_options_regions_help()}>
				<input
					aria-label={ng.purchase_options_regions_label()}
					value={settings.purchaseRegions.join(', ')}
					placeholder="CH, DE, EU"
					disabled={savingRegions}
					onchange={(e) => saveRegions(e.currentTarget)}
				/>
			</SettingRow>
		{/if}
	{/await}
{/if}

<style>
	input {
		width: 160px;
		max-width: 40vw;
		background: var(--input-bg);
		border: 1px solid var(--border-input);
		border-radius: var(--radius);
		color: var(--text);
		padding: 6px 10px;
		font-size: 12.5px;
	}
</style>
