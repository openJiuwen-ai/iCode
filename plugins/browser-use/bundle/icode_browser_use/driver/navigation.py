# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Top-level navigation helper for Browser Use v0.3 Chrome driver."""

from __future__ import annotations

import asyncio
import contextlib
import time
from collections.abc import Callable
from typing import Any

from ..cdp import CDPClient, CDPConnectionClosed
from ..policy import BrowserConfig
from ..protocol import BrowserError
from .tabs import TabRecord, compose_frame_url

_NAV_PROBE_WORLD = "icode_v3_nav_probe"
_NAV_READY_EXPR = (
    "(() => {"
    " const rs = Object.getOwnPropertyDescriptor(Document.prototype, 'readyState');"
    " const ti = Object.getOwnPropertyDescriptor(Document.prototype, 'title');"
    " const ready = rs && typeof rs.get === 'function' ? String(rs.get.call(document) || '') : '';"
    " const title = ti && typeof ti.get === 'function' ? String(ti.get.call(document) || '') : '';"
    " return { ready, title };"
    "})()"
)


async def navigate_and_wait_ready(
    client: CDPClient,
    session_id: str,
    url: str,
    *,
    timeout_s: float = 15.0,
) -> tuple[str, str]:
    """Navigate *session_id* to *url* and wait via Isolated World until ``readyState`` is interactive/complete."""
    deadline = time.monotonic() + max(1.0, timeout_s)
    res: dict[str, Any] = await client.send(
        "Page.navigate",
        {"url": url},
        session_id=session_id,
        timeout=max(1.0, deadline - time.monotonic()),
    )
    if err_text := res.get("errorText"):
        raise BrowserError("chrome_error", f"Navigation failed: {err_text}")

    while time.monotonic() < deadline:
        step_t = min(2.0, max(0.3, deadline - time.monotonic()))
        try:
            tree = await client.send("Page.getFrameTree", {}, session_id=session_id, timeout=step_t)
            frame_obj = (tree.get("frameTree") or {}).get("frame") or {}
            frame_id = str(frame_obj.get("id") or "")
            frame_url = str(frame_obj.get("url") or "")
            full_frame_url = compose_frame_url(frame_obj)
            if not frame_id or (frame_url == "about:blank" and not url.startswith("about:")):
                await asyncio.sleep(0.05)
                continue
            world = await client.send(
                "Page.createIsolatedWorld",
                {"frameId": frame_id, "worldName": _NAV_PROBE_WORLD, "grantUniveralAccess": False},
                session_id=session_id,
                timeout=step_t,
            )
            ctx_id = world.get("executionContextId")
            if type(ctx_id) is not int:
                await asyncio.sleep(0.05)
                continue
            eval_res = await client.send(
                "Runtime.evaluate",
                {"expression": _NAV_READY_EXPR, "contextId": ctx_id, "returnByValue": True},
                session_id=session_id,
                timeout=step_t,
            )
        except CDPConnectionClosed:
            raise
        except BrowserError:
            await asyncio.sleep(0.05)
            continue
        val = (eval_res.get("result") or {}).get("value")
        if isinstance(val, dict):
            ready = val.get("ready")
            if isinstance(ready, str) and ready in {"interactive", "complete"}:
                raw_title = val.get("title")
                title = raw_title if isinstance(raw_title, str) else ""
                return full_frame_url or url, title
        await asyncio.sleep(0.05)
    raise BrowserError("timeout", f"Timed out waiting for navigation to {url!r}.")


def apply_navigated_within_document(tabs: dict[str, TabRecord], params: dict[str, Any], session_id: str | None) -> None:
    if not session_id:
        return
    url = str(params.get("url") or "")
    frame_id = str(params.get("frameId") or "")
    if not url:
        return
    for tab in tabs.values():
        if tab.session_id == session_id:
            if not tab.main_frame_id or not frame_id or frame_id == tab.main_frame_id:
                tab.url = url
            break


async def apply_frame_navigated(
    client: CDPClient | None,
    tabs: dict[str, TabRecord],
    active_tab_id: str,
    params: dict[str, Any],
    session_id: str | None,
    *,
    config: BrowserConfig,
    ensure_navigation_allowed: Callable[[str, BrowserConfig], str],
) -> str:
    frame = params.get("frame")
    if not isinstance(frame, dict) or frame.get("parentId"):
        return active_tab_id
    for tab in list(tabs.values()):
        if tab.session_id == session_id:
            tab.doc_epoch += 1
            tab.isolated_context_id = None
            tab.runtime_sha256 = ""
            raw_url = compose_frame_url(frame)
            if raw_url:
                tab.url = raw_url
                base_url = raw_url.split("#", 1)[0].split("?", 1)[0].lower()
                is_popup = any(tab.tab_id in other.opened_tabs for other in tabs.values())
                if is_popup and base_url not in {"about:blank", "about:srcdoc"} and client is not None:
                    try:
                        ensure_navigation_allowed(raw_url, config)
                    except BrowserError:
                        tabs.pop(tab.tab_id, None)
                        if active_tab_id == tab.tab_id:
                            active_tab_id = ""
                        with contextlib.suppress(BrowserError):
                            await client.send("Target.closeTarget", {"targetId": tab.target_id}, timeout=3.0)
            break
    return active_tab_id


def apply_dialog_opening(tabs: dict[str, TabRecord], params: dict[str, Any], session_id: str | None) -> None:
    if not session_id:
        return
    tab = next((t for t in tabs.values() if t.session_id == session_id), None)
    if tab is None:
        return
    tab.pending_dialog = {
        "type": str(params.get("type") or "alert"),
        "message": str(params.get("message") or ""),
        "defaultPrompt": str(params.get("defaultPrompt") or ""),
        "hasBrowserHandler": bool(params.get("hasBrowserHandler")),
    }
    tab.dialog_event.set()


def apply_dialog_closed(tabs: dict[str, TabRecord], session_id: str | None) -> None:
    if not session_id:
        return
    tab = next((t for t in tabs.values() if t.session_id == session_id), None)
    if tab is None:
        return
    tab.pending_dialog = None
    tab.dialog_event.clear()
    tab.dialog_closed_event.set()
