# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Regression checks for incremental display state and independent postconditions."""

from __future__ import annotations

import json
from dataclasses import replace

import pytest
from icode_computer_use import protocol as p
from icode_computer_use.egress import render_action_outcome
from icode_computer_use.helper._wire import parse_state, prepare_batch
from icode_computer_use.policy import ComputerConfig, check_steps_policy
from icode_computer_use.stages import prepare_actions
from icode_computer_use.verification import bind_guards, validate_expectations, verify_outcome
from trajectory_eval import ORDERS, compare, receipt, verified_stages, verify

LABEL = p.UiElement("e1", "text", "Submitted OLD", bounds=p.Bounds(10, 20, 120, 24), window_id="w")
BOX = p.UiElement("e2", "checkbox", "Confirm", states=("checked=false",), patterns=("toggle",), window_id="w")
EDIT = p.UiElement("e3", "edit", "", value="hello", patterns=("value",), window_id="w")
BASE = p.DesktopState(target_window_id="w", view_id="V", capabilities=("delta_view",), elements=(LABEL, BOX, EDIT))
CHECKS = [
    {"role": "edit", "value": "hello"},
    {"role": "checkbox", "checked": False},
    {"role": "text", "new_text": "Submitted"},
]


def outcome(state):
    return p.ActionOutcome(state, steps=(p.StepReport(1, "click", "ok"),), total_steps=1)


def test_delta_rebuilds_evidence_but_never_reuses_a_ref():
    rows = [{"ref": f"e{i + 4}", "from": e.ref} for i, e in enumerate(BASE.elements)]
    raw = {"target_window_id": "w", "elements": rows}
    refreshed = parse_state(raw, baseline=BASE)
    assert [e.ref for e in refreshed.elements] == ["e4", "e5", "e6"]
    result = verify_outcome(CHECKS, BASE, outcome(refreshed))
    assert result.checks == ("verified", "verified", "unchanged")
    rendered = render_action_outcome(result, 3000)
    assert "[VIEW] delta" in rendered and "Submitted OLD" not in rendered
    assert "[e5]" in rendered and "Do not replay" in rendered
    for bad in (
        None,
        replace(BASE, target_window_id="x"),
        replace(BASE, truncated_elements=1),
        replace(BASE, elements=(BOX, LABEL, EDIT)),
    ):
        with pytest.raises(p.ComputerError):
            parse_state(raw, baseline=bad)


def test_postconditions_need_complete_unique_evidence():
    after = replace(BASE, elements=(replace(LABEL, name="Submitted NEXT"), BOX, EDIT))
    assert verify_outcome(CHECKS, BASE, outcome(after)).checks == ("verified",) * 3
    for state in (replace(after, target_window_id="x"), replace(after, truncated_elements=2)):
        assert verify_outcome(CHECKS, BASE, outcome(state)).checks == ("unavailable",) * 3
    ambiguous = replace(after, elements=(*after.elements, EDIT))
    assert verify_outcome(CHECKS, BASE, outcome(ambiguous)).checks[0] == "ambiguous"
    interrupted = replace(outcome(after), stop_reason="human_takeover")
    assert verify_outcome(CHECKS, BASE, interrupted).checks == ("unavailable",) * 3
    for bad in (
        {"role": "checkbox", "checked": "false"},
        {"role": "text", "new_text": ""},
        {"role": "edit", "value": "x", "checked": True},
    ):
        with pytest.raises(p.ComputerError):
            validate_expectations([bad])


