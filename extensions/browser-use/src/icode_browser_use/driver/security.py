# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Driver-side URL and DNS SSRF guard (enforces the exact same origin policy on redirects)."""

from __future__ import annotations

import asyncio
import ipaddress
import socket
from urllib.parse import urlsplit

from ..policy import check_navigation_url, normalize_origin
from ..protocol import BrowserError

_DEFAULT_PORTS = {"http": 80, "https": 443}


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
        raise BrowserError("blocked", f"DNS resolution failed for host {host!r}; navigation blocked.") from exc
    if not infos:
        raise BrowserError("blocked", f"DNS resolution returned no addresses for host {host!r}; navigation blocked.")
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
