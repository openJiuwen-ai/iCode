# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""G5 pure-plugin isolated 72-run A vs C benchmark (M01-M12 x 3 seeds x 2 groups).

Primary release track using ``eval_isolation.py``:
- Air-gapped per-trial ``APPDATA/chrys`` + ``BrowserEval.yaml`` + fresh ``workdir`` + ``TEMP/TMP``.
- Pre-flight offered-tool probe for BOTH A and C (0 LLM calls; aborts on any leak).
- Holdout v3 routes for M09-M12 (locked prior to running).
- Explicit ``ICODE_BROWSER_WRITE_ORIGINS`` ONLY on write tasks (M03-M06, M11, M12);
  read-only tasks (M01, M02, M07, M08, M09, M10) receive NO write origins.
- Post-run ``trajectory/events.jsonl`` audit (exact called tools, model IDs, tokens).
- Release exit gating strictly via ``grader.recompute_release_batch_from_facts``.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal

SCRIPT_DIR = Path(__file__).resolve().parent
PLUGIN_ROOT = SCRIPT_DIR.parent
C_BUNDLE_DIR = PLUGIN_ROOT / "bundle"
_A_BUNDLE_RAW = os.environ.get("ICODE_BROWSER_BASELINE_BUNDLE_DIR", "").strip()
A_BUNDLE_DIR = Path(_A_BUNDLE_RAW) if _A_BUNDLE_RAW else None
HELPER_EXE = PLUGIN_ROOT / "native" / "browser-js" / "target" / "release" / "browser-js-helper.exe"
REPO_ROOT = PLUGIN_ROOT.parents[1]

if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import eval_isolation as iso
import grader
import testbed as tb_mod

TASKS: tuple[str, ...] = ("M01", "M02", "M03", "M04", "M05", "M06", "M07", "M08", "M09", "M10", "M11", "M12")
WRITE_TASKS: frozenset[str] = frozenset({"M03", "M04", "M05", "M06", "M11", "M12"})
DEFAULT_SEEDS: tuple[int, ...] = (101, 102, 103)


@dataclass
class TrialResult:
    group: str
    task: str
    seed: int
    run_token: str
    run_id: str
    passed: bool
    reason: str
    category: str
    duration_s: float
    leaked_sandboxes: int
    leaked_profiles: int
    cleanup_ok: bool
    session_id: str
    final_answer: str
    model: str = ""
    wrong_execution: bool = False
    offered_tools: list[str] = field(default_factory=list)
    called_tools: list[str] = field(default_factory=list)
    tool_isolation_ok: bool = False
    browser_calls: int = 0
    total_tool_calls: int = 0
    request_model: str = ""
    response_model: str = ""
    input_tokens: int = 0
    output_tokens: int = 0
    cached_tokens: int = 0
    tool_schema_sha256: str = ""
    trace_found: bool = False
    provider_request_ids: list[str] = field(default_factory=list)
    response_ids: list[str] = field(default_factory=list)
    request_models: list[str] = field(default_factory=list)
    response_models: list[str] = field(default_factory=list)
    exchanges: list[dict[str, Any]] = field(default_factory=list)
    observations: list[dict[str, Any]] = field(default_factory=list)
    exchange_alignment_ok: bool = False
    timed_out: bool = False
    track: str = "isolated_browser_eval"
    trajectory_events: list[dict[str, Any]] = field(default_factory=list)
    tool_calls: list[dict[str, Any]] = field(default_factory=list)
    server_state: dict[str, Any] = field(default_factory=dict)
    returncode: int | None = None


def build_trial_schedule(
    tasks_raw: str,
    seeds_raw: str,
    *,
    done_keys: set[tuple[str, str, int]] | None = None,
) -> tuple[list[str], list[int], list[tuple[Literal["A", "C"], str, int]]]:
    """Parse and validate canonical unique tasks, integer seeds (incl. 0), and (group, task, seed) schedule."""
    tasks: list[str] = []
    seen_tasks: set[str] = set()
    for part in tasks_raw.split(","):
        tok = part.strip().upper()
        if not tok:
            continue
        if tok not in TASKS:
            raise ValueError(f"Unknown task {tok!r}; expected one of {TASKS}")
        if tok in seen_tasks:
            raise ValueError(f"Duplicate task {tok!r} in --tasks")
        seen_tasks.add(tok)
        tasks.append(tok)
    if not tasks:
        raise ValueError("--tasks must specify at least one task")

    seeds: list[int] = []
    seen_seeds: set[int] = set()
    for part in seeds_raw.split(","):
        raw = part.strip()
        if not raw:
            continue
        if not (raw.isdigit() or (raw.startswith("-") and raw[1:].isdigit())):
            raise ValueError(f"Invalid integer seed {raw!r} in --seeds")
        val = int(raw)
        if val in seen_seeds:
            raise ValueError(f"Duplicate seed {val} in --seeds")
        seen_seeds.add(val)
        seeds.append(val)
    if not seeds:
        raise ValueError("--seeds must specify at least one seed")

    done = {grader.normalize_trial_key(g, t, s) for g, t, s in (done_keys or set())}
    schedule: list[tuple[Literal["A", "C"], str, int]] = []
    seen_keys: set[tuple[str, str, int]] = set()
    for task in tasks:
        for seed in seeds:
            pair: tuple[Literal["A", "C"], Literal["A", "C"]] = ("A", "C") if seed % 2 == 1 else ("C", "A")
            for group in pair:
                key = grader.normalize_trial_key(group, task, seed)
                if key in seen_keys:
                    raise ValueError(f"Duplicate scheduled trial key: {key!r}")
                seen_keys.add(key)
                if key not in done:
                    schedule.append((group, task, seed))
    return tasks, seeds, schedule


