"""Utilities for grabbing config from environment variables."""

import logging
import os
import re
import subprocess
import sys
import tempfile
from datetime import datetime
from enum import Enum
from pathlib import Path
from urllib import parse

from platformdirs import user_data_dir

logger = logging.getLogger(__name__)


class DatabaseType(Enum):
    """The database type."""

    POSTGRES = "postgres"
    MYSQL = "mysql"
    SQLITE = "sqlite"
    COCKROACHDB = "cockroachdb"

    def to_drivername(self) -> str:
        """Get the drivername for the database type.

        Returns:
            str: The drivername.

        """
        if self is DatabaseType.POSTGRES:
            return "postgresql+asyncpg"
        if self is DatabaseType.MYSQL:
            return "mysql+aiomysql"
        if self is DatabaseType.SQLITE:
            return "sqlite+aiosqlite"
        if self is DatabaseType.COCKROACHDB:
            return "cockroachdb+asyncpg"
        raise ValueError(f"Unknown database type '{self}'.")


def get_database_type() -> DatabaseType | None:
    """Get the database type from environment variables.

    Returns None if no environment variable was set for the database type.

    Returns:
        Optional[DatabaseType]: The database type.

    """
    database_type = os.getenv("SPOOLMAN_DB_TYPE")
    if database_type is None:
        return None
    if database_type == "postgres":
        return DatabaseType.POSTGRES
    if database_type == "mysql":
        return DatabaseType.MYSQL
    if database_type == "sqlite":
        return DatabaseType.SQLITE
    if database_type == "cockroachdb":
        return DatabaseType.COCKROACHDB
    raise ValueError(f"Failed to parse SPOOLMAN_DB_TYPE variable: Unknown database type '{database_type}'.")


def get_host() -> str | None:
    """Get the DB host from environment variables.

    Returns None if no environment variable was set for the host.

    Returns:
        Optional[str]: The host.

    """
    return os.getenv("SPOOLMAN_DB_HOST")


def get_port() -> int | None:
    """Get the DB port from environment variables.

    Returns None if no environment variable was set for the port.

    Returns:
        Optional[str]: The port.

    """
    port = os.getenv("SPOOLMAN_DB_PORT")
    if port is None:
        return None
    try:
        return int(port)
    except ValueError as exc:
        raise ValueError(f"Failed to parse SPOOLMAN_DB_PORT variable: {exc!s}") from exc


def get_database() -> str | None:
    """Get the DB name from environment variables.

    Returns None if no environment variable was set for the name.

    Returns:
        Optional[str]: The name.

    """
    return os.getenv("SPOOLMAN_DB_NAME")


def get_api_token() -> str | None:
    """Get the optional API bearer token from environment variables.

    When set, all /api/v1 endpoints require an `Authorization: Bearer <token>` header (websockets
    accept it as a `?token=` query parameter). Unset — the default — means no authentication, i.e.
    exactly the previous behaviour. See spoolman/auth.py. Issue #48.
    """
    token = os.getenv("SPOOLMAN_API_TOKEN")
    # Treat an empty/whitespace value as unset so a blank env var can't half-enable auth.
    if token is not None and token.strip() == "":
        return None
    return token


def get_auth_secret() -> str | None:
    """Get the optional login-token signing secret from environment variables (#52).

    When set, login tokens (for user accounts) are signed with a key derived from this value, so they
    stay valid across restarts and no secret is written to disk — supply it via your secret manager.
    Unset — the default — means an ephemeral per-process key is used instead (see spoolman/auth.py).
    """
    secret = os.getenv("SPOOLMAN_AUTH_SECRET")
    if secret is not None and secret.strip() == "":
        return None
    return secret


def get_webauthn_origin() -> str | None:
    """Get the exact external passkey origin for proxies that rewrite the Host header."""
    return os.getenv("SPOOLMAN_WEBAUTHN_ORIGIN") or None


