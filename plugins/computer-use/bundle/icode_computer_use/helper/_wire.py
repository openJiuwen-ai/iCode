# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Wire JSON codec for ``icode-cua-helper`` JSONL RPC payloads and bounded screenshot decoding."""

from __future__ import annotations

import asyncio
import base64
import binascii
import contextlib
import os
import time
from collections.abc import Awaitable, Callable, Iterator, Mapping, Sequence
from dataclasses import asdict, replace
from typing import IO, Any, cast, get_args

from ..protocol import (
    ActionOutcome,
    AppAction,
    Bounds,
    ComputerError,
    DesktopState,
    DisplayInfo,
    ErrorCode,
    NormalizedStep,
    ObserveRequest,
    ScreenshotOutcome,
    StepOp,
    StepReport,
    StepStatus,
    StopReason,
    UiElement,
    WindowInfo,
    normalize_window_id,
)
from ._win32 import pipe_is_closed

MAX_SCREENSHOT_BYTES = 24 * 1024 * 1024  # 24 MiB decoded PNG ceiling

VALID_ERROR_CODES = frozenset(get_args(ErrorCode))
VALID_STOP_REASONS = frozenset(get_args(StopReason))
VALID_STEP_STATUSES = frozenset(get_args(StepStatus))


CAPABILITIES = (
    "isolated_probe",
    "set_checked",
    "match_role",
    "delta_view",
    "live_guard",
    "local_refresh",
    "checkpoint",
    "ref_check",
    "event_wait",
    "new_field",
    "targeted_hid",
    "region",
    "keyboard_focus",
    "continuous_capture",
)


_DISCONNECT_TOKENS = (
    "disconnected",
    "closed",
    "not running",
    "broken pipe",
    "pipe has been ended",
    "pipe is being closed",
    "winerror 109",
    "winerror 232",
    "failed writing to cua helper: [errno 22]",
)


class FrameTooLargeError(Exception):
    """Raised when a single JSONL frame exceeds the configured byte ceiling."""


class RpcReplyError(ComputerError):
    """Explicit error returned by the helper in a JSON-RPC reply (distinct from transport disconnect)."""


def _stream_fileno(stream: IO[bytes]) -> int | None:
    try:
        fd = stream.fileno()
    except OSError, ValueError:
        return None
    return fd if isinstance(fd, int) and fd >= 0 else None


def iter_jsonl_frames(stream: IO[bytes], *, max_line_bytes: int) -> Iterator[tuple[bytes, bool]]:
    """Yield ``(line_bytes, eof_after_line)`` frames from *stream*, bounding each line to *max_line_bytes*.

    For real OS pipe fds, reads directly via ``os.read(fd, 65536)`` into an explicit ``bytearray``
    so no hidden reader buffer can mask unread bytes, and calls ``pipe_is_closed(stream)`` ONLY on
    this sole reader thread after extracting a complete frame when the buffer is empty (never while
    a synchronous ``ReadFile`` is active on the handle). Falls back to ``stream.readline()`` for
    in-memory mock streams that lack an OS file descriptor.
    """
    if stream.closed:
        return
    fd = _stream_fileno(stream)
    if fd is None:
        while True:
            line = stream.readline(max_line_bytes + 1)
            if not line:
                return
            if len(line) > max_line_bytes or (not line.endswith(b"\n") and len(line) >= max_line_bytes):
                raise FrameTooLargeError
            yield line, False

    buf = bytearray()
    scan_from = 0
    while True:
        nl = buf.find(b"\n", scan_from)
        if nl != -1:
            line_len = nl + 1
            if line_len > max_line_bytes:
                raise FrameTooLargeError
            line = bytes(buf[:line_len])
            del buf[:line_len]
            scan_from = 0
            eof_now = not buf and pipe_is_closed(stream)
            yield line, eof_now
            if eof_now:
                return
            continue
        if len(buf) >= max_line_bytes:
            raise FrameTooLargeError
        scan_from = len(buf)
        chunk = os.read(fd, min(65536, max_line_bytes - len(buf) + 1))
        if not chunk:
            if buf:
                line = bytes(buf)
                buf.clear()
                yield line, True
            return
        buf.extend(chunk)


def is_disconnect_error(message: str) -> bool:
    low = message.lower()
    return any(tok in low for tok in _DISCONNECT_TOKENS)


def parse_reply(reply: Mapping[str, Any], method: str) -> dict[str, Any]:
    if reply.get("ok") is not True:
        err_raw = reply.get("error")
        err: Mapping[str, Any] = err_raw if isinstance(err_raw, Mapping) else {}
        code_raw = str(err.get("code", "unavailable"))
        code: ErrorCode = cast(ErrorCode, code_raw if code_raw in VALID_ERROR_CODES else "unavailable")
        message = str(err.get("message") or f"Helper call {method!r} failed.")
        raise RpcReplyError(code, message)
    result = reply.get("result")
    return dict(result) if isinstance(result, Mapping) else {}


