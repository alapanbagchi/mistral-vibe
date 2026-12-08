"""The app server's WebSocket transport: one client connection per channel.

Sits below the multiplexer, where ``StdioJsonRpcTransport`` sits, and carries the
same ``{channelId, message}`` frames
([ADR 0023](../../../docs/adr/0023-web-delivery-surface.md)). A client sends and
receives plain JSON-RPC messages: its channel id is its connection's, assigned
here, so a browser never frames anything itself.

Bounds, and what overflowing them does:

- Inbound frames wait in ``inbox_size`` slots for the multiplexer. A client that
  fills them is disconnected and the stream other clients share is unaffected.
  This differs from ``AppServerClient``'s deliberately unbounded handoff, which
  exists so a reader never blocks its own consumer.
- A send the socket does not accept within ``_SEND_TIMEOUT_SECONDS`` abandons
  the connection, so a peer that stopped reading cannot pin a channel.
- ``_sockets`` holds one entry per open connection, dropped when it closes.
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from itertools import count
import json
from typing import Any, Final, Protocol

from vibe.app_server.transport import InvalidJsonRpcMessage, decode_json_rpc_message
from vibe.observability.logging import logger

_MAX_CHANNEL_ID_DIGITS: Final = 16
_INBOX_SIZE: Final = 1024
_SEND_TIMEOUT_SECONDS: Final = 30.0
_CLOSE_ACK_TIMEOUT_SECONDS: Final = 5.0

_MALFORMED_MESSAGE_RESPONSE: Final[dict[str, Any]] = {
    "jsonrpc": "2.0",
    "id": None,
    "error": {"code": -32700, "message": "Malformed JSON-RPC message"},
}


class WebSocketConnectionError(RuntimeError):
    """The connection cannot carry another message."""


class ClientSocket(Protocol):
    """What the transport needs of one WebSocket, as starlette exposes it."""

    async def send_text(self, data: str) -> None: ...
    async def receive_text(self) -> str: ...
    async def close(self) -> None: ...


class ChannelConnection:
    """One client connection, which is one multiplexed channel."""

    def __init__(self, channel_id: str, socket: ClientSocket) -> None:
        self.channel_id = channel_id
        self._socket = socket
        self._send_lock = asyncio.Lock()
        self._close_acknowledged = asyncio.Event()
        self._open = True

    async def pump(self, transport: WebSocketJsonRpcTransport) -> None:
        """Forward this connection's messages until it ends or is too slow.

        A disconnection propagates from the socket, which is the endpoint's to
        interpret; a malformed message is answered and the connection goes on.
        """
        while True:
            raw = await self._socket.receive_text()
            try:
                message = decode_json_rpc_message(raw)
            except InvalidJsonRpcMessage:
                logger.debug("Channel %s sent a malformed message", self.channel_id)
                await self._send(_MALFORMED_MESSAGE_RESPONSE)
                continue
            if not transport.receive(self, message):
                logger.warning(
                    "Channel %s sent faster than the server reads", self.channel_id
                )
                return

    async def send_message(self, message: dict[str, Any]) -> None:
        await self._send(message)

    def acknowledge_close(self) -> None:
        self._close_acknowledged.set()

    async def wait_for_close_acknowledgement(self) -> None:
        try:
            await asyncio.wait_for(
                self._close_acknowledged.wait(), _CLOSE_ACK_TIMEOUT_SECONDS
            )
        except TimeoutError:
            logger.debug(
                "Channel %s closed without an acknowledgement", self.channel_id
            )

    async def shutdown(self) -> None:
        self._open = False
        try:
            await self._socket.close()
        except (RuntimeError, OSError):
            logger.debug("Channel %s was already closed", self.channel_id)

    async def _send(self, message: dict[str, Any]) -> None:
        if not self._open:
            raise WebSocketConnectionError("WebSocket connection is closed")
        try:
            async with self._send_lock:
                await asyncio.wait_for(
                    self._socket.send_text(json.dumps(message, separators=(",", ":"))),
                    _SEND_TIMEOUT_SECONDS,
                )
        except (TimeoutError, RuntimeError, OSError) as e:
            self._open = False
            raise WebSocketConnectionError(
                "WebSocket connection stopped accepting"
            ) from e


class WebSocketJsonRpcTransport:
    """``JsonRpcTransport`` over many WebSocket connections in one process.

    Not a ``ClientLossAwareTransport``: like the stdio stream, only the transport
    ending loses a client. A closing connection closes its channel, whose session
    then parks exactly as a closed multiplexed channel's does.
    """

    def __init__(self, *, inbox_size: int = _INBOX_SIZE) -> None:
        if inbox_size < 1:
            raise ValueError("inbox_size must be positive")
        self._channel_ids = count(1)
        self._sockets: dict[str, ChannelConnection] = {}
        self._inbox: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue(
            maxsize=inbox_size
        )
        self._closed = False

    def attach(self, socket: ClientSocket) -> ChannelConnection:
        """Give ``socket`` a channel of its own."""
        if self._closed:
            raise WebSocketConnectionError("JSON-RPC transport is closed")
        channel_id = str(next(self._channel_ids))
        if len(channel_id) > _MAX_CHANNEL_ID_DIGITS:
            raise WebSocketConnectionError("Exhausted channel ids")
        connection = ChannelConnection(channel_id, socket)
        self._sockets[channel_id] = connection
        return connection

    def receive(self, connection: ChannelConnection, message: dict[str, Any]) -> bool:
        """Admit one message. ``False`` when the connection must stop."""
        return self._push({"channelId": connection.channel_id, "message": message})

    async def close_channel(self, connection: ChannelConnection) -> None:
        """Close ``connection``'s channel after acknowledging it to the client."""
        self._push({"channelId": connection.channel_id, "message": None})
        await connection.wait_for_close_acknowledgement()
        self._sockets.pop(connection.channel_id, None)
        await connection.shutdown()

    async def send(self, message: dict[str, Any]) -> None:
        """Deliver one frame the multiplexer addressed to a channel."""
        if self._closed:
            raise RuntimeError("JSON-RPC transport is closed")
        channel_id = message.get("channelId")
        connection = (
            self._sockets.get(channel_id) if isinstance(channel_id, str) else None
        )
        if connection is None:
            logger.debug("Dropped a message for channel %s: it is gone", channel_id)
            return
        inner = message.get("message")
        if inner is None:
            # The multiplexer acknowledging a close. The client closed its
            # connection, so there is nobody left to deliver it to.
            connection.acknowledge_close()
            return
        # The browser never sees the multiplexer's framing: its channel is its
        # connection.
        try:
            await connection.send_message(inner)
        except WebSocketConnectionError:
            logger.debug("Channel %s stopped accepting messages", channel_id)

    async def messages(self) -> AsyncIterator[dict[str, Any]]:
        while (frame := await self._inbox.get()) is not None:
            yield frame

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        self._end_inbox()
        await asyncio.gather(
            *(connection.shutdown() for connection in tuple(self._sockets.values()))
        )
        self._sockets.clear()

    def _end_inbox(self) -> None:
        while True:
            try:
                self._inbox.put_nowait(None)
                return
            except asyncio.QueueFull:
                # Serving is ending: one admitted frame is not worth a hang.
                try:
                    self._inbox.get_nowait()
                except asyncio.QueueEmpty:
                    return

    def _push(self, frame: dict[str, Any] | None) -> bool:
        try:
            self._inbox.put_nowait(frame)
        except asyncio.QueueFull:
            return False
        return True
