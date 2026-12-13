# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Task-local sink for accepted kernel work. Only the bound session may report to it."""

from __future__ import annotations

import asyncio
from contextvars import ContextVar
from typing import TYPE_CHECKING, Protocol

from chrys.foundation.util.once_close import finish_close

if TYPE_CHECKING:
    from collections.abc import Awaitable, Sequence

    from ._content import Content
    from .sessions import AgentSession
    from .types import ChatResponse


class ExecutionObserver(Protocol):
    async def reply(
        self,
        response: ChatResponse,
        *,
        executable: Sequence[Content] = (),
        original: Sequence[Content] = (),
        fallback: Content | None = None,
        interrupted: bool = False,
    ) -> None: ...
    def dispatched(self, call: Content, arguments: object) -> None: ...
    async def completed(self, call: Content, result: Content | None) -> None: ...
    def rollback(self) -> None: ...


current_observer: ContextVar[tuple[AgentSession, ExecutionObserver] | None] = ContextVar(
    "current_observer", default=None
)


def observer_for(session: AgentSession | None) -> ExecutionObserver | None:
    binding = current_observer.get()
    return binding[1] if binding is not None and binding[0] is session else None


async def deliver_accepted(*notifications: Awaitable[None]) -> None:
    """Finish bounded observations before propagating a stop to the caller.

    Submit a reply and its hosted results as one ordered delivery. Only
    independent results may run together. Never include tool execution.
    """
    await finish_close(asyncio.gather(*notifications))
