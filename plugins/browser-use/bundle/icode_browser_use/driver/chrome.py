# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Minimal G1 read-only ChromeDriver over reused ``cdp/*`` infrastructure."""

from __future__ import annotations

import asyncio
import base64
import contextlib
import struct
import tempfile
import time
import uuid
from collections.abc import Callable
from pathlib import Path
from typing import Any

from ..cdp import CDPClient, LaunchResult, launch_chrome
from ..policy import BrowserConfig, Owner
from ..protocol import ActionRecord, BrowserError, BrowserStateCache, ScreenshotOutcome, TabSummary
from ..screenshots import save_screenshot
from .dispatch import InputDispatcher
from .dom_actions import (
    close_browser_tab,
    fill_dom_node,
    respond_tab_dialog,
    scroll_dom_node,
    select_dom_node_value,
)
from .lifetime import shutdown_browser_gracefully, terminate_browser_sync
from .navigation import navigate_and_wait_ready
from .security import disable_downloads, enable_document_fetch_guard, ensure_navigation_allowed, handle_fetch_paused
from .tabs import (
    TabRecord,
    activate_target_verified,
    attach_page_target,
    call_isolated_dom,
    create_target_cancel_safe,
    handle_popup_target_created,
    load_verified_dom_runtime,
    poll_wait_for,
    read_tab_title_live,
    refresh_tab_url_if_blank,
    rollback_provisional_target,
    snapshot_tab,
)


def _png_dimensions(data: bytes) -> tuple[int, int]:
    if len(data) >= 24 and data.startswith(b"\x89PNG\r\n\x1a\n"):
        width, height = struct.unpack_from(">II", data, 16)
        return int(width), int(height)
    return 0, 0


