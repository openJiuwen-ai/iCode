# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Bounded source file reading and parsing."""

from __future__ import annotations

import pytest

from chrys.service.mcp.importers import ImportContext, SourceErrorKind
from chrys.service.mcp.importers import _io as source_io


@pytest.mark.parametrize(("content", "expected"), [(b"", {}), (b" \n\t", {}), (b'\xef\xbb\xbf{"x": 1}', {"x": 1})])
def test_read_json(tmp_path, content, expected):
    path = tmp_path / "config.json"
    assert source_io.read_json_object(path) is None
    path.write_bytes(content)
    assert source_io.read_json_object(path) == expected


def test_path_under_regular_file_is_absent(tmp_path):
    ancestor = tmp_path / "file"
    ancestor.write_bytes(b"{}")
    assert source_io.read_text(ancestor / "config.json") is None


@pytest.mark.parametrize(
    ("content", "kind", "line", "column"),
    [
        (b"{\n x}", SourceErrorKind.UNPARSABLE, 2, 2),
        (b"\xff", SourceErrorKind.UNPARSABLE, None, None),
        (b'{"number":NaN}', SourceErrorKind.UNPARSABLE, None, None),
        (b'{"number":Infinity}', SourceErrorKind.UNPARSABLE, None, None),
        (b"[]", SourceErrorKind.INVALID, None, None),
    ],
)
def test_json_errors(tmp_path, content, kind, line, column):
    path = tmp_path / "config.json"
    path.write_bytes(content)
    with pytest.raises(source_io.SourceReadError) as caught:
        source_io.read_json_object(path)
    error = caught.value.at(path)
    assert (error.path, error.kind, error.line, error.column) == (str(path), kind, line, column)


def test_read_limit_and_regular_file_check(tmp_path, monkeypatch):
    monkeypatch.setattr(source_io, "MAX_SOURCE_BYTES", 2)
    path = tmp_path / "config.json"
    path.write_bytes(b"{}")
    assert source_io.read_text(path) == "{}"
    path.write_bytes(b"{} ")
    for target, kind in ((path, SourceErrorKind.TOO_LARGE), (tmp_path, SourceErrorKind.UNREADABLE)):
        with pytest.raises(source_io.SourceReadError) as caught:
            source_io.read_text(target)
        assert caught.value.kind is kind
    assert source_io.read_json_object(path, max_bytes=3) == {}


def test_jsonc_preserves_strings_and_error_positions():
    text = '{ /* first\nsecond */ "x": ["https://example.org/*url*/", "\\" ,]",], // tail\n}'
    stripped = source_io.strip_jsonc(text)
    assert len(stripped) == len(text)
    assert source_io.parse_json_object(stripped) == {"x": ["https://example.org/*url*/", '" ,]']}
    with pytest.raises(source_io.SourceReadError) as caught:
        source_io.parse_json_object(source_io.strip_jsonc("{/* comment */\n  x}"))
    assert (caught.value.line, caught.value.column) == (2, 3)


@pytest.mark.parametrize("text", ("{,}", '{"x": [1,,]}', '{"x": [/* comment */,]}', '{"x": 1} /* unclosed'))
def test_jsonc_rejects_invalid_syntax(text):
    with pytest.raises(source_io.SourceReadError) as caught:
        source_io.parse_json_object(source_io.strip_jsonc(text))
    assert caught.value.kind is SourceErrorKind.UNPARSABLE


def test_toml(tmp_path):
    path = tmp_path / "config.toml"
    assert source_io.read_toml_object(path) is None
    path.write_bytes(b"\xef\xbb\xbf[mcp_servers.x]\ncommand = 'python'")
    assert source_io.read_toml_object(path) == {"mcp_servers": {"x": {"command": "python"}}}
    path.write_text("[mcp_servers.x]\n command ? 2", encoding="utf-8")
    with pytest.raises(source_io.SourceReadError) as caught:
        source_io.read_toml_object(path)
    assert (caught.value.kind, caught.value.line, caught.value.column) == (SourceErrorKind.UNPARSABLE, 2, 10)


def test_config_directory_expands_only_the_injected_home_and_base(tmp_path):
    home = tmp_path / "home"
    workspace = tmp_path / "workspace"
    ctx = ImportContext(str(workspace), home)
    assert source_io.resolve_config_dir("~", ctx) == home
    assert source_io.resolve_config_dir("~/config", ctx) == home / "config"
    assert source_io.resolve_config_dir("relative/config", ctx) == workspace / "relative" / "config"
    assert source_io.resolve_config_dir(str(home), ctx) == home

    unanchored = ImportContext(None, home)
    assert source_io.resolve_config_dir("relative/config", unanchored) is None
    assert source_io.resolve_config_dir("~/config", unanchored) == home / "config"
