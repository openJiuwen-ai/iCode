# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Regression tests for Batch 1 hardening: downloads deny, idle quota eviction, non-blocking teardown, cancel grace, and tab/close edge bugs."""

from __future__ import annotations

import asyncio
import http.server
import threading
import time
from pathlib import Path
from typing import Any

import pytest
from chrys.extensions import ToolContext
from fake_driver import FakeDriver

from icode_browser_use import adapter
from icode_browser_use import runtime as runtime_mod
from icode_browser_use.cdp import discover_chrome
from icode_browser_use.cdp import launcher as launcher_mod
from icode_browser_use.driver import ChromeDriver
from icode_browser_use.driver.tabs import TabState
from icode_browser_use.policy import BrowserConfig, Owner
from icode_browser_use.protocol import BrowserError, PageState, TabInfo
from icode_browser_use.runtime import BrowserRegistry


def _ctx(
    tmp_path: Path,
    *,
    session_id: str = "sess-1",
    invocation_type: Any = "turn",
    invocation_id: str = "turn-1",
) -> ToolContext:
    return ToolContext.for_testing(
        tmp_path,
        data_dir=tmp_path / "data",
        session_data_dir=tmp_path / "session",
        agent_name="Code",
        session_id=session_id,
        invocation_type=invocation_type,
        invocation_id=invocation_id,
    )


async def test_a1_multi_session_and_subagent_evict_oldest_idle_browser(tmp_path: Path) -> None:
    """A1: Opening a 5th session with max_instances=4 reclaims the oldest idle browser instead of deadlocking."""
    created: list[FakeDriver] = []

    def _factory(owner: Owner, _config: BrowserConfig) -> FakeDriver:
        drv = FakeDriver(owner.key)
        created.append(drv)
        return drv

    reg = BrowserRegistry(factory=_factory, config=BrowserConfig(max_instances=4, session_idle_seconds=1800.0))
    sessions = [Owner((f"s{i}", "session", ""), "session", 1800.0) for i in range(5)]
    try:
        for i in range(4):
            await reg.run(sessions[i], lambda d, idx=i: d.goto(url=f"https://s{idx}.example"), lazy_start=True)
        # Touch s0 so s1 becomes the oldest idle session.
        await reg.run(sessions[0], lambda d: d.goto(url="https://s0-again.example"))
        await reg.run(sessions[4], lambda d: d.goto(url="https://s4.example"), lazy_start=True)

        assert not created[1].is_open and created[1].closed_async == 1
        assert created[0].is_open and created[2].is_open and created[3].is_open and created[4].is_open
        assert len(reg._quota) == 4
    finally:
        reg.terminate_all_sync()


async def test_a1_eviction_prefers_idle_invocation_and_respects_failed_kill(tmp_path: Path) -> None:
    """A1: Idle sub-agent browsers are evicted before user sessions; a kill refusal preserves quota."""
    created: list[FakeDriver] = []

    def _factory(owner: Owner, _config: BrowserConfig) -> FakeDriver:
        drv = FakeDriver(owner.key)
        created.append(drv)
        return drv

    reg = BrowserRegistry(factory=_factory, config=BrowserConfig(max_instances=2, session_idle_seconds=1800.0))
    sess1 = Owner(("sess-1", "session", ""), "session", 1800.0)
    sub1 = Owner(("sess-1", "sub_agent", "sub-1"), "invocation", 90.0)
    sess2 = Owner(("sess-2", "session", ""), "session", 1800.0)
    try:
        # Open sess-1 first (older), then sub-1 (newer). When sess-2 arrives, idle sub-1 must be evicted first.
        await reg.run(sess1, lambda d: d.goto(url="https://main.example"), lazy_start=True)
        await reg.run(sub1, lambda d: d.goto(url="https://sub.example"), lazy_start=True)
        await reg.run(sess2, lambda d: d.goto(url="https://sess2.example"), lazy_start=True)

        assert created[0].is_open and not created[1].is_open and created[2].is_open

        # If every idle candidate refuses to exit, quota must remain enforced fail-closed.
        for drv in (created[0], created[2]):
            drv.close_errors.append(RuntimeError("close failed"))
            drv.terminate_sync = lambda: None  # type: ignore[method-assign]
        sess3 = Owner(("sess-3", "session", ""), "session", 1800.0)
        with pytest.raises(BrowserError) as exc_info:
            await reg.run(sess3, lambda d: d.goto(url="https://sess3.example"), lazy_start=True)
        assert exc_info.value.code == "unavailable"
        assert len(reg._quota) == 2
    finally:
        # Restore terminate_sync so cleanup closes all fake drivers cleanly.
        for drv in created:
            drv._open = False
        reg.terminate_all_sync()


