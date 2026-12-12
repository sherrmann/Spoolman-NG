"""SQLAlchemy database setup."""

import asyncio
import datetime
import filecmp
import logging
import shutil
import sqlite3
import threading
import time
from collections.abc import AsyncGenerator
from contextlib import closing
from os import PathLike
from pathlib import Path, PurePath
from typing import NamedTuple

from scheduler.asyncio.scheduler import Scheduler
from sqlalchemy import URL, event
from sqlalchemy.dialects import registry
from sqlalchemy.engine.interfaces import DBAPIConnection
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker, create_async_engine

from spoolman import env, timing
from spoolman.prometheus.metrics import filament_metrics, spool_metrics

logger = logging.getLogger(__name__)

# Give our pre-ping override its own name so other aiomysql engines are unaffected.
registry.register("mysql.spoolman_aiomysql", "spoolman.database.mysql", "SpoolmanMySQLDialect")

# Rotating the backup history is destructive: it deletes the oldest restore point. Enough calls in
# quick succession therefore leave nothing but snapshots of the damage, which is what made a
# bodyless cross-origin form post to /backup worth defending against (see spoolman/security.py).
# Cheap second layer behind the origin guard: refuse to rotate more often than this, and hand back
# the newest backup instead. Ported from upstream (#backup rotation hardening).
MIN_SECONDS_BETWEEN_ROTATIONS = 5 * 60

# Name of the newest backup. Older ones get a .1 ... .N suffix.
BACKUP_NAME = "spoolman.db"

# sqlite3's backup() retries forever while the source is locked. Give up after this long, so a lock
# that never clears fails the backup loudly instead of hanging it (upstream #1191).
BACKUP_LOCK_TIMEOUT_SECONDS = 60

# SQLite's stable primary result codes. Python 3.10 does not export these names.
_SQLITE_BUSY = 5
_SQLITE_LOCKED = 6


def _unicode_lower(value: object) -> str | None:
    """Lower-case a value with Python's Unicode rules, otherwise behaving like SQLite's lower().

    SQLite's own lower() takes any value: NULL stays NULL, and a number or blob is read as text
    first ("123"). A JSON number reaching it -- an extra-field value whose field changed type,
    say -- must keep working rather than turn a search into an error.
    """
    if value is None:
        return None
    if isinstance(value, bytes):
        return value.decode("utf-8", errors="replace").lower()
    return str(value).lower()


def _register_sqlite_functions(connection: DBAPIConnection, _: object) -> None:
    """Replace SQLite's ASCII-only lower() on each new pooled connection (upstream 1507f9b3b).

    SQLite's own lower() leaves non-ASCII letters alone, so a filter for "ärger" missed "Ärger"
    and sorting put "Ölmann" apart from "ölmann". ilike() compiles to lower() LIKE lower() on
    SQLite, so searches and the case-insensitive sorts both pick this up. No index or constraint
    in the schema is built on lower(), so swapping the function changes no stored entry. The
    connection is SQLAlchemy's aiosqlite adapter, which forwards create_function to sqlite3.
    """
    connection.create_function("lower", 1, _unicode_lower, deterministic=True)


def backup_target_uri(path: PurePath) -> str | None:
    """Return the URI that opens a backup target without file locks, or None to open it by path.

    The target is a scratch file nothing else opens, so it needs no file locks. Backup folders on
    network shares often refuse SQLite's locks (CIFS without nobrl, NFS without lockd), which
    failed every backup with a "locked" database that was not locked at all (upstream #1246).

    A Windows UNC path is the exception: as a URI it becomes file://server/share/..., and SQLite
    refuses a URI authority other than localhost unless built to allow one. Those keep being
    opened by path, as before.
    """
    if path.drive.startswith(("\\\\", "//")):
        return None
    return f"{path.as_uri()}?nolock=1"


class BackupResult(NamedTuple):
    """The outcome of a backup request."""

    path: Path | None
    """The newest backup, or None if the database cannot be backed up."""

    created: bool
    """Whether a new backup was written. False when an existing one was reused."""


