# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Deterministic interleavings for the synchronous shortcut decision: refresh, stale rows and folded parsing."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from textual import events

import chrys.app.tui.screens.main.suggestions as suggestions_module
from chrys.service.state.store import JsonFileStateStore
from tests.app.tui.screens.test_prompt_shortcut_freshness import (
    _app_with_bus,
    _GatedLoader,
    _global_shortcut,
    _list,
    _list_open,
    _open_list,
    _reset,
    _sendable,
    _shortcut_rows,
)
from tests.support.waiting import ENGINE_TEST_WAIT_TIMEOUT, wait_for, with_wait_deadline


@pytest.fixture
def loader(monkeypatch: pytest.MonkeyPatch) -> Any:
    gated = _GatedLoader()
    monkeypatch.setattr(suggestions_module, "load_prompt_shortcuts", gated)
    yield gated
    gated.release.set()


async def test_down_enter_burst_previews_b_before_sending(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    loader: _GatedLoader,
) -> None:
    _global_shortcut("zza", "A body")
    _global_shortcut("zzb", "B body")
    app, published = await _app_with_bus(tmp_path, direct_send=True)
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat = await _sendable(pilot, monkeypatch)
        handler = main._suggestions
        await _open_list(pilot, main, chat, "/zz")
        await wait_for(
            lambda: set(_shortcut_rows(main)) == {"/zza", "/zzb"} and handler._prompt_shortcuts_loading is None,
            pilot=pilot,
            description="both shortcuts listed",
        )
        suggestions = _list(main)
        await wait_for(
            lambda: suggestions._values[suggestions._highlighted] == "/zza",
            pilot=pilot,
            description="A auto-highlighted",
        )
        assert chat.post_message(events.Key("down", None))
        assert chat.post_message(events.Key("enter", None))
        await wait_for(lambda: chat.text == "B body", pilot=pilot, description="chosen row previewed")
        assert published.events == []
        assert not _list_open(main)
        await pilot.press("enter")
        await wait_for(
            lambda: published.described() == [("UserMessage", "B body")], pilot=pilot, description="B sent once"
        )


