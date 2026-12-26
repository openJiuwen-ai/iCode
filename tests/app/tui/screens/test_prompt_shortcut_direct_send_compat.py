# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The setting in force when Enter is processed governs that key."""

from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal

import pytest
from textual import events

from chrys.foundation.events import types as ev
from tests.app.tui.screens.test_prompt_shortcut_direct_send import enable_direct_send
from tests.app.tui.screens.test_prompt_shortcut_send import (
    ALPHA,
    MAIN_MODEL,
    MODEL_NAMES,
    model_tag,
    profile_tag,
    running_session,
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

Entry = Literal["typed", "candidate"]


async def _prepare_shortcut(session: Any, entry: Entry) -> None:
    main = session.main
    pilot = session.pilot
    if entry == "typed":
        await type_text(pilot, "/zzgreet ")
        await wait_for(
            lambda: not suggestions_open(main) and main._suggestions._prompt_shortcuts_loading is None,
            pilot=pilot,
            description="typed shortcut list closed",
        )
    else:
        await type_text(pilot, "/zzgreet")
        await wait_for(
            lambda: suggestions_open(main) and main._suggestions._prompt_shortcuts_loading is None,
            pilot=pilot,
            description="candidate shortcut list ready",
        )


async def _preview_then_send_once(session: Any) -> None:
    main = session.main
    pilot = session.pilot
    chat = session.chat
    bar = session.bar
    await wait_for(
        lambda: chat.text == "Review this" and bar.draft_owner is not None,
        pilot=pilot,
        timeout=ENGINE_TURN_TIMEOUT,
        description="ready shortcut previewed",
    )
    assert session.seen.of(ev.UserMessage) == []
    assert profile_tag(main) == ALPHA
    assert model_tag(main) == MODEL_NAMES[MAIN_MODEL]

    await pilot.press("enter")
    await wait_for(
        lambda: len(session.seen.of(ev.UserMessage)) == 1,
        pilot=pilot,
        timeout=ENGINE_TURN_TIMEOUT,
        description="second Enter sent the expanded shortcut once",
    )
    sent = session.seen.of(ev.UserMessage)[0]
    assert sent.text == "Review this"
    assert sent.prompt_shortcut is not None and sent.prompt_shortcut.name == "zzgreet"
    await turn_finished(session, opener=sent)
    assert len(session.seen.of(ev.UserMessage)) == 1
    assert user_bubbles(main) == ["Review this"]
    assert profile_tag(main) == ALPHA
    assert model_tag(main) == MODEL_NAMES[MAIN_MODEL]


@pytest.mark.parametrize("entry", ["typed", "candidate"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_default_off_previews_a_ready_shortcut_before_a_second_enter_sends_it(
    agent_engine: AgentEngineFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    entry: Entry,
) -> None:
    write_shortcut("zzgreet", "Review this")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        main, pilot = session.main, session.pilot
        assert main._suggestions.prompt_shortcut_direct_send_enabled() is False
        await _prepare_shortcut(session, entry)
        await pilot.press("enter")
        await _preview_then_send_once(session)


@pytest.mark.parametrize("entry", ["typed", "candidate"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_enabling_the_setting_while_enter_waits_applies_to_that_gesture(
    agent_engine: AgentEngineFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    entry: Entry,
) -> None:
    write_shortcut("zzgreet", "Review this")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        main, chat = session.main, session.chat
        await _prepare_shortcut(session, entry)
        assert main._suggestions.prompt_shortcut_direct_send_enabled() is False

        chat.post_message(events.Key("enter", "\r"))
        enable_direct_send(session)
        assert main._suggestions.prompt_shortcut_direct_send_enabled() is True

        await wait_for(
            lambda: len(session.seen.of(ev.UserMessage)) == 1, pilot=session.pilot, description="sent directly"
        )
        sent = session.seen.of(ev.UserMessage)[0]
        assert sent.text == "Review this"
        await turn_finished(session, opener=sent)
        assert user_bubbles(main) == ["Review this"]
