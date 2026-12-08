from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
import json
from pathlib import Path
import socket
from typing import Any

import httpx
import pytest
import pytest_asyncio
from websockets.asyncio.client import ClientConnection, connect
from websockets.exceptions import InvalidStatus

from vibe.app_server._process_services import ProcessServices
from vibe.app_server.client import AppServerClient
from vibe.app_server.protocol import ClientCapabilities, ClientInfo
from vibe.app_server.transport import decode_json_rpc_message
from vibe.app_server.web.entrypoint import TOKEN_ENV_VAR, parse_arguments, resolve_token
from vibe.app_server.web.host import HEALTH_PATH, WS_PATH, WebAccess, serve_web
from vibe.app_server.web.transport import WebSocketJsonRpcTransport

pytestmark = pytest.mark.timeout(60)

_TOKEN = "test-token"
_STARTUP_TIMEOUT_SECONDS = 30.0


class WebSocketClientTransport:
    """One socket's client side: plain JSON-RPC messages, no channel framing."""

    def __init__(self, connection: ClientConnection) -> None:
        self._connection = connection

    async def send(self, message: dict[str, Any]) -> None:
        await self._connection.send(json.dumps(message, separators=(",", ":")))

    async def messages(self) -> AsyncIterator[dict[str, Any]]:
        async for raw in self._connection:
            yield decode_json_rpc_message(raw)

    async def close(self) -> None:
        await self._connection.close()


class FakeSocket:
    """A client socket the test drives by hand."""

    def __init__(self) -> None:
        self.incoming: asyncio.Queue[str] = asyncio.Queue()
        self.sent: list[dict[str, Any]] = []
        self.closed = False

    async def send_text(self, data: str) -> None:
        self.sent.append(json.loads(data))

    async def receive_text(self) -> str:
        return await self.incoming.get()

    async def close(self) -> None:
        self.closed = True


def _ws_url(access: WebAccess, *, token: str | None = _TOKEN) -> str:
    url = f"ws://127.0.0.1:{access.port}{WS_PATH}"
    return url if token is None else f"{url}?token={token}"


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.bind(("127.0.0.1", 0))
        return int(probe.getsockname()[1])


async def _wait_until_serving(access: WebAccess) -> None:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + _STARTUP_TIMEOUT_SECONDS
    while True:
        try:
            async with connect(_ws_url(access)):
                return
        except OSError:
            if loop.time() > deadline:
                raise
            await asyncio.sleep(0.05)


@pytest_asyncio.fixture
async def web_host(process_services: ProcessServices) -> AsyncIterator[WebAccess]:
    access = WebAccess(token=_TOKEN, port=_free_port())
    stop = asyncio.Event()
    hosting = asyncio.create_task(
        serve_web(process_services, access, "127.0.0.1", stop=stop)
    )
    await _wait_until_serving(access)
    try:
        yield access
    finally:
        stop.set()
        await asyncio.wait_for(hosting, _STARTUP_TIMEOUT_SECONDS)


@pytest.mark.asyncio
async def test_a_connection_initializes_and_lists_sessions_over_the_socket(
    web_host: WebAccess,
) -> None:
    """The proof of the phase: a real client, a real socket, no new protocol."""
    async with connect(_ws_url(web_host)) as connection:
        client = AppServerClient(WebSocketClientTransport(connection))
        try:
            response = await client.initialize(ClientInfo(name="web-test", version="1"))
            await client.notify("initialized")
            sessions = await client.request("session/list", {})
        finally:
            await client.close()

    assert response.server_info.name
    assert isinstance(sessions.get("items"), list)


@pytest.mark.asyncio
async def test_a_session_snapshot_reaches_the_client_over_the_socket(
    web_host: WebAccess, tmp_path: Path
) -> None:
    """What the UI reduces: the snapshot the app server already publishes."""
    async with connect(_ws_url(web_host)) as connection:
        client = AppServerClient(WebSocketClientTransport(connection))
        try:
            await client.initialize(
                ClientInfo(name="web-test", version="1"),
                ClientCapabilities(
                    callback_kinds=["approval", "user_input"], idle_session_release=True
                ),
            )
            await client.notify("initialized")
            started = await client.request(
                "session/start",
                {"agentConfig": {"cwd": str(tmp_path), "headless": True}},
            )
        finally:
            await client.close()

    state = started["state"]
    assert state["format"] == "vibe.public-session-state/v1"
    assert state["session"]["id"]
    assert isinstance(state["eventId"], int)


@pytest.mark.asyncio
async def test_a_connection_without_the_token_is_refused(web_host: WebAccess) -> None:
    with pytest.raises(InvalidStatus):
        async with connect(_ws_url(web_host, token=None)):
            pass


@pytest.mark.asyncio
async def test_a_connection_with_a_wrong_token_is_refused(web_host: WebAccess) -> None:
    with pytest.raises(InvalidStatus):
        async with connect(_ws_url(web_host, token="not-the-token")):
            pass


