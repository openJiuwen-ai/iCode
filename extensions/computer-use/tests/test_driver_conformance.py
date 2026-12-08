# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""``ComputerDriver`` behavioral contract that BOTH ``FakeDriver`` and real compiled ``HelperDriver`` must pass."""

from __future__ import annotations

import asyncio
import os
import signal
import subprocess
import sys
import threading
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any, cast

import pytest
from fake_driver import FakeDriver

from icode_computer_use.helper import HelperDriver, discover_helper, pid_alive
from icode_computer_use.helper.process import windows_hidden_kwargs, windows_system_exe
from icode_computer_use.policy import ComputerConfig, Owner
from icode_computer_use.protocol import ComputerDriver, ComputerError, NormalizedStep, ObserveRequest, WaitRequest

_RUN_REAL_HELPER = os.environ.get("ICODE_CUA_RUN_REAL_HELPER", "").strip().lower() in {"1", "true", "yes"}
_CONFIGURED_HELPER = os.environ.get("ICODE_CUA_HELPER", "").strip()
_HELPER_BIN = discover_helper(_CONFIGURED_HELPER) if _RUN_REAL_HELPER else None


def _require_real_helper() -> Path:
    if not _RUN_REAL_HELPER:
        pytest.skip("Set ICODE_CUA_RUN_REAL_HELPER=1 with built native helper to run real-helper conformance")
    if _HELPER_BIN is None:
        pytest.fail(
            "ICODE_CUA_RUN_REAL_HELPER=1 was set, but discover_helper(ICODE_CUA_HELPER) returned None "
            "(refusing false-positive skip)."
        )
    if _CONFIGURED_HELPER:
        assert _HELPER_BIN.resolve() == Path(_CONFIGURED_HELPER).expanduser().resolve()
    return _HELPER_BIN


@dataclass(frozen=True)
class DriverHarness:
    make: Callable[[], ComputerDriver]
    kill: Callable[[Any], None]


def _kill_real_helper(driver: HelperDriver) -> None:
    pid = driver.pid
    assert pid is not None
    if sys.platform == "win32":
        subprocess.run(
            [windows_system_exe("System32", "taskkill.exe"), "/F", "/T", "/PID", str(pid)],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=5,
            check=False,
            **windows_hidden_kwargs(),
        )
    else:
        posix_os = cast(Any, os)
        posix_os.killpg(posix_os.getpgid(pid), signal.SIGKILL)


def _harnesses() -> dict[str, DriverHarness]:
    out: dict[str, DriverHarness] = {
        "fake": DriverHarness(make=FakeDriver, kill=lambda d: d.trigger_disconnect()),
    }
    if _RUN_REAL_HELPER:
        helper_bin = _require_real_helper()
        owner = Owner(("conformance", "session", ""), "session", 0.0)
        cfg = ComputerConfig(helper_path=str(helper_bin), session_idle_seconds=0.0)
        out["helper"] = DriverHarness(
            make=lambda: HelperDriver(owner, cfg),
            kill=_kill_real_helper,
        )
    return out


@pytest.fixture(params=["fake", "helper"] if _RUN_REAL_HELPER else ["fake"])
def harness(request: pytest.FixtureRequest) -> DriverHarness:
    return _harnesses()[str(request.param)]


async def test_start_list_observe_close_and_terminate(harness: DriverHarness) -> None:
    driver = harness.make()
    await driver.start(on_disconnect=lambda: None)
    assert driver.is_open
    apps = await driver.list_apps()
    assert apps.state.platform
    obs = await driver.observe(ObserveRequest(mode="ui_tree", max_depth=3, max_elements=30))
    assert obs.state.display.width >= 0
    await driver.release_held_inputs()
    await driver.close()
    assert not driver.is_open
    driver.terminate_sync()
    driver.terminate_sync()


async def test_terminate_sync_is_safe_before_start(harness: DriverHarness) -> None:
    driver = harness.make()
    driver.terminate_sync()
    assert not driver.is_open


async def test_unexpected_death_is_pushed_once_on_event_loop_thread(harness: DriverHarness) -> None:
    pushes: list[int] = []
    driver = harness.make()
    await driver.start(on_disconnect=lambda: pushes.append(threading.get_ident()))
    harness.kill(driver)
    for _ in range(150):
        if pushes:
            break
        await asyncio.sleep(0.02)
    assert pushes == [threading.get_ident()]
    assert not driver.is_open
    driver.terminate_sync()


async def test_step_failure_preserves_earlier_progress(harness: DriverHarness) -> None:
    driver = harness.make()
    await driver.start()
    out = await driver.act(
        [
            NormalizedStep("wait", timeout_ms=50),
            NormalizedStep("click", ref="e999999"),
        ]
    )
    assert out.steps[0].status == "ok"
    assert out.steps[-1].status == "error"
    assert out.steps[-1].error_code == "stale_ref"
    assert out.stop_reason == "step_failed"
    await driver.close()


def _settled(task: asyncio.Task[Any]) -> None:
    if not task.cancelled():
        task.exception()


async def test_close_makes_an_inflight_operation_finish_promptly(harness: DriverHarness) -> None:
    driver = harness.make()
    await driver.start()
    op = asyncio.create_task(driver.act([NormalizedStep("wait", timeout_ms=10000)]))
    await asyncio.sleep(0.05)
    await asyncio.wait_for(driver.close(), 5)
    done, _ = await asyncio.wait({op}, timeout=2)
    assert op in done, "an operation must never outlive close()"
    _settled(op)


async def test_close_concurrent_with_start_settles_both(harness: DriverHarness) -> None:
    driver = harness.make()
    starting = asyncio.create_task(driver.start())
    await asyncio.sleep(0)
    await asyncio.wait_for(driver.close(), 5)
    done, _ = await asyncio.wait({starting}, timeout=5)
    assert starting in done
    _settled(starting)
    driver.terminate_sync()
    assert not driver.is_open


async def test_real_helper_strict_observe_and_wait_timeout_warning() -> None:
    helper_bin = _require_real_helper()
    owner = Owner(("strict-check", "session", ""), "session", 0.0)
    cfg = ComputerConfig(helper_path=str(helper_bin), session_idle_seconds=0.0)
    drv = HelperDriver(owner, cfg)
    await drv.start()
    try:
        with pytest.raises(ComputerError) as exc:
            await drv.observe(ObserveRequest(mode="ui_tree", window_id="w:deadbeef"))
        assert exc.value.code == "not_found"

        wait_out = await drv.wait(WaitRequest(until="window", app_id="nonexistent_cua_app_xyz", timeout_ms=150))
        assert "timed out" in wait_out.warning.lower()
    finally:
        await drv.close()


async def test_real_helper_leaves_zero_orphan_processes_on_close_and_kill() -> None:
    helper_bin = _require_real_helper()
    owner = Owner(("orphan-check", "session", ""), "session", 0.0)
    cfg = ComputerConfig(helper_path=str(helper_bin), session_idle_seconds=0.0)

    drv = HelperDriver(owner, cfg)
    await drv.start()
    pid = drv.pid
    assert pid is not None and pid_alive(pid)
    await drv.close()
    assert not drv.is_open
    assert not pid_alive(pid), f"Helper process {pid} survived close()"

    drv2 = HelperDriver(owner, cfg)
    await drv2.start()
    pid2 = drv2.pid
    assert pid2 is not None and pid_alive(pid2)
    drv2.terminate_sync()
    assert not drv2.is_open
    assert not pid_alive(pid2), f"Helper process {pid2} survived terminate_sync()"
