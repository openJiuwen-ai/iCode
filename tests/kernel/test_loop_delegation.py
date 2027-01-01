# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Delivery boundaries shared by blocking and streamed tool loops."""

from __future__ import annotations

import asyncio
import json

import pytest

from chrys.foundation.models.history_markers import HistoryMarkerKind
from chrys.foundation.models.invocations import UnsentSubagentReports
from chrys.foundation.text.tokenizer import MixedLanguageTokenizer
from chrys.foundation.trajectory.metadata import ANALYTICS_ITEM_ID_KEY
from chrys.kernel import RESPONSE_READY_KWARG, ChatResponse, ChatResponseUpdate, LoopRecorder, tool
from chrys.kernel import loop as loop_module
from chrys.kernel.compaction import estimate_message_tokens
from chrys.kernel.delegation import Delegations, current_delegations
from chrys.kernel.middleware import FunctionMiddleware, MiddlewareTermination
from tests.kernel._fakes import (
    _call_response,
    _call_update,
    _final_response,
    _OverflowSink,
    _stack,
    _text_response,
    _text_update,
    _user,
    _WireRetryPolicy,
)
from tests.support.provider_errors import openai_context_overflow

pytestmark = pytest.mark.asyncio
_KEY = HistoryMarkerKind.SUB_AGENT_NOTICE_KEY


class _Child:
    def __init__(self):
        self.release = asyncio.Event()
        self.finished = asyncio.Event()
        self.cancelled = False

    async def work(self) -> str:
        try:
            await self.release.wait()
            return "evidence"
        except asyncio.CancelledError:
            self.cancelled = True
            raise
        finally:
            self.finished.set()

    def launch(self, runs, key, task):
        run = runs.start(key, "scan", task, self.work, total_limit=2, profile_limit=2)
        assert run is not None
        self.settled = run.settled

    async def complete(self):
        self.release.set()
        await self.settled

    @tool
    async def start(self) -> str:
        runs = current_delegations.get()
        assert runs is not None
        self.launch(runs, "r1", "inspect")
        return "r1"


def _call(stream):
    return [_call_update("a", "start", {})] if stream else _call_response(("a", "start", {}))


def _text(stream, text):
    return [_text_update(text)] if stream else _text_response(text)


def _pending(stream, token):
    if stream:
        return [ChatResponseUpdate(contents=[], role="assistant", continuation_token=token)]
    return ChatResponse(messages=[], continuation_token=token)


