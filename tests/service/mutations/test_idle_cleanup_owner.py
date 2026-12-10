# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""POSIX cleanup keeps owner and descriptor inheritance protections."""

from __future__ import annotations

import os
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from chrys.service.mutations import idle_cleanup
from tests.support.waiting import wait_for


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX ownership and descriptors")
def test_unlink_batch_refuses_foreign_owner(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    blob = tmp_path / ("a" * 64)
    blob.write_bytes(b"backup")
    root_stat = tmp_path.stat()
    st = blob.stat()
    original_stat = os.stat

    def foreign_stat(path, **kwargs):
        if kwargs.get("dir_fd") is not None:
            return SimpleNamespace(
                st_mode=st.st_mode,
                st_dev=st.st_dev,
                st_ino=st.st_ino,
                st_size=st.st_size,
                st_mtime_ns=st.st_mtime_ns,
                st_ctime_ns=st.st_ctime_ns,
                st_uid=os.geteuid() + 1,
            )
        return original_stat(path, **kwargs)

    monkeypatch.setattr(idle_cleanup.os, "stat", foreign_stat)
    assert not idle_cleanup._unlink_batch(
        tmp_path,
        (root_stat.st_dev, root_stat.st_ino),
        [(blob.name, blob, (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns))],
    )
    assert blob.read_bytes() == b"backup"


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX descriptors")
def test_verified_directory_descriptor_is_close_on_exec(tmp_path: Path) -> None:
    st = tmp_path.stat()
    fd = idle_cleanup._open_verified_dir_fd(tmp_path, (st.st_dev, st.st_ino))
    assert fd is not None
    try:
        assert not os.get_inheritable(fd)
    finally:
        os.close(fd)


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX ctime signature")
async def test_unlink_refuses_in_place_rewrite_with_restored_mtime(tmp_path: Path) -> None:
    blob = tmp_path / ("a" * 64)
    blob.write_bytes(b"backup")
    st = blob.stat()
    signature = idle_cleanup._regular_file_signature(blob)
    assert signature is not None

    def rewritten_on_a_new_tick() -> bool:
        blob.write_bytes(b"edited")
        os.utime(blob, ns=(st.st_atime_ns, st.st_mtime_ns))
        return blob.stat().st_ctime_ns != st.st_ctime_ns

    # Two writes can share a filesystem timestamp tick even with ns stat fields.
    # Establish this test's ctime-only change before asking the cleanup to detect it.
    await wait_for(rewritten_on_a_new_tick, description="rewrite has changed ctime while preserving mtime")
    directory = tmp_path.stat()
    assert not idle_cleanup._unlink_batch(
        tmp_path,
        (directory.st_dev, directory.st_ino),
        [(blob.name, blob, signature)],
    )
    assert blob.read_bytes() == b"edited"
