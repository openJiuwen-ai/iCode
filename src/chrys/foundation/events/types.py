# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Event type definitions for frontend ↔ backend communication."""

from __future__ import annotations

from dataclasses import FrozenInstanceError, dataclass, field
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any, ClassVar, Literal
from uuid import uuid4

from chrys.foundation.i18n import MessageRef
from chrys.foundation.models.approval_reuse import ApprovalReuseOffer, ReuseChoice
from chrys.foundation.models.ask_user import AskUserAnswer, AskUserQuestion
from chrys.foundation.models.background_tasks import BackgroundTaskView
from chrys.foundation.models.execution import ExecutionSnapshot
from chrys.foundation.models.failures import FailureFacts
from chrys.foundation.models.hook_confirmations import (
    HookArgumentChange,
    HookConfirmationAnswer,
    HookConfirmationClaim,
    HookConfirmationOutcome,
    HookConfirmationSubjectKind,
    RefusedInput,
)
from chrys.foundation.models.hook_executions import HookExecutionView
from chrys.foundation.models.invocations import ContentChannel, ContentStatus, InvocationOrigin, UnsentSubagentReports
from chrys.foundation.models.plugins import ManagedComponentPin
from chrys.foundation.models.session_surface import SessionSurface
from chrys.foundation.models.side_questions import SideQuestionEntry
from chrys.foundation.models.todos import TodoItem
from chrys.foundation.models.workflow_session import (
    WorkflowModelSelection,
    WorkflowPins,
    WorkflowSessionSelection,
    WorkflowTarget,
)
from chrys.foundation.models.workspace import Workspace, WorkspaceConfirmation
from chrys.foundation.models.workspace_operations import WorkspaceOperation, default_workspace_operation

if TYPE_CHECKING:
    # Typing-only import: avoids a runtime dependency from foundation events
    # into service mutations while still letting
    # :class:`RollbackResult.restore_results` advertise
    # the real dataclass it carries.  ``from __future__ import annotations``
    # (top of file) keeps all annotations as strings, so this import never
    # executes at runtime.
    import asyncio
    from collections.abc import Awaitable, Callable

    from chrys.foundation.models.workspace_operations import WorkspaceDefinitionEdit
    from chrys.service.mutations.types import RestoreResult
    from chrys.service.state.store import SessionReplay
    from chrys.service.tools.approval_targets import OverwriteSource
    from chrys.service.workspaces.registry import RegistrySnapshot

AGENT_LOAD_PHASE_MODEL = "model"
AGENT_LOAD_PHASE_RUNTIME = "runtime"
AGENT_LOAD_PHASE_SESSION = "session"
AGENT_LOAD_PHASE_TOOLS = "tools"
AGENT_LOAD_PHASE_SUB_AGENTS = "sub_agents"
AGENT_LOAD_PHASE_MCP = "mcp"
AGENT_LOAD_PHASE_SKILLS = "skills"
AGENT_LOAD_PHASE_AGENT = "agent"

AGENT_LOAD_STATUS_RUNNING = "running"
AGENT_LOAD_STATUS_DONE = "done"
AGENT_LOAD_STATUS_FAILED = "failed"
AGENT_LOAD_STATUS_SKIPPED = "skipped"

# ---------------------------------------------------------------------------
# Base
# ---------------------------------------------------------------------------


@dataclass
class Event:
    """Base class for all events."""

    event_id: str = field(default_factory=lambda: uuid4().hex[:12])
    timestamp: datetime = field(default_factory=lambda: datetime.now(tz=UTC))
    # Subclasses keep this writable envelope type; session-specific handlers
    # validate a required ID before changing state.
    session_id: str | None = None


@dataclass(kw_only=True)
class ExecutionChanged(Event):
    """The execution owner changed, including admission and final lease release."""

    snapshot: ExecutionSnapshot


@dataclass(kw_only=True)
class InvocationEvent(Event):
    """An execution or presentation fact with an explicit logical owner.

    The immutable origin is the routing authority. The event envelope retains
    the bus timestamp and session fields used by existing frontend consumers.
    """

    origin: InvocationOrigin
    _sealed: ClassVar[bool] = False

    def __post_init__(self) -> None:
        if not isinstance(self.origin, InvocationOrigin):
            raise ValueError("Cannot route an invocation event without a live origin")
        if self.session_id and self.session_id != self.origin.session_id:
            raise ValueError("Event session does not match its invocation origin")
        object.__setattr__(self, "_sealed", True)

    def __setattr__(self, name: str, value: object) -> None:
        # User action envelopes are mutable; execution facts seal only after
        # their dataclass initializer has populated every inherited field.
        if self._sealed:
            raise FrozenInstanceError(f"cannot assign to field {name!r}")
        object.__setattr__(self, name, value)

    def __delattr__(self, name: str) -> None:
        raise FrozenInstanceError(f"cannot delete field {name!r}")


# ---------------------------------------------------------------------------
# Frontend → Backend (user actions)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class PromptShortcutRef:
    """The prompt shortcut a message's draft was expanded from, as the frontend's list loaded it."""

    name: str
    """The name typed after ``/``."""
    path: str
    """``PromptShortcut.path``: the file it was read from."""
    plugin_pin: ManagedComponentPin | None = None
    """Pinned plugin authorization for managed plugin shortcuts (verified even for pure text)."""
    typed_text: str = ""
    """The user's invocation and arguments before a managed shortcut expanded."""


@dataclass
class UserMessage(Event):
    """User sends a message to the agent."""

    text: str = ""
    # Filled by the backend after prompt hooks, image validation, and image
    # compression succeed. TUI rendering uses this to preview exactly the
    # multimodal content accepted for the model call.
    prepared_contents: list[Any] | None = field(default=None, repr=False, compare=False)
    # Set by frontends that submit while a run is active so the resulting
    # mid-run injection can be correlated and cancelled (``UserInjectCancel``)
    # before the model sees it, and by a frontend for any message the user can
    # withdraw while it is admitted (a managed shortcut or one with commands). ``None``
    # for ordinary fresh-turn submits.
    injection_id: str | None = None
    # Set by the backend, before its publish returns, when this message opened
    # a new turn — also for an injection submit whose run ended before it was
    # admitted, so the frontend shows that turn instead of a queued injection.
    started_turn: bool = field(default=False, compare=False)
    queued: bool = field(default=False, compare=False)
    # A client-supplied id for this message (ACP ``messageId``), echoed back on
    # the replay of this exact message. ``None`` for every frontend that has no
    # id of its own; the backend mints one before the turn starts.
    client_message_id: str | None = None
    # Distinguish an expanded draft from a typed plugin invocation. Managed
    # drafts also carry their pin for admission, including plain text.
    prompt_shortcut: PromptShortcutRef | None = None
    # How a message that joins a running turn reaches the model: False (the
    # default) delivers it before the turn's next model call; True steers,
    # dropping what the turn has not finished (the reply being written, tool
    # calls still running or waiting) and going on from its finished work
    # with this message. Ignored for a message that opens a new turn.
    steer: bool = False
    cancel_requested: bool = field(default=False, compare=False)
    """An interrupt arrived while the input was still being dispatched to the engine."""
    admission_cancelled: bool = field(default=False, compare=False)
    """The engine stopped this submission during admission."""


@dataclass
class SideQuestionRequested(Event):
    """Ask once beside the main turn, without adding to its history.

    ``thread_id`` empty asks a brand-new side question (the thread root is
    this request's ``request_id``); non-empty follows up on that thread, which
    the engine admits only while it knows the thread. ``queued`` is the
    engine's receipt: the request entered the single pending slot instead of
    starting to run, because another side question is still running.
    """

    request_id: str = ""
    question: str = ""
    thread_id: str = ""
    accepted: bool = field(default=False, compare=False)
    queued: bool = field(default=False, compare=False)


@dataclass
class SideQuestionCancelled(Event):
    """Close the named side question without interrupting the main turn."""

    request_id: str = ""


@dataclass
class SideQuestionsReset(Event):
    """The session ended or rolled back; close its side-question card."""


@dataclass
class SideQuestionHistoryRequested(Event):
    """Read the current session's completed questions without invoking a model."""

    entries: tuple[SideQuestionEntry, ...] = field(default=(), compare=False)
    accepted: bool = field(default=False, compare=False)
    failed: bool = field(default=False, compare=False)
    presence_only: bool = field(default=False, compare=False)
    """Only whether any entry exists: ``entries`` then holds at most one, unordered."""


@dataclass(kw_only=True)
class InvocationSideQuestionStarted(InvocationEvent):
    """A queued side question dequeued and began running on the backend."""


@dataclass(kw_only=True)
class InvocationSideQuestionFailed(InvocationEvent):
    """A side question could not answer or persist; exception details stay in logs."""

    kind: Literal["answer", "save", "blocked"] = "answer"
    reason: str = ""


@dataclass(kw_only=True)
class InvocationSideQuestionEnded(InvocationEvent):
    """The backend cancelled a side question, including during a session operation."""


@dataclass
class UserInterrupt(Event):
    """User interrupts the current agent execution."""

    accepted: bool = field(default=False, compare=False)


