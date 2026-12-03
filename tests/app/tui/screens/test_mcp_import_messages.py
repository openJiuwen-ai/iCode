# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Import messages describe field problems separately from source file errors."""

from __future__ import annotations

import pytest

from chrys.app.tui.screens.agents.import_mcp_view import imported_config, problem_text, source_error_text
from chrys.foundation.i18n.formatting import format_message
from chrys.service.mcp.importers import (
    FieldOrigin,
    ImportWarning,
    McpImportCandidate,
    McpSourceError,
    Problem,
    SourceErrorKind,
    WarningKind,
)
from chrys.service.profiles.agents.schema import MCPServerConfig


@pytest.mark.parametrize(
    ("error", "text"),
    [
        (McpSourceError("/config", SourceErrorKind.UNREADABLE), "Couldn't read /config"),
        (McpSourceError("/config", SourceErrorKind.TOO_LARGE), "/config is too large to read for import"),
        (McpSourceError("/config", SourceErrorKind.UNPARSABLE), "Couldn't parse /config"),
        (McpSourceError("/config", SourceErrorKind.UNPARSABLE, line=2, column=3), "line 2, column 3"),
        (McpSourceError("/config", SourceErrorKind.INVALID), "isn't a valid Claude Code configuration"),
        (McpSourceError("/config", SourceErrorKind.INVALID, "mcpServers"), "invalid setting: mcpServers"),
    ],
)
def test_source_error_message(error, text):
    assert text in format_message(source_error_text(error, "Claude Code"))


def test_lone_surrogates_in_import_messages_are_escaped():
    problem = problem_text(
        McpImportCandidate("test", "/config", None, Problem.UNSUPPORTED_CONNECTION, transport="s\udc80e"),
        "Pi",
    )
    source_error = source_error_text(
        McpSourceError("/config", SourceErrorKind.INVALID, "mcpServers.\udc80"),
        "Claude Code",
    )
    problem_rendered = format_message(problem)
    error_rendered = format_message(source_error)
    assert "connects over s\\udc80e." in problem_rendered
    assert "invalid setting: mcpServers.\\udc80" in error_rendered
    problem_rendered.encode("utf-8")
    error_rendered.encode("utf-8")


def test_imported_description_lists_skipped_auth_field_without_its_value():
    path = "/source/opencode.jsonc"
    candidate = McpImportCandidate(
        "warned",
        path,
        MCPServerConfig(
            "warned",
            "http",
            url="https://example.test/mcp",
            headers={"X-Token": "{file:token} {{{{!example}}}}"},
            enabled=False,
        ),
        warnings=(
            ImportWarning(WarningKind.NOT_IMPORTED, (FieldOrigin(path, "mcp.warned.oauth"),)),
            ImportWarning(WarningKind.VALUE_FROM_FILE, (FieldOrigin(path, "mcp.warned.headers.X-Token"),)),
        ),
    )

    config = imported_config(candidate, "OpenCode", format_message)
    assert config is not None and not config.enabled
    assert config.description.startswith(f"Imported from OpenCode ({path}).")
    assert "Original configuration field: mcp.warned.oauth" in config.description
    assert "Not imported." in config.description
    assert "Original configuration field: mcp.warned.headers.X-Token" in config.description
    assert "fixed value, or {{ENV_VAR}} where supported" in config.description
