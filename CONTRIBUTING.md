# Contributing to Spoolman NG

Thanks for helping keep Spoolman alive! Spoolman NG is a community-maintained
fork of the original [Spoolman](https://github.com/Donkie/Spoolman) by Donkie.

Upstream went dormant in early 2026, which is why this fork exists, and became
active again in July 2026. In the meantime Spoolman NG grew well past it — orders
and low stock, locations, printers, calibration, optional authentication, NFC tag
decoding, and optional AI/MCP features. The two are best understood as separate
products that deliberately stay API-compatible.

So: bug reports, features, filament data, and translations **for Spoolman NG**
belong here. If something is really an upstream bug, upstream is maintained again
and will want to hear about it.

## Development setup

The backend is Python (FastAPI, managed with [uv](https://docs.astral.sh/uv/)),
the web client is React/TypeScript in `client/` (Vite, npm).

```bash
# Backend
uv sync                       # install Python deps (add --extra nfc for NFC support)
uv run poe run                # start the API on :8000

# Client
cd client
npm ci
npm run dev                   # dev server, proxies to the backend
```

Install the git hooks once — they run the same lint/format checks as CI:

```bash
uv run lefthook install
```

## Tests

This project holds a high testing bar: changes are expected to come with
behavioral tests, and mutation-score gates guard the critical modules. See
[`TESTING_STRATEGY.md`](TESTING_STRATEGY.md) for the philosophy (test observable
contracts, not implementation) and where each kind of test lives.

```bash
uv run pytest tests/          # backend unit tests (fast, no DB)
uv run poe itest              # backend integration tests (all supported DBs, needs Docker)
cd client && npm test         # client unit/component tests (Vitest)
cd client && npm run test:e2e # browser e2e (Playwright)
```

Local-only extras (never run in CI — see `TESTING_STRATEGY.md` §8 for details):

```bash
uv run poe coverage-all             # combined backend coverage (unit + integration), 68% ratchet
uv run poe scenario test-all        # realistic deployments: DB×auth×proxy×arch (needs Docker)
uv run poe scenario chaos <name>    # kill -9 durability + DB-outage recovery contracts
uv run poe scenario load <name>     # concurrent load smoke with a p95 latency budget
cd client && npm run test:visual    # visual regression against committed local baselines
uv run poe ai-eval                  # AI tool-selection accuracy against a live endpoint (see docs/ai.md)
```

CI runs all of the above plus lint (`ruff`, `eslint`, `prettier`, `tsc`),
CodeQL, hadolint, multi-arch Docker builds, and a weekly mutation-testing run
(Stryker enforces a ≥90% mutation score on crown-jewel client modules).

None of this touches real hardware or platforms CI can't emulate — NFC
readers, label printers, non-Chromium browsers, Synology/NAS boxes, the
mobile companion app on a physical phone. See
[docs/device-testing-list.md](docs/device-testing-list.md) for what to check
by hand and on which priority tier before a release.

### Populated Home performance

Run the Chromium load probe against a disposable instance of the production
build. Use the same seeded database, subpath and machine for each comparison.
Pass the number of active spools in the fixture, excluding archived spools.

```bash
npm --prefix tests_frontend_ng run probe:load -- http://localhost:8000/perf/ react --expect-spools=8518
npm --prefix tests_frontend_ng run probe:load -- http://localhost:8000/perf/home svelte --expect-spools=8518
```

The probe takes five cold samples and reports the median. `homeReadyMs` measures
the time until the dashboard renders the expected spool count. The spool size
columns total the successful inventory responses separately from the JavaScript
sizes. Omit `--expect-spools` for the cold-load and JavaScript metrics on an
empty instance.

## UI conventions

These rules keep the client's interaction model consistent as features are added:

- **One primary action per page.** Each detail/list page has at most one
  `type="primary"` (orange) button — the single most important action. Everything
  else is a default button or lives in an overflow menu (an antd `Dropdown`
  menu-button, e.g. "Labels & Tags" / "Export").
- **Single-record actions live in modals or drawers** opened from that record's
  page (adjust, link/encode NFC tag, download swatch, calibration).
- **Batch / multi-record flows are dedicated pages** (e.g. label printing). When
  a list has a selection, its toolbar action operates on the selected rows and
  skips any in-page re-selection step; with no selection it falls back to the
  selector.
- **View-state controls are never primary buttons.** Show/Hide Archived, Clear
  Filters, Hide Columns and similar toggles use the default button style.

## Pull requests

- Target `master`. Keep PRs focused; describe the user-visible behavior change.
- If you add or change UI strings, edit the affected client's English
  catalogue. Missing translations fall back to English. See
  [Translations](#translations) for the catalogue paths and checks.
- New endpoints stay under `/api/v1` and must remain drop-in compatible with
  upstream Spoolman — integrations (Moonraker, OctoPrint, Home Assistant)
  depend on that contract.
- Database schema changes need an Alembic migration in `migrations/versions/`
  (linear history — set `down_revision` to the current head).

## Translations

- **Classic** strings live in `client/public/locales/<lang>/common.json`.
- **Svelte fork** strings live in `client_v2/locales-ng/<lang>.json`.
- **Upstream Svelte** translations arrive through the vendored Weblate catalogue
  in `client_v2/locales/`. Keep fork strings in the fork catalogue.

Add new strings to the English catalogue for each affected client. Missing
translations fall back to English. Corrections to a single string are welcome.
Preserve the message inputs and rich-text tags from the English version.

For Classic, `npm --prefix client run check-i18n` reports per-locale key coverage and advisory
per-locale signals, and **fails** the build on two things that break the UI for
exactly one language — the kind of defect nobody notices:

- a `{{variable}}` or `<tag>` dropped, renamed or mangled relative to English;
- a value shaped like a camelCase identifier where the English is real prose,
  i.e. the key name transliterated instead of the sentence translated.

Coverage below 100% is not a failure, and plural coverage is counted per
language — see
[locales/REVIEW.md](client/public/locales/REVIEW.md) for the plural rules, the
provenance of each translation layer, and what the last review found.

For the Svelte fork, run `node scripts/build_ng_messages.mjs`. It validates the
locale list, `{variable}` inputs, rich-text tags and locale-specific plural forms,
then formats the catalogues. Omit an untranslated key to use the English string.

## Filament database

The catalog of manufacturers and filaments lives in
[SpoolmanDB](https://github.com/sherrmann/SpoolmanDB) — the fork-maintained
continuation of the original database. Contribute new filaments and
manufacturers there; Spoolman NG installs sync from it by default (see
`EXTERNAL_DB_URL` in `.env.example` to point at another instance).

## Security issues

Please report vulnerabilities privately — see [SECURITY.md](SECURITY.md).

## Upstream references

When a change addresses an upstream issue, add a plain-text line to the **fork issue** body:

    Upstream: https://github.com/Donkie/Spoolman/issues/NNN

Written **unbackticked**, so GitHub cross-links it quietly upstream. `scripts/upstream_ledger.py`
reads this line from the fork issue body only — not the PR — to attribute entries in
`docs/upstream/SOLVED.md`. Adding the same line to the PR body too is encouraged (it gives you the
same organic upstream cross-link there), but it has no effect on the ledger.

When a PR ports (or deliberately skips) upstream commits, add one trailer line per commit:

    Upstream-commit: <sha> ported
    Upstream-commit: <sha> skipped — <short reason>

Exception: **generated** listings (the weekly `upstream-watch` issues) backtick upstream refs on
purpose — bulk listings must not cross-link 100 upstream threads. Only real work items link.