@dataclass
class UserRetry(Event):
    """User retries the last failed/interrupted run from current state.

    Either way an answer the run left cut off at the end of history is dropped
    first. When ``text`` is non-empty, it is used as a mid-turn continuation
    prompt and persisted as real user input inside the current turn. An empty
    retry continues from completed history or replays the prior user opener.
    """

    text: str = ""
    client_message_id: str | None = None
    """The frontend's own id for the guidance note in ``text``, echoed back as the
    retry pass's ``TurnStarted.note_message_id``; ignored for a bare retry."""
    accepted: bool | None = field(default=None, compare=False)
    """Set by the engine before publish returns. True for a queued or started retry."""
    from_local_shortcut: bool = False
    """The note is an expanded local shortcut body, not a typed plugin invocation."""
    cancel_requested: bool = field(default=False, compare=False)
    """An interrupt arrived while the input was still being dispatched to the engine."""
    admission_cancelled: bool = field(default=False, compare=False)
    """The engine stopped this submission during admission."""
    retry_owner: tuple[int, int, int] | None = field(default=None, compare=False, repr=False)
    """Host retry target (session generation, run sequence and conversation revision)."""


@dataclass
class UserInject(Event):
    """User injects a prompt while agent is executing (inserted before next model call, or steering)."""

    text: str = ""
    injection_id: str | None = None
    """Frontend-assigned id correlating this injection with cancel/result events."""
    steer: bool = False
    """Steer instead of waiting for the next model call: see ``UserMessage.steer``."""
    queued: bool = field(default=False, compare=False)


@dataclass
class UserInjectSteer(Event):
    """Try steering the active pass with an already queued message, without resubmitting it."""

    injection_id: str = ""
    accepted: bool = field(default=False, compare=False)
    """The backend accepted the request; InvocationSteered reports the actual pass ending."""


@dataclass
class UserInjectCancel(Event):
    """User cancels a queued mid-run injection before the model sees it.

    Effective only while the injection identified by ``injection_id`` is
    still pending (queued or in admission); once consumed, the cancel is a
    no-op and a ``consumed=True`` :class:`UserInjectResult` follows.
    """

    injection_id: str = ""
    accepted: bool = field(default=False, compare=False)


@dataclass
class UserRollback(Event):
    """User requests Chat rollback to keep the first ``target_turn`` turns.

    This command restores conversation/Agent state. Workflow file rollback
    uses Run identities and must never be routed through this Chat command.

    ``target_turn = 0`` means "roll back to the empty pre-session
    state" — all conversation history is discarded and (optionally)
    every file mutation is reverted.  ``target_turn = N >= 1`` means
    "keep turns 1..N and discard everything after"; any file
    mutations introduced by the discarded turns are (optionally)
    reverted.
    """

    target_turn: int = 0
    """Number of turns to keep (0 = session start, N = keep turns 1..N)."""

    relative_turns: int | None = None
    """When set, discard this many latest turns under the backend transition fence.

    This is the authoritative selector for relative commands such as
    ``/rollback 1``; ``target_turn`` is ignored in that case.  Deferring the
    calculation prevents a frontend from publishing a stale absolute target
    when another turn finalizes while the request is being admitted.
    """

    expected_current_turn: int | None = None
    """Picker projection turn that must still be current when rollback is fenced.

    Direct commands leave this unset because relative targets are resolved under
    the backend fence and absolute targets are explicit.  Picker confirmations
    set it so file selections projected from an older conversation cannot be
    applied after another turn completes while the modal remains open.
    """

    expected_conversation_revision: int | None = None
    """Fresh/retry lifecycle revision that must still match the picker projection.

    Unlike ``expected_current_turn``, this advances for a retry or continuation
    that changes history and mutation planning without opening a fresh turn.
    """

    expected_build_generation: int | None = None
    """Runtime build generation that produced the picker preview.

    Workspace and settings rebuilds may replace mutation coordination without
    advancing the conversation. Picker confirmations set this so concrete file
    selections cannot be applied against a different runtime build.
    """

    expected_workspace_cwd: str | None = None
    """Normalized primary workspace cwd that produced the picker preview."""

    revert_changes: bool = False
    """When True, also restore file-system changes from the discarded turns."""

    selected_paths: list[str] | None = None
    """Paths to include when ``revert_changes`` is True.

    ``None`` reverts every eligible path in the plan; an explicit list
    restricts the revert to those paths (``[]`` reverts no files while still
    discarding the turns).  Ignored when ``revert_changes`` is False.
    """

    preview_id: str | None = None
    """When present, require a matching single-use backend preview under the transition fence."""

    recovery_only: tuple[str, ...] = ()
    """Picker exclusions whose recorded backups should survive history removal."""

    result: SessionTransitionResult | None = field(default=None, init=False, compare=False, repr=False)


@dataclass
class ApprovalResponse(Event):
    """Settlement of an approval wait. Only an explicit choice represents a user decision."""

    request_id: str = ""
    approved: bool = False
    reason: str = ""
    modified_args: dict[str, Any] | None = None
    remember_choice: ReuseChoice = ""
    no_preview: bool = False
    """Nobody was asked: the frontend could not work out what the write would change (``ApprovalRequest.may_fail_unasked``)."""

    outcome: Literal["user", "judge", "timeout", "cancelled", "error"] = "user"
    """Existing direct replies are user choices. Adapters must tag unanswered requests."""

    previewed_overwrite: OverwriteSource | None = field(default=None, repr=False)
    """Version shown in a local whole-file preview. Other callers leave the original check in force."""


@dataclass
class ApprovalCancelled(Event):
    """A pending approval request was abandoned by its backend owner."""

    request_id: str = ""


@dataclass
class ApprovalAutoFulfillBlocked(Event):
    """Frontend tells the backend not to auto-fulfil an approved judge verdict."""

    request_id: str = ""


@dataclass
class AskUserResponse(Event):
    """User responds to an ask_user question."""

    request_id: str = ""
    answers: tuple[AskUserAnswer, ...] | None = None
    cancelled: bool = False


@dataclass
class SleepSkip(Event):
    """User skips a running sleep tool call."""

    call_id: str = ""


@dataclass
class RetryWaitSkip(Event):
    """User ends the wait before a main-turn retry (frontend → backend).

    It wakes only the wait whose notice carried ``wait_id``; once that wait
    has ended, it does nothing.
    """

    wait_id: str = ""


@dataclass
class ShellToBackground(Event):
    """User moves the shell commands the main agent runs now to the background."""


@dataclass
class BackgroundTaskStop(Event):
    """User stops one of the main agent's background commands."""

    task_id: str = ""


@dataclass
class AgentProfileSwitch(Event):
    """User switches to a different agent profile."""

    profile_name: str = ""
    source: Literal["user", "fallback"] = "user"
    """``user``: the user's own pick, which new sessions also start on. ``fallback``: a
    frontend replacing the session's agent after its profile was deleted, renamed or retired."""
    applied: bool = field(default=False, compare=False)
    """Set by the engine when the requested agent is in force."""


@dataclass
class SessionOnlySwitch(Event):
    """Switch this session's own agent and/or model in one rebuild, or neither (a prompt shortcut's).

    New sessions keep starting on the agent and model they did. The engine
    sets ``applied`` before the publish returns: True when what was asked is
    in force, False when nothing changed (a refusal or failure was published).
    A model the agent would not run is no part of what can be asked: the
    engine leaves it out and says so in ``model_left_out``.
    """

    agent: str = ""
    """Agent profile name; empty keeps the session's agent."""
    model_profile: str = ""
    """Model profile id; empty keeps the session's model."""
    applied: bool = field(default=False, compare=False)
    model_left_out: bool = field(default=False, compare=False)
    """Set by the engine: the agent the switch runs on binds a model of its own (or an override is set),
    which runs over the one asked for, so that one was not made the session's."""


@dataclass
class WorkspaceChange(Event):
    """Request a change to the session's workspace: a new cwd, or entering or leaving a workspace."""

    primary_cwd: str = ""
    workspace_operation: WorkspaceOperation = field(default_factory=default_workspace_operation)
    workspace_id: str | None = None
    """For ALIGN_MEMBERSHIP, the installed workspace ID the requester observed; None means Unspecified."""
    require_leave_confirmation: bool = True
    confirmation: WorkspaceConfirmation | None = None
    workspace_snapshot: RegistrySnapshot | None = None
    delete_workspace: Workspace | None = None
    """Delete this exact definition at the live workspace's install boundary."""
    edit_workspace: WorkspaceDefinitionEdit | None = None
    """Save this edit when the runtime can adopt it."""
    report_error: bool = True
    """Let the TUI requester present the result; False leaves presentation to its calling dialog.

    Terminal failures are returned only in result, never broadcast separately.
    """
    stop: asyncio.Event | None = None
    """Set by the requester to abandon the change. It acts only until the change first writes the registry or installs."""

    result: SessionTransitionResult | None = field(default=None, init=False, compare=False, repr=False)


@dataclass
class ConfigUpdate(Event):
    """User updates a configuration value."""

    key: str = ""
    value: Any = None


@dataclass
class SettingsReload(Event):
    """Reload settings from their sources and rebuild the agent."""

    manual: bool = False
    model_chosen: bool = False
    """The user picked the default model for this session too (``$``): the session's own model ends."""
    tui_projection: dict[str, str | bool] = field(default_factory=dict)
    """Settings field names and values the requesting screen is actually displaying."""
    available_themes: tuple[str, ...] | None = None
    """Theme names registered by the requesting TUI, when present."""
    session_scoped_model: bool = False
    """With ``manual``: the model this reload selects stays with this session, as ACP's hosts share one pointer."""
    follow_process_model: bool = False
    """The default model was just set for the whole process: what this session settled on earlier ends."""
    applied: bool = field(default=False, compare=False)
    """Set by the engine once the reloaded settings are installed."""
    refreshed_agent: tuple[str, str] | None = field(default=None, compare=False)
    """The (name, id) loaded from the registry. Empty when keeping the previous definition."""
    bound_profiles: bool = False
    """Reload the directories bound to this host, leaving injected registries in memory."""


