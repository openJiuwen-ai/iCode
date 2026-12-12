# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Pure browser-use v2 Port types, ``BrowserDriver`` protocol, and input validation (zero chrys/CDP)."""

from __future__ import annotations

import math
import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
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
_SECRET_DATA_ATTR_RE = re.compile(
    r"(?:^|[^a-z0-9])(?:token|secret|password|passwd|pwd|authorization|api[_-]?key|apikey"
    r"|cookie|csrf|jwt|signature)(?:$|[^a-z0-9])"
)
_QUERY_ATTR_RE = re.compile(
    r"^(?:href|src|value|title|alt|id|name|class|role|type|rel|datetime|placeholder|tabindex|colspan|rowspan"
    r"|disabled|checked|selected|aria-[a-z][a-z0-9-]{0,31}|data-[a-z][a-z0-9_-]{0,47})$"
)
_ALLOWED_QUERY_ATTR_HINT = (
    "Allowed: @exact, href, src, value, title, alt, id, name, class, role, type, rel, "
    "datetime, placeholder, tabindex, colspan, rowspan, disabled, checked, selected, aria-*, non-secret data-*."
)
_REF_RE = re.compile(r"^@?e?(\d+)$", re.IGNORECASE)
_TAB_ID_RE = re.compile(r"^t?(\d+)\*?$", re.IGNORECASE)
_ROOT_REF_RE = re.compile(r"^@?e\d+$", re.IGNORECASE)
_FIELD_KEY_RE = re.compile(r"^[A-Za-z0-9_.-]{1,48}$")
_RESERVED_KEYS = frozenset({"__proto__", "constructor", "prototype", "index"})


def is_secret_key(key: str) -> bool:
    return bool(_SECRET_KEY_RE.search(_CAMEL_RE.sub(r"\1_\2", key).lower()))


class ActionStep(TypedDict, total=False):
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
    control: str = ""


@dataclass(slots=True)
class ViewBaseline:
    """Document-scoped feedback from egress. Only complete, sanitized rows actually returned."""

    rows: frozenset[str] | None = None


@dataclass(frozen=True, slots=True)
class PageState:
    url: str
    title: str = ""
    tabs: tuple[TabInfo, ...] = ()
    dialog: DialogInfo | None = None
    elements: tuple[ViewElement, ...] = ()
    headings: tuple[str, ...] = ()
    offscreen_count: int = 0
    http_status: int | None = None
    observation_notes: tuple[str, ...] = ()
    baseline: ViewBaseline | None = field(default=None, compare=False, repr=False)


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
    state: PageState
    steps: tuple[StepReport, ...] = ()
    stop_reason: StopReason = ""
    warning: str = ""
    total_steps: int = 0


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
    """One owned browser process, driven by exactly one registry instance and started at most once.

    The behavioral contract below is what ``runtime.BrowserRegistry`` relies on; every driver must pass
    ``tests/test_driver_conformance.py``:

    - The registry serializes operations (never two at once), but ``close()`` may run concurrently with
      ``start()`` or any operation and must make it finish promptly (raise or return).
    - Expected failures raise ``BrowserError``; any other exception reaches the model only as a generic
      failure. Page content must never be put in exception text unsanitized.
    - ``act()`` never raises for a step-level failure once its first step was dispatched: the failure becomes a
      ``StepReport`` with ``stop_reason="step_failed"`` so earlier progress is never lost. Only a closed or
      disconnected browser may make it raise.
    - Any operation that accepts an element ``ref`` (``click``, ``hover``, ``fill``, ``select``, ``scroll``,
      ``wait``, ``read``, ``query(root=eN)``, ``screenshot``) must resolve it through the driver's scoped ref
      table and never silently ignore it.
    - The registry bounds every call with its own deadlines; a driver keeps its own timeouts below them.
    """

    @property
    def is_open(self) -> bool:
        """Whether the browser process is still connected; cheap and synchronous (read only by the registry)."""
        ...

    def peek_state(self) -> PageState | None:
        """The last observed page without I/O; ``dialog`` is set while a JavaScript dialog is open."""
        ...

    async def start(self, *, on_disconnect: Callable[[], None] | None = None) -> None:
        """Launch and connect the browser; after a failure or cancellation the registry calls ``close()``.

        ``on_disconnect`` must be called on the event-loop thread (``loop.call_soon_threadsafe`` from a
        reader thread) when the browser dies without ``close()``.
        """
        ...

    async def goto(self, *, url: str = "", action: GotoAction = "goto") -> ActionOutcome: ...

    async def act(self, steps: Sequence[NormalizedStep]) -> ActionOutcome: ...

    async def read(self, request: ReadRequest) -> ReadOutcome: ...

    async def query(self, request: QueryRequest) -> QueryOutcome: ...

    async def tabs(self, *, action: TabAction, tab_id: str = "", url: str = "") -> ActionOutcome: ...

    async def dialog(self, *, accept: bool, prompt_text: str = "") -> ActionOutcome: ...

    async def screenshot(self, *, ref: str = "", full_page: bool = False) -> ScreenshotOutcome: ...

    async def close(self) -> None:
        """Gracefully end the browser and release its profile; the registry escalates to ``terminate_sync``."""
        ...

    def terminate_sync(self) -> None:
        """Kill the process tree synchronously within about a second; safe before ``start``, twice, and at exit."""
        ...


