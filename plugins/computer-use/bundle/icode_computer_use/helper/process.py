# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Cross-platform native helper subprocess ownership, console isolation, discovery, and whole-tree kill.

Windows spawns suspended with ``JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`` before resuming (never
``CREATE_NO_WINDOW`` so the host TUI console is never corrupted). Linux uses ``PR_SET_PDEATHSIG``
and ignores unreaped zombies when probing group liveness; macOS attaches a pipe watchdog.
Scope: Job Objects are the primary Windows containment path (``taskkill``/rundown probes are best-effort
degraded fallbacks); ``alive`` is a non-blocking point-in-time probe, not a synchronous OS exit barrier.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import io
import logging
import os
import shutil
import subprocess
import sys
import threading
import time
from collections.abc import Generator, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import IO, Any, BinaryIO, Final

from ..policy import scrub_child_env
from ..protocol import ComputerError
from ._posix import (
    get_linux_prctl as _get_linux_prctl,
)
from ._posix import (
    posix_group_alive as _posix_group_alive,
)
from ._posix import (
    posix_kill_group as _posix_kill_group,
)
from ._posix import (
    preexec_pdeathsig as _preexec_pdeathsig,
)
from ._posix import (
    start_macos_watchdog as _start_macos_watchdog,
)
from ._win32 import (
    terminate_windows as _terminate_windows,
)
from ._win32 import (
    win_assign_to_job as _win_assign_to_job,
)
from ._win32 import (
    win_close_handle as _win_close_handle,
)
from ._win32 import (
    win_create_kill_job as _win_create_kill_job,
)
from ._win32 import (
    win_handle_alive as _win_handle_alive,
)
from ._win32 import (
    win_job_alive as _win_job_alive,
)
from ._win32 import (
    win_job_pids as _win_job_pids,
)
from ._win32 import (
    win_open_sync_handles as _win_open_sync_handles,
)
from ._win32 import (
    win_pid_alive as _win_pid_alive,
)
from ._win32 import (
    win_resume_main_thread as _win_resume_main_thread,
)
from ._win32 import (
    windows_hidden_kwargs,
    windows_system_exe,
)

logger = logging.getLogger(__name__)

_CREATE_SUSPENDED: Final = 0x00000004
_CREATE_NEW_PROCESS_GROUP: Final = 0x00000200
_KILL_TIMEOUT: Final = 5.0
_GRACEFUL_CLOSE_TIMEOUT: Final = 3.0


def which_trusted(name: str) -> str | None:
    """Resolve *name* on PATH without Windows CWD or ``PATHEXT`` (``.cmd``/``.bat``) hijacking."""
    if os.name != "nt":
        return shutil.which(name)
    exe_name = f"{name.removesuffix('.exe')}.exe"
    for entry in os.environ.get("PATH", "").split(os.pathsep):
        cleaned = entry.strip().strip('"')
        if not cleaned or not os.path.isabs(cleaned):
            continue
        candidate = Path(cleaned) / exe_name
        if candidate.is_file():
            return str(candidate)
    return None


def default_user_helper_dir() -> Path:
    """User-private bin directory where ``icode-cua-setup`` installs the standalone native helper."""
    if sys.platform == "win32":
        local_app = os.environ.get("LOCALAPPDATA", "").strip()
        base = Path(local_app) if local_app else Path.home() / "AppData" / "Local"
        return base / "chrys" / "bin"
    return Path.home() / ".chrys" / "bin"


def discover_helper(configured_path: str = "") -> Path | None:
    """Return exactly the binary selected by the diagnostic command."""
    return locate_helper(configured_path)[0]


def resolve_helper_argv(helper_argv: Sequence[str] | None, configured_path: str = "") -> list[str]:
    if helper_argv is not None:
        return list(helper_argv)
    binary = discover_helper(configured_path)
    if binary is None:
        raise ComputerError(
            "unavailable",
            "Native CUA helper binary ('icode-cua-helper') not found. Run 'icode-cua-setup --build', "
            "'icode-cua-setup --install-from <path-or-https-url> --sha256 <hex>', or set ICODE_CUA_HELPER.",
        )
    return [str(binary)]


