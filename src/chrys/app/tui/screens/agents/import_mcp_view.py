# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Localized notes for MCP imports and their saved descriptions."""

from __future__ import annotations

from dataclasses import replace
from typing import TYPE_CHECKING

from chrys.foundation.branding import APP_DISPLAY_NAME
from chrys.foundation.i18n import msg
from chrys.foundation.i18n.formatting import sanitize_legacy_scalar
from chrys.foundation.platform.files import surrogate_safe_text
from chrys.service.mcp.importers import Problem, SourceErrorKind, WarningKind

if TYPE_CHECKING:
    from collections.abc import Callable

    from chrys.foundation.i18n import MessageRef
    from chrys.service.mcp.importers import ImportWarning, McpImportCandidate, McpSourceError
    from chrys.service.profiles.agents.schema import MCPServerConfig

_NOT_IMPORTED = msg(
    "tui.mcp.import.warning.not_imported",
    fallback="Not imported. After import, test the connection and adjust settings if needed.",
)
_VARIABLE_DEFAULT_NOT_SUPPORTED = msg(
    "tui.mcp.import.warning.variable_default_not_supported",
    fallback="{field} uses default value syntax that {app} doesn't support. Replace it with {template} or a fixed value before testing.",
)
_VARIABLE_DEFAULTS_NOT_SUPPORTED = msg(
    "tui.mcp.import.warning.variable_defaults_not_supported",
    fallback="{field} uses default value syntax that {app} doesn't support. Update the references to use supported {{{{ENV_VAR}}}} syntax or fixed values before testing.",
)
_VARIABLE_NOT_SUPPORTED = msg(
    "tui.mcp.import.warning.variable_not_supported",
    fallback="Original environment variable syntax was kept as written because {app} cannot expand it here. Replace it with a fixed value, or a supported {{{{ENV_VAR}}}} name where allowed, before testing and enabling.",
)
_URL_VARIABLE_NOT_SUPPORTED = msg(
    "tui.mcp.import.warning.url_variable_not_supported",
    fallback="{app} doesn't support environment variables in MCP server URLs. The original URL is shown for reference. Enter an actual HTTP or HTTPS URL before saving or testing.",
)
_VALUE_FROM_FILE = msg(
    "tui.mcp.import.warning.value_from_file",
    fallback="Original file reference syntax was kept as written because {app} does not read values from files. Replace it with a fixed value, or {{{{ENV_VAR}}}} where supported, before testing and enabling.",
)
_VALUE_FROM_COMMAND = msg(
    "tui.mcp.import.warning.value_from_command",
    fallback="Original command syntax was kept as written and will not be run automatically by {app}. Replace it with {{{{!command}}}}, an environment variable, or a fixed value before testing and enabling.",
)
_INVALID_CONFIGURATION = msg(
    "tui.mcp.import.problem.invalid_configuration",
    fallback="This configuration isn't valid for {agent}, so {agent} cannot load it either. Fix it in the original configuration file, then reopen import.",
)
_UNSUPPORTED_CONNECTION = msg(
    "tui.mcp.import.problem.unsupported_connection",
    fallback="This server connects over {transport}. {app} supports only STDIO and Streamable HTTP.",
)
_VALUE_NOT_REPRESENTABLE = msg(
    "tui.mcp.import.problem.value_not_representable",
    fallback="This field cannot be imported as written. Add the server manually.",
)
_ORIGINAL_SETTING = msg("tui.mcp.import.original_setting", fallback="Original configuration field: {field}")
_ORIGINAL_SETTINGS = msg("tui.mcp.import.original_settings", fallback="Original configuration fields:")
_UNREADABLE = msg(
    "tui.mcp.import.error.unreadable", fallback="Couldn't read {path}. Check access permissions, then reopen import."
)
_TOO_LARGE = msg(
    "tui.mcp.import.error.too_large",
    fallback="{path} is too large to read for import. Add its servers manually.",
)
_UNPARSABLE = msg(
    "tui.mcp.import.error.unparsable", fallback="Couldn't parse {path}. Correct the syntax, then reopen import."
)
_UNPARSABLE_AT = msg(
    "tui.mcp.import.error.unparsable_at",
    fallback="Couldn't parse {path}: syntax error at line {line}, column {column}. Correct it, then reopen import.",
)
_INVALID = msg("tui.mcp.import.error.invalid", fallback="{path} isn't a valid {agent} configuration.")
_INVALID_FIELD = msg("tui.mcp.import.error.invalid_field", fallback="{path} has an invalid setting: {field}.")
_ORIGIN = msg("tui.mcp.import.origin", fallback="Imported from {agent} ({path}).")
_CWD_IMPORTED = msg(
    "tui.mcp.import.cwd_imported",
    fallback="Working directory imported. Relative paths start at the current session directory. Check the path, then click Test to see whether the server starts.",
)


