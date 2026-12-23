# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Win32 ctypes ABI structures, constants, and DLL bindings for ``sandbox_win32``."""

from __future__ import annotations

import ctypes
import sys
from typing import Any, Final, cast

APPCONTAINER_PROFILE_NAME: Final = "icode.browser-js.v3"
APPCONTAINER_DISPLAY_NAME: Final = "iCode Browser JS Sandbox v3"
APPCONTAINER_DESCRIPTION: Final = "Zero-capability AppContainer profile for iCode Browser Use v0.3."
ALL_APP_PACKAGES_SID: Final = "S-1-15-2-1"

ERROR_ALREADY_EXISTS_HRESULT: Final = 0x800700B7
ERROR_ACCESS_DENIED: Final = 5
ERROR_BROKEN_PIPE: Final = 109
ERROR_NO_DATA: Final = 232
WAIT_OBJECT_0: Final = 0
WAIT_TIMEOUT: Final = 0x00000102
SYNCHRONIZE_ACCESS: Final = 0x00100000

HANDLE_FLAG_INHERIT: Final = 0x00000001
STARTF_USESHOWWINDOW: Final = 0x00000001
STARTF_USESTDHANDLES: Final = 0x00000100
SW_HIDE: Final = 0
CREATE_SUSPENDED: Final = 0x00000004
CREATE_NEW_CONSOLE: Final = 0x00000010
CREATE_UNICODE_ENVIRONMENT: Final = 0x00000400
EXTENDED_STARTUPINFO_PRESENT: Final = 0x00080000

PROC_THREAD_ATTRIBUTE_HANDLE_LIST: Final = 0x00020002
PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES: Final = 0x00020009

JOB_OBJECT_EXTENDED_LIMIT_CLASS: Final = 9
JOB_OBJECT_LIMIT_ACTIVE_PROCESS: Final = 0x00000008
JOB_OBJECT_LIMIT_PROCESS_MEMORY: Final = 0x00000100
JOB_OBJECT_LIMIT_JOB_MEMORY: Final = 0x00000200
JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: Final = 0x00002000

SE_FILE_OBJECT: Final = 1
DACL_SECURITY_INFORMATION: Final = 4
GRANT_ACCESS: Final = 1
NO_INHERITANCE: Final = 0
SUB_CONTAINERS_AND_OBJECTS_INHERIT: Final = 3
TRUSTEE_IS_SID: Final = 0
TRUSTEE_IS_WELL_KNOWN_GROUP: Final = 5
TRUSTEE_IS_UNKNOWN: Final = 0

FILE_READ_EXEC_RIGHTS: Final = 0x001200A9
FILE_ALL_ACCESS_RIGHTS: Final = 0x001F01FF
INVALID_HANDLE_VALUE: Final = ctypes.c_void_p(-1).value


def _pin(lib: Any, name: str, restype: Any, *argtypes: Any) -> None:
    fn = getattr(lib, name)
    fn.restype = restype
    fn.argtypes = list(argtypes)


