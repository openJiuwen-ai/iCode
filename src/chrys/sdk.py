# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Session-scoped iCode controls. Bind once per running host."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from contextlib import aclosing
from contextvars import ContextVar
from dataclasses import dataclass, field, replace
from datetime import datetime
from types import MethodType
from typing import TYPE_CHECKING, Any, Literal

from chrys.foundation.events.bus import BindOnPublish
from chrys.foundation.events.types import (
    AgentLoadFailed,
    AgentProfileSwitch,
    ApprovalAutoFulfillBlocked,
    ApprovalDefaultWrite,
    ApprovalModeResult,
    ApprovalResponse,
    AskUserResponse,
    BackgroundTaskStop,
    Error,
    Event,
    HookConfirmationResponse,
    InvocationAbortRequested,
    InvocationRetryRequested,
    ModelProfileSwitched,
    ProfileSwitched,
    RetryWaitSkip,
    SessionClear,
    SessionDelete,
    SessionNew,
    SessionOnlySwitch,
    SessionRestore,
    SessionTransitionResult,
    SetApprovalMode,
    SetModelProfile,
    SettingsReload,
    SettingsReloaded,
    ShellToBackground,
    SleepSkip,
    UserInjectCancel,
    UserInjectSteer,
    UserInterrupt,
    UserMessage,
    UserRetry,
    UserRollback,
    Warning,
    WorkflowCancelRequest,
    WorkflowModelChangeRequest,
    WorkflowNodeAnswer,
    WorkflowNodeRetryRequest,
    WorkflowRunRequest,
    WorkspaceChange,
)
from chrys.foundation.models.invocations import UnsentSubagentReports
from chrys.foundation.models.workspace_operations import WorkspaceOperation
from chrys.orchestration.rollback_picker import RollbackChanged, RollbackPicker, RollbackReadState
from chrys.orchestration.session_defaults import SessionDefaults, SettingSnapshot
from chrys.orchestration.settings_edits import SettingsEdits
from chrys.service.approval.policy import ApprovalMode
from chrys.service.mutations.diff import SessionDiff
from chrys.service.mutations.rollback_preview import RollbackPreview
from chrys.service.profiles.agents.edits import AgentProfileEdits
from chrys.service.profiles.agents.user_profiles import UserAgentProfileError, UserAgentProfiles
from chrys.service.profiles.models.edits import ModelCloneSource, ModelProfileEdits, refresh_edited_models
from chrys.service.state.replay import SessionHistory
from chrys.service.workflows.artifacts import WorkflowRunFiles

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator

    from chrys.foundation.events.bus import EventBus
    from chrys.foundation.events.types import RuntimeModelDetails
    from chrys.orchestration.engine.engine import AgentEngine
    from chrys.orchestration.workflows.catalog import WorkflowCatalog
    from chrys.orchestration.workflows.runner import WorkflowRunResult
    from chrys.service.profiles.agents.schema import AgentProfile
    from chrys.service.profiles.models.schema import ModelProfile
    from chrys.service.workflows.discovery import SkippedSource

__all__ = [
    "AgentProfileEdits",
    "AgentProfileSwitch",
    "ApprovalDefaultWrite",
    "ApprovalMode",
    "ApprovalModeResult",
    "ApprovalModes",
    "Cancelled",
    "EndTurn",
    "Errored",
    "EventSubscription",
    "InputReceipt",
    "ModelCloneSource",
    "ModelProfileEdits",
    "Refused",
    "RetryUnavailable",
    "RollbackChanged",
    "RollbackPicker",
    "RollbackPreview",
    "RollbackReadState",
    "SessionDefaults",
    "SessionDiff",
    "SessionEvents",
    "SessionHistory",
    "SessionRollbacks",
    "SessionSettings",
    "SessionTransitions",
    "SessionTurns",
    "SetModelProfile",
    "SettingSnapshot",
    "SettingsChange",
    "SettingsEdits",
    "SettingsReceipt",
    "SettingsReload",
    "TurnInputs",
    "TurnObserver",
    "TurnOutcome",
    "UserAgentProfileError",
    "UserAgentProfiles",
    "WorkflowRunFiles",
    "WorkflowSummary",
    "WorkspaceChange",
    "agent_profile_summary",
    "is_input_refusal",
    "is_model_selection_locked",
    "list_workflows",
    "model_profile_summary",
    "pick_chat_model",
    "refresh_edited_models",
    "workflow_result_payload",
]


