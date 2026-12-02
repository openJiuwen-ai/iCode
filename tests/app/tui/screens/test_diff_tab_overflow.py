# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The diff viewer's turn strip pages through turns that do not fit, and costs nothing when they do."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest
from textual.app import App
from textual.widgets import ContentSwitcher, Tab, Tabs

from chrys.app.tui.screens.diff.screen import DiffScreen
from chrys.app.tui.widgets.tab_overflow import OverflowTabbedContent, TabOverflowMark
from tests.support.tui_helpers import click_when_settled
from tests.support.waiting import wait_for, wait_until

if TYPE_CHECKING:
    from textual.pilot import Pilot
    from textual.widget import Widget


class _DiffApp(App):
    # The real app pins the shared header; a bare host would let its height take the screen.
    CSS = "AppHeader { height: 1; }"

    def __init__(self, turns: int) -> None:
        super().__init__()
        self.turns = turns

    def on_mount(self) -> None:
        self.push_screen(DiffScreen({turn: [] for turn in range(1, self.turns + 1)}))


def _strip_parts(screen: DiffScreen) -> tuple[Tabs, Widget, TabOverflowMark, TabOverflowMark, ContentSwitcher]:
    tabbed = screen.query_one(OverflowTabbedContent)
    tabs = tabbed.query_one(Tabs)
    marks = tabbed.query(TabOverflowMark)
    left = next(mark for mark in marks if mark.direction == "left")
    right = next(mark for mark in marks if mark.direction == "right")
    return tabs, tabs.query_one("#tabs-scroll"), left, right, tabbed.query_one(ContentSwitcher)


def _fully_visible(strip: Widget, tabs: Tabs) -> set[str]:
    return {
        tab.id or ""
        for tab in tabs.query(Tab)
        if tab.display and tab.region.width and strip.scrollable_content_region.contains_region(tab.region)
    }


def _last_cut_at_the_left(strip: Widget, tabs: Tabs) -> Tab:
    """The label just left of the visible area: the last one a page back can bring whole into view."""
    return max(
        (tab for tab in tabs.query(Tab) if tab.display and tab.region.x < strip.scrollable_content_region.x),
        key=lambda tab: tab.region.x,
    )


async def _open(pilot: Pilot[None]) -> DiffScreen:
    await wait_for(
        lambda: (
            isinstance(pilot.app.screen, DiffScreen) and pilot.app.screen.is_mounted and pilot.app.screen._content_ready
        ),
        pilot=pilot,
        description="the diff content is ready",
    )
    return pilot.app.screen


@pytest.mark.asyncio
async def test_sixty_turns_open_at_the_newest_and_page_back_to_the_start() -> None:
    async with _DiffApp(60).run_test(size=(120, 40)) as pilot:
        screen = await _open(pilot)
        tabs, strip, left, right, body = _strip_parts(screen)
        await wait_for(
            lambda: (
                left.shown
                and not right.shown
                and strip.scroll_x > 0
                and any(tab.display and tab.region.x < strip.scrollable_content_region.x for tab in tabs.query(Tab))
            ),
            pilot=pilot,
            description="the strip opens scrolled to the newest turn",
        )
        assert tabs.active == "--content-tab-turn-60"
        body_width = body.region.width

        last_cut = _last_cut_at_the_left(strip, tabs)
        before = strip.scroll_x
        await click_when_settled(pilot, left)
        await wait_for(lambda: strip.scroll_x < before, pilot=pilot, description="the left mark pages back")
        assert last_cut.id in _fully_visible(strip, tabs), "the tab cut at the left is whole after one page"
        assert body.region.width == body_width, "paging the strip must not resize the diff body"

        # Every further page either shows a tab that was cut before or reaches the start.
        while left.shown:
            before = strip.scroll_x
            visible_before = _fully_visible(strip, tabs)
            await click_when_settled(pilot, left)
            await wait_for(
                lambda before=before: strip.scroll_x < before,
                pilot=pilot,
                description="the left mark pages the strip further back",
            )
            if strip.scroll_x:
                assert _fully_visible(strip, tabs) - visible_before, "a page before the start exposes a new tab"
            assert body.region.width == body_width

        assert strip.scroll_x == 0
        assert not left.shown and right.shown, "the start hides the left mark and keeps paging right"


@pytest.mark.asyncio
async def test_the_first_marks_published_already_mark_the_left_side(monkeypatch: pytest.MonkeyPatch) -> None:
    """The strip scrolls to the newest turn before any mark is published, so the wrong side never shows."""
    published: list[str] = []
    original = TabOverflowMark.set_shown

    def record(self: TabOverflowMark, shown: bool) -> None:
        if shown and not self.shown:
            published.append(self.direction)
        original(self, shown)

    monkeypatch.setattr(TabOverflowMark, "set_shown", record)
    async with _DiffApp(60).run_test(size=(80, 40)) as pilot:
        screen = await _open(pilot)
        tabs, strip, left, right, _body = _strip_parts(screen)
        await wait_for(
            lambda: (
                left.shown
                and not right.shown
                and strip.scroll_x > 0
                and any(tab.display and tab.region.x < strip.scrollable_content_region.x for tab in tabs.query(Tab))
            ),
            pilot=pilot,
            description="the strip opens on the newest turn",
        )
        assert published[:1] == ["left"], f"the first published mark state was {published}"
        assert "right" not in published, f"the right mark was published while paging left: {published}"


@pytest.mark.asyncio
async def test_a_short_turn_strip_keeps_the_body_at_full_width() -> None:
    async with _DiffApp(2).run_test(size=(120, 40)) as pilot:
        screen = await _open(pilot)
        tabs, strip, left, right, body = _strip_parts(screen)
        await wait_for(lambda: bool(tabs.query(Tab)), pilot=pilot, description="turn tabs mounted")
        assert not left.shown and not right.shown
        assert not await wait_until(lambda: left.shown or right.shown, pilot=pilot)
        assert strip.styles.margin == (0, 0, 0, 0)
        assert strip.virtual_size.width <= strip.container_size.width
        assert body.region.width == body.parent.content_region.width
        assert body.region.x == body.parent.content_region.x
