"""MySQL pool pre-ping handling for a closed uvloop TCP transport."""

import re

from sqlalchemy.dialects.mysql import aiomysql
from sqlalchemy.engine.interfaces import DBAPIConnection

_CLOSED_TRANSPORT = re.compile(
    r"unable to perform operation on <TCPTransport closed=True reading=False"
    r"(?: 0x[0-9a-fA-F]+)?>; the handler is closed"
)


class SpoolmanMySQLDialect(aiomysql.dialect):
    """Recognise a stale transport only during pool pre-ping, before a request can issue SQL."""

    # SQL compilation is unchanged. SQLAlchemy requires subclasses to opt in explicitly.
    supports_statement_cache = aiomysql.dialect.supports_statement_cache

    def do_ping(self, dbapi_connection: DBAPIConnection) -> bool:
        """Let the normal pool invalidation path replace a stale idle connection."""
        try:
            return super().do_ping(dbapi_connection)
        except RuntimeError as exc:
            # uvloop can report the closed socket before aiomysql raises a DBAPI error
            # (Donkie/Spoolman#538). SQLAlchemy's DBAPI disconnect handler never sees it.
            if not _CLOSED_TRANSPORT.fullmatch(str(exc)):
                raise
            return False
