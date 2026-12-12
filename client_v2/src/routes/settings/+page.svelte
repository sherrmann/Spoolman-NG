<script lang="ts">
	import Toggle from '$components/Toggle.svelte';
	import Card from '$components/Card.svelte';
	import SettingRow from '$components/settings/SettingRow.svelte';
	import ExtraFieldsManager from '$components/settings/ExtraFieldsManager.svelte';
	import ScannerSettings from '$components/settings/ScannerSettings.svelte';
	import NgSettings from '$lib/ng/components/NgSettings.svelte';
	import PurchaseSettingsRows from '$lib/ng/components/PurchaseSettingsRows.svelte';
	import UnitScalingRow from '$lib/ng/components/UnitScalingRow.svelte';
	import ArrowRight from '@lucide/svelte/icons/arrow-right';
	import { settings } from '$lib/stores/settings.svelte';
	import { theme, type ThemePref } from '$lib/stores/theme.svelte';
	import { serverInfo } from '$lib/stores/serverInfo.svelte';
	import { locales, getLocale, setLocale, isLocale } from '$lib/paraglide/runtime.js';
	import * as m from '$lib/paraglide/messages';
	import { ng } from '$lib/ng/i18n';
	import { shouldShowUiSwitcher, switchUiClient, type UiClientTarget } from '$lib/uiClient';
	import { languages } from '$lib/i18n/languages';
	import { trackSave } from '$lib/utils/autosave';
	import { numericInput, parseDecimal } from '$lib/utils/numeric';
	import { page } from '$app/state';
	import { entityFromUrl, gotoEntity, EXTRA_FIELDS_ANCHOR } from '$lib/settings/params';

	// Which entity's extra fields to show comes from the URL (`?fields=…`), so the
	// inspectors can link straight at the tab they're about; a URL that says nothing
	// falls back to spools.
	let fieldsEntity = $derived(entityFromUrl(page.url.searchParams) ?? 'spool');

	// Setting a reader up is a hardware topic — which board, which firmware, how it
	// reaches an instance behind a reverse proxy — so it lives in the wiki, where it
	// can be corrected and extended without a release.
	const SCANNER_WIKI_URL = 'https://github.com/Donkie/Spoolman/wiki/Tag-scanners';

	const themeOptions: { value: ThemePref; label: () => string }[] = [
		{ value: 'system', label: m['settings.appearance.theme.system'] },
		{ value: 'light', label: m['settings.appearance.theme.light'] },
		{ value: 'dark', label: m['settings.appearance.theme.dark'] }
	];

	// Spoolman NG fork addition: the per-browser switch between this client and the legacy
	// React one (see $lib/uiClient). Hidden until GET /info says switching is on AND both
	// bundles are actually built -- a source install may have built only one, and the fields
	// are absent entirely against a backend that predates the switcher, which
	// $lib/stores/serverInfo defaults to the same "unavailable" state as switching being off.
	let showUiSwitcher = $derived(
		shouldShowUiSwitcher(serverInfo.clientSwitchEnabled, serverInfo.clientsAvailable)
	);
	// Which bundle answered *this* request. Falls back to 'svelte' rather than leaving both
	// options unselected -- this page only runs inside the Svelte client, so that is the
	// correct guess for the one case the fallback matters: switching just turned on but
	// client_active hasn't made it into this particular /info response yet.
	let activeUiClient = $derived<UiClientTarget>(serverInfo.clientActive === 'react' ? 'react' : 'svelte');
	const uiClientOptions: { value: UiClientTarget; label: () => string }[] = [
		{ value: 'react', label: ng.ui_version_classic },
		{ value: 'svelte', label: ng.ui_version_new }
	];
	function selectUiClient(target: UiClientTarget) {
		// Reloading onto the client that's already active would just be a wasted round trip.
		if (target !== activeUiClient) switchUiClient(target);
	}

	function saveCurrency(v: string) {
		const code = v.trim().toUpperCase();
		if (/^[A-Z]{3}$/.test(code)) trackSave(settings.setCurrency(code));
	}
	function saveBaseUrl(v: string) {
		trackSave(settings.setBaseUrl(v.trim()));
	}

	// The threshold box takes either decimal separator (see $lib/utils/numeric.ts).
	// What was typed stays on screen for as long as the stored number is still the
	// one it produced, so storing the canonical 1.5 doesn't rewrite a typed "1,5"
	// mid-keystroke — and an emptied box doesn't immediately refill itself with the
	// 0 it stores, which would leave the next digits typed after a stray zero.
	let thresholdDraft = $state<string | null>(null);
	let thresholdStored = $state(0);
	let thresholdText = $derived(
		thresholdDraft !== null && thresholdStored === settings.lowThreshold
			? thresholdDraft
			: String(settings.lowThreshold)
	);
	function saveThreshold(v: string) {
		thresholdDraft = v;
		thresholdStored = parseDecimal(v) ?? 0;
		settings.setLowThreshold(thresholdStored);
	}

	let localeData = locales.map((code) => {
		return {
			code,
			langData: languages[code]
		};
	});

	// Account and permission checks can mount whole sections after navigation.
	// Build the shortcut from rendered headings so hidden panels stay hidden.
	let shortcuts = $state.raw<{ target: HTMLElement; label: string }[]>([]);
	function indexSections(container: HTMLElement) {
		let pending = location.hash.slice(1);
		function update() {
			const items = Array.from(container.querySelectorAll<HTMLElement>('.sec-label'), (target) => ({
				target,
				label: target.textContent?.trim() ?? ''
			})).filter((item) => item.label);
			if (
				items.length !== shortcuts.length ||
				items.some(({ target, label }, i) => shortcuts[i].target !== target || shortcuts[i].label !== label)
			) {
				shortcuts = items;
			}
			if (pending) {
				const panel = document.getElementById(pending);
				if (panel && container.contains(panel)) {
					pending = '';
					panel.scrollIntoView({ block: 'start' });
				}
			}
		}
		const observer = new MutationObserver(update);
		observer.observe(container, { childList: true, subtree: true, characterData: true });
		update();
		return { destroy: () => observer.disconnect() };
	}

	function jumpToPanel(select: HTMLSelectElement) {
		const item = shortcuts[select.selectedIndex - 1];
		if (!item) return;
		select.selectedIndex = 0;
		item.target.tabIndex = -1;
		item.target.focus({ preventScroll: true });
		item.target.scrollIntoView({ block: 'start' });
	}
