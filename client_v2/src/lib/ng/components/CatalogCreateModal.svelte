<script module lang="ts">
	import type { Extra, Filament } from '$lib/types';

	export interface VendorCloneSource {
		name?: string | null;
		comment?: string | null;
		empty_spool_weight?: number | null;
		extra?: Extra;
	}

	export type CatalogCloneSource =
		| { kind: 'vendor'; vendor: VendorCloneSource }
		| { kind: 'filament'; filament: Filament; vendorName: string; weight?: number; price?: number };
</script>

<script lang="ts">
	import { scannedFilament } from '$lib/ng/filamentBookmark';
	import { onMount, tick } from 'svelte';
	import Button from '$components/Button.svelte';
	import NumberInput from '$components/NumberInput.svelte';
	import ExtraFieldsSection from '$components/ExtraFieldsSection.svelte';
	import NewFilamentCards from '$components/NewFilamentCards.svelte';
	import DuplicateHint from './DuplicateHint.svelte';
	import { portal } from '$lib/actions/portal';
	import { spoolSource } from '$lib/api/spoolSource';
	import { fields } from '$lib/stores/fields.svelte';
	import { toasts } from '$lib/stores/toasts.svelte';
	import type { Vendor } from '$lib/types';
	import { entityId } from '$lib/api/entityId';
	import {
		emptyFilamentDraft,
		filamentDraftFrom,
		filamentDraftErrors,
		FILAMENT_ADVANCED_KEYS,
		FILAMENT_FIELD_ORDER,
		toNewFilamentDraft
	} from '$lib/filament/draft';
	import { numErr } from '$lib/utils/validate';
	import { parseDecimal } from '$lib/utils/numeric';
	import { ng } from '$lib/ng/i18n';
	import * as m from '$lib/paraglide/messages';

	interface Props {
		prefill?: URLSearchParams;
		cloneSource?: CatalogCloneSource;
		kind: 'vendor' | 'filament';
		label: string;
		onclose: () => void;
		onvendor: (id: string) => void;
		onfilament: (filament: Filament) => void;
	}
	let { prefill, cloneSource, kind, label, onclose, onvendor, onfilament }: Props = $props();

	let dialog: HTMLDivElement;
	let pending = $state(false);
	let attempted = $state(false);
	let touched = $state<Record<string, boolean>>({});
	let draft = $state(emptyFilamentDraft());
	let weights = $state({ weight: '1000', spoolWeight: '', price: '' });
	let vendorIsNew = $state(false);
	let showAdvanced = $state(false);
	let duplicate = $state<Vendor>();
	let error = $state('');
	let name = $derived(draft.vendorName.trim());

	// A field can arrive after the dialog opens. Keep explicit clears separate from untouched defaults.
	type Edits = Record<string, string | undefined>;
	let vendorEdits = $state<Edits>({});
	let filamentEdits = $state<Edits>({});
	function values(entity: 'vendor' | 'filament', edits: Edits): Extra {
		const result: Extra = {};
		for (const f of fields.get(entity)) {
			const value = Object.hasOwn(edits, f.key) ? edits[f.key] : f.default_value;
			if (value != null) result[f.key] = value;
		}
		return result;
	}
	let vendorExtra = $derived(values('vendor', vendorEdits));
	let extra = $derived(values('filament', filamentEdits));
	let ready = $state(false);
	let cloneSeeded = $state(false);

	onMount(() => {
		if (cloneSource?.kind === 'vendor') {
			const vendorClone = cloneSource.vendor;
			draft.vendorName = vendorClone.name ?? '';
			draft.comment = vendorClone.comment ?? '';
			weights.spoolWeight = vendorClone.empty_spool_weight?.toString() ?? '';
			vendorEdits = { ...vendorClone.extra };
		} else if (cloneSource?.kind === 'filament') {
			const { filament, vendorName, weight, price } = cloneSource;
			draft = {
				...filamentDraftFrom(filament, vendorName),
				colors: [...filament.colors],
				multiColorDirection: filament.multiColorDirection,
				lowStockThreshold: filament.lowStockThreshold?.toString() ?? '',
				articleNumber: filament.articleNumber ?? ''
			};
			weights = {
				weight: weight?.toString() ?? '',
				spoolWeight: filament.spoolWeight?.toString() ?? '',
				price: price?.toString() ?? ''
			};
			filamentEdits = { ...filament.extra };
			showAdvanced = true;
		} else if (kind === 'filament' && prefill?.size) {
			const initial = scannedFilament(prefill);
			Object.assign(draft, initial.fields);
			Object.assign(weights, initial.weights);
			showAdvanced = true;
		}
		cloneSeeded = true;
		void tick().then(() => dialog?.querySelector('input')?.focus());
		const required = kind === 'filament' ? (['vendor', 'filament'] as const) : (['vendor'] as const);
		void Promise.all(
			required.map((entity) => {
				if (!fields.isLoaded(entity)) return fields.load(entity);
			})
		).then(() => (ready = true));
	});

	let errors = $derived.by((): Record<string, string> => {
		if (kind === 'filament') return filamentDraftErrors(draft, weights);
		const result: Record<string, string> = {};
		if (!name) result.vendor = m['validation.required']();
		else if (name.length > 64) result.vendor = m['validation.maxChars']({ max: 64 });
		const tare = numErr(weights.spoolWeight, { min: 0 });
		if (tare) result.spoolWeight = tare;
		return result;
	});
	function err(key: string) {
		return attempted || touched[key] ? (errors[key] ?? '') : '';
	}
	const order = [...FILAMENT_FIELD_ORDER, 'netWeight', 'spoolWeight', 'price'];
	async function save() {
		if (!ready || pending) return;
		attempted = true;
		error = '';
		const problem = order.find((k) => errors[k]) ?? Object.keys(errors)[0];
		if (problem) {
			if ([...FILAMENT_ADVANCED_KEYS, 'spoolWeight', 'price'].includes(problem)) showAdvanced = true;
			await tick();
			dialog.querySelector<HTMLElement>(`[data-field="${problem}"] input`)?.focus();
			return;
		}
		pending = true;
		try {
			if (kind === 'vendor') {
				// The hint is debounced. A fast submit must still offer the existing record, without
				// silently dropping the entered tare and notes or applying them to the existing one.
				duplicate = (await spoolSource.listVendors()).find(
					(v) => v.name.toLowerCase() === name.toLowerCase()
				);
				if (duplicate) return;
				const vendor = await spoolSource.createVendor({
					name,
					comment: draft.comment.trim() || undefined,
					emptyWeight: parseDecimal(weights.spoolWeight) ?? undefined,
					extra: vendorExtra
				});
				onvendor(vendor.id);
			} else {
				const vendorId =
					cloneSource?.kind === 'filament' &&
					cloneSource.filament.vendorId &&
					name === cloneSource.vendorName.trim()
						? entityId(cloneSource.filament.vendorId)
						: undefined;
				const filament = await spoolSource.createFilament({
					...toNewFilamentDraft(draft, weights, extra),
					vendorId,
					vendorExtra: vendorId === undefined && vendorIsNew ? vendorExtra : undefined
				});
				onfilament(filament);
			}
			toasts.success(m['notifications.saveSuccessful']());
		} catch {
			error = kind === 'vendor' ? m['changeVendor.failed']() : ng.intake_listing_save_failed();
		} finally {
			pending = false;
		}
	}
	async function useFilament(id: string) {
		if (pending) return;
		pending = true;
		try {
			const f = await spoolSource.fetchFilament(id);
			if (f) onfilament(f);
			else error = m['changeFilament.failed']();
		} catch {
			error = m['changeFilament.failed']();
		} finally {
			pending = false;
		}
	}
	function wrapFocus(e: KeyboardEvent) {
		const controls = [
			...dialog.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, [tabindex]')
		].filter(
			(el) =>
				el.tabIndex >= 0 && !el.matches(':disabled') && !el.closest('[inert]') && el.getClientRects().length
		);
		const first = controls[0];
		const last = controls.at(-1);
		if (!dialog.contains(document.activeElement) || document.activeElement === (e.shiftKey ? first : last)) {
			e.preventDefault();
			(e.shiftKey ? last : first)?.focus();
		}
	}
	function close() {
		if (!pending) onclose();
	}