async def test_folded_leading_whitespace_closed_list_tab_previews_like_enter(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _global_shortcut("zzfresh", "Fresh: $ARGUMENTS")
    app, published = await _app_with_bus(tmp_path, direct_send=True)
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat = await _sendable(pilot, monkeypatch)
        handler = main._suggestions
        await wait_for(
            lambda: handler.resolve_typed_name("/zzfresh").kind == "shortcut",
            pilot=pilot,
            description="initial shortcut read landed",
        )
        await _reset(pilot, main, chat)
        arguments = "x" * 900
        await chat._on_paste(events.Paste("   /zzfresh " + arguments))
        await wait_for(
            lambda: chat.text.startswith("[Pasted text #") and not _list_open(main),
            pilot=pilot,
            description="whole paste folded with the list closed",
        )

        await pilot.press("tab")
        await wait_for(
            lambda: chat.text == "Fresh: " + arguments,
            pilot=pilot,
            description="closed-list Tab previewed the folded shortcut",
        )
        assert published.events == []

        await pilot.press("enter")
        await wait_for(
            lambda: len(published.events) == 1,
            pilot=pilot,
            description="second Enter sent the previewed folded shortcut once",
        )
        assert published.described() == [("UserMessage", "Fresh: " + arguments)]


@pytest.mark.parametrize("direct", [False, True])
@pytest.mark.parametrize("split", [0, 1, 2, 3, 4])
async def test_ordered_field_edits_survive_keyboard_preview(
    agent_engine: Any, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, direct: bool, split: int
) -> None:
    from tests.app.tui.screens.test_prompt_shortcut_direct_send import await_shortcut_sent, enable_direct_send
    from tests.app.tui.screens.test_prompt_shortcut_send import (
        highlight_shortcut,
        running_session,
        turn_finished,
        user_bubbles,
        write_shortcut,
    )

    write_shortcut("zza", "Review $1 and $2")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        if direct:
            enable_direct_send(session)
        await highlight_shortcut(session, "zza")
        for index, key in enumerate(("tab", "x", "tab", "y", "enter")):
            if split and index == split:
                await session.pilot.pause()
                assert session.chat.selected_text == {1: "argument 1", 2: "", 3: "argument 2", 4: ""}[split]
            assert session.app.post_message(events.Key(key, key if len(key) == 1 else None))
        await session.pilot.pause()
        assert "argument" not in session.chat.text
        await turn_finished(session, opener=await await_shortcut_sent(session))
        assert user_bubbles(session.main) == ["Review x and y"]
        assert session.model.call_count == 1 and "Review x and y" in session.model.last_user_text()
        saved = await JsonFileStateStore(tmp_path / "sessions").load_session(session.session_id())
        assert saved is not None
        assert [m.text for m in saved["messages"] if m.role == "user"] == ["Review x and y"]
        await session.pilot.press("up")
        await wait_for(
            lambda: session.chat.text == "Review x and y", pilot=session.pilot, description="sent text recalled"
        )


@pytest.mark.parametrize("direct", [True, False])
@pytest.mark.parametrize("key", ["enter", "tab"])
async def test_removed_navigation_cannot_redirect_to_exact_name(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, direct: bool, key: str
) -> None:
    from chrys.foundation.platform import get_platform
    from tests.app.tui.screens.test_prompt_shortcut_freshness import _warnings

    _global_shortcut("zz", "Exact")
    _global_shortcut("zzother", "Other")
    app, published = await _app_with_bus(tmp_path, direct_send=direct)
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat = await _sendable(pilot, monkeypatch)
        await _open_list(pilot, main, chat)
        await wait_for(lambda: _shortcut_rows(main) == ["/zz", "/zzother"], pilot=pilot, description="choices")
        await pilot.press("down")
        assert _list(main).chosen_value == "/zzother"
        (get_platform().config_dir / "shortcuts" / "zzother.md").unlink()
        main._suggestions.refresh_prompt_shortcuts()
        await wait_for(lambda: _shortcut_rows(main) == ["/zz"], pilot=pilot, description="chosen row removed")
        before = len(_warnings(app))
        await pilot.press(key)
        if direct:
            assert chat.text == "/zz" and not published.events and _list(main).selection_lost
            warning = (
                "The selected suggestion is no longer available after refresh, so no action was taken. "
                "Choose again from the list."
            )
            assert _warnings(app)[before:] == [warning]
            await pilot.press(key)
            assert chat.text == "/zz" and not published.events and _list(main).selection_lost
            assert _warnings(app)[before:] == [warning, warning]
            await pilot.press("down", "up")
            assert _list(main).chosen_value == "/zz" and not _list(main).selection_lost
            await pilot.press("enter")
        else:
            assert len(_warnings(app)) == before
        assert chat.text == "Exact" and not published.events
        await pilot.press("enter")
        assert published.described() == [("UserMessage", "Exact")]


async def test_fuzzy_filter_burst_never_executes_a_replacement_row(
    agent_engine: Any,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from chrys.foundation.events import types as ev
    from tests.app.tui.screens.test_prompt_shortcut_direct_send import enable_direct_send
    from tests.app.tui.screens.test_prompt_shortcut_send import (
        BETA,
        highlight_shortcut,
        running_session,
        user_bubbles,
        write_shortcut,
    )

    write_shortcut("zza", "A body")
    write_shortcut("zzbackup", f"---\nagent: {BETA}\n---\nBackup !`echo unsafe`")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        await highlight_shortcut(session, "zza", query="/zz")
        assert session.chat.post_message(events.Key("b", "b"))
        assert session.chat.post_message(events.Key("enter", None))
        await wait_for(
            lambda: session.chat.text == "Backup !`echo unsafe`",
            pilot=session.pilot,
            description="new fuzzy row previewed",
        )
        assert session.bar.draft_owner.name == "zzbackup"
        assert not session.seen.of(ev.SessionOnlySwitch)
        assert not session.seen.of(ev.PromptCommandsRunning)
        assert not session.seen.of(ev.UserMessage)
        assert not session.model.call_count and not user_bubbles(session.main)
        saved = await JsonFileStateStore(tmp_path / "sessions").load_session(session.session_id())
        assert saved is None or not saved["messages"]


@pytest.mark.parametrize("change", ["add", "delete", "same"])
async def test_refresh_cannot_redirect_pending_fuzzy_enter(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, loader: _GatedLoader, change: str
) -> None:
    from chrys.foundation.platform import get_platform
    from tests.app.tui.screens.test_prompt_shortcut_freshness import _STILL_READING, _warnings

    _global_shortcut("zztest", "A body")
    _global_shortcut("zztestb", "B body")
    app, published = await _app_with_bus(tmp_path, direct_send=True)
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat = await _sendable(pilot, monkeypatch)
        handler = main._suggestions
        await wait_for(lambda: handler._shortcuts() is not None, pilot=pilot, description="startup cache")
        if change == "add":
            _global_shortcut("zzt", "Exact body")
        elif change == "delete":
            (get_platform().config_dir / "shortcuts" / "zztest.md").unlink()
        loader.held = True
        try:
            await _open_list(pilot, main, chat, "/zzt")
            popup = _list(main)
            assert popup.highlighted_prompt == "/zztest"
            assert handler._prompt_shortcuts_loading is not None
            await pilot.press("enter")
            assert _STILL_READING in _warnings(app)
            assert chat.text == "/zzt" and not published.events
        finally:
            loader.release.set()
        expected = {"add": "/zzt", "delete": "/zztestb", "same": "/zztest"}[change]
        await wait_for(lambda: handler._prompt_shortcuts_loading is None, pilot=pilot, description="refresh landed")
        await wait_for(lambda: popup.highlighted_prompt == expected, pilot=pilot, description="replacement highlighted")
        await pilot.pause()
        assert chat.text == "/zzt" and not published.events
        await pilot.press("enter")
        body = {"add": "Exact body", "delete": "B body", "same": "A body"}[change]
        if change != "add":
            assert chat.text == body and not published.events
            await pilot.press("enter")
        assert published.described() == [("UserMessage", body)]


@pytest.mark.parametrize("prefix", ["   ", ""])
async def test_folded_uncached_name_waits_for_refresh(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, loader: _GatedLoader, prefix: str
) -> None:
    from tests.app.tui.screens.test_prompt_shortcut_freshness import _STILL_READING, _warnings

    app, published = await _app_with_bus(tmp_path, direct_send=True)
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat = await _sendable(pilot, monkeypatch)
        handler = main._suggestions
        await wait_for(lambda: handler._shortcuts() is not None, pilot=pilot, description="startup cache")
        _global_shortcut("zzfresh", "Fresh: $ARGUMENTS")
        loader.held = True
        try:
            handler.refresh_prompt_shortcuts()
            args = "x" * 900
            assert app.post_message(events.Paste(prefix + "/zzfresh " + args))
            await wait_for(lambda: chat.text.startswith("[Pasted text #"), pilot=pilot, description="folded invocation")
            folded = chat.text
            assert handler._prompt_shortcuts_loading is not None
            await pilot.press("enter")
            assert published.events == [] and chat.text == folded
            assert _STILL_READING in _warnings(app)
        finally:
            loader.release.set()
        await wait_for(lambda: handler._prompt_shortcuts_loading is None, pilot=pilot, description="new name available")
        await pilot.pause()
        assert published.events == [] and chat.text == folded
        await pilot.press("enter")
        assert published.described() == [("UserMessage", "Fresh: " + args)]
        assert published.events[0].prompt_shortcut.name == "zzfresh"


@pytest.mark.parametrize("deliver_old", [True, False])
async def test_delayed_choice_does_not_close_the_new_selection(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, deliver_old: bool
) -> None:
    _global_shortcut("zzone", "A body")
    _global_shortcut("zztwo", "B body")
    app, published = await _app_with_bus(tmp_path, direct_send=True)
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat = await _sendable(pilot, monkeypatch)
        handler = main._suggestions
        await _open_list(pilot, main, chat, "/zz")
        await wait_for(
            lambda: _shortcut_rows(main) == ["/zzone", "/zztwo"] and handler._prompt_shortcuts_loading is None,
            pilot=pilot,
            description="A and B ready",
        )
        choices = []
        previews = []
        expand = handler._view.expand_prompt_in_input

        def preview(draft: Any) -> None:
            previews.append(draft.text)
            expand(draft)

        monkeypatch.setattr(handler._view, "expand_prompt_in_input", preview)
        deliver = handler.on_suggestion_selected

        def hold(mode: str, text: str, execute: bool, kind: str = "") -> None:
            choices.append((mode, text, execute, kind))

        with monkeypatch.context() as patch:
            patch.setattr(handler, "on_suggestion_selected", hold)
            await pilot.press("enter", "down", "enter")
        assert choices == [("commands", "/zzone", True, "prompt"), ("commands", "/zztwo", True, "prompt")]
        if deliver_old:
            deliver(*choices[0])
        assert _list_open(main) and _list(main).chosen_value == "/zztwo" and chat.text == "/zz"
        deliver(*choices[1])
        await pilot.pause()
        assert chat.text == "B body" and not _list_open(main) and not published.events
        assert previews == ["B body"]
        await pilot.press("enter")
        assert published.described() == [("UserMessage", "B body")]


@pytest.mark.parametrize("timing", ["burst", "after_down", "settled"])
async def test_fast_prefix_navigation_keeps_the_explicit_shortcut(
    agent_engine: Any, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, timing: str
) -> None:
    from chrys.foundation.events import types as ev
    from tests.app.tui.screens.test_prompt_shortcut_direct_send import await_shortcut_sent, enable_direct_send
    from tests.app.tui.screens.test_prompt_shortcut_send import (
        running_session,
        turn_finished,
        type_text,
        user_bubbles,
        write_shortcut,
    )

    for suffix in ("aa", "bb", "cc", "dd"):
        write_shortcut("zzt" + suffix, "SAFE_" + suffix)
    async with running_session(agent_engine, tmp_path, monkeypatch, size=(80, 24)) as session:
        enable_direct_send(session)
        main, pilot, app = session.main, session.pilot, session.app
        popup = _list(main)
        await type_text(pilot, "/zz")
        await wait_for(
            lambda: (
                _list_open(main)
                and popup.highlighted_prompt == "/zztaa"
                and main._suggestions._prompt_shortcuts_loading is None
            ),
            pilot=pilot,
            description="automatic A in the settled /zz list",
        )
        await pilot.pause()
        assert popup.chosen_value is None
        assert app.post_message(events.Key("t", "t"))
        if timing == "settled":
            await pilot.pause()
            assert session.chat.text == "/zzt"
        assert app.post_message(events.Key("down", None))
        if timing != "burst":
            await pilot.pause()
            assert popup.chosen_value == "/zztbb"
        assert app.post_message(events.Key("enter", None))
        await pilot.pause()
        assert session.chat.text == "SAFE_bb" and session.bar.draft_owner.name == "zztbb"
        assert not session.seen.of(ev.UserMessage) and not session.model.call_count and not user_bubbles(main)
        await pilot.press("enter")
        sent = await await_shortcut_sent(session)
        await turn_finished(session, opener=sent)
        assert session.seen.of(ev.UserMessage) == [sent] and sent.prompt_shortcut.name == "zztbb"
        assert sent.text == "SAFE_bb" and user_bubbles(main) == ["SAFE_bb"]
        assert session.model.call_count == 1 and "SAFE_bb" in session.model.last_user_text()


@pytest.mark.parametrize("row", ["skill", "builtin"])
@pytest.mark.parametrize("timing", ["split", "steady", "burst", "exact", "edit", "lost", "send"])
async def test_mixed_command_navigation_preserves_the_selected_route(
    agent_engine: Any, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, row: str, timing: str
) -> None:
    from chrys.app.tui.screens.guides.screen import GuideDialog
    from chrys.foundation.events import types as ev
    from tests.app.tui.screens.test_prompt_shortcut_direct_send import enable_direct_send
    from tests.app.tui.screens.test_prompt_shortcut_send import (
        running_session,
        turn_finished,
        type_text,
        user_bubbles,
        write_shortcut,
    )

    exact, choice = ("zzt", "zztbb") if row == "skill" else ("hel", "help")
    write_shortcut(exact, "SAFE_EXACT")
    async with running_session(agent_engine, tmp_path, monkeypatch, size=(80, 24)) as session:
        enable_direct_send(session)
        main, pilot, app = session.main, session.pilot, session.app
        main._state.runtime.details = ev.AgentRuntimeDetails(
            skill_details=[ev.RuntimeSkillDetails(name=choice, description="Test skill")] if row == "skill" else []
        )
        popup = _list(main)
        await type_text(pilot, "/" + exact[:-1])
        await wait_for(
            lambda: (
                _list_open(main) and choice in popup._values and main._suggestions._prompt_shortcuts_loading is None
            ),
            pilot=pilot,
            description="mixed list ready",
        )
        await pilot.pause()
        assert popup.chosen_value is None
        assert app.post_message(events.Key(exact[-1], exact[-1]))
        if timing == "steady":
            await pilot.pause()
            assert popup.highlighted_prompt == "/" + exact
        if timing != "exact":
            assert app.post_message(events.Key("down", None))
        if timing != "burst":
            await pilot.pause()
        if timing == "steady":
            assert popup.chosen_value == choice, (popup._values, popup.chosen_value)
        if timing == "send":
            from tests.support.tui_helpers import click_when_settled

            assert popup.chosen_value == choice
            await click_when_settled(pilot, "#send-btn")
            await pilot.pause()
            assert session.chat.text == f"/{choice} "
            assert not session.seen.of(ev.UserMessage) and not session.model.call_count
            return
        if timing == "lost":
            if row == "skill":
                main._state.runtime.details = ev.AgentRuntimeDetails()
            else:
                monkeypatch.setattr(main._suggestions, "_disabled_commands", lambda: {choice})
            main._suggestions.refresh_command_availability()
        elif timing == "edit":
            assert app.post_message(events.Key(choice[-1], choice[-1]))
            await pilot.pause()
            assert popup.chosen_value is None
            assert main._suggestions.command_query == "/" + exact + choice[-1]
            assert popup.highlighted_prompt is None
        assert app.post_message(events.Key("enter", None))
        await pilot.pause()
        assert not session.seen.of(ev.PromptCommandsRunning) and not session.seen.of(ev.SessionOnlySwitch)
        if timing == "lost":
            assert session.chat.text == "/" + exact and popup.selection_lost
            assert not session.seen.of(ev.UserMessage) and not session.model.call_count
            return
        if row == "builtin" and timing != "exact":
            assert isinstance(app.screen, GuideDialog) and app.screen.is_mounted
            assert not session.seen.of(ev.UserMessage) and not session.model.call_count
            return
        (sent,) = session.seen.of(ev.UserMessage)
        expected = "SAFE_EXACT" if timing == "exact" else "/" + choice
        assert sent.text == expected
        if timing == "exact":
            assert sent.prompt_shortcut.name == exact
        else:
            assert sent.prompt_shortcut is None
        await turn_finished(session, opener=sent)
        assert session.seen.of(ev.UserMessage) == [sent] and user_bubbles(main) == [expected]
        assert session.model.call_count == 1 and expected in session.model.last_user_text()
        saved = await JsonFileStateStore(tmp_path / "sessions").load_session(session.session_id())
        assert saved is not None and [m.text for m in saved["messages"] if m.role == "user"] == [expected]


@pytest.mark.parametrize("busy", [False, True], ids=["idle", "queue"])
@pytest.mark.parametrize("case", ["path", "share", "nested"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_cached_expansion_uses_routes_at_enter(
    agent_engine: Any, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, loader: _GatedLoader, busy: bool, case: str
) -> None:
    from chrys.foundation.events import types as ev
    from tests.app.tui.screens.test_prompt_shortcut_direct_send import await_shortcut_sent, enable_direct_send
    from tests.app.tui.screens.test_prompt_shortcut_direct_send_queue import (
        _assert_delivery,
        _hold_turn,
        _queue,
        _reader,
    )
    from tests.app.tui.screens.test_prompt_shortcut_send import (
        loaded_shortcut_path,
        running_session,
        turn_finished,
        write_shortcut,
    )

    name = "usr/local/bin/tool"
    body = "//server/share" if case == "share" else f"/{name} details"
    if case == "nested":
        write_shortcut(name, "INNER")
    write_shortcut("zzpath", body)
    async with running_session(agent_engine, tmp_path, monkeypatch, agents=[_reader()]) as session:
        enable_direct_send(session)
        pilot, chat, handler = session.pilot, session.chat, session.main._suggestions
        await wait_for(
            lambda: (
                handler.resolve_typed_name("/zzpath").kind == "shortcut" and handler._prompt_shortcuts_loading is None
            ),
            pilot=pilot,
            description="outer shortcut cached",
        )
        answer = await _hold_turn(session, tmp_path / "note") if busy else None
        before = len(loader.reads)
        loader.held = True
        try:
            chat.insert("/zzpath")
            await wait_for(
                lambda: handler._prompt_shortcuts_loading is not None and len(loader.reads) > before,
                pilot=pilot,
                description="same-folder refresh held",
            )
            if case == "path":
                write_shortcut(name, "INNER")
            assert handler.resolve_typed_name(body).kind == ("shortcut" if case == "nested" else "none")
            if busy and case != "nested":
                await _queue(session, "zzpath", body)
            else:
                await pilot.press("enter")
            assert handler._prompt_shortcuts_loading is not None
            if case == "nested":
                assert chat.text == body and not session.bar.locked
                assert session.bar.draft_owner is not None and session.bar.draft_owner.name == "zzpath"
            elif not busy:
                assert chat.text == ""
                sent = await await_shortcut_sent(session)
                assert sent.text == body
                assert sent.prompt_shortcut == ev.PromptShortcutRef(name="zzpath", path=loaded_shortcut_path("zzpath"))
        finally:
            loader.release.set()
        await wait_for(lambda: handler._prompt_shortcuts_loading is None, pilot=pilot, description="refresh landed")
        if answer is not None:
            answer.release()
        if case == "nested":
            if busy:
                await turn_finished(session)
            assert session.model.call_count == (2 if busy else 0)
        else:
            if busy:
                await _assert_delivery(session, tmp_path, body)
            else:
                await turn_finished(session, opener=sent)
                assert session.model.call_count == 1
                assert session.model.last_user_text().partition(" <system-reminder>")[0] == body
                saved = await JsonFileStateStore(tmp_path / "sessions").load_session(session.session_id())
                assert saved is not None and [m.text for m in saved["messages"] if m.role == "user"] == [body]
            if case == "path":
                assert handler.resolve_typed_name(body).kind == "shortcut"
                chat.insert("/zzpath")
                await pilot.press("enter")
        if case != "share":
            assert chat.text == body and not session.bar.locked
            assert session.bar.draft_owner is not None and session.bar.draft_owner.name == "zzpath"
        expected = ["hello"] if busy else []
        if case != "nested":
            expected.append(body)
        assert [event.text for event in session.seen.of(ev.UserMessage)] == expected
        assert not session.seen.of(ev.PromptCommandsRunning) and not session.seen.of(ev.SessionOnlySwitch)


async def test_new_nested_action_cannot_redirect_an_already_claimed_message(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, loader: _GatedLoader
) -> None:
    _global_shortcut("zzouter", "/zzinner")
    app, published = await _app_with_bus(tmp_path, direct_send=True)
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat = await _sendable(pilot, monkeypatch)
        handler = main._suggestions
        await wait_for(lambda: handler._shortcuts() is not None, pilot=pilot, description="outer cached")
        loader.held = True
        try:
            _global_shortcut("zzinner", "INNER")
            await _open_list(pilot, main, chat, "/zzouter")
            assert handler._prompt_shortcuts_loading is not None
            scheduled = []
            with monkeypatch.context() as patch:
                patch.setattr(main._input_flow, "_start_worker", scheduled.append)
                await pilot.press("enter")
            (publish,) = scheduled
            assert published.events == [] and not chat.text
        finally:
            loader.release.set()
        await wait_for(
            lambda: handler.resolve_typed_name("/zzinner").kind == "shortcut", pilot=pilot, description="inner loaded"
        )
        await publish()
        assert published.described() == [("UserMessage", "/zzinner")]
        assert published.events[0].prompt_shortcut.name == "zzouter"
        assert chat.text == "/zzinner"


@pytest.mark.parametrize(("body", "kind"), [("/help", "command"), ("/zzskill", "skill"), ("/zztool", "unavailable")])
async def test_cached_nested_actions_keep_preview_during_refresh(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, loader: _GatedLoader, body: str, kind: str
) -> None:
    from dataclasses import replace

    from chrys.app.tui.widgets.chrome.input_bar import InputBar

    _global_shortcut("zzouter", body)
    _global_shortcut("zztool", "INNER")
    app, published = await _app_with_bus(tmp_path, direct_send=True)
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat = await _sendable(pilot, monkeypatch)
        handler = main._suggestions
        await wait_for(lambda: handler._shortcuts() is not None, pilot=pilot, description="outer cached")
        loader.held = True
        try:
            await _open_list(pilot, main, chat, "/zzouter")
            assert handler._prompt_shortcuts_loading is not None
            if kind == "unavailable":
                shortcuts = handler._shortcuts()
                assert shortcuts is not None
                handler._prompt_shortcuts = tuple(
                    replace(item, uses=(("missing", "local", ("lint",)),)) if item.name == "zztool" else item
                    for item in shortcuts
                )
            assert handler.resolve_typed_name(body).kind == kind
            await pilot.press("enter")
            draft = main.query_one(InputBar).draft()
            assert draft.text == body and draft.owner is not None and draft.owner.name == "zzouter"
            assert published.events == [] and app.screen is main
        finally:
            loader.release.set()
        await wait_for(lambda: handler._prompt_shortcuts_loading is None, pilot=pilot, description="refresh landed")
        assert main.query_one(InputBar).draft().same_identity(draft) and published.events == []


@pytest.mark.parametrize("gesture", ["tab", "button", "returned"])
@pytest.mark.parametrize("body", ["/usr/local/bin/tool details", "//server/share"])
async def test_owned_path_during_refresh(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, loader: _GatedLoader, gesture: str, body: str
) -> None:
    from chrys.app.tui.widgets.chrome.input_bar import InputBar
    from tests.app.tui.screens.test_prompt_shortcut_freshness import _STILL_READING, _warnings
    from tests.support.tui_helpers import click_when_settled

    _global_shortcut("zzouter", body)
    app, published = await _app_with_bus(tmp_path, direct_send=True)
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat = await _sendable(pilot, monkeypatch)
        handler = main._suggestions
        await wait_for(lambda: handler._shortcuts() is not None, pilot=pilot, description="outer cached")
        loader.held = True
        try:
            await _open_list(pilot, main, chat, "/zzouter")
            await pilot.press("enter" if gesture == "returned" else "tab")
            bar = main.query_one(InputBar)
            assert chat.text == body and bar.draft_owner is not None
            assert handler._prompt_shortcuts_loading is not None
            assert len(published.events) == int(gesture == "returned")
            if gesture == "button":
                await click_when_settled(pilot, "#send-btn")
            else:
                await pilot.press("enter")
            expected = [("UserMessage", body)] * (2 if gesture == "returned" else 1)
            assert published.described() == expected
            assert _STILL_READING not in _warnings(app)
        finally:
            loader.release.set()
        await wait_for(lambda: handler._prompt_shortcuts_loading is None, pilot=pilot, description="refresh landed")
        assert published.described() == expected


@pytest.mark.parametrize("clear", [False, True])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_replacing_owned_text_during_refresh(
    agent_engine: Any, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, loader: _GatedLoader, clear: bool
) -> None:
    from chrys.foundation.events import types as ev
    from tests.app.tui.screens.test_prompt_shortcut_direct_send import await_shortcut_sent, enable_direct_send
    from tests.app.tui.screens.test_prompt_shortcut_freshness import _STILL_READING, _warnings
    from tests.app.tui.screens.test_prompt_shortcut_send import (
        ALPHA,
        BETA,
        profile_tag,
        running_session,
        turn_finished,
        write_shortcut,
    )

    write_shortcut("zzold", f"---\nagent: {BETA}\n---\nSAFE")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        pilot, chat, main = session.pilot, session.chat, session.main
        handler = main._suggestions
        await wait_for(lambda: handler._shortcuts() is not None, pilot=pilot, description="initial table")
        loader.held = True
        arg = "x" * 900
        try:
            await _open_list(pilot, main, chat, "/zzold")
            await pilot.press("tab")
            assert chat.text == "SAFE" and session.bar.draft_owner is not None
            write_shortcut("zzfresh", "Fresh: $ARGUMENTS")
            chat.select_all()
            if clear:
                await pilot.press("backspace")
            await chat._on_paste(events.Paste("   /zzfresh " + arg))
            await pilot.pause()
            draft = session.bar.draft()
            assert draft.references.bound and (draft.owner is None) == clear
            assert handler._prompt_shortcuts_loading is not None
            await pilot.press("enter")
            if clear:
                assert session.bar.draft().same_identity(draft) and _STILL_READING in _warnings(session.app)
            else:
                await await_shortcut_sent(session)
        finally:
            loader.release.set()
        await wait_for(lambda: handler._prompt_shortcuts_loading is None, pilot=pilot, description="new name ready")
        if clear:
            assert session.bar.draft().same_identity(draft) and not session.seen.of(ev.UserMessage)
            await pilot.press("enter")
        sent = await await_shortcut_sent(session)
        await turn_finished(session, opener=sent)
        expected = ("Fresh: " if clear else "/zzfresh ") + arg
        assert profile_tag(main) == (ALPHA if clear else BETA)
        assert sent.prompt_shortcut is not None and sent.prompt_shortcut.name == ("zzfresh" if clear else "zzold")
        assert [msg.text for msg in session.seen.of(ev.UserMessage)] == [expected]
        assert (
            session.model.call_count == 1
            and session.model.last_user_text().partition(" <system-reminder>")[0] == expected
        )
        saved = await JsonFileStateStore(tmp_path / "sessions").load_session(session.session_id())
        assert saved is not None and [m.text for m in saved["messages"] if m.role == "user"] == [expected]


@pytest.mark.parametrize("body", ["/new\nexplanation", "/usr/local/bin/tool details", "//server/share"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_running_expansion_during_refresh(
    agent_engine: Any, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, loader: _GatedLoader, body: str
) -> None:
    from chrys.foundation.events import types as ev
    from tests.app.tui.screens.test_prompt_shortcut_direct_send import enable_direct_send
    from tests.app.tui.screens.test_prompt_shortcut_direct_send_queue import (
        _assert_delivery,
        _hold_turn,
        _queue,
        _reader,
    )
    from tests.app.tui.screens.test_prompt_shortcut_send import running_session, write_shortcut

    write_shortcut("zzouter", body)
    async with running_session(agent_engine, tmp_path, monkeypatch, agents=[_reader()]) as session:
        enable_direct_send(session)
        answer = await _hold_turn(session, tmp_path / "note")
        handler = session.main._suggestions
        await wait_for(lambda: handler._shortcuts() is not None, pilot=session.pilot, description="initial table")
        loader.held = True
        try:
            await _open_list(session.pilot, session.main, session.chat, "/zzouter")
            if "\n" not in body:
                await session.pilot.press("tab")
                assert session.chat.text == body and not session.bar.locked
            assert handler._prompt_shortcuts_loading is not None
            await _queue(session, "zzouter", body)
        finally:
            loader.release.set()
            answer.release()
        await _assert_delivery(session, tmp_path, body)
        assert not session.seen.of(ev.SessionNew)


@pytest.mark.parametrize("gesture", ["type", "paste", "enter_escape", "escape_enter"])
async def test_shortcut_navigation_in_one_key_burst(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, gesture: str
) -> None:
    _global_shortcut("zzone", "First body")
    _global_shortcut("zzonetwo", "Second body")
    app, published = await _app_with_bus(tmp_path, direct_send=True)
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat = await _sendable(pilot, monkeypatch)
        handler = main._suggestions
        await wait_for(lambda: handler._shortcuts() is not None, pilot=pilot, description="startup cache")
        if gesture in ("type", "paste"):
            assert not _list_open(main)
            if gesture == "paste":
                app.post_message(events.Paste("/zzone"))
            else:
                for char in "/zzone":
                    app.post_message(events.Key("slash" if char == "/" else char, char))
            app.post_message(events.Key("down", None))
        else:
            await _open_list(pilot, main, chat, "/zzone")
            await wait_for(lambda: handler._prompt_shortcuts_loading is None, pilot=pilot, description="list ready")
            await pilot.press("down")
            assert _list(main).chosen_value == "/zzonetwo"

        if gesture == "escape_enter":
            app.post_message(events.Key("escape", None))
        app.post_message(events.Key("enter", None))
        if gesture == "enter_escape":
            app.post_message(events.Key("escape", None))
        await pilot.pause()
        if gesture == "escape_enter":
            assert published.described() == [("UserMessage", "First body")]
        else:
            assert not published.events
            assert chat.text == "Second body"
            assert not _list_open(main)


@pytest.mark.parametrize(("query", "navigate"), [("/zz", False), ("/zz", True), ("/zzone", True)])
@pytest.mark.parametrize("retry", [False, True], ids=["send", "continue"])
async def test_submit_button_previews_the_highlighted_shortcut(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, query: str, navigate: bool, retry: bool
) -> None:
    from chrys.app.tui.widgets.chrome.input_bar import InputBar
    from tests.support.tui_helpers import click_when_settled

    _global_shortcut("zzone", "First")
    _global_shortcut("zzonetwo", "Second")
    app, published = await _app_with_bus(tmp_path, direct_send=True)
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat = await _sendable(pilot, monkeypatch)
        main.query_one(InputBar).retry_mode = retry
        await _open_list(pilot, main, chat, query)
        await wait_for(
            lambda: main._suggestions._prompt_shortcuts_loading is None, pilot=pilot, description="list ready"
        )
        if navigate:
            await pilot.press("down")
        assert _list(main).highlighted_prompt == ("/zzonetwo" if navigate else "/zzone")
        await click_when_settled(pilot, "#send-btn")
        await pilot.pause()
        assert not published.events
        assert chat.text == ("Second" if navigate else "First")
        assert not _list_open(main)


@pytest.mark.parametrize("key", ["enter", "tab"])
async def test_shortcut_with_literal_mention_when_no_file_matches(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, key: str
) -> None:
    from tests.app.tui.screens.test_file_suggestions import _install_file_rows, _rows

    _global_shortcut("zzgreet", "Hello $ARGUMENTS")
    app, published = await _app_with_bus(tmp_path, direct_send=True)
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat = await _sendable(pilot, monkeypatch)
        handler = main._suggestions
        _install_file_rows(handler, handler._current_file_root(), _rows("other.py"))
        await pilot.press(*"/zzgreet", "space", *"@alice")
        await wait_for(
            lambda: handler.suggestion_mode == "files" and _list(main)._values == [None],
            pilot=pilot,
            description="no file matches the username",
        )
        await pilot.press(key)
        if key == "enter":
            assert published.described() == [("UserMessage", "Hello @alice")]
        else:
            assert not published.events
            assert chat.text == "Hello @alice"
        assert not _list_open(main)


@pytest.mark.parametrize("argument", ["", "latest", "x" * 900], ids=["bare", "plain", "folded"])
async def test_pasting_a_whole_call_refreshes_the_template_before_direct_send(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, loader: _GatedLoader, argument: str
) -> None:
    parameters = " $ARGUMENTS" if argument else ""
    _global_shortcut("zzpick", "Old" + parameters)
    app, published = await _app_with_bus(tmp_path, direct_send=True)
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat = await _sendable(pilot, monkeypatch)
        handler = main._suggestions
        await wait_for(lambda: handler._shortcuts() is not None, pilot=pilot, description="initial shortcut cached")
        _global_shortcut("zzpick", "New" + parameters)
        loader.held = True
        try:
            await chat._on_paste(events.Paste(("/zzpick " + argument).rstrip()))
            await pilot.pause()
            original = chat.text
            await pilot.press("enter")
            assert not published.events and chat.text == original
        finally:
            loader.release.set()
        await wait_for(
            lambda: handler._prompt_shortcuts_loading is None, pilot=pilot, description="paste refresh landed"
        )
        await pilot.press("enter")
        assert published.described() == [("UserMessage", ("New " + argument).rstrip())]


@pytest.mark.parametrize("query", ["/zzone", "/zz"], ids=["exact", "partial"])
async def test_paste_and_enter_in_one_burst_use_the_updated_shortcut(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, query: str
) -> None:
    _global_shortcut("zzone", "Old")
    app, published = await _app_with_bus(tmp_path, direct_send=True)
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat = await _sendable(pilot, monkeypatch)
        await wait_for(
            lambda: main._suggestions._shortcuts() is not None, pilot=pilot, description="initial shortcut cached"
        )
        _global_shortcut("zzone", "New")
        app.post_message(events.Paste(query))
        app.post_message(events.Key("enter", None))
        await pilot.pause()
        if query == "/zzone":
            assert published.described() == [("UserMessage", "New")]
        else:
            assert not published.events and chat.text == "New"


@pytest.mark.parametrize("missing_reviewer", [False, True])
async def test_code_pasted_after_a_folded_call_is_one_argument(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, missing_reviewer: bool
) -> None:
    template = "Requirements: $1\nCode: $2"
    _global_shortcut("zzreview", template + ("\nReviewer: $3" if missing_reviewer else ""))
    requirements = "Add numbers\n- decimals\n- ints\n- type hints\n- no logging\n- tests"
    code = 'def add(a, b):\n    """Example"""\n    # inputs\n    a = float(a)\n    b = float(b)\n    return a + b'
    app, published = await _app_with_bus(tmp_path, direct_send=True)
    async with app.run_test(size=(120, 40)) as pilot:
        main, chat = await _sendable(pilot, monkeypatch)
        await chat._on_paste(events.Paste(f'/zzreview "{requirements}"'))
        await pilot.press("space")
        await chat._on_paste(events.Paste(code))
        await wait_for(
            lambda: main._suggestions._prompt_shortcuts_loading is None, pilot=pilot, description="shortcut loaded"
        )
        await pilot.press("enter")
        expected = f"Requirements: {requirements}\nCode: {code}"
        if missing_reviewer:
            assert not published.events
            draft = chat.chat_draft()
            assert len(draft.fields) == 1 and draft.sent_text().startswith(expected + "\nReviewer: ")
        else:
            assert published.described() == [("UserMessage", expected)]
