# Interactive install guide (`guide/`)

The setup wizard published at <https://sherrmann.github.io/Spoolman-NG/install/> (issue #297):
answer a few questions — goal, platform, Klipper, database, reverse proxy, extras — and get an
ordered step list with ready-to-paste artifacts (docker-compose.yml, `.env`, Helm values.yaml,
moonraker.conf stanzas, proxy config), including the conditional rules static docs can't enforce
(e.g. Klipper + API token → the token is dropped with a warning, #268).

A standalone npm/Vite/React project — deliberately **not** sharing the `client/` toolchain
(no refine/antd). All logic is framework-free under `src/model/`; the UI is a thin render of
`buildPlan(config)`.

The answers are also kept in the address bar (`src/urlState.ts`, #344), so a filled-in guide can
be shared as a support link, e.g. `…/install/?db=postgres&klipper=1`. Only answers that differ
from the defaults appear. A link's free-text answers (sub-path, timezone) are only accepted if they
use the characters those answers can contain, since they end up in pasted config files.
Use **Download all files (.zip)** to save the generated configuration files together. Printing
the page keeps the step list, notes and configuration examples.

## Commands

```bash
npm ci               # install
npm run dev          # local dev server
npm test             # unit + snapshot + drift tests (vitest)
npm run build        # typecheck + production build to dist/
npm run render-matrix -- --out .matrix   # write every preset's artifacts for external validation
npm run check-doc-blocks # validate the config blocks in README.md and docs/ with docker, helm, nginx, caddy
```

`check-doc-blocks` (#303) checks each fenced compose, Helm values, nginx, Caddy and ini block in
`README.md` and `docs/*.md` with the real tool, including the blocks no fragment covers. A tool
that is not installed fails the run; add `-- --skip-missing` to check what you can locally.

CI (`guide-tests` job in `.github/workflows/ci.yml`) runs lint/typecheck/tests/build, then
validates the rendered preset matrix with the real tools: `docker compose config` on every
generated compose file and `helm template charts/spoolman-ng` on every generated values.yaml.
It also runs `check-doc-blocks`.
Deployment happens in `.github/workflows/docs-site.yml`: the built `dist/` is staged into
`docs/install/` (gitignored, like the generated `docs/index.html`) and published at `/install/`.

## Single-source contract

The same snippet must never be maintained twice. Where each kind of content lives:

- **Verbatim stanzas** (`fragments/*`): the canonical copies of the snippets embedded in
  `docs/installation.md` (and `README.md` where noted) — Moonraker `[spoolman]` /
  `[update_manager Spoolman]`, the Caddy/nginx examples, the install/update one-liners, the
  `release_info.json` fix, and the Podman Quadlet. Placeholders use `{{UPPER_SNAKE}}`; rendering throws on unresolved
  or unused variables.
- **Structurally-varying artifacts** (`src/model/artifacts/`): docker-compose.yml, `.env`,
  Helm values.yaml are TypeScript generators, because their shape changes with the answers.
- **Prose**: `docs/installation.md` stays the complete human reference.

**Drift tests** (`src/drift/`) keep the three in lock-step and fail the build when one side
changes without the others:

- each fragment, rendered with its documented example values, must equal the fenced block in
  `docs/installation.md` / `README.md` located by an anchor substring;
- the default compose output must match the root `docker-compose.yml` (and the docs' quick-start
  block) semantically;
- every emitted `SPOOLMAN_*`/`PUID`/`PGID` variable must exist in `.env.example`;
- every emitted top-level Helm values key must exist in `charts/spoolman-ng/values.yaml`.

So: **edit the fragment and the doc together** (or the canonical file and the generator), run
`npm test`, and commit both sides. `tests_deployment/test_moonraker_updater.py` uses the
updater fragment directly, with separate settings for its systemd-free container. The KIAUH
extension (`integrations/kiauh/`) still defines the equivalent options in Python.

## Adding a rule or platform

1. Extend the types in `src/model/config.ts` (and `relevantQuestions` if the answer only
   matters sometimes).
2. Put config-mutating rules in `src/model/rules.ts` (`normalizeConfig`), artifact changes in
   the generator, new steps in `src/model/steps.ts`.
3. Give a new answer a query parameter in `src/urlState.ts`; its round-trip test fails until
   you do.
4. Add a focused test next to the module and, if the change creates a new output shape, a
   preset in `src/model/presets.ts` — presets feed both the snapshot suite and CI's
   compose/helm validation.
