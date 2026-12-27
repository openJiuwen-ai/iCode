# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""ACP server transport lifetime and output teardown."""

from __future__ import annotations

import asyncio
import json
from collections.abc import Callable
from io import BytesIO
from typing import Any

from acp.core import DEFAULT_STDIO_BUFFER_LIMIT_BYTES
from acp.task import InMemoryMessageStateStore
from acp.task.sender import MessageSender, _PendingSend
from acp.task.state import IncomingMessage
from acp.task.supervisor import TaskSupervisor


class ServerMessageStore(InMemoryMessageStateStore):
    """Keep the SDK's outgoing correlation without its unbounded incoming history."""

    def begin_incoming(self, method: str, params: Any) -> IncomingMessage:
        # The dispatcher owns this record until completion. The handler receives
        # the original params directly, so no second reference is needed here.
        return IncomingMessage(method=method, params=None)


# Include the frame in the SDK writer as well as queued frames. A stalled
# pipe belongs to the whole connection, not to whichever session wrote last.
_MAX_SENDERS = 64
_WRITE_TIMEOUT = 30.0


def _encode_frame(payload: dict[str, Any], remaining: int) -> bytes:
    # The SDK's ASCII escapes make character counts exact byte counts.
    # Stop before extending the frame past the limit, including the newline.
    frame = BytesIO()
    for part in json.JSONEncoder(separators=(",", ":")).iterencode(payload):
        if frame.tell() + len(part) >= remaining:
            raise ConnectionError("ACP output exceeds the stdio limit")
        frame.write(part.encode("ascii"))
    frame.write(b"\n")
    return frame.getvalue()


class AbortableMessageSender(MessageSender):
    """Bound the pinned SDK writer without buffering another copy per waiter."""

    def __init__(
        self,
        writer: asyncio.StreamWriter,
        supervisor: TaskSupervisor,
        *,
        on_failure: Callable[[ConnectionError], None] | None = None,
    ) -> None:
        self._pending: set[asyncio.Future[None]] = set()
        self._pending_bytes = 0
        self._on_failure = on_failure
        self._failed = False
        super().__init__(writer, supervisor)

    async def send(self, payload: dict[str, Any]) -> None:
        if self._closed:
            # A handler finishing during SDK shutdown can still submit its RPC reply.
            return
        if self._writer.is_closing():
            self._fail("ACP output closed")
        if self._failed:
            raise ConnectionError("ACP output disconnected")
        if len(self._pending) >= _MAX_SENDERS:
            self._fail("Too many pending ACP writes")
            raise ConnectionError("Too many pending ACP writes")

        try:
            data = _encode_frame(payload, DEFAULT_STDIO_BUFFER_LIMIT_BYTES - self._pending_bytes)
        except ConnectionError as exc:
            self._fail(str(exc))
            raise
        size = len(data)
        loop = asyncio.get_running_loop()
        sent: asyncio.Future[None] = loop.create_future()
        self._pending.add(sent)
        self._pending_bytes += size

        def expired() -> None:
            if not sent.done():
                self._fail("ACP output stalled")

        deadline = loop.call_later(_WRITE_TIMEOUT, expired)

        def release(done: asyncio.Future[None]) -> None:
            deadline.cancel()
            self._pending.discard(done)
            self._pending_bytes -= size
            if not done.cancelled():
                done.exception()  # The submitting task may have been cancelled.

        sent.add_done_callback(release)
        self._queue.put_nowait(_PendingSend(data, sent))
        del data
        try:
            # Cancellation must not give back a frame's budget before it drains.
            await asyncio.shield(sent)
            if self._writer.is_closing():
                self._fail("ACP output closed")
                raise ConnectionError("ACP output closed")
        except ConnectionError:
            raise
        except Exception as exc:
            raise ConnectionError(str(exc) or type(exc).__name__) from exc

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        self._abort()
        await asyncio.gather(self._task, return_exceptions=True)

    def _on_error(self, task: asyncio.Task[Any], exc: BaseException) -> None:
        self._fail(str(exc) or type(exc).__name__)
        super()._on_error(task, exc)

    def _fail(self, reason: str) -> None:
        if self._failed or self._closed:
            return
        self._failed = True
        self._abort()
        if self._on_failure is not None:
            self._on_failure(ConnectionError(reason))

    def _abort(self) -> None:
        self._task.cancel()
        while not self._queue.empty():
            self._queue.get_nowait()
        for future in self._pending:
            if not future.done():
                if self._closed:
                    future.cancel()
                else:
                    future.set_exception(ConnectionError("ACP output disconnected"))
