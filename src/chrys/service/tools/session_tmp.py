# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Session-owned working files, shared by the built-in file tools and the shell."""

from __future__ import annotations

import os
from collections.abc import Generator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING

from chrys.foundation.platform import get_platform
from chrys.foundation.platform.files import (
    atomic_write_owner_only_bytes,
    create_owner_only_directory,
    directory_ignores_case,
    file_signature,
    matches_file_signature,
    secure_open_owner_verified_binary,
    secure_unlink_owner_verified,
    validate_link_free_parent,
)
from chrys.foundation.platform.paths import real_path, resolve_workspace_path
from chrys.service.mutations.coordination import landing_key
from chrys.service.mutations.path_identity import same_directory_entry
from chrys.service.tools.approval_targets import baseline_file_exists

if TYPE_CHECKING:
    from typing import BinaryIO


def session_tmp_root(session: Path) -> Path:
    """Pin a linked archive at binding time. Never resolve links inside it, including tmp itself."""
    archive = real_path(session)
    # A link to a volume root must never turn the system tmp directory into session storage.
    return (archive if archive.name else session) / "tmp"


def session_tmp_candidate(root: Path, absolute: str, *, session_alias: Path | None = None) -> bool:
    """Lexical prefilter only. The file tool and rollback verify directory identity separately."""
    key = landing_key(absolute + os.sep)
    return key.startswith(landing_key(str(root) + os.sep)) or (
        session_alias is not None
        and session_alias != root.parent
        and key.startswith(landing_key(str(session_alias / "tmp") + os.sep))
    )


def _mac_tmp_alias(root: Path, path: Path) -> Path | None:
    """Darwin realpath preserves spelling. Confirm candidate aliases on the actual volume."""
    if not get_platform().is_macos or not session_tmp_candidate(root, str(path)):
        return None
    candidate = Path(*path.parts[: len(root.parts)])
    return candidate if same_directory_entry(str(root), str(candidate)) else None


def is_session_tmp_parent(tmp_root: Path, physical_parent: str) -> bool:
    """Match the real parent without following a redirect of the session's tmp directory."""
    root = str(tmp_root)
    if (physical_parent + os.sep).startswith(root + os.sep):
        return True
    if get_platform().is_macos:
        return _mac_tmp_alias(tmp_root, Path(physical_parent)) is not None
    # realpath preserves a missing tail. Accept e.g. TMP on first write only
    # when that directory name really is case-insensitive in this session.
    return (
        os.name == "nt"
        and physical_parent.startswith(str(tmp_root.parent) + os.sep)
        and Path(physical_parent).is_relative_to(tmp_root)
        and directory_ignores_case(str(tmp_root.parent))
    )


def is_in_session_storage(root: Path, sessions_dir: Path) -> bool:
    """Check the pinned tmp path against session storage, even before the first write."""
    return root.is_relative_to(sessions_dir) or _mac_tmp_alias(sessions_dir, root) is not None


def shell_read_paths(root: Path | None, sessions_dir: Path) -> list[str]:
    """Only expose a link-free temporary directory inside session storage."""
    if root is None or not is_in_session_storage(root, sessions_dir):
        return []
    try:
        if root.is_dir():
            validate_link_free_parent(root / "file")
            if not root.is_mount():
                return [str(root)]
    except OSError:
        pass
    return []


@dataclass(frozen=True, slots=True)
class SessionTmpFile:
    root: Path
    path: Path
    signature: tuple[int, ...] | None

    @classmethod
    def capture(cls, root: Path, raw: str, cwd: str, *, session_alias: Path | None = None) -> SessionTmpFile | None:
        path = Path(resolve_workspace_path(raw, base_cwd=cwd))
        if session_alias is not None and session_tmp_candidate(session_alias / "tmp", str(path)):
            # Check the spelling supplied by the tool, including on case-sensitive Windows directories.
            prefix = Path(*path.parts[: len(session_alias.parts)])
            if str(prefix) == str(session_alias) or same_directory_entry(str(prefix), str(session_alias)):
                if str(real_path(session_alias)) != str(root.parent):
                    raise ValueError("Session temporary directory changed.")
                path = root.parent / path.relative_to(prefix)
        if not path.is_relative_to(root):
            alias = _mac_tmp_alias(root, path)
            if alias is None:
                return None
            root = alias
        relative = path.relative_to(root)
        if not relative.parts or ".." in Path(raw).parts:
            raise ValueError("Invalid session temporary file path.")
        if os.name == "nt" and any(os.path.isreserved(part) for part in relative.parts):
            raise ValueError("Reserved session temporary file name.")
        validate_link_free_parent(path)
        if os.name == "nt":
            # Windows can be case-sensitive per directory. Use the stored spelling
            # of existing parents, as file_write_target does, before trusting it.
            path = Path(os.path.realpath(path.parent, strict=os.path.ALLOW_MISSING)) / path.name
            if not is_session_tmp_parent(root, str(path.parent)):
                raise ValueError("Invalid session temporary file path.")
        for parent in path.parents:
            if parent == root.parent:
                break
            if parent.is_mount():
                raise ValueError("Session temporary files cannot cross mounts.")
        exists = baseline_file_exists(path)
        if exists is None:
            raise ValueError("Expected a regular, unlinked session temporary file.")
        return cls(root, path, file_signature(path.lstat()) if exists else None)

    def verify(self) -> None:
        if self.capture(self.root, str(self.path), str(self.root)) != self:
            raise ValueError("Session temporary file changed after approval.")

    @property
    def size(self) -> int:
        return self.signature[2] if self.signature else 0

    @contextmanager
    def open(self) -> Generator[BinaryIO]:
        with secure_open_owner_verified_binary(self.path) as source:
            if self.signature is None or not matches_file_signature(os.fstat(source.fileno()), self.signature):
                raise ValueError("Session temporary file changed after approval.")
            yield source

    def write(self, data: bytes, *, executable: bool = False) -> None:
        self.verify()
        parent = self.root.parent
        for part in self.path.parent.relative_to(parent).parts:
            parent /= part
            if not parent.is_dir():
                create_owner_only_directory(parent, parents=True, exist_ok=True)
        self.verify()
        atomic_write_owner_only_bytes(
            self.path, data, create_parents=False, create_only=self.signature is None, executable=executable
        )

    def delete(self) -> None:
        self.verify()
        if self.signature is None or not secure_unlink_owner_verified(self.path, expected_signature=self.signature):
            raise ValueError("Cannot remove this session temporary file.")
