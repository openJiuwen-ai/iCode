# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shared helpers for TUI tests."""

from __future__ import annotations

import asyncio
import contextlib
import inspect
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass
from io import BytesIO
from types import SimpleNamespace
from typing import TYPE_CHECKING

from PIL import Image
from rich.console import Console
from rich.style import Style
from rich.text import Text
from textual import on
from textual.app import App, ComposeResult
from textual.errors import NoWidget
from textual.events import Click, MouseEvent, MouseScrollDown, MouseScrollUp
from textual.message import Message
from textual.messages import Prune, UpdateScroll
from textual.widget import Widget
from textual.widgets import Button, Static, Tab, TabbedContent, Tabs, Tree

from chrys.app.tui.i18n import LocaleController
from chrys.app.tui.screens.main.commands import SlashCommandActions
from chrys.app.tui.screens.main.diff_controller import LiveDiffTracker
from chrys.app.tui.screens.main.event_handlers import BackendEventCallbacks, BackendEventHandler
from chrys.app.tui.screens.main.live_diff import LiveFileMutation
from chrys.app.tui.screens.main.session_handlers import SessionCallbacks, SessionHandler
from chrys.app.tui.screens.main.state import MainScreenServices, MainScreenState
from chrys.app.tui.screens.main.suggestions import SuggestionCallbacks, SuggestionHandler
from chrys.app.tui.screens.main.view_adapter import MainScreenViewAdapter
from chrys.app.tui.support.gc_freeze import GcAbsorbRequested, GcReclaimRequested
from chrys.app.tui.util.visibility import is_widget_shown_on_active_screen
from chrys.app.tui.widgets.chat.agent_transcript_surface import AgentTranscriptSurface
from chrys.app.tui.widgets.chat.live_process_row import LiveProcessRow
from chrys.app.tui.widgets.chat.panel import ChatPanel
from chrys.app.tui.widgets.chat.ports import TranscriptLocalizationPort
from chrys.app.tui.widgets.chat.process_block import ProcessBlock
from chrys.app.tui.widgets.chat.process_visibility import ProcessMember
from chrys.app.tui.widgets.chat.renderers.sub_agent import SubAgentToolCall
from chrys.app.tui.widgets.chat.tool_call import BaseToolCard, ToolCardHeader, ToolGroup
from chrys.app.tui.widgets.chrome import input_bar as input_bar_module
from chrys.app.tui.widgets.chrome.file_scanner import WorkdirPathScanResult, WorkdirPathSuggestion
from chrys.app.tui.widgets.chrome.status_bar import StatusTrail, TrailCount
from chrys.app.tui.widgets.chrome.suggestion_list import SuggestionItem
from chrys.app.tui.widgets.loading import RunningTitle
from chrys.app.tui.widgets.sidebar.panel import SidebarPanel
from chrys.app.tui.widgets.tab_overflow import TabOverflowMark
from chrys.app.tui.widgets.welcome import WelcomeWidget
from chrys.foundation.config.settings import Settings
from chrys.foundation.events.bus import EventBus
from chrys.foundation.i18n import MessageRef
from chrys.foundation.i18n.formatting import format_message
from chrys.foundation.models.approval_reuse import ReuseChoice
from chrys.service.approval.policy import ApprovalMode
from tests.support.pilot_barrier import screen_is_settled
from tests.support.waiting import wait_for

if TYPE_CHECKING:
    import pytest
    from rich.console import RenderableType
    from rich.segment import Segment
    from textual.pilot import Pilot
    from textual.screen import Screen
    from textual.strip import Strip
    from textual.widgets.tree import TreeNode

    from chrys.app.tui.widgets.sidebar.workspaces import SavedWorkspaceSession, WorkspacePanel
    from chrys.foundation.models.workspace import Workspace


def visible_widget_rows(widget: Widget) -> list[Strip]:
    """Screen cells in the visible portion of a widget, in reading order."""
    try:
        geometry = widget.screen._compositor.find_widget(widget)
    except NoWidget:
        return []
    region = geometry.region.intersection(geometry.clip)
    return [
        row.crop(region.x, region.right) for row in widget.screen._compositor.render_strips()[region.y : region.bottom]
    ]


def cache_workspace_page(
    panel: WorkspacePanel,
    workspaces: tuple[Workspace, ...],
    saved: dict[str, list[SavedWorkspaceSession]],
    *,
    render: bool = False,
) -> None:
    """Install one completed sidebar read; optionally paint it immediately."""
    from chrys.service.workspaces.registry import RegistrySnapshot

    panel._queued = None
    panel._loaded_snapshot = RegistrySnapshot(workspaces=workspaces)
    panel._workspaces = workspaces
    panel._saved = {key: list(rows) for key, rows in saved.items()}
    if render:
        panel._render_rows()


def current_row_label(panel: WorkspacePanel) -> str:
    """The current session's own row as it reads: its title one cell in, then its time."""
    for node in panel.query_one(Tree).root.children:
        if node.data == panel._current_id:
            return str(node.label)
    raise AssertionError("the current session is not listed")


def workspace_tree_line(tree: Tree[str], row: str | TreeNode[str]) -> int:
    """Find a drawn node by identity, or the first row with the given data."""
    for line in range(tree.last_line + 1):
        node = tree.get_node_at_line(line)
        if node is not None and (node is row or (isinstance(row, str) and str(node.data) == row)):
            return line
    raise AssertionError(f"{row!r} is not drawn")


def workspace_tree_cell(tree: Tree[str], column: int, line: int) -> tuple[int, int]:
    """A pilot offset for a content cell, accounting for the tree's padding and scroll."""
    region, content = tree.region, tree.content_region
    return content.x - region.x + column, content.y - region.y + line - tree.scroll_offset.y


async def wait_for_workspace_tree(pilot: Pilot, tree: Tree[str]) -> None:
    """Wait until the workspace tree has rows and a width to paint them."""
    await wait_for(
        lambda: tree.display and tree.size.width > 0 and bool(tree.root.children) and tree.last_line >= 0,
        pilot=pilot,
    )


def workspace_session_rows(panel: WorkspacePanel) -> list[tuple[str, str, bool]]:
    """Read session ids, visible titles and current-row emphasis from the real tree."""
    return [
        (str(node.data), node.label.plain.strip().split("  ", 1)[0].rstrip(), bool(node.label.style.bold))
        for node in panel.query_one(Tree).root.children
        if node.data and not str(node.data).startswith("__")
    ]


def workspace_session_titles(panel: WorkspacePanel) -> dict[str, str]:
    """Read the displayed sessions without their style information."""
    return {session_id: title for session_id, title, _bold in workspace_session_rows(panel)}


def workspace_row_style(tree: Tree[str], data: str) -> Style:
    """Resolve the style at the first non-blank character of a workspace row."""
    label = next(node.label for node in tree.root.children if node.data == data)
    start = len(label.plain) - len(label.plain.lstrip())
    styles = [label.style, *(span.style for span in label.spans if span.start <= start < span.end)]
    return Style.combine(style if isinstance(style, Style) else Style.parse(style) for style in styles)