@pytest.mark.parametrize("stream", [False, True])
async def test_interrupt_during_poll_delay_prevents_the_next_request(monkeypatch, stream):
    policy = _WireRetryPolicy()

    async def interrupt_during_wait(self):
        monkeypatch.setattr(policy, "is_interrupted", lambda: True)

    monkeypatch.setattr(loop_module._WireCaller, "_pause_between_continuation_polls", interrupt_during_wait)
    token = {"response_id": "pending"}
    layer, wire = _stack([_pending(stream, token), _text(stream, "late answer")])
    with pytest.raises(asyncio.CancelledError):
        await _final_response(layer, [_user()], stream=stream, client_kwargs={"wire_retry_policy": policy})
    assert len(wire.calls) == 1


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("poll", [False, True])
async def test_completion_during_poll_or_retry_waits_for_new_request(monkeypatch, stream, poll):
    child = _Child()
    policy = _WireRetryPolicy()

    async def release(*args, **kwargs):
        await child.complete()

    if poll:
        interrupted = _pending(stream, {"response_id": "pending"})
        monkeypatch.setattr(loop_module._WireCaller, "_pause_between_continuation_polls", release)
    else:
        interrupted = ConnectionError("retry")
        monkeypatch.setattr(policy, "on_retry", release)

    layer, wire = _stack(
        [_call(stream), interrupted, _text(stream, "progress"), _text(stream, "done")], max_iterations=2
    )
    recorder = LoopRecorder()
    finals = []

    async def ready(response, final):
        finals.append(final)

    response = await _final_response(
        layer,
        [_user()],
        stream=stream,
        options={"tools": [child.start]},
        client_kwargs={"wire_retry_policy": policy, "loop_recorder": recorder, RESPONSE_READY_KWARG: ready},
    )
    assert finals == [False, False, True]
    assert response.text == "done"
    assert len(wire.calls) == 4
    assert wire.calls[-1]["options"]["tool_choice"] == "none"
    for call in wire.calls[:-1]:
        assert all(_KEY not in m.additional_properties for m in call["messages"])
    assert [m.additional_properties[_KEY] for m in wire.calls[-1]["messages"] if _KEY in m.additional_properties] == [
        "report"
    ]
    assert [m.role for m in recorder.live_messages()] == ["user", "assistant", "tool", "assistant", "user", "assistant"]
    assert [m.role for m in response.messages] == ["assistant", "tool", "assistant", "user", "assistant"]
    assert response.messages[-2].message_id == response.messages[-2].additional_properties[ANALYTICS_ITEM_ID_KEY]


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("reason", ["length", "content_filter", "refusal", "budget", "disabled"])
async def test_terminal_reply_drains_without_extra_request(stream, reason):
    child = _Child()
    end = _text(stream, "terminal")
    reply = end[0] if stream else end
    if reason == "refusal":
        reply._chrys_refused = True
    if reason in ("length", "content_filter"):
        reply.finish_reason = reason
    first = _call(stream)
    (first[0] if stream else first).finish_reason = "tool_calls"
    layer, wire = _stack([first, end], max_iterations=2 if reason == "budget" else 4)
    options = {"tools": [child.start]}
    if reason == "disabled":
        options["tool_choice"] = {"mode": "none"}

    async def ready(response, final):
        if response.text == "terminal":
            child.release.set()
            assert final

    result = await _final_response(
        layer, [_user()], stream=stream, options=options, client_kwargs={RESPONSE_READY_KWARG: ready}
    )
    assert child.finished.is_set() and not child.cancelled
    assert result._chrys_unsent_reports == UnsentSubagentReports(
        reply.finish_reason, completed=1, failed=0, cancelled=0
    )
    # The aggregate still carries the last non-null reason across all streamed calls.
    assert result.finish_reason == ("tool_calls" if stream and reply.finish_reason is None else reply.finish_reason)
    assert result.text == "terminal"
    assert len(wire.calls) == 2


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("delivered", [False, True])
async def test_terminated_tool_batch_keeps_delivered_reports_and_drains_children(stream, delivered):
    child = _Child()

    class Stop(FunctionMiddleware):
        async def process(self, context, call_next):
            if context.metadata["call_id"] == "b":
                raise MiddlewareTermination("interrupted")
            await call_next()

    stop = [_call_update("b", "start", {})] if stream else _call_response(("b", "start", {}))
    middle = [_text(stream, "progress")] if delivered else []
    layer, wire = _stack([_call(stream), *middle, stop])

    async def ready(response, final):
        if response.text == "progress":
            await child.complete()

    async with asyncio.timeout(5):
        result = await _final_response(
            layer,
            [_user()],
            stream=stream,
            options={"tools": [child.start]},
            middleware=[Stop()],
            client_kwargs={RESPONSE_READY_KWARG: ready},
        )
    assert child.finished.is_set() and child.cancelled != delivered
    assert len(wire.calls) == 2 + len(middle)
    if delivered:
        assert [m.role for m in result.messages] == ["assistant", "tool", "assistant", "user", "assistant", "tool"]
        assert result.messages[3].additional_properties[_KEY] == "report"
    else:
        assert len(result.messages) == (4 if stream else 2)


async def test_abort_before_worker_starts_releases_reservation_and_closes_admission():
    runs = Delegations()
    child = _Child()
    assert runs.start("r1", "scan", "inspect", child.work, total_limit=2, profile_limit=2)
    assert not runs.start("r1", "scan", "again", child.work, total_limit=2, profile_limit=2)
    await runs.close(abort=True)
    assert not child.finished.is_set()
    assert not runs.should_continue(budget_left=True)
    assert not runs.start("r2", "scan", "late", child.work, total_limit=2, profile_limit=2)


