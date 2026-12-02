# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A window narrower than its full layout keeps its tab row, the arrows and its buttons on screen."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest
from textual.widgets import Tabs

from chrys.app.tui.screens.agents.config import AgentsConfigScreen
from chrys.app.tui.screens.dialogs.file_picker import FilePicker
from chrys.app.tui.screens.logs.screen import LogViewerScreen, _TuiLogHandler
from chrys.app.tui.widgets.tab_overflow import OverflowTabbedContent, TabOverflowMark
from tests.app.tui.screens._agent_config_support import _registry, make_profile, open_agent_config, registry_with
from tests.support.pilot_barrier import screen_is_settled
from tests.support.tui_helpers import PlaceholderHostApp, click_when_settled, resize_when_settled
from tests.support.waiting import wait_for

if TYPE_CHECKING:
    from collections.abc import Callable
    from pathlib import Path

    from textual.screen import Screen
    from textual.widget import Widget


def _log_viewer(_tmp_path: Path) -> Screen:
    screen = LogViewerScreen()
    screen._handler = _TuiLogHandler()
    return screen


def _agent_config(_tmp_path: Path) -> Screen:
    return AgentsConfigScreen(_registry(), current_profile="Code")


def _file_picker(tmp_path: Path) -> Screen:
    return FilePicker(initial_path=str(tmp_path))


def _wholly_visible(screen: Screen, widget: Widget) -> bool:
    return screen.find_widget(widget).visible_region == widget.region


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("build", "tabs_id", "width"),
    [
        (_log_viewer, "lv-tabs", 36),
        (_agent_config, "ac-tabs", 56),
        (_agent_config, "ac-tabs", 34),
        (_file_picker, "fsd-tabs", 24),
    ],
    ids=["logs", "agent-config", "agent-config-narrowest", "file-picker"],
)
async def test_a_tab_row_of_a_narrow_window_is_wholly_on_screen_and_its_arrow_pages(
    tmp_path: Path, build: Callable[[Path], Screen], tabs_id: str, width: int
) -> None:
    screen = build(tmp_path)
    app = PlaceholderHostApp()

    async with app.run_test(size=(width, 34)) as pilot:
        await app.push_screen(screen)
        tabbed = screen.query_one(f"#{tabs_id}", OverflowTabbedContent)
        row = tabbed.query_one(Tabs)
        right = tabbed.query_one(".-right", TabOverflowMark)
        await wait_for(
            lambda: row.region.width > 0 and bool(row.query("Tab")) and screen_is_settled(app, screen), pilot=pilot
        )

        assert _wholly_visible(screen, row)
        assert right.shown and _wholly_visible(screen, right)
        assert row.active_tab is not None and _wholly_visible(screen, row.active_tab)

        strip = row.query_one("#tabs-scroll")
        await click_when_settled(pilot, right)
        await wait_for(lambda: strip.scroll_x > 0, pilot=pilot)


@pytest.mark.asyncio
async def test_a_narrow_agent_config_keeps_every_footer_button_on_screen() -> None:
    # A custom profile, unlike a builtin one, also shows Delete.
    async with open_agent_config(registry_with(make_profile("Mine")), size=(50, 34), current_profile="Mine") as (
        screen,
        pilot,
    ):
        await wait_for(lambda: screen_is_settled(pilot.app, screen), pilot=pilot)
        buttons = [button for button in screen.query("#ac-buttons Button") if button.display]

        assert len(buttons) == 5
        assert [button.id for button in buttons if not _wholly_visible(screen, button)] == []


@pytest.mark.asyncio
@pytest.mark.parametrize("width", [60, 64, 70, 80])
async def test_a_log_viewer_never_gets_narrower_than_sixty_columns_that_fit(width: int) -> None:
    screen = LogViewerScreen()
    screen._handler = _TuiLogHandler()
    app = PlaceholderHostApp()

    async with app.run_test(size=(width, 34)) as pilot:
        await app.push_screen(screen)
        await wait_for(lambda: screen_is_settled(app, screen), pilot=pilot)
        container = screen.query_one("#lv-container")

        assert _wholly_visible(screen, container)
        assert container.region.width == max(60, width * 85 // 100)


@pytest.mark.asyncio
@pytest.mark.parametrize("width", [48, 50, 56, 60, 68, 80])
async def test_a_narrow_agent_config_keeps_its_agent_list_as_wide_as_on_a_wide_screen(width: int) -> None:
    async with open_agent_config(_registry(), size=(width, 34), current_profile="Code") as (screen, pilot):
        await wait_for(lambda: screen_is_settled(pilot.app, screen), pilot=pilot)
        sidebar = screen.query_one("#ac-sidebar")

        assert sidebar.region.width == 28
        assert _wholly_visible(screen, sidebar)
        assert screen.query_one("#ac-right").region.width >= (18 if width == 48 else 20)


@pytest.mark.asyncio
@pytest.mark.parametrize("width", [44, 50, 55, 56])
async def test_a_narrow_file_picker_keeps_its_tree_and_every_button_on_screen(tmp_path: Path, width: int) -> None:
    screen = FilePicker(initial_path=str(tmp_path))
    app = PlaceholderHostApp()

    async with app.run_test(size=(width, 34)) as pilot:
        await app.push_screen(screen)
        await wait_for(lambda: screen_is_settled(app, screen), pilot=pilot)
        buttons = list(screen.query("#fsd-buttons Button"))

        assert len(buttons) == 3
        assert [button.id for button in buttons if not _wholly_visible(screen, button)] == []
        assert screen.query_one("#fsd-tree").region.width >= 12
        assert screen.query_one("#fsd-sidebar").region.width == 30


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("build", "selectors"),
    [
        (_log_viewer, ("#lv-container",)),
        (_agent_config, ("#ac-container", "#ac-sidebar", "#ac-right")),
        (_file_picker, ("#fsd-container", "#fsd-sidebar", "#fsd-tree")),
    ],
    ids=["logs", "agent-config", "file-picker"],
)
async def test_widening_the_terminal_never_narrows_an_open_window(
    tmp_path: Path, build: Callable[[Path], Screen], selectors: tuple[str, ...]
) -> None:
    screen = build(tmp_path)
    app = PlaceholderHostApp()

    async with app.run_test(size=(44, 34)) as pilot:
        await app.push_screen(screen)
        await wait_for(lambda: screen_is_settled(app, screen), pilot=pilot)
        narrowed: list[tuple[int, str]] = []
        before: list[int] = [0] * len(selectors)
        for width in range(44, 81):
            await resize_when_settled(pilot, width, 34)
            await wait_for(lambda: screen_is_settled(app, screen), pilot=pilot)
            now = [screen.query_one(selector).region.width for selector in selectors]
            narrowed += [(width, s) for s, old, new in zip(selectors, before, now, strict=True) if new < old]
            before = now

        assert narrowed == []
        assert screen.region.width == 80
