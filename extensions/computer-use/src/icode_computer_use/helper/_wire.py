# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Wire JSON codec for ``icode-cua-helper`` JSONL RPC payloads and bounded screenshot decoding."""

from __future__ import annotations

import base64
import binascii
from collections.abc import Mapping
from typing import Any, cast

from ..protocol import (
    Bounds,
    ComputerError,
    DesktopState,
    DisplayInfo,
    ErrorCode,
    NormalizedStep,
    ScreenshotOutcome,
    StepOp,
    StepReport,
    StepStatus,
    UiElement,
    WindowInfo,
)

MAX_SCREENSHOT_BYTES = 24 * 1024 * 1024  # 24 MiB decoded PNG ceiling

VALID_ERROR_CODES: frozenset[str] = frozenset(
    {
        "bad_request",
        "not_found",
        "stale_ref",
        "occluded",
        "elevated_target",
        "human_takeover",
        "permission_denied",
        "blocked",
        "lease_busy",
        "timeout",
        "unavailable",
    }
)
VALID_STOP_REASONS: frozenset[str] = frozenset(
    {"", "human_takeover", "elevated_target", "occluded", "app_changed", "dialog_opened", "step_failed"}
)
VALID_STEP_STATUSES: frozenset[str] = frozenset({"ok", "stopped", "uncertain", "error"})


def parse_bounds(raw: Any) -> Bounds | None:
    if not isinstance(raw, Mapping):
        return None
    return Bounds(
        x=int(raw.get("x", 0)),
        y=int(raw.get("y", 0)),
        width=int(raw.get("width", 0)),
        height=int(raw.get("height", 0)),
    )


def parse_window(raw: Mapping[str, Any]) -> WindowInfo:
    return WindowInfo(
        window_id=str(raw.get("window_id", "")),
        app_id=str(raw.get("app_id", "")),
        pid=int(raw.get("pid", 0)),
        title=str(raw.get("title", "")),
        process_name=str(raw.get("process_name", "")),
        process_create_time=int(raw.get("process_create_time", 0)),
        bounds=parse_bounds(raw.get("bounds")),
        is_active=bool(raw.get("is_active", False)),
        is_minimized=bool(raw.get("is_minimized", False)),
        is_elevated=bool(raw.get("is_elevated", False)),
    )


def parse_element(raw: Mapping[str, Any]) -> UiElement:
    return UiElement(
        ref=str(raw.get("ref", "")),
        role=str(raw.get("role", "")),
        name=str(raw.get("name", "")),
        value=str(raw.get("value", "")),
        states=tuple(str(s) for s in raw.get("states", ()) if s),
        bounds=parse_bounds(raw.get("bounds")),
        window_id=str(raw.get("window_id", "")),
        changed=bool(raw.get("changed", False)),
        patterns=tuple(str(p) for p in raw.get("patterns", ()) if p),
    )


def parse_state(raw: Any) -> DesktopState:
    if not isinstance(raw, Mapping):
        return DesktopState()
    disp_raw = raw.get("display")
    display = (
        DisplayInfo(
            width=int(disp_raw.get("width", 0)),
            height=int(disp_raw.get("height", 0)),
            scale_factor=float(disp_raw.get("scale_factor", 1.0)),
            virtual_left=int(disp_raw.get("virtual_left", 0)),
            virtual_top=int(disp_raw.get("virtual_top", 0)),
            virtual_width=int(disp_raw.get("virtual_width", 0)),
            virtual_height=int(disp_raw.get("virtual_height", 0)),
        )
        if isinstance(disp_raw, Mapping)
        else DisplayInfo(0, 0)
    )
    active_raw = raw.get("active_window")
    active = parse_window(active_raw) if isinstance(active_raw, Mapping) else None
    windows = tuple(parse_window(w) for w in raw.get("windows", ()) if isinstance(w, Mapping))
    elements = tuple(parse_element(e) for e in raw.get("elements", ()) if isinstance(e, Mapping))
    notes = tuple(str(n) for n in raw.get("observation_notes", ()) if n)
    return DesktopState(
        platform=str(raw.get("platform", "")),
        display=display,
        active_window=active,
        windows=windows,
        elements=elements,
        truncated_elements=int(raw.get("truncated_elements", 0)),
        observation_notes=notes,
        permission_ok=bool(raw.get("permission_ok", True)),
        permission_hint=str(raw.get("permission_hint", "")),
    )


def parse_step_report(raw: Mapping[str, Any], default_op: StepOp) -> StepReport:
    status_raw = str(raw.get("status", "error"))
    status: StepStatus = cast(StepStatus, status_raw if status_raw in VALID_STEP_STATUSES else "error")
    err_raw = str(raw.get("error_code", ""))
    error_code: ErrorCode | Any = cast(ErrorCode, err_raw) if err_raw in VALID_ERROR_CODES else ""
    return StepReport(
        index=int(raw.get("index", 0)),
        op=cast(StepOp, str(raw.get("op") or default_op)),
        status=status,
        target=str(raw.get("target", "")),
        detail=str(raw.get("detail", "")),
        error_code=error_code,
    )


def serialize_step(step: NormalizedStep) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "op": step.op,
        "direction": step.direction,
        "amount": step.amount,
        "clear": step.clear,
        "timeout_ms": step.timeout_ms,
    }
    if step.ref:
        payload["ref"] = step.ref
    if step.x is not None and step.y is not None:
        payload["x"] = step.x
        payload["y"] = step.y
    if step.to_x is not None and step.to_y is not None:
        payload["to_x"] = step.to_x
        payload["to_y"] = step.to_y
    if step.text:
        payload["text"] = step.text
    if step.key:
        payload["key"] = step.key
    if step.app_id:
        payload["app_id"] = step.app_id
    if step.window_id:
        payload["window_id"] = step.window_id
    return payload


def decode_screenshot_sync(shot_raw: Mapping[str, Any]) -> ScreenshotOutcome:
    b64 = str(shot_raw["data_base64"])
    # Base64 expands 3 bytes -> 4 chars.
    if len(b64) > (MAX_SCREENSHOT_BYTES * 4 // 3) + 16:
        raise ComputerError("unavailable", "Helper screenshot payload exceeded maximum allowed size.")
    try:
        raw_bytes = base64.b64decode(b64, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ComputerError("unavailable", f"Helper returned invalid screenshot base64: {exc}") from exc
    if len(raw_bytes) > MAX_SCREENSHOT_BYTES:
        raise ComputerError("unavailable", "Decoded helper screenshot exceeded maximum allowed size.")
    return ScreenshotOutcome(
        data=raw_bytes,
        mime_type=str(shot_raw.get("mime_type", "image/png")),
        width=int(shot_raw.get("width", 0)),
        height=int(shot_raw.get("height", 0)),
        scale_factor=float(shot_raw.get("scale_factor", 1.0)),
        origin_x=int(shot_raw.get("origin_x", 0)),
        origin_y=int(shot_raw.get("origin_y", 0)),
    )