_SHA256_FINGERPRINT = re.compile(r"(?:[0-9A-F]{2}:){31}[0-9A-F]{2}")


def get_android_cert_fingerprints() -> list[str]:
    """Get operator-trusted Android signing-cert SHA-256 fingerprints for Digital Asset Links.

    Comma-separated, colon-delimited hex fingerprints (as printed by
    `apksigner verify --print-certs` or the Mobile APK workflow summary), for
    companion APKs signed by trusted keys. When unset, no signing identities
    are advertised on this origin.
    """
    raw = os.getenv("SPOOLMAN_ANDROID_CERT_FINGERPRINTS")
    if raw is None:
        return []
    fingerprints = []
    for item in raw.split(","):
        fingerprint = item.strip().upper()
        if not fingerprint:
            continue
        if not _SHA256_FINGERPRINT.fullmatch(fingerprint):
            raise ValueError(
                "Failed to parse SPOOLMAN_ANDROID_CERT_FINGERPRINTS variable: "
                f"'{item.strip()}' is not a colon-separated SHA-256 fingerprint.",
            )
        fingerprints.append(fingerprint)
    return fingerprints


def get_db_schema() -> str | None:
    """Get the DB schema (search_path) from environment variables.

    Only meaningful for PostgreSQL/CockroachDB, where it selects the schema tables live in on a
    shared database (e.g. Supabase). Returns None if unset. See spoolman/database/database.py for
    where it is applied (and where it is ignored, with a warning, for MySQL/SQLite). Issue #78.
    """
    return os.getenv("SPOOLMAN_DB_SCHEMA")


def get_query() -> dict[str, str] | None:
    """Get the DB query from environment variables.

    Returns None if no environment variable was set for the query.

    Returns:
        Optional[dict]: The query.

    """
    query = os.getenv("SPOOLMAN_DB_QUERY")
    if query is None:
        return None
    try:
        parsed_dict = parse.parse_qs(query, strict_parsing=True)
        return {key: value[0] for key, value in parsed_dict.items()}
    except ValueError as exc:
        raise ValueError(f"Failed to parse SPOOLMAN_DB_QUERY variable: {exc!s}") from exc


def get_username() -> str | None:
    """Get the DB username from environment variables.

    Returns None if no environment variable was set for the username.

    Returns:
        Optional[str]: The username.

    """
    return os.getenv("SPOOLMAN_DB_USERNAME")


def get_password() -> str | None:
    """Get the DB password from environment variables.

    Returns None if no environment variables were set for the password.

    Raises:
        ValueError: If it failed to read the password from a password file.

    Returns:
        Optional[str]: The password.

    """
    # First attempt: grab password from a file. This is the most secure way of storing passwords.
    file_path = os.getenv("SPOOLMAN_DB_PASSWORD_FILE")
    if file_path is not None:
        file = Path(file_path)
        if not file.exists() or not file.is_file():
            raise ValueError(
                "Failed to parse SPOOLMAN_DB_PASSWORD_FILE variable: "
                f'Database password file "{file_path}" does not exist.',
            )
        try:
            with file.open(encoding="utf-8") as f:
                return f.read()
        except OSError as exc:
            raise ValueError(
                "Failed to parse SPOOLMAN_DB_PASSWORD_FILE variable: "
                f'Failed to read password from file "{file_path}": {exc!s}.',
            ) from exc

    # Second attempt: grab directly from an environment variable.
    return os.getenv("SPOOLMAN_DB_PASSWORD")


def get_logging_level() -> int:
    """Get the logging level from environment variables.

    Returns "INFO" if no environment variable was set for the logging level.

    Returns:
        str: The logging level.

    """
    log_level_str = os.getenv("SPOOLMAN_LOGGING_LEVEL", "INFO").upper()
    if log_level_str == "DEBUG":
        return logging.DEBUG
    if log_level_str == "INFO":
        return logging.INFO
    if log_level_str == "WARNING":
        return logging.WARNING
    if log_level_str == "ERROR":
        return logging.ERROR
    if log_level_str == "CRITICAL":
        return logging.CRITICAL
    raise ValueError(f"Failed to parse SPOOLMAN_LOGGING_LEVEL variable: Unknown logging level '{log_level_str}'.")


