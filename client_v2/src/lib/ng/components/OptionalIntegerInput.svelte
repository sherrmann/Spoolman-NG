<script lang="ts">
	import { filamentIntegerError } from '$lib/filament/draft';

	let {
		value,
		label,
		unit,
		onsave
	}: {
		value: number | undefined;
		label: string;
		unit?: string;
		onsave: (value: number | undefined) => Promise<void>;
	} = $props();

	const errorId = $props.id();
	let draft = $state<string | null>(null);
	let problem = $state('');
	let saving = $state(false);

	async function commit() {
		if (draft === null || saving) return;
		problem = filamentIntegerError(draft);
		if (problem) return;

		const next = draft.trim() === '' ? undefined : Number(draft);
		if (next === value) {
			draft = null;
			return;
		}
		saving = true;
		try {
			await onsave(next);
		} finally {
			draft = null;
			saving = false;
		}
	}
</script>

<span class="field">
	<span class="control" class:invalid={!!problem}>
		<input
			inputmode="numeric"
			value={draft ?? value ?? ''}
			placeholder="—"
			disabled={saving}
			aria-label={label}
			aria-invalid={!!problem}
			aria-describedby={problem ? errorId : undefined}
			oninput={(e) => {
				draft = e.currentTarget.value;
				problem = '';
			}}
			onblur={commit}
			onkeydown={(e) => {
				if (e.key !== 'Enter') return;
				e.preventDefault();
				e.currentTarget.blur();
			}}
		/>
		{#if unit}<span class="unit" dir="ltr" aria-hidden="true">{unit}</span>{/if}
	</span>
	{#if problem}<span class="error" id={errorId} role="alert">{problem}</span>{/if}
</span>

<style>
	.field {
		display: block;
		max-width: 200px;
	}
	.control {
		display: flex;
		align-items: center;
		border: 1px solid var(--border-strong);
		border-radius: 6px;
	}
	.control:focus-within {
		border-color: var(--accent);
	}
	.control.invalid {
		border-color: var(--danger);
	}
	input {
		flex: 1;
		min-width: 0;
		width: 0;
		padding: 7px 8px;
		border: 0;
		border-radius: inherit;
		background: none;
		color: var(--text);
		font: inherit;
	}
	.unit,
	.error {
		font-size: 11px;
	}
	.unit {
		margin-inline-end: 6px;
		white-space: nowrap;
		color: var(--text-faint);
	}
	.error {
		display: block;
		margin-top: 4px;
		color: var(--danger-soft);
	}
	@media (pointer: coarse) {
		input {
			min-height: 44px;
		}
	}
</style>
