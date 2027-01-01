# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Running follow-ups stay editable until delivery, including slash-prefixed messages."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import TYPE_CHECKING

import pytest
from textual import events
from textual.message import Message
from textual.widgets import Button

from chrys.app.tui.widgets.chrome.input_bar import InputBar
from chrys.foundation.events import types as ev
from chrys.service.profiles.agents.schema import ApprovalConfig, SkillConfig, ToolsConfig
from tests.app.tui.screens.test_prompt_shortcut_direct_send import hold_turn
from tests.app.tui.screens.test_prompt_shortcut_send import (
    ALPHA,
    make_agent,
    running_session,
    turn_finished,
    type_text,
    user_bubbles,
)
from tests.support.tui_helpers import click_when_settled
from tests.support.waiting import ENGINE_TEST_WAIT_TIMEOUT, ENGINE_TURN_TIMEOUT, wait_for, with_wait_deadline

if TYPE_CHECKING:
    from tests.app.tui.screens.test_prompt_shortcut_send import Session
    from tests.support.engines import AgentEngineFactory


async def _withdraw_and_edit(session: Session, queued: ev.UserMessage, monkeypatch: pytest.MonkeyPatch) -> None:
    """Deliver the engine's real cancellation receipt only after the user has replaced the draft."""
    bar, pilot, seen = session.bar, session.pilot, session.seen
    outcome = session.hold()
    publish = session.bus.publish

    async def delay(
        event: ev.Event, *, raise_handler_errors: bool = False, isolate_handler_cancellation: bool = False
    ) -> None:
        if isinstance(event, ev.UserInjectResult):
            await outcome.pass_through()
        await publish(
            event,
            raise_handler_errors=raise_handler_errors,
            isolate_handler_cancellation=isolate_handler_cancellation,
        )

    monkeypatch.setattr(session.bus, "publish", delay)
    await pilot.press("escape")
    await wait_for(outcome.entered.is_set, pilot=pilot, description="skill withdrawn")
    (cancel,) = seen.of(ev.UserInjectCancel)
    assert cancel.injection_id == queued.injection_id and cancel.accepted
    assert bar.agent_running and not seen.of(ev.UserInterrupt)
    assert bar.value == queued.text and not bar.locked and not session.chat.read_only
    await pilot.press("ctrl+a", "x")
    outcome.release()
    await wait_for(lambda: bool(seen.of(ev.UserInjectResult)), pilot=pilot, description="late cancellation receipt")
    (receipt,) = seen.of(ev.UserInjectResult)
    assert receipt.injection_id == queued.injection_id and not receipt.consumed
    assert bar.value == "x"