@dataclass(frozen=True, kw_only=True)
class ApprovalDefaultWrite:
    """Default observed by the writer before releasing the settings queue."""

    saved: bool
    effective_mode: str | None = None
    from_env: bool = False


@dataclass(frozen=True, kw_only=True)
class ApprovalModeResult:
    """Outcome of this request, independent of notifications or later changes."""

    mode: str
    session_id: str | None
    revision: int = 0
    default_write: ApprovalDefaultWrite | None = None
    warning_codes: tuple[str, ...] = ()


@dataclass
class SetApprovalMode(Event):
    """Set the launch policy. Only the engine settles this command."""

    mode: str = ""
    reserve_write: Callable[[str], Awaitable[ApprovalDefaultWrite]] | None = field(default=None, repr=False)
    result: ApprovalModeResult | None = field(default=None, init=False, compare=False, repr=False)


@dataclass
class SetModelProfile(Event):
    """User switches the active model profile for this session only.

    The engine swaps ``settings.model_profile`` in-memory and soft-restarts the
    agent without changing the saved default, so each session can run a different model
    without colliding on process-wide environment state.  The engine echoes
    ``ModelProfileSwitched`` once the rebuild completes.
    """

    profile_id: str = ""


# ---------------------------------------------------------------------------
# Backend → Frontend (system events)
# ---------------------------------------------------------------------------


@dataclass
class AgentThinking(Event):
    """The agent is thinking: a pass began and its model request is on its way."""


@dataclass
class RollbackSnapshotsChanged(Event):
    """Snapshot capture and retention finished; frontends may refresh rollback targets."""


@dataclass
class UnansweredInputDropped(Event):
    """History dropped the previous turn's unanswered input before a fresh turn starts.

    The previous turn failed or was stopped. One that kept no work is retired
    whole (``retired_previous_turn``): nothing answered its opener or notes.
    One that kept its work stays; only the notes it never answered go.
    ``removed_item_ids`` are the user item IDs and ``subagent-{item_id}``
    reminder keys history removed, in order. A frontend removes
    the messages it shows under those ids (a hidden legacy nudge matches
    none). ``retired_turn_id`` names the retired turn when the registry held
    it; the next turn reuses its number under a new id.
    """

    retired_previous_turn: bool = False
    removed_item_ids: tuple[str, ...] = ()
    retired_turn_id: str | None = None


@dataclass
class TurnStarted(Event):
    """A turn — a logical user question — began executing (backend → frontend).

    Published once per pass, before the pass's first model request, so a
    frontend can label everything that follows with the turn it belongs to.
    A retry pass repeats the same ``turn_id`` with ``is_retry=True``: the id
    names the question, not the attempt at answering it. ``turn_number`` is
    the display ordinal and may repeat after a rollback; ``turn_id`` is the
    identity.
    """

    turn_id: str = ""
    turn_number: int = 0
    is_retry: bool = False
    user_message_id: str | None = None
    """Id of the user message that opened the turn, when it has one."""
    opening_item_id: str | None = None
    """``_chrys_analytics_item_id`` of the user message this pass opened with:
    a fresh turn's prompt or a retry's guidance; ``None`` for a bare retry."""
    note_message_id: str | None = None
    """A guided retry pass's echo of ``UserRetry.client_message_id``, naming the
    frontend's note. When admission rejects a queued note, the id is echoed
    without an opening item so the frontend can return that draft."""


@dataclass
class InvocationStarted(InvocationEvent):
    """A subagent invocation has started — binds invocation_id to parent call_id.

    Emitted by ``SubAgentTools._invoke`` immediately after generating the
    ``invocation_id``, before the first LLM call.  Carries both the parent
    tool call's ``call_id`` (generated by :class:`ToolEventMiddleware`) and
    the new ``invocation_id`` so the TUI can deterministically link the
    subagent widget that was mounted for the parent call to the subagent
    runtime, without relying on first-inner-tool-call arrival order.

    This matters when multiple subagents run in parallel: if one stalls
    in a retry backoff while its sibling's inner tool calls start arriving,
    a FIFO linker would assign the wrong widget and route retry banners /
    progress updates to the wrong card.

    ``sub_agent_log_file`` is the writer's immutable safe basename, not a
    claim that the audit is complete. Frontends may retain it from this first
    event and accept the file only after its envelope reaches a terminal
    status; this keeps audit discovery independent of controller creation.

    ``opening_prompt`` carries the actual user text for standalone invocations
    whose input is not already visible in a parent tool card.
    """

    agent_name: str = ""
    tool_name: str = ""
    parent_call_id: str = ""
    sub_agent_log_file: str = ""
    opening_prompt: str = ""
    asynchronous: bool = False
    follow_up_of: str = ""


@dataclass
class InvocationSettled(InvocationEvent):
    """Terminal child result, separate from its parent's admission receipt."""

    parent_call_id: str = ""
    tool_name: str = ""
    agent_name: str = ""
    status: Literal["completed", "failed", "cancelled"] = "failed"
    cancel_source: Literal["", "user", "model", "parent"] = ""
    card_text: str = ""
    duration_ms: int = 0
    total_usage_tokens: int = 0
    sub_agent_log_file: str = ""


@dataclass
class InvocationDelegationsDrained(InvocationEvent):
    """Parent pass finished draining its children, including any unreported results."""

    settlements: tuple[InvocationSettled, ...] = ()
    unsent_ids: tuple[str, ...] = ()


@dataclass
class InvocationDelegationReminder(InvocationEvent):
    """A candidate answer was followed by a reminder about live work."""

    running: int = 0
    paused: int = 0
    item_id: str = ""


@dataclass
class InvocationMessage(InvocationEvent):
    """An invocation's completion snapshot: its final answer, which content deltas already carried.

    Frontends that render the deltas never append ``text`` after them; it
    serves consumers that need the whole answer at once (headless results).
    """

    agent_name: str = ""
    text: str = ""
    is_final: bool = True
    structured_output_completed: bool = False
    segment_id: str | None = None
    """The last readable answer segment in the accepted snapshot, if it was projected."""
    unsent_subagent_reports: UnsentSubagentReports | None = None


@dataclass
class InvocationContentDelta(InvocationEvent):
    """Text appended to one segment of an invocation's model output, as it arrives.

    A segment is one run of same-channel text within one model response; a
    tool call, a channel change or the response's end closes it. The first
    delta of a ``segment_id`` opens the segment; ``text`` is only the new
    text, never the text before it. Opaque reasoning (signatures, encrypted
    payloads) never produces a delta.
    """

    agent_name: str = ""
    segment_id: str = ""
    channel: ContentChannel = "answer"
    text: str = ""


@dataclass
class InvocationContentFinished(InvocationEvent):
    """One content segment ended; no further delta carries its ``segment_id``.

    A segment's end is not the invocation's: the final ``InvocationMessage``
    still completes the turn, as a snapshot frontends never append.
    """

    agent_name: str = ""
    segment_id: str = ""
    channel: ContentChannel = "answer"
    status: ContentStatus = "completed"


@dataclass
class InvocationContentAbandoned(InvocationEvent):
    """A retry gave up the response these segments belong to: none of their text is kept.

    Published at the retry boundary, before the open segment's
    ``InvocationContentFinished``; segments of a response that landed never
    appear here.
    """

    agent_name: str = ""
    segment_ids: tuple[str, ...] = ()


@dataclass
class InvocationSteered(InvocationEvent):
    """A steer aborted the running pass; the turn goes on with a new pass that delivers the steer message.

    Published as the pass ends, after ``InvocationContentAbandoned`` names
    the response it gave up. Tool calls still running in the pass were
    cancelled without an ``InvocationToolCallResult``: frontends end them
    here, as they do on Stop. The answer the pass leaves dropped from
    history follows as ``InvocationAnswerWithdrawn``.
    """


@dataclass
class InvocationAnswerWithdrawn(InvocationEvent):
    """A Continue, Retry or steer dropped the answer text these segments showed from history.

    Published when history drops it, before the request that asks again
    or goes on runs; frontends withdraw exactly these segments. Text saved
    before segments were stamped is dropped without being named here.
    """

    agent_name: str = ""
    segment_ids: tuple[str, ...] = ()


@dataclass
class InvocationToolCallStart(InvocationEvent):
    """A tool call started inside a subagent."""

    agent_name: str = ""
    tool_name: str = ""
    tool_kind: str = ""
    args: dict[str, Any] = field(default_factory=dict)
    call_id: str = ""
    provider_hosted: bool = False
    hosted_family: str = ""
    provider: str = ""
    provider_item_type: str = ""
    provider_call_id: str = ""
    provider_status: str = ""


@dataclass
class InvocationToolCallArgsUpdated(InvocationEvent):
    """A subagent tool call's arguments changed after its start event."""

    agent_name: str = ""
    tool_name: str = ""
    tool_kind: str = ""
    call_id: str = ""
    args: dict[str, Any] = field(default_factory=dict)
    provider_hosted: bool = False
    hosted_family: str = ""
    provider: str = ""
    provider_item_type: str = ""
    provider_call_id: str = ""
    provider_status: str = ""


@dataclass
class InvocationToolCallStatusUpdated(InvocationEvent):
    """A subagent tool call's structured lifecycle status changed."""

    agent_name: str = ""
    tool_name: str = ""
    call_id: str = ""
    status: str = ""
    provider_status: str = ""
    provider_hosted: bool = False
    hosted_family: str = ""
    provider: str = ""
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass
class InvocationToolCallProgress(InvocationEvent):
    """Incremental text or structured progress from a subagent tool call."""

    agent_name: str = ""
    tool_name: str = ""
    call_id: str = ""
    lines: list[str] = field(default_factory=list)
    image_contents: list[Any] = field(default_factory=list, repr=False, compare=False)
    snapshot_metadata: dict[str, Any] = field(default_factory=dict)
    provider_hosted: bool = False
    hosted_family: str = ""
    provider: str = ""
    provider_item_type: str = ""
    provider_call_id: str = ""
    provider_status: str = ""


