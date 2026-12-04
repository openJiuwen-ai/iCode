# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""User-scoped OpenCode MCP discovery and projection."""

from __future__ import annotations

import json
from pathlib import Path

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
from chrys.service.mcp.importers.opencode import OpenCodeSource

SOURCE = OpenCodeSource()
LOCAL = {"type": "local", "command": ["node"]}
REMOTE = {"type": "remote", "url": "https://example.test/mcp"}


def _write(path, document):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(document), encoding="utf-8")


def test_only_user_directories_in_precedence_order(tmp_path):
    project = tmp_path / "project"
    for path in (
        project / "opencode.json",
        project / ".opencode/opencode.json",
        tmp_path / ".opencode/config.json",
    ):
        _write(path, {"mcp": {"ignored": LOCAL}})
    ctx = ImportContext(str(project), tmp_path, {"OPENCODE_CONFIG": "   "})
    assert not SOURCE.detect(ctx)
    assert SOURCE.discover(ctx) == McpImportResult()

    default = tmp_path / ".config/opencode/config.json"
    xdg = tmp_path / "xdg/opencode/config.json"
    for path in (default, xdg):
        _write(path, {"mcp": {path.parent.name: LOCAL}})
    for environ, expected in (
        ({"OPENCODE_CONFIG_DIR": "", "XDG_CONFIG_HOME": "../xdg"}, xdg),
        ({"XDG_CONFIG_HOME": ""}, default),
    ):
        ctx = ImportContext(str(project), tmp_path, environ)
        assert SOURCE.detect(ctx)
        assert (SOURCE.source_id, SOURCE.display_name) == ("opencode", "OpenCode")
        [candidate] = SOURCE.discover(ctx).candidates
        assert Path(candidate.source_path).resolve() == expected.resolve()


def test_custom_directory_layers_after_standard_user_directory(tmp_path):
    standard = tmp_path / "xdg/opencode/config.json"
    override = tmp_path / "override"
    _write(standard, {"mcp": {"standard": LOCAL, "shared": {**REMOTE, "headers": {"X-Base": "base"}}}})
    _write(override / "config.json", {"mcp": {"ignored": LOCAL}})
    _write(
        override / "opencode.json", {"mcp": {"custom": LOCAL, "shared": {**REMOTE, "headers": {"X-Extra": "extra"}}}}
    )
    latest = override / "opencode.jsonc"
    _write(latest, {"mcp": {"shared": {**REMOTE, "url": "https://latest.test/mcp"}}})
    ctx = ImportContext(None, tmp_path, {"OPENCODE_CONFIG_DIR": "~/override", "XDG_CONFIG_HOME": "~/xdg"})

    assert SOURCE.detect(ctx)
    result = SOURCE.discover(ctx)
    assert not result.source_errors
    assert {candidate.name: candidate.source_path for candidate in result.candidates} == {
        "standard": str(standard),
        "custom": str(override / "opencode.json"),
        "shared": str(latest),
    }
    shared = next(candidate for candidate in result.candidates if candidate.name == "shared")
    assert shared.config is not None
    assert shared.config.url == "https://latest.test/mcp"
    assert shared.config.headers == {}


def test_precedence_standard_then_explicit_then_custom_directory(tmp_path):
    standard = tmp_path / ".config/opencode/opencode.json"
    _write(
        standard,
        {
            "mcp": {
                "from-standard": LOCAL,
                "explicit-wins": {**REMOTE, "url": "https://standard.test/mcp"},
                "shared": {**REMOTE, "url": "https://standard.test/mcp"},
            }
        },
    )
    explicit = tmp_path / "custom/explicit.jsonc"
    _write(
        explicit,
        {
            "mcp": {
                "only-explicit": LOCAL,
                "explicit-wins": {**REMOTE, "url": "https://explicit.test/mcp"},
                "shared": {**REMOTE, "url": "https://explicit.test/mcp"},
            }
        },
    )
    ctx = ImportContext(None, tmp_path, {"OPENCODE_CONFIG": "~/custom/explicit.jsonc"})
    assert SOURCE.detect(ctx)
    by_name = {c.name: c for c in SOURCE.discover(ctx).candidates}
    assert set(by_name) == {"from-standard", "only-explicit", "explicit-wins", "shared"}
    assert by_name["explicit-wins"].source_path == str(explicit)
    assert by_name["shared"].source_path == str(explicit)

    override = tmp_path / "override"
    _write(override / "opencode.jsonc", {"mcp": {"from-dir": LOCAL, "shared": REMOTE}})
    ctx = ImportContext(
        None,
        tmp_path,
        {"OPENCODE_CONFIG_DIR": "~/override", "OPENCODE_CONFIG": " ~/custom/explicit.jsonc "},
    )
    result = SOURCE.discover(ctx)
    assert not result.source_errors
    by_name = {candidate.name: candidate for candidate in result.candidates}
    assert by_name["from-standard"].source_path == str(standard)
    assert by_name["from-dir"].source_path == str(override / "opencode.jsonc")
    assert by_name["only-explicit"].source_path == str(explicit)
    assert by_name["explicit-wins"].source_path == str(explicit)
    shared = by_name["shared"]
    assert shared.source_path == str(override / "opencode.jsonc")
    assert shared.config is not None and shared.config.url == REMOTE["url"]

    # Pointing OPENCODE_CONFIG at a directory file does not duplicate parse errors.
    invalid = override / "opencode.json"
    invalid.write_text("{", encoding="utf-8")
    ctx = ImportContext(None, tmp_path, {"OPENCODE_CONFIG_DIR": "~/override", "OPENCODE_CONFIG": str(invalid)})
    assert SOURCE.discover(ctx).source_errors == (
        McpSourceError(str(invalid), SourceErrorKind.UNPARSABLE, line=1, column=2),
    )


