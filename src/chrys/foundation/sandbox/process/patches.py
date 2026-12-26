# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Process-wide hooks that keep iCode working inside its own sandbox.

The main process can't read the private roots (home, volumes) beyond a small
allow list. Two hooks bridge the gap, both only active while a runtime is live:

**Reads** (``open``, ``io.open``, ``os.open``, ``os.listdir``, ``os.scandir``):

- In a *scope* (model-directed work: a tool call), a path inside the private
  roots is never opened directly — except iCode's own install and its session
  files — but through the scope's file helper, so the kernel checks it against
  that session's workspace and grants.
- Outside a scope, a direct read is tried first; if the kernel refuses it and
  the path lies in a workspace this process serves, the service helper opens it.

**Commands** (``subprocess.Popen``, which ``asyncio`` subprocesses use too):
every child is started as a stub whose real command the broker runs under the
current scope's profile (see ``runtime/stub.py``). A few fixed system utilities
that read nothing private run directly.
"""

from __future__ import annotations

import builtins
import contextvars
import errno as errno_mod
import io
import operator
import os
import stat as stat_mod
import sys
from pathlib import Path
from typing import Any, cast

from chrys.foundation.platform import files as platform_files
from chrys.foundation.sandbox.process import client as sandbox_client
from chrys.foundation.sandbox.process import policy, spawn
from chrys.foundation.sandbox.process.runtime import confine

_original_open = builtins.open
_original_io_open = io.open
_original_os_open = os.open
_original_listdir = os.listdir
_original_scandir = os.scandir
_original_getcwd = os.getcwd
_original_getcwdb = os.getcwdb
_original_chdir = os.chdir
_original_fchdir = getattr(os, "fchdir", None)
_original_mkdir = os.mkdir
_original_unlink = os.unlink
_original_remove = os.remove
_original_rmdir = os.rmdir
_original_replace = os.replace
_original_rename = os.rename
_original_symlink = os.symlink
_original_link = os.link
_original_exclusive_rename = platform_files._rename_file_no_replace
_original_truncate = os.truncate
_original_mkfifo = getattr(os, "mkfifo", None)
_original_mknod = getattr(os, "mknod", None)
_original_chmod = os.chmod
_original_chown = getattr(os, "chown", None)
_original_utime = os.utime
_installed = False
# Seatbelt refuses ``getcwd`` when the working directory lies in a denied
# region (the workspace usually does), so the process tracks it itself: it is
# recorded before confinement and kept current by the ``chdir`` hook.
# Empty before capture, [None] if the launch directory was already removed.
_cwd: list[str | None] = []


def _check_parent_walk(raw: str) -> None:
    """Validate the walk through the last .. before realpath can erase a missing or non-directory component."""
    if "/.." in raw:
        prefix, separator, _ = (raw + "/").rpartition("/../")
        if separator:
            os.stat(prefix + "/..")


def _resolve(file: Any) -> str | None:
    if isinstance(file, int):
        return None
    try:
        raw = os.fsdecode(os.fspath(file))
    except TypeError:
        return None
    if not raw:
        return None
    # File APIs receive literal names. Only configuration and user-facing
    # path parsers expand "~" to the home directory.
    _check_parent_walk(raw)
    return os.path.realpath(raw)


def _internal_paths(rt: sandbox_client.Runtime) -> list[str]:
    """iCode's own files that stay directly readable inside a scope.

    The install (packages, interpreter) and the session/sandbox state iCode
    writes itself — not the rest of the config directory, which holds API keys.
    """
    config = str(rt.config_dir)
    internal = [p for p in rt.main_allow if not confine.overlaps(p, config)]
    internal += [str(rt.sessions_dir), os.path.join(config, "sandbox")]
    return internal


_WRITE_BITS = os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND


def _route(path: str) -> tuple[str, policy.Scope | None]:
    """How to open *path*: ``direct``, ``scope`` (via its helper) or ``service-fallback``."""
    rt = sandbox_client.runtime()
    if rt is None or not rt.is_private(path):
        return "direct", None
    scope = sandbox_client.current_scope.get()
    if scope is not None:
        if any(confine.is_within(path, p) for p in _internal_paths(rt)):
            return "direct", None
        # Only the built-in resource reader can request this exact file. Compare
        # its catalog name with the resolved path and keep tool writes scoped.
        if path == sandbox_client.skill_resource_path.get():
            skills = confine.real(str(rt.config_dir / "skills"))
            if (
                skills != str(rt.config_dir)
                and confine.is_within(skills, str(rt.config_dir))
                and confine.is_within(path, skills)
                and not policy.is_protected(path, rt.settings.floor_extra)
            ):
                return "direct", None
        return "scope", scope
    return "service-fallback", None


def _own_state(rt: sandbox_client.Runtime) -> list[str]:
    """The folders iCode itself writes to during a tool call: the session and sandbox state."""
    config = str(rt.config_dir)
    return [str(rt.sessions_dir), os.path.join(config, "sandbox")]


def _lexical(path: Any) -> str | None:
    """*path* as named, made absolute without following any link."""
    if isinstance(path, int):
        return None
    name = os.fsdecode(os.fspath(path))
    if os.path.isabs(name):
        return os.path.normpath(name)
    try:
        return os.path.normpath(os.path.join(_patched_getcwd(), name))
    except OSError:  # the working directory is gone: the name says nothing about where it leads
        return None


def _writes_own_state(rt: sandbox_client.Runtime, resolved: str, given: str | None) -> bool:
    """Whether a change during a tool call is iCode writing its own state, so it may skip the helper.

    Both the name iCode used and where it leads must be in that state: a name in
    the workspace that leads there through a link is the model's write, not iCode's.
    Everything else iCode may read (git config, its install) is never written this way.
    """
    state = _own_state(rt)
    return (
        given is not None
        and any(confine.is_within(given, p) for p in state)
        and any(confine.is_within(resolved, p) for p in state)
    )


def _writing_for_a_tool(
    rt: sandbox_client.Runtime, path: str, flags: int, given: str | None = None
) -> policy.Scope | None:
    """The tool call's scope when this opens *path* to change it, unless iCode is writing its own state."""
    scope = sandbox_client.current_scope.get()
    if scope is None or not flags & _WRITE_BITS or _writes_own_state(rt, path, given):
        return None
    return scope


