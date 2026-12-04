# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Where an approved call was confirmed to act, re-checked by the tool before it acts.

Approval resolves the physical destination of a write, or the physical working
directory of a shell command, while the request is shown or matched. The tool
re-resolves it at its own boundary and refuses to act when it changed, so an
approval (or a remembered grant) never covers a different place.
"""

from __future__ import annotations

import os
import stat
from collections.abc import Generator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from pathlib import Path

from chrys.foundation.platform.paths import resolve_workspace_path

CHANGED_AFTER_APPROVAL = "{target} changed after approval; request approval again."


@dataclass(frozen=True)
class FileWriteTarget:
    """The replaced entry and, for a symlink, the source read by write/edit previews."""

    path: str
    link_target: str | None = None
    referent: str | None = None

    def is_within(self, roots: list[str]) -> bool:
        """Check both the entry being replaced and any referent read for that write."""

        def under_root(path: str, root: str) -> bool:
            try:
                if os.path.commonpath((path, root)) == root:
                    return True
                # realpath can preserve the caller's casing, including before
                # a parent that doesn't exist yet. Compare the candidate's
                # existing workspace prefix by identity on this slow path:
                # folding alone could accept a sibling on a case-sensitive volume.
                root_depth = len(Path(root).parts)
                prefix = os.fspath(Path(*Path(path).parts[:root_depth]))
                return os.path.normcase(prefix).casefold() == os.path.normcase(root).casefold() and os.path.samefile(
                    prefix, root
                )
            except OSError, ValueError:
                return False  # Different drives, or an unresolved path.

        return all(
            any(under_root(path, root) for root in roots) for path in (self.path, self.referent) if path is not None
        )


@dataclass(frozen=True)
class AuthorizedLiteral:
    command: str
    relative_path: str
    data: str
    append: bool
    existed: bool


@dataclass(frozen=True)
class ApprovedTargets:
    """What one approval covers; None leaves that kind of target unchecked."""

    files: tuple[FileWriteTarget, ...] | None = None
    cwd: str | None = None
    existed: bool | None = None
    literal: AuthorizedLiteral | None = None


_approved: ContextVar[ApprovedTargets | None] = ContextVar("approved_targets", default=None)


def physical_dir(path: str) -> str:
    """The real path a directory currently resolves to.

    Never case-folded: a case-sensitive directory can hold names that differ
    only in case, and on Windows ``realpath`` already returns the casing
    stored on disk.
    """
    return os.path.realpath(path)


def file_write_target(path: str, *, base_cwd: str | None = None) -> FileWriteTarget:
    """Resolve the entry a write replaces, independently of whether it is reusable."""
    lexical = resolve_workspace_path(path, base_cwd=base_cwd)
    # Resolve only the parent: atomic replacement replaces the final entry,
    # not its referent. Pin this entry even when it is a final-file symlink.
    parent, name = os.path.split(lexical)
    entry = os.path.join(os.path.realpath(parent, strict=os.path.ALLOW_MISSING), name)
    if os.path.islink(entry):
        # Non-strict resolution preserves the existing ability to replace a
        # dangling or looping final link; such links still cannot mint grants.
        return FileWriteTarget(entry, os.readlink(entry), os.path.realpath(entry))
    return FileWriteTarget(entry)


@contextmanager
def approved_targets(targets: ApprovedTargets | None) -> Generator[None]:
    """Scope the confirmed targets to one tool call, including its worker threads."""
    token = _approved.set(targets)
    try:
        yield
    finally:
        _approved.reset(token)


def approved_write_path(path: str, *, base_cwd: str | None = None) -> str:
    """Check a write against its approval and pin the path the whole operation uses."""
    approved = _approved.get()
    if approved is None or approved.files is None:
        return path
    target = file_write_target(path, base_cwd=base_cwd)
    if approved.existed is not None and (
        os.path.isfile(target.path) != approved.existed or not os.path.isdir(os.path.dirname(target.path))
    ):
        raise ValueError(CHANGED_AFTER_APPROVAL.format(target="File destination"))
    if target not in approved.files:
        raise ValueError(CHANGED_AFTER_APPROVAL.format(target="File destination"))
    return target.path


def approved_create_only() -> bool:
    approved = _approved.get()
    return approved is not None and approved.existed is False


def authorized_literal() -> AuthorizedLiteral | None:
    approved = _approved.get()
    return approved.literal if approved else None


def write_authorized_literal(plan: AuthorizedLiteral, command: str, cwd: str) -> None:
    """Implement the one approved literal redirection on pinned POSIX descriptors.

    Open every directory without following links and verify the opened regular file
    before truncating. The shell's filter runs before reaching this boundary.
    """
    if command != plan.command or os.name != "posix":
        raise ValueError("Literal write no longer matches the approved call")
    parts = (cwd.rstrip("/") + "/" + plan.relative_path).split("/")[1:]
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    directory = os.open("/", flags)
    try:
        for part in parts[:-1]:
            child = os.open(part, flags, dir_fd=directory)
            os.close(directory)
            directory = child
        mode = os.O_WRONLY | os.O_NOFOLLOW | os.O_NONBLOCK
        if not plan.existed:
            mode |= os.O_CREAT | os.O_EXCL
        if plan.append:
            mode |= os.O_APPEND
        # Encode before opening a new file; encoding failure must leave it untouched.
        data = plan.data.encode("utf-8")
        fd = os.open(parts[-1], mode, 0o666, dir_fd=directory)
        with os.fdopen(fd, "wb") as handle:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise ValueError("Literal write target changed after approval")
            if plan.existed and not plan.append:
                os.ftruncate(fd, 0)
            handle.write(data)
    finally:
        os.close(directory)


def approved_cwd() -> str | None:
    """The physical directory an approved command must run in, if one was pinned."""
    approved = _approved.get()
    return approved.cwd if approved is not None else None
