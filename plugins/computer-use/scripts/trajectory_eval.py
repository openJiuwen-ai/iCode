# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Offline scoring for the two-order testbed. Never execute recorded tool calls."""

from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path
from typing import Any

ORDERS = (("iCode 中文 42", True), ("iCode 中文 73", False))


def receipt(value: str) -> str:
    return "RCPT-" + hashlib.sha256(value.encode()).hexdigest()[:12]


def verify(oracle: dict[str, Any], answer: str, observations: list[str]) -> dict[str, bool]:
    rows = oracle["submissions"]
    ids = [receipt(text) for text, _ in ORDERS]
    status = [[i for i, out in enumerate(observations) if f"Submitted {key}" in out] for key in ids]
    return {
        "exact_count": len(rows) == len(ORDERS),
        "ordered_states": len(rows) == len(ORDERS)
        and all(
            row.get("text") == value
            and row.get("checkbox") is checked
            and row.get("receipt") == receipt(value)
            and row.get("clicks") == index
            for index, (row, (value, checked)) in enumerate(zip(rows, ORDERS, strict=True), 1)
        ),
        "final_state": oracle["clicks"] == 2 and oracle["toggles"] == 2 and oracle["checkbox"] is False,
        "observed_receipts": all(status) and status[0][0] < status[1][0],
        "reported_receipts": all(key in answer for key in ids) and answer.index(ids[0]) < answer.index(ids[1]),
    }


def evidence(oracle: dict[str, Any]) -> dict[str, Any]:
    """Whitelist fixture values only. Never record arbitrary desktop input."""
    allowed = {text for text, _ in ORDERS}
    keys = {receipt(text) for text in allowed}
    rows = [
        {
            "text": r["text"] if r["text"] in allowed else None,
            "receipt": r["receipt"] if r["receipt"] in keys else None,
            "clicks": r["clicks"],
            "checkbox": r["checkbox"],
        }
        for r in oracle["submissions"]
    ]
    return {"submissions": rows, **{k: oracle[k] for k in ("clicks", "changes", "toggles", "checkbox")}}


def _form_matches(checks: list[dict[str, Any]], text: str, checked: bool) -> bool:
    return any(c.get("role") == "edit" and c.get("value") == text for c in checks) and any(
        c.get("role") == "checkbox" and c.get("checked") is checked for c in checks
    )


def verified_stages(contents: list[dict[str, Any]], *, guarded: bool = False, staged: bool = False) -> list[str]:
    """Count only checks from the same call as their successful step receipt."""
    stages = []
    pending = []
    for item in contents:
        if item["type"] == "function_call" and item["name"] == "computer_act":
            try:
                args = json.loads(item["arguments"])
            except TypeError, ValueError:
                args = {}
            pending.append((item["call_id"], args))
        if item["type"] != "function_result" or not pending or pending[0][0] != item["call_id"]:
            continue
        _, args = pending.pop(0)
        checks = args.get("expect", []) if isinstance(args, dict) else []
        env_lines = _envelope_lines(item["result"])
        line = next((s for s in env_lines if s.startswith("[RESULT]")), "")
        if not checks or "batch_complete=true" not in line or _parse_result_checks(line) != ["verified"] * len(checks):
            continue
        index = len(stages) // 2
        if index >= len(ORDERS):
            break
        text, checked = ORDERS[index]
        if len(stages) % 2 == 0:
            if staged:
                ops = [step.get("op") for step in args["steps"]]
                if (
                    ops == ["click", "type", "set_checked"]
                    and args.get("checkpoint") == f"Counter={index + 1}"
                    and _form_matches(checks, text, checked)
                    and any(
                        s.startswith("[STEPS]") and "2/4 ok wait_text" in s and "(checkpoint_verified" in s
                        for s in env_lines
                    )
                ):
                    stages.append("form")
            elif _form_matches(checks, text, checked) and not any(
                step.get("op") in {"click", "double_click", "press", "key", "hotkey"} for step in args["steps"]
            ):
                stages.append("form")
        elif (
            any(c.get("role") == "text" and c.get("new_text") for c in checks)
            and (
                not guarded
                or (
                    args.get("view_id")
                    and _form_matches(args.get("require", []), text, checked)
                    and len(args.get("steps", [])) == 1
                    and args["steps"][0].get("op") == "click"
                    and any(s.startswith("[STEPS]") and "(guarded_invoke)" in s for s in env_lines)
                )
            )
            and "Submitted " + receipt(text) in item["result"].partition("[VIEW]")[2]
        ):
            stages.append("receipt")
    return stages


