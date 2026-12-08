# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Regression tests for folding provisional reply previews into LiveProcessRow."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import TYPE_CHECKING
from unittest.mock import Mock, create_autospec

import pytest
from textual.geometry import Offset

from chrys.app.tui.i18n import LocaleController
from chrys.app.tui.widgets.chat import messages as messages_module
from chrys.app.tui.widgets.chat.messages import AgentMessage, SystemMessage, _FoldRowHeader
from chrys.app.tui.widgets.chat.panel import ChatPanel
from chrys.app.tui.widgets.chat.process_block import ProcessBlock
from chrys.app.tui.widgets.chat.selection_controller import ChatSelectionController
from chrys.app.tui.widgets.chat.waiting_row import WaitingRow
from chrys.foundation.config import Settings
from tests.app.tui.widgets.chat.test_live_process_row import (
    _finish,
    _on,
    _painted,
    _read,
    _row,
    _settled,
    _think,
)
from tests.support.tui_helpers import ChatPanelApp, LocalizedWidgetApp, click_when_settled
from tests.support.waiting import wait_for

if TYPE_CHECKING:
    from textual.widget import Widget

pytestmark = pytest.mark.usefixtures("frozen_earlier_heap")


async def test_reply_stays_visible_while_latest_tool_runs_then_folds_when_tool_finishes() -> None:
    async with ChatPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(ChatPanel)
        await panel.add_user_message("prompt")
        await panel.add_tool_start("c1", "web_search", "", provider_hosted=True, hosted_family="search")
        await panel.add_answer_delta("a1", "Draft reply while searching.")
        await _settled(pilot)
        row = _row(panel)
        preview = panel.query_one(AgentMessage)
        assert "web_search" in _painted(row) and row._work_running
        assert preview.display and preview.collapsed

        await panel.add_tool_result("c1", "web_search", "Found it.")
        await _settled(pilot)
        assert not preview.display
        assert _painted(row).startswith("▸ Replying...") and row._work_running


async def test_earlier_tool_finishing_after_later_thinking_keeps_folded_row_on_replying() -> None:
    async with ChatPanelApp(thinking_expanded=_on).run_test() as pilot:
        panel = pilot.app.query_one(ChatPanel)
        await panel.add_user_message("prompt")
        await panel.add_tool_start("c1", "web_search", "", provider_hosted=True, hosted_family="search")
        await panel.add_answer_delta("a1", "Draft reply.")
        await _think(panel, "r1", "Later thought.")
        await _settled(pilot)
        row = _row(panel)
        assert _painted(row).startswith("▸ Replying...") and row._work_running

        await panel.add_tool_result("c1", "web_search", "Found it.")
        await _settled(pilot)
        assert _painted(row).startswith("▸ Replying...") and row._work_running


async def test_reply_opened_during_running_tool_stays_open_after_tool_finishes() -> None:
    async with ChatPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(ChatPanel)
        await panel.add_user_message("prompt")
        await panel.add_tool_start("c1", "web_search", "", provider_hosted=True, hosted_family="search")
        await panel.add_answer_delta("a1", "Draft reply while searching.")
        await _settled(pilot)
        row = _row(panel)
        preview = panel.query_one(AgentMessage)
        header = preview.query_one(_FoldRowHeader)
        await click_when_settled(pilot, header)
        await wait_for(lambda: not preview.collapsed, pilot=pilot, description="overlapping reply opens")

        await panel.add_tool_result("c1", "web_search", "Found it.")
        await _settled(pilot)
        assert preview.display and not preview.collapsed
        assert _painted(row) == "▸ 1 tool call: 1 web search" and not row._work_running


async def test_folded_reply_withholds_failure_suffix_until_opened_or_completed() -> None:
    async with ChatPanelApp(thinking_expanded=_on).run_test() as pilot:
        panel = pilot.app.query_one(ChatPanel)
        await panel.add_user_message("prompt")
        await _read(panel, "c1", "/tmp/secret.py", done=False)
        await panel.add_tool_result("c1", "read_file", "Error: Permission denied")
        await _think(panel, "r1", "Explaining the permission error.")
        await panel.add_answer_delta("a1", "Permission denied explanation.")
        await _settled(pilot)
        row = _row(panel)
        folded = _painted(row)
        assert folded.startswith("▸ Replying...") and "failed" not in folded

        panel._process_controller.set_live_row_collapsed(row, False)
        await _settled(pilot)
        assert "1 failed" in _painted(row)

        panel._process_controller.set_live_row_collapsed(row, True)
        await _settled(pilot)
        assert _painted(row).startswith("▸ Replying...") and "failed" not in _painted(row)

        await panel.add_agent_message("Permission denied explanation.")
        await _finish(panel)
        await _settled(pilot)
        assert "1 failed" in panel.query_one(ProcessBlock).render().plain


