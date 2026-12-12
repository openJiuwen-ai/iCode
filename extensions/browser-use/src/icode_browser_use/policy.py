# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Pure policy tables: runtime config, owner identity and lifetime, per-tool rules, navigation URL checks.

Every decision about *who* owns a browser, *how long* it may sit idle and *what* a tool may do lives
here; the adapter gate and the registry only execute these decisions (zero chrys / CDP imports).
"""

from __future__ import annotations

import ipaddress
import math
import os
import re
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Literal
from urllib.parse import urlsplit

from .protocol import BrowserError

OwnerKey = tuple[str | None, str, str]
Scope = Literal["session", "invocation"]

_ENV_PREFIX = "ICODE_BROWSER_"
_DEFAULT_PORTS = {"http": 80, "https": 443}
_LEGACY_IPV4_RE = re.compile(r"^(?:0x[0-9a-f]*|[0-9]+)(?:\.(?:0x[0-9a-f]*|[0-9]+)){0,3}$", re.IGNORECASE)


def _canonical_origin(scheme: str, host: str, port: int | None) -> str:
    formatted_host = f"[{host}]" if ":" in host else host
    if port is None or port == _DEFAULT_PORTS.get(scheme):
        return f"{scheme}://{formatted_host}"
    return f"{scheme}://{formatted_host}:{port}"


def normalize_origin(raw: str) -> str | None:
    """Canonicalize a bare HTTP(S) origin as ``scheme://host[:non-default-port]``, or return None if invalid."""
    text = raw.strip()
    if not text:
        return None
    try:
        parts = urlsplit(text)
        host = (parts.hostname or "").rstrip(".").lower()
        port = parts.port
    except ValueError:
        return None
    scheme = parts.scheme.lower()
    if (
        scheme not in _DEFAULT_PORTS
        or not host
        or parts.username is not None
        or parts.password is not None
        or parts.path not in {"", "/"}
        or parts.query
        or parts.fragment
    ):
        return None
    return _canonical_origin(scheme, host, port)


@dataclass(frozen=True, slots=True)
class BrowserConfig:
    """Process-wide knobs, snapshotted once from ``ICODE_BROWSER_*``; a value <= 0 disables that limit."""

    max_instances: int = 4
    session_idle_seconds: float = 1800.0
    invocation_idle_seconds: float = 90.0
    start_timeout: float = 30.0
    op_timeout: float = 300.0
    close_timeout: float = 10.0
    screenshot_keep: int = 50
    allowed_origins: frozenset[str] = frozenset()
    executable: str = ""
    headless: bool = True

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> BrowserConfig:
        source = os.environ if env is None else env
        defaults = cls()

        def number(name: str, default: float) -> float:
            raw = source.get(_ENV_PREFIX + name, "").strip()
            if not raw:
                return default
            try:
                value = float(raw)
            except ValueError:
                return default
            return value if math.isfinite(value) else default

        def flag(name: str, default: bool) -> bool:
            raw = source.get(_ENV_PREFIX + name, "").strip().lower()
            if not raw:
                return default
            if raw in {"1", "true", "yes", "on"}:
                return True
            if raw in {"0", "false", "no", "off"}:
                return False
            return default

        origins = source.get(_ENV_PREFIX + "ALLOWED_ORIGINS", "")
        return cls(
            max_instances=max(1, int(number("MAX_INSTANCES", defaults.max_instances))),
            session_idle_seconds=number("SESSION_IDLE_SECONDS", defaults.session_idle_seconds),
            invocation_idle_seconds=number("INVOCATION_IDLE_SECONDS", defaults.invocation_idle_seconds),
            start_timeout=number("START_TIMEOUT", defaults.start_timeout),
            op_timeout=number("OP_TIMEOUT", defaults.op_timeout),
            close_timeout=number("CLOSE_TIMEOUT", defaults.close_timeout),
            screenshot_keep=max(0, int(number("SCREENSHOT_KEEP", defaults.screenshot_keep))),
            allowed_origins=frozenset(
                origin for raw in origins.split(",") if (origin := normalize_origin(raw)) is not None
            ),
            executable=source.get(_ENV_PREFIX + "EXECUTABLE", "").strip(),
            headless=flag("HEADLESS", defaults.headless),
        )