def _helper_fd(path: str, flags: int, mode: int = 0o666, given: str | None = None) -> int | None:
    """An fd for *path* (named *given*) through the right helper, or ``None`` to open directly."""
    route, scope = _route(path)
    rt = sandbox_client.runtime()
    if rt is None:
        return None
    if route == "direct":
        scope = _writing_for_a_tool(rt, path, flags, given)
        return None if scope is None else rt.open_scoped(scope, path, flags, mode)
    if route == "scope" and scope is not None:
        return rt.open_scoped(scope, path, flags, mode)
    return None


def _private_fallback(rt: sandbox_client.Runtime, path: str, *, writing: bool = False) -> bool:
    """Report kernel refusals for extra protected paths even outside private roots."""
    if rt.is_private(path):
        return True
    scope = sandbox_client.current_scope.get()
    if scope is not None and policy.extra_protects(path, rt.settings.floor_extra):
        rt.record_denial(path, scope.key, "", "protected", access="write" if writing else "read")
    return False


def _fallback_fd(path: str, flags: int, mode: int = 0o666, *, given: str | None = None) -> int | None:
    rt = sandbox_client.runtime()
    if rt is None or not _private_fallback(rt, path, writing=bool(flags & _WRITE_BITS)):
        return None
    if not flags & _WRITE_BITS:
        if sandbox_client.user_reading.get():
            return rt.open_user(path, flags=flags)
        if sandbox_client.is_workdir_config_path(path):
            # A prospective workspace still needs the one-off reader. Reloads
            # of an installed workspace can reuse its existing service helper.
            if sandbox_client.current_scope.get() is None and rt.service_covers(path):
                return rt.open_service(path, flags, mode)
            return rt.open_user(path, flags=flags)
    scope = sandbox_client.current_scope.get()
    if scope is not None:
        return rt.open_scoped(scope, path, flags, mode)
    if rt.service_covers(path, given=given):
        return rt.open_service(path, flags, mode)
    reader = sandbox_client.workspace_reader.get()
    return reader.read(path, flags) if reader is not None else None