def test_v1_enabled_only_entries_are_ignored_and_do_not_override(tmp_path):
    folder = tmp_path / ".config/opencode"
    base, override = folder / "opencode.json", folder / "opencode.jsonc"
    _write(
        base,
        {
            "mcp": {
                "toggle-off": {"enabled": False},
                "toggle-on": {"enabled": True, "timeout": 10},
                "bad-toggle": {"enabled": "true"},
                "missing-type": {"command": ["npx", "server"], "enabled": True},
                "kept": REMOTE,
            }
        },
    )
    _write(override, {"mcp": {"kept": {"enabled": False}}})

    result = SOURCE.discover(ImportContext(None, tmp_path))
    assert not result.source_errors
    by_name = {candidate.name: candidate for candidate in result.candidates}
    assert set(by_name) == {"bad-toggle", "missing-type", "kept"}
    for name in ("bad-toggle", "missing-type"):
        assert by_name[name].config is None
        assert (by_name[name].problem, by_name[name].problem_field) == (
            Problem.INVALID_CONFIGURATION,
            f"mcp.{name}",
        )
    kept = by_name["kept"]
    assert kept.source_path == str(base)
    assert kept.config is not None and kept.config.url == REMOTE["url"]


def test_custom_directory_resolving_to_user_directory_is_read_once(tmp_path):
    standard = tmp_path / ".config/opencode"
    (standard / "sub").mkdir(parents=True)
    invalid = standard / "opencode.json"
    invalid.write_text("{", encoding="utf-8")
    ctx = ImportContext(None, tmp_path, {"OPENCODE_CONFIG_DIR": "~/.config/opencode/sub/.."})

    [error] = SOURCE.discover(ctx).source_errors
    assert Path(error.path).resolve() == invalid.resolve()
    assert (error.kind, error.line, error.column) == (SourceErrorKind.UNPARSABLE, 1, 2)


def test_file_order_replaces_servers_and_isolates_errors(tmp_path):
    folder = tmp_path / ".config/opencode"
    legacy, modern, jsonc = (folder / name for name in ("config.json", "opencode.json", "opencode.jsonc"))
    _write(legacy, {"mcp": {"legacy": LOCAL, "overridden": LOCAL}})
    _write(modern, {"mcp": {"overridden": {**REMOTE, "headers": {"Authorization": "old"}}, "broken-later": LOCAL}})
    jsonc.write_text(
        '{"mcp": { // user overrides\n'
        '"overridden": {"type": "remote", "url": "https://other.test/mcp",},\n'
        '"broken-later": null,},}',
        encoding="utf-8",
    )
    ctx = ImportContext(None, tmp_path)
    result = SOURCE.discover(ctx)
    legacy_only, overridden, broken = result.candidates
    assert result.source_errors == ()
    assert legacy_only.name == "legacy" and legacy_only.source_path == str(legacy)
    assert overridden.config is not None and overridden.config.url == "https://other.test/mcp"
    assert overridden.source_path == str(jsonc) and overridden.config.headers == {}
    assert (broken.source_path, broken.problem, broken.problem_field) == (
        str(jsonc),
        Problem.INVALID_CONFIGURATION,
        "mcp.broken-later",
    )

    jsonc.write_text("{", encoding="utf-8")
    result = SOURCE.discover(ctx)
    assert result.source_errors == (McpSourceError(str(jsonc), SourceErrorKind.UNPARSABLE, line=1, column=2),)
    overridden = result.candidates[1]
    assert overridden.source_path == str(modern)
    assert overridden.config is not None and overridden.config.headers == {"Authorization": "old"}
    legacy.unlink()
    modern.unlink()
    assert SOURCE.detect(ctx)


