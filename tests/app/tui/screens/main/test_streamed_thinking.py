# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A main turn's thinking shows as it streams, folded; each new segment starts as a one-line row."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING

import pytest
from textual.widgets import Static

from chrys.app.tui.widgets.chat.live_process_row import LiveProcessRow
from chrys.app.tui.widgets.chat.messages import AgentMessage, InterruptedMessage, ThinkingMessage
from chrys.app.tui.widgets.chat.panel import ChatPanel
from chrys.app.tui.widgets.chat.process_block import ProcessBlock
from chrys.app.tui.widgets.chat.waiting_row import WaitingRow
from chrys.app.tui.widgets.chrome.input_bar import InputBar
from chrys.app.tui.widgets.chrome.status_bar import STATUS_RESUMING, STATUS_THINKING, StatusBar
from chrys.app.tui.widgets.loading import ChrysLoadingIndicator
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import (
    AgentThinking,
    Error,
    InvocationContentAbandoned,
    InvocationContentDelta,
    InvocationContentFinished,
    InvocationMessage,
    InvocationToolCallResult,
    InvocationToolCallStart,
    TurnStarted,
    UserRetry,
)
from chrys.foundation.models.invocations import InvocationOrigin
from tests.support.pipeline_helpers import make_mock_settings_and_registry
from tests.support.tui_app_harness import SessionGenerationEngine, make_chrys_app
from tests.support.tui_helpers import click_when_settled
from tests.support.waiting import wait_for

if TYPE_CHECKING:
    from pathlib import Path

    from chrys.foundation.models.invocations import ContentChannel

_ORIGIN = InvocationOrigin("turn", "s1", "turn-1", None)


def _delta(segment_id: str, text: str, channel: ContentChannel = "reasoning") -> InvocationContentDelta:
    return InvocationContentDelta(origin=_ORIGIN, session_id="s1", segment_id=segment_id, channel=channel, text=text)


def _finished(segment_id: str, channel: ContentChannel = "reasoning") -> InvocationContentFinished:
    return InvocationContentFinished(
        origin=_ORIGIN, session_id="s1", segment_id=segment_id, channel=channel, status="completed"
    )


def _thinking(panel: ChatPanel) -> list[str]:
    return [message.text for message in panel.query(ThinkingMessage)]


async def test_thinking_streams_folded_above_the_answer_and_stays_folded_after_the_process_opens(
    tmp_path: Path,
) -> None:
    bus = EventBus()
    app = make_chrys_app(tmp_path, engine=SessionGenerationEngine(), event_bus=bus)
    async with app.run_test(size=(120, 36)) as pilot:
        main = app._main_screen
        assert main is not None
        panel = main.query_one(ChatPanel)
        main._set_agent_running(True)

        for event in (_delta("r1", "Looking "), _delta("r1", "closer.")):
            await bus.publish(event, raise_handler_errors=True)
        await wait_for(lambda: _thinking(panel) == ["Looking closer."], pilot=pilot, description="thinking mounted")
        (first,) = panel.query(ThinkingMessage)
        assert first.collapsed is True
        assert first.process_hidden

        for event in (
            _finished("r1"),
            _delta("a1", "Answer.", channel="answer"),
            _finished("a1", channel="answer"),
        ):
            await bus.publish(event, raise_handler_errors=True)
        await wait_for(lambda: len(panel.query(AgentMessage)) == 1, pilot=pilot, description="answer mounted")
        (answer,) = panel.query(AgentMessage)
        assert panel.children.index(first) < panel.children.index(answer)

        await click_when_settled(pilot, panel.query_one(LiveProcessRow))
        await bus.publish(_delta("r2", "Still folded."), raise_handler_errors=True)
        await wait_for(lambda: len(_thinking(panel)) == 2, pilot=pilot, description="second thinking mounted")
        second = panel.query(ThinkingMessage).last()
        assert (first.collapsed, second.collapsed) == (True, True)

        await bus.publish(_finished("r2"), raise_handler_errors=True)
        await bus.publish(
            InvocationMessage(origin=_ORIGIN, session_id="s1", text="Answer.", is_final=True),
            raise_handler_errors=True,
        )
        await wait_for(lambda: not main.agent_running_state, pilot=pilot, description="turn completed")
        assert _thinking(panel) == ["Looking closer.", "Still folded."]