@dataclass
class InvocationToolCallResult(InvocationEvent):
    """A tool call completed inside a subagent."""

    agent_name: str = ""
    tool_name: str = ""
    call_id: str = ""
    result: str = ""
    image_contents: list[Any] = field(default_factory=list, repr=False, compare=False)
    duration_ms: int = 0
    metadata: dict[str, Any] = field(default_factory=dict)
    artifacts: list[dict[str, Any]] = field(default_factory=list)
    provider_hosted: bool = False
    hosted_family: str = ""
    provider: str = ""
    provider_item_type: str = ""
    provider_call_id: str = ""
    provider_status: str = ""


@dataclass
class InvocationProgress(InvocationEvent):
    """Cumulative progress update from a subagent invocation."""

    agent_name: str = ""
    tool_call_count: int = 0
    """Completed inner tool calls for this invocation."""

    total_tokens: int = 0
    """Current context-window tokens reported by the most recent subagent LLM call."""

    total_usage_tokens: int = 0
    """Cumulative tokens consumed by this subagent invocation across LLM calls."""

    usage_unreported_attempts: int = 0
    """ACP attempts whose terminal response did not report spend."""
    stopping: bool = False
    parent_call_id: str = ""


@dataclass(frozen=True)
class CompactionSample:
    """Cumulative output in token units. A missing arrival time ends the request's rate window."""

    units: int
    arrived_at: float | None


@dataclass(kw_only=True)
class InvocationCompactionProgress(InvocationEvent):
    """Numeric progress only, scoped to one nested compaction."""

    compaction_id: str
    sample: CompactionSample


@dataclass
class InvocationCompactionStarted(InvocationEvent):
    """Phase-4 LAST_WORDS compaction began inside a subagent invocation.

    Mirrors :class:`CompactionStarted` with ``invocation_id`` as the
    routing key so the TUI can show a live compaction line on the
    owning subagent card.
    """

    agent_name: str = ""
    compaction_id: str = ""
    phase: str = "phase4"


@dataclass
class InvocationCompactionFinished(InvocationEvent):
    """Phase-4 LAST_WORDS compaction finished inside a subagent invocation.

    ``outcome`` matches :class:`CompactionFinished`.  The note text is
    deliberately omitted — subagent cards only flip the status line — but
    ``format_violation`` preserves an accepted structured-note violation for
    observers, and ``failure_reason`` carries the safety-limit cause of a
    failed outcome (see :class:`CompactionFinished`).
    """

    agent_name: str = ""
    compaction_id: str = ""
    phase: str = "phase4"
    outcome: str = ""
    duration_ms: int = 0
    format_violation: str = ""
    failure_reason: str = ""


@dataclass
class InvocationCompactionCommitted(InvocationEvent):
    """A Phase-4 compaction round was durably applied inside a subagent.

    Follows the finished(``outcome="ok"``) signal for the same
    ``compaction_id`` once the strategy has committed the round — spill
    written (or checkpointed), note set, messages excluded.  A finished-ok
    round whose spill write failed never produces this event, so observers
    that count real compactions (the subagent card's "Compactions: N"
    subtitle) count this instead of finished-ok.
    """

    agent_name: str = ""
    compaction_id: str = ""
    phase: str = "phase4"


# --- Subagent lifecycle (pause / retry / abort) ---------------------------
#
# These events scope retry and abort to a single subagent invocation so
# that, when multiple subagents run concurrently, a retry click on one
# paused card does not disturb healthy siblings.  Every event carries
# ``invocation_id`` as its routing key.


@dataclass
class InvocationRetryAttempt(InvocationEvent):
    """Executor is retrying a transient error (published before each retry sleep).

    Also announces the one resend after a context overflow, which compacts first,
    and the one resend after a response that showed nothing.
    """

    agent_name: str = ""
    message: str = ""
    """Pre-rendered English retained byte-for-byte for compatibility consumers."""
    attempt: int = 0
    """1-based attempt number (the retry about to happen)."""
    max_attempts: int = 0
    delay_seconds: int = 0
    scope: Literal["wire", "run", "compaction", "connection"] = "run"
    """The owning retry lane: wire, whole run, connection, or compaction.  Frontends render compaction retries
    inside the live compaction card instead of a transcript-level error banner."""
    display_message: MessageRef | None = None
    """Locale-neutral display reference when this retry has migrated prose."""
    display_hint: MessageRef | None = None
    """Shown after ``display_message`` (e.g. "seems offline"); never without it."""
    detail: str = ""
    """Raw untranslated diagnostic component separated from a fixed wrapper."""
    wait_id: str = ""
    """Names the wait before this retry that :class:`RetryWaitSkip` can end early; empty when it can't be skipped."""
    facts: FailureFacts | None = None
    """What the failure being retried is; None when the retry wraps no classified exception."""


@dataclass
class InvocationPaused(InvocationEvent):
    """A subagent exhausted auto-retry (or hit a non-retryable error) and is
    waiting for the user to decide via Retry or Abort.

    The parent's ``_invoke()`` is still awaiting — the parent tool call
    will only resolve once the user picks a decision (or a global
    interrupt fires).
    """

    agent_name: str = ""
    tool_name: str = ""
    reason: str = ""
    """One of ``stream_stall``, ``last_words``, ``framework_exc``, ``acp_transport``."""
    last_error: str = ""
    last_error_display: MessageRef | None = None
    """What ``last_error`` means to the user; the raw text still follows it."""
    last_error_hint: MessageRef | None = None
    last_error_facts: FailureFacts | None = None
    """What ``last_error`` is; None when no classified exception ended the pass."""
    retry_attempts: int = 0
    diagnostic_path: str | None = None
    """UI-only diagnostic file path; never interpolate into model-visible errors."""
    parent_call_id: str = ""


@dataclass
class InvocationRetryRequested(Event):
    """User clicked Retry on a paused subagent card (frontend → backend)."""

    invocation_id: str = ""
    pause_event_id: str = ""


@dataclass
class InvocationAbortRequested(Event):
    """User clicked Abort on a paused subagent card (frontend → backend).

    The controller resolves the pending decision to ``"abort"``; the tool
    call returns an ``Error:`` string so the parent agent sees a normal
    tool-failure result and can decide what to do next.
    """

    invocation_id: str = ""
    pause_event_id: str = ""


@dataclass
class InvocationResumed(InvocationEvent):
    """The controller restarted the subagent after a user Retry (backend → frontend)."""

    agent_name: str = ""


@dataclass
class InvocationCascadeAborted(InvocationEvent):
    """A global :class:`UserInterrupt` tore down this paused/running subagent.

    Distinct from :class:`InvocationPaused` with an abort action: here the
    user stopped the whole engine, not just this one subagent.
    """

    agent_name: str = ""


@dataclass
class InvocationAborted(InvocationEvent):
    """A failed subagent ended without a retry (backend → frontend).

    Emitted by the controller after resolving its ``pending_decision``
    with the user's Abort — or at once, where the caller's surface shows
    no card that could pause — right before the tool call returns an
    ``Error:`` string to the parent.  Distinct from
    :class:`InvocationCascadeAborted` — this one is scoped to a single
    invocation, the parent run keeps going.  The engine listens for this
    event to decrement its paused-invocation set and drive the FSM out
    of ``AWAITING_SUB_AGENTS``.
    """

    agent_name: str = ""
    last_error: str = ""
    last_error_display: MessageRef | None = None
    """What ``last_error`` means to the user, as on :class:`InvocationPaused`."""
    last_error_hint: MessageRef | None = None
    last_error_facts: FailureFacts | None = None
    """What ``last_error`` is; None when no classified exception ended the pass."""


@dataclass
class ApprovalRequest(Event):
    """Engine requests user approval for a tool call."""

    request_id: str = ""
    call_id: str = ""
    caller_name: str = ""
    tool_name: str = ""
    tool_kind: str = ""
    presentation_kind: str = ""
    """Display-only kind hint for bridged remote (ACP) requests.

    Drives the approval dialog's human header ("Run command", …). Never
    consulted by approval policy or the judge — ``tool_kind`` stays ``""``
    for bridged requests precisely so kind-scoped rules cannot match them.
    """
    args: dict[str, Any] = field(default_factory=dict)
    intent_summary: str = ""
    user_message: str = ""
    workspace_roots: list[str] = field(default_factory=list)
    workspace_cwd: str = ""
    reuse_offer: ApprovalReuseOffer | None = None
    judging: bool = False
    """True when an LLM reviewer is concurrently evaluating this request.

    An ``ApprovalReviewed`` follows unless the wait ends first. A frontend may
    hold the request out of sight until then and ask the user only when the
    verdict flags it (the ACP server always does; the TUI does by default), or
    show it at once with an "Evaluating" spinner.
    """
    may_fail_unasked: bool = False
    """A frontend that cannot work out what the write would change may answer ``no_preview`` instead of asking.

    Only where the agent may read that file without asking: the call's error tells what is in it.
    """

    human_only: bool = False
    """Require a person even when the request is forwarded to another approval host."""

    file_referent: str | None = None
    """Resolved target read through a file symlink during an external write."""
    origin: InvocationOrigin | None = None