def _open_file(path: str | bytes, flags: int) -> int:
    return _patched_os_open(path, flags, 0o666)


def _patched_open(file, mode="r", buffering=-1, encoding=None, errors=None, newline=None, closefd=True, opener=None):
    # Let CPython validate arguments before creating/truncating anything and
    # own the fd throughout stream construction, including cleanup on error.
    if opener is None and closefd and not isinstance(file, int):
        opener = _open_file
        if _alarm_installed:
            # io.open emits an audit event before calling the registered opener.
            with _alarm_busy.set(True):
                return _original_io_open(file, mode, buffering, encoding, errors, newline, closefd, opener)
    return _original_io_open(file, mode, buffering, encoding, errors, newline, closefd, opener)


def _dirfd_path(dir_fd: int) -> str | None:
    """The path an open directory fd refers to (``F_GETPATH`` / ``/proc``)."""
    try:
        if sys.platform == "darwin":
            import fcntl

            raw = fcntl.fcntl(dir_fd, 50, b"\0" * 1024)  # F_GETPATH
            return os.fsdecode(raw.split(b"\0", 1)[0]) or None
        return os.readlink(f"/proc/self/fd/{dir_fd}")
    except OSError:
        return None


def _file_int(value: Any) -> int:
    """Apply the OS API's integer conversion before serializing or masking a value."""
    number = operator.index(value)
    if not -(1 << 31) <= number < 1 << 31:
        raise OverflowError("Python int too large to convert to C int")
    return number


def _patched_os_open(path, flags, mode=0o777, *, dir_fd=None):
    path = os.fspath(path)
    flags, mode = _file_int(flags), _file_int(mode)
    if dir_fd is not None:
        dir_fd = _file_int(dir_fd)
    if dir_fd is not None and os.path.isabs(path):
        dir_fd = None  # the kernel ignores dir_fd for an absolute path: so does the check
    if dir_fd is None:
        resolved = _resolve(path)
    else:
        parent = _dirfd_path(dir_fd)
        resolved = confine.real(os.path.join(parent, os.fsdecode(path))) if parent else None
        if parent is None:
            _refuse_unplaceable_write(flags, os.fsdecode(path))
    if resolved is not None and dir_fd is None:
        _keep_flag_meaning(os.fsdecode(path), flags)
        fd = _helper_fd(resolved, flags, mode, given=_lexical(path))
        if fd is not None:
            return fd
    elif resolved is not None:
        # Relative to a folder already open: that folder, whatever its name says now, is where this lands.
        rt = sandbox_client.runtime()
        scope = None if rt is None else _writing_for_a_tool(rt, resolved, flags, given=resolved)
        if (
            rt is not None
            and scope is not None
            and not any(confine.is_within(resolved, p) for p in rt.write_set(scope))
        ):
            rt.record_denial(resolved, scope.key, "", "denied", access="write")
            raise sandbox_client.SandboxDenied(resolved, writing=True)
    try:
        return _original_os_open(path, flags, mode, dir_fd=dir_fd)
    except PermissionError:
        if resolved is None:
            raise
        if dir_fd is not None and parent is not None:
            given = os.path.join(parent, os.fsdecode(path))
            _check_parent_walk(given)
            _keep_flag_meaning(given, flags)
        fd = _fallback_fd(resolved, flags, mode, given=os.fsdecode(path))
        if fd is None:
            raise
        return fd


def _keep_flag_meaning(given: str | None, flags: int) -> None:
    """The helper opens the resolved path: refuse here what the flags would have refused on the name itself."""
    if given is None:
        return
    # realpath drops the directory requirement. Validate it on the original
    # name before an O_TRUNC or O_CREAT open can touch a regular file.
    if given.endswith((os.sep, "/.", "/..")):
        os.stat(given)
    if flags & getattr(os, "O_NOFOLLOW", 0) and os.path.islink(given):
        raise OSError(errno_mod.ELOOP, os.strerror(errno_mod.ELOOP), given)
    if flags & os.O_CREAT and flags & os.O_EXCL and os.path.lexists(given):
        raise FileExistsError(errno_mod.EEXIST, os.strerror(errno_mod.EEXIST), given)