# asyncpg-based drivers where a schema/search_path is meaningful (#78).
_SCHEMA_DRIVERS = ("postgresql+asyncpg", "cockroachdb+asyncpg")


def apply_schema_connect_args(connect_args: dict, drivername: str, schema: str | None) -> None:
    """Apply an optional SPOOLMAN_DB_SCHEMA (#78) to a set of engine connect_args.

    For asyncpg backends this sets server_settings.search_path, scoping every statement — the app's
    and Alembic's, since both go through Database.connect() — to the chosen schema. MySQL and SQLite
    have no schema concept, so the setting is logged and ignored rather than silently misapplied.
    """
    if not schema:
        return
    if drivername in _SCHEMA_DRIVERS:
        server_settings = connect_args.setdefault("server_settings", {})
        server_settings["search_path"] = schema
    else:
        logger.warning(
            "SPOOLMAN_DB_SCHEMA is set to '%s' but the '%s' backend has no schema concept; ignoring it.",
            schema,
            drivername,
        )


def get_connection_url() -> URL:
    """Construct the connection URL for the database based on environment variables."""
    db_type = env.get_database_type()
    host = env.get_host()
    port = env.get_port()
    database = env.get_database()
    query = env.get_query()
    username = env.get_username()
    password = env.get_password()

    if db_type is None:
        db_type = env.DatabaseType.SQLITE

        database = str(env.get_data_dir().joinpath("spoolman.db"))
        logger.info('No database type specified, using a default SQLite database located at "%s"', database)
    elif db_type is env.DatabaseType.SQLITE:
        if database is not None:
            raise ValueError("Cannot specify a database name when using SQLite.")

        database = str(env.get_data_dir().joinpath("spoolman.db"))
        logger.info('Using SQLite database located at "%s"', database)
    else:
        logger.info('Connecting to database of type "%s" at "%s:%s"', db_type, host, port)

    return URL.create(
        drivername=db_type.to_drivername(),
        host=host,
        port=port,
        database=database,
        query=query or {},
        username=username,
        password=password,
    )


