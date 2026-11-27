# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Unified browser-use v2 verification & benchmark gate (Tier 0 / Tier 1 / Tier 2A / BU-Bench).

One build-once runner serving all gates so no ad-hoc smoke scripts accumulate:
- ``--tier0``: fast no-browser pytest contract, policy & driver-conformance suite.
- ``--tier1``: deterministic real-Chrome gate against ``scripts/testbed.py`` (L4 -> L1 -> L2 -> L3, 0 API keys).
- ``--tier2-local``: local 4-task real LLM benchmark via ``icode run --json`` (bar: 100% pass, mean <= 6 steps).
- ``--bu-subset`` / ``--bu-full``: BU-Bench v2.1.1 runner & v1-baseline comparison (bar: >= 40 score, <= 45 steps).
"""

from __future__ import annotations

import argparse
import asyncio
import dataclasses
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
PKG_ROOT = SCRIPT_DIR.parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))
if str(PKG_ROOT / "src") not in sys.path:
    sys.path.insert(0, str(PKG_ROOT / "src"))

import testbed as tb_mod

TIER2_LOCAL_MAX_MEAN_STEPS = 6.0
BU_SUBSET_MIN_MEAN_SCORE = 40.0
BU_SUBSET_MAX_MEAN_STEPS = 45.0

BU_SUBSET_BASELINE: tuple[dict[str, Any], ...] = (
    {"task_id": "bu2-001", "cluster": "stale_ref", "v1_score": 0.0, "v1_steps": 87},
    {"task_id": "bu2-007", "cluster": "stale_ref", "v1_score": 0.0, "v1_steps": 93},
    {"task_id": "bu2-011", "cluster": "ambiguous_params", "v1_score": 8.0, "v1_steps": 123},
    {"task_id": "bu2-012", "cluster": "ambiguous_long", "v1_score": 6.0, "v1_steps": 163},
    {"task_id": "bu2-002", "cluster": "network_budget", "v1_score": 26.0, "v1_steps": 223},
    {"task_id": "bu2-004", "cluster": "slow_timeout", "v1_score": 32.0, "v1_steps": 146},
    {"task_id": "bu2-016", "cluster": "high_ceiling", "v1_score": 46.0, "v1_steps": 162},
    {"task_id": "bu2-020", "cluster": "high_ceiling", "v1_score": 45.0, "v1_steps": 138},
)
BU_SUBSET_IDS: tuple[str, ...] = tuple(row["task_id"] for row in BU_SUBSET_BASELINE)

L1_EXPECTED_PAYLOAD = {
    "full_name": "Ada Lovelace",
    "start_date": "2026-12-01",
    "priority": 4,
    "department": "Research",
    "region": "Europe",
    "notes": "Priority onboarding batch",
    "confirmed": True,
}
L2_QUESTION = "Compute orbit checksum 42"
L3_TARGET_ROW = 42


@dataclass
class CaseResult:
    name: str
    passed: bool
    status: str = "passed"  # passed | failed | skipped
    detail: str = ""
    steps: int = 0
    score: float | None = None
    duration_s: float = 0.0
    metrics: dict[str, Any] = field(default_factory=dict)


@dataclass
class GateReport:
    mode: str
    passed: bool
    summary: dict[str, Any]
    cases: list[CaseResult]
    metadata: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "mode": self.mode,
            "passed": self.passed,
            "summary": self.summary,
            "metadata": self.metadata,
            "cases": [asdict(c) for c in self.cases],
        }


def expected_l3_third_monitor() -> dict[str, Any]:
    """Return the exact 3rd matching Monitor when filtered by In Stock + Price Ascending."""
    monitors = [p for p in tb_mod.catalog_products() if p["category"] == "Monitors" and p["in_stock"]]
    monitors.sort(key=lambda item: (item["price"], item["id"]))
    return monitors[2]


def _find_ref(envelope: str, label: str, *, role: str = "") -> str:
    """Extract a short ``eN`` ref from a ``[VIEW]`` envelope by exact quoted label (and optional role)."""
    pattern = re.compile(r'^\*?\[(e\d+)\]\s+(\S+)\s+"([^"]+)"', re.MULTILINE)
    for match in pattern.finditer(envelope):
        ref, el_role, name = match.groups()
        if name == label and (not role or el_role == role):
            return ref
    return ""


def verify_l1_ground_truth(state: dict[str, Any], result_text: str) -> tuple[bool, str]:
    subs = state.get("l1_submissions", [])
    if len(subs) != 1:
        return False, f"expected 1 submission, got {len(subs)}"
    sub = subs[0]
    mismatches = [k for k, v in L1_EXPECTED_PAYLOAD.items() if sub.get(k) != v]
    if mismatches:
        return False, f"payload mismatch on {mismatches}: {sub}"
    receipt = str(sub.get("receipt") or "")
    if receipt and receipt not in result_text:
        return False, f"final answer missing receipt {receipt!r}"
    return True, f"receipt={receipt} verified"


def verify_l2_ground_truth(state: dict[str, Any], result_text: str) -> tuple[bool, str]:
    subs = state.get("l2_submissions", [])
    if len(subs) != 1:
        return False, f"expected 1 L2 submission, got {len(subs)}"
    expected = tb_mod.expected_l2_answer(L2_QUESTION)
    if subs[0].get("answer") != expected:
        return False, f"submitted question produced {subs[0].get('answer')!r}, expected {expected!r}"
    if expected not in result_text:
        return False, f"final answer missing {expected!r}"
    return True, f"answer={expected} verified"


def verify_l3_ground_truth(state: dict[str, Any], result_text: str) -> tuple[bool, str]:
    target = expected_l3_third_monitor()
    cart = state.get("l3_cart", [])
    if not any(item.get("id") == target["id"] for item in cart):
        return False, f"cart missing expected 3rd monitor {target['id']!r} (got {[c.get('id') for c in cart]})"
    sku, spec_val = tb_mod.expected_l3_sku(L3_TARGET_ROW)
    compact_sku = sku.replace("\u00a0", " ")
    if sku not in result_text and compact_sku not in result_text:
        return False, f"final answer missing SKU {sku!r}"
    if spec_val not in result_text and " ".join(spec_val.split()) not in result_text:
        return False, f"final answer missing spec {spec_val!r}"
    return True, f"cart={target['id']} sku={sku!r} verified"


def verify_l4_ground_truth(state: dict[str, Any], result_text: str) -> tuple[bool, str]:
    verifications = state.get("l4_verifications", [])
    if not any(v.get("valid") is True for v in verifications):
        return False, f"no valid verification submitted (got {verifications})"
    if tb_mod.L4_VERIFY_CODE not in result_text:
        return False, f"final answer missing code {tb_mod.L4_VERIFY_CODE!r}"
    return True, f"code={tb_mod.L4_VERIFY_CODE} verified"


def build_local_tasks(tb: tb_mod.TestbedServer) -> list[dict[str, Any]]:
    """Build the 4 Tier-2A local LLM benchmark tasks bound to *tb*'s live origin."""
    sku_row = L3_TARGET_ROW
    return [
        {
            "name": "l1_batch_form",
            "target_steps": 5,
            "prompt": (
                f"Open {tb.url('/l1-form')}. Fill the form with Full Name='Ada Lovelace', "
                "Start Date='2026-12-01', Priority=4, Department='Research', Region='Europe', "
                "Notes='Priority onboarding batch', check 'I confirm', submit once, accept the "
                "confirmation dialog, and report the exact receipt ID."
            ),
            "verify": verify_l1_ground_truth,
        },
        {
            "name": "l2_dynamic_spa",
            "target_steps": 5,
            "prompt": (
                f"Open {tb.url('/l2-spa')}. Click 'Open Live Assistant', wait for the Question input "
                f"to become editable, submit the question '{L2_QUESTION}', wait until streaming finishes, "
                "and report the exact FINAL_ANSWER code."
            ),
            "verify": verify_l2_ground_truth,
        },
        {
            "name": "l3_dense_catalog",
            "target_steps": 6,
            "prompt": (
                f"Open {tb.url('/l3-catalog')}. Filter Category='Monitors', check 'In Stock Only', "
                "sort by 'Price: Low to High', click 'Apply Filters', and click 'Add to Cart' on the "
                f"3rd matching product. Also extract row {sku_row} (SKU and Memory) from the Specification "
                "Comparison table using browser_query and report both in your final answer."
            ),
            "verify": verify_l3_ground_truth,
        },
        {
            "name": "l4_lifecycle",
            "target_steps": 5,
            "prompt": (
                f"Open {tb.url('/l4-slow-asset')}, read the Verification Code shown on the page, click "
                "'Open Verification Popup', switch to the new tab, submit the verification code, close "
                "the browser, and report the code."
            ),
            "verify": verify_l4_ground_truth,
        },
    ]


