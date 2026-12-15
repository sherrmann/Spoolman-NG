<script lang="ts">
	import * as m from '$lib/paraglide/messages';

	let { label, value, onchange }: { label: string; value?: boolean; onchange: (value?: boolean) => void } =
		$props();
</script>

<select
	aria-label={label}
	value={value === undefined ? '' : String(value)}
	onchange={(event) =>
		onchange(event.currentTarget.value === '' ? undefined : event.currentTarget.value === 'true')}
>
	<option value="">{m['library.catalog.notSet']()}</option>
	<option value="true">{m['settings.extraFields.booleanTrue']()}</option>
	<option value="false">{m['settings.extraFields.booleanFalse']()}</option>
</select>

<style>
	select {
		min-width: 0;
		max-width: 100%;
		color-scheme: light;
	}
	:global(html[data-theme='dark']) select {
		color-scheme: dark;
	}
	@media (pointer: coarse) {
		select {
			min-height: 36px;
		}
	}
</style>