def test_refusals_and_warnings_keep_their_file_and_field(tmp_path):
    folder = tmp_path / ".config/opencode"
    base, override = folder / "opencode.json", folder / "opencode.jsonc"
    _write(
        base,
        {
            "mcp": {
                "servers": {
                    "demo": {**REMOTE, "headers": {"Authorization": "{file:token}"}},
                    "bad-arg": {**LOCAL, "command": ["node", "a\u2028b"]},
                    "bad-url": {"type": "remote", "url": "ftp://example.test/{env:PATH}"},
                    "warned": {**REMOTE, "timeout": 10, "oauth": {}},
                    "unknown": REMOTE,
                }
            }
        },
    )
    _write(
        override,
        {
            "mcp": {
                "demo": {**REMOTE, "url": "https://other.test/mcp"},
                "dynamic-path": {**REMOTE, "url": "https://other.test/{env:PATH}"},
                "warned": {"type": "remote", "oauth": False},
                "servers": {"unknown": {"type": " Future-Transport "}},
            }
        },
    )

    result = SOURCE.discover(ImportContext(None, tmp_path))
    assert not result.source_errors
    by_name = {candidate.name: candidate for candidate in result.candidates}
    expected_refusals = {
        "bad-arg": (Problem.VALUE_NOT_REPRESENTABLE, "mcp.servers.bad-arg.command[1]"),
        "bad-url": (Problem.VALUE_NOT_REPRESENTABLE, "mcp.servers.bad-url.url"),
    }
    for name, (problem, field) in expected_refusals.items():
        candidate = by_name[name]
        assert candidate.config is None
        assert (candidate.source_path, candidate.problem, candidate.problem_field) == (str(base), problem, field)

    demo = by_name["demo"]
    assert demo.config is not None and demo.config.headers == {} and demo.warnings == ()
    dynamic = by_name["dynamic-path"]
    assert dynamic.config is not None and dynamic.config.url == "https://other.test/{env:PATH}"
    assert dynamic.warnings == (
        ImportWarning(WarningKind.URL_VARIABLE_NOT_SUPPORTED, (FieldOrigin(str(override), "mcp.dynamic-path.url"),)),
    )
    warned = by_name["warned"]
    assert warned.config is None
    assert (warned.source_path, warned.problem, warned.problem_field) == (
        str(override),
        Problem.INVALID_CONFIGURATION,
        "mcp.warned.url",
    )
    unknown = by_name["unknown"]
    assert unknown.config is None
    assert (unknown.source_path, unknown.problem, unknown.problem_field, unknown.transport) == (
        str(override),
        Problem.UNSUPPORTED_CONNECTION,
        "",
        "future-transport",
    )


def test_v1_and_v2_replace_across_files_and_fall_back_to_valid_v1(tmp_path):
    folder = tmp_path / ".config/opencode"
    base, override = folder / "opencode.json", folder / "opencode.jsonc"
    remote = {**REMOTE, "headers": {"X-Inherited": "base", "X-Changed": "base"}}
    later = {"type": "remote", "url": "https://latest.test/mcp", "headers": {"X-Changed": "later"}, "timeout": 2000}
    _write(
        base,
        {
            "mcp": {
                "v1-first": remote,
                "v2-first": LOCAL,
                "fallback": REMOTE,
                "servers": {"v2-first": remote},
            }
        },
    )
    _write(
        override,
        {
            "mcp": {
                "v2-first": later,
                "fallback": LOCAL,
                "unrepresentable-v2": LOCAL,
                "both-invalid": {"type": "local"},
                "servers": {
                    "v1-first": later,
                    "fallback": {"url": "https://example.test/missing-type"},
                    "unrepresentable-v2": {**REMOTE, "url": "ftp://example.test/mcp"},
                    "both-invalid": {"type": "remote"},
                },
            }
        },
    )

    result = SOURCE.discover(ImportContext(None, tmp_path))
    assert not result.source_errors
    by_name = {candidate.name: candidate for candidate in result.candidates}
    for name, prefix in (("v1-first", "mcp.servers.v1-first"), ("v2-first", "mcp.v2-first")):
        candidate = by_name[name]
        assert candidate.source_path == str(override)
        assert candidate.config is not None
        assert candidate.config.url == later["url"]
        assert candidate.config.headers == {"X-Changed": "later"}
        assert candidate.warnings == (
            ImportWarning(WarningKind.NOT_IMPORTED, (FieldOrigin(str(override), f"{prefix}.timeout"),)),
        )
    for name in ("fallback", "unrepresentable-v2"):
        candidate = by_name[name]
        assert candidate.config is not None and candidate.config.transport == "stdio"
        assert candidate.config.command == LOCAL["command"][0] and candidate.warnings == ()
    refused = by_name["both-invalid"]
    assert refused.config is None and refused.problem is Problem.INVALID_CONFIGURATION
    assert refused.problem_field == "mcp.servers.both-invalid.url"


