# Import, export and the 3MF matcher in the Svelte client (#414)

Status: both steps built.

#414 lists two settings features the frozen React client has and `client_v2` lacks. The backend for
both exists and needs no change. The rule from
[`client-v2-fork-additions.md`](../upstream/client-v2-fork-additions.md) applies: new files under
`client_v2/src/lib/ng/`, no edits to upstream files.

## 1. What exists

**Backend.**

- `GET /export/{spools,filaments,vendors}?fmt=csv|json` returns a file download
  (`Content-Disposition: attachment`). Rows are flattened (`filament.vendor.name`,
  `extra.<key>`), and CSV cells that start with `= + - @` are escaped. The spools export
  includes archived spools (`allow_archived` defaults to true), which suits a backup; the
  report leaves them out, as the home page does.
- `POST /import/{vendor,filament,spool}?fmt=&mode=create|upsert|skip_existing&dry_run=` takes
  the raw CSV or JSON as the body, in the shape the export produces. It returns
  `{created, updated, skipped, dry_run, errors: string[]}`, one string per bad row.
- Matching uses the destination IDs that already existed before the import. `create` ignores
  the source row ID. `upsert` updates an existing match and `skip_existing` leaves it alone.
  When a spool's ID is missing or unknown, both match it by its NFC tags instead, so a file of
  scanned spools can be imported again without adding them twice. Tags that are linked to two
  spools, or to a spool of another filament than the row's, are an error. In `upsert`, so are two
  rows for one spool if either was matched by tag. A sticker reused on a new spool of the same
  filament still means the old spool: unlink it there first.
  All modes assign fresh IDs on insertion. These new IDs cannot match later rows in the file.
- The `tags` column of a spool or filament holds NFC tag UIDs separated by commas (only commas; other
  separators count as part of one UID). A file links the UIDs it lists and never unlinks one, so an
  empty cell changes nothing. A UID held by another spool or filament, or listed for two of them in
  the file, is a row error; the tags of a row that `skip_existing` skips are not linked. `create`
  therefore refuses copies of tagged rows that still exist; empty the column to import them. As on
  the tag endpoints, a UID that is not linked yet must be whole bytes. The export carries no tag
  format, so a tag linked by an import has none.
- **Moving between independent databases:** `upsert` and `skip_existing` can match unrelated
  records with the same ID. Use `create` for fresh copies. All modes resolve `vendor.id`
  and `filament.id` in the destination database. Map those references to the corresponding
  destination IDs before importing filaments or spools and preview each file first.
- A file with any bad row writes nothing: the whole import is rolled back. A dry run always
  rolls back, but reports the counts it would have applied.
- Auth: the middleware lets a read-only user make GET requests only. So **export is open to
  every signed-in user**; **import is administrators only**. The 3MF matcher records usage with
  `PUT /spool/{id}/use`, so it is administrators only too.

**Classic client.** One settings tab with:

- export buttons (CSV and JSON per entity)
- an import form: entity, format, mode, dry-run checkbox, file picker, and a result toast
  showing the counts and the first three errors
- a "Print report" button: all non-archived spools, a summary (count, remaining weight, value)
  and a table by material, printed with the browser's print dialog
- the 3MF matcher, nested in the same tab

**Svelte client.** None of it exists. What it already has:

- `listAllSpools`, `listAllFilaments` and the analytics helpers the home page uses
  (`materialBreakdown`, `totalRemainingWeight`, `totalValue`), which cover the report's numbers
- `spoolSource.useSpoolWeight`, the `/use` call the matcher needs
- the label designer's print technique (a print-only root and `@media print` CSS)
- `fflate`, for reading a 3MF

## 2. Where it goes

One **Import & export** section, mounted through the fork's `NgSettings` like the other fork
panels. That means no edit to upstream's settings page.

Unlike the other panels, it is **not** hidden from non-administrators, since export and the
report are theirs to use too. The import form and the 3MF matcher render only for administrators.

Downloads cannot be plain links. The bearer token lives in localStorage, not a cookie, so an
`<a href>` to `/export/...` would be refused on an authenticated install. The file is fetched
with the token and saved from a blob, as the photo and swatch code already do.

