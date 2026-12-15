"""Unit tests for SubscriptionTree.send dead-socket cleanup (#230).

The old cleanup called self.remove(path, websocket) from inside the subscriber loop, which
(a) on the terminal node mutated the set being iterated - RuntimeError, aborting delivery to
the remaining live subscribers - and (b) on an ancestor node walked *down* the remaining path
and removed at the wrong node (KeyError when the deeper node existed, silent leak otherwise).
Dead sockets must be collected during iteration and discarded from the current node after it.
"""

import asyncio
import json
from unittest.mock import AsyncMock

import pytest
from starlette.websockets import WebSocket, WebSocketState

from spoolman.api.v1 import filament
from spoolman.ws import WebsocketManager


class _FakeWS:
    """Stand-in websocket with controllable connection state and a send recorder."""

    client = None

    def __init__(self, *, dead: bool = False, fail: bool = False) -> None:
        state = WebSocketState.DISCONNECTED if dead else WebSocketState.CONNECTED
        self.client_state = state
        self.application_state = state
        self.fail = fail
        self.sent: list[str] = []

    async def send_text(self, text: str) -> None:
        if self.fail:
            # What starlette raises when the socket began closing after the state check above.
            raise RuntimeError("connection is closing")
        self.sent.append(text)


class _FakeEvent:
    """Duck-typed Event that counts wire-format serializations."""

    def __init__(self) -> None:
        self.serializations = 0

    def model_dump_json(self, *, exclude_none: bool) -> str:
        assert exclude_none
        self.serializations += 1
        return "{}"


async def test_listener_exits_cleanly_after_failed_broadcast(monkeypatch: pytest.MonkeyPatch) -> None:
    """A failed write disconnects Starlette's application side before the next receive (#633)."""
    manager = WebsocketManager()
    monkeypatch.setattr(filament, "websocket_manager", manager)
    receive = AsyncMock(side_effect=[{"type": "websocket.connect"}, {"type": "websocket.disconnect", "code": 1006}])
    send = AsyncMock(side_effect=[None, OSError("connection lost")])
    websocket = WebSocket({"type": "websocket"}, receive, send)

    listener = asyncio.create_task(filament.notify_any(websocket))
    # The ASGI accept completes synchronously. Yield until the listener sleeps before its first read.
    await asyncio.sleep(0)
    try:
        assert manager.has_subscribers(("filament",))
        await manager.send(("filament", "5"), _FakeEvent())
        assert websocket.application_state is WebSocketState.DISCONNECTED
        assert websocket.client_state is WebSocketState.CONNECTED
        assert not manager.has_subscribers(("filament",))
    finally:
        await asyncio.wait_for(listener, timeout=5)


async def test_listener_replies_to_ping_and_unsubscribes_on_disconnect(monkeypatch: pytest.MonkeyPatch) -> None:
    manager = WebsocketManager()
    monkeypatch.setattr(filament, "websocket_manager", manager)
    receive = AsyncMock(
        side_effect=[
            {"type": "websocket.connect"},
            {"type": "websocket.receive", "text": "ping"},
            {"type": "websocket.disconnect", "code": 1000},
        ],
    )
    send = AsyncMock()
    websocket = WebSocket({"type": "websocket"}, receive, send)

    await filament.notify_any(websocket)

    assert [call.args[0]["type"] for call in send.await_args_list] == ["websocket.accept", "websocket.send"]
    assert json.loads(send.await_args.args[0]["text"]) == {"status": "healthy"}
    assert not manager.has_subscribers(("filament",))


async def test_event_is_serialized_once_for_all_matching_subscribers():
    manager = WebsocketManager()
    subscribers = [_FakeWS() for _ in range(4)]
    for pool, subscriber in zip([(), ("spool",), ("spool",), ("spool", "5")], subscribers, strict=True):
        manager.connect(pool, subscriber)
    event = _FakeEvent()
    await manager.send(("spool", "5"), event)
    assert event.serializations == 1
    assert all(subscriber.sent == ["{}"] for subscriber in subscribers)


async def test_event_without_matching_subscribers_skips_serialization():
    manager = WebsocketManager()
    manager.connect(("spool", "6"), _FakeWS())
    event = _FakeEvent()
    await manager.send(("spool", "5"), event)
    assert event.serializations == 0


async def test_sole_dead_subscriber_is_removed_without_erroring():
    m = WebsocketManager()
    dead = _FakeWS(dead=True)
    m.connect(("spool", "5"), dead)

    await m.send(("spool", "5"), _FakeEvent())  # old code: RuntimeError (set mutated mid-iteration)

    assert m.has_subscribers(("spool", "5")) is False  # actually cleaned up


async def test_dead_ancestor_subscriber_does_not_break_delivery_to_deeper_node():
    m = WebsocketManager()
    dead_all_spools = _FakeWS(dead=True)
    live_specific = _FakeWS()
    m.connect(("spool",), dead_all_spools)
    m.connect(("spool", "5"), live_specific)

    await m.send(("spool", "5"), _FakeEvent())  # old code: KeyError (removed at the wrong node)

    assert live_specific.sent == ["{}"]
    # The dead ancestor is gone from its own node; the live deeper subscriber remains.
    assert m.has_subscribers(("spool", "9")) is False
    assert m.has_subscribers(("spool", "5")) is True


