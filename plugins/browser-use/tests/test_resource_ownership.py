# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Deterministic lifecycle fault matrix for process ownership, settlement, and tab rollback."""

from __future__ import annotations

import asyncio
import sys
import tempfile
from pathlib import Path
from typing import Any

import pytest

PLUGIN_ROOT = Path(__file__).resolve().parents[1]
BUNDLE_ROOT = PLUGIN_ROOT / "bundle"
if str(BUNDLE_ROOT) not in sys.path:
    sys.path.insert(0, str(BUNDLE_ROOT))

from icode_browser_use.cdp import LaunchResult
from icode_browser_use.cdp import launcher as cdp_launcher
from icode_browser_use.driver import chrome as chrome_mod
from icode_browser_use.driver.chrome import ChromeDriver
from icode_browser_use.driver.tabs import TabRecord
from icode_browser_use.policy import BrowserConfig, resolve_owner
from icode_browser_use.protocol import BrowserError, BrowserStateCache
from icode_browser_use.runtime import BrowserRegistry, _Instance, _Slot


class _FakeChild:
    def __init__(self, *, pid: int = 42424, exit_on_terminate: bool = True) -> None:
        self.pid = pid
        self.alive = True
        self.exit_on_terminate = exit_on_terminate
        self.terminate_calls = 0
        self.sync_calls = 0

    async def terminate_tree(self, *, timeout: float = 5.0) -> None:
        del timeout
        self.terminate_calls += 1
        if self.exit_on_terminate:
            self.alive = False

    def terminate_tree_sync(self, *, timeout: float = 2.0) -> None:
        del timeout
        self.sync_calls += 1
        if self.exit_on_terminate:
            self.alive = False


@pytest.mark.asyncio
async def test_launch_cancel_during_stale_sweep_creates_no_profile(monkeypatch: pytest.MonkeyPatch) -> None:
    mkdtemp_calls = 0
    monkeypatch.setattr(cdp_launcher, "_stale_sweep_done", False)
    monkeypatch.setattr(cdp_launcher, "discover_chrome", lambda _c="": "/fake/chrome")

    def _mkdtemp(**_kw: Any) -> str:
        nonlocal mkdtemp_calls
        mkdtemp_calls += 1
        raise AssertionError("mkdtemp must not run before stale sweep completes")

    orig_to_thread = asyncio.to_thread

    async def _cancel_sweep(fn: Any, *args: Any, **kwargs: Any) -> Any:
        if fn is cdp_launcher.sweep_stale_profiles:
            raise asyncio.CancelledError()
        return await orig_to_thread(fn, *args, **kwargs)

    monkeypatch.setattr(tempfile, "mkdtemp", _mkdtemp)
    monkeypatch.setattr(cdp_launcher.asyncio, "to_thread", _cancel_sweep)

    with pytest.raises(asyncio.CancelledError):
        await cdp_launcher.launch_chrome()

    assert mkdtemp_calls == 0
    assert cdp_launcher._stale_sweep_done is False


