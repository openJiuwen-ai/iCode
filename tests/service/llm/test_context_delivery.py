# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Dynamic context through the tool loop, real provider codecs and scripted HTTP."""

from __future__ import annotations

import asyncio
import json
from dataclasses import replace

import httpx
import pytest
from anthropic import AsyncAnthropic
from openai import AsyncOpenAI

from chrys.kernel import AgentSession, ChatMiddlewareLayer, Content, Message, compaction, tool
from chrys.kernel.context_delivery import ContextDelivery, ContextReplay, Ledger
from chrys.kernel.exceptions import ChatClientException
from chrys.orchestration.invoker.attempts import HistoryRollback
from chrys.service.context.compaction.strategy import UnifiedContextStrategy
from chrys.service.llm.anthropic_messages.client import AnthropicMessagesClient
from chrys.service.llm.chat_completions.client import ChatCompletionsClient, DeepSeekChatCompletionsClient
from chrys.service.llm.openai_responses.client import DeepSeekResponsesApiClient, ResponsesApiClient
from chrys.service.session.history import stamp_history_item_ids
from chrys.service.state.store import JsonFileStateStore
from tests.kernel._fakes import _make_tool, _user
from tests.service.llm._responses_wire import Script, blocking, responses_client
from tests.service.llm.test_tool_result_image_lowering import _image_result
from tests.support.scripted_wire import ScriptedWire
from tests.support.transcript_invariants import InvariantCheckedToolLoopLayer
from tests.support.wire_cases._kit import (
    anth_text,
    cc_text,
    json_reply,
    lookup_tool,
    resp_function_call,
    resp_message,
    resp_replies,
    resp_weather_turns,
)

KEY = ("main", "tests", "latest")


def _session():
    session = AgentSession(scope_fingerprint="scope")
    delivery = ContextDelivery()
    session.context_delivery = delivery
    delivery.stage(KEY, "fail-A")
    return session, delivery


@pytest.mark.parametrize("stream", [True, False])
async def test_creation_receipt_and_poll(stream):
    session, _ = _session()
    done = resp_message("msg_1", "done")
    replies = (
        [Script().started().text(0, "msg_1", "done").finished(done).reply()]
        if stream
        else [blocking(status="in_progress"), blocking(done)]
    )
    snapshots = []

    def observe(token):
        if token:
            snapshots.append(session.response_continuation.request_snapshot)

    async with responses_client(*replies) as (client, wire):
        run = InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client)).get_response(
            [_user("go")],
            stream=stream,
            options={"store": True, "background": True},
            client_kwargs={"session": session, "continuation_token_observer": observe},
        )
        if stream:
            async for _ in run:
                pass
            await run.get_final_response()
        else:
            await run
        assert [r.method for r in wire.requests] == (["POST"] if stream else ["POST", "GET"])
        body = json.loads(wire.requests[0].content)["input"]
    assert len(body) == 2
    [position] = Ledger.load(session.state["chrys_history"]).placements
    [created] = snapshots
    assert created.request_id == session.service_prefix.confirmed_snapshot.request_id
    assert created.messages[-1].occurrence_id == position.occurrence
    assert created.messages[-1].source == "extension_context"
    assert body[-1]["content"][0]["text"] == created.messages[-1].parts[0].text == position.rendered
    assert "fail-A" in position.rendered


@pytest.mark.parametrize("stream", [False, True])
async def test_default_session_continues_stored_tool_call_with_delivery(stream):
    from chrys.kernel import Agent
    from tests.support.wire_cases._kit import resp_response

    executions = []

    @tool
    async def echo(text: str) -> str:
        executions.append(text)
        delivery.stage(KEY, "after-tool")
        return text

    call = {**resp_function_call("fc_1", "id_1"), "name": "echo", "arguments": '{"text":"hello"}'}
    replies = [
        resp_response(response_id="resp_1", output=[call]),
        resp_response(response_id="resp_2", output=[resp_message("msg_2", "done")]),
    ]
    async with responses_client(*resp_replies(replies, stream=stream)) as (client, wire):
        agent = Agent(client=InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client)), name="sample", tools=[echo])
        session = agent.create_session()
        delivery = session.context_delivery = ContextDelivery()
        delivery.stage(KEY, "before-tool")
        run = agent.run("go", session=session, stream=stream, options={"store": True})
        if stream:
            async for _ in run:
                pass
            await run.get_final_response()
        else:
            await run
    assert executions == ["hello"]
    first, second = [json.loads(request.content) for request in wire.requests]
    assert "before-tool" in str(first["input"])
    assert second["previous_response_id"] == "resp_1"
    assert second["input"][0]["call_id"] == "id_1"
    assert "after-tool" in str(second["input"][-1])
    assert "before-tool" not in str(second["input"])


def test_implicit_delivery_scope_is_private_to_the_live_session():
    first, second = (AgentSession(session_id="same") for _ in range(2))
    assert first.scope_fingerprint is None
    first.context_delivery = ContextDelivery()
    second.context_delivery = ContextDelivery()
    scope = first.scope_fingerprint
    assert scope and scope == first.scope_fingerprint and scope != second.scope_fingerprint
    first.scope_fingerprint = "explicit"
    assert first.scope_fingerprint == "explicit"
    second.context_delivery = None
    assert second.scope_fingerprint is None


@pytest.mark.parametrize("store", [True, False])
async def test_parallel_tool_step(store):
    session, delivery = _session()

    @tool
    async def echo(text: str) -> str:
        delivery.stage(KEY, "fail-B")
        return text

    calls = [
        {**resp_function_call(f"fc_{i}", f"id_{i}"), "name": "echo", "arguments": json.dumps({"text": str(i)})}
        for i in range(2)
    ]
    async with responses_client(blocking(*calls), blocking(resp_message("msg_2", "done"))) as (client, wire):
        await InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client)).get_response(
            [_user("go")], options={"store": store, "tools": [echo]}, client_kwargs={"session": session}
        )
        first, second = [json.loads(r.content)["input"] for r in wire.requests]
    assert "fail-A" in str(first)
    if not store:
        assert second[: len(first)] == first
    else:
        assert "fail-A" not in str(second)
    assert [x["call_id"] for x in second[-3:-1]] == ["id_0", "id_1"]
    assert "fail-B" in str(second[-1])
    assert [p.target.version for p in Ledger.load(session.state["chrys_history"]).placements] == [1, 2]


@pytest.mark.parametrize(
    "client_type",
    [
        ChatCompletionsClient,
        DeepSeekChatCompletionsClient,
        AnthropicMessagesClient,
        ResponsesApiClient,
        DeepSeekResponsesApiClient,
    ],
)
async def test_projections_keep_native_history(client_type):
    session, delivery = _session()
    if client_type is AnthropicMessagesClient:
        reply = json_reply(anth_text("ok", message_id="msg_1"))
    elif issubclass(client_type, ResponsesApiClient):
        reply = blocking(resp_message("msg_1", "ok"))
    else:
        reply = json_reply(cc_text("ok", response_id="chat_1"))
    wire = ScriptedWire([reply] * 4)
    http = httpx.AsyncClient(transport=wire.transport, trust_env=False)
    sdk = (AsyncAnthropic if client_type is AnthropicMessagesClient else AsyncOpenAI)(
        api_key="sk-test", base_url="https://test.invalid/v1", http_client=http, max_retries=0
    )
    client = client_type(model="test", sdk_client=sdk)
    raw = [_user("go")]
    field = "input" if issubclass(client_type, ResponsesApiClient) else "messages"

    async def send(owner):
        await InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client)).get_response(
            raw, options={"instructions": "help", "tools": [_make_tool()]}, client_kwargs={"session": owner}
        )
        return json.loads(wire.requests[-1].content)[field]

    try:
        first = await send(session)
        raw.extend(
            [
                Message("assistant", [Content.from_function_call("x", "echo", arguments={"text": "ok"})]),
                Message("tool", [_image_result("x")]),
            ]
        )
        delivery.stage(KEY, "fail-B")
        second = await send(session)
        assert second[: len(first)] == first
        assert "fail-B" in str(second[-1])
        if issubclass(client_type, ChatCompletionsClient):
            assert second[-2]["content"][-1]["type"] == "image_url"
        raw.extend([Message("assistant", ["done"]), _user("next")])
        cross = await send(session)
        native = await send(AgentSession())
        assert [i for i in cross if "system-reminder" not in str(i)] == native
        assert "fail-B" in str(cross[-3])
        assert sum("fail-A" in str(item) for item in cross) == 1
    finally:
        await client.aclose()


