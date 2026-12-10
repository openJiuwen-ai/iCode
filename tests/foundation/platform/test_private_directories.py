# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Private directory creation keeps the user SID across Windows elevation."""

from __future__ import annotations

import ctypes
import errno
import os
import stat
from ctypes import wintypes
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from chrys.foundation.platform import files


@pytest.mark.parametrize("directory,flags", [(False, ""), (True, "OICI")])
def test_descriptor_explicitly_names_user_as_owner_and_trustee(monkeypatch, directory, flags) -> None:
    sid = "S-1-5-21-123-456-789-1001"
    sid_buffer = ctypes.create_unicode_buffer(sid)
    freed = []
    sd = 1234
    sddls = []

    def encode_sid(_sid, output):
        ctypes.cast(output, ctypes.POINTER(wintypes.LPWSTR))[0] = ctypes.cast(sid_buffer, wintypes.LPWSTR)
        return True

    def convert(sddl, _revision, output, _size):
        sddls.append(sddl)
        ctypes.cast(output, ctypes.POINTER(wintypes.LPVOID))[0] = sd
        return True

    api = SimpleNamespace(
        advapi32=SimpleNamespace(
            ConvertSidToStringSidW=encode_sid,
            ConvertStringSecurityDescriptorToSecurityDescriptorW=convert,
        ),
        kernel32=SimpleNamespace(CloseHandle=Mock(), LocalFree=freed.append),
    )
    monkeypatch.setattr(files, "_windows_current_user_sid", lambda _api: (55, object(), object()))
    result = files._windows_owner_only_descriptor(api, directory=directory)
    assert result.value == sd
    assert sddls == [f"O:{sid}D:P(A;{flags};FA;;;{sid})"]
    api.kernel32.CloseHandle.assert_called_once_with(55)
    assert len(freed) == 1  # SID string is freed; descriptor is owned by caller.


def _windows_creation(monkeypatch, error):
    calls = []
    descriptor = 1234

    def create(path, attributes):
        attrs = ctypes.cast(attributes, ctypes.POINTER(files._SecurityAttributes)).contents
        calls.append((path, attrs.security_descriptor, attrs.inherit_handle))
        return error == 0

    free = Mock()
    api = SimpleNamespace(kernel32=SimpleNamespace(CreateDirectoryW=create, LocalFree=free))
    monkeypatch.setattr(files, "_is_windows", lambda: True)
    monkeypatch.setattr(files, "_windows_file_api", lambda: api)
    build = Mock(return_value=descriptor)
    monkeypatch.setattr(files, "_windows_owner_only_descriptor", build)
    monkeypatch.setattr(files, "_windows_stat_file_attributes", lambda _info: 0)
    monkeypatch.setattr(
        files,
        "ctypes",
        SimpleNamespace(
            sizeof=ctypes.sizeof,
            byref=ctypes.byref,
            get_last_error=lambda: error,
        ),
    )
    # Windows error mapping is supplied by the OS; keep the same classes on POSIX.
    monkeypatch.setattr(
        files,
        "_windows_os_error",
        lambda code, path: OSError(
            errno.EEXIST if code == 183 else errno.EACCES,
            "Win32 creation failed",
            str(path),
        ),
    )
    return calls, free, build, api


def test_windows_creation_passes_descriptor_and_frees_it(tmp_path, monkeypatch) -> None:
    calls, free, build, api = _windows_creation(monkeypatch, 0)
    target = tmp_path / "session" / "private"
    files.create_owner_only_directory(target, parents=True)
    assert target.parent.is_dir()
    assert calls == [(str(target), 1234, False)]
    build.assert_called_once_with(api, directory=True)
    free.assert_called_once_with(1234)


@pytest.mark.parametrize(
    "kind,exist_ok,accepted",
    [
        ("directory", True, True),
        ("directory", False, False),
        ("file", True, False),
    ],
)
def test_windows_existing_entries_preserve_exclusive_creation(tmp_path, monkeypatch, kind, exist_ok, accepted) -> None:
    target = tmp_path / "existing"
    if kind == "directory":
        target.mkdir()
    else:
        target.touch()
    _calls, free, _build, _api = _windows_creation(monkeypatch, 183)
    if accepted:
        files.create_owner_only_directory(target, exist_ok=exist_ok)
    else:
        with pytest.raises(FileExistsError):
            files.create_owner_only_directory(target, exist_ok=exist_ok)
    free.assert_called_once_with(1234)


def test_windows_creation_propagates_denial_and_frees_descriptor(tmp_path, monkeypatch) -> None:
    _calls, free, _build, _api = _windows_creation(monkeypatch, 5)
    with pytest.raises(PermissionError):
        files.create_owner_only_directory(tmp_path / "denied", exist_ok=True)
    free.assert_called_once_with(1234)


