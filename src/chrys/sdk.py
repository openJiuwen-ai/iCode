# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Session-scoped iCode controls. Bind once per running host."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from contextlib import aclosing
from contextvars import ContextVar
from dataclasses import dataclass, field, replace
from typing import TYPE_CHECKING, Literal

from chrys.foundation.events.types import (
    AgentLoadFailed,
    AgentProfileSwitch,
    ApprovalDefaultWrite,
    ApprovalModeResult,
    Error,
    Event,
    ModelProfileSwitched,
    ProfileSwitched,
    SessionClear,
    SessionNew,
    SessionOnlySwitch,
    SessionRestore,
    SessionTransitionResult,
    SetApprovalMode,
    SetModelProfile,
    SettingsReload,
    SettingsReloaded,
    UserInjectCancel,
    UserInjectSteer,
    UserInterrupt,
    UserMessage,
    UserRetry,
    UserRollback,
    Warning,
)
from chrys.foundation.models.workspace_operations import WorkspaceOperation
from chrys.service.approval.policy import ApprovalMode
from chrys.service.mutations.rollback_preview import RollbackPreview

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator

    from chrys.foundation.events.bus import EventBus
    from chrys.orchestration.workflows.catalog import WorkflowCatalog
    from chrys.service.workflows.discovery import SkippedSource

__all__ = [
    "AgentProfileSwitch",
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
    "SessionSettings",
    "SessionTransitions",
    "SessionTurns",
    "SetModelProfile",
    "SettingsChange",
    "SettingsReceipt",
    "SettingsReload",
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
        await self._bus.publish(command, isolate_handler_cancellation=True)

    async def cancel(self, session_id: str | None = None) -> None:
        await self._bus.publish(UserInterrupt(session_id=session_id), isolate_handler_cancellation=True)

    async def withdraw(self, injection_id: str) -> None:
        await self._bus.publish(UserInjectCancel(injection_id=injection_id))

    async def steer(self, injection_id: str) -> bool:
        action = UserInjectSteer(injection_id=injection_id)
        await self._bus.publish(action)
        return action.accepted


class RetryUnavailable(RuntimeError):
    """The session has no failed or interrupted turn to resume."""


class SessionTurns:
    """A single session's prompt, retry and cancellation.

    Observers may cancel or change approval mode inline. Wait for the turn
    result before requesting a settings rebuild or rollback from that reader.
    """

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


class SessionTransitions:
    """Start fresh, clear or restore using the engine's single transition transaction."""

    def __init__(self, bus: EventBus) -> None:
        self._bus = bus

    async def apply(self, command: SessionNew | SessionClear | SessionRestore) -> SessionTransitionResult | None:
        """Leave the receipt on the request too if cancellation crosses the commit point."""
        if (
            isinstance(command, SessionRestore)
            and command.workspace_id
            and command.workspace_operation == WorkspaceOperation.NONE
        ):
            command.workspace_operation = WorkspaceOperation.SELECT
        await self._bus.publish(command)
        return command.result


class SessionRollbacks:
    """Preview and commit on the same idle session, after its last turn has returned."""

    def __init__(
        self,
        bus: EventBus,
        preview: Callable[[int], Awaitable[RollbackPreview]],
        *,
        session_id: Callable[[], str | None] | None = None,
        turn_active: Callable[[], bool] | None = None,
    ) -> None:
        self._bus = bus
        self._preview = preview
        self._session_id = session_id
        self._turn_active = turn_active or bus.in_stream_callback

    def _require_idle(self) -> None:
        if self._turn_active():
            raise RuntimeError("Wait for the turn to finish before rolling back.")

    async def preview(self, target_turn: int) -> RollbackPreview:
        self._require_idle()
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
        self._require_idle()
        if self._session_id is not None:
            preview.require_session(self._session_id())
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


type SettingsChange = AgentProfileSwitch | SetModelProfile | SettingsReload
type SettingsUpdate = ProfileSwitched | ModelProfileSwitched | SettingsReloaded
_settings_request: ContextVar[object | None] = ContextVar("settings_request", default=None)


@dataclass(frozen=True)
class SettingsReceipt:
    """The first terminal reply and warnings produced by this rebuild only."""

    result: SettingsUpdate | Error | AgentLoadFailed | None
    warnings: tuple[Warning, ...]
    applied: bool
    refreshed_agent: tuple[str, str] | None


class SessionSettings:
    """Correlate a rebuild with its inline reply, including work it awaits in child tasks."""

    def __init__(self, bus: EventBus, *, session_id: str | Callable[[], str | None] | None = None) -> None:
        self._bus = bus
        self._session_id = session_id

    async def apply(self, command: SettingsChange) -> SettingsReceipt:
        """Return a busy receipt if a turn observer would wait for its own producer."""
        binding = self._session_id
        sid = binding if binding is None or isinstance(binding, str) else binding()
        if sid is not None and command.session_id is not None and sid != command.session_id:
            raise ValueError("Settings change targets a different session.")
        sid = sid if sid is not None else command.session_id
        if self._bus.in_stream_callback():
            error = Error(
                code="runtime_mutation_busy",
                message="Wait for the turn to finish before changing settings.",
                session_id=sid,
                request_id=command.event_id,
            )
            return SettingsReceipt(error, (), False, None)
        # Each dispatch owns its mutable reply fields, even when the caller reuses a command.
        command = replace(command, session_id=sid)
        if isinstance(command, AgentProfileSwitch | SettingsReload):
            command.applied = False
        if isinstance(command, SettingsReload):
            command.refreshed_agent = None
            # Bound hosts share registries and a process default. The unbound
            # TUI applies its own registry edits and manages the default itself.
            if binding is not None:
                command.bound_profiles = True
                command.session_scoped_model = True
        if isinstance(command, AgentProfileSwitch):
            expected = ProfileSwitched
        elif isinstance(command, SetModelProfile):
            expected = ModelProfileSwitched
        else:
            expected = SettingsReloaded
        result: SettingsUpdate | Error | AgentLoadFailed | None = None
        warnings: list[Warning] = []

        request = object()

        async def collect(event: SettingsUpdate | Error | AgentLoadFailed | Warning) -> None:
            nonlocal result
            if _settings_request.get() is not request:
                return
            if sid is not None and sid != event.session_id:
                return
            if isinstance(event, Error):
                event.request_id = command.event_id
            if isinstance(event, Warning):
                warnings.append(event)
            elif result is None:
                result = event

        topics = (expected, Error, AgentLoadFailed, Warning)
        with _settings_request.set(request):
            for topic in topics:
                await self._bus.subscribe(topic, collect)
            try:
                await self._bus.publish(command)
            finally:
                for topic in topics:
                    await self._bus.unsubscribe(topic, collect)
        return SettingsReceipt(
            result,
            tuple(warnings),
            applied=isinstance(result, ModelProfileSwitched)
            if isinstance(command, SetModelProfile)
            else command.applied,
            refreshed_agent=command.refreshed_agent if isinstance(command, SettingsReload) else None,
        )
