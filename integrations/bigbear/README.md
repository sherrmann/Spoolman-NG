# BigBear app catalogs

The original BigBear app catalogs are offline. This directory keeps a
[`docker-compose.yml`](docker-compose.yml) for manual installs on CasaOS,
ZimaOS, and other Docker hosts using the same app data layout. See the
[maintainer's announcement](https://www.reddit.com/r/CasaOS/comments/1xokv8q/what_happened_to_bigbearcasaos_github_repository/).

- `big-bear-spoolman-ng` naming for the stack, service, and container, and a
  `/DATA/AppData/big-bear-spoolman-ng/...` data volume (the CasaOS appdata
  layout their catalogs used).
- Otherwise identical to the canonical compose example in the
  [installation guide](../../docs/installation.md#docker-recommended-the-only-supported-option-on-windowsmacos):
  `ghcr.io/sherrmann/spoolman-ng:latest`, host port 7912 → container 8000,
  data (SQLite + backups) under `/home/app/.local/share/spoolman`.

The file also works stand-alone on any Docker host (`docker compose up -d`) —
adjust the volume's host path if you're not on a `/DATA/AppData` system.

There is no active catalog submission destination. See the
[original listing request](https://github.com/sherrmann/Spoolman-NG/issues/337).
