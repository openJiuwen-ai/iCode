# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The Brief with statuses updated on review only: no status in the text, each status in the review result."""

# ruff: noqa: S101 - pytest assertions in the standalone plugin test directory.

from __future__ import annotations

import re
from types import SimpleNamespace

import pytest
from brief_testing import (
    RecordedModel,
    ScriptedModel,
    claim,
    delta,
    open_gate,
    record_edit,
    record_test_run,
    set_requirements,
    verdict,
)
from plugins.brief.scripts.brief.adapters.hooks.delivery import context_text
from plugins.brief.scripts.brief.adapters.ui.brief_text import brief_text
from plugins.brief.scripts.brief.adapters.ui.commands import status_report, status_snapshot
from plugins.brief.scripts.brief.adapters.ui.status import BriefStatusDialog
from plugins.brief.scripts.brief.implementation.briefing.render import (
    ASSESSED_NOTE,
    STATUS_ON_REVIEW_NOTE,
    render_active_brief,
    review_label,
)
from plugins.brief.scripts.brief.implementation.claims.models import ClaimSnapshot, ClaimState, RequirementStatus
from plugins.brief.scripts.brief.implementation.gate.controller import STATE
from plugins.brief.scripts.brief.implementation.model_calls.policy import ModelCallError
from plugins.brief.scripts.brief.implementation.task_contract.models import GoalConclusion, GoalState
from textual.app import App

_MARKED = re.compile(r"(?m)^\s*[!?]\s*[RK]\d+:")
_ALL_MET = "All assessed items are met."
_REVIEW_KEYS = {
    "outcome",
    "advisory_only",
    "revision",
    "brief_sequence",
    "priority_checks",
    "review_items",
    "closing_maintenance",
    "open_items",
    "assessment",
    "review_guidance",
    "reminder",
}


class DownModel:
    async def complete(self, **_request):
        raise ModelCallError("provider_error")


async def _gate(root, *, automatic=False, model=None):
    if automatic:
        (root / "brief.json").write_text('{"auto_update_requirement_status":true}', encoding="utf-8")
    return await open_gate(root, model or RecordedModel())


async def _review(gate):
    await gate.inspect(["R1"])
    gate.confirm_inspection(["R1"])
    return await gate.review_brief()


async def _edit_test_file(gate, session):
    await session.evidence.record(
        kind="change",
        outcome="ok",
        tool_name="edit",
        step=2,
        target="test_total.py",
        summary="changed",
        files=("test_total.py",),
    )
    await gate.update_brief()


def _assert_shows_no_status(body):
    assert not _MARKED.search(body)
    assert "Legend" not in body
    assert ASSESSED_NOTE not in body
    assert _ALL_MET not in body
    assert STATUS_ON_REVIEW_NOTE in body
    assert "Reuse current passing evidence" in body


async def test_inspect_and_dialog_keep_the_verdict_separate_from_live_support(tmp_path):
    gate, session = await _gate(tmp_path.resolve())
    runtime = SimpleNamespace(gate=gate, model=SimpleNamespace(maintenance_notice=""))
    await record_test_run(session)
    await gate.automatic_brief()
    assert "Not yet reviewed" in await gate.inspect(["R1"])
    await _review(gate)
    before = session.current_claims().state.requirement_status
    current = "Last review: met (no evidence change recorded)"
    assert current in await gate.inspect(["R1"])
    assert current in status_report(status_snapshot(runtime))
    await _edit_test_file(gate, session)
    calls = list(gate.model.calls)
    changed = "Last review: met (evidence changed, support lost)"
    detail = await gate.inspect(["R1"])
    assert changed in detail and "unmarked = met" not in detail
    _assert_shows_no_status(await gate.inspect([]))
    view = status_snapshot(runtime)
    assert "Evidence changed: 1" in status_report(view)
    assert changed in status_report(view)
    dialog = BriefStatusDialog(view)
    entry = dialog.groups["requirements"][0]
    assert changed in entry.summary and changed in entry.body
    app = App()
    async with app.run_test(size=(118, 42)) as pilot:
        await app.push_screen(dialog)
        await pilot.pause()
        assert "Last review · met 1 · Evidence changed: 1" in str(dialog.query_one("#brief-summary").render())
        assert "unmarked" not in str(dialog.query_one("#brief-requirements-legend").render())
        await pilot.press("escape")
    assert session.current_claims().state.requirement_status == before
    assert gate.model.calls == calls
    await _review(gate)
    assert "Evidence changed: 0" in status_report(status_snapshot(runtime))
    assert "support lost" not in await gate.inspect(["R1"])


