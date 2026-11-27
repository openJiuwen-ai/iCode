# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Pure browser-use v2 Port types, ``BrowserDriver`` protocol, and input validation (zero chrys/CDP)."""

from __future__ import annotations

import math
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal, Protocol, Required, TypedDict

ErrorCode = Literal[
    "bad_request", "not_found", "stale_ref", "occluded", "dialog_open", "blocked", "timeout", "unavailable"
]
GotoAction = Literal["goto", "back", "forward", "reload"]
ReadMode = Literal["snapshot", "text"]
TabAction = Literal["switch", "close", "new"]
StepOp = Literal["click", "fill", "press", "select", "hover", "scroll", "wait", "click_xy"]
WaitUntil = Literal["text", "gone", "visible", "editable", "stable", "url"]
ScrollDirection = Literal["up", "down", "left", "right"]
StopReason = Literal["", "navigation_changed", "dialog_opened", "popup_opened", "step_failed"]
StepStatus = Literal["ok", "stopped", "uncertain", "error"]
QueryFieldMode = Literal["text", "exact", "attr"]

MAX_BATCH_STEPS = 8
DEFAULT_VIEW_CHARS = 3500
DEFAULT_QUERY_CHARS = 4000
DEFAULT_WAIT_TIMEOUT_MS = 5000

_CAMEL_RE = re.compile(r"([a-z0-9])([A-Z])")
_SECRET_KEY_RE = re.compile(
    r"(?:^|[^a-z0-9])(?:token|secret|password|passwd|pwd|auth|authorization|apikey|key"
    r"|session|sessionid|jsessionid|phpsessid|sid|cookie|csrf|jwt|sig|signature)(?:$|[^a-z0-9])"
)
_QUERY_ATTR_RE = re.compile(
    r"^(?:href|src|value|title|alt|id|name|role|type|datetime|placeholder|colspan|rowspan"
    r"|disabled|checked|selected|aria-[a-z][a-z0-9-]{0,31}|data-[a-z][a-z0-9_-]{0,47})$"
)
_REF_RE = re.compile(r"^@?e?(\d+)$", re.IGNORECASE)
_ROOT_REF_RE = re.compile(r"^@?e\d+$", re.IGNORECASE)
_FIELD_KEY_RE = re.compile(r"^[A-Za-z0-9_.-]{1,48}$")
_RESERVED_KEYS = frozenset({"__proto__", "constructor", "prototype", "index"})


def is_secret_key(key: str) -> bool:
    """Whether a query-param or ``data-*`` attribute name matches a sensitive token boundary."""
    return bool(_SECRET_KEY_RE.search(_CAMEL_RE.sub(r"\1_\2", key).lower()))


class ActionStep(TypedDict, total=False):
    """Flat scalar-only step spec for ``browser_act`` (zero ``anyOf`` in JSON Schema)."""

    op: Required[StepOp]
    ref: str
    selector: str
    value: str
    until: WaitUntil
    clear: bool
    direction: ScrollDirection
    x: float
    y: float
    timeout_ms: int


class BrowserError(Exception):
    """Structured error surfaced across the Port boundary to ``adapter.py``."""

    def __init__(self, code: ErrorCode, message: str) -> None:
        super().__init__(message)
        self.code: ErrorCode = code
        self.message: str = message


@dataclass(frozen=True, slots=True)
class NormalizedStep:
    op: StepOp
    ref: str = ""
    selector: str = ""
    value: str = ""
    until: WaitUntil | None = None
    clear: bool = True
    direction: ScrollDirection = "down"
    x: float | None = None
    y: float | None = None
    timeout_ms: int = DEFAULT_WAIT_TIMEOUT_MS


@dataclass(frozen=True, slots=True)
class TabInfo:
    tab_id: str
    title: str
    url: str
    active: bool = False


@dataclass(frozen=True, slots=True)
class DialogInfo:
    kind: str
    message: str


@dataclass(frozen=True, slots=True)
class ViewElement:
    ref: str
    role: str
    name: str
    value: str = ""
    states: tuple[str, ...] = ()
    region: str = ""
    changed: bool = False


@dataclass(frozen=True, slots=True)
class PageState:
    url: str
    title: str = ""
    tabs: tuple[TabInfo, ...] = ()
    dialog: DialogInfo | None = None
    elements: tuple[ViewElement, ...] = ()
    headings: tuple[str, ...] = ()
    offscreen_count: int = 0


@dataclass(frozen=True, slots=True)
class StepReport:
    index: int
    op: StepOp
    status: StepStatus
    target: str = ""
    detail: str = ""


@dataclass(frozen=True, slots=True)
class ActionOutcome:
    state: PageState
    steps: tuple[StepReport, ...] = ()
    stop_reason: StopReason = ""
    warning: str = ""