class Database:
    connection_url: URL
    engine: AsyncEngine | None
    session_maker: async_sessionmaker[AsyncSession] | None
    _last_rotation: float | None

    def __init__(self, connection_url: URL) -> None:
        """Construct the Database wrapper and set config parameters."""
        self.connection_url = connection_url
        # monotonic() timestamp of the last backup that actually rotated, for
        # MIN_SECONDS_BETWEEN_ROTATIONS below. None means "never rotated by this process".
        self._last_rotation = None
        # Backups run in worker threads, so a manual one can overlap the scheduled one.
        self._backup_lock = threading.Lock()

    def is_file_based_sqlite(self) -> bool:
        """Return True if the database is file based."""
        return (
            self.connection_url.drivername[:6] == "sqlite"
            and self.connection_url.database is not None
            and self.connection_url.database != ":memory:"
        )

    def connect(self) -> None:
        """Connect to the database."""
        if env.get_logging_level() == logging.DEBUG:
            logging.getLogger("sqlalchemy.engine").setLevel(logging.INFO)

        connect_args = {}
        if self.connection_url.drivername == "sqlite+aiosqlite":
            connect_args["timeout"] = 60

        apply_schema_connect_args(connect_args, self.connection_url.drivername, env.get_db_schema())

        connection_options = {}
        engine_url = self.connection_url
        if engine_url.drivername == "mysql+aiomysql":
            connection_options["pool_recycle"] = 3600
            engine_url = engine_url.set(drivername="mysql+spoolman_aiomysql")
        self.engine = create_async_engine(
            engine_url,
            connect_args=connect_args,
            pool_pre_ping=True,
            **connection_options,
        )
        if self.connection_url.drivername == "sqlite+aiosqlite":
            event.listen(self.engine.sync_engine, "connect", _register_sqlite_functions)
        if env.get_server_timing_enabled() or env.get_slow_request_ms() is not None:
            timing.install_query_timer(self.engine)
        self.session_maker = async_sessionmaker(self.engine, autocommit=False, autoflush=True, expire_on_commit=False)

    def backup(self, target_path: str | PathLike[str]) -> None:
        """Backup the database."""
        if not self.is_file_based_sqlite() or self.connection_url.database is None:
            return

        logger.info("Backing up SQLite database to %s", target_path)

        busy_since: float | None = None

        def progress(status: int, remaining: int, total: int) -> None:
            nonlocal busy_since
            if status not in (_SQLITE_BUSY, _SQLITE_LOCKED):
                busy_since = None
                logger.debug("Copied %d of %d pages.", total - remaining, total)
                return
            busy_since = busy_since or time.monotonic()
            if time.monotonic() - busy_since > BACKUP_LOCK_TIMEOUT_SECONDS:
                raise sqlite3.OperationalError(
                    f"Database {self.connection_url.database} stayed locked for over "
                    f"{BACKUP_LOCK_TIMEOUT_SECONDS} seconds, giving up on the backup. "
                    "Is another program holding it open?",
                )

        if self.connection_url.database == target_path:
            raise ValueError("Cannot backup database to itself.")
        if Path(target_path).exists():
            raise ValueError("Backup target file already exists.")

        # closing(), not `with sqlite3.connect(...) as conn`: a Connection's context manager is a
        # transaction manager that commits on exit, it does not close the connection. Leaving the
        # handles open leaks two per backup, and on Windows it keeps the file we just wrote open so
        # _rotate()'s move of it fails with "used by another process". POSIX allows moving an open
        # file, which is why nothing on Linux notices.
        target_uri = backup_target_uri(Path(target_path).absolute())
        with (
            closing(sqlite3.connect(self.connection_url.database)) as src,
            closing(
                sqlite3.connect(target_uri, uri=True) if target_uri is not None else sqlite3.connect(target_path),
            ) as dst,
        ):
            src.backup(dst, pages=1, progress=progress)

        logger.info("Backup complete.")

    def _rotate(self, backup_folder: Path, num_backups: int) -> None:
        """Shift the backup history down by one, discarding the oldest."""
        oldest = backup_folder.joinpath(f"{BACKUP_NAME}.{num_backups}")
        if oldest.exists():
            logger.info("Deleting oldest backup %s", oldest)
            oldest.unlink()

        for i in range(num_backups - 1, -1, -1):
            backup_path = backup_folder.joinpath(BACKUP_NAME if i == 0 else f"{BACKUP_NAME}.{i}")
            if backup_path.exists():
                logger.debug("Rotating backup %s to %s", backup_path, backup_folder.joinpath(f"{BACKUP_NAME}.{i + 1}"))
                shutil.move(backup_path, backup_folder.joinpath(f"{BACKUP_NAME}.{i + 1}"))

    def backup_and_rotate(
        self,
        backup_folder: str | PathLike[str],
        num_backups: int = 5,
    ) -> BackupResult:
        """Backup the database and rotate existing backups.

        Rotation is skipped, and the newest existing backup returned instead, when it happened
        very recently or when the database has not changed since. Both guard the restore history:
        rotation discards the oldest snapshot, so repeated calls would otherwise walk the whole
        history off the end and leave only copies of the current state.

        Args:
            backup_folder: The folder to store the backups in.
            num_backups: The number of backups to keep.

        Returns:
            BackupResult: The newest backup and whether it was created by this call.

        """
        if not self.is_file_based_sqlite() or self.connection_url.database is None:
            logger.info("Skipping backup as the database is not SQLite.")
            return BackupResult(None, created=False)

        with self._backup_lock:
            return self._backup_and_rotate(Path(backup_folder), num_backups)

    def _backup_and_rotate(self, backup_folder: Path, num_backups: int) -> BackupResult:
        backup_folder.mkdir(parents=True, exist_ok=True)
        newest = backup_folder.joinpath(BACKUP_NAME)

        if newest.exists() and self._last_rotation is not None:
            since_last = time.monotonic() - self._last_rotation
            if since_last < MIN_SECONDS_BETWEEN_ROTATIONS:
                logger.info(
                    "Skipping backup rotation, the last one was %.0f seconds ago. Returning %s.",
                    since_last,
                    newest,
                )
                return BackupResult(newest, created=False)

        # Write the snapshot first and compare it against the newest backup, rather than comparing
        # the live database file. Under WAL the live file does not yet contain recent commits,
        # so comparing it would skip backups that were genuinely needed.
        pending = backup_folder.joinpath(f"{BACKUP_NAME}.pending")
        pending.unlink(missing_ok=True)
        try:
            self.backup(pending)

            if newest.exists() and filecmp.cmp(pending, newest, shallow=False):
                logger.info("Database is unchanged since %s, keeping the existing backup history.", newest)
                return BackupResult(newest, created=False)

            self._rotate(backup_folder, num_backups)
            shutil.move(pending, newest)
        finally:
            pending.unlink(missing_ok=True)

        self._last_rotation = time.monotonic()
        return BackupResult(newest, created=True)


