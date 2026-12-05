# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shared fixtures for engine tests."""

from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path

import pytest

from chrys.foundation.platform import get_platform
from tests.support.gc_isolation import earlier_tests_heap_frozen


@pytest.fixture
def frozen_earlier_heap() -> Iterator[None]:
    """Keep prior tests' heap out of timed engine lifecycle handshakes.

    Reclaim discarded objects before freezing survivors; collections inside
    the test still cover everything that test allocates, with the same wait budgets.
    """
    with earlier_tests_heap_frozen(collect_first=True):
        yield


@pytest.fixture
def _isolate_hook_config_dir(_isolate_platform_config_dir: None) -> Path:
    """Expose the already isolated platform directory to hook-writing tests."""
    return get_platform().config_dir


@pytest.fixture(autouse=True)
def _workspace_change_notice_off(monkeypatch: pytest.MonkeyPatch) -> None:
    """Disable advisory scans for engine tests that load settings from the env.

    These tests build real engines whose workspace is the developer
    checkout; the default-enabled notice would capture and diff it with
    Git subprocesses on every turn — pure overhead that pushes slow CI
    hosts past fixed polling timeouts. Direct ``Settings(...)`` construction
    does not read this environment variable: mock factories must explicitly
    pass ``workspace_change_notice=False``. Notice tests use explicit
    ``Settings(workspace_change_notice=True)``.
    """
    monkeypatch.setenv("CHRYS_WORKSPACE_CHANGE_NOTICE", "0")
