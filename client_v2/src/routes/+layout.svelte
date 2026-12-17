<script lang="ts">
	import '../app.css';
	import TopBar from '$components/TopBar.svelte';
	// Spoolman NG fork addition: upstream's footer is gone; its version and links moved to the
	// Help page and the phone layout's More sheet (AboutLinks). BottomNav is the phone layout's
	// navigation, in the footer's place at the bottom of the shell.
	import BottomNav from '$lib/ng/components/BottomNav.svelte';
	import LazyAddSpoolModal from '$lib/ng/components/LazyAddSpoolModal.svelte';
	import LazyScannerModal from '$lib/ng/components/LazyScannerModal.svelte';
	import AiChatLauncher from '$lib/ng/components/AiChatLauncher.svelte';
	import LazyPhotoIntakeModal from '$lib/ng/components/LazyPhotoIntakeModal.svelte';
	import UpdateNotice from '$lib/ng/components/UpdateNotice.svelte';
	import ErrorFallback from '$lib/ng/components/ErrorFallback.svelte';
	import LoginModal from '$lib/ng/components/LoginModal.svelte';
	import { authState } from '$lib/ng/authState.svelte';
	import { effectiveUnitScaling, setUnitScaling } from '$lib/ng/unitScaling.svelte';
	import Toaster from '$components/Toaster.svelte';
	import { ui } from '$lib/stores/ui.svelte';
	import { settings } from '$lib/stores/settings.svelte';
	import { serverInfo } from '$lib/stores/serverInfo.svelte';
	import { theme } from '$lib/stores/theme.svelte';
	import { startLiveSync } from '$lib/api/liveSync';
	import { parseSetting } from '$lib/api/settings';
	import { scanRelay, type TagScan } from '$lib/api/scanRelay';
	import { findTagHolder } from '$lib/api/tags';
	import { nfcSupported, watchTagUids } from '$lib/utils/nfc';
	import { scanner, isBrowsableRoute } from '$lib/stores/scanner.svelte';
	import { toasts } from '$lib/stores/toasts.svelte';
	import { inventory } from '$lib/stores/inventory.svelte';
	import { getLocale, getTextDirection } from '$lib/paraglide/runtime';
	import { openSearchResult } from '$lib/library/params';
	import { filamentLabel } from '$lib/utils/library';
	import { page } from '$app/state';
	import * as m from '$lib/paraglide/messages';
	import { onMount, type Snippet } from 'svelte';

	let { children }: { children: Snippet } = $props();
	let assistantEnabled = $state(false);

	// Start with the system fonts from app.css so a slow or blocked Google Fonts
	// stylesheet cannot hold up SvelteKit startup or the first inventory requests.
	onMount(() => {
		const fonts = document.createElement('link');
		fonts.rel = 'stylesheet';
		fonts.href =
			'https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600;700&family=IBM+Plex+Mono:wght@400;500;600&display=swap';
		document.head.append(fonts);
		return () => fonts.remove();
	});

	// Keep <html data-theme> in sync with the preference (and OS changes when set
	// to "system"). The initial paint is already themed by the inline script in
	// app.html; this takes over once the app hydrates.
	$effect(() => {
		theme.apply();
	});

	// Reflect the resolved locale onto <html lang>/<dir>. app.html ships a static
	// "en"/"ltr" default (SSR is off, so the paraglide placeholders would never be
	// substituted); this applies the real locale once the app hydrates. Changing
	// the language reloads the page, so reading getLocale() once at mount is enough.
	$effect(() => {
		document.documentElement.lang = getLocale();
		document.documentElement.dir = getTextDirection();
	});

	// Load server settings and start central live-sync (keeps the reactive cache,
	// and thus every view that reads it, up to date with WebSocket events).
	$effect(() => {
		let active = true;
		void settings.load().then((snapshot) => {
			if (!active || !snapshot) return;
			assistantEnabled = parseSetting(snapshot.ai_feature_chat, false);
			setUnitScaling(effectiveUnitScaling(snapshot.unit_scaling));
		});
		serverInfo.load();
		// Asks the open /auth/status route what this server wants, so the prompt
		// below knows which form to show before anything has been refused.
		authState.load();
		const stopLiveSync = startLiveSync();
		return () => {
			active = false;
			stopLiveSync();
		};
	});

	// The one place a scanned tag is allowed to move this browser.
	//
	// Exactly one subscription, and it lives here rather than in whichever
	// component happens to care, because two mounted components reacting to the
	// same scan is how one tap becomes two navigations. Dialogs that need scans
	// (AddTagModal) subscribe for their own purposes but never navigate.
	//
	// It exists only while auto-navigate is on, which also means a browser that
	// isn't using NFC holds no relay socket at all. Re-runs when the paired reader
	// changes, moving the subscription to the new pool.
	$effect(() => {
		if (!scanner.autoNavigate) return;
		return scanRelay.subscribe(scanner.pool, (scan) => {
			scanner.receive(scan);
			onScan(scan);
		});
	});

	// The same, for a tag tapped against this device's own NFC (Chrome on Android
	// over HTTPS). Pairing is about which remote reader to follow, so it has no say
	// here: the phone in your hand is always this browser's reader.
	//
	// Without a user gesture scan() only starts if NFC permission is already
	// granted, which is the usual case on reload. Otherwise it starts the moment
	// permission is granted, e.g. by reading a tag in the link-tag dialog.
	$effect(() => {
		if (!scanner.autoNavigate || scanner.browserNfcActive || !nfcSupported()) return;
		const ac = new AbortController();
		const start = () =>
			watchTagUids(
				ac.signal,
				async (uid) => {
					// A tag dialog is open and reading this very tap for itself.
					if (!uid || scanner.suppressed || scanner.browserNfcActive || scanner.isBrowserNfcEcho(uid)) return;
					const holder = await findTagHolder(uid, ac.signal).catch(() => undefined);
					if (ac.signal.aborted || scanner.browserNfcActive) return;
					onScan({
						uid,
						readerId: 'this-device',
						spool: holder?.kind === 'spool' ? holder.spool : undefined,
						filament: holder?.kind === 'filament' ? holder.filament : undefined
					});
				},
				() => {} // no permission yet, or NFC switched off: the relay still works
			);
		start();
		navigator.permissions
			?.query({ name: 'nfc' as PermissionName })
			.then((status) => {
				status.addEventListener(
					'change',
					() => {
						if (status.state === 'granted') start();
					},
					{ signal: ac.signal }
				);
			})
			.catch(() => {});
		return () => ac.abort();
	});

	function onScan(scan: TagScan) {
		// Read inside the handler, never in the effect body: depending on the route
		// here would tear the socket down and rebuild it on every navigation.
		// A page you are configuring reacts to nothing — not even the toast, which
		// during pairing would explain how to link the tag you just tapped to pair.
		if (!isBrowsableRoute(page.route.id)) return;
		// A tag identifies a spool or a filament, and either opens in the inspector.
		const hit = scan.spool
			? { kind: 'spool' as const, id: String(scan.spool.id) }
			: scan.filament
				? { kind: 'filament' as const, id: scan.filament.id }
				: null;
		if (!hit) {
			// An unknown tag has nowhere to navigate to, and silently ignoring it
			// would look like the tap failed. Say what was read and where to link
			// it — repeats coalesce, and the relay already debounces a reader that
			// re-reads a tag left sitting on it. Not an error: tapping a tag no
			// spool claims yet is how enrolling one starts.
			toasts.info(m['tags.scan.unknown']({ uid: scan.uid }));
			return;
		}
		if (!scanner.mayNavigate(document.activeElement, ui.addModalOpen || ui.scannerOpen)) return;
		// The same navigation a picked search result gets, and for the same reason:
		// on the Library it merges the selection into the view you are already in,
		// so a tap reveals the spool without throwing away the grouping, sort and
		// filters you had set up; from anywhere else it opens the Library on just
		// that spool. The inspector resolves a selection by id on its own, so the
		// spool still opens when the active filters exclude it from the list behind
		// it -- a scan answers "where is this spool", never "is it in this view".
		openSearchResult(hit.kind, hit.id);
		// Say what the tap did. The reader is often in another room from the screen,
		// and a page that changes by itself with no word why reads as a glitch. The
		// relay already cached the spool's filament and vendor, so naming is local.
		const filament = scan.filament ?? inventory.filamentById(scan.spool?.filamentId ?? '');
		const name = filament ? filamentLabel(filament, inventory.vendorById(filament.vendorId)) : '';
		toasts.info(
			scan.spool
				? m['tags.scan.openedSpool']({ id: scan.spool.id, name })
				: m['tags.scan.openedFilament']({ name })
		);
	}