def parse_capabilities(hello: Mapping[str, Any]) -> tuple[str, ...]:
    """A missing version means legacy. Unknown versions never inherit current features."""
    if "protocol_version" not in hello:
        return ()
    if type(hello["protocol_version"]) is not int or hello["protocol_version"] != 2:
        raise ComputerError("unavailable", "Unsupported helper protocol. Install a compatible helper.")
    if not isinstance(hello.get("capabilities"), list) or any(not isinstance(s, str) for s in hello["capabilities"]):
        raise ComputerError("unavailable", "Malformed helper protocol 2 capabilities.")
    return tuple(name for name in CAPABILITIES if name in hello["capabilities"])


def require_role_support(role: str, capabilities: tuple[str, ...]) -> None:
    if role and "match_role" not in capabilities:
        raise ComputerError("bad_request", "This helper cannot constrain a text wait by role. Upgrade the helper.")


def prepare_batch(
    steps: Sequence[NormalizedStep], view_id: str, capabilities: tuple[str, ...], *, track_refs: tuple[str, ...] = ()
) -> list[dict[str, Any]]:
    if track_refs and "ref_check" not in capabilities:
        raise ComputerError("blocked", "Helper lacks identity support. No action sent.")
    probed = False
    checked_probe = False
    for step in steps:
        if step.global_input:
            if "targeted_hid" not in capabilities:
                raise ComputerError("blocked", "Upgrade the helper to verify window identity before system input.")
            if step.needs_keyboard_frame and "keyboard_focus" not in capabilities:
                raise ComputerError("blocked", "Upgrade the helper to verify keyboard focus before sending keys.")
            if not step.window_id:
                raise ComputerError("blocked", "Observe or focus the intended window before system input.")
        if step.new_role and (not checked_probe or "new_field" not in capabilities or "ref_check" not in capabilities):
            raise ComputerError("blocked", "New fields need a checkpoint and compatible helper.")
        if step.checkpoint and "checkpoint" not in capabilities:
            raise ComputerError("blocked", "Helper lacks checkpoint or identity support. No action sent.")
        if (step.guards or step.expected_name) and "live_guard" not in capabilities:
            raise ComputerError("blocked", "Helper lacks live guard support. No action sent.")
        require_role_support(step.match_role, capabilities)
        if step.view_id and step.view_id != view_id:
            raise ComputerError("stale_ref", "View expired. Observe the intended window and use its new refs.")
        if step.op == "set_checked" and "set_checked" not in capabilities:
            raise ComputerError(
                "bad_request", "This helper lacks set_checked. Upgrade the helper or inspect the current state."
            )
        if probed and step.ref and "isolated_probe" not in capabilities:
            raise ComputerError(
                "bad_request", "This helper invalidates refs during wait_text. Split the batch and refresh refs."
            )
        if step.op == "wait_text":
            probed = True
            checked_probe = step.checkpoint
    return [serialize_step(step) for step in steps]


def parse_app(raw: Mapping[str, Any], state: DesktopState, action: AppAction, window_id: str) -> ActionOutcome:
    warning = str(raw.get("warning", ""))
    # Older helpers reported denied activation as a successful reply with a warning.
    if action == "focus":
        target = normalize_window_id(window_id or state.target_window_id)
        if (
            warning
            or not target
            or not state.active_window
            or normalize_window_id(state.active_window.window_id) != target
        ):
            raise ComputerError(
                "occluded",
                "Foreground focus unconfirmed. Stop and ask the user to activate the window. Do not retry or use shell input.",
            )
    return ActionOutcome(state=state, warning=warning)


