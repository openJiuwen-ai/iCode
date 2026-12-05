# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Driver-side URL and DNS SSRF guard (enforces the exact same origin policy on redirects)."""

from __future__ import annotations

import asyncio
import contextlib
import ipaddress
import socket
from typing import TYPE_CHECKING, Any
from urllib.parse import urlsplit

from ..policy import check_navigation_url, normalize_origin
from ..protocol import BrowserError, ErrorCode, PageState

if TYPE_CHECKING:
    from ..cdp import CDPClient
    from .tabs import TabState

_DEFAULT_PORTS = {"http": 80, "https": 443}
_CHALLENGE_INTERSTITIAL_MAX_ELEMENTS = 25
_CHALLENGE_MARKERS = (
    "access denied",
    "robot or human",
    "verify you are human",
    "are you a robot",
    "just a moment",
    "attention required",
    "pardon our interruption",
    "human verification",
    "request blocked",
    "我是人类",
    "人机验证",
)


def classify_navigation_warning(state: PageState) -> str:
    """Return an actionable navigation warning for HTTP errors or sparse interstitial challenge gates."""
    http_status = state.http_status
    if http_status == 403:
        return "Site denied access (HTTP 403 Forbidden). Stop retrying this path and report the access restriction."
    if http_status == 429:
        return "Site rate-limited requests (HTTP 429 Too Many Requests). Stop polling this endpoint and report rate limiting."
    if http_status == 401:
        return "Site requires authentication (HTTP 401 Unauthorized). Stop and report sign-in requirement."
    if http_status is not None and http_status >= 500:
        return f"Site returned server error (HTTP {http_status})."
    if http_status == 404:
        return "Page not found (HTTP 404)."
    if len(state.elements) > _CHALLENGE_INTERSTITIAL_MAX_ELEMENTS:
        return ""
    haystack = " ".join([state.title, *state.headings[:4]]).lower()
    if any(marker in haystack for marker in _CHALLENGE_MARKERS):
        return (
            "Page appears to be an access restriction or human-verification challenge; "
            "stop retrying this path and report it honestly."
        )
    return ""


def _is_allowed_origin(url: str, allowed_origins: frozenset[str]) -> bool:
    try:
        parts = urlsplit(url)
        host = (parts.hostname or "").rstrip(".").lower()
        port = parts.port
    except ValueError:
        return False
    scheme = parts.scheme.lower()
    if scheme not in _DEFAULT_PORTS or not host:
        return False
    formatted_host = f"[{host}]" if ":" in host else host
    origin = (
        f"{scheme}://{formatted_host}"
        if port is None or port == _DEFAULT_PORTS[scheme]
        else f"{scheme}://{formatted_host}:{port}"
    )
    return origin in allowed_origins or any(normalize_origin(entry) == origin for entry in allowed_origins)


async def check_url_and_dns(url: str, allowed_origins: frozenset[str]) -> None:
    """Validate *url* synchronously via policy, then resolve DNS and block non-global IP addresses."""
    check_navigation_url(url, allowed_origins)
    if _is_allowed_origin(url, allowed_origins):
        return
    parts = urlsplit(url)
    host = (parts.hostname or "").rstrip(".").lower()
    try:
        ipaddress.ip_address(host)
        return  # Literal global IP already verified by check_navigation_url.
    except ValueError:
        pass
    loop = asyncio.get_running_loop()
    try:
        infos = await loop.getaddrinfo(host, None, type=socket.SOCK_STREAM)
    except OSError as exc:
        detail = exc.strerror or str(exc) or type(exc).__name__
        raise BrowserError(
            "unavailable",
            f"DNS resolution failed for host {host!r} ({detail}); navigation aborted without connecting.",
        ) from exc
    if not infos:
        raise BrowserError(
            "unavailable",
            f"DNS resolution returned no addresses for host {host!r}; navigation aborted without connecting.",
        )
    for info in infos:
        sockaddr = info[4]
        raw_ip = str(sockaddr[0]).split("%", 1)[0]
        try:
            addr = ipaddress.ip_address(raw_ip)
        except ValueError:
            continue
        if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
            addr = addr.ipv4_mapped
        if not addr.is_global:
            raise BrowserError("blocked", f"Navigation to host {host!r} resolving to private IP {addr} is blocked.")


async def handle_fetch_paused(
    cdp: CDPClient,
    params: dict[str, Any],
    session_id: str,
    tab: TabState | None,
    allowed_origins: frozenset[str],
) -> None:
    """Enforce URL/DNS SSRF policy on paused Document navigations and fail or continue the request."""
    request_id = str(params.get("requestId") or "")
    if not request_id:
        return
    url = str((params.get("request") or {}).get("url") or "")
    nav_error: tuple[ErrorCode, str] | None = None
    if url and url != "about:blank":
        try:
            await check_url_and_dns(url, allowed_origins)
        except BrowserError as exc:
            nav_error = (exc.code, exc.message)
    frame_id = str(params.get("frameId") or "")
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
