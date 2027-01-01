# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Single output authority: sanitization, secret redaction, 80/20 truncation, and token-bounded envelopes.

Every renderer takes the tool's ``max_tokens`` and shrinks its own content until the text fits,
measured with the host's CJK-aware token estimate (10% margin), so the host's generic bound never
truncates a structured envelope mid-section. Zero chrys/helper imports.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Sequence
from pathlib import Path

from . import protocol as p

TAKEOVER_HINT = (
    "human_takeover. End this turn now. Do not wait, retry or use shell input. Resume only on a new user request."
)

_CTRL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ud800-\udfff\u200e\u200f\u202a-\u202e\u2066-\u2069]")
_SPOOF_SECTION_RE = re.compile(
    r"(?m)^(\s*)\[(STATE|STEPS|VIEW|APPS|CLIPBOARD|WARNING|SAMPLE|RESULT|RECOVERY|SCREENSHOT|TIME)\]"
)
_SECRET_INLINE_RE = re.compile(
    r"(?i)(?<![A-Za-z0-9_])("
    r"bearer\s+[A-Za-z0-9._~+/=-]{8,}"
    r"|github_pat_[A-Za-z0-9_]{20,}"
    r"|gh[pousr]_[A-Za-z0-9]{20,}"
    r"|AKIA[0-9A-Z]{16}"
    r"|(?:sk|pk|ghp|gho|glpat|xoxb|xoxp)-[A-Za-z0-9_-]{12,}"
    r")"
)
# Mirrors chrys MixedLanguageTokenizer: CJK ideograph = 0.6 tokens, other char = 0.25 tokens.
_CJK_RUN_RE = re.compile("[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\U00020000-\U0002a6df\U0002f800-\U0002fa1f]+")
_TOKEN_SAFETY = 0.9


def token_units(text: str) -> int:
    """Estimated tokens of *text* in hundredths, matching the host tokenizer."""
    return len(text) * 25 + sum(map(len, _CJK_RUN_RE.findall(text))) * 35


def _clip(text: str, limit: int) -> str:
    if limit <= 0:
        return ""
    if len(text) <= limit:
        return text
    return "…" if limit == 1 else text[: limit - 1] + "…"


def _fit(render: Callable[[int], str], max_chars: int, max_tokens: int, *, floor: int) -> str:
    if max_tokens <= 0:
        return render(max_chars)
    ceiling = int(max_tokens * 100 * _TOKEN_SAFETY)
    effective_floor = min(floor, max(0, max_chars))
    chars = max(effective_floor, max_chars)
    while True:
        text = render(chars)
        units = token_units(text)
        if units <= ceiling or chars <= effective_floor:
            return text
        chars = max(effective_floor, int(chars * ceiling / units * 0.95))


def sanitize_text(text: str, *, single_line: bool = False, redact_secrets: bool = True) -> str:
    cleaned = (
        _CTRL_RE.sub("", text).replace("\r\n", "\n").replace("\r", "\n").replace("\u2028", "\n").replace("\u2029", "\n")
    )
    if redact_secrets:
        cleaned = _SECRET_INLINE_RE.sub("[REDACTED]", cleaned)
    if single_line:
        cleaned = " ".join(cleaned.split())
    return _SPOOF_SECTION_RE.sub(r"\1［\2］", cleaned)


def sanitize_error(message: str, *, warning: str = "", max_chars: int = 400) -> str:
    """Sanitize and bound any error text before surfacing it to the model as ``ToolError``.

    When *warning* is provided, reserve its full sanitized length inside *max_chars* and clip only
    *message* so post-run cleanup/disconnect warnings are never truncated off long error messages.
    """
    if max_chars <= 0:
        return ""
    clean = sanitize_text(message, single_line=True, redact_secrets=True)
    clean_warn = sanitize_text(warning, single_line=True, redact_secrets=True) if warning else ""
    if not clean_warn:
        return _clip(clean, max_chars)
    if clean == clean_warn:
        clean = ""
    elif clean.endswith(" " + clean_warn):
        clean = clean[: -(len(clean_warn) + 1)].rstrip()
    elif clean.endswith(clean_warn):
        clean = clean[: -len(clean_warn)].rstrip()
    if not clean or len(clean_warn) >= max_chars:
        return _clip(clean_warn, max_chars)
    budget = max_chars - len(clean_warn) - 1
    if budget <= 0:
        return clean_warn
    return f"{_clip(clean, budget)} {clean_warn}"


