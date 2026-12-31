# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Main chat screen — the primary interaction surface."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import reprlib
from collections.abc import Awaitable, Callable, Hashable
from dataclasses import dataclass
from functools import partial
from pathlib import Path
from types import FunctionType, MethodType
from typing import TYPE_CHECKING, ClassVar, Literal, cast

from textual import __version__ as TEXTUAL_VERSION
from textual import on, work
from textual._arrange import DockArrangeResult
from textual.actions import SkipAction
from textual.binding import Binding
from textual.containers import Horizontal
from textual.content import Content
from textual.css.query import NoMatches
from textual.events import DescendantFocus, Event, Key, MouseDown, Paste, Resize, ScreenResume, ScreenSuspend
from textual.geometry import Offset, Region, Size
from textual.reactive import reactive
from textual.screen import Screen
from textual.selection import Selection, SelectState
from textual.timer import Timer
from textual.widget import Widget
from textual.widgets.text_area import Document

from chrys.app.tui import workspace_text
from chrys.app.tui.behaviors.right_click_copy import RightClickScreenCopyMixin, cancel_textual_mouse_chain
from chrys.app.tui.binding_display import BACK_BINDING, QUIT_BINDING, localized_binding
from chrys.app.tui.copy_messages import COPIED_TITLE
from chrys.app.tui.i18n import render_content, render_str, widget_localizer
from chrys.app.tui.language import LANGUAGE_OPTIONS, LANGUAGE_UNKNOWN_LOCALE
from chrys.app.tui.screens.dialogs.background_task import ROLLBACK_NOTE, BackgroundTaskModal, confirm_stopping
from chrys.app.tui.screens.main.action_availability import check_main_action
from chrys.app.tui.screens.main.btw import BTW_BUSY, BtwController
from chrys.app.tui.screens.main.commands import INVALID_COMMAND_TITLE_REF, SlashCommandActions
from chrys.app.tui.screens.main.config_actions import (
    APPROVAL_SAVE_FAILED,
    RuntimeConfigCallbacks,
    RuntimeConfigController,
)
from chrys.app.tui.screens.main.copy_actions import CopyActionController
from chrys.app.tui.screens.main.diff_controller import (
    DiffController,
    DiffPreviewController,
)
from chrys.app.tui.screens.main.engine_read_model import EngineReadModel
from chrys.app.tui.screens.main.event_handlers import BackendEventCallbacks, BackendEventHandler
from chrys.app.tui.screens.main.input_flow import InputFlowController
from chrys.app.tui.screens.main.model_indicator import (
    compute_model_indicator_state,
    is_model_selection_locked,
)
from chrys.app.tui.screens.main.navigation import MainNavigationController
from chrys.app.tui.screens.main.ports import StatusMessage
from chrys.app.tui.screens.main.prompt_card import (
    PROMPT_SHORTCUT_TITLE,
    DirectTarget,
    PromptCardCallbacks,
    PromptCardController,
)
from chrys.app.tui.screens.main.prompt_card import Option as PromptCardOption
from chrys.app.tui.screens.main.prompt_card import shortcut_model_text as listed_shortcut_model
from chrys.app.tui.screens.main.rollback_controller import RollbackController
from chrys.app.tui.screens.main.runtime_info import RegistryRuntimeInfoProvider, enabled_hook_count
from chrys.app.tui.screens.main.session_handlers import RestoreRequest, SessionCallbacks, SessionHandler
from chrys.app.tui.screens.main.session_title import SessionTitleController
from chrys.app.tui.screens.main.settings_coordinator import (
    SETTINGS_TITLE,
    SettingsCoordinator,
    SettingsCoordinatorCallbacks,
)
from chrys.app.tui.screens.main.settings_persistence import (
    SETTINGS_FLUSH_LOCK_TIMEOUT_SECONDS,
    SETTINGS_SAVE_DELAY_SECONDS,
    SettingsPersistenceQueue,
)
from chrys.app.tui.screens.main.shell_mode import ShellModeController
from chrys.app.tui.screens.main.state import MainScreenServices, MainScreenState, running_model
from chrys.app.tui.screens.main.subscriptions import main_screen_handlers
from chrys.app.tui.screens.main.suggestions import SuggestionCallbacks, SuggestionHandler, TypedName
from chrys.app.tui.screens.main.tool_action_bridge import ToolActionBridge
from chrys.app.tui.screens.main.view_adapter import MainScreenViewAdapter
from chrys.app.tui.screens.main.workflow_controller import WorkflowController
from chrys.app.tui.screens.main.workspace_actions import WorkspaceCallbacks, WorkspaceController
from chrys.app.tui.screens.main.workspace_branch import WorkspaceBranchController
from chrys.app.tui.screens.main.workspace_picker_actions import WorkspacePickerController
from chrys.app.tui.screens.settings import GENERAL_TAB_ID
from chrys.app.tui.support.gc_freeze import (
    GcFreezeBlockReason,
    GcFreezeParticipant,
    abort_textual_screen_gc_freeze,
    after_textual_screen_gc_freeze,
    prepare_textual_screen_for_gc,
    raise_gc_freeze_hook_errors,
)
from chrys.app.tui.terminal.panel import ShellPanel
from chrys.app.tui.terminal.widget import Terminal
from chrys.app.tui.util.diff_entries import DiffFocus
from chrys.app.tui.util.liveness import composed_live
from chrys.app.tui.util.placement import pin_fixed_placement
from chrys.app.tui.util.visibility import is_widget_shown_on_active_screen
from chrys.app.tui.util.workspace_order import WorkspaceOrder, read_workspace_order, refine_workspace_order
from chrys.app.tui.widgets.btw import BtwFollowUpInput, BtwPage, BtwPanel, ChatColumn
from chrys.app.tui.widgets.chat.delegations import Delegation, DelegationsChanged, SubAgentOpened, load_delegation
from chrys.app.tui.widgets.chat.history_viewport import HistorySelectionRange
from chrys.app.tui.widgets.chat.messages import (
    ConversationStatusAction,
    InterruptedMessage,
    RetryNowClicked,
    UserMessage,
)
from chrys.app.tui.widgets.chat.panel import ChatPanel
from chrys.app.tui.widgets.chat.ports import TranscriptLocalizationPort
from chrys.app.tui.widgets.chat.quote_popup import QUOTE_INPUT_UNAVAILABLE, QuoteSelectionPopup
from chrys.app.tui.widgets.chat.renderers.ask_user import AskUserInlineSubmitted
from chrys.app.tui.widgets.chat.renderers.sleep import SleepSkipClicked
from chrys.app.tui.widgets.chat.renderers.sub_agent import (
    SubAgentAbortClicked,
    SubAgentRetryClicked,
    sub_agent_pause_reason,
)
from chrys.app.tui.widgets.chat.scroll_controller import scroll_gc_paused
from chrys.app.tui.widgets.chat.selection_controller import ChatSelectionController, FallbackHistorySelection
from chrys.app.tui.widgets.chat.session_json import SessionJsonPanel
from chrys.app.tui.widgets.chat.tool_call import ToolViewRequested, is_tool_copy_excluded
from chrys.app.tui.widgets.chrome.app_header import AppHeader
from chrys.app.tui.widgets.chrome.commands import is_slash_command_candidate
from chrys.app.tui.widgets.chrome.footer import ChrysFooter
from chrys.app.tui.widgets.chrome.hook_indicator import HookIndicator
from chrys.app.tui.widgets.chrome.input_bar import (
    ChatDraft,
    InputBar,
    InputDraftSnapshot,
    RetainedDraft,
    SubmitRequest,
    SubmitRoute,
    default_submit_route,
)
from chrys.app.tui.widgets.chrome.prompt_card import PromptCard
from chrys.app.tui.widgets.chrome.prompt_draft import ExpandedDraft, expand_draft
from chrys.app.tui.widgets.chrome.sandbox_indicator import SandboxIndicator
from chrys.app.tui.widgets.chrome.status_bar import STATUS_RESUMING, StatusBar
from chrys.app.tui.widgets.chrome.suggestion_list import SuggestionList
from chrys.app.tui.widgets.editor import MESSAGE_EDITOR_MAX_CHARACTERS, EditorBufferSnapshot, EditorMode
from chrys.app.tui.widgets.sidebar.background_tasks import BackgroundTaskList
from chrys.app.tui.widgets.sidebar.buddy import BuddyPanel
from chrys.app.tui.widgets.sidebar.context import ContextUsageState
from chrys.app.tui.widgets.sidebar.diff_preview import DiffPreview, SidebarChatPanel, preview_rows
from chrys.app.tui.widgets.sidebar.hooks import HookRunList
from chrys.app.tui.widgets.sidebar.panel import SIDEBAR_HOOKS_TAB, SidebarPanel
from chrys.app.tui.widgets.sidebar.tasks import TodoListState
from chrys.app.tui.widgets.sidebar.toc import ConversationToc
from chrys.app.tui.widgets.sidebar.workspaces import WorkspacePanel
from chrys.app.tui.widgets.trajectory import TrajectoryDashboard
from chrys.app.tui.widgets.workflow import text as workflow_text
from chrys.app.tui.widgets.workflow.graph import WorkflowGraph
from chrys.app.tui.widgets.workflow.panel import WorkflowPanel
from chrys.foundation import guard
from chrys.foundation.config.errors import RELOAD_SESSION_CHANGED, config_error_display
from chrys.foundation.config.settings import (
    DEFAULT_LOCALE,
    DEFAULT_TRAJECTORY_VERIFY_COMMANDS,
    DEFAULT_WORKSPACE_MRU_MAX_ENTRIES,
    persist_editor_keymap,
)
from chrys.foundation.events.types import (
    ApprovalModeUpdated,
    ApprovalResponse,
    Error,
    ExecutionChanged,
    InvocationDelegationsDrained,
    InvocationEvent,
    InvocationPaused,
    InvocationProgress,
    InvocationResumed,
    InvocationSettled,
    InvocationStarted,
    SessionTransitionResult,
)
from chrys.foundation.i18n import DisplaySequence, Localizer, MessageRef, msg
from chrys.foundation.models.ask_user import AskUserAnswer
from chrys.foundation.models.hook_confirmations import HookConfirmationAnswer
from chrys.foundation.platform import get_platform, safe_getcwd
from chrys.foundation.text.draft_references import iter_reference_labels
from chrys.foundation.util.abandonable import run_abandonable
from chrys.sdk import ApprovalDefaultWrite, ApprovalMode, ApprovalModes
from chrys.service.mutations.live_diff import LiveDiffOwner, LiveDiffTracker
from chrys.service.profiles.models.resolver import model_for_agent
from chrys.service.profiles.models.schema import UNCONFIGURED_MODEL_ID, is_model_profile_selectable
from chrys.service.session.sub_agent_transcript import load_persisted_sub_agent_transcript
from chrys.service.state.store import ChatSessionMeta, SessionMeta

if TYPE_CHECKING:
    from textual.app import ComposeResult
    from textual.notifications import SeverityLevel
    from textual.theme import Theme

    from chrys.app.tui.app import ChrysApp
    from chrys.app.tui.i18n import LocaleController
    from chrys.app.tui.notifications import NotificationService
    from chrys.app.tui.notifications.settings import NotificationSettings
    from chrys.app.tui.screens.dialogs.editor import EditorDialogResult
    from chrys.app.tui.screens.main.workspace_actions import WorkspaceSwitchChoice
    from chrys.app.tui.screens.sessions import SessionPick
    from chrys.app.tui.screens.themes import ThemeEditorPanel
    from chrys.app.tui.screens.themes.picker import ThemesScreen
    from chrys.app.tui.theme_loader import UserThemeScan
    from chrys.app.tui.themes.store import ThemeFileRevision, UserThemeStore
    from chrys.app.update_check import UpdateNotice
    from chrys.foundation.config.settings_store import PersistResult, SettingsHandle
    from chrys.foundation.events.bus import EventBus
    from chrys.foundation.events.types import SessionNew, SessionSaved
    from chrys.foundation.models.background_tasks import BackgroundTaskView
    from chrys.foundation.models.hook_runs import HookRunDetail, HookRunRecord
    from chrys.foundation.models.workspace import Workspace
    from chrys.foundation.text.draft_references import DraftReference
    from chrys.orchestration.engine.engine import AgentEngine
    from chrys.service.profiles.agents.registry import AgentProfileRegistry
    from chrys.service.profiles.agents.schema import AgentProfile
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from chrys.service.prompt_shortcuts import PromptShortcut
    from chrys.service.session.sub_agent_transcript import PersistedSubAgentTranscript
    from chrys.service.state.store import StateStore
    from chrys.service.workspaces.registry import RegistrySnapshot


logger = logging.getLogger(__name__)

type StartupRestore = Literal["restored", "declined", "failed"] | Error
"""Startup restore result; ``declined`` means the user chose no folder for a session whose folder is gone."""

_PLUGIN_APPLY = msg("tui.plugins.apply", fallback="Apply plugin changes?")
_PLUGIN_TEST = msg("tui.plugins.test", fallback="Run this plugin test once?")
_BYPASS_STARTUP_WARNING = msg(
    "tui.startup.approval.bypass",
    fallback="Approval mode is bypass. Tool calls will run without asking for approval.",
)
_TARGET_CHANGED = msg(
    "tui.prompt_card.target_changed",
    fallback="The shortcut's agent or model changed or is unavailable, so this shortcut was not sent. Check and try again.",
)
_SHORTCUTS_LOADING = msg(
    "tui.prompt_shortcuts.loading",
    fallback="Prompt shortcuts are still being read; press Enter again in a moment.",
)
_SHORTCUTS_LOADING_TAB = msg(
    "tui.prompt_shortcuts.loading_tab",
    fallback="Prompt shortcuts are still being read; press Tab again in a moment.",
)
_SESSIONS_BINDING = msg("tui.binding.sessions", fallback="Sessions")
_AGENTS_BINDING = msg("tui.binding.agents", fallback="Agents")
_MODELS_BINDING = msg("tui.binding.models", fallback="Models")
_LOGS_BINDING = msg("tui.binding.logs", fallback="Logs")
_HELP_BINDING = msg("tui.binding.help", fallback="Help")
_SIDEBAR_BINDING = msg("tui.binding.sidebar", fallback="Sidebar")
_THEMES_BINDING = msg("tui.binding.themes", fallback="Themes")
_SETTINGS_BINDING = msg("tui.binding.settings", fallback="Settings")
_RELOAD_FINALIZE_FAILED = msg(
    "tui.settings.reload_finalize_failed", fallback="Could not finish saving the Settings panel. Reload stopped."
)
_WORKFLOW_FILE_DIFF = msg("tui.diff.workflow_path", fallback="Use /diff without a path to view workflow changes.")
_WORKFLOW_RELOAD_BUSY = msg(
    "tui.settings.reload_workflow_busy", fallback="Wait for the workflow run to finish before reloading settings."
)
_THEME_EDITOR_RELOAD_BUSY = msg(
    "tui.settings.reload_theme_editor_busy", fallback="Close the theme editor before reloading settings."
)

_SETTINGS_FAILURE_SECONDS = 5
_SETTINGS_REJECTED = msg(
    "tui.settings.save_rejected",
    fallback="Could not save settings; the store rejected: {keys}.",
)
_BREAK_BINDING = msg("tui.binding.break_agent", fallback="Break")
_SHELL_TO_BACKGROUND_BINDING = msg("tui.binding.shell_to_background", fallback="Move to background")
_BACKGROUND_FULL_TITLE = msg("tui.background.full.title", fallback="Too many background tasks")
_BACKGROUND_FULL = msg(
    "tui.background.full.message",
    fallback="The command keeps running here. Stop a background task in the Tasks tab, then try again.",
)
_TRAJECTORY_BINDING = msg("tui.binding.trajectory", fallback="Trajectory")
_CHAT_PAGE_UP_BINDING = msg("tui.binding.chat_page_up", fallback="Chat Page Up")
_CHAT_PAGE_DOWN_BINDING = msg("tui.binding.chat_page_down", fallback="Chat Page Down")
_CHAT_SCROLL_BOTTOM_BINDING = msg("tui.binding.chat_scroll_bottom", fallback="Chat Scroll Bottom")
_EDITOR_DRAFT_TOO_LARGE_TITLE = msg(
    "tui.editor.title.draft_too_large",
    fallback="Draft too large for editor",
)
_EDITOR_DRAFT_TOO_LARGE = msg(
    "tui.editor.draft_too_large",
    fallback="Editor supports drafts up to {limit} characters.",
)
_MODEL_UNCONFIGURED_TITLE = msg("tui.model_guard.title", fallback="Model not configured or selected")
_MODEL_UNCONFIGURED_MESSAGE = msg(
    "tui.model_guard.message",
    fallback="Your message was not sent. Configure and select a model to get started.",
)
_MODEL_UNCONFIGURED_SETUP = msg("tui.model_guard.button.setup", fallback="Set up model")

TEXTUAL_BACKGROUND_REFRESH_FORK_VERSION = "8.2.7"
"""The Textual release whose private ``Screen._compositor_refresh`` ``MainScreen`` mirrors."""


# Work arguments can be whole prompts; worker descriptions show them abbreviated.
_WORK_ARGUMENT_REPR = reprlib.Repr(maxstring=60, maxother=60)


def _describe_work(work: Callable[[], Awaitable[object]]) -> tuple[str, str]:
    """Name and describe a worker after its work, as ``@work`` did: ``method(args)``."""
    target: Callable[..., object] = work
    args: tuple[object, ...] = ()
    keywords: dict[str, object] = {}
    if isinstance(work, partial):
        target, args, keywords = work.func, work.args, work.keywords
    name = target.__name__ if isinstance(target, FunctionType | MethodType) else type(target).__name__
    arguments = [
        *(_WORK_ARGUMENT_REPR.repr(arg) for arg in args),
        *(f"{key}={_WORK_ARGUMENT_REPR.repr(value)}" for key, value in keywords.items()),
    ]
    return name, f"{name}({', '.join(arguments)})"


def _quote_transcript(widget: Widget) -> ChatPanel | BtwPage | None:
    """The transcript a quote of *widget*'s text comes from: the main chat or the side question's page."""
    return next((node for node in widget.ancestors_with_self if isinstance(node, ChatPanel | BtwPage)), None)


def _folded() -> bool:
    return False


@dataclass(slots=True)
class _HistorySelectionPreparation:
    panel: ChatPanel
    selection: object
    selection_range: HistorySelectionRange
    actions: dict[Hashable, Callable[[], object]]
    cancel: Callable[[], None] | None = None


