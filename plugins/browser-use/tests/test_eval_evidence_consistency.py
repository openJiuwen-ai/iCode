# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Offline evidence-consistency gates for G5 benchmark scheduling, resume, and grader recomputation."""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

import pytest

SCRIPTS_ROOT = Path(__file__).resolve().parents[1] / "scripts"
TESTS_ROOT = Path(__file__).resolve().parent
for root in (SCRIPTS_ROOT, TESTS_ROOT):
    if str(root) not in sys.path:
        sys.path.insert(0, str(root))

import g5_benchmark
import grader
from test_two_mechanisms_eval_gates import _build_full_72_batch


def _live_prov(base: dict[str, Any], *, chrome_version: str = "159.0") -> dict[str, Any]:
    manifest = {"batch_id": "rel-1", "approved_by": "maint", "manifest_sha256": "deadbeef"}
    return {
        **base,
        "chrome_version": chrome_version,
        "launch_mode": "live_release",
        "live_manifest": manifest,
        "expected_live_manifest": manifest,
    }


def _to_trials(rows: list[dict[str, Any]]) -> list[g5_benchmark.TrialResult]:
    out: list[g5_benchmark.TrialResult] = []
    for r in rows:
        out.append(
            g5_benchmark.TrialResult(
                group=r["group"],
                task=r["task"],
                seed=r["seed"],
                run_token=r["run_token"],
                run_id=r.get("run_id") or f"{r['run_token']}-id",
                passed=r["passed"],
                reason="ok",
                category="correct_complete",
                duration_s=1.0,
                leaked_sandboxes=r["leaked_sandboxes"],
                leaked_profiles=r["leaked_profiles"],
                cleanup_ok=r["cleanup_ok"],
                session_id=r["session_id"],
                final_answer=r["final_answer"],
                model=r["model"],
                wrong_execution=r["wrong_execution"],
                offered_tools=list(r["offered_tools"]),
                called_tools=list(r["called_tools"]),
                tool_isolation_ok=r["tool_isolation_ok"],
                tool_schema_sha256=r["tool_schema_sha256"],
                trace_found=r["trace_found"],
                request_model=r["request_model"],
                response_model=r["response_model"],
                exchanges=list(r["exchanges"]),
                observations=list(r.get("observations") or []),
                exchange_alignment_ok=True,
                timed_out=False,
                track=r["track"],
                trajectory_events=list(r["trajectory_events"]),
                tool_calls=list(r["tool_calls"]),
                server_state=dict(r["server_state"]),
                returncode=r["returncode"],
            )
        )
    return out


def test_live_release_candidate_and_offline_save_agree_with_recompute(tmp_path: Path) -> None:
    base_prov, rows = _build_full_72_batch()
    trials = _to_trials(rows)

    # 1. Valid live_release with chrome_version + returncode=0 -> live & offline agree True.
    live_prov = _live_prov(base_prov)
    ok_live, verdict_live, stats_live = grader.recompute_release_batch_from_facts(
        rows, provenance=live_prov, require_live_release=True
    )
    assert ok_live is True, verdict_live
    p_live = tmp_path / "live.json"
    g5_benchmark._save_report(
        p_live, trials, provenance=live_prov, release_ok=ok_live, release_verdict=verdict_live, release_stats=stats_live
    )
    doc_live = json.loads(p_live.read_text(encoding="utf-8"))
    assert doc_live["launch_mode"] == "live_release" and doc_live["offline"] is False
    assert doc_live["release_ok"] is True

    # 2. live_candidate preserves launch_mode='live_candidate' (not rewritten to offline_test) and denies release.
    cand_prov = {**base_prov, "launch_mode": "live_candidate"}
    ok_cand, verdict_cand, stats_cand = grader.recompute_release_batch_from_facts(
        rows, provenance=cand_prov, require_live_release=True
    )
    assert ok_cand is False and "launch_mode" in verdict_cand
    p_cand = tmp_path / "cand.json"
    g5_benchmark._save_report(
        p_cand, trials, provenance=cand_prov, release_ok=True, release_verdict=verdict_cand, release_stats=stats_cand
    )
    doc_cand = json.loads(p_cand.read_text(encoding="utf-8"))
    assert doc_cand["launch_mode"] == "live_candidate" and doc_cand["offline"] is False
    assert doc_cand["release_ok"] is False

    # 3. offline stays offline_verification_only and denies live release.
    off_prov = {**base_prov, "launch_mode": "offline_test"}
    ok_off, verdict_off, stats_off = grader.recompute_release_batch_from_facts(
        rows, provenance=off_prov, require_live_release=True
    )
    assert ok_off is False
    p_off = tmp_path / "off.json"
    g5_benchmark._save_report(
        p_off,
        trials,
        provenance=off_prov,
        release_ok=True,
        release_verdict=verdict_off,
        release_stats=stats_off,
        offline=True,
    )
    doc_off = json.loads(p_off.read_text(encoding="utf-8"))
    assert doc_off["offline"] is True and doc_off["release_ok"] is False
    assert doc_off["release_verdict"] == "offline_verification_only"