def parse_batch(raw: Mapping[str, Any], state: DesktopState, steps: Sequence[NormalizedStep]) -> ActionOutcome:
    rows = raw.get("steps")
    stop = str(raw.get("stop_reason", ""))
    reports: list[StepReport] = []
    if isinstance(rows, list):
        for index, row in enumerate(rows, 1):
            if (
                not isinstance(row, Mapping)
                or index > len(steps)
                or type(row.get("index")) is not int
                or row.get("index") != index
                or row.get("op") != steps[index - 1].op
                or str(row.get("status")) not in VALID_STEP_STATUSES
                or (row.get("status") == "ok" and row.get("error_code"))
                or (
                    row.get("status") == "ok"
                    and steps[index - 1].checkpoint
                    and str(row.get("detail", "")).partition(";")[0] != "checkpoint_verified"
                )
                or (row.get("status") == "ok" and steps[index - 1].guards and row.get("detail") != "guarded_invoke")
                or (reports and reports[-1].status != "ok")
            ):
                break
            reports.append(parse_step_report(row, steps[index - 1].op))
    if (
        not isinstance(rows, list)
        or len(reports) != len(rows)
        or raw.get("total_steps", len(steps)) != len(steps)
        or stop not in VALID_STOP_REASONS
        or (not stop and (len(reports) != len(steps) or any(r.status != "ok" for r in reports)))
    ):
        raise ComputerError(
            "unavailable", "Invalid batch receipt. Effects unknown. Inspect before continuing, never replay."
        )
    return ActionOutcome(state, tuple(reports), cast(StopReason, stop), str(raw.get("warning", "")), len(steps))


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
        source_ref=str(raw.get("source_ref") or ""),
        patterns=tuple(str(p) for p in raw.get("patterns", ()) if p),
    )


def delta_base(state: DesktopState | None) -> str:
    if (
        state
        and state.view_id
        and state.target_window_id
        and state.elements
        and not state.truncated_elements
        and not state.observation_notes
        and "delta_view" in state.capabilities
    ):
        return state.elements[0].ref
    return ""


def parse_state(raw: Any, *, baseline: DesktopState | None = None) -> DesktopState:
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
    rows = raw.get("elements", ())
    items: list[UiElement] = []
    reused = 0
    for index, row in enumerate(rows):
        if not isinstance(row, Mapping):
            raise ComputerError("unavailable", "Malformed element. Request a full observation.")
        if "from" not in row:
            items.append(parse_element(row))
            continue
        if (
            baseline is None
            or not delta_base(baseline)
            or len(rows) != len(baseline.elements)
            or baseline.target_window_id != raw.get("target_window_id")
            or baseline.elements[index].ref != row["from"]
            or not row.get("ref")
            or row["ref"] == row["from"]
        ):
            raise ComputerError("unavailable", "Invalid delta base. Request a full observation.")
        items.append(
            replace(
                baseline.elements[index],
                ref=str(row["ref"]),
                source_ref=str(row.get("source_ref") or ""),
                changed=False,
            )
        )
        reused += 1
    elements = tuple(items)
    notes = tuple(str(n) for n in raw.get("observation_notes", ()) if n)
    targets = {e.window_id for e in elements}
    refresh = str(raw.get("refresh", ""))
    local_refresh = bool(raw.get("local_refresh", False)) or refresh.startswith("local:")
    return DesktopState(
        target_window_id=str(raw.get("target_window_id") or (targets.pop() if len(targets) == 1 else "")),
        platform=str(raw.get("platform", "")),
        display=display,
        active_window=active,
        windows=windows,
        elements=elements,
        refresh=refresh,
        local_refresh=local_refresh,
        delta_from=baseline.view_id if baseline and reused else "",
        reused=reused,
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
    if step.new_role:
        payload.update(new_role=step.new_role, new_name=step.new_name)
    if step.checkpoint:
        payload["checkpoint"] = True
    if step.guards and not step.expected_name:
        raise ComputerError("blocked", "Live checks require a named target.")
    if step.expected_name:
        payload["expected_name"] = step.expected_name
        payload["guards"] = [asdict(guard) for guard in step.guards]
    if step.match_role:
        payload["match_role"] = step.match_role
    if step.checked is not None:
        payload["checked"] = step.checked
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


def observe_params(request: ObserveRequest, capabilities: tuple[str, ...]) -> dict[str, Any]:
    params = asdict(request)
    params.pop("max_chars")
    if not request.follow_up:
        params.pop("follow_up")
    elif "continuous_capture" not in capabilities:
        raise ComputerError("blocked", "Upgrade the helper for a follow-up capture.")
    if not request.region:
        params.pop("region")
    elif "region" not in capabilities:
        raise ComputerError("blocked", "Upgrade the helper for window region capture.")
    return params


def decode_screenshot_sync(shot_raw: Mapping[str, Any], region: Bounds | None = None) -> ScreenshotOutcome:
    # Never interpret a silently ignored crop or an unexpected scale as local pixels.
    zoom = shot_raw.get("zoom", 1)
    if type(zoom) is not int or zoom != (2 if region else 1):
        raise ComputerError("unavailable", "Unexpected screenshot zoom. Refresh the window image.")
    if region and (shot_raw.get("width"), shot_raw.get("height")) != (region.width * zoom, region.height * zoom):
        raise ComputerError("unavailable", "Screenshot size does not match the requested region.")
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
        zoom=zoom,
    )