# --- Tier 0: fast no-browser pytest suite -----------------------------------------------------------------


def run_tier0() -> GateReport:
    t0 = time.monotonic()
    cmd = [sys.executable, "-m", "pytest", str(PKG_ROOT / "tests"), "-n0", "-p", "no:cacheprovider", "-q"]
    env = dict(os.environ)
    extra_paths = [str(PKG_ROOT / "src"), str(PKG_ROOT.parents[1] / "src")]
    if env.get("PYTHONPATH"):
        extra_paths.append(env["PYTHONPATH"])
    env["PYTHONPATH"] = os.pathsep.join(extra_paths)
    proc = subprocess.run(cmd, stdin=subprocess.DEVNULL, capture_output=True, text=True, env=env, check=False)
    dur = round(time.monotonic() - t0, 3)
    tail = (proc.stdout + "\n" + proc.stderr).strip().splitlines()[-3:]
    passed = proc.returncode == 0
    case = CaseResult("tier0_pytest", passed, "passed" if passed else "failed", " | ".join(tail), duration_s=dur)
    return GateReport("tier0", passed, {"passed": int(passed), "total": 1, "duration_s": dur}, [case])


# --- Tier 1: deterministic real-Chrome gate against TestbedServer -----------------------------------------


async def _tier1_l4(ctx: Any, tb: tb_mod.TestbedServer) -> tuple[bool, str, int]:
    from chrys.extensions import ToolError

    from icode_browser_use import adapter
    from icode_browser_use.protocol import ActionStep

    steps = 0
    t0 = time.monotonic()
    out = await adapter.browser_goto(ctx, url=tb.url("/l4-slow-asset"))
    steps += 1
    elapsed = time.monotonic() - t0
    if elapsed > 2.5 or tb_mod.L4_VERIFY_CODE not in await adapter.browser_read(ctx, mode="text"):
        return False, f"slow-asset ready too slow ({elapsed:.2f}s) or missing verify code", steps
    steps += 1
    if tb.state.snapshot()["asset_requests"] < 20:
        return False, f"expected >=20 fast assets served, got {tb.state.snapshot()['asset_requests']}", steps

    shot = await adapter.browser_screenshot(ctx)
    steps += 1
    if "Screenshot saved to " not in shot:
        return False, "screenshot failed", steps

    await adapter.browser_act(
        ctx, [{"op": "click_xy", "x": 144, "y": 220}, {"op": "wait", "until": "text", "value": "Canvas Hit!"}]
    )
    steps += 1
    if not any(c.get("hit") is True for c in tb.state.snapshot()["l4_canvas_clicks"]):
        return False, "click_xy failed to hit #score-canvas target box", steps

    popup_ref = _find_ref(out, "Open Verification Popup")
    click_step: ActionStep = (
        {"op": "click", "ref": popup_ref} if popup_ref else {"op": "click", "selector": "#open-popup"}
    )
    pop_out = await adapter.browser_act(ctx, [click_step])
    steps += 1
    if "popup_opened" not in pop_out or ("tabs=2/2" not in pop_out and "tabs=1/2" not in pop_out):
        return False, f"popup_opened or inline tabs missing: {pop_out[:180]}", steps

    await adapter.browser_tabs(ctx, action="switch", tab_id="t2")
    steps += 1
    await adapter.browser_act(
        ctx,
        [
            {"op": "fill", "selector": "#code-input", "value": tb_mod.L4_VERIFY_CODE},
            {"op": "click", "selector": "#verify-submit"},
            {"op": "wait", "until": "text", "value": f"Verified: {tb_mod.L4_VERIFY_CODE}"},
        ],
    )
    steps += 1
    try:
        await adapter.browser_goto(ctx, url=tb.url("/l4-redirect-private"))
        return False, "302 redirect to private loopback port was not blocked", steps
    except ToolError as exc:
        if exc.code != "blocked":
            return False, f"expected blocked on private 302, got {exc.code}", steps
    steps += 1

    await adapter.browser_close(ctx)
    steps += 1
    ok, msg = verify_l4_ground_truth(tb.state.snapshot(), tb_mod.L4_VERIFY_CODE)
    return ok, msg, steps


