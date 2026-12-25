# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Isolated World injection of SHA-256-verified DOM runtimes and tab state records."""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

from ..cdp import CDPClient
from ..protocol import BrowserError

DOM_RUNTIME_PATH = Path(__file__).resolve().parents[1] / "dom_runtime.js"
DOM_WRITE_RUNTIME_PATH = Path(__file__).resolve().parents[1] / "dom_write_runtime.js"
_ISOLATED_WORLD_NAME = "icode_browser_use_v3_isolated"


class DomRejectedBeforeMutationError(BrowserError):
    """Authoritative rejection returned by Isolated World proving zero mutation occurred."""


def load_verified_dom_runtime() -> tuple[str, str]:
    """Read read/write DOM runtimes once and return ``(combined_source, sha256_hex)``."""
    raw_read = DOM_RUNTIME_PATH.read_bytes()
    raw_write = DOM_WRITE_RUNTIME_PATH.read_bytes()
    combined = raw_read + b"\n" + raw_write
    digest = hashlib.sha256(combined).hexdigest().lower()
    return combined.decode("utf-8"), digest


@dataclass
class TabRecord:
    tab_id: str
    target_id: str
    session_id: str
    url: str = ""
    title: str = ""
    doc_epoch: int = 1
    main_frame_id: str = ""
    nav_error: tuple[str, str] | None = None
    isolated_context_id: int | None = None
    runtime_sha256: str = ""
    pending_dialog: dict[str, Any] | None = None
    dialog_event: asyncio.Event = field(default_factory=asyncio.Event)
    dialog_closed_event: asyncio.Event = field(default_factory=asyncio.Event)
    opened_tabs: list[str] = field(default_factory=list)


async def close_target_confirmed(client: CDPClient, target_id: str, *, timeout_s: float = 2.0) -> bool:
    """Request ``Target.closeTarget`` and return True only when CDP confirms ``success=true``."""
    try:
        res = await client.send("Target.closeTarget", {"targetId": target_id}, timeout=timeout_s)
    except BrowserError, TimeoutError:
        return False
    return isinstance(res, dict) and res.get("success") is True


async def activate_target_verified(client: CDPClient, target_id: str, *, timeout_s: float = 2.0) -> bool:
    """Request ``Target.activateTarget`` and return True only if CDP accepts the request."""
    try:
        await client.send("Target.activateTarget", {"targetId": target_id}, timeout=timeout_s)
    except BrowserError, TimeoutError:
        return False
    return True


def compose_frame_url(frame_obj: dict[str, Any]) -> str:
    """Return full top-level frame URL including ``urlFragment`` without duplicating ``#``."""
    frame_url = str(frame_obj.get("url") or "")
    frag = str(frame_obj.get("urlFragment") or "")
    if frame_url and frag and "#" not in frame_url:
        frag = frag if frag.startswith("#") else f"#{frag}"
        return f"{frame_url}{frag}"
    return frame_url


async def create_target_owned(
    client: CDPClient,
    *,
    url: str = "about:blank",
    timeout_s: float = 5.0,
    settle_s: float = 1.5,
) -> tuple[str, Literal["ok", "cancelled", "timeout"]]:
    """Create a page target while retaining responsibility for a late ``targetId`` on cancel or timeout.

    Returns ``(target_id, outcome)``. When ``outcome != "ok"`` and no ``targetId`` arrives within
    *settle_s*, returns ``("", outcome)`` so the caller quarantines the instance.
    """
    create_task: asyncio.Task[dict[str, Any]] = asyncio.create_task(
        client.send("Target.createTarget", {"url": url}, timeout=timeout_s + settle_s)
    )
    outcome: Literal["ok", "cancelled", "timeout"] = "ok"
    try:
        created = await asyncio.wait_for(asyncio.shield(create_task), timeout=timeout_s)
    except asyncio.CancelledError:
        outcome = "cancelled"
    except TimeoutError:
        outcome = "timeout"
    except BrowserError as exc:
        if exc.code != "timeout":
            raise
        outcome = "timeout"
    if outcome != "ok":
        if not create_task.done():
            try:
                created = await asyncio.wait_for(asyncio.shield(create_task), timeout=settle_s)
            except BaseException:  # noqa: BLE001 — late-target settle must quarantine on any failure
                create_task.cancel()
                with contextlib.suppress(BaseException):
                    await create_task
                return "", outcome
        else:
            try:
                created = create_task.result()
            except BaseException:  # noqa: BLE001 — late-target settle must quarantine on any failure
                return "", outcome
        tid = str(created.get("targetId") or "") if isinstance(created, dict) else ""
        return tid, outcome
    tid = str(created.get("targetId") or "") if isinstance(created, dict) else ""
    if not tid:
        raise BrowserError("chrome_error", "Target.createTarget did not return targetId.")
    return tid, "ok"


