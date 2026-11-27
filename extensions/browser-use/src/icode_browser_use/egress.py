# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Phase-1 single-point egress sanitization, 80/20 truncation, and envelope rendering (zero chrys/CDP)."""

from __future__ import annotations

import json
import re
from collections.abc import Mapping, Sequence
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from . import protocol as p

_CTRL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ud800-\udfff]")
_SPOOF_SECTION_RE = re.compile(r"(?m)^(\s*)\[(STATE|STEPS|VIEW|TEXT|WARNING)\]")
_ABOUT_PATH_RE = re.compile(r"[A-Za-z0-9_-]{1,32}")
_PATH_SESSION_RE = re.compile(r";(?:j?sessionid|phpsessid|sid)=[^/;]*", re.IGNORECASE)


def sanitize_text(text: str, *, single_line: bool = False) -> str:
    """Strip control/surrogate chars, optionally flatten newlines, and neutralize spoofed section headers."""
    if not text:
        return ""
    cleaned = _CTRL_RE.sub("", text)
    if single_line:
        cleaned = " ".join(cleaned.split())
    return _SPOOF_SECTION_RE.sub(r"\1［\2］", cleaned)


def _one(text: str, limit: int, *, quote: bool = False) -> str:
    s = sanitize_text(text, single_line=True)[:limit]
    return s.replace('"', "'") if quote else s


def _mask_query(query: str) -> str:
    if not query:
        return ""
    pairs = parse_qsl(query, keep_blank_values=True)
    if not any(p.is_secret_key(k) for k, _ in pairs):
        return query
    return urlencode([(k, "***" if p.is_secret_key(k) else v) for k, v in pairs], doseq=True)


def sanitize_url(url: str, *, max_len: int = 240) -> str:
    """Strip ``user:pass@``, mask token-matched secret params (preserving SPA hash & relative queries)."""
    raw = sanitize_text(url, single_line=True).strip()
    if not raw:
        return ""
    low = re.sub(r"\s+", "", raw).lower()
    if low.startswith(("javascript:", "vbscript:")):
        return ""
    if low.startswith(("data:", "blob:")):
        return low.partition(":")[0] + ":"
    try:
        parts = urlsplit(raw)
    except ValueError:
        return (raw.partition(":")[0] + ":") if ":" in raw else ""
    scheme = parts.scheme.lower()
    if not parts.netloc and scheme:
        if scheme == "about" and _ABOUT_PATH_RE.fullmatch(parts.path):
            return f"about:{parts.path}"
        return f"{scheme}:"
    host = parts.netloc.rpartition("@")[2] if parts.netloc else ""
    path = _PATH_SESSION_RE.sub("", parts.path)
    frag = parts.fragment
    if "?" in frag:
        fp, _, fq = frag.partition("?")
        frag = f"{fp}?{_mask_query(fq)}"
    elif "=" in frag:
        frag = _mask_query(frag)
    rebuilt = urlunsplit((scheme, host, path, _mask_query(parts.query), frag))
    return rebuilt[:max_len] + "…" if len(rebuilt) > max_len else rebuilt


def _sanitize_json(value: Any, *, url_keys: frozenset[str], is_url: bool = False) -> Any:
    if isinstance(value, str):
        return sanitize_url(value, max_len=1024) if is_url else sanitize_text(value)
    if isinstance(value, list):
        return [_sanitize_json(item, url_keys=url_keys, is_url=is_url) for item in value]
    if isinstance(value, dict):
        return {str(k): _sanitize_json(v, url_keys=url_keys, is_url=(str(k) in url_keys)) for k, v in value.items()}
    return value


def _take(lines: Sequence[str], cap: int) -> list[str]:
    out, used = [], 0
    for line in lines:
        cost = len(line) + bool(out)
        if out and used + cost > cap:
            break
        out.append(line if cost <= cap else line[: max(1, cap - 1)] + "…")
        used += cost
        if cost > cap:
            break
    return out


def truncate_head_tail(lines: Sequence[str], max_chars: int, *, hint: str = "scroll or call browser_query") -> str:
    """Keep 80% head + 20% tail on line boundaries so bottom submit/confirm controls survive."""
    full = "\n".join(lines)
    if not lines or len(full) <= max_chars:
        return full
    usable = max(80, max_chars - 80)
    head_cap = int(usable * 0.8)
    head = _take(lines, head_cap)
    tail = list(reversed(_take(list(reversed(lines[len(head) :])), usable - head_cap)))
    omitted = max(1, len(lines) - len(head) - len(tail))
    rendered = "\n".join([*head, f"... ({omitted} lines omitted; {hint}) ...", *tail])
    return rendered[: max(1, max_chars - 1)] + "…" if len(rendered) > max_chars else rendered


def _format_tabs(tabs: Sequence[p.TabInfo]) -> str:
    if not tabs:
        return "tabs=1/1"
    active = next((i for i, t in enumerate(tabs, 1) if t.active), 1)
    if len(tabs) == 1:
        return f"tabs={active}/1"
    items = [f'{_one(t.tab_id, 16)}{"*" if t.active else ""}:"{_one(t.title, 32, quote=True)}"' for t in tabs[:8]]
    extra = f" +{len(tabs) - 8} more" if len(tabs) > 8 else ""
    return f"tabs={active}/{len(tabs)} [{', '.join(items)}{extra}]"