class MainScreen(RightClickScreenCopyMixin, Screen):
    """Primary chat screen with header, chat panel, side panel, input bar, and footer."""

    BINDINGS: ClassVar[list] = [
        localized_binding("ctrl+b", "interrupt", _BREAK_BINDING, show=False),
        localized_binding("ctrl+t", "shell_to_background", _SHELL_TO_BACKGROUND_BINDING, show=False),
        localized_binding("f1", "sessions", _SESSIONS_BINDING, priority=True),
        localized_binding("f2", "agents_config", _AGENTS_BINDING, priority=True),
        localized_binding("f4", "models_config", _MODELS_BINDING, priority=True),
        localized_binding("f6", "show_log_viewer", _LOGS_BINDING, priority=True),
        localized_binding("f8", "open_guide", _HELP_BINDING, priority=True),
        Binding("ctrl+r", "prompt_history", show=False, priority=True),
        localized_binding("f9", "pick_theme", _THEMES_BINDING, priority=True),
        localized_binding("f10", "settings", _SETTINGS_BINDING, priority=True),
        localized_binding("f12", "toggle_trajectory_dashboard", _TRAJECTORY_BINDING, show=True, priority=True),
        # Hidden from the footer keys: the sandbox indicator in the same row shows the state.
        localized_binding("ctrl+g", "toggle_sidebar", _SIDEBAR_BINDING, priority=True),
        localized_binding("pageup", "chat_page_up", _CHAT_PAGE_UP_BINDING, show=False, priority=True),
        localized_binding("pagedown", "chat_page_down", _CHAT_PAGE_DOWN_BINDING, show=False, priority=True),
        localized_binding(
            "ctrl+end",
            "chat_scroll_bottom",
            _CHAT_SCROLL_BOTTOM_BINDING,
            show=False,
            priority=True,
        ),
        # Shown only while a surface other than the chat (F12 trajectory) fills the main area.
        localized_binding("escape", "go_back", BACK_BINDING, priority=True),
        Binding("escape", "escape", show=False, priority=True),
        localized_binding("ctrl+q", "quit", QUIT_BINDING, show=False, priority=True),
    ]

    CSS_PATH = "screen.tcss"

    agent_running_state: reactive[bool] = reactive(False, init=False, always_update=True)
    agent_loading_state: reactive[bool] = reactive(False, init=False, always_update=True)
    transition_busy_state: reactive[bool] = reactive(False, init=False)
    has_messages_state: reactive[bool] = reactive(False, init=False, always_update=True)
    header_subtitle_parts: reactive[tuple[str, ...]] = reactive(())
    header_approval_mode: reactive[ApprovalMode] = reactive(ApprovalMode.MANUAL, always_update=True)
    chat_profile_name: reactive[str] = reactive("")
    chat_session_id: reactive[str] = reactive("")
    chat_session_title: reactive[str] = reactive("")
    chat_workspace_cwd: reactive[str] = reactive("")
    chat_workspace_branch: reactive[str] = reactive("")
    context_usage_state: reactive[ContextUsageState | None] = reactive(None, always_update=True)
    todo_state: reactive[TodoListState | None] = reactive(None, always_update=True)
    background_tasks_state: reactive[tuple[BackgroundTaskView, ...]] = reactive(())
    shell_mode_state: reactive[bool] = reactive(False, init=False)
    _reactive_state_initialized: bool = False

    def __init__(
        self,
        event_bus: EventBus,
        state_store: StateStore | None = None,
        agent_registry: AgentProfileRegistry | None = None,
        model_registry: ModelProfileRegistry | None = None,
        active_model_profile_id: str = "",
        apply_saved_model_on_restore: bool = True,
        workspace_mru_max_entries: int = DEFAULT_WORKSPACE_MRU_MAX_ENTRIES,
        editor_keymap: EditorMode | str = EditorMode.STANDARD,
        trajectory_verify_commands: str = DEFAULT_TRAJECTORY_VERIFY_COMMANDS,
        *,
        engine_provider: Callable[[], AgentEngine] | None,
        settings_handle: SettingsHandle | None = None,
        localization: TranscriptLocalizationPort | None = None,
        locale_controller: LocaleController | None = None,
        on_editor_keymap_changed: Callable[[str], None] | None = None,
        approval_mode: ApprovalMode = ApprovalMode.MANUAL,
        reset_program_status: Callable[[], None] | None = None,
    ) -> None:
        self._services = MainScreenServices(
            bus=event_bus,
            settings_handle=settings_handle,
            state_store=state_store,
            agent_registry=agent_registry,
            model_registry=model_registry,
            active_model_profile_id=active_model_profile_id,
            apply_saved_model_on_restore=apply_saved_model_on_restore,
            engine_provider=engine_provider,
            workspace_mru_max_entries=workspace_mru_max_entries,
        )
        self._state = MainScreenState()
        self._state.session.on_transition_change = self._on_foreground_transition_changed
        self._reset_program_status = reset_program_status or (lambda: None)
        self._editor_mode = EditorMode.parse(editor_keymap)
        self._trajectory_verify_commands = trajectory_verify_commands
        self._on_editor_keymap_changed = on_editor_keymap_changed
        self._localization = localization
        self._locale_controller = locale_controller
        self._gc_freeze_participants: tuple[GcFreezeParticipant, ...] = ()
        self.theme_editor: ThemeEditorPanel | None = None
        self._theme_editor_opening = False
        self._manual_reload_themes: UserThemeScan | None = None
        self._quitting = False
        self._settings_failures_reported = 0
        self._manual_reloads_running = 0
        self._shell_requested_after_editor = False
        # Seeded with the engine's launch mode: the startup ApprovalModeUpdated
        # sync then confirms what the header already shows, instead of
        # flipping a placeholder and toasting a change nobody made.
        self._state.runtime.approval_mode = approval_mode
        self._settings_persistence_queue = self._new_settings_persistence()
        super().__init__()
        self.set_reactive(MainScreen.header_approval_mode, approval_mode)
        self._reactive_state_initialized = True

        # Live mutation tracking for /diff during agent runs.
        self._live_diff = LiveDiffTracker()

        # Handler instances
        self._view_adapter = MainScreenViewAdapter(
            self,
            state=self._state,
            state_store=self._services.state_store,
            locale_controller=self._locale_controller,
        )
        self._session_title = SessionTitleController(
            run=self._state.run,
            app=lambda: self.app,
            workspace_cwd=self._workspace_cwd,
            show_display_title=self._show_session_title,
            set_interval=self.set_interval,
            current_session_id=lambda: self.chat_session_id,
            push_screen=self._view_adapter.push_screen,
            start_custom_title_save=lambda title, session_id: self._start_worker(
                partial(self._sessions.apply_custom_session_title, title, session_id)
            ),
            session_dir=self._session_dir_for,
            animations_enabled=lambda: self.app.animation_level != "none",
            attention=lambda: self._events.attention_mark(),  # noqa: PLW0108 — _events is built below
            locale_controller=self._locale_controller,
        )
        self._workspace_branch = WorkspaceBranchController(
            workspace=self._state.workspace,
            workspace_cwd=self._workspace_cwd,
            displayed_cwd=lambda: self.chat_workspace_cwd or self._workspace_cwd(),
            show_branch=self._show_workspace_branch,
            set_timer=self.set_timer,
            set_interval=self.set_interval,
            call_from_thread=lambda callback: self.app.call_from_thread(callback),  # noqa: PLW0108 — app bound later
        )
        self._workspace_order: WorkspaceOrder | None = None
        self._workspace_refining: WorkspaceOrder | None = None
        self._workspace_panel: WorkspacePanel | None = None
        self._workspace_refresh_pending = False
        self._workspace_refresh_requested = False
        self._workspace_probes: set[tuple[str, tuple[str, ...]]] = set()
        self._workspace_indicator_folder_key: tuple[str, tuple[str, ...]] | None = None
        self._missing_workspace_folders: frozenset[str] = frozenset()
        self._runtime_info = RegistryRuntimeInfoProvider(self._services)
        self._config_actions = RuntimeConfigController(
            state=self._state,
            services=self._services,
            view=self._view_adapter,
            callbacks=RuntimeConfigCallbacks(
                approvals=ApprovalModes(event_bus, reserve_write=self._save_approval_default),
                start_worker=self._start_worker,
                set_profile_display=self._set_profile_display,
                update_subtitle=self._update_subtitle,
                debug=self._debug,
                notification_service=self._notification_service,
                settings_coordinator=self._settings_coordinator,
                pick_model=lambda profile_id: self._input_flow.pick_model(profile_id=profile_id),
                user_picked=self._on_user_picked_agent_or_model,
            ),
            profile_descriptions=self._runtime_info,
            locale_controller=self._locale_controller,
        )
        self._workspace_actions = WorkspaceController(
            state=self._state,
            services=self._services,
            view=self._view_adapter,
            callbacks=WorkspaceCallbacks(
                start_worker=self._start_worker,
                debug=self._debug,
                allow_change=lambda: self._workflow.browser.request_workspace_change(),  # noqa: PLW0108 — constructed later
                selected_cwd=lambda: self._workflow.workdir if self._workflow.workflow_mode else "",
                is_topmost=lambda: self.app.screen is self,
                apply_workflow_cwd=self._apply_workflow_cwd,
                workflow_mode=lambda: self._workflow.workflow_mode,
                finish_transition=lambda result: self._events.finish_transition(result),  # noqa: PLW0108 — constructed later
                start_new_session=lambda event, check: self._sessions.create_new_session(
                    event, confirmation_is_current=check
                ),
            ),
            locale_controller=self._locale_controller,
        )
        self._workspace_picker = WorkspacePickerController(
            state=self._state,
            services=self._services,
            view=self._view_adapter,
            start_worker=self._start_worker,
            cwd=self._workspace_cwd,
            refresh=self._refresh_workspace,
            snapshot=lambda: self._workspace_snapshot,
            order=lambda: self._workspace_order,
            apply_order=self._workspace_picker_read,
            allow_change=lambda: self._workflow.browser.request_workspace_change(),  # noqa: PLW0108 — constructed later
            start_session=self._start_workspace_session,
            confirm_switch=self._confirm_workspace_switch,
            workflow_mode=lambda: self._workflow.workflow_mode,
            is_topmost=lambda: self.app.screen is self,
            wait_after_edit=self._wait_after_workspace_edit,
            apply_change=self._workspace_actions.apply_change,
            locale_controller=self._locale_controller,
        )
        self._copy_actions = CopyActionController(view=self._view_adapter, debug=self._debug)
        self._chat_selection = ChatSelectionController(self)
        self._fallback_select_state: SelectState | None = None
        self._fallback_select_snapshot: FallbackHistorySelection | None = None
        self._history_selection_panel: ChatPanel | None = None
        self._history_selection_preparation: _HistorySelectionPreparation | None = None
        # The text the pill offers to quote, snapshotted when its drag ended.
        self._pending_quote_pick: tuple[str, ChatPanel | BtwPage, int | None, tuple[Widget, ...]] | None = None
        # Where the drag is and the transcript it quotes, recorded on every selection update.
        self._quote_pointer: Offset | None = None
        self._quote_area: ChatPanel | BtwPage | None = None
        # The pill itself: ``arrange`` reads it every frame, so no query.
        self._quote_pill: QuoteSelectionPopup | None = None
        self._diff_controller = self._new_diff_controller()
        self._diff_preview = DiffPreviewController(
            diff=self._diff_controller,
            owner=lambda: (self.chat_session_id, self._services.session_generation(), self._workspace_cwd()),
            visible=self._diff_preview_visible,
            show=lambda entries: self.query_one(SidebarChatPanel).set_entries(entries),
            start_worker=self._start_worker,
        )
        self._rollback_controller = self._new_rollback_controller()
        self._navigation = self._new_navigation_controller()
        self._tool_actions = ToolActionBridge(events=self._services.session_events, debug=self._debug)
        self._events = BackendEventHandler(
            state=self._state,
            services=self._services,
            view=self._view_adapter,
            callbacks=BackendEventCallbacks(
                can_open_dialog=lambda: self.app.screen is self,
                pending_changed=self._approval_pending_changed,
                apply_delegation=self._apply_delegation,
                has_paused_delegation=lambda: self.query_one(ChatPanel).has_paused_delegation,
                accept_approval_update=self._accept_approval_update,
                route_session_error=self._route_session_error,
                reset_rollback_request=self._rollback_controller.reset_pending,
                prompt_missing_working_dir=self._workspace_actions.prompt_missing_working_dir,
                set_agent_running=self._set_agent_running,
                set_agent_loading=self._set_agent_loading,
                set_has_messages=self._set_has_messages,
                set_profile_display=self._set_profile_display,
                set_active_model_profile_id=self._set_active_model_profile_id,
                set_creating_new_session=self._set_creating_new_session,
                set_restoring_session=self._set_restoring_session,
                set_workspace_cwd=self._set_workspace_cwd,
                refresh_git_branch=self._workspace_branch.schedule_refresh,
                update_subtitle=self._update_subtitle,
                update_toc=self._update_toc,
                on_session_fork_error=lambda event, message, severity: self._sessions.on_session_fork_error(
                    event,
                    message=message,
                    severity=severity,
                ),
                handle_approval_response=self._handle_approval_response,
                handle_ask_user_response=self._handle_ask_user_response,
                publish_hook_confirmation_answer=self._publish_hook_confirmation_answer,
                question_inline_preferred=self._question_inline_preferred,
                approval_defer_while_judging=self._approval_defer_while_judging,
                approval_timeout_seconds=self._approval_timeout_seconds,
                post_gc_message=self.post_message,
                debug=self._debug,
                refresh_model_indicator=self._refresh_model_indicator,
                refresh_diff_preview=self._refresh_diff_preview,
                refresh_rollback_targets=lambda: self._start_worker(self._rollback_controller.refresh_rollback_targets),
                refresh_notification_settings=self._refresh_notification_settings,
                refresh_trajectory_verify_commands=self._refresh_trajectory_verify_commands,
                refresh_workspace=self._refresh_session_workspace,
                settings_reloaded=self._on_settings_reloaded_for_panel,
                follow_manual_reload=self._follow_manual_reload,
            ),
            runtime_info=self._runtime_info,
            live_diff=self._live_diff,
            locale_controller=self._locale_controller,
        )
        self._sessions = SessionHandler(
            state=self._state,
            services=self._services,
            view=self._view_adapter,
            callbacks=SessionCallbacks(
                set_agent_loading=self._set_agent_loading,
                set_has_messages=self._set_has_messages,
                set_creating_new_session=self._set_creating_new_session,
                set_restoring_session=self._set_restoring_session,
                set_profile_display=self._set_profile_display,
                set_active_model_profile_id=self._set_active_model_profile_id,
                set_workspace_cwd=self._set_workspace_cwd,
                update_subtitle=self._update_subtitle,
                update_toc=self._update_toc,
                discard_suggestion_file_index=self._discard_suggestion_file_index,
                start_worker=self._start_worker,
                post_gc_message=self.post_message,
                debug=self._debug,
                refresh_model_indicator=self._refresh_model_indicator,
                refresh_diff_preview=self._refresh_diff_preview,
                reset_rollback_request=self._rollback_controller.reset_pending,
                refresh_workspace=self._refresh_session_workspace,
                finish_transition=self._events.finish_transition,
                session_saved=self._workspace_session_saved,
                session_loaded=self._workspace_session_loaded,
                session_list_changed=self._workspace_sessions_changed,
                choose_missing_working_dir=partial(self._workspace_actions.choose_replacement_dir, reason="restore"),
                confirm_workspace_leave=self._workspace_actions.confirm_workspace_leave,
                confirm_stopping_background_tasks=self._confirm_stopping_background_tasks,
                workflow_mode=lambda: self._workflow.workflow_mode,
            ),
            agent_load=self._events,
            runtime_info=self._runtime_info,
            profile_descriptions=self._runtime_info,
            locale_controller=self._locale_controller,
        )
        self._slash_actions = self._new_slash_command_actions()
        self._prompt_card = self._new_prompt_card_controller()
        self._suggestions = SuggestionHandler(
            state=self._state,
            services=self._services,
            view=self._view_adapter,
            command_actions=self._slash_actions,
            callbacks=SuggestionCallbacks(
                notify_warning=self._warn_slash_command,
                start_worker=self._start_worker,
                submit_user_text=self._submit_user_text,
                start_agent_profile_switch=self._config_actions.start_agent_profile_switch,
                start_model_profile_switch=self._switch_model_profile,
            ),
            buddy_view=self._view_adapter,
            locale_controller=self._locale_controller,
        )
        self._shell_mode_controller = ShellModeController(
            state=self._state,
            shell_view=self._view_adapter,
            focus_view=self._view_adapter,
            set_shell_mode_state=self._set_shell_mode_state,
            panel_focus_changed=self._sync_sidebar_tab_strip_focus,
            dismiss_suggestions=self._suggestions.dismiss_suggestions,
            debug=self._debug,
        )
        self._input_flow = InputFlowController(
            state=self._state,
            services=self._services,
            view=self._view_adapter,
            start_worker=self._start_worker,
            handle_agent_message=self._events.on_agent_message,
            handle_agent_content=self._events.on_agent_content,
            handle_error=self._events.on_error,
            handle_turn_event=self._events.apply_turn_event,
            handle_answer_withdrawn=self._events.on_answer_withdrawn,
            set_agent_running=self._set_agent_running,
            set_has_messages=self._set_has_messages,
            clear_workspace_marker=self._clear_workspace_marker_for_user_message,
            clear_pending_questions=self._events.clear_pending_questions,
            commit_profile_switch_marker=self._commit_profile_switch_marker,
            post_gc_message=self.post_message,
            debug=self._debug,
            pending_switch=self._prompt_card.pending_switch,
            model_left_out=self._prompt_card.model_left_out,
            show_error_notice=self._events.notify_held_error,
        )
        self._subscriptions = main_screen_handlers(
            events=self._events,
            sessions=self._sessions,
            execution_handler=self._on_execution_changed,
            prompt_commands_running_handler=self._input_flow.on_prompt_commands_running,
            prompt_commands_ended_handler=self._input_flow.on_prompt_commands_ended,
        )
        self._workflow_panel = WorkflowPanel(locale_controller=self._locale_controller)
        self._btw = BtwController(
            bus=self._services.bus,
            panel=BtwPanel(locale_controller=self._locale_controller),
            current_session_id=self._view_adapter.current_chat_session_id,
            focus_input=lambda: self.query_one(InputBar).focus_input(),
        )
        self._workflow = WorkflowController(
            services=self._services,
            panel=self._workflow_panel,
            cwd=self._workspace_cwd,
            # Keep projection callbacks on MainScreen's pump. call_after_refresh
            # forwards to the active modal, which can close with a refresh still queued.
            schedule=self.call_later,
            sync_chrome=self._sync_workflow_chrome,
            sync_terminal_title=self._session_title.set_workflow_tab,
            reset_program_status=self._reset_program_status,
            locale_controller=self._locale_controller,
        )
        self._workflow_timer: Timer | None = None
        self._trajectory_binding_available = True
        self._execution_binding_busy = False
        self.chat_workspace_cwd = self._workspace_cwd()

    def _new_settings_persistence(self) -> SettingsPersistenceQueue:
        return SettingsPersistenceQueue(
            notify_failure=self._notify_settings_failure,
            notify_rejected=self._notify_settings_rejected,
            logger=logger,
            on_written=self._on_settings_written,
            save_delay_seconds=SETTINGS_SAVE_DELAY_SECONDS,
            flush_lock_timeout_seconds=SETTINGS_FLUSH_LOCK_TIMEOUT_SECONDS,
        )

    def _settings_persistence(self) -> SettingsPersistenceQueue:
        """The one debounced writer for every panel-owned setting, built on first use."""
        persistence = self.__dict__.get("_settings_persistence_queue")
        if not isinstance(persistence, SettingsPersistenceQueue):
            persistence = self._new_settings_persistence()
            self.__dict__["_settings_persistence_queue"] = persistence
        return persistence

    def _settings_coordinator(self) -> SettingsCoordinator:
        """Process-level state behind the Settings dialog, built on first use.

        Lazy for the same reason as the queue: most sessions never open the
        panel. The RESTART baseline it captures is the same whenever it is
        taken — those values are held in force for the life of the process.
        """
        coordinator = self.__dict__.get("_settings_coordinator_instance")
        if not isinstance(coordinator, SettingsCoordinator):
            coordinator = self._new_settings_coordinator()
            self.__dict__["_settings_coordinator_instance"] = coordinator
        return coordinator

    def _switch_locale_for_panel(self, requested_locale: str) -> None:
        """The panel's locale row goes through the same action as the picker and
        ``/language``: a bundle that fails to load is reported the same way, and
        the coordinator then reprojects the row from what is still in force."""
        self._navigation.set_language(requested_locale)

    def _apply_trajectory_verify_commands(self, value: str) -> None:
        app = cast("ChrysApp", self.app)
        app.settings_handle.override(trajectory_verify_commands=value)
        self._trajectory_verify_commands = value
        self.query_one(TrajectoryDashboard).set_verify_commands(value)

    def _apply_approval_allow_git_writes(self, value: bool) -> None:
        cast("ChrysApp", self.app).settings_handle.override(approval_allow_git_writes=value)

    def _apply_approval_defer_while_judging(self, value: bool) -> None:
        """Put the choice in force; requests already waiting keep the choice they arrived under."""
        cast("ChrysApp", self.app).settings_handle.override(approval_defer_while_judging=value)

    def _approval_timeout_seconds(self) -> int:
        return cast("ChrysApp", self.app).settings_handle.settings.approval_timeout_seconds

    def _approval_defer_while_judging(self) -> bool:
        return cast("ChrysApp", self.app).settings_handle.settings.approval_defer_while_judging

    def _refresh_trajectory_verify_commands(self) -> None:
        """Re-project the word list a reload only installed into the handle.

        Reads the effective value rather than routing through the panel apply:
        recording a reload as an override would credit it to the runtime layer
        and pin it over every later reload.
        """
        value = cast("ChrysApp", self.app).settings_handle.settings.trajectory_verify_commands
        if value == self._trajectory_verify_commands:
            return
        self._trajectory_verify_commands = value
        self.query_one(TrajectoryDashboard).set_verify_commands(value)

    def _new_settings_coordinator(self) -> SettingsCoordinator:
        app = cast("ChrysApp", self.app)

        return SettingsCoordinator(
            services=self._services,
            settings_handle=app.settings_handle,
            queue=self._settings_persistence(),
            view=self._view_adapter,
            locale_controller=self._locale_controller,
            callbacks=SettingsCoordinatorCallbacks(
                apply_theme=app.apply_theme_setting,
                switch_locale=self._switch_locale_for_panel,
                apply_trajectory_verify_commands=self._apply_trajectory_verify_commands,
                apply_approval_allow_git_writes=self._apply_approval_allow_git_writes,
                apply_approval_defer_while_judging=self._apply_approval_defer_while_judging,
                list_themes=lambda: sorted(app.available_themes),
                save_notifications=self._schedule_notification_settings_save,
                notification_service=self._notification_service,
                reload_settings=self._config_actions.reload_settings,
                turn_lifecycle_task=self._services.turn_lifecycle_task,
                turn_in_progress=lambda: self._state.run.agent_running or self._services.execution_busy(),
            ),
        )

    def _existing_settings_coordinator(self) -> SettingsCoordinator | None:
        """The coordinator if the panel has ever been opened; never builds one.

        Successful approval writes update the shared settings handle even before
        the panel is opened. Only an existing panel needs projection feedback.
        """
        coordinator = self.__dict__.get("_settings_coordinator_instance")
        return coordinator if isinstance(coordinator, SettingsCoordinator) else None

    def _on_settings_written(self, result: PersistResult) -> None:
        result.confirm(cast("ChrysApp", self.app).settings_handle)
        coordinator = self._existing_settings_coordinator()
        if coordinator is not None:
            coordinator.on_written(result)

    def _follow_manual_reload(self) -> None:
        """Put what the files now say on screen. Showing a value is not choosing it: nothing is written or overlaid."""
        app = cast("ChrysApp", self.app)
        if self._manual_reload_themes is not None:
            app.follow_user_themes(self._manual_reload_themes)
        self._navigation.follow_language()
        self._editor_mode = EditorMode.parse(app.settings_handle.settings.editor_keymap)
        self._suggestions.refresh_prompt_shortcuts()

    async def _save_approval_default(self, mode: str) -> ApprovalDefaultWrite:
        handle = cast("ChrysApp", self.app).settings_handle

        def receipt(saved: bool) -> ApprovalDefaultWrite:
            if not saved:
                self._report_settings_save_failure(APPROVAL_SAVE_FAILED.bind())
            return ApprovalDefaultWrite(
                saved=saved,
                effective_mode=handle.settings.default_approval_mode,
                from_env=handle.approval_default_from_env,
            )

        return await self._settings_persistence().persist_immediately({"approval.default_mode": mode}, receipt)

    def _on_settings_reloaded_for_panel(self) -> None:
        coordinator = self._existing_settings_coordinator()
        if coordinator is not None:
            coordinator.on_reloaded()

    def _notify_settings_failure(self, exc: Exception) -> None:
        self._report_settings_save_failure(config_error_display(exc))

    def _notify_settings_rejected(self, result: PersistResult) -> None:
        self._report_settings_save_failure(
            result.cleanup_confirmation_message()
            or _SETTINGS_REJECTED.bind(keys=DisplaySequence(tuple(result.rejected)))
        )

    def _report_settings_save_failure(self, reason: str | MessageRef) -> None:
        seconds = _SETTINGS_FAILURE_SECONDS
        self._view_adapter.notify(reason, title=SETTINGS_TITLE.bind(), severity="error", timeout=seconds)
        # The app may end before the toast was up long enough to read, or before it was painted at all.
        cast("ChrysApp", self.app).settings_save_failure = reason
        self._settings_failures_reported += 1
        if not self._app_is_ending():
            self.set_timer(seconds, partial(self._settings_failure_was_shown, self._settings_failures_reported))
        coordinator = self._existing_settings_coordinator()
        if coordinator is not None:
            coordinator.on_write_failed()

    def _settings_failure_was_shown(self, number: int) -> None:
        if number == self._settings_failures_reported and not self._app_is_ending():
            cast("ChrysApp", self.app).settings_save_failure = None

    def _app_is_ending(self) -> bool:
        return self._quitting or cast("ChrysApp", self.app).exiting

    def _workspace_cwd(self) -> str:
        """Return the TUI-tracked workspace cwd."""
        return self._state.workspace_marker.current_cwd or safe_getcwd()

    def _session_dir_for(self, session_id: str) -> Path | None:
        """Return *session_id*'s folder in the session store, or ``None`` without a store."""
        store = self._services.state_store
        return store.session_dir(session_id) if session_id and store is not None else None

    def _notification_service(self) -> NotificationService:
        return cast("ChrysApp", self.app).notification_service

    def _refresh_notification_settings(self) -> None:
        cast("ChrysApp", self.app).refresh_notification_settings()

    def _set_active_model_profile_id(self, profile_id: str) -> None:
        self._services.active_model_profile_id = profile_id

    def _set_profile_display(self, profile: str) -> None:
        self._state.runtime.profile = profile
        self.chat_profile_name = profile

    def _show_session_title(self, title: str) -> None:
        # ``chat_session_title`` is data-bound to the ChatPanel border.
        self.chat_session_title = title
        if composed_live(self):
            self._workspace_page().update_current_title(self.chat_session_id, title)

    def _set_workspace_cwd(self, cwd: str) -> None:
        self._state.workspace.current_cwd = cwd
        self._state.workspace_marker.current_cwd = cwd
        self._workspace_branch.configure(cwd)

    def _show_workspace_branch(self, branch: str) -> None:
        self.chat_workspace_branch = branch
        with contextlib.suppress(Exception):
            self.query_one(ChatPanel).set_workspace_branch(branch)

    def _set_creating_new_session(self, creating: bool) -> None:
        self._state.session.creating_new_session = creating
        if creating:
            self._session_title.clear_terminal_title_result()

    def _set_restoring_session(self, restoring: bool) -> None:
        self._state.session.restoring_session = restoring
        if restoring:
            self._session_title.clear_terminal_title_result()

    def _mark_suggestion_file_index_stale(self) -> None:
        self._suggestions.mark_file_index_stale()

    def _discard_suggestion_file_index(self) -> None:
        self._suggestions.discard_file_index()

    def _warn_slash_command(
        self,
        message: StatusMessage,
        title: StatusMessage = INVALID_COMMAND_TITLE_REF,
        timeout: float | None = 3,
    ) -> None:
        self._view_adapter.notify(message, title=title, severity="warning", timeout=timeout)

    def _language_localizer(self) -> Localizer:
        controller = self._locale_controller
        return Localizer(DEFAULT_LOCALE) if controller is None else controller.localizer

    def _has_selectable_model_profile(self) -> bool:
        """Return whether the registry offers at least one selectable model profile."""
        registry = self._services.model_registry
        return registry is not None and any(
            is_model_profile_selectable(profile) for profile in registry.list_profiles()
        )

    def _refresh_model_indicator(self) -> None:
        """Recompute the model tag from registry availability and confirmed runtime state."""
        details = self._state.runtime.details.model if self._state.runtime.details_confirmed else None
        state = compute_model_indicator_state(
            details,
            self._has_selectable_model_profile(),
            self._state.runtime.profile,
            self._language_localizer(),
            runtime_confirmed=self._state.runtime.details_confirmed,
        )
        self.query_one(StatusBar).set_model(state)
        # Every agent or model change lands here: the card measures itself again.
        self._prompt_card.on_session_changed()

    def refresh_localization(self) -> None:
        """Recompute screen-owned localized chrome text in place."""
        self._refresh_model_indicator()
        self._refresh_workspace_indicator()
        self.query_one(PromptCard).refresh_localization()
        if self._workflow.workflow_mode:
            self._workflow.request_refresh()

    def _available_languages(self) -> list[tuple[str, Content]]:
        localizer = self._language_localizer()
        return [
            (requested_locale, render_content(localizer, definition.bind()))
            for requested_locale, definition in LANGUAGE_OPTIONS
        ]

    def _current_language(self) -> str:
        controller = self._locale_controller
        return DEFAULT_LOCALE if controller is None else controller.requested_locale

    def _unknown_language_warning(self, requested_locale: str) -> str:
        return render_str(
            self._language_localizer(),
            LANGUAGE_UNKNOWN_LOCALE.bind(locale=requested_locale),
        )

    def _open_plugins(self, arg: str) -> None:
        self._start_worker(partial(self._manage_plugins, arg))

    async def _manage_plugins(self, arg: str) -> None:
        import shlex

        from rich.text import Text

        from chrys.app.parsing import default_to_list
        from chrys.app.plugin_extensions import planned_bindings
        from chrys.app.plugin_management import Preview, preview_command
        from chrys.app.plugin_summary import PluginSummary
        from chrys.app.tui.screens.dialogs.confirm import SESSION_IN_USE_OK, NoticeDialog
        from chrys.app.tui.screens.dialogs.plugins import PLUGIN_TITLE, PluginManager
        from chrys.foundation.i18n.formatting import sanitize_legacy_block
        from chrys.foundation.platform.command_line import split_windows_command_line
        from chrys.service.plugins.plan import PlanDocument

        platform = get_platform()
        config = platform.config_dir
        cwd = Path(self._workspace_cwd())
        render = partial(render_str, self._language_localizer())
        registry = self._services.agent_registry
        agent = None
        try:
            argv = split_windows_command_line(arg) if platform.is_windows else shlex.split(arg)
            argv = default_to_list(argv)
            plan = None
            restored = None
            defaults = None
            if argv[0] == "list":
                agent = registry.get(self._config_actions.resolve_profile_name()) if registry else None
                preview_list = partial(
                    preview_command,
                    config,
                    cwd,
                    agent=(agent.name, agent.id) if agent else ("", ""),
                    context=self._config_actions.plugin_tool_context(),
                )
                result = await asyncio.to_thread(preview_list, argv)
                if argv == ["list"]:
                    global_result = await asyncio.to_thread(preview_list, ["list", "--scope", "user"])
                    if isinstance(global_result, dict):
                        defaults = global_result
            else:
                result = await asyncio.to_thread(preview_command, config, cwd, argv)
            if isinstance(result, Preview):
                if isinstance(result.operation, PlanDocument):
                    plan = result.operation
                    _, restored_view = await asyncio.to_thread(planned_bindings, config, plan)
                    restored = restored_view.plugins[0] if restored_view else None
                if self.app.screen is not self or Path(self._workspace_cwd()) != cwd:
                    return
                accepted = await self.app.push_screen_wait(
                    NoticeDialog(
                        title=_PLUGIN_TEST.bind() if result.purpose == "test" else _PLUGIN_APPLY.bind(),
                        message=PluginSummary(render).preview(result, restored=restored),
                        message_align="left",
                        default_cancel=True,
                        locale_controller=self._locale_controller,
                    )
                )
                if not accepted or Path(self._workspace_cwd()) != cwd:
                    return
                result = await result.confirm(config)

            def shortcut_route(alias: str) -> str:
                shortcut = self._suggestions.resolve_typed_name("/" + alias).shortcut
                return shortcut.plugin_pin.component_ref.qualified_route if shortcut and shortcut.plugin_pin else ""

            if "plugins" in result:
                if self.app.screen is not self or Path(self._workspace_cwd()) != cwd:
                    return
                editable = bool(
                    agent
                    and agent.id
                    and not agent.sub_agent_only
                    and agent.acp is None
                    and registry
                    and agent.name not in registry.managed
                )
                selected = await self.app.push_screen_wait(
                    PluginManager(result, cwd, render, shortcut_route, editable=editable, defaults=defaults)
                )
                if selected is None or self.app.screen is not self or Path(self._workspace_cwd()) != cwd:
                    return
                if (
                    editable
                    and agent
                    and registry
                    and self._config_actions.resolve_profile_name() == agent.name
                    and registry.get_native_profile(agent.name, agent.id) is agent
                ):
                    self._config_actions.open_agent_config_tab("plugins", plugin_id=selected)
                return
            body = PluginSummary(render).result(result, cwd, plan, restored=restored)
        except Exception as exc:
            body = Text(sanitize_legacy_block(str(exc)))
        if self.app.screen is self:
            self.app.push_screen(
                NoticeDialog(
                    title=PLUGIN_TITLE.bind(),
                    message=body,
                    message_align="left",
                    confirm_label=SESSION_IN_USE_OK.bind(),
                    cancel_label=None,
                    locale_controller=self._locale_controller,
                )
            )

    def _new_slash_command_actions(self) -> SlashCommandActions:
        return SlashCommandActions(
            list_themes=lambda: sorted(self.app.available_themes),
            get_theme=lambda: self.app.theme,
            apply_theme=self._view_adapter.apply_theme_setting,
            pick_theme=self.action_pick_theme,
            list_languages=self._available_languages,
            get_language=self._current_language,
            apply_language=self.action_set_language,
            pick_language=self.action_pick_language,
            render_unknown_language_warning=self._unknown_language_warning,
            debug_event=self._debug,
            new_session=self._create_new_session,
            clear_session=self._clear_current_session,
            quit_app=self.action_quit,
            resume_session=self._resume_session,
            fork_session=self._fork_current_session,
            ask_side_question=self.action_btw,
            browse_session_list=self.action_sessions,
            workflow_selection=self.action_workflow,
            run_plugin_command=self._open_plugins,
            open_guide=self._navigation.open_guide,
            edit_session_title=self._session_title.open_editor,
            apply_session_title=self._session_title.apply_custom_title,
            change_directory=self._workspace_actions.start_chdir,
            run_workspace_command=self._workspace_picker.run_command,
            is_workspace_assigned=lambda: self._state.workspace.membership is not None,
            list_workspace_choices=self._workspace_picker.argument_choices,
            refresh_workspace_choices=self._workspace_picker.open_argument_choices,
            copy_conversation=self._copy_agent_responses,
            fold_tools=self._toggle_fold,
            open_diff=self.action_show_diff,
            open_rollback=self.action_show_rollback,
            get_approval_mode=lambda: self._state.runtime.approval_mode.value,
            change_approval_mode=self._config_actions.start_approval_mode_change,
            configure_model=self._open_model_config,
            configure_agent=self._open_agent_config,
            configure_agent_tab=self._open_agent_config_tab,
            reload_settings=self._start_manual_reload,
            show_runtime_details=self.action_runtime_details,
            show_usage=self._config_actions.open_usage,
            configure_settings=self._open_settings,
            show_manual_pages=lambda pages, start_index: self._view_adapter.show_man_pages(
                pages,
                start_index=start_index,
            ),
            warn=self._warn_slash_command,
        )

    def action_btw(self, question: str) -> None:
        """Ask a side question, or reopen this session's completed questions."""
        if self._workflow.workflow_mode or self._state.transition_busy:
            return
        if not question.strip():
            self._btw.open_history(self.query_one(ChatPanel).session_id)
            return
        if self._btw.busy:
            self._warn_slash_command(BTW_BUSY.bind())
            self.query_one(InputBar).restore_draft(f"/btw {question}")
            return
        if self._model_unconfigured():
            self._show_model_unconfigured_dialog()
            return
        self._btw.ask(self.query_one(ChatPanel).session_id, question)

    @on(BtwPanel.FollowUpSubmitted)
    def _on_btw_follow_up_submitted(self, event: BtwPanel.FollowUpSubmitted) -> None:
        """The card's composer submitted a follow-up on the thread it shows."""
        event.stop()
        if self._workflow.workflow_mode or self._state.transition_busy:
            self._btw.panel.finish_follow_up_submit()
            return
        if self._model_unconfigured():
            self._btw.panel.finish_follow_up_submit()
            self._show_model_unconfigured_dialog()
            return
        self._btw.submit_follow_up(event.thread_id, event.text, draft=event.draft)

    @on(BtwPanel.InterruptRequested)
    def _on_btw_interrupt_requested(self, event: BtwPanel.InterruptRequested) -> None:
        """The composer's button turned to Stop: interrupt the round the card shows."""
        event.stop()
        self._btw.interrupt_running()

    @on(BtwPanel.Closed)
    def _on_btw_closed(self, event: BtwPanel.Closed) -> None:
        event.stop()
        self._btw.close_question()

    @on(BtwPanel.Navigate)
    async def _on_btw_navigate(self, event: BtwPanel.Navigate) -> None:
        event.stop()
        await self._btw.navigate(event.delta)

    @on(BtwPanel.Scrolled)
    def _on_btw_scrolled(self, event: BtwPanel.Scrolled) -> None:
        """The side answer's text moved away from a quote offer for it; its selection stays, as the chat's does."""
        event.stop()
        self._withdraw_quote_offer_from(event.page)

    def _diff_preview_visible(self) -> bool:
        if not composed_live(self):
            return False
        with contextlib.suppress(NoMatches):
            panel = self.query_one(SidebarChatPanel)
            return is_widget_shown_on_active_screen(panel) and preview_rows(1, panel.content_size.height) > 0
        return False

    def _refresh_diff_preview(self, reread: bool = True) -> None:
        if composed_live(self):
            self._diff_preview.request_refresh(reread=reread)

    def watch_chat_session_id(self) -> None:
        self._diff_controller.chat_session_changed(self.chat_session_id)
        self._refresh_diff_preview()

    @on(DiffPreview.RefreshRequested)
    def _on_diff_preview_refresh(self, event: DiffPreview.RefreshRequested) -> None:
        event.stop()
        self._diff_preview.screen_resumed()

    @on(DiffPreview.Opened)
    def _on_diff_preview_opened(self, event: DiffPreview.Opened) -> None:
        event.stop()
        self._diff_controller.show_diff(focus=DiffFocus(event.display_key))

    def _new_diff_controller(self) -> DiffController:
        return DiffController(
            services=self._services,
            live_diff=self._live_diff,
            view=self._view_adapter,
            workspace_cwd=self._workspace_cwd,
            is_agent_running=lambda: self._state.run.agent_running,
            run_generation=lambda: self._state.run.generation,
            session_generation=self._services.session_generation,
            turn_lifecycle_task=self._services.turn_lifecycle_task,
            turn_lifecycle_saved=self._services.was_turn_lifecycle_saved,
        )

    def _new_rollback_controller(self) -> RollbackController:
        def _reset_welcome_workspace_marker(cwd: str) -> None:
            self._state.workspace_marker.original_cwd = None
            self._set_workspace_cwd(cwd)

        return RollbackController(
            services=self._services,
            view=self._view_adapter,
            workspace_cwd=self._workspace_cwd,
            is_agent_busy=lambda: (
                self._state.run.agent_running
                or self._state.transition_busy
                or self._state.submit.active
                or self._services.execution_busy()
            ),
            is_agent_running=lambda: self._state.run.agent_running or self._state.transition_busy,
            current_session_id=self._view_adapter.current_chat_session_id,
            session_generation=self._services.session_generation,
            turn_lifecycle_task=self._services.turn_lifecycle_task,
            profile_name=lambda: self._state.runtime.profile,
            reset_welcome_workspace_marker=_reset_welcome_workspace_marker,
            refresh_diff_preview=self._refresh_diff_preview,
            set_has_messages=self._set_has_messages,
            post_gc_message=self.post_message,
            debug=self._debug,
            invalidate_file_index=self._mark_suggestion_file_index_stale,
            locale_controller=self._locale_controller,
            finish_transition=lambda result: self._events.finish_transition(result),  # noqa: PLW0108 — constructed later
            try_claim_transition=self._state.session.try_claim_transition,
            confirm_stopping_background_tasks=lambda turn: self._confirm_stopping_background_tasks(after_turn=turn),
        )

    def _set_interrupt_confirm_active(self, active: bool) -> None:
        self._state.overlays.interrupt_confirm_active = active

    def _new_navigation_controller(self) -> MainNavigationController:
        async def _flush_notifications() -> None:
            await self._flush_settings_save()

        async def _delete_current_and_new(session_id: str) -> None:
            await self._delete_session_and_new(session_id)

        async def _restore_session(selection: SessionPick) -> None:
            await self._restore_session_or_flash(selection)

        def _cancel_pending_injection() -> bool:
            # Deferred attribute lookup: the navigation controller is built
            # before the input-flow controller during screen construction.
            return self._input_flow.cancel_pending_injection()

        def _dismiss_suggestions() -> bool:
            if not self._suggestions_active_for_bindings():
                return False
            self._suggestions.dismiss_suggestions()
            return True

        return MainNavigationController(
            services=self._services,
            view=self._view_adapter,
            is_agent_loading=lambda: self._state.run.agent_loading,
            is_transition_busy=lambda: self._state.transition_busy,
            is_agent_running=lambda: self._state.run.agent_running or self._services.execution_busy(),
            is_submit_pending=lambda: self._state.submit.active or bool(self._workflow.awaiting_engine),
            is_workflow_mode=lambda: self._workflow.workflow_mode,
            has_messages=lambda: self._state.run.has_messages,
            is_dashboard_visible=self._dashboard_visible,
            set_interrupt_confirm_active=lambda active: MainScreen._set_interrupt_confirm_active(self, active),
            publish_interrupt=lambda: MainScreen._publish_interrupt(self),
            dismiss_suggestions=_dismiss_suggestions,
            cancel_pending_injection=_cancel_pending_injection,
            delete_current_and_new=_delete_current_and_new,
            restore_session=_restore_session,
            flush_notifications=_flush_notifications,
            start_worker=self._start_worker,
            debug=self._debug,
            locale_controller=self._locale_controller,
            background_tasks_running=lambda: self.background_tasks_running,
            confirm_stopping_background_tasks=partial(self._confirm_stopping_background_tasks, exiting=True),
        )

    def _start_worker(self, work: Callable[[], Awaitable[object]]) -> object:
        """Run *work* in a worker on this screen's event loop.

        As with ``@work``, the worker is named after its work, and the
        coroutine is made only when the worker starts, so a worker cancelled
        before it runs leaves nothing unawaited.
        """

        async def run() -> object:
            try:
                return await work()
            except NoMatches:
                if composed_live(self):
                    raise
                # The screen is going away (the app exits) and pruned its widgets while
                # the work awaited: nothing is left for it to update.
                return None

        name, description = _describe_work(work)
        return self.run_worker(run, name=name, description=description, thread=False)

    def show_update_notice(self, notice: UpdateNotice | None) -> None:
        """Startup-facing facade: tell about a newer release on the welcome screen, or stop telling."""
        self.query_one(ChatPanel).set_update_notice(notice)

    def set_startup_agent_loading(self, active: bool) -> None:
        """Startup-facing facade for setting agent loading state."""
        self._set_agent_loading(active)

    def set_startup_workspace_pending(self, pending: bool) -> None:
        """Show whether startup is waiting to open a session."""
        self._workspace_page().set_startup_pending(pending)

    def is_startup_agent_loading(self) -> bool:
        """Return whether startup still considers the agent loading."""
        return self._state.run.agent_loading

    def gc_freeze_block_reason(self) -> GcFreezeBlockReason | None:
        """Return the first active MainScreen or participant hard gate."""
        if self._state.run.agent_loading:
            return GcFreezeBlockReason.AGENT_LOADING
        if self._state.run.agent_running:
            return GcFreezeBlockReason.AGENT_RUNNING
        if scroll_gc_paused():
            return GcFreezeBlockReason.SCROLL_GC_PAUSED
        for participant in self._gc_freeze_participants:
            if (reason := participant.gc_freeze_block_reason()) is not None:
                return reason
        return None

    def prepare_for_gc_freeze(self) -> None:
        """Synchronously prepare every registered freeze participant."""
        for participant in self._gc_freeze_participants:
            participant.prepare_for_gc_freeze()
        prepare_textual_screen_for_gc(self)

    def after_gc_freeze(self) -> None:
        """Synchronously renew all caches, continuing past individual failures."""
        errors: list[Exception] = []
        try:
            after_textual_screen_gc_freeze(self)
        except Exception as error:
            errors.append(error)
        for participant in self._gc_freeze_participants:
            try:
                participant.after_gc_freeze()
            except Exception as error:
                errors.append(error)
        raise_gc_freeze_hook_errors("MainScreen GC-freeze renewal failed", errors)

    def abort_gc_freeze(self) -> None:
        """Best-effort restore every cache after an incomplete prepare/after pass."""
        abort_textual_screen_gc_freeze(self)
        for participant in self._gc_freeze_participants:
            try:
                participant.abort_gc_freeze()
            except Exception:
                logger.exception("Failed to restore GC-freeze participant %s", type(participant).__name__)

    async def restore_startup_session(
        self,
        session_id: str,
        *,
        saved_cwd: str,
        workspace_id: str | None = None,
        workspace_snapshot: RegistrySnapshot | None = None,
        primary_cwd: str = "",
    ) -> StartupRestore:
        """Restore at startup and read the original request's terminal result."""
        request = (
            await self._sessions.do_session_restore(
                session_id,
                allow_while_loading=True,
                saved_cwd=saved_cwd,
                workspace_id=workspace_id,
                workspace_snapshot=workspace_snapshot,
                primary_cwd=primary_cwd,
            )
            if workspace_id is not None
            else await self._sessions.do_session_restore(session_id, allow_while_loading=True, saved_cwd=saved_cwd)
        )
        if isinstance(request, SessionTransitionResult):
            if request.error is not None:
                error = request.error
                return Error(
                    code=error.code,
                    message=error.message,
                    display_message=error.display_message,
                    display_hint=error.display_hint,
                    session_id=request.session_id,
                )
            if request.runtime_session_id is None:
                return Error(
                    code="session_restore_failed",
                    message="Session history was restored, but no live runtime is available.",
                    session_id=request.session_id,
                )
            return "restored"
        return "declined" if request is RestoreRequest.DECLINED else "failed"

    def cancel_startup_session_restore(self) -> None:
        """Close restore loading UI before falling back to a fresh runtime."""
        self._events.cancel_agent_load()
        self._set_restoring_session(False)

    async def dismiss_startup_load_dialog_before_restore(self) -> None:
        """Dismiss the startup load modal before opening restore-specific loading UI."""
        from chrys.app.tui.screens.dialogs.agent_load import AgentLoadDialog

        if self._events._agent_load_dialog is not None:
            with contextlib.suppress(Exception):
                self._events.cancel_agent_load()
        startup_modals: list[AgentLoadDialog] = []
        with contextlib.suppress(Exception):
            startup_modals = [modal for modal in list(self.app.screen_stack) if isinstance(modal, AgentLoadDialog)]
        for modal in startup_modals:
            with contextlib.suppress(Exception):
                modal.request_dismiss()
        await asyncio.sleep(0)

    def check_action(self, action: str, parameters: tuple[object, ...]) -> bool | None:
        """Conditionally show/hide bindings."""
        if action == "toggle_trajectory_dashboard" and not self._navigation.can_toggle_trajectory_dashboard():
            return False
        if action == "go_back":
            return self._dashboard_visible()
        suggestions_active = (
            self._active_btw_page() is None and self._suggestions_active_for_bindings()
            if action in {"chat_page_up", "chat_page_down", "chat_scroll_bottom"}
            else False
        )
        return check_main_action(
            action,
            fullscreen_terminal=self._state.shell.fullscreen_terminal,
            shell_mode=self._state.shell.active,
            chat_foreground=self._chat_foreground(),
            suggestions_active=suggestions_active,
            agent_running=self._state.run.agent_running or self._services.execution_busy(),
        )

    def _dashboard_visible(self) -> bool:
        return self.query_one(TrajectoryDashboard).foreground

    def _chat_foreground(self) -> bool:
        return not self._workflow.workflow_mode and not self._dashboard_visible()

    def _suggestions_active_for_bindings(self) -> bool:
        """Return whether the input suggestion popup is active."""
        with contextlib.suppress(Exception):
            return bool(self.query_one(InputBar).suggestions_active)
        return False

    def compose(self) -> ComposeResult:
        # An overlay child placed first: its flow origin is the screen origin,
        # so the pinned placement in ``arrange`` lands on exact screen cells.
        self._quote_pill = QuoteSelectionPopup(locale_controller=self._locale_controller)
        yield self._quote_pill
        yield AppHeader(locale_controller=self._locale_controller, show_mode_badge=True).data_bind(
            subtitle_parts=MainScreen.header_subtitle_parts,
            approval_mode=MainScreen.header_approval_mode,
        )
        with Horizontal():
            with ChatColumn(id="chat-column"):
                yield ChatPanel(
                    cwd=self._workspace_cwd(),
                    localization=self._localization,
                    locale_controller=self._locale_controller,
                    # New thinking and tool groups start folded; a click opens one.
                    thinking_expanded=_folded,
                    sub_agent_transcript_loader=self._load_sub_agent_transcript,
                    delegation_loader=self._load_delegation,
                ).data_bind(
                    agent_running=MainScreen.agent_running_state,
                    profile_name=MainScreen.chat_profile_name,
                    session_id_value=MainScreen.chat_session_id,
                    session_title_value=MainScreen.chat_session_title,
                    workspace_cwd=MainScreen.chat_workspace_cwd,
                    workspace_branch=MainScreen.chat_workspace_branch,
                )
                yield self._btw.panel
            yield self._workflow_panel
            yield TrajectoryDashboard(
                session_dir_for=self._session_dir_for,
                locale_controller=self._locale_controller,
                verify_commands=self._trajectory_verify_commands,
            )
            yield ShellPanel(working_directory=self._workspace_cwd())
            yield SidebarPanel(
                locale_controller=self._locale_controller, before_hiding_focus=self._focus_shell_if_active
            ).data_bind(
                context_usage_state=MainScreen.context_usage_state,
                todo_state=MainScreen.todo_state,
                background_tasks=MainScreen.background_tasks_state,
            )
        yield StatusBar(locale_controller=self._locale_controller).data_bind(
            agent_running=MainScreen.agent_running_state,
            agent_loading=MainScreen.transition_busy_state,
            shell_mode=MainScreen.shell_mode_state,
        )
        # Anchor the screen overlay at InputBar: its upward offset keeps the
        # popup adjacent to input and paints over the reserved status row
        # without changing transcript geometry while suggestions are filtered.
        yield PromptCard()
        yield SuggestionList(
            locale_controller=self._locale_controller,
            before_open=self._hide_quote_popup,
            defer_command=self._defer_command_selection,
        )
        input_bar = InputBar(locale_controller=self._locale_controller)
        input_bar.submit_router = self._route_submit
        input_bar.command_key = self._command_key
        input_bar.prepare_shortcut = self._prepare_shortcut
        input_bar.draft_place = self._input_flow.place
        yield input_bar.data_bind(
            agent_running=MainScreen.agent_running_state,
            agent_loading=MainScreen.transition_busy_state,
            has_messages=MainScreen.has_messages_state,
            shell_mode=MainScreen.shell_mode_state,
        )
        # The right end shows the hook indicator, or Esc Back while another surface fills
        # the main area; Ctrl+Q keeps quitting through its hidden binding.
        footer = ChrysFooter(locale_controller=self._locale_controller, corner_key="escape")
        # A sibling, not a Footer child: the Footer recomposes on binding
        # changes, and the indicator's spinner repaints ten times a second
        # while a hook it shows runs.
        with Horizontal(id="footer-row"):
            yield footer
            if guard.status().requested:
                yield SandboxIndicator()
            yield HookIndicator(locale_controller=self._locale_controller)

    async def _load_delegation(self, alias: str, run_id: str, report_status: str) -> Delegation:
        session_id = self.chat_session_id or ""
        store = self._services.state_store
        directory = store.session_dir(session_id) if store and session_id else None
        return await load_delegation(directory, alias, run_id, report_status, session_id=session_id)

    async def _load_sub_agent_transcript(self, log_file: str) -> PersistedSubAgentTranscript | None:
        """Load a transcript relative to the currently displayed session."""
        session_id = self.chat_session_id
        if self._services.state_store is None or not session_id:
            return None
        return await load_persisted_sub_agent_transcript(self._services.state_store.session_dir(session_id), log_file)

    def sync_footer_bindings(self) -> None:
        """Refresh visible Footer content only when its signature changed."""
        self.query_one(ChrysFooter).sync_bindings()

    def on_screen_resume(self, _event: ScreenResume) -> None:
        """Recover deferred workflow, Footer, hook and workspace page updates after an overlay closes."""
        if self._workflow.workflow_mode:
            self._workflow.shown()
        self._sync_workflow_timer()
        self.query_one(InputBar).sync_deferred_button_geometry()
        self.sync_footer_bindings()
        self.query_one(HookIndicator).screen_resumed()
        self.query_one(HookRunList).screen_resumed()
        self._workspace_page().screen_resumed()
        self._diff_preview.screen_resumed()
        self.call_later(self._events.resume_dialogs)
        self.query_one(SuggestionList).resume_marquee()
        if self.theme_editor is not None:
            self.theme_editor.resume()
        self._resume_shell_request()
        # The app may have regained focus while a dialog covered the terminal.
        if self.app.app_focus and isinstance(terminal := self.focused, Terminal):
            terminal.call_later(terminal.report_app_focus, True)

    def on_resize(self, event: Resize) -> None:
        self._set_theme_editor_compact(self.theme_editor is not None and event.size.width < 128)
        self._fit_sidebar()
        # The quote pill sits where its drag ended; a new layout moves the text away from it. The selection stays.
        self._hide_quote_popup()
        # A wider terminal moves the sidebar under the mouse, also where its page keeps its size.
        self._workspace_page().unhover()

    def _set_theme_editor_compact(self, compact: bool) -> None:
        if self.has_class("--theme-editor-compact") == compact:
            return
        sidebar = self.query_one(SidebarPanel)
        sidebar.suppress_visibility("theme-editor", compact)
        # Only these panel roots and the editor use the compact selectors.
        # Updating MainScreen recursively would restyle the whole transcript.
        self.update_classes({"--theme-editor-compact": compact}, update=False)
        self.app.stylesheet.update_nodes((self.query_one(ChatColumn), self.query_one(ChatPanel)))
        if self.theme_editor is not None and self.theme_editor.is_mounted:
            self.theme_editor.update_node_styles(animate=False)
        # The compact editor changes the chat column's minimum, which the sidebar's room follows.
        self._fit_sidebar()

    def _fit_sidebar(self) -> None:
        # The chat column's ``min-width`` (the workflow panel's is the same): the sidebar gets what is left.
        size = self.size
        main_min_width = self.query_one(ChatColumn).styles.min_width
        main = 0 if main_min_width is None else int(main_min_width.resolve(size, size))
        self.query_one(SidebarPanel).fit_beside(size.width - main)

    def on_screen_suspend(self, _event: ScreenSuspend) -> None:
        """Stop suggestion animation while an overlay covers this screen."""
        self.query_one(SuggestionList).pause_marquee()
        if self._workflow_timer is not None:
            self._workflow_timer.stop()
            self._workflow_timer = None

    def _update_subtitle(self) -> None:
        """Update header to reflect platform info."""
        platform_label = get_platform().display_label
        self.header_subtitle_parts = (platform_label,) if platform_label else ()

    def watch_agent_running_state(self, running: bool) -> None:
        self._apply_agent_running_state(running)

    def watch_agent_loading_state(self, loading: bool) -> None:
        self._apply_agent_loading_state(loading)

    def watch_has_messages_state(self, has_messages: bool) -> None:
        self._state.run.has_messages = has_messages

    def watch_header_approval_mode(self, mode: ApprovalMode) -> None:
        self._state.runtime.approval_mode = mode

    def watch_chat_workspace_cwd(self, old_cwd: str, cwd: str) -> None:
        self._workspace_branch.displayed_cwd_changed(old_cwd, cwd)
        if old_cwd != cwd and self.is_mounted:
            # The working-directory chain may have changed.
            self._suggestions.refresh_prompt_shortcuts()

    def watch_shell_mode_state(self, active: bool) -> None:
        self._shell_mode_controller.apply(active)

    def _reactive_state_ready(self) -> bool:
        return isinstance(self, MainScreen) and self._reactive_state_initialized

    def _forward_event(self, event: Event) -> None:
        if (
            isinstance(event, MouseDown)
            and event.button == 1
            and not event.is_forwarded
            and self.app.mouse_captured is None
        ):
            popup = self._quote_popup()
            if popup is not None and popup.is_divider_at(event.screen_offset):
                # Textual resets the selection anchor before forwarding a press to a widget.
                # Keep it intact and discard the click chain for this decorative cell.
                cancel_textual_mouse_chain(self)
                event.prevent_default()
                event.stop()
                return
        super()._forward_event(event)

    def get_widget_and_offset_at(self, x: int, y: int) -> tuple[Widget | None, Offset | None]:
        """Return no selectable target for tool-renderer UI.

        Textual uses this method to start and update text selection. Tool
        renderers are compact status UI in the chat transcript; their details
        will get a separate copy path when expanded details mode lands.
        """
        widget, offset = super().get_widget_and_offset_at(x, y)
        if widget is not None and is_tool_copy_excluded(widget):
            return None, None
        return widget, offset

    def _watch__select_state(self, select_state: SelectState | None) -> None:
        """Route chat drags through the O(visible) logical selection model.

        Textual's generic handler re-walks and re-sorts every widget under the
        selection container on each mouse move — O(total transcript widgets)
        in a long chat. Drags whose both endpoints sit in the ChatPanel go
        through :class:`ChatSelectionController` instead; anything else
        (single-widget selections, non-chat surfaces) keeps stock behavior.

        The quote offer at the drag's end needs its pointer and the transcript
        it quotes on both paths, so they are recorded before the routing decision.
        """
        self._chat_selection.remember_fallback_gap_start(select_state)
        # A scrollbar press can end Textual's pointer state while keeping
        # the completed selection, including its captured history boundary.
        if select_state is not None or not self.selections:
            self._fallback_select_state = None
            self._fallback_select_snapshot = None
        if select_state is None or select_state.end is None:
            if select_state is not None or (not self.selections and not self._chat_selection.active):
                self._release_history_selection()
            if select_state is None:
                self._quote_pointer = None
                self._quote_area = None
            super()._watch__select_state(select_state)
            return
        self._quote_pointer = Offset(select_state.screen_offset.x, select_state.screen_offset.y)
        start, end = select_state.start, select_state.end
        start_area = _quote_transcript(start.content_widget or start.container)
        end_area = _quote_transcript(end.content_widget or end.container)
        # A drag from one transcript into the other quotes neither: its text mixes both.
        self._quote_area = start_area if end_area is None or end_area is start_area else None
        if not select_state.is_attached_to_dom() or select_state.is_single_content_widget:
            self._chat_selection.clear()
            super()._watch__select_state(select_state)
            return
        if self._chat_selection.handle_select_state(select_state):
            return
        self._chat_selection.clear()
        self._fallback_select_state = select_state
        normalized = self._chat_selection.normalize_fallback_start(select_state)
        state = normalized.state
        chat = start_area if isinstance(start_area, ChatPanel) else end_area
        if not isinstance(chat, ChatPanel):
            # A drag between siblings can still cover part of the transcript.
            chat = self.query_one_optional(ChatPanel)
        if chat is not None and chat.history_layout_is_windowed():
            selection = self._chat_selection.fallback_history_range(chat, state, anchors=normalized.anchors)
            if selection is not None:
                self._selecting = True
                self.selections = self._chat_selection.fallback_selections(
                    chat, state, selection, excluded_leaf=normalized.excluded_leaf, anchors=normalized.anchors
                )
                return
        super()._watch__select_state(state)

    async def _watch_selections(
        self,
        old_selections: dict[Widget, Selection],
        selections: dict[Widget, Selection],
    ) -> None:
        """Notify only widgets whose selection actually changed.

        Textual notifies the union of old and new maps unconditionally.
        ``VirtualizedMarkdown.selection_updated`` drops its rendered-line and
        copy-text caches, so blanket notification re-renders every selected
        transcript widget on every mouse move of a drag.
        """
        if (
            (panel := self._history_selection_panel) is not None
            and self._history_selection_preparation is None
            and not any(panel in widget.ancestors_with_self for widget in self.selections)
        ):
            self._release_history_selection()
        for widget in old_selections.keys() | selections.keys():
            new_selection = selections.get(widget)
            if old_selections.get(widget) != new_selection:
                widget.selection_updated(new_selection)

    def clear_selection(self) -> None:
        """Clear the chat logical selection along with screen selection state."""
        self._chat_selection.clear()
        self._fallback_select_state = None
        self._fallback_select_snapshot = None
        self._release_history_selection()
        self._hide_quote_popup()
        super().clear_selection()

    def _release_history_selection(self) -> None:
        panel, self._history_selection_panel = self._history_selection_panel, None
        preparation, self._history_selection_preparation = self._history_selection_preparation, None
        if preparation is not None and preparation.cancel is not None:
            cancel, preparation.cancel = preparation.cancel, None
            cancel()
        if panel is not None:
            panel.history_selection_changed(False)

    def _cancel_preparing_quote(self) -> None:
        preparation = self._history_selection_preparation
        if preparation is None:
            return
        preparation.actions.pop(self._offer_quote_for_finished_selection, None)
        if not preparation.actions:
            self._release_history_selection()

    def schedule_chat_selection_reprojection(self, panel: ChatPanel, *, preserve_pending_quote: bool = False) -> None:
        """Keep chat selection highlights aligned after the transcript scrolls."""
        # The quote pill sits at the drag's end; a scroll moves that away, unless it quotes the side question.
        if not (preserve_pending_quote and self._history_selection_panel is panel):
            self._withdraw_quote_offer_from(panel)
        self._chat_selection.schedule_reproject(panel)

    def _watch__selecting(self, selecting: bool) -> None:
        """Offer to quote a transcript selection the moment its drag ends."""
        super()._watch__selecting(selecting)
        if selecting:
            self._cancel_preparing_quote()
            self._hide_quote_popup()
            return
        self._chat_selection.finish_drag()
        if self._fallback_select_state is not None:
            pending = self._pending_selection_history()
            if pending is None:
                self._chat_selection.finish_ready_lateral_selection(self._fallback_select_state)
                self._fallback_select_state = None
                self._fallback_select_snapshot = None
            elif self._fallback_select_snapshot is None:
                self._fallback_select_snapshot = self._chat_selection.capture_fallback_selection(
                    pending[0], self._fallback_select_state, pending[2]
                )
        self._offer_quote_for_finished_selection()

    # -- quoting the conversation ---------------------------------------------

    def _quote_popup(self) -> QuoteSelectionPopup | None:
        """The mounted quote pill, if this screen is still alive."""
        pill = self._quote_pill
        return pill if pill is not None and pill.is_mounted else None

    def _hide_quote_popup(self) -> None:
        # The pick stays: Textual clears the selection (and hides the pill) on
        # the press's own mouse-up, which can be handled before its Requested.
        popup = self._quote_popup()
        if popup is not None:
            popup.hide()

    def _withdraw_quote_offer_from(self, area: ChatPanel | BtwPage) -> None:
        """Hide the pill if it offers *area*'s text, which just moved away from it.

        Judged by the offer itself, not the current drag: a scrollbar press ends that without clearing the offer.
        """
        pick = self._pending_quote_pick
        if self._quote_area is area:
            self._cancel_preparing_quote()
        if pick is not None and pick[1] is area:
            self._hide_quote_popup()

    def _offer_quote_for_finished_selection(self) -> None:
        """Show the pill for a finished drag over transcript text."""
        pointer, area = self._quote_pointer, self._quote_area
        popup = self._quote_popup()
        if pointer is None or area is None or popup is None:
            return
        suggestions = self.query_one_optional(SuggestionList)
        if suggestions is not None and suggestions.is_visible:
            return
        if self.defer_selected_text(self._offer_quote_for_finished_selection):
            return
        # Never text of both transcripts: a drag from the card onto its counter or into the chat mixes theirs in.
        # Text the sidebar adds is let through, as before the card could be quoted.
        if any(
            area not in widget.ancestors_with_self
            and any(isinstance(node, ChatPanel | BtwPanel) for node in widget.ancestors_with_self)
            and (picked := widget.get_selection(selection))
            and picked[0].strip()
            for widget, selection in self.selections.items()
        ):
            return
        text = self.get_selected_text()
        if text is None or not text.strip():
            return
        # Copy uses the same text as the keyboard shortcut. Keep the card's source widgets too:
        # a repeated completion replaces the answer within the same page.
        if isinstance(area, BtwPage):
            # Only the card's own: the sidebar beside it rebuilds, and its widgets going must not void the quote.
            sources = tuple(widget for widget in self.selections if area in widget.ancestors_with_self)
            self._pending_quote_pick = (text, area, area.content_generation, sources)
        else:
            self._pending_quote_pick = (text, area, None, ())
        # Keep the overlay inside the transcript where the drag ended.
        popup.place_near(pointer, within=area.content_region)

    def on_quote_selection_popup_requested(self, event: QuoteSelectionPopup.Requested) -> None:
        """Copy the offered text or put a quote label into the draft."""
        event.stop()
        pick, self._pending_quote_pick = self._pending_quote_pick, None
        self.clear_selection()
        if pick is None:
            return
        text, area, generation, sources = pick
        if isinstance(area, BtwPage) and (
            area.content_generation != generation
            or not all(composed_live(source) for source in sources)
            or not area.is_attached
            or area.parent is None
            or not area.parent.display
        ):
            return
        if event.action == "copy":
            self._view_adapter.copy_text(text, message=COPIED_TITLE.bind(), title="")
        elif isinstance(area, BtwPage):
            if not self.query_one(BtwPanel).insert_quote(text.strip()):
                self.notify(
                    render_str(self._language_localizer(), QUOTE_INPUT_UNAVAILABLE.bind()),
                    severity="warning",
                    markup=False,
                )
        elif not self.query_one(InputBar).insert_reference("quote", text.strip()):
            self.notify(
                render_str(self._language_localizer(), QUOTE_INPUT_UNAVAILABLE.bind()),
                severity="warning",
                markup=False,
            )

    @on(InputBar.ReferenceOpened)
    def _on_reference_opened(self, event: InputBar.ReferenceOpened) -> None:
        """Show what a clicked draft label stands for."""
        event.stop()
        self._open_reference_preview(event.reference)

    @on(BtwPanel.ReferenceOpened)
    def _on_btw_reference_opened(self, event: BtwPanel.ReferenceOpened) -> None:
        """Show what a clicked quote label in the side-question card stands for."""
        event.stop()
        self._open_reference_preview(event.reference)

    def _open_reference_preview(self, reference: DraftReference) -> None:
        """Preview an image or quote label clicked in the input box."""
        from chrys.app.tui.screens.dialogs.reference_preview import ReferencePreviewDialog

        self.app.push_screen(
            ReferencePreviewDialog(
                reference,
                cwd=Path(self._state.workspace.current_cwd),
                locale_controller=self._locale_controller,
            )
        )

    def arrange(self, size: Size, _optimal: bool = False) -> DockArrangeResult:
        """Pin the quote pill to its target screen region on every arrange."""
        result = super().arrange(size, _optimal)
        self._place_quote_popup(result, size)
        return result

    def _place_quote_popup(self, result: DockArrangeResult, size: Size) -> None:
        """Keep the quote pill on the cells its drag ended on, clamped onto the screen; nothing while it is hidden."""
        popup = self._quote_popup()
        target = popup.target_region if popup is not None else None
        if popup is None or target is None:
            return
        region = Region(
            min(max(0, target.x), max(0, size.width - target.width)),
            min(max(0, target.y), max(0, size.height - target.height)),
            target.width,
            target.height,
        )
        pin_fixed_placement(result, popup, lambda _arranged: region)

    def _compositor_refresh(self) -> None:
        """Forward each repaint to the dialog above this screen once.

        Every ``ModalScreen`` lets this screen show through (``chrys.tcss``),
        so a dialog paints this screen's frame as its backdrop and must receive
        every region this screen repaints while covered. Textual's background
        branch forwards those regions, but it also marks them dirty again on
        this screen and sets ``_repaint_required``. The next update then swaps
        the dirty widgets for this screen alone and forwards the old regions
        once more, together with any new damage, and marks the union again.
        Whatever was forwarded once is forwarded on every later update: after
        the first layout, scroll or status change under the dialog, every
        spinner tick makes the dialog re-render and re-blend the whole backdrop.

        Forward only the regions this update repainted. The re-marking keeps
        nothing fresh: the dialog repaints a forwarded region from this
        screen's current compositor output, and Textual repaints this screen's
        whole frame when the dialog closes (``Screen._on_screen_resume`` and
        ``App._replace_screen``). Underlay animation stays visible because
        every tick still reaches the dialog.

        This is a version-gated fork of the non-inline background branch of
        Textual's private ``Screen._compositor_refresh``. The only intentional
        semantic delta is dropping the re-marking; the top-screen and inline
        branches, and other Textual releases, take the stock path.
        """
        app = self.app
        dirty_regions = self._compositor._dirty_regions
        if (
            TEXTUAL_VERSION != TEXTUAL_BACKGROUND_REFRESH_FORK_VERSION
            or app.is_inline
            or not dirty_regions
            or self is app.screen
            or self not in app._background_screens
        ):
            super()._compositor_refresh()
            return
        app.screen.refresh(*dirty_regions)
        dirty_regions.clear()
        self._dirty_widgets.clear()
        app._update_mouse_over(self)

    def _screen_resized(self, size: Size) -> None:
        """Ignore unchanged resize broadcasts while this screen is under an overlay."""
        if size == self._size:
            return
        super()._screen_resized(size)

    def _refresh_layout(self, size: Size | None = None, scroll: bool = False) -> None:
        if self._theme_editor_opening:
            # App.refresh_css calls this directly even inside batch_update.
            # Mount the complete dock before measuring the resized transcript.
            self.refresh(layout=True)
            return
        if size and not scroll and not self.app.is_inline:
            # An explicit resize performs the queued layout now. Consume the
            # old flag before reflow so requests raised during it still run.
            self._layout_required = False
        super()._refresh_layout(size, scroll)
        # Now — and only now — the compositor's visible map matches the new
        # scroll offset, so a pending chat-highlight re-projection is safe.
        self._chat_selection.on_screen_layout_refreshed()
        self._finish_history_selection()
        if (panel := self._history_selection_panel) is not None:
            self._release_invisible_history_selection(panel)
        # Likewise a workflow panel shown before this layout placed it.
        self._workflow.screen_layout_refreshed()

    async def on_mount(self) -> None:
        """Subscribe to backend events when the screen mounts."""
        self.app.screen_change_signal.subscribe(self, self._on_picker_screen_change, immediate=True)
        chat_panel = self.query_one(ChatPanel)
        chat_panel.set_replay_progress_callback(self._events.update_session_history_progress)
        status_bar = self.query_one(StatusBar)
        resume_status = STATUS_RESUMING.bind()

        def project_resume_status(previous: StatusMessage, status: StatusMessage) -> None:
            if status == resume_status or previous == resume_status:
                chat_panel.set_resume_status(status_bar.resume_label)

        self.watch(status_bar, "status", project_resume_status, init=False)
        self._gc_freeze_participants = (
            chat_panel,
            self._btw.panel,
            self.query_one(TrajectoryDashboard),
            self.query_one(SessionJsonPanel),
            self.query_one(ShellPanel),
            self._suggestions,
        )
        commands = self._suggestions.build_slash_commands()
        if self._services.engine_provider is not None:
            # A built-in command shadows a same-named skill in every form, a multi-line message too.
            self._services.engine_provider().reserve_slash_names(
                name for command in commands for name in (command.name, *command.aliases)
            )

        self.query_one(SidebarPanel).hooks_panel.bind_source(
            self._hook_runs, self._configured_hook_count, self._hook_runs_dropped
        )
        if self._state.runtime.approval_mode is ApprovalMode.BYPASS:
            self.notify(
                render_str(self._language_localizer(), _BYPASS_STARTUP_WARNING.bind()),
                severity="warning",
                timeout=8,
                markup=False,
            )
        await self._services.session_events.observe(*self._subscriptions)
        await self._btw.subscribe()
        await self._workflow.subscribe()
        self._sync_execution_chrome()
        self._sync_workflow_timer()
        if self._locale_controller is not None:
            self._locale_controller.register_surface(self)
        self._refresh_model_indicator()
        self._update_subtitle()
        self._workspace_branch.start(self._workspace_cwd())
        self._refresh_workspace()
        # Read prompt shortcuts now so a pasted ``/name arguments`` can expand before ``/`` was ever typed.
        self._suggestions.refresh_prompt_shortcuts()

    async def on_unmount(self) -> None:
        """Flush pending UI-owned settings before the screen is torn down."""
        self._release_history_selection()
        self.app.screen_change_signal.unsubscribe(self)
        self._events.close_approval_waits()
        if self._locale_controller is not None:
            self._locale_controller.unregister_surface(self)
        if self._workflow_timer is not None:
            self._workflow_timer.stop()
        await self._workflow.close()
        await self._btw.shutdown()
        try:
            await self._services.session_events.close()
        finally:
            self._session_title.stop_activity()
            await self._workspace_branch.close()
            try:
                await self._suggestions.buddy_command.shutdown()
            finally:
                await self._flush_settings_save()

    # ------------------------------------------------------------------ #
    # Focus guard — keep input bar focused
    # ------------------------------------------------------------------ #

    def on_descendant_focus(self, event: DescendantFocus) -> None:
        """Redirect focus back to the input bar when it lands on a display-only panel."""
        if self._workflow.workflow_mode:
            return
        self._shell_mode_controller.on_descendant_focus(event.widget)

    def on_paste(self, event: Paste) -> None:
        """Route image path drops/pastes into the chat input when it is not focused."""
        if self._workflow.workflow_mode:
            return
        self._shell_mode_controller.on_paste(event)

    # ------------------------------------------------------------------ #
    # User input
    # ------------------------------------------------------------------ #

    @on(InputBar.UserSubmitted)
    def _on_user_input(self, event: InputBar.UserSubmitted) -> None:
        """User pressed Enter — handle slash commands or publish message.

        A running turn leaves its follow-up in the composer until admission.
        Never forward that queued gesture into a replacement session or folder.
        """
        if self._workflow.workflow_mode:
            return
        if event.retained is not None and event.retained.place != self._input_flow.place():
            return
        text = event.text.strip()
        if not text:
            return
        if self._suggestions.suggestion_mode == "history":
            self._suggestions.dismiss_suggestions()
        draft = event.draft

        # Dispatch slash commands (the router already sent a shortcut's prompt with work here as a message).
        if not draft.is_managed_shortcut and is_slash_command_candidate(text):
            if self._state.transition_busy:
                self.query_one(InputBar).restore_draft(draft)
                return
            if self._suggestions.dispatch_slash_command(text, draft=draft):
                return
        if draft.owner is not None and self._prompt_card.route(draft, continue_button=False) == "keep":
            # The router sent this shortcut's prompt as a new message at the keypress, and a turn
            # or a load began since: it waits in the composer again, never joining that turn.
            self.query_one(InputBar).restore_draft(draft)
            return
        if self._state.transition_busy:
            self.query_one(InputBar).restore_draft(draft)
            return
        self._submit_user_text(text, draft, retained=event.retained)

    # ------------------------------------------------------------------ #
    # Prompt-shortcut card
    # ------------------------------------------------------------------ #

    def _new_prompt_card_controller(self) -> PromptCardController:
        return PromptCardController(
            PromptCardCallbacks(
                show=lambda state: self.query_one(PromptCard).show_state(state),
                hide=lambda: self.query_one(PromptCard).hide_card(),
                agents=self._prompt_card_agents,
                models=self._prompt_card_models,
                current_agent=self._prompt_card_current_agent,
                current_model=self._prompt_card_current_model,
                agent_running=lambda: self._state.run.agent_running,
                agent_loading=lambda: self._state.run.agent_loading,
                draft=lambda: self.query_one(InputBar).draft(),
                draft_owner=lambda: self.query_one(InputBar).draft_owner,
                set_owner=lambda owner: self.query_one(InputBar).set_draft_owner(owner),
                notify=lambda message, title, severity: self.notify(
                    render_str(widget_localizer(self), message),
                    title=render_str(widget_localizer(self), title),
                    severity=cast("SeverityLevel", severity),
                    markup=False,
                ),
            ),
        )

    def _prompt_card_agents(self) -> list[AgentProfile]:
        registry = self._services.agent_registry
        return registry.list_profiles(include_sub_agent_only=False) if registry is not None else []

    def _prompt_card_models(self) -> list[PromptCardOption]:
        registry = self._services.model_registry
        if registry is None:
            return []
        return [
            PromptCardOption(profile.name or profile.id, profile.id, profile.model_id, profile.provider)
            for profile in registry.list_profiles()
            if is_model_profile_selectable(profile)
        ]

    def _prompt_card_current_agent(self) -> tuple[str, str]:
        return self._state.runtime.active_registry_name, self._state.runtime.profile

    def _prompt_card_current_model(self, agent: str) -> tuple[str, str]:
        """The model that runs on the send's agent with no model switch, as (profile id, display name).

        With no agent switch (*agent* empty) nothing is rebuilt: what runs now, the
        runtime's word (``running_model``). An agent switch rebuilds: what that build
        resolves (``model_for_agent``), never ``running_model``, which describes the
        current build. The card offers only agents from the registry, so one always
        resolves; the engine measures the switch itself either way.
        """
        agents, handle = self._services.agent_registry, self._services.settings_handle
        target = agents.get(agent) if agents is not None and agent else None
        if target is not None and handle is not None:
            return self._prompt_card_model_label(
                model_for_agent(self._services.model_registry, handle.settings, target), ""
            )
        return self._prompt_card_model_label(
            running_model(self._state, self._services), self._state.runtime.details.model.model_id
        )

    def _prompt_card_model_label(self, profile_id: str, wire: str) -> tuple[str, str]:
        registry = self._services.model_registry
        profile = None if registry is None or not profile_id else registry.get(profile_id)
        label = profile.name if profile is not None and profile.name else wire
        return profile_id, label or profile_id

    @on(PromptCard.Removed)
    def _on_prompt_card_removed(self, _event: PromptCard.Removed) -> None:
        self._prompt_card.drop_switch()
        self.query_one(InputBar).focus_input()

    @on(InputBar.DraftChanged)
    def _on_chat_draft_changed(self, _event: InputBar.DraftChanged) -> None:
        # Its owner or text changed: the card follows (another owner, a new command count).
        self._prompt_card.on_draft_changed()
        bar = self.query_one(InputBar)
        if self._suggestions.suggestion_mode in ("commands", "subcommands") and bar.draft().is_managed_shortcut:
            self._suggestions.dismiss_suggestions()
        self._workspace_picker.draft_changed(str(bar.value))

    def on_key(self, event: Key) -> None:
        """Tab in the chat input on a ``/name …`` draft acts on what *name* is, as Enter does.

        Only this screen knows which names are shortcuts, so the key is
        claimed here, by the answer every send acts on too
        (:meth:`SuggestionHandler.resolve_typed_name`): a shortcut expands; a
        name that may be one, its files still being read, waits with a notice,
        as Enter holds it. Any other Tab, a button's included, moves focus as
        usual. A Tab between a draft's fields, or one that picks from an open
        suggestion list, is claimed below and never gets here.
        """
        if event.key != "tab" or self._workflow.workflow_mode:
            return
        input_bar = self.query_one(InputBar)
        if input_bar.shell_mode or not input_bar.draft_has_focus:
            return
        draft = input_bar.draft()
        if draft.is_managed_shortcut:
            return
        typed = self._suggestions.resolve_draft_name(draft, draft.command_source())
        if typed.kind == "pending":
            self._warn_slash_command(_SHORTCUTS_LOADING_TAB.bind(), title=PROMPT_SHORTCUT_TITLE.bind())
        elif not self._suggestions.expand_typed_name(typed, draft):
            return
        event.stop()
        event.prevent_default()

    @on(InputBar.LockedChanged)
    def _on_input_locked_changed(self, event: InputBar.LockedChanged) -> None:
        """Keep status-bar selector guards synchronized with input locking."""
        self.query_one(StatusBar).set_input_locked(event.locked)

    def _model_unconfigured(self) -> bool:
        """Return whether a chat submit would run with no usable model.

        Confirmed runtime details are authoritative when they name a model:
        the resolver's built-in fallback loads fine but carries the
        non-functional placeholder model id, while a real model id proves
        the session can serve. A blank confirmed id carries no information
        (event sources may omit runtime details), so it falls back to the
        registry's selectable profiles — as does the pre-confirmation state.
        Screens constructed without a registry keep the legacy submit path.
        """
        registry = self._services.model_registry
        if registry is None:
            return False
        if self._state.runtime.details_confirmed:
            model_id = self._state.runtime.details.model.model_id
            if model_id == UNCONFIGURED_MODEL_ID:
                return True
            if model_id.strip():
                return False
        return not self._has_selectable_model_profile()

    def _show_model_unconfigured_dialog(self) -> None:
        """Explain the blocked submit and offer the model tag's action."""
        from chrys.app.tui.screens.dialogs.confirm import ConfirmDialog

        def _on_result(confirmed: bool | None) -> None:
            if confirmed:
                self._config_actions.on_model_tag_clicked(
                    "select" if self._has_selectable_model_profile() else "configure"
                )
            else:
                # Dismissal must hand the keyboard back to the composer.
                self.query_one(InputBar).focus_input()

        self.app.push_screen(
            ConfirmDialog(
                title=_MODEL_UNCONFIGURED_TITLE.bind(),
                message=_MODEL_UNCONFIGURED_MESSAGE.bind(),
                confirm_label=_MODEL_UNCONFIGURED_SETUP.bind(),
                locale_controller=self._locale_controller,
            ),
            _on_result,
        )

    def _submit_user_text(
        self, text: str, draft: ChatDraft | None = None, *, retained: RetainedDraft | None = None
    ) -> None:
        """Submit normal user text as a new turn or mid-run injection.

        Composer and suggestion-originated submissions share this model guard.
        Ready shortcut direct sends check the model in _submit_shortcut.
        """
        if self._workflow.workflow_mode:
            return
        if self._model_unconfigured():
            # Return a departed draft. A retained follow-up or later edits already
            # in the composer win over this hand-back.
            self.query_one(InputBar).restore_draft(draft if draft is not None else text)
            self._show_model_unconfigured_dialog()
            return
        self._input_flow.submit_user_text(text, draft, retained=retained)

    def _active_btw_page(self) -> BtwPage | None:
        """Return the open side-question page when keyboard focus sits inside its card."""
        focused = self.focused
        if focused is None:
            return None
        # Walk the focused widget's ancestor chain (O(depth)) instead of querying the
        # screen DOM, so refresh_bindings()/check_action never scan ChatPanel's messages.
        panel = next((node for node in focused.ancestors_with_self if isinstance(node, BtwPanel)), None)
        if panel is None or not panel.display:
            return None
        return panel.query_one_optional(BtwPage)

    def action_chat_page_up(self) -> None:
        """Scroll the active transcript (side card when focused, else main chat) up one page."""
        if (btw_page := self._active_btw_page()) is not None:
            btw_page.user_scroll_page(-1)
            return
        self.query_one(ChatPanel).user_scroll_page(-1)

    def action_chat_page_down(self) -> None:
        """Scroll the active transcript (side card when focused, else main chat) down one page."""
        if (btw_page := self._active_btw_page()) is not None:
            btw_page.user_scroll_page(1)
            return
        self.query_one(ChatPanel).user_scroll_page(1)

    def action_chat_scroll_bottom(self) -> None:
        """Scroll the active transcript (side card when focused, else main chat) to the bottom."""
        if (btw_page := self._active_btw_page()) is not None:
            btw_page.jump_to_bottom()
            return
        self.query_one(ChatPanel).jump_to_bottom()

    # ------------------------------------------------------------------ #
    # Message editor
    # ------------------------------------------------------------------ #

    @on(InputBar.EditorRequested)
    def _on_editor_requested(self, event: InputBar.EditorRequested) -> None:
        from chrys.app.tui.screens.dialogs.editor import EditorDialog

        if isinstance(self.app.screen, EditorDialog):
            return
        input_bar = self.query_one(InputBar)
        snapshot = input_bar.snapshot_draft()
        if event.reference_start is not None:
            self._open_paste_editor(input_bar, snapshot.draft, event.reference_start)
            return
        position = Document(snapshot.text).get_index_from_location(snapshot.cursor_location)
        expanded = expand_draft(snapshot.draft, position)
        cursor = expanded.cursor
        if self._too_large_for_editor(expanded.text):
            return
        dialog = EditorDialog(
            EditorBufferSnapshot(
                expanded.text, Document(expanded.text).get_location_from_index(cursor), snapshot.revision
            ),
            mode=self._editor_mode,
            can_commit=input_bar.can_commit_editor_draft,
            current_draft_revision=lambda: input_bar.draft_revision,
            draft=expanded.draft,
            paste_cwd=input_bar.paste_cwd,
            clipboard_image_dir=input_bar.clipboard_image_dir,
        )
        # It edits the whole draft it opened on and returns it whole.
        opened_mode = self._editor_mode
        self._view_adapter.push_screen(
            dialog,
            lambda result: self._on_editor_result(result, opened=snapshot, expanded=expanded, opened_mode=opened_mode),
        )

    def _too_large_for_editor(self, text: str) -> bool:
        if len(text) <= MESSAGE_EDITOR_MAX_CHARACTERS:
            return False
        self._view_adapter.notify(
            _EDITOR_DRAFT_TOO_LARGE.bind(limit=f"{MESSAGE_EDITOR_MAX_CHARACTERS:,}"),
            title=_EDITOR_DRAFT_TOO_LARGE_TITLE.bind(),
            severity="warning",
        )
        return True

    def _open_paste_editor(self, input_bar: InputBar, draft: ChatDraft, start: int) -> None:
        """Edit one folded paste on its own, titled by its label; saving it is one undo step of the draft."""
        from chrys.app.tui.screens.dialogs.editor import EditorDialog

        label = next(
            (label for label in iter_reference_labels(draft.text, draft.references) if label.start == start), None
        )
        if label is None or label.reference.kind != "paste":
            return
        entry = label.reference
        if self._too_large_for_editor(entry.content):
            return
        dialog = EditorDialog(
            EditorBufferSnapshot(entry.content, (0, 0), input_bar.draft_revision),
            mode=self._editor_mode,
            can_commit=input_bar.can_commit_editor_draft,
            # The same guard as Ctrl+O: a draft that changed meanwhile asks for a second commit.
            current_draft_revision=lambda: input_bar.draft_revision,
            title=entry.label,
            paste_cwd=input_bar.paste_cwd,
            clipboard_image_dir=input_bar.clipboard_image_dir,
        )
        opened_mode = self._editor_mode

        def saved(result: EditorDialogResult) -> None:
            self._remember_editor_mode(result.mode, opened_mode)
            if result.accepted:
                input_bar.edit_paste(entry, result.text, start=start)
            input_bar.focus_input()

        self._view_adapter.push_screen(dialog, saved)

    def _on_editor_result(
        self,
        result: EditorDialogResult,
        *,
        opened: InputDraftSnapshot,
        expanded: ExpandedDraft,
        opened_mode: EditorMode,
    ) -> None:
        self._remember_editor_mode(result.mode, opened_mode)
        if not result.accepted:
            return
        input_bar = self.query_one(InputBar)
        if result.draft == expanded.draft:
            # A clean editor preserves the exact original labels and their sending whitespace.
            position = Document(result.text).get_index_from_location(result.cursor_location)
            cursor = Document(opened.text).get_location_from_index(expanded.original_position(position))
            if input_bar.draft_revision != opened.revision:
                input_bar.replace_editor_draft(opened.draft, cursor_location=cursor)
            else:
                input_bar.move_draft_cursor(cursor)
        else:
            input_bar.replace_editor_draft(result.draft, cursor_location=result.cursor_location)
        input_bar.focus_input()

    def _remember_editor_mode(self, mode: EditorMode, opened_mode: EditorMode) -> None:
        """Keep a keymap switched in the editor (F3) as the setting."""
        # Against the mode it opened in: a reload may have moved ours since, which is not the user's choice.
        if mode is not opened_mode:
            self._editor_mode = mode
            # The same write-point contract as theme and locale: the shared
            # settings handle records the choice as a RUNTIME override, so
            # settings keep describing the screen even when the swallowed
            # disk write below fails.
            if self._on_editor_keymap_changed is not None:
                self._on_editor_keymap_changed(mode.value)
            error = persist_editor_keymap(mode.value)
            handle = self._services.settings_handle
            if error is not None:
                self._notify_settings_failure(error)
            elif handle is not None:
                handle.confirm_written({"ui.editor.keymap": mode.value})

    # ------------------------------------------------------------------ #
    # Shell mode
    # ------------------------------------------------------------------ #

    @on(InputBar.ShellModeRequested)
    def _on_shell_mode_requested(self, _event: InputBar.ShellModeRequested) -> None:
        if self._state.transition_busy:
            return
        if self.theme_editor is not None:
            self.theme_editor.request_close(after_close=self._enter_shell_after_editor)
        else:
            self.shell_mode_state = True

    def _enter_shell_after_editor(self) -> None:
        self._shell_requested_after_editor = True
        self._resume_shell_request()

    def _resume_shell_request(self) -> None:
        # A dialog may have opened while the dock was unmounting. Wait for
        # MainScreen to resume before changing the terminal layout or focus.
        if self._shell_requested_after_editor and self.is_mounted and self.app.screen is self:
            self._shell_requested_after_editor = False
            if self.theme_editor is None and not self._state.transition_busy:
                self.shell_mode_state = True

    def _set_shell_mode_state(self, active: bool) -> None:
        self.shell_mode_state = active

    def _focus_shell_if_active(self) -> None:
        if self._state.shell.active:
            self.set_focus(self.query_one(ShellPanel).query_one(Terminal), scroll_visible=False)

    def _sync_sidebar_tab_strip_focus(self) -> None:
        """Make the sidebar tab strip focusable exactly where sidebar focus is not handed back.

        Asks what ``on_descendant_focus`` asks: workflow mode returns before the shell
        controller, whose ``keeps_panel_focus`` covers shell mode and the fullscreen terminal.
        Focus itself moves only with the view switch that follows each mode change
        (``exit_shell_mode`` returns it to a visible input).
        """
        self.query_one(SidebarPanel).set_tab_strip_focusable(
            self._workflow.workflow_mode or self._shell_mode_controller.keeps_panel_focus()
        )

    @on(Terminal.EscapeExited)
    def _on_terminal_escape_exited(self, _event: Terminal.EscapeExited) -> None:
        """User double-tapped Escape in terminal — exit shell mode."""
        self._shell_mode_controller.exit_on_escape()

    @on(ShellPanel.CommandExecuted)
    def _on_shell_command_executed(self, event: ShellPanel.CommandExecuted) -> None:
        """Shell command recorded via shell integration hooks."""
        event.stop()
        self._shell_mode_controller.command_executed(event.command)

    @on(Terminal.AlternateScreenChanged)
    def _on_alternate_screen_changed(self, event: Terminal.AlternateScreenChanged) -> None:
        """When interactive app (vim/htop) activates, enter fullscreen terminal mode."""
        event.stop()
        self._shell_mode_controller.set_alternate_screen_active(event.enabled)

    @on(ShellPanel.Exited)
    def _on_shell_exited(self, _event: ShellPanel.Exited) -> None:
        """Shell process exited — exit shell mode."""
        self._shell_mode_controller.exit_on_shell_closed()

    # ------------------------------------------------------------------ #
    # Suggestion list (/ commands, @ files, # agents, $ models)
    # ------------------------------------------------------------------ #

    @on(InputBar.SlashQueryChanged)
    def _on_slash_query_changed(self, event: InputBar.SlashQueryChanged) -> None:
        if self._workflow.workflow_mode or self.query_one(InputBar).draft().is_managed_shortcut:
            return
        self._suggestions.on_slash_query_changed(event.text)

    @on(InputBar.FileTriggered)
    def _on_file_triggered(self, _event: InputBar.FileTriggered) -> None:
        self._suggestions.on_file_triggered()

    @on(InputBar.AgentTriggered)
    def _on_agent_triggered(self, _event: InputBar.AgentTriggered) -> None:
        self._suggestions.on_agent_triggered()

    @on(InputBar.ModelTriggered)
    def _on_model_triggered(self, _event: InputBar.ModelTriggered) -> None:
        self._suggestions.on_model_triggered()

    def action_prompt_history(self) -> None:
        """Open the cross-session prompt-history suggestion list."""
        if self._state.shell.fullscreen_terminal or self._state.shell.active or not self._chat_foreground():
            return
        input_bar = self.query_one(InputBar)
        if input_bar.locked:
            return
        # Another list's input is its own command (#agent, $model, /command, @file),
        # not prompt text to search; one list at a time, Esc closes it first.
        if self._suggestions.suggestion_mode not in (None, "history"):
            return
        if self._suggestions.suggestion_mode == "history":
            self._suggestions.on_prompt_history_shortcut_while_open()
            return
        input_bar.focus_input()
        revision = self._suggestions.start_prompt_history()
        self._show_prompt_history(revision)

    @work(thread=False)
    async def _show_prompt_history(self, revision: int) -> None:
        await self._suggestions.show_prompt_history_async(revision=revision)

    @on(InputBar.TextChanged)
    def _on_text_changed_for_suggestions(self, event: InputBar.TextChanged) -> None:
        self._workspace_picker.draft_changed(event.text)
        if self._suggestions.suggestion_mode == "commands":
            # Down may already have filtered the live draft and chosen a command, skill or shortcut.
            # Replaying the queued change would reset that choice to the first row.
            popup = self.query_one(SuggestionList)
            if (
                popup.chosen_value is not None or popup.selection_lost
            ) and self._suggestions.command_query == self.query_one(InputBar).value:
                return
        self._suggestions.on_text_changed(event.text)

    @on(InputBar.SuggestionNavigate)
    def _on_suggestion_navigate(self, event: InputBar.SuggestionNavigate) -> None:
        self._suggestions.on_suggestion_navigate(event.direction)

    def _prepare_shortcut(self) -> asyncio.Event | None:
        """Read the same draft as Enter, including the contents of a folded paste."""
        if self._workflow.workflow_mode or not self._suggestions.prompt_shortcut_direct_send_enabled():
            return None
        bar = self.query_one(InputBar)
        if bar.shell_mode or bar.locked:
            return None
        slash = bar.draft().command_source().slash
        if not slash or not slash.name:
            return None
        ready = self._suggestions.refresh_shortcut_call(slash.name)
        if ready is not None and slash.bare and bar.pending_slash_query:
            # A following Enter can arrive before SlashQueryChanged opens the list.
            self._suggestions.on_slash_query_changed(bar.value, refresh=False)
        return ready

    def _command_key(self, key: str) -> bool:
        """Process command-list navigation and typed shortcuts in text-area order."""
        if self._workflow.workflow_mode or self.app.screen is not self:
            return False
        mode = self._suggestions.suggestion_mode
        # An unmatched @mention is literal text for both preview and submission.
        if mode == "files" and key in ("enter", "tab") and self.query_one(SuggestionList).no_matches:
            mode = None
        if mode not in (None, "commands"):
            return False
        bar = self.query_one(InputBar)
        if not bar.draft_has_focus or not bar.can_expand_prompt:
            return False
        if mode is None and key in ("up", "down"):
            # An edit and an arrow can reach the editor before SlashQueryChanged reaches us.
            if not bar.pending_slash_query or bar.draft().is_managed_shortcut:
                return False
            self._suggestions.on_slash_query_changed(bar.value, refresh=False)
            mode = self._suggestions.suggestion_mode
            if mode != "commands":
                return False
            # Navigate the current cache before starting a new read behind this key burst.
            bar.after_draft_keys(self._suggestions.refresh_prompt_shortcuts)
        if mode == "commands" and self._suggestions.command_query != bar.value:
            # TextChanged may still be in flight. Never let an old choice replace a newer draft.
            self._suggestions.on_text_changed(bar.value)
            mode = self._suggestions.suggestion_mode
            if key in ("up", "down") and mode != "commands":
                return True
        if mode == "commands" and key in ("up", "down"):
            self._suggestions.on_suggestion_navigate(key)
            return True
        draft = bar.draft()
        source = draft.command_source()
        slash = source.slash
        if slash is None:
            return False
        if self._state.session.foreground_transition is not None or (
            key == "enter" and (self._state.transition_busy or bar.agent_loading)
        ):
            return True
        if mode == "commands":
            popup = self.query_one(SuggestionList)
            if popup.selection_lost and self._suggestions.prompt_shortcut_direct_send_enabled():
                self._suggestions.warn_selection_gone()
                return True
            if popup.chosen_value is not None and slash.bare:
                return self._suggestions.on_suggestion_select(key == "enter")
        typed = self._suggestions.resolve_draft_name(draft, source)
        if (
            key == "enter"
            and typed.kind == "command"
            and is_slash_command_candidate(draft.sent_text().strip())
            and self._suggestions.reject_disabled_command(slash.name)
        ):
            return True
        if typed.kind in ("shortcut", "pending", "unavailable"):
            if key == "enter":
                bar.submit_typed_command()
            elif typed.kind == "pending":
                self._warn_slash_command(_SHORTCUTS_LOADING_TAB.bind(), title=PROMPT_SHORTCUT_TITLE.bind())
            else:
                self._suggestions.expand_typed_name(typed, draft)
            return True
        if mode == "commands" and slash.bare and self.query_one(SuggestionList).highlighted_prompt is not None:
            return self._suggestions.on_suggestion_select(key == "enter")
        return False

    def _defer_command_selection(self, value: str, execute: bool, kind: str) -> bool:
        if self._suggestions.waiting_for_exact_shortcut(value):
            notice = _SHORTCUTS_LOADING if execute else _SHORTCUTS_LOADING_TAB
            self._warn_slash_command(notice.bind(), title=PROMPT_SHORTCUT_TITLE.bind())
            return True
        # Consume a confirmed skill before later keystrokes can enter the next draft.
        if kind != "prompt" and not (kind == "skill" and execute):
            return False
        bar = self.query_one(InputBar)
        if (
            bar.can_expand_prompt
            and bar.value == self._suggestions.command_query
            and not bar.draft().is_managed_shortcut
            and self._state.session.foreground_transition is None
            and not (execute and (self._state.transition_busy or bar.agent_loading))
        ):
            self._suggestions.on_suggestion_selected("commands", value, execute, kind)
        return True

    @on(InputBar.SuggestionSelect)
    def _on_suggestion_select(self, event: InputBar.SuggestionSelect) -> None:
        self._suggestions.on_suggestion_select(event.execute)

    @on(SuggestionList.Selected)
    def _on_suggestion_selected(self, event: SuggestionList.Selected) -> None:
        # A selection posted before expansion can arrive after the draft changed.
        if event.mode in ("commands", "subcommands") and self.query_one(InputBar).draft().is_managed_shortcut:
            return
        self._suggestions.on_suggestion_selected(event.mode, event.text, event.execute, event.kind)

    @on(SuggestionList.RowWidthChanged)
    def _on_suggestion_row_width_changed(self, _event: SuggestionList.RowWidthChanged) -> None:
        self._suggestions.on_suggestion_row_width_changed()

    @on(InputBar.SuggestionDismiss)
    @on(SuggestionList.Dismissed)
    def _on_suggestion_dismissed(self, _event: InputBar.SuggestionDismiss | SuggestionList.Dismissed) -> None:
        self._suggestions.dismiss_suggestions()

    # ------------------------------------------------------------------ #
    # Input bar action buttons
    # ------------------------------------------------------------------ #

    @on(InputBar.SteerRequested)
    def _on_steer_requested(self, event: InputBar.SteerRequested) -> None:
        if self.query_one(InputBar).owns_queued_action(event.queue_generation):
            self._input_flow.steer_pending_injection()

    @on(InputBar.CancelQueueRequested)
    def _on_cancel_queue_requested(self, event: InputBar.CancelQueueRequested) -> None:
        if self.query_one(InputBar).owns_queued_action(event.queue_generation):
            self._input_flow.cancel_pending_injection()

    @on(InputBar.InterruptRequested)
    def _on_interrupt_requested(self, event: InputBar.InterruptRequested) -> None:
        """Stop button clicked — interrupt the running agent."""
        self._publish_interrupt(run_generation=event.run_generation)

    @on(InputBar.RetryRequested)
    def _on_retry_requested(self, event: InputBar.RetryRequested) -> None:
        """Retry button clicked — retry from current state.

        ``event.text`` carries any note the user typed before clicking
        Continue/Retry.  When non-empty, the engine uses it as the
        mid-turn continuation prompt.
        """
        if self._workflow.workflow_mode:
            return
        if self._suggestions.suggestion_mode == "history":
            self._suggestions.dismiss_suggestions()
        if self._model_unconfigured():
            # A retry re-runs the turn against the model just like a fresh
            # submit. The composer already consumed the typed note, so hand
            # it back — unless a draft landed in the meantime, which wins; the
            # inline status action stays visible for after the user configures
            # a model.
            self.query_one(InputBar).restore_draft(event.draft if event.draft is not None else event.text)
            self._show_model_unconfigured_dialog()
            return
        self._input_flow.request_retry(event.text, event.draft)

    # The card and the config actions are built before the input flow, and
    # the config actions before the card: these look each up when called.

    def _on_user_picked_agent_or_model(self) -> None:
        self._prompt_card.on_user_pick()

    def _route_submit(self, request: SubmitRequest) -> SubmitRoute:
        """Where a submit gesture's draft goes: the one answer for Enter, Send, Continue and the list's fallback.

        Called by the input bar at the gesture, before it touches the
        composer. A typed ``/name arguments`` for a prompt shortcut lands in
        the draft unless direct send is enabled for this Enter. While shortcuts are still being read,
        a ``/name`` that may be one waits in the composer with a notice. A
        draft that names a command or skill runs as one, a prompt shortcut's
        too (typed over it, say), except from the Continue button, whose text
        is always a note. Any other shortcut's draft with work to do (commands,
        a switch) goes as a new message, or stays (``taken``) while it cannot
        go yet (:meth:`PromptCardController.route`).
        """
        if self._workflow.workflow_mode:
            # Workflow mode handles no chat submit; the input bar sends it nowhere, as before.
            return default_submit_route(request)
        draft = request.draft
        if draft.is_managed_shortcut:
            route = self._prompt_card.route(draft, continue_button=request.continue_turn and not request.runs_commands)
            return "message" if route == "send" else "taken"
        source = draft.command_source()
        typed = self._suggestions.resolve_draft_name(draft, source)
        if (
            not request.enter
            and self._suggestions.suggestion_mode == "commands"
            and self._suggestions.command_query == draft.text
        ):
            # Buttons preview a deliberate choice like Tab. A fuzzy shortcut
            # also previews when there is no exact command or skill to run.
            popup = self.query_one(SuggestionList)
            if popup.chosen_value is not None or (
                draft.owner is None and typed.kind == "none" and popup.highlighted_prompt is not None
            ):
                self._suggestions.on_suggestion_select(execute=False)
                return "taken"
        intent: SubmitRoute = "continue" if request.continue_turn else "message"
        text, slash = source.text, source.slash
        if request.runs_commands and slash is not None and slash.name == "btw":
            if not slash.arguments.strip():
                return "command"
            if self._btw.busy:
                self._warn_slash_command(BTW_BUSY.bind())
                return "taken"
            if self._model_unconfigured():
                self._show_model_unconfigured_dialog()
                return "taken"
            return "command"
        if typed.kind == "pending":
            self._warn_slash_command(_SHORTCUTS_LOADING.bind(), title=PROMPT_SHORTCUT_TITLE.bind())
            return "taken"
        if (
            request.enter
            and draft.owner is None
            and typed.shortcut is not None
            and self._suggestions.prompt_shortcut_direct_send_enabled()
        ):
            self._suggestions.dismiss_suggestions()
            expanded = self._suggestions.build_typed_shortcut_draft(typed, draft)
            if expanded is not None:
                self._submit_shortcut(request, expanded)
            return "taken"
        if self._suggestions.expand_typed_name(typed, draft):
            return "taken"
        # Clear only commands that _on_user_input can dispatch. A path like
        # /tmp or a multiline message headed by /help still goes to the model.
        if request.runs_commands and typed.kind == "command" and is_slash_command_candidate(draft.sent_text().strip()):
            return "command"
        if draft.owner is not None:
            return self._expanded_submit_route(request, draft, typed)
        if request.runs_commands and (typed.kind != "none" or is_slash_command_candidate(text.strip())):
            return "message"
        return intent

    def _expanded_submit_route(
        self, request: SubmitRequest, draft: ChatDraft, typed: TypedName, *, direct: DirectTarget | None = None
    ) -> SubmitRoute:
        route = self._prompt_card.route(
            draft, continue_button=request.continue_turn and not request.runs_commands, direct=direct
        )
        if route == "keep":
            return "taken"
        if route == "send" or (request.runs_commands and typed.kind != "none"):
            return "message"
        return "continue" if request.continue_turn else "message"

    def _receiver_skill_preview(self, target: DirectTarget, text: str) -> bool:
        """Predict only skill routes introduced by an actual agent switch, without discovering files."""
        from chrys.foundation.text.slash import parse_slash_draft
        from chrys.service.skills.loader import validate_skill_metadata

        if not target.agent or target.agent == self._state.runtime.profile_name:
            return False
        slash = parse_slash_draft(text)
        if slash is None or not slash.name:
            return False
        provider = self._services.engine_provider
        current = provider().agent_profile if provider is not None else None
        receiver = next((profile for profile in self._prompt_card_agents() if profile.name == target.agent), None)
        # The runtime, rather than an edited registry entry, owns the scanned source configuration.
        if current is None or receiver is None or not self._state.runtime.details_confirmed:
            return True
        token = slash.name
        if any(
            skill.name == token and validate_skill_metadata(skill.name, skill.description) is None
            for skill in receiver.skills.inline
        ):
            return True
        skills = self._state.runtime.details.skill_details
        # A native casefold collision hides a managed alias behind its qualified route.
        # The existing manifest can prove that possibility without loading plugin state.
        if any(skill.qualified_route and skill.name == skill.qualified_route for skill in skills) and any(
            not skill.qualified_route and skill.name != token and skill.name.casefold() == token.casefold()
            for skill in skills
        ):
            return True
        if validate_skill_metadata(token, "Skill") is not None:
            return False
        source, destination = current.skills, receiver.skills
        handle = self._services.settings_handle
        workdir_enabled = handle is not None and handle.settings.workdir_skills_enabled
        return (
            not set(destination.paths).issubset(source.paths)
            or (destination.auto_load_user_agents_skills and not source.auto_load_user_agents_skills)
            or (workdir_enabled and destination.auto_load_cwd_agents_skills and not source.auto_load_cwd_agents_skills)
        )

    def _submit_shortcut(self, request: SubmitRequest, expanded: ChatDraft) -> None:
        bar = self.query_one(InputBar)
        target = self._prompt_card.target_of(expanded)
        if target is None:
            bar.expand_prompt(expanded)
            return
        sent = expanded.sent_text()
        text = sent.strip()
        typed = self._suggestions.direct_submit_name(expanded, text)
        if typed is None or (
            not expanded.is_managed_shortcut and typed.kind != "command" and self._receiver_skill_preview(target, text)
        ):
            bar.expand_prompt(expanded)
            return
        if self._suggestions.prompt_shortcuts_loading:
            self._warn_slash_command(_SHORTCUTS_LOADING.bind(), title=PROMPT_SHORTCUT_TITLE.bind())
            return
        if not bar.confirm_no_quote_in_command(expanded):
            return
        route = self._expanded_submit_route(request, expanded, typed, direct=target)
        if route == "taken":
            return
        if self._model_unconfigured():
            self._show_model_unconfigured_dialog()
            return
        place = self._input_flow.place()

        def valid() -> bool:
            return self._input_flow.place() == place and self._prompt_card.target_of(expanded) == target

        def target_changed(restored: bool) -> None:
            if self._input_flow.place() != place or not bar.is_attached:
                return
            if restored and bar.can_expand_prompt and self._prompt_card.target_of(expanded) is None:
                self._prompt_card.on_draft_changed()
            else:
                self._warn_slash_command(_TARGET_CHANGED.bind(), title=PROMPT_SHORTCUT_TITLE.bind())

        self._input_flow.submit_direct(
            expanded,
            valid=valid,
            target_changed=target_changed,
            revision=lambda: bar.draft_revision,
            text=sent if route == "continue" else text,
            retry=route == "continue",
        )

    @on(ConversationStatusAction.Pressed)
    def _on_conversation_status_action_pressed(self, event: ConversationStatusAction.Pressed) -> None:
        """Retry/continue button clicked from an error or interrupted status.

        Resumes without a continuation prompt: any draft typed in the input
        bar stays there.  Sending the draft as the mid-turn prompt is the
        input bar's Continue button (``InputBar.RetryRequested``).
        """
        event.stop()
        input_bar = self.query_one(InputBar)
        if self._state.transition_busy or not input_bar.retry_mode:
            return
        if self._model_unconfigured():
            self._show_model_unconfigured_dialog()
            return
        self._input_flow.request_retry("")

    @on(InterruptedMessage.RollbackRequested)
    def _on_interrupted_rollback(self, event: InterruptedMessage.RollbackRequested) -> None:
        event.stop()
        self._rollback_from_message(event.message, None)

    @on(UserMessage.RollbackRequested)
    def _on_user_message_rollback(self, event: UserMessage.RollbackRequested) -> None:
        event.stop()
        self._rollback_from_message(event.message, event.target_turn)

    def _rollback_from_message(self, message: UserMessage | InterruptedMessage, target_turn: int | None) -> None:
        if self._workflow.workflow_mode:
            message.set_rollback_disabled(False)
            return
        self.run_worker(
            self._rollback_controller.rollback_from_message(
                target_turn,
                on_complete=lambda: message.set_rollback_disabled(False),
            ),
            exclusive=False,
            group="rollback-entry",
        )

    @on(ToolViewRequested)
    def _on_tool_view_requested(self, event: ToolViewRequested) -> None:
        """Open a detailed tool-view modal requested by a tool widget."""
        from chrys.app.tui.screens.dialogs.tool_view import ToolDetailModal

        event.stop()
        self.app.push_screen(ToolDetailModal.from_request(event))

    @on(InputBar.NewSessionRequested)
    def _on_new_session_requested(self, _event: InputBar.NewSessionRequested) -> None:
        """New button clicked — start a fresh session."""
        if self._state.run.agent_running or self._state.transition_busy or self._services.execution_busy():
            return
        self._create_new_session()

    @on(StatusBar.DetailsClicked)
    def _on_status_details_clicked(self, _event: StatusBar.DetailsClicked) -> None:
        """Open the active runtime details modal."""
        self.action_runtime_details()

    @work(thread=False)
    async def _create_new_session(self) -> None:
        if self._state.run.agent_loading:
            return
        self._session_title.set_terminal_title_for_cwd()
        await self._sessions.create_new_session()

    @work(thread=False)
    async def _resume_session(self, selector: str) -> None:
        if self._state.run.agent_loading:
            return
        await self._sessions.resume_session(selector)

    @work(thread=False)
    async def _fork_current_session(self) -> None:
        await self._sessions.fork_current_session()

    def _clear_workspace_marker_for_user_message(self) -> None:
        self._state.workspace_marker.original_cwd = None

    def _commit_profile_switch_marker(self) -> None:
        # Once messages are exchanged, the switch indicator becomes permanent.
        # The next switch will use a new unique key, so the old widget stays
        # untouched in the chat.
        if self._state.profile_marker.from_profile is not None:
            self._state.profile_marker.from_profile = None
            self._state.profile_marker.to_profile = None

    # ------------------------------------------------------------------ #
    # Header and status-bar tags, model switching ($)
    # ------------------------------------------------------------------ #

    @on(AppHeader.ApprovalBadgeClicked)
    def _on_approval_badge_clicked(self, _event: AppHeader.ApprovalBadgeClicked) -> None:
        """Open the approval mode picker modal."""
        self._config_actions.on_approval_badge_clicked()

    def _refresh_session_workspace(self) -> None:
        self._workspace_indicator_folder_key = None
        self._refresh_workspace()

    def _refresh_workspace(self) -> None:
        if not composed_live(self) or self._services.state_store is None:
            return
        if self._state.workspace.workspace_known:
            self._sync_workspace_indicator()
            # Reference folders hold shortcuts too: a workspace change that keeps the primary folder must read them now.
            self._suggestions.follow_prompt_shortcut_folders()
        # A restore's SessionReady comes before the restore is committed; SessionRestored binds the page.
        if self._state.workspace.workspace_known and not self._state.session.restoring_session:
            panel = self._workspace_page()
            panel.set_session(
                self._state.workspace.membership,
                self._services.state_store,
                self.chat_session_id,
                self.chat_session_title,
                registry=self._services.workspaces,
            )
        self._request_workspace_order()

    @on(WorkspacePanel.OrderWanted)
    def _workspace_order_wanted(self, event: WorkspacePanel.OrderWanted) -> None:
        event.stop()
        self._request_workspace_order()

    def _request_workspace_order(self) -> None:
        self._workspace_refresh_requested = True
        if not self._workspace_refresh_pending:
            self._workspace_refresh_pending = True
            self._start_worker(self._read_workspace_snapshot)

    async def _read_workspace_snapshot(self) -> None:
        try:
            # A refresh requested during a read may follow a registry write, so read again before publishing.
            while self._workspace_refresh_requested and composed_live(self):
                self._workspace_refresh_requested = False
                cwd, current_id = self._workspace_cwd(), self._state.workspace.workspace_id
                order = await run_abandonable(
                    "icode-workspace-order",
                    read_workspace_order,
                    self._services.workspaces,
                    cwd,
                    current_id,
                    self._workspace_order,
                )
                if composed_live(self) and not self._workspace_refresh_requested:
                    if (cwd, current_id) != (self._workspace_cwd(), self._state.workspace.workspace_id):
                        self._workspace_refresh_requested = True
                        continue
                    self._apply_workspace_order(order)
                    if order.workspaces and not order.physical and order is not self._workspace_refining:
                        self._workspace_refining = order
                        self._refine_workspaces(order)
        except Exception:
            logger.warning("Could not read workspace order", exc_info=True)
        finally:
            self._workspace_refresh_pending = False

    @work(group="workspace-order", exclusive=True, exit_on_error=False)
    async def _refine_workspaces(self, order: WorkspaceOrder) -> None:
        try:
            refined = await run_abandonable("icode-workspace-order", refine_workspace_order, order)
            if self._workspace_order is order:
                self._apply_workspace_order(refined)
        finally:
            if self._workspace_refining is order:
                self._workspace_refining = None

    def _workspace_picker_read(self, order: WorkspaceOrder) -> None:
        current = self._workspace_order
        if order is current or (order.physical and current is not None and order.snapshot is not current.snapshot):
            return
        self._apply_workspace_order(order)
        # An older in-flight read must reread before publishing over this picker snapshot.
        if self._workspace_refresh_pending:
            self._workspace_refresh_requested = True

    @property
    def _workspace_snapshot(self) -> RegistrySnapshot | None:
        """The registry read the current workspace order was built from."""
        return self._workspace_order.snapshot if self._workspace_order is not None else None

    def _apply_workspace_order(self, order: WorkspaceOrder) -> None:
        if not composed_live(self) or (order.cwd, order.current_id) != (
            self._workspace_cwd(),
            self._state.workspace.workspace_id,
        ):
            return
        previous, listed = self._workspace_snapshot, self._workspace_order
        self._workspace_order = order
        self._apply_workspace_snapshot(order.snapshot, previous)
        if listed is None or (listed.workspaces, listed.current_id) != (order.workspaces, order.current_id):
            self._suggestions.refresh_open_choices()
        if order is not listed:
            self._workspace_page().workspace_order_changed(order)

    def _apply_workspace_snapshot(self, snapshot: RegistrySnapshot, previous: RegistrySnapshot | None) -> None:
        if not self._state.workspace.workspace_known:
            return
        if (
            (previous.error if previous is not None else None) != snapshot.error
            or previous is None
            or previous.workspaces != snapshot.workspaces
        ):
            self._sync_workspace_indicator()

    def _sync_workspace_indicator(self) -> None:
        """Probe the indicator's folders again when they changed, then repaint it."""
        folder_key = self._workspace_folder_key()
        if folder_key != self._workspace_indicator_folder_key:
            self._workspace_indicator_folder_key = folder_key
            self._missing_workspace_folders = frozenset()
            if folder_key[1]:
                self._check_workspace_indicator_folders(folder_key)
        self._refresh_workspace_indicator()

    def _workspace_folder_key(self) -> tuple[str, tuple[str, ...]]:
        workspace = self._state.workspace.membership
        if workspace is None:
            return "", ()
        snapshot = self._workspace_snapshot
        saved = snapshot.workspace(workspace.id) if snapshot is not None else None
        folders = dict.fromkeys(
            (
                workspace.primary_cwd,
                *(directory.path for directory in workspace.working_dirs),
                *((directory.path for directory in saved.working_dirs) if saved is not None else ()),
            )
        )
        return workspace.id, tuple(folders)

    def _refresh_workspace_indicator(self) -> None:
        if not self._state.workspace.workspace_known:
            return
        workspace = self._state.workspace.membership
        snapshot = self._workspace_snapshot
        key = self._workspace_folder_key()
        missing = self._missing_workspace_folders if key == self._workspace_indicator_folder_key else frozenset()
        installed = (
            {workspace.primary_cwd, *(directory.path for directory in workspace.working_dirs)}
            if workspace is not None
            else set()
        )
        state = workspace_text.compute_workspace_indicator_state(
            self._language_localizer(),
            workspace.name if workspace is not None else None,
            tuple(folder for folder in key[1] if folder in installed or folder in missing),
            missing,
            snapshot.error.display_message if snapshot is not None and snapshot.error is not None else None,
        )
        self.query_one(StatusBar).set_workspace(state)

    def _check_workspace_indicator_folders(self, key: tuple[str, tuple[str, ...]]) -> None:
        if key not in self._workspace_probes:
            self._workspace_probes.add(key)
            self._probe_workspace_folders(key)

    @work(group="workspace-tooltip", exit_on_error=False)
    async def _probe_workspace_folders(self, key: tuple[str, tuple[str, ...]]) -> None:
        try:
            missing = await run_abandonable(
                "icode-workspace-folders", workspace_text.find_missing_tooltip_folders, key[1]
            )
        finally:
            self._workspace_probes.discard(key)
        if (
            key == self._workspace_indicator_folder_key
            and missing != self._missing_workspace_folders
            and composed_live(self)
        ):
            self._missing_workspace_folders = missing
            self._refresh_workspace_indicator()

    def _workspace_page(self) -> WorkspacePanel:
        """The sidebar's Workspace page, looked up once: the first query after the chat changes walks every widget."""
        if self._workspace_panel is None:
            self._workspace_panel = self.query_one(WorkspacePanel)
        return self._workspace_panel

    def _workspace_session_loaded(self, session_id: str, meta: SessionMeta) -> None:
        """A restored chat's saved time and surface, as its row in the session list has them."""
        if composed_live(self) and isinstance(meta, ChatSessionMeta):
            self._workspace_page().current_session_saved(session_id, meta.updated_at, meta.last_surface)

    def _workspace_session_saved(self, event: SessionSaved) -> None:
        if composed_live(self) and event.session_id:
            panel = self._workspace_page()
            if event.updated_at is None:
                # The first /btw archive has its own persisted title and ordering time.
                panel.refresh_sessions()
            else:
                panel.current_session_saved(event.session_id, event.updated_at, event.last_surface)

    def _workspace_sessions_changed(self) -> None:
        if composed_live(self):
            self._workspace_page().refresh_sessions()

    async def _start_workspace_session(self, event: SessionNew, is_current: Callable[[], bool]) -> bool:
        await self._sessions.create_new_session(event, confirmation_is_current=is_current)
        return event.result is not None and event.result.error is None

    def _on_picker_screen_change(self, _screen: Screen) -> None:
        self._workspace_picker.screen_changed()

    async def _wait_after_workspace_edit(self) -> bool:
        """Let a successful rebuild's final frame clear before preparing the picker again."""
        from chrys.app.tui.screens.dialogs.agent_load import AgentLoadDialog

        if not self._view_adapter.is_attached:
            return False
        top = self.app.screen
        if top is self:
            return True
        if not isinstance(top, AgentLoadDialog) or not top.has_class("-success"):
            return False

        changed: asyncio.Future[bool] = asyncio.get_running_loop().create_future()
        signal = self.app.screen_change_signal

        def settle(screen: Screen) -> None:
            if not changed.done():
                changed.set_result(screen is self)

        signal.subscribe(top, settle, immediate=True)
        try:
            return await changed
        finally:
            signal.unsubscribe(top)

    async def _confirm_workspace_switch(self, target: Workspace | None, created: bool) -> WorkspaceSwitchChoice:
        if created:
            # The definition is already saved while the user decides whether to enter it.
            self._refresh_workspace()
        return await self._workspace_actions.confirm_workspace_switch(target, created)

    @on(WorkspacePanel.SessionSelected)
    def _workspace_session_selected(self, event: WorkspacePanel.SessionSelected) -> None:
        event.stop()
        if not composed_live(self) or not self._workspace_page().can_restore_session(event.session_id):
            return
        if self._state.submit.active:
            # The same notice typing gets while a message is still being sent.
            self._view_adapter.flash_submit_still_sending()
            return
        if not self._workspace_picker.busy(workspace_text.SESSION_BUSY):
            from chrys.app.tui.screens.sessions import ChatSessionPick

            selection = (
                event.session_id if event.snapshot is None else ChatSessionPick(event.session_id, event.snapshot)
            )
            self._start_worker(partial(self._restore_session_or_flash, selection))

    @on(WorkspacePanel.EditRequested)
    def _workspace_edit_requested(self, event: WorkspacePanel.EditRequested) -> None:
        event.stop()
        if composed_live(self) and not self._workflow.workflow_mode:
            self._workspace_picker.edit(event.workspace)

    @on(WorkspacePanel.NewSessionRequested)
    def _workspace_new_session_requested(self, event: WorkspacePanel.NewSessionRequested) -> None:
        event.stop()
        if composed_live(self) and not self._workflow.workflow_mode:
            self._workspace_picker.new_session(event.workspace_id)

    @on(StatusBar.WorkspaceHovered)
    def _on_workspace_hovered(self) -> None:
        key = self._workspace_indicator_folder_key
        if key is not None and key[1]:
            self._check_workspace_indicator_folders(key)

    @on(StatusBar.WorkspaceTagClicked)
    def _on_workspace_tag_clicked(self, _event: StatusBar.WorkspaceTagClicked) -> None:
        if not self._workflow.workflow_mode:
            self._workspace_picker.open()

    @on(StatusBar.ProfileTagClicked)
    def _on_profile_tag_clicked(self, _event: StatusBar.ProfileTagClicked) -> None:
        """Open the agent picker modal."""
        self._config_actions.on_profile_tag_clicked()

    @on(StatusBar.ModelTagClicked)
    def _on_model_tag_clicked(self, event: StatusBar.ModelTagClicked) -> None:
        """Route the model tag's semantic action."""
        if not self._workflow.workflow_mode:
            self._config_actions.on_model_tag_clicked(event.mode)

    @on(StatusBar.SelectorBusy)
    def _on_selector_busy(self, event: StatusBar.SelectorBusy) -> None:
        """Explain why a selector ignored a click during a run."""
        if not self._workflow.workflow_mode:
            if event.selector == "workspace":
                self._workspace_picker.busy()
            else:
                self._config_actions.on_selector_busy(event.selector)

    @work(thread=False)
    async def _switch_model_profile(self, profile_id: str) -> None:
        """Commit a Chat model suggestion only while its owner remains active."""
        if self._workflow.workflow_mode or not self._model_selection_is_committable(profile_id):
            return
        await self._config_actions.on_model_picked(profile_id)

    def _model_selection_is_committable(self, profile_id: str) -> bool:
        """Re-check every guard the displayed suggestion rows were built on.

        The suggestion popup outlives a pushed screen, so between the rows
        being built and one being chosen F4 can retire the profile and F2 can
        hand model ownership to an agent. ``activate_model_profile`` persists
        whatever id it is handed, so the last word has to be taken here rather
        than trusted from a row that may have gone stale on screen.
        """
        if self._state.run.agent_running or self._state.transition_busy or self._services.execution_busy():
            return False
        if is_model_selection_locked(
            self._state.runtime.details.model,
            runtime_confirmed=self._state.runtime.details_confirmed,
        ):
            return False
        registry = self._services.model_registry
        profile = None if registry is None else registry.get(profile_id)
        return profile is not None and is_model_profile_selectable(profile)

    # ------------------------------------------------------------------ #
    # Model config (/model)
    # ------------------------------------------------------------------ #

    def _open_model_config(self) -> None:
        """Open the model configuration modal."""
        self._config_actions.open_model_config()

    # ------------------------------------------------------------------ #
    # Agent config (/agents with optional tab subcommands)
    # ------------------------------------------------------------------ #

    def action_agents_config(self) -> None:
        """Open the agent configuration modal (F2)."""
        self._open_agent_config()

    def action_models_config(self) -> None:
        """Open the model configuration modal (F4)."""
        self._open_model_config()

    def action_settings(self) -> None:
        """Open the Settings dialog (F10)."""
        self._open_settings()

    def _start_manual_reload(self) -> None:
        if self._services.execution().kind == "workflow":
            self._warn_slash_command(_WORKFLOW_RELOAD_BUSY.bind(), title=SETTINGS_TITLE.bind())
            return
        if self.theme_editor is not None or self._theme_editor_opening:
            # The editor owns the theme on screen and the file it is editing.
            self._warn_slash_command(_THEME_EDITOR_RELOAD_BUSY.bind(), title=SETTINGS_TITLE.bind())
            return
        session_id = self._current_chat_session_id()
        self._start_worker(partial(self._reload_settings_from_disk, session_id, self._services.session_generation()))

    async def _reload_settings_from_disk(self, session_id: str | None, generation: int) -> None:
        self._manual_reloads_running += 1
        try:
            await self._flush_and_publish_manual_reload(session_id, generation)
        finally:
            self._manual_reloads_running -= 1

    async def _flush_and_publish_manual_reload(self, session_id: str | None, generation: int) -> None:
        from chrys.app.tui.theme_loader import scan_user_themes
        from chrys.foundation.events.types import SettingsReload

        queue = self._settings_persistence()
        failures = queue.failures
        coordinator = self._existing_settings_coordinator()
        finalize_failures = coordinator.finalize_failures if coordinator is not None else 0
        while True:
            writes = queue.save_generation
            if not await queue.flush():
                return
            coordinator = self._existing_settings_coordinator()
            if coordinator is not None:
                error = await coordinator.wait_for_finalize(finalize_failures)
                if error is not None:
                    self._view_adapter.notify(error, title=_RELOAD_FINALIZE_FAILED.bind(), severity="error", timeout=8)
                    return
            if queue.failures != failures:
                return
            if writes == queue.save_generation:
                break
        if generation == self._services.session_generation() and (
            not self.chat_session_id or session_id == self.chat_session_id
        ):
            projection: dict[str, str | bool] = {
                **self._notification_service().settings.to_settings_fields(),
                "trajectory_verify_commands": self._trajectory_verify_commands,
                "theme": self.app.theme,
                "locale": self._language_localizer().requested_locale,
                "editor_keymap": self._editor_mode.value,
            }
            # Off the loop, and only put on screen if the whole reload succeeds.
            themes = await asyncio.to_thread(scan_user_themes)
            self._manual_reload_themes = themes
            try:
                command = SettingsReload(
                    manual=True,
                    session_id=session_id or None,
                    tui_projection=projection,
                    available_themes=cast("ChrysApp", self.app).themes_after(themes),
                )
                await self._config_actions.reload_settings(command)
            finally:
                if self._manual_reload_themes is themes:
                    self._manual_reload_themes = None
            for warning in themes.warnings:
                await self._services.bus.publish(warning)
        else:
            self._warn_slash_command(RELOAD_SESSION_CHANGED.bind(), title=SETTINGS_TITLE.bind())

    def action_runtime_details(self) -> None:
        """Open the active runtime details modal."""
        self._config_actions.open_runtime_details()

    def prompt_shortcut_sources_loader(self) -> Callable[[], list[tuple[Path, list[PromptShortcut]]]]:
        """A blocking read of the prompt shortcuts by source folder, as the / list reads them now."""
        return self._suggestions.prompt_shortcut_sources_loader()

    def shortcut_model_text(self, spec: str) -> str:
        """How a shortcut's ``model`` is listed, against the models configured now (as the card matches it)."""
        return listed_shortcut_model(spec, self._prompt_card_models())

    def on_hook_indicator_clicked(self, event: HookIndicator.Clicked) -> None:
        """Show the sidebar's Hooks tab, and over it the run the indicator shows, if any.

        The tab opens the sidebar if it is closed, so closing the run's details
        lands on the list, scrolled to that run's row and marking it. A workflow hides that tab, and the sidebar
        stays closed while an agent loads or the theme editor holds it hidden: there, with no run shown, the
        configured hooks show instead.
        """
        detail = self._hook_run_detail(event.run_id) if event.run_id else None
        listed = False
        if not self._workflow.workflow_mode:
            sidebar = self.query_one(SidebarPanel)
            if not sidebar.is_visible:
                self._navigation.toggle_sidebar()
            sidebar.focus_tab(SIDEBAR_HOOKS_TAB)
            if detail is not None:
                sidebar.hooks_panel.select(event.run_id)
            listed = sidebar.is_visible
        if detail is not None:
            from chrys.app.tui.screens.dialogs.hook_run import HookRunModal

            self.app.push_screen(HookRunModal(detail, latest=self._hook_run_detail))
        elif not listed:
            from chrys.app.tui.screens.dialogs.runtime_details import RUNTIME_DETAILS_HOOKS_TAB

            self._config_actions.open_runtime_details(initial_tab=RUNTIME_DETAILS_HOOKS_TAB)

    def _hook_runs(self) -> tuple[HookRunRecord, ...]:
        provider = self._services.engine_provider
        return EngineReadModel(provider()).hook_runs() if provider is not None else ()

    def _hook_runs_dropped(self) -> int:
        provider = self._services.engine_provider
        return EngineReadModel(provider()).hook_runs_dropped() if provider is not None else 0

    def _hook_run_detail(self, run_id: str) -> HookRunDetail | None:
        provider = self._services.engine_provider
        return EngineReadModel(provider()).hook_run_detail(run_id) if provider is not None else None

    def _configured_hook_count(self) -> int:
        return enabled_hook_count(self._state.runtime.details)

    @on(HookRunList.Opened)
    def _open_hook_run(self, event: HookRunList.Opened) -> None:
        event.stop()
        detail = self._hook_run_detail(event.run_id)
        if detail is not None:
            from chrys.app.tui.screens.dialogs.hook_run import HookRunModal

            self.app.push_screen(HookRunModal(detail, latest=self._hook_run_detail))

    def _open_settings(self, initial_tab: str = GENERAL_TAB_ID) -> None:
        """Open the Settings dialog at *initial_tab*."""
        self._config_actions.open_settings(initial_tab)

    def _schedule_notification_settings_save(self, settings: NotificationSettings) -> None:
        """Record the live choice, then persist it after a short debounce."""
        cast("ChrysApp", self.app).override_notification_settings(settings)
        self._settings_persistence().schedule(settings.to_settings_patch())

    async def _flush_settings_save(self) -> None:
        """Force any debounced settings write to complete before the app ends."""
        self._quitting = True
        await self._settings_persistence().flush()

    def _open_agent_config(self) -> None:
        """Open the unified agent configuration modal."""
        self._config_actions.open_agent_config()

    def _open_agent_config_tab(self, tab: str) -> None:
        """Open the agent configuration modal at a specific tab."""
        if tab == "plugins":
            registry = self._services.agent_registry
            name = self._config_actions.resolve_profile_name()
            if not registry or not registry.get_native_profile(name, ""):
                self._open_plugins("")
                return
        self._config_actions.open_agent_config_tab(tab)

    @on(ChatPanel.TitleClicked)
    def _on_chat_panel_title_clicked(self, _event: ChatPanel.TitleClicked) -> None:
        """Open the session title editor when the user clicks the border title."""
        self._session_title.open_editor()

    @on(WorkflowPanel.WorkingDirClicked)
    @on(ChatPanel.WorkingDirClicked)
    def _on_chat_panel_working_dir_clicked(
        self, _event: ChatPanel.WorkingDirClicked | WorkflowPanel.WorkingDirClicked
    ) -> None:
        """Open the file dialog when the user clicks the working directory subtitle."""
        self._workspace_actions.open_working_dir_picker()

    def _copy_agent_responses(self, arg: str) -> None:
        """Handle /copy slash command — copy agent, user, or full-conversation turns.

        Supported forms are ``/copy [N]``, ``/copy agent [N|all]``,
        ``/copy user [N|all]``, and ``/copy all``.  The legacy ``/copy N``
        form remains equivalent to ``/copy agent N``.

        Writes to both the host OS clipboard (pbcopy/clip.exe/xclip) and the terminal's
        OSC 52 clipboard. OSC 52 is what lets the copy reach the user's actual terminal
        clipboard in SSH / remote-tty sessions, where the native tools would otherwise
        copy to the remote host's clipboard (or fail outright).
        """
        self._copy_actions.copy_agent_responses(arg)

    def _toggle_fold(self) -> None:
        """Handle /fold slash command — collapse or expand all tool groups and thinking."""
        self._copy_actions.toggle_fold()

    def action_show_rollback(self, arg: str = "") -> None:
        """Open the picker or directly execute an explicit target.

        - ``/rollback`` with no argument: open the modal with the last
          turn pre-selected.
        - ``/rollback N``: directly discard the most recent ``N`` turns.
        - ``/rollback to N``: directly keep turns ``1..N`` and discard later turns.
        - Explicit targets restore eligible file changes by default and run
          under a blocking loading modal. Use the picker for conversation-only
          rollback.
        """
        self._rollback_controller.show_rollback(arg)

    def action_show_diff(self, arg: str = "") -> None:
        """Open a read-only file or the full diff for the active surface."""
        if arg and self._workflow.workflow_mode:
            self._warn_slash_command(_WORKFLOW_FILE_DIFF.bind())
        elif arg:
            self._diff_controller.show_file_diff(arg)
        elif self._workflow.workflow_mode:
            self._diff_controller.show_workflow_diff(
                self._workflow.session_id, self._workflow.workdir or self._workflow.cwd()
            )
        else:
            self._diff_controller.show_diff()

    # ------------------------------------------------------------------ #
    # Actions (keybindings)
    # ------------------------------------------------------------------ #

    def _set_agent_running(self, running: bool) -> None:
        if MainScreen._reactive_state_ready(self):
            self.agent_running_state = running
        else:
            MainScreen._apply_agent_running_state(self, running)

    def _apply_agent_running_state(self, running: bool) -> None:
        was_running = self._state.run.agent_running
        self._state.run.agent_running = running
        if running:
            self._state.run.turn_end_check_pending = True
            if not was_running:
                self._events.reset_chat_attention()
                self._session_title.run_started()
                self._state.run.generation += 1
                self._live_diff.reset_for_run_start(
                    LiveDiffOwner(
                        session_id=self._view_adapter.current_chat_session_id(),
                        session_generation=self._services.session_generation(),
                        run_generation=self._state.run.generation,
                    )
                )
        else:
            # Agent tool calls (write_file / edit_file / shell) may have
            # created or deleted files during the turn, so the resident ``@``
            # snapshot may be stale.  It keeps answering the next trigger,
            # which rescans in the background and swaps the result in.  A
            # workspace switch discards the snapshot instead (see
            # ``on_workspace_updated``).
            self._suggestions.mark_file_index_stale()
            if self._state.run.turn_end_check_pending:
                self._state.run.turn_end_check_pending = False
                self._workspace_actions.check_after_turn()
        input_bar = self.query_one(InputBar)
        if not running:
            # Unlock hands the draft back to the user immediately. A late
            # injection outcome may still render its bubble, but no longer
            # owns the composer or blocks the next submit.
            self._state.pending_injection.clear()
            if input_bar.locked:
                input_bar.unlock_and_keep()
        self.refresh_bindings()
        # Auto-dismiss interrupt confirmation when agent stops
        if not running and self._state.overlays.interrupt_confirm_active:
            self._navigation.dismiss_interrupt_confirm()
        self._session_title.sync_activity()

    def _set_agent_loading(self, loading: bool) -> None:
        if MainScreen._reactive_state_ready(self):
            self.agent_loading_state = loading
        else:
            MainScreen._apply_agent_loading_state(self, loading)

    def _apply_agent_loading_state(self, loading: bool) -> None:
        self._state.run.agent_loading = loading
        if MainScreen._reactive_state_ready(self):
            self.transition_busy_state = self._state.transition_busy
        input_bar = self.query_one(InputBar)
        if not loading and input_bar.locked and not self._state.run.agent_running:
            self._state.pending_injection.clear()
            input_bar.unlock_and_keep()
        # Loading hides the trajectory key; nothing else refreshes the footer when it ends.
        self._sync_main_bindings()
        self._sync_btw_composer()
        self._sync_trailing_status_action()
        self._suggestions.refresh_command_availability()

    def _set_has_messages(self, has: bool) -> None:
        if MainScreen._reactive_state_ready(self):
            self.has_messages_state = has
        else:
            self._state.run.has_messages = has

    def action_show_log_viewer(self) -> None:
        """Open the log viewer modal (F6)."""
        self._navigation.show_log_viewer()

    def action_open_guide(self) -> None:
        """Open the user guide (F8), as ``/help`` does."""
        self._navigation.open_guide()

    def action_copy_text(self) -> None:
        """Copy selected text to both terminal and system clipboard."""
        if self._copy_selected_text() == "empty":
            # Match stock Screen semantics: an empty selection defers the
            # key to the next namespace (the app-level ctrl+c quit hint).
            # A refused or failed selection is handled and keeps the key.
            raise SkipAction

    def _pending_selection_history(self) -> tuple[ChatPanel, object, HistorySelectionRange] | None:
        state = self._fallback_select_state
        if state is None:
            return self._chat_selection.pending_history()
        panel = self.query_one_optional(ChatPanel)
        if panel is not None:
            snapshot = self._fallback_select_snapshot
            if snapshot is not None and (selection := snapshot.selection_range) is not None:
                if not self._matches_history_selection(state):
                    self.clear_selection()
                    return None
                return panel, state, selection
            if (selection := self._chat_selection.pending_fallback_history(panel, state)) is not None:
                return panel, state, selection
        return None

    def _matches_history_selection(self, selection: object) -> bool:
        if isinstance(selection, SelectState):
            captured = self._fallback_select_snapshot
            snapshot = selection if captured is None else captured.state
            anchors = captured.anchors if captured is not None else None
            return (
                selection is self._fallback_select_state
                and snapshot.is_attached_to_dom()
                and snapshot.end is not None
                and (anchors is None or anchors.is_attached)
                and all(
                    leaf is None or leaf.is_attached
                    for leaf in (snapshot.start.content_widget, snapshot.end.content_widget)
                )
            )
        return self._chat_selection.matches_history_selection(selection)

    def _matching_history_preparation(self) -> _HistorySelectionPreparation | None:
        preparation = self._history_selection_preparation
        if preparation is not None and self._matches_history_selection(preparation.selection):
            return preparation
        return None

    def defer_selected_text(self, action: Callable[[], object], *, key: Hashable | None = None) -> bool:
        """Run a selection action after cold history has been laid out."""
        action_key = action if key is None else key
        if (preparation := self._matching_history_preparation()) is not None:
            preparation.actions.setdefault(action_key, action)
            return True
        pending = self._pending_selection_history()
        if pending is None:
            return False
        panel, selection, selection_range = pending
        if isinstance(selection, SelectState) and self._fallback_select_snapshot is None:
            snapshot = self._chat_selection.capture_fallback_selection(panel, selection, selection_range)
            self._fallback_select_snapshot = snapshot
            selection_range = snapshot.selection_range or selection_range
        self._release_history_selection()
        self._history_selection_panel = panel
        panel.history_selection_changed(True, selection=selection_range)
        preparation = _HistorySelectionPreparation(panel, selection, selection_range, {action_key: action})
        self._history_selection_preparation = preparation

        preparation.cancel = self.run_worker(
            partial(self._prepare_history_selection, preparation),
            name="prepare chat selection",
            exit_on_error=False,
        ).cancel
        return True

    async def _prepare_history_selection(self, preparation: _HistorySelectionPreparation) -> None:
        try:
            await preparation.panel.prepare_history_selection()
        except Exception, asyncio.CancelledError:
            if self._history_selection_preparation is preparation:
                preparation.cancel = None
                self._release_history_selection()
            raise
        if self._history_selection_preparation is preparation:
            preparation.cancel = None
            preparation.panel.refresh(layout=True)

    def _finish_history_selection(self) -> None:
        preparation = self._history_selection_preparation
        if preparation is None:
            return
        selection = preparation.selection
        if not self._matches_history_selection(selection):
            self._release_history_selection()
            return
        if preparation.cancel is not None:
            return
        committed: dict[Widget, Selection] | None = None
        if isinstance(selection, SelectState):
            if not preparation.panel.region:
                return
            snapshot = self._fallback_select_snapshot
            state = self._chat_selection.restore_fallback_selection(
                preparation.panel, selection if snapshot is None else snapshot.state
            )
            anchors = snapshot.anchors if snapshot is not None else None
            if preparation.panel.selection_needs_history_layout(*preparation.selection_range):
                return
            selections = self._chat_selection.fallback_selections(
                preparation.panel,
                state,
                preparation.selection_range,
                excluded_leaf=snapshot.excluded_leaf if snapshot is not None else None,
                anchors=anchors,
                complete=True,
            )
            if selections == self.selections:
                # Dict equality ignores order, so Textual's reactive setter
                # would retain the old visual ordering. Copy needs document order.
                self.set_reactive(Screen.selections, selections)
            else:
                self.selections = selections
            # The widget range now owns the selection. These pointer
            # coordinates describe only the viewport where the drag ended.
            committed = self.selections
            self._fallback_select_state = None
            self._fallback_select_snapshot = None
        elif self._pending_selection_history() is not None:
            return
        self._history_selection_preparation = None
        try:
            for action in preparation.actions.values():
                matches = (
                    self.selections is committed
                    if committed is not None
                    else self._matches_history_selection(selection)
                )
                if not matches:
                    break
                action()
        finally:
            # Showing the quote popup can reflow synchronously. Keep the
            # prepared range available until copy and quote have both run.
            if self._history_selection_preparation is None and self._history_selection_panel is preparation.panel:
                preparation.panel.history_selection_applied()

    def _release_invisible_history_selection(self, panel: ChatPanel) -> None:
        if self._history_selection_preparation is not None:
            return
        pick = self._pending_quote_pick
        popup = self._quote_popup()
        if pick is not None and pick[1] is panel and popup is not None and popup.is_shown:
            # The pill may have appeared while an anchored shrink is still settling.
            return
        selections = self.selections
        if not any(
            widget in selections and panel in widget.ancestors_with_self for widget in self._compositor.visible_widgets
        ):
            self._release_history_selection()

    def get_selected_text(self) -> str | None:
        """Get selected text, excluding tool-renderer UI chrome and results.

        Chat drags keep ``self.selections`` bounded to the visible slice of
        the transcript; the full anchored range is extracted here, once, from
        the logical selection model.
        """
        if self._matching_history_preparation() is not None or self._pending_selection_history() is not None:
            return None
        chat_text = self._chat_selection.extract_text()
        if chat_text is not None:
            return chat_text
        if not self.selections:
            return None

        widget_text: list[str] = []
        for widget, selection in self.selections.items():
            if is_tool_copy_excluded(widget):
                continue
            if widget.is_attached and (selected_text_in_widget := widget.get_selection(selection)) is not None:
                widget_text.extend(selected_text_in_widget)

        if not widget_text:
            return None
        return "".join(widget_text).rstrip("\n")

    def action_interrupt(self) -> None:
        self._publish_interrupt()

    @work(thread=False)
    async def _publish_interrupt(self, *, run_generation: int | None = None) -> None:
        if run_generation is not None and not self.query_one(InputBar).owns_running_action(run_generation):
            return
        if self._services.execution().kind == "workflow":
            self._workflow.run_control.stop()
            return
        await self._input_flow.publish_interrupt()

    def action_shell_to_background(self) -> None:
        last = self._state.runtime.background_tasks
        if last is not None and last.full:
            self._view_adapter.notify(_BACKGROUND_FULL.bind(), title=_BACKGROUND_FULL_TITLE.bind(), severity="warning")
            return
        self._start_worker(self._tool_actions.move_shells_to_background)

    @on(BackgroundTaskList.Opened)
    def _open_background_task(self, event: BackgroundTaskList.Opened) -> None:
        event.stop()
        task = self._background_task(event.task_id)
        if task is not None:
            self.app.push_screen(
                BackgroundTaskModal(task, latest=self._background_task, stop=self._stop_background_task)
            )

    @property
    def background_tasks_running(self) -> bool:
        """Whether any of the session's background commands runs."""
        return any(task.running for task in self.background_tasks_state)

    def _background_task(self, task_id: str) -> BackgroundTaskView | None:
        return next((task for task in self.background_tasks_state if task.id == task_id), None)

    def _stop_background_task(self, task_id: str) -> None:
        self._start_worker(partial(self._tool_actions.stop_background_task, task_id))

    async def _confirm_stopping_background_tasks(self, after_turn: int | None = None, *, exiting: bool = False) -> bool:
        """Whether the user lets the running background commands stop; True when none would.

        With *after_turn*, only those the turns after it started, as a rollback
        stops; *exiting* when quitting stops them. Await it in a worker: the
        answer arrives through this screen's queue.
        """
        tasks = [
            task
            for task in self.background_tasks_state
            if task.running and (after_turn is None or task.turn > after_turn)
        ]
        if not tasks:
            return True
        answer: asyncio.Future[bool] = asyncio.get_running_loop().create_future()

        def settle(confirmed: bool | None) -> None:
            if not answer.done():
                answer.set_result(bool(confirmed))

        note = ROLLBACK_NOTE if after_turn is not None else None
        self.app.push_screen(confirm_stopping(tasks, self, note=note, exiting=exiting), settle)
        return await answer

    # -- Per-subagent retry/abort bridging ---------------------------
    #
    # The :class:`SubAgentToolCall` renderer posts widget-level Textual
    # ``Message`` subclasses when the user clicks its Retry/Abort buttons.
    # Those bubble up the DOM to this screen; Textual dispatches them by
    # snake_case method name (``on_sub_agent_retry_clicked`` matches
    # ``SubAgentRetryClicked``). The screen then translates them into
    # bus events so the engine can route by ``invocation_id``.

    def _approval_pending_changed(self) -> None:
        self.post_message(DelegationsChanged())

    def _apply_delegation(self, event: InvocationEvent) -> bool:
        """Join exact child identities to their tool calls, even during parent teardown."""
        origin = event.origin
        if origin.session_id != self.chat_session_id:
            return False
        panel = self.query_one(ChatPanel)
        if isinstance(event, InvocationStarted):
            panel.start_delegation(event)
        elif isinstance(event, InvocationSettled):
            panel.settle_delegation(event)
        elif isinstance(event, InvocationDelegationsDrained):
            panel.drain_delegations(event)
        else:
            run = panel.delegations.get(origin.invocation_id)
            if run is None and isinstance(event, (InvocationPaused, InvocationProgress)) and event.parent_call_id:
                panel.start_delegation(
                    InvocationStarted(
                        origin=origin,
                        parent_call_id=event.parent_call_id,
                        agent_name=event.agent_name,
                        tool_name=event.tool_name if isinstance(event, InvocationPaused) else event.agent_name,
                        asynchronous=True,
                    )
                )
                run = panel.delegations.get(origin.invocation_id)
            if not run or run.parent != origin.parent:
                return False
            if not run.active or run.status == "stopping":
                return True
            if isinstance(event, InvocationPaused):
                run.status, run.pause_event_id = "paused", event.event_id
                run.pause_display = event.last_error_display or sub_agent_pause_reason(event.reason)
                run.pause_hint = event.last_error_hint
            elif isinstance(event, InvocationResumed):
                run.status, run.pause_event_id = "running", ""
            elif isinstance(event, InvocationProgress) and event.stopping:
                run.status, run.pause_event_id = "stopping", ""
            else:
                return False
            panel.update_delegation(run)
        return True

    def on_delegations_changed(self, event: DelegationsChanged) -> None:
        from chrys.app.tui.screens.dialogs import SubAgentDetail

        event.stop()
        panel = self.query_one(ChatPanel)
        runs = panel.delegations
        pending = self._events.pending_origins()
        waiting = {(origin.session_id, origin.invocation_id) for origin in pending if origin.kind == "sub_agent"}
        for run in runs.values():
            awaiting = run.active and (run.session_id, run.run_id) in waiting
            if run.awaiting_approval != awaiting:
                run.awaiting_approval = awaiting
                panel.update_delegation(run)
        self.query_one(SidebarPanel).set_sub_agents(tuple(runs.values()))
        for overlay in self.app.screen_stack:
            if isinstance(overlay, SubAgentDetail) and overlay.is_mounted and (run := runs.get(overlay.run_id)):
                overlay.update_run(run)

    def on_sub_agent_opened(self, event: SubAgentOpened) -> None:
        event.stop()
        self.open_delegation(event.run_id, from_sidebar=event.from_sidebar)

    def open_delegation(self, run_id: str, *, from_approval: bool = False, from_sidebar: bool = False) -> None:
        from chrys.app.tui.screens.dialogs import SubAgentDetail

        run = self.query_one(ChatPanel).delegations.get(run_id)
        if run is None or run.session_id != self.chat_session_id:
            return

        async def act(run_id: str, action: str, target_id: str) -> None:
            if (
                self.query_one(ChatPanel).delegations.get(run_id) is not run
                or not run.active
                or run.status == "stopping"
                or run.session_id != self.chat_session_id
            ):
                return
            if action == "skip_sleep":
                await self._tool_actions.skip_sleep(target_id)
                return
            if target_id and target_id != run.pause_event_id:
                return
            send = (
                self._tool_actions.request_sub_agent_retry
                if action == "retry"
                else self._tool_actions.request_sub_agent_abort
            )
            await send(run_id, session_id=run.session_id, pause_event_id=target_id)

        detail = SubAgentDetail.from_run(
            run, loader=self._load_sub_agent_transcript, from_approval=from_approval, on_action=act
        )

        def restore(_result: object) -> None:
            if from_sidebar and self.chat_session_id == run.session_id:
                self.query_one(SidebarPanel).reveal_sub_agent(run_id)

        self.app.push_screen(detail, restore)

    async def on_sub_agent_retry_clicked(self, event: SubAgentRetryClicked) -> None:
        """Bubbled from :class:`SubAgentToolCall` Retry button."""
        event.stop()
        self._events.sub_agent_decided(event.invocation_id)
        await self._tool_actions.request_sub_agent_retry(event.invocation_id)

    async def on_sub_agent_abort_clicked(self, event: SubAgentAbortClicked) -> None:
        """Bubbled from :class:`SubAgentToolCall` Abort button."""
        event.stop()
        self._events.sub_agent_decided(event.invocation_id)
        await self._tool_actions.request_sub_agent_abort(event.invocation_id)

    async def on_sleep_skip_clicked(self, event: SleepSkipClicked) -> None:
        """Bubbled from :class:`SleepToolCall` Skip button."""
        event.stop()
        await self._tool_actions.skip_sleep(event.call_id)

    async def on_retry_now_clicked(self, event: RetryNowClicked) -> None:
        """Bubbled from the Retry Now button of the main chat's retry notice."""
        event.stop()
        await self._tool_actions.skip_retry_wait(event.wait_id)

    async def on_ask_user_inline_submitted(self, event: AskUserInlineSubmitted) -> None:
        """Bubbled from :class:`AskUserToolCall` inline response controls."""
        event.stop()
        self._events.inline_question_answered(event.request_id)
        await self._tool_actions.publish_ask_user_response(event.request_id, event.answers)

    def action_quit(self) -> None:
        self._navigation.quit()

    def action_sessions(self) -> None:
        """Open the sessions modal (F1)."""
        self._navigation.sessions()

    async def _restore_session_or_flash(self, selection: SessionPick) -> None:
        from chrys.app.tui.screens.sessions import ChatSessionPick

        if isinstance(selection, ChatSessionPick):
            request = await self._sessions.do_session_restore(
                selection.session_id, workspace_snapshot=selection.workspace_snapshot
            )
        else:
            request = await self._sessions.do_session_restore(selection)
        if request is RestoreRequest.SKIPPED and self._state.submit.active and composed_live(self):
            self._view_adapter.flash_submit_still_sending()

    def _clear_current_session(self) -> None:
        """/clear — confirm, then delete the current session and start fresh."""
        self._navigation.clear_session()

    async def _delete_session_and_new(self, session_id: str) -> None:
        if not self._workflow.workflow_mode:
            await self._sessions.delete_current_and_new(session_id)
            return
        await self._workflow.session_view.delete_current_session(session_id)

    def action_toggle_sidebar(self) -> None:
        self._navigation.toggle_sidebar()

    def _update_toc(self) -> None:
        self._navigation.update_toc()

    def action_pick_theme(self) -> None:
        """Open the theme picker modal."""
        if self.theme_editor is not None:
            from chrys.app.tui.screens.settings.dialog import THEME_PREVIEW_HINT

            self.notify(
                render_str(self._language_localizer(), THEME_PREVIEW_HINT.bind()), severity="warning", markup=False
            )
            self.theme_editor.editor.focus_first_swatch()
            return
        if self._manual_reloads_running:
            # Its preview would own the theme just when the reload puts the file's on screen.
            return
        self._navigation.pick_theme()

    async def open_theme_editor(
        self,
        theme: Theme,
        store: UserThemeStore,
        revision: ThemeFileRevision | None = None,
    ) -> None:
        """Reserve a left dock before the header, transcript and input bar."""
        from chrys.app.tui.screens.themes import ThemeEditorPanel

        if self.theme_editor is not None:
            self.theme_editor.editor.focus_first_swatch()
            return

        def closed() -> None:
            self.theme_editor = None
            self._set_theme_editor_compact(False)

        panel = ThemeEditorPanel(theme, store, revision, on_close=closed)
        self.theme_editor = panel
        self._set_theme_editor_compact(self.size.width < 128)
        await self.mount(panel, before=0)

    async def manage_themes(self, *, picker: ThemesScreen | None = None) -> None:
        """Open theme management directly in the editor's document selector."""
        from chrys.app.tui.theme_loader import theme_is_read_only
        from chrys.app.tui.themes.store import ThemeStoreError, UserThemeStore

        if self.theme_editor is not None:
            self.theme_editor.editor.focus_first_swatch()
            return
        app = cast("ChrysApp", self.app)
        store = UserThemeStore()
        theme = app.get_theme(picker.original_theme if picker is not None else app.theme)
        if theme is None:
            raise RuntimeError("The selected theme is not registered.")
        revision = None
        if not theme_is_read_only(theme.name):
            try:
                theme, revision = await asyncio.to_thread(store.load, theme.name)
            except ThemeStoreError as error:
                self.notify(render_str(app.locale_controller.localizer, error.display), severity="error", markup=False)
                return
        # Keep file reads outside the render batch. The picker may have been
        # cancelled or covered while awaiting them; do not mount behind a modal.
        if picker is None:
            if app.screen is self:
                await self.open_theme_editor(theme, store, revision)
            return
        with app.batch_update():
            self._theme_editor_opening = True
            try:
                restoring_theme = app.theme != picker.original_theme
                if not picker.dismiss_for_editor():
                    return
                if restoring_theme:
                    # Finish the queued CSS/signal work before constructing
                    # the dock, so its children receive the final styles once.
                    restored = asyncio.Event()
                    app.call_next(restored.set)
                    await restored.wait()
                if app.screen is not self:
                    return
                await self.open_theme_editor(theme, store, revision)
                # Drain pending mount/layout messages on MainScreen before the
                # batch's first paint, rather than reflowing again for late ones.
                mounted = asyncio.Event()
                if self.call_later(mounted.set):
                    await mounted.wait()
            finally:
                self._theme_editor_opening = False

    def action_pick_language(self) -> None:
        """Open the no-preview language picker modal."""
        self._navigation.pick_language()

    def action_set_language(self, requested_locale: str) -> None:
        """Confirm a requested locale from a slash-command argument."""
        self._navigation.set_language(requested_locale)

    def action_toggle_trajectory_dashboard(self) -> None:
        """Toggle the in-place trajectory dashboard (F12)."""
        self._navigation.toggle_trajectory_dashboard()

    def action_go_back(self) -> None:
        """Esc Back from a surface that replaces the chat; the same path as the hidden Esc."""
        self.action_escape()

    def _escape_after_command_keys(self) -> None:
        if self._suggestions.suggestion_mode == "commands":
            self._suggestions.dismiss_suggestions()
        elif not self._input_flow.withdraw_submit():
            # The preceding Enter consumed the list and queued a message.
            self._input_flow.cancel_pending_injection()

    def action_escape(self) -> None:
        """Unified Esc handler — dismiss overlays, confirm interrupt, or confirm exit."""
        if self.theme_editor is not None:
            if self.theme_editor.editor.dismiss_dropdown():
                return
            self._navigation.escape(on_idle=self.theme_editor.action_close)
            return
        if self._suggestions_active_for_bindings():
            bar = self.query_one(InputBar)
            if self._suggestions.suggestion_mode == "commands" and bar.draft_has_focus:
                # The app handles priority Esc ahead of the editor. Preserve Enter → Esc
                # and Esc → Enter order, including a selection still queued in the editor.
                bar.after_draft_keys(self._escape_after_command_keys)
            else:
                self._suggestions.dismiss_suggestions()
            return
        if self._chat_foreground() and self._btw.handle_escape(
            composer_focused=isinstance(self.focused, BtwFollowUpInput)
        ):
            return
        # A prompt shortcut's message on its way (its commands running), once the overlays above are closed.
        if self._input_flow.withdraw_submit():
            return
        if not self._dashboard_visible() and self._workflow.back():
            return
        self._navigation.escape()

    # ------------------------------------------------------------------ #
    # Approval response
    # ------------------------------------------------------------------ #

    @work(thread=False)
    async def _handle_approval_response(self, response: ApprovalResponse) -> None:
        await self._tool_actions.publish_approval_response(response)

    @work(thread=False)
    async def _publish_hook_confirmation_answer(
        self, session_id: str | None, request_id: str, answer: HookConfirmationAnswer
    ) -> None:
        await self._tool_actions.publish_hook_confirmation_answer(session_id, request_id, answer)

    @work(thread=False)
    async def _handle_ask_user_response(self, request_id: str, answers: tuple[AskUserAnswer, ...]) -> None:
        await self._tool_actions.publish_ask_user_response(request_id, answers)

    def _question_inline_preferred(self) -> bool:
        """``tools.ask_user.inline`` as the Settings panel shows it right now.

        A panel write lands in the store at once but reaches the in-force
        settings only after the pending reload (turn end + panel close); a
        question arriving in between honours what the user just ticked.
        """
        coordinator = self._existing_settings_coordinator()
        if coordinator is not None:
            return bool(coordinator.projected_value("tools.ask_user.inline"))
        return cast("ChrysApp", self.app).settings_handle.settings.ask_user_inline

    # ------------------------------------------------------------------ #
    # Debug logging helper
    # ------------------------------------------------------------------ #

    def _debug(self, event_type: str, detail: str = "") -> None:
        """Log an event to the debug panel (if mounted)."""
        try:
            sp = self.query_one(SidebarPanel)
            sp.debug_panel.log_event(event_type, detail)
        except Exception:
            pass

    @on(ConversationToc.TurnSelected)
    def _on_toc_turn_selected(self, event: ConversationToc.TurnSelected) -> None:
        self._navigation.scroll_to_turn(event.turn_id)

    @on(TrajectoryDashboard.StateChanged)
    def _on_trajectory_dashboard_state_changed(self, event: TrajectoryDashboard.StateChanged) -> None:
        event.stop()
        self._view_adapter.sync_main_surface()

    @on(AppHeader.ModeClicked)
    def _on_mode_clicked(self) -> None:
        from chrys.app.tui.screens.dialogs.app_mode import AppModeDialog

        if not self._can_switch_app_mode():
            # Shell mode is the one block with no run to name; it stays silent.
            if (notice := self._app_mode_busy_notice()) is not None:
                self._view_adapter.notify(notice, title=workflow_text.MODE_BUSY_TITLE.bind(), severity="warning")
            return

        def selected(workflow: bool | None) -> None:
            if workflow is not None:
                self._set_workflow_mode(workflow)

        self.app.push_screen(
            AppModeDialog(self._workflow.workflow_mode, locale_controller=self._locale_controller), selected
        )

    def action_workflow(self) -> None:
        if not self._workflow.workflow_mode and not self._can_switch_app_mode():
            return
        self._set_workflow_mode(True)
        self._workflow.browser.enter_selection()

    def idle_for_takeover(self) -> bool:
        shell = self.query_one_optional(ShellPanel)
        # run_worker registers synchronously, before the worker claims a submit or restore.
        return (
            shell is not None
            and not shell.has_live_shell
            and self._can_switch_app_mode()
            and not self._workflow.workflow_mode
            and not self._btw.busy
            and not self._suggestions.buddy_command.busy
            and not any(
                not worker.is_finished and (worker.node is self or isinstance(worker.node, BuddyPanel))
                for worker in self.workers
            )
        )

    def _can_switch_app_mode(self) -> bool:
        """Keep one presentation mode from submission through execution cleanup."""
        return not self._state.shell.active and self._app_mode_busy_notice() is None

    def _app_mode_busy_notice(self) -> MessageRef | None:
        """Name the run that pins the app mode, or None while nothing runs."""
        if self._workflow.awaiting_engine or self._services.execution().kind == "workflow":
            return workflow_text.MODE_WORKFLOW_BUSY.bind()
        if (
            self._state.transition_busy
            or self._state.run.agent_running
            or self._state.submit.active
            or self._services.execution_busy()
        ):
            return workflow_text.MODE_AGENT_BUSY.bind()
        return None

    def _set_workflow_mode(self, workflow: bool) -> None:
        if workflow == self._workflow.workflow_mode or not self._can_switch_app_mode():
            return
        self._reset_program_status()
        input_bar = self.query_one(InputBar)
        if self._dashboard_visible():
            self._view_adapter.hide_trajectory_dashboard()
        if workflow:
            # Switching away acknowledges the chat's last result mark.
            self._session_title.clear_terminal_title_result()
        else:
            self._workflow.leave()
            self._session_title.set_workflow_tab(None)
        self._workflow.workflow_mode = workflow
        self.query_one(SidebarPanel).set_workflow_mode(workflow)
        self._sync_sidebar_tab_strip_focus()
        self._view_adapter.sync_main_surface()
        self._suggestions.dismiss_suggestions()
        self._sync_workflow_chrome()
        self._sync_execution_chrome()
        if workflow:
            self._workflow.enter()
        else:
            input_bar.focus_input()

    async def _apply_workflow_cwd(self, cwd: str) -> bool:
        if not self._workflow.workflow_mode:
            return False
        try:
            await self._workflow.browser.change_draft_workspace(cwd)
        except (OSError, ValueError) as exc:
            self._workflow.show_error(str(exc))
        return True

    def _current_chat_session_id(self) -> str | None:
        # SessionReady has not populated the chat ID after a failed first build.
        engine = self._services.engine_provider
        return self.chat_session_id or (engine().session_id if engine is not None else None)

    def _accept_approval_update(self, event: ApprovalModeUpdated) -> bool:
        """The engine's launch policy is authoritative in both app modes."""
        return event.session_id is None or event.session_id == self._current_chat_session_id()

    def _route_session_error(self, event: Error) -> bool:
        if not event.session_id or event.session_id != self._workflow.session_id:
            return False
        self._workflow.feedback.notify(event.display_message or event.message)
        self._workflow.request_refresh()
        return True

    def _sync_workflow_chrome(self) -> None:
        # The approval badge is the same in both app modes: one mode is chosen per launch.
        self.query_one(AppHeader).set_workflow_mode(self._workflow.workflow_mode)
        self._sync_main_bindings()
        self._sync_btw_composer()

    def _on_foreground_transition_changed(self) -> None:
        if MainScreen._reactive_state_ready(self):
            self.transition_busy_state = self._state.transition_busy
        if composed_live(self):
            self._sync_main_bindings()
            self._sync_btw_composer()
            self._sync_trailing_status_action()
            self._suggestions.refresh_command_availability()

    def _sync_trailing_status_action(self) -> None:
        try:
            input_bar = self.query_one(InputBar)
            if not input_bar.retry_mode:
                return
            self.query_one(ChatPanel).set_trailing_status_action_disabled(
                input_bar.retry_pending or self._state.transition_busy
            )
        except NoMatches:
            return
        except Exception:
            logger.exception("Failed to sync trailing status action")

    def _sync_btw_composer(self) -> None:
        """The card's composer follows the chat's usability: no follow-ups in workflow mode
        or while the agent is rebuilding (their submits are refused; this says so visually)."""
        self._btw.panel.set_composer_enabled(not self._workflow.workflow_mode and not self._state.transition_busy)

    async def _on_execution_changed(self, _event: ExecutionChanged) -> None:
        if not composed_live(self):
            # Removal and shutdown prune the widgets before the screen unsubscribes.
            return
        self._sync_execution_chrome()
        self._workflow.request_refresh()

    def _sync_execution_chrome(self) -> None:
        self.query_one(StatusBar).set_execution_busy(self._services.execution_busy())
        self._sync_main_bindings()

    def _sync_main_bindings(self) -> None:
        execution_busy = self._services.execution_busy()
        trajectory_available = self._navigation.can_toggle_trajectory_dashboard()
        if trajectory_available != self._trajectory_binding_available or execution_busy != self._execution_binding_busy:
            self._trajectory_binding_available = trajectory_available
            self._execution_binding_busy = execution_busy
            self.refresh_bindings()

    def _sync_workflow_timer(self) -> None:
        visible = self._workflow.workflow_mode and self._workflow_panel.display and self.app.screen is self
        if visible and self._workflow_timer is None:
            self._workflow_timer = self.set_interval(0.1, self._workflow.tick)
        elif not visible and self._workflow_timer is not None:
            self._workflow_timer.stop()
            self._workflow_timer = None

    @on(WorkflowPanel.RunSelected)
    async def _on_workflow_run_selected(self, event: WorkflowPanel.RunSelected) -> None:
        event.stop()
        await self._workflow.session_view.select_run(event.run_id)

    @on(WorkflowPanel.StartRequested)
    def _on_workflow_start(self) -> None:
        self._workflow.run_control.collect_input()

    @on(WorkflowPanel.NewSessionRequested)
    def _on_workflow_new(self) -> None:
        self._workflow.browser.enter_selection(new_session=True)

    @on(WorkflowPanel.StopRequested)
    def _on_workflow_stop(self) -> None:
        self._workflow.run_control.stop()

    @on(WorkflowPanel.ResultRequested)
    def _on_workflow_result(self, event: WorkflowPanel.ResultRequested) -> None:
        event.stop()
        self._workflow.session_view.open_result()

    @on(WorkflowGraph.NodeSelected)
    def _on_workflow_node(self, event: WorkflowGraph.NodeSelected) -> None:
        event.stop()
        self._workflow.session_view.open_node(event.node_id)

    @on(WorkflowGraph.RetryRequested)
    def _on_workflow_retry(self, event: WorkflowGraph.RetryRequested) -> None:
        event.stop()
        run = self._workflow.session_view.projector.run(event.target.run_id)
        attempt = run.nodes.get(event.node_id) if run is not None else None
        if attempt is not None and (attempt.activation_id, attempt.attempt) == (
            event.target.activation_id,
            event.target.attempt,
        ):
            self._workflow.run_control.retry_node(attempt)

    @on(WorkflowPanel.ViewChanged)
    def _on_workflow_view_changed(self) -> None:
        self._workflow.view_changed()
