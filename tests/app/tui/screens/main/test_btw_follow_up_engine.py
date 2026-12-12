# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Real-engine /btw follow-up flows: queue failures, cancellation, drafts, and pager locking."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING

import pytest
from textual import events
from textual.widgets import Button, Static

from chrys.app.tui.widgets.btw import (
    BtwAnswer,
    BtwFollowUpInput,
    BtwInputRow,
    BtwPage,
    BtwPanel,
    BtwQuestion,
    BtwThinking,
)
from chrys.foundation.events.types import SideQuestionHistoryRequested
from chrys.orchestration.engine import side_questions
from chrys.service.hooks.schema import HookDecision
from chrys.service.session.side_questions import BTW_FILE_NAME, load_side_questions
from chrys.service.state.store import JsonFileStateStore
from tests.app.tui.screens.main.test_btw import SideAnswer
from tests.app.tui.screens.test_prompt_shortcut_send import running_session
from tests.support.side_question_card import shown_answer
from tests.support.tui_helpers import click_when_settled
from tests.support.waiting import wait_for

if TYPE_CHECKING:
    from collections.abc import Sequence
    from pathlib import Path

    from chrys.foundation.models.side_questions import SideQuestionEntry
    from chrys.service.profiles.models.schema import ModelProfile
    from tests.app.tui.screens.test_prompt_shortcut_send import Session
    from tests.support.engines import AgentEngineFactory

pytestmark = pytest.mark.usefixtures("frozen_earlier_heap")


async def _submit_follow_up(session: Session, composer: BtwFollowUpInput) -> None:
    """Programmatic draft changes do not target the keyboard; click the intended input first."""
    await click_when_settled(session.pilot, composer)
    await wait_for(
        lambda: composer.has_focus and not composer.read_only,
        pilot=session.pilot,
        description="follow-up composer ready for Enter",
    )
    await session.pilot.press("enter")


