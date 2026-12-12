# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Micro-batch action pipeline: executes 1-8 steps with 4 physical stop gates and occlusion checks."""

from __future__ import annotations

import asyncio
import contextlib
from collections.abc import Awaitable, Callable, Sequence
from typing import Any, Protocol
from urllib.parse import urlsplit

from ..cdp import CDPClient, CDPConnectionClosed
from ..protocol import ActionOutcome, BrowserError, DialogInfo, NormalizedStep, PageState, StepReport, StopReason
from .security import classify_navigation_warning

_KEY_DEFS: dict[str, tuple[str, str, int]] = {
    "enter": ("Enter", "Enter", 13),
    "tab": ("Tab", "Tab", 9),
    "escape": ("Escape", "Escape", 27),
    "esc": ("Escape", "Escape", 27),
    "backspace": ("Backspace", "Backspace", 8),
    "delete": ("Delete", "Delete", 46),
    "space": (" ", "Space", 32),
    "arrowup": ("ArrowUp", "ArrowUp", 38),
    "arrowdown": ("ArrowDown", "ArrowDown", 40),
    "arrowleft": ("ArrowLeft", "ArrowLeft", 37),
    "arrowright": ("ArrowRight", "ArrowRight", 39),
    "home": ("Home", "Home", 36),
    "end": ("End", "End", 35),
    "pageup": ("PageUp", "PageUp", 33),
    "pagedown": ("PageDown", "PageDown", 34),
}


def url_route_key(url: str) -> str:
    """Return ``scheme://netloc/path#fragment`` so path or hash-route changes stop the batch while pure query edits continue."""
    parts = urlsplit(url)
    return f"{parts.scheme.lower()}://{parts.netloc.lower()}{parts.path or '/'}#{parts.fragment}"


class PipelineTab(Protocol):
    session_id: str
    url: str
    doc_epoch: int
    dialog: DialogInfo | None


class PipelineHost(Protocol):
    @property
    def is_open(self) -> bool: ...

    def require_cdp(self) -> CDPClient: ...

    async def send_dialog_interruptible(
        self, tab: Any, method: str, params: dict[str, Any] | None = None, *, timeout: float = 5.0
    ) -> dict[str, Any] | None: ...

    async def ensure_active_focus(self, tab: Any) -> None: ...

    async def refresh_tab_meta(self, tab: Any) -> None: ...

    async def capture_state(self, tab: Any) -> PageState: ...

    def dialog_state(self, tab: Any) -> PageState: ...

    def has_open_dialog(self) -> bool: ...

    async def call_runtime(self, tab: Any, fn: str, *args: Any, timeout: float = 10.0) -> Any: ...

    async def call_on_ref(self, tab: Any, ref: str, fn: str, *args: Any) -> Any: ...

    async def sleep_interruptible(self, seconds: float) -> None: ...

    def begin_popup_tracking(self) -> None: ...

    def popup_opened(self) -> bool: ...

    async def wait_pending_attaches(self, *, timeout: float = 2.0) -> None: ...

    def end_popup_tracking(self) -> None: ...


async def dispatch_press_and_release(host: PipelineHost, tab: PipelineTab, x: float, y: float) -> None:
    for kind in ("mousePressed", "mouseReleased"):
        if host.has_open_dialog():
            return
        params: dict[str, Any] = {"type": kind, "x": x, "y": y, "button": "left", "clickCount": 1}
        await host.send_dialog_interruptible(tab, "Input.dispatchMouseEvent", params, timeout=5.0)
        if host.has_open_dialog():
            return


async def dispatch_click(host: PipelineHost, tab: PipelineTab, x: float, y: float) -> None:
    if host.has_open_dialog():
        return
    await host.send_dialog_interruptible(
        tab, "Input.dispatchMouseEvent", {"type": "mouseMoved", "x": x, "y": y}, timeout=5.0
    )
    if host.has_open_dialog():
        return
    await dispatch_press_and_release(host, tab, x, y)


def _verify_target_info(step: NormalizedStep, info: Any) -> tuple[float, float]:
    target = step.ref or step.selector
    if not isinstance(info, dict) or not info.get("found"):
        code = "stale_ref" if step.ref else "not_found"
        raise BrowserError(code, f"Target {target!r} was not found.")
    if not info.get("visible"):
        raise BrowserError("not_found", f"Target {target!r} is not visible.")
    if info.get("disabled"):
        raise BrowserError("bad_request", f"Target {target!r} is disabled.")
    if step.op == "click" and info.get("occluded"):
        blocker = str(info.get("occludedBy") or "another element")
        raise BrowserError(
            "occluded",
            f"Target {target!r} is occluded by {blocker}; inspect [VIEW] for the covering overlay instead of repeating this click.",
        )
    return float(info["x"]), float(info["y"])


