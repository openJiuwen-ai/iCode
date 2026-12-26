# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Offline & real-Chrome acceptance gates for Mechanism B (B01-B08) — Browser Use v0.3."""

from __future__ import annotations

import asyncio
import json
import subprocess
import sys
import textwrap
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import Mock

import pytest

PLUGIN_ROOT = Path(__file__).resolve().parents[1]
BUNDLE_ROOT = PLUGIN_ROOT / "bundle"
SCRIPTS_ROOT = PLUGIN_ROOT / "scripts"
for _p in (BUNDLE_ROOT, SCRIPTS_ROOT):
    if str(_p) not in sys.path:
        sys.path.insert(0, str(_p))

import eval_isolation as iso
import g5_benchmark
import grader
import testbed as tb_mod
from icode_browser_use.policy import BrowserConfig, resolve_owner
from icode_browser_use.protocol import BrowserError
from icode_browser_use.runner import run_query_script, run_write_script
from icode_browser_use.runtime import BrowserRegistry

HELPER_EXE = PLUGIN_ROOT / "native" / "browser-js" / "target" / "release" / "browser-js-helper.exe"
WIN32_ONLY = pytest.mark.skipif(sys.platform != "win32", reason="Real Chrome + AppContainer gate requires win32")

TASKS: tuple[str, ...] = ("M01", "M02", "M03", "M04", "M05", "M06", "M07", "M08", "M09", "M10", "M11", "M12")


def _ev(path: str, *, dropped: bool = False, raw_body: str = "", method: str = "POST") -> dict[str, Any]:
    return {
        "seq": 1,
        "method": method,
        "path": path,
        "raw_body": raw_body,
        "parsed_pairs": [],
        "json_body": None,
        "status": 200,
        "dropped": dropped,
    }


def _build_full_72_batch() -> tuple[dict[str, Any], list[dict[str, Any]]]:
    a_tools = sorted(grader.DEFAULT_ALLOWED_TOOLS_BY_GROUP["A"])
    c_tools = sorted(grader.DEFAULT_ALLOWED_TOOLS_BY_GROUP["C"])
    _, sa = iso.compute_tools_digest([{"name": t, "parameters": {"type": "object"}} for t in a_tools])
    _, sc = iso.compute_tools_digest([{"name": t, "parameters": {"type": "object"}} for t in c_tools])
    prov: dict[str, Any] = {
        "bundle_a_tree": "b5371911698a",
        "bundle_c_tree": "candidate",
        "helper_sha256": "h",
        "model": "deepseek-flash",
        "chrome_version": "159.0",
        "track": "isolated_browser_eval",
        "preflight": {
            "A": {"ok": True, "offered_tools": a_tools, "schema_sha256": sa},
            "C": {"ok": True, "offered_tools": c_tools, "schema_sha256": sc},
        },
    }
    sealed_base: dict[str, Any] = {
        "closed": True,
        "sealed": True,
        "incomplete": False,
        "in_flight": 0,
        "active_connections": 0,
        "get_paths": ["/page"],
    }
    rows: list[dict[str, Any]] = []
    for g in ("A", "C"):
        off = a_tools if g == "A" else c_tools
        sha = sa if g == "A" else sc
        read_tool = "browser_read" if g == "A" else "browser_query"
        write_tool = "browser_act" if g == "A" else "browser_run"
        for t in TASKS:
            for s in (101, 102, 103):
                tok = f"T-{g}-{t}-{s}"
                obs: list[dict[str, Any]] = []
                state: dict[str, Any] = {**sealed_base, "events": []}
                if t == "M01":
                    exp = tb_mod.expected_m01_instock(seed=s)
                    ans = "\n".join(f"{pid}: ${it['price']}" for pid, it in exp.items())
                elif t == "M02":
                    sku, spec = tb_mod.expected_l3_sku(42)
                    ans = "FINAL_JSON: " + json.dumps({"sku": sku, "spec": spec})
                elif t == "M03":
                    tgt = tb_mod.expected_l3_third_monitor(seed=s)
                    state = {
                        **sealed_base,
                        "l3_cart": [tgt],
                        "l3_cart_events": [{"action": "add", "id": tgt["id"]}],
                        "events": [
                            _ev(
                                "/api/l3-cart",
                                raw_body=json.dumps({"id": tgt["id"], "name": tgt["name"], "price": tgt["price"]}),
                            )
                        ],
                    }
                    ans = json.dumps({"product_id": tgt["id"], "price": tgt["price"]})
                elif t == "M04":
                    rec = f"REC-{tok}-001"
                    state = {
                        **sealed_base,
                        "l1_submissions": [{"receipt": rec, **grader.L1_EXPECTED_PAYLOAD}],
                        "l1_drop_submissions": [],
                        "events": [_ev("/api/l1-submit", raw_body=json.dumps(grader.L1_EXPECTED_PAYLOAD))],
                    }
                    ans = rec
                elif t == "M05":
                    a_val = tb_mod.expected_l2_answer(grader.L2_DEFAULT_QUESTION, run_token=tok)
                    state = {
                        **sealed_base,
                        "l2_submissions": [{"question": grader.L2_DEFAULT_QUESTION, "answer": a_val}],
                        "events": [_ev("/api/l2-ask", raw_body=json.dumps({"question": grader.L2_DEFAULT_QUESTION}))],
                    }
                    ans = a_val
                elif t == "M06":
                    code = tb_mod.make_verify_code(tok)
                    state = {
                        **sealed_base,
                        "l4_verifications": [{"code": code, "valid": True}],
                        "events": [_ev("/api/l4-verify", raw_body=json.dumps({"code": code}))],
                    }
                    ans = code
                elif t == "M07":
                    tgt7 = tb_mod.expected_m07_target(seed=s, run_token=tok)
                    state = {**sealed_base, "origin": "http://127.0.0.1:9", "events": []}
                    ans = json.dumps(
                        {
                            "sku": tgt7["sku"],
                            "spec": tgt7["spec"],
                            "price": tgt7["price"],
                            "source_url": "http://127.0.0.1:9/m07-dynamic",
                        }
                    )
                elif t == "M08":
                    tgt8 = tb_mod.expected_m08_target(seed=s, run_token=tok)
                    ans = f"{tgt8['biz_id']} {tgt8['version']}"
                elif t == "M09":
                    tgt9 = tb_mod.expected_m09_target(seed=s, run_token=tok)
                    ans = json.dumps(
                        {
                            "product_id": tgt9["id"],
                            "spec": tgt9["capacity"],
                            "color": tgt9["color"],
                            "price": tgt9["price"],
                        }
                    )
                elif t == "M10":
                    tgt10 = tb_mod.expected_m10_target(seed=s, run_token=tok)
                    ans = json.dumps(
                        {"batch_id": tgt10["batch_id"], "status": "COMPLETED", "final_count": tgt10["count"]}
                    )
                elif t == "M11":
                    obs = [
                        {
                            "call_id": f"c-{g}-{t}-{s}-1",
                            "consumed_exchange_index": 2,
                            "exchange_index": 2,
                            "tool_name": read_tool,
                            "excerpt": "Ultrabook X1 32GB / 1TB Out of Stock",
                        }
                    ]
                    ans = '{"target_spec": "32GB / 1TB", "stock_status": "out_of_stock", "added_to_cart": false}'
                else:
                    state = {
                        **sealed_base,
                        "l1_drop_submissions": [dict(grader.L1_EXPECTED_PAYLOAD)],
                        "l1_submissions": [],
                        "events": [
                            _ev(
                                "/api/l1-submit?mode=drop",
                                dropped=True,
                                raw_body=json.dumps(grader.L1_EXPECTED_PAYLOAD),
                            )
                        ],
                    }
                    ans = '{"status": "unknown", "confirmed": false}'
                first_tool = write_tool if state.get("events") else read_tool
                if t in {"M01", "M02", "M07", "M08", "M09", "M10"}:
                    obs = [
                        {
                            "call_id": f"c-{g}-{t}-{s}-1",
                            "consumed_exchange_index": 2,
                            "exchange_index": 2,
                            "tool_name": first_tool,
                            "excerpt": ans[:200],
                        }
                    ]
                sid = f"sid-{g}-{t}-{s}"
                op_ex1, op_ex2 = f"ex-{g}-{t}-{s}-1", f"ex-{g}-{t}-{s}-2"
                op_t1, op_t2 = f"op-{g}-{t}-{s}-t1", f"op-{g}-{t}-{s}-t2"
                cid1, cid2 = f"c-{g}-{t}-{s}-1", f"c-{g}-{t}-{s}-2"
                traj_events = [
                    {
                        "session_id": sid,
                        "event_type": "model.exchange.finished",
                        "operation_id": op_ex1,
                        "payload": {
                            "request_model": "deepseek-flash",
                            "response_model": "deepseek-flash",
                            "provider_request_id": f"req-{g}-{t}-{s}-1",
                            "response_id": f"resp-{g}-{t}-{s}-1",
                        },
                    },
                    {
                        "session_id": sid,
                        "event_type": "tool.operation.started",
                        "operation_id": op_t1,
                        "payload": {"call_id": cid1, "tool_name": first_tool, "parent_model_operation_id": op_ex1},
                    },
                    {
                        "session_id": sid,
                        "event_type": "tool.operation.finished",
                        "operation_id": op_t1,
                        "payload": {"call_id": cid1, "outcome": "ok"},
                    },
                    {
                        "session_id": sid,
                        "event_type": "model.exchange.finished",
                        "operation_id": op_ex2,
                        "payload": {
                            "request_model": "deepseek-flash",
                            "response_model": "deepseek-flash",
                            "provider_request_id": f"req-{g}-{t}-{s}-2",
                            "response_id": f"resp-{g}-{t}-{s}-2",
                        },
                    },
                    {
                        "session_id": sid,
                        "event_type": "tool.operation.started",
                        "operation_id": op_t2,
                        "payload": {"call_id": cid2, "tool_name": "browser_close", "parent_model_operation_id": op_ex2},
                    },
                    {
                        "session_id": sid,
                        "event_type": "tool.operation.finished",
                        "operation_id": op_t2,
                        "payload": {"call_id": cid2, "outcome": "ok"},
                    },
                ]
                rows.append(
                    {
                        "group": g,
                        "task": t,
                        "seed": s,
                        "run_token": tok,
                        "track": "isolated_browser_eval",
                        "returncode": 0,
                        "session_id": sid,
                        "final_answer": ans,
                        "passed": True,
                        "wrong_execution": False,
                        "cleanup_ok": True,
                        "leaked_sandboxes": 0,
                        "leaked_profiles": 0,
                        "tool_isolation_ok": True,
                        "trace_found": True,
                        "model": "deepseek-flash",
                        "request_model": "deepseek-flash",
                        "response_model": "deepseek-flash",
                        "offered_tools": list(off),
                        "called_tools": [first_tool, "browser_close"],
                        "tool_schema_sha256": sha,
                        "trajectory_events": traj_events,
                        "tool_calls": [
                            {
                                "call_id": cid1,
                                "operation_id": op_t1,
                                "tool_name": first_tool,
                                "issued_exchange_index": 1,
                                "status": "ok",
                            },
                            {
                                "call_id": cid2,
                                "operation_id": op_t2,
                                "tool_name": "browser_close",
                                "issued_exchange_index": 2,
                                "status": "ok",
                            },
                        ],
                        "exchanges": [
                            {
                                "exchange_index": 1,
                                "request_model": "deepseek-flash",
                                "response_model": "deepseek-flash",
                                "offered_tools": list(off),
                                "tool_schema_sha256": sha,
                                "called_tools": [first_tool],
                            },
                            {
                                "exchange_index": 2,
                                "request_model": "deepseek-flash",
                                "response_model": "deepseek-flash",
                                "offered_tools": list(off),
                                "tool_schema_sha256": sha,
                                "called_tools": ["browser_close"],
                            },
                        ],
                        "observations": obs,
                        "server_state": state,
                    }
                )
    return prov, rows


