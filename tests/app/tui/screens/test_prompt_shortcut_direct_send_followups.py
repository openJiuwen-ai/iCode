# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shortcut gestures, draft revisions, history recall and quote protection during direct send and preview."""

from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING

import pytest
from textual import events

import chrys.service.prompt_shortcuts.shell as prompt_shell
from chrys.app.tui.screens.guides.screen import GuideDialog
from chrys.app.tui.widgets.chrome.suggestion_list import SuggestionList
from chrys.foundation.events import types as ev
from chrys.foundation.models.turns import turn_slices
from chrys.service.llm.mock import MockResponse
from chrys.service.profiles.agents.schema import ApprovalConfig, SkillConfig, ToolsConfig
from chrys.service.state.store import JsonFileStateStore
from tests.app.tui.screens.test_prompt_shortcut_direct_send import (
    POSIX_ONLY,
    await_shortcut_sent,
    enable_direct_send,
)
from tests.app.tui.screens.test_prompt_shortcut_freshness import _STILL_READING
from tests.app.tui.screens.test_prompt_shortcut_send import (
    ALPHA,
    BETA,
    _failed_turn,
    card_state,
    expand_shortcut,
    highlight_shortcut,
    make_agent,
    notices,
    running_session,
    send_plain,
    suggestions_open,
    turn_finished,
    type_text,
    user_bubbles,
    write_shortcut,
)
from tests.support.tui_helpers import click_when_settled
from tests.support.waiting import (
    ENGINE_TEST_WAIT_TIMEOUT,
    ENGINE_TURN_TIMEOUT,
    wait_for,
    with_wait_deadline,
)

if TYPE_CHECKING:
    from textual.pilot import Pilot

    from chrys.app.tui.screens.main.screen import MainScreen
    from tests.support.engines import AgentEngineFactory


async def _tab_on_empty_command_list(pilot: Pilot, main: MainScreen, text: str) -> None:
    """Open *text*'s command list with no selectable row, press Tab, and let it settle."""
    await type_text(pilot, text)
    await wait_for(
        lambda: suggestions_open(main) and main.query_one(SuggestionList)._highlighted is None,
        pilot=pilot,
        timeout=ENGINE_TURN_TIMEOUT,
        description="empty command list open",
    )
    await pilot.press("tab")
    await pilot.pause()