async def test_a_retry_that_gives_up_thinking_while_the_prompt_mounts_removes_it_in_order(tmp_path: Path) -> None:
    """Events that wait for the user bubble replay in arrival order, so the removal follows the text it removes."""
    bus = EventBus()
    app = make_chrys_app(tmp_path, engine=SessionGenerationEngine(), event_bus=bus)
    async with app.run_test(size=(120, 36)):
        main = app._main_screen
        assert main is not None
        panel = main.query_one(ChatPanel)
        main._set_agent_running(True)
        main._state.render_gate.begin()

        for event in (
            _delta("r1", "Given up."),
            InvocationContentAbandoned(origin=_ORIGIN, session_id="s1", segment_ids=("r1",)),
            _delta("r2", "Thinking again."),
            _finished("r2"),
        ):
            await bus.publish(event, raise_handler_errors=True)
        assert _thinking(panel) == []

        await main._input_flow.flush_deferred_agent_messages()

        assert _thinking(panel) == ["Thinking again."]


async def test_slash_fold_hides_streaming_thought_until_the_process_reopens(tmp_path: Path) -> None:
    app = make_chrys_app(tmp_path, engine=SessionGenerationEngine(), event_bus=EventBus())
    async with app.run_test(size=(80, 20)) as pilot:
        panel = app.screen.query_one(ChatPanel)
        panel.agent_running = True
        await panel.add_user_message("prompt")
        await panel.add_thinking_delta("r1", "reasoning", "Open streaming thought.")
        row = panel.query_one(LiveProcessRow)
        await click_when_settled(pilot, row)
        thought = panel.query_one(ThinkingMessage)
        await click_when_settled(pilot, thought.query_one(".fold-row-header"))

        def painted() -> str:
            return "\n".join(strip.text for strip in app.screen._compositor.render_strips())

        await wait_for(lambda: "Open streaming thought." in painted(), pilot=pilot, description="thought body painted")
        bar = app.screen.query_one(InputBar)
        bar.focus_input()
        await pilot.press("slash", "f", "o", "l", "d", "enter")
        await wait_for(
            lambda: row.collapsed and not thought.display and "Open streaming thought." not in painted(),
            pilot=pilot,
            description="folded process hides its streaming thought body",
        )
        assert not thought.collapsed
        await panel.add_thinking_delta("r1", "reasoning", "\n\nMore while folded.")
        assert "More while folded." not in painted()

        bar.focus_input()
        await pilot.press("slash", "f", "o", "l", "d", "enter")
        await wait_for(
            lambda: not row.collapsed and "More while folded." in painted(),
            pilot=pilot,
            description="reopening shows the previously expanded thought and its new text",
        )
        assert not thought.collapsed
        await panel.add_thinking_delta("r1", "reasoning", "\n\nStill going.")
        await wait_for(lambda: "Still going." in painted(), pilot=pilot, description="reopened thought keeps streaming")

        panel.finish_thinking_segment("r1")
        bar.focus_input()
        await pilot.press("slash", "f", "o", "l", "d", "enter")
        await wait_for(
            lambda: row.collapsed and "Still going." not in painted(),
            pilot=pilot,
            description="a finished thought also hides when the process folds",
        )


