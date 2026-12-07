# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""User-scoped Pi MCP discovery and projection."""

from __future__ import annotations

import json
from types import SimpleNamespace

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
from chrys.service.mcp.importers.pi import PiSource

SOURCE = PiSource()
STDIO = {"command": "node"}
HTTP = {"url": "http://example.test/mcp"}


def _write(path, contents):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(contents, encoding="utf-8")


def _discover(home, servers):
    _write(home / ".pi/agent/mcp.json", json.dumps({"mcpServers": servers}))
    return SOURCE.discover(ImportContext(None, home))


def test_discovery_reads_only_user_mcp_json(tmp_path):
    project = tmp_path / "project"
    default = tmp_path / ".pi/agent/mcp.json"
    override = tmp_path / "override/mcp.json"
    ctx = ImportContext(str(project), tmp_path)
    for path in (project / ".pi/mcp.json", default.with_name("trust.json"), default.with_name("settings.json")):
        _write(path, json.dumps({"mcpServers": {"ignored": STDIO}}))
    assert not SOURCE.detect(ctx)
    assert SOURCE.discover(ctx) == McpImportResult()

    _write(default, json.dumps({"mcpServers": {"default": STDIO}, "autoEnableCodemode": {"ignored": STDIO}}))
    _write(override, json.dumps({"mcpServers": {"override": STDIO}}))
    for environ, expected, name in (
        ({}, default, "default"),
        ({"PI_CODING_AGENT_DIR": "   "}, default, "default"),
        ({"PI_CODING_AGENT_DIR": " ~/override "}, override, "override"),
    ):
        ctx = ImportContext(str(project), tmp_path, environ)
        assert SOURCE.detect(ctx)
        assert (SOURCE.source_id, SOURCE.display_name) == ("pi", "Pi")
        result = SOURCE.discover(ctx)
        [candidate] = result.candidates
        assert result.source_errors == () and candidate.warnings == ()
        assert candidate.name == name
        assert candidate.source_path == str(expected)


def test_invalid_server_container(tmp_path):
    path = tmp_path / ".pi/agent/mcp.json"
    _write(path, '{"mcpServers": null}')
    ctx = ImportContext(None, tmp_path)
    assert SOURCE.discover(ctx) == McpImportResult(
        source_errors=(McpSourceError(str(path), SourceErrorKind.INVALID, "mcpServers"),)
    )


@pytest.mark.parametrize("is_windows", [False, True], ids=["posix", "windows"])
def test_stdio_and_http_project_pi_variables_and_paths(tmp_path, monkeypatch, is_windows):
    monkeypatch.setattr("chrys.service.mcp.importers.pi.get_platform", lambda: SimpleNamespace(is_windows=is_windows))
    unsupported = {
        "InvalidName": "${BAD-NAME}",
        "DottedName": "${secrets.token}",
        "DefaultSyntax": "${VAR:-x}",
        "InnerVariable": "${FOO-$BAR}",
        "VariableAsName": "${$SECRET}",
        "Mixed": "Bearer $TOKEN:${BAD-NAME}",
    }
    literals = {
        "TrailingDollar": "value$",
        "Unclosed": "${UNCLOSED",
    }
    values = {"Token": "Bearer $TOKEN/${ALT_2}", "Literal": "{{!cmd}} $$HOME $!cmd", **literals, **unsupported}
    expected = {
        "Token": "Bearer {{TOKEN}}/{{ALT_2}}",
        "Literal": "{{{{!cmd}}}} $HOME !cmd",
        **literals,
        **unsupported,
    }
    result = _discover(
        tmp_path,
        {
            "local": {
                "type": "stdio",
                "command": "~/bin/server",
                "args": ["~", "~\\file", "~other", "path/~/file"],
                "cwd": "~/work/{{dir}}",
                "env": values,
                "description": "Local server",
                "enabled": "false",
            },
            "remote": {**HTTP, "type": "http", "headers": values},
        },
    )
    assert result.source_errors == ()
    local_candidate, remote_candidate = result.candidates
    local, remote = local_candidate.config, remote_candidate.config
    assert local is not None and local.transport == "stdio"
    assert remote is not None and remote.transport == "http"
    config_path = str(tmp_path / ".pi/agent/mcp.json")
    local_unsupported = tuple(FieldOrigin(config_path, f"mcpServers.local.env.{key}") for key in unsupported)
    remote_unsupported = tuple(FieldOrigin(config_path, f"mcpServers.remote.headers.{key}") for key in unsupported)
    assert local_candidate.warnings == (
        ImportWarning(WarningKind.VARIABLE_NOT_SUPPORTED, local_unsupported),
        ImportWarning(WarningKind.CWD_IMPORTED),
    )
    assert remote_candidate.warnings == (ImportWarning(WarningKind.VARIABLE_NOT_SUPPORTED, remote_unsupported),)
    assert local.command == f"{tmp_path}/bin/server"
    expected_backslash = f"{tmp_path}\\file" if is_windows else "~\\file"
    assert local.args == [str(tmp_path), expected_backslash, "~other", "path/~/file"]
    assert local.cwd == f"{tmp_path}/work/" + "{{{{dir}}}}"
    assert local.env == expected and local.description == "Local server"
    assert remote.headers == expected