</script>

<svelte:head>
	<title>{m['documentTitle.settings.list']()}</title>
</svelte:head>

<div class="page scroll-y">
	<div class="wrap" use:indexSections>
		<div class="title">{m['settings.header']()}</div>
		{#if shortcuts.length}
			<select
				class="section-jump"
				aria-label={m['settings.header']()}
				onchange={(event) => jumpToPanel(event.currentTarget)}
			>
				<option disabled selected>{m['settings.header']()}&hellip;</option>
				{#each shortcuts as item (item.target)}
					<option>{item.label}</option>
				{/each}
			</select>
		{/if}

		<div class="sec-label">{m['settings.appearance.tab']()}</div>
		<Card divided>
			<SettingRow title={m['settings.appearance.theme.label']()} desc={m['settings.appearance.theme.desc']()}>
				<div class="seg" role="group" aria-label={m['settings.appearance.theme.label']()}>
					{#each themeOptions as opt (opt.value)}
						<button
							type="button"
							class="seg-btn"
							class:active={theme.pref === opt.value}
							aria-pressed={theme.pref === opt.value}
							onclick={() => theme.setPref(opt.value)}
						>
							{opt.label()}
						</button>
					{/each}
				</div>
			</SettingRow>
			<SettingRow title={m['settings.language.label']()} desc={m['settings.language.desc']()}>
				<select
					class="lang"
					aria-label={m['settings.language.label']()}
					value={getLocale()}
					onchange={(e) => {
						if (isLocale(e.currentTarget.value)) setLocale(e.currentTarget.value);
					}}
				>
					{#each localeData as locale (locale.code)}
						<option value={locale.code}>{locale.langData.name}</option>
					{/each}
				</select>
			</SettingRow>
			{#if showUiSwitcher}
				<SettingRow title={ng.ui_version_label()} desc={ng.ui_version_tooltip()}>
					<div class="seg" role="group" aria-label={ng.ui_version_label()}>
						{#each uiClientOptions as opt (opt.value)}
							<button
								type="button"
								class="seg-btn"
								class:active={activeUiClient === opt.value}
								aria-pressed={activeUiClient === opt.value}
								onclick={() => selectUiClient(opt.value)}
							>
								{opt.label()}
							</button>
						{/each}
					</div>
				</SettingRow>
			{/if}
		</Card>

		<div class="sec-label">{m['settings.general.tab']()}</div>
		<Card divided>
			<SettingRow title={m['settings.general.currency.label']()} desc={m['settings.general.currency.desc']()}>
				<input
					class="code mono"
					aria-label={m['settings.general.currency.label']()}
					value={settings.currency}
					maxlength="3"
					onchange={(e) => saveCurrency(e.currentTarget.value)}
				/>
			</SettingRow>
			<SettingRow
				title={m['settings.general.roundPrices.label']()}
				desc={m['settings.general.roundPrices.tooltip']()}
			>
				<Toggle
					checked={settings.roundPrices}
					onchange={(v) => trackSave(settings.setRoundPrices(v))}
					ariaLabel={m['settings.general.roundPrices.label']()}
				/>
			</SettingRow>
			<SettingRow
				title={m['settings.general.baseUrl.label']()}
				desc={m['settings.general.baseUrl.tooltip']()}
			>
				<input
					class="url"
					aria-label={m['settings.general.baseUrl.label']()}
					value={settings.baseUrl}
					placeholder="https://spoolman.example.com"
					onchange={(e) => saveBaseUrl(e.currentTarget.value)}
				/>
			</SettingRow>
			<!-- Spoolman NG fork addition (#413): shown to administrators only. -->
			<UnitScalingRow />
			<PurchaseSettingsRows />
		</Card>

		<div class="sec-label">{m['settings.library.tab']()}</div>
		<Card divided>
			<SettingRow
				title={m['settings.library.lowThreshold.label']()}
				desc={m['settings.library.lowThreshold.desc']()}
			>
				<input
					class="num mono"
					type="text"
					inputmode="decimal"
					use:numericInput={{ negative: false }}
					aria-label={m['settings.library.lowThreshold.label']()}
					value={thresholdText}
					oninput={(e) => saveThreshold(e.currentTarget.value)}
				/>
				<span class="unit">g</span>
			</SettingRow>
		</Card>

		<div class="sec-label">{m['settings.scanner.tab']()}</div>
		<div class="subtitle sub2">
			<!-- How a reader reaches Spoolman is a topic, not a caption: it needs
			     wiring diagrams and firmware, which belong in the wiki rather than in
			     a paragraph nobody reads twice. -->
			<a class="doclink" href={SCANNER_WIKI_URL} target="_blank" rel="noopener noreferrer">
				{m['settings.scanner.docs']()}
				<ArrowRight size={13} />
			</a>
		</div>
		<ScannerSettings />

		<div class="sec-label" id={EXTRA_FIELDS_ANCHOR}>{m['settings.extraFields.tab']()}</div>
		<div class="subtitle sub2">
			<p>{m['settings.extraFields.description.intro']()}</p>
			<p>{m['settings.extraFields.description.constraints']()}</p>
			<p>{m['settings.extraFields.description.keyUsage']()}</p>
			<p>{m['settings.extraFields.description.tableViews']()}</p>
		</div>
		<ExtraFieldsManager entity={fieldsEntity} onentity={gotoEntity} />

		<!-- Spoolman NG fork addition: every panel this fork adds (printers, custom links,
		     accounts, the assistant). Each renders nothing at all for a non-administrator. -->
		<NgSettings />
	</div>
</div>

<style>
	.section-jump {
		display: none;
	}
	@media (max-width: 720px) {
		.section-jump {
			display: block;
			margin-block: 12px;
			width: 100%;
			min-height: 44px;
			padding: 8px;
			font: inherit;
			color: var(--text);
			background: var(--input-bg);
			border: 1px solid var(--border-input);
			border-radius: var(--radius);
		}
	}
	.page {
		flex: 1;
		min-height: 0;
		padding: 22px 24px 48px;
	}
	.wrap {
		max-width: 680px;
		margin: 0 auto;
	}
	.title {
		font-weight: 700;
		font-size: 16px;
	}
	.subtitle {
		font-size: 12px;
		color: var(--text-dim);
		margin-top: 3px;
	}
	.sub2 {
		margin-bottom: 10px;
		line-height: 1.5;
	}
	.doclink {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		color: var(--accent-link);
		text-decoration: none;
	}
	.doclink:hover {
		text-decoration: underline;
	}
	.sec-label {
		font-size: 11px;
		text-transform: uppercase;
		letter-spacing: 0.07em;
		color: var(--text-dim);
		padding: 22px 0 8px;
		/* Deep links (#extra-fields) scroll a section to the top of the page's own
		   scroller; leave it some air rather than jamming it against the edge. */
		scroll-margin-top: 16px;
	}
	.code,
	.url,
	.num,
	.lang {
		background: var(--input-bg);
		border: 1px solid var(--border-input);
		border-radius: var(--radius);
		color: var(--text);
		padding: 6px 10px;
		font-size: 12.5px;
	}
	.lang {
		min-width: 160px;
	}
	.code {
		width: 70px;
		text-align: center;
		text-transform: uppercase;
	}
	.url {
		width: 260px;
		max-width: 45vw;
	}
	.num {
		width: 70px;
		text-align: right;
	}
	.unit {
		font-size: 12px;
		color: var(--text-dim);
	}
	.seg {
		display: inline-flex;
		gap: 2px;
		padding: 2px;
		background: var(--input-bg);
		border: 1px solid var(--border-input);
		border-radius: var(--radius);
	}
	.seg-btn {
		background: none;
		border: none;
		color: var(--text-muted);
		padding: 5px 12px;
		font-size: 12.5px;
		font-weight: 500;
		border-radius: var(--radius-sm);
		cursor: pointer;
	}
	.seg-btn:hover {
		color: var(--text-2);
	}
	.seg-btn.active {
		background: var(--accent-fill);
		color: #fff;
	}
</style>