def install_trajectory_dashboard_query(screen: object) -> None:
    """Add the dashboard surface expected by the real main-screen view adapter."""
    original_query_one = getattr(screen, "query_one", None)
    if original_query_one is None:
        return
    dashboard = type("_TrajectoryDashboardFake", (), {"foreground": False})()

    def query_one(cls: type):
        if cls.__name__ == "TrajectoryDashboard":
            return dashboard
        return original_query_one(cls)

    screen.query_one = query_one


def discard_worker(_work: Callable[[], Awaitable[object]]) -> None:
    """A worker hook whose worker never starts, so its work is never called."""


def start_fake_worker(screen: object, work: Callable[[], Awaitable[object]]) -> object | None:
    """Start *work* the way a screen-fake's worker hook would.

    A fake with ``run_worker`` runs its coroutine there; one with a
    ``_started_workers`` list collects the coroutine for the test to drive;
    otherwise the work is dropped uncalled, as a worker the test does not
    care about.
    """
    run_worker = getattr(screen, "run_worker", None)
    if callable(run_worker):
        return run_worker(work(), thread=False)
    started = getattr(screen, "_started_workers", None)
    if isinstance(started, list):
        started.append(work())
        return None
    return None


def fake_session_title(**overrides: object) -> SimpleNamespace:
    """A ``SessionTitleController`` stand-in for screen fakes.

    Every title update the view adapter forwards is a no-op unless the test
    overrides it by name (``set_terminal_title_for_cwd=recorder.append``).
    """

    def set_session_title_state(
        *, custom: str | None = None, generated: str | None = None, fallback: str | None = None
    ) -> None:
        return None

    def set_terminal_title_for_cwd(cwd: str | None = None) -> None:
        return None

    def set_terminal_title_for_user_message(text: str) -> None:
        return None

    title = SimpleNamespace(
        custom_title="",
        set_session_title_state=set_session_title_state,
        reset_session_title_state=lambda: None,
        set_terminal_title_for_cwd=set_terminal_title_for_cwd,
        set_terminal_title_for_user_message=set_terminal_title_for_user_message,
        clear_terminal_title_result=lambda: None,
        mark_terminal_title_completed=lambda: None,
        mark_terminal_title_failed=lambda: None,
    )
    for name, value in overrides.items():
        if not hasattr(title, name):
            raise AttributeError(f"SessionTitleController has no {name!r}")
        setattr(title, name, value)
    return title


# MainScreen keeps its run, runtime, session, usage, workspace, shell, overlay
# and submit state only in ``_state`` (``MainScreenState``), its service handles
# only in ``_services`` (``MainScreenServices``), live-diff tracking only in
# ``_live_diff`` (``LiveDiffTracker``), and git-branch and session-title
# bookkeeping only in their controllers. These are the screen fields and
# properties that replaced, plus the seed names the old fakes used for them: a
# fake carrying one would pre-set nothing, so the fakes refuse them.
_REMOVED_MAIN_SCREEN_FIELDS = frozenset(
    {
        # Former MainScreen fields.
        "_active_model_profile_id",
        "_agent_loading",
        "_agent_registry",
        "_agent_running",
        "_approval_mode",
        "_bus",
        "_chdir_current_cwd",
        "_chdir_original_cwd",
        "_creating_new_session",
        "_fullscreen_terminal",
        "_git_branch_closed",
        "_git_branch_monitor",
        "_git_branch_pending_operation",
        "_git_branch_poll_timer",
        "_git_branch_refresh_timer",
        "_git_branch_retry_cwd_on_display_sync",
        "_git_branch_task",
        "_has_messages",
        "_interrupt_confirm_active",
        "_last_total_session_tokens",
        "_last_usage_tokens",
        "_live_call_paths",
        "_live_file_mutations",
        "_main_usage_source_id",
        "_model_registry",
        "_pending_active_switch",
        "_pending_user_submit_blocked",
        "_profile",
        "_profile_switch_from",
        "_profile_switch_seq",
        "_profile_switch_to",
        "_quit_after_flush_task",
        "_restoring_session",
        "_runtime_details",
        "_sb_saved",
        "_session_custom_title",
        "_session_fallback_title",
        "_session_generated_title",
        "_shell_mode",
        "_state_store",
        "_submit_state",
        "_terminal_title_activity_frame",
        "_terminal_title_activity_timer",
        "_terminal_title_content",
        "_terminal_title_result",
        "_terminal_title_source",
        "_workspace_git_branch",
        # Former MainScreen properties.
        "_deferred_agent_messages",
        "_engine",
        "_pending_user_message_render_active",
        "_pending_user_submit_active",
        "_pending_user_submit_text",
        # Seeds only the old fakes read.
        "_apply_saved_model_on_restore",
    }
)


def _removed_main_screen_field_error(names: Iterable[str]) -> TypeError:
    return TypeError(
        f"main-screen fake sets {', '.join(sorted(names))}, which MainScreen no longer has; "
        "pre-set _state (MainScreenState), _services (MainScreenServices) or _live_diff (LiveDiffTracker), "
        "or fake the controller that now owns it"
    )


def _main_screen_part[T](screen: object, name: str, kind: type[T], make: Callable[[], T]) -> T:
    """The fake's *name* part, made and attached as MainScreen makes it when the fake has none."""
    part = getattr(screen, name, None)
    if part is None:
        part = make()
        setattr(screen, name, part)
    elif not isinstance(part, kind):
        raise TypeError(f"main-screen fake's {name} is {type(part).__name__}, not {kind.__name__}")
    return part


def main_screen_parts(screen: object) -> tuple[MainScreenState, MainScreenServices, LiveDiffTracker]:
    """The ``_state``, ``_services`` and ``_live_diff`` a main-screen fake's handlers share.

    A fake that lacks one gets a fresh one attached, as a real MainScreen has
    all three, so a test reads what a handler wrote from the same place. A fake
    carrying a field these replaced fails instead of silently pre-setting
    nothing. Each call also routes the fake's ``query_one`` through
    :func:`install_trajectory_dashboard_query` and gives a fake without
    ``context_usage_state`` a None one, as the view adapter reads both.
    """
    removed = {
        name
        for name in _REMOVED_MAIN_SCREEN_FIELDS
        if name in getattr(screen, "__dict__", {}) or any(name in vars(cls) for cls in type(screen).__mro__)
    }
    if removed:
        raise _removed_main_screen_field_error(removed)
    install_trajectory_dashboard_query(screen)
    for name, default in (("is_attached", True), ("_pruning", False), ("_closing", False)):
        if not hasattr(screen, name):
            setattr(screen, name, default)
    if not hasattr(screen, "app"):
        screen.app = SimpleNamespace(is_running=True)
    elif not hasattr(screen.app, "is_running"):
        screen.app.is_running = True
    if not hasattr(screen, "_session_title"):
        screen._session_title = fake_session_title()
    if not hasattr(screen, "context_usage_state"):
        screen.context_usage_state = None
    return (
        _main_screen_part(screen, "_state", MainScreenState, MainScreenState),
        _main_screen_part(screen, "_services", MainScreenServices, lambda: MainScreenServices(bus=EventBus())),
        _main_screen_part(screen, "_live_diff", LiveDiffTracker, LiveDiffTracker),
    )