def _refuse_unplaceable_write(flags: int, name: str) -> None:
    """A tool's write relative to a folder whose path can't be told: nothing says it lands inside, so it doesn't."""
    rt = sandbox_client.runtime()
    scope = sandbox_client.current_scope.get()
    if rt is not None and scope is not None and flags & _WRITE_BITS:
        rt.record_denial(name, scope.key, "", "denied", access="write")
        raise sandbox_client.SandboxDenied(name, writing=True)


def _refuse_change_outside(path: Any, *, dir_fd: int | None = None, follow: bool = True) -> None:
    """In a tool call, refuse a change (a link, a size, a mode, times) whose target is outside the write set.

    These have no file-helper operation: the write set is checked here, in
    this process. An open descriptor (an int) was checked when it was opened.
    """
    rt = sandbox_client.runtime()
    scope = sandbox_client.current_scope.get()
    if rt is None or scope is None or isinstance(path, int):
        return
    name = os.fsdecode(os.fspath(path))
    if dir_fd is not None and not os.path.isabs(name):
        parent = _dirfd_path(dir_fd)
        if parent is None:
            _refuse_unplaceable_write(_WRITE_BITS, name)
            return
        name = os.path.join(parent, name)
    named = _named(name)
    if named is None:
        return
    target = confine.real(named) if follow or named.endswith(os.sep) else named
    if _writes_own_state(rt, target, _lexical(name)):
        return
    if not any(confine.is_within(target, root) for root in rt.write_set(scope)):
        rt.record_denial(target, scope.key, "", "denied", access="write")
        raise sandbox_client.SandboxDenied(target, writing=True)


def check_entry_write(path: str) -> None:
    """Apply the ordinary entry-change policy without opening the path."""
    _refuse_change_outside(path, follow=False)


def _patched_link(src, dst, *, src_dir_fd=None, dst_dir_fd=None, follow_symlinks=True):
    _refuse_change_outside(dst, dir_fd=dst_dir_fd, follow=False)
    return _original_link(src, dst, src_dir_fd=src_dir_fd, dst_dir_fd=dst_dir_fd, follow_symlinks=follow_symlinks)


def _patched_exclusive_rename(source: str | Path, target: str | Path, *, dir_fd: int | None = None) -> None:
    # File creation can fall back from a hard link to a native exclusive
    # rename. Like os.replace, the latter changes both directory entries.
    _refuse_change_outside(source, dir_fd=dir_fd, follow=False)
    _refuse_change_outside(target, dir_fd=dir_fd, follow=False)
    _original_exclusive_rename(source, target, dir_fd=dir_fd)


def _patched_truncate(path, length):
    _refuse_change_outside(path)
    return _original_truncate(path, length)


def _patched_mkfifo(path, mode=0o666, *, dir_fd=None):
    _refuse_change_outside(path, dir_fd=dir_fd, follow=False)
    return cast(Any, _original_mkfifo)(path, mode, dir_fd=dir_fd)


def _patched_mknod(path, mode=0o600, device=0, *, dir_fd=None):
    _refuse_change_outside(path, dir_fd=dir_fd, follow=False)
    return cast(Any, _original_mknod)(path, mode, device, dir_fd=dir_fd)


def _patched_chmod(path, mode, *, dir_fd=None, follow_symlinks=True):
    _refuse_change_outside(path, dir_fd=dir_fd, follow=follow_symlinks)
    return _original_chmod(path, mode, dir_fd=dir_fd, follow_symlinks=follow_symlinks)


def _patched_chown(path, uid, gid, *, dir_fd=None, follow_symlinks=True):
    _refuse_change_outside(path, dir_fd=dir_fd, follow=follow_symlinks)
    return cast(Any, _original_chown)(path, uid, gid, dir_fd=dir_fd, follow_symlinks=follow_symlinks)


def _patched_utime(path, *args, dir_fd=None, follow_symlinks=True, **kwargs):
    _refuse_change_outside(path, dir_fd=dir_fd, follow=follow_symlinks)
    return _original_utime(path, *args, dir_fd=dir_fd, follow_symlinks=follow_symlinks, **kwargs)


