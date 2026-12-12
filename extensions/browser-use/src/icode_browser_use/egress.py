# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Single output authority: Phase-1 sanitization, 80/20 truncation, and token-bounded envelopes (zero chrys/CDP).

Every renderer takes the tool's ``max_tokens`` and shrinks its own content until the text fits, measured
with the host's token estimate, so the host's generic result bound never cuts an envelope (which would
drop the bottom of a ``[VIEW]``, the pagination of a ``[TEXT]`` or the validity of query JSON).
"""

from __future__ import annotations

import json
import re
from collections.abc import Callable, Mapping, Sequence
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from . import protocol as p

_CTRL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ud800-\udfff]")
_SPOOF_SECTION_RE = re.compile(r"(?m)^(\s*)\[(STATE|STEPS|VIEW|TEXT|WARNING)\]")
_ABOUT_PATH_RE = re.compile(r"[A-Za-z0-9_-]{1,32}")
_PATH_SESSION_RE = re.compile(r";(?:j?sessionid|phpsessid|sid)=[^/;]*", re.IGNORECASE)
# Mirrors the host estimate (chrys MixedLanguageTokenizer): a CJK ideograph costs 0.6 tokens, any other
# character 0.25. A contract test checks this copy against the real host tokenizer.
_CJK_RUN_RE = re.compile("[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\U00020000-\U0002a6df\U0002f800-\U0002fa1f]+")
_TOKEN_SAFETY = 0.9


def token_units(text: str) -> int:
    """Estimated tokens of *text*, in hundredths, exactly as the host counts them."""
    return len(text) * 25 + sum(map(len, _CJK_RUN_RE.findall(text))) * 35


def _fit(render: Callable[[int], str], max_chars: int, max_tokens: int, *, floor: int) -> str:
    """Render at *max_chars*, shrinking the content budget until the text fits *max_tokens* (with margin)."""
    if max_tokens <= 0:
        return render(max_chars)
    ceiling = int(max_tokens * 100 * _TOKEN_SAFETY)
    chars = max(floor, max_chars)
    while True:
        text = render(chars)
        units = token_units(text)
        if units <= ceiling or chars <= floor:
            return text
        chars = max(floor, int(chars * ceiling / units * 0.95))


def sanitize_text(text: str, *, single_line: bool = False) -> str:
    cleaned = _CTRL_RE.sub("", text)
    return _SPOOF_SECTION_RE.sub(r"\1［\2］", " ".join(cleaned.split()) if single_line else cleaned)


def _one(text: str, limit: int, *, quote: bool = False) -> str:
    s = sanitize_text(text, single_line=True)[:limit]
    return s.replace('"', "'") if quote else s


def _mask_query(query: str) -> str:
    if not (pairs := parse_qsl(query, keep_blank_values=True)) or not any(p.is_secret_key(k) for k, _ in pairs):
        return query
    return urlencode([(k, "***" if p.is_secret_key(k) else v) for k, v in pairs], doseq=True)


def sanitize_url(url: str, *, max_len: int = 240) -> str:
    if not (raw := sanitize_text(url, single_line=True).strip()):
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
        return f"about:{parts.path}" if scheme == "about" and _ABOUT_PATH_RE.fullmatch(parts.path) else f"{scheme}:"
    host = parts.netloc.rpartition("@")[2] if parts.netloc else ""
    path = _PATH_SESSION_RE.sub("", parts.path)
    frag = parts.fragment
    if "?" in frag:
        frag_path, _, frag_query = frag.partition("?")
        frag = f"{frag_path}?{_mask_query(frag_query)}"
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
    if len(full := "\n".join(lines)) <= max_chars:
        return full
    usable = max(80, max_chars - 80)
    head = _take(lines, int(usable * 0.8))
    tail = list(reversed(_take(list(reversed(lines[len(head) :])), usable - int(usable * 0.8))))
    omitted = max(1, len(lines) - len(head) - len(tail))
    rendered = "\n".join([*head, f"... ({omitted} lines omitted; {hint}) ...", *tail])
    return rendered[: max(1, max_chars - 1)] + "…" if len(rendered) > max_chars else rendered


def _format_tabs(tabs: Sequence[p.TabInfo]) -> str:
    if len(tabs) <= 1:
        return "tabs=1/1"
    active_idx = next((i for i, t in enumerate(tabs) if t.active), 0)
    shown_indices = list(range(min(8, len(tabs))))
    if active_idx >= 8:
        shown_indices = [*range(7), active_idx]
    shown_set = set(shown_indices)
    items = [
        f'{_one(tabs[i].tab_id, 16)}{"*" if tabs[i].active else ""}:"{_one(tabs[i].title, 32, quote=True)}"'
        for i in shown_indices
    ]
    hidden = [tabs[i] for i in range(len(tabs)) if i not in shown_set]
    if hidden:
        extra_ids = ", ".join(_one(t.tab_id, 16) for t in hidden[:24])
        extra = f" +{len(hidden)} more: {extra_ids}"
    else:
        extra = ""
    return f"tabs={active_idx + 1}/{len(tabs)} [{', '.join(items)}{extra}]"


def render_state_header(state: p.PageState) -> str:
    url = sanitize_url(state.url) or "about:blank"
    title = _one(state.title, 80, quote=True)
    d = state.dialog
    dialog = f'{_one(d.kind, 16) or "dialog"}:"{_one(d.message, 80, quote=True)}"' if d is not None else "none"
    http = f" http={state.http_status}" if state.http_status is not None and state.http_status >= 400 else ""
    return f'[STATE] url={url} title="{title}"{http} {_format_tabs(state.tabs)} dialog={dialog}'


def _render_element(el: p.ViewElement) -> str:
    head = f'[{_one(el.ref, 16)}] {_one(el.role, 24) or "node"} "{_one(el.name, 120, quote=True)}"'
    parts = [head]
    if el.control:
        parts.append(f"({_one(el.control, 24)})")
    if el.value:
        parts.append(f'= "{_one(el.value, 80, quote=True)}"')
    if states := [_one(s, 20) for s in el.states if s]:
        parts.append(" ".join(states))
    if el.region:
        parts.append(f"(in {_one(el.region, 48)})")
    if el.role == "table":
        parts.append("(query root)")
    return " ".join(parts)


def _view_rows(state: p.PageState) -> list[str]:
    previous = state.baseline.rows if state.baseline and not state.observation_notes else None
    rows = []
    for el in state.elements:
        row = _render_element(el)
        changed = el.changed or (previous is not None and row not in previous)
        rows.append(("*" if changed else "") + row)
    return rows


def _publish_view(state: p.PageState, rows: list[str], rendered: str) -> str:
    # _fit may render several candidates. Only the final envelope advances this document.
    if state.baseline is not None and state.dialog is None and not state.observation_notes:
        shown = set(rendered.splitlines())
        state.baseline.rows = frozenset(row.removeprefix("*") for row in rows if row in shown)
    return rendered


def render_view_section(
    state: p.PageState, *, max_chars: int = p.DEFAULT_VIEW_CHARS, rows: list[str] | None = None
) -> str:
    lines = [f"## {_one(h, 100)}" for h in state.headings[:12] if h.strip()]
    lines.extend(_view_rows(state) if rows is None else rows)
    off = f", {state.offscreen_count} offscreen" if state.offscreen_count > 0 else ""
    notes = "; " + "; ".join(_one(n, 80) for n in state.observation_notes if n) if state.observation_notes else ""
    header = f"[VIEW] ({len(state.elements)} elements{off}, * = new/changed{notes})"
    if not lines:
        return f"{header}\n(empty)"
    return f"{header}\n{truncate_head_tail(lines, max(120, max_chars - len(header) - 1))}"


def render_action_outcome(
    outcome: p.ActionOutcome, max_tokens: int, *, max_view_chars: int = p.DEFAULT_VIEW_CHARS
) -> str:
    sections = [render_state_header(outcome.state)]
    if outcome.steps:
        n = max(outcome.total_steps, len(outcome.steps))
        items = [
            f"{s.index}/{n} {s.status} {s.op}"
            + (f" {_one(s.target, 32)}" if s.target else "")
            + (f" [{_one(s.error_code, 20)}]" if s.error_code else "")
            + (f"({_one(s.detail, 140)})" if s.detail else "")
            for s in outcome.steps
        ]
        stop = f" [stopped:{outcome.stop_reason}]" if outcome.stop_reason else ""
        sections.append("[STEPS] " + " | ".join(items) + stop)
    if outcome.warning:
        sections.append(f"[WARNING] {_one(outcome.warning, 200)}")
    if outcome.steps and outcome.steps[-1].status == "uncertain":
        sections.append("[WARNING] Input may have taken effect. Verify the result before retrying.")
    if outcome.stop_reason == "step_failed" and outcome.steps and outcome.steps[-1].error_code == "stale_ref":
        sections.append("[WARNING] Use a fresh ref below. Continue from the failed step only after checking progress.")
    prefix = "\n".join(sections)
    rows = _view_rows(outcome.state)
    rendered = _fit(
        lambda chars: f"{prefix}\n{render_view_section(outcome.state, max_chars=chars, rows=rows)}",
        max_view_chars,
        max_tokens,
        floor=120,
    )
    return _publish_view(outcome.state, rows, rendered)


def _raw_prefix_for_clean_limit(raw: str, limit: int) -> int:
    """Return the length of the longest prefix of *raw* whose sanitized text has at most *limit* chars."""
    if len(raw) <= limit:
        return len(raw)
    kept = 0
    pos = 0
    for match in _CTRL_RE.finditer(raw):
        span = match.start() - pos
        if kept + span > limit:
            return pos + (limit - kept)
        kept += span
        pos = match.end()
    return min(len(raw), pos + (limit - kept))


def render_read_outcome(outcome: p.ReadOutcome, max_tokens: int) -> str:
    full_header = render_state_header(outcome.state)
    if outcome.mode == "snapshot":
        rows = _view_rows(outcome.state)

        def _snap(chars: int) -> str:
            hdr = full_header if len(full_header) <= chars - 60 else full_header[: max(24, chars - 61)] + "…"
            view = render_view_section(outcome.state, max_chars=max(40, chars - len(hdr) - 1), rows=rows)
            out = f"{hdr}\n{view}"
            return out[: max(1, chars - 1)] + "…" if len(out) > chars else out

        return _publish_view(outcome.state, rows, _fit(_snap, outcome.max_chars, max_tokens, floor=200))

    raw = outcome.text
    total = max(outcome.total_chars, outcome.offset + len(raw))

    def _text(chars: int) -> str:
        # Reserve space for the [TEXT] meta line and at least a short body slice so max_chars is strictly honored.
        worst_meta = f"[TEXT] (offset={outcome.offset}, shown={total}, total={total}, next_offset={total})"
        max_hdr = max(24, chars - len(worst_meta) - 24)
        hdr = full_header if len(full_header) <= max_hdr else full_header[: max_hdr - 1] + "…"
        limit = max(1, chars - len(hdr) - len(worst_meta) - 2)
        consumed = _raw_prefix_for_clean_limit(raw, limit)
        shown = sanitize_text(raw[:consumed])
        end = outcome.offset + consumed
        more = f", next_offset={end}" if end < total else ""
        meta = f"[TEXT] (offset={outcome.offset}, shown={len(shown)}, total={total}{more})"
        body = shown or "(empty)"
        out = f"{hdr}\n{meta}\n{body}"
        if len(out) > chars:
            # Trim only body if "(empty)" pushed past the exact cap; meta header stays intact.
            room = max(0, chars - len(hdr) - len(meta) - 2)
            out = f"{hdr}\n{meta}\n{body[:room]}"
        return out

    return _fit(_text, outcome.max_chars, max_tokens, floor=200)


def _render_query(outcome: p.QueryOutcome, max_chars: int, url_keys: frozenset[str]) -> str:
    safe_url, safe_sel = sanitize_url(outcome.url), _one(outcome.selector, 200)
    kept = [_sanitize_json(dict(item), url_keys=url_keys) for item in outcome.items if isinstance(item, Mapping)]

    def _dump(items: list[dict[str, Any]], *, too_large: bool = False, compact: bool = False) -> str:
        returned, total, offset = len(items), outcome.total_matched, outcome.offset
        payload: dict[str, Any] = {
            "url": safe_url,
            "selector": safe_sel,
            "total_matched": total,
            "offset": offset,
            "returned": returned,
            "truncated": offset + returned < total or outcome.scan_capped or too_large,
            "items": items,
        }
        if (step := returned or int(too_large)) and offset + step < total:
            payload["next_offset"] = offset + step
        if too_large:
            payload["item_too_large"] = True
        if outcome.scan_capped:
            payload["scan_capped"] = True
        return json.dumps(payload, ensure_ascii=False, separators=(",", ":") if compact else None)

    if len(_dump([])) > max_chars:
        safe_url, safe_sel = safe_url[:40], safe_sel[:24]
        safe_url = "" if len(_dump([], compact=True)) > max_chars else safe_url
    while len(kept) > 1 and len(_dump(kept)) > max_chars:
        kept.pop()
    if len(rendered := _dump(kept)) <= max_chars:
        return rendered
    if kept and len(compact := _dump(kept, compact=True)) <= max_chars:
        return compact
    fallback = _dump([], too_large=bool(kept), compact=True)
    if len(fallback) > max_chars:
        safe_url, safe_sel = safe_url[:24], safe_sel[:16]
        fallback = _dump([], too_large=bool(kept), compact=True)
    if len(fallback) > max_chars:
        safe_url, safe_sel = "", ""
        fallback = _dump([], too_large=bool(kept), compact=True)
    return fallback


def render_query_outcome(
    outcome: p.QueryOutcome, *, max_chars: int, max_tokens: int, url_keys: frozenset[str] = frozenset()
) -> str:
    return _fit(lambda chars: _render_query(outcome, chars, url_keys), max_chars, max_tokens, floor=200)


def render_turn_context(state: p.PageState | None) -> str | None:
    if state is None:
        return None
    return (
        f"{render_state_header(state)}\n"
        "Batch consecutive same-page steps into one browser_act(steps=[...]) call (1-8 steps).\n"
        "Use short refs from [VIEW] (e.g. 'e12'); call browser_query for dense tables/lists."
    )
