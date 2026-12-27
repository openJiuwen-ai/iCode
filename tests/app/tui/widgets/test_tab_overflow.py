# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Overflow marks on a tab strip: when each side shows, paging, the wheel and their cost."""

from __future__ import annotations

from collections.abc import Iterator
from functools import partial
from itertools import pairwise
from pathlib import Path
from unittest.mock import Mock, create_autospec

import pytest
from rich.cells import cell_len
from rich.text import Text
from textual import events
from textual.app import App, ComposeResult
from textual.containers import Container, Horizontal, VerticalScroll
from textual.events import MouseScrollDown, MouseScrollLeft, MouseScrollRight, MouseScrollUp
from textual.geometry import Size
from textual.layout import WidgetPlacement
from textual.pilot import Pilot
from textual.screen import ModalScreen, Screen
from textual.theme import Theme
from textual.widget import Widget
from textual.widgets import ContentSwitcher, Input, Static, Tab, TabbedContent, TabPane, Tabs
from textual.widgets._tabs import Underline

from chrys.app.tui import i18n as tui_i18n
from chrys.app.tui.i18n import LocaleController, LocaleSwitchStatus
from chrys.app.tui.theme import CHRYS_ANSI_THEME, CHRYS_THEME
from chrys.app.tui.util.formatting import _cell_width, layout_grapheme_edges
from chrys.app.tui.util.visibility import is_widget_shown
from chrys.app.tui.widgets.chat.messages import UserMessage
from chrys.app.tui.widgets.chat.panel import ChatPanel
from chrys.app.tui.widgets.chat.renderers.ask_user import AskUserToolCall
from chrys.app.tui.widgets.sidebar.panel import SidebarPanel
from chrys.app.tui.widgets.tab_overflow import MARK_CELLS, OverflowTabbedContent, OverflowTabs, TabOverflowMark
from chrys.foundation.config.settings import Settings
from chrys.foundation.models.ask_user import MAX_ASK_USER_QUESTIONS, AskUserOption, AskUserQuestion
from tests.support.paths import SRC_ROOT
from tests.support.pilot_barrier import screen_is_settled
from tests.support.tui_app_harness import make_chrys_app
from tests.support.tui_helpers import click_when_settled, show_sidebar_tab, wheel_step
from tests.support.waiting import MAIN_SCREEN_BUILD_TIMEOUT, wait_for, wait_until


class SidebarHostApp(App):
    """The sidebar is the fullest real host: seven localized tabs, a border and its own sizing."""

    CSS = """
    Horizontal {
        height: 1fr;
    }
    """

    def compose(self) -> ComposeResult:
        with Horizontal():
            yield ChatPanel()
            yield SidebarPanel()


class LocalizedSidebarApp(App):
    def __init__(self, controller: LocaleController) -> None:
        super().__init__()
        self._controller = controller

    def compose(self) -> ComposeResult:
        yield SidebarPanel(locale_controller=self._controller)


def _marks(sidebar: SidebarPanel) -> tuple[TabOverflowMark, TabOverflowMark]:
    return (
        sidebar.query_one(".-left", TabOverflowMark),
        sidebar.query_one(".-right", TabOverflowMark),
    )


def _mark_text(mark: Widget) -> str:
    return mark.render_line(0).text if mark.visible else ""


async def _wait_for_overflow(pilot, sidebar: SidebarPanel) -> None:
    """Wait until the tabs overflow and the strip is laid out with the mark cells reserved."""
    tabs = sidebar.query_one(TabbedContent).query_one(Tabs)
    strip = tabs.query_one("#tabs-scroll")
    app = pilot.app
    await wait_for(
        lambda: (
            any(mark.shown for mark in _marks(sidebar))
            and strip.max_scroll_x > 0
            and screen_is_settled(app, app.screen)
        ),
        pilot=pilot,
        description="the tabs overflow the sidebar",
    )


def _clipped_right(tabs: Tabs, strip: Widget) -> Tab | None:
    """The first tab whose label runs past the strip's right edge."""
    view = strip.content_region
    return next(
        (tab for tab in tabs.query(Tab).results(Tab) if tab.display and tab.content_region.right > view.right),
        None,
    )


def _clipped_left(tabs: Tabs, strip: Widget) -> Tab | None:
    """The last tab whose label starts before the strip's left edge."""
    view = strip.content_region
    return next(
        (tab for tab in reversed(list(tabs.query(Tab).results(Tab))) if tab.display and tab.content_region.x < view.x),
        None,
    )


def _fits_without_marks(sidebar: SidebarPanel) -> bool:
    """Every tab is whole, the marks are gone and the tabs start at the sidebar's edge, as without marks."""
    tabs = sidebar.query_one(TabbedContent).query_one(Tabs)
    strip = tabs.query_one("#tabs-scroll")
    return (
        _clipped_left(tabs, strip) is None
        and _clipped_right(tabs, strip) is None
        and not any(mark.visible for mark in _marks(sidebar))
        and strip.region.x == sidebar.content_region.x
        and strip.region.right == sidebar.content_region.right
    )


async def _scroll(pilot, widget: Widget, event_type: type[events.MouseEvent], strip: Widget, *, steps: int = 1) -> None:
    """Send up to *steps* wheel steps one at a time; stop at an end.

    Through the App, as the driver delivers them: the screen finds the widget under the mouse.
    """
    for _ in range(steps):
        before = strip.scroll_x
        pilot.app.post_message(wheel_step(event_type, widget))
        if not await wait_until(lambda before=before: strip.scroll_x != before, timeout=0.5, pilot=pilot):
            return


async def test_the_wheel_over_a_narrow_tab_strip_slides_it_to_the_cut_off_tabs() -> None:
    async with SidebarHostApp().run_test(size=(120, 30)) as pilot:
        sidebar = pilot.app.query_one(SidebarPanel)
        content = sidebar.query_one(TabbedContent)
        tabs = content.query_one(Tabs)
        strip = tabs.query_one("#tabs-scroll")
        await _wait_for_overflow(pilot, sidebar)
        *_, buddy = tabs.query(Tab).results(Tab)
        assert buddy.region.right > strip.region.right, "the last tab starts cut off"
        await _scroll(pilot, tabs, MouseScrollDown, strip, steps=10)
        await wait_for(lambda: strip.scroll_x == strip.max_scroll_x, pilot=pilot, description="slid to the end")
        await wait_for(lambda: buddy.region.right <= strip.region.right, pilot=pilot, description="the last tab whole")

        await _scroll(pilot, tabs, MouseScrollLeft, strip, steps=10)
        await wait_for(lambda: strip.scroll_x == 0, pilot=pilot, description="slid back to the start")

        await _scroll(pilot, tabs, MouseScrollRight, strip)
        await wait_for(lambda: strip.scroll_x > 0, pilot=pilot, description="a sideways wheel slides it too")
        await _scroll(pilot, tabs, MouseScrollUp, strip)
        await wait_for(lambda: strip.scroll_x == 0, pilot=pilot, description="up slides it back")
        assert content.active == "tab-workspace", "sliding the strip picks no tab"


async def test_the_wheel_over_a_tab_pane_leaves_the_tab_strip_alone() -> None:
    async with SidebarHostApp().run_test(size=(120, 30)) as pilot:
        sidebar = pilot.app.query_one(SidebarPanel)
        tabs = sidebar.query_one(TabbedContent).query_one(Tabs)
        strip = tabs.query_one("#tabs-scroll")
        await _wait_for_overflow(pilot, sidebar)
        await show_sidebar_tab(pilot, pilot.app.screen, "tab-toc")
        pane_child = sidebar.toc_panel
        # A positive control first: the same event over the strip does move it.
        await _scroll(pilot, tabs, MouseScrollRight, strip)
        await wait_for(lambda: strip.scroll_x > 0, pilot=pilot, description="the strip moved")
        moved = strip.scroll_x
        pilot.app.post_message(wheel_step(MouseScrollRight, pane_child))
        assert not await wait_until(lambda: strip.scroll_x != moved, timeout=0.3, pilot=pilot)