@pytest.mark.parametrize("stream", [False, True])
async def test_cancel_during_normal_drain_queues_trajectory_cleanup(monkeypatch, stream):
    child = _Child()
    draining = asyncio.Event()
    queued_flags = []
    close = Delegations.close
    settle = loop_module._LoopTrajectory.settle_undispatched_tool_operations

    async def observe_close(self, *, abort):
        if not abort:
            draining.set()
        await close(self, abort=abort)

    async def observe_settle(self, *, queued):
        queued_flags.append(queued)
        await settle(self, queued=queued)

    monkeypatch.setattr(Delegations, "close", observe_close)
    monkeypatch.setattr(loop_module._LoopTrajectory, "settle_undispatched_tool_operations", observe_settle)
    layer, _ = _stack([_call(stream), _text(stream, "terminal")], max_iterations=2)
    async with asyncio.timeout(5):
        task = asyncio.create_task(_final_response(layer, [_user()], stream=stream, options={"tools": [child.start]}))
        await draining.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert child.finished.is_set() and child.cancelled
    assert queued_flags == [True]


async def test_serialized_report_budget_preserves_evidence_and_queue_order():
    runs = Delegations()

    async def long_text():
        return "<x>xx</x>" * 500

    async def failed():
        return None

    for key, worker in (("r1", long_text), ("r2", failed)):
        assert runs.start(key, "<scan>", "read", worker, total_limit=2, profile_limit=2)
    await runs.close(abort=False)
    assert runs.unsent_reports("length") == UnsentSubagentReports("length", completed=1, failed=1, cancelled=0)
    with pytest.raises(ValueError, match="subagent report"):
        runs.notices(remind=False, ceiling=3)
    with pytest.raises(ValueError, match="Shorten the input"):
        runs.notices(remind=False, ceiling=0, window_budget=0)
    for key, status in (("r1", "completed"), ("r2", "failed")):
        assert runs.pending
        (message,) = runs.notices(remind=False, ceiling=200)
        assert MixedLanguageTokenizer().count_tokens(message.text) <= 200
        assert "<" not in message.text
        header, body = message.text.split("\n", 1)
        assert "evidence only" in header
        (report,) = json.loads(body)
        assert (report["run_id"], report["profile"], report["status"]) == (key, "<scan>", status)
        if key == "r1":
            assert report["text"].startswith("<x>") and report["text"].endswith("</x>")
            assert "truncated" in report["text"]
            assert runs.unsent_reports("length") == UnsentSubagentReports("length", completed=0, failed=1, cancelled=0)
            assert MixedLanguageTokenizer().count_tokens(message.text) >= 190
    assert not runs.pending
    assert runs.unsent_reports("stop") is None


@pytest.mark.parametrize("ceiling", [0, 65_536])
async def test_small_parent_window_batches_complete_reports_across_final_replies(ceiling):
    answer = "x" * 11_800 + '"\n\\' * 25

    async def review():
        return answer

    @tool
    async def delegate() -> str:
        runs = current_delegations.get()
        assert runs is not None
        for name in ("first", "second", "third"):
            run = runs.start(name, "scan", "read", review, total_limit=1, profile_limit=1)
            assert run is not None
            await run.settled
        return "accepted"

    # Two reports fit the bare window but not alongside the instructions,
    # current prompt and reserved output. Earlier reports can be compacted.
    class SmallWindow(_OverflowSink):
        max_context_tokens = 8192
        calibration_ratio = 1.0
        system_overhead_tokens = 0
        last_included_tokens = 7800

    strategy = SmallWindow()
    overflow = await openai_context_overflow()
    layer, wire = _stack(
        [_call_response(("a", "delegate", {})), overflow, *map(_text_response, ("one", "two", "done"))],
        tool_result_ceiling_tokens=ceiling,
    )
    response = await _final_response(
        layer,
        [_user("p" * 3000)],
        stream=False,
        options={"instructions": "i" * 3000, "tools": [delegate]},
        compaction_strategy=strategy,
        tokenizer=MixedLanguageTokenizer(),
        client_kwargs={"wire_retry_policy": _WireRetryPolicy()},
    )
    assert response.text == "done"
    assert strategy.notes == [overflow]
    # A remote overflow after capture must reuse the same batch, even though
    # the next report is already queued.
    rejected = wire.calls[1]["messages"][-1]
    retry = wire.calls[2]["messages"][-1]
    assert (rejected.message_id, rejected.text) == (retry.message_id, retry.text)
    assert sum(m.additional_properties.get(_KEY) == "report" for m in response.messages) == 3
    for call, name in zip(wire.calls[2:], ("first", "second", "third"), strict=True):
        report = call["messages"][-1]
        assert report.additional_properties[_KEY] == "report"
        (row,) = json.loads(report.text.split("\n", 1)[1])
        assert (row["run_id"], row["text"]) == (name, answer)


