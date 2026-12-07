# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Context compression summaries as they appear and respond in the transcript."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest
from textual.color import Color
from textual.events import Click, MouseDown, MouseMove, MouseUp
from textual.widgets import Static, TextArea

from chrys.app.tui.util.git_branch import GitBranchMonitor
from chrys.app.tui.widgets.chat.context_fold import ContextFoldWidget
from chrys.app.tui.widgets.chat.live_process_row import LiveProcessRow
from chrys.app.tui.widgets.chat.messages import AgentMessage, MessageCopyButton
from chrys.app.tui.widgets.chat.panel import ChatPanel
from chrys.app.tui.widgets.chat.tool_call import ToolGroup
from chrys.app.tui.widgets.chat.waiting_row import WaitingRow
from chrys.app.tui.widgets.chrome.input_bar import InputBar
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import ContextCompressed
from chrys.service.context.providers.history import CompressedBlock
from chrys.service.state.folds import FoldItem
from tests.support.pilot_barrier import screen_is_settled
from tests.support.tui_app_harness import make_chrys_app
from tests.support.tui_helpers import ChatPanelApp, click_when_settled, visible_widget_rows
from tests.support.waiting import wait_for

if TYPE_CHECKING:
    from pathlib import Path

    from rich.console import RenderableType
    from textual.pilot import Pilot
    from textual.screen import Screen

pytestmark = pytest.mark.usefixtures("frozen_earlier_heap")

_SUMMARY = "User: [red]literal[/red]\nAssistant: **plain text**"


@pytest.fixture(autouse=True)
def no_native_branch_observer(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(GitBranchMonitor, "_start_observer", lambda _monitor, _target: None)


@pytest.mark.parametrize("replayed", [False, True], ids=["live", "replayed"])
async def test_context_fold_first_frame_is_one_collapsed_row(replayed: bool) -> None:
    async with ChatPanelApp().run_test(size=(100, 32)) as pilot:
        panel = pilot.app.query_one(ChatPanel)
        if replayed:
            block = CompressedBlock("ctx", summary_text=_SUMMARY, turn_range=(3, 3))
            await panel.replay_history([], folds=[FoldItem("ctx", _SUMMARY, block=block)])
            await panel.wait_replay_complete()
        else:
            await panel.add_context_fold("ctx", _SUMMARY, 5, (3, 3))

        fold = panel.query_one(ContextFoldWidget)
        title, body = fold.query(Static)
        assert fold.title_text == "▸ Compressed (Turn 3)"
        assert str(title.render()).strip() == "═══ ▸ Compressed (Turn 3) ═══"
        assert not body.display
        await wait_for(lambda: fold.region.height > 0, pilot=pilot, description="the compression row is laid out")
        assert fold.region.height == title.region.height == 1
        assert body not in pilot.app.screen._compositor.visible_widgets


async def test_clicking_the_whole_title_toggles_without_moving_composer_focus(tmp_path: Path) -> None:
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 32)) as pilot:
        panel = app.screen.query_one(ChatPanel)
        composer = app.screen.query_one(InputBar).query_one(TextArea)
        composer.focus()
        await panel.add_context_fold("ctx", _SUMMARY, 24)
        fold = panel.query_one(ContextFoldWidget)
        title, body = fold.query(Static)
        await wait_for(lambda: title.region.width > 40, pilot=pilot, description="the title fills the transcript")

        await click_when_settled(pilot, title, offset=(40, 0))
        assert panel.query_one(ContextFoldWidget).title_text == "▾ Compressed (24 messages)"
        assert body.display
        assert app.screen.focused is composer

        await click_when_settled(pilot, title)
        assert panel.query_one(ContextFoldWidget).title_text == "▸ Compressed (24 messages)"
        assert not body.display
        assert app.screen.focused is composer
        await wait_for(lambda: fold.region.height == 1, pilot=pilot, description="the collapsed body gives up its rows")


