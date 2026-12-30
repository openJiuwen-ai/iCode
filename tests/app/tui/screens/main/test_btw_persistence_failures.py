# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Side answer persistence failures across card changes, rebuilds, and session transitions."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING

import pytest
from textual.widgets import Static

from chrys.app.tui.widgets.btw import BtwPanel
from chrys.foundation.events import types as ev
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.orchestration.engine import side_questions
from chrys.service.session.side_questions import BTW_FILE_NAME
from chrys.service.state.store import JsonFileStateStore
from tests.app.tui.screens.main.test_btw import _SAVE_WARNING, SideAnswer
from tests.app.tui.screens.test_prompt_shortcut_send import (
    BETA,
    FAST_MODEL,
    mock_models,
    notices,
    running_session,
    turn_finished,
)
from tests.support.secure_files import plant_owner_only_bytes
from tests.support.side_question_card import shown_answer, shown_question
from tests.support.tui_helpers import click_when_settled
from tests.support.waiting import ENGINE_TURN_TIMEOUT, wait_for

if TYPE_CHECKING:
    from pathlib import Path

    from tests.support.engines import AgentEngineFactory

pytestmark = pytest.mark.usefixtures("frozen_earlier_heap")

_READ_WARNING = ("warning", "Side question history could not be read. Your saved file was kept.")


@pytest.mark.parametrize("rebuild", ["none", "model", "agent", "restore"])
async def test_save_failure_warns_and_keeps_answer_available_in_current_session(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, rebuild: str
) -> None:
    async def fail_save(self, session_id, entry, seed, *, cancelled=None):
        raise OSError("storage unavailable")

    side = SideAnswer(answer="Still useful without disk.")
    side.release.set()
    monkeypatch.setattr(side_questions, "answer_side_question", side)
    monkeypatch.setattr(JsonFileStateStore, "save_side_question", fail_save)
    async with running_session(agent_engine, tmp_path, monkeypatch, models=mock_models()) as session:
        panel = session.main.query_one(BtwPanel)
        if rebuild == "restore":
            session.chat.load_text("Main task")
            session.bar.submit_input()
            await wait_for(lambda: session.model.call_count == 1, pilot=session.pilot, timeout=ENGINE_TURN_TIMEOUT)
            await turn_finished(session)
        session.chat.load_text("/btw Keep this answer")
        session.bar.submit_input()
        await wait_for(
            lambda: _SAVE_WARNING in notices(session.app),
            pilot=session.pilot,
        )
        await wait_for(lambda: not panel.running, pilot=session.pilot)
        assert shown_answer(panel) == side.answer
        await click_when_settled(session.pilot, "#btw-close")
        original = session.session_id()
        if rebuild == "restore":
            await session.bus.publish(ev.SessionRestore(session_id=original))
            assert len(session.builds.profiles) == 2
            assert not panel.display
        elif rebuild != "none":
            event = (
                ev.SetModelProfile(profile_id=FAST_MODEL)
                if rebuild == "model"
                else ev.AgentProfileSwitch(profile_name=BETA)
            )
            await session.bus.publish(event)
            await wait_for(
                lambda: not session.engine._permits.agent_loading, pilot=session.pilot, timeout=ENGINE_TURN_TIMEOUT
            )
            assert session.session_id() == original
        session.chat.load_text("/btw")
        session.bar.submit_input()
        await wait_for(lambda: panel.display and shown_answer(panel) == side.answer, pilot=session.pilot)
        assert shown_question(panel) == "Keep this answer"
        assert session.engine.side_questions_block_takeover
        if rebuild == "none":
            await session.bus.publish(ev.SessionNew())
            assert session.session_id() != original
            assert not session.engine.side_questions_block_takeover


@pytest.mark.parametrize("card_action", ["close", "navigate", "switch"])
async def test_save_failure_warns_after_card_moves_on(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, card_action: str
) -> None:
    entered, release = asyncio.Event(), asyncio.Event()
    original_save = JsonFileStateStore.save_side_question

    async def held_save(self, session_id, entry, seed, *, cancelled=None):
        if entry.question == "First?":
            # A session switch waits until the writer owns the session lock.
            cancelled.mark_locked()
            entered.set()
            await release.wait()
            raise OSError("storage unavailable")
        return await original_save(self, session_id, entry, seed, cancelled=cancelled)

    side = SideAnswer(answer="First answer")
    side.release.set()
    monkeypatch.setattr(side_questions, "answer_side_question", side)
    monkeypatch.setattr(JsonFileStateStore, "save_side_question", held_save)
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        panel = session.main.query_one(BtwPanel)
        try:
            session.chat.load_text("/btw First?")
            session.bar.submit_input()
            await wait_for(entered.is_set, pilot=session.pilot)
            commit = next(iter(session.engine._side_questions._commit_tasks))
            await asyncio.gather(*tuple(session.engine._side_questions._run_tasks))
            assert not commit.done()
            first_request = panel.request_id
            await click_when_settled(session.pilot, "#btw-close")
            if card_action == "navigate":
                side.answer = "Second answer"
                session.chat.load_text("/btw Second?")
                session.bar.submit_input()
                await wait_for(
                    lambda: str(panel.query_one("#btw-position", Static).content) == "2/2", pilot=session.pilot
                )
                await click_when_settled(session.pilot, "#btw-previous")
                await wait_for(
                    lambda: str(panel.query_one("#btw-position", Static).content) == "1/2", pilot=session.pilot
                )
                assert shown_answer(panel) == "First answer"
            elif card_action == "switch":
                previous = session.session_id()
                async with asyncio.timeout(ENGINE_TURN_TIMEOUT):
                    await session.bus.publish(ev.SessionNew())
                assert session.session_id() != previous
            assert panel.request_id != first_request
            assert _SAVE_WARNING not in notices(session.app)
            release.set()
            await commit
            if card_action == "switch":
                # No side question has been opened in the new session.
                await wait_for(
                    lambda: any("could not be saved" in m for _, m in notices(session.app)), pilot=session.pilot
                )
                assert _SAVE_WARNING not in notices(session.app)
                assert any("earlier session" in m for _, m in notices(session.app))
            else:
                await wait_for(lambda: _SAVE_WARNING in notices(session.app), pilot=session.pilot)
            assert panel.display is (card_action == "navigate")
            assert not panel.running
        finally:
            release.set()
            await asyncio.gather(*tuple(session.engine._side_questions._run_tasks))
            await asyncio.gather(*tuple(session.engine._side_questions._commit_tasks))