def locate_helper(configured_path: str = "") -> tuple[Path | None, str]:
    """Report why this binary won. A broken explicit override never falls back."""
    if configured_path:
        candidate = Path(configured_path).expanduser()
        return (candidate if candidate.is_file() else None), "ICODE_CUA_HELPER"
    exe_name = "icode-cua-helper.exe" if sys.platform == "win32" else "icode-cua-helper"
    pkg_dir = Path(__file__).resolve().parents[1]
    ext_root = Path(__file__).resolve().parents[3]
    candidates = [
        (default_user_helper_dir() / exe_name, "user"),
        (pkg_dir / "bin" / exe_name, "bundled"),
        (ext_root / "native" / "cua-helper" / "target" / "release" / exe_name, "release"),
        (ext_root / "native" / "cua-helper" / "target" / "debug" / exe_name, "debug"),
    ]
    for path, source in candidates:
        if path.is_file():
            return path, source
    found = which_trusted("icode-cua-helper")
    return (Path(found) if found else None), "trusted PATH"


def pid_alive(pid: int) -> bool:
    """Whether *pid* currently refers to a live OS process without spawning anything."""
    if pid <= 0:
        return False
    if sys.platform == "win32":
        return _win_pid_alive(pid)
    try:
        os.kill(pid, 0)
    except PermissionError:
        return True
    except OSError:
        return False
    return True


def _wait_popen_bounded(popen: subprocess.Popen[Any], timeout: float) -> bool:
    try:
        popen.wait(timeout=max(0.0, timeout))
        return True
    except subprocess.TimeoutExpired:
        return False


