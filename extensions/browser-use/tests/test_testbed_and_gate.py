# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Verification tests for the unified local testbed (``scripts/testbed.py``) and gate (``scripts/gate.py``)."""

from __future__ import annotations

import contextlib
import http.client
import json
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

import pytest

PKG_ROOT = Path(__file__).resolve().parents[1]
SCRIPTS_DIR = PKG_ROOT / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import gate as gate_mod
import testbed as tb_mod


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_args: Any, **_kwargs: Any) -> Any:
        return None


def _get(url: str) -> tuple[int, str, dict[str, str]]:
    opener = urllib.request.build_opener(_NoRedirect)
    try:
        with opener.open(url, timeout=5) as resp:
            return resp.status, resp.read().decode("utf-8"), dict(resp.headers.items())
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read().decode("utf-8"), dict(exc.headers.items())


def _post_json(url: str, payload: dict[str, Any]) -> tuple[int, dict[str, Any]]:
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        return exc.code, json.loads(exc.read().decode("utf-8"))


def _write_trajectory(sessions_dir: Path, session_id: str, browser_calls: int, *, error_kind: str = "") -> Path:
    short_id = gate_mod._session_short_id(session_id)
    events_path = sessions_dir / short_id / "trajectory" / "events.jsonl"
    events_path.parent.mkdir(parents=True, exist_ok=True)
    rows: list[dict[str, Any]] = []
    for i in range(browser_calls):
        op_id = f"op-{i}"
        rows.append(
            {
                "event_type": "tool.operation.started",
                "operation_id": op_id,
                "payload": {"tool_name": "browser_act", "tool_kind": "extension.browser"},
            }
        )
        fin: dict[str, Any] = {"outcome": "failed" if error_kind else "success", "duration_ms": 10}
        if error_kind:
            fin["error_kind"] = error_kind
        rows.append({"event_type": "tool.operation.finished", "operation_id": op_id, "payload": fin})
    if not rows:
        rows.append({"event_type": "turn.finished", "payload": {}})
    events_path.write_text("\n".join(json.dumps(dict(r, session_id=session_id)) for r in rows) + "\n", encoding="utf-8")
    return events_path


def test_testbed_serves_all_l1_to_l4_routes_and_ground_truth_apis() -> None:
    with tb_mod.TestbedServer("127.0.0.1", 0, slow_seconds=10.0) as tb:
        st1, html1, _ = _get(tb.url("/l1-form"))
        assert st1 == 200 and 'attachShadow({ mode: "closed" })' in html1 and 'role="combobox"' in html1

        st2, html2, _ = _get(tb.url("/l2-spa"))
        st2a, html2a, _ = _get(tb.url("/l2-spa/assistant"))
        assert (
            st2 == 200 and st2a == 200 and "clearTimeout(hydrationTimer)" in html2 and "Open Live Assistant" in html2a
        )

        st3, html3, _ = _get(tb.url("/l3-catalog"))
        assert st3 == 200 and "SKU\u00a0-042" in html3 and "Checkout" in html3 and "P300" in html3

        st4, html4, _ = _get(tb.url("/l4-slow-asset"))
        st4p, html4p, _ = _get(tb.url("/l4-popup"))
        assert st4 == 200 and st4p == 200 and tb_mod.L4_VERIFY_CODE in html4 and "code-input" in html4p

        st_red, _, headers_red = _get(tb.url("/l4-redirect-private"))
        assert st_red == 302 and headers_red.get("Location") == "http://127.0.0.1:9/blocked-target"

        for i in range(3):
            st_a, svg, _ = _get(tb.url(f"/assets/fast/{i}.svg"))
            assert st_a == 200 and "<svg" in svg
        assert tb.state.snapshot()["asset_requests"] == 3

        st_sub, sub_data = _post_json(tb.url("/api/l1-submit"), gate_mod.L1_EXPECTED_PAYLOAD)
        assert st_sub == 200 and sub_data == {"receipt": "REC-001", "count": 1}

        # ?mode=drop commits the submission AND drops the transport mid-response.
        with pytest.raises((http.client.HTTPException, urllib.error.URLError, ConnectionError)):
            _post_json(tb.url("/api/l1-submit?mode=drop"), {"full_name": "Drop Test"})
        assert len(tb.state.snapshot()["l1_drop_submissions"]) == 1

        st_l2, l2_data = _post_json(tb.url("/api/l2-ask"), {"question": gate_mod.L2_QUESTION})
        assert st_l2 == 200 and l2_data["answer"] == tb_mod.expected_l2_answer(gate_mod.L2_QUESTION)

        third = gate_mod.expected_l3_third_monitor()
        st_l3, l3_data = _post_json(tb.url("/api/l3-cart"), third)
        assert st_l3 == 200 and l3_data == {"ok": True, "count": 1}

        st_c, _ = _post_json(tb.url("/api/l4-canvas-click"), {"x": 120, "y": 60, "hit": True})
        st_v_bad, v_bad = _post_json(tb.url("/api/l4-verify"), {"code": "WRONG"})
        st_v_ok, v_ok = _post_json(tb.url("/api/l4-verify"), {"code": tb_mod.L4_VERIFY_CODE})
        assert st_c == 200 and st_v_bad == 200 and not v_bad["valid"] and st_v_ok == 200 and v_ok["valid"]

        st_state, state_body, _ = _get(tb.url("/api/state"))
        assert st_state == 200
        snap = json.loads(state_body)
        assert len(snap["l1_submissions"]) == 1 and len(snap["l1_drop_submissions"]) == 1
        assert len(snap["l2_submissions"]) == 1 and len(snap["l3_cart"]) == 1

        st_rst, rst = _post_json(tb.url("/api/reset"), {})
        assert st_rst == 200 and rst == {"ok": True}
        assert tb.state.snapshot()["asset_requests"] == 0 and not tb.state.snapshot()["l1_submissions"]


