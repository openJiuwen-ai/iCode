# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Read Codex's user-scoped MCP servers.

CodexSource uses ``display_name = "ChatGPT (Codex)"`` to match the user guide
and stay recognizable to Codex CLI users. iCode stores one value per header.
Environment headers supersede static ones, and an explicit bearer variable takes
priority over Authorization in both maps. A missing variable fails at connection
time without a static fallback. Unmapped fields such as ``env_vars`` stay in
``NOT_IMPORTED`` warnings to preserve the uniform rule that every unmapped
setting is reported.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from chrys.foundation.util.header_charset import header_name_charset_error, header_value_charset_error

from . import contracts
from ._io import SourceReadError, read_toml_object, resolve_config_dir
from ._projection import convert, is_str_list, is_str_mapping, literal, missing_fields, render
from .contracts import Problem

if TYPE_CHECKING:
    from pathlib import Path


type _Header = tuple[str, contracts.Value, contracts.FieldOrigin, contracts.FieldOrigin | None]


def _path(ctx: contracts.ImportContext) -> Path | None:
    folder = (ctx.environ.get("CODEX_HOME") or "").strip()
    directory = resolve_config_dir(folder, ctx) if folder else ctx.home / ".codex"
    return None if directory is None else directory / "config.toml"


class CodexSource:
    source_id = "codex"
    display_name = "ChatGPT (Codex)"

    def detect(self, ctx: contracts.ImportContext) -> bool:
        path = _path(ctx)
        return path is not None and path.is_file()

    def discover(self, ctx: contracts.ImportContext) -> contracts.McpImportResult:
        path = _path(ctx)
        if path is None:
            return contracts.McpImportResult()
        try:
            document = read_toml_object(path)
        except SourceReadError as exc:
            return contracts.McpImportResult(source_errors=(exc.at(path),))
        servers = (document or {}).get("mcp_servers", {})
        if not isinstance(servers, dict):
            error = contracts.McpSourceError(str(path), contracts.SourceErrorKind.INVALID, field="mcp_servers")
            return contracts.McpImportResult(source_errors=(error,))
        return contracts.McpImportResult(tuple(_candidate(name, entry, str(path)) for name, entry in servers.items()))


def _candidate(name: str, entry: object, path: str) -> contracts.McpImportCandidate:
    field = f"mcp_servers.{name}"
    base = contracts.FieldOrigin(path, field)

    def refuse(setting: str = "", problem: Problem = Problem.INVALID_CONFIGURATION) -> contracts.McpImportCandidate:
        return contracts.McpImportCandidate(name, path, None, problem, f"{field}.{setting}" if setting else field)

    if not name.strip() or not isinstance(entry, dict) or ("command" in entry) == ("url" in entry):
        return refuse()
    if "command" in entry:
        command, args, env, cwd = entry["command"], entry.get("args", []), entry.get("env", {}), entry.get("cwd", "")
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
            command=command,
            args=tuple(args),
            env={key: literal(value) for key, value in env.items()},
            cwd=literal(cwd) if "cwd" in entry else None,
            warnings=missing_fields(entry, ("command", "args", "env", "cwd"), base),
            origins=contracts.FieldOrigins.single(path, field, arg_count=len(args), env_keys=env),
        )
        return convert(server)

    url = entry["url"]
    static_headers, env_headers = entry.get("http_headers", {}), entry.get("env_http_headers", {})
    token = entry.get("bearer_token_env_var", "")
    if not isinstance(url, str) or not url.strip():
        return refuse("url")
    if not isinstance(token, str):
        return refuse("bearer_token_env_var")
    if not is_str_mapping(static_headers):
        return refuse("http_headers")
    if not is_str_mapping(env_headers):
        return refuse("env_http_headers")
    headers: dict[str, _Header] = {}
    for group, values in (("http_headers", static_headers), ("env_http_headers", env_headers)):
        group_headers: dict[str, _Header] = {}
        for key, text in values.items():
            setting = f"{group}.{key}"
            origin = base.child(setting)
            if header_name_charset_error(key) or header_value_charset_error(key, text.strip(" \t")):
                return refuse(setting, Problem.VALUE_NOT_REPRESENTABLE)
            value = literal(text) if group == "http_headers" else (contracts.Var(text),)
            invalid_var_origin = None
            if render(value) is None:
                if not text.strip():
                    return refuse(setting, Problem.VALUE_NOT_REPRESENTABLE)
                value = literal(text)
                invalid_var_origin = origin
            lower_key = key.lower()
            if lower_key in group_headers and group_headers[lower_key][1] != value:
                return refuse(setting, Problem.VALUE_NOT_REPRESENTABLE)
            group_headers[lower_key] = (key, value, origin, invalid_var_origin)
        headers.update(group_headers)
    if "bearer_token_env_var" in entry:
        origin = base.child("bearer_token_env_var")
        value = ("Bearer ", contracts.Var(token))
        invalid_var_origin = None
        if render(value) is None:
            trimmed = token.strip(" \t")
            if not trimmed:
                return refuse("bearer_token_env_var", Problem.VALUE_NOT_REPRESENTABLE)
            value = literal(f"Bearer {trimmed}")
            invalid_var_origin = origin
        headers["authorization"] = ("Authorization", value, origin, invalid_var_origin)
    known = ("url", "http_headers", "env_http_headers", "bearer_token_env_var")
    warnings = missing_fields(entry, known, base)
    invalid_vars = tuple(origin for _, _, _, origin in headers.values() if origin is not None)
    if invalid_vars:
        warnings += (contracts.ImportWarning(contracts.WarningKind.VARIABLE_NOT_SUPPORTED, invalid_vars),)
    server = contracts.SourceServer(
        name,
        path,
        "http",
        url=url,
        headers={key: value for key, value, _, _ in headers.values()},
        warnings=warnings,
        origins=contracts.FieldOrigins.single(
            path,
            field,
            headers={key: origin for key, _, origin, _ in headers.values()},
        ),
    )
    return convert(server)
