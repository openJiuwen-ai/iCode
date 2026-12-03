# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Connection fields and results shared by MCP import sources."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from enum import StrEnum
from pathlib import Path
from typing import TYPE_CHECKING, Protocol

if TYPE_CHECKING:
    from collections.abc import Iterable, Mapping

    from chrys.service.profiles.agents.schema import MCPServerConfig


class SourceErrorKind(StrEnum):
    UNREADABLE = "unreadable"
    TOO_LARGE = "too_large"
    UNPARSABLE = "unparsable"
    INVALID = "invalid"


class WarningKind(StrEnum):
    NOT_IMPORTED = "not_imported"
    CWD_IMPORTED = "cwd_imported"
    VARIABLE_DEFAULT_NOT_SUPPORTED = "variable_default_not_supported"
    VARIABLE_NOT_SUPPORTED = "variable_not_supported"
    URL_VARIABLE_NOT_SUPPORTED = "url_variable_not_supported"
    VALUE_FROM_FILE = "value_from_file"
    VALUE_FROM_COMMAND = "value_from_command"


class Problem(StrEnum):
    INVALID_CONFIGURATION = "invalid_configuration"
    UNSUPPORTED_CONNECTION = "unsupported_connection"
    VALUE_NOT_REPRESENTABLE = "value_not_representable"


@dataclass(frozen=True, slots=True)
class FieldOrigin:
    """Exact config file and field path where a setting was defined."""

    path: str
    field: str

    def child(self, key: str) -> FieldOrigin:
        return FieldOrigin(self.path, f"{self.field}.{key}")

    def item(self, index: int) -> FieldOrigin:
        return FieldOrigin(self.path, f"{self.field}[{index}]")


@dataclass(frozen=True, slots=True)
class ImportWarning:
    kind: WarningKind
    items: tuple[FieldOrigin, ...] = ()
    variable: str = ""


@dataclass(frozen=True, slots=True)
class McpSourceError:
    path: str
    kind: SourceErrorKind
    field: str = ""
    line: int | None = None
    column: int | None = None


@dataclass(frozen=True, slots=True)
class Var:
    name: str


type Value = tuple[str | Var, ...]


@dataclass(frozen=True, slots=True)
class FieldOrigins:
    """Per-field provenance for values projected by ``convert()``."""

    name: FieldOrigin | None = None
    command: FieldOrigin | None = None
    args: tuple[FieldOrigin, ...] = ()
    cwd: FieldOrigin | None = None
    env: Mapping[str, FieldOrigin] = field(default_factory=dict)
    url: FieldOrigin | None = None
    headers: Mapping[str, FieldOrigin] = field(default_factory=dict)

    @classmethod
    def single(
        cls,
        path: str,
        prefix: str,
        *,
        arg_count: int = 0,
        env_keys: Iterable[str] = (),
        url_key: str = "url",
        header_keys: Iterable[str] = (),
        headers_key: str = "headers",
        headers: Mapping[str, FieldOrigin] | None = None,
    ) -> FieldOrigins:
        base = FieldOrigin(path, prefix)
        args_base = base.child("args")
        env_base = base.child("env")
        headers_base = base.child(headers_key)
        return cls(
            name=base,
            command=base.child("command"),
            args=tuple(args_base.item(index) for index in range(arg_count)),
            cwd=base.child("cwd"),
            env={key: env_base.child(key) for key in env_keys},
            url=base.child(url_key),
            headers=headers if headers is not None else {key: headers_base.child(key) for key in header_keys},
        )


@dataclass(frozen=True, slots=True)
class Refusal:
    problem: Problem
    field: str = ""
    transport: str = ""
    source_path: str = ""

    @classmethod
    def at(cls, problem: Problem, origin: FieldOrigin) -> Refusal:
        return cls(problem, origin.field, source_path=origin.path)


@dataclass(frozen=True, slots=True)
class SourceServer:
    name: str
    source_path: str
    transport: str
    command: str = ""
    args: tuple[str, ...] = ()
    env: Mapping[str, Value] = field(default_factory=dict)
    cwd: Value | None = None
    url: str = ""
    headers: Mapping[str, Value] = field(default_factory=dict)
    description: str = ""
    warnings: tuple[ImportWarning, ...] = ()
    refusal: Refusal | None = None
    origins: FieldOrigins = field(default_factory=FieldOrigins)
    url_template: str | None = None


@dataclass(frozen=True, slots=True)
class McpImportCandidate:
    name: str
    source_path: str
    config: MCPServerConfig | None
    problem: Problem | None = None
    problem_field: str = ""
    warnings: tuple[ImportWarning, ...] = ()
    transport: str = ""


@dataclass(frozen=True, slots=True)
class McpImportResult:
    candidates: tuple[McpImportCandidate, ...] = ()
    source_errors: tuple[McpSourceError, ...] = ()


@dataclass(frozen=True, slots=True)
class ImportContext:
    """User configuration locations and the base for relative directory overrides."""

    workspace_cwd: str | None
    home: Path
    environ: Mapping[str, str] = field(default_factory=dict)

    @classmethod
    def current(cls, workspace_cwd: str | None) -> ImportContext:
        return cls(workspace_cwd, Path.home(), dict(os.environ))


class McpImportSource(Protocol):
    @property
    def source_id(self) -> str: ...

    @property
    def display_name(self) -> str: ...

    def detect(self, ctx: ImportContext) -> bool: ...

    def discover(self, ctx: ImportContext) -> McpImportResult: ...
