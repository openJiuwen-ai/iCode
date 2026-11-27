# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""``BrowserDriver`` behavioral contract that every driver must pass.

Both ``FakeDriver`` and real ``ChromeDriver`` (against the local in-process testbed) run the exact same
lifecycle, concurrency, disconnect-push, and partial-progress contract tests.
"""

from __future__ import annotations

import asyncio
import dataclasses
import os
import signal
import subprocess
import sys
import threading
from collections.abc import Callable, Generator
from dataclasses import dataclass
from pathlib import Path
from typing import Any, cast

import pytest
from fake_driver import FakeDriver

from icode_browser_use.cdp import discover_chrome, pid_alive
from icode_browser_use.cdp.process import windows_hidden_kwargs, windows_system_exe
from icode_browser_use.driver import ChromeDriver
from icode_browser_use.policy import BrowserConfig, Owner
from icode_browser_use.protocol import BrowserDriver, NormalizedStep, ReadRequest

SCRIPTS_DIR = Path(__file__).resolve().parents[1] / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import testbed as tb_mod

_HAS_CHROME = discover_chrome() is not None


@dataclass(frozen=True)
class DriverHarness:
    make: Callable[[], BrowserDriver]
    kill: Callable[[Any], None]
    """Make the browser die without ``close()`` (e.g. kill its OS process)."""
    url: str


def _kill_real_chrome(driver: ChromeDriver) -> None:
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


def _make_harnesses(tb: tb_mod.TestbedServer) -> dict[str, DriverHarness]:
    harnesses: dict[str, DriverHarness] = {
        "fake": DriverHarness(make=FakeDriver, kill=lambda d: d.trigger_disconnect(), url="https://example.com/"),
    }
    if _HAS_CHROME:
        owner = Owner(("conformance", "session", ""), "session", 0.0)
        cfg = BrowserConfig(allowed_origins=frozenset({tb.origin}), session_idle_seconds=0.0)
        harnesses["chrome"] = DriverHarness(
            make=lambda: ChromeDriver(owner, cfg),
            kill=_kill_real_chrome,
            url=tb.url("/l4-popup"),
        )
    return harnesses


_NEVER = NormalizedStep("wait", value="__never_present_marker__", until="text", timeout_ms=30000)


@pytest.fixture(scope="module")
def conformance_testbed() -> Generator[tb_mod.TestbedServer]:
    with tb_mod.TestbedServer("127.0.0.1", 0, slow_seconds=0.1) as tb:
        yield tb


@pytest.fixture(params=["fake", "chrome"] if _HAS_CHROME else ["fake"])
def harness(request: pytest.FixtureRequest, conformance_testbed: tb_mod.TestbedServer) -> DriverHarness:
    return _make_harnesses(conformance_testbed)[str(request.param)]


def _settled(task: asyncio.Task[Any]) -> None:
    if not task.cancelled():
        task.exception()


async def test_start_navigate_close_and_terminate(harness: DriverHarness) -> None:
    driver = harness.make()
    await driver.start(on_disconnect=lambda: None)
    assert driver.is_open
    await driver.goto(url=harness.url)
    state = driver.peek_state()
    assert state is not None and state.url.rstrip("/") == harness.url.rstrip("/")
    await driver.close()
    assert not driver.is_open
    driver.terminate_sync()
    driver.terminate_sync()


async def test_terminate_sync_is_safe_before_start(harness: DriverHarness) -> None:
    driver = harness.make()
    driver.terminate_sync()
    assert not driver.is_open


async def test_close_makes_an_inflight_operation_finish_promptly(harness: DriverHarness) -> None:
    driver = harness.make()
    await driver.start()
    await driver.goto(url=harness.url)
    op = asyncio.create_task(driver.act([_NEVER]))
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


async def test_unexpected_death_is_pushed_once_on_the_event_loop_thread(harness: DriverHarness) -> None:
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


async def test_step_failure_after_dispatch_keeps_progress_instead_of_raising(harness: DriverHarness) -> None:
    driver = harness.make()
    await driver.start()
    await driver.goto(url=harness.url)
    out = await driver.act([NormalizedStep("scroll"), dataclasses.replace(_NEVER, timeout_ms=200)])
    assert out.steps[0].status == "ok"
    assert out.steps[-1].status in {"error", "uncertain"} and out.stop_reason == "step_failed"
    await driver.close()


@pytest.mark.skipif(not _HAS_CHROME, reason="No local Chrome/Chromium/Edge executable found")
async def test_chrome_closed_loop_leaves_zero_orphan_process_and_removes_temp_profile(
    conformance_testbed: tb_mod.TestbedServer,
) -> None:
    owner = Owner(("closed-loop", "session", ""), "session", 0.0)
    cfg = BrowserConfig(allowed_origins=frozenset({conformance_testbed.origin}), session_idle_seconds=0.0)
    driver = ChromeDriver(owner, cfg)
    await driver.start()
    pid = driver.pid
    profile = driver.profile_dir
    assert pid is not None and pid_alive(pid)
    assert profile is not None and profile.is_dir()

    await driver.goto(url=conformance_testbed.url("/l4-slow-asset"))
    read_out = await driver.read(ReadRequest(mode="text"))
    assert tb_mod.L4_VERIFY_CODE in read_out.text

    act_out = await driver.act(
        [
            NormalizedStep("click_xy", x=144.0, y=220.0),
            NormalizedStep("wait", value="Canvas Hit!", until="text", timeout_ms=3000),
        ]
    )
    assert act_out.stop_reason == ""
    assert any(c.get("hit") is True for c in conformance_testbed.state.snapshot()["l4_canvas_clicks"])

    await driver.close()
    assert not driver.is_open
    assert not pid_alive(pid), f"Chrome process {pid} survived close()"
    assert not profile.exists(), f"Temp profile {profile} was not deleted after close()"

    # Also verify synchronous hard-kill path leaves 0 orphan process and removes temp profile.
    driver2 = ChromeDriver(owner, cfg)
    await driver2.start()
    pid2 = driver2.pid
    profile2 = driver2.profile_dir
    assert pid2 is not None and pid_alive(pid2)
    assert profile2 is not None and profile2.is_dir()
    driver2.terminate_sync()
    assert not driver2.is_open
    assert not pid_alive(pid2), f"Chrome process {pid2} survived terminate_sync()"
    assert not profile2.exists(), f"Temp profile {profile2} was not deleted after terminate_sync()"