async def attach_page_target(
    client: CDPClient,
    target_id: str,
    *,
    enable_fetch_guard: Callable[[CDPClient, str], Any],
    timeout_s: float = 5.0,
) -> tuple[str, str, str]:
    """Attach a flattened CDP session, enable Page/Runtime + Fetch guard, and return ``(session_id, main_frame_id, url)``."""
    attached = await client.send("Target.attachToTarget", {"targetId": target_id, "flatten": True}, timeout=timeout_s)
    session_id = str(attached.get("sessionId") or "")
    if not session_id:
        raise BrowserError("chrome_error", "Target.attachToTarget did not return sessionId.")
    await client.send("Page.enable", {}, session_id=session_id, timeout=timeout_s)
    await client.send("Runtime.enable", {}, session_id=session_id, timeout=timeout_s)
    frame_tree = await client.send("Page.getFrameTree", {}, session_id=session_id, timeout=timeout_s)
    frame_obj = (frame_tree.get("frameTree") or {}).get("frame") or {}
    main_frame_id = str(frame_obj.get("id") or "")
    url = compose_frame_url(frame_obj)
    await enable_fetch_guard(client, session_id)
    return session_id, main_frame_id, url


async def refresh_tab_url_if_blank(client: CDPClient | None, tab: TabRecord) -> None:
    """Populate ``tab.url`` from ``Page.getFrameTree`` when a popup tab's cached URL is empty/about:*."""
    if client is None or client.closed:
        return
    if tab.url and not tab.url.startswith("about:"):
        return
    with contextlib.suppress(BrowserError):
        tree = await client.send("Page.getFrameTree", {}, session_id=tab.session_id, timeout=3.0)
        frame_obj = (tree.get("frameTree") or {}).get("frame") or {}
        live_url = compose_frame_url(frame_obj)
        if live_url and live_url != "about:blank":
            tab.url = live_url


async def ensure_isolated_runtime(
    client: CDPClient,
    tab: TabRecord,
    *,
    runtime_source: str,
    runtime_sha256: str,
    timeout_s: float = 5.0,
) -> int:
    """Create (if needed) an Isolated World for *tab* and install SHA-256-verified runtimes."""
    if tab.isolated_context_id is not None and tab.runtime_sha256 == runtime_sha256:
        return tab.isolated_context_id
    dl = time.monotonic() + max(0.05, timeout_s)
    frame_tree = await client.send(
        "Page.getFrameTree", {}, session_id=tab.session_id, timeout=max(0.05, dl - time.monotonic())
    )
    frame_id = str(((frame_tree.get("frameTree") or {}).get("frame") or {}).get("id") or "")
    if not frame_id:
        raise BrowserError("chrome_error", "Could not resolve top-level frameId for Isolated World.")
    world = await client.send(
        "Page.createIsolatedWorld",
        {
            "frameId": frame_id,
            "worldName": _ISOLATED_WORLD_NAME,
            "grantUniveralAccess": False,
        },
        session_id=tab.session_id,
        timeout=max(0.05, dl - time.monotonic()),
    )
    ctx_id = world.get("executionContextId")
    if type(ctx_id) is not int:
        raise BrowserError("chrome_error", "CDP createIsolatedWorld did not return executionContextId.")
    install = await client.send(
        "Runtime.evaluate",
        {
            "expression": runtime_source,
            "contextId": ctx_id,
            "returnByValue": True,
        },
        session_id=tab.session_id,
        timeout=max(0.05, dl - time.monotonic()),
    )
    if install.get("exceptionDetails"):
        raise BrowserError("chrome_error", f"Failed to install dom runtime: {install['exceptionDetails']}")
    tab.isolated_context_id = ctx_id
    tab.runtime_sha256 = runtime_sha256
    return ctx_id


