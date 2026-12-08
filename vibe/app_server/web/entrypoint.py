"""``vibe-web``: the app server served over WebSocket.

The third entry point beside ``stdio`` and ``local``; it owns the same process
services and the same multiplexed host ([ADR 0023](../../../docs/adr/0023-web-delivery-surface.md)).
"""

from __future__ import annotations

import argparse
import asyncio
from collections.abc import Sequence
import os
import secrets
import sys
from urllib.parse import urlsplit

from vibe.app_server.web.host import (
    TOKEN_QUERY_PARAMETER,
    WS_PATH,
    WebAccess,
    is_loopback,
    serve_web,
)

DEFAULT_PORT = 7878
TOKEN_FILENAME = "token"
TOKEN_ENV_VAR = "VIBE_WEB_TOKEN"
_PROCESS_TITLE = "vibe-web"


def parse_arguments(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Serve the Mistral Vibe app server over WebSocket"
    )
    parser.add_argument(
        "--host",
        default="127.0.0.1",
        help="Interface to bind. A non-loopback interface needs an explicit token.",
    )
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help="Port to bind.")
    parser.add_argument(
        "--token",
        default=None,
        help=f"Access token. Defaults to ${TOKEN_ENV_VAR}, else the one stored under the Vibe home.",
    )
    parser.add_argument(
        "--origin",
        action="append",
        dest="origins",
        default=[],
        metavar="ORIGIN",
        help="Browser origin allowed besides loopback ones, e.g. http://my-host:7878. Repeatable.",
    )
    parser.add_argument(
        "--trusted-host",
        action="append",
        dest="trusted_hosts",
        default=[],
        metavar="AUTHORITY",
        help=(
            "Authority a forwarder presents, e.g. phone.example:7878. Allowed as "
            "an http and an https origin. Repeatable."
        ),
    )
    parser.add_argument(
        "--public-url",
        default=None,
        metavar="URL",
        help=(
            "Absolute http(s) URL to print and advertise. It grants no trust: "
            "name the authority with --trusted-host."
        ),
    )
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> None:
    args = parse_arguments(argv)
    from vibe.core.paths import bootstrap_vibe_home

    bootstrap_vibe_home()
    from vibe.core.config import load_dotenv_values
    from vibe.core.config.harness_files import init_harness_files_manager
    from vibe.core.paths import LOG_FILE
    from vibe.core.utils.windows_asyncio import (
        silence_proactor_transport_teardown_warnings,
    )
    from vibe.observability.logging import init_file_logging

    _set_process_title()
    init_file_logging(LOG_FILE.path)
    load_dotenv_values()
    init_harness_files_manager("user", "project")

    token = resolve_token(args)
    public_url = parse_public_url(args.public_url)
    access = WebAccess(
        token=token,
        port=args.port,
        origins=trusted_origins(args.trusted_hosts) + tuple(args.origins),
    )
    silence_proactor_transport_teardown_warnings()
    say_how_to_connect(args.host, access, public_url)
    try:
        asyncio.run(_serve(access, args.host))
    except KeyboardInterrupt:
        pass


async def _serve(access: WebAccess, host: str) -> None:
    from vibe.app_server._process_services import ProcessServices

    services = ProcessServices.create()
    try:
        await serve_web(services, access, host)
    finally:
        await services.close()


def resolve_token(args: argparse.Namespace) -> str:
    """The explicit token, the stored one, else one generated for this host.

    A non-loopback bind must have been given a token on purpose: generating one
    silently for a reachable interface is how a remote shell gets published.
    """
    explicit = args.token or os.environ.get(TOKEN_ENV_VAR)
    if explicit:
        return explicit
    if not is_loopback(args.host):
        raise SystemExit(
            f"Refusing to serve on {args.host} without a token: "
            f"pass --token or set ${TOKEN_ENV_VAR}."
        )
    return _stored_token()


def _stored_token() -> str:
    from vibe.core.paths import WEB_TOKEN_FILE
    from vibe.utils.io import ensure_private_dir

    path = WEB_TOKEN_FILE.path
    if path.exists():
        stored = path.read_text("utf-8").strip()
        if stored:
            return stored
    ensure_private_dir(path.parent)
    token = secrets.token_urlsafe(32)
    path.write_text(token, "utf-8")
    path.chmod(0o600)
    return token


def parse_public_url(value: str | None) -> str | None:
    """The advertised URL, or ``None``.

    It is what the printout says and nothing else: no listener, no routing and
    no trust follow from it, so a typo is a wrong line rather than an open port.
    """
    if value is None:
        return None
    parts = urlsplit(value)
    if parts.scheme not in {"http", "https"} or not parts.netloc:
        raise SystemExit(f"--public-url must be an absolute http(s) URL: {value}")
    if parts.query or parts.fragment or parts.username or parts.password:
        raise SystemExit(f"--public-url takes no query, fragment or userinfo: {value}")
    return value.rstrip("/")


def trusted_origins(authorities: Sequence[str]) -> tuple[str, ...]:
    """Every authority a forwarder presents, as the two origins it may arrive as."""
    origins: list[str] = []
    for authority in authorities:
        if "/" in authority or " " in authority:
            raise SystemExit(
                f"--trusted-host takes an authority, not a URL: {authority}"
            )
        origins.extend((f"http://{authority}", f"https://{authority}"))
    return tuple(origins)


def say_how_to_connect(
    host: str, access: WebAccess, public_url: str | None = None
) -> None:
    from vibe import __version__

    base = public_url or f"http://{host}:{access.port}"
    print(
        f"Mistral Vibe web {__version__}: {base}/?{TOKEN_QUERY_PARAMETER}={access.token}",
        file=sys.stderr,
        flush=True,
    )
    print(
        f"Protocol: {base}{WS_PATH} (one JSON-RPC 2.0 message per frame)",
        file=sys.stderr,
        flush=True,
    )
    if is_loopback(host):
        print(
            "Loopback only. Reach it from another machine with a forward, e.g. "
            f"ssh -L {access.port}:127.0.0.1:{access.port} <this-host>",
            file=sys.stderr,
            flush=True,
        )
    else:
        print(
            f"Listening on {host} over plain HTTP. Restrict this port to a trusted "
            "proxy or network: the session cookie travels in the clear.",
            file=sys.stderr,
            flush=True,
        )


def _set_process_title() -> None:
    try:
        import setproctitle

        setproctitle.setproctitle(_PROCESS_TITLE)
    except Exception:
        pass


if __name__ == "__main__":
    main()
