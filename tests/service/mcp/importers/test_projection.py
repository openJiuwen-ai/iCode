# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shared validation and literal template projection."""

from __future__ import annotations

import re
from dataclasses import replace

import pytest

from chrys.foundation.util.env_templates import resolve_env_templates
from chrys.service.mcp.importers import ImportWarning, Problem, WarningKind
from chrys.service.mcp.importers._projection import (
    convert,
    literal,
    render,
    resolve_standard_transport,
    url_template,
)
from chrys.service.mcp.importers.contracts import FieldOrigin, FieldOrigins, Refusal, SourceServer, Var
from chrys.service.mcp.validation import validate_mcp_http_url

_STDIO = SourceServer(" demo ", "source.json", "stdio", command="python")
_HTTP = SourceServer("demo", "source.json", "http", url=" HTTPS://example.com/mcp ")
_BASE = FieldOrigin("source.json", "servers.demo")
_URL_REFERENCES = re.compile(r"\$\{[^}]+\}|\{file:[^}]+\}")


@pytest.mark.parametrize(
    ("declared", "expected"),
    [
        (" STDIO ", "stdio"),
        (" HTTP ", "http"),
        ("streamable-http", "http"),
        ("Streamable_HTTP", "http"),
        ("StreamableHttp", "http"),
    ],
)
def test_standard_transport_declaration_wins(declared, expected):
    assert resolve_standard_transport({"type": declared}, _BASE) == expected
    assert resolve_standard_transport({"type": declared, "command": None, "url": None}, _BASE) == expected


@pytest.mark.parametrize(
    ("declared", "expected"),
    [
        (None, Refusal.at(Problem.INVALID_CONFIGURATION, _BASE.child("type"))),
        (42, Refusal.at(Problem.INVALID_CONFIGURATION, _BASE.child("type"))),
        (" \t", Refusal.at(Problem.INVALID_CONFIGURATION, _BASE.child("type"))),
        (
            " Future-Transport ",
            Refusal(Problem.UNSUPPORTED_CONNECTION, transport="future-transport", source_path=_BASE.path),
        ),
    ],
)
def test_standard_transport_invalid_or_unsupported_declaration(declared, expected):
    assert resolve_standard_transport({"type": declared, "command": "python"}, _BASE) == expected


@pytest.mark.parametrize(
    ("entry", "expected"),
    [
        ({"command": None}, "stdio"),
        ({"url": None, "serverUrl": None}, "http"),
        ({"serverUrl": None}, "http"),
        ({"command": "", "serverUrl": None}, Refusal.at(Problem.INVALID_CONFIGURATION, _BASE)),
        ({}, Refusal.at(Problem.INVALID_CONFIGURATION, _BASE)),
    ],
)
def test_standard_transport_infers_from_target_key_presence(entry, expected):
    assert resolve_standard_transport(entry, _BASE, url_keys=("url", "serverUrl")) == expected


def test_draft_defaults_description_and_warnings():
    timeout = FieldOrigin("source.json", "timeout")
    enabled = FieldOrigin("source.json", "enabled")
    warnings = (
        ImportWarning(WarningKind.NOT_IMPORTED, (timeout,)),
        ImportWarning(WarningKind.VALUE_FROM_FILE),
        ImportWarning(WarningKind.NOT_IMPORTED, (enabled, timeout)),
    )
    source = replace(
        _HTTP, headers={"X-Key": (" Bearer ", Var("TOKEN"), " \t")}, description="Hi\r\nWorld", warnings=warnings
    )
    result = convert(source)
    config = result.config
    assert config is not None
    assert config.url == "https://example.com/mcp"
    assert validate_mcp_http_url(config.url) is None
    assert config.headers == {"X-Key": "Bearer {{TOKEN}}"}
    assert config.description == "Hi\nWorld"
    assert (config.enabled, config.tool_name_prefix, config.request_timeout) == (False, "", None)
    assert (config.allowed_tools, config.use_progressive_disclosure, config.always_load) == (None, False, [])
    assert result.warnings == (ImportWarning(WarningKind.NOT_IMPORTED, (timeout, enabled)), warnings[1])


