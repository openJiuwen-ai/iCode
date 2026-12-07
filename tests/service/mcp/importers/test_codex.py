# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""User-scoped Codex MCP discovery and projection."""

from __future__ import annotations

import pytest

from chrys.service.mcp.importers import (
    FieldOrigin,
    ImportContext,
    ImportWarning,
    McpImportResult,
    Problem,
    SourceErrorKind,
    WarningKind,
)
from chrys.service.mcp.importers.codex import CodexSource

CODEX = CodexSource()


def test_scope_and_detection(tmp_path):
    workspace = tmp_path / "workspace"
    project = workspace / ".codex" / "config.toml"
    project.parent.mkdir(parents=True)
    project.write_text('[mcp_servers.project]\ncommand = "node"\n', encoding="utf-8")
    ctx = ImportContext(str(workspace), tmp_path)
    assert not CODEX.detect(ctx)
    assert CODEX.discover(ctx) == McpImportResult()

    user = tmp_path / ".codex" / "config.toml"
    user.parent.mkdir()
    user.write_text("", encoding="utf-8")
    assert CODEX.display_name == "ChatGPT (Codex)"
    assert CODEX.detect(ctx)
    assert CODEX.discover(ctx) == McpImportResult()

    user.write_text('[mcp.servers.legacy]\ncommand = "node"\n', encoding="utf-8")
    assert CODEX.discover(ctx) == McpImportResult()
    user.write_text('[mcp_servers.home]\ncommand = "node"\n', encoding="utf-8")
    (home,) = CODEX.discover(ctx).candidates
    assert (home.name, home.source_path) == ("home", str(user))

    override = workspace / "override" / "config.toml"
    override.parent.mkdir()
    override.write_text(
        '[projects.example]\ntrust_level = "untrusted"\n[mcp_servers.override]\ncommand = "node"\n',
        encoding="utf-8",
    )
    for environ, expected, name in (
        ({"CODEX_HOME": "   "}, user, "home"),
        ({"CODEX_HOME": " override "}, override, "override"),
    ):
        ctx = ImportContext(str(workspace), tmp_path, environ)
        assert CODEX.detect(ctx)
        (item,) = CODEX.discover(ctx).candidates
        assert (item.name, item.source_path) == (name, str(expected))


@pytest.fixture
def discover(tmp_path):
    path = tmp_path / "config.toml"
    ctx = ImportContext(None, tmp_path, {"CODEX_HOME": str(tmp_path)})

    def read(document: str) -> McpImportResult:
        path.write_text(document, encoding="utf-8")
        assert CODEX.detect(ctx)
        return CODEX.discover(ctx)

    return read


@pytest.mark.parametrize(
    ("document", "kind", "field"),
    [("[", SourceErrorKind.UNPARSABLE, ""), ("mcp_servers = []", SourceErrorKind.INVALID, "mcp_servers")],
)
def test_file_errors(discover, tmp_path, document, kind, field):
    result = discover(document)
    assert result.candidates == ()
    (error,) = result.source_errors
    assert (error.path, error.kind, error.field) == (str(tmp_path / "config.toml"), kind, field)


def test_projection_and_warnings(discover, tmp_path):
    result = discover("""
        [mcp_servers.local]
        command = "python"
        args = ["-m", "server"]
        cwd = "~/{{literal}}"
        env = { LITERAL = "{{!cmd}}" }
        enabled = "false"
        env_vars = ["PATH"]
        http_headers = 1

        [mcp_servers.remote]
        url = "HTTPS://example.test/mcp"
        enabled = "false"
        http_headers = { X-Mode = "static", X-Static = "{{LITERAL}}", x-static = "{{LITERAL}}", Authorization = "static" }
        env_http_headers = { x-mode = "MODE", authorization = "LOWER_TOKEN" }
        bearer_token_env_var = "TOKEN"
        bearer_token = "unused-auth-secret"
        oauth = false
        env_vars = ["PATH"]
        oauth_resource = "resource"
        auth = true
        tool_timeout_sec = 5
        startup_timeout_sec = 10
        startup_timeout_ms = 10000
        enabled_tools = ["one"]
        disabled_tools = ["two"]
        omit_tools_from = []
        default_tools_approval_mode = "prompt"
        environment_id = "example"
        custom_setting = true
        """)
    assert result.source_errors == ()
    local, remote = result.candidates
    assert local.config is not None and remote.config is not None
    assert (local.config.transport, local.config.command, local.config.args) == ("stdio", "python", ["-m", "server"])
    assert local.config.env == {"LITERAL": "{{{{!cmd}}}}"}
    assert local.config.cwd == "~/{{{{literal}}}}"
    assert (remote.config.transport, remote.config.url) == ("http", "https://example.test/mcp")
    assert remote.config.headers == {
        "x-static": "{{{{LITERAL}}}}",
        "x-mode": "{{MODE}}",
        "Authorization": "Bearer {{TOKEN}}",
    }
    path = str(tmp_path / "config.toml")
    assert local.warnings == (
        ImportWarning(
            WarningKind.NOT_IMPORTED,
            (FieldOrigin(path, "mcp_servers.local.env_vars"), FieldOrigin(path, "mcp_servers.local.http_headers")),
        ),
        ImportWarning(WarningKind.CWD_IMPORTED),
    )
    assert remote.warnings == (
        ImportWarning(
            WarningKind.NOT_IMPORTED,
            tuple(
                FieldOrigin(path, f"mcp_servers.remote.{key}")
                for key in (
                    "bearer_token",
                    "oauth",
                    "env_vars",
                    "oauth_resource",
                    "auth",
                    "tool_timeout_sec",
                    "startup_timeout_sec",
                    "startup_timeout_ms",
                    "enabled_tools",
                    "disabled_tools",
                    "omit_tools_from",
                    "default_tools_approval_mode",
                    "environment_id",
                    "custom_setting",
                )
            ),
        ),
    )