async def _send(session, messages, *, strategy=None):
    async with responses_client(blocking(resp_message("msg_1", "ok"))) as (client, wire):
        await InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client)).get_response(
            messages, options={"store": False}, client_kwargs={"session": session}, compaction_strategy=strategy
        )
        return json.loads(wire.requests[0].content)["input"]


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("mock", [False, True])
async def test_revision_records_projected_context_without_reclassifying_user_input(stream, mock):
    from chrys.foundation.trajectory.context import TRAJECTORY_CONTEXT_KWARG
    from chrys.foundation.trajectory.event_types import EventType
    from chrys.foundation.trajectory.ids import new_analytics_id
    from chrys.service.llm.mock import MockChatClient, MockResponse
    from chrys.service.llm.observer import WireCallObserver
    from tests.service.trajectory._fakes import FakeSink, make_context
    from tests.service.trajectory.test_revisions import _message, _refs

    session, _ = _session()
    sink = FakeSink()
    user_id = new_analytics_id()
    done = resp_message("msg_1", "done")
    reply = Script().started().text(0, "msg_1", "done").finished(done).reply() if stream else blocking(done)
    async with responses_client(reply, observer=WireCallObserver()) as (client, wire):
        transport = MockChatClient([MockResponse(text="done")]) if mock else client
        run = InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(transport)).get_response(
            [_message("user", item_id=user_id, tokens=17)],
            stream=stream,
            options={"store": False},
            client_kwargs={"session": session, TRAJECTORY_CONTEXT_KWARG: make_context(sink)},
        )
        if stream:
            async for _ in run:
                pass
            await run.get_final_response()
        else:
            await run
        if not mock:
            assert len(json.loads(wire.requests[0].content)["input"]) == 2
    [placement] = Ledger.load(session.state["chrys_history"]).placements
    payload = sink.only(EventType.CONTEXT_REVISION_RECORDED).payload
    assert [entry["item_id"] for entry in _refs(sink)] == [user_id, placement.occurrence]
    assert payload["item_count"] == 2
    assert payload["untokenized_item_count"] == 0
    assert payload["token_buckets"]["current_user"] == 17
    assert payload["token_buckets"]["live_history"] > 0


async def test_real_fork_and_rollback(tmp_path):
    store = JsonFileStateStore(tmp_path)
    session, delivery = _session()
    delivery.stage(("main", "build", "latest"), "lint")
    raw = [_user("go")]
    sent = await _send(session, raw)
    history = session.state["chrys_history"]
    history["messages"] = raw
    await store.save_session("parent", history)
    fork = await asyncio.to_thread(store.fork_session, "parent")
    child = AgentSession(session_id=fork)
    child.context_delivery = ContextDelivery()
    state = child.state["chrys_history"] = await store.load_session(fork)
    rollback = HistoryRollback(
        child, snapshot_caller=lambda: None, restore_caller=lambda value: None, history_state=lambda: state
    )
    before = rollback.snapshot()
    child.context_delivery.stage(KEY, None)
    withdrawn = await _send(child, state["messages"])
    assert withdrawn[:-1] == sent and "withdraw" in str(withdrawn[-1])
    await store.save_session(fork, state)
    rollback.restore(before)
    assert await _send(child, state["messages"]) == sent
    assert Ledger.load(await store.load_session("parent")).targets[0].text == "fail-A"
    assert Ledger.load(await store.load_session(fork)).targets[0].text is None


async def test_budget_and_same_call_compaction():
    session, delivery = _session()
    first, second = _user("go"), _user("next")
    await _send(session, [first])
    delivery.stage(KEY, "B" * 800)
    delivery.budget = 500
    limited = await _send(session, [first, second])
    assert "invalidate" in str(limited[-1])
    assert await _send(session, [first, second]) == limited
    delivery.budget = 5000
    full = await _send(session, [first, second])
    assert full[:-1] == limited and "B" * 800 in str(full[-1])

    class Fold:
        async def __call__(self, messages, context):
            assert context.request_overhead_tokens >= 800
            return compaction.set_excluded(messages[1], excluded=True, reason="fold")

    folded = await _send(session, [first, second, _user("third")], strategy=Fold())
    assert "B" * 800 in str(folded[-1]) and "invalidate" not in str(folded)


async def test_override_rejected_before_sending():
    session, _ = _session()
    async with responses_client() as (client, wire):
        with pytest.raises(ValueError, match="overrides context"):
            await InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client)).get_response(
                [_user("go")], options={"extra_body": {"input": []}}, client_kwargs={"session": session}
            )
        assert not wire.requests
    assert Ledger.load(session.state["chrys_history"]) == Ledger()


async def test_streaming_exhaustion_uses_retained_prefix():
    session, _ = _session()
    turns = resp_weather_turns(encrypted=False)
    async with responses_client(*resp_replies(turns, stream=True)) as (client, wire):
        run = InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client), max_iterations=1).get_response(
            [_user("go")],
            stream=True,
            options={"store": True, "tools": [lookup_tool()]},
            client_kwargs={"session": session},
        )
        async for _ in run:
            pass
        await run.get_final_response()
        assert len(wire.requests) == 2
        tail = json.loads(wire.requests[-1].content)
        assert tail["previous_response_id"] == turns[0]["id"]
        assert [part["type"] for part in tail["input"]] == ["function_call_output"]


async def test_tight_budget_can_fold_obsolete_position_before_withdrawal():
    session, delivery = _session()
    first = _user("old")
    await _send(session, [first])
    delivery.stage(KEY, None)
    delivery.budget = 200

    class Fold:
        async def __call__(self, messages, context):
            return compaction.set_excluded(messages[0], excluded=True, reason="fold")

    sent = await _send(session, [first, _user("next")], strategy=Fold())
    assert len(sent) == 1 and "next" in str(sent[0])
    assert Ledger.load(session.state["chrys_history"]).targets[0].text is None


async def test_projection_cost_does_not_become_fixed_overhead():
    session, delivery = _session()
    delivery.stage(KEY, "A" * 1300)
    strategy = UnifiedContextStrategy(max_context_tokens=2200)
    raw = [_user("go")]
    sent = await _send(session, raw, strategy=strategy)
    estimate = strategy.estimated_context_input_tokens
    strategy.calibrate(estimate)
    assert await _send(session, raw, strategy=strategy) == sent
    assert strategy.estimated_context_input_tokens == estimate


async def test_restore_stamping_preserves_original_placement():
    session, _ = _session()
    raw = [_user("go")]
    first = await _send(session, raw)
    stamp_history_item_ids({"messages": raw})
    next_request = await _send(session, [*raw, _user("next")])
    assert next_request[:-1] == first