__db: Database | None = None


def setup_db(connection_url: URL) -> None:
    """Connect to the database.

    Args:
        connection_url: The URL to connect to the database.

    """
    global __db  # noqa: PLW0603
    __db = Database(connection_url)
    __db.connect()


async def backup_global_db(num_backups: int = 5) -> BackupResult:
    """Backup the database and rotate existing backups.

    Returns:
        BackupResult: The newest backup and whether it was created by this call.

    """
    if __db is None:
        raise RuntimeError("DB is not setup.")
    # Off the event loop: the copy is blocking, and can wait on a lock held by our own connection.
    return await asyncio.to_thread(__db.backup_and_rotate, env.get_backups_dir(), num_backups=num_backups)


async def _backup_task() -> BackupResult:
    """Perform scheduled backup of the database."""
    logger.info("Performing scheduled database backup.")
    if __db is None:
        raise RuntimeError("DB is not setup.")
    return await asyncio.to_thread(__db.backup_and_rotate, env.get_backups_dir(), num_backups=5)


async def _metrics() -> None:
    """Create some useful prometheus metrics."""
    logger.debug("Start metrics collection")
    async for session in get_db_session():
        await filament_metrics(session)
        await spool_metrics(session)
    logger.debug("End metrics collection")


def schedule_tasks(scheduler: Scheduler) -> None:
    """Schedule tasks to be executed by the provided scheduler.

    Args:
        scheduler: The scheduler to use for scheduling tasks.

    """
    if __db is None:
        raise RuntimeError("DB is not setup.")
    if env.is_metrics_enabled():
        # /metrics is unauthenticated like the rest of the API, but unlike the rest of it this is
        # opt-in, so the operator is here on purpose and can be told what they just published.
        logger.warning(
            "Metrics are enabled, so /metrics serves your vendor and filament names, colors and "
            "per-spool prices to anyone who can reach it, with no authentication. Keep it off the "
            "public internet, or put it behind your reverse proxy's authentication.",
        )
        logger.info("Scheduling automatic metric collection.")
        # Run every minute, may be needs specify timer
        scheduler.minutely(datetime.time(second=0), _metrics)  # type: ignore[arg-type]
    if not env.is_automatic_backup_enabled():
        return
    if "sqlite" in __db.connection_url.drivername:
        logger.info("Scheduling automatic database backup for midnight.")
        # Schedule for midnight
        scheduler.daily(datetime.time(hour=0, minute=0, second=0), _backup_task)  # type: ignore[arg-type]


def get_session_maker() -> "async_sessionmaker[AsyncSession]":
    """Return the process-wide async session factory.

    For callers that manage a session's lifecycle themselves rather than through
    FastAPI's request-scoped ``get_db_session`` dependency — notably the streamed chat
    agent (spoolman.aichat), whose SSE response outlives the request handler that
    started it, so it must own the session for the full duration of the stream.
    """
    if __db is None or __db.session_maker is None:
        raise RuntimeError("DB is not setup.")
    return __db.session_maker


async def get_db_session() -> AsyncGenerator[AsyncSession, None]:
    """Get a DB session to be used with FastAPI's dependency system.

    Yields:
        The database session.

    """
    if __db is None or __db.session_maker is None:
        raise RuntimeError("DB is not setup.")
    async with __db.session_maker() as session:
        try:
            yield session
            await session.commit()
        except Exception as exc:
            await session.rollback()
            raise exc
        finally:
            await session.close()
