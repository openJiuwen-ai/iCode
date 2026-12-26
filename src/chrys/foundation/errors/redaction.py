# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Secret redaction and sanitized exception summaries for log sinks.

Shared helpers for log sites that redact URL credentials, query parameters,
auth headers, and token patterns before writing exception or HTTP diagnostics.
"""

from __future__ import annotations

import json
import re
from collections import deque
from collections.abc import Iterable
from typing import Protocol, runtime_checkable
from urllib.parse import unquote, urlsplit, urlunsplit

from chrys.foundation.i18n.formatting import sanitize_legacy_block, sanitize_legacy_scalar
from chrys.foundation.platform.files import surrogate_safe_text
from chrys.foundation.text.tool_output import strip_ansi
from chrys.foundation.util.header_charset import HEADER_NAME_SPECIALS

from ._text import _clean_exception_text
from ._walk import request_of


@runtime_checkable
class LogSummarizable(Protocol):
    """Exception implementing a structured, secret-free log summary projection."""

    def log_summary_text(self) -> str: ...

    @property
    def log_summary_cause(self) -> BaseException | None: ...


REDACTED = "<redacted>"
_DEFAULT_SUMMARY_MAX_CHARS = 1200
_MAX_SCAN_TEXT_CHARS = 8192
_MAX_SUMMARY_SCAN_CHARS = 16384
_MAX_TRACEBACK_FRAMES = 30
_TRUNCATED_SUFFIX = "…[truncated]"
_MAX_CHAIN_DEPTH = 32
_MAX_CHAIN_EDGES = 128

# Allow apostrophes inside URLs while stopping before Python-repr/CSV delimiters
# (whitespace, comma, closing ``}``/``]``/``)``, line breaks, or end of string).
# The placeholder is part of a URL produced by an earlier redaction pass.
_URL_REDACTED_TOKEN = re.escape(REDACTED)
_URL_SLASH = r"(?>\\*)/"
_ESCAPED_URL_SLASH_RE = re.compile(r"(?<!\\)\\+/")
_URL_USERINFO = rf"""(?:(?:{_URL_REDACTED_TOKEN}|[^\s"'<>@/\[\]\)]+)@)?"""
_URL_APOSTROPHE = r"'(?![\s,}\])\r\n]|\Z)"
_URL_BODY_CHAR = rf"""(?:{_URL_REDACTED_TOKEN}|(?>\\+)(?!["'])|[^\s"'<>\\]|{_URL_APOSTROPHE})"""
_URL_RE = re.compile(
    rf"(?<![A-Za-z0-9+.-])(?P<url>[A-Za-z][A-Za-z0-9+.-]*:(?:{_URL_SLASH}){{2}}"
    rf"{_URL_USERINFO}(?:\[[0-9A-Za-z:._~%-]+\])?{_URL_BODY_CHAR}*)",
    re.IGNORECASE,
)
_PROTOCOL_RELATIVE_URL_RE = re.compile(
    rf"(?<![A-Za-z0-9._~:/\\\-\]])(?P<url>{_URL_SLASH}{_URL_SLASH}{_URL_USERINFO}(?:\[[0-9A-Za-z:._~%-]+\]|[A-Za-z0-9._~-]+)(?::\d+)?(?:(?:{_URL_SLASH}|[?#]){_URL_BODY_CHAR}*)?)"
)
# Match bare paths too so a long path without a query is scanned only once.
_RELATIVE_URL_RE = re.compile(
    rf"(?<![A-Za-z0-9._~:/\\\-\]])(?P<url>(?:\.{{1,2}})?{_URL_SLASH}"
    rf"(?:{_URL_SLASH}|[A-Za-z0-9._~%-]|{_URL_APOSTROPHE})*(?:[?#]{_URL_BODY_CHAR}+)?)"
)
_URL_TRAILING_PUNCTUATION = ".,;:"

_HTTP_TOKEN_CHARS = re.escape(HEADER_NAME_SPECIALS) + "A-Za-z0-9"
_AUTH_SCHEME_TOKEN = rf"[{_HTTP_TOKEN_CHARS}]+"
_AUTH_SCHEME_PREFIX_RE = re.compile(rf"^(?P<scheme>{_AUTH_SCHEME_TOKEN})\s+\S")

_AUTH_HEADER_NAMES = frozenset({"authorization", "proxy-authorization", "www-authenticate", "proxy-authenticate"})
_COOKIE_HEADER_NAMES = frozenset({"cookie", "set-cookie", "cookie2", "set-cookie2"})
_AUTH_HEADER_PATTERN = "|".join(
    [*(name.replace("-", "[-_]") for name in sorted(_AUTH_HEADER_NAMES)), r"[A-Za-z0-9_.-]+[-_]authorization"]
)
_COOKIE_HEADER_PATTERN = "|".join(name.replace("-", "[-_]?") for name in sorted(_COOKIE_HEADER_NAMES))
_AUTH_FIELD_RE = re.compile(_AUTH_HEADER_PATTERN, re.IGNORECASE)
_COOKIE_FIELD_RE = re.compile(_COOKIE_HEADER_PATTERN, re.IGNORECASE)
_URL_HEADER_NAMES = frozenset({"location", "content-location", "referer"})
_LINK_ANCHOR_RE = re.compile(r'(\banchor[ \t]*=[ \t]*")([^"]+)(")', re.IGNORECASE)

# These short names are credentials in URL query strings but ambiguous in other diagnostics.
_QUERY_ONLY_CREDENTIAL_NAMES = frozenset({"code", "session", "session-id", "sid", "sig", "ticket"})


# Prose words that commonly follow "Bearer" in English error messages.
_BEARER_PROSE_WORDS = frozenset(
    {
        "authentication",
        "authorization",
        "token",
        "tokens",
        "auth",
        "header",
        "headers",
        "scheme",
        "credential",
        "credentials",
        "format",
        "value",
        "prefix",
        "missing",
        "required",
        "invalid",
        "expired",
        "expected",
        "is",
        "was",
        "not",
        "or",
        "and",
        "only",
    }
)

# Quoted values: plain "...", '...', and escaped \"...\", \'...\'.
# For escaped quotes (nested JSON / Python repr()), treat each outer-decoded backslash
# (either ``\\`` or ``\u005c`` / ``\u005C``) uniformly so parity before ``\"`` matches
# the decoded inner JSON string: even inner backslashes end at ``\"``, odd ones escape ``\"``.
_ESC_BS = r"(?:\\\\|\\u005[cC])"
# An inner escape can combine an outer-encoded backslash with an outer-escaped character.
_OUTER_ESCAPED_CHAR = r"""\\(?:["'/bfnrt]|u[0-9A-Fa-f]{4})"""
_QUOTED_VALUE_PATTERN = (
    rf"""(?:\\"(?P<edval>(?>(?:{_ESC_BS}{{2}}|{_ESC_BS}{_OUTER_ESCAPED_CHAR}|{_ESC_BS}[^"\\\r\n]|\\[^"\\\r\n]|[^"\\\r\n])*))(?:\\"|\\*(?="|\r|\n|\Z))|"""
    rf"""\\'(?P<esval>(?>(?:{_ESC_BS}{{2}}|{_ESC_BS}{_OUTER_ESCAPED_CHAR}|{_ESC_BS}[^'\\\r\n]|\\[^'\\\r\n]|[^'\\\r\n])*))(?:\\'|\\*(?='|\r|\n|\Z))|"""
    r""""(?P<dval>(?>(?:\\.|[^"\\\r\n])*))(?:"|\\*(?=\r|\n|\Z))|"""
    r"""'(?P<sval>(?>(?:\\.|[^'\\\r\n])*))(?:'|\\*(?=\r|\n|\Z)))"""
)

# Standalone Bearer tokens outside an explicit header name.
_BEARER_TOKEN_RE = re.compile(
    r"""\b(?P<scheme>Bearer)[ \t]+(?!<redacted>)(?P<val>[^\s"',;}\])\r\n<>]+)""",
    re.IGNORECASE,
)

# Sensitive key names for JSON/dict entries, headers, query parameters, and env-var assignments.
# Classified in Python after normalizing '_' -> '-' to avoid regex backtracking and keep
# one shared definition across text, header, and URL redaction. Match specific plural
# credential names so token-usage fields stay readable.
_BENIGN_KEY_NAMES = frozenset(
    {
        "sort-key",
        "public-key",
        "primary-key",
        "foreign-key",
        "cache-key",
        "partition-key",
        "routing-key",
        "idempotency-key",
        "key-name",
        "key-type",
        "foreign-key-id",
        "primary-key-id",
    }
)
_SENSITIVE_KEY_EXACT = frozenset(
    {
        "access-tokens",
        "api-keys",
        "api-tokens",
        "apikeys",
        "auth-tokens",
        "client-secrets",
        "id-tokens",
        "private-keys",
        "refresh-tokens",
        "secret",
        "token",
        "pwd",
        "password",
        "passwd",
        "credential",
        "credentials",
        "apikey",
        "api-key",
        "auth",
        "jwt",
        "key",
        "passphrase",
        "signature",
        "x-auth",
        "authorization-code",
        "auth-code",
        "phpsessid",
        "jsessionid",
        "samlresponse",
        "saml-response",
    }
)
_SENSITIVE_KEY_SUFFIXES = (
    "-key",
    "-key-id",
    "apikey",
    "subscriptionkey",
    "accesskey",
    "apitoken",
    "accesstoken",
    "refreshtoken",
    "idtoken",
    "authtoken",
    "authorizationtoken",
    "subscriptiontoken",
    "clientsecret",
    "privatekey",
    "secretkey",
    "password",
    "passwd",
    "credential",
    "credentials",
    "sessiontoken",
    "-token",
    "-secret",
    "-signature",
)


_CAMEL_BOUNDARY_RE = re.compile(r"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])")
_BRACKET_SEGMENT_RE = re.compile(r"\[([^\]]*)\]")
_JSON_UNICODE_ESCAPE_RE = re.compile(r"\\u([0-9A-Fa-f]{4})")
_NESTED_JSON_UNICODE_ESCAPE_RE = re.compile(rf"(?:{_ESC_BS}|\\)u([0-9A-Fa-f]{{4}})")
_OBS_FOLD_CONTINUATION_RE = re.compile(r"(?:[ \t]*\r?\n[ \t]+[^\r\n]*)+")


def _is_sensitive_simple_key(key: str) -> bool:
    normalized = _CAMEL_BOUNDARY_RE.sub("-", key.strip()).lower().replace("_", "-")
    if not normalized or normalized in _BENIGN_KEY_NAMES:
        return False
    return normalized in _SENSITIVE_KEY_EXACT or normalized.endswith(_SENSITIVE_KEY_SUFFIXES)


def _is_sensitive_key_name(key: str) -> bool:
    stripped = key.strip()
    if "[" in stripped:
        base = stripped.split("[", 1)[0]
        if _is_sensitive_simple_key(base):
            return True
        return any(_is_sensitive_simple_key(seg) for seg in _BRACKET_SEGMENT_RE.findall(stripped) if seg)
    return _is_sensitive_simple_key(stripped)


def _decode_json_key_escapes(key: str, *, nested: bool) -> str:
    if r"\u" not in key:
        return key
    pattern = _NESTED_JSON_UNICODE_ESCAPE_RE if nested else _JSON_UNICODE_ESCAPE_RE
    return pattern.sub(lambda m: chr(int(m.group(1), 16)), key)


_QUOTED_VALUE_RE = re.compile(_QUOTED_VALUE_PATTERN)
_QUOTED_VALUE_START_RE = re.compile(r"""\\?["']""")

_QUOTED_KEY_COLON_RE = re.compile(
    rf"""(?P<q>(?P<nested>\\)?["'])(?P<key>(?>(?:[A-Za-z0-9_.\[\]-]|"""
    rf"""(?(nested)(?:{_ESC_BS}|\\)|\\)u[0-9A-Fa-f]{{4}})+))(?P=q)\s*:\s*""",
)

_UNQUOTED_KEY_SEP_RE = re.compile(
    r"""(?<![A-Za-z0-9_.-])(?P<key>[A-Za-z0-9_.-]+)[ \t]*(?P<sep>[:=])[ \t]*(?:\r?\n[ \t]+)*""",
)
# High-confidence standalone provider keys and JWTs.
_STANDALONE_SECRET_RE = re.compile(
    r"""\b(?:"""
    r"""sk-ant-[A-Za-z0-9_-]{12,}|"""
    r"""sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{16,}|"""
    r"""gh[pousr]_[A-Za-z0-9_]{16,}|"""
    r"""github_pat_[A-Za-z0-9_]{16,}|"""
    r"""xox[baprs]-[A-Za-z0-9-]{10,}|"""
    r"""AIza[0-9A-Za-z_-]{20,}|"""
    r"""eyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}"""
    r""")\b"""
)


def _format_auth_value(value: str) -> str:
    stripped = value.strip()
    if not stripped:
        return ""
    match = _AUTH_SCHEME_PREFIX_RE.match(stripped)
    if match is not None:
        return f"{match.group('scheme')} {REDACTED}"
    return REDACTED


def _is_sensitive_http_header(name: str) -> bool:
    stripped = name.strip()
    return (
        _AUTH_FIELD_RE.fullmatch(stripped) is not None
        or _COOKIE_FIELD_RE.fullmatch(stripped) is not None
        or _is_sensitive_key_name(stripped)
    )


def _redact_link_targets(value: str, *, redact_all_query: bool = False) -> str:
    """Redact ``<uri>`` targets in an HTTP ``Link`` header in linear time."""
    if "<" not in value:
        return value
    out: list[str] = []
    pos = 0
    length = len(value)
    while pos < length:
        start = value.find("<", pos)
        if start < 0:
            out.append(value[pos:])
            break
        out.append(value[pos:start])
        end = value.find(">", start + 1)
        while end >= 0:
            marker_start = end + 1 - len(REDACTED)
            if marker_start <= start or not value.startswith(REDACTED, marker_start):
                break
            end = value.find(">", end + 1)
        if end < 0:
            # Unclosed ``<`` leaves ambiguous URI boundaries; fail closed without quadratic rescanning.
            out.append(REDACTED)
            break
        inner = value[start + 1 : end]
        if "<" in inner.replace(REDACTED, ""):
            # Malformed nested ``<`` before ``>``: omit the ambiguous span safely.
            out.append(REDACTED)
        else:
            out.append(f"<{_redact_url(surrogate_safe_text(inner), redact_all_query=redact_all_query)}>")
        pos = end + 1
    return "".join(out)


def _redact_link_header(value: str, *, redact_all_query: bool) -> str:
    url_redactor = redact_url_for_log if redact_all_query else redact_url_for_http_log
    targets = _redact_link_targets(value, redact_all_query=redact_all_query)
    return _LINK_ANCHOR_RE.sub(lambda m: f"{m.group(1)}{url_redactor(m.group(2))}{m.group(3)}", targets)


def redact_http_headers(headers: Iterable[tuple[str, str]]) -> list[list[str]]:
    """Return ``[[name, value], ...]`` with credential headers and redirect URLs redacted."""
    result: list[list[str]] = []
    for name, value in headers:
        lowered = name.strip().lower().replace("_", "-")
        if lowered in _URL_HEADER_NAMES:
            result.append([name, redact_url_for_http_log(value)])
            continue
        if lowered == "link":
            result.append([name, _redact_link_header(value, redact_all_query=False)])
            continue
        if not _is_sensitive_http_header(name):
            result.append([name, value])
            continue
        if _AUTH_FIELD_RE.fullmatch(lowered) is not None:
            result.append([name, _format_auth_value(value)])
            continue
        result.append([name, REDACTED if value else ""])
    return result


def _redact_url_netloc(netloc: str, parsed_hostname: str | None, parsed_port: int | None) -> str:
    if "@" not in netloc:
        return netloc
    if parsed_hostname:
        host = f"[{parsed_hostname}]" if ":" in parsed_hostname else parsed_hostname
        host_port = f"{host}:{parsed_port}" if parsed_port is not None else host
    else:
        host_port = netloc.rpartition("@")[2]
    return f"{REDACTED}@{host_port}"


def _is_sensitive_query_key(key: str) -> bool:
    unquoted = unquote(key).strip()
    return unquoted.lower().replace("_", "-") in _QUERY_ONLY_CREDENTIAL_NAMES or _is_sensitive_http_header(unquoted)


def _query_value_has_nested_url_details(value: str) -> bool:
    # The outer query parser owns the delimiter and the original spelling. Mask an
    # embedded URL value as one unit without re-encoding or recursively rescanning it.
    decoded = unquote(value).lstrip()
    if not ("://" in decoded or decoded.startswith(("/", "./", "../"))):
        return False
    try:
        parsed = urlsplit(decoded)
    except ValueError:
        return True
    return bool(parsed.query or parsed.fragment or "@" in parsed.netloc)


def _redact_query_sensitive_params(query: str) -> str:
    parts: list[str] = []
    for segment in query.split("&"):
        if not segment:
            parts.append(segment)
            continue
        sub_parts: list[str] = []
        sub_segments = segment.split(";")
        for idx, sub in enumerate(sub_segments):
            if not sub:
                sub_parts.append(sub)
                continue
            if "=" not in sub:
                sub_parts.append(REDACTED)
                continue
            sub_key, _sub_sep, sub_val = sub.partition("=")
            if _is_sensitive_query_key(sub_key):
                has_remainder = bool(sub_val) or idx + 1 < len(sub_segments)
                sub_parts.append(f"{sub_key}={REDACTED}" if has_remainder else f"{sub_key}=")
                # Mask through the next '&' so a credential containing ';' cannot leak past it.
                break
            sub_parts.append(f"{sub_key}={REDACTED}" if _query_value_has_nested_url_details(sub_val) else sub)
        parts.append(";".join(sub_parts))
    return "&".join(parts)


def _redact_url(raw_url: str, *, redact_all_query: bool) -> str:
    try:
        parsed = urlsplit(raw_url)
    except ValueError:
        return REDACTED

    if not parsed.netloc and not parsed.query and not parsed.fragment:
        return raw_url

    try:
        port = parsed.port
    except ValueError:
        port = None

    netloc = _redact_url_netloc(parsed.netloc, parsed.hostname, port) if parsed.netloc else ""
    query = (REDACTED if redact_all_query else _redact_query_sensitive_params(parsed.query)) if parsed.query else ""
    fragment = REDACTED if parsed.fragment else ""
    return urlunsplit((parsed.scheme, netloc, parsed.path, query, fragment))


def redact_url_for_http_log(url: str) -> str:
    """Redact userinfo, fragment, and credential-bearing query parameters from *url*."""
    return _redact_url(surrogate_safe_text(url), redact_all_query=False)


def redact_url_for_log(url: str) -> str:
    """Redact userinfo, entire query string, and fragment from *url* for exception/error logs."""
    return _redact_url(surrogate_safe_text(url), redact_all_query=True)


def _replace_url_match(match: re.Match[str]) -> str:
    token = match.group("url")
    trimmed = token.rstrip(_URL_TRAILING_PUNCTUATION)
    suffix = token[len(trimmed) :]
    # The URL pattern permits apostrophes inside paths. Restore a closing prose
    # quote consumed before trailing punctuation when a matching quote opens the URL.
    url_start = match.start("url")
    if suffix and trimmed.endswith("'") and url_start > 0 and match.string[url_start - 1] == "'":
        trimmed = trimmed[:-1]
        suffix = "'" + suffix
    for open_ch, close_ch in (("[", "]"), ("(", ")")):
        excess = trimmed.count(close_ch) - trimmed.count(open_ch)
        if excess > 0 and trimmed.endswith(close_ch):
            trailing = len(trimmed) - len(trimmed.rstrip(close_ch))
            drop = min(excess, trailing)
            suffix = trimmed[-drop:] + suffix
            trimmed = trimmed[:-drop]
    trimmed = _ESCAPED_URL_SLASH_RE.sub("/", trimmed)
    return _redact_url(trimmed, redact_all_query=True) + suffix


def _matched_quoted_value(match: re.Match[str]) -> tuple[str, str] | None:
    edval = match.group("edval")
    if edval is not None:
        return '\\"', edval
    esval = match.group("esval")
    if esval is not None:
        return "\\'", esval
    dval = match.group("dval")
    if dval is not None:
        return '"', dval
    sval = match.group("sval")
    if sval is not None:
        return "'", sval
    return None


def _replace_bearer_token(match: re.Match[str]) -> str:
    val = match.group("val")
    if val.lower() in _BEARER_PROSE_WORDS:
        return match.group(0)
    return f"{match.group('scheme')} {REDACTED}"


_UNQUOTED_JSON_SCALAR_RE = re.compile(
    rf"(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|{re.escape(REDACTED)})(?=\s*(?:[,}}\]\r\n]|\Z))"
)


def _scan_json_container_end(text: str, start: int, *, escaped_json: bool = False) -> int:
    """Return end index of a JSON or Python mapping/list container starting at *start* (fail-closed)."""
    depth = 0
    string_quote: str | None = None
    index = start
    end = len(text)
    while index < end:
        ch = text[index]
        if escaped_json:
            if string_quote is None and ch in ('"', "'"):
                return index
            if string_quote is not None:
                if ch == string_quote:
                    return index
                if ch == "\\":
                    # Count consecutive outer-encoded backslashes (``\\`` or ``\u005c`` / ``\u005C``):
                    # odd count before ``\"`` / ``\'`` escapes the inner quote; even count closes it.
                    bs_count = 0
                    pos = index
                    while pos < end:
                        if text.startswith("\\\\", pos):
                            bs_count += 1
                            pos += 2
                        elif pos + 6 <= end and text[pos : pos + 6].lower() == "\\u005c":
                            bs_count += 1
                            pos += 6
                        else:
                            break
                    if pos + 2 <= end and text.startswith(f"\\{string_quote}", pos):
                        if bs_count % 2 == 0:
                            string_quote = None
                        index = pos + 2
                        continue
                    if bs_count > 0:
                        index = pos
                        continue
                    index = min(end, index + 2)
                    continue
                index += 1
                continue
            if ch == "\\" and index + 1 < end and text[index + 1] in ('"', "'"):
                string_quote = text[index + 1]
                index += 2
                continue
            if ch in "{[":
                depth += 1
            elif ch in "}]":
                depth -= 1
                if depth <= 0:
                    return index + 1
            index += 1
            continue

        if string_quote is not None:
            if ch == "\\" and index + 1 < end:
                index += 2
                continue
            if ch == string_quote:
                string_quote = None
            index += 1
            continue
        if ch in ('"', "'"):
            string_quote = ch
        elif ch in "{[":
            depth += 1
        elif ch in "}]":
            depth -= 1
            if depth <= 0:
                return index + 1
        index += 1
    return end


def _redact_quoted_secret_kvs(text: str) -> str:
    """Redact quoted/escaped sensitive key-value pairs without skipping nested string payloads."""
    out: list[str] = []
    cursor = 0
    for key_match in _QUOTED_KEY_COLON_RE.finditer(text):
        if key_match.start() < cursor:
            continue
        key = key_match.group("key")
        q = key_match.group("q")
        field = _decode_json_key_escapes(key, nested=key_match.group("nested") is not None)
        if not _is_sensitive_http_header(field):
            continue
        val_start = key_match.end()
        val_match = _QUOTED_VALUE_RE.match(text, val_start)
        if val_match is not None:
            quoted = _matched_quoted_value(val_match)
            vq, val = quoted if quoted is not None else ('"', "")
            out.append(text[cursor : key_match.start()])
            replacement = (
                _format_auth_value(val) if _AUTH_FIELD_RE.fullmatch(field) is not None else (REDACTED if val else "")
            )
            out.append(f"{q}{key}{q}: {vq}{replacement}{vq}")
            cursor = val_match.end()
            continue
        opening = _QUOTED_VALUE_START_RE.match(text, val_start)
        if opening is not None:
            # The field is sensitive even if its quoted value is malformed.
            vq = opening.group()
            out.append(text[cursor : key_match.start()])
            out.append(f"{q}{key}{q}: {vq}{REDACTED}{vq}")
            cursor = _unquoted_value_end(text, opening.end(), whole_line=True, fold=False)
            continue
        scalar = _UNQUOTED_JSON_SCALAR_RE.match(text, val_start)
        if scalar is not None:
            value_end = scalar.end()
        elif val_start < len(text) and text[val_start] in "{[":
            value_end = _scan_json_container_end(text, val_start, escaped_json=q.startswith("\\"))
        else:
            # A malformed scalar has no reliable inline delimiter. Omit the rest
            # of the field's line and its continuations without consuming the next line.
            value_end = _unquoted_value_end(text, val_start, whole_line=True, fold=True)
            if val_start == value_end:
                continue
        out.append(text[cursor : key_match.start()])
        out.append(f"{q}{key}{q}: {REDACTED}")
        cursor = value_end
    if cursor == 0:
        return text
    out.append(text[cursor:])
    return "".join(out)


# An inline value can contain punctuation. Only a line break or a new
# whitespace-delimited assignment or object marks the end of an unquoted value.
_INLINE_VALUE_END_RE = re.compile(r"[\r\n]|(?<![ \t])[ \t]+(?=[A-Za-z0-9_.-]+[ \t]*[:=]|\{[ \t]*[\"'])")
_HEADER_VALUE_END_RE = re.compile(r"[\r\n]")


def _key_starts_line(text: str, start: int) -> bool:
    while start and text[start - 1] in " \t":
        start -= 1
    return not start or text[start - 1] in "\r\n"


def _unquoted_value_end(text: str, start: int, *, whole_line: bool, fold: bool) -> int:
    terminator = _HEADER_VALUE_END_RE if whole_line else _INLINE_VALUE_END_RE
    boundary = terminator.search(text, start)
    end = boundary.start() if boundary is not None else len(text)
    if fold:
        continuation = _OBS_FOLD_CONTINUATION_RE.match(text, end)
        if continuation is not None:
            end = continuation.end()
    return end


def _redact_unquoted_secret_kvs(text: str) -> str:
    """Classify an unquoted key once and choose its value boundary before redaction."""
    out: list[str] = []
    cursor = 0
    for key_match in _UNQUOTED_KEY_SEP_RE.finditer(text):
        if key_match.start() < cursor:
            continue
        key = key_match.group("key")
        auth = _AUTH_FIELD_RE.fullmatch(key) is not None
        cookie = _COOKIE_FIELD_RE.fullmatch(key) is not None
        if not (auth or cookie or _is_sensitive_key_name(key)):
            continue
        sep = key_match.group("sep")
        value_start = key_match.end()
        header = sep == ":" and (auth or cookie or _key_starts_line(text, key_match.start()))
        value_end = _unquoted_value_end(text, value_start, whole_line=header or auth or cookie, fold=sep == ":")
        if not (auth or cookie) and text.startswith(("{", "["), value_start):
            container_end = _scan_json_container_end(text, value_start, escaped_json=False)
            value_end = max(value_end, container_end)
            replacement = REDACTED
        elif value_start == value_end:
            continue
        else:
            quoted_match = _QUOTED_VALUE_RE.match(text, value_start, value_end if header else len(text))
            if quoted_match is not None and (not header or not text[quoted_match.end() : value_end].strip()):
                quote, value = _matched_quoted_value(quoted_match) or ('"', "")
                redacted = _format_auth_value(value) if auth else (REDACTED if value else "")
                replacement = f"{quote}{redacted}{quote}"
                if not header:
                    value_end = quoted_match.end()
            else:
                replacement = _format_auth_value(text[value_start:value_end]) if auth else REDACTED
        spacing = " " if sep == ":" else ""
        out.append(text[cursor : key_match.start()])
        out.append(f"{key}{sep}{spacing}{replacement}")
        cursor = value_end
    if cursor == 0:
        return text
    out.append(text[cursor:])
    return "".join(out)


def _replace_url_match_with_details(match: re.Match[str]) -> str:
    raw = match.group("url")
    if "@" not in raw and "?" not in raw and "#" not in raw:
        return raw
    return _replace_url_match(match)


_TERMINAL_CONTROL_RE = re.compile(r"[\x1b\x90\x98\x9b-\x9f]")
_PHYSICAL_LINE_BREAK_RE = re.compile(r"(\r\n?|\n)")


def _normalize_diagnostic_text(text: str) -> str:
    safe = surrogate_safe_text(text)
    if not _TERMINAL_CONTROL_RE.search(safe):
        return safe

    # Never let a terminal escape consume an HTTP line boundary. If stripping
    # styling could join two tokens, omit that line and its folded continuation
    # so both an inline credential and a header value stay protected.
    pieces = _PHYSICAL_LINE_BREAK_RE.split(safe)
    omit_fold = False
    for index in range(0, len(pieces), 2):
        line = pieces[index]
        plain = strip_ansi(line)
        if _TERMINAL_CONTROL_RE.search(plain):
            return REDACTED
        if not (omit_fold and plain.startswith((" ", "\t"))):
            omit_fold = line != plain and plain.split() != strip_ansi(line, replacement=" ").split()
        pieces[index] = REDACTED if omit_fold else plain
    return "".join(pieces)


def _has_url_credential(text: str) -> bool:
    if "@" not in text and "?" not in text:
        return False
    for pattern in (_URL_RE, _PROTOCOL_RELATIVE_URL_RE, _RELATIVE_URL_RE):
        for match in pattern.finditer(text):
            try:
                url = urlsplit(_ESCAPED_URL_SLASH_RE.sub("/", match.group("url")))
            except ValueError:
                continue
            if "@" in url.netloc:
                return True
            for param in re.split("[&;]", url.query):
                key, _, value = param.partition("=")
                if value and _is_sensitive_query_key(key):
                    return True
    return False


# Ignore a bare "key" in recognizable code expressions (comparison, callback,
# dictionary comprehension or type annotation). Keep diagnostic redaction unchanged.
_CODE_KEY_RE = re.compile(
    r"(?<=[ \t(])key(?=[ \t]*==)"
    r"|(?<=[{(,])\s*key(?=:\s*[A-Za-z_]\w*(?:\s+for\b|\s*\)\s*->))"
    r"|(?<=[(,])\s*key(?=[ \t]*=[ \t]*(?:lambda[ \t]+\w+\s*:|[A-Za-z_]\w*(?:\.\w+)*\s*[,)]))"
)


def contains_credential(text: str) -> bool:
    """Recognize credential material without treating formatted JSON as a redaction."""
    assignments = _CODE_KEY_RE.sub("", text) if "key" in text else text
    return bool(
        _BEARER_TOKEN_RE.sub(_replace_bearer_token, text) != text
        or _STANDALONE_SECRET_RE.search(text)
        or _has_url_credential(text)
        or re.search(r"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----", text)
        or _redact_unquoted_secret_kvs(_redact_quoted_secret_kvs(assignments)) != assignments
    )


def redact_sensitive_text(text: str, *, max_scan_chars: int | None = None) -> str:
    """Redact recognized credentials, consuming folded lines that belong to a sensitive value."""
    # Do not slice an untrusted value before redaction. A cut can hide its credential marker.
    if max_scan_chars is not None and len(text) > max_scan_chars:
        return f"<omitted {len(text)} chars>"
    safe = _normalize_diagnostic_text(text)
    if not safe:
        return safe
    if safe.lstrip().startswith(("{", "[", '"')):
        if len(safe) > _MAX_SUMMARY_SCAN_CHARS:
            return f"<omitted {len(safe)} chars>"
        structured = _redact_json_document(safe)
        if structured is not None:
            return structured
    return _redact_text_patterns(safe)


def _redact_text_patterns(safe: str) -> str:
    safe = _URL_RE.sub(_replace_url_match, safe)
    safe = _PROTOCOL_RELATIVE_URL_RE.sub(_replace_url_match_with_details, safe)
    safe = _RELATIVE_URL_RE.sub(_replace_url_match_with_details, safe)
    safe = _redact_quoted_secret_kvs(safe)
    safe = _redact_unquoted_secret_kvs(safe)
    safe = _BEARER_TOKEN_RE.sub(_replace_bearer_token, safe)
    safe = _STANDALONE_SECRET_RE.sub(REDACTED, safe)
    return safe


def redact_single_line_log_text(
    text: str,
    *,
    max_chars: int = _DEFAULT_SUMMARY_MAX_CHARS,
    max_scan_chars: int = _MAX_SCAN_TEXT_CHARS,
) -> str:
    """Return a bounded, single-line, control-safe, redacted log string."""
    if not text:
        return ""
    # Fail closed on oversized untrusted text rather than slicing mid-secret before redaction.
    if len(text) > max_scan_chars:
        return f"<omitted {len(text)} chars>"
    # Redact while physical line boundaries remain intact, then collapse to one sanitized line.
    redacted = redact_sensitive_text(text)
    return _single_line(redacted, max_chars)


def _single_line(redacted: str, max_chars: int = _DEFAULT_SUMMARY_MAX_CHARS) -> str:
    normalized = redacted.replace("\r\n", " ").replace("\r", " ").replace("\t", " ")
    cleaned = " ".join(sanitize_legacy_block(normalized).split())
    if len(cleaned) <= max_chars:
        return cleaned
    if max_chars <= len(_TRUNCATED_SUFFIX):
        return cleaned[: max(0, max_chars)]
    budget = max_chars - len(_TRUNCATED_SUFFIX)
    return cleaned[:budget] + _TRUNCATED_SUFFIX


_MAX_STRUCTURED_NODES = 200
_MAX_STRUCTURED_DEPTH = 6


def _read_json_container(text: str) -> dict[str, object] | list[object] | str | None:
    candidate = text.strip()
    if not candidate.startswith(("{", "[", '"')):
        return None
    try:
        value = json.loads(candidate)
    except ValueError:
        return None
    return value if isinstance(value, (dict, list, str)) else None


def _redact_json_document(text: str) -> str | None:
    try:
        value = _read_json_container(text)
    except RecursionError:
        return json.dumps(REDACTED)
    if value is None:
        return None
    safe = _redact_structured_node(
        value, depth=0, budget=[_MAX_SUMMARY_SCAN_CHARS], nodes=[_MAX_STRUCTURED_NODES], preserve_json=True
    )
    return json.dumps(safe, ensure_ascii=True)


def _is_header_policy_field(name: str) -> bool:
    lowered = name.strip().lower().replace("_", "-")
    return lowered in _URL_HEADER_NAMES or lowered == "link" or _is_sensitive_http_header(name)


def _redact_structured_key(key: str, *, budget: list[int]) -> str:
    budget[0] -= len(key)
    if ("?" in key or "#" in key) and not any(ch.isspace() for ch in key):
        return _single_line(_redact_text_patterns(redact_url_for_log(key)))
    return _single_line(_redact_text_patterns(surrogate_safe_text(key)))


def redact_http_header_value(name: str, value: object) -> object:
    """Apply the header policy to a single value, including headers stored in JSON."""
    if isinstance(value, str):
        return redact_http_headers([(name, value)])[0][1]
    return REDACTED if _is_header_policy_field(name) else value


def _redact_header_pair_value(name: str, value: object, *, budget: list[int]) -> object:
    if not isinstance(value, str):
        return REDACTED
    if len(value) > budget[0]:
        budget[0] = 0
        return f"<omitted {len(value)} chars>"
    budget[0] -= len(value)
    value = _normalize_diagnostic_text(value)
    header = name.strip().lower().replace("_", "-")
    if header in _URL_HEADER_NAMES:
        value = redact_url_for_log(value)
    elif header == "link":
        value = _redact_link_header(value, redact_all_query=True)
    else:
        value = redact_http_headers([(name, value)])[0][1]
    return redact_single_line_log_text(value)


def _redact_structured_node(
    data: object, *, depth: int, budget: list[int], nodes: list[int], preserve_json: bool = False
) -> object:
    if depth >= _MAX_STRUCTURED_DEPTH:
        return REDACTED
    if nodes[0] <= 0 or budget[0] <= 0:
        return "<omitted>"
    nodes[0] -= 1
    if isinstance(data, str):
        if len(data) > budget[0]:
            budget[0] = 0
            return f"<omitted {len(data)} chars>"
        budget[0] -= len(data)
        safe = _normalize_diagnostic_text(data)
        try:
            parsed = _read_json_container(safe)
        except RecursionError:
            return f"<omitted {len(data)} chars>"
        if parsed is not None:
            safe = _redact_structured_node(
                parsed, depth=depth + 1, budget=budget, nodes=nodes, preserve_json=preserve_json
            )
            return json.dumps(safe, ensure_ascii=True) if preserve_json else safe
        stripped = safe.lstrip()
        if stripped.startswith("{") and stripped[1:].lstrip().startswith('"'):
            # A decoded string that looks like a broken JSON object can contain
            # literal controls in its quoted values. Drop the field as a unit.
            return REDACTED
        safe = _redact_text_patterns(safe)
        return safe if preserve_json else _single_line(safe)
    if isinstance(data, dict):
        name = data.get("name")
        if isinstance(name, str) and (len(name) > budget[0] or _TERMINAL_CONTROL_RE.search(name)):
            return REDACTED
        value_header = name if isinstance(name, str) and _is_header_policy_field(name) else None
        redacted_dict: dict[object, object] = {}
        for index, (key, value) in enumerate(data.items()):
            if index >= 50 or nodes[0] <= 0 or budget[0] <= 0:
                redacted_dict["..."] = f"+{len(data) - index} more"
                break
            key_str = str(key)
            # An oversized or styled field name cannot be classified within policy.
            if len(key_str) > budget[0] or _TERMINAL_CONTROL_RE.search(key_str):
                return REDACTED
            safe_key: object = _redact_structured_key(key, budget=budget) if isinstance(key, str) else key
            if key_str == "value" and value_header is not None:
                redacted_dict[safe_key] = _redact_header_pair_value(value_header, value, budget=budget)
            elif _is_header_policy_field(key_str):
                redacted_dict[safe_key] = _redact_header_pair_value(key_str, value, budget=budget)
            else:
                redacted_dict[safe_key] = _redact_structured_node(
                    value, depth=depth + 1, budget=budget, nodes=nodes, preserve_json=preserve_json
                )
        return redacted_dict
    if isinstance(data, (list, tuple)):
        if len(data) == 2 and isinstance(data[0], str):
            pair_key = data[0]
            if len(pair_key) > budget[0] or _TERMINAL_CONTROL_RE.search(pair_key):
                return REDACTED
            if _is_header_policy_field(pair_key):
                safe_pair_key = _redact_structured_key(pair_key, budget=budget)
                redacted_val = _redact_header_pair_value(pair_key, data[1], budget=budget)
                return [safe_pair_key, redacted_val] if isinstance(data, list) else (safe_pair_key, redacted_val)
        items: list[object] = []
        for index, item in enumerate(data):
            if index >= 50 or nodes[0] <= 0 or budget[0] <= 0:
                items.append(f"(+{len(data) - index} more)")
                break
            items.append(
                _redact_structured_node(item, depth=depth + 1, budget=budget, nodes=nodes, preserve_json=preserve_json)
            )
        return items if isinstance(data, list) else tuple(items)
    budget[0] = max(0, budget[0] - 16)
    return data if data is None or isinstance(data, (bool, int, float)) else REDACTED


def redact_structured_log_data(data: object) -> object:
    """Recursively redact structured diagnostic payloads under shared node and char budgets."""
    return _redact_structured_node(data, depth=0, budget=[_MAX_SUMMARY_SCAN_CHARS], nodes=[_MAX_STRUCTURED_NODES])


def _collect_frame_lines(exc: BaseException, limit: int) -> list[str]:
    """Walk traceback frame metadata directly without reading source lines via linecache."""
    raw_frames: list[tuple[str, int, str]] = []
    tb = exc.__traceback__
    while tb is not None:
        code = tb.tb_frame.f_code
        raw_frames.append((code.co_filename, tb.tb_lineno, code.co_name))
        tb = tb.tb_next
    if limit > 0 and len(raw_frames) > limit:
        raw_frames = raw_frames[-limit:]
    return [
        f'  File "{redact_single_line_log_text(sanitize_legacy_scalar(filename))}", line {lineno}, '
        f"in {redact_single_line_log_text(sanitize_legacy_scalar(name))}\n"
        for filename, lineno, name in raw_frames
    ]


def format_exception_traceback_for_log(
    exc: BaseException,
    *,
    frame_limit: int = _MAX_TRACEBACK_FRAMES,
    max_summary_chars: int = _DEFAULT_SUMMARY_MAX_CHARS,
    summary: str | None = None,
) -> str:
    """Format bounded innermost frame locations (without source lines) plus a single-line redacted summary."""
    primary_chain = _iter_log_exception_chain(exc, include_groups=False)
    primary_ids = {id(node) for node in primary_chain}
    full_chain = _iter_log_exception_chain(exc, include_groups=True)
    group_nodes = [node for node in full_chain if id(node) not in primary_ids]
    total_nodes = len(primary_chain) + len(group_nodes)

    # Budget the terminal exception first, then explicit primary causes, then group members
    # so a deep ExceptionGroup sibling never displaces the explicit primary cause.
    terminal_cap = max(1, frame_limit // 2) if total_nodes > 1 else max(1, frame_limit)
    terminal_frames = _collect_frame_lines(primary_chain[0], terminal_cap)
    remaining = max(0, frame_limit - len(terminal_frames))
    cause_sections: list[str] = []
    for node in [*reversed(primary_chain[1:]), *group_nodes]:
        if remaining <= 0:
            break
        frames = _collect_frame_lines(node, remaining)
        if frames:
            remaining -= len(frames)
            cause_sections.append(f"Traceback (most recent call last): [{type(node).__name__}]\n{''.join(frames)}")

    sections = list(cause_sections)
    if terminal_frames:
        suffix = f" [{type(primary_chain[0]).__name__}]" if total_nodes > 1 else ""
        sections.append(f"Traceback (most recent call last):{suffix}\n{''.join(terminal_frames)}")

    resolved_summary = (
        summary if summary is not None else format_exception_log_summary(exc, max_chars=max_summary_chars)
    )
    if sections:
        return f"{''.join(sections)}{resolved_summary}"
    return f"Traceback (most recent call last):\n{resolved_summary}"


def _project_exception_text(exc: BaseException) -> str:
    """Return a structured single-node projection of *exc* before final text redaction."""
    try:
        if isinstance(exc, LogSummarizable):
            return exc.log_summary_text().strip()
        # External SDK boundaries: inspect MRO modules so first-party subclasses
        # (such as ErrorEnvelopeError inheriting from openai.APIStatusError) use
        # the same structured projection as the base SDK exception.
        mro_modules = tuple(cls.__module__ for cls in type(exc).__mro__)
        if any(module.startswith("pydantic") for module in mro_modules):
            error_count = getattr(exc, "error_count", None)
            errors_fn = getattr(exc, "errors", None)
            if callable(error_count) and callable(errors_fn):
                count = error_count()
                if isinstance(count, int) and count > 20:
                    return f"{count} validation error(s)"
                types: list[str] = []
                try:
                    raw_errors = errors_fn(include_url=False, include_context=False, include_input=False)
                except TypeError:
                    raw_errors = errors_fn()
                if isinstance(raw_errors, Iterable):
                    for item in raw_errors:
                        if isinstance(item, dict) and isinstance(item.get("type"), str):
                            types.append(item["type"])
                        if len(types) >= 5:
                            break
                suffix = f": {', '.join(types)}" if types else ""
                return f"{count} validation error(s){suffix}"
        if any(module.startswith(("openai", "anthropic")) for module in mro_modules):
            status_code = getattr(exc, "status_code", None)
            body = getattr(exc, "body", None)
            if isinstance(status_code, int) and body is not None:
                status = f"Error code: {status_code} - "
                diagnostic = str(redact_structured_log_data(body))
                if len(status) + len(diagnostic) > _MAX_SCAN_TEXT_CHARS:
                    return f"{status}<omitted {len(diagnostic)} chars>"
                return status + diagnostic
        # External SDK boundary: httpx/httpcore/h11 LocalProtocolError messages can echo
        # rejected header values verbatim (such as an invalid API key or auth header),
        # including when wrapped as the __cause__ of httpx.LocalProtocolError.
        local_protocol_error = type(exc).__name__ == "LocalProtocolError" and any(
            module.startswith(("httpx", "httpcore", "h11")) for module in mro_modules
        )
        # Use the exact request URL when available. httpx's request property
        # raises RuntimeError when the transport has not attached a request.
        if local_protocol_error or any(module.startswith("httpx") for module in mro_modules):
            request = request_of(exc)
            if request is not None:
                method = getattr(request, "method", "")
                url = getattr(request, "url", None)
                safe_url = _redact_url(str(url), redact_all_query=True) if url is not None else ""
                base = f"HTTP request error for {method} {safe_url}".strip()
                if local_protocol_error:
                    return base
                response = getattr(exc, "response", None)
                status = getattr(response, "status_code", None) if response is not None else None
                if status is not None:
                    return f"HTTP {status} for {method} {safe_url}".strip()
                reason = _clean_exception_text(exc)
                return f"{base}: {reason}" if reason else base
            if local_protocol_error:
                return "HTTP protocol error"

        # Multi-arg wrappers such as ChrysException(message, inner_exception) produce
        # a tuple repr() from str() that backslash-escapes the inner exception; since
        # embedded BaseException args are visited as their own chain nodes, keep the
        # wrapper's own message here.
        if (
            len(exc.args) > 1
            and isinstance(exc.args[0], str)
            and any(isinstance(arg, BaseException) for arg in exc.args[1:])
        ):
            return exc.args[0].strip()
        return _clean_exception_text(exc)
    except Exception:
        return ""


def safe_exception_text(exc: BaseException, *, max_chars: int = _DEFAULT_SUMMARY_MAX_CHARS) -> str:
    """Return a single-line, redacted, bounded projection of *exc*."""
    projected = _project_exception_text(exc)
    if not projected:
        return ""
    return redact_single_line_log_text(projected, max_chars=max_chars)


def _iter_log_exception_chain(
    exc: BaseException,
    *,
    include_groups: bool = True,
    skip_projected_causes: bool = False,
) -> list[BaseException]:
    """Collect the exception graph (cause, context, args, and optionally group members), bounded and cycle-safe."""
    nodes: list[BaseException] = []
    seen: set[int] = set()
    queue: deque[BaseException] = deque()
    edges_scanned = 0

    def _enqueue(candidate: BaseException | None) -> bool:
        nonlocal edges_scanned
        if candidate is None:
            return True
        if edges_scanned >= _MAX_CHAIN_EDGES or len(seen) >= _MAX_CHAIN_DEPTH:
            return False
        edges_scanned += 1
        cid = id(candidate)
        if cid in seen:
            return True
        seen.add(cid)
        queue.append(candidate)
        return True

    _enqueue(exc)

    while queue and len(nodes) < _MAX_CHAIN_DEPTH:
        node = queue.popleft()
        nodes.append(node)
        try:
            projected_cause = node.log_summary_cause if isinstance(node, LogSummarizable) else None
        except Exception:
            projected_cause = None
        if projected_cause is not None and not skip_projected_causes:
            _enqueue(projected_cause)
        linked_cause = node.__cause__
        if linked_cause is None and not node.__suppress_context__:
            linked_cause = node.__context__
        if not skip_projected_causes or linked_cause is not projected_cause:
            _enqueue(linked_cause)
        for arg in node.args:
            if isinstance(arg, BaseException) and not _enqueue(arg):
                break
        if include_groups and isinstance(node, BaseExceptionGroup):
            for member in node.exceptions:
                if not _enqueue(member):
                    break
    return nodes


def format_exception_diagnostic(
    exc: BaseException,
    *,
    max_chars: int = _DEFAULT_SUMMARY_MAX_CHARS,
) -> str:
    """Return a bounded error description for a user-facing diagnostic."""
    chain = _iter_log_exception_chain(exc, skip_projected_causes=True)
    per_node_cap = max(120, max_chars // len(chain)) if len(chain) > 1 else max_chars
    parts: list[str] = []
    total_len = 0
    remaining_scan = _MAX_SUMMARY_SCAN_CHARS
    for index, node in enumerate(chain):
        name = type(node).__name__
        raw_text = _project_exception_text(node)
        if isinstance(node, LogSummarizable) and (covered := node.log_summary_cause) is not None:
            raw_text = f"{raw_text} (cause type: {type(covered).__name__})"
        budget = max(120, int(max_chars * 0.6)) if index == 0 and len(chain) > 1 else per_node_cap
        if not raw_text:
            cleaned = ""
        elif len(raw_text) > remaining_scan:
            cleaned = f"<omitted {len(raw_text)} chars>"
            remaining_scan = 0
        else:
            remaining_scan -= len(raw_text)
            cleaned = redact_single_line_log_text(raw_text, max_chars=budget)
        part = f"{name}: {cleaned}" if cleaned else name
        parts.append(part)
        total_len += len(part) + (4 if len(parts) > 1 else 0)
        if total_len > max_chars or remaining_scan <= 0:
            remaining_nodes = len(chain) - index - 1
            if remaining_nodes > 0 and total_len <= max_chars:
                parts.append(f"(+{remaining_nodes} more)")
            break
    summary = " <- ".join(parts)
    if len(summary) <= max_chars:
        return summary
    if max_chars <= len(_TRUNCATED_SUFFIX):
        return summary[: max(0, max_chars)]
    budget = max_chars - len(_TRUNCATED_SUFFIX)
    return summary[:budget] + _TRUNCATED_SUFFIX


def format_exception_log_summary(exc: BaseException, *, max_chars: int = _DEFAULT_SUMMARY_MAX_CHARS) -> str:
    """Describe the exception graph for automatic logs without reading its messages or bodies."""
    parts: list[str] = []
    length = 0
    for node in _iter_log_exception_chain(exc):
        name = sanitize_legacy_scalar(type(node).__name__)
        try:
            # Only an HTTP status from a structured exception/response field is useful here.
            status = getattr(node, "status_code", None)
            if status is None:
                status = getattr(getattr(node, "response", None), "status_code", None)
        except Exception:
            status = None
        if type(status) is int and 100 <= status <= 599:
            name = f"{name} (HTTP {status})"
        length += len(name) + (4 if parts else 0)
        parts.append(name)
        if length > max_chars:
            break
    summary = " <- ".join(parts)
    if len(summary) <= max_chars:
        return summary
    if max_chars <= len(_TRUNCATED_SUFFIX):
        return summary[: max(0, max_chars)]
    return summary[: max_chars - len(_TRUNCATED_SUFFIX)] + _TRUNCATED_SUFFIX
