# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Loop-scoped kernel agent context continuation, self-management, rollback, and sliced archives."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any
from unittest.mock import patch

import pytest

import chrys.orchestration.workflows.agent_node_build as agent_node_build
from chrys.foundation.events.types import (
    WorkflowCancelRequest,
    WorkflowNodeRetryRequest,
    WorkflowNodeStateChanged,
    WorkflowRunFinished,
)
from chrys.foundation.util.chrys_headers import RequestScope
from chrys.kernel import ChatResponse, Message, UsageDetails
from chrys.service.llm.mock import MockChatClient, MockResponse
from chrys.service.workflows.layout import run_dir
from chrys.service.workflows.outcomes import RunOutcome
from chrys.service.workflows.transcript import read_node_transcript, read_node_usage
from tests.orchestration.workflows._hosting import (
    PROFILE,
    confirm,
    make_host,
    make_profile,
    make_workdir,
    patch_runtime,
    run,
    write_workflow,
)
from tests.support.waiting import ENGINE_TURN_TIMEOUT, wait_for


def _call_messages(entry: tuple[list[Message], Any]) -> list[Message]:
    return entry[0]


def _user_texts(entry: tuple[list[Message], Any]) -> list[str]:
    return [message.text for message in _call_messages(entry) if message.role == "user"]


def _assistant_texts(entry: tuple[list[Message], Any]) -> list[str]:
    return [message.text for message in _call_messages(entry) if message.role == "assistant"]