@dataclass
class ChildProcess:
    """Ownership wrapper around one native helper ``Popen`` speaking JSONL on stdin/stdout."""

    pid: int
    start_time: float
    _popen: subprocess.Popen[bytes] = field(compare=False, repr=False)
    _job: int | None = field(default=None, compare=False, repr=False)
    _job_users: int = field(default=0, compare=False, repr=False)
    _job_close_pending: bool = field(default=False, compare=False, repr=False)
    _exited: bool = field(default=False, compare=False, repr=False)
    _watchdog_fd: int | None = field(default=None, compare=False, repr=False)
    _watchdog_proc: subprocess.Popen[Any] | None = field(default=None, compare=False, repr=False)
    _win_rundown_handles: list[int] = field(default_factory=list, compare=False, repr=False)
    _win_rundown_polling: bool = field(default=False, compare=False, repr=False)
    _win_rundown_captured: bool = field(default=False, compare=False, repr=False)
    _win_job_query_failures: int = field(default=0, compare=False, repr=False)
    _lock: threading.Lock = field(default_factory=threading.Lock, compare=False, repr=False)

    def __post_init__(self) -> None:
        # Keep control writes unbuffered. FileIO.readline otherwise reads a large JSONL reply byte by byte.
        if isinstance(raw := self._popen.stdout, io.FileIO):
            self._popen.stdout = io.BufferedReader(raw, buffer_size=64 * 1024)

    @property
    def stdin(self) -> IO[bytes]:
        if self._popen.stdin is None:
            raise ComputerError("unavailable", "Helper stdin pipe is not available.")
        return self._popen.stdin

    @property
    def stdout(self) -> IO[bytes]:
        if self._popen.stdout is None:
            raise ComputerError("unavailable", "Helper stdout pipe is not available.")
        return self._popen.stdout

    def _poll_win_rundown_handles(self) -> bool:
        with self._lock:
            if self._exited:
                return False
            if self._win_rundown_polling:
                # Another thread is probing rundown handles; conservatively stay alive without blocking.
                return True
            if not self._win_rundown_handles:
                return False
            self._win_rundown_polling = True
            handles = list(self._win_rundown_handles)
        dead: list[int] = []
        any_alive = False
        try:
            for handle in handles:
                if _win_handle_alive(handle):
                    any_alive = True
                else:
                    dead.append(handle)
        finally:
            to_close: list[int] = []
            with self._lock:
                self._win_rundown_polling = False
                if dead:
                    dead_set = set(dead)
                    kept: list[int] = []
                    for handle in self._win_rundown_handles:
                        if handle in dead_set:
                            to_close.append(handle)
                            dead_set.discard(handle)
                        else:
                            kept.append(handle)
                    self._win_rundown_handles = kept
                remaining = bool(self._win_rundown_handles)
            for handle in to_close:
                _win_close_handle(handle)
        return any_alive or remaining

    def _close_win_rundown_handles(self) -> None:
        with self._lock:
            handles = list(self._win_rundown_handles)
            self._win_rundown_handles.clear()
        for handle in handles:
            _win_close_handle(handle)

    def _tree_alive(self) -> bool:
        if sys.platform == "win32":
            if self._popen.poll() is None:
                return True
            with self._borrow_job() as job:
                if job is not None:
                    job_alive = _win_job_alive(job)
                    if job_alive is True:
                        with self._lock:
                            self._win_job_query_failures = 0
                        return True
                    if job_alive is None:
                        with self._lock:
                            self._win_job_query_failures += 1
                            fallback = self._win_rundown_captured and self._win_job_query_failures >= 3
                        if not fallback:
                            return True
            return self._poll_win_rundown_handles()
        return self._popen.poll() is None or _posix_group_alive(self.pid)

    @property
    def alive(self) -> bool:
        if self._exited:
            return False
        if self._tree_alive():
            return True
        self._mark_exited()
        return not self._exited

    def _mark_exited(self) -> None:
        with self._lock:
            if self._exited or self._win_rundown_polling or self._win_rundown_handles:
                return
            self._exited = True
        # Close stdin only here; stdout is closed by the driver after joining its reader thread.
        self._close_pipes(include_stdout=False)
        self._close_watchdog()
        self._close_win_rundown_handles()
        self._close_job()

    def _close_pipes(self, *, include_stdout: bool = True) -> None:
        if self._popen.stdin is not None:
            with contextlib.suppress(OSError, ValueError):
                self._popen.stdin.close()
        if include_stdout and self._popen.stdout is not None:
            with contextlib.suppress(OSError, ValueError):
                self._popen.stdout.close()

    def close_stdout(self) -> None:
        """Close stdout once the reader thread has exited (avoids Windows readline/close deadlock)."""
        if self._popen.stdout is not None:
            with contextlib.suppress(OSError, ValueError):
                self._popen.stdout.close()

    @contextlib.contextmanager
    def _borrow_job(self) -> Generator[int | None]:
        """Keep the Windows Job handle open for the full duration of a query or termination call."""
        with self._lock:
            if self._job is None or self._job_close_pending or self._exited:
                job = None
            else:
                self._job_users += 1
                job = self._job
        try:
            yield job
        finally:
            if job is not None:
                to_close: int | None = None
                with self._lock:
                    self._job_users -= 1
                    if self._job_close_pending and self._job_users == 0 and self._job is not None:
                        to_close = self._job
                        self._job = None
                if to_close is not None:
                    _win_close_handle(to_close)

    def _close_job(self) -> None:
        to_close: int | None = None
        with self._lock:
            self._job_close_pending = True
            if self._job_users == 0 and self._job is not None:
                to_close = self._job
                self._job = None
        if to_close is not None:
            _win_close_handle(to_close)

    def _close_watchdog(self) -> None:
        with self._lock:
            fd = self._watchdog_fd
            proc = self._watchdog_proc
            self._watchdog_fd = None
            self._watchdog_proc = None
        if fd is not None:
            with contextlib.suppress(OSError):
                os.write(fd, b"0")
            with contextlib.suppress(OSError):
                os.close(fd)
        if proc is not None:
            with contextlib.suppress(OSError, subprocess.SubprocessError):
                proc.wait(timeout=0.5)

    async def wait_for_exit(self, *, timeout: float = _GRACEFUL_CLOSE_TIMEOUT) -> bool:
        if not self.alive:
            return True
        deadline = time.monotonic() + max(0.0, timeout)
        if timeout > 0 and self._popen.poll() is None:
            try:
                await asyncio.to_thread(_wait_popen_bounded, self._popen, timeout)
            except RuntimeError:
                _wait_popen_bounded(self._popen, min(timeout, 0.5))
        while self.alive and time.monotonic() < deadline:
            await asyncio.sleep(0.03)
        return not self.alive

    def _wait_tree_bounded(self, timeout: float) -> bool:
        if not self._tree_alive():
            return True
        deadline = time.monotonic() + max(0.0, timeout)
        while time.monotonic() < deadline:
            if not self._tree_alive():
                return True
            time.sleep(0.03)
        return not self._tree_alive()

    def _kill_once(self) -> bool:
        # Never close stdin or stdout before killing the child: on Windows, closing a UCRT pipe fd
        # while a writer/reader thread is blocked in write()/readline() deadlocks on the fd lock.
        # Killing the process/Job breaks both pipes in the kernel first; _mark_exited() closes stdin.
        with self._lock:
            if self._exited:
                return False
        if sys.platform == "win32":
            with self._borrow_job() as job:
                if job is None:
                    with self._lock:
                        if self._exited or (self._popen.poll() is not None and not self._win_rundown_handles):
                            return False
                handles = _win_open_sync_handles(_win_job_pids(job))
                if handles:
                    discard = False
                    with self._lock:
                        if self._exited:
                            discard = True
                        else:
                            existing = set(self._win_rundown_handles)
                            self._win_rundown_handles.extend(h for h in handles if h not in existing)
                            self._win_rundown_captured = True
                    if discard:
                        for handle in handles:
                            _win_close_handle(handle)
                _terminate_windows(self.pid, job)
        else:
            if not self._tree_alive():
                return False
            _posix_kill_group(self.pid)
        return True

    def terminate_tree_sync(self, *, timeout: float = _KILL_TIMEOUT) -> bool:
        if not self.alive:
            return False
        attempted = False
        try:
            attempted = self._kill_once()
            if not attempted:
                return False
            if not _wait_popen_bounded(self._popen, timeout):
                with contextlib.suppress(OSError):
                    self._popen.kill()
                _wait_popen_bounded(self._popen, 0.5)
            if not self._wait_tree_bounded(min(timeout, 2.0)):
                self._kill_once()
                self._wait_tree_bounded(0.5)
        except Exception:
            logger.exception("Failed to terminate CUA helper process tree (pid=%d)", self.pid)
        finally:
            if not self._tree_alive():
                self._mark_exited()
        return attempted

    async def terminate_tree(self, *, timeout: float = _KILL_TIMEOUT) -> bool:
        if not self.alive:
            return False
        attempted = False
        try:
            attempted = await asyncio.to_thread(self._kill_once)
            if not attempted:
                return False
            if not await asyncio.to_thread(_wait_popen_bounded, self._popen, timeout):
                with contextlib.suppress(OSError):
                    self._popen.kill()
                await asyncio.to_thread(_wait_popen_bounded, self._popen, 0.5)
            if not await asyncio.to_thread(self._wait_tree_bounded, min(timeout, 2.0)):
                await asyncio.to_thread(self._kill_once)
                await asyncio.to_thread(self._wait_tree_bounded, 0.5)
        except RuntimeError:
            return self.terminate_tree_sync(timeout=min(timeout, 1.5))
        except Exception:
            logger.exception("Failed to terminate CUA helper process tree (pid=%d)", self.pid)
        finally:
            if not self._tree_alive():
                self._mark_exited()
        return attempted


