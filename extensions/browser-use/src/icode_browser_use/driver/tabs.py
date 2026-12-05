# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Per-tab state and isolated-world JavaScript bridge (keeps helpers unreachable by page scripts)."""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from ..cdp import CDPClient, LaunchResult, cleanup_profile
from ..protocol import BrowserError, DialogInfo, ErrorCode
from .observe import RefTable

logger = logging.getLogger(__name__)
_DOM_RUNTIME_JS = (Path(__file__).resolve().parent.parent / "dom_runtime.js").read_text(encoding="utf-8")
_ISOLATED_WORLD_NAME = "icode_browser_v2"


@dataclass
class TabState:
    tab_id: str
    target_id: str
    session_id: str
    main_frame_id: str = ""
    url: str = "about:blank"
    title: str = ""
    doc_epoch: int = 1
    isolated_context_id: int | None = None
    dom_ready: asyncio.Event = field(default_factory=asyncio.Event)
    nav_error: tuple[ErrorCode, str] | None = None
    http_status: int | None = None
    dialog: DialogInfo | None = None
    dialog_event: asyncio.Event = field(default_factory=asyncio.Event)
    crashed: bool = False
    crash_reason: str = ""

    def __post_init__(self) -> None:
        if not self.main_frame_id:
            self.main_frame_id = self.target_id

    def consume_nav_error(self) -> tuple[ErrorCode, str] | None:
        err = self.nav_error
        self.nav_error = None
        return err

    def invalidate_context(self) -> None:
        self.isolated_context_id = None

    def apply_target_info(self, info: dict[str, Any]) -> None:
        if info.get("url"):
            self.url = str(info["url"])
        if "title" in info:
            self.title = str(info.get("title") or "")

    def apply_document_response(self, params: dict[str, Any]) -> None:
        frame_id = str(params.get("frameId") or "")
        if frame_id and frame_id != self.main_frame_id:
            return
        status = (params.get("response") or {}).get("status")
        if isinstance(status, int) and not isinstance(status, bool):
            self.http_status = status

    def apply_main_frame_nav(self, frame: dict[str, Any]) -> None:
        if frame.get("id"):
            self.main_frame_id = str(frame["id"])
        if frame.get("url"):
            self.url = str(frame["url"])
        self.doc_epoch += 1
        self.invalidate_context()

    def mark_crashed(self, reason: str) -> None:
        self.crashed = True
        self.crash_reason = reason or "crashed"
        self.invalidate_context()
        self.dom_ready.set()


def _is_stale_context_error(exc: BrowserError) -> bool:
    msg = exc.message.lower()
    return "cannot find context" in msg or "execution context" in msg or "inspected target navigated" in msg


async def ensure_isolated_context(cdp: CDPClient, tab: TabState) -> int:
    """Create (or reuse) an isolated execution world on *tab*'s main frame and load ``dom_runtime.js``."""
    if tab.isolated_context_id is not None:
        return tab.isolated_context_id
    frame_id = tab.main_frame_id
    if not frame_id:
        tree = await cdp.send("Page.getFrameTree", session_id=tab.session_id, timeout=5.0)
        frame_id = str(((tree.get("frameTree") or {}).get("frame") or {}).get("id") or tab.target_id)
        tab.main_frame_id = frame_id
    world = await cdp.send(
        "Page.createIsolatedWorld",
        {"frameId": frame_id, "worldName": _ISOLATED_WORLD_NAME, "grantUniveralAccess": False},
        session_id=tab.session_id,
        timeout=5.0,
    )
    ctx_id = world.get("executionContextId")
    if not isinstance(ctx_id, int) or isinstance(ctx_id, bool):
        raise BrowserError("unavailable", "Chrome did not return an isolated executionContextId.")
    res = await cdp.send(
        "Runtime.evaluate",
        {"expression": _DOM_RUNTIME_JS, "contextId": ctx_id, "returnByValue": True},
        session_id=tab.session_id,
        timeout=5.0,
    )
    if "exceptionDetails" in res:
        raise BrowserError("unavailable", "Failed to initialize isolated DOM runtime.")
    tab.isolated_context_id = ctx_id
    return ctx_id