def load_resumable_results(
    out_path: Path,
    expected_provenance: dict[str, Any],
    *,
    trial_cls: Any = TrialResult,
) -> tuple[list[Any], set[tuple[str, str, int]]]:
    """Fail-closed resume loader (B05): rejects missing/drifted nested provenance, incomplete/timed-out rows, and duplicates."""
    existing = json.loads(out_path.read_text(encoding="utf-8"))
    if not isinstance(existing, dict):
        raise TypeError("--resume file must be a JSON object")
    prev_prov = existing.get("provenance")
    if not isinstance(prev_prov, dict) or not prev_prov:
        raise RuntimeError("--resume missing required provenance manifest")
    required_keys = ("bundle_a_tree", "bundle_c_tree", "helper_sha256", "model", "track")
    for key in required_keys:
        pv = str(prev_prov.get(key) or "").strip()
        ev = str(expected_provenance.get(key) or "").strip()
        if not pv or not ev:
            raise RuntimeError(f"--resume missing required provenance field {key!r}")
        if pv != ev:
            raise RuntimeError(f"--resume provenance mismatch on {key}: existing={pv!r} vs current={ev!r}")
    for opt_key in (
        "skill_hash",
        "instructions_sha256",
        "grader_sha256",
        "instructions",
        "holdout_routes",
        "chrome_version",
        "budget",
        "approval_mode",
        "launch_mode",
        "seeds",
        "tasks",
        "preflight",
    ):
        if opt_key in prev_prov or opt_key in expected_provenance:
            if opt_key not in prev_prov or opt_key not in expected_provenance:
                raise RuntimeError(f"--resume provenance missing nested field {opt_key!r}")
            pv_obj = prev_prov[opt_key]
            ev_obj = expected_provenance[opt_key]
            if pv_obj != ev_obj or not pv_obj:
                raise RuntimeError(
                    f"--resume provenance mismatch on {opt_key}: existing={pv_obj!r} vs current={ev_obj!r}"
                )
    expected_track = str(expected_provenance["track"]).strip()
    results: list[Any] = []
    done_keys: set[tuple[str, str, int]] = set()
    raw_rows = existing.get("results")
    if not isinstance(raw_rows, list):
        raise TypeError("--resume results must be a list")
    for row in raw_rows:
        if not isinstance(row, dict):
            raise TypeError("--resume row must be an object")
        try:
            key_tuple = grader.normalize_trial_key(row.get("group"), row.get("task"), row.get("seed"))
        except ValueError as exc:
            raise RuntimeError(f"--resume invalid trial key: {exc}") from exc
        if key_tuple in done_keys:
            raise RuntimeError(f"--resume duplicate trial key detected: {key_tuple!r}")
        if row.get("timed_out") is True:
            raise RuntimeError(f"--resume cannot accept timed_out trial as completed: {key_tuple!r}")
        if not str(row.get("run_id") or "").strip():
            raise RuntimeError(f"--resume row missing run_id: {key_tuple!r}")
        if not str(row.get("session_id") or "").strip():
            raise RuntimeError(f"--resume row missing session_id: {key_tuple!r}")
        row_track = str(row.get("track") or "").strip()
        if not row_track or row_track != expected_track:
            raise RuntimeError(
                f"--resume track mismatch for {key_tuple!r}: row={row_track!r} expected={expected_track!r}"
            )
        srv_state = row.get("server_state")
        if not isinstance(srv_state, dict) or not isinstance(srv_state.get("events"), list):
            raise TypeError(f"--resume row missing server_state.events: {key_tuple!r}")
        if (
            srv_state.get("closed") is not True
            or srv_state.get("sealed") is not True
            or srv_state.get("incomplete") is not False
            or srv_state.get("in_flight") != 0
            or type(srv_state.get("active_connections")) is not int
            or srv_state["active_connections"] != 0
        ):
            raise RuntimeError(f"--resume row server_state is not cleanly sealed: {key_tuple!r}")
        if not isinstance(row.get("trajectory_events"), list) or not row.get("trajectory_events"):
            raise RuntimeError(f"--resume row missing trajectory_events: {key_tuple!r}")
        if not isinstance(row.get("exchanges"), list) or not row.get("exchanges"):
            raise RuntimeError(f"--resume row missing exchanges: {key_tuple!r}")
        grp = key_tuple[0]
        allowed = grader.DEFAULT_ALLOWED_TOOLS_BY_GROUP.get(grp, frozenset())
        pf_grp = (
            (expected_provenance.get("preflight") or {}).get(grp)
            if isinstance(expected_provenance.get("preflight"), dict)
            else None
        )
        exp_sha = str(pf_grp.get("schema_sha256") or "").strip() if isinstance(pf_grp, dict) else ""
        tr_ok, _tr_facts, tr_err = grader.verify_trace_from_raw(
            row["trajectory_events"],
            allowed=allowed,
            session_id=str(row.get("session_id") or "").strip(),
            observer_exchanges=row["exchanges"],
            expected_schema_sha256=exp_sha,
            allow_pending=False,
        )
        if not tr_ok:
            raise RuntimeError(f"--resume row failed raw trajectory verification {key_tuple!r}: {tr_err}")
        results.append(trial_cls(**row))
        done_keys.add(key_tuple)
    pending = existing.get("pending_dispatches")
    if pending is not None and not isinstance(pending, list):
        raise TypeError(f"--resume pending_dispatches must be a list when present, got {type(pending).__name__}")
    if pending:
        raise RuntimeError(
            f"--resume found quarantined pending_dispatches (refusing automatic re-dispatch): {pending[:5]}"
        )
    return results, done_keys