</script>

<svelte:window
	onkeydown={(e) => {
		if (e.defaultPrevented) return;
		if (e.key === 'Tab') wrapFocus(e);
		if (e.key === 'Escape') {
			e.preventDefault();
			close();
		}
	}}
/>

<div class="overlay" use:portal>
	<button type="button" class="backdrop" aria-hidden="true" tabindex="-1" onclick={close}></button>
	<div class="modal" role="dialog" aria-modal="true" aria-label={label} bind:this={dialog}>
		<h2>{label}</h2>
		<div class="body" inert={pending}>
			{#if kind === 'vendor'}
				<label data-field="vendor"
					>{m['vendor.fields.name']()}
					<input
						bind:value={draft.vendorName}
						required
						aria-invalid={!!err('vendor')}
						onblur={() => (touched.vendor = true)}
						oninput={() => (duplicate = undefined)}
					/>
					{#if err('vendor')}<span class="error">{err('vendor')}</span>{/if}
				</label>
				{#if duplicate}
					{@const match = duplicate}
					<div role="status">
						{ng.settings_ai_duplicate_exact({ name: match.name })}
						<Button variant="ghost" onclick={() => onvendor(match.id)}
							>{ng.settings_ai_duplicate_use({ name: match.name })}</Button
						>
					</div>
				{:else}
					<DuplicateHint {name} onuse={(v) => onvendor(String(v.id))} />
				{/if}
				<label data-field="spoolWeight"
					>{m['vendor.fields.emptySpoolWeight']()}
					<NumberInput bind:value={weights.spoolWeight} min={0} unit="g" invalid={!!err('spoolWeight')} />
					{#if err('spoolWeight')}<span class="error">{err('spoolWeight')}</span>{/if}
				</label>
				<label
					>{m['vendor.fields.comment']()}
					<textarea bind:value={draft.comment} maxlength="1024" rows="3"></textarea>
				</label>
				<ExtraFieldsSection entity="vendor" extra={vendorExtra} onchange={(k, v) => (vendorEdits[k] = v)} />
			{:else if cloneSource?.kind !== 'filament' || cloneSeeded}
				{#if prefill?.get('from_scan') === '1'}<p>{ng.intake_prefilled_banner()}</p>{/if}
				<NewFilamentCards
					bind:draft
					bind:weights
					showWeights
					bind:vendorIsNew
					bind:showAdvanced
					{err}
					touch={(key) => (touched[key] = true)}
					{extra}
					onextra={(k, v) => (filamentEdits[k] = v)}
					{vendorExtra}
					onVendorExtra={(k, v) => (vendorEdits[k] = v)}
					onuseexisting={(f) => useFilament(String(f.id))}
				/>
			{/if}
		</div>
		{#if error}<div class="error" role="alert">{error}</div>{/if}
		<div class="foot">
			<Button variant="outline" disabled={pending} onclick={close}>{m['buttons.cancel']()}</Button>
			<Button disabled={!ready || pending} onclick={save}>{m['buttons.save']()}</Button>
		</div>
	</div>
</div>

<style>
	.overlay {
		position: fixed;
		inset: 0;
		z-index: 70;
		display: grid;
		place-items: center;
		padding: 12px;
		background: rgb(0 0 0 / 60%);
	}
	.backdrop {
		position: absolute;
		inset: 0;
		background: transparent;
		border: none;
		cursor: default;
	}
	.modal {
		position: relative;
		width: min(100%, 560px);
		min-width: 0;
		max-height: calc(100dvh - 24px);
		display: flex;
		flex-direction: column;
		background: var(--bg);
		border: 1px solid var(--border-strong);
		border-radius: var(--radius-xl);
		padding: 16px;
		gap: 14px;
	}
	h2 {
		font-size: 16px;
		margin: 0;
	}
	.body {
		overflow: auto;
		min-height: 0;
	}
	label {
		display: grid;
		gap: 6px;
		font-size: 13px;
		margin-bottom: 12px;
	}
	input,
	textarea {
		border: 1px solid var(--border-input);
		border-radius: var(--radius-sm);
		padding: 8px;
		min-width: 0;
		background: var(--input-bg);
		color: var(--text);
		font: inherit;
	}
	textarea {
		resize: vertical;
	}
	.error {
		color: var(--danger);
		font-size: 13px;
	}
	.foot {
		display: flex;
		justify-content: flex-end;
		gap: 8px;
	}
</style>