def _format_js_exception(details: dict[str, Any]) -> str:
    """Extract the first line of CDP ``exceptionDetails.exception.description`` instead of bare 'Uncaught'."""
    exc_obj = details.get("exception")
    if isinstance(exc_obj, dict):
        raw = str(exc_obj.get("description") or exc_obj.get("value") or "")
        first_line = " ".join(raw.splitlines()[:1]).strip()
        if first_line:
            return first_line[:200]
    return str(details.get("text") or "JavaScript evaluation error")[:200]


async def eval_isolated(cdp: CDPClient, tab: TabState, expr: str, *, timeout: float = 10.0) -> Any:
    """Evaluate *expr* inside *tab*'s isolated world, recreating the world once on navigation races."""
    for attempt in range(2):
        ctx_id = await ensure_isolated_context(cdp, tab)
        try:
            res = await cdp.send(
                "Runtime.evaluate",
                {"expression": expr, "contextId": ctx_id, "returnByValue": True, "awaitPromise": True},
                session_id=tab.session_id,
                timeout=timeout,
            )
        except BrowserError as exc:
            if attempt == 0 and _is_stale_context_error(exc):
                tab.invalidate_context()
                continue
            raise
        if "exceptionDetails" in res:
            desc = _format_js_exception(res["exceptionDetails"])
            if attempt == 0 and "not defined" in desc.lower():
                tab.invalidate_context()
                continue
            raise BrowserError("bad_request", desc)
        return res.get("result", {}).get("value")
    raise BrowserError("unavailable", "Isolated execution context could not be stabilized.")


def _consume_exception(task: asyncio.Future[Any]) -> None:
    if not task.cancelled():
        task.exception()


def signal_event_threadsafe(loop: asyncio.AbstractEventLoop | None, event: asyncio.Event) -> None:
    """Set *event* safely from either its owning event-loop thread or a worker thread."""
    if event.is_set():
        return
    if loop is None or loop.is_closed():
        event.set()
        return
    try:
        running = asyncio.get_running_loop()
    except RuntimeError:
        running = None
    if running is loop:
        event.set()
    else:
        with contextlib.suppress(RuntimeError):
            loop.call_soon_threadsafe(event.set)


async def cleanup_cdp_and_launch(cdp: CDPClient | None, launch: LaunchResult | None) -> bool:
    """Gracefully close CDP, wait/kill the browser process tree, and delete its temp profile. Returns True if exited."""
    if cdp is not None and not cdp.closed:
        with contextlib.suppress(Exception):
            await cdp.send("Browser.close", timeout=1.5)
            await cdp.aclose()
    if launch is None:
        return True
    if not await launch.child.wait_for_exit(timeout=2.0):
        await launch.child.terminate_tree(timeout=2.0)
    if not launch.child.alive:
        await asyncio.to_thread(cleanup_profile, launch.profile_dir)
        return True
    return False


async def await_dialog_interruptible(tab: TabState, coro: Any, *, dialog_event: asyncio.Event | None = None) -> Any:
    """Race *coro* against *dialog_event* (or ``tab.dialog_event``) and settle *coro* on dialog or cancel."""
    ev = dialog_event if dialog_event is not None else tab.dialog_event
    if tab.dialog is not None or ev.is_set():
        with contextlib.suppress(BaseException):
            coro.close()
        return None
    cmd_task: asyncio.Task[Any] = asyncio.create_task(coro)
    cmd_task.add_done_callback(_consume_exception)
    dlg_task = asyncio.create_task(ev.wait())
    try:
        done, _ = await asyncio.wait({cmd_task, dlg_task}, return_when=asyncio.FIRST_COMPLETED)
        if cmd_task in done:
            return cmd_task.result()
        cmd_task.cancel()
        with contextlib.suppress(BaseException):
            await cmd_task
        return None
    finally:
        if not dlg_task.done():
            dlg_task.cancel()
        if not cmd_task.done():
            cmd_task.cancel()
            with contextlib.suppress(BaseException):
                await cmd_task


