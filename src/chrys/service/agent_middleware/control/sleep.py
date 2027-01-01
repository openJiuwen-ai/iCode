# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Sleep middleware — intercepts sleep tool calls so the TUI can skip them.

A sleep also ends early once a background command of its agent ended, or its
shell exited while processes it started run on — the result then carries the
end of each log — and, for the main agent, once the user sent a message that
waits for the next model call.  An end its agent already heard of is no news,
nor is a stop the user made that the turn's reminder lists.
"""

from __future__ import annotations

import asyncio
import time
from typing import TYPE_CHECKING

from chrys.foundation.events.types import SleepSkip, UserInterrupt
from chrys.foundation.tool_kinds import KIND_SLEEP, get_tool_kind
from chrys.foundation.util.session_ids import interrupt_targets_session
from chrys.kernel.delegation import current_delegations
from chrys.kernel.middleware import FunctionMiddleware
from chrys.service.agent_middleware._metadata_keys import _SLEEP_INTERRUPTED_KEY, _SLEEP_SKIPPED_KEY
from chrys.service.agent_middleware.control.hook_commit import commit_tool_execution
from chrys.service.agent_middleware.events.hook_dispatch import get_call_id
from chrys.service.tools.background import current_scope
from chrys.service.tools.builtins.sleep import format_sleep_seconds, parse_sleep_seconds

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable
    from pathlib import Path

    from chrys.foundation.events.bus import EventBus
    from chrys.foundation.models.execution_validity import ExecutionValidity
    from chrys.kernel.middleware import FunctionInvocationContext
    from chrys.service.tools.background import BackgroundTasks

_TAIL_LINES = 40
_TAIL_BYTES = 4096
"""The end of one log a sleep that ended early carries."""
_TAILS_BYTES = 8192
"""The ends of all logs one sleep carries; past it, a task gets only its log path."""


class SleepMiddleware(FunctionMiddleware):
    """Intercept ``sleep`` tool calls and race the timer against skip/interrupt events."""

    def __init__(
        self,
        event_bus: EventBus,
        session_id: str | None = None,
        *,
        background_tasks: BackgroundTasks | None = None,
        user_message_waiting: Callable[[], bool] | None = None,
    ) -> None:
        """*user_message_waiting* tells whether the user sent text the next model call delivers (main agent only)."""
        self._bus = event_bus
        self._session_id = session_id
        self._tasks = background_tasks
        self._user_message_waiting = user_message_waiting
        self._active: dict[str, asyncio.Future[str]] = {}
        self._validity: ExecutionValidity | None = None

    def bind_validity(self, validity: ExecutionValidity | None) -> None:
        """Bind the active pass's fixed execution validity; cleared when the pass ends."""
        self._validity = validity

    @property
    def active_call_ids(self) -> tuple[str, ...]:
        """Call ids for sleep invocations that can currently be interrupted."""
        return tuple(self._active)

    def interrupt_active(self) -> tuple[str, ...]:
        """Resolve all active sleeps as interrupted and return their call ids."""
        interrupted: list[str] = []
        for call_id, future in list(self._active.items()):
            if not future.done():
                future.set_result("interrupted")
                interrupted.append(call_id)
        return tuple(interrupted)

    async def process(
        self,
        context: FunctionInvocationContext,
        call_next: Callable[[], Awaitable[None]],
    ) -> None:
        if get_tool_kind(context.function) != KIND_SLEEP:
            await call_next()
            return

        # Sleep short-circuits before HookCommitMiddleware, so commit the
        # checked hook arguments, execution validity, and any pending approval
        # right here before starting or returning (including 0-second sleeps).
        if commit_tool_execution(context, validity=self._validity, require_hook_operation=False) is not None:
            return

        args = context.arguments if isinstance(context.arguments, dict) else {}
        seconds = parse_sleep_seconds(args.get("seconds"))
        if isinstance(seconds, str):
            context.result = seconds
            return

        call_id = get_call_id(context)
        start = time.monotonic()
        loop = asyncio.get_running_loop()
        resolved: asyncio.Future[str] = loop.create_future()
        if call_id:
            self._active[call_id] = resolved

        async def _skip_handler(event: SleepSkip) -> None:
            if call_id and event.call_id == call_id and not resolved.done():
                resolved.set_result("skipped")

        async def _interrupt_handler(event: UserInterrupt) -> None:
            if not interrupt_targets_session(event.session_id, self._session_id):
                return
            # In engine-managed runs, Executor.interrupt() usually resolves active
            # sleeps first so they can publish ToolCallResult before task cancellation.
            # Keep this bus handler as the standalone middleware contract: callers
            # that publish UserInterrupt without an Executor still interrupt sleep.
            if not resolved.done():
                resolved.set_result("interrupted")

        await self._bus.subscribe(SleepSkip, _skip_handler)
        await self._bus.subscribe(UserInterrupt, _interrupt_handler)
        try:
            while True:
                elapsed = time.monotonic() - start
                remaining = seconds - elapsed
                if (early := await self._woke_early(min(seconds, int(elapsed)), seconds)) is not None:
                    context.result = early
                    return
                if remaining <= 0:
                    context.result = f"Slept for {format_sleep_seconds(seconds)}."
                    return
                try:
                    # Wake in short ticks so cancellation, timer drift and the
                    # early wake-ups above stay bounded.
                    # ``shield`` keeps the shared event Future reusable after wait_for timeouts.
                    resolution = await asyncio.wait_for(asyncio.shield(resolved), timeout=min(1.0, remaining))
                except TimeoutError:
                    continue
                elapsed_seconds = min(seconds, int(time.monotonic() - start))
                if resolution == "interrupted":
                    if isinstance(context.metadata, dict):
                        context.metadata[_SLEEP_INTERRUPTED_KEY] = True
                    context.result = (
                        f"Sleep interrupted after {format_sleep_seconds(elapsed_seconds)} "
                        f"(requested {format_sleep_seconds(seconds)})."
                    )
                else:
                    if isinstance(context.metadata, dict):
                        context.metadata[_SLEEP_SKIPPED_KEY] = True
                    context.result = (
                        f"Sleep skipped by user after {format_sleep_seconds(elapsed_seconds)} "
                        f"(requested {format_sleep_seconds(seconds)})."
                    )
                return
        finally:
            if call_id and self._active.get(call_id) is resolved:
                del self._active[call_id]
            await self._bus.unsubscribe(SleepSkip, _skip_handler)
            await self._bus.unsubscribe(UserInterrupt, _interrupt_handler)

    async def _woke_early(self, elapsed: int, requested: int) -> str | None:
        """The result of a sleep that ends now for a background command or the user, or None to sleep on."""
        news = self._tasks.unreported(current_scope.get()) if self._tasks is not None else []
        user = self._user_message_waiting is not None and self._user_message_waiting()
        delegations = current_delegations.get()
        report = delegations is not None and delegations.pending
        if not news and not user and not report:
            return None
        lines = [
            f"Sleep ended early after {format_sleep_seconds(elapsed)} (requested {format_sleep_seconds(requested)})."
        ]
        if report:
            lines.append("A subagent report is ready.")
        if user:
            lines.append("The user sent a new message.")
        # An outcome that changes while the logs are read is news for a later sleep, with its own tail.
        outcomes = [task.outcome for task in news]
        tails = await asyncio.to_thread(_log_tails, [task.log_path for task in news]) if news else []
        for task, outcome, tail in zip(news, outcomes, tails, strict=True):
            task.reported = outcome
            lines.append(f"Background task {task.id} ({task.processes}): {outcome}. Log: {task.log_path}")
            if tail:
                lines.append(f"End of its log:\n{tail}")
        return "\n".join(lines)


def _log_tails(paths: list[Path]) -> list[str]:
    """The last lines of each log, within the size each one and all of them together may take."""
    tails: list[str] = []
    left = _TAILS_BYTES
    for path in paths:
        tail = _log_tail(path, min(_TAIL_BYTES, left)) if left > 0 else ""
        left -= len(tail.encode("utf-8"))
        tails.append(tail)
    return tails


def _log_tail(path: Path, limit: int) -> str:
    try:
        with path.open("rb") as log:
            size = log.seek(0, 2)
            log.seek(max(0, size - limit))
            data = log.read(limit)
    except OSError:
        return ""
    lines = data.decode("utf-8", errors="replace").splitlines()
    if size > limit:
        # The first line read is most likely the end of a longer one.
        lines = lines[1:]
    return "\n".join(lines[-_TAIL_LINES:])