def test_pi_names_and_command_references_leave_valid_siblings(tmp_path):
    result = _discover(
        tmp_path,
        {
            "dev-tools": STDIO,
            "bad.name": STDIO,
            "bad-args": {**STDIO, "args": [1]},
            "env-cmd": {**STDIO, "env": {"X": "!cmd {{!example}}"}},
            "non-ascii-env-cmd": {**STDIO, "env": {"X": "!cmd 中文"}},
            "header-cmd": {**HTTP, "headers": {"X": "!cmd"}},
            "non-ascii-header-cmd": {**HTTP, "headers": {"X": "!cmd 中文"}},
            "escaped-cmd": {**STDIO, "env": {"X": "$!cmd"}},
            "dev_tools": HTTP,
        },
    )
    assert result.source_errors == ()
    candidates = {candidate.name: candidate for candidate in result.candidates}
    for name, field in (("bad.name", "bad.name"), ("bad-args", "bad-args.args")):
        candidate = candidates[name]
        assert candidate.config is None
        assert (candidate.problem, candidate.problem_field) == (
            Problem.INVALID_CONFIGURATION,
            f"mcpServers.{field}",
        )
    for name, field, expected in (
        ("env-cmd", "env.X", "!cmd {{{{!example}}}}"),
        ("non-ascii-env-cmd", "env.X", "!cmd 中文"),
        ("header-cmd", "headers.X", "!cmd"),
    ):
        candidate = candidates[name]
        config = candidate.config
        assert config is not None and not config.enabled
        assert (config.env or config.headers) == {"X": expected}
        assert candidate.warnings == (
            ImportWarning(
                WarningKind.VALUE_FROM_COMMAND, (FieldOrigin(candidate.source_path, f"mcpServers.{name}.{field}"),)
            ),
        )
    non_ascii = candidates["non-ascii-header-cmd"]
    assert non_ascii.config is None
    assert (non_ascii.problem, non_ascii.problem_field) == (
        Problem.VALUE_NOT_REPRESENTABLE,
        "mcpServers.non-ascii-header-cmd.headers.X",
    )
    assert candidates["dev-tools"].config is not None and candidates["dev_tools"].config is not None
    escaped = candidates["escaped-cmd"].config
    assert escaped is not None and escaped.env == {"X": "!cmd"}


def test_unconsumed_fields_warn_without_rejecting_http_entry(tmp_path):
    fields = {
        "command": "node",
        "timeout": 42,
        "exposure": "lazy",
        "toolExposure": {},
        "extra": True,
        "description": 123,
    }
    [candidate] = _discover(
        tmp_path, {"remote": {**HTTP, **fields, "type": " StreamableHttp ", "auth": True, "oauth": None}}
    ).candidates
    assert candidate.config is not None and candidate.config.description == ""
    assert candidate.config.url == HTTP["url"]
    path = str(tmp_path / ".pi/agent/mcp.json")
    assert candidate.warnings == (
        ImportWarning(
            WarningKind.NOT_IMPORTED,
            tuple(FieldOrigin(path, f"mcpServers.remote.{key}") for key in (*fields, "auth", "oauth")),
        ),
    )