@pytest.mark.parametrize("retained", [None, False, True], ids=["retry", "continue", "continue-partial"])
async def test_disconnect_poll_rollback_and_resume(retained):
    session, delivery = _session()
    state = session.state.setdefault("chrys_history", {})
    rollback = HistoryRollback(
        session, snapshot_caller=lambda: None, restore_caller=lambda value: None, history_state=lambda: state
    )
    before = rollback.snapshot()
    opts = {"store": True, "background": True}
    failure = replace(blocking(status="in_progress"), breaks_off=True)
    async with responses_client(blocking(status="in_progress"), failure) as (client, wire):
        with pytest.raises(ChatClientException, match="Connection"):
            await InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client)).get_response(
                [_user("go")], options=opts, client_kwargs={"session": session}
            )
        assert [r.method for r in wire.requests] == ["POST", "GET"]
    continuation = session.response_continuation
    assert continuation is not None and Ledger.load(state) == Ledger()
    if retained is None:
        rollback.restore(before)
    else:
        delivery.finish_interrupted(session, retained=retained)
        assert not delivery.commit(session, continuation.request_snapshot.request_id)
        assert len(Ledger.load(state).placements) == int(retained)
    delivery.stage(KEY, "staged-during-disconnect")
    delivery.budget = 0
    async with responses_client(blocking(resp_message("msg_1", "ok"))) as (client, wire):
        await InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client)).get_response(
            [_user("go")],
            options={**opts, "continuation_token": continuation.token},
            client_kwargs={"session": session},
        )
        assert [r.method for r in wire.requests] == ["GET"]
    [position] = Ledger.load(state).placements
    assert position.confirmed and position.target.text == "fail-A"
    assert position.occurrence == continuation.request_snapshot.messages[-1].occurrence_id
    assert session.service_prefix.confirmed_snapshot.request_id == continuation.request_snapshot.request_id
    delivery.budget = 500
    assert "staged-during-disconnect" in str(await _send(session, [_user("next")]))
    assert not delivery.commit(session, continuation.request_snapshot.request_id)


@pytest.mark.parametrize("retained", [True, False])
async def test_interrupted_stream_keeps_only_retained_origin(retained):
    session, delivery = _session()
    raw = [_user("go")]
    reply = Script().started().text(0, "msg_1", "part").breaks_off().reply()
    snapshots = []

    def remember(token):
        if token:
            snapshots.append(session.response_continuation.request_snapshot)

    async with responses_client(reply) as (client, _):
        run = InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client)).get_response(
            raw,
            stream=True,
            options={"store": True, "background": True},
            client_kwargs={"session": session, "continuation_token_observer": remember},
        )
        with pytest.raises(ChatClientException, match="Connection"):
            async for _ in run:
                pass
    delivery.finish_interrupted(session, retained=retained)
    ledger = Ledger.load(session.state["chrys_history"])
    assert not delivery.commit(session, snapshots[0].request_id)
    if retained:
        [position] = ledger.placements
        assert not position.confirmed and position.occurrence == snapshots[0].messages[-1].occurrence_id
    else:
        assert ledger == Ledger()
    from chrys.foundation.models.invocations import InvocationOrigin
    from chrys.service.extension_context import DynamicContext

    notifications = []

    async def publish(event):
        notifications.append(event)

    class Replay(DynamicContext):
        async def collect(self, plan, messages):
            return plan

    delivery.source = Replay(None, InvocationOrigin("turn", "s", "turn", None), publish)
    replay = await _send(session, [*raw, _user("next")])
    assert sum("fail-A" in str(item) for item in replay) == int(retained)
    assert all(p.confirmed for p in Ledger.load(session.state["chrys_history"]).placements)
    await _send(session, [*raw, _user("again")])
    assert [(event.key, event.version) for event in notifications] == [("latest", 1)] * int(retained)


async def test_unknown_prefix_cannot_silently_drop_a_withdrawal():
    session, delivery = _session()
    await _send(session, [_user("go")])
    delivery.stage(KEY, None)
    async with responses_client() as (client, wire):
        with pytest.raises(ValueError, match="Unknown context prefix"):
            await InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client)).get_response(
                [_user("next")],
                options={"store": True, "conversation_id": "resp_unknown"},
                client_kwargs={"session": session},
            )
        assert wire.requests == []


@pytest.mark.parametrize("row", ["target", "placement"])
async def test_removing_an_existing_display_invalidates_the_receipt(row):
    from chrys.kernel.context_delivery import STATE_KEY

    session, delivery = _session()
    await _send(session, [_user("go")])
    record = session.state["chrys_history"][STATE_KEY]
    target = record["targets"][0] if row == "target" else record["placements"][0]["target"]
    target["display"] = "Tests pending"
    attempt = delivery.begin(session, False, None)
    projection, _ = attempt.prepare({}, len).project([_user("later")])
    attempt.bind("late", projection)
    del target["display"]
    assert delivery.commit(session, "late") is None


async def test_replay_of_original_schema_without_optional_display():
    from chrys.kernel.context_delivery import STATE_KEY

    session, delivery = _session()
    messages = [_user("go")]
    sent = await _send(session, messages)
    history = session.state["chrys_history"]
    record = history[STATE_KEY]
    # The first schema-1 writer predates optional presentation labels.
    del record["targets"][0]["display"]
    del record["placements"][0]["target"]["display"]

    delivery.stage(KEY, None)
    withdrawn = await _send(session, messages)
    assert withdrawn[:-1] == sent and "withdraw" in str(withdrawn[-1])
    assert Ledger.load(history).targets[0].text is None


def test_repeated_delivery_keeps_unchanged_records_and_rejects_stale_receipts():
    from chrys.kernel.context_delivery import STATE_KEY

    session, delivery = _session()
    messages = [_user("go")]

    def submit():
        attempt = delivery.begin(session, False, None)
        projection, _ = attempt.prepare({}, len).project(messages)
        attempt.bind("request", projection)
        return delivery.commit(session, "request")

    assert submit()
    history = session.state["chrys_history"]
    original = history[STATE_KEY]
    assert submit()
    assert history[STATE_KEY] is original
    rollback = HistoryRollback(
        session, snapshot_caller=lambda: None, restore_caller=lambda value: None, history_state=lambda: history
    )
    snapshot = rollback.snapshot()
    for _ in range(2):
        attempt = delivery.begin(session, False, None)
        projection, _ = attempt.prepare({}, len).project(messages)
        attempt.bind("late", projection)
        history[STATE_KEY]["placements"][0]["target"]["text"] = "changed"
        assert delivery.commit(session, "late") is None
        rollback.restore(snapshot)
        assert Ledger.load(history) == attempt.baseline
        assert history[STATE_KEY]["placements"][0]["target"]["text"] == "fail-A"


def test_cancelled_attempt_cannot_install_an_encoding_receipt():
    session, delivery = _session()
    attempt = delivery.begin(session, False, None)
    projection, _ = attempt.prepare({}, len).project([_user("go")])
    delivery.cancel()
    with pytest.raises(ValueError, match="Obsolete"):
        attempt.bind("late", projection)
    assert not delivery.commit(session, "late")


async def test_engine_delivers_context_without_a_synthetic_user_turn(agent_engine, monkeypatch):
    from chrys.foundation.events.types import InvocationMessage
    from chrys.kernel import Agent
    from tests.support.mock_provider_turns import mock_provider_profile, run_mock_provider_turn

    sessions = []
    original = Agent.create_session

    def fixed(agent, *, session_id=None, scope_fingerprint=None):
        session = original(agent, session_id=session_id, scope_fingerprint=scope_fingerprint)
        session.context_delivery = ContextDelivery()
        session.context_delivery.stage(KEY, "failed-case-A")
        sessions.append(session)
        return session

    monkeypatch.setattr(Agent, "create_session", fixed)

    def respond(request):
        return httpx.Response(200, json=cc_text("done", response_id="chat_1"))

    turn = await run_mock_provider_turn(
        agent_engine, monkeypatch, mock_provider_profile("openai", stream=False), respond
    )
    assert isinstance(turn.terminal, InvocationMessage)
    [request] = turn.requests
    assert "failed-case-A" in str(json.loads(request.content)["messages"][-1])
    [history] = [s.state["chrys_history"] for s in sessions if "chrys_history" in s.state]
    assert len(Ledger.load(history).placements) == 1
    assert not any("failed-case-A" in m.text for m in history["messages"])


