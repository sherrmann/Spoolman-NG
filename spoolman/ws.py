"""Websocket functionality."""

import asyncio
import logging

from fastapi import WebSocket
from starlette.websockets import WebSocketDisconnect, WebSocketState

from spoolman.api.v1.models import Event

logger = logging.getLogger(__name__)


class SubscriptionTree:
    """Subscription tree.

    This is a tree structure that allows us to efficiently send messages to
    all websockets that are subscribed to a certain pool of events.

    You can subscribe to different levels of the tree, for example:
    - ("vendor", "1") will subscribe to events for vendor 1
    - ("vendor") will subscribe to events for all vendors
    - () will subscribe to events for all vendors, filaments and spools
    """

    def __init__(self) -> None:
        """Initialize."""
        self.children: dict[str, SubscriptionTree] = {}
        self.subscribers: set[WebSocket] = set()

    def add(self, path: tuple[str, ...], websocket: WebSocket) -> None:
        """Add a websocket to the subscription tree."""
        if len(path) == 0:
            self.subscribers.add(websocket)
        else:
            if path[0] not in self.children:
                self.children[path[0]] = SubscriptionTree()
            self.children[path[0]].add(path[1:], websocket)

    def remove(self, path: tuple[str, ...], websocket: WebSocket) -> None:
        """Remove a websocket from the subscription tree.

        Removing a websocket that is not present is a no-op: send() drops sockets whose write
        failed, and the endpoint's WebSocketDisconnect handler then removes them a second time.
        """
        if len(path) == 0:
            self.subscribers.discard(websocket)
        elif path[0] in self.children:
            self.children[path[0]].remove(path[1:], websocket)

    def has_any_subscriber(self) -> bool:
        """Whether this subtree contains at least one subscriber anywhere within it."""
        if self.subscribers:
            return True
        return any(child.has_any_subscriber() for child in self.children.values())

    async def send(self, path: tuple[str, ...], evt: Event, message: str | None = None) -> None:
        """Send a message to all websockets in this branch of the tree."""
        # Broadcast to all subscribers on this level. Dead sockets are collected and
        # discarded from THIS node after the loop (#230): removing inside the loop
        # mutated the set being iterated (aborting delivery to the remaining live
        # subscribers), and self.remove(path, ...) walked down the remaining path,
        # targeting the wrong node — the dead socket was never actually cleaned up.
        dead: list[WebSocket] = []
        # A handler can connect or disconnect while an earlier send_text is awaiting I/O.
        for websocket in tuple(self.subscribers):
            if (
                websocket.client_state == WebSocketState.DISCONNECTED  # noqa: PLR1714
                or websocket.application_state == WebSocketState.DISCONNECTED
            ):
                # A bad disconnection may have occurred
                dead.append(websocket)
            elif (
                websocket.client_state == WebSocketState.CONNECTED
                and websocket.application_state == WebSocketState.CONNECTED
            ):
                # exclude_none mirrors the REST endpoints' response_model_exclude_none=True so that
                # websocket payloads and REST responses have an identical shape. Without this, unset
                # fields arrive as explicit `null` over the websocket but are omitted over REST, which
                # trips up clients that distinguish the two (e.g. the spool list's price fallback).
                try:
                    if message is None:
                        message = evt.model_dump_json(exclude_none=True)
                    await websocket.send_text(message)
                except Exception:  # noqa: BLE001 - any write failure means this socket is done
                    # The state check above is a TOCTOU: a socket can start closing between the
                    # check and the write, and starlette then raises "connection is closing". If
                    # that escaped, it would skip every remaining subscriber on this node, the
                    # cleanup below, and the descent into the child nodes - one dying client
                    # starving the whole pool for that event.
                    logger.debug(
                        "Dropping a subscriber that could not be written to",
                        exc_info=True,
                    )
                    dead.append(websocket)

        for websocket in dead:
            self.subscribers.discard(websocket)
            logger.info(
                "Forcing disconnection of client %s",
                websocket.client.host if websocket.client else "?",
            )

        # Send the message further down the tree
        if len(path) > 0 and path[0] in self.children:
            await self.children[path[0]].send(path[1:], evt, message)


class WebsocketManager:
    """Websocket manager."""

    def __init__(self) -> None:
        """Initialize."""
        self.tree = SubscriptionTree()

    async def listen(self, pool: tuple[str, ...], websocket: WebSocket) -> None:
        """Serve a subscription and release it when the connection ends."""
        await websocket.accept()
        self.connect(pool, websocket)
        try:
            while True:
                await asyncio.sleep(0.5)
                # A failed broadcast can mark the application disconnected during this wait.
                if websocket.application_state is not WebSocketState.CONNECTED:
                    break
                ping = await websocket.receive_text()
                if ping and websocket.application_state is WebSocketState.CONNECTED:
                    await websocket.send_json({"status": "healthy"})
        except WebSocketDisconnect:
            return
        finally:
            self.disconnect(pool, websocket)

    def connect(self, pool: tuple[str, ...], websocket: WebSocket) -> None:
        """Connect a websocket."""
        self.tree.add(pool, websocket)
        logger.info(
            "Client %s is now listening on pool %s",
            websocket.client.host if websocket.client else "?",
            ",".join(pool),
        )

    def disconnect(self, pool: tuple[str, ...], websocket: WebSocket) -> None:
        """Disconnect a websocket."""
        self.tree.remove(pool, websocket)
        logger.info(
            "Client %s has stopped listening on pool %s",
            websocket.client.host if websocket.client else "?",
            ",".join(pool),
        )

    async def send(self, pool: tuple[str, ...], evt: Event) -> None:
        """Send a message to all websockets in a pool."""
        await self.tree.send(pool, evt)

    def has_subscribers(self, pool: tuple[str, ...]) -> bool:
        """Whether an event published on `pool` would reach any subscriber.

        True if a subscriber sits on an ancestor of `pool` (including the root, which receives every
        event), on `pool` itself, or anywhere in the subtree beneath it. Used to skip the #130
        dependency fan-out entirely when nobody is listening for spool events.
        """
        node = self.tree
        if node.subscribers:  # root subscribers receive everything
            return True
        for part in pool:
            child = node.children.get(part)
            if child is None:
                return False
            node = child
            if node.subscribers:
                return True
        return node.has_any_subscriber()


websocket_manager = WebsocketManager()

# Tag scans get their own manager, and therefore their own subscription tree, rather than a
# new resource in the one above.
#
# SubscriptionTree.send broadcasts to subscribers at every level along the path, and the root
# endpoint /api/v1/ subscribes with pool () -- "listen to any changes". Putting scans in the
# shared tree would push a novel resource into every existing root consumer's stream, which is
# an API v1 compatibility problem for no benefit: a scan is not a change to any data, and the
# clients that want scans want to filter them by reader rather than by entity.
#
# Pools here are (reader_id,) with () meaning "every reader", so the tree's propagate-along-the-
# path behaviour gives "follow all readers" for free.
scan_websocket_manager = WebsocketManager()