def test_windows_existing_reparse_directory_is_refused(tmp_path, monkeypatch) -> None:
    target = tmp_path / "reparse"
    target.mkdir()
    _windows_creation(monkeypatch, 183)
    monkeypatch.setattr(files, "_windows_stat_file_attributes", lambda _info: stat.FILE_ATTRIBUTE_REPARSE_POINT)
    with pytest.raises(FileExistsError):
        files.create_owner_only_directory(target, exist_ok=True)


def test_private_directory_posix_creation_and_exclusivity(tmp_path) -> None:
    target = tmp_path / "session" / "private"
    files.create_owner_only_directory(target, parents=True)
    assert target.is_dir()
    if os.name != "nt":
        assert stat.S_IMODE(target.stat().st_mode) == 0o700
    files.create_owner_only_directory(target, exist_ok=True)
    with pytest.raises(FileExistsError):
        files.create_owner_only_directory(target)


@pytest.mark.skipif(os.name != "nt", reason="Native Windows directory ACLs")
def test_windows_directory_owner_and_inheritable_ace_are_token_user(tmp_path: Path) -> None:
    target = tmp_path / "private"
    files.create_owner_only_directory(target)
    api = files._windows_file_api()
    token, _buffer, sid = files._windows_current_user_sid(api)
    # READ_CONTROL, share all, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS.
    handle = api.kernel32.CreateFileW(str(target), 0x20000, 7, None, 3, 0x02000000, None)
    assert handle != wintypes.HANDLE(-1).value
    descriptor = wintypes.LPVOID()
    owner = wintypes.LPVOID()
    dacl = wintypes.LPVOID()
    try:
        assert (
            api.advapi32.GetSecurityInfo(
                handle, 1, 5, ctypes.byref(owner), None, ctypes.byref(dacl), None, ctypes.byref(descriptor)
            )
            == 0
        )
        assert api.advapi32.EqualSid(owner, sid)
        control = wintypes.WORD()
        revision = wintypes.DWORD()
        assert api.advapi32.GetSecurityDescriptorControl(descriptor, ctypes.byref(control), ctypes.byref(revision))
        assert control.value & 0x1000
        info = files._AclSizeInformation()
        assert api.advapi32.GetAclInformation(dacl, ctypes.byref(info), ctypes.sizeof(info), 2)
        assert info.ace_count == 1
        raw = wintypes.LPVOID()
        assert api.advapi32.GetAce(dacl, 0, ctypes.byref(raw))
        ace = ctypes.cast(raw, ctypes.POINTER(files._AccessAllowedAce)).contents
        assert ace.header.ace_type == 0
        assert ace.header.ace_flags & 3 == 3  # OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE
        assert ace.mask & 0x1F01FF == 0x1F01FF  # FILE_ALL_ACCESS
        assert api.advapi32.EqualSid(ctypes.byref(ace, files._AccessAllowedAce.sid_start.offset), sid)
    finally:
        if descriptor:
            api.kernel32.LocalFree(descriptor)
        api.kernel32.CloseHandle(handle)
        api.kernel32.CloseHandle(token)
    files.create_owner_only_directory(target, exist_ok=True)
    child = target / "inherited.txt"
    child.write_bytes(b"same user")
    assert child.read_bytes() == b"same user"


@pytest.mark.parametrize("caller", ["trajectory", "spill", "documents", "sandbox"])
def test_private_directory_callers_use_explicit_windows_descriptor(tmp_path, monkeypatch, caller) -> None:
    from chrys.foundation.trajectory.keys import ensure_owner_only_directory
    from chrys.service.sandbox import supervisor
    from chrys.service.tools import spill
    from chrys.service.tools.builtins.doc_converter.artifacts import prepare_document_artifact_root

    calls, _free, _build, api = _windows_creation(monkeypatch, 0)
    record_create = api.kernel32.CreateDirectoryW

    def create(path, attributes):
        record_create(path, attributes)
        Path(path).mkdir()
        return True

    api.kernel32.CreateDirectoryW = create
    target = tmp_path / "private"
    if caller == "trajectory":
        ensure_owner_only_directory(target)
    elif caller == "spill":
        spill._ensure_owner_only_directory(target)
    elif caller == "documents":
        prepare_document_artifact_root(target)
    else:
        monkeypatch.setattr(supervisor, "_engine_homes_root", lambda: target)
        home = supervisor._new_engine_home()
        try:
            assert Path(home).is_dir()
        finally:
            supervisor._remove_engine_home_now(home)
    assert len(calls) == (2 if caller == "sandbox" else 1)
    assert all(descriptor == 1234 for _path, descriptor, _inherit in calls)