@dataclass(frozen=True, slots=True)
class EventSubscription[E: Event]:
    """A notification type paired with its ordered handler."""

    event_type: type[E]
    handler: Callable[[E], Awaitable[None]] = field(hash=False)
    result_owner: Callable[[], object] | None = field(default=None, kw_only=True, hash=False)
    """Observe a command after handlers settle, provided this owner is unchanged since publication."""


type SessionResponse = (
    ApprovalResponse
    | ApprovalAutoFulfillBlocked
    | AskUserResponse
    | WorkflowNodeAnswer
    | WorkflowNodeRetryRequest
    | WorkflowRunRequest
    | WorkflowCancelRequest
    | WorkflowModelChangeRequest
    | SessionDelete
    | HookConfirmationResponse
    | InvocationRetryRequested
    | InvocationAbortRequested
    | RetryWaitSkip
    | ShellToBackground
    | SleepSkip
    | BackgroundTaskStop
)


class SessionEvents:
    """A single consumer's session lifetime, independent of any one prompt stream."""

    def __init__(self, bus: EventBus) -> None:
        self._bus = bus
        self._generation = 0
        self._subscriptions: dict[tuple[type[Event], MethodType | int], Callable[[Event], Awaitable[None]]] = {}

    async def observe(self, *subscriptions: EventSubscription[Any]) -> None:
        """Await each handler inline so a result cannot overtake mounting its tool card."""
        generation = self._generation
        for entry in subscriptions:
            # Re-reading a bound method creates a new object. Other callables can be
            # value-equal while belonging to different consumers.
            handler = entry.handler
            key = (entry.event_type, handler if isinstance(handler, MethodType) else id(handler))
            if key in self._subscriptions:
                continue

            # Give each registration its own identity for EventBus.unsubscribe.
            async def deliver(event: Event, subscription: EventSubscription[Any] = entry) -> None:
                # An in-progress publish can still hold this callback after close
                # and even after the same handler has subscribed again.
                if generation == self._generation:
                    await subscription.handler(event)

            callback = (
                self._observe_result(entry.handler, entry.result_owner, generation)
                if entry.result_owner is not None
                else deliver
            )
            await self._bus.subscribe(entry.event_type, callback)
            self._subscriptions[key] = callback

    def _observe_result(
        self, handler: Callable[[Event], Awaitable[None]], owner: Callable[[], object], generation: int
    ) -> BindOnPublish[Event]:
        """Snapshot before ordinary handlers, then read the settled command in the same view."""

        def capture() -> Callable[[Event], Awaitable[None]]:
            expected = owner()

            async def if_current(event: Event) -> None:
                if generation == self._generation and expected == owner():
                    await handler(event)

            return if_current

        return BindOnPublish(capture, after_handlers=True)

    async def respond(self, response: SessionResponse) -> None:
        """Send a decision or interactive command directly, even while the view is rendering another event."""
        # A cancelled dependency in one listener must not strand a one-shot
        # reply behind it. Cancellation of the publishing task still propagates.
        if isinstance(
            response,
            (
                ApprovalResponse,
                ApprovalAutoFulfillBlocked,
                AskUserResponse,
                HookConfirmationResponse,
                WorkflowNodeAnswer,
            ),
        ):
            await self._bus.publish(response, isolate_handler_cancellation=True)
        else:
            await self._bus.publish(response)

    async def close(self) -> None:
        """Skip pending callbacks for this consumer. Let a handler already running finish."""
        self._generation += 1
        while self._subscriptions:
            (event_type, _), deliver = self._subscriptions.popitem()
            await self._bus.unsubscribe(event_type, deliver)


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
    unsent_subagent_reports: UnsentSubagentReports | None = None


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


_SUBMIT_BLOCKING_ERROR_CODES = {
    "image_attachment_error",
    "vision_unsupported",
    "hook_blocked",
    "not_ready",
    "prompt_admission_conflict",
    "plugin_build_stale",
    "plugin_route_unavailable",
    "retry_missing_user_anchor",
    "retry_owner_changed",
    "working_dir_missing",
    "workflow_active",
    # A prompt shortcut's message: its commands failed, its shortcut is gone from this
    # working folder, or a turn started meanwhile; or the switch it asked for named
    # an agent or model that is gone.
    "prompt_shortcut_command_failed",
    "prompt_shortcut_unavailable",
    "prompt_shortcut_busy",
    "profile_not_found",
    "model_profile_not_found",
}


def is_input_refusal(event: Error | Warning) -> bool:
    """Only inline refusals belong to the submit. A running turn keeps its own errors."""
    if isinstance(event, Warning):
        return event.code in {
            "image_attachment_error",
            "image_attachment_retry_unsupported",
            "image_attachment_while_running",
            "sub_agent_paused",
        }
    return event.code in _SUBMIT_BLOCKING_ERROR_CODES or event.code.startswith("runtime_mutation_")


