# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Declarative Win32 ABI constants, struct layouts, and DLL bindings for ``sandbox_win32``."""

from __future__ import annotations

import ctypes
import sys
from typing import Any, Final, cast

# AppContainer profile identity
APPCONTAINER_PROFILE_NAME: Final = "icode.browser-js.v3"
APPCONTAINER_DISPLAY_NAME: Final = "iCode Browser JS Sandbox v3"
APPCONTAINER_DESCRIPTION: Final = "Zero-capability AppContainer profile for iCode Browser Use v0.3."
ALL_APP_PACKAGES_SID: Final = "S-1-15-2-1"

# ACL and security descriptor constants
SE_FILE_OBJECT: Final = 1
DACL_SECURITY_INFORMATION: Final = 4
GRANT_ACCESS: Final = 1
NO_INHERITANCE: Final = 0
SUB_CONTAINERS_AND_OBJECTS_INHERIT: Final = 3
TRUSTEE_IS_SID: Final = 0
TRUSTEE_IS_UNKNOWN: Final = 0
TRUSTEE_IS_WELL_KNOWN_GROUP: Final = 5
FILE_READ_EXEC_RIGHTS: Final = 0x001200A9
FILE_ALL_ACCESS_RIGHTS: Final = 0x001F01FF

# Process, startup, attribute, and pipe flags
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
SYNCHRONIZE_ACCESS: Final = 0x00100000

# JobObject limit configuration
JOB_OBJECT_EXTENDED_LIMIT_CLASS: Final = 9
JOB_OBJECT_LIMIT_ACTIVE_PROCESS: Final = 0x00000008
JOB_OBJECT_LIMIT_PROCESS_MEMORY: Final = 0x00000100
JOB_OBJECT_LIMIT_JOB_MEMORY: Final = 0x00000200
JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: Final = 0x00002000

# Wait results, Win32/HRESULT error codes, and sentinel handle
WAIT_OBJECT_0: Final = 0
WAIT_TIMEOUT: Final = 0x00000102
ERROR_ACCESS_DENIED: Final = 5
ERROR_BROKEN_PIPE: Final = 109
ERROR_NO_DATA: Final = 232
ERROR_ALREADY_EXISTS_HRESULT: Final = 0x800700B7
INVALID_HANDLE_VALUE: Final = ctypes.c_void_p(-1).value


