# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Explicit state containers for the main TUI screen."""

from __future__ import annotations

import asyncio
import logging
from collections import deque
from collections.abc import Awaitable, Callable, Collection
from dataclasses import dataclass, field, replace
from datetime import datetime
from functools import cached_property
from typing import TYPE_CHECKING, Any, Literal

from chrys.foundation.config.settings import DEFAULT_WORKSPACE_MRU_MAX_ENTRIES
from chrys.foundation.events.types import (
    AgentRuntimeDetails,
    Error,
    InvocationAnswerWithdrawn,
    InvocationContentDelta,
    InvocationContentFinished,
)
from chrys.foundation.models.execution import ExecutionSnapshot
from chrys.foundation.platform import safe_getcwd
from chrys.sdk import (
    RollbackPicker,
    SessionDiff,
    SessionEvents,
    SessionHistory,
    SessionTransitions,
    TurnInputs,
    pick_chat_model,
)
from chrys.service.approval.policy import ApprovalMode

logger = logging.getLogger(__name__)

if TYPE_CHECKING:
    from chrys.app.tui.screens.main.ports import InputRestore
    from chrys.app.tui.widgets.chrome.input_bar import RetainedDraft
    from chrys.app.tui.widgets.chrome.prompt_draft import ChatDraft
    from chrys.foundation.config.settings_store import SettingsHandle
    from chrys.foundation.events.bus import EventBus
    from chrys.foundation.events.types import (
        BackgroundTasksChanged,
        HookExecutionsChanged,
        InvocationContentAbandoned,
        InvocationMessage,
        SessionReady,
        SessionRestored,
        TurnStarted,
        UnansweredInputDropped,
        WorkspaceUpdated,
    )
    from chrys.foundation.models.workspace import Workspace
    from chrys.orchestration.engine.engine import AgentEngine
    from chrys.sdk import InputReceipt, SettingsReceipt
    from chrys.service.profiles.agents.registry import AgentProfileRegistry
    from chrys.service.profiles.agents.schema import AgentProfile
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from chrys.service.state.store import StateStore
    from chrys.service.workspaces.registry import WorkspaceRegistry

    DeferredTurnEvent = (
        InvocationMessage
        | InvocationContentDelta
        | InvocationContentFinished
        | InvocationContentAbandoned
        | InvocationAnswerWithdrawn
        | Error
        | UnansweredInputDropped
        | TurnStarted
    )


type WorkspaceActionOwner = tuple[tuple[int, str], int, str, str, str | None, bool, bool, bool, bool, bool]