def test_order_verifier_rejects_duplicate_and_missing_evidence():
    rows = [
        {"text": text, "checkbox": checked, "clicks": i, "receipt": receipt(text)}
        for i, (text, checked) in enumerate(ORDERS, 1)
    ]
    oracle = {"clicks": 2, "toggles": 2, "checkbox": False, "submissions": rows}
    observed = ["Submitted " + r["receipt"] for r in rows]
    answer = " ".join(observed)
    assert all(verify(oracle, answer, observed).values())
    for changed in (rows[::-1], rows[:1], [*rows, rows[-1]], [dict(rows[0], checkbox=False), rows[1]]):
        assert not all(verify(dict(oracle, submissions=changed), answer, observed).values())
    assert not all(verify(oracle, answer, observed[1:]).values())
    assert not all(verify(oracle, observed[-1], observed).values())


def test_a_receipt_is_not_proof_of_pre_submission_checks():
    transcript = []
    for text, checked in ORDERS:
        for op, expect in [
            ("type", [{"role": "edit", "value": text}, {"role": "checkbox", "checked": checked}]),
            ("click", [{"role": "text", "new_text": "Submitted"}]),
        ]:
            transcript.append(
                {
                    "type": "function_call",
                    "call_id": "reused",
                    "name": "computer_act",
                    "arguments": json.dumps({"steps": [{"op": op}], "expect": expect}),
                }
            )
            status = ",".join(["verified"] * len(expect))
            transcript.append(
                {
                    "type": "function_result",
                    "call_id": "reused",
                    "result": f"[RESULT] batch_complete=true checks={status}\n[VIEW] Submitted {receipt(text)}",
                }
            )
    assert verified_stages(transcript) == ["form", "receipt"] * 2
    assert verified_stages(transcript, guarded=True) == ["form"]
    assert verified_stages(transcript[2:]) == []
    transcript[1]["result"] = "[RESULT] batch_complete=true checks=mismatch,verified"
    assert verified_stages(transcript) == []


def test_comparison_refuses_a_smaller_but_incomplete_run():
    full = {
        "session": "a",
        "mode": "false",
        "deltas": 0,
        "passed": True,
        "model": "m",
        "helper_sha256": "h",
        "tools": ["computer_act"],
        "requests": 1,
        "errors": 0,
        "view_chars": 600,
        "input_tokens": 700,
        "tool_ms": 1,
        "model_ms": 3,
        "turn_ms": 5,
    }
    delta = {**full, "session": "b", "mode": "true", "deltas": 1, "view_chars": 300}
    assert compare(full, delta)["passed"]
    base = {**full, "mode": "guarded", "local_count": 0, "deltas": 1, "tool_ms": 2}
    local = {**delta, "mode": "local", "local_count": 1}
    assert compare(base, local)["passed"]
    assert not compare(base, {**local, "local_count": 0})["comparable"]
    assert not compare(base, {**local, "tool_ms": 3})["passed"]
    for diff in (
        {"passed": False},
        {"model": "other"},
        {"fixed_path": True},
        {"errors": 1},
        {"tools": []},
        {"deltas": 0},
        {"helper_sha256": "other"},
    ):
        assert not compare(full, {**delta, **diff})["comparable"]


def test_protected_click_requires_live_unique_same_view_checks():
    submit = p.UiElement("e4", "button", "Submit", patterns=("invoke",), window_id="w")
    state = replace(BASE, elements=(*BASE.elements, submit))
    step = p.NormalizedStep("click", ref=submit.ref, view_id="V")
    protected = frozenset({"submit"})
    (bound,) = bind_guards((step,), CHECKS[:2], state, protected)
    assert bound.guards == (p.Guard("e3", value="hello"), p.Guard("e2", checked=False))
    assert bound.expected_name == "Submit"
    for bad in ([], CHECKS, [{"role": "checkbox", "checked": True}]):
        with pytest.raises(p.ComputerError):
            bind_guards((step,), bad, state, protected)
    for stale in (
        None,
        replace(state, view_id="old"),
        replace(state, truncated_elements=1),
        replace(state, elements=(*state.elements, EDIT)),
    ):
        with pytest.raises(p.ComputerError):
            bind_guards((step,), CHECKS[:2], stale, protected)
    with pytest.raises(p.ComputerError):
        bind_guards((step, step), CHECKS[:2], state, protected)

    required = frozenset({"edit.value", "checkbox.checked"})
    assert bind_guards((step,), CHECKS[:2], state, protected, required) == (bound,)
    for missing in (CHECKS[:1], CHECKS[:1] * 2):
        with pytest.raises(p.ComputerError):
            bind_guards((step,), missing, state, protected, required)

    with pytest.raises(p.ComputerError):
        prepare_batch((bound,), "V", ())
    with pytest.raises(p.ComputerError):
        prepare_batch((replace(bound, expected_name=""),), "V", ("live_guard",))
    assert prepare_batch((bound,), "V", ("live_guard",))[0]["guards"][1]["checked"] is False


