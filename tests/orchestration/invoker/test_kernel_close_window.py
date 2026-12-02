# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Kernel cancellation converges while pause persistence is still in flight."""

from __future__ import annotations

import asyncio
from unittest.mock import create_autospec

import pytest

from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import InvocationCascadeAborted, InvocationPaused
from chrys.orchestration.invoker.contracts import SubAgentStatus
from tests.orchestration.sub_agents._controller_fixtures import _make_controller, _ScriptedAgent
from tests.support.event_capture import capture_event_sequence
from tests.support.waiting import wait_for


async def test_kernel_cascade_during_pause_save_finishes_without_a_late_decision(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    bus = EventBus()
    controller = _make_controller(_ScriptedAgent(outcomes=[RuntimeError("pause me")]), bus)
    saving_pause = asyncio.Event()
    release_save = asyncio.Event()
    original_write = controller.policy._write_log

    async def write(*args: object, **kwargs: object) -> bool:
        # autospec validates the production signature; forward every argument.
        if kwargs["status"] == "paused":
            saving_pause.set()
            await release_save.wait()
        return await original_write(*args, **kwargs)

    monkeypatch.setattr(controller.policy, "_write_log", create_autospec(original_write, side_effect=write))
    async with capture_event_sequence(bus, InvocationCascadeAborted, InvocationPaused) as events:
        task = asyncio.create_task(controller.run())
        try:
            await asyncio.wait_for(saving_pause.wait(), timeout=5)
            assert controller._pending_decision is None
            await controller.cascade_abort()
            assert controller.status == SubAgentStatus.CASCADE_ABORTED
            release_save.set()
            await wait_for(
                lambda: task.done() or any(isinstance(event, InvocationPaused) for event in events),
                description="cascade convergence after pause save",
            )
            assert task.done()
            with pytest.raises(asyncio.CancelledError):
                await task
            assert controller._pending_decision is None
            assert [type(event) for event in events] == [InvocationCascadeAborted]
        finally:
            release_save.set()
            if not task.done():
                task.cancel()
            await asyncio.gather(task, return_exceptions=True)
