# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Owner policy, URL/origin allowlist, helper pinning, and hard execution budgets for v0.3."""

from __future__ import annotations

import asyncio
import hashlib
import ipaddress
import os
import re
import socket
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Final
from urllib.parse import urlsplit

from .protocol import BrowserError

DEFAULT_TIMEOUT_SECONDS: Final = 20.0
DEFAULT_CLOSE_TIMEOUT_SECONDS: Final = 5.0
DEFAULT_START_TIMEOUT_SECONDS: Final = 20.0
DEFAULT_MAX_CALLS: Final = 128
DEFAULT_MAX_WRITES: Final = 16
DEFAULT_MAX_FRAME_BYTES: Final = 256 * 1024
DEFAULT_MAX_QUERY_CODE_BYTES: Final = 16 * 1024
DEFAULT_MAX_RUN_CODE_BYTES: Final = 4 * 1024
DEFAULT_SANDBOX_MEMORY_BYTES: Final = 128 * 1024 * 1024
DEFAULT_MAX_INSTANCES: Final = 2
DEFAULT_IDLE_TIMEOUT_SECONDS: Final = 600.0
DEFAULT_MAX_OUTPUT_CHARS: Final = 16_000
DEFAULT_SCREENSHOT_MAX_BYTES: Final = 8 * 1024 * 1024
ALLOWED_SCHEMES: Final = frozenset({"http", "https"})

OwnerKey = tuple[str, str]


@dataclass(frozen=True, slots=True)
class BrowserConfig:
    headless: bool = True
    allow_private_origins: bool = False
    allowed_origins: frozenset[str] = field(default_factory=frozenset)
    write_allowed_origins: frozenset[str] = field(default_factory=frozenset)
    chrome_path: str = ""
    helper_path: str = ""
    helper_sha256: str = ""
    screenshot_dir: str = ""
    start_timeout: float = DEFAULT_START_TIMEOUT_SECONDS
    op_timeout: float = DEFAULT_TIMEOUT_SECONDS
    close_timeout: float = DEFAULT_CLOSE_TIMEOUT_SECONDS
    idle_timeout: float = DEFAULT_IDLE_TIMEOUT_SECONDS
    max_instances: int = DEFAULT_MAX_INSTANCES
    max_calls: int = DEFAULT_MAX_CALLS
    max_writes: int = DEFAULT_MAX_WRITES
    max_frame_bytes: int = DEFAULT_MAX_FRAME_BYTES
    max_query_code_bytes: int = DEFAULT_MAX_QUERY_CODE_BYTES
    max_run_code_bytes: int = DEFAULT_MAX_RUN_CODE_BYTES
    sandbox_memory_bytes: int = DEFAULT_SANDBOX_MEMORY_BYTES
    max_output_chars: int = DEFAULT_MAX_OUTPUT_CHARS

    @classmethod
    def from_env(cls) -> BrowserConfig:
        raw_private = os.environ.get("ICODE_BROWSER_ALLOW_PRIVATE", "").strip().lower() in {"1", "true", "yes"}
        raw_origins = os.environ.get("ICODE_BROWSER_ALLOWED_ORIGINS", "").strip()
        origins = frozenset(item.strip().rstrip("/") for item in raw_origins.split(",") if item.strip())
        raw_write_origins = os.environ.get("ICODE_BROWSER_WRITE_ORIGINS", "").strip()
        write_origins = frozenset(item.strip().rstrip("/") for item in raw_write_origins.split(",") if item.strip())
        return cls(
            headless=os.environ.get("ICODE_BROWSER_HEADLESS", "1").strip().lower() not in {"0", "false", "no"},
            allow_private_origins=raw_private,
            allowed_origins=origins,
            write_allowed_origins=write_origins,
            chrome_path=os.environ.get("ICODE_BROWSER_CHROME_PATH", "").strip(),
            helper_path=os.environ.get("ICODE_BROWSER_HELPER_PATH", "").strip(),
            helper_sha256=os.environ.get("ICODE_BROWSER_HELPER_SHA256", "").strip().lower(),
            screenshot_dir=os.environ.get("ICODE_BROWSER_SCREENSHOT_DIR", "").strip(),
        )


@dataclass(frozen=True, slots=True)
class Owner:
    session_id: str
    binding_id: str
    invocation_type: str
    invocation_id: str | None
    helper_path: str

    @property
    def key(self) -> OwnerKey:
        return (self.session_id, self.binding_id)


