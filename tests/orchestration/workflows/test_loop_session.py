# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Unit tests for loop-session router, scope validation, and activation checkpoint cleanup."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import Any, cast

import pytest

import chrys.orchestration.workflows.loop_session as loop_session_module
from chrys.foundation.config.settings import Settings
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import (
    WorkflowCancelRequest,
    WorkflowNodeRetryRequest,
    WorkflowNodeStateChanged,
)
from chrys.foundation.models.execution_validity import ExecutionValidityLatch
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.orchestration.invoker.contracts import AbortCause
from chrys.orchestration.invoker.origin import BoundEmitter
from chrys.orchestration.workflows.agent_node_build import KernelNodeCallbacks, LoopScope
from chrys.orchestration.workflows.loop_session import (
    LoopActivationCheckpoint,
    LoopNodeSession,
    StagedLoopCommit,
    _ActivePassRouter,
)
from chrys.service.llm.mock import MockChatClient, MockResponse
from chrys.service.workflows.layout import run_dir
from chrys.service.workflows.outcomes import RunOutcome
from chrys.service.workflows.store import RunRecord, read_run_events
from tests.orchestration.workflows._hosting import PROFILE, make_profile, patch_runtime
from tests.orchestration.workflows._loop_support import LoopWorkflowHarness
from tests.support.waiting import ENGINE_TURN_TIMEOUT, wait_for


def test_loop_scope_requires_non_empty_identifiers() -> None:
    scope = LoopScope(run_id="run-1", session_scope_id="scope-1")
    assert (scope.run_id, scope.session_scope_id) == ("run-1", "scope-1")

    with pytest.raises(ValueError, match="run_id"):
        LoopScope(run_id="", session_scope_id="scope-1")
    with pytest.raises(ValueError, match="session_scope_id"):
        LoopScope(run_id="run-1", session_scope_id="")


async def test_active_pass_router_reads_live_emitter_preserves_idle_fallback_and_drains_inflight() -> None:
    latch = ExecutionValidityLatch()
    router = _ActivePassRouter(latch.validity)
    bus = EventBus()

    attempt1 = BoundEmitter(
        bus, InvocationOrigin(kind="workflow_node", invocation_id="inv-1", session_id="sess-1", parent=None, attempt=1)
    )
    attempt2 = BoundEmitter(
        bus, InvocationOrigin(kind="workflow_node", invocation_id="inv-1", session_id="sess-1", parent=None, attempt=2)
    )
    current_emitter = attempt1

    entered = asyncio.Event()
    release = asyncio.Event()

    async def _slow_checkpoint() -> None:
        entered.set()
        await release.wait()

    async def _noop_async(*_args: Any, **_kwargs: Any) -> None:
        return None

    async def _noop_sleep(_seconds: int) -> bool:
        return False

    observer = cast(
        Any,
        SimpleNamespace(
            begin=_noop_async,
            succeeded=_noop_async,
            failed=_noop_async,
            finished=_noop_async,
            interrupt=_noop_async,
            cancelled=lambda: None,
            abort_cause=lambda: None,
        ),
    )
    callbacks = KernelNodeCallbacks(
        observer=observer,
        content=lambda: None,
        response_ready=_noop_async,
        checkpoint=_slow_checkpoint,
        usage=lambda *_a, **_kw: None,
        side_call_usage=lambda _u: None,
        wire_retry=_noop_async,
        service_retry=_noop_async,
        interruptible_sleep=_noop_sleep,
        emitter=lambda: current_emitter,
    )

    router.attach(callbacks)
    assert router.emitter() is attempt1

    # Rotating the attempt emitter on the active shell must be observed dynamically.
    current_emitter = attempt2
    assert router.emitter() is attempt2

    # In-flight async callbacks must block drain() until they finish.
    inflight_task = asyncio.create_task(router.checkpoint())
    await entered.wait()
    drain_task = asyncio.create_task(router.drain())
    await asyncio.sleep(0)
    assert not drain_task.done()

    release.set()
    await inflight_task
    await drain_task

    # Detaching keeps the latest emitter as the idle fallback and maps invalidation to CASCADE.
    router.detach(callbacks)
    assert router.emitter() is attempt2
    assert router.abort_cause() is None
    latch.invalidate("loop_cancelled")
    assert router.abort_cause() is AbortCause.CASCADE