@pytest.mark.asyncio
async def test_one_connection_closing_leaves_another_serving(
    web_host: WebAccess,
) -> None:
    """Each connection is its own channel, and its close closes only that one."""
    async with connect(_ws_url(web_host)) as first:
        first_client = AppServerClient(WebSocketClientTransport(first))
        await first_client.initialize(ClientInfo(name="web-one", version="1"))
        await first_client.notify("initialized")

        async with connect(_ws_url(web_host)) as second:
            second_client = AppServerClient(WebSocketClientTransport(second))
            await second_client.initialize(ClientInfo(name="web-two", version="1"))
            await second_client.notify("initialized")
            await first_client.close()

            sessions = await second_client.request("session/list", {})
            await second_client.close()

        assert isinstance(sessions.get("items"), list)


@pytest.mark.asyncio
async def test_the_document_exchanges_the_token_for_a_cookie(
    web_host: WebAccess,
) -> None:
    """A browser opening the port with the token gets the page, not a 404.

    The token leaves the address bar: the exchange answers a redirect and the
    document is then served against the cookie it set.
    """
    url = f"http://127.0.0.1:{web_host.port}/"
    async with httpx.AsyncClient() as http:
        refused = await http.get(url)
        exchange = await http.get(url, params={"token": _TOKEN})

    assert refused.status_code == 401
    assert "access token" in refused.text
    assert exchange.status_code == 303
    assert exchange.headers["location"] == "./"
    assert "vibe_web_session" in exchange.headers["set-cookie"]


@pytest.mark.asyncio
async def test_the_health_route_needs_the_token(web_host: WebAccess) -> None:
    url = f"http://127.0.0.1:{web_host.port}{HEALTH_PATH}"
    async with httpx.AsyncClient() as http:
        refused = await http.get(url)
        served = await http.get(url, params={"token": _TOKEN})

    assert refused.status_code == 401
    assert served.status_code == 200
    assert served.json()["status"] == "ok"


@pytest.mark.asyncio
async def test_a_malformed_message_is_answered_and_the_connection_goes_on() -> None:
    transport = WebSocketJsonRpcTransport()
    socket_under_test = FakeSocket()
    connection = transport.attach(socket_under_test)
    frames = transport.messages()
    socket_under_test.incoming.put_nowait("not a message")
    socket_under_test.incoming.put_nowait(
        '{"jsonrpc":"2.0","id":1,"method":"initialize"}'
    )
    pumping = asyncio.create_task(connection.pump(transport))
    try:
        frame = await asyncio.wait_for(anext(frames), 5)
    finally:
        pumping.cancel()

    assert socket_under_test.sent[0]["error"]["code"] == -32700
    assert frame == {
        "channelId": connection.channel_id,
        "message": {"jsonrpc": "2.0", "id": 1, "method": "initialize"},
    }


def test_a_full_inbox_refuses_the_message_rather_than_blocking() -> None:
    transport = WebSocketJsonRpcTransport(inbox_size=1)
    connection = transport.attach(FakeSocket())

    assert transport.receive(connection, {"jsonrpc": "2.0", "id": 1}) is True
    assert transport.receive(connection, {"jsonrpc": "2.0", "id": 2}) is False


@pytest.mark.asyncio
async def test_closing_a_channel_waits_for_its_acknowledgement() -> None:
    transport = WebSocketJsonRpcTransport()
    socket_under_test = FakeSocket()
    connection = transport.attach(socket_under_test)

    closing = asyncio.create_task(transport.close_channel(connection))
    await asyncio.sleep(0)
    await transport.send({"channelId": connection.channel_id, "message": None})
    await asyncio.wait_for(closing, 5)

    assert socket_under_test.closed
    assert transport.attach(FakeSocket()).channel_id != connection.channel_id


def test_a_non_loopback_bind_without_a_token_is_refused(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Publishing a reachable shell has to be deliberate."""
    monkeypatch.delenv(TOKEN_ENV_VAR, raising=False)
    args = parse_arguments(["--host", "0.0.0.0"])

    with pytest.raises(SystemExit):
        resolve_token(args)


def test_an_explicit_token_wins_over_the_stored_one(
    config_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv(TOKEN_ENV_VAR, raising=False)

    assert resolve_token(parse_arguments(["--token", "given"])) == "given"

    monkeypatch.setenv(TOKEN_ENV_VAR, "from-env")
    assert resolve_token(parse_arguments(["--host", "0.0.0.0"])) == "from-env"
    assert (config_dir / "web" / "token").exists() is False


def test_a_loopback_bind_reuses_the_token_it_stored(
    config_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv(TOKEN_ENV_VAR, raising=False)

    generated = resolve_token(parse_arguments([]))

    assert resolve_token(parse_arguments([])) == generated
    assert (config_dir / "web" / "token").read_text("utf-8") == generated