async def _press_key(host: PipelineHost, tab: PipelineTab, raw_key: str) -> None:
    key, code, vk = _KEY_DEFS.get(raw_key.strip().lower(), (raw_key, raw_key, 0))
    payload: dict[str, Any] = {"type": "keyDown", "key": key, "code": code}
    if vk:
        payload["windowsVirtualKeyCode"] = vk
    if len(key) == 1:
        payload["text"] = key
    await host.send_dialog_interruptible(tab, "Input.dispatchKeyEvent", payload, timeout=5.0)
    if host.has_open_dialog():
        return
    up = dict(payload)
    up["type"] = "keyUp"
    up.pop("text", None)
    await host.send_dialog_interruptible(tab, "Input.dispatchKeyEvent", up, timeout=5.0)


async def _call_target(
    host: PipelineHost, tab: PipelineTab, step: NormalizedStep, ref_fn: str, sel_fn: str, *args: Any
) -> Any:
    """Unified target dispatch: every op accepting ``ref`` routes through ``call_on_ref``."""
    if step.ref:
        return await host.call_on_ref(tab, step.ref, ref_fn, *args)
    return await host.call_runtime(tab, sel_fn, step.selector, *args)


async def _wait_step(host: PipelineHost, tab: PipelineTab, step: NormalizedStep) -> None:
    until = step.until or ("visible" if step.ref or step.selector else "text")
    try:
        async with asyncio.timeout(step.timeout_ms / 1000.0):
            await _poll_condition(host, tab, step, until)
    except TimeoutError as exc:
        raise BrowserError("timeout", f"Timed out after {step.timeout_ms}ms waiting for {until}.") from exc


async def _poll_condition(host: PipelineHost, tab: PipelineTab, step: NormalizedStep, until: str) -> None:
    while True:
        if not host.is_open:
            raise CDPConnectionClosed("Browser closed while waiting.")
        if host.has_open_dialog():
            return
        if step.ref:
            try:
                matched = await host.call_on_ref(tab, step.ref, "checkWaitOn", until, step.value)
            except BrowserError as exc:
                if exc.code == "stale_ref" and until == "gone":
                    return
                raise
        else:
            matched = await host.call_runtime(tab, "checkWait", until, step.selector, step.value, timeout=3.0)
        if host.has_open_dialog() or matched:
            return
        await host.sleep_interruptible(0.05)


async def _run_step(host: PipelineHost, tab: PipelineTab, step: NormalizedStep) -> None:
    if step.op == "click_xy":
        x = 0.0 if step.x is None else step.x
        y = 0.0 if step.y is None else step.y
        await dispatch_click(host, tab, x, y)
        return
    if step.op in {"click", "hover"}:
        bound_token = ""
        try:
            if step.ref:
                info = await host.call_on_ref(tab, step.ref, "inspectElement")
            elif step.op == "click":
                info = await host.call_runtime(tab, "bindSelector", step.selector)
                if isinstance(info, dict) and info.get("token"):
                    bound_token = str(info["token"])
            else:
                info = await host.call_runtime(tab, "inspectSelector", step.selector)
            if host.has_open_dialog():
                return
            x, y = _verify_target_info(step, info)
            await host.send_dialog_interruptible(
                tab, "Input.dispatchMouseEvent", {"type": "mouseMoved", "x": x, "y": y}, timeout=5.0
            )
            if step.op == "hover" or host.has_open_dialog():
                return
            post_info = (
                await host.call_on_ref(tab, step.ref, "inspectElement")
                if step.ref
                else await host.call_runtime(tab, "reinspectBound", bound_token)
            )
            if host.has_open_dialog():
                return
            px, py = _verify_target_info(step, post_info)
            await host.ensure_active_focus(tab)
            if host.has_open_dialog():
                return
            await dispatch_press_and_release(host, tab, px, py)
            return
        finally:
            if bound_token and not host.has_open_dialog() and host.is_open:
                with contextlib.suppress(BrowserError):
                    await host.call_runtime(tab, "releaseBound", bound_token, timeout=2.0)
    if step.op == "fill":
        res = await _call_target(host, tab, step, "fillElement", "fillSelector", step.value, step.clear)
        if host.has_open_dialog():
            return
        if not isinstance(res, dict) or not res.get("ok"):
            err = str((res or {}).get("error") or "not_found")
            if err == "bad_request":
                code = "bad_request"
            elif err == "not_visible":
                code = "not_found"
            else:
                code = "stale_ref" if step.ref else "not_found"
            raise BrowserError(code, str((res or {}).get("message") or "fill failed."))
        return
    if step.op == "select":
        res = await _call_target(host, tab, step, "selectElement", "selectSelector", step.value)
        if host.has_open_dialog():
            return
        if not isinstance(res, dict) or not res.get("ok"):
            err = str((res or {}).get("error") or "not_found")
            if err == "bad_request":
                code = "bad_request"
            elif err == "not_visible":
                code = "not_found"
            else:
                code = (
                    "stale_ref"
                    if step.ref and "not connected" in str((res or {}).get("message") or "")
                    else "not_found"
                )
            raise BrowserError(code, str((res or {}).get("message") or "select failed."))
        return
    if step.op == "scroll":
        res = (
            await host.call_on_ref(tab, step.ref, "scrollElement")
            if step.ref
            else await host.call_runtime(tab, "scrollTarget", step.selector, step.direction)
        )
        if host.has_open_dialog():
            return
        if not isinstance(res, dict) or not res.get("ok"):
            raise BrowserError(
                "stale_ref" if step.ref else "not_found", str((res or {}).get("message") or "scroll failed.")
            )
        return
    if step.op == "press":
        await _press_key(host, tab, step.value)
        return
    if step.op == "wait":
        await _wait_step(host, tab, step)


