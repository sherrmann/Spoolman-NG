"""Authenticated MQTT 3.1.1 over loopback TLS, with a synthetic printer and reports."""

# ruff: noqa: S101 -- test assertions
from __future__ import annotations

import asyncio
import json
import ssl
from contextlib import asynccontextmanager
from threading import Event
from typing import TYPE_CHECKING
from unittest.mock import AsyncMock

import pytest
import trustme
from amqtt.broker import Broker, BrokerContext
from amqtt.events import BrokerEvents
from passlib.hash import sha512_crypt

from integrations.bambu_ams.transport import receive_report

if TYPE_CHECKING:
    from collections.abc import AsyncIterator, Iterable
    from pathlib import Path

SERIAL = "TESTAMS000001"
ACCESS_CODE = "fixture-access"
TOPIC = f"device/{SERIAL}/report"


@asynccontextmanager
async def printer_broker(tmp_path: Path) -> AsyncIterator[tuple[Broker, int, Path]]:
    """Serve MQTT with a test CA, a synthetic printer identity and password authentication."""
    ca = trustme.CA()
    cert = ca.issue_cert(SERIAL)
    ca_path = tmp_path / "ca.pem"
    cert_path = tmp_path / "printer.pem"
    key_path = tmp_path / "printer-key.pem"
    ca.cert_pem.write_to_path(ca_path)
    cert.cert_chain_pems[0].write_to_path(cert_path)
    cert.private_key_pem.write_to_path(key_path)
    passwords = tmp_path / "broker-users"
    passwords.write_text(f"bblp:{sha512_crypt.using(rounds=2048).hash(ACCESS_CODE)}\n", encoding="utf-8")
    broker = Broker(
        {
            "listeners": {
                "default": {
                    "type": "tcp",
                    "bind": "127.0.0.1:0",
                    "ssl": True,
                    "certfile": str(cert_path),
                    "keyfile": str(key_path),
                },
            },
            "plugins": {
                "amqtt.plugins.authentication.FileAuthPlugin": {"password_file": str(passwords)},
                "amqtt.plugins.topic_checking.TopicAccessControlListPlugin": {
                    "acl": {"bblp": [TOPIC]},
                    "publish_acl": {"bblp": []},
                },
            },
        },
    )
    await broker.start()
    try:
        # aMQTT provides no public getter for its OS-assigned listener port.
        port = broker._servers["default"].instance.sockets[0].getsockname()[1]  # noqa: SLF001
        yield broker, port, ca_path
    finally:
        await broker.shutdown()


async def publish_reports(broker: Broker, reports: Iterable[bytes]) -> None:
    """Wait for the real client subscription before broadcasting synthetic printer reports."""

    async def wait_for_subscription() -> None:
        # aMQTT retains disconnected sessions until its periodic cleanup.
        while not any(session.transitions.is_connected() for session, _ in broker.subscriptions.get(TOPIC, [])):  # noqa: ASYNC110
            await asyncio.sleep(0.01)

    await asyncio.wait_for(wait_for_subscription(), timeout=15)
    context = BrokerContext(broker)
    for report in reports:
        await context.broadcast_message(TOPIC, report, qos=0)


def tray_report(material: str) -> bytes:
    """Build a small synthetic report containing material for one standard AMS tray."""
    return json.dumps(
        {
            "print": {
                "command": "push_status",
                "ams": {
                    "ams_exist_bits": "1",
                    "tray_exist_bits": "1",
                    "ams": [
                        {"id": "0", "tray": [{"id": "0", "tray_type": material}, {"id": "1"}, {"id": "2"}, {"id": "3"}]}
                    ],
                },
            },
        },
    ).encode()