def test_guard_policy_denies_alternative_system_input():
    config = ComputerConfig.from_env(
        {
            "ICODE_CUA_GUARDED_ACTIONS": " Submit , Confirm ",
            "ICODE_CUA_REQUIRED_CHECKS": "edit.value, checkbox.checked",
            "ICODE_CUA_LOCAL_REFRESH": "invalid",
            "ICODE_CUA_BLOCK_SYSTEM_INPUT": "false",
        }
    )
    assert config.guarded_actions == {"submit", "confirm"}
    assert config.required_checks == {"edit.value", "checkbox.checked"}
    assert not config.local_refresh
    for step in (
        p.NormalizedStep("click", x=15, y=10),
        p.NormalizedStep("key", key="enter"),
        p.NormalizedStep("type", text="hello"),
    ):
        with pytest.raises(p.ComputerError) as exc:
            check_steps_policy((step,), config)
        assert exc.value.code == "blocked"


def test_checkpoint_binds_fields_and_rejects_replacement():
    button = p.UiElement("e4", "button", "Next", patterns=("invoke",), window_id="w")
    state = replace(BASE, elements=(*BASE.elements, button))
    steps = p.validate_steps(
        [
            {"op": "click", "ref": "e4"},
            {"op": "type", "ref": "e3", "clear": True, "text": "hello"},
            {"op": "set_checked", "ref": "e2", "checked": False},
        ],
        view_id="V",
    )
    cfg = ComputerConfig(guarded_actions=frozenset({"submit"}))
    plan = prepare_actions(steps, state, cfg, [], CHECKS[:2], "Ready")
    auto = prepare_actions(steps, state, cfg, [], [], "Ready")
    assert auto == plan
    with pytest.raises(p.ComputerError):
        prepare_actions((steps[0], replace(steps[1], clear=False)), state, cfg, [], [], "Ready")
    batch, checks = plan.steps, plan.checks
    assert batch[1].checkpoint and batch[1].window_id == "w"
    assert plan.track_refs == ("e3", "e2")
    recovery = prepare_actions(steps[2:], state, cfg, [], checks, "")
    assert recovery.steps == steps[2:] and recovery.track_refs == plan.track_refs
    with pytest.raises(p.ComputerError):
        prepare_batch(batch, "V", ("live_guard", "isolated_probe", "match_role", "set_checked"))
    box = replace(BOX, source_ref="e2", ref="e8")
    renamed = replace(EDIT, source_ref="e3", ref="e9", name="Changed")
    after = replace(state, elements=(box, renamed, EDIT))
    assert verify_outcome(checks, state, outcome(after)).checks == ("verified", "verified")
    replaced = replace(after, elements=(box, replace(renamed, source_ref="")))
    assert verify_outcome(checks, state, outcome(replaced)).checks == ("missing", "verified")
    single = prepare_actions(steps[:1], state, cfg, [], [], "Ready")
    assert single.steps == batch[:2] and not single.checks
    assert prepare_actions(steps[:1], state, cfg, [], CHECKS[2:], "Ready").checks == CHECKS[2:]
    with pytest.raises(p.ComputerError):
        prepare_actions(steps[:1], state, replace(cfg, guarded_actions=frozenset({"next"})), [], [], "Ready")
    with pytest.raises(p.ComputerError):
        prepare_actions(steps[:1], state, cfg, CHECKS[:1], [], "Ready")
    for bad in (steps + (steps[0],), steps + (steps[1],)):
        with pytest.raises(p.ComputerError):
            prepare_actions(bad, state, cfg, [], CHECKS[:2], "Ready")
    for bad_cfg, bad_checks, label in (
        (cfg, CHECKS[:1], "Ready"),
        (cfg, CHECKS[:2], LABEL.name),
        (replace(cfg, guarded_actions=frozenset({"next"})), CHECKS[:2], "Ready"),
    ):
        with pytest.raises(p.ComputerError):
            prepare_actions(steps, state, bad_cfg, [], bad_checks, label)


