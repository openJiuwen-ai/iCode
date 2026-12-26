# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A direct-send shortcut target that drifts before the message is admitted.

A target changed before publication cannot redirect a prepared message.
"""

from __future__ import annotations

import asyncio
from dataclasses import replace
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal

import pytest

from chrys.foundation.events import types as ev
from chrys.service.profiles.agents.registry import AgentProfileRegistry
from chrys.service.profiles.models.registry import ModelProfileRegistry
from chrys.service.profiles.models.schema import ModelProfile
from tests.app.tui.screens.test_prompt_shortcut_direct_send import enable_direct_send
from tests.app.tui.screens.test_prompt_shortcut_send import (
    ALPHA,
    BETA,
    FAST_MODEL,
    MAIN_MODEL,
    MODEL_NAMES,
    _failed_turn,
    card_state,
    make_agent,
    mock_models,
    model_tag,
    notices,
    profile_tag,
    running_session,
    send_plain,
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
    from chrys.app.tui.screens.main.screen import MainScreen
    from tests.support.engines import AgentEngineFactory

Drift = Literal["agent_removed", "model_removed", "same_name_new_id", "current_removed"]
Entry = Literal["typed", "candidate"]


def _mutate_target(drift: Drift, registry: AgentProfileRegistry, models: ModelProfileRegistry) -> None:
    if drift == "agent_removed":
        assert registry.remove(BETA, cascade=False)
    elif drift == "model_removed":
        assert models.remove(FAST_MODEL)
    elif drift == "same_name_new_id":
        old = models.get(FAST_MODEL)
        assert old is not None
        assert models.remove(FAST_MODEL)
        models.register(
            ModelProfile(
                id="fast-replacement",
                name=old.name,
                provider="mock",
                model_id="mock",
                stream=False,
            )
        )
    else:
        assert models.remove(MAIN_MODEL)


def _shortcut_target(drift: Drift) -> str:
    if drift == "agent_removed":
        return f"---\nagent: {BETA}\n---\nReview this"
    if drift == "same_name_new_id":
        return f"---\nmodel: {MODEL_NAMES[FAST_MODEL]}\n---\nReview this"
    if drift == "current_removed":
        return f"---\nmodel: {MAIN_MODEL}\n---\nReview this"
    return f"---\nmodel: {FAST_MODEL}\n---\nReview this"


async def _open_direct(session: Any, entry: Entry) -> None:
    main, pilot = session.main, session.pilot
    if entry == "typed":
        await type_text(pilot, "/zzdrift ")
        await wait_for(
            lambda: not suggestions_open(main) and main._suggestions._prompt_shortcuts_loading is None,
            pilot=pilot,
            description="typed shortcut list closed",
        )
    else:
        await type_text(pilot, "/zzdrift")
        await wait_for(
            lambda: suggestions_open(main) and main._suggestions._prompt_shortcuts_loading is None,
            pilot=pilot,
            description="candidate shortcut list ready",
        )


def _assert_refused(main: MainScreen, session: Any, drift: Drift) -> None:
    if drift == "same_name_new_id":
        assert session.chat.text == "Review this"
        assert session.bar.draft_owner.name == "zzdrift"
        assert any("this shortcut was not sent" in text for _, text in notices(session.app))
    else:
        assert session.chat.text == "Review this"
        assert session.bar.draft_owner.name == "zzdrift"
        card = card_state(main)
        assert card is not None
        missing = card.agent if drift == "agent_removed" else card.model
        assert missing is not None and missing.value is None
    assert session.seen.of(ev.UserMessage) == []
    assert session.seen.of(ev.SessionOnlySwitch) == []
    assert session.model.call_count == 0
    assert profile_tag(main) == ALPHA
    assert model_tag(main) == MODEL_NAMES[MAIN_MODEL]
    assert user_bubbles(main) == []
    assert not main._state.submit.active


@pytest.mark.parametrize("drift", ["agent_removed", "model_removed", "same_name_new_id", "current_removed"])
@pytest.mark.parametrize("entry", ["typed", "candidate"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_a_direct_target_that_changes_before_admission_is_refused(
    agent_engine: AgentEngineFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    drift: Drift,
    entry: Entry,
) -> None:
    write_shortcut("zzdrift", _shortcut_target(drift))
    registry = AgentProfileRegistry()
    registry.register(make_agent(ALPHA))
    registry.register(make_agent(BETA))
    models = mock_models()
    async with running_session(
        agent_engine,
        tmp_path,
        monkeypatch,
        registry=registry,
        models=models,
    ) as session:
        enable_direct_send(session)
        main, pilot, chat = session.main, session.pilot, session.chat
        await _open_direct(session, entry)

        scheduled: list[Any] = []
        monkeypatch.setattr(main._input_flow, "_start_worker", scheduled.append)
        original = session.bar.draft()
        await pilot.press("enter")
        assert not chat.text and main._state.submit.active
        (worker,) = scheduled
        effective = main._state.submit.direct.effective
        _mutate_target(drift, registry, models)
        await worker()
        await wait_for(
            lambda: (
                any("this shortcut was not sent" in text for _, text in notices(session.app))
                if drift == "same_name_new_id"
                else card_state(main) is not None
            ),
            pilot=pilot,
            description="refusal visible",
        )
        _assert_refused(main, session, drift)
        assert session.bar.draft().same_identity(effective)
        chat.action_undo()
        assert not chat.text
        chat.action_undo()
        assert session.bar.draft().same_identity(original)


@pytest.mark.parametrize("target", ["agent", "model", "removed"])
@pytest.mark.parametrize("route", ["retry", "injection"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_followup_worker_refuses_newly_required_switch(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, route: str, target: str
) -> None:
    models = mock_models()
    selector = MAIN_MODEL if target != "agent" else ALPHA
    key = "model" if target == "removed" else target
    write_shortcut("zzdrift", f"---\n{key}: {selector}\n---\nReview this")
    async with running_session(agent_engine, tmp_path, monkeypatch, models=models) as session:
        enable_direct_send(session)
        main, pilot = session.main, session.pilot
        answer = None
        if route == "retry":
            await _failed_turn(session)
        else:
            answer = session.hold()
            session.model.hold = answer
            await send_plain(session, "hello")
            await wait_for(answer.entered.is_set, pilot=pilot, timeout=ENGINE_TURN_TIMEOUT, description="turn active")
        await _open_direct(session, "typed")
        scheduled: list[Any] = []
        with monkeypatch.context() as patch:
            patch.setattr(main._input_flow, "_start_worker", scheduled.append)
            await pilot.press("enter")
            await wait_for(lambda: bool(scheduled), pilot=pilot, description="followup reserved")
        (worker,) = scheduled
        before = len(session.seen.of(ev.UserMessage))
        effective = main._state.submit.direct.effective
        runtime = main._state.runtime
        # A running engine normally blocks manual switching. Change only the
        # runtime projection to test the worker's final admission check.
        if target == "removed":
            assert models.remove(MAIN_MODEL)
        elif target == "model":
            runtime.details = replace(runtime.details, model=replace(runtime.details.model, profile_id=FAST_MODEL))
        else:
            runtime.profile_name = BETA
        if target != "removed":
            assert main._prompt_card.pending_switch(main._state.submit.direct.effective) is not None
        await worker()
        await pilot.pause()
        assert not session.seen.of(ev.UserRetry)
        assert not session.seen.of(ev.UserInject)
        assert len(session.seen.of(ev.UserMessage)) == before
        assert not main._state.pending_injection.active and not main._state.submit.active
        assert not session.bar.locked and not session.bar.retry_pending
        if target == "removed":
            assert session.chat.text == "Review this" and card_state(main).model.value is None
        else:
            assert session.chat.text == "Review this"
            assert session.bar.draft().same_identity(effective)
            assert any("this shortcut was not sent" in text for _, text in notices(session.app))
        if answer is not None:
            answer.release()
            await turn_finished(session)


@pytest.mark.parametrize(
    ("stage", "action"),
    [
        ("written", "mixed"),
        ("empty", "none"),
        ("app", "consumed"),
        ("app", "old_enter"),
        ("history", "up"),
        ("app", "navigation"),
        ("app", "place"),
        ("chat", "replace"),
        ("app", "declined"),
        *(
            (pump, action)
            for pump in ("app", "chat")
            for action in ("mixed", "empty_clip", "CLIP", "left", "newline", "empty_paste", "bitmap")
        ),
    ],
)
async def test_return_preserves_written_input_and_precedes_pending_keys(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, stage: str, action: str
) -> None:
    from textual import events

    from chrys.app.tui.behaviors import insert_clipboard
    from chrys.app.tui.widgets import text_area
    from chrys.app.tui.widgets.chrome import draft_text_area

    reads = []

    def read(app: Any) -> str:
        reads.append(app)
        return "CLIP" if action == "CLIP" else ""

    monkeypatch.setattr(draft_text_area, "uses_host_clipboard", lambda: action == "bitmap")
    monkeypatch.setattr(draft_text_area, "save_clipboard_image_to_file", lambda directory: tmp_path / "queued.png")
    for mod in (text_area, insert_clipboard):
        monkeypatch.setattr(mod, "paste_text_from_clipboards", read)

    write_shortcut("zzdrift", _shortcut_target("model_removed"))
    registry = AgentProfileRegistry()
    registry.register(make_agent(ALPHA))
    registry.register(make_agent(BETA))
    models = mock_models()
    async with running_session(agent_engine, tmp_path, monkeypatch, registry=registry, models=models) as session:
        enable_direct_send(session)
        main, chat, app = session.main, session.chat, session.app
        await _open_direct(session, "typed")
        original = session.bar.draft()
        blocked, resume = asyncio.Event(), asyncio.Event()
        scheduled: list[Any] = []

        async def stall() -> None:
            blocked.set()
            await resume.wait()

        try:
            with monkeypatch.context() as patch:
                patch.setattr(main._input_flow, "_start_worker", scheduled.append)
                await session.pilot.press("enter")
            (worker,) = scheduled
            assert not chat.text
            if stage in ("app", "chat"):
                assert (app if stage == "app" else chat).call_later(stall)
                await wait_for(blocked.is_set, description="input pump held")
            if action == "mixed":
                for char in "next":
                    assert app.post_message(events.Key(char, char))
                paste = events.Paste("PASTE")
                assert app.post_message(paste)
                if stage == "chat":
                    await wait_for(lambda: paste.is_forwarded, description="paste forwarded")
                if stage == "written":
                    await wait_for(lambda: chat.text == "nextPASTE", description="next draft entered")
            elif action == "up":
                monkeypatch.setattr(chat, "_refresh_history_entries", stall)
                assert app.post_message(events.Key("up", None))
                await wait_for(blocked.is_set, description="history read in progress")
            elif action != "none":
                if action == "consumed":
                    check = app._check_bindings

                    async def consume(key: str, priority: bool = False) -> bool:
                        if priority and key == "shift+insert":
                            return True
                        return await check(key, priority)

                    monkeypatch.setattr(app, "_check_bindings", consume)
                name = {"left": "left", "newline": "shift+enter", "old_enter": "enter"}.get(action, "shift+insert")
                key = events.Paste("") if action == "empty_paste" else events.Key(name, None)
                if action in ("navigation", "place", "replace"):
                    key = events.Key("left", None)
                if action == "navigation":
                    for _ in range(64):
                        assert app.post_message(events.Key("left", None))
                assert app.post_message(key)
                if stage == "chat":
                    await wait_for(lambda: key.is_forwarded, description="forwarded")
            _mutate_target("model_removed", registry, models)
            effective = main._state.submit.direct.effective
            await worker()
            assert not session.seen.of(ev.UserMessage) and not session.model.call_count
            if stage != "written":
                assert session.bar.draft().same_identity(effective)
            if action == "place":
                session.main._state.workspace.current_cwd = str(tmp_path / "other")
            if action == "replace":
                session.bar.replace_draft("independent")
            if action == "declined":
                post = chat.post_message

                def reject(message: Any) -> bool:
                    return False if message is key else post(message)

                monkeypatch.setattr(chat, "post_message", reject)
        finally:
            resume.set()
        await session.pilot.pause()
        assert len(reads) == int(action in ("CLIP", "empty_clip"))
        expected = {"mixed": "nextPASTE", "CLIP": "CLIP", "newline": "\n", "bitmap": "[Image #1] "}.get(action)
        if action == "bitmap":
            assert "queued.png" in session.bar.draft().sent_text()
        if action == "old_enter":
            # A second real Enter uses the preview, even if the App had yet to forward it.
            await wait_for(
                lambda: len(session.seen.of(ev.UserMessage)) == 1, pilot=session.pilot, description="second Enter"
            )
            (sent,) = session.seen.of(ev.UserMessage)
            await turn_finished(session, opener=sent)
            assert sent.text == "Review this" and session.model.call_count == 1
            assert user_bubbles(main) == ["Review this"] and not session.seen.of(ev.SessionOnlySwitch)
            assert not session.seen.of(ev.PromptCommandsRunning)
            return
        if action == "place":
            assert session.bar.draft().same_identity(effective)
        elif action == "replace":
            assert chat.text == "independent" and session.bar.draft_owner is None
        elif expected is None:
            _assert_refused(main, session, "model_removed")
            chat.action_undo()
            assert not chat.text
            chat.action_undo()
            assert session.bar.draft().same_identity(original)
            await session.pilot.press("q")
            assert chat.text == "/zzdrift q"
        elif stage != "written":
            suffix = " " + expected if action == "bitmap" else expected
            assert chat.text == "Review this" + suffix and session.bar.draft_owner == effective.owner
            if action == "bitmap":
                # Undo unbinds the label but its table must remain available for Redo.
                effective = replace(effective, references=session.bar.draft().references.at(()))
            if action == "mixed":
                chat.action_undo()
                assert chat.text == "Review thisnext"
            chat.action_undo()
            assert session.bar.draft().same_identity(effective)
            chat.action_undo()
            assert not chat.text
            chat.action_undo()
            assert session.bar.draft().same_identity(original)
        else:
            assert chat.text == expected and session.bar.draft_owner is None
            assert any("this shortcut was not sent" in text for _, text in notices(session.app))
            assert card_state(main) is None
            if action == "mixed":
                chat.action_undo()
                assert chat.text == "next"
            chat.action_undo()
            assert not chat.text
            chat.action_undo()
            assert session.bar.draft().same_identity(original)
        assert not session.seen.of(ev.UserMessage) and not session.seen.of(ev.SessionOnlySwitch)
        assert not session.seen.of(ev.PromptCommandsRunning) and not session.model.call_count


@pytest.mark.parametrize("case", ["space", "unmount", "app_reject", "chat_reject", "undo"])
async def test_return_uses_the_original_editor_synchronously(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    from chrys.app.tui.widgets.chrome.prompt_draft import ChatDraft

    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        chat, bar = session.chat, session.bar
        bar.replace_draft("/zz ")
        restore = bar.leave_direct()
        if case == "unmount":
            await chat.remove()
        elif case == "space":
            chat.insert(" ")
        elif case == "undo":
            chat.history.checkpoint()
            chat.insert("x")
            chat.action_undo()
            assert not chat.text
        with monkeypatch.context() as patch:
            if case in ("app_reject", "chat_reject"):
                patch.setattr(session.app if case == "app_reject" else chat, "call_later", lambda callback: False)
            restored = restore(ChatDraft("body"))
        assert restored == (case in ("app_reject", "chat_reject"))
        if case != "unmount":
            assert chat.text == ("body" if restored else " " if case == "space" else "")


@pytest.mark.parametrize("entry", ["candidate", "typed"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_late_model_removal_requires_confirmation_of_the_visible_preview(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, entry: Entry
) -> None:
    from tests.app.tui.screens.test_prompt_shortcut_direct_send import await_shortcut_sent

    write_shortcut("zzdrift", _shortcut_target("model_removed"))
    models = mock_models()
    async with running_session(agent_engine, tmp_path, monkeypatch, models=models) as session:
        enable_direct_send(session)
        await _open_direct(session, entry)
        if entry == "typed":
            session.chat.insert("specific args ")
            assert session.chat.insert_reference("quote", "quoted words")
            await session.pilot.pause()
        scheduled = []
        with monkeypatch.context() as patch:
            patch.setattr(session.main._input_flow, "_start_worker", scheduled.append)
            await session.pilot.press("enter")
        (worker,) = scheduled
        effective = session.main._state.submit.direct.effective
        assert models.remove(FAST_MODEL)
        await worker()
        await wait_for(
            lambda: card_state(session.main) is not None, pilot=session.pilot, description="missing model shown"
        )
        assert card_state(session.main).model.value is None
        assert session.bar.draft().same_identity(effective)
        if entry == "typed":
            assert "specific args" in effective.text and "quoted words" in effective.sent_text()
        assert not session.seen.of(ev.UserMessage) and not session.model.call_count
        await session.pilot.press("enter")
        sent = await await_shortcut_sent(session)
        await turn_finished(session, opener=sent)
        assert session.seen.of(ev.UserMessage) == [sent] and sent.text == effective.sent_text()
        assert session.model.call_count == 1 and sent.text in session.model.last_user_text()
        assert not session.seen.of(ev.SessionOnlySwitch)
        assert model_tag(session.main) == MODEL_NAMES[MAIN_MODEL]


@pytest.mark.parametrize("spec", ["fast", "mock/fast"])
@pytest.mark.parametrize("late", [False, True])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_ambiguous_model_cannot_fall_through_to_another_profile(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, spec: str, late: bool
) -> None:
    from tests.app.tui.screens.test_prompt_shortcut_direct_send import await_shortcut_sent

    models = mock_models()
    folder = tmp_path / "models"
    folder.mkdir()
    for key, name, model in [("aaa", spec, "alpha"), ("bbb", spec, "beta"), ("ccc", "Other", "fast")]:
        (folder / f"{key}.yaml").write_text(
            f"id: {key}\nname: {name}\nprovider: mock\nmodel_id: {model}\nstream: false\n", encoding="utf-8"
        )
    assert models.load_profiles(folder) == 3
    if late:
        assert models.remove("bbb")
    write_shortcut("zzdrift", f"---\nmodel: {spec}\n---\nSAFE")
    async with running_session(agent_engine, tmp_path, monkeypatch, models=models) as session:
        enable_direct_send(session)
        await _open_direct(session, "candidate")
        scheduled = []
        with monkeypatch.context() as patch:
            patch.setattr(session.main._input_flow, "_start_worker", scheduled.append)
            await session.pilot.press("enter")
        if late:
            (worker,) = scheduled
            models.register(ModelProfile(id="bbb", name=spec, provider="mock", model_id="beta", stream=False))
            await worker()
        else:
            assert not scheduled
        await session.pilot.pause()
        card = card_state(session.main)
        assert card and card.model and card.model.value is None
        assert session.chat.text == "SAFE" and not session.model.call_count
        assert not session.seen.of(ev.SessionOnlySwitch) and not session.seen.of(ev.UserMessage)
        assert not user_bubbles(session.main)
        await session.pilot.press("enter")
        sent = await await_shortcut_sent(session)
        await turn_finished(session, opener=sent)
        assert sent.text == "SAFE" and session.model.call_count == 1
        assert model_tag(session.main) == MODEL_NAMES[MAIN_MODEL] and not session.seen.of(ev.SessionOnlySwitch)


@pytest.mark.parametrize("replacement", ["new", "old"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_agent_identity_at_direct_admission(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, replacement: str
) -> None:
    registry = AgentProfileRegistry()
    registry.register(make_agent(ALPHA))
    agent = make_agent(BETA)
    agent.id = "old"
    registry.register(agent)
    write_shortcut("zzdrift", f"---\nagent: {BETA}\n---\nSAFE")
    async with running_session(agent_engine, tmp_path, monkeypatch, registry=registry) as session:
        enable_direct_send(session)
        await _open_direct(session, "typed")
        scheduled = []
        with monkeypatch.context() as patch:
            patch.setattr(session.main._input_flow, "_start_worker", scheduled.append)
            await session.pilot.press("enter")
        (worker,) = scheduled
        other = make_agent(BETA)
        other.id = replacement
        registry.register(other)
        registry.register(make_agent("Unrelated"))
        await worker()
        if replacement == "new":
            await wait_for(
                lambda: any("this shortcut was not sent" in text for _, text in notices(session.app)),
                pilot=session.pilot,
                description="agent change warning displayed",
            )
            assert not session.seen.of(ev.SessionOnlySwitch) and not session.seen.of(ev.UserMessage)
            assert session.chat.text == "SAFE" and not session.model.call_count
        else:
            (sent,) = session.seen.of(ev.UserMessage)
            await turn_finished(session, opener=sent)
            assert sent.text == "SAFE" and profile_tag(session.main) == BETA