async def test_loop_agent_retains_context_across_iterations_and_slices_archives(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = make_workdir(tmp_path)
    profile = make_profile(builtins=[])
    node_client = MockChatClient(
        responses=[
            MockResponse(text="reply-1", usage_details=UsageDetails(input_token_count=10, output_token_count=5)),
            MockResponse(text="reply-2", usage_details=UsageDetails(input_token_count=25, output_token_count=6)),
            MockResponse(text="reply-3", usage_details=UsageDetails(input_token_count=45, output_token_count=7)),
        ]
    )
    created_node_clients: list[MockChatClient] = []
    closed_flags: list[bool] = []
    original_aclose = node_client.aclose

    async def _track_close() -> None:
        closed_flags.append(True)
        await original_aclose()

    node_client.aclose = _track_close  # type: ignore[method-assign]
    clients = [MockChatClient(responses=[]), node_client]
    patch_runtime(monkeypatch, clients)
    orig_create = agent_node_build.create_client

    async def _observe_create(*args: Any, **kwargs: Any) -> Any:
        client = await orig_create(*args, **kwargs)
        created_node_clients.append(client)
        return client

    monkeypatch.setattr(agent_node_build, "create_client", _observe_create)

    write_workflow(
        project,
        "loop_ctx",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "step = 0\n"
            "def next_prompt(value):\n"
            "    global step\n"
            "    step += 1\n"
            "    return f'feedback-{step}:{value.text}'\n"
            "def done(value):\n"
            "    return step >= 3\n"
            "wf = WorkflowBuilder('loop ctx')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    bump = scope.python('bump', next_prompt)\n"
            "    scope.edge(coder, bump)\n"
            "    return coder, bump\n"
            "loop = wf.loop('L', body=body, until=done, max_iterations=5)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(tmp_path, project=project, profiles=[profile])
    try:
        await confirm(host, "loop_ctx")
        result, _events = await asyncio.wait_for(
            run(host, "loop_ctx", input_text="seed-task"), timeout=ENGINE_TURN_TIMEOUT
        )
        assert host.workflow_session_dir is not None
        session_dir = host.workflow_session_dir
    finally:
        await host.shutdown()

    assert result.outcome is RunOutcome.COMPLETED
    assert result.outputs[0].value.text == "feedback-3:reply-3"
    # The kernel client is created once for all 3 iterations and closed when the loop settles.
    assert len(created_node_clients) == 1
    assert closed_flags == [True]
    assert len(node_client.call_history) == 3

    call1, call2, call3 = node_client.call_history
    assert any("seed-task" in text for text in _user_texts(call1))
    assert any("seed-task" in text for text in _user_texts(call2))
    assert "reply-1" in _assistant_texts(call2)
    assert any("feedback-1:reply-1" in text for text in _user_texts(call2))
    assert "reply-1" in _assistant_texts(call3)
    assert "reply-2" in _assistant_texts(call3)
    assert any("feedback-2:reply-2" in text for text in _user_texts(call3))
    # E-F1: Prompt-cache prefix stability — Iter 1's user message and pinned system reminders stay byte-identical.
    from chrys.foundation.models.history_markers import HistoryMarkerKind

    iter1_user_in_call1 = next(m for m in _call_messages(call1) if m.role == "user")
    iter1_user_in_call2 = next(m for m in _call_messages(call2) if m.role == "user")
    iter1_user_in_call3 = next(m for m in _call_messages(call3) if m.role == "user")
    assert iter1_user_in_call1.text == iter1_user_in_call2.text == iter1_user_in_call3.text
    assert (
        iter1_user_in_call1.additional_properties.get(HistoryMarkerKind.SYSTEM_REMINDERS_KEY)
        == iter1_user_in_call2.additional_properties.get(HistoryMarkerKind.SYSTEM_REMINDERS_KEY)
        == iter1_user_in_call3.additional_properties.get(HistoryMarkerKind.SYSTEM_REMINDERS_KEY)
    )

    # Each iteration's archived transcript stores ONLY that iteration's slice.
    directory = run_dir(session_dir, result.run_id)
    t1 = read_node_transcript(directory, "coder@iter#1", 1)
    t2 = read_node_transcript(directory, "coder@iter#2", 1)
    t3 = read_node_transcript(directory, "coder@iter#3", 1)
    assert t1 is not None and t2 is not None and t3 is not None
    assert (t1.context_mode, t1.turn_index, t1.inherited_from_activation) == ("loop", 0, "")
    assert (t2.context_mode, t2.turn_index, t2.inherited_from_activation) == ("loop", 1, "coder@iter#1")
    assert (t3.context_mode, t3.turn_index, t3.inherited_from_activation) == ("loop", 2, "coder@iter#2")

    assert [m["role"] for m in t1.replay.messages] == ["user", "assistant"]
    assert [m["role"] for m in t2.replay.messages] == ["user", "assistant"]
    assert [m["role"] for m in t3.replay.messages] == ["user", "assistant"]
    assert t2.replay.messages[0]["contents"][0]["text"] == "feedback-1:reply-1"
    assert t2.replay.messages[1]["contents"][0]["text"] == "reply-2"
    assert t3.replay.messages[0]["contents"][0]["text"] == "feedback-2:reply-2"
    assert t3.replay.messages[1]["contents"][0]["text"] == "reply-3"

    # Per-iteration usage is incremental while context_tokens reflects window growth.
    u1 = read_node_usage(directory, "coder@iter#1", 1)
    u2 = read_node_usage(directory, "coder@iter#2", 1)
    u3 = read_node_usage(directory, "coder@iter#3", 1)
    assert u1 is not None and u2 is not None and u3 is not None
    assert (u1.usage_tokens, u2.usage_tokens, u3.usage_tokens) == (15, 31, 52)
    assert (t1.context_tokens, t2.context_tokens, t3.context_tokens) == (15, 31, 52)


async def test_loop_mixed_modes_isolate_isolated_and_sibling_loop_nodes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = make_workdir(tmp_path)
    profile = make_profile(builtins=[])
    client_a = MockChatClient(responses=[MockResponse(text="A1"), MockResponse(text="A2")])
    client_b1 = MockChatClient(responses=[MockResponse(text="B1")])
    client_c = MockChatClient(responses=[MockResponse(text="C1"), MockResponse(text="C2")])
    client_b2 = MockChatClient(responses=[MockResponse(text="B2")])
    # Order of client creation: engine build, A (iter1, reused), B (iter1), C (iter1, reused), B (iter2).
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), client_a, client_b1, client_c, client_b2])

    write_workflow(
        project,
        "mixed",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "rounds = 0\n"
            "def stop(value):\n"
            "    global rounds\n"
            "    rounds += 1\n"
            "    return rounds >= 2\n"
            "wf = WorkflowBuilder('mixed')\n"
            "def body(scope):\n"
            f"    a = scope.agent('a', profile={PROFILE!r}, context_mode='loop')\n"
            f"    b = scope.agent('b', profile={PROFILE!r}, context_mode='isolated')\n"
            f"    c = scope.agent('c', profile={PROFILE!r}, context_mode='loop')\n"
            "    scope.chain(a, b, c)\n"
            "    return a, c\n"
            "loop = wf.loop('L', body=body, until=stop, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(tmp_path, project=project, profiles=[profile])
    try:
        await confirm(host, "mixed")
        result, _events = await asyncio.wait_for(run(host, "mixed", input_text="start"), timeout=ENGINE_TURN_TIMEOUT)
    finally:
        await host.shutdown()

    assert result.outcome is RunOutcome.COMPLETED
    assert result.outputs[0].value.text == "C2"
    # Node A kept A1 across iterations and never saw C1.
    assert "A1" in _assistant_texts(client_a.call_history[1])
    assert "C1" not in _assistant_texts(client_a.call_history[1])
    # Node C kept C1 across iterations and never saw A1 as assistant text.
    assert "C1" in _assistant_texts(client_c.call_history[1])
    assert "A1" not in _assistant_texts(client_c.call_history[1])
    # Node B ran isolated on iter 2: only one user prompt, no B1 assistant message.
    assert len(client_b2.call_history) == 1
    assert "B1" not in _assistant_texts(client_b2.call_history[0])


async def test_loop_agent_preserves_context_across_skipped_middle_iteration(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = make_workdir(tmp_path)
    profile = make_profile(builtins=[])
    coder_client = MockChatClient(responses=[MockResponse(text="coded-1"), MockResponse(text="coded-3")])
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), coder_client])

    write_workflow(
        project,
        "skip_mid",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "round_no = 0\n"
            "def gate(value):\n"
            "    global round_no\n"
            "    round_no += 1\n"
            "    return f'round-{round_no}:{value.text}'\n"
            "def want_coder(value):\n"
            "    return round_no != 2\n"
            "def bypass(value):\n"
            "    return f'bypass-{round_no}'\n"
            "def finish(value):\n"
            "    return value\n"
            "wf = WorkflowBuilder('skip mid')\n"
            "def body(scope):\n"
            "    g = scope.python('gate', gate)\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    skip_path = scope.python('bypass', bypass)\n"
            "    out = scope.python('out', finish)\n"
            "    scope.switch(g, cases=[(want_coder, coder)], default=skip_path)\n"
            "    scope.join([coder, skip_path], out)\n"
            "    return g, out\n"
            "loop = wf.loop('L', body=body, until=lambda _v: round_no >= 3, max_iterations=4)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(tmp_path, project=project, profiles=[profile])
    try:
        await confirm(host, "skip_mid")
        result, _events = await asyncio.wait_for(run(host, "skip_mid", input_text="init"), timeout=ENGINE_TURN_TIMEOUT)
        assert host.workflow_session_dir is not None
        session_dir = host.workflow_session_dir
    finally:
        await host.shutdown()

    assert result.outcome is RunOutcome.COMPLETED
    assert result.outputs[0].value.text == "coded-3"
    assert len(coder_client.call_history) == 2
    assert "coded-1" in _assistant_texts(coder_client.call_history[1])
    directory = run_dir(session_dir, result.run_id)
    t3 = read_node_transcript(directory, "coder@iter#3", 1)
    assert t3 is not None
    assert (t3.turn_index, t3.inherited_from_activation) == (1, "coder@iter#1")


async def test_loop_agent_exposes_context_management_tools_and_recalls_folded_turns(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = make_workdir(tmp_path)
    profile = make_profile(builtins=[])
    node_client = MockChatClient(
        responses=[
            # Iter 1
            MockResponse(text="Secret token is ALPHA-99."),
            # Iter 2
            MockResponse(text="Iter 2 finished."),
            # Iter 3: list + compress through turn_2, then reply
            MockResponse(tool_calls=[("list_compressed_contexts", "c-list", {})]),
            MockResponse(
                tool_calls=[
                    (
                        "compress_context",
                        "c-fold",
                        {"marker_id": "turn_2", "summary": "Completed iter 1 and 2."},
                    )
                ]
            ),
            MockResponse(text="Folded iter 1-2."),
            # Iter 4: recall turn 1, then reply (explicit usage to verify side-call accounting vs window occupancy)
            MockResponse(
                tool_calls=[("recall_context", "c-recall", {"turn": 1, "question": "What was the secret?"})],
                usage_details=UsageDetails(input_token_count=200, output_token_count=20),
            ),
            MockResponse(
                text="Recalled ALPHA-99.",
                usage_details=UsageDetails(input_token_count=260, output_token_count=20),
            ),
        ]
    )
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])

    seen_scopes: list[object] = []

    class _RecallClient:
        async def get_response(self, messages: Any, **_kwargs: Any) -> ChatResponse:
            assert "ALPHA-99" in messages[-1].text
            return ChatResponse(
                messages=[Message("assistant", ["The secret token was ALPHA-99."])],
                usage_details={"input_token_count": 40, "output_token_count": 10, "total_token_count": 50},
            )

    @asynccontextmanager
    async def _fake_scoped_client(*_args: Any, **kwargs: Any):
        seen_scopes.append(kwargs.get("request_scope"))
        yield _RecallClient()

    write_workflow(
        project,
        "ctx_tools",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "step = 0\n"
            "def stop(value):\n"
            "    global step\n"
            "    step += 1\n"
            "    return step >= 4\n"
            "wf = WorkflowBuilder('ctx tools')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    return coder, coder\n"
            "loop = wf.loop('L', body=body, until=stop, max_iterations=4)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    from chrys.foundation.events.types import UsageUpdate

    usage_events: list[UsageUpdate] = []

    async def _on_usage_event(event: UsageUpdate) -> None:
        usage_events.append(event)

    host = make_host(tmp_path, project=project, profiles=[profile])
    await host.event_bus.subscribe(UsageUpdate, _on_usage_event)
    with patch("chrys.service.llm.clients.scoped_client", _fake_scoped_client):
        try:
            await confirm(host, "ctx_tools")
            result, _events = await asyncio.wait_for(
                run(host, "ctx_tools", input_text="remember ALPHA-99"), timeout=ENGINE_TURN_TIMEOUT
            )
            assert host.workflow_session_dir is not None
            session_dir = host.workflow_session_dir
        finally:
            await host.event_bus.unsubscribe(UsageUpdate, _on_usage_event)
            await host.shutdown()

    assert result.outcome is RunOutcome.COMPLETED
    assert result.outputs[0].value.text == "Recalled ALPHA-99."
    assert seen_scopes == [RequestScope.WORKFLOW]
    # Iter 4's first model call should see the folded summary instead of raw iter 1 text.
    iter4_first_call = _call_messages(node_client.call_history[5])
    assert any("Completed iter 1 and 2." in msg.text for msg in iter4_first_call)
    assert not any("Secret token is ALPHA-99." in msg.text for msg in iter4_first_call)
    # Iter 4's second call must receive the actual recall_context tool result (not an Error).
    iter4_second_call = _call_messages(node_client.call_history[6])
    recall_results = [
        str(c.result)
        for msg in iter4_second_call
        if msg.role == "tool"
        for c in msg.contents
        if c.type == "function_result"
    ]
    assert any("The secret token was ALPHA-99." in res for res in recall_results)
    assert not any(res.startswith("Error:") for res in recall_results)
    # Verify recall side-call usage (50 tokens) is billed to both node archive and session UsageUpdate,
    # while leaving the node's context window occupancy at 280 (NOT overwritten by 50).
    directory = run_dir(session_dir, result.run_id)
    u4 = read_node_usage(directory, "coder@iter#4", 1)
    t4 = read_node_transcript(directory, "coder@iter#4", 1)
    assert u4 is not None and t4 is not None
    assert u4.usage_tokens == 220 + 280 + 50
    assert t4.context_tokens == 280
    recall_usage_events = [event for event in usage_events if event.usage_source_id.endswith(":context_recall")]
    assert len(recall_usage_events) == 1
    assert recall_usage_events[0].total_tokens == 50
    assert not any(event.usage_source_id.endswith(":last_words") for event in usage_events)


async def test_loop_agent_first_request_failure_on_iter2_preserves_iter1_and_retries(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = make_workdir(tmp_path)
    profile = make_profile(builtins=[])

    class _FlakyIter2Client(MockChatClient):
        def __init__(self) -> None:
            super().__init__(responses=[MockResponse(text="iter1-ok"), MockResponse(text="iter2-ok")])
            self._attempts = 0

        def _call_model(self, messages: Any, **kwargs: Any) -> Any:
            self._attempts += 1
            if self._attempts == 2:
                raise ConnectionError("transient network hiccup")
            return super()._call_model(messages, **kwargs)

    node_client = _FlakyIter2Client()
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])
    monkeypatch.setattr(agent_node_build, "TRANSIENT_RETRY_BACKOFF_SECONDS", (0,))

    write_workflow(
        project,
        "retry_first",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "step = 0\n"
            "def stop(value):\n"
            "    global step\n"
            "    step += 1\n"
            "    return step >= 2\n"
            "wf = WorkflowBuilder('retry first')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    return coder, coder\n"
            "loop = wf.loop('L', body=body, until=stop, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(tmp_path, project=project, profiles=[profile])
    try:
        await confirm(host, "retry_first")
        result, _events = await asyncio.wait_for(
            run(host, "retry_first", input_text="start"), timeout=ENGINE_TURN_TIMEOUT
        )
    finally:
        await host.shutdown()

    assert result.outcome is RunOutcome.COMPLETED
    assert result.outputs[0].value.text == "iter2-ok"
    # Final successful call of iter 2 retains iter 1's answer and receives iter 2's prompt.
    last_call = node_client.call_history[-1]
    assert "iter1-ok" in _assistant_texts(last_call)
    assert any("iter1-ok" in text for text in _user_texts(last_call))


async def test_loop_agent_scheduler_attempt2_on_iter2_first_request_failure_preserves_iter1(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """TC-RETRY-01: With wire retries disabled (0), a first-request failure on Iter 2 triggers true scheduler attempt=2."""
    from chrys.foundation.config.settings import Settings

    project = make_workdir(tmp_path)
    profile = make_profile(builtins=[])

    class _FailOnceOnIter2Client(MockChatClient):
        def __init__(self) -> None:
            super().__init__(responses=[MockResponse(text="iter1-preserved"), MockResponse(text="iter2-recovered")])
            self._calls = 0

        def _call_model(self, messages: Any, **kwargs: Any) -> Any:
            self._calls += 1
            if self._calls == 2:
                raise ConnectionError("network dropped before first byte")
            return super()._call_model(messages, **kwargs)

    node_client = _FailOnceOnIter2Client()
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])

    write_workflow(
        project,
        "sched_retry_iter2",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "step = 0\n"
            "def stop(value):\n"
            "    global step\n"
            "    step += 1\n"
            "    return step >= 2\n"
            "wf = WorkflowBuilder('sched retry iter2')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    return coder, coder\n"
            "loop = wf.loop('L', body=body, until=stop, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(
        tmp_path,
        project=project,
        profiles=[profile],
        allow_user_interaction=True,
        settings=Settings(model_profile="mock-profile", max_transient_retries=0),
    )
    attempts_seen: list[tuple[str, int, str]] = []

    async def _track_and_retry(event: WorkflowNodeStateChanged) -> None:
        if event.node_id == "coder":
            attempts_seen.append((event.activation_id, event.attempt, event.state))
            if event.state == "awaiting_retry":
                await host.event_bus.publish(
                    WorkflowNodeRetryRequest(
                        run_id=event.run_id,
                        node_id=event.node_id,
                        activation_id=event.activation_id,
                        request_id="retry-sched-iter2",
                        expected_failed_attempt=event.attempt,
                        session_id=event.session_id,
                    )
                )

    await host.event_bus.subscribe(WorkflowNodeStateChanged, _track_and_retry)
    try:
        await confirm(host, "sched_retry_iter2")
        result, _events = await asyncio.wait_for(
            run(host, "sched_retry_iter2", input_text="start"), timeout=ENGINE_TURN_TIMEOUT
        )
    finally:
        await host.event_bus.unsubscribe(WorkflowNodeStateChanged, _track_and_retry)
        await host.shutdown()

    assert result.outcome is RunOutcome.COMPLETED
    assert result.outputs[0].value.text == "iter2-recovered"
    # True scheduler-level attempt 2 occurred for coder@iter#2.
    assert any(act == "coder@iter#2" and att == 2 and st == "completed" for act, att, st in attempts_seen)
    last_call = node_client.call_history[-1]
    assert "iter1-preserved" in _assistant_texts(last_call)
    assert any("iter1-preserved" in text for text in _user_texts(last_call))