class ChromeDriver:
    """Isolated local Chrome driver supporting G1 read-only query & screenshot primitives."""

    def __init__(self, owner: Owner, config: BrowserConfig) -> None:
        self._owner = owner
        self._config = config
        self._launch: LaunchResult | None = None
        self._client: CDPClient | None = None
        self._tabs: dict[str, TabRecord] = {}
        self._instance_id = uuid.uuid4().hex[:6]
        self._next_tab_num = 1
        self._active_tab_id: str = ""
        self._dispatcher = InputDispatcher()
        self._unknown_actions: list[ActionRecord] = []
        self._owner_on_unknown: Callable[[ActionRecord], None] | None = None
        self._instance_gen = 0
        self._runtime_source, self._runtime_sha256 = load_verified_dom_runtime()
        base_shot_dir = (
            Path(config.screenshot_dir)
            if config.screenshot_dir
            else Path(tempfile.gettempdir()) / "icode-browser-use-v3-shots"
        )
        self._screenshot_dir = base_shot_dir / ".icode-browser-shots"
        self._last_warning = ""
        self._unhealthy = False
        self._closed = False

    @property
    def is_open(self) -> bool:
        if self._closed or self._unhealthy:
            return False
        if self._launch is None or not self._launch.child.alive:
            return False
        return not (self._client is None or self._client.closed)

    @property
    def is_tainted(self) -> bool:
        return self._dispatcher.tainted or self._unhealthy

    @property
    def exit_confirmed(self) -> bool:
        return self._launch is None or not self._launch.child.alive

    def _on_process_spawned(self, launch: LaunchResult) -> None:
        self._launch = launch

    def _on_cdp_disconnect(self) -> None:
        if self._closed:
            return
        self._unhealthy = True
        if not self._last_warning:
            self._last_warning = "CDP connection lost unexpectedly."

    def peek_state(self) -> BrowserStateCache:
        tabs = tuple(
            TabSummary(
                tab_id=t.tab_id,
                url=t.url,
                title=t.title,
                active=(t.tab_id == self._active_tab_id),
                doc_epoch=t.doc_epoch,
            )
            for t in self._tabs.values()
        )
        pending_dlg = next((t.pending_dialog for t in self._tabs.values() if t.pending_dialog is not None), None)
        dlg_summary = str(pending_dlg.get("message") or pending_dlg.get("type") or "") if pending_dlg else None
        return BrowserStateCache(
            open_tabs=tabs,
            pending_dialog=dlg_summary,
            unknown_actions=tuple(self._unknown_actions),
            cleanup_warning=self._last_warning,
            browser_open=self.is_open,
        )

    def _require_client(self) -> CDPClient:
        if self._client is None or not self.is_open:
            raise BrowserError("unavailable", "Chrome browser is not running.")
        return self._client

    def _require_tab(self, tab_id: str) -> TabRecord:
        tab = self._tabs.get(tab_id)
        if tab is None:
            raise BrowserError("not_found", f"Unknown tab_id: {tab_id!r}")
        return tab

    async def start(self) -> None:
        if self._closed:
            raise BrowserError("cancelled", "Browser driver was closed before startup.")
        self._launch = await launch_chrome(
            executable=self._config.chrome_path,
            headless=self._config.headless,
            ready_timeout=self._config.start_timeout,
            on_spawn=self._on_process_spawned,
        )
        if self._closed:
            raise BrowserError("cancelled", "Browser driver was closed before startup.")
        client = await CDPClient.connect(self._launch.browser_ws, on_disconnect=self._on_cdp_disconnect)
        self._client = client
        if self._closed:
            raise BrowserError("cancelled", "Browser driver was closed before startup.")
        client.on("Page.frameNavigated", self._on_frame_navigated)
        client.on("Page.navigatedWithinDocument", self._on_navigated_within_document)
        client.on("Page.javascriptDialogOpening", self._on_dialog_opening)
        client.on("Page.javascriptDialogClosed", self._on_dialog_closed)
        client.on("Target.targetCreated", self._on_target_created)
        client.on("Target.targetDestroyed", self._on_target_destroyed)
        client.on("Fetch.requestPaused", self._on_fetch_paused)
        await disable_downloads(client)
        with contextlib.suppress(BrowserError):
            await client.send("Target.setDiscoverTargets", {"discover": True}, timeout=5.0)

    async def _on_navigated_within_document(self, params: dict[str, Any], session_id: str | None) -> None:
        if self._closed or not session_id:
            return
        url = str(params.get("url") or "")
        frame_id = str(params.get("frameId") or "")
        if not url:
            return
        for tab in self._tabs.values():
            if tab.session_id == session_id:
                if not tab.main_frame_id or not frame_id or frame_id == tab.main_frame_id:
                    tab.url = url
                break

    async def _on_dialog_opening(self, params: dict[str, Any], session_id: str | None) -> None:
        if self._closed or not session_id:
            return
        tab = next((t for t in self._tabs.values() if t.session_id == session_id), None)
        if tab is None:
            return
        tab.pending_dialog = {
            "type": str(params.get("type") or "alert"),
            "message": str(params.get("message") or ""),
            "defaultPrompt": str(params.get("defaultPrompt") or ""),
            "hasBrowserHandler": bool(params.get("hasBrowserHandler")),
        }
        tab.dialog_event.set()

    async def _on_dialog_closed(self, _params: dict[str, Any], session_id: str | None) -> None:
        if self._closed or not session_id:
            return
        tab = next((t for t in self._tabs.values() if t.session_id == session_id), None)
        if tab is None:
            return
        tab.pending_dialog = None
        tab.dialog_event.clear()
        tab.dialog_closed_event.set()

    def _next_tab_id(self) -> str:
        new_id = f"tab-{self._instance_id}-{self._next_tab_num}"
        self._next_tab_num += 1
        return new_id

    async def _on_target_created(self, params: dict[str, Any], _session_id: str | None) -> None:
        if self._closed or self._client is None:
            return
        await handle_popup_target_created(
            self._client,
            params,
            tabs=self._tabs,
            config=self._config,
            ensure_navigation_allowed=ensure_navigation_allowed,
            enable_fetch_guard=enable_document_fetch_guard,
            make_tab_id=self._next_tab_id,
        )

    async def _on_fetch_paused(self, params: dict[str, Any], session_id: str | None) -> None:
        if self._closed or not session_id or self._client is None:
            return
        tab = next((t for t in self._tabs.values() if t.session_id == session_id), None)
        await handle_fetch_paused(self._client, params, session_id, tab, self._config)

    async def _on_frame_navigated(self, params: dict[str, Any], session_id: str | None) -> None:
        if self._closed:
            return
        frame = params.get("frame")
        if not isinstance(frame, dict) or frame.get("parentId"):
            return
        for tab in list(self._tabs.values()):
            if tab.session_id == session_id:
                tab.doc_epoch += 1
                tab.isolated_context_id = None
                tab.runtime_sha256 = ""
                raw_url = str(frame.get("url") or "")
                if raw_url:
                    tab.url = raw_url
                    base_url = raw_url.split("#", 1)[0].split("?", 1)[0].lower()
                    is_popup = any(tab.tab_id in other.opened_tabs for other in self._tabs.values())
                    if is_popup and base_url not in {"about:blank", "about:srcdoc"} and self._client is not None:
                        try:
                            ensure_navigation_allowed(raw_url, self._config)
                        except BrowserError:
                            self._tabs.pop(tab.tab_id, None)
                            if self._active_tab_id == tab.tab_id:
                                self._active_tab_id = ""
                            with contextlib.suppress(BrowserError):
                                await self._client.send("Target.closeTarget", {"targetId": tab.target_id}, timeout=3.0)
                break

    async def _on_target_destroyed(self, params: dict[str, Any], _session_id: str | None) -> None:
        if self._closed:
            return
        tid = str(params.get("targetId") or "")
        for key, tab in list(self._tabs.items()):
            if tab.target_id == tid:
                del self._tabs[key]
                if self._active_tab_id == key:
                    self._active_tab_id = ""
                break

    async def open_tab(self, url: str, *, tab_id: str | None = None) -> TabSummary:
        safe_url = ensure_navigation_allowed(url, self._config)
        client = self._require_client()
        prev_active_id = self._active_tab_id
        prev_target_id = self._tabs[prev_active_id].target_id if prev_active_id in self._tabs else ""
        created_target_id = ""
        provisional_tab_id = ""

        async def _rollback_new_tab() -> None:
            try:
                ok, next_active, warn = await rollback_provisional_target(
                    client,
                    tabs=self._tabs,
                    created_target_id=created_target_id,
                    provisional_tab_id=provisional_tab_id,
                    prev_active_id=prev_active_id,
                    prev_target_id=prev_target_id,
                )
            except asyncio.CancelledError:
                self._unhealthy = True
                self._active_tab_id = ""
                self._last_warning = f"Cancelled while closing provisional target {created_target_id}."
                raise
            self._active_tab_id = next_active
            if not ok:
                self._unhealthy = True
                self._last_warning = warn

        try:
            if tab_id is not None:
                tab = self._require_tab(tab_id)
                if not await activate_target_verified(client, tab.target_id, timeout_s=3.0):
                    raise BrowserError("unavailable", f"Failed to activate existing tab {tab_id!r}.")
                self._active_tab_id = tab.tab_id
                tab.doc_epoch += 1
                tab.isolated_context_id = None
                tab.runtime_sha256 = ""
            else:
                created_target_id, was_cancelled = await create_target_cancel_safe(client)
                if was_cancelled:
                    if not created_target_id:
                        self._unhealthy = True
                        self._last_warning = "Cancelled during Target.createTarget; quarantining instance."
                    raise asyncio.CancelledError()
                session_id, main_frame_id, _ = await attach_page_target(
                    client, created_target_id, enable_fetch_guard=enable_document_fetch_guard
                )
                provisional_tab_id = f"tab-{self._instance_id}-{self._next_tab_num}"
                self._next_tab_num += 1
                tab = TabRecord(provisional_tab_id, created_target_id, session_id, main_frame_id=main_frame_id)
                self._tabs[provisional_tab_id] = tab
            tab.nav_error = None
            try:
                final_url, title = await navigate_and_wait_ready(client, tab.session_id, safe_url, timeout_s=15.0)
            except BrowserError:
                if tab.nav_error is not None:
                    raise BrowserError(*tab.nav_error) from None
                raise
            if tab.nav_error is not None:
                raise BrowserError(*tab.nav_error)
        except BaseException:
            if created_target_id:
                await _rollback_new_tab()
            raise
        tab.url = final_url
        tab.title = title
        self._active_tab_id = tab.tab_id
        return TabSummary(tab_id=tab.tab_id, url=tab.url, title=tab.title, active=True, doc_epoch=tab.doc_epoch)

    async def list_tabs(self) -> list[TabSummary]:
        for t in list(self._tabs.values()):
            await refresh_tab_url_if_blank(self._client, t)
        return [
            TabSummary(t.tab_id, t.url, t.title, t.tab_id == self._active_tab_id, t.doc_epoch)
            for t in list(self._tabs.values())
        ]

    async def tab_info(self, tab_id: str) -> TabSummary:
        tab = self._require_tab(tab_id)
        await refresh_tab_url_if_blank(self._client, tab)
        return TabSummary(tab.tab_id, tab.url, tab.title, tab.tab_id == self._active_tab_id, tab.doc_epoch)

    async def read_tab_title(self, tab_id: str) -> str:
        """Read live ``document.title`` from the tab's Isolated World and update cache (never falls back to stale)."""
        return await read_tab_title_live(
            self._require_client(),
            self._require_tab(tab_id),
            runtime_source=self._runtime_source,
            runtime_sha256=self._runtime_sha256,
        )

    async def snapshot(self, tab_id: str, *, limit: int = 80, root_css: str | None = None) -> dict[str, Any]:
        return await snapshot_tab(
            self._require_client(),
            self._require_tab(tab_id),
            runtime_source=self._runtime_source,
            runtime_sha256=self._runtime_sha256,
            limit=limit,
            root_css=root_css,
        )

    async def eval_dom_op(
        self,
        tab_id: str,
        *,
        run_id: str,
        doc_epoch: int,
        op: str,
        payload: dict[str, Any],
    ) -> dict[str, Any]:
        tab = self._require_tab(tab_id)
        if tab.doc_epoch != doc_epoch:
            raise BrowserError("doc_changed", "Top-level document changed; rerun query.")
        client = self._require_client()
        return await call_isolated_dom(
            client,
            tab,
            runtime_source=self._runtime_source,
            runtime_sha256=self._runtime_sha256,
            run_id=run_id,
            doc_epoch=doc_epoch,
            op=op,
            payload=payload,
        )

    async def screenshot(self, tab_id: str) -> ScreenshotOutcome:
        tab = self._require_tab(tab_id)
        client = self._require_client()
        res = await client.send(
            "Page.captureScreenshot",
            {"format": "png", "fromSurface": True},
            session_id=tab.session_id,
            timeout=10.0,
        )
        raw_b64 = res.get("data")
        if not isinstance(raw_b64, str) or not raw_b64:
            raise BrowserError("chrome_error", "Page.captureScreenshot returned empty data.")
        png_bytes = base64.b64decode(raw_b64)
        width, height = _png_dimensions(png_bytes)
        outcome = ScreenshotOutcome(path="", data=png_bytes, width=width, height=height, mime_type="image/png")
        saved_path = await save_screenshot(self._screenshot_dir, outcome)
        return ScreenshotOutcome(
            path=str(saved_path),
            data=png_bytes,
            width=width,
            height=height,
            mime_type="image/png",
        )

    async def wait_for(
        self,
        tab_id: str,
        *,
        css: str,
        state: str = "visible",
        timeout_s: float = 5.0,
        expected_doc_epoch: int | None = None,
    ) -> bool:
        return await poll_wait_for(
            self._require_client(),
            self._require_tab,
            tab_id,
            runtime_source=self._runtime_source,
            runtime_sha256=self._runtime_sha256,
            css=css,
            state=state,
            timeout_s=timeout_s,
            expected_doc_epoch=expected_doc_epoch,
            monotonic=time.monotonic,
        )

    async def get_dialog(self, tab_id: str) -> dict[str, Any] | None:
        return self._require_tab(tab_id).pending_dialog

    def _dom_target(self, tab_id: str, doc_epoch: int) -> tuple[CDPClient, TabRecord]:
        tab = self._require_tab(tab_id)
        if tab.doc_epoch != doc_epoch:
            raise BrowserError("doc_changed", "Top-level document changed; rerun script.")
        return self._require_client(), tab

    def _dom_op_kwargs(self, run_id: str, doc_epoch: int, handle: int, seq: int) -> dict[str, Any]:
        return {
            "runtime_source": self._runtime_source,
            "runtime_sha256": self._runtime_sha256,
            "run_id": run_id,
            "doc_epoch": doc_epoch,
            "handle": handle,
            "seq": seq,
            "on_unknown": self.record_unknown_action,
        }

    async def click_node(
        self, tab_id: str, *, run_id: str, doc_epoch: int, handle: int, seq: int
    ) -> tuple[ActionRecord, dict[str, Any]]:
        client, tab = self._dom_target(tab_id, doc_epoch)
        return await self._dispatcher.click(client, tab, **self._dom_op_kwargs(run_id, doc_epoch, handle, seq))

    async def fill_node(
        self, tab_id: str, *, run_id: str, doc_epoch: int, handle: int, text: str, seq: int
    ) -> tuple[ActionRecord, dict[str, Any]]:
        client, tab = self._dom_target(tab_id, doc_epoch)
        return await fill_dom_node(
            client,
            tab,
            text=text,
            instance_gen=self._instance_gen,
            **self._dom_op_kwargs(run_id, doc_epoch, handle, seq),
        )

    async def select_node_value(
        self, tab_id: str, *, run_id: str, doc_epoch: int, handle: int, value: str, seq: int
    ) -> tuple[ActionRecord, dict[str, Any]]:
        client, tab = self._dom_target(tab_id, doc_epoch)
        return await select_dom_node_value(
            client,
            tab,
            value=value,
            instance_gen=self._instance_gen,
            **self._dom_op_kwargs(run_id, doc_epoch, handle, seq),
        )

    async def press_node(
        self, tab_id: str, *, run_id: str, doc_epoch: int, handle: int, key: str, seq: int
    ) -> tuple[ActionRecord, dict[str, Any]]:
        client, tab = self._dom_target(tab_id, doc_epoch)
        return await self._dispatcher.press(client, tab, key=key, **self._dom_op_kwargs(run_id, doc_epoch, handle, seq))

    async def scroll_node(
        self, tab_id: str, *, run_id: str, doc_epoch: int, handle: int, seq: int
    ) -> tuple[ActionRecord, dict[str, Any]]:
        client, tab = self._dom_target(tab_id, doc_epoch)
        return await scroll_dom_node(
            client, tab, instance_gen=self._instance_gen, **self._dom_op_kwargs(run_id, doc_epoch, handle, seq)
        )

    async def respond_dialog(
        self, tab_id: str, *, accept: bool, prompt_text: str | None, seq: int, run_id: str
    ) -> tuple[ActionRecord, dict[str, Any]]:
        tab = self._require_tab(tab_id)
        return await respond_tab_dialog(
            self._require_client(),
            tab,
            accept=accept,
            prompt_text=prompt_text,
            seq=seq,
            run_id=run_id,
            instance_gen=self._instance_gen,
            on_unknown=self.record_unknown_action,
        )

    async def close_tab(self, tab_id: str, *, seq: int, run_id: str) -> tuple[ActionRecord, dict[str, Any]]:
        tab = self._require_tab(tab_id)
        client = self._require_client()

        def _remove_closed() -> None:
            self._tabs.pop(tab_id, None)
            if self._active_tab_id == tab_id:
                self._active_tab_id = ""

        return await close_browser_tab(
            client,
            tab,
            seq=seq,
            run_id=run_id,
            instance_gen=self._instance_gen,
            on_confirmed=_remove_closed,
            on_unknown=self.record_unknown_action,
        )

    async def release_input_if_pressed(self) -> bool:
        return await self._dispatcher.release_if_pressed(self._client)

    def bind_owner_ledger(self, on_unknown: Callable[[ActionRecord], None], instance_gen: int) -> None:
        self._owner_on_unknown = on_unknown
        self._instance_gen = instance_gen

    def record_unknown_action(self, record: ActionRecord) -> None:
        enriched = (
            record
            if record.instance_gen
            else ActionRecord(
                record.seq,
                record.op,
                record.dispatch,
                record.readback,
                record.run_id,
                record.tab_id,
                record.phase,
                record.reason,
                self._instance_gen,
            )
        )
        self._unknown_actions.append(enriched)
        if self._owner_on_unknown is not None:
            self._owner_on_unknown(enriched)

    async def close(self, *, deadline: float | None = None) -> None:
        if self._closed and self._launch is None and (self._client is None or self._client.closed):
            return
        confirmed, warning = await shutdown_browser_gracefully(
            self._client,
            self._launch,
            budget_s=self._config.close_timeout,
            deadline=deadline,
        )
        self._last_warning = warning
        if self._client is not None and self._client.closed:
            self._client = None
        if confirmed:
            self._closed = True
            self._client = None
            self._launch = None
            self._tabs.clear()

    def terminate_sync(self) -> None:
        if self._closed and self._launch is None:
            return
        confirmed, warning = terminate_browser_sync(self._launch)
        self._last_warning = warning
        if confirmed:
            self._closed = True
            self._client = None
            self._launch = None
            self._tabs.clear()


def create_chrome_driver(owner: Owner, config: BrowserConfig) -> ChromeDriver:
    return ChromeDriver(owner, config)
