# Zeabur templates

[Zeabur](https://zeabur.com) is a hosting platform with one-click template
deploys. Upstream Spoolman has a community template there; these files are the
Spoolman NG equivalents, kept in-repo so the published templates can be
reviewed and updated like any other code:

- [`template.yaml`](template.yaml) — **SQLite (default)**: one service, the
  bundled SQLite database on a persistent volume mounted at
  `/home/app/.local/share/spoolman`. The right choice for almost everyone.
- [`template-postgres.yaml`](template-postgres.yaml) — **PostgreSQL variant**:
  adds a `postgres:17` service (own volume, generated password) and wires
  `SPOOLMAN_DB_*` to it automatically.

Both templates serve `ghcr.io/sherrmann/spoolman-ng:latest` on container
port 8000 and bind the requested domain. Zeabur generates a separate
[`PASSWORD` per service](https://zeabur.com/docs/en-US/deploy/config/environment-variables#special-variables).
The application uses its own generated value as `SPOOLMAN_API_TOKEN` from
first startup. Use a dedicated project without a shared variable named
`PASSWORD` that could override generation. Keep PostgreSQL private. Check the database service's Networking tab and
remove any public TCP forwarding.

Open the HTTPS domain and enter the **Spoolman API token** from the
`spoolman-ng` service's masked instructions. Treat it as a permanent admin
credential. Keep it out of URLs, screenshots, logs and source control.
Check that a token-free request to `/api/v1/spool` returns 401 and that
the same request with the token works. Health and static assets remain
public. If running an older deployment, restrict access first, set a fresh
random token in the service variables, redeploy and repeat the checks.
See [Security & exposure](../../README.md#security--exposure) and the
[environment reference](../../docs/installation.md#environment-variable-reference).

## Moonraker

[Stock Moonraker](https://moonraker.readthedocs.io/en/latest/configuration/#spoolman)
has no bearer-token setting. Keep authentication enabled on Zeabur. On
a trusted, single-user printer host you can run the supplied [Caddyfile](Caddyfile)
with Caddy 2 alongside Moonraker in the same network namespace.

1. Configure the Caddy service with `SPOOLMAN_DOMAIN` set to your exact
   Zeabur hostname (no scheme or path) and `SPOOLMAN_API_TOKEN` set to the
   generated application token. Keep these in a private service environment
   file. Restart the service after changing either value.
2. Run Caddy with the supplied configuration. It listens on IPv4 loopback
   port 7912 and adds the bearer header to selected HTTP and WebSocket
   requests over verified HTTPS. Keep the listener private. Any local process
   with access to it can read spool data and record usage. Protect access to
   Moonraker itself, including its proxy API.
3. Set the following in `moonraker.conf` and restart Moonraker.

   ```ini
   [spoolman]
   server: http://127.0.0.1:7912
   ```

4. From that host check that `curl -fsS http://127.0.0.1:7912/api/v1/spool`
   succeeds. Confirm the Spoolman connection in Moonraker before printing.
   The relay only supports spool reads, spool events and usage updates.
   Use the authenticated web UI directly for other operations.

## Deploying a template yourself

You don't need the marketplace listing — the YAML deploys straight into your
own Zeabur account:

```bash
npx zeabur@latest template deploy -f template.yaml
```

(Log in when the CLI asks, pick a project/region, done. Use
`-f template-postgres.yaml` for the PostgreSQL variant.)

## Marketplace listing

Publishing these templates to the Zeabur marketplace (one-click from
`zeabur.com/templates`, like upstream's) is tracked in
[#335](https://github.com/sherrmann/Spoolman-NG/issues/335). A maintainer can
test each YAML in a dedicated project with `template deploy`. Verify access
with and without the token, WebSocket updates, private database networking
and persistence after a restart before creating each catalog entry with
`npx zeabur@latest template create -f <file>`. Record a separate template code
for each variant. See the [Zeabur template review and update guide](https://zeabur.com/docs/en-US/template/maintain-template).

Template updates apply to new deployments. The image tag is `latest`, so a
service restart on Zeabur can pull the newest release.

## Upgrades & data

The SQLite database lives on the template's volume and survives redeploys;
schema migrations run automatically on startup, so upgrading is just
redeploying (or restarting) the service. Take a backup first for easy
rollback — nightly automatic SQLite backups are on by default, written to
`backups/` inside the same volume.