def test_pending_changes_belong_to_individual_requirements_and_constraints():
    snapshot = ClaimSnapshot(
        state=ClaimState(
            requirement_status={key: RequirementStatus("partial") for key in ("R1", "R2", "K1")},
            pending_status_checks={"R1": True, "K1": False},
        )
    )
    assert review_label(snapshot, "K1") == "Last review: partial (evidence added)"
    assert review_label(snapshot, "R1") == "Last review: partial (evidence changed, support lost)"
    assert review_label(snapshot, "R2") == "Last review: partial (no evidence change recorded)"


async def test_read_only_checkpoint_and_compact_ui_have_no_status_legend(tmp_path):
    gate, session = await _gate(tmp_path.resolve(), model=DownModel())
    await session.goals.replace(
        GoalState(
            "Fix total",
            (
                GoalConclusion("Return the total.", tag="criteria"),
                GoalConclusion("Keep the API.", tag="constraint"),
            ),
        )
    )
    await record_test_run(session)
    await gate.automatic_brief()
    assert not session.current_claims().state.requirement_coverage
    unloaded = SimpleNamespace(
        session=None, state=gate.state, lock=gate.lock, cwd=gate.cwd, auto_update_requirement_status=False
    )
    view = status_snapshot(SimpleNamespace(gate=unloaded, model=SimpleNamespace(maintenance_notice="")))
    _assert_shows_no_status(view.brief)
    for budget in (500, 750):
        body = render_active_brief(
            view.claim_snapshot, view.goal_state, view.evidence_records, review_only=True, brief_budget_chars=budget
        )
        assert not _MARKED.search(body)
        assert "Legend (also used below)" not in brief_text(body).plain
    assert "R1:" in body and "K1:" in body
    _assert_shows_no_status(body)


async def test_brief_shows_no_status_between_reviews(tmp_path):
    gate, session = await _gate(tmp_path.resolve())
    await record_test_run(session)
    await gate.automatic_brief()
    first = gate.latest_brief()
    _assert_shows_no_status(first["body"])
    assert "  R1: Return the total. (C-001)" in first["body"]

    result = await _review(gate)
    assert result["requirement_statuses"]["met"] == ["R1"]
    reviewed = gate.latest_brief()
    # The verdict changes nothing the Brief shows. It is a new version all the same: what a shortened
    # text keeps follows the verdict, and the next change notice compares against it.
    assert reviewed["body"] == first["body"]
    assert reviewed["sequence"] == first["sequence"] + 1
    assert gate.state()[STATE]["delivery"]["shown_status"]["R1"]["state"] == "met"

    await _edit_test_file(gate, session)
    edited = gate.latest_brief()["body"]
    _assert_shows_no_status(edited)
    # The Claim link follows the ledger at once; the line says nothing about the status either way.
    assert "  R1: Return the total.\n" in edited

    await gate.review_brief()
    again = gate.latest_brief()["body"]
    _assert_shows_no_status(again)
    assert "Recheck E-001" not in again
    assert "were met" not in again
    assert "Previous support expired for R1." not in again


async def test_brief_shows_no_status_before_maintenance_has_run(tmp_path):
    gate, session = await _gate(tmp_path.resolve(), model=DownModel())
    await record_test_run(session)
    await gate.automatic_brief()
    assert not session.current_claims().state.requirement_coverage
    _assert_shows_no_status(session.brief_for_request())


@pytest.mark.parametrize("automatic", [False, True])
async def test_requirement_check_follows_automatic_status_setting(tmp_path, automatic):
    model = ScriptedModel(
        [
            delta(claims=[claim("Implemented total.", ["E-001"], ["total.py"])], coverage={"R1": ["<new:0>"]}),
            delta(claims=[claim("The total test passed.", ["E-002"], ["test_total.py"])], coverage={"R1": ["<new:0>"]}),
        ],
        [verdict("R1", "met", [])],
    )
    gate, session = await _gate(tmp_path.resolve(), automatic=automatic, model=model)
    await set_requirements(session, "Return the total.")
    await record_edit(session, "total.py", step=1)
    await gate.update_brief()
    assert model.calls.count("RequirementCheck") == (1 if automatic else 0)

    await record_test_run(session, step=2)
    result = await _review(gate)
    assert model.calls.count("RequirementCheck") == (2 if automatic else 0)
    assert len(session.claims.snapshot().claims) == 2
    assert "BriefRequirementAssessment" in model.calls
    assert result["assessment"]["met"] == 1