async def test_loop_activation_checkpoint_cleanup_is_idempotent_and_reopens_after_outgoing_retry() -> None:
    events: list[str] = []

    class _FakeApproval:
        def end_turn(self) -> None:
            events.append("end_turn")

    class _FakeExtensionScope:
        async def rollback_activation(self, _origin: InvocationOrigin, *, inputs: tuple[str, ...]) -> None:
            events.append(f"ext_rollback:{inputs[0]}")

        def end_activation(self) -> None:
            events.append("ext_end")

    class _FakeBackend:
        def __init__(self) -> None:
            self.owner = SimpleNamespace(extension_scope=_FakeExtensionScope())

        def restore(self, _snapshot: Any, *, discard_published_folds: bool = False) -> None:
            events.append(f"restore:{discard_published_folds}")

    class _FakeWarning:
        def restore_armed(self, armed: bool) -> None:
            events.append(f"warn:{armed}")

    class _FakeSession:
        node_id = "coder"

        def record_turn_completed(self, *, activation_id: str, usage: Any) -> None:
            events.append(f"turn_done:{activation_id}:{dict(usage)}")

    def _make_checkpoint() -> LoopActivationCheckpoint:
        parts = cast(
            Any,
            SimpleNamespace(
                backend=_FakeBackend(),
                history=SimpleNamespace(recorder=SimpleNamespace(reset=lambda: events.append("recorder_reset"))),
                reminder=SimpleNamespace(sources=SimpleNamespace(context_warning=_FakeWarning())),
                approval=_FakeApproval(),
                spill_record_dir=None,
            ),
        )
        return LoopActivationCheckpoint(
            session=cast(Any, _FakeSession()),
            parts=parts,
            resources=cast(Any, SimpleNamespace(spill_quota=None)),
            history_snapshot=cast(Any, object()),
            spill_record_ids=None,
            warning_armed=True,
        )

    origin = InvocationOrigin(kind="workflow_node", invocation_id="inv-1", session_id="sess-1", parent=None, attempt=1)

    # 1) Normal stage -> commit (and repeated commit/discard) ends temporary grants only once.
    cp1 = _make_checkpoint()
    staged1 = cp1.stage(activation_id="a1", usage={"total": 10}, origin=origin, seed_item_id="seed-1")
    assert events == ["end_turn"]
    staged1.commit()
    staged1.commit()
    staged1.discard()
    assert events == ["end_turn", "ext_end", "turn_done:a1:{'total': 10}"]

    # 2) Failure/cancel without stage still ends temporary grants and extension scope exactly once.
    events.clear()
    cp2 = _make_checkpoint()
    cp2.discard()
    cp2.discard()
    assert events == ["end_turn", "ext_end"]

    # 3) Outgoing-edge failure rolls back Attempt 1 (revoking Attempt 1 grants) and reopens cleanup for Attempt 2.
    events.clear()
    cp3 = _make_checkpoint()
    await cp3.rollback(origin, seed_item_id="seed-3", reopen_attempt=True)
    assert events == ["end_turn", "restore:True", "recorder_reset", "warn:True", "ext_rollback:seed-3"]

    # Attempt 2 completes and stages -> gets its own independent end_turn(), then LOOP_NO_VALUE rolls back cleanly.
    staged3 = cp3.stage(activation_id="a3", usage={}, origin=origin, seed_item_id="seed-3")
    assert events[-1] == "end_turn"
    await staged3.rollback()
    await staged3.rollback()
    assert events.count("end_turn") == 2
    assert events.count("ext_end") == 1