def _close_popen_pipes(popen: subprocess.Popen[bytes]) -> None:
    for pipe in (popen.stdin, popen.stdout):
        if pipe is not None:
            with contextlib.suppress(OSError, ValueError):
                pipe.close()


def _spawn_windows(argv: list[str], log_file: BinaryIO) -> ChildProcess:
    hidden = windows_hidden_kwargs()
    creationflags = _CREATE_SUSPENDED | _CREATE_NEW_PROCESS_GROUP | int(hidden.get("creationflags", 0))
    startupinfo = hidden.get("startupinfo")
    popen = subprocess.Popen(
        argv,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=log_file,
        bufsize=0,
        close_fds=True,
        env=scrub_child_env(),
        creationflags=creationflags,
        startupinfo=startupinfo,
    )
    job: int | None = None
    try:
        job = _win_create_kill_job()
        if job is None:
            raise ComputerError("unavailable", f"Failed to create Windows Job object for helper (pid={popen.pid}).")
        if not _win_assign_to_job(job, popen.pid):
            raise ComputerError("unavailable", f"Failed to assign helper (pid={popen.pid}) to Windows Job object.")
        if not _win_resume_main_thread(popen.pid):
            raise ComputerError("unavailable", f"Failed to resume suspended helper main thread (pid={popen.pid}).")
        return ChildProcess(pid=popen.pid, start_time=time.time(), _popen=popen, _job=job)
    except BaseException:
        with contextlib.suppress(Exception):
            _terminate_windows(popen.pid, job)
        with contextlib.suppress(OSError):
            popen.kill()
        _wait_popen_bounded(popen, 2.0)
        _close_popen_pipes(popen)
        if job is not None:
            with contextlib.suppress(Exception):
                _win_close_handle(job)
        raise


