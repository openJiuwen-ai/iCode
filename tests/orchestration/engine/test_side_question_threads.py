# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Side question threads: admission split, the single pending slot, dequeue and cancellation."""

from __future__ import annotations

import asyncio
from contextlib import nullcontext
from types import SimpleNamespace
from typing import Any

import pytest

from chrys.foundation.events.types import (
    InvocationContentDelta,
    InvocationContentFinished,
    InvocationSideQuestionEnded,
    InvocationSideQuestionFailed,
    InvocationSideQuestionStarted,
    SideQuestionCancelled,
    SideQuestionRequested,
)
from chrys.foundation.models.history_markers import HistoryMarkerKind
from chrys.foundation.models.side_questions import SideQuestionPosition
from chrys.foundation.trajectory.metadata import ANALYTICS_ITEM_ID_KEY
from chrys.kernel import LoopRecorder, Message
from chrys.orchestration.engine import side_questions
from chrys.service.hooks.schema import HookDecision
from tests.support.waiting import wait_for


class _RecordingBus:
    def __init__(self) -> None:
        self.events: list[Any] = []

    async def publish(self, event: Any) -> None:
        self.events.append(event)


def _null_scope(*_args: Any, **_kwargs: Any) -> Any:
    return nullcontext()


class _Harness:
    """A SideQuestions wired to recording fakes; model answers gate on a controllable event."""

    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        self.bus = _RecordingBus()
        self.captured: list[dict[str, Any]] = []
        self.release = asyncio.Event()
        self.hold_first = False
        self.block_questions: set[str] = set()
        """Questions whose round a hook refuses: the check blocks them when they run."""
        self.history_messages: list[Any] = [Message("user", ["main before"])]
        self.history_state: dict[str, Any] = {
            "messages": self.history_messages,
            "compressed_msgs": [],
            "turn_counter": 0,
        }
        session = SimpleNamespace(
            session_id="s1",
            shutting_down=False,
            hook_manager=None,
            surface=None,
            agent_profile=None,
            workspace=None,
            runtime_meta=None,
            session_dir=None,
        )
        profile = SimpleNamespace(
            provider="openai",
            api_style="chat_completions",
            model_id="test-model",
            id="side",
            max_context_tokens=100_000,
            max_output_tokens=4_096,
        )
        loaded = SimpleNamespace(
            plugin_admission=None,
            bindings=SimpleNamespace(backend=SimpleNamespace(active_handle=None)),
            loop_recorder=LoopRecorder(),
        )
        current = SimpleNamespace(manifest=SimpleNamespace(active_profile=profile), loaded=loaded)
        current.require_loaded = lambda: loaded
        self.side = side_questions.SideQuestions(
            bus=self.bus,
            session=session,
            current=current,
            permits=SimpleNamespace(agent_loading=False),
            history=SimpleNamespace(messages=self.history_messages, state=self.history_state),
            recorder=SimpleNamespace(context=lambda: None),
            state_store=None,
            lease=SimpleNamespace(session_operations=False, workflow=None),
        )
        self.session = session
        self.permits = SimpleNamespace(agent_loading=False)
        self.side._permits = self.permits

        async def fake_check_operation(
            _manager: object, _event: object, operation: Any, _payload: Any, **_kwargs: Any
        ) -> HookDecision:
            if operation.input_text in self.block_questions:
                return HookDecision(blocked=True, block_reason="blocked by a test hook")
            # Mirror the real manager's _passed(): the operation only accepts a commit
            # once its current revision has been through a check.
            operation.mark_checked(operation.revision)
            return HookDecision()

        async def fake_answer(
            _profile: Any,
            *,
            session_id: str,
            session_dir: Any,
            question: str,
            context: str,
            reminders: Any = (),
            thread_history: Any = (),
        ) -> str:
            self.captured.append(
                {
                    "question": question,
                    "context": context,
                    "thread_history": tuple(thread_history),
                    "session_id": session_id,
                }
            )
            if self.hold_first and len(self.captured) == 1:
                self.hold_first = False
                await self.release.wait()
            return f"answer to {question}"

        monkeypatch.setattr(side_questions, "check_operation", fake_check_operation)
        monkeypatch.setattr(side_questions, "answer_side_question", fake_answer)
        # The real recorder's trajectory context never is None; the fake recorder's is,
        # and the scope only needs to exist for the call's duration here.
        monkeypatch.setattr(side_questions, "side_call_scope", _null_scope)

    async def submit(self, request_id: str, question: str, *, thread_id: str = "") -> SideQuestionRequested:
        event = SideQuestionRequested(session_id="s1", request_id=request_id, question=question, thread_id=thread_id)
        await self.side.request(event)
        return event

    async def cancel(self, request_id: str) -> None:
        await self.side.cancel(SideQuestionCancelled(session_id="s1", request_id=request_id))

    async def settle(self) -> None:
        await wait_for(
            lambda: not self.side._run_tasks and self.side._active is None and self.side._pending is None,
            description="side questions settle",
        )

    async def wait_running(self) -> None:
        """Prove the held round is in flight: its model call started and is parked."""
        await wait_for(lambda: len(self.captured) == 1, description="running round reaches its model call")

    def ended_for(self, request_id: str) -> bool:
        return any(
            isinstance(event, InvocationSideQuestionEnded) and event.origin.invocation_id == request_id
            for event in self.bus.events
        )