async def test_loop_no_value_rollback_does_not_block_sibling_branch_and_gates_same_loop_retry(
    loop_harness: LoopWorkflowHarness, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Off-lock LOOP_NO_VALUE rollback lets unrelated branches progress while gating the same loop's retry."""
    rollback_entered = asyncio.Event()
    release_rollback = asyncio.Event()
    rollback_finished = asyncio.Event()
    sibling_completed_while_rollback_blocked = False
    retry_started_before_rollback_finished = False
    timeline: list[str] = []

    orig_rollback = StagedLoopCommit.rollback

    async def _blocking_rollback(self: StagedLoopCommit) -> None:
        timeline.append("rollback_start")
        rollback_entered.set()
        await release_rollback.wait()
        await orig_rollback(self)
        timeline.append("rollback_done")
        rollback_finished.set()

    monkeypatch.setattr(StagedLoopCommit, "rollback", _blocking_rollback)

    sibling_gate = loop_harness.project / "release_sibling.flag"
    node_client = MockChatClient(
        responses=[
            MockResponse(text="loop-iter1-skipped"),
            MockResponse(text="loop-iter1-retried-ok"),
        ]
    )
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])

    loop_harness.write(
        "parallel_loop_rollback",
        (
            "import asyncio\n"
            "import time\n"
            "from pathlib import Path\n"
            "from chrys.workflows import WorkflowBuilder\n"
            "edge_calls = 0\n"
            "def allow_exit(_v):\n"
            "    global edge_calls\n"
            "    edge_calls += 1\n"
            "    return edge_calls != 1\n"
            f"GATE = Path({str(sibling_gate)!r})\n"
            "async def run_sibling(_v):\n"
            "    deadline = time.monotonic() + 10.0\n"
            "    while not GATE.exists() and time.monotonic() < deadline:\n"
            "        await asyncio.sleep(0.01)\n"
            "    return 'sibling-done'\n"
            "wf = WorkflowBuilder('parallel loop rollback')\n"
            "entry = wf.python('entry', lambda v: v.text)\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    sink = scope.python('sink', lambda v: v.text)\n"
            "    scope.edge(coder, sink, when=allow_exit)\n"
            "    return coder, sink\n"
            "loop = wf.loop('L', body=body, until=lambda _v: True, max_iterations=2)\n"
            "sibling = wf.python('sibling', run_sibling)\n"
            "after_sibling = wf.python('after_sibling', lambda v: f'after:{v.text}')\n"
            "done = wf.python('done', lambda v: v.text)\n"
            "wf.start(entry)\n"
            "wf.edge(entry, loop)\n"
            "wf.edge(entry, sibling)\n"
            "wf.edge(sibling, after_sibling)\n"
            "wf.join([loop, after_sibling], done)\n"
            "wf.output(done)\n"
            "workflow = wf.build()\n"
        ),
    )

    host = loop_harness.open_host(
        profiles=[make_profile()],
        settings=Settings(model_profile="mock", max_transient_retries=0),
        allow_user_interaction=True,
    )
    sibling_finished = asyncio.Event()
    loop_paused: list[WorkflowNodeStateChanged] = []

    async def _observe(event: WorkflowNodeStateChanged) -> None:
        nonlocal sibling_completed_while_rollback_blocked, retry_started_before_rollback_finished
        if event.node_id == "L" and event.state == "awaiting_retry":
            loop_paused.append(event)
        elif event.node_id == "after_sibling" and event.state == "completed":
            if rollback_entered.is_set() and not rollback_finished.is_set():
                sibling_completed_while_rollback_blocked = True
            timeline.append("after_sibling_completed")
            sibling_finished.set()
        elif event.node_id == "coder" and event.state == "running" and len(loop_paused) >= 1:
            if not rollback_finished.is_set():
                retry_started_before_rollback_finished = True
            timeline.append("coder_retry_running")

    await host.event_bus.subscribe(WorkflowNodeStateChanged, _observe)
    try:
        run_task = asyncio.create_task(loop_harness.run_workflow(host, "parallel_loop_rollback", input_text="go"))
        await wait_for(
            lambda: (rollback_entered.is_set() and bool(loop_paused)) or run_task.done(),
            timeout=ENGINE_TURN_TIMEOUT,
            description="loop rollback started and awaiting_retry announced",
        )
        assert not run_task.done(), run_task.exception()
        # Send manual retry for L WHILE its rollback is still blocked: L must wait for rollback.
        pause = loop_paused[0]
        await host.event_bus.publish(
            WorkflowNodeRetryRequest(
                run_id=pause.run_id,
                node_id=pause.node_id,
                activation_id=pause.activation_id,
                request_id="retry-L-while-blocked",
                expected_failed_attempt=pause.attempt,
                session_id=pause.session_id,
            )
        )
        # Release the unrelated sibling branch while L's rollback is STILL blocked:
        # sibling -> after_sibling must schedule and complete without waiting on L's rollback!
        sibling_gate.write_text("go", encoding="utf-8")
        await asyncio.wait_for(sibling_finished.wait(), timeout=ENGINE_TURN_TIMEOUT)
        assert sibling_completed_while_rollback_blocked is True
        assert "coder_retry_running" not in timeline

        # Now release rollback: L's retry proceeds strictly after rollback finishes.
        release_rollback.set()
        result, _ = await asyncio.wait_for(run_task, timeout=ENGINE_TURN_TIMEOUT)
    finally:
        release_rollback.set()
        sibling_gate.write_text("go", encoding="utf-8")
        await host.event_bus.unsubscribe(WorkflowNodeStateChanged, _observe)

    assert result.outcome is RunOutcome.COMPLETED
    assert "after:sibling-done" in result.outputs[0].value.text
    assert "loop-iter1-retried-ok" in result.outputs[0].value.text
    assert retry_started_before_rollback_finished is False
    assert (
        timeline.index("rollback_start")
        < timeline.index("after_sibling_completed")
        < timeline.index("rollback_done")
        < timeline.index("coder_retry_running")
    )