@dataclass(frozen=True, slots=True)
class Owner:
    """Who holds a browser: identity key, lifetime scope, and idle reclaim delay in seconds (<= 0: never)."""

    key: OwnerKey
    scope: Scope
    idle_seconds: float


def resolve_owner(
    session_id: str | None, invocation_type: str | None, invocation_id: str | None, config: BrowserConfig
) -> Owner:
    """Map a host invocation to its browser owner.

    The main chat owns one browser per session (whichever agent profile runs the turn), kept across
    turns; a sub-agent call or workflow node activation owns its own short-lived browser. Side
    questions and unknown invocation kinds get no browser at all.
    """
    match invocation_type or "turn":
        case "turn":
            return Owner((session_id, "session", ""), "session", config.session_idle_seconds)
        case "sub_agent" | "workflow_node" as kind if invocation_id:
            return Owner((session_id, kind, invocation_id), "invocation", config.invocation_idle_seconds)
        case kind:
            raise BrowserError("unavailable", f"Browser tools are not available in a {kind} invocation.")


@dataclass(frozen=True, slots=True)
class ToolSpec:
    """One tool's fixed rules: approval, result token budget, and whether it may run while a JS dialog is open."""

    requires_approval: bool
    max_tokens: int
    allowed_with_dialog: bool = False


TOOL_SPECS: Mapping[str, ToolSpec] = {
    "browser_goto": ToolSpec(requires_approval=True, max_tokens=4000),
    "browser_act": ToolSpec(requires_approval=True, max_tokens=4000),
    "browser_read": ToolSpec(requires_approval=False, max_tokens=4000),
    "browser_query": ToolSpec(requires_approval=False, max_tokens=4000),
    "browser_tabs": ToolSpec(requires_approval=True, max_tokens=2000),
    "browser_dialog": ToolSpec(requires_approval=True, max_tokens=2000, allowed_with_dialog=True),
    "browser_screenshot": ToolSpec(requires_approval=False, max_tokens=1000),
    "browser_close": ToolSpec(requires_approval=False, max_tokens=1000, allowed_with_dialog=True),
}


def _legacy_ipv4(host: str) -> ipaddress.IPv4Address | None:
    """Parse the WHATWG IPv4 forms browsers accept besides dotted quads (``127.1``, ``0x7f.1``, ``2130706433``)."""
    if not _LEGACY_IPV4_RE.fullmatch(host):
        return None
    numbers: list[int] = []
    for part in host.split("."):
        if part[:2].lower() == "0x":
            base, digits = 16, part[2:] or "0"
        elif len(part) > 1 and part.startswith("0"):
            base, digits = 8, part[1:]
        else:
            base, digits = 10, part
        try:
            numbers.append(int(digits, base))
        except ValueError:
            return None
    *head, last = numbers
    if any(n > 255 for n in head) or last >= 256 ** (4 - len(head)):
        return None
    value = last
    for index, number in enumerate(head):
        value += number << (8 * (3 - index))
    return ipaddress.IPv4Address(value)


def check_navigation_url(url: str, allowed_origins: frozenset[str]) -> str | None:
    """Reject non-HTTP(S) URLs and literal loopback/private targets before any browser work.

    Return the hostname requiring DNS checks, or None when no lookup is needed.
    Origins listed in ``allowed_origins`` (e.g. a local testbed) bypass the private-address check.
    """
    try:
        parts = urlsplit(url)
        host = (parts.hostname or "").rstrip(".").lower()
        port = parts.port
    except ValueError as exc:
        raise BrowserError("bad_request", f"Invalid URL {url!r}.") from exc
    scheme = parts.scheme.lower()
    if scheme not in _DEFAULT_PORTS or not host:
        raise BrowserError("blocked", "Only absolute http(s) URLs can be opened.")
    origin = _canonical_origin(scheme, host, port)
    if origin in allowed_origins or any(normalize_origin(entry) == origin for entry in allowed_origins):
        return None
    try:
        ip = ipaddress.ip_address(host)
        dns_host = None
    except ValueError:
        # Screen legacy IPv4 spellings locally without bypassing the driver's resolver.
        ip = _legacy_ipv4(host)
        dns_host = host
    if host == "localhost" or host.endswith(".localhost") or (ip is not None and not ip.is_global):
        raise BrowserError("blocked", f"Navigation to loopback or private host {host!r} is blocked.")
    return dns_host