async def test_keyboard_fold_toggles_all_summaries_and_tools_without_moving_focus(tmp_path: Path) -> None:
    bus = EventBus()
    app = make_chrys_app(tmp_path, event_bus=bus)
    async with app.run_test(size=(100, 40)) as pilot:
        panel = app.screen.query_one(ChatPanel)
        await panel.add_tool_start("c1", "read_file", "filesystem.read", "a.py")
        await panel.add_tool_result("c1", "read_file", "ok")
        for turn in range(1, 4):
            await bus.publish(
                ContextCompressed(
                    compressed_context_id=f"ctx-{turn}", summary=f"Summary {turn}", turn_range=(turn, turn)
                ),
                raise_handler_errors=True,
            )
        (marker,) = panel.query(ContextFoldWidget)
        title, body = marker.query(Static)
        group = panel.query_one(ToolGroup)
        assert group.collapsed and not body.display
        composer = app.screen.query_one(InputBar).query_one(TextArea)
        composer.focus()

        for expanded, arrow in ((True, "▾"), (False, "▸")):
            await pilot.press("slash", "f", "o", "l", "d", "enter")
            await wait_for(
                lambda: screen_is_settled(app, app.screen), pilot=pilot, description="keyboard fold laid out"
            )
            assert group.collapsed is not expanded
            assert body.display is expanded
            assert str(title.render()).strip() == f"═══ {arrow} Compressed (Turn 1-3) ═══"
            assert (body in app.screen._compositor.visible_widgets) is expanded
            chat = panel.content_region
            rows = [strip.crop(chat.x, chat.right).text.strip() for strip in app.screen._compositor.render_strips()]
            expected = ["Turn 1", "Summary 1", "Turn 2", "Summary 2", "Turn 3", "Summary 3"]
            assert [line for line in rows if line in expected] == (expected if expanded else [])
            assert app.screen.focused is composer


async def test_fold_closes_the_only_summary_opened_by_click() -> None:
    async with ChatPanelApp().run_test(size=(100, 32)) as pilot:
        panel = pilot.app.query_one(ChatPanel)
        await panel.add_context_fold("first", "First summary")
        await panel.add_tool_start("read", "read_file", "filesystem.read", "a.py")
        await panel.add_tool_result("read", "read_file", "ok")
        await panel.add_context_fold("second", "Second summary")
        first, second = panel.query(ContextFoldWidget)
        await click_when_settled(pilot, first.query(Static).first())
        assert first.query_one("#summary").display and not second.query_one("#summary").display

        assert panel.toggle_fold_all() is True
        for fold in (first, second):
            assert not fold.query_one("#summary").display
            assert fold.title_text == "▸ Compressed"


@pytest.mark.parametrize("summary", ["", " \n "], ids=["empty", "blank"])
async def test_empty_summary_marker_merges_with_the_next_block(summary: str) -> None:
    async with ChatPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(ChatPanel)
        assert panel.toggle_fold_all() is False
        await panel.add_context_fold("empty", summary)
        empty = panel.query_one(ContextFoldWidget)
        for _ in (0, 1):
            assert panel.toggle_fold_all() is False
            assert empty.title_text == "Compressed" and not empty.query_one("#summary").display

        await panel.add_context_fold("readable", "Readable summary")
        assert list(panel.query(ContextFoldWidget)) == [empty]
        assert empty.title_text == "▸ Compressed"
        title = empty.query(Static).first()
        assert title.styles.pointer == "pointer"
        await click_when_settled(pilot, title)
        expected = ["Summary 1", "", "Summary 2", "Readable summary"]

        def rows() -> list[str]:
            return [row.text.strip() for row in visible_widget_rows(empty)][1:]

        await wait_for(lambda: rows() == expected, pilot=pilot)
        assert panel.toggle_fold_all() is True
        await wait_for(lambda: not rows(), pilot=pilot)
        assert panel.toggle_fold_all() is False
        await wait_for(lambda: rows() == expected, pilot=pilot)


async def test_empty_summary_in_a_merged_marker_keeps_its_turn_heading() -> None:
    async with ChatPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(ChatPanel)
        for turn, summary in enumerate(("First summary", "", "Third summary"), start=1):
            await panel.add_context_fold(str(turn), summary, turn_range=(turn, turn))
        (marker,) = panel.query(ContextFoldWidget)
        assert panel.toggle_fold_all() is False
        expected = ["Turn 1", "First summary", "", "Turn 2", "", "Turn 3", "Third summary"]
        await wait_for(lambda: [row.text.strip() for row in visible_widget_rows(marker)][1:] == expected, pilot=pilot)