type InputRefusal = Error | Warning | AgentLoadFailed
type InputStatus = Literal["started", "queued", "retry", "switched", "refused", "cancelled"]


@dataclass(frozen=True, slots=True)
class InputReceipt:
    """Admission only. Queued text is delivered later through UserInjectResult."""

    status: InputStatus
    request_id: str
    timestamp: datetime
    text: str = ""
    client_message_id: str | None = None
    injection_id: str | None = None
    contents: tuple[Any, ...] | None = None
    refusal: InputRefusal | None = None
    model_left_out: bool = False


# Input and settings listeners can dispatch each other inline. Only the innermost
# request owns replies until its publish returns.
_receipt_owner: ContextVar[object | None] = ContextVar("receipt_owner", default=None)


class TurnInputs:
    """Ordered admission for interactive clients. Acknowledgements precede rendering."""

    def __init__(self, bus: EventBus) -> None:
        self._bus = bus

    async def submit(self, command: UserMessage | UserRetry | SessionOnlySwitch) -> InputReceipt:
        owner = asyncio.current_task()
        request = object()
        refusal: InputRefusal | None = None

        async def capture(event: InputRefusal) -> None:
            nonlocal refusal
            if _receipt_owner.get() is not request or asyncio.current_task() is not owner or refusal is not None:
                return
            if isinstance(event, AgentLoadFailed) or is_input_refusal(event):
                refusal = event

        admission = SessionEvents(self._bus)
        try:
            await admission.observe(EventSubscription(Error, capture), EventSubscription(Warning, capture))
            if isinstance(command, SessionOnlySwitch):
                await admission.observe(EventSubscription(AgentLoadFailed, capture))
            with _receipt_owner.set(request):
                await self._bus.publish(command, isolate_handler_cancellation=True)
        finally:
            await admission.close()

        if isinstance(command, SessionOnlySwitch):
            return InputReceipt(
                "switched" if command.applied else "refused",
                command.event_id,
                command.timestamp,
                refusal=None if command.applied else refusal,
                model_left_out=command.model_left_out,
            )
        status: InputStatus = "cancelled" if command.cancel_requested or command.admission_cancelled else "refused"
        contents = None
        injection_id = None
        if isinstance(command, UserRetry):
            if command.accepted:
                status = "retry"
        else:
            injection_id = command.injection_id
            if command.started_turn:
                status = "started"
                if command.prepared_contents is not None:
                    contents = tuple(command.prepared_contents)
            elif command.queued:
                status = "queued"
        return InputReceipt(
            status=status,
            request_id=command.event_id,
            timestamp=command.timestamp,
            text=command.text,
            client_message_id=command.client_message_id,
            injection_id=injection_id,
            contents=contents,
            refusal=refusal if status == "refused" else None,
        )

    async def cancel(self, session_id: str | None = None) -> bool:
        """Interrupt the current turn, or only a matching session when given its full ID. The turn settles separately."""
        return await self._control(UserInterrupt(session_id=session_id))

    async def withdraw(self, injection_id: str) -> bool:
        """Withdraw all pending inputs with this ID. Later submissions may reuse it."""
        return await self._control(UserInjectCancel(injection_id=injection_id))

    async def steer(self, injection_id: str) -> bool:
        return await self._control(UserInjectSteer(injection_id=injection_id))

    async def _control(self, action: UserInterrupt | UserInjectCancel | UserInjectSteer) -> bool:
        with _receipt_owner.set(None):
            await self._bus.publish(action, isolate_handler_cancellation=True)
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
    """Apply a single session or workspace transition and preserve its commit receipt."""

    def __init__(self, bus: EventBus) -> None:
        self._bus = bus

    async def apply(
        self, command: SessionNew | SessionClear | SessionRestore | WorkspaceChange | UserRollback
    ) -> SessionTransitionResult | None:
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
        session_id: str,
        preview_id: str,
        target_turn: int,
        *,
        revert_changes: bool,
        selected_paths: list[str] | None,
        recovery_only: tuple[str, ...] = (),
        state: RollbackReadState | None = None,
    ) -> UserRollback:
        if not isinstance(preview_id, str) or not preview_id:
            raise ValueError("A rollback preview is required.")
        return UserRollback(
            session_id=session_id,
            preview_id=preview_id,
            target_turn=target_turn,
            revert_changes=revert_changes,
            selected_paths=None if selected_paths is None else list(selected_paths),
            recovery_only=recovery_only,
            expected_current_turn=state.current_turn if state is not None else None,
            expected_conversation_revision=state.conversation_revision if state is not None else None,
            expected_build_generation=state.build_generation if state is not None else None,
            expected_workspace_cwd=state.workspace_cwd if state is not None else None,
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
        await SessionTransitions(self._bus).apply(command)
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


def workflow_result_payload(
    result: WorkflowRunResult,
    diagnostics: dict[str, object] | None,
    *,
    duration: float,
    session_id: str | None = None,
) -> dict[str, object]:
    """The CLI and ACP terminal record. Outputs retain declaration order."""
    return {
        "session_id": result.session_id or session_id,
        "run_id": result.run_id,
        "outcome": result.outcome.value,
        "reason": result.reason,
        "node_id": result.node_id,
        "error": result.error,
        "duration": round(duration, 3),
        "diagnostics": diagnostics,
        "outputs": [
            {
                "node_id": output.node_id,
                "activation_id": output.activation_id,
                "text": output.value.text,
                "data": output.value.data,
            }
            for output in result.outputs
        ],
    }


def list_workflows(catalog: WorkflowCatalog) -> tuple[list[WorkflowSummary], tuple[SkippedSource, ...]]:
    """Report active choices and discovery diagnostics without previewing user code."""
    discovery = catalog.discover()
    return [
        WorkflowSummary(source.workflow_id, source.source_kind, source.layout, title, source.canonical_path)
        for source, title, _ in catalog.titled_sources(discovery)
    ], discovery.skipped


type SettingsChange = AgentProfileSwitch | SetModelProfile | SettingsReload
type SettingsUpdate = ProfileSwitched | ModelProfileSwitched | SettingsReloaded


def agent_profile_summary(profile: AgentProfile) -> dict[str, object]:
    """Common list fields only. Do not serialize launch configuration or instructions."""
    return {
        "id": profile.id,
        "name": profile.name,
        "displayName": profile.display_name,
        "description": profile.description,
        "subAgentOnly": profile.sub_agent_only,
    }


def model_profile_summary(profile: ModelProfile) -> dict[str, object]:
    """Describe a model without connection details, credentials or arbitrary options."""
    return {
        "id": profile.id,
        "name": profile.name,
        "provider": profile.provider,
        "apiStyle": profile.api_style,
        "modelId": profile.model_id,
        "maxContextTokens": profile.max_context_tokens,
        "stream": profile.stream,
        "vision": profile.vision,
    }


@dataclass(frozen=True)
class SettingsReceipt:
    """The first terminal reply and warnings produced by this rebuild only."""

    result: SettingsUpdate | Error | AgentLoadFailed | None
    warnings: tuple[Warning, ...]
    applied: bool
    refreshed_agent: tuple[str, str] | None


def is_model_selection_locked(details: RuntimeModelDetails, *, runtime_confirmed: bool = True) -> bool:
    """Ordinary picks yield to the agent or an explicit session override."""
    return runtime_confirmed and details.selection_source not in ("active", "default")


async def pick_chat_model(engine: AgentEngine, profile_id: str) -> SettingsReceipt | InputReceipt | None:
    """Commit a local picker row. Stale rows, busy sessions and turn observers return None.

    A settings receipt means the default was saved, even if the rebuild failed.
    Managed models only switch the current session. ACP explicit overrides use SetModelProfile.
    """
    from chrys.service.profiles.models.env_bridge import activate_model_profile
    from chrys.service.profiles.models.resolver import selectable_profile_by_id

    # A failed session start can leave the previous manifest behind after the build is gone.
    if engine.current.loaded is not None and is_model_selection_locked(engine.runtime_details.model):
        return None
    registry = engine.model_registry
    if registry is None:
        return None
    profile = selectable_profile_by_id(registry, profile_id)
    if profile is None:
        return None
    bus, session_id = engine.event_bus, engine.session_id
    # An inline observer cannot wait on its publisher. Stream readers can outlive the final save.
    if engine.permits.rebuild_busy or bus.in_stream_callback():
        return None
    if registry.managed.get(profile.id) is profile:
        return await TurnInputs(bus).submit(SessionOnlySwitch(model_profile=profile.id, session_id=session_id))
    await asyncio.to_thread(activate_model_profile, profile.id)
    return await SessionSettings(bus).apply(SettingsReload(model_chosen=True, session_id=session_id))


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
            if _receipt_owner.get() is not request:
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
        with _receipt_owner.set(request):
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