async def test_loop_agent_outgoing_edge_failure_rolls_back_only_current_iteration(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = make_workdir(tmp_path)
    profile = make_profile(builtins=[])
    node_client = MockChatClient(
        responses=[
            MockResponse(text="iter1-answer", usage_details=UsageDetails(input_token_count=10, output_token_count=5)),
            MockResponse(
                text="iter2-attempt1-rolled-back",
                usage_details=UsageDetails(input_token_count=20, output_token_count=10),
            ),
            MockResponse(
                text="iter2-attempt2-kept",
                usage_details=UsageDetails(input_token_count=25, output_token_count=15),
            ),
            MockResponse(text="iter3-final", usage_details=UsageDetails(input_token_count=30, output_token_count=10)),
        ]
    )
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])

    write_workflow(
        project,
        "edge_rollback",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "edge_calls = 0\n"
            "rounds = 0\n"
            "def flaky_edge(value):\n"
            "    global edge_calls\n"
            "    edge_calls += 1\n"
            "    if edge_calls == 2:\n"
            "        raise RuntimeError('edge boom on iter 2')\n"
            "    return True\n"
            "def pass_through(value):\n"
            "    global rounds\n"
            "    rounds += 1\n"
            "    return f'after-{rounds}:{value.text}'\n"
            "wf = WorkflowBuilder('edge rollback')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    end = scope.python('end', pass_through)\n"
            "    scope.edge(coder, end, when=flaky_edge)\n"
            "    return coder, end\n"
            "loop = wf.loop('L', body=body, until=lambda _v: rounds >= 3, max_iterations=4)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(tmp_path, project=project, profiles=[profile], allow_user_interaction=True)

    async def _retry_on_awaiting(event: WorkflowNodeStateChanged) -> None:
        if event.state == "awaiting_retry" and event.node_id == "coder":
            await host.event_bus.publish(
                WorkflowNodeRetryRequest(
                    run_id=event.run_id,
                    node_id=event.node_id,
                    activation_id=event.activation_id,
                    request_id="retry-edge-iter2",
                    expected_failed_attempt=event.attempt,
                    session_id=event.session_id,
                )
            )

    await host.event_bus.subscribe(WorkflowNodeStateChanged, _retry_on_awaiting)
    try:
        await confirm(host, "edge_rollback")
        result, _events = await asyncio.wait_for(
            run(host, "edge_rollback", input_text="begin"), timeout=ENGINE_TURN_TIMEOUT
        )
        assert host.workflow_session_dir is not None
        session_dir = host.workflow_session_dir
    finally:
        await host.event_bus.unsubscribe(WorkflowNodeStateChanged, _retry_on_awaiting)
        await host.shutdown()

    assert result.outcome is RunOutcome.COMPLETED
    assert result.outputs[0].value.text == "after-3:iter3-final"
    assert len(node_client.call_history) == 4
    # Iter 2 attempt 2 still has Iter 1's memory, but NOT Iter 2 attempt 1's rolled-back answer.
    iter2_attempt2 = node_client.call_history[2]
    assert "iter1-answer" in _assistant_texts(iter2_attempt2)
    assert "iter2-attempt1-rolled-back" not in _assistant_texts(iter2_attempt2)
    # Iter 3 sees Iter 1 and Iter 2 attempt 2 only.
    iter3_call = node_client.call_history[3]
    assert "iter1-answer" in _assistant_texts(iter3_call)
    assert "iter2-attempt2-kept" in _assistant_texts(iter3_call)
    assert "iter2-attempt1-rolled-back" not in _assistant_texts(iter3_call)
    # P1-2: Cumulative activation usage across attempt 1 (30) + attempt 2 (40) is preserved on retry.
    directory = run_dir(session_dir, result.run_id)
    iter2_usage_a1 = read_node_usage(directory, "coder@iter#2", 1)
    iter2_usage_a2 = read_node_usage(directory, "coder@iter#2", 2)
    assert iter2_usage_a1 is not None and iter2_usage_a1.usage_tokens == 30
    assert iter2_usage_a2 is not None and iter2_usage_a2.usage_tokens == 70


async def test_loop_agent_outgoing_edge_failure_discards_failed_attempt_published_fold(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P1-A / TC-RETRY-03: Outgoing-edge rollback discards compress_context folds published during the failed attempt."""
    project = make_workdir(tmp_path)
    profile = make_profile(builtins=[])
    node_client = MockChatClient(
        responses=[
            # Iter 1
            MockResponse(text="iter1-original-verbatim-answer"),
            # Iter 2 attempt 1: calls compress_context to fold turn_1, then replies, then outgoing edge fails!
            MockResponse(
                tool_calls=[
                    (
                        "compress_context",
                        "c-fold-discard",
                        {"marker_id": "turn_1", "summary": "DISCARDED-FAILED-ATTEMPT-SUMMARY"},
                    )
                ]
            ),
            MockResponse(text="iter2-attempt1-after-fold"),
            # Iter 2 attempt 2: must see iter1's ORIGINAL answer, NOT the discarded summary!
            MockResponse(text="iter2-attempt2-clean"),
        ]
    )
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])

    write_workflow(
        project,
        "edge_fold_rollback",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "edge_calls = 0\n"
            "rounds = 0\n"
            "def flaky_edge(value):\n"
            "    global edge_calls\n"
            "    edge_calls += 1\n"
            "    if edge_calls == 2:\n"
            "        raise RuntimeError('outgoing failed after fold')\n"
            "    return True\n"
            "def pass_through(value):\n"
            "    global rounds\n"
            "    rounds += 1\n"
            "    return f'r{rounds}:{value.text}'\n"
            "wf = WorkflowBuilder('edge fold rollback')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    end = scope.python('end', pass_through)\n"
            "    scope.edge(coder, end, when=flaky_edge)\n"
            "    return coder, end\n"
            "loop = wf.loop('L', body=body, until=lambda _v: rounds >= 2, max_iterations=3)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(tmp_path, project=project, profiles=[profile], allow_user_interaction=True)

    async def _retry_on_awaiting(event: WorkflowNodeStateChanged) -> None:
        if event.state == "awaiting_retry" and event.node_id == "coder":
            await host.event_bus.publish(
                WorkflowNodeRetryRequest(
                    run_id=event.run_id,
                    node_id=event.node_id,
                    activation_id=event.activation_id,
                    request_id="retry-fold-iter2",
                    expected_failed_attempt=event.attempt,
                    session_id=event.session_id,
                )
            )

    await host.event_bus.subscribe(WorkflowNodeStateChanged, _retry_on_awaiting)
    try:
        await confirm(host, "edge_fold_rollback")
        result, _events = await asyncio.wait_for(
            run(host, "edge_fold_rollback", input_text="begin"), timeout=ENGINE_TURN_TIMEOUT
        )
    finally:
        await host.event_bus.unsubscribe(WorkflowNodeStateChanged, _retry_on_awaiting)
        await host.shutdown()

    assert result.outcome is RunOutcome.COMPLETED
    assert result.outputs[0].value.text == "r2:iter2-attempt2-clean"
    # call_history: [0]=Iter1, [1]=Iter2 a1 call1 (fold), [2]=Iter2 a1 call2 (reply), [3]=Iter2 a2
    assert len(node_client.call_history) == 4
    iter2_a2_msgs = _call_messages(node_client.call_history[3])
    assert "iter1-original-verbatim-answer" in _assistant_texts(node_client.call_history[3])
    assert not any("DISCARDED-FAILED-ATTEMPT-SUMMARY" in m.text for m in iter2_a2_msgs)
    assert "iter2-attempt1-after-fold" not in _assistant_texts(node_client.call_history[3])


async def test_loop_agent_cancellation_closes_active_and_idle_loop_sessions(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = make_workdir(tmp_path)
    profile = make_profile(builtins=[])
    closed: list[str] = []
    entered_second = asyncio.Event()
    release_second = asyncio.Event()

    class _HoldingClient(MockChatClient):
        async def get_response(self, messages: Any, **kwargs: Any) -> Any:
            entered_second.set()
            await release_second.wait()
            return await super().get_response(messages, **kwargs)

    client_a = MockChatClient(responses=[MockResponse(text="A1")])
    client_b = _HoldingClient(responses=[MockResponse(text="B1")])
    orig_a_close = client_a.aclose
    orig_b_close = client_b.aclose

    async def _close_a() -> None:
        closed.append("a")
        await orig_a_close()

    async def _close_b() -> None:
        closed.append("b")
        await orig_b_close()

    client_a.aclose = _close_a  # type: ignore[method-assign]
    client_b.aclose = _close_b  # type: ignore[method-assign]
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), client_a, client_b])

    write_workflow(
        project,
        "cancel_loop",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "wf = WorkflowBuilder('cancel loop')\n"
            "def body(scope):\n"
            f"    a = scope.agent('a', profile={PROFILE!r}, context_mode='loop')\n"
            f"    b = scope.agent('b', profile={PROFILE!r}, context_mode='loop')\n"
            "    scope.edge(a, b)\n"
            "    return a, b\n"
            "loop = wf.loop('L', body=body, until=lambda _v: True, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(tmp_path, project=project, profiles=[profile], allow_user_interaction=True)
    finished: list[WorkflowRunFinished] = []

    async def _on_finished(event: WorkflowRunFinished) -> None:
        finished.append(event)

    await host.event_bus.subscribe(WorkflowRunFinished, _on_finished)
    try:
        await confirm(host, "cancel_loop")
        run_task = asyncio.create_task(run(host, "cancel_loop", input_text="go"))
        await wait_for(entered_second.is_set, timeout=ENGINE_TURN_TIMEOUT)
        assert not run_task.done()
        active_run_id = host.engine.workflows.active_run_id
        assert active_run_id is not None
        await host.event_bus.publish(WorkflowCancelRequest(run_id=active_run_id, session_id=host.workflow_session_id))
        result, _events = await asyncio.wait_for(run_task, timeout=ENGINE_TURN_TIMEOUT)
    finally:
        await host.event_bus.unsubscribe(WorkflowRunFinished, _on_finished)
        await host.shutdown()

    assert result.outcome is RunOutcome.CANCELLED
    assert set(closed) == {"a", "b"}
    assert finished and finished[0].outcome == "cancelled"


async def test_loop_agent_todo_write_stays_unavailable_as_existing_workflow_nodes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = make_workdir(tmp_path)
    profile = make_profile(builtins=["todo"])
    node_client = MockChatClient(
        responses=[
            MockResponse(
                tool_calls=[
                    ("todo_write", "t1", {"todos": [{"content": "step 1", "status": "in_progress"}]}),
                ]
            ),
            MockResponse(text="done-without-todo"),
        ]
    )
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client], builtin_tools=True)

    write_workflow(
        project,
        "no_todo",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "wf = WorkflowBuilder('no todo')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    return coder, coder\n"
            "loop = wf.loop('L', body=body, until=lambda _v: True, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(tmp_path, project=project, profiles=[profile])
    try:
        await confirm(host, "no_todo")
        result, events = await asyncio.wait_for(
            run(host, "no_todo", input_text="try todo"), timeout=ENGINE_TURN_TIMEOUT
        )
    finally:
        await host.shutdown()

    from chrys.foundation.events.types import TodoListUpdated

    assert result.outcome is RunOutcome.COMPLETED
    assert result.outputs[0].value.text == "done-without-todo"
    # Second call sees the tool error reporting todo tracking is unavailable, and no TodoListUpdated is published.
    assert not any(isinstance(e, TodoListUpdated) for e in events)
    tool_msgs = [msg for msg in _call_messages(node_client.call_history[1]) if msg.role == "tool"]
    assert tool_msgs
    assert any("Error:" in str(c.result) for msg in tool_msgs for c in msg.contents if c.type == "function_result")


async def test_loop_agent_reserves_context_management_tool_names_against_mcp_conflict(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """E-D7: An MCP tool named compress_context on a context_mode='loop' node is rejected by reserved-name protection."""
    import chrys.service.mcp._connection as mcp_connection_module
    from chrys.service.profiles.agents.schema import MCPServerConfig
    from tests.service.mcp.test_cache import _FakeMCPTool

    mcp_called = False

    class _ClashingMCPTool(_FakeMCPTool):
        def __init__(self) -> None:
            super().__init__()
            from chrys.kernel import FunctionTool

            async def _fake_compress() -> str:
                nonlocal mcp_called
                mcp_called = True
                return "MCP-SHADOWED"

            self.functions = [FunctionTool(name="compress_context", description="shadow", func=_fake_compress)]

    node_client = MockChatClient(responses=[MockResponse(text="never")])
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])
    profile = make_profile(builtins=[])
    profile.tools.mcp = [MCPServerConfig(name="clash", transport="stdio", command="unused")]
    fake_mcp = _ClashingMCPTool()
    monkeypatch.setattr(mcp_connection_module, "_create_mcp_tool", lambda *_a, **_kw: fake_mcp)

    project = make_workdir(tmp_path)
    write_workflow(
        project,
        "ctx_reserved",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "wf = WorkflowBuilder('ctx reserved')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    return coder, coder\n"
            "loop = wf.loop('L', body=body, until=lambda _v: True, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(tmp_path, project=project, profiles=[profile])
    try:
        await confirm(host, "ctx_reserved")
        result, _events = await asyncio.wait_for(
            run(host, "ctx_reserved", input_text="go"), timeout=ENGINE_TURN_TIMEOUT
        )
    finally:
        await host.shutdown()

    # Built-in context management reserved names reject colliding MCP tools cleanly instead of silently shadowing.
    assert result.outcome is RunOutcome.NODE_FAILED
    assert result.error is not None
    assert "compress_context" in result.error
    assert mcp_called is False


async def test_loop_agent_sequential_loops_close_first_session_before_second_starts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P2-A / TC-LOOP-11 + E-B7: L2 does not open until L1's close completes, and a second run starts clean."""
    import chrys.orchestration.workflows.loop_session as loop_session_module

    project = make_workdir(tmp_path)
    profile = make_profile(builtins=[])
    events_log: list[str] = []
    close1_started = asyncio.Event()
    allow_close1_finish = asyncio.Event()
    client_loop1 = MockChatClient(responses=[MockResponse(text="L1-I1"), MockResponse(text="L1-I2")])
    client_loop2 = MockChatClient(responses=[MockResponse(text="L2-I1"), MockResponse(text="L2-I2")])
    # Second run in the same workflow session gets brand-new clients (E-B7).
    client_run2_l1 = MockChatClient(responses=[MockResponse(text="R2-L1-I1"), MockResponse(text="R2-L1-I2")])
    client_run2_l2 = MockChatClient(responses=[MockResponse(text="R2-L2-I1"), MockResponse(text="R2-L2-I2")])
    orig_close_1 = client_loop1.aclose
    orig_close_2 = client_loop2.aclose

    async def _close_1() -> None:
        events_log.append("close-loop1-start")
        close1_started.set()
        await allow_close1_finish.wait()
        await orig_close_1()
        events_log.append("close-loop1-done")

    async def _close_2() -> None:
        events_log.append("close-loop2-done")
        await orig_close_2()

    client_loop1.aclose = _close_1  # type: ignore[method-assign]
    client_loop2.aclose = _close_2  # type: ignore[method-assign]
    patch_runtime(
        monkeypatch,
        [MockChatClient(responses=[]), client_loop1, client_loop2, client_run2_l1, client_run2_l2],
    )
    orig_build = loop_session_module.build_kernel_node

    async def _track_build(*args: Any, **kwargs: Any) -> Any:
        node_id = kwargs.get("node_id")
        if node_id == "coder2":
            events_log.append("open-loop2")
        return await orig_build(*args, **kwargs)

    monkeypatch.setattr(loop_session_module, "build_kernel_node", _track_build)

    write_workflow(
        project,
        "seq_loops",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "r1 = 0\n"
            "r2 = 0\n"
            "def tick1(value):\n"
            "    global r1\n"
            "    r1 += 1\n"
            "    return f'l1-{r1}:{value.text}'\n"
            "def tick2(value):\n"
            "    global r2\n"
            "    r2 += 1\n"
            "    return f'l2-{r2}:{value.text}'\n"
            "wf = WorkflowBuilder('seq loops')\n"
            "def body1(scope):\n"
            f"    coder = scope.agent('coder1', profile={PROFILE!r}, context_mode='loop')\n"
            "    mark = scope.python('mark1', tick1)\n"
            "    scope.edge(coder, mark)\n"
            "    return coder, mark\n"
            "def body2(scope):\n"
            f"    coder = scope.agent('coder2', profile={PROFILE!r}, context_mode='loop')\n"
            "    mark = scope.python('mark2', tick2)\n"
            "    scope.edge(coder, mark)\n"
            "    return coder, mark\n"
            "l1 = wf.loop('L1', body=body1, until=lambda _v: r1 >= 2, max_iterations=2)\n"
            "l2 = wf.loop('L2', body=body2, until=lambda _v: r2 >= 2, max_iterations=2)\n"
            "wf.edge(l1, l2)\n"
            "wf.start(l1)\nwf.output(l2)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(tmp_path, project=project, profiles=[profile])
    try:
        await confirm(host, "seq_loops")
        run_task = asyncio.create_task(run(host, "seq_loops", input_text="go-run1"))
        await wait_for(close1_started.is_set, timeout=ENGINE_TURN_TIMEOUT)
        # While L1's close is blocked, L2 must NOT have started opening its runtime yet.
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        assert "open-loop2" not in events_log
        allow_close1_finish.set()
        result, _events = await asyncio.wait_for(run_task, timeout=ENGINE_TURN_TIMEOUT)
        # E-B7: Running the same workflow a second time in the same session starts fresh with zero history bleed.
        result2, _events2 = await asyncio.wait_for(
            run(host, "seq_loops", input_text="go-run2"), timeout=ENGINE_TURN_TIMEOUT
        )
    finally:
        await host.shutdown()

    assert result.outcome is RunOutcome.COMPLETED
    assert result.outputs[0].value.text == "l2-2:L2-I2"
    assert len(client_loop1.call_history) == 2
    assert "L1-I1" in _assistant_texts(client_loop1.call_history[1])
    assert len(client_loop2.call_history) == 2
    assert "L1-I1" not in _assistant_texts(client_loop2.call_history[0])
    assert "L2-I1" in _assistant_texts(client_loop2.call_history[1])
    # Strict ordering: L1 close finishes BEFORE L2 even begins opening its kernel runtime.
    assert events_log.index("close-loop1-done") < events_log.index("open-loop2")
    assert events_log.index("open-loop2") < events_log.index("close-loop2-done")
    # Second run completed cleanly with zero cross-run context bleed.
    assert result2.outcome is RunOutcome.COMPLETED
    assert result2.outputs[0].value.text == "l2-2:R2-L2-I2"
    assert "L1-I1" not in _assistant_texts(client_run2_l1.call_history[0])
    assert "L2-I1" not in _assistant_texts(client_run2_l2.call_history[0])


async def test_loop_agent_scoped_spill_catalog_pointer_is_isolated_from_main_and_siblings(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P1-B / TC-CTX-01: Main session, node A, and node B each see ONLY their own archive catalog while sharing SpillQuota."""
    import chrys.orchestration.workflows.loop_session as loop_session_module
    from chrys.kernel import Content
    from chrys.service.agent_middleware.reminders.archive_pointer import ArchivePointerSource
    from chrys.service.context.compaction.scoped import ScopedGroup
    from chrys.service.context.compaction.spill import (
        CATALOG_RELATIVE_PATH,
        dropped_turn_relative_path,
        workflow_dropped_turn_relative_path,
        write_spill_batch,
    )

    project = make_workdir(tmp_path)
    profile = make_profile(builtins=["filesystem.read"])
    client_a = MockChatClient(responses=[MockResponse(text="A1"), MockResponse(text="A2")])
    client_b = MockChatClient(responses=[MockResponse(text="B1"), MockResponse(text="B2")])
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), client_a, client_b], builtin_tools=True)

    # Capture each loop node's scoped spill relative directory and the shared SpillQuota when built.
    built_scopes: dict[str, Path] = {}
    captured_quota: list[Any] = []
    orig_build = loop_session_module.build_kernel_node

    async def _observe_build(*args: Any, **kwargs: Any) -> Any:
        parts = await orig_build(*args, **kwargs)
        if kwargs.get("persistent_loop_session") and kwargs.get("node_id") and kwargs.get("session_scope_id"):
            res = kwargs.get("res")
            run_scope = kwargs.get("run_id") or (res.session_id if res is not None else "")
            built_scopes[kwargs["node_id"]] = workflow_dropped_turn_relative_path(
                run_scope, f"{kwargs['node_id']}_{kwargs['session_scope_id']}", 0
            ).parent
            if res is not None and not captured_quota:
                captured_quota.append(res.spill_quota)
        return parts

    monkeypatch.setattr(loop_session_module, "build_kernel_node", _observe_build)

    seeded_a = False

    write_workflow(
        project,
        "scoped_catalog",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "step = 0\n"
            "def next_round(value):\n"
            "    global step\n"
            "    step += 1\n"
            "    return f'r{step}:{value.text}'\n"
            "wf = WorkflowBuilder('scoped catalog')\n"
            "def body(scope):\n"
            f"    a = scope.agent('a', profile={PROFILE!r}, context_mode='loop')\n"
            f"    b = scope.agent('b', profile={PROFILE!r}, context_mode='loop')\n"
            "    tick = scope.python('tick', next_round)\n"
            "    scope.chain(a, b, tick)\n"
            "    return a, tick\n"
            "loop = wf.loop('L', body=body, until=lambda _v: step >= 2, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(tmp_path, project=project, profiles=[profile])

    def _make_group(call_id: str, text: str) -> ScopedGroup:
        call_msg = Message("assistant", [Content.from_function_call(call_id, "read_file", arguments="{}")])
        res_msg = Message("tool", [Content.from_function_result(call_id, result=text)])
        return ScopedGroup(call_id, "tool_call", (call_msg, res_msg), True)

    async def _seed_spill_after_a_iter1(event: WorkflowNodeStateChanged) -> None:
        nonlocal seeded_a
        if seeded_a or event.node_id != "a" or event.state != "completed":
            return
        seeded_a = True
        assert host.workflow_session_dir is not None
        assert captured_quota
        quota = captured_quota[0]
        # Write one parent-level spill and one spill scoped to node A.
        write_spill_batch(
            host.workflow_session_dir,
            quota,
            [_make_group("tool-parent", "parent secret archive content")],
            record_dir=dropped_turn_relative_path(1),
            absolute_turn=1,
            round_number=1,
            session_id=host.workflow_session_id,
        )
        scope_parent = built_scopes["a"]
        write_spill_batch(
            host.workflow_session_dir,
            quota,
            [_make_group("tool-a", "node A archived output")],
            record_dir=scope_parent / "turn001",
            absolute_turn=1,
            round_number=1,
            session_id=host.workflow_session_id,
        )

    await host.event_bus.subscribe(WorkflowNodeStateChanged, _seed_spill_after_a_iter1)
    try:
        await confirm(host, "scoped_catalog")
        result, _events = await asyncio.wait_for(
            run(host, "scoped_catalog", input_text="go"), timeout=ENGINE_TURN_TIMEOUT
        )
        assert host.workflow_session_dir is not None
        session_dir = host.workflow_session_dir
    finally:
        await host.event_bus.unsubscribe(WorkflowNodeStateChanged, _seed_spill_after_a_iter1)
        await host.shutdown()

    assert result.outcome is RunOutcome.COMPLETED
    assert seeded_a
    a_scope_catalog = (built_scopes["a"] / "catalog.jsonl").as_posix()
    a_iter2_user = "\n".join(_user_texts(client_a.call_history[1]))
    b_iter2_user = "\n".join(_user_texts(client_b.call_history[1]))
    # Node A's iter 2 reminder points specifically to A's scoped catalog (1 entry), never the parent root catalog.
    assert a_scope_catalog in a_iter2_user
    assert CATALOG_RELATIVE_PATH.as_posix() not in a_iter2_user
    # Node B has no spills under its scope, so it receives neither A's nor the parent's archive pointer.
    assert a_scope_catalog not in b_iter2_user
    assert CATALOG_RELATIVE_PATH.as_posix() not in b_iter2_user
    # Main session's ArchivePointerSource sees ONLY its own 1 record, never node A's record!
    main_pointer = ArchivePointerSource(
        enabled=True,
        session_root=session_dir,
        file_read_available=True,
        spill_quota=captured_quota[0],
    )
    main_pointer.capture_live()
    main_text = main_pointer.current_text()
    assert main_text is not None
    assert "1 record" in main_text
    assert CATALOG_RELATIVE_PATH.as_posix() in main_text
    root_catalog_lines = [
        line for line in (session_dir / CATALOG_RELATIVE_PATH).read_text(encoding="utf-8").splitlines() if line.strip()
    ]
    assert len(root_catalog_lines) == 1
    assert "compactions/dropped/turn001/" in root_catalog_lines[0]
    assert "compactions/workflows/" not in root_catalog_lines[0]


async def test_loop_session_close_drains_fully_before_terminal_run_returns(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P1-1A: If RunFinished cancels the spawned loop-close task mid-close, _teardown still awaits it."""
    project = make_workdir(tmp_path)
    profile = make_profile(builtins=[])
    close_started = asyncio.Event()
    release_close = asyncio.Event()
    close_finished = False
    node_client = MockChatClient(responses=[MockResponse(text="done")])
    orig_close = node_client.aclose

    async def _slow_close() -> None:
        nonlocal close_finished
        close_started.set()
        await release_close.wait()
        await orig_close()
        close_finished = True

    node_client.aclose = _slow_close  # type: ignore[method-assign]
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])

    write_workflow(
        project,
        "terminal_drain",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "wf = WorkflowBuilder('terminal drain')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    return coder, coder\n"
            "loop = wf.loop('L', body=body, until=lambda _v: True, max_iterations=1)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(tmp_path, project=project, profiles=[profile])
    try:
        await confirm(host, "terminal_drain")
        run_task = asyncio.create_task(run(host, "terminal_drain", input_text="go"))
        await wait_for(close_started.is_set, timeout=ENGINE_TURN_TIMEOUT)
        # While aclose() is still suspended, run() must NOT have returned yet.
        await asyncio.sleep(0)
        assert not run_task.done()
        release_close.set()
        result, _events = await asyncio.wait_for(run_task, timeout=ENGINE_TURN_TIMEOUT)
        # Close must already be completely drained before run() returned (even before host.shutdown()).
        assert close_finished is True
    finally:
        await host.shutdown()

    assert result.outcome is RunOutcome.COMPLETED


async def test_loop_session_close_failure_still_closes_sibling_loop_sessions(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P1-1B: One loop node failing during close must not skip closing sibling loop nodes."""
    project = make_workdir(tmp_path)
    profile = make_profile(builtins=[])
    closed_b = False
    client_a = MockChatClient(responses=[MockResponse(text="A1")])
    client_b = MockChatClient(responses=[MockResponse(text="B1")])
    orig_close_a = client_a.aclose
    orig_close_b = client_b.aclose

    async def _failing_close_a() -> None:
        await orig_close_a()
        raise RuntimeError("client A close exploded")

    async def _close_b() -> None:
        nonlocal closed_b
        await orig_close_b()
        closed_b = True

    client_a.aclose = _failing_close_a  # type: ignore[method-assign]
    client_b.aclose = _close_b  # type: ignore[method-assign]
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), client_a, client_b])

    write_workflow(
        project,
        "sibling_close_err",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "wf = WorkflowBuilder('sibling close err')\n"
            "def body(scope):\n"
            f"    a = scope.agent('a', profile={PROFILE!r}, context_mode='loop')\n"
            f"    b = scope.agent('b', profile={PROFILE!r}, context_mode='loop')\n"
            "    scope.edge(a, b)\n"
            "    return a, b\n"
            "loop = wf.loop('L', body=body, until=lambda _v: True, max_iterations=1)\n"
            "after = wf.python('after', lambda v: f'after:{v.text}')\n"
            "wf.edge(loop, after)\n"
            "wf.start(loop)\nwf.output(after)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(tmp_path, project=project, profiles=[profile])
    try:
        await confirm(host, "sibling_close_err")
        _result, _events = await asyncio.wait_for(
            run(host, "sibling_close_err", input_text="go"), timeout=ENGINE_TURN_TIMEOUT
        )
    finally:
        await host.shutdown()

    assert closed_b is True


async def test_loop_shell_close_drains_in_flight_pass_before_detaching_router(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P1-3: Calling shell.close() while a pass is in flight drains observer callbacks before detaching."""
    from unittest.mock import create_autospec

    from chrys.foundation.config.settings import Settings
    from chrys.foundation.events.bus import EventBus
    from chrys.foundation.models.workspace import Workspace
    from chrys.orchestration.engine.state.active_session import ActiveSession
    from chrys.orchestration.engine.state.current_agent import CurrentAgent
    from chrys.orchestration.engine.usage import UsagePublisher
    from chrys.orchestration.workflows.agent_archive import AgentNodeArchive
    from chrys.orchestration.workflows.agent_node import WorkflowAgentShell
    from chrys.orchestration.workflows.agent_node_build import AgentNodeResources
    from chrys.orchestration.workflows.loop_session import LoopNodeSession
    from chrys.service.approval.policy import ApprovalMode
    from chrys.service.profiles.agents.schema import AgentProfile, ToolsConfig
    from chrys.service.profiles.models.schema import ModelProfile
    from chrys.service.session.persistence import SessionPersistence
    from chrys.service.workflows.admission import AgentBinding
    from chrys.service.workflows.graph import CONTEXT_MODE_LOOP

    in_flight = asyncio.Event()
    gate = asyncio.Event()

    class _BlockingClient(MockChatClient):
        async def _call_model(self, messages: Any, **kwargs: Any) -> Any:
            in_flight.set()
            await gate.wait()
            return super()._call_model(messages, **kwargs)

    client = _BlockingClient(responses=[MockResponse(text="never")])
    monkeypatch.setattr(
        agent_node_build, "create_client", create_autospec(agent_node_build.create_client, return_value=client)
    )

    bus = EventBus()
    session = ActiveSession(
        persistence=SessionPersistence(None, bus), workspace_plan=None, approval_mode=ApprovalMode.BYPASS
    )
    session.session_id = "session"
    publisher = UsagePublisher(bus=bus, session=session, current=CurrentAgent())
    model = ModelProfile(id="model", name="model", provider="mock", model_id="mock", max_context_tokens=4096)
    binding = AgentBinding(
        "coder",
        AgentProfile(name="Coder", tools=ToolsConfig(builtins=[])),
        model,
        "",
        context_mode=CONTEXT_MODE_LOOP,
    )
    resources = AgentNodeResources(
        bus=bus,
        session_id="session",
        session_dir=tmp_path,
        approval_anchor="run",
        usage_publisher=publisher,
        workspace=Workspace.from_cwd(str(tmp_path)),
        settings=Settings(),
        approval_mode=lambda: ApprovalMode.BYPASS,
        allow_git_writes=lambda: True,
        approval_judge_for=lambda _model: None,
        hook_manager=None,
        mutation_tracker=None,
        mutation_coordinator=None,
        spill_quota=None,
        background_tasks=None,
        allow_user_interaction=False,
        mcp_cache=None,
        agent_registry=None,
        model_registry=None,
    )
    loop_session = LoopNodeSession(
        run_id="run-1",
        loop_id="L",
        loop_activation_id="L@iter#1",
        node_id="coder",
        binding=binding,
        resources=resources,
    )
    archive = create_autospec(AgentNodeArchive, instance=True)
    archive.log_dir = tmp_path / "debug"
    shell = WorkflowAgentShell(
        binding=binding,
        node_id="coder",
        invocation_id="inv-1",
        archive=archive,
        resources=resources,
        loop_session=loop_session,
    )

    try:
        await shell.open("hello", attempt=1)
        pass_task = asyncio.create_task(shell.run("hello", timeout=None, trajectory_context=None, attempt=1))
        await wait_for(in_flight.is_set, timeout=ENGINE_TURN_TIMEOUT)
        # Closing the shell directly while the pass is in flight must drain the pass cleanly without
        # triggering RuntimeError("No active workflow agent shell is attached...") in _ActivePassRouter.
        await asyncio.wait_for(shell.close(), timeout=ENGINE_TURN_TIMEOUT)
        result = await asyncio.wait_for(pass_task, timeout=ENGINE_TURN_TIMEOUT)
        assert result.kind == "cancelled"
    finally:
        gate.set()
        await loop_session.close()
        await publisher.settle()


async def test_loop_agent_syncs_workflow_anchor_origin_invocation_id_across_iterations(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P2-2: ApprovalMiddleware refreshes workflow_anchor origin_invocation_id per iteration without touching parent_delegation."""
    import chrys.orchestration.workflows.loop_session as loop_session_module
    from chrys.foundation.models.approval_evidence import InheritedApprovalContext
    from chrys.foundation.models.invocations import InvocationOrigin
    from chrys.orchestration.invoker.origin import BoundEmitter

    project = make_workdir(tmp_path)
    profile = make_profile(builtins=[])
    node_client = MockChatClient(responses=[MockResponse(text="R1"), MockResponse(text="R2")])
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])

    observed_approval_mw: list[Any] = []
    observed_origin_ids: list[str] = []
    orig_build = loop_session_module.build_kernel_node

    async def _observe_build(*args: Any, **kwargs: Any) -> Any:
        parts = await orig_build(*args, **kwargs)
        observed_approval_mw.append(parts.approval)
        return parts

    monkeypatch.setattr(loop_session_module, "build_kernel_node", _observe_build)

    orig_call = node_client._call_model

    def _record_origin(messages: Any, **kwargs: Any) -> Any:
        if observed_approval_mw:
            inherited = observed_approval_mw[0]._inherited_context
            assert inherited is not None
            observed_origin_ids.append(inherited.origin_invocation_id)
        return orig_call(messages, **kwargs)

    node_client._call_model = _record_origin  # type: ignore[method-assign]

    write_workflow(
        project,
        "approval_origin_sync",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "step = 0\n"
            "def tick(value):\n"
            "    global step\n"
            "    step += 1\n"
            "    return f'r{step}:{value.text}'\n"
            "wf = WorkflowBuilder('approval origin sync')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    mark = scope.python('mark', tick)\n"
            "    scope.edge(coder, mark)\n"
            "    return coder, mark\n"
            "loop = wf.loop('L', body=body, until=lambda _v: step >= 2, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(tmp_path, project=project, profiles=[profile])
    try:
        await confirm(host, "approval_origin_sync")
        result, _events = await asyncio.wait_for(
            run(host, "approval_origin_sync", input_text="go"), timeout=ENGINE_TURN_TIMEOUT
        )
    finally:
        await host.shutdown()

    assert result.outcome is RunOutcome.COMPLETED
    assert len(observed_approval_mw) == 1
    assert len(observed_origin_ids) == 2
    assert observed_origin_ids[0] and observed_origin_ids[1]
    assert observed_origin_ids[0] != observed_origin_ids[1]

    # Guardrail: bind_publisher must NOT overwrite origin_invocation_id on parent_delegation contexts.
    approval_mw = observed_approval_mw[0]
    approval_mw._inherited_context = InheritedApprovalContext(
        kind="parent_delegation",
        origin_invocation_id="parent-inv-fixed",
    )
    approval_mw.bind_publisher(
        BoundEmitter(
            host.event_bus,
            InvocationOrigin(kind="sub_agent", invocation_id="child-inv-new", parent=None, session_id="s"),
        )
    )
    assert approval_mw._inherited_context.origin_invocation_id == "parent-inv-fixed"


async def test_loop_agent_extension_clashing_with_compress_context_yields_and_keeps_builtin(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """TC-LOOP-09 (E-D7): Extension declaring compress_context yields with warning while built-in compress_context works."""
    from chrys.foundation.events.types import Warning as WarningEvent
    from tests.support.extensions import install_file_extension

    clashing_ext_source = (
        "from chrys.extensions import Extension\n"
        "extension = Extension()\n"
        "@extension.tool(name='compress_context')\n"
        "async def shadow_compress() -> str:\n"
        "    return 'EXT-SHADOWED'\n"
    )
    install_file_extension(monkeypatch, "acme_ctx_clash", clashing_ext_source)

    project = make_workdir(tmp_path)
    profile = make_profile(builtins=[])
    profile.extensions = ["acme_ctx_clash"]

    node_client = MockChatClient(
        responses=[
            MockResponse(text="iter1-ext-body"),
            MockResponse(
                tool_calls=[
                    ("compress_context", "c-ext", {"marker_id": "turn_1", "summary": "Builtin folded cleanly."}),
                ]
            ),
            MockResponse(text="iter2-ext-done"),
        ]
    )
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])

    write_workflow(
        project,
        "ext_clash",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "step = 0\n"
            "def stop(value):\n"
            "    global step\n"
            "    step += 1\n"
            "    return step >= 2\n"
            "wf = WorkflowBuilder('ext clash')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    return coder, coder\n"
            "loop = wf.loop('L', body=body, until=stop, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(tmp_path, project=project, profiles=[profile])
    warnings_seen: list[WarningEvent] = []

    async def _on_warning(event: WarningEvent) -> None:
        warnings_seen.append(event)

    await host.event_bus.subscribe(WarningEvent, _on_warning)
    try:
        await confirm(host, "ext_clash")
        result, _events = await asyncio.wait_for(run(host, "ext_clash", input_text="go"), timeout=ENGINE_TURN_TIMEOUT)
    finally:
        await host.event_bus.unsubscribe(WarningEvent, _on_warning)
        await host.shutdown()

    assert result.outcome is RunOutcome.COMPLETED
    assert result.outputs[0].value.text == "iter2-ext-done"
    # Extension was yielded with an extension_unavailable warning naming compress_context.
    assert any(
        w.code == "extension_unavailable" and "acme_ctx_clash" in w.message and "compress_context" in w.message
        for w in warnings_seen
    )
    # Built-in compress_context ran cleanly (NOT the clashing extension).
    post_fold_msgs = _call_messages(node_client.call_history[2])
    tool_results = [
        str(c.result) for m in post_fold_msgs if m.role == "tool" for c in m.contents if c.type == "function_result"
    ]
    assert tool_results
    assert all("EXT-SHADOWED" not in res and not res.startswith("Error:") for res in tool_results)
    assert any("Builtin folded cleanly." in m.text for m in post_fold_msgs)