@pytest.mark.parametrize(
    ("previous", "activity"),
    [
        ("waiting-row", "tool"),
        ("thinking-only", "answer"),
        ("stopped-process", "reasoning"),
        ("waiting-row", "rejected"),
        ("thinking-only", "rejected"),
        ("stopped-process", "rejected"),
    ],
)
async def test_continue_shows_waiting_feedback_until_new_activity(tmp_path: Path, previous: str, activity: str) -> None:
    bus = EventBus()
    entered = asyncio.Event()
    release = asyncio.Event()

    async def admit(event: UserRetry) -> None:
        entered.set()
        await release.wait()
        event.accepted = activity != "rejected"
        if not event.accepted:
            await bus.publish(Error(code="retry_missing_user_anchor", message="Cannot continue."))

    await bus.subscribe(UserRetry, admit)
    settings, registry = make_mock_settings_and_registry()
    app = make_chrys_app(
        tmp_path, engine=SessionGenerationEngine(), event_bus=bus, settings=settings, model_registry=registry
    )
    app.animation_level = "none"
    async with app.run_test(size=(100, 28)) as pilot:
        main = app._main_screen
        assert main is not None
        panel = main.query_one(ChatPanel)
        status = main.query_one(StatusBar)
        waiting = panel.query_one(WaitingRow)
        main._set_agent_running(True)
        status.start_run()
        status.add_tool_call()
        await panel.add_user_message("Check the changes.")
        if previous != "waiting-row":
            await panel.add_thinking_delta("before-stop", "reasoning", "Earlier thought.")
        if previous == "stopped-process":
            await panel.add_tool_start("c1", "inspect", "")
        await pilot.press("escape")
        await click_when_settled(pilot, "#confirm-yes")
        await wait_for(
            lambda: bool(panel.query(InterruptedMessage)) and main.query_one(InputBar).retry_mode,
            pilot=pilot,
            description="the stopped turn can continue",
        )

        card = panel.query_one(InterruptedMessage)
        button = card.query_one(".status-action-btn")

        def screen_text() -> str:
            return "\n".join(strip.text for strip in app.screen._compositor.render_strips())

        def chat_shows_waiting_feedback() -> bool:
            area = panel.region
            expected = "•" if previous == "waiting-row" else "▸ Resuming"
            return any(
                line[area.x : area.right].strip(" │") == expected
                for line in screen_text().splitlines()[area.y : area.bottom]
            )

        def both_surfaces_show_waiting() -> bool:
            return chat_shows_waiting_feedback() and status.query_one(ChrysLoadingIndicator).visible

        try:
            await click_when_settled(pilot, button)
            await wait_for(entered.is_set, pilot=pilot, description="Continue waits for backend admission")
            await wait_for(
                both_surfaces_show_waiting,
                pilot=pilot,
                description="the chat waiting feedback and bottom indicator paint during admission",
            )
            assert not str(status.query_one("#status-trail", Static).content)
            assert not main._state.run.agent_running and button.disabled
            if previous != "waiting-row":
                assert not waiting.display
                assert "Earlier thought." not in screen_text() and "1 tool call" not in screen_text()
            if previous == "stopped-process" and activity == "reasoning":
                block = panel.query_one(ProcessBlock)
                await click_when_settled(pilot, block)
                assert not block.collapsed and block.render().plain.startswith("▾ 1 tool call")
                await wait_for(
                    lambda: not chat_shows_waiting_feedback() and status.query_one(ChrysLoadingIndicator).visible,
                    pilot=pilot,
                )
                await click_when_settled(pilot, block)
                await wait_for(both_surfaces_show_waiting, pilot=pilot)
        finally:
            release.set()

        if activity == "rejected":
            await wait_for(
                lambda: not button.disabled and not chat_shows_waiting_feedback(),
                pilot=pilot,
                description="refusal restores the original card and title",
            )
            assert card.display and not main._state.run.agent_running
            if previous != "waiting-row":
                original = "▸ Activity" if previous == "thinking-only" else "▸ 1 tool call"
                assert original in screen_text()
            return

        await wait_for(
            lambda: (
                main._state.run.agent_running
                and not main._state.render_gate.active
                and status.status == STATUS_RESUMING.bind()
                and both_surfaces_show_waiting()
            ),
            pilot=pilot,
            description="the accepted Continue is still waiting before TurnStarted",
        )
        assert panel.query(InterruptedMessage)

        session_id = main.chat_session_id
        await bus.publish(TurnStarted(session_id=session_id, turn_number=1, is_retry=True), raise_handler_errors=True)
        row = panel.query_one(LiveProcessRow) if previous != "waiting-row" else None
        assert not panel.query(InterruptedMessage)

        await bus.publish(AgentThinking(session_id=session_id), raise_handler_errors=True)
        await bus.publish(_delta("new", " "), raise_handler_errors=True)
        if previous == "stopped-process":
            await bus.publish(
                InvocationToolCallResult(origin=_ORIGIN, session_id=session_id, call_id="c1", tool_name="inspect"),
                raise_handler_errors=True,
            )
        assert status.snapshot()["status"] == status.status == STATUS_RESUMING.bind()
        if row is not None:
            assert row.render().plain.strip() == "▸ Resuming"
            assert not waiting.display
            await click_when_settled(pilot, row)
            # An open section keeps its own title; only the folded line shows the resume label.
            assert row.render().plain.strip().startswith("▾ ")
            assert ("tool call" if previous == "stopped-process" else "Activity") in row.render().plain
            thought = panel.query_one(ThinkingMessage)
            assert thought.display
            if previous == "thinking-only":
                await wait_for(
                    lambda: waiting.display and waiting.region.y >= thought.region.bottom,
                    pilot=pilot,
                    description="the continued lone thought waits on an ordinary line below its details",
                )
                assert waiting.styles.border_left[0] == "solid"
            else:
                assert not waiting.display

            await click_when_settled(pilot, row)
            assert row.render().plain.strip() == "▸ Resuming"
            assert not waiting.display
            if previous == "thinking-only":
                await click_when_settled(pilot, row)
                await wait_for(lambda: waiting.display, pilot=pilot, description="the reopened section shows the dot")
        else:
            assert waiting.display and waiting.render().plain.strip(" │\n") == "•"
            assert waiting.styles.border_left[0] == "solid"

        if activity == "tool":
            await bus.publish(
                InvocationToolCallStart(origin=_ORIGIN, session_id=session_id, call_id="c2", tool_name="inspect"),
                raise_handler_errors=True,
            )
        elif activity == "answer":
            await bus.publish(_delta("new", "The new reply.", "answer"), raise_handler_errors=True)
        else:
            await bus.publish(_delta("new", "A new thought."), raise_handler_errors=True)
        assert status.status != STATUS_RESUMING.bind()
        assert status.resume_label is None
        assert not waiting.display
        if row is not None:
            assert "Resuming" not in row.render().plain
        if activity == "reasoning":
            # The first non-blank thinking text is what changes the waiting title to Thinking.
            assert status.status == STATUS_THINKING.bind()
            if row is not None:
                assert "Thinking" in row.render().plain


