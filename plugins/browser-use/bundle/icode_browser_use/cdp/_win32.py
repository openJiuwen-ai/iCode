# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Win32 JobObject, console-isolation, and process-tree helpers for ``cdp.process``."""

from __future__ import annotations

import ctypes
import functools
import logging
import os
import struct
import subprocess
import sys
from pathlib import Path
from typing import Any, Final, cast

logger = logging.getLogger(__name__)

_CREATE_NEW_CONSOLE: Final = 0x00000010
_SYNCHRONIZE_ACCESS: Final = 0x00100000
_ERROR_ACCESS_DENIED: Final = 5
_ERROR_MORE_DATA: Final = 234
_WAIT_TIMEOUT: Final = 0x00000102

# Win32 ABI constants: JOBOBJECT_EXTENDED_LIMIT_INFORMATION is 144 bytes on 64-bit Windows (112 on 32-bit),
# with LimitFlags (uint32) at offset 16. JOBOBJECT_BASIC_ACCOUNTING_INFORMATION is 48 bytes on both
# architectures, with ActiveProcesses (uint32) at offset 40. THREADENTRY32 is 28 bytes (dwSize @ 0,
# th32ThreadID @ 8, owner PID @ 12).
_WIN_KILL_ON_CLOSE: Final = 0x2000
_WIN_BASIC_ACCOUNTING_CLASS: Final = 1
_WIN_BASIC_ACCOUNTING_BYTES: Final = 48
_WIN_ACTIVE_PROCESSES_OFFSET: Final = 40
_WIN_PROCESS_ID_LIST_CLASS: Final = 3
_WIN_PTR_BYTES: Final = ctypes.sizeof(ctypes.c_void_p)
_WIN_PTR_FMT: Final = "<Q" if _WIN_PTR_BYTES == 8 else "<I"
_WIN_EXTENDED_LIMIT_CLASS: Final = 9
_WIN_EXTENDED_LIMIT_BYTES: Final = 144 if _WIN_PTR_BYTES == 8 else 112
_WIN_LIMIT_FLAGS_OFFSET: Final = 16
_WIN_THREAD_ENTRY_BYTES: Final = 28
_WIN_INVALID_HANDLE: Final = ctypes.c_void_p(-1).value
_WIN_RESUME_FAILED: Final = 0xFFFFFFFF


def _pin(library: Any, symbol: str, restype: Any, *argtypes: Any) -> None:
    fn = getattr(library, symbol)
    fn.restype = restype
    fn.argtypes = list(argtypes)


def _pin_process_exports(dll: Any) -> None:
    from ctypes import wintypes

    _pin(dll, "CloseHandle", wintypes.BOOL, wintypes.HANDLE)
    _pin(dll, "TerminateProcess", wintypes.BOOL, wintypes.HANDLE, wintypes.UINT)
    _pin(dll, "WaitForSingleObject", wintypes.DWORD, wintypes.HANDLE, wintypes.DWORD)
    _pin(dll, "OpenProcess", wintypes.HANDLE, wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)


def windows_system_exe(*parts: str) -> str:
    """Return an absolute executable path under ``%SystemRoot%`` to avoid Windows CWD hijacking."""
    system_root = os.environ.get("SystemRoot") or r"C:\Windows"
    return str(Path(system_root).joinpath(*parts))


def windows_hidden_kwargs() -> dict[str, Any]:
    """Subprocess kwargs that hide a child window on Windows without sharing the parent console."""
    if sys.platform != "win32":
        return {}
    info = subprocess.STARTUPINFO()
    info.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    info.wShowWindow = subprocess.SW_HIDE
    return {"startupinfo": info, "creationflags": _CREATE_NEW_CONSOLE}


@functools.cache
def _cached_kernel32() -> Any:
    dll = cast(Any, ctypes).WinDLL("kernel32", use_last_error=True)
    _pin_process_exports(dll)
    _pin_job_exports(dll)
    _pin_thread_exports(dll)
    return dll


def _kernel32() -> Any:
    return _cached_kernel32()


def win_pid_alive(pid: int) -> bool:
    if sys.platform != "win32":
        return False
    dll = _kernel32()
    handle = dll.OpenProcess(_SYNCHRONIZE_ACCESS, False, pid)
    if not handle:
        return ctypes.get_last_error() == _ERROR_ACCESS_DENIED
    try:
        return int(dll.WaitForSingleObject(handle, 0)) == _WAIT_TIMEOUT
    finally:
        dll.CloseHandle(handle)


def _pin_job_exports(dll: Any) -> None:
    from ctypes import wintypes

    _pin(dll, "CreateJobObjectW", wintypes.HANDLE, wintypes.LPVOID, wintypes.LPCWSTR)
    _pin(dll, "AssignProcessToJobObject", wintypes.BOOL, wintypes.HANDLE, wintypes.HANDLE)
    _pin(dll, "TerminateJobObject", wintypes.BOOL, wintypes.HANDLE, wintypes.UINT)
    _pin(dll, "SetInformationJobObject", wintypes.BOOL, wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID, wintypes.DWORD)
    _pin(
        dll,
        "QueryInformationJobObject",
        wintypes.BOOL,
        wintypes.HANDLE,
        ctypes.c_int,
        wintypes.LPVOID,
        wintypes.DWORD,
        wintypes.LPDWORD,
    )


