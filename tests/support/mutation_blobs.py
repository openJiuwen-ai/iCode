# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Inject backup read failures without leaving unreadable files behind."""

from __future__ import annotations

import errno
from pathlib import Path
from unittest.mock import MagicMock, mock_open

import pytest


def fail_blob_reads(monkeypatch: pytest.MonkeyPatch, paths: set[Path], *, on_open: bool = False) -> MagicMock:
    """Let backup opens succeed but fail their reads, or refuse the open itself."""
    open_file = Path.open
    broken_stream = mock_open(read_data=b"")
    broken_stream.return_value.read.side_effect = OSError(errno.EIO, "blob read failed")

    def open_blob(path, mode="r", buffering=-1, encoding=None, errors=None, newline=None):
        if path in paths:
            if on_open:
                raise PermissionError("backup unreadable")
            return broken_stream()
        return open_file(path, mode, buffering, encoding, errors, newline)

    monkeypatch.setattr(Path, "open", open_blob)
    return broken_stream