async def test_parent_budget_reserves_reminder_and_report_framing_before_clipping():
    runs = Delegations()
    child = _Child()
    child.launch(runs, "active", "inspect")

    async def review():
        return '"\n\\' * 3000

    run = runs.start("done", "scan", "read", review, total_limit=2, profile_limit=2)
    assert run is not None
    await run.settled
    try:
        with pytest.raises(ValueError, match="Shorten the input"):
            runs.notices(remind=True, window_budget=1)
        assert runs.pending
        report, reminder = runs.notices(remind=True, window_budget=400)
        assert "active" in reminder.text
        (row,) = json.loads(report.text.split("\n", 1)[1])
        assert row["run_id"] == "done" and "truncated" in row["text"]
        used = sum(estimate_message_tokens(m, MixedLanguageTokenizer()) for m in (report, reminder))
        assert 395 <= used <= 400
        assert not runs.pending
    finally:
        await runs.close(abort=True)


@pytest.mark.parametrize("stream", [False, True])
async def test_service_delta_preserves_progress_and_orders_reports_before_reminders(stream):
    one, two = _Child(), _Child()

    @tool
    async def delegate() -> str:
        runs = current_delegations.get()
        assert runs is not None
        one.launch(runs, "r1", "first")
        two.launch(runs, "r2", "second")
        return "accepted"

    async def ready(response, final):
        if response.text == "first try":
            assert not final
            await one.complete()
        if response.text == "second try":
            assert not final
            await two.complete()

    start = [_call_update("a", "delegate", {})] if stream else _call_response(("a", "delegate", {}))
    turns = [start, *(_text(stream, text) for text in ("first try", "second try", "answer"))]
    for turn in turns:
        (turn[0] if stream else turn).conversation_id = "conversation"
    layer, wire = _stack(turns)
    recorder = LoopRecorder(capture_service_loop_messages=True)
    response = await _final_response(
        layer,
        [_user()],
        stream=stream,
        options={"tools": [delegate], "store": True},
        client_kwargs={"loop_recorder": recorder, RESPONSE_READY_KWARG: ready},
    )
    assert response.text == "answer"
    assert [[m.additional_properties.get(_KEY, m.role) for m in call["messages"]] for call in wire.calls] == [
        ["user"],
        ["tool"],
        ["report", "reminder"],
        ["report"],
    ]
    assert "r1" not in wire.calls[2]["messages"][-1].text
    assert "r2" in wire.calls[2]["messages"][-1].text
    assert [m.text for m in recorder.live_messages()] == ["hi", *(m.text for m in response.messages)]


async def test_cancel_before_first_step_releases_the_only_slot_and_reports_once():
    runs = Delegations()
    child = _Child()
    child.launch(runs, "old", "inspect")
    assert await runs.cancel("old")
    assert not child.finished.is_set()
    assert not await runs.cancel("old")
    assert not runs.active
    (notice,) = runs.notices(remind=False)
    (report,) = json.loads(notice.text.split("\n", 1)[1])
    assert report["status"] == "cancelled" and not report["can_follow_up"]


async def test_follow_up_availability_is_decided_when_publishing():
    runs = Delegations()
    idle = {"new"}
    runs.follow_ups = idle
    for key in ("old", "new"):
        child = _Child()
        child.launch(runs, key, "inspect")
        await child.complete()
    assert await runs.cancel("new")
    assert not await runs.cancel("old")
    (notice,) = runs.notices(remind=False)
    entries = json.loads(notice.text.split("\n", 1)[1])
    assert [(e["run_id"], e["can_follow_up"]) for e in entries] == [("old", False), ("new", True)]


