# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Unit tests for loop-session router, scope validation, and activation checkpoint cleanup."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import Any, cast

import pytest

import chrys.orchestration.workflows.loop_session as loop_session_module
import chrys.orchestration.workflows.runner as runner_module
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
                reminder=SimpleNamespace(
                    sources=SimpleNamespace(context_warning=_FakeWarning()),
                    clear_service_catalogs=lambda: events.append("clear_catalogs"),
                    restore_prefix=lambda prefix: events.append(f"restore_prefix:{prefix}"),
                ),
                approval=_FakeApproval(),
                spill_record_dir=None,
            ),
        )

        async def _noop_drain() -> None:
            return None

        return LoopActivationCheckpoint(
            session=cast(Any, _FakeSession()),
            parts=parts,
            resources=cast(Any, SimpleNamespace(spill_quota=None, usage_publisher=SimpleNamespace(drain=_noop_drain))),
            history_snapshot=cast(Any, object()),
            spill_record_keys=None,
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
    assert events == [
        "end_turn",
        "restore:True",
        "recorder_reset",
        "warn:True",
        "clear_catalogs",
        "ext_rollback:seed-3",
    ]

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


async def test_retry_after_completed_rollback_before_done_callback_does_not_spin(
    loop_harness: LoopWorkflowHarness, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P1: Retrying after rollback finishes—before its done callback clears rollback_task—must not busy-spin."""
    rollback_ready_to_finish = asyncio.Event()
    finish_now = asyncio.Event()
    captured_runners: list[runner_module.WorkflowRunner] = []

    orig_start_rollback = runner_module.WorkflowRunner._start_loop_rollback
    orig_done_cb = runner_module.WorkflowRunner._on_loop_rollback_done
    orig_finish_close = runner_module.finish_close
    orig_rollback = StagedLoopCommit.rollback

    done_cb_ran = False
    rollback_finish_close_calls = 0
    saw_done_task_before_callback = False

    def _capture_runner(self: runner_module.WorkflowRunner, loop_activation_id: str) -> None:
        captured_runners.append(self)
        orig_start_rollback(self, loop_activation_id)

    def _track_done_cb(
        self: runner_module.WorkflowRunner,
        loop_activation_id: str,
        state: runner_module._LoopState,
        task: asyncio.Task[None],
    ) -> None:
        nonlocal done_cb_ran
        done_cb_ran = True
        orig_done_cb(self, loop_activation_id, state, task)

    async def _counted_finish_close(work: asyncio.Future[Any]) -> Any:
        nonlocal rollback_finish_close_calls, saw_done_task_before_callback
        if isinstance(work, asyncio.Task) and work.get_name().startswith("chrys.workflow.loop_rollback."):
            rollback_finish_close_calls += 1
            # Fail fast on regression instead of hanging the event loop forever.
            assert rollback_finish_close_calls <= 5, "busy-spin detected in _await_loop_rollback"
            if work.done() and not done_cb_ran:
                saw_done_task_before_callback = True
        return await orig_finish_close(work)

    async def _gated_rollback(self: StagedLoopCommit) -> None:
        await orig_rollback(self)
        rollback_ready_to_finish.set()
        await finish_now.wait()

    monkeypatch.setattr(runner_module.WorkflowRunner, "_start_loop_rollback", _capture_runner)
    monkeypatch.setattr(runner_module.WorkflowRunner, "_on_loop_rollback_done", _track_done_cb)
    monkeypatch.setattr(runner_module, "finish_close", _counted_finish_close)
    monkeypatch.setattr(StagedLoopCommit, "rollback", _gated_rollback)

    node_client = MockChatClient(
        responses=[
            MockResponse(text="iter1-skipped"),
            MockResponse(text="iter1-retried-ok"),
        ]
    )
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])

    loop_harness.write(
        "retry_before_done_cb",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "edge_calls = 0\n"
            "def allow_exit(_v):\n"
            "    global edge_calls\n"
            "    edge_calls += 1\n"
            "    return edge_calls != 1\n"
            "wf = WorkflowBuilder('retry before done callback')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    sink = scope.python('sink', lambda v: v.text)\n"
            "    scope.edge(coder, sink, when=allow_exit)\n"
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
    other_task_ran = asyncio.Event()

    async def _other_task() -> None:
        other_task_ran.set()

    try:
        run_task = asyncio.create_task(loop_harness.run_workflow(host, "retry_before_done_cb", input_text="go"))
        await wait_for(
            lambda: (rollback_ready_to_finish.is_set() and bool(paused)) or run_task.done(),
            timeout=ENGINE_TURN_TIMEOUT,
            description="rollback paused right before completion and awaiting_retry published",
        )
        assert not run_task.done(), run_task.exception()
        assert len(captured_runners) == 1
        pause = paused[0]

        # Queue rollback completion FIRST, then synchronously queue retry and a sibling task
        # in the same tick so _retry_after_rollback runs after rollback_task completes but
        # BEFORE rollback_task's add_done_callback runs.
        finish_now.set()
        captured_runners[0].retry(pause.node_id, pause.activation_id, "retry-before-cb", pause.attempt)
        sibling_task = asyncio.create_task(_other_task())

        await asyncio.wait_for(sibling_task, timeout=ENGINE_TURN_TIMEOUT)
        result, _ = await asyncio.wait_for(run_task, timeout=ENGINE_TURN_TIMEOUT)
        assert host.workflow_session_dir is not None
        session_dir = host.workflow_session_dir
    finally:
        finish_now.set()
        await host.event_bus.unsubscribe(WorkflowNodeStateChanged, _on_state)

    assert saw_done_task_before_callback is True
    assert rollback_finish_close_calls == 1
    assert other_task_ran.is_set()
    assert done_cb_ran is True
    assert result.outcome is RunOutcome.COMPLETED
    assert result.outputs[0].value.text == "iter1-retried-ok"
    assert len(node_client.call_history) == 2

    records = read_run_events(run_dir(session_dir, result.run_id)).events
    loop_running_attempts = [
        record.payload.get("attempt")
        for record in records
        if record.event_type == RunRecord.NODE_STATE
        and record.payload.get("node") == "L"
        and record.payload.get("state") == "running"
    ]
    assert loop_running_attempts == [1, 2]


async def test_loop_no_value_rollback_continues_remaining_nodes_when_first_node_fails(
    loop_harness: LoopWorkflowHarness, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P2: A rollback failure in one staged node must still roll back remaining staged nodes and report once."""
    orig_checkpoint_rollback = LoopActivationCheckpoint.rollback
    orig_unexpected_failure = runner_module.WorkflowRunner._unexpected_failure

    rollback_started: list[str] = []
    rollback_succeeded: list[str] = []
    restored_nodes: list[str] = []
    unexpected_failures: list[str] = []

    async def _fail_first_node_rollback(
        self: LoopActivationCheckpoint,
        origin: InvocationOrigin,
        *,
        seed_item_id: str,
        reopen_attempt: bool = False,
        **kwargs: Any,
    ) -> None:
        node_id = self.session.node_id
        rollback_started.append(node_id)
        if len(rollback_started) == 1:
            raise RuntimeError(f"{node_id} rollback disk failure")
        orig_restore = self.parts.backend.restore

        def _tracked_restore(snapshot: Any, *, discard_published_folds: bool = False) -> None:
            restored_nodes.append(node_id)
            orig_restore(snapshot, discard_published_folds=discard_published_folds)

        monkeypatch.setattr(self.parts.backend, "restore", _tracked_restore)
        await orig_checkpoint_rollback(self, origin, seed_item_id=seed_item_id, reopen_attempt=reopen_attempt, **kwargs)
        rollback_succeeded.append(node_id)

    def _track_unexpected_failure(self: runner_module.WorkflowRunner, message: str) -> None:
        unexpected_failures.append(message)
        orig_unexpected_failure(self, message)

    monkeypatch.setattr(LoopActivationCheckpoint, "rollback", _fail_first_node_rollback)
    monkeypatch.setattr(runner_module.WorkflowRunner, "_unexpected_failure", _track_unexpected_failure)

    agent_a_client = MockChatClient(responses=[MockResponse(text="a-iter1"), MockResponse(text="a-must-not-run")])
    agent_b_client = MockChatClient(responses=[MockResponse(text="b-iter1"), MockResponse(text="b-must-not-run")])
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), agent_a_client, agent_b_client])

    loop_harness.write(
        "two_node_rollback_failure",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "wf = WorkflowBuilder('two node rollback failure')\n"
            "def body(scope):\n"
            f"    agent_a = scope.agent('agent_a', profile={PROFILE!r}, context_mode='loop')\n"
            f"    agent_b = scope.agent('agent_b', profile={PROFILE!r}, context_mode='loop')\n"
            "    sink = scope.python('sink', lambda v: v.text)\n"
            "    scope.edge(agent_a, agent_b)\n"
            "    scope.edge(agent_b, sink, when=lambda _v: False)\n"
            "    return agent_a, sink\n"
            "loop = wf.loop('L', body=body, until=lambda _v: True, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ),
    )

    host = loop_harness.open_host(
        profiles=[make_profile()],
        settings=Settings(model_profile="mock", max_transient_retries=0),
        allow_user_interaction=True,
    )
    async with loop_harness.auto_retry(host, "L", request_prefix="retry-two-node"):
        result, _ = await asyncio.wait_for(
            loop_harness.run_workflow(host, "two_node_rollback_failure", input_text="go"),
            timeout=ENGINE_TURN_TIMEOUT,
        )
    assert host.workflow_session_dir is not None
    session_dir = host.workflow_session_dir

    # Pending commits roll back in reverse completion order: agent_b fails, agent_a still rolls back cleanly.
    assert rollback_started == ["agent_b", "agent_a"]
    assert rollback_succeeded == ["agent_a"]
    assert restored_nodes == ["agent_a"]
    assert len(unexpected_failures) == 1
    assert "agent_b rollback disk failure" in unexpected_failures[0]

    assert result.outcome is RunOutcome.CANCELLED
    assert result.reason == "internal_error"
    assert "agent_b rollback disk failure" in result.error
    assert len(agent_a_client.call_history) == 1
    assert len(agent_b_client.call_history) == 1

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