async def test_keyboard_fold_keeps_the_view_when_a_long_summary_opens(tmp_path: Path) -> None:
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 32)) as pilot:
        panel = app.screen.query_one(ChatPanel)
        await panel.add_system("Earlier\n" * 60)
        await panel.add_context_fold("ctx", "Summary\n" * 95)
        fold = panel.query_one(ContextFoldWidget)
        composer = app.screen.query_one(InputBar).query_one(TextArea)
        composer.focus()
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot, description="history laid out")
        panel.pause_following()
        # The marker starts outside the view, where a click's reveal would scroll to it.
        panel.scroll_to(y=10, animate=False, immediate=True)
        await pilot.pause()
        before = panel.scroll_y
        assert before > 0 and fold.region.y >= panel.content_region.bottom

        for expanded in (True, False):
            await pilot.press("slash", "f", "o", "l", "d", "enter")
            await wait_for(
                lambda: screen_is_settled(app, app.screen), pilot=pilot, description="keyboard fold laid out"
            )
            assert fold.query_one("#summary").display is expanded
            assert panel.scroll_y == before
            assert app.screen.focused is composer


async def test_keyboard_fold_shrinks_the_anchored_view_in_its_first_frame(monkeypatch: pytest.MonkeyPatch) -> None:
    app = ChatPanelApp()
    async with app.run_test(size=(100, 32)) as pilot:
        panel = app.query_one(ChatPanel)
        await panel.add_system("\n".join(f"Earlier {index}" for index in range(40)))
        await panel.add_context_fold("ctx", "\n".join(f"Summary {index}" for index in range(80)))
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot, description="history laid out")
        panel.jump_to_bottom()
        assert panel.toggle_fold_all() is False
        await wait_for(
            lambda: screen_is_settled(app, app.screen) and panel.scroll_y == panel.max_scroll_y,
            pilot=pilot,
            description="expanded summary and bottom anchor laid out",
        )

        frames: list[bool] = []
        display = app._display

        def capture_frame(screen: Screen, renderable: RenderableType | None) -> None:
            if renderable is not None:
                region = panel.content_region
                rows = screen._compositor.render_strips()[region.y : region.bottom]
                frames.append(any("Compressed" in strip.text for strip in rows))
            display(screen, renderable)

        monkeypatch.setattr(app, "_display", capture_frame)
        assert panel.toggle_fold_all() is True
        await wait_for(
            lambda: bool(frames) and screen_is_settled(app, app.screen),
            pilot=pilot,
            description="the folded marker was painted",
        )
        assert all(frames)


@pytest.mark.parametrize("earlier_lines", [20, 60], ids=["short-history", "scrolling-history"])
@pytest.mark.parametrize("running", [False, True], ids=["idle", "running"])
async def test_opening_a_long_summary_at_the_bottom_keeps_its_title_and_first_line_in_view(
    earlier_lines: int, running: bool
) -> None:
    async with ChatPanelApp().run_test(size=(100, 32)) as pilot:
        panel = pilot.app.query_one(ChatPanel)
        await panel.add_user_message("Earlier conversation")
        await panel.add_system("\n".join(f"Earlier line {index}" for index in range(earlier_lines)))
        await panel.add_context_fold("ctx", "\n".join(f"Summary line {index}" for index in range(95)))
        panel.agent_running = running
        if running:
            # Its delayed appearance moves the anchored title, including between a mouse press and click.
            await wait_for(
                lambda: panel.query_one(WaitingRow).display,
                pilot=pilot,
                description="the running turn's waiting row is shown",
            )
        title, body = panel.query_one(ContextFoldWidget).query(Static)
        await wait_for(
            lambda: screen_is_settled(pilot.app, pilot.app.screen), pilot=pilot, description="the marker is laid out"
        )
        panel.jump_to_bottom()
        await pilot.pause()
        assert panel.scroll_y == panel.max_scroll_y
        assert panel.is_anchored and not panel.is_anchor_released()
        assert panel.content_region.bottom - 5 <= title.region.y < panel.content_region.bottom
        before = panel.scroll_y
        # Leave room for the bottom-jump button that appears over the last row.
        reveal_rows = max(0, title.region.y + 3 - panel.content_region.bottom)

        await click_when_settled(pilot, title)
        await wait_for(
            lambda: body.display and screen_is_settled(pilot.app, pilot.app.screen),
            pilot=pilot,
            description="the expanded summary is laid out",
        )
        assert body.content_region.height > panel.content_region.height
        assert panel.scroll_y == before + reveal_rows
        assert panel.content_region.y <= title.region.y < panel.content_region.bottom
        assert panel.content_region.y <= body.content_region.y < panel.content_region.bottom
        rows = "\n".join(strip.text for strip in pilot.app.screen._compositor.render_strips())
        assert "Compressed" in rows
        assert "Summary line 0" in rows


