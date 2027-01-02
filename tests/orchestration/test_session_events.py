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


@pytest.mark.asyncio
async def test_cancelled_observer_cannot_lose_a_rejection_or_allow_a_second_decision() -> None:
    from chrys.service.agent_middleware.control.approval import ApprovalMiddleware
    from tests.service.agent_middleware.test_approval import _ctx, _Harness, _require_all_policy

    bus = EventBus()
    observer, responder = SessionEvents(bus), SessionEvents(bus)
    dependency = asyncio.get_running_loop().create_future()
    dependency.cancel()

    async def disconnected(event: ApprovalResponse) -> None:
        await dependency

    await observer.observe(EventSubscription(ApprovalResponse, disconnected))
    middleware = ApprovalMiddleware(approval_policy=_require_all_policy("filesystem.write"), event_bus=bus)
    harness = await _Harness.attach(bus)
    try:
        async with asyncio.TaskGroup() as tasks:
            task = tasks.create_task(harness.run(middleware, _ctx("write_file", "filesystem.write", {"path": "x"})))
            request = await harness.next_request()
            assert not task.done()
            await responder.respond(ApprovalResponse(request_id=request.request_id, approved=False, reason="declined"))
            await observer.close()
            await responder.respond(ApprovalResponse(request_id=request.request_id, approved=True))
    finally:
        await observer.close()
        await responder.close()
    assert not harness.called
    assert middleware.drain_decisions() == [
        {"request_id": request.request_id, "tool_name": "write_file", "status": "user_rejected", "reason": "declined"}
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("observer_first", [False, True])
async def test_cancelled_dependency_does_not_interrupt_interactive_replies(observer_first: bool) -> None:
    from chrys.foundation.events.types import (
        ApprovalAutoFulfillBlocked,
        AskUserResponse,
        HookConfirmationResponse,
        WorkflowNodeAnswer,
    )
    from chrys.service.approval.correlation import OneShotCorrelation

    bus = EventBus()
    session = SessionEvents(bus)

    async def disconnected(event) -> None:
        raise asyncio.CancelledError

    for reply in (
        ApprovalResponse(request_id="approval"),
        ApprovalAutoFulfillBlocked(request_id="block"),
        AskUserResponse(request_id="ask"),
        HookConfirmationResponse(request_id="hook", answer="declined"),
        WorkflowNodeAnswer(request_id="node"),
    ):
        subscription = EventSubscription(type(reply), disconnected)
        try:
            if observer_first:
                await session.observe(subscription)
            async with OneShotCorrelation(bus, type(reply), request_id=reply.request_id) as pending:
                if not observer_first:
                    await session.observe(subscription)
                await session.respond(reply)
                assert pending.future.result() is reply
        finally:
            await session.close()


@pytest.mark.asyncio
async def test_cancelling_reply_publisher_still_propagates() -> None:
    bus = EventBus()
    session = SessionEvents(bus)
    entered = asyncio.Event()

    async def block(event: ApprovalResponse) -> None:
        entered.set()
        await asyncio.Event().wait()

    await session.observe(EventSubscription(ApprovalResponse, block))
    try:
        async with asyncio.TaskGroup() as tasks:
            sending = tasks.create_task(session.respond(ApprovalResponse(request_id="approval")), eager_start=True)
            assert entered.is_set() and not sending.done()
            sending.cancel()
        assert sending.cancelled()
    finally:
        await session.close()


@pytest.mark.asyncio
async def test_non_reply_command_keeps_handler_cancellation() -> None:
    from chrys.foundation.events.types import SessionDelete

    session = SessionEvents(EventBus())

    async def cancelled(event: SessionDelete) -> None:
        raise asyncio.CancelledError

    await session.observe(EventSubscription(SessionDelete, cancelled))
    try:
        with pytest.raises(asyncio.CancelledError):
            await session.respond(SessionDelete(session_id="archive"))
    finally:
        await session.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("reopen", [False, True])
@pytest.mark.parametrize("after_handlers", [False, True])
async def test_close_skips_pending_delivery_even_if_the_same_handler_reconnects(
    reopen: bool, after_handlers: bool
) -> None:
    bus = EventBus()
    view, peer = SessionEvents(bus), SessionEvents(bus)
    seen = []

    async def render(event: SessionReady) -> None:
        seen.append(("view", event.session_id))

    async def report(event: SessionReady) -> None:
        seen.append(("peer", event.session_id))

    owner_reads = []

    def current_owner() -> str:
        owner_reads.append("read")
        return "view"

    subscription = EventSubscription(SessionReady, render, result_owner=current_owner if after_handlers else None)

    async def detach(event: SessionReady) -> None:
        if event.session_id == "old":
            # publish() has already copied the callbacks for this event.
            await view.close()
            if reopen:
                await view.observe(subscription)

    await bus.subscribe(SessionReady, detach)
    await view.observe(subscription)
    await peer.observe(EventSubscription(SessionReady, report))
    try:
        await bus.publish(SessionReady(session_id="old"), raise_handler_errors=True)
        await bus.publish(SessionReady(session_id="new"), raise_handler_errors=True)
    finally:
        await view.close()
        await peer.close()
        await bus.unsubscribe(SessionReady, detach)
    expected = [("peer", "old"), ("peer", "new")]
    if reopen:
        expected.append(("view", "new"))
    assert seen == expected
    if after_handlers:
        # One read at publication before close. Never consult the detached
        # view again. A reconnected view captures and checks its own owner.
        assert len(owner_reads) == (3 if reopen else 1)