def warning_text(warning: ImportWarning, field: str = "") -> MessageRef:
    match warning.kind:
        case WarningKind.NOT_IMPORTED:
            return _NOT_IMPORTED.bind()
        case WarningKind.CWD_IMPORTED:
            return _CWD_IMPORTED.bind()
        case WarningKind.VARIABLE_DEFAULT_NOT_SUPPORTED:
            if warning.variable:
                return _VARIABLE_DEFAULT_NOT_SUPPORTED.bind(
                    app=APP_DISPLAY_NAME, field=field, template="{{" + warning.variable + "}}"
                )
            return _VARIABLE_DEFAULTS_NOT_SUPPORTED.bind(app=APP_DISPLAY_NAME, field=field)
        case WarningKind.VARIABLE_NOT_SUPPORTED:
            return _VARIABLE_NOT_SUPPORTED.bind(app=APP_DISPLAY_NAME)
        case WarningKind.URL_VARIABLE_NOT_SUPPORTED:
            return _URL_VARIABLE_NOT_SUPPORTED.bind(app=APP_DISPLAY_NAME)
        case WarningKind.VALUE_FROM_FILE:
            return _VALUE_FROM_FILE.bind(app=APP_DISPLAY_NAME)
        case WarningKind.VALUE_FROM_COMMAND:
            return _VALUE_FROM_COMMAND.bind(app=APP_DISPLAY_NAME)


def problem_text(candidate: McpImportCandidate, agent: str) -> MessageRef:
    match candidate.problem:
        case Problem.INVALID_CONFIGURATION:
            return _INVALID_CONFIGURATION.bind(agent=agent)
        case Problem.UNSUPPORTED_CONNECTION:
            return _UNSUPPORTED_CONNECTION.bind(
                transport=sanitize_legacy_scalar(surrogate_safe_text(candidate.transport)), app=APP_DISPLAY_NAME
            )
        case Problem.VALUE_NOT_REPRESENTABLE | None:
            return _VALUE_NOT_REPRESENTABLE.bind()


def original_setting(field: str) -> MessageRef:
    return _ORIGINAL_SETTING.bind(field=sanitize_legacy_scalar(surrogate_safe_text(field)))


def names_field(candidate: McpImportCandidate) -> bool:
    return bool(candidate.problem_field) and candidate.problem is not Problem.UNSUPPORTED_CONNECTION


def source_error_text(error: McpSourceError, agent: str) -> MessageRef:
    path = sanitize_legacy_scalar(surrogate_safe_text(error.path))
    match error.kind:
        case SourceErrorKind.UNREADABLE:
            return _UNREADABLE.bind(path=path)
        case SourceErrorKind.TOO_LARGE:
            return _TOO_LARGE.bind(path=path)
        case SourceErrorKind.UNPARSABLE if error.line is not None:
            return _UNPARSABLE_AT.bind(path=path, line=error.line, column=error.column or 1)
        case SourceErrorKind.UNPARSABLE:
            return _UNPARSABLE.bind(path=path)
        case SourceErrorKind.INVALID if error.field:
            return _INVALID_FIELD.bind(path=path, field=sanitize_legacy_scalar(surrogate_safe_text(error.field)))
        case SourceErrorKind.INVALID:
            return _INVALID.bind(path=path, agent=agent)


def imported_config(
    candidate: McpImportCandidate, agent: str, render: Callable[[MessageRef], str]
) -> MCPServerConfig | None:
    config = candidate.config
    if config is None:
        return None
    path = sanitize_legacy_scalar(surrogate_safe_text(candidate.source_path))
    lines = [config.description] if config.description else []
    lines.append(render(_ORIGIN.bind(agent=agent, path=path)))
    for warning in candidate.warnings:
        if warning.kind is WarningKind.VARIABLE_DEFAULT_NOT_SUPPORTED:
            if warning.items:
                lines.append("")
                for item in warning.items:
                    field = sanitize_legacy_scalar(surrogate_safe_text(item.field))
                    lines.append(f"⚠ {render(warning_text(warning, field))}")
            continue
        lines.append("")
        if len(warning.items) == 1:
            lines.append(f"⚠ {render(original_setting(warning.items[0].field))}")
        elif warning.items:
            lines.append(f"⚠ {render(_ORIGINAL_SETTINGS.bind())}")
            lines.extend(f"  {sanitize_legacy_scalar(surrogate_safe_text(item.field))}" for item in warning.items)
        lines.append(("" if warning.items else "⚠ ") + render(warning_text(warning)))
    return replace(config, description="\n".join(lines))
