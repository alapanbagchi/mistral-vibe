"""The web client's files ([ADR 0024](../../../docs/adr/0024-web-client.md)).

The browser client is a delivery surface, so it lives beside ``app_server``
rather than inside it, as ``cli-rust`` does. Everything here ships as package
data: no build step runs before the wheel is made.
"""

from __future__ import annotations

from pathlib import Path
from typing import Final

ASSETS: Final = Path(__file__).parent / "assets"
"""The directory the host serves, and the only name this package exports."""

__all__ = ["ASSETS"]