async def test_live_sibling_still_receives_when_a_dead_socket_shares_the_node():
    m = WebsocketManager()
    dead = _FakeWS(dead=True)
    live = _FakeWS()
    m.connect(("spool", "5"), dead)
    m.connect(("spool", "5"), live)

    await m.send(("spool", "5"), _FakeEvent())

    assert live.sent == ["{}"]
    await m.send(("spool", "5"), _FakeEvent())
    assert live.sent == ["{}", "{}"]


async def test_dead_socket_stops_reappearing_on_subsequent_sends():
    m = WebsocketManager()
    dead = _FakeWS(dead=True)
    m.connect(("spool",), dead)

    await m.send(("spool", "5"), _FakeEvent())
    await m.send(("spool", "5"), _FakeEvent())  # old code: leaked and re-triggered every send

    assert m.has_subscribers(("spool",)) is False


class _OrderedSubscribers(list):
    """Quacks like the subscriber set, but iterates in insertion order.

    Set iteration order is unspecified, so a same-node starvation test that relies on the
    failing socket being visited *before* the live one would pass by luck half the time.
    Swapping in this stand-in makes that ordering deterministic.
    """

    def add(self, item: object) -> None:
        if item not in self:
            self.append(item)

    def discard(self, item: object) -> None:
        if item in self:
            self.remove(item)


async def test_failing_write_is_swallowed_and_drops_the_subscriber():
    """A socket reporting CONNECTED can still raise on write; that must not escape send()."""
    m = WebsocketManager()
    failing = _FakeWS(fail=True)
    m.connect(("spool", "5"), failing)

    await m.send(("spool", "5"), _FakeEvent())  # old code: RuntimeError escapes the loop

    assert m.has_subscribers(("spool", "5")) is False  # and it does not fail again next time


async def test_disconnect_after_failed_write_does_not_raise():
    """The endpoint's WebSocketDisconnect handler removes a socket send() already dropped."""
    m = WebsocketManager()
    failing = _FakeWS(fail=True)
    live = _FakeWS()
    m.connect(("spool", "5"), failing)
    m.connect(("spool", "5"), live)

    await m.send(("spool", "5"), _FakeEvent())  # drops `failing` from the tree

    m.disconnect(("spool", "5"), failing)  # old code: KeyError from set.remove
    m.disconnect(("spool", "9"), failing)  # a path that was never subscribed is also a no-op

    assert m.has_subscribers(("spool", "5")) is True  # the live sibling is untouched
    m.disconnect(("spool", "5"), live)
    assert m.has_subscribers(("spool", "5")) is False


async def test_failing_write_does_not_starve_deeper_subscribers():
    """The descent into child nodes happens after the loop, so an escaping error skipped it."""
    m = WebsocketManager()
    failing = _FakeWS(fail=True)
    deeper = _FakeWS()
    m.connect(("spool",), failing)
    m.connect(("spool", "5"), deeper)

    await m.send(("spool", "5"), _FakeEvent())

    assert deeper.sent == ["{}"]


async def test_failing_write_does_not_starve_live_siblings_on_the_same_node():
    m = WebsocketManager()
    failing = _FakeWS(fail=True)
    live = _FakeWS()
    m.connect(("spool", "5"), failing)
    m.connect(("spool", "5"), live)

    # Force the failing socket to be visited first (see _OrderedSubscribers).
    node = m.tree.children["spool"].children["5"]
    node.subscribers = _OrderedSubscribers([failing, live])

    await m.send(("spool", "5"), _FakeEvent())

    assert live.sent == ["{}"]
    assert list(node.subscribers) == [live]


@pytest.mark.parametrize("disconnect", [False, True], ids=["connect", "disconnect"])
async def test_subscription_change_during_write_preserves_delivery(*, disconnect: bool) -> None:
    manager = WebsocketManager()
    started = asyncio.Event()
    resume = asyncio.Event()

    class SlowSocket(_FakeWS):
        async def send_text(self, text: str) -> None:
            started.set()
            await resume.wait()
            await super().send_text(text)

    slow = SlowSocket()
    arriving = _FakeWS()
    child = _FakeWS()
    manager.connect((), slow)
    manager.connect(("spool", "5"), child)

    broadcast = asyncio.create_task(manager.send(("spool", "5"), _FakeEvent()))
    await asyncio.wait_for(started.wait(), timeout=5)
    if disconnect:
        manager.disconnect((), slow)
    else:
        manager.connect((), arriving)
    resume.set()
    await broadcast

    assert child.sent == ["{}"]
    assert arriving.sent == []
    await manager.send(("spool", "5"), _FakeEvent())
    assert child.sent == ["{}", "{}"]
    assert slow.sent == (["{}"] if disconnect else ["{}", "{}"])
    assert arriving.sent == ([] if disconnect else ["{}"])
