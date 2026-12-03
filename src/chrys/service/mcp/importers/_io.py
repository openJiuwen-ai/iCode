# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Bounded readers for external user configuration files."""

from __future__ import annotations

import json
import re
import tomllib
from pathlib import Path
from typing import TYPE_CHECKING, Any, Never

from chrys.foundation.platform.files import secure_open_regular_binary

from .contracts import McpSourceError, SourceErrorKind

if TYPE_CHECKING:
    from .contracts import ImportContext

MAX_SOURCE_BYTES = 16 * 1024 * 1024
_JSON_STRING = r'"(?:[^"\\]|\\.)*"'
_JSONC_COMMENTS = re.compile(rf"{_JSON_STRING}|//[^\r\n]*|/\*[\s\S]*?\*/")
_JSONC_TRAILING_COMMAS = re.compile(rf"{_JSON_STRING}|,(?=[ \t\r\n]*[\]}}])")


class SourceReadError(Exception):
    def __init__(
        self, kind: SourceErrorKind, *, field: str = "", line: int | None = None, column: int | None = None
    ) -> None:
        super().__init__(kind.value)
        self.kind = kind
        self.field = field
        self.line = line
        self.column = column

    def at(self, path: Path) -> McpSourceError:
        return McpSourceError(str(path), self.kind, self.field, self.line, self.column)


def resolve_config_dir(folder: str, ctx: ImportContext) -> Path | None:
    """*folder* from a directory override, or None when no folder of this session anchors a relative one."""
    path = Path(folder)
    if path.parts and path.parts[0] == "~":
        path = ctx.home.joinpath(*path.parts[1:])
    if path.is_absolute():
        return path
    return Path(ctx.workspace_cwd) / path if ctx.workspace_cwd else None


def read_text(path: Path, *, max_bytes: int | None = None) -> str | None:
    limit = MAX_SOURCE_BYTES if max_bytes is None else max_bytes
    try:
        resolved = path.resolve(strict=True)
        with secure_open_regular_binary(resolved) as stream:
            data = stream.read(limit + 1)
    except FileNotFoundError, NotADirectoryError:
        return None
    except (OSError, ValueError) as exc:
        raise SourceReadError(SourceErrorKind.UNREADABLE) from exc
    if len(data) > limit:
        raise SourceReadError(SourceErrorKind.TOO_LARGE)
    try:
        return data.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise SourceReadError(SourceErrorKind.UNPARSABLE) from exc


def _reject_constant(_constant: str) -> Never:
    raise SourceReadError(SourceErrorKind.UNPARSABLE)


def parse_json_object(text: str) -> dict[str, Any]:
    if not text.strip():
        return {}
    try:
        root = json.loads(text, parse_constant=_reject_constant)
    except json.JSONDecodeError as exc:
        raise SourceReadError(SourceErrorKind.UNPARSABLE, line=exc.lineno, column=exc.colno) from exc
    except (ValueError, RecursionError) as exc:
        raise SourceReadError(SourceErrorKind.UNPARSABLE) from exc
    if not isinstance(root, dict):
        raise SourceReadError(SourceErrorKind.INVALID)
    return root


def read_json_object(path: Path, *, max_bytes: int | None = None) -> dict[str, Any] | None:
    text = read_text(path, max_bytes=max_bytes)
    return None if text is None else parse_json_object(text)


def strip_jsonc(text: str) -> str:
    """Blank comments and trailing commas while retaining JSON error positions."""
    without_comments = _JSONC_COMMENTS.sub(
        lambda match: match[0] if match[0].startswith('"') else re.sub(r"[^\r\n]", " ", match[0]), text
    )

    def blank_trailing_comma(match: re.Match[str]) -> str:
        if match[0] != ",":
            return match[0]
        index = match.start() - 1
        while index >= 0 and without_comments[index] in " \t\r\n":
            index -= 1
        return " " if index >= 0 and without_comments[index] not in "[{,:" else ","

    return _JSONC_TRAILING_COMMAS.sub(blank_trailing_comma, without_comments)


def read_toml_object(path: Path) -> dict[str, Any] | None:
    text = read_text(path)
    if text is None:
        return None
    try:
        return tomllib.loads(text)
    except tomllib.TOMLDecodeError as exc:
        raise SourceReadError(SourceErrorKind.UNPARSABLE, line=exc.lineno, column=exc.colno) from exc
    except (ValueError, RecursionError) as exc:
        raise SourceReadError(SourceErrorKind.UNPARSABLE) from exc