async def execute_batch(
    host: PipelineHost,
    tab: PipelineTab,
    steps: Sequence[NormalizedStep],
    *,
    run_step: Callable[[PipelineHost, PipelineTab, NormalizedStep], Awaitable[None]] = _run_step,
) -> ActionOutcome:
    """Execute 1-8 steps with fail-fast stop on dialog, popup, route change, or step error."""
    await host.refresh_tab_meta(tab)
    start_route = url_route_key(tab.url)
    start_doc_epoch = tab.doc_epoch
    reports: list[StepReport] = []
    stop_reason: StopReason = ""
    nav_changed = False
    host.begin_popup_tracking()
    try:
        for idx, step in enumerate(steps, 1):
            if host.has_open_dialog():
                stop_reason = "dialog_opened"
                break
            if nav_changed and step.op != "wait":
                break
            target = step.ref or step.selector or (f"({step.x},{step.y})" if step.x is not None else step.value)
            try:
                await host.ensure_active_focus(tab)
                if host.has_open_dialog():
                    stop_reason = "dialog_opened"
                    break
                await run_step(host, tab, step)
                reports.append(StepReport(idx, step.op, "ok", target))
            except CDPConnectionClosed:
                raise
            except BrowserError as exc:
                if exc.code == "unavailable" and not host.is_open:
                    raise
                # A lost input acknowledgement does not undo an observed popup or dialog.
                # Preserve the timeout and the physical stop signal without repeating the action.
                uncertain = exc.code == "timeout" and step.op in {"click", "click_xy", "press", "fill", "select"}
                if uncertain and not host.has_open_dialog():
                    await host.wait_pending_attaches()
                reports.append(
                    StepReport(
                        idx, step.op, "uncertain" if uncertain else "error", target, exc.message, error_code=exc.code
                    )
                )
                if host.has_open_dialog():
                    stop_reason = "dialog_opened"
                elif host.popup_opened():
                    stop_reason = "popup_opened"
                else:
                    stop_reason = "step_failed"
                break
            if host.has_open_dialog():
                stop_reason = "dialog_opened"
                break
            if step.op in {"click", "click_xy", "press"}:
                await host.sleep_interruptible(0.08)
                await host.wait_pending_attaches()
            if host.has_open_dialog():
                stop_reason = "dialog_opened"
                break
            if host.popup_opened():
                stop_reason = "popup_opened"
                break
            await host.refresh_tab_meta(tab)
            if tab.doc_epoch != start_doc_epoch or url_route_key(tab.url) != start_route:
                if nav_changed:
                    stop_reason = "navigation_changed"
                    break
                nav_changed = True
                if idx >= len(steps) or steps[idx].op != "wait":
                    stop_reason = "navigation_changed"
                    break
        if nav_changed and not stop_reason:
            stop_reason = "navigation_changed"
    finally:
        host.end_popup_tracking()
    state = await host.capture_state(tab) if not host.has_open_dialog() else host.dialog_state(tab)
    warning = (
        classify_navigation_warning(state)
        if not host.has_open_dialog()
        and (stop_reason == "navigation_changed" or (state.http_status is not None and state.http_status >= 400))
        else ""
    )
    return ActionOutcome(
        state=state, steps=tuple(reports), stop_reason=stop_reason, warning=warning, total_steps=len(steps)
    )