@dataclass(frozen=True, slots=True)
class ReadRequest:
    mode: ReadMode = "snapshot"
    ref: str = ""
    selector: str = ""
    offset: int = 0
    max_chars: int = DEFAULT_VIEW_CHARS


@dataclass(frozen=True, slots=True)
class ReadOutcome:
    state: PageState
    mode: ReadMode = "snapshot"
    text: str = ""
    total_chars: int = 0
    offset: int = 0
    max_chars: int = DEFAULT_VIEW_CHARS


@dataclass(frozen=True, slots=True)
class QueryFieldSpec:
    key: str
    selector: str
    mode: QueryFieldMode = "text"
    attr: str = ""
    multi: bool = False


@dataclass(frozen=True, slots=True)
class QueryRequest:
    selector: str
    fields: tuple[QueryFieldSpec, ...] = ()
    root: str = ""
    visible_only: bool = True
    offset: int = 0
    limit: int = 20
    max_chars: int = DEFAULT_QUERY_CHARS


@dataclass(frozen=True, slots=True)
class QueryOutcome:
    url: str
    selector: str
    total_matched: int
    offset: int
    items: tuple[dict[str, Any], ...]
    scan_capped: bool = False


@dataclass(frozen=True, slots=True)
class ScreenshotOutcome:
    data: bytes
    mime_type: str = "image/png"
    width: int = 0
    height: int = 0


class BrowserDriver(Protocol):
    """Single-process browser engine Port implemented by ``FakeDriver`` and ``ChromeDriver``."""

    @property
    def is_open(self) -> bool: ...
    def peek_state(self) -> PageState | None: ...
    async def goto(self, *, url: str = "", action: GotoAction = "goto") -> ActionOutcome: ...
    async def act(self, steps: Sequence[NormalizedStep]) -> ActionOutcome: ...
    async def read(self, request: ReadRequest) -> ReadOutcome: ...
    async def query(self, request: QueryRequest) -> QueryOutcome: ...
    async def tabs(self, *, action: TabAction, tab_id: str = "", url: str = "") -> ActionOutcome: ...
    async def dialog(self, *, accept: bool, prompt_text: str = "") -> ActionOutcome: ...
    async def screenshot(self, *, ref: str = "", full_page: bool = False) -> ScreenshotOutcome: ...
    async def close(self) -> None: ...
    def terminate_sync(self) -> None: ...


def normalize_ref(raw: str) -> str:
    """Normalize ``"12"`` / ``"e12"`` / ``"@e12"`` into opaque ``"e12"`` (or ``""``)."""
    text = raw.strip()
    if not text:
        return ""
    if (match := _REF_RE.fullmatch(text)) is None:
        raise BrowserError("bad_request", f"Invalid element ref {raw!r}; pass a short ref from [VIEW] such as 'e12'.")
    return f"e{match.group(1)}"


def _as_op(raw: object) -> StepOp | None:
    match str(raw or "").strip().lower():
        case "click" | "fill" | "press" | "select" | "hover" | "scroll" | "wait" | "click_xy" as op:
            return op
    return None


def _as_dir(raw: object) -> ScrollDirection | None:
    match str(raw or "down").strip().lower():
        case "up" | "down" | "left" | "right" as direction:
            return direction
    return None


def _parse_wait_until(idx: int, raw: str, ref: str, selector: str, value: str) -> WaitUntil:
    key = raw.strip().lower() or ("text" if value and not (ref or selector) else "visible" if (ref or selector) else "")
    match key:
        case "text" | "gone" | "visible" | "editable" | "stable" | "url" as until:
            pass
        case _:
            raise BrowserError("bad_request", f"step[{idx}] (wait) requires a valid until, value, or ref/selector.")
    if until in {"text", "url"} and not value:
        raise BrowserError("bad_request", f"step[{idx}] (wait until={until}) requires value.")
    if until in {"visible", "editable"} and not (ref or selector):
        raise BrowserError("bad_request", f"step[{idx}] (wait until={until}) requires ref or selector.")
    if until == "gone" and not (ref or selector or value):
        raise BrowserError("bad_request", f"step[{idx}] (wait until=gone) requires ref, selector, or value.")
    return until