def _one(text: str, limit: int, *, quote: bool = False) -> str:
    s = sanitize_text(text, single_line=True)[:limit]
    return s.replace('"', "'") if quote else s


def _take(lines: Sequence[str], cap: int) -> list[str]:
    if cap <= 0:
        return []
    out: list[str] = []
    used = 0
    for line in lines:
        cost = len(line) + bool(out)
        if out and used + cost > cap:
            break
        out.append(line if cost <= cap else _clip(line, cap))
        used += cost
        if cost > cap:
            break
    return out


def truncate_head_tail(
    lines: Sequence[str], max_chars: int, *, hint: str = "narrow with app_id/window_id or scroll"
) -> str:
    if max_chars <= 0:
        return ""
    if len(full := "\n".join(lines)) <= max_chars:
        return full
    note_reserve = len(f"... ({len(lines)} lines omitted; {hint}) ...") + 2
    usable = max_chars - note_reserve
    if usable < 20:
        short_note = f"... ({len(lines)} lines omitted) ..."
        if len(short_note) <= max_chars:
            avail = max_chars - len(short_note) - 1
            head = _take(lines, avail) if avail > 0 else []
            omitted = len(lines) - len(head)
            marker = f"... ({omitted} lines omitted) ..." if omitted else "... (lines shortened) ..."
            return _clip("\n".join([*head, marker]) if head else marker, max_chars)
        return _clip(full, max_chars)
    head_cap = int(usable * 0.8)
    head = _take(lines, head_cap)
    head_len = sum(len(item) for item in head) + max(0, len(head) - 1)
    tail_cap = usable - head_len
    tail = list(reversed(_take(list(reversed(lines[len(head) :])), tail_cap))) if tail_cap > 0 else []
    omitted = len(lines) - len(head) - len(tail)
    note = f"{omitted} lines omitted" if omitted else "lines shortened"
    rendered = "\n".join([*head, f"... ({note}; {hint}) ...", *tail])
    return _clip(rendered, max_chars)


def _fmt_bounds(bounds: p.Bounds | None) -> str:
    if bounds is None or (bounds.width <= 0 and bounds.height <= 0):
        return ""
    return f" @({bounds.x},{bounds.y},{bounds.width}x{bounds.height})"


def _constraints(state: p.DesktopState) -> str:
    if not state.view_id or not state.guarded_actions:
        return ""
    refs = [_one(el.ref, 16) for el in state.elements if el.name.strip().lower() in state.guarded_actions]
    if not refs:
        return ""
    checks = _one(", ".join(sorted(state.required_checks)), 120) or "field values"
    return f" Protected {', '.join(refs[:8])}: separate click, current view_id, require ({checks})."


def render_state_header(state: p.DesktopState) -> str:
    plat = _one(state.platform or "desktop", 16)
    disp = state.display
    screen = f"{disp.width}x{disp.height}@{disp.scale_factor:g}x" if disp.width and disp.height else "unknown"
    active = state.active_window
    if active is not None:
        elev = " [ELEVATED]" if active.is_elevated else ""
        active_str = (
            f'active="{_one(active.title, 64, quote=True)}" '
            f"app={_one(active.app_id or active.process_name, 32)} "
            f"win={_one(active.window_id, 64)} pid={active.pid}{elev}"
        )
    else:
        active_str = "active=none"
    perm = "" if state.permission_ok else f' permission=MISSING("{_one(state.permission_hint, 80, quote=True)}")'
    mode = f" mode={state.input_mode}" if state.input_mode else ""
    if state.input_mode == "uia+hid":
        if "targeted_hid" not in state.capabilities:
            mode += " hid=upgrade_required"
        elif state.target_window_id and (not active or active.window_id != state.target_window_id):
            capture = (
                "with screenshot=true" if "continuous_capture" in state.capabilities else "then use computer_observe"
            )
            mode += f" hid=focus_required (focus once {capture}. If denied, ask the user to activate it.)"
    if state.truncated_elements or state.observation_notes:
        mode += " uia=partial"
    elif state.elements and all(
        not el.patterns and el.role in {"control", "pane", "window", "text", "group"} for el in state.elements
    ):
        mode += " uia=no_actionable_refs"
    elif state.input_mode == "uia_only" and state.elements:
        mode += " (use UIA refs directly, skip focus)"
    target = _one(state.target_window_id, 64) or "none"
    view = _one(state.view_id, 24) or "none"
    caps = ",".join(state.capabilities) or "base"
    return (
        f"[STATE] platform={plat} target={target} view_id={view}{mode} caps={caps} "
        f"screen={screen} windows={len(state.windows)} {active_str}{perm}{_constraints(state)}"
    )