def test_v1_v2_reserved_names_and_container_errors(tmp_path):
    folder = tmp_path / ".config/opencode"
    legacy, modern, latest = (folder / name for name in ("config.json", "opencode.json", "opencode.jsonc"))
    _write(legacy, {"mcp": {"servers": LOCAL, "timeout": REMOTE}})
    ctx = ImportContext(None, tmp_path)
    result = SOURCE.discover(ctx)
    assert result.source_errors == ()
    assert [(item.name, item.config.transport) for item in result.candidates if item.config] == [
        ("servers", "stdio"),
        ("timeout", "http"),
    ]
    _write(legacy, {"mcp": {"v1": LOCAL, "shared": LOCAL, "timeout": {"startup": 20}, "servers": {"shared": REMOTE}}})
    _write(modern, {"mcp": {"servers": None, "v1-sibling": LOCAL}})
    _write(latest, {"mcp": []})
    result = SOURCE.discover(ctx)
    assert result.source_errors == (
        McpSourceError(str(modern), SourceErrorKind.INVALID, "mcp.servers"),
        McpSourceError(str(latest), SourceErrorKind.INVALID, "mcp"),
    )
    assert [(item.name, item.config.transport) for item in result.candidates if item.config] == [
        ("v1", "stdio"),
        ("shared", "http"),
        ("v1-sibling", "stdio"),
    ]
    assert len(result.candidates) == 3


def test_projection_and_skipped_settings(tmp_path):
    path = tmp_path / ".config/opencode/opencode.json"
    extras = {"timeout": 10, "codemode": True, "protocol": "stdio", "pool": 1, "extra": "unused"}
    _write(
        path,
        {
            "permission": {},
            "tools": {},
            "experimental": {"mcp_timeout": 100},
            "mcp": {
                "local": {
                    **LOCAL,
                    **extras,
                    "command": ["node", "server.js"],
                    "enabled": True,
                    "environment": {"TOKEN": "{env:TOKEN}", "LITERAL": "{{!cmd}}"},
                    "cwd": "{env:HOME}/{{!cmd}}",
                },
                "servers": {
                    "remote": {
                        **REMOTE,
                        "headers": {"X-Token": "Bearer {env:TOKEN}", "X-Literal": "{{!cmd}}"},
                        "oauth": {},
                        "disabled": False,
                    },
                },
            },
        },
    )
    result = SOURCE.discover(ImportContext(None, tmp_path, {"TOKEN": "do not expand"}))
    assert result.source_errors == ()
    local, remote = result.candidates
    assert local.config is not None and remote.config is not None
    assert (local.config.transport, local.config.command, local.config.args) == ("stdio", "node", ["server.js"])
    assert local.config.env == {"TOKEN": "{{TOKEN}}", "LITERAL": "{{{{!cmd}}}}"}
    assert local.config.cwd == "{{HOME}}/{{{{!cmd}}}}"
    assert local.warnings == (
        ImportWarning(WarningKind.NOT_IMPORTED, tuple(FieldOrigin(str(path), f"mcp.local.{key}") for key in extras)),
        ImportWarning(WarningKind.CWD_IMPORTED),
    )
    assert (remote.config.transport, remote.config.url) == ("http", REMOTE["url"])
    assert remote.config.headers == {"X-Token": "Bearer {{TOKEN}}", "X-Literal": "{{{{!cmd}}}}"}
    assert remote.warnings == (
        ImportWarning(WarningKind.NOT_IMPORTED, (FieldOrigin(str(path), "mcp.servers.remote.oauth"),)),
    )