async def test_automatic_mode_still_marks_requirements(tmp_path):
    gate, session = await _gate(tmp_path.resolve(), automatic=True)
    await record_test_run(session)
    await gate.automatic_brief()
    body = gate.latest_brief()["body"]
    assert "Legend (also used below): ! = unverified or awaiting review. ? = partial." in body
    assert STATUS_ON_REVIEW_NOTE not in body
    assert "attention_ids" not in gate.latest_brief()

    await _edit_test_file(gate, session)
    assert "  ! R1: Return the total." in gate.latest_brief()["body"]
    assert "attention_ids" not in gate.latest_brief()
    view = status_snapshot(SimpleNamespace(gate=gate, model=SimpleNamespace(maintenance_notice="")))
    assert not view.review_only
    assert "R1 expired" in status_report(view)
    assert "Last review" not in status_report(view)
    assert "Legend (also used below)" in await gate.inspect(["R1"])
    assert "[expired]" in BriefStatusDialog(view).groups["requirements"][0].summary


@pytest.mark.parametrize("automatic", [False, True])
async def test_review_lists_the_status_of_each_requirement(tmp_path, automatic):
    gate, session = await _gate(tmp_path.resolve(), automatic=automatic)
    await record_test_run(session)
    await gate.automatic_brief()

    met = await _review(gate)
    assert met.keys() >= _REVIEW_KEYS
    if automatic:
        assert "requirement_statuses" not in met
        assert met["assessment"] == {"met": 1, "partial": 0, "unverified": 0, "by_rule": 0}
    else:
        assert met["requirement_statuses"] == {"met": ["R1"], "partial": [], "unverified": [], "by_rule": []}
    assert not met["open_items"]

    await _edit_test_file(gate, session)
    reviewed = await _review(gate)
    assert reviewed["assessment"] == met["assessment"]
    assert not reviewed["open_items"]
    if automatic:
        assert "requirement_statuses" not in reviewed
        return
    assert reviewed["requirement_statuses"] == met["requirement_statuses"]
    for result in (met, reviewed):
        counts = {status: len(ids) for status, ids in result["requirement_statuses"].items()}
        assert counts == result["assessment"]


async def test_requirements_to_keep_follow_the_last_review_until_their_basis_changes(tmp_path):
    gate, session = await _gate(tmp_path.resolve())
    await record_test_run(session)
    await gate.automatic_brief()
    # Not reviewed yet.
    assert gate.latest_brief()["attention_ids"] == ["R1"]

    await _review(gate)
    # The review found it met: the verdict stands over the rule-based level.
    assert gate.latest_brief()["attention_ids"] == []

    await _edit_test_file(gate, session)
    # Its supporting Claim lapsed after that review: back until the next review.
    assert session.claims.snapshot().state.pending_status_checks == {"R1": True}
    assert gate.latest_brief()["attention_ids"] == ["R1"]


def _long_brief(rows, **extra):
    lines = ["Goal: Fix total", "", "Requirements:", *rows]
    return {"sequence": 1, "text": "\n".join(lines)} | extra


def test_shortened_brief_keeps_the_named_requirements():
    rows = [f"  R{number}: {'requirement text ' * 36}" for number in range(1, 41)]
    plain = context_text(_long_brief(rows))
    assert "Brief shortened." in plain
    assert "  R39:" not in plain

    kept = context_text(_long_brief(rows, attention_ids=["R39", "R4"]))
    assert "  R39:" in kept
    assert "  R4:" in kept
    # R4 names one requirement, not every ID that starts with it.
    assert "  R40:" not in kept


def test_shortened_brief_still_keeps_marked_lines():
    rows = [f"  R{number}: {'requirement text ' * 36}" for number in range(1, 39)]
    rows += [f"  ! R39: {'requirement text ' * 36}", f"  R40: {'requirement text ' * 36}"]
    kept = context_text(_long_brief(rows))
    assert "  ! R39:" in kept
    assert "  R40:" not in kept


async def test_unprocessed_edit_has_one_read_only_view_before_and_after_restore(tmp_path):
    gate, session = await _gate(tmp_path.resolve())
    await record_test_run(session)
    await gate.automatic_brief()
    await _review(gate)
    await session.evidence.record(
        kind="change",
        outcome="ok",
        tool_name="edit",
        step=2,
        target="test_total.py",
        summary="changed",
        files=("test_total.py",),
    )
    gate.save()
    calls = list(gate.model.calls)
    runtime = SimpleNamespace(gate=gate, model=SimpleNamespace(maintenance_notice=""))
    live = status_snapshot(runtime)
    assert "support lost" in await gate.inspect(["R1", "E-002"])
    runtime.gate = SimpleNamespace(
        session=None, state=gate.state, lock=gate.lock, cwd=gate.cwd, auto_update_requirement_status=False
    )
    disk = status_snapshot(runtime)
    assert disk.active_claims == live.active_claims == 0
    assert (
        disk.claim_snapshot.state.pending_status_checks
        == live.claim_snapshot.state.pending_status_checks
        == {"R1": True}
    )
    assert calls == gate.model.calls
    gate.model = DownModel()
    summary = await gate.inspect(["What remains?"])
    assert "Open requirements: 0/1" in summary and "Pending review: R1" in summary
