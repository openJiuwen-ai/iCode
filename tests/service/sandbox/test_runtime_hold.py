# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The last live runtime's release stops the bundled sandbox server, and only that one."""

from __future__ import annotations

import asyncio
from collections.abc import Callable

import pytest

from chrys.service.sandbox import backend, runtime_hold, supervisor
from chrys.service.sandbox.runtime_hold import RuntimeHold
from tests.support.waiting import wait_for


@pytest.fixture
def stops(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    # Engines other tests in this worker prepared and never shut down still count.
    monkeypatch.setattr(runtime_hold, "_runtimes", 0)
    recorded: list[str] = []

    async def shutdown(*, unless: Callable[[], bool] | None = None) -> None:
        if unless is None or not unless():
            recorded.append("shutdown")

    monkeypatch.setattr(supervisor, "shutdown", shutdown)
    return recorded


async def test_only_the_last_release_stops_the_server(stops: list[str]) -> None:
    first, second = RuntimeHold(), RuntimeHold()
    first.acquire()
    second.acquire()
    await first.release()
    assert stops == []
    await second.release()
    assert stops == ["shutdown"]


async def test_acquire_and_release_are_idempotent(stops: list[str]) -> None:
    held, other = RuntimeHold(), RuntimeHold()
    held.acquire()
    held.acquire()
    other.acquire()
    await held.release()
    await held.release()
    assert stops == []
    await other.release()
    assert stops == ["shutdown"]


async def test_a_hold_never_acquired_releases_nothing(stops: list[str]) -> None:
    live, idle = RuntimeHold(), RuntimeHold()
    live.acquire()
    await idle.release()
    assert stops == []
    await live.release()
    assert stops == ["shutdown"]


async def test_a_runtime_acquired_while_the_last_release_deletes_keeps_the_server(
    stops: list[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    """The release decided to shut down before the new runtime came; the new runtime still keeps the server."""
    deleting = asyncio.Event()
    finish = asyncio.Event()

    async def release_external_sandboxes() -> None:
        deleting.set()
        await finish.wait()

    monkeypatch.setattr(runtime_hold, "_external_used", True)
    monkeypatch.setattr(backend, "release_external_sandboxes", release_external_sandboxes)
    old, new = RuntimeHold(), RuntimeHold()
    old.acquire()
    releasing = asyncio.create_task(old.release())
    try:
        await wait_for(lambda: deleting.is_set() or releasing.done(), description="the release deletes")
        assert not releasing.done()
        new.acquire()
        finish.set()
        await releasing
        assert stops == []
        await new.release()
        assert stops == ["shutdown"]
    finally:
        finish.set()
        await asyncio.gather(releasing, return_exceptions=True)