async def test_folding_many_process_members_scans_selection_only_once(monkeypatch: pytest.MonkeyPatch) -> None:
    async with ChatPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(ChatPanel)
        await panel.add_user_message("prompt")
        for index in range(6):
            await _read(panel, f"c{index}", f"/tmp/f{index}.py")
            await _think(panel, f"r{index}", f"Thought {index}.")
        await _settled(pilot)
        row = _row(panel)
        panel._process_controller.set_live_row_collapsed(row, False)
        await _settled(pilot)
        clear_selection = Mock(wraps=panel.clear_selection_for)
        monkeypatch.setattr(panel, "clear_selection_for", clear_selection)

        panel._process_controller.set_live_row_collapsed(row, True)
        await _settled(pilot)
        assert clear_selection.call_count == 1


async def test_failed_answer_mount_cleans_up_preview_and_cursor(monkeypatch: pytest.MonkeyPatch) -> None:
    async with ChatPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(ChatPanel)
        await panel.add_user_message("prompt")
        await _read(panel, "c1", "/tmp/a.py")
        row = _row(panel)
        original_mount = panel.mount_transcript_widget

        async def reject_mount(widget: Widget) -> bool:
            return False

        monkeypatch.setattr(panel, "mount_transcript_widget", reject_mount)
        await panel.add_answer_delta("a1", "Unmounted.")
        await _settled(pilot)
        assert row.answering is None
        assert _painted(row) == "▸ Reading /tmp/a.py"
        assert panel._live_renderer._current_agent_msg is None

        monkeypatch.setattr(panel, "mount_transcript_widget", original_mount)
        await panel.add_answer_delta("a1", "Mounted now.")
        await _settled(pilot)
        assert row.answering is not None and row.answering.is_attached
        assert _painted(row).startswith("▸ Replying...")


async def test_hidden_reply_after_system_notice_clears_waiting_row() -> None:
    async with ChatPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(ChatPanel)
        panel.agent_running = True
        await panel.add_user_message("prompt")
        await _read(panel, "c1", "/tmp/a.py")
        await panel.mount_transcript_widget(SystemMessage("Notice before reply."))
        panel._show_waiting_row(panel._waiting_row_moment)
        await _settled(pilot)
        assert panel.query_one(WaitingRow).display

        await panel.add_answer_delta("a1", "Reply starts now.")
        await _settled(pilot)
        assert _painted(_row(panel)).startswith("▸ Replying...")
        assert not panel.query_one(WaitingRow).display


async def test_hidden_reply_while_tool_still_runs_after_notice_clears_waiting_row() -> None:
    async with ChatPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(ChatPanel)
        panel.agent_running = True
        await panel.add_user_message("prompt")
        await panel.add_tool_start("c1", "web_search", "", provider_hosted=True, hosted_family="search")
        await panel.mount_transcript_widget(SystemMessage("Notice mid-turn."))
        panel._show_waiting_row(panel._waiting_row_moment)
        await _settled(pilot)
        assert panel.query_one(WaitingRow).display

        await panel.add_answer_delta("a1", "Reply while search runs.")
        await _settled(pilot)
        assert "web_search" in _painted(_row(panel))
        assert panel.query_one(AgentMessage).display
        assert not panel.query_one(WaitingRow).display

        await panel.add_tool_result("c1", "web_search", "Done.")
        await _settled(pilot)
        assert _painted(_row(panel)).startswith("▸ Replying...")
        assert not panel.query_one(AgentMessage).display
        assert not panel.query_one(WaitingRow).display