@pytest.mark.parametrize(
    ("source", "field"),
    [
        (replace(_STDIO, name="n\x00"), "name"),
        (replace(_STDIO, command="\t"), "command"),
        (replace(_STDIO, command="py\x1b"), "command"),
        (replace(_STDIO, command="py\u2028thon"), "command"),
        (
            replace(_STDIO, args=("bad\r",), origins=FieldOrigins.single("source.json", "servers.demo", arg_count=1)),
            "servers.demo.args[0]",
        ),
        (
            replace(
                _STDIO,
                args=("good", "bad\u2029arg"),
                origins=FieldOrigins(
                    command=FieldOrigin("source.json", "mcp.demo.command[0]"),
                    args=(
                        FieldOrigin("source.json", "mcp.demo.command[1]"),
                        FieldOrigin("source.json", "mcp.demo.command[2]"),
                    ),
                ),
            ),
            "mcp.demo.command[2]",
        ),
        (
            replace(
                _STDIO, args=("bad\ud83d",), origins=FieldOrigins.single("source.json", "servers.demo", arg_count=1)
            ),
            "servers.demo.args[0]",
        ),
        (replace(_STDIO, cwd=literal(" dir")), "cwd"),
        (replace(_STDIO, cwd=literal("   ")), "cwd"),
        (replace(_STDIO, cwd=("{", Var("X"))), "cwd"),
        (replace(_STDIO, cwd=literal("di\u202er")), "cwd"),
        (replace(_STDIO, env={" KEY": literal("value")}), "env. KEY"),
        (replace(_STDIO, env={"BAD=KEY": literal("value")}), "env.BAD=KEY"),
        (replace(_STDIO, env={"KEY": literal(" value ")}), "env.KEY"),
        (replace(_STDIO, env={"KEY": literal("\n")}), "env.KEY"),
        (replace(_STDIO, env={"KEY": ("{", Var("KEY"))}), "env.KEY"),
        (replace(_HTTP, url="${MCP_URL}"), "url"),
        (replace(_HTTP, url=" ", url_template="\0"), "url"),
        (replace(_HTTP, url="${MCP_URL}\n", url_template="\0"), "url"),
        (
            replace(_HTTP, url="${MCP_URL} garbage", url_template=url_template("${MCP_URL} garbage", _URL_REFERENCES)),
            "url",
        ),
        (
            replace(_HTTP, url="ftp://${HOST}/mcp", url_template=url_template("ftp://${HOST}/mcp", _URL_REFERENCES)),
            "url",
        ),
        (replace(_HTTP, url="http:///mcp"), "url"),
        (replace(_HTTP, url="https://example.com:65536/mcp"), "url"),
        (replace(_HTTP, url="ftp://example.com/mcp"), "url"),
        (replace(_HTTP, url="https://example.com/mcp\n"), "url"),
        (replace(_HTTP, headers={"Bad Field": literal("value")}), "headers.Bad Field"),
        (replace(_HTTP, headers={"Good": literal("value\n")}), "headers.Good"),
        (replace(_HTTP, headers={"Good": literal("bad\tvalue")}), "headers.Good"),
        (replace(_HTTP, headers={"Good": literal("日本語")}), "headers.Good"),
        (
            replace(_HTTP, headers={"Authorization": literal("first"), "authorization": literal("second")}),
            "headers.authorization",
        ),
    ],
)
def test_unrepresentable_fields_are_refused(source, field):
    result = convert(source)
    assert result.config is None
    assert (result.problem, result.problem_field) == (Problem.VALUE_NOT_REPRESENTABLE, field)


def test_blank_env_and_header_values_are_omitted_with_warning():
    stdio = convert(
        replace(
            _STDIO,
            env={"KEEP": literal("ok"), "EMPTY": literal(""), "SPACES": literal("   ")},
            warnings=(ImportWarning(WarningKind.NOT_IMPORTED, (FieldOrigin("source.json", "timeout"),)),),
            origins=FieldOrigins.single("source.json", "mcpServers.demo", env_keys=("KEEP", "EMPTY", "SPACES")),
        )
    )
    assert stdio.config is not None
    assert stdio.config.env == {"KEEP": "ok"}
    assert stdio.warnings == (
        ImportWarning(
            WarningKind.NOT_IMPORTED,
            (
                FieldOrigin("source.json", "timeout"),
                FieldOrigin("source.json", "mcpServers.demo.env.EMPTY"),
                FieldOrigin("source.json", "mcpServers.demo.env.SPACES"),
            ),
        ),
    )

    http = convert(
        replace(
            _HTTP,
            headers={"X-Keep": literal(" v "), "X-Empty": literal(""), "X-Blank": literal(" \t ")},
            origins=FieldOrigins.single("source.json", "mcpServers.demo", header_keys=("X-Keep", "X-Empty", "X-Blank")),
        )
    )
    assert http.config is not None
    assert http.config.headers == {"X-Keep": "v"}
    assert http.warnings == (
        ImportWarning(
            WarningKind.NOT_IMPORTED,
            (
                FieldOrigin("source.json", "mcpServers.demo.headers.X-Empty"),
                FieldOrigin("source.json", "mcpServers.demo.headers.X-Blank"),
            ),
        ),
    )


