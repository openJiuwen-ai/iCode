# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Compile checked UIA continuations into one bounded native batch under the owner lock."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, replace

from .policy import ComputerConfig
from .protocol import (
    MAX_BATCH_STEPS,
    ComputerError,
    DesktopState,
    Expectation,
    Frame,
    NormalizedStep,
    UiElement,
    WindowInfo,
    normalize_ref,
    normalize_window_id,
)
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


def _screen_point(frame: Frame, x: float, y: float) -> tuple[int, int]:
    b = frame.bounds
    if not (0 <= x < b.width and 0 <= y < b.height) or frame.zoom not in {1, 2}:
        raise ComputerError("bad_request", "Point outside this image. Use pixel coordinates in the saved image.")
    return b.x + int(x) // frame.zoom, b.y + int(y) // frame.zoom


def _bind_input(step: NormalizedStep, state: DesktopState | None, frame_id: str) -> NormalizedStep:
    if not step.global_input:
        return step
    if not state or not state.target_window_id:
        raise ComputerError("blocked", "Focus the intended window and observe it by window_id before system input.")
    if step.window_id and normalize_window_id(step.window_id) != normalize_window_id(state.target_window_id):
        raise ComputerError("stale_ref", "Different window. Observe the intended window again.")
    if not state.active_window or normalize_window_id(state.active_window.window_id) != normalize_window_id(
        state.target_window_id
    ):
        raise ComputerError("blocked", "Target not in foreground. Use computer_app focus then observe it again.")
    step = replace(step, window_id=state.target_window_id)
    if frame_id:
        frame = state.frame
        if not frame or frame.id != frame_id:
            raise ComputerError("stale_ref", "Image expired. Observe the target again and use its new frame_id.")
        if step.x is not None and step.y is not None:
            x, y = _screen_point(frame, step.x, step.y)
            step = replace(step, x=x, y=y)
        if step.to_x is not None and step.to_y is not None:
            x, y = _screen_point(frame, step.to_x, step.to_y)
            step = replace(step, to_x=x, to_y=y)
    return step


def _canonical_checks(checks: Sequence[Expectation]) -> list[Expectation]:
    normalized = []
    for check in checks:
        item = check.copy()
        if "ref" in item:
            item["ref"] = normalize_ref(item["ref"])
            if not item["ref"]:
                raise ComputerError("bad_request", "Empty control reference.")
        normalized.append(item)
    return normalized


def _matches_window_app(app_id: str, window: WindowInfo) -> bool:
    if "/" in app_id or "\\" in app_id:
        return False
    token = app_id.strip().lower()
    if not token:
        return False
    return token in {raw.strip().lower() for raw in (window.app_id, window.process_name) if raw.strip()}


def _targets_other_window(step: NormalizedStep, state: DesktopState) -> bool:
    target_id = normalize_window_id(state.target_window_id)
    if step.window_id and normalize_window_id(step.window_id) != target_id:
        return True
    if step.app_id:
        target_win = next(
            (w for w in state.windows if normalize_window_id(w.window_id) == target_id),
            state.active_window
            if state.active_window and normalize_window_id(state.active_window.window_id) == target_id
            else None,
        )
        if target_win is None or not _matches_window_app(step.app_id, target_win):
            return True
        if (
            step.op in {"wait_text", "focus"}
            and not step.ref
            and not step.window_id
            and any(
                normalize_window_id(w.window_id) != target_id and _matches_window_app(step.app_id, w)
                for w in state.windows
            )
        ):
            return True
    return False


def _ensure_field_readable(check: Expectation, el: UiElement) -> None:
    if "password" in el.states:
        raise ComputerError("blocked", "Password fields cannot be verified by postcondition checks.")
    if ("value" in check and "value" not in el.patterns) or ("checked" in check and "toggle" not in el.patterns):
        raise ComputerError("blocked", "Expected a value or toggle control.")