async def test_normal_loop_execution_skips_ancestor_loop_traversal(
    loop_harness: LoopWorkflowHarness, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P3: Active persistent loops without an in-flight close_task must not trigger ancestor graph walks."""
    orig_ancestors = runner_module.WorkflowRunner._ancestor_loop_activations
    ancestor_calls: list[str] = []

    def _spy_ancestors(self: runner_module.WorkflowRunner, node_id: str) -> set[str]:
        ancestor_calls.append(node_id)
        return orig_ancestors(self, node_id)

    monkeypatch.setattr(runner_module.WorkflowRunner, "_ancestor_loop_activations", _spy_ancestors)

    node_client = MockChatClient(
        responses=[
            MockResponse(text="iter-1"),
            MockResponse(text="iter-2"),
            MockResponse(text="iter-3"),
        ]
    )
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])

    loop_harness.write(
        "normal_loop_no_ancestor_walk",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "wf = WorkflowBuilder('normal loop no ancestor walk')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    step = scope.python('step', lambda v: v.text)\n"
            "    scope.edge(coder, step)\n"
            "    return coder, step\n"
            "loop = wf.loop('L', body=body, until=lambda v: v.text == 'iter-3', max_iterations=4)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ),
    )

    host = loop_harness.open_host(
        profiles=[make_profile()],
        settings=Settings(model_profile="mock", max_transient_retries=0),
    )
    result, _ = await asyncio.wait_for(
        loop_harness.run_workflow(host, "normal_loop_no_ancestor_walk", input_text="go"),
        timeout=ENGINE_TURN_TIMEOUT,
    )

    assert result.outcome is RunOutcome.COMPLETED
    assert result.outputs[0].value.text == "iter-3"
    assert len(node_client.call_history) == 3
    assert ancestor_calls == []


async def test_downstream_node_waits_for_predecessor_loop_close(
    loop_harness: LoopWorkflowHarness, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P3: When a predecessor loop has an unfinished close_task, downstream activation still queries and waits."""
    close_entered = asyncio.Event()
    release_close = asyncio.Event()
    timeline: list[str] = []
    ancestor_calls: list[str] = []

    orig_session_close = LoopNodeSession.close
    orig_ancestors = runner_module.WorkflowRunner._ancestor_loop_activations
    orig_run_python = runner_module.WorkflowRunner._run_python

    async def _blocking_close(self: LoopNodeSession) -> None:
        timeline.append("loop_close_start")
        close_entered.set()
        await release_close.wait()
        await orig_session_close(self)
        timeline.append("loop_close_done")

    def _spy_ancestors(self: runner_module.WorkflowRunner, node_id: str) -> set[str]:
        ancestor_calls.append(node_id)
        return orig_ancestors(self, node_id)

    async def _spy_run_python(self: runner_module.WorkflowRunner, ref: Any, value: Any) -> None:
        if ref.node_id == "downstream":
            timeline.append("downstream_exec")
        await orig_run_python(self, ref, value)

    monkeypatch.setattr(loop_session_module.LoopNodeSession, "close", _blocking_close)
    monkeypatch.setattr(runner_module.WorkflowRunner, "_ancestor_loop_activations", _spy_ancestors)
    monkeypatch.setattr(runner_module.WorkflowRunner, "_run_python", _spy_run_python)

    node_client = MockChatClient(responses=[MockResponse(text="loop-done")])
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])

    loop_harness.write(
        "downstream_waits_for_loop_close",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "wf = WorkflowBuilder('downstream waits for loop close')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    return coder, coder\n"
            "loop = wf.loop('L1', body=body, until=lambda _v: True, max_iterations=1)\n"
            "downstream = wf.python('downstream', lambda v: f'after:{v.text}')\n"
            "wf.start(loop)\n"
            "wf.edge(loop, downstream)\n"
            "wf.output(downstream)\n"
            "workflow = wf.build()\n"
        ),
    )

    host = loop_harness.open_host(
        profiles=[make_profile()],
        settings=Settings(model_profile="mock", max_transient_retries=0),
    )
    try:
        run_task = asyncio.create_task(
            loop_harness.run_workflow(host, "downstream_waits_for_loop_close", input_text="go")
        )
        await wait_for(
            lambda: (close_entered.is_set() and "downstream" in ancestor_calls) or run_task.done(),
            timeout=ENGINE_TURN_TIMEOUT,
            description="loop close entered and downstream queried predecessor loops",
        )
        assert not run_task.done(), run_task.exception()
        # Give the loop a couple ticks to confirm downstream stays gated while close_task is pending.
        for _ in range(3):
            await asyncio.sleep(0.01)
        assert "downstream_exec" not in timeline

        release_close.set()
        result, _ = await asyncio.wait_for(run_task, timeout=ENGINE_TURN_TIMEOUT)
    finally:
        release_close.set()

    assert result.outcome is RunOutcome.COMPLETED
    assert result.outputs[0].value.text == "after:loop-done"
    # coder inside L1 never walked ancestors; only downstream did while L1's close_task was pending.
    assert ancestor_calls == ["downstream"]
    assert timeline.index("loop_close_start") < timeline.index("loop_close_done") < timeline.index("downstream_exec")


