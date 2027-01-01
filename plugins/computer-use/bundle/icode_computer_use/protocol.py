# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Pure Computer-Use Port types, ``ComputerDriver`` protocol, and strict input validation (zero chrys/OS imports)."""

from __future__ import annotations

import math
import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, replace
from typing import Literal, Protocol, Required, TypedDict, TypeGuard, get_args

ErrorCode = Literal[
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
]
ObserveMode = Literal["screenshot", "ui_tree", "both"]
AppAction = Literal["open", "focus", "close", "minimize", "maximize", "restore"]
ClipboardAction = Literal["read", "write"]
WaitUntil = Literal["delay", "window", "text"]
StepOp = Literal[
    "click",
    "double_click",
    "right_click",
    "move",
    "drag",
    "scroll",
    "type",
    "key",
    "press",
    "hotkey",
    "wait",
    "wait_text",
    "set_checked",
    "focus",
]
ScrollDirection = Literal["up", "down", "left", "right"]
StopReason = Literal["", "human_takeover", "elevated_target", "occluded", "app_changed", "dialog_opened", "step_failed"]
StepStatus = Literal["ok", "stopped", "uncertain", "error"]

MAX_BATCH_STEPS = 8
DEFAULT_VIEW_CHARS = 5500
DEFAULT_MAX_ELEMENTS = 150
DEFAULT_MAX_DEPTH = 14
MAX_MAX_DEPTH = 24
DEFAULT_WAIT_TIMEOUT_MS = 5000
MAX_WAIT_TIMEOUT_MS = 15000
MAX_TYPE_CHARS = 4000
MAX_CLIPBOARD_CHARS = 32000

_REF_RE = re.compile(r"^@?e?(\d+)$", re.IGNORECASE)
_KEY_TOKEN_RE = re.compile(r"^[A-Za-z0-9_+.-]{1,48}$")


class Expectation(TypedDict, total=False):
    ref: str
    role: Required[str]
    name: str
    value: str
    checked: bool
    new_text: str


class ActionStep(TypedDict, total=False):
    """Pure scalar action step (0 ``anyOf``) for ``computer_act`` micro-batches."""

    op: Required[StepOp]
    new_role: str
    new_name: str
    ref: str
    x: float
    y: float
    to_x: float
    to_y: float
    text: str
    key: str
    direction: ScrollDirection
    amount: int
    clear: bool
    checked: bool
    view_id: str
    match_role: str
    app_id: str
    window_id: str
    timeout_ms: int


class ComputerError(Exception):
    """Expected, typed failure surfaced to the model as ``ToolError(message, code=code)``."""

    def __init__(self, code: ErrorCode, message: str, *, cleanup_warning: str = "") -> None:
        super().__init__(message)
        self.code: ErrorCode = code
        self.message: str = message
        self.cleanup_warning: str = cleanup_warning


@dataclass(frozen=True, slots=True)
class Bounds:
    x: int
    y: int
    width: int
    height: int


@dataclass(frozen=True, slots=True)
class DisplayInfo:
    width: int
    height: int
    scale_factor: float = 1.0
    virtual_left: int = 0
    virtual_top: int = 0
    virtual_width: int = 0
    virtual_height: int = 0


@dataclass(frozen=True, slots=True)
class WindowInfo:
    window_id: str
    app_id: str
    pid: int
    title: str
    process_name: str = ""
    process_create_time: int = 0
    bounds: Bounds | None = None
    is_active: bool = False
    is_minimized: bool = False
    is_elevated: bool = False


@dataclass(frozen=True, slots=True)
class UiElement:
    ref: str
    role: str
    name: str
    value: str = ""
    states: tuple[str, ...] = ()
    bounds: Bounds | None = None
    window_id: str = ""
    changed: bool = False
    patterns: tuple[str, ...] = ()
    source_ref: str = ""


@dataclass(frozen=True, slots=True)
class Frame:
    id: str
    bounds: Bounds  # physical screen origin and image dimensions in pixels
    zoom: int


@dataclass(frozen=True, slots=True)
class DesktopState:
    platform: str = ""
    display: DisplayInfo = DisplayInfo(0, 0)
    active_window: WindowInfo | None = None
    windows: tuple[WindowInfo, ...] = ()
    elements: tuple[UiElement, ...] = ()
    truncated_elements: int = 0
    observation_notes: tuple[str, ...] = ()
    permission_ok: bool = True
    permission_hint: str = ""
    target_window_id: str = ""
    view_id: str = ""
    input_mode: str = ""
    capabilities: tuple[str, ...] = ()
    refresh: str = ""
    local_refresh: bool = False
    guarded_actions: frozenset[str] = frozenset()
    required_checks: frozenset[str] = frozenset()
    delta_from: str = ""
    reused: int = 0
    frame: Frame | None = None


