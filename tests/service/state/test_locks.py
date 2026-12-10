# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Active-session owner diagnostics must not scan the system process table."""

from __future__ import annotations

import json
import os
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import psutil
import pytest

from chrys.foundation.i18n.formatting import sanitize_legacy_scalar
from chrys.service.state import locks
from chrys.service.state.locks import ActiveSessionGuard
from chrys.service.state.store import JsonFileStateStore


def test_owner_metadata_reads_parent_without_enumerating_processes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    parent_pid = os.getppid()
    if parent_pid <= 0:
        pytest.skip("process has no parent to inspect")
    expected = sanitize_legacy_scalar(psutil.Process(parent_pid).name())[:128]
    # A cold psutil Process.parent() initializes its lowest PID by enumerating
    # every process. On a busy host that can consume the entire startup budget.
    monkeypatch.setattr(psutil, "_LOWEST_PID", None)
    enumeration = Mock(side_effect=AssertionError("startup enumerated every process"))
    monkeypatch.setattr(psutil, "pids", enumeration)
    store = JsonFileStateStore(tmp_path)
    guard = ActiveSessionGuard(store)
    try:
        assert guard.ensure("session") is True
        owner = json.loads(store.active_owner_path("session").read_text(encoding="utf-8"))
        assert owner["parent_name"] == expected
        enumeration.assert_not_called()
    finally:
        guard.release()


@pytest.mark.parametrize("failure", [psutil.AccessDenied(42), psutil.NoSuchProcess(42), OSError("parent unavailable")])
def test_parent_lookup_failure_keeps_session_ownership(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, failure
) -> None:
    process = Mock(side_effect=failure)
    monkeypatch.setattr(psutil, "Process", process)
    store = JsonFileStateStore(tmp_path)
    guard = ActiveSessionGuard(store)
    try:
        assert guard.ensure("session") is True
        owner = json.loads(store.active_owner_path("session").read_text(encoding="utf-8"))
        assert owner["pid"] == os.getpid()
        assert "parent_name" not in owner
        process.assert_called_once_with(os.getppid())
        assert guard.owns("session")
    finally:
        guard.release()


def test_missing_parent_does_not_inspect_pid_zero(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(locks, "os", SimpleNamespace(getpid=os.getpid, getppid=lambda: 0))
    process = Mock(side_effect=AssertionError("PID zero is not the parent"))
    monkeypatch.setattr(psutil, "Process", process)
    store = JsonFileStateStore(tmp_path)
    guard = ActiveSessionGuard(store)
    try:
        assert guard.ensure("session") is True
        owner = json.loads(store.active_owner_path("session").read_text(encoding="utf-8"))
        assert "parent_name" not in owner
        process.assert_not_called()
    finally:
        guard.release()
