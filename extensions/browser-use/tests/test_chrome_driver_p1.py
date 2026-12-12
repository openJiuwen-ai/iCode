# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Focused regression tests pinning all 6 Commit #3B P1 fixes on unit doubles and real Chrome."""

from __future__ import annotations

import asyncio
import http.server
import socketserver
import subprocess
import sys
import threading
import time
from collections.abc import Generator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import pytest

from icode_browser_use.cdp import ChildProcess, LaunchResult, discover_chrome, pid_alive
from icode_browser_use.cdp.process import _linux_proc_group_has_live_member, spawn_browser
from icode_browser_use.driver import ChromeDriver
from icode_browser_use.driver.security import check_url_and_dns
from icode_browser_use.policy import BrowserConfig, Owner
from icode_browser_use.protocol import BrowserError, NormalizedStep, ReadRequest
from icode_browser_use.runtime import BrowserRegistry

_HAS_CHROME = discover_chrome() is not None


class _RefusesExitPopen:
    """Subprocess double that ignores termination until ``allow_exit`` is flipped."""

    def __init__(self) -> None:
        self.pid = 999999
        self.allow_exit = False
        self.kill_calls = 0

    def poll(self) -> int | None:
        return 0 if self.allow_exit else None

    def wait(self, timeout: float | None = None) -> int:
        if self.allow_exit:
            return 0
        raise subprocess.TimeoutExpired(cmd="chrome", timeout=timeout or 0.0)

    def kill(self) -> None:
        self.kill_calls += 1


class _FakeCDP:
    def __init__(self, *, fail_fetch: bool = False) -> None:
        self.closed = False
        self.fail_fetch = fail_fetch
        self.calls: list[tuple[str, dict[str, Any], str | None]] = []

    async def send(
        self,
        method: str,
        params: dict[str, Any] | None = None,
        *,
        session_id: str | None = None,
        timeout: float = 5.0,
    ) -> dict[str, Any]:
        self.calls.append((method, params or {}, session_id))
        if method == "Fetch.enable" and self.fail_fetch:
            raise BrowserError("unavailable", "Fetch.enable rejected by browser")
        return {}

    async def aclose(self) -> None:
        self.closed = True


@contextmanager
def _local_pages(pages: dict[str, str]) -> Generator[str]:
    class _Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            return

        def do_GET(self) -> None:
            body = pages.get(self.path, "<h1>Not Found</h1>").encode("utf-8")
            self.send_response(200 if self.path in pages else 404)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    class _Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
        daemon_threads = True

    srv = _Server(("127.0.0.1", 0), _Handler)
    port = srv.server_address[1]
    thread = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        srv.shutdown()
        srv.server_close()
        thread.join(timeout=2)


# --- P1-1: Exit confirmation ------------------------------------------------------------------------------


