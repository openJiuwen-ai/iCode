# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Spec tests: sending ready prompt shortcuts directly on Enter.

The shared app/engine harness lives in ``test_prompt_shortcut_send.py``. The
tests here cover the direct-send setting, the gesture and draft-revision rules
that keep a live list selection from consuming a changed draft, composer
availability guards, and retry hand-back after a refusal.
"""

from __future__ import annotations

import json
import sys
import textwrap
from pathlib import Path
from typing import TYPE_CHECKING

import pytest
from textual import events
from textual.widgets import Button

import chrys.service.prompt_shortcuts.shell as prompt_shell
from chrys.app.tui.screens.dialogs.agent_load import AgentLoadDialog
from chrys.app.tui.screens.guides.screen import GuideDialog
from chrys.app.tui.widgets.chrome.input_bar import ChatDraft, InputBar
from chrys.app.tui.widgets.chrome.prompt_card import PromptCard
from chrys.app.tui.widgets.chrome.suggestion_list import SuggestionList
from chrys.foundation.events import types as ev
from chrys.foundation.platform import get_platform
from chrys.orchestration.engine.run.runtime_skills import RuntimeSkillRefresher
from chrys.service.llm.mock import MockResponse
from chrys.service.state.store import JsonFileStateStore
from tests.app.tui.screens._prompt_flow_helpers import install_managed_shortcut
from tests.app.tui.screens.test_prompt_shortcut_send import (
    ALPHA,
    BETA,
    BROKEN_MODEL,
    FAST_MODEL,
    MAIN_MODEL,
    MODEL_NAMES,
    Hold,
    Session,
    _failed_turn,
    _shortcut_row,
    await_commands_ended,
    await_commands_running,
    await_error,
    break_the_shell,
    card_state,
    clear_composer,
    expand_shortcut,
    held_command,
    highlight_shortcut,
    hold_next,
    loaded_shortcut_path,
    make_agent,
    model_tag,
    no_turn,
    notices,
    profile_tag,
    running_session,
    send_plain,
    set_input_unavailable,
    shortcut_messages,
    status_line,
    suggestions_open,
    turn_finished,
    type_text,
    user_bubbles,
    wait_ready,
    write_project_shortcut,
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
    from tests.support.engines import AgentEngineFactory

pytestmark = pytest.mark.usefixtures("immediate_shortcut_read")

POSIX_ONLY = pytest.mark.skipif(
    sys.platform == "win32", reason="the shortcut's commands are POSIX shell (a loop on a marker file, a redirect)"
)

# ---------------------------------------------------------------------------
# 27. Safety setting: ready shortcuts send directly on Enter
# ---------------------------------------------------------------------------


def enable_direct_send(session: Session) -> None:
    session.engine.settings_handle.override(prompt_shortcuts_direct_send=True)


async def assert_returned_expansion(session: Session, original: ChatDraft, expected: str) -> None:
    await wait_for(
        lambda: not session.main._state.submit.active and session.bar.draft_owner is not None,
        pilot=session.pilot,
        description="editable expansion returned",
    )
    draft = session.bar.draft()
    name = original.text.strip().removeprefix("/")
    assert draft.owner is not None and draft.owner.name == name and draft.owner.path == loaded_shortcut_path(name)
    assert not session.bar.locked
    assert draft.sent_text() == expected
    session.chat.action_undo()
    assert not session.chat.text
    session.chat.action_undo()
    assert session.bar.draft().same_identity(original)
    await session.pilot.pause()


async def await_shortcut_sent(session: Session, *, before: int = 0) -> ev.UserMessage:
    await wait_for(
        lambda: (
            len(shortcut_messages(session)) > before
            and shortcut_messages(session)[len(shortcut_messages(session)) - 1].started_turn
        ),
        pilot=session.pilot,
        timeout=ENGINE_TURN_TIMEOUT,
        description="shortcut message sent",
    )
    return shortcut_messages(session)[-1]


def write_blocking_prompt_submit_hook(reason: str) -> None:
    path = get_platform().config_dir / "hooks" / "hooks.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    body = textwrap.dedent(f"""
        import json, os
        with open(os.environ["CHRYS_HOOK_RESULT"], "w") as f:
            json.dump({{"action": "block", "reason": {reason!r}}}, f)
        """)
    document = {
        "version": 1,
        "hooks": [
            {
                "id": "guard",
                "event": "user_prompt_submit",
                "run": {"type": "command", "argv": [sys.executable, "-c", body]},
                "execution": {"mode": "blocking", "timeout_seconds": 30},
            }
        ],
    }
    path.write_text(json.dumps(document), encoding="utf-8")


async def open_shortcut(session: Session, name: str, entry: str = "typed") -> None:
    candidate = entry == "candidate"
    await type_text(session.pilot, f"/{name}" if candidate else f"/{name} ")
    await wait_for(
        lambda: (
            suggestions_open(session.main) == candidate and session.main._suggestions._prompt_shortcuts_loading is None
        ),
        pilot=session.pilot,
        description=f"/{name} loaded",
    )


async def hold_turn(session: Session, target: Path | None = None) -> Hold:
    """Keep a turn open while the user composes a follow-up."""
    if target is not None:
        target.write_text("note", encoding="utf-8")
        session.model.scripted = [
            MockResponse(tool_calls=[("read_file", "call-read", {"path": str(target)})]),
            MockResponse(text="Done."),
        ]
    answer = session.hold()
    session.model.hold = answer
    await send_plain(session, "hello")
    await wait_for(answer.entered.is_set, pilot=session.pilot, timeout=ENGINE_TURN_TIMEOUT, description="turn running")
    return answer


@pytest.mark.parametrize("entry", ["typed", "candidate"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_default_off_previews_before_sending(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, entry: str
) -> None:
    write_shortcut("zzgreet", "Review this")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        await open_shortcut(session, "zzgreet", entry)
        await session.pilot.press("enter")
        assert session.chat.text == "Review this" and session.bar.draft_owner is not None
        assert not session.seen.of(ev.UserMessage) and not session.model.call_count
        await session.pilot.press("enter")
        sent = await await_shortcut_sent(session)
        await turn_finished(session, opener=sent)
        assert sent.text == "Review this" and sent.prompt_shortcut.name == "zzgreet"
        assert session.model.call_count == 1 and user_bubbles(session.main) == ["Review this"]


@pytest.mark.parametrize(
    ("name", "template", "arguments", "expected"),
    [
        ("zzgreet", "Hello there.", "", "Hello there."),
        ("zzextra", "Hello there.", "extra", "Hello there.\n\nextra"),
        ("zzreview", "Review $ARGUMENTS now", "auth logic", "Review auth logic now"),
        ("zzcmp", "$1|$2", '"a b" c d', "a b|c d"),
    ],
    ids=["no-args", "appended-args", "arguments", "quoted-positionals"],
)
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_typed_enter_sends_a_ready_shortcut_with_its_expanded_text_and_history(
    agent_engine: AgentEngineFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    name: str,
    template: str,
    arguments: str,
    expected: str,
) -> None:
    write_shortcut(name, template)
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        main, pilot, chat = session.main, session.pilot, session.chat
        await type_text(pilot, f"/{name} {arguments}")
        await wait_for(lambda: not suggestions_open(main), pilot=pilot, description="the / list closed")

        await pilot.press("enter")

        sent = await await_shortcut_sent(session)
        assert sent.text == expected
        assert sent.prompt_shortcut == ev.PromptShortcutRef(name=name, path=loaded_shortcut_path(name))
        assert sent.injection_id is None
        await turn_finished(session, opener=sent)
        assert user_bubbles(main) == [expected]
        assert expected in session.model.last_user_text()
        loaded = await JsonFileStateStore(tmp_path / "sessions").load_session(session.session_id())
        assert loaded is not None
        saved_users = [message for message in loaded["messages"] if message.role == "user"]
        assert saved_users[-1].text == expected
        await wait_for(lambda: chat.text == "", pilot=pilot, description="composer cleared")
        await pilot.press("up")
        await wait_for(lambda: chat.text == expected, pilot=pilot, description="input history keeps the sent text")


@pytest.mark.parametrize("query", ["/", "/zzg"], ids=["slash-list", "fuzzy-prefix"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_candidate_enter_on_a_slash_or_fuzzy_list_previews_before_sending(
    agent_engine: AgentEngineFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    query: str,
) -> None:
    write_shortcut("zzgreet", "Hello there.")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        main, pilot, chat = session.main, session.pilot, session.chat
        await highlight_shortcut(session, "zzgreet", query=query)
        assert suggestions_open(main)

        await pilot.press("enter")
        assert chat.text == "Hello there."
        assert not session.seen.of(ev.UserMessage)
        assert not session.model.call_count
        assert not user_bubbles(main)
        await pilot.press("enter")

        sent = await await_shortcut_sent(session)
        assert sent.text == "Hello there."
        assert sent.prompt_shortcut == ev.PromptShortcutRef(name="zzgreet", path=loaded_shortcut_path("zzgreet"))
        await wait_for(lambda: chat.text == "" and not suggestions_open(main), pilot=pilot, description="draft sent")
        await turn_finished(session, opener=sent)
        assert "Hello there." in session.model.last_user_text()
        assert user_bubbles(main) == ["Hello there."]


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_candidate_enter_sends_a_ready_shortcut_in_one_gesture(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_shortcut("zzgreet", "Hello there.")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        main, pilot, chat = session.main, session.pilot, session.chat
        await highlight_shortcut(session, "zzgreet")
        assert suggestions_open(main)

        await pilot.press("enter")

        sent = await await_shortcut_sent(session)
        assert sent.text == "Hello there."
        assert sent.prompt_shortcut == ev.PromptShortcutRef(name="zzgreet", path=loaded_shortcut_path("zzgreet"))
        await wait_for(lambda: chat.text == "" and not suggestions_open(main), pilot=pilot, description="draft sent")
        await turn_finished(session, opener=sent)
        assert "Hello there." in session.model.last_user_text()
        assert user_bubbles(main) == ["Hello there."]


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_a_ready_candidate_sends_once_when_two_enters_arrive(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_shortcut("zzgreet", "Hello there.")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        main, pilot = session.main, session.pilot
        await highlight_shortcut(session, "zzgreet")
        await pilot.press("enter", "enter")

        sent = await await_shortcut_sent(session)
        await turn_finished(session, opener=sent)
        assert len(shortcut_messages(session)) == 1
        assert user_bubbles(main) == ["Hello there."]
        assert session.chat.text == ""


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_a_candidate_or_typed_shortcut_with_missing_arguments_still_expands(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_shortcut("zzneed", "Need $1 and $3")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        main, pilot = session.main, session.pilot
        await highlight_shortcut(session, "zzneed")
        await pilot.press("enter")
        await wait_for(
            lambda: (draft := session.bar.draft()) is not None and draft.owner is not None and len(draft.fields) == 2,
            pilot=pilot,
            description="candidate Enter expands the missing fields",
        )
        assert session.bar.draft().text == "Need argument 1 and argument 3"
        assert not suggestions_open(main)
        assert not session.seen.of(ev.UserMessage) and not session.main._state.submit.active

        await clear_composer(session)
        await type_text(pilot, "/zzneed a b")
        await wait_for(lambda: not suggestions_open(main), pilot=pilot, description="the / list closed")
        await pilot.press("enter")
        await wait_for(
            lambda: (draft := session.bar.draft()) is not None and draft.owner is not None and len(draft.fields) == 1,
            pilot=pilot,
            description="typed Enter expands the missing field",
        )
        assert session.bar.draft().text == "Need a and argument 3"
        assert not session.seen.of(ev.UserMessage) and not session.main._state.submit.active


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_tab_mouse_row_and_send_button_still_expand_a_ready_shortcut(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_shortcut("zzgreet", "Hello there.")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        main, pilot, chat = session.main, session.pilot, session.chat

        # Tab keeps expanding.
        draft = await expand_shortcut(session, "zzgreet")
        assert draft.text == "Hello there."
        assert not session.seen.of(ev.UserMessage) and not session.main._state.submit.active
        await clear_composer(session)

        # A mouse click on the row selects without executing.
        suggestions = main.query_one(SuggestionList)
        await type_text(pilot, "/zzgreet")
        await wait_for(
            lambda: suggestions_open(main) and _shortcut_row(main, "zzgreet") is not None,
            pilot=pilot,
            description="shortcut row listed",
        )
        target = _shortcut_row(main, "zzgreet")
        assert target is not None
        y = suggestions.gutter.top + (target - suggestions._window_start)
        await click_when_settled(pilot, suggestions, offset=(suggestions.gutter.left + 1, y))
        await wait_for(
            lambda: session.bar.draft_owner is not None and chat.text == "Hello there.",
            pilot=pilot,
            description="row click expanded the shortcut",
        )
        assert not session.seen.of(ev.UserMessage) and not session.main._state.submit.active
        await clear_composer(session)

        # The Send button is not an Enter gesture.
        await open_shortcut(session, "zzgreet")
        await click_when_settled(pilot, "#send-btn")
        await wait_for(
            lambda: session.bar.draft_owner is not None and chat.text == "Hello there.",
            pilot=pilot,
            description="Send button expanded the shortcut",
        )
        assert not session.seen.of(ev.UserMessage) and not session.main._state.submit.active


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_the_continue_button_in_retry_mode_still_expands_the_shortcut(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_shortcut("zzgreet", "Hello there.")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        _main, pilot, chat = session.main, session.pilot, session.chat
        await _failed_turn(session)
        before = len(session.seen.of(ev.UserMessage))
        await open_shortcut(session, "zzgreet")

        await click_when_settled(pilot, "#send-btn")

        await wait_for(
            lambda: session.bar.draft_owner is not None and chat.text == "Hello there.",
            pilot=pilot,
            description="Continue expanded instead of sending directly",
        )
        assert len(session.seen.of(ev.UserMessage)) == before
        assert session.seen.of(ev.UserRetry) == []
        assert session.bar.retry_mode


@POSIX_ONLY
@pytest.mark.parametrize("trigger", ["typed", "candidate"], ids=["typed-enter", "candidate-enter"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_a_ready_shortcut_runs_its_commands_directly_on_enter(
    agent_engine: AgentEngineFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    trigger: str,
) -> None:
    command = "echo clean > ran.txt; echo clean"
    write_shortcut("zzcmd", f"Status: !`{command}`")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        main, pilot, chat = session.main, session.pilot, session.chat
        if trigger == "candidate":
            await highlight_shortcut(session, "zzcmd")
        else:
            await open_shortcut(session, "zzcmd")

        card = main.query_one(PromptCard)
        shown = []
        show = card.show_state

        def record_show(state):
            shown.append(state)
            show(state)

        frames = []
        paint = main._compositor_refresh

        def record_frame() -> None:
            frames.append(card.visible and card.display)
            paint()

        monkeypatch.setattr(main, "_compositor_refresh", record_frame)
        monkeypatch.setattr(card, "show_state", record_show)
        await pilot.press("enter")

        sent = await await_shortcut_sent(session)
        assert sent.text == f"Status: !`{command}`"
        assert sent.prompt_shortcut == ev.PromptShortcutRef(name="zzcmd", path=loaded_shortcut_path("zzcmd"))
        await turn_finished(session, opener=sent)
        await wait_for(lambda: chat.text == "", pilot=pilot, description="composer cleared")
        assert Path("ran.txt").exists()
        assert "Status: clean" in session.model.last_user_text()
        assert "!`" not in session.model.last_user_text()
        assert user_bubbles(main) == ["Status: clean"]
        assert not shown
        assert frames and not any(frames)
        assert card_state(main) is None
        loaded = await JsonFileStateStore(tmp_path / "sessions").load_session(session.session_id())
        assert loaded is not None
        saved_users = [message for message in loaded["messages"] if message.role == "user"]
        assert saved_users[-1].text == "Status: clean"


@POSIX_ONLY
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_a_working_directory_shortcut_runs_its_commands_directly_on_enter(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_project_shortcut("zzlocal", "Local: !`echo local > local.txt; echo local`")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        main, pilot, chat = session.main, session.pilot, session.chat
        await wait_for(
            lambda: main._suggestions.resolve_typed_name("/zzlocal x").kind == "shortcut",
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="project shortcut loaded",
        )
        await open_shortcut(session, "zzlocal")

        await pilot.press("enter")

        sent = await await_shortcut_sent(session)
        await turn_finished(session, opener=sent)
        await wait_for(lambda: chat.text == "", pilot=pilot, description="composer cleared")
        assert sent.prompt_shortcut is not None and sent.prompt_shortcut.name == "zzlocal"
        assert Path("local.txt").exists()
        assert "Local: local" in session.model.last_user_text()
        assert user_bubbles(main) == ["Local: local"]
        assert card_state(main) is None


@POSIX_ONLY
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_other_slash_routes_and_recursion_still_expand_for_preview(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_shortcut("zzcmd", "Status: !`echo clean > ran.txt`")
    write_shortcut("zzhelp", "/help please")
    write_shortcut("zzclear", "/clear")
    write_shortcut("zzouter", "/zzcmd go")
    write_shortcut("zzloop", "/zzloop again")
    write_shortcut("zzbtw", "/btw hello")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        main, pilot = session.main, session.pilot

        async def submit_expecting_expand(name: str, expected_text: str) -> None:
            await open_shortcut(session, name)
            await pilot.press("enter")
            await wait_for(
                lambda: (
                    (draft := session.bar.draft()) is not None
                    and draft.owner is not None
                    and draft.owner.name == name
                    and draft.text == expected_text
                ),
                pilot=pilot,
                description=f"/{name} expanded for preview",
            )
            assert not session.seen.of(ev.UserMessage) and not session.main._state.submit.active

        await session.bus.subscribe(ev.SessionClear, session.seen)
        await submit_expecting_expand("zzclear", "/clear")
        assert not session.seen.of(ev.SessionClear)
        await clear_composer(session)
        await submit_expecting_expand("zzhelp", "/help please")
        assert session.app.screen is main
        await clear_composer(session)

        await submit_expecting_expand("zzouter", "/zzcmd go")
        await clear_composer(session)

        await submit_expecting_expand("zzloop", "/zzloop again")
        await clear_composer(session)

        await submit_expecting_expand("zzbtw", "/btw hello")
        assert not Path("ran.txt").exists()
        assert not session.seen.of(ev.TurnStarted)


@POSIX_ONLY
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_a_prompt_hook_blocks_a_direct_command_before_it_runs(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_blocking_prompt_submit_hook("blocked by guard")
    write_shortcut("zzcmd", "Status: !`echo clean > ran.txt`")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        pilot = session.pilot
        await open_shortcut(session, "zzcmd")

        await pilot.press("enter")

        error = await await_error(session, "hook_blocked")
        assert "blocked by guard" in error.message
        await assert_returned_expansion(session, ChatDraft("/zzcmd "), "Status: !`echo clean > ran.txt`")
        assert not Path("ran.txt").exists()
        assert no_turn(session)
        assert not shortcut_messages(session)[-1].started_turn
        assert card_state(session.main) is None


@POSIX_ONLY
@pytest.mark.parametrize("failure", ["start_failed", "timeout"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_a_direct_command_failure_returns_the_original_draft(
    agent_engine: AgentEngineFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    failure: str,
) -> None:
    if failure == "timeout":
        write_shortcut("zzwait", "Wait !`sleep 5`")
        monkeypatch.setattr(prompt_shell, "SHELL_TIMEOUT_SECONDS", 0.2)
    else:
        write_shortcut("zzwait", "Wait !`echo ok`")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        _main, pilot, chat = session.main, session.pilot, session.chat
        expected = ChatDraft("/zzwait ")
        if failure == "start_failed":
            break_the_shell(monkeypatch, tmp_path)
        await open_shortcut(session, "zzwait")

        await pilot.press("enter")

        await await_error(session, "prompt_shortcut_command_failed")
        sent = shortcut_messages(session)[-1]
        assert (await await_commands_ended(session, sent)).outcome == "command_failed"
        await assert_returned_expansion(session, expected, sent.text)
        assert card_state(session.main) is None
        assert not sent.started_turn
        assert no_turn(session)
        assert chat.text != ""


@POSIX_ONLY
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_esc_while_a_direct_command_runs_returns_the_original_draft(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_shortcut("zzwait", f"Wait {held_command('go', 'ok')}")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        main, pilot, app = session.main, session.pilot, session.app
        expected = ChatDraft("/zzwait ")
        await open_shortcut(session, "zzwait")

        await pilot.press("enter")

        sent, _running = await await_commands_running(session)
        await wait_for(
            lambda: "Running 1 command" in status_line(main) and "Esc" in status_line(main),
            pilot=pilot,
            description="direct command status shown",
        )
        notices_before = len(notices(app))
        await pilot.press("escape")

        assert (await await_commands_ended(session, sent)).outcome == "cancelled"
        await assert_returned_expansion(session, expected, sent.text)
        assert card_state(session.main) is None
        assert not sent.started_turn
        assert no_turn(session)
        assert session.seen.of(ev.UserInterrupt) == []
        assert "Running 1 command" not in status_line(main)
        assert len(notices(app)) == notices_before


@POSIX_ONLY
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_commands_from_arguments_or_folded_pastes_run_directly(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_shortcut("zzinject", "Run: $ARGUMENTS")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        main, pilot, chat = session.main, session.pilot, session.chat

        typed = "!`echo typed > typed.txt; echo typed`"
        await type_text(pilot, "/zzinject ")
        await chat._on_paste(events.Paste(typed))
        await wait_for(lambda: chat.text == f"/zzinject {typed}", pilot=pilot, description="typed command argument")
        await pilot.press("enter")

        sent = await await_shortcut_sent(session)
        await turn_finished(session, opener=sent)
        await wait_for(lambda: chat.text == "", pilot=pilot, description="composer cleared after typed command")
        assert sent.prompt_shortcut == ev.PromptShortcutRef(name="zzinject", path=loaded_shortcut_path("zzinject"))
        assert Path("typed.txt").exists()
        assert "Run: typed" in session.model.last_user_text()
        assert "!`" not in session.model.last_user_text()
        assert user_bubbles(main) == ["Run: typed"]
        assert card_state(main) is None

        pasted = "one\ntwo\nthree\nfour\nfive\n!`echo folded > folded.txt; echo folded`"
        await type_text(pilot, "/zzinject ")
        await chat._on_paste(events.Paste(pasted))
        await wait_for(
            lambda: chat.text.startswith("/zzinject [Pasted text #1"),
            pilot=pilot,
            description="folded command argument",
        )
        before = len(shortcut_messages(session))
        await pilot.press("enter")

        sent = await await_shortcut_sent(session, before=before)
        await turn_finished(session, opener=sent)
        await wait_for(lambda: chat.text == "", pilot=pilot, description="composer cleared after folded argument")
        assert Path("folded.txt").exists()
        assert "Run: one" in session.model.last_user_text()
        assert "folded" in session.model.last_user_text()
        assert "!`" not in session.model.last_user_text()
        assert "folded" in user_bubbles(main)[-1]
        assert card_state(main) is None

        Path("folded.txt").unlink()
        await chat._on_paste(events.Paste(f"/zzinject {pasted}"))
        await wait_for(lambda: chat.text.startswith("[Pasted text #"), pilot=pilot, description="folded call pasted")
        before = len(shortcut_messages(session))
        await pilot.press("enter")

        sent = await await_shortcut_sent(session, before=before)
        await turn_finished(session, opener=sent)
        await wait_for(lambda: chat.text == "", pilot=pilot, description="composer cleared after folded call")
        assert Path("folded.txt").exists()
        assert "folded" in session.model.last_user_text()
        assert "!`" not in session.model.last_user_text()
        assert card_state(main) is None


@pytest.mark.parametrize("fixed", [False, True])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_a_ready_shortcut_switches_the_session_directly_on_enter(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fixed: bool
) -> None:
    write_shortcut("zzfast", f"---\nagent: {BETA}\nmodel: {FAST_MODEL}\n---\nReview this")
    agents = [make_agent(ALPHA), make_agent(BETA, model=MAIN_MODEL if fixed else "")]
    async with running_session(agent_engine, tmp_path, monkeypatch, agents=agents) as session:
        enable_direct_send(session)
        main, pilot, chat, seen = session.main, session.pilot, session.chat, session.seen
        loads_before = len(seen.of(ev.AgentLoadStarted))
        await open_shortcut(session, "zzfast")

        await pilot.press("enter")

        sent = await await_shortcut_sent(session)
        await turn_finished(session, opener=sent)
        switch = seen.of(ev.SessionOnlySwitch)[-1]
        assert (switch.agent, switch.model_profile, switch.applied) == (BETA, FAST_MODEL, True)
        assert switch.model_left_out is fixed
        assert sent.text == "Review this"
        assert seen.position(switch) < seen.position(sent)
        assert len(seen.of(ev.AgentLoadStarted)[loads_before:]) == 1
        assert profile_tag(main) == BETA
        assert model_tag(main) == MODEL_NAMES[MAIN_MODEL if fixed else FAST_MODEL]
        assert card_state(main) is None
        assert not session.bar.draft_owner
        assert user_bubbles(main) == ["Review this"]
        assert "Review this" in session.model.last_user_text()
        assert chat.text == ""
        loaded = await JsonFileStateStore(tmp_path / "sessions").load_session(session.session_id())
        assert loaded is not None
        saved_users = [message for message in loaded["messages"] if message.role == "user"]
        assert saved_users[-1].text == "Review this"


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_a_direct_shortcut_for_the_current_target_does_not_switch(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_shortcut("zzsame", f"---\nagent: {ALPHA}\nmodel: {MAIN_MODEL}\n---\nReview this")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        main, pilot, seen = session.main, session.pilot, session.seen
        await open_shortcut(session, "zzsame")

        await pilot.press("enter")

        sent = await await_shortcut_sent(session)
        await turn_finished(session, opener=sent)
        assert seen.of(ev.SessionOnlySwitch) == []
        assert sent.text == "Review this"
        assert profile_tag(main) == ALPHA
        assert model_tag(main) == MODEL_NAMES[MAIN_MODEL]
        assert card_state(main) is None
        assert user_bubbles(main) == ["Review this"]


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_a_direct_switch_failure_returns_the_original_draft(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_shortcut("zzbroken", f"---\nmodel: {BROKEN_MODEL}\n---\nReview this")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        main, pilot, app = session.main, session.pilot, session.app
        expected = ChatDraft("/zzbroken ")
        session.builds.failing.add(BROKEN_MODEL)
        await open_shortcut(session, "zzbroken")

        await pilot.press("enter")

        await wait_for(
            lambda: (
                isinstance(app.screen, AgentLoadDialog) and app.screen.is_mounted and app.screen.has_class("-error")
            ),
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="the load failure shown",
        )
        await click_when_settled(pilot, "#agent-load-ok")
        await wait_for(lambda: app.screen is main, pilot=pilot, description="failure acknowledged")
        await assert_returned_expansion(session, expected, "Review this")
        assert session.seen.of(ev.UserMessage) == []
        assert session.seen.of(ev.SessionOnlySwitch)[-1].applied is False
        assert no_turn(session)
        assert profile_tag(main) == ALPHA
        assert model_tag(main) == MODEL_NAMES[MAIN_MODEL]


@pytest.mark.parametrize("drift", ["session", "agent"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_change_after_direct_switch_prevents_sending_to_another_target(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, drift: str
) -> None:
    write_shortcut("zzbeta", f"---\nagent: {BETA}\n---\nReview this")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        main, pilot, chat = session.main, session.pilot, session.chat
        first_session = session.session_id()
        between = session.hold()
        await hold_next(session.bus, ev.SessionOnlySwitch, between)
        await open_shortcut(session, "zzbeta")

        await pilot.press("enter")
        await wait_for(between.entered.is_set, pilot=pilot, timeout=ENGINE_TURN_TIMEOUT, description="switch applied")
        assert session.seen.of(ev.SessionOnlySwitch)[-1].applied is True

        if drift == "session":
            await session.bus.publish(ev.SessionNew())
            assert session.session_id() != first_session
        else:
            switch = ev.SessionOnlySwitch(agent=ALPHA)
            await session.bus.publish(switch)
            assert switch.applied and session.session_id() == first_session
        expected = "" if drift == "session" else "Review this"
        between.release()

        await wait_ready(session)
        await wait_for(
            lambda: not main._state.submit.active and chat.text == expected,
            pilot=pilot,
            description="draft belongs to original session only",
        )
        if drift == "session":
            assert session.bar.draft_owner is None
        else:
            assert session.bar.draft_owner.agent == BETA
            await assert_returned_expansion(session, ChatDraft("/zzbeta "), "Review this")
        assert not session.seen.of(ev.UserMessage) and not session.main._state.submit.active
        assert no_turn(session)
        assert profile_tag(main) == ALPHA


@POSIX_ONLY
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_a_direct_switch_and_command_applies_the_switch_and_runs(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_shortcut("zzmix", f"---\nagent: {BETA}\n---\nStatus: !`echo clean`")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        main, pilot, seen = session.main, session.pilot, session.seen
        await open_shortcut(session, "zzmix")

        await pilot.press("enter")

        sent = await await_shortcut_sent(session)
        await turn_finished(session, opener=sent)
        switch = seen.of(ev.SessionOnlySwitch)[-1]
        assert (switch.agent, switch.applied) == (BETA, True)
        assert seen.position(switch) < seen.position(sent)
        assert profile_tag(main) == BETA
        assert "Status: clean" in session.model.last_user_text()
        assert user_bubbles(main) == ["Status: clean"]
        assert card_state(main) is None


@POSIX_ONLY
@pytest.mark.parametrize("refusal", ["withdrawn", "failed"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_a_withdrawn_or_failed_direct_switch_and_command_keeps_the_switch(
    agent_engine: AgentEngineFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    refusal: str,
) -> None:
    if refusal == "withdrawn":
        write_shortcut("zzmixwait", f"---\nagent: {BETA}\n---\nWait {held_command('go', 'ok')}")
    else:
        write_shortcut("zzmixfail", f"---\nagent: {BETA}\n---\nWait !`echo ok`")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        main, pilot = session.main, session.pilot
        name = "zzmixwait" if refusal == "withdrawn" else "zzmixfail"
        if refusal == "failed":
            break_the_shell(monkeypatch, tmp_path)
        await type_text(pilot, f"/{name} ")
        await wait_for(lambda: not suggestions_open(main), pilot=pilot, description="the / list closed")

        before = len(shortcut_messages(session))
        await pilot.press("enter")
        await wait_for(
            lambda: len(shortcut_messages(session)) > before,
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="the shortcut message published",
        )
        sent = shortcut_messages(session)[-1]
        if refusal == "withdrawn":
            _sent, _running = await await_commands_running(session)
            await pilot.press("escape")
        else:
            await await_error(session, "prompt_shortcut_command_failed")
        await assert_returned_expansion(session, ChatDraft(f"/{name} "), sent.text)
        assert (await await_commands_ended(session, sent)).outcome == (
            "cancelled" if refusal == "withdrawn" else "command_failed"
        )
        assert not sent.started_turn
        assert no_turn(session)
        assert profile_tag(main) == BETA
        assert model_tag(main) == MODEL_NAMES[MAIN_MODEL]


@pytest.mark.parametrize(
    ("kind", "arguments"),
    [
        pytest.param("command", "", marks=POSIX_ONLY, id="command"),
        pytest.param("command", "one\ntwo\nthree\nfour\nfive\nsix", marks=POSIX_ONLY, id="folded"),
        ("managed", ""),
        ("switch", ""),
    ],
)
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_shortcut_requiring_a_new_turn_stays_in_the_composer_while_busy(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str, arguments: str
) -> None:
    body = {
        "command": "Status: !`echo clean > ran.txt`",
        "switch": f"---\nagent: {BETA}\n---\nReview",
        "managed": "Review",
    }
    write_shortcut("zzbusy", body[kind])
    if kind == "managed":
        install_managed_shortcut(monkeypatch, "zzbusy")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        answer = await hold_turn(session)
        if arguments:
            await session.chat._on_paste(events.Paste(f"/zzbusy {arguments}"))
            await wait_for(lambda: session.chat.text.startswith("[Pasted text #"), pilot=session.pilot)
        else:
            await open_shortcut(session, "zzbusy")
        original = session.bar.draft()
        before = len(notices(session.app))
        await session.pilot.press("enter")
        assert any("starts a new turn" in message for _, message in notices(session.app)[before:])
        assert session.bar.draft().same_identity(original)
        assert original.sent_text() == f"/zzbusy {arguments}".rstrip()
        assert [event.text for event in session.seen.of(ev.UserMessage)] == ["hello"]
        assert not session.seen.of(ev.SessionOnlySwitch) and not session.seen.of(ev.PromptCommandsRunning)
        assert not Path("ran.txt").exists() and profile_tag(session.main) == ALPHA
        if kind == "switch":
            await session.pilot.press("tab")
            assert card_state(session.main).agent.value == BETA
            draft = session.bar.draft()
            await session.pilot.press("enter")
            assert session.bar.draft().same_identity(draft) and not session.bar.locked
            assert not session.seen.of(ev.SessionOnlySwitch)
        answer.release()
        await turn_finished(session)
        if kind == "command":
            write_shortcut("zzbusy", "Updated review")
            await session.pilot.press("enter")
            sent = await await_shortcut_sent(session)
            await turn_finished(session, opener=sent)
            assert not Path("ran.txt").exists()
            assert sent.text == f"Updated review\n\n{arguments}".rstrip()


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_unavailable_plugin_route_text_in_a_shortcut_still_sends_directly(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    text = "/acme/review-kit:skill/code.review explain"
    write_shortcut("zzexample", text)
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        main, pilot, chat = session.main, session.pilot, session.chat
        await open_shortcut(session, "zzexample")

        await pilot.press("enter")

        sent = await await_shortcut_sent(session)
        assert sent.text == text
        await turn_finished(session, opener=sent)
        assert not session.seen.of(ev.Error)
        assert text in session.model.last_user_text()
        assert user_bubbles(main) == [text]
        assert chat.text == ""


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_a_reference_argument_is_carried_through_a_direct_send(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_shortcut("zzquote", "Quote: $1")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        main, pilot = session.main, session.pilot
        await type_text(pilot, "/zzquote ")
        assert session.chat.insert_reference("quote", "said")

        await pilot.press("enter")

        sent = await await_shortcut_sent(session)
        assert sent.prompt_shortcut == ev.PromptShortcutRef(name="zzquote", path=loaded_shortcut_path("zzquote"))
        assert "Quote:" in sent.text and "said" in sent.text and "[Quote" not in sent.text
        await turn_finished(session, opener=sent)
        assert "said" in session.model.last_user_text()
        assert user_bubbles(main) and "said" in user_bubbles(main)[-1]


@pytest.mark.parametrize(("target", "entry"), [("agent", "typed"), ("model", "candidate")])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_missing_target_previews_then_sends_with_current_config(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, target: str, entry: str
) -> None:
    write_shortcut("zzmiss", f"---\n{target}: Missing\n---\nReview this")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        await open_shortcut(session, "zzmiss", entry)
        await session.pilot.press("enter")
        await wait_for(
            lambda: card_state(session.main) is not None, pilot=session.pilot, description="missing target card"
        )
        card = card_state(session.main)
        missing = card.agent if target == "agent" else card.model
        assert missing is not None and missing.value is None
        assert session.chat.text == "Review this" and session.bar.draft_owner.name == "zzmiss"
        assert not session.seen.of(ev.UserMessage) and not session.seen.of(ev.SessionOnlySwitch)
        await session.pilot.press("enter")
        sent = await await_shortcut_sent(session)
        await turn_finished(session, opener=sent)
        assert not session.seen.of(ev.SessionOnlySwitch)
        assert profile_tag(session.main) == ALPHA and model_tag(session.main) == MODEL_NAMES[MAIN_MODEL]
        assert user_bubbles(session.main) == ["Review this"] and card_state(session.main) is None


@POSIX_ONLY
@pytest.mark.parametrize("direct_send", [False, True], ids=["direct-off", "direct-on"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_second_enter_on_a_nested_shortcut_expands_the_inner_shortcut(
    agent_engine: AgentEngineFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    direct_send: bool,
) -> None:
    write_shortcut("zzcmd", "Status: !`echo clean > ran.txt; echo clean`")
    write_shortcut("zzouter", "/zzcmd go")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        if direct_send:
            enable_direct_send(session)
        _main, pilot, seen = session.main, session.pilot, session.seen
        if direct_send:
            await open_shortcut(session, "zzouter")
            await pilot.press("enter")
        else:
            await expand_shortcut(session, "zzouter")
        await wait_for(
            lambda: (
                (draft := session.bar.draft()) is not None
                and draft.owner is not None
                and draft.owner.name == "zzouter"
                and draft.text == "/zzcmd go"
            ),
            pilot=pilot,
            description="outer shortcut expanded for preview",
        )
        assert seen.of(ev.UserMessage) == []

        await pilot.press("enter")

        await wait_for(
            lambda: (
                (draft := session.bar.draft()) is not None
                and draft.owner is not None
                and draft.owner.name == "zzcmd"
                and "echo clean" in draft.text
            ),
            pilot=pilot,
            description="inner shortcut expanded on the second Enter",
        )
        assert seen.of(ev.UserMessage) == []
        assert not Path("ran.txt").exists()

        await pilot.press("enter")
        sent = await await_shortcut_sent(session)
        await turn_finished(session, opener=sent)
        await wait_for(lambda: Path("ran.txt").exists(), pilot=pilot, description="inner command ran")
        assert "Status: clean" in session.model.last_user_text()
        assert "!`" not in session.model.last_user_text()


@pytest.mark.parametrize(("direct_send", "retry"), [(False, False), (True, False), (True, True)])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_second_enter_on_an_expanded_slash_command_draft_routes_the_command(
    agent_engine: AgentEngineFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    direct_send: bool,
    retry: bool,
) -> None:
    write_shortcut("zzhelp", "/help please")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        if direct_send:
            enable_direct_send(session)
        main, pilot, app, seen = session.main, session.pilot, session.app, session.seen
        if retry:
            await _failed_turn(session)
        before = seen.of(ev.UserMessage)
        if direct_send:
            await open_shortcut(session, "zzhelp")
            await pilot.press("enter")
        else:
            await expand_shortcut(session, "zzhelp")
        await wait_for(
            lambda: (draft := session.bar.draft()) is not None and draft.text == "/help please",
            pilot=pilot,
            description="help slash draft expanded",
        )
        assert seen.of(ev.UserMessage) == before

        await pilot.press("enter")

        await wait_for(
            lambda: isinstance(app.screen, GuideDialog) and app.screen.is_mounted,
            pilot=pilot,
            description="the help guide opened on the second Enter",
        )
        assert seen.of(ev.UserMessage) == before
        assert seen.of(ev.UserRetry) == []
        assert main.query_one(InputBar).draft_owner is None


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_second_enter_on_an_expanded_btw_draft_asks_a_side_question(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_shortcut("zzbtw", "/btw hello")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        main, pilot, seen = session.main, session.pilot, session.seen
        await expand_shortcut(session, "zzbtw")
        asked: list[str] = []
        monkeypatch.setattr(main._btw, "ask", lambda _session_id, question: asked.append(question))

        await pilot.press("enter")

        await wait_for(lambda: asked == ["hello"], pilot=pilot, description="the /btw side question asked")
        assert seen.of(ev.UserMessage) == []


@pytest.mark.parametrize(
    "body",
    [
        "Hello there.",
        pytest.param("Status: !`echo clean > ran.txt`", marks=POSIX_ONLY),
    ],
    ids=["plain-highlighted", "command-highlighted"],
)
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_running_send_with_an_open_candidate_list_previews_instead_of_queueing(
    agent_engine: AgentEngineFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    body: str,
) -> None:
    write_shortcut("zzgreet", body)
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        main, pilot, seen = session.main, session.pilot, session.seen
        answer = await hold_turn(session)
        await highlight_shortcut(session, "zzgreet")
        assert suggestions_open(main)
        await wait_for(
            lambda: session.bar.query_one("#running-send-btn", Button).display,
            pilot=pilot,
            description="running Send available",
        )
        messages_before = len(seen.of(ev.UserMessage))
        injects_before = len(seen.of(ev.UserInject))

        await click_when_settled(pilot, "#running-send-btn")

        await wait_for(
            lambda: session.bar.draft_owner is not None and session.chat.text == body and not suggestions_open(main),
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="running Send previewed the shortcut draft",
        )
        assert not main._state.pending_injection.active
        assert len(seen.of(ev.UserMessage)) == messages_before
        assert len(seen.of(ev.UserInject)) == injects_before
        assert not Path("ran.txt").exists()
        answer.release()
        await turn_finished(session)


@pytest.mark.parametrize("availability", ["locked", "retry_pending", "hidden"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_a_candidate_direct_send_does_not_overwrite_an_unavailable_composer(
    agent_engine: AgentEngineFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    availability: str,
) -> None:
    write_shortcut("zzgreet", "Hello there.")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        main, pilot, seen = session.main, session.pilot, session.seen
        await highlight_shortcut(session, "zzgreet")
        typed = session.chat.text
        set_input_unavailable(session.bar, availability)
        await pilot.pause()

        session.chat.post_message(events.Key("enter", "\r"))
        await pilot.pause()

        assert session.chat.text == typed
        assert session.bar.draft_owner is None
        assert seen.of(ev.UserMessage) == []
        assert seen.of(ev.UserInject) == []

        # Once the composer is usable again, the same real key path sends the candidate once.
        session.bar.locked = False
        session.bar.retry_pending = False
        session.bar.display = True
        session.bar.focus_input()
        await wait_for(lambda: session.chat.has_focus, pilot=pilot, description="composer focused again")
        session.chat.post_message(events.Key("enter", "\r"))
        sent = await await_shortcut_sent(session)
        assert sent.text == "Hello there."
        await turn_finished(session, opener=sent)
        assert user_bubbles(main) == ["Hello there."]


@pytest.mark.parametrize("query", ["/zz", "/"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_busy_candidate_keeps_selected_shortcut_for_second_enter(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, query: str
) -> None:
    write_shortcut("zz", "Wrong: !`echo wrong > wrong.txt`")
    body = "Check: !`echo check > check.txt`"
    write_shortcut("zzcheck", body)
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        pilot, app, chat = session.pilot, session.app, session.chat
        answer = await hold_turn(session)
        before, notices_before = len(shortcut_messages(session)), len(notices(app))
        await highlight_shortcut(session, "zzcheck", query=query)
        await pilot.press("enter")
        assert len(notices(app)) == notices_before
        assert len(shortcut_messages(session)) == before
        assert chat.text == body
        assert session.bar.draft_owner is not None and session.bar.draft_owner.name == "zzcheck"
        assert not Path("wrong.txt").exists() and not Path("check.txt").exists()
        answer.release()
        await turn_finished(session)
        await pilot.press("enter")
        sent = await await_shortcut_sent(session, before=before)
        await turn_finished(session, opener=sent)
        assert sent.prompt_shortcut is not None and sent.prompt_shortcut.name == "zzcheck"
        assert Path("check.txt").read_text(encoding="utf-8").strip() == "check"
        assert not Path("wrong.txt").exists()


@pytest.mark.parametrize("outcome", ["abandoned", "cancelled"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_candidate_plain_text_queued_from_fuzzy_query_keeps_selected_shortcut(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, outcome: str
) -> None:
    write_shortcut("zz", "Wrong query body")
    write_shortcut("zzcheck", "Check body")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        main, pilot, chat = session.main, session.pilot, session.chat
        answer = await hold_turn(session)
        before = len(shortcut_messages(session))
        await highlight_shortcut(session, "zzcheck", query="/zz")
        await pilot.press("enter")
        assert not session.bar.locked and chat.text == "Check body"
        await pilot.press("enter")
        await wait_for(
            lambda: (
                len(shortcut_messages(session)) > before and main._state.pending_injection.active and session.bar.locked
            ),
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="candidate shortcut queued",
        )
        queued = shortcut_messages(session)[-1]
        assert queued.text == "Check body"
        assert queued.prompt_shortcut is not None and queued.prompt_shortcut.name == "zzcheck"
        assert chat.text == "Check body"
        assert session.bar.draft_owner is not None and session.bar.draft_owner.name == "zzcheck"
        if outcome == "cancelled":
            await pilot.press("escape")
        answer.release()
        await wait_for(
            lambda: not main._state.pending_injection.active and not session.bar.locked,
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="queued shortcut released",
        )
        await turn_finished(session)
        assert chat.text == "Check body"
        assert session.bar.draft_owner is not None and session.bar.draft_owner.name == "zzcheck"
        assert len(shortcut_messages(session)) == before + 1


@POSIX_ONLY
@pytest.mark.parametrize("kind", ["command", "skill"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_same_named_candidate_keeps_shortcut_route_after_recovery(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    name = "help" if kind == "command" else "zzsame"
    body = f"Owner: !`echo {kind} > chosen.txt; echo clean`"
    write_shortcut(name, body)
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        main, pilot, app, chat = session.main, session.pilot, session.app, session.chat
        answer = await hold_turn(session)
        if kind == "skill":
            main._state.runtime.details = ev.AgentRuntimeDetails(
                skill_details=[ev.RuntimeSkillDetails(name=name, description="same")]
            )
        before, notices_before = len(shortcut_messages(session)), len(notices(app))
        await highlight_shortcut(session, name, query="/he" if kind == "command" else f"/{name}")
        await pilot.press("enter")
        assert len(notices(app)) == notices_before
        assert len(shortcut_messages(session)) == before
        assert chat.text == body
        assert session.bar.draft_owner is not None and session.bar.draft_owner.name == name
        assert not Path("chosen.txt").exists()
        answer.release()
        await turn_finished(session)
        await pilot.press("enter")
        sent = await await_shortcut_sent(session, before=before)
        await turn_finished(session, opener=sent)
        assert sent.prompt_shortcut is not None and sent.prompt_shortcut.name == name
        assert Path("chosen.txt").read_text(encoding="utf-8").strip() == kind


@pytest.mark.parametrize("mode", ["normal", "retry"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_candidate_selected_shortcut_returns_before_admission(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mode: str
) -> None:
    write_shortcut("zz", "Wrong query body")
    write_shortcut("zzcheck", "Check body")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        main, pilot, chat, seen = session.main, session.pilot, session.chat, session.seen
        if mode == "retry":
            await _failed_turn(session)
        messages_before, retries_before = len(seen.of(ev.UserMessage)), len(seen.of(ev.UserRetry))
        monkeypatch.setattr(main, "_model_unconfigured", lambda: True)
        previews = []
        monkeypatch.setattr(main, "_show_model_unconfigured_dialog", lambda: previews.append(session.bar.draft()))
        await highlight_shortcut(session, "zzcheck", query="/zz")
        await pilot.press("enter")
        await wait_for(
            lambda: (
                (draft := session.bar.draft()) is not None
                and draft.owner is not None
                and draft.owner.name == "zzcheck"
                and draft.text == "Check body"
            ),
            pilot=pilot,
            description="selected shortcut handed back",
        )
        assert previews == []
        assert chat.text == "Check body"
        assert len(seen.of(ev.UserMessage)) == messages_before
        assert len(seen.of(ev.UserRetry)) == retries_before


@pytest.mark.parametrize(
    ("template", "pasted", "expect_sent"),
    [
        ("/$ARGUMENTS", "new " + "x" * 900, False),
        ("$ARGUMENTS", "   /new " + "x" * 900, False),
        ("$ARGUMENTS", "   /btw " + "x" * 900, False),
        ("$ARGUMENTS", "plain " + "x" * 900, True),
        ("$ARGUMENTS", "/usr/local/bin/tool " + "x" * 900, True),
        ("/new managed body", "", True),
    ],
)
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_direct_send_checks_the_stripped_sent_text_for_commands(
    agent_engine: AgentEngineFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    template: str,
    pasted: str,
    expect_sent: bool,
) -> None:
    write_shortcut("zzpath", template)
    if not pasted:
        install_managed_shortcut(monkeypatch, "zzpath")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        main, pilot, chat, seen = session.main, session.pilot, session.chat, session.seen
        await type_text(pilot, "/zzpath ")
        if not pasted:
            await wait_for(
                lambda: not suggestions_open(main) and main._suggestions._prompt_shortcuts_loading is None,
                pilot=pilot,
            )

            async def verify_managed_pins(_refresher: RuntimeSkillRefresher, _pin: object = None) -> bool:
                return True

            monkeypatch.setattr(RuntimeSkillRefresher, "verify_managed_pins", verify_managed_pins)
        else:
            await chat._on_paste(events.Paste(pasted))
            await wait_for(lambda: chat.text.startswith("/zzpath [Pasted text #"), pilot=pilot, description="folded")
        before = len(shortcut_messages(session))
        await pilot.press("enter")
        if expect_sent:
            sent = await await_shortcut_sent(session, before=before)
            assert sent.text == (template if not pasted else template.replace("$ARGUMENTS", pasted).strip())
            await turn_finished(session, opener=sent)
            assert seen.of(ev.SessionNew) == []
            return
        await wait_for(
            lambda: (draft := session.bar.draft()).owner is not None and draft.owner.name == "zzpath",
            pilot=pilot,
            description="folded command previewed instead of sent",
        )
        assert pasted.strip() in session.bar.draft().sent_text()
        assert seen.of(ev.SessionNew) == []
        assert session.model.call_count == 0


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_removed_personal_shortcut_yields_to_project_after_refresh(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    personal = write_shortcut("zzlocal", "Personal")
    project = write_project_shortcut("zzlocal", "Project")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        handler = session.main._suggestions
        for index, (path, body) in enumerate(((personal, "Personal"), (project, "Project"))):
            if index:
                personal.unlink()
                handler.refresh_prompt_shortcuts()
            await wait_for(
                lambda: (
                    handler._prompt_shortcuts_loading is None
                    and handler.resolve_typed_name("/zzlocal ").kind == "shortcut"
                ),
                pilot=session.pilot,
                description="shortcut cache refreshed",
            )
            await type_text(session.pilot, "/zzlocal ")
            await session.pilot.press("enter")
            sent = await await_shortcut_sent(session, before=index)
            await turn_finished(session, opener=sent)
            assert sent.prompt_shortcut == ev.PromptShortcutRef(name="zzlocal", path=str(path))
            assert sent.text == body
            assert body in session.model.last_user_text()
        assert user_bubbles(session.main) == ["Personal", "Project"]


@pytest.mark.parametrize("retry", [False, True])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_missing_model_keeps_the_invocation(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, retry: bool
) -> None:
    write_shortcut("zzgreet", "Hello there.")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        if retry:
            await _failed_turn(session)
        await open_shortcut(session, "zzgreet")
        dialogs = []
        monkeypatch.setattr(session.main, "_model_unconfigured", lambda: True)
        monkeypatch.setattr(session.main, "_show_model_unconfigured_dialog", lambda: dialogs.append(True))
        before = session.seen.of(ev.UserMessage)
        await session.pilot.press("enter")
        assert dialogs == [True] and session.bar.draft() == ChatDraft("/zzgreet ")
        assert session.seen.of(ev.UserMessage) == before and not session.seen.of(ev.UserRetry)
