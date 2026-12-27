# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Backend event handlers — routes EventBus callbacks to TUI widgets."""

from __future__ import annotations

import contextlib
import json
import logging
import os
from collections.abc import Callable
from dataclasses import dataclass, replace
from pathlib import Path
from typing import TYPE_CHECKING

from chrys.app.tui.i18n import render_str
from chrys.app.tui.notifications import NotificationEvent
from chrys.app.tui.screens.main.dialog_controllers import (
    AgentLoadDialogController,
    ApprovalDialogHandle,
    ApprovalQueueController,
    ApprovalResponseWorker,
    HookConfirmationQueueController,
    ImageCompressionDialogController,
    QuestionDialogHandle,
    QuestionQueueController,
)
from chrys.app.tui.screens.main.dialog_gateway import UiGateway, UiGatewayCallbacks
from chrys.app.tui.screens.main.diff_controller import LiveDiffTracker
from chrys.app.tui.screens.main.main_screen_presenter import MainScreenPresenter
from chrys.app.tui.screens.main.ports import (
    BackendEventView,
    InputRestore,
    NotificationSeverity,
    StatusMessage,
    StatusTrail,
)
from chrys.app.tui.screens.main.runtime_info import RegistryRuntimeInfoProvider, enabled_hook_count
from chrys.app.tui.screens.main.session_title import QUESTION_MARK, RETRY_MARK, AttentionMark
from chrys.app.tui.screens.main.settings_coordinator import SETTINGS_TITLE
from chrys.app.tui.screens.main.state import MainScreenServices, MainScreenState
from chrys.app.tui.support.gc_freeze import (
    GcAbsorbReason,
    GcAbsorbRequested,
    GcReclaimReason,
    GcReclaimRequested,
)
from chrys.app.tui.support.workspace_mru import schedule_workspace_mru_touches
from chrys.app.tui.util.context_pressure import context_pressure_message
from chrys.app.tui.widgets import PromptDraft
from chrys.app.tui.widgets.chat.agent_transcript_surface import AnswerSegments
from chrys.app.tui.widgets.chat.file_snapshot import FileSnapshotPayload, FileSnapshotRef, should_externalize_snapshot
from chrys.app.tui.widgets.chat.messages import ERROR_RETRY_ACTION
from chrys.app.tui.widgets.chrome.app_header import APPROVAL_MODE_MESSAGES
from chrys.app.tui.widgets.chrome.input_bar import INPUT_RETRY
from chrys.app.tui.widgets.chrome.prompt_draft import ChatDraft
from chrys.app.tui.widgets.chrome.status_bar import (
    STATUS_COMPACTING,
    STATUS_ERROR,
    STATUS_STREAMING,
    STATUS_THINKING,
)
from chrys.app.tui.widgets.sidebar.context import ContextUsageState
from chrys.foundation.errors.display import with_display_hint
from chrys.foundation.events.types import (
    AgentLoadFailed,
    AgentLoadFinished,
    AgentLoadProgress,
    AgentLoadStarted,
    AgentRuntimeDetails,
    AgentRuntimeUpdated,
    AgentThinking,
    ApprovalAutoFulfillBlocked,
    ApprovalCancelled,
    ApprovalModeUpdated,
    ApprovalRequest,
    ApprovalResponse,
    ApprovalReviewed,
    AskUserTimedOut,
    BackgroundTasksChanged,
    CompactionFinished,
    CompactionProgress,
    CompactionStarted,
    ContextCompressed,
    Error,
    HookConfirmationRequest,
    HookConfirmationWithdrawn,
    HookExecutionsChanged,
    HookRunsChanged,
    ImageAttachmentCompressionFinished,
    ImageAttachmentCompressionStarted,
    InvocationAborted,
    InvocationAnswerWithdrawn,
    InvocationCascadeAborted,
    InvocationCompactionCommitted,
    InvocationCompactionFinished,
    InvocationCompactionProgress,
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
    RollbackSnapshotsChanged,
    SessionReady,
    SessionTransitionResult,
    SettingsReloaded,
    TodoListUpdated,
    ToolCompacted,
    TurnStarted,
    UnansweredInputDropped,
    UsageUpdate,
    UserInjectResult,
    Warning,
)
from chrys.foundation.hosted_tools import HostedToolStatus, normalize_hosted_tool_status
from chrys.foundation.i18n import DisplayBlock, MessageRef, msg
from chrys.foundation.i18n.formatting import format_message, sanitize_legacy_scalar
from chrys.foundation.models.ask_user import AskUserAnswer
from chrys.foundation.models.hook_confirmations import HookConfirmationAnswer
from chrys.foundation.text.draft_references import (
    DraftReference,
    ReferenceLabel,
    image_label_path,
    iter_reference_labels,
)
from chrys.foundation.tool_result_metadata import canonical_tool_result_status
from chrys.orchestration.engine.run.attachments import (
    image_mention_path_replacements,
    replace_image_mentions_with_paths,
)
from chrys.orchestration.engine.workspaces import WORKSPACE_REFERENCE_MISSING
from chrys.orchestration.workdir_migration import MIGRATION_NOTICE
from chrys.service.approval.policy import ApprovalMode
from chrys.service.mutations.types import FileHashDiff, recovery_notices
from chrys.service.profiles.models.schema import DEFAULT_MAX_CONTEXT_TOKENS
from chrys.service.state.store import StateStore

if TYPE_CHECKING:
    from chrys.app.tui.i18n import LocaleController
    from chrys.app.tui.screens.main.workspace_actions import MissingDirReason
    from chrys.foundation.models.invocations import InvocationOrigin

_IMAGE_ERROR_CODES = {"image_attachment_error", "vision_unsupported"}
_IMAGE_WARNING_CODES = {
    "image_attachment_error",
    "image_attachment_retry_unsupported",
    "image_attachment_while_running",
}
_SUBMIT_BLOCKING_WARNING_CODES = _IMAGE_WARNING_CODES | {"sub_agent_paused"}
_WORKING_DIR_MISSING_CODE = "working_dir_missing"
_SHORTCUT_UNAVAILABLE_CODE = "prompt_shortcut_unavailable"
_SUBMIT_BLOCKING_ERROR_CODES = _IMAGE_ERROR_CODES | {
    "hook_blocked",
    "not_ready",
    "prompt_admission_conflict",
    "plugin_build_stale",
    "plugin_route_unavailable",
    "retry_missing_user_anchor",
    _WORKING_DIR_MISSING_CODE,
    # A prompt shortcut's message: its commands failed, its shortcut is gone from this
    # working folder, or a turn started meanwhile; or the switch it asked for named
    # an agent or model that is gone.
    "prompt_shortcut_command_failed",
    _SHORTCUT_UNAVAILABLE_CODE,
    "prompt_shortcut_busy",
    "profile_not_found",
    "model_profile_not_found",
}
_REBUILD_REFUSED_PREFIX = "runtime_mutation_"
"""The engine's refusals of a rebuild it may not make now; inside a submit, only its switch makes one."""
_STALE_RUN_FILTERED_ERROR_CODES = {"executor_error", "retry_missing_user_anchor"}


_SOFT_AGENT_LOAD_OPERATIONS = {"switch", "settings_reload", "workspace_change", "model_switch"}

_APPROVAL_TITLE = msg("tui.approval.title", fallback="Approval")
_APPROVAL_MODE_CHANGED = msg("tui.approval.mode_changed", fallback="Approval mode: {mode}")
_WARNING_TITLE = msg("tui.warning.title", fallback="Warning")
_SESSION_RUNTIME_UNAVAILABLE = msg(
    "tui.session.runtime_unavailable",
    fallback="The session could not be opened because no agent runtime is available. Choose an agent and try again.",
)
_UNKNOWN_ERROR = msg("tui.error.unknown", fallback="Unknown error")
_RETRY_NOT_STARTED = msg("tui.retry.not_started", fallback="Retry not started")
_INJECTION_NOT_SENT = msg("tui.injection.not_sent", fallback="Message not sent")
_AGENT_FAILED_TO_LOAD = msg("tui.agent_load.failed", fallback="Agent failed to load.")
_NON_TURN_NOTIFICATION_ERROR_CODES = {
    "hook_blocked",
    "image_attachment_error",
    "no_state_store",
    "not_ready",
    "session_in_use",
    "vision_unsupported",
}
_SESSION_FORK_ERROR_PREFIX = "session_fork_"

logger = logging.getLogger(__name__)

_FINISH_SESSION_READY = msg("tui.agent_load.finish.session_ready", fallback="Session ready: {profile}")
_SESSION_IN_USE_MESSAGE = msg(
    "tui.main.session_in_use.message",
    fallback="Session Already Open\n\n{message}",
    multiline=True,
)
_HOSTED_WEB_TOOLS_OK = msg("tui.main.hosted_web_tools.ok", fallback="OK")
_IMAGE_NOT_ATTACHED = msg("tui.vision_unsupported.title.not_attached", fallback="Image Not Attached")


def _chat_sub_agent(origin: InvocationOrigin) -> bool:
    """A sub-agent with a card in the chat transcript: a workflow node's children have none."""
    return origin.kind == "sub_agent" and origin.root.kind != "workflow_node"


@dataclass(frozen=True, slots=True)
class _WarningDedupeKey:
    """Warning identity; membership failures also distinguish each session opening."""

    session_id: str | None
    code: str
    message: str
    session_generation: int = 0
    request_id: str = ""
    reason: str = ""


@dataclass(frozen=True, slots=True)
class BackendEventCallbacks:
    """Screen-owned effects required by backend event handlers."""

    set_agent_running: Callable[[bool], None]
    set_agent_loading: Callable[[bool], None]
    set_has_messages: Callable[[bool], None]
    set_profile_display: Callable[[str], None]
    set_active_model_profile_id: Callable[[str], None]
    set_creating_new_session: Callable[[bool], None]
    set_restoring_session: Callable[[bool], None]
    set_workspace_cwd: Callable[[str], None]
    refresh_git_branch: Callable[[], None]
    update_subtitle: Callable[[], None]
    update_toc: Callable[[], None]
    on_session_fork_error: Callable[[Error, str, NotificationSeverity], None]
    handle_approval_response: Callable[[ApprovalResponse], ApprovalResponseWorker | None]
    handle_ask_user_response: Callable[[str, tuple[AskUserAnswer, ...]], object]
    publish_hook_confirmation_answer: Callable[[str | None, str, HookConfirmationAnswer], object]
    question_inline_preferred: Callable[[], bool]
    approval_defer_while_judging: Callable[[], bool]
    approval_timeout_seconds: Callable[[], float]
    post_gc_message: Callable[[GcAbsorbRequested | GcReclaimRequested], object]
    debug: Callable[[str, str], None]
    refresh_model_indicator: Callable[[], None]
    refresh_notification_settings: Callable[[], None]
    refresh_trajectory_verify_commands: Callable[[], None]
    settings_reloaded: Callable[[], None]
    apply_delegation: Callable[[InvocationEvent], bool] = lambda _event: False
    has_paused_delegation: Callable[[], bool] = lambda: False
    can_open_dialog: Callable[[], bool] = lambda: True
    pending_changed: Callable[[], None] = lambda: None
    follow_manual_reload: Callable[[], None] = lambda: None
    accept_approval_update: Callable[[ApprovalModeUpdated], bool] = lambda _event: True
    route_session_error: Callable[[Error], bool] = lambda _event: False
    refresh_workspace: Callable[[], None] = lambda: None
    prompt_missing_working_dir: Callable[[MissingDirReason], None] = lambda _reason: None

    refresh_diff_preview: Callable[[bool], None] = lambda _reread: None
    refresh_rollback_targets: Callable[[], object] = lambda: None
    reset_rollback_request: Callable[[], None] = lambda: None


def _usage_source_debug_suffix(source_id: str, *, main_source_id: str) -> str:
    """Return a short source marker for non-main usage debug entries."""
    if not source_id or source_id == main_source_id:
        return ""
    short_source = source_id if len(source_id) <= 12 else f"{source_id[:6]}…{source_id[-4:]}"
    return f" source={short_source}"


def _metadata_hashes(value: object) -> FileHashDiff:
    """Read before/after hashes from event metadata."""
    if isinstance(value, FileHashDiff):
        return value
    if value is not None:
        logger.debug("dropping unexpected file_mutation_hashes payload: %r", value)
    return FileHashDiff(before=None, after=None)