def _tool_change_scope(*paths: Any) -> tuple[sandbox_client.Runtime, policy.Scope] | None:
    """Runtime and scope when a tool call is changing names, unless iCode is changing its own state."""
    rt = sandbox_client.runtime()
    scope = sandbox_client.current_scope.get()
    if rt is None or scope is None:
        return None
    for path in paths:
        named = _named(path)
        if named is not None and not _writes_own_state(rt, named, _lexical(path)):
            return rt, scope
    return None


def _named(path: Any) -> str | None:
    """*path* with its folder resolved and its own name kept: changing a link's name doesn't follow it."""
    if isinstance(path, int):
        return None
    raw = os.fsdecode(os.fspath(path))
    if not raw:
        raise FileNotFoundError(errno_mod.ENOENT, os.strerror(errno_mod.ENOENT), path)
    _check_parent_walk(raw)
    parent, name = os.path.split(raw.rstrip(os.sep))
    if not name:
        return os.sep
    if name in (".", ".."):
        # A directory reference cannot be renamed or removed as an entry.
        os.stat(raw)
        return os.path.join(os.path.realpath(raw), ".")
    entry = os.path.join(os.path.realpath(parent or "."), name)
    # Let the OS enforce the trailing slash's directory requirement.
    return entry + os.sep if raw.endswith(os.sep) else entry


def _refuse_relative_change(rt: sandbox_client.Runtime, scope: policy.Scope, dir_fd: int, path: Any) -> None:
    """A change relative to an open folder happens here; that folder is what the write set must hold."""
    parent = _dirfd_path(dir_fd)
    name = os.fsdecode(os.fspath(path))
    # These operations change a directory entry, including a symlink itself.
    target = _named(os.path.join(parent, name)) if parent else None
    if target is None:
        raise sandbox_client.SandboxDenied(name, writing=True)
    if not any(confine.is_within(target, root) for root in rt.write_set(scope)):
        rt.record_denial(target, scope.key, "", "denied", access="write")
        raise sandbox_client.SandboxDenied(target, writing=True)


def _patched_mkdir(path, mode=0o777, *, dir_fd=None):
    mode = _file_int(mode)
    held = (
        _tool_change_scope(path)
        if dir_fd is None
        else _tool_change_scope(os.path.join(_dirfd_path(dir_fd) or "/", os.fsdecode(path)))
    )
    if held is None:
        return _original_mkdir(path, mode, dir_fd=dir_fd)
    if dir_fd is not None:
        _refuse_relative_change(*held, dir_fd, path)
        return _original_mkdir(path, mode, dir_fd=dir_fd)
    return held[0].change_scoped(held[1], {"op": "mkdir", "path": _named(path), "mode": mode})


def _patched_unlink(path, *, dir_fd=None):
    held = (
        _tool_change_scope(path)
        if dir_fd is None
        else _tool_change_scope(os.path.join(_dirfd_path(dir_fd) or "/", os.fsdecode(path)))
    )
    if held is None:
        return _original_unlink(path, dir_fd=dir_fd)
    if dir_fd is not None:
        _refuse_relative_change(*held, dir_fd, path)
        return _original_unlink(path, dir_fd=dir_fd)
    return held[0].change_scoped(held[1], {"op": "unlink", "path": _named(path)})


def _patched_rmdir(path, *, dir_fd=None):
    held = (
        _tool_change_scope(path)
        if dir_fd is None
        else _tool_change_scope(os.path.join(_dirfd_path(dir_fd) or "/", os.fsdecode(path)))
    )
    if held is None:
        return _original_rmdir(path, dir_fd=dir_fd)
    if dir_fd is not None:
        _refuse_relative_change(*held, dir_fd, path)
        return _original_rmdir(path, dir_fd=dir_fd)
    return held[0].change_scoped(held[1], {"op": "rmdir", "path": _named(path)})


