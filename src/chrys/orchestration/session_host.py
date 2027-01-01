# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Headless session host for running Chrys agents outside the TUI."""

from __future__ import annotations

import asyncio
import contextlib
import os
import time
from collections.abc import AsyncGenerator, AsyncIterator, Awaitable, Callable, Collection
from contextlib import aclosing, asynccontextmanager
from dataclasses import dataclass, field, replace
from pathlib import Path

from chrys.foundation.config.settings import Settings
from chrys.foundation.config.settings_store import LoadedSettings
from chrys.foundation.events.bus import EventBus, EventStream, stream_control
from chrys.foundation.events.types import (
    AgentLoadFailed,
    AgentLoadFinished,
    AgentLoadProgress,
    AgentLoadStarted,
    AgentRuntimeUpdated,
    ApprovalModeUpdated,
    ApprovalRequest,
    ApprovalReviewed,
    AskUserTimedOut,
    CompactionFinished,
    CompactionStarted,
    ContextCompressed,
    Error,
    Event,
    InvocationAborted,
    InvocationAnswerWithdrawn,
    InvocationCascadeAborted,
    InvocationCompactionCommitted,
    InvocationCompactionFinished,
    InvocationCompactionStarted,
    InvocationContentAbandoned,
    InvocationContentDelta,
    InvocationContentFinished,
    InvocationContextPressure,
    InvocationContextUpdate,
    InvocationDelegationReminder,
    InvocationDelegationsDrained,
    InvocationEvent,
    InvocationMessage,
    InvocationPaused,
    InvocationProgress,
    InvocationResumed,
    InvocationRetryAttempt,
    InvocationSettled,
    InvocationStarted,
    InvocationSteered,
    InvocationToolCallArgsUpdated,
    InvocationToolCallProgress,
    InvocationToolCallResult,
    InvocationToolCallStart,
    InvocationToolCallStatusUpdated,
    QuestionToUser,
    SandboxAccessDenied,
    SessionRestore,
    SessionRestored,
    SessionSaved,
    StateChanged,
    TodoListUpdated,
    ToolCompacted,
    TurnStarted,
    UnansweredInputDropped,
    UsageUpdate,
    UserInjectResult,
    UserMessage,
    UserRetry,
    Warning,
    WorkflowNodeAnswered,
    WorkflowNodeAskUser,
    WorkflowNodeStateChanged,
    WorkflowRunAccepted,
    WorkflowRunFinished,
    WorkflowRunRejected,
    WorkflowRunRequest,
)
from chrys.foundation.events.workflow import WORKFLOW_RUN_EVENTS
from chrys.foundation.i18n import DisplayBlock, DisplaySequence, MessageRef, msg
from chrys.foundation.i18n.formatting import format_message
from chrys.foundation.models.invocations import UnsentSubagentReports
from chrys.foundation.models.session_surface import SessionSurface
from chrys.foundation.models.workflow_session import (
    WorkflowDraft,
    WorkflowSessionSelection,
    WorkflowTarget,
    WorkspaceSnapshot,
)
from chrys.foundation.models.workspace import Workspace, session_workdirs
from chrys.foundation.platform import get_platform
from chrys.foundation.trajectory.ids import new_analytics_id
from chrys.foundation.util.once_close import finish_close
from chrys.orchestration.engine.assembly import assemble_agent_engine
from chrys.orchestration.engine.engine import AgentEngine
from chrys.orchestration.engine.workspaces import WORKSPACE_REFERENCE_MISSING
from chrys.orchestration.local_session import LocalSession
from chrys.orchestration.workflows.catalog import WorkflowCatalog
from chrys.orchestration.workflows.preview import PreparedWorkflow
from chrys.orchestration.workflows.runner import WorkflowRunResult
from chrys.sdk import (
    ApprovalModes,
    InputReceipt,
    SessionDiff,
    SessionRollbacks,
    SessionSettings,
    SessionTransitions,
    SessionTurns,
    TurnInputs,
)
from chrys.sdk import Cancelled as Cancelled
from chrys.sdk import EndTurn as EndTurn
from chrys.sdk import Errored as Errored
from chrys.sdk import Refused as Refused
from chrys.sdk import TurnOutcome as TurnOutcome
from chrys.service.approval.policy import ApprovalMode
from chrys.service.profiles.agents.loader import read_profile_dir
from chrys.service.profiles.agents.registry import AgentProfileRegistry, is_managed_agent_selector
from chrys.service.profiles.agents.schema import AgentProfile, MCPServerConfig
from chrys.service.profiles.file_scan import unreadable_notes
from chrys.service.profiles.models.registry import ModelProfileRegistry
from chrys.service.profiles.models.resolver import bind_saved_model_name
from chrys.service.state.store import AmbiguousSessionIdError as AmbiguousSessionIdError
from chrys.service.state.store import JsonFileStateStore, SessionTranscript, StartupSessionInUseError, StateStore
from chrys.service.workflows.artifacts import WorkflowRunFiles
from chrys.service.workflows.discovery import Discovery
from chrys.service.workflows.graph import ManifestWarning
from chrys.service.workflows.outcomes import REASON_DEADLINE_EXCEEDED
from chrys.service.workspaces.registry import RegistrySnapshot

_AGENT_PROFILE_NOT_FOUND = msg(
    "session_host.agent_profile_not_found",
    fallback="Agent profile not found: {name}",
)
_AGENT_PROFILE_NOT_FOUND_WITH_AVAILABLE = msg(
    "session_host.agent_profile_not_found_with_available",
    fallback="Agent profile not found: {name}. Available profiles: {available}",
)
_AGENT_PROFILE_UNREADABLE = msg(
    "session_host.agent_profile_unreadable",
    fallback="Agent profile not found: {name}. Could not read these profile files: {files}",
)
_AGENT_PROFILE_NOT_FOUND_WITH_AVAILABLE_AND_UNREADABLE = msg(
    "session_host.agent_profile_not_found_with_available_and_unreadable",
    fallback="Agent profile not found: {name}. Available profiles: {available}. "
    "Could not read these profile files: {files}",
)
_SESSION_NOT_FOUND = msg(
    "session_host.session_not_found",
    fallback="Session not found: {session_id}",
)
_NO_FINAL_RESPONSE = msg(
    "session_host.no_final_response",
    fallback="Agent run ended without a final response.",
)
_HEADLESS_INTERACTION_REQUIRED = msg(
    "session_host.headless_interaction_required",
    fallback="Agent requested user input in headless mode: {detail}",
    multiline=True,
)

