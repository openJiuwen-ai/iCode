# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Isolated World injection of SHA-256-verified DOM runtimes and tab state records."""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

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
    url = str(frame_obj.get("url") or "")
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
        live_url = str(((tree.get("frameTree") or {}).get("frame") or {}).get("url") or "")
        if live_url and live_url != "about:blank":
            tab.url = live_url


async def ensure_isolated_runtime(
    client: CDPClient,
    tab: TabRecord,
    *,
    runtime_source: str,
    runtime_sha256: str,
) -> int:
    """Create (if needed) an Isolated World for *tab* and install SHA-256-verified runtimes."""
    if tab.isolated_context_id is not None and tab.runtime_sha256 == runtime_sha256:
        return tab.isolated_context_id
    frame_tree = await client.send("Page.getFrameTree", {}, session_id=tab.session_id, timeout=5.0)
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
        timeout=5.0,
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
        timeout=5.0,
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
    ctx_id = await ensure_isolated_runtime(
        client,
        tab,
        runtime_source=runtime_source,
        runtime_sha256=runtime_sha256,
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
        timeout=timeout_s,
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
    ctx_id = await ensure_isolated_runtime(
        client,
        tab,
        runtime_source=runtime_source,
        runtime_sha256=runtime_sha256,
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
        timeout=timeout_s,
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