@dataclass(frozen=True, slots=True)
class ScreenshotOutcome:
    data: bytes
    mime_type: str = "image/png"
    width: int = 0
    height: int = 0
    scale_factor: float = 1.0
    origin_x: int = 0
    origin_y: int = 0
    zoom: int = 1


@dataclass(frozen=True, slots=True)
class ObserveRequest:
    mode: ObserveMode = "both"
    app_id: str = ""
    window_id: str = ""
    max_depth: int = DEFAULT_MAX_DEPTH
    max_elements: int = DEFAULT_MAX_ELEMENTS
    max_chars: int = DEFAULT_VIEW_CHARS
    region: Bounds | None = None
    follow_up: bool = False  # Internal continuation of an action, never a public observe argument.


@dataclass(frozen=True, slots=True)
class ObserveOutcome:
    state: DesktopState
    mode: ObserveMode = "both"
    screenshot: ScreenshotOutcome | None = None
    max_chars: int = DEFAULT_VIEW_CHARS
    cleanup_warning: str = ""


@dataclass(frozen=True, slots=True)
class Guard:
    reference: str
    value: str | None = None
    checked: bool | None = None
    name: str | None = None


@dataclass(frozen=True, slots=True)
class NormalizedStep:
    op: StepOp
    ref: str = ""
    x: float | None = None
    y: float | None = None
    to_x: float | None = None
    to_y: float | None = None
    text: str = ""
    key: str = ""
    direction: ScrollDirection = "down"
    amount: int = 3
    clear: bool = False
    app_id: str = ""
    window_id: str = ""
    timeout_ms: int = DEFAULT_WAIT_TIMEOUT_MS
    checked: bool | None = None
    view_id: str = ""
    match_role: str = ""
    guards: tuple[Guard, ...] = ()
    expected_name: str = ""
    checkpoint: bool = False
    new_role: str = ""
    new_name: str = ""

    @property
    def global_input(self) -> bool:
        return not self.ref and self.op not in {"wait", "wait_text", "focus", "set_checked"}

    @property
    def needs_keyboard_frame(self) -> bool:
        return not self.ref and self.op in {"type", "key", "press", "hotkey"}


@dataclass(frozen=True, slots=True)
class StepReport:
    index: int
    op: StepOp
    status: StepStatus
    target: str = ""
    detail: str = ""
    error_code: ErrorCode | Literal[""] = ""


@dataclass(frozen=True, slots=True)
class ActionOutcome:
    state: DesktopState
    steps: tuple[StepReport, ...] = ()
    stop_reason: StopReason = ""
    warning: str = ""
    total_steps: int = 0
    wait_status: Literal["", "matched", "timeout", "elapsed"] = ""
    checks: tuple[str, ...] = ()
    capture_warning: str = ""
    capture_takeover: bool = False
    cleanup_warning: str = ""

    @property
    def yielded_control(self) -> bool:
        return self.stop_reason == "human_takeover" or self.capture_takeover

    @property
    def preflight_failure(self) -> StepReport | None:
        if self.yielded_control or len(self.steps) != 1:
            return None
        first = self.steps[0]
        rejected = {"bad_request", "stale_ref", "blocked", "elevated_target"}
        return first if first.status == "error" and first.error_code in rejected else None

    @property
    def batch_complete(self) -> bool:
        complete = not self.stop_reason and len(self.steps) == self.total_steps
        return complete and all(s.status == "ok" for s in self.steps)


@dataclass(frozen=True, slots=True)
class AppListOutcome:
    state: DesktopState
    windows: tuple[WindowInfo, ...] = ()
    cleanup_warning: str = ""


@dataclass(frozen=True, slots=True)
class ClipboardOutcome:
    action: ClipboardAction
    text: str = ""
    truncated: bool = False
    cleanup_warning: str = ""


@dataclass(frozen=True, slots=True)
class WaitRequest:
    until: WaitUntil = "delay"
    app_id: str = ""
    window_id: str = ""
    text: str = ""
    timeout_ms: int = DEFAULT_WAIT_TIMEOUT_MS
    match_role: str = ""


