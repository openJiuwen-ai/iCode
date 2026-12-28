# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A main turn's answer shows as its deltas arrive, and the final completion snapshot never repeats it."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import TYPE_CHECKING
from unittest.mock import create_autospec

import pytest
from textual.widgets import Button

from chrys.app.tui.widgets.chat.live_process_row import LiveProcessRow
from chrys.app.tui.widgets.chat.messages import (
    AgentMessage,
    ErrorMessage,
    InterruptedMessage,
    RetryMessage,
    _FoldRowHeader,
)
from chrys.app.tui.widgets.chat.messages import (
    UserMessage as TranscriptUserMessage,
)
from chrys.app.tui.widgets.chat.panel import ChatPanel
from chrys.app.tui.widgets.chat.process_block import ProcessBlock
from chrys.app.tui.widgets.chat.tool_call import ToolGroup
from chrys.app.tui.widgets.chrome import status_bar as status_bar_module
from chrys.app.tui.widgets.chrome.status_bar import StatusBar
from chrys.app.tui.widgets.markdown.widget import VirtualizedMarkdown
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import (
    ContextCompressed,
    InvocationAnswerWithdrawn,
    InvocationContentAbandoned,
    InvocationContentDelta,
    InvocationContentFinished,
    InvocationMessage,
    InvocationRetryAttempt,
    InvocationSteered,
    InvocationToolCallStart,
    SessionNew,
    SessionRestore,
    UserInjectResult,
    UserInterrupt,
    UserMessage,
    UserRetry,
)
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.kernel import AgentResponse, AgentSession, ChatResponse, ChatResponseUpdate, Content
from chrys.orchestration.engine.run.bindings import TurnBindings
from chrys.orchestration.invoker.content_projection import ContentProjector
from chrys.orchestration.invoker.kernel import KernelConversation
from chrys.orchestration.invoker.origin import BoundEmitter
from chrys.service.agent_middleware import InterruptMiddleware
from tests.app.tui.screens.test_prompt_shortcut_send import running_session, send_plain, turn_finished
from tests.app.tui.widgets.chat.test_live_process_row import _painted, _read, _settled
from tests.app.tui.widgets.chat.test_stopped_turn_folding import _hold_replay_before_prompt
from tests.support.tui_app_harness import SessionGenerationEngine, make_chrys_app
from tests.support.tui_helpers import ChatPanelApp, click_when_settled
from tests.support.waiting import ENGINE_TURN_TIMEOUT, wait_for

if TYPE_CHECKING:
    from pathlib import Path

    from textual.widget import Widget

    from tests.support.engines import AgentEngineFactory

_ORIGIN = InvocationOrigin("turn", "s1", "turn-1", None)


def _shown(panel: ChatPanel) -> list[str]:
    """The text in each mounted answer or preview."""
    return [message.text for message in panel.query(AgentMessage)]


async def test_streamed_answer_text_shows_before_the_final_message_and_once_after_it(tmp_path: Path) -> None:
    bus = EventBus()
    app = make_chrys_app(tmp_path, engine=SessionGenerationEngine(), event_bus=bus)
    async with app.run_test(size=(120, 36)) as pilot:
        main = app._main_screen
        assert main is not None
        panel = main.query_one(ChatPanel)
        main._set_agent_running(True)

        for text in ("Streaming ", "answer"):
            await bus.publish(
                InvocationContentDelta(
                    origin=_ORIGIN, session_id="s1", segment_id="seg-1", channel="answer", text=text
                ),
                raise_handler_errors=True,
            )
        await wait_for(
            lambda: _shown(panel) == ["Streaming answer"],
            pilot=pilot,
            description="streamed answer rendered before the final message",
        )
        (streaming,) = panel.query(AgentMessage)
        preview = streaming.query_one(_FoldRowHeader)
        await wait_for(
            lambda: preview.render().plain == "▸ Replying... (4 tokens)",
            pilot=pilot,
            description="reply progress appears in the transcript row",
        )
        assert streaming.collapsed and not streaming.query(VirtualizedMarkdown)
        assert streaming.has_class("--provisional")
        assert main.agent_running_state is True

        await click_when_settled(pilot, preview)
        await wait_for(
            lambda: any(
                body.display and body.shown_source == "Streaming answer"
                for body in streaming.query(VirtualizedMarkdown)
            ),
            pilot=pilot,
            description="clicking reply progress opens the streamed Markdown",
        )
        assert preview.render().plain.startswith("▾ Replying...")
        body = streaming.query_one(VirtualizedMarkdown)
        await bus.publish(_delta("seg-1", " **keeps growing**"), raise_handler_errors=True)
        expanded_text = "Streaming answer **keeps growing**"
        await wait_for(
            lambda: body.display and body.shown_source == expanded_text,
            pilot=pilot,
            description="the open reply updates while new text arrives",
        )

        await click_when_settled(pilot, preview)
        assert streaming.collapsed and not body.display
        final_text = expanded_text + " while folded."
        await bus.publish(_delta("seg-1", " while folded."), raise_handler_errors=True)
        assert body.source == expanded_text
        await click_when_settled(pilot, preview)
        await wait_for(
            lambda: body.display and body.shown_source == final_text,
            pilot=pilot,
            description="reopening the reply shows the text received while folded",
        )

        await bus.publish(
            InvocationContentFinished(
                origin=_ORIGIN, session_id="s1", segment_id="seg-1", channel="answer", status="completed"
            ),
            raise_handler_errors=True,
        )
        assert streaming.has_class("--provisional"), "a closed segment may still be intermediate"
        await bus.publish(
            InvocationMessage(origin=_ORIGIN, session_id="s1", text=final_text, is_final=True),
            raise_handler_errors=True,
        )
        await wait_for(
            lambda: not main.agent_running_state and not streaming.is_attached,
            pilot=pilot,
            description="turn completed and the preview was removed",
        )
        answer = panel.query_one(AgentMessage)
        assert answer.segment_ids == {"seg-1"}
        assert not answer.collapsed and not answer.has_class("--provisional")
        assert answer.styles.border_left[0] == "thick"
        assert answer.query_one(VirtualizedMarkdown).source == final_text
        assert _shown(panel) == [final_text]
        assert panel.current_turn_children()[-1] is answer