@pytest.mark.usefixtures("immediate_shortcut_read")
@pytest.mark.parametrize("entry", ["typed", "completion"])
@pytest.mark.parametrize("action", ["abandon", "escape", "consume", "steer"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_running_skill_keeps_the_completed_command_until_delivered(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, entry: str, action: str
) -> None:
    agent = make_agent(ALPHA)
    agent.skills.inline.append(SkillConfig(name="east-quote", description="Quote", instructions="Calculate a quote."))
    agent.tools = ToolsConfig(builtins=["filesystem.read"])
    agent.approval = ApprovalConfig(default="auto", overrides={})
    async with running_session(agent_engine, tmp_path, monkeypatch, agents=[agent]) as session:
        bar, pilot, seen = session.bar, session.pilot, session.seen
        await session.bus.subscribe(ev.UserInjectResult, seen)
        await session.bus.subscribe(ev.UserInjectSteer, seen)
        answer = await hold_turn(session, tmp_path / "note" if action == "consume" else None)
        assert session.model.call_count == 1
        command = "/east-quote calculate" if entry == "typed" else "/east-quote"
        await type_text(pilot, command if entry == "typed" else "/east-q")
        await pilot.press("enter")
        await wait_for(
            lambda: len(seen.of(ev.UserMessage)) >= 2 and not session.main._state.submit.active,
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="skill admission finished",
        )
        _, queued = seen.of(ev.UserMessage)
        assert queued.text == command and queued.queued and queued.injection_id
        if action == "abandon":
            answer.release()
            await turn_finished(session)
            assert bar.value == command and not bar.locked and not session.chat.read_only
            (receipt,) = seen.of(ev.UserInjectResult)
            assert receipt.injection_id == queued.injection_id and not receipt.consumed
            assert session.model.call_count == 1 and user_bubbles(session.main) == ["hello"]
            return

        assert bar.value == command and bar.locked and session.chat.read_only
        assert session.main._state.pending_injection.matches(queued.injection_id)
        assert str(bar.query_one("#send-btn", Button).label) == "Send Now"
        assert bar.query_one("#cancel-btn", Button).display
        if action == "escape":
            await _withdraw_and_edit(session, queued, monkeypatch)
            answer.release()
            await turn_finished(session)
            assert bar.value == "x" and session.model.call_count == 1
            assert user_bubbles(session.main) == ["hello"]
            await pilot.press("ctrl+z")
            assert bar.value == command
            return

        if action == "steer":
            await click_when_settled(pilot, "#send-btn")
            await wait_for(lambda: bool(seen.of(ev.UserInjectSteer)), pilot=pilot, description="skill promoted")
            (steer,) = seen.of(ev.UserInjectSteer)
            assert steer.injection_id == queued.injection_id and steer.accepted
        else:
            answer.release()
        await turn_finished(session)
        await wait_for(lambda: bool(seen.of(ev.UserInjectResult)), pilot=pilot, description="delivery receipt")
        assert not bar.value and not bar.locked
        assert user_bubbles(session.main) == ["hello", command]
        assert session.model.call_count == 2
        messages = session.model.call_history[-1][0]
        assert sum(message.text.count(command) for message in messages if message.role == "user") == 1
        assert (
            sum(
                message.text.count("[Skill Reference] User explicitly invoked a skill: east-quote")
                for message in messages
            )
            == 1
        )
        assert [(r.injection_id, r.consumed) for r in seen.of(ev.UserInjectResult)] == [(queued.injection_id, True)]


@pytest.mark.usefixtures("immediate_shortcut_read")
@pytest.mark.parametrize("text", ["/tmp should be left alone", "/help is broken\nPlease fix it"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_undelivered_slash_prefixed_message_stays_in_the_composer(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, text: str
) -> None:
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        bar, pilot, seen = session.bar, session.pilot, session.seen
        await session.bus.subscribe(ev.UserInjectResult, seen)
        answer = await hold_turn(session)
        await session.chat._on_paste(events.Paste(text))
        await pilot.press("enter")
        await wait_for(
            lambda: len(seen.of(ev.UserMessage)) == 2 and not session.main._state.submit.active,
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="slash-prefixed message queued",
        )
        _, queued = seen.of(ev.UserMessage)
        assert queued.text == text and queued.queued
        assert bar.value == text and bar.locked
        answer.release()
        await turn_finished(session)
        (receipt,) = seen.of(ev.UserInjectResult)
        assert receipt.injection_id == queued.injection_id and not receipt.consumed
        assert bar.value == text and not bar.locked
        assert user_bubbles(session.main) == ["hello"]


@pytest.mark.usefixtures("immediate_shortcut_read")
@pytest.mark.parametrize("text", ["/east-quote calculate", "plain guidance"])
@pytest.mark.parametrize("edit", ["unchanged", "new", "undo"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_turn_ends_before_screen_receives_submit(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, text: str, edit: str
) -> None:
    agent = make_agent(ALPHA)
    agent.skills.inline.append(SkillConfig(name="east-quote", description="Quote", instructions="Calculate a quote."))
    async with running_session(agent_engine, tmp_path, monkeypatch, agents=[agent]) as session:
        bar, pilot, main = session.bar, session.pilot, session.main
        answer = await hold_turn(session)
        await type_text(pilot, text)
        dispatch = main._dispatch_message
        delivery = session.hold()

        async def hold_submit(message: Message) -> None:
            if isinstance(message, InputBar.UserSubmitted):
                await delivery.pass_through()
            await dispatch(message)

        monkeypatch.setattr(main, "_dispatch_message", hold_submit)
        key = asyncio.create_task(pilot.press("enter"))
        try:
            await wait_for(delivery.entered.is_set, description="submit waiting on the screen queue")
            assert bar.agent_running and bar.value == text
            answer.release()
            await wait_for(lambda: not bar.agent_running, timeout=ENGINE_TURN_TIMEOUT, description="old turn ended")
            if edit != "unchanged":
                session.chat.history.checkpoint()
                session.chat.insert("!")
                if edit == "undo":
                    session.chat.action_undo()
                    assert bar.value == text
        finally:
            delivery.release()
            await key
        await wait_for(
            lambda: len(session.seen.of(ev.UserMessage)) == 2 and not main._state.submit.active,
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="follow-up admitted",
        )
        await turn_finished(session)
        assert session.seen.of(ev.UserMessage)[-1].started_turn
        assert session.model.call_count == 2 and user_bubbles(main) == ["hello", text]
        assert not bar.locked and bar.value == {"unchanged": "", "new": text + "!", "undo": text}[edit]