def normalize_ref(raw: str) -> str:
    if not (text := raw.strip()):
        return ""
    if (match := _REF_RE.fullmatch(text)) is None:
        raise BrowserError("bad_request", f"Invalid element ref {raw!r}; pass a short ref from [VIEW] such as 'e12'.")
    return f"e{match.group(1)}"


def normalize_tab_id(raw: str) -> str:
    if not (text := raw.strip()):
        return ""
    if (match := _TAB_ID_RE.fullmatch(text)) is None:
        raise BrowserError("bad_request", f"Invalid tab_id {raw!r}; pass a tab id from [STATE] such as 't2'.")
    return f"t{match.group(1)}"


def _coord(val: object) -> float | None:
    return float(val) if isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(val) else None


def _parse_wait_until(idx: int, raw: str, ref: str, selector: str, value: str) -> WaitUntil:
    key = raw.strip().lower()
    if not key and (ref or selector):
        key = "visible"
    elif not key and value:
        key = "text"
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
    if not 1 <= len(steps) <= MAX_BATCH_STEPS:
        raise BrowserError("bad_request", f"steps must contain 1 to {MAX_BATCH_STEPS} steps (got {len(steps)}).")
    out: list[NormalizedStep] = []
    for idx, raw in enumerate(steps, 1):
        if not isinstance(raw, Mapping):
            raise BrowserError("bad_request", f"step[{idx}] must be an action object.")
        match str(raw.get("op") or "").strip().lower():
            case "click" | "fill" | "press" | "select" | "hover" | "scroll" | "wait" | "click_xy" as op:
                pass
            case _:
                raise BrowserError("bad_request", f"step[{idx}] has unsupported op {raw.get('op')!r}.")
        match str(raw.get("direction") or "down").strip().lower():
            case "up" | "down" | "left" | "right" as direction:
                pass
            case _:
                raise BrowserError("bad_request", f"step[{idx}] has invalid direction {raw.get('direction')!r}.")
        ref = normalize_ref(str(raw.get("ref") or ""))
        selector = str(raw.get("selector") or "").strip()
        value = str(raw.get("value") or "")
        x, y = _coord(raw.get("x")), _coord(raw.get("y"))
        raw_timeout = raw.get("timeout_ms")
        if raw_timeout is not None and (isinstance(raw_timeout, bool) or not isinstance(raw_timeout, int)):
            raise BrowserError("bad_request", f"step[{idx}] timeout_ms must be an integer.")
        timeout_ms = DEFAULT_WAIT_TIMEOUT_MS if raw_timeout is None else max(100, min(30000, raw_timeout))
        if op in {"click", "fill", "select", "hover"} and not (ref or selector):
            raise BrowserError("bad_request", f"step[{idx}] ({op}) requires ref or selector.")
        if op == "press" and (ref or selector):
            raise BrowserError(
                "bad_request",
                f"step[{idx}] (press) sends keys to the focused element and does not accept ref or selector; focus/click it first.",
            )
        if op in {"press", "select"} and not value.strip():
            raise BrowserError("bad_request", f"step[{idx}] ({op}) requires a non-empty value.")
        if op == "fill" and raw.get("value") is None:
            raise BrowserError("bad_request", f"step[{idx}] (fill) requires value (empty string clears the field).")
        if op == "click_xy" and (x is None or y is None):
            raise BrowserError("bad_request", f"step[{idx}] (click_xy) requires numeric x and y viewport coordinates.")
        until = _parse_wait_until(idx, str(raw.get("until") or ""), ref, selector, value) if op == "wait" else None
        clear = bool(raw.get("clear", True))
        out.append(NormalizedStep(op, ref, selector, value, until, clear, direction, x, y, timeout_ms))
    return tuple(out)


