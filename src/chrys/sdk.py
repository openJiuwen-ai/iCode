# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Session-scoped iCode controls. Bind once per running host."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from contextlib import aclosing
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Literal

from chrys.foundation.events.types import (
    ApprovalDefaultWrite,
    ApprovalModeResult,
    Error,
    Event,
    SessionOnlySwitch,
    SessionTransitionResult,
    SetApprovalMode,
    UserInjectCancel,
    UserInjectSteer,
    UserInterrupt,
    UserMessage,
    UserRetry,
    UserRollback,
)
from chrys.service.approval.policy import ApprovalMode
from chrys.service.mutations.rollback_preview import RollbackPreview

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator

    from chrys.foundation.events.bus import EventBus
    from chrys.orchestration.workflows.catalog import WorkflowCatalog
    from chrys.service.workflows.discovery import SkippedSource

__all__ = [
    "ApprovalDefaultWrite",
    "ApprovalMode",
    "ApprovalModeResult",
    "ApprovalModes",
    "Cancelled",
    "EndTurn",
    "Errored",
    "Refused",
    "RetryUnavailable",
    "RollbackPreview",
    "SessionRollbacks",
    "SessionTurns",
    "TurnInputs",
    "TurnObserver",
    "TurnOutcome",
    "WorkflowSummary",
    "list_workflows",
]


class ApprovalModes:
    """Bind once per host. Only a host with an ordered writer can change defaults."""

    def __init__(
        self,
        bus: EventBus,
        *,
        session_id: str | None = None,
        reserve_write: Callable[[str], Awaitable[ApprovalDefaultWrite]] | None = None,
    ) -> None:
        self._bus = bus
        self._session_id = session_id
        self._reserve_write = reserve_write

    async def set_mode(self, mode: str, *, save_default: bool = False) -> ApprovalModeResult:
        """Apply a mode and optionally wait for its own write receipt.

        Concurrent calls may finish out of order. Compare revisions within
        the same host when projecting the latest result into a view.
        """
        target = ApprovalMode(mode)
        if save_default and self._reserve_write is None:
            raise PermissionError("This binding can only change the session approval mode.")
        command = SetApprovalMode(
            mode=target.value,
            session_id=self._session_id,
            reserve_write=self._reserve_write if save_default else None,
        )
        try:
            await self._bus.publish(command, raise_handler_errors=True, isolate_handler_cancellation=True)
        except Exception:
            # EventBus logs every handler failure. An unrelated observer cannot
            # turn an already applied and acknowledged change into a failure.
            if command.result is None:
                raise
        if command.result is None:
            raise RuntimeError("Approval mode change did not reach an active session.")
        return command.result


@dataclass(frozen=True)
class EndTurn:
    """A turn completed normally."""

    kind: Literal["end_turn"] = "end_turn"
    final_text: str = ""


@dataclass(frozen=True)
class Cancelled:
    """A turn was cancelled by the caller."""

    kind: Literal["cancelled"] = "cancelled"
    reason: str = ""


@dataclass(frozen=True)
class Errored:
    """A turn ended with an engine error."""

    kind: Literal["error"] = "error"
    error: Error = field(default_factory=Error)


@dataclass(frozen=True)
class Refused:
    """A gate refused the user input that would have started or resumed the turn; nothing ran.

    The input's own refusal, not an engine failure: the session goes on as before.
    """

    kind: Literal["refused"] = "refused"
    error: Error = field(default_factory=Error)


TurnOutcome = EndTurn | Cancelled | Errored | Refused


type TurnObserver = Callable[[Event], Awaitable[None]]


