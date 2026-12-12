"""Exercise the real MySQL dialect offline. Only the DBAPI connection is a test double."""

import asyncio
import secrets
from unittest.mock import Mock

import aiomysql
import pytest
from sqlalchemy import URL

from spoolman.database.database import Database

_CLOSED = "unable to perform operation on <TCPTransport closed=True reading=False 0x298f820>; the handler is closed"


async def test_closed_transport_fails_pool_ping_without_reconnecting_the_driver() -> None:
    db = Database(URL.create("mysql+aiomysql"))
    db.connect()
    assert db.engine is not None
    try:
        connection = Mock(spec=["ping"])
        connection.ping.side_effect = RuntimeError(_CLOSED)
        assert db.engine.dialect.do_ping(connection) is False
        connection.ping.assert_called_once()

        connection.ping.side_effect = None
        assert db.engine.dialect.do_ping(connection) is True
    finally:
        await db.engine.dispose()


@pytest.mark.parametrize(
    "error",
    [
        asyncio.CancelledError(),
        RuntimeError("Event loop is closed"),
        RuntimeError(_CLOSED.replace("closed=True", "closed=False")),
        RuntimeError(_CLOSED + " after a query"),
        aiomysql.OperationalError(2006, "MySQL server has gone away"),
        aiomysql.OperationalError(1045, "Access denied"),
    ],
)
async def test_other_ping_failures_propagate_to_sqlalchemy(error: BaseException) -> None:
    db = Database(URL.create("mysql+aiomysql"))
    db.connect()
    assert db.engine is not None
    try:
        connection = Mock(spec=["ping"])
        connection.ping.side_effect = error
        with pytest.raises(type(error)) as raised:
            db.engine.dialect.do_ping(connection)
        assert raised.value is error
        connection.ping.assert_called_once()
    finally:
        await db.engine.dispose()


async def test_mysql_engine_keeps_credentials_masked_and_the_configured_url_intact() -> None:
    secret = secrets.token_hex(16)
    url = URL.create("mysql+aiomysql", username="tester", password=secret, host="localhost", database="inventory")
    db = Database(url)
    db.connect()
    assert db.engine is not None
    try:
        assert db.connection_url == url
        assert db.engine.url.set(drivername=url.drivername) == url
        assert db.engine.dialect.driver == "aiomysql"
        for value in (db.connection_url, db.engine.url, db.engine.sync_engine):
            assert secret not in str(value)
            assert secret not in repr(value)
    finally:
        await db.engine.dispose()
