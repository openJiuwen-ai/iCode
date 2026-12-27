# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The chat sidebar and the shared subagent detail modal."""

from __future__ import annotations

import pytest
from rich.cells import cell_len
from textual.app import App, ComposeResult
from textual.widgets import Button, TabbedContent

from chrys.app.tui.screens.dialogs.confirm import ConfirmDialog
from chrys.app.tui.screens.dialogs.sub_agent_detail import SubAgentDetail
from chrys.app.tui.widgets.chat.agent_transcript_surface import AgentTranscriptSurface, TranscriptAssistantOp
from chrys.app.tui.widgets.chat.delegations import Delegation, SubAgentOpened
from chrys.app.tui.widgets.chat.messages import AgentMessage
from chrys.app.tui.widgets.sidebar.sub_agents import SubAgentList
from tests.support.tui_helpers import click_when_settled, resize_when_settled
from tests.support.waiting import wait_for


def test_long_task_summary_fits_the_dialog_without_a_log_marker() -> None:
    prompt = "核对" * 100
    run = Delegation("aaaaaa1", "Scan", prompt)
    assert run.summary.startswith("核对") and run.summary.endswith("…")
    assert cell_len(run.summary) <= 120
    assert run.prompt == prompt


class _ListApp(App):
    def __init__(self) -> None:
        super().__init__()
        self.opened: list[str] = []

    def compose(self) -> ComposeResult:
        yield SubAgentList()

    def on_sub_agent_opened(self, event: SubAgentOpened) -> None:
        assert event.from_sidebar
        self.opened.append(event.run_id)


@pytest.mark.asyncio
async def test_list_renders_clicks_by_id_and_hides_only_ended_runs() -> None:
    app = _ListApp()
    async with app.run_test(size=(58, 14)) as pilot:
        panel = app.query_one(SubAgentList)
        assert "No subagent tasks" in panel.render_line(6).text
        run = Delegation("aaaaaa1", "Scan", "audit sources", awaiting_approval=True)
        paused = Delegation("aaaaaa2", "Scan", "compile tests", status="paused")
        first = Delegation("aaaaaa3", "Scan", "old result", status="failed", ended=2)
        last = Delegation("aaaaaa4", "Scan", "latest result", status="completed", ended=7)
        panel.set_runs((first, paused, last, run))
        assert panel.border_title == "Subagents (1 running · 1 paused)"
        assert "Awaiting approval" in panel.render_line(0).text
        assert "compile tests" in panel.render_line(1).text
        assert "latest result" in panel.render_line(2).text
        await click_when_settled(pilot, panel, offset=(8, 2))
        assert app.opened == [paused.run_id]
        await click_when_settled(pilot, panel, offset=(50, 13))
        assert panel.virtual_size.height == 2
        panel.set_runs((first, last))
        assert "No active tasks" in panel.render_line(6).text
        await click_when_settled(pilot, panel, offset=(50, 13))
        assert panel.virtual_size.height == 2
        await resize_when_settled(pilot, 18, 14)
        assert "Completed" in panel.render_line(0).text
        assert panel.render_line(0).cell_length == 16
        assert "latest result" not in panel.render_line(0).text


@pytest.mark.asyncio
async def test_narrow_sidebar_distinguishes_matching_task_prefixes() -> None:
    app = _ListApp()
    async with app.run_test(size=(40, 9)) as pilot:
        panel = app.query_one(SubAgentList)
        first = Delegation("123456abc", "explore_agent", "核对仓库库存和预订量", status="completed", ended=1)
        second = Delegation("abcdef123", "explore_agent", first.prompt, status="completed", ended=2)
        panel.set_runs((first, second))
        for index, run in enumerate((second, first)):
            line = panel.render_line(index)
            assert line.cell_length == 38
            assert run.short_id in line.text and "核对仓库" in line.text and "Completed" in line.text
        await click_when_settled(pilot, panel, offset=(4, 1))
        assert app.opened == [second.run_id]


async def _no_replay(_file: str) -> None:
    raise AssertionError("a live record must use its own journal")


@pytest.mark.asyncio
async def test_running_stop_can_cross_a_pause_without_retargeting_the_ticket() -> None:
    actions = []

    async def on_action(run_id, action, ticket):
        actions.append((run_id, action, ticket))

    run = Delegation("aaaaaa1", "Scan", "audit sources", awaiting_approval=True, follow_up_of="previous")
    app = App()
    async with app.run_test() as pilot:
        detail = SubAgentDetail.from_run(run, loader=_no_replay, from_approval=True, on_action=on_action)
        await app.push_screen(detail)
        tabs = detail.query_one(TabbedContent)
        await wait_for(lambda: tabs.active == "tool-view-output" and not detail._copy_enabled, pilot=pilot)
        assert "Close details" in str(detail.query_one("#sub-agent-hint").render())
        assert "previous" in detail._raw_input and run.run_id in detail._raw_input
        assert not detail._copy_enabled
        assert len(detail.query(AgentTranscriptSurface)) == 1
        await click_when_settled(pilot, "#sub-agent-stop")
        await wait_for(lambda: isinstance(app.screen, ConfirmDialog) and app.screen.is_mounted, pilot=pilot)
        run.status = "paused"
        run.pause_event_id = "ticket"
        detail.update_run(run)
        await click_when_settled(pilot, "#confirm-yes")
        assert actions == [(run.run_id, "stop", "")]
        assert detail.query_one("#sub-agent-stop", Button).disabled
        await pilot.press("escape")
        await wait_for(lambda: not run.journal._subscribers, pilot=pilot)