def is_debug_mode() -> bool:
    """Get whether debug mode is enabled from environment variables.

    Returns False if no environment variable was set for debug mode.

    Returns:
        bool: Whether debug mode is enabled.

    """
    debug_mode = os.getenv("SPOOLMAN_DEBUG_MODE", "FALSE").upper()
    if debug_mode in {"FALSE", "0"}:
        return False
    if debug_mode in {"TRUE", "1"}:
        return True
    raise ValueError(f"Failed to parse SPOOLMAN_DEBUG_MODE variable: Unknown debug mode '{debug_mode}'.")


def is_cors_defined() -> bool:
    """Get whether CORS is enabled from environment variables.

    Returns False if no environment variable was set for CORS.
    Returns True otherwise

    Returns:
        bool: Whether CORS is enabled.

    """
    cors = os.getenv("SPOOLMAN_CORS_ORIGIN", "FALSE").upper()
    return cors not in {"FALSE", "0"}


def normalize_origin(origin: str) -> str:
    """Normalize a browser origin so that two spellings of the same origin compare equal.

    Surrounding whitespace and any trailing slashes are removed and the value is lower-cased.
    An origin has no path component, so lower-casing the whole string is safe: both the scheme
    and the host are case-insensitive.

    Args:
        origin: The raw origin, from either an environment variable or an ``Origin`` header.

    Returns:
        str: The normalized origin.

    """
    return origin.strip().rstrip("/").lower()


def get_cors_origin_raw() -> str | None:
    """Get the unparsed value of the CORS origin environment variable.

    Useful for logging, so that a typo in the operator's configuration stays visible.

    Returns:
        Optional[str]: The raw environment variable value, or None if it was not set.

    """
    return os.getenv("SPOOLMAN_CORS_ORIGIN")


def get_cors_origin() -> list[str] | None:
    """Get the CORS origins from environment variables.

    The variable holds a comma-separated list of origins. Entries are normalized with
    :func:`normalize_origin`, and empty entries and duplicates are dropped, so that a list
    written as ``"https://a, https://b/"`` still matches the ``Origin`` headers browsers send.

    Returns None if no environment variable was set for the origin.

    Returns:
        Optional[list[str]]: The normalized origins.

    """
    cors = get_cors_origin_raw()
    if cors is None:
        return None
    origins: list[str] = []
    for entry in cors.split(","):
        origin = normalize_origin(entry)
        if origin and origin not in origins:
            origins.append(origin)
    return origins


def get_allowed_hosts_raw() -> str | None:
    """Get the unparsed value of the allowed-hosts environment variable.

    Useful for logging, so that a typo in the operator's configuration stays visible.

    Returns:
        Optional[str]: The raw environment variable value, or None if it was not set.

    """
    return os.getenv("SPOOLMAN_ALLOWED_HOSTS")


def get_allowed_hosts() -> list[str] | None:
    """Get the extra hostnames this instance may be addressed by, from environment variables.

    The variable holds a comma-separated list of hostnames -- not origins, so no scheme and no
    port. A leading ``*.`` matches any subdomain, and a bare ``*`` matches everything. Entries are
    trimmed and lower-cased, and empty entries and duplicates are dropped.

    Used by spoolman/security.py's DNS-rebinding (Host header) guard, which is opt-in: see
    security.is_host_checking_enabled.

    Returns None if no environment variable was set.

    Returns:
        Optional[list[str]]: The normalized hostnames.

    """
    raw = get_allowed_hosts_raw()
    if raw is None:
        return None
    hosts: list[str] = []
    for entry in raw.split(","):
        host = entry.strip().rstrip(".").lower()
        if host and host not in hosts:
            hosts.append(host)
    return hosts