def _chat_file_snapshot_payload(
    snapshot: object,
    hashes: FileHashDiff,
    state_store: StateStore | None,
    session_id: str,
    *,
    missing: object = None,
) -> FileSnapshotPayload | None:
    """Return the snapshot payload retained by chat widgets for a file tool."""
    if not isinstance(snapshot, tuple) or len(snapshot) != 2:
        return None
    before, after = snapshot
    if not isinstance(before, str) or not isinstance(after, str):
        return None
    if isinstance(missing, tuple) and len(missing) == 2 and (bool(missing[0]) or bool(missing[1])):
        return FileSnapshotRef(mutations_dir=None, before_hash=hashes.before, after_hash=hashes.after, missing=True)
    text_snapshot = (before, after)
    if not should_externalize_snapshot(text_snapshot):
        return text_snapshot
    if state_store is None or not session_id or (hashes.before is None and hashes.after is None):
        return text_snapshot
    try:
        from chrys.service.mutations.store import SnapshotStore

        mutations_dir = SnapshotStore(state_store.session_dir(session_id)).mutations_dir
    except Exception:
        return text_snapshot
    return FileSnapshotRef(mutations_dir=mutations_dir, before_hash=hashes.before, after_hash=hashes.after)


class BackendEventHandler:
    """Handles all EventBus backend → TUI event routing.

    Constructed once by the main-screen owner and receives a semantic host
    for shared state, dialog controllers, and presenter-mediated UI.
    """

    def __init__(
        self,
        *,
        state: MainScreenState,
        services: MainScreenServices,
        view: BackendEventView,
        callbacks: BackendEventCallbacks,
        runtime_info: RegistryRuntimeInfoProvider | None = None,
        live_diff: LiveDiffTracker | None = None,
        locale_controller: LocaleController | None = None,
    ) -> None:
        self._state = state
        self._services = services
        self._view = view
        self._callbacks = callbacks
        self._approval_revision = 0
        self._locale_controller = locale_controller
        self._dialog_gateway = UiGateway(
            view,
            UiGatewayCallbacks(
                debug=callbacks.debug,
                handle_approval_response=callbacks.handle_approval_response,
                publish_auto_fulfill_blocked=self._publish_auto_fulfill_blocked,
                publish_no_preview=self._publish_no_preview,
                handle_ask_user_response=callbacks.handle_ask_user_response,
                publish_hook_confirmation_answer=callbacks.publish_hook_confirmation_answer,
                question_inline_preferred=callbacks.question_inline_preferred,
                approval_defer_while_judging=callbacks.approval_defer_while_judging,
                set_agent_loading=self.set_agent_loading,
            ),
        )
        self._approval_controller = ApprovalQueueController(
            self._dialog_gateway,
            render_message=self._render_display,
            timeout_seconds=callbacks.approval_timeout_seconds,
            can_open=callbacks.can_open_dialog,
            changed=callbacks.pending_changed,
        )
        self._question_controller = QuestionQueueController(self._dialog_gateway, can_open=callbacks.can_open_dialog)
        self._hook_confirmations = HookConfirmationQueueController(
            self._dialog_gateway, can_open=callbacks.can_open_dialog, changed=callbacks.pending_changed
        )
        self._agent_load_controller = AgentLoadDialogController(self._dialog_gateway)
        self._image_compression_controller = ImageCompressionDialogController(self._dialog_gateway)
        self._presenter = MainScreenPresenter(view, state)
        self._runtime_info = runtime_info or RegistryRuntimeInfoProvider(services)
        self._live_diff = live_diff or LiveDiffTracker()
        self._seen_warnings: set[_WarningDedupeKey] = set()
        # Chat sub-agents paused for the user's Retry/Abort decision.
        self._paused_sub_agents: set[str] = set()
        self._sub_agent_answers = AnswerSegments()

    def attention_mark(self) -> AttentionMark:
        """Why the live run waits for the user: ``!`` a paused sub-agent, ``?`` an approval or question."""
        # Only chat sub-agents pause, and a cancel can end one without an event:
        # past its chat run, a pause no longer waits.
        if self.agent_running and (self._paused_sub_agents or self._callbacks.has_paused_delegation()):
            return RETRY_MARK
        if (
            self._approval_controller.awaiting_user
            or self._question_controller.awaiting_user
            or self._hook_confirmations.awaiting_user
        ):
            return QUESTION_MARK
        return ""

    def reset_chat_attention(self) -> None:
        """A new run starts with no paused sub-agent from the last one."""
        self._paused_sub_agents.clear()

    def sub_agent_decided(self, invocation_id: str) -> None:
        """The user chose Retry or Abort; a new failure pauses it again."""
        self._paused_sub_agents.discard(invocation_id)

    def inline_question_answered(self, request_id: str) -> None:
        self._question_controller.inline_answered(request_id)

    def _render_display(self, reference: MessageRef) -> str:
        controller = self._locale_controller
        return format_message(reference) if controller is None else render_str(controller.localizer, reference)

    def _render_display_with_hint(self, message: MessageRef, hint: MessageRef | None) -> str:
        """Render an error's display message and its hint in the current locale, joined as that locale joins them."""
        rendered = self._render_display(message)
        return with_display_hint(
            rendered, self._render_display(hint) if hint is not None else None, render=self._render_display
        )

    def _gateway(self) -> UiGateway:
        """Return the Textual dialog gateway."""
        return self._dialog_gateway

    def _ui(self) -> MainScreenPresenter:
        """Return the screen presenter."""
        return self._presenter

    def pending_origins(self) -> set[InvocationOrigin]:
        return self._approval().pending_origins() | self._hook_confirmations.pending_origins()

    def resume_dialogs(self) -> None:
        # Each queue rechecks the screen stack before showing a modal.
        if not self._approval().dialog_open:
            self._approval().show_next()
        if self._hook_confirmations.open_request is None:
            self._hook_confirmations.show_next()
        if not self._questions().dialog_open:
            self._questions().show_next()

    def _approval(self) -> ApprovalQueueController:
        return self._approval_controller

    def _questions(self) -> QuestionQueueController:
        return self._question_controller

    def _agent_load(self) -> AgentLoadDialogController:
        return self._agent_load_controller

    def _image_compression(self) -> ImageCompressionDialogController:
        return self._image_compression_controller

    def _predates_active_run(
        self,
        event: InvocationMessage
        | InvocationContentDelta
        | InvocationContentFinished
        | InvocationContentAbandoned
        | Error
        | UnansweredInputDropped
        | TurnStarted,
    ) -> bool:
        """Return whether *event* was sourced before the current UI run."""
        started_at = self._state.run.started_at
        return self._state.run.agent_running and started_at is not None and event.timestamp < started_at

    @property
    def state_store(self) -> StateStore | None:
        return self._services.state_store

    @property
    def agent_running(self) -> bool:
        return self._state.run.agent_running

    def set_agent_running(self, running: bool) -> None:
        self._state.run.agent_running = running
        self._callbacks.set_agent_running(running)

    @property
    def agent_loading(self) -> bool:
        return self._state.run.agent_loading

    def set_agent_loading(self, loading: bool) -> None:
        if not loading and self._state.session.load_owner is not None:
            self._state.session.load_owner = None
            self.restoring_session = False
        self._state.run.agent_loading = loading
        self._callbacks.set_agent_loading(loading)

    @property
    def has_messages(self) -> bool:
        return self._state.run.has_messages

    def set_has_messages(self, has_messages: bool) -> None:
        self._state.run.has_messages = has_messages
        self._callbacks.set_has_messages(has_messages)

    @property
    def profile(self) -> str:
        return self._state.runtime.profile

    @profile.setter
    def profile(self, value: str) -> None:
        self._state.runtime.profile = value
        self._callbacks.set_profile_display(value)

    @property
    def runtime_metadata(self) -> AgentRuntimeDetails:
        return self._state.runtime.details

    @runtime_metadata.setter
    def runtime_metadata(self, value: AgentRuntimeDetails) -> None:
        configured = enabled_hook_count(self._state.runtime.details)
        self._state.runtime.details = value
        # The Hooks tab's empty state says whether any hook is configured.
        if enabled_hook_count(value) != configured:
            self._ui().hook_runs_changed()

    @property
    def approval_mode(self) -> ApprovalMode:
        return self._state.runtime.approval_mode

    @approval_mode.setter
    def approval_mode(self, value: ApprovalMode) -> None:
        self._state.runtime.approval_mode = value

    @property
    def main_usage_source_id(self) -> str:
        return self._state.runtime.main_usage_source_id

    @main_usage_source_id.setter
    def main_usage_source_id(self, value: str) -> None:
        self._state.runtime.main_usage_source_id = value

    @property
    def creating_new_session(self) -> bool:
        return self._state.session.creating_new_session

    @creating_new_session.setter
    def creating_new_session(self, value: bool) -> None:
        self._state.session.creating_new_session = value
        self._callbacks.set_creating_new_session(value)

    @property
    def restoring_session(self) -> bool:
        return self._state.session.restoring_session

    @restoring_session.setter
    def restoring_session(self, value: bool) -> None:
        self._state.session.restoring_session = value
        self._callbacks.set_restoring_session(value)

    @property
    def last_usage_tokens(self) -> int:
        return self._state.usage.last_usage_tokens

    @last_usage_tokens.setter
    def last_usage_tokens(self, value: int) -> None:
        self._state.usage.last_usage_tokens = value

    @property
    def last_total_session_tokens(self) -> int:
        return self._state.usage.last_total_session_tokens

    @last_total_session_tokens.setter
    def last_total_session_tokens(self, value: int) -> None:
        self._state.usage.last_total_session_tokens = value

    @property
    def context_usage_state(self) -> ContextUsageState | None:
        return self._view.context_usage_state

    @property
    def chdir_current_cwd(self) -> str:
        return self._state.workspace_marker.current_cwd

    @chdir_current_cwd.setter
    def chdir_current_cwd(self, value: str) -> None:
        self._state.workspace.current_cwd = value
        self._state.workspace_marker.current_cwd = value
        self._callbacks.set_workspace_cwd(value)

    @property
    def chdir_original_cwd(self) -> str | None:
        return self._state.workspace_marker.original_cwd

    @chdir_original_cwd.setter
    def chdir_original_cwd(self, value: str | None) -> None:
        self._state.workspace_marker.original_cwd = value

    @property
    def in_pending_submit_publish(self) -> bool:
        return self._state.submit.in_publish()

    @property
    def pending_user_submit_text(self) -> str:
        return self._state.submit.text

    def defers_turn_event(
        self,
        event: InvocationMessage
        | InvocationContentDelta
        | InvocationContentFinished
        | InvocationContentAbandoned
        | Error,
    ) -> bool:
        """Whether *event* waits for the user bubble: it mounts, or earlier events are still replaying."""
        return self._state.render_gate.defers(event)

    def defer_agent_message(
        self,
        event: InvocationMessage | InvocationContentDelta | InvocationContentFinished | InvocationContentAbandoned,
    ) -> None:
        self._state.render_gate.defer(event)

    def defer_error(self, event: Error) -> None:
        self._state.render_gate.defer(event)

    def block_pending_user_submit(self) -> None:
        self._state.submit.block()

    def notify(
        self,
        message: StatusMessage,
        *,
        title: StatusMessage,
        severity: NotificationSeverity = "information",
        timeout: float | None = 3,
    ) -> None:
        self._view.notify(message, title=title, severity=severity, timeout=timeout)

    def push_screen(self, screen: object, callback: object | None = None) -> object:
        return self._view.push_screen(screen, callback)

    def update_subtitle(self) -> None:
        self._callbacks.update_subtitle()

    def refresh_git_branch(self) -> None:
        self._callbacks.refresh_git_branch()

    def update_toc(self) -> None:
        self._callbacks.update_toc()

    def on_session_fork_error(self, event: Error, *, message: str, severity: NotificationSeverity) -> None:
        self._callbacks.on_session_fork_error(event, message, severity)

    def debug(self, key: str, message: str = "") -> None:
        self._callbacks.debug(key, message)

    @property
    def _approval_queue(self):
        return self._approval().queue

    @_approval_queue.setter
    def _approval_queue(self, value) -> None:
        self._approval().queue = value

    @property
    def _approval_request_lock(self):
        return self._approval().request_lock

    @_approval_request_lock.setter
    def _approval_request_lock(self, value) -> None:
        self._approval().request_lock = value

    @property
    def _approval_dialog_open(self) -> bool:
        return self._approval().dialog_open

    @_approval_dialog_open.setter
    def _approval_dialog_open(self, value: bool) -> None:
        self._approval().dialog_open = value

    @property
    def _approval_bodies(self) -> dict[str, object]:
        return self._approval().bodies

    @_approval_bodies.setter
    def _approval_bodies(self, value: dict[str, object]) -> None:
        self._approval().bodies = value

    @property
    def _open_approval_dialogs(self) -> dict[str, ApprovalDialogHandle]:
        return self._approval().open_dialogs

    @_open_approval_dialogs.setter
    def _open_approval_dialogs(self, value: dict[str, ApprovalDialogHandle]) -> None:
        self._approval().open_dialogs = value

    @property
    def _pending_verdicts(self) -> dict[str, ApprovalReviewed]:
        return self._approval().pending_verdicts

    @_pending_verdicts.setter
    def _pending_verdicts(self, value: dict[str, ApprovalReviewed]) -> None:
        self._approval().pending_verdicts = value

    @property
    def _dismissed_approval_requests(self) -> set[str]:
        return self._approval().dismissed_requests

    @_dismissed_approval_requests.setter
    def _dismissed_approval_requests(self, value: set[str]) -> None:
        self._approval().dismissed_requests = value

    @property
    def _reviewed_dismissed_approval_requests(self) -> set[str]:
        return self._approval().reviewed_dismissed_requests

    @_reviewed_dismissed_approval_requests.setter
    def _reviewed_dismissed_approval_requests(self, value: set[str]) -> None:
        self._approval().reviewed_dismissed_requests = value

    @property
    def _question_queue(self):
        return self._questions().queue

    @_question_queue.setter
    def _question_queue(self, value) -> None:
        self._questions().queue = value

    @property
    def _question_dialog_open(self) -> bool:
        return self._questions().dialog_open

    @_question_dialog_open.setter
    def _question_dialog_open(self, value: bool) -> None:
        self._questions().dialog_open = value

    @property
    def _open_question_dialogs(self) -> dict[str, QuestionDialogHandle]:
        return self._questions().open_dialogs

    @_open_question_dialogs.setter
    def _open_question_dialogs(self, value: dict[str, QuestionDialogHandle]) -> None:
        self._questions().open_dialogs = value

    @property
    def _inline_question_call_ids(self) -> dict[str, str]:
        return self._questions().inline_call_ids

    @_inline_question_call_ids.setter
    def _inline_question_call_ids(self, value: dict[str, str]) -> None:
        self._questions().inline_call_ids = value

    @property
    def _inline_question_request_ids(self) -> dict[str, str]:
        return self._questions().inline_request_ids

    @_inline_question_request_ids.setter
    def _inline_question_request_ids(self, value: dict[str, str]) -> None:
        self._questions().inline_request_ids = value

    @property
    def _question_drafts(self) -> dict[str, PromptDraft]:
        return self._questions().drafts

    @_question_drafts.setter
    def _question_drafts(self, value: dict[str, PromptDraft]) -> None:
        self._questions().drafts = value

    @property
    def _agent_load_dialog(self):
        return self._agent_load().dialog

    @_agent_load_dialog.setter
    def _agent_load_dialog(self, value) -> None:
        self._agent_load().dialog = value

    @property
    def _agent_load_status_snapshot(self) -> dict | None:
        return self._agent_load().status_snapshot

    @_agent_load_status_snapshot.setter
    def _agent_load_status_snapshot(self, value: dict | None) -> None:
        self._agent_load().status_snapshot = value

    @property
    def _image_compression_dialog(self):
        return self._image_compression().dialog

    @_image_compression_dialog.setter
    def _image_compression_dialog(self, value) -> None:
        self._image_compression().dialog = value

    # -------------------------------------------------------------- #
    # Helpers
    # -------------------------------------------------------------- #

    @staticmethod
    def _extract_error_detail(raw: str) -> str:
        """Extract a readable error message from an API error string.

        API errors look like: ``Error code: 400 - {'error': {'message': '...'}}``
        This extracts the inner ``message`` field for the chat panel while
        keeping the error code prefix.
        """
        idx = raw.find("- {")
        if idx < 0:
            return raw
        prefix = raw[:idx].strip()
        payload = raw[idx + 2 :].strip()
        try:
            data = json.loads(payload.replace("'", '"'))
            # Anthropic / OpenAI style: {'error': {'message': '...'}}
            inner = data.get("error", data)
            if isinstance(inner, dict):
                detail = inner.get("message", "")
                if detail:
                    return f"{prefix}\n{detail}"
        except json.JSONDecodeError, TypeError, AttributeError:
            pass
        return raw

    def _fallback_error_message(self, code: str) -> str:
        """Return a readable fallback when an error event has no message."""
        label = code.replace("_", " ").strip()
        return label.capitalize() if label else self._render_display(_UNKNOWN_ERROR.bind())

    def _notify(self, event: NotificationEvent) -> None:
        """Send a background desktop notification through the active app service."""
        self._view.notify_event(event)

    async def _publish_auto_fulfill_blocked(self, event: ApprovalReviewed) -> None:
        await self._services.bus.publish(
            ApprovalAutoFulfillBlocked(request_id=event.request_id, session_id=event.session_id)
        )

    async def _publish_no_preview(self, event: ApprovalRequest) -> None:
        await self._services.bus.publish(
            ApprovalResponse(request_id=event.request_id, session_id=event.session_id, approved=False, no_preview=True)
        )

    def format_tool_info(
        self,
        tool_names: list[str],
        skill_names: list[str],
        *,
        memory_files: list[str] | None = None,
        runtime_details: AgentRuntimeDetails | None = None,
    ) -> StatusTrail:
        """Build trail text for tool/skill/hook/file counts.

        ``memory_files`` are auto-loaded reference file display paths from
        :class:`chrys.foundation.events.types.SessionReady` / ``ProfileSwitched``.
        Counted into the trail when non-empty. Detailed metadata is shown in
        the runtime details modal, so the tooltip is only a click hint.
        """
        return self._runtime_info.format_tool_info(
            tool_names,
            skill_names,
            memory_files=memory_files,
            runtime_details=runtime_details,
        )

    def get_profile_description(self, profile_name: str) -> str:
        """Look up a profile's description from the registry."""
        return self._runtime_info.get_profile_description(profile_name)

    @staticmethod
    def _load_title(operation: str) -> StatusMessage:
        return AgentLoadDialogController.load_title(operation)

    @staticmethod
    def _format_load_count(current: int, total: int, failed: int = 0) -> str:
        return AgentLoadDialogController.format_load_count(current, total, failed)

    async def _show_agent_load_dialog(
        self,
        *,
        title: str,
        subtitle: str,
        session_id: str | None,
        initial_message: str,
        initial_phase: str = "",
        update_clipboard_dir: bool = True,
    ) -> None:
        await self._agent_load().show_dialog(
            title=title,
            subtitle=subtitle,
            session_id=session_id,
            initial_message=initial_message,
            initial_phase=initial_phase,
            update_clipboard_dir=update_clipboard_dir,
        )

    async def begin_session_restore_load(self, session_id: str) -> None:
        """Open the restore modal before backend session ownership checks run.

        An empty *session_id* opens the modal for a pending latest-session
        lookup (blank subtitle); a later call with the resolved id reuses the
        same dialog and fills the subtitle in.
        """
        from chrys.foundation.util.session_ids import session_short_id

        await self._agent_load().begin_session_restore_load(session_id, session_short_id(session_id))

    def cancel_agent_load(self) -> None:
        """Dismiss any active agent-load UI without showing a load result."""
        self._agent_load().cancel()

    # -------------------------------------------------------------- #
    # EventBus callbacks
    # -------------------------------------------------------------- #

    async def on_agent_load_started(self, event: AgentLoadStarted) -> None:
        if event.operation != "restore":
            if self._state.session.load_owner is not None:
                self.restoring_session = False
            if (
                event.operation in {"new_session", "reset", "workspace_change"}
                and self._state.session.foreground_transition is not None
            ):
                self._state.session.load_owner = self._state.session.foreground_transition
            else:
                # The backend now owns the dialog, which it may reuse in place.
                self._state.session.load_owner = object()
        elif self._state.session.load_owner is None or not self._state.session.restoring_session:
            self._state.session.load_owner = self._state.session.foreground_transition or object()
        if event.operation not in _SOFT_AGENT_LOAD_OPERATIONS:
            # Fail-closed for guard/picker reads, but don't repaint the tag
            # yet: that flashes the select label between the old and new
            # model names on every restore/new-session load. The terminal
            # confirmation event repaints on success and AgentLoadFailed
            # repaints the unconfirmed action state on failure.
            self._state.runtime.details_confirmed = False
        self._state.session.clipboard_dir_dirty = True
        await self._agent_load().on_started(event)

    async def on_agent_load_progress(self, event: AgentLoadProgress) -> None:
        await self._agent_load().on_progress(event)

    async def on_agent_load_finished(self, event: AgentLoadFinished) -> None:
        self._agent_load().on_finished(event)
        self._callbacks.post_gc_message(GcReclaimRequested(GcReclaimReason.AGENT_REBUILT, prompt=False))

    def update_session_history_progress(self, current: int, total: int) -> None:
        """Forward mounted transcript counts to the active restore dialog."""
        self._agent_load().update_session_history_progress(current, total)

    def finish_agent_load(self, message: StatusMessage = "") -> None:
        """Dismiss any active agent-load UI and unlock the main input."""
        self._agent_load().finish(message)

    async def on_agent_load_failed(self, event: AgentLoadFailed) -> None:
        s = self
        label = event.display_name or event.agent_profile
        if label and not (event.operation in _SOFT_AGENT_LOAD_OPERATIONS and self._state.runtime.details_confirmed):
            s.profile = label
            with contextlib.suppress(Exception):
                s.update_subtitle()

        if not event.report_error:
            self.cancel_agent_load()
        elif event.display_message is None:
            self._agent_load().on_failed(event)
        else:
            self._agent_load().on_failed(
                event,
                display=self._render_display_with_hint(event.display_message, event.display_hint),
                summary=self._render_display(event.display_message),
            )
        self._callbacks.refresh_model_indicator()
        if event.operation != "startup":
            self._callbacks.post_gc_message(GcReclaimRequested(GcReclaimReason.AGENT_REBUILD_FAILED, prompt=False))

    async def on_image_attachment_compression_started(self, event: ImageAttachmentCompressionStarted) -> None:
        """Show a loading-only modal while oversized images are prepared."""
        await self._image_compression().on_started(event)

    async def on_image_attachment_compression_finished(self, event: ImageAttachmentCompressionFinished) -> None:
        """Dismiss the image-compression modal after preparation finishes."""
        await self._image_compression().on_finished(event)

    async def _reset_chat_for_session_change(
        self, session_id: str | None, *, max_context_tokens: int | None = None
    ) -> None:
        ui = self._ui()
        self.set_has_messages(False)
        self.last_usage_tokens = 0
        self.last_total_session_tokens = 0
        self.chdir_original_cwd = None
        ui.clear_todos()
        ui.set_input_retry_mode(False)
        ui.set_context_usage_state(
            ContextUsageState.with_window(
                used_tokens=0, max_context_tokens=max_context_tokens or DEFAULT_MAX_CONTEXT_TOKENS
            )
            if max_context_tokens is not None
            else None
        )
        await ui.clear_chat()
        self.update_toc()
        with contextlib.suppress(Exception):
            ui.reset_context_usage(max_context_tokens or 0)
        if session_id is not None:
            ui.set_chat_session_id(session_id)
        ui.reset_session_title_state()

    async def on_session_ready(self, event: SessionReady) -> None:
        s = self
        ui = self._ui()
        session_changed = (event.session_id or "") != s.main_usage_source_id
        workspace_transition = event.workspace is not None or self._state.workspace.workspace_id is not None

        session_dirs_changed = self._services.apply_workspace(self._state.workspace, event)
        if session_changed:
            self._state.runtime.pending_agent_edit = None
            # The list was the previous session's: its commands ended with it.
            self._state.runtime.background_tasks = None
        s.main_usage_source_id = event.session_id or ""
        self._show_background_tasks()
        # The previous session's hook runs ended with its manager; a snapshot
        # this session sent before it became current shows now.
        if self._state.runtime.hook_snapshots:
            self._state.runtime.keep_hook_snapshot_of(s.main_usage_source_id)
            self.refresh_hook_indicator()
        s.profile = event.display_name or event.agent_profile
        self._state.runtime.profile_name = event.agent_profile
        s.runtime_metadata = event.runtime_details
        self._state.runtime.details_confirmed = True
        if event.runtime_details.model.selection_source == "active":
            self._callbacks.set_active_model_profile_id(event.runtime_details.model.profile_id)
        self._callbacks.refresh_model_indicator()
        s.update_subtitle()
        ui.set_chat_profile(s.profile)
        ui.set_chat_tool_kinds(event.tool_kinds)
        desc = self.get_profile_description(event.agent_profile)
        ui.set_status_profile(s.profile, description=desc)
        self._state.session.clipboard_dir_dirty = False
        ui.set_input_clipboard_dir(event.session_id)
        trail = self.format_tool_info(
            event.tool_names,
            event.skill_names,
            memory_files=event.memory_files,
            runtime_details=event.runtime_details,
        )
        ui.set_tool_info(trail)
        # During a restore, _on_session_restored handles the chat panel
        # Outside a restore, a different session's chat is stale once another session is ready.
        if s.creating_new_session or (
            session_changed and not s.restoring_session and ui.chat_session_id() not in ("", event.session_id)
        ):
            from chrys.foundation.platform import safe_getcwd

            s.creating_new_session = False
            cwd = event.primary_cwd or safe_getcwd()
            previous_cwd = s.chdir_current_cwd
            s.chdir_current_cwd = cwd
            ui.set_terminal_title_for_cwd(cwd)
            if workspace_transition and previous_cwd and previous_cwd != cwd and os.path.isdir(cwd):
                await ui.change_shell_directory(cwd)
            ui.set_input_paste_cwd(cwd)
            await self._reset_chat_for_session_change(event.session_id, max_context_tokens=event.max_context_tokens)
            ui.set_chat_workspace_cwd(cwd)
            ui.update_welcome(profile=s.profile, cwd=cwd)
            ui.clear_status()
        elif not s.restoring_session:
            from chrys.foundation.platform import safe_getcwd

            cwd = event.primary_cwd or safe_getcwd()
            previous_cwd = s.chdir_current_cwd
            s.chdir_current_cwd = cwd
            if workspace_transition and session_changed and previous_cwd and previous_cwd != cwd and os.path.isdir(cwd):
                await ui.change_shell_directory(cwd)
            ui.set_chat_workspace_cwd(cwd)
            ui.set_input_paste_cwd(cwd)
            ui.update_welcome(profile=s.profile, cwd=cwd)
            if event.session_id:
                ui.set_chat_session_id(event.session_id)
            ui.clear_status()
        # Always propagate max_context_tokens so the Context panel shows the
        # correct ceiling from the moment the session starts (before any LLM call).
        if event.max_context_tokens:
            current_context_usage = s.context_usage_state
            if current_context_usage is None or current_context_usage.max_context_tokens != event.max_context_tokens:
                ui.set_context_usage_state(
                    ContextUsageState.with_window(
                        used_tokens=current_context_usage.used_tokens if current_context_usage else s.last_usage_tokens,
                        max_context_tokens=event.max_context_tokens,
                        total_session_tokens=(
                            current_context_usage.total_session_tokens
                            if current_context_usage
                            else s.last_total_session_tokens
                        ),
                        total_session_input_tokens=(
                            current_context_usage.total_session_input_tokens if current_context_usage else 0
                        ),
                        total_session_output_tokens=(
                            current_context_usage.total_session_output_tokens if current_context_usage else 0
                        ),
                        total_session_cache_hit_tokens=(
                            current_context_usage.total_session_cache_hit_tokens if current_context_usage else None
                        ),
                    )
                )
        if event.sub_agent_tool_names:
            from chrys.app.tui.widgets.chat.renderers.sub_agent import SubAgentToolCall
            from chrys.app.tui.widgets.chat.tool_renderers import register_kind_renderer
            from chrys.foundation.tool_kinds import KIND_SUB_AGENT

            register_kind_renderer(KIND_SUB_AGENT, SubAgentToolCall)
        from chrys.foundation.util.session_ids import session_short_id

        # Backend-confirmed workspace roots: record them in the MRU as a
        # detached background task (never inline — publish awaits handlers).
        if not workspace_transition or session_changed or session_dirs_changed:
            schedule_workspace_mru_touches(
                [event.primary_cwd, *event.working_dirs],
                max_entries=self._services.workspace_mru_max_entries,
                session_id=event.session_id or "",
                used_at=event.timestamp,
            )
        self._callbacks.refresh_workspace()
        self._callbacks.refresh_diff_preview(True)
        s.debug("SessionReady", f"{event.agent_profile} [{session_short_id(event.session_id or '')}]")
        if not s.restoring_session:
            self.finish_agent_load(_FINISH_SESSION_READY.bind(profile=s.profile))
            self._callbacks.post_gc_message(GcReclaimRequested(GcReclaimReason.SESSION_READY, prompt=True))

    async def on_settings_reloaded(self, event: SettingsReloaded) -> None:
        """Route the LIVE tier: re-project what a reload only installed.

        A reload replaces the settings in the shared handle, but a LIVE field
        whose consumer holds a projection — the notification service's view,
        the dashboard's verify-commands word list — stays on the old values
        until someone projects again. RELOAD fields need nothing here (the
        rebuild re-read them), and RESTART fields were held back by the
        reload's own routing.

        A manual reload also follows the theme, locale and keymap, which an
        ordinary one leaves as the launch set them. First, so its report reads
        in the locale it just put in force.
        """
        if event.manual:
            self._callbacks.follow_manual_reload()
        self._callbacks.refresh_notification_settings()
        self._callbacks.refresh_trajectory_verify_commands()
        # The Settings panel projects written-but-not-yet-live values; a
        # reload is when the live values catch up (or an unrelated reload
        # arrives), so it re-reads and, for its own reload, takes the ack.
        self._callbacks.settings_reloaded()
        for line in event.report:
            self.notify(line, title=SETTINGS_TITLE.bind(), timeout=6)

    async def on_agent_runtime_updated(self, event: AgentRuntimeUpdated) -> None:
        """Refresh runtime details and the persistent status-bar counts."""
        s = self

        s.runtime_metadata = event.runtime_details
        self._state.runtime.details_confirmed = True
        self._callbacks.refresh_model_indicator()
        trail = self.format_tool_info(
            event.tool_names,
            event.skill_names,
            memory_files=event.memory_files,
            runtime_details=event.runtime_details,
        )
        self._ui().set_tool_info(trail)

    async def on_unanswered_input_dropped(self, event: UnansweredInputDropped) -> None:
        """Apply cleanup only after the accepted opener has mounted."""
        await self.apply_turn_event(event)

    async def on_turn_started(self, event: TurnStarted) -> None:
        """Use the backend's index and item for a fresh opener; a retry keeps its opener and names its guidance."""
        await self.apply_turn_event(event)

    async def apply_turn_event(self, event: UnansweredInputDropped | TurnStarted) -> None:
        """Filter and apply a live or deferred turn fact through the same render gate."""
        if self._predates_active_run(event) or (event.session_id or "") != self._ui().chat_session_id():
            return
        if self._state.render_gate.defers(event):
            self._state.render_gate.defer(event)
            return
        if isinstance(event, UnansweredInputDropped):
            await self._ui().apply_fresh_turn_cleanup(
                retired_previous_turn=event.retired_previous_turn, removed_item_ids=event.removed_item_ids
            )
        elif event.is_retry:
            self._settle_retry_note(event.note_message_id, event.opening_item_id)
            if self.agent_running:
                await self._ui().clear_settled_status()
        else:
            self._ui().apply_turn_started(event.turn_number, opening_item_id=event.opening_item_id)

    def _settle_retry_note(self, note_id: str | None, opening_id: str | None) -> None:
        """Commit an accepted note to input history, or hand its draft back without unlocking newer input."""
        pending = self._state.run.pending_retry_note
        if pending is not None and pending[0] == note_id:
            self._state.run.pending_retry_note = None
            if opening_id is None:
                self._view.restore_input_draft(pending[1])
            else:
                text = pending[1].sent_text()
                self._ui().set_terminal_title_for_user_message(text)
                self._view.add_input_history(text, session_id=self._ui().chat_session_id() or None)
        self._ui().apply_retry_started(note_id, opening_id)

    async def on_agent_thinking(self, _event: AgentThinking) -> None:
        s = self
        if not s.agent_running:
            return

        self._ui().show_status(STATUS_THINKING.bind(), unless_resuming=True)
        s.debug("AgentThinking")

    async def on_rollback_snapshots_changed(self, event: RollbackSnapshotsChanged) -> None:
        """Refresh only the current session's retained rollback targets."""
        if (event.session_id or "") != self._ui().chat_session_id():
            return
        self._callbacks.refresh_rollback_targets()

    def _admits_turn_render(
        self,
        event: InvocationMessage | InvocationContentDelta | InvocationContentFinished | InvocationContentAbandoned,
        name: str,
    ) -> bool:
        """Whether a main-turn output event renders now; one that arrives while the user bubble mounts is deferred."""
        if self._predates_active_run(event):
            self.debug(name, "ignored stale prior-run event")
            return False
        if isinstance(event, InvocationMessage) and self.agent_running:
            # A final reply ends the interrupt window even while its rendering is deferred.
            run = self._state.run
            run.final_reply_generation = run.generation
        if self.defers_turn_event(event):
            self.defer_agent_message(event)
            return False
        return self.agent_running

    async def on_agent_content(
        self, event: InvocationContentDelta | InvocationContentFinished | InvocationContentAbandoned
    ) -> None:
        """Stream the turn's answer and thinking text; thinking whose response a retry gave up goes from view."""
        if isinstance(event, InvocationContentAbandoned):
            if event.origin.kind == "turn" and self._admits_turn_render(event, "InvocationContentAbandoned"):
                await self._ui().abandon_thinking(event.segment_ids)
            return
        if event.origin.kind == "sub_agent":
            await self.on_sub_agent_content(event)
            return
        if event.origin.kind != "turn" or not self._admits_turn_render(event, type(event).__name__):
            return
        ui = self._ui()
        if isinstance(event, InvocationContentFinished):
            if event.channel == "answer":
                ui.finish_answer_segment(event.segment_id, completed=event.status == "completed")
            else:
                ui.finish_thinking_segment(event.segment_id)
        elif event.channel == "answer":
            ui.note_output_text(event.text)
            ui.show_status(STATUS_STREAMING.bind(), unless_resuming=not event.text.strip())
            await ui.add_answer_delta(event.segment_id, event.text)
        else:
            ui.note_output_text(event.text)
            ui.show_status(STATUS_THINKING.bind(), unless_resuming=not event.text.strip())
            await ui.add_thinking_delta(event.segment_id, event.channel, event.text)

    async def on_agent_message(self, event: InvocationMessage) -> None:
        """Complete the turn: its answer already streamed, so this only finalizes it."""
        if event.origin.kind != "turn" or not event.is_final:
            return
        s = self
        if not self._admits_turn_render(event, "InvocationMessage"):
            return

        ui = self._ui()
        was_live = s.agent_running
        terminal_generation = self._state.run.generation
        terminal_request = GcAbsorbRequested(GcAbsorbReason.TURN_TERMINAL, terminal_boundary=True)
        terminal_owned = False
        try:
            ui.flash_turn_complete()
            await ui.add_agent_message(
                event.text,
                structured_output_completed=event.structured_output_completed,
                answer_segment_id=event.segment_id,
                created_at=event.timestamp,
                # Sent, Continue or Retry: the backend keeps this instant on the turn, for replay to time it alike.
                turn_started_at=self._state.run.started_at,
            )
        finally:
            if self._state.run.generation == terminal_generation and s.agent_running:
                ui.mark_terminal_title_completed()
                s.set_agent_running(False)
                terminal_owned = True
        if not terminal_owned:
            s.debug("InvocationMessage", "ignored stale terminal completion")
            return
        self._callbacks.post_gc_message(terminal_request)
        if was_live:
            self._notify(NotificationEvent.TURN_COMPLETE)
        s.debug("InvocationMessage", f"({len(event.text)} chars)")

    async def on_injection_outcome(self, event: UserInjectResult) -> None:
        s = self
        ui = self._ui()

        # Only the tracked pending injection may touch the input bar. A result
        # for an id the user already cancelled (or replaced with a new submit)
        # must not clear or unlock text they are editing; id-less results come
        # from frontends without pending tracking and keep legacy behavior.
        pending = self._state.pending_injection
        owns_input = event.injection_id is None or pending.matches(event.injection_id)

        if event.consumed:
            try:
                # Show it even when cancelled-too-late: the model did see this
                # text. The tab first, before any await, so it cannot overwrite
                # a turn result that lands meanwhile.
                if s.agent_running:
                    ui.set_terminal_title_for_user_message(event.text)
                await ui.add_user_injection(event.text, created_at=event.created_at, item_id=event.item_id)
                s.update_toc()
                s.debug("UserInjectResult", "consumed" if owns_input else "consumed (stale id)")
            finally:
                # Mounting the bubble yields: Cancel or a new queue may have changed ownership meanwhile.
                if owns_input and (event.injection_id is None or pending.matches(event.injection_id)):
                    pending.clear()
                    ui.unlock_input_after_consumed_injection()
        elif owns_input:
            pending.clear()
            ui.unlock_input_after_abandoned_injection()
            s.debug("UserInjectResult", "abandoned (text preserved)")
        else:
            s.debug("UserInjectResult", "abandoned (stale id, ignored)")

    async def on_tool_start(self, event: InvocationToolCallStart) -> None:
        if event.origin.kind == "sub_agent":
            await self.on_sub_agent_tool_start(event)
            return
        if event.origin.kind != "turn":
            return
        s = self
        if not s.agent_running:
            return
        ui = self._ui()
        ui.start_tool_status(event.tool_name)
        args_json = json.dumps(event.args, ensure_ascii=False) if event.args else ""
        provider_status = normalize_hosted_tool_status(event.provider_status)
        canonical_status = (
            provider_status.value
            if event.provider_hosted and provider_status in {HostedToolStatus.PENDING, HostedToolStatus.RUNNING}
            else "running"
        )
        await ui.add_tool_start(
            event.call_id,
            event.tool_name,
            event.tool_kind,
            args_json,
            args=event.args,
            provider_hosted=event.provider_hosted,
            hosted_family=event.hosted_family,
            provider=event.provider,
            provider_item_type=event.provider_item_type,
            provider_status=event.provider_status,
            provider_call_id=event.provider_call_id,
            canonical_status=canonical_status,
        )
        self._live_diff.record_tool_start(
            event.call_id, event.tool_name, event.args, workspace_cwd=self._state.workspace.current_cwd
        )
        s.debug("InvocationToolCallStart", f"{event.tool_name}")

    async def on_tool_progress(self, event: InvocationToolCallProgress) -> None:
        if event.origin.kind == "sub_agent":
            await self.on_sub_agent_tool_progress(event)
            return
        if event.origin.kind != "turn":
            return
        s = self
        if not s.agent_running:
            return
        self._ui().update_tool_progress(
            event.call_id,
            event.lines,
            image_contents=event.image_contents,
            snapshot_metadata=event.snapshot_metadata,
            provider_status=event.provider_status,
        )

    async def on_tool_args_updated(self, event: InvocationToolCallArgsUpdated) -> None:
        if event.origin.kind == "sub_agent":
            await self.on_sub_agent_tool_args_updated(event)
            return
        if event.origin.kind != "turn":
            return
        s = self
        if not s.agent_running:
            return
        self._ui().update_tool_args(event.call_id, event.args)
        s.debug("InvocationToolCallArgsUpdated", f"{event.tool_name}")

    async def on_tool_status_updated(self, event: InvocationToolCallStatusUpdated) -> None:
        if event.origin.kind == "sub_agent":
            await self.on_sub_agent_tool_status_updated(event)
            return
        if event.origin.kind != "turn":
            return
        s = self
        if not s.agent_running:
            return
        self._ui().update_tool_status(
            event.call_id,
            event.status,
            provider_status=event.provider_status,
            metadata=event.metadata,
        )
        s.debug("ToolCallStatusUpdated", f"{event.tool_name}: {event.status}")

    async def on_tool_result(self, event: InvocationToolCallResult) -> None:
        if event.origin.kind == "sub_agent":
            await self.on_sub_agent_tool_result(event)
            return
        if event.origin.kind != "turn":
            return
        s = self
        if not s.agent_running:
            return
        ui = self._ui()
        file_snapshot = event.metadata.get("file_snapshot")
        hashes = _metadata_hashes(event.metadata.get("file_mutation_hashes"))
        chat_file_snapshot = _chat_file_snapshot_payload(
            file_snapshot,
            hashes,
            s.state_store,
            ui.chat_session_id(),
            missing=event.metadata.get("file_snapshot_missing"),
        )
        approval = event.metadata.get("approval")
        canonical_status = canonical_tool_result_status(event.provider_status, event.metadata)
        await ui.add_tool_result(
            event.call_id,
            event.tool_name,
            event.result or "",
            event.duration_ms,
            image_contents=event.image_contents,
            file_snapshot=chat_file_snapshot,
            approval=approval,
            metadata=event.metadata,
            artifacts=event.artifacts,
            provider_status=event.provider_status,
            canonical_status=canonical_status,
        )
        self._questions().finish_inline_for_tool_result(event.call_id)
        if self._live_diff.record_tool_result(event):
            self._callbacks.refresh_diff_preview(False)
        s.refresh_git_branch()
        ui.show_status(STATUS_THINKING.bind(), unless_resuming=True)
        from chrys.app.tui.widgets.chat.tool_call import fmt_duration

        s.debug("InvocationToolCallResult", f"{event.tool_name} ({fmt_duration(event.duration_ms)})")

    async def on_delegation_settled(self, event: InvocationSettled) -> None:
        if _chat_sub_agent(event.origin):
            self._callbacks.apply_delegation(event)

    async def on_delegations_drained(self, event: InvocationDelegationsDrained) -> None:
        if event.origin.kind == "turn":
            self._callbacks.apply_delegation(event)

    async def on_delegation_reminder(self, event: InvocationDelegationReminder) -> None:
        from chrys.app.tui.widgets.chat.delegations import delegation_reminder
        from chrys.foundation.models.turns import sub_agent_reminder_id

        if event.origin.kind == "turn" and event.origin.session_id == self._ui().chat_session_id():
            message = self._render_display(delegation_reminder(event.running, event.paused))
            await self._ui().add_system(message, key=sub_agent_reminder_id(event.item_id))

    async def on_sub_agent_invocation_start(self, event: InvocationStarted) -> None:
        """Link the just-started invocation to its mounted widget.

        Fires before the sub-agent's first LLM call so the widget lookup
        by ``invocation_id`` works for every subsequent event — including
        ``InvocationRetryAttempt`` banners that would otherwise be dropped
        when the first LLM call hits transient errors.
        """
        if not _chat_sub_agent(event.origin):
            return
        if event.asynchronous:
            self._callbacks.apply_delegation(event)
            return
        s = self
        if not s.agent_running:
            return

        self._ui().link_sub_agent_invocation(
            event.parent_call_id,
            event.origin.invocation_id,
            event.agent_name,
            event.sub_agent_log_file,
            tool_name=event.tool_name,
        )

    async def on_sub_agent_content(self, event: InvocationContentDelta | InvocationContentFinished) -> None:
        """Show a sub-agent's answer in its nested transcript, each segment whole once it ends."""
        if not _chat_sub_agent(event.origin):
            return
        # Taken even once the run stopped: a cancelled child still ends its segment, which releases its text.
        answer = self._sub_agent_answers.take(event)
        if answer is not None and self.agent_running:
            self._ui().add_sub_agent_answer(
                event.agent_name, event.origin.invocation_id, answer.segment_id, answer.text
            )

    async def on_sub_agent_tool_start(self, event: InvocationToolCallStart) -> None:
        if not _chat_sub_agent(event.origin):
            return
        s = self
        if not s.agent_running:
            return

        await self._ui().add_sub_agent_tool_start(
            event.agent_name,
            event.origin.invocation_id,
            event.tool_name,
            event.args,
            event.call_id,
            tool_kind=event.tool_kind,
            provider_hosted=event.provider_hosted,
            hosted_family=event.hosted_family,
            provider=event.provider,
            provider_item_type=event.provider_item_type,
            provider_status=event.provider_status,
            provider_call_id=event.provider_call_id,
        )
        self._live_diff.record_tool_start(
            event.call_id, event.tool_name, event.args, workspace_cwd=self._state.workspace.current_cwd
        )

    async def on_sub_agent_tool_result(self, event: InvocationToolCallResult) -> None:
        if not _chat_sub_agent(event.origin):
            return
        s = self
        if not s.agent_running:
            return

        approval = event.metadata.get("approval")
        canonical_status = canonical_tool_result_status(event.provider_status, event.metadata)
        self._ui().complete_sub_agent_tool(
            event.agent_name,
            event.origin.invocation_id,
            event.call_id,
            event.result or "",
            event.duration_ms,
            image_contents=event.image_contents,
            artifacts=event.artifacts,
            approval=approval,
            metadata=event.metadata,
            provider_status=event.provider_status,
            canonical_status=canonical_status,
        )
        if self._live_diff.record_tool_result(event):
            self._callbacks.refresh_diff_preview(False)
        s.refresh_git_branch()

    async def on_sub_agent_tool_args_updated(self, event: InvocationToolCallArgsUpdated) -> None:
        if not _chat_sub_agent(event.origin):
            return
        if not self.agent_running:
            return
        self._ui().update_sub_agent_tool_args(event.origin.invocation_id, event.call_id, event.args)
        self.debug("InvocationToolCallArgsUpdated", event.tool_name)

    async def on_sub_agent_tool_status_updated(self, event: InvocationToolCallStatusUpdated) -> None:
        if not _chat_sub_agent(event.origin):
            return
        if not self.agent_running:
            return
        self._ui().update_sub_agent_tool_status(
            event.origin.invocation_id,
            event.call_id,
            event.status,
            metadata=event.metadata,
            provider_status=event.provider_status,
        )
        self.debug("InvocationToolCallStatusUpdated", f"{event.tool_name}: {event.status}")

    async def on_sub_agent_tool_progress(self, event: InvocationToolCallProgress) -> None:
        if not _chat_sub_agent(event.origin):
            return
        if not self.agent_running:
            return
        self._ui().update_sub_agent_tool_progress(
            event.origin.invocation_id,
            event.call_id,
            event.lines,
            image_contents=event.image_contents,
            snapshot_metadata=event.snapshot_metadata,
            provider_status=event.provider_status,
        )
        self.debug("InvocationToolCallProgress", event.tool_name)

    async def on_sub_agent_progress(self, event: InvocationProgress) -> None:
        if not _chat_sub_agent(event.origin):
            return
        if event.parent_call_id or event.stopping:
            self._callbacks.apply_delegation(event)
        s = self
        if not s.agent_running:
            return

        self._ui().update_sub_agent_progress(
            event.origin.invocation_id,
            event.tool_call_count,
            event.total_tokens,
            event.total_usage_tokens,
            event.usage_unreported_attempts,
        )

    async def on_sub_agent_compaction_started(self, event: InvocationCompactionStarted) -> None:
        """Show a live compaction line inside the owning sub-agent card."""
        if not _chat_sub_agent(event.origin):
            return
        s = self
        if not s.agent_running:
            return

        self._ui().add_sub_agent_compaction_start(event.agent_name, event.origin.invocation_id, event.compaction_id)
        s.debug("InvocationCompactionStarted", f"{event.agent_name} {event.phase}")

    async def on_sub_agent_compaction_finished(self, event: InvocationCompactionFinished) -> None:
        """Flip the sub-agent compaction line to its terminal state.

        Deliberately not gated on ``agent_running``: a cancel-outcome signal
        can land while the run is tearing down, and finalizing a line on an
        already-aborted card is a safe no-op.
        """
        if not _chat_sub_agent(event.origin):
            return
        s = self

        self._ui().complete_sub_agent_compaction(
            event.origin.invocation_id,
            event.compaction_id,
            outcome=event.outcome,
            duration_ms=event.duration_ms,
            format_violation=event.format_violation,
            failure_reason=event.failure_reason,
        )
        from chrys.app.tui.widgets.chat.tool_call import fmt_duration

        format_warning = f" — {event.format_violation}" if event.format_violation else ""
        s.debug(
            "InvocationCompactionFinished",
            f"{event.agent_name} {event.outcome} ({fmt_duration(event.duration_ms)}){format_warning}",
        )

    async def on_sub_agent_compaction_committed(self, event: InvocationCompactionCommitted) -> None:
        """Bump the sub-agent card's compaction counter for a committed round.

        Like the finished handler, deliberately not gated on
        ``agent_running`` — the committed signal trails finished(ok) and
        may land during run teardown; counting on a finalized card is
        harmless.
        """
        if not _chat_sub_agent(event.origin):
            return
        s = self

        self._ui().record_sub_agent_compaction_committed(event.origin.invocation_id, event.compaction_id)
        s.debug("InvocationCompactionCommitted", f"{event.agent_name} {event.compaction_id}")

    async def on_sub_agent_retry_attempt(self, event: InvocationRetryAttempt) -> None:
        """Render an auto-retry banner inside the owning sub-agent card."""
        if not _chat_sub_agent(event.origin):
            return
        message = (
            event.message
            if event.display_message is None
            else self._render_display_with_hint(event.display_message, event.display_hint)
        )
        self._ui().sub_agent_retry_attempt(
            event.origin.invocation_id,
            message,
            event.attempt,
            event.max_attempts,
            event.delay_seconds,
        )
        s = self
        s.debug(
            "Retry",
            f"{event.agent_name}: {event.message} ({event.attempt}/{event.max_attempts})",
        )

    async def on_sub_agent_paused(self, event: InvocationPaused) -> None:
        """Flip the sub-agent card into its paused state with Retry/Abort buttons.

        The parent is normally still running (awaiting the sub-agent's
        tool call result), so in the happy path no gate is needed.  But
        during a user interrupt the frontend flips the run state's
        ``agent_running`` to False BEFORE the backend cascade finishes, so a late
        ``InvocationPaused`` that was already in-flight when interrupt
        fired can arrive after the UI has already torn the run down.
        Skipping it here keeps cards from flickering into a stale paused
        state with live Retry/Abort buttons that point at a controller
        the engine has already dropped.
        """
        if not _chat_sub_agent(event.origin):
            return
        if self._callbacks.apply_delegation(event):
            return
        s = self
        if not s.agent_running:
            return

        self._paused_sub_agents.add(event.origin.invocation_id)
        self._ui().sub_agent_paused(
            event.origin.invocation_id,
            event.reason,
            event.last_error,
            event.retry_attempts,
            event.diagnostic_path,
            last_error_display=(
                None
                if event.last_error_display is None
                else self._render_display_with_hint(event.last_error_display, event.last_error_hint)
            ),
        )

    async def on_steered(self, event: InvocationSteered) -> None:
        """A steer gave up the running pass: its tool cards end as on Stop, and the turn goes on.

        Never held by the render gate: tool cards are not, and text it holds
        replays as the pass's text before the steer, as it streamed.
        """
        if event.origin.kind == "turn" and self.agent_running:
            await self._ui().end_steered_pass()

    async def on_answer_withdrawn(self, event: InvocationAnswerWithdrawn) -> None:
        """A Continue, Retry or steer dropped this answer from history: it goes from view."""
        if event.origin.kind == "turn":
            # Text it names still waiting in the gate goes first; otherwise it applies at
            # once, as the run that dropped the answer waits for it (behind a restore's replay too).
            gate = self._state.render_gate
            if gate.defers(event) and gate.holds_text_of(event.segment_ids):
                gate.defer(event)
                return
            await self._ui().withdraw_answer(event.segment_ids)
        elif _chat_sub_agent(event.origin):
            self._ui().sub_agent_answer_withdrawn(event.origin.invocation_id, event.segment_ids)

    async def on_sub_agent_resumed_after_pause(self, event: InvocationResumed) -> None:
        """Clear the paused state — the controller is running again."""
        if not _chat_sub_agent(event.origin):
            return
        if self._callbacks.apply_delegation(event):
            return
        self._paused_sub_agents.discard(event.origin.invocation_id)
        self._ui().sub_agent_resumed_after_pause(event.origin.invocation_id)

    async def on_sub_agent_cascade_aborted(self, event: InvocationCascadeAborted) -> None:
        """Mark the sub-agent card as cancelled by a global interrupt."""
        if not _chat_sub_agent(event.origin):
            return
        self._paused_sub_agents.discard(event.origin.invocation_id)
        self._ui().sub_agent_cascade_aborted(event.origin.invocation_id)

    async def on_sub_agent_aborted(self, event: InvocationAborted) -> None:
        """Mark the sub-agent card as aborted by the user after a pause.

        Cleared independently of the parent :class:`InvocationToolCallResult` so the
        paused banner disappears the moment the controller publishes
        ``InvocationAborted`` — without this, the card could stay visually
        paused if the parent tool result is delayed or lost.
        """
        if not _chat_sub_agent(event.origin):
            return
        self._paused_sub_agents.discard(event.origin.invocation_id)
        self._ui().sub_agent_aborted(event.origin.invocation_id, event.last_error)

    # -- Live /diff accumulation helpers -----------------------------------

    def _accumulate_live_mutation(
        self,
        path: str,
        before_text: str,
        after_text: str,
        op_str: str | None = None,
        *,
        bytes_changed: bool | None = None,
        before_hash: str | None = None,
        after_hash: str | None = None,
        source: str = "",
    ) -> None:
        """Record a single file mutation for live /diff."""
        self._live_diff.accumulate_live_mutation(
            path,
            before_text,
            after_text,
            op_str,
            bytes_changed=bytes_changed,
            before_hash=before_hash,
            after_hash=after_hash,
            source=source,
        )

    def _accumulate_shell_snapshots(self, metadata: dict[str, object]) -> None:
        """Accumulate shell-detected file mutations from event metadata."""
        self._live_diff.accumulate_shell_snapshots(metadata)

    def close_approval_waits(self) -> None:
        """Release approval timers owned by this screen."""
        self._approval().close()

    async def on_approval_request(self, event: ApprovalRequest) -> None:
        """Queue an approval request and (maybe) show its dialog.

        The backend decides the mode: BYPASS never publishes this event at
        all, MANUAL publishes with ``judging=False``, AUTO publishes with
        ``judging=True`` and will later emit an ``ApprovalReviewed``. A
        judging request waits unseen for that verdict while
        ``ui.approval.defer_while_judging`` is on; otherwise its dialog opens
        at once and the verdict updates it.
        """
        await self._approval().on_request(event)

    async def on_approval_cancelled(self, event: ApprovalCancelled) -> None:
        """Dismiss an abandoned approval without sending an ApprovalResponse."""
        await self._approval().on_cancelled(event)

    def _show_next_approval(self) -> None:
        """Pop the next queued approval request and show its dialog.

        Drains any cached judge verdict that arrived while the request was
        still queued (parallel tool execution in AUTO mode — see
        ``_pending_verdicts``):

        - Approved pre-mount → skip the dialog entirely and continue to the
          next queued request; the backend already ran the tool.
        - Flagged pre-mount → open the dialog already flagged, the concern
          shown and the reason focused, never a stuck "Evaluating" spinner.
        """
        self._approval().show_next()

    async def on_approval_reviewed(self, event: ApprovalReviewed) -> None:
        """Deliver a judge verdict from the backend to the open dialog.

        Four cases handled:

        - Request deferred while judging → an approval drops it unseen; a
          flag queues it to open already flagged.
        - Matching dialog is live and undismissed → deliver verdict
          immediately (approved auto-dismisses; flagged shows the concern).
        - Dialog not yet pushed but request still queued → stash the verdict;
          it is applied when ``_show_next_approval`` eventually pops the
          request.  Supports parallel tool execution in AUTO mode where
          judges for queued requests finish before their dialog is shown.
        - Late arrival for a request that was already user-dismissed or
          otherwise resolved → drop silently.
        """
        await self._approval().on_reviewed(event)

    async def on_approval_mode_updated(self, event: ApprovalModeUpdated) -> None:
        """Sync the header badge + local cache from the backend's mode."""
        if not self._callbacks.accept_approval_update(event):
            return
        # A newer choice can already be live even if its caller is cancelled
        # before the corresponding update reaches this screen.
        provider = self._services.engine_provider
        if provider is not None:
            live = provider().approval_update()
            if live.revision > event.revision:
                event = live
        try:
            mode = ApprovalMode(event.mode)
        except ValueError:
            return
        if event.revision >= self._approval_revision:
            self._approval_revision = event.revision
            self._show_approval_mode(mode)

    def _show_approval_mode(self, mode: ApprovalMode) -> None:
        s = self
        changed = s.approval_mode != mode
        s.approval_mode = mode
        self._ui().set_header_approval_mode(mode)
        label = mode.value.upper()
        # Only toast on a genuine change — skip the initial session-start sync.
        if changed:
            mode_label = self._render_display(APPROVAL_MODE_MESSAGES[mode].bind())
            s.notify(_APPROVAL_MODE_CHANGED.bind(mode=mode_label), title=_APPROVAL_TITLE.bind(), timeout=2)
        s.debug("ApprovalMode", label)

    async def on_hook_confirmation_request(self, event: HookConfirmationRequest) -> None:
        """Claim a hook's question and show it (or queue it behind the one open); never wait for the answer."""
        self._hook_confirmations.on_request(event)

    async def on_hook_confirmation_withdrawn(self, event: HookConfirmationWithdrawn) -> None:
        """A shown or queued hook question ended without the user: drop it, answering nothing."""
        self._hook_confirmations.on_withdrawn(event)

    async def on_question_to_user(self, event: QuestionToUser) -> None:
        await self._questions().on_question(event)

    def clear_pending_questions(self) -> None:
        """Drop any ask_user UI state after the backend turn is cancelled."""
        self._questions().clear_pending()

    def _show_next_question(self) -> None:
        """Pop the next queued question and show its dialog."""
        self._questions().show_next()

    def _show_question_inline(self, event: QuestionToUser, draft: PromptDraft | None = None) -> bool:
        """Move an active ask_user prompt from modal UI into its tool renderer."""
        return self._gateway().show_question_inline(event, draft)

    def _question_can_reopen_modal(self, event: QuestionToUser) -> bool:
        """Return whether a failed inline handoff should reopen the modal."""
        return self._gateway().question_can_reopen_modal(event)

    async def on_ask_user_timed_out(self, event: AskUserTimedOut) -> None:
        """Dismiss or dequeue an ask_user dialog the backend timed out or withdrew."""
        await self._questions().on_timed_out(event)

    async def on_usage_update(self, event: UsageUpdate) -> None:
        s = self
        if event.session_id and s.main_usage_source_id and event.session_id != s.main_usage_source_id:
            return

        # Only treat an event as the main session window when both sides have
        # bound a non-empty source id and they match.  Earlier we accepted any
        # empty event as the main window, but that silently mis-routed any
        # caller that forgot to set ``usage_source_id`` and also misclassified
        # parent usage that arrived before SessionReady set
        # ``main_usage_source_id``.
        is_session_window = bool(s.main_usage_source_id) and (event.usage_source_id == s.main_usage_source_id)
        if is_session_window:
            s.last_usage_tokens = event.total_tokens
        # Session totals advance with every UsageUpdate (parent or sub-agent) —
        # the cumulative figure is global, not per-source.
        s.last_total_session_tokens = event.total_session_tokens
        if is_session_window:
            # Main session: refresh used/max gauge, sparkline, AND totals row.
            self._ui().set_context_usage_state(
                ContextUsageState.with_window(
                    used_tokens=event.total_tokens,
                    max_context_tokens=event.max_context_tokens or DEFAULT_MAX_CONTEXT_TOKENS,
                    total_session_tokens=event.total_session_tokens,
                    total_session_input_tokens=event.total_session_input_tokens,
                    total_session_output_tokens=event.total_session_output_tokens,
                    total_session_cache_hit_tokens=event.total_session_cache_hit_tokens,
                )
            )
        else:
            # Sub-agent: keep the main session's used/max gauge & sparkline,
            # but let the cumulative totals row advance.  Without this gate the
            # sidebar gauge would flicker between parent and sub-agent windows.
            self._ui().set_context_usage_state(
                ContextUsageState.session_totals_only(
                    s.context_usage_state,
                    fallback_used_tokens=s.last_usage_tokens,
                    total_session_tokens=event.total_session_tokens,
                    total_session_input_tokens=event.total_session_input_tokens,
                    total_session_output_tokens=event.total_session_output_tokens,
                    total_session_cache_hit_tokens=event.total_session_cache_hit_tokens,
                )
            )
        label = f"Usage[{event.agent_profile}]" if event.agent_profile else "UsageUpdate"
        source = _usage_source_debug_suffix(event.usage_source_id, main_source_id=s.main_usage_source_id)
        s.debug(label, f"{event.total_tokens:,} ({event.pct:.1f}%) local={event.local_tokens:,}{source}")

    async def on_background_tasks_changed(self, event: BackgroundTasksChanged) -> None:
        if event.session_id != self.main_usage_source_id:
            return  # A session that ended, its commands stopping after it.
        self._state.runtime.background_tasks = event
        # On the screen's own pump: the registry publishes from a task without the app's context.
        self._view.call_later(self._show_background_tasks)

    def _show_background_tasks(self) -> None:
        """Show the current session's last background command list, or none."""
        last = self._state.runtime.background_tasks
        self._ui().set_background_tasks(last.tasks if last is not None else ())

    async def on_hook_executions_changed(self, event: HookExecutionsChanged) -> None:
        # Kept per session: a session not current yet (its build, before its
        # SessionReady) shows once it is; a closing one's never displaces the
        # current one's. Stored before any await, so each session's stored
        # snapshot is its latest published one: the manager publishes right
        # after each change, and this handler must never await before storing.
        self._state.runtime.hook_snapshots[event.session_id or ""] = event
        if event.session_id == self.main_usage_source_id:
            self.refresh_hook_indicator()

    async def on_hook_runs_changed(self, _event: HookRunsChanged) -> None:
        # Every session's runs show, so no session filter. Only marks the panel
        # stale: it rereads the run log on its own pump, once per pump at most,
        # and only while it shows.
        self._ui().hook_runs_changed()

    def refresh_hook_indicator(self) -> None:
        """Queue one render of the last hook snapshot; snapshots arriving before it runs share it."""
        runtime = self._state.runtime
        if runtime.hook_render_pending:
            return
        runtime.hook_render_pending = True
        # On the screen's own pump: the manager publishes from hook tasks.
        if not self._view.call_later(self._show_hook_indicator):
            runtime.hook_render_pending = False

    def _show_hook_indicator(self) -> None:
        """Hand the current session's last hook snapshot to the hook indicator."""
        self._state.runtime.hook_render_pending = False
        last = self._state.runtime.hook_snapshots.get(self.main_usage_source_id)
        self._ui().set_hook_executions(last.executions if last is not None else ())

    async def on_todo_list_updated(self, event: TodoListUpdated) -> None:
        s = self

        self._ui().set_todo_state(tuple(event.items))
        done = sum(1 for item in event.items if item.status == "completed")
        s.debug("TodoListUpdated", f"{done}/{len(event.items)} done")

    async def on_compaction_started(self, event: CompactionStarted) -> None:
        """Mount a live "Compacting conversation..." card in the transcript."""
        s = self
        if not s.agent_running:
            return

        await self._ui().add_compaction_start(event.compaction_id)
        self._ui().show_status(STATUS_COMPACTING.bind())
        s.debug("CompactionStarted", event.phase)

    async def on_compaction_progress(self, event: CompactionProgress | InvocationCompactionProgress) -> None:
        if not self.agent_running or (event.session_id or "") != self._ui().chat_session_id():
            return
        invocation_id = None
        if isinstance(event, InvocationCompactionProgress):
            if not _chat_sub_agent(event.origin):
                return
            invocation_id = event.origin.invocation_id
        self._ui().update_compaction(event.compaction_id, event.sample, invocation_id)

    async def on_compaction_finished(self, event: CompactionFinished) -> None:
        """Finalize the live compaction card (summary note, failure, or cancel).

        Deliberately not gated on ``agent_running``: the cancel-outcome
        signal is published while the interrupted run is tearing down, and
        the card must still stop spinning.  With no matching live card the
        update is a no-op.  The status bar is a different story: a canceled
        outcome only ever means an interrupted run, and during teardown it
        can arrive before the frontend flips ``agent_running`` — re-showing
        the spinner then would overwrite the "Interrupted by user" flash
        and leave a stuck "Thinking" bar, so canceled never restores it.
        """
        s = self

        self._ui().complete_compaction(
            event.compaction_id,
            outcome=event.outcome,
            duration_ms=event.duration_ms,
            last_words=event.last_words,
            format_violation=event.format_violation,
            failure_reason=event.failure_reason,
        )
        if s.agent_running and event.outcome != "canceled":
            self._ui().show_status(STATUS_THINKING.bind(), unless_resuming=True)
        from chrys.app.tui.widgets.chat.tool_call import fmt_duration

        format_warning = f" — {event.format_violation}" if event.format_violation else ""
        failure_note = f" — {event.failure_reason}" if event.failure_reason else ""
        s.debug(
            "CompactionFinished",
            f"{event.outcome} ({fmt_duration(event.duration_ms)}){failure_note}{format_warning}",
        )

    async def on_tool_compacted(self, event: ToolCompacted) -> None:
        s = self
        freed = event.tokens_before - event.tokens_after
        event_key = f"ToolCompacted:{event.phase}" if event.phase else "ToolCompacted"

        if event.phase in ("phase1", "phase2"):
            turns_str = ", ".join(str(t) for t in event.turn_numbers) if event.turn_numbers else "?"
            action = "summarised" if event.phase == "phase1" else "removed"
            s.debug(
                event_key,
                f"{event.tokens_before:,} \u2192 {event.tokens_after:,} (-{freed:,}) [turns {turns_str} {action}]",
            )
        else:
            action = "removed"
            s.debug(
                event_key,
                f"{event.tokens_before:,} \u2192 {event.tokens_after:,} (-{freed:,}) "
                f"[{event.compacted_groups} tool calls {action}]",
            )

    async def on_context_compressed(self, event: ContextCompressed) -> None:
        s = self

        ui = self._ui()
        if await ui.add_context_fold(
            event.compressed_context_id,
            event.summary,
            event.freed_messages,
            event.turn_range,
        ):
            s.update_toc()
        with contextlib.suppress(Exception):
            ui.add_compressed_block(
                event.compressed_context_id,
                event.summary,
                event.freed_messages,
                event.turn_range,
            )
        source_label = "auto" if event.source == "auto" else "agent"
        event_key = f"ContextCompressed:{event.source}" if event.source == "auto" else "ContextCompressed"
        s.debug(event_key, f"-{event.freed_messages:,} messages ({source_label})")

    async def on_context_update(self, event: InvocationContextUpdate) -> None:
        if not event.display or event.origin.root.kind != "turn":
            return
        line = f"{event.extension_id} · {event.display}"
        if event.origin.kind == "sub_agent":
            name = sanitize_legacy_scalar(event.agent_name) or event.origin.invocation_id
            line = f"{name} · {line}"
        await self._ui().add_system(line)

    async def on_context_pressure(self, event: InvocationContextPressure) -> None:
        """Surface a Phase-4 breaker trip instead of silently losing compaction."""
        if event.origin.root.kind == "workflow_node":
            return
        message = context_pressure_message(event.reason, source=event.source)
        s = self
        # The breaker already deduplicates this event once per logical turn.
        # Do not route it through ``on_warning``: that handler's screen-lifetime
        # cache would suppress the same pressure reason in every later turn or
        # sibling sub-agent invocation.
        s.notify(message, title=_WARNING_TITLE.bind(), severity="warning", timeout=8)
        s.debug(
            "InvocationContextPressure",
            f"{event.source}:{event.reason} attempts={event.attempts} "
            f"side_calls={event.side_call_tokens:,}/{event.side_call_token_budget:,}",
        )

    def notify_held_error(self, event: Error) -> None:
        """Show an error held back while a submit that opened no turn was in flight: a notice, never a failed turn.

        It came from something else (the submit's own refusal is handled as it
        arrives), and no turn ran, so the transcript and retry mode stay as they are.
        """
        message = event.message if event.display_message is None else self._render_display(event.display_message)
        self.notify(message, title=_WARNING_TITLE.bind(), severity="warning", timeout=8)

    async def on_warning(self, event: Warning) -> None:
        s = self
        submit_rejected = event.code in _SUBMIT_BLOCKING_WARNING_CODES and s.in_pending_submit_publish
        if submit_rejected:
            s.block_pending_user_submit()
            if event.code in _IMAGE_WARNING_CODES:
                display = (
                    event.message if event.display_message is None else self._render_display(event.display_message)
                )
                self._show_image_rejection_dialog(event.code, display)
                s.debug("ImageAttachmentBlocked", event.message.splitlines()[0][:80])
                return
            self._restore_inline_refusal_draft()
        key = _WarningDedupeKey(
            # Capability ownership is a model configuration fact. Its message
            # already includes the model profile, so /new must not reopen the
            # same modal merely because it allocated another session id.
            session_id=None if event.code == "hosted_web_tools_preferred" else event.session_id,
            code=event.code,
            message=event.message,
            request_id=event.request_id if event.code == "workspace_membership_write_failed" else "",
            reason=event.reason if event.code == "workspace_membership_write_failed" else "",
            session_generation=(
                self._services.session_generation() if event.code == "workspace_membership_write_failed" else 0
            ),
        )
        # Each rejected user action needs feedback, even when the reason is
        # unchanged. Only background warnings share the screen-lifetime cache.
        # The registry reader owns once-per-open dedupe: restoring the same
        # session id starts another cycle that this screen must still show.
        if (
            key in self._seen_warnings
            and not submit_rejected
            and event.code
            not in {
                "workspace_registry_unreadable",
                "workspace_inherited_missing",
                WORKSPACE_REFERENCE_MISSING,
            }
        ):
            return
        self._seen_warnings.add(key)
        if event.code == MIGRATION_NOTICE:
            message = event.message if event.display_message is None else self._render_display(event.display_message)
            await self._ui().add_system(message)
            return
        # A capability handover and a membership write failure need explicit
        # acknowledgement; the key scopes them to their configuration or session.
        if event.code in {"hosted_web_tools_preferred", "workspace_membership_write_failed"}:
            from chrys.app.tui.screens.dialogs.confirm import ConfirmDialog

            dialog = ConfirmDialog(
                title=_WARNING_TITLE.bind(),
                message=(
                    self._render_display_with_hint(event.display_message, event.display_hint)
                    if event.display_message is not None and event.display_hint is not None
                    else event.display_message or event.message
                ),
                confirm_label=_HOSTED_WEB_TOOLS_OK.bind(),
                cancel_label=None,
                confirm_variant="warning",
                locale_controller=self._locale_controller,
            )
            dialog.add_class("-warning-border")
            s.push_screen(dialog)
            s.debug("Warning", f"[{event.code}] {event.message[:80]}")
            return
        display = (
            self._render_display_with_hint(event.display_message, event.display_hint)
            if event.display_message is not None and event.display_hint is not None
            else event.display_message or event.message
        )
        s.notify(display, title=_WARNING_TITLE.bind(), severity="warning", timeout=8)
        s.debug("Warning", f"[{event.code}] {event.message[:80]}")

    async def reset_unavailable_session(self) -> None:
        """Clear every projection when a committed transition left no runtime."""
        self._callbacks.reset_rollback_request()
        self._state.session.load_owner = None
        self.creating_new_session = False
        self.main_usage_source_id = ""
        self._state.runtime.background_tasks = None
        self._state.runtime.hook_snapshots.clear()
        if not self._ui().is_mounted:
            return
        self._show_background_tasks()
        self.refresh_hook_indicator()
        self._state.session.clipboard_dir_dirty = False
        self._ui().set_input_clipboard_dir(None)
        await self._reset_chat_for_session_change("")
        self._callbacks.refresh_workspace()

    async def finish_transition(self, result: SessionTransitionResult) -> None:
        lost_runtime = result.committed and result.runtime_session_id is None
        preserves_other_load = (
            not lost_runtime
            and self._state.session.load_owner is not None
            and self._state.session.load_owner is not self._state.session.foreground_transition
        )
        try:
            if lost_runtime:
                await self.reset_unavailable_session()
        finally:
            if not preserves_other_load:
                self._state.session.load_owner = None
                self.restoring_session = False
                self.creating_new_session = False
                if self.agent_loading:
                    self.cancel_agent_load()
                if (
                    self._state.session.clipboard_dir_dirty
                    and result.error is not None
                    and not result.committed
                    and self._ui().is_mounted
                ):
                    self._state.session.clipboard_dir_dirty = False
                    self._ui().set_input_clipboard_dir(self.main_usage_source_id or None)
                self._ui().unlock_input_keep_if_locked()
        if result.error is None:
            if lost_runtime:
                message = self._render_display(_SESSION_RUNTIME_UNAVAILABLE.bind())
                await self._ui().add_error_notice(message)
                self.notify(message, title=_WARNING_TITLE.bind(), severity="warning", timeout=8)
            return
        error = result.error
        if error.code in {"session_workspace_changed", "workspace_registry_unreadable"}:
            self._callbacks.refresh_workspace()
        message = (
            self._render_display_with_hint(error.display_message, error.display_hint)
            if error.display_message is not None
            else with_display_hint(
                error.message,
                self._render_display(error.display_hint) if error.display_hint is not None else None,
                render=self._render_display,
            )
        )
        persistent_error = lost_runtime or error.code in {
            "rollback_backup_removed",
            "rollback_files_failed",
            "rollback_swap_failed",
            "rollback_swap_locked",
            "rollback_reset_failed",
            "rollback_failed",
        }
        # A failed checkpoint can leave recovery copies after partial cleanup.
        # A later restart failure may already include them in its hint.
        if (rollback := result.rollback) is not None and not rollback.reached_target:
            notices = recovery_notices(rollback.restore_results, rollback.recovery_path)
            notices.update(recovery_notices([], rollback.swap_recovery_path))
            persistent_error |= bool(notices)
            for reference in notices.values():
                if (notice := self._render_display(reference)) not in message:
                    message += "\n" + notice
        if persistent_error:
            # Keep a persistent explanation in the chat when the runtime was lost
            # or a rollback failure left files/state needing user attention.
            await self._ui().add_error_notice(message)
        severity: NotificationSeverity = (
            "error" if persistent_error or error.code == "session_clear_failed" else "warning"
        )
        self.notify(message, title=_WARNING_TITLE.bind(), severity=severity, timeout=8)

    async def on_error(self, event: Error) -> None:
        if event.code in {"manual_settings_reload_failed", "manual_settings_reload_denied"}:
            self.notify(
                self._render_display_with_hint(event.display_message, event.display_hint)
                if event.display_message and event.display_hint
                else event.display_message or event.message,
                title=SETTINGS_TITLE.bind(),
                severity="warning" if event.code == "manual_settings_reload_denied" else "error",
                timeout=8,
            )
            return
        if self._callbacks.route_session_error(event):
            return
        s = self
        if event.code in _STALE_RUN_FILTERED_ERROR_CODES and self._predates_active_run(event):
            s.debug("Error", "ignored stale prior-run error")
            return
        ui = self._ui()
        was_live = s.agent_running
        terminal_generation = self._state.run.generation
        s.restoring_session = False
        # Agent-load failures should arrive as ``AgentLoadFailed``.  Keep
        # this fallback for failures that happen before the load lifecycle is
        # established or arrive from older backend paths.
        raw_msg = event.message.strip()
        if event.code.startswith(_SESSION_FORK_ERROR_PREFIX):
            full_msg = raw_msg or self._fallback_error_message(event.code)
            display_msg = full_msg if event.display_message is None else self._render_display(event.display_message)
            severity: NotificationSeverity = "error" if event.code == "session_fork_failed" else "warning"
            s.on_session_fork_error(event, message=display_msg, severity=severity)
            s.debug("Error", f"[{event.code}] {full_msg[:60]}")
            return
        full_msg = raw_msg or (
            self._render_display(_AGENT_FAILED_TO_LOAD.bind())
            if s.agent_loading
            else self._fallback_error_message(event.code)
        )
        # UI surfaces show the localized display when the producer attached
        # one; ``full_msg`` keeps the raw protocol text for debug lines.
        display_full = (
            full_msg
            if event.display_message is None
            else self._render_display_with_hint(event.display_message, event.display_hint)
        )
        if event.code == "session_in_use":
            if s.agent_loading:
                self.cancel_agent_load()
            s.set_agent_running(False)
            from chrys.app.tui.screens.dialogs.confirm import SESSION_IN_USE_OK, SESSION_IN_USE_TITLE, ConfirmDialog

            dialog = ConfirmDialog(
                title=SESSION_IN_USE_TITLE.bind(),
                message=_SESSION_IN_USE_MESSAGE.bind(message=DisplayBlock(display_full)),
                confirm_label=SESSION_IN_USE_OK.bind(),
                cancel_label=None,
                confirm_variant="warning",
                locale_controller=self._locale_controller,
                bold_message_prefix=True,
            )
            dialog.add_class("-warning-border")
            s.push_screen(dialog)
            s.debug("Error", f"[{event.code}] {full_msg[:60]}")
            return
        if s.in_pending_submit_publish and (
            event.code in _SUBMIT_BLOCKING_ERROR_CODES or event.code.startswith(_REBUILD_REFUSED_PREFIX)
        ):
            # The backend refusing the submit in flight: the message, never a
            # run (see ``SubmitKind``).
            s.block_pending_user_submit()
            if event.code in _IMAGE_ERROR_CODES:
                self._show_image_rejection_dialog(event.code, display_full)
                s.debug("ImageAttachmentBlocked", full_msg.splitlines()[0][:80])
                return
            if event.code == _WORKING_DIR_MISSING_CODE:
                # The draft goes back first; the folder prompt never writes to it.
                restored = self._restore_pending_submit_text() is not None
                self._callbacks.prompt_missing_working_dir("submit" if restored else "turn_end")
                s.debug("Error", f"[{event.code}] {full_msg[:60]}")
                return
            await self._show_pending_submit_error(event.code, display_full, raw_message=full_msg)
            return
        if s.defers_turn_event(event):
            s.defer_error(event)
            return
        if event.note_message_id is not None and (event.session_id or "") == ui.chat_session_id():
            self._settle_retry_note(event.note_message_id, None)
        # A classified failure shows what went wrong, then the service's own
        # words as evidence; other producers' display is their message in
        # the current locale, so it stands alone.
        with_raw = event.code == "executor_error" and event.display_message is not None and bool(raw_msg)
        terminal_request = GcAbsorbRequested(GcAbsorbReason.TURN_TERMINAL, terminal_boundary=True) if was_live else None
        # Build a short version for the status bar (strip JSON payload); its
        # one line has no room for the hint.
        short_msg = full_msg if event.display_message is None else self._render_display(event.display_message)
        if "- {" in short_msg:
            short_msg = short_msg[: short_msg.index("- {")].strip()
        # Build a readable version for the chat panel: extract 'message'
        # from the JSON payload if present, otherwise use full text.
        if with_raw:
            chat_msg = f"{display_full}\n{self._extract_error_detail(raw_msg)}"
        else:
            chat_msg = self._extract_error_detail(display_full)
        terminal_owned = not was_live
        try:
            if s.agent_loading:
                self._agent_load().fail(f"{display_full}\n{raw_msg}" if with_raw else display_full)
            ui.flash_status(STATUS_ERROR.bind(message=short_msg), error=True)
            if was_live:
                await ui.add_error(chat_msg)
            else:
                await ui.add_error_notice(chat_msg, action_label=ERROR_RETRY_ACTION)
        finally:
            if not was_live or (self._state.run.generation == terminal_generation and s.agent_running):
                if was_live:
                    ui.mark_terminal_title_failed()
                s.set_agent_running(False)
                ui.unlock_input_keep_if_locked()
                terminal_owned = True
        if not terminal_owned:
            s.debug("Error", "ignored stale terminal completion")
            return
        if terminal_request is not None:
            self._callbacks.post_gc_message(terminal_request)
        ui.set_input_retry(INPUT_RETRY.bind())
        if was_live and event.code not in _NON_TURN_NOTIFICATION_ERROR_CODES:
            self._notify(NotificationEvent.TURN_ERROR)
        s.debug("Error", f"[{event.code}] {full_msg[:60]}")

    def _restore_pending_submit_text(self) -> InputRestore | None:
        """Restore the draft the input widget cleared on submit, whole (fields, prompt-shortcut owner), once.

        None when nothing was written: the composer holds the user's own draft,
        or the submit's draft went back already.
        """
        draft = self._state.submit.take_draft_for(
            lambda: (self._services.session_generation(), self._state.workspace.current_cwd)
        )
        if draft is None:
            return None
        return self._ui().restore_input_text(draft)

    def _restore_inline_refusal_draft(self) -> None:
        # A normal send returns the draft as it releases its claim, so Enter can send it again.
        # Injection and retry only release the claim and rely on the handler to restore the draft.
        if self._state.submit.kind != "turn":
            self._restore_pending_submit_text()

    def _show_image_rejection_dialog(self, code: str, message: str) -> None:
        """Show the image rejection modal for a backend-validated prompt."""
        # What comes back into the composer is the claimed draft (its labels, not
        # the mentions they sent as), so the paths rewrite works on that draft.
        claimed = self._state.submit.draft
        draft = claimed if claimed is not None else ChatDraft(self.pending_user_submit_text)
        converted = _with_image_paths(draft, Path(self._state.workspace.current_cwd))
        show_path_action = converted != draft
        restore = self._restore_pending_submit_text()

        from chrys.app.tui.screens.dialogs.vision_unsupported import (
            USE_IMAGE_PATHS_RESULT,
            VISION_UNSUPPORTED_TITLE,
            VisionUnsupportedDialog,
        )

        title = VISION_UNSUPPORTED_TITLE.bind() if code == "vision_unsupported" else _IMAGE_NOT_ATTACHED.bind()

        dialog = VisionUnsupportedDialog(
            message,
            title=title,
            show_path_action=show_path_action,
            locale_controller=self._locale_controller,
        )

        def on_dismiss(result: object) -> None:
            # Only the prompt this handler restored may be rewritten in place;
            # a draft the user typed instead is theirs, dialog or no dialog.
            if result == USE_IMAGE_PATHS_RESULT:
                self._ui().rewrite_restored_input(restore, converted.text, references=converted.references)

        self.push_screen(dialog, callback=on_dismiss)

    async def _show_pending_submit_error(self, code: str, message: str, *, raw_message: str | None = None) -> None:
        """Surface a synchronous submit rejection without switching into retry mode.

        ``message`` may be localized display text; the debug stream keeps
        ``raw_message`` (the protocol English) when the caller provides it.
        """
        s = self
        ui = self._ui()

        if code == _SHORTCUT_UNAVAILABLE_CODE:
            self._state.submit.discard_shortcut_owner()
        self._restore_inline_refusal_draft()
        short_msg = message
        if "- {" in short_msg:
            short_msg = short_msg[: short_msg.index("- {")].strip()
        chat_msg = self._extract_error_detail(message)
        kind = self._state.submit.kind
        if kind == "injection":
            # The turn it was meant for goes on, and the status line and the
            # transcript are that turn's: an error card would end its running
            # tool cards.
            s.notify(chat_msg, title=_INJECTION_NOT_SENT.bind(), severity="error", timeout=8)
            s.debug("Error", f"[{code}] {(message if raw_message is None else raw_message)[:60]}")
            return
        ui.flash_status(STATUS_ERROR.bind(message=short_msg), error=True)
        if kind == "retry":
            # Admission did not start a new run. Keep the previous terminal
            # card and its action so the user can retry after resolving this.
            s.notify(chat_msg, title=_RETRY_NOT_STARTED.bind(), severity="error", timeout=8)
        else:
            await ui.add_error_notice(chat_msg)
        s.debug("Error", f"[{code}] {(message if raw_message is None else raw_message)[:60]}")

    async def on_retry_attempt(self, event: InvocationRetryAttempt) -> None:
        if event.origin.kind == "sub_agent":
            await self.on_sub_agent_retry_attempt(event)
            return
        if event.origin.kind != "turn":
            return
        s = self
        if not s.agent_running:
            return  # Stale event after interrupt — ignore
        if event.scope == "compaction":
            # Phase-4 side-call retries recover on their own most of the
            # time — they surface as a quiet warning line inside the live
            # compaction card, never as the transcript-level error banner
            # (which would also wrongly finalize running tool widgets).
            reason = event.detail or event.message
            self._ui().show_compaction_retry(reason, event.attempt, event.max_attempts, event.delay_seconds)
            s.debug("Retry", f"{event.message} ({event.attempt}/{event.max_attempts})")
            return
        # Finalise pending widgets from the failed attempt BEFORE mounting
        # the retry notice.  The backend's ``StreamRetryLoop`` rolls history
        # back before the next attempt, so any still-running tool cards
        # (especially sub-agents cancelled by the stream cleanup hooks) and
        # the open intermediate assistant message would otherwise act as
        # stale attach points for the re-run's tool calls, causing new
        # sub-agent cards to appear under the old assistant block.
        retry_msg = (
            event.message
            if event.display_message is None
            else self._render_display_with_hint(event.display_message, event.display_hint)
        )
        await self._ui().show_retry_attempt(
            retry_msg, event.attempt, event.max_attempts, event.delay_seconds, wait_id=event.wait_id
        )
        s.debug("Retry", f"{event.message} ({event.attempt}/{event.max_attempts})")