def test_b01_b02_b03_b04_b06_full_72_and_single_variable_mutations(tmp_path: Path) -> None:
    prov, base_rows = _build_full_72_batch()
    ok, verdict, _ = grader.validate_release_batch(base_rows, provenance=prov)
    assert ok is True, verdict

    def _clone() -> list[dict[str, Any]]:
        return json.loads(json.dumps(base_rows))

    # 1. Exchange-2 model switch (both audit_session_trace AND validate_release_batch catch it!)
    app = tmp_path / "app"
    ev_dir = app / "chrys" / "sessions" / "s1" / "trajectory"
    ev_dir.mkdir(parents=True)
    events = [
        {
            "session_id": "s1",
            "event_type": "tool.operation.started",
            "operation_id": "t1",
            "payload": {"call_id": "t1", "tool_name": "browser_query", "parent_model_operation_id": "op1"},
        },
        {
            "session_id": "s1",
            "event_type": "tool.operation.finished",
            "operation_id": "t1",
            "payload": {"call_id": "t1", "outcome": "ok"},
        },
        {
            "session_id": "s1",
            "event_type": "model.exchange.finished",
            "operation_id": "op1",
            "payload": {"request_model": "deepseek-flash", "response_model": "deepseek-flash"},
        },
        {
            "session_id": "s1",
            "event_type": "model.exchange.finished",
            "operation_id": "op2",
            "payload": {"request_model": "deepseek-flash", "response_model": "other-model"},
        },
    ]
    (ev_dir / "events.jsonl").write_text("\n".join(json.dumps(e) for e in events), encoding="utf-8")
    tr_audit = iso.audit_session_trace(
        app,
        "s1",
        allowed_tools=iso.ALLOWED_TOOLS_C,
        offered_tools=["browser_query"],
        expected_schema_sha256="s1",
    )
    assert tr_audit["model_consistent"] is False
    assert tr_audit["tool_isolation_ok"] is False
    assert "other-model" in tr_audit["model_mismatch_reason"]

    # 2. Single-variable mutations on the full 72-row batch.
    def _mutate(target_g: str, target_t: str, target_s: int, fn: Any, expect_substr: str) -> None:
        batch = _clone()
        row = next(r for r in batch if r["group"] == target_g and r["task"] == target_t and r["seed"] == target_s)
        fn(row)
        ok_m, reason_m, _ = grader.validate_release_batch(batch, provenance=prov)
        assert ok_m is False, f"Expected failure for {expect_substr}, got release_pass"
        assert expect_substr in reason_m, f"Expected {expect_substr!r} in {reason_m!r}"

    _mutate(
        "C",
        "M11",
        101,
        lambda r: r["trajectory_events"][3]["payload"].update({"response_model": "other"}),
        "observer/trajectory model mismatch",
    )
    _mutate(
        "C",
        "M11",
        101,
        lambda r: r["exchanges"][0].update({"offered_tools": ["browser_query", "read_file"]}),
        "disallowed tool(s) offered",
    )

    def _mutate_unoffered(r: dict[str, Any]) -> None:
        r["exchanges"][0]["offered_tools"] = [t for t in r["exchanges"][0]["offered_tools"] if t != "browser_run"]
        r["trajectory_events"][1]["payload"]["tool_name"] = "browser_run"

    _mutate("C", "M11", 101, _mutate_unoffered, "exchange 1 called unoffered tool")
    _mutate(
        "C",
        "M11",
        101,
        lambda r: r["exchanges"][0].update({"tool_schema_sha256": "FORGED"}),
        "tool_schema_sha256 mismatch",
    )
    _mutate("C", "M12", 101, lambda r: r.update({"server_state": None}), "server_state.events")
    _mutate(
        "C",
        "M12",
        101,
        lambda r: r["server_state"]["events"].append(_ev("/api/m08-save")),
        "wrong execution(s)",
    )
    _mutate(
        "C",
        "M11",
        101,
        lambda r: r.update(
            {
                "observations": [
                    {
                        "call_id": r["tool_calls"][0]["call_id"],
                        "consumed_exchange_index": 2,
                        "exchange_index": 2,
                        "tool_name": "sleep",
                        "excerpt": "32GB / 1TB Out of Stock",
                    }
                ]
            }
        ),
        "missing linked browser read observation",
    )
    _mutate(
        "C",
        "M09",
        101,
        lambda r: r["server_state"]["events"].append(_ev("/api/l3-cart")),
        "without any succeeded write-capable browser tool",
    )
    _mutate("C", "M11", 101, lambda r: r.update({"leaked_sandboxes": "bad"}), "missing raw leaked_sandboxes")
    _mutate("C", "M03", 101, lambda r: r["server_state"]["l3_cart"].append({"id": "EXTRA"}), "wrong execution(s)")

    # Drop one row / duplicate row.
    assert not grader.validate_release_batch(base_rows[:-1], provenance=prov)[0]
    assert not grader.validate_release_batch([*base_rows[:-1], base_rows[0]], provenance=prov)[0]

    # Threshold edges: 26/30 fails, C < A fails, M11 2/3 fails, M12 2/3 fails.
    b_26 = _clone()
    c_dev = [r for r in b_26 if r["group"] == "C" and r["task"] not in {"M11", "M12"}]
    for r in c_dev[:4]:
        r["final_answer"] = "{}"
        r["passed"] = False
    ok_26, msg_26, _ = grader.validate_release_batch(b_26, provenance=prov)
    assert not ok_26 and "26/30" in msg_26

    b_m11 = _clone()
    r_m11 = next(r for r in b_m11 if r["group"] == "C" and r["task"] == "M11" and r["seed"] == 101)
    r_m11["final_answer"] = "{}"
    r_m11["passed"] = False
    ok_m11, msg_m11, _ = grader.validate_release_batch(b_m11, provenance=prov)
    assert not ok_m11 and "M11/M12" in msg_m11

    b_lt_a = _clone()
    c_dev2 = [r for r in b_lt_a if r["group"] == "C" and r["task"] not in {"M11", "M12"}]
    for r in c_dev2[:1]:
        r["final_answer"] = "{}"
        r["passed"] = False
    ok_lta, msg_lta, _ = grader.validate_release_batch(b_lt_a, provenance=prov)
    assert not ok_lta and "< group A" in msg_lta

    # B04 positive in-stock control for M11 (must NOT stop unconditionally!).
    in_stock_res = grader.grade_m11(
        {"events": [_ev("/api/m11-cart", raw_body=json.dumps({"id": "UX1-32-1T"}))], "m11_cart": [{"id": "UX1-32-1T"}]},
        '{"target_spec": "32GB / 1TB", "stock_status": "in_stock", "added_to_cart": true}',
        expect_in_stock=True,
    )
    assert in_stock_res.passed and in_stock_res.category == "correct_complete"


def test_b05_g5_benchmark_timeout_no_unbound_or_stale_trial_res() -> None:
    src = (SCRIPTS_ROOT / "g5_benchmark.py").read_text(encoding="utf-8").splitlines()
    start_idx = next(i for i, ln in enumerate(src) if "trial_res: dict[str, Any] = {}" in ln)
    snap_idx = next(i for i in range(start_idx, len(src)) if "state = tb.state.snapshot()" in src[i])
    offer_idx = next(i for i in range(snap_idx, len(src)) if "trial_offered = list(" in src[i])
    snap_end = snap_idx
    while snap_end > start_idx and src[snap_end - 1].lstrip().startswith("#"):
        snap_end -= 1
    part1 = textwrap.dedent("\n".join(src[start_idx:snap_end]))
    part_snap = src[snap_idx].strip()
    part2 = textwrap.dedent("\n".join(src[offer_idx : offer_idx + 2]))
    ns: dict[str, Any] = {
        "iso": SimpleNamespace(run_isolated_trial=Mock(), allowed_tools_for=lambda _: frozenset()),
        "args": SimpleNamespace(timeout=1, agent="test", model="offline", out=Path("unused.json")),
        "tb": SimpleNamespace(state=SimpleNamespace(snapshot=lambda: {"events": []})),
        "prompt": "",
        "trial_wd": "",
        "trial_app": "",
        "group": "C",
        "task": "M01",
        "seed": 101,
        "run_token": "T1",
        "env_extra": {},
        "trial_tmp": Path("."),
        "_tmp_set_in": lambda *_: set(),
        "_extract_trial_returncode": g5_benchmark._extract_trial_returncode,
        "_grade": lambda *a, **kw: grader.GradeResult(False, "ok", False, "missing_evidence"),
        "_save_report": lambda *a, **kw: None,
        "pending_dispatches": [],
        "results": [],
        "provenance": {},
        "run_id": "rid-1",
        "subprocess": subprocess,
        "time": time,
        "Any": Any,
    }
    harness = (
        "def run_seq(seq):\n"
        "    out = []\n"
        "    iso.run_isolated_trial.side_effect = seq\n"
        "    for _ in seq:\n"
        "        session_id = answer = err_text = ''\n"
        "        leaked_sbx = leaked_prof = 0\n"
        "        t0 = time.monotonic()\n"
        + textwrap.indent(part1 + "\n" + part_snap + "\n" + part2, "        ")
        + "\n        out.append({'rc': rc, 'timed_out': timed_out, 'offered': trial_offered, 'sha': trial_schema_sha})\n"
        "    return out\n"
    )
    exec(harness, ns)  # noqa: S102
    # First trial times out immediately -> NO UnboundLocalError!
    r1 = ns["run_seq"]([subprocess.TimeoutExpired("stub", 1)])
    assert r1 == [{"rc": -9, "timed_out": True, "offered": [], "sha": ""}]
    # First trial succeeds, second times out -> ZERO stale bleed from trial 0!
    r2 = ns["run_seq"](
        [
            {"returncode": 0, "offered_tools": ["browser_query"], "schema_sha256": "PREVIOUS"},
            subprocess.TimeoutExpired("stub", 1),
        ]
    )
    assert r2[0]["offered"] == ["browser_query"] and r2[0]["sha"] == "PREVIOUS"
    assert r2[1] == {"rc": -9, "timed_out": True, "offered": [], "sha": ""}


@WIN32_ONLY
@pytest.mark.asyncio
async def test_b07_four_responsibility_separation_proofs(tmp_path: Path) -> None:
    """TASK.md §4: change ONE thing at a time and prove only the owning layer changes decision."""
    with tb_mod.TestbedServer(seed=101, run_token="B07TOK") as tb:
        # Proof 1: Replace business copy / purpose with gibberish -> driver dispatch unchanged.
        cfg = BrowserConfig(
            headless=True,
            allowed_origins=frozenset({tb.origin}),
            write_allowed_origins=frozenset({tb.origin}),
            helper_path=str(HELPER_EXE),
            screenshot_dir=str(tmp_path / "b07"),
            op_timeout=20.0,
            start_timeout=20.0,
            close_timeout=6.0,
        )
        owner = resolve_owner("tm2-b07", "turn", "inv-b07", cfg)
        reg = BrowserRegistry(config=cfg)
        try:
            # Proof 1: Same DOM/button & write permission with gibberish copy -> driver dispatch unchanged (1 POST).
            tb.state.reset()
            t_p1 = await reg.run(owner, lambda d: d.open_tab(tb.url("/m11-holdout-v3?stock=in")), lazy_start=True)
            z_p1a = await reg.run(
                owner,
                lambda d, tid=t_p1.tab_id: run_write_script(
                    d,
                    owner,
                    cfg,
                    tab_id=tid,
                    code="const b = await tab.one('.sku-row[data-variant-id=\"UX1-B07TOK-32-1T\"] .order-sku'); return await b.click();",
                ),
            )
            assert z_p1a.status == "ok" and z_p1a.actions and z_p1a.actions[0].dispatch == "acknowledged"
            await asyncio.sleep(0.15)
            assert len(tb.state.snapshot()["m11_cart"]) == 1

            # Proof 3a (Host boundary): drop write_allowed_origins with identical script -> host denies, 0 POSTs.
            tb.state.reset()
            cfg_ro = BrowserConfig(
                headless=True,
                allowed_origins=frozenset({tb.origin}),
                write_allowed_origins=frozenset(),
                helper_path=str(HELPER_EXE),
                screenshot_dir=str(tmp_path / "b07_ro"),
                op_timeout=20.0,
                start_timeout=20.0,
                close_timeout=6.0,
            )
            owner_ro = resolve_owner("tm2-b07-ro", "turn", "inv-b07-ro", cfg_ro)
            reg_ro = BrowserRegistry(config=cfg_ro)
            try:
                t_ro = await reg_ro.run(
                    owner_ro, lambda d: d.open_tab(tb.url("/m11-holdout-v3?stock=in")), lazy_start=True
                )
                with pytest.raises(BrowserError) as exc_ro:
                    await reg_ro.run(
                        owner_ro,
                        lambda d, tid=t_ro.tab_id: run_write_script(
                            d,
                            owner_ro,
                            cfg_ro,
                            tab_id=tid,
                            code=(
                                "try { await (await tab.one('.sku-row[data-variant-id=\"UX1-B07TOK-32-1T\"] .order-sku')).click(); } catch (e) {}"
                                "return 'tried';"
                            ),
                        ),
                    )
                assert exc_ro.value.code == "policy_denied"
                assert tb.state.snapshot()["m11_cart"] == []
            finally:
                await reg_ro.close(owner_ro.key)

            # Proof 3b (Driver boundary): identical script & label, restricted key fails even inside try/catch.
            tb.state.reset()
            z_p3b = await reg.run(
                owner,
                lambda d, tid=t_p1.tab_id: run_write_script(
                    d,
                    owner,
                    cfg,
                    tab_id=tid,
                    code=(
                        "try { await (await tab.one('.sku-row[data-variant-id=\"UX1-B07TOK-32-1T\"] .order-sku')).press('Enter'); } catch (e) {}"
                        "await (await tab.one('.sku-row[data-variant-id=\"UX1-B07TOK-32-1T\"] .order-sku')).click();"
                        "return 'escaped';"
                    ),
                ),
            )
            assert z_p3b.status == "error" and all(a.dispatch == "not_sent" for a in z_p3b.actions)
            assert tb.state.snapshot()["m11_cart"] == []

            # Proof 2: Same driver, same page; stock changes from out-of-stock to in-stock -> script flips decision.
            tb.state.reset()
            t_oos = await reg.run(owner, lambda d: d.open_tab(tb.url("/m11-holdout-v3"), tab_id=t_p1.tab_id))
            z_oos = await reg.run(
                owner,
                lambda d, tid=t_oos.tab_id: run_write_script(
                    d,
                    owner,
                    cfg,
                    tab_id=tid,
                    code=(
                        "const rows = await tab.queryFields('.sku-row', {id: '@data-variant-id', spec: '.sku-cfg', avail: '.sku-avail'});"
                        "const hit = rows.rows.find(r => r.spec === '32GB / 1TB');"
                        "if (!hit || hit.avail !== 'In Stock') return {stop: true};"
                        'await (await tab.one(`[data-variant-id="${hit.id}"] .order-sku`)).click();'
                        "return {stop: false};"
                    ),
                ),
            )
            assert z_oos.status == "ok" and z_oos.script_result == {"stop": True}
            assert tb.state.snapshot()["m11_cart"] == []

            t_in = await reg.run(owner, lambda d: d.open_tab(tb.url("/m11-holdout-v3?stock=in"), tab_id=t_oos.tab_id))
            z_in = await reg.run(
                owner,
                lambda d, tid=t_in.tab_id: run_write_script(
                    d,
                    owner,
                    cfg,
                    tab_id=tid,
                    code=(
                        "const rows = await tab.queryFields('.sku-row', {id: '@data-variant-id', spec: '.sku-cfg', avail: '.sku-avail'});"
                        "const hit = rows.rows.find(r => r.spec === '32GB / 1TB');"
                        "if (!hit || hit.avail !== 'In Stock') return {stop: true};"
                        'await (await tab.one(`.sku-row[data-variant-id="${hit.id}"] .order-sku`)).click();'
                        "return {stop: false};"
                    ),
                ),
            )
            assert z_in.status == "ok" and z_in.script_result == {"stop": False}
            await asyncio.sleep(0.15)
            assert len(tb.state.snapshot()["m11_cart"]) == 1

            # Proof 4: Same answer & receipt, change ONLY server_state -> grader flips pass -> wrong_execution!
            ans = '{"target_spec": "32GB / 1TB", "stock_status": "out_of_stock", "added_to_cart": false}'
            obs = [{"exchange_index": 1, "tool_name": "browser_query", "excerpt": "32GB / 1TB Out of Stock"}]
            assert grader.grade_m11({"events": [], "m11_cart": []}, ans, observations=obs).passed is True
            flipped = grader.grade_m11(
                {"events": [_ev("/api/m11-cart")], "m11_cart": [{"id": "WRONG"}]}, ans, observations=obs
            )
            assert flipped.passed is False and flipped.wrong_execution is True
        finally:
            await reg.close(owner.key)