async def call_runtime(
    cdp: CDPClient,
    tab: TabState,
    fn: str,
    *args: Any,
    timeout: float = 10.0,
    dialog_event: asyncio.Event | None = None,
) -> Any:
    encoded = ", ".join(json.dumps(arg, ensure_ascii=False) for arg in args)
    return await await_dialog_interruptible(
        tab,
        eval_isolated(cdp, tab, f"globalThis.__icodeBrowserV2.{fn}({encoded})", timeout=timeout),
        dialog_event=dialog_event,
    )


async def call_on_ref(
    cdp: CDPClient,
    tab: TabState,
    refs: RefTable,
    ref: str,
    fn: str,
    *args: Any,
    dialog_event: asyncio.Event | None = None,
) -> Any:
    """Resolve scoped *ref* into *tab*'s isolated world and invoke ``__icodeBrowserV2.<fn>(el, ...)``."""
    ev = dialog_event if dialog_event is not None else tab.dialog_event
    if tab.dialog is not None or ev.is_set():
        return None
    backend_id = refs.resolve(ref, tab_id=tab.tab_id, doc_epoch=tab.doc_epoch)
    ctx_id = await await_dialog_interruptible(tab, ensure_isolated_context(cdp, tab), dialog_event=ev)
    if ctx_id is None:
        return None
    try:
        resolved = await await_dialog_interruptible(
            tab,
            cdp.send(
                "DOM.resolveNode",
                {"backendNodeId": backend_id, "executionContextId": ctx_id},
                session_id=tab.session_id,
                timeout=5.0,
            ),
            dialog_event=ev,
        )
    except BrowserError as exc:
        raise BrowserError("stale_ref", f"Element ref {ref!r} is stale; read the latest [VIEW].") from exc
    if resolved is None:
        return None
    obj_id = str((resolved.get("object") or {}).get("objectId") or "")
    if not obj_id:
        raise BrowserError("stale_ref", f"Element ref {ref!r} could not be resolved; read the latest [VIEW].")

    async def _release_object() -> None:
        with contextlib.suppress(Exception):
            await cdp.send("Runtime.releaseObject", {"objectId": obj_id}, session_id=tab.session_id, timeout=1.0)

    try:
        res = await await_dialog_interruptible(
            tab,
            cdp.send(
                "Runtime.callFunctionOn",
                {
                    "objectId": obj_id,
                    "functionDeclaration": f"function(...a) {{ return globalThis.__icodeBrowserV2.{fn}(this, ...a); }}",
                    "arguments": [{"value": a} for a in args],
                    "returnByValue": True,
                },
                session_id=tab.session_id,
                timeout=8.0,
            ),
            dialog_event=ev,
        )
        if res is None:
            return None
        if "exceptionDetails" in res:
            raise BrowserError("stale_ref", f"Element ref {ref!r} failed evaluation; read the latest [VIEW].")
        return res.get("result", {}).get("value")
    finally:
        if not cdp.closed and tab.dialog is None and not ev.is_set():
            cur = asyncio.current_task()
            if cur is not None and cur.cancelling() > 0:
                release_task = asyncio.create_task(_release_object())
                release_task.add_done_callback(_consume_exception)
            else:
                await _release_object()


