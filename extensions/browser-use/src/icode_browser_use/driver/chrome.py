# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Owned Chrome driver implementing ``protocol.BrowserDriver`` over minimal stdlib CDP."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any

from ..cdp import CDPClient, CDPConnectionClosed, LaunchResult, cleanup_profile, launch_chrome
from ..policy import BrowserConfig, Owner
from ..protocol import (
    ActionOutcome,
    BrowserError,
    DialogInfo,
    ErrorCode,
    GotoAction,
    NormalizedStep,
    PageState,
    QueryOutcome,
    QueryRequest,
    ReadOutcome,
    ReadRequest,
    ScreenshotOutcome,
    TabAction,
    TabInfo,
)
from .observe import RefTable, capture_page_state, capture_screenshot, query_dom_outcome, read_text_outcome
from .pipeline import execute_batch
from .security import check_url_and_dns, classify_navigation_warning
from .tabs import TabState, await_dialog_interruptible, call_on_ref, call_runtime, settle_after_nav

logger = logging.getLogger(__name__)


class ChromeDriver:
    """One owned Chrome process driven via ``cdp.CDPClient`` and isolated-world ``dom_runtime.js``."""

    def __init__(self, owner: Owner, config: BrowserConfig) -> None:
        self._owner = owner
        self._config = config
        self._launch: LaunchResult | None = None
        self._cdp: CDPClient | None = None
        self._on_disconnect: Callable[[], None] | None = None
        self._refs = RefTable()
        self._tabs: dict[str, TabState] = {}
        self._session_to_tab: dict[str, TabState] = {}
        self._tab_order: list[str] = []
        self._next_tab_num = 1
        self._active_tab_id = ""
        self._last_state: PageState | None = None
        self._closing = False
        self._closed = False
        self._close_event = asyncio.Event()
        self._start_task: asyncio.Task[Any] | None = None
        self._tracking_popups = False
        self._popup_opened = False
        self._pending_attaches = 0
        self._attach_idle_event = asyncio.Event()
        self._attach_idle_event.set()
        self._first_tab_event = asyncio.Event()
        self._attach_error = ""

    @property
    def is_open(self) -> bool:
        """Reflect real OS process exit during teardown so Registry never returns quota early."""
        if self._launch is None:
            return False
        if self._closing:
            return self._launch.child.alive
        return not self._closed and self._cdp is not None and not self._cdp.closed and self._launch.child.alive

    @property
    def pid(self) -> int | None:
        return self._launch.child.pid if self._launch is not None else None

    @property
    def profile_dir(self) -> Path | None:
        return self._launch.profile_dir if self._launch is not None else None

    def peek_state(self) -> PageState | None:
        if not self.is_open:
            return None
        tab = self._tabs.get(self._active_tab_id)
        if tab is not None and tab.dialog is not None:
            if self._last_state is not None:
                return PageState(
                    url=self._last_state.url,
                    title=self._last_state.title,
                    tabs=self._tab_infos(),
                    dialog=tab.dialog,
                    elements=self._last_state.elements,
                    headings=self._last_state.headings,
                    offscreen_count=self._last_state.offscreen_count,
                )
            return PageState(url=tab.url, title=tab.title, tabs=self._tab_infos(), dialog=tab.dialog)
        return self._last_state

    def _bind_launch(self, launch: LaunchResult) -> None:
        self._launch = launch

    async def start(self, *, on_disconnect: Callable[[], None] | None = None) -> None:
        self._on_disconnect = on_disconnect
        self._start_task = asyncio.current_task()
        ready_timeout = min(20.0, self._config.start_timeout) if self._config.start_timeout > 0 else 20.0
        try:
            if self._closing:
                raise BrowserError("unavailable", "Browser closed before startup completed.")
            self._launch = await launch_chrome(
                executable=self._config.executable,
                headless=self._config.headless,
                ready_timeout=ready_timeout,
                on_spawn=self._bind_launch,
            )
            if self._closing:
                raise BrowserError("unavailable", "Browser closed during startup.")
            cdp = await CDPClient.connect(
                self._launch.browser_ws,
                open_timeout=min(10.0, ready_timeout),
                on_disconnect=self._handle_cdp_disconnect,
            )
            self._cdp = cdp
            cdp.on("Target.attachedToTarget", self._on_target_attached)
            cdp.on("Target.detachedFromTarget", self._on_target_detached)
            cdp.on("Target.targetInfoChanged", self._on_target_info_changed)
            cdp.on("Fetch.requestPaused", self._on_fetch_paused)
            cdp.on("Network.responseReceived", self._on_response_received)
            cdp.on("Page.domContentEventFired", self._on_dom_content)
            cdp.on("Page.frameNavigated", self._on_frame_navigated)
            cdp.on("Page.navigatedWithinDocument", self._on_same_doc_nav)
            cdp.on("Page.javascriptDialogOpening", self._on_dialog_opening)
            cdp.on("Page.javascriptDialogClosed", self._on_dialog_closed)

            await cdp.send(
                "Target.setAutoAttach",
                {
                    "autoAttach": True,
                    "waitForDebuggerOnStart": True,
                    "flatten": True,
                    "filter": [{"type": "page"}],
                },
            )
            try:
                await asyncio.wait_for(self._first_tab_event.wait(), timeout=3.0)
            except TimeoutError:
                await cdp.send("Target.createTarget", {"url": "about:blank"})
                await asyncio.wait_for(self._first_tab_event.wait(), timeout=3.0)
            if self._attach_error:
                raise BrowserError("unavailable", self._attach_error)
            if self._closing:
                raise BrowserError("unavailable", "Browser closed during startup.")
            tab = self._require_active_tab()
            self._last_state = PageState(url=tab.url, title=tab.title, tabs=self._tab_infos())
        except BaseException:
            await self._cleanup_async()
            raise
        finally:
            self._start_task = None

    def _handle_cdp_disconnect(self) -> None:
        self._closed = True
        self._close_event.set()
        if not self._closing and self._on_disconnect is not None:
            self._on_disconnect()

    async def close(self) -> None:
        self._closing = True
        self._close_event.set()
        start_task = self._start_task
        if start_task is not None and not start_task.done() and start_task is not asyncio.current_task():
            start_task.cancel()
            with contextlib.suppress(BaseException):
                await asyncio.wait_for(asyncio.shield(start_task), timeout=2.0)
        await self._cleanup_async()

    async def _cleanup_async(self) -> None:
        cdp, self._cdp = self._cdp, None
        if cdp is not None and not cdp.closed:
            with contextlib.suppress(Exception):
                await cdp.send("Browser.close", timeout=1.5)
                await cdp.aclose()
        if (launch := self._launch) is None:
            self._closed = True
            return
        if not await launch.child.wait_for_exit(timeout=2.0):
            await launch.child.terminate_tree(timeout=2.0)
        if not launch.child.alive:
            await asyncio.to_thread(cleanup_profile, launch.profile_dir)
            self._closed = True

    def terminate_sync(self) -> None:
        self._closing = True
        self._close_event.set()
        if (launch := self._launch) is None:
            self._closed = True
            return
        launch.child.terminate_tree_sync(timeout=1.5)
        if not launch.child.alive:
            cleanup_profile(launch.profile_dir)
            self._closed = True

    # --- CDP event handlers -------------------------------------------------------------------------------

    async def _on_target_attached(self, params: dict[str, Any], _sid: str | None) -> None:
        info = params.get("targetInfo") or {}
        if not isinstance(info, dict) or info.get("type") != "page":
            return
        session_id = str(params.get("sessionId") or "")
        target_id = str(info.get("targetId") or "")
        if not session_id or not target_id or session_id in self._session_to_tab:
            return
        cdp = self._cdp
        if cdp is None or cdp.closed:
            return

        self._pending_attaches += 1
        self._attach_idle_event.clear()
        try:
            # Fail-closed: Document-level Fetch interception (browser-side) MUST succeed BEFORE releasing
            # the debugger pause. Page.enable runs in the renderer and must follow runIfWaitingForDebugger.
            try:
                await cdp.send(
                    "Fetch.enable",
                    {"patterns": [{"resourceType": "Document", "requestStage": "Request"}]},
                    session_id=session_id,
                    timeout=5.0,
                )
            except BrowserError as exc:
                logger.error("Failed to install Document Fetch guard on target %s: %s", target_id, exc.message)
                self._attach_error = f"Failed to install navigation guard: {exc.message}"
                with contextlib.suppress(BrowserError):
                    await cdp.send("Target.closeTarget", {"targetId": target_id}, timeout=2.0)
                self._first_tab_event.set()
                return

            tab_id = f"t{self._next_tab_num}"
            self._next_tab_num += 1
            tab = TabState(
                tab_id=tab_id,
                target_id=target_id,
                session_id=session_id,
                url=str(info.get("url") or "about:blank"),
                title=str(info.get("title") or ""),
            )
            self._tabs[tab_id] = tab
            self._session_to_tab[session_id] = tab
            self._tab_order.append(tab_id)
            if not self._active_tab_id:
                self._active_tab_id = tab_id

            if params.get("waitingForDebugger"):
                try:
                    await cdp.send("Runtime.runIfWaitingForDebugger", session_id=session_id, timeout=5.0)
                except BrowserError as exc:
                    logger.warning("Failed to resume attached target %s: %s", target_id, exc.message)
            with contextlib.suppress(BrowserError):
                await cdp.send("Page.enable", {}, session_id=session_id, timeout=5.0)
                await cdp.send(
                    "Network.enable",
                    {"maxTotalBufferSize": 0, "maxResourceBufferSize": 0},
                    session_id=session_id,
                    timeout=5.0,
                )
            if self._tracking_popups:
                self._popup_opened = True
            self._first_tab_event.set()
        finally:
            self._pending_attaches = max(0, self._pending_attaches - 1)
            if self._pending_attaches == 0:
                self._attach_idle_event.set()

    async def _on_target_detached(self, params: dict[str, Any], _sid: str | None) -> None:
        session_id = str(params.get("sessionId") or "")
        tab = self._session_to_tab.pop(session_id, None)
        if tab is None:
            return
        self._tabs.pop(tab.tab_id, None)
        self._refs.prune_tab(tab.tab_id)
        with contextlib.suppress(ValueError):
            self._tab_order.remove(tab.tab_id)
        if self._active_tab_id == tab.tab_id:
            self._active_tab_id = self._tab_order[-1] if self._tab_order else ""

    async def _on_target_info_changed(self, params: dict[str, Any], _sid: str | None) -> None:
        info = params.get("targetInfo") or {}
        target_id = str(info.get("targetId") or "")
        for tab in self._tabs.values():
            if tab.target_id == target_id:
                if info.get("url"):
                    tab.url = str(info["url"])
                if "title" in info:
                    tab.title = str(info.get("title") or "")
                break

    async def _on_fetch_paused(self, params: dict[str, Any], session_id: str | None) -> None:
        cdp, request_id = self._cdp, str(params.get("requestId") or "")
        if cdp is None or cdp.closed or not request_id or not session_id:
            return
        url = str((params.get("request") or {}).get("url") or "")
        nav_error: tuple[ErrorCode, str] | None = None
        if url and url != "about:blank":
            try:
                await check_url_and_dns(url, self._config.allowed_origins)
            except BrowserError as exc:
                nav_error = (exc.code, exc.message)
        tab, frame_id = self._session_to_tab.get(session_id), str(params.get("frameId") or "")
        is_main = tab is not None and (not frame_id or frame_id == tab.main_frame_id)
        if nav_error is not None:
            if is_main and tab is not None:
                tab.nav_error = nav_error
            with contextlib.suppress(BrowserError):
                await cdp.send(
                    "Fetch.failRequest",
                    {"requestId": request_id, "errorReason": "BlockedByClient"},
                    session_id=session_id,
                    timeout=5.0,
                )
            return
        if is_main and tab is not None:
            tab.http_status = None
        with contextlib.suppress(BrowserError):
            await cdp.send("Fetch.continueRequest", {"requestId": request_id}, session_id=session_id, timeout=5.0)

    async def _on_response_received(self, params: dict[str, Any], session_id: str | None) -> None:
        if not session_id or params.get("type") != "Document":
            return
        tab = self._session_to_tab.get(session_id)
        frame_id = str(params.get("frameId") or "")
        if tab is None or (frame_id and frame_id != tab.main_frame_id):
            return
        status = (params.get("response") or {}).get("status")
        if isinstance(status, int) and not isinstance(status, bool):
            tab.http_status = status

    async def _on_dom_content(self, _params: dict[str, Any], session_id: str | None) -> None:
        if session_id and (tab := self._session_to_tab.get(session_id)) is not None:
            tab.dom_ready.set()

    async def _on_frame_navigated(self, params: dict[str, Any], session_id: str | None) -> None:
        frame = params.get("frame") or {}
        if frame.get("parentId") or not session_id:
            return
        if (tab := self._session_to_tab.get(session_id)) is not None:
            if frame.get("id"):
                tab.main_frame_id = str(frame["id"])
            if frame.get("url"):
                tab.url = str(frame["url"])
            tab.doc_epoch += 1
            tab.invalidate_context()
            self._refs.prune_tab(tab.tab_id, keep_epoch=tab.doc_epoch)

    async def _on_same_doc_nav(self, params: dict[str, Any], session_id: str | None) -> None:
        if session_id and (tab := self._session_to_tab.get(session_id)) is not None and params.get("url"):
            tab.url = str(params["url"])

    async def _on_dialog_opening(self, params: dict[str, Any], session_id: str | None) -> None:
        if session_id and (tab := self._session_to_tab.get(session_id)) is not None:
            tab.dialog = DialogInfo(kind=str(params.get("type") or "alert"), message=str(params.get("message") or ""))
            tab.dialog_event.set()

    async def _on_dialog_closed(self, _params: dict[str, Any], session_id: str | None) -> None:
        if session_id and (tab := self._session_to_tab.get(session_id)) is not None:
            tab.dialog = None
            tab.dialog_event.clear()

    # --- PipelineHost & shared helpers --------------------------------------------------------------------

    def require_cdp(self) -> CDPClient:
        if self._cdp is None or self._cdp.closed or self._closed or self._closing:
            raise BrowserError("unavailable", "Browser is closed or disconnected.")
        return self._cdp

    def _require_active_tab(self) -> TabState:
        tab = self._tabs.get(self._active_tab_id)
        if tab is None:
            raise BrowserError("unavailable", "No active browser tab is attached.")
        return tab

    def _tab_infos(self) -> tuple[TabInfo, ...]:
        return tuple(
            TabInfo(tab_id=t.tab_id, title=t.title, url=t.url, active=(t.tab_id == self._active_tab_id))
            for tid in self._tab_order
            if (t := self._tabs.get(tid)) is not None
        )

    def begin_popup_tracking(self) -> None:
        self._popup_opened = False
        self._tracking_popups = True

    def popup_opened(self) -> bool:
        return self._popup_opened

    async def wait_pending_attaches(self, *, timeout: float = 2.0) -> None:
        if not self._attach_idle_event.is_set():
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(self._attach_idle_event.wait(), timeout=timeout)

    def end_popup_tracking(self) -> None:
        self._tracking_popups = False
        self._popup_opened = False

    def dialog_state(self, tab: TabState) -> PageState:
        state = PageState(url=tab.url, title=tab.title, tabs=self._tab_infos(), dialog=tab.dialog)
        self._last_state = state
        return state

    async def send_dialog_interruptible(
        self, tab: TabState, method: str, params: dict[str, Any] | None = None, *, timeout: float = 5.0
    ) -> dict[str, Any] | None:
        """Race a CDP input command against ``Page.javascriptDialogOpening`` so JS dialogs never stall."""
        cdp = self.require_cdp()
        return await await_dialog_interruptible(
            tab, cdp.send(method, params, session_id=tab.session_id, timeout=timeout)
        )

    async def call_runtime(self, tab: TabState, fn: str, *args: Any, timeout: float = 10.0) -> Any:
        return await call_runtime(self.require_cdp(), tab, fn, *args, timeout=timeout)

    async def call_on_ref(self, tab: TabState, ref: str, fn: str, *args: Any) -> Any:
        return await call_on_ref(self.require_cdp(), tab, self._refs, ref, fn, *args)

    async def refresh_tab_meta(self, tab: TabState) -> None:
        with contextlib.suppress(BrowserError):
            meta = await self.call_runtime(tab, "pageMeta", timeout=3.0)
            if isinstance(meta, dict):
                if meta.get("url"):
                    tab.url = str(meta["url"])
                if "title" in meta:
                    tab.title = str(meta.get("title") or "")

    async def capture_state(self, tab: TabState) -> PageState:
        cdp = self.require_cdp()
        await self.refresh_tab_meta(tab)
        state = await capture_page_state(
            cdp,
            tab.session_id,
            self._refs,
            tab_id=tab.tab_id,
            doc_epoch=tab.doc_epoch,
            url=tab.url,
            title=tab.title,
            tabs=self._tab_infos(),
            dialog=tab.dialog,
            http_status=tab.http_status,
        )
        self._last_state = state
        return state

    async def sleep_interruptible(self, seconds: float) -> None:
        if self._close_event.is_set():
            raise CDPConnectionClosed("Browser closed.")
        try:
            await asyncio.wait_for(self._close_event.wait(), timeout=max(0.0, seconds))
        except TimeoutError:
            return
        raise CDPConnectionClosed("Browser closed.")

    async def _settle_after_nav(self, tab: TabState, *, wait_dom_event: bool = True) -> None:
        await settle_after_nav(
            self.require_cdp(),
            tab,
            wait_dom_event=wait_dom_event,
            is_closing=lambda: self._closing,
            sleep=self.sleep_interruptible,
        )

    # --- BrowserDriver methods ----------------------------------------------------------------------------

    async def goto(self, *, url: str = "", action: GotoAction = "goto") -> ActionOutcome:
        cdp = self.require_cdp()
        tab = self._require_active_tab()
        tab.consume_nav_error()
        tab.http_status = None
        tab.dom_ready.clear()
        if action == "goto":
            await check_url_and_dns(url, self._config.allowed_origins)
            res = await cdp.send("Page.navigate", {"url": url}, session_id=tab.session_id, timeout=15.0)
            err_text = str(res.get("errorText") or "")
            if nav_err := tab.consume_nav_error():
                raise BrowserError(nav_err[0], nav_err[1])
            if "ERR_BLOCKED_BY_CLIENT" in err_text:
                raise BrowserError("blocked", f"Navigation blocked ({err_text}).")
            if err_text:
                raise BrowserError("unavailable", f"Navigation failed: {err_text}")
            await self._settle_after_nav(tab, wait_dom_event=True)
        elif action == "reload":
            await cdp.send("Page.reload", {}, session_id=tab.session_id, timeout=15.0)
            await self._settle_after_nav(tab, wait_dom_event=True)
        else:
            hist = await cdp.send("Page.getNavigationHistory", session_id=tab.session_id, timeout=5.0)
            idx = int(hist.get("currentIndex") or 0)
            entries = hist.get("entries") or []
            target_idx = idx - 1 if action == "back" else idx + 1
            if not (0 <= target_idx < len(entries)):
                raise BrowserError("bad_request", f"Cannot navigate {action}: no history entry.")
            await cdp.send(
                "Page.navigateToHistoryEntry", {"entryId": entries[target_idx]["id"]}, session_id=tab.session_id
            )
            await self._settle_after_nav(tab, wait_dom_event=True)
        state = await self.capture_state(tab)
        return ActionOutcome(state=state, warning=classify_navigation_warning(state))

    async def act(self, steps: Sequence[NormalizedStep]) -> ActionOutcome:
        return await execute_batch(self, self._require_active_tab(), steps)

    async def read(self, request: ReadRequest) -> ReadOutcome:
        tab = self._require_active_tab()
        state = await self.capture_state(tab)
        return await read_text_outcome(
            state,
            request,
            lambda fn, *a: self.call_runtime(tab, fn, *a),
            lambda ref, fn, *a: self.call_on_ref(tab, ref, fn, *a),
        )

    async def query(self, request: QueryRequest) -> QueryOutcome:
        tab = self._require_active_tab()
        return await query_dom_outcome(
            tab.url,
            request,
            lambda fn, *a: self.call_runtime(tab, fn, *a),
            lambda ref, fn, *a: self.call_on_ref(tab, ref, fn, *a),
        )

    async def tabs(self, *, action: TabAction, tab_id: str = "", url: str = "") -> ActionOutcome:
        cdp = self.require_cdp()
        if action == "switch":
            target = self._tabs.get(tab_id)
            if target is None:
                raise BrowserError("not_found", f"Unknown tab_id {tab_id!r}.")
            self._active_tab_id = target.tab_id
            await cdp.send("Target.activateTarget", {"targetId": target.target_id}, timeout=5.0)
            await self._settle_after_nav(target, wait_dom_event=False)
            return ActionOutcome(state=await self.capture_state(target))
        if action == "close":
            target = self._tabs.get(tab_id)
            if target is None:
                raise BrowserError("not_found", f"Unknown tab_id {tab_id!r}.")
            if len(self._tabs) <= 1:
                raise BrowserError("bad_request", "Cannot close the last open tab; call browser_close instead.")
            await cdp.send("Target.closeTarget", {"targetId": target.target_id}, timeout=5.0)
            await self.sleep_interruptible(0.05)
            return ActionOutcome(state=await self.capture_state(self._require_active_tab()))
        if url:
            await check_url_and_dns(url, self._config.allowed_origins)
        created = await cdp.send("Target.createTarget", {"url": url or "about:blank"}, timeout=10.0)
        target_id = str(created.get("targetId") or "")
        if not target_id:
            raise BrowserError("unavailable", "Chrome did not return a targetId for the new tab.")
        deadline = time.monotonic() + 5.0
        new_id = ""
        while time.monotonic() < deadline:
            if matched := next((t.tab_id for t in self._tabs.values() if t.target_id == target_id), ""):
                new_id = matched
                break
            await self.sleep_interruptible(0.03)
        if not new_id:
            raise BrowserError("timeout", "New tab did not attach in time.")
        self._active_tab_id = new_id
        tab = self._tabs[new_id]
        if url:
            await self._settle_after_nav(tab, wait_dom_event=False)
        state = await self.capture_state(tab)
        return ActionOutcome(state=state, warning=classify_navigation_warning(state))

    async def dialog(self, *, accept: bool, prompt_text: str = "") -> ActionOutcome:
        cdp = self.require_cdp()
        tab = self._require_active_tab()
        if tab.dialog is None:
            raise BrowserError("not_found", "No JavaScript dialog is currently open.")
        params: dict[str, Any] = {"accept": accept}
        if prompt_text:
            params["promptText"] = prompt_text
        await cdp.send("Page.handleJavaScriptDialog", params, session_id=tab.session_id, timeout=5.0)
        tab.dialog = None
        tab.dialog_event.clear()
        await self.sleep_interruptible(0.08)
        return ActionOutcome(state=await self.capture_state(tab))

    async def screenshot(self, *, ref: str = "", full_page: bool = False) -> ScreenshotOutcome:
        tab = self._require_active_tab()
        return await capture_screenshot(
            self.require_cdp(),
            tab.session_id,
            ref=ref,
            full_page=full_page,
            inspect_ref=lambda r: self.call_on_ref(tab, r, "inspectElement"),
        )
