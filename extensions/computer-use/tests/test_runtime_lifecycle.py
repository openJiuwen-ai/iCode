# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""RC1-RC6 runtime lifecycle, DesktopLease contention & stale recovery, and input-release guarantees."""

from __future__ import annotations

import asyncio
import threading
from pathlib import Path

import pytest
from fake_driver import FakeDriver

from icode_computer_use.policy import ComputerConfig, Owner
from icode_computer_use.protocol import ComputerError, NormalizedStep
from icode_computer_use.runtime import ComputerRegistry, DesktopLease


async def test_desktop_lease_kernel_lock_excludes_contender_and_releases_cleanly(tmp_path: Path) -> None:
    lease_dir = tmp_path / "lease"
    lease = DesktopLease(lease_dir)
    lease.acquire("sess-live")
    assert lease.held
    assert lease.path.is_file()

    # A second lease instance contending on the same kernel lock fails fast with lease_busy.
    contender = DesktopLease(lease_dir)
    with pytest.raises(ComputerError) as exc:
        contender.acquire("other-owner")
    assert exc.value.code == "lease_busy"

    lease.release()
    assert not lease.held

    # Immediately acquirable after release (or kernel auto-release on crash) with zero stale-file TOCTOU.
    contender.acquire("other-owner")
    assert contender.held
    contender.release()


async def test_factory_failure_releases_desktop_lease_without_leaking(tmp_path: Path) -> None:
    def broken_factory(_owner: Owner, _cfg: ComputerConfig) -> FakeDriver:
        raise ComputerError("unavailable", "Simulated factory crash")

    lease_dir = tmp_path / "lease"
    cfg = ComputerConfig(lease_dir=str(lease_dir), session_idle_seconds=0.0)
    reg = ComputerRegistry(factory=broken_factory, config=cfg)
    owner = Owner(("s1", "session", ""), "session", 0.0)

    with pytest.raises(ComputerError) as exc:
        await reg.run(owner, lambda d: d.list_apps())
    assert exc.value.code == "unavailable"

    # Another contender must be able to acquire the lease immediately (no leaked lock).
    contender = DesktopLease(lease_dir)
    contender.acquire("after-failure")
    assert contender.held
    contender.release()


async def test_singleton_desktop_reclaims_idle_owner_and_blocks_active_owner(tmp_path: Path) -> None:
    created: list[FakeDriver] = []

    def factory(_owner: Owner, _cfg: ComputerConfig) -> FakeDriver:
        drv = FakeDriver()
        created.append(drv)
        return drv

    cfg = ComputerConfig(lease_dir=str(tmp_path / "lease"), session_idle_seconds=0.0, invocation_idle_seconds=0.0)
    reg = ComputerRegistry(factory=factory, config=cfg)
    owner_a = Owner(("s1", "session", ""), "session", 0.0)
    owner_b = Owner(("s1", "sub_agent", "sub-1"), "invocation", 0.0)

    # Owner A starts and goes idle.
    await reg.run(owner_a, lambda d: d.list_apps())
    assert len(created) == 1 and created[0].is_open

    # Owner B cleanly reclaims idle Owner A (closing & releasing held inputs) and starts its own helper.
    await reg.run(owner_b, lambda d: d.list_apps())
    assert len(created) == 2
    assert not created[0].is_open and created[0].close_calls == 1 and created[0].release_calls >= 1
    assert created[1].is_open

    # While Owner B is actively running a slow step, Owner A fails fast with lease_busy.
    slow = asyncio.create_task(
        reg.run(owner_b, lambda d: d.act([NormalizedStep("wait", timeout_ms=250)]), release_inputs_after=True)
    )
    await asyncio.sleep(0.05)
    with pytest.raises(ComputerError) as exc:
        await reg.run(owner_a, lambda d: d.list_apps())
    assert exc.value.code == "lease_busy"
    await slow
    assert created[1].release_calls >= 1

    await reg.close(owner_b.key)
    assert not created[1].is_open


async def test_op_timeout_closes_helper_and_escalates_kill_when_close_fails(tmp_path: Path) -> None:
    drv = FakeDriver(fail_close=True)
    cfg = ComputerConfig(
        lease_dir=str(tmp_path / "lease"),
        op_timeout=0.08,
        close_timeout=0.2,
        session_idle_seconds=0.0,
    )
    reg = ComputerRegistry(factory=lambda _o, _c: drv, config=cfg)
    owner = Owner(("s1", "session", ""), "session", 0.0)

    with pytest.raises(ComputerError) as exc:
        await reg.run(owner, lambda d: d.act([NormalizedStep("wait", timeout_ms=1000)]))
    assert exc.value.code == "timeout"

    # Wait briefly for background _run_close escalation to terminate_sync.
    for _ in range(50):
        if not drv.is_open and drv.terminate_calls >= 1:
            break
        await asyncio.sleep(0.02)
    assert drv.terminate_calls >= 1
    assert not drv.is_open


async def test_failed_terminate_retains_quota_and_fails_close(tmp_path: Path) -> None:
    drv = FakeDriver(fail_close=True, refuse_terminate=True)
    cfg = ComputerConfig(lease_dir=str(tmp_path / "lease"), close_timeout=0.1, session_idle_seconds=0.0)
    reg = ComputerRegistry(factory=lambda _o, _c: drv, config=cfg)
    owner = Owner(("s1", "session", ""), "session", 0.0)

    await reg.run(owner, lambda d: d.list_apps())
    with pytest.raises(ComputerError) as exc:
        await reg.close(owner.key)
    assert exc.value.code == "unavailable"
    assert drv.is_open

    # Allow terminate now and verify retry cleans up cleanly.
    drv._refuse_terminate = False
    assert await reg.close(owner.key) is True
    assert not drv.is_open


async def test_off_loop_on_disconnect_raises_without_corrupting_state(tmp_path: Path) -> None:
    drv = FakeDriver()
    cfg = ComputerConfig(lease_dir=str(tmp_path / "lease"), session_idle_seconds=0.0)
    reg = ComputerRegistry(factory=lambda _o, _c: drv, config=cfg)
    owner = Owner(("s1", "session", ""), "session", 0.0)
    await reg.run(owner, lambda d: d.list_apps())

    caught: list[Exception] = []

    def bad_thread() -> None:
        try:
            assert drv._on_disconnect is not None
            drv._on_disconnect()
        except RuntimeError as exc:
            caught.append(exc)

    t = threading.Thread(target=bad_thread)
    t.start()
    t.join(timeout=2)
    assert caught and isinstance(caught[0], RuntimeError)
    await reg.close(owner.key)


async def test_idle_reclaim_closes_helper_automatically(tmp_path: Path) -> None:
    drv = FakeDriver()
    cfg = ComputerConfig(lease_dir=str(tmp_path / "lease"), session_idle_seconds=0.08)
    reg = ComputerRegistry(factory=lambda _o, _c: drv, config=cfg)
    owner = Owner(("s1", "session", ""), "session", 0.08)

    await reg.run(owner, lambda d: d.list_apps())
    assert drv.is_open
    for _ in range(50):
        if not drv.is_open:
            break
        await asyncio.sleep(0.02)
    assert not drv.is_open
