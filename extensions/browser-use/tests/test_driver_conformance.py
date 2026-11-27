# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""``BrowserDriver`` behavioral contract that every driver must pass.

The registry's lifecycle guarantees rest on these behaviors, not on method signatures. FakeDriver runs
here today; ChromeDriver joins ``HARNESSES`` in Commit #3 (pointing ``url`` at the local testbed), so the
real browser is held to exactly the same contract.
"""

from __future__ import annotations

import asyncio
import dataclasses
import threading
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

import pytest
from fake_driver import FakeDriver

from icode_browser_use.protocol import BrowserDriver, NormalizedStep


@dataclass(frozen=True)
class DriverHarness:
    make: Callable[[], BrowserDriver]
    kill: Callable[[Any], None]
    """Make the browser die without ``close()`` (e.g. kill its process)."""
    url: str


HARNESSES: dict[str, DriverHarness] = {
    "fake": DriverHarness(make=FakeDriver, kill=lambda d: d.trigger_disconnect(), url="https://example.com/"),
}

_NEVER = NormalizedStep("wait", value="__never_present_marker__", until="text", timeout_ms=30000)


@pytest.fixture(params=sorted(HARNESSES))
def harness(request: pytest.FixtureRequest) -> DriverHarness:
    return HARNESSES[request.param]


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
    for _ in range(100):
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