class TurnInputs:
    """Ordered admission for interactive clients. Acknowledgements precede rendering."""

    def __init__(self, bus: EventBus) -> None:
        self._bus = bus

    async def submit(self, command: UserMessage | UserRetry | SessionOnlySwitch) -> None:
        """The engine fills the receipt in place, including prepared images and retry acceptance."""
        await self._bus.publish(command)

    async def cancel(self, session_id: str | None = None) -> None:
        await self._bus.publish(UserInterrupt(session_id=session_id))

    async def withdraw(self, injection_id: str) -> None:
        await self._bus.publish(UserInjectCancel(injection_id=injection_id))

    async def steer(self, injection_id: str) -> bool:
        action = UserInjectSteer(injection_id=injection_id)
        await self._bus.publish(action)
        return action.accepted


class RetryUnavailable(RuntimeError):
    """The session has no failed or interrupted turn to resume."""


class SessionTurns:
    """A single session's prompt, retry and cancellation, independent of the transport."""

    def __init__(
        self,
        run: Callable[[UserMessage | UserRetry], AsyncGenerator[Event | TurnOutcome]],
        cancel: Callable[[], Awaitable[None]],
        can_retry: Callable[[], bool],
    ) -> None:
        self._run = run
        self._cancel = cancel
        self._can_retry = can_retry

    async def prompt(self, message: str | UserMessage, *, on_event: TurnObserver | None = None) -> TurnOutcome:
        return await self._execute(UserMessage(text=message) if isinstance(message, str) else message, on_event)

    async def retry(self, text: str | None = None, *, on_event: TurnObserver | None = None) -> TurnOutcome:
        if not self._can_retry():
            raise RetryUnavailable("No turn is available for retry.")
        return await self._execute(UserRetry(text=text or ""), on_event)

    async def cancel(self) -> None:
        await self._cancel()

    async def _execute(self, command: UserMessage | UserRetry, observe: TurnObserver | None) -> TurnOutcome:
        # Close in the caller's task even if its observer fails mid-turn. Otherwise
        # async-generator finalization can release admission after the next prompt.
        async with aclosing(self._run(command)) as events:
            async for item in events:
                if not isinstance(item, Event):
                    return item
                if observe is not None:
                    await observe(item)
        raise RuntimeError("Session ended without a turn outcome.")


class SessionRollbacks:
    """Preview a target, then consume that preview on the same live session."""

    def __init__(self, bus: EventBus, preview: Callable[[int], Awaitable[RollbackPreview]]) -> None:
        self._bus = bus
        self._preview = preview

    async def preview(self, target_turn: int) -> RollbackPreview:
        return await self._preview(target_turn)

    @staticmethod
    def confirmation(
        session_id: str, preview_id: str, target_turn: int, *, revert_changes: bool, selected_paths: list[str] | None
    ) -> UserRollback:
        if not isinstance(preview_id, str) or not preview_id:
            raise ValueError("A rollback preview is required.")
        return UserRollback(
            session_id=session_id,
            preview_id=preview_id,
            target_turn=target_turn,
            revert_changes=revert_changes,
            selected_paths=None if selected_paths is None else list(selected_paths),
        )

    async def commit(
        self, preview: RollbackPreview, *, revert_changes: bool = False, selected_paths: list[str] | None = None
    ) -> SessionTransitionResult:
        command = self.confirmation(
            preview.session_id,
            preview.preview_id,
            preview.target_turn,
            revert_changes=revert_changes,
            selected_paths=selected_paths,
        )
        await self._bus.publish(command)
        if command.result is None:
            raise RuntimeError("Rollback returned no result.")
        return command.result


@dataclass(frozen=True, slots=True)
class WorkflowSummary:
    """A discoverable workflow without its entry bytes or plugin configuration."""

    id: str
    source: str
    layout: str
    title: str
    path: str


def list_workflows(catalog: WorkflowCatalog) -> tuple[list[WorkflowSummary], tuple[SkippedSource, ...]]:
    """Report active choices and discovery diagnostics without previewing user code."""
    discovery = catalog.discover()
    return [
        WorkflowSummary(source.workflow_id, source.source_kind, source.layout, title, source.canonical_path)
        for source, title, _ in catalog.titled_sources(discovery)
    ], discovery.skipped