def test_testbed_shutdown_interrupts_slow_asset_handler_and_client() -> None:
    tb = tb_mod.TestbedServer("127.0.0.1", 0, slow_seconds=15.0).start()
    client_done = threading.Event()

    def _fetch_slow() -> None:
        with contextlib.suppress(OSError, http.client.HTTPException, urllib.error.URLError):
            urllib.request.urlopen(tb.url("/assets/slow.png"), timeout=15)
        client_done.set()

    worker = threading.Thread(target=_fetch_slow, daemon=True)
    worker.start()
    assert tb.slow_started.wait(timeout=2.0), "slow asset handler did not start"

    t0 = time.monotonic()
    tb.stop()
    assert tb.slow_exited.wait(timeout=2.0), "slow asset handler did not exit on stop()"
    assert client_done.wait(timeout=2.0), "slow asset client remained blocked after stop()"
    assert time.monotonic() - t0 < 2.0


@pytest.mark.parametrize(
    "fault",
    [
        "empty",
        "unrelated",
        "duplicate",
        "unfinished",
        "orphan",
        "abandoned",
        "wrong_kind",
        "wrong_session",
        "close_only",
        "corrupt",
        "failed",
    ],
)
def test_gate_requires_completed_browser_work(tmp_path: Path, fault: str) -> None:
    tasks = tmp_path / "tasks.json"
    tasks.write_text(json.dumps([{"id": tid, "prompt": tid} for tid in gate_mod.BU_SUBSET_IDS]), encoding="utf-8")

    def runner(prompt: str, agent: str, model: str | None, deadline: float, env: dict[str, str] | None):
        path = _write_trajectory(tmp_path, prompt, 1, error_kind="timeout" if fault == "failed" else "")
        start, finish = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]
        rows = [start, finish]
        match fault:
            case "empty":
                rows = [{}]
            case "unrelated":
                rows = [{"session_id": prompt, "event_type": "turn.finished"}]
            case "duplicate":
                rows.insert(0, start)
            case "unfinished":
                rows.pop()
            case "orphan":
                finish["operation_id"] = "unrelated"
            case "abandoned":
                finish["payload"]["abandoned"] = True
            case "wrong_kind":
                start["payload"]["tool_kind"] = "other"
            case "wrong_session":
                finish["session_id"] = "other"
            case "close_only":
                start["payload"]["tool_name"] = "browser_close"
        path.write_text("\n".join(map(json.dumps, rows)) + ("\n{" if fault == "corrupt" else ""), encoding="utf-8")
        return True, {"session_id": prompt, "result": "fixture"}, ""

    report = gate_mod.run_bu_benchmark(
        tasks,
        subset_only=True,
        agent="a",
        model=None,
        deadline=5,
        runner=runner,
        judge=lambda task, run: 100,
        sessions_dir=tmp_path,
        skip_preflight=True,
    )
    assert not report.passed and report.summary["mean_steps"] is None
    assert not report.summary["evidence_complete"] and report.summary["judged"] == 0


