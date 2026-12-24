# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Requirement review and Claim maintenance have independent outcomes."""

# ruff: noqa: S101 - pytest assertions in the standalone plugin test directory.

from __future__ import annotations

import json

import pytest
from brief_testing import ScriptedModel, claim, delta, open_gate, record_edit, record_run, set_requirements, verdict
from plugins.brief.scripts.brief.implementation.claims.models import serialize_claims
from plugins.brief.scripts.brief.implementation.model_calls.policy import ModelCallError


async def _setup(root, model):
    gate, session = await open_gate(root, model)
    await set_requirements(session, "Return the total.")
    await record_run(session, step=1)
    model.deltas.append(
        delta(claims=[claim("The total is correct.", ["E-001"], ["test_total.py"])], coverage={"R1": ["<new:0>"]})
    )
    await gate.automatic_brief()
    return gate, session


def _retire(successor):
    return {
        "id": "C-001",
        "reason_kind": "state_changed",
        "evidence_refs": ["E-002"],
        "superseded_by": successor,
    }


@pytest.mark.parametrize("status", ["met", "partial"])
async def test_rejected_update_does_not_set_the_review_outcome_or_next_step(tmp_path, status):
    check = "" if status == "met" else "Handle an empty list."
    model = ScriptedModel(verdicts=[verdict("R1", status, ["C-001"], check=check)])
    gate, session = await _setup(tmp_path.resolve(), model)
    await record_run(session, step=2, target="pytest test_other.py", files=("test_other.py",), passed=False)
    # The rest of the window can be used despite an invalid augmentation.
    model.deltas.append(
        delta(
            coverage={"R1": ["C-001"]},
            augment=[{"id": "C-999", "evidence_refs": ["E-002"], "evidence_digest": "unknown"}],
        )
    )

    result = await gate.review_brief()

    assert result["outcome"] == "review_ready"
    assert result["maintenance_error"] == "partial_delta"
    assert result["pending_maintenance_items"] == 1
    assert result["requirement_statuses"][status] == ["R1"]
    assert session.claims.snapshot().state.active_ids == ("C-001",)
    assert "maintenance" not in result["reminder"].lower()
    assert "rejected" not in result["next_check"].lower()
    if check:
        assert result["next_check"] == f"R1: {check}"
        assert result["open_items"]["groups"][0]["check"] == check
    else:
        assert result["failure_evidence_ids"] == ["E-002"]
        assert not result["open_items"] and not result["priority_checks"] and not result["review_items"]
        assert "No outstanding" in result["next_check"]


@pytest.mark.parametrize(("kind", "action"), [("observation", "read"), ("test", "other")])
async def test_model_can_replace_across_command_labels_and_distinct_citations(tmp_path, kind, action):
    model = ScriptedModel()
    gate, session = await _setup(tmp_path.resolve(), model)
    await record_edit(session, "total.py", step=2)
    await session.evidence.record(
        kind=kind,
        outcome="ok",
        tool_name="bash",
        tool_kind="shell",
        action_class=action,
        exit_code=0,
        step=3,
        target="run checks && show status",
        summary="2 passed",
        excerpt="2 passed",
    )
    replacement = claim("Both cases passed.", ["E-003"], ["test_total.py"])
    model.deltas.append(
        delta(claims=[replacement], coverage={"R1": ["<new:0>"]}) | {"deactivate": [_retire("<new:0>")]}
    )
    result = await gate.update_brief()
    snapshot = session.claims.snapshot()
    assert not result["maintenance_error"]
    assert snapshot.state.active_ids == ("C-002",)
    assert snapshot.claims[0].superseded_by == "C-002"
    assert snapshot.claims[1].evidence_refs == ("E-003",)


async def test_explicit_replacement_survives_its_window_but_does_not_refresh_test_evidence(tmp_path):
    model = ScriptedModel()
    gate, session = await _setup(tmp_path.resolve(), model)
    await record_run(session, step=2)
    await record_edit(session, "test_total.py", step=3)
    replacement = claim("The run passed before the test edit.", ["E-002"], ["test_total.py"])
    model.deltas.append(
        delta(claims=[replacement], coverage={"R1": ["<new:0>"]}) | {"deactivate": [_retire("<new:0>")]}
    )
    result = await gate.update_brief()
    snapshot = session.claims.snapshot()
    assert not result["maintenance_error"]
    assert not snapshot.state.maintenance_rejections
    assert snapshot.claims[0].superseded_by == "C-002"
    assert snapshot.state.active_ids == ("C-002",)
    restored = await session.claims.restore(serialize_claims(snapshot))
    assert restored.state.active_ids == ("C-002",)
    current = restored.claims[1]
    assert not current.needs_refresh and current.evidence_refs == ("E-002",)
    assert not session.claims.assessment_refs(current, str(tmp_path))
    await record_edit(session, "test_total.py", step=4)
    await gate.update_brief()
    assert not session.claims.snapshot().state.active_ids