@pytest.mark.asyncio
async def test_repeated_pause_disarms_old_confirmation_then_retry_preserves_transcript() -> None:
    actions = []

    async def on_action(run_id, action, ticket):
        actions.append((run_id, action, ticket))

    run = Delegation("one", "Scan", "audit", status="paused", pause_event_id="first")
    app = App()
    async with app.run_test() as pilot:
        detail = SubAgentDetail.from_run(run, loader=_no_replay, from_approval=False, on_action=on_action)
        await app.push_screen(detail)
        tabs = detail.query_one(TabbedContent)
        await wait_for(lambda: tabs.active == "tool-view-output", pilot=pilot)
        surface = detail.query_one(AgentTranscriptSurface)
        await click_when_settled(pilot, "#sub-agent-stop")
        await wait_for(lambda: isinstance(app.screen, ConfirmDialog) and app.screen.is_mounted, pilot=pilot)
        run.pause_event_id = "second"
        detail.update_run(run)
        await wait_for(lambda: app.screen is detail, pilot=pilot)
        assert actions == []
        await click_when_settled(pilot, "#sub-agent-retry")
        assert actions == [(run.run_id, "retry", "second")]
        assert detail.query_one("#sub-agent-retry", Button).disabled
        run.status, run.pause_event_id = "running", ""
        detail.update_run(run)
        await click_when_settled(pilot, "#sub-agent-stop")
        await wait_for(lambda: isinstance(app.screen, ConfirmDialog) and app.screen.is_mounted, pilot=pilot)
        run.status = "completed"
        run.card_text = "Reviewed answer"
        run.journal.record(TranscriptAssistantOp(run.card_text, final=True))
        detail.update_run(run)
        await wait_for(lambda: app.screen is detail and bool(surface.query(AgentMessage)), pilot=pilot)
        assert actions == [(run.run_id, "retry", "second")]
        assert not detail.query_one("#sub-agent-buttons").display
        assert detail._raw_output == surface.query_one(AgentMessage).text == run.card_text
        assert detail._copy_enabled
        assert tabs.active == "tool-view-output"
        await pilot.press("q")
        await wait_for(lambda: not run.journal._subscribers, pilot=pilot)


@pytest.mark.asyncio
@pytest.mark.parametrize("card_text", ["Reviewed answer", ""])
async def test_terminal_detail_copies_only_the_reviewed_card_or_marks_missing(monkeypatch, card_text):
    from chrys.service.session.sub_agent_transcript import PersistedSubAgentTranscript

    copied = []
    loaded = []

    def copy(_app, payload, *, max_terminal_bytes):
        copied.append(payload)
        return True

    async def replay(log_file):
        loaded.append(log_file)
        return PersistedSubAgentTranscript()

    async def on_action(run_id, action, ticket):
        raise AssertionError("recorded runs have no controls")

    monkeypatch.setattr("chrys.app.tui.screens.dialogs.tool_view.copy_text_to_clipboards", copy)
    run = Delegation("done", "Scan", "audit", log_file="done.json", status="completed", card_text=card_text)
    app = App()
    async with app.run_test() as pilot:
        detail = SubAgentDetail.from_run(run, loader=replay, from_approval=False, on_action=on_action)
        await app.push_screen(detail)
        tabs = detail.query_one(TabbedContent)
        await wait_for(
            lambda: tabs.active == "tool-view-output" and bool(detail.query(AgentMessage)) == bool(card_text),
            pilot=pilot,
        )
        assert loaded == ["done.json"]
        assert not detail.query_one("#sub-agent-buttons").display
        assert detail.query_one("#sub-agent-hint").display is (not card_text)
        await pilot.press("c")
        assert copied == ([card_text] if card_text else [])
        if card_text:
            assert [message.text for message in detail.query(AgentMessage)] == [card_text]
        tabs.active = "tool-view-input"
        await pilot.press("c")
        assert run.prompt in copied[-1] and run.run_id in copied[-1]


@pytest.mark.asyncio
async def test_timer_refreshes_visible_active_rows_and_reveals_a_moved_run(monkeypatch):
    app = _ListApp()
    async with app.run_test(size=(48, 9)) as pilot:
        panel = app.query_one(SubAgentList)
        run = Delegation("move", "Inspect", "long-running task")
        ended = tuple(Delegation(str(i), "Check", str(i), status="completed", ended=i) for i in range(90))
        panel.set_runs((run, *ended))
        await wait_for(lambda: panel.max_scroll_y > 0, pilot=pilot)
        refreshed = []
        monkeypatch.setattr(panel, "refresh_lines", lambda start, count: refreshed.append((start, count)))
        panel._tick()
        assert refreshed == [(0, 1)]
        panel.scroll_end(animate=False)
        await wait_for(lambda: panel.scroll_offset.y > 0, pilot=pilot)
        panel._tick()
        assert refreshed == [(0, 1)]
        panel.reveal(run.run_id)
        await wait_for(lambda: panel.scroll_offset.y == 0, pilot=pilot)
        assert "long-running task" in panel.render_line(0).text