async def test_follow_up_runs_immediately_with_the_thread_history_in_memory(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    harness = _Harness(monkeypatch)
    await harness.submit("q1", "What language?")
    await harness.settle()
    await harness.submit("q2", "Why that one?", thread_id="q1")
    await harness.settle()

    (first, second) = harness.captured
    assert first["thread_history"] == ()
    assert [entry.question for entry in second["thread_history"]] == ["What language?"]
    entries = harness.side._memory_entries
    assert [(entry.question, entry.thread_id) for entry in entries] == [
        ("What language?", "q1"),
        ("Why that one?", "q1"),
    ]


async def test_running_round_queues_a_follow_up_without_capturing(monkeypatch: pytest.MonkeyPatch) -> None:
    harness = _Harness(monkeypatch)
    harness.hold_first = True
    await harness.submit("q1", "What language?")
    await harness.wait_running()
    receipt = await harness.submit("q2", "Why that one?", thread_id="q1")

    # The queue receipt: admitted into the single slot, not running yet.
    assert receipt.accepted is True
    assert receipt.queued is True
    assert harness.side._pending is not None
    assert harness.side._pending.question == "Why that one?"
    assert len(harness.captured) == 1  # zero model calls beyond the running round
    assert harness.side.blocks_takeover is True  # a queued round blocks session takeover

    # Dequeue: the pending round runs only after the running one settles, captures context and
    # position at its own run start (the history moved on), and sees the just-finished turn.
    assert harness.side._pending.position is None
    harness.history_messages.extend(
        [
            Message("assistant", ["first done"], additional_properties={ANALYTICS_ITEM_ID_KEY: "a" * 32}),
            Message("assistant", [], additional_properties={HistoryMarkerKind.KEY: HistoryMarkerKind.TURN, "_turn": 1}),
            Message("user", ["main after"], additional_properties={ANALYTICS_ITEM_ID_KEY: "b" * 32}),
        ]
    )
    harness.history_state["turn_counter"] = 1
    harness.release.set()
    await harness.settle()
    (first, second) = harness.captured
    assert "main before" in first["context"]
    assert "main after" in second["context"]
    assert [entry.question for entry in second["thread_history"]] == ["What language?"]
    assert harness.side._pending is None
    entries = harness.side._memory_entries
    assert [(entry.question, entry.thread_id) for entry in entries] == [
        ("What language?", "q1"),
        ("Why that one?", "q1"),
    ]
    assert entries[0].position == SideQuestionPosition(1, True, last_item_id=None)
    assert entries[1].position == SideQuestionPosition(2, True, last_item_id="b" * 32)
    # The queued round's created_at is its submit moment, not its dequeue moment.
    assert entries[1].created_at == receipt.timestamp.isoformat()


async def test_a_new_thread_from_the_main_bar_never_queues_behind_a_running_round(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    harness = _Harness(monkeypatch)
    harness.hold_first = True
    await harness.submit("q1", "What language?")
    receipt = await harness.submit("q3", "Brand new question")

    assert receipt.accepted is False
    assert receipt.queued is False
    assert harness.side._pending is None

    harness.release.set()
    await harness.settle()
    assert len(harness.captured) == 1


async def test_unknown_thread_ids_are_rejected_without_implicit_creation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    harness = _Harness(monkeypatch)
    receipt = await harness.submit("q9", "Follow up on what?", thread_id="no-such-thread")
    assert receipt.accepted is False
    assert harness.side._pending is None
    assert harness.side._active is None
    assert harness.captured == []


async def test_cancelling_the_pending_round_clears_the_slot_and_never_runs_it(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    harness = _Harness(monkeypatch)
    harness.hold_first = True
    await harness.submit("q1", "What language?")
    await harness.submit("q2", "Why that one?", thread_id="q1")
    await harness.cancel("q2")

    assert harness.side._pending is None
    harness.release.set()
    await harness.settle()
    assert len(harness.captured) == 1  # only the running round reached the model


async def test_an_interrupted_first_question_leaves_a_ghost_thread_the_card_can_rephrase(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    harness = _Harness(monkeypatch)
    harness.hold_first = True
    await harness.submit("q1", "What language?")
    await harness.wait_running()
    await harness.cancel("q1")
    await harness.settle()
    # The model call was reached and interrupted: nothing completed, nothing persisted.
    assert harness.side._memory_entries == ()
    assert harness.ended_for("q1")

    # The interrupted round never persisted, but its thread root is known: a follow-up
    # on it runs as an empty-history round with the first-question layout.
    receipt = await harness.submit("q2", "Rephrased question", thread_id="q1")
    await harness.settle()
    assert receipt.accepted is True
    assert receipt.queued is False
    assert len(harness.captured) == 2  # the interrupted call, then the rephrased round
    only = harness.captured[-1]
    assert only["thread_history"] == ()
    assert [(entry.question, entry.thread_id) for entry in harness.side._memory_entries] == [
        ("Rephrased question", "q1"),
    ]


async def test_a_dequeue_that_cannot_run_drops_the_round_with_an_ended_receipt(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    harness = _Harness(monkeypatch)
    harness.hold_first = True
    await harness.submit("q1", "What language?")
    await harness.submit("q2", "Why that one?", thread_id="q1")
    harness.permits.agent_loading = True  # a rebuild lands between the two rounds

    harness.release.set()
    await harness.settle()
    assert len(harness.captured) == 1
    assert harness.side._pending is None
    assert harness.ended_for("q2")


async def test_session_level_stop_drops_the_pending_round_without_running_it(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    harness = _Harness(monkeypatch)
    harness.hold_first = True
    await harness.submit("q1", "What language?")
    await harness.submit("q2", "Why that one?", thread_id="q1")
    await harness.wait_running()
    await harness.side.stop_running()
    assert harness.side._pending is None

    harness.release.set()
    await harness.settle()
    assert len(harness.captured) == 1


async def test_known_threads_do_not_leak_across_sessions(monkeypatch: pytest.MonkeyPatch) -> None:
    harness = _Harness(monkeypatch)
    await harness.submit("q1", "What language?")
    await harness.settle()

    harness.session.session_id = "s2"
    receipt = await harness.submit("q2", "Why that one?", thread_id="q1")
    assert receipt.accepted is False

    harness.session.session_id = "s1"
    receipt = await harness.submit("q3", "Why that one?", thread_id="q1")
    assert receipt.accepted is True
    await harness.settle()


async def test_cancelling_a_pending_round_while_the_running_one_completes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A1: the cancel lands in the window between the running round's terminal and its dequeue."""
    harness = _Harness(monkeypatch)
    harness.hold_first = True
    await harness.submit("q1", "What language?")
    await harness.wait_running()
    await harness.submit("q2", "Why that one?", thread_id="q1")

    # Release the model call, then cancel the queued round from the same test step: the
    # bus handler runs without yielding, so the slot is empty before the running round's
    # finally can dequeue.
    harness.release.set()
    await harness.cancel("q2")
    await harness.settle()

    assert len(harness.captured) == 1  # the queued round never reached the model
    assert harness.side._pending is None
    assert [(entry.question, entry.thread_id) for entry in harness.side._memory_entries] == [
        ("What language?", "q1"),
    ]
    # Cancelling a pending round emits no Ended: the controller that asked knows already.
    assert not harness.ended_for("q2")


async def test_follow_up_origins_chain_to_the_thread_root(monkeypatch: pytest.MonkeyPatch) -> None:
    """C9: a follow-up's events carry their own invocation id, parented on the thread root."""
    harness = _Harness(monkeypatch)
    await harness.submit("q1", "What language?")
    await harness.settle()
    await harness.submit("q2", "Why that one?", thread_id="q1")
    await harness.settle()

    deltas = [event for event in harness.bus.events if isinstance(event, InvocationContentDelta)]
    assert deltas
    follow_up = next(event for event in deltas if event.origin.invocation_id == "q2")
    assert follow_up.origin.parent is not None
    assert follow_up.origin.parent.invocation_id == "q1"
    assert follow_up.origin.parent.parent is None
    # The root stays a side question, so ACP and headless filtering keep skipping these rounds.
    assert follow_up.origin.root.kind == "side_question"
    assert follow_up.origin.session_id == "s1"


async def test_a_dequeued_round_blocked_by_a_hook_fails_without_persisting(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """G3: the hook check runs at the dequeued round's own run time; a block ends it as failed."""
    harness = _Harness(monkeypatch)
    harness.hold_first = True
    await harness.submit("q1", "What language?")
    await harness.wait_running()
    await harness.submit("q2", "Why that one?", thread_id="q1")
    harness.block_questions.add("Why that one?")

    harness.release.set()
    await harness.settle()

    assert len(harness.captured) == 1  # the blocked round never called the model
    assert [(entry.question, entry.thread_id) for entry in harness.side._memory_entries] == [
        ("What language?", "q1"),
    ]
    failed = [
        event
        for event in harness.bus.events
        if isinstance(event, InvocationSideQuestionFailed) and event.origin.invocation_id == "q2"
    ]
    assert failed and failed[0].kind == "blocked"
    assert failed[0].reason == "blocked by a test hook"


async def test_dequeue_publishes_started_event_with_thread_parent_before_running(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """T1.1: a dequeued follow-up announces its start after the prior round finishes."""
    harness = _Harness(monkeypatch)
    harness.hold_first = True
    await harness.submit("q1", "First?")
    await harness.wait_running()
    await harness.submit("q2", "Second?", thread_id="q1")

    harness.release.set()
    await harness.settle()

    finished_idx = next(
        index
        for index, event in enumerate(harness.bus.events)
        if isinstance(event, InvocationContentFinished) and event.origin.invocation_id == "q1"
    )
    started_idx = next(
        index
        for index, event in enumerate(harness.bus.events)
        if isinstance(event, InvocationSideQuestionStarted) and event.origin.invocation_id == "q2"
    )
    delta_idx = next(
        index
        for index, event in enumerate(harness.bus.events)
        if isinstance(event, InvocationContentDelta) and event.origin.invocation_id == "q2"
    )
    assert finished_idx < started_idx < delta_idx
    started = harness.bus.events[started_idx]
    assert started.origin.parent is not None
    assert started.origin.parent.invocation_id == "q1"


async def test_dequeue_gate_refusal_emits_ended_without_started(monkeypatch: pytest.MonkeyPatch) -> None:
    """T1.2: a pending round dropped by a dequeue gate never announces Started or calls the model."""
    harness = _Harness(monkeypatch)
    harness.hold_first = True
    await harness.submit("q1", "First?")
    await harness.wait_running()
    await harness.submit("q2", "Second?", thread_id="q1")

    harness.permits.agent_loading = True
    harness.release.set()
    await harness.settle()

    assert len(harness.captured) == 1
    assert not any(
        isinstance(event, InvocationSideQuestionStarted) and event.origin.invocation_id == "q2"
        for event in harness.bus.events
    )
    assert harness.ended_for("q2")
    assert harness.side._pending is None


async def test_cancelling_pending_then_active_never_dequeues_pending(monkeypatch: pytest.MonkeyPatch) -> None:
    """T2.1: cancelling pending before active prevents active's finally from starting the queued round."""
    harness = _Harness(monkeypatch)
    harness.hold_first = True
    await harness.submit("q1", "First?")
    await harness.wait_running()
    await harness.submit("q2", "Second?", thread_id="q1")

    await harness.cancel("q2")
    await harness.cancel("q1")
    await harness.settle()

    assert len(harness.captured) == 1
    assert not any(
        isinstance(event, InvocationSideQuestionStarted) and event.origin.invocation_id == "q2"
        for event in harness.bus.events
    )
    assert harness.side._memory_entries == ()


async def test_cancelling_dequeued_active_round_stops_it_without_saving(monkeypatch: pytest.MonkeyPatch) -> None:
    """T2.2: cancelling a follow-up after it dequeued stops its model call and keeps memory empty."""
    harness = _Harness(monkeypatch)
    second_entered = asyncio.Event()
    second_release = asyncio.Event()
    original_answer = side_questions.answer_side_question

    async def gated_answer(profile: Any, **kwargs: Any) -> str:
        if kwargs["question"] == "Second?":
            second_entered.set()
            await second_release.wait()
        return await original_answer(profile, **kwargs)

    monkeypatch.setattr(side_questions, "answer_side_question", gated_answer)
    harness.hold_first = True
    await harness.submit("q1", "First?")
    await harness.wait_running()
    await harness.submit("q2", "Second?", thread_id="q1")

    harness.release.set()
    await wait_for(second_entered.is_set, description="dequeued round reached model call")

    await harness.cancel("q2")
    await harness.settle()

    assert [(entry.question, entry.thread_id) for entry in harness.side._memory_entries] == [("First?", "q1")]
    assert harness.side._active is None
    assert harness.side._pending is None


async def test_prior_round_finally_keeps_pending_when_newer_round_is_active(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """P2: R1's finally must not drop R3 queued behind R2 when R2 already took _active during R1's finish."""
    harness = _Harness(monkeypatch)
    r1_finish_entered = asyncio.Event()
    r1_finish_release = asyncio.Event()
    r2_entered = asyncio.Event()
    r2_release = asyncio.Event()

    original_publish = harness.bus.publish

    async def gated_publish(event: Any) -> None:
        await original_publish(event)
        if isinstance(event, InvocationContentFinished) and event.origin.invocation_id == "q1":
            r1_finish_entered.set()
            await r1_finish_release.wait()

    harness.bus.publish = gated_publish  # type: ignore[method-assign]

    original_answer = side_questions.answer_side_question

    async def gated_answer(profile: Any, **kwargs: Any) -> str:
        if kwargs["question"] == "Second?":
            r2_entered.set()
            await r2_release.wait()
        return await original_answer(profile, **kwargs)

    monkeypatch.setattr(side_questions, "answer_side_question", gated_answer)

    await harness.submit("q1", "First?")
    await wait_for(r1_finish_entered.is_set, description="R1 paused inside finish handler before finally")
    assert harness.side._active is None

    # R2 starts immediately while R1 is still awaiting its completion handler; R3 queues behind R2.
    r2_receipt = await harness.submit("q2", "Second?", thread_id="q1")
    assert r2_receipt.accepted and not r2_receipt.queued
    await wait_for(r2_entered.is_set, description="R2 active and waiting in model call")
    r3_receipt = await harness.submit("q3", "Third?", thread_id="q1")
    assert r3_receipt.accepted and r3_receipt.queued

    # Release R1 so its finally runs _dequeue_pending() while R2 is still active.
    r1_finish_release.set()
    await wait_for(lambda: len(harness.side._run_tasks) == 1, description="R1 task finished")

    # R3 must remain queued for R2's own finally and must NOT be dropped with Ended.
    assert harness.side._pending is not None
    assert harness.side._pending.emitter.origin.invocation_id == "q3"
    assert not harness.ended_for("q3")

    # Releasing R2 now dequeues and runs R3 cleanly.
    r2_release.set()
    await harness.settle()
    assert any(
        isinstance(event, InvocationSideQuestionStarted) and event.origin.invocation_id == "q3"
        for event in harness.bus.events
    )
    assert [(entry.question, entry.thread_id) for entry in harness.side._memory_entries] == [
        ("First?", "q1"),
        ("Second?", "q1"),
        ("Third?", "q1"),
    ]


async def test_cancelling_active_before_first_step_emits_ended_and_drops_pending(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Cancelling an active task before its first step must emit Ended for both active and pending without running pending."""
    harness = _Harness(monkeypatch)
    r1 = await harness.submit("q1", "First?")
    assert r1.accepted and not r1.queued
    # Queue a follow-up and cancel q1 on the same tick before q1's task has ever stepped into _run.
    r2 = await harness.submit("q2", "Second?", thread_id="q1")
    assert r2.accepted and r2.queued
    assert harness.side._active is not None and harness.side._active.started is False

    await harness.cancel("q1")
    assert harness.ended_for("q1")
    assert harness.ended_for("q2")
    assert not any(
        isinstance(event, InvocationSideQuestionStarted) and event.origin.invocation_id == "q2"
        for event in harness.bus.events
    )

    await harness.settle()
    assert harness.captured == []
    assert harness.side._active is None
    assert harness.side._pending is None
    assert harness.side.blocks_takeover is False
    assert harness.side._memory_entries == ()


@pytest.mark.parametrize("failure_mode", ["model_error", "hook_blocked"])
async def test_failed_active_round_drops_pending_without_auto_running(
    monkeypatch: pytest.MonkeyPatch, failure_mode: str
) -> None:
    """When the running round fails or is blocked by a hook, a queued follow-up is dropped with Ended instead of dequeuing."""
    harness = _Harness(monkeypatch)
    hook_entered = asyncio.Event()
    hook_release = asyncio.Event()

    if failure_mode == "model_error":
        original_answer = side_questions.answer_side_question

        async def failing_answer(profile: Any, **kwargs: Any) -> str:
            if kwargs["question"] == "First?":
                harness.captured.append({"question": kwargs["question"]})
                await harness.release.wait()
                raise RuntimeError("provider unavailable")
            return await original_answer(profile, **kwargs)

        monkeypatch.setattr(side_questions, "answer_side_question", failing_answer)
        await harness.submit("q1", "First?")
        await harness.wait_running()
        receipt = await harness.submit("q2", "Queued follow-up?", thread_id="q1")
        assert receipt.accepted and receipt.queued
        harness.release.set()
    else:
        original_check = side_questions.check_operation

        async def blocking_check(
            manager: object, event: object, operation: Any, payload: Any, **kwargs: Any
        ) -> HookDecision:
            if operation.input_text == "First?":
                hook_entered.set()
                await hook_release.wait()
                return HookDecision(blocked=True, block_reason="blocked by policy")
            return await original_check(manager, event, operation, payload, **kwargs)

        monkeypatch.setattr(side_questions, "check_operation", blocking_check)
        await harness.submit("q1", "First?")
        await wait_for(hook_entered.is_set, description="first round paused in hook check")
        receipt = await harness.submit("q2", "Queued follow-up?", thread_id="q1")
        assert receipt.accepted and receipt.queued
        hook_release.set()

    await harness.settle()
    assert any(
        isinstance(event, InvocationSideQuestionFailed) and event.origin.invocation_id == "q1"
        for event in harness.bus.events
    )
    assert harness.ended_for("q2")
    assert not any(
        isinstance(event, InvocationSideQuestionStarted) and event.origin.invocation_id == "q2"
        for event in harness.bus.events
    )
    assert all(call["question"] != "Queued follow-up?" for call in harness.captured)
    assert harness.side._pending is None
    assert harness.side.blocks_takeover is False
    assert harness.side._memory_entries == ()


async def test_cancelled_running_round_drops_pending_without_auto_running(monkeypatch: pytest.MonkeyPatch) -> None:
    """Cancelling the running round directly also drops a queued follow-up with Ended instead of auto-running it."""
    harness = _Harness(monkeypatch)
    harness.hold_first = True
    await harness.submit("q1", "First?")
    await harness.wait_running()
    receipt = await harness.submit("q2", "Queued follow-up?", thread_id="q1")
    assert receipt.accepted and receipt.queued

    await harness.cancel("q1")
    await harness.settle()

    assert harness.ended_for("q1")
    assert harness.ended_for("q2")
    assert not any(
        isinstance(event, InvocationSideQuestionStarted) and event.origin.invocation_id == "q2"
        for event in harness.bus.events
    )
    assert len(harness.captured) == 1
    assert harness.side._pending is None
    assert harness.side.blocks_takeover is False
    assert harness.side._memory_entries == ()


async def test_slow_cancelled_round_cleanup_does_not_drop_newer_rounds_pending(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """R1 finishing async cancellation cleanup while R2 is inside its completion handler (with _active=None)
    must not drop R3 queued behind R2."""
    harness = _Harness(monkeypatch)
    r1_entered = asyncio.Event()
    r1_cleanup_entered = asyncio.Event()
    r1_cleanup_release = asyncio.Event()
    r2_entered = asyncio.Event()
    r2_release = asyncio.Event()
    r2_finish_entered = asyncio.Event()
    r2_finish_release = asyncio.Event()

    original_answer = side_questions.answer_side_question

    async def gated_answer(profile: Any, **kwargs: Any) -> str:
        question = kwargs["question"]
        if question == "First?":
            r1_entered.set()
            try:
                await harness.release.wait()
            except asyncio.CancelledError:
                r1_cleanup_entered.set()
                await r1_cleanup_release.wait()
                raise
        if question == "Second?":
            r2_entered.set()
            await r2_release.wait()
        return await original_answer(profile, **kwargs)

    original_publish = harness.bus.publish

    async def gated_publish(event: Any) -> None:
        await original_publish(event)
        if isinstance(event, InvocationContentFinished) and event.origin.invocation_id == "q2":
            r2_finish_entered.set()
            await r2_finish_release.wait()

    monkeypatch.setattr(side_questions, "answer_side_question", gated_answer)
    harness.bus.publish = gated_publish  # type: ignore[method-assign]

    # Start R1, cancel it, and pause inside its cancellation cleanup (e.g. client.aclose()).
    await harness.submit("q1", "First?")
    await wait_for(r1_entered.is_set, description="R1 reached model call")
    r1_task = harness.side._active.task if harness.side._active is not None else None
    assert r1_task is not None
    await harness.cancel("q1")
    await wait_for(r1_cleanup_entered.is_set, description="R1 paused in async cancellation cleanup")
    assert harness.side._active is None

    # Submit R2 and queue R3 behind R2, then let R2 complete into its finish handler (_active is now None).
    r2 = await harness.submit("q2", "Second?", thread_id="q1")
    assert r2.accepted and not r2.queued
    await wait_for(r2_entered.is_set, description="R2 running")
    r3 = await harness.submit("q3", "Third?", thread_id="q1")
    assert r3.accepted and r3.queued
    r2_release.set()
    await wait_for(r2_finish_entered.is_set, description="R2 paused in completion handler with _active=None")
    assert harness.side._active is None
    assert harness.side._pending is not None

    # Now let R1 finish its cancellation finally while R2's finish handler still awaits I/O.
    r1_cleanup_release.set()
    await wait_for(r1_task.done, description="R1 cancellation cleanup finished")

    # R3 belongs to R2's generation and must stay pending without receiving Ended.
    assert harness.side._pending is not None
    assert harness.side._pending.emitter.origin.invocation_id == "q3"
    assert not harness.ended_for("q3")

    # Releasing R2's finish handler dequeues and completes R3 cleanly.
    r2_finish_release.set()
    await harness.settle()
    assert any(
        isinstance(event, InvocationSideQuestionStarted) and event.origin.invocation_id == "q3"
        for event in harness.bus.events
    )
    assert [(entry.question, entry.thread_id) for entry in harness.side._memory_entries] == [
        ("Second?", "q1"),
        ("Third?", "q1"),
    ]


async def test_slow_completed_round_does_not_dequeue_pending_owned_by_failed_newer_round(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Symmetric ownership guard: R1 completing slowly must not dequeue R3 queued behind R2 while R2 is failing."""
    harness = _Harness(monkeypatch)
    r1_finish_entered = asyncio.Event()
    r1_finish_release = asyncio.Event()
    r2_entered = asyncio.Event()
    r2_release = asyncio.Event()
    r2_failed_entered = asyncio.Event()
    r2_failed_release = asyncio.Event()

    original_answer = side_questions.answer_side_question

    async def gated_answer(profile: Any, **kwargs: Any) -> str:
        if kwargs["question"] == "Second?":
            r2_entered.set()
            await r2_release.wait()
            raise RuntimeError("R2 failed")
        return await original_answer(profile, **kwargs)

    original_publish = harness.bus.publish

    async def gated_publish(event: Any) -> None:
        await original_publish(event)
        if isinstance(event, InvocationContentFinished) and event.origin.invocation_id == "q1":
            r1_finish_entered.set()
            await r1_finish_release.wait()
        elif isinstance(event, InvocationSideQuestionFailed) and event.origin.invocation_id == "q2":
            r2_failed_entered.set()
            await r2_failed_release.wait()

    monkeypatch.setattr(side_questions, "answer_side_question", gated_answer)
    harness.bus.publish = gated_publish  # type: ignore[method-assign]

    await harness.submit("q1", "First?")
    await wait_for(r1_finish_entered.is_set, description="R1 paused inside finish handler")
    r1_task = next(iter(harness.side._run_tasks))

    # Start R2, queue R3 behind R2, then fail R2 so it pauses inside publish(Failed) with _active=None.
    await harness.submit("q2", "Second?", thread_id="q1")
    await wait_for(r2_entered.is_set, description="R2 running")
    r3 = await harness.submit("q3", "Third?", thread_id="q1")
    assert r3.accepted and r3.queued
    r2_release.set()
    await wait_for(r2_failed_entered.is_set, description="R2 paused inside Failed handler with _active=None")
    assert harness.side._active is None

    # R1 now exits finally (completed=True): it must NOT dequeue R3 owned by R2.
    r1_finish_release.set()
    await wait_for(r1_task.done, description="R1 exited finally")
    assert harness.side._pending is not None
    assert harness.side._pending.emitter.origin.invocation_id == "q3"
    assert not any(
        isinstance(event, InvocationSideQuestionStarted) and event.origin.invocation_id == "q3"
        for event in harness.bus.events
    )

    # R2 exits finally (completed=False) and drops its own queued R3 with Ended.
    r2_failed_release.set()
    await harness.settle()
    assert harness.ended_for("q3")
    assert not any(
        isinstance(event, InvocationSideQuestionStarted) and event.origin.invocation_id == "q3"
        for event in harness.bus.events
    )
    assert [(entry.question, entry.thread_id) for entry in harness.side._memory_entries] == [("First?", "q1")]


async def test_completed_answer_is_saved_before_session_identity_changes(monkeypatch, tmp_path):
    from chrys.service.session.side_questions import load_side_questions
    from chrys.service.state.store import JsonFileStateStore

    h = _Harness(monkeypatch)
    store = JsonFileStateStore(tmp_path)
    h.side._store = store
    h.session.guard = SimpleNamespace(owns=lambda session_id: session_id == "s1")
    entered, release = asyncio.Event(), asyncio.Event()
    original = store.save_side_question

    async def held(*args, **kwargs):
        entered.set()
        await release.wait()
        return await original(*args, **kwargs)

    monkeypatch.setattr(store, "save_side_question", held)
    assert (await h.submit("first", "root")).accepted
    await h.settle()
    await wait_for(entered.is_set, description="answer ready to archive")
    switching = asyncio.create_task(h.side.hand_off_answers())
    try:
        await asyncio.sleep(0)
        assert not switching.done()
    finally:
        release.set()
    await switching
    await h.side.quiesce()
    await h.side.close()
    assert [item.question for item in load_side_questions(store.session_dir("s1"), "s1")] == ["root"]


async def test_queued_answer_archives_the_model_at_dequeue(monkeypatch, tmp_path):
    from chrys.service.state.store import JsonFileStateStore

    h = _Harness(monkeypatch)
    store = JsonFileStateStore(tmp_path)
    h.side._store = store
    h.session.guard = SimpleNamespace(owns=lambda sid: sid == "s1")
    h.hold_first = True
    assert (await h.submit("first", "root")).accepted
    await h.wait_running()
    assert (await h.submit("second", "more", thread_id="first")).queued
    h.side._current.manifest.active_profile.id = "new"
    h.release.set()
    await h.settle()
    await h.side.close()
    meta = await store.load_session_meta("s1")
    assert meta is not None and meta.model_profile_id == "new"
