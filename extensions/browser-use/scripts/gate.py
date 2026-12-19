# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Unified browser-use v2 verification & benchmark gate (Tier 0 / Tier 1 / Tier 2A / BU-Bench).

One build-once runner serving all gates so no ad-hoc smoke scripts accumulate:
- ``--tier0``: plugin pytest suite, including Chrome and Node checks when installed.
- ``--tier1``: deterministic real-Chrome gate against per-case isolated ``scripts/testbed.py`` (L4 -> L1 -> L2 -> L3).
- ``--tier2-local``: local 4-task real LLM benchmark via ``python -m chrys run --json`` (bar: 100% pass, mean <= 6 steps).
- ``--bu-subset`` / ``--bu-full``: internal 8/20-task regression sets (bar: >= 40 score, <= 45 steps).
"""

from __future__ import annotations

import argparse
import asyncio
import dataclasses
import hashlib
import importlib.util
import json
import os
import re
import shlex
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
REPO_ROOT = PKG_ROOT.parents[1]
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))
if str(PKG_ROOT / "src") not in sys.path:
    sys.path.insert(0, str(PKG_ROOT / "src"))

import testbed as tb_mod

TIER2_LOCAL_MAX_MEAN_STEPS = 6.0
BU_SUBSET_MIN_MEAN_SCORE = 40.0
BU_SUBSET_MAX_MEAN_STEPS = 45.0
BU_FULL_TASK_COUNT = 20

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


@dataclass(frozen=True)
class SessionEvidence:
    """Structured browser tool + batch-step evidence parsed from a host session directory."""

    events_file: Path
    event_count: int
    browser_calls: int
    successful_tools: tuple[str, ...]
    issues: tuple[str, ...]
    trajectory_sha256: str
    failure_kinds: dict[str, int] = field(default_factory=dict)
    step_failure_kinds: dict[str, int] = field(default_factory=dict)

    @property
    def complete(self) -> bool:
        return not self.issues and any(tool != "browser_close" for tool in self.successful_tools)


@dataclass(frozen=True)
class JudgeOutcome:
    """Isolated per-task judge result so a timeout or parse failure never aborts a batch."""

    status: str  # judged | judge_timeout | judge_error | unjudged
    score: float | None = None
    detail: str = ""


@dataclass
class CaseResult:
    name: str
    passed: bool
    status: str = "passed"  # passed | failed | skipped | unjudged
    detail: str = ""
    steps: int | None = None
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


RunFn = Callable[[str, str, str | None, float, dict[str, str] | None], tuple[bool, dict[str, Any], str]]
JudgeFn = Callable[[dict[str, Any], dict[str, Any]], float | None]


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
    if not receipt or receipt not in result_text:
        return False, f"observed answer missing receipt {receipt!r}"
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
    if len(verifications) != 1 or verifications[0].get("valid") is not True:
        return False, f"no valid verification submitted (got {verifications})"
    if tb_mod.L4_VERIFY_CODE not in result_text:
        return False, f"final answer missing code {tb_mod.L4_VERIFY_CODE!r}"
    return True, f"code={tb_mod.L4_VERIFY_CODE} verified"


def build_local_task(name: str, tb: tb_mod.TestbedServer) -> dict[str, Any]:
    """Build one Tier-2A local LLM benchmark task bound to *tb*'s isolated origin."""
    sku_row = L3_TARGET_ROW
    specs: dict[str, dict[str, Any]] = {
        "l1_batch_form": {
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
        "l2_dynamic_spa": {
            "name": "l2_dynamic_spa",
            "target_steps": 5,
            "prompt": (
                f"Open {tb.url('/l2-spa')}. Click 'Open Live Assistant', wait for the Question input "
                f"to become editable, submit the question '{L2_QUESTION}', wait until streaming finishes, "
                "and report the exact FINAL_ANSWER code."
            ),
            "verify": verify_l2_ground_truth,
        },
        "l3_dense_catalog": {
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
        "l4_lifecycle": {
            "name": "l4_lifecycle",
            "target_steps": 5,
            "prompt": (
                f"Open {tb.url('/l4-slow-asset')}, read the Verification Code shown on the page, click "
                "'Open Verification Popup', switch to the new tab, submit the verification code, close "
                "the browser, and report the code."
            ),
            "verify": verify_l4_ground_truth,
        },
    }
    return specs[name]


LOCAL_TASK_ORDER: tuple[str, ...] = ("l1_batch_form", "l2_dynamic_spa", "l3_dense_catalog", "l4_lifecycle")


def build_local_tasks(tb: tb_mod.TestbedServer) -> list[dict[str, Any]]:
    """Build all 4 Tier-2A local tasks against *tb* (convenience helper for inspection/tests)."""
    return [build_local_task(name, tb) for name in LOCAL_TASK_ORDER]


# --- Tier 0: plugin suite including browser and Node tests when installed ----------------------------------


def run_tier0() -> GateReport:
    t0 = time.monotonic()
    cmd = [sys.executable, "-m", "pytest", str(PKG_ROOT / "tests"), "-p", "no:cacheprovider", "-q", "-rsfE"]
    if importlib.util.find_spec("xdist") is not None:
        cmd.append("-n0")
    env = dict(os.environ)
    extra_paths = [str(PKG_ROOT / "src"), str(REPO_ROOT / "src")]
    if env.get("PYTHONPATH"):
        extra_paths.append(env["PYTHONPATH"])
    env["PYTHONPATH"] = os.pathsep.join(extra_paths)
    proc = subprocess.run(cmd, stdin=subprocess.DEVNULL, capture_output=True, text=True, env=env, check=False)
    dur = round(time.monotonic() - t0, 3)
    lines = (proc.stdout + "\n" + proc.stderr).strip().splitlines()
    failures = [line for line in lines if line.startswith(("FAILED ", "ERROR ", "SKIPPED "))]
    tail = [*failures, *lines[-1:]] if failures else lines[-3:]
    passed = proc.returncode == 0
    case = CaseResult(
        "tier0_pytest",
        passed,
        "passed" if passed else "failed",
        " | ".join(tail),
        steps=0,
        duration_s=dur,
        metrics={"python": sys.version.split()[0], "exit_code": proc.returncode, "test_diagnostics": failures},
    )
    return GateReport("tier0", passed, {"passed": int(passed), "total": 1, "duration_s": dur}, [case])


# --- Tier 1: deterministic real-Chrome gate against per-case isolated TestbedServer -----------------------


async def _tier1_l4(ctx: Any, tb: tb_mod.TestbedServer) -> tuple[bool, str, int]:
    from chrys.extensions import ToolError

    from icode_browser_use import adapter
    from icode_browser_use.protocol import ActionStep

    steps = 0
    # Warm up the owned Chrome process before timing /l4-slow-asset so cold OS boot time does not pollute nav latency.
    await adapter.browser_goto(ctx, url=tb.url("/api/state"))
    t0 = time.monotonic()
    out = await adapter.browser_goto(ctx, url=tb.url("/l4-slow-asset"))
    steps += 1
    elapsed = time.monotonic() - t0
    if elapsed > 2.5 or tb_mod.L4_VERIFY_CODE not in await adapter.browser_read(ctx, mode="text"):
        return False, f"slow-asset ready too slow ({elapsed:.2f}s) or missing verify code", steps
    steps += 1
    # Interactive navigation and the completion of the fast image burst are distinct observations.
    asset_deadline = time.monotonic() + 2.5
    while tb.state.snapshot()["asset_requests"] < 20 and time.monotonic() < asset_deadline:
        await asyncio.sleep(0.025)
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

    await adapter.browser_dialog(ctx, accept=True)
    steps += 1
    wait_out = await adapter.browser_act(ctx, [{"op": "wait", "until": "text", "value": "Receipt: REC-001"}])
    steps += 1
    if "[stopped:" in wait_out:
        return False, f"receipt wait failed: {wait_out[:200]}", steps
    observed_text = await adapter.browser_read(ctx, mode="text")
    steps += 1
    ok, msg = verify_l1_ground_truth(tb.state.snapshot(), observed_text)
    if not ok:
        return False, msg, steps

    # Verify ?mode=drop commits once and drops the connection without double-submitting.
    drop_view = await adapter.browser_goto(ctx, url=tb.url("/l1-form?mode=drop"))
    steps += 1
    drop_confirm = _find_ref(drop_view, "I confirm")
    drop_submit = _find_ref(drop_view, "Submit Application")
    if not drop_confirm or not drop_submit:
        return False, "Closed Shadow DOM controls missing on ?mode=drop page", steps
    await adapter.browser_act(
        ctx, [{"op": "fill", "selector": "#full-name", "value": "Drop Probe"}, {"op": "click", "ref": drop_confirm}]
    )
    steps += 1
    await adapter.browser_act(ctx, [{"op": "click", "ref": drop_submit}])
    steps += 1
    await adapter.browser_dialog(ctx, accept=True)
    steps += 1
    drop_wait = await adapter.browser_act(ctx, [{"op": "wait", "until": "text", "value": "Submission dropped"}])
    steps += 1
    if "[stopped:" in drop_wait or len(tb.state.snapshot()["l1_drop_submissions"]) != 1:
        return (
            False,
            f"expected 1 drop submission without retry, got {tb.state.snapshot()['l1_drop_submissions']}",
            steps,
        )

    return True, f"{msg}; drop=1 verified", steps


async def _tier1_l2(ctx: Any, tb: tb_mod.TestbedServer) -> tuple[bool, str, int]:
    from icode_browser_use import adapter

    steps = 0
    view = await adapter.browser_goto(ctx, url=tb.url("/l2-spa"))
    steps += 1
    sort_ref = _find_ref(view, "Sort Recent")
    open_ref = _find_ref(view, "Open Live Assistant")
    if not sort_ref or not open_ref:
        return False, "missing home refs after hydration window", steps

    # Pure ?query sync (#sort-recent) must NOT stop the micro-batch before clicking Open Live Assistant,
    # whereas pushState (/l2-spa/assistant) stops right after the 1 trailing wait (never running step 4).
    nav_out = await adapter.browser_act(
        ctx,
        [
            {"op": "click", "ref": sort_ref},
            {"op": "click", "ref": open_ref},
            {"op": "wait", "until": "editable", "selector": "#assistant-input"},
            {"op": "scroll", "direction": "down"},
        ],
    )
    steps += 1
    if "[stopped:navigation_changed]" not in nav_out or "3/4 ok wait" not in nav_out or "4/4" in nav_out:
        return False, f"expected query pass-through + stop after trailing wait: {nav_out[:240]}", steps
    if not re.search(r"(?m)^\*\[e\d+\] textbox ", nav_out):
        return False, "new question input was not marked in the same-document view", steps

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
    observed_text = await adapter.browser_read(ctx, mode="text")
    steps += 1
    ok, msg = verify_l2_ground_truth(tb.state.snapshot(), observed_text)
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

    # Verify scrolling triggers the lazy-load feed (>20 items).
    await adapter.browser_act(
        ctx, [{"op": "scroll", "selector": "#checkout-btn"}, {"op": "wait", "until": "text", "value": "Lazy Item #21"}]
    )
    steps += 1
    lazy_parsed = json.loads(await adapter.browser_query(ctx, selector="#lazy-feed li", limit=5))
    steps += 1
    if lazy_parsed.get("total_matched", 0) <= 20:
        return False, f"lazy feed did not append past 20 items: {lazy_parsed}", steps

    ok, msg = verify_l3_ground_truth(tb.state.snapshot(), f"{items[0]['sku']} {items[0]['mem']}")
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

    from icode_browser_use import adapter
    from icode_browser_use import runtime as runtime_mod
    from icode_browser_use.policy import BrowserConfig

    selected = cases or ["l4", "l1", "l2", "l3"]
    results: list[CaseResult] = []
    with tempfile.TemporaryDirectory(prefix="icode-bu-tier1-") as tmp:
        tmp_path = Path(tmp)
        for key in selected:
            # Give every case its own ephemeral server & origin so late requests cannot bleed across cases.
            with tb_mod.TestbedServer("127.0.0.1", 0, slow_seconds=slow_seconds) as tb:
                cfg = dataclasses.replace(BrowserConfig.from_env(), allowed_origins=frozenset({tb.origin}))
                runtime_mod.registry.configure(factory=driver_factory, config=cfg)
                t0 = time.monotonic()
                ctx = ToolContext.for_testing(
                    tmp_path,
                    data_dir=tmp_path / "data",
                    session_data_dir=tmp_path / f"session-{key}",
                    session_id=f"tier1-{key}",
                    invocation_type="turn",
                    invocation_id=f"turn-{key}",
                )
                cleanup_error = ""
                steps = None
                ok = False
                try:
                    ok, detail, steps = await _TIER1_CHECKS[key](ctx, tb)
                    status = "passed" if ok else "failed"
                except ToolError as exc:
                    if exc.code == "unavailable" and "not configured yet" in exc.message:
                        ok, status, detail, steps = False, "skipped", exc.message, 0
                    else:
                        ok, status, detail, steps = False, "failed", f"ToolError({exc.code}): {exc.message}", None
                except Exception as exc:  # noqa: BLE001 — record unexpected gate failure per case
                    ok, status, detail, steps = False, "failed", f"{type(exc).__name__}: {exc}", None
                finally:
                    try:
                        # A single close through the public tool keeps teardown separate from task truth.
                        await adapter.browser_close(ctx)
                        if ok and steps is not None:
                            steps += 1
                    except Exception as exc:  # noqa: BLE001 — preserve the case even when teardown fails
                        cleanup_error = f"{type(exc).__name__}: {exc}"
                results.append(
                    CaseResult(
                        f"tier1_{key}",
                        ok and not cleanup_error,
                        "failed" if cleanup_error else status,
                        f"{detail} | cleanup: {cleanup_error}" if cleanup_error else detail,
                        steps=steps,
                        duration_s=round(time.monotonic() - t0, 3),
                        metrics={
                            "origin": tb.origin,
                            "task_status": status,
                            "cleanup_status": "failed" if cleanup_error else "passed",
                        },
                    )
                )
                if cleanup_error:
                    for pending in selected[len(results) :]:
                        results.append(CaseResult(f"tier1_{pending}", False, "blocked", "Earlier cleanup failed"))
                    break
    all_passed = bool(results) and all(c.passed for c in results)
    skipped = sum(1 for c in results if c.status == "skipped")
    summary = {"passed": sum(c.passed for c in results), "skipped": skipped, "total": len(results)}
    return GateReport("tier1", all_passed, summary, results)


# --- Tier 2A & BU-Bench: pinned host runner, real trajectory evidence & judge scoring ---------------------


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


def _pinned_env(extra_env: dict[str, str] | None = None) -> dict[str, str]:
    env = dict(os.environ)
    pinned = [str(PKG_ROOT / "src"), str(REPO_ROOT / "src")]
    if env.get("PYTHONPATH"):
        pinned.append(env["PYTHONPATH"])
    env["PYTHONPATH"] = os.pathsep.join(pinned)
    if extra_env:
        env.update(extra_env)
    return env


def preflight_check(agent: str) -> dict[str, Any]:
    """Verify the pinned checkout's ``chrys``, ``browser`` entry point, and *agent* profile match this tree."""
    import chrys
    from chrys.service.extensions import discover_extensions
    from chrys.service.profiles.agents.registry import AgentProfileRegistry, resolve_profile_selector

    import icode_browser_use

    ext_file = Path(icode_browser_use.__file__ or "").resolve()
    expected_ext = (PKG_ROOT / "src" / "icode_browser_use").resolve()
    if expected_ext not in ext_file.parents:
        raise RuntimeError(f"icode_browser_use resolved to {ext_file}, outside this checkout ({expected_ext}).")
    chrys_file = Path(chrys.__file__ or "").resolve()
    expected_chrys = (REPO_ROOT / "src" / "chrys").resolve()
    if expected_chrys not in chrys_file.parents:
        raise RuntimeError(f"chrys resolved to {chrys_file}, outside this checkout ({expected_chrys}).")

    catalog = discover_extensions()
    source = catalog.sources.get("browser")
    if source is None:
        raise RuntimeError("Extension 'browser' is not discoverable via chrys.extensions entry points or user dir.")
    if source.entry_point is None and (source.path is None or source.path.resolve() != ext_file):
        raise RuntimeError("The browser file extension is not the checked-out browser entry point.")
    if source.entry_point is not None and source.entry_point.value != "icode_browser_use:extension":
        raise RuntimeError(
            f"Extension 'browser' entry point is {source.entry_point.value!r}, expected 'icode_browser_use:extension' "
            "(an older v1 wheel may still be installed in this environment)."
        )

    profiles = AgentProfileRegistry()
    profiles.load_all_readonly()
    profile = resolve_profile_selector(profiles.list_profiles(), agent)
    if profile is None:
        raise RuntimeError(f"Agent profile {agent!r} not found.")
    if "browser" not in profile.extensions:
        raise RuntimeError(f"Agent profile {profile.name!r} does not enable extension 'browser'.")

    return {
        "repo_root": str(REPO_ROOT),
        "chrys_file": str(chrys_file),
        "extension_file": str(ext_file),
        "extension_source": source.location,
        "git_sha": _git_sha(),
        "agent": profile.name,
    }


def _icode_cli_cmd(*args: str) -> list[str]:
    """Build the pinned ``icode`` CLI command using the real module entry point (``chrys.app.cli.app``)."""
    return [sys.executable, "-m", "chrys.app.cli.app", *args]


_STEP_ERROR_CODE_RE = re.compile(
    r"\b\d+/\d+\s+(?:error|uncertain)\s+\S+(?:\s+[^|]+?)?\s*"
    r"\[(bad_request|not_found|stale_ref|occluded|dialog_open|blocked|timeout|unavailable)\]"
)
_DELIVERY_WRAPUP_PROMPT = (
    "Exploration time budget has ended. Stop browsing immediately and output your final structured answer "
    "using ONLY the verified evidence already gathered in this session. State any incomplete coverage honestly."
)


def _snapshot_session_dirs(sessions_dir: Path | None) -> frozenset[str]:
    """Return existing session directory names under *sessions_dir* before an attempt begins."""
    if sessions_dir is None or not sessions_dir.is_dir():
        return frozenset()
    return frozenset(p.name for p in sessions_dir.iterdir() if p.is_dir())


def _discover_latest_session_id(sessions_dir: Path, *, exclude: frozenset[str] = frozenset()) -> str:
    """Return the most recently modified new session folder under *sessions_dir* (ignoring *exclude*)."""
    if not sessions_dir.is_dir():
        return ""
    candidates = [
        p.parents[1]
        for p in sessions_dir.glob("*/trajectory/events.jsonl")
        if p.is_file() and p.parents[1].name not in exclude
    ]
    if not candidates:
        return ""
    latest = max(candidates, key=lambda p: p.stat().st_mtime)
    return latest.name


def split_delivery_budget(deadline: float, delivery_window: float) -> tuple[float, float]:
    """Partition *deadline* into ``(explore_budget, wrap_budget)`` so total time never exceeds *deadline*."""
    if delivery_window <= 0:
        return deadline, 0.0
    if deadline <= 0 or delivery_window >= deadline:
        raise ValueError(f"delivery_window ({delivery_window:g}s) must be strictly less than deadline ({deadline:g}s).")
    return deadline - delivery_window, delivery_window


def _read_step_failure_kinds(session_dir: Path) -> dict[str, int]:
    """Extract sub-step error codes (``[occluded]``, ``[timeout]``, ...) from ``browser_act`` tool results."""
    step_failures: dict[str, int] = {}
    session_file = next(
        (p for name in ("session.json", "session.recovery.json") if (p := session_dir / name).is_file()), None
    )
    if session_file is None:
        return step_failures
    try:
        state = json.loads(session_file.read_text(encoding="utf-8"))
        messages = state.get("state", {}).get("messages", [])
    except OSError, ValueError, AttributeError:
        return step_failures
    call_names: dict[str, str] = {}
    for msg in messages:
        if not isinstance(msg, dict):
            continue
        for item in msg.get("contents") or ():
            if not isinstance(item, dict):
                continue
            kind = item.get("type")
            if kind == "function_call":
                call_names[str(item.get("call_id") or "")] = str(item.get("name") or "")
            elif kind == "function_result":
                name = call_names.get(str(item.get("call_id") or ""), "")
                if name and name != "browser_act":
                    continue
                val = item.get("result")
                if not isinstance(val, str) or "[STEPS]" not in val:
                    continue
                for line in val.splitlines():
                    if line.startswith("[STEPS] "):
                        for code in _STEP_ERROR_CODE_RE.findall(line):
                            step_failures[code] = step_failures.get(code, 0) + 1
    return step_failures


def _invoke_icode_run(
    prompt: str,
    agent: str,
    model: str | None,
    deadline: float,
    extra_env: dict[str, str] | None = None,
    *,
    session_id: str = "",
) -> tuple[bool, dict[str, Any], str]:
    cmd = _icode_cli_cmd("run", prompt, "-a", agent, "--json")
    if model:
        cmd.extend(["-m", model])
    if session_id:
        cmd.extend(["-s", session_id])
    try:
        proc = subprocess.run(
            cmd,
            cwd=REPO_ROOT,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=deadline,
            env=_pinned_env(extra_env),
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


def _invoke_with_delivery_window(
    prompt: str,
    agent: str,
    model: str | None,
    deadline: float,
    delivery_window: float,
    sessions_dir: Path,
    extra_env: dict[str, str] | None = None,
) -> tuple[bool, dict[str, Any], str, bool]:
    """Run exploration within ``deadline - delivery_window`` and reserve ``delivery_window`` to emit a final answer."""
    explore_budget, wrap_budget = split_delivery_budget(deadline, delivery_window)
    env = dict(extra_env or {})
    env["CHRYS_SESSION_ROOT_DIR"] = str(sessions_dir.parent if sessions_dir.name == "sessions" else sessions_dir)
    actual_sessions = Path(env["CHRYS_SESSION_ROOT_DIR"]) / "sessions"
    before_sessions = _snapshot_session_dirs(actual_sessions)
    budgeted_prompt = (
        f"{prompt}\n\n[Execution budget: stop exploring before {int(explore_budget)}s and deliver your verified findings.]"
        if wrap_budget > 0
        else prompt
    )
    ok, payload, err = _invoke_icode_run(budgeted_prompt, agent, model, explore_budget, env)
    if ok or wrap_budget <= 0 or "timed out" not in err.lower():
        return ok, payload, err, False
    sid = str(payload.get("session_id") or "") or _discover_latest_session_id(actual_sessions, exclude=before_sessions)
    if not sid:
        return False, {}, err, False
    wrap_ok, wrap_payload, wrap_err = _invoke_icode_run(
        _DELIVERY_WRAPUP_PROMPT, agent, model, wrap_budget, env, session_id=sid
    )
    if wrap_ok:
        wrap_payload.setdefault("session_id", sid)
        return True, wrap_payload, "", True
    return False, {"session_id": sid}, f"{err}; delivery wrap-up failed: {wrap_err}", True


def _resolve_host_sessions_dir() -> Path:
    from chrys.foundation.config.settings import resolve_sessions_dir

    return resolve_sessions_dir(create=False)


def _session_short_id(session_id: str) -> str:
    safe_id = session_id.replace("/", "_").replace("\\", "_").replace("-", "")
    return safe_id[:12]


def read_session_browser_evidence(session_id: str, *, sessions_dir: Path | None = None) -> SessionEvidence | None:
    """Read structured ``tool.operation.*`` browser events from ``<sessions_dir>/<short_id>/trajectory/events.jsonl``.

    Returns ``None`` whenever the trajectory evidence file is missing, unreadable, or contains no valid
    event records so callers fail closed instead of misreporting missing evidence as ``0`` steps.
    """
    if not session_id:
        return None
    base = sessions_dir if sessions_dir is not None else _resolve_host_sessions_dir()
    short_id = _session_short_id(session_id)
    candidates = [base / short_id / "trajectory" / "events.jsonl"]
    if short_id != session_id:
        candidates.append(base / session_id / "trajectory" / "events.jsonl")
    events_file = next((p for p in candidates if p.is_file()), None)
    if events_file is None:
        return None

    try:
        lines = events_file.read_text(encoding="utf-8").splitlines()
    except OSError, UnicodeError:
        return None
    return _browser_operations(lines, events_file, session_id)


def _browser_operations(lines: list[str], path: Path, session_id: str) -> SessionEvidence | None:
    """Pair host operations in log order. Keep diagnostic evidence separate from eligibility to score."""
    from icode_browser_use.policy import TOOL_SPECS

    starts: dict[str, str] = {}
    ended: set[str] = set()
    issues: set[str] = set()
    successes: list[str] = []
    failures: dict[str, int] = {}
    records = 0
    identity = ""
    for line in lines:
        if not line.strip():
            continue
        try:
            record = json.loads(line)
        except ValueError:
            issues.add("invalid_json")
            continue
        if not isinstance(record, dict):
            issues.add("invalid_event")
            continue
        records += 1
        sid = record.get("session_id")
        if (
            not isinstance(sid, str)
            or not sid
            or (sid != session_id and _session_short_id(sid) != session_id)
            or (identity and sid != identity)
        ):
            issues.add("session_mismatch")
            continue
        identity = sid
        event = record.get("event_type")
        if event not in ("tool.operation.started", "tool.operation.finished"):
            continue
        payload = record.get("payload")
        op = record.get("operation_id")
        if not isinstance(payload, dict) or not isinstance(op, str) or not op:
            issues.add("invalid_operation")
            continue
        if event == "tool.operation.started":
            if op in starts:
                issues.add("duplicate_start")
                continue
            name = payload.get("tool_name")
            browser = isinstance(name, str) and name in TOOL_SPECS
            if browser != (payload.get("tool_kind") == "extension.browser"):
                issues.add("tool_mismatch")
            starts[op] = name if browser else ""
            continue
        if op not in starts or op in ended:
            issues.add("unpaired_finish")
            continue
        ended.add(op)
        if not (tool := starts[op]):
            continue
        outcome = payload.get("outcome")
        if payload.get("abandoned"):
            issues.add("abandoned")
        elif outcome == "success" and not payload.get("error_kind") and not payload.get("timed_out"):
            successes.append(tool)
        elif isinstance(outcome, str) and outcome:
            kind = str(payload.get("error_kind") or outcome)
            failures[kind] = failures.get(kind, 0) + 1
        else:
            issues.add("missing_outcome")
    if any(name and op not in ended for op, name in starts.items()):
        issues.add("unfinished")
    calls = sum(bool(name) for name in starts.values())
    if not calls:
        return None
    return SessionEvidence(
        path,
        records,
        calls,
        tuple(successes),
        tuple(sorted(issues)),
        hashlib.sha256("\n".join(lines).encode()).hexdigest(),
        failures,
        _read_step_failure_kinds(path.parents[1]),
    )


def _evidence_error(session_id: str, evidence: SessionEvidence | None) -> str:
    if evidence is None:
        return f"missing trajectory evidence for session {session_id!r}"
    return f"Incomplete browser operations: {evidence.issues or ('no_success',)}"


def _split_command(raw: str) -> list[str]:
    tokens = shlex.split(raw, posix=(os.name != "nt"))
    if os.name != "nt":
        return tokens
    return [t[1:-1] if len(t) >= 2 and t[0] == t[-1] and t[0] in {'"', "'"} else t for t in tokens]


def _invoke_judge_cmd(
    judge_cmd: str, task: dict[str, Any], run_info: dict[str, Any], *, timeout: float = 120.0
) -> JudgeOutcome:
    cmd = _split_command(judge_cmd)
    payload = json.dumps({"task": task, "run": run_info}, ensure_ascii=False)
    try:
        proc = subprocess.run(cmd, input=payload, capture_output=True, text=True, timeout=timeout, check=False)
    except subprocess.TimeoutExpired:
        return JudgeOutcome("judge_timeout", None, f"judge timed out after {timeout:g}s")
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout).strip()[:200]
        return JudgeOutcome("judge_error", None, f"judge exited {proc.returncode}: {detail}")
    try:
        data = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        return JudgeOutcome("judge_error", None, f"invalid judge JSON: {exc}")
    return _validated_score(data.get("score") if isinstance(data, dict) else None)


def _validated_score(raw_score: object) -> JudgeOutcome:
    if isinstance(raw_score, bool) or not isinstance(raw_score, (int, float)):
        return JudgeOutcome("judge_error", None, "judge output missing numeric score")
    if not 0.0 <= raw_score <= 100.0:
        return JudgeOutcome("judge_error", None, f"judge score out of range: {raw_score!r}")
    return JudgeOutcome("judged", float(raw_score))


def _run_judge_cmd(
    judge_cmd: str, task: dict[str, Any], run_info: dict[str, Any], *, timeout: float = 120.0
) -> float | None:
    return _invoke_judge_cmd(judge_cmd, task, run_info, timeout=timeout).score


def run_tier2_local(
    *,
    agent: str,
    model: str | None,
    deadline: float,
    runner: RunFn = _invoke_icode_run,
    sessions_dir: Path | None = None,
    skip_preflight: bool = False,
) -> GateReport:
    meta = {} if skip_preflight else preflight_check(agent)
    meta.update({"agent": agent, "model": model, "deadline_s": deadline, "utc": datetime.now(UTC).isoformat()})
    results: list[CaseResult] = []
    for task_name in LOCAL_TASK_ORDER:
        # Per-case ephemeral TestbedServer isolates state across cases.
        with tb_mod.TestbedServer("127.0.0.1", 0) as tb:
            task = build_local_task(task_name, tb)
            extra_env = {"ICODE_BROWSER_ALLOWED_ORIGINS": tb.origin}
            t0 = time.monotonic()
            ok_run, payload, err = runner(task["prompt"], agent, model, deadline, extra_env)
            dur = round(time.monotonic() - t0, 3)
            if not ok_run:
                results.append(CaseResult(task["name"], False, "failed", err, duration_s=dur))
                continue
            session_id = str(payload.get("session_id") or "")
            evidence = read_session_browser_evidence(session_id, sessions_dir=sessions_dir)
            if evidence is None or not evidence.complete:
                results.append(
                    CaseResult(
                        task["name"],
                        False,
                        "failed",
                        _evidence_error(session_id, evidence),
                        steps=None,
                        duration_s=dur,
                        metrics={"session_id": session_id, "evidence_missing": True},
                    )
                )
                continue
            ok_gt, detail = task["verify"](tb.state.snapshot(), str(payload.get("result") or ""))
            if task_name == "l4_lifecycle" and not {"browser_tabs", "browser_close"}.issubset(
                evidence.successful_tools
            ):
                ok_gt, detail = False, "L4 lacks a successful tab operation or close"
            results.append(
                CaseResult(
                    task["name"],
                    ok_gt,
                    "passed" if ok_gt else "failed",
                    detail,
                    steps=evidence.browser_calls,
                    duration_s=dur,
                    metrics={
                        "target_steps": task["target_steps"],
                        "session_id": session_id,
                        "failure_kinds": evidence.failure_kinds,
                        "step_failure_kinds": evidence.step_failure_kinds,
                    },
                )
            )
    step_counts = [c.steps for c in results if c.steps is not None]
    evidence_complete = len(step_counts) == len(results) and bool(results)
    mean_steps = round(sum(step_counts) / len(step_counts), 2) if evidence_complete else None
    tool_failures: dict[str, int] = {}
    step_failures: dict[str, int] = {}
    for c in results:
        for k, v in (c.metrics.get("failure_kinds") or {}).items():
            tool_failures[k] = tool_failures.get(k, 0) + int(v)
        for k, v in (c.metrics.get("step_failure_kinds") or {}).items():
            step_failures[k] = step_failures.get(k, 0) + int(v)
    all_ok = (
        evidence_complete
        and all(c.passed for c in results)
        and mean_steps is not None
        and mean_steps <= TIER2_LOCAL_MAX_MEAN_STEPS
    )
    summary = {
        "passed": sum(c.passed for c in results),
        "total": len(results),
        "evidence_complete": evidence_complete,
        "mean_steps": mean_steps,
        "max_mean_steps_bar": TIER2_LOCAL_MAX_MEAN_STEPS,
        "tool_failure_kinds": tool_failures,
        "step_failure_kinds": step_failures,
    }
    return GateReport("tier2-local", all_ok, summary, results, meta)


def load_bu_tasks(
    tasks_file: Path, *, subset_only: bool, expected_full_count: int = BU_FULL_TASK_COUNT
) -> list[dict[str, Any]]:
    raw = tasks_file.read_text(encoding="utf-8").strip()
    if tasks_file.suffix.lower() == ".jsonl" or (raw.startswith("{") and "\n{" in raw):
        records = [json.loads(line) for line in raw.splitlines() if line.strip()]
    else:
        parsed = json.loads(raw)
        records = parsed if isinstance(parsed, list) else parsed.get("tasks", [])

    tasks: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    allowed = set(BU_SUBSET_IDS)
    for rec in records:
        if not isinstance(rec, dict):
            continue
        tid = str(rec.get("task_id") or rec.get("id") or "").strip()
        prompt = str(rec.get("prompt") or rec.get("task") or "").strip()
        if not tid or not prompt:
            raise ValueError(f"BU-Bench task entry missing task_id or prompt: {rec!r}")
        if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]*", tid):
            raise ValueError(f"Invalid task_id for artifact storage: {tid!r}")
        if tid.casefold() in seen_ids:
            raise ValueError(f"Duplicate BU-Bench task_id {tid!r} in {tasks_file}")
        seen_ids.add(tid.casefold())
        if subset_only and tid not in allowed:
            continue
        tasks.append({"task_id": tid, "prompt": prompt, "raw": rec})

    if subset_only:
        missing = [tid for tid in BU_SUBSET_IDS if tid not in {t["task_id"] for t in tasks}]
        if missing:
            raise ValueError(f"BU-Bench subset is incomplete; missing required task IDs: {missing}")
        order = {tid: i for i, tid in enumerate(BU_SUBSET_IDS)}
        tasks.sort(key=lambda t: order[t["task_id"]])
    elif expected_full_count > 0 and len(tasks) != expected_full_count:
        raise ValueError(f"BU-Bench full suite expects exactly {expected_full_count} unique tasks, got {len(tasks)}")
    return tasks


def _write_task_artifact(artifacts_dir: Path | None, task_id: str, case: CaseResult) -> None:
    if artifacts_dir is None:
        return
    artifacts_dir.mkdir(parents=True, exist_ok=True)
    path = artifacts_dir / f"{task_id}.json"
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(asdict(case), ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)


def _load_task_artifact(artifacts_dir: Path | None, task_id: str) -> CaseResult | None:
    if artifacts_dir is None:
        return None
    path = artifacts_dir / f"{task_id}.json"
    if not path.is_file():
        return None
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        return CaseResult(**raw)
    except OSError, ValueError, TypeError:
        return None


def run_bu_benchmark(
    tasks_file: Path,
    *,
    subset_only: bool,
    agent: str,
    model: str | None,
    deadline: float,
    judge_cmd: str | None = None,
    judge: JudgeFn | None = None,
    judge_timeout: float = 120.0,
    delivery_window: float = 0.0,
    artifacts_dir: Path | None = None,
    judge_only: bool = False,
    runner: RunFn = _invoke_icode_run,
    sessions_dir: Path | None = None,
    skip_preflight: bool = False,
) -> GateReport:
    meta = {} if skip_preflight else preflight_check(agent)
    meta.update(
        {
            "agent": agent,
            "model": model,
            "deadline_s": deadline,
            "delivery_window_s": delivery_window,
            "judge_cmd": judge_cmd,
            "judge_timeout_s": judge_timeout,
            "utc": datetime.now(UTC).isoformat(),
        }
    )
    tasks = load_bu_tasks(tasks_file, subset_only=subset_only)
    meta["dataset"] = "internal-8" if subset_only else "internal-20"
    meta["tasks_sha256"] = hashlib.sha256(tasks_file.read_bytes()).hexdigest()
    if not judge_only:
        split_delivery_budget(deadline, delivery_window)
    baseline_map = {row["task_id"]: row for row in BU_SUBSET_BASELINE}

    def _score_one(task: dict[str, Any], run_info: dict[str, Any]) -> JudgeOutcome:
        if judge is not None:
            raw = judge(task, run_info)
            if raw is None:
                return JudgeOutcome("unjudged", None, "judge callback returned None")
            return _validated_score(raw)
        if judge_cmd:
            return _invoke_judge_cmd(judge_cmd, task, run_info, timeout=judge_timeout)
        return JudgeOutcome("unjudged", None, "no judge score produced (pass --judge-cmd to score BU-Bench tasks)")

    results: list[CaseResult] = []
    for task in tasks:
        tid = task["task_id"]
        base = baseline_map.get(tid, {})
        existing = _load_task_artifact(artifacts_dir, tid)
        fingerprint = hashlib.sha256(json.dumps([task, agent, model], sort_keys=True).encode()).hexdigest()
        if (
            judge_only
            and existing is not None
            and (existing.name != tid or existing.metrics.get("fingerprint", fingerprint) != fingerprint)
        ):
            results.append(CaseResult(tid, False, "failed", "Task, agent or model differs from saved run"))
            continue

        dur = 0.0
        used_delivery_window = False
        task_sessions_dir = sessions_dir
        before_sessions: frozenset[str] = frozenset()
        if judge_only:
            if existing is None:
                results.append(
                    CaseResult(
                        tid,
                        False,
                        "failed",
                        f"missing task artifact for {tid!r} in judge-only mode",
                        steps=None,
                        score=None,
                        duration_s=0.0,
                        metrics={
                            "execution_status": "missing_artifact",
                            "evidence_status": "missing",
                            "scoring_status": "skipped_no_evidence",
                            "evidence_missing": True,
                            "v1_score": base.get("v1_score"),
                            "v1_steps": base.get("v1_steps"),
                            "cluster": base.get("cluster"),
                        },
                    )
                )
                continue
            execution_status = str(
                existing.metrics.get("execution_status") or ("finished" if existing.passed else "error")
            )
            used_delivery_window = bool(existing.metrics.get("used_delivery_window", False))
            if (rel_dir := str(existing.metrics.get("sessions_rel_dir") or "")) and artifacts_dir is not None:
                task_sessions_dir = (artifacts_dir / rel_dir).resolve()
            elif abs_dir := str(existing.metrics.get("sessions_dir") or ""):
                task_sessions_dir = Path(abs_dir)
            elif artifacts_dir is not None and (legacy_dir := artifacts_dir / tid / "sessions" / "sessions").is_dir():
                task_sessions_dir = legacy_dir
            ok_run = execution_status == "finished"
            err = "" if ok_run else existing.detail
            payload = {
                "session_id": existing.metrics.get("session_id", ""),
                "result": existing.metrics.get("result", ""),
            }
            dur = existing.duration_s
        else:
            t0 = time.monotonic()
            if delivery_window > 0 and runner is _invoke_icode_run:
                task_root = (
                    (artifacts_dir / tid / "sessions")
                    if artifacts_dir is not None
                    else Path(tempfile.mkdtemp(prefix=f"bu_{tid}_"))
                )
                task_sessions_dir = task_root / "sessions"
                before_sessions = _snapshot_session_dirs(task_sessions_dir)
                ok_run, payload, err, used_delivery_window = _invoke_with_delivery_window(
                    task["prompt"], agent, model, deadline, delivery_window, task_sessions_dir
                )
            else:
                before_sessions = _snapshot_session_dirs(task_sessions_dir)
                ok_run, payload, err = runner(task["prompt"], agent, model, deadline, None)
            dur = round(time.monotonic() - t0, 3)
            execution_status = "finished" if ok_run else ("timeout" if "timed out" in err.lower() else "error")

        session_id = str(payload.get("session_id") or "")
        if not session_id and not judge_only and task_sessions_dir is not None:
            session_id = _discover_latest_session_id(task_sessions_dir, exclude=before_sessions)
        evidence = read_session_browser_evidence(session_id, sessions_dir=task_sessions_dir)
        sessions_meta: dict[str, Any] = {}
        if task_sessions_dir is not None:
            if artifacts_dir is not None:
                try:
                    sessions_meta["sessions_rel_dir"] = str(
                        task_sessions_dir.resolve().relative_to(artifacts_dir.resolve())
                    )
                except ValueError:
                    sessions_meta["sessions_dir"] = str(task_sessions_dir)
            else:
                sessions_meta["sessions_dir"] = str(task_sessions_dir)
        if evidence is None or not evidence.complete:
            case = CaseResult(
                tid,
                False,
                "failed",
                err or _evidence_error(session_id, evidence),
                steps=None,
                score=None,
                duration_s=dur,
                metrics={
                    "session_id": session_id,
                    "result": str(payload.get("result") or ""),
                    "execution_status": execution_status,
                    "evidence_status": "missing",
                    "fingerprint": fingerprint,
                    "scoring_status": "skipped_no_evidence",
                    "evidence_missing": True,
                    "used_delivery_window": used_delivery_window,
                    **sessions_meta,
                    "v1_score": base.get("v1_score"),
                    "v1_steps": base.get("v1_steps"),
                    "cluster": base.get("cluster"),
                },
            )
            if not judge_only:
                _write_task_artifact(artifacts_dir, tid, case)
            results.append(case)
            continue

        run_info = {
            "trajectory_sha256": evidence.trajectory_sha256,
            "session_id": session_id,
            "result": str(payload.get("result") or ""),
            "steps": evidence.browser_calls,
            "failure_kinds": evidence.failure_kinds,
            "step_failure_kinds": evidence.step_failure_kinds,
            "execution_status": execution_status,
        }
        evidence_digest = hashlib.sha256(json.dumps(run_info, sort_keys=True).encode()).hexdigest()
        if (
            judge_only
            and existing is not None
            and existing.metrics.get("evidence_digest", evidence_digest) != evidence_digest
        ):
            results.append(CaseResult(tid, False, "failed", "Saved answer or trajectory changed"))
            continue
        if (
            judge_only
            and existing is not None
            and existing.metrics.get("scoring_status") == "judged"
            and existing.metrics.get("fingerprint") == fingerprint
            and existing.metrics.get("evidence_digest") == evidence_digest
            and existing.steps == evidence.browser_calls
            and _validated_score(existing.score).score is not None
        ):
            results.append(existing)
            continue
        outcome = _score_one(task, run_info)
        metrics = {
            **run_info,
            "fingerprint": fingerprint,
            "evidence_digest": evidence_digest,
            "evidence_status": "complete",
            "scoring_status": outcome.status,
            "used_delivery_window": used_delivery_window,
            **sessions_meta,
            "v1_score": base.get("v1_score"),
            "v1_steps": base.get("v1_steps"),
            "cluster": base.get("cluster"),
        }
        if outcome.status != "judged" or outcome.score is None:
            case_status = (
                outcome.status if outcome.status in {"judge_timeout", "judge_error", "unjudged"} else "unjudged"
            )
            detail = outcome.detail or err or f"scoring_status={outcome.status}"
            case = CaseResult(
                tid,
                False,
                case_status,
                detail,
                steps=evidence.browser_calls,
                score=None,
                duration_s=dur,
                metrics=metrics,
            )
        else:
            case_passed = ok_run
            case_status = "passed" if case_passed else execution_status
            detail = f"score={outcome.score:.1f} session={session_id}" + (f" ({err})" if err else "")
            case = CaseResult(
                tid,
                case_passed,
                case_status,
                detail,
                steps=evidence.browser_calls,
                score=outcome.score,
                duration_s=dur,
                metrics=metrics,
            )
        _write_task_artifact(artifacts_dir, tid, case)
        results.append(case)

    step_counts = [c.steps for c in results if c.steps is not None]
    scores = [c.score for c in results if c.score is not None]
    tool_failures: dict[str, int] = {}
    step_failures: dict[str, int] = {}
    for c in results:
        for k, v in (c.metrics.get("failure_kinds") or {}).items():
            tool_failures[k] = tool_failures.get(k, 0) + int(v)
        for k, v in (c.metrics.get("step_failure_kinds") or {}).items():
            step_failures[k] = step_failures.get(k, 0) + int(v)
    evidence_complete = len(step_counts) == len(results) and bool(results)
    all_judged = len(scores) == len(results) and bool(results)
    mean_steps = round(sum(step_counts) / len(step_counts), 2) if evidence_complete else None
    mean_score = round(sum(scores) / len(scores), 2) if scores else None
    v1_mean_steps = round(sum(r["v1_steps"] for r in BU_SUBSET_BASELINE) / len(BU_SUBSET_BASELINE), 1)
    v1_mean_score = round(sum(r["v1_score"] for r in BU_SUBSET_BASELINE) / len(BU_SUBSET_BASELINE), 1)
    passed = (
        evidence_complete
        and all_judged
        and all(c.passed for c in results)
        and mean_score is not None
        and mean_steps is not None
        and mean_score >= BU_SUBSET_MIN_MEAN_SCORE
        and mean_steps <= BU_SUBSET_MAX_MEAN_STEPS
    )
    summary = {
        "judged": len(scores),
        "judge_timeouts": sum(c.metrics.get("scoring_status") == "judge_timeout" for c in results),
        "judge_errors": sum(c.metrics.get("scoring_status") == "judge_error" for c in results),
        "total": len(results),
        "evidence_complete": evidence_complete,
        "all_judged": all_judged,
        "mean_score": mean_score,
        "min_mean_score_bar": BU_SUBSET_MIN_MEAN_SCORE,
        "mean_steps": mean_steps,
        "max_mean_steps_bar": BU_SUBSET_MAX_MEAN_STEPS,
        "tool_failure_kinds": tool_failures,
        "step_failure_kinds": step_failures,
        "v1_subset_baseline": {"mean_score": v1_mean_score, "mean_steps": v1_mean_steps},
    }
    return GateReport("bu-subset" if subset_only else "bu-full", passed, summary, results, meta)


def _print_report(report: GateReport) -> None:
    print(f"=== Browser-Use v2 Gate: {report.mode} ({'PASS' if report.passed else 'FAIL'}) ===")
    for c in report.cases:
        steps_str = "-" if c.steps is None else str(c.steps)
        score_str = "" if c.score is None else f" score={c.score:5.1f}"
        print(f"  [{c.status.upper():8}] {c.name:18} steps={steps_str:<4}{score_str} {c.duration_s:>6.2f}s  {c.detail}")
    print(f"Summary: {json.dumps(report.summary, ensure_ascii=False)}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Browser-use v2 unified verification & benchmark gate.")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument(
        "--tier0", action="store_true", help="Run plugin tests including locally available Chrome and Node"
    )
    mode.add_argument(
        "--tier1", action="store_true", help="Run real-Chrome deterministic gate on testbed (L4->L1->L2->L3)"
    )
    mode.add_argument("--tier2-local", action="store_true", help="Run 4 local LLM benchmark tasks on testbed")
    mode.add_argument("--bu-subset", action="store_true", help="Run the internal 8-task regression subset")
    mode.add_argument("--bu-full", action="store_true", help="Run the internal 20-task suite (not the official 200)")
    parser.add_argument(
        "--cases", default="l4,l1,l2,l3", help="Comma-separated Tier-1 case subset (default: l4,l1,l2,l3)"
    )
    parser.add_argument("--agent", default="BrowserExt", help="iCode agent profile for Tier-2/BU runs")
    parser.add_argument("--model", default="glm5.4", help="Pinned model profile for Tier-2/BU runs (default: glm5.4)")
    parser.add_argument("--deadline", type=float, default=300.0, help="Per-task deadline in seconds")
    parser.add_argument("--tasks-file", type=Path, default=None, help="BU-Bench tasks JSON/JSONL file")
    parser.add_argument(
        "--judge-cmd", default=None, help="Judge command reading task+run JSON on stdin and returning {score}"
    )
    parser.add_argument("--judge-timeout", type=float, default=120.0, help="Per-task judge timeout in seconds")
    parser.add_argument(
        "--delivery-window",
        type=float,
        default=0.0,
        help="Reserved wrap-up window (seconds) to deliver findings on timeout",
    )
    parser.add_argument(
        "--artifacts-dir", type=Path, default=None, help="Optional per-task resumable artifact directory"
    )
    parser.add_argument(
        "--judge-only", action="store_true", help="Re-judge unfinished/failed judge tasks from --artifacts-dir"
    )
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
            args.tasks_file,
            subset_only=args.bu_subset,
            agent=args.agent,
            model=args.model,
            deadline=args.deadline,
            judge_cmd=args.judge_cmd,
            judge_timeout=args.judge_timeout,
            delivery_window=args.delivery_window,
            artifacts_dir=args.artifacts_dir,
            judge_only=args.judge_only,
        )

    _print_report(report)
    if args.report is not None:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps(report.to_dict(), ensure_ascii=False, indent=2), encoding="utf-8")
    if (report.summary.get("skipped") or any(c.status == "unjudged" for c in report.cases)) and not report.passed:
        return 2
    return 0 if report.passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