async def test_tighter_budget_keeps_replay_and_requires_invalidation():
    session, delivery = _session()
    raw = [_user("go")]
    original = await _send(session, raw)
    delivery.budget = 1
    assert await _send(session, raw) == original
    delivery.stage(KEY, None)
    with pytest.raises(ValueError, match="invalidate stale"):
        await _send(session, raw)


@pytest.mark.parametrize("results", [("a",), ("a", "a"), ("a", "c")])
async def test_incomplete_or_wrong_tool_batch_does_not_send(results):
    session, _ = _session()
    raw = [
        _user("go"),
        Message("assistant", [Content.from_function_call(i, "echo", arguments={"text": i}) for i in ("a", "b")]),
        Message("tool", [Content.from_function_result(i, result="ok") for i in results]),
    ]
    with pytest.raises(ValueError, match="Incomplete tool batch"):
        await _send(session, raw)


@pytest.mark.parametrize("case", ["unstamped", "different_call", "different_result", "two_results"])
async def test_repeated_call_id_requires_one_proven_execution(case):
    from chrys.foundation.trajectory.ids import new_analytics_id
    from chrys.foundation.trajectory.metadata import stamp_operation_id

    session, _ = _session()
    calls = [Content.from_function_call("a", "echo", arguments={}) for _ in range(2)]
    results = [Content.from_function_result("a", result="ok") for _ in range(2 if case == "two_results" else 1)]
    if case != "unstamped":
        operation = new_analytics_id()
        for item in [*calls, *results]:
            stamp_operation_id(item.additional_properties, operation)
        if case == "different_call":
            stamp_operation_id(calls[1].additional_properties, new_analytics_id())
        elif case == "different_result":
            stamp_operation_id(results[0].additional_properties, new_analytics_id())
    with pytest.raises(ValueError, match=r"Ambiguous tool batch|Mismatched tool execution"):
        await _send(session, [_user("go"), Message("assistant", calls), Message("tool", results)])


@pytest.mark.parametrize("order", [(0, 1), (0,), (1, 0), (0, 1, 0)])
def test_empty_call_ids_pair_in_dispatch_order(order):
    from chrys.foundation.trajectory.ids import new_analytics_id
    from chrys.foundation.trajectory.metadata import stamp_operation_id
    from chrys.kernel.context_plan import _boundaries

    calls = [Content.from_function_call("", "echo", arguments={}) for _ in range(2)]
    results = [Content.from_function_result("", result="ok") for _ in calls]
    for call, result in zip(calls, results, strict=True):
        operation = new_analytics_id()
        for item in (call, result):
            stamp_operation_id(item.additional_properties, operation)
    outputs = Message("tool", [results[i] for i in order])
    messages = [Message("assistant", calls), outputs]
    if order == (0, 1):
        assert list(_boundaries(messages, ()).values()) == [outputs]
    else:
        with pytest.raises(ValueError, match=r"Incomplete tool batch|Mismatched tool execution"):
            _boundaries(messages, ())


async def test_final_override_fails_without_recording_delivery():
    class Override(ResponsesApiClient):
        def _finalize_request(self, request):
            super()._finalize_request(request)
            request["input"] = []

    session, _ = _session()
    async with responses_client(client_type=Override) as (client, wire):
        with pytest.raises(ValueError, match="insertion boundary"):
            await InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client)).get_response(
                [_user("go")], client_kwargs={"session": session}
            )
        assert not wire.requests
    assert Ledger.load(session.state["chrys_history"]) == Ledger()


async def _stored_request(session, msg, strategy=None):
    opts = {"store": True, "max_tokens": 512}
    if session.service_prefix:
        opts["conversation_id"] = session.service_prefix.handle
    async with responses_client(blocking(resp_message("msg_1", "ok"))) as (client, wire):
        await InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client)).get_response(
            [msg],
            options=opts,
            client_kwargs={"session": session},
            compaction_strategy=strategy,
            tokenizer=strategy.tokenizer if strategy else None,
        )
        return json.loads(wire.requests[0].content)


async def _stored(session, msg, strategy=None):
    return (await _stored_request(session, msg, strategy))["input"]


@pytest.mark.parametrize("update", [False, True])
async def test_stored_placement_is_counted_once_per_request(update):
    session, delivery = _session()
    await _stored(session, _user("one"))
    prefix = session.service_prefix
    if update:
        delivery.stage(KEY, "replacement" * 120)
    counted = []

    def count(text):
        counted.append(text)
        return len(text)

    attempt = delivery.begin(session, False, prefix)
    plan = attempt.prepare({"store": True, "conversation_id": prefix.handle}, count)
    [placement] = plan.remote.placements
    messages = [_user("two")]
    reserve = plan.reserve(messages)
    projection, _ = plan.project(messages)
    assert plan.remote.tokens == plan.remote.native_tokens + placement.cost(len)
    assert counted.count(placement.rendered) == 1
    if update:
        [replacement] = projection.additions
        assert replacement.action == "update"
        assert counted.count(replacement.rendered) == 1
        assert plan.remote.tokens < reserve < projection.tokens
        assert projection.tokens == plan.remote.tokens + replacement.cost(len)
        assert projection.local_tokens == replacement.cost(len)
    else:
        assert reserve == plan.remote.tokens == projection.tokens


@pytest.mark.parametrize("scenario", ["empty", "optional", "replay"])
async def test_only_extension_replay_can_reject_an_overfull_native_prefix(scenario):
    session = AgentSession(scope_fingerprint="scope")
    delivery = ContextDelivery()
    session.context_delivery = delivery
    if scenario == "replay":
        delivery.stage(KEY, "already stored")
    await _stored(session, _user("U   " * 6000))
    prefix = session.service_prefix
    assert prefix is not None
    if scenario == "optional":
        delivery.stage(KEY, "optional update")
    strategy = UnifiedContextStrategy(max_context_tokens=4096)
    if scenario == "replay":
        with pytest.raises(ValueError, match="Context replay exceeds"):
            await _stored(session, _user("two"), strategy)
    else:
        body = await _stored_request(session, _user("two"), strategy)
        assert body["previous_response_id"] == prefix.handle
        assert body["max_output_tokens"] == ResponsesApiClient.MIN_OUTPUT_CAP_TOKENS
        assert "optional update" not in str(body["input"])
        assert strategy.estimated_context_input_tokens > strategy.max_context_tokens


async def test_remote_context_counts_against_model_window():
    session, delivery = _session()
    strategy = UnifiedContextStrategy(max_context_tokens=4096)
    delivery.stage(KEY, "A   " * 2400)
    await _stored(session, _user("one"), strategy)
    first_cost = strategy.estimated_context_input_tokens
    strategy.calibrate(first_cost)
    delivery.stage(KEY, "B   " * 2400)
    second = await _stored(session, _user("two"), strategy)
    assert 'action="invalidate"' in str(second[-1])
    assert first_cost < strategy.estimated_context_input_tokens < 4096 - 512
    assert Ledger.load(session.state["chrys_history"]).targets[0].text == "B   " * 2400


async def test_remote_context_counts_against_delivery_budget_on_switch_to_local():
    session, delivery = _session()
    delivery.budget = 550
    first, second = _user("one"), _user("two")
    delivery.stage(KEY, "A" * 245)
    await _stored(session, first)
    delivery.stage(("main", "build", "latest"), "B" * 245)
    assert "B" * 245 not in str(await _stored(session, second))
    delivery.stage(KEY, None)
    local = await _send(session, [first, Message("assistant", ["ok"]), second, _user("three")])
    assert 'action="withdraw"' in str(local[-1])