async def _drag(pilot: Pilot, start: tuple[int, int], end: tuple[int, int]) -> None:
    # Go through the app so releasing on the same widget also produces a Click.
    for event, (x, y) in ((MouseDown, start), (MouseMove, end), (MouseUp, end)):
        pilot.app.post_message(event(None, x, y, 0, 0, 1, False, False, False, screen_x=x, screen_y=y))
        await pilot.pause()


async def test_dragging_across_the_title_does_not_toggle_it() -> None:
    async with ChatPanelApp().run_test(size=(100, 32)) as pilot:
        panel = pilot.app.query_one(ChatPanel)
        await panel.add_context_fold("ctx", _SUMMARY)
        title, body = panel.query_one(ContextFoldWidget).query(Static)
        await wait_for(lambda: title.region.width > 0, pilot=pilot, description="the compression title is laid out")

        x, y = title.region.offset
        await _drag(pilot, (x, y), (x + 10, y))
        assert panel.query_one(ContextFoldWidget).title_text == "▸ Compressed"
        assert not body.display

        await click_when_settled(pilot, title)
        assert body.display
        await _drag(pilot, (x, y), (x + 10, y))
        assert panel.query_one(ContextFoldWidget).title_text == "▾ Compressed"
        assert body.display


@pytest.mark.parametrize("hovered", [False, True], ids=["untracked-pointer", "hovered-pointer"])
@pytest.mark.parametrize("vertical", [False, True], ids=["along-title", "off-title"])
async def test_dragging_out_and_back_to_the_same_title_cell_does_not_toggle_it(
    tmp_path: Path, hovered: bool, vertical: bool
) -> None:
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 32)) as pilot:
        panel = app.screen.query_one(ChatPanel)
        await panel.add_system("Previous output")
        await panel.add_context_fold("ctx", _SUMMARY)
        title, body = panel.query_one(ContextFoldWidget).query(Static)
        await wait_for(lambda: title.region.width > 0, pilot=pilot, description="the compression title is laid out")
        x, y = title.region.offset
        outside = (x, y - 2) if vertical else (x + 12, y)
        if hovered:
            await pilot.hover(offset=(x, y))
        for event, (column, row) in ((MouseDown, (x, y)), (MouseMove, outside), (MouseMove, (x, y)), (MouseUp, (x, y))):
            pilot.app.post_message(
                event(None, column, row, 0, 0, 1, False, False, False, screen_x=column, screen_y=row)
            )
            await pilot.pause()
        assert not body.display
        await click_when_settled(pilot, title)
        assert body.display, "a fresh click still opens the summary"


