"""Serving the app server and the web client over WebSocket ([ADR 0023](../../../docs/adr/0023-web-delivery-surface.md)).

The host adds no session, lease or approval logic: each WebSocket connection
becomes one channel of the existing multiplexed host, so a connection that closes
parks its session and a later ``session/resume`` reattaches it.

Two access classes, declared by the route rather than by a middleware:

- ``/`` needs a credential, and is where a browser exchanges it for a cookie.
- ``/assets/*`` never does: a ``<script src>`` cannot carry a header, and the
  client's code is not the secret. Everything it renders is gated by ``/ws``.
- ``/ws`` and ``/healthz`` need a credential, presented as the cookie, the
  ``x-vibe-token`` header, or ``?token=``.
"""

from __future__ import annotations

import asyncio
import base64
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
import hashlib
import hmac
import secrets
import time
from typing import TYPE_CHECKING, Any, Final
from urllib.parse import urlencode

from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import HTMLResponse, JSONResponse, RedirectResponse, Response
from starlette.routing import Route, WebSocketRoute
from starlette.websockets import WebSocket, WebSocketDisconnect

from vibe.app_server.transport import JsonRpcTransport
from vibe.app_server.web._assets import Asset, read_asset, read_index
from vibe.app_server.web.transport import (
    WebSocketConnectionError,
    WebSocketJsonRpcTransport,
)
from vibe.observability.logging import logger

if TYPE_CHECKING:
    from vibe.app_server._process_services import ProcessServices

INDEX_PATH: Final = "/"
ASSETS_PREFIX: Final = "/assets"
WS_PATH: Final = "/ws"
HEALTH_PATH: Final = "/healthz"
TOKEN_QUERY_PARAMETER: Final = "token"
TOKEN_HEADER: Final = "x-vibe-token"
SESSION_COOKIE: Final = "vibe_web_session"
COOKIE_TTL_SECONDS: Final = 12 * 60 * 60

WS_PING_INTERVAL_SECONDS: Final = 20.0
WS_PING_TIMEOUT_SECONDS: Final = 20.0
"""A peer that stops answering a ping is gone: a phone that slept must reconnect
rather than hold a socket the server still counts as live."""

_LOOPBACK_HOSTS: Final = frozenset({"127.0.0.1", "::1", "localhost"})
_CROSS_SITE: Final = "cross-site"
_NO_STORE: Final = {"cache-control": "no-store"}
_COMMON_HEADERS: Final = {
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
}
_ASSET_CACHE: Final = {"cache-control": "no-cache"}
_COOKIE_PART_COUNT: Final = 3


def is_loopback(host: str) -> bool:
    return host in _LOOPBACK_HOSTS


@dataclass(frozen=True, slots=True)
class WebAccess:
    """Who may connect, from where, and how the credential travels."""

    token: str
    port: int
    origins: Sequence[str] = field(default_factory=tuple)
    tls: bool = False
    """Whether the listener itself terminates TLS. ``Secure`` follows this, never
    a forwarded header: a proxy's word is not the connection's."""

    def allowed_origins(self) -> frozenset[str]:
        own = frozenset(
            f"http://{_host_port(host, self.port)}"
            for host in (*_LOOPBACK_HOSTS, "localhost")
        )
        return own | frozenset(self.origins)

    def token_matches(self, presented: str | None) -> bool:
        return presented is not None and secrets.compare_digest(presented, self.token)

    def authorizes(
        self,
        *,
        origin: str | None,
        authority: str,
        token: str | None,
        cookie: str | None,
        fetch_site: str | None,
    ) -> bool:
        """A valid credential, from an origin the browser may be on.

        No ``Origin`` means no browser (a scripted client, which the token alone
        gates); a browser always sends one, so a stale one is refused to keep a
        different site from driving a forwarded port. ``Sec-Fetch-Site:
        cross-site`` is refused for the same reason, and because a request that
        says so is never a top-level navigation to us.
        """
        if fetch_site == _CROSS_SITE:
            return False
        if origin is not None and origin not in self.allowed_origins():
            return False
        if self.token_matches(token):
            return True
        return self.accepts_cookie(cookie, authority)

    def issue_cookie(self, authority: str) -> str:
        """A signed statement that this authority presented the token."""
        issued_at = int(time.time())
        return _signed(self.token, authority, issued_at, issued_at + COOKIE_TTL_SECONDS)

    def accepts_cookie(self, value: str | None, authority: str) -> bool:
        if value is None:
            return False
        parsed = _parse_cookie(value)
        if parsed is None:
            return False
        issued_at, expires_at, signature = parsed
        if expires_at <= int(time.time()) or issued_at > expires_at:
            return False
        expected = _signature(self.token, authority, issued_at, expires_at)
        return secrets.compare_digest(signature, expected)


def _signature(token: str, authority: str, issued_at: int, expires_at: int) -> bytes:
    message = f"{authority}\n{issued_at}\n{expires_at}".encode()
    return hmac.new(token.encode("utf-8"), message, hashlib.sha256).digest()


