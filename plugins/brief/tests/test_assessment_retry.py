# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A review whose requirement assessment call failed is not recorded as an assessment of that ledger state."""

# ruff: noqa: S101 - pytest assertions in the standalone plugin test directory.

from __future__ import annotations

import json

import pytest
from brief_testing import RecordedModel, open_gate, record_edit, record_test_run
from plugins.brief.scripts.brief.implementation.evidence.observation import ToolObservation, record_observation
from plugins.brief.scripts.brief.implementation.gate.controller import STATE
from plugins.brief.scripts.brief.implementation.ports import ModelReply
from plugins.brief.scripts.brief.implementation.task_contract.models import GoalConclusion, GoalState

_ASSESSMENT = "BriefRequirementAssessment"


class _ProviderError(Exception):
    """A provider failure the model call policy does not know."""


class FailingModel(RecordedModel):
    """Answers as ``RecordedModel`` except on the numbered assessment calls, which fail in the given way."""

    def __init__(self, failure: str, *, failing_calls: frozenset[int]):
        super().__init__()
        self.failure = failure
        self.failing_calls = failing_calls

    async def complete(self, *, response_schema, **kwargs):
        if response_schema["title"] != _ASSESSMENT or self.calls.count(_ASSESSMENT) + 1 not in self.failing_calls:
            return await super().complete(response_schema=response_schema, **kwargs)
        self.calls.append(_ASSESSMENT)
        if self.failure == "timeout":
            raise TimeoutError
        if self.failure == "provider_error":
            raise _ProviderError
        return ModelReply('{"assessments":[{"id":"R1"')  # invalid_json: the reply was cut off


def _status(session) -> str:
    return session.current_claims().state.requirement_coverage["R1"].assessed


async def _reviewed(root, model):
    gate, session = await open_gate(root, model)
    await record_test_run(session)
    await gate.automatic_brief()
    return gate, session, await gate.review_brief()


@pytest.mark.parametrize("failure", ["timeout", "provider_error", "invalid_json"])
async def test_failed_assessment_is_asked_again_on_the_same_snapshot(tmp_path, failure):
    model = FailingModel(failure, failing_calls=frozenset({1}))
    gate, session, first = await _reviewed(tmp_path.resolve(), model)

    # The review is returned, names the failure, and settles nothing.
    assert first["outcome"] == "review_incomplete"
    assert first["failed_assessment_ids"] == ["R1"]
    assert first["next_action"] == {"tool": "review_brief"}
    assert first["next_check"].startswith("Call review_brief()")
    assert not first["priority_checks"] and not first["open_items"] and not first["review_items"]
    assert "inspect_brief" not in first["reminder"]
    assert gate.latest_brief()["body"].startswith(first["reminder"])
    assert "last_open" not in gate.state()[STATE]
    assert first["assessment_error"] == failure
    assert f"assessment call failed ({failure})" in first["reminder"]
    assert first["requirement_statuses"]["by_rule"] == ["R1"]
    assert _status(session) == ""
    assert model.calls.count(_ASSESSMENT) == 1

    # No new evidence and no ledger change: the same snapshot is assessed now.
    second = await gate.review_brief()
    assert second["outcome"] == "review_ready"
    assert "assessment call failed" not in gate.latest_brief()["body"]
    assert (second["revision"], second["latest_evidence_seq"]) == (first["revision"], first["latest_evidence_seq"])
    assert second["assessment_error"] == ""
    assert "assessment call failed" not in second["reminder"]
    assert second["requirement_statuses"]["met"] == ["R1"]
    assert model.calls.count(_ASSESSMENT) == 2

    # Positive control: a completed assessment of the snapshot is reused, not asked for again.
    third = await gate.review_brief()
    assert third["assessment_error"] == ""
    assert third["requirement_statuses"]["met"] == ["R1"]
    assert model.calls.count(_ASSESSMENT) == 2


async def test_failed_assessment_is_asked_again_after_the_session_reopens(tmp_path):
    root = tmp_path.resolve()
    model = FailingModel("timeout", failing_calls=frozenset({1}))
    _, _, first = await _reviewed(root, model)
    assert first["assessment_error"] == "timeout"

    gate, session = await open_gate(root, model)
    result = await gate.review_brief()

    assert result["assessment_error"] == ""
    assert _status(session) == "met"
    assert model.calls.count(_ASSESSMENT) == 2


