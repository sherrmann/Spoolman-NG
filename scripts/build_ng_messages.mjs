#!/usr/bin/env node
/**
 * Generate the Svelte client's fork-only messages from the React client's translations.
 *
 * The Svelte client (`client_v2/`) is vendored from upstream as a git subtree, and upstream
 * points Weblate at `client_v2/locales/`. Adding this fork's strings there would collide on
 * every `git subtree pull`, so fork strings live in their own inlang project instead --
 * `client_v2/project-ng.inlang/`, compiled to a separate Paraglide module.
 *
 * The source of truth is the React client's existing i18next catalogue, which already carries
 * these exact strings in 32 languages. It is not read directly by inlang: `@inlang/plugin-i18next`
 * treats an underscore in a key as i18next's *context* separator, so `home.total_weight` and
 * `home.total_value` collapse into one `home.total` message taking `{ context }`, and a call
 * that guesses the split wrong renders the raw key instead of failing the build. Measured
 * against the keys these pages need, 29 of 51 were re-split that way. So this script
 * transcribes the subset we use into `@inlang/plugin-message-format`, whose ids are opaque.
 *
 * Output lands in client_v2/locales-ng/ rather than inside the project directory: inlang
 * manages a .gitignore inside every *.inlang directory that ignores all but settings.json,
 * and upstream's own project keeps its messages in a sibling directory for the same reason.
 *
 * Run after changing KEYS, or after translations land in client/public/locales:
 *
 *     node scripts/build_ng_messages.mjs
 *
 * CI re-runs it and fails if the tree is dirty, so generated output cannot drift from source.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'client/public/locales');
const PROJECT = join(ROOT, 'client_v2/project-ng.inlang');
const OUT = join(ROOT, 'client_v2/locales-ng');

/**
 * The i18next keys the Svelte client's fork-only pages render.
 *
 * Listed explicitly rather than copying the whole catalogue: the React client carries ~770
 * messages and the Svelte pages use a fraction of them, so an allowlist keeps the generated
 * bundle to what is actually reachable. `plural: true` pulls in every CLDR-suffixed variant a
 * locale defines (`_one`, `_few`, `_many`, ...) rather than one fixed pair -- which categories
 * exist is a property of the language, not of the key.
 *
 * `{ prefix: 'calibration.' }` takes a whole namespace. Reserved for namespaces this fork owns
 * end to end and uses in full -- listing 173 calibration keys one per line would be longer than
 * this file's logic and would go stale the first time a key was added. It is NOT for a shared
 * namespace like `spool.`, where naming each key is what keeps the generated bundle small.
 */