def main_screen_state_at(cwd: str) -> MainScreenState:
    """A fresh main-screen state in workspace *cwd*, as ``MainScreen._set_workspace_cwd`` leaves it."""
    state = MainScreenState()
    state.workspace.current_cwd = cwd
    state.workspace_marker.current_cwd = cwd
    return state


async def show_sidebar_tab(pilot: Pilot, main: Widget, tab_id: str) -> None:
    """Select *tab_id* in the main screen's sidebar and wait until its pane is shown.

    The sidebar opens on the Workspace page, so a test that watches another panel
    (Chat's preview, for one) must say so; a hidden panel deliberately defers
    its work until it is shown.
    """
    sidebar = main.query_one(SidebarPanel)
    sidebar.focus_tab(tab_id)
    tabs = sidebar.query_one(TabbedContent)
    await wait_for(
        lambda: is_widget_shown_on_active_screen(tabs.get_pane(tab_id)),
        pilot=pilot,
        description=f"sidebar {tab_id} shown",
    )


async def hide_sidebar_tab_before_layout(pilot: Pilot, sidebar: SidebarPanel, away_tab: str) -> None:
    """Switch to *away_tab* and run a pending scroll frame before hide layout commits.

    Delivers Textual's ``UpdateScroll`` handler synchronously with no intervening
    yield before hiding and flushing the scroll frame, leaving the previously active
    tab absent from the compositor's visible/full map while still present in the
    last full reflowed map so switching straight back omits both ``Show`` and ``Resize``.
    """
    screen = pilot.app.screen
    await screen._on_update_scroll(UpdateScroll())
    sidebar.focus_tab(away_tab)
    screen._on_timer_update()


def _call_screen_hook(screen: object, name: str, *args: object) -> object | None:
    """Call the fake's *name* method when it has one; the result, else None."""
    hook = getattr(screen, name, None)
    return hook(*args) if callable(hook) else None


class ScreenSetters:
    """The setter callbacks MainScreen hands its controllers, over a fake's parts.

    Each writes the field MainScreen's own setter writes, then calls the fake's
    same-name method (``_set_restoring_session``, …) when it has one, so a test
    can record the call. Anything else a MainScreen setter does (the run
    generation bump, controller calls, widget updates) is left to that method.
    """

    def __init__(self, screen: object, state: MainScreenState, services: MainScreenServices) -> None:
        self._screen = screen
        self._state = state
        self._services = services

    def set_agent_running(self, value: bool) -> None:
        self._state.run.agent_running = value
        _call_screen_hook(self._screen, "_set_agent_running", value)

    def set_agent_loading(self, value: bool) -> None:
        self._state.run.agent_loading = value
        _call_screen_hook(self._screen, "_set_agent_loading", value)

    def set_has_messages(self, value: bool) -> None:
        self._state.run.has_messages = value
        _call_screen_hook(self._screen, "_set_has_messages", value)

    def set_profile_display(self, value: str) -> None:
        self._state.runtime.profile = value
        _call_screen_hook(self._screen, "_set_profile_display", value)

    def set_active_model_profile_id(self, value: str) -> None:
        self._services.active_model_profile_id = value
        _call_screen_hook(self._screen, "_set_active_model_profile_id", value)

    def set_creating_new_session(self, value: bool) -> None:
        self._state.session.creating_new_session = value
        _call_screen_hook(self._screen, "_set_creating_new_session", value)

    def set_restoring_session(self, value: bool) -> None:
        self._state.session.restoring_session = value
        _call_screen_hook(self._screen, "_set_restoring_session", value)

    def set_workspace_cwd(self, value: str) -> None:
        self._state.workspace.current_cwd = value
        self._state.workspace_marker.current_cwd = value
        _call_screen_hook(self._screen, "_set_workspace_cwd", value)


def make_backend_handler(
    screen: object,
    *,
    locale_controller: LocaleController | None = None,
    approval_defer_while_judging: Callable[[], bool] = lambda: False,
) -> BackendEventHandler:
    """Construct a backend event handler around a lightweight screen fake.

    The handler shares the fake's ``_state``, ``_services`` and ``_live_diff``
    (see :func:`main_screen_parts`). A setter method the fake also defines
    (``_set_agent_running``, ``_set_restoring_session``, …) runs after the
    state is updated, as MainScreen's own setter would. Approval requests the
    judge reviews show at once unless *approval_defer_while_judging* says
    otherwise.
    """
    state, services, live_diff = main_screen_parts(screen)
    setters = ScreenSetters(screen, state, services)

    def on_session_fork_error(event: object, message: str, severity: str) -> None:
        sessions = getattr(screen, "_sessions", None)
        if sessions is not None:
            sessions.on_session_fork_error(event, message=message, severity=severity)

    def on_session_clear_error(event: object, message: str) -> None:
        sessions = getattr(screen, "_sessions", None)
        if sessions is not None:
            sessions.on_session_clear_error(event, message=message)

    def handle_approval_response(
        request_id: str,
        approved: bool,
        reason: str,
        modified_args: dict[str, object] | None,
        remember_choice: ReuseChoice,
    ) -> object | None:
        return _call_screen_hook(
            screen, "_handle_approval_response", request_id, approved, reason, modified_args, remember_choice
        )

    async def save_approval_default(_mode: str) -> None:
        pass

    def post_gc_message(message: object) -> None:
        messages = getattr(screen, "_gc_messages", None)
        if isinstance(messages, list):
            messages.append(message)

    return BackendEventHandler(
        state=state,
        services=services,
        locale_controller=locale_controller,
        view=MainScreenViewAdapter(
            screen,  # type: ignore[arg-type]
            state=state,
            state_store=services.state_store,
            locale_controller=locale_controller,
        ),
        callbacks=BackendEventCallbacks(
            set_agent_running=setters.set_agent_running,
            set_agent_loading=setters.set_agent_loading,
            set_has_messages=setters.set_has_messages,
            set_profile_display=setters.set_profile_display,
            set_active_model_profile_id=setters.set_active_model_profile_id,
            set_creating_new_session=setters.set_creating_new_session,
            set_restoring_session=setters.set_restoring_session,
            set_workspace_cwd=setters.set_workspace_cwd,
            refresh_git_branch=lambda: None,
            update_subtitle=lambda: _call_screen_hook(screen, "_update_subtitle"),
            update_toc=lambda: _call_screen_hook(screen, "_update_toc"),
            on_session_fork_error=on_session_fork_error,
            on_session_clear_error=on_session_clear_error,
            handle_approval_response=handle_approval_response,
            handle_ask_user_response=lambda request_id, answers: _call_screen_hook(
                screen, "_handle_ask_user_response", request_id, answers
            ),
            publish_hook_confirmation_answer=lambda session_id, request_id, answer: _call_screen_hook(
                screen, "_publish_hook_confirmation_answer", session_id, request_id, answer
            ),
            question_inline_preferred=lambda: False,
            approval_defer_while_judging=approval_defer_while_judging,
            approval_timeout_seconds=lambda: 0,
            post_gc_message=post_gc_message,
            debug=lambda key, message="": _call_screen_hook(screen, "_debug", key, message),
            refresh_model_indicator=lambda: None,
            refresh_notification_settings=lambda: _call_screen_hook(screen, "_refresh_notification_settings"),
            refresh_trajectory_verify_commands=lambda: _call_screen_hook(screen, "_refresh_trajectory_verify_commands"),
            settings_reloaded=lambda: None,
            approval_default_saved=lambda _mode: None,
            save_approval_default=save_approval_default,
        ),
        live_diff=live_diff,
    )