# Bound pending references per turn. The stream is drained independently so
# even a burst emitted synchronously during admission can apply backpressure.
_TURN_EVENT_CAPACITY = 64

_HEADLESS_RUN_EVENT_TYPES = (
    AgentLoadFailed,
    AgentLoadFinished,
    AgentLoadProgress,
    AgentLoadStarted,
    InvocationMessage,
    InvocationContentDelta,
    InvocationContentFinished,
    InvocationAnswerWithdrawn,
    InvocationContentAbandoned,
    InvocationSteered,
    AgentRuntimeUpdated,
    TurnStarted,
    UnansweredInputDropped,
    ApprovalModeUpdated,
    ApprovalRequest,
    ApprovalReviewed,
    SandboxAccessDenied,
    CompactionFinished,
    CompactionStarted,
    ContextCompressed,
    InvocationContextPressure,
    InvocationContextUpdate,
    Error,
    QuestionToUser,
    InvocationRetryAttempt,
    SessionRestored,
    SessionSaved,
    StateChanged,
    InvocationAborted,
    InvocationCascadeAborted,
    InvocationCompactionCommitted,
    InvocationCompactionFinished,
    InvocationCompactionStarted,
    InvocationStarted,
    InvocationDelegationReminder,
    InvocationDelegationsDrained,
    InvocationSettled,
    InvocationPaused,
    InvocationProgress,
    InvocationResumed,
    InvocationToolCallArgsUpdated,
    InvocationToolCallProgress,
    InvocationToolCallResult,
    InvocationToolCallStart,
    InvocationToolCallStatusUpdated,
    TodoListUpdated,
    ToolCompacted,
    UsageUpdate,
    UserInjectResult,
    Warning,
    WorkflowRunAccepted,
    WorkflowRunRejected,
    *WORKFLOW_RUN_EVENTS,
)


_InvocationProse = (
    InvocationMessage
    | InvocationContentDelta
    | InvocationContentFinished
    | InvocationContentAbandoned
    | InvocationAnswerWithdrawn
)
"""Model output a subagent keeps private: only its own invocation's stream shows it."""

WORKSPACE_WARNING_CODES: frozenset[str] = frozenset(
    {
        "workspace_registry_unreadable",
        "workspace_membership_write_failed",
        "workspace_membership_saved_open_failed",
        "workspace_selected",
        WORKSPACE_REFERENCE_MISSING,
    }
)
"""Workspace notices a frontend reports before its prompt event stream exists."""


@asynccontextmanager
async def collect_workspace_warnings(
    bus: EventBus, codes: Collection[str], warnings: list[Warning]
) -> AsyncGenerator[None]:
    """Append the workspace warnings published while the context is open to *warnings*."""

    async def collect_workspace_warning(event: Warning) -> None:
        if event.code in codes:
            warnings.append(event)

    await bus.subscribe(Warning, collect_workspace_warning)
    try:
        yield
    finally:
        await bus.unsubscribe(Warning, collect_workspace_warning)


def allows_headless_event(event: Event) -> bool:
    """Keep the existing headless boundary after execution families converge."""
    if not isinstance(event, _HEADLESS_RUN_EVENT_TYPES):
        return False
    if not isinstance(event, InvocationEvent):
        return True
    if event.origin.root.kind in {"workflow_node", "side_question"}:
        return False
    return event.origin.kind == "turn" or not isinstance(event, _InvocationProse)


def allows_workflow_node_event(event: Event) -> bool:
    """Whether a workflow agent node's own activity may reach a headless workflow stream that asked for it.

    The complement of what :func:`allows_headless_event` drops for workflow-rooted invocations: tool calls,
    retries, compaction and subagent lifecycle, and the node's own prose. A node's subagents keep their prose
    private, as a chat turn's do.
    """
    if not isinstance(event, InvocationEvent) or not isinstance(event, _HEADLESS_RUN_EVENT_TYPES):
        return False
    if event.origin.root.kind != "workflow_node":
        return False
    return event.origin.kind == "workflow_node" or not isinstance(event, _InvocationProse)


@dataclass(frozen=True)
class HeadlessRunResult:
    """Final response from one headless agent turn; ``events`` stays empty unless the caller asked to keep them."""

    text: str
    session_id: str
    events: list[Event] = field(default_factory=list)
    unsent_subagent_reports: UnsentSubagentReports | None = None


class HeadlessRunError(RuntimeError):
    """Raised when a headless agent turn ends with an engine error."""

    def __init__(self, event: Error) -> None:
        self.event = event
        super().__init__(event.message or event.code or "Headless agent run failed")


class WorkflowRunRejectedError(RuntimeError):
    """The engine refused the workflow run request; ``event`` carries the reason code."""

    def __init__(self, event: WorkflowRunRejected) -> None:
        super().__init__(f"{event.error}: {event.message}")
        self.event = event


class WorkflowBindingReviewRequired(ValueError):
    """Local trust does not authorize newly resolved plugin bindings."""

    def __init__(self, prepared: PreparedWorkflow) -> None:
        super().__init__("Review workflow plugin bindings before running.")
        self.prepared = prepared


class WorkflowRunTimeoutError(TimeoutError):
    """The workflow deadline expired before a run could be accepted."""


class AgentProfileNotFoundError(KeyError):
    """Raised when an agent profile selector can't be resolved against the registry."""

    def __init__(self, message: str, *, display_message: MessageRef | None = None) -> None:
        self.display_message = display_message
        super().__init__(message)


class SessionNotFoundError(KeyError):
    """Raised when a session id (full or short) doesn't match any stored session."""

    def __init__(self, message: str, *, display_message: MessageRef | None = None) -> None:
        self.display_message = display_message
        super().__init__(message)


def _normalize_cwd(cwd: str | None) -> str:
    # A folder name may begin or end with spaces; only a blank path means none.
    if not cwd or not cwd.strip():
        return ""
    # Keep `..` for the OS to resolve after symlinks, as the workspace paths do.
    return str(Path(os.path.expanduser(cwd)).absolute())


