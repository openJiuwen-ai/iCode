# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""ACP server output teardown must not wait for a departed client to read."""

from __future__ import annotations

import asyncio
import json
from typing import Any

from acp.task.sender import MessageSender, _PendingSend
from acp.task.supervisor import TaskSupervisor


class AbortableMessageSender(MessageSender):
    """Discard unsent output on close so SDK request cancellation can proceed.

    The pinned SDK's close waits for this sender before cancelling its request
    tasks. Its default sender flushes the queue and propagates an earlier write
    failure, either of which can prevent requests from releasing session locks.
    ``_closed``, ``_queue``, ``_PendingSend`` and ``_task`` are SDK internals
    covered by transport regressions.
    """

    def __init__(self, writer: asyncio.StreamWriter, supervisor: TaskSupervisor) -> None:
        self._pending: set[asyncio.Future[None]] = set()
        self._failed = False
        super().__init__(writer, supervisor)

    async def send(self, payload: dict[str, Any]) -> None:
        # A request handler that consumes the shutdown cancellation still
        # returns, and the SDK then sends its response. Once closed or after a
        # write failure, discard unsent output so shutdown and request cleanup
        # cannot block or abort TaskSupervisor.shutdown().
        if self._closed or self._failed:
            return
        data = (json.dumps(payload, separators=(",", ":")) + "\n").encode("utf-8")
        future: asyncio.Future[None] = asyncio.get_running_loop().create_future()
        self._pending.add(future)
        try:
            await self._queue.put(_PendingSend(data, future))
            await future
        except Exception as exc:
            self._failed = True
            self._settle_pending()
            if isinstance(exc, ConnectionError):
                raise
            raise ConnectionError(str(exc) or type(exc).__name__) from exc
        finally:
            self._pending.discard(future)

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        self._task.cancel()
        # Consume both cancellation and an already-failed pipe write. No flush
        # or writer.wait_closed: either can depend on the peer reading stdout.
        await asyncio.gather(self._task, return_exceptions=True)
        self._settle_pending()

    def _on_error(self, task: asyncio.Task[Any], exc: BaseException) -> None:
        self._failed = True
        self._settle_pending()
        super()._on_error(task, exc)

    def _settle_pending(self) -> None:
        while True:
            try:
                self._queue.get_nowait()
            except asyncio.QueueEmpty:
                break
        for future in list(self._pending):
            if not future.done():
                future.set_result(None)
