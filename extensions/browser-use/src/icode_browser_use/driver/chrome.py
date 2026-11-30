# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Owned Chrome driver implementing ``protocol.BrowserDriver`` over minimal stdlib CDP."""

from __future__ import annotations

import asyncio
import contextlib
import logging
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any

from ..cdp import CDPClient, CDPConnectionClosed, LaunchResult, cleanup_profile, launch_chrome
from ..policy import BrowserConfig, Owner
from ..protocol import (
    ActionOutcome,
    BrowserError,
    DialogInfo,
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
from .navigation import handle_dialog, manage_tabs, navigate_tab
from .observe import RefTable, capture_page_state, capture_screenshot, query_dom_outcome, read_text_outcome
from .pipeline import execute_batch
from .security import handle_fetch_paused
from .tabs import (
    TabState,
    await_dialog_interruptible,
    call_on_ref,
    call_runtime,
    cleanup_cdp_and_launch,
    enable_iframe_session,
    enable_page_session,
    install_navigation_fetch_guard,
    settle_after_nav,
    signal_event_threadsafe,
)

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
        self._iframe_sessions: set[str] = set()
        self._tab_order: list[str] = []
        self._next_tab_num = 1
        self._active_tab_id = ""
        self._last_state: PageState | None = None
        self._closing = False
        self._closed = False
        self._loop: asyncio.AbstractEventLoop | None = None
        self._close_event = asyncio.Event()
        self._any_dialog_event = asyncio.Event()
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

    def _open_dialog_tab(self) -> TabState | None:
        active = self._tabs.get(self._active_tab_id)
        if active is not None and active.dialog is not None:
            return active
        for tid in reversed(self._tab_order):
            if (tab := self._tabs.get(tid)) is not None and tab.dialog is not None:
                return tab
        return None

    def _sync_dialog_event(self) -> None:
        if self._open_dialog_tab() is not None:
            self._any_dialog_event.set()
        else:
            self._any_dialog_event.clear()

    def peek_state(self) -> PageState | None:
        if not self.is_open:
            return None
        dlg_tab = self._open_dialog_tab()
        if dlg_tab is not None and dlg_tab.dialog is not None:
            if self._last_state is not None:
                return PageState(
                    url=self._last_state.url,
                    title=self._last_state.title,
                    tabs=self._tab_infos(),
                    dialog=dlg_tab.dialog,
                    elements=self._last_state.elements,
                    headings=self._last_state.headings,
                    offscreen_count=self._last_state.offscreen_count,
                )
            tab = self._tabs.get(self._active_tab_id) or dlg_tab
            return PageState(url=tab.url, title=tab.title, tabs=self._tab_infos(), dialog=dlg_tab.dialog)
        return self._last_state

    def _bind_launch(self, launch: LaunchResult) -> None:
        self._launch = launch

    async def start(self, *, on_disconnect: Callable[[], None] | None = None) -> None:
        self._on_disconnect = on_disconnect
        self._loop = asyncio.get_running_loop()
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
            cdp.on("Inspector.targetCrashed", self._on_target_crashed)
            cdp.on("Target.targetCrashed", self._on_target_crashed)

            await cdp.send("Browser.setDownloadBehavior", {"behavior": "deny"}, timeout=5.0)
            await cdp.send(
                "Target.setAutoAttach",
                {
                    "autoAttach": True,
                    "waitForDebuggerOnStart": True,
                    "flatten": True,
                    "filter": [{"type": "page"}, {"type": "iframe"}],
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
        if await cleanup_cdp_and_launch(cdp, self._launch):
            self._closed = True

    def terminate_sync(self) -> None:
        self._closing = True
        signal_event_threadsafe(self._loop, self._close_event)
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
        if not isinstance(info, dict):
            return
        target_type = str(info.get("type") or "")
        if target_type not in {"page", "iframe"}:
            return
        session_id = str(params.get("sessionId") or "")
        target_id = str(info.get("targetId") or "")
        if not session_id or not target_id:
            return
        cdp = self._cdp
        if cdp is None or cdp.closed:
            return

        if target_type == "iframe":
            if session_id in self._iframe_sessions:
                return
            self._iframe_sessions.add(session_id)
            if await install_navigation_fetch_guard(cdp, target_id, session_id, close_on_fail=False):
                self._iframe_sessions.discard(session_id)
                return
            await enable_iframe_session(
                cdp, target_id, session_id, waiting_for_debugger=bool(params.get("waitingForDebugger"))
            )
            return

        if session_id in self._session_to_tab:
            return
        self._pending_attaches += 1
        self._attach_idle_event.clear()
        try:
            # Fail-closed: Document-level Fetch guard and Page/Network enable MUST run BEFORE resuming debugger.
            if err := await install_navigation_fetch_guard(cdp, target_id, session_id):
                self._attach_error = err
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

            await enable_page_session(
                cdp, target_id, session_id, waiting_for_debugger=bool(params.get("waitingForDebugger"))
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
        self._iframe_sessions.discard(session_id)
        tab = self._session_to_tab.pop(session_id, None)
        if tab is None:
            return
        self._tabs.pop(tab.tab_id, None)
        self._refs.prune_tab(tab.tab_id)
        with contextlib.suppress(ValueError):
            self._tab_order.remove(tab.tab_id)
        was_active = self._active_tab_id == tab.tab_id
        if was_active:
            self._active_tab_id = self._tab_order[-1] if self._tab_order else ""
        self._sync_dialog_event()
        active = self._tabs.get(self._active_tab_id)
        if active is None:
            self._last_state = None
        elif was_active:
            self._last_state = PageState(
                url=active.url, title=active.title, tabs=self._tab_infos(), dialog=active.dialog
            )
        elif self._last_state is not None:
            self._last_state = PageState(
                url=self._last_state.url,
                title=self._last_state.title,
                tabs=self._tab_infos(),
                dialog=self._last_state.dialog,
                elements=self._last_state.elements,
                headings=self._last_state.headings,
                offscreen_count=self._last_state.offscreen_count,
                http_status=self._last_state.http_status,
                observation_notes=self._last_state.observation_notes,
            )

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
        cdp = self._cdp
        if cdp is None or cdp.closed or not session_id:
            return
        await handle_fetch_paused(
            cdp, params, session_id, self._session_to_tab.get(session_id), self._config.allowed_origins
        )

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
            self._any_dialog_event.set()

    async def _on_dialog_closed(self, _params: dict[str, Any], session_id: str | None) -> None:
        if session_id and (tab := self._session_to_tab.get(session_id)) is not None:
            tab.dialog = None
            tab.dialog_event.clear()
            self._sync_dialog_event()

    async def _on_target_crashed(self, params: dict[str, Any], session_id: str | None) -> None:
        tab = self._session_to_tab.get(session_id) if session_id else None
        if tab is None and (target_id := str(params.get("targetId") or "")):
            tab = next((t for t in self._tabs.values() if t.target_id == target_id), None)
        if tab is None:
            return
        tab.crashed = True
        tab.crash_reason = str(params.get("status") or "crashed")
        tab.invalidate_context()
        tab.dom_ready.set()
        logger.warning("Browser tab %s crashed (%s)", tab.tab_id, tab.crash_reason)

    # --- PipelineHost & shared helpers --------------------------------------------------------------------

    def require_cdp(self) -> CDPClient:
        if self._cdp is None or self._cdp.closed or self._closed or self._closing:
            raise BrowserError("unavailable", "Browser is closed or disconnected.")
        return self._cdp

    def _require_active_tab(self, *, allow_crashed: bool = False) -> TabState:
        tab = self._tabs.get(self._active_tab_id)
        if tab is None:
            raise BrowserError("unavailable", "No active browser tab is attached.")
        if tab.crashed and not allow_crashed:
            raise BrowserError(
                "unavailable",
                f"Active tab {tab.tab_id} crashed ({tab.crash_reason}); recover with browser_goto or switch/close tabs.",
            )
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
        dlg = tab.dialog or (dlg_tab.dialog if (dlg_tab := self._open_dialog_tab()) is not None else None)
        state = PageState(url=tab.url, title=tab.title, tabs=self._tab_infos(), dialog=dlg)
        self._last_state = state
        return state

    async def send_dialog_interruptible(
        self, tab: TabState, method: str, params: dict[str, Any] | None = None, *, timeout: float = 5.0
    ) -> dict[str, Any] | None:
        """Race a CDP input command against any open JS dialog (including same-renderer popups)."""
        cdp = self.require_cdp()
        return await await_dialog_interruptible(
            tab,
            cdp.send(method, params, session_id=tab.session_id, timeout=timeout),
            dialog_event=self._any_dialog_event,
        )

    async def call_runtime(self, tab: TabState, fn: str, *args: Any, timeout: float = 10.0) -> Any:
        return await call_runtime(self.require_cdp(), tab, fn, *args, timeout=timeout)

    async def call_on_ref(self, tab: TabState, ref: str, fn: str, *args: Any) -> Any:
        return await call_on_ref(self.require_cdp(), tab, self._refs, ref, fn, *args)

    async def refresh_tab_meta(self, tab: TabState) -> None:
        with contextlib.suppress(BrowserError):
            meta = await await_dialog_interruptible(
                tab, self.call_runtime(tab, "pageMeta", timeout=3.0), dialog_event=self._any_dialog_event
            )
            if isinstance(meta, dict):
                if meta.get("url"):
                    tab.url = str(meta["url"])
                if "title" in meta:
                    tab.title = str(meta.get("title") or "")

    async def _capture_state_unlocked(self, tab: TabState) -> PageState:
        cdp = self.require_cdp()
        await self.refresh_tab_meta(tab)
        return await capture_page_state(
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

    async def capture_state(self, tab: TabState) -> PageState:
        if self._open_dialog_tab() is not None:
            return self.dialog_state(tab)
        state = await await_dialog_interruptible(
            tab, self._capture_state_unlocked(tab), dialog_event=self._any_dialog_event
        )
        if state is None:
            return self.dialog_state(tab)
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

    def _set_active_tab(self, tab_id: str) -> None:
        self._active_tab_id = tab_id

    async def goto(self, *, url: str = "", action: GotoAction = "goto") -> ActionOutcome:
        return await navigate_tab(
            self.require_cdp(),
            self._require_active_tab(allow_crashed=(action in {"goto", "reload"})),
            url=url,
            action=action,
            allowed_origins=self._config.allowed_origins,
            settle=lambda t, wait_dom: self._settle_after_nav(t, wait_dom_event=wait_dom),
            capture=self.capture_state,
        )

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
        return await manage_tabs(
            self.require_cdp(),
            self._tabs,
            action=action,
            tab_id=tab_id,
            url=url,
            allowed_origins=self._config.allowed_origins,
            set_active=self._set_active_tab,
            require_active=self._require_active_tab,
            wait_attaches=self.wait_pending_attaches,
            settle=lambda t, wait_dom: self._settle_after_nav(t, wait_dom_event=wait_dom),
            capture=self.capture_state,
            sleep=self.sleep_interruptible,
        )

    async def dialog(self, *, accept: bool, prompt_text: str = "") -> ActionOutcome:
        return await handle_dialog(
            self.require_cdp(),
            self._open_dialog_tab(),
            accept=accept,
            prompt_text=prompt_text,
            on_cleared=self._sync_dialog_event,
            sleep=self.sleep_interruptible,
            capture_active=lambda: self.capture_state(self._require_active_tab()),
        )

    async def screenshot(self, *, ref: str = "", full_page: bool = False) -> ScreenshotOutcome:
        tab = self._require_active_tab()
        return await capture_screenshot(
            self.require_cdp(),
            tab.session_id,
            ref=ref,
            full_page=full_page,
            inspect_ref=lambda r: self.call_on_ref(tab, r, "inspectElement"),
        )
