<script lang="ts">
	import { afterNavigate, beforeNavigate, replaceState } from '$app/navigation';
	import { page } from '$app/state';
	import { onDestroy } from 'svelte';
	import { referenceId } from '$lib/api/entityId';
	import { spoolSource } from '$lib/api/spoolSource';
	import { ui } from '$lib/stores/ui.svelte';
	import { currentUserIsAdmin } from '$lib/ng/me';
	import { ng } from '$lib/ng/i18n';
	import { fields } from '$lib/stores/fields.svelte';
	import { toasts } from '$lib/stores/toasts.svelte';
	import { lookupCatalogueEntry, type IntakePreset } from '$lib/ng/spoolIntake';

	// Only the latest navigation may open a dialog, even if a lookup was slow.
	let visit = 0;
	let cloneRequest: AbortController | undefined;
	function leave() {
		visit++;
		cloneRequest?.abort();
		cloneRequest = undefined;
	}
	function closeClone() {
		if (ui.addModalIntake?.spoolClone) ui.closeAddModal();
	}
	beforeNavigate(leave);
	onDestroy(() => {
		leave();
		closeClone();
	});
	afterNavigate(() => {
		const token = ++visit;
		closeClone();
		// History can restore the previous page snapshot before its shallow URL.
		// Consume only a bookmark that still appears in the address bar.
		const clean = new URL(window.location.href);
		if (clean.searchParams.get('create') !== 'spool') return;
		const query = new URLSearchParams(clean.search);
		for (const key of ['create', 'clone', 'filament_id', 'lot_nr', 'article_number', 'spool_type'])
			clean.searchParams.delete(key);
		// Already based at the deployed path. Refresh or Back must not reopen a cancelled form.
		// eslint-disable-next-line svelte/no-navigation-without-resolve
		replaceState(clean, page.state);
		void open(query, token);
	});

	async function open(query: URLSearchParams, token: number) {
		if (!(await currentUserIsAdmin()) || token !== visit) return;
		const clone = query.get('clone');
		if (clone !== null) {
			await openClone(clone, token);
			return;
		}
		const id = query.get('filament_id');
		const type = query.get('spool_type');
		const preset: IntakePreset = {
			lot: query.get('lot_nr') || undefined,
			packaging: {
				articleNumber: query.get('article_number') || undefined,
				spoolType: type === 'plastic' || type === 'metal' || type === 'cardboard' ? type : undefined
			}
		};
		let local: string | undefined;
		if (id && /^\d+$/.test(id)) {
			// A local filament with no stock is absent from the library cache on first load.
			try {
				const key = String(referenceId(id));
				if (await spoolSource.fetchFilament(key)) local = key;
			} catch {
				// Invalid or unavailable target. Leave the picker on the search step.
			}
		} else if (id) {
			// Import a catalog entry only when the user confirms the spool.
			preset.external = (await lookupCatalogueEntry(id)) ?? undefined;
		}
		if (token === visit && !ui.addModalOpen) ui.openAddModal(local, preset);
	}

	async function openClone(rawId: string, token: number) {
		const controller = new AbortController();
		cloneRequest = controller;
		try {
			const id = referenceId(rawId);
			if (!id) throw new RangeError('Clone source ID must be positive');
			const [spool] = await Promise.all([
				spoolSource.fetchSpool(id, controller.signal),
				fields.isLoaded('spool') ? Promise.resolve() : fields.load('spool')
			]);
			if (!spool?.filamentId || !fields.isLoaded('spool')) throw new Error('Spool copy unavailable');
			if (token === visit && !ui.addModalOpen) ui.openAddModal(spool.filamentId, { spoolClone: spool });
		} catch {
			if (token === visit) toasts.error(ng.spool_form_clone_load_failed());
		} finally {
			if (cloneRequest === controller) cloneRequest = undefined;
		}
	}
</script>