@pytest.mark.parametrize("direct", [False, True], ids=["direct-off", "direct-on"])
@pytest.mark.parametrize("state", ["idle", "running", "retry_mode"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_tab_on_a_no_result_list_never_submits_in_any_state(
    agent_engine: AgentEngineFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    state: str,
    direct: bool,
) -> None:
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        if direct:
            enable_direct_send(session)
        main, pilot, bar, seen = session.main, session.pilot, session.bar, session.seen
        answer = None
        if state == "running":
            answer = session.hold()
            session.model.hold = answer
            await send_plain(session, "hello")
            await wait_for(
                answer.entered.is_set,
                pilot=pilot,
                timeout=ENGINE_TURN_TIMEOUT,
                description="turn running",
            )
        elif state == "retry_mode":
            await _failed_turn(session)
        messages_before = len(seen.of(ev.UserMessage))
        retries_before = len(seen.of(ev.UserRetry))
        injects_before = len(seen.of(ev.UserInject))
        calls_before = session.model.call_count
        bubbles_before = list(user_bubbles(main))

        await _tab_on_empty_command_list(pilot, main, "/zzzzzzprivate")

        assert session.chat.text == "/zzzzzzprivate"
        assert bar.draft_owner is None
        assert len(seen.of(ev.UserMessage)) == messages_before
        assert len(seen.of(ev.UserRetry)) == retries_before
        assert len(seen.of(ev.UserInject)) == injects_before
        assert session.model.call_count == calls_before
        assert not main._state.submit.active
        assert not main._state.pending_injection.active
        assert not bar.locked
        assert user_bubbles(main) == bubbles_before

        if state in ("idle", "retry_mode"):
            await wait_for(
                lambda: main._suggestions._prompt_shortcuts_loading is None,
                pilot=pilot,
                description="shortcut reread settled",
            )
            await pilot.press("enter")
            await wait_for(
                lambda: (
                    len(seen.of(ev.UserMessage)) > messages_before
                    and seen.of(ev.UserMessage)[-1].text == "/zzzzzzprivate"
                    and seen.of(ev.UserMessage)[-1].started_turn
                ),
                pilot=pilot,
                timeout=ENGINE_TURN_TIMEOUT,
                description="Enter still sends the no-result draft",
            )
            await turn_finished(session, opener=seen.of(ev.UserMessage)[-1])
        if answer is not None:
            answer.release()
            await turn_finished(session)


@pytest.mark.parametrize("direct", [False, True], ids=["direct-off", "direct-on"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_tab_on_a_disabled_only_prefix_does_not_submit_while_running(
    agent_engine: AgentEngineFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    direct: bool,
) -> None:
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        if direct:
            enable_direct_send(session)
        main, pilot, bar, seen = session.main, session.pilot, session.bar, session.seen
        answer = session.hold()
        session.model.hold = answer
        await send_plain(session, "hello")
        await wait_for(
            answer.entered.is_set,
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="turn running",
        )
        messages_before = len(seen.of(ev.UserMessage))
        injects_before = len(seen.of(ev.UserInject))
        calls_before = session.model.call_count

        await _tab_on_empty_command_list(pilot, main, "/plu")

        assert session.chat.text == "/plu"
        assert bar.draft_owner is None
        assert len(seen.of(ev.UserMessage)) == messages_before
        assert len(seen.of(ev.UserInject)) == injects_before
        assert session.model.call_count == calls_before
        assert not main._state.pending_injection.active
        assert not bar.locked
        answer.release()
        await turn_finished(session)


@pytest.mark.parametrize(
    ("recalled", "expected"),
    [
        pytest.param("/zzgreet", "Hello there.", id="no-arg-shortcut"),
        pytest.param("/zzg", "/zzg", id="bare-fuzzy-prefix"),
    ],
)
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_up_recalled_slash_draft_sends_directly_on_first_enter_without_a_refresh(
    agent_engine: AgentEngineFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    recalled: str,
    expected: str,
) -> None:
    write_shortcut("zzgreet", "Hello there.")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        app, main, pilot, bar, chat, seen = (
            session.app,
            session.main,
            session.pilot,
            session.bar,
            session.chat,
            session.seen,
        )
        suggestions = main._suggestions
        await wait_for(
            lambda: (
                suggestions.resolve_typed_name("/zzgreet").kind == "shortcut"
                and suggestions._prompt_shortcuts_loading is None
            ),
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="shortcut loaded",
        )
        bar.add_to_history(recalled)

        await pilot.press("up")
        await wait_for(
            lambda: chat.text == recalled and chat._history_browsing,
            pilot=pilot,
            description="history draft recalled",
        )
        assert not suggestions_open(main)
        refresh_calls: list[str] = []
        original_refresh = suggestions.refresh_prompt_shortcuts

        def record_refresh() -> None:
            refresh_calls.append(chat.text)
            original_refresh()

        monkeypatch.setattr(suggestions, "refresh_prompt_shortcuts", record_refresh)
        notices_before = len(notices(app))
        messages_before = len(seen.of(ev.UserMessage))

        await pilot.press("enter")

        if recalled == "/zzgreet":
            sent = await await_shortcut_sent(session)
            assert sent.text == expected
            assert sent.prompt_shortcut is not None and sent.prompt_shortcut.name == "zzgreet"
        else:
            await wait_for(
                lambda: len(seen.of(ev.UserMessage)) > messages_before and seen.of(ev.UserMessage)[-1].started_turn,
                pilot=pilot,
                timeout=ENGINE_TURN_TIMEOUT,
                description="bare fuzzy prefix sent as typed",
            )
            sent = seen.of(ev.UserMessage)[-1]
            assert sent.text == expected
            assert sent.prompt_shortcut is None
        assert refresh_calls == []
        assert all(_STILL_READING not in message for _severity, message in notices(app)[notices_before:])
        assert not chat._history_browsing
        await turn_finished(session, opener=sent)
        await wait_for(lambda: chat.text == "", pilot=pilot, description="composer cleared")
        assert user_bubbles(main) == [expected]


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_expanded_placeholder_fields_own_tab_before_an_inner_shortcut_name(
    agent_engine: AgentEngineFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    write_shortcut("zzinner", "Inner body")
    write_shortcut("zzouter", "/zzinner $1 $2")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        main, pilot, bar, chat, seen = session.main, session.pilot, session.bar, session.chat, session.seen
        await expand_shortcut(session, "zzouter")
        await wait_for(
            lambda: chat.text == "/zzinner argument 1 argument 2" and chat.prompt_fields,
            pilot=pilot,
            description="outer shortcut expanded with fields",
        )
        assert chat.prompt_fields == ((9, 19), (20, 30))
        assert chat.selected_text == "argument 1"

        await type_text(pilot, "alpha")
        await wait_for(
            lambda: chat.text == "/zzinner alpha argument 2",
            pilot=pilot,
            description="first placeholder filled",
        )
        owner = bar.draft_owner
        assert owner is not None and owner.name == "zzouter"

        await pilot.press("tab")
        await wait_for(
            lambda: chat.selected_text == "argument 2",
            pilot=pilot,
            description="Tab selected the next placeholder",
        )
        assert chat.text == "/zzinner alpha argument 2"
        assert bar.draft_owner == owner
        assert not suggestions_open(main)
        assert seen.of(ev.UserMessage) == []
        assert seen.of(ev.UserInject) == []


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_shell_and_workflow_modes_ignore_command_gestures(
    agent_engine: AgentEngineFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    write_shortcut("zzgreet", "Hello there.")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        main, pilot, bar = session.main, session.pilot, session.bar
        await highlight_shortcut(session, "zzgreet")
        assert main._command_key("down")

        bar.shell_mode = True
        try:
            assert not main._command_key("down")
        finally:
            bar.shell_mode = False

        main._workflow.workflow_mode = True
        try:
            assert not main._command_key("down")
        finally:
            main._workflow.workflow_mode = False
        await pilot.pause()


@pytest.mark.parametrize("direct", [True, False], ids=["direct-on", "direct-off"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_a_quote_appended_to_a_folded_paste_command_is_blocked(
    agent_engine: AgentEngineFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    direct: bool,
) -> None:
    commands: list[str] = []

    async def record_command(command: str, *, cwd: str) -> str:
        commands.append(command)
        return "clean"

    monkeypatch.setattr(prompt_shell, "run_shell_command", record_command)
    write_shortcut("zzshell", 'Run: !`echo "$ARGUMENTS"`')
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        if direct:
            enable_direct_send(session)
        app, pilot, bar, chat, seen = session.app, session.pilot, session.bar, session.chat, session.seen
        pasted = "/zzshell one\ntwo\nthree\nfour\nfive\nsix"
        await chat._on_paste(events.Paste(pasted))
        await wait_for(
            lambda: chat.text.startswith("[Pasted text #1"),
            pilot=pilot,
            description="folded paste command",
        )
        assert chat.insert_reference("quote", "quoted text") == "[Quote #1]"
        await wait_for(
            lambda: "[Quote #1]" in chat.text and chat.chat_draft().owner is None,
            pilot=pilot,
            description="independent quote appended to folded paste",
        )
        await wait_for(
            lambda: session.main._suggestions._prompt_shortcuts_loading is None,
            pilot=pilot,
            description="shortcuts loaded",
        )
        original = bar.draft()
        quote_entry = original.references.get("quote", 1)
        assert quote_entry is not None
        notices_before = len(notices(app))
        messages_before = len(seen.of(ev.UserMessage))
        injects_before = len(seen.of(ev.UserInject))
        turns_before = len(seen.of(ev.TurnStarted))

        await pilot.press("enter")
        if not direct:
            await wait_for(
                lambda: (
                    (draft := bar.draft()).owner is not None
                    and draft.owner.name == "zzshell"
                    and "[Quote #1]" in draft.text
                ),
                pilot=pilot,
                description="folded paste command previewed with its quote label",
            )
            assert len(seen.of(ev.UserMessage)) == messages_before
            await pilot.press("enter")
        await wait_for(
            lambda: any("inside a !`command`" in message for _severity, message in notices(app)[notices_before:]),
            pilot=pilot,
            description="quote-in-command warning",
        )

        draft = bar.draft()
        if direct:
            assert draft.same_identity(original)
        else:
            assert draft.owner is not None and draft.owner.name == "zzshell"
        assert "[Quote #1]" in draft.text
        current_quote = draft.references.get("quote", 1)
        assert current_quote is not None and current_quote.identity is quote_entry.identity
        assert "six \n> quoted text" in draft.sent_text()
        assert len(seen.of(ev.UserMessage)) == messages_before
        assert len(seen.of(ev.UserInject)) == injects_before
        assert len(seen.of(ev.TurnStarted)) == turns_before
        assert commands == []
        if not direct:
            assert draft.references.bound is not None
            assert [span.reference.identity for span in draft.references.bound] == [quote_entry.identity]


@POSIX_ONLY
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_a_folded_paste_command_without_a_quote_still_sends_directly(
    agent_engine: AgentEngineFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    write_shortcut("zzshell", 'Run: !`echo "$ARGUMENTS" > plain.txt; echo clean`')
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        pilot, chat = session.pilot, session.chat
        pasted = "/zzshell one\ntwo\nthree\nfour\nfive\nsix"
        await chat._on_paste(events.Paste(pasted))
        await wait_for(
            lambda: chat.text.startswith("[Pasted text #1"),
            pilot=pilot,
            description="folded paste command without a quote",
        )
        await wait_for(
            lambda: session.main._suggestions._prompt_shortcuts_loading is None,
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="shortcut reread settled",
        )

        await pilot.press("enter")

        sent = await await_shortcut_sent(session)
        await turn_finished(session, opener=sent)
        assert sent.prompt_shortcut is not None and sent.prompt_shortcut.name == "zzshell"
        assert Path("plain.txt").read_text(encoding="utf-8") == pasted.removeprefix("/zzshell ") + "\n"
        assert "Run: clean" in session.model.last_user_text()
        await wait_for(lambda: chat.text == "", pilot=pilot, description="composer cleared after folded command")


@pytest.mark.parametrize("direct", [False, True])
@pytest.mark.parametrize("cancel", [False, True])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_loaded_skill_in_switching_shortcut_waits_for_cancel(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, direct: bool, cancel: bool
) -> None:
    body = "/review private material"
    write_shortcut("zzswitch", f"---\nagent: {BETA}\n---\n{body}")
    agent = make_agent(ALPHA)
    agent.skills.inline.append(SkillConfig(name="review", description="Review", instructions="Review the input."))
    agent.tools = ToolsConfig(builtins=["filesystem.read"])
    agent.approval = ApprovalConfig(default="auto", overrides={})
    target = tmp_path / "target.txt"
    target.write_text("note", encoding="utf-8")
    async with running_session(agent_engine, tmp_path, monkeypatch, agents=[agent, make_agent(BETA)]) as session:
        if direct:
            enable_direct_send(session)
        await session.bus.subscribe(ev.UserInjectResult, session.seen)
        main, pilot, bar = session.main, session.pilot, session.bar
        session.model.scripted = [MockResponse(tool_calls=[("read_file", "call-read", {"path": str(target)})])]
        answer = session.hold()
        session.model.hold = answer
        await send_plain(session, "hello")
        await wait_for(answer.entered.is_set, pilot=pilot, timeout=ENGINE_TURN_TIMEOUT, description="turn running")
        await type_text(pilot, "/zzswitch ")
        await pilot.press("enter")
        await wait_for(
            lambda: card_state(main) is not None and session.chat.text == body, pilot=pilot, description="switch card"
        )
        draft = bar.draft()
        assert main._suggestions.resolve_typed_name(draft.text).kind == "skill"
        before = len(session.seen.of(ev.UserMessage))
        await pilot.press("enter")
        assert bar.draft() == draft
        assert card_state(main).agent.value == BETA
        assert not main._state.pending_injection.active
        assert len(session.seen.of(ev.UserMessage)) == before
        assert body not in session.model.last_user_text()
        assert any("Don't switch" in message for _, message in notices(session.app))
        if not cancel:
            answer.release()
            await turn_finished(session)
            assert session.model.call_count == 2
            assert all(
                body not in message.text
                for messages, _ in session.model.call_history
                for message in messages
                if message.role == "user"
            )
            assert bar.draft() == draft
            assert card_state(main).agent.value == BETA
            return
        await click_when_settled(pilot, "#prompt-card-remove")
        await wait_for(lambda: card_state(main) is None, pilot=pilot, description="switch dropped")
        await pilot.press("enter")
        await wait_for(
            lambda: len(session.seen.of(ev.UserMessage)) == before + 1 and not main._state.submit.active,
            pilot=pilot,
            description="append after cancel",
        )
        injected = session.seen.of(ev.UserMessage)[-1]
        assert injected.text == body
        assert injected.started_turn is False and injected.injection_id
        answer.release()
        await turn_finished(session)
        assert session.model.last_user_text().count(body) == 1
        assert any(
            result.injection_id == injected.injection_id and result.consumed is True
            for result in session.seen.of(ev.UserInjectResult)
        )
        assert not session.seen.of(ev.SessionOnlySwitch)


@pytest.mark.parametrize("direct", [False, True])
@pytest.mark.parametrize("kind", ["inline", "folded", "template", "single"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_multiline_builtin_is_message(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, direct: bool, kind: str
) -> None:
    body = "/new\nexplanation"
    write_shortcut("zzmulti", body)
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        if direct:
            enable_direct_send(session)
        pilot, chat = session.pilot, session.chat
        if kind == "template":
            await type_text(pilot, "/zzmulti ")
            await pilot.press("enter")
            if not direct:
                assert chat.text == body and session.bar.draft_owner is not None
                await pilot.press("enter")
            sent = await await_shortcut_sent(session)
            assert sent.text == body
            await turn_finished(session, opener=sent)
            assert body in session.model.last_user_text()
            return
        answer = session.hold()
        session.model.hold = answer
        await send_plain(session, "hello")
        await wait_for(answer.entered.is_set, pilot=pilot, timeout=ENGINE_TURN_TIMEOUT, description="turn running")
        if kind == "folded":
            body += "\nmore" * 5
        if kind == "single":
            body = "/new"
        await chat._on_paste(events.Paste(body))
        await pilot.pause()
        assert chat.text.startswith("[Pasted text") == (kind == "folded")
        await pilot.press("enter")
        if kind == "single":
            assert chat.text == body
            assert not session.main._state.pending_injection.active
            assert any("/new" in msg and "not available" in msg for _, msg in notices(session.app))
        else:
            await wait_for(
                lambda: len(session.seen.of(ev.UserMessage)) == 2, pilot=pilot, description="multiline text submitted"
            )
            assert session.seen.of(ev.UserMessage)[-1].text == body
        assert not session.seen.of(ev.SessionNew)
        answer.release()
        await turn_finished(session)


@pytest.mark.parametrize("direct", [False, True])
@pytest.mark.parametrize("kind", ["enter", "button", "preview", "quote", "single"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_running_builtin_with_folded_arguments(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, direct: bool, kind: str
) -> None:
    write_shortcut("zzmulti", "/new $ARGUMENTS")
    agent = make_agent(ALPHA)
    agent.tools = ToolsConfig(builtins=["filesystem.read"])
    agent.approval = ApprovalConfig(default="auto", overrides={})
    target = tmp_path / "target.txt"
    target.write_text("note", encoding="utf-8")
    async with running_session(agent_engine, tmp_path, monkeypatch, agents=[agent]) as session:
        if direct:
            enable_direct_send(session)
        await session.bus.subscribe(ev.UserInjectResult, session.seen)
        pilot, chat = session.pilot, session.chat
        await session.bus.subscribe(ev.SessionClear, session.seen)
        # A tool call leaves a second model request to consume the queued message.
        session.model.scripted = [MockResponse(tool_calls=[("read_file", "call-read", {"path": str(target)})])]
        answer = session.hold()
        session.model.hold = answer
        await send_plain(session, "hello")
        await wait_for(answer.entered.is_set, pilot=pilot, timeout=ENGINE_TURN_TIMEOUT, description="turn running")
        command = "/clear" if kind == "quote" else "/new"
        await type_text(pilot, "/zzmulti " if kind == "preview" else command + " ")
        await wait_for(lambda: not suggestions_open(session.main), pilot=pilot, description="command list closed")
        lines = "one\ntwo\nthree\nfour\nfive\nsix"
        if kind == "quote":
            assert chat.insert_reference("quote", lines)
        elif kind != "single":
            await chat._on_paste(events.Paste(lines))
            if kind == "preview":
                await pilot.press("tab")
                assert session.bar.draft_owner is not None
            assert chat.text.startswith("/new [Pasted text")
        original = session.bar.draft()
        body = original.sent_text()
        if kind == "button":
            await click_when_settled(pilot, "#running-send-btn")
        else:
            await pilot.press("enter")
        if kind == "single":
            assert session.bar.draft().same_identity(original)
            assert any("/new" in msg and "not available" in msg for _, msg in notices(session.app))
            assert not session.main._state.pending_injection.active
        else:
            assert body == ("/clear \n> " + lines.replace("\n", "\n> ") if kind == "quote" else "/new " + lines)
            await wait_for(
                lambda: len(session.seen.of(ev.UserMessage)) == 2 and not session.main._state.submit.active,
                pilot=pilot,
                description="message admitted",
            )
            injected = session.seen.of(ev.UserMessage)[-1]
            assert injected.text == body
            assert injected.started_turn is False and injected.injection_id
        answer.release()
        await turn_finished(session)
        assert not session.seen.of(ev.SessionNew)
        assert not session.seen.of(ev.SessionClear)
        if kind != "single":
            assert any(
                result.injection_id == injected.injection_id and result.consumed is True
                for result in session.seen.of(ev.UserInjectResult)
            )
        assert session.model.call_count == 2
        assert session.model.last_user_text().count(body) == (0 if kind == "single" else 1)


@pytest.mark.parametrize("gesture", ["off", "tab", "direct", "continue"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_unregistered_path_shortcut_continues_unanswered_turn(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, gesture: str
) -> None:
    body = "/new\nexplanation" if gesture == "continue" else "/tmp 请检查这个目录"
    write_shortcut("zzpath", body)
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        if gesture != "off":
            enable_direct_send(session)
        seen, pilot = session.seen, session.pilot
        await session.bus.subscribe(ev.UnansweredInputDropped, seen)
        await _failed_turn(session)
        await type_text(pilot, "/zzpath ")
        if gesture != "direct":
            await pilot.press("tab" if gesture in ("tab", "continue") else "enter")
            assert session.chat.text == body and session.bar.draft_owner is not None
        if gesture == "continue":
            await click_when_settled(pilot, "#send-btn")
        else:
            await pilot.press("enter")
        await wait_for(
            lambda: len(seen.of(ev.TurnStarted)) == 2,
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="continued turn",
        )
        await turn_finished(session)
        assert [event.text for event in seen.of(ev.UserRetry)] == [body]
        assert [event.text for event in seen.of(ev.UserMessage)] == ["hello"]
        assert not seen.of(ev.UnansweredInputDropped) and not seen.of(ev.SessionNew)
        assert user_bubbles(session.main) == ["hello", body]
        saved = await JsonFileStateStore(tmp_path / "sessions").load_session(session.session_id())
        assert saved is not None
        assert len(turn_slices(saved["messages"])) == 1
        assert session.model.call_count == 2
        assert [m.additional_properties.get("_injected") for m in saved["messages"] if m.role == "user"] == [None, True]
        for messages in (saved["messages"], session.model.call_history[-1][0]):
            assert [m.text.partition(" <system-reminder>")[0] for m in messages if m.role == "user"] == ["hello", body]


@pytest.mark.parametrize("command", ["/help", "/new"])
@pytest.mark.parametrize("work", ["switch", "shell"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_running_builtin_precedes_preview_card(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, command: str, work: str
) -> None:
    suffix = " !`echo unused`" if work == "shell" else " "
    header = f"---\nagent: {BETA}\n---\n" if work == "switch" else ""
    write_shortcut("zzcard", header + "Review" + suffix)
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        main, pilot, chat = session.main, session.pilot, session.chat
        answer = session.hold()
        session.model.hold = answer
        await send_plain(session, "hello")
        await wait_for(answer.entered.is_set, pilot=pilot, timeout=ENGINE_TURN_TIMEOUT, description="turn running")
        await type_text(pilot, "/zzcard ")
        await pilot.press("tab")
        await wait_for(lambda: card_state(main) is not None, pilot=pilot, description="preview card")
        owner = session.bar.draft_owner
        chat.replace(command + suffix, (0, 0), chat.document.end)
        await pilot.pause()
        assert owner is not None and session.bar.draft_owner == owner
        assert card_state(main) is not None and not suggestions_open(main)
        await pilot.press("enter")
        if command == "/help":
            await wait_for(
                lambda: isinstance(session.app.screen, GuideDialog) and session.app.screen.is_mounted,
                pilot=pilot,
                description="guide opened",
            )
            await pilot.press("escape")
        else:
            assert any("/new" in msg and "not available" in msg for _, msg in notices(session.app))
            assert chat.text == command + suffix
            assert session.bar.draft_owner == owner
        assert not session.seen.of(ev.SessionNew)
        assert not session.seen.of(ev.SessionOnlySwitch)
        assert not session.seen.of(ev.PromptCommandsRunning)
        assert len(session.seen.of(ev.UserMessage)) == 1
        answer.release()
        await turn_finished(session)


@pytest.mark.parametrize("gesture", ["off", "tab", "direct"])
@pytest.mark.parametrize("kind", ["template", "argument", "paste", "quote"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_multiline_builtin_shortcut_replaces_unanswered_turn(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, gesture: str, kind: str
) -> None:
    lines = "one\ntwo\nthree\nfour\nfive\nsix"
    template, body = {
        "template": ("/new\nexplanation", "/new\nexplanation"),
        "argument": ("/new", "/new\n\nexplanation"),
        "paste": ("/new $ARGUMENTS", "/new " + lines),
        "quote": ("/new $ARGUMENTS", "/new \n> " + lines.replace("\n", "\n> ")),
    }[kind]
    write_shortcut("zzmulti", template)
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        if gesture != "off":
            enable_direct_send(session)
        seen, pilot = session.seen, session.pilot
        await session.bus.subscribe(ev.UnansweredInputDropped, seen)
        await _failed_turn(session)
        session.chat.insert("/zzmulti " + ("explanation" if kind == "argument" else ""))
        if kind == "paste":
            await session.chat._on_paste(events.Paste(lines))
        if kind == "quote":
            assert session.chat.insert_reference("quote", lines)
        if gesture != "direct":
            await pilot.press("tab" if gesture == "tab" else "enter")
            assert session.bar.draft().sent_text() == body and session.bar.draft_owner is not None
        await pilot.press("enter")
        await wait_for(
            lambda: len(seen.of(ev.TurnStarted)) == 2, pilot=pilot, timeout=ENGINE_TURN_TIMEOUT, description="next turn"
        )
        await turn_finished(session)
        assert not seen.of(ev.UserRetry) and not seen.of(ev.SessionNew)
        assert [event.text for event in seen.of(ev.UserMessage)] == ["hello", body]
        assert len(seen.of(ev.UnansweredInputDropped)) == 1
        assert user_bubbles(session.main) == [body]
        assert session.model.call_count == 2
        saved = await JsonFileStateStore(tmp_path / "sessions").load_session(session.session_id())
        assert saved is not None
        for messages in (saved["messages"], session.model.call_history[-1][0]):
            (user,) = [m for m in messages if m.role == "user"]
            assert user.text.partition(" <system-reminder>")[0] == body
            assert not user.additional_properties.get("_injected")


@pytest.mark.parametrize("work", ["switch", "shell"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_running_multiline_direct_send_still_checks_card(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, work: str
) -> None:
    from tests.app.tui.screens.test_prompt_shortcut_direct_send_queue import _hold_turn

    commands = []

    async def record_command(command: str, *, cwd: str) -> str:
        commands.append(command)
        return "unused"

    monkeypatch.setattr(prompt_shell, "run_shell_command", record_command)
    header = f"---\nagent: {BETA}\n---\n" if work == "switch" else ""
    body = "/new\nexplanation" if work == "switch" else "/new\n!`unused`"
    write_shortcut("zzmulti", header + body)
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        answer = await _hold_turn(session)
        await type_text(session.pilot, "/zzmulti ")
        original = session.bar.draft()
        await session.pilot.press("enter")
        assert session.bar.draft().same_identity(original) and not session.bar.locked
        assert not session.main._state.pending_injection.active
        assert [event.text for event in session.seen.of(ev.UserMessage)] == ["hello"]
        answer.release()
        await turn_finished(session)
        assert not session.seen.of(ev.SessionNew) and not session.seen.of(ev.SessionOnlySwitch)
        assert not commands and not session.seen.of(ev.PromptCommandsRunning)