def validate_steps(steps: Sequence[ActionStep]) -> tuple[NormalizedStep, ...]:
    """Validate 1–8 ``ActionStep`` entries before touching any browser session."""
    if not 1 <= len(steps) <= MAX_BATCH_STEPS:
        raise BrowserError("bad_request", f"steps must contain 1 to {MAX_BATCH_STEPS} steps (got {len(steps)}).")
    out: list[NormalizedStep] = []
    for idx, raw in enumerate(steps, 1):
        if not isinstance(raw, Mapping):
            raise BrowserError("bad_request", f"step[{idx}] must be an action object.")
        if (op := _as_op(raw.get("op"))) is None:
            raise BrowserError("bad_request", f"step[{idx}] has unsupported op {raw.get('op')!r}.")
        if (direction := _as_dir(raw.get("direction"))) is None:
            raise BrowserError("bad_request", f"step[{idx}] has invalid direction {raw.get('direction')!r}.")
        ref = normalize_ref(str(raw.get("ref") or ""))
        selector = str(raw.get("selector") or "").strip()
        value = str(raw.get("value") or "")
        rx, ry, rt = raw.get("x"), raw.get("y"), raw.get("timeout_ms")
        x = float(rx) if isinstance(rx, (int, float)) and not isinstance(rx, bool) and math.isfinite(rx) else None
        y = float(ry) if isinstance(ry, (int, float)) and not isinstance(ry, bool) and math.isfinite(ry) else None
        if rt is not None and (isinstance(rt, bool) or not isinstance(rt, int)):
            raise BrowserError("bad_request", f"step[{idx}] timeout_ms must be an integer.")
        timeout_ms = DEFAULT_WAIT_TIMEOUT_MS if rt is None else max(100, min(30000, rt))
        if op in {"click", "fill", "select", "hover"} and not (ref or selector):
            raise BrowserError("bad_request", f"step[{idx}] ({op}) requires ref or selector.")
        if op in {"press", "select"} and not value.strip():
            raise BrowserError("bad_request", f"step[{idx}] ({op}) requires a non-empty value.")
        if op == "fill" and raw.get("value") is None:
            raise BrowserError("bad_request", f"step[{idx}] (fill) requires value (empty string clears the field).")
        if op == "click_xy" and (x is None or y is None):
            raise BrowserError("bad_request", f"step[{idx}] (click_xy) requires numeric x and y viewport coordinates.")
        until = _parse_wait_until(idx, str(raw.get("until") or ""), ref, selector, value) if op == "wait" else None
        out.append(
            NormalizedStep(op, ref, selector, value, until, bool(raw.get("clear", True)), direction, x, y, timeout_ms)
        )
    return tuple(out)


def validate_read_request(*, mode: ReadMode, ref: str, selector: str, offset: int, max_chars: int) -> ReadRequest:
    """Validate and bound ``browser_read`` arguments."""
    if mode not in {"snapshot", "text"}:
        raise BrowserError("bad_request", f"Invalid read mode {mode!r}; use 'snapshot' or 'text'.")
    if offset < 0:
        raise BrowserError("bad_request", "offset must be >= 0.")
    return ReadRequest(mode, normalize_ref(ref), selector.strip(), offset, max(200, min(12000, max_chars)))


def _parse_query_field(key: str, raw_spec: str) -> QueryFieldSpec:
    if not _FIELD_KEY_RE.fullmatch(key) or key in _RESERVED_KEYS:
        raise BrowserError("bad_request", f"Invalid or reserved field key {key!r}.")
    if not (spec := raw_spec.strip()):
        raise BrowserError("bad_request", f"Field {key!r} extraction spec must not be empty.")
    sel_part, at, target = spec.rpartition("@") if "@" in spec else (spec, "", "")
    sel_part, target = sel_part.strip(), target.strip().lower()
    if (multi := sel_part.endswith("[]")) and not (sel_part := sel_part[:-2].strip()):
        raise BrowserError("bad_request", f"Field {key!r} using '[]' requires a selector before '[]'.")
    if not at or target == "exact":
        return QueryFieldSpec(key, sel_part, "exact" if at else "text", "", multi)
    if _QUERY_ATTR_RE.fullmatch(target) and not (target.startswith("data-") and is_secret_key(target[5:])):
        return QueryFieldSpec(key, sel_part, "attr", target, multi)
    raise BrowserError("bad_request", f"Field {key!r} attribute @{target} is not in the safe read-only allowlist.")


def validate_query_request(
    *,
    selector: str,
    fields: Mapping[str, str] | None,
    root: str,
    visible_only: bool,
    offset: int,
    limit: int,
    max_chars: int,
) -> QueryRequest:
    """Validate declarative 4-rule ``browser_query`` arguments before touching the page."""
    if not (clean_sel := selector.strip()):
        raise BrowserError("bad_request", "selector must not be empty.")
    if offset < 0:
        raise BrowserError("bad_request", "offset must be >= 0.")
    if fields and len(fields) > 16:
        raise BrowserError("bad_request", "fields accepts at most 16 entries.")
    parsed = tuple(_parse_query_field(k, str(v or "")) for k, v in (fields or {}).items())
    return QueryRequest(
        clean_sel,
        parsed,
        normalize_ref(r) if _ROOT_REF_RE.fullmatch(r := root.strip()) else r,
        bool(visible_only),
        offset,
        max(1, min(50, limit)),
        max(200, min(12000, max_chars)),
    )
