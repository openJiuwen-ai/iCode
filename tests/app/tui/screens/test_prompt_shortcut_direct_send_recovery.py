# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Recovery rules when a direct-send decision meets a changed turn, session or folder.

A decision made while the composer was idle can lose its place before its
worker starts.  It must then follow the same hand-back and card rules as the
screen's receipt, never inject a new-turn decision into a running turn, never
write into another session or folder, and never overwrite newer input.
"""

from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal

import pytest

from chrys.app.tui.screens.dialogs.agent_load import AgentLoadDialog
from chrys.app.tui.screens.dialogs.vision_unsupported import VisionUnsupportedDialog
from chrys.app.tui.widgets.chrome.input_bar import InputBar
from chrys.foundation.events import types as ev
from tests.app.tui.screens.test_prompt_shortcut_direct_send import (
    POSIX_ONLY,
    enable_direct_send,
    write_blocking_prompt_submit_hook,
)
from tests.app.tui.screens.test_prompt_shortcut_send import (
    BROKEN_MODEL,
    MAIN_MODEL,
    _failed_turn,
    await_commands_running,
    await_error,
    break_the_shell,
    card_state,
    held_command,
    mock_models,
    running_session,
    send_plain,
    suggestions_open,
    turn_finished,
    type_text,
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
    from chrys.app.tui.screens.main.screen import MainScreen
    from tests.support.engines import AgentEngineFactory

Entry = Literal["typed", "candidate"]
PlaceDrift = Literal["session", "folder"]


async def _open_shortcut(session: Any, name: str, entry: Entry) -> None:
    main, pilot = session.main, session.pilot
    if entry == "typed":
        await type_text(pilot, f"/{name} ")
        await wait_for(
            lambda: not suggestions_open(main) and main._suggestions._prompt_shortcuts_loading is None,
            pilot=pilot,
            description=f"/{name} list closed",
        )
    else:
        await type_text(pilot, f"/{name}")
        await wait_for(
            lambda: suggestions_open(main) and main._suggestions._prompt_shortcuts_loading is None,
            pilot=pilot,
            description=f"/{name} candidate list ready",
        )


def _drift_place(main: MainScreen, session: Any, tmp_path: Path, drift: PlaceDrift) -> None:
    if drift == "session":
        session.engine._permits.advance_session_generation()
    else:
        main._state.workspace.current_cwd = str(tmp_path / "other-folder")


@pytest.mark.parametrize(
    "mode",
    ["hook", "switch", "retry", pytest.param("command", marks=POSIX_ONLY), pytest.param("escape", marks=POSIX_ONLY)],
)
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_refusal_preserves_invocation_history(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mode: str
) -> None:
    template = "处理 $2"
    models = mock_models()
    if mode == "retry":
        template = f"---\nmodel: {MAIN_MODEL}\n---\n{template}"
    if mode == "switch":
        template = f"---\nmodel: {BROKEN_MODEL}\n---\n{template}"
    elif mode == "escape":
        template += " " + held_command("go", "ok")
    elif mode == "command":
        template += " !`echo ok`"
    elif mode == "hook":
        write_blocking_prompt_submit_hook("blocked by guard")
    write_shortcut("pick", template)
    async with running_session(agent_engine, tmp_path, monkeypatch, models=models) as session:
        enable_direct_send(session)
        pilot, chat, bar = session.pilot, session.chat, session.bar
        if mode == "retry":
            await _failed_turn(session)
        elif mode == "switch":
            session.builds.failing.add(BROKEN_MODEL)
        elif mode == "command":
            break_the_shell(monkeypatch, tmp_path)
        await _open_shortcut(session, "pick", "typed")
        chat.insert('"未保存文本" 目标')
        assert chat.insert_reference("quote", "carried quotation")
        await pilot.pause()
        original = bar.draft()
        assert original.text.startswith('/pick "未保存文本" 目标')
        if mode == "retry":
            scheduled: list[Any] = []
            monkeypatch.setattr(session.main._input_flow, "_start_worker", scheduled.append)
        await pilot.press("enter")
        if mode == "switch":
            await wait_for(
                lambda: (
                    isinstance(session.app.screen, AgentLoadDialog)
                    and session.app.screen.is_mounted
                    and session.app.screen.has_class("-error")
                ),
                pilot=pilot,
                timeout=ENGINE_TURN_TIMEOUT,
                description="failed switch",
            )
            await click_when_settled(pilot, "#agent-load-ok")
        elif mode == "escape":
            await await_commands_running(session)
            await pilot.press("escape")
        elif mode == "retry":
            await wait_for(lambda: len(scheduled) == 1, pilot=pilot, description="retry scheduled")
            assert models.remove(MAIN_MODEL)
            await scheduled[0]()
        else:
            await await_error(session, "hook_blocked" if mode == "hook" else "prompt_shortcut_command_failed")
        await wait_for(
            lambda: not session.main._state.submit.active and bool(chat.text),
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="refusal settled",
        )
        if mode == "retry":
            await wait_for(
                lambda: card_state(session.main) is not None, pilot=pilot, description="invalid retry target"
            )
            assert card_state(session.main).model.value is None
            assert "carried quotation" in bar.draft().sent_text()
            assert not session.seen.of(ev.UserRetry)
        assert bar.draft_owner.name == "pick"
        assert bar.draft().sent_text().startswith("处理 目标")
        chat.action_undo()
        assert not chat.text
        chat.action_undo()
        assert bar.draft().same_identity(original)
        assert bar.draft_owner is None


@pytest.mark.parametrize("entry", ["candidate", "typed"])
@pytest.mark.parametrize("blocker", ["transition", "submit", "pending", "retry"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_known_blocker_stops_before_post(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, entry: Entry, blocker: str
) -> None:
    write_shortcut("pick", "Chosen")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        if blocker == "retry":
            await _failed_turn(session)
        await _open_shortcut(session, "pick", entry)
        bar = session.bar
        original = bar.draft()
        state = session.main._state
        claim = None
        if blocker == "transition":
            claim = state.session.try_claim_transition()
            assert claim is not None
        elif blocker == "pending":
            state.pending_injection.begin("other", "earlier")
        else:
            state.submit.begin("earlier")
        flashes = []
        monkeypatch.setattr(session.main._view_adapter, "flash_submit_still_sending", lambda: flashes.append(True))
        posted = []
        post = bar.post_message

        def observe(message: Any) -> bool:
            if isinstance(message, InputBar.UserSubmitted | InputBar.RetryRequested):
                posted.append(message)
            return post(message)

        monkeypatch.setattr(bar, "post_message", observe)
        try:
            await session.pilot.press("enter")
            assert not posted
            assert flashes == ([] if blocker == "transition" else [True])
            assert bar.draft().same_identity(original)
        finally:
            if claim is not None:
                state.session.release_transition(claim)
            state.pending_injection.clear()
            state.submit.clear()


@pytest.mark.parametrize("drift", ["session", "folder"])
@pytest.mark.parametrize("route", ["turn", "retry", "injection"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_place_changes_before_publication(
    agent_engine: AgentEngineFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    drift: PlaceDrift,
    route: str,
) -> None:
    write_shortcut("pick", "Review")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        main, pilot = session.main, session.pilot
        answer = None
        if route == "retry":
            await _failed_turn(session)
        elif route == "injection":
            answer = session.hold()
            session.model.hold = answer
            await send_plain(session, "hello")
            await wait_for(answer.entered.is_set, pilot=pilot, timeout=ENGINE_TURN_TIMEOUT, description="running")
        await _open_shortcut(session, "pick", "typed")
        before = len(session.seen.of(ev.UserMessage))
        scheduled = []
        with monkeypatch.context() as patch:
            patch.setattr(main._input_flow, "_start_worker", scheduled.append)
            await pilot.press("enter")
        (worker,) = scheduled
        assert main._state.submit.active
        effective = main._state.submit.direct.effective
        _drift_place(main, session, tmp_path, drift)
        await worker()
        await pilot.pause()
        assert not main._state.submit.active and not main._state.pending_injection.active
        assert not session.bar.locked
        if route == "injection":
            assert session.bar.draft().same_identity(effective) and session.chat.text == "Review"
        else:
            assert session.chat.text == ""
        assert not session.seen.of(ev.UserRetry)
        assert len(session.seen.of(ev.UserMessage)) == before
        if answer is not None:
            answer.release()
            await turn_finished(session)


@pytest.mark.parametrize("running", [False, True])
@pytest.mark.parametrize("action", ["cancel", "paths", "new_input", "undo"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_image_refusal_returns_expansion_before_offering_paths(
    agent_engine: AgentEngineFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    running: bool,
    action: str,
) -> None:
    image = tmp_path / "图片.png"
    image.write_bytes(png_bytes((20, 30, 40)))
    write_shortcut("look", "Look $ARGUMENTS")
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        pilot, chat, bar = session.pilot, session.chat, session.bar
        answer = None
        if running:
            answer = session.hold()
            session.model.hold = answer
            await send_plain(session, "hello")
            await wait_for(answer.entered.is_set, pilot=pilot, timeout=ENGINE_TURN_TIMEOUT, description="running")
        await _open_shortcut(session, "look", "typed")
        assert chat.insert_reference("image", str(image))
        original = bar.draft()
        await pilot.press("enter")
        await wait_for(
            lambda: isinstance(session.app.screen, VisionUnsupportedDialog) and session.app.screen.is_mounted,
            pilot=pilot,
            description="image refused",
        )
        returned = bar.draft()
        assert not bar.locked and returned.owner.name == "look"
        assert returned.text.strip() == "Look [Image #1]"
        assert returned.references.get("image", 1) is original.references.get("image", 1)
        if action in ("new_input", "undo"):
            chat.history.checkpoint()
            chat.insert("x")
            if action == "undo":
                chat.action_undo()
                assert bar.draft().same_identity(returned)
        current = bar.draft()
        await click_when_settled(
            pilot, "#vision-unsupported-ok" if action == "cancel" else "#vision-unsupported-use-paths"
        )
        await wait_for(lambda: session.app.screen is session.main, pilot=pilot, description="dialog closed")
        if action == "paths":
            assert chat.text.strip() == f"Look {image}"
            assert bar.draft_owner == returned.owner and not bar.draft().references.bound
        else:
            assert bar.draft().same_identity(current)
        if answer is not None:
            answer.release()
            await turn_finished(session)


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_unavailable_direct_command_loses_its_owner_but_not_its_invocation(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import chrys.service.prompt_shortcuts.shell as shell

    attempted = []

    async def record(command: str, *, cwd: str) -> str:
        attempted.append((command, cwd))
        return "unexpected"

    monkeypatch.setattr(shell, "run_shell_command", record)
    body = "Review !`status`"
    path = write_shortcut("pick", body)
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        await _open_shortcut(session, "pick", "typed")
        original = session.bar.draft()
        scheduled = []
        with monkeypatch.context() as patch:
            patch.setattr(session.main._input_flow, "_start_worker", scheduled.append)
            await session.pilot.press("enter")
        (worker,) = scheduled
        path.unlink()
        await worker()
        await await_error(session, "prompt_shortcut_unavailable")
        assert session.chat.text == body and session.bar.draft_owner is None
        assert not attempted and not session.seen.of(ev.PromptCommandsRunning) and not session.model.call_count
        session.chat.action_undo()
        assert not session.chat.text
        session.chat.action_undo()
        assert session.bar.draft().same_identity(original)


@pytest.mark.parametrize("entry", ["typed", "candidate"])
async def test_escape_before_direct_command_worker_starts(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, entry: Entry
) -> None:
    from tests.app.tui.screens.test_prompt_shortcut_send import BETA

    body = "Status: !`echo hello`"
    write_shortcut("zzcmd", f"---\nagent: {BETA}\n---\n{body}")
    break_the_shell(monkeypatch, tmp_path)
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        enable_direct_send(session)
        await _open_shortcut(session, "zzcmd", entry)
        scheduled: list[Any] = []
        with monkeypatch.context() as patch:
            patch.setattr(session.main._input_flow, "_start_worker", scheduled.append)
            await session.pilot.press("enter")
        assert len(scheduled) == 1 and not session.chat.text
        await session.pilot.press("escape")
        await scheduled[0]()
        await session.pilot.pause()
        assert session.app.screen is session.main
        assert not session.seen.of(ev.SessionOnlySwitch)
        assert not session.seen.of(ev.UserMessage)
        assert not session.seen.of(ev.PromptCommandsRunning)
        assert not session.main._state.submit.active
        assert session.bar.draft_owner.name == "zzcmd"
        assert session.chat.text == body