async def test_loop_activation_checkpoint_drain_rollback_waits_for_extension_rollback() -> None:
    """P1-3: rollback_in_flight and drain_rollback() must cover async extension_scope.rollback_activation()."""
    ext_entered = asyncio.Event()
    release_ext = asyncio.Event()
    ext_finished = False

    class _SlowExtensionScope:
        async def rollback_activation(self, _origin: InvocationOrigin, *, inputs: tuple[str, ...]) -> None:
            nonlocal ext_finished
            assert inputs == ("seed-ext",)
            ext_entered.set()
            await release_ext.wait()
            ext_finished = True

        def end_activation(self) -> None:
            return None

    parts = cast(
        Any,
        SimpleNamespace(
            backend=SimpleNamespace(
                owner=SimpleNamespace(extension_scope=_SlowExtensionScope()),
                restore=lambda *_a, **_kw: None,
            ),
            history=SimpleNamespace(recorder=SimpleNamespace(reset=lambda: None)),
            reminder=SimpleNamespace(
                sources=SimpleNamespace(context_warning=SimpleNamespace(restore_armed=lambda _a: None)),
                clear_service_catalogs=lambda: None,
                restore_prefix=lambda _p: None,
            ),
            approval=SimpleNamespace(end_turn=lambda: None),
            spill_record_dir=None,
        ),
    )

    async def _noop_drain() -> None:
        return None

    cp = LoopActivationCheckpoint(
        session=cast(Any, SimpleNamespace(node_id="coder")),
        parts=parts,
        resources=cast(Any, SimpleNamespace(spill_quota=None, usage_publisher=SimpleNamespace(drain=_noop_drain))),
        history_snapshot=cast(Any, object()),
        spill_record_keys=None,
        warning_armed=True,
    )
    origin = InvocationOrigin(kind="workflow_node", invocation_id="inv-1", session_id="sess-1", parent=None, attempt=1)

    rb_task = asyncio.create_task(cp.rollback(origin, seed_item_id="seed-ext", reopen_attempt=True))
    try:
        await asyncio.wait_for(ext_entered.wait(), timeout=ENGINE_TURN_TIMEOUT)
        assert cp.rollback_in_flight is True

        drain_task = asyncio.create_task(cp.drain_rollback())
        await asyncio.sleep(0)
        assert not drain_task.done()

        release_ext.set()
        await asyncio.wait_for(rb_task, timeout=ENGINE_TURN_TIMEOUT)
        await asyncio.wait_for(drain_task, timeout=ENGINE_TURN_TIMEOUT)
    finally:
        release_ext.set()

    assert ext_finished is True
    assert cp.rollback_in_flight is False