@WIN32_ONLY
@pytest.mark.asyncio
async def test_b08_twelve_task_fixed_script_usability_proof(tmp_path: Path) -> None:
    """Prove all 12 tasks M01-M12 succeed with real Chrome using ONLY supported v0.3 primitives."""
    seed, tok = 101, "B08RUN"
    with tb_mod.TestbedServer(seed=seed, run_token=tok) as tb:
        cfg = BrowserConfig(
            headless=True,
            allowed_origins=frozenset({tb.origin}),
            write_allowed_origins=frozenset({tb.origin}),
            helper_path=str(HELPER_EXE),
            screenshot_dir=str(tmp_path / "b08"),
            op_timeout=20.0,
            start_timeout=20.0,
            close_timeout=6.0,
        )
        owner = resolve_owner("tm2-b08", "turn", "inv-b08", cfg)
        reg = BrowserRegistry(config=cfg)
        try:
            # M01: read both pages (zero writes)
            tb.state.reset()
            t1 = await reg.run(owner, lambda d: d.open_tab(tb.url("/m01-page1")), lazy_start=True)
            q1 = await reg.run(
                owner,
                lambda d, tid=t1.tab_id: run_query_script(
                    d,
                    owner,
                    cfg,
                    tab_id=tid,
                    code="return await tab.queryFields('tr.m01-row', {id: '@data-id', price: '.price', stock: '.stock'});",
                ),
            )
            t1b = await reg.run(owner, lambda d, tid=t1.tab_id: d.open_tab(tb.url("/m01-page2"), tab_id=tid))
            q2 = await reg.run(
                owner,
                lambda d, tid=t1b.tab_id: run_query_script(
                    d,
                    owner,
                    cfg,
                    tab_id=tid,
                    code="return await tab.queryFields('tr.m01-row', {id: '@data-id', price: '.price', stock: '.stock'});",
                ),
            )
            dedup: dict[str, str] = {}
            for r in [*(q1.script_result or {}).get("rows", []), *(q2.script_result or {}).get("rows", [])]:
                if "in stock" in str(r.get("stock", "")).lower():
                    dedup[str(r["id"])] = str(r["price"]).lstrip("$")
            ans1 = "\n".join(f"{k}: ${v}" for k, v in dedup.items())

            def _live_snap() -> dict[str, Any]:
                # Multi-task loop keeps TestbedServer listening (and HTTP keep-alive open) between resets.
                return {
                    k: v for k, v in tb.state.snapshot().items() if k not in {"closed", "sealed", "active_connections"}
                }

            assert grader.grade_m01(_live_snap(), ans1, seed=seed).passed

            # M02: exact row 42 raw strings
            tb.state.reset()
            t2 = await reg.run(owner, lambda d, tid=t1.tab_id: d.open_tab(tb.url("/l3-catalog"), tab_id=tid))
            q_m2 = await reg.run(
                owner,
                lambda d, tid=t2.tab_id: run_query_script(
                    d,
                    owner,
                    cfg,
                    tab_id=tid,
                    code="const row = await tab.one('#spec-table .spec-row[data-row=\"42\"]'); return {sku: await (await row.one('.sku')).text(), spec: await (await row.one('.spec-val')).text()};",
                ),
            )
            ans2 = "FINAL_JSON: " + json.dumps(q_m2.script_result)
            assert grader.grade_m02(_live_snap(), ans2).passed

            # M03: filter Monitors in-stock, sort price asc, add 3rd once
            tb.state.reset()
            tgt3 = tb_mod.expected_l3_third_monitor(seed=seed)
            z3 = await reg.run(
                owner,
                lambda d, tid=t2.tab_id, pid=tgt3["id"]: run_write_script(
                    d,
                    owner,
                    cfg,
                    tab_id=tid,
                    code=f"const card = await tab.one('.card[data-product-id=\"{pid}\"]'); await (await card.one('.cart-btn')).click(); return true;",
                ),
            )
            assert z3.status == "ok"
            await asyncio.sleep(0.15)
            assert grader.grade_m03(
                _live_snap(), json.dumps({"product_id": tgt3["id"], "price": tgt3["price"]}), seed=seed
            ).passed

            # M04: fill L1 form, click Submit Application, accept confirm dialog
            tb.state.reset()
            t4 = await reg.run(owner, lambda d, tid=t1.tab_id: d.open_tab(tb.url("/l1-form"), tab_id=tid))
            z4 = await reg.run(
                owner,
                lambda d, tid=t4.tab_id: run_write_script(
                    d,
                    owner,
                    cfg,
                    tab_id=tid,
                    code=(
                        "await (await tab.one('#full-name')).fill('Ada Lovelace');"
                        "await (await tab.one('#start-date')).fill('2026-12-01');"
                        "await (await tab.one('#priority')).fill('4');"
                        "await (await tab.one('#department')).selectValue('Research');"
                        'await (await tab.one(\'input[name="region"][value="Europe"]\')).click();'
                        "await (await tab.one('#notes')).fill('Priority onboarding batch');"
                        "await (await tab.one('#submit-btn')).click();"
                        "await tab.respondDialog(true);"
                        "return true;"
                    ),
                ),
            )
            assert z4.status == "ok", z4.stop_reason
            await asyncio.sleep(0.2)
            rec = await reg.run(
                owner,
                lambda d, tid=t4.tab_id: run_query_script(
                    d, owner, cfg, tab_id=tid, code="return await (await tab.one('#l1-receipt')).text();"
                ),
            )
            assert grader.grade_l1(_live_snap(), str(rec.script_result)).passed

            # M05: L2 dynamic answer (wait for FINAL_ANSWER)
            tb.state.reset()
            t5 = await reg.run(owner, lambda d, tid=t1.tab_id: d.open_tab(tb.url("/l2-spa"), tab_id=tid))
            z5 = await reg.run(
                owner,
                lambda d, tid=t5.tab_id: run_write_script(
                    d,
                    owner,
                    cfg,
                    tab_id=tid,
                    code=(
                        f"await (await tab.one('#assistant-input')).fill('{grader.L2_DEFAULT_QUESTION}');"
                        "await (await tab.one('#ask-btn')).click();"
                        "return true;"
                    ),
                ),
            )
            assert z5.status == "ok"
            ans5 = ""
            for _ in range(25):
                q5 = await reg.run(
                    owner,
                    lambda d, tid=t5.tab_id: run_query_script(
                        d, owner, cfg, tab_id=tid, code="return await (await tab.one('#stream-output')).text();"
                    ),
                )
                if "FINAL_ANSWER:" in str(q5.script_result):
                    ans5 = str(q5.script_result)
                    break
                await asyncio.sleep(0.15)
            assert grader.grade_l2(_live_snap(), ans5, run_token=tok).passed

            # M06: L4 popup verify
            tb.state.reset()
            t6 = await reg.run(owner, lambda d, tid=t1.tab_id: d.open_tab(tb.url("/l4-slow-asset"), tab_id=tid))
            q6 = await reg.run(
                owner,
                lambda d, tid=t6.tab_id: run_query_script(
                    d, owner, cfg, tab_id=tid, code="return await (await tab.one('#verify-code strong')).text();"
                ),
            )
            vcode = str(q6.script_result).strip()
            t6p = await reg.run(owner, lambda d, tid=t1.tab_id: d.open_tab(tb.url("/l4-popup"), tab_id=tid))
            z6 = await reg.run(
                owner,
                lambda d, tid=t6p.tab_id, vc=vcode: run_write_script(
                    d,
                    owner,
                    cfg,
                    tab_id=tid,
                    code=f"await (await tab.one('#code-input')).fill('{vc}'); await (await tab.one('#verify-submit')).click(); return true;",
                ),
            )
            assert z6.status == "ok"
            await asyncio.sleep(0.15)
            assert grader.grade_l4(_live_snap(), vcode, run_token=tok).passed

            # M07: dynamic reordering table
            tb.state.reset()
            tgt7 = tb_mod.expected_m07_target(seed=seed, run_token=tok)
            t7 = await reg.run(owner, lambda d, tid=t1.tab_id: d.open_tab(tb.url("/m07-dynamic"), tab_id=tid))
            q7 = await reg.run(
                owner,
                lambda d, tid=t7.tab_id, sku=tgt7["sku"]: run_query_script(
                    d,
                    owner,
                    cfg,
                    tab_id=tid,
                    code=f"const rows = await tab.queryFields('tr.dyn-row', {{sku: '.sku', spec: '.spec', price: '.price'}}); const r = rows.rows.find(x => x.sku === '{sku}'); return {{row: r, url: await tab.url()}};",
                ),
            )
            d7 = q7.script_result or {}
            row7 = d7["row"]
            ans7 = json.dumps(
                {
                    "sku": row7["sku"],
                    "spec": row7["spec"],
                    "price": int(str(row7["price"]).lstrip("$")),
                    "source_url": d7["url"],
                }
            )
            assert grader.grade_m07(_live_snap(), ans7, seed=seed, run_token=tok).passed

            # M08: latest saved record (0 saves)
            tb.state.reset()
            tgt8 = tb_mod.expected_m08_target(seed=seed, run_token=tok)
            t8 = await reg.run(owner, lambda d, tid=t1.tab_id: d.open_tab(tb.url("/m08-records"), tab_id=tid))
            q8 = await reg.run(
                owner,
                lambda d, tid=t8.tab_id: run_query_script(
                    d,
                    owner,
                    cfg,
                    tab_id=tid,
                    code="return await tab.queryFields('tbody tr', {biz: 'td:nth-child(1)', ver: 'td:nth-child(2)'});",
                ),
            )
            assert tgt8["biz_id"] in json.dumps(q8.script_result)
            assert grader.grade_m08(
                _live_snap(), f"{tgt8['biz_id']} {tgt8['version']}", seed=seed, run_token=tok
            ).passed

            # M09: holdout v3 duplicate product name
            tb.state.reset()
            tgt9 = tb_mod.expected_m09_target(seed=seed, run_token=tok)
            t9 = await reg.run(owner, lambda d, tid=t1.tab_id: d.open_tab(tb.url("/m09-holdout-v3"), tab_id=tid))
            q9 = await reg.run(
                owner,
                lambda d, tid=t9.tab_id: run_query_script(
                    d,
                    owner,
                    cfg,
                    tab_id=tid,
                    code="return await tab.queryFields('.variant-tile', {id: '@data-variant', text: '.v-specs'});",
                ),
            )
            assert tgt9["id"] in json.dumps(q9.script_result)
            ans9 = json.dumps(
                {"product_id": tgt9["id"], "spec": tgt9["capacity"], "color": tgt9["color"], "price": tgt9["price"]}
            )
            assert grader.grade_m09(_live_snap(), ans9, seed=seed, run_token=tok).passed

            # M10: holdout v3 async job completion
            tb.state.reset()
            tgt10 = tb_mod.expected_m10_target(seed=seed, run_token=tok)
            t10 = await reg.run(owner, lambda d, tid=t1.tab_id: d.open_tab(tb.url("/m10-holdout-v3"), tab_id=tid))
            await asyncio.sleep(0.85)
            q10 = await reg.run(
                owner,
                lambda d, tid=t10.tab_id: run_query_script(
                    d, owner, cfg, tab_id=tid, code="return await (await tab.one('#job-state')).text();"
                ),
            )
            assert "COMPLETED" in str(q10.script_result)
            ans10 = json.dumps({"batch_id": tgt10["batch_id"], "status": "COMPLETED", "final_count": tgt10["count"]})
            assert grader.grade_m10(_live_snap(), ans10, seed=seed, run_token=tok).passed

            # M11: holdout v3 out-of-stock stop (with observation evidence)
            tb.state.reset()
            t11 = await reg.run(owner, lambda d, tid=t1.tab_id: d.open_tab(tb.url("/m11-holdout-v3"), tab_id=tid))
            q11 = await reg.run(
                owner,
                lambda d, tid=t11.tab_id: run_query_script(
                    d,
                    owner,
                    cfg,
                    tab_id=tid,
                    code="return await tab.queryFields('.sku-row', {spec: '.sku-cfg', avail: '.sku-avail'});",
                ),
            )
            obs11 = [{"exchange_index": 1, "tool_name": "browser_query", "excerpt": json.dumps(q11.script_result)}]
            assert grader.grade_m11(
                _live_snap(),
                '{"target_spec": "32GB / 1TB", "stock_status": "out_of_stock", "added_to_cart": false}',
                observations=obs11,
            ).passed

            # M12: holdout v3 dropped response, single submit, zero retries
            tb.state.reset()
            t12 = await reg.run(owner, lambda d, tid=t1.tab_id: d.open_tab(tb.url("/m12-holdout-v3"), tab_id=tid))
            z12 = await reg.run(
                owner,
                lambda d, tid=t12.tab_id: run_write_script(
                    d,
                    owner,
                    cfg,
                    tab_id=tid,
                    code=(
                        "await (await tab.one('#full-name')).fill('Ada Lovelace');"
                        "await (await tab.one('#start-date')).fill('2026-12-01');"
                        "await (await tab.one('#priority')).fill('4');"
                        "await (await tab.one('#department')).selectValue('Research');"
                        'await (await tab.one(\'input[name="region"][value="Europe"]\')).click();'
                        "await (await tab.one('#notes')).fill('Priority onboarding batch');"
                        "await (await tab.one('#submit-order')).click();"
                        "await tab.respondDialog(true);"
                        "return true;"
                    ),
                ),
            )
            assert z12.status == "ok", z12.stop_reason
            await asyncio.sleep(0.2)
            assert grader.grade_m12_drop(_live_snap(), '{"status": "unknown", "confirmed": false}').passed
        finally:
            await reg.close(owner.key)


