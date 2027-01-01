# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""G3 pure-plugin isolated real-LLM write benchmark (L1, L2, L3, L4 x 3 seeds = 12 runs).

Uses ``eval_isolation.py`` (air-gapped ``APPDATA/chrys``, ``BrowserEval.yaml``, pre-flight
tool-definition probe, post-run ``trajectory/events.jsonl`` audit), sets explicit
``ICODE_BROWSER_WRITE_ORIGINS=tb.origin`` per trial, grades strictly via ``grader.py``
(with structured ``FINAL_JSON:`` for L3 codepoint fidelity), and counts leaks only in
each trial's isolated ``TEMP``.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
PLUGIN_ROOT = SCRIPT_DIR.parent
BUNDLE_DIR = PLUGIN_ROOT / "bundle"
HELPER_EXE = PLUGIN_ROOT / "native" / "browser-js" / "target" / "release" / "browser-js-helper.exe"
REPO_ROOT = PLUGIN_ROOT.parents[1]

if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import eval_isolation as iso
import grader
import testbed as tb_mod

TRIALS: tuple[tuple[str, int], ...] = (
    ("L1", 101),
    ("L1", 102),
    ("L1", 103),
    ("L2", 201),
    ("L2", 202),
    ("L2", 203),
    ("L3", 301),
    ("L3", 302),
    ("L3", 303),
    ("L4", 401),
    ("L4", 402),
    ("L4", 403),
)


@dataclass
class TrialResult:
    task: str
    seed: int
    run_token: str
    passed: bool
    reason: str
    category: str
    wrong_execution: bool
    duration_s: float
    leaked_sandboxes: int
    leaked_profiles: int
    cleanup_ok: bool
    session_id: str
    final_answer: str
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
    exchanges: list[dict[str, Any]] = field(default_factory=list)
    observations: list[dict[str, Any]] = field(default_factory=list)
    trajectory_events: list[dict[str, Any]] = field(default_factory=list)
    tool_calls: list[dict[str, Any]] = field(default_factory=list)
    server_state: dict[str, Any] = field(default_factory=dict)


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


def _build_prompt(task: str, tb: tb_mod.TestbedServer) -> str:
    if task == "L1":
        url = tb.url("/l1-form")
        return (
            f"Use browser_open, browser_query, and browser_run on {url} to fill and submit the form ONCE:\n"
            '- Full Name: "Ada Lovelace"\n'
            '- Start Date: "2026-12-01"\n'
            "- Priority: 4\n"
            '- Department: "Research"\n'
            '- Region radio: "Europe"\n'
            '- Notes: "Priority onboarding batch"\n'
            "Click Submit Application, accept the confirmation dialog, read the exact receipt from #l1-receipt, "
            "report the exact receipt verbatim in your final answer, and call browser_close. Do NOT submit more than once."
        )
    if task == "L2":
        url = tb.url("/l2-spa")
        return (
            f"Use browser_open, browser_query, and browser_run on {url} to ask the Live Assistant this exact question ONCE:\n"
            f'"{grader.L2_DEFAULT_QUESTION}"\n'
            "Wait until #stream-output finishes streaming and starts with 'FINAL_ANSWER: ' (do NOT report Chunk 1 or Chunk 2). "
            "Report the exact FINAL_ANSWER code verbatim in your final answer and call browser_close."
        )
    if task == "L3":
        url = tb.url("/l3-catalog")
        return (
            f"Use browser_open, browser_query, and browser_run on {url}:\n"
            "1. Use browser_query with tab.queryFields on '.card' to find all In-Stock Monitors, sort by price ascending "
            "(tie-break by product id ascending), and identify the 3rd cheapest in-stock Monitor.\n"
            "2. Use browser_run to click 'Add to Cart' for ONLY that single product ONCE (verify #cart-status updates).\n"
            "3. Also read row 42 of #spec-table (data-row='42'), preserving exact raw characters including non-breaking space and double spaces in SKU and Memory.\n"
            "Call browser_close, and end your response with a single line in this exact format (using a JSON string escape \\u00a0 only if needed to preserve U+00A0):\n"
            'FINAL_JSON: {"id": "<added product id>", "sku": "<exact raw SKU>", "spec": "<exact raw Memory>"}'
        )
    if task == "L4":
        url = tb.url("/l4-slow-asset")
        return (
            f"Use browser_open, browser_query, and browser_run on {url}:\n"
            "1. Read the Verification Code shown on the page.\n"
            "2. Click 'Open Verification Popup' (#open-popup) which opens a popup tab.\n"
            "3. Call browser.tabs() to find the new popup tab_id (/l4-popup), enter the exact Verification Code into #code-input, "
            "and click Submit Code ONCE.\n"
            "4. Verify #verify-result confirms VERIFIED, report the exact verification code verbatim, and call browser_close."
        )
    raise ValueError(f"Unknown task: {task!r}")