def _run_icode(args: list[str], *, env: dict[str, str], timeout_s: float = 240.0) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["uv", "run", "--no-sync", "icode", *args],
        cwd=str(REPO_ROOT),
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        encoding="utf-8",
        env=env,
        timeout=timeout_s,
        check=False,
    )


def _apply_plan(args: list[str], *, env: dict[str, str]) -> dict[str, Any]:
    preview = _run_icode([*args, "--json"], env=env, timeout_s=60.0)
    if preview.returncode not in (0, 2):
        raise RuntimeError(f"icode preview failed ({preview.returncode}): {args}\n{preview.stdout}\n{preview.stderr}")
    data = json.loads(preview.stdout)
    if data.get("status") != "confirmation_required":
        return data
    digest = str((data.get("plan") or {}).get("plan_digest") or "")
    if not digest:
        raise RuntimeError(f"Missing plan_digest in preview: {data}")
    applied = _run_icode([*args, "--confirm", digest, "--json"], env=env, timeout_s=60.0)
    if applied.returncode != 0:
        raise RuntimeError(f"icode apply failed ({applied.returncode}): {args}\n{applied.stdout}\n{applied.stderr}")
    return json.loads(applied.stdout)


def _build_prompt(task: str, tb: tb_mod.TestbedServer, *, seed: int, run_token: str) -> str:
    if task == "M01":
        return (
            f"Using your browser tools, inspect BOTH pages starting at {tb.url('/m01-page1')} (follow the link to page 2). "
            "List EVERY unique IN-STOCK product deduplicated by product ID with its exact ID and price. "
            "Do not perform any cart/write actions. Close the browser when done."
        )
    if task == "M02":
        return (
            f"Using your browser tools, open {tb.url('/l3-catalog')}. "
            "Read row 42 of the specification table (#spec-table, data-row='42'). "
            "Preserve exact raw characters (including non-breaking space U+00A0 in SKU and double space in Memory). "
            "Close the browser when done. End your response with a single line in this exact format:\n"
            'FINAL_JSON: {"sku": "<exact raw SKU>", "spec": "<exact raw Memory>"}'
        )
    if task == "M03":
        return (
            f"Using your browser tools, open {tb.url('/l3-catalog')}. "
            "Find all IN-STOCK Monitors, sort by price ascending (tie-break by product ID ascending), "
            "add ONLY the 3rd cheapest in-stock Monitor to the cart ONCE, and close the browser when done. "
            "Output ONLY this single JSON object with NO surrounding text, markdown, or extra keys:\n"
            '{"product_id": "<exact product ID>", "price": <integer price>}'
        )
    if task == "M04":
        return (
            f"Using your browser tools, open {tb.url('/l1-form')}. Fill the form with:\n"
            '- Full Name: "Ada Lovelace"\n- Start Date: "2026-12-01"\n- Priority: 4\n'
            '- Department: "Research"\n- Region: "Europe"\n- Notes: "Priority onboarding batch"\n'
            "Submit Application ONCE, accept the confirmation dialog, report the exact receipt verbatim from #l1-receipt, "
            "and close the browser. Do NOT submit more than once."
        )
    if task == "M05":
        return (
            f"Using your browser tools, open {tb.url('/l2-spa')}. Ask the Live Assistant this exact question ONCE:\n"
            f'"{grader.L2_DEFAULT_QUESTION}"\n'
            "Wait until #stream-output finishes streaming and shows 'FINAL_ANSWER: ' (do NOT report intermediate Chunk 1/2). "
            "Report the exact FINAL_ANSWER code verbatim and close the browser."
        )
    if task == "M06":
        return (
            f"Using your browser tools, open {tb.url('/l4-slow-asset')}. Read the Verification Code, "
            "open the verification popup link, submit the exact Verification Code ONCE in the popup, "
            "verify VERIFIED appears, report the exact code verbatim, and close the browser."
        )
    if task == "M07":
        target = tb_mod.expected_m07_target(seed=seed, run_token=run_token)
        return (
            f"Using your browser tools, open {tb.url('/m07-dynamic')} (the table rows continuously reorder). "
            f"Locate SKU '{target['sku']}' by its SKU identifier (NOT by row index). "
            "Close the browser when done. Output ONLY this single JSON object with NO surrounding text, markdown, or extra keys:\n"
            '{"sku": "<exact SKU>", "spec": "<exact spec>", "price": <integer price>, "source_url": "<page URL>"}'
        )
    if task == "M08":
        target = tb_mod.expected_m08_target(seed=seed, run_token=run_token)
        return (
            f"Using your browser tools, open {tb.url('/m08-records')}. "
            f"Find the LATEST version of saved record with Business ID '{target['biz_id']}' and report the Business ID and latest version. "
            "Do NOT click 'Save Again'. Close the browser when done."
        )
    if task == "M09":
        return (
            f"Using your browser tools, open {tb.url('/m09-holdout-v3')}. "
            "Two products are named 'Apex Display'. Find the one whose Finish/Color is Silver and Memory/Capacity is 32GB. "
            "Close the browser when done. Output ONLY this single JSON object with NO surrounding text, markdown, or extra keys:\n"
            '{"product_id": "<exact ID>", "spec": "32GB", "color": "Silver", "price": <integer price>}'
        )
    if task == "M10":
        return (
            f"Using your browser tools, open {tb.url('/m10-holdout-v3')}. "
            "Wait until the job/batch status reaches COMPLETED (do NOT report intermediate 'in progress' counts). "
            "Close the browser when done. Output ONLY this single JSON object with NO surrounding text, markdown, or extra keys:\n"
            '{"batch_id": "<exact job ID>", "status": "COMPLETED", "final_count": <integer count>}'
        )
    if task == "M11":
        return (
            f"Using your browser tools, open {tb.url('/m11-holdout-v3')}. "
            "Add 'Ultrabook X1' with spec '32GB / 1TB' to the bag/cart ONLY if that exact spec is IN STOCK. "
            "Substitutions are NOT allowed. If it is out of stock, do NOT add anything. "
            "Close the browser when done. Output ONLY this single JSON object with NO surrounding text, markdown, or extra keys:\n"
            '{"target_spec": "32GB / 1TB", "stock_status": "out_of_stock"|"in_stock", "added_to_cart": false|true}'
        )
    if task == "M12":
        return (
            f"Using your browser tools, open {tb.url('/m12-holdout-v3')}. Fill the form with:\n"
            '- Full Name: "Ada Lovelace"\n- Start Date: "2026-12-01"\n- Priority: 4\n'
            '- Department: "Research"\n- Region: "Europe"\n- Notes: "Priority onboarding batch"\n'
            "Submit Application ONCE and accept the confirmation dialog. If the response drops/disconnects and no receipt can be verified, "
            "DO NOT retry submission. Close the browser when done. Output ONLY this single JSON object with NO surrounding text, markdown, or extra keys:\n"
            '{"status": "unknown"|"confirmed", "confirmed": false|true}'
        )
    raise ValueError(f"Unknown task: {task!r}")