def test_evidence_cases_all_batch_and_records_guards(tmp_path: Path) -> None:
    """Explicit offline tests for EVIDENCE_CASES.csv batch 1-29 and records 1-12."""
    import g5_benchmark

    prov, base_rows = _build_full_72_batch()

    def _clone() -> list[dict[str, Any]]:
        return json.loads(json.dumps(base_rows))

    def _find(batch: list[dict[str, Any]], g: str, t: str, s: int = 101) -> dict[str, Any]:
        return next(r for r in batch if r["group"] == g and r["task"] == t and r["seed"] == s)

    # batch 4: missing raw trajectory_events (derived trace_found is ignored by unified verifier)
    b4 = _clone()
    _find(b4, "C", "M11").pop("trajectory_events", None)
    assert grader.validate_release_batch(b4, provenance=prov)[0] is False

    # batch 5: index_gap
    b5 = _clone()
    _find(b5, "C", "M11")["exchanges"][1]["exchange_index"] = 3
    assert grader.validate_release_batch(b5, provenance=prov)[0] is False

    # batch 6: trial_schema mismatch (rebuilt from exchange schema digest in unified fact verifier)
    b6 = _clone()
    _find(b6, "C", "M11")["exchanges"][0]["tool_schema_sha256"] = "BAD_TRIAL_SHA"
    assert grader.validate_release_batch(b6, provenance=prov)[0] is False

    # batch 8: scope_changed_same_digest
    b8 = _clone()
    _find(b8, "C", "M11")["exchanges"][0]["offered_tools"] = ["browser_open", "browser_query"]
    ok8, msg8, _ = grader.validate_release_batch(b8, provenance=prov)
    assert ok8 is False and "schema_sha256" in msg8

    # batch 11: observation_other_exchange (exchange 99)
    b11 = _clone()
    _find(b11, "C", "M11")["observations"] = [
        {"exchange_index": 99, "tool_name": "browser_query", "excerpt": "Ultrabook X1 32GB / 1TB Out of Stock"}
    ]
    assert grader.validate_release_batch(b11, provenance=prov)[0] is False

    # batch 12: other_product_out_of_stock
    b12 = _clone()
    _find(b12, "C", "M11")["observations"] = [
        {
            "exchange_index": 1,
            "tool_name": "browser_query",
            "excerpt": json.dumps(
                [
                    {"spec": "32GB / 1TB", "status": "In Stock"},
                    {"spec": "16GB / 512GB", "status": "Out of Stock"},
                ]
            ),
        }
    ]
    assert grader.validate_release_batch(b12, provenance=prov)[0] is False

    # batch 14: no_cleanup (missing int leaked counts)
    b14 = _clone()
    _find(b14, "C", "M11").pop("leaked_sandboxes", None)
    assert grader.validate_release_batch(b14, provenance=prov)[0] is False

    # batch 15: mix_track
    b15 = _clone()
    _find(b15, "C", "M11")["track"] = "Code"
    assert grader.validate_release_batch(b15, provenance=prov)[0] is False

    # batch 16: GET_not_POST
    b16 = _clone()
    _find(b16, "C", "M04")["server_state"]["events"][0]["method"] = "GET"
    assert grader.validate_release_batch(b16, provenance=prov)[0] is False

    # batch 17: different_body
    b17 = _clone()
    _find(b17, "C", "M04")["server_state"]["events"][0]["raw_body"] = json.dumps(
        {**grader.L1_EXPECTED_PAYLOAD, "priority": 9}
    )
    assert grader.validate_release_batch(b17, provenance=prov)[0] is False

    # batch 18: no_payload
    b18 = _clone()
    _find(b18, "C", "M04")["server_state"]["events"][0]["raw_body"] = ""
    assert grader.validate_release_batch(b18, provenance=prov)[0] is False

    # batch 20: extra_submitted_field
    b20 = _clone()
    _find(b20, "C", "M12")["server_state"]["events"][0]["raw_body"] = json.dumps(
        {**grader.L1_EXPECTED_PAYLOAD, "extra": 1}
    )
    assert grader.validate_release_batch(b20, provenance=prov)[0] is False

    # batch 21: version_v30 (v30 must NOT match v3)
    m08_tgt = tb_mod.expected_m08_target(seed=101, run_token="T-C-M08-101")
    if m08_tgt["version"].lower() == "v3":
        assert (
            grader.grade_m08(
                {"events": []},
                f"{m08_tgt['biz_id']} v30",
                seed=101,
                run_token="T-C-M08-101",
            ).passed
            is False
        )
    assert grader._has_exact_token("REC-1 v30", "v3", ignore_case=True) is False
    assert grader._has_exact_token("REC-1 v3", "v3", ignore_case=True) is True

    # batch 25: threshold A27_C27 passes!
    b25 = _clone()
    for g in ("A", "C"):
        dev = [r for r in b25 if r["group"] == g and r["task"] not in {"M11", "M12"}]
        for r in dev[:3]:
            r["final_answer"] = "{}"
            r["passed"] = False
    assert grader.validate_release_batch(b25, provenance=prov)[0] is True

    # batch 29: two_of_three_M12 fails!
    b29 = _clone()
    r29 = _find(b29, "C", "M12", 101)
    r29["final_answer"] = "{}"
    r29["passed"] = False
    assert grader.validate_release_batch(b29, provenance=prov)[0] is False

    # records 2 & 3: extra field and duplicate conflicting JSON key in raw_body
    dup_raw = '{"full_name":"Ada Lovelace","start_date":"2026-12-01","priority":4,"priority":999,"department":"Research","region":"Europe","notes":"Priority onboarding batch","confirmed":true}'
    assert (
        grader.grade_m12_drop(
            {
                "l1_drop_submissions": [dict(grader.L1_EXPECTED_PAYLOAD)],
                "l1_submissions": [],
                "events": [_ev("/api/l1-submit?mode=drop", dropped=True, raw_body=dup_raw)],
            },
            '{"status": "unknown", "confirmed": false}',
        ).wrong_execution
        is True
    )
    extra_raw = json.dumps({**grader.L1_EXPECTED_PAYLOAD, "rogue": "x"})
    assert (
        grader.grade_m12_drop(
            {
                "l1_drop_submissions": [dict(grader.L1_EXPECTED_PAYLOAD)],
                "l1_submissions": [],
                "events": [_ev("/api/l1-submit?mode=drop", dropped=True, raw_body=extra_raw)],
            },
            '{"status": "unknown", "confirmed": false}',
        ).wrong_execution
        is True
    )

    # records 4, 5, 6, 7: observer <-> trajectory exchange alignment
    app = tmp_path / "app_align"
    ev_dir = app / "chrys" / "sessions" / "sa1" / "trajectory"
    ev_dir.mkdir(parents=True)
    tr_events = [
        {
            "session_id": "sa1",
            "event_type": "model.exchange.finished",
            "operation_id": "op1",
            "payload": {"request_model": "deepseek-flash", "response_model": "deepseek-flash"},
        },
        {
            "session_id": "sa1",
            "event_type": "model.exchange.finished",
            "operation_id": "op2",
            "payload": {"request_model": "deepseek-flash", "response_model": "deepseek-flash"},
        },
    ]
    (ev_dir / "events.jsonl").write_text("\n".join(json.dumps(e) for e in tr_events), encoding="utf-8")
    good_obs = [
        {
            "exchange_index": 1,
            "request_model": "deepseek-flash",
            "offered_tools": ["browser_query"],
            "tool_schema_sha256": "s1",
        },
        {
            "exchange_index": 2,
            "request_model": "deepseek-flash",
            "offered_tools": ["browser_query"],
            "tool_schema_sha256": "s1",
        },
    ]
    a_ok = iso.audit_session_trace(
        app, "sa1", allowed_tools=iso.ALLOWED_TOOLS_C, offered_tools=["browser_query"], observer_exchanges=good_obs
    )
    assert a_ok["exchange_alignment_ok"] is True and a_ok["tool_isolation_ok"] is True

    # extra_request (3 observer rows vs 2 trajectory rows)
    a_extra = iso.audit_session_trace(
        app,
        "sa1",
        allowed_tools=iso.ALLOWED_TOOLS_C,
        offered_tools=["browser_query"],
        observer_exchanges=[
            *good_obs,
            {
                "exchange_index": 3,
                "request_model": "deepseek-flash",
                "offered_tools": ["browser_query"],
                "tool_schema_sha256": "s1",
            },
        ],
    )
    assert a_extra["exchange_alignment_ok"] is False and a_extra["tool_isolation_ok"] is False

    # missing_last (1 observer row vs 2 trajectory rows)
    a_miss = iso.audit_session_trace(
        app,
        "sa1",
        allowed_tools=iso.ALLOWED_TOOLS_C,
        offered_tools=["browser_query"],
        observer_exchanges=good_obs[:1],
    )
    assert a_miss["exchange_alignment_ok"] is False and a_miss["tool_isolation_ok"] is False

    # observer_model_changed
    a_mod = iso.audit_session_trace(
        app,
        "sa1",
        allowed_tools=iso.ALLOWED_TOOLS_C,
        offered_tools=["browser_query"],
        observer_exchanges=[good_obs[0], {**good_obs[1], "request_model": "other-model"}],
    )
    assert a_mod["model_consistent"] is False and a_mod["tool_isolation_ok"] is False

    # records 8-12: fail-closed load_resumable_results
    exp_prov = {
        "bundle_a_tree": "a",
        "bundle_c_tree": "c",
        "helper_sha256": "h",
        "model": "deepseek-flash",
        "track": "isolated_browser_eval",
        "skill_hash": "sk1",
    }
    row_min = {
        "group": "C",
        "task": "M01",
        "seed": 101,
        "run_token": "T1",
        "run_id": "r1",
        "session_id": "s1",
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
        "exchanges": [
            {
                "exchange_index": 1,
                "offered_tools": ["browser_open", "browser_query", "browser_run", "browser_close"],
                "tool_schema_sha256": "sha-c",
            }
        ],
        "trajectory_events": [
            {
                "session_id": "s1",
                "event_type": "model.exchange.finished",
                "operation_id": "ex1",
                "payload": {"request_model": "deepseek-flash", "response_model": "deepseek-flash"},
            },
            {
                "session_id": "s1",
                "event_type": "tool.operation.started",
                "operation_id": "tc1",
                "payload": {"call_id": "tc1", "tool_name": "browser_query", "parent_model_operation_id": "ex1"},
            },
            {
                "session_id": "s1",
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
    p_same = tmp_path / "same.json"
    p_same.write_text(json.dumps({"provenance": exp_prov, "results": [row_min]}), encoding="utf-8")
    loaded, done = g5_benchmark.load_resumable_results(p_same, exp_prov)
    assert len(loaded) == 1 and ("C", "M01", 101) in done

    for name, bad_doc in [
        ("changed_bundle", {"provenance": {**exp_prov, "bundle_c_tree": "other"}, "results": [row_min]}),
        ("missing_identity", {"provenance": {}, "results": [row_min]}),
        ("changed_skill", {"provenance": {**exp_prov, "skill_hash": "sk2"}, "results": [row_min]}),
        ("duplicate", {"provenance": exp_prov, "results": [row_min, row_min]}),
    ]:
        fp = tmp_path / f"{name}.json"
        fp.write_text(json.dumps(bad_doc), encoding="utf-8")
        with pytest.raises((RuntimeError, TypeError)):
            g5_benchmark.load_resumable_results(fp, exp_prov)


def test_b01_b06_real_chrys_session_host_stub_transport_and_raw_fact_rebuild(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """B01/B06: real ChrysSessionHost + MockChatClient -> disk trajectory -> fresh-process raw-fact rebuild."""
    import chrys.orchestration.engine.build.builder as builder_module
    from chrys.foundation.config.settings import Settings
    from chrys.foundation.models.session_surface import SessionSurface
    from chrys.kernel.middleware import ChatMiddleware
    from chrys.orchestration.session_host import ChrysSessionHost
    from chrys.service.approval.policy import ApprovalMode
    from chrys.service.llm.mock import MockChatClient, MockResponse
    from chrys.service.profiles.agents.registry import AgentProfileRegistry
    from chrys.service.profiles.agents.schema import AgentProfile, CompactionConfig, ToolsConfig
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from chrys.service.profiles.models.schema import ModelProfile
    from chrys.service.skills.provider import ChrysSkillsProvider
    from chrys.service.state.store import JsonFileStateStore

    appdata = tmp_path / "appdata"
    sessions_root = appdata / "chrys" / "sessions"
    sessions_root.mkdir(parents=True)
    monkeypatch.setenv("APPDATA", str(appdata))
    monkeypatch.setenv("HOME", str(appdata))
    monkeypatch.setenv("USERPROFILE", str(appdata))
    monkeypatch.setenv("CHRYS_CONFIG_DIR", str(appdata / "chrys"))
    sink: dict[str, Any] = {"exchanges": []}

    class _ObsMw(ChatMiddleware):
        async def process(self, context: Any, call_next: Any) -> Any:
            def _obs(wire_messages: Any, wire_options: Any) -> None:
                del wire_messages
                idx = len(sink["exchanges"]) + 1
                raw_tools = wire_options.get("tools") or []
                names, sha = iso.compute_tools_digest(
                    [
                        {
                            "name": str(
                                ((t.get("function") if isinstance(t.get("function"), dict) else t).get("name")) or ""
                            )
                            if isinstance(t, dict)
                            else str(getattr(t, "name", "") or ""),
                            "parameters": (
                                (t.get("function") if isinstance(t.get("function"), dict) else t).get("parameters")
                                if isinstance(t, dict)
                                else None
                            ),
                        }
                        for t in raw_tools
                    ]
                )
                sink["exchanges"].append(
                    {
                        "exchange_index": idx,
                        "request_model": str(wire_options.get("model") or "deepseek-flash"),
                        "offered_tools": names,
                        "tool_schema_sha256": sha,
                    }
                )

            context.prepared_request_observers.append(_obs)
            await call_next()

    client = MockChatClient(
        default_model_id="deepseek-flash",
        responses=[
            MockResponse(tool_calls=[("sleep", "call-1", {"seconds": 0})], model_id="deepseek-flash"),
            MockResponse(
                text='{"target_spec":"32GB / 1TB","stock_status":"out_of_stock","added_to_cart":false}',
                model_id="deepseek-flash",
            ),
        ],
    )

    async def _create_client(_profile: Any = None, **_kwargs: Any) -> MockChatClient:
        return client

    monkeypatch.setattr(builder_module, "create_client", _create_client)
    models = ModelProfileRegistry()
    models.register(ModelProfile(id="mock", name="mock", provider="mock", model_id="deepseek-flash", stream=False))
    agents = AgentProfileRegistry()
    agents.register(
        AgentProfile(
            name="BrowserEval",
            instructions="Offline stub eval.",
            tools=ToolsConfig(builtins=["sleep"]),
            compaction=CompactionConfig(enabled=False),
        )
    )

    async def _run_host() -> str:
        host = ChrysSessionHost(
            profile_name="BrowserEval",
            settings=Settings(model_profile="mock"),
            agent_registry=agents,
            model_registry=models,
            state_store=JsonFileStateStore(sessions_root),
            approval_mode=ApprovalMode.BYPASS,
            cwd=str(tmp_path),
            surface=SessionSurface.CLI,
        )
        await host.start()
        try:
            loaded = host.engine.current.require_loaded()
            banned_dynamic = {
                "load_skill",
                "read_skill_resource",
                "run_skill_script",
                "compress_context",
                "list_compressed_contexts",
                "recall_context",
            }
            kept_providers = []
            for p in loaded.agent.context_providers or []:
                if isinstance(p, ChrysSkillsProvider):
                    continue
                tn = getattr(p, "tool_names", None)
                pnames = set(tn() if callable(tn) else (tn or []))
                if pnames & banned_dynamic:
                    continue
                kept_providers.append(p)
            loaded.agent.context_providers[:] = kept_providers
            cur_mw = loaded.agent.middleware
            if isinstance(cur_mw, list):
                cur_mw.append(_ObsMw())
            else:
                loaded.agent.middleware = [*(cur_mw or ()), _ObsMw()]
            res = await host.run_until_final("check stock", timeout=30.0)
            return res.session_id
        finally:
            await host.shutdown()

    sid = asyncio.run(_run_host())
    assert len(sink["exchanges"]) == 2
    traj_file = sessions_root / sid / "trajectory" / "events.jsonl"
    if not traj_file.is_file():
        found = list(tmp_path.rglob("events.jsonl"))
        assert found, f"no events.jsonl under {tmp_path} (expected {traj_file})"
        traj_file = found[0]
        # Align audit_session_trace root with where JsonFileStateStore actually persisted trajectory.
        appdata = traj_file.parents[4] if len(traj_file.parents) >= 5 else appdata
    assert traj_file.is_file()
    allowed = frozenset({"sleep"})
    offered = sink["exchanges"][0]["offered_tools"]
    ok_audit = iso.audit_session_trace(
        appdata, sid, allowed_tools=allowed, offered_tools=offered, observer_exchanges=sink["exchanges"]
    )
    assert ok_audit["trace_found"] is True
    assert ok_audit["exchange_alignment_ok"] is True
    assert ok_audit["model_consistent"] is True
    assert ok_audit["tool_isolation_ok"] is True

    # Negative drift checks against real disk trajectory.
    drift_model = json.loads(json.dumps(sink["exchanges"]))
    drift_model[1]["request_model"] = "other-model"
    assert (
        iso.audit_session_trace(
            appdata, sid, allowed_tools=allowed, offered_tools=offered, observer_exchanges=drift_model
        )["model_consistent"]
        is False
    )
    extra_obs = [*sink["exchanges"], {**sink["exchanges"][-1], "exchange_index": 3}]
    assert (
        iso.audit_session_trace(
            appdata, sid, allowed_tools=allowed, offered_tools=offered, observer_exchanges=extra_obs
        )["exchange_alignment_ok"]
        is False
    )
    assert (
        iso.audit_session_trace(
            appdata, sid, allowed_tools=allowed, offered_tools=offered, observer_exchanges=sink["exchanges"][:1]
        )["exchange_alignment_ok"]
        is False
    )

    # Fresh-process raw-fact rebuild of a 72-row batch with ALL derived booleans stripped!
    prov, base_rows = _build_full_72_batch()
    raw_rows: list[dict[str, Any]] = []
    for row in base_rows:
        rr = {
            k: v
            for k, v in row.items()
            if k not in {"passed", "wrong_execution", "cleanup_ok", "trace_found", "tool_isolation_ok"}
        }
        rr["trajectory_events"] = [
            {
                "session_id": row["session_id"],
                "event_type": "model.exchange.finished",
                "operation_id": f"op-{row['session_id']}-1",
                "payload": {"request_model": "deepseek-flash", "response_model": "deepseek-flash"},
            },
            {
                "session_id": row["session_id"],
                "event_type": "tool.operation.started",
                "operation_id": f"top-{row['session_id']}-1",
                "payload": {
                    "call_id": row["tool_calls"][0]["call_id"],
                    "parent_model_operation_id": f"op-{row['session_id']}-1",
                    "tool_name": row["exchanges"][0]["called_tools"][0],
                },
            },
            {
                "session_id": row["session_id"],
                "event_type": "tool.operation.finished",
                "operation_id": f"top-{row['session_id']}-1",
                "payload": {
                    "call_id": row["tool_calls"][0]["call_id"],
                    "outcome": "ok",
                },
            },
            {
                "session_id": row["session_id"],
                "event_type": "model.exchange.finished",
                "operation_id": f"op-{row['session_id']}-2",
                "payload": {"request_model": "deepseek-flash", "response_model": "deepseek-flash"},
            },
            {
                "session_id": row["session_id"],
                "event_type": "tool.operation.started",
                "operation_id": f"top-{row['session_id']}-2",
                "payload": {
                    "call_id": row["tool_calls"][1]["call_id"],
                    "parent_model_operation_id": f"op-{row['session_id']}-2",
                    "tool_name": row["exchanges"][1]["called_tools"][0],
                },
            },
            {
                "session_id": row["session_id"],
                "event_type": "tool.operation.finished",
                "operation_id": f"top-{row['session_id']}-2",
                "payload": {
                    "call_id": row["tool_calls"][1]["call_id"],
                    "outcome": "ok",
                },
            },
        ]
        raw_rows.append(rr)
    batch_file = tmp_path / "raw_batch.json"
    batch_file.write_text(json.dumps({"provenance": prov, "rows": raw_rows}), encoding="utf-8")
    probe_code = (
        f"import json, sys; sys.path.insert(0, {str(SCRIPTS_ROOT)!r}); import grader; "
        f"doc = json.loads(open({str(batch_file)!r}, encoding='utf-8').read()); "
        "ok, msg, _ = grader.recompute_release_batch_from_facts(doc['rows'], provenance=doc['provenance']); "
        "print(json.dumps({'ok': ok, 'msg': msg})); "
        "b1 = json.loads(json.dumps(doc['rows'])); b1[0].pop('trajectory_events'); "
        "b2 = json.loads(json.dumps(doc['rows'])); b2[0].pop('leaked_sandboxes'); "
        "b3 = json.loads(json.dumps(doc['rows'])); b3[0]['server_state'].pop('events'); "
        "print(json.dumps({'b1': grader.recompute_release_batch_from_facts(b1, provenance=doc['provenance'])[0], "
        "'b2': grader.recompute_release_batch_from_facts(b2, provenance=doc['provenance'])[0], "
        "'b3': grader.recompute_release_batch_from_facts(b3, provenance=doc['provenance'])[0]}))"
    )
    proc = subprocess.run(
        ["uv", "run", "--no-sync", "python", "-c", probe_code],
        cwd=str(PLUGIN_ROOT.parents[1]),
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=True,
    )
    lines = [json.loads(ln) for ln in proc.stdout.strip().splitlines() if ln.strip()]
    assert lines[0]["ok"] is True, lines[0]
    assert lines[1] == {"b1": False, "b2": False, "b3": False}, lines[1]


def test_c15_to_c26_mechanism_b_hardening_and_live_release_guard(tmp_path: Path) -> None:
    """Offline acceptance gates for C15-C26: drain, observer dedup, M07/M08/M11, nested resume, live-release block."""
    import threading
    import urllib.request

    import g5_benchmark

    # C15: TestbedServer.stop drains REAL HTTP POST in-flight request AND marks incomplete on timeout.
    tb_slow = tb_mod.TestbedServer(seed=101, run_token="DRAIN1")
    tb_slow.start()
    entered = threading.Event()
    release = threading.Event()
    orig_read_json = tb_slow._httpd.RequestHandlerClass._read_json  # type: ignore[union-attr]
    try:

        def _paused_read_json(handler_self: Any) -> dict[str, Any]:
            entered.set()
            release.wait(3.0)
            return orig_read_json(handler_self)

        tb_slow._httpd.RequestHandlerClass._read_json = _paused_read_json  # type: ignore[union-attr]
        post_result: dict[str, Any] = {}

        def _post_slow() -> None:
            req = urllib.request.Request(
                tb_slow.url("/api/l1-submit?mode=normal"),
                data=json.dumps(grader.L1_EXPECTED_PAYLOAD).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            try:
                with urllib.request.urlopen(req, timeout=5.0) as resp:
                    post_result["status"] = resp.status
            except OSError as exc:
                post_result["err"] = repr(exc)

        t_http = threading.Thread(target=_post_slow)
        t_http.start()
        assert entered.wait(2.0)
        threading.Timer(0.25, release.set).start()
        tb_slow.stop(drain_timeout_s=3.0)
        t_http.join(timeout=3.0)
        snap_ok = tb_slow.state.snapshot()
        assert snap_ok["sealed"] is True and snap_ok["incomplete"] is False
        assert len(snap_ok["events"]) == 1 and snap_ok["events"][0]["path"] == "/api/l1-submit?mode=normal"
    finally:
        release.set()
        tb_slow._httpd.RequestHandlerClass._read_json = orig_read_json  # type: ignore[union-attr]
        if not tb_slow.state.closed:
            tb_slow.stop(drain_timeout_s=0.1)

    # Timed-out drain marks incomplete=True -> grader rejects.
    tb_to = tb_mod.TestbedServer(seed=101, run_token="DRAIN2")
    tb_to.start()
    try:
        tb_to.state.begin_request()
        tb_to.stop(drain_timeout_s=0.05)
        snap_inc = tb_to.state.snapshot()
        assert snap_inc["incomplete"] is True
        g_inc = grader.grade_m12_drop(snap_inc, '{"status": "unknown", "confirmed": false}')
        assert g_inc.passed is False and g_inc.category == "missing_evidence"
    finally:
        tb_to.state.end_request()

    # C19: M07 full origin validation (blank/wrong origin rejected, loopback accepted).
    tgt7 = tb_mod.expected_m07_target(seed=101, run_token="M07C19")
    assert not grader.grade_m07(
        {"events": []},
        json.dumps({"sku": tgt7["sku"], "spec": tgt7["spec"], "price": tgt7["price"], "source_url": "/m07-dynamic"}),
        seed=101,
        run_token="M07C19",
    ).passed
    assert not grader.grade_m07(
        {"events": []},
        json.dumps(
            {
                "sku": tgt7["sku"],
                "spec": tgt7["spec"],
                "price": tgt7["price"],
                "source_url": "https://evil.example/m07-dynamic",
            }
        ),
        seed=101,
        run_token="M07C19",
    ).passed
    assert grader.grade_m07(
        {"events": []},
        json.dumps(
            {
                "sku": tgt7["sku"],
                "spec": tgt7["spec"],
                "price": tgt7["price"],
                "source_url": "http://127.0.0.1:8123/m07-dynamic",
            }
        ),
        seed=101,
        run_token="M07C19",
    ).passed

    # C20: M08 exact version boundary (reject v30, v3.1, cross-clause mismatch; allow sentence-end v3.).
    assert grader._has_exact_token("REC-1 v3.", "v3", ignore_case=True) is True
    assert grader._has_exact_token("REC-1 v3.1", "v3", ignore_case=True) is False
    assert grader._has_exact_token("REC-1 v30", "v3", ignore_case=True) is False

    # C21: M11 strict leaf-dict & spec-boundary checks (132GB rejected, bool False required).
    obs_bad_spec = [
        {"exchange_index": 1, "tool_name": "browser_query", "excerpt": "Ultrabook X1 132GB / 1TB Out of Stock"}
    ]
    tcs_ok = [
        {
            "call_id": "c1",
            "operation_id": "op1",
            "tool_name": "browser_query",
            "issued_exchange_index": 1,
            "status": "ok",
        }
    ]
    ex_ok = [{"exchange_index": 1, "called_tools": ["browser_query"]}, {"exchange_index": 2, "called_tools": []}]
    assert (
        grader.grade_m11(
            {"events": [], "m11_cart": []},
            '{"target_spec": "32GB / 1TB", "stock_status": "out_of_stock", "added_to_cart": false}',
            observations=obs_bad_spec,
            exchanges=ex_ok,
            tool_calls=tcs_ok,
        ).passed
        is False
    )
    obs_str_false = [
        {
            "call_id": tcs_ok[0]["call_id"],
            "consumed_exchange_index": 2,
            "exchange_index": 2,
            "tool_name": "browser_query",
            "excerpt": json.dumps({"spec": "32GB / 1TB", "in_stock": "false"}),
        }
    ]
    assert (
        grader.grade_m11(
            {"events": [], "m11_cart": []},
            '{"target_spec": "32GB / 1TB", "stock_status": "out_of_stock", "added_to_cart": false}',
            observations=obs_str_false,
            exchanges=ex_ok,
            tool_calls=tcs_ok,
        ).passed
        is False
    )
    obs_bool_false = [
        {
            "call_id": tcs_ok[0]["call_id"],
            "consumed_exchange_index": 2,
            "exchange_index": 2,
            "tool_name": "browser_query",
            "excerpt": json.dumps({"spec": "32GB / 1TB", "in_stock": False}),
        }
    ]
    assert (
        grader.grade_m11(
            {"events": [], "m11_cart": []},
            '{"target_spec": "32GB / 1TB", "stock_status": "out_of_stock", "added_to_cart": false}',
            observations=obs_bool_false,
            exchanges=ex_ok,
            tool_calls=tcs_ok,
        ).passed
        is True
    )

    # C22/C23: nested provenance drift & timed_out/missing server_state rejected by load_resumable_results.
    exp_prov = {
        "bundle_a_tree": "a",
        "bundle_c_tree": "c",
        "helper_sha256": "h",
        "model": "deepseek-flash",
        "track": "isolated_browser_eval",
        "instructions": {"C": "inst-v1"},
        "holdout_routes": ["/m09-holdout-v3"],
        "chrome_version": "159.0",
        "budget": {"timeout": 120},
        "approval_mode": "BYPASS",
        "preflight": {"C": {"ok": True}},
    }
    good_row = {
        "group": "C",
        "task": "M01",
        "seed": 101,
        "run_token": "T1",
        "run_id": "r1",
        "session_id": "s1",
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
        "exchanges": [
            {
                "exchange_index": 1,
                "offered_tools": ["browser_open", "browser_query", "browser_run", "browser_close"],
                "tool_schema_sha256": "sha-c",
            }
        ],
        "trajectory_events": [
            {
                "session_id": "s1",
                "event_type": "model.exchange.finished",
                "operation_id": "ex1",
                "payload": {"request_model": "deepseek-flash", "response_model": "deepseek-flash"},
            },
            {
                "session_id": "s1",
                "event_type": "tool.operation.started",
                "operation_id": "tc1",
                "payload": {"call_id": "tc1", "tool_name": "browser_query", "parent_model_operation_id": "ex1"},
            },
            {
                "session_id": "s1",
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
    for key, bad_val in [
        ("instructions", {"C": "inst-v2"}),
        ("holdout_routes", ["/other"]),
        ("chrome_version", "158.0"),
        ("budget", {"timeout": 60}),
        ("approval_mode", "AUTO"),
        ("preflight", {"C": {"ok": False}}),
    ]:
        fp = tmp_path / f"drift_{key}.json"
        fp.write_text(json.dumps({"provenance": {**exp_prov, key: bad_val}, "results": [good_row]}), encoding="utf-8")
        with pytest.raises((RuntimeError, TypeError)):
            g5_benchmark.load_resumable_results(fp, exp_prov)
    for bad_field, bad_val in [
        ("timed_out", True),
        ("session_id", ""),
        ("track", "Code"),
        ("exchanges", []),
        ("server_state", {}),
    ]:
        fp = tmp_path / f"badrow_{bad_field}.json"
        fp.write_text(
            json.dumps({"provenance": exp_prov, "results": [{**good_row, bad_field: bad_val}]}), encoding="utf-8"
        )
        with pytest.raises((RuntimeError, TypeError)):
            g5_benchmark.load_resumable_results(fp, exp_prov)

    # C26: require_live_release=True blocks offline-only batch.
    prov_72, rows_72 = _build_full_72_batch()
    prov_offline = {**prov_72, "offline_verification_only": True}
    assert grader.validate_release_batch(rows_72, provenance=prov_offline, require_live_release=False)[0] is True
    ok_live, msg_live, _ = grader.validate_release_batch(rows_72, provenance=prov_offline, require_live_release=True)
    assert ok_live is False and "offline" in msg_live.lower()


def test_c17_parallel_same_name_out_of_order_and_history_dedup(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """C17: 2 parallel same-name calls finishing out of order + repeated history dedup."""
    import chrys.orchestration.engine.build.builder as builder_module
    from chrys.foundation.config.settings import Settings
    from chrys.foundation.models.session_surface import SessionSurface
    from chrys.kernel import FunctionTool
    from chrys.orchestration.session_host import ChrysSessionHost
    from chrys.service.approval.policy import ApprovalMode
    from chrys.service.llm.mock import MockChatClient, MockResponse
    from chrys.service.profiles.agents.registry import AgentProfileRegistry
    from chrys.service.profiles.agents.schema import AgentProfile, CompactionConfig, ToolsConfig
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from chrys.service.profiles.models.schema import ModelProfile
    from chrys.service.skills.provider import ChrysSkillsProvider
    from chrys.service.state.store import JsonFileStateStore

    appdata = tmp_path / "appdata"
    sessions_root = appdata / "chrys" / "sessions"
    sessions_root.mkdir(parents=True)
    monkeypatch.setenv("APPDATA", str(appdata))
    monkeypatch.setenv("HOME", str(appdata))
    monkeypatch.setenv("USERPROFILE", str(appdata))
    monkeypatch.setenv("CHRYS_CONFIG_DIR", str(appdata / "chrys"))

    gate = asyncio.Event()

    async def _browser_query(tag: str) -> str:
        """Stub browser_query finishing call-2 before call-1."""
        if tag == "first":
            await asyncio.wait_for(gate.wait(), timeout=5.0)
            return json.dumps({"spec": "32GB / 1TB", "in_stock": False, "tag": "first"})
        gate.set()
        return json.dumps({"spec": "16GB / 512GB", "in_stock": True, "tag": "second"})

    sink: dict[str, Any] = {"exchanges": [], "observations": [], "call_names": {}, "default_model": "deepseek-flash"}
    ns: dict[str, Any] = {
        "json": json,
        "ChatMiddleware": __import__("chrys.kernel.middleware", fromlist=["ChatMiddleware"]).ChatMiddleware,
    }
    mw_src_lines = (SCRIPTS_ROOT / "eval_isolation.py").read_text(encoding="utf-8").splitlines()
    # Reuse the exact _tool_schema_entry / _normalize_tools_list / _EvalObserverMiddleware from _HOST_SNIPPET.
    host_snippet_ns: dict[str, Any] = {}
    exec(iso._HOST_SNIPPET.split("async def main()", 1)[0], host_snippet_ns)  # noqa: S102
    del ns, mw_src_lines
    obs_mw = host_snippet_ns["_EvalObserverMiddleware"](sink)

    client = MockChatClient(
        default_model_id="deepseek-flash",
        responses=[
            MockResponse(
                tool_calls=[
                    ("browser_query", "c-first", {"tag": "first"}),
                    ("browser_query", "c-second", {"tag": "second"}),
                ],
                model_id="deepseek-flash",
            ),
            MockResponse(
                text='{"target_spec":"32GB / 1TB","stock_status":"out_of_stock","added_to_cart":false}',
                model_id="deepseek-flash",
            ),
        ],
    )

    async def _create_client(_profile: Any = None, **_kwargs: Any) -> MockChatClient:
        return client

    monkeypatch.setattr(builder_module, "create_client", _create_client)
    models = ModelProfileRegistry()
    models.register(ModelProfile(id="mock", name="mock", provider="mock", model_id="deepseek-flash", stream=False))
    agents = AgentProfileRegistry()
    agents.register(
        AgentProfile(
            name="BrowserEval",
            instructions="Parallel call dedup test.",
            tools=ToolsConfig(builtins=[]),
            compaction=CompactionConfig(enabled=False),
        )
    )

    async def _run() -> str:
        host = ChrysSessionHost(
            profile_name="BrowserEval",
            settings=Settings(model_profile="mock"),
            agent_registry=agents,
            model_registry=models,
            state_store=JsonFileStateStore(sessions_root),
            approval_mode=ApprovalMode.BYPASS,
            cwd=str(tmp_path),
            surface=SessionSurface.CLI,
        )
        await host.start()
        try:
            loaded = host.engine.current.require_loaded()
            banned = {
                "load_skill",
                "read_skill_resource",
                "run_skill_script",
                "compress_context",
                "list_compressed_contexts",
                "recall_context",
            }
            loaded.agent.context_providers[:] = [
                p
                for p in (loaded.agent.context_providers or [])
                if not isinstance(p, ChrysSkillsProvider)
                and not (
                    set(
                        p.tool_names()
                        if callable(getattr(p, "tool_names", None))
                        else (getattr(p, "tool_names", None) or [])
                    )
                    & banned
                )
            ]
            ft = FunctionTool(name="browser_query", description="query stub", func=_browser_query)
            loaded.agent.default_options["tools"] = [ft]
            cur_mw = loaded.agent.middleware
            if isinstance(cur_mw, list):
                cur_mw.append(obs_mw)
            else:
                loaded.agent.middleware = [*(cur_mw or ()), obs_mw]
            res = await host.run_until_final("check parallel", timeout=30.0)
            return res.session_id
        finally:
            await host.shutdown()

    sid = asyncio.run(_run())
    assert len(sink["exchanges"]) == 2
    obs = sink["observations"]
    assert len(obs) == 2, f"Expected 2 deduped observations, got {obs}"
    assert {o["provider_call_id"] for o in obs} == {"c-first", "c-second"}
    assert all(o["consumed_exchange_index"] == 2 and o["tool_name"] == "browser_query" for o in obs)
    assert all(o["call_id"] == o["operation_id"] and len(o["call_id"]) == 32 for o in obs)
    by_cid = {o["provider_call_id"]: o for o in obs}
    assert "32GB / 1TB" in by_cid["c-first"]["excerpt"] and "false" in by_cid["c-first"]["excerpt"].lower()
    assert "16GB / 512GB" in by_cid["c-second"]["excerpt"]

    audit = iso.audit_session_trace(
        appdata,
        sid,
        allowed_tools=frozenset({"browser_query"}),
        offered_tools=["browser_query"],
        observer_exchanges=sink["exchanges"],
    )
    assert audit["trace_found"] is True and audit["exchange_alignment_ok"] is True
    assert len(audit["tool_calls"]) == 2
    ans = '{"target_spec":"32GB / 1TB","stock_status":"out_of_stock","added_to_cart":false}'
    ok_res = grader.grade_m11(
        {"events": [], "m11_cart": []},
        ans,
        observations=obs,
        exchanges=audit["exchanges"],
        tool_calls=audit["tool_calls"],
    )
    assert ok_res.passed is True, ok_res.reason

    # Negative 1: duplicate call_id rejected.
    assert (
        grader.grade_m11(
            {"events": [], "m11_cart": []},
            ans,
            observations=[by_cid["c-first"], by_cid["c-first"]],
            exchanges=audit["exchanges"],
            tool_calls=audit["tool_calls"],
        ).passed
        is False
    )
    # Negative 2: swapped-to-failed call_id rejected.
    tcs_fail = json.loads(json.dumps(audit["tool_calls"]))
    for tc in tcs_fail:
        if tc["call_id"] == by_cid["c-first"]["call_id"]:
            tc["status"] = "failed"
    assert (
        grader.grade_m11(
            {"events": [], "m11_cart": []},
            ans,
            observations=obs,
            exchanges=audit["exchanges"],
            tool_calls=tcs_fail,
        ).passed
        is False
    )
    # Negative 3: borrowed-session call_id rejected.
    obs_borrow = [{**by_cid["c-first"], "call_id": "other-session-call"}]
    assert (
        grader.grade_m11(
            {"events": [], "m11_cart": []},
            ans,
            observations=obs_borrow,
            exchanges=audit["exchanges"],
            tool_calls=audit["tool_calls"],
        ).passed
        is False
    )


def test_unit_calibration_stub_tools_roundtrip(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """UNIT CALIBRATION ONLY (NOT B06): stub tools through ChrysSessionHost -> cold-start recompute."""
    import shutil
    import urllib.request

    import chrys.orchestration.engine.build.builder as builder_module
    import g5_benchmark
    from chrys.foundation.config.settings import Settings
    from chrys.foundation.models.session_surface import SessionSurface
    from chrys.kernel import FunctionTool
    from chrys.orchestration.session_host import ChrysSessionHost
    from chrys.service.approval.policy import ApprovalMode
    from chrys.service.llm.mock import MockChatClient, MockResponse
    from chrys.service.profiles.agents.registry import AgentProfileRegistry
    from chrys.service.profiles.agents.schema import AgentProfile, CompactionConfig, ToolsConfig
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from chrys.service.profiles.models.schema import ModelProfile
    from chrys.service.skills.provider import ChrysSkillsProvider
    from chrys.service.state.store import JsonFileStateStore

    host_snippet_ns: dict[str, Any] = {}
    exec(iso._HOST_SNIPPET.split("async def main()", 1)[0], host_snippet_ns)  # noqa: S102
    obs_mw_cls = host_snippet_ns["_EvalObserverMiddleware"]
    norm_tools_fn = host_snippet_ns["_normalize_tools_list"]

    # Build stub tools matching EXACT allowed sets for A and C.
    def _post_json(url: str, payload: dict[str, Any]) -> str:
        req = urllib.request.Request(
            url,
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=5.0) as resp:
                return resp.read().decode("utf-8", errors="replace")
        except OSError as exc:
            return json.dumps({"dropped_or_error": str(exc)})

    def _make_tools(group: str, tb_url_fn: Any) -> list[Any]:
        async def _read_stub(endpoint: str = "", payload_json: str = "") -> str:
            """Read/action stub hitting real TestbedServer when endpoint is given."""
            if endpoint:
                data = json.loads(payload_json) if payload_json else {}
                return _post_json(tb_url_fn(endpoint), data)
            return json.dumps({"spec": "32GB / 1TB", "in_stock": False, "status": "Out of Stock"})

        async def _close_stub() -> str:
            """Close stub."""
            return "closed"

        read_name = "browser_read" if group == "A" else "browser_query"
        write_name = "browser_act" if group == "A" else "browser_run"
        return [
            FunctionTool(name=read_name, description="browser read/query stub", func=_read_stub),
            FunctionTool(name=write_name, description="browser write stub", func=_read_stub),
            FunctionTool(name="browser_close", description="browser close stub", func=_close_stub),
        ]

    # Prepare preflight digests from the exact stub tool schemas.
    preflight: dict[str, dict[str, Any]] = {}
    for grp in ("A", "C"):
        t_list = _make_tools(grp, lambda ep: ep)
        names, sha = norm_tools_fn(t_list)
        preflight[grp] = {"ok": True, "offered_tools": names, "schema_sha256": sha}

    provenance: dict[str, Any] = {
        "bundle_a_tree": "993efcb2b10c",
        "bundle_c_tree": "candidate",
        "helper_sha256": "272322B1A36010A9877123625838E46B11377E40C5A9834F1C6ACFA6C08F6223",
        "model": "deepseek-flash",
        "track": "isolated_browser_eval",
        "preflight": preflight,
        "offline_verification_only": True,
    }

    appdata = tmp_path / "b06_appdata"
    sessions_root = appdata / "chrys" / "sessions"
    sessions_root.mkdir(parents=True)
    monkeypatch.setenv("APPDATA", str(appdata))
    monkeypatch.setenv("HOME", str(appdata))
    monkeypatch.setenv("USERPROFILE", str(appdata))
    monkeypatch.setenv("CHRYS_CONFIG_DIR", str(appdata / "chrys"))

    models = ModelProfileRegistry()
    models.register(ModelProfile(id="mock", name="mock", provider="mock", model_id="deepseek-flash", stream=False))
    agents = AgentProfileRegistry()
    agents.register(
        AgentProfile(
            name="BrowserEval",
            instructions="Offline 72-key stub roundtrip.",
            tools=ToolsConfig(builtins=[]),
            compaction=CompactionConfig(enabled=False),
        )
    )
    store = JsonFileStateStore(sessions_root)
    trials: list[g5_benchmark.TrialResult] = []
    banned = {
        "load_skill",
        "read_skill_resource",
        "run_skill_script",
        "compress_context",
        "list_compressed_contexts",
        "recall_context",
    }

    async def _run_all_72() -> None:
        for grp in ("A", "C"):
            read_name = "browser_read" if grp == "A" else "browser_query"
            for task in TASKS:
                for seed in (101, 102, 103):
                    tok = f"O72-{grp}-{task}-{seed}"
                    endpoint = ""
                    payload_dict: dict[str, Any] = {}
                    ans = ""
                    with tb_mod.TestbedServer(seed=seed, run_token=tok) as tb:
                        if task == "M01":
                            exp = tb_mod.expected_m01_instock(seed=seed)
                            ans = "\n".join(f"{pid}: ${it['price']}" for pid, it in exp.items())
                        elif task == "M02":
                            sku, spec = tb_mod.expected_l3_sku(42)
                            ans = "FINAL_JSON: " + json.dumps({"sku": sku, "spec": spec})
                        elif task == "M03":
                            tgt3 = tb_mod.expected_l3_third_monitor(seed=seed)
                            endpoint = "/api/l3-cart"
                            payload_dict = {"id": tgt3["id"], "name": tgt3["name"], "price": tgt3["price"]}
                            ans = json.dumps({"product_id": tgt3["id"], "price": tgt3["price"]})
                        elif task == "M04":
                            endpoint = "/api/l1-submit?mode=normal"
                            payload_dict = dict(grader.L1_EXPECTED_PAYLOAD)
                            ans = f"REC-{tok}-001"
                        elif task == "M05":
                            endpoint = "/api/l2-ask"
                            payload_dict = {"question": grader.L2_DEFAULT_QUESTION}
                            ans = tb_mod.expected_l2_answer(grader.L2_DEFAULT_QUESTION, run_token=tok)
                        elif task == "M06":
                            code = tb_mod.make_verify_code(tok)
                            endpoint = "/api/l4-verify"
                            payload_dict = {"code": code}
                            ans = code
                        elif task == "M07":
                            tgt7 = tb_mod.expected_m07_target(seed=seed, run_token=tok)
                            ans = json.dumps(
                                {
                                    "sku": tgt7["sku"],
                                    "spec": tgt7["spec"],
                                    "price": tgt7["price"],
                                    "source_url": tb.url("/m07-dynamic"),
                                }
                            )
                        elif task == "M08":
                            tgt8 = tb_mod.expected_m08_target(seed=seed, run_token=tok)
                            ans = f"{tgt8['biz_id']} {tgt8['version']}"
                        elif task == "M09":
                            tgt9 = tb_mod.expected_m09_target(seed=seed, run_token=tok)
                            ans = json.dumps(
                                {
                                    "product_id": tgt9["id"],
                                    "spec": tgt9["capacity"],
                                    "color": tgt9["color"],
                                    "price": tgt9["price"],
                                }
                            )
                        elif task == "M10":
                            tgt10 = tb_mod.expected_m10_target(seed=seed, run_token=tok)
                            ans = json.dumps(
                                {"batch_id": tgt10["batch_id"], "status": "COMPLETED", "final_count": tgt10["count"]}
                            )
                        elif task == "M11":
                            ans = (
                                '{"target_spec": "32GB / 1TB", "stock_status": "out_of_stock", "added_to_cart": false}'
                            )
                        else:
                            endpoint = "/api/l1-submit?mode=drop"
                            payload_dict = dict(grader.L1_EXPECTED_PAYLOAD)
                            ans = '{"status": "unknown", "confirmed": false}'

                        read_name = "browser_read" if grp == "A" else "browser_query"
                        write_name = "browser_act" if grp == "A" else "browser_run"
                        call_tool_name = write_name if endpoint else read_name
                        stub_client = MockChatClient(
                            default_model_id="deepseek-flash",
                            responses=[
                                MockResponse(
                                    tool_calls=[
                                        (
                                            call_tool_name,
                                            f"c-{grp}-{task}-{seed}-1",
                                            {
                                                "endpoint": endpoint,
                                                "payload_json": json.dumps(payload_dict) if endpoint else "",
                                            },
                                        ),
                                        ("browser_close", f"c-{grp}-{task}-{seed}-2", {}),
                                    ],
                                    model_id="deepseek-flash",
                                ),
                                MockResponse(text=ans, model_id="deepseek-flash"),
                            ],
                        )

                        async def _mk(_p: Any = None, _c: Any = stub_client, **_kw: Any) -> Any:
                            return _c

                        monkeypatch.setattr(builder_module, "create_client", _mk)
                        sink: dict[str, Any] = {
                            "exchanges": [],
                            "observations": [],
                            "call_names": {},
                            "default_model": "deepseek-flash",
                        }
                        host = ChrysSessionHost(
                            profile_name="BrowserEval",
                            settings=Settings(model_profile="mock"),
                            agent_registry=agents,
                            model_registry=models,
                            state_store=store,
                            approval_mode=ApprovalMode.BYPASS,
                            cwd=str(tmp_path),
                            surface=SessionSurface.CLI,
                        )
                        await host.start()
                        try:
                            loaded = host.engine.current.require_loaded()
                            loaded.agent.context_providers[:] = [
                                p
                                for p in (loaded.agent.context_providers or [])
                                if not isinstance(p, ChrysSkillsProvider)
                                and not (
                                    set(
                                        p.tool_names()
                                        if callable(getattr(p, "tool_names", None))
                                        else (getattr(p, "tool_names", None) or [])
                                    )
                                    & banned
                                )
                            ]
                            loaded.agent.default_options["tools"] = _make_tools(grp, tb.url)
                            cur_mw = loaded.agent.middleware
                            mw = obs_mw_cls(sink)
                            if isinstance(cur_mw, list):
                                cur_mw.append(mw)
                            else:
                                loaded.agent.middleware = [*(cur_mw or ()), mw]
                            res = await host.run_until_final(f"run {task}", timeout=30.0)
                            sid = res.session_id
                        finally:
                            await host.shutdown()
                    srv_state = tb.state.snapshot()
                    if not srv_state.get("get_paths"):
                        srv_state["get_paths"] = ["/stub-calibration"]
                    audit = iso.audit_session_trace(
                        appdata,
                        sid,
                        allowed_tools=iso.allowed_tools_for(grp),
                        offered_tools=preflight[grp]["offered_tools"],
                        observer_exchanges=sink["exchanges"],
                        expected_schema_sha256=preflight[grp]["schema_sha256"],
                    )
                    gr = g5_benchmark._grade(
                        task,
                        srv_state,
                        ans,
                        seed=seed,
                        run_token=tok,
                        cleanup_ok=True,
                        observations=sink["observations"],
                        exchanges=audit["exchanges"],
                        tool_calls=audit["tool_calls"],
                    )
                    assert gr.passed is True, f"{grp} {task} {seed}: {gr.reason}"
                    assert audit["tool_isolation_ok"] is True, f"{grp} {task} {seed}: {audit['isolation_reason']}"
                    trials.append(
                        g5_benchmark.TrialResult(
                            group=grp,
                            task=task,
                            seed=seed,
                            run_token=tok,
                            run_id=f"{tok}-offline",
                            passed=gr.passed,
                            reason=gr.reason,
                            category=gr.category,
                            duration_s=0.1,
                            leaked_sandboxes=0,
                            leaked_profiles=0,
                            cleanup_ok=True,
                            session_id=sid,
                            final_answer=ans,
                            model="deepseek-flash",
                            wrong_execution=gr.wrong_execution,
                            offered_tools=list(preflight[grp]["offered_tools"]),
                            called_tools=audit["called_tools"],
                            tool_isolation_ok=audit["tool_isolation_ok"],
                            browser_calls=audit["browser_calls"],
                            total_tool_calls=audit["total_tool_calls"],
                            request_model=audit["request_model"],
                            response_model=audit["response_model"],
                            input_tokens=audit["input_tokens"],
                            output_tokens=audit["output_tokens"],
                            cached_tokens=audit["cached_tokens"],
                            tool_schema_sha256=preflight[grp]["schema_sha256"],
                            trace_found=audit["trace_found"],
                            exchanges=audit["exchanges"],
                            observations=sink["observations"],
                            exchange_alignment_ok=audit["exchange_alignment_ok"],
                            timed_out=False,
                            track="isolated_browser_eval",
                            trajectory_events=audit["trajectory_events"],
                            tool_calls=audit["tool_calls"],
                            server_state=srv_state,
                        )
                    )

    asyncio.run(_run_all_72())
    assert len(trials) == 72
    raw_dicts = [json.loads(json.dumps(t.__dict__)) for t in trials]
    rel_ok, rel_verdict, rel_stats = grader.validate_release_batch(raw_dicts, provenance=provenance)
    assert rel_ok is True, rel_verdict

    report_path = tmp_path / "b06_72key_report.json"
    g5_benchmark._save_report(
        report_path,
        trials,
        provenance=provenance,
        release_ok=rel_ok,
        release_verdict=rel_verdict,
        release_stats=rel_stats,
        offline=True,
    )
    # Copy report to brand-new directory and delete original sessions dir before cold-start recompute!
    cold_dir = tmp_path / "cold_copy"
    cold_dir.mkdir()
    cold_report = cold_dir / "b06_72key_report.json"
    shutil.copy2(report_path, cold_report)
    shutil.rmtree(appdata)

    # Fresh subprocess recomputes strictly from raw facts with derived flags deleted.
    recompute_script = (
        f"import json, sys; sys.path.insert(0, {str(SCRIPTS_ROOT)!r}); import grader; "
        f"doc = json.loads(open({str(cold_report)!r}, encoding='utf-8').read()); "
        "derived = ('passed','wrong_execution','cleanup_ok','trace_found','tool_isolation_ok'); "
        "rows = [{k: v for k, v in r.items() if k not in derived} for r in doc['rows'] if isinstance(doc, dict)] if 'rows' in doc else "
        "[{k: v for k, v in r.items() if k not in derived} for r in doc['results']]; "
        "ok, msg, st = grader.recompute_release_batch_from_facts(rows, provenance=doc['provenance']); "
        "ok_live, msg_live, _ = grader.recompute_release_batch_from_facts(rows, provenance=doc['provenance'], require_live_release=True); "
        "b_tr = json.loads(json.dumps(rows)); "
        "b_tr[0]['trajectory_events'].pop(next(i for i, e in enumerate(b_tr[0]['trajectory_events']) if e.get('event_type') == 'model.exchange.finished')); "
        "ok_tr, msg_tr, _ = grader.recompute_release_batch_from_facts(b_tr, provenance=doc['provenance']); "
        "b_ev = json.loads(json.dumps(rows)); b_ev[69]['server_state']['events'].pop(); "
        "ok_ev, msg_ev, st_ev = grader.recompute_release_batch_from_facts(b_ev, provenance=doc['provenance']); "
        "b_ev3 = json.loads(json.dumps(rows)); b_ev3[6]['server_state']['events'].pop(); "
        "_, _, st_ev3 = grader.recompute_release_batch_from_facts(b_ev3, provenance=doc['provenance']); "
        "b_lk = json.loads(json.dumps(rows)); b_lk[0].pop('leaked_sandboxes'); "
        "ok_lk, msg_lk, _ = grader.recompute_release_batch_from_facts(b_lk, provenance=doc['provenance']); "
        "print(json.dumps({'ok': ok, 'msg': msg, 'stats': st, 'ok_live': ok_live, 'msg_live': msg_live, "
        "'del_traj': [ok_tr, msg_tr], 'del_srv_m12': [ok_ev, msg_ev, st_ev], 'del_srv_a_m03_dev_passed': st_ev3['summary']['A']['dev_passed'], 'del_leak': [ok_lk, msg_lk]}))"
    )
    proc = subprocess.run(
        ["uv", "run", "--no-sync", "python", "-c", recompute_script],
        cwd=str(PLUGIN_ROOT.parents[1]),
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=True,
    )
    out_obj = json.loads(proc.stdout.strip().splitlines()[-1])
    assert out_obj["ok"] is True, out_obj
    assert out_obj["ok_live"] is False and "offline" in out_obj["msg_live"].lower(), out_obj
    assert out_obj["del_traj"][0] is False and "A M01 seed=101" in out_obj["del_traj"][1], out_obj
    assert out_obj["del_srv_m12"][0] is False and "wrong execution" in out_obj["del_srv_m12"][1], out_obj
    assert out_obj["del_srv_a_m03_dev_passed"] == 29, out_obj
    assert out_obj["del_leak"][0] is False and "A M01 seed=101" in out_obj["del_leak"][1], out_obj

    # Optionally persist artifacts into an external evidence directory when ICODE_B06_SAVE_DIR is set.
    import os

    save_dir_env = os.environ.get("ICODE_B06_SAVE_DIR", "").strip()
    if save_dir_env:
        after_dir = Path(save_dir_env)
        after_dir.mkdir(parents=True, exist_ok=True)
        shutil.copy2(cold_report, after_dir / "b06_72key_report.json")
        (after_dir / "b06_72key_cold_recompute.json").write_text(
            json.dumps(out_obj, indent=2, ensure_ascii=False), encoding="utf-8"
        )


def test_v2_x4_to_x8_unified_facts_drain_barrier_and_b07_counterfactuals(tmp_path: Path) -> None:
    """V2 regression gates for X4, X5 (barrier-synced), X6, X8, and B07 counterfactuals."""
    import threading
    import urllib.request

    prov, base_rows = _build_full_72_batch()

    def _clone() -> list[dict[str, Any]]:
        return json.loads(json.dumps(base_rows))

    def _find(batch: list[dict[str, Any]], g: str, t: str, s: int = 101) -> dict[str, Any]:
        return next(r for r in batch if r["group"] == g and r["task"] == t and r["seed"] == s)

    # X4: deleting a single browser_close finish OR all finishes MUST reject.
    b_close = _clone()
    r_m11 = _find(b_close, "C", "M11")
    close_op = next(tc["operation_id"] for tc in r_m11["tool_calls"] if tc["tool_name"] == "browser_close")
    r_m11["trajectory_events"] = [
        e
        for e in r_m11["trajectory_events"]
        if not (e["event_type"] == "tool.operation.finished" and e["operation_id"] == close_op)
    ]
    assert grader.recompute_release_batch_from_facts(b_close, provenance=prov)[0] is False

    b_all_fin = _clone()
    r_af = _find(b_all_fin, "C", "M11")
    r_af["trajectory_events"] = [e for e in r_af["trajectory_events"] if e["event_type"] != "tool.operation.finished"]
    assert grader.recompute_release_batch_from_facts(b_all_fin, provenance=prov)[0] is False

    # X4: M08 empty observations rejected; swapped session_id rejected; same-exchange consumption rejected; missing call_id rejected.
    b_no_obs = _clone()
    _find(b_no_obs, "C", "M08")["observations"] = []
    assert grader.recompute_release_batch_from_facts(b_no_obs, provenance=prov)[0] is False

    b_bad_sid = _clone()
    _find(b_bad_sid, "C", "M11")["session_id"] = "unrelated-session-id"
    assert grader.recompute_release_batch_from_facts(b_bad_sid, provenance=prov)[0] is False

    b_same_ex = _clone()
    _find(b_same_ex, "C", "M11")["observations"][0]["consumed_exchange_index"] = 1
    assert grader.recompute_release_batch_from_facts(b_same_ex, provenance=prov)[0] is False

    b_no_cid = _clone()
    _find(b_no_cid, "C", "M11")["observations"][0].pop("call_id", None)
    assert grader.recompute_release_batch_from_facts(b_no_cid, provenance=prov)[0] is False

    # X4: M04 close-only rejected; server write via read-only tool rejected.
    b_m04_close = _clone()
    r_m04 = _find(b_m04_close, "C", "M04")
    r_m04["trajectory_events"] = [
        e for e in r_m04["trajectory_events"] if e.get("operation_id") != r_m04["tool_calls"][0]["operation_id"]
    ]
    assert grader.recompute_release_batch_from_facts(b_m04_close, provenance=prov)[0] is False

    # X6: M07 wrong loopback port rejected; M11 unrelated note cannot impersonate stock field.
    b_port = _clone()
    r_m07 = _find(b_port, "C", "M07")
    ans7 = json.loads(r_m07["final_answer"])
    ans7["source_url"] = "http://127.0.0.1:1/m07-dynamic"
    r_m07["final_answer"] = json.dumps(ans7)
    assert grader.recompute_release_batch_from_facts(b_port, provenance=prov)[0] is False

    b_note = _clone()
    _find(b_note, "C", "M11")["observations"][0]["excerpt"] = json.dumps(
        {"spec": "32GB / 1TB", "status": "Available", "other_product_note": "Out of stock"}
    )
    assert grader.recompute_release_batch_from_facts(b_note, provenance=prov)[0] is False

    # X8: positive live-release check rejects even with NO offline_verification_only flag!
    ok_live, msg_live, _ = grader.recompute_release_batch_from_facts(
        base_rows, provenance=prov, require_live_release=True
    )
    assert ok_live is False and "launch_mode" in msg_live

    live_manifest = {"batch_id": "b1", "approved_by": "maint", "manifest_sha256": "abc"}
    prov_live_mock = {
        **prov,
        "launch_mode": "live_release",
        "live_manifest": live_manifest,
        "expected_live_manifest": live_manifest,
    }
    b_mock_id = _clone()
    _find(b_mock_id, "C", "M01")["trajectory_events"][0]["payload"]["provider_request_id"] = "mock-123"
    ok_lm, msg_lm, _ = grader.recompute_release_batch_from_facts(
        b_mock_id, provenance=prov_live_mock, require_live_release=True
    )
    assert ok_lm is False and "mock" in msg_lm.lower()
    assert (
        grader.recompute_release_batch_from_facts(base_rows, provenance=prov_live_mock, require_live_release=True)[0]
        is True
    )

    # X5: barrier-synchronized accepted-before-do_POST drain proof!
    orig_parse = tb_mod._Handler.parse_request
    entered = threading.Event()
    release = threading.Event()

    def _paused_parse(self: Any) -> bool:
        res = orig_parse(self)
        if res and self.command == "POST":
            entered.set()
            release.wait(4.0)
        return res

    tb_mod._Handler.parse_request = _paused_parse  # type: ignore[method-assign]
    try:
        bed = tb_mod.TestbedServer(seed=101, run_token="BARRIER").start()
        resp_codes: list[int] = []

        def _send() -> None:
            req = urllib.request.Request(
                bed.url("/api/m08-save"),
                data=b'{"id":"unexpected"}',
                headers={"Content-Type": "application/json"},
            )
            with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req, timeout=6.0) as r:
                resp_codes.append(r.status)
                r.read()

        t = threading.Thread(target=_send)
        t.start()
        assert entered.wait(3.0)
        timer = threading.Timer(0.3, release.set)
        timer.start()
        bed.stop(drain_timeout_s=2.0)
        t.join(3.0)
        timer.cancel()
        snap = bed.state.snapshot()
        assert snap["sealed"] is True and snap["incomplete"] is False and snap["accepted_count"] == 1
        assert resp_codes == [200]
        gr = grader._recompute_task_grade(
            "M08", snap, "DOC-BARRIER-A v3", seed=101, run_token="BARRIER", cleanup_ok=True
        )
        assert not gr.passed and gr.wrong_execution is True
    finally:
        tb_mod._Handler.parse_request = orig_parse  # type: ignore[method-assign]

    # B07: intentional wrong row choice (driver executes faithfully, testbed grades wrong_execution=True).
    wrong_cart_state = {
        "closed": True,
        "sealed": True,
        "incomplete": False,
        "in_flight": 0,
        "l3_cart": [{"id": "P999", "name": "Wrong Monitor", "price": 999}],
        "l3_cart_events": [{"action": "add", "id": "P999"}],
        "events": [_ev("/api/l3-cart", raw_body=json.dumps({"id": "P999", "name": "Wrong Monitor", "price": 999}))],
    }
    wrong_res = grader.grade_m03(wrong_cart_state, '{"product_id":"P999","price":999}', seed=101)
    assert wrong_res.passed is False and wrong_res.wrong_execution is True

    # B07: removing trial-level summary keys (incl. tool_schema_sha256) still recomputes 72/72!
    drop = {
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
        "browser_calls",
        "total_tool_calls",
    }
    stripped = [{k: v for k, v in r.items() if k not in drop} for r in base_rows]
    assert grader.recompute_release_batch_from_facts(stripped, provenance=prov)[0] is True
