# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A running turn's disabled built-in name keeps its meaning; explicit navigation may choose a similar shortcut."""

from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING

import pytest

from chrys.foundation.events import types as ev
from tests.app.tui.screens.test_prompt_shortcut_direct_send import (
    enable_direct_send,
    hold_turn,
)
from tests.app.tui.screens.test_prompt_shortcut_direct_send_queue import (
    _assert_delivery,
    _queue,
    _reader,
)
from tests.app.tui.screens.test_prompt_shortcut_send import (
    ALPHA,
    _shortcut_row,
    clear_composer,
    notices,
    profile_tag,
    running_session,
    shortcut_messages,
    suggestions_open,
    turn_finished,
    type_text,
    user_bubbles,
    write_shortcut,
)
from tests.support.waiting import (
    ENGINE_TEST_WAIT_TIMEOUT,
    wait_for,
    with_wait_deadline,
)

if TYPE_CHECKING:
    from tests.support.engines import AgentEngineFactory

pytestmark = pytest.mark.usefixtures("immediate_shortcut_read")


@pytest.mark.parametrize(
    ("builtin", "canonical", "similar", "direct", "closed"),
    [
        ("new", "new", "newone", True, False),
        ("clear", "clear", "clearer", False, False),
        ("quit", "exit", "quitter", True, True),
    ],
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
    async with running_session(agent_engine, tmp_path, monkeypatch, agents=[_reader()]) as session:
        if direct:
            enable_direct_send(session)
        main, pilot, app, chat = session.main, session.pilot, session.app, session.chat
        answer = await hold_turn(session, tmp_path / "target.txt")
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
        assert [msg.text for msg in session.seen.of(ev.UserMessage)] == ["hello"]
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
        await pilot.press("down", "enter")
        assert chat.text == body and not session.bar.locked and not shortcut_messages(session)
        queued = await _queue(session, similar, body)
        answer.release()
        await _assert_delivery(session, tmp_path, body)
        assert list(shortcut_messages(session)) == [queued] and not session.seen.of(ev.SessionNew)


@pytest.mark.parametrize(("direct", "gesture"), [(True, "enter"), (True, "escape"), (False, "tab"), (True, "approval")])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_running_subcommand_feedback(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, direct: bool, gesture: str
) -> None:

    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        if direct:
            enable_direct_send(session)
        await session.bus.subscribe(ev.SetApprovalMode, session.seen)
        answer = await hold_turn(session)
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