def validate_read_request(mode: ReadMode, ref: str, selector: str, offset: int, max_chars: int) -> ReadRequest:
    if mode not in {"snapshot", "text"}:
        raise BrowserError("bad_request", f"Invalid read mode {mode!r}; use 'snapshot' or 'text'.")
    if offset < 0:
        raise BrowserError("bad_request", "offset must be >= 0.")
    clean_ref = normalize_ref(ref)
    clean_sel = selector.strip()
    if clean_ref and clean_sel:
        raise BrowserError("bad_request", "Pass either ref or selector, not both.")
    if mode == "snapshot" and (clean_ref or clean_sel or offset > 0):
        raise BrowserError("bad_request", "ref, selector, and offset are only supported when mode='text'.")
    return ReadRequest(mode, clean_ref, clean_sel, offset, max(200, min(12000, max_chars)))


def _split_query_spec(spec: str) -> tuple[str, bool, str]:
    """Split a trailing top-level ``@exact`` / ``@attr`` suffix, ignoring ``@`` inside ``[...]`` or quotes."""
    quote: str | None = None
    bracket_depth = 0
    paren_depth = 0
    escaped = False
    split_at = -1
    for index, ch in enumerate(spec):
        if escaped:
            escaped = False
            continue
        if quote is not None:
            if ch == "\\":
                escaped = True
            elif ch == quote:
                quote = None
            continue
        if ch in {"'", '"'}:
            quote = ch
        elif ch == "[":
            bracket_depth += 1
        elif ch == "]" and bracket_depth > 0:
            bracket_depth -= 1
        elif ch == "(":
            paren_depth += 1
        elif ch == ")" and paren_depth > 0:
            paren_depth -= 1
        elif ch == "@" and bracket_depth == 0 and paren_depth == 0:
            split_at = index
    if split_at < 0:
        return spec, False, ""
    return spec[:split_at], True, spec[split_at + 1 :]


def _parse_query_field(key: str, raw_spec: str) -> QueryFieldSpec:
    if not _FIELD_KEY_RE.fullmatch(key) or key in _RESERVED_KEYS:
        raise BrowserError("bad_request", f"Invalid or reserved field key {key!r}.")
    if not (spec := raw_spec.strip()):
        raise BrowserError("bad_request", f"Field {key!r} extraction spec must not be empty.")
    sel_part, has_at, target = _split_query_spec(spec)
    sel_part, target = sel_part.strip(), target.strip().lower()
    if (multi := sel_part.endswith("[]")) and not (sel_part := sel_part[:-2].strip()):
        raise BrowserError("bad_request", f"Field {key!r} using '[]' requires a selector before '[]'.")
    if not has_at or target == "exact":
        return QueryFieldSpec(key, sel_part, "exact" if has_at else "text", "", multi)
    if _QUERY_ATTR_RE.fullmatch(target) and not (
        target.startswith("data-") and _SECRET_DATA_ATTR_RE.search(target[5:])
    ):
        return QueryFieldSpec(key, sel_part, "attr", target, multi)
    raise BrowserError(
        "bad_request",
        f"Field {key!r} attribute @{target} is not in the safe read-only allowlist. {_ALLOWED_QUERY_ATTR_HINT}",
    )


def validate_query_request(
    selector: str,
    fields: Mapping[str, str] | None,
    root: str,
    visible_only: bool,
    offset: int,
    limit: int,
    max_chars: int,
) -> QueryRequest:
    if not (clean_sel := selector.strip()):
        raise BrowserError("bad_request", "selector must not be empty.")
    if offset < 0:
        raise BrowserError("bad_request", "offset must be >= 0.")
    if fields and len(fields) > 16:
        raise BrowserError("bad_request", "fields accepts at most 16 entries.")
    parsed = tuple(_parse_query_field(k, str(v or "")) for k, v in (fields or {}).items())
    r = root.strip()
    clean_root = normalize_ref(r) if _ROOT_REF_RE.fullmatch(r) else r
    lim, mc = max(1, min(50, limit)), max(200, min(12000, max_chars))
    return QueryRequest(clean_sel, parsed, clean_root, bool(visible_only), offset, lim, mc)
