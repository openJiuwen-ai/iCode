# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Controlled-clock tests verifying unified monotonic close deadlines and sync fallback warnings."""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path
from typing import Any

import pytest

PLUGIN_ROOT = Path(__file__).resolve().parents[1]
BUNDLE_ROOT = PLUGIN_ROOT / "bundle"
if str(BUNDLE_ROOT) not in sys.path:
    sys.path.insert(0, str(BUNDLE_ROOT))

from icode_browser_use.adapter import BrowserSessionRuntime
from icode_browser_use.cdp import LaunchResult
from icode_browser_use.cdp import launcher as cdp_launcher
from icode_browser_use.driver import lifetime as lifetime_mod
from icode_browser_use.driver.chrome import ChromeDriver
from icode_browser_use.policy import BrowserConfig, resolve_owner
from icode_browser_use.protocol import BrowserError, BrowserStateCache


class _FakeClock:
    def __init__(self, start: float = 100.0) -> None:
        self.now = start

    def monotonic(self) -> float:
        return self.now


@pytest.mark.asyncio
async def test_adapter_retry_deadline_propagates_to_driver_and_lifetime(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    clock = _FakeClock(start=500.0)
    monkeypatch.setattr("icode_browser_use.adapter.time.monotonic", clock.monotonic)
    monkeypatch.setattr("icode_browser_use.runtime.time.monotonic", clock.monotonic)
    monkeypatch.setattr(lifetime_mod.time, "monotonic", clock.monotonic)

    seen_deadlines: list[float | None] = []
    seen_term_timeouts: list[float] = []
    sync_calls = 0

    class _DeadlineChild:
        def __init__(self) -> None:
            self.pid = 77777
            self.alive = True

        async def terminate_tree(self, *, timeout: float = 5.0) -> None:
            nonlocal sync_calls
            seen_term_timeouts.append(timeout)
            # First call consumes budget and stays alive; retry call exits cleanly inside 2.0s budget.
            if len(seen_term_timeouts) == 1:
                clock.now += timeout
                return
            clock.now += 0.25
            self.alive = False

        def terminate_tree_sync(self, *, timeout: float = 2.0) -> None:
            nonlocal sync_calls
            del timeout
            sync_calls += 1

    class _DeadlineDriver:
        def __init__(self, child: _DeadlineChild) -> None:
            self._child = child
            self._closed = False

        @property
        def is_open(self) -> bool:
            return not self._closed and self._child.alive

        @property
        def is_tainted(self) -> bool:
            return False

        @property
        def exit_confirmed(self) -> bool:
            return self._closed or not self._child.alive

        def peek_state(self) -> BrowserStateCache:
            return BrowserStateCache(browser_open=self.is_open)

        def bind_owner_ledger(self, on_unknown: Any, instance_gen: int) -> None:
            del on_unknown, instance_gen

        async def start(self) -> None:
            self._child.alive = True

        async def close(self, *, deadline: float | None = None) -> None:
            seen_deadlines.append(deadline)
            confirmed, _ = await lifetime_mod.shutdown_browser_gracefully(
                None,
                LaunchResult("http://127.0.0.1:1", "ws://x", self._child, tmp_path / "unused-profile"),  # type: ignore[arg-type]
                deadline=deadline,
            )
            if confirmed:
                self._closed = True

        def terminate_sync(self) -> None:
            self._child.terminate_tree_sync()

    child = _DeadlineChild()
    drv = _DeadlineDriver(child)
    cfg = BrowserConfig(close_timeout=5.0)
    rt = BrowserSessionRuntime(cfg)
    rt.registry.configure(factory=lambda o, c: drv)  # type: ignore[arg-type,return-value]
    owner = resolve_owner("s-dl", "turn", "inv-1", cfg, binding_id="b-dl")
    rt.owners.add(owner.key)
    await rt.registry.run(owner, lambda d: asyncio.sleep(0), lazy_start=True)

    await rt.aclose()

    assert len(seen_deadlines) == 2
    assert seen_deadlines[0] == pytest.approx(505.0)
    assert seen_deadlines[1] == pytest.approx(507.0)  # 2.0s bounded retry deadline
    assert seen_term_timeouts == [pytest.approx(5.0), pytest.approx(2.0)]
    assert sync_calls == 0
    assert rt.registry.active_quota_count == 0
    assert rt.owners == set()


@pytest.mark.asyncio
async def test_lifetime_deadline_shares_budget_between_cdp_and_terminate_tree_no_sync_wait(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    clock = _FakeClock(start=200.0)
    monkeypatch.setattr(lifetime_mod.time, "monotonic", clock.monotonic)
    cdp_timeouts: list[float] = []
    term_timeouts: list[float] = []
    sync_calls = 0

    class _SlowCDP:
        closed = False

        async def send(
            self, method: str, params: dict[str, Any] | None = None, *, timeout: float = 5.0
        ) -> dict[str, Any]:
            del method, params
            cdp_timeouts.append(timeout)
            clock.now += timeout
            return {}

        async def aclose(self) -> None:
            clock.now += 0.1
            self.closed = True

    class _StuckChild:
        pid = 55555
        alive = True

        async def terminate_tree(self, *, timeout: float = 5.0) -> None:
            term_timeouts.append(timeout)
            clock.now += timeout

        def terminate_tree_sync(self, *, timeout: float = 2.0) -> None:
            nonlocal sync_calls
            del timeout
            sync_calls += 1

    confirmed, warning = await lifetime_mod.shutdown_browser_gracefully(
        _SlowCDP(),  # type: ignore[arg-type]
        LaunchResult("http://127.0.0.1:1", "ws://x", _StuckChild(), tmp_path / "unused-profile"),  # type: ignore[arg-type]
        deadline=202.0,
    )
    assert confirmed is False
    assert "chrome_pid_55555_still_alive" in warning
    assert cdp_timeouts == [pytest.approx(0.7)]  # 35% of 2.0s budget
    assert term_timeouts == [pytest.approx(1.2)]  # remaining 2.0 - 0.7 - 0.1 = 1.2s
    assert sync_calls == 0


@pytest.mark.asyncio
async def test_exhausted_deadline_retains_quota_and_cancelled_sync_fallback_preserves_profile_warning(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    prof = tmp_path / "prof-cancel-warn"
    prof.mkdir()
    (prof / "busy.lock").write_text("busy", encoding="utf-8")
    orig_rmtree = cdp_launcher.shutil.rmtree
    fail_calls = 0

    def _fail_rmtree(path: Any, *args: Any, **kwargs: Any) -> Any:
        nonlocal fail_calls
        if Path(path) == prof:
            fail_calls += 1
            raise PermissionError("locked")
        return orig_rmtree(path, *args, **kwargs)

    monkeypatch.setattr(cdp_launcher.shutil, "rmtree", _fail_rmtree)
    monkeypatch.setattr(cdp_launcher.time, "sleep", lambda _s: None)

    started = asyncio.Event()

    class _CancelChild:
        def __init__(self) -> None:
            self.pid = 66666
            self.alive = True
            self.sync_calls = 0

        async def terminate_tree(self, *, timeout: float = 5.0) -> None:
            del timeout
            started.set()
            await asyncio.sleep(30.0)

        def terminate_tree_sync(self, *, timeout: float = 2.0) -> None:
            del timeout
            self.sync_calls += 1
            self.alive = False

    cfg = BrowserConfig(close_timeout=10.0)
    owner = resolve_owner("s-cancel-dl", "turn", "inv-1", cfg, binding_id="b-cdl")
    drv = ChromeDriver(owner, cfg)
    child = _CancelChild()
    drv._launch = LaunchResult("http://127.0.0.1:1", "ws://x", child, prof)  # type: ignore[arg-type]

    async def _noop_start() -> None:
        child.alive = True

    drv.start = _noop_start  # type: ignore[method-assign]
    rt = BrowserSessionRuntime(cfg)
    rt.registry.configure(factory=lambda o, c: drv)
    rt.owners.add(owner.key)
    await rt.registry.run(owner, lambda d: asyncio.sleep(0), lazy_start=True)

    # First prove expired deadline returns unconfirmed without invoking sync kill.
    expired_ok, expired_warn = await rt.registry.close(owner.key, deadline=0.0)
    assert expired_ok is False
    assert "Unconfirmed browser exit" in expired_warn
    assert child.sync_calls == 0
    assert rt.registry.active_quota_count == 1

    # Now cancel an in-flight async close -> sync fallback kills child and preserves profile warning.
    task = asyncio.create_task(rt.registry.close(owner.key))
    await started.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert child.sync_calls == 1
    assert fail_calls == 12
    assert prof.exists()
    assert rt.registry.active_quota_count == 0
    st = rt.registry.peek_state(owner.key)
    assert st is not None and "profile_cleanup_pending" in st.cleanup_warning

    # Verify adapter.aclose reports failure clearly when unconfirmed.
    child.alive = True
    drv2 = ChromeDriver(owner, BrowserConfig(close_timeout=0.05))
    drv2._launch = LaunchResult("http://127.0.0.1:1", "ws://x", _CancelChild(), tmp_path / "none")  # type: ignore[arg-type]

    async def _stuck_close(*, deadline: float | None = None) -> None:
        del deadline

    drv2.start = _noop_start  # type: ignore[method-assign]
    drv2.close = _stuck_close  # type: ignore[method-assign]
    rt2 = BrowserSessionRuntime(BrowserConfig(close_timeout=0.05))
    rt2.registry.configure(factory=lambda o, c: drv2)
    owner2 = resolve_owner("s-stuck-aclose", "turn", "inv-2", BrowserConfig(), binding_id="b-sa")
    rt2.owners.add(owner2.key)
    await rt2.registry.run(owner2, lambda d: asyncio.sleep(0), lazy_start=True)
    with pytest.raises(BrowserError) as exc:
        await rt2.aclose()
    assert exc.value.code == "unavailable"
    assert rt2.registry.active_quota_count == 1
    rt2.registry.terminate_all_sync()
    assert rt2.registry.active_quota_count == 0


@pytest.mark.asyncio
async def test_timeout_during_profile_cleanup_after_child_exit_surfaces_warning(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import time

    from icode_browser_use.runtime import BrowserRegistry, _Instance, _Slot

    class _ExitingChild:
        def __init__(self, *, exit_delay_s: float) -> None:
            self.pid = 77777
            self.alive = True
            self._exit_delay_s = exit_delay_s

        async def terminate_tree(self, *, timeout: float = 5.0) -> None:
            del timeout
            if self._exit_delay_s > 0:
                await asyncio.sleep(self._exit_delay_s)
            self.alive = False

        def terminate_tree_sync(self, *, timeout: float = 2.0) -> None:
            del timeout
            self.alive = False

    # 1. Target negative: child exits inside deadline, profile cleanup exceeds remaining budget ->
    #    quota released (exit_confirmed=True) AND close_deadline_exceeded surfaced in close() and cache.
    prof_slow = tmp_path / "icode-chrome-slow-cleanup"
    prof_slow.mkdir()
    (prof_slow / "lockfile").write_bytes(b"locked")

    def _slow_cleanup(profile: Path | None, *, max_wait_s: float | None = None) -> str:
        del max_wait_s
        time.sleep(0.25)
        return f"profile_cleanup_pending: {Path(profile).name if profile else ''}"

    monkeypatch.setattr(lifetime_mod, "_cleanup_profile_with_warning", _slow_cleanup)
    cfg = BrowserConfig(close_timeout=0.12, screenshot_dir=str(tmp_path / "shots-slow"))
    owner = resolve_owner("s-prof-to", "turn", "inv-1", cfg)
    drv = ChromeDriver(owner, cfg)
    drv._launch = LaunchResult("http://127.0.0.1:1", "ws://x", _ExitingChild(exit_delay_s=0.05), prof_slow)  # type: ignore[arg-type]
    reg = BrowserRegistry(factory=lambda o, c: drv, config=cfg)
    slot = _Slot()
    inst = _Instance(owner=owner, driver=drv, instance_gen=1, state="READY")
    slot.current = inst
    reg._slots[owner.key] = slot
    reg._quota.add(inst)

    closed, warning = await reg.close(owner.key)
    state = reg.peek_state(owner.key)
    assert closed is True
    assert "close_deadline_exceeded" in warning
    assert reg.active_quota_count == 0
    assert state is not None and "close_deadline_exceeded" in state.cleanup_warning

    # 2. Positive control: cleanup completes cleanly inside budget -> closed=True, warning="", cache=None.
    prof_ok = tmp_path / "icode-chrome-ok-cleanup"
    prof_ok.mkdir()
    monkeypatch.setattr(lifetime_mod, "_cleanup_profile_with_warning", lambda profile, *, max_wait_s=None: "")
    cfg_ok = BrowserConfig(close_timeout=1.0, screenshot_dir=str(tmp_path / "shots-ok"))
    owner_ok = resolve_owner("s-prof-ok", "turn", "inv-2", cfg_ok)
    drv_ok = ChromeDriver(owner_ok, cfg_ok)
    drv_ok._launch = LaunchResult("http://127.0.0.1:1", "ws://x", _ExitingChild(exit_delay_s=0.0), prof_ok)  # type: ignore[arg-type]
    reg_ok = BrowserRegistry(factory=lambda o, c: drv_ok, config=cfg_ok)
    slot_ok = _Slot()
    inst_ok = _Instance(owner=owner_ok, driver=drv_ok, instance_gen=1, state="READY")
    slot_ok.current = inst_ok
    reg_ok._slots[owner_ok.key] = slot_ok
    reg_ok._quota.add(inst_ok)

    closed_ok, warn_ok = await reg_ok.close(owner_ok.key)
    assert closed_ok is True and warn_ok == ""
    assert reg_ok.active_quota_count == 0
    assert reg_ok.peek_state(owner_ok.key) is None
