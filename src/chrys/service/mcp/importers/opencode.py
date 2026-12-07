# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Read OpenCode's user-scoped V1 and V2 MCP servers.

Files load in OpenCode V1 precedence order: the default/XDG config directory
(``config.json``, ``opencode.json``, ``opencode.jsonc``), then
``OPENCODE_CONFIG``, and finally ``OPENCODE_CONFIG_DIR`` (``opencode.json``,
``opencode.jsonc``). Within one file, prefer V2 unless only V1 can be imported;
V1 enabled-only toggle entries are ignored. Later files replace earlier
definitions by name, keeping every connection tied to a single source.
"""

from __future__ import annotations

import re
from typing import TYPE_CHECKING

from . import contracts
from ._io import SourceReadError, parse_json_object, read_text, resolve_config_dir, strip_jsonc
from ._projection import convert, missing_fields, reference_value, split_variables, url_template
from .contracts import FieldOrigin, FieldOrigins, Problem, Refusal, SourceServer

if TYPE_CHECKING:
    from pathlib import Path

_FILE = re.compile(r"\{file:[^}]+\}")
_ENV = re.compile(r"\{env:([A-Za-z_][A-Za-z0-9_]*)\}")
_ANY_ENV = re.compile(r"\{env:[^}]+\}")
_URL_REFS = re.compile(r"\{(?:env|file):[^}]+\}")


def _same_path(left: Path, right: Path) -> bool:
    try:
        return left.resolve() == right.resolve()
    except OSError, ValueError:
        return left == right


def _append_unique(paths: list[Path], candidate: Path) -> None:
    paths[:] = [path for path in paths if not _same_path(path, candidate)]
    paths.append(candidate)


def _files(ctx: contracts.ImportContext) -> tuple[Path, ...]:
    filenames = ("opencode.json", "opencode.jsonc")
    xdg = (ctx.environ.get("XDG_CONFIG_HOME") or "").strip()
    config_home = resolve_config_dir(xdg, ctx) if xdg else ctx.home / ".config"
    directory = None if config_home is None else config_home / "opencode"
    paths: list[Path] = [] if directory is None else [directory / name for name in ("config.json", *filenames)]
    config_file = (ctx.environ.get("OPENCODE_CONFIG") or "").strip()
    explicit = resolve_config_dir(config_file, ctx) if config_file else None
    if explicit is not None:
        _append_unique(paths, explicit)
    folder = (ctx.environ.get("OPENCODE_CONFIG_DIR") or "").strip()
    custom_dir = resolve_config_dir(folder, ctx) if folder else None
    if custom_dir is not None:
        for name in filenames:
            _append_unique(paths, custom_dir / name)
    return tuple(paths)


def _is_direct_server(value: object) -> bool:
    return isinstance(value, dict) and value.get("type") in ("local", "remote")


def _is_enabled_only_mcp(value: object) -> bool:
    return isinstance(value, dict) and isinstance(value.get("enabled"), bool) and set(value) <= {"enabled", "timeout"}


def _extract_v1_entries(mcp: dict[str, object]) -> dict[str, tuple[object, str]]:
    return {
        name: (entry, f"mcp.{name}")
        for name, entry in mcp.items()
        if (name not in ("servers", "timeout") or _is_direct_server(entry)) and not _is_enabled_only_mcp(entry)
    }


def _extract_v2_entries(
    mcp: dict[str, object], path: str, errors: list[contracts.McpSourceError]
) -> dict[str, tuple[object, str]]:
    servers = mcp.get("servers")
    if "servers" not in mcp or _is_direct_server(servers):
        return {}
    if not isinstance(servers, dict):
        errors.append(contracts.McpSourceError(path, contracts.SourceErrorKind.INVALID, field="mcp.servers"))
        return {}
    return {name: (entry, f"mcp.servers.{name}") for name, entry in servers.items()}


class OpenCodeSource:
    source_id = "opencode"
    display_name = "OpenCode"

    def detect(self, ctx: contracts.ImportContext) -> bool:
        return any(path.is_file() for path in _files(ctx))

    def discover(self, ctx: contracts.ImportContext) -> contracts.McpImportResult:
        errors: list[contracts.McpSourceError] = []
        entries: dict[str, contracts.McpImportCandidate] = {}
        for path in _files(ctx):
            try:
                text = read_text(path)
                if text is None:
                    continue
                document = parse_json_object(strip_jsonc(text))
            except SourceReadError as exc:
                errors.append(exc.at(path))
                continue
            if "mcp" not in document:
                continue
            mcp = document["mcp"]
            if not isinstance(mcp, dict):
                errors.append(contracts.McpSourceError(str(path), contracts.SourceErrorKind.INVALID, field="mcp"))
                continue
            source_path = str(path)
            file_entries = {
                name: _candidate(name, entry, FieldOrigin(source_path, prefix))
                for name, (entry, prefix) in _extract_v1_entries(mcp).items()
            }
            for name, (entry, prefix) in _extract_v2_entries(mcp, source_path, errors).items():
                candidate = _candidate(name, entry, FieldOrigin(source_path, prefix))
                legacy = file_entries.get(name)
                if candidate.config is None and legacy is not None and legacy.config is not None:
                    continue
                file_entries[name] = candidate
            entries.update(file_entries)
        return contracts.McpImportResult(tuple(entries.values()), tuple(errors))


def _candidate(name: str, entry: object, base: FieldOrigin) -> contracts.McpImportCandidate:
    try:
        server = _server(name, entry, base)
    except _Refused as exc:
        server = SourceServer(name, base.path, "", refusal=exc.refusal)
    return convert(server)


class _Refused(Exception):
    def __init__(self, problem: Problem, origin: FieldOrigin) -> None:
        super().__init__(problem)
        self.refusal = Refusal.at(problem, origin)


def _warn_references(
    text: str, origin: FieldOrigin, warnings: list[contracts.ImportWarning], *, url: bool = False
) -> None:
    if _FILE.search(text):
        warnings.append(contracts.ImportWarning(contracts.WarningKind.VALUE_FROM_FILE, (origin,)))
    if _ANY_ENV.search(text):
        kind = contracts.WarningKind.URL_VARIABLE_NOT_SUPPORTED if url else contracts.WarningKind.VARIABLE_NOT_SUPPORTED
        warnings.append(contracts.ImportWarning(kind, (origin,)))


def _template(text: str, origin: FieldOrigin, warnings: list[contracts.ImportWarning]) -> contracts.Value:
    unsupported: list[contracts.ImportWarning] = []
    if _FILE.search(text):
        unsupported.append(contracts.ImportWarning(contracts.WarningKind.VALUE_FROM_FILE, (origin,)))
    if any(not _ENV.fullmatch(match[0]) for match in _ANY_ENV.finditer(text)):
        unsupported.append(contracts.ImportWarning(contracts.WarningKind.VARIABLE_NOT_SUPPORTED, (origin,)))
    return reference_value(text, split_variables(text, _ENV), origin, warnings, *unsupported)


def _templates(
    value: object, base: FieldOrigin, warnings: list[contracts.ImportWarning]
) -> tuple[dict[str, contracts.Value], dict[str, FieldOrigin]]:
    if not isinstance(value, dict):
        raise _Refused(Problem.INVALID_CONFIGURATION, base)
    values: dict[str, contracts.Value] = {}
    origins: dict[str, FieldOrigin] = {}
    for key, text in value.items():
        origin = base.child(key)
        if not isinstance(text, str):
            raise _Refused(Problem.INVALID_CONFIGURATION, origin)
        _warn_references(key, origin, warnings)
        values[key] = _template(text, origin, warnings)
        origins[key] = origin
    return values, origins


def _server(name: str, entry: object, base: FieldOrigin) -> SourceServer:
    if not isinstance(entry, dict) or not name.strip():
        raise _Refused(Problem.INVALID_CONFIGURATION, base)
    warnings: list[contracts.ImportWarning] = []
    _warn_references(name, base, warnings)
    kind = entry.get("type")
    if kind == "local":
        command = entry.get("command")
        command_base = base.child("command")
        if not isinstance(command, list) or not command:
            raise _Refused(Problem.INVALID_CONFIGURATION, command_base)
        parts: list[str] = []
        origins: list[FieldOrigin] = []
        for index, part in enumerate(command):
            origin = command_base.item(index)
            if not isinstance(part, str) or (index == 0 and not part.strip()):
                raise _Refused(Problem.INVALID_CONFIGURATION, origin)
            parts.append(part)
            origins.append(origin)
            _warn_references(part, origin, warnings)
        env, env_origins = _templates(entry.get("environment", {}), base.child("environment"), warnings)
        cwd = None
        cwd_origin = base.child("cwd")
        if "cwd" in entry:
            if not isinstance(raw_cwd := entry["cwd"], str):
                raise _Refused(Problem.INVALID_CONFIGURATION, cwd_origin)
            cwd = _template(raw_cwd, cwd_origin, warnings)
        known = ("type", "command", "environment", "cwd")
        return SourceServer(
            name,
            base.path,
            "stdio",
            parts[0],
            tuple(parts[1:]),
            env,
            cwd=cwd,
            warnings=(*missing_fields(entry, known, base), *warnings),
            origins=FieldOrigins(
                name=base, command=origins[0], args=tuple(origins[1:]), cwd=cwd_origin, env=env_origins
            ),
        )
    if kind == "remote":
        url = entry.get("url")
        url_origin = base.child("url")
        if not isinstance(url, str) or not url.strip():
            raise _Refused(Problem.INVALID_CONFIGURATION, url_origin)
        _warn_references(url, url_origin, warnings, url=True)
        headers, header_origins = _templates(entry.get("headers", {}), base.child("headers"), warnings)
        return SourceServer(
            name,
            base.path,
            "http",
            url=url,
            headers=headers,
            warnings=(*missing_fields(entry, ("type", "url", "headers"), base), *warnings),
            url_template=url_template(url, _URL_REFS),
            origins=FieldOrigins(name=base, url=url_origin, headers=header_origins),
        )
    if isinstance(kind, str) and (declared := kind.strip().lower()) and declared not in ("local", "remote"):
        refusal = Refusal(Problem.UNSUPPORTED_CONNECTION, transport=declared, source_path=base.path)
        return SourceServer(name, base.path, "", refusal=refusal)
    raise _Refused(Problem.INVALID_CONFIGURATION, base.child("type") if "type" in entry else base)