async def test_cancel_running_loop_body_aborts_shell_before_closing_loop_session(
    loop_harness: LoopWorkflowHarness, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P1-1: Cancelling a running loop must abort body shells with USER_CANCEL before tearing down LoopNodeSession."""
    from chrys.orchestration.workflows.agent_node import WorkflowAgentShell

    timeline: list[str] = []
    abort_causes: list[AbortCause] = []
    close_loop_sessions_calls = 0

    orig_shell_abort = WorkflowAgentShell.abort
    orig_session_close = LoopNodeSession.close
    orig_close_loop_sessions = runner_module.WorkflowRunner._close_loop_sessions

    async def _tracked_shell_abort(self: WorkflowAgentShell, cause: AbortCause) -> None:
        timeline.append("shell_abort")
        abort_causes.append(cause)
        await orig_shell_abort(self, cause)

    async def _tracked_session_close(self: LoopNodeSession) -> None:
        timeline.append("loop_session_close")
        await orig_session_close(self)

    async def _tracked_close_loop_sessions(
        self: runner_module.WorkflowRunner, loop_activation_id: str, state: runner_module._LoopState
    ) -> None:
        nonlocal close_loop_sessions_calls
        close_loop_sessions_calls += 1
        await orig_close_loop_sessions(self, loop_activation_id, state)

    monkeypatch.setattr(WorkflowAgentShell, "abort", _tracked_shell_abort)
    monkeypatch.setattr(loop_session_module.LoopNodeSession, "close", _tracked_session_close)
    monkeypatch.setattr(runner_module.WorkflowRunner, "_close_loop_sessions", _tracked_close_loop_sessions)

    node_client = MockChatClient(responses=[MockResponse(text="slow", delay=30.0)])
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])

    loop_harness.write(
        "cancel_running_loop_body",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "wf = WorkflowBuilder('cancel running loop body')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    return coder, coder\n"
            "loop = wf.loop('L', body=body, until=lambda _v: True, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ),
    )

    host = loop_harness.open_host(
        profiles=[make_profile()],
        settings=Settings(model_profile="mock", max_transient_retries=0),
    )
    coder_running: list[WorkflowNodeStateChanged] = []

    async def _on_state(event: WorkflowNodeStateChanged) -> None:
        if event.node_id == "coder" and event.state == "running":
            coder_running.append(event)

    await host.event_bus.subscribe(WorkflowNodeStateChanged, _on_state)
    try:
        run_task = asyncio.create_task(loop_harness.run_workflow(host, "cancel_running_loop_body", input_text="go"))
        await wait_for(
            lambda: (bool(coder_running) and len(node_client.call_history) >= 1) or run_task.done(),
            timeout=ENGINE_TURN_TIMEOUT,
            description="loop body coder entered model call",
        )
        assert not run_task.done(), run_task.exception()
        ev = coder_running[0]
        await host.event_bus.publish(WorkflowCancelRequest(session_id=ev.session_id, run_id=ev.run_id))
        result, _ = await asyncio.wait_for(run_task, timeout=ENGINE_TURN_TIMEOUT)
    finally:
        await host.event_bus.unsubscribe(WorkflowNodeStateChanged, _on_state)

    assert result.outcome is RunOutcome.CANCELLED
    assert close_loop_sessions_calls == 0
    assert abort_causes == [AbortCause.USER_CANCEL]
    assert timeline.index("shell_abort") < timeline.index("loop_session_close")


async def test_close_loop_sessions_reports_first_error_when_cancelled_by_terminal(
    loop_harness: LoopWorkflowHarness, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P1-2: A loop session close error captured before terminal cancels close_task must not be swallowed."""
    b_closing = asyncio.Event()
    release_b = asyncio.Event()
    orig_session_close = LoopNodeSession.close

    async def _selective_close(self: LoopNodeSession) -> None:
        if self.node_id == "agent_a":
            await orig_session_close(self)
            raise RuntimeError("agent_a close boom")
        if self.node_id == "agent_b":
            b_closing.set()
            await release_b.wait()
        await orig_session_close(self)

    monkeypatch.setattr(loop_session_module.LoopNodeSession, "close", _selective_close)

    agent_a_client = MockChatClient(responses=[MockResponse(text="a-ok")])
    agent_b_client = MockChatClient(responses=[MockResponse(text="b-ok")])
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), agent_a_client, agent_b_client])

    sibling_gate = loop_harness.project / "release_terminal_sibling.flag"
    loop_harness.write(
        "close_error_cancelled_by_terminal",
        (
            "import asyncio\n"
            "import time\n"
            "from pathlib import Path\n"
            "from chrys.workflows import WorkflowBuilder\n"
            f"GATE = Path({str(sibling_gate)!r})\n"
            "async def run_sibling(_v):\n"
            "    deadline = time.monotonic() + 10.0\n"
            "    while not GATE.exists() and time.monotonic() < deadline:\n"
            "        await asyncio.sleep(0.01)\n"
            "    return 'sibling-ok'\n"
            "wf = WorkflowBuilder('close error cancelled by terminal')\n"
            "entry = wf.python('entry', lambda v: v.text)\n"
            "def body(scope):\n"
            f"    agent_a = scope.agent('agent_a', profile={PROFILE!r}, context_mode='loop')\n"
            f"    agent_b = scope.agent('agent_b', profile={PROFILE!r}, context_mode='loop')\n"
            "    scope.edge(agent_a, agent_b)\n"
            "    return agent_a, agent_b\n"
            "loop = wf.loop('L', body=body, until=lambda _v: True, max_iterations=1)\n"
            "sibling = wf.python('sibling', run_sibling)\n"
            "wf.start(entry)\n"
            "wf.edge(entry, loop)\n"
            "wf.edge(entry, sibling)\n"
            "wf.output(loop)\n"
            "wf.output(sibling)\n"
            "workflow = wf.build()\n"
        ),
    )

    host = loop_harness.open_host(
        profiles=[make_profile()],
        settings=Settings(model_profile="mock", max_transient_retries=0),
    )
    try:
        run_task = asyncio.create_task(
            loop_harness.run_workflow(host, "close_error_cancelled_by_terminal", input_text="go")
        )
        await wait_for(
            lambda: b_closing.is_set() or run_task.done(),
            timeout=ENGINE_TURN_TIMEOUT,
            description="agent_a close failed and agent_b close entered",
        )
        assert not run_task.done(), run_task.exception()
        # Let sibling complete so RunFinished(COMPLETED) fires _on_terminal() and cancels close_task
        # while agent_b.close() is still awaiting release_b.
        sibling_gate.write_text("go", encoding="utf-8")
        for _ in range(5):
            await asyncio.sleep(0.02)
        release_b.set()
        result, _ = await asyncio.wait_for(run_task, timeout=ENGINE_TURN_TIMEOUT)
    finally:
        release_b.set()
        sibling_gate.write_text("go", encoding="utf-8")

    assert result.outcome is RunOutcome.CANCELLED
    assert result.reason == "internal_error"
    assert "agent_a close boom" in result.error


def test_invalidate_service_session_preserves_handle_after_prior_phase4_and_drops_on_prefix_rewrite() -> None:
    """P1-5: service_session_id survives clean iterations after prior Phase-4 and drops on any prefix rewrite."""
    from chrys.foundation.retry import HistorySnapshot
    from chrys.orchestration.workflows.agent_node import WorkflowAgentShell
    from chrys.orchestration.workflows.agent_node_build import KernelNodeParts
    from chrys.service.context.compaction.last_words_state import Phase4RetrySnapshot
    from chrys.service.context.compaction.strategy import CompactionRetrySnapshot

    class _FakeCompaction:
        def __init__(self, snap: CompactionRetrySnapshot) -> None:
            self._snap = snap

        def snapshot_retry_state(self) -> CompactionRetrySnapshot:
            return self._snap

    # Case A: Iteration k+1 checkpoint captured Iteration k's non-empty phase4 before prepare_turn()
    # cleared it; Iteration k+1 ran cleanly with no prefix rewrite -> MUST keep service_session_id.
    prior_phase4 = Phase4RetrySnapshot(last_words="note-from-iter-k", last_words_todo=None, last_words_manifest=())
    empty_phase4 = Phase4RetrySnapshot(last_words=None, last_words_todo=None, last_words_manifest=())
    before = CompactionRetrySnapshot(anchors=(), published_fold_count=0, phase4=prior_phase4, prefix_rewrite_count=1)
    after_clean = CompactionRetrySnapshot(
        anchors=(), published_fold_count=0, phase4=empty_phase4, prefix_rewrite_count=1
    )

    cleared_catalogs = 0

    def _clear_catalogs() -> None:
        nonlocal cleared_catalogs
        cleared_catalogs += 1

    backend = SimpleNamespace(service_session_id="resp-live-1")
    parts = object.__new__(KernelNodeParts)
    object.__setattr__(parts, "backend", cast(Any, backend))
    object.__setattr__(parts, "compaction", cast(Any, _FakeCompaction(after_clean)))
    object.__setattr__(parts, "reminder", cast(Any, SimpleNamespace(clear_service_catalogs=_clear_catalogs)))

    shell = object.__new__(WorkflowAgentShell)
    shell._loop_session = cast(Any, object())
    shell._parts = parts
    shell._activation_checkpoint = cast(
        Any,
        SimpleNamespace(
            history_snapshot=HistorySnapshot(
                messages=[], compressed_count=0, service_session_id="", caller_state=before
            )
        ),
    )

    shell._invalidate_service_session_if_prefix_rewritten()
    assert backend.service_session_id == "resp-live-1"
    assert cleared_catalogs == 0

    # Case B: Phase 1/2/3/4 incremented prefix_rewrite_count -> MUST clear service_session_id.
    after_rewritten = CompactionRetrySnapshot(
        anchors=(), published_fold_count=0, phase4=empty_phase4, prefix_rewrite_count=2
    )
    object.__setattr__(parts, "compaction", cast(Any, _FakeCompaction(after_rewritten)))
    shell._invalidate_service_session_if_prefix_rewritten()
    assert backend.service_session_id == ""
    assert cleared_catalogs == 1


