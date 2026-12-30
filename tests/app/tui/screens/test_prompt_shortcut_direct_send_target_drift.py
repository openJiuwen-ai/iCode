# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A direct-send shortcut target that drifts before the message is admitted.

A target changed before publication cannot redirect a prepared message.
"""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path
from typing import TYPE_CHECKING, Any

import pytest

from chrys.foundation.events import types as ev
from chrys.service.profiles.agents.registry import AgentProfileRegistry
from chrys.service.profiles.models.schema import ModelProfile
from tests.app.tui.screens.test_prompt_shortcut_direct_send import (
    await_shortcut_sent,
    enable_direct_send,
    hold_turn,
    open_shortcut,
)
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


@pytest.mark.parametrize("next_input", ["", "my next message"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_removed_model_preserves_the_next_draft_or_offers_a_preview(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, next_input: str
) -> None:
    write_shortcut("zzdrift", f"---\nmodel: {FAST_MODEL}\n---\nReview $ARGUMENTS")
    models = mock_models()
    async with running_session(agent_engine, tmp_path, monkeypatch, models=models) as session:
        enable_direct_send(session)
        await open_shortcut(session, "zzdrift")
        chat, pilot, bar = session.chat, session.pilot, session.bar
        chat.insert("specific args ")
        assert chat.insert_reference("quote", "quoted words")
        await pilot.pause()
        scheduled = []
        with monkeypatch.context() as patch:
            patch.setattr(session.main._input_flow, "_start_worker", scheduled.append)
            await pilot.press("enter")
        (worker,) = scheduled
        assert not chat.text
        if next_input:
            await type_text(pilot, next_input)
        assert models.remove(FAST_MODEL)
        await worker()
        await pilot.pause()
        assert not session.seen.of(ev.UserMessage) and not session.model.call_count
        assert not session.seen.of(ev.SessionOnlySwitch)
        if next_input:
            assert chat.text == next_input and bar.draft_owner is None
            assert any("this shortcut was not sent" in text for _, text in notices(session.app))
            return
        assert card_state(session.main).model.value is None
        expanded = bar.draft().sent_text()
        assert "specific args" in expanded and "quoted words" in expanded
        await pilot.press("enter")
        sent = await await_shortcut_sent(session)
        await turn_finished(session, opener=sent)
        assert sent.text == expanded and session.model.call_count == 1
        assert model_tag(session.main) == MODEL_NAMES[MAIN_MODEL]
        assert not session.seen.of(ev.SessionOnlySwitch)


@pytest.mark.parametrize(("route", "target"), [("retry", "model"), ("injection", "agent"), ("injection", "removed")])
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
            answer = await hold_turn(session)
        await open_shortcut(session, "zzdrift", "typed")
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


@pytest.mark.parametrize("spec", ["fast", "mock/fast"])
@pytest.mark.parametrize("late", [False, True])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_ambiguous_model_cannot_fall_through_to_another_profile(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, spec: str, late: bool
) -> None:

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
        await open_shortcut(session, "zzdrift", "candidate")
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
        await open_shortcut(session, "zzdrift", "typed")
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