@dataclass
class MainScreenServices:
    """Service handles used by the main-screen controllers."""

    bus: EventBus
    settings_handle: SettingsHandle | None = None
    state_store: StateStore | None = None
    agent_registry: AgentProfileRegistry | None = None
    model_registry: ModelProfileRegistry | None = None
    active_model_profile_id: str = ""
    apply_saved_model_on_restore: bool = True
    engine_provider: Callable[[], AgentEngine] | None = None
    workspace_mru_max_entries: int = DEFAULT_WORKSPACE_MRU_MAX_ENTRIES

    @cached_property
    def session_events(self) -> SessionEvents:
        return SessionEvents(self.bus)

    async def pick_model(self, profile_id: str) -> SettingsReceipt | InputReceipt | None:
        if self.engine_provider is None:
            return None
        return await pick_chat_model(self.engine_provider(), profile_id)

    def rollback_picker(self) -> RollbackPicker | None:
        engine = self.engine_provider() if self.engine_provider is not None else None
        return RollbackPicker(engine) if engine is not None else None

    @property
    def diffs(self) -> SessionDiff:
        return SessionDiff(self.state_store, self.engine_provider() if self.engine_provider else None)

    @property
    def history(self) -> SessionHistory:
        return SessionHistory(self.state_store)

    @cached_property
    def transitions(self) -> SessionTransitions:
        return SessionTransitions(self.bus)

    @cached_property
    def turn_inputs(self) -> TurnInputs:
        return TurnInputs(self.bus)

    @property
    def workspaces(self) -> WorkspaceRegistry:
        """Use the same registry that stores this chat's membership."""
        if self.state_store is None:
            raise RuntimeError("Workspace services require a state store")
        registry = self.state_store.workspace_registry
        if registry is None:
            raise RuntimeError("State store does not provide a workspace registry")
        return registry

    def apply_workspace(
        self, view: WorkspaceViewState, event: SessionReady | SessionRestored | WorkspaceUpdated
    ) -> bool:
        """Project a committed event into the view and report a change to the session's own roots."""
        roots = [event.primary_cwd]
        if event.workspace is None:
            roots.extend(event.working_dirs)
        changed = roots != view.session_roots
        view.session_roots = roots
        view.roots = (
            [event.primary_cwd, *(directory.path for directory in event.workspace.working_dirs)]
            if event.workspace is not None
            else roots
        )
        view.membership = event.workspace
        view.workspace_known = True
        return changed

    def execution(self) -> ExecutionSnapshot:
        """Read the lease owner, including workflow admission and finalization."""
        return self.engine_provider().execution() if self.engine_provider is not None else ExecutionSnapshot("idle")

    def execution_busy(self) -> bool:
        return self.engine_provider().execution_busy() if self.engine_provider is not None else False

    def session_generation(self) -> int:
        """The engine's session generation; 0 without an engine."""
        return self.engine_provider().session_generation if self.engine_provider is not None else 0

    def session_action_owner(self, state: MainScreenState) -> tuple[int, str]:
        """The active session when a UI action starts."""
        return self.session_generation(), state.runtime.main_usage_source_id

    def workspace_action_owner(
        self, state: MainScreenState, *, workflow_mode: bool, ignore_loading: bool = False
    ) -> WorkspaceActionOwner:
        """The session and view state an awaited workspace choice belongs to."""
        return (
            self.session_action_owner(state),
            state.run.generation,
            state.workspace.current_cwd,
            state.workspace_marker.current_cwd,
            state.workspace.workspace_id,
            workflow_mode,
            state.shell.active,
            state.run.agent_running,
            state.run.agent_loading and not ignore_loading,
            self.execution_busy(),
        )

    def turn_lifecycle_task(self) -> asyncio.Task[None] | None:
        """The live turn's lifecycle task (run, save, after-turn hooks), if any."""
        return self.engine_provider().turn_lifecycle_task if self.engine_provider is not None else None

    def was_turn_lifecycle_saved(self, task: asyncio.Task[None]) -> bool:
        """Whether *task*'s turn completed its final session save successfully; False without an engine."""
        return self.engine_provider().was_turn_lifecycle_saved(task) if self.engine_provider is not None else False


def running_model(state: MainScreenState, services: MainScreenServices) -> str:
    """The model profile the current build runs, as a selector ("" when unknown): the one place the main screen reads it.

    The runtime's own word once it has named one, else the launch setting. It
    differs from the session's own choice when the agent brings its own model.
    For what runs now (the status bar, the ``$`` list); never for what another
    agent, or another model choice, would run: that is ``model_for_agent``.
    """
    confirmed = state.runtime.details.model.profile_id if state.runtime.details_confirmed else ""
    return confirmed or services.active_model_profile_id


@dataclass
class RunState:
    """Live run and loading flags."""

    agent_running: bool = False
    agent_loading: bool = False
    has_messages: bool = False
    generation: int = 0
    started_at: datetime | None = None
    final_reply_generation: int | None = None
    """The run whose final reply arrived, even while its transcript still renders."""
    # Only the screen writes this: set when a run starts, consumed when it
    # stops. Backend handlers clear ``agent_running`` before the screen sees
    # the stop, so that flag cannot tell the screen a run just ended.
    turn_end_check_pending: bool = False
    pending_retry_note: tuple[str, ChatDraft | DirectSubmit] | None = field(default=None, repr=False)
    """One reserved retry note, retained until the backend echoes its client id."""

    @property
    def final_reply_received(self) -> bool:
        return self.final_reply_generation == self.generation


@dataclass(frozen=True, slots=True)
class PendingAgentEdit:
    """The next step for a saved edit. A known switch target does not imply a successful scan."""

    target: AgentProfile | None = None
    action: Literal["scan", "reload", "switch"] = "scan"