@dataclass(frozen=True, slots=True)
class ShutdownReport:
    release: Literal["unknown", "confirmed", "failed"] = "unknown"
    error: ComputerError | None = None
    forced: bool = False


class ComputerDriver(Protocol):
    """Start once per owner. Close can race any call. Peeks do no I/O. Notify disconnects on the registry loop.
    Preserve partial results, keep typed errors desktop-free and release inputs after batches, cancellation and close."""

    @property
    def is_open(self) -> bool: ...
    @property
    def is_connected(self) -> bool: ...
    def peek_state(self) -> DesktopState | None: ...
    def peek_shutdown(self) -> ShutdownReport: ...
    async def start(self, *, on_disconnect: Callable[[], None] | None = None) -> None: ...
    async def list_apps(self) -> AppListOutcome: ...
    async def observe(self, request: ObserveRequest) -> ObserveOutcome: ...
    async def act(
        self,
        steps: Sequence[NormalizedStep],
        *,
        block_system_input: bool = False,
        track_refs: tuple[str, ...] = (),
        require_full_refresh: bool = False,
    ) -> ActionOutcome: ...
    async def app(
        self, *, action: AppAction, app_id: str = "", window_id: str = "", app_name: str = ""
    ) -> ActionOutcome: ...
    async def clipboard(self, *, action: ClipboardAction, text: str = "") -> ClipboardOutcome: ...
    async def wait(self, request: WaitRequest) -> ActionOutcome: ...
    async def release_held_inputs(self) -> None: ...  # Idempotently release held modifiers/buttons.
    async def close(self) -> None: ...  # Release held inputs and gracefully shut down the helper.
    def finalize_exit(self) -> None: ...
    def terminate_sync(self) -> None: ...  # Force-kill helper process tree synchronously.


def normalize_ref(raw: str) -> str:
    if not (text := raw.strip()):
        return ""
    if (match := _REF_RE.fullmatch(text)) is None:
        raise ComputerError("bad_request", f"Invalid UI ref {raw!r}; pass a short ref from [VIEW] such as 'e12'.")
    return f"e{match.group(1)}"


def normalize_window_id(raw: str) -> str:
    clean = raw.strip()
    return clean.lower() if clean.lower().startswith("w:") else clean


def normalize_hotkey(raw: str) -> str:
    parts = [part.strip().lower() for part in raw.split("+")]
    cleaned = "+".join(parts)
    if not all(parts) or not _KEY_TOKEN_RE.fullmatch(cleaned):
        raise ComputerError("bad_request", f"Invalid key or hotkey {raw!r}.")
    return cleaned


def _finite_coord(val: object, name: str, idx: int) -> float | None:
    if val is None:
        return None
    if isinstance(val, bool) or not isinstance(val, (int, float)) or not math.isfinite(val):
        raise ComputerError("bad_request", f"step[{idx}] {name} must be a finite number.")
    return float(val)


def _int_field(val: object, name: str, idx: int, *, default: int, lo: int, hi: int) -> int:
    if val is None:
        return default
    if isinstance(val, bool) or not isinstance(val, int):
        raise ComputerError("bad_request", f"step[{idx}] {name} must be an integer.")
    return max(lo, min(hi, val))


def validate_observe_request(
    mode: ObserveMode,
    app_id: str,
    window_id: str,
    max_depth: int,
    max_elements: int,
    max_chars: int,
    region: Sequence[int] = (),
) -> ObserveRequest:
    if mode not in {"screenshot", "ui_tree", "both"}:
        raise ComputerError("bad_request", f"Invalid observe mode {mode!r}; use 'screenshot', 'ui_tree', or 'both'.")
    for name, value in (("max_depth", max_depth), ("max_elements", max_elements), ("max_chars", max_chars)):
        if type(value) is not int:
            raise ComputerError("bad_request", f"{name} must be an integer.")
    if not isinstance(region, (tuple, list)):
        raise ComputerError("bad_request", "region must be a list of pixel coordinates.")
    if region and (
        mode == "ui_tree"
        or not window_id.strip()
        or len(region) != 4
        or any(type(v) is not int or not 0 <= v <= 8192 for v in region)
        or not all(region[2:])
    ):
        raise ComputerError("bad_request", "Use region=[left,top,width,height] with a window_id and screenshot.")
    return ObserveRequest(
        region=Bounds(*region) if region else None,
        mode=mode,
        app_id=app_id.strip(),
        window_id=normalize_window_id(window_id),
        max_depth=max(1, min(MAX_MAX_DEPTH, max_depth)),
        max_elements=max(10, min(300, max_elements)),
        max_chars=max(400, min(12000, max_chars)),
    )