async def test_fresh_report_without_publishing(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Retained and unrelated messages never satisfy the selector and the client only subscribes."""
    async with printer_broker(tmp_path) as (broker, port, ca):
        events = AsyncMock(wraps=broker.plugins_manager.fire_event)
        monkeypatch.setattr(broker.plugins_manager, "fire_event", events)
        await BrokerContext(broker).retain_message(TOPIC, tray_report("STALE"), qos=0)

        def material(report: dict) -> str | None:
            if "ams" in report.get("print", {}):
                return report["print"]["ams"]["ams"][0]["tray"][0]["tray_type"]
            return None

        publishing = asyncio.create_task(
            publish_reports(broker, [b"not JSON", b"[]", b'{"print":{"bed_temper":24}}', tray_report("PETG")]),
        )
        result = await asyncio.to_thread(
            receive_report,
            "127.0.0.1",
            port,
            SERIAL,
            ACCESS_CODE,
            str(ca),
            10,
            material,
            tls_name=SERIAL,
        )
        await publishing
        assert result == "PETG"
        assert all(call.args[0] != BrokerEvents.MESSAGE_RECEIVED for call in events.await_args_list)


async def test_no_fresh_report_times_out(tmp_path: Path) -> None:
    """An idle broker with an old retained report must not produce a snapshot."""
    async with printer_broker(tmp_path) as (broker, port, ca):
        await BrokerContext(broker).retain_message(TOPIC, tray_report("STALE"), qos=0)
        with pytest.raises(TimeoutError, match="fresh"):
            await asyncio.to_thread(
                receive_report,
                "127.0.0.1",
                port,
                SERIAL,
                ACCESS_CODE,
                str(ca),
                1,
                dict,
                tls_name=SERIAL,
            )


async def test_refused_credentials(tmp_path: Path) -> None:
    """The broker rejects the connection when the supplied normal LAN credential is wrong."""
    async with printer_broker(tmp_path) as (_broker, port, ca):
        with pytest.raises(ConnectionError):
            await asyncio.to_thread(
                receive_report,
                "127.0.0.1",
                port,
                SERIAL,
                "wrong",
                str(ca),
                5,
                dict,
                tls_name=SERIAL,
            )


async def test_refused_subscription(tmp_path: Path) -> None:
    """Connect can succeed while the topic ACL refuses this serial."""
    async with printer_broker(tmp_path) as (_broker, port, ca):
        with pytest.raises(ConnectionError, match="subscription"):
            await asyncio.to_thread(
                receive_report,
                "127.0.0.1",
                port,
                "OTHERSERIAL",
                ACCESS_CODE,
                str(ca),
                5,
                dict,
                tls_name=SERIAL,
            )


@pytest.mark.parametrize("mismatch", ["certificate", "name"])
async def test_tls_peer_authentication(tmp_path: Path, mismatch: str) -> None:
    """Both an untrusted certificate and a mismatched name fail the handshake."""
    async with printer_broker(tmp_path) as (_broker, port, ca):
        with pytest.raises(ssl.SSLCertVerificationError):
            await asyncio.to_thread(
                receive_report,
                "127.0.0.1",
                port,
                SERIAL,
                ACCESS_CODE,
                None if mismatch == "certificate" else str(ca),
                5,
                dict,
                tls_name=SERIAL if mismatch == "certificate" else "wrong.example",
            )


async def test_deadline_includes_name_resolution(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A slow system resolver does not extend the operator's deadline."""
    async with printer_broker(tmp_path) as (_broker, port, ca):
        release = Event()
        resolver_entered = Event()

        def delayed_address(*_args: object, **_kwargs: object) -> None:
            resolver_entered.set()
            release.wait(timeout=15)
            raise OSError("Fixture resolver released")

        monkeypatch.setattr("socket.getaddrinfo", delayed_address)
        try:
            with pytest.raises(TimeoutError, match="fresh"):
                await asyncio.to_thread(receive_report, "fixture.invalid", port, SERIAL, ACCESS_CODE, str(ca), 1, dict)
            assert resolver_entered.is_set()
        finally:
            release.set()


@pytest.mark.parametrize("serial", ["", "unit/1", "+", "#"])
def test_only_one_serial_can_be_subscribed(serial: str) -> None:
    """Validate the topic component before opening a connection."""
    with pytest.raises(ValueError, match="serial"):
        receive_report("fixture.invalid", 8883, serial, ACCESS_CODE, None, 5, dict)
