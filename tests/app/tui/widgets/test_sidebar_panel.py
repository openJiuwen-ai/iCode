# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for sidebar layout: its bounds, its own panels, and its tab strip's marks."""

from __future__ import annotations

import pytest
from rich.cells import cell_len
from textual.app import App, ComposeResult
from textual.containers import Horizontal
from textual.widgets import Static, Tab, TabbedContent, Tabs
from textual.widgets._tabs import Underline

from chrys.app.tui import i18n as tui_i18n
from chrys.app.tui.i18n import LocaleController, LocaleSwitchStatus
from chrys.app.tui.widgets.chat.panel import ChatPanel
from chrys.app.tui.widgets.sidebar import buddy as buddy_module
from chrys.app.tui.widgets.sidebar.panel import SidebarPanel
from chrys.app.tui.widgets.sidebar.tasks import TodoListState
from chrys.app.tui.widgets.tab_overflow import TabOverflowMark
from chrys.foundation.config.settings import Settings
from chrys.foundation.models.todos import TodoItem
from tests.support.buddies import a_buddy
from tests.support.waiting import wait_for


class SidebarSizingApp(App):
    CSS = """
    Horizontal {
        height: 1fr;
    }
    """

    def compose(self) -> ComposeResult:
        with Horizontal():
            yield ChatPanel()
            yield SidebarPanel()


class _BuddySelectedSidebarApp(SidebarSizingApp):
    """Start with the last tab selected, so the strip has an end tab to keep whole."""

    def on_mount(self) -> None:
        self.query_one(SidebarPanel).query_one(Tabs).active = "--content-tab-tab-buddy"


class LocalizedSidebarApp(App):
    def __init__(self, controller: LocaleController) -> None:
        super().__init__()
        self._controller = controller

    def compose(self) -> ComposeResult:
        yield SidebarPanel(locale_controller=self._controller)


def _tab_labels(sidebar: SidebarPanel) -> list[str]:
    tabs = sidebar.query_one(TabbedContent).query_one(Tabs)
    return [tab.label_text for tab in tabs.query(Tab).results(Tab)]


def _value_column(row: str, value: str) -> int:
    assert row.endswith(value)
    return cell_len(row) - 8


def _active_tab_is_underlined(tabs: Tabs) -> bool:
    active = tabs.active_tab
    if active is None or not active.content_region.width:
        return False
    underline = tabs.query_one(Underline)
    animator = tabs.app.animator
    span = active.virtual_region.shrink(active.styles.gutter).column_span
    return (
        not animator.is_being_animated(underline, "highlight_start")
        and not animator.is_being_animated(underline, "highlight_end")
        and (underline.highlight_start, underline.highlight_end) == span
    )


def _cut_sides(tabs: Tabs, strip) -> tuple[bool, bool]:
    """Whether a label starts left of the strip or runs past its right edge."""
    view = strip.content_region
    return (
        any(tab.display and tab.content_region.x < view.x for tab in tabs.query(Tab).results(Tab)),
        any(tab.display and tab.content_region.right > view.right for tab in tabs.query(Tab).results(Tab)),
    )


async def _wait_for_sidebar_width(pilot, sidebar: SidebarPanel, expected: int) -> None:
    """Wait for Textual's debounced terminal resize layout to settle."""
    await wait_for(
        lambda: sidebar.region.width == expected,
        pilot=pilot,
        description=f"sidebar reaches {expected} columns",
    )


