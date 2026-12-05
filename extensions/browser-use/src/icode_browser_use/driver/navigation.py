# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Navigation, tab-management, and JS-dialog CDP flows extracted from ``driver.chrome``."""

from __future__ import annotations

import asyncio
import time
from collections.abc import Awaitable, Callable
from typing import Any

from ..cdp import CDPClient
from ..protocol import ActionOutcome, BrowserError, GotoAction, PageState, TabAction
from .security import check_url_and_dns, classify_navigation_warning
from .tabs import TabState, await_dialog_interruptible


async def navigate_tab(
    cdp: CDPClient,
    tab: TabState,
    *,
    url: str,
    action: GotoAction,
    allowed_origins: frozenset[str],
    settle: Callable[[TabState, bool], Awaitable[None]],
    capture: Callable[[TabState], Awaitable[PageState]],
    dialog_event: asyncio.Event | None = None,
) -> ActionOutcome:
    """Execute goto/reload/back/forward on *tab*, recovering crashed tabs on goto/reload."""
    tab.consume_nav_error()
    tab.http_status = None
    tab.dom_ready.clear()
    if action == "goto":
        await check_url_and_dns(url, allowed_origins)
        res = await await_dialog_interruptible(
            tab,
            cdp.send("Page.navigate", {"url": url}, session_id=tab.session_id, timeout=15.0),
            dialog_event=dialog_event,
        )
        if res is None:
            return ActionOutcome(state=await capture(tab))
        err_text = str(res.get("errorText") or "")
        if nav_err := tab.consume_nav_error():
            raise BrowserError(nav_err[0], nav_err[1])
        if "ERR_BLOCKED_BY_CLIENT" in err_text:
            raise BrowserError("blocked", f"Navigation blocked ({err_text}).")
        if err_text:
            raise BrowserError("unavailable", f"Navigation failed: {err_text}")
        tab.crashed = False
        tab.crash_reason = ""
        await settle(tab, True)
    elif action == "reload":
        res = await await_dialog_interruptible(
            tab,
            cdp.send("Page.reload", {}, session_id=tab.session_id, timeout=15.0),
            dialog_event=dialog_event,
        )
        if res is None:
            return ActionOutcome(state=await capture(tab))
        tab.crashed = False
        tab.crash_reason = ""
        await settle(tab, True)
    else:
        hist = await cdp.send("Page.getNavigationHistory", session_id=tab.session_id, timeout=5.0)
        idx = int(hist.get("currentIndex") or 0)
        entries = hist.get("entries") or []
        target_idx = idx - 1 if action == "back" else idx + 1
        if not (0 <= target_idx < len(entries)):
            raise BrowserError("bad_request", f"Cannot navigate {action}: no history entry.")
        await cdp.send("Page.navigateToHistoryEntry", {"entryId": entries[target_idx]["id"]}, session_id=tab.session_id)
        await settle(tab, True)
    state = await capture(tab)
    return ActionOutcome(state=state, warning=classify_navigation_warning(state))


async def manage_tabs(
    cdp: CDPClient,
    tabs: dict[str, TabState],
    *,
    action: TabAction,
    tab_id: str,
    url: str,
    allowed_origins: frozenset[str],
    set_active: Callable[[str], None],
    require_active: Callable[[], TabState],
    wait_attaches: Callable[[], Awaitable[None]],
    settle: Callable[[TabState, bool], Awaitable[None]],
    capture: Callable[[TabState], Awaitable[PageState]],
    sleep: Callable[[float], Awaitable[None]],
    ensure_focus: Callable[[TabState], Awaitable[None]] | None = None,
    dialog_event: asyncio.Event | None = None,
) -> ActionOutcome:
    """Execute tab switch/close/new operations with exact targetId attachment and safe active updates."""
    if action == "switch":
        target = tabs.get(tab_id)
        if target is None:
            raise BrowserError("not_found", f"Unknown tab_id {tab_id!r}.")
        await cdp.send("Target.activateTarget", {"targetId": target.target_id}, timeout=5.0)
        set_active(target.tab_id)
        if target.crashed:
            raise BrowserError(
                "unavailable",
                f"Tab {target.tab_id} crashed ({target.crash_reason}); recover with browser_goto or close it.",
            )
        await settle(target, False)
        return ActionOutcome(state=await capture(target))
    if action == "close":
        target = tabs.get(tab_id)
        if target is None:
            raise BrowserError("not_found", f"Unknown tab_id {tab_id!r}.")
        if len(tabs) <= 1:
            raise BrowserError("bad_request", "Cannot close the last open tab; call browser_close instead.")
        await cdp.send("Target.closeTarget", {"targetId": target.target_id}, timeout=5.0)
        await sleep(0.05)
        active = require_active()
        if ensure_focus is not None:
            await ensure_focus(active)
        return ActionOutcome(state=await capture(active))
    if url:
        await check_url_and_dns(url, allowed_origins)
    # Create about:blank first so Fetch/Page/Network are fully armed before navigating to *url*.
    created = await cdp.send("Target.createTarget", {"url": "about:blank"}, timeout=10.0)
    target_id = str(created.get("targetId") or "")
    if not target_id:
        raise BrowserError("unavailable", "Chrome did not return a targetId for the new tab.")
    deadline = time.monotonic() + 5.0
    new_id = ""
    while time.monotonic() < deadline:
        if matched := next((t.tab_id for t in tabs.values() if t.target_id == target_id), ""):
            new_id = matched
            break
        await sleep(0.03)
    if not new_id:
        raise BrowserError("timeout", "New tab did not attach in time.")
    await wait_attaches()
    set_active(new_id)
    tab = tabs[new_id]
    if ensure_focus is not None:
        await ensure_focus(tab)
    if url:
        return await navigate_tab(
            cdp,
            tab,
            url=url,
            action="goto",
            allowed_origins=allowed_origins,
            settle=settle,
            capture=capture,
            dialog_event=dialog_event,
        )
    state = await capture(tab)
    return ActionOutcome(state=state, warning=classify_navigation_warning(state))


async def handle_dialog(
    cdp: CDPClient,
    dialog_tab: TabState | None,
    *,
    accept: bool,
    prompt_text: str,
    on_cleared: Callable[[], None],
    sleep: Callable[[float], Awaitable[None]],
    require_active: Callable[[], TabState],
    has_open_dialog: Callable[[], bool],
    ensure_focus: Callable[[TabState], Awaitable[None]],
    capture: Callable[[TabState], Awaitable[PageState]],
) -> ActionOutcome:
    """Accept or dismiss the active JavaScript dialog on *dialog_tab*, then sync focus and snapshot active tab."""
    if dialog_tab is None or dialog_tab.dialog is None:
        raise BrowserError("not_found", "No JavaScript dialog is currently open.")
    params: dict[str, Any] = {"accept": accept}
    if prompt_text:
        params["promptText"] = prompt_text
    await cdp.send("Page.handleJavaScriptDialog", params, session_id=dialog_tab.session_id, timeout=5.0)
    dialog_tab.dialog = None
    dialog_tab.dialog_event.clear()
    on_cleared()
    await sleep(0.08)
    active = require_active()
    if not has_open_dialog():
        await ensure_focus(active)
    return ActionOutcome(state=await capture(active))
