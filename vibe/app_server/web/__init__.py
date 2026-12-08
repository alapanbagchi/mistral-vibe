"""The web delivery surface: the app server over WebSocket ([ADR 0023](../../docs/adr/0023-web-delivery-surface.md))."""

from __future__ import annotations

from vibe.app_server.web._assets import Asset, read_asset, read_index
from vibe.app_server.web.host import (
    ASSETS_PREFIX,
    COOKIE_TTL_SECONDS,
    HEALTH_PATH,
    INDEX_PATH,
    SESSION_COOKIE,
    TOKEN_HEADER,
    TOKEN_QUERY_PARAMETER,
    WS_PATH,
    WebAccess,
    create_web_app,
    is_loopback,
    serve_web,
)
from vibe.app_server.web.transport import (
    ChannelConnection,
    ClientSocket,
    WebSocketConnectionError,
    WebSocketJsonRpcTransport,
)

__all__ = [
    "ASSETS_PREFIX",
    "COOKIE_TTL_SECONDS",
    "HEALTH_PATH",
    "INDEX_PATH",
    "SESSION_COOKIE",
    "TOKEN_HEADER",
    "TOKEN_QUERY_PARAMETER",
    "WS_PATH",
    "Asset",
    "ChannelConnection",
    "ClientSocket",
    "WebAccess",
    "WebSocketConnectionError",
    "WebSocketJsonRpcTransport",
    "create_web_app",
    "is_loopback",
    "read_asset",
    "read_index",
    "serve_web",
]
