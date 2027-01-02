# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for EventBus — pub/sub and streaming."""

from __future__ import annotations

import asyncio
import logging

import pytest

from chrys.foundation.events import bus as bus_module
from chrys.foundation.events.bus import BindOnPublish, EventBus
from chrys.foundation.events.types import InvocationMessage, UserMessage
from chrys.foundation.models.invocations import InvocationOrigin


@pytest.mark.asyncio
async def test_publish_subscribe() -> None:
    """Subscriber receives published events."""
    bus = EventBus()
    received: list[UserMessage] = []

    async def handler(event: UserMessage) -> None:
        received.append(event)

    await bus.subscribe(UserMessage, handler)
    await bus.publish(UserMessage(text="hello"))

    assert len(received) == 1
    assert received[0].text == "hello"


@pytest.mark.asyncio
async def test_subscribe_only_matching_type() -> None:
    """Subscriber does not receive events of different types."""
    bus = EventBus()
    received: list[UserMessage] = []

    async def handler(event: UserMessage) -> None:
        received.append(event)

    await bus.subscribe(UserMessage, handler)
    await bus.publish(InvocationMessage(text="agent says hi", origin=InvocationOrigin("turn", "", "turn-test", None)))

    assert len(received) == 0


@pytest.mark.asyncio
async def test_unsubscribe() -> None:
    """Unsubscribed handler stops receiving events."""
    bus = EventBus()
    received: list[UserMessage] = []

    async def handler(event: UserMessage) -> None:
        received.append(event)

    await bus.subscribe(UserMessage, handler)
    await bus.publish(UserMessage(text="first"))
    await bus.unsubscribe(UserMessage, handler)
    await bus.publish(UserMessage(text="second"))

    assert len(received) == 1
    assert received[0].text == "first"


@pytest.mark.asyncio
async def test_stream() -> None:
    """Stream yields events of specified types."""
    bus = EventBus()
    collected: list[str] = []

    async def producer() -> None:
        await asyncio.sleep(0.01)
        await bus.publish(UserMessage(text="msg1"))
        await bus.publish(InvocationMessage(text="agent1", origin=InvocationOrigin("turn", "", "turn-test", None)))
        await bus.publish(UserMessage(text="msg2"))

    stream = bus.stream(UserMessage)

    async with stream:
        task = asyncio.create_task(producer())

        # Collect 2 UserMessage events
        for _ in range(2):
            event = await asyncio.wait_for(stream.__anext__(), timeout=1.0)
            collected.append(event.text)

        await task

    assert collected == ["msg1", "msg2"]


@pytest.mark.asyncio
@pytest.mark.parametrize("raise_errors", [True, False])
async def test_binding_failure_respects_delivery_and_error_policy(raise_errors: bool) -> None:
    bus = EventBus()
    received = []

    def fail_binding():
        raise ValueError("binding failed")

    async def record(event: UserMessage) -> None:
        received.append(event.text)

    await bus.subscribe(UserMessage, BindOnPublish(fail_binding))
    await bus.subscribe(UserMessage, record)
    event = UserMessage(text="delivered")
    async with bus.stream(UserMessage) as stream:
        if raise_errors:
            with pytest.raises(ValueError, match="binding failed"):
                await bus.publish(event, raise_handler_errors=True)
        else:
            await bus.publish(event)
        assert await asyncio.wait_for(anext(stream), timeout=1.0) is event
    assert received == ["delivered"]


@pytest.mark.asyncio
async def test_handler_exception_does_not_block_other_subscribers() -> None:
    """One failing callback must not prevent later callbacks or streams."""
    bus = EventBus()
    received: list[str] = []

    async def bad_handler(_event: UserMessage) -> None:
        raise RuntimeError("boom")

    async def good_handler(event: UserMessage) -> None:
        received.append(event.text)

    await bus.subscribe(UserMessage, bad_handler)
    await bus.subscribe(UserMessage, good_handler)

    stream = bus.stream(UserMessage)
    async with stream:
        await bus.publish(UserMessage(text="hello"))
        streamed = await asyncio.wait_for(stream.__anext__(), timeout=1.0)

    assert received == ["hello"]
    assert streamed.text == "hello"


