# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Interrupt middleware — stops execution at the next tool call boundary."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING

from chrys.kernel.middleware import FunctionMiddleware

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from chrys.foundation.models.execution_validity import ExecutionValidity
    from chrys.kernel.middleware import FunctionInvocationContext


class InterruptMiddleware(FunctionMiddleware):
    """Checks for an interrupt flag between tool calls.

    When the bound pass validity has expired, raises ``asyncio.CancelledError``
    so stale calls never become normal ``MiddlewareTermination`` results. When
    still valid and the interrupt flag is set, raises ``MiddlewareTermination``
    to stop execution at the next tool call boundary.
    """

    def __init__(self) -> None:
        self._interrupted = False
        self._validity: ExecutionValidity | None = None

    def bind_validity(self, validity: ExecutionValidity | None) -> None:
        """Bind the active pass's fixed execution validity; cleared when the pass ends."""
        self._validity = validity

    @property
    def is_interrupted(self) -> bool:
        """True if an interrupt has been signalled and not yet reset."""
        return self._interrupted

    def set_interrupted(self) -> None:
        """Signal that execution should stop at the next tool call."""
        self._interrupted = True

    def reset(self) -> None:
        """Clear the interrupt flag."""
        self._interrupted = False

    async def process(
        self,
        context: FunctionInvocationContext,
        call_next: Callable[[], Awaitable[None]],
    ) -> None:
        validity = self._validity
        if validity is not None and not validity.is_valid:
            raise asyncio.CancelledError(validity.invalidation_reason or "execution invalidated")
        if self._interrupted:
            from chrys.kernel.middleware import MiddlewareTermination

            raise MiddlewareTermination("Execution interrupted by user")

        await call_next()
