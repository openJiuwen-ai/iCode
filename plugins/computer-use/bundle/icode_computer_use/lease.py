# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Cross-process kernel-backed desktop lease stored in a private owner-only user directory."""

from __future__ import annotations

import contextlib
import json
import os
import stat
import sys
import time
from pathlib import Path
from typing import Any, cast

from .protocol import ComputerError

_WIN_LOCK_OFFSET = 4096


def _lock_fd_nonblocking(fd: int) -> bool:
    """Acquire an OS-kernel exclusive non-blocking lock on *fd* (auto-released by kernel on crash)."""
    if sys.platform == "win32":
        import msvcrt

        try:
            os.lseek(fd, _WIN_LOCK_OFFSET, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
            return True
        except OSError:
            return False
    import fcntl

    try:
        cast(Any, fcntl).flock(fd, cast(Any, fcntl).LOCK_EX | cast(Any, fcntl).LOCK_NB)
        return True
    except OSError:
        return False


def _unlock_fd(fd: int) -> None:
    if sys.platform == "win32":
        import msvcrt

        with contextlib.suppress(OSError):
            os.lseek(fd, _WIN_LOCK_OFFSET, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
        return
    import fcntl

    with contextlib.suppress(OSError):
        cast(Any, fcntl).flock(fd, cast(Any, fcntl).LOCK_UN)


def default_private_lease_dir() -> Path:
    """Return a per-user private directory for the desktop lease (never shared ``/tmp``)."""
    if sys.platform == "win32":
        local_app = os.environ.get("LOCALAPPDATA", "").strip()
        base = Path(local_app) if local_app else Path.home() / "AppData" / "Local"
        return base / "chrys" / "computer-use-lease"
    xdg_runtime = os.environ.get("XDG_RUNTIME_DIR", "").strip()
    if xdg_runtime:
        candidate = Path(xdg_runtime)
        with contextlib.suppress(OSError):
            st = candidate.lstat()
            if stat.S_ISDIR(st.st_mode) and not stat.S_ISLNK(st.st_mode) and st.st_uid == os.getuid():
                return candidate / "chrys-cua-lease"
    return Path.home() / ".chrys" / "computer-use-lease"


def _ensure_private_dir(directory: Path) -> None:
    """Create *directory* owner-only and reject symlinks, junctions, or group/world-writable directories on POSIX."""
    if directory.is_symlink() or directory.is_junction():
        raise ComputerError(
            "permission_denied", f"Desktop lease directory {directory} must not be a symlink or junction."
        )
    try:
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        st = directory.lstat()
    except OSError as exc:
        raise ComputerError(
            "permission_denied", f"Failed to prepare desktop lease directory {directory}: {exc}"
        ) from exc
    if directory.is_junction() or stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        raise ComputerError("permission_denied", f"Desktop lease path {directory} is not a real directory.")
    if sys.platform != "win32":
        uid = os.getuid()
        if st.st_uid != uid:
            raise ComputerError(
                "permission_denied", f"Desktop lease directory {directory} is not owned by current user."
            )
        if st.st_mode & 0o077:
            with contextlib.suppress(OSError):
                os.chmod(directory, 0o700)
            st2 = directory.lstat()
            if st2.st_mode & 0o077:
                raise ComputerError("permission_denied", f"Desktop lease directory {directory} has unsafe permissions.")


class DesktopLease:
    """Kernel-backed cross-process desktop lease in a private user directory.

    Scope: advisory singleton coordination among cooperative iCode processes under the same OS user
    account on one interactive desktop (not a defense against hostile same-user processes or RDP
    multi-session virtualization). POSIX enforces ``O_NOFOLLOW``, UID ownership, and ``0o700`` mode;
    Windows uses a user-private ``%LOCALAPPDATA%`` directory with symlink/reparse rejection and
    ``msvcrt.locking``.
    """

    def __init__(self, directory: Path) -> None:
        self._dir = directory
        self._path = directory / "desktop.lease.lock"
        self._fd: int | None = None

    @property
    def held(self) -> bool:
        return self._fd is not None

    @property
    def path(self) -> Path:
        return self._path

    def acquire(self, owner_label: str) -> None:
        if self._fd is not None:
            return
        _ensure_private_dir(self._dir)
        if self._path.is_symlink() or self._path.is_junction():
            raise ComputerError(
                "permission_denied", f"Desktop lease path {self._path} must not be a symlink or junction."
            )
        flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0)
        try:
            fd = os.open(str(self._path), flags, 0o600)
        except OSError as exc:
            raise ComputerError("permission_denied", f"Failed to open desktop lease file safely: {exc}") from exc
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                raise ComputerError("permission_denied", "Desktop lease path is not a regular file.")
            if sys.platform != "win32" and st.st_uid != os.getuid():
                raise ComputerError("permission_denied", "Desktop lease file is not owned by the current user.")
            if not _lock_fd_nonblocking(fd):
                holder = self._read_holder()
                pid_info = f" (pid={holder.get('pid')})" if holder else ""
                raise ComputerError(
                    "lease_busy",
                    f"Another live process currently holds the desktop automation lease{pid_info}.",
                )
        except BaseException:
            with contextlib.suppress(OSError):
                os.close(fd)
            raise
        payload = json.dumps({"pid": os.getpid(), "owner": owner_label, "acquired_at": time.time()}).encode("utf-8")
        try:
            os.ftruncate(fd, 0)
            os.lseek(fd, 0, os.SEEK_SET)
            os.write(fd, payload)
        except OSError:
            pass
        self._fd = fd

    def _read_holder(self) -> dict[str, Any] | None:
        try:
            data = json.loads(self._path.read_text(encoding="utf-8"))
        except OSError, json.JSONDecodeError, UnicodeDecodeError:
            return None
        return data if isinstance(data, dict) else None

    def release(self) -> None:
        fd = self._fd
        if fd is None:
            return
        self._fd = None
        _unlock_fd(fd)
        with contextlib.suppress(OSError):
            os.close(fd)


__all__ = ["DesktopLease", "default_private_lease_dir"]