def _signed(token: str, authority: str, issued_at: int, expires_at: int) -> str:
    signature = base64.urlsafe_b64encode(
        _signature(token, authority, issued_at, expires_at)
    ).decode("ascii")
    return f"{issued_at}.{expires_at}.{signature}"


def _parse_cookie(value: str) -> tuple[int, int, bytes] | None:
    parts = value.split(".")
    if len(parts) != _COOKIE_PART_COUNT:
        return None
    issued, expires, encoded = parts
    if not issued.isdigit() or not expires.isdigit():
        return None
    try:
        signature = base64.urlsafe_b64decode(encoded.encode("ascii"))
    except (ValueError, TypeError):
        return None
    return int(issued), int(expires), signature


async def serve_web(
    services: ProcessServices,
    access: WebAccess,
    host: str,
    *,
    stop: asyncio.Event | None = None,
) -> None:
    """Serve until the HTTP server ends or ``stop`` is set.

    ``services`` is the process's own ([ADR 0019](../../../docs/adr/0019-process-services.md)):
    the caller builds it and closes it, as every entry point does.
    """
    import uvicorn

    from vibe._experimental_harness import require_experimental_harness
    from vibe.app_server._serving import serve_with

    require_experimental_harness()

    from vibe.app_server._plugins import packaged_cli_plugin_root

    transport = WebSocketJsonRpcTransport()
    app = create_web_app(transport, access)
    server = uvicorn.Server(
        uvicorn.Config(
            app,
            host=host,
            port=access.port,
            lifespan="off",
            access_log=False,
            log_config=None,
            server_header=False,
            date_header=False,
            # Stated, not defaulted: the ping is how a slept phone is noticed,
            # and compressing each frame costs more than the frames save.
            ws_ping_interval=WS_PING_INTERVAL_SECONDS,
            ws_ping_timeout=WS_PING_TIMEOUT_SECONDS,
            ws_per_message_deflate=False,
        )
    )
    serving = asyncio.create_task(
        serve_with(
            transport,
            services,
            multiplex=True,
            additional_builtin_plugin_roots=(packaged_cli_plugin_root(),),
            agent_socket=None,
        )
    )
    stop_watcher: asyncio.Task[None] | None = None
    if stop is not None:
        stop_watcher = asyncio.create_task(_stop_when_set(stop, server))
    try:
        services.worktrees.schedule_startup_sweep()
        await server.serve()
    finally:
        if stop_watcher is not None:
            stop_watcher.cancel()
        # Ending the stream parks the sessions still running, as for any
        # multiplexed host, so it has to finish before the caller stops the
        # services it owns.
        await transport.close()
        try:
            await serving
        except Exception:
            logger.exception("Web host stopped unexpectedly")


async def _stop_when_set(stop: asyncio.Event, server: Any) -> None:
    await stop.wait()
    server.should_exit = True


def create_web_app(transport: JsonRpcTransport, access: WebAccess) -> Starlette:
    """The ASGI app: the client's document, its assets, the socket, a health route."""

    async def index(request: Request) -> Response:
        authority = _authority(request.headers, access)
        presented = request.query_params.get(TOKEN_QUERY_PARAMETER)
        browser_ok = _origin_allowed(request.headers, access)
        if presented is not None and access.token_matches(presented) and browser_ok:
            return _cookie_handoff(access, authority, request.query_params)
        if not access.authorizes(
            origin=request.headers.get("origin"),
            authority=authority,
            token=request.headers.get(TOKEN_HEADER),
            cookie=request.cookies.get(SESSION_COOKIE),
            fetch_site=request.headers.get("sec-fetch-site"),
        ):
            return HTMLResponse(
                _sign_in_page(), status_code=401, headers=_document_headers(access)
            )
        from vibe import __version__

        return _asset_response(
            request, read_index(__version__), extra=_document_headers(access)
        )

    async def assets(request: Request) -> Response:
        asset = read_asset(request.path_params["path"])
        if asset is None:
            return Response(status_code=404, headers=_COMMON_HEADERS)
        return _asset_response(request, asset, extra=_ASSET_CACHE)

    async def health(request: Request) -> Response:
        if not access.authorizes(
            origin=request.headers.get("origin"),
            authority=_authority(request.headers, access),
            token=_presented_token(
                request.headers, request.query_params.get(TOKEN_QUERY_PARAMETER)
            ),
            cookie=request.cookies.get(SESSION_COOKIE),
            fetch_site=request.headers.get("sec-fetch-site"),
        ):
            return JSONResponse(
                {"error": "unauthorized"}, status_code=401, headers=_NO_STORE
            )
        from vibe import __version__

        return JSONResponse(
            {"status": "ok", "protocol": WS_PATH, "version": __version__},
            headers=_NO_STORE,
        )

    async def websocket_endpoint(websocket: WebSocket) -> None:
        if not access.authorizes(
            origin=websocket.headers.get("origin"),
            authority=_authority(websocket.headers, access),
            token=_presented_token(
                websocket.headers, websocket.query_params.get(TOKEN_QUERY_PARAMETER)
            ),
            cookie=websocket.cookies.get(SESSION_COOKIE),
            fetch_site=websocket.headers.get("sec-fetch-site"),
        ):
            # Before accept, so the handshake is refused rather than a socket
            # the client believes it opened.
            await websocket.close(code=1008)
            return
        await websocket.accept()
        if not isinstance(transport, WebSocketJsonRpcTransport):
            await websocket.close(code=1011)
            return
        try:
            connection = transport.attach(websocket)
        except WebSocketConnectionError:
            logger.warning("Refused a web connection: the host is shutting down")
            await websocket.close(code=1013)
            return
        logger.debug("Web channel %s attached", connection.channel_id)
        try:
            await connection.pump(transport)
        except WebSocketDisconnect:
            logger.debug("Web channel %s disconnected", connection.channel_id)
        finally:
            await transport.close_channel(connection)

    return Starlette(
        routes=[
            Route(INDEX_PATH, index, methods=["GET", "HEAD"]),
            Route(f"{ASSETS_PREFIX}/{{path:path}}", assets, methods=["GET", "HEAD"]),
            Route(HEALTH_PATH, health, methods=["GET", "HEAD"]),
            WebSocketRoute(WS_PATH, websocket_endpoint),
        ]
    )


