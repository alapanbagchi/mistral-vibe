"""The web host's routes, access classes and cookie handoff ([ADR 0023])."""

from __future__ import annotations

from collections.abc import Iterator
import time

import pytest
from starlette.testclient import TestClient

from vibe.app_server.web._assets import read_index
from vibe.app_server.web.host import (
    ASSETS_PREFIX,
    HEALTH_PATH,
    INDEX_PATH,
    SESSION_COOKIE,
    WS_PATH,
    WebAccess,
    create_web_app,
)
from vibe.app_server.web.transport import WebSocketJsonRpcTransport

TOKEN = "test-token-value"


@pytest.fixture
def access() -> WebAccess:
    return WebAccess(token=TOKEN, port=7878)


@pytest.fixture
def client(access: WebAccess) -> Iterator[TestClient]:
    app = create_web_app(WebSocketJsonRpcTransport(), access)
    with TestClient(app) as test_client:
        yield test_client


def _same_origin() -> dict[str, str]:
    return {"origin": "http://127.0.0.1:7878"}


def test_the_document_needs_a_credential(client: TestClient) -> None:
    response = client.get(INDEX_PATH)

    assert response.status_code == 401
    assert "access token" in response.text
    assert response.headers["cache-control"] == "no-store"


def test_an_asset_needs_none(client: TestClient) -> None:
    """A <script src> cannot carry a header, and the code is not the secret."""
    response = client.get(f"{ASSETS_PREFIX}/styles.css")

    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/css")
    assert response.headers["cache-control"] == "no-cache"
    assert "etag" in response.headers


def test_a_matching_etag_is_not_sent_again(client: TestClient) -> None:
    first = client.get(f"{ASSETS_PREFIX}/js/main.js")
    second = client.get(
        f"{ASSETS_PREFIX}/js/main.js", headers={"if-none-match": first.headers["etag"]}
    )

    assert second.status_code == 304
    assert second.content == b""


def test_a_path_outside_the_assets_is_not_found(client: TestClient) -> None:
    assert client.get(f"{ASSETS_PREFIX}/%2e%2e/host.py").status_code == 404
    assert client.get(f"{ASSETS_PREFIX}/js/missing.js").status_code == 404


def test_the_token_becomes_a_cookie(client: TestClient) -> None:
    response = client.get(
        f"{INDEX_PATH}?token={TOKEN}", headers=_same_origin(), follow_redirects=False
    )

    assert response.status_code == 303
    assert response.headers["location"] == "./"
    cookie = response.headers["set-cookie"]
    assert f"{SESSION_COOKIE}=" in cookie
    assert "HttpOnly" in cookie
    assert "SameSite=strict" in cookie
    assert "Path=/" in cookie
    # No TLS listener here, and a forwarded header never decides this.
    assert "Secure" not in cookie


def test_the_cookie_then_serves_the_document(client: TestClient) -> None:
    client.get(f"{INDEX_PATH}?token={TOKEN}", headers=_same_origin())

    response = client.get(INDEX_PATH, headers=_same_origin())

    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/html")
    assert '<base href="./">' in response.text
    assert 'name="vibe-version"' in response.text


def test_a_cookie_for_another_authority_is_refused(
    client: TestClient, access: WebAccess
) -> None:
    client.cookies.set(SESSION_COOKIE, access.issue_cookie("evil.example:7878"))

    assert client.get(INDEX_PATH, headers=_same_origin()).status_code == 401


def test_an_expired_cookie_is_refused(client: TestClient, access: WebAccess) -> None:
    from vibe.app_server.web import host as host_module

    issued_at = int(time.time()) - 10
    expired = host_module._signed(access.token, "testserver", issued_at, issued_at + 1)
    client.cookies.set(SESSION_COOKIE, expired)

    assert client.get(INDEX_PATH, headers=_same_origin()).status_code == 401


def test_the_token_alone_is_enough_for_a_scripted_client(client: TestClient) -> None:
    """No Origin means no browser: the header and the socket still work."""
    response = client.get(f"{HEALTH_PATH}?token={TOKEN}")

    assert response.status_code == 200
    assert response.json()["protocol"] == WS_PATH


def test_health_needs_the_credential(client: TestClient) -> None:
    assert client.get(HEALTH_PATH).status_code == 401


def test_a_cross_site_request_is_refused_even_with_the_token(
    client: TestClient,
) -> None:
    response = client.get(
        f"{HEALTH_PATH}?token={TOKEN}", headers={"sec-fetch-site": "cross-site"}
    )

    assert response.status_code == 401


def test_a_foreign_origin_is_refused_even_with_the_token(client: TestClient) -> None:
    response = client.get(
        f"{HEALTH_PATH}?token={TOKEN}", headers={"origin": "http://example.test"}
    )

    assert response.status_code == 401


def test_a_configured_origin_is_allowed() -> None:
    access = WebAccess(token=TOKEN, port=7878, origins=("http://phone.example:7878",))

    assert access.authorizes(
        origin="http://phone.example:7878",
        authority="phone.example:7878",
        token=TOKEN,
        cookie=None,
        fetch_site=None,
    )
    assert not access.authorizes(
        origin="http://other.example:7878",
        authority="other.example:7878",
        token=TOKEN,
        cookie=None,
        fetch_site=None,
    )


def test_head_answers_without_a_body(client: TestClient) -> None:
    client.get(f"{INDEX_PATH}?token={TOKEN}", headers=_same_origin())

    response = client.head(INDEX_PATH, headers=_same_origin())

    assert response.status_code == 200
    assert response.content == b""
    assert int(response.headers["content-length"]) > 0


def test_the_document_is_not_writable(client: TestClient) -> None:
    assert client.post(INDEX_PATH).status_code == 405


def test_the_document_forbids_inline_code(client: TestClient) -> None:
    client.get(f"{INDEX_PATH}?token={TOKEN}", headers=_same_origin())

    policy = client.get(INDEX_PATH, headers=_same_origin()).headers[
        "content-security-policy"
    ]

    assert "script-src 'self'" in policy
    assert "unsafe-inline" not in policy
    assert "default-src 'none'" in policy
    assert "ws://127.0.0.1:7878" in policy


def test_the_version_is_served_with_the_document() -> None:
    body = read_index("9.9.9").body.decode("utf-8")

    assert 'content="9.9.9"' in body
    assert body.index('<base href="./">') < body.index("<script")
