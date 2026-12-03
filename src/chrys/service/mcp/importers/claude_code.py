# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Read Claude Code's user-scoped MCP servers."""

from __future__ import annotations

import re
import stat
from dataclasses import replace
from typing import TYPE_CHECKING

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
    split_variables,
    url_template,
)

if TYPE_CHECKING:
    from pathlib import Path

_ANY_VARIABLE = re.compile(r"\$\{[^}]+\}")
_VARIABLE = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}")
# The file also holds Claude Code's per-project history, so it outgrows the usual cap.
_MAX_BYTES = 64 * 1024 * 1024


def _is_nonempty_regular_file(path: Path) -> bool:
    try:
        info = path.stat()
    except OSError:
        return False
    return stat.S_ISREG(info.st_mode) and info.st_size > 0


def _path(ctx: contracts.ImportContext) -> Path | None:
    folder = (ctx.environ.get("CLAUDE_CONFIG_DIR") or "").strip()
    if folder:
        directory = resolve_config_dir(folder, ctx)
        if directory is None:
            return None
        preferred = directory / ".config.json"
        fallback = directory / ".claude.json"
    else:
        preferred = ctx.home / ".claude" / ".config.json"
        fallback = ctx.home / ".claude.json"
    return preferred if _is_nonempty_regular_file(preferred) else fallback


class ClaudeCodeSource:
    source_id = "claude_code"
    display_name = "Claude Code"

    def detect(self, ctx: contracts.ImportContext) -> bool:
        path = _path(ctx)
        return path is not None and path.is_file()

    def discover(self, ctx: contracts.ImportContext) -> contracts.McpImportResult:
        path = _path(ctx)
        if path is None:
            return contracts.McpImportResult()
        try:
            document = read_json_object(path, max_bytes=_MAX_BYTES)
        except SourceReadError as exc:
            return contracts.McpImportResult(source_errors=(exc.at(path),))
        if document is None or "mcpServers" not in document:
            return contracts.McpImportResult()
        servers = document["mcpServers"]
        if not isinstance(servers, dict):
            return contracts.McpImportResult(
                source_errors=(contracts.McpSourceError(str(path), contracts.SourceErrorKind.INVALID, "mcpServers"),)
            )
        return contracts.McpImportResult(tuple(_candidate(name, entry, str(path)) for name, entry in servers.items()))


def _candidate(name: str, entry: object, path: str) -> contracts.McpImportCandidate:
    field = f"mcpServers.{name}"
    base = contracts.FieldOrigin(path, field)

    def refuse(setting: str = "") -> contracts.McpImportCandidate:
        target = base.child(setting) if setting else base
        return contracts.McpImportCandidate(name, path, None, contracts.Problem.INVALID_CONFIGURATION, target.field)

    if not name.strip() or not isinstance(entry, dict):
        return refuse()
    transport = resolve_standard_transport(entry, base)
    if isinstance(transport, contracts.Refusal):
        return convert(contracts.SourceServer(name, path, "", refusal=transport))

    warnings: list[contracts.ImportWarning] = []

    def templates(values: dict[str, str], setting: str) -> dict[str, contracts.Value]:
        setting_origin = base.child(setting)
        projected: dict[str, contracts.Value] = {}
        for key, text in values.items():
            origin = setting_origin.child(key)
            unsupported: list[contracts.ImportWarning] = []
            references = [match[0] for match in _ANY_VARIABLE.finditer(text)]
            has_default = False
            has_invalid = False
            for reference in references:
                if _VARIABLE.fullmatch(reference) is None:
                    has_invalid = True
                elif ":-" in reference:
                    has_default = True
            if has_default:
                single = _VARIABLE.fullmatch(text)
                variable = single[1] if single is not None else ""
                unsupported.append(
                    contracts.ImportWarning(contracts.WarningKind.VARIABLE_DEFAULT_NOT_SUPPORTED, (origin,), variable)
                )
            if has_invalid:
                unsupported.append(contracts.ImportWarning(contracts.WarningKind.VARIABLE_NOT_SUPPORTED, (origin,)))
            projected[key] = reference_value(text, split_variables(text, _VARIABLE), origin, warnings, *unsupported)
        return projected

    if transport == "stdio":
        command, args = entry.get("command"), entry.get("args", [])
        env, cwd = entry.get("env", {}), entry.get("cwd", "")
        if not isinstance(command, str) or not command.strip():
            return refuse("command")
        if not is_str_list(args):
            return refuse("args")
        if not is_str_mapping(env):
            return refuse("env")
        if not isinstance(cwd, str):
            return refuse("cwd")
        server = contracts.SourceServer(
            name,
            path,
            "stdio",
            command,
            tuple(args),
            templates(env, "env"),
            cwd=literal(cwd) if "cwd" in entry else None,
        )
        known = ("type", "command", "args", "env", "cwd")
        fixed = [(command, base.child("command")), *((arg, base.child("args").item(i)) for i, arg in enumerate(args))]
        unsupported = tuple(origin for text, origin in fixed if _ANY_VARIABLE.search(text))
        if unsupported:
            warnings.append(contracts.ImportWarning(contracts.WarningKind.VARIABLE_NOT_SUPPORTED, unsupported))
    else:
        url, headers = entry.get("url"), entry.get("headers", {})
        if not isinstance(url, str) or not url.strip():
            return refuse("url")
        if not is_str_mapping(headers):
            return refuse("headers")
        template = url_template(url, _ANY_VARIABLE)
        if template is not None:
            warnings.append(
                contracts.ImportWarning(contracts.WarningKind.URL_VARIABLE_NOT_SUPPORTED, (base.child("url"),))
            )
        server = contracts.SourceServer(
            name,
            path,
            "http",
            url=url,
            headers=templates(headers, "headers"),
            url_template=template,
        )
        known = ("type", "url", "headers")
    server = replace(
        server,
        warnings=(*missing_fields(entry, known, base), *warnings),
        origins=contracts.FieldOrigins.single(
            path,
            field,
            arg_count=len(server.args),
            env_keys=server.env,
            header_keys=server.headers,
        ),
    )
    return convert(server)