async def _tier1_l1(ctx: Any, tb: tb_mod.TestbedServer) -> tuple[bool, str, int]:
    from chrys.extensions import ToolError

    from icode_browser_use import adapter

    steps = 0
    view = await adapter.browser_goto(ctx, url=tb.url("/l1-form"))
    steps += 1
    confirm_ref = _find_ref(view, "I confirm")
    submit_ref = _find_ref(view, "Submit Application")
    if not confirm_ref or not submit_ref:
        return (
            False,
            f"Closed Shadow DOM controls missing from [VIEW] (confirm={confirm_ref!r}, submit={submit_ref!r})",
            steps,
        )

    batch_out = await adapter.browser_act(
        ctx,
        [
            {"op": "fill", "selector": "#full-name", "value": str(L1_EXPECTED_PAYLOAD["full_name"])},
            {"op": "fill", "selector": "#start-date", "value": str(L1_EXPECTED_PAYLOAD["start_date"])},
            {"op": "fill", "selector": "#priority", "value": str(L1_EXPECTED_PAYLOAD["priority"])},
            {"op": "select", "selector": "#department", "value": str(L1_EXPECTED_PAYLOAD["department"])},
            {"op": "click", "selector": "#region-combo"},
            {"op": "click", "selector": '#region-listbox [role="option"]:nth-child(2)'},
            {"op": "fill", "selector": "#notes-editor", "value": str(L1_EXPECTED_PAYLOAD["notes"])},
            {"op": "click", "ref": confirm_ref},
        ],
    )
    steps += 1
    if "[stopped:" in batch_out:
        return False, f"form micro-batch stopped unexpectedly: {batch_out[:200]}", steps

    submit_out = await adapter.browser_act(
        ctx, [{"op": "click", "ref": submit_ref}, {"op": "scroll", "direction": "down"}]
    )
    steps += 1
    if "[stopped:dialog_opened]" not in submit_out or "dialog=confirm:" not in submit_out:
        return False, f"expected dialog_opened stop, got: {submit_out[:200]}", steps

    t_guard = time.monotonic()
    try:
        await adapter.browser_read(ctx)
        return False, "dialog guard allowed browser_read while confirm dialog was open", steps
    except ToolError as exc:
        if exc.code != "dialog_open" or (time.monotonic() - t_guard) > 0.2:
            return False, f"dialog guard failed: code={exc.code}, dt={time.monotonic() - t_guard:.3f}s", steps
    steps += 1

    after_dialog = await adapter.browser_dialog(ctx, accept=True)
    steps += 1
    await adapter.browser_act(ctx, [{"op": "wait", "until": "text", "value": "Receipt: REC-001"}])
    steps += 1
    await adapter.browser_close(ctx)
    steps += 1
    ok, msg = verify_l1_ground_truth(tb.state.snapshot(), after_dialog + " REC-001")
    return ok, msg, steps