def _render_element(el: p.UiElement) -> str:
    head = f'{"*" if el.changed else ""}[{_one(el.ref, 16)}] {_one(el.role, 24) or "node"} "{_one(el.name, 100, quote=True)}"'
    parts = [head]
    if el.value:
        parts.append(f'= "{_one(el.value, 80, quote=True)}"')
    if states := [_one(s, 20) for s in el.states if s]:
        parts.append(" ".join(states))
    patterns = [name for name in ("invoke", "toggle", "select", "value") if name in el.patterns]
    if patterns:
        parts.append("uia=" + ",".join(patterns))
        if "value" in patterns and not {"readonly", "disabled"}.intersection(el.states):
            parts.append("type(clear=true)")
    if bounds := _fmt_bounds(el.bounds):
        parts.append(bounds.strip())
    return " ".join(parts)


def render_view_section(state: p.DesktopState, *, max_chars: int = p.DEFAULT_VIEW_CHARS) -> str:
    elements = state.elements
    trunc = f", {state.truncated_elements} truncated" if state.truncated_elements > 0 else ""
    notes = "; " + "; ".join(_one(n, 80) for n in state.observation_notes if n) if state.observation_notes else ""
    header = f"[VIEW] ({len(elements)} elements{trunc}, screen coords, * = new/changed{notes})"
    if state.delta_from and not trunc and not notes:
        elements = tuple(
            el for el in elements if el.changed or el.patterns or "focused" in el.states or el.role != "text"
        )
        if omitted := len(state.elements) - len(elements):
            header = f"[VIEW] delta base={state.delta_from} reused={state.reused} hidden={omitted} unchanged labels. New refs only."
    budget = max_chars - len(header) - 1
    if budget <= 0:
        return _clip(header, max_chars)
    if not elements:
        return f"{header}\n(empty)" if budget >= len("(empty)") else _clip(header, max_chars)
    rows = [(_render_element(el), el.changed or "focused" in el.states) for el in elements]
    if sum(len(row) + 1 for row, _ in rows) > budget + 1:
        rows.sort(key=lambda row: not row[1])
    body = truncate_head_tail([row for row, _ in rows], budget)
    return f"{header}\n{body}"


def render_app_list(outcome: p.AppListOutcome, max_tokens: int) -> str:
    header = render_state_header(outcome.state)
    warn = f"\n[WARNING] {_one(outcome.cleanup_warning, 300)}" if outcome.cleanup_warning else ""
    lines: list[str] = []
    for win in outcome.windows:
        flags = []
        if win.is_active:
            flags.append("active")
        if win.is_minimized:
            flags.append("minimized")
        if win.is_elevated:
            flags.append("ELEVATED")
        flag_str = f" [{' '.join(flags)}]" if flags else ""
        lines.append(
            f"- win={_one(win.window_id, 64)} app={_one(win.app_id or win.process_name, 32)} "
            f'pid={win.pid} title="{_one(win.title, 80, quote=True)}"{_fmt_bounds(win.bounds)}{flag_str}'
        )
    section_hdr = f"[APPS] ({len(lines)} visible windows)"
    if not lines:
        return f"{header}{warn}\n{section_hdr}\n(none)"
    return _fit(
        lambda chars: (
            f"{header}{warn}\n{section_hdr}\n"
            f"{truncate_head_tail(lines, max(120, chars - len(header) - len(warn) - len(section_hdr) - 2))}"
        ),
        4000,
        max_tokens,
        floor=200,
    )