def _with_image_paths(draft: ChatDraft, cwd: Path) -> ChatDraft:
    """*draft* for a model without vision: every image it would send written as a plain path.

    Image labels and image ``@file`` mentions in the draft's text, and image
    mentions inside its folded pastes (which send as the user's own text),
    become paths; quotes attach nothing anyway.
    """
    # Only pastes whose text changes are rebuilt; unchanged entries keep their object identity.
    references = draft.references
    entries = tuple(
        entry
        if entry.kind != "paste" or (content := replace_image_mentions_with_paths(entry.content, cwd)) == entry.content
        else replace(entry, content=content)
        for entry in references.entries
    )
    if not entries:
        text = replace_image_mentions_with_paths(draft.text, cwd)
        return draft if text == draft.text else replace(draft, text=text)
    remapped = {id(old): new for old, new in zip(references.entries, entries, strict=True)}
    staged_parts: list[str] = []
    staged_spans: list[tuple[DraftReference, int, int]] = []
    length = last = 0
    for label in iter_reference_labels(draft.text, references):
        gap = draft.text[last : label.start]
        staged_parts.append(gap)
        length += len(gap)
        if label.reference.kind == "image":
            replacement = image_label_path(draft.text, label)
        else:
            replacement = draft.text[label.start : label.end]
            entry = remapped.get(id(label.reference), label.reference)
            staged_spans.append((entry, length, length + len(replacement)))
        staged_parts.append(replacement)
        length += len(replacement)
        last = label.end
    staged_parts.append(draft.text[last:])
    staged = "".join(staged_parts)
    # Mentions keep the full text's boundaries even though image labels became paths in place.
    replacements = image_mention_path_replacements(staged, cwd)
    mapped_spans: list[ReferenceLabel] = []
    if not replacements:
        text = staged
        mapped_spans = [ReferenceLabel(entry, start, end) for entry, start, end in staged_spans]
    else:
        pieces: list[str] = []
        spans = sorted(staged_spans, key=lambda item: item[1])
        span_index = 0
        out_len = 0
        last_end = 0
        delta = 0
        for replacement in replacements:
            start, end, path = replacement.start, replacement.end, replacement.path
            gap = staged[last_end:start]
            pieces.append(gap)
            out_len += len(gap)
            while span_index < len(spans) and spans[span_index][2] <= start:
                entry, span_start, span_end = spans[span_index]
                mapped_spans.append(ReferenceLabel(entry, span_start + delta, span_end + delta))
                span_index += 1
            inside: list[tuple[DraftReference, int, int]] = []
            while span_index < len(spans) and spans[span_index][1] < end:
                entry, span_start, span_end = spans[span_index]
                if start <= span_start and span_end <= end:
                    inside.append((entry, span_start, span_end))
                span_index += 1
            if inside:
                mapped = replacement.map_label_spans(
                    [(span_start - start, span_end - start) for _entry, span_start, span_end in inside]
                )
                for (entry, span_start, span_end), mapped_span in zip(inside, mapped, strict=True):
                    if mapped_span is None:
                        continue
                    mapped_start, mapped_end = mapped_span
                    if path[mapped_start:mapped_end] == staged[span_start:span_end]:
                        mapped_spans.append(ReferenceLabel(entry, out_len + mapped_start, out_len + mapped_end))
            pieces.append(path)
            out_len += len(path)
            delta += len(path) - (end - start)
            last_end = end
        pieces.append(staged[last_end:])
        while span_index < len(spans):
            entry, span_start, span_end = spans[span_index]
            mapped_spans.append(ReferenceLabel(entry, span_start + delta, span_end + delta))
            span_index += 1
        text = "".join(pieces)
    following = tuple((remapped.get(id(entry), entry), text) for entry, text in references.following)
    updated = replace(references, entries=entries, following=following)
    if references.bound is not None:
        updated = replace(updated, bound=tuple(mapped_spans))
    return replace(draft, text=text, references=updated)
