# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Cross-platform native helper subprocess ownership, console isolation, discovery, and whole-tree kill.

Windows spawns suspended with ``JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`` before resuming (never
``CREATE_NO_WINDOW`` so the host TUI console is never corrupted). Linux uses ``PR_SET_PDEATHSIG``
and ignores unreaped zombies when probing group liveness; macOS attaches a pipe watchdog.
"""

from __future__ import annotations

import asyncio
import contextlib
import ctypes
import hashlib
import io
import logging
import os
import shutil
import subprocess
import sys
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import IO, Any, BinaryIO, Final, cast

from ..policy import scrub_child_env
from ..protocol import ComputerError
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
_PR_SET_PDEATHSIG: Final = 1
_SIGKILL: Final = 9
_KILL_TIMEOUT: Final = 5.0
_GRACEFUL_CLOSE_TIMEOUT: Final = 3.0

_LINUX_PRCTL: Any | None = None
_LINUX_PRCTL_PROBED = False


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


def _linux_proc_group_has_live_member(pgid: int, proc_root: Path = Path("/proc")) -> bool | None:
    try:
        entries = list(proc_root.iterdir())
    except OSError:
        return None
    for entry in entries:
        if not entry.name.isdigit():
            continue
        try:
            raw = (entry / "stat").read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        rparen = raw.rfind(")")
        if rparen < 0:
            continue
        fields = raw[rparen + 1 :].split()
        if len(fields) < 3:
            continue
        state = fields[0]
        try:
            member_pgid = int(fields[2])
        except ValueError:
            continue
        if member_pgid == pgid and state not in {"Z", "X", "x"}:
            return True
    return False


def _posix_group_alive(pid: int) -> bool:
    if sys.platform == "win32" or pid <= 0:
        return False
    killpg = getattr(os, "killpg", None)
    if killpg is None:
        return False
    try:
        killpg(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    if sys.platform.startswith("linux"):
        live = _linux_proc_group_has_live_member(pid)
        if live is not None:
            return live
    return True


def _posix_kill_group(pid: int) -> None:
    posix_os = cast(Any, os)
    pgid = pid
    with contextlib.suppress(OSError):
        pgid = int(posix_os.getpgid(pid))
    with contextlib.suppress(OSError):
        posix_os.killpg(pgid, _SIGKILL)
    with contextlib.suppress(OSError):
        os.kill(pid, _SIGKILL)


def _get_linux_prctl() -> Any | None:
    global _LINUX_PRCTL, _LINUX_PRCTL_PROBED
    if _LINUX_PRCTL_PROBED:
        return _LINUX_PRCTL
    _LINUX_PRCTL_PROBED = True
    if not sys.platform.startswith("linux"):
        return None
    try:
        _LINUX_PRCTL = ctypes.CDLL(None, use_errno=True).prctl
    except OSError:
        _LINUX_PRCTL = None
    return _LINUX_PRCTL


def _preexec_pdeathsig(parent_pid: int) -> None:  # pragma: no cover
    if not sys.platform.startswith("linux"):
        return
    prctl = _LINUX_PRCTL
    if prctl is None:
        return
    try:
        prctl(_PR_SET_PDEATHSIG, _SIGKILL, 0, 0, 0)
    except OSError:
        return
    if os.getppid() != parent_pid:
        os._exit(1)


def _start_macos_watchdog(child_pid: int) -> tuple[int, subprocess.Popen[Any]] | None:  # pragma: no cover
    if sys.platform != "darwin":
        return None
    read_fd: int | None = None
    write_fd: int | None = None
    try:
        read_fd, write_fd = os.pipe()
        script = (
            "import os, signal, sys\n"
            "data = b''\n"
            "try:\n    data = os.read(int(sys.argv[1]), 1)\n"
            "except OSError:\n    pass\n"
            "if data == b'0':\n    sys.exit(0)\n"
            "try:\n    os.killpg(int(sys.argv[2]), signal.SIGKILL)\n"
            "except OSError:\n    pass\n"
        )
        proc = subprocess.Popen(
            [sys.executable, "-c", script, str(read_fd), str(int(child_pid))],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            pass_fds=(read_fd,),
            start_new_session=True,
        )
        os.close(read_fd)
        read_fd = None
        return write_fd, proc
    except OSError:
        if read_fd is not None:
            with contextlib.suppress(OSError):
                os.close(read_fd)
        if write_fd is not None:
            with contextlib.suppress(OSError):
                os.close(write_fd)
        return None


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
    _exited: bool = field(default=False, compare=False, repr=False)
    _watchdog_fd: int | None = field(default=None, compare=False, repr=False)
    _watchdog_proc: subprocess.Popen[Any] | None = field(default=None, compare=False, repr=False)
    _win_rundown_handles: list[int] = field(default_factory=list, compare=False, repr=False)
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
            handles = list(self._win_rundown_handles)
            self._win_rundown_handles.clear()
        still_open: list[int] = []
        for handle in handles:
            if _win_handle_alive(handle):
                still_open.append(handle)
            else:
                _win_close_handle(handle)
        if still_open:
            with self._lock:
                self._win_rundown_handles.extend(still_open)
            return True
        return False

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
            job = self._take_job()
            if job is not None:
                job_alive = _win_job_alive(job)
                if job_alive is True:
                    self._win_job_query_failures = 0
                    return True
                if job_alive is None:
                    self._win_job_query_failures += 1
                    if not (self._win_rundown_captured and self._win_job_query_failures >= 3):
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
        return False

    def _mark_exited(self) -> None:
        with self._lock:
            if self._exited:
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

    def _take_job(self) -> int | None:
        with self._lock:
            return self._job

    def _close_job(self) -> None:
        with self._lock:
            job = self._job
            self._job = None
        if job is not None:
            _win_close_handle(job)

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

    def _kill_once(self) -> None:
        # Close stdin first to signal EOF, but NEVER close stdout before killing the child:
        # on Windows, closing stdout while the reader thread is inside stdout.readline() deadlocks!
        if self._popen.stdin is not None:
            with contextlib.suppress(OSError, ValueError):
                self._popen.stdin.close()
        if sys.platform == "win32":
            job = self._take_job()
            handles = _win_open_sync_handles(_win_job_pids(job))
            if handles:
                with self._lock:
                    self._win_rundown_handles.extend(handles)
                    self._win_rundown_captured = True
            _terminate_windows(self.pid, job)
        else:
            _posix_kill_group(self.pid)

    def terminate_tree_sync(self, *, timeout: float = _KILL_TIMEOUT) -> None:
        if not self.alive:
            return
        try:
            self._kill_once()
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

    async def terminate_tree(self, *, timeout: float = _KILL_TIMEOUT) -> None:
        if not self.alive:
            return
        try:
            await asyncio.to_thread(self._kill_once)
            if not await asyncio.to_thread(_wait_popen_bounded, self._popen, timeout):
                with contextlib.suppress(OSError):
                    self._popen.kill()
                await asyncio.to_thread(_wait_popen_bounded, self._popen, 0.5)
            if not await asyncio.to_thread(self._wait_tree_bounded, min(timeout, 2.0)):
                await asyncio.to_thread(self._kill_once)
                await asyncio.to_thread(self._wait_tree_bounded, 0.5)
        except RuntimeError:
            self.terminate_tree_sync(timeout=min(timeout, 1.5))
            return
        except Exception:
            logger.exception("Failed to terminate CUA helper process tree (pid=%d)", self.pid)
        finally:
            if not self._tree_alive():
                self._mark_exited()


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
            for pipe in (popen.stdin, popen.stdout):
                if pipe is not None:
                    with contextlib.suppress(OSError, ValueError):
                        pipe.close()
            raise ComputerError(
                "unavailable",
                f"Failed to start macOS orphan-cleanup watchdog for CUA helper (pid={popen.pid}).",
            )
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
                logger.debug(
                    "CUA helper=%s sha256=%s",
                    Path(argv[0]).resolve(),
                    hashlib.file_digest(binary, "sha256").hexdigest(),
                )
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
