# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A side question's ``user_prompt_submit`` carries the fields every submission's payload does.

A hook that reads ``usage`` or ``system_prompt`` per the hooks reference must not
have to ask which kind of input it was handed, and must not crash when a user
opens a side question with ``/btw``.
"""

from __future__ import annotations

import asyncio
import json
import threading
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import PropertyMock, create_autospec

import pytest

from chrys.foundation.events.types import SideQuestionRequested
from chrys.foundation.models.history_markers import HistoryMarkerKind
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.foundation.models.side_questions import SideQuestionEntry, SideQuestionPosition
from chrys.foundation.tool_invocation_order import TOOL_INVOCATION_ORDER_KEY
from chrys.foundation.trajectory.metadata import ANALYTICS_ITEM_ID_KEY
from chrys.kernel import EXCLUDED_KEY, ChatResponse, Content, LoopRecorder, LoopRecorderSnapshot, Message
from chrys.orchestration.engine import side_questions
from chrys.service.context.providers.history import CompressedBlock
from chrys.service.hooks.schema import HookDecision
from chrys.service.llm.side_question import (
    conversation_snapshot,
    conversation_snapshot_with_anchor,
    side_question_instructions,
)
from chrys.service.session.runtime_metadata import SessionRuntimeMetadata
from chrys.service.session.side_questions import SideQuestionSessionSeed, load_side_questions
from chrys.service.state.store import JsonFileStateStore
from tests.support.loaded_agents import install_loaded_agent
from tests.support.rollback_spec import ask
from tests.support.waiting import ENGINE_TURN_TIMEOUT, wait_for
from tests.support.workspace_engine import side_answer_settled, start_workspace_engine

_SIDE_QUESTION_KEYS = (
    "session_id",
    "profile",
    "cwd",
    "text",
    "injected",
    "side_question",
    "usage",
    "system_prompt",
)
"""What the hooks reference lists for ``user_prompt_submit``, both main-turn and side-question."""


class _CapturingManager:
    def __init__(self) -> None:
        self.payloads: list[dict[str, Any]] = []

    def has_hooks_for(self, _event: object) -> bool:
        return True


async def _run_side_question(monkeypatch: pytest.MonkeyPatch, runtime_meta: Any) -> dict[str, Any]:
    """Drive one side question far enough to capture the payload its hooks are shown."""
    captured: dict[str, Any] = {}
    session = SimpleNamespace(
        hook_manager=_CapturingManager(),
        runtime_meta=runtime_meta,
        session_id="s1",
        shutting_down=False,
    )

    async def fake_check_operation(
        _manager: object,
        _event: object,
        _operation: object,
        payload: Any,
        *,
        scope: str = "turn",
        target_operation_id: str | None = None,
        trajectory_context: Any = None,
        origin: Any = None,
    ) -> HookDecision:
        captured.update(payload())
        return HookDecision(blocked=True, block_reason="stop here")

    monkeypatch.setattr(side_questions, "check_operation", fake_check_operation)
    side = side_questions.SideQuestions(
        bus=SimpleNamespace(),
        session=session,
        current=SimpleNamespace(require_loaded=lambda: SimpleNamespace(plugin_admission=None)),
        permits=SimpleNamespace(),
        history=SimpleNamespace(),
        recorder=SimpleNamespace(),
        state_store=None,
        lease=SimpleNamespace(),
    )

    async def fake_publish(_event: object) -> None:
        return None

    origin = InvocationOrigin(kind="side_question", session_id="s1", invocation_id="q1", parent=None)
    active = SimpleNamespace(
        emitter=SimpleNamespace(origin=origin, publish=fake_publish),
        operation=SimpleNamespace(invalidate=lambda _reason: None),
        cancelled=False,
        writes_cancelled=threading.Event(),
        thread_id="q1",
        follow_up=False,
        generation=1,
    )
    side._active = active  # the question has to be the live one for the run to start
    await side._run(
        active,
        profile=SimpleNamespace(),
        seed=SideQuestionSessionSeed(agent_profile="Code", primary_cwd="/work"),
        question="what does this do?",
        context="",
        session_dir=None,
        trajectory=None,
    )
    return captured


async def test_a_side_question_payload_carries_usage_and_system_prompt(monkeypatch: pytest.MonkeyPatch) -> None:
    meta = SessionRuntimeMetadata()
    meta.record_usage(150, input_tokens=100, output_tokens=50)
    payload = await _run_side_question(monkeypatch, meta)

    for key in _SIDE_QUESTION_KEYS:
        assert key in payload, f"user_prompt_submit payload is missing {key!r}"
    assert (payload["profile"], payload["cwd"]) == ("Code", "/work")
    assert payload["side_question"] is True
    assert payload["injected"] is False
    assert payload["usage"]["input_tokens"] == 100
    assert payload["usage"]["total_tokens"] == 150
    # A first question says nothing about follow-ups: a missing marker reads as false.
    assert "side_question_follow_up" not in payload


async def test_a_side_question_reports_the_prompt_its_own_call_reads(monkeypatch: pytest.MonkeyPatch) -> None:
    """Not the main agent's instructions: this call answers with no tools, from a prompt of its own."""
    payload = await _run_side_question(monkeypatch, SessionRuntimeMetadata())

    assert payload["system_prompt"] == side_question_instructions()
    assert "no tools" in payload["system_prompt"]