def _patched_replace(src, dst, *, src_dir_fd=None, dst_dir_fd=None):
    if src_dir_fd is not None or dst_dir_fd is not None:
        held = _tool_change_scope(
            *(
                os.path.join(_dirfd_path(fd) or "/", os.fsdecode(p)) if fd is not None else p
                for p, fd in ((src, src_dir_fd), (dst, dst_dir_fd))
            )
        )
        if held is not None:
            for path, fd in ((src, src_dir_fd), (dst, dst_dir_fd)):
                if fd is not None:
                    _refuse_relative_change(*held, fd, path)
                elif not any(confine.is_within(_named(path) or "", r) for r in held[0].write_set(held[1])):
                    raise sandbox_client.SandboxDenied(_named(path) or "", writing=True)
        return _original_replace(src, dst, src_dir_fd=src_dir_fd, dst_dir_fd=dst_dir_fd)
    held = _tool_change_scope(src, dst)
    if held is None:
        return _original_replace(src, dst)
    return held[0].change_scoped(held[1], {"op": "rename", "path": _named(src), "dest": _named(dst)})


def _patched_symlink(src, dst, target_is_directory=False, *, dir_fd=None):
    held = _tool_change_scope(dst) if dir_fd is None else None
    if held is None:
        if dir_fd is not None:
            rt = sandbox_client.runtime()
            scope = sandbox_client.current_scope.get()
            if rt is not None and scope is not None:
                _refuse_relative_change(rt, scope, dir_fd, dst)
        return _original_symlink(src, dst, target_is_directory, dir_fd=dir_fd)
    target = os.fsdecode(src)
    if "\x00" in target:
        raise ValueError("embedded null byte")
    return held[0].change_scoped(held[1], {"op": "symlink", "path": _named(dst), "target": target})


def _dir_fd(path: str) -> int | None:
    route, scope = _route(path)
    rt = sandbox_client.runtime()
    if rt is not None and route == "scope" and scope is not None:
        return rt.opendir_scoped(scope, path)
    return None


def _fallback_dir_fd(path: str) -> int | None:
    rt = sandbox_client.runtime()
    if rt is None or not _private_fallback(rt, path):
        return None
    if rt.service_covers(path):
        return rt.opendir_service(path)
    reader = sandbox_client.workspace_reader.get()
    return reader.read(path, None) if reader is not None else None


def _patched_listdir(path="."):
    if path is None:
        path = "."
    if isinstance(path, int):
        return _original_listdir(path)
    path = os.fspath(path)
    resolved = _resolve(path)
    if resolved is not None:
        fd = _dir_fd(resolved)
        if fd is not None:
            try:
                names = _original_listdir(fd)
            finally:
                os.close(fd)
            return [os.fsencode(n) for n in names] if isinstance(path, bytes) else names
    try:
        return _original_listdir(path)
    except PermissionError:
        if resolved is None:
            raise
        fd = _fallback_dir_fd(resolved)
        if fd is None:
            raise
        try:
            names = _original_listdir(fd)
        finally:
            os.close(fd)
        return [os.fsencode(n) for n in names] if isinstance(path, bytes) else names


class _Entry:
    """A ``DirEntry`` stand-in for listings served through a helper fd."""

    __slots__ = ("name", "path")

    def __init__(self, name: str, prefix: str | bytes) -> None:
        if isinstance(prefix, bytes):
            self.name = os.fsencode(name)
            self.path = prefix + self.name
        else:
            self.name = name
            self.path = prefix + name

    def __fspath__(self):
        return self.path

    def __repr__(self) -> str:
        return f"<DirEntry {self.name!r}>"

    def stat(self, *, follow_symlinks: bool = True):
        return os.stat(self.path) if follow_symlinks else os.lstat(self.path)

    def inode(self) -> int:
        return os.lstat(self.path).st_ino

    def is_dir(self, *, follow_symlinks: bool = True) -> bool:
        try:
            return stat_mod.S_ISDIR(self.stat(follow_symlinks=follow_symlinks).st_mode)
        except OSError:
            return False

    def is_file(self, *, follow_symlinks: bool = True) -> bool:
        try:
            return stat_mod.S_ISREG(self.stat(follow_symlinks=follow_symlinks).st_mode)
        except OSError:
            return False

    def is_symlink(self) -> bool:
        try:
            return stat_mod.S_ISLNK(os.lstat(self.path).st_mode)
        except OSError:
            return False

    def is_junction(self) -> bool:
        return False