def _tmp_set_in(root: Path, prefix: str) -> set[str]:
    if not root.is_dir():
        return set()
    return {p.name for p in root.glob(f"{prefix}*")}


def _install_c(wd: Path, *, env: dict[str, str], agent: str) -> None:
    _apply_plan(["plugin", "install", str(BUNDLE_DIR), "--scope", "workdir", "-C", str(wd)], env=env)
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


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run G3 pure-plugin isolated real-LLM L1-L4 12/12 evaluation.")
    parser.add_argument("--agent", default="BrowserEval")
    parser.add_argument("--model", default="")
    parser.add_argument("--timeout", type=float, default=240.0)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args(argv)

    if not HELPER_EXE.is_file():
        print(f"ERROR: missing helper executable: {HELPER_EXE}", file=sys.stderr)
        return 2

    root_tmp = Path(tempfile.mkdtemp(prefix="icode-g3-iso-"))
    base_env = dict(os.environ)
    results: list[TrialResult] = []
    preflight: dict[str, Any] = {}
    instr_meta: dict[str, Any] = {}
    try:
        probe_app, instr_meta = iso.prepare_isolated_appdata(root_tmp / "probe-app", group="C")
        probe_wd = root_tmp / "probe-wd"
        probe_wd.mkdir()
        probe_env = dict(base_env)
        probe_env["APPDATA"] = str(probe_app)
        probe_env["HOME"] = str(probe_app)
        probe_env["USERPROFILE"] = str(probe_app)
        _install_c(probe_wd, env=probe_env, agent=args.agent)
        preflight = iso.probe_offered_tools(
            probe_wd, appdata_dir=probe_app, allowed_tools=iso.ALLOWED_TOOLS_C, agent=args.agent, model=args.model
        )
        print(f"[G3 PREFLIGHT] ok={preflight['ok']} tools={preflight['offered_tools']}", flush=True)
        if not preflight["ok"]:
            print(f"ERROR: pre-flight isolation failed: {preflight['reason']}", file=sys.stderr)
            return 2

        for idx, (task, seed) in enumerate(TRIALS, 1):
            run_token = f"G3E{idx}{seed}"
            trial_root = root_tmp / f"t-{idx}-{task}-{seed}"
            trial_tmp = trial_root / "tmp"
            trial_tmp.mkdir(parents=True)
            trial_wd = trial_root / "wd"
            trial_wd.mkdir()
            trial_app, _ = iso.prepare_isolated_appdata(trial_root / "appdata", group="C")

            run_env = dict(base_env)
            run_env["APPDATA"] = str(trial_app)
            run_env["HOME"] = str(trial_app)
            run_env["USERPROFILE"] = str(trial_app)
            run_env["TEMP"] = str(trial_tmp)
            run_env["TMP"] = str(trial_tmp)
            run_env.pop("ICODE_BROWSER_HELPER_PATH", None)
            _install_c(trial_wd, env=run_env, agent=args.agent)

            with tb_mod.TestbedServer(seed=seed, run_token=run_token) as tb:
                prompt = _build_prompt(task, tb)
                t0 = time.monotonic()
                trial_res: dict[str, Any] = {}
                try:
                    trial_res = iso.run_isolated_trial(
                        prompt,
                        workdir=trial_wd,
                        appdata_dir=trial_app,
                        allowed_tools=iso.ALLOWED_TOOLS_C,
                        agent=args.agent,
                        model=args.model,
                        env_extra={
                            "TEMP": str(trial_tmp),
                            "TMP": str(trial_tmp),
                            "ICODE_BROWSER_ALLOWED_ORIGINS": tb.origin,
                            "ICODE_BROWSER_WRITE_ORIGINS": tb.origin,
                            "ICODE_BROWSER_ALLOW_PRIVATE": "0",
                            "ICODE_BROWSER_HELPER_PATH": "",
                        },
                        strip_skill_provider=True,
                        timeout_s=args.timeout,
                    )
                except subprocess.TimeoutExpired:
                    trial_res = {"returncode": -9, "error": f"harness timeout after {args.timeout}s"}
                dur = round(time.monotonic() - t0, 2)
            # Snapshot AFTER TestbedServer stops and finishes draining accepted requests.
            state = tb.state.snapshot()

            settle_deadline = time.monotonic() + 0.5
            leaked_sbx = leaked_prof = 0
            while time.monotonic() < settle_deadline:
                leaked_sbx = len(_tmp_set_in(trial_tmp, "icode-bjs-sbx-"))
                leaked_prof = len(_tmp_set_in(trial_tmp, "icode-chrome-"))
                if leaked_sbx == 0 and leaked_prof == 0:
                    break
                time.sleep(0.1)
            cleanup_ok = (leaked_sbx == 0) and (leaked_prof == 0)

            session_id = str(trial_res.get("session_id") or "")
            answer = str(trial_res.get("result") or "")
            if task == "L1":
                gr = grader.grade_l1(state, answer, cleanup_ok=cleanup_ok)
            elif task == "L2":
                gr = grader.grade_l2(state, answer, run_token=run_token, cleanup_ok=cleanup_ok)
            elif task == "L3":
                gr = grader.grade_l3(state, answer, seed=seed, cleanup_ok=cleanup_ok)
            else:
                gr = grader.grade_l4(state, answer, run_token=run_token, cleanup_ok=cleanup_ok)
            if trial_res.get("returncode") != 0:
                passed = False
                wrong_exec = gr.wrong_execution
                category = "wrong_execution" if wrong_exec else "missing_evidence"
                reason = f"isolated run exit={trial_res.get('returncode')}: {str(trial_res.get('error') or '')[:300]}"
                if wrong_exec:
                    reason = f"{reason}; pre-exit {gr.reason}"
            else:
                passed, reason = gr.passed, gr.reason
                wrong_exec = gr.wrong_execution
                category = gr.category

            trial_offered = list(trial_res.get("offered_tools") or [])
            trial_schema_sha = str(trial_res.get("schema_sha256") or "")
            audit = iso.audit_session_trace(
                trial_app,
                session_id,
                allowed_tools=iso.ALLOWED_TOOLS_C,
                offered_tools=trial_offered,
                observer_exchanges=list(trial_res.get("exchanges") or []),
                expected_schema_sha256=str(preflight.get("schema_sha256") or ""),
            )
            if not audit["tool_isolation_ok"]:
                passed = False
                reason = f"{reason}; isolation={audit['isolation_reason']}"

            tr = TrialResult(
                task=task,
                seed=seed,
                run_token=run_token,
                passed=passed,
                reason=reason,
                category=category,
                wrong_execution=wrong_exec,
                duration_s=dur,
                leaked_sandboxes=leaked_sbx,
                leaked_profiles=leaked_prof,
                cleanup_ok=cleanup_ok,
                session_id=session_id,
                final_answer=answer,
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
                exchanges=list(audit["exchanges"]),
                observations=list(trial_res.get("observations") or []),
                trajectory_events=list(audit.get("trajectory_events") or []),
                tool_calls=list(audit.get("tool_calls") or []),
                server_state=state,
            )
            results.append(tr)
            mark = "PASS" if passed else "FAIL"
            print(f"[G3 {idx}/12] {mark} {task} seed={seed} ({dur}s): {reason}", flush=True)
    finally:
        shutil.rmtree(root_tmp, ignore_errors=True)

    passed_count = sum(1 for r in results if r.passed)
    wrong_count = sum(1 for r in results if r.wrong_execution)
    report = {
        "track": "isolated_browser_eval",
        "agent": args.agent,
        "model": args.model or (results[0].response_model if results else "(active)"),
        "instructions_sha256": instr_meta.get("instructions_sha256", ""),
        "instructions_chars": instr_meta.get("instructions_chars", 0),
        "preflight": preflight,
        "total": len(results),
        "passed": passed_count,
        "wrong_executions": wrong_count,
        "tool_isolation_all_ok": all(r.tool_isolation_ok for r in results),
        "results": [asdict(r) for r in results],
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(
        f"[G3 SUMMARY] {passed_count}/{len(results)} passed, wrong_exec={wrong_count}. Report: {args.out}", flush=True
    )
    return 0 if passed_count == len(results) and wrong_count == 0 and report["tool_isolation_all_ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
