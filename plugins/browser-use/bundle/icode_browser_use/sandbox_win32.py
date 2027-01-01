# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Windows L2 AppContainer + JobObject launcher for untrusted JS execution.

Provides kernel-enforced isolation for helper child processes:
- Dedicated AppContainer SID with ZERO network/loopback/filesystem capabilities.
- Explicit ``PROC_THREAD_ATTRIBUTE_HANDLE_LIST`` inheriting ONLY stdin/stdout/stderr pipes.
- Dedicated JobObject with ``ActiveProcessLimit=1``, hard process/job memory limits,
  and ``KILL_ON_JOB_CLOSE``.
- Uses ``CREATE_NEW_CONSOLE`` + ``STARTF_USESHOWWINDOW`` / ``SW_HIDE`` (never ``CREATE_NO_WINDOW``).
- Never waits on Windows handles via ``run_in_executor`` / ``to_thread``.
"""

from __future__ import annotations

import asyncio
import ctypes
import os
import shutil
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Final

from . import _sandbox_win32_ffi as _w

APPCONTAINER_PROFILE_NAME: Final = _w.APPCONTAINER_PROFILE_NAME
DEFAULT_MEMORY_LIMIT_BYTES: Final = 128 * 1024 * 1024
DEFAULT_ACTIVE_PROCESS_LIMIT: Final = 1


class SandboxError(RuntimeError):
    """Raised when the Windows L2 AppContainer sandbox cannot be prepared or started."""


if sys.platform == "win32":
    from ctypes import wintypes

    from ._sandbox_win32_ffi import (
        EXPLICIT_ACCESS_W,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        PROCESS_INFORMATION,
        SECURITY_ATTRIBUTES,
        SECURITY_CAPABILITIES,
        STARTUPINFOEXW,
        advapi,
        k32,
        userenv,
    )

    _GRANTED_EXE_KEYS: set[tuple[str, str]] = set()

    def _hresult_u32(hr: int) -> int:
        return hr & 0xFFFFFFFF

    def ensure_appcontainer_sid_bytes(profile_name: str = APPCONTAINER_PROFILE_NAME) -> bytes:
        uenv = userenv()
        adv = advapi()
        sid_ptr = wintypes.LPVOID()
        hr = int(
            uenv.CreateAppContainerProfile(
                profile_name,
                _w.APPCONTAINER_DISPLAY_NAME,
                _w.APPCONTAINER_DESCRIPTION,
                None,
                0,
                ctypes.byref(sid_ptr),
            )
        )
        if hr != 0:
            if _hresult_u32(hr) != _w.ERROR_ALREADY_EXISTS_HRESULT:
                raise SandboxError(f"CreateAppContainerProfile failed: HRESULT=0x{_hresult_u32(hr):08X}")
            hr = int(uenv.DeriveAppContainerSidFromAppContainerName(profile_name, ctypes.byref(sid_ptr)))
            if hr != 0:
                raise SandboxError(
                    f"DeriveAppContainerSidFromAppContainerName failed: HRESULT=0x{_hresult_u32(hr):08X}"
                )
        try:
            length = int(adv.GetLengthSid(sid_ptr))
            if length <= 0:
                raise SandboxError("Invalid AppContainer SID length")
            buf = ctypes.create_string_buffer(length)
            if not adv.CopySid(length, buf, sid_ptr):
                raise SandboxError(f"CopySid failed: error={ctypes.get_last_error()}")
            return buf.raw
        finally:
            if sid_ptr.value:
                adv.FreeSid(sid_ptr)

    def _grant_sid_acl(
        target: Path, sid_bytes: bytes, *, access_mask: int, inheritance: int, trustee_type: int
    ) -> None:
        adv = advapi()
        kernel = k32()
        old_dacl = wintypes.LPVOID()
        sd_ptr = wintypes.LPVOID()
        new_dacl = wintypes.LPVOID()
        rc = int(
            adv.GetNamedSecurityInfoW(
                str(target),
                _w.SE_FILE_OBJECT,
                _w.DACL_SECURITY_INFORMATION,
                None,
                None,
                ctypes.byref(old_dacl),
                None,
                ctypes.byref(sd_ptr),
            )
        )
        if rc != 0:
            raise SandboxError(f"GetNamedSecurityInfoW({target}) failed: error={rc}")
        try:
            sid_buf = ctypes.create_string_buffer(sid_bytes, len(sid_bytes))
            ea = EXPLICIT_ACCESS_W()
            ea.grfAccessPermissions = access_mask
            ea.grfAccessMode = _w.GRANT_ACCESS
            ea.grfInheritance = inheritance
            ea.Trustee.TrusteeForm = _w.TRUSTEE_IS_SID
            ea.Trustee.TrusteeType = trustee_type
            ea.Trustee.ptstrName = ctypes.cast(sid_buf, wintypes.LPVOID)
            rc = int(adv.SetEntriesInAclW(1, ctypes.byref(ea), old_dacl, ctypes.byref(new_dacl)))
            if rc != 0:
                raise SandboxError(f"SetEntriesInAclW({target}) failed: error={rc}")
            rc = int(
                adv.SetNamedSecurityInfoW(
                    str(target), _w.SE_FILE_OBJECT, _w.DACL_SECURITY_INFORMATION, None, None, new_dacl, None
                )
            )
            if rc != 0:
                raise SandboxError(f"SetNamedSecurityInfoW({target}) failed: error={rc}")
        finally:
            if new_dacl.value:
                kernel.LocalFree(new_dacl)
            if sd_ptr.value:
                kernel.LocalFree(sd_ptr)

    def _well_known_sid_bytes(sid_str: str) -> bytes:
        adv = advapi()
        kernel = k32()
        sid_ptr = wintypes.LPVOID()
        if not adv.ConvertStringSidToSidW(sid_str, ctypes.byref(sid_ptr)):
            raise SandboxError(f"ConvertStringSidToSidW({sid_str}) failed: error={ctypes.get_last_error()}")
        try:
            length = int(adv.GetLengthSid(sid_ptr))
            buf = ctypes.create_string_buffer(length)
            if not adv.CopySid(length, buf, sid_ptr):
                raise SandboxError(f"CopySid({sid_str}) failed: error={ctypes.get_last_error()}")
            return buf.raw
        finally:
            if sid_ptr.value:
                kernel.LocalFree(sid_ptr)

    def grant_appcontainer_read_exec(path: Path, profile_sid: bytes | None = None) -> None:
        sid = profile_sid if profile_sid is not None else _well_known_sid_bytes(_w.ALL_APP_PACKAGES_SID)
        ttype = _w.TRUSTEE_IS_UNKNOWN if profile_sid is not None else _w.TRUSTEE_IS_WELL_KNOWN_GROUP
        _grant_sid_acl(
            path, sid, access_mask=_w.FILE_READ_EXEC_RIGHTS, inheritance=_w.NO_INHERITANCE, trustee_type=ttype
        )

    def grant_appcontainer_rw_dir(dir_path: Path, profile_sid: bytes) -> None:
        _grant_sid_acl(
            dir_path,
            profile_sid,
            access_mask=_w.FILE_ALL_ACCESS_RIGHTS,
            inheritance=_w.SUB_CONTAINERS_AND_OBJECTS_INHERIT,
            trustee_type=_w.TRUSTEE_IS_UNKNOWN,
        )

    def _try_grant_exe_acl(resolved: Path, sid_bytes: bytes, profile_name: str) -> SandboxError | None:
        key = (str(resolved).lower(), profile_name)
        if key in _GRANTED_EXE_KEYS:
            return None
        try:
            grant_appcontainer_read_exec(resolved, profile_sid=None)
            grant_appcontainer_read_exec(resolved, profile_sid=sid_bytes)
        except SandboxError as exc:
            # Read-only install dirs may already carry ALL APPLICATION PACKAGES RX ACL; defer error to CreateProcessW.
            return exc
        _GRANTED_EXE_KEYS.add(key)
        return None

    def win_pid_alive(pid: int) -> bool:
        kernel = k32()
        handle = kernel.OpenProcess(_w.SYNCHRONIZE_ACCESS, False, pid)
        if not handle:
            return ctypes.get_last_error() == _w.ERROR_ACCESS_DENIED
        try:
            return int(kernel.WaitForSingleObject(handle, 0)) == _w.WAIT_TIMEOUT
        finally:
            kernel.CloseHandle(handle)

    def _build_env_block(temp_dir: Path) -> ctypes.Array[ctypes.c_wchar]:
        sysroot = os.environ.get("SystemRoot") or r"C:\Windows"
        # AppContainer CreateProcessW requires LOCALAPPDATA (ERROR_ENVVAR_NOT_FOUND=203 without it);
        # point it at the per-run private empty temp directory so zero parent secrets or user paths leak.
        items = sorted(
            [
                f"LOCALAPPDATA={temp_dir}",
                f"SystemRoot={sysroot}",
                f"TEMP={temp_dir}",
                f"TMP={temp_dir}",
                f"WINDIR={sysroot}",
            ],
            key=str.upper,
        )
        return ctypes.create_unicode_buffer("\0".join(items) + "\0\0")

    def _create_pipe_pair(*, child_is_read: bool) -> tuple[int, int]:
        kernel = k32()
        sa = SECURITY_ATTRIBUTES(ctypes.sizeof(SECURITY_ATTRIBUTES), None, False)
        read_h = wintypes.HANDLE()
        write_h = wintypes.HANDLE()
        if not kernel.CreatePipe(ctypes.byref(read_h), ctypes.byref(write_h), ctypes.byref(sa), 0):
            raise SandboxError(f"CreatePipe failed: error={ctypes.get_last_error()}")
        r_val, w_val = int(read_h.value or 0), int(write_h.value or 0)
        child_h, parent_h = (r_val, w_val) if child_is_read else (w_val, r_val)
        if not kernel.SetHandleInformation(wintypes.HANDLE(child_h), _w.HANDLE_FLAG_INHERIT, _w.HANDLE_FLAG_INHERIT):
            kernel.CloseHandle(wintypes.HANDLE(r_val))
            kernel.CloseHandle(wintypes.HANDLE(w_val))
            raise SandboxError(f"SetHandleInformation failed: error={ctypes.get_last_error()}")
        kernel.SetHandleInformation(wintypes.HANDLE(parent_h), _w.HANDLE_FLAG_INHERIT, 0)
        return r_val, w_val

    def _close_handle(h: int | None) -> None:
        if h and h != _w.INVALID_HANDLE_VALUE:
            k32().CloseHandle(wintypes.HANDLE(h))

    @dataclass
    class SandboxProcess:
        """Owns one sandboxed child process, its JobObject, pipes, and private temp directory."""

        pid: int
        process_handle: int
        job_handle: int
        stdin_write: int | None
        stdout_read: int | None
        stderr_read: int | None
        temp_dir: Path
        _closed: bool = False

        def write_stdin(self, data: bytes) -> None:
            if self.stdin_write is None:
                raise SandboxError("stdin pipe already closed")
            h, offset = wintypes.HANDLE(self.stdin_write), 0
            while offset < len(data):
                chunk = data if offset == 0 else data[offset:]
                written = wintypes.DWORD(0)
                if not k32().WriteFile(h, chunk, len(chunk), ctypes.byref(written), None):
                    raise SandboxError(f"WriteFile failed: error={ctypes.get_last_error()}")
                if written.value == 0:
                    raise SandboxError("WriteFile made zero progress on stdin pipe")
                offset += int(written.value)

        def close_stdin(self) -> None:
            h, self.stdin_write = self.stdin_write, None
            _close_handle(h)

        def poll_read_pipe(self, *, stderr: bool = False, max_bytes: int = 65536) -> tuple[bytes, bool]:
            """Non-blocking single read. Returns ``(data, eof)``."""
            handle = self.stderr_read if stderr else self.stdout_read
            if handle is None:
                return b"", True
            kernel = k32()
            avail = wintypes.DWORD(0)
            if not kernel.PeekNamedPipe(wintypes.HANDLE(handle), None, 0, None, ctypes.byref(avail), None):
                err = ctypes.get_last_error()
                return b"", err in {_w.ERROR_BROKEN_PIPE, _w.ERROR_NO_DATA} or True
            if avail.value == 0:
                if self.poll_exit_code() is None:
                    return b"", False
                if not kernel.PeekNamedPipe(wintypes.HANDLE(handle), None, 0, None, ctypes.byref(avail), None):
                    return b"", True
                if avail.value == 0:
                    return b"", True
            want = min(int(avail.value), max_bytes)
            buf = ctypes.create_string_buffer(want)
            read_n = wintypes.DWORD(0)
            if not kernel.ReadFile(wintypes.HANDLE(handle), buf, want, ctypes.byref(read_n), None):
                return b"", True
            return buf.raw[: int(read_n.value)], False

        def read_stdout_bounded(self, max_bytes: int = 256 * 1024, timeout_s: float = 10.0) -> tuple[bytes, bool]:
            return self._read_bounded(stderr=False, max_bytes=max_bytes, timeout_s=timeout_s)

        def read_stderr_bounded(self, max_bytes: int = 64 * 1024, timeout_s: float = 1.0) -> tuple[bytes, bool]:
            return self._read_bounded(stderr=True, max_bytes=max_bytes, timeout_s=timeout_s)

        def _read_bounded(self, *, stderr: bool, max_bytes: int, timeout_s: float) -> tuple[bytes, bool]:
            chunks: list[bytes] = []
            total = 0
            truncated = False
            deadline = time.monotonic() + max(0.0, timeout_s)
            while True:
                data, eof = self.poll_read_pipe(stderr=stderr, max_bytes=65536)
                if data:
                    keep = max(0, max_bytes - total)
                    if keep > 0:
                        chunks.append(data[:keep])
                        total += min(len(data), keep)
                    if len(data) > keep:
                        truncated = True
                        break
                    continue
                if eof or time.monotonic() >= deadline:
                    break
                time.sleep(0.005)
            return b"".join(chunks), truncated

        def poll_exit_code(self) -> int | None:
            if not self.process_handle:
                return 0
            kernel = k32()
            if int(kernel.WaitForSingleObject(wintypes.HANDLE(self.process_handle), 0)) != _w.WAIT_OBJECT_0:
                return None
            code = wintypes.DWORD(0)
            if not kernel.GetExitCodeProcess(wintypes.HANDLE(self.process_handle), ctypes.byref(code)):
                return None
            return int(code.value)

        def wait_exit(self, timeout_s: float = 5.0) -> int | None:
            deadline = time.monotonic() + max(0.0, timeout_s)
            while True:
                code = self.poll_exit_code()
                if code is not None:
                    return code
                if time.monotonic() >= deadline:
                    return None
                time.sleep(0.005)

        def _terminate_job_only(self) -> None:
            if self.job_handle:
                k32().TerminateJobObject(wintypes.HANDLE(self.job_handle), 1)

        def _close_handles_and_temp(self) -> None:
            self.close_stdin()
            out_h, self.stdout_read = self.stdout_read, None
            err_h, self.stderr_read = self.stderr_read, None
            _close_handle(out_h)
            _close_handle(err_h)
            _close_handle(self.process_handle)
            _close_handle(self.job_handle)
            self.process_handle = 0
            self.job_handle = 0
            shutil.rmtree(self.temp_dir, ignore_errors=True)
            self._closed = True

        def kill_and_cleanup(self, timeout_s: float = 3.0) -> bool:
            if self._closed:
                return True
            try:
                self._terminate_job_only()
                exited = self.wait_exit(timeout_s=timeout_s) is not None
                if not exited and self.process_handle:
                    k32().TerminateProcess(wintypes.HANDLE(self.process_handle), 1)
                    exited = self.wait_exit(timeout_s=1.0) is not None
                return exited
            finally:
                self._close_handles_and_temp()

        async def akill_and_cleanup(self, timeout_s: float = 3.0) -> bool:
            """Non-blocking teardown safe against cancellation during cleanup."""
            if self._closed:
                return True
            try:
                self._terminate_job_only()
                deadline = time.monotonic() + max(0.0, timeout_s)
                exited = False
                while self.poll_exit_code() is None and time.monotonic() < deadline:
                    await asyncio.sleep(0.005)
                exited = self.poll_exit_code() is not None
                if not exited and self.process_handle:
                    k32().TerminateProcess(wintypes.HANDLE(self.process_handle), 1)
                    exited = self.wait_exit(timeout_s=0.5) is not None
                return exited
            finally:
                if self.process_handle and self.poll_exit_code() is None:
                    self.wait_exit(timeout_s=0.5)
                self._close_handles_and_temp()

    def _create_sandbox_job(*, memory_limit_bytes: int, active_process_limit: int) -> int:
        kernel = k32()
        job = kernel.CreateJobObjectW(None, None)
        if not job:
            raise SandboxError(f"CreateJobObjectW failed: error={ctypes.get_last_error()}")
        info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
        info.BasicLimitInformation.LimitFlags = (
            _w.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            | _w.JOB_OBJECT_LIMIT_ACTIVE_PROCESS
            | _w.JOB_OBJECT_LIMIT_PROCESS_MEMORY
            | _w.JOB_OBJECT_LIMIT_JOB_MEMORY
        )
        info.BasicLimitInformation.ActiveProcessLimit = active_process_limit
        info.ProcessMemoryLimit = memory_limit_bytes
        info.JobMemoryLimit = memory_limit_bytes
        if not kernel.SetInformationJobObject(
            job, _w.JOB_OBJECT_EXTENDED_LIMIT_CLASS, ctypes.byref(info), ctypes.sizeof(info)
        ):
            err = ctypes.get_last_error()
            _close_handle(int(job))
            raise SandboxError(f"SetInformationJobObject failed: error={err}")
        return int(job)

    def spawn_sandboxed(
        exe_path: Path,
        args: list[str] | tuple[str, ...] = (),
        *,
        memory_limit_bytes: int = DEFAULT_MEMORY_LIMIT_BYTES,
        active_process_limit: int = DEFAULT_ACTIVE_PROCESS_LIMIT,
        profile_name: str = APPCONTAINER_PROFILE_NAME,
    ) -> SandboxProcess:
        resolved = exe_path.resolve()
        if not resolved.is_file():
            raise SandboxError(f"Helper executable not found: {resolved}")
        sid_bytes = ensure_appcontainer_sid_bytes(profile_name)
        acl_err = _try_grant_exe_acl(resolved, sid_bytes, profile_name)

        temp_dir = Path(tempfile.mkdtemp(prefix="icode-bjs-sbx-"))

        stdin_r = stdin_w = stdout_r = stdout_w = stderr_r = stderr_w = 0
        job = 0
        attr_list_buf: Any = None
        proc_info = PROCESS_INFORMATION()
        kernel = k32()
        try:
            grant_appcontainer_rw_dir(temp_dir, sid_bytes)
            stdin_r, stdin_w = _create_pipe_pair(child_is_read=True)
            stdout_r, stdout_w = _create_pipe_pair(child_is_read=False)
            stderr_r, stderr_w = _create_pipe_pair(child_is_read=False)

            attr_size = ctypes.c_size_t(0)
            kernel.InitializeProcThreadAttributeList(None, 2, 0, ctypes.byref(attr_size))
            attr_list_buf = ctypes.create_string_buffer(int(attr_size.value))
            if not kernel.InitializeProcThreadAttributeList(attr_list_buf, 2, 0, ctypes.byref(attr_size)):
                raise SandboxError(f"InitializeProcThreadAttributeList failed: error={ctypes.get_last_error()}")

            sid_buf = ctypes.create_string_buffer(sid_bytes, len(sid_bytes))
            sec_caps = SECURITY_CAPABILITIES(ctypes.cast(sid_buf, wintypes.LPVOID), None, 0, 0)
            if not kernel.UpdateProcThreadAttribute(
                attr_list_buf,
                0,
                _w.PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
                ctypes.byref(sec_caps),
                ctypes.sizeof(sec_caps),
                None,
                None,
            ):
                raise SandboxError(
                    f"UpdateProcThreadAttribute(SECURITY_CAPABILITIES) failed: error={ctypes.get_last_error()}"
                )

            handle_arr = (wintypes.HANDLE * 3)(
                wintypes.HANDLE(stdin_r), wintypes.HANDLE(stdout_w), wintypes.HANDLE(stderr_w)
            )
            if not kernel.UpdateProcThreadAttribute(
                attr_list_buf,
                0,
                _w.PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                handle_arr,
                ctypes.sizeof(handle_arr),
                None,
                None,
            ):
                raise SandboxError(f"UpdateProcThreadAttribute(HANDLE_LIST) failed: error={ctypes.get_last_error()}")

            si = STARTUPINFOEXW()
            si.StartupInfo.cb = ctypes.sizeof(STARTUPINFOEXW)
            si.StartupInfo.dwFlags = _w.STARTF_USESTDHANDLES | _w.STARTF_USESHOWWINDOW
            si.StartupInfo.wShowWindow = _w.SW_HIDE
            si.StartupInfo.hStdInput = wintypes.HANDLE(stdin_r)
            si.StartupInfo.hStdOutput = wintypes.HANDLE(stdout_w)
            si.StartupInfo.hStdError = wintypes.HANDLE(stderr_w)
            si.lpAttributeList = ctypes.cast(attr_list_buf, wintypes.LPVOID)

            cmd_buf = ctypes.create_unicode_buffer(subprocess.list2cmdline([str(resolved), *args]))
            env_buf = _build_env_block(temp_dir)
            flags = (
                _w.EXTENDED_STARTUPINFO_PRESENT
                | _w.CREATE_SUSPENDED
                | _w.CREATE_NEW_CONSOLE
                | _w.CREATE_UNICODE_ENVIRONMENT
            )
            job = _create_sandbox_job(memory_limit_bytes=memory_limit_bytes, active_process_limit=active_process_limit)

            if not kernel.CreateProcessW(
                str(resolved),
                cmd_buf,
                None,
                None,
                True,
                flags,
                env_buf,
                str(temp_dir),
                ctypes.byref(si),
                ctypes.byref(proc_info),
            ):
                err = ctypes.get_last_error()
                detail = f" (ACL fallback failed earlier: {acl_err})" if acl_err is not None else ""
                raise SandboxError(f"CreateProcessW(AppContainer) failed: error={err}{detail}")
            if not kernel.AssignProcessToJobObject(wintypes.HANDLE(job), proc_info.hProcess):
                err = ctypes.get_last_error()
                kernel.TerminateProcess(proc_info.hProcess, 1)
                raise SandboxError(f"AssignProcessToJobObject failed: error={err}")
            if int(kernel.ResumeThread(proc_info.hThread)) == 0xFFFFFFFF:
                err = ctypes.get_last_error()
                kernel.TerminateJobObject(wintypes.HANDLE(job), 1)
                raise SandboxError(f"ResumeThread failed: error={err}")

            _close_handle(int(proc_info.hThread or 0))
            _close_handle(stdin_r)
            _close_handle(stdout_w)
            _close_handle(stderr_w)
            return SandboxProcess(
                pid=int(proc_info.dwProcessId),
                process_handle=int(proc_info.hProcess or 0),
                job_handle=job,
                stdin_write=stdin_w,
                stdout_read=stdout_r,
                stderr_read=stderr_r,
                temp_dir=temp_dir,
            )
        except BaseException:
            if proc_info.hThread:
                _close_handle(int(proc_info.hThread))
            if proc_info.hProcess:
                kernel.TerminateProcess(proc_info.hProcess, 1)
                _close_handle(int(proc_info.hProcess))
            if job:
                _close_handle(job)
            for h in (stdin_r, stdin_w, stdout_r, stdout_w, stderr_r, stderr_w):
                _close_handle(h)
            shutil.rmtree(temp_dir, ignore_errors=True)
            raise
        finally:
            if attr_list_buf is not None:
                kernel.DeleteProcThreadAttributeList(attr_list_buf)

else:

    @dataclass
    class SandboxProcess:
        pid: int = 0
        process_handle: int = 0
        job_handle: int = 0
        stdin_write: int | None = None
        stdout_read: int | None = None
        stderr_read: int | None = None
        temp_dir: Path = Path(".")

        def write_stdin(self, data: bytes) -> None:
            raise SandboxError("Windows L2 AppContainer sandbox is only available on win32.")

        def close_stdin(self) -> None:
            return

        def poll_read_pipe(self, *, stderr: bool = False, max_bytes: int = 65536) -> tuple[bytes, bool]:
            return b"", True

        def read_stdout_bounded(self, max_bytes: int = 256 * 1024, timeout_s: float = 10.0) -> tuple[bytes, bool]:
            raise SandboxError("Windows L2 AppContainer sandbox is only available on win32.")

        def read_stderr_bounded(self, max_bytes: int = 64 * 1024, timeout_s: float = 1.0) -> tuple[bytes, bool]:
            raise SandboxError("Windows L2 AppContainer sandbox is only available on win32.")

        def poll_exit_code(self) -> int | None:
            return None

        def wait_exit(self, timeout_s: float = 5.0) -> int | None:
            return None

        def kill_and_cleanup(self, timeout_s: float = 3.0) -> bool:
            return True

        async def akill_and_cleanup(self, timeout_s: float = 3.0) -> bool:
            return True

    def ensure_appcontainer_sid_bytes(profile_name: str = APPCONTAINER_PROFILE_NAME) -> bytes:
        raise SandboxError("Windows L2 AppContainer sandbox is only available on win32.")

    def grant_appcontainer_read_exec(path: Path, profile_sid: bytes | None = None) -> None:
        raise SandboxError("Windows L2 AppContainer sandbox is only available on win32.")

    def grant_appcontainer_rw_dir(dir_path: Path, profile_sid: bytes) -> None:
        raise SandboxError("Windows L2 AppContainer sandbox is only available on win32.")

    def win_pid_alive(pid: int) -> bool:
        return False

    def spawn_sandboxed(
        exe_path: Path,
        args: list[str] | tuple[str, ...] = (),
        *,
        memory_limit_bytes: int = DEFAULT_MEMORY_LIMIT_BYTES,
        active_process_limit: int = DEFAULT_ACTIVE_PROCESS_LIMIT,
        profile_name: str = APPCONTAINER_PROFILE_NAME,
    ) -> SandboxProcess:
        raise SandboxError("Windows L2 AppContainer sandbox is only available on win32.")