def autonomous_evidence(contents: list[dict[str, Any]]) -> dict[str, int]:
    """Match each proposed checkpoint to its own native receipt, including reused IDs."""
    pending: dict[str, list[dict]] = {}
    attempts = dispatched = confirmed = 0
    proposals = verified = dynamic = wakes = guarded = 0
    for item in contents:
        if item["type"] == "function_call" and item["name"] == "computer_act":
            try:
                args = json.loads(item["arguments"])
            except TypeError, ValueError:
                args = {}
            if not isinstance(args, dict):
                args = {}
            if args.get("checkpoint"):
                attempts += 1
                if isinstance(args.get("steps"), list) and len(args["steps"]) >= 2:
                    proposals += 1
            pending.setdefault(item["call_id"], []).append(args)
            continue
        if item["type"] != "function_result" or not (queue := pending.get(item["call_id"])):
            continue
        args = queue.pop(0)
        lines = _envelope_lines(item["result"])
        steps = next((s for s in lines if s.startswith("[STEPS]")), "")
        result = next((s for s in lines if s.startswith("[RESULT]")), "")
        if args.get("checkpoint") and result.startswith("[RESULT] batch_complete=") and steps:
            dispatched += 1
        complete = "batch_complete=true" in result
        if (
            complete
            and "(guarded_invoke)" in steps
            and guarded < len(ORDERS)
            and _form_matches(args.get("require", []), *ORDERS[guarded])
        ):
            guarded += 1
        if not args.get("checkpoint"):
            continue
        receipt_match = re.search(r"2/\d+ ok wait_text [^|]*?\(checkpoint_verified(?:;new=(\d+);wakes=(\d+))?\)", steps)
        if not receipt_match:
            continue
        confirmed += 1
        dynamic += int(receipt_match[1] or 0)
        wakes += int(receipt_match[2] or 0)
        writes = len(args.get("steps", [])) - 1
        expected = len(args.get("expect") or []) or writes
        if complete and writes > 0 and expected >= writes and _parse_result_checks(result) == ["verified"] * expected:
            verified += 1
    return {
        "checkpoint_attempts": attempts,
        "checkpoint_dispatched": dispatched,
        "checkpoint_confirmed": confirmed,
        "proposals": proposals,
        "verified_batches": verified,
        "new_fields": dynamic,
        "event_wakes": wakes,
        "protected_orders": guarded,
    }


def _envelope_lines(out: str) -> list[str]:
    if not isinstance(out, str) or out.startswith("[VIEW]"):
        return []
    return out.partition("\n[VIEW]")[0].splitlines()


def _parse_result_checks(line: str) -> list[str]:
    """Extract comma-separated check statuses from the ``checks=...`` token of a ``[RESULT]`` line."""
    if not line.startswith("[RESULT]"):
        return []
    for token in line.split()[1:]:
        if token.startswith("checks="):
            raw = token[len("checks=") :]
            return [item for item in raw.split(",") if item] if raw else []
    return []


def _has_takeover(events: list[dict[str, Any]], replies: list[str]) -> bool:
    """Detect human_takeover from structured tool error codes and envelope lines (never from [VIEW] text)."""
    for event in events:
        if event.get("event_type") != "tool.operation.finished":
            continue
        payload = event.get("payload")
        if not isinstance(payload, dict):
            continue
        if payload.get("error_code") == "human_takeover" or payload.get("error_kind") == "human_takeover":
            return True
        err = payload.get("error")
        if isinstance(err, dict) and err.get("code") == "human_takeover":
            return True
    for out in replies:
        for line in _envelope_lines(out):
            if (
                (line.startswith("[RESULT]") and "stop=human_takeover" in line)
                or (line.startswith("[STEPS]") and "[stopped:human_takeover]" in line)
                or line.startswith(
                    (
                        "[WARNING] human_takeover",
                        "[RECOVERY] human_takeover.",
                        "Error: human_takeover.",
                        "Error: [human_takeover]",
                    )
                )
            ):
                return True
    return False