async def test_a_small_mouse_movement_inside_copy_still_copies(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    app = make_chrys_app(tmp_path)
    copied: list[str] = []

    def capture_response(message: AgentMessage) -> None:
        copied.append(message.text)

    monkeypatch.setattr(AgentMessage, "copy_agent_response", capture_response)
    async with app.run_test(size=(100, 32)) as pilot:
        panel = app.screen.query_one(ChatPanel)
        await panel.add_user_message("Question")
        await panel.add_agent_message("Answer")
        button = panel.query_one(AgentMessage).query_one(MessageCopyButton)
        await wait_for(
            lambda: screen_is_settled(app, app.screen) and button.region.width >= 2,
            pilot=pilot,
            description="copy button laid out",
        )
        x, y = button.region.offset
        await _drag(pilot, (x, y), (x + 1, y))
        assert copied == ["Answer"]


@pytest.mark.parametrize("summary_lines", [1, 95], ids=["short-summary", "long-summary"])
async def test_opening_a_summary_in_the_middle_keeps_the_reading_position(summary_lines: int) -> None:
    async with ChatPanelApp().run_test(size=(100, 32)) as pilot:
        panel = pilot.app.query_one(ChatPanel)
        await panel.add_system("\n".join(["Earlier"] * 60))
        await panel.add_context_fold("ctx", "\n".join(f"Summary line {index}" for index in range(summary_lines)))
        await panel.add_system("\n".join(["Later"] * 60))
        fold = panel.query_one(ContextFoldWidget)
        title, body = fold.query(Static)
        await wait_for(
            lambda: screen_is_settled(pilot.app, pilot.app.screen), pilot=pilot, description="history laid out"
        )
        panel.pause_following()
        panel.scroll_to(y=fold.virtual_region.y - 15, animate=False, immediate=True)
        await pilot.pause()
        before_scroll, before_row = panel.scroll_y, title.region.y
        assert panel.content_region.y < before_row < panel.content_region.bottom - 2

        await click_when_settled(pilot, title)
        await wait_for(
            lambda: screen_is_settled(pilot.app, pilot.app.screen), pilot=pilot, description="summary laid out"
        )
        assert body.display
        assert panel.scroll_y == before_scroll
        assert title.region.y == before_row
        assert panel.content_region.y <= body.content_region.y < panel.content_region.bottom


@pytest.mark.parametrize("column", [0, 2], ids=["left-edge", "first-character"])
async def test_clicking_the_open_summary_leaves_it_open(column: int) -> None:
    async with ChatPanelApp().run_test(size=(100, 32)) as pilot:
        panel = pilot.app.query_one(ChatPanel)
        await panel.add_context_fold("ctx", _SUMMARY)
        title, body = panel.query_one(ContextFoldWidget).query(Static)

        await click_when_settled(pilot, title)
        await click_when_settled(pilot, body, offset=(column, 1))
        assert panel.query_one(ContextFoldWidget).title_text == "▾ Compressed"
        assert body.display


async def test_title_and_summary_are_centered() -> None:
    async with ChatPanelApp().run_test(size=(100, 32)) as pilot:
        panel = pilot.app.query_one(ChatPanel)
        await panel.add_tool_start("c1", "read_file", "filesystem_read", "a.py")
        await panel.add_tool_result("c1", "read_file", "ok", 10)
        await panel.add_context_fold("ctx", _SUMMARY, turn_range=(3, 3))
        process_row = panel.query_one(LiveProcessRow)
        title, body = panel.query_one(ContextFoldWidget).query(Static)
        await wait_for(lambda: title.region.width > 0, pilot=pilot, description="the compression title is laid out")

        # The marker spans the transcript like the rows above it and draws its label in the middle.
        assert title.content_region.x == process_row.content_region.x
        row = title.render_line(0).text
        assert row.strip() == "═══ ▸ Compressed (Turn 3) ═══"
        assert abs(len(row) - len(row.rstrip()) - (len(row) - len(row.lstrip()))) <= 1
        await click_when_settled(pilot, title)
        # The opened summary reads as quiet background: centered, dim and italic like the always-shown summary before.
        for line in (0, 1):
            text = body.render_line(line).text
            assert text.strip() == _SUMMARY.splitlines()[line]
            left, right = len(text) - len(text.lstrip()), len(text) - len(text.rstrip())
            assert left > 10 and abs(left - right) <= 1
        segments = [segment for segment in body.render_line(0) if segment.text.strip()]
        assert segments and all(segment.style and segment.style.dim and segment.style.italic for segment in segments)


@pytest.mark.parametrize("summary", ["", " \n "], ids=["empty", "blank"])
async def test_marker_without_a_summary_has_no_arrow_and_ignores_clicks(summary: str) -> None:
    clicks: list[Click] = []

    class ObserveClicksApp(ChatPanelApp):
        def on_click(self, event: Click) -> None:
            clicks.append(event)

    async with ObserveClicksApp().run_test(size=(100, 32)) as pilot:
        panel = pilot.app.query_one(ChatPanel)
        await panel.add_context_fold("ctx", summary, 5, (3, 3))
        fold = panel.query_one(ContextFoldWidget)
        title, body = fold.query(Static)

        assert fold.title_text == "Compressed (Turn 3)"
        await click_when_settled(pilot, title)
        assert fold.title_text == "Compressed (Turn 3)"
        assert not body.display
        assert fold.region.height == 1
        assert any(event.screen_offset in title.region for event in clicks), "the plain marker lets clicks bubble"
        assert title.styles.pointer != "pointer"


async def test_drag_across_summaries_copies_raw_bodies_without_headers(tmp_path: Path) -> None:
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 32)) as pilot:
        panel = app.screen.query_one(ChatPanel)
        await panel.add_context_fold("first", _SUMMARY, turn_range=(1, 1))
        await panel.add_system("Between A and B")
        await panel.add_context_fold("middle", "hidden summary", turn_range=(2, 2))
        await panel.add_system("Between B and C")
        await panel.add_context_fold("last", "Last summary", turn_range=(3, 3))
        first, middle, last = panel.query(ContextFoldWidget)
        first_title, first_body = first.query(Static)
        last_title, last_body = last.query(Static)
        await click_when_settled(pilot, first_title)
        # Opening an already visible summary need not bring the later marker into view.
        last_title.scroll_visible(animate=False, immediate=True)
        await click_when_settled(pilot, last_title)
        await wait_for(lambda: last_body.region.height > 0, pilot=pilot, description="both summaries are laid out")

        assert middle.collapsed
        # Summaries are centered: drag from the left edge of the first summary row to the end of the last one.
        start = first_body.region.x, first_body.content_region.y
        end = last_body.region.right - 1, last_body.content_region.y
        await _drag(pilot, start, end)
        assert app.screen.get_selected_text() == f"{_SUMMARY}\n  ◦ Between A and B\n  ◦ Between B and C\nLast summary"


