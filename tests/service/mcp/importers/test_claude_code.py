# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Claude Code imports the top-level user server table only."""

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
from chrys.service.mcp.importers.claude_code import ClaudeCodeSource

CLAUDE = ClaudeCodeSource()


def _write(path, document):
    text = json.dumps(document)
    path.write_text(text, encoding="utf-8")
    return text


def test_scope_and_cheap_detection(tmp_path):
    workdir = tmp_path / "workspace"
    workdir.mkdir()
    ctx = ImportContext(str(workdir), tmp_path)
    _write(workdir / ".mcp.json", {"mcpServers": {"project": {"command": "python"}}})
    _write(tmp_path / "settings.json", {"mcpServers": {"settings": {"command": "node"}}})
    assert not CLAUDE.detect(ctx)
    assert CLAUDE.discover(ctx) == McpImportResult()

    user_file = tmp_path / ".claude.json"
    _write(user_file, {"projects": {str(workdir): {"mcpServers": {"local": {"command": "python"}}}}})
    assert CLAUDE.detect(ctx)
    assert CLAUDE.discover(ctx) == McpImportResult()
    user_file.write_text("{", encoding="utf-8")
    assert CLAUDE.detect(ctx)
    assert CLAUDE.discover(ctx).source_errors == (
        McpSourceError(str(user_file), SourceErrorKind.UNPARSABLE, line=1, column=2),
    )


def test_directory_override_and_container_error(tmp_path):
    folder = tmp_path / "override"
    folder.mkdir()
    path = folder / ".claude.json"
    _write(path, {"mcpServers": None})
    ctx = ImportContext(str(tmp_path), tmp_path, {"CLAUDE_CONFIG_DIR": "override"})
    assert CLAUDE.detect(ctx)
    assert CLAUDE.discover(ctx) == McpImportResult(
        source_errors=(McpSourceError(str(path), SourceErrorKind.INVALID, "mcpServers"),)
    )


def test_dot_config_json_precedence_and_empty_fallback(tmp_path):
    default_dir = tmp_path / ".claude"
    default_dir.mkdir()
    default_preferred = default_dir / ".config.json"
    default_fallback = tmp_path / ".claude.json"
    ctx = ImportContext(None, tmp_path)

    # A 0-byte .config.json is skipped and does not mask .claude.json or trigger detect.
    default_preferred.write_text("", encoding="utf-8")
    assert not CLAUDE.detect(ctx)
    assert CLAUDE.discover(ctx) == McpImportResult()

    _write(default_fallback, {"mcpServers": {"from-fallback": {"command": "python"}}})
    assert CLAUDE.detect(ctx)
    [candidate] = CLAUDE.discover(ctx).candidates
    assert (candidate.name, candidate.source_path) == ("from-fallback", str(default_fallback))

    _write(default_preferred, {"mcpServers": {"from-preferred": {"command": "node"}}})
    assert CLAUDE.detect(ctx)
    [candidate] = CLAUDE.discover(ctx).candidates
    assert (candidate.name, candidate.source_path) == ("from-preferred", str(default_preferred))

    # Custom CLAUDE_CONFIG_DIR follows the same non-empty .config.json -> .claude.json order.
    custom_dir = tmp_path / "custom"
    custom_dir.mkdir()
    custom_preferred = custom_dir / ".config.json"
    custom_fallback = custom_dir / ".claude.json"
    custom_ctx = ImportContext(str(tmp_path), tmp_path, {"CLAUDE_CONFIG_DIR": "custom"})

    custom_preferred.write_text("", encoding="utf-8")
    _write(custom_fallback, {"mcpServers": {"custom-fallback": {"command": "python"}}})
    [candidate] = CLAUDE.discover(custom_ctx).candidates
    assert (candidate.name, candidate.source_path) == ("custom-fallback", str(custom_fallback))

    _write(custom_preferred, {"mcpServers": {"custom-preferred": {"command": "node"}}})
    [candidate] = CLAUDE.discover(custom_ctx).candidates
    assert (candidate.name, candidate.source_path) == ("custom-preferred", str(custom_preferred))


def test_bad_siblings_do_not_hide_valid_servers(tmp_path):
    path = tmp_path / ".claude.json"
    entries = {
        "bad-args": {"command": "python", "args": [1]},
        "internal": {"type": " SDK "},
        "explicit-url": {"type": " Streamable_HTTP ", "url": "https://example.test", "command": "python"},
        "valid": {"command": "python", "args": ["-m", "server"]},
    }
    _write(path, {"mcpServers": entries})
    result = CLAUDE.discover(ImportContext(None, tmp_path))
    assert not result.source_errors
    candidates = {item.name: item for item in result.candidates}
    assert candidates.keys() == entries.keys()
    bad_args = candidates["bad-args"]
    assert bad_args.config is None
    assert (bad_args.problem, bad_args.problem_field) == (Problem.INVALID_CONFIGURATION, "mcpServers.bad-args.args")
    internal = candidates["internal"]
    assert internal.config is None
    assert (internal.problem, internal.transport) == (Problem.UNSUPPORTED_CONNECTION, "sdk")
    config = candidates["explicit-url"].config
    assert config is not None and config.transport == "http" and config.url == "https://example.test"
    assert candidates["explicit-url"].warnings == (
        ImportWarning(WarningKind.NOT_IMPORTED, (FieldOrigin(str(path), "mcpServers.explicit-url.command"),)),
    )
    valid = candidates["valid"].config
    assert valid is not None and (valid.command, valid.args) == ("python", ["-m", "server"])


