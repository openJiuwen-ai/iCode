# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A running turn's disabled built-in name keeps its meaning; explicit navigation may choose a similar shortcut."""

from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING

import pytest

from chrys.foundation.events import types as ev
from chrys.service.llm.mock import MockResponse
from chrys.service.profiles.agents.schema import ApprovalConfig, ToolsConfig
from tests.app.tui.screens.test_prompt_shortcut_direct_send import enable_direct_send
from tests.app.tui.screens.test_prompt_shortcut_send import (
    ALPHA,
    _shortcut_row,
    await_injection_admitted,
    clear_composer,
    make_agent,
    notices,
    profile_tag,
    running_session,
    send_plain,
    shortcut_messages,
    suggestions_open,
    turn_finished,
    type_text,
    user_bubbles,
    write_shortcut,
)
from tests.support.waiting import (
    ENGINE_TEST_WAIT_TIMEOUT,
    ENGINE_TURN_TIMEOUT,
    wait_for,
    with_wait_deadline,
)

if TYPE_CHECKING:
    from tests.support.engines import AgentEngineFactory


@pytest.mark.parametrize("direct", [True, False])
@pytest.mark.parametrize("closed", [True, False])
@pytest.mark.parametrize(
    ("builtin", "canonical", "similar"),
    [("new", "new", "newone"), ("clear", "clear", "clearer"), ("quit", "exit", "quitter")],
)
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_running_disabled_builtin_warns_but_explicit_down_enter_previews_the_similar_shortcut(
    agent_engine: AgentEngineFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    builtin: str,
    canonical: str,
    similar: str,
    direct: bool,
    closed: bool,
) -> None:
    body = f"Shortcut body for {similar}"
    write_shortcut(similar, body)
    target = tmp_path / "target.txt"
    target.write_text("note", encoding="utf-8")
    agent = make_agent(ALPHA)
    agent.tools = ToolsConfig(builtins=["filesystem.read"])
    agent.approval = ApprovalConfig(default="auto", overrides={})
    async with running_session(agent_engine, tmp_path, monkeypatch, agents=[agent]) as session:
        if direct:
            enable_direct_send(session)
        main, pilot, app, chat = session.main, session.pilot, session.app, session.chat
        session.model.scripted = [
            MockResponse(tool_calls=[("read_file", "call-read", {"path": str(target)})]),
            MockResponse(text="Done."),
        ]
        answer = session.hold()
        session.model.hold = answer
        await send_plain(session, "hello")
        await wait_for(answer.entered.is_set, pilot=pilot, timeout=ENGINE_TURN_TIMEOUT, description="turn running")
        messages_before = len(session.seen.of(ev.UserMessage))
        notice_before = len(notices(app))

        await type_text(pilot, f"/{builtin}")
        await wait_for(
            lambda: (
                suggestions_open(main)
                and _shortcut_row(main, similar) is not None
                and main._suggestions._prompt_shortcuts_loading is None
            ),
            pilot=pilot,
            description=f"/{builtin} list with /{similar}",
        )
        assert chat.text == f"/{builtin}"

        from chrys.app.tui.widgets.chrome.suggestion_list import SuggestionList

        popup = main.query_one(SuggestionList)
        assert popup.chosen_value is None and popup.highlighted_prompt == f"/{similar}"
        if closed:
            await pilot.press("escape")
            assert not suggestions_open(main)

        # No arrow navigation: the disabled exact built-in keeps its own name, even with the
        # similar shortcut visible in the list. The draft stays and no shortcut is submitted.
        await pilot.press("enter")
        await wait_for(
            lambda: len(notices(app)) > notice_before,
            pilot=pilot,
            description="disabled command warning",
        )
        warnings = [message for _severity, message in notices(app)[notice_before:]]
        assert any(
            f"/{canonical}" in message and "not available while agent is running" in message for message in warnings
        )
        assert chat.text == f"/{builtin}"
        assert len(session.seen.of(ev.UserMessage)) == messages_before
        assert not main._state.pending_injection.active
        assert session.seen.of(ev.SessionNew) == []
        assert profile_tag(main) == ALPHA

        # An explicit arrow navigation marks the visible similar shortcut row as the chosen
        # target; Down+Enter in one real key burst previews that shortcut.
        await clear_composer(session)
        await type_text(pilot, f"/{builtin}")
        await wait_for(
            lambda: suggestions_open(main) and _shortcut_row(main, similar) is not None,
            pilot=pilot,
            description=f"/{builtin} list reopened",
        )
        shortcut_before = len(shortcut_messages(session))
        await pilot.press("down", "enter")
        assert chat.text == body
        assert len(shortcut_messages(session)) == shortcut_before
        assert not session.bar.locked
        await pilot.press("enter")
        await wait_for(
            lambda: (
                len(shortcut_messages(session)) > shortcut_before
                and main._state.pending_injection.active
                and session.bar.locked
            ),
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="selected similar shortcut queued once",
        )
        admitted = await await_injection_admitted(session, after=messages_before)
        queued = shortcut_messages(session)[-1]
        assert queued is admitted
        assert queued.text == body
        assert queued.prompt_shortcut is not None and queued.prompt_shortcut.name == similar
        assert not queued.started_turn
        assert session.seen.of(ev.SessionNew) == []
        assert chat.text == body

        answer.release()
        await wait_for(
            lambda: not main._state.pending_injection.active and not session.bar.locked,
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="queued shortcut settled",
        )
        await wait_for(
            lambda: user_bubbles(main).count(body) == 1,
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="selected shortcut shown once",
        )
        await turn_finished(session)
        assert any(
            result.injection_id == queued.injection_id and result.consumed is True
            for result in session.seen.of(ev.UserInjectResult)
        )
        assert len(shortcut_messages(session)) == shortcut_before + 1
        assert list(shortcut_messages(session)) == [queued]
        assert session.seen.of(ev.SessionNew) == []
        assert profile_tag(main) == ALPHA


