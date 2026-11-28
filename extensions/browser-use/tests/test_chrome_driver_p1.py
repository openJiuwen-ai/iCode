# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Focused regression tests pinning all 6 Commit #3B P1 fixes on unit doubles and real Chrome."""

from __future__ import annotations

import asyncio
import http.server
import socketserver
import subprocess
import threading
import time
from collections.abc import Generator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import pytest

from icode_browser_use.cdp import ChildProcess, LaunchResult, discover_chrome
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
    loop = asyncio.get_running_loop()

    async def _fail_dns(*_args: Any, **_kwargs: Any) -> Any:
        raise OSError("temporary failure in name resolution")

    monkeypatch.setattr(loop, "getaddrinfo", _fail_dns)
    with pytest.raises(BrowserError) as exc_info:
        await check_url_and_dns("https://unresolvable.example.invalid/", frozenset())
    assert exc_info.value.code == "blocked"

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
        finally:
            await driver.close()
