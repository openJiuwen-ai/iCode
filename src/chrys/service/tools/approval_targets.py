# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Where an approved call was confirmed to act, re-checked by the tool before it acts.

Approval resolves the physical destination of a write, or the physical working
directory of a shell command, while the request is shown or matched. The tool
re-resolves it at its own boundary and refuses to act when it changed, so an
approval (or a remembered grant) never covers a different place.
"""

from __future__ import annotations

import hashlib
import os
import stat
from collections.abc import Generator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING

from chrys.foundation.platform.files import digest_bytes, secure_open_regular_binary
from chrys.foundation.platform.paths import resolve_workspace_path

if TYPE_CHECKING:
    from chrys.service.tools.session_tmp import SessionTmpFile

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
class OverwriteSource:
    """Raw content covered by a whole-file review, including absence at a new path."""

    digest: str | None

    @classmethod
    def capture(cls, target: FileWriteTarget) -> OverwriteSource:
        source = Path(target.referent or target.path)
        # Explicit overwrites can replace a dangling or looping symlink.
        if not source.is_file():
            return cls(None)
        with secure_open_regular_binary(source) as stream:
            digest = hashlib.sha256()
            while chunk := stream.read(256 * 1024):
                digest.update(chunk)
            return cls(digest.hexdigest())


@dataclass(frozen=True)
class ApprovedTargets:
    """What one approval covers; None leaves that kind of target unchecked."""

    files: tuple[FileWriteTarget, ...] | None = None
    cwd: str | None = None
    existed: bool | None = None
    session_tmp: SessionTmpFile | None = None
    overwrite_source: OverwriteSource | None = None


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


def baseline_file_exists(path: str | os.PathLike[str]) -> bool | None:
    """True for a single-link regular file, False for a missing name, None if unsafe or unknown."""
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        return False
    except OSError:
        return None
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        return None
    # On Windows an alternate short name can bypass a spelling-based veto.
    # Only reuse an existing entry under the spelling returned by the OS.
    if os.name == "nt":
        try:
            if os.path.realpath(path, strict=True) != os.fspath(path):
                return None
        except OSError:
            return None
    return True


def approved_write_path(path: str, *, base_cwd: str | None = None) -> str:
    """Check a write against its approval and pin the path the whole operation uses."""
    approved = _approved.get()
    if approved is None or approved.files is None:
        return path
    target = file_write_target(path, base_cwd=base_cwd)
    if approved.session_tmp is not None:
        approved.session_tmp.verify()
    if approved.existed is not None and (
        baseline_file_exists(target.path) is not approved.existed or not os.path.isdir(os.path.dirname(target.path))
    ):
        raise ValueError(CHANGED_AFTER_APPROVAL.format(target="File destination"))
    if target not in approved.files:
        raise ValueError(CHANGED_AFTER_APPROVAL.format(target="File destination"))
    return target.path


def check_approved_overwrite(raw: bytes | None) -> None:
    """Compare the bytes used to plan publication, even after an executor or lock wait."""
    approved = _approved.get()
    if (
        approved is not None
        and approved.overwrite_source is not None
        and digest_bytes(raw) != approved.overwrite_source.digest
    ):
        raise ValueError(CHANGED_AFTER_APPROVAL.format(target="File content"))


def approved_tmp_file() -> SessionTmpFile | None:
    targets = _approved.get()
    return targets.session_tmp if targets else None


def approved_create_only() -> bool:
    approved = _approved.get()
    return approved is not None and approved.existed is False


def approved_cwd() -> str | None:
    """The physical directory an approved command must run in, if one was pinned."""
    approved = _approved.get()
    return approved.cwd if approved is not None else None