def make_session_handler(
    screen: object,
    *,
    locale_controller: LocaleController | None = None,
) -> SessionHandler:
    """Construct a session handler around a lightweight screen fake.

    As with :func:`make_backend_handler`, the handler shares the fake's
    ``_state`` and ``_services`` and calls the fake's setter methods.
    """
    state, services, _live_diff = main_screen_parts(screen)
    setters = ScreenSetters(screen, state, services)

    def discard_suggestion_file_index() -> None:
        suggestions = getattr(screen, "_suggestions", None)
        discard = getattr(suggestions, "discard_file_index", None)
        if callable(discard):
            discard()

    def post_gc_message(message: object) -> None:
        messages = getattr(screen, "_gc_messages", None)
        if isinstance(messages, list):
            messages.append(message)

    class _AgentLoadPort:
        async def begin_session_restore_load(self, session_id: str) -> None:
            events = getattr(screen, "_events", None)
            handler = getattr(events, "begin_session_restore_load", None)
            if callable(handler):
                result = handler(session_id)
                if inspect.isawaitable(result):
                    await result

        def cancel_agent_load(self) -> None:
            events = getattr(screen, "_events", None)
            handler = getattr(events, "cancel_agent_load", None)
            if callable(handler):
                handler()

        def finish_agent_load(self, message: str = "") -> None:
            events = getattr(screen, "_events", None)
            handler = getattr(events, "finish_agent_load", None)
            if callable(handler):
                handler(message)

    return SessionHandler(
        state=state,
        services=services,
        view=MainScreenViewAdapter(screen, state=state, state_store=services.state_store),  # type: ignore[arg-type]
        callbacks=SessionCallbacks(
            set_agent_loading=setters.set_agent_loading,
            set_has_messages=setters.set_has_messages,
            set_creating_new_session=setters.set_creating_new_session,
            set_restoring_session=setters.set_restoring_session,
            set_profile_display=setters.set_profile_display,
            set_active_model_profile_id=setters.set_active_model_profile_id,
            set_workspace_cwd=setters.set_workspace_cwd,
            update_subtitle=lambda: _call_screen_hook(screen, "_update_subtitle"),
            update_toc=lambda: _call_screen_hook(screen, "_update_toc"),
            discard_suggestion_file_index=discard_suggestion_file_index,
            start_worker=lambda work: start_fake_worker(screen, work),
            post_gc_message=post_gc_message,
            debug=lambda key, message="": _call_screen_hook(screen, "_debug", key, message),
            refresh_model_indicator=lambda: None,
        ),
        agent_load=_AgentLoadPort(),
        locale_controller=locale_controller,
    )


def status_text(value: MessageRef | str) -> str:
    """Render a status ``MessageRef`` (or plain string) the way the UI would."""
    return value if isinstance(value, str) else format_message(value)


def status_trail(value: StatusTrail) -> str:
    """Render a status trail — a ``MessageRef``/string or a tuple of them and counts — in full."""
    if isinstance(value, tuple):
        return " · ".join(status_text(part.message if isinstance(part, TrailCount) else part) for part in value)
    return status_text(value)


def make_live_mutation(
    before_text: str,
    after_text: str,
    operation: str,
    *,
    bytes_changed: bool = True,
    before_hash: str | None = None,
    after_hash: str | None = None,
    source: str = "",
) -> LiveFileMutation:
    return LiveFileMutation(
        before_text=before_text,
        after_text=after_text,
        operation=operation,
        bytes_changed=bytes_changed,
        before_hash=before_hash,
        after_hash=after_hash,
        source=source,
    )


class BusyWidget(Static):
    """A widget that stays inside a message handler from ``hold()`` until ``release`` is set.

    Mounted inside a widget that a rebuild removes, it keeps that removal waiting: a removed widget
    waits for its children to exit before it detaches. Waits while it holds must not go through
    Pilot, which waits for every message loop to go idle.
    """

    class Hold(Message):
        pass

    def __init__(self) -> None:
        super().__init__("busy")
        self.holding = False
        self.exit_requested = False
        """Set once a removed parent asks this widget to exit; that parent then waits for it."""
        self.release = asyncio.Event()

    def hold(self) -> None:
        self.post_message(self.Hold())

    def post_message(self, message: Message) -> bool:
        if isinstance(message, Prune):
            self.exit_requested = True
        return super().post_message(message)

    @on(Hold)
    async def _hold(self, _: Hold) -> None:
        self.holding = True
        await self.release.wait()


async def interrupt_removal(busy: BusyWidget, begin: Callable[[], object], interrupt: Callable[[], object]) -> None:
    """Hold *busy*, let *begin* start a removal that waits for it, and call *interrupt* while it waits."""
    busy.hold()
    try:
        await wait_for(lambda: busy.holding, description="the busy widget holds its message loop")
        begin()
        await wait_for(lambda: busy.exit_requested, description="a removal waits for the busy widget")
        interrupt()
    finally:
        busy.release.set()


async def settle_workspace_page_reads(panel: WorkspacePanel) -> None:
    """Wait only for this page; hidden requests are deferred until it becomes readable."""
    await wait_for(
        lambda: (
            panel._refresh_running is None
            and not panel._refresh_pending
            and (panel._queued is None or not panel._page_readable())
        ),
        description="the workspace page settles its executable requests",
    )


async def assert_app_handles_messages(app: App) -> None:
    """Fail unless the App's message loop still runs."""
    handled = asyncio.Event()
    assert app.call_later(handled.set)
    await wait_for(handled.is_set, description="the App's message loop handles a new message")


class FakeNotificationService:
    """Mock ``App.notification_service`` that records delivered events."""

    def __init__(self) -> None:
        self.events: list[object] = []

    def notify(self, event: object) -> bool:
        self.events.append(event)
        return True


