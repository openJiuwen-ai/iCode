# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Cross-platform browser subprocess ownership, console isolation, and whole-tree termination.

Windows spawns suspended, requires a ``JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`` Job object before
resuming the main thread (never ``CREATE_NO_WINDOW`` so the parent TUI console cannot be corrupted),
and keeps the Job handle open until every member exits. Linux isolates the child in its own session
with ``PR_SET_PDEATHSIG`` and ignores unreaped zombies when probing group liveness; macOS spawns a
tiny pipe watchdog so unexpected parent death kills the browser process group.
"""

from __future__ import annotations

import asyncio
import contextlib
import ctypes
import logging
import os
import shutil
import subprocess
import sys
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, BinaryIO, Final, cast

from ..protocol import BrowserError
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
_DETACHED_PROCESS: Final = 0x00000008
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
    """Inspect ``/proc/<pid>/stat`` to distinguish running members of *pgid* from unreaped zombies.

    Returns ``True`` if at least one non-zombie (state not in ``Z``/``X``/``x``) member belongs to
    *pgid*, ``False`` if ``/proc`` was scanned and only zombies/no members remain, or ``None`` when
    ``/proc`` is unavailable.
    """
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
    """Resolve ``libc.prctl`` in the parent BEFORE fork() to avoid post-fork loader deadlocks."""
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


def _preexec_pdeathsig(parent_pid: int) -> None:  # pragma: no cover - runs in forked Linux child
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
    try:
        read_fd, write_fd = os.pipe()
    except OSError:
        return None
    transferred = False
    try:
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
        transferred = True
        return write_fd, proc
    except OSError:
        return None
    finally:
        with contextlib.suppress(OSError):
            os.close(read_fd)
        if not transferred:
            with contextlib.suppress(OSError):
                os.close(write_fd)


def _wait_popen_bounded(popen: subprocess.Popen[Any], timeout: float) -> bool:
    try:
        popen.wait(timeout=max(0.0, timeout))
        return True
    except subprocess.TimeoutExpired:
        return False


@dataclass
class ChildProcess:
    """Ownership wrapper around one owned browser ``Popen``.

    Distinguishes termination requests from confirmed process-tree exit: ``alive`` reflects real OS
    tree state (Win32 Job members or live POSIX group members), and handles are released only once
    exit is confirmed.
    """

    pid: int
    start_time: float
    _popen: subprocess.Popen[Any] = field(compare=False, repr=False)
    _job: int | None = field(default=None, compare=False, repr=False)
    _exited: bool = field(default=False, compare=False, repr=False)
    _watchdog_fd: int | None = field(default=None, compare=False, repr=False)
    _watchdog_proc: subprocess.Popen[Any] | None = field(default=None, compare=False, repr=False)
    _win_rundown_handles: list[int] = field(default_factory=list, compare=False, repr=False)
    _win_rundown_captured: bool = field(default=False, compare=False, repr=False)
    _win_job_terminated: bool = field(default=False, compare=False, repr=False)
    _win_job_query_failures: int = field(default=0, compare=False, repr=False)
    _lock: threading.RLock = field(default_factory=threading.RLock, compare=False, repr=False)

    def _poll_win_rundown_handles(self) -> bool:
        # Called under the tree lock. A concurrent close must never see a temporarily empty list.
        still_open: list[int] = []
        for handle in self._win_rundown_handles:
            if _win_handle_alive(handle):
                still_open.append(handle)
            else:
                _win_close_handle(handle)
        if len(still_open) != len(self._win_rundown_handles):
            logger.debug("Chrome pid=%d root exited, Job inactive, pending handles=%d", self.pid, len(still_open))
        self._win_rundown_handles = still_open
        return bool(still_open)

    def _close_win_rundown_handles(self) -> None:
        with self._lock:
            handles = list(self._win_rundown_handles)
            self._win_rundown_handles.clear()
        for handle in handles:
            _win_close_handle(handle)

    def _tree_alive(self) -> bool:
        with self._lock:
            return not self._exited and self._probe_tree()

    def _probe_tree(self) -> bool:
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
                        # Fail-closed when Job query fails and we lack captured rundown handles.
                        return True
                    logger.warning(
                        "Win32 Job query failed %d times for pid=%d; falling back to captured rundown handles",
                        self._win_job_query_failures,
                        self.pid,
                    )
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
        self._close_watchdog()
        self._close_win_rundown_handles()
        self._close_job()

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

    def root_exited(self) -> bool:
        """Root death invalidates the transport even while descendants are still exiting."""
        return self._popen.poll() is not None

    async def wait_for_exit(self, *, timeout: float = _GRACEFUL_CLOSE_TIMEOUT) -> bool:
        """Wait up to *timeout* seconds for the browser process tree to exit; True only on confirmed exit."""
        if not self.alive:
            return True
        deadline = time.monotonic() + max(0.0, timeout)
        # A tree can outlive its root. Sample all three signals without registering a wait on
        # handles also owned by synchronous shutdown. No worker survives cancellation.
        while self.alive:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return False
            await asyncio.sleep(min(0.03, remaining))
        return True

    def _wait_tree_bounded(self, timeout: float) -> bool:
        if not self._tree_alive():
            return True
        deadline = time.monotonic() + max(0.0, timeout)
        while time.monotonic() < deadline:
            if not self._tree_alive():
                return True
            time.sleep(0.03)
        return not self._tree_alive()

    @property
    def rundown_pending(self) -> bool:
        """A successful Job kill has stopped execution, but kernel cleanup is still outstanding."""
        with self._lock:
            return (
                not self._exited
                and self._win_job_terminated
                and self._job is not None
                and _win_job_alive(self._job) is False
                and self._probe_tree()
            )

    def _kill_once(self) -> None:
        if sys.platform == "win32":
            with self._lock:
                job = self._job
                if self._exited or (self._win_job_terminated and _win_job_alive(job) is not True):
                    return
                # Capture before termination. Job accounting can reach zero before handle rundown.
                members = _win_job_pids(job)
                if not members and self.root_exited() and _win_job_alive(job) is False:
                    return
                handles = _win_open_sync_handles(members)
                logger.debug(
                    "Chrome pid=%d terminating Job members=%d handles=%d", self.pid, len(members), len(handles)
                )
                self._win_rundown_handles.extend(handles)
                if members:
                    self._win_rundown_captured = len(handles) == len(members)
                if _terminate_windows(self.pid, job) and job is not None:
                    # Windows has accepted the entire Job. Retrying Popen.kill() during rundown
                    # can cache an exit code before the root handle is signalled (CPython on
                    # ERROR_ACCESS_DENIED). Keep polling the original process and member handles.
                    self._win_job_terminated = True
        else:
            _posix_kill_group(self.pid)

    def _retry_kill(self) -> None:
        with self._lock:
            if self._exited:
                return
            if self._job is None and not self.root_exited():
                with contextlib.suppress(OSError):
                    self._popen.kill()
            self._kill_once()

    def terminate_tree_sync(self, *, timeout: float = _KILL_TIMEOUT, rundown_budget: float = 0.0) -> None:
        """Bound kill attempts by timeout. Only an inactive Job can use the remaining close budget."""
        if not self.alive:
            return
        try:
            started = time.monotonic()
            deadline = started + max(0.0, timeout)
            self._kill_once()
            if self._wait_tree_bounded(min(1.0, deadline - time.monotonic())):
                return
            if time.monotonic() < deadline:
                self._retry_kill()
                self._wait_tree_bounded(deadline - time.monotonic())
            remaining = started + rundown_budget - time.monotonic()
            if remaining > 0 and self.rundown_pending:
                self._wait_tree_bounded(remaining)
        except Exception:
            logger.exception("Failed to terminate browser process tree (pid=%d)", self.pid)
        finally:
            if not self._tree_alive():
                self._mark_exited()

    async def terminate_tree(self, *, timeout: float = _KILL_TIMEOUT) -> None:
        """Force-kill the browser process tree without blocking the event loop; repeatable."""
        if not self.alive:
            return
        try:
            deadline = time.monotonic() + max(0.0, timeout)
            await asyncio.to_thread(self._kill_once)
            if await self.wait_for_exit(timeout=min(1.0, deadline - time.monotonic())):
                return
            if time.monotonic() < deadline:
                await asyncio.to_thread(self._retry_kill)
                await self.wait_for_exit(timeout=deadline - time.monotonic())
        except RuntimeError:
            self.terminate_tree_sync(timeout=min(timeout, 1.5))
            return
        except Exception:
            logger.exception("Failed to terminate browser process tree (pid=%d)", self.pid)
        finally:
            if not self._tree_alive():
                self._mark_exited()


def _spawn_windows(argv: list[str], log_file: BinaryIO, *, headless: bool) -> ChildProcess:
    extra_kwargs: dict[str, Any] = {}
    if headless:
        hidden = windows_hidden_kwargs()
        creationflags = _CREATE_SUSPENDED | _CREATE_NEW_PROCESS_GROUP | int(hidden.get("creationflags", 0))
        if "startupinfo" in hidden:
            extra_kwargs["startupinfo"] = hidden["startupinfo"]
    else:
        creationflags = _CREATE_SUSPENDED | _CREATE_NEW_PROCESS_GROUP | _DETACHED_PROCESS
    popen = subprocess.Popen(
        argv,
        stdin=subprocess.DEVNULL,
        stdout=log_file,
        stderr=log_file,
        close_fds=True,
        creationflags=creationflags,
        **extra_kwargs,
    )
    job: int | None = None
    try:
        job = _win_create_kill_job()
        if job is None:
            raise BrowserError("unavailable", f"Failed to create Windows Job object for browser (pid={popen.pid}).")
        if not _win_assign_to_job(job, popen.pid):
            raise BrowserError("unavailable", f"Failed to assign browser (pid={popen.pid}) to Windows Job object.")
        if not _win_resume_main_thread(popen.pid):
            raise BrowserError("unavailable", f"Failed to resume suspended browser main thread (pid={popen.pid}).")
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
        stdin=subprocess.DEVNULL,
        stdout=log_file,
        stderr=log_file,
        close_fds=True,
        start_new_session=True,
        preexec_fn=preexec,  # noqa: PLW1509 — libc.prctl resolved pre-fork on Linux only
    )
    watchdog = _start_macos_watchdog(popen.pid) if sys.platform == "darwin" else None
    return ChildProcess(
        pid=popen.pid,
        start_time=time.time(),
        _popen=popen,
        _watchdog_fd=watchdog[0] if watchdog is not None else None,
        _watchdog_proc=watchdog[1] if watchdog is not None else None,
    )


def spawn_browser(argv: list[str], *, log_path: Path, headless: bool = True) -> ChildProcess:
    """Spawn the browser with ``stdin=DEVNULL`` and stdout/stderr redirected to *log_path*."""
    log_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        with open(log_path, "ab", buffering=0) as log_file:
            if sys.platform == "win32":
                return _spawn_windows(argv, log_file, headless=headless)
            return _spawn_posix(argv, log_file)
    except OSError as exc:
        raise BrowserError("unavailable", f"Failed to launch browser executable ({argv[0]}): {exc}") from exc


__all__ = [
    "ChildProcess",
    "pid_alive",
    "spawn_browser",
    "which_trusted",
    "windows_hidden_kwargs",
    "windows_system_exe",
]