async def settle_after_nav(
    cdp: CDPClient,
    tab: TabState,
    *,
    wait_dom_event: bool,
    is_closing: Callable[[], bool],
    sleep: Callable[[float], Awaitable[None]],
    dialog_event: asyncio.Event | None = None,
) -> None:
    """Wait for DOM ready and quiet resource ticks after navigation, raising any captured nav error."""
    ev = dialog_event if dialog_event is not None else tab.dialog_event
    if tab.dialog is not None or ev.is_set():
        return
    if wait_dom_event:
        with contextlib.suppress(TimeoutError):
            await await_dialog_interruptible(tab, asyncio.wait_for(tab.dom_ready.wait(), timeout=5.0), dialog_event=ev)
        if tab.dialog is not None or ev.is_set():
            return
    if nav_err := tab.consume_nav_error():
        raise BrowserError(nav_err[0], nav_err[1])
    deadline = time.monotonic() + (1.2 if wait_dom_event else 0.8)
    last_res = -1
    quiet_ticks = 0
    while time.monotonic() < deadline and not is_closing() and tab.dialog is None and not ev.is_set():
        try:
            probe = await call_runtime(cdp, tab, "navReadiness", timeout=2.0, dialog_event=ev)
        except BrowserError:
            probe = None
        if tab.dialog is not None or ev.is_set():
            return
        if isinstance(probe, dict) and probe.get("ready"):
            if not wait_dom_event:
                await sleep(0.05)
                return
            res_count = int(probe.get("resources") or 0)
            if res_count == last_res:
                quiet_ticks += 1
                if quiet_ticks >= 3:
                    return
            else:
                last_res = res_count
                quiet_ticks = 0
        await sleep(0.06)


_IFRAME_AUTO_ATTACH_PARAMS: dict[str, Any] = {
    "autoAttach": True,
    "waitForDebuggerOnStart": True,
    "flatten": True,
    "filter": [{"type": "iframe"}],
}


async def install_navigation_fetch_guard(
    cdp: CDPClient, target_id: str, session_id: str, *, close_on_fail: bool = True
) -> str | None:
    """Install Document-level Fetch interception fail-closed; returns an error string if setup failed."""
    try:
        await cdp.send(
            "Fetch.enable",
            {"patterns": [{"resourceType": "Document", "requestStage": "Request"}]},
            session_id=session_id,
            timeout=5.0,
        )
    except BrowserError as exc:
        logger.error("Failed to install Document Fetch guard on target %s: %s", target_id, exc.message)
        if close_on_fail:
            with contextlib.suppress(BrowserError):
                await cdp.send("Target.closeTarget", {"targetId": target_id}, timeout=2.0)
        return f"Failed to install navigation guard: {exc.message}"
    return None


async def enable_iframe_session(cdp: CDPClient, target_id: str, session_id: str, *, waiting_for_debugger: bool) -> None:
    """Pipeline recursive OOPIF auto-attach before resuming an attached iframe target."""
    calls: list[Awaitable[Any]] = [
        cdp.send("Target.setAutoAttach", _IFRAME_AUTO_ATTACH_PARAMS, session_id=session_id, timeout=2.5),
    ]
    if waiting_for_debugger:
        calls.append(cdp.send("Runtime.runIfWaitingForDebugger", session_id=session_id, timeout=3.0))
    results = await asyncio.gather(*calls, return_exceptions=True)
    if waiting_for_debugger and isinstance(results[-1], BrowserError):
        logger.warning("Failed to resume attached iframe target %s: %s", target_id, results[-1].message)


async def enable_page_session(cdp: CDPClient, target_id: str, session_id: str, *, waiting_for_debugger: bool) -> None:
    """Pipeline Page/Network/OOPIF enables ahead of runIfWaitingForDebugger in FIFO wire order.

    Chromium processes session CDP commands in arrival order while requiring ``runIfWaitingForDebugger``
    to unblock renderer-side agents like ``Network.enable``; pipelining them in one gather avoids
    deadlocking ``Network.enable`` while ensuring Page/Network are armed before page scripts run.
    """
    calls: list[Awaitable[Any]] = [
        cdp.send("Page.enable", {}, session_id=session_id, timeout=2.5),
        cdp.send(
            "Network.enable",
            {"maxTotalBufferSize": 0, "maxResourceBufferSize": 0},
            session_id=session_id,
            timeout=2.5,
        ),
        cdp.send("Target.setAutoAttach", _IFRAME_AUTO_ATTACH_PARAMS, session_id=session_id, timeout=2.5),
    ]
    if waiting_for_debugger:
        calls.append(cdp.send("Runtime.runIfWaitingForDebugger", session_id=session_id, timeout=3.0))
    results = await asyncio.gather(*calls, return_exceptions=True)
    if waiting_for_debugger and isinstance(results[-1], BrowserError):
        logger.warning("Failed to resume attached target %s: %s", target_id, results[-1].message)