def classify_shutdown_outcome(
    *,
    done: bool,
    sent: bool,
    result: Mapping[str, Any] | None = None,
    exc: BaseException | None = None,
) -> ComputerError | None:
    """Return a cleanup ``ComputerError`` when shutdown failed or lacked confirmation, else ``None``.

    Once a ``shutdown`` request has been written (``sent=True``), only an explicit boolean
    ``{"shutdown": True}`` confirms clean input release; disconnects, non-True values, or
    timeouts report unconfirmed release, while explicit RPC cleanup errors pass through.
    A disconnect before writing ``shutdown`` (``sent=False``) treats the helper as already closed.
    """
    unconfirmed = ComputerError("unavailable", "Desktop helper exited without confirming clean shutdown/input release.")
    if not done:
        return unconfirmed
    if exc is None:
        return None if (isinstance(result, Mapping) and result.get("shutdown") is True) else unconfirmed
    if isinstance(exc, RpcReplyError):
        return ComputerError(exc.code, f"Desktop helper exited, but shutdown cleanup failed: {exc.message}")
    if isinstance(exc, ComputerError):
        if is_disconnect_error(exc.message):
            return unconfirmed if sent else None
        return ComputerError(exc.code, f"Desktop helper exited, but shutdown cleanup failed: {exc.message}")
    if isinstance(exc, (TimeoutError, OSError)):
        return unconfirmed
    raise exc


def forced_close_error(known: ComputerError | None, reason: str) -> ComputerError:
    """Build the cleanup error after outer forceful termination, preserving any known shutdown error."""
    if known is not None:
        return ComputerError(known.code, f"{known.message} (forcefully terminated: {reason})")
    return ComputerError(
        "unavailable",
        f"Desktop helper was forcefully terminated ({reason}) without confirming clean shutdown/input release.",
    )


async def settle_shutdown(
    rpc_coro: Awaitable[dict[str, Any]],
    exit_coro: Awaitable[bool],
    *,
    timeout: float,
    was_sent: Callable[[], bool],
    on_error: Callable[[ComputerError], None] | None = None,
) -> ComputerError | None:
    """Await ``shutdown`` RPC reply and process exit concurrently under one deadline."""
    deadline = time.monotonic() + timeout
    recorded: ComputerError | None = None

    def _remember(err: ComputerError) -> None:
        nonlocal recorded
        if recorded is None:
            recorded = err
            if on_error is not None:
                on_error(err)

    async def _run_rpc() -> dict[str, Any]:
        try:
            return await rpc_coro
        except RpcReplyError as exc:
            _remember(ComputerError(exc.code, f"Desktop helper exited, but shutdown cleanup failed: {exc.message}"))
            raise

    rpc_task: asyncio.Task[dict[str, Any]] = asyncio.ensure_future(_run_rpc())
    exit_task: asyncio.Task[bool] = asyncio.ensure_future(exit_coro)

    def _record_if_ready() -> ComputerError | None:
        if recorded is not None or not rpc_task.done() or rpc_task.cancelled():
            return recorded
        exc = rpc_task.exception()
        res = rpc_task.result() if exc is None else None
        if (err := classify_shutdown_outcome(done=True, sent=was_sent(), result=res, exc=exc)) is not None:
            _remember(err)
        return recorded

    try:
        while not (rpc_task.done() and exit_task.done()):
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            pending = {t for t in (rpc_task, exit_task) if not t.done()}
            await asyncio.wait(pending, timeout=remaining, return_when=asyncio.FIRST_COMPLETED)
            err = _record_if_ready()
            if exit_task.done() and not rpc_task.done():
                if (settle := min(0.15, max(0.0, deadline - time.monotonic()))) > 0:
                    await asyncio.wait({rpc_task}, timeout=settle)
                _record_if_ready()
                break
            if err is not None and not exit_task.done():
                if (settle := min(0.2, max(0.0, deadline - time.monotonic()))) > 0:
                    await asyncio.wait({exit_task}, timeout=settle)
                break
    finally:
        _record_if_ready()
        for task in (rpc_task, exit_task):
            if not task.done():
                task.cancel()
        with contextlib.suppress(BaseException):
            await asyncio.gather(rpc_task, exit_task, return_exceptions=True)
    if recorded is not None:
        return recorded
    rpc_done = rpc_task.done() and not rpc_task.cancelled()
    rpc_exc = rpc_task.exception() if rpc_done else None
    rpc_res = rpc_task.result() if (rpc_done and rpc_exc is None) else None
    return classify_shutdown_outcome(done=rpc_done, sent=was_sent(), result=rpc_res, exc=rpc_exc)
