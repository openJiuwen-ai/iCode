# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Offline integration checks for the Brief status switch."""

# ruff: noqa: S101 - pytest assertions in the standalone plugin test directory.

from __future__ import annotations

import json

import pytest
from brief_testing import RecordedModel, open_gate
from plugins.brief.scripts.brief.adapters.session.config import load_brief_options
from plugins.brief.scripts.brief.adapters.ui.commands import assessment_label
from plugins.brief.scripts.brief.implementation.briefing.render import STATUS_ON_REVIEW_NOTE
from plugins.brief.scripts.brief.implementation.task_contract.models import GoalConclusion, GoalState


@pytest.mark.parametrize("action", ["test", "new_test"])
@pytest.mark.parametrize("automatic", [False, True])
async def test_review_timing(tmp_path, action, automatic):
    root = tmp_path.resolve()
    if automatic:
        (root / "brief.json").write_text('{"auto_update_requirement_status":true}', encoding="utf-8")
    model = RecordedModel()
    gate, session = await open_gate(root, model)
    await session.goals.replace(GoalState("Fix total", (GoalConclusion("Return the total.", tag="criteria"),)))
    await session.evidence.record(
        kind="test",
        outcome="ok",
        tool_name="bash",
        tool_kind="shell",
        action_class=action,
        exit_code=0,
        step=1,
        target="pytest test_total.py",
        summary="1 passed",
        excerpt="1 passed",
        raw_result="1 passed",
        files=("test_total.py",),
    )
    await gate.automatic_brief()
    state = session.claims.snapshot().state
    assert state.processed_evidence_seq == 1
    assert state.requirement_coverage["R1"].claim_ids == ("C-001",)
    # With statuses updated on review only, the Brief shows none; the review result carries them.
    body = gate.latest_brief()["body"]
    assert "! R1:" not in body
    assert (STATUS_ON_REVIEW_NOTE in body) == (not automatic)
    await gate.inspect(["R1"])
    gate.confirm_inspection(["R1"])
    await gate.update_brief()
    await gate.finish_turn()
    # Automatic mode keeps the existing repository-test rule and assesses new tests.
    expected = automatic and action == "new_test"
    assert bool(session.claims.snapshot().state.requirement_status) == expected
    assert model.calls.count("BriefRequirementAssessment") == int(expected)
    result = await gate.review_brief()
    assert result["outcome"] == "review_ready"
    if automatic:
        return
    await gate.review_brief()
    before = session.claims.snapshot().state.requirement_status
    assert before["R1"].status == "met"
    assert model.calls.count("BriefRequirementAssessment") == 1
    await session.evidence.record(
        kind="change",
        outcome="ok",
        tool_name="edit",
        step=2,
        target="test_total.py",
        summary="changed",
        files=("test_total.py",),
    )
    assert session.current_claims().state.requirement_status == before
    await gate.update_brief()
    assert session.claims.snapshot().state.requirement_status == before
    gate, session = await open_gate(root, model)
    assert assessment_label(session.current_claims(), "R1") == "met"
    assert session.claims.snapshot().state.pending_status_checks == {"R1": True}
    await gate.finish_turn()
    assert session.claims.snapshot().state.requirement_status == before
    assert model.calls.count("BriefRequirementAssessment") == 1
    await gate.review_brief()
    assert assessment_label(session.current_claims(), "R1") == "met"
    assert not session.current_claims().state.requirement_status["R1"].claim_ids
    assert model.calls.count("BriefRequirementAssessment") == 2


@pytest.mark.parametrize("value", [None, "false", 0, 1])
def test_flag_requires_boolean(tmp_path, value):
    config = {"auto_update_requirement_status": value}
    (tmp_path / "brief.json").write_text(json.dumps(config), encoding="utf-8")
    with pytest.raises(ValueError, match="auto_update_requirement_status"):
        load_brief_options(tmp_path)
