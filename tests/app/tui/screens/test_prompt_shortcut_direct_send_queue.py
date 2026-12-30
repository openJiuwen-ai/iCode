# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A queued direct send owns the same expansion as a manually previewed prompt."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import TYPE_CHECKING

import pytest
from textual import events

from chrys.app.tui.screens.dialogs.vision_unsupported import VisionUnsupportedDialog
from chrys.foundation.events import types as ev
from chrys.service.profiles.agents.schema import (
    AgentProfile,
    ApprovalConfig,
    ToolsConfig,
)
from chrys.service.state.store import JsonFileStateStore
from tests.app.tui.screens.test_prompt_shortcut_direct_send import (
    await_shortcut_sent,
    enable_direct_send,
    hold_turn,
)
from tests.app.tui.screens.test_prompt_shortcut_send import (
    ALPHA,
    BETA,
    Session,
    _failed_turn,
    loaded_shortcut_path,
    make_agent,
    notices,
    profile_tag,
    running_session,
    turn_finished,
    type_text,
    user_bubbles,
    write_shortcut,
)
from tests.support.tui_helpers import click_when_settled, png_bytes
from tests.support.waiting import (
    ENGINE_TEST_WAIT_TIMEOUT,
    ENGINE_TURN_TIMEOUT,
    wait_for,
    with_wait_deadline,
)

if TYPE_CHECKING:
    from tests.support.engines import AgentEngineFactory

pytestmark = pytest.mark.usefixtures("immediate_shortcut_read")


def _reader() -> AgentProfile:
    agent = make_agent(ALPHA)
    agent.tools = ToolsConfig(builtins=["filesystem.read"])
    agent.approval = ApprovalConfig(default="auto", overrides={})
    return agent


async def _queue(session: Session, name: str, body: str) -> ev.UserMessage:
    before = len(session.seen.of(ev.UserMessage))
    state = session.main._state
    claims = []

    async def record_claim(event: ev.UserMessage) -> None:
        claims.append((event, state.submit.draft, session.bar.draft(), session.bar.locked))

    await session.bus.subscribe(ev.UserMessage, record_claim)
    try:
        await session.pilot.press("enter")
        await wait_for(
            lambda: len(session.seen.of(ev.UserMessage)) > before and not state.submit.active,
            pilot=session.pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="one Enter finished admission",
        )
    finally:
        await session.bus.unsubscribe(ev.UserMessage, record_claim)
    ((event, claimed, locked, was_locked),) = claims
    assert was_locked and claimed is not None and locked.same_identity(claimed)
    assert session.bar.draft().same_identity(locked)
    (queued,) = session.seen.of(ev.UserMessage)[before:]
    assert event is queued
    assert queued.injection_id and state.pending_injection.matches(queued.injection_id)
    assert not queued.started_turn and queued.text == body
    assert queued.prompt_shortcut == ev.PromptShortcutRef(name=name, path=loaded_shortcut_path(name))
    assert session.bar.locked and session.chat.read_only
    draft = session.bar.draft()
    assert draft.owner is not None and draft.owner.name == name and draft.owner.path == queued.prompt_shortcut.path
    assert draft.sent_text().strip() == body
    return queued


async def _assert_delivery(session: Session, tmp_path: Path, expected: str) -> None:
    await turn_finished(session)
    saved = await JsonFileStateStore(tmp_path / "sessions").load_session(session.session_id())
    assert saved is not None
    assert [msg.text for msg in saved["messages"] if msg.role == "user"] == ["hello", expected]
    assert session.model.call_count == 2
    assert session.model.last_user_text().partition(" <system-reminder>")[0] == expected
    assert user_bubbles(session.main) == ["hello", expected]
    assert profile_tag(session.main) == ALPHA
    assert not session.seen.of(ev.SessionOnlySwitch) and not session.seen.of(ev.PromptCommandsRunning)