@pytest.mark.asyncio
async def test_launch_cancel_pre_spawn_cleans_profile_and_frees_quota(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    prof = tmp_path / "icode-chrome-pre-spawn"
    prof.mkdir()
    monkeypatch.setattr(cdp_launcher, "_stale_sweep_done", True)
    monkeypatch.setattr(cdp_launcher, "discover_chrome", lambda _c="": "/fake/chrome")
    monkeypatch.setattr(tempfile, "mkdtemp", lambda **_kw: str(prof))

    def _cancel_spawn(*_a: Any, **_kw: Any) -> Any:
        raise asyncio.CancelledError()

    monkeypatch.setattr(cdp_launcher, "spawn_browser", _cancel_spawn)

    cfg = BrowserConfig(max_instances=1)
    owner = resolve_owner("s-pre", "turn", "inv-1", cfg)
    reg = BrowserRegistry(config=cfg)
    with pytest.raises(asyncio.CancelledError):
        await reg.run(owner, lambda d: asyncio.sleep(0), lazy_start=True)

    assert not prof.exists()
    assert reg.active_quota_count == 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("fault_kind", "exit_on_terminate", "expected_quota"),
    [
        ("cancel", True, 0),
        ("cancel", False, 1),
        ("timeout", True, 0),
        ("timeout", False, 1),
        ("cdp_connect", True, 0),
        ("cdp_connect", False, 1),
    ],
)
async def test_post_spawn_faults_transfer_ownership_and_settle_by_exit_confirmed(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    fault_kind: str,
    exit_on_terminate: bool,
    expected_quota: int,
) -> None:
    prof = tmp_path / f"prof-{fault_kind}-{exit_on_terminate}"
    prof.mkdir()
    child = _FakeChild(exit_on_terminate=exit_on_terminate)
    monkeypatch.setattr(cdp_launcher, "_stale_sweep_done", True)
    monkeypatch.setattr(cdp_launcher, "discover_chrome", lambda _c="": "/fake/chrome")
    monkeypatch.setattr(tempfile, "mkdtemp", lambda **_kw: str(prof))
    monkeypatch.setattr(cdp_launcher, "spawn_browser", lambda *_a, **_kw: child)

    if fault_kind == "cancel":

        async def _fail_port(*_a: Any, **_kw: Any) -> int:
            raise asyncio.CancelledError()

        monkeypatch.setattr(cdp_launcher, "_await_devtools_port", _fail_port)
        expected_exc: type[BaseException] = asyncio.CancelledError
    elif fault_kind == "timeout":

        async def _timeout_port(*_a: Any, **_kw: Any) -> int:
            raise BrowserError("timeout", "DevTools timed out")

        monkeypatch.setattr(cdp_launcher, "_await_devtools_port", _timeout_port)
        expected_exc = BrowserError
    else:

        async def _ok_port(*_a: Any, **_kw: Any) -> int:
            return 9222

        async def _ok_ws(_port: int) -> str:
            return "ws://127.0.0.1:9222/devtools/browser/fake"

        async def _fail_connect(*_a: Any, **_kw: Any) -> Any:
            raise BrowserError("unavailable", "connect failed")

        monkeypatch.setattr(cdp_launcher, "_await_devtools_port", _ok_port)
        monkeypatch.setattr(cdp_launcher, "_browser_ws_endpoint", _ok_ws)
        monkeypatch.setattr(chrome_mod.CDPClient, "connect", _fail_connect)
        expected_exc = BrowserError

    cfg = BrowserConfig(max_instances=1, close_timeout=1.0)
    owner = resolve_owner(f"s-{fault_kind}-{exit_on_terminate}", "turn", "inv-1", cfg)
    reg = BrowserRegistry(config=cfg)
    with pytest.raises(expected_exc):
        await reg.run(owner, lambda d: asyncio.sleep(0), lazy_start=True)

    assert child.terminate_calls + child.sync_calls >= 1
    assert reg.active_quota_count == expected_quota
    if expected_quota == 1:
        with pytest.raises(BrowserError) as blocked:
            await reg.run(owner, lambda d: asyncio.sleep(0), lazy_start=True)
        assert blocked.value.code == "unavailable"
        child.exit_on_terminate = True
        closed, _ = await reg.close(owner.key)
        assert closed is True
        assert reg.active_quota_count == 0