def _spawn_posix(argv: list[str], log_file: BinaryIO) -> ChildProcess:
    preexec = None
    if sys.platform.startswith("linux"):
        _get_linux_prctl()
        parent_pid = os.getpid()

        def _child_setup() -> None:
            _preexec_pdeathsig(parent_pid)

        preexec = _child_setup
    popen = subprocess.Popen(
        argv,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=log_file,
        bufsize=0,
        close_fds=True,
        env=scrub_child_env(),
        start_new_session=True,
        preexec_fn=preexec,  # noqa: PLW1509
    )
    watchdog: tuple[int, subprocess.Popen[Any]] | None = None
    if sys.platform == "darwin":
        watchdog = _start_macos_watchdog(popen.pid)
        if watchdog is None:
            _posix_kill_group(popen.pid)
            _wait_popen_bounded(popen, 2.0)
            _close_popen_pipes(popen)
            raise ComputerError("unavailable", f"Failed to start macOS watchdog for CUA helper (pid={popen.pid}).")
    return ChildProcess(
        pid=popen.pid,
        start_time=time.time(),
        _popen=popen,
        _watchdog_fd=watchdog[0] if watchdog is not None else None,
        _watchdog_proc=watchdog[1] if watchdog is not None else None,
    )


def spawn_helper(argv: list[str], *, log_path: Path) -> ChildProcess:
    """Spawn the native helper with piped stdin/stdout (JSONL RPC) and stderr redirected to *log_path*."""
    log_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        if logger.isEnabledFor(logging.DEBUG):
            with contextlib.suppress(OSError), Path(argv[0]).open("rb") as binary:
                digest = hashlib.file_digest(binary, "sha256").hexdigest()
                logger.debug("CUA helper=%s sha256=%s", Path(argv[0]).resolve(), digest)
        with open(log_path, "ab", buffering=0) as log_file:
            if sys.platform == "win32":
                return _spawn_windows(argv, log_file)
            return _spawn_posix(argv, log_file)
    except OSError as exc:
        raise ComputerError("unavailable", f"Failed to launch CUA helper ({argv[0]}): {exc}") from exc


__all__ = [
    "ChildProcess",
    "default_user_helper_dir",
    "discover_helper",
    "locate_helper",
    "pid_alive",
    "spawn_helper",
    "which_trusted",
    "windows_hidden_kwargs",
    "windows_system_exe",
]
