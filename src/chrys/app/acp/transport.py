# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""ACP connection lifetime and server output teardown."""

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


class ConnectionMessageStore(InMemoryMessageStateStore):
    """Keep the SDK's outgoing correlation without its unbounded incoming history."""

    def register_outgoing(self, request_id: int, method: str) -> asyncio.Future[Any]:
        # The SDK registers before awaiting the writer. A cancelled request may
        # never reach the wire, so there will be no response to remove its id.
        reply = super().register_outgoing(request_id, method)
        owner = asyncio.current_task()

        def abandon(_task: asyncio.Task[Any]) -> None:
            self.resolve_outgoing(request_id, None)

        def release(done: asyncio.Future[Any]) -> None:
            if owner is not None:
                owner.remove_done_callback(abandon)
            if done.cancelled():
                self.resolve_outgoing(request_id, None)
            else:
                done.exception()  # The writer may have failed before the caller awaited the reply.

        if owner is not None:
            owner.add_done_callback(abandon)
        reply.add_done_callback(release)
        return reply

    def begin_incoming(self, method: str, params: Any) -> IncomingMessage:
        # The dispatcher owns this record until completion. The handler receives
        # the original params directly, so no second reference is needed here.
        return IncomingMessage(method=method, params=None)


# Include the frame in the SDK writer as well as queued frames. A stalled
# pipe belongs to the whole connection, not to whichever session wrote last.
_MAX_SENDERS = 64
_WRITE_TIMEOUT = 30.0


def _encode_frame(payload: dict[str, Any], remaining: int) -> bytes | None:
    # The SDK's ASCII escapes make character counts exact byte counts.
    # Stop before extending the frame past the limit, including the newline.
    frame = BytesIO()
    for part in json.JSONEncoder(separators=(",", ":")).iterencode(payload):
        if frame.tell() + len(part) >= remaining:
            return None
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
        self._admission = asyncio.Lock()
        self._waiting = 0
        self._pending: set[asyncio.Future[None]] = set()
        self._pending_bytes = 0
        self._deadline: asyncio.TimerHandle | None = None
        self._on_failure = on_failure
        self._failed = False
        super().__init__(writer, supervisor)

    async def send(self, payload: dict[str, Any]) -> None:
        if self._closed:
            # A handler finishing during SDK shutdown can still submit its RPC reply.
            return
        # Preserve send order while a burst drains. No waiting sender holds
        # a second encoded frame. Only a stalled writer times out.
        # Allow one more burst to wait without growing an unbounded task queue.
        if self._waiting >= _MAX_SENDERS:
            self._fail("Too many pending ACP writes")
            raise ConnectionError("Too many pending ACP writes")
        self._waiting += 1
        try:
            async with self._admission:
                pending = await self._admit(payload)
        finally:
            self._waiting -= 1
        try:
            # Cancellation must not give back a frame's budget before it drains.
            await asyncio.shield(pending.future)
            if self._writer.is_closing():
                self._fail("ACP output closed")
                raise ConnectionError("ACP output closed")
        except asyncio.CancelledError:
            if "method" in payload and "id" in payload:
                # A withdrawn reverse request must not open a stale dialog.
                # An empty write emits no frame. Keep the queue slot and
                # budget until drain, even if write() already ran.
                pending.payload = b""
            raise
        except ConnectionError:
            raise
        except Exception as exc:
            raise ConnectionError(str(exc) or type(exc).__name__) from exc

    async def _admit(self, payload: dict[str, Any]) -> _PendingSend:
        while True:
            if self._closed:
                raise asyncio.CancelledError
            if self._writer.is_closing():
                self._fail("ACP output closed")
            if self._failed:
                raise ConnectionError("ACP output disconnected")
            if len(self._pending) >= _MAX_SENDERS:
                await asyncio.wait(self._pending, return_when=asyncio.FIRST_COMPLETED)
                continue
            data = _encode_frame(payload, DEFAULT_STDIO_BUFFER_LIMIT_BYTES - self._pending_bytes)
            if data is not None:
                break
            if self._pending:
                # Retry a large payload once with the full byte budget, not after every frame.
                await asyncio.wait(self._pending)
                continue

            # Only responses can be replaced with a correlated JSON-RPC error.
            # A dropped stream update would leave the client out of sync.
            reason = "ACP output exceeds the stdio limit"
            if "id" in payload and ("result" in payload or "error" in payload):
                reply = {"jsonrpc": "2.0", "id": payload["id"], "error": {"code": -32603, "message": reason}}
                data = _encode_frame(reply, DEFAULT_STDIO_BUFFER_LIMIT_BYTES)
                if data is not None:
                    break
            self._fail(reason)
            raise ConnectionError(reason)

        size = len(data)
        loop = asyncio.get_running_loop()
        sent: asyncio.Future[None] = loop.create_future()
        self._pending.add(sent)
        self._pending_bytes += size

        if len(self._pending) == 1:
            self._watch_writer()

        def release(done: asyncio.Future[None]) -> None:
            self._pending.discard(done)
            self._pending_bytes -= size
            self._watch_writer()
            if not done.cancelled():
                done.exception()  # The submitting task may have been cancelled.

        sent.add_done_callback(release)
        pending = _PendingSend(data, sent)
        self._queue.put_nowait(pending)
        return pending

    def _watch_writer(self) -> None:
        """Measure time without progress, not time spent queued behind other writes."""
        if self._deadline is not None:
            self._deadline.cancel()
            self._deadline = None
        if self._pending and not self._failed and not self._closed:
            self._deadline = asyncio.get_running_loop().call_later(_WRITE_TIMEOUT, self._fail, "ACP output stalled")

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
