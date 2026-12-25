# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Top-level navigation helper for Browser Use v0.3 Chrome driver."""

from __future__ import annotations

import asyncio
import time
from typing import Any

from ..cdp import CDPClient, CDPConnectionClosed
from ..protocol import BrowserError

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
            frag = str(frame_obj.get("urlFragment") or "")
            full_frame_url = f"{frame_url}{frag}" if frame_url and frag and "#" not in frame_url else frame_url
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
