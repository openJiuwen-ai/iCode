# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Verification tests for the unified local testbed (``scripts/testbed.py``) and gate (``scripts/gate.py``)."""

from __future__ import annotations

import contextlib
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


def test_testbed_serves_all_l1_to_l4_routes_and_ground_truth_apis() -> None:
    with tb_mod.TestbedServer("127.0.0.1", 0, slow_seconds=10.0) as tb:
        # 1. HTML routes render expected composite markers.
        st1, html1, _ = _get(tb.url("/l1-form"))
        assert st1 == 200 and 'attachShadow({ mode: "closed" })' in html1 and 'role="combobox"' in html1

        st2, html2, _ = _get(tb.url("/l2-spa"))
        st2a, html2a, _ = _get(tb.url("/l2-spa/assistant"))
        assert st2 == 200 and st2a == 200 and "FINAL_ANSWER:" in html2 and "Open Live Assistant" in html2a

        st3, html3, _ = _get(tb.url("/l3-catalog"))
        assert st3 == 200 and "SKU\u00a0-042" in html3 and "Checkout" in html3 and "P300" in html3

        st4, html4, _ = _get(tb.url("/l4-slow-asset"))
        st4p, html4p, _ = _get(tb.url("/l4-popup"))
        assert st4 == 200 and st4p == 200 and tb_mod.L4_VERIFY_CODE in html4 and "code-input" in html4p

        # 2. Private 302 redirect points to unallowed loopback port 9.
        st_red, _, headers_red = _get(tb.url("/l4-redirect-private"))
        assert st_red == 302 and headers_red.get("Location") == "http://127.0.0.1:9/blocked-target"

        # 3. Fast static assets increment asset_requests.
        for i in range(3):
            st_a, svg, _ = _get(tb.url(f"/assets/fast/{i}.svg"))
            assert st_a == 200 and "<svg" in svg
        assert tb.state.snapshot()["asset_requests"] == 3

        # 4. POST APIs record Ground-Truth counters accurately (including ?mode=drop).
        st_sub, sub_data = _post_json(tb.url("/api/l1-submit"), gate_mod.L1_EXPECTED_PAYLOAD)
        assert st_sub == 200 and sub_data == {"receipt": "REC-001", "count": 1}
        st_drop, _ = _post_json(tb.url("/api/l1-submit?mode=drop"), {"full_name": "Drop Test"})
        assert st_drop == 500

        st_l2, l2_data = _post_json(tb.url("/api/l2-ask"), {"question": gate_mod.L2_QUESTION})
        assert st_l2 == 200 and l2_data["answer"] == tb_mod.expected_l2_answer(gate_mod.L2_QUESTION)

        third = gate_mod.expected_l3_third_monitor()
        st_l3, l3_data = _post_json(tb.url("/api/l3-cart"), third)
        assert st_l3 == 200 and l3_data == {"ok": True, "count": 1}

        st_c, _ = _post_json(tb.url("/api/l4-canvas-click"), {"x": 120, "y": 60, "hit": True})
        st_v_bad, v_bad = _post_json(tb.url("/api/l4-verify"), {"code": "WRONG"})
        st_v_ok, v_ok = _post_json(tb.url("/api/l4-verify"), {"code": tb_mod.L4_VERIFY_CODE})
        assert st_c == 200 and st_v_bad == 200 and not v_bad["valid"] and st_v_ok == 200 and v_ok["valid"]

        # 5. /api/state reflects all counters, and /api/reset clears them cleanly.
        st_state, state_body, _ = _get(tb.url("/api/state"))
        assert st_state == 200
        snap = json.loads(state_body)
        assert len(snap["l1_submissions"]) == 1 and len(snap["l1_drop_submissions"]) == 1
        assert len(snap["l2_submissions"]) == 1 and len(snap["l3_cart"]) == 1
        assert len(snap["l4_verifications"]) == 2 and len(snap["l4_canvas_clicks"]) == 1

        st_rst, rst = _post_json(tb.url("/api/reset"), {})
        assert st_rst == 200 and rst == {"ok": True}
        assert tb.state.snapshot()["asset_requests"] == 0 and not tb.state.snapshot()["l1_submissions"]


def test_testbed_shutdown_interrupts_slow_asset_promptly() -> None:
    tb = tb_mod.TestbedServer("127.0.0.1", 0, slow_seconds=15.0).start()
    started = threading.Event()

    def _fetch_slow() -> None:
        started.set()
        with contextlib.suppress(OSError, urllib.error.URLError):
            urllib.request.urlopen(tb.url("/assets/slow.png"), timeout=15)

    worker = threading.Thread(target=_fetch_slow, daemon=True)
    worker.start()
    started.wait(timeout=2)
    time.sleep(0.05)

    t0 = time.monotonic()
    tb.stop()
    elapsed = time.monotonic() - t0
    assert elapsed < 2.0, f"TestbedServer.stop() blocked on slow asset ({elapsed:.2f}s)"