async def test_each_review_retries_while_the_assessment_keeps_failing(tmp_path):
    model = FailingModel("timeout", failing_calls=frozenset({1, 2}))
    gate, session, first = await _reviewed(tmp_path.resolve(), model)
    second = await gate.review_brief()

    assert (first["assessment_error"], second["assessment_error"]) == ("timeout", "timeout")
    assert first["outcome"] == second["outcome"] == "review_incomplete"
    assert "next_action" not in second
    assert "stop retrying" in second["next_check"]
    assert _status(session) == ""
    assert model.calls.count(_ASSESSMENT) == 2

    third = await gate.review_brief()
    assert third["assessment_error"] == ""
    assert _status(session) == "met"
    assert model.calls.count(_ASSESSMENT) == 3


class PartialModel(FailingModel):
    """Leaves R1 open with a check to run, on every assessment call that does not fail."""

    async def complete(self, *, response_schema, **kwargs):
        reply = await super().complete(response_schema=response_schema, **kwargs)
        if response_schema["title"] != _ASSESSMENT or self.calls.count(_ASSESSMENT) in self.failing_calls:
            return reply
        row = json.loads(reply.text)["assessments"][0] | {"status": "partial", "check": "Run the empty-list case."}
        return ModelReply(json.dumps({"assessments": [row]}))


async def _masked_run(session, step):
    """A run whose command status says nothing about the tests."""
    await record_observation(
        session.evidence,
        ToolObservation(
            tool_name="bash",
            tool_kind="shell",
            arguments={"command": "pytest test_total.py; echo done"},
            result="1 passed",
            exit_code=0,
            step=step,
        ),
    )


async def test_failed_reassessment_after_change_is_asked_again(tmp_path):
    """An unchanged review needs no inspection. New work can require another assessment."""
    model = PartialModel("timeout", failing_calls=frozenset({2}))
    gate, session, first = await _reviewed(tmp_path.resolve(), model)
    assert first["requirement_statuses"]["partial"] == ["R1"]
    assert not session.needs_assessment("R1")  # a standing status: an ordinary review does not ask again
    assert (await gate.review_brief())["assessment"]["partial"] == 1
    assert model.calls.count(_ASSESSMENT) == 1
    await record_edit(session, "test_other.py", step=2)

    resumed = await gate.review_brief()
    assert resumed["outcome"] == "review_incomplete"
    assert resumed["failed_assessment_ids"] == ["R1"]
    assert resumed["requirement_statuses"]["partial"] == ["R1"]
    assert resumed["next_action"] == {"tool": "review_brief"}
    assert resumed["assessment_error"] == "timeout"
    assert model.calls.count(_ASSESSMENT) == 2

    again = await gate.review_brief()
    assert again["assessment_error"] == ""
    assert model.calls.count(_ASSESSMENT) == 3

    # Positive control: the successful retry is cached.
    await gate.review_brief()
    assert model.calls.count(_ASSESSMENT) == 3


async def test_failed_assessment_does_not_count_as_a_review_without_progress(tmp_path):
    model = PartialModel("timeout", failing_calls=frozenset({2}))
    gate, session = await open_gate(tmp_path.resolve(), model)
    await session.goals.replace(GoalState("Fix total", (GoalConclusion("Return the total.", tag="criteria"),)))
    await _masked_run(session, 1)
    await gate.automatic_brief()
    first = await gate.review_brief()
    assert (first["outcome"], first["assessment_error"]) == ("review_ready", "")
    assert first["requirement_statuses"]["partial"] == ["R1"]
    assert model.calls.count(_ASSESSMENT) == 1

    # A test edit requires reassessment. The assessment call itself fails.
    await record_edit(session, "test_total.py", step=2)
    failed = await gate.review_brief()
    assert failed["assessment_error"] == "timeout"
    assert "Call review_brief() once more" in failed["reminder"]
    assert gate.state()[STATE]["reviews"][-1]["unchanged"] is False

    # The retry is the review that follows the new evidence: only now are the same open items no progress.
    retried = await gate.review_brief()
    assert retried["assessment_error"] == ""
    assert model.calls.count(_ASSESSMENT) == 3
    assert gate.state()[STATE]["reviews"][-1]["unchanged"] is True
