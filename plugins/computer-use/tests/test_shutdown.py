# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Exercise shutdown evidence across real JSONL pipes, deadlines and owner changes."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest
from icode_computer_use.helper.driver import HelperDriver
from icode_computer_use.lease import DesktopLease
from icode_computer_use.policy import ComputerConfig, Owner
from icode_computer_use.protocol import ComputerError, NormalizedStep
from icode_computer_use.runtime import ComputerRegistry

A = Owner(("owner-a", "session", ""), "session", 0.0)
B = Owner(("owner-b", "session", ""), "session", 0.0)

_PEER = """
import json, sys, time
mode = sys.argv[1]
for line in sys.stdin:
    req = json.loads(line)
    method = req["method"]
    if method == "act":
        continue
    reply = dict(id=req["id"], ok=True, result=dict(state=dict(platform="windows")))
    if method == "shutdown":
        if mode == "silent":
            time.sleep(10)
        if mode in ("failed", "delayed"):
            if mode == "delayed":
                time.sleep(0.38)
            reply.update(ok=False, error=dict(code="unavailable", message="Failed to release held inputs: left_mouse"))
        else:
            reply["result"] = dict(shutdown=mode != "unknown")
    print(json.dumps(reply), flush=True)
    if method == "shutdown":
        if mode in ("delayed", "slow"):
            time.sleep(10)
        break
"""


def registry_for(path: Path, mode: str, timeout: float) -> tuple[ComputerRegistry, list[HelperDriver]]:
    drivers = []

    def factory(owner: Owner, config: ComputerConfig) -> HelperDriver:
        argv = [
            getattr(sys, "_base_executable", sys.executable),
            "-u",
            "-c",
            _PEER,
            mode if owner.key == A.key else "ok",
        ]
        driver = HelperDriver(owner, config, helper_argv=argv)
        drivers.append(driver)
        return driver

    cfg = ComputerConfig(lease_dir=str(path), session_idle_seconds=0, op_timeout=0.12, close_timeout=timeout)
    return ComputerRegistry(factory=factory, config=cfg), drivers


async def test_operation_timeout_keeps_observed_error_before_exit(tmp_path: Path) -> None:
    reg, drivers = registry_for(tmp_path, "delayed", 0.5)
    try:
        with pytest.raises(ComputerError) as caught:
            await reg.run(A, lambda d: d.act([NormalizedStep("wait", timeout_ms=1)]))
        error = caught.value
        assert error.code == "timeout"
        assert "left_mouse" in error.cleanup_warning
        assert "still settling" in error.message
        assert "exited" not in error.message and "lease released" not in error.message
        assert drivers[0].peek_shutdown().release == "failed"
        # Join the same close if its background reaper is still running.
        try:
            assert not await reg.close(A.key)
        except ComputerError as cleanup:
            assert "left_mouse" in cleanup.message
        assert not drivers[0].is_open
        lease = DesktopLease(tmp_path)
        lease.acquire("after-timeout")
        lease.release()
    finally:
        reg.terminate_all_sync()


@pytest.mark.parametrize("timeout", [0.5, 8.0], ids=["registry-kill", "driver-kill"])
async def test_ack_survives_forceful_exit(tmp_path: Path, timeout: float) -> None:
    reg, drivers = registry_for(tmp_path, "slow", timeout)
    try:
        await reg.run(A, lambda d: d.list_apps())
        with pytest.raises(ComputerError, match="forcefully terminated") as caught:
            await reg.close(A.key)
        assert "after confirmed input release" in caught.value.message
        assert "without confirming" not in caught.value.message
        assert drivers[0].peek_shutdown().release == "confirmed"
        assert drivers[0].peek_shutdown().forced
        assert not drivers[0].is_open
    finally:
        reg.terminate_all_sync()


@pytest.mark.parametrize("mode", ["ok", "slow", "failed", "unknown", "silent"])
async def test_reclaim_checks_release_before_spawning_next_owner(
    tmp_path: Path, mode: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    from chrys.extensions import ToolContext, ToolError
    from icode_computer_use import adapter

    reg, drivers = registry_for(tmp_path, mode, 0.5)
    monkeypatch.setattr(adapter, "registry", reg)
    a = ToolContext.for_testing(tmp_path, data_dir=tmp_path / "data", session_id=A.key[0], invocation_type="turn")
    b = ToolContext.for_testing(tmp_path, data_dir=tmp_path / "data", session_id=B.key[0], invocation_type="turn")
    try:
        await adapter.computer_list_apps(a)
        if mode in ("failed", "unknown", "silent"):
            with pytest.raises(ToolError, match="Check the desktop") as caught:
                await adapter.computer_clipboard(b, action="write", text="new")
            assert caught.value.code == "blocked"
            message = str(caught.value)
            assert "Effects may be unknown" not in message and "No new operation was sent" in message
            assert "left_mouse" not in message and "owner-a" not in message
            assert len(drivers) == 1
        # A fresh explicit request after checking the desktop is allowed.
        assert "action=write chars=3" in await adapter.computer_clipboard(b, action="write", text="new")
        assert not drivers[0].is_open
        assert len(drivers) == 2
        assert await reg.close(B.key)
    finally:
        reg.terminate_all_sync()


async def test_exit_before_worker_cleanup_does_not_release_lease(tmp_path: Path) -> None:
    import asyncio
    import threading

    from fake_driver import FakeDriver

    finish = threading.Event()

    class SlowFinalizer(FakeDriver):
        def finalize_exit(self) -> None:
            finish.wait(timeout=5)

    driver = SlowFinalizer()
    config = ComputerConfig(lease_dir=str(tmp_path), session_idle_seconds=0, op_timeout=0.05, close_timeout=0.2)
    reg = ComputerRegistry(factory=lambda owner, config: driver, config=config)
    contender = DesktopLease(tmp_path)
    try:
        with pytest.raises(ComputerError, match="helper exited; desktop remains reserved") as caught:
            await reg.run(A, lambda d: asyncio.Event().wait())
        assert caught.value.code == "timeout"
        assert not driver.is_open
        with pytest.raises(ComputerError) as busy:
            contender.acquire("other")
        assert busy.value.code == "lease_busy"
    finally:
        finish.set()
        await reg.close(A.key)
    contender.acquire("other")
    contender.release()