async def test_defect2_run_close_escalation_does_not_block_event_loop() -> None:
    """Defect #2: Hard-kill escalation runs in a worker thread so the event loop keeps ticking."""
    ticks = 0
    stop_tick = asyncio.Event()

    async def _ticker() -> None:
        nonlocal ticks
        while not stop_tick.is_set():
            ticks += 1
            await asyncio.sleep(0.01)

    class _SlowKillDriver(FakeDriver):
        def terminate_sync(self) -> None:
            time.sleep(0.18)
            super().terminate_sync()

    reg = BrowserRegistry(
        factory=lambda o, _c: _SlowKillDriver(o.key),
        config=BrowserConfig(max_instances=1, session_idle_seconds=0.0, close_timeout=0.05),
    )
    owner = Owner(("nonblock", "session", ""), "session", 0.0)
    tick_task = asyncio.create_task(_ticker())
    try:
        await reg.run(owner, lambda d: d.goto(url="https://example.com"), lazy_start=True)
        slot = reg._slots[owner.key]
        assert slot.current is not None
        drv = slot.current.driver
        assert isinstance(drv, _SlowKillDriver)
        drv.close_errors.append(RuntimeError("force escalation"))

        ticks_before = ticks
        assert await reg.close(owner.key) is True
        assert ticks - ticks_before >= 5
    finally:
        stop_tick.set()
        await tick_task
        reg.terminate_all_sync()