def rich_segment_lines(renderable: RenderableType, *, width: int = 200) -> list[list[Segment]]:
    """Render a Rich renderable (for example a ``Static.content``) at *width*.

    Layout independent: the widget need not be mounted or sized, so live and
    replayed cards can be compared on identical footing.
    """
    console = Console(width=width, force_terminal=False, legacy_windows=False)
    return console.render_lines(renderable, console.options.update_width(width), pad=False)


def rich_plain(renderable: RenderableType, *, width: int = 200) -> str:
    """Plain text of :func:`rich_segment_lines`, each line right-trimmed."""
    return "\n".join(
        "".join(segment.text for segment in line).rstrip() for line in rich_segment_lines(renderable, width=width)
    )


_RUNNING_DOTS = ("• ", "◦ ")
"""The dot before a running title's text: a lit ``•`` and a dim ``◦`` take turns."""


def title_text(title: Widget) -> str:
    """The plain text *title* shows, without the running dot that blinks before it while its work runs."""
    plain = title.render().plain  # type: ignore[union-attr]
    return plain[2:] if plain[:2] in _RUNNING_DOTS else plain


def title_runs(title: RunningTitle) -> bool:
    """Whether *title* shows its work running: the dot before its text."""
    shown = title.render().plain[:2] in _RUNNING_DOTS  # type: ignore[attr-defined]
    assert shown is title._work_running
    return shown


# ---------------------------------------------------------------------------
# Widget harnesses — minimal apps that mount one widget under test
# ---------------------------------------------------------------------------


class LocalizedApp(App):
    """Bare app carrying an English locale controller for widget tests."""

    locale_controller = LocaleController(Settings(locale="en"))


class WidgetApp(App):
    """Mount whatever *factory* returns as the whole app.

    Replaces the one-off ``class _App(App): def compose(self): yield X(...)``
    harness that every widget test used to declare inline; the factory runs at
    compose time, so it may close over widgets built earlier in the test.
    """

    def __init__(self, factory: Callable[[], Widget | Iterable[Widget]]) -> None:
        self._factory = factory
        super().__init__()

    def compose(self) -> ComposeResult:
        produced = self._factory()
        if isinstance(produced, Widget):
            yield produced
        else:
            yield from produced


class LocalizedWidgetApp(WidgetApp):
    """:class:`WidgetApp` with the English locale controller of :class:`LocalizedApp`."""

    locale_controller = LocaleController(Settings(locale="en"))


class PlaceholderHostApp(App):
    """A bare English-locale host app for a screen or dialog pushed onto it.

    Its own composed widget is an inert placeholder: the subject under test is
    whatever the caller pushes afterwards. Unlike :class:`LocalizedWidgetApp`,
    each instance builds its own :class:`LocaleController` rather than sharing
    one at class level, so a test that leaves a locale-aware surface registered
    cannot reach into the next test's app through a shared controller.
    """

    def __init__(self) -> None:
        self.locale_controller = LocaleController(Settings(locale="en"))
        super().__init__()

    def compose(self) -> ComposeResult:
        yield Static("placeholder")


class ChatPanelApp(LocalizedApp):
    """App whose only widget is a :class:`ChatPanel` (optionally with a localization port and thinking shown)."""

    def __init__(
        self,
        localization: TranscriptLocalizationPort | None = None,
        *,
        thinking_expanded: Callable[[], bool] | None = None,
    ) -> None:
        self._localization = localization
        self._thinking_expanded = thinking_expanded
        super().__init__()

    def compose(self) -> ComposeResult:
        yield ChatPanel(
            localization=self._localization,
            thinking_expanded=self._thinking_expanded,
        )


class GcMessageChatPanelApp(ChatPanelApp):
    """:class:`ChatPanelApp` that records the GC absorb/reclaim requests it receives."""

    def __init__(self, *, thinking_expanded: Callable[[], bool] | None = None) -> None:
        self.gc_messages: list[GcAbsorbRequested | GcReclaimRequested] = []
        super().__init__(thinking_expanded=thinking_expanded)

    def on_gc_absorb_requested(self, message: GcAbsorbRequested) -> None:
        self.gc_messages.append(message)

    def on_gc_reclaim_requested(self, message: GcReclaimRequested) -> None:
        self.gc_messages.append(message)


def open_process_for(member: ProcessMember) -> None:
    """Open a main-chat member's process through its production toggle, leaving its own fold state alone."""
    panel = member.parent
    if not isinstance(panel, ChatPanel):
        return
    process = panel._process_controller.owner_of(member)
    if process is None or not process.collapsed:
        return
    if isinstance(process, LiveProcessRow):
        panel._toggle_live_process_row(process)
    elif isinstance(process, ProcessBlock):
        panel._toggle_process_block(process)


def chat_content_children(panel: ChatPanel) -> list[object]:
    """Return transcript children and the welcome panel, excluding other chrome."""
    return [child for child in panel.children if isinstance(child, WelcomeWidget) or not panel.is_infrastructure(child)]


def inline_diff_mount_state(card: Widget) -> str:
    """Describe a file tool card's deferred-diff machinery for wait diagnostics."""
    timer = getattr(card, "_diff_timer", None)
    task = getattr(timer, "_task", None)
    if timer is None:
        timer_state = "none"
    elif task is None:
        timer_state = "stopped"
    elif not task.done():
        timer_state = "pending"
    elif task.cancelled():
        timer_state = "cancelled"
    else:
        timer_state = f"done exc={task.exception()!r}"
    try:
        content = card.query_one("#ft-content")
    except Exception:
        children: list[str] | str = "no-content"
    else:
        children = [
            f"{type(child).__name__}(pruning={getattr(child, '_pruning', False)})" for child in content.children
        ]
    return (
        f"status={getattr(card, 'status', None)!r} pending={getattr(card, '_diff_pending', None)} "
        f"mounting={getattr(card, '_diff_mounting', None)} timer={timer_state} "
        f"done_class={card.has_class('-done')} attached={card.is_attached} content={children}"
    )


def exec_panel_text(tool: Widget) -> str:
    """Plain text currently shown in a shell tool card's ``#exec-panel``."""
    content = tool.query_one("#exec-panel", Static).content
    return content.plain if isinstance(content, Text) else str(content)


def png_bytes(color: tuple[int, int, int], *, size: tuple[int, int] = (32, 20)) -> bytes:
    """Encode a solid-*color* PNG of *size* for image-preview tests."""
    image = Image.new("RGB", size, color)
    out = BytesIO()
    image.save(out, format="PNG")
    return out.getvalue()


def make_click(
    widget: Widget, *, x: int = 0, y: int = 0, screen_x: int | None = None, screen_y: int | None = None
) -> Click:
    """Build a plain left-button :class:`Click` at (*x*, *y*) inside *widget*.

    Screen coordinates default to the widget's region offset by (*x*, *y*);
    pass them explicitly to aim at a child widget's region instead.
    """
    return Click(
        widget,
        x=x,
        y=y,
        delta_x=0,
        delta_y=0,
        button=1,
        shift=False,
        meta=False,
        ctrl=False,
        screen_x=widget.region.x + x if screen_x is None else screen_x,
        screen_y=widget.region.y + y if screen_y is None else screen_y,
    )


