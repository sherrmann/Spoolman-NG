# Spoolman NG

Read [CONTRIBUTING.md](CONTRIBUTING.md) and the relevant parts of [TESTING_STRATEGY.md](TESTING_STRATEGY.md). Follow [CLAUDE.md](CLAUDE.md) for attribution and review cadence. The lead reviews the diff and verifies the CI evidence personally, running local checks only as described below.

## Plan and track the work

- Check status, open PRs, issues, remotes and recent CI before starting. Pass `-R sherrmann/Spoolman-NG` to `gh` commands that support it. Target `master`. Treat `Donkie/Spoolman` as read-only unless separately authorized. Catalog records belong in `sherrmann/SpoolmanDB`.
- Search for an existing issue first. Record the failing example, expected result and remaining acceptance check. Link the PR. Close only when the stated outcome is verified or record the actual reason for closing. Track Classic retirement in [#545](https://github.com/sherrmann/Spoolman-NG/issues/545). Pilot Svelte, change the default and remove Classic in separate steps.
- For an upstream issue, put a plain line such as `Upstream: https://github.com/Donkie/Spoolman/issues/1353` in the fork issue body. Follow the contribution guide for commit trailers. Regenerate the ledger through its workflow.
- Keep issues, PRs and commits short. Omit tooling attribution, work diaries, private host details and real inventory. Follow [SECURITY.md](SECURITY.md) for vulnerabilities.

## Work in parallel without losing ownership

- Split independent research, reproduction, implementation and review. Assign disjoint files, a clear result and a test to each writer. Keep shared contracts, sequencing and final review with the lead. Get independent review for migrations, auth, inventory accounting and deployment changes.
- Use focused branches, worktrees and environments where justified. Track purpose, owner and cleanup trigger. A pending PR may need a branch long after its build and checkout can go.
- Review resources hourly and after merges, test batches, failures and handoffs. Check disk headroom during large jobs. Check shared links, active users and uncommitted changes before cleanup. Remove obsolete resources you own. Preserve unique work. Recheck the final diff for unrelated formatter, line-ending and generated locale changes.
- Isolate databases, ports, volumes, image tags and test output. Serialize jobs sharing them. In particular, `uv run poe itest` reuses tags and runs Compose with `down -v`. Use a disposable test environment.

## Verify once, at the right level

[CI](.github/workflows/ci.yml) owns the full suites. Keep the existing pre-commit hooks. Do not add a second pre-push gate or run the CI matrix locally by default. See [#357](https://github.com/sherrmann/Spoolman-NG/issues/357).

- **Local feedback.** Reproduce a bug and run the smallest test that demonstrates the fix. Inspect the diff. Check documentation links and examples. Exercise changed installation commands in a disposable environment.
- **CI evidence.** Check the run for the exact PR head and base, then check the merged revision. Use job results and artifacts for lint, types, unit and browser suites, Docker, QEMU and packaging. Check which jobs actually ran. A skipped job provides no evidence.
- **Fill gaps.** Run only the missing scenario or failing case locally when CI lacks coverage, is unavailable or needs diagnosis. Reuse evidence across agents. For an infrastructure failure, retry the affected job. Preserve the first failure and disclose unresolved gaps.

| Change | Evidence to check |
|---|---|
| Runtime or packaging | Fresh Docker image, non-root startup and amd64, ARM64 and ARMv7 jobs. QEMU boots SQLite and probes `/api/v1/health`. For ARM-sensitive changes, exercise the feature under emulation or on hardware too. |
| API, storage or migrations | Docker integration results on SQLite, PostgreSQL, MariaDB and CockroachDB. Check the tester exit code. Preserve `/api/v1`, exact 64-bit IDs and linear Alembic history. Test populated upgrades and rollback or restore. For writes cover cancellation, retries, stale edits and partial failure. |
| Proxy, auth or installation | Use the relevant [scenario](tests_scenarios/README.md) or [deployment suite](tests_deployment/README.md). Check that cached images match the candidate before running a scenario such as `uv run poe scenario test postgres-auth-nginx-subpath` or `uv run poe scenario test armv7-sqlite`. |

Never use production as a test fixture. Record physical [device checks](docs/device-testing-list.md) separately from emulation.

## Check the rendered UI

- Exercise the built client against a disposable API. Cover both Classic and Svelte for shared behavior, including switching, saved links and subpaths. Follow the [subtree guide](docs/upstream/client-v2-fork-additions.md). Put fork tests in `tests_frontend_ng`, leave `tests_frontend_v2` vendored.
- Use CI Playwright results first. For Svelte diagnosis, set `SPOOLMAN_BASE_URL` and pass a specific spec to `npm --prefix tests_frontend_ng test -- --project=chromium`. Use `--project=mobile` for `tests/mobile/`. For Classic pass the spec to `npm --prefix client run test:e2e`. Use isolated servers for each auth mode. Use `npm --prefix client_v2 run audit:a11y` for accessibility gaps.
- Reuse `expectCleanLayout` and `expectInViewport` from [layout.ts](tests_frontend_ng/tests/mobile/layout.ts). Check 320 px, a typical phone, both sides of the affected breakpoint and desktop. Try long names, RTL, both themes and empty and populated states. Tap or click controls, tab through dialogs and verify focus, scrolling, clipping and overlap. Inspect representative screenshots. Include Firefox and WebKit for layout-sensitive changes.
- Edit `client/public/locales/en/common.json` for Classic and `client_v2/locales-ng/en.json` for fork Svelte strings. Run `node scripts/build_ng_messages.mjs` to validate and format the Svelte fork catalogues. Check CI translation validation and verify fallback. Review the locale diff. Keep a few useful before/after examples and separate style preferences from broken interactions.

## Merge, deploy and release

When working for the owner of `sherrmann/Spoolman-NG`, you may manage issues, PRs and branches, merge changes, deploy or roll back the owner's private installation, and publish releases within the requested task. This authorization does not extend to upstream, other repositories or other installations. Planning and review alone do not trigger a deployment or release.

Before deploying, check for an active rollout, verify a usable database backup and retain the current image digest for rollback. Use the established workflow. Keep credentials, private endpoints, backup locations and inventory counts out of public artifacts.

1. Inspect the final diff, reviews and checks on the exact PR head. Merge only that SHA. A merge to `master` can deploy `edge`. Complete deployment preflight before a merge that triggers deployment. Verify the combined revision and deployment job.
2. For an authorized release, dispatch [trigger-release](.github/workflows/trigger-release.yml) once from verified `master`. Follow the tag run. Check the published ZIP and APK hashes, both clients in the ZIP, GHCR and Docker Hub versions and architectures, Helm chart and Home Assistant add-on.
3. Check the automatically dispatched [deployment harness](.github/workflows/deployment-harness.yml) for the tag. Run [companion smoke](.github/workflows/companion-smoke.yml) if the same release lacks a result. Confirm the live revision, image digest, API version, health, auth, database integrity, both clients and the default in a fresh browser. Preserve saved preferences. If a check fails, keep the first failure evidence and investigate before retrying. Report what shipped, evidence and open risks.
