# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Read ZCode's user-scoped MCP servers.

ZCode's native server entries use the shared standard transport rules.
Legacy or third-party fields are reported as unimported, and declarations such
as ``remote`` and ``sse`` identify unsupported connections.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from . import contracts
from ._io import SourceReadError, read_json_object
from ._projection import convert, is_str_list, is_str_mapping, literal, missing_fields, resolve_standard_transport
from .contracts import Problem, Refusal, SourceServer

if TYPE_CHECKING:
    from pathlib import Path

_USER_CONFIG = (".zcode", "cli", "config.json")
_STDIO_KNOWN = ("type", "command", "args", "env", "cwd")
_HTTP_KNOWN = ("type", "url", "headers")


def _path(ctx: contracts.ImportContext) -> Path:
    return ctx.home.joinpath(*_USER_CONFIG)


class ZCodeSource:
    source_id = "zcode"
    display_name = "ZCode"

    def detect(self, ctx: contracts.ImportContext) -> bool:
        return _path(ctx).is_file()

    def discover(self, ctx: contracts.ImportContext) -> contracts.McpImportResult:
        path = _path(ctx)
        try:
            document = read_json_object(path)
        except SourceReadError as exc:
            return contracts.McpImportResult(source_errors=(exc.at(path),))
        mcp = (document or {}).get("mcp", {})
        if not isinstance(mcp, dict):
            error = contracts.McpSourceError(str(path), contracts.SourceErrorKind.INVALID, field="mcp")
            return contracts.McpImportResult(source_errors=(error,))
        servers = mcp.get("servers", {})
        if not isinstance(servers, dict):
            error = contracts.McpSourceError(str(path), contracts.SourceErrorKind.INVALID, field="mcp.servers")
            return contracts.McpImportResult(source_errors=(error,))
        return contracts.McpImportResult(
            tuple(convert(_server(name, entry, str(path))) for name, entry in servers.items())
        )


def _server(name: str, entry: object, path: str) -> SourceServer:
    field = f"mcp.servers.{name}"
    base = contracts.FieldOrigin(path, field)

    def refuse(setting: str = "") -> SourceServer:
        origin = base.child(setting) if setting else base
        return SourceServer(name, path, "", refusal=Refusal.at(Problem.INVALID_CONFIGURATION, origin))

    if not name.strip() or not isinstance(entry, dict):
        return refuse()

    transport = resolve_standard_transport(entry, base)
    if isinstance(transport, Refusal):
        return SourceServer(name, path, "", refusal=transport)

    if transport == "stdio":
        command = entry.get("command")
        args, env, cwd = entry.get("args", []), entry.get("env", {}), entry.get("cwd")
        if not isinstance(command, str) or not command.strip():
            return refuse("command")
        if not is_str_list(args):
            return refuse("args")
        if not is_str_mapping(env):
            return refuse("env")
        if "cwd" in entry and not isinstance(cwd, str):
            return refuse("cwd")
        return SourceServer(
            name,
            path,
            "stdio",
            command=command,
            args=tuple(args),
            env={key: literal(value) for key, value in env.items()},
            cwd=literal(cwd) if cwd is not None else None,
            warnings=missing_fields(entry, _STDIO_KNOWN, base),
            origins=contracts.FieldOrigins.single(path, field, arg_count=len(args), env_keys=env),
        )

    url, headers = entry.get("url"), entry.get("headers", {})
    if not isinstance(url, str) or not url.strip():
        return refuse("url")
    if not is_str_mapping(headers):
        return refuse("headers")
    return SourceServer(
        name,
        path,
        "http",
        url=url,
        headers={key: literal(value) for key, value in headers.items()},
        warnings=missing_fields(entry, _HTTP_KNOWN, base),
        origins=contracts.FieldOrigins.single(path, field, header_keys=headers),
    )