@pytest.mark.parametrize(
    ("successor", "ref"), [("", "E-002"), ("C-001", "E-002"), ("C-999", "E-002"), ("<new:0>", "E-999")]
)
async def test_invalid_replacement_is_logged_without_retry_or_review_gate(tmp_path, successor, ref):
    model = ScriptedModel(verdicts=[verdict("R1", "met", ["C-001"])])
    gate, session = await _setup(tmp_path.resolve(), model)
    await record_run(session, step=2)
    proposal = _retire(successor) | {"evidence_refs": [ref]}
    model.deltas.append(
        delta(claims=[claim("More results.", ["E-002"], [])], coverage={"R1": ["C-001"]}) | {"deactivate": [proposal]}
    )
    before = model.calls.count("ClaimMaintenanceDelta")
    result = await gate.update_brief()
    assert not result["maintenance_error"]
    assert model.calls.count("ClaimMaintenanceDelta") == before + 1
    snapshot = session.claims.snapshot()
    assert snapshot.state.maintenance_rejections[0]["resolution"] == "skipped_replacement"
    assert snapshot.state.active_ids == ("C-001", "C-002")
    assert not snapshot.claims[0].superseded_by
    reviewed = await gate.review_brief()
    assert reviewed["outcome"] == "review_ready"
    assert reviewed["assessment"]["met"] == 1
    assert not reviewed["pending_maintenance_items"]
    calls = model.calls.copy()
    assert (await gate.review_brief())["outcome"] == "review_ready"
    assert model.calls == calls


async def test_replacement_cycle_is_skipped_without_losing_either_claim(tmp_path):
    model = ScriptedModel()
    gate, session = await _setup(tmp_path.resolve(), model)
    await record_run(session, step=2)
    model.deltas.append(delta(claims=[claim("An independent result.", ["E-002"], [])], coverage={"R1": ["C-001"]}))
    await gate.update_brief()
    await record_run(session, step=3)
    model.deltas.append(
        delta(coverage={"R1": ["C-001"]})
        | {
            "deactivate": [
                _retire("C-002") | {"evidence_refs": ["E-003"]},
                _retire("C-001") | {"id": "C-002", "evidence_refs": ["E-003"]},
            ]
        }
    )
    result = await gate.update_brief()
    snapshot = session.claims.snapshot()
    assert not result["maintenance_error"]
    assert snapshot.state.active_ids == ("C-001", "C-002")
    assert len(snapshot.state.maintenance_rejections) == 2
    assert all(not row.superseded_by for row in snapshot.claims)


async def test_maintenance_exception_cannot_block_review_of_recorded_changes(tmp_path, monkeypatch):
    model = ScriptedModel(verdicts=[verdict("R1", "met", ["C-001"])])
    gate, session = await _setup(tmp_path.resolve(), model)
    assert (await gate.review_brief())["assessment"]["met"] == 1
    await record_edit(session, "test_total.py", step=2)
    (tmp_path / "test_total.py").write_text("def total(values): return 0", encoding="utf-8")
    model.verdicts = [verdict("R1", "partial", ["E-002"], check="Sum the input.")]

    async def fail_maintenance(**_):
        raise RuntimeError("maintenance unavailable")

    monkeypatch.setattr(session, "maintain", fail_maintenance)
    result = await gate.review_brief()
    assert result["outcome"] == "review_ready"
    assert result["maintenance_error"] == "RuntimeError"
    assert result["assessment"]["partial"] == 1
    assert result["next_check"] == "R1: Sum the input."