def win_create_kill_job() -> int | None:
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


def win_assign_to_job(job: int, pid: int) -> bool:
    dll = _kernel32()
    proc_handle = dll.OpenProcess(0x0100 | 0x0001, False, pid)
    if not proc_handle:
        return False
    try:
        return bool(dll.AssignProcessToJobObject(job, proc_handle))
    finally:
        dll.CloseHandle(proc_handle)


def _pin_thread_exports(dll: Any) -> None:
    from ctypes import wintypes

    _pin(dll, "CreateToolhelp32Snapshot", wintypes.HANDLE, wintypes.DWORD, wintypes.DWORD)
    _pin(dll, "Thread32First", wintypes.BOOL, wintypes.HANDLE, wintypes.LPVOID)
    _pin(dll, "Thread32Next", wintypes.BOOL, wintypes.HANDLE, wintypes.LPVOID)
    _pin(dll, "OpenThread", wintypes.HANDLE, wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
    _pin(dll, "ResumeThread", wintypes.DWORD, wintypes.HANDLE)


def win_resume_main_thread(pid: int) -> bool:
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


def win_close_handle(handle: int) -> None:
    _kernel32().CloseHandle(handle)


def win_open_sync_handles(pids: tuple[int, ...]) -> list[int]:
    """Open ``SYNCHRONIZE`` handles to currently live Job members so rundown waits immune to PID reuse."""
    if sys.platform != "win32" or not pids:
        return []
    dll = _kernel32()
    handles: list[int] = []
    for pid in pids:
        if pid <= 0:
            continue
        handle = dll.OpenProcess(_SYNCHRONIZE_ACCESS, False, pid)
        if handle:
            handles.append(int(handle))
    return handles


def win_handle_alive(handle: int) -> bool:
    """Return True while the process referenced by *handle* has not finished kernel exit rundown."""
    if sys.platform != "win32" or not handle:
        return False
    # Only WAIT_OBJECT_0 confirms rundown. A failed probe cannot release quota.
    return int(_kernel32().WaitForSingleObject(handle, 0)) != 0


def win_job_pids(job: int | None) -> tuple[int, ...]:
    """Return PIDs currently listed in *job* via ``JobObjectBasicProcessIdList``, growing past 64 if needed."""
    if sys.platform != "win32" or job is None:
        return ()
    dll = _kernel32()
    cap = 64
    for _ in range(3):
        buf = ctypes.create_string_buffer(8 + cap * _WIN_PTR_BYTES)
        returned = ctypes.c_uint32(0)
        ok = dll.QueryInformationJobObject(job, _WIN_PROCESS_ID_LIST_CLASS, buf, len(buf), ctypes.byref(returned))
        assigned, in_list = struct.unpack_from("<II", buf, 0)
        if ok:
            count = min(int(in_list), cap)
            if int(assigned) <= count or cap >= 4096:
                return tuple(
                    int(struct.unpack_from(_WIN_PTR_FMT, buf, 8 + i * _WIN_PTR_BYTES)[0]) for i in range(count)
                )
            cap = min(4096, max(int(assigned), cap * 2))
            continue
        err = int(ctypes.get_last_error()) if hasattr(ctypes, "get_last_error") else 0
        if err == _ERROR_MORE_DATA or int(assigned) > cap:
            cap = min(4096, max(int(assigned), cap * 2))
            continue
        logger.warning("QueryInformationJobObject(BasicProcessIdList) failed (err=%d)", err)
        return ()
    return ()


def win_job_alive(job: int | None) -> bool | None:
    """Return True if *job* has active processes, False if confirmed 0, or None when the query fails."""
    if sys.platform != "win32" or job is None:
        return False
    dll = _kernel32()
    buf = ctypes.create_string_buffer(_WIN_BASIC_ACCOUNTING_BYTES)
    returned = ctypes.c_uint32(0)
    if not dll.QueryInformationJobObject(job, _WIN_BASIC_ACCOUNTING_CLASS, buf, len(buf), ctypes.byref(returned)):
        err = int(ctypes.get_last_error()) if hasattr(ctypes, "get_last_error") else 0
        logger.warning("QueryInformationJobObject(BasicAccounting) failed (err=%d)", err)
        return None
    active = struct.unpack_from("<I", buf, _WIN_ACTIVE_PROCESSES_OFFSET)[0]
    return int(active) > 0


def terminate_windows(pid: int, job: int | None) -> bool:
    """Kill the tree via Job object, else ``taskkill /F /T`` with ``TerminateProcess`` fallback."""
    if sys.platform != "win32":
        raise RuntimeError("Windows process termination requires Win32")
    dll = _kernel32()
    if job is not None:
        # A failed job operation must not downgrade to killing a possibly reused PID.
        if not dll.TerminateJobObject(job, 1):
            logger.error("TerminateJobObject failed for pid=%d (err=%d)", pid, ctypes.get_last_error())
            return False
        return True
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
            return True
    except OSError, subprocess.SubprocessError:
        pass
    handle = dll.OpenProcess(0x0001, False, pid)
    if handle:
        try:
            return bool(dll.TerminateProcess(handle, 1))
        finally:
            dll.CloseHandle(handle)
    return False