def _match_role(value: object, *, text_wait: bool) -> str:
    if not isinstance(value, str) or (value and (not text_wait or not re.fullmatch(r"[A-Za-z_]{1,32}", value))):
        raise ComputerError("bad_request", "match_role must be a UI role on a text wait.")
    return value.lower()


def validate_wait_request(
    until: WaitUntil, app_id: str, window_id: str, text: str, timeout_ms: int, match_role: str = ""
) -> WaitRequest:
    if until not in {"delay", "window", "text"}:
        raise ComputerError("bad_request", f"Invalid wait condition {until!r}; use delay, window, or text.")
    if isinstance(timeout_ms, bool) or not isinstance(timeout_ms, int):
        raise ComputerError("bad_request", "timeout_ms must be an integer.")
    clean_app = app_id.strip()
    clean_win = normalize_window_id(window_id)
    clean_text = text.strip()
    if until == "window" and not (clean_app or clean_win):
        raise ComputerError("bad_request", "wait until='window' requires app_id or window_id.")
    if until == "text" and not clean_text:
        raise ComputerError("bad_request", "wait until='text' requires non-empty text.")
    return WaitRequest(
        until=until,
        app_id=clean_app,
        window_id=clean_win,
        text=clean_text,
        match_role=_match_role(match_role, text_wait=until == "text"),
        timeout_ms=max(100, min(MAX_WAIT_TIMEOUT_MS, timeout_ms)),
    )


def _is_step_op(raw: str) -> TypeGuard[StepOp]:
    return raw in get_args(StepOp)


