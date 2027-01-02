# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""EventBus — async pub/sub event dispatcher."""

from __future__ import annotations

import asyncio
import logging
from collections import defaultdict
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from functools import partial
from typing import TYPE_CHECKING, Never, TypeVar

from chrys.foundation.events.types import Event

if TYPE_CHECKING:
    from collections.abc import AsyncIterator, Awaitable, Callable, Generator

E = TypeVar("E", bound=Event)
logger = logging.getLogger(__name__)

# Legacy streams keep every event without blocking. This threshold only drives a one-shot
# diagnostic warning so a badly-lagging consumer is observable in the wild —
# delivery semantics never change (events are retained, never dropped).
_STREAM_QUEUE_HIGH_WATER = 10_000


def _raise_binding_failure(error: BaseException, _event: Event) -> Never:
    raise error


@dataclass(frozen=True)
class BindOnPublish[E: Event]:
    """Snapshot a handler's owner before any subscriber can suspend.

    The factory must be synchronous and side-effect free. The returned callback
    belongs to this publication only. Receipt observers opt into running after
    regular handlers, in subscription order within each group.
    """

    bind: Callable[[], Callable[[E], Awaitable[None]]]
    after_handlers: bool = False

    def capture(self) -> Callable[[E], Awaitable[None]]:
        """Report binding errors at the handler's normal position in the fan-out."""
        try:
            return self.bind()
        except (Exception, asyncio.CancelledError) as exc:
            return partial(_raise_binding_failure, exc)

    def __call__(self, event: E) -> Awaitable[None]:
        return self.bind()(event)


class EventBus:
    """In-process async event bus.

    Supports both callback-based subscriptions and async iteration (streaming).
    Designed as the sole communication channel between frontend and backend.

    Two delivery mechanisms with deliberately different backpressure:

    * ``subscribe()`` callbacks are awaited inline by :meth:`publish`, so a slow
      handler backpressures the publisher. Never lossy. Downstream ordering
      contract: the TUI's tool-card routing relies on this — a tool's
      InvocationToolCallStart handler chain completes before the tool executes, so a
      call's result can never overtake its own start (see
      ``app.tui.widgets.chat.tool_registry``). Making publish fire-and-forget
      would silently re-open mid-mount routing races there.
    * ``stream()`` buffers events. An independent reader can set a capacity
      to backpressure a fast publisher. Inline replies from the reader itself
      share the FIFO but cannot wait for their own consumer to make room.
    """

    def __init__(self) -> None:
        self._handlers: dict[type[Event], list[Callable[..., Awaitable[None]]]] = defaultdict(list)
        self._streams: list[EventStream] = []

    async def publish(
        self, event: Event, *, raise_handler_errors: bool = False, isolate_handler_cancellation: bool = False
    ) -> None:
        """Publish inline to all subscribers.

        With isolation, a handler's cancelled dependency counts as a handler
        error. Cancellation of the publishing task always propagates.
        """
        event_type = type(event)
        failures: list[Exception] = []
        handlers = []
        receipts = []
        for subscription in self._handlers.get(event_type, ()):
            if isinstance(subscription, BindOnPublish):
                target = receipts if subscription.after_handlers else handlers
                target.append(subscription.capture())
            else:
                handlers.append(subscription)
        handlers.extend(receipts)
        for handler in handlers:
            try:
                await handler(event)
            except (Exception, asyncio.CancelledError) as exc:
                if isinstance(exc, asyncio.CancelledError):
                    owner = asyncio.current_task()
                    if not isolate_handler_cancellation or owner is None or owner.cancelling():
                        raise
                    exc = RuntimeError(f"EventBus handler cancelled for {event_type.__name__}")
                failures.append(exc)
                logger.exception("EventBus handler failed for %s", event_type.__name__)
        for stream in list(self._streams):
            await stream._deliver(event)
        if raise_handler_errors and failures:
            if len(failures) == 1:
                raise failures[0]
            raise ExceptionGroup(f"EventBus handlers failed for {event_type.__name__}", failures)

    async def subscribe(self, event_type: type[E], handler: Callable[[E], Awaitable[None]]) -> None:
        """Register a callback handler for a specific event type."""
        self._handlers[event_type].append(handler)  # type: ignore[arg-type]

    async def unsubscribe(self, event_type: type[E], handler: Callable[..., Awaitable[None]]) -> None:
        """Remove a previously registered handler."""
        handlers = self._handlers.get(event_type, [])
        if handler in handlers:
            handlers.remove(handler)

    def in_stream_callback(self) -> bool:
        """A bounded reader cannot await an operation that drains its own producer."""
        return any(stream._queue.is_reader() for stream in self._streams)

    def stream(self, *event_types: type[Event], capacity: int = 0) -> EventStream:
        """Create an async iterator that yields events of the given types.

        Usage::

            async for event in bus.stream(InvocationMessage, InvocationToolCallStart):
                ...
        """
        return EventStream(self, event_types, capacity)