def render_screenshot(outcome: p.ObserveOutcome, screenshot_path: Path, session_rel_path: str) -> str:
    if outcome.screenshot is None:
        raise p.ComputerError("unavailable", "Screenshot missing.")
    shot = outcome.screenshot
    dims = f"{shot.width}x{shot.height}@{shot.scale_factor:g}x, " if shot.width and shot.height else ""
    origin = f"origin=({shot.origin_x},{shot.origin_y}), "
    # Preserve real filesystem path verbatim (no secret-regex mangling or mid-path truncation),
    # while still stripping control characters, newlines, BiDi, and section-spoof markers.
    safe_path = sanitize_text(str(screenshot_path), redact_secrets=False).replace("\n", " ")
    shot_lines = [
        f"[SCREENSHOT] saved={safe_path} ({_one(shot.mime_type, 32)}, {dims}{origin}{len(shot.data)} bytes)",
    ]
    if (frame := outcome.state.frame) and not outcome.cleanup_warning and outcome.state.input_mode == "uia+hid":
        shot_lines.append(
            f"frame_id={frame.id} zoom={frame.zoom}x. Pass frame_id for image pixels from top left. "
            "One pointer action per frame. Each raw keyboard step needs a fresh frame_id. "
            "In chats, skip search if the title matches. Check title, input field and draft before submitting."
        )
    if session_rel_path:
        safe_rel = sanitize_text(session_rel_path, redact_secrets=False).replace("\n", " ")
        shot_lines.append(f"Session file: {safe_rel}")
    shot_lines.append(
        "If no image is attached, inspect the absolute path with view_image (never read_file). Without it use actionable UI refs only."
    )
    return "\n".join(shot_lines)


def render_observe_outcome(
    outcome: p.ObserveOutcome,
    max_tokens: int,
    *,
    screenshot_path: Path | None = None,
    session_rel_path: str = "",
) -> str:
    sections = [render_state_header(outcome.state)]
    if outcome.screenshot is not None and screenshot_path is not None:
        sections.append(render_screenshot(outcome, screenshot_path, session_rel_path))
    if outcome.cleanup_warning:
        sections.append(f"[WARNING] {_one(outcome.cleanup_warning, 300)}")
    prefix = "\n".join(sections)
    if outcome.mode == "screenshot":
        return prefix
    return _fit(
        lambda chars: f"{prefix}\n{render_view_section(outcome.state, max_chars=chars)}",
        outcome.max_chars,
        max_tokens,
        floor=200,
    )


def _effect(outcome: p.ActionOutcome) -> str:
    if not outcome.batch_complete or outcome.warning or any(c != "verified" for c in outcome.checks):
        return "unknown"
    if outcome.checks:
        return "checks_verified"
    return "unverified" if any(s.op not in {"wait", "wait_text"} for s in outcome.steps) else ""


def _recovery(outcome: p.ActionOutcome, effect: str) -> str:
    if outcome.yielded_control:
        return TAKEOVER_HINT
    if any(step.status == "uncertain" for step in outcome.steps):
        return "Effects unknown. Inspect the target. Never replay the batch."
    last_op = outcome.steps[-1].op if outcome.steps else ""
    if outcome.stop_reason == "occluded":
        if last_op == "focus":
            return "Stop. Ask the user to activate the window. Do not retry or force focus via shell."
        return "Inspect prior effects. Focus the intended window, then observe it again."
    if not outcome.batch_complete:
        return "Inspect the current view. Preserve completed steps. Verify any submission before continuing."
    if effect == "unknown":
        return "Postconditions unconfirmed. Observe or wait. Do not replay or submit."
    if effect == "unverified":
        if last_op == "type":
            return "Inspect the draft and recipient. Do not retype. Use a fresh frame_id for Enter."
        return "Input dispatched. Verify target and receipt before claiming success. Do not replay."
    return ""