@dataclass(kw_only=True)
class SandboxAccessDenied(Event):
    """The file-access sandbox refused a read iCode itself attempted for a tool.

    A command's own refused ``open`` is not reported: the kernel answers the
    command directly and iCode never sees it.
    """

    path: str
    tool: str = ""
    outcome: str = "refused"
    access: str = "read"
    tool_call_id: str = ""


@dataclass
class ApprovalReviewed(Event):
    """Automated reviewer has finished evaluating a pending ``ApprovalRequest``.

    Published only for AUTO-mode requests.  An approved outcome normally
    causes the backend to auto-fulfil the approval after the TUI receives this
    event, unless the frontend publishes ``ApprovalAutoFulfillBlocked`` because
    a user decision is already in flight.  A flagged outcome carries the
    concern so the user can decide.
    """

    request_id: str = ""
    approved: bool = False
    reason: str = ""
    triggered: tuple[str, ...] = ()
    failure_reason: str | None = None
    origin: InvocationOrigin | None = None


@dataclass
class ApprovalModeUpdated(Event):
    """Backend confirms the current approval mode (after a ``SetApprovalMode``
    or after session start).  The TUI uses this as the authoritative source
    for the header badge.
    """

    mode: str = ""  # "manual" | "auto" | "bypass"
    revision: int = 0
    """Host-local order. A reentrant listener may deliver an older snapshot last."""
    prejudge_warning: Warning | None = None


@dataclass
class QuestionToUser(Event):
    """Agent asks the user a question."""

    questions: tuple[AskUserQuestion, ...] = ()
    request_id: str = ""
    call_id: str = ""
    caller_name: str = ""


@dataclass
class AskUserTimedOut(Event):
    """An ask_user question expired, or its caller withdrew it, before the user responded."""

    request_id: str = ""


@dataclass
class ToolCompacted(Event):
    """Intra-turn tool compaction compressed old tool-call groups."""

    compacted_groups: int = 0
    """Number of tool-call groups that were compacted."""

    phase: str = ""
    """Which phase: ``"phase1"`` to ``"phase4"`` (see compaction module docstring)."""

    turn_numbers: list[int] = field(default_factory=list)
    """1-based turn numbers affected (phase 1 only)."""

    compacted_tool_names: list[str] = field(default_factory=list)
    """Tool names from compacted groups (for debugging)."""

    tokens_before: int = 0
    """Estimated token count before compaction."""

    tokens_after: int = 0
    """Estimated token count after compaction."""

    last_words_generated: bool = False
    """Phase 4 only: True when a LAST_WORDS progress note was produced/updated."""


@dataclass(kw_only=True)
class CompactionProgress(Event):
    """Numeric progress for the main agent's active compaction."""

    compaction_id: str
    sample: CompactionSample


@dataclass
class CompactionStarted(Event):
    """Phase-4 LAST_WORDS compaction began on the main agent.

    Published immediately before the summarization LLM call so frontends
    can surface a live "Compacting conversation…" indicator during the
    otherwise-silent wait (seconds to minutes with retry backoff).
    ``compaction_id`` correlates with :class:`CompactionFinished`.
    """

    compaction_id: str = ""
    phase: str = "phase4"


@dataclass
class CompactionFinished(Event):
    """Phase-4 LAST_WORDS compaction finished on the main agent.

    ``outcome`` is ``"ok"`` (note generated), ``"failed"`` (generation
    exhausted its retry budget), or ``"canceled"`` (the run was
    interrupted mid-generation).  ``last_words`` carries the generated
    note on success so frontends can render it without re-reading backend
    state. ``format_violation`` records a structured-note violation accepted
    when the bounded corrective retry process stops.  ``failure_reason`` is
    a short human-readable cause set on failed outcomes caused by a known
    safety limit (per-turn round limit, side-call spend budget); frontends
    show it on the failure card in place of the duration.
    """

    compaction_id: str = ""
    phase: str = "phase4"
    outcome: str = ""
    duration_ms: int = 0
    last_words: str = ""
    format_violation: str = ""
    failure_reason: str = ""


@dataclass
class InvocationContextUpdate(InvocationEvent):
    """A newly delivered extension version. Never includes the model-only body."""

    agent_name: str = ""
    extension_id: str = ""
    key: str = ""
    version: int = 0
    action: str = ""
    display: str | None = None


@dataclass
class InvocationContextPressure(InvocationEvent):
    """Phase 4 disabled after its attempt/progress/spend breaker tripped."""

    reason: str = ""
    attempts: int = 0
    side_call_tokens: int = 0
    side_call_token_budget: int = 0
    source: str = "main"


@dataclass
class ContextCompressed(Event):
    """Context was compressed (folded) at a turn marker."""

    compressed_context_id: str = ""
    summary: str = ""
    freed_messages: int = 0
    turn_range: tuple[int, int] = (0, 0)
    source: str = "agent"
    """What initiated: ``"agent"`` (LLM) or ``"auto"`` (platform)."""


@dataclass
class UsageUpdate(Event):
    """Token usage update."""

    agent_profile: str = ""
    """Agent profile that produced this usage update."""

    usage_source_id: str = ""
    """Stable source id for the agent run that produced this update.

    Main-agent usage uses the session id; subagent usage uses the subagent
    invocation id.  Profile names are display metadata and are not unique
    enough to distinguish main-agent and subagent windows.
    """

    input_tokens: int = 0
    output_tokens: int = 0
    total_tokens: int = 0
    pct: float = 0.0
    max_context_tokens: int = 0
    total_session_tokens: int = 0
    """Cumulative tokens consumed across all LLM calls in this session."""

    total_session_input_tokens: int = 0
    """Cumulative input tokens consumed across all LLM calls in this session."""

    total_session_output_tokens: int = 0
    """Cumulative output tokens consumed across all LLM calls in this session."""

    cache_hit_tokens: int | None = None
    """Cache-read tokens reported by the provider for the last LLM call, or
    ``None`` if no provider in this session has reported a cache field."""

    total_session_cache_hit_tokens: int | None = None
    """Cumulative cache-read tokens across the session, or ``None`` until the
    first cache-aware response."""

    local_tokens: int = 0
    """Local tokenizer estimate of included conversation tokens (excludes system prompt/tools)."""

    calibration_ratio: float = 1.0
    """Ratio between API token count and local estimate (> 1.0 = API sees more due to overhead)."""

    system_overhead_tokens: int = 0
    """Estimated fixed overhead (system prompt + tool definitions), not counted in local_tokens."""


@dataclass
class StateChanged(Event):
    """A session state value changed."""

    key: str = ""
    value: Any = None


@dataclass
class TodoListUpdated(Event):
    """The session todo list was replaced (full-list payload, not a diff)."""

    items: list[TodoItem] = field(default_factory=list)
    source: str = "main"
    """Origin of the update; future: subagent name / ``"user"``."""


@dataclass
class BackgroundTasksChanged(Event):
    """The main agent's background commands changed (full list, not a diff; for the TUI only)."""

    tasks: tuple[BackgroundTaskView, ...] = ()
    full: bool = False
    """Whether the session already runs as many background commands as it can."""


@dataclass
class HookExecutionsChanged(Event):
    """The hook runs in flight changed (full set, not a diff; for the TUI only)."""

    executions: tuple[HookExecutionView, ...] = ()


@dataclass
class HookRunsChanged(Event):
    """The engine's hook run log changed; reread it (no data; every session's runs; for the TUI only)."""


@dataclass(kw_only=True)
class HookConfirmationRequest(Event):
    """A blocking hook asked the user to confirm an operation before it goes on.

    Delivered by session-level ``subscribe`` only, never through the headless
    turn stream: a new input's hooks run while that input is still being
    published. A handler records the request, ``claim.try_claim()``, and starts
    showing it on a task of its own; it never waits for the user. The one
    frontend whose claim succeeds publishes the one ``HookConfirmationResponse``.

    The contract a frontend relies on, and keeps:

    - A claimed request ends exactly one way: the frontend's answer, or a
      ``HookConfirmationWithdrawn`` from the backend (invalidated, timed out,
      interrupted, closed). Nothing else ends it, so a frontend needs no
      clean-up of its own for a session switch, a rebuild or an interrupt:
      the withdrawal comes.
    - The answer is published as soon as the user decides, before anything
      the frontend does to put the question away (closing a dialog, settling
      a card): how long that takes never makes an answer given in time late.
    - Requests are routed by ``session_id`` alone. A frontend that serves one
      session takes only that session's: a workflow node's requests carry the
      workflow session's id, and reach only a frontend serving it.
    """

    request_id: str
    operation_id: str
    revision: int
    run_id: str
    """The hook run that asked (its ``hook.operation.*`` id and its run log entry)."""
    origin: InvocationOrigin | None = None
    """The subagent or workflow node the operation belongs to; None for the main agent's own."""
    caller_name: str = ""
    """The agent profile that wants the operation."""
    hook_id: str
    hook_source: str = ""
    """``workdir`` or ``global``; empty when unknown."""
    reason: str = ""
    """What the hook wrote: plain text, never markup."""
    subject: HookConfirmationSubjectKind
    tool_name: str = ""
    tool_kind: str = ""
    arguments: dict[str, Any] = field(default_factory=dict)
    """A copy of the tool arguments the hook saw; the request never changes the call's own."""
    asked_again: bool = False
    """The user continued an earlier version of this tool call, whose arguments changed since."""
    changed_arguments: tuple[HookArgumentChange, ...] = ()
    """When asked again: each argument that differs from the version the user continued."""
    input_text: str = ""
    claim: HookConfirmationClaim = field(default_factory=HookConfirmationClaim)