_inline_readers: ContextVar[set[asyncio.Task[object]] | None] = ContextVar("inline_readers", default=None)


@contextmanager
def stream_control(reader: asyncio.Task[object] | None) -> Generator[None]:
    """An observer or interrupt can publish replies needed to unblock this reader."""
    readers = {reader} if reader is not None else set()
    previous = _inline_readers.get()
    _inline_readers.set(readers)
    try:
        yield
    finally:
        # Detached children must lose the exemption. A legacy iterator may
        # close in a different task, where resetting a context token is invalid.
        readers.clear()
        if _inline_readers.get() is readers:
            _inline_readers.set(previous)


class _StreamQueue(asyncio.Queue[Event]):
    """Keep control replies in the same FIFO without waiting for their own reader."""

    reader: asyncio.Task[object] | None = None
    draining = False

    def is_reader(self) -> bool:
        if self.reader is None:
            return False
        readers = _inline_readers.get()
        return self.reader is asyncio.current_task() or (readers is not None and self.reader in readers)

    def full(self) -> bool:
        return not self.draining and super().full() and not self.is_reader()


class EventStream:
    """A scoped stream. finish() unblocks writers and lets the reader drain the tail."""

    def __init__(self, bus: EventBus, event_types: tuple[type[Event], ...], capacity: int) -> None:
        self._bus = bus
        self._event_types = event_types
        self._queue = _StreamQueue(maxsize=capacity)
        self._space = asyncio.Event()
        self._warned_high_water = False

    async def _deliver(self, event: Event) -> None:
        if self._event_types and not isinstance(event, self._event_types):
            return
        while self._queue.full():
            self._space.clear()
            await self._space.wait()
        try:
            self._queue.put_nowait(event)
        except asyncio.QueueShutDown:
            # The reader detached during delivery, e.g. its connection closed.
            return
        if not self._warned_high_water and self._queue.qsize() >= _STREAM_QUEUE_HIGH_WATER:
            self._warned_high_water = True
            logger.warning(
                "EventBus stream backlog exceeded %d events; consumer is falling behind "
                "(events are retained, not dropped)",
                _STREAM_QUEUE_HIGH_WATER,
            )

    async def __aenter__(self) -> EventStream:
        self._bus._streams.append(self)
        return self

    async def __aexit__(self, *exc: object) -> None:
        self._bus._streams.remove(self)
        self.finish()
        # The reader can still be in a callback after the producer has finished.
        self._queue.reader = None

    @property
    def reader(self) -> asyncio.Task[object] | None:
        return self._queue.reader

    def release_backpressure(self) -> None:
        """Let a stopping producer publish its last events even when the reader is paused."""
        self._queue.draining = True
        self._space.set()

    def finish(self, *, discard: bool = False) -> None:
        """Release publishers. Only a closing host discards undeliverable updates."""
        self.release_backpressure()
        self._queue.shutdown(immediate=discard)

    def __aiter__(self) -> AsyncIterator[Event]:
        return self

    async def __anext__(self) -> Event:
        if self._queue.maxsize:
            self._queue.reader = asyncio.current_task()
        try:
            event = await self._queue.get()
            self._space.set()
            return event
        except asyncio.QueueShutDown:
            raise StopAsyncIteration from None