async def call_isolated_dom(
    client: CDPClient,
    tab: TabRecord,
    *,
    runtime_source: str,
    runtime_sha256: str,
    run_id: str,
    doc_epoch: int,
    op: str,
    payload: dict[str, Any],
    timeout_s: float = 10.0,
    on_before_wire: Callable[[], None] | None = None,
) -> dict[str, Any]:
    """Invoke ``__icodeV3Call`` strictly inside the tab's Isolated World (never page JS world)."""
    dl = time.monotonic() + max(0.05, timeout_s)
    ctx_id = await ensure_isolated_runtime(
        client,
        tab,
        runtime_source=runtime_source,
        runtime_sha256=runtime_sha256,
        timeout_s=max(0.05, dl - time.monotonic()),
    )
    req_json = json.dumps({"runId": run_id, "docEpoch": doc_epoch, "op": op, "payload": payload}, ensure_ascii=False)
    eval_res = await client.send(
        "Runtime.evaluate",
        {
            "expression": f"globalThis.__icodeV3Call({req_json})",
            "contextId": ctx_id,
            "returnByValue": True,
        },
        session_id=tab.session_id,
        timeout=max(0.05, dl - time.monotonic()),
        on_before_wire=on_before_wire,
    )
    return _unwrap_dom_response(eval_res, op=op)


async def call_isolated_dom_async(
    client: CDPClient,
    tab: TabRecord,
    *,
    runtime_source: str,
    runtime_sha256: str,
    run_id: str,
    doc_epoch: int,
    op: str,
    payload: dict[str, Any],
    timeout_s: float = 10.0,
    on_before_wire: Callable[[], None] | None = None,
) -> dict[str, Any]:
    """Invoke ``__icodeV3CallAsync`` inside the Isolated World with ``awaitPromise=True``."""
    dl = time.monotonic() + max(0.05, timeout_s)
    ctx_id = await ensure_isolated_runtime(
        client,
        tab,
        runtime_source=runtime_source,
        runtime_sha256=runtime_sha256,
        timeout_s=max(0.05, dl - time.monotonic()),
    )
    req_json = json.dumps({"runId": run_id, "docEpoch": doc_epoch, "op": op, "payload": payload}, ensure_ascii=False)
    eval_res = await client.send(
        "Runtime.evaluate",
        {
            "expression": f"globalThis.__icodeV3CallAsync({req_json})",
            "contextId": ctx_id,
            "returnByValue": True,
            "awaitPromise": True,
        },
        session_id=tab.session_id,
        timeout=max(0.05, dl - time.monotonic()),
        on_before_wire=on_before_wire,
    )
    return _unwrap_dom_response(eval_res, op=op)


def _unwrap_dom_response(eval_res: dict[str, Any], *, op: str) -> dict[str, Any]:
    if eval_res.get("exceptionDetails"):
        desc = str(
            (eval_res["exceptionDetails"].get("exception") or {}).get("description") or eval_res["exceptionDetails"]
        )
        raise BrowserError("chrome_error", f"Isolated DOM evaluation failed: {desc}")
    val = (eval_res.get("result") or {}).get("value")
    if not isinstance(val, dict):
        raise BrowserError("protocol_error", "DOM runtime returned a non-object response.")
    if val.get("ok") is not True:
        code = str(val.get("error") or "invalid_input")
        msg = str(val.get("message") or f"DOM op {op} failed.")
        if val.get("mutated") is False:
            raise DomRejectedBeforeMutationError(code, msg)
        raise BrowserError(code, msg)
    return val