@pytest.mark.asyncio
async def test_a_narrow_tab_strip_marks_each_side_with_a_hidden_tab(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("chrys.app.tui.widgets.sidebar.buddy.current_buddy", lambda: None)
    async with SidebarHostApp().run_test(size=(120, 30)) as pilot:
        sidebar = pilot.app.query_one(SidebarPanel)
        tabs = sidebar.query_one(TabbedContent).query_one(Tabs)
        strip = tabs.query_one("#tabs-scroll")
        await _wait_for_overflow(pilot, sidebar)
        left, right = _marks(sidebar)
        await show_sidebar_tab(pilot, pilot.app.screen, "tab-toc")
        # At 120 columns the baseline sidebar is 42 cells, with 40 inside its border.
        assert sidebar.toc_panel.region.width == sidebar.content_region.width == 40
        assert sidebar.toc_panel.region.x == sidebar.content_region.x
        assert sidebar.toc_panel.region.right == sidebar.content_region.right
        # The left edge keeps its full width when only the right arrow shows.
        assert right.region.width == 1 and right.region.right == sidebar.content_region.right
        assert strip.region.x == sidebar.content_region.x
        assert right.region.x == strip.region.right
        await wait_for(lambda: _mark_text(right) == "\u276f" and _mark_text(left) == "", pilot=pilot)
        assert right.styles.pointer == "pointer"

        # The left mark takes a cell as soon as the strip moves: the maximum grows by one.
        middle = strip.max_scroll_x // 2
        strip.scroll_x = middle
        await wait_for(lambda: strip.scroll_x == middle, pilot=pilot)
        await wait_for(
            lambda: (
                _mark_text(left) == "\u276e"
                and _mark_text(right) == "\u276f"
                and screen_is_settled(pilot.app, pilot.app.screen)
            ),
            pilot=pilot,
        )
        assert left.region.width == 1 and left.region.x == sidebar.content_region.x
        assert left.region.right == strip.region.x
        assert right.region.x == strip.region.right

        strip.scroll_x = strip.max_scroll_x
        await wait_for(lambda: strip.scroll_x == strip.max_scroll_x, pilot=pilot)
        await wait_for(
            lambda: (
                _mark_text(left) == "\u276e" and not right.visible and screen_is_settled(pilot.app, pilot.app.screen)
            ),
            pilot=pilot,
        )
        assert left.region.right == strip.region.x
        assert strip.region.right == sidebar.content_region.right
        assert left.styles.pointer == "pointer"
        assert right.styles.pointer != "pointer"

        # The marks belong to the strip's row: the wheel over one slides the strip too.
        assert pilot.app.screen.get_widget_at(*left.region.offset)[0] is left
        await _scroll(pilot, left, MouseScrollUp, strip)
        await wait_for(lambda: strip.scroll_x < strip.max_scroll_x, pilot=pilot, description="the wheel over a mark")


class _StyledSidebarApp(SidebarHostApp):
    """The sizing host with the app stylesheet, so marks and tabs take their real colours."""

    CSS_PATH = str(SRC_ROOT / "chrys" / "app" / "tui" / "chrys.tcss")

    def __init__(self, theme: Theme) -> None:
        super().__init__()
        self.register_theme(theme)
        self.theme = theme.name


@pytest.mark.asyncio
@pytest.mark.parametrize("theme", [CHRYS_THEME, CHRYS_ANSI_THEME], ids=["truecolor", "ansi"])
async def test_a_mark_uses_one_cell_in_the_unselected_tab_colour(monkeypatch: pytest.MonkeyPatch, theme: Theme) -> None:
    monkeypatch.setattr("chrys.app.tui.widgets.sidebar.buddy.current_buddy", lambda: None)
    async with _StyledSidebarApp(theme).run_test(size=(120, 30)) as pilot:
        sidebar = pilot.app.query_one(SidebarPanel)
        tabs = sidebar.query_one(TabbedContent).query_one(Tabs)
        strip = tabs.query_one("#tabs-scroll")
        await _wait_for_overflow(pilot, sidebar)
        strip.scroll_x = strip.max_scroll_x // 2
        left, right = _marks(sidebar)
        await wait_for(lambda: _mark_text(left) == "\u276e" and _mark_text(right) == "\u276f", pilot=pilot)
        assert str(left.render_line(0).text) == "\u276e"
        assert str(right.render_line(0).text) == "\u276f"
        unselected = next(tab for tab in tabs.query(Tab).results(Tab) if not tab.has_class("-active"))
        assert left.styles.color == unselected.styles.color == right.styles.color


@pytest.mark.asyncio
async def test_clicking_a_mark_pages_towards_the_tabs_hidden_on_that_side(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("chrys.app.tui.widgets.sidebar.buddy.current_buddy", lambda: None)
    async with SidebarHostApp().run_test(size=(120, 30)) as pilot:
        sidebar = pilot.app.query_one(SidebarPanel)
        tabs = sidebar.query_one(TabbedContent).query_one(Tabs)
        strip = tabs.query_one("#tabs-scroll")
        await _wait_for_overflow(pilot, sidebar)
        left, right = _marks(sidebar)
        await wait_for(lambda: _mark_text(right) == "\u276f" and _mark_text(left) == "", pilot=pilot)

        target = _clipped_right(tabs, strip)
        assert target is not None and target.region.right > strip.content_region.right
        await click_when_settled(pilot, right)
        await wait_for(
            lambda: target.region.right <= strip.content_region.right,
            pilot=pilot,
            description="the clipped tab is whole",
        )
        await wait_for(lambda: strip.scroll_x > 0, pilot=pilot)
        await wait_for(lambda: _mark_text(left) == "\u276e", pilot=pilot)

        back = _clipped_left(tabs, strip)
        assert back is not None and back.region.x < strip.content_region.x
        await click_when_settled(pilot, left)
        await wait_for(
            lambda: back.region.x >= strip.content_region.x,
            pilot=pilot,
            description="the tab clipped on the left is whole",
        )
        await wait_for(lambda: strip.scroll_x == 0, pilot=pilot)
        await wait_for(lambda: _mark_text(left) == "" and _mark_text(right) == "\u276f", pilot=pilot)


@pytest.mark.asyncio
async def test_a_tab_cut_only_in_its_padding_shows_no_mark(monkeypatch: pytest.MonkeyPatch) -> None:
    """Every label is whole while a padding cell is cut: nothing is hidden, so no mark appears."""
    monkeypatch.setattr("chrys.app.tui.widgets.sidebar.buddy.current_buddy", lambda: None)
    async with SidebarHostApp().run_test(size=(120, 30)) as pilot:
        sidebar = pilot.app.query_one(SidebarPanel)
        tabs = sidebar.query_one(TabbedContent).query_one(Tabs)
        strip = tabs.query_one("#tabs-scroll")
        await _wait_for_overflow(pilot, sidebar)
        left, right = _marks(sidebar)

        strip.scroll_x = strip.max_scroll_x - 1
        await wait_for(lambda: strip.scroll_x == strip.max_scroll_x - 1, pilot=pilot)
        await wait_for(lambda: _clipped_right(tabs, strip) is None, pilot=pilot)
        await wait_for(lambda: _mark_text(left) == "\u276e" and _mark_text(right) == "", pilot=pilot)
        assert right.styles.pointer != "pointer"

        strip.scroll_x = 1
        await wait_for(lambda: strip.scroll_x == 1, pilot=pilot)
        await wait_for(lambda: _clipped_left(tabs, strip) is None, pilot=pilot)
        await wait_for(lambda: _mark_text(left) == "" and _mark_text(right) == "\u276f", pilot=pilot)
        assert left.styles.pointer != "pointer"


_CHINESE_LABELS = ("工作区", "对话", "子智能体", "任务", "上下文", "钩子", "调试", "伙伴")


def _shown_characters(tabs: Tabs, strip: Widget) -> set[tuple[int, int]]:
    """Which label characters, as (tab, character) indexes, the strip shows whole."""
    view = strip.content_region
    shown: set[tuple[int, int]] = set()
    for tab_index, tab in enumerate(tabs.query(Tab).results(Tab)):
        x = tab.content_region.x
        for char_index, char in enumerate(tab.label.plain):
            if view.x <= x and x + cell_len(char) <= view.right:
                shown.add((tab_index, char_index))
            x += cell_len(char)
    return shown


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("labels", "workflow", "room", "view", "tight"),
    [
        (None, False, 5, 1, True),
        (None, False, 6, 2, True),
        (None, False, 7, 3, False),
        (_CHINESE_LABELS, False, 7, 3, True),
        (_CHINESE_LABELS, False, 9, 5, False),
        # Unpadded, the two workflow labels would fit the 8 cells exactly: overflow
        # is still judged with the padding, so dropping it cannot end the overflow.
        (_CHINESE_LABELS, True, 8, 4, True),
    ],
    ids=["english-1", "english-2", "english-3", "chinese-3", "chinese-5", "chinese-workflow-4"],
)
@pytest.mark.usefixtures("settled_pointer_steps")
async def test_a_narrow_tab_strip_pages_without_skipping_a_character(
    monkeypatch: pytest.MonkeyPatch,
    labels: tuple[str, ...] | None,
    workflow: bool,
    room: int,
    view: int,
    tight: bool,
) -> None:
    """Paging through labels wider than the strip shows a character first and skips none.

    Wherever the strip is scrolled it shows a whole character; where it would not
    with the tabs' padding, they drop it.
    """
    monkeypatch.setattr("chrys.app.tui.widgets.sidebar.buddy.current_buddy", lambda: None)
    async with SidebarHostApp().run_test(size=(120, 30)) as pilot:
        app = pilot.app
        sidebar = app.query_one(SidebarPanel)
        tabs = sidebar.query_one(TabbedContent).query_one(Tabs)
        strip = tabs.query_one("#tabs-scroll")
        if labels is not None:
            for tab, label in zip(tabs.query(Tab).results(Tab), labels, strict=True):
                tab.label = label
        sidebar.set_workflow_mode(workflow)
        sidebar.fit_beside(room)
        await wait_for(lambda: sidebar.region.width == room, pilot=pilot)
        await _wait_for_overflow(pilot, sidebar)
        left, right = _marks(sidebar)
        # Switching mode makes Textual slide the strip back to the selected tab: let that slide end.
        await wait_for(
            lambda: (
                tabs.has_class("-tight") == tight
                and not app.animator.is_being_animated(strip, "scroll_x")
                and screen_is_settled(app, app.screen)
            ),
            pilot=pilot,
        )
        every = {
            (tab_index, char_index)
            for tab_index, tab in enumerate(tabs.query(Tab).results(Tab))
            if tab.display
            for char_index in range(len(tab.label.plain))
        }
        assert _shown_characters(tabs, strip), "the strip opens on a character"

        strip.scroll_to(x=0, animate=False, force=True)
        await wait_for(lambda: strip.scroll_x == 0 and screen_is_settled(app, app.screen), pilot=pilot)
        assert not left.shown and right.shown
        assert strip.content_region.width == view + 1
        for mark in (right, left):
            seen = _shown_characters(tabs, strip)
            while mark.shown:
                before = strip.scroll_x
                await click_when_settled(pilot, mark)
                await wait_for(
                    lambda before=before: strip.scroll_x != before and screen_is_settled(app, app.screen), pilot=pilot
                )
                shown = _shown_characters(tabs, strip)
                assert shown, f"a click leaves no whole character at {strip.scroll_x}"
                if left.shown and right.shown:
                    assert strip.content_region.width == view
                seen |= shown
            assert seen == every

        for position in range(strip.virtual_size.width - view):
            strip.scroll_to(x=position, animate=False, force=True)
            await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
            assert _shown_characters(tabs, strip), f"scrolled to {position}, the strip shows no whole character"

        # Selecting a tab scrolls it into view: the strip still shows a character.
        for tab in tabs.query(Tab).results(Tab):
            if not tab.display:
                continue
            tabs.active = tab.id or ""
            await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
            assert _shown_characters(tabs, strip), f"selecting {tab.label.plain} leaves no whole character"


@pytest.mark.asyncio
async def test_marks_follow_resize_and_language(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("chrys.app.tui.widgets.sidebar.buddy.current_buddy", lambda: None)
    monkeypatch.setattr("chrys.app.tui.widgets.sidebar.buddy.BuddyPanel._render_sprite", lambda _self: None)
    monkeypatch.setattr(tui_i18n, "persist_locale", lambda _locale: None)
    controller = LocaleController(Settings(locale="en"))
    async with LocalizedSidebarApp(controller).run_test(size=(120, 30)) as pilot:
        sidebar = pilot.app.query_one(SidebarPanel)
        tabs = sidebar.query_one(TabbedContent).query_one(Tabs)
        strip = tabs.query_one("#tabs-scroll")
        left, right = _marks(sidebar)
        await wait_for(lambda: sidebar.region.width == 42 and _mark_text(right) == "\u276f", pilot=pilot)

        # Eight English tabs exceed the default 60-cell maximum. Exercise
        # the exact fit boundary without changing the production sidebar.
        sidebar.styles.max_width = 70
        await pilot.resize_terminal(240, 30)
        await wait_for(lambda: sidebar.region.width == 70, pilot=pilot)
        await wait_for(lambda: strip.max_scroll_x == 0, pilot=pilot)
        await wait_for(lambda: _mark_text(left) == "" and _mark_text(right) == "", pilot=pilot)

        # Just wide enough for every English label: no marks, and no cells kept for them.
        await pilot.resize_terminal(224, 30)
        await wait_for(lambda: sidebar.region.width == 67, pilot=pilot)
        await wait_for(lambda: _fits_without_marks(sidebar), pilot=pilot)
        # One cell narrower, only Buddy's trailing padding is cut, as on main: still no marks.
        await pilot.resize_terminal(220, 30)
        await wait_for(lambda: sidebar.region.width == 66, pilot=pilot)
        await wait_for(lambda: strip.max_scroll_x == 1 and _fits_without_marks(sidebar), pilot=pilot)

        await pilot.resize_terminal(194, 30)
        await wait_for(lambda: sidebar.region.width == 58, pilot=pilot)
        await wait_for(lambda: _mark_text(right) == "\u276f", pilot=pilot)

        # Wide enough for the Chinese labels but not the English ones. A scroll reflow
        # can apply the new label widths without notifying the virtual_size watcher.
        with monkeypatch.context() as scroll_reflow:
            scroll_reflow.setattr(strip, "_size_updated", partial(strip._size_updated, layout=False))
            assert controller.switch_locale("zh-Hans").status is LocaleSwitchStatus.EFFECTIVE_CHANGED
            await wait_for(lambda: _fits_without_marks(sidebar), pilot=pilot)

            assert controller.switch_locale("en").status is LocaleSwitchStatus.EFFECTIVE_CHANGED
            await wait_for(lambda: _mark_text(right) == "\u276f", pilot=pilot)


class _StripFocusApp(App):
    CSS = """
    #row-box { width: 24; height: 3; }
    """

    def compose(self) -> ComposeResult:
        yield Input(id="field")
        with Container(id="row-box"):
            yield OverflowTabs(*(Tab(f"label {index}", id=f"tab-{index}") for index in range(12)), id="row")


async def test_clicking_a_mark_of_a_plain_tabs_does_not_take_focus() -> None:
    async with _StripFocusApp().run_test(size=(60, 12)) as pilot:
        row = pilot.app.query_one("#row", OverflowTabs)
        field = pilot.app.query_one(Input)
        strip = row.query_one("#tabs-scroll")
        await wait_for(
            lambda: strip.max_scroll_x > 0 and any(mark.shown for mark in row.query(TabOverflowMark)),
            pilot=pilot,
            description="the row overflows",
        )
        field.focus()
        await pilot.pause()
        # Positive control first, while the first tab is on screen: a tab click focuses the strip.
        await click_when_settled(pilot, next(iter(row.query(Tab).results(Tab))))
        await pilot.pause()
        assert pilot.app.focused is row
        field.focus()
        await pilot.pause()

        right = next(mark for mark in row.query(TabOverflowMark) if mark.shown)
        await click_when_settled(pilot, right)
        await pilot.pause()
        assert pilot.app.focused is field, "clicking an arrow keeps the focus where it was"


class _LargeStripApp(App):
    CSS = """
    #row-box { width: 40; height: 3; }
    """

    def compose(self) -> ComposeResult:
        with Container(id="row-box"):
            yield OverflowTabs(*(Tab(f"t{index}", id=f"t{index}") for index in range(200)), id="row")


class _FittingStripApp(App):
    CSS = """
    #outer { width: 60; height: 8; }
    #filler { height: 30; }
    """

    def compose(self) -> ComposeResult:
        with VerticalScroll(id="outer"):
            yield OverflowTabs(*(Tab(f"label {index}", id=f"tab-{index}") for index in range(3)), id="row")
            yield Static("", id="filler")


async def test_a_fitting_strip_leaves_the_wheel_to_its_scrolling_host() -> None:
    async with _FittingStripApp().run_test(size=(70, 20)) as pilot:
        outer = pilot.app.query_one("#outer", VerticalScroll)
        row = pilot.app.query_one("#row", OverflowTabs)
        strip = row.query_one("#tabs-scroll")
        await wait_for(lambda: strip.max_scroll_x == 0, pilot=pilot, description="the row fits")
        assert not any(mark.shown for mark in row.query(TabOverflowMark))

        pilot.app.post_message(wheel_step(MouseScrollDown, strip))
        await wait_for(lambda: outer.scroll_y > 0, pilot=pilot, description="the host scrolls")
        assert strip.scroll_x == 0


class _DropDownApp(App):
    """A pane whose list, as a Select's does, opens on the screen's overlay and covers the tab row."""

    CSS = """
    #body { width: 30; height: 10; }
    #list { overlay: screen; offset: 0 -2; width: 30; height: 2; }
    """

    def compose(self) -> ComposeResult:
        with OverflowTabbedContent(id="body"):
            for index in range(6):
                with TabPane(f"tab number {index}"):
                    yield Static("rows", id="list" if index == 0 else None)


async def test_the_row_takes_only_the_wheel_steps_sent_to_it() -> None:
    async with _DropDownApp().run_test(size=(40, 14)) as pilot:
        app = pilot.app
        row = app.query_one("#body", OverflowTabbedContent).query_one(Tabs)
        strip = row.query_one("#tabs-scroll")
        overlay = app.query_one("#list")
        await wait_for(
            lambda: (
                any(mark.shown for mark in app.query(TabOverflowMark))
                and screen_is_settled(app, app.screen)
                and app.screen.get_widget_at(*row.region.offset)[0] is overlay
            ),
            pilot=pilot,
            description="the list covers the overflowing row",
        )
        app.post_message(wheel_step(MouseScrollDown, row))
        assert not await wait_until(lambda: strip.scroll_x != 0, timeout=0.3, pilot=pilot)

        overlay.display = False
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        app.post_message(wheel_step(MouseScrollDown, row))
        await wait_for(lambda: strip.scroll_x == 4, pilot=pilot, description="the uncovered row slides")

        # A drag that began in the pane keeps the mouse: the wheel belongs to it wherever the pointer is.
        app.capture_mouse(app.query_one(ContentSwitcher))
        app.post_message(wheel_step(MouseScrollDown, row))
        assert not await wait_until(lambda: strip.scroll_x != 4, timeout=0.3, pilot=pilot)
        app.capture_mouse(None)
        app.post_message(wheel_step(MouseScrollDown, row))
        await wait_for(lambda: strip.scroll_x == 8, pilot=pilot, description="the released row slides")


_EMOJI = "👩\u200d💻"
"""A grapheme two cells wide: cropping it in the middle leaves an orphaned ZWJ or half of it."""
_LONG_LABEL = "节点👩‍💻a节点👩‍💻a节点👩‍💻a节点👩‍💻a"


class _LongLabelApp(App):
    CSS = """
    #row-box { width: 22; height: 3; }
    """

    def compose(self) -> ComposeResult:
        with Container(id="row-box"):
            yield OverflowTabs(Tab(_LONG_LABEL, id="long"), id="row")


class _RenameStripApp(App):
    CSS = """
    #row-box { width: 21; height: 3; }
    """

    def compose(self) -> ComposeResult:
        with Container(id="row-box"):
            yield OverflowTabs(Tab("ab" * 20, id="long"), id="row")


class _SwapStripApp(App):
    CSS = """
    #row-box { width: 21; height: 3; }
    """

    def compose(self) -> ComposeResult:
        with Container(id="row-box"):
            yield OverflowTabs(Tab("ab" * 20, id="ascii"), Tab("节点" * 20, id="wide"), id="row")


def _grapheme_starts(tab: Tab) -> list[int]:
    """Where each grapheme of *tab*'s label starts, in the tab strip's content cells."""
    padding = tab.styles.padding.left
    edges = layout_grapheme_edges(tab.label.plain)
    starts = [padding + start for start, _ in edges]
    starts.append(padding + edges[-1][1] if edges else padding)
    return starts


def _rendered_strip(app: App, strip: Widget) -> str:
    """The cells the compositor paints for the strip on the tab row."""
    row = app.screen._compositor.render_strips()[strip.region.y]
    return row.crop(strip.region.x, strip.region.right).text


def _has_orphaned_emoji(text: str) -> bool:
    rest = text.replace(_EMOJI, "")
    return "\u200d" in rest or "👩" in rest or "💻" in rest


async def _page_with(pilot, mark: TabOverflowMark, strip: Widget) -> int:
    """Click *mark* and return how far the strip moved (positive towards the right)."""
    before = round(strip.scroll_x)
    await click_when_settled(pilot, mark)
    await wait_for(
        lambda: round(strip.scroll_x) != before and screen_is_settled(pilot.app, pilot.app.screen),
        pilot=pilot,
        description=f"the {mark.direction} mark pages the strip",
    )
    return round(strip.scroll_x) - before


async def test_paging_a_label_wider_than_the_strip_steps_whole_graphemes() -> None:
    """A first click moves a page, and every page starts on a grapheme boundary, both ways."""
    async with _LongLabelApp().run_test(size=(30, 8)) as pilot:
        app = pilot.app
        row = app.query_one("#row", OverflowTabs)
        tab = row.get_tab("long")
        assert tab is not None
        strip = row.query_one("#tabs-scroll")
        left = next(mark for mark in row.query(TabOverflowMark) if mark.direction == "left")
        right = next(mark for mark in row.query(TabOverflowMark) if mark.direction == "right")
        starts = _grapheme_starts(tab)
        await wait_for(
            lambda: right.shown and not left.shown and strip.scroll_x == 0 and screen_is_settled(app, app.screen),
            pilot=pilot,
            description="the long label overflows to the right",
        )

        for _ in range(50):
            if not right.shown:
                break
            before = round(strip.scroll_x)
            view = strip.content_region.width
            remaining = round(strip.max_scroll_x) - before
            moved = await _page_with(pilot, right, strip)
            after = round(strip.scroll_x)
            assert after in starts, f"a page starts inside a grapheme at {after} ({starts})"
            assert moved >= min(view, remaining) - 3, f"the first page moved only {moved} cells of {view}"
            assert not _has_orphaned_emoji(_rendered_strip(app, strip)), _rendered_strip(app, strip)
        assert not right.shown, "paging right reaches the end"

        view = strip.content_region.width
        assert round(strip.scroll_x) + view >= starts[-1], "the last page keeps the label's end whole"
        assert _rendered_strip(app, strip).rstrip().endswith("a"), "the label's last grapheme is painted whole"

        for _ in range(50):
            if not left.shown:
                break
            view = strip.content_region.width
            before = round(strip.scroll_x)
            moved = await _page_with(pilot, left, strip)
            after = round(strip.scroll_x)
            assert after == 0 or after in starts, f"a page back starts inside a grapheme at {after} ({starts})"
            assert -moved >= min(view, before) - 3, f"a page back moved only {-moved} cells of {view}"
            assert not _has_orphaned_emoji(_rendered_strip(app, strip)), _rendered_strip(app, strip)
        assert strip.scroll_x == 0, "paging left reaches the start"
        assert not left.shown


class _MixedStripApp(App):
    """A tab row as wide as the test terminal, holding *labels* in order."""

    CSS = """
    #row-box { height: 3; }
    """

    def __init__(self, labels: tuple[str, ...]) -> None:
        super().__init__()
        self._labels = labels

    def compose(self) -> ComposeResult:
        with Container(id="row-box"):
            yield OverflowTabs(*(Tab(label, id=f"tab-{index}") for index, label in enumerate(self._labels)), id="row")


def _shown_graphemes(tabs: Tabs, strip: Widget) -> set[tuple[int, int]]:
    """Which label graphemes, as (tab, grapheme) indexes, the strip shows whole."""
    view = strip.content_region
    shown: set[tuple[int, int]] = set()
    for tab_index, tab in enumerate(tabs.query(Tab).results(Tab)):
        if not tab.display:
            continue
        x = tab.content_region.x
        for grapheme_index, (start, end) in enumerate(layout_grapheme_edges(tab.label.plain)):
            if view.x <= x + start and x + end <= view.right:
                shown.add((tab_index, grapheme_index))
    return shown


def _every_grapheme(tabs: Tabs) -> set[tuple[int, int]]:
    return {
        (tab_index, grapheme_index)
        for tab_index, tab in enumerate(tabs.query(Tab).results(Tab))
        if tab.display
        for grapheme_index in range(len(layout_grapheme_edges(tab.label.plain)))
    }


def _left_edge_cuts_a_grapheme(tabs: Tabs, strip: Widget, page: int) -> bool:
    """Whether the strip's left edge falls inside a label wider than a page, off a grapheme start."""
    view_x = strip.content_region.x
    for tab in tabs.query(Tab).results(Tab):
        region = tab.content_region
        if not tab.display or not region.x <= view_x < region.right or region.width <= page:
            continue
        offset = view_x - region.x
        edges = [start for start, _ in layout_grapheme_edges(tab.label.plain)]
        return offset not in edges
    return False


async def _assert_pages_are_whole(
    pilot,
    row: Tabs,
    strip: Widget,
    mark: TabOverflowMark,
    seen: set[tuple[int, int]],
    *,
    boundaries: bool = True,
) -> set[tuple[int, int]]:
    """Click *mark* until it disappears: every click moves, no wide label starts mid-grapheme.

    A grapheme cut by the right edge is Textual's own crop (plain ``Tabs`` paints
    the same partial glyph), so only the left edge is asserted.
    """
    tabs = row
    page = strip.content_region.width - 2
    for _ in range(80):
        seen |= _shown_graphemes(tabs, strip)
        if not mark.shown:
            return seen
        await _page_with(pilot, mark, strip)
        if boundaries:
            assert not _left_edge_cuts_a_grapheme(tabs, strip, page), "a page starts inside a grapheme"
    raise AssertionError(f"the {mark.direction} mark never went away")


_LONG_LABELS: tuple[str, ...] = (_LONG_LABEL, "one", "two")
_SHORT_THEN_LONG_LABELS: tuple[str, ...] = ("one", "two", _LONG_LABEL)
_CHINESE_LONG_LABELS: tuple[str, ...] = ("中文", _LONG_LABEL[:30], "中文")
_FLAG_LABELS: tuple[str, ...] = ("one", "🇨🇳a🇯🇵" * 6, "two")
_EMOJI_LABELS: tuple[str, ...] = ("one", "a🚀b🫠" * 6, "two")
_EMOJI_PRESENTATION_LABELS: tuple[str, ...] = ("one", "a✈\ufe0fb❤\ufe0f" * 6, "two")
_SOFT_HYPHEN_LABELS: tuple[str, ...] = ("one", "中\u00ada\u00ad" * 10, "two")
_COMBINING_LABELS: tuple[str, ...] = ("one", "中\u0301a\u0308" * 10, "two")


@pytest.mark.parametrize(
    ("labels", "width"),
    [
        (_LONG_LABELS, 25),
        (_SHORT_THEN_LONG_LABELS, 26),
        (_CHINESE_LONG_LABELS, 25),
        (_FLAG_LABELS, 16),
        (_EMOJI_LABELS, 16),
        (_EMOJI_PRESENTATION_LABELS, 16),
        (_SOFT_HYPHEN_LABELS, 16),
        (_COMBINING_LABELS, 16),
    ],
    ids=[
        "long-then-short",
        "short-then-long",
        "chinese-emoji",
        "flags",
        "emoji",
        "emoji-presentation",
        "soft-hyphen",
        "combining",
    ],
)
async def test_paging_a_mixed_strip_moves_on_and_skips_no_grapheme(labels: tuple[str, ...], width: int) -> None:
    """Every click moves; paging out and back shows every grapheme whole and reaches both ends."""
    async with _MixedStripApp(labels).run_test(size=(width, 8)) as pilot:
        app = pilot.app
        row = app.query_one("#row", OverflowTabs)
        strip = row.query_one("#tabs-scroll")
        right = next(mark for mark in row.query(TabOverflowMark) if mark.direction == "right")
        left = next(mark for mark in row.query(TabOverflowMark) if mark.direction == "left")
        await wait_for(
            lambda: right.shown and not left.shown and strip.scroll_x == 0 and screen_is_settled(app, app.screen),
            pilot=pilot,
            description="the labels overflow to the right",
        )

        seen = await _assert_pages_are_whole(pilot, row, strip, right, set())
        assert seen == _every_grapheme(row), "paging right skipped a grapheme"
        last = [tab for tab in row.query(Tab).results(Tab) if tab.display][-1]
        assert last.content_region.right <= strip.content_region.right, "the last label ends whole"
        assert not right.shown and left.shown

        seen = await _assert_pages_are_whole(pilot, row, strip, left, set())
        assert seen == _every_grapheme(row), "paging left skipped a grapheme"
        assert strip.scroll_x == 0
        assert not left.shown and right.shown


@pytest.mark.parametrize("width", [5, 6], ids=["odd", "even"])
async def test_a_tight_strip_pages_without_a_dead_click_or_a_missing_grapheme(width: int) -> None:
    """Without padding the last page cannot always start on a boundary: reaching the end still wins."""
    async with _MixedStripApp((_LONG_LABEL, "one", _LONG_LABEL[:18])).run_test(size=(width, 8)) as pilot:
        app = pilot.app
        row = app.query_one("#row", OverflowTabs)
        strip = row.query_one("#tabs-scroll")
        right = next(mark for mark in row.query(TabOverflowMark) if mark.direction == "right")
        left = next(mark for mark in row.query(TabOverflowMark) if mark.direction == "left")
        await wait_for(
            lambda: (
                row.has_class("-tight")
                and right.shown
                and not left.shown
                and strip.scroll_x == 0
                and screen_is_settled(app, app.screen)
            ),
            pilot=pilot,
            description="the strip drops its padding and overflows",
        )

        seen = await _assert_pages_are_whole(pilot, row, strip, right, set(), boundaries=False)
        assert seen == _every_grapheme(row), "paging right skipped a grapheme"
        last = [tab for tab in row.query(Tab).results(Tab) if tab.display][-1]
        assert last.content_region.right <= strip.content_region.right, "the last label ends whole"

        seen = await _assert_pages_are_whole(pilot, row, strip, left, set(), boundaries=False)
        assert seen == _every_grapheme(row), "paging left skipped a grapheme"
        assert strip.scroll_x == 0


async def test_a_single_frame_of_wheel_steps_moves_the_strip_by_every_step() -> None:
    """Each wheel step reads the position the previous one landed on, not a stale target."""
    async with _LargeStripApp().run_test(size=(60, 12)) as pilot:
        row = pilot.app.query_one("#row", OverflowTabs)
        strip = row.query_one("#tabs-scroll")
        await wait_for(
            lambda: strip.max_scroll_x > 0 and any(mark.shown for mark in row.query(TabOverflowMark)),
            pilot=pilot,
            description="the row overflows",
        )
        strip.scroll_to(x=0, animate=False, force=True)
        await wait_for(lambda: strip.scroll_x == 0 and screen_is_settled(pilot.app, pilot.app.screen), pilot=pilot)

        for _ in range(4):
            pilot.app.post_message(wheel_step(MouseScrollDown, row))
        await wait_for(lambda: strip.scroll_x >= 16, pilot=pilot, description="four wheel steps moved the strip")
        assert strip.scroll_x == 16, "the four steps queued in one frame moved the strip 16 cells"


async def test_a_scroll_does_not_walk_every_tab(monkeypatch: pytest.MonkeyPatch) -> None:
    """An offscreen selection does not turn every scroll frame into a full map or tab walk."""
    import sys

    from textual._compositor import Compositor
    from textual._node_list import NodeList

    from chrys.app.tui.widgets import tab_overflow

    async with _LargeStripApp().run_test(size=(60, 12)) as pilot:
        app = pilot.app
        row = app.query_one("#row", OverflowTabs)
        strip = row.query_one("#tabs-scroll")
        await wait_for(lambda: strip.max_scroll_x > 100 and screen_is_settled(app, app.screen), pilot=pilot)
        row.post_message(wheel_step(MouseScrollRight, row))
        await wait_for(lambda: strip.scroll_x > 0 and screen_is_settled(app, app.screen), pilot=pilot)
        row.active = "t100"
        await _wait_strip(pilot)
        active = row.active_tab
        assert active is not None
        strip.scroll_to(x=strip.max_scroll_x, animate=False, force=True, immediate=True)
        underline = row.query_one(Underline)
        bounds = active.virtual_region.shrink(active.styles.gutter).column_span
        await wait_for(
            lambda: (
                screen_is_settled(app, app.screen)
                and (underline.highlight_start, underline.highlight_end) == bounds
                and not app.animator.is_being_animated(underline, "highlight_start")
                and not app.animator.is_being_animated(underline, "highlight_end")
            ),
            pilot=pilot,
        )
        assert not strip.content_region.overlaps(active.region)
        tab_list = row.query_one("#tabs-list")
        walks: list[str] = []
        rebuilds: list[int] = []
        query, query_one, iterate = Tabs.query, Tabs.query_one, NodeList.__iter__
        full_map = Compositor.full_map.fget
        assert full_map is not None

        class Placements(list[WidgetPlacement]):
            """The strip's layout result, counting what the marks read beyond single entries."""

            def __iter__(self) -> Iterator[WidgetPlacement]:
                if sys._getframe(1).f_globals["__name__"] == tab_overflow.__name__:
                    walks.append("placements")
                return super().__iter__()

            def __getitem__(self, index):
                if isinstance(index, slice) and sys._getframe(1).f_globals["__name__"] == tab_overflow.__name__:
                    walks.append("slice")
                return super().__getitem__(index)

        arrangement = tab_list.arrange(tab_list.container_size)
        arrangement.placements = Placements(arrangement.placements)

        def count_query(self: Tabs, selector: str | type[Widget]):
            if selector is Tab or (isinstance(selector, str) and "Tab" in selector):
                walks.append("query")
            return query(self, selector)

        def count_one(self: Tabs, selector: str | type[Widget], expect_type: type[Widget] | None = None):
            if selector is Tab or (isinstance(selector, str) and "Tab" in selector):
                walks.append("query_one")
            return query_one(self, selector, expect_type)

        def count_iter(self: NodeList):
            if self is tab_list._nodes and sys._getframe(1).f_globals["__name__"] == tab_overflow.__name__:
                walks.append("children")
            return iterate(self)

        def count_map(self: Compositor):
            if self._full_map_invalidated:
                rebuilds.append(1)
            return full_map(self)

        monkeypatch.setattr(Tabs, "query", count_query)
        monkeypatch.setattr(Tabs, "query_one", count_one)
        monkeypatch.setattr(NodeList, "__iter__", count_iter)
        monkeypatch.setattr(Compositor, "full_map", property(count_map))
        end = round(strip.max_scroll_x)
        for position in (0, 8, end, end - 8) * 5:
            strip.scroll_to(x=position, animate=False, force=True, immediate=True)
            await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        assert not walks
        # Textual measures a mark that becomes visible at an end; between the ends nothing changes.
        strip.scroll_to(x=end // 2, animate=False, force=True, immediate=True)
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        rebuilds.clear()
        for position in (8, 16, 24, 32) * 5:
            strip.scroll_to(x=position, animate=False, force=True, immediate=True)
            await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        assert not walks and not rebuilds, (len(walks), len(rebuilds))
        assert tab_list.arrange(tab_list.container_size) is arrangement, "the counted result is the one in use"


async def test_paging_reads_a_relabelled_label_that_keeps_its_cells() -> None:
    """A relabel of the same cell width moves grapheme boundaries without moving the layout."""
    async with _RenameStripApp().run_test(size=(30, 8)) as pilot:
        app = pilot.app
        row = app.query_one("#row", OverflowTabs)
        tab = row.get_tab("long")
        assert tab is not None
        strip = row.query_one("#tabs-scroll")
        right = next(mark for mark in row.query(TabOverflowMark) if mark.direction == "right")
        await wait_for(lambda: right.shown and strip.scroll_x == 0, pilot=pilot, description="the label overflows")

        # The same 40 cells, now as wide graphemes on every other cell.
        tab.label = "节点" * 20
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        starts = _grapheme_starts(tab)
        await _page_with(pilot, right, strip)
        assert round(strip.scroll_x) in starts, "the page landed on the old label's grapheme boundaries"


async def test_paging_reads_a_tab_shown_in_place_of_an_equal_width_tab() -> None:
    """Swapping equal-width tabs changes no size, so the page must read the tab that is shown now."""
    async with _SwapStripApp().run_test(size=(30, 8)) as pilot:
        app = pilot.app
        row = app.query_one("#row", OverflowTabs)
        wide = row.get_tab("wide")
        ascii_tab = row.get_tab("ascii")
        assert wide is not None and ascii_tab is not None
        strip = row.query_one("#tabs-scroll")
        row.hide("wide")
        await wait_for(
            lambda: not wide.display and ascii_tab.display and screen_is_settled(app, app.screen),
            pilot=pilot,
            description="one equal-width tab is hidden",
        )
        row.hide("ascii")
        row.show("wide")
        row.active = "wide"
        await wait_for(
            lambda: wide.display and not ascii_tab.display and screen_is_settled(app, app.screen),
            pilot=pilot,
            description="the equal-width labels swapped",
        )
        strip.scroll_to(x=0, animate=False, force=True)
        await wait_for(lambda: strip.scroll_x == 0 and screen_is_settled(app, app.screen), pilot=pilot)
        right = next(mark for mark in row.query(TabOverflowMark) if mark.direction == "right")
        assert right.shown
        starts = _grapheme_starts(wide)
        await _page_with(pilot, right, strip)
        assert round(strip.scroll_x) in starts, "the page landed on the hidden label's grapheme boundaries"


class _ChangingStripApp(App):
    CSS = "#row-box { width: 24; height: 3; }"

    def __init__(self, selected: int = 0, *, width: int = 24, shown: bool = True) -> None:
        super().__init__()
        self.selected, self.width, self.shown = selected, width, shown

    def compose(self) -> ComposeResult:
        with Container(id="row-box") as box:
            box.styles.width = self.width
            box.display = self.shown
            yield OverflowTabs(
                *(
                    Tab(label, id=f"t{i}")
                    for i, label in enumerate(
                        ("aaaaaaaaaaaa", "z", "sixsix", "seven77", "eight888", "nine9999", "ten00000", "short", "last")
                    )
                ),
                active=f"t{self.selected}",
                id="row",
            )
        yield Static("body", id="body")


def _selection_is_visible(row: Tabs) -> bool:
    active = row.active_tab
    if active is None:
        return False
    view = row.query_one("#tabs-scroll").content_region
    return view.contains_region(active.region) if active.region.width <= view.width else view.overlaps(active.region)


async def _wait_strip(pilot: Pilot) -> None:
    app = pilot.app
    strip = app.screen_stack[0].query_one("#tabs-scroll")
    await wait_for(
        # Covered screens too: a strip under a dialog is laid out as well.
        lambda: (
            all(screen_is_settled(app, screen) for screen in app.screen_stack)
            and not app.animator.is_being_animated(strip, "scroll_x")
        ),
        pilot=pilot,
    )


@pytest.mark.parametrize(("place", "marks"), [(0, 1), (1, 2), (2, 1)], ids=["first", "middle", "last"])
async def test_the_selection_is_whole_at_every_length_its_marks_leave_room_for(place: int, marks: int) -> None:
    width = 10
    async with _MixedStripApp(("x" * width,) * 3).run_test(size=(width, 10)) as pilot:
        app = pilot.app
        row = app.query_one(OverflowTabs)
        strip = row.query_one("#tabs-scroll")
        tab = row.query_one(f"#tab-{place}", Tab)

        async def select(index: int) -> None:
            row.active = f"tab-{index}"
            await _wait_strip(pilot)

        async def wait_whole(length: int, how: str) -> None:
            await wait_for(
                lambda: (
                    screen_is_settled(app, app.screen)
                    and not app.animator.is_being_animated(strip, "scroll_x")
                    and tab.region.shrink(tab.styles.padding).width == length
                    and tab.region.shrink(tab.styles.padding) in strip.region
                ),
                pilot=pilot,
                description=f"a {length}-cell label is whole after {how}",
            )

        for length in range(1, width - marks * MARK_CELLS + 1):
            await select(place)
            tab.label = "a" * length
            await wait_whole(length, "it changed")
            await select((place + 1) % 3)
            row.active = f"tab-{place}"
            await wait_whole(length, "it was selected")


@pytest.mark.parametrize(
    ("change", "selected"),
    [
        ("rename", 0),
        ("equal_total", 4),
        ("equal_width", 8),
        ("add", 4),
        ("remove", 8),
        ("visibility", 4),
        ("reshow", 8),
        ("width", 8),
        ("gutter", 4),
        ("tight", 4),
        ("replace", 4),
    ],
)
async def test_changes_reveal_the_selection_and_later_manual_scrolling_wins(change: str, selected: int) -> None:
    async with _ChangingStripApp(selected).run_test(size=(80, 14)) as pilot:
        app = pilot.app
        row = app.query_one("#row", OverflowTabs)
        strip = row.query_one("#tabs-scroll")
        await _wait_strip(pilot)
        strip.scroll_to(x=strip.max_scroll_x if selected == 0 else 0, animate=False, force=True, immediate=True)
        await _wait_strip(pilot)
        a, b = row.get_tab("t0"), row.get_tab("t1")
        assert a is not None and b is not None
        if change == "rename":
            a.label = "changed first label"
        elif change == "equal_total":
            a.label, b.label = b.label.plain, a.label.plain
        elif change == "equal_width":
            a.label = "b" * a.label.cell_length
        elif change == "add":
            await row.add_tab(Tab("new", id="new"), before="t0")
        elif change == "remove":
            await row.remove_tab("t1")
        elif change == "replace":
            await row.remove_tab("t1")
            await row.add_tab(Tab("replacement", id="t1"), after="t0")
        elif change == "visibility":
            row.hide("t1")
        elif change == "width":
            app.query_one("#row-box").styles.width = 17
        elif change == "gutter":
            row.styles.padding = (0, 3)
        elif change == "tight":
            app.query_one("#row-box").styles.width = 4
        elif change == "reshow":
            app.query_one("#row-box").display = False
            await _wait_strip(pilot)
            app.query_one("#row-box").display = True
        await _wait_strip(pilot)
        assert _selection_is_visible(row)
        before = strip.scroll_x
        event = MouseScrollRight if before < strip.max_scroll_x - 4 else MouseScrollLeft
        row.post_message(wheel_step(event, row))
        await wait_for(lambda: strip.scroll_x != before, pilot=pilot)
        await _wait_strip(pilot)
        position = strip.scroll_x
        app.query_one("#body", Static).update("unrelated\nbody\nlayout")
        await _wait_strip(pilot)
        assert strip.scroll_x == position


@pytest.mark.parametrize("gesture", ["wheel", "page"])
async def test_input_waits_for_layout_once_and_keeps_its_order(gesture: str) -> None:
    async with _ChangingStripApp().run_test(size=(80, 14)) as pilot:
        app = pilot.app
        row = app.query_one("#row", OverflowTabs)
        strip = row.query_one("#tabs-scroll")
        await _wait_strip(pilot)
        for tab in row.query(Tab):
            tab.label = "abcdefgh"
        await _wait_strip(pilot)
        tab = row.get_tab("t8")
        assert tab is not None
        tab.label = "ABCDEFGH"
        if gesture == "wheel":
            for event in (MouseScrollLeft, MouseScrollRight, MouseScrollRight):
                row.post_message(wheel_step(event, row))
            expected = 8
        else:
            right = next(m for m in row.query(TabOverflowMark) if m.direction == "right")
            row.post_message(TabOverflowMark.Pressed(right))
            row.post_message(wheel_step(MouseScrollLeft, row))
            expected = 16
        await _wait_strip(pilot)
        assert strip.scroll_x == expected


@pytest.mark.parametrize(
    ("direction", "labels", "exact_id"),
    [
        ("left", ("before", "x" * 28, "after " * 3), "tab-1"),
        ("right", ("before", "x" * 28, "after " * 3), "tab-1"),
        # A tab at either end leaves one mark.
        ("left", ("x" * 29, "after " * 3), "tab-0"),
        ("right", ("before", "x" * 29), "tab-1"),
    ],
    ids=["left-middle", "right-middle", "left-first", "right-last"],
)
async def test_one_click_shows_a_whole_label_that_exactly_fits_beside_the_marks(
    direction: str, labels: tuple[str, ...], exact_id: str
) -> None:
    async with _MixedStripApp(labels).run_test(size=(30, 8)) as pilot:
        app = pilot.app
        row = app.query_one("#row", OverflowTabs)
        strip = row.query_one("#tabs-scroll")
        await wait_for(lambda: strip.max_scroll_x > 0 and screen_is_settled(app, app.screen), pilot=pilot)
        if direction == "left":
            strip.scroll_to(x=strip.max_scroll_x, animate=False, force=True, immediate=True)
            await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        await _page_with(pilot, next(m for m in row.query(TabOverflowMark) if m.direction == direction), strip)
        exact = row.get_tab(exact_id)
        assert exact is not None
        assert strip.content_region.contains_region(exact.content_region)


async def test_paging_left_to_a_whole_label_starts_on_a_grapheme_of_the_label_before_it() -> None:
    labels = ("中" * 5, "abc", "end" * 6)
    async with _MixedStripApp(labels).run_test(size=(13, 8)) as pilot:
        app = pilot.app
        row = app.query_one("#row", OverflowTabs)
        strip = row.query_one("#tabs-scroll")
        tab = row.get_tab("tab-0")
        assert tab is not None
        await wait_for(lambda: strip.max_scroll_x > 0 and screen_is_settled(app, app.screen), pilot=pilot)
        right, left = (next(m for m in row.query(TabOverflowMark) if m.direction == side) for side in ("right", "left"))
        while right.shown:
            await _page_with(pilot, right, strip)
        while left.shown:
            await _page_with(pilot, left, strip)
            position = round(strip.scroll_x)
            assert position >= _grapheme_starts(tab)[-1] or position in {0, *_grapheme_starts(tab)}


async def test_paging_right_after_a_wheel_step_shows_more_of_a_label_wider_than_a_page() -> None:
    """Only padding is left before the long label: aligning it would spend the click on a blank cell."""
    async with _MixedStripApp(("abc", "中文" * 35, "end")).run_test(size=(70, 8)) as pilot:
        app = pilot.app
        row = app.query_one("#row", OverflowTabs)
        strip = row.query_one("#tabs-scroll")
        right = next(m for m in row.query(TabOverflowMark) if m.direction == "right")
        await wait_for(lambda: right.shown and screen_is_settled(app, app.screen), pilot=pilot)
        await _scroll(pilot, row, MouseScrollDown, strip)
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        before = _shown_graphemes(row, strip)
        await _page_with(pilot, right, strip)
        assert _shown_graphemes(row, strip) - before


async def test_two_presses_in_one_frame_page_as_far_as_two_clicks_apart() -> None:
    """The second page is measured in the viewport the mark shown by the first one leaves."""
    async with _MixedStripApp(("x" * 2, "y" * 30, "z" * 28)).run_test(size=(20, 8)) as pilot:
        app = pilot.app
        row = app.query_one("#row", OverflowTabs)
        strip = row.query_one("#tabs-scroll")
        right = next(m for m in row.query(TabOverflowMark) if m.direction == "right")
        await wait_for(lambda: right.shown and screen_is_settled(app, app.screen), pilot=pilot)
        for _ in range(2):
            await _page_with(pilot, right, strip)
        apart = strip.scroll_x
        strip.scroll_to(x=0, animate=False, force=True, immediate=True)
        await wait_for(lambda: strip.scroll_x == 0 and screen_is_settled(app, app.screen), pilot=pilot)
        for _ in range(2):
            row.post_message(TabOverflowMark.Pressed(right))
        await wait_for(lambda: strip.scroll_x > 0 and screen_is_settled(app, app.screen), pilot=pilot)
        assert strip.scroll_x == apart


@pytest.mark.parametrize("change", ["animation-ends", "tabs-hidden"])
async def test_a_strip_under_a_dialog_marks_what_its_row_shows(change: str, monkeypatch: pytest.MonkeyPatch) -> None:
    """A dialog opens over a running animation, or hides tabs of the row behind it: no arrow may be left over."""
    async with _ChangingStripApp().run_test(size=(80, 14)) as pilot:
        app = pilot.app
        underlay = app.screen
        row = app.query_one("#row", OverflowTabs)
        strip = row.query_one("#tabs-scroll")
        await _wait_strip(pilot)
        strip.scroll_to(x=0, animate=False, force=True, immediate=True)
        await _wait_strip(pilot)
        assert {mark.direction for mark in row.query(TabOverflowMark) if mark.shown} == {"right"}
        await _cover(pilot, ModalScreen())
        if change == "animation-ends":
            layouts: list[bool] = []
            refresh_layout = underlay._refresh_layout

            def counted(size: Size | None = None, scroll: bool = False) -> None:
                layouts.append(scroll)
                refresh_layout(size, scroll)

            monkeypatch.setattr(underlay, "_refresh_layout", counted)
            strip.scroll_to(x=strip.max_scroll_x, force=True, duration=0.05)
            await wait_for(
                lambda: {mark.direction for mark in row.query(TabOverflowMark) if mark.shown} == {"left"},
                pilot=pilot,
            )
            assert all(layouts)
        else:
            for tab in list(row.query("Tab"))[1:]:
                tab.display = False
            await wait_for(lambda: not any(mark.shown for mark in row.query(TabOverflowMark)), pilot=pilot)
        shown = [mark.shown for mark in row.query(TabOverflowMark)]
        await app.pop_screen()
        await _wait_strip(pilot)
        assert [mark.shown for mark in row.query(TabOverflowMark)] == shown


@pytest.mark.parametrize("order", ["covered-first", "selected-first", "new-tab"])
async def test_a_selection_made_behind_a_dialog_is_followed_before_it_closes(order: str) -> None:
    """The row around a dialog is in sight, so the selection behind it must not wait for the dialog to close."""
    async with _ChangingStripApp().run_test(size=(80, 14)) as pilot:
        app = pilot.app
        row = app.query_one("#row", OverflowTabs)
        strip = row.query_one("#tabs-scroll")
        await _wait_strip(pilot)
        strip.scroll_to(x=0, animate=False, force=True, immediate=True)
        await _wait_strip(pilot)
        target = "t8"
        if order == "selected-first":
            # No await up to the push: the selection is queued and has not scrolled when it is covered.
            row.active = target
            covering = app.push_screen(cover := ModalScreen())
            assert app.screen is cover
            await covering
        else:
            cover = ModalScreen()
            await _cover(pilot, cover)
            if order == "new-tab":
                target = "late"
                await row.add_tab(Tab("added while covered", id=target))
            row.active = target
        await wait_for(
            lambda: _selection_is_visible(row) and not app.animator.is_being_animated(strip, "scroll_x"), pilot=pilot
        )
        assert app.screen is cover and row.active == target
        position = strip.scroll_x
        await app.pop_screen()
        await _wait_strip(pilot)
        assert strip.scroll_x == position


@pytest.mark.parametrize("cover_type", [Screen, ModalScreen], ids=["full-screen", "modal"])
async def test_a_covered_strip_quiesces_discards_input_and_keeps_its_selection_in_view(
    cover_type: type[Screen],
) -> None:
    async with _ChangingStripApp().run_test(size=(80, 14)) as pilot:
        app = pilot.app
        underlay = app.screen
        row = app.query_one("#row", OverflowTabs)
        strip = row.query_one("#tabs-scroll")
        await _wait_strip(pilot)
        cover = cover_type()
        await app.push_screen(cover)
        await wait_for(lambda: app.screen is cover and screen_is_settled(app, cover), pilot=pilot)
        tab = row.get_tab("t1")
        assert tab is not None
        tab.label = "renamed while covered"
        row.active = "t8"
        left = next(m for m in row.query(TabOverflowMark) if m.direction == "left")
        # Handled here: a posted message could wait until the dialog has closed and run as a normal click.
        row.on_tab_overflow_mark_pressed(TabOverflowMark.Pressed(left))
        row.on_mouse_scroll_left(wheel_step(MouseScrollLeft, row))
        await wait_for(
            lambda: (
                screen_is_settled(app, cover)
                and screen_is_settled(app, underlay)
                and not app.animator.is_being_animated(strip, "scroll_x")
            ),
            pilot=pilot,
            description="covered input and selection leave no self-rescheduling work",
        )
        assert app.screen is cover and _selection_is_visible(row)
        await app.pop_screen()
        await wait_for(
            lambda: app.screen is underlay and _selection_is_visible(row) and screen_is_settled(app, underlay),
            pilot=pilot,
        )
        assert strip.scroll_x == strip.max_scroll_x


@pytest.mark.parametrize("park", ["hidden", "zero"])
async def test_an_unlaid_out_strip_drops_input_and_centers_when_it_appears(park: str) -> None:
    async with _ChangingStripApp(width=0 if park == "zero" else 24, shown=park != "hidden").run_test(
        size=(80, 14)
    ) as pilot:
        app = pilot.app
        row = app.query_one("#row", OverflowTabs)
        box = app.query_one("#row-box")
        row.active = "t8"
        left = next(m for m in row.query(TabOverflowMark) if m.direction == "left")
        row.post_message(TabOverflowMark.Pressed(left))
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        box.styles.width = 24
        box.display = True
        await _wait_strip(pilot)
        assert _selection_is_visible(row)


async def test_exiting_with_input_pending_on_a_layout_raises_nothing() -> None:
    async with _ChangingStripApp().run_test(size=(80, 14)) as pilot:
        app = pilot.app
        row = app.query_one("#row", OverflowTabs)
        await _wait_strip(pilot)
        app.query_one("#row-box").styles.width = 4
        right = next(m for m in row.query(TabOverflowMark) if m.direction == "right")
        row.post_message(TabOverflowMark.Pressed(right))
        app.exit()


async def test_a_wheel_can_interrupt_the_native_selection_animation() -> None:
    async with _ChangingStripApp().run_test(size=(80, 14)) as pilot:
        app = pilot.app
        row = app.query_one("#row", OverflowTabs)
        strip = row.query_one("#tabs-scroll")
        await _wait_strip(pilot)
        row.active = "t8"
        await wait_for(lambda: app.animator.is_being_animated(strip, "scroll_x"), pilot=pilot)
        target = strip.scroll_target_x
        row.post_message(wheel_step(MouseScrollLeft, row))
        await _wait_strip(pilot)
        assert strip.scroll_x < target
        position = strip.scroll_x
        app.query_one("#body", Static).update("unrelated\nlayout")
        await _wait_strip(pilot)
        assert strip.scroll_x == position


@pytest.mark.parametrize("change", ["rename", "add", "hide-active"])
async def test_a_selection_made_with_a_label_change_uses_native_animation(
    change: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    async with _ChangingStripApp().run_test(size=(80, 14)) as pilot:
        app = pilot.app
        row = app.query_one("#row", OverflowTabs)
        strip = row.query_one("#tabs-scroll")
        await _wait_strip(pilot)
        animate = create_autospec(strip.animate, side_effect=strip.animate)
        monkeypatch.setattr(strip, "animate", animate)
        pending = None
        if change == "rename":
            tab = row.get_tab("t1")
            assert tab is not None
            tab.label = "CHANGED LABEL"
        elif change == "add":
            pending = row.add_tab(Tab("NEW TAB", id="new"), before="t0")
        else:
            row.hide("t0")
        row.active = "t8"
        if pending is not None:
            await pending
        await _wait_strip(pilot)
        assert _selection_is_visible(row)
        assert any(call.args[0] == "scroll_x" for call in animate.call_args_list)


@pytest.mark.parametrize(
    ("labels", "width", "selected"),
    [
        (("a" * 28, "SELECTED", "z", "end"), 24, 1),
        (("aaaaa", "bbbbb", "ccccc"), 20, 2),
        (("中文",), 5, 0),
    ],
)
async def test_the_initial_selection_is_visible_at_a_mark_width_boundary(
    labels: tuple[str, ...], width: int, selected: int
) -> None:
    class InitialApp(App):
        def compose(self) -> ComposeResult:
            with Container() as box:
                box.styles.width = width
                box.styles.height = 3
                yield OverflowTabs(
                    *(Tab(label, id=f"t{i}") for i, label in enumerate(labels)), active=f"t{selected}", id="row"
                )

    async with InitialApp().run_test(size=(50, 10)) as pilot:
        await _wait_strip(pilot)
        row = pilot.app.query_one("#row", OverflowTabs)
        strip = row.query_one("#tabs-scroll")
        assert _selection_is_visible(row)
        assert 0 <= strip.scroll_x <= strip.max_scroll_x


async def test_answering_a_question_reveals_its_tab_even_when_the_label_width_stays_equal() -> None:
    from chrys.app.tui.widgets import AskUserTabbedContent
    from chrys.foundation.models.ask_user import AskUserOption, AskUserQuestion
    from tests.app.tui.widgets.test_ask_user_prompt import _options, _PromptApp

    class NarrowPrompt(_PromptApp):
        CSS = "AskUserPrompt { width: 20; height: 20; }"

    questions = (
        AskUserQuestion("Choose many?", "Many", (AskUserOption("One"), AskUserOption("Two")), multi_select=True),
        AskUserQuestion("Which?", "Targets"),
        AskUserQuestion("Plan?", "Rollout"),
    )
    async with NarrowPrompt(questions).run_test(size=(100, 35)) as pilot:
        app = pilot.app
        tabbed = app.query_one(AskUserTabbedContent)
        row = tabbed.query_one(Tabs)
        await _wait_strip(pilot)
        right = next(mark for mark in tabbed.query(TabOverflowMark) if mark.direction == "right")
        await click_when_settled(pilot, right)
        await _wait_strip(pilot)
        assert not _selection_is_visible(row)
        widths = tuple(tab.outer_size.width for tab in row.query(Tab))
        _options(app, 0).focus_option(0)
        await pilot.press("space")
        await _wait_strip(pilot)
        active = row.active_tab
        assert active is not None and active.label.plain.startswith("☑")
        assert tuple(tab.outer_size.width for tab in row.query(Tab)) == widths
        assert _selection_is_visible(row)


async def test_a_selection_changed_by_a_layout_subscriber_waits_for_its_new_tabs() -> None:
    async with _ChangingStripApp().run_test(size=(80, 14)) as pilot:
        app = pilot.app
        row = app.query_one("#row", OverflowTabs)
        await _wait_strip(pilot)
        mounts = []

        def change_once(_screen: Screen) -> None:
            if not mounts:
                mounts.append(row.add_tab(Tab("NEW TAB", id="new"), before="t0"))
                row.active = "t8"

        app.screen.screen_layout_refresh_signal.subscribe(app.screen, change_once, immediate=True)
        try:
            app.query_one("#body", Static).update("trigger\na real layout")
            await wait_for(lambda: bool(mounts), pilot=pilot)
            await mounts[0]
            await _wait_strip(pilot)
            assert _selection_is_visible(row)
        finally:
            app.screen.screen_layout_refresh_signal.unsubscribe(app.screen)


class _ScrolledStripApp(_ChangingStripApp):
    CSS = "#scroll { height: 1fr; } #row-box { width: 24; height: 3; } #below { height: 60; }"

    def compose(self) -> ComposeResult:
        with VerticalScroll(id="scroll"):
            yield from super().compose()
            yield Static("below", id="below")


async def _cover(pilot: Pilot, cover: Screen) -> None:
    await pilot.app.push_screen(cover)
    await wait_for(lambda: pilot.app.screen is cover and screen_is_settled(pilot.app, cover), pilot=pilot)


async def _scroll_host(pilot: Pilot, y: int) -> None:
    host = pilot.app.screen_stack[0].query_one("#scroll")
    host.scroll_to(y=y, animate=False)
    await wait_for(lambda: host.scroll_y == y and screen_is_settled(pilot.app, pilot.app.screen), pilot=pilot)


@pytest.mark.parametrize("away", ["modal", "full-screen", "scrolled", "covered-and-scrolled"])
async def test_a_strip_out_of_sight_stays_where_the_user_scrolled_it(away: str) -> None:
    """Covering the strip or scrolling it out of view changes nothing about its tabs."""
    async with _ScrolledStripApp().run_test(size=(80, 14)) as pilot:
        app = pilot.app
        row = app.query_one("#row", OverflowTabs)
        strip = row.query_one("#tabs-scroll")
        await _wait_strip(pilot)
        strip.scroll_to(x=strip.max_scroll_x, animate=False, force=True, immediate=True)
        await _wait_strip(pilot)
        assert not _selection_is_visible(row)
        position = strip.scroll_x
        marks = [mark.shown for mark in row.query(TabOverflowMark)]
        if away == "scrolled":
            await _scroll_host(pilot, 20)
            assert [mark.shown for mark in row.query(TabOverflowMark)] == marks
            await _scroll_host(pilot, 0)
        else:
            await _cover(pilot, Screen() if away == "full-screen" else ModalScreen())
            if away == "covered-and-scrolled":
                await _scroll_host(pilot, 20)
                await _scroll_host(pilot, 0)
            await app.pop_screen()
        await _wait_strip(pilot)
        assert strip.scroll_x == position
        assert [mark.shown for mark in row.query(TabOverflowMark)] == marks


@pytest.mark.parametrize("pressed", ["before", "after"])
async def test_a_press_the_cover_overtakes_is_dropped(pressed: str) -> None:
    """A click queued behind a layout never runs once a dialog covers the strip, nor when it closes."""
    async with _ScrolledStripApp().run_test(size=(80, 14)) as pilot:
        app = pilot.app
        row = app.query_one("#row", OverflowTabs)
        strip = row.query_one("#tabs-scroll")
        await _wait_strip(pilot)
        strip.scroll_to(x=strip.max_scroll_x, animate=False, force=True, immediate=True)
        await _wait_strip(pilot)
        position = strip.scroll_x
        press = TabOverflowMark.Pressed(next(m for m in row.query(TabOverflowMark) if m.direction == "left"))
        cover = ModalScreen()
        # Handled here, with no await up to the push: the command is queued and has not run when it is covered.
        if pressed == "before":
            row.on_tab_overflow_mark_pressed(press)
            covering = app.push_screen(cover)
        else:
            covering = app.push_screen(cover)
            row.on_tab_overflow_mark_pressed(press)
        assert app.screen is cover and strip.scroll_x == position
        await covering
        await wait_for(lambda: screen_is_settled(app, cover), pilot=pilot)
        await app.pop_screen()
        await _wait_strip(pilot)
        assert strip.scroll_x == position
        row.on_tab_overflow_mark_pressed(press)
        await wait_for(lambda: strip.scroll_x < position, pilot=pilot, description="the same press pages uncovered")


@pytest.mark.parametrize("away", ["covered", "scrolled"])
@pytest.mark.parametrize("change", ["selection", "rename", "width", "reshow"])
async def test_a_change_made_out_of_sight_reveals_the_selection(away: str, change: str) -> None:
    async with _ScrolledStripApp().run_test(size=(80, 14)) as pilot:
        app = pilot.app
        row = app.query_one("#row", OverflowTabs)
        box = app.query_one("#row-box")
        strip = row.query_one("#tabs-scroll")
        await _wait_strip(pilot)
        strip.scroll_to(x=strip.max_scroll_x, animate=False, force=True, immediate=True)
        await _wait_strip(pilot)
        if away == "covered":
            await _cover(pilot, ModalScreen())
        else:
            await _scroll_host(pilot, 20)
        if change == "selection":
            row.active = "t4"
        elif change == "rename":
            tab = row.get_tab("t1")
            assert tab is not None
            tab.label = "renamed"
        elif change == "width":
            box.styles.width = 20
        else:
            box.display = False
            await _wait_strip(pilot)
            box.display = True
        await _wait_strip(pilot)
        if away == "covered":
            await app.pop_screen()
        else:
            await _scroll_host(pilot, 0)
        await _wait_strip(pilot)
        assert _selection_is_visible(row)


@pytest.mark.parametrize("change", ["overlay", "scrolled", "left-mark"])
async def test_a_populated_main_screen_does_not_relayout_for_a_tab_strip(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, change: str
) -> None:
    """Covering a strip, scrolling it out of view or showing one of its marks stays inside the row."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(95, 30)) as pilot:
        main = app.screen
        panel = main.query_one(ChatPanel)
        await panel.mount(*(UserMessage(f"Question {index}\nwith a second line") for index in range(24)))
        position = 4
        if change == "overlay":
            sidebar = main.query_one(SidebarPanel)
            await show_sidebar_tab(pilot, main, "tab-toc")
            strip = sidebar.query_one(TabbedContent).query_one("#tabs-scroll")
        else:
            card = AskUserToolCall("c1", "ask_user", args={"question": "Pick?"})
            await panel.mount(card)
            questions = tuple(
                AskUserQuestion(f"Pick {index}?", header=f"Question{index:02d}", options=(AskUserOption("A"),))
                for index in range(MAX_ASK_USER_QUESTIONS)
            )
            assert card.show_inline_prompt("request", questions)
            await wait_for(lambda: bool(card.query("#ask-inline #tabs-scroll")), pilot=pilot)
            strip = card.query_one("#ask-inline #tabs-scroll")
        await wait_for(
            lambda: strip.max_scroll_x > position and screen_is_settled(app, main),
            pilot=pilot,
            timeout=MAIN_SCREEN_BUILD_TIMEOUT,
        )
        panel.scroll_end(animate=False)
        left = next(
            mark for mark in main.query(TabOverflowMark) if mark.direction == "left" and mark.parent in strip.ancestors
        )
        if change != "left-mark":
            strip.scroll_to(x=position, animate=False, force=True, immediate=True)
        await wait_for(lambda: is_widget_shown(strip) and screen_is_settled(app, main), pilot=pilot)
        assert left.shown == (change != "left-mark")
        full_layouts: list[None] = []
        restyles: list[None] = []
        refresh_layout, update_styles = main._refresh_layout, main.update_node_styles

        def record_layout(size: Size | None = None, scroll: bool = False) -> None:
            if not scroll or main._layout_widgets:
                full_layouts.append(None)
            refresh_layout(size, scroll)

        def record_restyle(animate: bool = True) -> None:
            restyles.append(None)
            update_styles(animate)

        # An earlier repaint may have left a rebuild of the map pending, which is not the strip's.
        main._compositor.full_map  # noqa: B018
        remap = Mock(wraps=main._compositor._arrange_root)
        monkeypatch.setattr(main._compositor, "_arrange_root", remap)
        monkeypatch.setattr(main, "_refresh_layout", record_layout)
        monkeypatch.setattr(main, "update_node_styles", record_restyle)
        if change == "overlay":
            await _cover(pilot, ModalScreen())
            await app.pop_screen()
        elif change == "left-mark":
            edge = strip.region.x
            app.post_message(wheel_step(MouseScrollRight, strip))
            await wait_for(lambda: _mark_text(left) == "\u276e", pilot=pilot)
            assert left.region.x == edge and strip.region.x == edge + 1
        else:
            panel.scroll_to(y=0, animate=False)
            await wait_for(lambda: not is_widget_shown(strip) and screen_is_settled(app, main), pilot=pilot)
            panel.scroll_end(animate=False)
        await wait_for(
            lambda: is_widget_shown(strip) and app.screen is main and screen_is_settled(app, main),
            pilot=pilot,
        )
        assert strip.scroll_x == position
        assert (full_layouts, restyles) == ([], [])
        if change == "left-mark":
            # With no rebuild pending, the mark and its cell appear in a single rebuild of the screen's map.
            assert [call.kwargs["visible_only"] for call in remap.call_args_list].count(False) == 1


async def test_removing_a_strip_releases_queued_commands_and_screen_subscriptions(frozen_earlier_heap: None) -> None:
    import gc
    import weakref

    async with _ChangingStripApp().run_test(size=(80, 14)) as pilot:
        app = pilot.app
        row = app.query_one("#row", OverflowTabs)
        await _wait_strip(pilot)
        app.query_one("#row-box").styles.width = 4
        row.active = "t8"
        row.post_message(wheel_step(MouseScrollRight, row))
        reference = weakref.ref(row)
        await row.remove()
        del row
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        gc.collect()
        assert reference() is None


async def test_the_first_painted_arrow_does_not_point_to_the_opposite_side(monkeypatch: pytest.MonkeyPatch) -> None:
    from textual.css.query import NoMatches

    frames: list[tuple[bool, bool]] = []
    paint = Screen._compositor_refresh

    def record_paint(screen: Screen) -> None:
        paint(screen)
        try:
            row = screen.query_one("#row", OverflowTabs)
        except NoMatches:
            return
        if row.query_one("#tabs-scroll").container_size.width:
            left, right = list(row.query(TabOverflowMark))
            frames.append((left.shown, right.shown))

    class BoundaryApp(App):
        def compose(self) -> ComposeResult:
            with Container() as box:
                box.styles.width = 24
                box.styles.height = 3
                yield OverflowTabs(
                    Tab("x" * 28, id="t0"), Tab("SELECTED", id="t1"), Tab("z"), Tab("end"), active="t1", id="row"
                )

    monkeypatch.setattr(Screen, "_compositor_refresh", record_paint)
    async with BoundaryApp().run_test(size=(50, 10)) as pilot:
        await _wait_strip(pilot)
        assert _selection_is_visible(pilot.app.query_one("#row", OverflowTabs))
        assert any(left for left, _ in frames)
        assert not any(right for _, right in frames), frames


async def test_a_label_ends_where_the_layout_ends_it() -> None:
    """The last grapheme edge stops on the label's last cell, not one past it.

    ``\u0d28\u0d4d\u200d x`` is three cells by the budget's measure and two as laid
    out: ``rich`` skips the space the joiner precedes.  Charging the wider measure
    put the last edge one cell past ``label_end``, so a page could land outside the
    label.  The edges have to be the layout's, while the strip still keeps its
    conservative width for deciding how wide a whole grapheme is.
    """
    async with _MixedStripApp(("\u0d28\u0d4d\u200d x", "y" * 40)).run_test(size=(13, 8)) as pilot:
        app = pilot.app
        row = app.query_one("#row", OverflowTabs)
        strip = row.query_one("#tabs-scroll")
        await wait_for(
            lambda: strip.max_scroll_x > 0 and screen_is_settled(app, app.screen),
            pilot=pilot,
            description="the row overflows",
        )
        overflow = row._overflow
        assert overflow is not None
        edges_pair = overflow._edges
        assert edges_pair is not None
        span = edges_pair[0]
        edges = span.graphemes()

        assert edges, "the label laid out with no grapheme edge"
        assert span.label_end - span.label_start == 2, "the layout no longer places the label two cells wide"
        assert _cell_width(span.tab.label.plain) == 3, "the budget measure stopped being the wider one"
        assert edges[-1][1] == span.label_end, f"the last edge ends at {edges[-1][1]}, label_end is {span.label_end}"


async def test_a_label_joined_by_a_zwj_ends_where_the_layout_says() -> None:
    """A label's edges stop on the layout's width, not on a running sum that drifts.

    ``🇨🇳\u200d🇯🇵x`` adds up to five cells cluster by cluster -- ``rich`` skips
    the code point behind the joiner in the string it measures -- while the label is
    laid out four wide.  A sum-derived edge would sit one cell past the end of the
    label, so a page could land outside it.
    """
    label = "\U0001f1e8\U0001f1f3\u200d\U0001f1ef\U0001f1f5x"
    async with _MixedStripApp((label, "y" * 40)).run_test(size=(13, 8)) as pilot:
        app = pilot.app
        row = app.query_one("#row", OverflowTabs)
        strip = row.query_one("#tabs-scroll")
        await wait_for(
            lambda: strip.max_scroll_x > 0 and screen_is_settled(app, app.screen),
            pilot=pilot,
            description="the row overflows",
        )
        overflow = row._overflow
        assert overflow is not None
        edges_pair = overflow._edges
        assert edges_pair is not None
        span = edges_pair[0]
        edges = span.graphemes()
        layout_width = Text(label).cell_len

        assert span.label_end - span.label_start == layout_width, (
            "the layout no longer places the label four cells wide"
        )
        assert edges[-1][1] == span.label_end, f"the last edge ends at {edges[-1][1]}, label_end is {span.label_end}"
        assert all(start <= end for start, end in edges), edges
        assert all(earlier[1] <= later[0] for earlier, later in pairwise(edges)), edges
        assert all(end <= span.label_end for _start, end in edges), edges