@pytest.mark.asyncio
async def test_raise_handler_errors_fans_out_before_reraising() -> None:
    """Command publishers can fail fast without starving later subscribers."""
    bus = EventBus()
    received: list[str] = []

    async def bad_handler(_event: UserMessage) -> None:
        raise RuntimeError("boom")

    async def good_handler(event: UserMessage) -> None:
        received.append(event.text)

    await bus.subscribe(UserMessage, bad_handler)
    await bus.subscribe(UserMessage, good_handler)

    stream = bus.stream(UserMessage)
    async with stream:
        with pytest.raises(RuntimeError, match="boom"):
            await bus.publish(UserMessage(text="hello"), raise_handler_errors=True)
        streamed = await asyncio.wait_for(stream.__anext__(), timeout=1.0)

    assert received == ["hello"]
    assert streamed.text == "hello"


@pytest.mark.asyncio
async def test_handler_cancellation_isolation_is_opt_in() -> None:
    bus = EventBus()
    receipt = asyncio.get_running_loop().create_future()
    receipt.cancel()

    async def handler(_event: UserMessage) -> None:
        await receipt

    await bus.subscribe(UserMessage, handler)
    event = UserMessage(text="hello")
    with pytest.raises(asyncio.CancelledError):
        await bus.publish(event)
    async with bus.stream(UserMessage) as stream:
        with pytest.raises(RuntimeError, match="handler cancelled"):
            await bus.publish(event, isolate_handler_cancellation=True, raise_handler_errors=True)
        assert await asyncio.wait_for(anext(stream), timeout=1) is event


@pytest.mark.asyncio
async def test_default_stream_queue_is_unbounded_and_lossless() -> None:
    """Legacy streams used by inline publishers still drain without blocking."""
    bus = EventBus()

    async with bus.stream(UserMessage) as stream:
        # Publish far more than any bounded queue would hold, without consuming.
        for i in range(1000):
            await bus.publish(UserMessage(text=f"msg{i}"))

        # Nothing was dropped: every event drains, in publish order.
        collected = [(await asyncio.wait_for(stream.__anext__(), timeout=1.0)).text for _ in range(1000)]

    assert collected == [f"msg{i}" for i in range(1000)]


@pytest.mark.asyncio
async def test_stream_backlog_emits_one_shot_high_water_warning(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """A badly-lagging consumer is observable via a single warning — still lossless."""
    monkeypatch.setattr(bus_module, "_STREAM_QUEUE_HIGH_WATER", 3)
    bus = EventBus()

    async with bus.stream(UserMessage) as stream:
        with caplog.at_level(logging.WARNING, logger="chrys.foundation.events.bus"):
            for i in range(10):
                await bus.publish(UserMessage(text=f"m{i}"))

        warnings = [r for r in caplog.records if "backlog exceeded" in r.getMessage()]
        assert len(warnings) == 1  # one-shot, not once-per-event

        # Warning is diagnostic only — all 10 events are still retained.
        collected = [(await asyncio.wait_for(stream.__anext__(), timeout=1.0)).text for _ in range(10)]

    assert collected == [f"m{i}" for i in range(10)]


@pytest.mark.asyncio
async def test_bounded_reader_drains_in_order_and_detach_wakes_a_blocked_publisher() -> None:
    bus = EventBus()
    async with bus.stream(UserMessage, capacity=1) as stream:
        first, second = UserMessage(text="one"), UserMessage(text="two")
        await bus.publish(first)
        blocked = asyncio.create_task(bus.publish(second), eager_start=True)
        assert not blocked.done()
        assert await anext(stream) is first
        await blocked
        assert await anext(stream) is second
        await bus.publish(first)
        blocked = asyncio.create_task(bus.publish(second), eager_start=True)
        assert not blocked.done()
    await blocked
    assert not bus._streams


@pytest.mark.asyncio
async def test_control_replies_keep_fifo_and_detached_tasks_lose_the_exemption() -> None:
    bus = EventBus()
    release = asyncio.Event()
    first, reply, later = (UserMessage(text=text) for text in ("first", "reply", "later"))

    async def detached() -> None:
        await release.wait()
        await bus.publish(later)

    async with asyncio.TaskGroup() as tasks, bus.stream(UserMessage, capacity=1) as stream:
        await bus.publish(first)
        assert await anext(stream) is first
        await bus.publish(first)
        with bus_module.stream_control(asyncio.current_task()):
            await asyncio.gather(bus.publish(reply))
            background = tasks.create_task(detached())
        release.set()
        await asyncio.sleep(0)
        assert not background.done()
        assert await anext(stream) is first
        assert await anext(stream) is reply
        assert await anext(stream) is later
