# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Cross-channel redaction and bounded rendering for Browser Use v0.3.

Every value leaving the browser toward the JS helper, model, logs, or
``browser_state`` cache passes through this module.
"""

from __future__ import annotations

import json
import re
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from .protocol import BrowserStateCache, RunReceipt

REDACTED = "[REDACTED]"

_SENSITIVE_KEY_RE = re.compile(
    r"(^|[_\-\s])(password|passwd|pwd|secret|token|api[_\-]?key|authorization|cookie|set-cookie|cvv|cvc|ssn)([_\-\s]|$)",
    re.IGNORECASE,
)
_INLINE_SECRET_RE = re.compile(r"(?i)\b(bearer\s+[A-Za-z0-9\-._~+/]+=*|sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,})\b")
_SENSITIVE_QUERY_KEYS = frozenset(
    {"password", "passwd", "pwd", "token", "access_token", "api_key", "apikey", "secret", "auth", "key", "code"}
)


def sanitize_url(url: str) -> str:
    if not url:
        return ""
    try:
        parts = urlsplit(url)
    except ValueError:
        return REDACTED
    netloc = parts.netloc
    if "@" in netloc:
        netloc = netloc.rsplit("@", 1)[1]
    query = parts.query
    if query:
        pairs = parse_qsl(query, keep_blank_values=True)
        safe_pairs = [(k, REDACTED if k.lower() in _SENSITIVE_QUERY_KEYS else v) for k, v in pairs]
        query = urlencode(safe_pairs, doseq=True)
    return urlunsplit((parts.scheme, netloc, parts.path, query, parts.fragment))


def redact_text(text: str, *, max_chars: int | None = None) -> str:
    out = _INLINE_SECRET_RE.sub(REDACTED, text)
    if max_chars is not None and max_chars > 0 and len(out) > max_chars:
        return out[:max_chars] + f"... [truncated {len(out) - max_chars} chars]"
    return out


def redact_value(value: Any, *, _depth: int = 0) -> Any:
    """Recursively redact sensitive keys/URLs/tokens while preserving raw non-secret text (incl. ``\\xa0``)."""
    if _depth > 16:
        return "[DEPTH_LIMIT]"
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, str):
        return _INLINE_SECRET_RE.sub(REDACTED, value)
    if isinstance(value, list):
        return [redact_value(item, _depth=_depth + 1) for item in value]
    if isinstance(value, tuple):
        return [redact_value(item, _depth=_depth + 1) for item in value]
    if isinstance(value, dict):
        cleaned: dict[str, Any] = {}
        for raw_k, raw_v in value.items():
            key = str(raw_k)
            if key.lower() == "url" and isinstance(raw_v, str):
                cleaned[key] = sanitize_url(raw_v)
            elif _SENSITIVE_KEY_RE.search(key) and isinstance(raw_v, str) and raw_v:
                cleaned[key] = REDACTED
            else:
                cleaned[key] = redact_value(raw_v, _depth=_depth + 1)
        return cleaned
    return redact_text(str(value))


def sanitize_error(code: str, message: str, *, cleanup_warning: str = "") -> str:
    safe_msg = redact_text(message, max_chars=800)
    parts = [f"[{code}] {safe_msg}"]
    if cleanup_warning:
        parts.append(f"Cleanup warning: {redact_text(cleanup_warning, max_chars=300)}")
    return " ".join(parts)


def _compact_script_result(value: Any, *, budget: int) -> Any:
    if budget <= 48:
        return "[TRUNCATED]"
    preview_raw = json.dumps(value, ensure_ascii=False)
    orig_chars = len(preview_raw)
    preview_budget = max(16, budget - 80)
    # Shrink preview cleanly so JSON escaping never blows the char cap.
    while preview_budget >= 0:
        candidate = {
            "truncated": True,
            "original_chars": orig_chars,
            "preview": preview_raw[:preview_budget],
        }
        if len(json.dumps(candidate, ensure_ascii=False)) <= budget:
            return candidate
        preview_budget = preview_budget // 2 - 4 if preview_budget > 8 else -1
    return {"truncated": True, "original_chars": orig_chars}


def render_receipt(receipt: RunReceipt, *, max_chars: int = 16_000) -> str:
    """Budget-first receipt serializer: always returns strictly valid JSON preserving ALL actions."""
    actions_list = [{"seq": a.seq, "op": a.op, "dispatch": a.dispatch, "readback": a.readback} for a in receipt.actions]
    safe_result = redact_value(receipt.script_result)
    safe_stop = redact_text(receipt.stop_reason)
    base: dict[str, Any] = {
        "run": receipt.run,
        "tab": receipt.tab,
        "status": receipt.status,
        "stop_reason": safe_stop,
        "partial": receipt.partial,
        "calls_used": receipt.calls_used,
        "truncated": False,
        "actions": actions_list,
        "script_result": safe_result,
        "next": receipt.next,
    }
    if receipt.screenshots:
        base["screenshots"] = [s.path for s in receipt.screenshots]

    full = json.dumps(base, ensure_ascii=False, indent=2)
    if len(full) <= max_chars:
        return full
    full_compact = json.dumps(base, ensure_ascii=False, separators=(",", ":"))
    if len(full_compact) <= max_chars:
        return full_compact

    # Reserve guaranteed space for ALL actions, status, partial, truncated, and compact next.
    compact_next = receipt.next[:200]
    base["truncated"] = True
    base["next"] = compact_next
    base["stop_reason"] = ""
    base["script_result"] = None

    def _dump(obj: dict[str, Any], *, pretty: bool = True) -> str:
        if pretty:
            return json.dumps(obj, ensure_ascii=False, indent=2)
        return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))

    pretty = len(_dump(base, pretty=True)) + 160 <= max_chars
    overhead = len(_dump(base, pretty=pretty))
    remaining = max(0, max_chars - overhead)

    # Allocate stop_reason first (capped so huge exceptions never starve script_result or actions).
    orig_stop = safe_stop
    stop_cap = min(len(orig_stop), max(80, min(600, remaining // 2))) if orig_stop else 0
    if len(orig_stop) > stop_cap > 0:
        base["stop_reason"] = redact_text(orig_stop, max_chars=max(24, stop_cap - 36))
    else:
        base["stop_reason"] = orig_stop
    # Tighten stop_reason if JSON escaping inflated it past budget.
    while len(_dump(base, pretty=pretty)) > max_chars and len(base["stop_reason"]) > 32:
        cur = str(base["stop_reason"])
        base["stop_reason"] = cur[: max(16, len(cur) // 2)] + "... [truncated]"

    remaining_for_result = max(0, max_chars - len(_dump(base, pretty=pretty)))
    raw_result = json.dumps(safe_result, ensure_ascii=False)
    if len(raw_result) + 4 <= remaining_for_result:
        base["script_result"] = safe_result
    else:
        base["script_result"] = _compact_script_result(safe_result, budget=remaining_for_result)

    out = _dump(base, pretty=pretty)
    if len(out) <= max_chars:
        return out

    # Fall back to compact JSON separators if still over budget.
    out_compact = _dump(base, pretty=False)
    if len(out_compact) <= max_chars:
        return out_compact

    # Last-resort minimal valid JSON keeping every action's seq/op/dispatch intact.
    minimal: dict[str, Any] = {
        "run": receipt.run,
        "tab": receipt.tab,
        "status": receipt.status,
        "stop_reason": str(base["stop_reason"])[:80],
        "partial": receipt.partial,
        "calls_used": receipt.calls_used,
        "truncated": True,
        "actions": [{"seq": a.seq, "op": a.op, "dispatch": a.dispatch} for a in receipt.actions],
        "next": "Inspect actions before retrying.",
    }
    if receipt.screenshots:
        minimal["screenshots"] = [s.path for s in receipt.screenshots]
    return _dump(minimal, pretty=False)


def render_state_cache(cache: BrowserStateCache | None) -> str:
    if cache is None:
        return "Browser state (cached): idle (no open browser)."
    if cache.open_tabs:
        lines = [
            (
                "Browser state (cached; call tab.title() for live title): "
                f"{'running' if cache.running else 'open'} ({len(cache.open_tabs)} tab(s))"
            )
        ]
        for tab in cache.open_tabs[:12]:
            lines.append(f"- {tab.tab_id}: {sanitize_url(tab.url)} — {redact_text(tab.title, max_chars=80)}")
    elif cache.close_unconfirmed:
        lines = ["Browser state (cached): close unconfirmed (previous browser exit pending confirmation)."]
    elif cache.browser_open:
        lines = [
            (
                "Browser state (cached): open (0 managed tabs; browser process still running — "
                "call browser_open or browser_close to release)."
            )
        ]
    else:
        lines = ["Browser state (cached): idle (no open browser)."]
    if cache.pending_dialog:
        lines.append(f"Pending dialog: {redact_text(cache.pending_dialog, max_chars=120)}")
    if cache.unknown_actions:
        summary = ", ".join(
            f"{a.run_id + ':' if a.run_id else ''}seq={a.seq} {a.op} {a.dispatch}"
            + (f" ({redact_text(a.phase, max_chars=24)})" if a.phase else "")
            for a in cache.unknown_actions[-6:]
        )
        lines.append(
            f"Unresolved unknown actions: {len(cache.unknown_actions)} [{summary}] "
            "(verify application receipt before retrying)"
        )
    if cache.cleanup_warning:
        lines.append(f"Cleanup warning: {redact_text(cache.cleanup_warning, max_chars=200)}")
    return "\n".join(lines)