async def test_loop_no_value_spill_tombstone_failure_still_notifies_same_node_extension_once(
    loop_harness: LoopWorkflowHarness, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P2: A tombstone OSError during LOOP_NO_VALUE spill rollback must still notify same-node extensions once."""
    import sys
    from pathlib import Path

    import chrys.service.context.compaction.spill as spill_module
    from chrys.kernel import Content, Message
    from chrys.service.context.compaction.scoped import ScopedGroup
    from chrys.service.context.compaction.spill import write_spill_batch
    from tests.support.extensions import install_file_extension

    install_file_extension(
        monkeypatch,
        "loop_spill_obs",
        """
from chrys.extensions import Extension

extension = Extension()
recorded_ids = []
live_ids = set()
invalidated_batches = []

@extension.on_user_input
async def on_input(event):
    recorded_ids.append(event.event_id)
    live_ids.add(event.event_id)

@extension.after_model
async def on_reply(event):
    recorded_ids.append(event.event_id)
    live_ids.add(event.event_id)

@extension.on_history_change
async def on_change(event):
    invalidated_batches.append((event.reason, tuple(event.invalidated_ids)))
    for eid in event.invalidated_ids:
        live_ids.discard(eid)
""",
    )

    orig_stage = LoopActivationCheckpoint.stage
    orig_append_catalog = spill_module._append_catalog_line_for

    def _stage_with_real_spill(
        self: LoopActivationCheckpoint,
        *,
        activation_id: str,
        usage: Any,
        origin: InvocationOrigin,
        seed_item_id: str,
        **kwargs: Any,
    ) -> StagedLoopCommit:
        assert self.resources.spill_quota is not None and self.parts.spill_record_dir is not None
        group = ScopedGroup(
            "g1",
            "tool_call",
            (
                Message("assistant", [Content.from_function_call("c1", "read_file", arguments={"path": "a.txt"})]),
                Message("tool", [Content.from_function_result("c1", result="X" * 300)]),
            ),
            True,
        )
        write_spill_batch(
            self.resources.session_dir,
            self.resources.spill_quota,
            [group],
            record_dir=self.parts.spill_record_dir / "turn001",
            absolute_turn=1,
            round_number=1,
            session_id="sess-tombstone",
        )
        return orig_stage(
            self, activation_id=activation_id, usage=usage, origin=origin, seed_item_id=seed_item_id, **kwargs
        )

    def _fail_tombstone(root: Path, payload: dict[str, Any], relative_path: str) -> None:
        if payload.get("tombstone") is True:
            raise OSError("tombstone write failed")
        orig_append_catalog(root, payload, relative_path)

    monkeypatch.setattr(LoopActivationCheckpoint, "stage", _stage_with_real_spill)
    monkeypatch.setattr(spill_module, "_append_catalog_line_for", _fail_tombstone)

    profile = make_profile(builtins=[])
    profile.extensions = ["loop_spill_obs"]
    node_client = MockChatClient(responses=[MockResponse(text="iter1-doomed"), MockResponse(text="must-not-retry")])
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])

    loop_harness.write(
        "spill_tombstone_ext_notify",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "wf = WorkflowBuilder('spill tombstone ext notify')\n"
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
        profiles=[profile],
        settings=Settings(model_profile="mock", max_transient_retries=0),
        allow_user_interaction=True,
    )
    async with loop_harness.auto_retry(host, "L", request_prefix="retry-tombstone"):
        result, _ = await asyncio.wait_for(
            loop_harness.run_workflow(host, "spill_tombstone_ext_notify", input_text="go"),
            timeout=ENGINE_TURN_TIMEOUT,
        )
    assert host.workflow_session_dir is not None
    session_dir = host.workflow_session_dir

    ext_mod = sys.modules["_chrys_extension_loop_spill_obs"]
    all_invalidated = [eid for _reason, batch in ext_mod.invalidated_batches for eid in batch]
    assert len(ext_mod.recorded_ids) == 2
    # Every event emitted during the rolled-back activation was invalidated exactly once.
    assert set(all_invalidated) == set(ext_mod.recorded_ids)
    assert len(all_invalidated) == len(set(all_invalidated))
    assert ext_mod.live_ids == set()

    # Original storage OSError still propagated and blocked retry.
    assert result.outcome is RunOutcome.CANCELLED
    assert result.reason == "internal_error"
    assert "tombstone write failed" in result.error
    assert len(node_client.call_history) == 1
    records = read_run_events(run_dir(session_dir, result.run_id)).events
    assert not any(record.event_type == RunRecord.RETRY_KEY for record in records)


async def test_cancel_during_spill_rollback_still_delivers_extension_invalidation(
    tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P2: Cancelling while awaiting spill rollback must still finish extension invalidation before propagating."""
    import threading

    spill_entered = threading.Event()
    release_spill = threading.Event()
    spill_completed = False
    ext_rollback_calls: list[tuple[str, ...]] = []

    def _blocking_spill_rollback(*_args: Any, **_kwargs: Any) -> tuple[str, ...]:
        nonlocal spill_completed
        spill_entered.set()
        assert release_spill.wait(timeout=ENGINE_TURN_TIMEOUT)
        spill_completed = True
        return ()

    monkeypatch.setattr(loop_session_module, "rollback_spill_records", _blocking_spill_rollback)

    class _TrackedExtensionScope:
        async def rollback_activation(self, _origin: InvocationOrigin, *, inputs: tuple[str, ...]) -> None:
            await asyncio.sleep(0)
            ext_rollback_calls.append(inputs)

        def end_activation(self) -> None:
            return None

    parts = cast(
        Any,
        SimpleNamespace(
            backend=SimpleNamespace(
                owner=SimpleNamespace(extension_scope=_TrackedExtensionScope()),
                restore=lambda *_a, **_kw: None,
            ),
            history=SimpleNamespace(recorder=SimpleNamespace(reset=lambda: None)),
            reminder=SimpleNamespace(
                sources=SimpleNamespace(context_warning=SimpleNamespace(restore_armed=lambda _a: None)),
                clear_service_catalogs=lambda: None,
                restore_prefix=lambda _p: None,
            ),
            approval=SimpleNamespace(end_turn=lambda: None),
            spill_record_dir=tmp_path / "dropped",
        ),
    )

    async def _noop_drain() -> None:
        return None

    cp = LoopActivationCheckpoint(
        session=cast(Any, SimpleNamespace(node_id="coder")),
        parts=parts,
        resources=cast(
            Any,
            SimpleNamespace(
                session_dir=tmp_path,
                spill_quota=object(),
                usage_publisher=SimpleNamespace(drain=_noop_drain),
            ),
        ),
        history_snapshot=cast(Any, object()),
        spill_record_keys=frozenset(),
        warning_armed=True,
    )
    origin = InvocationOrigin(kind="workflow_node", invocation_id="inv-1", session_id="sess-1", parent=None, attempt=1)

    rb_task = asyncio.create_task(cp.rollback(origin, seed_item_id="seed-cancel", reopen_attempt=True))
    try:
        await wait_for(
            lambda: spill_entered.is_set() or rb_task.done(),
            timeout=ENGINE_TURN_TIMEOUT,
            description="spill rollback worker thread entered",
        )
        assert not rb_task.done()
        rb_task.cancel()
        await asyncio.sleep(0)
        release_spill.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(rb_task, timeout=ENGINE_TURN_TIMEOUT)
    finally:
        release_spill.set()

    assert spill_completed is True
    assert ext_rollback_calls == [("seed-cancel",)]
    assert cp.rollback_in_flight is False
    assert cp._turn_open is False


async def test_drain_rollback_waits_for_extension_rollback_without_raising_spill_error(
    tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """drain_rollback() must wait for extension invalidation and not re-raise spill OSError into shell._close()."""
    import threading

    spill_entered = threading.Event()
    release_spill = threading.Event()
    ext_entered = asyncio.Event()
    release_ext = asyncio.Event()
    ext_finished = False

    def _failing_spill_rollback(*_args: Any, **_kwargs: Any) -> tuple[str, ...]:
        spill_entered.set()
        assert release_spill.wait(timeout=ENGINE_TURN_TIMEOUT)
        raise OSError("tombstone disk error")

    monkeypatch.setattr(loop_session_module, "rollback_spill_records", _failing_spill_rollback)

    class _SlowExtensionScope:
        async def rollback_activation(self, _origin: InvocationOrigin, *, inputs: tuple[str, ...]) -> None:
            nonlocal ext_finished
            assert inputs == ("seed-drain",)
            ext_entered.set()
            await release_ext.wait()
            ext_finished = True

        def end_activation(self) -> None:
            return None

    parts = cast(
        Any,
        SimpleNamespace(
            backend=SimpleNamespace(
                owner=SimpleNamespace(extension_scope=_SlowExtensionScope()),
                restore=lambda *_a, **_kw: None,
            ),
            history=SimpleNamespace(recorder=SimpleNamespace(reset=lambda: None)),
            reminder=SimpleNamespace(
                sources=SimpleNamespace(context_warning=SimpleNamespace(restore_armed=lambda _a: None)),
                clear_service_catalogs=lambda: None,
                restore_prefix=lambda _p: None,
            ),
            approval=SimpleNamespace(end_turn=lambda: None),
            spill_record_dir=tmp_path / "dropped",
        ),
    )

    async def _noop_drain() -> None:
        return None

    cp = LoopActivationCheckpoint(
        session=cast(Any, SimpleNamespace(node_id="coder")),
        parts=parts,
        resources=cast(
            Any,
            SimpleNamespace(
                session_dir=tmp_path,
                spill_quota=object(),
                usage_publisher=SimpleNamespace(drain=_noop_drain),
            ),
        ),
        history_snapshot=cast(Any, object()),
        spill_record_keys=frozenset(),
        warning_armed=True,
    )
    origin = InvocationOrigin(kind="workflow_node", invocation_id="inv-1", session_id="sess-1", parent=None, attempt=1)

    rb_task = asyncio.create_task(cp.rollback(origin, seed_item_id="seed-drain", reopen_attempt=True))
    try:
        await wait_for(
            lambda: spill_entered.is_set() or rb_task.done(),
            timeout=ENGINE_TURN_TIMEOUT,
            description="failing spill rollback entered",
        )
        drain_task = asyncio.create_task(cp.drain_rollback())
        await asyncio.sleep(0)
        assert not drain_task.done()

        # Let spill rollback fail; drain_rollback() must NOT fail early and must stay blocked during ext rollback.
        release_spill.set()
        await asyncio.wait_for(ext_entered.wait(), timeout=ENGINE_TURN_TIMEOUT)
        await asyncio.sleep(0)
        assert not drain_task.done()

        release_ext.set()
        # drain_rollback() completes cleanly without re-raising spill's OSError.
        await asyncio.wait_for(drain_task, timeout=ENGINE_TURN_TIMEOUT)
        assert ext_finished is True
        # Meanwhile rollback()'s real caller still receives the original OSError.
        with pytest.raises(OSError, match="tombstone disk error"):
            await asyncio.wait_for(rb_task, timeout=ENGINE_TURN_TIMEOUT)
    finally:
        release_spill.set()
        release_ext.set()

    assert cp.rollback_in_flight is False
    assert cp._turn_open is False


async def test_loop_no_value_extension_model_complete_charges_rolled_back_activation_only(
    loop_harness: LoopWorkflowHarness, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P2: Extension model.complete() during LOOP_NO_VALUE rollback meters to the rolled-back activation once."""
    import sys

    from chrys.foundation.events.types import UsageUpdate
    from tests.support.extensions import install_file_extension

    install_file_extension(
        monkeypatch,
        "loop_rollback_meter",
        """
from chrys.extensions import Extension, ModelMessage

extension = Extension()
cleanup_texts = []

@extension.on_history_change
async def on_change(event):
    if cleanup_texts:
        return
    answer = await event.context.model.complete([ModelMessage("user", "rollback cleanup")])
    cleanup_texts.append(answer.text)
""",
    )

    profile = make_profile(builtins=[])
    profile.extensions = ["loop_rollback_meter"]
    node_client = MockChatClient(
        responses=[
            MockResponse(
                text="iter1-drop",
                usage_details={"input_token_count": 100, "output_token_count": 20, "total_token_count": 120},
            ),
            MockResponse(
                text="cleaned",
                usage_details={"input_token_count": 11, "output_token_count": 7, "total_token_count": 18},
            ),
            MockResponse(
                text="iter1-ok",
                usage_details={"input_token_count": 200, "output_token_count": 30, "total_token_count": 230},
            ),
        ]
    )
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])

    loop_harness.write(
        "rollback_ext_metering",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "wf = WorkflowBuilder('rollback ext metering')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    sink = scope.python('sink', lambda v: v.text)\n"
            "    scope.edge(coder, sink, when=lambda v: v.text != 'iter1-drop')\n"
            "    return coder, sink\n"
            "loop = wf.loop('L', body=body, until=lambda _v: True, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ),
    )

    recorded_turn_usages: list[dict[str, Any]] = []
    orig_record_turn_completed = LoopNodeSession.record_turn_completed

    def _spy_record_turn_completed(self: LoopNodeSession, *, activation_id: str, usage: Any) -> None:
        recorded_turn_usages.append(dict(usage))
        orig_record_turn_completed(self, activation_id=activation_id, usage=usage)

    monkeypatch.setattr(LoopNodeSession, "record_turn_completed", _spy_record_turn_completed)

    host = loop_harness.open_host(
        profiles=[profile],
        settings=Settings(model_profile="mock", max_transient_retries=0),
        allow_user_interaction=True,
    )
    from chrys.app.tui.widgets.workflow.projector import INVOCATION_EVENTS, WorkflowProjector
    from chrys.foundation.events.types import InvocationProgress, WorkflowNodeRetryRequest, WorkflowNodeStateChanged
    from chrys.foundation.events.workflow import WORKFLOW_RUN_EVENTS
    from chrys.service.workflows.transcript import read_node_transcript, read_node_usage

    projector = WorkflowProjector()
    usage_events: list[UsageUpdate] = []
    progress_events: list[InvocationProgress] = []
    paused_loop: list[WorkflowNodeStateChanged] = []
    paused_signal = asyncio.Event()

    async def _collect_usage(event: UsageUpdate) -> None:
        usage_events.append(event)

    async def _on_workflow_event(event: Any) -> None:
        projector.record(event)
        if isinstance(event, WorkflowNodeStateChanged) and event.node_id == "L" and event.state == "awaiting_retry":
            paused_loop.append(event)
            paused_signal.set()

    async def _on_invocation_event(event: Any) -> None:
        projector.record_invocation(event)
        if isinstance(event, InvocationProgress):
            progress_events.append(event)

    await host.event_bus.subscribe(UsageUpdate, _collect_usage)
    for event_type in WORKFLOW_RUN_EVENTS:
        await host.event_bus.subscribe(event_type, _on_workflow_event)
    for event_type in INVOCATION_EVENTS:
        await host.event_bus.subscribe(event_type, _on_invocation_event)
    try:
        run_task = asyncio.create_task(loop_harness.run_workflow(host, "rollback_ext_metering", input_text="go"))
        await asyncio.wait_for(paused_signal.wait(), timeout=ENGINE_TURN_TIMEOUT)
        pause = paused_loop[0]

        # Stay paused at awaiting_retry until rollback settles: both live graph and persisted
        # archives must show 138 cumulative tokens while keeping context window at 120.
        await wait_for(
            lambda: (
                projector.current is not None
                and (coder_state := projector.current.nodes.get("coder")) is not None
                and (live_usage := projector.current.usage.get(coder_state.invocation_id)) is not None
                and live_usage.usage_tokens == 138
            ),
            timeout=ENGINE_TURN_TIMEOUT,
            description="live workflow graph refreshed with rollback extension usage",
        )
        assert projector.current is not None
        assert projector.current.status == "awaiting_retry"
        first_node_state = projector.current.nodes["coder"]
        rolled_back_inv_live = first_node_state.invocation_id
        assert projector.current.usage[rolled_back_inv_live].usage_tokens == 138
        rollback_progress = [p for p in progress_events if p.origin.invocation_id == rolled_back_inv_live][-1]
        assert rollback_progress.origin.attempt == first_node_state.attempt
        assert rollback_progress.total_usage_tokens == 138
        assert rollback_progress.total_tokens == 120

        assert host.workflow_session_dir is not None
        paused_run_dir = run_dir(host.workflow_session_dir, pause.run_id)
        paused_usage = read_node_usage(paused_run_dir, first_node_state.activation_id, first_node_state.attempt)
        paused_transcript = read_node_transcript(
            paused_run_dir, first_node_state.activation_id, first_node_state.attempt
        )
        assert paused_usage is not None and paused_transcript is not None
        assert paused_usage.usage_tokens == 138
        assert paused_transcript.usage.usage_tokens == 138
        assert paused_transcript.context_tokens == 120

        # Manually retry the paused loop and confirm the fresh activation reports 230 / session total 368.
        await host.event_bus.publish(
            WorkflowNodeRetryRequest(
                run_id=pause.run_id,
                node_id=pause.node_id,
                activation_id=pause.activation_id,
                request_id="retry-ext-meter-1",
                expected_failed_attempt=pause.attempt,
                session_id=pause.session_id,
            )
        )
        result, _ = await asyncio.wait_for(run_task, timeout=ENGINE_TURN_TIMEOUT)
    finally:
        await host.event_bus.unsubscribe(UsageUpdate, _collect_usage)
        for event_type in WORKFLOW_RUN_EVENTS:
            await host.event_bus.unsubscribe(event_type, _on_workflow_event)
        for event_type in INVOCATION_EVENTS:
            await host.event_bus.unsubscribe(event_type, _on_invocation_event)

    assert result.outcome is RunOutcome.COMPLETED
    ext_mod = sys.modules["_chrys_extension_loop_rollback_meter"]
    assert ext_mod.cleanup_texts == ["cleaned"]

    # Workflow session state records the extension rollback call exactly once under its extension source.
    assert host.workflow_session_id
    wf_state = await host._state_store.load_workflow_session(host.workflow_session_id)
    assert wf_state is not None and wf_state.runtime is not None
    runtime_meta = wf_state.runtime
    ext_usage = runtime_meta.extension_usage
    assert len(ext_usage) == 1
    (ext_key, ext_counts) = next(iter(ext_usage.items()))
    assert ext_key.startswith("loop_rollback_meter:")
    assert ext_counts == {"input": 11, "output": 7, "total": 18, "calls": 1}

    # Distinguish the two main node activations (first rolled back, second retried) from the rollback extension call.
    main_events = [e for e in usage_events if e.usage_source_id and ":" not in e.usage_source_id]
    ext_events = [e for e in usage_events if f":{ext_key}" in e.usage_source_id]
    assert len(main_events) == 2
    assert len(ext_events) == 1

    rolled_back_inv = main_events[0].usage_source_id
    retried_inv = main_events[1].usage_source_id
    assert rolled_back_inv != retried_inv

    # Rollback extension spend charges to the rolled-back activation only, never the retried activation or context window.
    rollback_event = ext_events[0]
    assert rollback_event.usage_source_id == f"{rolled_back_inv}:{ext_key}"
    assert (rollback_event.input_tokens, rollback_event.output_tokens, rollback_event.total_tokens) == (11, 7, 18)
    assert (main_events[1].input_tokens, main_events[1].output_tokens, main_events[1].total_tokens) == (200, 30, 230)
    assert runtime_meta.total_session_tokens == 120 + 18 + 230
    assert runtime_meta.total_session_input_tokens == 100 + 11 + 200
    assert runtime_meta.total_session_output_tokens == 20 + 7 + 30
    # Committed loop node context window reflects only the retried main turn, never the 18-token rollback side call.
    assert len(recorded_turn_usages) == 1
    assert recorded_turn_usages[0]["input_token_count"] == 200
    assert recorded_turn_usages[0]["output_token_count"] == 30
    assert recorded_turn_usages[0]["total_token_count"] == 230
    assert main_events[1].total_session_tokens == 120 + 18 + 230

    assert projector.current is not None
    assert projector.current.usage[rolled_back_inv].usage_tokens == 138
    assert projector.current.usage[retried_inv].usage_tokens == 230

    # Read back both persisted node archives: the rolled-back activation includes the +18 rollback extension spend
    # in its cumulative usage_tokens (138) while keeping context_tokens (120) untouched; retry stays 230 / 230.
    assert host.workflow_session_dir is not None
    run_directory = run_dir(host.workflow_session_dir, result.run_id)
    coder_activations: list[tuple[str, int]] = []
    for record in read_run_events(run_directory).events:
        if record.event_type != RunRecord.NODE_STATE:
            continue
        payload = record.payload
        if payload.get("node") == "coder" and payload.get("state") == "completed":
            pair = (str(payload["activation"]), int(payload["attempt"]))
            if pair not in coder_activations:
                coder_activations.append(pair)
    assert len(coder_activations) == 2

    first_usage = read_node_usage(run_directory, *coder_activations[0])
    first_transcript = read_node_transcript(run_directory, *coder_activations[0])
    retry_usage = read_node_usage(run_directory, *coder_activations[1])
    retry_transcript = read_node_transcript(run_directory, *coder_activations[1])
    assert first_usage is not None and first_transcript is not None
    assert retry_usage is not None and retry_transcript is not None

    assert first_usage.usage_tokens == 138
    assert first_transcript.usage.usage_tokens == 138
    assert first_transcript.context_tokens == 120
    assert retry_usage.usage_tokens == 230
    assert retry_transcript.usage.usage_tokens == 230
    assert retry_transcript.context_tokens == 230
    assert first_usage.usage_tokens + retry_usage.usage_tokens == runtime_meta.total_session_tokens == 368


async def test_loop_no_value_rollback_usage_update_ignores_oversized_session_archive(
    loop_harness: LoopWorkflowHarness, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P2: Oversized session archives do not block LOOP_NO_VALUE rollback usage updates or loop retry."""
    from chrys.service.workflows import transcript as transcript_module
    from chrys.service.workflows.store import NODE_RECORD_SESSION, node_value_path
    from chrys.service.workflows.transcript import read_node_transcript, read_node_usage
    from tests.support.extensions import install_file_extension

    install_file_extension(
        monkeypatch,
        "loop_rollback_oversized",
        """
from chrys.extensions import Extension, ModelMessage

extension = Extension()
cleaned = False

@extension.on_history_change
async def on_change(event):
    global cleaned
    if cleaned:
        return
    cleaned = True
    await event.context.model.complete([ModelMessage("user", "rollback cleanup")])
""",
    )
    # Lower the session audit read ceiling so any persisted NODE_RECORD_SESSION would fail if read.
    monkeypatch.setattr(transcript_module, "MAX_SUB_AGENT_AUDIT_BYTES", 32)

    profile = make_profile(builtins=[])
    profile.extensions = ["loop_rollback_oversized"]
    node_client = MockChatClient(
        responses=[
            MockResponse(
                text="iter1-drop",
                usage_details={"input_token_count": 100, "output_token_count": 20, "total_token_count": 120},
            ),
            MockResponse(
                text="cleaned",
                usage_details={"input_token_count": 11, "output_token_count": 7, "total_token_count": 18},
            ),
            MockResponse(
                text="iter1-ok",
                usage_details={"input_token_count": 200, "output_token_count": 30, "total_token_count": 230},
            ),
        ]
    )
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])

    loop_harness.write(
        "rollback_oversized_archive",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "wf = WorkflowBuilder('rollback oversized archive')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    sink = scope.python('sink', lambda v: v.text)\n"
            "    scope.edge(coder, sink, when=lambda v: v.text != 'iter1-drop')\n"
            "    return coder, sink\n"
            "loop = wf.loop('L', body=body, until=lambda _v: True, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ),
    )

    host = loop_harness.open_host(
        profiles=[profile],
        settings=Settings(model_profile="mock", max_transient_retries=0),
        allow_user_interaction=True,
    )
    async with loop_harness.auto_retry(host, "L", request_prefix="retry-oversized"):
        result, _ = await asyncio.wait_for(
            loop_harness.run_workflow(host, "rollback_oversized_archive", input_text="go"),
            timeout=ENGINE_TURN_TIMEOUT,
        )

    assert result.outcome is RunOutcome.COMPLETED
    assert host.workflow_session_id and host.workflow_session_dir is not None
    wf_state = await host._state_store.load_workflow_session(host.workflow_session_id)
    assert wf_state is not None and wf_state.runtime is not None
    assert wf_state.runtime.total_session_tokens == 368

    run_directory = run_dir(host.workflow_session_dir, result.run_id)
    coder_activations = [
        (str(record.payload["activation"]), int(record.payload["attempt"]))
        for record in read_run_events(run_directory).events
        if record.event_type == RunRecord.NODE_STATE
        and record.payload.get("node") == "coder"
        and record.payload.get("state") == "completed"
    ]
    assert len(coder_activations) == 2

    session_file = node_value_path(run_directory, *coder_activations[0], NODE_RECORD_SESSION)
    assert session_file.stat().st_size > 32
    with pytest.raises(ValueError):
        read_node_transcript(run_directory, *coder_activations[0])

    first_usage = read_node_usage(run_directory, *coder_activations[0])
    retry_usage = read_node_usage(run_directory, *coder_activations[1])
    assert first_usage is not None and retry_usage is not None
    assert first_usage.usage_tokens == 138
    assert retry_usage.usage_tokens == 230
    assert first_usage.usage_tokens + retry_usage.usage_tokens == wf_state.runtime.total_session_tokens == 368