async def test_embedded_tool_result_ends_the_batch():
    session, _ = _session()
    call = Content.from_function_call("a", "echo", arguments={"text": "A"})
    result = Content.from_function_result("a", result="OK")
    sent = await _send(session, [_user("go"), Message("assistant", [call, result])])
    assert sent[-2]["type"] == "function_call_output"
    assert "fail-A" in str(sent[-1])


async def test_orphan_embedded_result_is_rejected():
    session, _ = _session()
    result = Content.from_function_result("a", result="OK")
    with pytest.raises(ValueError, match="Orphan tool result"):
        await _send(session, [_user("go"), Message("assistant", [result])])


async def test_request_cannot_move_slot_before_its_anchor():
    class Move(ResponsesApiClient):
        def _finalize_request(self, request):
            super()._finalize_request(request)
            request["input"].insert(0, request["input"].pop())

    session, _ = _session()
    async with responses_client(blocking(resp_message("msg_1", "ok")), client_type=Move) as (client, wire):
        with pytest.raises(ValueError, match="insertion boundary"):
            await InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client)).get_response(
                [_user("go")], client_kwargs={"session": session}
            )
        assert not wire.requests
    assert Ledger.load(session.state["chrys_history"]) == Ledger()


async def test_override_with_all_updates_deferred_is_rejected():
    session, delivery = _session()
    delivery.budget = 1
    wire = ScriptedWire([json_reply(cc_text("ok", response_id="chat_1"))])
    http = httpx.AsyncClient(transport=wire.transport, trust_env=False)
    client = ChatCompletionsClient(
        model="test",
        sdk_client=AsyncOpenAI(api_key="sk-test", base_url="https://test.invalid/v1", http_client=http, max_retries=0),
    )
    try:
        with pytest.raises(ValueError, match="overrides context"):
            await InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client)).get_response(
                [_user("original")],
                options={"messages": [{"role": "user", "content": "other"}]},
                client_kwargs={"session": session},
            )
        assert not wire.requests
    finally:
        await client.aclose()


async def test_only_final_valid_update_changes_a_version():
    session, delivery = _session()
    raw = [_user("go")]
    first = await _send(session, raw)
    delivery.stage(KEY, "changed")
    delivery.stage(KEY, "fail-A")
    assert await _send(session, raw) == first
    delivery.stage(KEY, None)
    delivery.stage(KEY, "new")
    delivery.stage(KEY, "x" * 4001)
    await _send(session, raw)
    assert [(p.target.version, p.target.text) for p in Ledger.load(session.state["chrys_history"]).placements] == [
        (1, "fail-A"),
        (2, "new"),
    ]


@pytest.mark.parametrize("size", [3994, 3995, 4000, 4001])
async def test_body_limit_excludes_message_overhead(size):
    session, delivery = _session()
    strategy = UnifiedContextStrategy(max_context_tokens=16000)
    text = "a" * (size * 4)
    assert strategy.tokenizer.count_tokens(text) == size
    delivery.stage(KEY, text)
    sent = await _stored(session, _user("go"), strategy)
    assert (text in str(sent)) == (size <= 4000)


@pytest.mark.parametrize("action", ["update", "invalidate"])
async def test_summary_cannot_revive_an_update_when_a_retained_correction_is_folded(action):
    session, delivery = _session()
    raw = [_user("go")]
    await _send(session, raw)
    raw.extend(
        [
            Message("assistant", [Content.from_function_call("a", "echo", arguments={"text": "A"})]),
            Message("tool", [Content.from_function_result("a", result="OK")]),
        ]
    )
    delivery.budget = 460
    delivery.stage(KEY, "correct-B" * (320 if action == "invalidate" else 1))
    reply = Script().started().text(0, "msg_1", "part").breaks_off().reply()
    async with responses_client(reply) as (client, _):
        run = InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client)).get_response(
            raw, stream=True, options={"store": False}, client_kwargs={"session": session}
        )
        with pytest.raises(ChatClientException, match="Connection"):
            async for _ in run:
                pass
    assert delivery.finish_interrupted(session, retained=True)
    first, correction = Ledger.load(session.state["chrys_history"]).placements
    assert first.confirmed and not correction.confirmed and correction.action == action

    for message in raw[1:]:
        compaction.set_excluded(message, excluded=True, reason="budget_tool_removal")
    raw.append(_user("next"))
    UnifiedContextStrategy(max_context_tokens=8192)._reset_stale_exclusions(raw)
    visible = tuple(compaction.project_included_messages(raw))
    plan = delivery.begin(session, False, None).prepare({}, len)
    assert ContextReplay.capture(plan, visible) is None
    main, _ = plan.project(visible)
    assert main.replay == (first,)
    assert [p.action for p in main.additions] == [action]


async def test_reactivated_target_cannot_replay_a_retired_version_in_a_summary():
    session, delivery = _session()
    raw = [_user("go")]
    await _send(session, raw)
    # Activation without a usable snapshot retires v1 before the producer
    # publishes v3. The side call cannot send the missing correction itself.
    Ledger.withdraw(session.state["chrys_history"], {KEY[1]})
    delivery.stage(KEY, "fresh")
    plan = delivery.begin(session, False, None).prepare({}, len)
    assert ContextReplay.capture(plan, tuple(raw)) is None
    main = await _send(session, raw)
    assert "fresh" in str(main[-1])


class _FoldToolBatch:
    async def __call__(self, messages, context):
        for msg in messages[1:3]:
            compaction.set_excluded(msg, excluded=True, reason="fold")
        return True


async def test_summary_rejects_a_restored_update_superseded_by_a_deferred_target():
    session, delivery = _session()
    raw = [
        _user("go"),
        Message("assistant", [Content.from_function_call("a", "echo", arguments={"text": "A"})]),
        Message("tool", [Content.from_function_result("a", result="OK")]),
    ]
    assert "fail-A" in str((await _send(session, raw))[-1])
    raw.append(_user("follow-up"))
    delivery.budget = 460
    delivery.stage(KEY, "correction" * 340)
    # While the replacement is only staged, the last committed prefix is valid.
    plan = delivery.begin(session, False, None).prepare({}, len)
    assert isinstance(ContextReplay.capture(plan, tuple(raw)), ContextReplay)

    folded = await _send(session, raw, strategy=_FoldToolBatch())
    assert "fail-A" not in str(folded)
    ledger = Ledger.load(session.state["chrys_history"])
    assert [t.version for t in ledger.targets] == [2]
    assert [p.target.version for p in ledger.placements] == [1]

    # The previous request committed v2 but could not afford to deliver it.
    raw.append(_user("next"))
    strategy = UnifiedContextStrategy(max_context_tokens=8192)
    strategy._reset_stale_exclusions(raw)
    plan = delivery.begin(session, False, None).prepare({}, len)
    assert ContextReplay.capture(plan, tuple(raw)) is None
    restored = await _send(session, raw, strategy=strategy)
    assert 'action="invalidate"' in str(restored[-1])