def render_state_header(state: p.PageState) -> str:
    """Render the trusted ``[STATE]`` header with inline multi-tab summary."""
    url, title = sanitize_url(state.url) or "about:blank", _one(state.title, 80, quote=True)
    d = state.dialog
    dialog = f'{_one(d.kind, 16) or "dialog"}:"{_one(d.message, 80, quote=True)}"' if d is not None else "none"
    return f'[STATE] url={url} title="{title}" {_format_tabs(state.tabs)} dialog={dialog}'


def _render_element(el: p.ViewElement) -> str:
    parts = [
        f'{"*" if el.changed else ""}[{_one(el.ref, 16)}] {_one(el.role, 24) or "node"} "{_one(el.name, 120, quote=True)}"'
    ]
    if el.value:
        parts.append(f'= "{_one(el.value, 80, quote=True)}"')
    if states := [_one(s, 20) for s in el.states if s]:
        parts.append(" ".join(states))
    if el.region:
        parts.append(f"(in {_one(el.region, 48)})")
    return " ".join(parts)


def render_view_section(state: p.PageState, *, max_chars: int = p.DEFAULT_VIEW_CHARS) -> str:
    """Render ``[VIEW]`` with viewport-first elements, ``offscreen`` count, and 80/20 truncation."""
    lines = [f"## {_one(h, 100)}" for h in state.headings[:12] if h.strip()]
    lines.extend(_render_element(el) for el in state.elements)
    off = f", {state.offscreen_count} offscreen" if state.offscreen_count > 0 else ""
    header = f"[VIEW] ({len(state.elements)} elements{off}, * = new/changed)"
    return (
        f"{header}\n{truncate_head_tail(lines, max(120, max_chars - len(header) - 1))}"
        if lines
        else f"{header}\n(empty)"
    )


def render_action_outcome(outcome: p.ActionOutcome, *, max_view_chars: int = p.DEFAULT_VIEW_CHARS) -> str:
    """Render three-section text envelope for navigation/action/tabs/dialog tools."""
    sections = [render_state_header(outcome.state)]
    if outcome.steps:
        n = len(outcome.steps)
        items = [
            f"{s.index}/{n} {s.status} {s.op}"
            + (f" {_one(s.target, 32)}" if s.target else "")
            + (f"({_one(s.detail, 48)})" if s.detail else "")
            for s in outcome.steps
        ]
        stop = f" [stopped:{outcome.stop_reason}]" if outcome.stop_reason else ""
        sections.append("[STEPS] " + " | ".join(items) + stop)
    if outcome.warning:
        sections.append(f"[WARNING] {_one(outcome.warning, 200)}")
    sections.append(render_view_section(outcome.state, max_chars=max_view_chars))
    return "\n".join(sections)


def render_read_outcome(outcome: p.ReadOutcome) -> str:
    """Render ``browser_read`` output (``snapshot`` or strictly bounded paginated ``text``)."""
    header = render_state_header(outcome.state)
    if outcome.mode == "snapshot":
        return f"{header}\n{render_view_section(outcome.state, max_chars=outcome.max_chars)}"
    cleaned = sanitize_text(outcome.text)
    total = max(outcome.total_chars, outcome.offset + len(cleaned))
    cleaned = cleaned[: max(80, outcome.max_chars - len(header) - 64)]
    end = outcome.offset + len(cleaned)
    body = f"{cleaned}\n... (+{total - end} more chars; next offset={end})" if end < total else (cleaned or "(empty)")
    return f"{header}\n[TEXT] (offset={outcome.offset}, total={total})\n{body}"


def render_query_outcome(outcome: p.QueryOutcome, *, max_chars: int, url_keys: frozenset[str] = frozenset()) -> str:
    """Render ``browser_query`` as strictly valid JSON bounded by *max_chars*."""
    safe_url, safe_sel = sanitize_url(outcome.url), _one(outcome.selector, 200)
    kept = [_sanitize_json(dict(item), url_keys=url_keys) for item in outcome.items if isinstance(item, Mapping)]

    def _dump(items: list[dict[str, Any]], *, too_large: bool = False, compact: bool = False) -> str:
        ret = len(items)
        payload: dict[str, Any] = {
            "url": safe_url,
            "selector": safe_sel,
            "total_matched": outcome.total_matched,
            "offset": outcome.offset,
            "returned": ret,
            "truncated": outcome.offset + ret < outcome.total_matched or outcome.scan_capped or too_large,
            "items": items,
        }
        if (step := ret or int(too_large)) and outcome.offset + step < outcome.total_matched:
            payload["next_offset"] = outcome.offset + step
        if too_large:
            payload["item_too_large"] = True
        if outcome.scan_capped:
            payload["scan_capped"] = True
        return json.dumps(payload, ensure_ascii=False, separators=(",", ":") if compact else None)

    if len(_dump([])) > max_chars:
        safe_url, safe_sel = safe_url[:40], safe_sel[:24]
        if len(_dump([], compact=True)) > max_chars:
            safe_url = ""
    rendered = _dump(kept)
    while len(kept) > 1 and len(rendered) > max_chars:
        kept.pop()
        rendered = _dump(kept)
    if len(rendered) <= max_chars:
        return rendered
    if kept and len(c := _dump(kept, compact=True)) <= max_chars:
        return c
    return _dump([], too_large=bool(kept), compact=True)


def render_turn_context(state: p.PageState | None) -> str | None:
    """Minimal 3-line ``@extension.context`` summary when a browser is open, else ``None``."""
    if state is None:
        return None
    return (
        f"{render_state_header(state)}\n"
        "Batch consecutive same-page steps into one browser_act(steps=[...]) call (1-8 steps).\n"
        "Use short refs from [VIEW] (e.g. 'e12'); call browser_query for dense tables/lists."
    )