@dataclass
class RuntimeState:
    """Active runtime metadata shown by the main screen."""

    profile: str = ""
    profile_name: str = ""
    """The running agent's last confirmed name. ``profile`` is its display label."""
    main_usage_source_id: str = ""
    details: AgentRuntimeDetails = field(default_factory=AgentRuntimeDetails)
    details_confirmed: bool = False
    approval_mode: ApprovalMode = ApprovalMode.MANUAL
    background_tasks: BackgroundTasksChanged | None = None
    """The last list of the main agent's background commands; shown while its session is the current one."""
    hook_snapshots: dict[str, HookExecutionsChanged] = field(default_factory=dict)
    """The last snapshot of hook runs the user waits on, per session; the current session's shows.

    Keyed by session so neither a closing session's late snapshot nor a new
    session's early one (before it becomes current) displaces the other.
    """
    hook_render_pending: bool = False
    """A render of the last snapshot is queued: later snapshots in the same pump only replace what it reads."""
    pending_agent_edit: PendingAgentEdit | None = None

    @property
    def pending_agent_switch(self) -> AgentProfile | None:
        edit = self.pending_agent_edit
        return edit.target if edit and edit.action != "reload" else None

    @property
    def active_registry_name(self) -> str:
        """A pending replacement means the running name may now belong to a different agent."""
        return self.profile_name if self.pending_agent_switch is None else ""

    def confirm_agent_edit(self, edit: PendingAgentEdit | None) -> bool:
        """Consume only the edit that preceded a successful request, never a later save."""
        if self.pending_agent_edit is not edit:
            return False
        self.pending_agent_edit = None
        return True

    def keep_hook_snapshot_of(self, session_id: str) -> None:
        """Forget every session's hook snapshot but *session_id*'s."""
        stale = [key for key in self.hook_snapshots if key != session_id]
        for key in stale:
            del self.hook_snapshots[key]


class TransitionClaim:
    """Exclusive ownership token for one in-flight TUI foreground transition."""

    __slots__ = ("_session", "token")

    def __init__(self, session: SessionViewState, token: object) -> None:
        self._session = session
        self.token = token

    def __enter__(self) -> None:
        return None

    def __exit__(self, *_exc: object) -> None:
        self.release()

    def release(self) -> None:
        self._session.release_transition(self)


@dataclass
class SessionViewState:
    """Session lifecycle flags owned by the UI."""

    restoring_session: bool = False
    # A restore preflight owns its UI until it releases it or a backend load takes over.
    load_owner: object | None = None
    creating_new_session: bool = False
    # Serializes foreground TUI transitions from check-and-claim until settlement finishes.
    _foreground_claim: TransitionClaim | None = field(default=None, init=False, repr=False, compare=False)
    on_transition_change: Callable[[], None] | None = field(default=None, init=False, repr=False, compare=False)
    clipboard_dir_dirty: bool = field(default=False, init=False, repr=False, compare=False)

    @property
    def foreground_transition(self) -> object | None:
        claim = self._foreground_claim
        return claim.token if claim is not None else None

    def _notify_transition_change(self) -> None:
        callback = self.on_transition_change
        if callback is None:
            return
        try:
            callback()
        except Exception:
            logger.exception("on_transition_change callback failed")

    def try_claim_transition(self, token: object | None = None) -> TransitionClaim | None:
        """Atomically claim the foreground transition slot, refusing overwrite or re-entry."""
        if self._foreground_claim is not None:
            return None
        claimed = token if token is not None else object()
        claim = TransitionClaim(self, claimed)
        self._foreground_claim = claim
        self._notify_transition_change()
        return claim

    def release_transition(self, claim: TransitionClaim) -> None:
        """Release the foreground transition slot only if *claim* still owns it."""
        if self._foreground_claim is claim:
            self._foreground_claim = None
            self._notify_transition_change()


@dataclass
class UsageViewState:
    """Latest usage values rendered by the UI."""

    last_usage_tokens: int = 0
    last_total_session_tokens: int = 0


@dataclass
class WorkspaceViewState:
    """Workspace cwd shown by the main screen."""

    current_cwd: str = field(default_factory=safe_getcwd)
    current_git_branch: str = ""
    membership: Workspace | None = None
    workspace_known: bool = False
    roots: list[str] = field(default_factory=lambda: [safe_getcwd()])
    session_roots: list[str] = field(default_factory=lambda: [safe_getcwd()])
    """Session directories alone; workspace scope changes must not touch the workspace MRU."""

    @property
    def workspace_id(self) -> str | None:
        return self.membership.id if self.membership is not None else None


@dataclass
class OverlayState:
    """Overlay and modal confirmation flags."""

    interrupt_confirm_active: bool = False


@dataclass
class ShellModeState:
    """Shell-mode layout state."""

    active: bool = False
    fullscreen_terminal: bool = False


@dataclass
class ProfileSwitchMarkerState:
    """State for consecutive profile-switch system messages."""

    from_profile: str | None = None
    to_profile: str | None = None
    seq: int = 0


