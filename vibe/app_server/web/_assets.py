"""Serving the web client's own files ([ADR 0024](../../../docs/adr/0024-web-client.md)).

The assets are the source: they ship inside the wheel as package data, with no
build step and nothing generated at install time. This module owns reading them
and the one transform the client needs, the relative ``<base>`` that lets a
forwarded port sit under any prefix.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import PurePosixPath
from typing import Final

from vibe.web_ui import ASSETS

INDEX_FILE: Final = "index.html"
"""Served at ``/``, the single document of the client."""

BASE_TAG: Final = '<base href="./">'
"""Makes every relative URL resolve against the page, whatever prefix it is under."""

CONTENT_TYPES: Final[Mapping[str, str]] = {
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".ico": "image/x-icon",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json",
    ".png": "image/png",
    ".svg": "image/svg+xml",
}
"""An allowlist, not a lookup with a fallback: an unknown suffix is not served."""

_DEFAULT_CONTENT_TYPE: Final = "application/octet-stream"


@dataclass(frozen=True, slots=True)
class Asset:
    """One file, as the host answers it."""

    body: bytes
    content_type: str
    etag: str


def read_index(version: str) -> Asset:
    """The document, with the ``<base>`` tag and the version injected once.

    The client reports the same version in its handshake that the host prints,
    so a browser session and a terminal session cannot disagree about which
    build they are talking to.
    """
    asset = _read(INDEX_FILE)
    if asset is None:
        raise FileNotFoundError(f"Web client entry point is missing: {INDEX_FILE}")
    body = _inject_after_head(
        _inject_after_head(asset.body, BASE_TAG.encode("ascii")),
        f'<meta name="vibe-version" content="{version}">'.encode("ascii"),
    )
    return Asset(
        body=body,
        content_type=asset.content_type,
        # The tag is served, so a changed version is a changed document.
        etag=f'{asset.etag[:-1]}-{version}"',
    )


def read_asset(route_path: str) -> Asset | None:
    """The file ``route_path`` names under the assets directory, if it exists."""
    relative = _safe_relative(route_path)
    if relative is None:
        return None
    return _read(relative)


def _safe_relative(route_path: str) -> str | None:
    """A package-relative path, or ``None`` when the route path escapes it."""
    if "\x00" in route_path or "\\" in route_path:
        return None
    path = PurePosixPath(route_path)
    if path.is_absolute():
        return None
    parts = path.parts
    if not parts or any(part in {"", ".", ".."} for part in parts):
        return None
    return str(path)


def _read(relative: str) -> Asset | None:
    path = ASSETS / relative
    try:
        if not path.is_file():
            return None
        stat = path.stat()
        body = path.read_bytes()
    except OSError:
        return None
    return Asset(
        body=body,
        content_type=CONTENT_TYPES.get(path.suffix.lower(), _DEFAULT_CONTENT_TYPE),
        # The bytes and the two facts that change when a developer edits one:
        # a weak tag is enough, since the client only ever compares it.
        etag=f'W/"{stat.st_mtime_ns:x}-{stat.st_size:x}"',
    )


def _inject_after_head(body: bytes, fragment: bytes) -> bytes:
    """Insert ``fragment`` as the first thing in ``<head>``."""
    marker = b"<head>"
    at = body.find(marker)
    if at < 0:
        raise ValueError(f"{INDEX_FILE} has no <head> to inject into")
    insert_at = at + len(marker)
    return body[:insert_at] + fragment + body[insert_at:]