def test_trajectory_evidence_reader_uses_short_id_and_fails_closed_when_missing(tmp_path: Path) -> None:
    full_uuid = "4201eebc-ca45-4328-8882-272f3d7c41cb"
    assert gate_mod.read_session_browser_evidence(full_uuid, sessions_dir=tmp_path) is None

    _write_trajectory(tmp_path, full_uuid, browser_calls=80, error_kind="stale_ref")
    ev = gate_mod.read_session_browser_evidence(full_uuid, sessions_dir=tmp_path)
    assert ev is not None
    assert ev.browser_calls == 80 and ev.failure_kinds == {"stale_ref": 80}


def test_tier2_local_fails_closed_on_missing_evidence_and_isolates_per_case_origins(tmp_path: Path) -> None:
    seen_origins: list[str] = []

    def _runner_missing_evidence(
        prompt: str, agent: str, model: str | None, deadline: float, extra_env: dict[str, str] | None
    ) -> tuple[bool, dict[str, Any], str]:
        assert extra_env is not None
        seen_origins.append(extra_env["ICODE_BROWSER_ALLOWED_ORIGINS"])
        return True, {"session_id": f"missing-{len(seen_origins)}", "result": "REC-001"}, ""

    report = gate_mod.run_tier2_local(
        agent="BrowserExt",
        model=None,
        deadline=30.0,
        runner=_runner_missing_evidence,
        sessions_dir=tmp_path,
        skip_preflight=True,
    )
    assert not report.passed
    assert report.summary["evidence_complete"] is False and report.summary["mean_steps"] is None
    assert all(c.steps is None and not c.passed for c in report.cases)
    # Every task got its own ephemeral origin, isolating Ground-Truth state across cases.
    assert len(set(seen_origins)) == 4