def test_variables_in_fixed_fields_are_preserved(tmp_path):
    path = tmp_path / ".claude.json"
    _write(
        path,
        {
            "mcpServers": {
                "local": {
                    "command": "${MY-BIN}",
                    "args": ["fixed", "${MODULE:-fallback}"],
                    "cwd": "tools/${LITERAL}",
                    "env": {"TOKEN": "${GOOD:-fallback}:${MY-TOKEN:-def} {{!example}}"},
                },
                "remote": {"type": "http", "url": "${MY-URL}", "cwd": "ignored"},
            }
        },
    )
    local, remote = CLAUDE.discover(ImportContext(None, tmp_path)).candidates
    assert local.config is not None and not local.config.enabled
    assert (local.config.command, local.config.args) == ("${MY-BIN}", ["fixed", "${MODULE:-fallback}"])
    assert local.config.cwd == "tools/${LITERAL}"
    assert local.config.env == {"TOKEN": "${GOOD:-fallback}:${MY-TOKEN:-def} {{{{!example}}}}"}
    assert local.warnings == (
        ImportWarning(
            WarningKind.VARIABLE_DEFAULT_NOT_SUPPORTED, (FieldOrigin(str(path), "mcpServers.local.env.TOKEN"),)
        ),
        ImportWarning(
            WarningKind.VARIABLE_NOT_SUPPORTED,
            (
                FieldOrigin(str(path), "mcpServers.local.env.TOKEN"),
                FieldOrigin(str(path), "mcpServers.local.command"),
                FieldOrigin(str(path), "mcpServers.local.args[1]"),
            ),
        ),
        ImportWarning(WarningKind.CWD_IMPORTED),
    )
    assert remote.config is not None and not remote.config.enabled and remote.config.url == "${MY-URL}"
    assert not remote.config.cwd
    assert remote.warnings == (
        ImportWarning(WarningKind.NOT_IMPORTED, (FieldOrigin(str(path), "mcpServers.remote.cwd"),)),
        ImportWarning(WarningKind.URL_VARIABLE_NOT_SUPPORTED, (FieldOrigin(str(path), "mcpServers.remote.url"),)),
    )


def test_templates_and_unconsumed_settings(tmp_path):
    _write(
        tmp_path / ".claude.json",
        {
            "mcpServers": {
                "remote": {
                    "type": "streamable-http",
                    "url": "https://example.test",
                    "headers": {
                        "Authorization": "Bearer ${API_KEY}",
                        "X-Token": "${TOKEN:-fallback}",
                        "X-Literal": "{{!touch /tmp/x}}",
                    },
                    "oauth": {},
                    "enabled": True,
                    "disabled": ["ignored"],
                    "timeout": 123,
                    "allowedTools": ["example"],
                },
                "local": {
                    "command": "python",
                    "env": {
                        "FOO": "${FOO:-bar}",
                        "BAD_DEFAULT": "${123BAD:-default}",
                        "MIXED": "${FOO:-bar} ${123BAD}",
                        "LITERAL": "{{!touch /tmp/x}}",
                    },
                },
                "even-braces": {"command": "python", "env": {"FOO": "{{${FOO}"}},
                "odd-braces": {"command": "python", "env": {"FOO": "{${FOO}"}},
            }
        },
    )
    remote, local, even, odd = CLAUDE.discover(ImportContext(None, tmp_path, {"API_KEY": "secret"})).candidates
    assert remote.config is not None and local.config is not None
    assert remote.config.enabled is False
    assert remote.config.headers == {
        "Authorization": "Bearer {{API_KEY}}",
        "X-Token": "${TOKEN:-fallback}",
        "X-Literal": "{{{{!touch /tmp/x}}}}",
    }
    path = str(tmp_path / ".claude.json")
    assert remote.warnings == (
        ImportWarning(
            WarningKind.NOT_IMPORTED,
            (
                FieldOrigin(path, "mcpServers.remote.oauth"),
                FieldOrigin(path, "mcpServers.remote.timeout"),
                FieldOrigin(path, "mcpServers.remote.allowedTools"),
            ),
        ),
        ImportWarning(
            WarningKind.VARIABLE_DEFAULT_NOT_SUPPORTED,
            (FieldOrigin(path, "mcpServers.remote.headers.X-Token"),),
            "TOKEN",
        ),
    )
    assert local.config.env == {
        "FOO": "${FOO:-bar}",
        "BAD_DEFAULT": "${123BAD:-default}",
        "MIXED": "${FOO:-bar} ${123BAD}",
        "LITERAL": "{{{{!touch /tmp/x}}}}",
    }
    assert local.warnings == (
        ImportWarning(
            WarningKind.VARIABLE_DEFAULT_NOT_SUPPORTED, (FieldOrigin(path, "mcpServers.local.env.FOO"),), "FOO"
        ),
        ImportWarning(
            WarningKind.VARIABLE_NOT_SUPPORTED,
            (
                FieldOrigin(path, "mcpServers.local.env.BAD_DEFAULT"),
                FieldOrigin(path, "mcpServers.local.env.MIXED"),
            ),
        ),
        ImportWarning(WarningKind.VARIABLE_DEFAULT_NOT_SUPPORTED, (FieldOrigin(path, "mcpServers.local.env.MIXED"),)),
    )
    # Two literal opening braces are representable, three in the source including the variable's brace.
    assert even.config is not None
    assert even.config.env == {"FOO": "{{{{{{FOO}}"}
    assert odd.config is not None and odd.config.env == {"FOO": "{${FOO}"}
    assert odd.warnings == (
        ImportWarning(WarningKind.VARIABLE_NOT_SUPPORTED, (FieldOrigin(path, "mcpServers.odd-braces.env.FOO"),)),
    )
