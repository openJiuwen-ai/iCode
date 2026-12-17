# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Causal timing and parent boundaries for workflow trajectory events."""

from __future__ import annotations

from pathlib import Path

import pytest

from chrys.foundation.trajectory.event_types import EventType
from chrys.service.analytics import Precision, TrajectoryAnalyzer
from tests.service.analytics._events import NS, EventLog, measurement
from tests.service.analytics._workflow_trace import perfetto_workflow_slices as _perfetto_workflow_slices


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
