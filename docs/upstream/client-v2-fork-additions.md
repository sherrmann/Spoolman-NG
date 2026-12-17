# Adding fork-only pages to the Svelte client

> **See also** [`comparison.md`](comparison.md) for the current fork-vs-upstream feature and UI
> comparison, including the React-to-Svelte parity backlog. This file covers the *mechanics* of
> the vendored subtree; that one covers what is and isn't built yet.

`client_v2/` is vendored from `Donkie/Spoolman` as a git subtree and pulled forward with the
procedure under [Pulling upstream forward](#pulling-upstream-forward) below. It is **not**
`git subtree pull --prefix=client_v2 upstream master --squash`, for reasons given there.

Upstream is active in that tree — a fetch on 2026-08-26 brought 290 commits touching it, most of
them Weblate translation churn under `client_v2/locales/`. So every file this fork edits inside
the subtree is a conflict this fork pays for on every pull, forever. The rule is therefore:

> **Add files. Do not edit files.** A new path upstream will never create costs nothing at pull
> time; a changed line in a file upstream also changes costs a conflict every time.

## Pulling upstream forward

`git subtree pull --prefix=client_v2 upstream master --squash` looks like the right command and
was documented here until 2026-W36, when it was first actually needed. It cannot work in this
repository, for two independent reasons:

1. `upstream/master` is upstream's whole tree, not a `client_v2` split. `git subtree merge`
   only shifts the incoming tree under the prefix when it does *not* already contain that
   directory; upstream's does, so the whole of upstream (`spoolman/`, `client/`, ...) would be
   merged into this repository's root.
2. The pull request that vendored the tree (#397) was squash-merged on GitHub. The
   `git-subtree-dir` / `git-subtree-split` trailers `git subtree` looks for therefore sit in the
   body of an ordinary mainline commit (`6126272f`), and `git subtree` would take that commit,
   whose tree is the *entire repository*, as the previous squash and hence as the merge base.
   Every file outside `client_v2/` would then appear deleted on the incoming side.

What does work is the same three-way merge done explicitly, with the base pinned by hand. The
split is deterministic: `git subtree split` reproduces the split commit recorded in #397's
trailer (`a2745699`) byte for byte, which is what makes the recorded split point usable.

```sh
git remote add upstream https://github.com/Donkie/Spoolman   # once
git fetch upstream master
git subtree split --prefix=client_v2 upstream/master -b upstream-client-v2

# The base is the split commit whose tree is what this repository's client_v2 was last
# synchronised to. Take it from the git-subtree-split trailer of the last pull commit
# (git log --grep=git-subtree-split -- client_v2), and confirm it exists:
git cat-file -t <recorded split sha>

# Three-way merge into the prefix, leaving conflicts in the index and working tree:
git merge-recursive --subtree=client_v2 <recorded split sha> -- HEAD upstream-client-v2

# The commits whose client half this pull brings but whose server half it does not. Each one
# needs its spoolman/ or migrations/ change ported in the same PR, or the client ships calling
# an endpoint, parameter or field this backend lacks (#443, #444). <last synced upstream commit>
# is the upstream commit named in the last pull's PR, not the split sha above.
git log --format=%H <last synced upstream commit>..upstream/master -- client_v2 |
  while read -r c; do
    git show --pretty=format: --name-only "$c" | grep -qE '^(spoolman|migrations)/' &&
      git log -1 --format='%h %s' "$c"
  done
```

The weekly `upstream-watch` issue lists the same commits under their own heading as they land.

Resolve any conflict keeping both sides (the Tier 1 and Tier 2 tables above say what the fork
side is), then commit with the two trailers so the next pull can find its base:

```
git-subtree-dir: client_v2
git-subtree-split: <output of: git rev-parse upstream-client-v2>
```

Then check the result, which is the point of the whole exercise:

```sh
# Only fork-owned paths and the Tier 1/2 files may differ from upstream.
git diff --stat upstream/master -- client_v2
# The two measured dashboard hazards below must survive.
grep -n 'flex: none' client_v2/src/routes/dashboard/+page.svelte
grep -n 'const CHIP_H = 44' client_v2/src/routes/dashboard/+page.svelte
```

If the recorded split commit is ever *not* reproduced (a different git version could in theory
split differently), find the base by tree instead: the split commit whose tree equals
`<upstream commit>:client_v2` for the upstream commit the tree was last synchronised to.

## What this fork adds (no conflict surface)

| Path | What |
|---|---|
| `client_v2/src/routes/{home,lowstock,orders,locations,calibration,help}/`, `client_v2/src/routes/location/show/[id]/` | Fork-only page routes, one directory each — seven of them |
| `client_v2/src/lib/ng/` | Fork-only logic, types, API access and message helpers |
| `client_v2/src/lib/ng/authToken.ts`, `authState.svelte.ts` | The bearer credential (rune-free, so the transport can read it synchronously) and the reactive state a component binds to |
| `client_v2/project-ng.inlang/` | The fork's own inlang project and its generated messages |
| `client_v2/src/routes/+error.svelte` | The error page -- a failed `load`, an explicit `error()` or an unknown URL. Upstream has never had a `+error.svelte`, so the path is greenfield |

## What this fork edits, and why each is unavoidable

Two tiers, and the difference matters when a pull conflicts.

**Tier 1 — plumbing.** Five files, all additive, all small — three of them one-line entries in
tool config. Re-apply the fork side and move on.

| File | Edit | Why it cannot be a new file |
|---|---|---|
| `vite.config.ts` | A second `paraglideVitePlugin({ project: './project-ng.inlang' })`, the `bundleAppShell` plugin, and `test.testTimeout: 20000` | Vite reads exactly one config; a plugin cannot register itself. The shell plugin bundles shared static browser layout imports while preserving deferred routes and dialogs (#757). The timeout is vitest's per-test budget: a case that resets the module registry and re-imports a module pays its transform inside that budget, and one in `src/lib/library/params.test.ts` overran the 5 s default on a loaded runner once this fork's test files pushed the transform work up |
| `package.json` | `paraglide` also runs `paraglide:ng` | `npm run check` compiles messages before typechecking, and CI runs it |
| `project.inlang/settings.json`, `project-ng.inlang/settings.json`, `package.json`, and `package-lock.json` | Both Paraglide projects load plugins from `node_modules`. Keep the paths paired with the locked plugin packages after a subtree pull. | `npm ci` installs the same plugins for CLI, test and production builds. A failed CDN fetch previously left compiled messages missing. |
| `src/lib/components/NavTabs.svelte` | `tabs` comes from `$lib/ng/nav` (`NAV_PAGES`) instead of upstream's local array, and a `<LowStockBadge />` inside the anchor of the `/lowstock` entry (#417). Since upstream turned the Library tab into a split pill with a views menu (`02f5c07c`), the fork's anchor sits in the `{:else}` of upstream's `{#if tab.href === '/'}`, and the reveal-active-tab scroll looks for `.tab.active, .split.active` | It is the single source of truth for the nav, on both desktop and mobile. The badge has to be inside that anchor -- a count that sat beside the tab would not read as belonging to it -- and it renders nothing at all until its count is loaded and non-zero, so every other tab is untouched. The count, its one shared load and its live subscriptions are fork-owned in `src/lib/ng/lowStockBadge.svelte.ts` |
| `.prettierignore` | `src/lib/paraglide-ng` and the `project-ng.inlang` generated files | Tool config is one file; the entries sit directly beside upstream's own for `src/lib/paraglide` and `project.inlang` |
| `eslint.config.js` | `src/lib/paraglide-ng/` and `project-ng.inlang/` in `ignores` | Same reason, beside the same upstream entries |

Every one of the last two is a copy of a line upstream already wrote for its own generated i18n
output, with `-ng` appended — which is also what makes them cheap to re-apply after a conflict.

**Tier 2 — deliberate edits inside pages upstream actively develops.** These are not plumbing and
they are not cheap: upstream is still changing these files, so expect real conflicts and expect to
have to understand both sides. Each one is here because a fork feature has to live *inside* an
upstream page rather than beside it.

| File | Edit | Why it cannot be a new file |
|---|---|---|
| `src/lib/components/Combobox.svelte`, `src/lib/components/library/{FilamentInspector,SpoolInspector}.svelte` | The material and location inspectors opt into a local draft until blur (upstream issue 1307). Other forms continue to use their supplied value. | Preserve in-progress typing and option filtering when an autosave or WebSocket event brings back an older value. Recheck both fields with `tests_frontend_ng/tests/inspector-combobox.spec.ts` after a subtree pull. |
| `project.inlang/settings.json`, `src/lib/i18n/languages.ts` | Register Croatian (`hr`, Hrvatski) in the compiled locales and language picker. The translations come from the upstream `locales/hr/common.json`. | Both registrations are needed to select the catalogue. The fork's `project-ng.inlang/settings.json` and `locales-ng/hr.json` use English as the fallback for untranslated fork messages. |
| `src/routes/+page.svelte` | Mount `SpoolBookmark` to consume a Classic spool creation link once. | The library is where the Add spools dialog opens. The link handler lives in `ng/` and stops on navigation so a late lookup cannot open the dialog on another screen. |
| `src/routes/dashboard/+page.svelte` | A remaining-weight gauge on the spool chip (`.chip-gauge`, `gaugeColor()`, and the `getWeightPct` import) | `/dashboard` **is** this fork's locations board — upstream's page replaced the React one — and the gauge belongs on its chips. A separate board would duplicate a live upstream page |
| `src/lib/labels/types.ts` | `'location'` in `LabelKind`, `DEFAULT_LOCATION_TEXT`, four `DEFAULT_TEXT_PAIRS` entries, `defaultTextTemplate` as a switch | The kind union is the seam the whole feature hangs off |
| `src/lib/labels/export/index.ts`, `export/types.ts`, `print.ts`, and `components/labels/PrintLayoutPanel.svelte` | Register the ZPL adapter (#603), use its individual-download limit in the ZIP decision and picker hint, and report export failures in the print panel. | The label renderer and download path are shared across formats. The ZPL encoder and adapter live under `src/lib/ng/`. |
| `src/lib/labels/qr.ts` | `showPath` → `location`, `schemePrefix` → `L` | The `L-<id>` scheme and `/location/show/<id>` URL are what this fork's React client already prints |
| `src/lib/labels/qr.ts` | `webRoot()` returns `linkRoot(ctx.baseUrl)` from `$lib/ng/linkRoot`, plus its import | Upstream's fallback was the bare `window.location.origin`, which drops the base path of a sub-path deploy (SPOOLMAN_BASE_PATH) from every link-form QR code when no Base URL is set. The fork helper adds the base path, except under Home Assistant ingress, where it carries a rotating session token. The function is private to this module, so there is no seam outside it. On a conflict: keep upstream's signature, keep the one-line body |
| `src/lib/labels/template.ts` | `LabelBinding.location`, four resolvers, the extra-field regex, a `location` palette group, `PlaceholderEntity`, per-kind palette filtering | Resolvers and the palette are one table each |
| `src/lib/labels/render.ts`, `print.ts` | Three-way subject id and export filename | Both were two-way ternaries |
| Label model, designer, inspector, canvas, print and Classic preset importer | Code 128 elements share QR payload resolution and the same preview/export drawing path. The pure Set B encoder lives in the fork. | The same stored element needs editing, selection, rendering and validation across the existing designer and print tabs. |
| `src/lib/components/labels/LabelDesigner.svelte` | One extra `fields.ensure('location')` beside the other three, and `location: fields.get('location')` in the `getPlaceholderGroups` call | A location label's palette has to offer location extra fields, and this component is where the palette is built. Since `EntityType` gained `location` (see the `api/fields.ts` row) the shared store answers for it, so the earlier fork block that fetched them itself is gone |
| `src/lib/components/labels/PrintLayoutPanel.svelte` | A third subject-selection path beside the spool and filament ones; and the pre-print checklist gate (#296) -- the old `doPrint` body becomes `runPrint()`, the button now opens `<PrePrintChecklist>` unless the user has opted out, and "Print now" runs the print; and when a page fails to load, `loadPage` clears that kind's rows (`pageIds` or `pageFIds`) so the previous page's items are never offered under the new page's number, and the location tab, which lists locations rather than spools, skips the page `$effect`, the backend search `$effect` and the pager under the list (upstream's pager condition is a two-way ternary that would otherwise give it the spool answer). Setting `loading` on every page, which this row used to carry, is upstream's own since `c881740e` | Each kind's picker is written out in this one component. The checklist has the same problem: the print button, `printLabels()` and therefore `window.print()` all live here, and the checklist is only worth anything immediately before that call -- it is about the settings the browser's own dialog is a moment away from applying. The dialog, the opt-out flag and the page-size maths are all fork-owned under `src/lib/ng/` |
| `src/lib/components/labels/PrintLayoutPanel.svelte` | Share the in-flight request for the newest 100 spools between the visible page and Recent (#635). | The panel owns both loads and their cancellation. Recent still fetches further pages when needed, and either consumer can leave while the other finishes. |
| `src/routes/labels/+page.svelte` | A third label-type button, and a location-specific hint | The segmented control is one element |
| `src/lib/utils/spoolCode.ts` | Adapts the shared parser in `src/lib/ng/scanCodes.ts` to `EntityId`, including location labels | The Android companion vendors the same parser, so both clients accept the same label formats and ID range |
| `src/lib/components/QrScannerModal.svelte` | A scanned location goes to `/location/show/<id>`. Each decode is offered to `$lib/ng/components/ScanExtras` before upstream's own handling. Browser and server NFC modes pause the camera and hide its controls. The scanner contains keyboard focus in the active dialog and restores it to the opener on close (#653). | The scanner has one decode callback and owns the camera lifecycle. `ScanExtras` declines ordinary entity QR scans so upstream continues to handle them. NFC controls and reader calls live in the fork. |
| `src/lib/library/params.ts` | One export, `replaceFilters` | A natural-language search produces a whole view at once. Applying it through the existing per-filter mutators would push several entries onto the history stack, so Back would walk through states the user never asked for |
| `src/lib/library/params.ts` and its tests | Reset the page number when a remembered page size changes the number of rows per page | Upstream now remembers the page size. A visitor opening `?page=3` with a different remembered size would otherwise land on a different set of spools. |
| `src/lib/utils/library.ts` | An `id` entry in `FIXED_SORTS`, and `id` in `ASC_DEFAULT_SORTS` (upstream issue 1154) | `FIXED_SORTS` is the single list the sort menu and the query builders both read. The backend half is `parse_sort` letting a field's first mention win, since the query builders always append `id:asc` as a tie-breaker |
| `src/lib/stores/labelDesigns.svelte.ts`, `src/routes/labels/+page.svelte` | The store keeps its read in flight (`pending`), sets `loaded` only when the read succeeded, and every mutation awaits `ready()` first, which retries a failed read and throws rather than write; the page's `newDesign` catches that throw and shows the existing `library.apiError` toast (#481, upstream issue 1226, open upstream as of `ed9124cb`). The page's other seam, for the third label kind, has its own row further down | Every write sends the whole `label_designs` list, so a create before the first read landed (or after it failed) replaced the stored designs with whatever was in memory. The guard has to sit inside the store, where every write goes through `persist()`. On a conflict: prefer upstream's fix if it covers both the slow and the failed read, and drop this seam |
| Label designs API, store and designer | Import Classic filament presets with stable IDs and conditional writes against the saved Svelte list. | The spool and filament presets are independent settings, and importing into an existing editor must preserve designs saved in another session. |
| `src/lib/stores/fields.svelte.ts` | Besides the `location`/`printer` slots (their own row, further down): a per-entity read in flight (`pending`) shared by `load`/`ensure`, and a per-entity count of finished writes that makes a read started before a save or delete discard its older list (#482, upstream issue 1224, open upstream as of `ed9124cb`) | A slow read finishing after a save put the pre-save list back on screen, so a just-saved field vanished from the settings page. The state and the ordering live in this one store. On a conflict: prefer upstream's fix and drop this seam |
| `src/lib/components/library/ListToolbar.svelte` | `<NlSearchButton />` beside the filter chips, inside `{#if !catalog}` with `<LibraryModeControls />`: upstream's filament and manufacturer lists (`02f5c07c`) reuse this toolbar, and both controls act on spools | The button's whole point is that it fills these chips in; anywhere else and it reads as a separate search |
| `src/lib/stores/settings.svelte.ts` | `load()` reads through `$lib/ng/startupSettings` (#742) | The root layout and the Library search button share a pending settings request in either mount order. Later Library visits read the current search setting. |
| `src/lib/components/library/ListToolbar.svelte` | `<LibraryModeControls />` on the line after `<NlSearchButton />`, and its import (#412) | The "Select" chip belongs with the other controls that shape the list, and the hunk is already this fork's, so it adds no new conflict site. Unmounting with the toolbar is also what drops a selection when the user leaves the Library |
| `src/lib/components/library/CatalogHeader.svelte` | Mount `$lib/ng/components/CatalogCreate.svelte` for the active list and let the action wrap on narrow screens | This header owns the list switcher. The same form opens from New order and the Classic creation bookmarks. The dialog, role check and handoff live under `src/lib/ng/`. |
| `src/lib/api/spoolSource.ts` | Share `createVendor` between standalone creation and `getOrCreateVendor` | Both paths create and cache a manufacturer. Standalone creation also supplies the empty spool weight and notes. |
| `src/lib/api/spoolSource.ts`, `src/lib/stores/inventory.svelte.ts` | Batch filament lists and their embedded manufacturers into the reactive cache by exact ID (#629) | The data source owns the fetched lists, and the store owns their ordering and reactivity. The Library filter can load a whole catalog, so one cache update per row repeatedly copies arrays as they grow. |
| `src/lib/stores/inventory.svelte.ts` | Merge a spool page into the cache by exact `EntityId` in one update (#637) | A page can replace many already-cached spools. A single merge keeps their positions and avoids copying the reactive array once per spool. |
| `src/lib/api/spoolSource.ts` | Batch embedded filaments and manufacturers on spool pages (#641) and group summaries | The inspector reads these objects from the cache. A page may repeat the same filament or manufacturer many times, so the batch applies its latest value once while preserving cache order. |
| `src/lib/components/library/FilamentList.svelte` | Three import lines: `SpoolRow` from `$lib/ng/components/library/SpoolRow.svelte`, `Pagination` from `$lib/ng/components/library/LibraryFooter.svelte` (#412), and `ListToolbar` from `$lib/ng/components/library/LibraryToolbar.svelte` (#412 step 5: upstream's toolbar, then the column header, which has to sit between the toolbar and the scrolling list) | The row and the pagination are instantiated inside upstream's list components, and swapping the import is the smallest seam that reaches every instantiation without touching a template line. Both fork components render upstream's own, with every prop forwarded, so upstream can add or rename props freely. With selection off the row renders upstream's DOM exactly, which `tests_frontend_v2` (it finds rows by their link role) depends on. On a conflict in the import block: keep both sides, keep the fork's path |
| `src/lib/components/library/GroupRow.svelte`, `src/lib/components/library/UnusedRow.svelte` | One import line each: `SpoolRow` from the fork's path (#412) | As above. If upstream adds a fifth place a spool row is rendered, the symptom is rows without a checkbox there, and the fix is the same one-line import |
| `src/lib/components/library/FilamentList.svelte`, `src/lib/components/library/GroupRow.svelte`, `src/lib/library/params.ts` | On pages larger than the default, use the Library scroller to defer scoped spool reads until a group approaches it. Reuse the rendered window while its query and live revision match (#740). | The list owns the scroll element and page size, and each group owns its scoped read and expanded window. Keep both sides when reconciling upstream's grouped loading. |
| `src/lib/api/spoolSource.ts`, `src/lib/components/library/GroupRow.svelte` | Batch the first eight-row reads of nearby filament groups when each group fits within that window. Fall back to separate reads when the combined query receives a validation or URL-length error, or when its counts change (#759). | Keep per-group cancellation, ordering and Show more paging when reconciling upstream's scoped reads. |
| `src/lib/components/library/SpoolInspector.svelte` | `openAdjust()` re-reads the stored adjust mode each time the panel opens (#412 step 2) | The mode is shared with the fork's weigh-in through the inspector's own `localStorage` key, and the inspector read it once when mounted, so a mode changed in the weigh-in never reached an inspector already on screen. The panel's state is local to this component; there is no seam to refresh it from outside |
| `src/routes/settings/+page.svelte` | `<NgSettings />` — one mount for every fork panel (printers, the two custom-link lists, accounts, the assistant; each renders nothing for a non-administrator), so a new panel costs this page nothing — and `<UnitScalingRow />` inside upstream's General card, beside Base URL, because that is where the React client keeps the same setting. **Adding named controls to a vendored page is a hazard**: upstream's own specs query labels page-wide, so a field announced the same as one already there takes their query from one match to several and fails it. The AI panel's two URL fields are therefore announced as "AI endpoint URL" and "Transcription endpoint URL", not by their visible row titles. Check `getByLabel` names in `tests_frontend_v2` before adding a control to a page upstream tests | The assistant's configuration belongs on the settings page. Renders nothing for a non-administrator |
| `src/lib/api/info.ts`, `src/lib/stores/serverInfo.svelte.ts` | `clients_available`, `client_active` and `client_switch_enabled` on the `Info` type, surfaced as `$state`; and, for the update notice (#293), `update_available`, `latest_version` and `release_url` the same way | The client switcher (#405) has to know whether both bundles exist and which one is serving, and the update notice has to know what this fork's daily release check found. Both are upstream's own single definition of the `/info` shape and its store, and `/info` is already fetched once at startup -- a fork-owned second fetcher would buy nothing but another request. Every one of the six is optional and defaulted, so a backend that sends none of them reads as "nothing to offer" rather than as an error |
| `src/routes/settings/+page.svelte` | An Interface control (segmented Classic/New), gated on `shouldShowUiSwitcher()` | Switching clients is an appearance preference and belongs beside the language and theme rows. The logic itself lives in the fork-only `src/lib/uiClient.ts` |
| `src/routes/+layout.svelte` | `<AiChatLauncher enabled={assistantEnabled} />`, `<LazyPhotoIntakeModal />` (#418) and `<UpdateNotice />`, one element each; and a `<svelte:boundary>` around the existing `{@render children()}`, whose `failed` snippet renders the same `ErrorFallback` the fork's `+error.svelte` does | The layout reads the assistant flag and unit scaling from the startup settings response. The launcher loads the drawer on first open. The photo-intake dialog loads when the scanner's Photo button opens it. The update notice renders when the `/info` this layout already loads names a newer release the user has not dismissed. The boundary has to be here because SvelteKit routes a failed `load`, an explicit `error()` and an unknown URL to `+error.svelte` but **not** an exception thrown while a page component renders -- which is exactly where a corrupt persisted value blows up -- and this layout is the only thing that wraps every page. A handful of lines, all inside the existing `<main>`, and `<svelte:boundary>` renders no element of its own, so the layout is unchanged. The fallback itself is fork-owned under `src/lib/ng/` |
| `src/lib/components/TagsSection.svelte` | An "Encode to NFC" action beside upstream's "Add tag", and the fork's `NfcWriteModal` mounted from it | This section IS the spool's tag UI. Upstream links a tag by its UID and never reads or writes what is stored on it, so writing a spool's data onto one has no home of its own; a separate section for one button would read as a different feature |
| `src/routes/+layout.svelte` | Mount `LazyAddSpoolModal` from `src/lib/ng/` (#645) | All Add Spools entry points share the layout's UI store. The wrapper loads the existing form on first use and keeps it mounted for the form's reset and focus behavior. |
| `src/routes/+layout.svelte` | Mount `LazyScannerModal` from `src/lib/ng/` | The scanner shell loads on first open with the same cancellable loading dialog as Add Spools. Background tag navigation stays in the root layout. |
| `src/lib/components/AddSpoolModal.svelte`, `src/lib/stores/ui.svelte.ts`, `src/routes/+layout.svelte` | A third preset, `presetArticleNumber`, beside the existing `presetFilamentId` and `duplicateFilamentId` | A scanned retail barcode no filament claims (#97b) must open a new-filament form carrying it. This is upstream's own preset mechanism with one more entry, written in the same three places the other two are |
| `src/lib/components/AddSpoolModal.svelte`, `src/lib/stores/ui.svelte.ts`, `src/routes/+layout.svelte` | A fourth preset, `presetIntake` / `ui.addModalIntake` (an `IntakePreset` type from `$lib/ng/spoolIntake`), set by a second optional argument to `ui.openAddModal(filamentId?, intake?)` and cleared wherever the other presets are. In the modal: one `applyIntakePreset()` called at the end of the init effect (a lot number on a chosen filament, a SpoolmanDB entry chosen as `{ source: 'external' }`, or a blank new-filament form filled from a label photo), an `intakeBanner` flag reset in `startCreate()` and `reset()`, a `{#if creating && intakeBanner}` paragraph above `<NewFilamentCards>`, and a `.intake-banner` style (#418) | Scan-to-Spool hands what a photo read to the Add-spools form, and the form owns the lot field, the choice of a catalogue entry and the new-filament draft. The catalogue entry is only chosen, never imported: the ordinary submit imports it, so cancelling leaves the library untouched. Everything with logic in it (types, the draft, the lookup) is fork-owned in `src/lib/ng/spoolIntake.ts` |
| `src/lib/api/http.ts` | Requests use the local `headers()` helper to merge authorization. A 401 passes the whole `Response` to `./auth`. `putJson` accepts additional headers for an `Idempotency-Key` (#412), and `postJson` accepts an absent body and an abort signal for the server NFC read (#595). | The authenticated request helpers also parse entity IDs without rounding. Keep that behavior for the NFC read and other callers. |
| `src/lib/api/config.ts` | `wsUrl()` appends `?token=` when a credential is held | A browser cannot set an Authorization header on a WebSocket handshake, so the token has to travel in the URL. Both websocket clients build their URL here, on every reconnect, so this one line covers both and covers retries |
| `src/lib/api/auth.ts` | `handleUnauthorized(res, mayReload)` beside the existing reload: a 401 carrying `WWW-Authenticate: Bearer` raises the credential prompt instead of reloading | Upstream's module assumes every 401 comes from a forward-auth proxy, which a reload can fix. This fork's own 401 is not fixable that way — reloading produced the #406 loop — and the header is the only thing that tells them apart |
| `src/routes/+layout.svelte` | `<LoginModal />`, and `authState.load()` in the startup effect | The prompt is global, not a page, and `/auth/status` has to be asked once at startup so the prompt knows which form to show |
| `src/lib/components/library/ListToolbar.svelte` | `DATE_FILTERS` removed from `filterCategories`, so the three date-range categories are not offered | This fork's `GET /spool` does not implement `first_used`/`last_used`/`registered` range filtering (#409), and FastAPI drops the unknown query parameters silently -- the control returned an unnarrowed list and looked broken. The categories are built in this one array; there is nowhere else to omit them from |
| `src/lib/components/library/SpoolInspector.svelte` | One import and one `<WeightHistoryChart spoolId={spool.id} />`, between the remaining-weight gauge and the field grid | The chart reads a spool's own weigh-ins, so it belongs under the gauge those weigh-ins move — and this panel, like the filament one, is flat with no tab strip to hang a second view off. It renders nothing at all until a spool has been weighed twice, so the panel is unchanged for most spools. The chart, its maths and its fetch are all fork-owned under `src/lib/ng/` |
| `src/lib/api/fields.ts` | `'location'` and `'printer'` in `EntityType`; `link` in `FieldType`; `link_template` and `copy_from_filament` on `FieldParams`; the matching `FIELD_TYPE_LABELS` entry | This is upstream's single definition of what an extra field is. This fork's backend registers a `location` entity and a `link` field type and accepts two more definition parameters, and there is no second place to say so -- every store, manager and input reads these types. Both `Record<>` tables force their own new entry, so the build catches a half-done widening |
| `src/lib/stores/fields.svelte.ts` | `'location'` and `'printer'` in `ENTITIES`, and matching slots in the `defs` initialiser | The definitions cache is one module and is keyed `Record<EntityType, …>`; an entity the store cannot hold is an entity nothing can render. This is what let the label designer's own location fetch go away |
| `src/lib/settings/params.ts` | `'location'` and `'printer'` in `ENTITIES` | The list is the allowlist `entityFromUrl` validates `?fields=` against, so without it a link to `?fields=location` resolves to null and silently lands on the spool tab |
| `src/lib/components/ExtraFieldInput.svelte` | A `link` branch in each chain. Read-only: an `<a>` built from the definition's template, degrading to plain text. Editable: the value stays a text box and the expanded URL rides beside it as the same "open" icon `EditableField` offers for URLs found in free text, so a spool's own fields, which the inspector edits in place, are still clickable | This component IS how an extra field's value is shown and edited, everywhere. A link field that rendered as a raw code somewhere else would not be the feature. Both edits are one branch each, with the URL maths fork-owned in `src/lib/ng/linkField.ts` |
| `src/lib/components/settings/ExtraFieldsManager.svelte` | Location and Printer tabs; the `link` type label; a `link_template` input shown only for a link field (required, max 512) and a `copy_from_filament` checkbox shown only for spool fields; `onTypeChange` clears the template when leaving `link`; `save()` sends both keys, null where they do not apply; the row's type cell annotates both | This is the only place in the client where an extra field can be defined, so a parameter absent from it cannot be set at all. Neither control earns a page of its own -- each is one field on one definition -- and neither gets a table column: both are annotations on the type they qualify. Its two labels ("Link URL", "Copy from Filament") were checked against every `getByLabel` in `tests_frontend_v2` first, per the settings-page hazard noted above |
| `src/lib/components/library/FilamentInspector.svelte` | One icon-button linking to `/calibration?filament=<id>`; one import and `<FilamentCatalogueFields {filament} />` after the article-number field (#415 step 1); one import and `<FilamentImageSection {filament} />` under the manufacturer section (#415 step 2); and one import and `<FilamentSwatchButton {filament} />` beside the calibration link (#415 step 3) | Calibration belongs to a filament, and this panel is where a filament is looked at. React reaches it as a tab on `/filament/show/:id`; this client has no such page — that route is a redirect and this inspector has no tab strip. The catalogue fields are rows of the specs grid, so they have to be rendered inside it; the component emits whole `<Field>` rows and saves through a debounced saver of its own, keyed by field, since the panel's merges a patch one level deep and would let a live update undo a quick first edit. The photo sits in the right-hand column because that column is about what the filament is, and it saves through its own endpoints, so it needs nothing from the panel |
| `src/lib/utils/format.ts` | `weightAuto()` returns grams when `isUnitScaling()` is false — one import and one extra condition | The 1000 g switch point lives in this one function behind all 23 weight call sites; a parallel formatter would leave the rest unscaled. The flag it reads is `$state` in `$lib/ng/unitScaling.svelte.ts`, which is what makes rows rendered before the setting arrived re-render — a plain variable left the list in kilograms beside an inspector in grams. **A never-set value keeps upstream's behaviour (scale)**: the vendored `crud.spec.ts` names a weight preset button `"1 kg"` on a fresh database, so honouring React's off-by-default strictly would fail upstream's own suite |
| `src/routes/+layout.svelte` | `loadUnitScaling()` beside `authState.load()` in the startup effect | The flag has to be asked for once, before the first weight paints; the hunk was already fork-owned |
| `src/lib/components/NavTabs.svelte` | `<CustomNavLinks />` after the `{#each tabs}` block | The one desktop nav (TopBar renders it from 861px up; below that BottomNav takes over); a list anywhere else is not in the nav. Renders nothing unless links exist |
| `src/lib/components/Footer.svelte` (deleted) and `src/routes/+layout.svelte` | The footer is removed and `<BottomNav />` (fork-owned, `$lib/ng/components/`) is mounted where `<Footer />` was (#462); its version, project links and update notice moved to the Help page's About block and the More sheet | A footer costs a phone a permanent strip of screen. Upstream keeps editing `Footer.svelte` (`1a04139c` added Donkie's release link), so every pull that touches it conflicts as modify/delete: keep it deleted, and carry anything worth keeping into `AboutLinks`/`UpdateNotice` instead |
| `src/lib/components/TopBar.svelte` | Upstream's second, sideways-scrolling mobile nav row is removed; `.nav-desktop` shrinks and scrolls inside its row; the wordmark is hidden below 360px | The phone layout navigates with BottomNav, and below 1500px the desktop tabs were wider than the window. Both are CSS and markup inside the one header component |
| `src/lib/components/library/SearchBox.svelte` | Load extra-field definitions alongside the first debounced search | The header appears on every page. Empty searches and Browse links need no match labels. The Library toolbar still requests definitions for its own filters and sorts. |
| `src/lib/components/library/SpoolInspector.svelte` | `<SpoolActionLinks {spool} />` under the header, and `<PrinterField {spool} />` after the lot-number field | The inspector is the spool's detail surface, with no extension point. Both render nothing unless an operator has configured links or created a printer. The printer field fetches `/spool/{id}` itself and PATCHes `printer_id` directly, so upstream's `Spool` type and mapper stay untouched |
| `src/lib/components/AddSpoolModal.svelte` | `<PrinterPicker bind:value={printerId} />` in the location row, plus the `printerId` state, its reset in `resetSpoolForm()`, and `body.printer_id` in `submit()` — five one-line hunks | The create body is assembled inline in `submit()` and the form is a fixed sequence of labels; there is no slot. The picker renders nothing unless a printer exists |
| `src/lib/types.ts` | `ng?: FilamentNg` on `Filament`, with its type-only import (#415) | This is the filament view model every cache, store and component shares; a field anywhere else is not carried by live updates or the saver. One optional property under a fork-owned name, so an upstream field can never collide with it |
| `src/lib/api/map.ts` | `ng: mapFilamentNg(f)` in `mapFilament`, and `Object.assign(out, filamentNgPatchToApi(patch))` in `filamentPatchToApi`, plus the import (#415) | These are the two functions every filament read and write goes through. Each hands over to `src/lib/ng/filamentCatalogue.ts` in one line, which holds the mapping and its tests |
| `src/lib/api/spoolSource.ts` | `...catalogueFromExternal(ext)` in `importExternalFilament`'s create body, plus the import (#415) | That body is built field by field here, and it left SpoolmanDB's catalogue fields out, so an imported filament lost them. The React client copies them |
| `src/lib/api/spoolSource.ts` | `ng?` on `NewFilamentDraft`, and `...catalogueForCreate(draft.ng)` in `createFilament`'s body (#415 follow-up) | The new-filament form's create body is built field by field here too; without it, catalogue fields chosen on the form or copied by a duplicate were dropped. Unknown values are left out of the body |
| `src/lib/filament/draft.ts` | `ng?` on `FilamentDraft`; `ng: catalogueFieldsOf(f.ng)` in `filamentDraftFrom`; `ng: draft.ng` in `toNewFilamentDraft`; plus the import (#415 follow-up) | This file is the new-filament form as data, shared by the add-spools flow and the change-filament dialog, and `filamentDraftFrom` is the one place a duplicate is copied. The React client's clone carries the catalogue fields, so the copy has to start with them |
| `src/lib/components/NewFilamentCards.svelte` | One import and `<NewFilamentCatalogueFields bind:draft />` after the Advanced specs grid (#415 follow-up) | The form has no slot, and the fields belong with the other specs of the filament being described. The five selects, their grid and styles are fork-owned |
| Spool type, API mapper, library toolbar and query parameters, default spool row, inspector and add modal | Store and edit the two spool mounting indicators, copy the source values when cloning, show them beside the spool identity, and pass the same filter to lists and grouped counts (#628). | These surfaces share a spool and its saved filters. The selectors, row indicators, filter definitions and clone preset type live under `src/lib/ng/`. |

Two hazards specific to that page, both found by measuring rather than reading:

- `.chip` needed `overflow: hidden` to clip the gauge to its corners, and that changes the flex
  item's automatic minimum size from its content height to **zero** (`min-height: auto` applies
  only while `overflow` is `visible`). Chips in a card holding more than its `max-height` then
  shrank instead of the body scrolling — 41px to 21px, text clipped mid-line. `flex: none`
  restores what `min-height: auto` was doing implicitly. If a pull ever drops that line, the
  symptom is crushed chips in the fullest card only.
- `CHIP_H = 44` near the top of that file is measured from the `.chip` CSS and feeds
  `bodyReserve()`, which reserves each card's height before its spools load. Anything added to a
  chip must not change its height — which is why the gauge is absolutely positioned along the
  bottom edge rather than added as a row.

And one about the label designer, worth knowing before touching it:

- **Widening `LabelKind` only fails the build in one place.** `DEFAULT_TEXT_PAIRS` is typed
  `Record<LabelKind, string>[]`, so it stops compiling — but four *ternaries* keyed on the kind
  (`qr.ts` ×2, `render.ts`, `print.ts`) stayed silent, each meaning "spool" for anything that
  isn't `'filament'`. Left alone they would have printed a spool QR on a location label and named
  its export `spoolman-location-label-undefined`. All four are switches now; keep them that way.
And one about the filament inspector:

- It is a **flat panel, not a tabbed page**, which is why calibration lives on its own route
  with only a link from here. Do not be tempted to grow a tab strip in it to mirror the React
  client — that would be a large edit to a file upstream actively develops, to host a feature
  that works perfectly well beside it. If upstream ever adds tabs of its own, revisit.

- `setDesignKind` retargets text templates and never adds or removes elements, which is upstream's
  deliberate choice. A default design switched to `location` therefore keeps its colour swatch,
  which a location cannot fill. Left as-is: dropping elements on a kind switch would destroy work
  a user may have kept on purpose. `src/lib/ng/labelLocation.test.ts` (fork-owned, deliberately
  outside the vendored tree) pins the QR payloads and the retargeting.

### Formatting and fallback

The fork catalogues use tab-indented JSON to match the Svelte client's
Prettier configuration. `node scripts/build_ng_messages.mjs` validates and
formats the files. CI runs the same command and checks that formatting matches
the committed files.

## Svelte fork strings

The upstream Weblate catalogue lives in `client_v2/locales/`. Fork keys live in
`client_v2/locales-ng/<locale>.json` and compile through
`client_v2/project-ng.inlang/` into `src/lib/paraglide-ng/`. The message-format
plugin treats IDs such as `home_total_weight` as opaque keys.

Both Paraglide runtimes use `PARAGLIDE_LOCALE`. The settings language selector
reloads the page so both catalogues pick up the selected locale.

### Changing or adding a string

1. Add the English string to `client_v2/locales-ng/en.json`.
2. Translate it in the other fork catalogues as available. Omitted messages
   use the English fallback. Keep placeholder names and rich-text tags, and
   use the language's plural suffixes for counts.
3. Run `node scripts/build_ng_messages.mjs` and commit the catalogue changes.

Use single braces for message inputs. To display a literal placeholder such
as `{id}` in custom-link instructions, pass that text as the value of the
input. For example, `ng.settings_custom_links_url_template_help({ id: '{id}' })`
renders the literal braces with the translated text.

## `npm run build` dirties the vendored tree — do not commit that

Upstream's own `prebuild` hook runs `client_v2/scripts/strip-empty-locales.mjs`, which rewrites
`client_v2/locales/*/common.json` in place to drop the empty-string placeholders Weblate leaves
behind for untranslated keys. A local build therefore leaves 24 vendored files modified with
several thousand deleted lines, and a reflexive `git commit -a` would quietly turn that into a
permanent divergence from upstream — the worst possible edit to the one directory Weblate
rewrites most.

After building, discard it:

```
git checkout -- client_v2/locales
```

CI checks the formatting of `client_v2/locales-ng` separately from the vendored catalogue.