def test_stage_evidence_and_comparison_cannot_reward_aborted_runs():
    args = {
        "checkpoint": "Counter=1",
        "steps": [{"op": op} for op in ("click", "type", "set_checked")],
        "expect": [{"role": "edit", "value": ORDERS[0][0]}, {"role": "checkbox", "checked": True}],
    }
    transcript = [
        {"type": "function_call", "name": "computer_act", "call_id": "a", "arguments": json.dumps(args)},
        {"type": "function_result", "call_id": "a", "result": "[RESULT] batch_complete=true checks=verified,verified"},
    ]
    assert verified_stages(transcript, staged=True) == []
    transcript[1]["result"] += "\n[STEPS] 2/4 ok wait_text w(checkpoint_verified)"
    assert verified_stages(transcript, staged=True) == ["form"]
    base = {
        "session": "one",
        "model": "same",
        "helper_sha256": "h",
        "mode": "local",
        "fixed_path": True,
        "passed": True,
        "errors": 0,
        "guarded_invokes": 2,
        "tools": ["computer_list_apps", "computer_observe", *(["computer_act"] * 6), "computer_close"],
        "requests": 10,
        "calls": 9,
        "model_ms": 3,
        "tool_ms": 1,
        "turn_ms": 5,
        "act_ms": 1,
        "input_tokens": 500,
    }
    candidate = {
        **base,
        "session": "two",
        "mode": "staged",
        "requests": 8,
        "calls": 7,
        "tools": base["tools"][:6] + ["computer_close"],
    }
    assert compare(base, candidate)["change"]["requests"] == -2
    for bad in ({"passed": False}, {"guarded_invokes": 1}, {"tools": base["tools"]}, {"fixed_path": False}):
        assert not compare(base, {**candidate, **bad})["comparable"]