def agent_profile_not_found(name: str, registry: AgentProfileRegistry) -> AgentProfileNotFoundError:
    """The error for a selector nothing resolved, naming any profile file that could not be read.

    A file with a YAML error and a name nobody registered both read as "not found",
    so the user rebuilds a profile that was never the problem.  The files are read
    afresh rather than remembered: the registry drops them once it has loaded what
    it could, and a stale list would name a file the user has already fixed.

    The list and the unreadable files answer different questions — "which name did
    you mean" and "why was my name not there" — so both are said when both apply.
    """
    # Only re-read a directory this registry actually loaded from. A pure in-memory
    # registry has no user directory; scanning a host default would blame files that
    # have nothing to do with the selector that missed.
    user_dir = registry.user_directory
    notes = unreadable_notes(read_profile_dir(user_dir)) if user_dir is not None else None
    available_names = sorted(registry.list_names())
    if available_names and notes is not None:
        display_message = _AGENT_PROFILE_NOT_FOUND_WITH_AVAILABLE_AND_UNREADABLE.bind(
            name=name, available=DisplaySequence(available_names), files=notes
        )
    elif notes is not None:
        display_message = _AGENT_PROFILE_UNREADABLE.bind(name=name, files=notes)
    elif available_names:
        display_message = _AGENT_PROFILE_NOT_FOUND_WITH_AVAILABLE.bind(
            name=name, available=DisplaySequence(available_names)
        )
    else:
        display_message = _AGENT_PROFILE_NOT_FOUND.bind(name=name)
    # The raw text is what --json, ACP and the logs carry; the display text is for people.
    return AgentProfileNotFoundError(format_message(display_message), display_message=display_message)