@pytest.mark.parametrize("replacement", [None, "correct-C"])
async def test_reappearing_tool_batch_cannot_revive_stale_target(replacement):
    session, delivery = _session()
    raw = [_user("go")]
    await _send(session, raw)
    raw.extend(
        [
            Message("assistant", [Content.from_function_call("a", "echo", arguments={"text": "A"})]),
            Message("tool", [Content.from_function_result("a", result="OK")]),
        ]
    )
    delivery.stage(KEY, "fail-B")
    await _send(session, raw)

    delivery.stage(KEY, replacement)
    folded = await _send(session, raw, strategy=_FoldToolBatch())
    expected = replacement or 'action="withdraw"'
    assert expected in str(folded[-1])
    raw.append(_user("next"))

    # A restored tool slot follows the newer user slot on the wire. Only the main
    # request can append a correction. A read-only side call must use the slice.
    from copy import deepcopy

    snapshot = deepcopy(raw)
    UnifiedContextStrategy(max_context_tokens=8192)._reset_stale_exclusions(snapshot)
    plan = delivery.begin(session, False, None).prepare({}, len)
    assert ContextReplay.capture(plan, tuple(snapshot)) is None
    restored = await _send(session, raw, strategy=UnifiedContextStrategy(max_context_tokens=8192))
    assert "fail-B" in str(restored)
    assert expected in str(restored[-1])
    assert await _send(session, raw) == restored


@pytest.mark.parametrize("long_reply", [False, True])
async def test_remote_native_history_costs_model_window_only(long_reply):
    session, delivery = _session()
    strategy = UnifiedContextStrategy(max_context_tokens=4096)
    long_text = "X   " * 2300
    async with responses_client(blocking(resp_message("msg_0", long_text if long_reply else "ok"))) as (client, _):
        await InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client)).get_response(
            [_user("one" if long_reply else long_text)],
            options={"store": True},
            client_kwargs={"session": session},
            compaction_strategy=strategy,
            tokenizer=strategy.tokenizer,
        )
    strategy.calibrate(strategy.estimated_context_input_tokens)
    delivery.stage(KEY, "B   " * 2100)
    delivery.budget = 2400
    second = await _stored(session, _user("two"), strategy)
    assert 'action="invalidate"' in str(second[-1])
    assert 2300 < strategy.estimated_context_input_tokens < 4096
    # With a larger model the same extension budget admits the pending body.
    third = await _stored(session, _user("three"), UnifiedContextStrategy(max_context_tokens=8192))
    assert "B   " * 2100 in str(third[-1])


async def test_strategy_tokenizer_applies_when_client_has_none():
    session, delivery = _session()
    delivery.stage(KEY, "a" * 16000)
    sent = await _send(session, [_user("go")], strategy=UnifiedContextStrategy(max_context_tokens=16000))
    assert "a" * 16000 in str(sent)


@pytest.mark.parametrize("nested", [False, True])
async def test_finalize_cannot_replace_remote_prefix(nested):
    class Override(ResponsesApiClient):
        def _finalize_request(self, request):
            super()._finalize_request(request)
            if nested:
                request["extra_body"] = {"previous_response_id": "resp_other"}
            else:
                del request["previous_response_id"]

    session, _ = _session()
    await _stored(session, _user("one"))
    opts = {"store": True, "conversation_id": session.service_prefix.handle}
    async with responses_client(blocking(resp_message("msg_2", "ok")), client_type=Override) as (client, wire):
        with pytest.raises(ValueError, match="context prefix"):
            await InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client)).get_response(
                [_user("two")], options=opts, client_kwargs={"session": session}
            )
        assert not wire.requests


async def test_strategy_tokenizer_includes_fixed_instructions_before_admission():
    session, delivery = _session()
    delivery.stage(KEY, "B   " * 2100)
    strategy = UnifiedContextStrategy(max_context_tokens=4096)
    async with responses_client(blocking(resp_message("msg_1", "ok"))) as (client, wire):
        await InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client)).get_response(
            [_user("go")],
            options={"store": False, "max_tokens": 512, "instructions": "X   " * 2300},
            client_kwargs={"session": session},
            compaction_strategy=strategy,
        )
        body = json.loads(wire.requests[0].content)
        assert len(body["input"]) == 1
        assert body["instructions"] == "X   " * 2300
        assert 2300 < strategy.estimated_context_input_tokens < 4096 - 512


async def test_remote_image_preserves_its_size_estimate_across_deltas():
    from tests.support.images import image_bytes

    session, delivery = _session()
    strategy = UnifiedContextStrategy(max_context_tokens=4096)
    image = Content.from_data(image_bytes(size=(1920, 1080)), "image/png")
    await _stored(session, Message("user", ["one", image]), strategy)
    first_cost = strategy.estimated_context_input_tokens
    strategy.calibrate(first_cost)
    await _stored(session, _user("two"), strategy)
    delivery.stage(KEY, "B   " * 2300)
    sent = await _stored(session, _user("three"), strategy)
    assert 'action="invalidate"' in str(sent[-1])
    assert first_cost < strategy.estimated_context_input_tokens < 4096 - 512


async def test_compaction_cannot_change_the_frozen_budget_or_targets():
    session, delivery = _session()
    first = _user("one")

    class ChangeDuringFold:
        async def __call__(self, messages, context):
            delivery.stage(KEY, "fail-B")
            delivery.budget = 1
            return False

    sent = await _send(session, [first], strategy=ChangeDuringFold())
    assert "fail-A" in str(sent[-1]) and "fail-B" not in str(sent)
    delivery.budget = 500
    next_request = await _send(session, [first, _user("two")])
    assert "fail-B" in str(next_request[-1])


async def test_finalizer_cannot_rewrite_the_native_anchor_in_place():
    class Rewrite(ResponsesApiClient):
        def _finalize_request(self, request):
            super()._finalize_request(request)
            request["input"][0]["content"][0]["text"] = "changed"

    session, _ = _session()
    async with responses_client(blocking(resp_message("msg_1", "ok")), client_type=Rewrite) as (client, wire):
        with pytest.raises(ValueError, match="insertion boundary"):
            await InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client)).get_response(
                [_user("original")], client_kwargs={"session": session}
            )
        assert not wire.requests
    assert Ledger.load(session.state["chrys_history"]) == Ledger()


async def test_remote_budget_recounts_escaped_native_text():
    session, _ = _session()
    first = await _stored(session, _user("one\udc80"))
    assert first[0]["content"][0]["text"] == r"one\udc80"
    second = await _stored(session, _user("two"))
    assert len(second) == 1 and second[0]["content"][0]["text"] == "two"


@pytest.mark.parametrize("client_type", [ChatCompletionsClient, DeepSeekChatCompletionsClient])
async def test_embedded_chat_result_is_a_tool_message_before_the_update(client_type):
    session, _ = _session()
    call = Content.from_function_call("a", "echo", arguments={"text": "A"})
    result = Content.from_function_result("a", result="OK")
    raw = [_user("go"), Message("assistant", [call, result])]
    wire = ScriptedWire([json_reply(cc_text("ok", response_id="chat_1"))] * 2)
    http = httpx.AsyncClient(transport=wire.transport, trust_env=False)
    sdk = AsyncOpenAI(api_key="sk-test", base_url="https://test.invalid/v1", http_client=http, max_retries=0)
    client = client_type(model="test", sdk_client=sdk)
    try:
        for owner in (session, AgentSession()):
            await InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client)).get_response(
                raw, options={"tools": [_make_tool()]}, client_kwargs={"session": owner}
            )
        sent, native = [json.loads(request.content)["messages"] for request in wire.requests]
        assert sent[:-1] == native
        assert sent[-2] == {"role": "tool", "tool_call_id": "a", "content": "OK"}
        assert "fail-A" in str(sent[-1])
    finally:
        await client.aclose()


async def test_restore_recovers_image_budget_with_the_original_service_prefix():
    from tests.support.images import image_bytes

    session, delivery = _session()
    strategy = UnifiedContextStrategy(max_context_tokens=4096)
    image = Content.from_data(image_bytes(size=(1920, 1080)), "image/png")
    await _stored(session, Message("user", ["one", image]), strategy)
    strategy.calibrate(strategy.estimated_context_input_tokens)
    state = session.state["chrys_history"]
    rollback = HistoryRollback(
        session, snapshot_caller=lambda: None, restore_caller=lambda value: None, history_state=lambda: state
    )
    saved = rollback.snapshot()
    await _send(session, [_user("separate")])
    delivery.cancel()
    rollback.restore(saved)
    delivery.stage(KEY, "B   " * 2300)
    sent = await _stored(session, _user("again"), strategy)
    assert 'action="invalidate"' in str(sent[-1])


