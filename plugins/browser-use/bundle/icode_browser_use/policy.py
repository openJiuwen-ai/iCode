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
    try:
        parsed = urlsplit(url)
        port = parsed.port
    except ValueError:
        return ""
    if not parsed.scheme or not parsed.hostname:
        return ""
    host = parsed.hostname.lower()
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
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
    if parsed.username or parsed.password or "@" in parsed.netloc:
        raise BrowserError("policy_denied", f"Write origin {raw!r} must not contain credentials.")
    if parsed.path not in ("", "/") or parsed.query or parsed.fragment or "?" in cleaned or "#" in cleaned:
        raise BrowserError("policy_denied", f"Write origin {raw!r} must not include path, query, or fragment.")
    if not parsed.hostname:
        raise BrowserError("policy_denied", f"Write origin {raw!r} missing hostname.")
    try:
        port = parsed.port
    except ValueError as exc:
        raise BrowserError("policy_denied", f"Invalid origin {raw!r}: {exc}") from exc
    if port is None and ":" in parsed.netloc.rsplit("]", 1)[-1]:
        raise BrowserError("policy_denied", f"Invalid origin {raw!r}: empty port is denied.")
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
    try:
        parsed = urlsplit(cleaned)
        raw_port = parsed.port
    except ValueError as exc:
        raise BrowserError("invalid_input", f"Malformed URL {url!r}: {exc}") from exc
    scheme = parsed.scheme.lower()
    if scheme not in ALLOWED_SCHEMES:
        raise BrowserError("policy_denied", f"Disallowed URL scheme: {scheme!r} (only http/https allowed).")
    host = (parsed.hostname or "").strip().lower()
    if not host:
        raise BrowserError("invalid_input", "URL must include a hostname.")
    if parsed.username or parsed.password or "@" in parsed.netloc:
        raise BrowserError("policy_denied", "URLs containing embedded credentials are denied.")
    if raw_port is None and ":" in parsed.netloc.rsplit("]", 1)[-1]:
        raise BrowserError("invalid_input", f"Malformed URL {url!r}: empty port is invalid.")

    origin = url_origin(cleaned)
    canonical_allowed = frozenset(parse_strict_origin(item) for item in config.allowed_origins)
    if canonical_allowed and origin not in canonical_allowed:
        raise BrowserError("policy_denied", f"Origin {origin!r} is not in allowed_origins.")

    needs_dns = not config.allow_private_origins and origin not in canonical_allowed
    if needs_dns and (host == "localhost" or host.endswith(".localhost") or _is_non_global_ip(host)):
        raise BrowserError("policy_denied", f"Loopback or private host {host!r} is denied by default.")
    port = raw_port if raw_port is not None else (80 if scheme == "http" else 443)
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
    """Enforce static script locks on ``browser_run`` scripts and extract referenced write methods."""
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


_CSS_HEX_DIGITS: Final[frozenset[str]] = frozenset("0123456789abcdefABCDEF")


def _consume_css_escape(raw: str, i: int) -> int:
    j = i + 1
    if j >= len(raw):
        return j
    if raw[j] in _CSS_HEX_DIGITS:
        count = 0
        while j < len(raw) and count < 6 and raw[j] in _CSS_HEX_DIGITS:
            j += 1
            count += 1
        if j < len(raw) and raw[j] in " \t\n\f":
            j += 1
        elif j < len(raw) and raw[j] == "\r":
            j += 2 if j + 1 < len(raw) and raw[j + 1] == "\n" else 1
        return j
    return j + 1


def _trim_selector(raw: str) -> str:
    end = len(raw)
    while end > 0 and raw[end - 1].isspace():
        bs = 0
        k = end - 2
        while k >= 0 and raw[k] == "\\":
            bs += 1
            k -= 1
        if bs % 2 == 1:
            break
        end -= 1
    return raw[:end].lstrip()


def _split_top_level_field(raw: str) -> tuple[str, str]:
    quote = ""
    brackets = 0
    parens = 0
    i = 0
    n = len(raw)
    while i < n:
        ch = raw[i]
        if ch == "\\":
            i = _consume_css_escape(raw, i)
            continue
        if quote:
            if ch == quote:
                quote = ""
            i += 1
            continue
        if ch in {"'", '"'}:
            quote = ch
        elif ch == "[":
            brackets += 1
        elif ch == "]" and brackets > 0:
            brackets -= 1
        elif ch == "(":
            parens += 1
        elif ch == ")" and parens > 0:
            parens -= 1
        elif brackets == 0 and parens == 0 and ch == ":" and i + 1 < n and raw[i + 1] == ":":
            return _trim_selector(raw[:i]), raw[i + 2 :].strip()
        i += 1
    return raw, ""