</script>

<div class="app">
	<TopBar onadd={() => ui.openAddModal()} onscan={() => ui.openScanner()} />

	<main>
		<!-- Spoolman NG fork addition: the render-time error boundary (#417). SvelteKit sends a
		     failed `load`, an explicit error() and an unknown URL to +error.svelte, but NOT an
		     exception thrown while a page component renders -- which is exactly where a corrupt
		     persisted value blows up -- and this layout is the only place that wraps every page.
		     The fallback is the same component +error.svelte renders. -->
		<svelte:boundary onerror={(error) => console.error('Uncaught render error:', error)}>
			{@render children()}
			{#snippet failed(error, reset)}
				<ErrorFallback message={error instanceof Error ? error.message : String(error)} retry={reset} />
			{/snippet}
		</svelte:boundary>
	</main>
	<BottomNav />
</div>

<LazyAddSpoolModal />

<LazyScannerModal />

<!-- Spoolman NG fork addition: the assistant. Renders nothing at all -- not even its button --
     unless an operator has switched the feature on; see AiChatLauncher. -->
<AiChatLauncher enabled={assistantEnabled} />

<!-- Spoolman NG fork addition: Scan-to-Spool photo intake (#418). Renders nothing until the scanner's
     Photo button opens it. -->
<LazyPhotoIntakeModal />

<!-- Spoolman NG fork addition: the once-per-release update notice (#293). Renders nothing until
     /info has answered, and nothing at all unless that answer names a newer version the user has
     not already dismissed. -->
<UpdateNotice />

<!-- Raised when a request comes back asking for credentials we do not have (#406).
     Conditionally mounted, like the fork's other dialogs, so each prompt starts
     with empty fields rather than whatever the last attempt left behind. -->
{#if authState.prompting}
	<LoginModal onclose={() => (authState.prompting = false)} />
{/if}

<Toaster />

<style>
	.app {
		display: flex;
		flex-direction: column;
		height: 100vh;
		height: 100dvh;
		background: var(--bg);
		color: var(--text);
	}

	main {
		display: flex;
		flex: 1;
		min-height: 0;
	}
</style>
