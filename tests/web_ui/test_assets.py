"""The web client's assets: what may be in them, and staying in step with the protocol."""

from __future__ import annotations

from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
import re
import sys
from types import ModuleType
from typing import get_args

import pytest

from vibe.app_server._connection_protocol import TransportKind
from vibe.app_server.web._assets import BASE_TAG, read_asset, read_index
from vibe.web_ui import ASSETS

REPO_ROOT = Path(__file__).resolve().parents[2]
CLIENT_MODULES = sorted((ASSETS / "js").rglob("*.js"))
DOCUMENT = ASSETS / "index.html"


def _generator() -> ModuleType:
    path = REPO_ROOT / "scripts" / "generate_web_protocol.py"
    spec = spec_from_file_location("generate_web_protocol", path)
    assert spec is not None
    assert spec.loader is not None
    module = module_from_spec(spec)
    sys.modules["generate_web_protocol"] = module
    spec.loader.exec_module(module)
    return module


def test_the_websocket_transport_is_a_declared_kind() -> None:
    assert "websocket" in get_args(TransportKind.__value__)


def test_the_assets_exist() -> None:
    assert DOCUMENT.is_file()
    assert (ASSETS / "styles.css").is_file()
    assert len(CLIENT_MODULES) >= 8


def test_the_document_has_no_inline_code() -> None:
    document = DOCUMENT.read_text("utf-8")

    for script in re.findall(r"<script\b[^>]*>", document):
        assert "src=" in script, script
    assert not re.search(r"\son[a-z]+=", document), "no inline handler"
    assert "javascript:" not in document
    assert not re.search(r"<(?:script|style)\b[^>]*>[^<]", document), "no inline body"
    for url in re.findall(r'(?:src|href)="([^"]+)"', document):
        assert not url.startswith(("http://", "https://", "//")), url


def test_the_document_references_files_the_host_serves() -> None:
    """Every relative reference must be one the asset route actually answers."""
    document = DOCUMENT.read_text("utf-8")

    for reference in re.findall(r'(?:src|href)="([^"]+)"', document):
        assert reference.startswith("assets/"), reference
        assert read_asset(reference.removeprefix("assets/")) is not None, reference


def test_the_base_tag_comes_before_every_reference() -> None:
    body = read_index("0.0.0").body.decode("utf-8")

    assert body.index(BASE_TAG) < body.index("<link")
    assert body.index(BASE_TAG) < body.index("<script")


def test_client_modules_never_reach_out_or_eval() -> None:
    for module in CLIENT_MODULES:
        source = module.read_text("utf-8")
        name = module.relative_to(ASSETS)
        assert "eval(" not in source, name
        assert "new Function" not in source, name
        assert "innerHTML" not in source, name
        assert "document.write" not in source, name
        for url in re.findall(r"""["'](?:https?:)?//[^"']+""", source):
            pytest.fail(f"{name} references a remote URL: {url}")


def test_the_client_carries_its_types() -> None:
    for module in CLIENT_MODULES:
        source = module.read_text("utf-8")
        if module.name == "protocol.js":
            continue
        assert "// @ts-check" in source, module.relative_to(ASSETS)


def test_every_client_module_stays_within_the_line_rule() -> None:
    for module in CLIENT_MODULES:
        lines = module.read_text("utf-8").count("\n")
        assert lines <= 300, f"{module.relative_to(ASSETS)} has {lines} lines"


def test_the_generated_protocol_matches_the_server() -> None:
    generator = _generator()

    assert (ASSETS / "js" / "protocol.js").read_text("utf-8") == generator.render()


def test_the_generator_reports_drift(monkeypatch: pytest.MonkeyPatch) -> None:
    generator = _generator()

    monkeypatch.setattr(
        generator, "CLIENT_METHODS", {"bogus": "session/notARealMethod"}
    )

    with pytest.raises(generator.ProtocolDrift):
        generator.render()


def test_an_asset_path_cannot_escape_the_package() -> None:
    assert read_asset("../host.py") is None
    assert read_asset("/etc/passwd") is None
    assert read_asset("js/../../host.py") is None
    assert read_asset("js\\main.js") is None
    assert read_asset("missing.js") is None


def test_a_known_asset_is_typed() -> None:
    asset = read_asset("js/main.js")

    assert asset is not None
    assert asset.content_type.startswith("text/javascript")
    assert asset.body.startswith(b"// @ts-check")
