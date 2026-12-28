# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Session observation spans turns and does not serialize independent user actions."""

import asyncio
from dataclasses import dataclass

import pytest

from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import ApprovalResponse, SessionReady, Warning
from chrys.sdk import EventSubscription, SessionEvents


@pytest.mark.asyncio
async def test_rendering_preserves_order_without_blocking_an_independent_reply_or_close() -> None:
    bus = EventBus()
    screen = SessionEvents(bus)
    status = SessionEvents(bus)
    entered, release = asyncio.Event(), asyncio.Event()
    calls = []

    async def render(event: SessionReady) -> None:
        entered.set()
        await release.wait()
        calls.append("rendered")

    async def answer(event: ApprovalResponse) -> None:
        calls.append(event.request_id)

    async def report(event: Warning) -> None:
        calls.append("status")

    async def announce() -> None:
        await bus.publish(SessionReady())
        calls.append("next")

    await bus.subscribe(ApprovalResponse, answer)
    await screen.observe(EventSubscription(SessionReady, render))
    await status.observe(EventSubscription(Warning, report))
    async with asyncio.timeout(5), asyncio.TaskGroup() as tasks:
        tasks.create_task(announce())
        await entered.wait()
        await screen.respond(ApprovalResponse(request_id="allow"))
        await screen.close()
        await bus.publish(Warning())
        assert calls == ["allow", "status"]
        release.set()
    await status.close()
    await bus.publish(SessionReady())
    await bus.publish(Warning())
    assert calls == ["allow", "status", "rendered", "next"]


@pytest.mark.asyncio
@pytest.mark.parametrize("bound_method", [False, True])
async def test_observe_distinguishes_equal_handlers_and_detaches_only_its_own(bound_method: bool) -> None:
    @dataclass
    class Counter:
        calls: int = 0

        async def __call__(self, event: SessionReady) -> None:
            self.calls += 1

    bus = EventBus()
    observer = SessionEvents(bus)
    other = SessionEvents(bus)
    first, second = Counter(), Counter()

    def listen(counter: Counter) -> EventSubscription[SessionReady]:
        return EventSubscription(SessionReady, counter.__call__ if bound_method else counter)

    await observer.observe(listen(first), listen(first), listen(second))
    await other.observe(listen(second))
    await other.close()
    await bus.publish(SessionReady())
    assert (first.calls, second.calls) == (1, 1)
    await observer.close()
    await bus.publish(SessionReady())
    assert (first.calls, second.calls) == (1, 1)
