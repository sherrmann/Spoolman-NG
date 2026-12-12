<script lang="ts">
	import ColorEditor from '$lib/components/ColorEditor.svelte';
	import Button from '$lib/components/Button.svelte';
	import type { MultiColorDirection } from '$lib/types';
	import { alphaOf, withAlpha } from '$lib/utils/color';
	import { HEX_RE } from '$lib/utils/validate';
	import * as m from '$lib/paraglide/messages';
	import MeasuredSwatchLookup from './MeasuredSwatchLookup.svelte';

	interface ColorFields {
		colors: string[];
		direction?: MultiColorDirection;
	}

	let {
		colors,
		direction,
		manufacturer,
		name,
		confirmSave = false,
		onchange
	}: ColorFields & {
		manufacturer: string;
		name: string;
		confirmSave?: boolean;
		onchange: (fields: ColorFields) => void;
	} = $props();

	// The inspector autosaves manual edits. Stage a lookup separately until Save;
	// the create form already owns an unsaved draft.
	let staged = $state<ColorFields | null>(null);
	let revision = $state(0);
	let fields = $derived(staged ?? { colors, direction });

	function select(hex: string) {
		const selected = { colors: [withAlpha(hex, alphaOf(fields.colors[0]))], direction: undefined };
		if (confirmSave) staged = selected;
		else onchange(selected);
		revision++;
	}

	function edit(next: ColorFields) {
		if (staged) staged = next;
		else onchange(next);
	}

	function finish(save: boolean) {
		if (save && staged) onchange(staged);
		staged = null;
		revision++;
	}
</script>

<div class="color-editor">
	{#key revision}
		<ColorEditor colors={fields.colors} direction={fields.direction} onchange={edit} />
	{/key}
</div>
{#if staged}
	<div class="actions">
		<Button variant="outline" onclick={() => finish(false)}>{m['buttons.cancel']()}</Button>
		<Button
			disabled={!staged.colors.length || staged.colors.some((hex) => !HEX_RE.test(hex))}
			onclick={() => finish(true)}
		>
			{m['buttons.save']()}
		</Button>
	</div>
{/if}
{#if !fields.direction && fields.colors.length <= 1}
	<MeasuredSwatchLookup {manufacturer} {name} onselect={select} />
{/if}

<style>
	/* Let the native color input and hex field share the narrow inspector column in Firefox. */
	.color-editor :global(.color-main) {
		min-width: 0;
	}
	.actions {
		display: flex;
		gap: 8px;
		margin-top: 8px;
	}
</style>