const KEYS = [
	'loading',
	'buttons.refresh',
	'buttons.resetUsage',
	'spool.messages.reset_usage',
	'spool.messages.reset_usage_changed',
	'buttons.create',
	'spool.spool',
	'spool.titles.create',
	'spool.titles.clone',
	'spool.fields.diameter',
	'spool.fields.material',
	'spool.form.clone_load_failed',
	'spool.form.clone_save_failed',
	'spool.form.clone_save_unconfirmed',
	'spool.transfer.mode',
	'spool.transfer.target',
	'spool.transfer.weight',
	'spool.transfer.help',
	'spool.transfer.invalid',
	// The measured-weight chart on the spool inspector (#104). Named one by one rather than as
	// a `spool.weight_history.` prefix: `spool.` is a shared namespace, and the allowlist is
	// what keeps the generated bundle to the keys this client actually renders.
	'spool.usage_history.title',
	'spool.usage_history.time',
	'spool.usage_history.type',
	'spool.usage_history.change',
	'spool.usage_history.comment',
	'spool.usage_history.empty',
	'spool.weight_history.title',
	'spool.weight_history.chart_label',
	'spool.weight_history.idle_gain',
	'filament.filament',
	{ prefix: 'filament.measured_swatches.' },
	'vendor.vendor',
	'vendor.titles.clone',
	'vendor.form.clone_load_failed',
	'filament.titles.clone',
	'filament.form.clone_load_failed',
	'locations.no_location',
	// Locations (#90 / #103). The BOARD is upstream's own /dashboard page, which already groups
	// spools by location; these keys serve the parts it has no notion of -- the Location *entity*
	// registry that carries custom fields, and the detail page a scanned `L-<id>` QR label lands on.
	'locations.locations',
	'locations.location',
	'locations.new_location',
	'locations.error_empty',
	'locations.error_exists',
	'locations.load_error',
	'locations.fields.button',
	'locations.fields.title',
	'locations.fields.saved',
	'locations.fields.save_error',
	'locations.fields.load_error',
	'locations.show.name',
	'locations.show.comment',
	'locations.show.spool_count',
	'locations.show.spools_here',
	'locations.show.no_spools',
	'locations.show.not_found',
	'locations.empty',
	'locations.create_error',
	'locations.rename_error',
	'locations.delete_error',
	'locations.print.title',
	'locations.print.button',
	'locations.print.description',
	'locations.print.select_placeholder',
	'locations.print.none_selected',
	'locations.print.label_hint',
	// Calibration (#123): 173 keys, all plain text or simple {{interpolation}}.
	{ prefix: 'calibration.' },
	// Help (#123 follow-up). `help.description` carries <Trans>-style markup that Paraglide
	// cannot substitute components into; $lib/ng/trans parses it instead, so the string is
	// transcribed verbatim and read at runtime rather than being split into a key per sentence.
	{ prefix: 'help.' },
	// Scan-to-move and the scan sentinels (#84 / #97b / #132). Upstream's own scanner covers
	// QR-to-navigate and tag linking; these are the keys for what it has no notion of.
	{ prefix: 'scan.' },
	// Natural-language search: the AI button beside the Library's search box, which fills the
	// ordinary filter chips in rather than replacing them.
	{ prefix: 'spool.nlSearch.' },
	// The operator's AI settings panel -- provider, speech-to-text, feature toggles, the
	// capability probe and the Ollama model list.
	{ prefix: 'settings.ai.' },
	// The assistant drawer. Upstream's client has no AI surface of any kind, so every key under
	// here is fork-only. The voice sub-feature's keys come along with the prefix but nothing
	// renders them yet -- push-to-talk and spoken replies are a separate port.
	{ prefix: 'chat.' },
	// Writing a spool's data ONTO an NFC tag. Upstream's client links a tag by its UID and
	// never reads or writes what is stored on it, so every string under here describes
	// something it has no counterpart for -- including the warning that a browser NDEF write
	// produces a tag the real TigerTag app will not recognise.
	{ prefix: 'nfc.' },
	// Scan-to-Spool photo intake (#418): the Photo button's dialog and the banner on the form it
	// pre-fills. Upstream's client has no photo flow, so everything under here is fork-only.
	{ prefix: 'intake.' },
	'buttons.save',
	'buttons.cancel',
	'buttons.delete',
	'buttons.edit',
	'buttons.confirm',
	'spool.fields.id',
	'spool.fields.remaining_weight',
	'settings.extra_fields.tab',
	// The per-browser client switcher (Settings > Appearance): flips the spoolman_ui cookie
	// between this fork's two clients. `ui_version.switching` is deliberately not listed --
	// this client reloads the page immediately on a click, so there is no transient state
	// that would ever hold that string long enough to render it.
	'ui_version.label',
	'ui_version.classic',
	'ui_version.new',
	'ui_version.tooltip',
	'orders.mark_ordered',
	{ prefix: 'purchase_options.' },
	'low_stock.remaining_left',
	'low_stock.remaining_header',
	'low_stock.section.explicit',
	'low_stock.section.fallback',
	'low_stock.title',
	'low_stock.empty',
	'low_stock.threshold_button',
	'filament.fields.low_stock_threshold',
	'filament.fields_help.low_stock_threshold',
	'filament.fields.reserve_count',
	'filament.fields_help.reserve_count',
	'filament.validation.nonnegative_integer',
	'filament.fields.settings_extruder_temp_range',
	'filament.fields.settings_bed_temp_range',
	'filament.fields_help.settings_extruder_temp_range',
	'filament.fields_help.settings_bed_temp_range',
	'filament.temperature_bounds.minimum',
	'filament.temperature_bounds.maximum',
	'low_stock.threshold_button_value',
	'orders.create_order',
	'orders.create_order_title',
	'orders.create_error',
	'orders.mark_ordered_title',
	'orders.order_date',
	'orders.order_number_field',
	'orders.price_per_unit',
	'orders.quantity',
	'orders.selected_count',
	'orders.shop',
	'orders.shop_placeholder',
	'orders.url',
	'orders.title',
	'orders.empty',
	'orders.new_order',
	'orders.new_order_title',
	'orders.order_number',
	'orders.ordered_at',
	'orders.comment',
	'orders.details_title',
	'orders.state_title',
	'orders.state.open',
	'orders.state.arrived',
	'orders.outstanding',
	'orders.lines_summary',
	'orders.lines_summary_title',
	{ key: 'orders.filaments_count', plural: true },
	'orders.n_of_m',
	'orders.no_lines',
	'orders.add_line',
	'orders.remove_line',
	'orders.select_filament',
	'orders.arrived_action',
	'orders.arrive_title',
	'orders.arrive_subtitle',
	'orders.arrive_error',
	'orders.arrived_check',
	'orders.mark_arrived',
	'orders.split_preview',
	'orders.create_spools',
	'orders.location',
	'orders.banner',
	'orders.delete_confirm',
	'orders.delete_error',
	'orders.update_error',
	'spool.fields.filament',
	// The React page renders no title of its own (the nav says where you are), so this key is
	// unused there -- but it is exactly the nav label the Svelte client needs, already translated.
	'home.home',
	'home.load_error_title',
	'home.load_error_desc',
	'home.welcome',
	'home.description',
	'home.create.spool',
	'home.create.filament',
	'home.create.vendor',
	'home.kpi.this_month',
	'home.kpi.top',
	{ key: 'home.kpi.materials', plural: true },
	'home.total_weight',
	'home.total_value',
	'home.low_stock',
	'home.all_stocked',
	'home.all_spools',
	'home.no_spools',
	'home.by_material',
	'home.by_vendor',
	'home.by_location',
	'home.recently_used',
	'home.no_recent',
	'home.gathering_dust',
	'home.no_stale',
	'home.never_used',
	'home.usage.tab',
	'home.usage.loading',
	'home.usage.empty',
	'home.usage.bucket.day',
	'home.usage.bucket.week',
	'home.usage.bucket.month',
	'home.usage.bucket.year',

	// Credential prompt (#406). Listed one by one rather than as `{ prefix: 'auth.' }`:
	// `auth.` also carries the account-management strings below, and keeping the two
	// groups apart says which panel each string belongs to.
	'apiToken.title',
	'apiToken.help',
	'apiToken.placeholder',
	'apiToken.submit',
	{ prefix: 'auth.passkeys.' },
	'auth.login.title',
	'auth.login.submit',
	'auth.login.username',
	'auth.login.password',
	'auth.logout',
	'auth.roles.admin',
	'auth.roles.readonly',
	{ prefix: 'printing.bookmark.' },
	// The pre-print checklist shown between the label print button and the browser's own
	// print dialog (#296). `printing.generic.` also holds the React printing dialog's own
	// ~40 keys, none of which this client renders, so the checklist's eight are named one by
	// one rather than taken as a prefix. `pageSizeMode{Hint,Apply}` are deliberately absent:
	// this client has no page-size mode to switch, so those two strings have nothing to say
	// here.
	'printing.generic.checklist.title',
	'printing.generic.checklist.intro',
	'printing.generic.checklist.scale',
	'printing.generic.checklist.paperSize',
	'printing.generic.checklist.margins',
	'printing.generic.checklist.headersFooters',
	'printing.generic.checklist.dontShowAgain',
	'printing.generic.checklist.printNow',
	// The three extra-field definition parameters this fork's backend accepts and upstream's
	// does not: the `link` field type (#129) and its base-URL template, and the spool-only
	// copy-from-filament flag (#118). `settings.extra_fields.` also holds the React settings
	// page's own ~30 keys, none of which the Svelte manager renders (it uses upstream's
	// `settings.extraFields.*`), so these three are named one by one rather than as a prefix.
	'settings.extra_fields.field_type.link',
	'settings.extra_fields.params.link_template',
	'settings.extra_fields.params.copy_from_filament',
	// The update-available notice (#293). `update.` also holds the React client's whole
	// per-install-type update dialog and its self-update flow, none of which this client offers,
	// so the four keys the card renders are named one by one rather than as a prefix.
	'update.notification.title',
	'update.notification.description',
	'update.notification.viewRelease',
	'update.action.close',
	// The error page and the render-time boundary (#417). `errorBoundary.` holds exactly these
	// four in the React catalogue, but they are still named one by one so a key added there later
	// does not silently become a string this client compiles.
	'errorBoundary.title',
	'errorBoundary.subTitle',
	'errorBoundary.reset',
	'errorBoundary.home',

	// Settings parity (#413): the unit-scaling control, custom links, printers and the
	// account-management panel.
	'settings.general.unit_scaling.label',
	'settings.general.unit_scaling.tooltip',
	'settings.custom_links.nav_tab',
	'settings.custom_links.nav_description',
	'settings.custom_links.spool_tab',
	// Carries literal `{id}`-style braces, which message-format reads as placeholders. The
	// component feeds the brace text back in as the inputs; see CustomLinksSettings.svelte.
	'settings.custom_links.spool_description',
	'settings.custom_links.name',
	'settings.custom_links.url',
	'settings.custom_links.url_template',
	'settings.custom_links.url_template_help',
	'settings.custom_links.add_title',
	'settings.custom_links.edit_title',
	'settings.custom_links.delete_confirm',
	'settings.custom_links.empty',
	'spool.custom_actions',
	'settings.printers.tab',
	'settings.printers.description',
	'settings.printers.add_title',
	'settings.printers.edit_title',
	'settings.printers.delete_confirm',
	'settings.printers.empty',
	'printer.fields.name',
	'printer.fields.comment',
	'printer.fields.spool_count',
	'spool.fields.printer',
	'spool.fields.no_printer',
	'spool.fields_help.printer',
	'auth.users.tab',
	'auth.users.title',
	'auth.users.help',
	'auth.users.role',
	'auth.users.add',
	'auth.users.need_fields',
	'auth.users.created',
	'auth.users.reset_password',
	'auth.users.reset_password_for',
	'auth.users.reset_password_help',
	'auth.users.password_reset',
	'auth.users.delete_confirm',
	'auth.users.deleted',
	'auth.users.empty',
	'auth.users.role_change_title',
	'auth.users.role_change_confirm',
	'auth.users.role_changed',
	'auth.users.self_warning',
	'auth.users.you',
	// Selection and bulk edit in the Library (#412). `spool.bulk.` also holds strings for the
	// classic client's own bulk bar that this client does not render, so the keys are named
	// one by one rather than taken as a prefix.
	{ key: 'spool.bulk.selected', plural: true },
	{ key: 'spool.bulk.edit_title', plural: true },
	{ key: 'spool.bulk.applied', plural: true },
	{ key: 'spool.bulk.applied_partial', plural: true },
	{ key: 'spool.bulk.archive_confirm', plural: true },
	{ key: 'spool.bulk.unarchive_confirm', plural: true },
	'spool.bulk.clear_selection',
	'spool.bulk.edit_help',
	'spool.bulk.nothing_selected',
	'spool.bulk.select_mode',
	'spool.bulk.select_shown',
	'spool.bulk.select_row',
	'spool.bulk.invalid_price',
	'spool.bulk.weigh',
	// Weighing the selection one spool after another (#412 step 2).
	'spool.weigh.title',
	'spool.weigh.save_next',
	'spool.weigh.done',
	'spool.weigh.updated',
	'spool.weigh.progress',
	'spool.weigh.skip',
	'spool.weigh.summary',
	'spool.weigh.status_updated',
	'spool.weigh.status_skipped',
	'spool.weigh.status_failed',
	// The Library's list/gallery switch (#412 step 3).
	'spool.view.grid',
	'spool.view.grid_tooltip',
	'spool.view.table_tooltip',
	// The totals line under the Library (#412 step 4).
	{ key: 'spool.totals.shown', plural: true },
	{ key: 'spool.totals.selected', plural: true },
	// The flat list's column manager (#412 step 5).
	'buttons.columns',
	'buttons.columnsTooltip',
	'spool.columns.progress',
	'spool.columns.reset',
	'spool.columns.move_up',
	'spool.columns.move_down',
	'spool.columns.resize',
	'spool.package.article_number',
	'spool.package.material',
	// SpoolmanDB catalogue fields on a filament (#415 step 1).
	'filament.fields.spool_type',
	'filament.fields.finish',
	'filament.fields.pattern',
	'filament.fields.translucent',
	'filament.fields.glow',
	'filament.spool_type_options.plastic',
	'filament.spool_type_options.cardboard',
	'filament.spool_type_options.metal',
	'filament.finish_options.matte',
	'filament.finish_options.glossy',
	'filament.pattern_options.marble',
	'filament.pattern_options.sparkle',
	'yes',
	'no',
	// A filament's reference photo (#415 step 2).
	'filament.fields.image',
	'filament.image.upload',
	'filament.image.replace',
	'filament.image.remove',
	'filament.image.uploaded',
	'filament.image.upload_error',
	'filament.image.removed',
	'filament.image.remove_error',
	'filament.image.prepare_error',
	'filament.image.sample',
	'filament.image.sample_target',
	'filament.image.sample_instructions',
	'filament.image.sample_error',
	'filament.image.sample_apply',
	'filament.buttons.download_slicer',
	// A filament's 3D-printable swatch and the default swatch style (#415 step 3).
	'filament.swatch.title',
	'filament.swatch.description',
	'filament.swatch.print_hint',
	'filament.swatch.marking_black',
	'filament.swatch.marking_white',
	'filament.swatch.truncated_warning',
	'filament.swatch.style',
	'filament.swatch.styles.classic',
	'filament.swatch.styles.keychain',
	'filament.swatch.styles.hanger',
	'filament.swatch.styles.compact',
	'filament.swatch.styles.card',
	'filament.swatch.download',
	'printing.qrcode.useHTTPUrl.label',
	'printing.qrcode.useHTTPUrl.tooltip',
	'printing.qrcode.useHTTPUrl.options.default',
	'printing.qrcode.useHTTPUrl.options.url',
	'settings.swatch.tab',
	'settings.swatch.default_style.label',
	'settings.swatch.preview_description',
	// Import, export and the inventory report in settings (#414 step 1).
	'settings.import_export.tab',
	'settings.import_export.export_title',
	'settings.import_export.export_help',
	'settings.import_export.simplyprint_button',
	'settings.import_export.simplyprint_hint',
	'settings.import_export.import_title',
	'settings.import_export.import_help',
	'settings.import_export.report_title',
	'settings.import_export.report_help',
	'settings.import_export.report_heading',
	'settings.import_export.entities.spools',
	'settings.import_export.entities.filaments',
	'settings.import_export.entities.vendors',
	'settings.import_export.modes.create',
	'settings.import_export.modes.upsert',
	'settings.import_export.modes.skip_existing',
	'settings.import_export.dry_run',
	'settings.import_export.dry_run_prefix',
	'settings.import_export.choose_file',
	'settings.import_export.validate',
	'settings.import_export.import_button',
	'settings.import_export.print_report',
	'settings.import_export.no_file',
	'settings.import_export.result',
	'settings.import_export.import_errors',
	'settings.import_export.spoolstock.title',
	'settings.import_export.spoolstock.help',
	'settings.import_export.spoolstock.file',
	'settings.import_export.spoolstock.preview',
	'settings.import_export.spoolstock.commit',
	'settings.import_export.spoolstock.counts',
	'settings.import_export.entity_label',
	'settings.import_export.mode_label',
	'settings.import_export.format_label',
	'settings.import_export.threemf.title',
	'settings.import_export.threemf.help',
	'settings.import_export.threemf.choose_file',
	'settings.import_export.threemf.no_filaments',
	'settings.import_export.threemf.no_match',
	'settings.import_export.threemf.col_filament',
	'settings.import_export.threemf.col_used',
	'settings.import_export.threemf.col_spool',
	'settings.import_export.threemf.apply',
	'settings.import_export.threemf.applied',
	'settings.import_export.threemf.applied_partial',
	'settings.import_export.threemf.invalid_file',
	'settings.import_export.threemf.no_slice_info',
	'filament.fields.spool_count',
	// The phone layout's bottom navigation and its More sheet, and the About block that replaced
	// the footer (version and project links) on the Help page and in that sheet.
	'mobile_nav.more',
	'mobile_nav.more_pages',
	'mobile_nav.about',
	'mobile_nav.support',
	'mobile_nav.sponsor_upstream',
	// Also the About block's two project links. Upstream's own footer.* strings cover them, but are
	// untranslated in most of its catalogue, and that catalogue is vendored and not ours to edit.
	'mobile_nav.documentation',
	'mobile_nav.report_issue',
];