async def test_loop_no_value_rollback_failure_blocks_retry_and_propagates_error(
    loop_harness: LoopWorkflowHarness, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A failed LOOP_NO_VALUE rollback must propagate as a run failure and never let the loop retry."""
    rollback_entered = asyncio.Event()
    release_failure = asyncio.Event()

    async def _failing_rollback(self: StagedLoopCommit) -> None:
        rollback_entered.set()
        await release_failure.wait()
        self.discard()
        raise RuntimeError("rollback disk boom")

    monkeypatch.setattr(StagedLoopCommit, "rollback", _failing_rollback)

    node_client = MockChatClient(responses=[MockResponse(text="iter1-skipped"), MockResponse(text="must-not-run")])
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])

    loop_harness.write(
        "rollback_fails",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "wf = WorkflowBuilder('rollback fails')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    sink = scope.python('sink', lambda v: v.text)\n"
            "    scope.edge(coder, sink, when=lambda _v: False)\n"
            "    return coder, sink\n"
            "loop = wf.loop('L', body=body, until=lambda _v: True, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ),
    )

    host = loop_harness.open_host(
        profiles=[make_profile()],
        settings=Settings(model_profile="mock", max_transient_retries=0),
        allow_user_interaction=True,
    )
    try:
        async with loop_harness.auto_retry(host, "L", request_prefix="retry-fail") as paused:
            run_task = asyncio.create_task(loop_harness.run_workflow(host, "rollback_fails", input_text="go"))
            await wait_for(
                lambda: rollback_entered.is_set() and bool(paused),
                timeout=ENGINE_TURN_TIMEOUT,
                description="failing rollback started and retry queued",
            )
            release_failure.set()
            result, _ = await asyncio.wait_for(run_task, timeout=ENGINE_TURN_TIMEOUT)
    finally:
        release_failure.set()

    assert result.outcome is RunOutcome.CANCELLED
    assert result.reason == "internal_error"
    assert "rollback disk boom" in result.error
    # Retry never ran coder a second time against partially rolled-back state.
    assert len(node_client.call_history) == 1


async def test_cancel_during_blocked_loop_no_value_rollback_waits_for_cleanup_and_propagates_failure(
    loop_harness: LoopWorkflowHarness, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Cancelling while LOOP_NO_VALUE rollback runs must wait for rollback before closing sessions and keep its error."""
    rollback_entered = asyncio.Event()
    release_rollback = asyncio.Event()
    timeline: list[str] = []

    orig_session_close = LoopNodeSession.close

    async def _tracked_close(self: LoopNodeSession) -> None:
        timeline.append("session_closed")
        await orig_session_close(self)

    async def _blocked_failing_rollback(self: StagedLoopCommit) -> None:
        timeline.append("rollback_start")
        rollback_entered.set()
        await release_rollback.wait()
        self.discard()
        timeline.append("rollback_failed")
        raise RuntimeError("cancel rollback boom")

    monkeypatch.setattr(loop_session_module.LoopNodeSession, "close", _tracked_close)
    monkeypatch.setattr(StagedLoopCommit, "rollback", _blocked_failing_rollback)

    node_client = MockChatClient(responses=[MockResponse(text="iter1-skipped")])
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])

    loop_harness.write(
        "cancel_during_loop_rb",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "wf = WorkflowBuilder('cancel during loop rb')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    sink = scope.python('sink', lambda v: v.text)\n"
            "    scope.edge(coder, sink, when=lambda _v: False)\n"
            "    return coder, sink\n"
            "loop = wf.loop('L', body=body, until=lambda _v: True, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ),
    )

    host = loop_harness.open_host(
        profiles=[make_profile()],
        settings=Settings(model_profile="mock", max_transient_retries=0),
        allow_user_interaction=True,
    )
    paused: list[WorkflowNodeStateChanged] = []

    async def _on_state(event: WorkflowNodeStateChanged) -> None:
        if event.node_id == "L" and event.state == "awaiting_retry":
            paused.append(event)

    await host.event_bus.subscribe(WorkflowNodeStateChanged, _on_state)
    try:
        run_task = asyncio.create_task(loop_harness.run_workflow(host, "cancel_during_loop_rb", input_text="go"))
        await wait_for(
            lambda: rollback_entered.is_set() and bool(paused),
            timeout=ENGINE_TURN_TIMEOUT,
            description="blocked rollback entered",
        )
        ev = paused[0]
        await host.event_bus.publish(WorkflowCancelRequest(session_id=ev.session_id, run_id=ev.run_id))
        for _ in range(5):
            await asyncio.sleep(0.02)
        # Session MUST NOT close while the loop rollback is still running.
        assert "session_closed" not in timeline
        release_rollback.set()
        result, _ = await asyncio.wait_for(run_task, timeout=ENGINE_TURN_TIMEOUT)
    finally:
        release_rollback.set()
        await host.event_bus.unsubscribe(WorkflowNodeStateChanged, _on_state)

    assert result.outcome is RunOutcome.CANCELLED
    assert "cancel rollback boom" in result.error
    assert timeline.index("rollback_start") < timeline.index("rollback_failed") < timeline.index("session_closed")