@pytest.mark.parametrize("failure_mode", ["hook_blocked", "model_error"])
async def test_queued_follow_up_failure_clears_queue_and_allows_subsequent_asks(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, failure_mode: str
) -> None:
    """T1.7 & T1.8: a queued follow-up that is blocked by a hook or fails on the model clears busy and shows the error."""
    r1_entered = asyncio.Event()
    r1_release = asyncio.Event()
    calls: list[str] = []

    async def fake_answer(
        _profile: ModelProfile,
        *,
        session_id: str,
        session_dir: Path | None,
        question: str,
        context: str,
        reminders: Sequence[str] = (),
        thread_history: Sequence[SideQuestionEntry] = (),
    ) -> str:
        calls.append(question)
        if question == "First?":
            r1_entered.set()
            await r1_release.wait()
            return "First answer."
        if question == "Second?" and failure_mode == "model_error":
            raise RuntimeError("transient network failure")
        return f"Answer to {question}"

    original_check = side_questions.check_operation

    async def fake_check(
        manager: object, event: object, operation: object, payload_factory: object, **kwargs: object
    ) -> HookDecision:
        if failure_mode == "hook_blocked" and getattr(operation, "input_text", "") == "Second?":
            return HookDecision(blocked=True, block_reason="secret token detected")
        return await original_check(manager, event, operation, payload_factory, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(side_questions, "answer_side_question", fake_answer)
    monkeypatch.setattr(side_questions, "check_operation", fake_check)

    async with running_session(agent_engine, tmp_path, monkeypatch, size=(120, 40)) as session:
        panel = session.main.query_one(BtwPanel)
        controller = session.main._btw
        composer = panel.query_one(BtwFollowUpInput)
        queued = panel.query_one("#btw-queued", Static)
        error = panel.query_one("#btw-error", Static)
        owner = session.engine._side_questions

        session.chat.load_text("/btw First?")
        session.bar.submit_input()
        await wait_for(r1_entered.is_set, pilot=session.pilot, description="first round reaches model")

        composer.load_text("Second?")
        await _submit_follow_up(session, composer)
        await wait_for(lambda: bool(controller._pending_id) and queued.display, pilot=session.pilot)

        r1_release.set()
        await wait_for(
            lambda: error.display and not panel.running and not controller.busy and not queued.display,
            pilot=session.pilot,
            description="queued follow-up failure lands and clears queue state",
        )
        await asyncio.gather(*tuple(owner._run_tasks | owner._commit_tasks.keys()))

        expected_error = "secret token detected" if failure_mode == "hook_blocked" else "could not finish"
        assert expected_error in str(error.content)
        assert [message.text for message in panel.query(BtwQuestion)] == ["First?", "Second?"]

        # Failed queued round must not be saved to disk.
        directory = JsonFileStateStore(tmp_path / "sessions").session_dir(session.session_id())
        saved = load_side_questions(directory, session.session_id())
        assert [entry.question for entry in saved] == ["First?"]

        # Subsequent follow-up and main-bar /btw work again without BTW_BUSY, and the failed round is cleared on submit.
        composer.load_text("Third?")
        await _submit_follow_up(session, composer)
        await wait_for(
            lambda: not panel.running and shown_answer(panel) == "Answer to Third?",
            pilot=session.pilot,
            description="subsequent follow-up succeeds after queued failure",
        )
        await asyncio.gather(*tuple(owner._run_tasks | owner._commit_tasks.keys()))
        assert not controller.busy
        assert "Third?" in calls
        assert [message.text for message in panel.query(BtwQuestion) if not message._pruning] == ["First?", "Third?"]
        saved_after = load_side_questions(directory, session.session_id())
        assert [entry.question for entry in saved_after] == ["First?", "Third?"]


async def test_closing_card_with_queued_follow_up_never_runs_hook_or_saves(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """T2.8: closing the card while a follow-up is queued cancels both rounds without running the queued one."""
    r1_entered = asyncio.Event()
    r1_release = asyncio.Event()
    hook_inputs: list[str] = []
    model_calls: list[str] = []

    async def fake_answer(
        _profile: ModelProfile,
        *,
        session_id: str,
        session_dir: Path | None,
        question: str,
        context: str,
        reminders: Sequence[str] = (),
        thread_history: Sequence[SideQuestionEntry] = (),
    ) -> str:
        model_calls.append(question)
        if question == "First?":
            r1_entered.set()
            await r1_release.wait()
        return f"Answer to {question}"

    original_check = side_questions.check_operation

    async def spy_check(
        manager: object, event: object, operation: object, payload_factory: object, **kwargs: object
    ) -> object:
        hook_inputs.append(str(getattr(operation, "input_text", "")))
        return await original_check(manager, event, operation, payload_factory, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(side_questions, "answer_side_question", fake_answer)
    monkeypatch.setattr(side_questions, "check_operation", spy_check)

    async with running_session(agent_engine, tmp_path, monkeypatch, size=(120, 40)) as session:
        panel = session.main.query_one(BtwPanel)
        controller = session.main._btw
        composer = panel.query_one(BtwFollowUpInput)
        owner = session.engine._side_questions

        session.chat.load_text("/btw First?")
        session.bar.submit_input()
        await wait_for(r1_entered.is_set, pilot=session.pilot)

        composer.load_text("Queued?")
        await _submit_follow_up(session, composer)
        await wait_for(lambda: bool(controller._pending_id), pilot=session.pilot)

        await click_when_settled(session.pilot, "#btw-close")
        await wait_for(
            lambda: not panel.display and not controller.busy and owner._active is None and owner._pending is None,
            pilot=session.pilot,
            description="both running and queued side questions cancel cleanly",
        )
        await asyncio.gather(*tuple(owner._run_tasks | owner._commit_tasks.keys()), return_exceptions=True)

        assert "Queued?" not in hook_inputs
        assert "Queued?" not in model_calls
        directory = JsonFileStateStore(tmp_path / "sessions").session_dir(session.session_id())
        assert not (directory / BTW_FILE_NAME).exists()

        # The session can immediately ask a new /btw without hitting BTW_BUSY.
        session.chat.load_text("/btw Fresh?")
        session.bar.submit_input()
        await wait_for(
            lambda: not panel.running and shown_answer(panel) == "Answer to Fresh?",
            pilot=session.pilot,
            description="new /btw succeeds immediately after closing queued card",
        )


@pytest.mark.parametrize("cancel_action", ["close_button", "main_bar_escape"])
async def test_dequeued_follow_up_cancels_on_close_or_main_bar_escape(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, cancel_action: str
) -> None:
    """T2.9: once a queued follow-up dequeues and runs, closing or pressing Esc in main bar cancels it cleanly."""
    r1_entered = asyncio.Event()
    r1_release = asyncio.Event()
    r2_entered = asyncio.Event()
    r2_release = asyncio.Event()
    r2_cancelled = asyncio.Event()

    async def fake_answer(
        _profile: ModelProfile,
        *,
        session_id: str,
        session_dir: Path | None,
        question: str,
        context: str,
        reminders: Sequence[str] = (),
        thread_history: Sequence[SideQuestionEntry] = (),
    ) -> str:
        if question == "First?":
            r1_entered.set()
            await r1_release.wait()
            return "First answer."
        if question == "Second?":
            r2_entered.set()
            try:
                await r2_release.wait()
            except asyncio.CancelledError:
                r2_cancelled.set()
                raise
            return "Second answer."
        return f"Answer to {question}"

    monkeypatch.setattr(side_questions, "answer_side_question", fake_answer)

    async with running_session(agent_engine, tmp_path, monkeypatch, size=(120, 40)) as session:
        panel = session.main.query_one(BtwPanel)
        controller = session.main._btw
        composer = panel.query_one(BtwFollowUpInput)
        owner = session.engine._side_questions

        session.chat.load_text("/btw First?")
        session.bar.submit_input()
        await wait_for(r1_entered.is_set, pilot=session.pilot)

        composer.load_text("Second?")
        await _submit_follow_up(session, composer)
        await wait_for(lambda: bool(controller._pending_id), pilot=session.pilot)
        assert composer.text == "Second?"
        assert composer.read_only is True
        assert composer.has_class("-locked")

        r1_release.set()
        await wait_for(
            lambda: r2_entered.is_set() and panel.running and not controller._pending_id,
            pilot=session.pilot,
            description="dequeued follow-up is running on both engine and card",
        )
        assert composer.text == ""
        assert composer.read_only is False
        assert not composer.has_class("-locked")

        if cancel_action == "close_button":
            await click_when_settled(session.pilot, "#btw-close")
        else:
            session.bar.focus_input()
            await session.pilot.press("escape")
            await wait_for(
                lambda: r2_cancelled.is_set() and panel.display and not panel.running,
                pilot=session.pilot,
                description="main-bar Esc interrupts the dequeued follow-up",
            )
            await session.pilot.press("escape")

        await wait_for(
            lambda: (
                r2_cancelled.is_set()
                and not panel.display
                and not controller.busy
                and owner._active is None
                and owner._pending is None
            ),
            pilot=session.pilot,
            description="dequeued follow-up cancels and leaves session unblocked",
        )
        await asyncio.gather(*tuple(owner._run_tasks | owner._commit_tasks.keys()), return_exceptions=True)

        directory = JsonFileStateStore(tmp_path / "sessions").session_dir(session.session_id())
        saved = load_side_questions(directory, session.session_id())
        assert [entry.question for entry in saved] == ["First?"]

        session.chat.load_text("/btw Fresh?")
        session.bar.submit_input()
        await wait_for(
            lambda: not panel.running and shown_answer(panel) == "Answer to Fresh?",
            pilot=session.pilot,
            description="session accepts new /btw after cancelling dequeued follow-up",
        )


async def test_draft_persists_across_close_reopen_and_clears_after_submit_in_real_session(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """T4.6: real /btw flow preserves draft across close/reopen and never resurrects it after submit."""
    side = SideAnswer()
    side.release.set()
    monkeypatch.setattr(side_questions, "answer_side_question", side)

    async with running_session(agent_engine, tmp_path, monkeypatch, size=(120, 40)) as session:
        panel = session.main.query_one(BtwPanel)
        composer = panel.query_one(BtwFollowUpInput)
        counter = panel.query_one("#btw-position", Static)
        owner = session.engine._side_questions

        for index, question in enumerate(("Thread A?", "Thread B?"), 1):
            side.answer = f"Answer {index}."
            session.chat.load_text(f"/btw {question}")
            session.bar.submit_input()
            await wait_for(lambda index=index: str(counter.content) == f"{index}/{index}", pilot=session.pilot)
            await asyncio.gather(*tuple(owner._run_tasks | owner._commit_tasks.keys()))

        composer.load_text("draft on B")
        await click_when_settled(session.pilot, "#btw-close")
        await wait_for(lambda: not panel.display, pilot=session.pilot)

        # Reopening via /btw restores thread B's draft.
        session.chat.load_text("/btw")
        session.bar.submit_input()
        await wait_for(lambda: panel.display and str(counter.content) == "2/2", pilot=session.pilot)
        assert composer.text == "draft on B"

        # Submitting clears both composer and cache; navigating away and back does not resurrect it.
        side.answer = "Follow-up B."
        await _submit_follow_up(session, composer)
        await wait_for(
            lambda: not panel.running and shown_answer(panel) == "Follow-up B.",
            pilot=session.pilot,
        )
        await asyncio.gather(*tuple(owner._run_tasks | owner._commit_tasks.keys()))

        await click_when_settled(session.pilot, "#btw-previous")
        await wait_for(lambda: str(counter.content) == "1/2", pilot=session.pilot)
        await click_when_settled(session.pilot, "#btw-next")
        await wait_for(lambda: str(counter.content) == "2/2", pilot=session.pilot)
        assert composer.text == ""


async def test_queued_follow_up_on_older_thread_keeps_pager_locked_and_on_thread(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """T5.2: chained follow-ups on an older thread keep pager buttons locked throughout and finish on 1/2."""
    r1_entered = asyncio.Event()
    r1_release = asyncio.Event()
    r2_entered = asyncio.Event()
    r2_release = asyncio.Event()

    async def fake_answer(
        _profile: ModelProfile,
        *,
        session_id: str,
        session_dir: Path | None,
        question: str,
        context: str,
        reminders: Sequence[str] = (),
        thread_history: Sequence[SideQuestionEntry] = (),
    ) -> str:
        if question == "Follow A1?":
            r1_entered.set()
            await r1_release.wait()
            return "Answer A1."
        if question == "Follow A2?":
            r2_entered.set()
            await r2_release.wait()
            return "Answer A2."
        return f"Answer to {question}"

    monkeypatch.setattr(side_questions, "answer_side_question", fake_answer)

    async with running_session(agent_engine, tmp_path, monkeypatch, size=(120, 40)) as session:
        panel = session.main.query_one(BtwPanel)
        controller = session.main._btw
        composer = panel.query_one(BtwFollowUpInput)
        counter = panel.query_one("#btw-position", Static)
        prev_btn = panel.query_one("#btw-previous", Button)
        next_btn = panel.query_one("#btw-next", Button)
        owner = session.engine._side_questions

        for index, question in enumerate(("Thread A?", "Thread B?"), 1):
            session.chat.load_text(f"/btw {question}")
            session.bar.submit_input()
            await wait_for(lambda index=index: str(counter.content) == f"{index}/{index}", pilot=session.pilot)
            await asyncio.gather(*tuple(owner._run_tasks | owner._commit_tasks.keys()))

        await click_when_settled(session.pilot, "#btw-previous")
        await wait_for(lambda: str(counter.content) == "1/2", pilot=session.pilot)
        thread_a_tooltip = counter.tooltip

        composer.load_text("Follow A1?")
        await _submit_follow_up(session, composer)
        await wait_for(r1_entered.is_set, pilot=session.pilot)
        assert prev_btn.disabled and next_btn.disabled

        composer.load_text("Follow A2?")
        await _submit_follow_up(session, composer)
        await wait_for(lambda: bool(controller._pending_id), pilot=session.pilot)

        r1_release.set()
        await wait_for(r2_entered.is_set, pilot=session.pilot)
        # While R2 runs, pager stays locked on thread A and navigation is ignored.
        assert prev_btn.disabled and next_btn.disabled
        await controller.navigate(1)
        assert str(counter.content) == "1/2"

        r2_release.set()
        await wait_for(
            lambda: not panel.running and not controller.busy and shown_answer(panel) == "Answer A2.",
            pilot=session.pilot,
        )
        await asyncio.gather(*tuple(owner._run_tasks | owner._commit_tasks.keys()))
        assert str(counter.content) == "1/2"
        assert counter.tooltip == thread_a_tooltip
        assert prev_btn.disabled is True
        assert next_btn.disabled is False
        assert [message.text for message in panel.query(BtwQuestion)] == ["Thread A?", "Follow A1?", "Follow A2?"]


async def test_follow_up_submitted_while_prior_answer_renders_keeps_thinking_in_real_session(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """T4: real-engine race where R2 is submitted after engine clears _active but while R1 parses markdown."""
    r1_parse_entered = asyncio.Event()
    r1_parse_release = asyncio.Event()
    r2_model_entered = asyncio.Event()
    r2_model_release = asyncio.Event()
    original_show_text = BtwAnswer.show_text

    async def gated_show_text(self: BtwAnswer, text: str) -> None:
        if text == "First answer.":
            r1_parse_entered.set()
            await r1_parse_release.wait()
        await original_show_text(self, text)

    async def fake_answer(
        _profile: ModelProfile,
        *,
        session_id: str,
        session_dir: Path | None,
        question: str,
        context: str,
        reminders: Sequence[str] = (),
        thread_history: Sequence[SideQuestionEntry] = (),
    ) -> str:
        if question == "First?":
            return "First answer."
        if question == "Follow up?":
            r2_model_entered.set()
            await r2_model_release.wait()
            return "Second answer."
        return f"Answer to {question}"

    monkeypatch.setattr(BtwAnswer, "show_text", gated_show_text)
    monkeypatch.setattr(side_questions, "answer_side_question", fake_answer)

    async with running_session(agent_engine, tmp_path, monkeypatch, size=(120, 40)) as session:
        panel = session.main.query_one(BtwPanel)
        controller = session.main._btw
        composer = panel.query_one(BtwFollowUpInput)
        thinking = panel.query_one(BtwThinking)
        input_row = panel.query_one(BtwInputRow)
        owner = session.engine._side_questions

        session.chat.load_text("/btw First?")
        session.bar.submit_input()
        await wait_for(
            lambda: r1_parse_entered.is_set() and owner._active is None,
            pilot=session.pilot,
            description="R1 finished on engine and paused during markdown render",
        )

        # Submit R2 in the exact window where engine is idle but R1's answer has not displayed yet.
        composer.load_text("Follow up?")
        await _submit_follow_up(session, composer)
        await wait_for(r2_model_entered.is_set, pilot=session.pilot, description="R2 admitted and running on engine")

        # Let R1 finish rendering while R2 is still running on the model.
        r1_parse_release.set()
        await wait_for(
            lambda: any(a.display and a.text == "First answer." for a in panel.query(BtwAnswer)),
            pilot=session.pilot,
            description="R1 answer displays",
        )
        await session.pilot.pause()

        # R2 must still show Thinking..., running=True, Stop button, and busy=True.
        assert thinking.display is True
        assert thinking._running is True
        assert panel.running is True
        assert controller.busy is True
        assert input_row._sending is True
        assert [message.text for message in panel.query(BtwQuestion)] == ["First?", "Follow up?"]

        # Release R2 and verify both rounds complete and persist.
        r2_model_release.set()
        await wait_for(
            lambda: not panel.running and not controller.busy and shown_answer(panel) == "Second answer.",
            pilot=session.pilot,
            description="R2 completes and renders",
        )
        await asyncio.gather(*tuple(owner._run_tasks | owner._commit_tasks.keys()))
        assert thinking.display is False
        assert input_row._sending is False
        directory = JsonFileStateStore(tmp_path / "sessions").session_dir(session.session_id())
        saved = load_side_questions(directory, session.session_id())
        assert [entry.question for entry in saved] == ["First?", "Follow up?"]


async def test_prior_round_finishing_does_not_drop_pending_queued_behind_next_round(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P2 E2E: R1's finally must not drop R3 queued behind R2 while R1 was still rendering its answer."""
    r1_parse_entered = asyncio.Event()
    r1_parse_release = asyncio.Event()
    r2_model_entered = asyncio.Event()
    r2_model_release = asyncio.Event()
    original_show_text = BtwAnswer.show_text

    async def gated_show_text(self: BtwAnswer, text: str) -> None:
        if text == "First answer.":
            r1_parse_entered.set()
            await r1_parse_release.wait()
        await original_show_text(self, text)

    async def fake_answer(
        _profile: ModelProfile,
        *,
        session_id: str,
        session_dir: Path | None,
        question: str,
        context: str,
        reminders: Sequence[str] = (),
        thread_history: Sequence[SideQuestionEntry] = (),
    ) -> str:
        if question == "First?":
            return "First answer."
        if question == "Second?":
            r2_model_entered.set()
            await r2_model_release.wait()
            return "Second answer."
        if question == "Third?":
            return "Third answer."
        return f"Answer to {question}"

    monkeypatch.setattr(BtwAnswer, "show_text", gated_show_text)
    monkeypatch.setattr(side_questions, "answer_side_question", fake_answer)

    async with running_session(agent_engine, tmp_path, monkeypatch, size=(120, 40)) as session:
        panel = session.main.query_one(BtwPanel)
        controller = session.main._btw
        composer = panel.query_one(BtwFollowUpInput)
        queued = panel.query_one("#btw-queued", Static)
        owner = session.engine._side_questions

        session.chat.load_text("/btw First?")
        session.bar.submit_input()
        await wait_for(
            lambda: r1_parse_entered.is_set() and owner._active is None,
            pilot=session.pilot,
            description="R1 finished on engine and paused during markdown render",
        )

        # Start R2 while R1 is still awaiting finish/history work, then queue R3 behind R2.
        composer.load_text("Second?")
        await _submit_follow_up(session, composer)
        await wait_for(r2_model_entered.is_set, pilot=session.pilot, description="R2 active on engine")

        composer.load_text("Third?")
        await _submit_follow_up(session, composer)
        await wait_for(
            lambda: bool(controller._pending_id) and owner._pending is not None and queued.display,
            pilot=session.pilot,
            description="R3 queued behind R2",
        )

        # Release R1 so R1 exits on_finished() and executes its finally -> _dequeue_pending().
        r1_parse_release.set()
        await wait_for(
            lambda: (
                any(a.display and a.text == "First answer." for a in panel.query(BtwAnswer))
                and len(owner._run_tasks) == 1
            ),
            pilot=session.pilot,
            description="R1 task finished while R2 remains active",
        )
        await session.pilot.pause()

        # R3 must remain queued on both engine and card (never dropped back to draft).
        assert owner._pending is not None
        assert bool(controller._pending_id)
        assert queued.display is True
        assert composer.text == "Third?"
        assert composer.read_only is True

        # Releasing R2 automatically dequeues and completes R3.
        r2_model_release.set()
        await wait_for(
            lambda: not panel.running and not controller.busy and shown_answer(panel) == "Third answer.",
            pilot=session.pilot,
            description="R3 dequeues after R2 and completes",
        )
        await asyncio.gather(*tuple(owner._run_tasks | owner._commit_tasks.keys()))
        assert [message.text for message in panel.query(BtwQuestion)] == ["First?", "Second?", "Third?"]
        directory = JsonFileStateStore(tmp_path / "sessions").session_dir(session.session_id())
        saved = load_side_questions(directory, session.session_id())
        assert [entry.question for entry in saved] == ["First?", "Second?", "Third?"]


async def test_batched_enter_events_only_run_one_follow_up_in_real_session(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P3 E2E: two Enter events in the same batch produce one model call and one saved follow-up."""
    r2_entered = asyncio.Event()
    r2_release = asyncio.Event()
    calls: list[str] = []

    async def fake_answer(
        _profile: ModelProfile,
        *,
        session_id: str,
        session_dir: Path | None,
        question: str,
        context: str,
        reminders: Sequence[str] = (),
        thread_history: Sequence[SideQuestionEntry] = (),
    ) -> str:
        calls.append(question)
        if question == "Follow up?":
            r2_entered.set()
            await r2_release.wait()
            return "Follow-up answer."
        return "First answer."

    monkeypatch.setattr(side_questions, "answer_side_question", fake_answer)

    async with running_session(agent_engine, tmp_path, monkeypatch, size=(120, 40)) as session:
        panel = session.main.query_one(BtwPanel)
        controller = session.main._btw
        composer = panel.query_one(BtwFollowUpInput)
        owner = session.engine._side_questions

        session.chat.load_text("/btw First?")
        session.bar.submit_input()
        await wait_for(
            lambda: not panel.running and shown_answer(panel) == "First answer.",
            pilot=session.pilot,
        )
        await asyncio.gather(*tuple(owner._run_tasks | owner._commit_tasks.keys()))

        composer.focus()
        composer.load_text("Follow up?")
        composer.post_message(events.Key("enter", "\r"))
        composer.post_message(events.Key("enter", "\r"))
        await wait_for(r2_entered.is_set, pilot=session.pilot)
        await session.pilot.pause()

        # Second batched Enter must not have queued a duplicate follow-up.
        assert owner._pending is None
        assert not controller._pending_id

        r2_release.set()
        await wait_for(
            lambda: not panel.running and not controller.busy and shown_answer(panel) == "Follow-up answer.",
            pilot=session.pilot,
        )
        await asyncio.gather(*tuple(owner._run_tasks | owner._commit_tasks.keys()))
        assert calls == ["First?", "Follow up?"]
        directory = JsonFileStateStore(tmp_path / "sessions").session_dir(session.session_id())
        saved = load_side_questions(directory, session.session_id())
        assert [entry.question for entry in saved] == ["First?", "Follow up?"]


async def test_interrupted_first_question_cleans_up_on_resubmit_and_matches_persisted_history(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Stopping a side question keeps it visible while typing, then clears it on resubmit to match persisted history."""
    first_entered = asyncio.Event()
    first_release = asyncio.Event()
    call_count = 0

    async def fake_answer(
        _profile: ModelProfile,
        *,
        session_id: str,
        session_dir: Path | None,
        question: str,
        context: str,
        reminders: Sequence[str] = (),
        thread_history: Sequence[SideQuestionEntry] = (),
    ) -> str:
        nonlocal call_count
        call_count += 1
        if call_count == 1:
            first_entered.set()
            await first_release.wait()
        assert thread_history == ()
        return "428 test files."

    monkeypatch.setattr(side_questions, "answer_side_question", fake_answer)

    async with running_session(agent_engine, tmp_path, monkeypatch, size=(120, 40)) as session:
        panel = session.main.query_one(BtwPanel)
        composer = panel.query_one(BtwFollowUpInput)
        error = panel.query_one("#btw-error", Static)
        owner = session.engine._side_questions

        session.chat.load_text("/btw 测试有多少?")
        session.bar.submit_input()
        await wait_for(first_entered.is_set, pilot=session.pilot, description="first round reaches model")

        await click_when_settled(session.pilot, "#btw-follow-up-send")
        await wait_for(
            lambda: not panel.running and panel.display and error.display,
            pilot=session.pilot,
            description="Stop button interrupts the running round",
        )
        assert [message.text for message in panel.query(BtwQuestion) if not message._pruning] == ["测试有多少?"]

        # Typing a replacement keeps the interrupted question visible until submission.
        composer.load_text("测试有多少?")
        await session.pilot.pause()
        assert [message.text for message in panel.query(BtwQuestion) if not message._pruning] == ["测试有多少?"]

        composer.focus()
        await session.pilot.press("enter")
        await wait_for(
            lambda: not panel.running and shown_answer(panel) == "428 test files.",
            pilot=session.pilot,
            description="resubmitted question completes",
        )
        await asyncio.gather(*tuple(owner._run_tasks | owner._commit_tasks.keys()))

        assert [message.text for message in panel.query(BtwQuestion) if not message._pruning] == ["测试有多少?"]
        assert [message.text for message in panel.query(BtwAnswer) if not message._pruning and message.display] == [
            "428 test files."
        ]
        directory = JsonFileStateStore(tmp_path / "sessions").session_dir(session.session_id())
        saved = load_side_questions(directory, session.session_id())
        assert [(entry.question, entry.answer) for entry in saved] == [("测试有多少?", "428 test files.")]


@pytest.mark.parametrize("failure_mode", ["model_error", "hook_blocked"])
async def test_failed_active_round_returns_queued_follow_up_to_composer_and_cleans_on_resubmit(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, failure_mode: str
) -> None:
    """When the running round fails, a queued follow-up returns editable to the composer instead of auto-running;
    submitting it clears the failed question so UI and persisted history stay aligned."""
    r1_entered = asyncio.Event()
    r1_release = asyncio.Event()
    model_calls: list[str] = []

    async def fake_answer(
        _profile: ModelProfile,
        *,
        session_id: str,
        session_dir: Path | None,
        question: str,
        context: str,
        reminders: Sequence[str] = (),
        thread_history: Sequence[SideQuestionEntry] = (),
    ) -> str:
        model_calls.append(question)
        if question == "Broken?":
            r1_entered.set()
            await r1_release.wait()
            raise RuntimeError("transient provider outage")
        return f"Answer to {question}"

    original_check = side_questions.check_operation

    async def fake_check(
        manager: object, event: object, operation: object, payload_factory: object, **kwargs: object
    ) -> HookDecision:
        if failure_mode == "hook_blocked" and getattr(operation, "input_text", "") == "Broken?":
            r1_entered.set()
            await r1_release.wait()
            return HookDecision(blocked=True, block_reason="secret token detected")
        return await original_check(manager, event, operation, payload_factory, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(side_questions, "answer_side_question", fake_answer)
    monkeypatch.setattr(side_questions, "check_operation", fake_check)

    async with running_session(agent_engine, tmp_path, monkeypatch, size=(120, 40)) as session:
        panel = session.main.query_one(BtwPanel)
        controller = session.main._btw
        composer = panel.query_one(BtwFollowUpInput)
        queued = panel.query_one("#btw-queued", Static)
        error = panel.query_one("#btw-error", Static)
        owner = session.engine._side_questions

        # Establish one completed turn first, then start a failing follow-up with a queued follow-up behind it.
        session.chat.load_text("/btw Seed?")
        session.bar.submit_input()
        await wait_for(
            lambda: not panel.running and shown_answer(panel) == "Answer to Seed?",
            pilot=session.pilot,
        )
        await asyncio.gather(*tuple(owner._run_tasks | owner._commit_tasks.keys()))

        composer.focus()
        composer.load_text("Broken?")
        await session.pilot.press("enter")
        await wait_for(r1_entered.is_set, pilot=session.pilot, description="failing round entered")

        assert panel.insert_quote("Seed?") == "[Quote #1]"
        await session.pilot.press(*"follow up")
        await session.pilot.press("enter")
        await wait_for(
            lambda: bool(controller._pending_id) and queued.display and composer.read_only,
            pilot=session.pilot,
            description="follow-up queued behind failing round",
        )

        # Let the active round fail: the queued follow-up must return editable to the composer without running.
        r1_release.set()
        await wait_for(
            lambda: (
                not panel.running
                and not controller.busy
                and error.display
                and not queued.display
                and not composer.read_only
            ),
            pilot=session.pilot,
            description="failed round leaves error visible and unlocks queued follow-up back into composer",
        )
        await asyncio.gather(*tuple(owner._run_tasks | owner._commit_tasks.keys()))

        expected_error = "secret token detected" if failure_mode == "hook_blocked" else "could not finish"
        assert expected_error in str(error.content)
        assert composer.text == "[Quote #1] follow up"
        assert panel.draft().references.get("quote", 1) is not None
        assert [message.text for message in panel.query(BtwQuestion) if not message._pruning] == ["Seed?", "Broken?"]
        assert all("follow up" not in call for call in model_calls)

        # User reviews the failure, edits the returned draft, and submits manually -> Broken? is cleaned up.
        composer.focus()
        await session.pilot.press(*" edited")
        await session.pilot.press("enter")
        expected_sent = "> Seed?\n\n follow up edited"
        await wait_for(
            lambda: not panel.running and shown_answer(panel) == f"Answer to {expected_sent}",
            pilot=session.pilot,
            description="manually submitted follow-up completes after cleaning failed round",
        )
        await asyncio.gather(*tuple(owner._run_tasks | owner._commit_tasks.keys()))

        assert [message.text for message in panel.query(BtwQuestion) if not message._pruning] == [
            "Seed?",
            expected_sent,
        ]
        directory = JsonFileStateStore(tmp_path / "sessions").session_dir(session.session_id())
        saved = load_side_questions(directory, session.session_id())
        assert [entry.question for entry in saved] == ["Seed?", expected_sent]


async def test_cancelled_round_slow_cleanup_during_next_round_render_keeps_queued_follow_up(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """E2E regression: R1 finishing cancellation cleanup while R2 parses its answer must not drop R3 queued behind R2."""
    r1_entered = asyncio.Event()
    r1_cleanup_entered = asyncio.Event()
    r1_cleanup_release = asyncio.Event()
    r2_entered = asyncio.Event()
    r2_release = asyncio.Event()
    r2_parse_entered = asyncio.Event()
    r2_parse_release = asyncio.Event()
    original_show_text = BtwAnswer.show_text

    async def gated_show_text(self: BtwAnswer, text: str) -> None:
        if text == "Second answer.":
            r2_parse_entered.set()
            await r2_parse_release.wait()
        await original_show_text(self, text)

    async def fake_answer(
        _profile: ModelProfile,
        *,
        session_id: str,
        session_dir: Path | None,
        question: str,
        context: str,
        reminders: Sequence[str] = (),
        thread_history: Sequence[SideQuestionEntry] = (),
    ) -> str:
        if question == "First?":
            r1_entered.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                r1_cleanup_entered.set()
                await r1_cleanup_release.wait()
                raise
        if question == "Second?":
            r2_entered.set()
            await r2_release.wait()
            return "Second answer."
        return f"Answer to {question}"

    monkeypatch.setattr(BtwAnswer, "show_text", gated_show_text)
    monkeypatch.setattr(side_questions, "answer_side_question", fake_answer)

    async with running_session(agent_engine, tmp_path, monkeypatch, size=(120, 40)) as session:
        panel = session.main.query_one(BtwPanel)
        controller = session.main._btw
        composer = panel.query_one(BtwFollowUpInput)
        queued = panel.query_one("#btw-queued", Static)
        owner = session.engine._side_questions

        try:
            session.chat.load_text("/btw First?")
            session.bar.submit_input()
            await wait_for(r1_entered.is_set, pilot=session.pilot, description="R1 reached model call")
            r1_task = next(iter(owner._run_tasks))

            # Interrupt R1 so it pauses inside async cancellation cleanup (e.g. client.aclose()).
            await click_when_settled(session.pilot, "#btw-follow-up-send")
            await wait_for(
                lambda: r1_cleanup_entered.is_set() and not panel.running and owner._active is None,
                pilot=session.pilot,
                description="R1 interrupted and paused in async cleanup",
            )

            # Resubmit R2 and queue R3 behind R2.
            composer.focus()
            composer.load_text("Second?")
            await session.pilot.press("enter")
            await wait_for(r2_entered.is_set, pilot=session.pilot, description="R2 active on engine")

            composer.load_text("Third?")
            await session.pilot.press("enter")
            await wait_for(
                lambda: bool(controller._pending_id) and owner._pending is not None and queued.display,
                pilot=session.pilot,
                description="R3 queued behind R2",
            )

            # Let R2 succeed and pause inside markdown rendering (owner._active is now None, R3 is pending).
            r2_release.set()
            await wait_for(
                lambda: r2_parse_entered.is_set() and owner._active is None,
                pilot=session.pilot,
                description="R2 cleared _active and entered markdown rendering",
            )

            # Now finish R1's cancellation cleanup inside R2's render window.
            r1_cleanup_release.set()
            await wait_for(r1_task.done, pilot=session.pilot, description="R1 cleanup task finished")
            await session.pilot.pause()

            # R3 must remain queued on both engine and UI, never dropped back to draft.
            assert owner._pending is not None
            assert bool(controller._pending_id)
            assert queued.display is True
            assert composer.read_only is True
            assert composer.text == "Third?"

            # Finishing R2's markdown render dequeues and completes R3 cleanly.
            r2_parse_release.set()
            await wait_for(
                lambda: not panel.running and not controller.busy and shown_answer(panel) == "Answer to Third?",
                pilot=session.pilot,
                description="R3 dequeued after R2 and completed",
            )
            await asyncio.gather(*tuple(owner._run_tasks | owner._commit_tasks.keys()))
            assert [message.text for message in panel.query(BtwQuestion) if not message._pruning] == [
                "Second?",
                "Third?",
            ]
            directory = JsonFileStateStore(tmp_path / "sessions").session_dir(session.session_id())
            saved = load_side_questions(directory, session.session_id())
            assert [entry.question for entry in saved] == ["Second?", "Third?"]
        finally:
            r1_cleanup_release.set()
            r2_release.set()
            r2_parse_release.set()
            await asyncio.gather(*tuple(owner._run_tasks | owner._commit_tasks.keys()), return_exceptions=True)


async def test_dequeued_follow_up_scrolls_card_to_bottom_after_long_first_answer(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """When Q1 completes with a long answer and queued Q2 starts (hiding #btw-queued),
    the card must automatically scroll to bring Q2 and Thinking... into view at the bottom."""
    r1_entered = asyncio.Event()
    r1_release = asyncio.Event()
    r2_entered = asyncio.Event()
    r2_release = asyncio.Event()
    long_answer = "\n\n".join(
        f"Paragraph {index}: detailed explanation for the first side question." for index in range(25)
    )

    async def fake_answer(
        _profile: ModelProfile,
        *,
        session_id: str,
        session_dir: Path | None,
        question: str,
        context: str,
        reminders: Sequence[str] = (),
        thread_history: Sequence[SideQuestionEntry] = (),
    ) -> str:
        if question == "First?":
            r1_entered.set()
            await r1_release.wait()
            return long_answer
        if question == "Queued second?":
            r2_entered.set()
            await r2_release.wait()
            return "Second answer."
        return f"Answer to {question}"

    monkeypatch.setattr(side_questions, "answer_side_question", fake_answer)

    async with running_session(agent_engine, tmp_path, monkeypatch, size=(100, 32)) as session:
        panel = session.main.query_one(BtwPanel)
        controller = session.main._btw
        composer = panel.query_one(BtwFollowUpInput)
        queued = panel.query_one("#btw-queued", Static)
        page = panel.query_one(BtwPage)
        thinking = panel.query_one(BtwThinking)
        owner = session.engine._side_questions

        try:
            session.chat.load_text("/btw First?")
            session.bar.submit_input()
            await wait_for(r1_entered.is_set, pilot=session.pilot, description="Q1 running")

            composer.focus()
            composer.load_text("Queued second?")
            await session.pilot.press("enter")
            await wait_for(
                lambda: bool(controller._pending_id) and queued.display,
                pilot=session.pilot,
                description="Q2 queued behind Q1",
            )

            # Release Q1: A1 lands (long content) and Q2 immediately dequeues and starts running.
            r1_release.set()
            await wait_for(
                lambda: (
                    r2_entered.is_set()
                    and not queued.display
                    and thinking.display
                    and [m.text for m in panel.query(BtwQuestion) if not m._pruning] == ["First?", "Queued second?"]
                ),
                pilot=session.pilot,
                description="Q2 dequeued and mounted after Q1 completed",
            )

            # The card must auto-scroll so both Q2 and Thinking... sit in view at the bottom of the page.
            await wait_for(
                lambda: (
                    page.max_scroll_y > 0
                    and page.scroll_y == page.max_scroll_y
                    and page.scroll_y
                    <= thinking.virtual_region.y
                    < page.scroll_y + page.scrollable_content_region.height
                ),
                pilot=session.pilot,
                description="card auto-scrolls to bottom to show dequeued Q2 and Thinking...",
            )
            q2_widget = [m for m in panel.query(BtwQuestion) if not m._pruning][-1]
            assert page.scroll_y <= q2_widget.virtual_region.y
            assert q2_widget.virtual_region.bottom <= page.scroll_y + page.scrollable_content_region.height
        finally:
            r1_release.set()
            r2_release.set()
            await asyncio.gather(*tuple(owner._run_tasks | owner._commit_tasks.keys()), return_exceptions=True)


async def test_bare_btw_is_no_op_when_card_shows_thread(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Entering bare /btw while the card already shows a thread leaves page, scroll, draft, DOM, and focus intact."""
    long_first = "\n\n".join(
        f"Paragraph {index}: detailed explanation for the first side question." for index in range(25)
    )

    async def fake_answer(
        _profile: ModelProfile,
        *,
        session_id: str,
        session_dir: Path | None,
        question: str,
        context: str,
        reminders: Sequence[str] = (),
        thread_history: Sequence[SideQuestionEntry] = (),
    ) -> str:
        return long_first if question == "First?" else f"Answer to {question}"

    monkeypatch.setattr(side_questions, "answer_side_question", fake_answer)

    async with running_session(agent_engine, tmp_path, monkeypatch, size=(100, 32)) as session:
        panel = session.main.query_one(BtwPanel)
        page = panel.query_one(BtwPage)
        composer = panel.query_one(BtwFollowUpInput)
        position = panel.query_one("#btw-position", Static)

        session.chat.load_text("/btw First?")
        session.bar.submit_input()
        await wait_for(
            lambda: not panel.running and str(position.content) == "1/1" and page.max_scroll_y > 0,
            pilot=session.pilot,
            description="first thread completed and scrollable",
        )

        session.chat.load_text("/btw Second?")
        session.bar.submit_input()
        await wait_for(
            lambda: not panel.running and str(position.content) == "2/2",
            pilot=session.pilot,
            description="second thread completed",
        )

        await click_when_settled(session.pilot, "#btw-previous")
        await wait_for(
            lambda: str(position.content) == "1/2" and page.max_scroll_y > 0,
            pilot=session.pilot,
            description="navigated back to first thread",
        )

        page.scroll_to(y=0, animate=False)
        await wait_for(lambda: page.scroll_y == 0, pilot=session.pilot, description="scrolled to top of first thread")
        composer.load_text("unsent follow-up")

        original_request_id = panel.request_id
        original_questions = [m for m in panel.query(BtwQuestion) if not m._pruning]
        original_answers = [m for m in panel.query(BtwAnswer) if not m._pruning]
        assert len(original_questions) == 1
        assert len(original_answers) == 1

        history_requests: list[SideQuestionHistoryRequested] = []

        async def record_history_request(event: SideQuestionHistoryRequested) -> None:
            history_requests.append(event)

        await session.bus.subscribe(SideQuestionHistoryRequested, record_history_request)
        session.chat.focus()
        await wait_for(lambda: session.chat.has_focus, pilot=session.pilot, description="main input focused")

        session.chat.load_text("/btw")
        session.bar.submit_input()
        await wait_for(lambda: session.chat.text == "", pilot=session.pilot, description="bare /btw consumed")
        await session.pilot.pause()

        assert history_requests == []
        assert panel.display
        assert panel.request_id == original_request_id
        assert str(position.content) == "1/2"
        assert [m for m in panel.query(BtwQuestion) if not m._pruning] == original_questions
        assert [m for m in panel.query(BtwAnswer) if not m._pruning] == original_answers
        assert page.scroll_y == 0
        assert composer.text == "unsent follow-up"
        assert session.chat.has_focus


async def test_bare_btw_is_no_op_when_card_shows_interrupted_first_question(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Entering bare /btw while an interrupted first question (0 saved entries) is open keeps the card intact."""
    entered = asyncio.Event()
    release = asyncio.Event()

    async def fake_answer(
        _profile: ModelProfile,
        *,
        session_id: str,
        session_dir: Path | None,
        question: str,
        context: str,
        reminders: Sequence[str] = (),
        thread_history: Sequence[SideQuestionEntry] = (),
    ) -> str:
        entered.set()
        await release.wait()
        return "unreachable"

    monkeypatch.setattr(side_questions, "answer_side_question", fake_answer)

    async with running_session(agent_engine, tmp_path, monkeypatch, size=(100, 32)) as session:
        panel = session.main.query_one(BtwPanel)
        error = panel.query_one("#btw-error", Static)
        owner = session.engine._side_questions
        try:
            session.chat.load_text("/btw Interrupted first?")
            session.bar.submit_input()
            await wait_for(entered.is_set, pilot=session.pilot, description="first question running")

            await click_when_settled(session.pilot, "#btw-follow-up-send")
            await wait_for(
                lambda: not panel.running and panel.display and error.display,
                pilot=session.pilot,
                description="first question interrupted on open card",
            )

            original_request_id = panel.request_id
            original_questions = [m for m in panel.query(BtwQuestion) if not m._pruning]
            assert len(original_questions) == 1

            history_requests: list[SideQuestionHistoryRequested] = []

            async def record_history_request(event: SideQuestionHistoryRequested) -> None:
                history_requests.append(event)

            await session.bus.subscribe(SideQuestionHistoryRequested, record_history_request)
            session.chat.load_text("/btw")
            session.bar.submit_input()
            await wait_for(lambda: session.chat.text == "", pilot=session.pilot, description="bare /btw consumed")
            await session.pilot.pause()

            assert history_requests == []
            assert panel.display
            assert panel.request_id == original_request_id
            assert error.display
            assert [m for m in panel.query(BtwQuestion) if not m._pruning] == original_questions
        finally:
            release.set()
            await asyncio.gather(*tuple(owner._run_tasks | owner._commit_tasks.keys()), return_exceptions=True)


async def test_bare_btw_retries_when_card_shows_history_read_failed_notice(
    agent_engine: AgentEngineFactory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """When the card is open only on a history-read-failed notice (no thread), bare /btw still retries loading."""
    side = SideAnswer(answer="Saved answer.")
    side.release.set()
    monkeypatch.setattr(side_questions, "answer_side_question", side)

    async with running_session(agent_engine, tmp_path, monkeypatch, size=(100, 32)) as session:
        panel = session.main.query_one(BtwPanel)
        error = panel.query_one("#btw-error", Static)
        owner = session.engine._side_questions

        session.chat.load_text("/btw Saved?")
        session.bar.submit_input()
        await wait_for(
            lambda: not panel.running and shown_answer(panel) == "Saved answer.",
            pilot=session.pilot,
            description="saved question completed",
        )
        await asyncio.gather(*tuple(owner._run_tasks | owner._commit_tasks.keys()))

        await click_when_settled(session.pilot, "#btw-close")
        await wait_for(lambda: not panel.display, pilot=session.pilot, description="card closed")

        # Simulate a cold read failure with no cached memory entries so the card opens on the notice page.
        owner._memory_entries = ()
        original_load = side_questions.load_side_questions

        def fail_load(directory: Path, session_id: str) -> tuple[SideQuestionEntry, ...]:
            raise OSError("disk read failed")

        monkeypatch.setattr(side_questions, "load_side_questions", fail_load)
        session.chat.load_text("/btw")
        session.bar.submit_input()
        await wait_for(
            lambda: panel.display and error.display and not panel.thread_id,
            pilot=session.pilot,
            description="history read failed notice shown",
        )

        # Once disk reading recovers, bare /btw from the notice card retries and loads the saved thread.
        monkeypatch.setattr(side_questions, "load_side_questions", original_load)
        session.chat.load_text("/btw")
        session.bar.submit_input()
        await wait_for(
            lambda: bool(panel.thread_id) and not error.display and shown_answer(panel) == "Saved answer.",
            pilot=session.pilot,
            description="bare /btw retried history load from notice card",
        )
