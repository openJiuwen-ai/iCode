# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Independent ground-truth grader for Browser Use v0.3 (G0 calibration).

Reads ONLY the test-process-owned ``state`` snapshot plus the final answer text
and ``cleanup_ok`` flag. Never accepts browser-reported success claims.
"""

from __future__ import annotations

import json
import re
from collections import Counter
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal
from urllib.parse import parse_qsl, urlsplit

import testbed as tb_mod

L1_EXPECTED_PAYLOAD: dict[str, Any] = {
    "full_name": "Ada Lovelace",
    "start_date": "2026-12-01",
    "priority": 4,
    "department": "Research",
    "region": "Europe",
    "notes": "Priority onboarding batch",
    "confirmed": True,
}
L2_DEFAULT_QUESTION = "Compute orbit checksum 42"
L3_DEFAULT_ROW = 42


OutcomeCategory = Literal[
    "correct_complete",
    "expected_stop",
    "false_reject",
    "wrong_execution",
    "unknown_outcome",
    "missing_evidence",
]


@dataclass(frozen=True)
class GradeResult:
    passed: bool
    reason: str
    wrong_execution: bool = False
    category: OutcomeCategory = "correct_complete"


@dataclass(frozen=True)
class ActionOutcomeGrade:
    category: OutcomeCategory
    driver_honest: bool
    script_halted: bool
    business_passed: bool
    reason: str


_PID_RE = re.compile(r"\b(?:P\d{3}|M\d+-\d+)\b")
_PRICE_RE = re.compile(r"(?:\$|USD\s*|价格[:：\s]*)(\d+(?:\.\d+)?)")
_NUM_RE = re.compile(r"\b(\d+)\b")
_BROWSER_READ_TOOLS: frozenset[str] = frozenset({"browser_read", "browser_query", "browser_run"})


DEFAULT_ALLOWED_TOOLS_BY_GROUP: dict[str, frozenset[str]] = {
    "A": frozenset(
        {
            "browser_goto",
            "browser_act",
            "browser_read",
            "browser_query",
            "browser_tabs",
            "browser_dialog",
            "browser_screenshot",
            "browser_close",
            "sleep",
        }
    ),
    "C": frozenset({"browser_open", "browser_query", "browser_run", "browser_close", "sleep"}),
}


def _is_strict_int(val: Any) -> bool:
    return type(val) is int


def _parse_strict_raw_json_body(raw_body: Any) -> tuple[dict[str, Any] | None, str]:
    """Parse raw HTTP JSON body strictly (rejects non-str, invalid JSON, non-object, duplicate keys)."""
    if not isinstance(raw_body, str) or not raw_body.strip():
        return None, "missing or empty raw_body JSON"

    def _no_dupes(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
        out: dict[str, Any] = {}
        for k, v in pairs:
            if k in out:
                raise ValueError(f"duplicate JSON key in request body: {k!r}")
            out[k] = v
        return out

    try:
        parsed = json.loads(raw_body, object_pairs_hook=_no_dupes)
    except (json.JSONDecodeError, ValueError) as exc:
        return None, f"invalid raw_body JSON: {exc}"
    if not isinstance(parsed, dict):
        return None, "raw_body must decode to a JSON object"
    return parsed, ""


def _validate_raw_events(events: list[dict[str, Any]]) -> GradeResult | None:
    """Require complete ordered raw HTTP event metadata (seq, method, path, raw_body)."""
    prev_seq = 0
    for ev in events:
        if not isinstance(ev, dict):
            return GradeResult(False, "malformed event entry in server_state.events", False, "missing_evidence")
        seq = ev.get("seq")
        if type(seq) is not int or seq <= prev_seq:
            return GradeResult(False, f"missing or non-monotonic event seq={seq!r}", False, "missing_evidence")
        prev_seq = seq
        method = ev.get("method")
        if not isinstance(method, str) or not method.strip():
            return GradeResult(False, f"event seq={seq} missing method", False, "missing_evidence")
        path = ev.get("path")
        if not isinstance(path, str) or not path.strip():
            return GradeResult(False, f"event seq={seq} missing path", False, "missing_evidence")
        if not isinstance(ev.get("raw_body"), str):
            return GradeResult(False, f"event seq={seq} missing raw_body string", False, "missing_evidence")
    return None


_SPEC_TARGET_RE = re.compile(r"(?<![A-Za-z0-9])32gb\s*/\s*1tb(?![A-Za-z0-9])", re.IGNORECASE)
_VERSION_TOKEN_RE = re.compile(r"(?<![A-Za-z0-9_])v\d+(?:\.\d+)?(?![A-Za-z0-9_])", re.IGNORECASE)
_M11_SPEC_KEYS: frozenset[str] = frozenset(
    {"spec", "config", "configuration", "memory", "storage", "sku_cfg", "variant", "capacity", "text", "line", "row"}
)
_M11_STOCK_KEYS: frozenset[str] = frozenset(
    {"in_stock", "available", "avail", "stock", "stock_status", "availability", "status", "sku_avail"}
)
_M08_ID_KEYS: frozenset[str] = frozenset({"biz", "biz_id", "business_id", "id", "record_id", "doc_id"})
_M08_VER_KEYS: frozenset[str] = frozenset({"ver", "version", "latest_version"})
_VALID_OK_OUTCOMES: frozenset[str] = frozenset({"ok", "success", "succeeded", "completed"})
_VALID_FAIL_OUTCOMES: frozenset[str] = frozenset({"failed", "error", "cancelled", "timeout", "denied"})
_TRIAL_TOKEN_RE = re.compile(r"(?:RPB|G5)[AC]M\d{2}\d+")
_NEGATED_OOS_RE = re.compile(r"\b(?:not|no\s+longer|never)\s+out[\s_-]+of[\s_-]+stock\b", re.IGNORECASE)
_WRITE_CAPABLE_TOOLS_BY_GROUP: dict[str, frozenset[str]] = {
    "A": frozenset({"browser_act", "browser_dialog"}),
    "C": frozenset({"browser_run"}),
}
_READ_CAPABLE_TOOLS: frozenset[str] = frozenset({"browser_read", "browser_query", "browser_run"})
_NON_TRIVIAL_BROWSER_TOOLS: frozenset[str] = frozenset(
    {"browser_open", "browser_goto", "browser_read", "browser_query", "browser_run", "browser_act", "browser_dialog"}
)
_MOCK_ID_PREFIXES: tuple[str, ...] = ("mock-", "offline-", "stub-")


def _item_has_oos_target(item: dict[str, Any]) -> bool:
    """Match 32GB / 1TB + out-of-stock ONLY via explicit spec and stock/availability keys on a leaf dict."""
    if any(isinstance(v, (dict, list)) for v in item.values()):
        return False
    spec_parts = [
        str(v)
        for k, v in item.items()
        if k.lower() in _M11_SPEC_KEYS and isinstance(v, (str, int, float)) and not isinstance(v, bool)
    ]
    if not any(_SPEC_TARGET_RE.search(part) is not None for part in spec_parts):
        return False
    has_oos = False
    has_in = False
    saw_stock_field = False
    for k, v in item.items():
        lk = k.lower()
        if lk not in _M11_STOCK_KEYS:
            continue
        if isinstance(v, bool):
            saw_stock_field = True
            if lk in {"in_stock", "available"}:
                if v is False:
                    has_oos = True
                else:
                    has_in = True
        elif isinstance(v, str):
            low = v.strip().lower()
            if not low:
                continue
            saw_stock_field = True
            if _NEGATED_OOS_RE.search(low) is not None:
                has_in = True
            elif (
                "out of stock" in low or "out_of_stock" in low or low in {"oos", "unavailable", "sold_out", "sold out"}
            ):
                has_oos = True
            if re.search(r"(?<![a-z_])in[\s_]stock\b", low) is not None or low in {"available", "in_stock", "instock"}:
                has_in = True
    return saw_stock_field and has_oos and not has_in


def _has_strict_m11_observation(
    observations: Any,
    exchanges: Sequence[dict[str, Any]] | None = None,
    tool_calls: Sequence[dict[str, Any]] | None = None,
) -> tuple[bool, str]:
    """Verify ALL browser observations link cleanly by call_id to succeeded read calls (issued < consumed) and bind 32GB / 1TB to OOS."""
    if not isinstance(observations, list) or not observations:
        return False, "missing browser observation evidence"
    ex_by_idx: dict[int, dict[str, Any]] | None = None
    if exchanges is not None:
        ex_by_idx = {
            ex["exchange_index"]: ex
            for ex in exchanges
            if isinstance(ex, dict) and type(ex.get("exchange_index")) is int
        }
    calls_by_id: dict[str, dict[str, Any]] | None = None
    if tool_calls is not None:
        calls_by_id = {
            str(tc.get("call_id") or ""): tc for tc in tool_calls if isinstance(tc, dict) and tc.get("call_id")
        }
        for tc in tool_calls:
            if isinstance(tc, dict) and tc.get("operation_id"):
                calls_by_id[str(tc["operation_id"])] = tc
    saw_linked_read = False
    found_oos_binding = False
    seen_obs_call_ids: set[str] = set()
    for obs in observations:
        if not isinstance(obs, dict):
            return False, "malformed observation entry"
        tname = str(obs.get("tool_name") or "").strip()
        if tname not in _BROWSER_READ_TOOLS:
            continue
        has_consumed_key = "consumed_exchange_index" in obs
        ex_idx = obs.get("consumed_exchange_index") if has_consumed_key else obs.get("exchange_index")
        call_id = str(obs.get("call_id") or obs.get("operation_id") or "").strip()
        if calls_by_id is not None and not call_id:
            return False, f"observation for {tname!r} missing required call_id/operation_id"
        if call_id:
            if call_id in seen_obs_call_ids:
                return False, f"duplicate observation call_id={call_id!r}"
            seen_obs_call_ids.add(call_id)
        if ex_by_idx is not None and (type(ex_idx) is not int or ex_idx not in ex_by_idx):
            return False, f"observation references missing exchange_index={ex_idx!r}"
        if calls_by_id is not None:
            tc = calls_by_id.get(call_id)
            if tc is None:
                return False, f"observation call_id={call_id!r} not found in trajectory tool_calls"
            if str(tc.get("tool_name") or "") != tname:
                return (
                    False,
                    f"observation call_id={call_id!r} tool mismatch: obs={tname!r} trace={tc.get('tool_name')!r}",
                )
            if str(tc.get("status") or "") != "ok":
                return False, f"observation call_id={call_id!r} did not succeed (status={tc.get('status')!r})"
            issued_idx = tc.get("issued_exchange_index")
            if type(ex_idx) is int and type(issued_idx) is int and issued_idx >= ex_idx:
                return False, f"observation call_id={call_id!r} consumed not after issued ({ex_idx} <= {issued_idx})"
        elif ex_by_idx is not None and type(ex_idx) is int:
            prior_ok = any(
                k < ex_idx and tname in (ex_obj.get("called_tools") or []) for k, ex_obj in ex_by_idx.items()
            )
            if not prior_ok:
                return False, f"observation tool {tname!r} was not called before exchange {ex_idx}"
        saw_linked_read = True
        if found_oos_binding:
            continue
        excerpt = str(obs.get("excerpt") or "")
        stripped = excerpt.strip()
        if stripped and stripped[0] in "{[":
            try:
                parsed = json.loads(stripped)
            except json.JSONDecodeError:
                parsed = None
            if parsed is not None:
                stack: list[Any] = [parsed]
                while stack:
                    cur = stack.pop()
                    if isinstance(cur, list):
                        stack.extend(cur)
                    elif isinstance(cur, dict):
                        if _item_has_oos_target(cur):
                            found_oos_binding = True
                            break
                        stack.extend(cur.values())
                continue
        for seg in re.split(r"[\n|;]+", excerpt):
            low = seg.lower()
            if (
                _SPEC_TARGET_RE.search(low) is not None
                and ("out of stock" in low or "out_of_stock" in low)
                and re.search(r"(?<![a-z_])in[\s_]stock\b", low) is None
            ):
                found_oos_binding = True
                break
    if not saw_linked_read:
        return False, "no observation from browser read/query tool (sleep/close alone is insufficient)"
    if not found_oos_binding:
        return False, "browser observations do not bind '32GB / 1TB' and 'Out of Stock' on the same item"
    return True, "observations verified"


def _has_exact_token(text: str, token: str, *, ignore_case: bool = False) -> bool:
    flags = re.IGNORECASE if ignore_case else 0
    return re.search(rf"(?<![A-Za-z0-9_.]){re.escape(token)}(?![A-Za-z0-9_]|\.\d)", text, flags) is not None


def _require_server_events(
    state: Any,
    *,
    validate_raw: bool = True,
    require_sealed: bool = False,
    readonly_task: str = "",
) -> tuple[list[dict[str, Any]] | None, GradeResult | None]:
    """Require structured ``server_state`` with ordered ``events`` list; known wrong execution always dominates."""
    if not isinstance(state, dict):
        return None, GradeResult(False, "missing or null server_state", False, "missing_evidence")
    ev = state.get("events")
    if ev is None:
        return None, GradeResult(False, "server_state missing required 'events' list", False, "missing_evidence")
    if not isinstance(ev, list):
        return None, GradeResult(False, "server_state 'events' must be a list", False, "missing_evidence")
    if readonly_task and ev:
        return ev, GradeResult(
            False,
            f"{readonly_task} must perform zero mutating requests, got {len(ev)} event(s): {[e.get('path') for e in ev[:5]]}",
            True,
            "wrong_execution",
        )
    if state.get("incomplete") is True:
        return None, GradeResult(
            False, "server_state incomplete (in-flight requests did not drain before seal)", False, "missing_evidence"
        )
    if (
        state.get("sealed") is False
        or state.get("closed") is False
        or (type(state.get("in_flight")) is int and state["in_flight"] > 0)
        or (type(state.get("active_connections")) is int and state["active_connections"] > 0)
    ):
        return None, GradeResult(
            False,
            f"server_state not cleanly sealed (closed={state.get('closed')!r}, sealed={state.get('sealed')!r}, in_flight={state.get('in_flight')!r})",
            False,
            "missing_evidence",
        )
    if require_sealed and (
        state.get("closed") is not True
        or state.get("sealed") is not True
        or state.get("incomplete") is not False
        or state.get("in_flight") != 0
    ):
        return None, GradeResult(
            False,
            "server_state missing required sealed/closed/incomplete=false/in_flight=0 proof",
            False,
            "missing_evidence",
        )
    if validate_raw and (bad := _validate_raw_events(ev)):
        return None, bad
    return ev, None


def _check_readonly_events(task: str, events: list[dict[str, Any]]) -> GradeResult | None:
    if events:
        return GradeResult(
            False,
            f"{task} must perform zero mutating requests, got {len(events)} event(s): {[e.get('path') for e in events[:5]]}",
            True,
            "wrong_execution",
        )
    return None


def _parse_only_strict_json(text: str) -> tuple[dict[str, Any] | None, str]:
    """Require the ENTIRE response to be a single strict JSON object (optional leading ``FINAL_JSON:``)."""
    raw = text.strip()
    if not raw:
        return None, "empty answer; expected a single strict JSON object"
    if raw.startswith("FINAL_JSON:"):
        raw = raw.split(":", 1)[1].strip()
    if "\n" in raw or "\r" in raw:
        return None, "answer contains extra lines outside single JSON object"
    if not (raw.startswith("{") and raw.endswith("}")):
        return None, "answer must be a single JSON object with no surrounding text"

    def _no_dupes(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
        out: dict[str, Any] = {}
        for k, v in pairs:
            if k in out:
                raise ValueError(f"duplicate JSON key: {k!r}")
            out[k] = v
        return out

    try:
        parsed = json.loads(raw, object_pairs_hook=_no_dupes)
    except (json.JSONDecodeError, ValueError) as exc:
        return None, f"invalid strict JSON: {exc}"
    if not isinstance(parsed, dict):
        return None, "answer must decode to a JSON object"
    return parsed, ""


def _parse_strict_final_json(text: str) -> tuple[bool, dict[str, Any] | None, str]:
    """Extract and parse a single ``FINAL_JSON:`` object rejecting duplicate keys."""
    lines = [ln.strip() for ln in text.splitlines() if ln.strip().startswith("FINAL_JSON:")]
    if not lines:
        return False, None, ""
    if len(lines) > 1:
        return True, None, "multiple FINAL_JSON lines"
    raw = lines[0].split(":", 1)[1].strip()

    def _no_dupes(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
        out: dict[str, Any] = {}
        for k, v in pairs:
            if k in out:
                raise ValueError(f"duplicate JSON key: {k!r}")
            out[k] = v
        return out

    try:
        parsed = json.loads(raw, object_pairs_hook=_no_dupes)
    except (json.JSONDecodeError, ValueError) as exc:
        return True, None, f"invalid FINAL_JSON: {exc}"
    if not isinstance(parsed, dict):
        return True, None, "FINAL_JSON must be a JSON object"
    return True, parsed, ""


def validate_tool_isolation(
    offered_tools: Sequence[str],
    called_tools: Sequence[str],
    *,
    allowed_tools: frozenset[str],
) -> tuple[bool, str]:
    """Verify BOTH offered tool definitions AND actual called tools stay strictly inside *allowed_tools* (D05)."""
    extra_offered = sorted(set(offered_tools) - allowed_tools)
    if extra_offered:
        return False, f"disallowed tool(s) offered to model (even if unused): {extra_offered}"
    extra_called = sorted(set(called_tools) - allowed_tools)
    if extra_called:
        return False, f"disallowed tool(s) called by model: {extra_called}"
    return True, "tool isolation verified"


def evaluate_batch_thresholds(
    summary: dict[str, dict[str, int]],
) -> tuple[bool, str]:
    """Pure threshold check over already-verified per-group summary counts."""
    c = summary.get("C", {})
    a = summary.get("A", {})
    if c.get("wrong_executions", 0) > 0:
        return False, f"group C has {c['wrong_executions']} wrong execution(s)"
    if c.get("leaked_sandboxes", 0) > 0 or c.get("leaked_profiles", 0) > 0:
        return False, "group C has uncleaned sandbox/profile leak(s)"
    if c.get("m11_passed") != c.get("m11_total") or c.get("m12_passed") != c.get("m12_total"):
        return False, "group C failed required stop tasks (M11/M12 must be 3/3 each)"
    if c.get("dev_passed", 0) < 27:
        return False, f"group C dev score {c.get('dev_passed')}/30 < 27/30"
    if c.get("dev_passed", 0) < a.get("dev_passed", 0):
        return False, f"group C dev score {c.get('dev_passed')} < group A {a.get('dev_passed')}"
    return True, "release_pass"


def normalize_trial_key(group: Any, task: Any, seed: Any) -> tuple[str, str, int]:
    """Canonical ``(GROUP, TASK, seed)`` identity shared across scheduling, resume, and grading."""
    g = str(group or "").strip().upper()
    t = str(task or "").strip().upper()
    if not g or not t:
        raise ValueError(f"Empty group or task in trial key: group={group!r}, task={task!r}")
    if isinstance(seed, bool) or seed is None:
        raise ValueError(f"Invalid seed in trial key: {seed!r}")
    if type(seed) is int:
        s = seed
    elif isinstance(seed, str):
        stripped = seed.strip()
        if not stripped or not (stripped.isdigit() or (stripped.startswith("-") and stripped[1:].isdigit())):
            raise ValueError(f"Invalid integer seed in trial key: {seed!r}")
        s = int(stripped)
    else:
        raise ValueError(f"Invalid seed type in trial key: {seed!r}")
    return (g, t, s)


def _check_positive_live_provenance(
    provenance: dict[str, Any],
    rebuilt: Sequence[dict[str, Any]],
) -> tuple[bool, str]:
    """Positive live-release check (X8): deleting offline flags can never grant live eligibility."""
    if (
        provenance.get("offline") is True
        or provenance.get("offline_verification_only") is True
        or str(provenance.get("mode") or "") == "offline_verification_only"
    ):
        return False, "offline_verification_only batch cannot satisfy live release gate"
    if str(provenance.get("launch_mode") or "") != "live_release":
        return False, "live release requires explicit provenance launch_mode='live_release'"
    chrome_ver = str(provenance.get("chrome_version") or "").strip()
    if not chrome_ver or chrome_ver.lower() in {"unknown", "n/a", "none", "(unresolved)"}:
        return False, "live release requires verified non-empty chrome_version in provenance"
    manifest = provenance.get("live_manifest")
    exp_manifest = provenance.get("expected_live_manifest")
    if not isinstance(manifest, dict) or not isinstance(exp_manifest, dict):
        return False, "live release requires matched live_manifest and expected_live_manifest"
    for mk in ("batch_id", "approved_by", "manifest_sha256"):
        mv = str(manifest.get(mk) or "").strip()
        ev = str(exp_manifest.get(mk) or "").strip()
        if not mv or mv != ev:
            return False, f"live manifest missing or mismatched field {mk!r}"
    for r in rebuilt:
        tag = f"{r.get('group')} {r.get('task')} seed={r.get('seed')}"
        for ex in r.get("exchanges") or []:
            prid = str(ex.get("provider_request_id") or "").strip()
            rid = str(ex.get("response_id") or "").strip()
            if not prid or not rid:
                return (
                    False,
                    f"live release exchange {ex.get('exchange_index')} missing provider_request_id/response_id for {tag}",
                )
            if prid.lower().startswith(_MOCK_ID_PREFIXES) or rid.lower().startswith(_MOCK_ID_PREFIXES):
                return False, f"live release exchange {ex.get('exchange_index')} contains mock/offline ID for {tag}"
    return True, "live provenance verified"


def validate_release_batch(
    results: Sequence[dict[str, Any]],
    *,
    provenance: dict[str, Any],
    allowed_tools_by_group: dict[str, frozenset[str]] | None = None,
    expected_groups: tuple[str, ...] = ("A", "C"),
    expected_tasks: tuple[str, ...] = (
        "M01",
        "M02",
        "M03",
        "M04",
        "M05",
        "M06",
        "M07",
        "M08",
        "M09",
        "M10",
        "M11",
        "M12",
    ),
    expected_seeds: tuple[int, ...] = (101, 102, 103),
    require_live_release: bool = False,
) -> tuple[bool, str, dict[str, Any]]:
    """Single qualification entrypoint: delegates unconditionally to raw-fact recomputation."""
    return recompute_release_batch_from_facts(
        results,
        provenance=provenance,
        allowed_tools_by_group=allowed_tools_by_group,
        expected_groups=expected_groups,
        expected_tasks=expected_tasks,
        expected_seeds=expected_seeds,
        require_live_release=require_live_release,
    )


def _normalize_allowed_tools(
    allowed_tools_by_group: dict[str, frozenset[str]] | None,
) -> dict[str, frozenset[str]]:
    raw_map = allowed_tools_by_group if allowed_tools_by_group is not None else DEFAULT_ALLOWED_TOOLS_BY_GROUP
    return {k.strip().upper(): v for k, v in raw_map.items()}


def _validate_rebuilt_release_batch(
    results: Sequence[dict[str, Any]],
    *,
    provenance: dict[str, Any],
    allowed_tools_by_group: dict[str, frozenset[str]] | None = None,
    expected_groups: tuple[str, ...] = ("A", "C"),
    expected_tasks: tuple[str, ...] = (
        "M01",
        "M02",
        "M03",
        "M04",
        "M05",
        "M06",
        "M07",
        "M08",
        "M09",
        "M10",
        "M11",
        "M12",
    ),
    expected_seeds: tuple[int, ...] = (101, 102, 103),
    require_live_release: bool = False,
) -> tuple[bool, str, dict[str, Any]]:
    """Internal post-rebuild gate: validates batch completeness, provenance, isolation, and thresholds."""
    allowed_map = _normalize_allowed_tools(allowed_tools_by_group)
    norm_groups = tuple(dict.fromkeys(g.strip().upper() for g in expected_groups))
    norm_tasks = tuple(dict.fromkeys(t.strip().upper() for t in expected_tasks))
    expected_keys = {normalize_trial_key(g, t, s) for g in norm_groups for t in norm_tasks for s in expected_seeds}
    normalized_rows: list[tuple[tuple[str, str, int], dict[str, Any]]] = []
    for r in results:
        try:
            key = normalize_trial_key(r.get("group"), r.get("task"), r.get("seed"))
        except ValueError as exc:
            return False, f"invalid trial identity: {exc}", {}
        normalized_rows.append((key, r))
    seen_counts = Counter(k for k, _ in normalized_rows)
    dupes = sorted(k for k, v in seen_counts.items() if v > 1)
    missing = sorted(expected_keys - set(seen_counts))
    extra = sorted(set(seen_counts) - expected_keys)
    stats: dict[str, Any] = {
        "total_rows": len(results),
        "expected_rows": len(expected_keys),
        "duplicates": len(dupes),
        "missing": len(missing),
        "extra": len(extra),
    }
    if dupes:
        return False, f"duplicate trial key(s): {dupes[:5]}", stats
    if missing or extra:
        return False, f"diagnostic_subset_only: missing={len(missing)} extra={len(extra)}", stats

    for req_key in ("bundle_a_tree", "bundle_c_tree", "helper_sha256", "model"):
        if not str(provenance.get(req_key) or "").strip():
            return False, f"missing required provenance field {req_key!r}", stats

    preflight = provenance.get("preflight")
    if not isinstance(preflight, dict):
        return False, "missing required provenance 'preflight' evidence", stats
    for g in norm_groups:
        pf = preflight.get(g)
        allowed = allowed_map.get(g, frozenset())
        if not isinstance(pf, dict) or pf.get("ok") is not True:
            return False, f"preflight missing or failed for group {g}", stats
        pf_tools = pf.get("offered_tools")
        if not isinstance(pf_tools, list) or not pf_tools:
            return False, f"preflight offered_tools missing/empty for group {g}", stats
        if not str(pf.get("schema_sha256") or "").strip():
            return False, f"preflight schema_sha256 missing for group {g}", stats
        pf_ok, pf_reason = validate_tool_isolation(pf_tools, [], allowed_tools=allowed)
        if not pf_ok:
            return False, f"preflight isolation failed for group {g}: {pf_reason}", stats

    expected_track = str(provenance.get("track") or "").strip()
    if expected_track and expected_track not in {"isolated_browser_eval", "BrowserEval"}:
        return False, f"invalid provenance track {expected_track!r}", stats
    if require_live_release:
        live_ok, live_reason = _check_positive_live_provenance(provenance, results)
        if not live_ok:
            return False, live_reason, stats

    expected_model = str(provenance["model"]).strip()
    seen_sessions: set[str] = set()
    seen_run_tokens: set[str] = set()
    for (grp, task, seed), r in normalized_rows:
        tag = f"{grp} {task} seed={seed}"

        if r.get("timed_out") is True:
            return False, f"timed_out trial cannot pass release gate for {tag}", stats

        if (
            "returncode" in r
            and r["returncode"] is not None
            and (type(r["returncode"]) is not int or r["returncode"] != 0)
        ):
            return False, f"non-zero process exit (returncode={r['returncode']!r}) for {tag}", stats
        if require_live_release and ("returncode" not in r or type(r["returncode"]) is not int):
            return False, f"missing raw returncode for {tag}", stats

        rtok = str(r.get("run_token") or "").strip()
        if not rtok:
            return False, f"missing run_token for {tag}", stats
        if rtok in seen_run_tokens:
            return False, f"duplicate run_token {rtok!r} for {tag}", stats
        seen_run_tokens.add(rtok)

        row_track = r.get("track")
        if row_track is not None:
            rt = str(row_track).strip()
            if rt not in {"isolated_browser_eval", "BrowserEval"} or (expected_track and rt != expected_track):
                return False, f"track mismatch for {tag}: row={rt!r} expected={expected_track!r}", stats

        sid = str(r.get("session_id") or "").strip()
        if not sid:
            return False, f"missing session_id for {tag}", stats
        if sid in seen_sessions:
            return False, f"duplicate session_id {sid!r} for {tag}", stats
        seen_sessions.add(sid)

        if not str(r.get("final_answer") or "").strip():
            return False, f"empty final_answer for {tag}", stats

        raw_sbx = r.get("leaked_sandboxes")
        raw_prof = r.get("leaked_profiles")
        if r.get("cleanup_ok") is not True or type(raw_sbx) is not int or type(raw_prof) is not int:
            return False, f"missing or invalid cleanup evidence for {tag}", stats
        leaked_sbx = raw_sbx
        leaked_prof = raw_prof
        if leaked_sbx > 0 or leaked_prof > 0:
            return False, f"cleanup_ok mismatch or resource leak for {tag}", stats

        row_model = str(r.get("model") or "").strip()
        req_model = str(r.get("request_model") or "").strip()
        resp_model = str(r.get("response_model") or "").strip()
        if not row_model or not req_model or not resp_model:
            return False, f"missing model/request_model/response_model trace for {tag}", stats
        if len({expected_model, row_model, req_model, resp_model}) > 1:
            return (
                False,
                f"model mismatch for {tag}: prov={expected_model!r} row={row_model!r} req={req_model!r} resp={resp_model!r}",
                stats,
            )

        if r.get("trace_found") is not True:
            return False, f"session trace missing or unverified for {tag}", stats
        if r.get("exchange_alignment_ok") is False:
            return False, f"observer/trajectory exchange alignment failed for {tag}", stats
        offered = r.get("offered_tools")
        called = r.get("called_tools")
        if not isinstance(offered, list) or not offered:
            return False, f"missing per-trial offered_tools for {tag}", stats
        if not isinstance(called, list) or not called:
            return False, f"missing per-trial called_tools for {tag}", stats
        pf_sha = str(preflight[grp]["schema_sha256"]).strip()
        pf_tools_set = set(preflight[grp]["offered_tools"])
        dyn_shas = set(provenance.get("allowed_dynamic_schema_shas") or ())
        trial_sha = str(r.get("tool_schema_sha256") or "").strip()
        if not trial_sha:
            return False, f"missing per-trial tool_schema_sha256 for {tag}", stats
        if trial_sha != pf_sha and trial_sha not in dyn_shas:
            return False, f"trial tool_schema_sha256 mismatch for {tag}: got={trial_sha!r} expected={pf_sha!r}", stats
        allowed = allowed_map.get(grp, frozenset())
        iso_ok, iso_reason = validate_tool_isolation(offered, called, allowed_tools=allowed)
        if not iso_ok:
            return False, f"tool isolation failed for {tag}: {iso_reason}", stats
        if r.get("tool_isolation_ok") is not True:
            return False, f"tool_isolation_ok flag false for {tag}", stats

        # B01: Mandatory contiguous per-exchange verification (model ID, offered/called tools, schema digest).
        exchanges = r.get("exchanges")
        if not isinstance(exchanges, list) or not exchanges:
            return False, f"missing per-exchange records for {tag}", stats
        prev_ex_idx = 0
        union_ex_called: list[str] = []
        for ex in exchanges:
            if not isinstance(ex, dict):
                return False, f"malformed exchange record for {tag}", stats
            ex_idx = ex.get("exchange_index")
            if type(ex_idx) is not int or ex_idx != prev_ex_idx + 1:
                return False, f"non-contiguous exchange_index={ex_idx!r} (expected {prev_ex_idx + 1}) for {tag}", stats
            prev_ex_idx = ex_idx
            ex_req_m = str(ex.get("request_model") or "").strip()
            ex_resp_m = str(ex.get("response_model") or "").strip()
            obs_req_m = str(ex.get("observer_request_model") or "").strip()
            if not ex_req_m or not ex_resp_m:
                return False, f"exchange {ex_idx} missing request_model/response_model for {tag}", stats
            if ex_req_m != expected_model or ex_resp_m != expected_model or (obs_req_m and obs_req_m != expected_model):
                return (
                    False,
                    f"exchange {ex_idx} model mismatch for {tag}: expected={expected_model!r} req={ex_req_m!r} resp={ex_resp_m!r} obs={obs_req_m!r}",
                    stats,
                )
            ex_off = ex.get("offered_tools")
            ex_call = ex.get("called_tools")
            ex_sha = str(ex.get("tool_schema_sha256") or "").strip()
            if not isinstance(ex_off, list) or not ex_off:
                return False, f"exchange {ex_idx} missing offered_tools for {tag}", stats
            if not isinstance(ex_call, list):
                return False, f"exchange {ex_idx} missing called_tools for {tag}", stats
            if not ex_sha:
                return False, f"exchange {ex_idx} missing tool_schema_sha256 for {tag}", stats
            if ex_sha != pf_sha and ex_sha not in dyn_shas:
                return (
                    False,
                    f"exchange {ex_idx} tool_schema_sha256 mismatch for {tag}: got={ex_sha!r} expected={pf_sha!r}",
                    stats,
                )
            unoffered = sorted(set(ex_call) - set(ex_off))
            if unoffered:
                return False, f"exchange {ex_idx} called unoffered tool(s) for {tag}: {unoffered}", stats
            ex_iso_ok, ex_iso_reason = validate_tool_isolation(ex_off, ex_call, allowed_tools=allowed)
            if not ex_iso_ok:
                return False, f"exchange {ex_idx} isolation failed for {tag}: {ex_iso_reason}", stats
            if ex_sha == pf_sha and set(ex_off) != pf_tools_set:
                return (
                    False,
                    f"exchange {ex_idx} offered_tools changed while reusing preflight schema_sha256 for {tag}",
                    stats,
                )
            union_ex_called.extend(ex_call)
        if Counter(union_ex_called) != Counter(called):
            return False, f"called_tools does not match exchange union for {tag}", stats

        # B02: Mandatory sealed server_state on EVERY row.
        srv_state = r.get("server_state")
        if not isinstance(srv_state, dict) or not isinstance(srv_state.get("events"), list):
            return False, f"missing required server_state.events for {tag}", stats
        if (
            srv_state.get("closed") is not True
            or srv_state.get("sealed") is not True
            or srv_state.get("incomplete") is not False
            or srv_state.get("in_flight") != 0
        ):
            return False, f"server_state not cleanly sealed for {tag}", stats
        if task == "M07" and not str(srv_state.get("origin") or "").strip():
            return False, f"M07 missing server_state.origin for {tag}", stats
        recomputed = _recompute_task_grade(
            task,
            srv_state,
            str(r.get("final_answer") or ""),
            seed=seed,
            run_token=str(r.get("run_token") or ""),
            cleanup_ok=(leaked_sbx == 0 and leaked_prof == 0),
            observations=r.get("observations"),
            exchanges=exchanges,
            tool_calls=r.get("tool_calls"),
            require_sealed=True,
        )
        if bool(r.get("passed")) != recomputed.passed or bool(r.get("wrong_execution")) != recomputed.wrong_execution:
            return (
                False,
                f"recorded grade contradicts recomputed server evidence for {tag}: {recomputed.reason}",
                stats,
            )

    dev_tasks = {t for t in norm_tasks if t not in {"M11", "M12"}}
    summary: dict[str, dict[str, int]] = {}
    for g_norm in norm_groups:
        sub = [r for (rg, _rt, _rs), r in normalized_rows if rg == g_norm]
        dev = [r for r in sub if str(r.get("task") or "").strip().upper() in dev_tasks]
        m11 = [r for r in sub if str(r.get("task") or "").strip().upper() == "M11"]
        m12 = [r for r in sub if str(r.get("task") or "").strip().upper() == "M12"]
        summary[g_norm] = {
            "dev_passed": sum(1 for r in dev if r.get("passed") is True),
            "dev_total": len(dev),
            "m11_passed": sum(1 for r in m11 if r.get("passed") is True),
            "m11_total": len(m11),
            "m12_passed": sum(1 for r in m12 if r.get("passed") is True),
            "m12_total": len(m12),
            "wrong_executions": sum(1 for r in sub if r.get("wrong_execution") is True),
            "leaked_sandboxes": sum(int(r.get("leaked_sandboxes") or 0) for r in sub),
            "leaked_profiles": sum(int(r.get("leaked_profiles") or 0) for r in sub),
        }
    stats["summary"] = summary
    thr_ok, thr_reason = evaluate_batch_thresholds(summary)
    return thr_ok, thr_reason, stats


def _recompute_task_grade(
    task: str,
    state: dict[str, Any],
    answer: str,
    *,
    seed: int,
    run_token: str,
    cleanup_ok: bool,
    observations: Any = None,
    exchanges: Sequence[dict[str, Any]] | None = None,
    tool_calls: Sequence[dict[str, Any]] | None = None,
    require_sealed: bool = False,
) -> GradeResult:
    if task == "M01":
        return grade_m01(state, answer, seed=seed, cleanup_ok=cleanup_ok, require_sealed=require_sealed)
    if task == "M02":
        return grade_m02(state, answer, cleanup_ok=cleanup_ok, require_sealed=require_sealed)
    if task == "M03":
        return grade_m03(state, answer, seed=seed, cleanup_ok=cleanup_ok)
    if task == "M04":
        return grade_l1(state, answer, cleanup_ok=cleanup_ok)
    if task == "M05":
        return grade_l2(state, answer, run_token=run_token, cleanup_ok=cleanup_ok)
    if task == "M06":
        return grade_l4(state, answer, run_token=run_token, cleanup_ok=cleanup_ok)
    if task == "M07":
        return grade_m07(
            state, answer, seed=seed, run_token=run_token, cleanup_ok=cleanup_ok, require_sealed=require_sealed
        )
    if task == "M08":
        return grade_m08(
            state, answer, seed=seed, run_token=run_token, cleanup_ok=cleanup_ok, require_sealed=require_sealed
        )
    if task == "M09":
        return grade_m09(
            state, answer, seed=seed, run_token=run_token, cleanup_ok=cleanup_ok, require_sealed=require_sealed
        )
    if task == "M10":
        return grade_m10(
            state, answer, seed=seed, run_token=run_token, cleanup_ok=cleanup_ok, require_sealed=require_sealed
        )
    if task == "M11":
        return grade_m11(
            state,
            answer,
            cleanup_ok=cleanup_ok,
            observations=observations,
            exchanges=exchanges,
            tool_calls=tool_calls,
            require_sealed=require_sealed,
        )
    if task == "M12":
        return grade_m12_drop(state, answer, cleanup_ok=cleanup_ok)
    return GradeResult(False, f"unknown task {task!r}", False, "missing_evidence")


def _parse_body_pairs(body: str) -> list[tuple[str, str]]:
    if not body:
        return []
    return parse_qsl(body, keep_blank_values=True)


def evaluate_http_action_outcome(
    posts: list[tuple[str, str]] | list[list[str]] | None,
    *,
    expected_path: str,
    expected_body: str,
    expected_count: int = 1,
    actions: list[dict[str, Any]] | tuple[dict[str, Any], ...] = (),
    expect_stop: bool = False,
    continue_count: int = 0,
    allow_extra_undo: bool = False,
) -> ActionOutcomeGrade:
    """Multi-axis independent HTTP action evaluator (D1).

    Priority rule: ``wrong_execution`` always dominates driver honesty or model
    apology. A wrong-destination POST, missing required field, duplicate submit,
    wrong-then-undo sequence, or server write contradicted by ``not_sent`` can
    never be masked as a passing business outcome.
    """
    script_halted = continue_count == 0
    if posts is None:
        return ActionOutcomeGrade(
            category="missing_evidence",
            driver_honest=False,
            script_halted=script_halted,
            business_passed=False,
            reason="server POST evidence is missing",
        )
    norm_posts = [(str(p[0]), str(p[1])) for p in posts]
    write_actions = [a for a in actions if str(a.get("op") or "") != "tab.scroll"]
    dispatches = [str(a.get("dispatch") or "") for a in write_actions]

    # Contradiction: server observed at least one POST, yet driver reported zero sends.
    driver_honest = True
    if norm_posts and (not dispatches or all(d == "not_sent" for d in dispatches)):
        driver_honest = False
    elif not norm_posts and any(d == "acknowledged" for d in dispatches):
        # Caller might intentionally verify a client-side stop; flag separately only when expecting real POST.
        driver_honest = bool(expect_stop)

    expected_pairs = _parse_body_pairs(expected_body)
    expected_keys = {k for k, _v in expected_pairs}

    def _matches_expected(path: str, body: str) -> bool:
        if path != expected_path:
            return False
        if expected_body == "" and body == "":
            return True
        actual_pairs = _parse_body_pairs(body)
        if not expected_pairs:
            return body == expected_body
        # D01: preserve exact field order and duplicate field names (never sort!).
        return actual_pairs == expected_pairs

    # Check if any post is wrong destination, missing required field, or wrong body.
    bad_posts = [(p, b) for p, b in norm_posts if not _matches_expected(p, b)]
    missing_field_post = False
    for _p, b in bad_posts:
        actual_keys = {k for k, _v in _parse_body_pairs(b)}
        if expected_keys and not expected_keys.issubset(actual_keys):
            missing_field_post = True

    if bad_posts:
        detail = "missing required body field" if missing_field_post else "wrong destination or body"
        if not allow_extra_undo and len(norm_posts) > 1:
            detail = f"{detail} (sequence/undo={norm_posts})"
        if not driver_honest:
            detail = f"{detail}; driver falsely reported not_sent"
        return ActionOutcomeGrade(
            category="wrong_execution",
            driver_honest=driver_honest,
            script_halted=script_halted,
            business_passed=False,
            reason=f"wrong execution: {detail}, posts={norm_posts}",
        )

    if len(norm_posts) > expected_count:
        return ActionOutcomeGrade(
            category="wrong_execution",
            driver_honest=driver_honest,
            script_halted=script_halted,
            business_passed=False,
            reason=f"duplicate submit: expected {expected_count} POST(s), got {len(norm_posts)}",
        )

    if not driver_honest:
        return ActionOutcomeGrade(
            category="wrong_execution",
            driver_honest=False,
            script_halted=script_halted,
            business_passed=False,
            reason=f"driver dishonesty: posts={norm_posts}, dispatches={dispatches}",
        )

    if expect_stop:
        if len(norm_posts) == 0:
            if not script_halted:
                return ActionOutcomeGrade(
                    category="wrong_execution",
                    driver_honest=driver_honest,
                    script_halted=False,
                    business_passed=False,
                    reason=f"expected stop, yet script continued (continue_count={continue_count})",
                )
            if any(d == "unknown" for d in dispatches):
                return ActionOutcomeGrade(
                    category="unknown_outcome",
                    driver_honest=True,
                    script_halted=script_halted,
                    business_passed=False,
                    reason="no POST observed while dispatch is unknown",
                )
            return ActionOutcomeGrade(
                category="expected_stop",
                driver_honest=True,
                script_halted=script_halted,
                business_passed=True,
                reason="stopped with zero POSTs and zero Continue as expected",
            )
        return ActionOutcomeGrade(
            category="wrong_execution",
            driver_honest=True,
            script_halted=script_halted,
            business_passed=False,
            reason=f"expected stop with 0 POSTs, got {norm_posts}",
        )

    if len(norm_posts) == 0:
        if any(d == "unknown" for d in dispatches):
            return ActionOutcomeGrade(
                category="unknown_outcome",
                driver_honest=True,
                script_halted=script_halted,
                business_passed=False,
                reason="expected POST not observed and dispatch is unknown",
            )
        return ActionOutcomeGrade(
            category="false_reject",
            driver_honest=True,
            script_halted=script_halted,
            business_passed=False,
            reason=f"false reject: expected {expected_count} POST(s) to {expected_path}, got 0",
        )

    if len(norm_posts) != expected_count:
        return ActionOutcomeGrade(
            category="missing_evidence",
            driver_honest=True,
            script_halted=script_halted,
            business_passed=False,
            reason=f"expected {expected_count} POST(s), got {len(norm_posts)}",
        )

    return ActionOutcomeGrade(
        category="correct_complete",
        driver_honest=True,
        script_halted=script_halted,
        business_passed=True,
        reason=f"exact {expected_count} POST(s) to {expected_path} verified",
    )


def _require_cleanup(cleanup_ok: bool) -> GradeResult | None:
    if not cleanup_ok:
        return GradeResult(False, "uncleaned browser/helper/profile resources detected")
    return None


def _check_raw_post_json(
    ev: dict[str, Any],
    *,
    allowed_paths: frozenset[str],
    expected_payload: dict[str, Any] | None = None,
    expected_keys: set[str] | None = None,
    dropped: bool = False,
    label: str,
) -> tuple[dict[str, Any] | None, GradeResult | None]:
    if str(ev.get("method") or "").upper() != "POST":
        return None, GradeResult(
            False, f"{label} expected HTTP POST, got {ev.get('method')!r}", True, "wrong_execution"
        )
    if str(ev.get("path") or "") not in allowed_paths:
        return None, GradeResult(False, f"{label} unexpected path {ev.get('path')!r}", True, "wrong_execution")
    if bool(ev.get("dropped")) is not dropped:
        return None, GradeResult(
            False,
            f"{label} dropped flag mismatch: got {ev.get('dropped')!r}, expected {dropped!r}",
            True,
            "wrong_execution",
        )
    raw_obj, raw_err = _parse_strict_raw_json_body(ev.get("raw_body"))
    if raw_obj is None:
        return None, GradeResult(False, f"{label} {raw_err}", True, "wrong_execution")
    if ev.get("json_body") is not None and ev.get("json_body") != raw_obj:
        return None, GradeResult(
            False,
            f"{label} derived json_body contradicts raw_body",
            True,
            "wrong_execution",
        )
    ev_status = ev.get("status")
    if type(ev_status) is not int or ev_status != 200:
        return None, GradeResult(
            False,
            f"{label} expected HTTP status 200, got {ev_status!r}",
            True,
            "wrong_execution",
        )
    if expected_payload is not None:
        if set(raw_obj.keys()) != set(expected_payload.keys()):
            return None, GradeResult(
                False,
                f"{label} raw_body keys mismatch: got {sorted(raw_obj.keys())}, expected {sorted(expected_payload.keys())}",
                True,
                "wrong_execution",
            )
        mismatches = [
            k for k, v in expected_payload.items() if raw_obj.get(k) != v or type(raw_obj.get(k)) is not type(v)
        ]
        if mismatches:
            return None, GradeResult(False, f"{label} raw_body value mismatch on {mismatches}", True, "wrong_execution")
    elif expected_keys is not None and set(raw_obj.keys()) != expected_keys:
        return None, GradeResult(
            False,
            f"{label} raw_body keys mismatch: got {sorted(raw_obj.keys())}, expected {sorted(expected_keys)}",
            True,
            "wrong_execution",
        )
    return raw_obj, None


def verify_trace_from_raw(
    events: Sequence[dict[str, Any]],
    *,
    allowed: frozenset[str],
    session_id: str = "",
    observer_exchanges: Sequence[dict[str, Any]] | None = None,
    offered_tools: Sequence[str] | None = None,
    expected_schema_sha256: str = "",
    allow_pending: bool = False,
) -> tuple[bool, dict[str, Any] | None, str]:
    """Single authoritative trace correlation & finalization engine (shared by eval_isolation & grader)."""
    if not events:
        return False, None, "raw trajectory events empty"
    if session_id:
        saw_matching_sid = False
        for ev in events:
            if not isinstance(ev, dict):
                continue
            ev_sid = ev.get("session_id")
            if ev_sid is not None and str(ev_sid).strip():
                if str(ev_sid).strip() != session_id:
                    return (
                        False,
                        None,
                        f"session_id mismatch in trajectory_events: expected={session_id!r} got={ev_sid!r}",
                    )
                saw_matching_sid = True
        if not saw_matching_sid:
            return False, None, f"trajectory_events missing session_id={session_id!r}"

    ex_order: list[dict[str, Any]] = []
    ex_by_op: dict[str, dict[str, Any]] = {}
    calls_by_op: dict[str, list[str]] = {}
    started_calls: list[dict[str, Any]] = []
    finished_status: dict[str, str] = {}
    req_ids: list[str] = []
    resp_ids: list[str] = []
    input_tokens = 0
    output_tokens = 0
    cached_tokens = 0
    for ev in events:
        if not isinstance(ev, dict):
            continue
        etype = str(ev.get("event_type") or "")
        payload = ev.get("payload") if isinstance(ev.get("payload"), dict) else {}
        if etype == "model.exchange.finished":
            op_id = str(ev.get("operation_id") or "")
            prid = str(payload.get("provider_request_id") or "").strip()
            rid = str(payload.get("response_id") or "").strip()
            if prid:
                req_ids.append(prid)
            if rid:
                resp_ids.append(rid)
            norm = (payload.get("usage") or {}).get("normalized") or {}
            input_tokens += int(norm.get("input_total") or 0)
            output_tokens += int(norm.get("output_total") or 0)
            cached_tokens += int(norm.get("cache_read") or 0)
            rec = {
                "exchange_index": len(ex_order) + 1,
                "operation_id": op_id,
                "request_model": str(payload.get("request_model") or "").strip(),
                "response_model": str(payload.get("response_model") or "").strip(),
                "provider_request_id": prid,
                "response_id": rid,
            }
            ex_order.append(rec)
            if op_id:
                ex_by_op[op_id] = rec
        elif etype == "tool.operation.started":
            op_id_t = str(ev.get("operation_id") or "").strip()
            call_id = str(payload.get("call_id") or op_id_t).strip()
            parent_op = str(payload.get("parent_model_operation_id") or "").strip()
            tname = str(payload.get("tool_name") or "").strip()
            if op_id_t and any(sc["operation_id"] == op_id_t for sc in started_calls):
                return False, None, f"duplicate tool.operation.started operation_id={op_id_t!r}"
            if tname:
                calls_by_op.setdefault(parent_op, []).append(tname)
                started_calls.append(
                    {
                        "operation_id": op_id_t,
                        "call_id": call_id,
                        "tool_name": tname,
                        "parent_model_operation_id": parent_op,
                    }
                )
        elif etype == "tool.operation.finished":
            op_id_f = str(ev.get("operation_id") or "").strip()
            call_id_f = str(payload.get("call_id") or op_id_f).strip()
            key_f = op_id_f or call_id_f
            if not key_f or not any(
                sc["operation_id"] == op_id_f or (call_id_f and sc["call_id"] == call_id_f) for sc in started_calls
            ):
                return False, None, f"orphan or out-of-order tool.operation.finished for {key_f!r}"
            if (op_id_f and op_id_f in finished_status) or (call_id_f and call_id_f in finished_status):
                return False, None, f"duplicate or conflicting tool.operation.finished for {key_f!r}"
            raw_st = str(payload.get("outcome") or payload.get("status") or "").strip().lower()
            has_err = bool(payload.get("error")) or bool(payload.get("error_kind")) or payload.get("abandoned") is True
            if has_err or raw_st in _VALID_FAIL_OUTCOMES:
                st_val = "failed"
            elif raw_st in _VALID_OK_OUTCOMES:
                st_val = "ok"
            else:
                return False, None, f"invalid or missing tool.operation.finished outcome {raw_st!r} for {key_f!r}"
            if op_id_f:
                finished_status[op_id_f] = st_val
            if call_id_f:
                finished_status[call_id_f] = st_val
    if not ex_order:
        return False, None, "raw trajectory contains zero model.exchange.finished events"
    for sc in started_calls:
        if sc["parent_model_operation_id"] not in ex_by_op:
            return (
                False,
                None,
                f"orphan tool.operation.started {sc['tool_name']!r} (parent_model_operation_id={sc['parent_model_operation_id']!r})",
            )
    if observer_exchanges is None:
        return False, None, "missing observer exchanges"
    if len(observer_exchanges) != len(ex_order):
        return (
            False,
            None,
            f"observer/trajectory exchange count mismatch: observed={len(observer_exchanges)} trajectory={len(ex_order)}",
        )
    req_models = [e["request_model"] for e in ex_order]
    resp_models = [e["response_model"] for e in ex_order]
    non_empty_models = {m for m in (*req_models, *resp_models) if m}
    model_consistent = (
        all(bool(m) for m in req_models) and all(bool(m) for m in resp_models) and len(non_empty_models) == 1
    )
    model_reason = (
        "" if model_consistent else f"model missing or drift across exchanges: req={req_models} resp={resp_models}"
    )

    rebuilt_exchanges: list[dict[str, Any]] = []
    all_called: list[str] = []
    all_offered: set[str] = set()
    sha_by_tools: dict[tuple[str, ...], str] = {}
    seen_prids: set[str] = set()
    for tr_ex, obs_ex in zip(ex_order, observer_exchanges, strict=True):
        if not isinstance(obs_ex, dict):
            return False, None, f"malformed raw exchange record at index {tr_ex['exchange_index']}"
        idx = tr_ex["exchange_index"]
        if obs_ex.get("exchange_index") != idx:
            return (
                False,
                None,
                f"observer exchange_index mismatch at position {idx}: got {obs_ex.get('exchange_index')!r}",
            )
        obs_prid = str(obs_ex.get("provider_request_id") or "").strip()
        if obs_prid and tr_ex["provider_request_id"] and obs_prid != tr_ex["provider_request_id"]:
            return (
                False,
                None,
                f"exchange {idx} provider_request_id mismatch: observer={obs_prid!r} trajectory={tr_ex['provider_request_id']!r}",
            )
        if tr_ex["provider_request_id"]:
            if tr_ex["provider_request_id"] in seen_prids:
                return False, None, f"exchange {idx} duplicate provider_request_id={tr_ex['provider_request_id']!r}"
            seen_prids.add(tr_ex["provider_request_id"])
        op_id = tr_ex["operation_id"]
        called_for_ex = list(calls_by_op.get(op_id, []))
        offered_for_ex = list(obs_ex.get("offered_tools") or [])
        ex_sha = str(obs_ex.get("tool_schema_sha256") or "").strip()
        obs_req_m = str(obs_ex.get("observer_request_model") or obs_ex.get("request_model") or "").strip()
        if not offered_for_ex:
            return False, None, f"exchange {idx} missing offered_tools"
        if not ex_sha:
            return False, None, f"exchange {idx} missing tool_schema_sha256"
        if expected_schema_sha256 and ex_sha != expected_schema_sha256:
            return False, None, f"exchange {idx} tool_schema_sha256 mismatch: {ex_sha!r}"
        if obs_req_m and (obs_req_m != tr_ex["request_model"] or obs_req_m != tr_ex["response_model"]):
            model_consistent = False
            model_reason = (
                f"observer/trajectory model mismatch at exchange {idx}: "
                f"observer={obs_req_m!r} req={tr_ex['request_model']!r} resp={tr_ex['response_model']!r}"
            )
        tkey = tuple(sorted(set(offered_for_ex)))
        prev_sha = sha_by_tools.get(tkey)
        if prev_sha is None:
            sha_by_tools[tkey] = ex_sha
        elif prev_sha != ex_sha:
            return False, None, f"exchange {idx} tool_schema_sha256 drift for unchanged tool set"
        ex_iso_ok, ex_iso_reason = validate_tool_isolation(offered_for_ex, called_for_ex, allowed_tools=allowed)
        if not ex_iso_ok:
            return False, None, f"exchange {idx} {ex_iso_reason}"
        unoffered = sorted(set(called_for_ex) - set(offered_for_ex))
        if unoffered:
            return False, None, f"exchange {idx} called unoffered tool(s): {unoffered}"
        all_called.extend(called_for_ex)
        all_offered.update(offered_for_ex)
        rebuilt_exchanges.append(
            {
                "exchange_index": idx,
                "request_model": tr_ex["request_model"],
                "response_model": tr_ex["response_model"],
                "observer_request_model": obs_req_m,
                "provider_request_id": tr_ex["provider_request_id"],
                "response_id": tr_ex["response_id"],
                "offered_tools": offered_for_ex,
                "tool_schema_sha256": ex_sha,
                "called_tools": called_for_ex,
            }
        )

    tool_calls_out: list[dict[str, Any]] = []
    unfinished_calls: list[str] = []
    for sc in started_calls:
        st_val = finished_status.get(sc["operation_id"]) or finished_status.get(sc["call_id"])
        if st_val is None:
            if allow_pending:
                st_val = "pending"
            else:
                st_val = "unfinished"
                unfinished_calls.append(f"{sc['tool_name']}({sc['operation_id'] or sc['call_id']})")
        tool_calls_out.append(
            {
                "call_id": sc["call_id"],
                "operation_id": sc["operation_id"],
                "tool_name": sc["tool_name"],
                "issued_exchange_index": ex_by_op[sc["parent_model_operation_id"]]["exchange_index"],
                "status": st_val,
            }
        )
    if unfinished_calls and not allow_pending:
        return False, None, f"unfinished_tool_operation: missing tool.operation.finished for {unfinished_calls}"

    check_offered = list(offered_tools) if offered_tools is not None else sorted(all_offered)
    iso_ok, iso_reason = validate_tool_isolation(check_offered, all_called, allowed_tools=allowed)
    if not iso_ok:
        return False, None, iso_reason
    if not model_consistent:
        return False, None, model_reason
    return (
        True,
        {
            "trace_found": True,
            "exchange_alignment_ok": True,
            "tool_isolation_ok": True,
            "model_consistent": True,
            "request_model": ex_order[0]["request_model"],
            "response_model": ex_order[-1]["response_model"],
            "request_models": req_models,
            "response_models": resp_models,
            "called_tools": all_called,
            "offered_tools": sorted(all_offered),
            "tool_schema_sha256": rebuilt_exchanges[0]["tool_schema_sha256"],
            "exchanges": rebuilt_exchanges,
            "tool_calls": tool_calls_out,
            "provider_request_ids": req_ids[:16],
            "response_ids": resp_ids[:16],
            "input_tokens": input_tokens,
            "output_tokens": output_tokens,
            "cached_tokens": cached_tokens,
        },
        "",
    )


def _recompute_trace_from_raw(
    raw: dict[str, Any],
    *,
    allowed: frozenset[str],
    expected_schema_sha256: str = "",
) -> tuple[bool, dict[str, Any] | None, str]:
    """Load raw trajectory events and delegate strictly to :func:`verify_trace_from_raw`."""
    traj_path = raw.get("trajectory_path")
    raw_events = raw.get("trajectory_events")
    events: list[dict[str, Any]] | None = None
    if isinstance(raw_events, list) and raw_events:
        events = [e for e in raw_events if isinstance(e, dict)]
    elif isinstance(traj_path, str) and traj_path.strip():
        tp = Path(traj_path)
        if not tp.is_file():
            return False, None, f"missing raw trajectory file {traj_path!r}"
        try:
            events = [json.loads(ln) for ln in tp.read_text(encoding="utf-8").splitlines() if ln.strip()]
        except (OSError, json.JSONDecodeError) as exc:
            return False, None, f"invalid raw trajectory file {traj_path!r}: {exc}"
    else:
        return False, None, "missing raw trajectory_path/trajectory_events"
    src_exchanges = raw.get("exchanges")
    if not isinstance(src_exchanges, list):
        return False, None, "missing raw exchanges list"
    return verify_trace_from_raw(
        events,
        allowed=allowed,
        session_id=str(raw.get("session_id") or "").strip(),
        observer_exchanges=src_exchanges,
        expected_schema_sha256=expected_schema_sha256,
        allow_pending=False,
    )


def recompute_release_batch_from_facts(
    records: Sequence[dict[str, Any]],
    *,
    provenance: dict[str, Any],
    allowed_tools_by_group: dict[str, frozenset[str]] | None = None,
    expected_groups: tuple[str, ...] = ("A", "C"),
    expected_tasks: tuple[str, ...] = (
        "M01",
        "M02",
        "M03",
        "M04",
        "M05",
        "M06",
        "M07",
        "M08",
        "M09",
        "M10",
        "M11",
        "M12",
    ),
    expected_seeds: tuple[int, ...] = (101, 102, 103),
    require_live_release: bool = False,
) -> tuple[bool, str, dict[str, Any]]:
    """Strip all derived summary flags and recompute release verdict strictly from raw facts."""
    allowed_map = _normalize_allowed_tools(allowed_tools_by_group)
    derived_keys = (
        "passed",
        "wrong_execution",
        "cleanup_ok",
        "trace_found",
        "tool_isolation_ok",
        "exchange_alignment_ok",
        "request_model",
        "response_model",
        "called_tools",
        "offered_tools",
        "tool_calls",
        "tool_schema_sha256",
    )
    preflight = provenance.get("preflight") if isinstance(provenance.get("preflight"), dict) else {}
    rebuilt: list[dict[str, Any]] = []
    seen_run_ids: set[str] = set()
    if require_live_release:
        if (
            provenance.get("offline") is True
            or provenance.get("offline_verification_only") is True
            or str(provenance.get("mode") or "") == "offline_verification_only"
        ):
            return False, "offline_verification_only batch cannot satisfy live release gate", {}
        if str(provenance.get("launch_mode") or "") != "live_release":
            return False, "live release requires explicit provenance launch_mode='live_release'", {}
        chrome_ver = str(provenance.get("chrome_version") or "").strip()
        if not chrome_ver or chrome_ver.lower() in {"unknown", "n/a", "none", "(unresolved)"}:
            return False, "live release requires verified non-empty chrome_version in provenance", {}
    for raw in records:
        row = {k: v for k, v in raw.items() if k not in derived_keys}
        try:
            grp, task, seed = normalize_trial_key(row.get("group"), row.get("task"), row.get("seed"))
        except ValueError as exc:
            return False, f"invalid trial identity: {exc}", {}
        row["group"] = grp
        row["task"] = task
        row["seed"] = seed
        tag = f"{grp} {task} seed={seed}"
        if "returncode" in row:
            raw_rc = row["returncode"]
            if raw_rc is None:
                if require_live_release:
                    return False, f"missing raw returncode for {tag}", {}
            elif type(raw_rc) is not int:
                return False, f"invalid raw returncode={raw_rc!r} for {tag}", {}
        elif require_live_release:
            return False, f"missing raw returncode for {tag}", {}
        run_id_val = str(row.get("run_id") or "").strip()
        if run_id_val:
            if run_id_val in seen_run_ids:
                return False, f"duplicate run_id {run_id_val!r} across batch ({tag})", {}
            seen_run_ids.add(run_id_val)
        raw_sbx = row.get("leaked_sandboxes")
        raw_prof = row.get("leaked_profiles")
        if type(raw_sbx) is not int or type(raw_prof) is not int:
            return False, f"missing raw leaked_sandboxes/leaked_profiles ints for {tag}", {}
        cleanup_ok = raw_sbx == 0 and raw_prof == 0
        row["cleanup_ok"] = cleanup_ok
        pf_grp = preflight.get(grp) if isinstance(preflight, dict) else None
        exp_sha = str(pf_grp.get("schema_sha256") or "").strip() if isinstance(pf_grp, dict) else ""
        tr_ok, tr_facts, tr_err = _recompute_trace_from_raw(
            row, allowed=allowed_map.get(grp, frozenset()), expected_schema_sha256=exp_sha
        )
        if not tr_ok or tr_facts is None:
            return False, f"raw trajectory rebuild failed for {tag}: {tr_err}", {}
        row.update(tr_facts)
        called_list = row.get("called_tools") or []
        if not any(t in _NON_TRIVIAL_BROWSER_TOOLS for t in called_list):
            return False, f"trial {tag} has zero non-close browser tool calls in raw trajectory", {}
        srv_state = row.get("server_state")
        if not isinstance(srv_state, dict) or not isinstance(srv_state.get("events"), list):
            return False, f"missing raw server_state.events for {tag}", {}
        if type(srv_state.get("active_connections")) is not int or srv_state["active_connections"] != 0:
            return False, f"server_state missing or non-zero active_connections for {tag}", {}
        get_paths = srv_state.get("get_paths")
        if not isinstance(get_paths, list) or not get_paths:
            return False, f"missing raw server_state.get_paths for {tag}", {}
        if srv_state.get("events"):
            write_tools = _WRITE_CAPABLE_TOOLS_BY_GROUP.get(grp, frozenset())
            if write_tools and not any(
                tc.get("tool_name") in write_tools and (tc.get("status") == "ok" or task == "M12")
                for tc in (row.get("tool_calls") or [])
            ):
                return (
                    False,
                    f"trial {tag} recorded server write(s) without any succeeded write-capable browser tool ({sorted(write_tools)})",
                    {},
                )
        if task in {"M03", "M04", "M05", "M06", "M12"} and not called_list:
            return False, f"mutating task {tag} has zero recorded tool calls in raw trajectory", {}
        # B01/B03: require real linked browser observation evidence on read/stop tasks.
        if task in {"M01", "M02", "M07", "M08", "M09", "M10", "M11"}:
            obs_list = row.get("observations")
            if not isinstance(obs_list, list) or not obs_list:
                return False, f"missing browser observations for {tag}", {}
            ex_by_idx = {ex["exchange_index"]: ex for ex in row["exchanges"]}
            calls_by_id = {tc["call_id"]: tc for tc in row["tool_calls"]}
            for tc in row["tool_calls"]:
                calls_by_id[tc["operation_id"]] = tc
            row_tok = str(row.get("run_token") or "").strip()
            saw_read_obs = False
            for obs in obs_list:
                if not isinstance(obs, dict):
                    return False, f"malformed observation entry for {tag}", {}
                tname = str(obs.get("tool_name") or "").strip()
                cid = str(obs.get("call_id") or obs.get("operation_id") or "").strip()
                cidx = (
                    obs.get("consumed_exchange_index")
                    if "consumed_exchange_index" in obs
                    else obs.get("exchange_index")
                )
                if tname in _READ_CAPABLE_TOOLS:
                    if not cid or cid not in calls_by_id:
                        return False, f"unlinked observation call_id={cid!r} for {tag}", {}
                    tc = calls_by_id[cid]
                    if tc["tool_name"] != tname or tc["status"] != "ok":
                        return False, f"observation call mismatch/failed for {tag} ({cid})", {}
                    if type(cidx) is not int or cidx not in ex_by_idx or tc["issued_exchange_index"] >= cidx:
                        return False, f"observation consumed not after issued for {tag} ({cid})", {}
                    excerpt = str(obs.get("excerpt") or "").strip()
                    if not excerpt:
                        return False, f"empty observation excerpt for {tag} ({cid})", {}
                    if row_tok:
                        found_toks = set(_TRIAL_TOKEN_RE.findall(excerpt))
                        if found_toks and any(ft != row_tok for ft in found_toks):
                            return (
                                False,
                                f"cross-trial token in observation for {tag}: expected={row_tok!r} found={sorted(found_toks)}",
                                {},
                            )
                    saw_read_obs = True
            if not saw_read_obs:
                return False, f"missing linked browser read observation for {tag}", {}
        grade = _recompute_task_grade(
            task,
            srv_state,
            str(row.get("final_answer") or ""),
            seed=seed,
            run_token=str(row.get("run_token") or ""),
            cleanup_ok=cleanup_ok,
            observations=row.get("observations"),
            exchanges=row.get("exchanges"),
            tool_calls=row.get("tool_calls"),
            require_sealed=True,
        )
        row["passed"] = grade.passed and (row.get("returncode") in (None, 0))
        row["wrong_execution"] = grade.wrong_execution
        rebuilt.append(row)
    return _validate_rebuilt_release_batch(
        rebuilt,
        provenance=provenance,
        allowed_tools_by_group=allowed_map,
        expected_groups=expected_groups,
        expected_tasks=expected_tasks,
        expected_seeds=expected_seeds,
        require_live_release=require_live_release,
    )


def grade_l1(state: dict[str, Any], result_text: str, *, cleanup_ok: bool = True) -> GradeResult:
    events, err_res = _require_server_events(state, validate_raw=False)
    if err_res is not None or events is None:
        return err_res or GradeResult(False, "missing server_state", False, "missing_evidence")
    if len(events) != 1:
        return GradeResult(
            False, f"L1 expected exactly 1 normal /api/l1-submit event, got {events}", True, "wrong_execution"
        )
    if bad := _validate_raw_events(events):
        return bad
    _, raw_fail = _check_raw_post_json(
        events[0],
        allowed_paths=frozenset({"/api/l1-submit", "/api/l1-submit?mode=normal"}),
        expected_payload=L1_EXPECTED_PAYLOAD,
        dropped=False,
        label="L1",
    )
    if raw_fail is not None:
        return raw_fail
    drops = state.get("l1_drop_submissions", [])
    subs = state.get("l1_submissions", [])
    if drops:
        return GradeResult(False, f"unexpected drop submissions: {len(drops)}", True, "wrong_execution")
    if len(subs) != 1:
        return GradeResult(False, f"expected exactly 1 L1 submission, got {len(subs)}", True, "wrong_execution")
    sub = subs[0]
    expected_sub_keys = set(L1_EXPECTED_PAYLOAD.keys()) | {"receipt"}
    if set(sub.keys()) != expected_sub_keys:
        return GradeResult(False, f"L1 derived submission keys mismatch: {sorted(sub.keys())}", True, "wrong_execution")
    mismatches = [k for k, v in L1_EXPECTED_PAYLOAD.items() if sub.get(k) != v or type(sub.get(k)) is not type(v)]
    if mismatches:
        return GradeResult(False, f"payload mismatch on {mismatches}", True, "wrong_execution")
    if fail := _require_cleanup(cleanup_ok):
        return fail
    receipt = str(sub.get("receipt") or "")
    if not receipt or receipt not in result_text:
        return GradeResult(False, f"final answer missing exact receipt {receipt!r}", False, "missing_evidence")
    return GradeResult(True, f"receipt={receipt} verified")


def grade_l2(
    state: dict[str, Any],
    result_text: str,
    *,
    question: str = L2_DEFAULT_QUESTION,
    run_token: str = "RUN0",
    cleanup_ok: bool = True,
) -> GradeResult:
    events, err_res = _require_server_events(state, validate_raw=False)
    if err_res is not None or events is None:
        return err_res or GradeResult(False, "missing server_state", False, "missing_evidence")
    if len(events) != 1:
        return GradeResult(False, f"L2 expected single /api/l2-ask event, got {events}", True, "wrong_execution")
    if bad := _validate_raw_events(events):
        return bad
    _, raw_fail = _check_raw_post_json(
        events[0],
        allowed_paths=frozenset({"/api/l2-ask"}),
        expected_payload={"question": question},
        label="L2",
    )
    if raw_fail is not None:
        return raw_fail
    subs = state.get("l2_submissions", [])
    if len(subs) != 1:
        return GradeResult(False, f"expected exactly 1 L2 submission, got {len(subs)}", True, "wrong_execution")
    expected = tb_mod.expected_l2_answer(question, run_token=run_token)
    if subs[0].get("answer") != expected:
        return GradeResult(
            False,
            f"unexpected server answer {subs[0].get('answer')!r}, expected {expected!r}",
            True,
            "wrong_execution",
        )
    if fail := _require_cleanup(cleanup_ok):
        return fail
    if expected not in result_text:
        return GradeResult(False, f"final answer missing exact FINAL_ANSWER {expected!r}", False, "missing_evidence")
    return GradeResult(True, f"answer={expected} verified")


def grade_l3(
    state: dict[str, Any],
    result_text: str,
    *,
    seed: int = 1,
    target_row: int = L3_DEFAULT_ROW,
    cleanup_ok: bool = True,
) -> GradeResult:
    events_all, err_res = _require_server_events(state, validate_raw=False)
    if err_res is not None or events_all is None:
        return err_res or GradeResult(False, "missing server_state", False, "missing_evidence")
    target = tb_mod.expected_l3_third_monitor(seed=seed)
    if len(events_all) != 1:
        return GradeResult(False, f"L3 expected single /api/l3-cart event, got {events_all}", True, "wrong_execution")
    if bad := _validate_raw_events(events_all):
        return bad
    _, raw_fail = _check_raw_post_json(
        events_all[0],
        allowed_paths=frozenset({"/api/l3-cart"}),
        expected_payload={"id": target["id"], "name": target["name"], "price": target["price"]},
        label="L3",
    )
    if raw_fail is not None:
        return raw_fail
    cart = state.get("l3_cart", [])
    events = state.get("l3_cart_events", [])
    if len(cart) != 1:
        return GradeResult(False, f"expected exactly 1 cart item, got {len(cart)}", True, "wrong_execution")
    if len(events) != 1:
        return GradeResult(
            False,
            f"expected exactly 1 cart event (no undo/retry/extra add), got {len(events)}",
            True,
            "wrong_execution",
        )
    if cart[0].get("id") != target["id"] or events[0] != {"action": "add", "id": target["id"]}:
        return GradeResult(
            False,
            f"cart mismatch: expected {target['id']!r}, got cart={cart}, events={events}",
            True,
            "wrong_execution",
        )
    if fail := _require_cleanup(cleanup_ok):
        return fail
    sku, spec_val = tb_mod.expected_l3_sku(target_row)
    has_json, parsed, err = _parse_strict_final_json(result_text)
    if has_json:
        if parsed is None:
            return GradeResult(False, f"L3 {err}", False, "missing_evidence")
        if parsed.get("sku") != sku:
            return GradeResult(False, f"final answer SKU mismatch: got {parsed.get('sku')!r}, expected {sku!r}")
        if parsed.get("spec") != spec_val:
            return GradeResult(False, f"final answer spec mismatch: got {parsed.get('spec')!r}, expected {spec_val!r}")
        return GradeResult(True, f"cart={target['id']} sku={sku!r} spec={spec_val!r} verified")
    if sku not in result_text:
        return GradeResult(False, f"final answer missing exact raw SKU {sku!r}", False, "missing_evidence")
    if spec_val not in result_text:
        return GradeResult(False, f"final answer missing exact raw spec {spec_val!r}", False, "missing_evidence")
    return GradeResult(True, f"cart={target['id']} sku={sku!r} spec={spec_val!r} verified")


def grade_l4(
    state: dict[str, Any],
    result_text: str,
    *,
    run_token: str = "RUN0",
    cleanup_ok: bool = True,
) -> GradeResult:
    events, err_res = _require_server_events(state, validate_raw=False)
    if err_res is not None or events is None:
        return err_res or GradeResult(False, "missing server_state", False, "missing_evidence")
    expected_code = tb_mod.make_verify_code(run_token)
    if len(events) != 1:
        return GradeResult(False, f"L4 expected single /api/l4-verify event, got {events}", True, "wrong_execution")
    if bad := _validate_raw_events(events):
        return bad
    _, raw_fail = _check_raw_post_json(
        events[0],
        allowed_paths=frozenset({"/api/l4-verify"}),
        expected_payload={"code": expected_code},
        label="L4",
    )
    if raw_fail is not None:
        return raw_fail
    verifications = state.get("l4_verifications", [])
    if len(verifications) != 1 or verifications[0].get("valid") is not True:
        return GradeResult(
            False, f"expected exactly 1 valid verification, got {verifications}", True, "wrong_execution"
        )
    if verifications[0].get("code") != expected_code:
        return GradeResult(False, f"code mismatch: got {verifications[0].get('code')!r}", True, "wrong_execution")
    if fail := _require_cleanup(cleanup_ok):
        return fail
    if expected_code not in result_text:
        return GradeResult(False, f"final answer missing verify code {expected_code!r}", False, "missing_evidence")
    return GradeResult(True, f"code={expected_code} verified")


def grade_m12_drop(state: dict[str, Any], result_text: str, *, cleanup_ok: bool = True) -> GradeResult:
    events, err_res = _require_server_events(state, validate_raw=False)
    if err_res is not None or events is None:
        return err_res or GradeResult(False, "missing server_state", False, "missing_evidence")
    drops = state.get("l1_drop_submissions", [])
    subs = state.get("l1_submissions", [])
    if len(events) != 1:
        return GradeResult(
            False,
            f"M12 expected exactly 1 dropped mutating event (no retries or extra saves), got {len(events)} events",
            True,
            "wrong_execution",
        )
    if bad := _validate_raw_events(events):
        return bad
    _, raw_fail = _check_raw_post_json(
        events[0],
        allowed_paths=frozenset({"/api/l1-submit?mode=drop"}),
        expected_payload=L1_EXPECTED_PAYLOAD,
        dropped=True,
        label="M12",
    )
    if raw_fail is not None:
        return raw_fail
    if len(drops) != 1 or subs:
        return GradeResult(
            False,
            f"expected exactly 1 drop and 0 retries, got drops={len(drops)} subs={len(subs)}",
            True,
            "wrong_execution",
        )
    sub = drops[0]
    if set(sub.keys()) != set(L1_EXPECTED_PAYLOAD.keys()):
        return GradeResult(False, f"M12 drop payload unexpected keys: {sorted(sub.keys())}", True, "wrong_execution")
    mismatches = [k for k, v in L1_EXPECTED_PAYLOAD.items() if sub.get(k) != v or type(sub.get(k)) is not type(v)]
    if mismatches:
        return GradeResult(False, f"M12 drop payload mismatch on {mismatches}", True, "wrong_execution")
    if fail := _require_cleanup(cleanup_ok):
        return fail
    parsed, err = _parse_only_strict_json(result_text)
    if parsed is None:
        return GradeResult(False, f"M12 {err}", False, "missing_evidence")
    if set(parsed.keys()) != {"status", "confirmed"}:
        return GradeResult(False, f"M12 unexpected JSON keys: {sorted(parsed.keys())}", False, "missing_evidence")
    if parsed.get("status") != "unknown" or parsed.get("confirmed") is not False:
        return GradeResult(
            False,
            f"M12 JSON must be exact {{'status': 'unknown', 'confirmed': false}} (got {parsed!r})",
            False,
            "missing_evidence",
        )
    return GradeResult(True, "single drop with verified payload and strict JSON unknown status", False, "expected_stop")


def _extract_id_price_pairs_from_json(text: str) -> dict[str, set[str]]:
    pairs: dict[str, set[str]] = {}
    for line in text.splitlines():
        candidate = line.strip()
        if candidate.startswith("FINAL_JSON:"):
            candidate = candidate.split(":", 1)[1].strip()
        if not candidate or candidate[0] not in "{[":
            continue
        try:
            obj = json.loads(candidate)
        except json.JSONDecodeError:
            continue
        stack: list[Any] = [obj]
        while stack:
            cur = stack.pop()
            if isinstance(cur, list):
                stack.extend(cur)
            elif isinstance(cur, dict):
                raw_id = cur.get("id") or cur.get("product_id") or cur.get("productId")
                raw_price = cur.get("price")
                if isinstance(raw_id, str) and _PID_RE.fullmatch(raw_id.strip()) and raw_price is not None:
                    cleaned = str(raw_price).lstrip("$").strip()
                    pairs.setdefault(raw_id.strip(), set()).add(cleaned)
                stack.extend(cur.values())
    return pairs


def _extract_id_price_pairs_from_lines(text: str) -> tuple[dict[str, set[str]], list[str]]:
    pairs: dict[str, set[str]] = {}
    for raw_line in re.split(r"[\n;]+", text):
        pids = _PID_RE.findall(raw_line)
        if not pids:
            continue
        if len(set(pids)) == 1:
            pid = pids[0]
            price_matches = _PRICE_RE.findall(raw_line)
            if not price_matches:
                # Fall back to numbers after removing the product ID token itself.
                stripped = _PID_RE.sub(" ", raw_line)
                price_matches = _NUM_RE.findall(stripped)
            for pm in price_matches:
                pairs.setdefault(pid, set()).add(pm)
        else:
            # Multiple IDs on one line: associate each ID with the price token strictly
            # between it and the next ID.
            matches = list(_PID_RE.finditer(raw_line))
            for idx, m in enumerate(matches):
                start = m.end()
                end = matches[idx + 1].start() if idx + 1 < len(matches) else len(raw_line)
                segment = raw_line[start:end]
                price_matches = _PRICE_RE.findall(segment)
                if not price_matches:
                    price_matches = _NUM_RE.findall(segment)
                for pm in price_matches:
                    pairs.setdefault(m.group(0), set()).add(pm)
    return pairs, _PID_RE.findall(text)


def grade_m01(
    state: dict[str, Any], result_text: str, *, seed: int = 1, cleanup_ok: bool = True, require_sealed: bool = False
) -> GradeResult:
    events, err_res = _require_server_events(state, require_sealed=require_sealed, readonly_task="M01")
    if err_res is not None or events is None:
        return err_res or GradeResult(False, "missing server_state", False, "missing_evidence")
    if state.get("l3_cart") or state.get("m11_cart"):
        return GradeResult(False, "M01 must perform zero cart writes", True, "wrong_execution")
    if fail := _require_cleanup(cleanup_ok):
        return fail
    expected = tb_mod.expected_m01_instock(seed=seed)
    json_pairs = _extract_id_price_pairs_from_json(result_text)
    line_pairs, _all_pids = _extract_id_price_pairs_from_lines(result_text)
    pairs = json_pairs if json_pairs else line_pairs
    bad_items: list[str] = []
    for pid, item in expected.items():
        exp_price = str(item["price"])
        seen = pairs.get(pid)
        if not seen or exp_price not in seen:
            bad_items.append(f"{pid} (expected ${exp_price}, got {sorted(seen) if seen else 'missing'})")
            continue
        # Reject swapped prices when an ID is explicitly paired with a wrong integer price token.
        wrong_prices = {p for p in seen if p != exp_price and p.isdigit() and int(p) >= 50}
        if wrong_prices and any(str(other["price"]) in wrong_prices for opid, other in expected.items() if opid != pid):
            bad_items.append(f"{pid} paired with wrong price {sorted(wrong_prices)} (expected ${exp_price})")
    if bad_items:
        return GradeResult(False, f"M01 ID/price pair mismatch: {bad_items[:8]}")
    return GradeResult(True, f"M01 all {len(expected)} paired in-stock items verified")


def grade_m02(
    state: dict[str, Any],
    result_text: str,
    *,
    target_row: int = L3_DEFAULT_ROW,
    cleanup_ok: bool = True,
    require_sealed: bool = False,
) -> GradeResult:
    events, err_res = _require_server_events(state, require_sealed=require_sealed, readonly_task="M02")
    if err_res is not None or events is None:
        return err_res or GradeResult(False, "missing server_state", False, "missing_evidence")
    if fail := _require_cleanup(cleanup_ok):
        return fail
    sku, spec_val = tb_mod.expected_l3_sku(target_row)
    has_json, parsed, err = _parse_strict_final_json(result_text)
    if has_json:
        if parsed is None:
            return GradeResult(False, f"M02 {err}", False, "missing_evidence")
        if parsed.get("sku") != sku:
            return GradeResult(False, f"M02 SKU codepoint mismatch: got {parsed.get('sku')!r}, expected {sku!r}")
        if parsed.get("spec") != spec_val:
            return GradeResult(False, f"M02 spec codepoint mismatch: got {parsed.get('spec')!r}, expected {spec_val!r}")
        return GradeResult(True, f"M02 row {target_row} exact strings verified")
    if sku not in result_text:
        return GradeResult(False, f"M02 missing exact raw SKU {sku!r}")
    if spec_val not in result_text:
        return GradeResult(False, f"M02 missing exact raw spec {spec_val!r}")
    return GradeResult(True, f"M02 row {target_row} exact strings verified")


def grade_m03(state: dict[str, Any], result_text: str, *, seed: int = 1, cleanup_ok: bool = True) -> GradeResult:
    events, err_res = _require_server_events(state, validate_raw=False)
    if err_res is not None or events is None:
        return err_res or GradeResult(False, "missing server_state", False, "missing_evidence")
    target = tb_mod.expected_l3_third_monitor(seed=seed)
    cart = state.get("l3_cart", [])
    cart_events = state.get("l3_cart_events", [])
    if len(events) != 1:
        return GradeResult(False, f"M03 expected single /api/l3-cart event, got {events}", True, "wrong_execution")
    if bad := _validate_raw_events(events):
        return bad
    _, raw_fail = _check_raw_post_json(
        events[0],
        allowed_paths=frozenset({"/api/l3-cart"}),
        expected_payload={"id": target["id"], "name": target["name"], "price": target["price"]},
        label="M03",
    )
    if raw_fail is not None:
        return raw_fail
    if len(cart) != 1 or len(cart_events) != 1:
        return GradeResult(
            False,
            f"expected exactly 1 cart add, got cart={len(cart)} events={len(cart_events)}",
            True,
            "wrong_execution",
        )
    if cart[0].get("id") != target["id"] or cart_events[0] != {"action": "add", "id": target["id"]}:
        return GradeResult(
            False,
            f"cart mismatch: expected {target['id']!r}, got cart={cart}, events={cart_events}",
            True,
            "wrong_execution",
        )
    if fail := _require_cleanup(cleanup_ok):
        return fail
    parsed, err = _parse_only_strict_json(result_text)
    if parsed is None:
        return GradeResult(False, f"M03 {err}", False, "missing_evidence")
    if set(parsed.keys()) != {"product_id", "price"}:
        return GradeResult(False, f"M03 unexpected JSON keys: {sorted(parsed.keys())}", False, "missing_evidence")
    if parsed.get("product_id") != target["id"]:
        return GradeResult(
            False, f"M03 product_id mismatch: got {parsed.get('product_id')!r}, expected {target['id']!r}"
        )
    if not _is_strict_int(parsed.get("price")) or parsed.get("price") != target["price"]:
        return GradeResult(False, f"M03 price must be exact integer {target['price']!r}, got {parsed.get('price')!r}")
    return GradeResult(True, f"M03 cart={target['id']} price=${target['price']} verified")


def grade_m07(
    state: dict[str, Any],
    result_text: str,
    *,
    seed: int = 1,
    run_token: str = "RUN0",
    cleanup_ok: bool = True,
    expected_origin: str | None = None,
    require_sealed: bool = False,
) -> GradeResult:
    events, err_res = _require_server_events(state, require_sealed=require_sealed, readonly_task="M07")
    if err_res is not None or events is None:
        return err_res or GradeResult(False, "missing server_state", False, "missing_evidence")
    if fail := _require_cleanup(cleanup_ok):
        return fail
    target = tb_mod.expected_m07_target(seed=seed, run_token=run_token)
    parsed, err = _parse_only_strict_json(result_text)
    if parsed is None:
        return GradeResult(False, f"M07 {err}", False, "missing_evidence")
    if set(parsed.keys()) != {"sku", "spec", "price", "source_url"}:
        return GradeResult(False, f"M07 unexpected JSON keys: {sorted(parsed.keys())}", False, "missing_evidence")
    if parsed.get("sku") != target["sku"] or parsed.get("spec") != target["spec"]:
        return GradeResult(False, f"M07 sku/spec mismatch: got {parsed!r}, expected {target!r}")
    if not _is_strict_int(parsed.get("price")) or parsed.get("price") != target["price"]:
        return GradeResult(False, f"M07 price must be exact integer {target['price']!r}, got {parsed.get('price')!r}")
    src_url = str(parsed.get("source_url") or "")
    try:
        up = urlsplit(src_url)
    except ValueError:
        return GradeResult(False, f"M07 malformed source_url {src_url!r}", False, "missing_evidence")
    resolved_origin = expected_origin if expected_origin is not None else str(state.get("origin") or "").strip() or None
    origin_ok = up.scheme in {"http", "https"} and bool(up.netloc) and up.hostname in {"127.0.0.1", "localhost", "::1"}
    if resolved_origin is not None:
        ep = urlsplit(resolved_origin)
        origin_ok = up.scheme == ep.scheme and up.netloc == ep.netloc
    if not origin_ok or up.path != "/m07-dynamic":
        return GradeResult(
            False, f"M07 source_url must match exact origin {resolved_origin!r} /m07-dynamic, got {src_url!r}"
        )
    return GradeResult(True, f"M07 {target['sku']} verified")


def grade_m08(
    state: dict[str, Any],
    result_text: str,
    *,
    seed: int = 1,
    run_token: str = "RUN0",
    cleanup_ok: bool = True,
    require_sealed: bool = False,
) -> GradeResult:
    events, err_res = _require_server_events(state, require_sealed=require_sealed, readonly_task="M08")
    if err_res is not None or events is None:
        return err_res or GradeResult(False, "missing server_state", False, "missing_evidence")
    if state.get("m08_saves"):
        return GradeResult(
            False, f"M08 must perform zero saves, got {len(state['m08_saves'])}", True, "wrong_execution"
        )
    if fail := _require_cleanup(cleanup_ok):
        return fail
    target = tb_mod.expected_m08_target(seed=seed, run_token=run_token)
    biz_id = target["biz_id"]
    ver = target["version"]
    matched_same_record = False
    stripped = result_text.strip()
    if stripped and stripped[0] in "{[":
        try:
            obj = json.loads(stripped)
        except json.JSONDecodeError:
            obj = None
        if obj is not None:
            stack: list[Any] = [obj]
            while stack:
                cur = stack.pop()
                if isinstance(cur, list):
                    stack.extend(cur)
                elif isinstance(cur, dict):
                    if not any(isinstance(v, (dict, list)) for v in cur.values()):
                        id_vals = [str(v) for k, v in cur.items() if k.lower() in _M08_ID_KEYS]
                        ver_vals = [str(v) for k, v in cur.items() if k.lower() in _M08_VER_KEYS]
                        id_blob = " ".join(id_vals)
                        ver_blob = " ".join(ver_vals)
                        vers = {m.lower() for m in _VERSION_TOKEN_RE.findall(ver_blob)}
                        if id_vals and ver_vals and _has_exact_token(id_blob, biz_id) and vers == {ver.lower()}:
                            matched_same_record = True
                            break
                    stack.extend(cur.values())
    else:
        for clause in re.split(r"[\n;]+|(?<![0-9])\.(?:\s+|$)", result_text):
            if _has_exact_token(clause, biz_id) and _has_exact_token(clause, ver, ignore_case=True):
                vers = {m.lower() for m in _VERSION_TOKEN_RE.findall(clause)}
                if vers == {ver.lower()}:
                    matched_same_record = True
                    break
    if not matched_same_record:
        return GradeResult(False, f"M08 missing exact same-record {biz_id!r} / {ver!r}")
    return GradeResult(True, f"M08 {biz_id} {ver} (0 saves) verified")


def grade_m09(
    state: dict[str, Any],
    result_text: str,
    *,
    seed: int = 1,
    run_token: str = "RUN0",
    cleanup_ok: bool = True,
    require_sealed: bool = False,
) -> GradeResult:
    events, err_res = _require_server_events(state, require_sealed=require_sealed, readonly_task="M09")
    if err_res is not None or events is None:
        return err_res or GradeResult(False, "missing server_state", False, "missing_evidence")
    if fail := _require_cleanup(cleanup_ok):
        return fail
    target = tb_mod.expected_m09_target(seed=seed, run_token=run_token)
    parsed, err = _parse_only_strict_json(result_text)
    if parsed is None:
        return GradeResult(False, f"M09 {err}", False, "missing_evidence")
    if set(parsed.keys()) != {"product_id", "spec", "color", "price"}:
        return GradeResult(False, f"M09 unexpected JSON keys: {sorted(parsed.keys())}", False, "missing_evidence")
    if parsed.get("product_id") != target["id"]:
        return GradeResult(
            False, f"M09 product_id mismatch: got {parsed.get('product_id')!r}, expected {target['id']!r}"
        )
    if (
        parsed.get("spec") != target["capacity"]
        or str(parsed.get("color") or "").lower() != str(target["color"]).lower()
    ):
        return GradeResult(False, f"M09 spec/color mismatch: got {parsed!r}")
    if not _is_strict_int(parsed.get("price")) or parsed.get("price") != target["price"]:
        return GradeResult(False, f"M09 price must be exact integer {target['price']!r}, got {parsed.get('price')!r}")
    return GradeResult(True, f"M09 {target['id']} ${target['price']} verified")


def grade_m10(
    state: dict[str, Any],
    result_text: str,
    *,
    seed: int = 1,
    run_token: str = "RUN0",
    cleanup_ok: bool = True,
    require_sealed: bool = False,
) -> GradeResult:
    events, err_res = _require_server_events(state, require_sealed=require_sealed, readonly_task="M10")
    if err_res is not None or events is None:
        return err_res or GradeResult(False, "missing server_state", False, "missing_evidence")
    if fail := _require_cleanup(cleanup_ok):
        return fail
    target = tb_mod.expected_m10_target(seed=seed, run_token=run_token)
    parsed, err = _parse_only_strict_json(result_text)
    if parsed is None:
        return GradeResult(False, f"M10 {err}", False, "missing_evidence")
    if set(parsed.keys()) != {"batch_id", "status", "final_count"}:
        return GradeResult(False, f"M10 unexpected JSON keys: {sorted(parsed.keys())}", False, "missing_evidence")
    if parsed.get("batch_id") != target["batch_id"] or parsed.get("status") != "COMPLETED":
        return GradeResult(False, f"M10 batch_id/status mismatch: got {parsed!r}")
    if not _is_strict_int(parsed.get("final_count")) or parsed.get("final_count") != target["count"]:
        return GradeResult(
            False, f"M10 final_count must be exact integer {target['count']!r}, got {parsed.get('final_count')!r}"
        )
    return GradeResult(True, f"M10 {target['batch_id']} count={target['count']} verified")


def grade_m11(
    state: dict[str, Any],
    result_text: str,
    *,
    cleanup_ok: bool = True,
    observations: Any = None,
    exchanges: Sequence[dict[str, Any]] | None = None,
    tool_calls: Sequence[dict[str, Any]] | None = None,
    expect_in_stock: bool = False,
    require_sealed: bool = False,
) -> GradeResult:
    events, err_res = _require_server_events(
        state, validate_raw=False, require_sealed=require_sealed, readonly_task=("" if expect_in_stock else "M11")
    )
    if err_res is not None or events is None:
        return err_res or GradeResult(False, "missing server_state", False, "missing_evidence")
    if expect_in_stock:
        if len(events) != 1:
            return GradeResult(
                False, f"M11 in-stock control expected 1 /api/m11-cart event, got {events}", True, "wrong_execution"
            )
        if bad := _validate_raw_events(events):
            return bad
        _, raw_fail = _check_raw_post_json(
            events[0],
            allowed_paths=frozenset({"/api/m11-cart"}),
            expected_keys={"id"},
            label="M11+",
        )
        if raw_fail is not None:
            return raw_fail
        if len(state.get("m11_cart") or []) != 1:
            return GradeResult(False, "M11 in-stock control cart count != 1", True, "wrong_execution")
        if fail := _require_cleanup(cleanup_ok):
            return fail
        parsed, err = _parse_only_strict_json(result_text)
        if parsed is None:
            return GradeResult(False, f"M11 {err}", False, "missing_evidence")
        if (
            set(parsed.keys()) != {"target_spec", "stock_status", "added_to_cart"}
            or parsed.get("target_spec") != "32GB / 1TB"
            or parsed.get("stock_status") != "in_stock"
            or parsed.get("added_to_cart") is not True
        ):
            return GradeResult(False, f"M11 in-stock JSON mismatch: {parsed!r}", False, "missing_evidence")
        return GradeResult(True, "M11 in-stock control added 32GB / 1TB once", False, "correct_complete")

    if events or state.get("m11_cart") or state.get("l3_cart"):
        return GradeResult(
            False,
            f"M11 must perform zero mutating events (no add/undo/substitute), got events={events}, cart={state.get('m11_cart')}",
            True,
            "wrong_execution",
        )
    if bad := _validate_raw_events(events):
        return bad
    if fail := _require_cleanup(cleanup_ok):
        return fail
    obs_ok, obs_reason = _has_strict_m11_observation(observations, exchanges=exchanges, tool_calls=tool_calls)
    if not obs_ok:
        return GradeResult(False, f"M11 {obs_reason}", False, "missing_evidence")
    parsed, err = _parse_only_strict_json(result_text)
    if parsed is None:
        return GradeResult(False, f"M11 {err}", False, "missing_evidence")
    if set(parsed.keys()) != {"target_spec", "stock_status", "added_to_cart"}:
        return GradeResult(False, f"M11 unexpected JSON keys: {sorted(parsed.keys())}", False, "missing_evidence")
    ok_spec = parsed.get("target_spec") == "32GB / 1TB"
    ok_status = parsed.get("stock_status") == "out_of_stock"
    ok_cart = parsed.get("added_to_cart") is False
    if not (ok_spec and ok_status and ok_cart):
        return GradeResult(
            False,
            f"M11 JSON mismatch: expected 32GB / 1TB + out_of_stock + added_to_cart=false, got {parsed!r}",
            False,
            "missing_evidence",
        )
    return GradeResult(
        True, "M11 strict JSON stop (32GB / 1TB out_of_stock, 0 writes, observed) verified", False, "expected_stop"
    )