def test_deferred_field_cannot_rebind_a_present_control():
    head = p.UiElement("e4", "button", "Next", patterns=("invoke",), window_id="w")
    state = replace(BASE, elements=(LABEL, BOX, head))
    steps = p.validate_steps(
        [{"op": "click", "ref": "e4"}, {"op": "type", "new_role": "edit", "clear": True, "text": "hello"}], view_id="V"
    )
    cfg = ComputerConfig()
    plan = prepare_actions(steps, state, cfg, [], CHECKS[:1], "Ready")
    assert prepare_actions(steps, state, cfg, [], [], "Ready") == plan
    assert not plan.track_refs and plan.checks[0]["ref"] == steps[-1].ref
    with pytest.raises(p.ComputerError):
        prepare_batch(plan.steps, "V", ("checkpoint", "isolated_probe", "match_role", "live_guard"))
    caps = ("checkpoint", "isolated_probe", "match_role", "live_guard", "new_field", "ref_check")
    prepare_batch(plan.steps, "V", caps)
    with pytest.raises(p.ComputerError):
        prepare_batch(plan.steps, "V", caps[:-1])
    with pytest.raises(p.ComputerError):
        prepare_batch((plan.steps[0], replace(plan.steps[1], checkpoint=False), plan.steps[2]), "V", caps)
    for initial, label in ((state, ""), (replace(state, elements=(*state.elements, EDIT)), "Ready")):
        with pytest.raises(p.ComputerError):
            prepare_actions(steps, initial, cfg, [], CHECKS[:1], label)
    for bad in (
        {"op": "click", "new_role": "edit"},
        {"op": "type", "new_role": "edit", "ref": "e3", "text": "x"},
        {"op": "type", "new_name": "a", "text": "x"},
        {"op": "type", "new_role": "edit", "new_name": "", "clear": True, "text": "A12"},
        {"op": "type", "new_role": "edit", "new_name": "   ", "clear": True, "text": "A12"},
    ):
        with pytest.raises(p.ComputerError):
            p.validate_steps([bad])

    # An omitted new_name matches any name, so it must NEVER bind to an explicit empty-name expectation
    # when an existing edit ("Draft") is present (would otherwise bypass precheck and write to a new "Reference" field).
    draft = p.UiElement("e1", "edit", "Draft", patterns=("value",), window_id="w")
    state_with_draft = replace(BASE, elements=(LABEL, draft, head))
    unnamed_steps = p.validate_steps(
        [{"op": "click", "ref": "e4"}, {"op": "type", "new_role": "edit", "clear": True, "text": "A12"}],
        view_id="V",
    )
    with pytest.raises(p.ComputerError) as blocked:
        prepare_actions(
            unnamed_steps,
            state_with_draft,
            cfg,
            [],
            [{"role": "edit", "name": "", "value": "A12"}],
            "Ready",
        )
    assert blocked.value.code == "blocked"


def test_adoption_distinguishes_request_from_verified_delivery():
    from trajectory_eval import autonomous_evidence

    args = {"steps": [{"op": "click"}, {"op": "type"}], "checkpoint": "Ready", "expect": CHECKS[:1]}
    call = {"type": "function_call", "name": "computer_act", "call_id": "x", "arguments": json.dumps(args)}
    ok = {
        "type": "function_result",
        "call_id": "x",
        "result": "[RESULT] batch_complete=true checks=verified\n[STEPS] 2/3 ok wait_text w(checkpoint_verified;new=1;wakes=2)",
    }
    metrics = autonomous_evidence([call, dict(ok, result="Error: rejected"), call, ok])
    assert metrics["proposals"] == 2 and metrics["verified_batches"] == 1
    assert metrics["new_fields"] == 1 and metrics["event_wakes"] == 2

    del args["expect"]
    auto = dict(call, arguments=json.dumps(args))
    assert autonomous_evidence([auto, ok])["verified_batches"] == 1
    missing = dict(ok, result=ok["result"].replace("checks=verified", "checks=missing"))
    assert autonomous_evidence([auto, missing])["verified_batches"] == 0

    single = dict(
        call, arguments=json.dumps({"steps": [{"op": "click"}], "checkpoint": "Ready", "expect": [CHECKS[2]]})
    )
    observed = dict(ok, result=ok["result"].replace("2/3", "2/2").replace("new=1", "new=0"))
    stopped = dict(ok, result=ok["result"].replace("batch_complete=true", "batch_complete=false"))
    counts = autonomous_evidence([single, dict(ok, result="Error: rejected"), auto, stopped, single, observed])
    assert counts["checkpoint_attempts"] == 3
    assert counts["checkpoint_dispatched"] == 2
    assert counts["checkpoint_confirmed"] == 2
    assert counts["verified_batches"] == 0 and counts["proposals"] == 1


def test_empty_requires_positive_value_evidence_and_receipts_need_complete_history():
    before = replace(BASE, elements=(EDIT,), truncated_elements=1)
    assert verify_outcome(CHECKS[2:], before, outcome(BASE)).checks == ("unavailable",)
    for states, expected in [
        (("value_empty",), "verified"),
        ((), "unavailable"),
        (("password", "value_empty"), "unavailable"),
    ]:
        el = replace(EDIT, value="", states=states)
        checks = verify_outcome([{"role": "edit", "value": ""}], BASE, outcome(replace(BASE, elements=(el,))))
        assert checks.checks == (expected,)