def render_action_outcome(
    outcome: p.ActionOutcome, max_tokens: int, *, max_view_chars: int = p.DEFAULT_VIEW_CHARS, screenshot: str = ""
) -> str:
    sections = [render_state_header(outcome.state)]
    if outcome.wait_status:
        sections.append(f"[RESULT] wait={outcome.wait_status}")
    effect = ""
    if outcome.steps or outcome.total_steps:
        n = max(outcome.total_steps, len(outcome.steps))
        ok = sum(s.status == "ok" for s in outcome.steps)
        complete = str(outcome.batch_complete).lower()
        result = f"[RESULT] batch_complete={complete} ok={ok}/{n} unreported={n - len(outcome.steps)}"
        effect = _effect(outcome)
        if effect:
            result += f" effect={effect}"
        if outcome.stop_reason:
            result += f" stop={outcome.stop_reason}"
        if outcome.checks:
            result += " checks=" + ",".join(outcome.checks)
        if outcome.state.refresh:
            sections.append("[SAMPLE] " + _one(outcome.state.refresh, 70))
        sections.append(result)
        items = [
            f"{s.index}/{n} {s.status} {s.op}"
            + (f" {_one(s.target, 64)}" if s.target else "")
            + (f" [{_one(s.error_code, 20)}]" if s.error_code else "")
            + (f"({_one(s.detail, 140)})" if s.detail else "")
            for s in outcome.steps
        ]
        stop = f" [stopped:{outcome.stop_reason}]" if outcome.stop_reason else ""
        sections.append("[STEPS] " + " | ".join(items) + stop)
    if hint := _recovery(outcome, effect):
        sections.append("[RECOVERY] " + hint)
    if screenshot:
        sections.append(screenshot)
    if outcome.capture_takeover:
        sections.append("[WARNING] human_takeover during capture.")
    if outcome.capture_warning and not outcome.capture_takeover:
        sections.append(f"[WARNING] {_one(outcome.capture_warning, 200)}")
    if outcome.cleanup_warning:
        sections.append(f"[WARNING] {_one(outcome.cleanup_warning, 300)}")
    if outcome.warning:
        sections.append(f"[WARNING] {_one(outcome.warning, 200)}")
    prefix = "\n".join(sections)
    if screenshot and not outcome.state.elements:
        return prefix
    return _fit(
        lambda chars: f"{prefix}\n{render_view_section(outcome.state, max_chars=chars)}",
        max_view_chars,
        max_tokens,
        floor=120,
    )


def render_clipboard_outcome(outcome: p.ClipboardOutcome, max_tokens: int) -> str:
    warn = f"\n[WARNING] {_one(outcome.cleanup_warning, 300)}" if outcome.cleanup_warning else ""
    if outcome.action == "write":
        return f"[CLIPBOARD] action=write chars={len(outcome.text)}{warn}"
    clean = sanitize_text(outcome.text, redact_secrets=True)
    base_hdr = f"[CLIPBOARD] action=read chars={len(clean)}"
    trunc_hdr = f"{base_hdr} [truncated]"
    hdr = trunc_hdr if outcome.truncated else base_hdr
    if not clean:
        return f"{hdr}{warn}\n(empty)"
    prefix = f"{hdr}{warn}"
    trunc_prefix = f"{trunc_hdr}{warn}"

    def _render_clip(chars: int) -> str:
        budget = chars - len(prefix) - 1
        if not outcome.truncated and budget >= len(clean):
            return f"{prefix}\n{clean}"
        t_budget = chars - len(trunc_prefix) - 1
        if t_budget <= 0:
            return trunc_prefix if warn else _clip(trunc_hdr, chars)
        return f"{trunc_prefix}\n{_clip(clean, t_budget)}"

    return _fit(_render_clip, 4000, max_tokens, floor=len(trunc_prefix) if warn else 64)


def render_timing(text: str, operation_ms: int, elapsed_ms: int, wall_time: str) -> str:
    return f"{text}\n[TIME] tool_ms={operation_ms} since_first_computer_call_ms={elapsed_ms} local={wall_time}"


def render_turn_context(state: p.DesktopState | None) -> str | None:
    if state is None:
        return None
    return (
        f"{render_state_header(state)}\n"
        "Batch current [VIEW] refs with view_id. For raw keyboard input use one step per fresh frame_id.\n"
        "On human_takeover end the turn. On denied focus ask the user to activate the target. Never use a shell to force input.\n"
        "Only request mode='screenshot'/'both' when inline images or view_image are available (never read_file on PNG); otherwise use mode='ui_tree'.\n"
        "After a timeout or cancellation, observe current state before retrying because earlier desktop input is not rolled back.\n"
        "For web pages inside a browser, prefer browser_* tools instead of desktop coordinates."
    )