if sys.platform == "win32":
    from ctypes import wintypes

    _B = wintypes.BOOL
    _DW = wintypes.DWORD
    _H = wintypes.HANDLE
    _HL = wintypes.HLOCAL
    _I = ctypes.c_int
    _I64 = ctypes.c_int64
    _L = ctypes.c_long
    _LPCV = wintypes.LPCVOID
    _LPCW = wintypes.LPCWSTR
    _LPW = wintypes.LPWSTR
    _P = wintypes.LPVOID
    _SZ = ctypes.c_size_t
    _U = wintypes.UINT
    _U64 = ctypes.c_uint64
    _UL = wintypes.ULONG
    _W = wintypes.WORD
    _PTR = ctypes.POINTER

    def _abi_struct(name: str, layout: tuple[tuple[str, Any], ...]) -> type[Any]:
        return type(name, (ctypes.Structure,), {"_fields_": list(layout)})

    # ACL structures
    _TrusteeW = _abi_struct(
        "_TrusteeW",
        (
            ("pMultipleTrustee", _P),
            ("MultipleTrusteeOperation", _I),
            ("TrusteeForm", _I),
            ("TrusteeType", _I),
            ("ptstrName", _P),
        ),
    )
    EXPLICIT_ACCESS_W = _abi_struct(
        "EXPLICIT_ACCESS_W",
        (
            ("grfAccessPermissions", _DW),
            ("grfAccessMode", _I),
            ("grfInheritance", _DW),
            ("Trustee", _TrusteeW),
        ),
    )

    # JobObject structures
    _JobBasicLimits = _abi_struct(
        "_JobBasicLimits",
        (
            ("PerProcessUserTimeLimit", _I64),
            ("PerJobUserTimeLimit", _I64),
            ("LimitFlags", _DW),
            ("MinimumWorkingSetSize", _SZ),
            ("MaximumWorkingSetSize", _SZ),
            ("ActiveProcessLimit", _DW),
            ("Affinity", _SZ),
            ("PriorityClass", _DW),
            ("SchedulingClass", _DW),
        ),
    )
    _JobIoCounters = _abi_struct(
        "_JobIoCounters",
        (
            ("ReadOperationCount", _U64),
            ("WriteOperationCount", _U64),
            ("OtherOperationCount", _U64),
            ("ReadTransferCount", _U64),
            ("WriteTransferCount", _U64),
            ("OtherTransferCount", _U64),
        ),
    )
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION = _abi_struct(
        "JOBOBJECT_EXTENDED_LIMIT_INFORMATION",
        (
            ("BasicLimitInformation", _JobBasicLimits),
            ("IoInfo", _JobIoCounters),
            ("ProcessMemoryLimit", _SZ),
            ("JobMemoryLimit", _SZ),
            ("PeakProcessMemoryUsed", _SZ),
            ("PeakJobMemoryUsed", _SZ),
        ),
    )

    # Process and AppContainer launch structures
    SECURITY_ATTRIBUTES = _abi_struct(
        "SECURITY_ATTRIBUTES",
        (
            ("nLength", _DW),
            ("lpSecurityDescriptor", _P),
            ("bInheritHandle", _B),
        ),
    )
    SECURITY_CAPABILITIES = _abi_struct(
        "SECURITY_CAPABILITIES",
        (
            ("AppContainerSid", _P),
            ("Capabilities", _P),
            ("CapabilityCount", _DW),
            ("Reserved", _DW),
        ),
    )
    _StartupInfoW = _abi_struct(
        "_StartupInfoW",
        (
            ("cb", _DW),
            ("lpReserved", _LPW),
            ("lpDesktop", _LPW),
            ("lpTitle", _LPW),
            ("dwX", _DW),
            ("dwY", _DW),
            ("dwXSize", _DW),
            ("dwYSize", _DW),
            ("dwXCountChars", _DW),
            ("dwYCountChars", _DW),
            ("dwFillAttribute", _DW),
            ("dwFlags", _DW),
            ("wShowWindow", _W),
            ("cbReserved2", _W),
            ("lpReserved2", _P),
            ("hStdInput", _H),
            ("hStdOutput", _H),
            ("hStdError", _H),
        ),
    )
    STARTUPINFOEXW = _abi_struct(
        "STARTUPINFOEXW",
        (
            ("StartupInfo", _StartupInfoW),
            ("lpAttributeList", _P),
        ),
    )
    PROCESS_INFORMATION = _abi_struct(
        "PROCESS_INFORMATION",
        (
            ("hProcess", _H),
            ("hThread", _H),
            ("dwProcessId", _DW),
            ("dwThreadId", _DW),
        ),
    )

    _FuncSpec = tuple[str, Any, tuple[Any, ...]]
    _DLL_CACHE: dict[str, Any] = {}

    def _bind_dll(dll_name: str, specs: tuple[_FuncSpec, ...]) -> Any:
        cached = _DLL_CACHE.get(dll_name)
        if cached is not None:
            return cached
        dll = cast(Any, ctypes).WinDLL(dll_name, use_last_error=True)
        for symbol, restype, argtypes in specs:
            entry = getattr(dll, symbol)
            entry.restype = restype
            entry.argtypes = list(argtypes)
        _DLL_CACHE[dll_name] = dll
        return dll

    _USERENV_SPECS: Final[tuple[_FuncSpec, ...]] = (
        ("CreateAppContainerProfile", _L, (_LPCW, _LPCW, _LPCW, _P, _DW, _PTR(_P))),
        ("DeriveAppContainerSidFromAppContainerName", _L, (_LPCW, _PTR(_P))),
    )

    _ADVAPI32_SPECS: Final[tuple[_FuncSpec, ...]] = (
        ("FreeSid", _P, (_P,)),
        ("ConvertStringSidToSidW", _B, (_LPCW, _PTR(_P))),
        ("GetLengthSid", _DW, (_P,)),
        ("CopySid", _B, (_DW, _P, _P)),
        ("GetNamedSecurityInfoW", _DW, (_LPCW, _I, _DW, _PTR(_P), _PTR(_P), _PTR(_P), _PTR(_P), _PTR(_P))),
        ("SetEntriesInAclW", _DW, (_UL, _PTR(EXPLICIT_ACCESS_W), _P, _PTR(_P))),
        ("SetNamedSecurityInfoW", _DW, (_LPW, _I, _DW, _P, _P, _P, _P)),
    )

    _KERNEL32_SPECS: Final[tuple[_FuncSpec, ...]] = (
        # JobObject APIs
        ("CreateJobObjectW", _H, (_P, _LPCW)),
        ("SetInformationJobObject", _B, (_H, _I, _P, _DW)),
        ("AssignProcessToJobObject", _B, (_H, _H)),
        ("TerminateJobObject", _B, (_H, _U)),
        # Process and thread lifecycle APIs
        (
            "CreateProcessW",
            _B,
            (_LPCW, _LPW, _P, _P, _B, _DW, _P, _LPCW, _PTR(STARTUPINFOEXW), _PTR(PROCESS_INFORMATION)),
        ),
        ("OpenProcess", _H, (_DW, _B, _DW)),
        ("ResumeThread", _DW, (_H,)),
        ("WaitForSingleObject", _DW, (_H, _DW)),
        ("GetExitCodeProcess", _B, (_H, _PTR(_DW))),
        ("TerminateProcess", _B, (_H, _U)),
        # ProcThread attribute list APIs
        ("InitializeProcThreadAttributeList", _B, (_P, _DW, _DW, _PTR(_SZ))),
        ("UpdateProcThreadAttribute", _B, (_P, _DW, _SZ, _P, _SZ, _P, _P)),
        ("DeleteProcThreadAttributeList", None, (_P,)),
        # Pipe and handle APIs
        ("CreatePipe", _B, (_PTR(_H), _PTR(_H), _PTR(SECURITY_ATTRIBUTES), _DW)),
        ("SetHandleInformation", _B, (_H, _DW, _DW)),
        ("ReadFile", _B, (_H, _P, _DW, _PTR(_DW), _P)),
        ("WriteFile", _B, (_H, _LPCV, _DW, _PTR(_DW), _P)),
        ("PeekNamedPipe", _B, (_H, _P, _DW, _PTR(_DW), _PTR(_DW), _PTR(_DW))),
        ("CloseHandle", _B, (_H,)),
        ("LocalFree", _HL, (_HL,)),
    )

    def userenv() -> Any:
        return _bind_dll("userenv", _USERENV_SPECS)

    def advapi() -> Any:
        return _bind_dll("advapi32", _ADVAPI32_SPECS)

    def k32() -> Any:
        return _bind_dll("kernel32", _KERNEL32_SPECS)