async def read_tab_title_live(
    client: CDPClient,
    tab: TabRecord,
    *,
    runtime_source: str,
    runtime_sha256: str,
) -> str:
    """Read live ``document.title`` from the tab's Isolated World and update cache."""
    if tab.pending_dialog is not None:
        raise BrowserError("dialog_open", "Cannot read live title while a JavaScript dialog is open.")
    res = await call_isolated_dom(
        client,
        tab,
        runtime_source=runtime_source,
        runtime_sha256=runtime_sha256,
        run_id=f"title-{tab.doc_epoch}",
        doc_epoch=tab.doc_epoch,
        op="tabTitle",
        payload={},
        timeout_s=4.0,
    )
    val = res.get("value")
    if not isinstance(val, str):
        raise BrowserError("protocol_error", "tabTitle did not return a string.")
    tab.title = val
    return val


async def snapshot_tab(
    client: CDPClient,
    tab: TabRecord,
    *,
    runtime_source: str,
    runtime_sha256: str,
    limit: int = 80,
    root_css: str | None = None,
) -> dict[str, Any]:
    """Capture a bounded DOM snapshot from the tab's Isolated World."""
    payload: dict[str, Any] = {"limit": limit}
    if root_css:
        payload["rootCss"] = root_css
    res = await call_isolated_dom(
        client,
        tab,
        runtime_source=runtime_source,
        runtime_sha256=runtime_sha256,
        run_id=f"snap-{tab.doc_epoch}",
        doc_epoch=tab.doc_epoch,
        op="snapshot",
        payload=payload,
    )
    val = res.get("value")
    if not isinstance(val, dict):
        raise BrowserError("protocol_error", "snapshot returned a non-object value.")
    if isinstance(val.get("title"), str):
        tab.title = val["title"]
    return val


async def handle_popup_target_created(
    client: CDPClient,
    params: dict[str, Any],
    *,
    tabs: dict[str, TabRecord],
    config: Any,
    ensure_navigation_allowed: Callable[[str, Any], str],
    enable_fetch_guard: Callable[[CDPClient, str], Any],
    make_tab_id: Callable[[], str],
) -> str | None:
    """Attach a policy-allowed popup page target opened by an existing managed tab."""
    info = params.get("targetInfo")
    if not isinstance(info, dict) or info.get("type") != "page":
        return None
    opener_id = str(info.get("openerId") or "")
    target_id = str(info.get("targetId") or "")
    if not opener_id or not target_id:
        return None
    if any(t.target_id == target_id for t in tabs.values()):
        return None
    opener = next((t for t in tabs.values() if t.target_id == opener_id), None)
    if opener is None:
        return None
    raw_url = str(info.get("url") or "")
    if raw_url and raw_url != "about:blank":
        try:
            ensure_navigation_allowed(raw_url, config)
        except BrowserError:
            with contextlib.suppress(BrowserError):
                await client.send("Target.closeTarget", {"targetId": target_id}, timeout=3.0)
            return None
    try:
        session_id, main_frame_id, frame_url = await attach_page_target(
            client, target_id, enable_fetch_guard=enable_fetch_guard
        )
        raw_url = frame_url or raw_url
    except BrowserError:
        return None
    new_id = make_tab_id()
    tabs[new_id] = TabRecord(
        tab_id=new_id,
        target_id=target_id,
        session_id=session_id,
        url=raw_url,
        title=str(info.get("title") or ""),
        main_frame_id=main_frame_id,
    )
    opener.opened_tabs.append(new_id)
    return new_id


