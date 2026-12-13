<script lang="ts">
	import type { EntityId } from '$lib/api/entityId';
	/**
	 * Everything the scanner does that upstream's has no notion of (#84 / #97b / #132).
	 *
	 * Rendered inside upstream's QrScannerModal, which keeps owning the camera and the
	 * navigate-to-entity case. This component owns the mode toggle, the two-scan move flow and
	 * the retail-barcode lookup, and the server NFC mode. The vendored file offers each decode
	 * here first. `handleDecode` returns TRUE when it consumed the scan and FALSE to fall through --
	 * which is how navigation stays upstream's: an 'open'-mode scan of a Spoolman code is
	 * declined here and handled by the code that was already there, including whatever upstream
	 * changes about it later.
	 */
	import * as m from '$lib/paraglide/messages';
	import { ng } from '$lib/ng/i18n';
	import { toasts } from '$lib/stores/toasts.svelte';
	import { ui } from '$lib/stores/ui.svelte';
	import { spoolSource } from '$lib/api/spoolSource';
	import { HttpError } from '$lib/api/http';
	import ScanPrompt from './ScanPrompt.svelte';
	import NfcScan from './NfcScan.svelte';
	import { ndefScanSupported } from '$lib/utils/nfc';
	import Camera from '@lucide/svelte/icons/camera';
	import ArrowLeftRight from '@lucide/svelte/icons/arrow-left-right';
	import ImageIcon from '@lucide/svelte/icons/image';
	import Nfc from '@lucide/svelte/icons/nfc';
	import { handleScan } from '../scanActions';
	import { scanToSpoolEnabled } from '../aiApi';
	import { whoAmI } from '../me';
	import { nfcStatus } from '../nfcApi';
	import { photoIntake } from '../photoIntake.svelte';
	import { getLocation } from '../api';
	import type { ScanAction } from '../scanMove';

	interface Props {
		/** Called when a scan finishes the job and the scanner should get out of the way. */
		onclose: () => void;
		/** Pauses the camera while an NFC reader is selected. */
		nfcMode: 'browser' | 'server' | null;
	}
	let { onclose, nfcMode = $bindable(null) }: Props = $props();

	let action = $state<ScanAction>('open');
	let heldSpoolId = $state<EntityId | null>(null);
	/**
	 * Set while an async branch is in flight, so a burst of camera frames cannot start the same
	 * lookup or move twice. The scanner fires up to five decodes a second and a held label keeps
	 * decoding, so this is the ordinary case rather than a race worth ignoring.
	 */
	let busy = $state(false);

	let move = $state<{ spoolId: EntityId; locationName: string } | null>(null);
	let unknownCode = $state<string | null>(null);

	// Photo intake (#418): offered only when an operator has switched the feature on, and not to
	// a read-only account, whose request the server refuses (it ends in creating a spool anyway).
	let photoEnabled = $state(false);
	let serverNfcEnabled = $state(false);
	let canWrite = $state(false);
	const browserNfcEnabled = ndefScanSupported();
	$effect(() => {
		const controller = new AbortController();
		const currentUser = whoAmI();
		Promise.all([scanToSpoolEnabled(controller.signal), currentUser]).then(([on, me]) => {
			if (!controller.signal.aborted) photoEnabled = on && me !== null && me.role !== 'readonly';
		});
		void currentUser.then(async (me) => {
			// The read endpoint can bind a matched tag, so it requires write access.
			if (controller.signal.aborted || me?.role !== 'admin') return;
			canWrite = true;
			const status = await nfcStatus(controller.signal);
			if (!controller.signal.aborted) serverNfcEnabled = status.enabled && status.status === 'connected';
		});
		return () => controller.abort();
	});

	/** Leave the scanner -- closing it is what stops the camera -- and open the photo dialog. */
	function openPhoto() {
		onclose();
		photoIntake.show();
	}

	function setAction(next: ScanAction) {
		nfcMode = null;
		action = next;
		// Switching modes abandons a half-finished move: the held spool only means anything
		// inside the flow that captured it.
		heldSpoolId = null;
	}

	function openNfc(mode: 'browser' | 'server') {
		if (busy || move !== null || unknownCode !== null) return;
		heldSpoolId = null;
		nfcMode = mode;
	}

	export async function handleDecode(raw: string): Promise<boolean> {
		// A dialog is up, or a request is running. Frames keep arriving either way; acting on
		// them would stack a second dialog behind the first.
		if (nfcMode || busy || move !== null || unknownCode !== null) return true;

		busy = true;
		try {
			const effect = await handleScan(raw, action, heldSpoolId, ng.scan_clear_recognized());
			switch (effect.kind) {
				case 'acknowledge':
					toasts.info(effect.message);
					onclose();
					return true;

				case 'outcome':
					switch (effect.outcome.kind) {
						case 'navigate':
							// Upstream's own onDecode does this, and does it better: it knows the
							// routes. Decline the scan rather than restating them here.
							return false;
						case 'capture_spool':
							heldSpoolId = effect.outcome.spoolId;
							return true;
						case 'propose_move': {
							// The confirmation names the location, not its id, so the user can tell
							// they scanned the right shelf. That costs a fetch, which is also what
							// catches a label for a location that has since been deleted.
							const { spoolId, locationId } = effect.outcome;
							try {
								const loc = await getLocation(locationId);
								move = { spoolId, locationName: loc.name };
							} catch {
								toasts.error(ng.scan_move_load_error());
							}
							return true;
						}
						// need_spool / need_location / ignore: deliberately silent. These fire per
						// decoded frame, so a toast would repeat several times a second; the prompt
						// under the mode bar is what tells the user what is expected.
						default:
							return true;
					}

				case 'add_spool':
					// Fetched first, and this is not belt-and-braces: openAddModal seeds itself from
					// the inventory STORE, which is filled from the spool list -- so a filament you
					// own no spools of yet is absent from it, and the modal would open on its search
					// step as though the barcode had matched nothing. That is the likeliest case
					// here, since scanning a manufacturer's barcode is what you do with a spool you
					// have just brought home. fetchFilament upserts into the same store.
					if (effect.filamentId) await spoolSource.fetchFilament(effect.filamentId).catch(() => undefined);
					onclose();
					ui.openAddModal(effect.filamentId, {
						packaging: { articleNumber: effect.articleNumber, spoolType: effect.spoolType }
					});
					return true;

				case 'unknown_barcode':
					unknownCode = effect.code;
					return true;

				case 'lookup_failed':
					toasts.error(ng.scan_barcode_lookup_error());
					return true;

				default:
					return true;
			}
		} finally {
			busy = false;
		}
	}

	async function confirmMove() {
		if (move === null) return;
		const { spoolId, locationName } = move;
		busy = true;
		try {
			// `location` on a spool is a plain string, which is what makes this a one-field PATCH
			// rather than a relation change -- see $lib/ng/api's note on the two /location paths.
			await spoolSource.saveSpool(spoolId, { location: locationName });
			toasts.success(ng.scan_move_moved({ spool: spoolId, location: locationName }));
			move = null;
			heldSpoolId = null;
			onclose();
		} catch (e) {
			// Not scan_move_load_error: the location loaded fine, the WRITE failed. Same status-code
			// report the fork's other dialogs give, since there is no reading of a failed PATCH more
			// specific than what the server said.
			toasts.error(m['notifications.error']({ statusCode: e instanceof HttpError ? e.status : '?' }));
			move = null;
		} finally {
			busy = false;
		}
	}

	function createFilamentFor(code: string) {
		unknownCode = null;
		onclose();
		ui.openNewFilamentModal(code);
	}
