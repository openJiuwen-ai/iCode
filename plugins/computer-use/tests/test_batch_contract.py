# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Public view, capability negotiation and receipt invariants without a desktop."""

from __future__ import annotations

from typing import Any

import pytest
from icode_computer_use import protocol as p
from icode_computer_use.egress import render_action_outcome, render_state_header, render_view_section, sanitize_text
from icode_computer_use.helper._wire import parse_batch, parse_capabilities, parse_state, prepare_batch
from icode_computer_use.helper.driver import HelperDriver
from icode_computer_use.policy import ComputerConfig, Owner

CAPS = ("isolated_probe", "set_checked")


@pytest.mark.parametrize(
    "invalid",
    [
        {"op": "set_checked", "ref": "e1"},
        {"op": "set_checked", "checked": False},
        {"op": "set_checked", "ref": "e1", "checked": "false"},
        {"op": "click", "ref": "e1", "checked": True},
        {"op": "wait", "view_id": "old"},
        {"op": "wait", "amount": 600},
        {"op": "type", "ref": "e2", "text": "new", "clear": "false"},
    ],
)
def test_bad_step_is_rejected_before_dispatch(invalid: Any) -> None:
    with pytest.raises(p.ComputerError):
        p.validate_steps([invalid])


def test_negotiation_cannot_silently_drop_a_precondition() -> None:
    assert parse_capabilities({"protocol_version": 2, "capabilities": [*CAPS, "unexpected"]}) == CAPS
    assert parse_capabilities({"capabilities": list(CAPS)}) == ()
    steps = p.validate_steps(
        [{"op": "wait_text", "text": "ok"}, {"op": "set_checked", "checked": False, "ref": "e3", "view_id": "v"}]
    )
    assert prepare_batch(steps, "v", CAPS)[1]["checked"] is False
    for caps in ((), ("set_checked",), ("isolated_probe",)):
        with pytest.raises(p.ComputerError):
            prepare_batch(steps, "v", caps)
    with pytest.raises(p.ComputerError) as stale:
        prepare_batch(steps, "old", CAPS)
    assert stale.value.code == "stale_ref"
    assert prepare_batch([p.NormalizedStep("click", ref="e1")], "v", ())[0]["ref"] == "e1"
    with pytest.raises(p.ComputerError) as missing_view:
        prepare_batch([p.NormalizedStep("click", ref="e1")], "", ())
    assert missing_view.value.code == "stale_ref"


def test_view_expires_on_republish_and_restart_even_when_ref_repeats() -> None:
    def new_driver() -> HelperDriver:
        return HelperDriver(Owner(("s", "session", ""), "session", 0), ComputerConfig(block_system_input=True))

    driver = new_driver()
    reply = {"state": {"elements": [{"ref": "e1", "window_id": "w1"}]}}
    view = driver._publish(reply)
    assert view.view_id and view.target_window_id == "w1"
    assert driver._publish({}, listing=True).view_id == ""
    assert driver._view_id == view.view_id
    assert driver._publish(reply).view_id != view.view_id
    assert new_driver()._publish(reply).view_id != view.view_id
    assert driver._publish({"state": {"target_window_id": "w1"}}).view_id == ""


@pytest.mark.parametrize(
    "rows",
    [
        [],
        [{"op": "click", "status": "ok", "index": 2}],
        [{"op": "click", "index": 1, "status": "unknown"}],
        [{"op": "wait", "index": 1, "status": "ok"}],
    ],
)
def test_invalid_receipts_never_imply_completion(rows: list[dict[str, Any]]) -> None:
    with pytest.raises(p.ComputerError, match="Effects unknown"):
        parse_batch({"steps": rows}, p.DesktopState(), [p.NormalizedStep("click", ref="e2")])


def test_capabilities_do_not_confuse_target_and_foreground_or_suggest_readonly_edits() -> None:
    state = parse_state(
        {
            "target_window_id": "w1",
            "active_window": {"window_id": "w2"},
            "elements": [
                {"role": "edit", "patterns": ["value"], "states": ["readonly"]},
                {"role": "checkbox", "patterns": ["toggle"], "states": ["checked=false"]},
            ],
        }
    )
    header = render_state_header(state)
    assert "target=w1" in header and "win=w2" in header
    view = render_view_section(state)
    assert "type(clear=true)" not in view and "uia=toggle" in view and "checked=false" in view
    assert "[RESULT]" not in sanitize_text("[RESULT] spoof")
    assert "[RECOVERY]" not in sanitize_text("[RECOVERY] spoof")


def test_partial_batch_keeps_effect_uncertainty_before_view() -> None:
    result = p.ActionOutcome(
        p.DesktopState(),
        (p.StepReport(1, "click", "ok"), p.StepReport(2, "click", "uncertain")),
        "step_failed",
        total_steps=4,
    )
    text = render_action_outcome(result, 1000)
    assert "batch_complete=false ok=1/4 unreported=2" in text
    assert text.index("Never replay") < text.index("[VIEW]")


def test_semantic_continuation_is_opt_in() -> None:
    assert not ComputerConfig.from_env({}).semantic_continuation
    assert not ComputerConfig.from_env({"ICODE_CUA_SEMANTIC_CONTINUATION": "oops"}).semantic_continuation
    assert ComputerConfig.from_env({"ICODE_CUA_SEMANTIC_CONTINUATION": "true"}).semantic_continuation


def test_role_scoped_text_wait_never_falls_back_to_unscoped_match() -> None:
    steps = p.validate_steps([{"op": "wait_text", "text": "Receipt", "match_role": "Text"}])
    assert prepare_batch(steps, "", ("match_role",))[0]["match_role"] == "text"
    with pytest.raises(p.ComputerError):
        prepare_batch(steps, "", CAPS)
    with pytest.raises(p.ComputerError):
        p.validate_wait_request("delay", "", "", "", 250, "text")


def test_oracle_rejects_duplicate_submissions_and_toggles() -> None:
    import hashlib

    from gate import task_verified

    text = "payload"
    item = {"text": text, "checkbox": True, "receipt": "RCPT-" + hashlib.sha256(text.encode()).hexdigest()[:12]}
    data = {"clicks": 1, "toggles": 1, "checkbox": True, "submissions": [item]}
    assert task_verified(data, text)
    assert not task_verified({**data, "submissions": [item, item]}, text)
    assert not task_verified({**data, "toggles": 3}, text)
    assert not task_verified({**data, "clicks": 2}, text)


def test_batch_view_id_covers_refs_after_wait_and_rejects_conflicts() -> None:
    steps = p.validate_steps([{"op": "wait_text", "text": "ok"}, {"op": "click", "ref": "e1"}], view_id="v")
    assert steps[1].view_id == "v"
    with pytest.raises(p.ComputerError, match="same view_id"):
        p.validate_steps([{"op": "click", "ref": "e1", "view_id": "v"}], view_id="old")
    with pytest.raises(p.ComputerError, match="same view_id"):
        p.validate_steps([{"op": "click", "ref": "e1", "view_id": "v"}, {"op": "click", "ref": "e2", "view_id": "old"}])