def test_the_side_question_prompt_is_what_the_call_is_built_with() -> None:
    """The report and the call cannot drift apart: both come from one function."""
    assert side_question_instructions() == side_question_instructions(())
    with_reminders = side_question_instructions(["a note"])
    assert with_reminders.startswith(side_question_instructions())
    assert "<system-reminder>\na note\n</system-reminder>" in with_reminders


def _boundary(turn: int | None = None, *, summary: bool = False) -> Message:
    props: dict[str, Any] = {
        HistoryMarkerKind.KEY: HistoryMarkerKind.SUMMARY if summary else HistoryMarkerKind.TURN,
        ANALYTICS_ITEM_ID_KEY: "a" * 32 if summary else "f" * 32,
    }
    if turn is not None:
        props["_turn"] = turn
    return Message("assistant", ["Summary"] if summary else [], additional_properties=props)


def _identified(role: str, text: str, item_id: str) -> Message:
    return Message(role, [text], additional_properties={ANALYTICS_ITEM_ID_KEY: item_id})


@pytest.mark.parametrize(
    ("messages", "counter", "ranges", "running", "capture", "expected", "context", "last_item_id"),
    [
        ([], 0, [], False, "none", (0, False), "", None),
        (
            [_identified("assistant", "Done", "d" * 32), _boundary(4)],
            4,
            [],
            False,
            "none",
            (4, False),
            "[assistant]\nDone",
            "d" * 32,
        ),
        ([_boundary(4)], 4, [], True, "landed", (5, True), "[user]\nCurrent\n\n[assistant]\nLanded", "c" * 32),
        ([_boundary(4)], 4, [], True, "incremental", (5, True), "[tool]\n[Tool result: tool]\nok", "b" * 32),
        ([_boundary(4)], 4, [], True, "none", (4, False), "", None),
        ([_boundary(4), Message("user", ["Current"])], 4, [], False, "none", (5, True), "[user]\nCurrent", None),
        ([_boundary(summary=True)], None, [(1, 6)], False, "none", (6, False), "[assistant]\nSummary", "a" * 32),
        (
            [
                _identified("assistant", "Done", "d" * 32),
                _boundary(4),
                _identified("assistant", "", "e" * 32),
                Message(
                    "assistant",
                    [Content.from_data(b"\x89PNG", "image/png")],
                    additional_properties={ANALYTICS_ITEM_ID_KEY: "e" * 32},
                ),
            ],
            4,
            [],
            False,
            "none",
            (4, False),
            "[assistant]\nDone",
            "d" * 32,
        ),
    ],
)
async def test_side_question_position_matches_its_snapshot(
    agent_engine,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    messages: list[Message],
    counter: int | None,
    ranges: list[tuple[int, int]],
    running: bool,
    capture: str,
    expected: tuple[int, bool],
    context: str,
    last_item_id: str | None,
) -> None:
    store = JsonFileStateStore(tmp_path / "sessions")
    engine = await start_workspace_engine(agent_engine, monkeypatch, tmp_path, store=store)
    state = engine._history.state
    state.update(
        messages=messages,
        compressed_msgs=[CompressedBlock(compressed_context_id="fold", turn_range=value) for value in ranges],
    )
    if counter is None:
        state.pop("turn_counter", None)
    else:
        state["turn_counter"] = counter
    # pre_run may already have incremented this before the snapshot sees an opener.
    engine.session.turn_number = 99
    recorder = LoopRecorder()
    current = _identified("user", "Current", "b" * 32)
    incremental_tool = Message(
        "tool",
        [Content.from_function_result(call_id="c1", result="ok")],
        additional_properties={ANALYTICS_ITEM_ID_KEY: "b" * 32},
    )
    recorder.restore(
        LoopRecorderSnapshot(
            initial_count=0,
            captured=(
                (incremental_tool,)
                if capture == "incremental"
                else (current,)
                if capture in {"captured", "landed"}
                else None
            ),
            service_loop_messages=(current,) if capture == "loop" else (),
            last_checkpoint_key=None,
        )
    )
    if capture == "landed":
        recorder.record_response(ChatResponse(messages=[_identified("assistant", "Landed", "c" * 32)]))
    before = (recorder.snapshot(), recorder.loop_messages, recorder.landed_response)
    history_before = tuple(messages)
    loaded = engine.current.require_loaded()
    install_loaded_agent(engine, loop_recorder=recorder)
    monkeypatch.setattr(
        type(loaded.bindings.backend), "active_handle", PropertyMock(return_value=object() if running else None)
    )
    answer = create_autospec(side_questions.answer_side_question, return_value="Side answer")
    monkeypatch.setattr(side_questions, "answer_side_question", answer)
    request = SideQuestionRequested(session_id=engine.session_id, request_id="position", question="Why?")
    await engine.event_bus.publish(request, raise_handler_errors=True)
    assert request.accepted
    await side_answer_settled(engine)
    assert answer.call_args.kwargs["context"] == context
    assert (recorder.snapshot(), recorder.loop_messages, recorder.landed_response) == before
    assert tuple(engine._history.messages) == history_before
    assert load_side_questions(store.session_dir(engine.session_id), engine.session_id) == (
        SideQuestionEntry(
            request.timestamp.isoformat(),
            "Why?",
            "Side answer",
            "position",
            position=SideQuestionPosition(*expected, last_item_id=last_item_id),
        ),
    )


