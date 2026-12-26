# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Bind preconditions to current references and evaluate postconditions on the same target."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import replace

from .protocol import (
    ActionOutcome,
    ComputerError,
    DesktopState,
    Expectation,
    Guard,
    NormalizedStep,
    UiElement,
    normalize_window_id,
)


def validate_expectations(checks: Sequence[Expectation]) -> None:
    if len(checks) > 8:
        raise ComputerError("bad_request", "At most eight checks per list.")
    for check in checks:
        if isinstance(check, dict) and "ref" in check and "new_text" in check:
            raise ComputerError("bad_request", "Fresh text checks need role=text and new_text only. Remove ref.")
        if (
            not isinstance(check, dict)
            or check.keys() - {"role", "name", "value", "checked", "new_text", "ref"}
            or not check.get("role")
            or ("ref" in check and not check["ref"])
            or sum(key in check for key in ("value", "checked", "new_text")) != 1
            or any(not isinstance(value, bool if key == "checked" else str) for key, value in check.items())
            or ("new_text" in check and (check["role"] != "text" or not check["new_text"].strip()))
        ):
            raise ComputerError(
                "bad_request", "Each expectation requires role and exactly one of value, checked or new_text."
            )


def select_controls(check: Expectation, state: DesktopState, *, after: bool = False) -> list[UiElement]:
    return [
        el
        for el in state.elements
        if el.role == check["role"]
        and ("name" not in check or el.name == check["name"])
        and ("ref" not in check or (el.source_ref if after else el.ref) == check["ref"])
    ]


def complete_target(state: DesktopState) -> bool:
    """A partial or locally cached sample cannot establish uniqueness or absence."""
    return bool(
        state.target_window_id
        and state.permission_ok
        and state.elements
        and not state.truncated_elements
        and not state.observation_notes
        and not state.local_refresh
        and not state.refresh.startswith("local:")
    )


def label_present(state: DesktopState, name: str) -> bool:
    return any(el.role == "text" and el.name == name for el in state.elements)


def _has_visible_bounds(el: UiElement) -> bool:
    return el.bounds is not None and el.bounds.width > 0 and el.bounds.height > 0


def _check(check: Expectation, before: DesktopState, after: DesktopState) -> str:
    candidates = select_controls(check, after, after=True)
    if "new_text" in check:
        candidates = [el for el in candidates if _has_visible_bounds(el) and check["new_text"] in el.name]
    if len(candidates) != 1:
        return "ambiguous" if candidates else "missing"
    (el,) = candidates
    if "new_text" in check:
        return "unchanged" if label_present(before, el.name) else "verified"
    return _field_status(check, el)


def _field_status(check: Expectation, el: UiElement) -> str:
    if "password" in el.states:
        return "unavailable"
    if "checked" in check:
        if not {"checked=true", "checked=false"}.intersection(el.states):
            return "unavailable"
        ok = f"checked={str(check['checked']).lower()}" in el.states
    else:
        if "value" not in el.patterns or (not el.value and "value_empty" not in el.states):
            return "unavailable"
        ok = el.value == check["value"]
    return "verified" if ok else "mismatch"


def verify_outcome(checks: Sequence[Expectation], before: DesktopState | None, outcome: ActionOutcome) -> ActionOutcome:
    after = outcome.state
    if not checks:
        return outcome
    if (
        before is None
        or not before.target_window_id
        or normalize_window_id(before.target_window_id) != normalize_window_id(after.target_window_id)
        or not outcome.batch_complete
        or outcome.warning
        or not complete_target(before)
        or not complete_target(after)
    ):
        return replace(outcome, checks=("unavailable",) * len(checks))
    return replace(outcome, checks=tuple(_check(c, before, after) for c in checks))


def bind_guards(
    steps: tuple[NormalizedStep, ...],
    require: Sequence[Expectation],
    state: DesktopState | None,
    protected: frozenset[str],
    required: frozenset[str] = frozenset(),
    *,
    named: bool = False,
) -> tuple[NormalizedStep, ...]:
    """Resolve selectors once, under the owner lock. The helper reads live values before dispatch."""
    if (
        not named
        and not require
        and not (protected and any(s.op in {"click", "double_click", "right_click"} for s in steps))
    ):
        return steps
    if (
        len(steps) != 1
        or steps[0].op != "click"
        or not steps[0].ref
        or not state
        or not state.view_id
        or not complete_target(state)
    ):
        raise ComputerError("blocked", "Use a single ref click with a complete observed view for protected actions.")
    step = steps[0]
    target = next((e for e in state.elements if e.ref == step.ref), None)
    if (
        not target
        or not target.name
        or normalize_window_id(target.window_id) != normalize_window_id(state.target_window_id)
    ):
        raise ComputerError("stale_ref", "Expected a named action in the current target.")
    if target.name.strip().lower() in protected:
        supplied = {f"{c['role']}.{kind}" for c in require for kind in ("value", "checked") if kind in c}
        if not supplied or not required.issubset(supplied):
            raise ComputerError(
                "blocked",
                "Protected action requires live form checks. Pass require and view_id. Required: "
                + ", ".join(sorted(required) or ["value or checked"]),
            )
    if require and (step.view_id != state.view_id or "invoke" not in target.patterns):
        raise ComputerError("blocked", "Live checks require current view_id and an Invoke control.")
    guards = []
    for check in require:
        matches = select_controls(check, state)
        if (
            "new_text" in check
            or len(matches) != 1
            or normalize_window_id(matches[0].window_id) != normalize_window_id(target.window_id)
            or _field_status(check, matches[0]) != "verified"
            or matches[0].ref == target.ref
        ):
            raise ComputerError(
                "blocked", "Precondition missing, ambiguous or unsatisfied. Inspect the target before continuing."
            )
        if any(g.reference == matches[0].ref for g in guards):
            raise ComputerError("blocked", "Duplicate precondition target.")
        guards.append(Guard(matches[0].ref, check.get("value"), check.get("checked"), check.get("name")))
    return (replace(step, guards=tuple(guards), expected_name=target.name),)