@dataclass(kw_only=True)
class HookConfirmationResponse(Event):
    """The frontend that claimed a ``HookConfirmationRequest`` answers it."""

    request_id: str
    answer: HookConfirmationAnswer


@dataclass(kw_only=True)
class HookConfirmationWithdrawn(Event):
    """A ``HookConfirmationRequest`` ended without the claiming frontend's answer; stop showing it."""

    request_id: str
    outcome: HookConfirmationOutcome


@dataclass
class UserInjectResult(Event):
    """Reports whether a mid-run user message was delivered to the model.

    consumed=True:  The message was injected before the next model call.
                    The TUI should display it in the chat at this point.
    consumed=False: agent.run() ended before the message could be injected.
                    The TUI should keep the text in the input bar for re-use.

    ``created_at`` is the original user-message timestamp, not this result
    event's publish timestamp.
    """

    text: str = ""
    consumed: bool = False
    created_at: datetime | str | None = None
    injection_id: str | None = None
    """Id of the originating injection when it carried one; frontends use it
    to ignore results for injections they already cancelled or replaced."""
    item_id: str | None = None
    """``_chrys_analytics_item_id`` of the history copy of a consumed message."""


@dataclass
class Error(Event):
    """An error occurred."""

    code: str = ""
    message: str = ""
    """Pre-rendered English retained byte-for-byte for compatibility consumers."""
    recoverable: bool = True
    display_message: MessageRef | None = None
    display_hint: MessageRef | None = None
    """Shown after ``display_message``; never without it."""
    session_owner_generation: str | None = None
    """Public lock generation for a contested chat restore from a takeover-capable TUI."""
    facts: FailureFacts | None = None
    """What a failure that raised is (a turn's model or runtime failure); None for Chrys's own refusals and checks."""
    refused_input: RefusedInput | None = None
    """Set when a gate refused a user input before it ran: which input.

    ``prompt`` (a new turn's message) and ``retry_note`` (the note a retry adds) end the
    request that brought them; ``injection`` (a message sent into a running turn) refuses
    only itself, and the turn it was sent into goes on.
    """
    note_message_id: str | None = None
    """Echo a queued retry note's client id when the retry is dropped before TurnStarted."""
    request_id: str = ""
    """A separate control request owns this error, even when a prompt shares the session."""


@dataclass
class Warning(Event):
    """A non-fatal warning that should be surfaced to the user without disrupting workflow."""

    request_id: str = ""
    """Workflow admission diagnostics route before a run has been accepted."""
    code: str = ""
    message: str = ""
    """Pre-rendered English retained byte-for-byte for compatibility consumers."""
    display_message: MessageRef | None = None
    reason: str = ""
    """Machine-readable cause within ``code``, for callers that act on it; empty when ``code`` says it all."""
    display_hint: MessageRef | None = None


@dataclass
class RuntimeModelDetails:
    """Non-sensitive details about the active model profile."""

    profile_id: str = ""
    name: str = ""
    provider: str = ""
    api_style: str = ""
    model_id: str = ""
    max_context_tokens: int = 0
    base_url: str = ""
    stream: bool = False
    vision: bool = False
    selection_source: Literal["override", "agent", "inherited", "active", "default"] = "active"


@dataclass
class RuntimeSkillDetails:
    """Non-sensitive details about one loaded runtime skill."""

    name: str = ""
    description: str = ""
    source: str = ""
    qualified_route: str = ""


@dataclass
class RuntimeHookDetails:
    """Non-sensitive details about one configured runtime hook."""

    id: str = ""
    event: str = ""
    execution_mode: str = ""
    enabled: bool = True
    description: str = ""


@dataclass
class RuntimeHookSourceDetails:
    """One working directory or global source contributing runtime hooks."""

    scope: Literal["workdir", "global"] = "global"
    source_path: str = ""
    hooks: list[RuntimeHookDetails] = field(default_factory=list)


@dataclass
class RuntimeExtensionDetails:
    """What one Python extension gives the agent, each list in declaration order."""

    tools: list[str] = field(default_factory=list)
    contexts: list[str] = field(default_factory=list)
    before_tool_hooks: list[str] = field(default_factory=list)
    after_tool_hooks: list[str] = field(default_factory=list)
    observers: list[str] = field(default_factory=list)
    runtime: str = ""
    binding_id: str | None = None
    uses_model: bool | None = None
    instance_id: str = ""


@dataclass
class AgentRuntimeDetails:
    """Grouped runtime metadata for the TUI details dialog."""

    model: RuntimeModelDetails = field(default_factory=RuntimeModelDetails)
    builtin_tools: dict[str, list[str]] = field(default_factory=dict)
    extensions: dict[str, RuntimeExtensionDetails] = field(default_factory=dict)
    """What each extension the agent loaded gives it, by extension id, in the profile's order."""
    extension_failures: dict[str, str] = field(default_factory=dict)
    """Why each extension the profile enables was left out, by extension id."""
    web_search_providers: dict[str, str] = field(default_factory=dict)
    context_tools: list[str] = field(default_factory=list)
    """The context management tools the agent has besides its built-in ones: compressing and recalling context."""
    sub_agent_tools: list[str] = field(default_factory=list)
    mcp_tools: dict[str, list[str]] = field(default_factory=dict)
    mcp_catalog_keys: dict[str, str] = field(default_factory=dict)
    mcp_failures: dict[str, str] = field(default_factory=dict)
    skill_sources: dict[str, list[str]] = field(default_factory=dict)
    skill_details: list[RuntimeSkillDetails] = field(default_factory=list)
    hook_sources: list[RuntimeHookSourceDetails] = field(default_factory=list)
    memory_sources: dict[str, list[str]] = field(default_factory=dict)


@dataclass
class AgentLoadStarted(Event):
    """Agent infrastructure loading has started."""

    operation: str = ""
    from_profile: str = ""
    to_profile: str = ""
    from_display_name: str = ""
    to_display_name: str = ""


@dataclass
class AgentLoadProgress(Event):
    """Incremental progress while building agent tools/context."""

    phase: str = ""
    message: str = ""
    """Pre-rendered English retained byte-for-byte for compatibility consumers."""
    server_name: str = ""
    """MCP server identifier retained for compatibility."""
    current: int = 0
    total: int = 0
    failed: int = 0
    status: str = ""
    """Closed progress status from the ``AGENT_LOAD_STATUS_*`` vocabulary."""
    subject: str = ""
    """Generic per-item identifier, such as an MCP server or subagent profile."""
    detail: str = ""
    """Raw untranslated dynamic reason associated with this progress update."""
    stage: str = ""
    """Nested initialization phase; outer counts still count completed subagents."""
    stage_subject: str = ""
    """The nested resource, such as the MCP server being connected."""
    stage_status: str = ""
    """Nested phase status, independent of the owning subagent's status."""


@dataclass
class AgentLoadFinished(Event):
    """Agent infrastructure loading has finished successfully."""

    operation: str = ""
    agent_profile: str = ""
    display_name: str = ""


@dataclass
class AgentLoadFailed(Event):
    """Agent infrastructure loading failed before the session became usable."""

    operation: str = ""
    agent_profile: str = ""
    display_name: str = ""
    message: str = ""
    """Pre-rendered English retained byte-for-byte for compatibility consumers."""
    display_message: MessageRef | None = None
    """Locale-neutral display reference for future migrated failure producers."""
    display_hint: MessageRef | None = None
    """Shown after ``display_message``; never without it."""
    report_error: bool = True
    """Whether the load UI owns the error presentation."""


@dataclass
class ImageAttachmentCompressionStarted(Event):
    """Image attachment compression has started before a user turn is sent."""

    image_count: int = 0


@dataclass
class ImageAttachmentCompressionFinished(Event):
    """Image attachment compression has finished before a user turn is sent."""

    image_count: int = 0


@dataclass
class PromptCommandsRunning(Event):
    """A message's prompt-shortcut ``!`command``` placeholders started running, before its turn starts."""

    count: int = 0
    injection_id: str | None = None
    """The message's ``UserMessage.injection_id``."""


@dataclass
class PromptCommandsEnded(Event):
    """The commands a :class:`PromptCommandsRunning` announced ended; always follows one, whatever ended them."""

    outcome: Literal["completed", "command_failed", "cancelled"] = "completed"
    injection_id: str | None = None
    """The message's ``UserMessage.injection_id``."""


@dataclass
class SessionReady(Event):
    """Session is initialized and ready."""

    agent_profile: str = ""
    display_name: str = ""
    model_profile_id: str = ""
    max_context_tokens: int = 0
    tool_names: list[str] = field(default_factory=list)
    tool_kinds: dict[str, str] = field(default_factory=dict)
    skill_names: list[str] = field(default_factory=list)
    sub_agent_tool_names: list[str] = field(default_factory=list)
    memory_files: list[str] = field(default_factory=list)
    runtime_details: AgentRuntimeDetails = field(default_factory=AgentRuntimeDetails)
    primary_cwd: str = ""
    # The session's own directories, which may include the primary cwd. Empty for workspaces.
    working_dirs: list[str] = field(default_factory=list)

    workspace: Workspace | None = None  # Set only when the session belongs to a workspace.


@dataclass
class AgentRuntimeUpdated(Event):
    """Agent runtime metadata changed without a full agent rebuild.

    ``model_profile_id`` and ``max_context_tokens`` are intentionally
    denormalized from ``runtime_details.model`` for active model and context
    window tracking. ``runtime_details`` carries the complete confirmed
    metadata consumed by runtime confirmation paths.
    """

    model_profile_id: str = ""
    max_context_tokens: int = 0
    tool_names: list[str] = field(default_factory=list)
    skill_names: list[str] = field(default_factory=list)
    memory_files: list[str] = field(default_factory=list)
    runtime_details: AgentRuntimeDetails = field(default_factory=AgentRuntimeDetails)