def test_bu_bench_requires_complete_unique_tasks_and_real_judge_scores(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    assert gate_mod.main(["--bu-subset", "--list"]) == 0
    listed = json.loads(capsys.readouterr().out)
    assert [row["task_id"] for row in listed] == list(gate_mod.BU_SUBSET_IDS)

    # Incomplete subset must be rejected.
    incomplete = tmp_path / "incomplete.jsonl"
    incomplete.write_text(json.dumps({"task_id": "bu2-001", "prompt": "p1"}) + "\n", encoding="utf-8")
    with pytest.raises(ValueError, match="incomplete"):
        gate_mod.load_bu_tasks(incomplete, subset_only=True)

    # Duplicate IDs must be rejected.
    dup = tmp_path / "dup.jsonl"
    dup.write_text(
        "\n".join(json.dumps({"task_id": tid, "prompt": f"p-{tid}"}) for tid in (*gate_mod.BU_SUBSET_IDS, "bu2-001")),
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="Duplicate"):
        gate_mod.load_bu_tasks(dup, subset_only=True)

    # Valid 8-task subset file.
    valid_subset = tmp_path / "subset8.jsonl"
    valid_subset.write_text(
        "\n".join(json.dumps({"task_id": tid, "prompt": f"p-{tid}"}) for tid in reversed(gate_mod.BU_SUBSET_IDS)),
        encoding="utf-8",
    )
    loaded = gate_mod.load_bu_tasks(valid_subset, subset_only=True)
    assert [t["task_id"] for t in loaded] == list(gate_mod.BU_SUBSET_IDS)

    # Stub runner that writes real trajectory evidence (10 browser calls per task).
    def _ok_runner(
        prompt: str, agent: str, model: str | None, deadline: float, extra_env: dict[str, str] | None
    ) -> tuple[bool, dict[str, Any], str]:
        sid = f"aaaa{abs(hash(prompt)) % 10**8:08d}"
        _write_trajectory(tmp_path, sid, browser_calls=10)
        return True, {"session_id": sid, "result": "wrong answer"}, ""

    # 1. Without a judge, BU-Bench MUST fail closed as unjudged (never PASS!).
    unjudged = gate_mod.run_bu_benchmark(
        valid_subset,
        subset_only=True,
        agent="BrowserExt",
        model="m",
        deadline=30.0,
        runner=_ok_runner,
        sessions_dir=tmp_path,
        skip_preflight=True,
    )
    assert not unjudged.passed and unjudged.summary["judged"] == 0 and unjudged.summary["mean_score"] is None
    assert all(c.status == "unjudged" for c in unjudged.cases)

    # 2. Low judge scores (< 40) MUST fail the gate even when process exited 0 and steps <= 45.
    low = gate_mod.run_bu_benchmark(
        valid_subset,
        subset_only=True,
        agent="BrowserExt",
        model="m",
        deadline=30.0,
        judge=lambda _task, _info: 25.0,
        runner=_ok_runner,
        sessions_dir=tmp_path,
        skip_preflight=True,
    )
    assert not low.passed and low.summary["mean_score"] == 25.0 and low.summary["mean_steps"] == 10.0

    # 3. Real judge score >= 40 AND real trajectory steps <= 45 passes.
    good = gate_mod.run_bu_benchmark(
        valid_subset,
        subset_only=True,
        agent="BrowserExt",
        model="m",
        deadline=30.0,
        judge=lambda _task, _info: 55.0,
        runner=_ok_runner,
        sessions_dir=tmp_path,
        skip_preflight=True,
    )
    assert good.passed and good.summary["mean_score"] == 55.0 and good.summary["mean_steps"] == 10.0


def test_ground_truth_verifiers_and_local_task_definitions() -> None:
    ok, _ = gate_mod.verify_l1_ground_truth(
        {"l1_submissions": [{"receipt": "REC-001", **gate_mod.L1_EXPECTED_PAYLOAD}]}, "Done: REC-001"
    )
    assert ok
    assert not gate_mod.verify_l1_ground_truth(
        {"l1_submissions": [{"receipt": "REC-001", **gate_mod.L1_EXPECTED_PAYLOAD}]}, "no receipt observed"
    )[0]

    ans = tb_mod.expected_l2_answer(gate_mod.L2_QUESTION)
    assert gate_mod.verify_l2_ground_truth({"l2_submissions": [{"answer": ans}]}, f"Result {ans}")[0]
    assert not gate_mod.verify_l2_ground_truth({"l2_submissions": [{"answer": ans}]}, "Missing code")[0]

    third = gate_mod.expected_l3_third_monitor()
    sku, mem = tb_mod.expected_l3_sku(gate_mod.L3_TARGET_ROW)
    assert gate_mod.verify_l3_ground_truth({"l3_cart": [third]}, f"Row 42: {sku} / {mem}")[0]
    assert not gate_mod.verify_l3_ground_truth({"l3_cart": [{"id": "P001"}]}, f"{sku} {mem}")[0]

    assert gate_mod.verify_l4_ground_truth({"l4_verifications": [{"valid": True}]}, tb_mod.L4_VERIFY_CODE)[0]
    assert not gate_mod.verify_l4_ground_truth({"l4_verifications": [{"valid": False}]}, tb_mod.L4_VERIFY_CODE)[0]

    with tb_mod.TestbedServer("127.0.0.1", 0) as tb:
        tasks = gate_mod.build_local_tasks(tb)
        assert [t["name"] for t in tasks] == list(gate_mod.LOCAL_TASK_ORDER)
        assert all(tb.origin in t["prompt"] for t in tasks)


@pytest.mark.parametrize("task_ok", [True, False])
async def test_gate_keeps_task_truth_when_cleanup_is_unconfirmed(
    monkeypatch: pytest.MonkeyPatch, task_ok: bool
) -> None:
    from icode_browser_use.protocol import BrowserError
    from icode_browser_use.runtime import registry

    detail = "receipt verified" if task_ok else "incorrect receipt"

    async def check(ctx, tb):
        return task_ok, detail, 2

    async def failed_close(key):
        raise BrowserError("unavailable", "exit unconfirmed")

    monkeypatch.setitem(gate_mod._TIER1_CHECKS, "l1", check)
    monkeypatch.setattr(registry, "close", failed_close)
    report = await gate_mod.run_tier1_async(["l1", "l2"])
    assert not report.passed
    first, second = report.cases
    assert first.steps == 2 and first.metrics["cleanup_status"] == "failed"
    assert first.metrics["task_status"] == ("passed" if task_ok else "failed")
    assert detail in first.detail and "exit unconfirmed" in first.detail
    assert second.status == "blocked"


async def test_gate_tier1_async_reports_unwired_driver_cleanly_with_isolated_origins() -> None:
    from icode_browser_use import runtime as runtime_mod

    report = await gate_mod.run_tier1_async(["l4", "l1"], driver_factory=runtime_mod._unwired_factory, slow_seconds=0.1)
    assert not report.passed
    assert report.summary == {"passed": 0, "skipped": 2, "total": 2}
    assert all(c.status == "skipped" and "Commit #3" in c.detail for c in report.cases)
    assert report.cases[0].metrics["origin"] != report.cases[1].metrics["origin"]


def test_gate_cli_tier1_unwired_exits_2_and_writes_report(tmp_path: Path) -> None:
    from icode_browser_use import adapter
    from icode_browser_use import runtime as runtime_mod

    out_path = tmp_path / "report.json"
    try:
        runtime_mod.registry.configure(factory=runtime_mod._unwired_factory)
        rc = gate_mod.main(["--tier1", "--cases", "l4", "--report", str(out_path)])
    finally:
        adapter.reset_runtime_for_testing()
    assert rc == 2
    saved = json.loads(out_path.read_text(encoding="utf-8"))
    assert saved["mode"] == "tier1" and saved["summary"]["skipped"] == 1


def test_icode_cli_entrypoint_and_judge_cmd_validation(tmp_path: Path) -> None:
    import subprocess

    proc = subprocess.run(
        gate_mod._icode_cli_cmd("run", "--help"),
        cwd=gate_mod.REPO_ROOT,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        env=gate_mod._pinned_env(),
        timeout=30,
        check=False,
    )
    assert proc.returncode == 0 and "--json" in proc.stdout

    judge_script = tmp_path / "judge_stub.py"
    judge_script.write_text(
        "import json, sys\ndata = json.load(sys.stdin)\nsys.stdout.write(data['run']['result'])\n",
        encoding="utf-8",
    )
    cmd = f'"{sys.executable}" "{judge_script}"'
    assert gate_mod._run_judge_cmd(cmd, {"task_id": "t1"}, {"result": '{"score": 72.5}'}) == 72.5
    assert gate_mod._run_judge_cmd(cmd, {"task_id": "t1"}, {"result": '{"score": 150}'}) is None
    assert gate_mod._run_judge_cmd(cmd, {"task_id": "t1"}, {"result": '{"score": -1}'}) is None
    assert gate_mod._run_judge_cmd(cmd, {"task_id": "t1"}, {"result": '{"score": NaN}'}) is None
    assert gate_mod._run_judge_cmd(cmd, {"task_id": "t1"}, {"result": '{"score": Infinity}'}) is None


def test_gate_tracks_step_error_codes_isolates_judge_timeout_and_preserves_timeout_evidence(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # 1. Step-level error codes from browser_act [STEPS] are aggregated separately from tool-level errors.
    sid = "beef12345678"
    _write_trajectory(tmp_path, sid, browser_calls=3, error_kind="bad_request")
    session_json = tmp_path / sid / "session.json"
    session_json.write_text(
        json.dumps(
            {
                "state": {
                    "messages": [
                        {
                            "contents": [
                                {"type": "function_call", "call_id": "c1", "name": "browser_act", "arguments": "{}"},
                                {
                                    "type": "function_result",
                                    "call_id": "c1",
                                    "result": (
                                        "[STATE] url=https://a.test\n"
                                        "[STEPS] 1/2 ok fill e1 | 2/2 error click e2 [occluded](Target occluded) [stopped:step_failed]\n"
                                        "[VIEW] (0 elements)"
                                    ),
                                },
                                {"type": "function_call", "call_id": "c2", "name": "browser_act", "arguments": "{}"},
                                {
                                    "type": "function_result",
                                    "call_id": "c2",
                                    "result": (
                                        "[STATE] url=https://a.test\n"
                                        "[STEPS] 1/1 error wait e3 [timeout](Timed out) [stopped:step_failed]\n"
                                        "[VIEW] (0 elements)"
                                    ),
                                },
                            ]
                        }
                    ]
                }
            }
        ),
        encoding="utf-8",
    )
    ev = gate_mod.read_session_browser_evidence(sid, sessions_dir=tmp_path)
    assert ev is not None
    assert ev.failure_kinds == {"bad_request": 3}
    assert ev.step_failure_kinds == {"occluded": 1, "timeout": 1}

    # 2. Slow judge subprocess yields JudgeOutcome('judge_timeout') instead of raising TimeoutExpired.
    slow_judge = tmp_path / "slow_judge.py"
    slow_judge.write_text(
        "import json, sys, time\n"
        "data = json.load(sys.stdin)\n"
        "if data['task']['task_id'] == 'bu2-007':\n"
        "    time.sleep(5)\n"
        "sys.stdout.write('{\"score\": 60.0}')\n",
        encoding="utf-8",
    )
    slow_cmd = f'"{sys.executable}" "{slow_judge}"'
    timed_out = gate_mod._invoke_judge_cmd(slow_cmd, {"task_id": "bu2-007"}, {"result": "ok"}, timeout=0.2)
    assert timed_out.status == "judge_timeout" and timed_out.score is None

    # 3. In run_bu_benchmark: one judge_timeout AND one execution timeout must NOT abort the batch;
    #    evidence is still read and scored for the timed-out execution, and --judge-only can rescore just bu2-007.
    subset_file = tmp_path / "subset8.jsonl"
    subset_file.write_text(
        "\n".join(json.dumps({"task_id": tid, "prompt": f"p-{tid}"}) for tid in gate_mod.BU_SUBSET_IDS),
        encoding="utf-8",
    )
    artifacts = tmp_path / "artifacts"

    def _mixed_runner(
        prompt: str, agent: str, model: str | None, deadline: float, extra_env: dict[str, str] | None
    ) -> tuple[bool, dict[str, Any], str]:
        tid = prompt.removeprefix("p-")
        case_sid = f"run{tid.replace('-', '')}"
        _write_trajectory(tmp_path, case_sid, browser_calls=12)
        if tid == "bu2-002":
            return False, {"session_id": case_sid, "result": ""}, "icode run timed out after 30s"
        return True, {"session_id": case_sid, "result": "final answer"}, ""

    # Real subprocess timeout is covered above. Exercise aggregation independently of interpreter startup latency.
    def _judge_result(command: str, task: dict[str, Any], run: dict[str, Any], *, timeout: float):
        if task["task_id"] == "bu2-007":
            return gate_mod.JudgeOutcome("judge_timeout")
        return gate_mod.JudgeOutcome("judged", 60.0)

    monkeypatch.setattr(gate_mod, "_invoke_judge_cmd", _judge_result)
    rep = gate_mod.run_bu_benchmark(
        subset_file,
        subset_only=True,
        agent="BrowserExtV2Tune",
        model="dsv4.1",
        deadline=30.0,
        judge_cmd=slow_cmd,
        judge_timeout=0.3,
        artifacts_dir=artifacts,
        runner=_mixed_runner,
        sessions_dir=tmp_path,
        skip_preflight=True,
    )
    by_id = {c.name: c for c in rep.cases}
    assert len(by_id) == 8
    assert rep.summary["evidence_complete"] is True
    assert rep.summary["judged"] == 7 and rep.summary["judge_timeouts"] == 1
    assert by_id["bu2-007"].status == "judge_timeout" and by_id["bu2-007"].metrics["scoring_status"] == "judge_timeout"
    assert by_id["bu2-002"].metrics["execution_status"] == "timeout"
    assert by_id["bu2-002"].metrics["evidence_status"] == "complete"
    assert by_id["bu2-002"].metrics["scoring_status"] == "judged"
    assert by_id["bu2-002"].score == 60.0 and not by_id["bu2-002"].passed

    # Re-judging with judge_only=True using a fast judge scores ONLY the previously timed-out bu2-007!
    fast_calls: list[str] = []

    def _fast_judge(task: dict[str, Any], _run: dict[str, Any]) -> float:
        fast_calls.append(task["task_id"])
        return 80.0

    rep2 = gate_mod.run_bu_benchmark(
        subset_file,
        subset_only=True,
        agent="BrowserExtV2Tune",
        model="dsv4.1",
        deadline=30.0,
        judge=_fast_judge,
        artifacts_dir=artifacts,
        judge_only=True,
        sessions_dir=tmp_path,
        skip_preflight=True,
    )
    assert fast_calls == ["bu2-007"]
    assert rep2.summary["judged"] == 8 and rep2.summary["judge_timeouts"] == 0


def test_gate_delivery_window_never_resumes_stale_session_and_validates_budget(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # 1. Budget split never lets explore + delivery exceed total deadline.
    assert gate_mod.split_delivery_budget(60.0, 50.0) == (10.0, 50.0)
    assert gate_mod.split_delivery_budget(60.0, 0.0) == (60.0, 0.0)
    with pytest.raises(ValueError, match="strictly less than deadline"):
        gate_mod.split_delivery_budget(60.0, 60.0)
    with pytest.raises(ValueError, match="strictly less than deadline"):
        gate_mod.split_delivery_budget(60.0, 70.0)

    # 2. Pre-existing session in reused artifacts dir must NOT be resumed when a new attempt times out before creating one.
    reused_root = tmp_path / "task-sessions"
    actual_sessions = reused_root / "sessions"
    _write_trajectory(actual_sessions, "oldsession11", browser_calls=9)

    invocations: list[tuple[float, str]] = []

    def _stub_invoke(
        prompt: str,
        agent: str,
        model: str | None,
        deadline: float,
        extra_env: dict[str, str] | None = None,
        *,
        session_id: str = "",
    ) -> tuple[bool, dict[str, Any], str]:
        invocations.append((deadline, session_id))
        return False, {}, f"icode run timed out after {deadline:g}s"

    monkeypatch.setattr(gate_mod, "_invoke_icode_run", _stub_invoke)
    ok, payload, err, used_delivery = gate_mod._invoke_with_delivery_window(
        "task prompt", "BrowserExtV2Tune", "dsv4.1", 60.0, 50.0, actual_sessions
    )
    assert not ok and not used_delivery and payload == {} and "timed out" in err
    # Explore ran with 10s (= 60 - 50), and wrap-up was NEVER called with the stale 'oldsession11' ID.
    assert invocations == [(10.0, "")]

    # 3. When the new attempt DOES create its own fresh session before timing out, wrap-up resumes ONLY that new session.
    invocations.clear()

    def _stub_creates_new(
        prompt: str,
        agent: str,
        model: str | None,
        deadline: float,
        extra_env: dict[str, str] | None = None,
        *,
        session_id: str = "",
    ) -> tuple[bool, dict[str, Any], str]:
        invocations.append((deadline, session_id))
        if not session_id:
            _write_trajectory(actual_sessions, "newsession22", browser_calls=4)
            return False, {}, f"icode run timed out after {deadline:g}s"
        return True, {"session_id": session_id, "result": "wrapped answer"}, ""

    monkeypatch.setattr(gate_mod, "_invoke_icode_run", _stub_creates_new)
    ok2, payload2, err2, used_delivery2 = gate_mod._invoke_with_delivery_window(
        "task prompt", "BrowserExtV2Tune", "dsv4.1", 60.0, 50.0, actual_sessions
    )
    assert ok2 and used_delivery2 and err2 == ""
    assert payload2["session_id"] == "newsession22" and payload2["result"] == "wrapped answer"
    assert invocations == [(10.0, ""), (50.0, "newsession22")]


def test_gate_judge_only_never_runs_executor_and_reuses_delivery_window_trajectory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    subset_file = tmp_path / "subset8.jsonl"
    subset_file.write_text(
        "\n".join(json.dumps({"task_id": tid, "prompt": f"p-{tid}"}) for tid in gate_mod.BU_SUBSET_IDS),
        encoding="utf-8",
    )
    artifacts = tmp_path / "artifacts"

    # 1. Missing artifacts in judge_only mode MUST NOT invoke runner.
    runner_calls = 0

    def _counting_runner(*_a: Any, **_kw: Any) -> tuple[bool, dict[str, Any], str]:
        nonlocal runner_calls
        runner_calls += 1
        return True, {"session_id": "should-never-run", "result": "bad"}, ""

    rep_missing = gate_mod.run_bu_benchmark(
        subset_file,
        subset_only=True,
        agent="BrowserExtV2Tune",
        model="dsv4.1",
        deadline=60.0,
        judge=lambda _t, _r: 50.0,
        artifacts_dir=artifacts,
        judge_only=True,
        runner=_counting_runner,
        skip_preflight=True,
    )
    assert runner_calls == 0
    assert all(c.metrics["execution_status"] == "missing_artifact" for c in rep_missing.cases)

    # 2. Delivery-window run writes trajectory into per-task dir under artifacts_dir; judge_only with sessions_dir=None
    #    must read that exact trajectory via sessions_rel_dir and preserve used_delivery_window=True.
    def _stub_delivery(
        prompt: str,
        agent: str,
        model: str | None,
        deadline: float,
        delivery_window: float,
        sessions_dir: Path,
        extra_env: dict[str, str] | None = None,
    ) -> tuple[bool, dict[str, Any], str, bool]:
        sid = f"dw{abs(hash(prompt)) % 10**8:08d}"
        _write_trajectory(sessions_dir, sid, browser_calls=7)
        return True, {"session_id": sid, "result": "wrapped deliverable"}, "", True

    monkeypatch.setattr(gate_mod, "_invoke_with_delivery_window", _stub_delivery)
    first = gate_mod.run_bu_benchmark(
        subset_file,
        subset_only=True,
        agent="BrowserExtV2Tune",
        model="dsv4.1",
        deadline=60.0,
        delivery_window=20.0,
        judge=lambda task, _run: None if task["task_id"] == "bu2-002" else 65.0,
        artifacts_dir=artifacts,
        skip_preflight=True,
    )
    assert first.summary["judged"] == 7

    # Re-judge with sessions_dir=None (simulating CLI --judge-only): bu2-002 must find its delivery-window trajectory!
    rescored: list[str] = []

    def _rescore(task: dict[str, Any], run_info: dict[str, Any]) -> float:
        rescored.append(task["task_id"])
        assert run_info["steps"] == 7
        return 88.0

    second = gate_mod.run_bu_benchmark(
        subset_file,
        subset_only=True,
        agent="BrowserExtV2Tune",
        model="dsv4.1",
        deadline=60.0,
        judge=_rescore,
        artifacts_dir=artifacts,
        judge_only=True,
        sessions_dir=None,
        skip_preflight=True,
    )
    assert rescored == ["bu2-002"]
    by_id = {c.name: c for c in second.cases}
    assert by_id["bu2-002"].score == 88.0
    assert by_id["bu2-002"].metrics["used_delivery_window"] is True
    assert second.summary["judged"] == 8 and second.summary["evidence_complete"] is True

    # A different answer with identical step counts must not inherit the cached score.
    saved = artifacts / "bu2-002.json"
    changed = json.loads(saved.read_text(encoding="utf-8"))
    changed["metrics"]["result"] += "-changed"
    saved.write_text(json.dumps(changed), encoding="utf-8")
    modified = gate_mod.run_bu_benchmark(
        subset_file,
        subset_only=True,
        agent="BrowserExtV2Tune",
        model="dsv4.1",
        deadline=60.0,
        judge=_rescore,
        artifacts_dir=artifacts,
        judge_only=True,
        skip_preflight=True,
    )
    rejected = next(case for case in modified.cases if case.name == "bu2-002")
    assert not modified.passed and rejected.score is None and "changed" in rejected.detail
    assert rescored == ["bu2-002"]

    # 3. Legacy artifact without sessions_rel_dir: resolves legacy per-task dir, AND if trajectory is missing,
    #    judge_only reports missing in the returned report WITHOUT overwriting the original artifact's saved result.
    legacy_art = tmp_path / "legacy-artifacts"
    legacy_art.mkdir()
    for tid in gate_mod.BU_SUBSET_IDS:
        sid = f"leg{tid.replace('-', '')}"
        if tid != "bu2-004":
            _write_trajectory(legacy_art / tid / "sessions" / "sessions", sid, browser_calls=5)
        (legacy_art / f"{tid}.json").write_text(
            json.dumps(
                {
                    "name": tid,
                    "passed": False,
                    "status": "judge_timeout",
                    "detail": "judge timed out",
                    "steps": 5,
                    "score": None,
                    "duration_s": 12.0,
                    "metrics": {
                        "session_id": sid,
                        "result": f"saved-answer-{tid}",
                        "execution_status": "finished",
                        "evidence_status": "complete",
                        "scoring_status": "judge_timeout",
                        "used_delivery_window": True,
                    },
                }
            ),
            encoding="utf-8",
        )

    rep_legacy = gate_mod.run_bu_benchmark(
        subset_file,
        subset_only=True,
        agent="BrowserExtV2Tune",
        model="dsv4.1",
        deadline=60.0,
        judge=lambda _t, _r: 70.0,
        artifacts_dir=legacy_art,
        judge_only=True,
        sessions_dir=None,
        skip_preflight=True,
    )
    leg_map = {c.name: c for c in rep_legacy.cases}
    # 7 legacy tasks with per-task trajectory directories found and scored cleanly!
    assert rep_legacy.summary["judged"] == 7
    assert leg_map["bu2-001"].score == 70.0
    # bu2-004 had no trajectory -> reported missing in rep_legacy, but original disk artifact's result is preserved!
    assert leg_map["bu2-004"].metrics["evidence_status"] == "missing"
    disk_004 = json.loads((legacy_art / "bu2-004.json").read_text(encoding="utf-8"))
    assert disk_004["metrics"]["result"] == "saved-answer-bu2-004"
    assert disk_004["status"] == "judge_timeout"