async def test_projection_failure_is_transient_for_fixed_overhead():
    session, delivery = _session()
    strategy = UnifiedContextStrategy(max_context_tokens=8192)
    delivery.stage(KEY, "A   " * 1800)
    orphan = Message("assistant", [Content.from_function_result("unmatched", result="OK")])
    with pytest.raises(ValueError, match="Orphan tool result"):
        await _send(session, [_user("go"), orphan], strategy=strategy)
    delivery.cancel()
    await _send(session, [_user("next")], strategy=strategy)
    assert strategy.estimated_context_input_tokens < 100


async def test_late_attach_uses_default_agents_local_shadow():
    from chrys.kernel import Agent

    async with responses_client(
        blocking(resp_message("msg_1", "first answer")), blocking(resp_message("msg_2", "ok"))
    ) as (client, wire):
        agent = Agent(client=InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client)), name="sample")
        session = agent.create_session()
        await agent.run("first", options={"store": True}, session=session)
        assert session.service_session_id and session.service_prefix is None
        session.context_delivery = ContextDelivery()
        session.context_delivery.stage(KEY, "update-B")
        await agent.run("next", options={"store": True}, session=session)
    body = json.loads(wire.requests[1].content)
    assert "previous_response_id" not in body
    assert "first answer" in str(body["input"]) and "update-B" in str(body["input"][-1])


@pytest.mark.parametrize("scope", [None, "scope"])
@pytest.mark.parametrize("switch", [False, True])
async def test_remote_only_session_cannot_replace_its_missing_prefix_with_a_local_suffix(scope, switch):
    from chrys.kernel import Agent, ServiceFallbackHistoryProvider
    from chrys.service.state.serializers import deserialize_state, serialize_state

    replies = [blocking(resp_message("msg_1", "first answer"))] if switch else []
    replies.append(blocking(resp_message("msg_2", "answer from remote")))
    async with responses_client(*replies) as (client, wire):
        agent = Agent(client=InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client)), name="sample")
        options = {"store": True}
        if switch:
            session = agent.create_session(scope_fingerprint=scope)
            await agent.run("first", options=options, session=session)
            options = {**options, "conversation_id": "resp_earlier"}
        else:
            session = agent.get_session("resp_earlier", scope_fingerprint=scope)
        await agent.run("next", options=options, session=session)
        assert json.loads(wire.requests[-1].content)["previous_response_id"] == "resp_earlier"
        source = ServiceFallbackHistoryProvider.DEFAULT_SOURCE_ID
        state = session.state[source]
        assert state["messages"]
        session.state[source] = deserialize_state(serialize_state(state))
        session.context_delivery = ContextDelivery()
        session.context_delivery.stage(KEY, "update-B")
        with pytest.raises(ValueError, match="Unknown context prefix"):
            await agent.run("continue", options={"store": True}, session=session)
        assert len(wire.requests) == len(replies)


async def test_cleared_remote_handle_does_not_authorize_replaying_unrelated_history():
    from chrys.kernel import Agent

    async with responses_client(
        blocking(resp_message("msg_1", "remote history")),
        blocking(resp_message("msg_2", "fresh response")),
    ) as (client, wire):
        agent = Agent(client=InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client)), name="sample")
        session = agent.get_session("resp_earlier")
        await agent.run("first", options={"store": True}, session=session)
        await agent.run(
            "second", options={"store": True, "extra_body": {"previous_response_id": None}}, session=session
        )
        fresh = json.loads(wire.requests[-1].content)
        assert not fresh.get("previous_response_id") and "remote history" not in str(fresh["input"])
        session.context_delivery = ContextDelivery()
        with pytest.raises(ValueError, match="Unknown context prefix"):
            await agent.run("third", options={"store": True}, session=session)
        assert len(wire.requests) == 2


@pytest.mark.parametrize("late_attach", [False, True])
async def test_reopened_stored_session_replays_once_then_resumes(agent_engine, monkeypatch, tmp_path, late_attach):
    from chrys.foundation.config.settings import Settings
    from chrys.foundation.events.bus import EventBus
    from chrys.foundation.events.types import SessionNew, SessionRestore, UserMessage
    from chrys.kernel import Agent
    from chrys.service.llm import clients
    from chrys.service.profiles.agents.schema import AgentProfile, ModelConfig, ToolsConfig
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from tests.support.mock_provider_turns import mock_provider_profile
    from tests.support.waiting import await_run_task_chain
    from tests.support.wire_cases._kit import resp_response

    requests = []
    original = Agent.create_session

    def create(agent, **kwargs):
        session = original(agent, **kwargs)
        session.context_delivery = ContextDelivery()
        return session

    def respond(request):
        requests.append(json.loads(request.content))
        n = len(requests)
        body = resp_response(response_id=f"resp_{n}", output=[resp_message(f"msg_{n}", f"answer-{n}")])
        return httpx.Response(200, json=body)

    if not late_attach:
        monkeypatch.setattr(Agent, "create_session", create)
    monkeypatch.setattr(
        clients,
        "_build_profile_http_client",
        lambda *a, **kw: httpx.AsyncClient(transport=httpx.MockTransport(respond)),
    )
    model = mock_provider_profile("openai", api_style="responses", stream=False, chat_options='{"store":true}')
    registry = ModelProfileRegistry()
    registry.register(model)
    bus = EventBus()
    engine = agent_engine(
        bus,
        settings=Settings(model_profile=model.id),
        model_registry=registry,
        state_store=JsonFileStateStore(tmp_path),
    )
    await engine.start(
        AgentProfile(name="sample", model=ModelConfig(profile_id=model.id), tools=ToolsConfig(builtins=[]))
    )

    async def turn(text):
        await bus.publish(UserMessage(text=text))
        await await_run_task_chain(engine, turn_state=engine.turns.turn_state)

    if not late_attach:
        engine.current.require_loaded().bindings.backend.session.context_delivery.stage(KEY, "update-A")
    await turn("first")
    sid = engine.session.session_id
    assert engine.current.require_loaded().bindings.backend.service_session_id == "resp_1"
    await bus.publish(SessionNew())
    await bus.publish(SessionRestore(session_id=sid, apply_saved_model=True))
    assert engine.session.session_id == sid
    backend = engine.current.require_loaded().bindings.backend
    if late_attach:
        assert backend.service_session_id == "resp_1" and backend.service_prefix is None
        backend.session.context_delivery = ContextDelivery()
    backend.session.context_delivery.stage(KEY, "update-B")
    await turn("second")
    assert len(requests) == 2
    assert "previous_response_id" not in requests[1]
    replay = str(requests[1]["input"])
    assert "answer-1" in replay and replay.count("update-B") == 1
    assert replay.count("update-A") == (0 if late_attach else 1)
    await turn("third")
    assert requests[2]["previous_response_id"] == "resp_2"
    assert "update-" not in str(requests[2]["input"])


@pytest.mark.parametrize("cap", [512, 1024, 32000])
async def test_optional_body_respects_useful_output_and_is_retried(cap):
    session, delivery = _session()
    delivery.stage(KEY, "B   " * 3896)
    strategy = UnifiedContextStrategy(max_context_tokens=4096)
    async with responses_client(blocking(resp_message("msg_1", "ok"))) as (client, wire):
        await InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client)).get_response(
            [_user("U   " * 120)],
            options={"store": False, "max_tokens": cap},
            client_kwargs={"session": session},
            compaction_strategy=strategy,
        )
        body = json.loads(wire.requests[0].content)
    assert body["max_output_tokens"] >= min(cap, 1024)
    assert len(body["input"]) == 1
    assert not Ledger.load(session.state["chrys_history"]).placements
    sent = await _stored(session, _user("next"), UnifiedContextStrategy(max_context_tokens=8192))
    assert "B   " * 3896 in str(sent[-1])


