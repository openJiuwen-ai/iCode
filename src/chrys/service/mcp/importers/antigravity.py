# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Read Antigravity's user-scoped MCP servers."""

from __future__ import annotations

from typing import TYPE_CHECKING

from . import contracts
from ._io import SourceReadError, parse_json_object, read_text, strip_jsonc
from ._projection import convert, is_str_list, is_str_mapping, literal, missing_fields, resolve_standard_transport
from .contracts import Problem, Refusal, SourceServer

if TYPE_CHECKING:
    from pathlib import Path

_STDIO_KNOWN = ("type", "command", "args", "env", "cwd")
_HTTP_KNOWN = ("type", "url", "serverUrl", "headers")


def _path(ctx: contracts.ImportContext) -> Path:
    return ctx.home / ".gemini" / "config" / "mcp_config.json"


class AntigravitySource:
    source_id = "antigravity"
    display_name = "Antigravity"

    def detect(self, ctx: contracts.ImportContext) -> bool:
        return _path(ctx).is_file()

    def discover(self, ctx: contracts.ImportContext) -> contracts.McpImportResult:
        path = _path(ctx)
        try:
            text = read_text(path)
            if text is None:
                return contracts.McpImportResult()
            document = parse_json_object(strip_jsonc(text))
        except SourceReadError as exc:
            return contracts.McpImportResult(source_errors=(exc.at(path),))
        servers = document.get("mcpServers", {})
        if not isinstance(servers, dict):
            error = contracts.McpSourceError(str(path), contracts.SourceErrorKind.INVALID, field="mcpServers")
            return contracts.McpImportResult(source_errors=(error,))
        return contracts.McpImportResult(
            tuple(convert(_server(name, entry, str(path))) for name, entry in servers.items())
        )


def _server(name: str, entry: object, path: str) -> SourceServer:
    field = f"mcpServers.{name}"
    base = contracts.FieldOrigin(path, field)

    def refuse(setting: str = "") -> SourceServer:
        origin = base.child(setting) if setting else base
        return SourceServer(name, path, "", refusal=Refusal.at(Problem.INVALID_CONFIGURATION, origin))

    if not name.strip() or not isinstance(entry, dict):
        return refuse()

    transport = resolve_standard_transport(entry, base, url_keys=("url", "serverUrl"))
    if isinstance(transport, Refusal):
        return SourceServer(name, path, "", refusal=transport)

    if transport == "stdio":
        command = entry.get("command")
        args, env, cwd = entry.get("args", []), entry.get("env", {}), entry.get("cwd", "")
        if not isinstance(command, str) or not command.strip():
            return refuse("command")
        if not is_str_list(args):
            return refuse("args")
        if not is_str_mapping(env):
            return refuse("env")
        if not isinstance(cwd, str):
            return refuse("cwd")
        return SourceServer(
            name,
            path,
            "stdio",
            command=command,
            args=tuple(args),
            env={key: literal(value) for key, value in env.items()},
            cwd=literal(cwd) if "cwd" in entry else None,
            warnings=missing_fields(entry, _STDIO_KNOWN, base),
            origins=contracts.FieldOrigins.single(path, field, arg_count=len(args), env_keys=env),
        )

    primary = entry.get("url")
    legacy = entry.get("serverUrl")
    if "url" in entry and not isinstance(primary, str):
        return refuse("url")
    if "serverUrl" in entry and not isinstance(legacy, str):
        return refuse("serverUrl")
    if isinstance(primary, str) and isinstance(legacy, str) and primary != legacy:
        return refuse("serverUrl")
    if isinstance(primary, str):
        target_url, url_key = primary, "url"
    elif isinstance(legacy, str):
        target_url, url_key = legacy, "serverUrl"
    else:
        return refuse("url")

    headers = entry.get("headers", {})
    if not target_url.strip():
        return refuse(url_key)
    if not is_str_mapping(headers):
        return refuse("headers")

    return SourceServer(
        name,
        path,
        "http",
        url=target_url,
        headers={key: literal(value) for key, value in headers.items()},
        warnings=missing_fields(entry, _HTTP_KNOWN, base),
        origins=contracts.FieldOrigins.single(path, field, url_key=url_key, header_keys=headers),
    )