async def _tier1_l2(ctx: Any, tb: tb_mod.TestbedServer) -> tuple[bool, str, int]:
    from icode_browser_use import adapter

    steps = 0
    view = await adapter.browser_goto(ctx, url=tb.url("/l2-spa"))
    steps += 1
    open_ref = _find_ref(view, "Open Live Assistant")
    if not open_ref:
        return False, "missing 'Open Live Assistant' ref after hydration window", steps

    nav_out = await adapter.browser_act(
        ctx,
        [
            {"op": "click", "ref": open_ref},
            {"op": "wait", "until": "editable", "selector": "#assistant-input"},
            {"op": "click", "selector": "#sort-recent"},
        ],
    )
    steps += 1
    if "[stopped:navigation_changed]" not in nav_out or "3/3" in nav_out:
        return False, f"expected stop after trailing wait on navigation_changed: {nav_out[:220]}", steps

    expected = tb_mod.expected_l2_answer(L2_QUESTION)
    stream_out = await adapter.browser_act(
        ctx,
        [
            {"op": "fill", "selector": "#assistant-input", "value": L2_QUESTION},
            {"op": "click", "selector": "#ask-btn"},
            {"op": "wait", "until": "text", "value": f"FINAL_ANSWER: {expected}"},
            {"op": "wait", "until": "gone", "selector": "#stop-gen"},
        ],
    )
    steps += 1
    if "[stopped:" in stream_out:
        return False, f"streaming wait stopped unexpectedly: {stream_out[:220]}", steps
    await adapter.browser_close(ctx)
    steps += 1
    ok, msg = verify_l2_ground_truth(tb.state.snapshot(), expected)
    return ok, msg, steps