def is_automatic_backup_enabled() -> bool:
    """Get whether automatic backup is enabled from environment variables.

    Returns True if no environment variable was set for automatic backup.

    Returns:
        bool: Whether automatic backup is enabled.

    """
    automatic_backup = os.getenv("SPOOLMAN_AUTOMATIC_BACKUP", "TRUE").upper()
    if automatic_backup in {"FALSE", "0"}:
        return False
    if automatic_backup in {"TRUE", "1"}:
        return True
    raise ValueError(
        f"Failed to parse SPOOLMAN_AUTOMATIC_BACKUP variable: Unknown automatic backup '{automatic_backup}'.",
    )


def get_data_dir() -> Path:
    """Get the data directory.

    Returns:
        Path: The data directory.

    """
    env_data_dir = os.getenv("SPOOLMAN_DIR_DATA")
    if env_data_dir is not None:
        data_dir = Path(env_data_dir)
    else:
        data_dir = Path(user_data_dir("spoolman"))
    data_dir.mkdir(parents=True, exist_ok=True)
    return data_dir


def is_file_logging_enabled() -> bool:
    """Keep rotating application logs by default, even on an unrecognized value."""
    return os.getenv("SPOOLMAN_FILE_LOGGING", "TRUE").strip().lower() not in {"false", "no", "0", "off"}


def get_logs_dir() -> Path:
    """Get the logs directory.

    Returns:
        Path: The logs directory.

    """
    env_logs_dir = os.getenv("SPOOLMAN_DIR_LOGS")
    if env_logs_dir is not None:
        logs_dir = Path(env_logs_dir)
    else:
        logs_dir = get_data_dir()
    if is_file_logging_enabled():
        logs_dir.mkdir(parents=True, exist_ok=True)
    return logs_dir


def get_backups_dir() -> Path:
    """Get the backups directory.

    Returns:
        Path: The backups directory.

    """
    env_backups_dir = os.getenv("SPOOLMAN_DIR_BACKUPS")
    if env_backups_dir is not None:
        backups_dir = Path(env_backups_dir)
    else:
        backups_dir = get_data_dir().joinpath("backups")
    backups_dir.mkdir(parents=True, exist_ok=True)
    return backups_dir


def get_cache_dir() -> Path:
    """Get the cache directory."""
    return get_data_dir() / "cache"


def get_version() -> str:
    """Get the version of the package.

    Returns:
        str: The version.

    """
    # Read version from pyproject.toml, don't use pkg_resources because it requires the package to be installed
    with Path("pyproject.toml").open(encoding="utf-8") as f:
        for line in f:
            if line.startswith("version ="):
                return line.split('"')[1]
    return "unknown"


def get_commit_hash() -> str | None:
    """Get the latest commit hash of the package.

    Can end with "-dirty" if there are uncommitted changes.

    Returns:
        Optional[str]: The commit hash.

    """
    # Read commit has from build.txt
    # commit is written as GIT_COMMIT=<hash> in build.txt
    build_file = Path("build.txt")
    if not build_file.exists():
        return None
    with build_file.open(encoding="utf-8") as f:
        for line in f:
            if line.startswith("GIT_COMMIT="):
                return line.split("=")[1].strip()
    return None


def get_build_date() -> datetime | None:
    """Get the build date of the package.

    Returns:
        Optional[datetime.datetime]: The build date.

    """
    # Read build date has from build.txt
    # build date is written as BUILD_DATE=<hash> in build.txt
    build_file = Path("build.txt")
    if not build_file.exists():
        return None
    with build_file.open(encoding="utf-8") as f:
        for line in f:
            if line.startswith("BUILD_DATE="):
                try:
                    return datetime.fromisoformat(line.split("=")[1].strip())
                except ValueError:
                    return None
    return None