class ChrysSessionHost:
    """Owns one event bus, one engine, and one session for non-TUI callers.

    ``start()`` is an explicit, idempotent lifecycle boundary.  Callers that
    need startup events can pass an observer to ``turns.prompt()`` before
    starting. The legacy iterators and ``run_until_final()`` consume the
    same stream as the SDK.

    Callers pass a validated absolute ``cwd`` or omit it.
    """

    def __init__(
        self,
        *,
        profile_name: str = "",
        session_id: str | None = None,
        settings: Settings | None = None,
        loaded_settings: LoadedSettings | None = None,
        event_bus: EventBus | None = None,
        agent_registry: AgentProfileRegistry | None = None,
        model_registry: ModelProfileRegistry | None = None,
        state_store: StateStore | None = None,
        approval_mode: ApprovalMode | None = ApprovalMode.BYPASS,
        cwd: str | None = None,
        workspace: Workspace | None = None,
        workspace_id: str | None = None,
        workspace_snapshot: RegistrySnapshot | None = None,
        mcp_overlay: list[MCPServerConfig] | None = None,
        allow_user_interaction: bool = False,
        on_successful_turn: Callable[[], None] | None = None,
        on_turn_started: Callable[[], None] | None = None,
        surface: SessionSurface | None = None,
        pause_failed_sub_agents: bool = True,
        async_subagents: bool = True,
        auto_memory_host: bool = True,
    ) -> None:
        self._surface = surface
        self._profile_selector = profile_name.strip()
        self._restore_session_id = (session_id or "").strip() or None
        if not self._profile_selector and not self._restore_session_id:
            error_message = "profile_name is required."
            raise ValueError(error_message)
        self._bus = event_bus or EventBus()
        self._agent_registry = agent_registry or AgentProfileRegistry()
        self._model_registry = model_registry or ModelProfileRegistry()
        self._state_store = state_store or JsonFileStateStore()
        self._cwd = _normalize_cwd(cwd)
        self._workflow_catalog: WorkflowCatalog | None = None
        self._workflow_selection: WorkflowSessionSelection | None = None
        self._workspace = workspace
        self._workspace_id = workspace_id
        self._workspace_snapshot = workspace_snapshot
        self._mcp_overlay = list(mcp_overlay or [])
        self._allow_user_interaction = allow_user_interaction
        self._started = False
        self._startup: asyncio.Task[None] | None = None
        self._startup_waiters = 0
        self._startup_drain: asyncio.Future[None] | None = None
        self._run_lock = asyncio.Lock()
        self._inputs = TurnInputs(self._bus)
        self._active_input: UserMessage | UserRetry | None = None
        self._turn_stream: EventStream | None = None
        self._last_turn_outcome: TurnOutcome | None = None
        self._engine = assemble_agent_engine(
            self._bus,
            settings,
            loaded_settings=loaded_settings,
            agent_registry=self._agent_registry,
            model_registry=self._model_registry,
            state_store=self._state_store,
            initial_approval_mode=approval_mode,
            mcp_overlay=self._mcp_overlay,
            initial_workspace=self._launch_workspace(),
            on_successful_turn=on_successful_turn,
            on_turn_started=on_turn_started,
            allow_user_interaction=allow_user_interaction,
            surface=surface,
            pause_failed_sub_agents=pause_failed_sub_agents,
            async_subagents=async_subagents,
            auto_memory_host=auto_memory_host,
        )
        self._local = LocalSession(self._engine)

    @property
    def approval_modes(self) -> ApprovalModes:
        return ApprovalModes(self._bus, session_id=self.session_id)

    @property
    def session_settings(self) -> SessionSettings:
        return SessionSettings(self._bus, session_id=lambda: self.session_id)

    @property
    def transitions(self) -> SessionTransitions:
        return SessionTransitions(self._bus)

    @property
    def diffs(self) -> SessionDiff:
        return SessionDiff(self._state_store, self._engine)

    async def history(self) -> SessionTranscript | None:
        """Read the current session's persisted transcript, including compressed segments."""
        if not self.session_id:
            return None
        return await self._state_store.load_session_transcript(
            self.session_id, prefer_recovery=self._engine.recovered_from_sidecar, include_folds=True
        )

    @property
    def rollbacks(self) -> SessionRollbacks:
        # The producer can finish while the reader is still rendering the final reply.
        return SessionRollbacks(
            self._bus,
            self._engine.rollback.preview,
            session_id=lambda: self.session_id,
            turn_active=self._run_lock.locked,
        )

    @property
    def turns(self) -> SessionTurns:
        """Bind SDK operations without making the host retain its own bound methods."""
        return SessionTurns(self._turn_events, self.cancel_current_turn, lambda: self._engine.can_retry)

    @property
    def event_bus(self) -> EventBus:
        """Event bus used by this host."""
        return self._bus

    @property
    def sessions_root(self) -> Path:
        """Directory of the store this host opened."""
        return self._state_store.sessions_root

    @property
    def sessions_root_identity(self) -> tuple[int, int] | None:
        """Physical ``(st_dev, st_ino)`` identity of the store root this host opened."""
        return self._state_store.sessions_root_identity

    @property
    def engine(self) -> AgentEngine:
        """Engine owned by this host."""
        return self._engine

    @property
    def _settings(self) -> Settings:
        """The engine's current settings, not a copy taken at construction.

        Held nowhere here on purpose: the engine owns the handle, and a second
        field would answer with whatever was true when this host was built —
        stale from the first reload or session restore onwards.
        """
        return self._engine.settings

    @property
    def session_id(self) -> str | None:
        """Current canonical session id, or ``None`` before start."""
        return self._engine.session_id

    @property
    def approval_mode(self) -> ApprovalMode:
        """Live mode, including session-only changes made after startup."""
        return self._engine.approval_mode

    @property
    def vision_enabled(self) -> bool:
        """Whether the currently built runtime model accepts image input."""
        return self._engine.runtime_details.model.vision

    @property
    def image_send_limit_bytes(self) -> int:
        """The most bytes an image sent with a prompt takes; a larger one is compressed."""
        return self._engine.settings.image_send_limit_bytes()

    @property
    def running_background_tasks(self) -> int:
        """How many of the session's shell commands run in the background; shutting down stops them."""
        tasks = self._engine.session.background_tasks
        return len(tasks.running) if tasks is not None else 0

    @property
    def last_turn_outcome(self) -> TurnOutcome | None:
        """Structured outcome for the most recently completed streamed turn."""
        return self._last_turn_outcome

    def _launch_workspace(self) -> Workspace | None:
        return self._workspace or (Workspace(primary_cwd=self._cwd) if self._cwd else None)

    async def start(self) -> None:
        """Start a fresh session or restore the configured existing session.

        Idempotent. Callers that need to observe startup/restore events through
        ``iter_run_events()`` should let the first run drive startup so the
        event stream is already subscribed before load events are published.
        """
        # A prompt arriving after abandoned prewarming must wait for cleanup,
        # not inherit the cancellation of a build it never joined.
        if self._startup_drain is not None:
            await asyncio.shield(self._startup_drain)
        if self._started:
            return
        if self._startup is None:
            self._startup = asyncio.create_task(self._start())
        # Explicit startup and the first prompt share the build. Neither owns
        # the other's cancellation, but the last waiter drains an abandoned build.
        self._startup_waiters += 1
        try:
            await asyncio.shield(self._startup)
        except asyncio.CancelledError:
            if self._startup_waiters == 1 and not self._startup.done():
                self._startup_drain = asyncio.get_running_loop().create_future()
                try:
                    await self._cancel_startup()
                finally:
                    if not self._startup_drain.done():
                        self._startup_drain.set_result(None)
                    self._startup_drain = None
            raise
        finally:
            self._startup_waiters -= 1
            if not self._startup_waiters:
                self._startup = None

    async def _cancel_startup(self) -> None:
        startup = self._startup
        if startup is None or startup.done():
            return
        if not startup.cancelling():
            startup.cancel()
        await finish_close(asyncio.gather(startup, return_exceptions=True))

    async def _start(self) -> None:
        self._load_registries_if_needed()
        # Hosts share a registry but own their defaults independently.
        handle = self._engine.settings_handle
        loaded = bind_saved_model_name(self._model_registry, handle.base)
        if loaded is not handle.base:
            handle.install(loaded)
        if self._restore_session_id:
            await self.restore_session(self._restore_session_id)
            return
        if not self._profile_selector:
            error_message = "profile_name is required to start a new session."
            raise ValueError(error_message)
        if self._surface in (SessionSurface.CLI, SessionSurface.TUI) and is_managed_agent_selector(
            self._profile_selector
        ):
            from chrys.service.plugins.runtime import discover_profiles

            workspace = self._launch_workspace()
            await asyncio.to_thread(
                discover_profiles,
                workspace.primary_cwd if workspace else Path.cwd(),
                self._agent_registry,
                self._model_registry,
            )
        profile = self._resolve_profile(self._profile_selector)
        if self._engine.session_id is not None:
            # An earlier fresh start may have allocated an ID before its build failed.
            await self._local.reset_failed_restore(reload_settings=False)
        await self._local.start_new(
            profile,
            workspace_id=self._workspace_id,
            workspace=self._launch_workspace(),
            workspace_snapshot=self._workspace_snapshot,
        )
        self._finish_startup()

    async def restore_session(self, session_id: str) -> None:
        """Restore a saved session into this host."""
        target_session_id = await self._resolve_restore_session_id(session_id)
        if not target_session_id:
            error_message = "session_id is required to restore a session."
            raise ValueError(error_message)
        self._load_registries_if_needed()
        if self._profile_selector and not is_managed_agent_selector(self._profile_selector):
            # Validate early for CLI diagnostics, but restore must receive the original selector.
            self._resolve_profile(self._profile_selector)
        await self._local.prepare_restore()
        # Promote a requested short id to the canonical id used by restore events and future idempotent starts.
        self._restore_session_id = target_session_id
        request = SessionRestore(
            session_id=target_session_id,
            require_leave_confirmation=False,
            workspace_snapshot=self._workspace_snapshot,
            primary_cwd=self._cwd,
            workspace_id=self._workspace_id,
            profile_name=self._profile_selector,
            working_dirs=(
                [d.path for d in session_workdirs(self._workspace) if not d.is_primary]
                if self._workspace is not None
                else None
            ),
        )

        try:
            result = await self.transitions.apply(request)
        finally:
            if request.result is None or request.result.runtime_session_id is None:
                self._started = False
        if result is None:
            raise HeadlessRunError(
                Error(
                    code="session_restore_failed",
                    message="Session restore returned no result.",
                    session_id=target_session_id,
                )
            )
        if result.error is not None:
            error = result.error
            raise HeadlessRunError(
                Error(
                    code=error.code,
                    message=error.message,
                    display_message=error.display_message,
                    display_hint=error.display_hint,
                    session_id=target_session_id,
                )
            )
        if result.runtime_session_id is None:
            raise HeadlessRunError(
                Error(
                    code="session_restore_failed",
                    message="Session history was restored, but no live runtime is available.",
                    session_id=target_session_id,
                )
            )
        self._finish_startup()

    def _finish_startup(self) -> None:
        """Consume the one-shot inputs from the startup request."""
        if self._started:
            return
        workspace = self._engine.workspace
        if self._workspace_id is not None or (workspace is not None and workspace.id):
            self._cwd = ""
        self._workspace_id = None
        self._workspace_snapshot = None
        self._started = True
        # The first iter_retry_events call can itself drive restoration.
        # Pin its target before the startup waiters are woken.
        if isinstance(self._active_input, UserRetry) and self._active_input.retry_owner is None:
            self._bind_retry_owner(self._active_input)

    def iter_run_events(self, message: str | UserMessage) -> AsyncIterator[Event]:
        """Compatibility iterator that raises for unsuccessful outcomes."""
        return self._legacy_events(message, raise_for_outcome=True)

    def iter_turn_events(self, message: str | UserMessage) -> AsyncIterator[Event]:
        return self._legacy_events(message)

    def iter_retry_events(self, text: str | None = None) -> AsyncIterator[Event]:
        return self._legacy_events(UserRetry(text=text or ""))

    async def _legacy_events(
        self, command: str | UserMessage | UserRetry, *, raise_for_outcome: bool = False
    ) -> AsyncGenerator[Event]:
        if isinstance(command, str):
            command = UserMessage(text=command)
        async with aclosing(self._turn_events(command)) as events:
            async for item in events:
                if isinstance(item, Event):
                    yield item
                elif raise_for_outcome:
                    self._require_end_turn(item)

    def _bind_retry_owner(self, request: UserRetry) -> None:
        lease = self._engine.turns.turn_state.lease
        request.session_id = self.session_id
        request.retry_owner = (self._engine.session_generation, lease.next_run_generation, lease.conversation_revision)

    def _retry_session_changed(self, request: UserMessage | UserRetry) -> bool:
        return (
            isinstance(request, UserRetry)
            and request.retry_owner is not None
            and (request.session_id != self.session_id or request.retry_owner[0] != self._engine.session_generation)
        )

    async def cancel_current_turn(self) -> None:
        """Interrupt the active turn without waiting for the admission lock."""
        if self._active_input is not None and self._retry_session_changed(self._active_input):
            self._active_input.cancel_requested = True
            return
        if self._engine.workflows.active_run_id is not None:
            self._engine.workflows.cancel_active()
            return
        if self._active_input is not None:
            self._active_input.cancel_requested = True
            if not self._started and self._turn_stream is not None:
                # No engine turn to interrupt yet. Stream cleanup cancels only
                # this prompt's startup waiter, preserving any explicit prewarm.
                self._turn_stream.finish()
                return
        with stream_control(self._turn_stream.reader if self._turn_stream else None):
            await self._inputs.cancel(self.session_id)

    async def _turn_events(self, command: UserMessage | UserRetry) -> AsyncGenerator[Event | TurnOutcome]:
        if self._run_lock.locked():
            raise RuntimeError("Concurrent turns are not supported for a ChrysSessionHost.")
        request = replace(command, cancel_requested=False, admission_cancelled=False)
        if isinstance(request, UserRetry) and self._started:
            self._bind_retry_owner(request)
        async with (
            self._run_lock,
            self._bus.stream(*_HEADLESS_RUN_EVENT_TYPES, capacity=_TURN_EVENT_CAPACITY) as stream,
        ):
            self._last_turn_outcome = None
            self._active_input = request
            interrupted: bool | None = None
            admitted = False
            receipt: InputReceipt | None = None
            prompt_session_id: str | None = None

            async def produce() -> None:
                nonlocal admitted, receipt, interrupted, prompt_session_id
                try:
                    if not self._started and not request.cancel_requested:
                        try:
                            await self.start()
                        except asyncio.CancelledError:
                            if not request.cancel_requested:
                                raise
                    if request.cancel_requested:
                        return
                    admitted = True
                    if isinstance(request, UserMessage):
                        request.session_id = self.session_id
                    turns = self._engine.turns
                    lease = turns.turn_state.lease
                    with lease.observe_submission(request) as submission:
                        receipt = await self._inputs.submit(request)
                        if receipt.status in ("refused", "cancelled"):
                            return
                        # A fresh prompt can wait for a restore during admission.
                        # Its owner is the session that actually started the turn.
                        if receipt.status == "started":
                            prompt_session_id = self.session_id
                        await turns.wait_for_run_task(submission if submission.task is not None else None)
                        if submission.task is not None:
                            interrupted = submission.task in lease.interrupted_tasks
                finally:
                    stream.finish()

            # Keep draining during startup, admission and the final session save.
            producer = asyncio.create_task(produce())
            final: InvocationMessage | None = None
            error: Error | None = None
            question: QuestionToUser | None = None

            async def stop_producer() -> None:
                # Keep admission until interrupt and producer have settled,
                # including when the caller cancels a second time.
                if not admitted:
                    producer.cancel()
                    with contextlib.suppress(asyncio.CancelledError):
                        await producer
                    return
                try:
                    if not self._engine.session.shutting_down and not self._retry_session_changed(request):
                        await self.cancel_current_turn()
                finally:
                    await producer

            self._turn_stream = stream
            try:
                async for event in stream:
                    # A slow reader may still be draining a saved turn when
                    # the host restores even the same ID in a new generation.
                    if isinstance(request, UserRetry) and request.retry_owner is not None:
                        if not self._event_belongs_to_session(event, request.session_id):
                            continue
                        if (
                            not request.accepted
                            and self._retry_session_changed(request)
                            and not (isinstance(event, Error) and event.code == "retry_owner_changed")
                        ):
                            continue
                    elif prompt_session_id is not None:
                        if event.session_id != prompt_session_id:
                            continue
                    elif not self._event_belongs_to_session(event, self.session_id, self._restore_session_id):
                        continue
                    if not allows_headless_event(event) or (isinstance(event, Error) and event.request_id):
                        continue
                    if isinstance(event, InvocationMessage) and event.origin.kind == "turn" and event.is_final:
                        final = event
                    elif isinstance(event, Error) and event.refused_input != "injection":
                        error = event
                    elif isinstance(event, QuestionToUser) and question is None:
                        question = event
                        if not self._allow_user_interaction:
                            await self.cancel_current_turn()
                    with stream_control(stream.reader):
                        yield event
            finally:
                self._turn_stream = None
                self._active_input = None
                stream.finish()
                if not producer.done():
                    # Mark before scheduling cleanup. Startup may already be
                    # queued to resume, or an earlier listener may hold the input.
                    request.cancel_requested = True
                    await finish_close(asyncio.create_task(stop_producer()))
                else:
                    await producer
            outcome = self._resolve_run_outcome(
                final=final,
                error=error,
                question=question,
                cancelled=interrupted
                if interrupted is not None
                else request.cancel_requested or request.admission_cancelled,
                receipt=receipt,
                retry=isinstance(request, UserRetry),
            )
            self._last_turn_outcome = outcome
            yield outcome

    async def run_until_final(
        self,
        message: str | UserMessage,
        *,
        timeout: float | None = None,
        keep_events: bool = False,
        on_event: Callable[[Event], None] | None = None,
    ) -> HeadlessRunResult:
        """Run one user turn and return the final assistant response.

        The turn's streamed events are retained in ``HeadlessRunResult.events``
        only with *keep_events*: a long turn streams many deltas nobody reads.
        *on_event* sees every event as it streams, before the next one is read.
        """

        async def _run() -> HeadlessRunResult:
            events: list[Event] = []

            async def observe(event: Event) -> None:
                if on_event is not None:
                    on_event(event)
                if keep_events:
                    events.append(event)

            outcome = await self.turns.prompt(
                message, on_event=observe if on_event is not None or keep_events else None
            )
            completed = self._require_end_turn(outcome)
            return HeadlessRunResult(
                text=completed.final_text,
                session_id=self.session_id or "",
                events=events,
                unsent_subagent_reports=completed.unsent_subagent_reports,
            )

        if timeout is None:
            return await _run()
        return await asyncio.wait_for(_run(), timeout=timeout)

    # -- workflows -----------------------------------------------------------------------

    def _workflow_origin(self) -> Workspace:
        """The workspace inherited by a new workflow session, copied at admission."""
        return self._engine.workspace or self._launch_workspace() or Workspace.from_cwd()

    @property
    def workflow_session_id(self) -> str:
        return self._workflow_selection.session_id if self._workflow_selection is not None else ""

    @property
    def workflow_catalog(self) -> WorkflowCatalog:
        config_dir, workdir = (
            get_platform().config_dir,
            Path(
                self._workflow_selection.workspace.primary_cwd
                if self._workflow_selection is not None
                else self._workflow_origin().primary_cwd
            ),
        )
        catalog = self._workflow_catalog
        if catalog is None or (catalog.config_dir, catalog.workdir) != (config_dir, workdir):
            catalog = self._workflow_catalog = WorkflowCatalog(config_dir=config_dir, workdir=workdir)
        return catalog

    @property
    def workflow_session_dir(self) -> Path | None:
        return self._state_store.session_dir(self.workflow_session_id) if self.workflow_session_id else None

    async def load_workflow_session(self, session_id: str) -> None:
        """Select workflow history and workspace without constructing a chat agent."""
        meta = await self._state_store.resolve_startup_session(session_id)
        if meta is None:
            raise ValueError(f"No workflow session {session_id!r} exists.")
        if meta.kind != "workflow":
            raise ValueError(f"Session {session_id!r} is a Chat session, not a Workflow session.")
        if not meta.run_count:
            raise ValueError(f"Workflow session {session_id!r} has no runs.")
        state = await self._state_store.load_workflow_session(meta.session_id)
        if state is None:
            raise ValueError(f"No workflow session {session_id!r} exists.")
        self._workflow_selection = state.selection(meta.session_id)

    def list_workflows(self) -> Discovery:
        """Active and shadowed workflows, plus unreadable files."""
        return self.workflow_catalog.discover()

    def workflow_target(
        self, workflow_id: str, *, new_session: bool = False, workspace: Workspace | None = None
    ) -> WorkflowTarget:
        """Capture a draft or the selected session; subsequent browsing cannot retarget it."""
        if not new_session and self._workflow_selection is not None:
            if workspace is not None or workflow_id != self._workflow_selection.workflow_id:
                raise WorkflowRunRejectedError(
                    WorkflowRunRejected(
                        error="spec_changed",
                        message="Use a new workflow draft to select another definition or workspace.",
                    )
                )
            return self._workflow_selection
        return WorkflowDraft(workflow_id, WorkspaceSnapshot.capture(workspace or self._workflow_origin()))

    async def preview_workflow(
        self, target: WorkflowTarget, *, timeout: float | None = None, trust: bool = False
    ) -> PreparedWorkflow:
        """Prepare the exact target; ``trust`` explicitly authorizes execution of unconfirmed source."""
        catalog = WorkflowCatalog(config_dir=get_platform().config_dir, workdir=Path(target.workspace.primary_cwd))
        preview = await catalog.preview(
            target.workflow_id,
            timeout=timeout,
            trust=trust,
            expected_identity=target.identity if isinstance(target, WorkflowSessionSelection) else None,
        )
        if await catalog.needs_bindings(preview):
            self._load_registries_if_needed()
            loaded = await catalog.resolve_preview(
                preview,
                workspace=target.workspace,
                selected=target.model,
                agent_registry=self._agent_registry,
                model_registry=self._model_registry,
                settings_handle=self._engine.settings_handle,
                startup=self._engine.workflows.startup_settings,
            )
            preview = loaded.preview
        return PreparedWorkflow(target, preview)

    async def prepare_workflow_run(
        self,
        target: WorkflowTarget,
        *,
        trust: bool,
        binding_digest: str | None,
        timeout: float,
        on_warning: Callable[[ManifestWarning], None] | None = None,
    ) -> tuple[PreparedWorkflow, float]:
        """Apply explicit local approvals and return the remaining run budget."""
        started = time.monotonic()
        deadline = asyncio.timeout(timeout or None)
        try:
            async with deadline:
                prepared = await self.preview_workflow(target, trust=trust)
        except TimeoutError as exc:
            if not deadline.expired():
                raise
            raise WorkflowRunTimeoutError("Workflow run timed out during preview.") from exc
        if not self.workflow_catalog.confirm_prepared(prepared.preview, trust=trust, binding_digest=binding_digest):
            raise WorkflowBindingReviewRequired(prepared)
        if on_warning is not None:
            for warning in prepared.preview.warnings:
                on_warning(warning)
        if timeout:
            timeout -= time.monotonic() - started
            if timeout <= 0:
                raise WorkflowRunTimeoutError("Workflow run timed out during preview.")
        return prepared, timeout

    def confirm_workflow(self, prepared: PreparedWorkflow) -> None:
        """Confirm a prepared definition independently of the current browsing selection."""
        catalog = WorkflowCatalog(
            config_dir=get_platform().config_dir, workdir=Path(prepared.target.workspace.primary_cwd)
        )
        catalog.confirm(prepared.preview)

    async def iter_workflow_events(
        self,
        target: WorkflowTarget | PreparedWorkflow,
        *,
        input_text: str = "",
        timeout: float = 0.0,
        include_node_activity: bool = False,
        standalone: bool = False,
    ) -> AsyncGenerator[Event]:
        """Run one workflow and yield backend events until its ``WorkflowRunFinished``.

        Raises :class:`WorkflowRunRejectedError` when the engine refuses the
        request. Replies to other requests (a retransmitted request id is
        answered with its original reply) are not this run's and are not
        yielded. Closing the iterator early (``contextlib.aclosing``) cancels
        the run and waits for it; so does a cancellation that lands while the
        request is still being published.

        ``timeout`` is in seconds and covers admission and execution. Expiry before acceptance
        raises :class:`WorkflowRunTimeoutError`; an accepted run finishes as
        cancelled with reason ``deadline_exceeded``. Both paths await cleanup.

        A standalone command neither changes the browsing selection nor waits for manual retries.
        It can still ask questions and must follow the host's approval policy.

        With ``include_node_activity`` the stream also carries this run's agent-node activity
        (:func:`allows_workflow_node_event`), admitted only for invocations one of this run's
        ``WorkflowNodeStateChanged`` events announced: the runner binds an activation's invocation id before
        publishing ``running``, so a same-session invocation from any other run is never yielded.
        """
        if self._run_lock.locked():
            error_message = "Concurrent runs are not supported for a ChrysSessionHost."
            raise RuntimeError(error_message)
        async with (
            self._run_lock,
            self._bus.stream(*_HEADLESS_RUN_EVENT_TYPES, AskUserTimedOut, capacity=_TURN_EVENT_CAPACITY) as stream,
        ):
            self._load_registries_if_needed()
            await self._engine.prepare()
            request_id = new_analytics_id()
            request = (
                target.run_request(input_text=input_text, request_id=request_id, timeout=timeout)
                if isinstance(target, PreparedWorkflow)
                else WorkflowRunRequest(target=target, input_text=input_text, request_id=request_id, timeout=timeout)
            )
            request.standalone = standalone
            run_id: str | None = None
            execution_session_id: str | None = None
            owned_invocations: set[str] = set()
            questions: set[str] = set()
            admission_warnings: list[Warning] = []
            rejected = False
            finished = False
            timed_out = False

            async def enforce_deadline() -> None:
                nonlocal timed_out
                await asyncio.sleep(timeout)
                workflows = self._engine.workflows
                if workflows.active_request_id == request_id:
                    timed_out = workflows.cancel_active(reason=REASON_DEADLINE_EXCEEDED)

            async def publish_request() -> None:
                try:
                    await self._bus.publish(request)
                except Exception, asyncio.CancelledError:
                    # Publication can stop before the coordinator sends an admission reply.
                    stream.finish(discard=True)
                    raise

            # Own a timer independently of iterator consumption: never put a timeout context across yield.
            deadline_task = (
                asyncio.create_task(enforce_deadline(), name=f"chrys.workflow.deadline.{request_id}")
                if timeout > 0
                else None
            )
            # A request listener may wait for the run to finish. Drain its bounded stream concurrently.
            publisher = asyncio.create_task(publish_request(), eager_start=True)
            try:
                async for event in stream:
                    node_activity = include_node_activity and allows_workflow_node_event(event)
                    # Withdrawals carry no run ID. Only forward those for questions we delivered.
                    if isinstance(event, AskUserTimedOut):
                        if event.request_id not in questions:
                            continue
                        questions.remove(event.request_id)
                    elif not node_activity and not allows_headless_event(event):
                        continue
                    if isinstance(event, WorkflowRunAccepted | WorkflowRunRejected):
                        if event.request_id != request_id:
                            continue
                        # Own the reply before yielding to a slow renderer. Shutdown can now
                        # discard buffered output without losing an acceptance or rejection.
                        self._turn_stream = stream
                        with stream_control(stream.reader):
                            for warning in admission_warnings:
                                yield warning
                        admission_warnings.clear()
                        if isinstance(event, WorkflowRunRejected):
                            rejected = True
                            if timed_out:
                                raise WorkflowRunTimeoutError("Workflow run timed out during admission.")
                            raise WorkflowRunRejectedError(event)
                        run_id = event.run_id
                        execution_session_id = event.session_id
                        if not standalone:
                            self._workflow_selection = event.selection
                    elif isinstance(event, Warning) and event.request_id:
                        if event.request_id != request_id:
                            continue
                        if run_id is None:
                            admission_warnings.append(event)
                            continue
                    elif run_id is None or event.session_id != execution_session_id:
                        continue
                    if (
                        isinstance(
                            event,
                            WORKFLOW_RUN_EVENTS,
                        )
                        and event.run_id != run_id
                    ):
                        continue
                    if isinstance(
                        event, WorkflowNodeAskUser | QuestionToUser | ApprovalRequest
                    ) and not self._engine.workflows.accepts_input(run_id):
                        continue
                    if isinstance(event, WorkflowNodeAskUser | QuestionToUser):
                        questions.add(event.request_id)
                    elif isinstance(event, WorkflowNodeAnswered):
                        questions.discard(event.request_id)
                    if isinstance(event, WorkflowNodeStateChanged) and event.invocation_id:
                        owned_invocations.add(event.invocation_id)
                    if (
                        node_activity
                        and isinstance(event, InvocationEvent)
                        and event.origin.root.invocation_id not in owned_invocations
                    ):
                        continue
                    with stream_control(stream.reader):
                        yield event
                    if isinstance(event, WorkflowRunFinished):
                        finished = True
                        return
            finally:
                self._turn_stream = None
                # Let a backpressured producer finish before we wait for it.
                stream.finish(discard=True)
                abandoned = not finished and not rejected
                cancelled_publisher = abandoned and publisher.cancel()
                if deadline_task is not None:
                    deadline_task.cancel()
                    with contextlib.suppress(asyncio.CancelledError):
                        await deadline_task
                # Only this request's run is ours to give up; a refused request leaves the active run alone.
                workflows = self._engine.workflows
                if workflows.active_request_id == request_id:
                    if abandoned:
                        await asyncio.shield(workflows.abandon_active())
                    await asyncio.shield(workflows.wait_idle())
                if cancelled_publisher:
                    with contextlib.suppress(asyncio.CancelledError):
                        await publisher
                else:
                    await publisher

    async def run_workflow_until_final(
        self,
        target: WorkflowTarget | PreparedWorkflow,
        *,
        input_text: str = "",
        timeout: float = 0.0,
        on_event: Callable[[Event], Awaitable[None] | None] | None = None,
        include_node_activity: bool = False,
        standalone: bool = False,
    ) -> WorkflowRunResult:
        """Return this run's terminal result, optionally rendering its correlated events."""
        run_id = ""
        events = self.iter_workflow_events(
            target,
            input_text=input_text,
            timeout=timeout,
            include_node_activity=include_node_activity,
            standalone=standalone,
        )
        async with aclosing(events):
            async for event in events:
                if isinstance(event, WorkflowRunAccepted):
                    run_id = event.run_id
                if on_event is not None:
                    delivery = on_event(event)
                    if delivery is not None:
                        await delivery
        result = self._engine.workflows.result(run_id)
        if result is None:
            error_message = "Workflow run ended without a recorded result."
            raise RuntimeError(error_message)
        return result

    async def workflow_diagnostics(self, result: WorkflowRunResult) -> dict[str, object] | None:
        """Read bounded diagnostics for this session's recorded run off the event loop."""
        if self._engine.workflows.result(result.run_id) is not result:
            raise ValueError("The workflow result does not belong to this host.")
        directory = self._state_store.session_dir(result.session_id) if result.session_id else self.workflow_session_dir
        if directory is None:
            return None
        files = WorkflowRunFiles.for_run(directory, result.run_id)
        return await asyncio.to_thread(files.diagnostics)

    @property
    def active_workflow_session_id(self) -> str | None:
        return self._engine.workflows.active_session_id

    async def cancel_workflow(self, run_id: str | None = None) -> bool:
        """Stop only the named run, including during admission. A late stop is a no-op."""
        workflows = self._engine.workflows
        if run_id is not None and run_id != workflows.active_run_id:
            return False
        return workflows.cancel_active()

    async def shutdown(self) -> None:
        """Shutdown the owned engine and release session resources."""
        # A closing view may have stopped reading before the final save.
        # Unblock its producer before the engine waits for that save.
        if self._active_input is not None:
            self._active_input.cancel_requested = True
        if self._startup_drain is not None:
            self._startup_drain.cancel()
        try:
            if self._startup is asyncio.current_task():
                # An inline load listener cannot join its own build. Unwind it
                # after release, then let the producer close its stream.
                raise asyncio.CancelledError
            if self._turn_stream is not None:
                if self._active_input is not None:
                    self._turn_stream.finish(discard=True)
                else:
                    # A workflow still owes its reader the paired start and finish events.
                    self._turn_stream.release_backpressure()
            await self._cancel_startup()
        finally:
            await self._local.close()
            self._started = False

    def _load_registries_if_needed(self) -> None:
        if not self._agent_registry.list_names():
            if self._workspace_id is not None:
                self._agent_registry.load_all_readonly()
            else:
                # Pass the directory the registry was built with: `load_all()` falls
                # back to the default directory, which would hide every file of a
                # registry that was given another one. The argument is read before
                # the call overwrites it, so this keeps the directory it started with.
                self._agent_registry.load_all(self._agent_registry.user_directory)
        if not self._model_registry.list_ids():
            self._model_registry.load_all(self._model_registry.user_directory)

    def _resolve_profile(self, name: str) -> AgentProfile:
        profile = self._agent_registry.resolve_selector(name)
        if profile is not None:
            return profile
        raise agent_profile_not_found(name, self._agent_registry)

    async def _resolve_restore_session_id(self, session_id: str) -> str:
        raw = (session_id or "").strip()
        if not raw:
            return ""
        try:
            meta = await self._state_store.resolve_startup_session(raw)
        except StartupSessionInUseError as exc:
            raise HeadlessRunError(Error(code="session_in_use", message=str(exc), session_id=raw)) from exc
        if meta is not None:
            return meta.session_id
        raise SessionNotFoundError(f"Session not found: {raw}", display_message=_SESSION_NOT_FOUND.bind(session_id=raw))

    @staticmethod
    def _event_belongs_to_session(
        event: Event,
        session_id: str | None,
        restore_session_id: str | None = None,
    ) -> bool:
        if not event.session_id:
            # Headless streams ignore global/sessionless events so unrelated errors cannot terminate this run.
            return False
        return event.session_id == session_id or (
            restore_session_id is not None and event.session_id == restore_session_id
        )

    @staticmethod
    def _require_end_turn(outcome: TurnOutcome) -> EndTurn:
        if isinstance(outcome, Errored | Refused):
            raise HeadlessRunError(outcome.error)
        if isinstance(outcome, Cancelled):
            error_message = outcome.reason or "Agent run was cancelled."
            raise RuntimeError(error_message)
        return outcome

    def _resolve_run_outcome(
        self,
        *,
        final: InvocationMessage | None,
        error: Error | None,
        question: QuestionToUser | None,
        cancelled: bool = False,
        receipt: InputReceipt | None = None,
        retry: bool = False,
    ) -> TurnOutcome:
        if question is not None and not self._allow_user_interaction:
            # Headless runs have no one to answer, so a question terminates the turn.
            # Interactive hosts (e.g. ACP) answer ask_user inline, so the run continues
            # to a real final/error outcome and the question must not fail the turn.
            return Errored(error=self._question_to_error(question))
        if cancelled:
            return Cancelled(reason="Agent run was cancelled.")
        # A refusal after deleting the live session has no session id, so
        # the stream deliberately ignores it. The input receipt still owns it.
        if (
            receipt is not None
            and isinstance(receipt.refusal, Error)
            and receipt.refusal.refused_input in ("prompt", "retry_note")
        ):
            return Refused(error=receipt.refusal)
        if error is not None and error.refused_input in ("prompt", "retry_note"):
            return Refused(error=error)
        if error is not None:
            return Errored(error=error)
        if final is not None:
            return EndTurn(final_text=final.text, unsent_subagent_reports=final.unsent_subagent_reports)
        # Attachment checks can refuse admission with a warning. Only the
        # receipt identifies it as this input's refusal, not a run diagnostic.
        if receipt is not None and isinstance(receipt.refusal, Warning):
            warning = receipt.refusal
            return Refused(
                error=Error(
                    code=warning.code,
                    message=warning.message,
                    display_message=warning.display_message,
                    display_hint=warning.display_hint,
                    session_id=self.session_id,
                    refused_input="retry_note" if retry else "prompt",
                )
            )
        return Errored(
            error=Error(
                code="no_final_response",
                message="Agent run ended without a final response.",
                display_message=_NO_FINAL_RESPONSE.bind(),
                session_id=self.session_id,
            )
        )

    @staticmethod
    def _question_to_error(event: QuestionToUser) -> Error:
        details = [question.question.strip() for question in event.questions if question.question.strip()]
        detail = (
            " ".join(f"{index}. {question}" for index, question in enumerate(details, start=1))
            if details
            else "The agent requested user input."
        )
        return Error(
            code="headless_interaction_required",
            message=f"Agent requested user input in headless mode: {detail}",
            display_message=_HEADLESS_INTERACTION_REQUIRED.bind(detail=DisplayBlock(detail)),
            session_id=event.session_id,
        )