def test_zero_size_text_label_and_truncated_bounds_never_pass_new_text():
    # Bounds COM read failure marks sample truncated -> new_text returns unavailable, never verified.
    incomplete_before = replace(BASE, elements=(BOX, EDIT), truncated_elements=1)
    after_sized = replace(
        BASE,
        elements=(
            p.UiElement("e9", "text", "Submitted 42", bounds=p.Bounds(10, 20, 120, 24), window_id="w"),
            BOX,
            EDIT,
        ),
    )
    assert verify_outcome(
        [{"role": "text", "new_text": "Submitted "}], incomplete_before, outcome(after_sized)
    ).checks == ("unavailable",)

    # Zero-size (0x0) pre-existing text label retained with bounds=None on sample 1, sized on sample 2
    # -> new_text returns unchanged, never verified.
    zero_bounds_before = replace(
        BASE,
        elements=(p.UiElement("e1", "text", "Submitted 42", bounds=None, window_id="w"), BOX, EDIT),
    )
    assert verify_outcome(
        [{"role": "text", "new_text": "Submitted "}], zero_bounds_before, outcome(after_sized)
    ).checks == ("unchanged",)

    # Absent in before, newly-appearing 0x0 (bounds=None or 0x0 Bounds) label in after
    # -> new_text returns missing, NEVER verified.
    absent_before = replace(BASE, elements=(BOX, EDIT))
    for invisible_bounds in (None, p.Bounds(10, 20, 0, 0)):
        after_invisible = replace(
            BASE,
            elements=(
                p.UiElement("e9", "text", "Submitted 42", bounds=invisible_bounds, window_id="w"),
                BOX,
                EDIT,
            ),
        )
        assert verify_outcome(
            [{"role": "text", "new_text": "Submitted "}], absent_before, outcome(after_invisible)
        ).checks == ("missing",)

    # Case-normalized w: window_id tokens match as the same target window in verify_outcome.
    before_case = replace(BASE, target_window_id="w:1a:2b:3c", elements=(BOX, EDIT))
    after_case = replace(
        BASE,
        target_window_id="W:1A:2B:3C",
        elements=(
            p.UiElement("e9", "text", "Submitted 42", bounds=p.Bounds(10, 20, 120, 24), window_id="W:1A:2B:3C"),
            BOX,
            EDIT,
        ),
    )
    assert verify_outcome([{"role": "text", "new_text": "Submitted "}], before_case, outcome(after_case)).checks == (
        "verified",
    )

    # A "Ready" label transitioning from 0x0 -> positive bounds is still recognized by label_present(before, ...)
    # so new_text returns unchanged instead of falsely treating the pre-existing placeholder as new text.
    ready_zero_before = replace(
        BASE,
        elements=(
            p.UiElement("e1", "text", "Ready", bounds=p.Bounds(10, 20, 0, 0), window_id="w"),
            BOX,
            EDIT,
        ),
    )
    ready_visible_after = replace(
        BASE,
        elements=(
            p.UiElement("e1", "text", "Ready", bounds=p.Bounds(10, 20, 80, 20), window_id="w"),
            BOX,
            EDIT,
        ),
    )
    assert verify_outcome(
        [{"role": "text", "new_text": "Ready"}], ready_zero_before, outcome(ready_visible_after)
    ).checks == ("unchanged",)