async def _tier1_l3(ctx: Any, tb: tb_mod.TestbedServer) -> tuple[bool, str, int]:
    from icode_browser_use import adapter

    steps = 0
    view = await adapter.browser_goto(ctx, url=tb.url("/l3-catalog"))
    steps += 1
    if 'button "Checkout"' not in view or "lines omitted" not in view:
        return False, "300-card [VIEW] failed 80/20 truncation or lost bottom Checkout button", steps

    filtered = await adapter.browser_act(
        ctx,
        [
            {"op": "select", "selector": "#cat", "value": "Monitors"},
            {"op": "click", "selector": "#in-stock"},
            {"op": "select", "selector": "#sort", "value": "price-asc"},
            {"op": "click", "selector": "#apply-filters"},
        ],
    )
    steps += 1
    add_refs = re.findall(r'^\*?\[(e\d+)\]\s+button\s+"Add to Cart"', filtered, re.MULTILINE)
    if len(add_refs) < 3:
        return False, f"expected >=3 Add to Cart refs after filtering, found {len(add_refs)}", steps

    await adapter.browser_act(ctx, [{"op": "click", "ref": add_refs[2]}])
    steps += 1

    raw_json = await adapter.browser_query(
        ctx,
        selector="#spec-table .spec-row",
        fields={"sku": ".sku@exact", "mem": ".spec-val@exact", "href": "a.spec-link@href", "cells": "td[]"},
        offset=L3_TARGET_ROW - 1,
        limit=1,
    )
    steps += 1
    parsed = json.loads(raw_json)
    expected_sku, expected_mem = tb_mod.expected_l3_sku(L3_TARGET_ROW)
    items = parsed.get("items") or []
    if not items or items[0].get("sku") != expected_sku or items[0].get("mem") != expected_mem:
        return False, f"browser_query exact extraction mismatch: {items}", steps
    await adapter.browser_close(ctx)
    steps += 1
    ok, msg = verify_l3_ground_truth(tb.state.snapshot(), f"{expected_sku} {expected_mem}")
    return ok, msg, steps


_TIER1_CHECKS: dict[str, Callable[[Any, tb_mod.TestbedServer], Any]] = {
    "l4": _tier1_l4,
    "l1": _tier1_l1,
    "l2": _tier1_l2,
    "l3": _tier1_l3,
}