@dataclass
class WorkspaceMarkerState:
    """State for consecutive workspace-change system messages."""

    original_cwd: str | None = None
    current_cwd: str = field(default_factory=safe_getcwd)


# What a submit asks for: a new turn, a message for the running turn, or a
# retry. A refusal shows by it, and never ends a run: a new turn or retry
# starts running only after its publish returns, and the turn a mid-run
# message was meant for goes on without it.
type SubmitKind = Literal["turn", "injection", "retry"]


@dataclass(frozen=True, slots=True)
class DirectSubmit:
    """A prepared shortcut. Injections keep the expansion locked and have no restore edit."""

    effective: ChatDraft
    valid: Callable[[], bool]
    target_changed: Callable[[bool], None]
    revision: Callable[[], int]
    restore: Callable[[ChatDraft], InputRestore | None] | None


@dataclass
class SubmitCoordinator:
    """State for a user submit while backend validation is in progress."""

    active: bool = False
    text: str = ""
    kind: SubmitKind = "turn"
    # The task publishing the submit, named just before it publishes.
    # ``EventBus.publish`` awaits its handlers in order, so the backend's
    # refusal reaches the frontend on this task before the publish returns;
    # what a running turn publishes meanwhile comes from that turn's own task,
    # and is the turn's.
    publisher: asyncio.Task[Any] | None = field(default=None, repr=False)
    # The composer's whole draft the submit took (fields, prompt-shortcut owner);
    # None for a submit of plain text. Either goes back at most once
    # (:meth:`take_draft_for`) when the submit does not go out.
    draft: ChatDraft | None = field(default=None, repr=False)
    retained: RetainedDraft | None = None
    direct: DirectSubmit | None = None
    target_changed: bool = False
    returned: bool = False
    # The id the message can be withdrawn by while the engine admits it
    # (``UserInjectCancel``); a queued injection or a message carrying a prompt shortcut.
    message_id: str | None = None
    # Esc asked to withdraw it: a message not yet published is not published.
    withdrawn: bool = False
    # Where the draft was taken (the engine's session generation and working folder).
    session_generation: int = 0
    cwd: str = ""

    def begin(
        self,
        text: str,
        *,
        kind: SubmitKind = "turn",
        draft: ChatDraft | None = None,
        session_generation: int = 0,
        cwd: str = "",
    ) -> None:
        """Claim the composer for this submit."""
        self.active = True
        self.text = text
        self.kind = kind
        self.publisher = None
        self.draft = draft
        self.returned = False
        self.message_id = None
        self.withdrawn = False
        self.session_generation = session_generation
        self.cwd = cwd

    def discard_shortcut_owner(self) -> None:
        """Detach a vanished native shortcut while keeping managed authorization on its draft."""
        if self.draft is not None and self.draft.owner is not None and not self.draft.is_managed_shortcut:
            self.draft = replace(self.draft, owner=None)

    def take_draft_for(self, place: Callable[[], tuple[int, str]]) -> ChatDraft | str | None:
        """What to hand back to the composer now — the draft, or the text of a plain submit — once.

        A second taker gets None. A native shortcut loses its owner when
        returned to another session or folder. Managed drafts keep their pin
        so the next submit can validate it against the current scope.
        """
        if self.returned:
            return None
        self.returned = True
        draft, self.draft = self.draft, None
        if draft is None:
            return self.text
        if draft.owner is None or draft.is_managed_shortcut:
            return draft
        if place() != (self.session_generation, self.cwd):
            return replace(draft, owner=None)
        return draft

    def publish_from_current_task(self) -> None:
        """Name the current task as the one about to publish the submit."""
        self.publisher = asyncio.current_task()

    def in_publish(self) -> bool:
        """Return whether the code running now is inside this submit's publish."""
        return self.active and self.publisher is not None and asyncio.current_task() is self.publisher

    def clear(self) -> None:
        """Reset submit state after the publish phase is complete."""
        self.active = False
        self.text = ""
        self.kind = "turn"
        self.publisher = None
        self.draft = None
        self.retained = None
        self.direct = None
        self.target_changed = False
        self.returned = False
        self.message_id = None
        self.withdrawn = False
        self.session_generation = 0
        self.cwd = ""