@pytest.mark.parametrize("withdraw", [False, True])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_queued_shortcut_delivery_or_withdrawal(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, withdraw: bool
) -> None:
    write_shortcut("zzgreet", "Hello there.")
    async with running_session(agent_engine, tmp_path, monkeypatch, agents=[_reader()]) as session:
        enable_direct_send(session)
        answer = await hold_turn(session, tmp_path / "note")
        await type_text(session.pilot, "/zzgreet ")
        await session.bus.subscribe(ev.UserInjectResult, session.seen)
        queued = await _queue(session, "zzgreet", "Hello there.")
        if withdraw:
            await session.pilot.press("escape")
            await wait_for(lambda: not session.bar.locked, pilot=session.pilot, description="draft unlocked")
            assert session.seen.of(ev.UserInjectCancel)[-1].injection_id == queued.injection_id
        answer.release()
        if withdraw:
            await turn_finished(session)
            assert session.chat.text == "Hello there." and session.bar.draft_owner.name == "zzgreet"
            assert "Hello there." not in session.model.last_user_text()
            assert user_bubbles(session.main) == ["hello"]
        else:
            await _assert_delivery(session, tmp_path, "Hello there.")
            assert not session.chat.text and not session.bar.locked
            assert any(
                result.injection_id == queued.injection_id and result.consumed
                for result in session.seen.of(ev.UserInjectResult)
            )


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_unconsumed_shortcut_cannot_turn_pending_keys_into_a_switch(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_shortcut("zza", "SAFE")
    write_shortcut("zzax", f"---\nagent: {BETA}\n---\nOTHER")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        answer = await hold_turn(session)
        await type_text(session.pilot, "/zza")
        await _queue(session, "zza", "SAFE")
        app = session.app
        blocked = session.hold()
        try:
            assert app.call_later(blocked.pass_through)
            await wait_for(blocked.entered.is_set, description="App has not forwarded input")
            enter = events.Key("enter", None)
            assert app.post_message(events.Key("x", "x")) and app.post_message(enter)
            answer.release()
            await wait_for(lambda: not session.bar.locked and not session.bar.agent_running, description="unlocked")
            assert not enter.is_forwarded and session.chat.text == "SAFE"
        finally:
            blocked.release()
        await wait_for(
            lambda: len(session.seen.of(ev.UserMessage)) == 3, pilot=session.pilot, description="second Enter"
        )
        sent = session.seen.of(ev.UserMessage)[-1]
        assert sent.text == "SAFEx"
        await wait_for(lambda: sent.started_turn, pilot=session.pilot, description="edited draft started")
        await _assert_delivery(session, tmp_path, "SAFEx")


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_withdrawn_expansion_undo_restores_unused_folded_argument(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_shortcut("pick", "Use $2")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        answer = await hold_turn(session)
        await type_text(session.pilot, "/pick ")
        await session.chat._on_paste(events.Paste("one\ntwo\nthree\nfour\nfive\nsix"))
        await type_text(session.pilot, " target")
        original = session.bar.draft()
        assert original.references.bound
        queued = await _queue(session, "pick", "Use target")
        locked = session.bar.draft()
        await session.pilot.press("escape")
        assert session.seen.of(ev.UserInjectCancel)[-1].injection_id == queued.injection_id
        assert not session.bar.locked and session.bar.draft().same_identity(locked)
        await session.pilot.press("ctrl+z")
        assert not session.chat.text
        await session.pilot.press("ctrl+z")
        assert session.bar.draft().same_identity(original)
        answer.release()
        await turn_finished(session)
        assert session.bar.draft().same_identity(original)
        assert user_bubbles(session.main) == ["hello"] and session.model.call_count == 1


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_image_rejection_converts_template_and_argument_together(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    template, argument = tmp_path / "template.png", tmp_path / "argument.png"
    template.write_bytes(png_bytes((1, 2, 3)))
    argument.write_bytes(png_bytes((4, 5, 6)))
    write_shortcut("look", f"Look @{template} $ARGUMENTS")
    async with running_session(agent_engine, tmp_path, monkeypatch, agents=[_reader()]) as session:
        enable_direct_send(session)
        answer = await hold_turn(session, tmp_path / "note")
        await type_text(session.pilot, "/look ")
        assert session.chat.insert_reference("image", str(argument))
        original = session.bar.draft()
        await session.pilot.press("enter")
        await wait_for(
            lambda: isinstance(session.app.screen, VisionUnsupportedDialog) and session.app.screen.is_mounted,
            pilot=session.pilot,
            description="images refused",
        )
        returned = session.bar.draft()
        assert returned.text == f"Look @{template} [Image #1]"
        assert returned.references.get("image", 1) is original.references.get("image", 1)
        assert returned.owner is not None and returned.owner.name == "look" and not session.bar.locked
        await click_when_settled(session.pilot, "#vision-unsupported-use-paths")
        expected = f"Look {template} {argument}"
        assert session.chat.text == expected and session.bar.draft_owner == returned.owner
        assert not session.bar.draft().references.bound
        await _queue(session, "look", expected)
        answer.release()
        await _assert_delivery(session, tmp_path, expected)
        assert not session.bar.locked and not session.chat.text


@pytest.mark.parametrize("edit", ["written", "undo", "withdraw"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_delayed_consumption_preserves_the_next_edit(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, edit: str
) -> None:
    write_shortcut("zza", "SAFE")
    async with running_session(agent_engine, tmp_path, monkeypatch, agents=[_reader()]) as session:
        enable_direct_send(session)
        answer = await hold_turn(session, tmp_path / "note")
        outcome, terminal = session.hold(), session.hold()
        delivered = asyncio.Event()
        publish = session.bus.publish
        results = []

        async def delay(event: ev.Event, **options: bool) -> None:
            if isinstance(event, ev.UserInjectResult):
                results.append(event)
                await outcome.pass_through()
            if edit == "withdraw" and isinstance(event, ev.InvocationMessage) and event.is_final:
                await terminal.pass_through()
            await publish(event, **options)
            if isinstance(event, ev.UserInjectResult):
                delivered.set()

        monkeypatch.setattr(session.bus, "publish", delay)
        await type_text(session.pilot, "/zza")
        queued = await _queue(session, "zza", "SAFE")
        answer.release()
        await wait_for(
            outcome.entered.is_set,
            pilot=session.pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="consumed before delivery",
        )
        assert results[0].consumed and results[0].injection_id == queued.injection_id
        if edit == "withdraw":
            await session.pilot.press("escape")
            assert session.seen.of(ev.UserInjectCancel)[-1].injection_id == queued.injection_id
        else:
            await turn_finished(session)
        assert not session.bar.locked and session.chat.text == "SAFE"
        before = session.bar.draft()
        session.chat.history.checkpoint()
        if edit == "undo":
            await session.pilot.press("x", "ctrl+z")
            assert session.bar.draft().same_identity(before)
        else:
            await session.pilot.press("ctrl+a", "b")
            assert session.chat.text == "b"
        current = session.bar.draft()
        terminal.release()
        await turn_finished(session)
        outcome.release()
        await wait_for(delivered.is_set, pilot=session.pilot, description="late result displayed")
        assert session.bar.draft().same_identity(current)
        await _assert_delivery(session, tmp_path, "SAFE")


@pytest.mark.parametrize(("direct", "command"), [(True, "/clear"), (False, "/new")])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_folded_disabled_command_preserves_the_entire_invocation(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, direct: bool, command: str
) -> None:
    write_shortcut(command[1:] + "one", "ALTERNATE")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        if direct:
            enable_direct_send(session)
        answer = await hold_turn(session)
        await session.bus.subscribe(ev.SessionClear, session.seen)
        await session.chat._on_paste(events.Paste(" " * 900 + command + "\n" * 6))
        await session.pilot.pause()
        original = session.bar.draft()
        assert original.references.bound and original.sent_text().strip() == command
        await session.pilot.press("enter")
        assert session.bar.draft().same_identity(original)
        assert any(command in text and "not available" in text for _, text in notices(session.app))
        assert not session.main._state.pending_injection.active
        assert not session.seen.of(ev.SessionNew) and not session.seen.of(ev.SessionClear)
        answer.release()
        await turn_finished(session)
        assert [msg.text for msg in session.seen.of(ev.UserMessage)] == ["hello"]


@pytest.mark.parametrize("direct", [False, True])
@pytest.mark.parametrize("route", ["idle", "busy", "retry"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_folded_arguments_match_manual_delivery(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, direct: bool, route: str
) -> None:
    write_shortcut("zzecho", "$ARGUMENTS")
    async with running_session(agent_engine, tmp_path, monkeypatch, agents=[_reader()]) as session:
        if direct:
            enable_direct_send(session)
        answer = None
        if route == "busy":
            answer = await hold_turn(session, tmp_path / "note")
        elif route == "retry":
            await _failed_turn(session)
        body = "x" * 450 + "  " + "y" * 448
        argument = "   " + body + "   "
        await type_text(session.pilot, "/zzecho ")
        await session.chat._on_paste(events.Paste(argument))
        await session.pilot.pause()
        original = session.bar.draft()
        assert original.references.bound
        if not direct:
            await session.pilot.press("enter")
            assert session.bar.draft().sent_text() == argument and not session.bar.locked
        if answer is not None:
            await _queue(session, "zzecho", body)
            assert session.bar.draft().references.get("paste", 1) is original.references.get("paste", 1)
            answer.release()
            await _assert_delivery(session, tmp_path, body)
            return
        await session.pilot.press("enter")
        if route == "retry":
            await wait_for(
                lambda: len(session.seen.of(ev.TurnStarted)) == 2,
                pilot=session.pilot,
                timeout=ENGINE_TURN_TIMEOUT,
                description="retry started",
            )
            assert [note.text for note in session.seen.of(ev.UserRetry)] == [argument]
            assert [msg.text for msg in session.seen.of(ev.UserMessage)] == ["hello"]
            await turn_finished(session)
        else:
            sent = await await_shortcut_sent(session)
            assert sent.text == body
            await turn_finished(session, opener=sent)
            saved = await JsonFileStateStore(tmp_path / "sessions").load_session(session.session_id())
            assert saved is not None and [msg.text for msg in saved["messages"] if msg.role == "user"] == [body]
            assert session.model.last_user_text().partition(" <system-reminder>")[0] == body


@pytest.mark.parametrize("withdraw", [True, False])
@pytest.mark.parametrize("materialized", [True, False])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_queue_normalizes_visible_expansion_only(
    agent_engine: AgentEngineFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    materialized: bool,
    withdraw: bool,
) -> None:
    write_shortcut("visible", "A\u2028B $ARGUMENTS")
    async with running_session(agent_engine, tmp_path, monkeypatch, agents=[_reader()]) as session:
        enable_direct_send(session)
        answer = await hold_turn(session, tmp_path / "note")
        prefix = "/visible "
        argument = "x" * 460 + "\u2029" + "y" * 460
        if not materialized:
            await type_text(session.pilot, prefix)
        await session.chat._on_paste(events.Paste((prefix if materialized else "") + argument))
        await session.pilot.pause()
        original = session.bar.draft()
        entry = original.references.get("paste", 1)
        assert entry is not None
        expected = "A\nB " + (argument.replace("\u2029", "\n") if materialized else argument)
        queued = await _queue(session, "visible", expected)
        if not materialized:
            assert session.bar.draft().references.get("paste", 1) is entry
        if withdraw:
            await session.pilot.press("escape")
            assert session.seen.of(ev.UserInjectCancel)[-1].injection_id == queued.injection_id
            assert not session.bar.locked and session.bar.draft().sent_text() == expected
            await session.pilot.press("ctrl+z", "ctrl+z")
            assert session.bar.draft().same_identity(original)
            answer.release()
            await turn_finished(session)
            assert session.model.call_count == 2
            assert user_bubbles(session.main) == ["hello"]
        else:
            answer.release()
            await _assert_delivery(session, tmp_path, expected)
            assert not session.bar.locked and not session.chat.text


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_escape_immediately_after_enter_with_an_open_list_withdraws_the_shortcut(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_shortcut("zzfix", "Review this")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        answer = await hold_turn(session)
        await type_text(session.pilot, "/zzfix")
        assert session.main._suggestions.suggestion_mode == "commands"
        session.app.post_message(events.Key("enter", None))
        session.app.post_message(events.Key("escape", None))
        await session.pilot.pause()
        assert session.chat.text == "Review this" and not session.bar.locked
        assert not session.main._state.pending_injection.active
        answer.release()
        await turn_finished(session)
        assert user_bubbles(session.main) == ["hello"]