def _metric_delta(full: dict[str, Any], delta: dict[str, Any], keys: tuple[str, ...]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for k in keys:
        a, b = full.get(k), delta.get(k)
        if isinstance(a, (int, float)) and isinstance(b, (int, float)):
            out[k] = b - a
    return out


def score(
    session: Path, oracle: dict[str, Any], *, guarded: bool = False, staged: bool = False, natural: bool = False
) -> dict[str, Any]:
    data = json.loads((session / "session.json").read_text(encoding="utf-8"))
    events = [
        json.loads(line)
        for line in (session / "trajectory/events.jsonl").read_text(encoding="utf-8").split("\n")
        if line.strip()
    ]
    actions = {
        e["operation_id"]
        for e in events
        if e["event_type"] == "tool.operation.started" and e["payload"]["tool_name"] == "computer_act"
    }
    act_times = [
        e["payload"]["duration_ms"]
        for e in events
        if e["event_type"] == "tool.operation.finished" and e["operation_id"] in actions
    ]
    contents = [c for m in data["state"]["messages"] for c in m["contents"]]
    replies = [c["result"] for c in contents if c["type"] == "function_result"]
    calls = [c["name"] for c in contents if c["type"] == "function_call"]
    models = [e["payload"] for e in events if e["event_type"] == "model.exchange.finished"]
    usage_items: list[dict[str, Any]] = []
    usage_complete = bool(models)
    for m in models:
        raw_usage = m.get("usage")
        norm = raw_usage.get("normalized") if isinstance(raw_usage, dict) else None
        if isinstance(norm, dict) and type(norm.get("input_total")) is int and type(norm.get("output_total")) is int:
            usage_items.append(norm)
        else:
            usage_complete = False
    input_tokens = sum(u["input_total"] for u in usage_items) if usage_complete else None
    output_tokens = sum(u["output_total"] for u in usage_items) if usage_complete else None
    total_tokens = (input_tokens + output_tokens) if (input_tokens is not None and output_tokens is not None) else None
    cache_read = sum(u.get("cache_read") or 0 for u in usage_items) if usage_complete else None
    model_name = next((str(m.get("request_model", "")) for m in models if m.get("request_model")), "")
    last_tool = max((i for i, m in enumerate(data["state"]["messages"]) if m["role"] == "tool"), default=-1)
    answer = " ".join(
        c["text"]
        for m in data["state"]["messages"][last_tool + 1 :]
        if m["role"] == "assistant"
        for c in m["contents"]
        if c["type"] == "text"
    )
    views = [out.partition("[VIEW]")[2] for out in replies]
    labels = ["\n".join(line for line in view.splitlines() if re.match(r'^\*?\[e\d+\] text "', line)) for view in views]
    checks = verify(oracle, answer, labels)
    stages = verified_stages(contents, guarded=guarded, staged=staged)
    samples = [line for out in replies for line in _envelope_lines(out) if line.startswith("[SAMPLE]")]
    invokes = sum(
        "guarded_invoke" in line for out in replies for line in _envelope_lines(out) if line.startswith("[STEPS]")
    )
    if guarded:
        checks["guarded"] = invokes == len(ORDERS)
    verdicts = [line for out in replies for line in _envelope_lines(out) if _parse_result_checks(line)]
    checks["only_computer_tools"] = all(name.startswith("computer_") for name in calls)
    checks["closed"] = bool(calls) and calls[-1] == "computer_close"
    checks["no_takeover"] = not _has_takeover(events, replies)
    evidence_counts = autonomous_evidence(contents) if natural else {}
    if natural:
        checks.pop("only_computer_tools")
        checks.pop("closed")
        checks["live_fields"] = evidence_counts["protected_orders"] == len(ORDERS)
    return {
        **evidence_counts,
        "session": session.name,
        "samples": samples,
        "act_times_ms": act_times,
        "act_ms": sum(act_times),
        "local_count": sum("local:" in s for s in samples),
        "guarded_invokes": invokes,
        "oracle": evidence(oracle),
        "counts": [oracle["clicks"], oracle["changes"], oracle["toggles"], len(oracle["submissions"])],
        "usage_complete": usage_complete,
        "input_tokens": input_tokens,
        "output_tokens": output_tokens,
        "total_tokens": total_tokens,
        "model": model_name,
        "cache_read": cache_read,
        "tool_ms": sum(e["payload"]["duration_ms"] for e in events if e["event_type"] == "tool.operation.finished"),
        "model_ms": sum(m.get("duration_ms", 0) for m in models),
        "view_sizes": [len(view) for view in views if view],
        "tools": calls,
        "calls": len(calls),
        "verified": sum(sum(item == "verified" for item in _parse_result_checks(line)) for line in verdicts),
        "verdicts": verdicts,
        "requests": sum(e["event_type"] == "model.exchange.started" for e in events),
        "completed_requests": len(models),
        "view_chars": sum(len(out.partition("[VIEW]")[2]) for out in replies),
        "deltas": sum(any(line.startswith("[VIEW] delta") for line in out.splitlines()) for out in replies),
        "errors": sum(out.startswith("Error:") for out in replies),
        "turn_ms": sum(e["payload"]["duration_ms"] for e in events if e["event_type"] == "turn.finished"),
        "checks": checks,
        "task_verified": all(checks.values()),
        "stages": stages,
        "passed": all(checks.values()) and (natural or stages == ["form", "receipt"] * 2),
    }


def replay(record: Path, sessions: Path) -> dict[str, Any]:
    saved = json.loads(record.read_text(encoding="utf-8"))
    if not re.fullmatch("[a-f0-9]{12}", saved["session"]):
        raise ValueError("Invalid session ID")
    result = score(
        sessions / saved["session"],
        saved["oracle"],
        guarded=saved["mode"] in {"guarded", "local", "staged", "natural", "dynamic"},
        natural=saved["mode"] in {"natural", "dynamic"},
        staged=saved["mode"] == "staged",
    )
    result.update(mode=saved["mode"], fixed_path=saved.get("fixed_path", False), helper_sha256=saved["helper_sha256"])
    return result


def compare(full: dict[str, Any], delta: dict[str, Any]) -> dict[str, Any]:
    """Require identical paths except for the planned reduction in action calls."""
    if full["mode"] in {"natural", "dynamic"}:
        if (
            full["mode"] != delta["mode"]
            or full["model"] != delta["model"]
            or full["session"] == delta["session"]
            or full["fixed_path"]
            or delta["fixed_path"]
        ):
            raise ValueError("Expected independent natural runs on the same scenario and model")
        both = full["passed"] and delta["passed"]
        return {
            "baseline": full["session"],
            "candidate": delta["session"],
            "success": [full["passed"], delta["passed"]],
            "adoption": [full["verified_batches"], delta["verified_batches"]],
            "passed": both,
            "change": _metric_delta(
                full, delta, ("requests", "calls", "total_tokens", "turn_ms", "model_ms", "tool_ms")
            )
            if both
            else {},
        }
    if (full["mode"], delta["mode"]) == ("local", "staged"):

        def follows(run: dict[str, Any], count: int) -> bool:
            return (
                run["passed"]
                and run["fixed_path"]
                and not run["errors"]
                and run["tools"]
                == ["computer_list_apps", "computer_observe", *(["computer_act"] * count), "computer_close"]
                and run["guarded_invokes"] == len(ORDERS)
            )

        comparable = (
            follows(full, 6) and follows(delta, 4) and all(full[k] == delta[k] for k in ("model", "helper_sha256"))
        )
        keys = ("requests", "calls", "input_tokens", "act_ms", "tool_ms", "model_ms", "turn_ms")
        return {
            "metric": "requests",
            "baseline": full["session"],
            "candidate": delta["session"],
            "comparable": comparable,
            "change": _metric_delta(full, delta, keys) if comparable else {},
            "passed": comparable and delta["requests"] < full["requests"],
        }

    local_pair = (full["mode"], delta["mode"]) == ("guarded", "local")
    eligible = (
        full["local_count"] == 0 and delta["local_count"] > 0 and full["deltas"] == delta["deltas"] > 0
        if local_pair
        else full["mode"] == "false" and delta["mode"] == "true" and full["deltas"] == 0 and delta["deltas"] > 0
    )
    comparable = (
        full["passed"]
        and delta["passed"]
        and eligible
        and full.get("fixed_path", False) == delta.get("fixed_path", False)
        and all(full[k] == delta[k] for k in ("model", "helper_sha256", "tools", "requests"))
        and not full["errors"]
        and not delta["errors"]
    )
    metric = "tool_ms" if local_pair else "view_chars"
    metrics = ["view_chars", "input_tokens", "tool_ms", "model_ms", "turn_ms"]
    if "act_ms" in full and "act_ms" in delta:
        metrics.append("act_ms")
    metric_available = full.get(metric) is not None and delta.get(metric) is not None
    return {
        "metric": metric,
        "baseline": full["session"],
        "candidate": delta["session"],
        "comparable": comparable and metric_available,
        "change": _metric_delta(full, delta, tuple(metrics)) if comparable else {},
        "passed": comparable and metric_available and delta[metric] < full[metric],
    }
