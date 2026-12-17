# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for workflow trajectory run tree analysis."""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path
from typing import Annotated

import pytest

from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import ApprovalRequest, ApprovalResponse
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.foundation.tool_kinds import KIND_FILESYSTEM_READ, set_tool_kind
from chrys.foundation.trajectory.context import (
    TRAJECTORY_CONTEXT_KWARG,
    TRAJECTORY_EXCHANGE_KWARG,
    ExchangeTrace,
    TrajectoryContext,
)
from chrys.foundation.trajectory.envelope import SYSTEM_ACTOR, EventDraft, monotonic_now_ns
from chrys.foundation.trajectory.event_types import EventType, RuntimeFinishReason
from chrys.foundation.trajectory.ids import new_analytics_id
from chrys.kernel import ChatMiddlewareLayer, ChatResponse, ChatResponseUpdate, Content, Message, ResponseStream
from chrys.kernel.tools import tool
from chrys.service.agent_middleware.control.approval import ApprovalMiddleware
from chrys.service.agent_middleware.events.sub_agent_events import SubAgentEventMiddleware
from chrys.service.analytics import Precision, TrajectoryAnalyzer
from chrys.service.analytics.export import perfetto_trace
from chrys.service.approval.policy import ApprovalMode, ApprovalPolicy
from chrys.service.hooks.events import HookEvent
from chrys.service.hooks.manager import HookManager
from chrys.service.hooks.schema import HookConfig, HookExecution, HookRun, HooksFile
from chrys.service.profiles.agents.schema import ApprovalConfig
from chrys.service.trajectory.session import SessionStartInfo, SessionTrajectory, trajectory_events_path
from tests.kernel._fakes import InvariantCheckedToolLoopLayer, _ScriptedClient, _WireRetryPolicy
from tests.service.analytics._events import NS, EventLog, measurement


class _TracedScriptedClient(_ScriptedClient):
    def get_response(
        self,
        messages,
        *,
        stream: bool = False,
        options=None,
        function_invocation_kwargs=None,
        **kwargs,
    ):
        client_kwargs = kwargs.get("client_kwargs") or {}
        trace = client_kwargs.get(TRAJECTORY_EXCHANGE_KWARG) or kwargs.get(TRAJECTORY_EXCHANGE_KWARG)
        inner = super().get_response(
            messages,
            stream=stream,
            options=options,
            function_invocation_kwargs=function_invocation_kwargs,
            **kwargs,
        )
        if not stream:

            async def _drive() -> ChatResponse:
                if isinstance(trace, ExchangeTrace):
                    trace.started()
                try:
                    response = await inner
                except BaseException:
                    if isinstance(trace, ExchangeTrace):
                        trace.finished(outcome="error")
                    raise
                if isinstance(trace, ExchangeTrace):
                    trace.finished(outcome="success")
                return response

            return _drive()

        async def _drive_stream():
            if isinstance(trace, ExchangeTrace):
                trace.started()
            try:
                async for update in inner:
                    if isinstance(trace, ExchangeTrace):
                        trace.chunk_observed(visible=bool(getattr(update, "text", None)))
                    yield update
            except BaseException:
                if isinstance(trace, ExchangeTrace):
                    trace.finished(outcome="error")
                raise
            if isinstance(trace, ExchangeTrace):
                trace.finished(outcome="success")

        return ResponseStream(_drive_stream(), finalizer=ChatResponse.from_updates)


def _perfetto_workflow_slices(analysis, samples) -> list[dict]:
    payload = perfetto_trace(analysis, samples)
    events = payload["traceEvents"]
    assert isinstance(events, list)
    return [ev for ev in events if isinstance(ev, dict) and ev.get("ph") == "X"]


@pytest.mark.parametrize("with_child_tool", [False, True])
def test_workflow_runs_preserve_retry_and_exchange_sharing_operation_id(tmp_path: Path, with_child_tool: bool) -> None:
    log = EventLog()
    log.coverage()
    run_id = "a" * 32
    node_id = "b" * 32
    model_run_id = "c" * 32
    cycle_id = "d" * 32
    first_exchange_id = "1" * 32
    shared_id = "e" * 32
    prep_id = "2" * 32
    tool_id = "f" * 32
    clock = {"/payload/duration_ms": measurement("monotonic_clock", method_version=1)}

    log.add("workflow.run.started", 0, operation_id=run_id, payload={"workflow": "wf-demo"})
    log.add("workflow.node.started", 1 * NS, operation_id=node_id, parent_operation_id=run_id)
    log.add("model.run.started", 2 * NS, operation_id=model_run_id, parent_operation_id=node_id)
    log.add("model.cycle.started", 3 * NS, operation_id=cycle_id, parent_operation_id=model_run_id)
    log.add("model.exchange.started", 4 * NS, operation_id=first_exchange_id, parent_operation_id=cycle_id)
    log.add(
        "model.exchange.finished",
        5 * NS,
        operation_id=first_exchange_id,
        parent_operation_id=cycle_id,
        payload={"outcome": "error", "duration_ms": 1000},
        measurements=clock,
    )
    log.add("retry.scheduled", 6 * NS, operation_id=shared_id, parent_operation_id=cycle_id)
    log.add(
        "retry.started",
        7 * NS,
        operation_id=shared_id,
        parent_operation_id=cycle_id,
    )
    log.add("model.exchange.started", 8 * NS, operation_id=shared_id, parent_operation_id=cycle_id)
    log.add(
        "model.exchange.finished",
        10 * NS,
        operation_id=shared_id,
        parent_operation_id=cycle_id,
        payload={"outcome": "success", "duration_ms": 2000},
        measurements=clock,
    )
    log.add(
        "model.cycle.finished",
        11 * NS,
        operation_id=cycle_id,
        parent_operation_id=model_run_id,
        payload={"outcome": "success", "duration_ms": 8000},
        measurements=clock,
    )
    if with_child_tool:
        log.span(
            "preparation",
            prep_id,
            12 * NS,
            14 * NS,
            parent_operation_id=shared_id,
            start_payload={"tool_name": "read_file", "tool_kind": "filesystem.read"},
        )
        log.span(
            "tool.operation",
            tool_id,
            15 * NS,
            18 * NS,
            parent_operation_id=shared_id,
            start_payload={"tool_name": "read_file", "tool_kind": "filesystem.read"},
        )
    log.add(
        "model.run.finished",
        19 * NS,
        operation_id=model_run_id,
        parent_operation_id=node_id,
        payload={"outcome": "success", "duration_ms": 17000},
        measurements=clock,
    )
    log.add(
        "workflow.node.finished",
        20 * NS,
        operation_id=node_id,
        parent_operation_id=run_id,
        payload={"outcome": "success", "duration_ms": 19000},
        measurements=clock,
    )
    log.add(
        "workflow.run.finished",
        21 * NS,
        operation_id=run_id,
        payload={"outcome": "ok", "duration_ms": 21000},
        measurements=clock,
    )

    path = tmp_path / "events.jsonl"
    log.write(path)
    analyzer = TrajectoryAnalyzer()
    analysis = analyzer.load(path)
    samples = analyzer.counter_samples()

    assert len(analysis.workflow_runs) == 1
    operations = analysis.workflow_runs[0].operations
    families_by_id = {(op.family, op.operation_id): op for op in operations}

    assert ("retry", shared_id) in families_by_id
    assert ("model.exchange", first_exchange_id) in families_by_id
    assert ("model.exchange", shared_id) in families_by_id
    assert families_by_id[("retry", shared_id)].precision is Precision.UNRESOLVED
    assert families_by_id[("model.exchange", shared_id)].precision is Precision.EXACT

    slices = _perfetto_workflow_slices(analysis, samples)
    slice_ids = {ev["args"]["operation_id"] for ev in slices if "args" in ev and "operation_id" in ev["args"]}
    assert shared_id in slice_ids

    if with_child_tool:
        assert ("preparation", prep_id) in families_by_id
        prep_op = families_by_id[("preparation", prep_id)]
        assert prep_op.precision is Precision.EXACT
        assert prep_op.reason is None
        assert ("tool.operation", tool_id) in families_by_id
        tool_op = families_by_id[("tool.operation", tool_id)]
        assert tool_op.precision is Precision.EXACT
        assert tool_op.reason is None
        assert prep_id in slice_ids
        assert tool_id in slice_ids


def test_workflow_causal_tool_rejects_early_start_or_branch_mismatch(tmp_path: Path) -> None:
    log = EventLog()
    log.coverage()
    run_id = "a" * 32
    node_id = "b" * 32
    model_run_id = "c" * 32
    cycle_id = "d" * 32
    exchange_id = "e" * 32
    early_tool_id = "1" * 32
    branch_tool_id = "2" * 32
    clock = {"/payload/duration_ms": measurement("monotonic_clock", method_version=1)}

    log.add("workflow.run.started", 0, operation_id=run_id, payload={"workflow": "wf-demo"})
    log.add("workflow.node.started", 1 * NS, operation_id=node_id, parent_operation_id=run_id)
    log.add("model.run.started", 2 * NS, operation_id=model_run_id, parent_operation_id=node_id)
    log.add("model.cycle.started", 3 * NS, operation_id=cycle_id, parent_operation_id=model_run_id)
    log.span(
        "tool.operation",
        early_tool_id,
        4 * NS,
        6 * NS,
        parent_operation_id=exchange_id,
        start_payload={"tool_name": "read_file", "tool_kind": "filesystem.read"},
    )
    log.add("model.exchange.started", 5 * NS, operation_id=exchange_id, parent_operation_id=cycle_id)
    log.add(
        "model.exchange.finished",
        7 * NS,
        operation_id=exchange_id,
        parent_operation_id=cycle_id,
        payload={"outcome": "success", "duration_ms": 2000},
        measurements=clock,
    )
    log.add(
        "model.cycle.finished",
        8 * NS,
        operation_id=cycle_id,
        parent_operation_id=model_run_id,
        payload={"outcome": "success", "duration_ms": 5000},
        measurements=clock,
    )
    log.span(
        "tool.operation",
        branch_tool_id,
        9 * NS,
        10 * NS,
        parent_operation_id=exchange_id,
        branch_id="9" * 32,
        start_payload={"tool_name": "read_file", "tool_kind": "filesystem.read"},
    )
    log.add(
        "model.run.finished",
        11 * NS,
        operation_id=model_run_id,
        parent_operation_id=node_id,
        payload={"outcome": "success", "duration_ms": 9000},
        measurements=clock,
    )
    log.add(
        "workflow.node.finished",
        12 * NS,
        operation_id=node_id,
        parent_operation_id=run_id,
        payload={"outcome": "success", "duration_ms": 11000},
        measurements=clock,
    )
    log.add(
        "workflow.run.finished",
        13 * NS,
        operation_id=run_id,
        payload={"outcome": "ok", "duration_ms": 13000},
        measurements=clock,
    )

    path = tmp_path / "events.jsonl"
    log.write(path)
    analysis = TrajectoryAnalyzer().load(path)
    families_by_id = {(op.family, op.operation_id): op for op in analysis.workflow_runs[0].operations}

    assert families_by_id[("tool.operation", early_tool_id)].precision is Precision.UNRESOLVED
    assert families_by_id[("tool.operation", branch_tool_id)].precision is Precision.UNRESOLVED


