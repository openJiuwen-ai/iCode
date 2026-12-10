# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Identify workspace-relative creates, overwrites and edits made by built-in file tools."""

from __future__ import annotations

import stat
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from chrys.service.tools.approval_targets import FileWriteTarget, file_write_target

type Operation = Literal["file.create", "file.overwrite", "file.edit"]
OPERATIONS = frozenset({"file.create", "file.overwrite", "file.edit"})
PARSE_VERSION = 1
BASELINE_TOOLS = frozenset({"write_file", "edit_file"})


@dataclass(frozen=True)
class FileAction:
    root: str
    operation: Operation
    path: str
    target: FileWriteTarget
    existed: bool
    requested_path: str


def parse_action(name: str, args: dict, root: str) -> FileAction | None:
    """Unknown call shapes, ambiguous paths or missing parents have no personalized decision."""
    if name not in BASELINE_TOOLS:
        return None
    path = args.get("path")
    if not isinstance(path, str) or not path or "\0" in path or ".." in Path(path).parts:
        return None
    try:
        base = Path(root).resolve(strict=True)
        target = file_write_target(path, base_cwd=root)
        resolved = Path(target.path)
        relative = resolved.relative_to(base).as_posix()
        # Windows relative_to can ignore case even in a case-sensitive directory.
        if str(base / relative) != str(resolved):
            return None
        if target.link_target is not None or not relative or not resolved.parent.is_dir():
            return None
        try:
            info = resolved.lstat()
        except FileNotFoundError:
            existed = False
        else:
            if not stat.S_ISREG(info.st_mode):
                return None
            existed = True
    except OSError, ValueError, RuntimeError:
        return None
    if not existed:
        if name == "edit_file":
            return None
        op: Operation = "file.create"
    elif name == "edit_file":
        op = "file.edit"
    elif args.get("overwrite") is True:
        op = "file.overwrite"
    else:
        return None
    return FileAction(str(base), op, relative, target, existed, path)
