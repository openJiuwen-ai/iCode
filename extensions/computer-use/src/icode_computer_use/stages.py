# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Compile checked UIA continuations into one bounded native batch under the owner lock."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass

from .policy import ComputerConfig
from .protocol import MAX_BATCH_STEPS, ComputerError, DesktopState, Expectation, NormalizedStep
from .verification import bind_guards, complete_target, label_present, select_controls


@dataclass(frozen=True, slots=True)
class ActionPlan:
    steps: tuple[NormalizedStep, ...]
    checks: Sequence[Expectation]
    track_refs: tuple[str, ...] = ()


def _matches_write(step: NormalizedStep, check: Expectation) -> bool:
    if step.op == "type":
        return step.clear and "value" in check and step.text == check["value"]
    return step.op == "set_checked" and "checked" in check and step.checked == check["checked"]


def _write_checks(writes: Sequence[NormalizedStep], state: DesktopState) -> list[Expectation]:
    """Derive exact postconditions only for explicit deterministic assignments."""
    roles = {el.ref: el.role for el in state.elements}
    checks: list[Expectation] = []
    for step in writes:
        check: Expectation = {"role": step.new_role or roles.get(step.ref, "")}
        if not step.new_role:
            check["ref"] = step.ref
        elif step.new_name:
            check["name"] = step.new_name
        if step.op == "type":
            check["value"] = step.text
        elif step.checked is not None:
            check["checked"] = step.checked
        else:
            raise ComputerError("blocked", "A field assignment must have a definite value.")
        checks.append(check)
    return checks


def prepare_actions(
    steps: tuple[NormalizedStep, ...],
    state: DesktopState | None,
    config: ComputerConfig,
    require: Sequence[Expectation],
    expect: Sequence[Expectation],
    checkpoint: str,
) -> ActionPlan:
    """Never upgrade a stale ref by guessing a corresponding name or ordinal."""
    if any(step.new_role for step in steps) and not checkpoint:
        raise ComputerError("blocked", "New fields are only available after a checkpoint.")
    if not checkpoint and not any("ref" in c for c in expect):
        return ActionPlan(bind_guards(steps, require, state, config.guarded_actions, config.required_checks), expect)
    if (
        not state
        or not state.view_id
        or not complete_target(state)
        or any(s.ref and s.view_id != state.view_id for s in steps)
    ):
        raise ComputerError("blocked", "A complete current view and view_id are required.")
    writes: tuple[NormalizedStep, ...] = ()
    if checkpoint:
        if (
            require
            or not 1 <= len(steps) < MAX_BATCH_STEPS
            or steps[0].op != "click"
            or not steps[0].ref
            or not checkpoint.strip()
            or len(checkpoint) > 256
            or label_present(state, checkpoint)
        ):
            raise ComputerError(
                "blocked",
                "Use one unprotected click and a fresh exact status. Field writes are optional. Submit separately.",
            )
        head = bind_guards(steps[:1], (), state, config.guarded_actions, config.required_checks, named=True)
        probe = NormalizedStep(
            "wait_text", text=checkpoint, match_role="text", window_id=state.target_window_id, checkpoint=True
        )
        writes = steps[1:]
        if any(s.op not in {"type", "set_checked"} or not s.ref for s in writes):
            raise ComputerError("blocked", "Only UIA field writes may follow a checkpoint.")
        if writes and not expect:
            expect = _write_checks(writes, state)
        steps = (*head, probe, *writes)
    else:
        steps = bind_guards(steps, require, state, config.guarded_actions, config.required_checks)
    return _bind_fields(steps, state, expect, staged=bool(writes))


def _bind_fields(
    steps: tuple[NormalizedStep, ...], state: DesktopState, expect: Sequence[Expectation], *, staged: bool
) -> ActionPlan:
    fields = {s.ref: s for s in steps if s.op in {"type", "set_checked"} and s.ref}
    pending = [s for s in fields.values() if s.new_role]
    pinned: list[str] = []
    tracked: list[str] = []
    checks: list[Expectation] = []
    for c in expect:
        if "ref" not in c and (not staged or "new_text" in c):
            checks.append(c)
            continue
        matches = select_controls(c, state)
        deferred = [
            s for s in pending if s.new_role == c["role"] and s.new_name == c.get("name", "") and "ref" not in c
        ]
        if deferred:
            step = deferred[0]
            if matches or len(deferred) != 1 or step.ref in pinned or not _matches_write(step, c):
                raise ComputerError(
                    "blocked",
                    "Use a unique absent field selector and matching expectation. Use refs for existing controls.",
                )
            pinned.append(step.ref)
            checks.append({**c, "ref": step.ref})
            continue
        if len(matches) != 1 or matches[0].window_id != state.target_window_id or "password" in matches[0].states:
            raise ComputerError("blocked", "Expected one available field. Use role and the original ref.")
        el = matches[0]
        step = fields.get(el.ref)
        if el.ref in pinned:
            raise ComputerError("blocked", "Duplicate field check.")
        if staged and (not step or not _matches_write(step, c)):
            raise ComputerError(
                "blocked", "Each checkpoint check must match a distinct write. Use clear=true for typing."
            )
        if ("value" if "value" in c else "toggle") not in el.patterns:
            raise ComputerError("blocked", "Expected a value or toggle control.")
        pinned.append(el.ref)
        tracked.append(el.ref)
        checks.append({**c, "ref": el.ref})
    if staged and len(pinned) != len(steps) - 2:
        raise ComputerError("blocked", "Every continuation field needs one matching expectation.")
    return ActionPlan(steps, checks, tuple(tracked))
