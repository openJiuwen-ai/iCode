# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Unit tests for loop-session router, scope validation, and activation checkpoint cleanup."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import Any, cast

import pytest

from chrys.foundation.events.bus import EventBus
from chrys.foundation.models.execution_validity import ExecutionValidityLatch
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.orchestration.invoker.contracts import AbortCause
from chrys.orchestration.invoker.origin import BoundEmitter
from chrys.orchestration.workflows.agent_node_build import KernelNodeCallbacks, LoopScope
from chrys.orchestration.workflows.loop_session import LoopActivationCheckpoint, _ActivePassRouter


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
