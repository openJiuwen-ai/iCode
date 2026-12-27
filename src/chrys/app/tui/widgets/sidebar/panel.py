# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""SidebarPanel — toggleable tabbed sidebar."""

from __future__ import annotations

from typing import TYPE_CHECKING, Literal

from textual import on
from textual.content import Content
from textual.css.scalar import Scalar
from textual.reactive import reactive
from textual.widget import Widget
from textual.widgets import Tab, TabbedContent, TabPane, Tabs

from chrys.app.tui import workspace_text as workspace_labels
from chrys.app.tui.i18n import render_content
from chrys.app.tui.widgets.sidebar.buddy import BuddyPanel
from chrys.app.tui.widgets.sidebar.context import ContextPanel, ContextUsageState
from chrys.app.tui.widgets.sidebar.debug import DebugPanel
from chrys.app.tui.widgets.sidebar.diff_preview import DiffPreview, SidebarChatPanel
from chrys.app.tui.widgets.sidebar.hooks import HookRunList
from chrys.app.tui.widgets.sidebar.sub_agents import SubAgentList
from chrys.app.tui.widgets.sidebar.tasks import TasksPanel, TodoListState
from chrys.app.tui.widgets.sidebar.toc import ConversationToc
from chrys.app.tui.widgets.sidebar.workspaces import WorkspacePanel
from chrys.app.tui.widgets.tab_overflow import OverflowTabbedContent, narrowest_strip_width
from chrys.foundation.i18n import MessageDef, MessageRef, msg
from chrys.foundation.i18n.formatting import format_message

_SIDEBAR_CHAT = msg("tui.sidebar.tab.chat", fallback="Chat")
_SIDEBAR_SUB_AGENTS = msg("tui.sidebar.tab.sub_agents", fallback="Subagents")
_SIDEBAR_TASKS = msg("tui.sidebar.tab.tasks", fallback="Tasks")
_SIDEBAR_HOOKS = msg("tui.sidebar.tab.hooks", fallback="Hooks")
_SIDEBAR_CONTEXT = msg("tui.sidebar.tab.context", fallback="Context")
_SIDEBAR_DEBUG = msg("tui.sidebar.tab.debug", fallback="Debug")
_SIDEBAR_BUDDY = msg("tui.sidebar.tab.buddy", fallback="Buddy")
_SIDEBAR_TAB_LABELS: tuple[MessageDef, ...] = (
    workspace_labels.WORKSPACE,
    _SIDEBAR_CHAT,
    _SIDEBAR_SUB_AGENTS,
    _SIDEBAR_TASKS,
    _SIDEBAR_CONTEXT,
    _SIDEBAR_HOOKS,
    _SIDEBAR_DEBUG,
    _SIDEBAR_BUDDY,
)
SIDEBAR_HOOKS_TAB = "tab-hooks"
# Workflow runs build their own hook managers, which the run log does not record.
_WORKFLOW_HIDDEN_TABS = ("tab-workspace", "tab-toc", "tab-sub-agents", "tab-tasks", SIDEBAR_HOOKS_TAB, "tab-context")

if TYPE_CHECKING:
    from collections.abc import Callable

    from textual.app import ComposeResult
    from textual.geometry import Size

    from chrys.app.tui.i18n import LocaleController
    from chrys.app.tui.widgets.chat.delegations import Delegation
    from chrys.foundation.models.background_tasks import BackgroundTaskView


