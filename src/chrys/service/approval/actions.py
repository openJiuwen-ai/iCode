# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Parse trusted built-in calls into workspace-relative file effects, without executing shell syntax."""

from __future__ import annotations

import os
import re
import stat
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from chrys.service.tools.approval_targets import FileWriteTarget, file_write_target

type Operation = Literal["file.create", "file.overwrite", "file.append", "file.edit"]
OPERATIONS = frozenset({"file.create", "file.overwrite", "file.append", "file.edit"})
PARSE_VERSION = 1
# A closed grammar for one literal cat heredoc. Quotes on the delimiter disable expansion.
_PATH = r"(?P<path>[A-Za-z0-9_./-]+)"
_INPUT = r"<<'(?P<tag>[A-Za-z_][A-Za-z0-9_]*)'"
_OUTPUT = r"(?P<redirect>>>|>)[ \t]*" + _PATH
_HEADERS = tuple(
    re.compile(r"(?:/bin/)?cat[ \t]+" + parts)
    for parts in (
        _INPUT + r"[ \t]+" + _OUTPUT,
        _OUTPUT + r"[ \t]+" + _INPUT,
    )
)


@dataclass(frozen=True)
class LiteralWrite:
    command: str
    text: str
    path: str
    append: bool


def parse_literal(command: object) -> LiteralWrite | None:
    if not isinstance(command, str) or len(command) > 262144 or "\0" in command or "\r" in command:
        return None
    header, sep, rest = command.partition("\n")
    if not sep:
        return None
    for pattern in _HEADERS:
        match = pattern.fullmatch(header)
        if match:
            if any(part in {"", ".", ".."} for part in match["path"].removeprefix("./").split("/")):
                return None
            lines = rest.removesuffix("\n").split("\n")
            tag = match["tag"]
            if lines[-1] != tag or tag in lines[:-1]:
                return None
            body = "".join(line + "\n" for line in lines[:-1])
            return LiteralWrite(command, body, match["path"], match["redirect"] == ">>")
    return None


@dataclass(frozen=True)
class FileAction:
    root: str
    operation: Operation
    path: str
    target: FileWriteTarget
    existed: bool
    literal: LiteralWrite | None = None


def parse_action(name: str, args: dict, root: str, *, shell: str = "") -> FileAction | None:
    """Unknown call shapes, ambiguous paths or missing parents have no personalized decision."""
    literal = None
    if shell:
        if shell != "bash" or os.name != "posix" or args.get("workdir"):
            return None
        literal = parse_literal(args.get("command"))
        if literal is None:
            return None
        path = literal.path
    elif name in {"write_file", "edit_file"}:
        path = args.get("path")
    else:
        return None
    if not isinstance(path, str) or not path or "\0" in path or ".." in Path(path).parts:
        return None
    try:
        base = Path(root).resolve(strict=True)
        target = file_write_target(path, base_cwd=root)
        resolved = Path(target.path)
        relative = resolved.relative_to(base).as_posix()
        if target.link_target is not None or not relative or not resolved.parent.is_dir():
            return None
        # The shell operates on the named path. Never silently reinterpret a symlink, tilde or relative alias.
        if literal and (Path(path).is_absolute() or Path(os.path.normpath(path)).as_posix() != relative):
            return None
        try:
            info = resolved.lstat()
        except FileNotFoundError:
            existed = False
        else:
            if not stat.S_ISREG(info.st_mode) or (literal and info.st_nlink != 1):
                return None
            existed = True
    except OSError, ValueError, RuntimeError:
        return None
    if not existed:
        if name == "edit_file":
            return None
        op: Operation = "file.create"
    elif literal:
        op = "file.append" if literal.append else "file.overwrite"
    elif name == "edit_file":
        op = "file.edit"
    elif args.get("overwrite") is True:
        op = "file.overwrite"
    else:
        return None
    return FileAction(str(base), op, relative, target, existed, literal)