@pytest.mark.asyncio
async def test_cdp_disconnect_while_process_alive_quarantines_and_retains_quota(tmp_path: Path) -> None:
    cfg = BrowserConfig(max_instances=1, close_timeout=0.5)
    owner = resolve_owner("s-disc", "turn", "inv-1", cfg)
    drv = ChromeDriver(owner, cfg)
    child = _FakeChild(exit_on_terminate=False)

    class _OpenClient:
        closed = False

        async def send(self, method: str, params: dict[str, Any] | None = None, **_kw: Any) -> dict[str, Any]:
            del method, params
            return {}

        async def aclose(self) -> None:
            self.closed = True

    drv._launch = LaunchResult(
        endpoint="http://127.0.0.1:1",
        browser_ws="ws://127.0.0.1:1/devtools/browser/x",
        child=child,  # type: ignore[arg-type]
        profile_dir=tmp_path / "unused-profile",
    )
    drv._client = _OpenClient()  # type: ignore[assignment]

    async def _noop_start() -> None:
        return

    drv.start = _noop_start  # type: ignore[method-assign]
    reg = BrowserRegistry(factory=lambda o, c: drv, config=cfg)

    async def _drop_mid_run(d: Any) -> None:
        assert d.is_open is True
        d._on_cdp_disconnect()
        assert d.is_open is False
        assert d.is_tainted is True
        assert d.exit_confirmed is False

    await reg.run(owner, _drop_mid_run, lazy_start=True)
    # Quarantine attempted close; child remained alive so quota is retained and warning is surfaced.
    assert child.terminate_calls == 1
    assert reg.active_quota_count == 1
    st = reg.peek_state(owner.key)
    assert st is not None and st.close_unconfirmed is True
    assert "Unconfirmed browser exit" in st.cleanup_warning
    # Clean up test driver so atexit stays clean.
    child.exit_on_terminate = True
    closed, _ = await reg.close(owner.key)
    assert closed is True
    assert reg.active_quota_count == 0


@pytest.mark.asyncio
async def test_close_cancelled_while_waiting_on_lock_prevents_late_start_ready() -> None:
    start_entered = asyncio.Event()
    release_start = asyncio.Event()

    class _SlowStartDriver:
        def __init__(self) -> None:
            self._open = False
            self.closed = False

        @property
        def is_open(self) -> bool:
            return self._open

        @property
        def is_tainted(self) -> bool:
            return False

        @property
        def exit_confirmed(self) -> bool:
            return not self._open

        def peek_state(self) -> BrowserStateCache:
            return BrowserStateCache(browser_open=self._open)

        def bind_owner_ledger(self, on_unknown: Any, instance_gen: int) -> None:
            del on_unknown, instance_gen

        async def start(self) -> None:
            start_entered.set()
            await release_start.wait()
            self._open = True

        async def close(self, *, deadline: float | None = None) -> None:
            del deadline
            self._open = False
            self.closed = True

        def terminate_sync(self) -> None:
            self._open = False
            self.closed = True

    drv = _SlowStartDriver()
    cfg = BrowserConfig(max_instances=1, start_timeout=5.0, close_timeout=1.0)
    owner = resolve_owner("s-late-start", "turn", "inv-1", cfg)
    reg = BrowserRegistry(factory=lambda o, c: drv, config=cfg)

    run_task = asyncio.create_task(reg.run(owner, lambda d: asyncio.sleep(0), lazy_start=True))
    await start_entered.wait()

    close_task = asyncio.create_task(reg.close(owner.key))
    await asyncio.sleep(0)
    close_task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await close_task

    release_start.set()
    with pytest.raises(BrowserError) as exc:
        await run_task

    assert exc.value.code == "cancelled"
    assert drv.closed is True
    assert reg.active_quota_count == 0