def can_write_to_data_dir() -> bool:
    """Check if the data directory is writable."""
    try:
        # A uniquely named file, so the check can never clobber one of the user's own.
        with tempfile.NamedTemporaryFile(dir=get_data_dir()):
            pass
    except:  # noqa: E722
        return False
    return True


def chown_dir(path: str) -> bool:
    """Try to chown the data directory to the current user."""
    if os.name == "nt":
        return False

    try:
        uid = os.getuid()
        gid = os.getgid()
        subprocess.run(["chown", "-R", f"{uid}:{gid}", path], check=True)  # noqa: S607
    except:  # noqa: E722
        return False
    return True


def check_write_permissions() -> None:
    """Verify that the data directory is writable, crash with a helpful error message if not."""
    if not can_write_to_data_dir():
        # If windows we can't fix the permissions, so just crash
        if os.name == "nt":
            logger.error("Data directory is not writable.")
            sys.exit(1)

        # Try fixing it by chowning the directory to the current user
        logger.warning("Data directory is not writable, trying to fix it...")
        if not chown_dir(str(get_data_dir())) or not can_write_to_data_dir():
            uid = os.getuid()
            gid = os.getgid()

            logger.error(
                (
                    "Data directory is not writable. "
                    'Please run "sudo chown -R %s:%s /path/to/spoolman/datadir" on the host OS.'
                ),
                uid,
                gid,
            )
            sys.exit(1)


def is_docker() -> bool:
    """Check if we are running in a docker container."""
    return Path("/.dockerenv").exists()


def is_data_dir_mounted() -> bool:
    """Check if the data directory is mounted as a shfs."""
    # "mount" will give us a list of all mounted filesystems
    mounts = subprocess.run("mount", check=True, stdout=subprocess.PIPE, text=True)  # noqa: S607
    data_dir = str(get_data_dir().resolve())
    return any(data_dir in line for line in mounts.stdout.splitlines())


def is_metrics_enabled() -> bool:
    """Get whether collect prometheus metrics at database is enabled.

        Returns False if no environment variable was set for collect metrics.

    Returns:
        bool: Whether collect metrics is enabled.

    """
    metrics_enabled = os.getenv("SPOOLMAN_METRICS_ENABLED", "FALSE").upper()
    if metrics_enabled in {"FALSE", "0"}:
        return False
    if metrics_enabled in {"TRUE", "1"}:
        return True
    raise ValueError(
        f"Failed to parse SPOOLMAN_METRICS_ENABLED variable: Unknown metrics enabled '{metrics_enabled}'.",
    )


def get_server_timing_enabled() -> bool:
    """Get whether responses carry a ``Server-Timing`` header.

    Returns False if no environment variable was set.

    Returns:
        bool: Whether the Server-Timing header is enabled.

    """
    enabled = os.getenv("SPOOLMAN_SERVER_TIMING", "FALSE").upper()
    if enabled in {"FALSE", "0"}:
        return False
    if enabled in {"TRUE", "1"}:
        return True
    raise ValueError(
        f"Failed to parse SPOOLMAN_SERVER_TIMING variable: Unknown value '{enabled}'.",
    )


def get_slow_request_ms() -> int | None:
    """Get the threshold in milliseconds above which a request is logged as slow.

    Returns None if the variable is unset or empty, which turns the slow-request log off.

    Returns:
        Optional[int]: The threshold in milliseconds.

    """
    value = os.getenv("SPOOLMAN_SLOW_REQUEST_MS")
    if value is None or value.strip() == "":
        return None
    try:
        threshold = int(value)
    except ValueError as exc:
        raise ValueError(f"Failed to parse SPOOLMAN_SLOW_REQUEST_MS variable: {exc!s}") from exc
    if threshold < 0:
        raise ValueError("Failed to parse SPOOLMAN_SLOW_REQUEST_MS variable: Must not be negative.")
    return threshold


