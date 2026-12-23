# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Top-level navigation helper for Browser Use v0.3 Chrome driver."""

from __future__ import annotations

import asyncio
import time
from typing import Any

from ..cdp import CDPClient
from ..protocol import BrowserError


async def navigate_and_wait_ready(
    client: CDPClient,
    session_id: str,
    url: str,
    *,
    timeout_s: float = 15.0,
) -> tuple[str, str]:
    """Navigate *session_id* to *url* and wait until ``document.readyState`` reaches interactive/complete."""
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
        try:
            eval_res = await client.send(
                "Runtime.evaluate",
                {
                    "expression": "({ready: document.readyState, url: String(location.href || ''), title: String(document.title || '')})",
                    "returnByValue": True,
                },
                session_id=session_id,
                timeout=min(2.0, max(0.3, deadline - time.monotonic())),
            )
        except BrowserError:
            await asyncio.sleep(0.05)
            continue
        val = (eval_res.get("result") or {}).get("value")
        if isinstance(val, dict) and val.get("ready") in {"interactive", "complete"}:
            return str(val.get("url") or url), str(val.get("title") or "")
        await asyncio.sleep(0.05)
    raise BrowserError("timeout", f"Timed out waiting for navigation to {url!r}.")