def _host_port(host: str, port: int) -> str:
    """``host:port`` as a URL authority, with an IPv6 literal bracketed."""
    return f"[{host}]:{port}" if ":" in host else f"{host}:{port}"


def _presented_token(headers: Mapping[str, str], query_token: str | None) -> str | None:
    return headers.get(TOKEN_HEADER) or query_token


def _authority(headers: Mapping[str, str], access: WebAccess) -> str:
    """The authority the browser used, which is what a cookie is scoped to."""
    return headers.get("host") or f"127.0.0.1:{access.port}"


def _origin_allowed(headers: Mapping[str, str], access: WebAccess) -> bool:
    origin = headers.get("origin")
    if headers.get("sec-fetch-site") == _CROSS_SITE:
        return False
    return origin is None or origin in access.allowed_origins()


def _cookie_handoff(
    access: WebAccess, authority: str, query: Mapping[str, str]
) -> Response:
    """Set the cookie, then send the browser to the same page without the token."""
    kept = [
        (key, value) for key, value in query.items() if key != TOKEN_QUERY_PARAMETER
    ]
    target = "./" + (f"?{urlencode(kept)}" if kept else "")
    response = RedirectResponse(url=target, status_code=303, headers=_NO_STORE)
    response.set_cookie(
        SESSION_COOKIE,
        access.issue_cookie(authority),
        max_age=COOKIE_TTL_SECONDS,
        path="/",
        httponly=True,
        samesite="strict",
        secure=access.tls,
    )
    return response


def _document_headers(access: WebAccess) -> dict[str, str]:
    return {
        **_COMMON_HEADERS,
        **_NO_STORE,
        "content-security-policy": _content_security_policy(access),
    }


def _content_security_policy(access: WebAccess) -> str:
    """No inline script or style, no remote source, one socket to this origin."""
    sockets = " ".join(
        f"{'wss' if origin.startswith('https://') else 'ws'}://"
        f"{origin.split('://', 1)[1]}"
        for origin in sorted(access.allowed_origins())
    )
    return (
        "default-src 'none'; "
        "script-src 'self'; "
        "style-src 'self'; "
        "img-src 'self' data:; "
        "font-src 'self'; "
        f"connect-src 'self' {sockets}; "
        "base-uri 'self'; "
        "form-action 'none'; "
        "frame-ancestors 'none'"
    )


def _asset_response(
    request: Request, asset: Asset, *, extra: Mapping[str, str]
) -> Response:
    headers = {
        **_COMMON_HEADERS,
        **extra,
        "content-type": asset.content_type,
        "etag": asset.etag,
    }
    if request.headers.get("if-none-match") == asset.etag:
        return Response(status_code=304, headers=headers)
    if request.method == "HEAD":
        return Response(
            status_code=200, headers={**headers, "content-length": str(len(asset.body))}
        )
    return Response(content=asset.body, status_code=200, headers=headers)


def _sign_in_page() -> str:
    from vibe import __version__

    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Mistral Vibe web: sign in</title>
<link rel="stylesheet" href="assets/styles.css">
</head>
<body class="sign-in">
<main>
<h1>This host needs its access token</h1>
<p>It is the one printed at startup, also stored in
<code>$VIBE_HOME/web/token</code>, or the <code>--token</code> it was given.</p>
<p>Open this page again with <code>?token=...</code>, or send it as an
<code>x-vibe-token</code> header. A browser keeps it as a cookie afterwards.</p>
<p class="muted">Mistral Vibe {__version__}</p>
</main>
</body>
</html>
"""