def is_update_check_enabled() -> bool:
    """Get whether the daily "newer release available" check is enabled.

    Returns True if no environment variable was set - the check is opt-out. The only
    outbound call it makes is a single daily request to api.github.com; set
    ``SPOOLMAN_UPDATE_CHECK=FALSE`` to disable it entirely (see docs/privacy note).

    Returns:
        bool: Whether the update check is enabled.

    """
    enabled = os.getenv("SPOOLMAN_UPDATE_CHECK", "TRUE").upper()
    if enabled in {"FALSE", "0"}:
        return False
    if enabled in {"TRUE", "1"}:
        return True
    raise ValueError(
        f"Failed to parse SPOOLMAN_UPDATE_CHECK variable: Unknown value '{enabled}'.",
    )


def is_ui_update_allowed() -> bool:
    """Get whether the UI is allowed to trigger a native self-update (#294).

    Triggering ``scripts/update.sh`` from the web is remote code execution by design, so it
    is *never* exposed by default on an open (no-auth) instance. The action is admin-gated
    whenever accounts or a machine token exist; when no authentication is configured at all,
    it stays disabled unless this variable is explicitly set to ``TRUE`` — an open LAN
    instance must not offer a code-swap endpoint out of the box.

    Returns False if no environment variable was set (opt-in). Accepts TRUE/1 or FALSE/0.

    Returns:
        bool: Whether the UI self-update action may run without configured authentication.

    """
    allowed = os.getenv("SPOOLMAN_ALLOW_UI_UPDATE", "FALSE").upper()
    if allowed in {"FALSE", "0"}:
        return False
    if allowed in {"TRUE", "1"}:
        return True
    raise ValueError(
        f"Failed to parse SPOOLMAN_ALLOW_UI_UPDATE variable: Unknown value '{allowed}'.",
    )


def is_ha_addon() -> bool:
    """Check if we are running as a Home Assistant add-on.

    The Supervisor injects ``SUPERVISOR_TOKEN`` into every managed add-on container, so its
    presence is the canonical marker (HA add-ons also run under Docker, so this must be
    checked *before* :func:`is_docker` when deciding the install type — see
    ``spoolman.updateaction``).
    """
    token = os.getenv("SUPERVISOR_TOKEN")
    return token is not None and token.strip() != ""


def is_tigertag_enabled() -> bool:
    """Get whether TigerTag external database integration is enabled.

    Returns False if no environment variable was set.

    Returns:
        bool: Whether TigerTag integration is enabled.

    """
    enabled = os.getenv("SPOOLMAN_TIGERTAG_ENABLED", "FALSE").upper()
    if enabled in {"FALSE", "0"}:
        return False
    if enabled in {"TRUE", "1"}:
        return True
    raise ValueError(
        f"Failed to parse SPOOLMAN_TIGERTAG_ENABLED variable: Unknown value '{enabled}'.",
    )


def get_tigertag_api_url() -> str:
    """Get the TigerTag API URL from environment variables.

    Returns:
        str: The TigerTag API URL.

    """
    return os.getenv("SPOOLMAN_TIGERTAG_API_URL", "https://api.tigertag.io/api:tigertag/")


def get_tigertag_sync_interval() -> int:
    """Get the TigerTag sync interval in seconds from environment variables.

    Returns:
        int: The sync interval in seconds.

    """
    return int(os.getenv("SPOOLMAN_TIGERTAG_SYNC_INTERVAL", "3600"))


def is_nfc_enabled() -> bool:
    """Get whether server-side NFC reader support is enabled.

    Returns False if no environment variable was set.

    Returns:
        bool: Whether NFC support is enabled.

    """
    enabled = os.getenv("SPOOLMAN_NFC_ENABLED", "FALSE").upper()
    if enabled in {"FALSE", "0"}:
        return False
    if enabled in {"TRUE", "1"}:
        return True
    raise ValueError(
        f"Failed to parse SPOOLMAN_NFC_ENABLED variable: Unknown value '{enabled}'.",
    )