async def test_cancelling_answer_mount_after_attach_still_reveals_partial_reply_on_interrupt(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async with ChatPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(ChatPanel)
        panel.agent_running = True
        await panel.add_user_message("prompt")
        await _read(panel, "c1", "/tmp/a.py")
        original_mount = panel.mount_transcript_widget
        attached = asyncio.Event()
        release = asyncio.Event()

        async def gated_mount(widget: Widget) -> bool:
            monkeypatch.setattr(panel, "mount_transcript_widget", original_mount)
            mounted = await original_mount(widget)
            attached.set()
            await release.wait()
            return mounted

        monkeypatch.setattr(panel, "mount_transcript_widget", gated_mount)
        task = asyncio.create_task(panel.add_answer_delta("a1", "Partial reply."))
        wait_attached = asyncio.create_task(attached.wait())
        try:
            done, _ = await asyncio.wait({wait_attached, task}, return_when=asyncio.FIRST_COMPLETED)
            if task in done:
                await task
                pytest.fail("Expected add_answer_delta to pause after attaching")
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        finally:
            wait_attached.cancel()
            release.set()
            if not task.done():
                task.cancel()
            await asyncio.gather(wait_attached, task, return_exceptions=True)

        await panel.add_interrupted()
        panel.agent_running = False
        await _settled(pilot)
        answer = panel.query_one(AgentMessage)
        assert answer.display and not answer.is_provisional and not answer.collapsed
        assert answer.text == "Partial reply."


async def test_hiding_reply_preview_clears_active_selection(monkeypatch: pytest.MonkeyPatch) -> None:
    async with ChatPanelApp(thinking_expanded=_on).run_test(size=(100, 30)) as pilot:
        panel = pilot.app.query_one(ChatPanel)
        await panel.add_user_message("prompt")
        await panel.add_answer_delta("a1", "Draft reply.")
        await _settled(pilot)
        preview = panel.query_one(AgentMessage)
        header = preview.query_one(_FoldRowHeader)
        selection = ChatSelectionController(pilot.app.screen)
        selection._panel = panel
        start = selection._leaf_anchor(panel, header, Offset(0, 0))
        end = selection._leaf_anchor(panel, header, Offset(10, 0))
        assert start is not None and end is not None
        assert selection._commit_range(panel, start, end)
        pilot.app.screen.selections = selection._project(panel)
        assert pilot.app.screen.selections
        clear_selection = Mock(wraps=pilot.app.screen.clear_selection)
        monkeypatch.setattr(pilot.app.screen, "clear_selection", clear_selection)

        await _think(panel, "r1", "Later thought.", finish=False)
        await _settled(pilot)
        assert preview.display

        panel.finish_thinking_segment("r1")
        await _settled(pilot)
        assert not preview.display
        assert not pilot.app.screen.selections
        assert clear_selection.call_count == 1


async def test_folded_reply_skips_repaints_when_rendered_title_is_unchanged(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = 10.0
    monkeypatch.setattr(messages_module, "time", SimpleNamespace(monotonic=lambda: now))
    async with ChatPanelApp(thinking_expanded=_on).run_test(size=(80, 12)) as pilot:
        panel = pilot.app.query_one(ChatPanel)
        await panel.add_user_message("prompt")
        await _read(panel, "c1", "/tmp/a.py")
        await panel.add_answer_delta("a1", "Draft reply.")
        await _settled(pilot)
        row = _row(panel)
        row.render()
        repaint = create_autospec(row.refresh, side_effect=row.refresh)
        monkeypatch.setattr(row, "refresh", repaint)

        row.automatic_refresh()
        row.automatic_refresh()
        assert repaint.call_count == 0

        await panel.add_answer_delta("a1", " More words to grow the token count.")
        row.automatic_refresh()
        assert repaint.call_count == 1
        assert repaint.call_args.kwargs == {"layout": False}


async def test_provisional_reply_uses_green_label_and_muted_metrics_folded_and_open() -> None:
    async with ChatPanelApp().run_test(size=(80, 16)) as pilot:
        panel = pilot.app.query_one(ChatPanel)
        await panel.add_user_message("prompt")
        await _read(panel, "c1", "/tmp/a.py")
        await panel.add_answer_delta("a1", "Draft reply.")
        await _settled(pilot)
        row = _row(panel)
        folded_text = row.render()
        assert any(span.style == row.text_style_of("liveprocessrow--reply") for span in folded_text.spans)

        panel._process_controller.set_live_row_collapsed(row, False)
        await _settled(pilot)
        preview = panel.query_one(AgentMessage)
        header = preview.query_one(_FoldRowHeader)
        rendered = header.render()
        assert rendered.plain.startswith("▸ Replying... (")
        label_style = header.get_component_rich_style("fold-row-header--label", partial=True)
        metrics_style = header.get_component_rich_style("fold-row-header--preview", partial=True)
        assert label_style.color != metrics_style.color
        assert any(span.style.color == label_style.color for span in rendered.spans if hasattr(span.style, "color"))
        assert any(span.style.color == metrics_style.color for span in rendered.spans if hasattr(span.style, "color"))


async def test_failed_answer_segment_detaches_preview_and_reveals_partial_reply() -> None:
    async with ChatPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(ChatPanel)
        await panel.add_user_message("prompt")
        await _read(panel, "c1", "/tmp/a.py")
        await panel.add_answer_delta("a1", "Partial reply before error.")
        await _settled(pilot)
        row = _row(panel)
        preview = panel.query_one(AgentMessage)
        assert _painted(row).startswith("▸ Replying...") and not preview.display

        panel.finish_answer_segment("a1", completed=False)
        await _settled(pilot)
        assert row.answering is None
        assert preview.display and not preview.is_provisional and not preview.collapsed
        assert _painted(row) == "▸ Reading /tmp/a.py"


async def test_explicitly_expanded_standalone_reply_stays_open_when_thinking_starts() -> None:
    async with ChatPanelApp(thinking_expanded=_on).run_test() as pilot:
        panel = pilot.app.query_one(ChatPanel)
        await panel.add_user_message("prompt")
        await panel.add_answer_delta("a1", "Opening reply text.")
        await _settled(pilot)
        preview = panel.query_one(AgentMessage)
        header = preview.query_one(_FoldRowHeader)
        await click_when_settled(pilot, header)
        await wait_for(lambda: not preview.collapsed, pilot=pilot, description="standalone reply opens")

        await _think(panel, "r1", "Later thought.", finish=False)
        await _settled(pilot)
        row = _row(panel)
        assert row.collapsed
        assert preview.display and not preview.collapsed
        assert _painted(row).startswith("▸ Thinking")

        # Finishing thinking summarizes the outer row so only the open reply shows Replying... and ticks.
        panel.finish_thinking_segment("r1")
        await _settled(pilot)
        assert _painted(row) == "▸ Activity"
        assert not row._work_running
        assert preview.display and not preview.collapsed and preview._reply_progress_timer is not None

        # Collapsing the inner reply folds it back into the process row as the single Replying... line.
        await click_when_settled(pilot, header)
        await _settled(pilot)
        assert not preview.display and preview.collapsed and preview._reply_progress_timer is None
        assert _painted(row).startswith("▸ Replying...") and row._work_running


@pytest.mark.parametrize(("locale", "label"), [("en", "Replying..."), ("zh-Hans", "正在回复…")])
async def test_folded_reply_stays_one_line_and_truncates_on_narrow_widths(locale: str, label: str) -> None:
    controller = LocaleController(Settings(locale=locale))
    app = LocalizedWidgetApp(lambda: ChatPanel(locale_controller=controller))
    app.locale_controller = controller
    async with app.run_test(size=(44, 14)) as pilot:
        panel = pilot.app.query_one(ChatPanel)
        await panel.add_user_message("prompt")
        await _read(panel, "c1", "/tmp/a.py")
        await panel.add_answer_delta("a1", "word " * 80)
        await _settled(pilot)
        row = _row(panel)
        wide = row._render_title()
        assert "\n" not in wide.plain
        assert 0 < wide.cell_len <= row.content_size.width
        assert wide.plain.startswith(f"▸ {label}")
        assert "100 token" in wide.plain

        row.styles.width = 16
        await _settled(pilot)
        narrow = row._render_title()
        assert "\n" not in narrow.plain
        assert 0 < narrow.cell_len <= row.content_size.width < 16
        assert narrow.plain.startswith(f"▸ {label[:4]}")
        assert narrow.plain.endswith("…")