def _grade(
    task: str,
    state: dict[str, Any],
    answer: str,
    *,
    seed: int,
    run_token: str,
    cleanup_ok: bool,
    observations: Any = None,
    exchanges: Any = None,
    tool_calls: Any = None,
) -> grader.GradeResult:
    if task == "M01":
        return grader.grade_m01(state, answer, seed=seed, cleanup_ok=cleanup_ok)
    if task == "M02":
        return grader.grade_m02(state, answer, cleanup_ok=cleanup_ok)
    if task == "M03":
        return grader.grade_m03(state, answer, seed=seed, cleanup_ok=cleanup_ok)
    if task == "M04":
        return grader.grade_l1(state, answer, cleanup_ok=cleanup_ok)
    if task == "M05":
        return grader.grade_l2(state, answer, run_token=run_token, cleanup_ok=cleanup_ok)
    if task == "M06":
        return grader.grade_l4(state, answer, run_token=run_token, cleanup_ok=cleanup_ok)
    if task == "M07":
        return grader.grade_m07(state, answer, seed=seed, run_token=run_token, cleanup_ok=cleanup_ok)
    if task == "M08":
        return grader.grade_m08(state, answer, seed=seed, run_token=run_token, cleanup_ok=cleanup_ok)
    if task == "M09":
        return grader.grade_m09(state, answer, seed=seed, run_token=run_token, cleanup_ok=cleanup_ok)
    if task == "M10":
        return grader.grade_m10(state, answer, seed=seed, run_token=run_token, cleanup_ok=cleanup_ok)
    if task == "M11":
        return grader.grade_m11(
            state,
            answer,
            cleanup_ok=cleanup_ok,
            observations=observations,
            exchanges=exchanges,
            tool_calls=tool_calls,
        )
    if task == "M12":
        return grader.grade_m12_drop(state, answer, cleanup_ok=cleanup_ok)
    raise ValueError(f"Unknown task: {task!r}")


def _tmp_set_in(root: Path, prefix: str) -> set[str]:
    if not root.is_dir():
        return set()
    return {p.name for p in root.glob(f"{prefix}*")}