async def test_mandatory_invalidation_can_use_output_reserve():
    session, delivery = _session()
    await _stored(session, _user("first"), UnifiedContextStrategy(max_context_tokens=4096))
    delivery.stage(KEY, "replacement")
    sent = await _stored(session, _user("U   " * 3700), UnifiedContextStrategy(max_context_tokens=4096))
    assert 'action="invalidate"' in str(sent[-1])
    assert "replacement" not in str(sent)
    next_turn = await _stored(session, _user("next"), UnifiedContextStrategy(max_context_tokens=8192))
    assert "replacement" in str(next_turn[-1])


async def test_deferred_body_cannot_force_history_compaction():
    from chrys.service.context.providers.history import CompressibleHistoryProvider

    session, delivery = _session()
    delivery.stage(KEY, "B   " * 3896)
    old = Message("assistant", ["hello world " * 220 + "original answer" + "alpha " * 220])
    previous = [_user("old question"), old]
    history = session.state["chrys_history"] = {"messages": previous.copy()}
    CompressibleHistoryProvider.insert_marker(history, 1)
    strategy = UnifiedContextStrategy(max_context_tokens=4096)
    strategy.bind_state(history)
    sent = await _send(session, [*previous, _user("next")], strategy=strategy)
    assert old in history["messages"]
    assert "original answer" in str(sent)
    assert not Ledger.load(history).placements


async def test_updates_leave_room_in_delivery_budget_to_retire_each_active_key():
    session, delivery = _session()
    other = ("main", "build", "latest")
    strategy = UnifiedContextStrategy(max_context_tokens=128000)
    delivery.stage(KEY, "A   " * 3959)
    delivery.stage(other, "B   " * 3922)
    first = await _stored(session, _user("first"), strategy)
    assert "A   " * 3959 in str(first)
    assert "B   " * 3922 not in str(first)
    retry = await _stored(session, _user("retry"), strategy)
    assert "B   " * 3922 not in str(retry)
    delivery.stage(other, "B   " * 3880)
    second = await _stored(session, _user("second"), strategy)
    assert "B   " * 3880 in str(second)
    delivery.stage(KEY, None)
    delivery.stage(other, None)
    last = await _stored(session, _user("last"), strategy)
    assert str(last).count('action="withdraw"') == 2
    ledger = Ledger.load(session.state["chrys_history"])
    assert sum(p.cost(strategy.tokenizer.count_tokens) for p in ledger.placements) <= delivery.budget


@pytest.mark.parametrize("source", ["top", "extra", "override", "disabled"])
async def test_thinking_reserve_uses_final_anthropic_request(source):
    session, delivery = _session()
    delivery.stage(KEY, "B   " * 2450)
    thinking = {"type": "enabled", "budget_tokens": 2048}
    options = {"max_tokens": 3600, "thinking": thinking}
    kwargs = {"session": session}
    if source == "extra":
        options["extra_body"] = {"thinking": options.pop("thinking")}
    elif source == "override":
        options["extra_body"] = {"thinking": {"type": "disabled"}}
        kwargs["extra_body"] = {"thinking": thinking}
    elif source == "disabled":
        options["extra_body"] = {"thinking": {"type": "disabled"}}
    wire = ScriptedWire([json_reply(anth_text("ok", message_id="msg_1"))])
    async with httpx.AsyncClient(transport=wire.transport, trust_env=False) as http:
        sdk = AsyncAnthropic(api_key="sk-test", base_url="https://test.invalid/v1", http_client=http, max_retries=0)
        client = AnthropicMessagesClient(model="test", sdk_client=sdk)
        await InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client)).get_response(
            [_user("go")],
            options=options,
            client_kwargs=kwargs,
            compaction_strategy=UnifiedContextStrategy(max_context_tokens=4096),
        )
    body = json.loads(wire.requests[0].content)
    if source == "disabled":
        assert body["thinking"]["type"] == "disabled"
        assert len(body["messages"]) == 2
    else:
        assert body["thinking"]["budget_tokens"] == 2048
        assert body["max_tokens"] == 3600
        assert len(body["messages"]) == 1


@pytest.mark.parametrize("with_record", [True, False])
async def test_restored_paused_subagent_result_keeps_execution_identity(with_record):
    from chrys.foundation.trajectory.ids import new_analytics_id
    from chrys.foundation.trajectory.metadata import read_operation_id, stamp_operation_id
    from chrys.service.extension_events import request_result_facts
    from chrys.service.session.history import SessionHistoryManager
    from chrys.service.state.serializers import deserialize_state, serialize_state

    session, _ = _session()
    call = Content.from_function_call("id_1", "Explore", arguments={})
    operation = new_analytics_id()
    stamp_operation_id(call.additional_properties, operation)
    saved = serialize_state({"messages": [_user("explore"), Message("assistant", [call])]})
    history = SessionHistoryManager()
    session.state["chrys_history"] = state = deserialize_state(saved)
    history.bind(state)
    records = [{"parent_call_id": "id_1", "tool_name": "Explore", "invocation_id": "inv1"}] if with_record else []
    assert history.inject_error_results_for_sub_agents(records, {"Explore"}) == 1
    result = history.messages[-1].contents[0]
    assert read_operation_id(result.additional_properties) == operation
    assert "status" not in request_result_facts(result)
    sent = await _send(session, [*history.messages, _user("next")])
    assert "id_1" in str(sent) and "fail-A" in str(sent[-1])


@pytest.mark.parametrize("stop", [False, True])
async def test_stored_call_can_be_answered_by_the_caller_without_local_dispatch(stop):
    from chrys.foundation.trajectory.context import TRAJECTORY_CONTEXT_KWARG
    from chrys.foundation.trajectory.event_types import EventType
    from chrys.foundation.trajectory.metadata import read_operation_id, stamp_operation_id
    from chrys.kernel import LoopRecorder
    from tests.service.trajectory._fakes import FakeSink, make_context

    class Sink(FakeSink):
        async def emit(self, draft, **kwargs):
            result = await super().emit(draft, **kwargs)
            if stop and draft.event_type == EventType.MODEL_CYCLE_FINISHED:
                raise asyncio.CancelledError
            return result

    session, _ = _session()
    sink = Sink()
    recorder = LoopRecorder()
    tools = [{"type": "function", "name": "lookup", "parameters": {"type": "object"}}]
    async with responses_client(
        blocking(resp_function_call("fc_1", "external")), blocking(resp_message("m", "done"))
    ) as (client, _):
        layer = InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(client))
        reply = layer.get_response(
            [_user("go")],
            options={"store": True, "extra_body": {"tools": tools}},
            client_kwargs={"session": session, "loop_recorder": recorder, TRAJECTORY_CONTEXT_KWARG: make_context(sink)},
        )
        if stop:
            with pytest.raises(asyncio.CancelledError):
                await reply
            call = recorder.landed_response[0].contents[0]
        else:
            call = (await reply).messages[0].contents[0]
        sink.assert_operations_settled()
        operation = read_operation_id(call.additional_properties)
        assert operation and session.service_session_id
        result = Content.from_function_result(call.call_id, result="sunny")
        stamp_operation_id(result.additional_properties, operation)
        answer = await layer.get_response(
            [Message("tool", [result])],
            options={"store": True, "previous_response_id": session.service_session_id},
            client_kwargs={"session": session},
        )
        assert answer.text == "done"
