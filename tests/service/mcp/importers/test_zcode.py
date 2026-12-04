# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""User-scoped ZCode MCP discovery and projection."""

from __future__ import annotations

import json

import pytest

from chrys.service.mcp.importers import (
    FieldOrigin,
    ImportContext,
    ImportWarning,
    McpImportResult,
    McpSourceError,
    Problem,
    SourceErrorKind,
    WarningKind,
)
from chrys.service.mcp.importers.zcode import ZCodeSource

SOURCE = ZCodeSource()
CONFIG = ".zcode/cli/config.json"
STDIO = {"command": "uvx"}
HTTP = {"url": "https://example.test/mcp"}


def _write(path, contents):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(contents, encoding="utf-8")


def _discover(home, servers):
    _write(home / CONFIG, json.dumps({"mcp": {"servers": servers}}))
    return SOURCE.discover(ImportContext(None, home))


def test_detect_reads_only_user_config(tmp_path):
    project = tmp_path / "project"
    ctx = ImportContext(str(project), tmp_path)
    assert not SOURCE.detect(ctx)
    _write(tmp_path / ".agents/mcp.json", "{}")
    assert not SOURCE.detect(ctx) and SOURCE.discover(ctx) == McpImportResult()
    _write(project / CONFIG, "{}")
    assert not SOURCE.detect(ctx) and SOURCE.discover(ctx) == McpImportResult()
    _write(tmp_path / CONFIG, "{}")
    assert SOURCE.detect(ctx)
    assert (SOURCE.source_id, SOURCE.display_name) == ("zcode", "ZCode")
    assert SOURCE.discover(ctx) == McpImportResult()


@pytest.mark.parametrize(
    ("raw", "error"),
    [
        ('{"mcp": null}', (SourceErrorKind.INVALID, "mcp")),
        ('{"mcp": {"servers": []}}', (SourceErrorKind.INVALID, "mcp.servers")),
        ("{// comment\n}", (SourceErrorKind.UNPARSABLE, "", 1, 2)),
    ],
)
def test_container_and_parse_errors(tmp_path, raw, error):
    path = tmp_path / CONFIG
    _write(path, raw)
    assert SOURCE.discover(ImportContext(None, tmp_path)) == McpImportResult(
        source_errors=(McpSourceError(str(path), *error),)
    )


def test_stdio_http_literals_and_oauth(tmp_path):
    local, remote = _discover(
        tmp_path,
        {
            "local": {
                **STDIO,
                "type": "stdio",
                "args": ["server"],
                "env": {"X": "{{HOME}}"},
                "cwd": "/work/{{HOME}}",
                "enabled": False,
            },
            "remote": {**HTTP, "headers": {"X": "{{HOME}}"}, "oauth": {"clientId": "demo"}},
        },
    ).candidates
    assert local.config is not None and local.config.transport == "stdio"
    assert local.warnings == (ImportWarning(WarningKind.CWD_IMPORTED),)
    assert (local.config.command, local.config.args, local.config.env, local.config.cwd) == (
        "uvx",
        ["server"],
        {"X": "{{{{HOME}}}}"},
        "/work/{{{{HOME}}}}",
    )
    assert remote.config is not None and remote.config.transport == "http"
    assert (remote.config.url, remote.config.headers) == (HTTP["url"], {"X": "{{{{HOME}}}}"})
    assert remote.warnings == (
        ImportWarning(WarningKind.NOT_IMPORTED, (FieldOrigin(str(tmp_path / CONFIG), "mcp.servers.remote.oauth"),)),
    )


def test_legacy_and_unconsumed_fields(tmp_path):
    extra = dict.fromkeys(
        (
            "timeoutMs",
            "alwaysLoad",
            "isolation",
            "protocolVersion",
            "environment",
            "http_headers",
            "enable",
        ),
        100,
    )
    [candidate] = _discover(
        tmp_path,
        {
            "declared-stdio": {**STDIO, **HTTP, "type": " STDIO ", **extra},
        },
    ).candidates
    assert candidate.config is not None and candidate.config.transport == "stdio"
    assert candidate.config.command == STDIO["command"]
    assert candidate.warnings == (
        ImportWarning(
            WarningKind.NOT_IMPORTED,
            tuple(FieldOrigin(str(tmp_path / CONFIG), f"mcp.servers.declared-stdio.{key}") for key in ("url", *extra)),
        ),
    )


def test_invalid_entries_leave_valid_siblings(tmp_path):
    bad = {
        "cwd": ({**STDIO, "cwd": 1}, ".cwd"),
        "headers": ({**HTTP, "headers": {"X": 1}}, ".headers"),
    }
    result = _discover(
        tmp_path,
        {
            **{name: entry for name, (entry, _) in bad.items()},
            "remote": {**HTTP, "type": " Remote "},
            "ok": STDIO,
        },
    )
    assert result.source_errors == ()
    candidates = {candidate.name: candidate for candidate in result.candidates}
    for name, (_, suffix) in bad.items():
        candidate = candidates[name]
        assert candidate.config is None
        assert (candidate.problem, candidate.problem_field) == (
            Problem.INVALID_CONFIGURATION,
            f"mcp.servers.{name}{suffix}",
        )
    remote = candidates["remote"]
    assert remote.config is None and (remote.problem, remote.transport) == (Problem.UNSUPPORTED_CONNECTION, "remote")
    assert candidates["ok"].config is not None