async def test_continue_shows_resuming_while_waiting_for_the_transcript(tmp_path: Path) -> None:
    async def resume(event: UserRetry) -> None:
        event.accepted = True

    bus = EventBus()
    await bus.subscribe(UserRetry, resume)
    settings, registry = make_mock_settings_and_registry()
    app = make_chrys_app(
        tmp_path, engine=SessionGenerationEngine(), event_bus=bus, settings=settings, model_registry=registry
    )
    app.animation_level = "none"
    async with app.run_test(size=(100, 30)) as pilot:
        main = app._main_screen
        assert main is not None
        panel = main.query_one(ChatPanel)
        bar = main.query_one(InputBar)
        status = main.query_one(StatusBar)
        waiting = panel.query_one(WaitingRow)
        main._set_agent_running(True)
        status.start_run()
        await panel.add_user_message("Check this turn.")
        await panel.add_thinking_delta("r1", "reasoning", "The original thought.")
        await pilot.press("escape")
        await click_when_settled(pilot, "#confirm-yes")
        await wait_for(lambda: bool(panel.query(InterruptedMessage)) and bar.retry_mode, pilot=pilot)

        stopped = panel.query_one(ProcessBlock)
        button = panel.query_one(InterruptedMessage).query_one(".status-action-btn")
        async with panel._turn_completion_lock:
            await click_when_settled(pilot, button)
            # Run admission can precede the end of another widget's batch. The
            # app must be free to paint Resuming *before* we release the lock.
            await wait_for(
                lambda: main._state.run.agent_running and app._batch_count == 0,
                pilot=pilot,
                description="Continue can repaint while the transcript is locked",
            )
            assert not panel.query(LiveProcessRow)
            assert stopped.render().plain.strip() == "▸ Resuming"
            assert not waiting.display
            assert app._batch_count == 0
            assert status.query_one(ChrysLoadingIndicator).visible

        await wait_for(lambda: bool(panel.query(LiveProcessRow)), pilot=pilot)
        assert panel.query_one(LiveProcessRow).render().plain.strip() == "▸ Resuming"


async def test_escape_keeps_the_thinking_above_the_answer_as_while_running(tmp_path: Path) -> None:
    app = make_chrys_app(tmp_path, engine=SessionGenerationEngine(), event_bus=EventBus())
    async with app.run_test(size=(100, 28)) as pilot:
        main = app._main_screen
        assert main is not None
        panel = main.query_one(ChatPanel)
        await panel.add_user_message("prompt")
        main._set_agent_running(True)
        await panel.add_answer_delta("a1", "First.")
        panel.finish_answer_segment("a1", completed=True)
        await panel.add_thinking_delta("r1", "reasoning", "Later thought.")
        await click_when_settled(pilot, panel.query_one(LiveProcessRow))
        await pilot.press("escape")
        await click_when_settled(pilot, "#confirm-yes")
        await wait_for(
            lambda: bool(panel.query(InterruptedMessage)) and not panel.query(LiveProcessRow),
            pilot=pilot,
            description="interrupted turn without its live title",
        )
        answer = panel.query_one(AgentMessage)
        thought = panel.query_one(ThinkingMessage)
        # The stopped turn keeps its running shape: the folded step above, the reply below.
        assert answer.display and thought.display and thought.region.y < answer.region.y