def _ensure_check_verifiable(check: Expectation, state: DesktopState) -> None:
    if "new_text" in check or "ref" in check:
        return
    matches = select_controls(check, state)
    if len(matches) == 1:
        _ensure_field_readable(check, matches[0])


def prepare_actions(
    steps: tuple[NormalizedStep, ...],
    state: DesktopState | None,
    config: ComputerConfig,
    require: Sequence[Expectation],
    expect: Sequence[Expectation],
    checkpoint: str,
    frame_id: str = "",
    *,
    view_id: str = "",
) -> ActionPlan:
    """Never upgrade a stale ref by guessing a corresponding name or ordinal."""
    require, expect = _canonical_checks(require), _canonical_checks(expect)
    if expect and (state is None or not complete_target(state)):
        raise ComputerError("blocked", "Postconditions require a complete initial view. Observe the target again.")
    if (
        (expect or checkpoint)
        and state is not None
        and complete_target(state)
        and any(_targets_other_window(s, state) for s in steps)
    ):
        raise ComputerError(
            "blocked",
            "Postconditions require a baseline for the target window. Observe that window first, or remove expect for a cross-window wait.",
        )
    if frame_id and (not any(s.global_input for s in steps) or any(s.ref or s.op == "focus" for s in steps)):
        raise ComputerError("bad_request", "Use frame_id with system input only. Focus and ref actions are separate.")
    if any(s.needs_keyboard_frame for s in steps):
        if len(steps) != 1 or not frame_id:
            raise ComputerError(
                "blocked",
                "Check the target and field in a fresh window screenshot. Send one keyboard step with frame_id. "
                "Get a new screenshot. Check the draft and recipient before a separate Enter with the new frame_id.",
            )
        if steps[0].op == "type" and any(c in steps[0].text for c in "\r\n"):
            raise ComputerError(
                "blocked", "Use a value ref for multiline text. Send Enter separately after inspection."
            )
    if sum(s.global_input and s.op in {"click", "double_click", "right_click", "drag", "scroll"} for s in steps) > 1:
        raise ComputerError("blocked", "Use one pointer action per frame. Inspect its screenshot before the next.")
    steps = tuple(_bind_input(s, state, frame_id) for s in steps)
    if any(step.new_role for step in steps) and not checkpoint:
        raise ComputerError("blocked", "New fields are only available after a checkpoint.")
    if not checkpoint and not any("ref" in c for c in expect):
        if state is not None:
            for check in expect:
                _ensure_check_verifiable(check, state)
        return ActionPlan(bind_guards(steps, require, state, config.guarded_actions, config.required_checks), expect)
    effective_view_id = view_id or next((s.view_id for s in steps if s.view_id), "")
    if (
        not state
        or not state.view_id
        or not complete_target(state)
        or effective_view_id != state.view_id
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
            _ensure_check_verifiable(c, state)
            checks.append(c)
            continue
        matches = select_controls(c, state)
        deferred = [
            s
            for s in pending
            if s.new_role == c["role"]
            and ((s.new_name == c.get("name")) if s.new_name else ("name" not in c))
            and "ref" not in c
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
        if len(matches) != 1 or normalize_window_id(matches[0].window_id) != normalize_window_id(
            state.target_window_id
        ):
            raise ComputerError("blocked", "Expected one available field. Use role and the original ref.")
        el = matches[0]
        _ensure_field_readable(c, el)
        step = fields.get(el.ref)
        if el.ref in pinned:
            raise ComputerError("blocked", "Duplicate field check.")
        if staged and (not step or not _matches_write(step, c)):
            raise ComputerError(
                "blocked", "Each checkpoint check must match a distinct write. Use clear=true for typing."
            )
        pinned.append(el.ref)
        tracked.append(el.ref)
        checks.append({**c, "ref": el.ref})
    if staged and len(pinned) != len(steps) - 2:
        raise ComputerError("blocked", "Every continuation field needs one matching expectation.")
    return ActionPlan(steps, checks, tuple(tracked))
