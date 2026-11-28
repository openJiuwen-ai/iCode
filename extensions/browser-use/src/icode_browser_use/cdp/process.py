# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Cross-platform browser subprocess ownership, console isolation, and whole-tree termination.

Windows spawns suspended, attaches a ``JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`` Job object, then resumes
the suspended main thread (never ``CREATE_NO_WINDOW`` so the parent TUI console cannot be corrupted).
Linux isolates the child in its own session with ``PR_SET_PDEATHSIG``; macOS spawns a tiny pipe
watchdog so unexpected parent death kills the browser process group.
"""

from __future__ import annotations

import asyncio
import contextlib
import ctypes
import logging
import os
import shutil
import struct
import subprocess
import sys
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, BinaryIO, Final, cast

from ..protocol import BrowserError

logger = logging.getLogger(__name__)

_CREATE_SUSPENDED: Final = 0x00000004
_DETACHED_PROCESS: Final = 0x00000008
_CREATE_NEW_CONSOLE: Final = 0x00000010
_CREATE_NEW_PROCESS_GROUP: Final = 0x00000200
_SYNCHRONIZE_ACCESS: Final = 0x00100000
_ERROR_ACCESS_DENIED: Final = 5
_WAIT_TIMEOUT: Final = 0x00000102
_PR_SET_PDEATHSIG: Final = 1
_SIGKILL: Final = 9
_KILL_TIMEOUT: Final = 5.0
_GRACEFUL_CLOSE_TIMEOUT: Final = 3.0

# Win32 ABI constants: JOBOBJECT_EXTENDED_LIMIT_INFORMATION is 144 bytes on 64-bit Windows (112 on 32-bit),
# with LimitFlags (uint32) at offset 16. THREADENTRY32 is 28 bytes (dwSize @ 0, th32ThreadID @ 8, owner PID @ 12).
_WIN_KILL_ON_CLOSE: Final = 0x2000
_WIN_EXTENDED_LIMIT_CLASS: Final = 9
_WIN_EXTENDED_LIMIT_BYTES: Final = 144 if ctypes.sizeof(ctypes.c_void_p) == 8 else 112
_WIN_LIMIT_FLAGS_OFFSET: Final = 16
_WIN_THREAD_ENTRY_BYTES: Final = 28
_WIN_INVALID_HANDLE: Final = ctypes.c_void_p(-1).value
_WIN_RESUME_FAILED: Final = 0xFFFFFFFF

_WIN_KERNEL32_SPECS: Final[tuple[tuple[str, list[Any], Any], ...]] = (
    ("OpenProcess", [ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32], ctypes.c_void_p),
    ("WaitForSingleObject", [ctypes.c_void_p, ctypes.c_uint32], ctypes.c_uint32),
    ("CreateJobObjectW", [ctypes.c_void_p, ctypes.c_wchar_p], ctypes.c_void_p),
    ("SetInformationJobObject", [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32], ctypes.c_int),
    ("AssignProcessToJobObject", [ctypes.c_void_p, ctypes.c_void_p], ctypes.c_int),
    ("TerminateJobObject", [ctypes.c_void_p, ctypes.c_uint32], ctypes.c_int),
    ("TerminateProcess", [ctypes.c_void_p, ctypes.c_uint32], ctypes.c_int),
    ("CloseHandle", [ctypes.c_void_p], ctypes.c_int),
    ("CreateToolhelp32Snapshot", [ctypes.c_uint32, ctypes.c_uint32], ctypes.c_void_p),
    ("Thread32First", [ctypes.c_void_p, ctypes.c_void_p], ctypes.c_int),
    ("Thread32Next", [ctypes.c_void_p, ctypes.c_void_p], ctypes.c_int),
    ("OpenThread", [ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32], ctypes.c_void_p),
    ("ResumeThread", [ctypes.c_void_p], ctypes.c_uint32),
)

_LINUX_PRCTL: Any | None = None
_LINUX_PRCTL_PROBED = False


def windows_system_exe(*parts: str) -> str:
    """Return an absolute executable path under ``%SystemRoot%`` to avoid Windows CWD hijacking."""
    system_root = os.environ.get("SystemRoot") or r"C:\Windows"
    return str(Path(system_root).joinpath(*parts))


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


def windows_hidden_kwargs() -> dict[str, Any]:
    """Subprocess kwargs that hide a child window on Windows without sharing the parent console."""
    if sys.platform != "win32":
        return {}
    info = subprocess.STARTUPINFO()
    info.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    info.wShowWindow = subprocess.SW_HIDE
    return {"startupinfo": info, "creationflags": _CREATE_NEW_CONSOLE}


def _kernel32() -> Any:
    dll = cast(Any, ctypes).WinDLL("kernel32", use_last_error=True)
    for fn_name, argtypes, restype in _WIN_KERNEL32_SPECS:
        fn = getattr(dll, fn_name)
        fn.argtypes = argtypes
        fn.restype = restype
    return dll


def pid_alive(pid: int) -> bool:
    """Whether *pid* currently refers to a live OS process without spawning anything."""
    if pid <= 0:
        return False
    if sys.platform == "win32":
        dll = _kernel32()
        handle = dll.OpenProcess(_SYNCHRONIZE_ACCESS, False, pid)
        if not handle:
            return ctypes.get_last_error() == _ERROR_ACCESS_DENIED
        try:
            return int(dll.WaitForSingleObject(handle, 0)) == _WAIT_TIMEOUT
        finally:
            dll.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except PermissionError:
        return True
    except OSError:
        return False
    return True


def _win_create_kill_job() -> int | None:
    dll = _kernel32()
    job_handle = dll.CreateJobObjectW(None, None)
    if not job_handle:
        return None
    buf = ctypes.create_string_buffer(_WIN_EXTENDED_LIMIT_BYTES)
    struct.pack_into("<I", buf, _WIN_LIMIT_FLAGS_OFFSET, _WIN_KILL_ON_CLOSE)
    if not dll.SetInformationJobObject(job_handle, _WIN_EXTENDED_LIMIT_CLASS, buf, len(buf)):
        dll.CloseHandle(job_handle)
        return None
    return int(job_handle)


def _win_assign_to_job(job: int, pid: int) -> bool:
    dll = _kernel32()
    proc_handle = dll.OpenProcess(0x0100 | 0x0001, False, pid)
    if not proc_handle:
        return False
    try:
        return bool(dll.AssignProcessToJobObject(job, proc_handle))
    finally:
        dll.CloseHandle(proc_handle)


def _win_resume_main_thread(pid: int) -> bool:
    """Locate the suspended main thread owned by *pid* via Toolhelp32 and resume it."""
    dll = _kernel32()
    snap = dll.CreateToolhelp32Snapshot(0x00000004, 0)
    if not snap or int(snap) in (_WIN_INVALID_HANDLE, -1):
        return False
    try:
        entry = ctypes.create_string_buffer(_WIN_THREAD_ENTRY_BYTES)
        struct.pack_into("<I", entry, 0, _WIN_THREAD_ENTRY_BYTES)
        has_entry = bool(dll.Thread32First(snap, entry))
        while has_entry:
            tid, owner_pid = struct.unpack_from("<II", entry, 8)
            if owner_pid == pid:
                thread = dll.OpenThread(0x0002, False, tid)
                if thread:
                    try:
                        prev = int(dll.ResumeThread(thread))
                        # Suspend count 0 means a non-suspended thread (e.g. injected EDR/AV); keep scanning.
                        if prev != _WIN_RESUME_FAILED and prev >= 1:
                            return True
                    finally:
                        dll.CloseHandle(thread)
            has_entry = bool(dll.Thread32Next(snap, entry))
    finally:
        dll.CloseHandle(snap)
    return False


def _win_close_handle(handle: int) -> None:
    _kernel32().CloseHandle(handle)


def _terminate_windows(pid: int, job: int | None) -> None:
    """Kill the tree via Job object, else ``taskkill /F /T`` with ``TerminateProcess`` fallback."""
    dll = _kernel32()
    if job is not None and dll.TerminateJobObject(job, 1):
        return
    try:
        result = subprocess.run(
            [windows_system_exe("System32", "taskkill.exe"), "/F", "/T", "/PID", str(int(pid))],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=5,
            check=False,
            **windows_hidden_kwargs(),
        )
        if result.returncode == 0:
            return
    except OSError, subprocess.SubprocessError:
        pass
    handle = dll.OpenProcess(0x0001, False, pid)
    if handle:
        try:
            dll.TerminateProcess(handle, 1)
        finally:
            dll.CloseHandle(handle)


def _posix_kill_group(pid: int) -> None:
    posix_os = cast(Any, os)
    try:
        posix_os.killpg(posix_os.getpgid(pid), _SIGKILL)
    except OSError:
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
        return write_fd, proc
    except OSError:
        return None


def _wait_popen_bounded(popen: subprocess.Popen[Any], timeout: float) -> bool:
    try:
        popen.wait(timeout=max(0.0, timeout))
        return True
    except subprocess.TimeoutExpired:
        return False


@dataclass
class ChildProcess:
    """Ownership wrapper around one owned browser ``Popen``.

    Distinguishes termination requests from confirmed process exit: ``alive`` always reflects the
    real OS process state, and handles are released only once exit is confirmed.
    """

    pid: int
    start_time: float
    _popen: subprocess.Popen[Any] = field(compare=False, repr=False)
    _job: int | None = field(default=None, compare=False, repr=False)
    _exited: bool = field(default=False, compare=False, repr=False)
    _watchdog_fd: int | None = field(default=None, compare=False, repr=False)
    _watchdog_proc: subprocess.Popen[Any] | None = field(default=None, compare=False, repr=False)
    _lock: threading.Lock = field(default_factory=threading.Lock, compare=False, repr=False)

    @property
    def alive(self) -> bool:
        if self._exited:
            return False
        if self._popen.poll() is not None:
            self._mark_exited()
            return False
        return True

    def _mark_exited(self) -> None:
        with self._lock:
            if self._exited:
                return
            self._exited = True
        self._close_watchdog()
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

    async def wait_for_exit(self, *, timeout: float = _GRACEFUL_CLOSE_TIMEOUT) -> bool:
        """Wait up to *timeout* seconds for the browser to exit; returns True only on confirmed exit."""
        if not self.alive:
            return True
        if timeout > 0:
            try:
                await asyncio.to_thread(_wait_popen_bounded, self._popen, timeout)
            except RuntimeError:
                _wait_popen_bounded(self._popen, min(timeout, 0.5))
        return not self.alive

    def terminate_tree_sync(self, *, timeout: float = _KILL_TIMEOUT) -> None:
        """Synchronously force-kill the browser process tree; repeatable until exit is confirmed."""
        if not self.alive:
            return
        try:
            if sys.platform == "win32":
                _terminate_windows(self.pid, self._take_job())
            else:
                _posix_kill_group(self.pid)
            if not _wait_popen_bounded(self._popen, timeout):
                with contextlib.suppress(OSError):
                    self._popen.kill()
                _wait_popen_bounded(self._popen, 0.5)
        except Exception:
            logger.exception("Failed to terminate browser process tree (pid=%d)", self.pid)
        finally:
            if self._popen.poll() is not None:
                self._mark_exited()

    async def terminate_tree(self, *, timeout: float = _KILL_TIMEOUT) -> None:
        """Force-kill the browser process tree without blocking the event loop; repeatable."""
        if not self.alive:
            return
        try:
            if sys.platform == "win32":
                await asyncio.to_thread(_terminate_windows, self.pid, self._take_job())
            else:
                _posix_kill_group(self.pid)
            if not await asyncio.to_thread(_wait_popen_bounded, self._popen, timeout):
                with contextlib.suppress(OSError):
                    self._popen.kill()
                await asyncio.to_thread(_wait_popen_bounded, self._popen, 0.5)
        except RuntimeError:
            self.terminate_tree_sync(timeout=min(timeout, 1.5))
            return
        except Exception:
            logger.exception("Failed to terminate browser process tree (pid=%d)", self.pid)
        finally:
            if self._popen.poll() is not None:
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
        if job is not None and not _win_assign_to_job(job, popen.pid):
            logger.warning("Could not assign browser pid=%d to Job object; falling back to taskkill", popen.pid)
            _win_close_handle(job)
            job = None
        if not _win_resume_main_thread(popen.pid):
            raise BrowserError("unavailable", f"Failed to resume suspended browser main thread (pid={popen.pid}).")
        return ChildProcess(pid=popen.pid, start_time=time.time(), _popen=popen, _job=job)
    except BaseException:
        with contextlib.suppress(Exception):
            _terminate_windows(popen.pid, job)
        with contextlib.suppress(OSError):
            popen.kill()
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