async def test_inline_retry_subscriber_yielding_during_awaiting_retry_cannot_bypass_loop_rollback(
    loop_harness: LoopWorkflowHarness, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P1-1: An inline awaiting_retry subscriber that publishes retry and yields must still wait for rollback."""
    rollback_entered = asyncio.Event()
    release_failure = asyncio.Event()

    async def _blocked_failing_rollback(self: StagedLoopCommit) -> None:
        rollback_entered.set()
        await release_failure.wait()
        self.discard()
        raise RuntimeError("inline race rollback boom")

    monkeypatch.setattr(StagedLoopCommit, "rollback", _blocked_failing_rollback)

    node_client = MockChatClient(responses=[MockResponse(text="iter1-skipped"), MockResponse(text="must-not-run")])
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])

    loop_harness.write(
        "inline_retry_race",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "wf = WorkflowBuilder('inline retry race')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    sink = scope.python('sink', lambda v: v.text)\n"
            "    scope.edge(coder, sink, when=lambda _v: False)\n"
            "    return coder, sink\n"
            "loop = wf.loop('L', body=body, until=lambda _v: True, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ),
    )

    host = loop_harness.open_host(
        profiles=[make_profile()],
        settings=Settings(model_profile="mock", max_transient_retries=0),
        allow_user_interaction=True,
    )
    retry_sent = asyncio.Event()

    async def _inline_retry_and_yield(event: WorkflowNodeStateChanged) -> None:
        if event.node_id == "L" and event.state == "awaiting_retry" and not retry_sent.is_set():
            retry_sent.set()
            # Publish retry inline AND yield the loop while _on_state is still publishing
            # awaiting_retry: rollback_task must ALREADY be bound so retry cannot bypass it.
            await host.event_bus.publish(
                WorkflowNodeRetryRequest(
                    run_id=event.run_id,
                    node_id=event.node_id,
                    activation_id=event.activation_id,
                    request_id="inline-race-retry",
                    expected_failed_attempt=event.attempt,
                    session_id=event.session_id,
                )
            )
            await asyncio.sleep(0)
            await asyncio.sleep(0)

    await host.event_bus.subscribe(WorkflowNodeStateChanged, _inline_retry_and_yield)
    try:
        run_task = asyncio.create_task(loop_harness.run_workflow(host, "inline_retry_race", input_text="go"))
        await wait_for(
            lambda: (rollback_entered.is_set() and retry_sent.is_set()) or run_task.done(),
            timeout=ENGINE_TURN_TIMEOUT,
            description="rollback entered and inline retry published",
        )
        assert not run_task.done(), run_task.exception()
        # Give any queued _retry_after_rollback task several ticks while rollback is blocked.
        for _ in range(5):
            await asyncio.sleep(0.01)
        assert len(node_client.call_history) == 1

        release_failure.set()
        result, _ = await asyncio.wait_for(run_task, timeout=ENGINE_TURN_TIMEOUT)
        assert host.workflow_session_dir is not None
        session_dir = host.workflow_session_dir
    finally:
        release_failure.set()
        await host.event_bus.unsubscribe(WorkflowNodeStateChanged, _inline_retry_and_yield)

    assert result.outcome is RunOutcome.CANCELLED
    assert result.reason == "internal_error"
    assert "inline race rollback boom" in result.error
    assert len(node_client.call_history) == 1

    # Verify manual_retry never ran: no retry_key persisted and L never entered a second running attempt.
    records = read_run_events(run_dir(session_dir, result.run_id)).events
    assert not any(record.event_type == RunRecord.RETRY_KEY for record in records)
    loop_running_attempts = [
        record.payload.get("attempt")
        for record in records
        if record.event_type == RunRecord.NODE_STATE
        and record.payload.get("node") == "L"
        and record.payload.get("state") == "running"
    ]
    assert loop_running_attempts == [1]