class _Listing:
    def __init__(self, fd: int, parent: str | bytes) -> None:
        # scandir duplicates its input fd on POSIX. Only use each native
        # entry's name, since the caller's fd closes before iteration.
        # Every entry is a basename. Build the common path prefix just once.
        self._prefix = os.path.join(parent, b"") if isinstance(parent, bytes) else os.path.join(parent, "")
        self._entries = _original_scandir(fd)

    def __iter__(self):
        return self

    def __next__(self):
        return _Entry(next(self._entries).name, self._prefix)

    def __enter__(self):
        return self

    def __exit__(self, *_exc) -> None:
        self.close()

    def close(self) -> None:
        self._entries.close()


def _listing_from_fd(fd: int, path: Any) -> _Listing:
    try:
        return _Listing(fd, path)
    finally:
        os.close(fd)


def _patched_scandir(path="."):
    if path is None:
        path = "."
    if isinstance(path, int):
        return _original_scandir(path)
    path = os.fspath(path)
    resolved = _resolve(path)
    if resolved is not None:
        fd = _dir_fd(resolved)
        if fd is not None:
            return _listing_from_fd(fd, path)
    try:
        return _original_scandir(path)
    except PermissionError:
        if resolved is None:
            raise
        fd = _fallback_dir_fd(resolved)
        if fd is None:
            raise
        return _listing_from_fd(fd, path)


def _patched_getcwd() -> str:
    try:
        return _original_getcwd()
    except PermissionError:
        if not _cwd:
            raise
        # Metadata stays visible in a denied region, so a deleted directory
        # still reports as missing — as the original does outside the sandbox.
        known = _cwd[0]
        if known is None or not os.path.isdir(known):
            raise FileNotFoundError(2, "No such file or directory") from None
        return known


def _patched_getcwdb() -> bytes:
    return os.fsencode(_patched_getcwd())


def _patched_fchdir(fd: Any) -> None:
    _patched_chdir(fd if isinstance(fd, int) else fd.fileno())


def _patched_chdir(path) -> None:
    # Change first, exactly as the original would (an absolute path works even
    # when the old directory is gone); work out the new name afterwards.
    previous = _cwd[0] if _cwd else None
    _original_chdir(path)
    try:
        _cwd[:] = [_original_getcwd()]
        return
    except PermissionError:
        pass  # the new directory lies in a denied region: track it ourselves
    if isinstance(path, int):
        # Never reuse a previous directory if the descriptor has no name.
        _cwd[:] = [_dirfd_path(path)]
        return
    raw = os.fsdecode(os.fspath(path))
    # Resolve the link before walking "..", just as chdir did. The input
    # to realpath must be absolute because getcwd itself needs this result.
    if os.path.isabs(raw) or previous is not None:
        _cwd[:] = [os.path.realpath(os.path.join(previous or "", raw))]


# -------------------------------------------------------------------- install


def remember_cwd() -> None:
    """Record the working directory; call before the process is confined."""
    try:
        _cwd[:] = [_original_getcwd()]
    except FileNotFoundError:
        # An absolute -C or named workspace can still be opened. Without
        # one, let the command produce its usual missing-directory error.
        _cwd[:] = [None]


_alarm_installed = False
_alarm_busy: contextvars.ContextVar[bool] = contextvars.ContextVar("sandbox_alarm_busy", default=False)


def _dev_alarm(event: str, args: tuple) -> None:
    """Development alarm: a scoped open of a private path that bypassed the hooks.

    io.open emits the event before invoking its opener. Ignore that initial
    event for our own callback. Keep reporting calls using an unpatched opener.
    """
    if event != "open" or _alarm_busy.get():
        return
    scope = sandbox_client.current_scope.get()
    target = args[0] if args else None
    if scope is None or not isinstance(target, (str, bytes)):
        return
    token = _alarm_busy.set(True)  # the checks below open files themselves
    try:
        path = _resolve(target)
        rt = sandbox_client.runtime()
        if path is None or rt is None or not rt.is_private(path):
            return
        if any(confine.is_within(path, p) for p in _internal_paths(rt)) or rt.scope_covers(scope, path):
            return
        rt.audit("bypass_suspect", scope=scope.key, path=path)
    finally:
        _alarm_busy.reset(token)
    import logging
    import traceback

    logging.getLogger(__name__).warning(
        "sandbox: %s was opened by path inside a tool call, bypassing the read hooks:\n%s",
        path,
        "".join(traceback.format_stack(limit=8)),
    )