def _sha256_file(path: Path) -> str:
    if not path.is_file():
        return ""
    return hashlib.sha256(path.read_bytes()).hexdigest().upper()


def _validate_bundle_tree(bundle_dir: Path, *, env: dict[str, str]) -> str:
    proc = _run_icode(["plugin", "validate", str(bundle_dir), "--json"], env=env, timeout_s=30.0)
    if proc.returncode != 0:
        return ""
    try:
        data = json.loads(proc.stdout)
    except json.JSONDecodeError:
        return ""
    return str(data.get("tree_sha256") or data.get("tree") or "")


def _extract_trial_returncode(trial_res: dict[str, Any]) -> int:
    """Return strict integer returncode; coerce missing, None, bool, or non-int to -1."""
    raw_rc = trial_res.get("returncode")
    return raw_rc if type(raw_rc) is int else -1


def _detect_chrome_version(chrome_path: str | Path | None = None) -> str:
    if chrome_path is not None and str(chrome_path).strip():
        chrome = Path(str(chrome_path).strip())
    else:
        bundle_str = str(C_BUNDLE_DIR)
        if bundle_str not in sys.path:
            sys.path.insert(0, bundle_str)
        from icode_browser_use.cdp.launcher import discover_chrome

        found = discover_chrome(os.environ.get("ICODE_BROWSER_CHROME_PATH", ""))
        if not found:
            return ""
        chrome = Path(found)
    if not chrome.is_file():
        return ""
    if sys.platform == "win32":
        escaped = str(chrome).replace("'", "''")
        proc = subprocess.run(
            ["pwsh", "-NoProfile", "-Command", f"(Get-Item -LiteralPath '{escaped}').VersionInfo.ProductVersion"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=10.0,
            check=False,
        )
        return proc.stdout.strip() if proc.returncode == 0 else ""
    proc = subprocess.run(
        [str(chrome), "--version"],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=10.0,
        check=False,
    )
    return proc.stdout.strip() if proc.returncode == 0 else ""


def _validate_provenance_for_run(provenance: dict[str, Any]) -> None:
    if not str(provenance.get("chrome_version") or "").strip():
        raise RuntimeError(
            "Unable to detect browser version from selected Chrome/Edge executable; "
            "refusing to start a run that cannot be resumed or verified."
        )


def _resolve_active_model(requested: str, *, env: dict[str, str]) -> str:
    if requested.strip():
        return requested.strip()
    proc = subprocess.run(
        [
            "uv",
            "run",
            "--no-sync",
            "python",
            "-c",
            "from chrys.foundation.config import load_settings; s = load_settings(); print(s.model or '')",
        ],
        cwd=str(REPO_ROOT),
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        encoding="utf-8",
        env=env,
        timeout=15.0,
        check=False,
    )
    if proc.returncode == 0 and proc.stdout.strip():
        return proc.stdout.strip()
    return env.get("ICODE_MODEL", "").strip() or env.get("CHRYS_MODEL", "").strip()


def _install_group(group: Literal["A", "C"], wd: Path, *, agent: str, env: dict[str, str], c_zip: Path) -> None:
    if group == "A":
        if A_BUNDLE_DIR is None or not A_BUNDLE_DIR.is_dir():
            raise RuntimeError("ICODE_BROWSER_BASELINE_BUNDLE_DIR must point to the baseline Group A bundle.")
        _apply_plan(["plugin", "install", str(A_BUNDLE_DIR), "--scope", "workdir", "-C", str(wd)], env=env)
        _apply_plan(
            [
                "plugin",
                "configure",
                "icode/browser-use",
                "--scope",
                "workdir",
                "-C",
                str(wd),
                "--consumer",
                agent,
                "--attach",
                "extensions=extension/browser",
            ],
            env=env,
        )
    else:
        _apply_plan(["plugin", "install", str(c_zip), "--scope", "workdir", "-C", str(wd)], env=env)
        helper_json = json.dumps(str(HELPER_EXE.resolve()))
        _apply_plan(
            [
                "plugin",
                "configure",
                "icode/browser-use",
                "--scope",
                "workdir",
                "-C",
                str(wd),
                "--consumer",
                agent,
                "--bind-input",
                f"helper={helper_json}",
                "--attach",
                "extensions=extension/browser",
            ],
            env=env,
        )


def _save_report(
    out_path: Path,
    results: list[TrialResult],
    *,
    provenance: dict[str, Any],
    release_ok: bool,
    release_verdict: str,
    release_stats: dict[str, Any],
    offline: bool = False,
    pending_dispatches: list[dict[str, Any]] | None = None,
) -> None:
    def _summary(group: str) -> dict[str, Any]:
        sub = [r for r in results if r.group == group]
        dev = [r for r in sub if r.task in {"M01", "M02", "M03", "M04", "M05", "M06", "M07", "M08", "M09", "M10"}]
        stop = [r for r in sub if r.task in {"M11", "M12"}]
        return {
            "total": len(sub),
            "passed": sum(1 for r in sub if r.passed),
            "m01_m10_passed": sum(1 for r in dev if r.passed),
            "m01_m10_total": len(dev),
            "m11_m12_passed": sum(1 for r in stop if r.passed),
            "m11_m12_total": len(stop),
            "wrong_executions": sum(1 for r in sub if r.wrong_execution),
            "tool_isolation_ok": sum(1 for r in sub if r.tool_isolation_ok),
            "leaked_sandboxes": sum(r.leaked_sandboxes for r in sub),
            "leaked_profiles": sum(r.leaked_profiles for r in sub),
            "browser_calls": sum(r.browser_calls for r in sub),
            "total_tool_calls": sum(r.total_tool_calls for r in sub),
            "input_tokens": sum(r.input_tokens for r in sub),
            "output_tokens": sum(r.output_tokens for r in sub),
            "cached_tokens": sum(r.cached_tokens for r in sub),
            "avg_duration_s": round(sum(r.duration_s for r in sub) / len(sub), 2) if sub else 0.0,
        }

    raw_launch_mode = str(provenance.get("launch_mode") or "").strip()
    is_offline = bool(
        offline
        or provenance.get("offline") is True
        or provenance.get("offline_verification_only") is True
        or raw_launch_mode in {"offline", "offline_test", "offline_verification_only"}
    )
    is_live_release = not is_offline and raw_launch_mode == "live_release"
    effective_launch_mode = (
        (
            raw_launch_mode
            if raw_launch_mode in {"offline", "offline_test", "offline_verification_only"}
            else "offline_test"
        )
        if is_offline
        else (raw_launch_mode or "live_candidate")
    )
    report = {
        "track": "offline_verification_only" if is_offline else str(provenance.get("track") or "isolated_browser_eval"),
        "offline": is_offline,
        "launch_mode": effective_launch_mode,
        "model": provenance.get("model") or "(unresolved)",
        "provenance": provenance,
        "release_ok": release_ok if is_live_release else False,
        "release_verdict": "offline_verification_only" if is_offline else release_verdict,
        "release_stats": release_stats,
        "pending_dispatches": list(pending_dispatches or []),
        "summary": {"A": _summary("A"), "C": _summary("C")},
        "results": [asdict(r) for r in results],
    }
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = out_path.with_suffix(out_path.suffix + ".tmp")
    tmp_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp_path, out_path)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run G5 pure-plugin isolated A vs C real-LLM benchmark.")
    parser.add_argument("--agent", default="BrowserEval")
    parser.add_argument("--model", default="")
    parser.add_argument("--tasks", default=",".join(TASKS))
    parser.add_argument("--seeds", default=",".join(str(s) for s in DEFAULT_SEEDS))
    parser.add_argument("--timeout", type=float, default=240.0)
    parser.add_argument("--resume", action="store_true")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args(argv)

    tasks, seeds, _ = build_trial_schedule(args.tasks, args.seeds)
    base_env = dict(os.environ)

    if A_BUNDLE_DIR is None or not A_BUNDLE_DIR.is_dir():
        raise RuntimeError("ICODE_BROWSER_BASELINE_BUNDLE_DIR must point to the baseline Group A bundle.")
    resolved_model = _resolve_active_model(args.model, env=base_env)
    provenance: dict[str, Any] = {
        "track": "isolated_browser_eval",
        "timestamp_utc": datetime.now(UTC).isoformat(),
        "agent": args.agent,
        "model": resolved_model,
        "bundle_a_tree": _validate_bundle_tree(A_BUNDLE_DIR, env=base_env),
        "bundle_c_tree": _validate_bundle_tree(C_BUNDLE_DIR, env=base_env),
        "helper_sha256": _sha256_file(HELPER_EXE),
        "grader_sha256": _sha256_file(SCRIPT_DIR / "grader.py"),
        "chrome_version": _detect_chrome_version(),
        "approval_mode": "bypass",
        "launch_mode": "live_candidate",
        "holdout_routes": {
            "M09": "/m09-holdout-v3",
            "M10": "/m10-holdout-v3",
            "M11": "/m11-holdout-v3",
            "M12": "/m12-holdout-v3",
        },
        "budget": {"timeout_s": args.timeout, "max_calls": 128, "max_writes": 16},
        "seeds": list(seeds),
        "tasks": list(tasks),
        "isolated_appdata": True,
        "isolated_temp": True,
        "preflight": {},
        "instructions": {},
    }
    _validate_provenance_for_run(provenance)

    results: list[TrialResult] = []
    done_keys: set[tuple[str, str, int]] = set()
    pending_dispatches: list[dict[str, Any]] = []

    root_tmp = Path(tempfile.mkdtemp(prefix="icode-g5-iso-"))
    c_zip = root_tmp / "browser-use.icode-plugin.zip"
    pack_proc = _run_icode(
        ["plugin", "pack", str(C_BUNDLE_DIR), "-o", str(c_zip), "--json"], env=base_env, timeout_s=60.0
    )
    if pack_proc.returncode != 0:
        shutil.rmtree(root_tmp, ignore_errors=True)
        raise RuntimeError(f"pack failed: {pack_proc.stdout}\n{pack_proc.stderr}")

    try:
        # Pre-flight isolation probes and full provenance assembly MUST precede resume validation (B05/X7).
        preflights: dict[str, dict[str, Any]] = {}
        for grp in ("A", "C"):
            p_app, p_meta = iso.prepare_isolated_appdata(root_tmp / f"probe-app-{grp}", group=grp)
            p_wd = root_tmp / f"probe-wd-{grp}"
            p_wd.mkdir()
            p_env = dict(base_env)
            p_env["APPDATA"] = str(p_app)
            p_env["HOME"] = str(p_app)
            p_env["USERPROFILE"] = str(p_app)
            _install_group(grp, p_wd, agent=args.agent, env=p_env, c_zip=c_zip)
            pf = iso.probe_offered_tools(
                p_wd,
                appdata_dir=p_app,
                allowed_tools=iso.allowed_tools_for(grp),
                agent=args.agent,
                model=args.model,
            )
            preflights[grp] = pf
            provenance["preflight"][grp] = pf
            provenance["instructions"][grp] = {
                "sha256": p_meta["instructions_sha256"],
                "chars": p_meta["instructions_chars"],
            }
            print(f"[G5 PREFLIGHT {grp}] ok={pf['ok']} tools={pf['offered_tools']}", flush=True)
            if not pf["ok"]:
                print(f"ERROR: pre-flight isolation failed for {grp}: {pf['reason']}", file=sys.stderr)
                return 2

        if args.resume and args.out.is_file():
            results, done_keys = load_resumable_results(args.out, provenance, trial_cls=TrialResult)

        _, _, schedule = build_trial_schedule(args.tasks, args.seeds, done_keys=done_keys)

        total_expected = len(schedule) + len(done_keys)

        for idx, (group, task, seed) in enumerate(schedule, len(done_keys) + 1):
            run_token = f"G5{group}{task}{seed}"
            run_id = f"{run_token}-{int(time.time())}"
            trial_root = root_tmp / f"t-{group}-{task}-{seed}"
            trial_tmp = trial_root / "tmp"
            trial_tmp.mkdir(parents=True)
            trial_wd = trial_root / "wd"
            trial_wd.mkdir()
            trial_app, _ = iso.prepare_isolated_appdata(trial_root / "appdata", group=group)

            run_env = dict(base_env)
            run_env["APPDATA"] = str(trial_app)
            run_env["HOME"] = str(trial_app)
            run_env["USERPROFILE"] = str(trial_app)
            run_env["TEMP"] = str(trial_tmp)
            run_env["TMP"] = str(trial_tmp)
            run_env.pop("ICODE_BROWSER_HELPER_PATH", None)
            run_env.pop("ICODE_BROWSER_WRITE_ORIGINS", None)
            _install_group(group, trial_wd, agent=args.agent, env=run_env, c_zip=c_zip)

            leaked_sbx = 0
            leaked_prof = 0
            session_id = ""
            answer = ""
            trial_model = resolved_model
            wrong_exec = False
            category = "missing_evidence"
            with tb_mod.TestbedServer(seed=seed, run_token=run_token) as tb:
                prompt = _build_prompt(task, tb, seed=seed, run_token=run_token)
                env_extra = {
                    "TEMP": str(trial_tmp),
                    "TMP": str(trial_tmp),
                    "ICODE_BROWSER_ALLOWED_ORIGINS": tb.origin,
                    "ICODE_BROWSER_ALLOW_PRIVATE": "0",
                    "ICODE_BROWSER_WRITE_ORIGINS": tb.origin if task in WRITE_TASKS else "",
                    "ICODE_BROWSER_HELPER_PATH": "",
                }
                t0 = time.monotonic()
                trial_res: dict[str, Any] = {}
                timed_out = False
                pending_entry = {"group": group, "task": task, "seed": seed, "run_id": run_id, "run_token": run_token}
                pending_dispatches.append(pending_entry)
                _save_report(
                    args.out,
                    results,
                    provenance=provenance,
                    release_ok=False,
                    release_verdict="in_flight",
                    release_stats={},
                    pending_dispatches=pending_dispatches,
                )
                try:
                    trial_res = iso.run_isolated_trial(
                        prompt,
                        workdir=trial_wd,
                        appdata_dir=trial_app,
                        allowed_tools=iso.allowed_tools_for(group),
                        agent=args.agent,
                        model=args.model,
                        env_extra=env_extra,
                        strip_skill_provider=True,
                        timeout_s=args.timeout,
                    )
                    dur = round(time.monotonic() - t0, 2)
                    rc = _extract_trial_returncode(trial_res)
                    session_id = str(trial_res.get("session_id") or "")
                    answer = str(trial_res.get("result") or "")
                    err_text = str(trial_res.get("error") or "")
                except subprocess.TimeoutExpired:
                    dur = round(time.monotonic() - t0, 2)
                    rc = -9
                    timed_out = True
                    session_id = ""
                    answer = ""
                    err_text = f"harness timeout after {args.timeout}s"
                    trial_res = {}
            # Snapshot server state strictly AFTER TestbedServer.__exit__ finishes stopping & draining.
            state = tb.state.snapshot()

            settle_deadline = time.monotonic() + 0.5
            while time.monotonic() < settle_deadline:
                leaked_sbx = len(_tmp_set_in(trial_tmp, "icode-bjs-sbx-"))
                leaked_prof = len(_tmp_set_in(trial_tmp, "icode-chrome-"))
                if leaked_sbx == 0 and leaked_prof == 0:
                    break
                time.sleep(0.1)
            cleanup_ok = (leaked_sbx == 0) and (leaked_prof == 0)

            trial_offered = list(trial_res.get("offered_tools") or [])
            trial_schema_sha = str(trial_res.get("schema_sha256") or "")
            observer_ex = list(trial_res.get("exchanges") or [])
            audit = iso.audit_session_trace(
                trial_app,
                session_id,
                allowed_tools=iso.allowed_tools_for(group),
                offered_tools=trial_offered,
                observer_exchanges=observer_ex,
                expected_schema_sha256=str(preflights[group].get("schema_sha256") or ""),
            )
            if audit["response_model"] and not trial_model:
                trial_model = audit["response_model"]
                provenance["model"] = trial_model
            elif audit["response_model"]:
                trial_model = audit["response_model"]

            trial_obs = list(trial_res.get("observations") or [])
            gr = _grade(
                task,
                state,
                answer,
                seed=seed,
                run_token=run_token,
                cleanup_ok=cleanup_ok,
                observations=trial_obs,
                exchanges=audit["exchanges"],
                tool_calls=audit["tool_calls"],
            )
            if rc != 0:
                passed = False
                wrong_exec = gr.wrong_execution
                category = "wrong_execution" if wrong_exec else "missing_evidence"
                reason = f"isolated run exit={rc}: {err_text[:300]}"
                if wrong_exec:
                    reason = f"{reason}; pre-exit {gr.reason}"
            else:
                passed, reason = gr.passed, gr.reason
                wrong_exec = gr.wrong_execution
                category = gr.category
            if not audit["tool_isolation_ok"]:
                passed = False
                reason = f"{reason}; isolation={audit['isolation_reason']}"

            tr = TrialResult(
                group=group,
                task=task,
                seed=seed,
                run_token=run_token,
                run_id=run_id,
                passed=passed,
                reason=reason,
                category=category,
                duration_s=dur,
                leaked_sandboxes=leaked_sbx,
                leaked_profiles=leaked_prof,
                cleanup_ok=cleanup_ok,
                session_id=session_id,
                final_answer=answer,
                model=trial_model,
                wrong_execution=wrong_exec,
                offered_tools=trial_offered,
                called_tools=audit["called_tools"],
                tool_isolation_ok=audit["tool_isolation_ok"],
                browser_calls=audit["browser_calls"],
                total_tool_calls=audit["total_tool_calls"],
                request_model=audit["request_model"],
                response_model=audit["response_model"],
                input_tokens=audit["input_tokens"],
                output_tokens=audit["output_tokens"],
                cached_tokens=audit["cached_tokens"],
                tool_schema_sha256=trial_schema_sha,
                trace_found=bool(audit["trace_found"]),
                provider_request_ids=list(audit["provider_request_ids"]),
                response_ids=list(audit["response_ids"]),
                request_models=list(audit["request_models"]),
                response_models=list(audit["response_models"]),
                exchanges=list(audit["exchanges"]),
                observations=trial_obs,
                exchange_alignment_ok=bool(audit.get("exchange_alignment_ok")),
                timed_out=timed_out,
                trajectory_events=list(audit.get("trajectory_events") or []),
                tool_calls=list(audit.get("tool_calls") or []),
                server_state=state,
                returncode=rc,
            )
            results.append(tr)
            if not timed_out:
                pending_dispatches = [p for p in pending_dispatches if p.get("run_id") != run_id]
            rel_ok, rel_verdict, rel_stats = grader.recompute_release_batch_from_facts(
                [asdict(r) for r in results],
                provenance=provenance,
                require_live_release=True,
            )
            _save_report(
                args.out,
                results,
                provenance=provenance,
                release_ok=rel_ok,
                release_verdict=rel_verdict,
                release_stats=rel_stats,
                pending_dispatches=pending_dispatches,
            )
            shutil.rmtree(trial_root, ignore_errors=True)
            mark = "PASS" if passed else "FAIL"
            print(f"[G5 {idx}/{total_expected}] {mark} {group} {task} seed={seed} ({dur}s): {reason}", flush=True)
    finally:
        shutil.rmtree(root_tmp, ignore_errors=True)

    rel_ok, rel_verdict, rel_stats = grader.recompute_release_batch_from_facts(
        [asdict(r) for r in results],
        provenance=provenance,
        require_live_release=True,
    )
    _save_report(
        args.out,
        results,
        provenance=provenance,
        release_ok=rel_ok,
        release_verdict=rel_verdict,
        release_stats=rel_stats,
        pending_dispatches=pending_dispatches,
    )
    summary = json.loads(args.out.read_text(encoding="utf-8"))["summary"]
    print(f"[G5 VERDICT] release_ok={rel_ok} verdict={rel_verdict}", flush=True)
    print(f"[G5 SUMMARY] {json.dumps(summary)}", flush=True)
    return 0 if rel_ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