@pytest.mark.parametrize(
    ("name", "entry", "field", "problem"),
    [
        ("bad", {**LOCAL, "type": "LOCAL"}, ".type", Problem.INVALID_CONFIGURATION),
        ("bad", {**LOCAL, "command": [" "]}, ".command[0]", Problem.INVALID_CONFIGURATION),
        ("bad", {**LOCAL, "environment": {"X": 1}}, ".environment.X", Problem.INVALID_CONFIGURATION),
        ("bad", {**LOCAL, "cwd": None}, ".cwd", Problem.INVALID_CONFIGURATION),
        ("bad", {**REMOTE, "headers": {"X-Bad": 1}}, ".headers.X-Bad", Problem.INVALID_CONFIGURATION),
        ("bad", {**REMOTE, "headers": {"{file:key}": "val"}}, ".headers.{file:key}", Problem.VALUE_NOT_REPRESENTABLE),
    ],
)
def test_refusals_are_limited_to_the_entry(tmp_path, name, entry, field, problem):
    path = tmp_path / ".config/opencode/opencode.json"
    _write(path, {"mcp": {"servers": {name: entry, "sibling": LOCAL}}})
    result = SOURCE.discover(ImportContext(None, tmp_path))
    refused, sibling = result.candidates
    assert result.source_errors == () and sibling.config is not None
    assert refused.config is None and refused.problem is problem
    assert refused.problem_field == f"mcp.servers.{name}{field}"


def test_unknown_transport_reports_its_defining_file(tmp_path):
    folder = tmp_path / ".config/opencode"
    base, override = folder / "opencode.json", folder / "opencode.jsonc"
    _write(base, {"mcp": {"demo": REMOTE}})
    _write(override, {"mcp": {"servers": {"demo": {"type": " Future-Transport "}}, "sibling": LOCAL}})

    result = SOURCE.discover(ImportContext(None, tmp_path))
    refused, sibling = result.candidates
    assert result.source_errors == () and sibling.config is not None
    assert refused.config is None and refused.problem is Problem.UNSUPPORTED_CONNECTION
    assert (refused.source_path, refused.problem_field, refused.transport) == (str(override), "", "future-transport")


def test_unsupported_references_are_preserved_with_field_warnings(tmp_path):
    path = tmp_path / ".config/opencode/opencode.json"
    name = "{file:name}"
    _write(
        path,
        {
            "mcp": {
                name: {
                    **LOCAL,
                    "command": ["{env:BIN}", "{file:arg}"],
                    "cwd": "{env:GOOD}:{file:dir}",
                    "environment": {"{env:KEY}": "{env:BAD-NAME} {{!example}}"},
                },
                "remote": {
                    **REMOTE,
                    "url": "{file:url}",
                    "headers": {"X": "{env:GOOD}:{file:secret} {{!example}}"},
                    "timeout": 10,
                    "oauth": {},
                },
            }
        },
    )
    local, remote = SOURCE.discover(ImportContext(None, tmp_path)).candidates
    assert local.config is not None and not local.config.enabled
    assert (local.config.name, local.config.command, local.config.args) == (name, "{env:BIN}", ["{file:arg}"])
    assert local.config.cwd == "{env:GOOD}:{file:dir}"
    assert local.config.env == {"{env:KEY}": "{env:BAD-NAME} {{{{!example}}}}"}
    assert local.warnings == (
        ImportWarning(
            WarningKind.VALUE_FROM_FILE,
            tuple(FieldOrigin(str(path), f"mcp.{name}{suffix}") for suffix in ("", ".command[1]", ".cwd")),
        ),
        ImportWarning(
            WarningKind.VARIABLE_NOT_SUPPORTED,
            tuple(
                FieldOrigin(str(path), f"mcp.{name}{suffix}") for suffix in (".command[0]", ".environment.{env:KEY}")
            ),
        ),
        ImportWarning(WarningKind.CWD_IMPORTED),
    )
    assert remote.config is not None and not remote.config.enabled
    assert remote.config.url == "{file:url}"
    assert remote.config.headers == {"X": "{env:GOOD}:{file:secret} {{{{!example}}}}"}
    assert remote.warnings == (
        ImportWarning(
            WarningKind.NOT_IMPORTED,
            (FieldOrigin(str(path), "mcp.remote.timeout"), FieldOrigin(str(path), "mcp.remote.oauth")),
        ),
        ImportWarning(
            WarningKind.VALUE_FROM_FILE,
            (FieldOrigin(str(path), "mcp.remote.url"), FieldOrigin(str(path), "mcp.remote.headers.X")),
        ),
    )