def validate_steps(
    steps: Sequence[ActionStep], *, view_id: str = "", allow_view_id: bool = False
) -> tuple[NormalizedStep, ...]:
    """A batch can consume refs from exactly one published view."""
    if not isinstance(view_id, str):
        raise ComputerError("bad_request", "view_id must be a string.")
    if not 1 <= len(steps) <= MAX_BATCH_STEPS:
        raise ComputerError("bad_request", f"steps must contain 1 to {MAX_BATCH_STEPS} steps (got {len(steps)}).")
    out: list[NormalizedStep] = []
    for idx, raw in enumerate(steps, 1):
        if not isinstance(raw, Mapping):
            raise ComputerError("bad_request", f"step[{idx}] must be an action object.")
        op = str(raw.get("op") or "").strip().lower()
        if not _is_step_op(op):
            raise ComputerError("bad_request", f"step[{idx}] has unsupported op {raw.get('op')!r}.")
        match str(raw.get("direction") or "down").strip().lower():
            case "up" | "down" | "left" | "right" as direction:
                pass
            case _:
                raise ComputerError("bad_request", f"step[{idx}] has invalid direction {raw.get('direction')!r}.")
        ref = normalize_ref(str(raw.get("ref") or ""))
        role, name = raw.get("new_role", ""), raw.get("new_name", "")
        if not isinstance(role, str) or not isinstance(name, str):
            raise ComputerError("bad_request", "new_name must be a non-empty string and requires new_role.")
        if "new_name" in raw and (not role or not name.strip()):
            raise ComputerError("bad_request", "new_name must be a non-empty string and requires new_role.")
        if role:
            if (
                ref
                or op not in {"type", "set_checked"}
                or role not in {"edit", "checkbox"}
                or (role == "edit") != (op == "type")
                or len(name) > 256
                or any(k in raw for k in ("x", "y", "app_id", "window_id"))
            ):
                raise ComputerError(
                    "blocked", "Use new_role only for new edit or checkbox fields without a ref or coordinates."
                )
            ref = f"$new{idx}"
        x, y = _finite_coord(raw.get("x"), "x", idx), _finite_coord(raw.get("y"), "y", idx)
        to_x, to_y = _finite_coord(raw.get("to_x"), "to_x", idx), _finite_coord(raw.get("to_y"), "to_y", idx)
        raw_text = raw.get("text")
        text = "" if raw_text is None else str(raw_text)
        key_raw = str(raw.get("key") or "").strip()
        key = normalize_hotkey(key_raw) if key_raw else ""
        if "amount" in raw and op != "scroll":
            raise ComputerError("bad_request", f"step[{idx}] amount is for scroll only. Use timeout_ms for waits.")
        amount = _int_field(raw.get("amount"), "amount", idx, default=3, lo=1, hi=50)
        default_wait = DEFAULT_WAIT_TIMEOUT_MS if op == "wait_text" else 500
        timeout_ms = _int_field(
            raw.get("timeout_ms"), "timeout_ms", idx, default=default_wait, lo=50, hi=MAX_WAIT_TIMEOUT_MS
        )
        clear = raw.get("clear", False)
        if not isinstance(clear, bool):
            raise ComputerError("bad_request", f"step[{idx}] clear must be a boolean.")
        app_id = str(raw.get("app_id") or "").strip()
        window_id = normalize_window_id(str(raw.get("window_id") or ""))

        uses_xy = op in {"click", "double_click", "right_click", "move", "drag", "scroll"} and not ref
        if not uses_xy:
            x = y = None
        if op != "drag":
            to_x = to_y = None
        has_xy = x is not None and y is not None
        if uses_xy and (x is None) != (y is None):
            raise ComputerError("bad_request", f"step[{idx}] ({op}) must pass both x and y together.")
        if op == "drag" and (to_x is None) != (to_y is None):
            raise ComputerError("bad_request", f"step[{idx}] ({op}) must pass both to_x and to_y together.")
        if op in {"click", "double_click", "right_click", "move"} and not (ref or has_xy):
            raise ComputerError("bad_request", f"step[{idx}] ({op}) requires ref or (x, y).")
        if op == "drag" and not (has_xy and to_x is not None and to_y is not None):
            raise ComputerError("bad_request", f"step[{idx}] (drag) requires x, y, to_x, and to_y.")
        checked = raw.get("checked")
        if op == "set_checked":
            if not ref or not isinstance(checked, bool):
                raise ComputerError("bad_request", f"step[{idx}] (set_checked) requires ref and boolean checked.")
        elif "checked" in raw:
            raise ComputerError("bad_request", f"step[{idx}] checked is only valid for set_checked.")
        step_view = raw.get("view_id", "")
        if not isinstance(step_view, str) or (step_view and not ref):
            raise ComputerError("bad_request", f"step[{idx}] view_id must identify a view for a ref.")
        if step_view and view_id and step_view != view_id:
            raise ComputerError("bad_request", "All refs in a batch must use the same view_id.")
        view_id = view_id or step_view
        if op == "type":
            if raw_text is None:
                raise ComputerError("bad_request", f"step[{idx}] (type) requires text.")
            if "\0" in text:
                raise ComputerError("bad_request", f"step[{idx}] (type) text cannot contain NUL.")
            if len(text) > MAX_TYPE_CHARS:
                raise ComputerError("bad_request", f"step[{idx}] (type) text exceeds {MAX_TYPE_CHARS} characters.")
        if op in {"key", "press", "hotkey", "scroll"} and ref:
            raise ComputerError(
                "bad_request",
                f"step[{idx}] ({op}) sends global input and does not accept ref; focus the target window first.",
            )
        if op in {"key", "press", "hotkey"} and not key:
            raise ComputerError("bad_request", f"step[{idx}] ({op}) requires a non-empty key.")
        if op == "wait_text":
            if not text.strip():
                raise ComputerError("bad_request", f"step[{idx}] (wait_text) requires non-empty text.")
            if ref:
                raise ComputerError("bad_request", f"step[{idx}] (wait_text) does not accept ref.")
        if op == "focus" and not (ref or app_id or window_id):
            raise ComputerError("bad_request", f"step[{idx}] (focus) requires ref, app_id, or window_id.")
        out.append(
            NormalizedStep(
                op=op,
                new_role=role,
                new_name=name,
                ref=ref,
                x=x,
                y=y,
                to_x=to_x,
                to_y=to_y,
                text=text,
                key=key,
                direction=direction,
                amount=amount,
                clear=clear,
                checked=checked,
                match_role=_match_role(raw.get("match_role", ""), text_wait=op == "wait_text"),
                app_id=app_id,
                window_id=window_id,
                timeout_ms=timeout_ms,
            )
        )
    if view_id and not allow_view_id and not any(s.ref for s in out):
        raise ComputerError("bad_request", "view_id requires a ref. Use frame_id for raw typing.")
    return tuple(replace(step, view_id=view_id) if step.ref else step for step in out)