# ---------------------------------------------------------------------------
# Workspace & history events
# ---------------------------------------------------------------------------


@dataclass
class SessionNew(Event):
    """User requests to start a new session (preserving the current one)."""

    workspace_id: str | None = None
    start_unspecified: bool = False
    primary_cwd: str = ""
    confirmation: WorkspaceConfirmation | None = None

    result: SessionTransitionResult | None = field(default=None, init=False, compare=False, repr=False)


@dataclass
class SessionRestore(Event):
    """User requests to restore a saved session."""

    session_id: str | None = ""
    primary_cwd: str = ""
    profile_name: str = ""
    # Rollback restores have already swapped session.json and must ignore/delete
    # any live crash-recovery sidecar from the pre-rollback state.
    ignore_recovery: bool = False
    apply_saved_model: bool = False
    # Request-time additional working directories (paths), excluding the primary cwd.
    # ``None`` means the caller did not specify roots — keep the saved workspace. A
    # list (possibly empty) is authoritative and replaces the saved additional roots,
    # so ACP clients can narrow, swap, or clear scope on load.
    working_dirs: list[str] | None = None
    workspace_snapshot: RegistrySnapshot | None = None
    """Snapshot used by the entry point. A changed membership or primary directory requires a new open."""
    opened_cwd: str = ""
    """Validated workspace primary directory supplied by the TUI precheck for the same snapshot."""

    workspace_operation: WorkspaceOperation = field(default_factory=default_workspace_operation)
    workspace_id: str | None = None
    require_leave_confirmation: bool = True
    confirmation: WorkspaceConfirmation | None = None

    result: SessionTransitionResult | None = field(default=None, init=False, compare=False, repr=False)


@dataclass
class SessionDelete(Event):
    """User requests to delete a saved session."""

    session_id: str | None = ""


@dataclass
class SessionClear(Event):
    """User requests to delete the ACTIVE session and start a fresh one.

    One fenced backend transition: prompt admission is closed for the whole
    operation, the deletion is acknowledged by ``SessionDeleted`` before the
    fresh session starts. A failed deletion never starts a fresh session;
    ``result.error`` reports the failure without a terminal broadcast. Before
    deletion starts the archive is intact; after it starts, files may already
    have been partially deleted. ``session_id`` must be the engine's active session.
    """

    session_id: str | None = ""

    result: SessionTransitionResult | None = field(default=None, init=False, compare=False, repr=False)


@dataclass
class SessionRestored(Event):
    """A session has been successfully restored (backend → frontend)."""

    session_id: str | None = ""
    agent_profile: str = ""
    display_name: str = ""
    # Profile shown by the oldest restored messages. This avoids a frontend
    # scan of every saved session merely to recover one history field.
    initial_agent_profile: str = ""
    message_count: int = 0
    cwd_warning: str = ""
    primary_cwd: str = ""
    recovered_from_sidecar: bool = False
    # The session's own directories, which may include the primary cwd. Empty for workspaces.
    working_dirs: list[str] = field(default_factory=list)
    # In-process replay of the checkpoint the backend actually restored.
    replay: SessionReplay | None = field(default=None, repr=False, compare=False)

    workspace: Workspace | None = None  # Set only when the session belongs to a workspace.


@dataclass
class SessionSaved(Event):
    """A session has been auto-saved (backend → frontend, triggers history refresh)."""

    session_id: str | None = ""
    updated_at: datetime | None = None
    """The persisted ordering time. A save can preserve the previous value."""
    last_surface: SessionSurface | None = None
    """The persisted surface; ``None`` when the session records none (it then counts as TUI)."""


@dataclass
class SessionTitleUpdated(Event):
    """A session's title overlay changed (backend → frontend).

    Published after a title patch lands in ``session.json``: either the
    user saved/cleared a custom title (``custom=True``, ``title`` may be
    empty to fall back to automatic titles) or the post-turn summarizer
    persisted a fresh auto-generated title (``custom=False``).

    ``display_title`` carries the post-update resolved title (custom >
    generated > first-message fallback) so protocol consumers that show a
    single title string (e.g. the ACP bridge) don't clear it while a
    fallback still exists; ``title`` stays the raw patched value for
    consumers that track the overlay fields themselves.
    """

    title: str = ""
    custom: bool = False
    display_title: str = ""


@dataclass
class SessionFork(Event):
    """User requests to fork the current session."""

    session_id: str | None = ""


@dataclass
class SessionForked(Event):
    """A session has been forked (backend → frontend)."""

    session_id: str | None = ""
    parent_session_id: str = ""
    new_session_id: str = ""


@dataclass
class RollbackResult(Event):
    """Rollback completed (backend → frontend).

    The TUI should clear its chat view and either replay the restored
    history (for ``target_turn >= 1``) or show the welcome state
    (for ``target_turn == 0``). Frontends may seed their input composer
    from ``rolled_back_user_text`` after the rollback UI refresh.
    """

    session_id: str | None = ""
    reached_target: bool = False
    target_turn: int = 0
    """Number of turns kept after the rollback (0 = session start)."""

    rolled_back_user_text: str = ""
    """First user prompt from the discarded turn range, if available."""

    superseded_turn_ids: list[str] = field(default_factory=list)
    """Identities of the turns this rollback discarded, in the order they ran.

    Includes turns a fork inherited and never ran here, which nothing in this
    session's log can describe — this event is the only place their loss is
    reported. The TUI ignores it."""

    discarded_turn_count: int = 0
    """Number of history turns removed, independent of trajectory registry availability."""

    save_succeeded: bool | None = None
    """Post-restore save outcome. None when no additional save was needed or reached."""

    files_reverted: int = 0
    """Count of files that were actually changed on disk by the revert
    (sum of ``r.changed`` across :attr:`restore_results`).  Zero means
    either no revert was requested or every target was already at the
    expected content.  Use ``bool(restore_results)`` to distinguish
    "revert was attempted" from "revert was skipped"."""

    recovery_path: str = ""
    """Versions saved outside the discarded session before rollback."""

    swap_recovery_path: str = ""
    """Additional originals retained when a temporary swap guard could not be cleared."""

    restore_results: list[RestoreResult] = field(default_factory=list)
    """Per-file :class:`chrys.service.mutations.types.RestoreResult`
    entries — one per path the rollback plan targeted.  The import is
    ``TYPE_CHECKING``-only so the events module stays runtime-free of
    a core dependency (see header); consumers import ``RestoreResult``
    directly and use ``r.changed``/``r.ok`` for per-path counts and
    ``r.reason`` for failure text.  The list is never heterogeneous —
    ``MutationTracker.rollback`` is the sole producer."""

    exclusions: list[tuple[str, str]] = field(default_factory=list)
    """``(path, reason)`` pairs for files the rollback plan dropped —
    primitive shapes only (``reason`` is a
    ``RollbackExclusionReason.value`` string like ``"unrestorable"`` /
    ``"move_poisoned"``); the enum lives in the service layer, which
    foundation must not import.  Populated from the pre-built
    ``RollbackPlan`` — the engine builds the plan before executing
    because the rolled-back turns (and with them the exclusions) are
    unreconstructable afterwards.  Empty when no file revert was
    requested."""

    warnings: list[str] = field(default_factory=list)
    """Plan advisories, recovery locations and uncertain restoration outcomes."""

    untouched_paths: list[str] = field(default_factory=list)
    """Absolute plan paths the file restore never attempted."""


@dataclass
class SessionDeleted(Event):
    """A session has been deleted (backend → frontend)."""

    session_id: str | None = ""


@dataclass
class ProfileSwitched(Event):
    """A profile switch has completed with history preserved (backend → frontend)."""

    from_profile: str = ""
    to_profile: str = ""
    from_display_name: str = ""
    to_display_name: str = ""
    message_count: int = 0
    model_profile_id: str = ""
    max_context_tokens: int = 0
    tool_names: list[str] = field(default_factory=list)
    skill_names: list[str] = field(default_factory=list)
    sub_agent_tool_names: list[str] = field(default_factory=list)
    memory_files: list[str] = field(default_factory=list)
    runtime_details: AgentRuntimeDetails = field(default_factory=AgentRuntimeDetails)


@dataclass
class ModelProfileSwitched(Event):
    """A model profile switch has completed for this session (backend → frontend)."""

    model_profile_id: str = ""
    max_context_tokens: int = 0
    runtime_details: AgentRuntimeDetails = field(default_factory=AgentRuntimeDetails)


@dataclass
class WorkspaceUpdated(Event):
    """Session workspace has been updated mid-session (backend → frontend)."""

    primary_cwd: str = ""
    working_dirs: list[str] = field(default_factory=list)
    reference_files: list[str] = field(default_factory=list)

    workspace: Workspace | None = None  # Set only when the session belongs to a workspace.


@dataclass(frozen=True)
class SessionTransitionResult:
    """Immutable terminal outcome written once to the original transition command.

    ``committed`` records irreversible writes, deletions or runtime handoffs
    that occurred or may have partially occurred; it does not imply success.
    ``runtime_session_id`` is ``None`` when no live runtime remains afterwards.
    Callers read ``error`` (and any payload) from the original command instance
    instead of matching broadcast events. ``request_id`` associates logs and
    tests with that request. Payloads carry the same event data as the observer
    events (and share instances when published together).
    """

    request_id: str
    session_id: str | None = None
    committed: bool = False
    runtime_session_id: str | None = None
    error: Error | Warning | None = None
    rollback: RollbackResult | None = None
    workspace_update: WorkspaceUpdated | None = None
    missing_cwd: str | None = None