@pytest.mark.parametrize("direct", [False, True])
@pytest.mark.parametrize("gesture", ["enter", "escape", "tab", "approval"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_running_subcommand_feedback(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, direct: bool, gesture: str
) -> None:
    from tests.app.tui.screens.test_prompt_shortcut_direct_send_queue import _hold_turn

    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        if direct:
            enable_direct_send(session)
        await session.bus.subscribe(ev.SetApprovalMode, session.seen)
        answer = await _hold_turn(session)
        main, pilot, app = session.main, session.pilot, session.app
        try:
            await type_text(pilot, "/approval manual" if gesture == "approval" else "/settings safety")
            await wait_for(
                lambda: suggestions_open(main) and main._suggestions.suggestion_mode == "subcommands",
                pilot=pilot,
                description="subcommand list shown",
            )
            original = session.bar.draft()
            before = len(notices(app))
            if gesture == "escape":
                await pilot.press("escape")
                assert not suggestions_open(main)
            await pilot.press("tab" if gesture == "tab" else "enter")
            assert app.screen is main and not suggestions_open(main)
            if gesture == "approval":
                await wait_for(
                    lambda: bool(session.seen.of(ev.SetApprovalMode)), pilot=pilot, description="manual mode"
                )
                assert [event.mode for event in session.seen.of(ev.SetApprovalMode)] == ["manual"]
                assert not session.chat.text
            else:
                assert session.bar.draft().same_identity(original) and session.chat.text == "/settings safety"
                assert not session.seen.of(ev.SetApprovalMode)
            warning = ("warning", "/settings is not available while agent is running")
            assert notices(app)[before:] == ([warning] if gesture in ("enter", "escape") else [])
            if gesture == "enter":
                await pilot.press("enter")
                assert notices(app)[before:] == [warning, warning]
                assert session.bar.draft().same_identity(original)
        finally:
            answer.release()
        await turn_finished(session)
        assert [event.text for event in session.seen.of(ev.UserMessage)] == ["hello"]
        assert session.model.call_count == 1 and user_bubbles(main) == ["hello"]
        assert not session.seen.of(ev.SessionOnlySwitch) and not session.seen.of(ev.PromptCommandsRunning)