async def test_merged_headings_and_drag_selection_keep_each_summary_in_order(tmp_path: Path) -> None:
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 40)) as pilot:
        panel = app.screen.query_one(ChatPanel)
        for summary, count, turns in [
            (_SUMMARY, 4, (3, 3)),
            ("range", 7, (8, 10)),
            ("legacy", 24, (0, 0)),
            ("bare", 0, (0, 0)),
            ("  ", 2, (0, 0)),
        ]:
            await panel.add_context_fold("repeated", summary, count, turns)
            if summary == _SUMMARY:
                assert panel.toggle_fold_all() is False
        (marker,) = panel.query(ContextFoldWidget)
        assert marker.title_text == "▾ Compressed (Turn 3, Turn 8-10, 26 messages)"
        expected_rows = (
            f"Turn 3\n{_SUMMARY}\n\nTurn 8-10\nrange\n\n24 messages\nlegacy\n\nSummary 4\nbare\n\n2 messages"
        )
        expected_copy = f"Turn 3\n{_SUMMARY}\nTurn 8-10\nrange\n24 messages\nlegacy\nSummary 4\nbare\n2 messages"
        panel.jump_to_bottom()
        await wait_for(
            lambda: [r.text.strip() for r in visible_widget_rows(marker)][1:] == expected_rows.splitlines(), pilot=pilot
        )
        rows = visible_widget_rows(marker)
        assert marker.styles.color == Color.parse(app.get_css_variables()["text-muted"])
        heading_style = marker.query_one(".fold-heading").visual_style
        body_style = marker.query_one("#summary").visual_style
        extra_style = marker.query_one(".fold-summary").visual_style
        assert heading_style.foreground == body_style.foreground == extra_style.foreground
        assert heading_style.rich_style.dim and not heading_style.rich_style.italic
        assert body_style.rich_style.dim and body_style.rich_style.italic
        assert extra_style.rich_style.dim and extra_style.rich_style.italic
        await _drag(
            pilot,
            (marker.region.x + rows[1].text.index("Turn 3"), marker.region.y + 1),
            (marker.region.right - 1, marker.region.bottom - 1),
        )
        assert app.screen.get_selected_text() == expected_copy


async def test_appending_to_an_open_marker_respects_following_and_the_reading_row() -> None:
    app = ChatPanelApp()
    async with app.run_test(size=(80, 24)) as pilot:
        panel = app.query_one(ChatPanel)
        await panel.add_context_fold("a", "\n".join(f"Reading line {i}." for i in range(80)), turn_range=(1, 1))
        panel.jump_to_bottom()
        assert panel.toggle_fold_all() is False
        await wait_for(lambda: panel.max_scroll_y > 0 and panel.scroll_y == panel.max_scroll_y, pilot=pilot)
        old_bottom = panel.max_scroll_y
        await panel.add_context_fold("b", "Second summary", turn_range=(2, 2))
        await wait_for(lambda: panel.max_scroll_y > old_bottom and panel.scroll_y == panel.max_scroll_y, pilot=pilot)
        (marker,) = panel.query(ContextFoldWidget)
        assert not marker.collapsed
        panel.pause_following()
        panel.scroll_to(y=marker.virtual_region.y + 18, animate=False, immediate=True)

        def screen_lines() -> list[str]:
            return [strip.text.strip() for strip in app.screen._compositor.render_strips()]

        await wait_for(lambda: any("Reading line 25." in text for text in screen_lines()), pilot=pilot)
        row = next(i for i, text in enumerate(screen_lines()) if "Reading line 25." in text)
        await panel.add_context_fold("c", "Third summary", turn_range=(3, 3))
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        assert marker.title_text == "▾ Compressed (Turn 1-3)"
        assert "Reading line 25." in screen_lines()[row]