## 3. Steps

### Step 1: export, import, report

- **Export:** a row per entity (spools, filaments, manufacturers), each with CSV and JSON.
- **Import:**
  - entity, mode and a dry-run checkbox, which is on by default. A first run that only
    validates is the safe habit, and the classic client leaves it off.
  - The format is taken from the file's extension and can be changed.
  - The result stays on the page rather than in a toast that vanishes. It shows the counts, and
    every error in a scrollable list rather than only the first three.
  - Lists already on screen elsewhere are not refreshed: the server writes imported rows without
    broadcasting them. The Library loads fresh lists when opened, which is where they are seen.
  - The three selects are named "Data", "Mode" and "Format". The classic client had no labels
    for them, so these three strings are new in its catalogue (English only for now).
- **Report:** a "Print report" button that loads the spools and filaments, builds the report in a
  print-only root, and opens the print dialog. It shows the date, the spool count, the remaining
  weight, the value and the by-material table.

The logic that is not UI (filename, format from extension, the import request, report rows) goes
in `lib/ng/importExport.ts` with unit tests.

### Step 2: the 3MF slice-import matcher

As built: `lib/ng/threeMfImport.ts` with its tests, and
`lib/ng/components/importExport/ThreeMfImport.svelte`, shown under the import form to
administrators only.

- The parser and matcher are a port of `client/src/utils/threeMfImport.ts`, reading the Svelte
  view model.
  - It reads Bambu Studio / OrcaSlicer's `Metadata/slice_info.config` and sums grams per
    filament across plates.
  - Its matching: a spool whose filament has exactly the same colour, preferring one of the same
    material. With no colour match the row has no suggestion. There is no nearest-colour
    matching.
  - Errors carry a code (`invalid_file`, `no_slice_info`) and the page shows them through the
    string catalogue; the classic client threw fixed English text. The two strings are new in the
    classic catalogue, so they are English only for now.
- The parser uses `DOMParser`, which the browser has but the client's node test environment
  does not. The tests install a DOMParser shim built on the swatch port's strict test parser
  (`lib/ng/swatch/xmlTestHelpers.ts`), rather than a new dependency. The parser uses
  `getElementsByTagName`, which both provide.
- UI: a file picker, then one row per filament used, showing its colour, material and grams, and
  a spool picker pre-filled by the matcher. "Apply usage" records each row's grams in turn.
- Two changes from the classic client, both about counting a print once:
  - Each row sends an `Idempotency-Key`, through the call the weigh-in uses (`recordReading`).
    The server scopes a key to a spool, so a row keeps one key for its life, even when its
    spool is changed: retrying a row whose response was lost, or going back to that spool,
    replays the first request instead of recording the grams again.
  - What is left after "Apply usage" stays on screen: failed rows, with their keys, so a second
    click retries just those, and rows still without a spool, whose usage would otherwise go
    unrecorded while the page reported success. The classic client cleared the table either
    way.
- Not handled: applying the same file twice, on purpose or not, records the print twice. A
  new pick of a file gets new keys; nothing identifies a print across picks.

## 4. Open questions

Each with the answer this design assumes if nobody objects.

1. **Dry run on by default?** Default: yes (see step 1).
2. **Export archived spools?** Default: yes, as in the classic client and the server's default,
   since an export is most often a backup. A checkbox to leave them out would be one line.
3. **PrusaSlicer 3MF files in the matcher?** Default: not now. The classic client supports
   Bambu/Orca only, and so will the port; the error message says so.

## 4. SimplyPrint export (#312)

`GET /export/simplyprint` is a fourth export, separate from the three above: a JSON array of
flat rows in the format SimplyPrint's Filament Manager imports, for active spools only. The
mapping lives in `spoolman/export_simplyprint.py` as a pure function over the API's `Spool`, so
`remaining_weight` is the API's own figure. It is a download, not a round trip, and the import
endpoints do not read it. The user-facing description is in [`../simplyprint.md`](../simplyprint.md).