@pytest.mark.parametrize("stream", [False, True])
async def test_tail_poll_retries_stay_tool_free_with_original_fallback(monkeypatch, stream):
    """A dropped tail and its replacement token must never admit another start."""
    from chrys.kernel import AgentSession

    runs = []

    @tool
    async def start() -> str:
        delegated = current_delegations.get()
        child = _Child()
        child.launch(delegated, "r", "review")
        await child.complete()
        runs.append("r")
        return "r"

    async def no_delay(self):
        pass

    monkeypatch.setattr(loop_module._WireCaller, "_pause_between_continuation_polls", no_delay)
    session = AgentSession(scope_fingerprint="owner")
    observed = []
    client = {"session": session, "continuation_token_observer": observed.append}
    options = {"tools": [start], "store": True}
    first, second = {"response_id": "one"}, {"response_id": "two"}
    layer, wire = _stack([_call(stream), _pending(stream, first), ConnectionError("dropped")], max_iterations=1)
    with pytest.raises(ConnectionError):
        await _final_response(layer, [_user()], stream=stream, options=options, client_kwargs=client)
    assert [m.additional_properties[_KEY] for m in wire.calls[1]["messages"] if _KEY in m.additional_properties] == [
        "report"
    ]
    assert session.response_continuation.tail_fallback_text
    original_fallback = session.response_continuation.tail_fallback_text
    layer, wire = _stack([_pending(stream, second), ConnectionError("again")])
    with pytest.raises(ConnectionError):
        await _final_response(
            layer, [], stream=stream, options={**options, "continuation_token": first}, client_kwargs=client
        )
    assert all(call["options"]["tool_choice"] == "none" for call in wire.calls)
    assert session.response_continuation.token == second
    assert session.response_continuation.tail_fallback_text == original_fallback
    layer, wire = _stack([_call(stream)])
    final = await _final_response(
        layer, [], stream=stream, options={**options, "continuation_token": second}, client_kwargs=client
    )
    assert final.text == original_fallback
    assert len(wire.calls) == 1 and wire.calls[0]["options"]["tool_choice"] == "none"
    assert observed[-1] is None and session.response_continuation is None
    assert runs == ["r"]


@pytest.mark.parametrize("problem", ["missing", "token", "scope"])
async def test_invalid_host_continuation_stops_before_tool_loop(problem):
    from chrys.foundation.models.approval_evidence import RequestEvidenceSnapshot, ResponseContinuation
    from chrys.kernel import AgentSession

    session = AgentSession(scope_fingerprint="owner")
    if problem != "missing":
        session.set_response_continuation(
            ResponseContinuation(
                token="expired" if problem == "token" else "pending",
                request_snapshot=RequestEvidenceSnapshot("request", ()),
                scope_fingerprint="other" if problem == "scope" else "owner",
            )
        )
    layer, wire = _stack([_call(False)])
    with pytest.raises(ValueError, match="response continuation"):
        await _final_response(
            layer,
            [],
            stream=False,
            options={"continuation_token": "pending"},
            client_kwargs={
                "session": session,
                "continuation_token_observer": lambda _: None,
            },
        )
    assert not wire.calls


@pytest.mark.parametrize("stream", [True, False])
@pytest.mark.parametrize("before_capture", [True, False])
async def test_interrupt_around_reminder_preserves_the_whole_batch(stream, before_capture, monkeypatch):
    one, two = _Child(), _Child()
    drained = []
    policy = _WireRetryPolicy()
    recorder = LoopRecorder(capture_service_loop_messages=True)

    class Subscriber:
        async def reminder(self, message):
            assert recorder.live_messages()[-1] is message
            raise asyncio.CancelledError

        async def drained(self, unsent):
            drained.append(unsent)

    @tool
    async def delegate() -> str:
        runs = current_delegations.get()
        runs.observer = Subscriber()
        one.launch(runs, "r1", "first")
        two.launch(runs, "r2", "second")
        return "accepted"

    async def ready(response, final):
        if response.text == "progress":
            await one.complete()
            if before_capture:
                monkeypatch.setattr(policy, "is_interrupted", lambda: True)

    start = [_call_update("a", "delegate", {})] if stream else _call_response(("a", "delegate", {}))
    layer, _ = _stack([start, _text(stream, "progress")])
    with pytest.raises(asyncio.CancelledError):
        await _final_response(
            layer,
            [_user()],
            stream=stream,
            options={"tools": [delegate]},
            client_kwargs={"loop_recorder": recorder, RESPONSE_READY_KWARG: ready, "wire_retry_policy": policy},
        )
    notices = [m.additional_properties[_KEY] for m in recorder.live_messages() if _KEY in m.additional_properties]
    assert notices == ([] if before_capture else ["report", "reminder"])
    assert drained == ([("r1", "r2")] if before_capture else [("r2",)])
