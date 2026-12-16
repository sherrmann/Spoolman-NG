<script lang="ts">
	import { SPOOL_TYPES, type SpoolType } from '$lib/ng/filamentCatalogue';
	import { optionText } from '$lib/ng/filamentCatalogueText';
	import * as m from '$lib/paraglide/messages';
	import { ng } from '$lib/ng/i18n';

	let {
		value,
		inherited,
		onchange
	}: { value?: SpoolType; inherited?: string | null; onchange: (value?: SpoolType) => void } = $props();
</script>

<select
	aria-label={ng.spool_package_material()}
	value={value ?? ''}
	onchange={(event) => onchange(SPOOL_TYPES.find((type) => type === event.currentTarget.value))}
>
	<option value=""
		>{inherited
			? m['inspector.defaultFrom.filament']({ value: optionText('spool_type', inherited) })
			: '—'}</option
	>
	{#each SPOOL_TYPES as type (type)}
		<option value={type}>{optionText('spool_type', type)}</option>
	{/each}
</select>

<style>
	select {
		color-scheme: light;
	}
	:global(html[data-theme='dark']) select {
		color-scheme: dark;
	}
	@media (pointer: coarse) {
		select {
			min-width: 36px;
			min-height: 36px;
		}
	}
</style>