async def sync_active_tab_focus(
    client: CDPClient | None,
    tabs: dict[str, TabRecord],
    current_active_id: str,
    *,
    runtime_source: str,
    runtime_sha256: str,
    force_verify: bool = False,
) -> str:
    """Verify which managed tab actually holds foreground focus; clear stale active markers if uncertain."""
    if client is None or client.closed or not tabs:
        return ""
    if len(tabs) <= 1 and not force_verify:
        return current_active_id if current_active_id in tabs else ""

    async def _probe(tab: TabRecord) -> bool | None:
        if tab.pending_dialog is not None:
            return None
        try:
            res = await call_isolated_dom(
                client,
                tab,
                runtime_source=runtime_source,
                runtime_sha256=runtime_sha256,
                run_id=f"focus-{tab.doc_epoch}",
                doc_epoch=tab.doc_epoch,
                op="tabFocus",
                payload={},
                timeout_s=1.0,
            )
        except BrowserError:
            return None
        val = res.get("value")
        return bool(val.get("visible") is True and val.get("focused") is True) if isinstance(val, dict) else None

    if current_active_id in tabs:
        cur_state = await _probe(tabs[current_active_id])
        if cur_state is True:
            return current_active_id
        if cur_state is None and not force_verify:
            return current_active_id
    focused_ids: list[str] = []
    for tab in list(tabs.values()):
        state = await _probe(tab)
        if state is True and tab.tab_id in tabs:
            focused_ids.append(tab.tab_id)
    return focused_ids[0] if len(focused_ids) == 1 else ""


async def rollback_provisional_target(
    client: CDPClient,
    *,
    tabs: dict[str, TabRecord],
    created_target_id: str,
    provisional_tab_id: str,
    prev_active_id: str,
    prev_target_id: str,
) -> tuple[bool, str, str]:
    """Close a provisional target first, popping its tab record only on confirmed close.

    Returns ``(ok, next_active_tab_id, warning)``.
    """
    if not created_target_id:
        return True, prev_active_id if prev_active_id in tabs else "", ""
    closed_ok = await close_target_confirmed(client, created_target_id, timeout_s=2.0)
    if not closed_ok:
        return False, "", f"Failed to confirm closing provisional target {created_target_id}."
    if provisional_tab_id:
        tabs.pop(provisional_tab_id, None)
    if prev_active_id and prev_active_id in tabs and prev_target_id:
        restored = await activate_target_verified(client, prev_target_id, timeout_s=2.0)
        return True, (prev_active_id if restored else ""), ""
    return True, "", ""


async def poll_wait_for(
    client: CDPClient,
    get_tab: Callable[[str], TabRecord],
    tab_id: str,
    *,
    runtime_source: str,
    runtime_sha256: str,
    css: str,
    state: str,
    timeout_s: float,
    expected_doc_epoch: int | None,
    monotonic: Callable[[], float],
) -> bool:
    """Poll ``waitCheck`` with a pinned ``doc_epoch`` so navigation never silently switches target docs."""
    tab = get_tab(tab_id)
    pinned_epoch = tab.doc_epoch if expected_doc_epoch is None else expected_doc_epoch
    clamped = max(0.0, min(timeout_s, 15.0))
    deadline = monotonic() + clamped
    while True:
        tab = get_tab(tab_id)
        if tab.doc_epoch != pinned_epoch:
            raise BrowserError("doc_changed", "Top-level document changed while waiting.")
        rem = deadline - monotonic()
        if rem <= 0:
            return False
        try:
            res = await call_isolated_dom(
                client,
                tab,
                runtime_source=runtime_source,
                runtime_sha256=runtime_sha256,
                run_id=f"wait-{pinned_epoch}",
                doc_epoch=pinned_epoch,
                op="waitCheck",
                payload={"css": css, "state": state},
                timeout_s=max(0.05, rem),
            )
        except BrowserError as exc:
            try:
                cur_tab = get_tab(tab_id)
            except BrowserError:
                raise BrowserError("doc_changed", "Top-level document changed during wait check.") from None
            if cur_tab.doc_epoch != pinned_epoch:
                raise BrowserError("doc_changed", "Top-level document changed during wait check.") from None
            if exc.code == "timeout" and monotonic() >= deadline:
                return False
            raise
        try:
            cur_tab = get_tab(tab_id)
        except BrowserError:
            raise BrowserError("doc_changed", "Top-level document changed during wait check.") from None
        if cur_tab.doc_epoch != pinned_epoch:
            raise BrowserError("doc_changed", "Top-level document changed during wait check.")
        val = res.get("value")
        if monotonic() > deadline:
            return False
        if isinstance(val, dict) and val.get("ready") is True:
            return True
        if monotonic() >= deadline:
            return False
        await asyncio.sleep(min(0.05, max(0.0, deadline - monotonic())))
