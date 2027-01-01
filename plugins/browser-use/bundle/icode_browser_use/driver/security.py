# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Security guards for Browser Use v0.3 Chrome driver (download denial & document origin checks).

Scope (explicit boundary): CDP ``Fetch.enable`` covers driver-initiated ``Document``
navigation, HTTP ``3xx`` document redirects, and same-session iframe document loads.
Page-initiated subresources (``img``, ``script``, ``fetch``, ``XHR``, stylesheets, media)
and multi-process OOPIF child sessions are governed by isolated Chrome and host network
policy; this driver does not act as an L7 egress firewall.
"""

from __future__ import annotations

import contextlib
from typing import TYPE_CHECKING, Any

from ..cdp import CDPClient, CDPTimeout
from ..policy import BrowserConfig, validate_url, validate_url_async
from ..protocol import BrowserError

if TYPE_CHECKING:
    from .tabs import TabRecord

_INLINE_DOC_URLS = frozenset({"about:blank", "about:srcdoc"})


async def disable_downloads(client: CDPClient) -> None:
    """Deny all automatic browser downloads fail-closed."""
    try:
        await client.send("Browser.setDownloadBehavior", {"behavior": "deny"}, timeout=5.0)
    except CDPTimeout, BrowserError:
        try:
            await client.send("Page.setDownloadBehavior", {"behavior": "deny"}, timeout=5.0)
        except (CDPTimeout, BrowserError) as exc:
            raise BrowserError("chrome_error", f"Failed to disable automatic browser downloads: {exc}") from exc


async def enable_document_fetch_guard(client: CDPClient, session_id: str) -> None:
    """Pause Document requests before network send so 3xx redirects and same-session iframes share origin policy.

    Subresources and OOPIF child sessions are explicitly outside this guard's contract.
    """
    await client.send(
        "Fetch.enable",
        {"patterns": [{"resourceType": "Document", "requestStage": "Request"}]},
        session_id=session_id,
        timeout=5.0,
    )


async def handle_fetch_paused(
    client: CDPClient,
    params: dict[str, Any],
    session_id: str,
    tab: TabRecord | None,
    config: BrowserConfig,
) -> None:
    """Validate paused Document requests (including redirects and iframes) fail-closed."""
    request_id = str(params.get("requestId") or "")
    if not request_id:
        return
    url = str((params.get("request") or {}).get("url") or "")
    base_url = url.split("#", 1)[0].split("?", 1)[0].lower()
    nav_error: tuple[str, str] | None = None
    if url and base_url not in _INLINE_DOC_URLS:
        try:
            await validate_url_async(url, config)
        except BrowserError as exc:
            nav_error = (exc.code, exc.message)

    frame_id = str(params.get("frameId") or "")
    is_main = tab is not None and (not frame_id or not tab.main_frame_id or frame_id == tab.main_frame_id)
    if nav_error is not None:
        if is_main and tab is not None:
            tab.nav_error = nav_error
        with contextlib.suppress(BrowserError):
            await client.send(
                "Fetch.failRequest",
                {"requestId": request_id, "errorReason": "BlockedByClient"},
                session_id=session_id,
                timeout=5.0,
            )
        return
    with contextlib.suppress(BrowserError):
        await client.send("Fetch.continueRequest", {"requestId": request_id}, session_id=session_id, timeout=5.0)


def ensure_navigation_allowed(url: str, config: BrowserConfig) -> str:
    return validate_url(url, config)