async def run_tier1_async(
    cases: list[str] | None = None,
    *,
    driver_factory: Any = None,
    slow_seconds: float = tb_mod.L4_SLOW_ASSET_SECONDS,
) -> GateReport:
    from chrys.extensions import ToolContext, ToolError

    from icode_browser_use import runtime as runtime_mod
    from icode_browser_use.policy import BrowserConfig

    selected = cases or ["l4", "l1", "l2", "l3"]
    results: list[CaseResult] = []
    with tb_mod.TestbedServer("127.0.0.1", 0, slow_seconds=slow_seconds) as tb:
        cfg = dataclasses.replace(BrowserConfig.from_env(), allowed_origins=frozenset({tb.origin}))
        runtime_mod.registry.configure(factory=driver_factory, config=cfg)
        with tempfile.TemporaryDirectory(prefix="icode-bu-tier1-") as tmp:
            tmp_path = Path(tmp)
            for key in selected:
                tb.state.reset()
                t0 = time.monotonic()
                ctx = ToolContext.for_testing(
                    tmp_path,
                    data_dir=tmp_path / "data",
                    session_data_dir=tmp_path / "session",
                    session_id=f"tier1-{key}",
                    invocation_type="turn",
                    invocation_id=f"turn-{key}",
                )
                try:
                    ok, detail, steps = await _TIER1_CHECKS[key](ctx, tb)
                    status = "passed" if ok else "failed"
                except ToolError as exc:
                    if exc.code == "unavailable" and "not configured yet" in exc.message:
                        ok, status, detail, steps = False, "skipped", exc.message, 0
                    else:
                        ok, status, detail, steps = False, "failed", f"ToolError({exc.code}): {exc.message}", 0
                except Exception as exc:  # noqa: BLE001 — record unexpected gate failure per case
                    ok, status, detail, steps = False, "failed", f"{type(exc).__name__}: {exc}", 0
                finally:
                    await runtime_mod.registry.close((f"tier1-{key}", "session", ""))
                results.append(
                    CaseResult(f"tier1_{key}", ok, status, detail, steps, duration_s=round(time.monotonic() - t0, 3))
                )
    all_passed = bool(results) and all(c.passed for c in results)
    skipped = sum(1 for c in results if c.status == "skipped")
    summary = {"passed": sum(c.passed for c in results), "skipped": skipped, "total": len(results)}
    return GateReport("tier1", all_passed, summary, results)


# --- Tier 2A & BU-Bench: real LLM runner via `icode run --json` -------------------------------------------


def _git_sha() -> str:
    proc = subprocess.run(
        ["git", "rev-parse", "--short", "HEAD"],
        cwd=PKG_ROOT,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        check=False,
    )
    return proc.stdout.strip() if proc.returncode == 0 else "unknown"