def make_wheel(widget: Widget, *, up: bool) -> MouseScrollUp | MouseScrollDown:
    """Build one mouse-wheel notch over *widget*, scrolling it up or down."""
    return (MouseScrollUp if up else MouseScrollDown)(
        widget, x=1, y=1, delta_x=0, delta_y=-1 if up else 1, button=0, shift=False, meta=False, ctrl=False
    )


def click_widget(widget: Widget) -> Click:
    """Deliver a click at the widget's origin straight to its ``on_click`` and return the event."""
    event = make_click(widget)
    widget.on_click(event)
    return event


def header_zone_click(header: ToolCardHeader, zone: str) -> Click:
    """Synthesize a click on a revealed ToolCardHeader action zone."""
    actions_width = header._actions_width()
    if not header.copy_action_visible and zone == "view":
        start, end = 1, actions_width - 1
    else:
        zones = {name: (start, end) for name, start, end in ToolCardHeader._ACTION_ZONES}
        start, end = zones[zone]
    x = header.content_size.width - actions_width + (start + end) // 2
    event = make_click(header, x=x, screen_x=header.region.x + x, screen_y=header.region.y)
    header.on_click(event)
    return event


def click_copy_button(header: ToolCardHeader) -> None:
    """Click the copy zone of a tool card header."""
    header_zone_click(header, "copy")