async def test_continue_then_another_fold_places_the_next_tool_under_the_merged_marker() -> None:
    async with ChatPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(ChatPanel)
        await panel.add_user_message("Question")
        await panel.add_context_fold("a", "First", turn_range=(1, 1))
        await panel.add_interrupted()
        panel.capture_settled_status()
        await panel.clear_settled_status()
        await panel.add_context_fold("b", "Second", turn_range=(2, 2))
        await panel.add_tool_start("read", "read_file", "filesystem.read", "a.py")
        (marker,) = panel.query(ContextFoldWidget)
        row = panel.query_one(LiveProcessRow)
        entries = panel.transcript_content_children()
        assert marker.title_text == "▸ Compressed (Turn 1-2)"
        await wait_for(lambda: marker.region.height == 1, pilot=pilot)
        assert len(marker.children) == 2
        assert entries.index(marker) < entries.index(row) < entries.index(panel.query_one(ToolGroup))


async def test_first_summary_selection_survives_insertion_of_its_heading(tmp_path: Path) -> None:
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(120, 40)) as pilot:
        panel = app.screen.query_one(ChatPanel)
        await panel.add_user_message("Question")
        await panel.add_context_fold("a", "\n".join(f"Reading line {i}." for i in range(60)), turn_range=(1, 1))
        marker = panel.query_one(ContextFoldWidget)
        title, body = marker.query(Static)
        await click_when_settled(pilot, title)
        panel.scroll_to(y=marker.virtual_region.y + 18, animate=False, immediate=True)
        selected = "Reading line 25."

        def reading_row() -> int:
            return next(
                (i for i, strip in enumerate(app.screen._compositor.render_strips()) if selected in strip.text), -1
            )

        await wait_for(
            lambda: (
                panel.content_region.y < reading_row() < panel.content_region.y + panel.content_region.height // 2
                and screen_is_settled(app, app.screen)
            ),
            pilot=pilot,
        )
        before = reading_row()
        x = body.content_region.x + body.render_line(25).text.index(selected)
        await pilot.mouse_down(offset=(x, before))
        await pilot.hover(offset=(x + len(selected), before))
        await pilot.mouse_up(offset=(x + len(selected), before))
        assert app.screen.get_selected_text() == selected
        await panel.add_context_fold("b", "Second summary", turn_range=(2, 2))
        await wait_for(
            lambda: marker.title_text == "▾ Compressed (Turn 1-2)" and screen_is_settled(app, app.screen), pilot=pilot
        )
        assert marker.query_one("#summary") is body
        assert app.screen.get_selected_text() == selected


@pytest.mark.parametrize("empty_blocks", [1, 2])
async def test_opening_at_bottom_reveals_first_readable_summary(empty_blocks: int) -> None:
    async with ChatPanelApp().run_test(size=(72, 24)) as pilot:
        panel = pilot.app.query_one(ChatPanel)
        await panel.add_system("Earlier line\n" * 40)
        for i in range(empty_blocks):
            await panel.add_context_fold(str(i), "")
        await panel.add_context_fold("last", "First readable row\n" + "Later row\n" * 70)
        marker = panel.query_one(ContextFoldWidget)
        panel.jump_to_bottom()
        await wait_for(lambda: "Compressed" in "".join(r.text for r in visible_widget_rows(marker)), pilot=pilot)
        await click_when_settled(pilot, marker.query(Static).first())
        await wait_for(lambda: any("First readable row" in r.text for r in visible_widget_rows(marker)), pilot=pilot)