async def test_defect2_launch_chrome_failure_cleanup_does_not_block_event_loop(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Defect #2: launch_chrome failure path uses async terminate_tree and threaded cleanup_profile."""
    ticks = 0
    stop_tick = asyncio.Event()
    called = {"terminate_tree": 0, "terminate_tree_sync": 0, "cleanup": 0}

    async def _ticker() -> None:
        nonlocal ticks
        while not stop_tick.is_set():
            ticks += 1
            await asyncio.sleep(0.01)

    class _StubChild:
        def __init__(self) -> None:
            self.alive = True

        async def terminate_tree(self, *, timeout: float = 2.0) -> None:
            called["terminate_tree"] += 1
            await asyncio.sleep(0.08)
            self.alive = False

        def terminate_tree_sync(self, *, timeout: float = 2.0) -> None:
            called["terminate_tree_sync"] += 1
            self.alive = False

    def _slow_cleanup(_profile_dir: Path) -> None:
        called["cleanup"] += 1
        time.sleep(0.08)

    async def _fail_port(*_args: Any, **_kwargs: Any) -> int:
        raise BrowserError("timeout", "simulated startup timeout")

    monkeypatch.setattr(launcher_mod, "discover_chrome", lambda _c="": str(tmp_path / "chrome"))
    monkeypatch.setattr(launcher_mod, "spawn_browser", lambda *_a, **_k: _StubChild())
    monkeypatch.setattr(launcher_mod, "_await_devtools_port", _fail_port)
    monkeypatch.setattr(launcher_mod, "cleanup_profile", _slow_cleanup)

    tick_task = asyncio.create_task(_ticker())
    try:
        ticks_before = ticks
        with pytest.raises(BrowserError, match="simulated startup timeout"):
            await launcher_mod.launch_chrome(ready_timeout=0.5)
        assert called == {"terminate_tree": 1, "terminate_tree_sync": 0, "cleanup": 1}
        assert ticks - ticks_before >= 5
    finally:
        stop_tick.set()
        await tick_task


async def test_defect3_brief_cancel_cleanup_preserves_browser_within_default_grace() -> None:
    """Defect #3: A driver taking 150ms to clean up after caller cancel keeps the browser alive (1s grace)."""
    op_started = asyncio.Event()
    op_gate = asyncio.Event()

    reg = BrowserRegistry(
        factory=lambda o, _c: FakeDriver(o.key),
        config=BrowserConfig(max_instances=1, session_idle_seconds=0.0, op_timeout=10.0),
    )
    owner = Owner(("esc-grace", "session", ""), "session", 0.0)
    try:
        await reg.run(owner, lambda d: d.goto(url="https://logged-in.example"), lazy_start=True)

        async def _brief_cancel_op(_d: Any) -> str:
            op_started.set()
            try:
                await op_gate.wait()
            except asyncio.CancelledError:
                await asyncio.sleep(0.15)
                raise
            return "done"

        task = asyncio.create_task(reg.run(owner, _brief_cancel_op))
        await op_started.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

        # Browser must still be READY (not torn down) so a non-lazy follow-up succeeds on the same instance.
        out = await reg.run(owner, lambda d: d.act([]))
        assert out.state.url == "https://logged-in.example"
    finally:
        reg.terminate_all_sync()


async def test_defect7_and_8_target_detached_refreshes_last_state_and_failed_switch_preserves_active() -> None:
    """Defects #7 & #8: Closing a tab updates peek_state(); failed activateTarget leaves active tab intact."""
    drv = ChromeDriver(Owner(("tabs", "session", ""), "session", 0.0), BrowserConfig())
    t1 = TabState(tab_id="t1", target_id="tgt-1", session_id="sid-1", url="https://one.example", title="One")
    t2 = TabState(tab_id="t2", target_id="tgt-2", session_id="sid-2", url="https://two.example", title="Two")
    drv._tabs = {"t1": t1, "t2": t2}
    drv._session_to_tab = {"sid-1": t1, "sid-2": t2}
    drv._tab_order = ["t1", "t2"]
    drv._active_tab_id = "t2"
    drv._last_state = PageState(
        url="https://two.example",
        title="Two",
        tabs=(
            TabInfo("t1", "One", "https://one.example", active=False),
            TabInfo("t2", "Two", "https://two.example", active=True),
        ),
    )

    class _FailActivateCdp:
        closed = False

        async def send(self, method: str, params: dict[str, Any] | None = None, **_kwargs: Any) -> dict[str, Any]:
            if method == "Target.activateTarget":
                raise BrowserError("unavailable", "target activation failed")
            return {}

    drv._cdp = _FailActivateCdp()  # type: ignore[assignment]
    with pytest.raises(BrowserError, match="target activation failed"):
        await drv.tabs(action="switch", tab_id="t1")
    assert drv._active_tab_id == "t2"

    # Closing active tab t2 must update _last_state to t1 immediately (no stale t2 URL).
    await drv._on_target_detached({"sessionId": "sid-2"}, None)
    assert drv._active_tab_id == "t1"
    assert drv._last_state is not None
    assert drv._last_state.url == "https://one.example"
    assert [t.tab_id for t in drv._last_state.tabs] == ["t1"]


async def test_defect9_registry_close_awaits_all_tasks_when_first_raises() -> None:
    """Defect #9: registry.close() awaits remaining close tasks even if one instance fails to close."""
    second_done = asyncio.Event()
    reg = BrowserRegistry(config=BrowserConfig(max_instances=2, session_idle_seconds=0.0, close_timeout=1.0))
    owner = Owner(("multi-close", "session", ""), "session", 0.0)

    drv1 = FakeDriver(owner.key)
    drv1._open = True
    drv1.close_errors.append(RuntimeError("first failed"))
    drv1.terminate_sync = lambda: None  # type: ignore[method-assign]

    drv2 = FakeDriver(owner.key)
    drv2._open = True

    async def _slow_ok_close() -> None:
        await asyncio.sleep(0.08)
        drv2._open = False
        second_done.set()

    drv2.close = _slow_ok_close  # type: ignore[method-assign]

    inst1 = runtime_mod._Instance(owner=owner, driver=drv1, state="CLOSING")
    inst2 = runtime_mod._Instance(owner=owner, driver=drv2, state="READY")
    reg._quota = {inst1, inst2}
    slot = runtime_mod._Slot(current=inst2)
    reg._slots[owner.key] = slot

    try:
        with pytest.raises(BrowserError) as exc_info:
            await reg.close(owner.key)
        assert exc_info.value.code == "unavailable"
        assert second_done.is_set()
        assert inst2 not in reg._quota and inst1 in reg._quota
    finally:
        drv1._open = False
        reg.terminate_all_sync()


@pytest.mark.skipif(discover_chrome() is None, reason="No local Chrome/Chromium/Edge installed")
async def test_defect1_real_chrome_denies_page_downloads_to_user_downloads(tmp_path: Path) -> None:
    """Defect #1: Triggering an attachment download in real Chrome must not write into ~/Downloads."""
    probe_name = f"icode-v2-download-probe-{time.time_ns()}.txt"

    class _DownloadHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            return

        def do_GET(self) -> None:
            if self.path == "/file":
                body = b"unsolicited download payload"
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Disposition", f'attachment; filename="{probe_name}"')
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            html = (
                f'<!doctype html><html><body><a id="dl" href="/file" download="{probe_name}">Download</a></body></html>'
            ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(html)))
            self.end_headers()
            self.wfile.write(html)

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _DownloadHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    origin = f"http://127.0.0.1:{port}"
    downloads_dir = Path.home() / "Downloads"
    probe_file = downloads_dir / probe_name
    before = set(downloads_dir.glob(f"*{probe_name}*")) if downloads_dir.is_dir() else set()

    adapter.reset_runtime_for_testing()
    runtime_mod.registry.configure(
        config=BrowserConfig(headless=True, allowed_origins=frozenset({origin}), session_idle_seconds=0.0)
    )
    ctx = _ctx(tmp_path, session_id="dl-deny")
    try:
        out = await adapter.browser_goto(ctx, url=f"{origin}/")
        assert "Download" in out
        # Click the download link and give Chrome time to attempt writing if not denied.
        await adapter.browser_act(ctx, [{"op": "click", "selector": "#dl"}])
        await asyncio.sleep(0.5)
        after = set(downloads_dir.glob(f"*{probe_name}*")) if downloads_dir.is_dir() else set()
        assert after == before and not probe_file.exists()
    finally:
        adapter.reset_runtime_for_testing()
        server.shutdown()
        server.server_close()
        thread.join(timeout=2.0)
        if probe_file.exists():
            probe_file.unlink(missing_ok=True)
