# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""``wait.started`` / ``wait.finished`` recording for waits without a lifecycle of their own.

Approvals, retries and hook runs are already wait nodes on the timeline and
never get a ``wait.*`` twin. This module records user input, MCP connection
setup, input-admission gates, tool-admission lock acquisition, a hook's
``ask`` waiting for the user (``hook_confirmation``, whose finish adds the
``result`` and ``end_reason`` codes), and a message's prompt-shortcut commands
running before its turn (``prompt_commands``). Categories
remain an open payload domain; declared categories need not have producers.
"""

from __future__ import annotations

import asyncio
import logging
import threading
import time
from collections.abc import Callable, Mapping
from typing import Any

from chrys.foundation.trajectory.context import TrajectoryContext, current_trajectory
from chrys.foundation.trajectory.envelope import MeasurementSource, measurement
from chrys.foundation.trajectory.event_types import EventType
from chrys.foundation.trajectory.ids import new_analytics_id

logger = logging.getLogger(__name__)


class WaitOutcome:
    """``wait.finished.outcome``."""

    COMPLETED = "completed"
    TIMED_OUT = "timed_out"
    CANCELLED = "cancelled"
    FAILED = "failed"
    ABANDONED = "abandoned"
    """The recorder closed while the wait was still open; its start is settled instead of left open."""


class WaitTrace:
    """One wait interval under the ambient trajectory scope."""

    __slots__ = (
        "_category",
        "_context",
        "_finished",
        "_lock",
        "_operation_id",
        "_server_name",
        "_start_committed",
        "_started_ns",
        "_target_operation_id",
    )

    def __init__(
        self,
        context: TrajectoryContext,
        *,
        category: str,
        target_operation_id: str | None,
        server_name: str | None = None,
    ) -> None:
        self._context = context
        self._category = category
        self._target_operation_id = target_operation_id
        self._server_name = server_name
        self._operation_id = new_analytics_id()
        self._started_ns = time.monotonic_ns()
        self._start_committed = False
        self._finished = False
        self._lock = threading.Lock()

    @classmethod
    def open(
        cls,
        category: str,
        *,
        target_operation_id: str | None = None,
        server_name: str | None = None,
        context: TrajectoryContext | None = None,
        provider: Callable[[], TrajectoryContext | None] | None = None,
    ) -> WaitTrace | None:
        """Bind to explicit, ambient, or provider scope; ``None`` when nothing records."""
        resolved = context or current_trajectory()
        if resolved is None and provider is not None:
            resolved = provider()
        if resolved is None:
            return None
        return cls(
            resolved,
            category=category,
            target_operation_id=target_operation_id,
            server_name=server_name,
        )

    @property
    def operation_id(self) -> str:
        return self._operation_id

    def _parent(self) -> str | None:
        return self._target_operation_id or self._context.innermost_model_operation_id

    def _payload(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"category": self._category}
        if self._target_operation_id is not None:
            payload["target_operation_id"] = self._target_operation_id
        if self._server_name is not None:
            payload["server_name"] = self._server_name
        return payload

    async def started(self) -> None:
        payload = self._payload()

        def _commit(_sequence: int) -> Mapping[str, Any]:
            # Runs on the thread taking the sequence — the lazy-activation
            # thread when this is the recorder's first event — while the caller
            # may already be cancelled and claiming the finish. Whichever gets
            # the lock first decides: a finished wait refuses its start, and a
            # committed start registers the settlement close must run.
            with self._lock:
                if self._finished:
                    raise RuntimeError("Wait observation ended before wait start")
                self._start_committed = True
                try:
                    self._context.finalizers.add(self._abandon)
                except RuntimeError:
                    # Close won the race with a lazy-activation submission.
                    # Refuse a start that would come after settlement.
                    self._start_committed = False
                    raise
            return payload

        try:
            await self._context.sink.emit(
                self._context.draft(
                    EventType.WAIT_STARTED,
                    operation_id=self._operation_id,
                    parent_operation_id=self._parent(),
                    payload=payload,
                ),
                payload_factory=_commit,
            )
        except asyncio.CancelledError:
            self.finished_soon(outcome=WaitOutcome.CANCELLED)
            raise
        except Exception:
            logger.debug("Trajectory wait.started emit failed", exc_info=True)

    def _finished_draft(self, *, outcome: str, codes: Mapping[str, str]) -> Any:
        payload = self._payload()
        payload.update(codes)
        payload["outcome"] = outcome
        payload["duration_ms"] = max(0, (time.monotonic_ns() - self._started_ns) // 1_000_000)
        return self._context.draft(
            EventType.WAIT_FINISHED,
            operation_id=self._operation_id,
            parent_operation_id=self._parent(),
            payload=payload,
            measurements={"/payload/duration_ms": measurement(MeasurementSource.MONOTONIC_CLOCK, method_version=1)},
        )

    def _abandon(self) -> None:
        self.finished_soon(outcome=WaitOutcome.ABANDONED)

    def _claim_finish(self) -> bool:
        # The lazy-activation thread can still be committing the start while
        # the event-loop task is cancelled or the recorder is closing.
        with self._lock:
            if self._finished:
                return False
            self._finished = True
            self._context.finalizers.discard(self._abandon)
            return self._start_committed

    async def finished(self, *, outcome: str = WaitOutcome.COMPLETED, **codes: str) -> None:
        """Close the wait; *codes* are extra closed-code fields its category defines (never free text)."""
        if not self._claim_finish():
            return
        try:
            await self._context.sink.emit(self._finished_draft(outcome=outcome, codes=codes))
        except Exception:
            logger.debug("Trajectory wait.finished emit failed", exc_info=True)

    def finished_soon(self, *, outcome: str, **codes: str) -> None:
        """Close without awaiting the ack (cancellation paths)."""
        if not self._claim_finish():
            # A wait whose start never took a sequence is dropped; the delayed
            # submission then refuses the start instead of leaving a wait with
            # no observer left to finish it.
            return
        try:
            self._context.sink.emit_soon(self._finished_draft(outcome=outcome, codes=codes))
        except Exception:
            logger.debug("Trajectory wait.finished emit failed", exc_info=True)