async def test_expiry_ends_repair_without_accepting_the_rejected_successor(tmp_path):
    model = ScriptedModel()
    gate, session = await _setup(tmp_path.resolve(), model)
    await record_run(session, step=2)
    await record_edit(session, "test_total.py", step=3)
    replacement = claim("The latest run passed.", ["E-002"], ["test_total.py"])
    model.deltas.append(delta(claims=[replacement], coverage={"R1": ["<new:0>"]}) | {"deactivate": [_retire("")]})
    before = model.calls.count("ClaimMaintenanceDelta")
    result = await gate.update_brief()

    assert result["maintenance_error"] == ""
    assert model.calls.count("ClaimMaintenanceDelta") == before + 1
    snapshot = session.claims.snapshot()
    (row,) = snapshot.state.maintenance_rejections
    assert "requires a replacement" in row["reason"]
    assert row["resolution"] == "obsolete_after_expiry"
    assert row["resolved_revision"] == snapshot.state.revision
    assert not snapshot.state.active_ids
    assert not snapshot.claims[0].superseded_by
    assert not snapshot.state.requirement_coverage["R1"].assessed

    # Old checkpoints can contain an unresolved operation against an already expired Claim.
    raw = serialize_claims(snapshot)
    legacy = dict(row, reason="previous validation failed")
    del legacy["resolution"], legacy["resolved_revision"]
    raw["state"].update(
        last_maintenance_ok=False, last_maintenance_error="partial_delta", maintenance_rejections=[legacy]
    )
    restored = await session.claims.restore(raw)
    assert restored.state.last_maintenance_ok
    assert restored.state.maintenance_rejections[0]["reason"] == legacy["reason"]
    assert restored.state.maintenance_rejections[0]["resolution"] == "obsolete_after_expiry"


class MaintenanceFailure(ScriptedModel):
    fail = False

    async def complete(self, *, response_schema, **kwargs):
        if self.fail and response_schema["title"] == "ClaimMaintenanceDelta":
            raise ModelCallError("provider_error")
        return await super().complete(response_schema=response_schema, **kwargs)


async def test_pending_change_is_reviewed_without_reusing_expired_claims(tmp_path):
    model = MaintenanceFailure(verdicts=[verdict("R1", "met", ["C-001"])])
    gate, session = await _setup(tmp_path.resolve(), model)
    assert (await gate.review_brief())["assessment"]["met"] == 1
    model.fail = True
    source = "def total(values): return 1"
    (tmp_path / "test_total.py").write_text(source, encoding="utf-8")
    await record_edit(session, "test_total.py", step=2)
    model.verdicts = [verdict("R1", "partial", ["E-002"], check="Sum the values.")]

    result = await gate.review_brief()

    assert result["outcome"] == "review_ready"
    assert result["maintenance_error"] == "provider_error"
    assert result["pending_evidence_steps"] == 1
    assert result["assessment"]["partial"] == 1
    assert result["next_check"] == "R1: Sum the values."
    prompt = json.loads(model.asked[-1])
    assert "C-001" not in prompt["claims"]
    assert prompt["changes"]["E-002"]["test_total.py"] == source


async def test_closing_maintenance_failure_keeps_actionable_review(tmp_path):
    model = MaintenanceFailure(verdicts=[verdict("R1", "partial", ["C-001"], check="Check rounding.")])
    gate, _ = await _setup(tmp_path.resolve(), model)
    model.fail = True

    result = await gate.review_brief()

    assert result["closing_maintenance"]["error"] == "provider_error"
    assert result["outcome"] == "review_ready"
    assert result["next_check"] == "R1: Check rounding."
    assert not result["assessment_error"]


async def test_assessment_failure_is_still_incomplete_with_rejected_updates(tmp_path):
    model = ScriptedModel(verdicts=[{"id": "R1", "refs": "invalid"}])
    gate, session = await _setup(tmp_path.resolve(), model)
    await record_run(session, step=2)
    model.deltas.append(
        delta(
            coverage={"R1": ["C-001"]},
            augment=[{"id": "C-999", "evidence_refs": ["E-002"], "evidence_digest": "unknown"}],
        )
    )

    result = await gate.review_brief()

    assert result["maintenance_error"] == "partial_delta"
    assert result["outcome"] == "review_incomplete"
    assert result["assessment_error"]
    assert result["failed_assessment_ids"] == ["R1"]
    assert result["next_action"] == {"tool": "review_brief"}


async def test_missing_reassessment_cannot_reuse_a_verdict_after_an_unprocessed_edit(tmp_path):
    model = MaintenanceFailure(verdicts=[verdict("R1", "met", ["C-001"])])
    gate, session = await _setup(tmp_path.resolve(), model)
    assert (await gate.review_brief())["assessment"]["met"] == 1
    model.fail = True
    await record_edit(session, "test_total.py", step=2)
    model.verdicts = []  # The new review omitted the requirement entirely.
    result = await gate.review_brief()

    assert result["outcome"] == "review_incomplete"
    assert result["failed_assessment_ids"] == ["R1"]
    assert result["assessment"]["met"] == 0
    assert result["requirement_statuses"]["unverified"] == ["R1"]