</script>

<div class="modes" role="group" aria-label={ng.scan_title()}>
	<button
		class:active={nfcMode === null && action === 'open'}
		aria-pressed={nfcMode === null && action === 'open'}
		onclick={() => setAction('open')}
	>
		<Camera size={14} />{ng.scan_action_open()}
	</button>
	<button
		class:active={nfcMode === null && action === 'move'}
		aria-pressed={nfcMode === null && action === 'move'}
		onclick={() => setAction('move')}
	>
		<ArrowLeftRight size={14} />{ng.scan_action_move()}
	</button>
	{#if browserNfcEnabled}
		<button
			class:active={nfcMode === 'browser'}
			aria-pressed={nfcMode === 'browser'}
			disabled={busy || move !== null || unknownCode !== null}
			onclick={() => openNfc('browser')}
		>
			<Nfc size={14} />{ng.nfc_browser_scan_mode()}
		</button>
	{/if}
	{#if serverNfcEnabled}
		<button
			class:active={nfcMode === 'server'}
			aria-pressed={nfcMode === 'server'}
			disabled={busy || move !== null || unknownCode !== null}
			onclick={() => openNfc('server')}
		>
			<Nfc size={14} />{ng.nfc_server_scan_mode()}
		</button>
	{/if}
	{#if photoEnabled}
		<button onclick={openPhoto}><ImageIcon size={14} />{ng.scan_photo()}</button>
	{/if}
</div>

{#if nfcMode}
	{#key nfcMode}
		<NfcScan mode={nfcMode} canCreate={canWrite} {onclose} />
	{/key}
{:else if action === 'move'}
	<p class="prompt">
		{#if heldSpoolId === null}
			{ng.scan_move_scan_spool()}
		{:else}
			{ng.scan_move_scan_location({ id: heldSpoolId })}
			<button class="link" onclick={() => (heldSpoolId = null)}>{m['buttons.cancel']()}</button>
		{/if}
	</p>
{/if}

<!--
	Mounted only while there is something to ask, rather than passed an `open` flag: each of
	these carries state that has to start fresh, and only one can ever be up at a time --
	handleDecode declines every frame while either is set.
-->
{#if move !== null}
	<ScanPrompt
		title={ng.scan_move_confirm_title()}
		lines={[ng.scan_move_confirm_content({ spool: move.spoolId, location: move.locationName })]}
		confirmLabel={ng.scan_action_move()}
		onconfirm={confirmMove}
		onclose={() => (move = null)}
		{busy}
	/>
{/if}

{#if unknownCode !== null}
	{@const code = unknownCode}
	<ScanPrompt
		title={ng.scan_barcode_unknown_title()}
		lines={[ng.scan_barcode_unknown_content({ code })]}
		confirmLabel={ng.scan_barcode_create_filament()}
		onconfirm={() => createFilamentFor(code)}
		onclose={() => (unknownCode = null)}
	/>
{/if}

<style>
	.modes {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
		padding: 12px 20px 0;
	}
	.modes button {
		flex: 1 1 auto;
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 6px;
		padding: 6px 10px;
		font-size: 12.5px;
		color: var(--text-muted);
		background: var(--surface-2);
		border: 1px solid var(--border);
		border-radius: var(--radius);
		cursor: pointer;
	}
	.modes button:hover {
		color: var(--text);
	}
	.modes button:disabled {
		opacity: 0.55;
		cursor: default;
	}
	.modes button.active {
		color: var(--text);
		background: var(--surface-raised);
		border-color: var(--border-strong);
	}
	.prompt {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 8px 20px 0;
		margin: 0;
		font-size: 12.5px;
		color: var(--text-muted);
	}
	.link {
		padding: 0;
		font: inherit;
		color: var(--accent);
		background: none;
		border: none;
		text-decoration: underline;
		cursor: pointer;
	}
</style>