def test_nonzero_or_missing_returncode_and_unknown_chrome_version_rejected() -> None:
    base_prov, rows = _build_full_72_batch()
    live_prov = _live_prov(base_prov)

    # Non-zero exit code with otherwise complete evidence fails offline recompute.
    bad_rc = json.loads(json.dumps(rows))
    bad_rc[0]["returncode"] = 1
    ok_rc, msg_rc, _ = grader.recompute_release_batch_from_facts(
        bad_rc, provenance=live_prov, require_live_release=True
    )
    assert ok_rc is False and "returncode" in msg_rc

    # Missing returncode on live release is rejected (never defaulted to 0).
    miss_rc = json.loads(json.dumps(rows))
    miss_rc[0].pop("returncode")
    ok_miss, msg_miss, _ = grader.recompute_release_batch_from_facts(
        miss_rc, provenance=live_prov, require_live_release=True
    )
    assert ok_miss is False and "returncode" in msg_miss

    # Unknown / empty chrome_version on live release is rejected.
    for bad_ver in ("", "unknown", "N/A", "none"):
        ok_cv, msg_cv, _ = grader.recompute_release_batch_from_facts(
            rows, provenance=_live_prov(base_prov, chrome_version=bad_ver), require_live_release=True
        )
        assert ok_cv is False and "chrome_version" in msg_cv, f"{bad_ver!r}: {msg_cv}"


def test_seed_zero_identity_and_duplicate_schedule_rejection(tmp_path: Path) -> None:
    # Canonical identity preserves seed=0 and normalizes case, rejecting bool/float/empty.
    assert grader.normalize_trial_key("c", "m01", 0) == ("C", "M01", 0)
    assert grader.normalize_trial_key("a", "m02", "0") == ("A", "M02", 0)
    for bad_seed in (True, False, None, "", 1.5, "abc"):
        with pytest.raises(ValueError):
            grader.normalize_trial_key("C", "M01", bad_seed)

    # Schedule handles seed=0 and rejects duplicate tasks/seeds (case-insensitive).
    tasks, seeds, sched = g5_benchmark.build_trial_schedule("m01,M02", "0,101")
    assert tasks == ["M01", "M02"] and seeds == [0, 101]
    assert ("C", "M01", 0) in sched and ("A", "M01", 0) in sched
    _, _, remaining = g5_benchmark.build_trial_schedule("M01", "0", done_keys={("c", "m01", 0)})
    assert remaining == [("A", "M01", 0)]
    for bad_tasks, bad_seeds in (("M01,m01", "0"), ("M01", "0,0"), ("M01", "101,101"), ("M99", "0")):
        with pytest.raises(ValueError):
            g5_benchmark.build_trial_schedule(bad_tasks, bad_seeds)

    # load_resumable_results preserves seed=0 and detects duplicate seed=0 rows.
    prov = {
        "bundle_a_tree": "a",
        "bundle_c_tree": "c",
        "helper_sha256": "h",
        "model": "deepseek-flash",
        "track": "isolated_browser_eval",
    }
    row0 = {
        "group": "c",
        "task": "m01",
        "seed": 0,
        "run_token": "T0",
        "run_id": "r0",
        "session_id": "s0",
        "passed": True,
        "wrong_execution": False,
        "category": "correct_complete",
        "final_answer": "ok",
        "duration_s": 1.0,
        "browser_calls": 1,
        "total_tool_calls": 1,
        "input_tokens": 1,
        "output_tokens": 1,
        "cleanup_ok": True,
        "leaked_sandboxes": 0,
        "leaked_profiles": 0,
        "tool_isolation_ok": True,
        "timed_out": False,
        "reason": "ok",
        "track": "isolated_browser_eval",
        "returncode": 0,
        "exchanges": [{"exchange_index": 1, "offered_tools": ["browser_query"], "tool_schema_sha256": "sha"}],
        "trajectory_events": [
            {
                "session_id": "s0",
                "event_type": "model.exchange.finished",
                "operation_id": "ex1",
                "payload": {"request_model": "deepseek-flash", "response_model": "deepseek-flash"},
            },
            {
                "session_id": "s0",
                "event_type": "tool.operation.started",
                "operation_id": "tc1",
                "payload": {"call_id": "tc1", "tool_name": "browser_query", "parent_model_operation_id": "ex1"},
            },
            {
                "session_id": "s0",
                "event_type": "tool.operation.finished",
                "operation_id": "tc1",
                "payload": {"call_id": "tc1", "outcome": "success"},
            },
        ],
        "server_state": {
            "events": [],
            "closed": True,
            "sealed": True,
            "incomplete": False,
            "in_flight": 0,
            "active_connections": 0,
        },
    }
    p_ok = tmp_path / "seed0.json"
    p_ok.write_text(json.dumps({"provenance": prov, "results": [row0]}), encoding="utf-8")
    loaded, done = g5_benchmark.load_resumable_results(p_ok, prov)
    assert len(loaded) == 1 and done == {("C", "M01", 0)}

    p_dup = tmp_path / "seed0_dup.json"
    row0_upper = {**row0, "group": "C", "task": "M01"}
    p_dup.write_text(json.dumps({"provenance": prov, "results": [row0, row0_upper]}), encoding="utf-8")
    with pytest.raises(RuntimeError, match="duplicate"):
        g5_benchmark.load_resumable_results(p_dup, prov)


def test_extract_trial_returncode_never_coerces_missing_to_zero() -> None:
    assert g5_benchmark._extract_trial_returncode({"returncode": 0}) == 0
    assert g5_benchmark._extract_trial_returncode({"returncode": 2}) == 2
    for bad in ({}, {"returncode": None}, {"returncode": False}, {"returncode": True}, {"returncode": "0"}):
        assert g5_benchmark._extract_trial_returncode(bad) == -1, bad