@dataclass
class PendingInjectionState:
    """Tracks the mid-run injection queued behind the locked input bar.

    At most one injection owns the composer at a time. Its ownership ends
    when the backend reports a ``UserInjectResult``, the user cancels, or
    the turn ends and hands the draft back. Late outcomes may still render
    a bubble, but cannot touch a draft handed back to the user. Steering
    records intent; ``InvocationSteered`` is the execution fact.
    """

    injection_id: str | None = None
    text: str = ""
    phase: Literal["queued", "steering"] = "queued"

    @property
    def active(self) -> bool:
        """Return whether a queued injection still owns the composer."""
        return self.injection_id is not None

    def begin(self, injection_id: str, text: str) -> None:
        """Track a newly queued injection."""
        self.injection_id = injection_id
        self.text = text
        self.phase = "queued"

    def matches(self, injection_id: str | None) -> bool:
        """Return whether *injection_id* identifies the tracked injection."""
        return self.injection_id is not None and self.injection_id == injection_id

    def clear(self) -> None:
        """Release the composer after an outcome, cancellation or turn end."""
        self.injection_id = None
        self.text = ""
        self.phase = "queued"


@dataclass
class TurnRenderGate:
    """Defers fast backend events while the accepted user bubble mounts, then replays them in order."""

    active: bool = False
    _deferred: deque[DeferredTurnEvent] = field(default_factory=deque)
    _replaying: DeferredTurnEvent | None = None

    def begin(self) -> None:
        """Start deferring backend events for the current user render."""
        self.active = True
        self._deferred.clear()

    def defers(self, event: DeferredTurnEvent) -> bool:
        """Whether *event* waits its turn: the gate is up and it is not the event being replayed."""
        return self.active and event is not self._replaying

    def defer(self, event: DeferredTurnEvent) -> None:
        """Record an event to flush after user rendering completes."""
        self._deferred.append(event)

    def holds_text_of(self, segment_ids: Collection[str]) -> bool:
        """Whether text of these segments waits in the gate or is being replayed."""
        if not self.active:
            return False
        held = (*self._deferred, self._replaying)
        return any(
            isinstance(event, InvocationContentDelta | InvocationContentFinished) and event.segment_id in segment_ids
            for event in held
        )

    def finish(self, *, rendered: bool) -> tuple[Error | InvocationAnswerWithdrawn, ...]:
        """End the user render: a failed one stops deferring and returns what it deferred that is still news.

        A failed render opened no turn, so the content events it deferred belong
        to none and are dropped; an error is still news (something else failed
        while the message was being admitted), and its caller shows it — not as
        a failed turn. So is a withdrawal: history dropped that answer (a run
        still finishing settled a steer), and its caller takes it from view. A
        rendered one keeps deferring until :meth:`drain` has replayed the backlog.
        """
        if rendered:
            return ()
        self.active = False
        kept = tuple(event for event in self._deferred if isinstance(event, Error | InvocationAnswerWithdrawn))
        self._deferred.clear()
        return kept

    async def drain(self, replay: Callable[[DeferredTurnEvent], Awaitable[None]]) -> None:
        """Replay the deferred events in arrival order, then stop deferring.

        A replay can await a mount: events arriving meanwhile queue behind the
        backlog, so streamed text, which only appends, keeps its order.
        """
        try:
            while self._deferred:
                self._replaying = self._deferred.popleft()
                await replay(self._replaying)
        finally:
            self._replaying = None
            self.active = False


@dataclass
class MainScreenState:
    """Composite state for the main-screen shell and controllers."""

    run: RunState = field(default_factory=RunState)
    runtime: RuntimeState = field(default_factory=RuntimeState)
    session: SessionViewState = field(default_factory=SessionViewState)
    usage: UsageViewState = field(default_factory=UsageViewState)
    workspace: WorkspaceViewState = field(default_factory=WorkspaceViewState)
    overlays: OverlayState = field(default_factory=OverlayState)
    shell: ShellModeState = field(default_factory=ShellModeState)
    profile_marker: ProfileSwitchMarkerState = field(default_factory=ProfileSwitchMarkerState)
    workspace_marker: WorkspaceMarkerState = field(default_factory=WorkspaceMarkerState)
    submit: SubmitCoordinator = field(default_factory=SubmitCoordinator)
    render_gate: TurnRenderGate = field(default_factory=TurnRenderGate)
    pending_injection: PendingInjectionState = field(default_factory=PendingInjectionState)

    @property
    def input_claimed(self) -> bool:
        return self.submit.active or self.pending_injection.active

    @property
    def transition_busy(self) -> bool:
        """Whether a foreground session/workspace transition or agent load owns the UI."""
        return self.run.agent_loading or self.session.foreground_transition is not None