def install() -> None:
    """Install every hook (idempotent). Only call once a runtime is live.

    ``CHRYS_FILE_SANDBOX_DEV_ALARM=1`` adds :func:`_dev_alarm` (development and tests).
    """
    global _installed, _alarm_installed
    if _installed:
        return
    _installed = True
    if not _alarm_installed and os.environ.get("CHRYS_FILE_SANDBOX_DEV_ALARM") == "1":
        sys.addaudithook(_dev_alarm)
        _alarm_installed = True
    if not _cwd:
        remember_cwd()
    os.getcwd = _patched_getcwd  # ty: ignore[invalid-assignment]
    os.getcwdb = _patched_getcwdb  # ty: ignore[invalid-assignment]
    os.chdir = _patched_chdir  # ty: ignore[invalid-assignment]
    if _original_fchdir is not None:
        cast(Any, os).fchdir = _patched_fchdir
    builtins.open = _patched_open  # ty: ignore[invalid-assignment]
    io.open = _patched_open  # ty: ignore[invalid-assignment]
    os.open = _patched_os_open  # ty: ignore[invalid-assignment]
    os.listdir = _patched_listdir  # ty: ignore[invalid-assignment]
    os.scandir = _patched_scandir  # ty: ignore[invalid-assignment]
    os.mkdir = _patched_mkdir  # ty: ignore[invalid-assignment]
    os.unlink = _patched_unlink  # ty: ignore[invalid-assignment]
    os.remove = _patched_unlink  # ty: ignore[invalid-assignment]
    os.rmdir = _patched_rmdir  # ty: ignore[invalid-assignment]
    os.replace = _patched_replace  # ty: ignore[invalid-assignment]
    os.rename = _patched_replace  # ty: ignore[invalid-assignment]
    os.symlink = _patched_symlink  # ty: ignore[invalid-assignment]
    platform_files._rename_file_no_replace = _patched_exclusive_rename  # ty: ignore[invalid-assignment]
    os.link = _patched_link  # ty: ignore[invalid-assignment]
    os.truncate = _patched_truncate  # ty: ignore[invalid-assignment]
    if sys.platform != "win32" and _original_mkfifo is not None:
        cast(Any, os).mkfifo = _patched_mkfifo
    if sys.platform != "win32" and _original_mknod is not None:
        cast(Any, os).mknod = _patched_mknod
    os.chmod = _patched_chmod  # ty: ignore[invalid-assignment]
    if sys.platform != "win32" and _original_chown is not None:
        cast(Any, os).chown = _patched_chown
    os.utime = _patched_utime  # ty: ignore[invalid-assignment]
    spawn.install()


def uninstall() -> None:
    """Restore the originals (tests only)."""
    global _installed
    _installed = False
    builtins.open = _original_open
    io.open = _original_io_open
    os.open = _original_os_open
    os.listdir = _original_listdir
    os.scandir = _original_scandir
    spawn.uninstall()
    os.getcwd = _original_getcwd
    os.getcwdb = _original_getcwdb
    os.chdir = _original_chdir
    if _original_fchdir is not None:
        cast(Any, os).fchdir = _original_fchdir
    os.mkdir = _original_mkdir
    os.unlink = _original_unlink
    os.remove = _original_remove
    os.rmdir = _original_rmdir
    os.replace = _original_replace
    os.rename = _original_rename
    os.symlink = _original_symlink
    platform_files._rename_file_no_replace = _original_exclusive_rename
    os.link = _original_link
    os.truncate = _original_truncate
    if sys.platform != "win32" and _original_mkfifo is not None:
        os.mkfifo = _original_mkfifo
    if sys.platform != "win32" and _original_mknod is not None:
        os.mknod = _original_mknod
    os.chmod = _original_chmod
    if sys.platform != "win32" and _original_chown is not None:
        os.chown = _original_chown
    os.utime = _original_utime