/** Flatten nested i18next JSON to dotted keys. */
function flatten(obj, prefix = '', out = {}) {
	for (const [k, v] of Object.entries(obj)) {
		const path = prefix ? `${prefix}.${k}` : k;
		if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, path, out);
		else if (typeof v === 'string') out[path] = v;
	}
	return out;
}

/** `some.key` -> `some_key`. Dots are the character inlang ids disallow. */
const toId = (key) => key.replace(/\./g, '_');

/**
 * i18next spells interpolation `{{name}}`; plugin-message-format spells it `{name}`.
 *
 * Anything left holding a brace after the rewrite is a literal brace in the translation, which
 * message-format would read as an unresolvable placeholder. Fail loudly instead of shipping a
 * label that renders as broken syntax in one language only.
 */
function convertPlaceholders(value, key, locale) {
	const converted = value.replace(/\{\{(\w+)\}\}/g, '{$1}');
	const leftovers = converted.replace(/\{\w+\}/g, '');
	if (leftovers.includes('{') || leftovers.includes('}')) {
		throw new Error(`${locale}: ${key} has a literal brace that cannot be converted: ${value}`);
	}
	return converted;
}

const locales = JSON.parse(readFileSync(join(PROJECT, 'settings.json'), 'utf8')).locales;
mkdirSync(OUT, { recursive: true });