def test_invalid_siblings_are_isolated(discover):
    invalid = {
        '" "': ('{ command = "node" }', ""),
        "scalar": ("7", ""),
        "missing": ("{}", ""),
        "both": ('{ command = "node", url = "https://example.test" }', ""),
        "bad_command": ('{ command = " " }', ".command"),
        "bad_args": ('{ command = "node", args = [1] }', ".args"),
        "bad_env": ('{ command = "node", env = { X = 1 } }', ".env"),
        "bad_cwd": ('{ command = "node", cwd = 1 }', ".cwd"),
        "bad_url": ("{ url = 1 }", ".url"),
        "bad_headers": ('{ url = "https://example.test", http_headers = [] }', ".http_headers"),
        "bad_env_headers": ('{ url = "https://example.test", env_http_headers = { X = 1 } }', ".env_http_headers"),
        "bad_token": ('{ url = "https://example.test", bearer_token_env_var = 1 }', ".bearer_token_env_var"),
    }
    entries = "\n".join(f"{name} = {value}" for name, (value, _) in invalid.items())
    result = discover(f'[mcp_servers]\n{entries}\nvalid = {{ command = "node", enabled = "false" }}')
    assert result.source_errors == ()
    candidates = {item.name: item for item in result.candidates}
    assert len(candidates) == len(invalid) + 1
    for name, (_, suffix) in invalid.items():
        name = name.strip('"')
        item = candidates[name]
        assert item.config is None
        assert (item.problem, item.problem_field) == (Problem.INVALID_CONFIGURATION, f"mcp_servers.{name}{suffix}")
    assert candidates["valid"].config is not None


@pytest.mark.parametrize(
    ("entry", "setting"),
    [
        ('http_headers = { X = "a", x = "b" }', "http_headers.x"),
        ('env_http_headers = { X = "A", x = "B" }', "env_http_headers.x"),
        ('env_http_headers = { X = " " }', "env_http_headers.X"),
        (
            'env_http_headers = { Authorization = "中" }\nbearer_token_env_var = "TOKEN"',
            "env_http_headers.Authorization",
        ),
        (r'env_http_headers = { X = "!cmd\tbad" }', "env_http_headers.X"),
        ('env_http_headers = { "Bad Header" = "TOKEN" }', "env_http_headers.Bad Header"),
        ('bearer_token_env_var = ""', "bearer_token_env_var"),
        ('bearer_token_env_var = "中"', "bearer_token_env_var"),
    ],
)
def test_unrepresentable_headers(discover, entry, setting):
    (item,) = discover(f'[mcp_servers.remote]\nurl = "https://example.test"\n{entry}').candidates
    assert (item.problem, item.problem_field) == (Problem.VALUE_NOT_REPRESENTABLE, f"mcp_servers.remote.{setting}")


def test_invalid_variable_names_are_literal_and_only_effective_headers_warn(discover):
    result = discover(r"""
        [mcp_servers.remote]
        url = "https://example.test"
        env_http_headers = { authorization = "!overridden", X = "!evil", Y = "{{!example}}", Z = "VALID" }
        bearer_token_env_var = " \t{{!token}}\t "
    """)
    (item,) = result.candidates
    assert item.config is not None and not item.config.enabled
    assert item.config.headers == {
        "X": "!evil",
        "Y": "{{{{!example}}}}",
        "Z": "{{VALID}}",
        "Authorization": "Bearer {{{{!token}}}}",
    }
    assert item.warnings == (
        ImportWarning(
            WarningKind.VARIABLE_NOT_SUPPORTED,
            tuple(
                FieldOrigin(item.source_path, f"mcp_servers.remote.{field}")
                for field in ("bearer_token_env_var", "env_http_headers.X", "env_http_headers.Y")
            ),
        ),
    )