if sys.platform == "win32":
    from ctypes import wintypes

    class SECURITY_ATTRIBUTES(ctypes.Structure):
        _fields_ = [
            ("nLength", wintypes.DWORD),
            ("lpSecurityDescriptor", wintypes.LPVOID),
            ("bInheritHandle", wintypes.BOOL),
        ]

    class SECURITY_CAPABILITIES(ctypes.Structure):
        _fields_ = [
            ("AppContainerSid", wintypes.LPVOID),
            ("Capabilities", wintypes.LPVOID),
            ("CapabilityCount", wintypes.DWORD),
            ("Reserved", wintypes.DWORD),
        ]

    class STARTUPINFOW(ctypes.Structure):
        _fields_ = [
            ("cb", wintypes.DWORD),
            ("lpReserved", wintypes.LPWSTR),
            ("lpDesktop", wintypes.LPWSTR),
            ("lpTitle", wintypes.LPWSTR),
            ("dwX", wintypes.DWORD),
            ("dwY", wintypes.DWORD),
            ("dwXSize", wintypes.DWORD),
            ("dwYSize", wintypes.DWORD),
            ("dwXCountChars", wintypes.DWORD),
            ("dwYCountChars", wintypes.DWORD),
            ("dwFillAttribute", wintypes.DWORD),
            ("dwFlags", wintypes.DWORD),
            ("wShowWindow", wintypes.WORD),
            ("cbReserved2", wintypes.WORD),
            ("lpReserved2", wintypes.LPVOID),
            ("hStdInput", wintypes.HANDLE),
            ("hStdOutput", wintypes.HANDLE),
            ("hStdError", wintypes.HANDLE),
        ]

    class STARTUPINFOEXW(ctypes.Structure):
        _fields_ = [("StartupInfo", STARTUPINFOW), ("lpAttributeList", wintypes.LPVOID)]

    class PROCESS_INFORMATION(ctypes.Structure):
        _fields_ = [
            ("hProcess", wintypes.HANDLE),
            ("hThread", wintypes.HANDLE),
            ("dwProcessId", wintypes.DWORD),
            ("dwThreadId", wintypes.DWORD),
        ]

    class JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
        _fields_ = [
            ("PerProcessUserTimeLimit", ctypes.c_int64),
            ("PerJobUserTimeLimit", ctypes.c_int64),
            ("LimitFlags", wintypes.DWORD),
            ("MinimumWorkingSetSize", ctypes.c_size_t),
            ("MaximumWorkingSetSize", ctypes.c_size_t),
            ("ActiveProcessLimit", wintypes.DWORD),
            ("Affinity", ctypes.c_size_t),
            ("PriorityClass", wintypes.DWORD),
            ("SchedulingClass", wintypes.DWORD),
        ]

    class IO_COUNTERS(ctypes.Structure):
        _fields_ = [
            ("ReadOperationCount", ctypes.c_uint64),
            ("WriteOperationCount", ctypes.c_uint64),
            ("OtherOperationCount", ctypes.c_uint64),
            ("ReadTransferCount", ctypes.c_uint64),
            ("WriteTransferCount", ctypes.c_uint64),
            ("OtherTransferCount", ctypes.c_uint64),
        ]

    class JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
        _fields_ = [
            ("BasicLimitInformation", JOBOBJECT_BASIC_LIMIT_INFORMATION),
            ("IoInfo", IO_COUNTERS),
            ("ProcessMemoryLimit", ctypes.c_size_t),
            ("JobMemoryLimit", ctypes.c_size_t),
            ("PeakProcessMemoryUsed", ctypes.c_size_t),
            ("PeakJobMemoryUsed", ctypes.c_size_t),
        ]

    class TRUSTEE_W(ctypes.Structure):
        _fields_ = [
            ("pMultipleTrustee", wintypes.LPVOID),
            ("MultipleTrusteeOperation", ctypes.c_int),
            ("TrusteeForm", ctypes.c_int),
            ("TrusteeType", ctypes.c_int),
            ("ptstrName", wintypes.LPVOID),
        ]

    class EXPLICIT_ACCESS_W(ctypes.Structure):
        _fields_ = [
            ("grfAccessPermissions", wintypes.DWORD),
            ("grfAccessMode", ctypes.c_int),
            ("grfInheritance", wintypes.DWORD),
            ("Trustee", TRUSTEE_W),
        ]

    _kernel32_cache: Any = None
    _advapi32_cache: Any = None
    _userenv_cache: Any = None

    def k32() -> Any:
        global _kernel32_cache
        if _kernel32_cache is None:
            dll = cast(Any, ctypes).WinDLL("kernel32", use_last_error=True)
            _pin(dll, "CloseHandle", wintypes.BOOL, wintypes.HANDLE)
            _pin(dll, "LocalFree", wintypes.HLOCAL, wintypes.HLOCAL)
            _pin(
                dll,
                "CreatePipe",
                wintypes.BOOL,
                ctypes.POINTER(wintypes.HANDLE),
                ctypes.POINTER(wintypes.HANDLE),
                ctypes.POINTER(SECURITY_ATTRIBUTES),
                wintypes.DWORD,
            )
            _pin(dll, "SetHandleInformation", wintypes.BOOL, wintypes.HANDLE, wintypes.DWORD, wintypes.DWORD)
            _pin(
                dll,
                "ReadFile",
                wintypes.BOOL,
                wintypes.HANDLE,
                wintypes.LPVOID,
                wintypes.DWORD,
                ctypes.POINTER(wintypes.DWORD),
                wintypes.LPVOID,
            )
            _pin(
                dll,
                "WriteFile",
                wintypes.BOOL,
                wintypes.HANDLE,
                wintypes.LPCVOID,
                wintypes.DWORD,
                ctypes.POINTER(wintypes.DWORD),
                wintypes.LPVOID,
            )
            _pin(
                dll,
                "PeekNamedPipe",
                wintypes.BOOL,
                wintypes.HANDLE,
                wintypes.LPVOID,
                wintypes.DWORD,
                ctypes.POINTER(wintypes.DWORD),
                ctypes.POINTER(wintypes.DWORD),
                ctypes.POINTER(wintypes.DWORD),
            )
            _pin(
                dll,
                "InitializeProcThreadAttributeList",
                wintypes.BOOL,
                wintypes.LPVOID,
                wintypes.DWORD,
                wintypes.DWORD,
                ctypes.POINTER(ctypes.c_size_t),
            )
            _pin(
                dll,
                "UpdateProcThreadAttribute",
                wintypes.BOOL,
                wintypes.LPVOID,
                wintypes.DWORD,
                ctypes.c_size_t,
                wintypes.LPVOID,
                ctypes.c_size_t,
                wintypes.LPVOID,
                wintypes.LPVOID,
            )
            _pin(dll, "DeleteProcThreadAttributeList", None, wintypes.LPVOID)
            _pin(
                dll,
                "CreateProcessW",
                wintypes.BOOL,
                wintypes.LPCWSTR,
                wintypes.LPWSTR,
                wintypes.LPVOID,
                wintypes.LPVOID,
                wintypes.BOOL,
                wintypes.DWORD,
                wintypes.LPVOID,
                wintypes.LPCWSTR,
                ctypes.POINTER(STARTUPINFOEXW),
                ctypes.POINTER(PROCESS_INFORMATION),
            )
            _pin(dll, "ResumeThread", wintypes.DWORD, wintypes.HANDLE)
            _pin(dll, "WaitForSingleObject", wintypes.DWORD, wintypes.HANDLE, wintypes.DWORD)
            _pin(dll, "GetExitCodeProcess", wintypes.BOOL, wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD))
            _pin(dll, "TerminateProcess", wintypes.BOOL, wintypes.HANDLE, wintypes.UINT)
            _pin(dll, "OpenProcess", wintypes.HANDLE, wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
            _pin(dll, "CreateJobObjectW", wintypes.HANDLE, wintypes.LPVOID, wintypes.LPCWSTR)
            _pin(
                dll,
                "SetInformationJobObject",
                wintypes.BOOL,
                wintypes.HANDLE,
                ctypes.c_int,
                wintypes.LPVOID,
                wintypes.DWORD,
            )
            _pin(dll, "AssignProcessToJobObject", wintypes.BOOL, wintypes.HANDLE, wintypes.HANDLE)
            _pin(dll, "TerminateJobObject", wintypes.BOOL, wintypes.HANDLE, wintypes.UINT)
            _kernel32_cache = dll
        return _kernel32_cache

    def advapi() -> Any:
        global _advapi32_cache
        if _advapi32_cache is None:
            dll = cast(Any, ctypes).WinDLL("advapi32", use_last_error=True)
            _pin(dll, "FreeSid", wintypes.LPVOID, wintypes.LPVOID)
            _pin(dll, "ConvertStringSidToSidW", wintypes.BOOL, wintypes.LPCWSTR, ctypes.POINTER(wintypes.LPVOID))
            _pin(dll, "GetLengthSid", wintypes.DWORD, wintypes.LPVOID)
            _pin(dll, "CopySid", wintypes.BOOL, wintypes.DWORD, wintypes.LPVOID, wintypes.LPVOID)
            _pin(
                dll,
                "GetNamedSecurityInfoW",
                wintypes.DWORD,
                wintypes.LPCWSTR,
                ctypes.c_int,
                wintypes.DWORD,
                ctypes.POINTER(wintypes.LPVOID),
                ctypes.POINTER(wintypes.LPVOID),
                ctypes.POINTER(wintypes.LPVOID),
                ctypes.POINTER(wintypes.LPVOID),
                ctypes.POINTER(wintypes.LPVOID),
            )
            _pin(
                dll,
                "SetEntriesInAclW",
                wintypes.DWORD,
                wintypes.ULONG,
                ctypes.POINTER(EXPLICIT_ACCESS_W),
                wintypes.LPVOID,
                ctypes.POINTER(wintypes.LPVOID),
            )
            _pin(
                dll,
                "SetNamedSecurityInfoW",
                wintypes.DWORD,
                wintypes.LPWSTR,
                ctypes.c_int,
                wintypes.DWORD,
                wintypes.LPVOID,
                wintypes.LPVOID,
                wintypes.LPVOID,
                wintypes.LPVOID,
            )
            _advapi32_cache = dll
        return _advapi32_cache

    def userenv() -> Any:
        global _userenv_cache
        if _userenv_cache is None:
            dll = cast(Any, ctypes).WinDLL("userenv", use_last_error=True)
            _pin(
                dll,
                "CreateAppContainerProfile",
                ctypes.c_long,
                wintypes.LPCWSTR,
                wintypes.LPCWSTR,
                wintypes.LPCWSTR,
                wintypes.LPVOID,
                wintypes.DWORD,
                ctypes.POINTER(wintypes.LPVOID),
            )
            _pin(
                dll,
                "DeriveAppContainerSidFromAppContainerName",
                ctypes.c_long,
                wintypes.LPCWSTR,
                ctypes.POINTER(wintypes.LPVOID),
            )
            _userenv_cache = dll
        return _userenv_cache
