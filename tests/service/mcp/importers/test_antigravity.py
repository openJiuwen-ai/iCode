# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""User-scoped Antigravity MCP discovery and projection."""

from __future__ import annotations

import json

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
from chrys.service.mcp.importers.antigravity import AntigravitySource

SOURCE = AntigravitySource()
STDIO = {"command": "npx"}
HTTP = {"url": "https://example.test/mcp"}


def _write(path, contents):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(contents, encoding="utf-8")


def _discover(home, servers):
    _write(home / ".gemini/config/mcp_config.json", json.dumps({"mcpServers": servers}))
    return SOURCE.discover(ImportContext(None, home))


def test_discovery_reads_only_user_mcp_config(tmp_path):
    project, target = tmp_path / "project", tmp_path / ".gemini/config/mcp_config.json"
    ctx = ImportContext(str(project), tmp_path)
    for path in (
        tmp_path / ".gemini/antigravity/mcp_config.json",
        project / ".agents/mcp_config.json",
        tmp_path / ".gemini/config/plugins/demo/mcp_config.json",
        tmp_path / ".gemini/antigravity/plugins/demo/mcp_config.json",
    ):
        _write(path, json.dumps({"mcpServers": {"ignored": STDIO}}))
    assert not SOURCE.detect(ctx) and SOURCE.discover(ctx) == McpImportResult()

    _write(target, json.dumps({"mcpServers": {"ok": STDIO}}))
    assert SOURCE.detect(ctx)
    assert (SOURCE.source_id, SOURCE.display_name) == ("antigravity", "Antigravity")
    [candidate] = SOURCE.discover(ctx).candidates
    assert (candidate.name, candidate.source_path) == ("ok", str(target))


def test_invalid_server_container(tmp_path):
    path = tmp_path / ".gemini/config/mcp_config.json"
    _write(path, '{"mcpServers": null}')
    assert SOURCE.discover(ImportContext(None, tmp_path)) == McpImportResult(
        source_errors=(McpSourceError(str(path), SourceErrorKind.INVALID, "mcpServers"),)
    )


def test_jsonc_bom_stdio_http_literals_and_url_alias(tmp_path):
    _write(
        tmp_path / ".gemini/config/mcp_config.json",
        '\ufeff{\n  // line\n  /* block */\n  "mcpServers": {\n'
        '    "local": {"type": "stdio", "command": "uvx", "args": ["srv"], "cwd": "/tmp/{{dir}}",'
        ' "env": {"LIT": "{{!cmd}}", "RAW": "$TOKEN ${ALT}"}, "disabled": true,},\n'
        '    "remote": {"type": " Streamable-HTTP ", "url": "https://a.test/mcp",'
        ' "headers": {"X-Lit": "{{!cmd}}"}, "oauth": false, "disabled": false,},\n'
        '    "legacy": {"serverUrl": "https://b.test/mcp"},\n'
        '    "same-url": {"type": "http", "url": "https://c.test/mcp", "serverUrl": "https://c.test/mcp"},\n'
        "  },\n}\n",
    )
    result = SOURCE.discover(ImportContext(None, tmp_path))
    assert result.source_errors == ()
    local, remote, legacy, same = (item.config for item in result.candidates)
    assert local is not None and local.transport == "stdio"
    assert remote is not None and remote.transport == "http"
    assert legacy is not None and same is not None
    assert [item.warnings for item in result.candidates] == [
        (ImportWarning(WarningKind.CWD_IMPORTED),),
        (
            ImportWarning(
                WarningKind.NOT_IMPORTED, (FieldOrigin(result.candidates[1].source_path, "mcpServers.remote.oauth"),)
            ),
        ),
        (),
        (),
    ]
    assert (local.command, local.args, local.cwd) == ("uvx", ["srv"], "/tmp/{{{{dir}}}}")
    assert local.env == {"LIT": "{{{{!cmd}}}}", "RAW": "$TOKEN ${ALT}"}
    assert (remote.headers, legacy.url, same.url) == (
        {"X-Lit": "{{{{!cmd}}}}"},
        "https://b.test/mcp",
        "https://c.test/mcp",
    )


def test_invalid_url_aliases_leave_valid_siblings(tmp_path):
    bad = {
        "bad-legacy": ({"serverUrl": []}, ".serverUrl"),
        "diff-urls": ({"url": "https://a.test", "serverUrl": "https://b.test"}, ".serverUrl"),
        "blank-legacy": ({"serverUrl": "  "}, ".serverUrl"),
    }
    result = _discover(
        tmp_path,
        {
            "ok-first": STDIO,
            **{name: entry for name, (entry, _) in bad.items()},
            "bad-scheme": {"serverUrl": "ftp://example.test"},
            "ok-last": HTTP,
        },
    )
    by_name = {c.name: c for c in result.candidates}
    assert result.source_errors == ()
    for name, (_, suffix) in bad.items():
        assert (by_name[name].problem, by_name[name].problem_field) == (
            Problem.INVALID_CONFIGURATION,
            f"mcpServers.{name}{suffix}",
        )
    assert (by_name["bad-scheme"].problem, by_name["bad-scheme"].problem_field) == (
        Problem.VALUE_NOT_REPRESENTABLE,
        "mcpServers.bad-scheme.serverUrl",
    )
    assert by_name["ok-first"].config is not None and by_name["ok-last"].config is not None


def test_unconsumed_and_auth_warnings(tmp_path):
    extra = {"enabledTools": ["a"], "disabledTools": ["b"], "timeoutSeconds": 30, "timeout": 10, "tools": []}
    local, remote = _discover(
        tmp_path,
        {
            "local": {**STDIO, "type": " STDIO ", "url": None, "serverUrl": []},
            "remote": {
                "type": " Streamable_HTTP ",
                "serverUrl": HTTP["url"],
                "command": [],
                **extra,
                "cwd": "/x",
                "oauth": {"id": "1"},
                "auth": True,
                "authProviderType": "google",
            },
        },
    ).candidates
    assert local.config is not None and local.config.command == STDIO["command"]
    assert remote.config is not None and remote.config.url == HTTP["url"]
    path = str(tmp_path / ".gemini/config/mcp_config.json")
    assert local.warnings == (
        ImportWarning(
            WarningKind.NOT_IMPORTED,
            (FieldOrigin(path, "mcpServers.local.url"), FieldOrigin(path, "mcpServers.local.serverUrl")),
        ),
    )
    assert remote.warnings == (
        ImportWarning(
            WarningKind.NOT_IMPORTED,
            tuple(
                FieldOrigin(path, f"mcpServers.remote.{key}")
                for key in ("command", *extra, "cwd", "oauth", "auth", "authProviderType")
            ),
        ),
    )