def test_line_feeds_and_tabs_in_arguments_are_kept():
    # The command editor quotes them and reads them back unchanged.
    args = ("-c", "import x\nx.run()", "a\tb")
    config = convert(replace(_STDIO, args=args)).config
    assert config is not None
    assert config.args == list(args)


def test_description_with_a_lone_surrogate_is_escaped():
    config = convert(replace(_STDIO, description="tool \ud83d")).config
    assert config is not None
    assert config.description == "tool \\ud83d"
    config.description.encode("utf-8")


def test_explicit_refusal_takes_precedence_over_unsupported_transport():
    source = replace(_HTTP, transport="sse")
    result = convert(source)
    assert (result.problem, result.transport) == (Problem.UNSUPPORTED_CONNECTION, "sse")
    result = convert(replace(source, refusal=Refusal(Problem.INVALID_CONFIGURATION, "entry")))
    assert (result.problem, result.problem_field) == (Problem.INVALID_CONFIGURATION, "entry")


@pytest.mark.parametrize(
    ("parts", "expected"),
    [
        (literal("{{!touch /tmp/x}}"), "{{{{!touch /tmp/x}}}}"),
        (("{", "{", Var("API_KEY")), "{{{{{{API_KEY}}"),
        (("{", Var("API_KEY")), None),
        ((Var("API_KEY"), "}", "}"), None),
        ((Var("A"), "", Var("B")), "{{A}}{{B}}"),
    ],
)
def test_template_boundaries(parts, expected):
    assert render(parts) == expected


def test_field_origins_attribute_refusals_to_the_defining_file():
    other = FieldOrigin("base.json", "mcp.servers.demo.headers.Authorization")
    result = convert(
        replace(
            _HTTP,
            source_path="override.jsonc",
            headers={"Authorization": literal("bad\nvalue")},
            origins=FieldOrigins(
                url=FieldOrigin("override.jsonc", "mcp.demo.url"),
                headers={"Authorization": other},
            ),
        )
    )
    assert result.config is None
    assert (result.source_path, result.problem, result.problem_field) == (
        "base.json",
        Problem.VALUE_NOT_REPRESENTABLE,
        "mcp.servers.demo.headers.Authorization",
    )

    explicit = convert(
        replace(_HTTP, source_path="override.jsonc", refusal=Refusal.at(Problem.INVALID_CONFIGURATION, other))
    )
    assert (explicit.source_path, explicit.problem, explicit.problem_field) == (
        "base.json",
        Problem.INVALID_CONFIGURATION,
        "mcp.servers.demo.headers.Authorization",
    )


def test_stdio_cwd_and_env_are_projected_as_literal_templates():
    source = replace(_STDIO, cwd=literal("~/{{FOLDER}}"), env={"VALUE": literal("{{!example}}")})
    result = convert(source)
    assert result.config is not None
    assert result.config.name == "demo"
    assert result.config.cwd == "~/{{{{FOLDER}}}}"
    assert result.config.env == {"VALUE": "{{{{!example}}}}"}
    assert (
        resolve_env_templates(result.config.env["VALUE"], location="env.VALUE", allow_commands=False) == "{{!example}}"
    )

    empty_cwd = convert(replace(_STDIO, cwd=literal("")))
    assert empty_cwd.config is not None
    assert empty_cwd.config.cwd == ""
    assert empty_cwd.warnings == ()


@pytest.mark.parametrize(
    ("url", "expected"),
    [
        ("${MCP_URL}", "${MCP_URL}"),
        ("HTTPS://${HOST}/mcp", "https://${HOST}/mcp"),
        ("${BASE}/mcp?callback=https://example.org", "${BASE}/mcp?callback=https://example.org"),
        ("https://example.com:${PORT}/mcp", "https://example.com:${PORT}/mcp"),
    ],
)
def test_preserved_urls_keep_reference_case_and_literal_headers(url, expected):
    candidate = convert(
        replace(_HTTP, url=url, url_template=url_template(url, _URL_REFERENCES), headers={"X": literal("{{!example}}")})
    )
    config = candidate.config
    assert config is not None and not config.enabled
    assert config.url == expected
    assert config.headers == {"X": "{{{{!example}}}}"}
    assert resolve_env_templates(config.headers["X"], location="headers.X", allow_commands=False) == "{{!example}}"
