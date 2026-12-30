# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""What a review returns for several requirements whose assessments differ, and what the Brief shows of it."""

# ruff: noqa: S101 - pytest assertions in the standalone plugin test directory.

from __future__ import annotations

import re

from brief_testing import ScriptedModel, claim, delta, open_gate, record_run, review, set_requirements, verdict
from plugins.brief.scripts.brief.implementation.briefing.render import STATUS_ON_REVIEW_NOTE

_REQUIREMENTS = ("Return the total.", "Return 0 for no values.", "Reject negative values.")
_EMPTY_CHECK = "Run total() with no arguments."
_NEGATIVE_CHECK = "Run total() with a negative value."
_MARKED = re.compile(r"(?m)^\s*([!?])\s*(R\d+):")


def _model():
    """R1 and R2 each have a passing run; R3 has nothing. The assessment: met, partial, unverified."""
    claims = [
        claim("pytest test_total.py passed.", ["E-001"], ["test_total.py"]),
        claim("pytest test_empty.py passed.", ["E-002"], ["test_empty.py"]),
    ]
    return ScriptedModel(
        [delta(claims=claims, coverage={"R1": ["<new:0>"], "R2": ["<new:1>"], "R3": []})],
        [
            verdict("R1", "met", ["C-001"]),
            verdict("R2", "partial", ["C-002"], check=_EMPTY_CHECK),
            verdict("R3", "unverified", [], check=_NEGATIVE_CHECK),
        ],
    )


async def _maintained(root, model, *, automatic=False):
    if automatic:
        (root / "brief.json").write_text('{"auto_update_requirement_status":true}', encoding="utf-8")
    gate, session = await open_gate(root, model)
    await set_requirements(session, *_REQUIREMENTS)
    await record_run(session, step=1)
    await record_run(session, step=2, target="pytest test_empty.py", files=("test_empty.py",))
    await gate.automatic_brief()
    return gate, session


def _asked(prompt):
    """The requirement IDs one assessment request lists."""
    return sorted(set(re.findall(r"\bR\d+\b", prompt)))


async def test_review_sorts_each_requirement_by_its_assessment(tmp_path):
    model = _model()
    gate, session = await _maintained(tmp_path.resolve(), model)

    result = await gate.review_brief()

    assert result["requirement_statuses"] == {"met": ["R1"], "partial": ["R2"], "unverified": ["R3"], "by_rule": []}
    assert result["assessment"] == {"met": 1, "partial": 1, "unverified": 1, "by_rule": 0}
    assert result["assessment_error"] == ""
    # Each open item carries its marker and the check the assessment named; the met one is not listed.
    groups = {tuple(group["items"]): (group["marker"], group["check"]) for group in result["open_items"]["groups"]}
    assert groups == {("R3",): ("!", _NEGATIVE_CHECK), ("R2",): ("?", _EMPTY_CHECK)}
    assert result["priority_checks"] == [f"R2: {_EMPTY_CHECK}", f"R3: {_NEGATIVE_CHECK}"]
    # Open items do not make the review incomplete: it is advisory, and its maintenance was whole.
    assert (result["outcome"], result["maintenance_error"]) == ("review_ready", "")
    statuses = session.claims.snapshot().state.requirement_status
    assert {key: row.status for key, row in statuses.items()} == {"R1": "met", "R2": "partial", "R3": "unverified"}
    assert _asked(model.asked[0]) == ["R1", "R2", "R3"]


async def test_brief_shows_no_marker_for_the_reviewed_statuses(tmp_path):
    gate, _ = await _maintained(tmp_path.resolve(), _model())
    before = gate.latest_brief()["body"]

    await review(gate)

    for body in (before, gate.latest_brief()["body"]):
        assert not _MARKED.search(body)
        assert STATUS_ON_REVIEW_NOTE in body
        assert "  R2: Return 0 for no values. (C-002)" in body
        assert "  R3: Reject negative values.\n" in body
    # What the review left open is what a shortened Brief keeps.
    assert gate.latest_brief()["attention_ids"] == ["R2", "R3"]


async def test_automatic_mode_cannot_treat_passing_repository_checks_as_met(tmp_path):
    model = _model()
    gate, session = await _maintained(tmp_path.resolve(), model, automatic=True)
    assert _asked(model.asked[0]) == ["R1", "R2"]
    assert session.current_claims().state.requirement_status["R2"].status == "partial"
    assert _MARKED.findall(gate.latest_brief()["body"]) == [("?", "R2"), ("!", "R3")]


async def test_review_asks_again_only_for_what_new_evidence_reached(tmp_path):
    model = _model()
    gate, session = await _maintained(tmp_path.resolve(), model)
    await review(gate)
    assert model.calls.count("BriefRequirementAssessment") == 1

    # The check R2 was missing is run and linked to R2; nothing new reaches R1 or R3.
    await record_run(session, step=3, target="pytest test_empty.py -k no_arguments", files=("test_empty.py",))
    model.deltas.append(
        delta(
            claims=[claim("total() returned 0 for no arguments.", ["E-003"], ["test_empty.py"])],
            coverage={"R2": ["C-002", "<new:0>"]},
        )
    )
    model.verdicts = [verdict("R2", "met", ["C-003"])]
    await gate.update_brief()
    result = await review(gate)

    assert model.calls.count("BriefRequirementAssessment") == 2
    # A status stands until new evidence or a new link reaches its requirement: only R2 is sent.
    assert _asked(model.asked[1]) == ["R2"]
    assert result["requirement_statuses"] == {"met": ["R1", "R2"], "partial": [], "unverified": ["R3"], "by_rule": []}
    assert [group["items"] for group in result["open_items"]["groups"]] == [["R3"]]