const missingReport = [];
for (const locale of locales) {
	const source = join(SRC, locale, 'common.json');
	// Croatian is translated in the upstream Svelte catalogue only. Its fork-only
	// messages inherit English until the Classic catalogue supplies translations.
	const flat = locale === 'hr' && !existsSync(source) ? {} : flatten(JSON.parse(readFileSync(source, 'utf8')));
	const messages = { $schema: 'https://inlang.com/schema/inlang-message-format' };
	const missing = [];

	for (const entry of KEYS) {
		const key = typeof entry === 'string' ? entry : (entry.key ?? entry.prefix);
		let wanted;
		if (typeof entry === 'string') {
			wanted = [key];
		} else if (entry.prefix) {
			// Whole-namespace form. A page group whose keys run to three figures is not worth
			// listing one per line: the list would be longer than the code that reads it and
			// would drift the moment a key is added. Prefixes are only for namespaces this
			// fork owns end to end (`calibration.`), never a broad one like `spool.` where
			// the allowlist is doing real work keeping the bundle small.
			wanted = Object.keys(flat).filter((k) => k.startsWith(entry.prefix));
		} else {
			wanted = Object.keys(flat).filter((k) => k === key || k.startsWith(`${key}_`));
		}
		if (wanted.length === 0) missing.push(key);
		for (const k of wanted) {
			const value = flat[k];
			// Weblate writes an empty string for an untranslated key. Omitting it entirely lets
			// Paraglide fall back to the base locale instead of rendering a blank label.
			if (typeof value !== 'string' || value === '') {
				// A prefix entry has no single "the" key, so every empty one under it counts.
				if (k === key || entry.prefix) missing.push(k);
				continue;
			}
			messages[toId(k)] = convertPlaceholders(value, k, locale);
		}
	}

	if (locale === 'en' && missing.length) {
		throw new Error(`en is the base locale and is missing: ${missing.join(', ')}`);
	}
	if (missing.length) missingReport.push(`${locale}: ${missing.length} untranslated`);
	// Tab-indented to match client_v2's prettier config (useTabs), so `npm run lint` passes
	// over the generated catalogue rather than needing it added to .prettierignore.
	writeFileSync(join(OUT, `${locale}.json`), JSON.stringify(messages, null, '\t') + '\n');
}

const enCount = Object.keys(JSON.parse(readFileSync(join(OUT, 'en.json'), 'utf8'))).length - 1;
console.log(`Wrote ${locales.length} locales, ${enCount} messages each (en).`);
if (missingReport.length) {
	console.log(`Falling back to en where untranslated:\n  ${missingReport.join('\n  ')}`);
}