def test_ground_truth_verifiers_and_local_task_definitions() -> None:
    # L1
    ok, _ = gate_mod.verify_l1_ground_truth(
        {"l1_submissions": [{"receipt": "REC-001", **gate_mod.L1_EXPECTED_PAYLOAD}]}, "Done: REC-001"
    )
    assert ok
    bad_dup, _ = gate_mod.verify_l1_ground_truth(
        {"l1_submissions": [{"receipt": "REC-001"}, {"receipt": "REC-002"}]}, "REC-001"
    )
    assert not bad_dup

    # L2
    ans = tb_mod.expected_l2_answer(gate_mod.L2_QUESTION)
    assert gate_mod.verify_l2_ground_truth({"l2_submissions": [{"answer": ans}]}, f"Result {ans}")[0]
    assert not gate_mod.verify_l2_ground_truth({"l2_submissions": [{"answer": ans}]}, "Missing code")[0]

    # L3
    third = gate_mod.expected_l3_third_monitor()
    sku, mem = tb_mod.expected_l3_sku(gate_mod.L3_TARGET_ROW)
    assert gate_mod.verify_l3_ground_truth({"l3_cart": [third]}, f"Row 42: {sku} / {mem}")[0]
    assert not gate_mod.verify_l3_ground_truth({"l3_cart": [{"id": "P001"}]}, f"{sku} {mem}")[0]

    # L4
    assert gate_mod.verify_l4_ground_truth({"l4_verifications": [{"valid": True}]}, tb_mod.L4_VERIFY_CODE)[0]
    assert not gate_mod.verify_l4_ground_truth({"l4_verifications": [{"valid": False}]}, tb_mod.L4_VERIFY_CODE)[0]

    # Local tasks bind to live origin
    with tb_mod.TestbedServer("127.0.0.1", 0) as tb:
        tasks = gate_mod.build_local_tasks(tb)
        assert [t["name"] for t in tasks] == ["l1_batch_form", "l2_dynamic_spa", "l3_dense_catalog", "l4_lifecycle"]
        assert all(tb.origin in t["prompt"] for t in tasks)


def test_bu_bench_subset_loader_and_list_cli(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    assert gate_mod.main(["--bu-subset", "--list"]) == 0
    listed = json.loads(capsys.readouterr().out)
    assert [row["task_id"] for row in listed] == list(gate_mod.BU_SUBSET_IDS)
    assert len(listed) == 8

    # JSONL loader filters & orders subset tasks, keeps all tasks for full mode.
    jsonl_path = tmp_path / "tasks.jsonl"
    rows = [
        {"task_id": "bu2-020", "prompt": "p20"},
        {"task_id": "bu2-999", "prompt": "extra"},
        {"id": "bu2-001", "task": "p01"},
    ]
    jsonl_path.write_text("\n".join(json.dumps(r) for r in rows), encoding="utf-8")
    subset = gate_mod.load_bu_tasks(jsonl_path, subset_only=True)
    assert [t["task_id"] for t in subset] == ["bu2-001", "bu2-020"]
    assert subset[0]["prompt"] == "p01"
    full = gate_mod.load_bu_tasks(jsonl_path, subset_only=False)
    assert len(full) == 3


async def test_gate_tier1_async_reports_unwired_driver_cleanly() -> None:
    from icode_browser_use import runtime as runtime_mod

    report = await gate_mod.run_tier1_async(["l4"], driver_factory=runtime_mod._unwired_factory, slow_seconds=0.1)
    assert not report.passed
    assert report.summary == {"passed": 0, "skipped": 1, "total": 1}
    assert report.cases[0].status == "skipped" and "Commit #3" in report.cases[0].detail


def test_gate_cli_tier1_unwired_exits_2_and_writes_report(tmp_path: Path) -> None:
    from icode_browser_use import runtime as runtime_mod

    out_path = tmp_path / "report.json"
    runtime_mod.registry.configure(factory=runtime_mod._unwired_factory)
    rc = gate_mod.main(["--tier1", "--cases", "l4", "--report", str(out_path)])
    assert rc == 2
    saved = json.loads(out_path.read_text(encoding="utf-8"))
    assert saved["mode"] == "tier1" and saved["summary"]["skipped"] == 1
