# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Read Pi's user-scoped MCP servers.

Entries intentionally use the shared unambiguous transport rules rather than
guessing between ``command`` and ``url`` when ``type`` is omitted.
"""

from __future__ import annotations

import re
from typing import TYPE_CHECKING

from chrys.foundation.platform import get_platform

from . import contracts
from ._io import SourceReadError, read_json_object, resolve_config_dir
from ._projection import (
    convert,
    is_str_list,
    is_str_mapping,
    literal,
    missing_fields,
    reference_value,
    resolve_standard_transport,
)
from .contracts import Problem, Refusal, SourceServer

if TYPE_CHECKING:
    from pathlib import Path

_NAME = re.compile(r"[A-Za-z0-9_-]+")
_VAR_NAME = r"[A-Za-z_][A-Za-z0-9_]*"
_TEMPLATE = re.compile(rf"\$([$!])|\$\{{({_VAR_NAME})\}}|\$\{{[^}}]*\}}|\$({_VAR_NAME})")


def _path(ctx: contracts.ImportContext) -> Path | None:
    folder = (ctx.environ.get("PI_CODING_AGENT_DIR") or "").strip()
    directory = resolve_config_dir(folder, ctx) if folder else ctx.home / ".pi" / "agent"
    return None if directory is None else directory / "mcp.json"


class PiSource:
    source_id = "pi"
    display_name = "Pi"

    def detect(self, ctx: contracts.ImportContext) -> bool:
        path = _path(ctx)
        return path is not None and path.is_file()

    def discover(self, ctx: contracts.ImportContext) -> contracts.McpImportResult:
        path = _path(ctx)
        if path is None:
            return contracts.McpImportResult()
        try:
            document = read_json_object(path)
        except SourceReadError as exc:
            return contracts.McpImportResult(source_errors=(exc.at(path),))
        servers = (document or {}).get("mcpServers", {})
        if not isinstance(servers, dict):
            error = contracts.McpSourceError(str(path), contracts.SourceErrorKind.INVALID, field="mcpServers")
            return contracts.McpImportResult(source_errors=(error,))
        return contracts.McpImportResult(
            tuple(convert(_server(name, entry, str(path), str(ctx.home))) for name, entry in servers.items())
        )


def _template(text: str) -> tuple[contracts.Value, bool]:
    parts: list[str | contracts.Var] = []
    start = 0
    unsupported = False
    for match in _TEMPLATE.finditer(text):
        if match[1]:
            token: str | contracts.Var = match[1]
        elif name := match[2] or match[3]:
            token = contracts.Var(name)
        else:
            token = match[0]
            unsupported = True
        parts.extend((text[start : match.start()], token))
        start = match.end()
    return (*parts, text[start:]), unsupported


def _expand_home(text: str, home: str) -> str:
    if text == "~":
        return home
    separators: tuple[str, ...] = ("/", "\\") if get_platform().is_windows else ("/",)
    if not text.startswith(tuple(f"~{sep}" for sep in separators)):
        return text
    return home + text[2:] if home.endswith(separators) else home + text[1:]


def _server(name: str, entry: object, path: str, home: str) -> SourceServer:
    field = f"mcpServers.{name}"
    base = contracts.FieldOrigin(path, field)

    def refuse(setting: str = "") -> SourceServer:
        origin = base.child(setting) if setting else base
        return SourceServer(name, path, "", refusal=Refusal.at(Problem.INVALID_CONFIGURATION, origin))

    if not isinstance(entry, dict) or not _NAME.fullmatch(name):
        return refuse()
    transport = resolve_standard_transport(entry, base)
    if isinstance(transport, Refusal):
        return SourceServer(name, path, "", refusal=transport)
    stdio = transport == "stdio"
    target_key, mapping_key = ("command", "env") if stdio else ("url", "headers")
    target, values = entry.get(target_key), entry.get(mapping_key, {})
    if not isinstance(target, str) or not target.strip():
        return refuse(target_key)
    if not is_str_mapping(values):
        return refuse(mapping_key)
    args, cwd = (entry.get("args", []), entry.get("cwd", "")) if stdio else ([], "")
    if not is_str_list(args):
        return refuse("args")
    if not isinstance(cwd, str):
        return refuse("cwd")
    templates: dict[str, contracts.Value] = {}
    reference_warnings: list[contracts.ImportWarning] = []
    for key, value in values.items():
        origin = base.child(mapping_key).child(key)
        if value.startswith("!"):
            templates[key] = literal(value)
            reference_warnings.append(contracts.ImportWarning(contracts.WarningKind.VALUE_FROM_COMMAND, (origin,)))
        else:
            parts, has_unsupported = _template(value)
            unsupported = (
                (contracts.ImportWarning(contracts.WarningKind.VARIABLE_NOT_SUPPORTED, (origin,)),)
                if has_unsupported
                else ()
            )
            templates[key] = reference_value(value, parts, origin, reference_warnings, *unsupported)

    description = entry.get("description")
    transport_fields = ("args", "cwd") if stdio else ()
    known = ("type", target_key, mapping_key, *transport_fields)
    if isinstance(description, str):
        known += ("description",)
    return SourceServer(
        name,
        path,
        transport,
        command=_expand_home(target, home) if stdio else "",
        args=tuple(_expand_home(arg, home) for arg in args),
        env=templates if stdio else {},
        cwd=literal(_expand_home(cwd, home)) if stdio and "cwd" in entry else None,
        url=target if not stdio else "",
        headers=templates if not stdio else {},
        description=description if isinstance(description, str) else "",
        warnings=(*missing_fields(entry, known, base), *reference_warnings),
        origins=contracts.FieldOrigins.single(
            path,
            field,
            arg_count=len(args),
            env_keys=templates if stdio else (),
            header_keys=templates if not stdio else (),
        ),
    )