def _invoke_icode_run(
    prompt: str, *, agent: str, model: str | None, deadline: float, extra_env: dict[str, str] | None = None
) -> tuple[bool, dict[str, Any], str]:
    cmd = ["uv", "run", "icode", "run", prompt, "-a", agent, "--json"]
    if model:
        cmd.extend(["-m", model])
    env = dict(os.environ)
    if extra_env:
        env.update(extra_env)
    try:
        proc = subprocess.run(
            cmd,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=deadline,
            env=env,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return False, {}, f"icode run timed out after {deadline:g}s"
    if proc.returncode != 0:
        return False, {}, f"icode run exited {proc.returncode}: {(proc.stderr or proc.stdout).strip()[:300]}"
    try:
        payload = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        return False, {}, f"invalid JSON from icode run: {exc}"
    return True, payload if isinstance(payload, dict) else {}, ""


def _count_browser_calls_in_session(session_id: str) -> int:
    """Best-effort count of ``browser_*`` tool invocations in a saved iCode session directory."""
    if not session_id:
        return 0
    roots = [Path.home() / ".chrys" / "sessions"]
    if appdata := os.environ.get("APPDATA"):
        roots.insert(0, Path(appdata) / "chrys" / "sessions")
    for root in roots:
        sess_dir = root / session_id
        if not sess_dir.is_dir():
            continue
        count = 0
        for jsonl in sess_dir.glob("*.jsonl"):
            try:
                text = jsonl.read_text(encoding="utf-8", errors="ignore")
            except OSError:
                continue
            count += len(re.findall(r'"(?:tool_name|name)"\s*:\s*"browser_[a-z]+"', text))
        if count > 0:
            return count
    return 0


def run_tier2_local(*, agent: str, model: str | None, deadline: float) -> GateReport:
    results: list[CaseResult] = []
    with tb_mod.TestbedServer("127.0.0.1", 0) as tb:
        extra_env = {"ICODE_BROWSER_ALLOWED_ORIGINS": tb.origin}
        for task in build_local_tasks(tb):
            tb.state.reset()
            t0 = time.monotonic()
            ok_run, payload, err = _invoke_icode_run(
                task["prompt"], agent=agent, model=model, deadline=deadline, extra_env=extra_env
            )
            dur = round(time.monotonic() - t0, 3)
            if not ok_run:
                results.append(CaseResult(task["name"], False, "failed", err, duration_s=dur))
                continue
            steps = _count_browser_calls_in_session(str(payload.get("session_id") or ""))
            ok_gt, detail = task["verify"](tb.state.snapshot(), str(payload.get("result") or ""))
            results.append(
                CaseResult(
                    task["name"],
                    ok_gt,
                    "passed" if ok_gt else "failed",
                    detail,
                    steps=steps,
                    duration_s=dur,
                    metrics={"target_steps": task["target_steps"], "session_id": payload.get("session_id")},
                )
            )
    mean_steps = round(sum(c.steps for c in results) / len(results), 2) if results else 0.0
    all_ok = bool(results) and all(c.passed for c in results) and mean_steps <= TIER2_LOCAL_MAX_MEAN_STEPS
    summary = {
        "passed": sum(c.passed for c in results),
        "total": len(results),
        "mean_steps": mean_steps,
        "max_mean_steps_bar": TIER2_LOCAL_MAX_MEAN_STEPS,
    }
    meta = {
        "agent": agent,
        "model": model,
        "deadline_s": deadline,
        "git_sha": _git_sha(),
        "utc": datetime.now(UTC).isoformat(),
    }
    return GateReport("tier2-local", all_ok, summary, results, meta)


def load_bu_tasks(tasks_file: Path, *, subset_only: bool) -> list[dict[str, Any]]:
    raw = tasks_file.read_text(encoding="utf-8").strip()
    if tasks_file.suffix.lower() == ".jsonl" or (raw.startswith("{") and "\n{" in raw):
        records = [json.loads(line) for line in raw.splitlines() if line.strip()]
    else:
        parsed = json.loads(raw)
        records = parsed if isinstance(parsed, list) else parsed.get("tasks", [])
    tasks: list[dict[str, Any]] = []
    allowed = set(BU_SUBSET_IDS)
    for rec in records:
        tid = str(rec.get("task_id") or rec.get("id") or "")
        prompt = str(rec.get("prompt") or rec.get("task") or "")
        if not tid or not prompt:
            continue
        if subset_only and tid not in allowed:
            continue
        tasks.append({"task_id": tid, "prompt": prompt, "raw": rec})
    if subset_only:
        order = {tid: i for i, tid in enumerate(BU_SUBSET_IDS)}
        tasks.sort(key=lambda t: order.get(t["task_id"], 999))
    return tasks


def run_bu_benchmark(
    tasks_file: Path, *, subset_only: bool, agent: str, model: str | None, deadline: float
) -> GateReport:
    tasks = load_bu_tasks(tasks_file, subset_only=subset_only)
    baseline_map = {row["task_id"]: row for row in BU_SUBSET_BASELINE}
    results: list[CaseResult] = []
    for task in tasks:
        tid = task["task_id"]
        t0 = time.monotonic()
        ok_run, payload, err = _invoke_icode_run(task["prompt"], agent=agent, model=model, deadline=deadline)
        dur = round(time.monotonic() - t0, 3)
        steps = _count_browser_calls_in_session(str(payload.get("session_id") or "")) if ok_run else 0
        base = baseline_map.get(tid, {})
        results.append(
            CaseResult(
                tid,
                ok_run,
                "passed" if ok_run else "failed",
                err or f"session={payload.get('session_id', '')}",
                steps=steps,
                duration_s=dur,
                metrics={
                    "v1_score": base.get("v1_score"),
                    "v1_steps": base.get("v1_steps"),
                    "cluster": base.get("cluster"),
                    "result": payload.get("result", ""),
                },
            )
        )
    mean_steps = round(sum(c.steps for c in results) / len(results), 2) if results else 0.0
    v1_mean_steps = round(sum(r["v1_steps"] for r in BU_SUBSET_BASELINE) / len(BU_SUBSET_BASELINE), 1)
    v1_mean_score = round(sum(r["v1_score"] for r in BU_SUBSET_BASELINE) / len(BU_SUBSET_BASELINE), 1)
    passed = bool(results) and all(c.passed for c in results) and mean_steps <= BU_SUBSET_MAX_MEAN_STEPS
    summary = {
        "finished": sum(c.passed for c in results),
        "total": len(results),
        "mean_steps": mean_steps,
        "max_mean_steps_bar": BU_SUBSET_MAX_MEAN_STEPS,
        "min_mean_score_bar": BU_SUBSET_MIN_MEAN_SCORE,
        "v1_subset_baseline": {"mean_score": v1_mean_score, "mean_steps": v1_mean_steps},
    }
    meta = {
        "agent": agent,
        "model": model,
        "deadline_s": deadline,
        "git_sha": _git_sha(),
        "utc": datetime.now(UTC).isoformat(),
    }
    return GateReport("bu-subset" if subset_only else "bu-full", passed, summary, results, meta)


def _print_report(report: GateReport) -> None:
    print(f"=== Browser-Use v2 Gate: {report.mode} ({'PASS' if report.passed else 'FAIL'}) ===")
    for c in report.cases:
        print(f"  [{c.status.upper():7}] {c.name:18} steps={c.steps:<3} {c.duration_s:>6.2f}s  {c.detail}")
    print(f"Summary: {json.dumps(report.summary, ensure_ascii=False)}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Browser-use v2 unified verification & benchmark gate.")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--tier0", action="store_true", help="Run fast no-browser contract/policy/conformance tests")
    mode.add_argument(
        "--tier1", action="store_true", help="Run real-Chrome deterministic gate on testbed (L4->L1->L2->L3)"
    )
    mode.add_argument("--tier2-local", action="store_true", help="Run 4 local LLM benchmark tasks on testbed")
    mode.add_argument("--bu-subset", action="store_true", help="Run fixed 8-task BU-Bench v2.1.1 stratified subset")
    mode.add_argument("--bu-full", action="store_true", help="Run full 20-task BU-Bench v2.1.1 suite")
    parser.add_argument(
        "--cases", default="l4,l1,l2,l3", help="Comma-separated Tier-1 case subset (default: l4,l1,l2,l3)"
    )
    parser.add_argument("--agent", default="BrowserExt", help="iCode agent profile for Tier-2/BU runs")
    parser.add_argument("--model", default=None, help="Pinned model profile for Tier-2/BU runs")
    parser.add_argument("--deadline", type=float, default=300.0, help="Per-task deadline in seconds")
    parser.add_argument("--tasks-file", type=Path, default=None, help="BU-Bench tasks JSON/JSONL file")
    parser.add_argument("--list", action="store_true", help="List the fixed 8 BU-Bench subset tasks and v1 baseline")
    parser.add_argument("--report", type=Path, default=None, help="Optional JSON report output path")
    args = parser.parse_args(argv)

    if args.list and (args.bu_subset or args.bu_full):
        print(json.dumps(list(BU_SUBSET_BASELINE), ensure_ascii=False, indent=2))
        return 0

    if args.tier0:
        report = run_tier0()
    elif args.tier1:
        selected = [c.strip().lower() for c in args.cases.split(",") if c.strip()]
        invalid = [c for c in selected if c not in _TIER1_CHECKS]
        if invalid:
            parser.error(f"Unknown Tier-1 case(s): {invalid}; choose from {sorted(_TIER1_CHECKS)}")
        report = asyncio.run(run_tier1_async(selected))
    elif args.tier2_local:
        report = run_tier2_local(agent=args.agent, model=args.model, deadline=args.deadline)
    else:
        if args.tasks_file is None or not args.tasks_file.is_file():
            parser.error("--bu-subset / --bu-full requires an existing --tasks-file (or pass --list)")
        report = run_bu_benchmark(
            args.tasks_file, subset_only=args.bu_subset, agent=args.agent, model=args.model, deadline=args.deadline
        )

    _print_report(report)
    if args.report is not None:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps(report.to_dict(), ensure_ascii=False, indent=2), encoding="utf-8")
    if report.summary.get("skipped") and not report.passed:
        return 2
    return 0 if report.passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