@pytest.mark.asyncio
async def test_sidebar_width_is_bounded_across_terminal_resizes(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("chrys.app.tui.widgets.sidebar.buddy.current_buddy", lambda: None)

    async with SidebarSizingApp().run_test(size=(120, 30)) as pilot:
        sidebar = pilot.app.query_one(SidebarPanel)

        assert sidebar.region.width == 42

        await pilot.resize_terminal(160, 30)
        await _wait_for_sidebar_width(pilot, sidebar, 48)

        await pilot.resize_terminal(240, 30)
        await _wait_for_sidebar_width(pilot, sidebar, 60)


@pytest.mark.asyncio
async def test_main_panels_fit_without_horizontal_overflow_at_80_columns(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("chrys.app.tui.widgets.sidebar.buddy.current_buddy", lambda: None)

    async with SidebarSizingApp().run_test(size=(80, 30)) as pilot:
        chat = pilot.app.query_one(ChatPanel)
        sidebar = pilot.app.query_one(SidebarPanel)
        container = pilot.app.query_one(Horizontal)

        assert chat.region.width >= 35
        assert sidebar.region.width == 42
        assert sidebar.region.right <= container.content_region.right
        assert container.max_scroll_x == 0


@pytest.mark.asyncio
async def test_main_panels_keep_three_row_minimum_height(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("chrys.app.tui.widgets.sidebar.buddy.current_buddy", lambda: None)

    async with SidebarSizingApp().run_test(size=(80, 2)) as pilot:
        chat = pilot.app.query_one(ChatPanel)
        sidebar = pilot.app.query_one(SidebarPanel)

        assert chat.region.height == 3
        assert sidebar.region.height == 3


@pytest.mark.asyncio
async def test_sidebar_relabels_tabs_and_current_child_chrome_in_place(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("chrys.app.tui.widgets.sidebar.buddy.current_buddy", lambda: None)
    monkeypatch.setattr("chrys.app.tui.widgets.sidebar.buddy.BuddyPanel._render_sprite", lambda _self: None)
    monkeypatch.setattr(tui_i18n, "persist_locale", lambda _locale: None)
    controller = LocaleController(Settings(locale="en"))
    sidebar: SidebarPanel | None = None

    async with LocalizedSidebarApp(controller).run_test(size=(80, 30)) as pilot:
        sidebar = pilot.app.query_one(SidebarPanel)
        tabs_widget = sidebar.query_one(TabbedContent).query_one(Tabs)
        tabs_before = tuple(tabs_widget.query(Tab).results(Tab))
        assert sidebar in controller._surfaces
        assert _tab_labels(sidebar) == ["Workspace", "Chat", "Subagents", "Tasks", "Context", "Hooks", "Debug", "Buddy"]
        assert str(sidebar.debug_panel.query_one(".debug-title", Static).render()) == "Event Stream"

        sidebar.todo_state = TodoListState(items=(TodoItem(content="done", status="completed"),))
        sidebar.buddy_panel.buddy = a_buddy(name="Nori", turns=60)
        sidebar.context_panel.update_session_totals(
            total_session_tokens=1_000,
            total_session_input_tokens=200,
            total_session_output_tokens=800,
            total_session_cache_hit_tokens=50,
        )
        await pilot.pause()
        english_rows = {
            "200": str(sidebar.query_one("#ctx-session-input", Static).render()),
            "800": str(sidebar.query_one("#ctx-session-output", Static).render()),
            "1.0k": str(sidebar.query_one("#ctx-session-total", Static).render()),
            "50": str(sidebar.query_one("#ctx-session-cache-hit", Static).render()),
        }
        assert {_value_column(row, value) for value, row in english_rows.items()} == {9}

        assert controller.switch_locale("zh-Hans").status is LocaleSwitchStatus.EFFECTIVE_CHANGED
        tabs_after = tuple(tabs_widget.query(Tab).results(Tab))
        assert tabs_after == tabs_before
        assert _tab_labels(sidebar) == ["工作区", "对话", "子智能体", "任务", "上下文", "钩子", "调试", "伙伴"]
        assert sidebar.tasks_panel.query_one("#tasks-todos").border_title == "待办 (1/1)"
        assert str(sidebar.tasks_panel.query_one("#tasks-empty", Static).render()) == "暂无待办"
        assert str(sidebar.toc_panel.query_one(".toc-empty", Static).render()) == "你的对话将显示在这里"
        assert (
            str(sidebar.buddy_panel.query_one(".buddy-empty", Static).render()) == "尚未孵化伙伴。请尝试 /buddy hatch"
        )
        assert str(sidebar.buddy_panel.query_one("#buddy-level", Static).render()) == "等级 7\n0/100 经验"
        assert str(sidebar.buddy_panel.query_one("#buddy-status", Static).render()) == "点击抚摸！"  # noqa: RUF001
        sidebar.buddy_panel._update_status(buddy_module._BUDDY_PETTING.bind(), style=None)
        assert str(sidebar.buddy_panel.query_one("#buddy-status", Static).render()) == "抚摸中..."
        assert str(sidebar.debug_panel.query_one(".debug-title", Static).render()) == "事件流"
        assert str(sidebar.context_panel.query_one("#ctx-usage-label", Static).render()) == "上下文用量"
        assert str(sidebar.context_panel.query_one("#ctx-token-usage-label", Static).render()) == "词元用量"
        assert str(sidebar.context_panel.query_one("#ctx-compressed-label", Static).render()) == "已压缩消息"
        chinese_rows = {
            "200": str(sidebar.query_one("#ctx-session-input", Static).render()),
            "800": str(sidebar.query_one("#ctx-session-output", Static).render()),
            "1.0k": str(sidebar.query_one("#ctx-session-total", Static).render()),
            "50": str(sidebar.query_one("#ctx-session-cache-hit", Static).render()),
        }
        assert {_value_column(row, value) for value, row in chinese_rows.items()} == {10}

    assert sidebar is not None
    assert sidebar not in controller._surfaces


@pytest.mark.asyncio
async def test_marks_follow_the_hidden_workflow_tabs(monkeypatch: pytest.MonkeyPatch) -> None:
    """Hiding the chat-only tabs leaves fewer tabs than fit: the mark must go with them."""
    monkeypatch.setattr("chrys.app.tui.widgets.sidebar.buddy.current_buddy", lambda: None)
    async with SidebarSizingApp().run_test(size=(120, 30)) as pilot:
        sidebar = pilot.app.query_one(SidebarPanel)
        tabs = sidebar.query_one(TabbedContent).query_one(Tabs)
        strip = tabs.query_one("#tabs-scroll")
        right = sidebar.query_one(".-right", TabOverflowMark)
        await wait_for(lambda: strip.max_scroll_x > 0 and right.visible and right.shown, pilot=pilot)

        sidebar.set_workflow_mode(True)
        await wait_for(
            lambda: strip.max_scroll_x == 0 and not right.visible, pilot=pilot, description="Chat-only tabs hidden"
        )

        sidebar.set_workflow_mode(False)
        await wait_for(lambda: right.visible and right.shown, pilot=pilot, description="Chat-only tabs back")


@pytest.mark.asyncio
async def test_showing_the_sidebar_again_realigns_the_selected_tab(monkeypatch: pytest.MonkeyPatch) -> None:
    """Hiding and showing the panel leaves the selected tab whole, underlined and its marks truthful."""
    monkeypatch.setattr("chrys.app.tui.widgets.sidebar.buddy.current_buddy", lambda: None)
    async with _BuddySelectedSidebarApp().run_test(size=(120, 30)) as pilot:
        sidebar = pilot.app.query_one(SidebarPanel)
        tabs = sidebar.query_one(TabbedContent).query_one(Tabs)
        strip = tabs.query_one("#tabs-scroll")
        left = sidebar.query_one(".-left", TabOverflowMark)
        right = sidebar.query_one(".-right", TabOverflowMark)

        def aligned() -> bool:
            active = tabs.active_tab
            return (
                tabs.active == "--content-tab-tab-buddy"
                and active is not None
                and _active_tab_is_underlined(tabs)
                and strip.scrollable_content_region.contains_region(active.region)
            )

        await wait_for(
            aligned,
            pilot=pilot,
            description="the selected Buddy tab is whole and underlined",
        )

        sidebar.display = False
        await wait_for(lambda: not sidebar.display, pilot=pilot, description="the sidebar is hidden")
        sidebar.display = True
        await wait_for(
            lambda: sidebar.display and aligned(),
            pilot=pilot,
            description="Buddy is aligned again",
        )
        assert (left.shown, right.shown) == _cut_sides(tabs, strip)