async def test_workflow_real_kernel_retry_with_sub_agent_middleware_preserves_exact_tool_and_perfetto(
    tmp_path: Path,
) -> None:
    session_id = "12345678-1234-1234-1234-123456789abc"
    session_dir = tmp_path / "session"
    session_traj = SessionTrajectory(
        session_id=session_id,
        session_dir=session_dir,
        config_dir=tmp_path / "config",
        session_start_info=lambda: SessionStartInfo(
            primary_cwd=str(tmp_path),
            agent_profile_fingerprint="a" * 64,
            model_profile_fingerprint="b" * 64,
        ),
    )

    run_id = new_analytics_id()
    node_id = new_analytics_id()
    model_run_id = new_analytics_id()
    node_actor = SYSTEM_ACTOR

    run_start_ns = monotonic_now_ns()
    await session_traj.emit(
        EventDraft(
            event_type=EventType.WORKFLOW_RUN_STARTED,
            actor=SYSTEM_ACTOR,
            operation_id=run_id,
            payload={"workflow": "wf-demo"},
        )
    )
    node_start_ns = monotonic_now_ns()
    await session_traj.emit(
        EventDraft(
            event_type=EventType.WORKFLOW_NODE_STARTED,
            actor=node_actor,
            operation_id=node_id,
            parent_operation_id=run_id,
            payload={"node": "node-1"},
        )
    )
    model_run_start_ns = monotonic_now_ns()
    await session_traj.emit(
        EventDraft(
            event_type=EventType.MODEL_RUN_STARTED,
            actor=node_actor,
            operation_id=model_run_id,
            parent_operation_id=node_id,
            payload={"agent": "Node"},
        )
    )

    @tool(name="echo_tool")
    def echo_tool(text: Annotated[str, "text to echo"]) -> str:
        return f"echo:{text}"

    bus = EventBus()
    origin = InvocationOrigin("workflow_node", session_id, node_id, None)
    sub_mw = SubAgentEventMiddleware(
        bus,
        agent_name="Node",
        invocation_id=node_id,
        session_id=session_id,
        origin=origin,
    )

    call_msg = Message(
        role="assistant",
        contents=[Content.from_function_call(call_id="call_1", name="echo_tool", arguments={"text": "ok"})],
    )
    final_msg = Message(role="assistant", contents=[Content.from_text("done")])
    wire = _TracedScriptedClient(
        [
            ConnectionError("transient network drop"),
            ChatResponse(messages=[call_msg]),
            ChatResponse(messages=[final_msg]),
        ]
    )
    layer = InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(wire), middleware=[sub_mw])
    policy = _WireRetryPolicy(max_retries=2)
    traj_ctx = TrajectoryContext(
        sink=session_traj,
        session_id=session_id,
        actor=node_actor,
        run_operation_id=model_run_id,
    )
    response = await layer.get_response(
        [Message("user", ["run echo"])],
        stream=False,
        options={"tools": [echo_tool]},
        client_kwargs={"wire_retry_policy": policy, TRAJECTORY_CONTEXT_KWARG: traj_ctx},
    )
    assert response.text == "done"

    clock_meta = {"/payload/duration_ms": {"source": "monotonic_clock", "method_version": 1}}
    model_end_ns = monotonic_now_ns()
    await session_traj.emit(
        EventDraft(
            event_type=EventType.MODEL_RUN_FINISHED,
            actor=node_actor,
            operation_id=model_run_id,
            parent_operation_id=node_id,
            payload={"outcome": "success", "duration_ms": max(0, (model_end_ns - model_run_start_ns) // 1_000_000)},
            measurements=clock_meta,
        )
    )
    node_end_ns = monotonic_now_ns()
    await session_traj.emit(
        EventDraft(
            event_type=EventType.WORKFLOW_NODE_FINISHED,
            actor=node_actor,
            operation_id=node_id,
            parent_operation_id=run_id,
            payload={"outcome": "success", "duration_ms": max(0, (node_end_ns - node_start_ns) // 1_000_000)},
            measurements=clock_meta,
        )
    )
    run_end_ns = monotonic_now_ns()
    await session_traj.emit(
        EventDraft(
            event_type=EventType.WORKFLOW_RUN_FINISHED,
            actor=SYSTEM_ACTOR,
            operation_id=run_id,
            payload={"outcome": "ok", "duration_ms": max(0, (run_end_ns - run_start_ns) // 1_000_000)},
            measurements=clock_meta,
        )
    )
    await session_traj.close(reason=RuntimeFinishReason.GRACEFUL_SHUTDOWN)
    events_path = trajectory_events_path(session_dir)
    analyzer = TrajectoryAnalyzer()
    analysis = analyzer.load(events_path)
    samples = analyzer.counter_samples()
    assert len(analysis.workflow_runs) == 1
    operations = analysis.workflow_runs[0].operations

    retry_ops = [op for op in operations if op.family == "retry"]
    exchange_ops = [op for op in operations if op.family == "model.exchange"]
    prep_ops = [op for op in operations if op.family == "preparation"]
    tool_ops = [op for op in operations if op.family == "tool.operation"]

    assert retry_ops
    assert any(op.precision is Precision.UNRESOLVED for op in retry_ops)
    shared_retry_ids = {op.operation_id for op in retry_ops}
    retried_exchanges = [op for op in exchange_ops if op.operation_id in shared_retry_ids]
    assert len(retried_exchanges) == 1
    assert retried_exchanges[0].precision is Precision.EXACT

    assert len(prep_ops) == 1
    assert prep_ops[0].precision is Precision.EXACT
    assert len(tool_ops) == 1
    assert tool_ops[0].precision is Precision.EXACT

    slices = _perfetto_workflow_slices(analysis, samples)
    slice_ids = {ev["args"]["operation_id"] for ev in slices if "args" in ev and "operation_id" in ev["args"]}
    assert retried_exchanges[0].operation_id in slice_ids
    assert prep_ops[0].operation_id in slice_ids
    assert tool_ops[0].operation_id in slice_ids


async def _run_real_workflow_read_file_session(tmp_path: Path, *, stream: bool, retry_count: int) -> Path:
    session_id = "12345678-1234-1234-1234-123456789abc"
    session_dir = tmp_path / "session"
    session_traj = SessionTrajectory(
        session_id=session_id,
        session_dir=session_dir,
        config_dir=tmp_path / "config",
        session_start_info=lambda: SessionStartInfo(
            primary_cwd=str(tmp_path),
            agent_profile_fingerprint="a" * 64,
            model_profile_fingerprint="b" * 64,
        ),
    )

    run_id = new_analytics_id()
    node_id = new_analytics_id()
    model_run_id = new_analytics_id()
    node_actor = SYSTEM_ACTOR

    run_start_ns = monotonic_now_ns()
    await session_traj.emit(
        EventDraft(
            event_type=EventType.WORKFLOW_RUN_STARTED,
            actor=SYSTEM_ACTOR,
            operation_id=run_id,
            payload={"workflow": "wf-demo"},
        )
    )
    node_start_ns = monotonic_now_ns()
    await session_traj.emit(
        EventDraft(
            event_type=EventType.WORKFLOW_NODE_STARTED,
            actor=node_actor,
            operation_id=node_id,
            parent_operation_id=run_id,
            payload={"node": "node-1"},
        )
    )
    model_run_start_ns = monotonic_now_ns()
    await session_traj.emit(
        EventDraft(
            event_type=EventType.MODEL_RUN_STARTED,
            actor=node_actor,
            operation_id=model_run_id,
            parent_operation_id=node_id,
            payload={"agent": "Node"},
        )
    )

    @tool(name="read_file")
    def read_file_tool(path: Annotated[str, "file path"]) -> str:
        return f"contents:{path}"

    set_tool_kind(read_file_tool, KIND_FILESYSTEM_READ)

    hook_manager = HookManager(
        hooks_dir=tmp_path,
        file=HooksFile(
            hooks=[
                HookConfig(
                    id="gate-read",
                    event=HookEvent.BEFORE_TOOL_CALL,
                    run=HookRun(type="command", argv=[sys.executable, "-c", "import time; time.sleep(0.01)"]),
                    execution=HookExecution(mode="blocking", timeout_seconds=5),
                )
            ],
            source=str(tmp_path / "hooks.yaml"),
        ),
    )
    bus = EventBus()

    async def _approve(event: ApprovalRequest) -> None:
        await asyncio.sleep(0.01)
        await bus.publish(ApprovalResponse(request_id=event.request_id, approved=True))

    await bus.subscribe(ApprovalRequest, _approve)

    origin = InvocationOrigin("workflow_node", session_id, node_id, None)
    sub_mw = SubAgentEventMiddleware(
        bus,
        agent_name="Node",
        invocation_id=node_id,
        hook_manager=hook_manager,
        session_id=session_id,
        origin=origin,
    )
    approval_mw = ApprovalMiddleware(
        ApprovalPolicy(ApprovalConfig(default="require"), tools=[read_file_tool]),
        bus,
        approval_mode=ApprovalMode.MANUAL,
        hook_manager=hook_manager,
        session_id=session_id,
        profile_name="Code",
        workspace_cwd=str(tmp_path),
    )

    call_content = Content.from_function_call(call_id="call_1", name="read_file", arguments={"path": "README.md"})
    if stream:
        turns: list[object] = [ConnectionError(f"HTTP 429 #{i}") for i in range(retry_count)]
        turns.append([ChatResponseUpdate(contents=[call_content], role="assistant", message_id="m1")])
        turns.append([ChatResponseUpdate(contents=[Content.from_text("done")], role="assistant", message_id="m2")])
    else:
        turns = [ConnectionError(f"HTTP 429 #{i}") for i in range(retry_count)]
        turns.append(ChatResponse(messages=[Message(role="assistant", contents=[call_content])]))
        turns.append(ChatResponse(messages=[Message(role="assistant", contents=[Content.from_text("done")])]))

    wire = _TracedScriptedClient(turns)
    layer = InvariantCheckedToolLoopLayer(ChatMiddlewareLayer(wire), middleware=[sub_mw, approval_mw])
    policy = _WireRetryPolicy(max_retries=3)
    traj_ctx = TrajectoryContext(
        sink=session_traj,
        session_id=session_id,
        actor=node_actor,
        run_operation_id=model_run_id,
    )

    try:
        if stream:
            rs = layer.get_response(
                [Message("user", ["read README"])],
                stream=True,
                options={"tools": [read_file_tool]},
                client_kwargs={"wire_retry_policy": policy, TRAJECTORY_CONTEXT_KWARG: traj_ctx},
            )
            async for _u in rs:
                pass
            response = await rs.get_final_response()
        else:
            response = await layer.get_response(
                [Message("user", ["read README"])],
                stream=False,
                options={"tools": [read_file_tool]},
                client_kwargs={"wire_retry_policy": policy, TRAJECTORY_CONTEXT_KWARG: traj_ctx},
            )
        assert response.text == "done"
    finally:
        await bus.unsubscribe(ApprovalRequest, _approve)
        await approval_mw.close()

    clock_meta = {"/payload/duration_ms": {"source": "monotonic_clock", "method_version": 1}}
    model_end_ns = monotonic_now_ns()
    await session_traj.emit(
        EventDraft(
            event_type=EventType.MODEL_RUN_FINISHED,
            actor=node_actor,
            operation_id=model_run_id,
            parent_operation_id=node_id,
            payload={"outcome": "success", "duration_ms": max(0, (model_end_ns - model_run_start_ns) // 1_000_000)},
            measurements=clock_meta,
        )
    )
    node_end_ns = monotonic_now_ns()
    await session_traj.emit(
        EventDraft(
            event_type=EventType.WORKFLOW_NODE_FINISHED,
            actor=node_actor,
            operation_id=node_id,
            parent_operation_id=run_id,
            payload={"outcome": "success", "duration_ms": max(0, (node_end_ns - node_start_ns) // 1_000_000)},
            measurements=clock_meta,
        )
    )
    run_end_ns = monotonic_now_ns()
    await session_traj.emit(
        EventDraft(
            event_type=EventType.WORKFLOW_RUN_FINISHED,
            actor=SYSTEM_ACTOR,
            operation_id=run_id,
            payload={"outcome": "ok", "duration_ms": max(0, (run_end_ns - run_start_ns) // 1_000_000)},
            measurements=clock_meta,
        )
    )
    await session_traj.close(reason=RuntimeFinishReason.GRACEFUL_SHUTDOWN)
    return trajectory_events_path(session_dir)


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("retry_count", [0, 1, 2])
async def test_workflow_node_with_manual_approval_and_blocking_before_tool_hook(
    tmp_path: Path, stream: bool, retry_count: int
) -> None:
    events_path = await _run_real_workflow_read_file_session(tmp_path, stream=stream, retry_count=retry_count)
    analyzer = TrajectoryAnalyzer()
    analysis = analyzer.load(events_path)
    samples = analyzer.counter_samples()
    assert len(analysis.workflow_runs) == 1
    operations = analysis.workflow_runs[0].operations

    prep_ops = [op for op in operations if op.family == "preparation"]
    tool_ops = [op for op in operations if op.family == "tool.operation"]
    approval_ops = [op for op in operations if op.family == "approval"]
    hook_ops = [op for op in operations if op.family == "hook.operation"]
    retry_ops = [op for op in operations if op.family == "retry"]
    exchange_ops = [op for op in operations if op.family == "model.exchange"]

    assert len(prep_ops) == 1
    assert prep_ops[0].precision is Precision.EXACT
    assert len(tool_ops) == 1
    assert tool_ops[0].precision is Precision.EXACT
    assert len(approval_ops) == 1
    assert approval_ops[0].precision is Precision.EXACT
    assert len(hook_ops) == 1
    assert hook_ops[0].precision is Precision.EXACT

    assert len(retry_ops) == retry_count
    assert all(op.precision is Precision.UNRESOLVED for op in retry_ops)
    if retry_count:
        shared_retry_ids = {op.operation_id for op in retry_ops}
        retried_exchanges = [op for op in exchange_ops if op.operation_id in shared_retry_ids]
        assert len(retried_exchanges) == retry_count
        assert all(op.precision is Precision.EXACT for op in retried_exchanges)

    slices = _perfetto_workflow_slices(analysis, samples)
    slice_keys = {(ev.get("cat"), ev["args"]["operation_id"]) for ev in slices if "args" in ev}
    assert ("preparation", prep_ops[0].operation_id) in slice_keys
    assert ("tool.operation", tool_ops[0].operation_id) in slice_keys
    assert ("approval", approval_ops[0].operation_id) in slice_keys
    assert ("hook.operation", hook_ops[0].operation_id) in slice_keys
    for exchange_op in exchange_ops:
        assert exchange_op.precision is Precision.EXACT
        assert ("model.exchange", exchange_op.operation_id) in slice_keys


def test_workflow_approval_and_hook_reject_out_of_window_or_branch_mismatch(tmp_path: Path) -> None:
    log = EventLog()
    log.coverage()
    run_id = "a" * 32
    node_id = "b" * 32
    model_run_id = "c" * 32
    cycle_id = "d" * 32
    exchange_id = "e" * 32
    prep_id = "1" * 32
    tool_id = "2" * 32
    bad_approval_id = "3" * 32
    bad_hook_id = "4" * 32
    branch_hook_id = "5" * 32
    clock = {"/payload/duration_ms": measurement("monotonic_clock", method_version=1)}

    log.add("workflow.run.started", 0, operation_id=run_id, payload={"workflow": "wf-demo"})
    log.add("workflow.node.started", 1 * NS, operation_id=node_id, parent_operation_id=run_id)
    log.add("model.run.started", 2 * NS, operation_id=model_run_id, parent_operation_id=node_id)
    log.add("model.cycle.started", 3 * NS, operation_id=cycle_id, parent_operation_id=model_run_id)
    log.add("model.exchange.started", 4 * NS, operation_id=exchange_id, parent_operation_id=cycle_id)
    log.add(
        "model.exchange.finished",
        5 * NS,
        operation_id=exchange_id,
        parent_operation_id=cycle_id,
        payload={"outcome": "success", "duration_ms": 1000},
        measurements=clock,
    )
    log.add(
        "model.cycle.finished",
        6 * NS,
        operation_id=cycle_id,
        parent_operation_id=model_run_id,
        payload={"outcome": "success", "duration_ms": 3000},
        measurements=clock,
    )
    log.span(
        "preparation",
        prep_id,
        7 * NS,
        10 * NS,
        parent_operation_id=exchange_id,
        start_payload={"scope": "tool_preamble", "target_operation_id": tool_id},
    )
    # Blocking before_tool_call hook extending past tool_preamble finish -> UNRESOLVED
    log.span(
        "hook.operation",
        bad_hook_id,
        8 * NS,
        11 * NS,
        parent_operation_id=tool_id,
        start_payload={
            "hook_key": "h1",
            "hook_event": "before_tool_call",
            "execution_mode": "blocking",
            "target_operation_id": tool_id,
        },
    )
    # Blocking before_tool_call hook on wrong branch -> UNRESOLVED
    log.span(
        "hook.operation",
        branch_hook_id,
        8 * NS,
        9 * NS,
        parent_operation_id=tool_id,
        branch_id="9" * 32,
        start_payload={
            "hook_key": "h2",
            "hook_event": "before_tool_call",
            "execution_mode": "blocking",
            "target_operation_id": tool_id,
        },
    )
    log.span(
        "tool.operation",
        tool_id,
        12 * NS,
        16 * NS,
        parent_operation_id=exchange_id,
        start_payload={"tool_name": "read_file", "tool_kind": "filesystem.read"},
    )
    # Approval ending after tool.operation finish -> UNRESOLVED
    log.add(
        "approval.requested",
        13 * NS,
        operation_id=tool_id,
        parent_operation_id=exchange_id,
        payload={
            "approval_request_id": bad_approval_id,
            "target_tool_operation_id": tool_id,
            "approval_mode": "manual",
            "approval_level": "tool",
            "tool_name": "read_file",
        },
    )
    log.add(
        "approval.resolved",
        17 * NS,
        operation_id=tool_id,
        parent_operation_id=exchange_id,
        payload={
            "approval_request_id": bad_approval_id,
            "target_tool_operation_id": tool_id,
            "wait_ms": 4000,
        },
        measurements={"/payload/wait_ms": measurement("monotonic_clock", method_version=1)},
    )
    log.add(
        "model.run.finished",
        18 * NS,
        operation_id=model_run_id,
        parent_operation_id=node_id,
        payload={"outcome": "success", "duration_ms": 16000},
        measurements=clock,
    )
    log.add(
        "workflow.node.finished",
        19 * NS,
        operation_id=node_id,
        parent_operation_id=run_id,
        payload={"outcome": "success", "duration_ms": 18000},
        measurements=clock,
    )
    log.add(
        "workflow.run.finished",
        20 * NS,
        operation_id=run_id,
        payload={"outcome": "ok", "duration_ms": 20000},
        measurements=clock,
    )

    path = tmp_path / "events.jsonl"
    log.write(path)
    analysis = TrajectoryAnalyzer().load(path)
    families_by_id = {(op.family, op.operation_id): op for op in analysis.workflow_runs[0].operations}

    assert families_by_id[("preparation", prep_id)].precision is Precision.EXACT
    assert families_by_id[("tool.operation", tool_id)].precision is Precision.EXACT
    assert families_by_id[("hook.operation", bad_hook_id)].precision is Precision.UNRESOLVED
    assert families_by_id[("hook.operation", branch_hook_id)].precision is Precision.UNRESOLVED
    assert families_by_id[("approval", bad_approval_id)].precision is Precision.UNRESOLVED


def test_workflow_after_tool_approval_and_async_hooks_preserve_exact_perfetto(tmp_path: Path) -> None:
    log = EventLog()
    log.coverage()
    run_id = "a" * 32
    node_id = "b" * 32
    model_run_id = "c" * 32
    cycle_id = "d" * 32
    exchange_id = "e" * 32
    prep_id = "1" * 32
    tool_id = "2" * 32
    approval_id = "3" * 32
    after_hook_id = "4" * 32
    approval_hook_id = "5" * 32
    async_hook_id = "6" * 32
    clock = {"/payload/duration_ms": measurement("monotonic_clock", method_version=1)}

    log.add("workflow.run.started", 0, operation_id=run_id, payload={"workflow": "wf-demo"})
    log.add("workflow.node.started", 1 * NS, operation_id=node_id, parent_operation_id=run_id)
    log.add("model.run.started", 2 * NS, operation_id=model_run_id, parent_operation_id=node_id)
    log.add("model.cycle.started", 3 * NS, operation_id=cycle_id, parent_operation_id=model_run_id)
    log.add("model.exchange.started", 4 * NS, operation_id=exchange_id, parent_operation_id=cycle_id)
    log.add(
        "model.exchange.finished",
        5 * NS,
        operation_id=exchange_id,
        parent_operation_id=cycle_id,
        payload={"outcome": "success", "duration_ms": 1000},
        measurements=clock,
    )
    log.add(
        "model.cycle.finished",
        6 * NS,
        operation_id=cycle_id,
        parent_operation_id=model_run_id,
        payload={"outcome": "success", "duration_ms": 3000},
        measurements=clock,
    )
    log.span(
        "preparation",
        prep_id,
        7 * NS,
        10 * NS,
        parent_operation_id=exchange_id,
        start_payload={"scope": "tool_preamble", "target_operation_id": tool_id},
    )
    # Async before_tool_call hook overlaps past preamble and tool end -> still EXACT (concurrent)
    log.span(
        "hook.operation",
        async_hook_id,
        8 * NS,
        18 * NS,
        parent_operation_id=tool_id,
        start_payload={
            "hook_key": "async-audit",
            "hook_event": "before_tool_call",
            "execution_mode": "async",
            "target_operation_id": tool_id,
        },
    )
    log.add(
        "tool.operation.started",
        11 * NS,
        operation_id=tool_id,
        parent_operation_id=exchange_id,
        payload={"tool_name": "read_file", "tool_kind": "filesystem.read"},
    )
    log.add(
        "approval.requested",
        12 * NS,
        operation_id=tool_id,
        parent_operation_id=exchange_id,
        payload={
            "approval_request_id": approval_id,
            "target_tool_operation_id": tool_id,
            "approval_mode": "manual",
            "approval_level": "tool",
            "tool_name": "read_file",
        },
    )
    log.span(
        "hook.operation",
        approval_hook_id,
        13 * NS,
        14 * NS,
        parent_operation_id=approval_id,
        start_payload={
            "hook_key": "approval-obs",
            "hook_event": "approval_requested",
            "execution_mode": "blocking",
            "target_operation_id": approval_id,
        },
    )
    log.add(
        "approval.resolved",
        15 * NS,
        operation_id=tool_id,
        parent_operation_id=exchange_id,
        payload={
            "approval_request_id": approval_id,
            "target_tool_operation_id": tool_id,
            "wait_ms": 3000,
        },
        measurements={"/payload/wait_ms": measurement("monotonic_clock", method_version=1)},
    )
    log.span(
        "hook.operation",
        after_hook_id,
        15 * NS,
        16 * NS,
        parent_operation_id=tool_id,
        start_payload={
            "hook_key": "after-tool",
            "hook_event": "after_tool_call",
            "execution_mode": "blocking",
            "target_operation_id": tool_id,
        },
    )
    log.add(
        "tool.operation.finished",
        17 * NS,
        operation_id=tool_id,
        parent_operation_id=exchange_id,
        payload={"outcome": "success", "duration_ms": 6000},
        measurements=clock,
    )
    log.add(
        "model.run.finished",
        19 * NS,
        operation_id=model_run_id,
        parent_operation_id=node_id,
        payload={"outcome": "success", "duration_ms": 17000},
        measurements=clock,
    )
    log.add(
        "workflow.node.finished",
        20 * NS,
        operation_id=node_id,
        parent_operation_id=run_id,
        payload={"outcome": "success", "duration_ms": 19000},
        measurements=clock,
    )
    log.add(
        "workflow.run.finished",
        21 * NS,
        operation_id=run_id,
        payload={"outcome": "ok", "duration_ms": 21000},
        measurements=clock,
    )

    path = tmp_path / "events.jsonl"
    log.write(path)
    analyzer = TrajectoryAnalyzer()
    analysis = analyzer.load(path)
    samples = analyzer.counter_samples()
    families_by_id = {(op.family, op.operation_id): op for op in analysis.workflow_runs[0].operations}

    for key in [
        ("approval", approval_id),
        ("hook.operation", approval_hook_id),
        ("hook.operation", after_hook_id),
        ("hook.operation", async_hook_id),
    ]:
        assert families_by_id[key].precision is Precision.EXACT

    slice_keys = {
        (ev.get("cat"), ev["args"]["operation_id"])
        for ev in _perfetto_workflow_slices(analysis, samples)
        if "args" in ev
    }
    assert ("approval", approval_id) in slice_keys
    assert ("hook.operation", approval_hook_id) in slice_keys
    assert ("hook.operation", after_hook_id) in slice_keys
    assert ("hook.operation", async_hook_id) in slice_keys


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("retry_count", [0, 1, 2])
async def test_workflow_inflight_snapshot_preserves_completed_tool_and_exchange_slices(
    tmp_path: Path, stream: bool, retry_count: int
) -> None:
    import json

    events_path = await _run_real_workflow_read_file_session(tmp_path, stream=stream, retry_count=retry_count)
    lines = events_path.read_text(encoding="utf-8").splitlines(keepends=True)
    records = [json.loads(line) for line in lines]

    # Cut right at the final model.exchange.started (after read_file finished, next model call in flight).
    exchange_starts = [rec for rec in records if rec["event_type"] == EventType.MODEL_EXCHANGE_STARTED]
    assert len(exchange_starts) == retry_count + 2
    open_exchange = exchange_starts[-1]
    cutoff_seq = open_exchange["sequence"]

    inflight_path = tmp_path / "inflight.jsonl"
    inflight_path.write_text(
        "".join(line for line, rec in zip(lines, records, strict=True) if rec["sequence"] <= cutoff_seq),
        encoding="utf-8",
    )

    analyzer = TrajectoryAnalyzer()
    analysis = analyzer.load(inflight_path)
    samples = analyzer.counter_samples()
    assert len(analysis.workflow_runs) == 1
    run = analysis.workflow_runs[0]
    assert run.elapsed_ns.precision is Precision.UNRESOLVED

    ops_by_key = {(op.family, op.operation_id): op for op in run.operations}
    assert ops_by_key[("workflow.run", run.run_id)].precision is Precision.UNRESOLVED
    assert next(op for op in run.operations if op.family == "workflow.node").precision is Precision.UNRESOLVED
    assert next(op for op in run.operations if op.family == "model.run").precision is Precision.UNRESOLVED
    assert ops_by_key[("model.exchange", open_exchange["operation_id"])].precision is Precision.UNRESOLVED

    cycle_ops = [op for op in run.operations if op.family == "model.cycle"]
    assert len(cycle_ops) >= 1 and cycle_ops[0].precision is Precision.EXACT
    completed_exchanges = [
        op
        for op in run.operations
        if op.family == "model.exchange" and op.operation_id != open_exchange["operation_id"]
    ]
    assert len(completed_exchanges) == retry_count + 1
    assert all(op.precision is Precision.EXACT for op in completed_exchanges)

    prep_op = next(op for op in run.operations if op.family == "preparation")
    tool_op = next(op for op in run.operations if op.family == "tool.operation")
    approval_op = next(op for op in run.operations if op.family == "approval")
    hook_op = next(op for op in run.operations if op.family == "hook.operation")
    for completed in (prep_op, tool_op, approval_op, hook_op):
        assert completed.precision is Precision.EXACT

    slice_keys = {
        (ev.get("cat"), ev["args"]["operation_id"])
        for ev in _perfetto_workflow_slices(analysis, samples)
        if "args" in ev
    }
    assert ("workflow.run", run.run_id) not in slice_keys
    assert ("model.exchange", open_exchange["operation_id"]) not in slice_keys
    assert ("model.cycle", cycle_ops[0].operation_id) in slice_keys
    for ex in completed_exchanges:
        assert ("model.exchange", ex.operation_id) in slice_keys
    assert ("preparation", prep_op.operation_id) in slice_keys
    assert ("tool.operation", tool_op.operation_id) in slice_keys
    assert ("approval", approval_op.operation_id) in slice_keys
    assert ("hook.operation", hook_op.operation_id) in slice_keys


@pytest.mark.parametrize("broken_mode", ["missing_start", "duplicate_start"])
def test_workflow_broken_parent_fails_closed_for_completed_children(tmp_path: Path, broken_mode: str) -> None:
    log = EventLog()
    log.coverage()
    run_id = "a" * 32
    node_id = "b" * 32
    clock = {"/payload/duration_ms": measurement("monotonic_clock", method_version=1)}

    if broken_mode == "missing_start":
        log.span("workflow.node", node_id, 1 * NS, 5 * NS, parent_operation_id=run_id)
        log.add(
            "workflow.run.finished",
            6 * NS,
            operation_id=run_id,
            payload={"outcome": "ok", "duration_ms": 6000},
            measurements=clock,
        )
    else:
        log.add("workflow.run.started", 0, operation_id=run_id, payload={"workflow": "wf-demo"})
        log.add("workflow.run.started", 1 * NS, operation_id=run_id, payload={"workflow": "wf-demo"})
        log.span("workflow.node", node_id, 2 * NS, 5 * NS, parent_operation_id=run_id)
        log.add(
            "workflow.run.finished",
            6 * NS,
            operation_id=run_id,
            payload={"outcome": "ok", "duration_ms": 6000},
            measurements=clock,
        )

    path = tmp_path / "events.jsonl"
    log.write(path)
    analyzer = TrajectoryAnalyzer()
    analysis = analyzer.load(path)
    samples = analyzer.counter_samples()
    node_op = next(op for op in analysis.workflow_runs[0].operations if op.family == "workflow.node")
    assert node_op.precision is Precision.UNRESOLVED
    assert _perfetto_workflow_slices(analysis, samples) == []


def test_workflow_rejects_out_of_bounds_async_hook_and_post_run_causal_tool(tmp_path: Path) -> None:
    # Case 1: async workflow_run_start hook completes (1-2s) BEFORE workflow.run starts (3-9s)
    log1 = EventLog()
    log1.coverage()
    run_id = "a" * 32
    early_hook_id = "b" * 32
    clock = {"/payload/duration_ms": measurement("monotonic_clock", method_version=1)}

    log1.span(
        "hook.operation",
        early_hook_id,
        1 * NS,
        2 * NS,
        parent_operation_id=run_id,
        start_payload={
            "hook_key": "async-start",
            "hook_event": "workflow_run_start",
            "execution_mode": "async",
            "target_operation_id": run_id,
        },
    )
    log1.add("workflow.run.started", 3 * NS, operation_id=run_id, payload={"workflow": "wf-demo"})
    log1.add(
        "workflow.run.finished",
        9 * NS,
        operation_id=run_id,
        payload={"outcome": "ok", "duration_ms": 6000},
        measurements=clock,
    )
    path1 = tmp_path / "early_hook.jsonl"
    log1.write(path1)
    analyzer1 = TrajectoryAnalyzer()
    analysis1 = analyzer1.load(path1)
    samples1 = analyzer1.counter_samples()
    ops1 = {(op.family, op.operation_id): op for op in analysis1.workflow_runs[0].operations}
    assert ops1[("workflow.run", run_id)].precision is Precision.EXACT
    assert ops1[("hook.operation", early_hook_id)].precision is Precision.UNRESOLVED
    slice_keys1 = {(ev.get("cat"), ev["args"]["operation_id"]) for ev in _perfetto_workflow_slices(analysis1, samples1)}
    assert ("hook.operation", early_hook_id) not in slice_keys1

    # Case 2: causal tool under model.exchange runs (23-24s) AFTER workflow.run finished (22s)
    log2 = EventLog()
    log2.coverage()
    node_id = "c" * 32
    model_run_id = "d" * 32
    cycle_id = "e" * 32
    exchange_id = "f" * 32
    prep_id = "1" * 32
    tool_id = "2" * 32

    log2.add("workflow.run.started", 0, operation_id=run_id, payload={"workflow": "wf-demo"})
    log2.add("workflow.node.started", 1 * NS, operation_id=node_id, parent_operation_id=run_id)
    log2.add("model.run.started", 2 * NS, operation_id=model_run_id, parent_operation_id=node_id)
    log2.add("model.cycle.started", 3 * NS, operation_id=cycle_id, parent_operation_id=model_run_id)
    log2.span("model.exchange", exchange_id, 4 * NS, 9 * NS, parent_operation_id=cycle_id)
    log2.add(
        "model.cycle.finished",
        10 * NS,
        operation_id=cycle_id,
        parent_operation_id=model_run_id,
        payload={"outcome": "success", "duration_ms": 7000},
        measurements=clock,
    )
    log2.add(
        "model.run.finished",
        20 * NS,
        operation_id=model_run_id,
        parent_operation_id=node_id,
        payload={"outcome": "success", "duration_ms": 18000},
        measurements=clock,
    )
    log2.add(
        "workflow.node.finished",
        21 * NS,
        operation_id=node_id,
        parent_operation_id=run_id,
        payload={"outcome": "success", "duration_ms": 20000},
        measurements=clock,
    )
    log2.add(
        "workflow.run.finished",
        22 * NS,
        operation_id=run_id,
        payload={"outcome": "ok", "duration_ms": 22000},
        measurements=clock,
    )
    log2.span(
        "preparation",
        prep_id,
        23 * NS,
        23 * NS + 500_000_000,
        parent_operation_id=exchange_id,
        start_payload={"scope": "tool_preamble", "target_operation_id": tool_id},
    )
    log2.span(
        "tool.operation",
        tool_id,
        23 * NS + 500_000_000,
        24 * NS,
        parent_operation_id=exchange_id,
        start_payload={"tool_name": "read_file", "tool_kind": "filesystem.read"},
    )
    path2 = tmp_path / "post_run_tool.jsonl"
    log2.write(path2)
    analyzer2 = TrajectoryAnalyzer()
    analysis2 = analyzer2.load(path2)
    samples2 = analyzer2.counter_samples()
    ops2 = {(op.family, op.operation_id): op for op in analysis2.workflow_runs[0].operations}
    assert ops2[("preparation", prep_id)].precision is Precision.UNRESOLVED
    assert ops2[("tool.operation", tool_id)].precision is Precision.UNRESOLVED
    slice_keys2 = {(ev.get("cat"), ev["args"]["operation_id"]) for ev in _perfetto_workflow_slices(analysis2, samples2)}
    assert ("preparation", prep_id) not in slice_keys2
    assert ("tool.operation", tool_id) not in slice_keys2

    # Case 3: legal concurrent hooks (before_tool_call 4-8s, after_tool_call 7-11s) crossing tool (5-7s) & run (3-9s)
    log3 = EventLog()
    log3.coverage()
    before_hook_id = "3" * 32
    after_hook_id = "4" * 32
    log3.add("workflow.run.started", 3 * NS, operation_id=run_id, payload={"workflow": "wf-demo"})
    log3.add("workflow.node.started", 3 * NS + 100_000_000, operation_id=node_id, parent_operation_id=run_id)
    log3.span(
        "hook.operation",
        before_hook_id,
        4 * NS,
        8 * NS,
        parent_operation_id=tool_id,
        start_payload={
            "hook_key": "async-before",
            "hook_event": "before_tool_call",
            "execution_mode": "async",
            "target_operation_id": tool_id,
        },
    )
    log3.span("tool.operation", tool_id, 5 * NS, 7 * NS, parent_operation_id=node_id)
    log3.span(
        "hook.operation",
        after_hook_id,
        7 * NS,
        11 * NS,
        parent_operation_id=tool_id,
        start_payload={
            "hook_key": "async-after",
            "hook_event": "after_tool_call",
            "execution_mode": "async",
            "target_operation_id": tool_id,
        },
    )
    log3.add(
        "workflow.node.finished",
        8 * NS + 500_000_000,
        operation_id=node_id,
        parent_operation_id=run_id,
        payload={"outcome": "success", "duration_ms": 5400},
        measurements=clock,
    )
    log3.add(
        "workflow.run.finished",
        9 * NS,
        operation_id=run_id,
        payload={"outcome": "ok", "duration_ms": 6000},
        measurements=clock,
    )
    path3 = tmp_path / "legal_concurrent_hooks.jsonl"
    log3.write(path3)
    analyzer3 = TrajectoryAnalyzer()
    analysis3 = analyzer3.load(path3)
    samples3 = analyzer3.counter_samples()
    ops3 = {(op.family, op.operation_id): op for op in analysis3.workflow_runs[0].operations}
    assert ops3[("hook.operation", before_hook_id)].precision is Precision.EXACT
    assert ops3[("hook.operation", after_hook_id)].precision is Precision.EXACT
    slice_keys3 = {(ev.get("cat"), ev["args"]["operation_id"]) for ev in _perfetto_workflow_slices(analysis3, samples3)}
    assert ("hook.operation", before_hook_id) in slice_keys3
    assert ("hook.operation", after_hook_id) in slice_keys3


@pytest.mark.parametrize("with_retry", [False, True])
def test_before_tool_call_hook_confirmation_wait_survives_tool_start_with_and_without_retry(
    tmp_path: Path, with_retry: bool
) -> None:
    run_id = "a" * 32
    node_id = "b" * 32
    model_run_id = "c" * 32
    cycle_id = "d" * 32
    exchange_id = "e" * 32
    prep_id = "1" * 32
    tool_id = "2" * 32
    hook_id = "3" * 32
    wait_id = "4" * 32
    bad_wait_id = "5" * 32
    clock = {"/payload/duration_ms": measurement("monotonic_clock", method_version=1)}

    def _build_log(*, include_tool_start: bool, include_tool_and_run_finish: bool) -> EventLog:
        log = EventLog()
        log.coverage()
        log.add("workflow.run.started", 0, operation_id=run_id, payload={"workflow": "wf-demo"})
        log.add("workflow.node.started", 1 * NS, operation_id=node_id, parent_operation_id=run_id)
        log.add("model.run.started", 2 * NS, operation_id=model_run_id, parent_operation_id=node_id)
        log.add("model.cycle.started", 3 * NS, operation_id=cycle_id, parent_operation_id=model_run_id)
        if with_retry:
            first_exchange_id = "f" * 32
            log.add("model.exchange.started", 4 * NS, operation_id=first_exchange_id, parent_operation_id=cycle_id)
            log.add(
                "model.exchange.finished",
                5 * NS,
                operation_id=first_exchange_id,
                parent_operation_id=cycle_id,
                payload={"outcome": "error", "duration_ms": 1000},
                measurements=clock,
            )
            log.add("retry.scheduled", 6 * NS, operation_id=exchange_id, parent_operation_id=cycle_id)
            log.add("retry.started", 7 * NS, operation_id=exchange_id, parent_operation_id=cycle_id)
        log.add("model.exchange.started", 9 * NS, operation_id=exchange_id, parent_operation_id=cycle_id)
        log.add(
            "model.exchange.finished",
            10 * NS,
            operation_id=exchange_id,
            parent_operation_id=cycle_id,
            payload={"outcome": "success", "duration_ms": 1000},
            measurements=clock,
        )
        log.add(
            "model.cycle.finished",
            11 * NS,
            operation_id=cycle_id,
            parent_operation_id=model_run_id,
            payload={"outcome": "success", "duration_ms": 8000},
            measurements=clock,
        )
        log.add(
            "preparation.started",
            12 * NS,
            operation_id=prep_id,
            parent_operation_id=exchange_id,
            payload={"scope": "tool_preamble", "target_operation_id": tool_id},
        )
        log.span(
            "hook.operation",
            hook_id,
            13 * NS,
            14 * NS,
            parent_operation_id=tool_id,
            start_payload={
                "hook_key": "ask-before-read",
                "hook_event": "before_tool_call",
                "execution_mode": "blocking",
                "target_operation_id": tool_id,
            },
        )
        log.span(
            "wait",
            wait_id,
            14 * NS,
            15 * NS,
            parent_operation_id=hook_id,
            start_payload={"category": "hook_confirmation"},
        )
        log.span(
            "wait",
            bad_wait_id,
            14 * NS,
            17 * NS,
            parent_operation_id=hook_id,
            start_payload={"category": "hook_confirmation"},
        )
        log.add(
            "preparation.finished",
            16 * NS,
            operation_id=prep_id,
            parent_operation_id=exchange_id,
            payload={"outcome": "success", "duration_ms": 4000},
            measurements=clock,
        )
        if include_tool_start:
            log.add(
                "tool.operation.started",
                17 * NS,
                operation_id=tool_id,
                parent_operation_id=exchange_id,
                payload={"tool_name": "read_file", "tool_kind": "filesystem.read"},
            )
        if include_tool_and_run_finish:
            log.add(
                "tool.operation.finished",
                18 * NS,
                operation_id=tool_id,
                parent_operation_id=exchange_id,
                payload={"outcome": "success", "duration_ms": 1000},
                measurements=clock,
            )
            log.add(
                "model.run.finished",
                19 * NS,
                operation_id=model_run_id,
                parent_operation_id=node_id,
                payload={"outcome": "success", "duration_ms": 17000},
                measurements=clock,
            )
            log.add(
                "workflow.node.finished",
                20 * NS,
                operation_id=node_id,
                parent_operation_id=run_id,
                payload={"outcome": "success", "duration_ms": 19000},
                measurements=clock,
            )
            log.add(
                "workflow.run.finished",
                21 * NS,
                operation_id=run_id,
                payload={"outcome": "ok", "duration_ms": 21000},
                measurements=clock,
            )
        return log

    for name, include_tool_start, include_finish in (
        ("before_tool_start", False, False),
        ("after_tool_start", True, False),
        ("after_workflow_finish", True, True),
    ):
        path = tmp_path / f"{name}.jsonl"
        _build_log(
            include_tool_start=include_tool_start,
            include_tool_and_run_finish=include_finish,
        ).write(path)
        analyzer = TrajectoryAnalyzer()
        analysis = analyzer.load(path)
        samples = analyzer.counter_samples()
        ops = {(op.family, op.operation_id): op for op in analysis.workflow_runs[0].operations}
        assert ops[("preparation", prep_id)].precision is Precision.EXACT
        assert ops[("hook.operation", hook_id)].precision is Precision.EXACT
        assert ops[("wait", wait_id)].precision is Precision.EXACT
        assert ops[("wait", bad_wait_id)].precision is Precision.UNRESOLVED

        slice_keys = {
            (ev.get("cat"), ev["args"]["operation_id"]) for ev in _perfetto_workflow_slices(analysis, samples)
        }
        assert ("wait", wait_id) in slice_keys
        assert ("wait", bad_wait_id) not in slice_keys


def test_blocking_approval_hook_respects_tool_finish_when_approval_is_open(tmp_path: Path) -> None:
    log = EventLog()
    log.coverage()
    run_id = "a" * 32
    node_id = "b" * 32
    model_run_id = "c" * 32
    cycle_id = "d" * 32
    exchange_id = "e" * 32
    tool_id = "2" * 32
    approval_id = "3" * 32
    ok_hook_id = "4" * 32
    late_hook_id = "5" * 32
    clock = {"/payload/duration_ms": measurement("monotonic_clock", method_version=1)}

    log.add("workflow.run.started", 0, operation_id=run_id, payload={"workflow": "wf-demo"})
    log.add("workflow.node.started", 1 * NS, operation_id=node_id, parent_operation_id=run_id)
    log.add("model.run.started", 2 * NS, operation_id=model_run_id, parent_operation_id=node_id)
    log.add("model.cycle.started", 3 * NS, operation_id=cycle_id, parent_operation_id=model_run_id)
    log.add("model.exchange.started", 4 * NS, operation_id=exchange_id, parent_operation_id=cycle_id)
    log.add(
        "model.exchange.finished",
        5 * NS,
        operation_id=exchange_id,
        parent_operation_id=cycle_id,
        payload={"outcome": "success", "duration_ms": 1000},
        measurements=clock,
    )
    log.add(
        "model.cycle.finished",
        6 * NS,
        operation_id=cycle_id,
        parent_operation_id=model_run_id,
        payload={"outcome": "success", "duration_ms": 3000},
        measurements=clock,
    )
    log.add(
        "tool.operation.started",
        11 * NS,
        operation_id=tool_id,
        parent_operation_id=exchange_id,
        payload={"tool_name": "read_file", "tool_kind": "filesystem.read"},
    )
    log.add(
        "approval.requested",
        12 * NS,
        operation_id=tool_id,
        parent_operation_id=exchange_id,
        payload={
            "approval_request_id": approval_id,
            "target_tool_operation_id": tool_id,
            "approval_mode": "manual",
            "approval_level": "tool",
            "tool_name": "read_file",
        },
    )
    log.span(
        "hook.operation",
        ok_hook_id,
        13 * NS,
        14 * NS,
        parent_operation_id=approval_id,
        start_payload={
            "hook_key": "approval-ok",
            "hook_event": "approval_requested",
            "execution_mode": "blocking",
            "target_operation_id": approval_id,
        },
    )
    log.add(
        "tool.operation.finished",
        15 * NS,
        operation_id=tool_id,
        parent_operation_id=exchange_id,
        payload={"outcome": "success", "duration_ms": 4000},
        measurements=clock,
    )
    log.span(
        "hook.operation",
        late_hook_id,
        16 * NS,
        17 * NS,
        parent_operation_id=approval_id,
        start_payload={
            "hook_key": "approval-late",
            "hook_event": "approval_requested",
            "execution_mode": "blocking",
            "target_operation_id": approval_id,
        },
    )
    log.add(
        "model.run.finished",
        18 * NS,
        operation_id=model_run_id,
        parent_operation_id=node_id,
        payload={"outcome": "success", "duration_ms": 16000},
        measurements=clock,
    )
    log.add(
        "workflow.node.finished",
        19 * NS,
        operation_id=node_id,
        parent_operation_id=run_id,
        payload={"outcome": "success", "duration_ms": 18000},
        measurements=clock,
    )
    log.add(
        "workflow.run.finished",
        20 * NS,
        operation_id=run_id,
        payload={"outcome": "ok", "duration_ms": 20000},
        measurements=clock,
    )

    path = tmp_path / "open_approval_hook.jsonl"
    log.write(path)
    analyzer = TrajectoryAnalyzer()
    analysis = analyzer.load(path)
    samples = analyzer.counter_samples()
    ops = {(op.family, op.operation_id): op for op in analysis.workflow_runs[0].operations}

    assert ops[("approval", approval_id)].precision is Precision.UNRESOLVED
    assert ops[("hook.operation", ok_hook_id)].precision is Precision.EXACT
    assert ops[("hook.operation", late_hook_id)].precision is Precision.UNRESOLVED

    slice_keys = {(ev.get("cat"), ev["args"]["operation_id"]) for ev in _perfetto_workflow_slices(analysis, samples)}
    assert ("hook.operation", ok_hook_id) in slice_keys
    assert ("hook.operation", late_hook_id) not in slice_keys


def test_rate_limit_wait_respects_cycle_finish_when_exchange_is_open(tmp_path: Path) -> None:
    log = EventLog()
    log.coverage()
    run_id = "a" * 32
    node_id = "b" * 32
    model_run_id = "c" * 32
    cycle_id = "d" * 32
    exchange_id = "e" * 32
    ok_wait_id = "1" * 32
    late_wait_id = "2" * 32
    clock = {"/payload/duration_ms": measurement("monotonic_clock", method_version=1)}

    log.add("workflow.run.started", 0, operation_id=run_id, payload={"workflow": "wf-demo"})
    log.add("workflow.node.started", 1 * NS, operation_id=node_id, parent_operation_id=run_id)
    log.add("model.run.started", 2 * NS, operation_id=model_run_id, parent_operation_id=node_id)
    log.add("model.cycle.started", 3 * NS, operation_id=cycle_id, parent_operation_id=model_run_id)
    log.add("model.exchange.started", 4 * NS, operation_id=exchange_id, parent_operation_id=cycle_id)
    log.span(
        "wait",
        ok_wait_id,
        7 * NS,
        8 * NS,
        parent_operation_id=exchange_id,
        start_payload={"category": "rate_limit"},
    )
    log.add(
        "model.cycle.finished",
        10 * NS,
        operation_id=cycle_id,
        parent_operation_id=model_run_id,
        payload={"outcome": "success", "duration_ms": 7000},
        measurements=clock,
    )
    log.span(
        "wait",
        late_wait_id,
        11 * NS,
        12 * NS,
        parent_operation_id=exchange_id,
        start_payload={"category": "rate_limit"},
    )
    log.add(
        "model.run.finished",
        13 * NS,
        operation_id=model_run_id,
        parent_operation_id=node_id,
        payload={"outcome": "success", "duration_ms": 11000},
        measurements=clock,
    )
    log.add(
        "workflow.node.finished",
        14 * NS,
        operation_id=node_id,
        parent_operation_id=run_id,
        payload={"outcome": "success", "duration_ms": 13000},
        measurements=clock,
    )
    log.add(
        "workflow.run.finished",
        15 * NS,
        operation_id=run_id,
        payload={"outcome": "ok", "duration_ms": 15000},
        measurements=clock,
    )

    path = tmp_path / "open_exchange_rate_limit.jsonl"
    log.write(path)
    analyzer = TrajectoryAnalyzer()
    analysis = analyzer.load(path)
    samples = analyzer.counter_samples()
    ops = {(op.family, op.operation_id): op for op in analysis.workflow_runs[0].operations}

    assert ops[("model.exchange", exchange_id)].precision is Precision.UNRESOLVED
    assert ops[("wait", ok_wait_id)].precision is Precision.EXACT
    assert ops[("wait", late_wait_id)].precision is Precision.UNRESOLVED

    slice_keys = {(ev.get("cat"), ev["args"]["operation_id"]) for ev in _perfetto_workflow_slices(analysis, samples)}
    assert ("wait", ok_wait_id) in slice_keys
    assert ("wait", late_wait_id) not in slice_keys


@pytest.mark.parametrize("pair", ["exchange_tool", "exchange_tool_preamble", "hook_confirmation_wait"])
@pytest.mark.parametrize("shape", ["contained", "after_finish", "straddling"])
def test_causal_child_timing_against_parent_finish_matrix(tmp_path: Path, pair: str, shape: str) -> None:
    log = EventLog()
    log.coverage()
    run_id = "a" * 32
    node_id = "b" * 32
    model_run_id = "c" * 32
    cycle_id = "d" * 32
    exchange_id = "e" * 32
    prep_id = "1" * 32
    tool_id = "2" * 32
    hook_id = "3" * 32
    wait_id = "4" * 32
    clock = {"/payload/duration_ms": measurement("monotonic_clock", method_version=1)}

    log.add("workflow.run.started", 0, operation_id=run_id, payload={"workflow": "wf-demo"})
    log.add("workflow.node.started", 1 * NS, operation_id=node_id, parent_operation_id=run_id)
    log.add("model.run.started", 2 * NS, operation_id=model_run_id, parent_operation_id=node_id)
    log.add("model.cycle.started", 3 * NS, operation_id=cycle_id, parent_operation_id=model_run_id)
    log.add("model.exchange.started", 5 * NS, operation_id=exchange_id, parent_operation_id=cycle_id)

    def _finish_exchange_and_cycle(exchange_end_ns: int, cycle_end_ns: int) -> None:
        log.add(
            "model.exchange.finished",
            exchange_end_ns,
            operation_id=exchange_id,
            parent_operation_id=cycle_id,
            payload={"outcome": "success", "duration_ms": (exchange_end_ns - 5 * NS) // 1_000_000},
            measurements=clock,
        )
        log.add(
            "model.cycle.finished",
            cycle_end_ns,
            operation_id=cycle_id,
            parent_operation_id=model_run_id,
            payload={"outcome": "success", "duration_ms": (cycle_end_ns - 3 * NS) // 1_000_000},
            measurements=clock,
        )

    if pair == "exchange_tool":
        child_family, child_id = "tool.operation", tool_id
        payload = {"tool_name": "read_file", "tool_kind": "filesystem.read"}
        if shape == "contained":
            log.add(
                "tool.operation.started", 6 * NS, operation_id=tool_id, parent_operation_id=exchange_id, payload=payload
            )
            log.add(
                "tool.operation.finished",
                9 * NS,
                operation_id=tool_id,
                parent_operation_id=exchange_id,
                payload={"outcome": "success", "duration_ms": 3000},
                measurements=clock,
            )
            _finish_exchange_and_cycle(10 * NS, 11 * NS)
        elif shape == "after_finish":
            _finish_exchange_and_cycle(10 * NS, 10 * NS)
            log.add(
                "tool.operation.started",
                10 * NS,
                operation_id=tool_id,
                parent_operation_id=exchange_id,
                payload=payload,
            )
            log.add(
                "tool.operation.finished",
                14 * NS,
                operation_id=tool_id,
                parent_operation_id=exchange_id,
                payload={"outcome": "success", "duration_ms": 4000},
                measurements=clock,
            )
        else:
            log.add(
                "tool.operation.started", 7 * NS, operation_id=tool_id, parent_operation_id=exchange_id, payload=payload
            )
            _finish_exchange_and_cycle(10 * NS, 11 * NS)
            log.add(
                "tool.operation.finished",
                14 * NS,
                operation_id=tool_id,
                parent_operation_id=exchange_id,
                payload={"outcome": "success", "duration_ms": 7000},
                measurements=clock,
            )
    elif pair == "exchange_tool_preamble":
        child_family, child_id = "preparation", prep_id
        payload = {"scope": "tool_preamble", "target_operation_id": tool_id}
        if shape == "contained":
            log.add(
                "preparation.started", 6 * NS, operation_id=prep_id, parent_operation_id=exchange_id, payload=payload
            )
            log.add(
                "preparation.finished",
                9 * NS,
                operation_id=prep_id,
                parent_operation_id=exchange_id,
                payload={"outcome": "completed", "duration_ms": 3000},
                measurements=clock,
            )
            _finish_exchange_and_cycle(10 * NS, 11 * NS)
        elif shape == "after_finish":
            _finish_exchange_and_cycle(10 * NS, 10 * NS)
            log.add(
                "preparation.started", 10 * NS, operation_id=prep_id, parent_operation_id=exchange_id, payload=payload
            )
            log.add(
                "preparation.finished",
                14 * NS,
                operation_id=prep_id,
                parent_operation_id=exchange_id,
                payload={"outcome": "completed", "duration_ms": 4000},
                measurements=clock,
            )
        else:
            log.add(
                "preparation.started", 7 * NS, operation_id=prep_id, parent_operation_id=exchange_id, payload=payload
            )
            _finish_exchange_and_cycle(10 * NS, 11 * NS)
            log.add(
                "preparation.finished",
                14 * NS,
                operation_id=prep_id,
                parent_operation_id=exchange_id,
                payload={"outcome": "completed", "duration_ms": 7000},
                measurements=clock,
            )
    else:
        child_family, child_id = "wait", wait_id
        _finish_exchange_and_cycle(10 * NS, 11 * NS)
        log.add(
            "preparation.started",
            12 * NS,
            operation_id=prep_id,
            parent_operation_id=exchange_id,
            payload={"scope": "tool_preamble", "target_operation_id": tool_id},
        )
        log.add(
            "hook.operation.started",
            13 * NS,
            operation_id=hook_id,
            parent_operation_id=tool_id,
            payload={
                "hook_key": "ask-before-read",
                "hook_event": "before_tool_call",
                "execution_mode": "blocking",
                "target_operation_id": tool_id,
            },
        )
        if shape == "contained":
            log.add(
                "wait.started",
                14 * NS,
                operation_id=wait_id,
                parent_operation_id=hook_id,
                payload={"category": "hook_confirmation"},
            )
            log.add(
                "wait.finished",
                17 * NS,
                operation_id=wait_id,
                parent_operation_id=hook_id,
                payload={"outcome": "resumed", "duration_ms": 3000},
                measurements=clock,
            )
            log.add(
                "hook.operation.finished",
                18 * NS,
                operation_id=hook_id,
                parent_operation_id=tool_id,
                payload={"outcome": "success", "duration_ms": 5000},
                measurements=clock,
            )
        elif shape == "after_finish":
            log.add(
                "hook.operation.finished",
                18 * NS,
                operation_id=hook_id,
                parent_operation_id=tool_id,
                payload={"outcome": "success", "duration_ms": 5000},
                measurements=clock,
            )
            log.add(
                "wait.started",
                18 * NS,
                operation_id=wait_id,
                parent_operation_id=hook_id,
                payload={"category": "hook_confirmation"},
            )
            log.add(
                "wait.finished",
                21 * NS,
                operation_id=wait_id,
                parent_operation_id=hook_id,
                payload={"outcome": "resumed", "duration_ms": 3000},
                measurements=clock,
            )
        else:
            log.add(
                "wait.started",
                14 * NS,
                operation_id=wait_id,
                parent_operation_id=hook_id,
                payload={"category": "hook_confirmation"},
            )
            log.add(
                "hook.operation.finished",
                18 * NS,
                operation_id=hook_id,
                parent_operation_id=tool_id,
                payload={"outcome": "success", "duration_ms": 5000},
                measurements=clock,
            )
            log.add(
                "wait.finished",
                21 * NS,
                operation_id=wait_id,
                parent_operation_id=hook_id,
                payload={"outcome": "resumed", "duration_ms": 7000},
                measurements=clock,
            )
        log.add(
            "preparation.finished",
            25 * NS,
            operation_id=prep_id,
            parent_operation_id=exchange_id,
            payload={"outcome": "completed", "duration_ms": 13000},
            measurements=clock,
        )

    log.add(
        "model.run.finished",
        30 * NS,
        operation_id=model_run_id,
        parent_operation_id=node_id,
        payload={"outcome": "success", "duration_ms": 28000},
        measurements=clock,
    )
    log.add(
        "workflow.node.finished",
        31 * NS,
        operation_id=node_id,
        parent_operation_id=run_id,
        payload={"outcome": "success", "duration_ms": 30000},
        measurements=clock,
    )
    log.add(
        "workflow.run.finished",
        32 * NS,
        operation_id=run_id,
        payload={"outcome": "ok", "duration_ms": 32000},
        measurements=clock,
    )

    path = tmp_path / f"causal_{pair}_{shape}.jsonl"
    log.write(path)
    analyzer = TrajectoryAnalyzer()
    analysis = analyzer.load(path)
    samples = analyzer.counter_samples()
    ops = {(op.family, op.operation_id): op for op in analysis.workflow_runs[0].operations}

    expected_precision = Precision.UNRESOLVED if shape == "straddling" else Precision.EXACT
    assert ops[(child_family, child_id)].precision is expected_precision

    slice_keys = {(ev.get("cat"), ev["args"]["operation_id"]) for ev in _perfetto_workflow_slices(analysis, samples)}
    if shape == "straddling":
        assert (child_family, child_id) not in slice_keys
    else:
        assert (child_family, child_id) in slice_keys


@pytest.mark.parametrize("mode", ["seq_straddle_start", "seq_straddle_end", "monotonic_straddle_start"])
def test_causal_straddling_checks_both_sequence_and_monotonic_ns(tmp_path: Path, mode: str) -> None:
    log = EventLog()
    log.coverage()
    run_id = "a" * 32
    node_id = "b" * 32
    model_run_id = "c" * 32
    cycle_id = "d" * 32
    exchange_id = "e" * 32
    tool_id = "f" * 32
    clock = {"/payload/duration_ms": measurement("monotonic_clock", method_version=1)}

    log.add("workflow.run.started", 0, operation_id=run_id, payload={"workflow": "wf-demo"})
    log.add("workflow.node.started", 1 * NS, operation_id=node_id, parent_operation_id=run_id)
    log.add("model.run.started", 2 * NS, operation_id=model_run_id, parent_operation_id=node_id)
    log.add("model.cycle.started", 3 * NS, operation_id=cycle_id, parent_operation_id=model_run_id)
    log.add("model.exchange.started", 5 * NS, operation_id=exchange_id, parent_operation_id=cycle_id)

    tool_payload = {"tool_name": "read_file", "tool_kind": "filesystem.read"}
    if mode == "seq_straddle_start":
        log.add(
            "tool.operation.started",
            10 * NS,
            operation_id=tool_id,
            parent_operation_id=exchange_id,
            payload=tool_payload,
        )
        log.add(
            "model.exchange.finished",
            10 * NS,
            operation_id=exchange_id,
            parent_operation_id=cycle_id,
            payload={"outcome": "success", "duration_ms": 5000},
            measurements=clock,
        )
        log.add(
            "model.cycle.finished",
            11 * NS,
            operation_id=cycle_id,
            parent_operation_id=model_run_id,
            payload={"outcome": "success", "duration_ms": 8000},
            measurements=clock,
        )
        log.add(
            "tool.operation.finished",
            14 * NS,
            operation_id=tool_id,
            parent_operation_id=exchange_id,
            payload={"outcome": "success", "duration_ms": 4000},
            measurements=clock,
        )
    elif mode == "seq_straddle_end":
        log.add(
            "tool.operation.started",
            7 * NS,
            operation_id=tool_id,
            parent_operation_id=exchange_id,
            payload=tool_payload,
        )
        log.add(
            "model.exchange.finished",
            10 * NS,
            operation_id=exchange_id,
            parent_operation_id=cycle_id,
            payload={"outcome": "success", "duration_ms": 5000},
            measurements=clock,
        )
        log.add(
            "model.cycle.finished",
            10 * NS,
            operation_id=cycle_id,
            parent_operation_id=model_run_id,
            payload={"outcome": "success", "duration_ms": 7000},
            measurements=clock,
        )
        log.add(
            "tool.operation.finished",
            10 * NS,
            operation_id=tool_id,
            parent_operation_id=exchange_id,
            payload={"outcome": "success", "duration_ms": 3000},
            measurements=clock,
        )
    else:
        log.add(
            "model.exchange.finished",
            10 * NS,
            operation_id=exchange_id,
            parent_operation_id=cycle_id,
            payload={"outcome": "success", "duration_ms": 5000},
            measurements=clock,
        )
        log.add(
            "model.cycle.finished",
            10 * NS,
            operation_id=cycle_id,
            parent_operation_id=model_run_id,
            payload={"outcome": "success", "duration_ms": 7000},
            measurements=clock,
        )
        log.add(
            "tool.operation.started",
            9 * NS,
            operation_id=tool_id,
            parent_operation_id=exchange_id,
            payload=tool_payload,
        )
        log.add(
            "tool.operation.finished",
            14 * NS,
            operation_id=tool_id,
            parent_operation_id=exchange_id,
            payload={"outcome": "success", "duration_ms": 5000},
            measurements=clock,
        )

    log.add(
        "model.run.finished",
        20 * NS,
        operation_id=model_run_id,
        parent_operation_id=node_id,
        payload={"outcome": "success", "duration_ms": 18000},
        measurements=clock,
    )
    log.add(
        "workflow.node.finished",
        21 * NS,
        operation_id=node_id,
        parent_operation_id=run_id,
        payload={"outcome": "success", "duration_ms": 20000},
        measurements=clock,
    )
    log.add(
        "workflow.run.finished",
        22 * NS,
        operation_id=run_id,
        payload={"outcome": "ok", "duration_ms": 22000},
        measurements=clock,
    )

    path = tmp_path / f"causal_boundary_{mode}.jsonl"
    log.write(path)
    analyzer = TrajectoryAnalyzer()
    analysis = analyzer.load(path)
    samples = analyzer.counter_samples()
    ops = {(op.family, op.operation_id): op for op in analysis.workflow_runs[0].operations}

    assert ops[("tool.operation", tool_id)].precision is Precision.UNRESOLVED
    slice_keys = {(ev.get("cat"), ev["args"]["operation_id"]) for ev in _perfetto_workflow_slices(analysis, samples)}
    assert ("tool.operation", tool_id) not in slice_keys


@pytest.mark.parametrize("same_runtime", [False, True])
@pytest.mark.parametrize("wrong_target", [False, True])
def test_cross_run_tool_preamble_target_does_not_steal_async_hook(
    tmp_path: Path, same_runtime: bool, wrong_target: bool
) -> None:
    log = EventLog()
    runtime_a = "1" * 32
    runtime_b = runtime_a if same_runtime else "9" * 32
    clock = {"/payload/duration_ms": measurement("monotonic_clock", method_version=1)}

    run_a = "a0" * 16
    node_a = "a1" * 16
    model_run_a = "a2" * 16
    cycle_a = "a3" * 16
    exchange_a = "a4" * 16
    prep_a = "a5" * 16
    tool_a = "a6" * 16
    hook_a = "a7" * 16

    run_b = "b0" * 16
    node_b = "b1" * 16
    model_run_b = "b2" * 16
    cycle_b = "b3" * 16
    exchange_b = "b4" * 16
    prep_b = "b5" * 16
    tool_b = "b6" * 16
    async_hook_b = "b7" * 16

    log.coverage()
    log.add("workflow.run.started", 0, operation_id=run_a, payload={"workflow": "wf-a"}, runtime_id=runtime_a)
    log.add("workflow.node.started", 1 * NS, operation_id=node_a, parent_operation_id=run_a, runtime_id=runtime_a)
    log.add("model.run.started", 2 * NS, operation_id=model_run_a, parent_operation_id=node_a, runtime_id=runtime_a)
    log.add("model.cycle.started", 3 * NS, operation_id=cycle_a, parent_operation_id=model_run_a, runtime_id=runtime_a)
    log.add(
        "model.exchange.started", 4 * NS, operation_id=exchange_a, parent_operation_id=cycle_a, runtime_id=runtime_a
    )
    log.add(
        "model.exchange.finished",
        5 * NS,
        operation_id=exchange_a,
        parent_operation_id=cycle_a,
        payload={"outcome": "success", "duration_ms": 1000},
        measurements=clock,
        runtime_id=runtime_a,
    )
    log.add(
        "model.cycle.finished",
        6 * NS,
        operation_id=cycle_a,
        parent_operation_id=model_run_a,
        payload={"outcome": "success", "duration_ms": 3000},
        measurements=clock,
        runtime_id=runtime_a,
    )
    log.add(
        "preparation.started",
        7 * NS,
        operation_id=prep_a,
        parent_operation_id=exchange_a,
        payload={"scope": "tool_preamble", "target_operation_id": tool_b if wrong_target else tool_a},
        runtime_id=runtime_a,
    )
    if not wrong_target:
        log.span(
            "hook.operation",
            hook_a,
            8 * NS,
            9 * NS,
            parent_operation_id=tool_a,
            start_payload={
                "hook_key": "before-a",
                "hook_event": "before_tool_call",
                "execution_mode": "blocking",
                "target_operation_id": tool_a,
            },
            runtime_id=runtime_a,
        )
    log.add(
        "preparation.finished",
        10 * NS,
        operation_id=prep_a,
        parent_operation_id=exchange_a,
        payload={"outcome": "completed", "duration_ms": 3000},
        measurements=clock,
        runtime_id=runtime_a,
    )
    log.span(
        "tool.operation",
        tool_a,
        11 * NS,
        12 * NS,
        parent_operation_id=exchange_a,
        start_payload={"tool_name": "read_file", "tool_kind": "filesystem.read"},
        runtime_id=runtime_a,
    )
    log.add(
        "model.run.finished",
        13 * NS,
        operation_id=model_run_a,
        parent_operation_id=node_a,
        payload={"outcome": "success", "duration_ms": 11000},
        measurements=clock,
        runtime_id=runtime_a,
    )
    log.add(
        "workflow.node.finished",
        14 * NS,
        operation_id=node_a,
        parent_operation_id=run_a,
        payload={"outcome": "success", "duration_ms": 13000},
        measurements=clock,
        runtime_id=runtime_a,
    )
    log.add(
        "workflow.run.finished",
        15 * NS,
        operation_id=run_a,
        payload={"outcome": "ok", "duration_ms": 15000},
        measurements=clock,
        runtime_id=runtime_a,
    )

    if not same_runtime:
        log.add(
            EventType.COVERAGE_STARTED,
            0,
            turn_id=None,
            payload={"coverage_reason": "session_started"},
            runtime_id=runtime_b,
        )
    log.add("workflow.run.started", 20 * NS, operation_id=run_b, payload={"workflow": "wf-b"}, runtime_id=runtime_b)
    log.add("workflow.node.started", 21 * NS, operation_id=node_b, parent_operation_id=run_b, runtime_id=runtime_b)
    log.add("model.run.started", 22 * NS, operation_id=model_run_b, parent_operation_id=node_b, runtime_id=runtime_b)
    log.add("model.cycle.started", 23 * NS, operation_id=cycle_b, parent_operation_id=model_run_b, runtime_id=runtime_b)
    log.add(
        "model.exchange.started", 24 * NS, operation_id=exchange_b, parent_operation_id=cycle_b, runtime_id=runtime_b
    )
    log.add(
        "model.exchange.finished",
        25 * NS,
        operation_id=exchange_b,
        parent_operation_id=cycle_b,
        payload={"outcome": "success", "duration_ms": 1000},
        measurements=clock,
        runtime_id=runtime_b,
    )
    log.add(
        "model.cycle.finished",
        26 * NS,
        operation_id=cycle_b,
        parent_operation_id=model_run_b,
        payload={"outcome": "success", "duration_ms": 3000},
        measurements=clock,
        runtime_id=runtime_b,
    )
    log.add(
        "preparation.started",
        27 * NS,
        operation_id=prep_b,
        parent_operation_id=exchange_b,
        payload={"scope": "tool_preamble", "target_operation_id": tool_b},
        runtime_id=runtime_b,
    )
    log.add(
        "hook.operation.started",
        28 * NS,
        operation_id=async_hook_b,
        parent_operation_id=tool_b,
        payload={
            "hook_key": "async-before-b",
            "hook_event": "before_tool_call",
            "execution_mode": "async",
            "target_operation_id": tool_b,
        },
        runtime_id=runtime_b,
    )
    log.add(
        "preparation.finished",
        30 * NS,
        operation_id=prep_b,
        parent_operation_id=exchange_b,
        payload={"outcome": "completed", "duration_ms": 3000},
        measurements=clock,
        runtime_id=runtime_b,
    )
    log.add(
        "tool.operation.started",
        31 * NS,
        operation_id=tool_b,
        parent_operation_id=exchange_b,
        payload={"tool_name": "read_file", "tool_kind": "filesystem.read"},
        runtime_id=runtime_b,
    )
    log.add(
        "hook.operation.finished",
        33 * NS,
        operation_id=async_hook_b,
        parent_operation_id=tool_b,
        payload={"outcome": "success", "duration_ms": 5000},
        measurements=clock,
        runtime_id=runtime_b,
    )
    log.add(
        "tool.operation.finished",
        35 * NS,
        operation_id=tool_b,
        parent_operation_id=exchange_b,
        payload={"outcome": "success", "duration_ms": 4000},
        measurements=clock,
        runtime_id=runtime_b,
    )
    log.add(
        "model.run.finished",
        38 * NS,
        operation_id=model_run_b,
        parent_operation_id=node_b,
        payload={"outcome": "success", "duration_ms": 16000},
        measurements=clock,
        runtime_id=runtime_b,
    )
    log.add(
        "workflow.node.finished",
        39 * NS,
        operation_id=node_b,
        parent_operation_id=run_b,
        payload={"outcome": "success", "duration_ms": 18000},
        measurements=clock,
        runtime_id=runtime_b,
    )
    log.add(
        "workflow.run.finished",
        40 * NS,
        operation_id=run_b,
        payload={"outcome": "ok", "duration_ms": 20000},
        measurements=clock,
        runtime_id=runtime_b,
    )

    path = tmp_path / f"cross_run_hook_{same_runtime}_{wrong_target}.jsonl"
    log.write(path)
    analyzer = TrajectoryAnalyzer()
    analysis = analyzer.load(path)
    samples = analyzer.counter_samples()

    runs_by_id = {run.run_id: run for run in analysis.workflow_runs}
    ops_a = {(op.family, op.operation_id): op for op in runs_by_id[run_a].operations}
    ops_b = {(op.family, op.operation_id): op for op in runs_by_id[run_b].operations}

    assert ("hook.operation", async_hook_b) not in ops_a
    assert ops_b[("hook.operation", async_hook_b)].precision is Precision.EXACT

    slices = _perfetto_workflow_slices(analysis, samples)
    b_hook_slices = [
        ev for ev in slices if ev.get("cat") == "hook.operation" and ev["args"]["operation_id"] == async_hook_b
    ]
    assert len(b_hook_slices) == 1
    assert b_hook_slices[0]["args"]["run_id"] == run_b

    if not wrong_target:
        assert ops_a[("hook.operation", hook_a)].precision is Precision.EXACT
        a_hook_slices = [
            ev for ev in slices if ev.get("cat") == "hook.operation" and ev["args"]["operation_id"] == hook_a
        ]
        assert len(a_hook_slices) == 1
        assert a_hook_slices[0]["args"]["run_id"] == run_a


def test_pre_tool_start_completed_before_tool_call_hooks_remain_visible(tmp_path: Path) -> None:
    log = EventLog()
    log.coverage()
    run_id = "c0" * 16
    node_id = "c1" * 16
    model_run_id = "c2" * 16
    cycle_id = "c3" * 16
    exchange_id = "c4" * 16
    prep_id = "c5" * 16
    tool_id = "c6" * 16
    blocking_hook_id = "c7" * 16
    async_hook_id = "c8" * 16
    clock = {"/payload/duration_ms": measurement("monotonic_clock", method_version=1)}

    log.add("workflow.run.started", 0, operation_id=run_id, payload={"workflow": "wf-open"})
    log.add("workflow.node.started", 1 * NS, operation_id=node_id, parent_operation_id=run_id)
    log.add("model.run.started", 2 * NS, operation_id=model_run_id, parent_operation_id=node_id)
    log.add("model.cycle.started", 3 * NS, operation_id=cycle_id, parent_operation_id=model_run_id)
    log.add("model.exchange.started", 4 * NS, operation_id=exchange_id, parent_operation_id=cycle_id)
    log.add(
        "model.exchange.finished",
        5 * NS,
        operation_id=exchange_id,
        parent_operation_id=cycle_id,
        payload={"outcome": "success", "duration_ms": 1000},
        measurements=clock,
    )
    log.add(
        "model.cycle.finished",
        6 * NS,
        operation_id=cycle_id,
        parent_operation_id=model_run_id,
        payload={"outcome": "success", "duration_ms": 3000},
        measurements=clock,
    )
    log.add(
        "preparation.started",
        7 * NS,
        operation_id=prep_id,
        parent_operation_id=exchange_id,
        payload={"scope": "tool_preamble", "target_operation_id": tool_id},
    )
    log.span(
        "hook.operation",
        blocking_hook_id,
        8 * NS,
        9 * NS,
        parent_operation_id=tool_id,
        start_payload={
            "hook_key": "before-blocking",
            "hook_event": "before_tool_call",
            "execution_mode": "blocking",
            "target_operation_id": tool_id,
        },
    )
    log.span(
        "hook.operation",
        async_hook_id,
        10 * NS,
        11 * NS,
        parent_operation_id=tool_id,
        start_payload={
            "hook_key": "before-async",
            "hook_event": "before_tool_call",
            "execution_mode": "async",
            "target_operation_id": tool_id,
        },
    )
    log.add(
        "preparation.finished",
        12 * NS,
        operation_id=prep_id,
        parent_operation_id=exchange_id,
        payload={"outcome": "completed", "duration_ms": 5000},
        measurements=clock,
    )

    path = tmp_path / "pre_tool_start_hooks.jsonl"
    log.write(path)
    analyzer = TrajectoryAnalyzer()
    analysis = analyzer.load(path)
    samples = analyzer.counter_samples()

    ops = {(op.family, op.operation_id): op for op in analysis.workflow_runs[0].operations}
    assert ops[("hook.operation", blocking_hook_id)].precision is Precision.EXACT
    assert ops[("hook.operation", async_hook_id)].precision is Precision.EXACT

    slices = _perfetto_workflow_slices(analysis, samples)
    for hook_id in (blocking_hook_id, async_hook_id):
        matched = [ev for ev in slices if ev.get("cat") == "hook.operation" and ev["args"]["operation_id"] == hook_id]
        assert len(matched) == 1
        assert matched[0]["args"]["run_id"] == run_id
