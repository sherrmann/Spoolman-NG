<script lang="ts">
	import { afterNavigate, replaceState } from '$app/navigation';
	import { page } from '$app/state';
	import { onDestroy } from 'svelte';
	import { referenceId } from '$lib/api/entityId';
	import { spoolSource } from '$lib/api/spoolSource';
	import { ui } from '$lib/stores/ui.svelte';
	import { currentUserIsAdmin } from '$lib/ng/me';
	import { lookupCatalogueEntry, type IntakePreset } from '$lib/ng/spoolIntake';

	// Only the latest navigation may open a dialog, even if a lookup was slow.
	let visit = 0;
	onDestroy(() => {
		visit++;
	});
	afterNavigate(() => {
		const token = ++visit;
		if (page.url.searchParams.get('create') !== 'spool') return;
		const query = page.url.searchParams;
		const clean = new URL(page.url);
		for (const key of ['create', 'filament_id', 'lot_nr', 'article_number', 'spool_type'])
			clean.searchParams.delete(key);
		// Already based at the deployed path. Refresh or Back must not reopen a cancelled form.
		// eslint-disable-next-line svelte/no-navigation-without-resolve
		replaceState(clean, page.state);
		void open(query, token);
	});

	async function open(query: URLSearchParams, token: number) {
		if (!(await currentUserIsAdmin()) || token !== visit) return;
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
</script>