async def test_stop_during_final_reply_mount_keeps_one_successful_reply_after_reopen(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        panel = session.main.query_one(ChatPanel)
        final_mount = session.hold()
        stop_checked = asyncio.Event()
        mount_widget = panel.mount_transcript_widget
        publish_interrupt = session.main._input_flow.publish_interrupt

        async def hold_final_mount(widget: Widget) -> bool:
            attached = await mount_widget(widget)
            if isinstance(widget, AgentMessage) and not widget.is_provisional:
                await final_mount.pass_through()
            return attached

        async def observe_stop() -> None:
            try:
                await publish_interrupt()
            finally:
                stop_checked.set()

        def assert_reply_at_turn_end() -> None:
            (answer,) = panel.query(AgentMessage)
            assert answer.text == "Done."
            assert panel.current_turn_children()[-1] is answer
            assert not panel.query(InterruptedMessage)

        monkeypatch.setattr(panel, "mount_transcript_widget", hold_final_mount)
        monkeypatch.setattr(session.main._input_flow, "publish_interrupt", observe_stop)
        await send_plain(session, "Finish the turn", typed=False)
        await wait_for(
            final_mount.entered.is_set,
            pilot=session.pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="accepted final reply still mounting",
        )
        assert session.bar.agent_running
        try:
            await click_when_settled(session.pilot, "#send-btn")
            await wait_for(stop_checked.is_set, pilot=session.pilot, description="Stop checked while the reply mounts")
        finally:
            final_mount.release()
        await turn_finished(session)
        assert_reply_at_turn_end()
        assert session.seen.of(UserInterrupt) == []

        original = session.session_id()
        await session.bus.publish(SessionNew(), raise_handler_errors=True)
        assert session.engine.session.session_id != original
        assert not panel.query(AgentMessage)
        await session.bus.publish(SessionRestore(session_id=original), raise_handler_errors=True)
        assert session.engine.session.session_id == original
        await panel.wait_replay_complete()
        assert_reply_at_turn_end()


async def test_a_late_context_fold_keeps_only_the_last_streamed_segment_as_the_final_reply(tmp_path: Path) -> None:
    bus = EventBus()
    app = make_chrys_app(tmp_path, engine=SessionGenerationEngine(), event_bus=bus)
    async with app.run_test(size=(120, 36)) as pilot:
        main = app._main_screen
        assert main is not None
        panel = main.query_one(ChatPanel)
        main._set_agent_running(True)
        await panel.add_user_message("Check the tests.")
        updates = [
            ChatResponseUpdate(contents=[Content.from_text("The checks ran. ")], role="assistant"),
            ChatResponseUpdate(contents=[Content.from_text_reasoning(text="Check the totals.")]),
            ChatResponseUpdate(contents=[Content.from_text("All tests passed.")]),
        ]
        emitter = BoundEmitter(bus, _ORIGIN)
        projector = ContentProjector(emitter)
        for update in updates:
            await projector.on_update(update)
        response = ChatResponse.from_updates(updates)
        await projector.response_ready(response)
        await bus.publish(
            ContextCompressed(session_id="s1", compressed_context_id="fold", summary="Earlier work", freed_messages=3),
            raise_handler_errors=True,
        )
        bindings = object.__new__(TurnBindings)
        bindings._bound_emitter = emitter
        bindings._interrupt = InterruptMiddleware()
        bindings.backend = create_autospec(KernelConversation, instance=True, active_abort_cause=None)
        bindings._session = AgentSession(session_id=_ORIGIN.session_id)
        bindings._session_id = _ORIGIN.session_id
        await bindings._publish_response_text(AgentResponse(messages=response.messages))
        await pilot.pause()

        assert _shown(panel) == ["The checks ran.", "All tests passed."]
        earlier, answer = panel.query(AgentMessage)
        assert earlier.has_class("--intermediate")
        assert answer.is_process_final and panel.current_turn_children()[-1] is answer


async def test_an_injection_during_a_streamed_segment_keeps_the_complete_reply_together(tmp_path: Path) -> None:
    bus = EventBus()
    app = make_chrys_app(tmp_path, engine=SessionGenerationEngine(), event_bus=bus)
    async with app.run_test(size=(120, 36)) as pilot:
        main = app._main_screen
        assert main is not None
        panel = main.query_one(ChatPanel)
        main._set_agent_running(True)
        await panel.add_user_message("Check the tests.")

        await bus.publish(_delta("answer", "The checks ran. "), raise_handler_errors=True)
        await bus.publish(
            UserInjectResult(session_id="s1", text="Check the docs too.", consumed=True), raise_handler_errors=True
        )
        await bus.publish(_delta("answer", "All tests passed."), raise_handler_errors=True)
        await bus.publish(
            InvocationContentFinished(
                origin=_ORIGIN, session_id="s1", segment_id="answer", channel="answer", status="completed"
            ),
            raise_handler_errors=True,
        )
        await bus.publish(
            InvocationMessage(
                origin=_ORIGIN, session_id="s1", text="The checks ran. All tests passed.", segment_id="answer"
            ),
            raise_handler_errors=True,
        )

        assert _shown(panel) == ["The checks ran. All tests passed."]
        answer = panel.query_one(AgentMessage)
        assert answer.is_process_final and panel.current_turn_children()[-1] is answer
        await wait_for(
            lambda: answer.query_one(VirtualizedMarkdown).shown_source == answer.text,
            pilot=pilot,
            description="the complete reply is rendered below the injection",
        )


@pytest.mark.parametrize("ending", ["complete", "tool", "interrupt"])
async def test_a_late_injection_keeps_a_folded_reply_streaming_below_it(tmp_path: Path, ending: str) -> None:
    bus = EventBus()
    app = make_chrys_app(tmp_path, engine=SessionGenerationEngine(), event_bus=bus)
    async with app.run_test(size=(120, 36)):
        main = app._main_screen
        assert main is not None
        panel = main.query_one(ChatPanel)
        main._set_agent_running(True)
        await panel.add_user_message("Check the changes.")
        await bus.publish(
            InvocationContentDelta(
                origin=_ORIGIN, session_id="s1", segment_id="thought", channel="reasoning", text="Check the tests."
            ),
            raise_handler_errors=True,
        )
        await bus.publish(_delta("answer", "I found two issues."), raise_handler_errors=True)
        row = panel.query_one(LiveProcessRow)
        preview = panel.query_one(AgentMessage)
        assert "Replying" in row.render().plain and not preview.display

        await bus.publish(
            UserInjectResult(session_id="s1", text="Only check tests.", consumed=True), raise_handler_errors=True
        )
        note = panel.mounted_user_messages()[-1]
        await bus.publish(_delta("answer", " "), raise_handler_errors=True)
        assert not preview.display
        await bus.publish(_delta("answer", "The first is missing coverage."), raise_handler_errors=True)
        assert panel.query_one(AgentMessage) is preview and preview.display
        assert preview.text == "I found two issues. The first is missing coverage."
        children = panel.current_turn_children()
        assert children.index(row) < children.index(note) < children.index(preview)
        assert row.render().plain.strip() == "▸ Activity"

        if ending == "tool":
            await _read(panel, "read-tests", "tests/test_example.py")
            await bus.publish(_delta("final", "Done."), raise_handler_errors=True)
            await bus.publish(
                InvocationMessage(origin=_ORIGIN, session_id="s1", text="Done.", segment_id="final", is_final=True),
                raise_handler_errors=True,
            )
            owner = panel._process_controller.owner_of(preview)
            assert isinstance(owner, ProcessBlock) and owner.segment_index == 1
        elif ending == "interrupt":
            await panel.add_interrupted()
            assert preview.display and not preview.is_provisional
        else:
            await bus.publish(
                InvocationMessage(
                    origin=_ORIGIN, session_id="s1", text=preview.text, segment_id="answer", is_final=True
                ),
                raise_handler_errors=True,
            )
            (preview,) = panel.query(AgentMessage)
            assert preview.display and not preview.is_provisional
        children = panel.current_turn_children()
        assert children.index(note) < children.index(preview)


@pytest.mark.parametrize("steer", [False, True], ids=["queued", "send-now"])
async def test_a_consumed_injection_summarizes_previous_activity_before_an_interrupt(
    tmp_path: Path, steer: bool
) -> None:
    bus = EventBus()
    app = make_chrys_app(tmp_path, engine=SessionGenerationEngine(), event_bus=bus)
    async with app.run_test(size=(120, 36)) as pilot:
        main = app._main_screen
        assert main is not None
        panel = main.query_one(ChatPanel)
        main._set_agent_running(True)
        await panel.add_user_message("Check the changes.")
        await _read(panel, "first", "src/a.py")
        await _read(panel, "second", "src/b.py")
        row = panel.query_one(LiveProcessRow)
        await wait_for(lambda: "src/b.py" in _painted(row), pilot=pilot, description="latest activity paints")

        await bus.publish(
            UserInjectResult(session_id="s1", text="Unused note.", consumed=False),
            raise_handler_errors=True,
        )
        assert "src/b.py" in _painted(row)
        assert len(panel.query(TranscriptUserMessage)) == 1

        if steer:
            await bus.publish(InvocationSteered(origin=_ORIGIN, session_id="s1"), raise_handler_errors=True)
            assert "src/b.py" in _painted(row)

        await bus.publish(
            UserInjectResult(session_id="s1", text="Just check src.", consumed=True),
            raise_handler_errors=True,
        )
        note = panel.mounted_user_messages()[-1]
        summary = "▸ 2 tool calls: 2 reads"
        await wait_for(
            lambda: note.display and row.region.y < note.region.y and _painted(row) == summary,
            pilot=pilot,
            description="the completed section is summarized as the consumed note appears",
        )
        assert len(panel.query(LiveProcessRow)) == 1

        await click_when_settled(pilot, row)
        await wait_for(
            lambda: all(group.display for group in panel.query(ToolGroup)),
            pilot=pilot,
            description="the previous calls remain available above the note",
        )
        await click_when_settled(pilot, row)
        await pilot.press("escape")
        await click_when_settled(pilot, "#confirm-yes")
        await wait_for(
            lambda: bool(panel.query(InterruptedMessage)) and bool(panel.query(ProcessBlock)),
            pilot=pilot,
            description="the interruption and previous summary are shown",
        )
        block = panel.query_one(ProcessBlock)
        await wait_for(
            lambda: block.region.y < note.region.y and _painted(block) == summary,
            pilot=pilot,
            description="interrupt keeps the title above the note",
        )


async def test_an_injection_delivered_after_completion_still_goes_above_the_final_reply(tmp_path: Path) -> None:
    bus = EventBus()
    release = asyncio.Event()
    reached_delivery = asyncio.Event()

    async def wait_to_deliver(_event: UserInjectResult) -> None:
        reached_delivery.set()
        await release.wait()

    await bus.subscribe(UserInjectResult, wait_to_deliver)
    app = make_chrys_app(tmp_path, engine=SessionGenerationEngine(), event_bus=bus)
    async with app.run_test(size=(120, 36)):
        main = app._main_screen
        assert main is not None
        panel = main.query_one(ChatPanel)
        main._set_agent_running(True)
        await panel.add_user_message("Check the tests.")
        await bus.publish(_delta("answer", "All tests passed."), raise_handler_errors=True)
        panel.finish_answer_segment("answer", completed=True)

        injection = UserInjectResult(session_id="s1", text="Check the docs too.", consumed=True)
        delivery = asyncio.create_task(bus.publish(injection, raise_handler_errors=True))
        try:
            await wait_for(reached_delivery.is_set, description="detached injection delivery has begun")
            await bus.publish(
                InvocationMessage(origin=_ORIGIN, session_id="s1", text="All tests passed.", segment_id="answer"),
                raise_handler_errors=True,
            )
            assert not main.agent_running_state and not delivery.done()
        finally:
            release.set()
            await delivery

        answer = panel.query_one(AgentMessage)
        assert answer.is_process_final
        assert [entry.text for entry in panel.mounted_user_messages()] == ["Check the tests.", injection.text]
        assert panel.current_turn_children()[-1] is answer


async def test_late_injections_go_above_the_completed_reply_when_the_prompt_is_still_replaying(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    bus = EventBus()
    release = asyncio.Event()
    reached_delivery = asyncio.Event()

    async def wait_to_deliver(_event: UserInjectResult) -> None:
        reached_delivery.set()
        await release.wait()

    await bus.subscribe(UserInjectResult, wait_to_deliver)
    app = make_chrys_app(tmp_path, engine=SessionGenerationEngine(), event_bus=bus)
    async with app.run_test(size=(120, 36)):
        main = app._main_screen
        assert main is not None
        panel = main.query_one(ChatPanel)

        async with _hold_replay_before_prompt(panel, monkeypatch, calls=180):
            panel.capture_settled_status()
            main._set_agent_running(True)
            await panel.clear_settled_status()
            await bus.publish(_delta("answer", "All tests passed."), raise_handler_errors=True)
            panel.finish_answer_segment("answer", completed=True)

            injection = UserInjectResult(session_id="s1", text="Check the docs too.", consumed=True)
            delivery = asyncio.create_task(bus.publish(injection, raise_handler_errors=True))
            try:
                await wait_for(reached_delivery.is_set, description="detached injection delivery has begun")
                await bus.publish(
                    InvocationMessage(origin=_ORIGIN, session_id="s1", text="All tests passed.", segment_id="answer"),
                    raise_handler_errors=True,
                )
                assert not main.agent_running_state and not delivery.done()
            finally:
                release.set()
                await delivery
            await bus.publish(
                UserInjectResult(session_id="s1", text="Include the version.", consumed=True), raise_handler_errors=True
            )
            assert [entry.text for entry in panel.query(TranscriptUserMessage)] == [
                injection.text,
                "Include the version.",
            ]

        answer = next(entry for entry in panel.query(AgentMessage) if entry.is_process_final)
        entries = panel.current_turn_children()
        assert [entry.text for entry in entries if isinstance(entry, TranscriptUserMessage)] == [
            "prompt",
            injection.text,
            "Include the version.",
        ]
        assert entries[-1] is answer


async def test_retry_keeps_the_stopped_tool_summary_after_a_late_injection_seals_the_row(tmp_path: Path) -> None:
    bus = EventBus()
    app = make_chrys_app(tmp_path, engine=SessionGenerationEngine(), event_bus=bus)
    async with app.run_test(size=(120, 40)) as pilot:
        main = app._main_screen
        assert main is not None
        panel = main.query_one(ChatPanel)
        await panel.add_user_message("Read that file")
        await _read(panel, "original", "/tmp/original.py", done=False)
        await panel.add_interrupted()
        await _settled(pilot)
        stopped = _painted(panel.query_one(ProcessBlock))
        assert "interrupted" in stopped

        panel.capture_settled_status()
        main._set_agent_running(True)
        await panel.clear_settled_status()
        await bus.publish(
            InvocationContentDelta(
                origin=_ORIGIN, session_id="s1", segment_id="thought", channel="reasoning", text="Trying again."
            ),
            raise_handler_errors=True,
        )
        row = panel.query_one(LiveProcessRow)
        assert not row.resumed
        await bus.publish(
            UserInjectResult(session_id="s1", text="Check the docs too.", consumed=True), raise_handler_errors=True
        )
        assert row.settled
        await bus.publish(
            InvocationContentAbandoned(origin=_ORIGIN, session_id="s1", segment_ids=("thought",)),
            raise_handler_errors=True,
        )
        await _settled(pilot)
        assert _painted(row) == stopped


@pytest.mark.parametrize("failed", [False, True], ids=["interrupted", "error"])
async def test_a_late_injection_cannot_move_a_partial_reply_below_its_stop_notice(tmp_path: Path, failed: bool) -> None:
    bus = EventBus()
    app = make_chrys_app(tmp_path, engine=SessionGenerationEngine(), event_bus=bus)
    async with app.run_test(size=(120, 40)):
        main = app._main_screen
        assert main is not None
        panel = main.query_one(ChatPanel)
        main._set_agent_running(True)
        await panel.add_user_message("Check the tests.")
        await _read(panel, "read", "/tmp/test.py")
        await bus.publish(_delta("answer", "The checks ran."), raise_handler_errors=True)
        if failed:
            await panel.add_error("Connection lost.")
        else:
            await panel.add_interrupted()
        main._set_agent_running(False)
        partial = panel.query_one(AgentMessage)
        notice = panel.query_one(ErrorMessage if failed else InterruptedMessage)
        assert partial.is_process_final

        await bus.publish(
            UserInjectResult(session_id="s1", text="Check the docs too.", consumed=True), raise_handler_errors=True
        )
        entries = panel.current_turn_children()
        assert entries.index(partial) < entries.index(notice)
        panel.capture_settled_status()
        main._set_agent_running(True)
        await panel.clear_settled_status()
        assert not notice.is_attached


async def test_an_injection_while_the_completed_process_mounts_goes_above_the_final_reply(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    bus = EventBus()
    app = make_chrys_app(tmp_path, engine=SessionGenerationEngine(), event_bus=bus)
    async with app.run_test(size=(120, 36)):
        main = app._main_screen
        assert main is not None
        panel = main.query_one(ChatPanel)
        main._set_agent_running(True)
        await panel.add_user_message("Check the tests.")
        await panel.add_tool_start("read", "read_file", "filesystem.read")
        await panel.add_tool_result("read", "read_file", "done")
        await bus.publish(_delta("answer", "All tests passed."), raise_handler_errors=True)
        panel.finish_answer_segment("answer", completed=True)

        release = asyncio.Event()
        completing = asyncio.Event()
        publishing_injection = asyncio.Event()
        place_entry = panel.place_transcript_entry

        async def hold_completed_process(widget: Widget, anchor: Widget, *, before: bool = False) -> bool:
            if isinstance(widget, ProcessBlock):
                completing.set()
                await release.wait()
            return await place_entry(widget, anchor, before=before)

        async def publish_injection() -> None:
            publishing_injection.set()
            await bus.publish(
                UserInjectResult(session_id="s1", text="Check the docs too.", consumed=True),
                raise_handler_errors=True,
            )

        monkeypatch.setattr(panel, "place_transcript_entry", hold_completed_process)
        completion = InvocationMessage(origin=_ORIGIN, session_id="s1", text="All tests passed.", segment_id="answer")
        async with asyncio.TaskGroup() as tasks:
            finalizing = tasks.create_task(bus.publish(completion, raise_handler_errors=True))
            try:
                await wait_for(lambda: completing.is_set() or finalizing.done(), description="mounting the process")
                if finalizing.done():
                    await finalizing
                assert completing.is_set() and not finalizing.done()
                tasks.create_task(publish_injection())
                await wait_for(publishing_injection.is_set, description="delivery during completion")
            finally:
                release.set()

        answer = panel.query_one(AgentMessage)
        assert answer.is_process_final and panel.current_turn_children()[-1] is answer
        assert len(panel.query(ProcessBlock)) == 1
        assert [entry.text for entry in panel.mounted_user_messages()] == ["Check the tests.", "Check the docs too."]


async def test_an_injection_while_removing_retry_status_preserves_the_first_answer_delta(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    bus = EventBus()
    app = make_chrys_app(tmp_path, engine=SessionGenerationEngine(), event_bus=bus)
    async with app.run_test(size=(120, 36)):
        main = app._main_screen
        assert main is not None
        panel = main.query_one(ChatPanel)
        main._set_agent_running(True)
        await panel.add_user_message("Check the tests.")
        await panel.add_retry("Rate limited", 1, 3, 1)
        assert panel.query(RetryMessage)

        clearing_retry = asyncio.Event()
        release = asyncio.Event()
        status = panel._live_renderer._status
        remove_status = status.remove_trailing_status

        async def hold_retry_removal() -> None:
            clearing_retry.set()
            await release.wait()
            await remove_status()

        with monkeypatch.context() as patch:
            patch.setattr(status, "remove_trailing_status", hold_retry_removal)
            first = asyncio.create_task(bus.publish(_delta("answer", "All tests "), raise_handler_errors=True))
            try:
                await wait_for(clearing_retry.is_set, description="first delta is removing the retry status")
                assert not first.done()
                await bus.publish(
                    UserInjectResult(session_id="s1", text="Check the docs too.", consumed=True),
                    raise_handler_errors=True,
                )
            finally:
                release.set()
                await first

        await bus.publish(_delta("answer", "passed."), raise_handler_errors=True)
        panel.finish_answer_segment("answer", completed=True)
        await bus.publish(
            InvocationMessage(origin=_ORIGIN, session_id="s1", text="All tests passed.", segment_id="answer"),
            raise_handler_errors=True,
        )
        answer = panel.query_one(AgentMessage)
        assert answer.text == "All tests passed."
        assert answer.is_process_final and panel.current_turn_children()[-1] is answer


async def test_a_partial_answer_can_reopen_before_its_body_first_mounts() -> None:
    async with ChatPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(ChatPanel)
        await panel.add_answer_delta("seg-1", "Retained partial text.")
        partial = panel.query_one(AgentMessage)
        panel.finish_answer_segment("seg-1", completed=False)
        partial.collapsed = True
        await pilot.pause()
        assert not partial.query(VirtualizedMarkdown)
        partial.collapsed = False
        await wait_for(
            lambda: any(body.shown_source == partial.text for body in partial.query(VirtualizedMarkdown)),
            pilot=pilot,
            description="the interrupted reply builds its body on opening",
        )


@pytest.mark.parametrize("interrupted", [False, True])
async def test_a_snapshot_can_supply_the_final_reply_after_the_preview_is_withdrawn(interrupted: bool) -> None:
    async with ChatPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(ChatPanel)
        await panel.add_answer_delta("seg-1", "Withdraw this.")
        if interrupted:
            await panel.add_interrupted()
        await panel.withdraw_answer(("seg-1",))
        await panel.add_agent_message("The final reply.")
        assert _shown(panel) == ["The final reply."]


def _delta(segment_id: str, text: str) -> InvocationContentDelta:
    return InvocationContentDelta(origin=_ORIGIN, session_id="s1", segment_id=segment_id, channel="answer", text=text)


async def test_a_bare_continue_removes_the_half_answer_it_asks_for_again(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A bare Continue drops the interrupted pass's answer from history and asks again; the transcript drops what it names."""

    async def admit_continue(event: UserRetry) -> None:
        event.accepted = not event.text

    bus = EventBus()
    await bus.subscribe(UserRetry, admit_continue)
    app = make_chrys_app(tmp_path, engine=SessionGenerationEngine(), event_bus=bus)
    async with app.run_test(size=(120, 36)) as pilot:
        main = app._main_screen
        assert main is not None
        # The harness configures no model; what matters here is what an admitted Continue does.
        monkeypatch.setattr(main, "_model_unconfigured", lambda: False)
        panel = main.query_one(ChatPanel)
        main._set_agent_running(True)
        await bus.publish(_delta("seg-1", "Half an ans"), raise_handler_errors=True)
        await bus.publish(
            InvocationContentFinished(
                origin=_ORIGIN, session_id="s1", segment_id="seg-1", channel="answer", status="interrupted"
            ),
            raise_handler_errors=True,
        )
        await main._input_flow.publish_interrupt()
        status = panel.query_one(InterruptedMessage)
        await wait_for(lambda: _shown(panel) == ["Half an ans"], pilot=pilot, description="half answer shown")

        await click_when_settled(pilot, status.query_one(Button))
        await wait_for(lambda: main.agent_running_state, pilot=pilot, description="continue admitted")
        assert _shown(panel) == ["Half an ans"]

        await bus.publish(
            InvocationAnswerWithdrawn(origin=_ORIGIN, session_id="s1", segment_ids=("seg-1",)),
            raise_handler_errors=True,
        )
        await wait_for(lambda: not panel.query(AgentMessage), pilot=pilot, description="the half answer removed")
        assert panel.query_one(InterruptedMessage) is status

        await bus.publish(_delta("seg-2", "The whole answer"), raise_handler_errors=True)
        await wait_for(lambda: _shown(panel) == ["The whole answer"], pilot=pilot, description="answer asked again")


def _tool_start(call_id: str) -> InvocationToolCallStart:
    return InvocationToolCallStart(origin=_ORIGIN, session_id="s1", tool_name="bash", call_id=call_id, args={})


async def test_a_steer_ends_the_passes_running_tool_cards_and_the_next_pass_opens_its_own(tmp_path: Path) -> None:
    """The steer cancelled the running call and no result follows it: its card ends, and the turn goes on."""
    bus = EventBus()
    app = make_chrys_app(tmp_path, engine=SessionGenerationEngine(), event_bus=bus)
    async with app.run_test(size=(120, 36)) as pilot:
        main = app._main_screen
        assert main is not None
        panel = main.query_one(ChatPanel)
        main._set_agent_running(True)
        await bus.publish(_delta("seg-1", "Let me run it."), raise_handler_errors=True)
        await bus.publish(_tool_start("c1"), raise_handler_errors=True)
        await wait_for(lambda: panel.is_tool_running("c1"), pilot=pilot, description="the call runs")

        await bus.publish(InvocationSteered(origin=_ORIGIN, session_id="s1"), raise_handler_errors=True)

        await wait_for(lambda: not panel.is_tool_running("c1"), pilot=pilot, description="the cancelled call ended")
        assert main.agent_running_state is True
        await bus.publish(_tool_start("c2"), raise_handler_errors=True)
        await wait_for(lambda: panel.is_tool_running("c2"), pilot=pilot, description="the next pass's call runs")
        assert len(panel.query(ToolGroup)) == 2, "the next pass's call opens its own group"


async def test_a_steer_while_the_user_bubble_mounts_withdraws_the_answer_the_gate_held(tmp_path: Path) -> None:
    """The steered pass's text waits behind the opener's bubble, and the withdrawal of its answer waits behind it."""
    bus = EventBus()
    app = make_chrys_app(tmp_path, engine=SessionGenerationEngine(), event_bus=bus)
    async with app.run_test(size=(120, 36)) as pilot:
        main = app._main_screen
        assert main is not None
        panel = main.query_one(ChatPanel)
        main._set_agent_running(True)
        # The opener's bubble is mounting: the turn's first text waits for it.
        main._state.render_gate.begin()
        for event in (
            _delta("seg-1", "Half an ans"),
            InvocationContentFinished(
                origin=_ORIGIN, session_id="s1", segment_id="seg-1", channel="answer", status="failed"
            ),
            InvocationSteered(origin=_ORIGIN, session_id="s1"),
            InvocationAnswerWithdrawn(origin=_ORIGIN, session_id="s1", segment_ids=("seg-1",)),
            _delta("seg-2", "The steered answer"),
        ):
            await bus.publish(event, raise_handler_errors=True)
        assert not panel.query(AgentMessage)

        await main._input_flow.flush_deferred_agent_messages()

        await wait_for(
            lambda: _shown(panel) == ["The steered answer"], pilot=pilot, description="only the next pass's answer"
        )
        assert main.agent_running_state is True


async def test_a_withdrawal_held_by_a_submit_that_opens_no_turn_still_removes_the_answer(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Stop after a steer, then Enter: the steered pass streams on and drops its answer while the gate is up.

    The message joins that run, so no turn opens and the held text goes; the
    withdrawal is history's, and the answer showed before the gate, so it
    still applies.
    """
    bus = EventBus()
    app = make_chrys_app(tmp_path, engine=SessionGenerationEngine(), event_bus=bus)
    async with app.run_test(size=(120, 36)) as pilot:
        main = app._main_screen
        assert main is not None
        monkeypatch.setattr(main, "_model_unconfigured", lambda: False)
        panel = main.query_one(ChatPanel)
        main._set_agent_running(True)
        await bus.publish(_delta("seg-1", "Half an ans"), raise_handler_errors=True)
        await wait_for(lambda: _shown(panel) == ["Half an ans"], pilot=pilot, description="half answer shown")
        main._set_agent_running(False)  # Stop handed the composer back

        async def _settling_run_takes_it(event: UserMessage) -> None:
            assert main._state.render_gate.active
            await bus.publish(_delta("seg-1", "wer"))
            await bus.publish(InvocationAnswerWithdrawn(origin=_ORIGIN, session_id="s1", segment_ids=("seg-1",)))
            event.started_turn = False

        await bus.subscribe(UserMessage, _settling_run_takes_it)
        await main._input_flow.send_user_message("also check the logs")

        await wait_for(lambda: not panel.query(AgentMessage), pilot=pilot, description="the dropped answer removed")
        assert not main._state.render_gate.active


async def test_a_withdrawal_arriving_while_its_text_replays_waits_for_that_text(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The replay of a delta awaits before it mounts the message: a withdrawal arriving then goes after it."""
    bus = EventBus()
    app = make_chrys_app(tmp_path, engine=SessionGenerationEngine(), event_bus=bus)
    async with app.run_test(size=(120, 36)) as pilot:
        main = app._main_screen
        assert main is not None
        panel = main.query_one(ChatPanel)
        main._set_agent_running(True)
        flow = main._input_flow
        replay_content = flow._handle_agent_content
        replaying = asyncio.Event()
        release = asyncio.Event()

        async def _held_replay(
            event: InvocationContentDelta | InvocationContentFinished | InvocationContentAbandoned,
        ) -> None:
            replaying.set()
            await release.wait()
            await replay_content(event)

        monkeypatch.setattr(flow, "_handle_agent_content", _held_replay)
        main._state.render_gate.begin()
        await bus.publish(_delta("seg-1", "Half an ans"), raise_handler_errors=True)
        drain = asyncio.create_task(flow.flush_deferred_agent_messages())
        await wait_for(lambda: replaying.is_set() or drain.done(), pilot=pilot, description="the delta replays")
        assert not drain.done()

        await bus.publish(
            InvocationAnswerWithdrawn(origin=_ORIGIN, session_id="s1", segment_ids=("seg-1",)),
            raise_handler_errors=True,
        )
        release.set()
        await drain

        assert not panel.query(AgentMessage)


async def test_a_withdrawal_of_an_answer_the_gate_does_not_hold_applies_while_its_publish_waits(
    tmp_path: Path,
) -> None:
    """A Continue drops an answer shown long before: it goes at once, and the run that dropped it waits for that.

    Held behind the note's bubble instead, the retried pass would run on
    while a restore's replay still mounts, its tool cards above its text.
    """
    bus = EventBus()
    app = make_chrys_app(tmp_path, engine=SessionGenerationEngine(), event_bus=bus)
    async with app.run_test(size=(120, 36)) as pilot:
        main = app._main_screen
        assert main is not None
        panel = main.query_one(ChatPanel)
        main._set_agent_running(True)
        await bus.publish(_delta("seg-1", "Half an ans"), raise_handler_errors=True)
        await wait_for(lambda: _shown(panel) == ["Half an ans"], pilot=pilot, description="half answer shown")
        main._state.render_gate.begin()  # the note's bubble mounts

        await bus.publish(
            InvocationAnswerWithdrawn(origin=_ORIGIN, session_id="s1", segment_ids=("seg-1",)),
            raise_handler_errors=True,
        )

        assert main._state.render_gate.active
        assert not panel.query(AgentMessage)


async def test_a_steer_while_the_user_bubble_mounts_keeps_the_passes_text_before_its_call_intermediate(
    tmp_path: Path,
) -> None:
    """Text the steered pass wrote before its call stays, replayed from the gate as intermediate text, as without it.

    The steer itself is never held: tool cards are not, so a held steer would
    end the pass after its replayed text and take that text for the answer.
    """
    bus = EventBus()
    app = make_chrys_app(tmp_path, engine=SessionGenerationEngine(), event_bus=bus)
    async with app.run_test(size=(120, 36)) as pilot:
        main = app._main_screen
        assert main is not None
        panel = main.query_one(ChatPanel)
        main._set_agent_running(True)
        main._state.render_gate.begin()
        for event in (
            _delta("seg-1", "Let me run it."),
            InvocationContentFinished(
                origin=_ORIGIN, session_id="s1", segment_id="seg-1", channel="answer", status="completed"
            ),
            _tool_start("c1"),
            InvocationSteered(origin=_ORIGIN, session_id="s1"),
            _delta("seg-2", "The steered answer"),
        ):
            await bus.publish(event, raise_handler_errors=True)

        await main._input_flow.flush_deferred_agent_messages()

        await wait_for(
            lambda: _shown(panel) == ["Let me run it.", "The steered answer"],
            pilot=pilot,
            description="the kept text and the next pass's answer",
        )
        kept, _answer = panel.query(AgentMessage)
        assert kept.has_class("--intermediate")
        assert not panel.is_tool_running("c1")


async def test_a_steer_during_a_retry_wait_removes_the_wait_it_cut_short(tmp_path: Path) -> None:
    bus = EventBus()
    app = make_chrys_app(tmp_path, engine=SessionGenerationEngine(), event_bus=bus)
    async with app.run_test(size=(120, 36)) as pilot:
        main = app._main_screen
        assert main is not None
        panel = main.query_one(ChatPanel)
        main._set_agent_running(True)
        await bus.publish(
            InvocationRetryAttempt(
                origin=_ORIGIN, session_id="s1", message="Rate limited", attempt=1, max_attempts=10, delay_seconds=60
            ),
            raise_handler_errors=True,
        )
        await wait_for(lambda: panel.query(RetryMessage), pilot=pilot, description="the retry wait shows")

        await bus.publish(InvocationSteered(origin=_ORIGIN, session_id="s1"), raise_handler_errors=True)

        await wait_for(lambda: not panel.query(RetryMessage), pilot=pilot, description="the cut-short wait removed")
        assert main.agent_running_state is True


async def test_the_status_bar_rates_the_turns_own_text_but_not_a_sub_agents(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    now = [100.0]
    monkeypatch.setattr(status_bar_module, "time", SimpleNamespace(monotonic=lambda: now[0]))
    bus = EventBus()
    app = make_chrys_app(tmp_path, engine=SessionGenerationEngine(), event_bus=bus)
    async with app.run_test(size=(120, 36)) as pilot:
        main = app._main_screen
        assert main is not None
        status_bar = main.query_one(StatusBar)
        main._set_agent_running(True)
        await wait_for(lambda: status_bar._output_speed() is None, pilot=pilot, description="no rate before output")

        sub_agent = InvocationOrigin("sub_agent", "s1", "child-1", _ORIGIN)
        for _ in range(2):
            await bus.publish(
                InvocationContentDelta(
                    origin=sub_agent, session_id="s1", segment_id="c-1", channel="answer", text="word " * 50
                ),
                raise_handler_errors=True,
            )
            now[0] += 1.0
        assert status_bar._output_speed() is None

        await bus.publish(_delta("seg-1", "word " * 50), raise_handler_errors=True)
        now[0] += 1.0
        await bus.publish(_delta("seg-1", "word " * 50), raise_handler_errors=True)
        answer_speed = status_bar._output_speed()
        assert answer_speed is not None

        await bus.publish(
            InvocationContentDelta(
                origin=_ORIGIN, session_id="s1", segment_id="seg-2", channel="reasoning", text="word " * 50
            ),
            raise_handler_errors=True,
        )
        rate_with_thinking = status_bar._output_speed()
        assert rate_with_thinking is not None
        assert rate_with_thinking > answer_speed