async def test_wrapped_unicode_and_tabs_keep_source_selection_across_resize() -> None:
    # CJK, combining mark, emoji with and without VS16, ZWJ sequence, flag, newer wide emoji, soft hyphen.
    text = (
        "Start\tword "
        + "中文e\u0301 \U0001f600\u2764\ufe0f \U0001f468\u200d\U0001f469\u200d\U0001f467 \U0001f1e8\U0001f1f3 \U0001fae0 so\u00adft "
        * 4
        + " END"
    )
    async with ChatPanelApp().run_test(size=(48, 30)) as pilot:
        panel = pilot.app.query_one(ChatPanel)
        await panel.add_context_fold("first", "First")
        await panel.add_context_fold("second", text)
        marker = panel.query_one(ContextFoldWidget)
        assert panel.toggle_fold_all() is False

        def body_rows() -> list[str]:
            rows = [r.text.strip() for r in visible_widget_rows(marker)]
            return rows[rows.index("Summary 2") + 1 :] if "Summary 2" in rows else []

        await wait_for(lambda: any("END" in row for row in body_rows()), pilot=pilot)
        rows = body_rows()
        assert len(rows) >= 3
        assert "".join(rows).replace(" ", "") == text.expandtabs().replace(" ", "")
        assert rows[0].startswith("Start   word")
        frame = pilot.app.screen._compositor.render_strips()
        sy = next(y for y, r in enumerate(frame) if "Start" in r.text)
        ey = next(y for y, r in enumerate(frame) if "END" in r.text)
        await _drag(pilot, (marker.region.x, sy), (marker.region.right - 1, ey))
        assert pilot.app.screen.get_selected_text() == text
        await pilot.resize_terminal(82, 30)
        await wait_for(lambda: 0 < len(body_rows()) < len(rows), pilot=pilot)
        assert pilot.app.screen.get_selected_text() == text


async def test_controls_and_multi_click_selection_match_a_single_static(tmp_path: Path) -> None:
    raw = "A\r\nB\rC\x07D\x08E\x0bF\x0cG"
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 40)) as pilot:
        panel = app.screen.query_one(ChatPanel)
        for i, summary in enumerate((raw, raw, "Third body"), 1):
            await panel.add_context_fold(str(i), summary, turn_range=(i, i))
        panel.toggle_fold_all()
        marker = panel.query_one(ContextFoldWidget)
        expected = ["Turn 1", "A", "BCDEFG", "", "Turn 2", "A", "BCDEFG", "", "Turn 3", "Third body"]
        await wait_for(lambda: [r.text.strip() for r in visible_widget_rows(marker)][1:] == expected, pilot=pilot)
        for heading, sample in (("Turn 1", "A\nBCDEFG"), ("Turn 2", "A\nBCDEFG"), ("Turn 3", "Third body")):
            y = marker.region.y + expected.index(heading) + 2
            x = marker.region.x + marker.region.width // 2
            leaf, _ = app.screen.get_widget_and_offset_at(x, y)
            assert leaf is not None
            for clicks in (2, 3):
                await pilot.click(leaf, offset=(x - leaf.region.x, y - leaf.region.y), times=clicks)
                assert app.screen.get_selected_text() == sample


async def test_heading_inserted_into_a_released_selection_is_highlighted_as_it_is_copied(tmp_path: Path) -> None:
    # The copy walks every leaf between the selection ends, so the new heading must be shown selected too.
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(ChatPanel)
        await panel.add_user_message("PREFIX_VISIBLE")
        await panel.add_context_fold("a", "ALPHA\nBRAVO", turn_range=(1, 1))
        marker = panel.query_one(ContextFoldWidget)
        title, _body = marker.query(Static)
        await click_when_settled(pilot, title)
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)

        def find(text: str) -> tuple[int, int]:
            for y, strip in enumerate(app.screen._compositor.render_strips()):
                if text in strip.text:
                    return strip.text.index(text), y
            raise AssertionError(text)

        start, end = find("PREFIX_VISIBLE"), find("BRAVO")
        await pilot.mouse_down(offset=start)
        await pilot.hover(offset=(end[0] + 5, end[1]))
        await pilot.mouse_up(offset=(end[0] + 5, end[1]))
        assert app.screen.get_selected_text() == "PREFIX_VISIBLE\nALPHA\nBRAVO"
        await panel.add_context_fold("b", "CHARLIE", turn_range=(2, 2))
        heading = marker.query_one(".fold-heading")
        await wait_for(lambda: heading in app.screen.selections and screen_is_settled(app, app.screen), pilot=pilot)
        assert app.screen.get_selected_text() == "PREFIX_VISIBLE\nTurn 1\nALPHA\nBRAVO"