@pytest.mark.asyncio
async def test_cancel_during_create_target_rolls_back_late_id_or_quarantines(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cfg = BrowserConfig(allow_private_origins=True)
    owner = resolve_owner("s-late-tgt", "turn", "inv-1", cfg)

    # (a) Late targetId arrives inside settle window -> rolled back cleanly without touching tab-1.
    drv_late = ChromeDriver(owner, cfg)
    sent_late: list[tuple[str, dict[str, Any]]] = []
    create_entered = asyncio.Event()
    create_future: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()

    class _LateClient:
        closed = False

        async def send(self, method: str, params: dict[str, Any] | None = None, **_kw: Any) -> dict[str, Any]:
            p = dict(params or {})
            sent_late.append((method, p))
            if method == "Target.createTarget":
                create_entered.set()
                return await create_future
            if method == "Target.closeTarget":
                return {"success": True}
            return {}

    drv_late._client = _LateClient()  # type: ignore[assignment]
    drv_late._launch = LaunchResult("http://127.0.0.1:1", "ws://x", _FakeChild(), tmp_path / "unused-profile")  # type: ignore[arg-type]
    drv_late._tabs["tab-1"] = TabRecord("tab-1", "tgt-1", "sess-1", url="http://127.0.0.1/ok", title="OK")
    drv_late._active_tab_id = "tab-1"

    task = asyncio.create_task(drv_late.open_tab("http://127.0.0.1/new"))
    await create_entered.wait()
    task.cancel()
    await asyncio.sleep(0)
    create_future.set_result({"targetId": "tgt-late"})
    with pytest.raises(asyncio.CancelledError):
        await task

    assert ("Target.closeTarget", {"targetId": "tgt-late"}) in sent_late
    assert ("Target.activateTarget", {"targetId": "tgt-1"}) in sent_late
    assert list(drv_late._tabs) == ["tab-1"]
    assert drv_late.is_tainted is False

    # (b) Late targetId never arrives within settle window -> instance marked unhealthy/tainted.
    drv_hang = ChromeDriver(owner, cfg)
    hang_entered = asyncio.Event()

    class _HangClient:
        closed = False

        async def send(self, method: str, params: dict[str, Any] | None = None, **_kw: Any) -> dict[str, Any]:
            del params
            if method == "Target.createTarget":
                hang_entered.set()
                await asyncio.sleep(30.0)
            return {}

    orig_create = chrome_mod.create_target_cancel_safe

    async def _short_settle(client: Any, **kw: Any) -> tuple[str, bool]:
        kw["cancel_settle_s"] = 0.05
        return await orig_create(client, **kw)

    monkeypatch.setattr(chrome_mod, "create_target_cancel_safe", _short_settle)
    drv_hang._client = _HangClient()  # type: ignore[assignment]
    drv_hang._launch = LaunchResult("http://127.0.0.1:1", "ws://x", _FakeChild(), tmp_path / "unused-profile")  # type: ignore[arg-type]

    task2 = asyncio.create_task(drv_hang.open_tab("http://127.0.0.1/new"))
    await hang_entered.wait()
    task2.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task2

    assert drv_hang._unhealthy is True
    assert drv_hang.is_tainted is True


@pytest.mark.asyncio
async def test_rollback_close_target_failure_retains_tab_and_quarantines(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cfg = BrowserConfig(allow_private_origins=True)
    owner = resolve_owner("s-close-fail", "turn", "inv-1", cfg)
    drv = ChromeDriver(owner, cfg)

    class _FailCloseTargetClient:
        closed = False

        async def send(self, method: str, params: dict[str, Any] | None = None, **_kw: Any) -> dict[str, Any]:
            del params
            if method == "Target.createTarget":
                return {"targetId": "tgt-stuck"}
            if method == "Target.closeTarget":
                return {"success": False}
            return {}

    async def _ok_attach(*_a: Any, **_kw: Any) -> tuple[str, str, str]:
        return "sess-new", "frame-new", "about:blank"

    async def _fail_nav(*_a: Any, **_kw: Any) -> tuple[str, str]:
        raise BrowserError("unavailable", "nav failed")

    monkeypatch.setattr(chrome_mod, "attach_page_target", _ok_attach)
    monkeypatch.setattr(chrome_mod, "navigate_and_wait_ready", _fail_nav)
    drv._client = _FailCloseTargetClient()  # type: ignore[assignment]
    drv._launch = LaunchResult("http://127.0.0.1:1", "ws://x", _FakeChild(), tmp_path / "unused-profile")  # type: ignore[arg-type]
    drv._tabs["tab-1"] = TabRecord("tab-1", "tgt-1", "sess-1", url="http://127.0.0.1/ok", title="OK")
    drv._active_tab_id = "tab-1"

    with pytest.raises(BrowserError) as exc:
        await drv.open_tab("http://127.0.0.1/fail")
    assert exc.value.code == "unavailable"
    assert len(drv._tabs) == 2
    assert any(t.target_id == "tgt-stuck" for t in drv._tabs.values())
    assert drv._unhealthy is True
    assert drv.is_tainted is True
    assert drv._active_tab_id == ""


@pytest.mark.asyncio
async def test_stale_old_instance_settlement_and_closed_events_do_not_clobber_new_gen() -> None:
    class _GenDriver:
        def __init__(self, *, exit_confirmed: bool) -> None:
            self.is_open = not exit_confirmed
            self.is_tainted = False
            self._exit_confirmed = exit_confirmed

        @property
        def exit_confirmed(self) -> bool:
            return self._exit_confirmed

        def peek_state(self) -> BrowserStateCache:
            return BrowserStateCache(cleanup_warning="old-warning")

    cfg = BrowserConfig(max_instances=2)
    owner = resolve_owner("s-gen", "turn", "inv-1", cfg)
    reg = BrowserRegistry(config=cfg)
    slot = _Slot()
    reg._slots[owner.key] = slot

    inst_old_alive = _Instance(owner=owner, driver=_GenDriver(exit_confirmed=False), instance_gen=1, state="CLOSING")  # type: ignore[arg-type]
    inst_old_dead = _Instance(owner=owner, driver=_GenDriver(exit_confirmed=True), instance_gen=1, state="CLOSING")  # type: ignore[arg-type]
    inst_new = _Instance(owner=owner, driver=_GenDriver(exit_confirmed=False), instance_gen=2, state="READY")  # type: ignore[arg-type]
    slot.current = inst_new
    reg._quota.update({inst_old_dead, inst_new})

    assert reg._settle_closed(slot, inst_old_alive) is False
    assert slot.current is inst_new
    assert slot.blocked_unclosed is False
    assert slot.cleanup_warning == ""

    assert reg._settle_closed(slot, inst_old_dead) is True
    assert slot.current is inst_new
    assert slot.blocked_unclosed is False
    assert slot.cleanup_warning == ""
    assert reg.active_quota_count == 1

    # Closed ChromeDriver ignores stale CDP events.
    drv = ChromeDriver(owner, cfg)
    tab = TabRecord("tab-1", "tgt-1", "sess-1", url="http://127.0.0.1/a", title="A", doc_epoch=3)
    drv._tabs["tab-1"] = tab
    drv._closed = True
    await drv._on_frame_navigated({"frame": {"url": "http://127.0.0.1/b"}}, "sess-1")
    await drv._on_target_destroyed({"targetId": "tgt-1"}, None)
    assert "tab-1" in drv._tabs and drv._tabs["tab-1"].doc_epoch == 3


@pytest.mark.asyncio
async def test_pre_spawn_terminate_sync_does_not_mask_late_live_process(tmp_path: Path) -> None:
    cfg = BrowserConfig(screenshot_dir=str(tmp_path / "shots"))
    owner = resolve_owner("s-prespawn", "turn", "inv-1", cfg)
    empty = ChromeDriver(owner, cfg)
    assert empty.exit_confirmed is True
    empty.terminate_sync()
    assert empty.exit_confirmed is True

    drv = ChromeDriver(owner, cfg)
    drv.terminate_sync()  # Sets _closed=True before spawn_browser runs.
    child = _FakeChild(pid=51515, exit_on_terminate=True)
    drv._on_process_spawned(LaunchResult("http://127.0.0.1:1", "ws://x", child, tmp_path / "unused-profile"))  # type: ignore[arg-type]
    assert drv.exit_confirmed is False
    await drv.close()
    assert child.terminate_calls == 1
    assert child.alive is False
    assert drv.exit_confirmed is True


@pytest.mark.asyncio
async def test_blocked_unclosed_slot_not_overwritten_when_cdp_closed_and_expired_deadline_warns() -> None:
    close_calls = 0

    class _ZombieDriver:
        def __init__(self, _o: Any, _c: Any) -> None:
            self.is_open = True
            self.is_tainted = False
            self.exit_confirmed = False

        def bind_owner_ledger(self, on_unknown: Any, instance_gen: int) -> None:
            del on_unknown, instance_gen

        def peek_state(self) -> BrowserStateCache:
            return BrowserStateCache(open_tabs=(), browser_open=self.is_open)

        async def start(self) -> None:
            return

        async def close(self, *, deadline: float | None = None) -> None:
            nonlocal close_calls
            del deadline
            close_calls += 1
            self.is_open = False
            if close_calls >= 2:
                self.exit_confirmed = True

        def terminate_sync(self) -> None:
            return

    cfg = BrowserConfig(close_timeout=0.5)
    owner = resolve_owner("s-blocked", "turn", "inv-1", cfg)
    reg = BrowserRegistry(factory=_ZombieDriver, config=cfg)  # type: ignore[arg-type]
    await reg.run(owner, lambda d: asyncio.sleep(0), lazy_start=True)
    ok1, _w1 = await reg.close(owner.key)
    assert ok1 is False and close_calls == 1 and reg.active_quota_count == 1

    # Even with is_open=False (CDP already gone), lazy_start must fail immediately without calling close() or overwriting.
    with pytest.raises(BrowserError) as exc:
        await reg.run(owner, lambda d: asyncio.sleep(0), lazy_start=True)
    assert exc.value.code == "unavailable"
    assert close_calls == 1
    assert reg.active_quota_count == 1

    # Explicit close() retries and releases quota once exit_confirmed becomes True.
    ok2, _w2 = await reg.close(owner.key)
    assert ok2 is True and close_calls == 2 and reg.active_quota_count == 0

    # Expired deadline passed directly to _force_close still records close_deadline_exceeded.
    slot = reg._slots[owner.key]
    expired_inst = _Instance(owner=owner, driver=_ZombieDriver(owner, cfg), instance_gen=9, state="CLOSING")  # type: ignore[arg-type]
    slot.current = expired_inst
    reg._quota.add(expired_inst)
    await reg._force_close(slot, expired_inst, deadline=0.0)
    assert slot.blocked_unclosed is True
    assert "close_deadline_exceeded" in slot.cleanup_warning


@pytest.mark.asyncio
@pytest.mark.parametrize("close_ok", [True, False])
async def test_cancel_create_target_rolls_back_once_without_false_quarantine(tmp_path: Path, close_ok: bool) -> None:
    close_calls: list[dict[str, Any] | None] = []
    activated: list[str] = []

    class _CancelCreateClient:
        closed = False

        async def send(self, method: str, params: dict[str, Any] | None = None, **_kw: Any) -> dict[str, Any]:
            if method == "Target.createTarget":
                await asyncio.sleep(0.05)
                return {"targetId": "tgt-late"}
            if method == "Target.closeTarget":
                close_calls.append(params)
                return {"success": close_ok}
            if method == "Target.activateTarget":
                activated.append(str((params or {}).get("targetId") or ""))
                return {}
            return {}

    cfg = BrowserConfig(
        allow_private_origins=True,
        allowed_origins=frozenset({"http://127.0.0.1:9"}),
        screenshot_dir=str(tmp_path / f"shots-{close_ok}"),
    )
    owner = resolve_owner(f"s-cancel-{close_ok}", "turn", "inv-1", cfg)
    drv = ChromeDriver(owner, cfg)
    drv._client = _CancelCreateClient()  # type: ignore[assignment]
    drv._launch = LaunchResult("http://127.0.0.1:1", "ws://x", _FakeChild(), tmp_path / "unused-profile")  # type: ignore[arg-type]
    drv._tabs["tab-1"] = TabRecord("tab-1", "tgt-1", "sess-1", url="http://127.0.0.1:9/ok", title="OK")
    drv._active_tab_id = "tab-1"

    task = asyncio.create_task(drv.open_tab("http://127.0.0.1:9/new"))
    await asyncio.sleep(0.01)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert close_calls == [{"targetId": "tgt-late"}]
    if close_ok:
        assert drv._unhealthy is False
        assert drv.is_tainted is False
        assert drv._active_tab_id == "tab-1"
        assert activated == ["tgt-1"]
    else:
        assert drv._unhealthy is True
        assert drv.is_tainted is True
        assert drv._active_tab_id == ""


@pytest.mark.asyncio
async def test_finalize_dead_unconfirmed_exit_never_falls_through_to_overwrite_slot() -> None:
    created = 0
    allow_exit = False

    class _DeadZombieDriver:
        def __init__(self, _o: Any, _c: Any) -> None:
            nonlocal created
            created += 1
            self.is_open = True
            self.is_tainted = False
            self.exit_confirmed = False

        def bind_owner_ledger(self, on_unknown: Any, instance_gen: int) -> None:
            del on_unknown, instance_gen

        def peek_state(self) -> BrowserStateCache:
            return BrowserStateCache(open_tabs=(), browser_open=self.is_open)

        async def start(self) -> None:
            return

        async def close(self, *, deadline: float | None = None) -> None:
            del deadline
            self.is_open = False
            if allow_exit:
                self.exit_confirmed = True

        def terminate_sync(self) -> None:
            return

    cfg = BrowserConfig(max_instances=2, close_timeout=0.2)
    owner = resolve_owner("s-fallthrough", "turn", "inv-1", cfg)
    reg = BrowserRegistry(factory=_DeadZombieDriver, config=cfg)  # type: ignore[arg-type]
    await reg.run(owner, lambda d: asyncio.sleep(0), lazy_start=True)
    assert created == 1 and reg.active_quota_count == 1

    # Simulate unexpected disconnect while idle (no prior close -> blocked_unclosed is still False).
    inst1 = reg._slots[owner.key].current
    assert inst1 is not None
    inst1.driver.is_open = False  # type: ignore[attr-defined]
    inst1.driver.is_tainted = True  # type: ignore[attr-defined]

    for lazy in (True, False):
        with pytest.raises(BrowserError) as exc:
            await reg.run(owner, lambda d: asyncio.sleep(0), lazy_start=lazy)
        assert exc.value.code == "unavailable"
        assert created == 1
        assert reg.active_quota_count == 1
        assert reg._slots[owner.key].current is inst1
        assert reg._slots[owner.key].blocked_unclosed is True

    # Once explicit close confirms exit, quota releases cleanly and a new instance can start.
    allow_exit = True
    ok, _warn = await reg.close(owner.key)
    assert ok is True and reg.active_quota_count == 0
    await reg.run(owner, lambda d: asyncio.sleep(0), lazy_start=True)
    assert created == 2 and reg.active_quota_count == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("confirm_exit", [False, True])
async def test_waiter_after_concurrent_unconfirmed_close_sees_unavailable_not_closed(confirm_exit: bool) -> None:
    class _ConcurrentCloseDriver:
        is_open = True
        is_tainted = False
        exit_confirmed = False

        def bind_owner_ledger(self, on_unknown: Any, instance_gen: int) -> None:
            del on_unknown, instance_gen

        def peek_state(self) -> BrowserStateCache:
            return BrowserStateCache(cleanup_warning="still_alive", browser_open=self.is_open)

        async def start(self) -> None:
            return

        async def close(self, *, deadline: float | None = None) -> None:
            del deadline

        def terminate_sync(self) -> None:
            return

    cfg = BrowserConfig(close_timeout=0.2)
    owner = resolve_owner(f"s-waiter-{confirm_exit}", "turn", "inv-1", cfg)
    reg = BrowserRegistry(factory=lambda _o, _c: _ConcurrentCloseDriver(), config=cfg)  # type: ignore[arg-type]
    await reg.run(owner, lambda d: asyncio.sleep(0), lazy_start=True)
    slot = reg._slots[owner.key]

    # Hold slot.lock so waiter deterministically captures seen_epoch before close updates slot state.
    async with slot.lock:
        t_waiter = asyncio.create_task(reg.run(owner, lambda d: asyncio.sleep(0), lazy_start=True))
        await asyncio.sleep(0)
        slot.close_epoch += 1
        if confirm_exit:
            slot.current = None
            slot.blocked_unclosed = False
            slot.cleanup_warning = ""
        else:
            slot.blocked_unclosed = True
            slot.cleanup_warning = "Unconfirmed browser exit (gen=1); quota retained."

    with pytest.raises(BrowserError) as exc:
        await t_waiter
    if confirm_exit:
        assert exc.value.code == "not_found"
        assert "closed while waiting" in exc.value.message
    else:
        assert exc.value.code == "unavailable"
        assert "refusing to overwrite" in exc.value.message


@pytest.mark.asyncio
async def test_peek_state_merges_distinct_slot_and_driver_warnings_without_shadowing() -> None:
    gen = 0

    class _WarningDriver:
        def __init__(self, _o: Any, _c: Any) -> None:
            nonlocal gen
            gen += 1
            self.gen = gen
            self.is_open = True
            self.is_tainted = False
            self.exit_confirmed = False
            self._warn = "profile_cleanup_pending: icode-chrome-old" if self.gen == 1 else ""

        def bind_owner_ledger(self, on_unknown: Any, instance_gen: int) -> None:
            del on_unknown, instance_gen

        def peek_state(self) -> BrowserStateCache:
            return BrowserStateCache(cleanup_warning=self._warn, browser_open=self.is_open)

        async def start(self) -> None:
            return

        async def close(self, *, deadline: float | None = None) -> None:
            del deadline
            self.is_open = False
            self.exit_confirmed = True

        def terminate_sync(self) -> None:
            self.exit_confirmed = True

    cfg = BrowserConfig(close_timeout=0.5)
    owner = resolve_owner("s-warn-merge", "turn", "inv-1", cfg)
    reg = BrowserRegistry(factory=_WarningDriver, config=cfg)  # type: ignore[arg-type]

    # 1. Positive control: empty slot returns None.
    assert reg.peek_state(owner.key) is None

    # 2. Single warning preserved unchanged after gen=1 exits cleanly.
    await reg.run(owner, lambda d: asyncio.sleep(0), lazy_start=True)
    ok1, w1 = await reg.close(owner.key)
    assert ok1 is True and w1 == "profile_cleanup_pending: icode-chrome-old"
    st1 = reg.peek_state(owner.key)
    assert st1 is not None and st1.cleanup_warning == "profile_cleanup_pending: icode-chrome-old"

    # 3. Target negative: gen=2 disconnects unexpectedly -> BOTH warnings survive in peek_state (open & closed branches).
    await reg.run(owner, lambda d: asyncio.sleep(0), lazy_start=True)
    inst2 = reg._slots[owner.key].current
    assert inst2 is not None
    inst2.driver._warn = "CDP connection lost unexpectedly."  # type: ignore[attr-defined]
    st_open = reg.peek_state(owner.key)
    assert st_open is not None
    assert "profile_cleanup_pending: icode-chrome-old" in st_open.cleanup_warning
    assert "CDP connection lost unexpectedly." in st_open.cleanup_warning

    inst2.driver.is_open = False  # type: ignore[attr-defined]
    st_closed = reg.peek_state(owner.key)
    assert st_closed is not None
    assert "profile_cleanup_pending: icode-chrome-old" in st_closed.cleanup_warning
    assert "CDP connection lost unexpectedly." in st_closed.cleanup_warning

    # 4. Deduplication control: embedded driver warning is not duplicated.
    slot = reg._slots[owner.key]
    slot.cleanup_warning = "Unconfirmed browser exit (gen=2); quota retained. (still_alive)"
    inst2.driver._warn = "still_alive"  # type: ignore[attr-defined]
    st_dedup = reg.peek_state(owner.key)
    assert st_dedup is not None and st_dedup.cleanup_warning.count("still_alive") == 1