async def test_side_question_keeps_position_while_main_turn_advances(
    agent_engine,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    store = JsonFileStateStore(tmp_path / "sessions")
    engine = await start_workspace_engine(agent_engine, monkeypatch, tmp_path, store=store)
    await ask(engine, "First task")
    entered, release = asyncio.Event(), asyncio.Event()

    async def held_answer(profile, *, session_id, session_dir, question, context, reminders=(), thread_history=()):
        entered.set()
        await release.wait()
        return "Side answer"

    answer = create_autospec(side_questions.answer_side_question, side_effect=held_answer)
    monkeypatch.setattr(side_questions, "answer_side_question", answer)
    request = SideQuestionRequested(session_id=engine.session_id, request_id="held", question="Why?")
    await engine.event_bus.publish(request, raise_handler_errors=True)
    assert request.accepted
    last_item_id = engine._side_questions._active.position.last_item_id
    assert last_item_id is not None
    task = engine._side_questions._active.task
    try:
        await wait_for(
            lambda: entered.is_set() or task.done(), timeout=ENGINE_TURN_TIMEOUT, description="side answer entered"
        )
        if task.done():
            await task
        assert entered.is_set() and not task.done()
        context = answer.call_args.kwargs["context"]
        await ask(engine, "Second task")
        assert engine._history.state["turn_counter"] == 2
        release.set()
        await side_answer_settled(engine)
        assert answer.call_args.kwargs["context"] == context
        assert "First task" in context and "Second task" not in context
        assert load_side_questions(store.session_dir(engine.session_id), engine.session_id) == (
            SideQuestionEntry(
                request.timestamp.isoformat(),
                "Why?",
                "Side answer",
                "held",
                position=SideQuestionPosition(1, False, last_item_id=last_item_id),
            ),
        )
        directory = store.session_dir(engine.session_id)
        persisted = json.loads((directory / "session.json").read_text(encoding="utf-8"))
        btw = json.loads((directory / "btw.json").read_text(encoding="utf-8"))
        anchor = btw["items"][0]["last_item_id"]
        messages = persisted["state"]["messages"]
        end = next(
            index
            for index, message in enumerate(messages)
            if message.get("additional_properties", {}).get(ANALYTICS_ITEM_ID_KEY) == anchor
        )
        assert end < len(messages) - 1
        replay = conversation_snapshot([Message.from_dict(message) for message in messages[: end + 1]])
        assert replay == answer.call_args.kwargs["context"]
    finally:
        release.set()
        await side_answer_settled(engine)


@pytest.mark.parametrize("marker", sorted(HistoryMarkerKind.SESSION_COUNT_EXCLUDED))
def test_snapshot_anchor_skips_hidden_messages_and_messages_without_ids(marker: str) -> None:
    excluded = _identified("assistant", "Excluded", "e" * 32)
    excluded.additional_properties[EXCLUDED_KEY] = True
    boundary = _boundary(4)
    boundary.additional_properties[HistoryMarkerKind.KEY] = marker
    messages = [
        _identified("assistant", "Visible", "d" * 32),
        excluded,
        _identified("system", "System", "a" * 32),
        _identified("developer", "Developer", "b" * 32),
        boundary,
        Message("user", ["Legacy without an ID"]),
    ]
    assert conversation_snapshot_with_anchor(messages) == (
        "[assistant]\nVisible\n\n[user]\nLegacy without an ID",
        "d" * 32,
    )
    assert conversation_snapshot_with_anchor(messages[1:]) == ("[user]\nLegacy without an ID", None)


@pytest.mark.parametrize("already_present", [False, True])
async def test_live_side_question_keeps_consumed_input_before_delegation_progress(
    agent_engine, monkeypatch: pytest.MonkeyPatch, tmp_path: Path, already_present: bool
) -> None:
    from chrys.kernel.delegation import _notice
    from chrys.service.agent_middleware.injection import ConsumedInjection, InjectionAnchor

    engine = await start_workspace_engine(agent_engine, monkeypatch, tmp_path, store=JsonFileStateStore(tmp_path))
    loaded = engine.current.require_loaded()
    monkeypatch.setattr(type(loaded.bindings.backend), "active_handle", PropertyMock(return_value=object()))
    recorder = loaded.loop_recorder
    await recorder.record_pre_call([Message("user", ["task"])])
    receipt = Message("tool", [Content.from_function_result(call_id="c1", result="accepted")])
    guidance = ConsumedInjection("only tests", InjectionAnchor.from_message(receipt), consumption_id="inj")
    loaded.consumed_injections.append(guidance)
    transcript = [receipt]
    if already_present:
        transcript.append(
            Message("user", ["only tests"], additional_properties={HistoryMarkerKind.INJECTION_ID_KEY: "inj"})
        )
    transcript.extend([Message("assistant", ["progress"]), _notice("report", "finding")])
    await recorder.record_pre_call(transcript, transcript=transcript)
    before = recorder.snapshot()
    snapshot = engine._side_questions._capture_context(loaded).context
    assert snapshot.count("only tests") == 1
    assert (
        snapshot.index("accepted")
        < snapshot.index("only tests")
        < snapshot.index("progress")
        < snapshot.index("finding")
    )
    assert recorder.snapshot() == before and loaded.consumed_injections == [guidance]


async def test_snapshot_anchor_keeps_tool_result_id_for_parallel_and_incremental_recorders() -> None:
    call_a = Content.from_function_call(call_id="c1", name="first_tool", arguments="{}")
    call_b = Content.from_function_call(call_id="c2", name="second_tool", arguments="{}")
    call_a.additional_properties[TOOL_INVOCATION_ORDER_KEY] = 0
    call_b.additional_properties[TOOL_INVOCATION_ORDER_KEY] = 1
    assistant_a = Message("assistant", [call_a], additional_properties={ANALYTICS_ITEM_ID_KEY: "a" * 32})
    assistant_b = Message("assistant", [call_b], additional_properties={ANALYTICS_ITEM_ID_KEY: "d" * 32})
    result_b = Content.from_function_result(call_id="c2", result="done")

    recorder = LoopRecorder()
    recorder.record_response(ChatResponse(messages=[assistant_a, assistant_b]))
    commits = recorder.stage_exchange([assistant_a, assistant_b], [call_a, call_b], result_carrier_item_id="b" * 32)
    commits[1].commit_raw(result_b)
    snapshot, last_item_id = conversation_snapshot_with_anchor(recorder.live_messages())
    assert (
        snapshot.index("[Tool call: first_tool({})]")
        < snapshot.index("[Tool call: second_tool({})]")
        < snapshot.index("[Tool result: second_tool]\ndone")
    )
    assert last_item_id == "b" * 32

    service_recorder = LoopRecorder(capture_service_loop_messages=True)
    await service_recorder.record_pre_call([_identified("user", "Current", "1" * 32)])
    service_recorder.record_response(ChatResponse(messages=[assistant_a], conversation_id="service-handle"))
    result_a = Content.from_function_result(call_id="c1", result="done")
    commit = service_recorder.stage_exchange([assistant_a], [call_a], result_carrier_item_id="c" * 32)[0]
    commit.commit_final(result_a)
    carrier = Message("tool", [result_a], additional_properties={ANALYTICS_ITEM_ID_KEY: "c" * 32})
    service_recorder.seal_exchange(carrier)
    await service_recorder.record_pre_call([carrier])
    live = service_recorder.live_messages()
    service_snapshot, service_anchor = conversation_snapshot_with_anchor(live)
    assert (
        service_snapshot
        == "[user]\nCurrent\n\n[assistant]\n[Tool call: first_tool({})]\n\n[tool]\n[Tool result: first_tool]\ndone"
    )
    assert service_anchor == "c" * 32


async def test_side_question_stays_mid_turn_during_whole_run_retry_backoff(
    agent_engine,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    store = JsonFileStateStore(tmp_path / "sessions")
    engine = await start_workspace_engine(agent_engine, monkeypatch, tmp_path, store=store)
    engine._history.state.update(messages=[_boundary(1)], turn_counter=1, compressed_msgs=[])
    recorder = LoopRecorder(capture_service_loop_messages=True)
    pre_attempt = recorder.snapshot()
    await recorder.record_pre_call([_identified("user", "Second turn", "2" * 32)])
    # Whole-run retry rolls back recorder capture before backoff; active pass stays mid-turn.
    recorder.restore(pre_attempt)
    assert recorder.captured_count is None
    assert recorder.has_started_wire_call is True
    loaded = engine.current.require_loaded()
    install_loaded_agent(engine, loop_recorder=recorder)
    monkeypatch.setattr(type(loaded.bindings.backend), "active_handle", PropertyMock(return_value=object()))
    answer = create_autospec(side_questions.answer_side_question, return_value="Side answer")
    monkeypatch.setattr(side_questions, "answer_side_question", answer)
    request = SideQuestionRequested(session_id=engine.session_id, request_id="backoff", question="Why?")
    await engine.event_bus.publish(request, raise_handler_errors=True)
    assert request.accepted
    await side_answer_settled(engine)
    assert load_side_questions(store.session_dir(engine.session_id), engine.session_id) == (
        SideQuestionEntry(
            request.timestamp.isoformat(),
            "Why?",
            "Side answer",
            "backoff",
            position=SideQuestionPosition(2, True, last_item_id=None),
        ),
    )


async def test_follow_up_persists_thread_id_and_updated_position_after_main_turn(
    agent_engine,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    store = JsonFileStateStore(tmp_path / "sessions")
    engine = await start_workspace_engine(agent_engine, monkeypatch, tmp_path, store=store)
    await ask(engine, "First task")
    answer = create_autospec(side_questions.answer_side_question, return_value="Side answer")
    monkeypatch.setattr(side_questions, "answer_side_question", answer)

    first = SideQuestionRequested(session_id=engine.session_id, request_id="thread-root", question="First?")
    await engine.event_bus.publish(first, raise_handler_errors=True)
    assert first.accepted
    await side_answer_settled(engine)

    await ask(engine, "Second task")
    follow_up = SideQuestionRequested(
        session_id=engine.session_id, request_id="follow-up-1", question="Second?", thread_id="thread-root"
    )
    await engine.event_bus.publish(follow_up, raise_handler_errors=True)
    assert follow_up.accepted
    await side_answer_settled(engine)

    directory = store.session_dir(engine.session_id)
    saved = load_side_questions(directory, engine.session_id)
    assert len(saved) == 2
    assert [(entry.question, entry.thread_id) for entry in saved] == [
        ("First?", "thread-root"),
        ("Second?", "thread-root"),
    ]
    assert saved[0].position is not None and saved[1].position is not None
    assert (saved[0].position.turn_number, saved[0].position.is_mid_turn) == (1, False)
    assert (saved[1].position.turn_number, saved[1].position.is_mid_turn) == (2, False)
    assert saved[0].position.last_item_id is not None
    assert saved[1].position.last_item_id is not None
    assert saved[0].position.last_item_id != saved[1].position.last_item_id
    btw = json.loads((directory / "btw.json").read_text(encoding="utf-8"))
    assert all(
        set(item) == {"created_at", "question", "answer", "thread_id", "turn_number", "is_mid_turn", "last_item_id"}
        for item in btw["items"]
    )
