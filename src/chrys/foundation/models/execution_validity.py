# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Monotonic execution validity latches and per-pass commit task scopes."""

from __future__ import annotations

import asyncio
import logging
from contextvars import ContextVar
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from chrys.foundation.models.invocations import InvocationOrigin, PassHandle

_log = logging.getLogger(__name__)


class ExecutionValidity:
    """Read-only view of whether a bound execution lifetime is still valid.

    Service-tier consumers hold this view and cannot reset or invalidate it.
    Any invalidated ancestor latch makes this view invalid immediately without
    awaiting asynchronous cancellation cascades.
    """

    __slots__ = ("_latch",)

    def __init__(self, latch: ExecutionValidityLatch | None) -> None:
        self._latch = latch

    @property
    def is_valid(self) -> bool:
        """Whether this lifetime and every ancestor lifetime are still valid."""
        latch = self._latch
        return latch is None or latch.is_valid

    @property
    def invalidation_reason(self) -> str:
        """Reason this lifetime (or an ancestor) became invalid, or empty while valid."""
        latch = self._latch
        return "" if latch is None else latch.invalidation_reason

    @property
    def pass_handle(self) -> PassHandle | None:
        """The immutable pass handle bound to this latch, if any."""
        latch = self._latch
        return None if latch is None else latch.pass_handle

    def require_valid(self) -> None:
        """Raise ``asyncio.CancelledError`` if this execution lifetime is invalid."""
        if not self.is_valid:
            raise asyncio.CancelledError(self.invalidation_reason or "execution invalidated")


ALWAYS_VALID = ExecutionValidity(None)
"""Read-only sentinel used by standalone callers outside a bound execution pass."""


class ExecutionValidityLatch:
    """Owner-held monotonic invalidation latch, optionally chained to ancestors.

    Invalidation is synchronous, one-way, and idempotent. Invalidating a parent
    immediately invalidates all descendants; invalidating a child does not
    affect its parent or siblings.
    """

    __slots__ = ("_invalidated", "_parents", "_pass_handle", "_reason", "_view")

    def __init__(
        self,
        *parents: ExecutionValidity | None,
        pass_handle: PassHandle | None = None,
    ) -> None:
        self._parents: tuple[ExecutionValidity, ...] = tuple(
            parent for parent in parents if parent is not None and parent is not ALWAYS_VALID
        )
        self._pass_handle = pass_handle
        self._invalidated = False
        self._reason = ""
        self._view = ExecutionValidity(self)

    @property
    def validity(self) -> ExecutionValidity:
        """Read-only validity port handed to service consumers and descendants."""
        return self._view

    @property
    def pass_handle(self) -> PassHandle | None:
        """Pass handle owned by this latch, if it scopes a pass."""
        return self._pass_handle

    @property
    def is_valid(self) -> bool:
        """Whether this latch and all its ancestors remain valid."""
        if self._invalidated:
            return False
        return all(parent.is_valid for parent in self._parents)

    @property
    def invalidation_reason(self) -> str:
        """First invalidation reason on this latch or any invalid ancestor."""
        if self._invalidated:
            return self._reason
        for parent in self._parents:
            if not parent.is_valid:
                return parent.invalidation_reason
        return ""

    def attach_parent(self, parent: ExecutionValidity | None) -> None:
        """Link an additional ancestor validity once at owner installation time."""
        if parent is None or parent is ALWAYS_VALID or parent is self._view or parent in self._parents:
            return
        self._parents = (*self._parents, parent)

    def invalidate(self, reason: str = "invalidated") -> bool:
        """Permanently invalidate this latch. Returns True on the first transition."""
        if self._invalidated:
            return False
        self._invalidated = True
        self._reason = reason or "invalidated"
        return True


class CommitTaskGroup:
    """Pass-owned set of accepted background commit tasks drained cancel-safely."""

    __slots__ = ("_tasks",)

    def __init__(self) -> None:
        self._tasks: set[asyncio.Task[Any]] = set()

    def _on_done(self, task: asyncio.Task[Any]) -> None:
        self._tasks.discard(task)
        if task.cancelled():
            return
        exc = task.exception()
        if exc is not None:
            _log.error("Accepted commit task failed", exc_info=exc)

    def track(self, task: asyncio.Task[Any]) -> asyncio.Task[Any]:
        """Register an accepted commit task until it finishes."""
        if task.done():
            self._on_done(task)
            return task
        self._tasks.add(task)
        task.add_done_callback(self._on_done)
        return task

    @property
    def has_pending(self) -> bool:
        """Whether any accepted commit task is still running."""
        return bool(self._tasks)

    async def drain(self) -> None:
        """Wait for every tracked commit task to complete, surviving repeated cancellation."""
        cancelled: asyncio.CancelledError | None = None
        while self._tasks:
            for task in tuple(self._tasks):
                while not task.done():
                    try:
                        await asyncio.shield(task)
                    except asyncio.CancelledError as exc:
                        cancelled = exc
                    except Exception:
                        # Observed and logged by _on_done; continue draining sibling tasks.
                        break
                self._tasks.discard(task)
        if cancelled is not None:
            raise cancelled


@dataclass(frozen=True, slots=True)
class PassExecutionBinding:
    """Immutable per-pass execution context bound into middleware at pass start."""

    validity: ExecutionValidity
    pass_handle: PassHandle | None = None
    origin: InvocationOrigin | None = None
    commit_tasks: CommitTaskGroup | None = None

    def track_commit_task(self, task: asyncio.Task[Any]) -> asyncio.Task[Any]:
        """Attach an accepted background commit task to this pass's drain scope."""
        if self.commit_tasks is not None:
            self.commit_tasks.track(task)
        return task


current_execution_validity: ContextVar[ExecutionValidity | None] = ContextVar(
    "chrys.execution_validity",
    default=None,
)
"""Bridge carrying the fixed pass validity into tool callbacks that lack FunctionInvocationContext."""
