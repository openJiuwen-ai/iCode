# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Workflow run roots and their operation trees, independent of Chat turns.

Only measured lifecycle durations are exposed here. Chat's dependency proof
cannot establish a Workflow critical path; unsupported aggregates stay missing.
"""

from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass, replace
from threading import Event

from chrys.foundation.trajectory.event_types import WaitCategory
from chrys.foundation.trajectory.sequences import SequenceRange
from chrys.service.analytics._facts import WORKFLOW_RUN_FAMILY, _active, _Endpoint, _Intermediate, _Node, _payload_str
from chrys.service.analytics._timeline import (
    _endpoint_in_coverage_runtime,
    _materialize_timeline,
    _resolved_timeline_operation,
    _ResolvedNode,
    _timeline_identity,
    _TimelineProjection,
)
from chrys.service.analytics._turn_graph import _hook_target_families, classify_hook_ownership
from chrys.service.analytics.model import (
    HookOwnership,
    Metric,
    Precision,
    TimelineDiagnosticCode,
    TrajectoryOverview,
    WorkflowRunAnalysis,
)
from chrys.service.analytics.reader import raise_if_cancelled


@dataclass(frozen=True, slots=True)
class _ParentBounds:
    """Known start and optional finish bounds for a resolved or open parent."""

    start: _Endpoint
    finish: _Endpoint | None


def workflow_runs(
    facts: _Intermediate,
    inactive_ranges: tuple[SequenceRange, ...],
    *,
    integrity_reason: str | None,
    cancel_event: Event | None,
) -> tuple[WorkflowRunAnalysis, ...]:
    """Index parents once; each run owns its descendants even without a turn_id."""
    run_nodes = facts.nodes.get(WORKFLOW_RUN_FAMILY, {})
    if not run_nodes:
        return ()
    children: dict[str, list[_Node]] = defaultdict(list)
    for family in facts.nodes.values():
        for node in family.values():
            raise_if_cancelled(cancel_event)
            parents = {e.parent_operation_id for e in (*node.starts, *node.finishes)}
            for parent in parents:
                if parent is not None:
                    children[parent].append(node)

    def endpoints(node: _Node) -> tuple[list[_Endpoint], list[_Endpoint]]:
        return (
            [e for e in node.starts if _active(e.sequence, inactive_ranges)],
            [e for e in node.finishes if _active(e.sequence, inactive_ranges)],
        )

    result = []
    roots = sorted(run_nodes.values(), key=lambda n: min(e.sequence for e in (*n.starts, *n.finishes)))
    for root in roots:
        starts, finishes = endpoints(root)
        if not starts and not finishes:
            continue

        run_members: list[_Node] = []
        collect_stack: list[_Node] = [root]
        seen_members: set[tuple[str, str]] = set()
        while collect_stack:
            raise_if_cancelled(cancel_event)
            current = collect_stack.pop()
            node_key = (current.family, current.operation_id)
            if node_key in seen_members:
                continue
            seen_members.add(node_key)
            run_members.append(current)
            if current.family == "retry":
                continue
            collect_stack.extend(
                child for child in children.get(current.operation_id, ()) if child.family != WORKFLOW_RUN_FAMILY
            )
            if current.family == "preparation":
                prep_starts, _ = endpoints(current)
                if (
                    len(prep_starts) == 1
                    and _payload_str(prep_starts[0].payload, "scope") == "tool_preamble"
                    and (target_id := _payload_str(prep_starts[0].payload, "target_operation_id")) is not None
                    and target_id not in facts.nodes.get("tool.operation", {})
                ):
                    collect_stack.extend(
                        child for child in children.get(target_id, ()) if child.family != WORKFLOW_RUN_FAMILY
                    )

        nodes_by_op: dict[str, list[_Node]] = defaultdict(list)
        prep_by_tool: dict[str, list[_Node]] = defaultdict(list)
        for member in run_members:
            nodes_by_op[member.operation_id].append(member)
            if member.family == "preparation":
                member_starts, _ = endpoints(member)
                if (
                    len(member_starts) == 1
                    and _payload_str(member_starts[0].payload, "scope") == "tool_preamble"
                    and (target_id := _payload_str(member_starts[0].payload, "target_operation_id")) is not None
                ):
                    prep_by_tool[target_id].append(member)

        def _structural_parent(
            node: _Node,
            parent_op_id: str | None,
            *,
            _nodes_by_op: dict[str, list[_Node]] = nodes_by_op,
        ) -> _Node | None:
            if parent_op_id is None:
                return None
            candidates = [c for c in _nodes_by_op.get(parent_op_id, ()) if c.family != "retry" and c is not node]
            return candidates[0] if len(candidates) == 1 else None

        def _timing_parent(
            node: _Node,
            start: _Endpoint,
            *,
            _root: _Node = root,
            _nodes_by_op: dict[str, list[_Node]] = nodes_by_op,
            _prep_by_tool: dict[str, list[_Node]] = prep_by_tool,
        ) -> tuple[_Node | None, str]:
            if node is _root:
                return None, "none"
            if node.family == "approval":
                generic_target = _payload_str(start.payload, "target_operation_id")
                target = generic_target or _payload_str(start.payload, "target_tool_operation_id")
                if generic_target is None and target is not None:
                    candidates = [
                        c for c in _nodes_by_op.get(target, ()) if c.family == "tool.operation" and c is not node
                    ]
                    return (candidates[0], "containment") if len(candidates) == 1 else (None, "missing")
                if target is not None:
                    candidates = [c for c in _nodes_by_op.get(target, ()) if c.family != "retry" and c is not node]
                    return (candidates[0], "containment") if len(candidates) == 1 else (None, "missing")
                p = _structural_parent(node, start.parent_operation_id)
                return (p, "containment") if p is not None else (None, "missing")
            if node.family == "hook.operation":
                hook_event = _payload_str(start.payload, "hook_event")
                exec_mode = _payload_str(start.payload, "execution_mode")
                ownership = classify_hook_ownership(hook_event, exec_mode)
                if ownership is HookOwnership.CONCURRENT:
                    p = _structural_parent(node, start.parent_operation_id) or _root
                    return p, "concurrent"
                target = _payload_str(start.payload, "target_operation_id")
                if ownership is HookOwnership.TOOL_PREAMBLE:
                    preambles = _prep_by_tool.get(target or "", ())
                    return (preambles[0], "containment") if len(preambles) == 1 else (None, "missing")
                if ownership in {
                    HookOwnership.TOOL_TAIL,
                    HookOwnership.APPROVAL,
                    HookOwnership.TURN_PREAMBLE,
                    HookOwnership.SUB_AGENT,
                    HookOwnership.COMPACTION,
                }:
                    families = _hook_target_families(hook_event)
                    candidates = [
                        c for c in _nodes_by_op.get(target or "", ()) if c.family in families and c is not node
                    ]
                    return (candidates[0], "containment") if len(candidates) == 1 else (None, "missing")
                if ownership in {
                    HookOwnership.WORKFLOW_ROOT,
                    HookOwnership.TURN_TAIL,
                    HookOwnership.SESSION_ROOT,
                    HookOwnership.PRE_TURN,
                }:
                    p = _structural_parent(node, start.parent_operation_id)
                    return (p, "containment") if p is not None else (None, "missing")
                if hook_event is None and exec_mode is None:
                    p = _structural_parent(node, start.parent_operation_id)
                    return (p, "containment") if p is not None else (None, "missing")
                return None, "missing"
            if node.family in {"preparation", "tool.operation"}:
                p = _structural_parent(node, start.parent_operation_id)
                if p is None:
                    return None, "missing"
                return (p, "causal") if p.family == "model.exchange" else (p, "containment")
            if node.family == "wait" and _payload_str(start.payload, "category") == WaitCategory.HOOK_CONFIRMATION:
                p = _structural_parent(node, start.parent_operation_id)
                if p is None:
                    return None, "missing"
                return (p, "causal") if p.family == "hook.operation" else (p, "containment")
            p = _structural_parent(node, start.parent_operation_id)
            return (p, "containment") if p is not None else (None, "missing")

        resolved_cache: dict[tuple[str, str], tuple[_TimelineProjection, _ParentBounds | None]] = {}
        in_progress: set[tuple[str, str]] = set()

        def _within_bounds(
            node_start: _Endpoint,
            node_end: _Endpoint,
            bounds: _ParentBounds,
            *,
            check_finish: bool,
        ) -> bool:
            if not (
                node_start.runtime_id == bounds.start.runtime_id
                and node_start.branch_id == bounds.start.branch_id
                and node_start.coverage_id == bounds.start.coverage_id
                and bounds.start.sequence <= node_start.sequence
                and bounds.start.monotonic_ns <= node_start.monotonic_ns
            ):
                return False
            if check_finish and bounds.finish is not None:
                return (
                    node_end.sequence <= bounds.finish.sequence and node_end.monotonic_ns <= bounds.finish.monotonic_ns
                )
            return True

        def _validate_parent_relation(
            node: _Node,
            node_start: _Endpoint,
            node_end: _Endpoint,
            *,
            _root: _Node = root,
            _in_progress: set[tuple[str, str]] = in_progress,
        ) -> bool:
            cur_node = node
            cur_start = node_start
            seen: set[tuple[str, str]] = {(node.family, node.operation_id)}
            skip_cycle_finish = False
            while cur_node is not _root:
                parent_node, mode = _timing_parent(cur_node, cur_start)
                if mode == "missing" or parent_node is None:
                    return False
                parent_key = (parent_node.family, parent_node.operation_id)
                if parent_key in seen or parent_key in _in_progress:
                    return False
                seen.add(parent_key)
                _, parent_bounds = resolve(parent_node)
                if parent_bounds is None:
                    return False
                if mode == "concurrent":
                    if not (
                        node_start.runtime_id == parent_bounds.start.runtime_id
                        and node_start.branch_id == parent_bounds.start.branch_id
                        and node_start.coverage_id == parent_bounds.start.coverage_id
                    ):
                        return False
                    if parent_node is _root:
                        root_bounds: _ParentBounds | None = parent_bounds
                    else:
                        root_key = (_root.family, _root.operation_id)
                        if root_key in _in_progress:
                            return False
                        _, root_bounds = resolve(_root)
                    return root_bounds is not None and _within_bounds(
                        node_start, node_end, root_bounds, check_finish=False
                    )
                if mode == "causal":
                    if not _within_bounds(node_start, node_end, parent_bounds, check_finish=False):
                        return False
                    if parent_bounds.finish is not None:
                        contained = (
                            node_end.sequence <= parent_bounds.finish.sequence
                            and node_end.monotonic_ns <= parent_bounds.finish.monotonic_ns
                        )
                        after_finish = (
                            parent_bounds.finish.sequence <= cur_start.sequence
                            and parent_bounds.finish.monotonic_ns <= cur_start.monotonic_ns
                        )
                        if not (contained or after_finish):
                            return False
                        if contained:
                            return True
                    if parent_node.family == "model.exchange":
                        skip_cycle_finish = True
                    cur_node = parent_node
                    cur_start = parent_bounds.start
                    continue
                if skip_cycle_finish and parent_node.family == "model.cycle":
                    if not _within_bounds(node_start, node_end, parent_bounds, check_finish=False):
                        return False
                    skip_cycle_finish = False
                    cur_node = parent_node
                    cur_start = parent_bounds.start
                    continue
                skip_cycle_finish = False
                if not _within_bounds(node_start, node_end, parent_bounds, check_finish=True):
                    return False
                if parent_bounds.finish is not None:
                    return True
                cur_node = parent_node
                cur_start = parent_bounds.start
            return True

        def resolve(
            node: _Node,
            *,
            _cache: dict[tuple[str, str], tuple[_TimelineProjection, _ParentBounds | None]] = resolved_cache,
            _in_progress: set[tuple[str, str]] = in_progress,
        ) -> tuple[_TimelineProjection, _ParentBounds | None]:
            node_key = (node.family, node.operation_id)
            if node_key in _cache:
                return _cache[node_key]
            _in_progress.add(node_key)
            try:
                node_starts, node_finishes = endpoints(node)
                anchor = (node_starts or node_finishes or list(node.starts) or list(node.finishes))[0]
                reason, code = integrity_reason, TimelineDiagnosticCode.INVALID_ENDPOINTS
                open_bounds: _ParentBounds | None = None
                if not node_starts:
                    reason, code = "Missing lifecycle start", TimelineDiagnosticCode.MISSING_START
                elif not node_finishes:
                    reason, code = "Missing lifecycle terminal", TimelineDiagnosticCode.MISSING_TERMINAL
                    if len(node_starts) == 1:
                        start = node_starts[0]
                        if (
                            integrity_reason is None
                            and _endpoint_in_coverage_runtime(facts, start, inactive_ranges)
                            and _validate_parent_relation(node, start, start)
                        ):
                            open_bounds = _ParentBounds(start=start, finish=None)
                elif len(node_starts) != 1 or len(node_finishes) != 1:
                    reason, code = "Ambiguous lifecycle endpoints", TimelineDiagnosticCode.NONUNIQUE_LIFECYCLE
                else:
                    start, finish = node_starts[0], node_finishes[0]
                    valid = (
                        start.scope == finish.scope
                        and start.parent_operation_id == finish.parent_operation_id
                        and start.sequence < finish.sequence
                        and start.monotonic_ns <= finish.monotonic_ns
                        and finish.monotonic_measurement
                        and _endpoint_in_coverage_runtime(facts, start, inactive_ranges)
                        and _endpoint_in_coverage_runtime(facts, finish, inactive_ranges)
                        and _validate_parent_relation(node, start, finish)
                    )
                    if valid and reason is None:
                        resolved = _ResolvedNode(
                            f"{node.family}:{node.operation_id}", node.family, node.operation_id, start, finish
                        )
                        outcome: tuple[_TimelineProjection, _ParentBounds | None] = (
                            _resolved_timeline_operation(resolved),
                            _ParentBounds(start=start, finish=finish),
                        )
                        _cache[node_key] = outcome
                        return outcome
                    reason = reason or "Lifecycle has invalid timing, coverage or parent containment"
                outcome = (
                    _TimelineProjection(
                        operation_id=node.operation_id,
                        parent_operation_id=anchor.parent_operation_id,
                        start_sequence=anchor.sequence,
                        family=node.family,
                        start_ns=None,
                        end_ns=None,
                        precision=Precision.UNRESOLVED,
                        reason=reason,
                        diagnostic_code=code,
                        identity=_timeline_identity(node.family, anchor),
                        hook_id=None,
                    ),
                    open_bounds,
                )
                _cache[node_key] = outcome
                return outcome
            finally:
                _in_progress.discard(node_key)

        rows = [resolve(member)[0] for member in run_members]
        operations = _materialize_timeline(rows)
        root_row = next(
            row for row in operations if row.family == WORKFLOW_RUN_FAMILY and row.operation_id == root.operation_id
        )
        anchor = (starts or finishes)[0]
        result.append(
            WorkflowRunAnalysis(
                run_id=root.operation_id,
                workflow_id=_payload_str(anchor.payload, "workflow") or "",
                runtime_id=anchor.runtime_id,
                outcome=_payload_str(finishes[0].payload, "outcome") if len(finishes) == 1 else None,
                elapsed_ns=Metric(root_row.duration_ns, root_row.precision, root_row.reason),
                operations=operations,
            )
        )
    return tuple(result)


def include_workflow_overview(
    overview: TrajectoryOverview, runs: tuple[WorkflowRunAnalysis, ...]
) -> TrajectoryOverview:
    metrics = [overview.elapsed_ns, *(run.elapsed_ns for run in runs)]
    elapsed = (
        Metric(sum(m.value for m in metrics if m.value is not None), Precision.EXACT)
        if all(m.precision is Precision.EXACT and m.value is not None for m in metrics)
        else Metric(None, Precision.UNRESOLVED, "One or more execution lifecycles are unresolved")
    )
    missing = Metric(None, Precision.MISSING, "Workflow scheduling and usage aggregates are not supported yet")
    return replace(
        overview,
        elapsed_ns=elapsed,
        compute_cp_ns=missing,
        response_cp_ns=missing,
        exclusive_work_ns=missing,
        parallelism=missing,
        overlap_gain_ns=missing,
        usage_tokens=missing,
        wall_time_ns=dict.fromkeys(overview.wall_time_ns, missing),
        utilization=dict.fromkeys(overview.utilization, missing),
    )