async def test_unreadable_history_still_reopens_memory_answer(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    side = SideAnswer(answer="Only copy of the answer")
    side.release.set()
    monkeypatch.setattr(side_questions, "answer_side_question", side)
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        directory = session.engine.session.session_dir
        assert directory is not None
        directory.mkdir(parents=True, exist_ok=True)
        path = directory / BTW_FILE_NAME
        await asyncio.to_thread(plant_owner_only_bytes, path, b"{broken json")
        panel = session.main.query_one(BtwPanel)
        session.chat.load_text("/btw Keep this")
        session.bar.submit_input()
        await wait_for(lambda: _SAVE_WARNING in notices(session.app), pilot=session.pilot)
        await asyncio.gather(*tuple(session.engine._side_questions._run_tasks))
        await wait_for(
            lambda: (
                shown_answer(panel) == side.answer and str(panel.query_one("#btw-position", Static).content) == "1/1"
            ),
            pilot=session.pilot,
        )
        assert _READ_WARNING not in notices(session.app)
        await click_when_settled(session.pilot, "#btw-close")
        session.chat.load_text("/btw")
        session.bar.submit_input()
        await wait_for(lambda: _READ_WARNING in notices(session.app), pilot=session.pilot)
        await wait_for(
            lambda: (
                panel.display
                and shown_answer(panel) == side.answer
                and str(panel.query_one("#btw-position", Static).content) == "1/1"
            ),
            pilot=session.pilot,
        )
        assert shown_question(panel) == "Keep this"
        assert shown_answer(panel) == side.answer
        assert str(panel.query_one("#btw-position", Static).content) == "1/1"
        assert path.read_bytes() == b"{broken json"


async def test_welcome_rollback_forgets_failed_side_save(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def fail_save(*args, **kwargs):
        raise OSError("storage unavailable")

    side = SideAnswer()
    side.release.set()
    monkeypatch.setattr(side_questions, "answer_side_question", side)
    monkeypatch.setattr(JsonFileStateStore, "save_side_question", fail_save)
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        session.chat.load_text("Main task")
        session.bar.submit_input()
        await wait_for(lambda: session.model.call_count == 1, pilot=session.pilot, timeout=ENGINE_TURN_TIMEOUT)
        await turn_finished(session)
        session.chat.load_text("/btw Answer to discard")
        session.bar.submit_input()
        await wait_for(lambda: _SAVE_WARNING in notices(session.app), pilot=session.pilot)
        await wait_for(lambda: not session.main.query_one(BtwPanel).running, pilot=session.pilot)
        sid = session.session_id()
        await session.bus.publish(ev.UserRollback(target_turn=0))
        assert session.session_id() == sid and session.engine.session.turn_number == 0
        history = ev.SideQuestionHistoryRequested(session_id=sid)
        await session.bus.publish(history)
        assert history.accepted and not history.entries
        assert not session.engine.side_questions_block_takeover


async def test_previous_session_save_failure_warns_once_without_changing_the_new_card(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    side = SideAnswer()
    side.release.set()
    monkeypatch.setattr(side_questions, "answer_side_question", side)
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        old = session.session_id()
        await session.bus.publish(ev.SessionNew())
        session.chat.load_text("/btw New question")
        session.bar.submit_input()
        panel = session.main.query_one(BtwPanel)
        await wait_for(lambda: panel.display and not panel.running, pilot=session.pilot)
        for invocation_id in ("one", "two"):
            origin = InvocationOrigin(kind="side_question", session_id=old, invocation_id=invocation_id, parent=None)
            await session.bus.publish(ev.InvocationSideQuestionFailed(origin=origin, kind="save"))
        await wait_for(lambda: any("earlier session" in m for _, m in notices(session.app)), pilot=session.pilot)
        assert len([m for _, m in notices(session.app) if "earlier session" in m]) == 1
        assert shown_question(panel) == "New question"
