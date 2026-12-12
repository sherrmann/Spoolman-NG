# Installation & Configuration

> **Prefer the [interactive setup guide](https://sherrmann.github.io/Spoolman-NG/install/)?** Answer a few
> questions and it assembles your exact steps and config files for your platform, database, proxy and
> Klipper setup. This page is the complete reference behind it — the snippets the guide generates are
> single-sourced with the blocks below (`guide/fragments/`, enforced by CI drift tests).

> Migrating from original Spoolman (Donkie/Spoolman ≤ 0.23.1)? Spoolman NG is a
> drop-in replacement: point it at your existing database (or data directory)
> and it will migrate the schema automatically on startup. **Back up your
> database first.**

## Docker (recommended; the only supported option on Windows/macOS)

```yaml
services:
  spoolman:
    image: ghcr.io/sherrmann/spoolman-ng:latest # or cookiemonster95/spoolman-ng:latest on Docker Hub
    restart: unless-stopped
    volumes:
      # Mount the host directory "./data" into the container, keeping your
      # database outside the container lifecycle:
      - ./data:/home/app/.local/share/spoolman
    ports:
      - "7912:8000"
    environment:
      - TZ=Europe/Stockholm # timezone, used for timestamps in the UI/API
      # - PUID=1000         # user id that owns the data volume
      # - PGID=1000         # group id that owns the data volume
```

Start it with `docker compose up -d` and open `http://localhost:7912`.

Image tags: `:latest` (newest release), `:YYYY.M.PATCH` (pinned release,
e.g. `:2026.6.1`), `:edge` (latest master build), `:sha-<commit>`. Architectures:
`amd64`, `arm64`, `armv7` — all with NFC support included.

<a id="one-click-catalogs-zeabur-unraid-casaosbigbear"></a>

### Deployment templates and catalog status

These templates install the same image from this repository. The links
below work without a marketplace listing.

- **Zeabur** — [SQLite or PostgreSQL templates](../integrations/zeabur/README.md)
  enable a generated API token from first startup. For Klipper, follow the
  instructions for a private relay on the Moonraker host.
  [Marketplace publication](https://github.com/sherrmann/Spoolman-NG/issues/335) is pending.
- **Unraid** — [manual Docker Manager template](../integrations/unraid/README.md)
  with an appdata path and `PUID`/`PGID` 99/100.
  [Community Apps registration](https://github.com/sherrmann/Spoolman-NG/issues/336) is pending.
- **CasaOS / ZimaOS** — the original BigBear catalogs are offline.
  [Install with Compose](../integrations/bigbear/README.md) to retain their app data layout.

### Rootless Podman (Fedora / SELinux)

Under **rootless Podman**, the bind-mounted data directory is remapped through
Podman's user namespace, so it is not owned by the container's UID 1000 — and on
SELinux systems (Fedora, RHEL) the container is additionally denied access unless
the volume is relabelled. Spoolman then crash-loops with *"Data directory is not
writable"* / *"cannot read directory … Permission denied"*. This is fixed
host-side, not in the image:

- **SELinux relabel** — add `:Z` (private) to the bind mount so Podman relabels
  it for the container: `- ./data:/home/app/.local/share/spoolman:Z`.
- **User-namespace mapping** — run with `--userns=keep-id` (maps the container's
  UID 1000 to your host user), **or** set `PUID`/`PGID` to the host owner of
  `./data`, **or** `chown` the directory to the namespaced UID.

With `podman-compose`, keep the `:Z` suffix on the `volumes:` entry and add
`userns_mode: keep-id` to the service.

## Native install (Linux)

One line fetches the latest release and runs the installer (sets up
[uv](https://docs.astral.sh/uv/), the Python environment, and an optional
systemd service):

```bash
curl -fsSL https://github.com/sherrmann/Spoolman-NG/releases/latest/download/spoolman.zip -o spoolman.zip \
  && unzip spoolman.zip -d ~/Spoolman && cd ~/Spoolman && bash ./scripts/install.sh
```

The installer creates `.env` from `.env.example`, which sets the port to
**7912** — the UI then runs on `http://<host>:7912`. All configuration lives in
that `.env` file (see the reference below). The database is stored in a
separate data directory, so updates never touch it.

The native install omits the optional **NFC** (USB reader) feature by default;
add it with `uv sync --extra nfc`. For reader hardware, USB pass-through, udev
rules, the `SPOOLMAN_NFC_*` variables, and the browser Web NFC (HTTPS/Android)
requirements, see the [NFC guide](nfc.md).

### Install via KIAUH (Klipper users)

If you set up your printer with [KIAUH](https://github.com/dw-0/kiauh) v6, you
can install Spoolman NG from its menu instead of running the one-liner
yourself. KIAUH v5's built-in Spoolman installer became a community-extension
slot in v6 — our extension fills it. One line adds it to a KIAUH clone at
`~/kiauh`:

```bash
curl -fsSL https://raw.githubusercontent.com/sherrmann/Spoolman-NG/master/integrations/kiauh/install-extension.sh | bash
```

Then start KIAUH and pick **[E]xtensions → Spoolman NG (native install)**. The
extension performs exactly the native install described above (same
`~/Spoolman` directory, same `Spoolman` service) and additionally offers to
register the Moonraker `[update_manager Spoolman]` recipe below, the
`[spoolman]` filament-tracking section, and the `moonraker.asvc` entry — so a
fresh Klipper setup needs no manual config edits at all. Details and update or
remove options: [integrations/kiauh](../integrations/kiauh/README.md).

### Updating a native install

```bash
cd ~/Spoolman && bash scripts/update.sh          # to the latest release
bash scripts/update.sh --tag v2026.7.12          # to (or back to) a specific one
```

The updater overlays the new release onto the install (`.env`, `.venv` and the
local `uv/` toolchain are preserved), re-syncs Python dependencies (keeping the
NFC extra if present), and restarts the `Spoolman` systemd service when one is
installed. Klipper users can have Moonraker do this automatically instead:

#### From the web UI

When the daily update check finds a newer release, the version indicator in the
header shows **update available** — clicking it (or the button on the update
notification) opens a dialog with a one-click **Update now** button on native
installs. It runs the same `scripts/update.sh` in the background; under systemd
the service restarts itself, otherwise restart Spoolman manually once it
finishes.

Because triggering the updater from a browser is remote code execution by
design, it is off by default on an open instance:

- With authentication configured (`SPOOLMAN_API_TOKEN` or user accounts), the
  button is **admin-only**.
- With **no** authentication configured, the button stays disabled unless you
  set `SPOOLMAN_ALLOW_UI_UPDATE=TRUE` — an open LAN instance must not expose a
  code-swap endpoint out of the box.

Docker and Home Assistant add-on installs don't get a self-update button (they
update through their own tooling); the dialog shows the right steps for each
instead.

### One-click updates from Moonraker (Klipper users)

Two steps. First allow Moonraker to restart the service by adding `Spoolman` on
its own line at the bottom of `~/printer_data/moonraker.asvc`. Then add this to
`moonraker.conf` (adjust `path` to your install directory):

```ini
[update_manager Spoolman]
type: zip
channel: stable
repo: sherrmann/Spoolman-NG
path: ~/Spoolman
virtualenv: .venv
requirements: requirements.txt
persistent_files:
  .env
  uv
managed_services: Spoolman
```

Spoolman NG then appears in Mainsail/Fluidd's update list. On each update
Moonraker downloads the new release zip, extracts it over the install,
reinstalls changed Python dependencies into `.venv`, and restarts the
`Spoolman` service. Notes:

- The section name is capital-S **Spoolman**, matching the systemd unit the
  installer creates and the `moonraker.asvc` entry.
- `.venv` is preserved automatically (Moonraker keeps a `virtualenv` that lives
  inside `path`); `.env` and the installer's local `uv/` toolchain need the
  explicit `persistent_files` entries. Everything else is replaced on update.
- Do **not** use `type: web` — Moonraker's web updater is for static front-ends
  (Mainsail/Fluidd themselves): it deletes everything not in `persistent_files`
  (including `.venv`), never reinstalls dependencies, and never restarts the
  service.
- The recipe needs a release that ships `requirements.txt` at the zip root
  (releases after 2026-07-19). Moonraker checks the file exists at startup, so
  on an older install re-run the install one-liner once (with `unzip -o`)
  before adding the stanza.

**Migrating an existing native install** (set up before 2026-07-19): older
releases shipped a `release_info.json` whose project name does not match the
GitHub repository, and Moonraker trusts that file over your configured `repo:`
— update checks fail until it is corrected. Fix it once, then restart Moonraker:

```bash
sed -i 's/"Spoolman NG"/"Spoolman-NG"/' ~/Spoolman/release_info.json
sudo systemctl restart moonraker
```

(Re-downloading the latest zip over the install fixes it too.)

## Kubernetes (Helm chart)

An official chart is published with every release as an OCI artifact:

```bash
helm install spoolman oci://ghcr.io/sherrmann/charts/spoolman-ng
```

Defaults: one replica (the bundled SQLite database is single-writer — scale the
database via `SPOOLMAN_DB_*`, not the web process), a 1 Gi PVC for the data
directory, health probes on `/api/v1/health`, and a non-root security context.
Common values:

```yaml
env:                       # any SPOOLMAN_* variable from the reference below
  SPOOLMAN_DB_TYPE: postgres
  SPOOLMAN_DB_HOST: my-postgres
dbPasswordSecret:          # mounts the secret key as a file (SPOOLMAN_DB_PASSWORD_FILE)
  name: my-db-secret
  key: password
ingress:
  enabled: true
  hosts:
    - host: spoolman.example.com
      paths: [{ path: /, pathType: Prefix }]
persistence:
  size: 1Gi                # or existingClaim: my-pvc
```

For sub-path serving behind a shared ingress, set `env.SPOOLMAN_BASE_PATH` and
`probes.path` together (e.g. `/spoolman` and `/spoolman/api/v1/health`).

### Third-party charts & NAS catalogs (TrueCharts, TrueNAS SCALE, …)

On Kubernetes, the [TrueCharts Spoolman chart](https://truecharts.org/charts/stable/spoolman/)
and other charts that use the upstream image can point their image repository at
`ghcr.io/sherrmann/spoolman-ng`. Set the tag to `latest` or pin a `YYYY.M.PATCH`
release. The container still uses port `8000`, data under
`/home/app/.local/share/spoolman`, `SPOOLMAN_*` environment variables and the
`/api/v1/health` probe. Back up an upstream database before its first start
with Spoolman NG so you can roll back the automatic migration.

TrueNAS SCALE 24.10 and later use Docker for Apps. On those versions, use
**Apps → Discover → Custom App** with the same image and container settings,
or choose **Install via YAML** with the Compose example above. See the
[TrueNAS Apps guide](https://www.truenas.com/docs/scale/apps/appsscreens/).

## Reverse proxies & networking

Common reasons to put a proxy in front of Spoolman: HTTPS (required for the
browser NFC scanner), SSO at the edge, or serving it under a sub-path next to
other services. Two Spoolman specifics to get right:

- **WebSockets**: live updates (and Moonraker's connection) run over WS under
  `/api/v1/…` — a proxy without upgrade handling serves the UI fine while live
  updates silently die.
- **Sub-paths**: set `SPOOLMAN_BASE_PATH` (e.g. `/spoolman`) — the client, PWA
  manifest and service worker are all base-path aware.

**Caddy** (automatic TLS, WS works out of the box):

```caddy
spoolman.example.com {
    reverse_proxy localhost:7912
}
```

**nginx** (the `Upgrade`/`Connection` headers are the part people miss):

```nginx
location / {
    proxy_pass http://127.0.0.1:7912;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;      # WebSocket live updates
    proxy_set_header Connection "upgrade";
}
```

**Caddy or nginx under a sub-path**, next to other services on the same host. Set
`SPOOLMAN_BASE_PATH=/spoolman` on Spoolman and pass the path through **unchanged**:
Spoolman serves everything under `/spoolman/` itself, so a proxy that strips the prefix
(Caddy's `handle_path`, or nginx's `proxy_pass` with a path such as `http://127.0.0.1:7912/`)
gets a 404 for every request. Both snippets below were checked with real Caddy and nginx,
including live updates over WebSocket.

```caddy
example.com {
    redir /spoolman /spoolman/
    handle /spoolman/* {
        reverse_proxy localhost:7912
    }
}
```

```nginx
location /spoolman/ {
    proxy_pass http://127.0.0.1:7912;       # no path after the port: Spoolman needs /spoolman kept
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;      # WebSocket live updates
    proxy_set_header Connection "upgrade";
}
```

nginx answers `/spoolman` (no slash) with a redirect to `/spoolman/` on its own; the Caddy
`redir` line does the same there.

**Traefik** (docker-compose labels; sub-path variant):

```yaml
services:
  spoolman:
    image: ghcr.io/sherrmann/spoolman-ng:latest
    environment:
      - SPOOLMAN_BASE_PATH=/spoolman
    labels:
      - traefik.enable=true
      - traefik.http.routers.spoolman.rule=PathPrefix(`/spoolman`)
      - traefik.http.services.spoolman.loadbalancer.server.port=8000
```

(Traefik proxies WebSockets natively — no extra config. For a dedicated
hostname, use a ``Host(`spoolman.example.com`)`` rule and drop the base path.)

**Auth at the proxy**: forward-auth/SSO layers (Authelia, OAuth2 Proxy, basic
auth) work in front of Spoolman — but Klipper printers talk to Spoolman through
Moonraker, which cannot authenticate (see
[Security & exposure](../README.md#security--exposure)): keep an unauthenticated
path for printer traffic (LAN bypass rule or a separate internal port).

**IPv6**: the default `SPOOLMAN_HOST=0.0.0.0` binds IPv4 only; set
`SPOOLMAN_HOST=::` for a dual-stack listener.

**Rootless Podman (quadlet)**: instead of compose, a systemd
`~/.config/containers/systemd/spoolman.container` unit:

```ini
[Container]
Image=ghcr.io/sherrmann/spoolman-ng:latest
PublishPort=7912:8000
Volume=%h/spoolman-data:/home/app/.local/share/spoolman:Z
Environment=TZ=Europe/Stockholm

[Install]
WantedBy=default.target
```

Then `systemctl --user daemon-reload && systemctl --user start spoolman`. The
`:Z` relabel and user-namespace notes from
[Rootless Podman](#rootless-podman-fedora--selinux) above apply.

## Connecting your printers (Moonraker clients)

Install the Spoolman **server once**. Each printer is a **client** — it does
**not** need its own Spoolman install, only a few lines in its `moonraker.conf`
pointing at the shared server:

```ini
[spoolman]
server: http://<spoolman-host>:7912
# sync_rate: 5
```

Restart Moonraker and the printer reports filament usage to that one Spoolman
instance; repeat the stanza on every printer. Note this is **not** the same as
the `[update_manager Spoolman]` block above — that one only auto-updates the
Spoolman software from Mainsail/Fluidd, whereas `[spoolman]` is what actually
wires a printer into filament tracking. See the
[Moonraker `[spoolman]` documentation](https://moonraker.readthedocs.io/en/latest/configuration/#spoolman)
for all options.

## Environment variable reference

Every variable is optional unless noted. In Docker, set them under
`environment:`; in a native install, put them in `.env`.

### Database

| Variable | Default | Description |
|---|---|---|
| `SPOOLMAN_DB_TYPE` | `sqlite` | One of `sqlite`, `postgres`, `mysql`, `cockroachdb`. |
| `SPOOLMAN_DB_HOST` | — | Database host (non-SQLite). |
| `SPOOLMAN_DB_PORT` | — | Database port (non-SQLite). |
| `SPOOLMAN_DB_NAME` | — | Database name (non-SQLite; must NOT be set for SQLite). |
| `SPOOLMAN_DB_USERNAME` | — | Database username. |
| `SPOOLMAN_DB_PASSWORD` | — | Database password. |
| `SPOOLMAN_DB_PASSWORD_FILE` | — | Path to a file containing the password (e.g. a Docker secret); alternative to `SPOOLMAN_DB_PASSWORD`. |
| `SPOOLMAN_DB_QUERY` | — | Extra connection query parameters, e.g. `unix_socket=/path/to/mysql.sock`. |
| `SPOOLMAN_DB_SCHEMA` | — | PostgreSQL/CockroachDB only: schema (search_path) to place Spoolman's tables in on a shared database (e.g. Supabase). Created automatically if missing. Ignored, with a warning, for MySQL/SQLite. |

With SQLite (the default), the database file is `spoolman.db` inside the data
directory. Schema migrations run automatically on every startup, for all
database types.

### Server & paths

| Variable | Default | Description |
|---|---|---|
| `SPOOLMAN_HOST` | `0.0.0.0` | Interface to listen on. |
| `SPOOLMAN_PORT` | `8000` | Port to listen on. Note: the Docker image listens on 8000 (map it with `ports:`), while the native installer's generated `.env` sets 7912. |
| `SPOOLMAN_BASE_PATH` | — | Serve Spoolman under a sub-path, e.g. `/spoolman` for `myhost.com/spoolman`. The web client, PWA manifest, and service worker are all base-path aware. |
| `SPOOLMAN_HA_INGRESS` | `FALSE` | Home Assistant add-on only — set by the add-on's run script, leave unset everywhere else. Renders the web UI per-request for HA's rotating ingress session path (taken from the validated `X-Ingress-Path` header) so the UI works embedded in the HA sidebar. Requests without the header (the direct host port) are served exactly as without the flag; the service worker/PWA stays on the direct origin only, since no SW scope can follow a rotating path. Ingress users who print QR labels should set the `base_url` web setting to a direct URL — the ingress path is per-session and useless on a printed label. |
| `SPOOLMAN_LEGACY_CLIENT` | `TRUE` | Which web client new visitors get: `TRUE` for the classic React client, `FALSE` for the newer Svelte one. Both ship in the Docker image and in the release zip. The React client still covers far more of the app, so it is the default here; upstream Spoolman uses the same variable with the same meaning but the opposite default. Unless the switcher below is off, this is only the starting point — a visitor who picks the other client keeps it. |
| `SPOOLMAN_UI_SWITCHER` | `TRUE` | Whether visitors can switch between the two web clients from inside the UI. The choice is stored in a cookie, so it is per browser rather than per instance, and every URL (including printed QR labels) stays the same either way. Set to `FALSE` to hide the control and put everyone back on the `SPOOLMAN_LEGACY_CLIENT` choice, ignoring any cookie already stored. Has no effect on a checkout that built only one of the two clients. |
| `SPOOLMAN_DIR_DATA` | `~/.local/share/spoolman` | Data directory (SQLite DB lives here). |
| `SPOOLMAN_DIR_BACKUPS` | `<data dir>/backups` | Where SQLite backups are written. |
| `SPOOLMAN_DIR_LOGS` | `<data dir>` | Log directory. |
| `SPOOLMAN_FILE_LOGGING` | `TRUE` | Set to `FALSE` to disable rotating `spoolman.log` while keeping console output. The data directory must remain writable. A native self-update still records its separate `update.log` when requested. |
| `SPOOLMAN_LOGGING_LEVEL` | `INFO` | `DEBUG`, `INFO`, `WARNING`, `ERROR`, or `CRITICAL`. |
| `PUID` / `PGID` | `1000` | Docker only: uid/gid of the in-container user that owns the data volume. Applied only when the container starts as root; under `--user`/`runAsNonRoot` they are ignored with a logged notice — pick the uid/gid via `--user` (or `securityContext`) instead, and make sure the data dir is writable by that uid (or point `SPOOLMAN_DIR_DATA` at one that is). |

### Features

| Variable | Default | Description |
|---|---|---|
| `SPOOLMAN_METRICS_ENABLED` | `FALSE` | Expose Prometheus metrics at `/metrics` — see [monitoring.md](monitoring.md). |
| `SPOOLMAN_SERVER_TIMING` | `FALSE` | Add a `Server-Timing` header to responses — see [Request timing](monitoring.md#request-timing). |
| `SPOOLMAN_SLOW_REQUEST_MS` | unset | Log a warning for requests that take at least this many milliseconds to start responding (`0` logs every request); unset turns it off — see [Request timing](monitoring.md#request-timing). |
| `SPOOLMAN_AUTOMATIC_BACKUP` | `TRUE` | Nightly SQLite backup at midnight; the 5 most recent backups are kept in the backups directory. |
| `EXTERNAL_DB_URL` | `https://sherrmann.github.io/SpoolmanDB/` | Source of the community filament catalog ([SpoolmanDB](https://github.com/sherrmann/SpoolmanDB)). Set to an empty string to disable syncing. |
| `EXTERNAL_DB_SYNC_INTERVAL` | `3600` | Catalog sync interval in seconds; `0` syncs only at startup. |

### AI

Every AI feature is off by default and stays invisible until you both configure an
endpoint and enable the feature under **Settings → AI**. Spoolman never runs a model
itself. These variables override the equivalent Settings → AI fields, which are
shown locked in the UI when set. Full guide: [ai.md](ai.md).

| Variable | Default | Description |
|---|---|---|
| `SPOOLMAN_AI_BASE_URL` | — | OpenAI-compatible endpoint, e.g. `http://gaming-pc:11434/v1` for Ollama. |
| `SPOOLMAN_AI_API_KEY` | — | Bearer token for that endpoint (Ollama and LM Studio need none). Write-only: no endpoint ever returns it. |
| `SPOOLMAN_AI_MODEL` | — | Model used for chat, tool calling and natural-language search. |
| `SPOOLMAN_AI_VISION_MODEL` | — | Model used for photo intake; falls back to the chat model. |
| `SPOOLMAN_AI_STT_BASE_URL` | — | Speech-to-text endpoint for voice input, e.g. `http://whisper:8000/v1`. Separate from the chat endpoint. |
| `SPOOLMAN_AI_STT_API_KEY` | — | Bearer token for the transcription endpoint. Write-only, like the chat key. |
| `SPOOLMAN_AI_STT_MODEL` | — | Transcription model, e.g. `whisper-1`. |

### Security-relevant

| Variable | Default | Description |
|---|---|---|
| `SPOOLMAN_API_TOKEN` | — | When set, all `/api/v1` requests require `Authorization: Bearer <token>` (websockets use a `?token=` query parameter, which Spoolman redacts from its own logs though a reverse proxy's access log will still record it unless configured not to log query strings), except `GET /api/v1/health` and the OpenAPI docs. `/metrics` and the web assets are not gated. A single shared machine secret; for per-user logins use accounts (below). See [Security & exposure](../README.md#security--exposure). |
| `SPOOLMAN_AUTH_SECRET` | — | Optional signing key for user-account login tokens (below). When set (or when `SPOOLMAN_API_TOKEN` is set), logins survive restarts; otherwise a fresh key is generated per process and users log in again after a restart. Never written to disk. |
| `SPOOLMAN_DEBUG_MODE` | `FALSE` | Relaxes CORS to all origins, and disables the origin-trust guard below. Never enable in production. |
| `SPOOLMAN_CORS_ORIGIN` | — | Comma-separated allowed CORS origins (or `*`). Also declares which origins the CSRF/websocket origin-trust guard trusts in addition to the instance's own — unset means "same-origin only", `*` disables the guard entirely. See `spoolman/security.py`. |
| `SPOOLMAN_ALLOWED_HOSTS` | — | Comma-separated hostnames (leading `*.` for subdomains) this instance answers to. Enables the DNS-rebinding `Host`-header guard, off by default; see [Security & exposure](../README.md#security--exposure). |

### Authentication & user accounts

Authentication is **opt-in**; by default there is none, exactly as before. Two
mechanisms are available and can be combined:

- **Shared machine token** — set `SPOOLMAN_API_TOKEN` (above). Best for
  integrations (Moonraker, OctoPrint) that send a fixed bearer header.
- **User accounts** — create accounts under **Settings → Users**. The first
  account is always an administrator; further users can be **administrators**
  (full access) or **read-only** (may view inventory and manage their own passkeys).
  Once any account exists, the web UI requires login. Accounts are optional and
  independent of the machine token, which keeps working as a never-expiring
  key for machine clients.

Passwords are stored only as salted `scrypt` hashes. For stronger or federated
control (SSO/OIDC), place Spoolman behind a reverse proxy — see the
[Security & exposure](../README.md#security--exposure) section of the README
before exposing it beyond a trusted network.

### Passkeys for built-in accounts

Sign in with your password, open **Settings → Users → My passkeys** in Classic or
the New client, enter a recognizable name and choose **Add passkey**. Complete
the browser's verification prompt. After logging out, choose **Sign in with a
passkey**. An account can have several passkeys. Administrators and read-only
users can list, rename and delete their own credentials across enrollment origins. Deleting a credential
prevents future sign-ins with it. Sessions already issued follow the usual
account token lifetime. Keep your password for recovery.

Use the same HTTPS hostname and port to enroll and sign in. Local testing also
works on `http://localhost`. The browser needs the WebAuthn JSON methods and a
credential provider capable of storing a discoverable key and verifying the
user. After upgrading an existing installation, sign in again to manage passkeys.
On a plain HTTP LAN address, an IP address or an older browser, use the
existing password flow. The RP ID is the hostname, independent of
`SPOOLMAN_BASE_PATH`. Spoolman binds each credential to its exact enrollment
origin, including any nondefault port.

A TLS proxy should preserve the external `Host` header. If it rewrites Host,
set `SPOOLMAN_WEBAUTHN_ORIGIN` to the external origin, for example
`https://spools.example.org:8443`. Reverse proxies must also allow the normal
same-origin API requests through Spoolman's host and origin checks. The RP
accepts same-origin ceremonies and rejects cross-origin frames. Registration and login challenges
expire after two minutes and are consumed once. The shipped single-process
server holds challenges in memory. Both steps of a ceremony must reach that
process. Interchangeable replicas would need a shared, atomic challenge store,
a common session-signing secret and coordinated updates to the in-memory
account roles and handles after account changes.

Python 3.10 uses Yubico `fido2` 2.2.1. The current lock selects 2.3.0 on
Python 3.11 and later, including the Python 3.14 Debian images for amd64, arm64
and ARMv7. Both are pure Python wheels and use the image's existing
`cryptography` dependency. The server calls the library's registration and
assertion verifiers and stores the public credential data. The user's
private key stays with their credential provider.
[Yubico server API](https://developers.yubico.com/python-fido2/API_Documentation/autoapi/fido2/server/index.html) ·
[WebAuthn registration and authentication](https://www.w3.org/TR/webauthn-3/#sctn-rp-operations)

## Backups & upgrades

- SQLite: automatic nightly backups (see `SPOOLMAN_AUTOMATIC_BACKUP` above);
  for external databases use your database's own backup tooling.
- Upgrades apply database migrations automatically on startup. Take a backup
  before upgrading so you can roll back.
- To restore a SQLite backup, stop Spoolman, replace `spoolman.db` in the data
  directory with the backup file, and start again.

### Migrating between native and Docker

Your data lives in one place regardless of install method, so switching is just
a matter of moving the data directory:

- **Native → Docker**: copy the contents of the native data directory
  (`SPOOLMAN_DIR_DATA`, default `~/.local/share/spoolman`, including
  `spoolman.db`) into the host folder you bind-mount in Docker (the `./data` in
  the compose example).
- **Docker → native**: copy the bind-mounted `./data` folder's contents into the
  native `SPOOLMAN_DIR_DATA`.

Stop Spoolman on both sides first, and copy the whole directory (database plus
`backups/`). Migrations run automatically on the next start if the schema
differs.

## Uninstalling

**Docker:** `docker compose down` (add `-v` only if the database lives in a named
volume you also want removed), then delete the bind-mounted `./data` directory
and the compose file.

**Native / systemd:** the installer can register an enabled, auto-restarting
systemd service, so removing it takes a few steps:

```bash
# Stop and disable the service, then remove its unit file
sudo systemctl disable --now Spoolman.service
sudo rm /etc/systemd/system/Spoolman.service
sudo systemctl daemon-reload

# Remove the install directory (virtual environment + code) and the data
rm -rf ~/Spoolman
rm -rf ~/.local/share/spoolman   # or your SPOOLMAN_DIR_DATA — this is your database, back it up first
```

If you used a custom `SPOOLMAN_DIR_DATA` or `SPOOLMAN_DIR_BACKUPS`, remove those
paths instead. Back up the database first if you might want it later.

## QR codes & scanning

Spoolman's label printer and in-app scanner use a small `WEB+SPOOLMAN:` URI
scheme (the scanner also reads the equivalent deep-link URLs and, since they are
just text, common 2D symbologies — QR, Data Matrix, Aztec, PDF417):

| Payload | Meaning |
|---|---|
| `WEB+SPOOLMAN:S-<id>` | A spool, by id. |
| `WEB+SPOOLMAN:F-<id>` | A filament, by id. |
| `WEB+SPOOLMAN:L-<id>` | A location, by id. |
| `WEB+SPOOLMAN:CLEAR` | **Reserved** "clear the active spool" sentinel. |

`WEB+SPOOLMAN:CLEAR` is a documented convention for third-party integrations
(e.g. a barcode scanner feeding Moonraker) to agree on one value for "unload the
active spool". Spoolman itself has no notion of an active spool — that state
belongs to consumers like Moonraker — so scanning it in the app is simply
acknowledged rather than acted on. The scanner can also read a manufacturer's
retail UPC/EAN barcode and look it up by article number.