class SidebarPanel(Widget, can_focus=False):
    """Toggleable sidebar with tabbed panels."""

    context_usage_state: reactive[ContextUsageState | None] = reactive(None, always_update=True)
    todo_state: reactive[TodoListState | None] = reactive(None, always_update=True)
    background_tasks: reactive[tuple[BackgroundTaskView, ...]] = reactive(())

    DEFAULT_CSS = """
    SidebarPanel {
        width: 30%;
        min-width: 42;
        min-height: 3;
        max-width: 60;
        border: round $tui-border-primary $border-opacity;
    }
    SidebarPanel.-shell-active {
        border: round $tui-border-warning $border-opacity;
    }
    /* Here, not in the boxes' own CSS: Textual scopes a widget's rule to under the widget. */
    SidebarPanel.-shell-active DiffPreview > #diff-preview-box,
    SidebarPanel.-shell-active ConversationToc > #toc-box,
    SidebarPanel.-shell-active TasksPanel > #tasks-todos,
    SidebarPanel.-shell-active SubAgentList,
    SidebarPanel.-shell-active BackgroundTaskList {
        border: round $tui-border-warning-darken-1 $inner-border-opacity;
    }
    SidebarPanel > TabbedContent {
        height: 100%;
    }
    SidebarPanel TabPane {
        height: 1fr;
        padding: 0;
    }
    """

    def __init__(
        self,
        *,
        locale_controller: LocaleController | None = None,
        before_hiding_focus: Callable[[], None] | None = None,
    ) -> None:
        super().__init__()
        self._locale_controller = locale_controller
        self._before_hiding_focus = before_hiding_focus
        self._visibility_suppressors: set[str] = set()
        self._display_before_suppression = True
        self._room: int | None = None
        self._workflow_mode = False
        self._tab_strip_focusable = False
        self._home_tab = "tab-workspace"

    def compose(self) -> ComposeResult:
        with OverflowTabbedContent(initial="tab-workspace"):
            with TabPane(self._localized_content(workspace_labels.WORKSPACE.bind()), id="tab-workspace"):
                yield WorkspacePanel(locale_controller=self._locale_controller)
            with TabPane(self._localized_content(_SIDEBAR_CHAT.bind()), id="tab-toc"):
                yield SidebarChatPanel(locale_controller=self._locale_controller)
            with TabPane(self._localized_content(_SIDEBAR_SUB_AGENTS.bind()), id="tab-sub-agents"):
                yield SubAgentList(locale_controller=self._locale_controller)
            with TabPane(self._localized_content(_SIDEBAR_TASKS.bind()), id="tab-tasks"):
                yield TasksPanel(locale_controller=self._locale_controller).data_bind(
                    todo_state=SidebarPanel.todo_state,
                    background_tasks=SidebarPanel.background_tasks,
                )
            with TabPane(self._localized_content(_SIDEBAR_CONTEXT.bind()), id="tab-context"):
                yield ContextPanel(locale_controller=self._locale_controller).data_bind(
                    usage_state=SidebarPanel.context_usage_state
                )
            with TabPane(self._localized_content(_SIDEBAR_HOOKS.bind()), id=SIDEBAR_HOOKS_TAB):
                yield HookRunList(locale_controller=self._locale_controller)
            with TabPane(self._localized_content(_SIDEBAR_DEBUG.bind()), id="tab-debug"):
                yield DebugPanel(locale_controller=self._locale_controller)
            with TabPane(self._localized_content(_SIDEBAR_BUDDY.bind()), id="tab-buddy"):
                yield BuddyPanel(locale_controller=self._locale_controller)

    def on_mount(self) -> None:
        if self._locale_controller is not None:
            self._locale_controller.register_surface(self)
        tabs = self.query_one(TabbedContent).query_one(Tabs)
        tabs.can_focus = self._tab_strip_focusable
        self.refresh_localization()

    def set_tab_strip_focusable(self, focusable: bool) -> None:
        """Let the tab strip take focus only where the main screen lets sidebar focus stay.

        Where the main screen hands sidebar focus straight back to the input bar, a
        focusable strip is focused twice per click (on mouse down, then by ``Tabs``
        itself) only to be blurred again, restyling it and repainting the screen each time.
        """
        self._tab_strip_focusable = focusable
        if self.is_mounted:
            self.query_one(TabbedContent).query_one(Tabs).can_focus = focusable

    def on_unmount(self) -> None:
        if self._locale_controller is not None:
            self._locale_controller.unregister_surface(self)

    def refresh_localization(self) -> None:
        """Relabel tabs and delegate current-text refreshes to owned panels."""
        if not self.is_mounted:
            return
        tabs = self.query_one(TabbedContent).query_one(Tabs)
        for tab, definition in zip(tabs.query(Tab).results(Tab), _SIDEBAR_TAB_LABELS, strict=True):
            tab.label = self._localized_content(definition.bind())
        self.query_one(WorkspacePanel).refresh_localization()
        self.context_panel.refresh_localization()
        self.query_one(SubAgentList).refresh_localization()
        self.tasks_panel.refresh_localization()
        self.hooks_panel.refresh_localization()
        self.toc_panel.refresh_localization()
        self.query_one(DiffPreview).refresh_localization()
        self.buddy_panel.refresh_localization()
        self._fit_room()
        self.debug_panel.refresh_localization()

    def _localized_content(self, reference: MessageRef) -> Content:
        controller = self._locale_controller
        if controller is None:
            return Content.from_text(format_message(reference), markup=False)
        return render_content(controller.localizer, reference)

    def _size_updated(self, size: Size, virtual_size: Size, container_size: Size, layout: bool = True) -> bool:
        # The outer row sets the width; overflow marks follow the screen layout.
        return super()._size_updated(size, virtual_size, container_size, layout=False)

    def fit_beside(self, room: int) -> None:
        """Keep the sidebar within the *room* cells its row leaves beside the main column.

        On a terminal too narrow for the usual minimum, the sidebar takes exactly
        the room left instead of running past the screen's edge, where its right
        border and the right overflow mark would be cut off. Where that room no
        longer gives the tab strip a whole character at any scroll position, the
        sidebar hides until the terminal is wide enough again; where it does so
        only without the tabs' padding, the tabs drop it. Otherwise the
        stylesheet's bounds apply.
        """
        self._room = room
        self._fit_room()

    def _fit_room(self) -> None:
        """Size the sidebar to the room left, and hide it where its tab strip could show no whole character."""
        if self._room is None or not self.is_mounted:
            return
        room = self._room
        tabs = self.query_one(TabbedContent).query_one(Tabs)
        hidden = room < self.styles.gutter.width + narrowest_strip_width(tabs)
        if hidden and self.display and self.has_focus_within and self._before_hiding_focus is not None:
            self._before_hiding_focus()
        self.suppress_visibility("narrow-terminal", hidden)
        # Both bounds: below the usual minimum, the sidebar's 30% can still be wider than the room.
        # The stylesheet's minimum, not the inline one this sets.
        usual = self.styles.base.min_width
        usual_min_width = 0 if usual is None else int(usual.resolve(self.app.size, self.app.size))
        bound = Scalar.from_number(max(room, 0)) if room < usual_min_width else None
        # Clearing a scalar through its setter requests layout even when already clear.
        # Keep both inline bounds current while hidden; showing the panel lays it out.
        min_changed = self.styles.set_rule("min_width", bound)
        max_changed = self.styles.set_rule("max_width", bound)
        if self.display and (min_changed or max_changed):
            self.refresh(layout=True)

    def toggle(self) -> None:
        if not self._visibility_suppressors:
            self._set_panel_display(not self.display)

    def _set_panel_display(self, visible: bool) -> None:
        self.display = visible
        if visible and self.is_mounted:
            self.query_one(WorkspacePanel).screen_resumed()
            self.query_one(SidebarChatPanel).screen_resumed()

    @on(TabbedContent.TabActivated, pane="#tab-workspace")
    def _workspace_tab_activated(self) -> None:
        self.query_one(WorkspacePanel).screen_resumed()

    @on(TabbedContent.TabActivated, pane="#tab-toc")
    def _chat_tab_activated(self) -> None:
        self.query_one(SidebarChatPanel).screen_resumed()

    def set_sub_agents(self, runs: tuple[Delegation, ...]) -> None:
        self.query_one(SubAgentList).set_runs(runs)

    def reveal_sub_agent(self, run_id: str) -> None:
        self.query_one(SubAgentList).reveal(run_id)

    def set_workflow_mode(self, workflow: bool) -> None:
        """Keep chat-only panels out of workflow navigation, retaining the chat selection."""
        if workflow == self._workflow_mode:
            return
        self._workflow_mode = workflow
        tabs = self.query_one(TabbedContent)
        if workflow:
            self._home_tab = tabs.active
            if tabs.active in _WORKFLOW_HIDDEN_TABS:
                tabs.active = "tab-debug"
            for pane in _WORKFLOW_HIDDEN_TABS:
                tabs.hide_tab(pane)
        else:
            for pane in _WORKFLOW_HIDDEN_TABS:
                tabs.show_tab(pane)
            tabs.active = self._home_tab

    def suppress_visibility(
        self, owner: Literal["theme-editor", "alternate-screen", "narrow-terminal"], active: bool
    ) -> None:
        """Restore the user's visibility only after every temporary hide ends."""
        if active:
            if owner in self._visibility_suppressors:
                return
            if not self._visibility_suppressors:
                self._display_before_suppression = self.display
            self._visibility_suppressors.add(owner)
            self._set_panel_display(False)
        elif owner in self._visibility_suppressors:
            self._visibility_suppressors.remove(owner)
            if not self._visibility_suppressors:
                self._set_panel_display(self._display_before_suppression)

    @property
    def is_visible(self) -> bool:
        return self.display

    @property
    def debug_panel(self) -> DebugPanel:
        return self.query_one(DebugPanel)

    @property
    def context_panel(self) -> ContextPanel:
        return self.query_one(ContextPanel)

    @property
    def tasks_panel(self) -> TasksPanel:
        return self.query_one(TasksPanel)

    @property
    def hooks_panel(self) -> HookRunList:
        return self.query_one(HookRunList)

    @property
    def toc_panel(self) -> ConversationToc:
        return self.query_one(ConversationToc)

    @property
    def buddy_panel(self) -> BuddyPanel:
        return self.query_one(BuddyPanel)

    def focus_tab(self, tab_id: str) -> None:
        if self._workflow_mode and tab_id in _WORKFLOW_HIDDEN_TABS:
            return
        tc = self.query_one(TabbedContent)
        tc.active = tab_id
