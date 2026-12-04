# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Project source connections into disabled iCode drafts.

An explicit standard transport selects the target; otherwise exactly one target
family must be present, rejecting ambiguous command+url entries uniformly across
sources rather than guessing intent. Unknown non-empty declarations name an
unsupported connection, allowing sources to add transports without changing the
importer.

Preserve harmless unsupported references as literals. Rendering escapes double
braces in env, headers and cwd, and projection enforces character and protocol
constraints even for preserved values. An explicit empty cwd projects to an
omitted working directory, while whitespace-only or padded paths remain
unrepresentable. Empty or whitespace-only env and header values are omitted with
a ``NOT_IMPORTED`` warning instead of refusing the server, while padded non-empty
env values remain unrepresentable so the card editor cannot strip them silently.
"""

from __future__ import annotations

import re
from typing import TYPE_CHECKING, Literal, TypeIs

from chrys.foundation.i18n.formatting import sanitize_terminal_block
from chrys.foundation.platform.files import surrogate_safe_text
from chrys.foundation.util.header_charset import header_name_charset_error, header_value_charset_error
from chrys.service.mcp.validation import normalize_mcp_http_url, validate_mcp_http_url
from chrys.service.profiles.agents.schema import MCPServerConfig

from .contracts import FieldOrigin, ImportWarning, McpImportCandidate, Problem, Refusal, Var, WarningKind

if TYPE_CHECKING:
    from collections.abc import Collection, Iterable, Mapping

    from .contracts import SourceServer, Value

_VAR_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_CONTROLS = re.compile(r"[\x00-\x1f\x7f-\x9f\ud800-\udfff]")
# The command editor quotes an argument's line feeds and tabs and reads them back unchanged.
_ARG_CONTROLS = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f\ud800-\udfff]")
# The command editor also splits on Unicode line and paragraph separators.
_COMMAND_BREAKS = re.compile(r"[\u2028\u2029]")
_CWD_EXTRA = re.compile(r"[\u2028\u2029\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069]")
# Control characters are rejected in the original URL, leaving this marker unambiguous.
_URL_REFERENCE = "\0"


def resolve_standard_transport(
    entry: Mapping[str, object], base: FieldOrigin, *, url_keys: tuple[str, ...] = ("url",)
) -> Literal["stdio", "http"] | Refusal:
    if "type" in entry:
        raw_type = entry["type"]
        if not isinstance(raw_type, str) or not (declared := raw_type.strip().lower()):
            return Refusal.at(Problem.INVALID_CONFIGURATION, base.child("type"))
        if declared == "stdio":
            return "stdio"
        if declared in ("http", "streamable-http", "streamable_http", "streamablehttp"):
            return "http"
        return Refusal(Problem.UNSUPPORTED_CONNECTION, transport=declared, source_path=base.path)

    has_command = "command" in entry
    has_url = any(key in entry for key in url_keys)
    if has_command == has_url:
        return Refusal.at(Problem.INVALID_CONFIGURATION, base)
    return "stdio" if has_command else "http"


def _origin(origin: FieldOrigin | None, default_path: str, default_field: str) -> FieldOrigin:
    return origin if origin is not None else FieldOrigin(default_path, default_field)


def convert(server: SourceServer) -> McpImportCandidate:
    warnings = merge_warnings(server.warnings)
    origins = server.origins

    def refused(refusal: Refusal) -> McpImportCandidate:
        return McpImportCandidate(
            server.name,
            refusal.source_path or server.source_path,
            None,
            refusal.problem,
            refusal.field,
            warnings,
            refusal.transport,
        )

    def invalid(origin: FieldOrigin) -> McpImportCandidate:
        return refused(Refusal.at(Problem.VALUE_NOT_REPRESENTABLE, origin))

    if server.refusal is not None:
        return refused(server.refusal)
    if server.transport not in ("stdio", "http"):
        return refused(Refusal(Problem.UNSUPPORTED_CONNECTION, transport=server.transport))
    if not server.name.strip() or _CONTROLS.search(server.name):
        return invalid(_origin(origins.name, server.source_path, "name"))

    config = MCPServerConfig(
        name=server.name.strip(),
        transport=server.transport,
        enabled=False,
        description=sanitize_terminal_block(surrogate_safe_text(server.description)),
    )
    skipped: list[FieldOrigin] = []
    if server.transport == "stdio":
        if not server.command.strip() or _CONTROLS.search(server.command) or _COMMAND_BREAKS.search(server.command):
            return invalid(_origin(origins.command, server.source_path, "command"))
        for index, arg in enumerate(server.args):
            if _ARG_CONTROLS.search(arg) or _COMMAND_BREAKS.search(arg):
                arg_origin = (
                    origins.args[index]
                    if index < len(origins.args)
                    else FieldOrigin(server.source_path, f"args[{index}]")
                )
                return invalid(arg_origin)
        config.command, config.args = server.command, list(server.args)
        if server.cwd is not None:
            cwd = render(server.cwd)
            if cwd is None or (cwd and (cwd != cwd.strip() or _CONTROLS.search(cwd) or _CWD_EXTRA.search(cwd))):
                return invalid(_origin(origins.cwd, server.source_path, "cwd"))
            config.cwd = cwd
        # The TUI card editor rejects empty env values on save, so skip blank
        # placeholders with a NOT_IMPORTED warning instead of refusing the server.
        for key, value in server.env.items():
            origin = _origin(origins.env.get(key), server.source_path, f"env.{key}")
            text = render(value)
            if (
                not key
                or text is None
                or key != key.strip()
                or _CONTROLS.search(key)
                or "=" in key
                or _CONTROLS.search(text)
            ):
                return invalid(origin)
            if not text.strip():
                skipped.append(origin)
                continue
            if text != text.strip():
                return invalid(origin)
            config.env[key] = text
    else:
        config.url = normalize_mcp_http_url(server.url)
        if not config.url or _CONTROLS.search(server.url):
            return invalid(_origin(origins.url, server.source_path, "url"))
        valid_url = (
            validate_mcp_http_url(config.url) is None
            if server.url_template is None
            else _valid_url_template(server.url_template)
        )
        if not valid_url:
            return invalid(_origin(origins.url, server.source_path, "url"))
        seen_headers: set[str] = set()
        for key, value in server.headers.items():
            origin = _origin(origins.headers.get(key), server.source_path, f"headers.{key}")
            rendered = render(value)
            if rendered is None or key.lower() in seen_headers or header_name_charset_error(key):
                return invalid(origin)
            text = rendered.strip(" \t")
            if not text:
                seen_headers.add(key.lower())
                skipped.append(origin)
                continue
            if header_value_charset_error(key, text):
                return invalid(origin)
            seen_headers.add(key.lower())
            config.headers[key] = text
    if skipped:
        warnings = merge_warnings((*warnings, ImportWarning(WarningKind.NOT_IMPORTED, tuple(skipped))))
    if config.cwd:
        warnings += (ImportWarning(WarningKind.CWD_IMPORTED),)
    return McpImportCandidate(config.name, server.source_path, config, warnings=warnings)


def url_template(text: str, pattern: re.Pattern[str]) -> str | None:
    """Mark source references so delimiters in their expressions stay opaque."""
    template, count = pattern.subn(_URL_REFERENCE, text.strip())
    return template if count else None


def _valid_url_template(template: str) -> bool:
    if any(ch.isspace() for ch in template):
        return False
    return template.startswith(_URL_REFERENCE) or template.lower().startswith(("http://", "https://"))


def render(value: Value) -> str | None:
    """Escape literal braces and reject collisions at a variable boundary."""
    parts: list[str | Var] = []
    for part in value:
        if isinstance(part, str) and parts and isinstance(parts[-1], str):
            parts[-1] += part
        else:
            parts.append(part)
    for index, part in enumerate(parts):
        if isinstance(part, Var):
            before = parts[index - 1] if index else ""
            after = parts[index + 1] if index + 1 < len(parts) else ""
            if (
                not _VAR_NAME.fullmatch(part.name)
                or (isinstance(before, str) and (len(before) - len(before.rstrip("{"))) % 2)
                or (isinstance(after, str) and after.startswith("}}"))
            ):
                return None
    return "".join(
        "{{" + part.name + "}}" if isinstance(part, Var) else part.replace("{{", "{{{{").replace("}}", "}}}}")
        for part in parts
    )


def literal(text: str) -> Value:
    return (text,)


def reference_value(
    text: str,
    parts: Value,
    origin: FieldOrigin,
    warnings: list[ImportWarning],
    *unsupported: ImportWarning,
) -> Value:
    """Keep the whole source value when any part cannot be converted."""
    if unsupported:
        warnings.extend(unsupported)
    elif render(parts) is not None:
        # Leave variables for connection time, when unset or empty values are reported.
        return parts
    else:
        warnings.append(ImportWarning(WarningKind.VARIABLE_NOT_SUPPORTED, (origin,)))
    return literal(text)


def split_variables(text: str, pattern: re.Pattern[str]) -> Value:
    """Split source syntax at matches whose first group names the variable."""
    parts: list[str | Var] = []
    start = 0
    for match in pattern.finditer(text):
        parts.extend((text[start : match.start()], Var(match[1])))
        start = match.end()
    return (*parts, text[start:])


def merge_warnings(warnings: Iterable[ImportWarning]) -> tuple[ImportWarning, ...]:
    items: dict[tuple[WarningKind, str], dict[FieldOrigin, None]] = {}
    for warning in warnings:
        items.setdefault((warning.kind, warning.variable), {}).update(dict.fromkeys(warning.items))
    return tuple(ImportWarning(kind, tuple(fields), variable) for (kind, variable), fields in items.items())


def missing_fields(entry: Mapping[str, object], known: Collection[str], base: FieldOrigin) -> tuple[ImportWarning, ...]:
    unknown = tuple(base.child(key) for key in entry if key not in known and key not in ("enabled", "disabled"))
    return (ImportWarning(WarningKind.NOT_IMPORTED, unknown),) if unknown else ()


def is_str_list(value: object) -> TypeIs[list[str]]:
    return isinstance(value, list) and all(isinstance(item, str) for item in value)


def is_str_mapping(value: object) -> TypeIs[dict[str, str]]:
    return isinstance(value, dict) and all(
        isinstance(key, str) and isinstance(item, str) for key, item in value.items()
    )