def resolve_owner(
    session_id: str | None,
    invocation_type: str | None,
    invocation_id: str | None,
    config: BrowserConfig,
    *,
    binding_id: str | None = None,
    helper_path: str = "",
) -> Owner:
    """Resolve and strictly authorize the caller identity.

    v0.3 first cut permits ONLY main-chat turns (``invocation_type == "turn"``)
    with a non-empty ``session_id``; side questions, missing owners, sub-agents,
    and workflow nodes are rejected fail-closed.
    """
    sid = (session_id or "").strip()
    if not sid:
        raise BrowserError("permission_denied", "Browser tools require an active session owner.")
    inv = (invocation_type or "").strip()
    if inv == "side_question":
        raise BrowserError("permission_denied", "Browser tools are not available in side questions.")
    if inv != "turn":
        raise BrowserError("permission_denied", f"Browser tools v0.3 require a main-chat turn (got {inv!r}).")
    chosen_helper = (helper_path or config.helper_path or "").strip()
    return Owner(
        session_id=sid,
        binding_id=(binding_id or "default").strip() or "default",
        invocation_type=inv,
        invocation_id=invocation_id,
        helper_path=chosen_helper,
    )


def url_origin(url: str) -> str:
    parsed = urlsplit(url)
    if not parsed.scheme or not parsed.hostname:
        return ""
    host = parsed.hostname.lower()
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    port = parsed.port
    default_port = 80 if parsed.scheme.lower() == "http" else 443
    if port is None or port == default_port:
        return f"{parsed.scheme.lower()}://{host}"
    return f"{parsed.scheme.lower()}://{host}:{port}"


def parse_strict_origin(raw: str) -> str:
    """Strictly validate one canonical ``http(s)://host[:port]`` origin (no wildcards, paths, query, fragment, creds)."""
    cleaned = (raw or "").strip()
    if not cleaned or "*" in cleaned:
        raise BrowserError("policy_denied", f"Invalid write origin {raw!r}: wildcards and empty values are denied.")
    try:
        parsed = urlsplit(cleaned)
    except ValueError as exc:
        raise BrowserError("policy_denied", f"Unparseable write origin {raw!r}: {exc}") from exc
    scheme = parsed.scheme.lower()
    if scheme not in ALLOWED_SCHEMES:
        raise BrowserError("policy_denied", f"Write origin {raw!r} must use http or https.")
    if parsed.username or parsed.password:
        raise BrowserError("policy_denied", f"Write origin {raw!r} must not contain credentials.")
    if parsed.path not in ("", "/") or parsed.query or parsed.fragment:
        raise BrowserError("policy_denied", f"Write origin {raw!r} must not include path, query, or fragment.")
    if not parsed.hostname:
        raise BrowserError("policy_denied", f"Write origin {raw!r} missing hostname.")
    # Reject trailing slash ambiguity in explicit origin allowlists unless bare scheme://host[:port] matches.
    if parsed.path == "/" and cleaned.endswith("/") and len(cleaned) > len(url_origin(cleaned)) + 1:
        raise BrowserError("policy_denied", f"Invalid write origin {raw!r}.")
    return url_origin(cleaned)


def validate_write_origin(url: str, config: BrowserConfig) -> str:
    """Default-deny explicit write-origin admission (P01/P02).

    NEVER falls back to ``allowed_origins``, ``allow_private_origins``, or
    ``localhost``. Requires a non-empty, strictly canonicalized
    ``config.write_allowed_origins`` matching the target URL's exact origin.
    """
    if not config.write_allowed_origins:
        raise BrowserError(
            "policy_denied",
            "Write actions are denied by default: explicit ICODE_BROWSER_WRITE_ORIGINS is required.",
        )
    canonical_allowed = frozenset(parse_strict_origin(item) for item in config.write_allowed_origins)
    origin = url_origin(url)
    if not origin:
        raise BrowserError("policy_denied", f"Write scripts denied for opaque or missing origin ({url!r}).")
    if origin not in canonical_allowed:
        raise BrowserError(
            "policy_denied",
            f"Origin {origin!r} is not in write_allowed_origins; write actions are restricted to read-only.",
        )
    return origin


def _is_non_global_ip(host: str) -> bool:
    raw = host.strip("[]").split("%", 1)[0]
    try:
        ip = ipaddress.ip_address(raw)
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return not ip.is_global


def _check_url_syntax_and_origin(url: str, config: BrowserConfig) -> tuple[str, str, str, int, bool]:
    """Validate URL scheme/origin and return ``(cleaned, scheme, host, port, needs_dns)``."""
    cleaned = (url or "").strip()
    if not cleaned:
        raise BrowserError("invalid_input", "URL must not be empty.")
    parsed = urlsplit(cleaned)
    scheme = parsed.scheme.lower()
    if scheme not in ALLOWED_SCHEMES:
        raise BrowserError("policy_denied", f"Disallowed URL scheme: {scheme!r} (only http/https allowed).")
    host = (parsed.hostname or "").strip().lower()
    if not host:
        raise BrowserError("invalid_input", "URL must include a hostname.")
    if parsed.username or parsed.password:
        raise BrowserError("policy_denied", "URLs containing embedded credentials are denied.")

    origin = url_origin(cleaned)
    if config.allowed_origins and origin not in config.allowed_origins:
        raise BrowserError("policy_denied", f"Origin {origin!r} is not in allowed_origins.")

    needs_dns = not config.allow_private_origins and origin not in config.allowed_origins
    if needs_dns and (host == "localhost" or host.endswith(".localhost") or _is_non_global_ip(host)):
        raise BrowserError("policy_denied", f"Loopback or private host {host!r} is denied by default.")
    port = parsed.port or (80 if scheme == "http" else 443)
    return cleaned, scheme, host, port, needs_dns