def hold_prompt_fields_confirm_window(monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep open the window in which a second submit sends a draft whose prompt fields are unfilled.

    The input bar sends such a draft on a second submit only within
    ``_PROMPT_FIELDS_CONFIRM_SECONDS`` of its warning, by the wall clock. What a
    test does between its two submits (a wait for the warning, a press effect,
    a full collection on a loaded runner) can take longer, and the second
    submit then only warns again. The input bar reads this clock for that
    window alone.
    """
    monkeypatch.setattr(input_bar_module, "monotonic", lambda: 0.0)


def wheel_step(event_type: type[MouseEvent], widget: Widget) -> MouseEvent:
    """A wheel step over *widget* as the terminal sends it: screen coordinates, no widget named."""
    visible = widget.screen.find_widget(widget).visible_region
    if not visible:
        raise AssertionError(f"{widget!r} is out of sight, so the pointer cannot be over it")
    x, y = visible.x + min(1, visible.width - 1), visible.y
    return event_type(
        None, x=x, y=y, delta_x=0, delta_y=1, button=0, shift=False, meta=False, ctrl=False, screen_x=x, screen_y=y
    )


async def click_when_settled(
    pilot: Pilot, target: Widget | str, *, offset: tuple[int, int] = (0, 0), **modifiers: bool
) -> None:
    """Click *target* where the current layout puts it, and require the click to land on it.

    Pilot reads the target's region before it pumps a single message. A reflow that is still
    pending then moves the widget out from under the click: a row that has just appeared above
    it, or a modal that has not been laid out yet, and the click lands on a neighbour or is
    reported out of bounds. So the geometry is only trusted straight after a refresh of the
    screen that owns it, requested once every widget has handed its layout request to that
    screen, and it is looked at again after another refresh while the target cannot be hit.

    A Button still showing its last press ignores clicks until that effect ends, so it cannot
    take one before then either.

    What the click sets off (a ``Pressed`` message, a dismissal) is only drained when the Pilot
    wait is the settled one from ``tests/support/pilot_barrier.py``; wait for the state it produces.
    """
    app = pilot.app
    refresh: tuple[Screen, asyncio.Event] | None = None
    found: list[Widget] = []

    def takes_the_click() -> bool:
        nonlocal refresh
        screen = app.screen
        if refresh is not None and refresh[0] is screen:
            if not refresh[1].is_set():
                return False
            widget = target if isinstance(target, Widget) else next(iter(screen.query(target)), None)
            pressed = isinstance(widget, Button) and widget.has_class("-active")
            if widget is not None and widget.region.area and not pressed:
                x, y = widget.region.offset + offset
                with contextlib.suppress(NoWidget):
                    if screen.region.contains(x, y) and app.get_widget_at(x, y)[0] is widget:
                        found[:] = [widget]
                        return True
        refreshed = asyncio.Event()
        refresh = (screen, refreshed)
        screen.call_after_refresh(refreshed.set)
        return False

    # A widget passes its layout request on when it goes idle, which this waits for; the refresh
    # requested next is queued behind those requests.
    await pilot.pause()
    await wait_for(takes_the_click, pilot=pilot, description=f"{target!r} can take a click")
    assert await pilot.click(found[0], offset=offset, **modifiers)


async def click_sidebar_tab(pilot: Pilot, sidebar: Widget, tab: Tab) -> None:
    """Click *tab*'s label, first bringing it into view through the overflow mark on its side.

    Show the whole label when it fits, or click the visible part when the label fills
    the strip. Activating a tab scrolls with an animation, so wait until it stops.
    """
    tabs = sidebar.query_one(TabbedContent).query_one(Tabs)
    strip = tabs.query_one("#tabs-scroll")
    animator = pilot.app.animator

    def at_rest() -> bool:
        return not animator.is_being_animated(strip, "scroll_x") and screen_is_settled(pilot.app, pilot.app.screen)

    await wait_for(at_rest, pilot=pilot, description="tab strip at rest")
    while True:
        view, label = strip.content_region, tab.content_region
        visible = view.intersection(label)
        if visible.width and visible.width == min(view.width, label.width):
            await click_when_settled(pilot, tab, offset=(visible.x - tab.region.x, 0))
            return
        side = "left" if label.x < view.x else "right"
        mark = sidebar.query_one(f".-{side}", TabOverflowMark)
        assert mark.shown, f"{tab.label_text} is cut on the {side} but that mark is not lit"
        before = strip.scroll_x
        await click_when_settled(pilot, mark)
        await wait_for(
            lambda before=before: strip.scroll_x != before and at_rest(),
            pilot=pilot,
            description=f"the {side} mark slides the strip",
        )


def delay_resize_dispatch(app: App[None], monkeypatch: pytest.MonkeyPatch, delay: float) -> None:
    """Hold back the App's debounced resize dispatch, as a loaded runner does."""
    dispatch = app._check_resize

    def late_dispatch() -> None:
        app._resize_timer = app.set_timer(delay, dispatch)

    monkeypatch.setattr(app, "_check_resize", late_dispatch)


async def resize_when_settled(pilot: Pilot, width: int, height: int) -> None:
    """Resize the terminal and return once the screen is laid out at the new size.

    The App hands a resize on to its screen from a debounce timer, which the Pilot wait does not
    cover, so ``pilot.resize_terminal`` can return with the screen still laid out at the old size.
    ``Screen.size`` reads the App's size, which changes at once; ``outer_size`` changes with layout.
    """
    await pilot.resize_terminal(width, height)
    await wait_for(
        lambda: pilot.app.screen.outer_size == (width, height),
        pilot=pilot,
        description=f"the screen to be laid out at {width}x{height}",
    )
    # Drain the Resize events that layout posted to the widgets.
    await pilot.pause()


def _simulate_chat_panel_user_scroll_y(panel: ChatPanel, y: float) -> None:
    """Move ChatPanel scroll position through the same watcher path as a user scroll."""
    old_y = panel.scroll_y
    panel._anchor_released = True
    panel.set_reactive(Widget.scroll_y, float(y))
    panel.set_reactive(Widget.scroll_target_y, float(y))
    panel.watch_scroll_y(old_y, float(y))


async def mount_sub_agent_detail(card: SubAgentToolCall, pilot: object) -> AgentTranscriptSurface:
    """Mount and return the same full transcript projection used by the modal."""
    surface = card._tool_view_output_widgets()[0]
    assert isinstance(surface, AgentTranscriptSurface)
    await card.app.mount(surface)
    await wait_for(
        lambda: surface.is_mounted,
        pilot=pilot,
        description="sub-agent detail transcript mounted",
    )
    return surface


async def wait_for_sub_agent_inner_tool(
    card: SubAgentToolCall,
    call_id: str,
    pilot: object,
) -> BaseToolCard:
    """Wait for and return a nested tool from a full detail projection."""
    surface = await mount_sub_agent_detail(card, pilot)
    matched: list[BaseToolCard] = []

    def find_tool() -> bool:
        for group in surface.query(ToolGroup):
            group.collapsed = False
            tool = group.get_tool(call_id)
            if isinstance(tool, BaseToolCard):
                matched[:] = [tool]
                return True
        return False

    await wait_for(find_tool, pilot=pilot, description=f"nested tool {call_id}")
    tool = matched[0]
    assert isinstance(tool, BaseToolCard)
    return tool


# --- Suggestion handler doubles -------------------------------------------------
#
# `SuggestionScreen` mirrors the private `MainScreen` attributes the suggestion
# handler reads through `MainScreenViewAdapter`; every new field the handler
# starts reading has to be added here once. `TaskWorker` needs a running event
# loop, so sync tests that use it drive the handler through `asyncio.run(...)`.


class TaskWorker:
    """A Textual worker double that runs its coroutine on the current event loop."""

    def __init__(self, work) -> None:
        self._task = asyncio.create_task(work)

    @property
    def is_finished(self) -> bool:
        return self._task.done()

    async def wait(self):
        return await self._task


class DeferredWorker:
    """A worker double that starts its coroutine only when it is awaited."""

    def __init__(self, work) -> None:
        self._work = work
        self._task: asyncio.Task | None = None

    @property
    def is_finished(self) -> bool:
        return self._task is not None and self._task.done()

    async def wait(self):
        if self._task is None:
            self._task = asyncio.create_task(self._work)
        return await self._task


class SuggestionListStub:
    """Records what the suggestion handler shows without mounting a widget."""

    def __init__(self) -> None:
        self.last_mode: str | None = None
        self.last_items: list[object] = []
        self.last_title: str | None = None
        self.last_empty_text: str | None = None
        self.last_keep_selection = False
        self.chosen_value: str | None = None
        self.is_visible = False
        self.is_loading = False
        self.select_result = False
        self.selections: list[bool] = []
        self.row_width = 80

    def show(self, mode: str, items=None, *_args, **_kwargs) -> None:
        self.last_mode = mode
        self.last_items = list(items or [])
        self.last_title = _kwargs.get("title")
        self.is_visible = True
        self.is_loading = False

    def show_loading(self, mode: str, *, title: str = "") -> None:
        self.last_mode = mode
        self.last_items = []
        self.last_title = title
        self.is_visible = True
        self.is_loading = True

    def update(self, items=None, *_args, **_kwargs) -> None:
        self.last_items = list(items or [])
        self.last_empty_text = _kwargs.get("empty_text")
        self.last_keep_selection = _kwargs.get("keep_selection", False)
        self.is_loading = False
        title = _kwargs.get("title")
        if title is not None:
            self.last_title = title

    def hide(self) -> None:
        self.last_mode = ""
        self.is_visible = False
        self.is_loading = False
        return

    def select_highlighted(self, *, execute: bool = False) -> bool:
        self.selections.append(execute)
        return self.select_result

    @property
    def mode(self) -> str:
        return self.last_mode or ""


@dataclass(frozen=True, slots=True)
class AgentProfileStub:
    name: str
    display_name: str = ""
    description: str = ""


class AgentRegistryStub:
    """Serves a fixed set of agent profiles to the `#` trigger."""

    def __init__(self, profiles: list[AgentProfileStub]) -> None:
        self._profiles = profiles

    def list_profiles(self) -> list[AgentProfileStub]:
        return list(self._profiles)


class DismissInputBarStub:
    """Input-bar double that records trigger replacements and prompt-history loads."""

    def __init__(self) -> None:
        self.value = ""
        self.replacements: list[tuple[str, str]] = []
        self.prompt_history: list[str] = []
        self.prompt_history_limits: list[int] = []
        self.prompt_history_on = True
        self.suggestions_active = False
        self.suggestion_mode: str | None = None
        self.submitted_drafts: list[str] = []
        """The drafts handed to the input bar's own submit path (``InputBar.submit_from_input``)."""

    def submit_from_input(self) -> None:
        self.submitted_drafts.append(self.value)

    def set_suggestions_active(self, active: bool, *, mode: str | None = None) -> None:
        self.suggestions_active = active
        self.suggestion_mode = mode if active else None

    def focus_input(self) -> None:
        return

    def replace_trigger_text(self, trigger: str, replacement: str) -> None:
        self.replacements.append((trigger, replacement))

    def prompt_history_enabled(self) -> bool:
        return self.prompt_history_on

    async def load_prompt_history(self, *, max_entries: int) -> list[str]:
        self.prompt_history_limits.append(max_entries)
        return list(self.prompt_history)


class SuggestionScreen:
    """The main-screen surface the suggestion handler reads through its view adapter.

    Its state and services are ``state`` and ``services``, which the handler
    shares; writing a field they replaced (see ``main_screen_parts``) fails.
    """

    def __setattr__(self, name: str, value: object) -> None:
        if name in _REMOVED_MAIN_SCREEN_FIELDS:
            raise _removed_main_screen_field_error((name,))
        super().__setattr__(name, value)

    def __init__(self) -> None:
        self.app = type(
            "_App", (), {"available_themes": ["textual-dark"], "theme": "textual-dark", "is_running": True}
        )()
        self.state = MainScreenState()
        self.state.runtime.profile = "Code"
        self.state.runtime.profile_name = "Code"
        self._set_workspace_cwd("")
        self.services = MainScreenServices(bus=EventBus(), state_store=object())
        self.is_attached = True
        # What the adapter reads, with is_attached, to tell a live screen from one being torn down.
        self._pruning = False
        self._closing = False
        self.opened: list[str] = []
        self.notifications: list[str] = []
        self.submitted: list[str] = []
        self.picked_models: list[str] = []
        self.fork_requests = 0
        self.clear_requests = 0
        self.title_editor_requests = 0
        self.applied_titles: list[str] = []
        self.suggestion_list = SuggestionListStub()
        self.input_bar = DismissInputBarStub()
        # Every worker started, for the test to await: a started worker is the test's to finish.
        self.workers: list[TaskWorker] = []

    def _set_workspace_cwd(self, cwd: str) -> None:
        """Move the workspace as ``MainScreen._set_workspace_cwd`` does."""
        self.state.workspace.current_cwd = cwd
        self.state.workspace_marker.current_cwd = cwd

    def _debug(self, *_args, **_kwargs) -> None:
        return

    def action_pick_theme(self) -> None:
        return

    def _resume_session(self, selector: str) -> None:
        return

    def _fork_current_session(self) -> None:
        self.fork_requests += 1

    def open_title_editor(self) -> None:
        self.title_editor_requests += 1

    def apply_custom_title(self, custom_title: str) -> None:
        self.applied_titles.append(custom_title)

    def _create_new_session(self) -> None:
        return

    def _clear_current_session(self) -> None:
        self.clear_requests += 1

    def action_quit(self) -> None:
        return

    def action_sessions(self) -> None:
        return

    def start_chdir(self, _arg: str) -> None:
        return

    def _copy_agent_responses(self, _arg: str) -> None:
        return

    def _toggle_fold(self) -> None:
        return

    def action_show_diff(self) -> None:
        return

    def action_show_rollback(self, _arg: str = "") -> None:
        return

    def start_approval_mode_change(self, _arg: str) -> None:
        return

    def _open_model_config(self) -> None:
        return

    def _open_agent_config(self) -> None:
        self.opened.append("agent")

    def _open_agent_config_tab(self, tab: str) -> None:
        self.opened.append(tab)

    def action_runtime_details(self) -> None:
        self.opened.append("runtime")

    def action_usage(self) -> None:
        self.opened.append("usage")

    def _open_settings(self, tab: str) -> None:
        self.opened.append(f"settings:{tab}")

    def _submit_user_text(self, text: str) -> None:
        self.submitted.append(text)

    def notify(self, message: MessageRef | str, **_kwargs) -> None:
        self.notifications.append(format_message(message) if isinstance(message, MessageRef) else message)

    def run_worker(self, work, **_kwargs) -> TaskWorker:
        worker = TaskWorker(work)
        self.workers.append(worker)
        return worker

    def query_one(self, cls):
        name = cls.__name__
        if name == "InputBar":
            return self.input_bar
        return self.suggestion_list


def make_suggestion_screen() -> SuggestionScreen:
    """Build the lightweight main-screen double the suggestion handler drives."""
    return SuggestionScreen()


def make_slash_actions(screen: SuggestionScreen) -> SlashCommandActions:
    """Wire every slash-command action to the recording screen double."""
    return SlashCommandActions(
        list_themes=lambda: sorted(screen.app.available_themes),
        get_theme=lambda: screen.app.theme,
        apply_theme=lambda name: setattr(screen.app, "theme", name),
        pick_theme=screen.action_pick_theme,
        list_languages=list,
        get_language=lambda: "system",
        apply_language=lambda _requested_locale: None,
        pick_language=lambda: None,
        render_unknown_language_warning=lambda requested_locale: f"Unknown /language locale: {requested_locale}",
        debug_event=screen._debug,
        new_session=screen._create_new_session,
        clear_session=screen._clear_current_session,
        quit_app=screen.action_quit,
        resume_session=screen._resume_session,
        fork_session=screen._fork_current_session,
        ask_side_question=lambda _question: None,
        workflow_selection=lambda: None,
        open_guide=lambda: None,
        browse_session_list=screen.action_sessions,
        edit_session_title=screen.open_title_editor,
        apply_session_title=screen.apply_custom_title,
        change_directory=screen.start_chdir,
        is_workspace_assigned=lambda: screen.state.workspace.membership is not None,
        copy_conversation=screen._copy_agent_responses,
        fold_tools=screen._toggle_fold,
        open_diff=screen.action_show_diff,
        open_rollback=screen.action_show_rollback,
        get_approval_mode=lambda: ApprovalMode.MANUAL.value,
        change_approval_mode=screen.start_approval_mode_change,
        configure_model=screen._open_model_config,
        configure_agent=screen._open_agent_config,
        configure_agent_tab=screen._open_agent_config_tab,
        reload_settings=lambda: None,
        show_runtime_details=screen.action_runtime_details,
        show_usage=screen.action_usage,
        configure_settings=screen._open_settings,
        show_manual_pages=lambda _pages, _start_index: None,
        warn=lambda message, title, timeout: screen.notify(message, title=title, timeout=timeout),
    )


def make_suggestion_handler(
    screen: SuggestionScreen,
    *,
    locale_controller: LocaleController | None = None,
) -> SuggestionHandler:
    """Build a suggestion handler around the screen double."""
    view = MainScreenViewAdapter(screen, state=screen.state)  # type: ignore[arg-type]
    return SuggestionHandler(
        state=screen.state,
        services=screen.services,
        view=view,
        command_actions=make_slash_actions(screen),
        callbacks=SuggestionCallbacks(
            notify_warning=lambda message, title, timeout: screen.notify(message, title=title, timeout=timeout),
            start_worker=discard_worker,
            submit_user_text=screen._submit_user_text,
            start_agent_profile_switch=lambda _profile: None,
            start_model_profile_switch=screen.picked_models.append,
        ),
        buddy_view=view,
        locale_controller=locale_controller,
    )


def suggestion_values(items: list[object]) -> list[str]:
    """Read the values out of suggestion items or plain (value, label) pairs."""
    values: list[str] = []
    for item in items:
        if isinstance(item, SuggestionItem):
            values.append(item.value)
        else:
            value, _label = item  # type: ignore[misc]
            values.append(value)
    return values


def scan_result(root: str, paths: list[WorkdirPathSuggestion], **kwargs: object) -> WorkdirPathScanResult:
    """Build a workdir-path scan result for a fake scanner."""
    return WorkdirPathScanResult.from_suggestions(root=root, paths=paths, **kwargs)


async def wait_for_file_query(handler: SuggestionHandler) -> None:
    """Await the handler's in-flight `@` file query, if there is one."""
    worker = handler._file_query_worker
    if worker is not None:
        await worker.wait()


async def wait_for_prompt_history_query(handler: SuggestionHandler) -> None:
    """Await the handler's in-flight prompt-history search, if there is one."""
    worker = handler._prompt_history_query_worker
    if worker is not None:
        await worker.wait()
