"""Receive one fresh report from an explicitly configured Bambu LAN MQTT broker."""

from __future__ import annotations

import json
import math
import re
import ssl
from concurrent.futures import Future
from concurrent.futures import TimeoutError as FutureTimeoutError
from dataclasses import dataclass
from threading import Thread
from time import monotonic
from typing import TYPE_CHECKING, Generic, TypeVar

import paho.mqtt.client as mqtt

if TYPE_CHECKING:
    import socket
    from collections.abc import Callable

T = TypeVar("T")
_MAX_PORT = 65535
_TIMEOUT = "Timed out waiting for a fresh matching AMS report"


class _PrinterTLS(ssl.SSLContext):
    """Verify the configured certificate identity even when connecting by IP."""

    peer_name: str

    def wrap_socket(self, sock: socket.socket, **kwargs: object) -> ssl.SSLSocket:
        kwargs["server_hostname"] = self.peer_name
        return super().wrap_socket(sock, **kwargs)


@dataclass
class _Subscription(Generic[T]):
    topic: str
    select: Callable[[dict], T | None]
    selected: T | None = None

    def connected(
        self, client: mqtt.Client, _data: object, _flags: mqtt.ConnectFlags, reason: mqtt.ReasonCode, _props: object
    ) -> None:
        if reason.is_failure:
            raise ConnectionError(f"Printer refused MQTT connection: {reason}")
        status, _mid = client.subscribe(self.topic)
        if status != mqtt.MQTT_ERR_SUCCESS:
            raise ConnectionError(f"MQTT subscribe failed: {mqtt.error_string(status)}")

    @staticmethod
    def subscribed(
        _client: mqtt.Client, _data: object, _mid: int, reasons: list[mqtt.ReasonCode], _props: object
    ) -> None:
        if not reasons or any(reason.is_failure for reason in reasons):
            raise ConnectionError("Printer refused the MQTT report subscription")

    def received(self, _client: mqtt.Client, _data: object, message: mqtt.MQTTMessage) -> None:
        if message.retain or message.topic != self.topic or self.selected is not None:
            return
        try:
            report = json.loads(message.payload)
        except (ValueError, RecursionError):
            return
        if isinstance(report, dict):
            self.selected = self.select(report)


def _remaining(deadline: float) -> float:
    seconds = deadline - monotonic()
    if seconds <= 0:
        raise TimeoutError(_TIMEOUT)
    return seconds


def _before_deadline(capture: Callable[[], T], deadline: float) -> T:
    # A system DNS lookup can outlast the TCP connect timeout. Bound the caller's wait too.
    result: Future[T] = Future()

    def run() -> None:
        try:
            value = capture()
        except Exception as exc:  # noqa: BLE001 -- relay network and selector exceptions to the caller
            result.set_exception(exc)
        else:
            result.set_result(value)

    Thread(target=run, name="ams-report", daemon=True).start()
    try:
        return result.result(timeout=_remaining(deadline))
    except FutureTimeoutError as exc:
        raise TimeoutError(_TIMEOUT) from exc


def receive_report(
    host: str,
    port: int,
    serial: str,
    access_code: str,
    ca_file: str | None,
    timeout: float,
    select: Callable[[dict], T | None],
    *,
    tls_name: str | None = None,
) -> T:
    """Return the selector's first non-None result within a single connection deadline."""
    if not re.fullmatch(r"[a-zA-Z0-9]+", serial):
        raise ValueError("Supply the printer's alphanumeric serial number")
    if not host or not access_code or not 1 <= port <= _MAX_PORT:
        raise ValueError("Supply a broker host, port and LAN access code")
    if not math.isfinite(timeout) or timeout <= 0:
        raise ValueError("Timeout must be a positive number of seconds")
    deadline = monotonic() + timeout
    context = _PrinterTLS(ssl.PROTOCOL_TLS_CLIENT)
    context.peer_name = tls_name or host
    if ca_file:
        context.load_verify_locations(cafile=ca_file)
    else:
        context.load_default_certs()

    client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, protocol=mqtt.MQTTv311)
    client.tls_set_context(context)
    client.username_pw_set("bblp", access_code)
    client.connect_timeout = timeout
    subscription = _Subscription(f"device/{serial}/report", select)

    def socket_open(_client: mqtt.Client, _data: object, _sock: socket.socket) -> None:
        # Paho has established TLS and is about to send MQTT credentials.
        _remaining(deadline)

    client.on_socket_open = socket_open
    client.on_connect = subscription.connected
    client.on_subscribe = subscription.subscribed
    client.on_message = subscription.received

    def capture() -> T:
        try:
            client.connect(host, port)
            while subscription.selected is None:
                status = client.loop(timeout=min(1, _remaining(deadline)))
                if status != mqtt.MQTT_ERR_SUCCESS:
                    raise ConnectionError(f"MQTT connection ended: {mqtt.error_string(status)}")
            return subscription.selected
        finally:
            client.disconnect()

    return _before_deadline(capture, deadline)