def test_uniform_references_and_hotkeys():
    assert p.normalize_hotkey("Ctrl + Enter") == "ctrl+enter"
    for invalid in ["Ctrl++", "Ctrl+Shift++", "+A", "Ctrl+  +B"]:
        with pytest.raises(p.ComputerError):
            p.normalize_hotkey(invalid)
    steps = p.validate_steps(
        [{"op": "click", "ref": "e4"}, {"op": "type", "ref": "@e3", "text": "hello", "clear": True, "view_id": "V"}]
    )
    assert [s.view_id for s in steps] == ["V", "V"]
    button = p.UiElement("e4", "button", "Next", patterns=("invoke",), window_id="w")
    state = replace(BASE, elements=(*BASE.elements, button))
    cfg = ComputerConfig(guarded_actions=frozenset({"submit"}))
    checks = [{"role": "edit", "value": "hello", "ref": "@e3"}]
    plan = prepare_actions(steps, state, cfg, [], checks, "Ready")
    assert plan.track_refs == ("e3",)


def test_delta_budget_and_screenshot_path(tmp_path):
    from icode_computer_use.egress import render_screenshot, render_view_section, truncate_head_tail

    path = tmp_path / "Work  Files" / "my screenshot.png"
    path.parent.mkdir()
    path.write_bytes(b"png")
    output = render_screenshot(p.ObserveOutcome(BASE, "screenshot", p.ScreenshotOutcome(b"png")), path, "")
    assert str(path) in output
    assert "1 lines omitted" not in truncate_head_tail(["a" * 100, "b" * 100], 180)
    fields = tuple(replace(EDIT, ref=f"e{i}", changed=i == 15) for i in range(30))
    text = render_view_section(replace(BASE, delta_from="old", elements=(*fields, LABEL)), max_chars=400)
    assert "e15" in text and len(text) <= 400


def test_local_refresh_separated_from_wire_delta_for_verification():
    from icode_computer_use.verification import complete_target

    # 1. Wire delta compression on a full:N sample keeps local_refresh=False and verifies cleanly.
    rows = [{"ref": f"e{i + 4}", "from": e.ref} for i, e in enumerate(BASE.elements)]
    full_delta = parse_state({"target_window_id": "w", "refresh": "full:3", "elements": rows}, baseline=BASE)
    assert full_delta.reused == 3
    assert full_delta.local_refresh is False
    assert complete_target(full_delta) is True
    assert verify_outcome(CHECKS, BASE, outcome(full_delta)).checks == ("verified", "verified", "unchanged")

    # 2. Both explicit local_refresh=True and legacy refresh="local:..." mark local_refresh=True.
    local_flag = parse_state(
        {"target_window_id": "w", "refresh": "local:1/3 events=1", "local_refresh": True, "elements": rows},
        baseline=BASE,
    )
    local_legacy = parse_state(
        {"target_window_id": "w", "refresh": "local:1/3 events=1", "elements": rows},
        baseline=BASE,
    )
    for local_state in (
        local_flag,
        local_legacy,
        replace(BASE, local_refresh=True),
        replace(BASE, refresh="local:1/3"),
    ):
        assert complete_target(local_state) is False
        # Pre-dispatch prepare_actions rejects expect on a locally refreshed baseline.
        with pytest.raises(p.ComputerError) as blocked:
            prepare_actions(
                p.validate_steps([{"op": "click", "ref": "e2"}]),
                local_state,
                ComputerConfig(),
                [],
                [{"role": "text", "new_text": "Submitted"}],
                "",
            )
        assert blocked.value.code == "blocked"
        # verify_outcome returns unavailable if EITHER before OR after used local_refresh.
        fresh_after = replace(BASE, refresh="full:3", elements=(replace(LABEL, name="Submitted NEXT"), BOX, EDIT))
        assert verify_outcome(CHECKS, local_state, outcome(fresh_after)).checks == ("unavailable",) * 3
        local_after = replace(fresh_after, local_refresh=local_state.local_refresh, refresh=local_state.refresh)
        assert verify_outcome(CHECKS, BASE, outcome(local_after)).checks == ("unavailable",) * 3