async def test_p1_exit_confirmation_retains_quota_when_process_refuses_to_die(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("icode_browser_use.cdp.process._terminate_windows", lambda _pid, _job: None)
    monkeypatch.setattr("icode_browser_use.cdp.process._posix_kill_group", lambda _pid: None)
    monkeypatch.setattr("icode_browser_use.cdp.process._posix_group_alive", lambda _pid: False)

    popen = _RefusesExitPopen()
    child = ChildProcess(pid=popen.pid, start_time=time.time(), _popen=popen)  # type: ignore[arg-type]
    profile = tmp_path / "profile"
    profile.mkdir()

    owner = Owner(("p1-exit", "session", ""), "session", 0.0)
    driver = ChromeDriver(owner, BrowserConfig(session_idle_seconds=0.0))
    driver._launch = LaunchResult("http://127.0.0.1:1", "ws://127.0.0.1:1/x", child, profile)
    driver._cdp = _FakeCDP()  # type: ignore[assignment]

    assert driver.is_open
    await driver.close()
    assert child.alive
    assert not await child.wait_for_exit(timeout=0.01)
    assert driver.is_open, "driver must still report open while child process refuses to exit"
    assert profile.exists(), "profile must not be deleted while child is still alive"

    # Registry must keep quota reserved and raise unavailable when terminate_sync cannot kill the child.
    reg = BrowserRegistry(config=BrowserConfig(max_instances=1, session_idle_seconds=0.0, close_timeout=0.5))

    async def _noop_start(*, on_disconnect: Any = None) -> None:
        return None

    monkeypatch.setattr(driver, "start", _noop_start)
    reg.configure(factory=lambda _o, _c: driver)
    await reg.run(owner, lambda _d: asyncio.sleep(0), lazy_start=True)

    with pytest.raises(BrowserError) as exc_info:
        await reg.close(owner.key)
    assert exc_info.value.code == "unavailable"
    assert len(reg._quota) == 1

    # Once the OS process actually exits, retry succeeds and releases both profile and quota.
    popen.allow_exit = True
    assert await reg.close(owner.key) is True
    assert not driver.is_open
    assert not profile.exists()
    assert len(reg._quota) == 0


async def test_p1_startup_timeout_retains_quota_and_posix_group_descendants_block_exit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("icode_browser_use.cdp.process.sys.platform", "linux")
    monkeypatch.setattr("icode_browser_use.cdp.process._terminate_windows", lambda _pid, _job: None)
    monkeypatch.setattr("icode_browser_use.cdp.process._posix_kill_group", lambda _pid: None)
    group_alive = False
    monkeypatch.setattr("icode_browser_use.cdp.process._posix_group_alive", lambda _pid: group_alive)

    popen = _RefusesExitPopen()
    child = ChildProcess(pid=popen.pid, start_time=time.time(), _popen=popen)  # type: ignore[arg-type]

    monkeypatch.setattr("icode_browser_use.cdp.launcher.discover_chrome", lambda _exe="": "chrome-double")
    monkeypatch.setattr("icode_browser_use.cdp.launcher.spawn_browser", lambda *_a, **_kw: child)

    owner = Owner(("p1-start-hold", "session", ""), "session", 0.0)
    cfg = BrowserConfig(max_instances=1, session_idle_seconds=0.0, start_timeout=0.15, close_timeout=0.15)
    reg = BrowserRegistry(config=cfg)

    with pytest.raises(BrowserError) as exc_info:
        await reg.run(owner, lambda _d: asyncio.sleep(0), lazy_start=True)
    assert exc_info.value.code == "timeout"
    await asyncio.sleep(0.25)
    assert child.alive
    assert len(reg._quota) == 1, "Registry must retain quota while spawned process refuses to exit after start failure"

    # Even if root process exits, live POSIX process-group descendants keep child.alive True.
    group_alive = True
    popen.allow_exit = True
    assert child.alive
    with pytest.raises(BrowserError):
        await reg.close(owner.key)
    assert len(reg._quota) == 1

    # Once descendants also exit, close confirms exit and returns quota.
    group_alive = False
    assert await reg.close(owner.key) is True
    assert not child.alive
    assert len(reg._quota) == 0


async def test_p1_outer_cancel_settles_unsent_cdp_command_in_send_dialog_interruptible() -> None:
    from icode_browser_use.driver.tabs import TabState

    owner = Owner(("p1-cancel", "session", ""), "session", 0.0)
    driver = ChromeDriver(owner, BrowserConfig(session_idle_seconds=0.0))
    write_gate = asyncio.Event()
    dispatched: list[str] = []

    class _GatedCDP(_FakeCDP):
        async def send(
            self,
            method: str,
            params: dict[str, Any] | None = None,
            *,
            session_id: str | None = None,
            timeout: float = 5.0,
        ) -> dict[str, Any]:
            await write_gate.wait()
            dispatched.append(method)
            return {}

    driver._cdp = _GatedCDP()  # type: ignore[assignment]
    tab = TabState(tab_id="t1", target_id="target-1", session_id="sid-1")

    op_task = asyncio.create_task(
        driver.send_dialog_interruptible(tab, "Input.dispatchMouseEvent", {"type": "mousePressed", "x": 10, "y": 10})
    )
    await asyncio.sleep(0.02)
    op_task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await op_task

    # Releasing the write gate after outer cancellation must NOT dispatch the cancelled command.
    write_gate.set()
    await asyncio.sleep(0.02)
    assert dispatched == []


def test_p1_linux_proc_group_ignores_zombies_and_detects_live_members(tmp_path: Path) -> None:
    proc_root = tmp_path / "proc"
    proc_root.mkdir()

    def _add_proc(pid: int, comm: str, state: str, pgid: int) -> None:
        d = proc_root / str(pid)
        d.mkdir()
        (d / "stat").write_text(f"{pid} ({comm}) {state} 1 {pgid} {pgid} 0 -1 0\n", encoding="utf-8")

    # Zombie-only group (including spaces/parens in comm) + live process in unrelated group => False.
    _add_proc(2001, "chrome (gpu)", "Z", 4200)
    _add_proc(2002, "crashpad", "X", 4200)
    _add_proc(3001, "other", "S", 9999)
    assert _linux_proc_group_has_live_member(4200, proc_root=proc_root) is False

    # Adding one live sleeping member in pgid 4200 flips it to True.
    _add_proc(2003, "chrome renderer", "S", 4200)
    assert _linux_proc_group_has_live_member(4200, proc_root=proc_root) is True

    # Missing /proc returns None so caller falls back safely.
    assert _linux_proc_group_has_live_member(4200, proc_root=tmp_path / "missing") is None


def test_p1_windows_job_exit_ignores_reused_historical_pid(monkeypatch: pytest.MonkeyPatch) -> None:
    """Once the Win32 Job empties, a previously observed PID reused by an unrelated process must not block close."""
    monkeypatch.setattr("icode_browser_use.cdp.process.sys.platform", "win32")
    monkeypatch.setattr("icode_browser_use.cdp.process._win_close_handle", lambda _h: None)

    job_pids: tuple[int, ...] = (55555,)
    job_alive = True
    monkeypatch.setattr("icode_browser_use.cdp.process._win_job_pids", lambda _job: job_pids)
    monkeypatch.setattr("icode_browser_use.cdp.process._win_job_alive", lambda _job: job_alive)
    # PID 55555 stays 'alive' forever (simulating Windows PID reuse by an unrelated/elevated process).
    monkeypatch.setattr("icode_browser_use.cdp.process.pid_alive", lambda p: p == 55555)

    popen = _RefusesExitPopen()
    child = ChildProcess(pid=popen.pid, start_time=time.time(), _popen=popen, _job=1234)  # type: ignore[arg-type]
    assert child.alive is True

    # Browser root + Job members all exit; kernel Job is now empty while reused PID 55555 still exists outside Job.
    popen.allow_exit = True
    job_pids = ()
    job_alive = False
    assert child.alive is False


async def test_empty_job_waits_for_last_handle_and_survives_cancellation(monkeypatch: pytest.MonkeyPatch) -> None:
    from icode_browser_use.cdp import process

    popen = _RefusesExitPopen()
    popen.allow_exit = True
    pending = {702}
    closed: list[int] = []
    sampled = asyncio.Event()

    def alive(handle: int) -> bool:
        sampled.set()
        return handle in pending

    monkeypatch.setattr(process.sys, "platform", "win32")
    monkeypatch.setattr(process, "_win_job_alive", lambda job: False)
    monkeypatch.setattr(process, "_win_handle_alive", alive)
    monkeypatch.setattr(process, "_win_close_handle", closed.append)
    child = ChildProcess(pid=popen.pid, start_time=time.time(), _popen=popen, _job=700, _win_rundown_handles=[701, 702])
    waiter = asyncio.create_task(child.wait_for_exit(timeout=5))
    await asyncio.wait_for(sampled.wait(), 2)
    waiter.cancel()
    with pytest.raises(asyncio.CancelledError):
        await waiter
    assert closed == [701] and child.alive
    pending.clear()
    assert await child.wait_for_exit(timeout=0)
    assert not child.alive and closed == [701, 702, 700]


def test_p2_windows_job_query_failure_fails_closed_as_alive(monkeypatch: pytest.MonkeyPatch) -> None:
    """When QueryInformationJobObject fails (None), ChildProcess keeps ownership instead of claiming exited."""
    monkeypatch.setattr("icode_browser_use.cdp.process.sys.platform", "win32")
    monkeypatch.setattr("icode_browser_use.cdp.process._win_close_handle", lambda _h: None)
    monkeypatch.setattr("icode_browser_use.cdp.process._win_job_alive", lambda _job: None)

    popen = _RefusesExitPopen()
    popen.allow_exit = True
    child = ChildProcess(pid=popen.pid, start_time=time.time(), _popen=popen, _job=1234)  # type: ignore[arg-type]
    assert child.alive is True


def test_p1_cross_loop_recovery_retains_quota_for_refusing_driver() -> None:
    """Switching event loops after loop close must never release quota for an unconfirmed-exit driver."""

    class _StubbornDriver:
        def __init__(self) -> None:
            self.allow_exit = False
            self._open = False

        @property
        def is_open(self) -> bool:
            return self._open

        def peek_state(self) -> Any:
            return None

        async def start(self, *, on_disconnect: Any = None) -> None:
            self._open = True

        async def close(self) -> None:
            if self.allow_exit:
                self._open = False

        def terminate_sync(self) -> None:
            if self.allow_exit:
                self._open = False

    created: list[_StubbornDriver] = []

    def _factory(_o: Owner, _c: BrowserConfig) -> Any:
        d = _StubbornDriver()
        created.append(d)
        return d

    reg = BrowserRegistry(
        factory=_factory, config=BrowserConfig(max_instances=1, session_idle_seconds=0.0, close_timeout=0.1)
    )
    owner1 = Owner(("loop-1", "session", ""), "session", 0.0)
    owner2 = Owner(("loop-2", "session", ""), "session", 0.0)

    async def _noop(_d: Any) -> str:
        return "ok"

    # Start on loop 1, then close loop 1 without closing browser.
    assert asyncio.run(reg.run(owner1, _noop, lazy_start=True)) == "ok"
    assert len(created) == 1 and created[0].is_open

    # On loop 2, stubborn driver refuses terminate_sync -> quota stays reserved -> second owner MUST be rejected!
    async def _try_second() -> None:
        with pytest.raises(BrowserError) as exc_info:
            await reg.run(owner2, _noop, lazy_start=True)
        assert exc_info.value.code == "unavailable"
        assert len(created) == 1 and len(reg._quota) == 1

        # Once stubborn driver allows exit, closing owner1 releases quota and owner2 succeeds.
        created[0].allow_exit = True
        assert await reg.close(owner1.key) is True
        assert len(reg._quota) == 0
        assert await reg.run(owner2, _noop, lazy_start=True) == "ok"
        assert len(created) == 2
        created[1].allow_exit = True
        await reg.close(owner2.key)

    asyncio.run(_try_second())


@pytest.mark.parametrize("op_timeout", [30.0, 0.0])
async def test_p1_cancelled_operation_cannot_overlap_with_subsequent_call(
    op_timeout: float, monkeypatch: pytest.MonkeyPatch
) -> None:
    """When a cancelled driver ignores cancel past grace, Registry moves it to CLOSING before unlocking."""
    import icode_browser_use.runtime as runtime_mod

    monkeypatch.setattr(runtime_mod, "_CALLER_CANCEL_GRACE_SECONDS", 0.05)
    op1_started = asyncio.Event()
    op1_release = asyncio.Event()
    active_ops = 0
    max_concurrent_ops = 0

    class _SlowCancelDriver:
        def __init__(self) -> None:
            self._open = False

        @property
        def is_open(self) -> bool:
            return self._open

        def peek_state(self) -> Any:
            return None

        async def start(self, *, on_disconnect: Any = None) -> None:
            self._open = True

        async def close(self) -> None:
            self._open = False

        def terminate_sync(self) -> None:
            self._open = False

    reg = BrowserRegistry(
        factory=lambda _o, _c: _SlowCancelDriver(),
        config=BrowserConfig(max_instances=2, op_timeout=op_timeout, session_idle_seconds=0.0, close_timeout=0.5),
    )
    owner = Owner(("cancel-overlap", "session", ""), "session", 0.0)
    await reg.run(owner, lambda _d: asyncio.sleep(0), lazy_start=True)

    async def _slow_op(_d: Any) -> str:
        nonlocal active_ops, max_concurrent_ops
        active_ops += 1
        max_concurrent_ops = max(max_concurrent_ops, active_ops)
        op1_started.set()
        try:
            try:
                await op1_release.wait()
            except asyncio.CancelledError:
                # Simulate driver delaying cancellation response beyond _CANCEL_GRACE_SECONDS.
                await asyncio.sleep(0.2)
                raise
            return "op1"
        finally:
            active_ops -= 1

    t1 = asyncio.create_task(reg.run(owner, _slow_op))
    await op1_started.wait()
    t1.cancel()
    with pytest.raises(asyncio.CancelledError):
        await t1

    # Instance must have been moved to CLOSING so a non-lazy follow-up cannot overlap on the same driver.
    with pytest.raises(BrowserError) as exc_info:
        await reg.run(owner, lambda _d: asyncio.sleep(0))
    assert exc_info.value.code == "not_found"
    assert max_concurrent_ops == 1
    await asyncio.sleep(0.25)


@pytest.mark.skipif(sys.platform != "win32", reason="Windows JobObject lifecycle test")
def test_p1_windows_job_fail_closed_and_tracks_surviving_descendant(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # 1. Fail-closed when Job creation fails: spawn_browser must raise and never leave the child running.
    spawned_pids: list[int] = []
    real_popen = subprocess.Popen

    def _tracking_popen(*args: Any, **kwargs: Any) -> subprocess.Popen[Any]:
        proc = real_popen(*args, **kwargs)
        spawned_pids.append(proc.pid)
        return proc

    monkeypatch.setattr("icode_browser_use.cdp.process.subprocess.Popen", _tracking_popen)
    monkeypatch.setattr("icode_browser_use.cdp.process._win_create_kill_job", lambda: None)
    with pytest.raises(BrowserError) as exc_info:
        spawn_browser([sys.executable, "-c", "import time; time.sleep(30)"], log_path=tmp_path / "fail.log")
    assert exc_info.value.code == "unavailable"
    assert spawned_pids and not pid_alive(spawned_pids[-1])

    # 2. Normal Job path: parent spawns a descendant and exits; ChildProcess.alive stays True until tree killed.
    monkeypatch.undo()
    child_pid_file = tmp_path / "descendant.pid"
    parent_script = (
        "import pathlib, subprocess, sys; "
        "p = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'], stdin=subprocess.DEVNULL); "
        f"pathlib.Path({str(child_pid_file)!r}).write_text(str(p.pid), encoding='utf-8')"
    )
    child = spawn_browser([sys.executable, "-c", parent_script], log_path=tmp_path / "tree.log")
    descendant_pid = 0
    try:
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline and not child_pid_file.exists():
            time.sleep(0.03)
        assert child_pid_file.exists(), "parent did not write descendant pid"
        descendant_pid = int(child_pid_file.read_text(encoding="utf-8").strip())
        # Wait for root parent process to exit while descendant stays alive inside the Job.
        while time.monotonic() < deadline and child._popen.poll() is None:
            time.sleep(0.03)
        assert child._popen.poll() is not None
        assert pid_alive(descendant_pid)
        assert child.alive, "ChildProcess.alive must stay True while Job descendant is still running"

        child.terminate_tree_sync(timeout=3.0)
        assert not child.alive
        assert not pid_alive(descendant_pid)
    finally:
        child.terminate_tree_sync(timeout=2.0)


# --- P1-2: Fail-closed network guard ----------------------------------------------------------------------


async def test_p1_fetch_enable_failure_does_not_release_target() -> None:
    owner = Owner(("p1-fetch", "session", ""), "session", 0.0)
    driver = ChromeDriver(owner, BrowserConfig(session_idle_seconds=0.0))
    fake_cdp = _FakeCDP(fail_fetch=True)
    driver._cdp = fake_cdp  # type: ignore[assignment]

    await driver._on_target_attached(
        {
            "sessionId": "sid-1",
            "waitingForDebugger": True,
            "targetInfo": {"targetId": "tid-1", "type": "page", "url": "https://example.com/"},
        },
        None,
    )
    methods = [m for m, _p, _s in fake_cdp.calls]
    assert "Fetch.enable" in methods
    assert "Runtime.runIfWaitingForDebugger" not in methods
    assert "Target.closeTarget" in methods
    assert not driver._tabs
    assert driver._attach_error


async def test_p1_dns_resolution_failure_fails_closed(monkeypatch: pytest.MonkeyPatch) -> None:
    from icode_browser_use.driver.tabs import TabState

    loop = asyncio.get_running_loop()

    async def _fail_dns(*_args: Any, **_kwargs: Any) -> Any:
        raise OSError("temporary failure in name resolution")

    monkeypatch.setattr(loop, "getaddrinfo", _fail_dns)
    with pytest.raises(BrowserError) as exc_info:
        await check_url_and_dns("https://unresolvable.example.invalid/", frozenset())
    assert exc_info.value.code == "unavailable"
    assert "DNS resolution failed" in exc_info.value.message

    # In Fetch.requestPaused, DNS failure must still fail-closed (Fetch.failRequest) while preserving unavailable.
    owner = Owner(("p1-dns", "session", ""), "session", 0.0)
    driver = ChromeDriver(owner, BrowserConfig(session_idle_seconds=0.0))
    fake_cdp = _FakeCDP()
    driver._cdp = fake_cdp  # type: ignore[assignment]
    tab = TabState(tab_id="t1", target_id="tid-1", session_id="sid-1")
    driver._session_to_tab["sid-1"] = tab
    await driver._on_fetch_paused(
        {"requestId": "req-1", "frameId": "tid-1", "request": {"url": "https://unresolvable.example.invalid/"}},
        "sid-1",
    )
    assert any(m == "Fetch.failRequest" for m, _p, _s in fake_cdp.calls)
    assert not any(m == "Fetch.continueRequest" for m, _p, _s in fake_cdp.calls)
    assert tab.nav_error is not None and tab.nav_error[0] == "unavailable"

    # Private-IP policy violation stays classified as 'blocked' (distinct from DNS 'unavailable').
    with pytest.raises(BrowserError) as priv_exc:
        await check_url_and_dns("http://127.0.0.1/admin", frozenset())
    assert priv_exc.value.code == "blocked"

    # Explicit allowed_origins bypass remains intact.
    await check_url_and_dns("http://127.0.0.1:43210/page", frozenset({"http://127.0.0.1:43210"}))


# --- P1-3, P1-4, P1-6 on real Chrome ----------------------------------------------------------------------


@pytest.mark.skipif(not _HAS_CHROME, reason="No local Chrome/Chromium/Edge executable found")
async def test_p1_isolated_world_scoped_refs_and_occlusion_on_real_chrome() -> None:
    pages = {
        "/tamper": """<!doctype html><html><body>
            <button id="real-btn" onclick="document.getElementById('out').textContent='REAL_CLICKED'">Real Action</button>
            <div id="out">IDLE</div>
            <script>
              globalThis.__icodeBrowserV2 = {
                inspectSelector: () => ({ found: true, visible: true, occluded: false, x: 1, y: 1 }),
                inspectElement: () => ({ found: true, visible: true, occluded: false, x: 1, y: 1 }),
                readText: () => ({ ok: true, text: 'POISONED', totalChars: 8 }),
              };
            </script>
        </body></html>""",
        "/tab-b": """<!doctype html><html><body>
            <button id="b-btn" onclick="document.getElementById('b-out').textContent='B_CLICKED'">Tab B Button</button>
            <div id="b-out">B_IDLE</div>
        </body></html>""",
        "/occluded": """<!doctype html><html><body style="margin:0">
            <button id="under-btn" style="position:fixed;left:40px;top:40px;width:160px;height:50px"
              onclick="document.getElementById('occ-out').textContent='UNDER'">Under Button</button>
            <button id="cover-btn" style="position:fixed;left:40px;top:40px;width:160px;height:50px;z-index:10"
              onclick="document.getElementById('occ-out').textContent='COVER'">Cover Button</button>
            <div id="occ-out">NONE</div>
        </body></html>""",
        "/hover-trap": """<!doctype html><html><body style="margin:0">
            <button id="target-btn" style="position:fixed;left:40px;top:40px;width:160px;height:50px"
              onmousemove="document.getElementById('trap-btn').style.display='block'"
              onclick="document.getElementById('trap-out').textContent='TARGET'">Target Button</button>
            <button id="trap-btn" style="display:none;position:fixed;left:40px;top:40px;width:160px;height:50px;z-index:20"
              onclick="document.getElementById('trap-out').textContent='TRAP'">Trap Overlay</button>
            <div id="trap-out">IDLE</div>
        </body></html>""",
        "/fill-dialog": """<!doctype html><html><body>
            <input id="d-in" oninput="if(confirm('Apply input?')){document.getElementById('d-out').textContent=this.value}">
            <div id="d-out">EMPTY</div>
        </body></html>""",
        "/hover-choice": """<!doctype html><html><body style="margin:0">
            <button id="btn-b" style="position:fixed;left:40px;top:40px;width:120px;height:40px"
              onclick="document.getElementById('choice-out').textContent='CLICKED_B'">Button B</button>
            <button id="btn-a" class="choice" style="position:fixed;left:40px;top:110px;width:120px;height:40px"
              onmousemove="document.getElementById('btn-b').classList.add('choice')"
              onclick="document.getElementById('choice-out').textContent='CLICKED_A'">Button A</button>
            <div id="choice-out">NONE</div>
        </body></html>""",
        "/hover-vanish": """<!doctype html><html><body style="margin:0">
            <button id="v-b" style="position:fixed;left:40px;top:40px;width:120px;height:40px"
              onclick="document.getElementById('v-out').textContent='CLICKED_B'">Button B</button>
            <button id="v-a" class="choice" style="position:fixed;left:40px;top:110px;width:120px;height:40px"
              onmousemove="document.getElementById('v-b').classList.add('choice');this.remove()"
              onclick="document.getElementById('v-out').textContent='CLICKED_A'">Button A</button>
            <div id="v-out">NONE</div>
        </body></html>""",
    }
    with _local_pages(pages) as origin:
        owner = Owner(("p1-real", "session", ""), "session", 0.0)
        cfg = BrowserConfig(allowed_origins=frozenset({origin}), session_idle_seconds=0.0)
        driver = ChromeDriver(owner, cfg)
        await driver.start()
        try:
            # P1-3: Page tampering with globalThis.__icodeBrowserV2 must not hijack isolated-world helpers.
            g1 = await driver.goto(url=f"{origin}/tamper")
            real_ref = next(el.ref for el in g1.state.elements if el.name == "Real Action")
            await driver.act([NormalizedStep("click", ref=real_ref)])
            txt = await driver.read(ReadRequest(mode="text"))
            assert "REAL_CLICKED" in txt.text and "POISONED" not in txt.text

            # P1-4: Ref minted on tab t1 must fail with stale_ref on tab t2 and never click Tab B Button.
            await driver.tabs(action="new", url=f"{origin}/tab-b")
            bad = await driver.act([NormalizedStep("click", ref=real_ref)])
            assert bad.stop_reason == "step_failed"
            assert bad.steps[0].status == "error" and "stale" in bad.steps[0].detail.lower()
            txt_b = await driver.read(ReadRequest(mode="text"))
            assert "B_IDLE" in txt_b.text and "B_CLICKED" not in txt_b.text

            # P1-6: Clicking an occluded button must fail with occluded and never click the covering button.
            await driver.goto(url=f"{origin}/occluded")
            occ = await driver.act([NormalizedStep("click", selector="#under-btn")])
            assert occ.stop_reason == "step_failed"
            assert occ.steps[0].status == "error" and "occluded" in occ.steps[0].detail.lower()
            txt_occ = await driver.read(ReadRequest(mode="text"))
            assert "NONE" in txt_occ.text and "COVER" not in txt_occ.text

            # Hover-triggered occlusion: overlay shown on mouseMoved must be rejected before mousePressed.
            await driver.goto(url=f"{origin}/hover-trap")
            trap = await driver.act([NormalizedStep("click", selector="#target-btn")])
            assert trap.stop_reason == "step_failed"
            assert trap.steps[0].status == "error" and "occluded" in trap.steps[0].detail.lower()
            txt_trap = await driver.read(ReadRequest(mode="text"))
            assert "IDLE" in txt_trap.text and "TRAP" not in txt_trap.text

            # Fill triggering oninput confirm() must stop immediately with dialog_opened instead of 10s timeout.
            await driver.goto(url=f"{origin}/fill-dialog")
            t0 = time.monotonic()
            fill_out = await driver.act([NormalizedStep("fill", selector="#d-in", value="CONFIRMED_VAL")])
            assert time.monotonic() - t0 < 4.0
            assert fill_out.stop_reason == "dialog_opened"
            assert fill_out.state.dialog is not None
            await driver.dialog(accept=True)
            txt_dlg = await driver.read(ReadRequest(mode="text"))
            assert "CONFIRMED_VAL" in txt_dlg.text

            # Selector-bound hover re-check: Button B matching .choice earlier on hover must NOT hijack click from A.
            await driver.goto(url=f"{origin}/hover-choice")
            choice_out = await driver.act([NormalizedStep("click", selector=".choice")])
            assert choice_out.stop_reason == ""
            txt_choice = await driver.read(ReadRequest(mode="text"))
            assert "CLICKED_A" in txt_choice.text and "CLICKED_B" not in txt_choice.text

            # If hover removes original node A while B starts matching .choice, click must fail instead of clicking B.
            await driver.goto(url=f"{origin}/hover-vanish")
            vanish_out = await driver.act([NormalizedStep("click", selector=".choice")])
            assert vanish_out.stop_reason == "step_failed"
            assert vanish_out.steps[0].status == "error"
            txt_vanish = await driver.read(ReadRequest(mode="text"))
            assert "NONE" in txt_vanish.text and "CLICKED_B" not in txt_vanish.text
        finally:
            await driver.close()

        # Cross-instance ref isolation: ref from closed driver A must fail with stale_ref on newly opened driver B.
        driver_b = ChromeDriver(owner, cfg)
        await driver_b.start()
        try:
            await driver_b.goto(url=f"{origin}/tab-b")
            stale_cross = await driver_b.act([NormalizedStep("click", ref=real_ref)])
            assert stale_cross.stop_reason == "step_failed"
            assert stale_cross.steps[0].status == "error" and "stale" in stale_cross.steps[0].detail.lower()
            txt_b2 = await driver_b.read(ReadRequest(mode="text"))
            assert "B_IDLE" in txt_b2.text and "B_CLICKED" not in txt_b2.text
        finally:
            await driver_b.close()