@dataclass
class SettingsReloaded(Event):
    """A settings reload (env + registries) has completed (backend → frontend).

    Echoed once the agent has been rebuilt so a caller awaiting the reload can
    distinguish success from an ``AgentLoadFailed`` rebuild failure.
    """

    manual: bool = False
    """It answers a ``SettingsReload(manual=True)``: the frontend also follows what the files now say."""
    report: tuple[MessageRef, ...] = ()
    runtime_details: AgentRuntimeDetails = field(default_factory=AgentRuntimeDetails)


# ---------------------------------------------------------------------------
# Workflow mode
# ---------------------------------------------------------------------------
#
# Lifecycle events (``WorkflowRunStarted`` … ``WorkflowRunFinished``) carry
# ``seq``, the run store's record sequence: they are published only after the
# record is written, in sequence order, so a live consumer applies exactly what
# a replay of ``events.jsonl`` would. The one exception is the
# ``outcome="storage_failed"`` terminal, which is out of band (``seq=None``) and
# reports how far the written prefix reaches (``last_written_seq``). Node events
# carry the activation identity ``run_id + node_id + activation_id + attempt``;
# ``attempt=0`` is the sentinel for pending/skipped states and run notices.
# ``WorkflowRunAccepted`` / ``WorkflowRunRejected`` are control-plane replies
# to a ``WorkflowRunRequest``: never stored, no ``seq``, exactly one per
# ``request_id``.

WORKFLOW_NOTICE_DATA_DROPPED = "data_dropped_at_agent_boundary"
WORKFLOW_OUTPUT_EMIT = "emit"
"""``WorkflowNodeOutput.kind`` of a process fragment published by ``ctx.emit``."""
WORKFLOW_OUTPUT_FINAL = "final"
"""``WorkflowNodeOutput.kind`` of an activation's final value."""


@dataclass
class WorkflowPreviewProgress(Event):
    """Progress of an explicit preview load, correlated to its requesting view."""

    request_id: str = ""
    workflow_id: str = ""
    stage: Literal["definition", "environment", "graph", "ready"] = "definition"
    title: str = ""
    node_count: int = 0


@dataclass(kw_only=True)
class WorkflowRunRequest(Event):
    """User asks to run a discovered workflow (frontend → backend).

    ``target`` fixes the workflow and workspace before admission. A draft creates
    a session; a selection restores its durable session and verifies the binding.
    ``timeout`` above zero is the run-level deadline in seconds: when it passes the run
    is cancelled with ``reason="deadline_exceeded"``.
    """

    target: WorkflowTarget
    session_id: str | None = field(default=None, init=False)
    pins: WorkflowPins | None = None
    input_text: str = ""
    request_id: str = ""
    # Standalone runs do not pause for manual retries or keep a new session attached.
    standalone: bool = False
    timeout: float = 0.0

    def __post_init__(self) -> None:
        self.session_id = self.target.session_id if isinstance(self.target, WorkflowSessionSelection) else None


@dataclass(kw_only=True)
class WorkflowModelChangeRequest(Event):
    """Change one idle Workflow session's default model without changing global or Chat settings."""

    session_id: str | None
    profile_id: str
    request_id: str


@dataclass(kw_only=True)
class WorkflowModelChangeResult(Event):
    """Acknowledge a model change only after the session checkpoint has been saved."""

    request_id: str
    selection: WorkflowSessionSelection | None = None
    error: str = ""


@dataclass(kw_only=True)
class WorkflowRollbackRequest(Event):
    """Preview, or apply a confirmed file-only rollback before a stable Run ID.

    An empty token previews. Commit repeats the returned token; the owner checks
    the ledger and the current safe file plan again under the session lock.
    Run records are never deleted or converted into retryable executions.
    """

    session_id: str | None
    run_id: str
    request_id: str
    token: str = ""


@dataclass(kw_only=True)
class WorkflowRollbackResult(Event):
    request_id: str
    run_id: str
    token: str = ""
    paths: tuple[str, ...] = ()
    exclusions: tuple[tuple[str, str], ...] = ()
    warnings: tuple[str, ...] = ()
    applied: bool = False
    changed: int = 0
    error: str = ""


@dataclass
class WorkflowCancelRequest(Event):
    """User cancels the running workflow (frontend → backend)."""

    run_id: str = ""


@dataclass
class WorkflowNodeAnswer(Event):
    """User answers a node's ``ctx.ask`` (frontend → backend): one answer per question, in order."""

    run_id: str = ""
    node_id: str = ""
    activation_id: str = ""
    request_id: str = ""
    answers: tuple[AskUserAnswer, ...] = ()
    cancelled: bool = False


@dataclass
class WorkflowNodeRetryRequest(Event):
    """User retries an activation that is awaiting retry (frontend → backend).

    ``request_id`` and ``expected_failed_attempt`` make the request idempotent:
    a second delivery, or a replay after a later failure, starts no attempt.
    """

    run_id: str = ""
    node_id: str = ""
    activation_id: str = ""
    request_id: str = ""
    expected_failed_attempt: int = 0


@dataclass(kw_only=True)
class WorkflowRunAccepted(Event):
    """The run request was admitted and bound to ``run_id`` (backend → frontend)."""

    request_id: str = ""
    run_id: str = ""
    selection: WorkflowSessionSelection
    session_id: str | None = field(default=None, init=False)

    def __post_init__(self) -> None:
        self.session_id = self.selection.session_id


@dataclass
class WorkflowRunRejected(Event):
    """The run request was refused deterministically (backend → frontend).

    ``error`` is the structured reason code; ``message`` is for display.
    """

    request_id: str = ""
    error: str = ""
    message: str = ""


@dataclass
class WorkflowRunStarted(Event):
    """A run began; carries the manifest and the per-agent-node resolution snapshot."""

    seq: int = 0
    input_text: str = ""
    run_id: str = ""
    workflow_id: str = ""
    source_kind: str = ""
    canonical_path: str = ""
    title: str = ""
    spec_digest: str = ""
    manifest: dict[str, Any] = field(default_factory=dict)
    resolved_nodes: list[dict[str, Any]] = field(default_factory=list)
    model: WorkflowModelSelection | None = None


@dataclass
class WorkflowNodeStateChanged(Event):
    """An activation changed state.

    ``invocation_id`` binds an agent activation to its ``Invocation*`` events
    ahead of time: the runner allocates the origin before publishing ``running``.
    """

    seq: int = 0
    run_id: str = ""
    node_id: str = ""
    activation_id: str = ""
    attempt: int = 0
    state: str = ""
    iteration: int = 0
    failure_phase: str = ""
    invocation_id: str = ""
    error: str = ""
    error_class: str = ""


@dataclass
class WorkflowNodeOutput(Event):
    """A process fragment (``kind="emit"``) or the activation's final value (``kind="final"``).

    ``ordinal`` is scoped to ``(activation_id, attempt)`` and restarts at 1 per
    attempt. ``summary_text`` is a bounded display summary; the full value is
    in the run store.
    """

    seq: int = 0
    run_id: str = ""
    node_id: str = ""
    activation_id: str = ""
    attempt: int = 0
    kind: str = ""
    ordinal: int = 0
    summary_text: str = ""


@dataclass
class WorkflowNodeAskUser(Event):
    """A python node is waiting on ``ctx.ask``; answer with ``WorkflowNodeAnswer``.

    Live events carry the full questions; a replayed one carries the stored
    summary as a single open question.
    """

    seq: int = 0
    run_id: str = ""
    node_id: str = ""
    activation_id: str = ""
    attempt: int = 0
    request_id: str = ""
    questions: tuple[AskUserQuestion, ...] = ()


@dataclass
class WorkflowNodeAnswered(Event):
    """An accepted answer, journaled before the waiting attempt resumes; ``answer`` is its summary."""

    seq: int = 0
    run_id: str = ""
    node_id: str = ""
    activation_id: str = ""
    attempt: int = 0
    request_id: str = ""
    answer: str = ""


@dataclass
class WorkflowLoopIteration(Event):
    """A loop's ``until`` verdict for one iteration (``continue`` / ``exit`` / ``exhausted``)."""

    seq: int = 0
    run_id: str = ""
    loop_id: str = ""
    activation_id: str = ""
    attempt: int = 0
    iteration: int = 0
    verdict: str = ""


@dataclass
class WorkflowRunNotice(Event):
    """A once-per-run advisory; the node identity is the first activation that hit it."""

    seq: int = 0
    run_id: str = ""
    node_id: str = ""
    activation_id: str = ""
    attempt: int = 0
    code: str = ""
    message: str = ""


@dataclass
class WorkflowOutputSummary:
    """One declared output of a finished run; the full value is in the run store."""

    node_id: str = ""
    activation_id: str = ""
    summary_text: str = ""
    attempt: int = 0


@dataclass
class WorkflowRunFinished(Event):
    """The run reached a terminal outcome.

    ``outputs`` follows the workflow's ``output()`` declaration order and omits
    skipped outputs. ``node_id``/``error`` name the failing activation for
    ``node_failed``/``loop_exhausted``. ``reason`` refines the outcome
    (``deadline_exceeded`` for a run-level timeout cancellation).
    """

    seq: int | None = None
    run_id: str = ""
    outcome: str = ""
    outputs: list[WorkflowOutputSummary] = field(default_factory=list)
    duration: float = 0.0  # seconds
    node_id: str = ""
    error: str = ""
    reason: str = ""
    last_written_seq: int = 0
    degraded: bool = False