def _verify_dns_infos(host: str, infos: list[tuple[Any, ...]]) -> None:
    if not infos:
        raise BrowserError("policy_denied", f"DNS returned no addresses for {host!r} (fail-closed).")
    for info in infos:
        addr = str(info[4][0])
        if _is_non_global_ip(addr):
            raise BrowserError("policy_denied", f"Host {host!r} resolves to non-global address {addr!r}.")


def validate_url(url: str, config: BrowserConfig) -> str:
    """Validate URL scheme, origin allowlist, and non-global IP/DNS restriction (fail-closed)."""
    cleaned, _scheme, host, port, needs_dns = _check_url_syntax_and_origin(url, config)
    if needs_dns:
        try:
            infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
        except OSError as exc:
            raise BrowserError("policy_denied", f"DNS resolution failed for {host!r} (fail-closed): {exc}") from exc
        _verify_dns_infos(host, infos)
    return cleaned


async def validate_url_async(url: str, config: BrowserConfig) -> str:
    """Non-blocking variant of :func:`validate_url` for CDP ``Fetch.requestPaused`` handlers."""
    cleaned, _scheme, host, port, needs_dns = _check_url_syntax_and_origin(url, config)
    if needs_dns:
        loop = asyncio.get_running_loop()
        try:
            infos = await loop.getaddrinfo(host, port, type=socket.SOCK_STREAM)
        except OSError as exc:
            raise BrowserError("policy_denied", f"DNS resolution failed for {host!r} (fail-closed): {exc}") from exc
        _verify_dns_infos(host, infos)
    return cleaned


def validate_helper_binary(helper_path: str, *, expected_sha256: str = "") -> Path:
    """Validate that the helper path is absolute, exists, is a file, and matches optional pinned SHA-256."""
    raw = (helper_path or "").strip()
    if not raw:
        raise BrowserError("unavailable", "No trusted browser-js helper executable is configured.")
    path = Path(raw)
    if not path.is_absolute():
        raise BrowserError("policy_denied", "Helper path must be an absolute path.")
    if not path.is_file():
        raise BrowserError("unavailable", f"Helper executable does not exist: {path}")
    resolved = path.resolve()
    if expected_sha256:
        digest = hashlib.sha256(resolved.read_bytes()).hexdigest().lower()
        if digest != expected_sha256.strip().lower():
            raise BrowserError("policy_denied", "Helper executable SHA-256 does not match pinned digest.")
    return resolved


def validate_query_code(code: str, config: BrowserConfig) -> str:
    if not isinstance(code, str) or not code.strip():
        raise BrowserError("invalid_input", "JavaScript code must be a non-empty string.")
    encoded = code.encode("utf-8")
    if len(encoded) > config.max_query_code_bytes:
        raise BrowserError(
            "invalid_input",
            f"Query code exceeds {config.max_query_code_bytes} bytes limit (got {len(encoded)}).",
        )
    return code


_FORBIDDEN_RUN_RE = re.compile(
    r"(?:"
    r"\beval\s*\("
    r"|\bFunction\s*\("
    r"|\bnew\s+Function\b"
    r"|\bReflect\s*\."
    r"|\bProxy\b"
    r"|\b(?:tab|node|browser|globalThis|window|self)\s*\["
    r")"
)
_WRITE_SCAN_RE = re.compile(r"\.\s*(click|fill|selectValue|press|scroll|respondDialog|close)\s*\(")


def validate_run_code(code: str, config: BrowserConfig) -> tuple[str, tuple[str, ...]]:
    """Enforce PR-B L6 hard locks on ``browser_run`` scripts and extract referenced write methods."""
    if not isinstance(code, str) or not code.strip():
        raise BrowserError("invalid_input", "JavaScript code must be a non-empty string.")
    encoded = code.encode("utf-8")
    if len(encoded) > config.max_run_code_bytes:
        raise BrowserError(
            "invalid_input",
            f"Write script exceeds {config.max_run_code_bytes} bytes limit (got {len(encoded)}).",
        )
    if match := _FORBIDDEN_RUN_RE.search(code):
        raise BrowserError(
            "policy_denied",
            f"Forbidden dynamic construct {match.group(0)!r} in browser_run script.",
        )
    writes = tuple(sorted(set(_WRITE_SCAN_RE.findall(code))))
    return code, writes