def get_nfc_reader_type() -> str:
    """Get the NFC reader type from environment variables.

    Returns:
        str: The NFC reader type (e.g. 'nfcpy').

    """
    return os.getenv("SPOOLMAN_NFC_READER_TYPE", "nfcpy")


def get_nfc_device_path() -> str | None:
    """Get the NFC device path from environment variables.

    Returns None for auto-detection.

    Returns:
        Optional[str]: The NFC device path, or None for auto-detect.

    """
    return os.getenv("SPOOLMAN_NFC_DEVICE")


def is_ha_ingress() -> bool:
    """Get whether Home Assistant ingress support is enabled.

    Only the HA add-on's run script should set this (issue #211). When enabled, the three
    client-facing path-dependent responses (index.html, the PWA manifest and /config.js) are
    rendered per-request for the ingress session prefix that HA passes in the X-Ingress-Path
    header (see spoolman/client.py). Requests without that header — direct host-port access —
    are byte-identical to today, and non-HA deployments must leave this unset so the header is
    never reflected at all.

    Returns False if no environment variable was set.

    Returns:
        bool: Whether HA ingress support is enabled.

    """
    enabled = os.getenv("SPOOLMAN_HA_INGRESS", "FALSE").upper()
    if enabled in {"FALSE", "0"}:
        return False
    if enabled in {"TRUE", "1"}:
        return True
    raise ValueError(
        f"Failed to parse SPOOLMAN_HA_INGRESS variable: Unknown value '{enabled}'.",
    )


def is_legacy_client_enabled() -> bool:
    """Get whether the legacy (React) client should be served instead of the new one.

    Upstream Spoolman serves the new Svelte client by default and treats this variable as
    opt-in to the legacy one. This fork inverts the *default* only: the React client still
    covers far more of the app (13 page groups vs. the Svelte client's 5), so it stays the
    default here and SPOOLMAN_LEGACY_CLIENT=FALSE opts into the newer, thinner Svelte client
    instead. The variable name and its TRUE/FALSE semantics (TRUE = React) are unchanged from
    upstream, so only the default flips between the two projects.

    Returns:
        bool: Whether the legacy client is enabled.

    """
    legacy_client = os.getenv("SPOOLMAN_LEGACY_CLIENT", "TRUE").upper()
    if legacy_client in {"FALSE", "0"}:
        return False
    if legacy_client in {"TRUE", "1"}:
        return True
    raise ValueError(
        f"Failed to parse SPOOLMAN_LEGACY_CLIENT variable: Unknown value '{legacy_client}'.",
    )


def is_client_switching_enabled() -> bool:
    """Get whether visitors may switch between the two web clients from inside the UI.

    Both clients are built into the Docker image, so which one a browser gets need not be an
    operator-only, restart-only decision: with this on, each browser can pick one for itself
    and SPOOLMAN_LEGACY_CLIENT becomes the default for browsers that have not. Operators who
    would rather everyone saw the same UI set this to FALSE, which hides the control and makes
    the server ignore any choice already stored in a visitor's browser.

    Has no effect where there is nothing to switch to -- an install from source that built
    only one of the two clients (see spoolman.client.resolve_client_serving).

    Returns:
        bool: Whether the in-UI client switcher is offered.

    """
    switcher = os.getenv("SPOOLMAN_UI_SWITCHER", "TRUE").upper()
    if switcher in {"FALSE", "0"}:
        return False
    if switcher in {"TRUE", "1"}:
        return True
    raise ValueError(
        f"Failed to parse SPOOLMAN_UI_SWITCHER variable: Unknown value '{switcher}'.",
    )


def get_base_path() -> str:
    """Get the base path.

    This is formated so that it always starts with a /, and does not end with a /

    Returns:
        str: The base path.

    """
    path = os.getenv("SPOOLMAN_BASE_PATH", "")
    if len(path) == 0:
        return ""

    # Ensure it starts with / and does not end with /
    return "/" + path.strip("/")
