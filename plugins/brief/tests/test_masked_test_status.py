# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Test result reuse requires a reliable exit status, independently of the model verdict."""

# ruff: noqa: S101 - pytest assertions in the standalone plugin test directory.

from __future__ import annotations

import pytest
from brief_testing import RecordedModel, open_gate
from plugins.brief.scripts.brief.implementation.claims.coverage import inspection_candidates
from plugins.brief.scripts.brief.implementation.evidence.observation import ToolObservation, record_observation
from plugins.brief.scripts.brief.implementation.task_contract.models import GoalConclusion, GoalState


async def _review_after(root, command, output, *, exit_code=0, pipefail=False):
    """Record one shell call as the host reports it, then maintain and review; the model always answers met."""
    gate, session = await open_gate(root, RecordedModel())
    await session.goals.replace(GoalState("Fix total", (GoalConclusion("Return the total.", tag="criteria"),)))
    await record_observation(
        session.evidence,
        ToolObservation(
            tool_name="bash",
            tool_kind="shell",
            arguments={"command": command},
            result=output,
            exit_code=exit_code,
            step=1,
            shell_pipefail=pipefail,
        ),
    )
    await gate.automatic_brief()
    result = await gate.review_brief()
    for _ in range(3):
        if result["outcome"] != "needs_inspect":
            break
        refs = result["next_action"]["refs"]
        await gate.inspect(refs)
        gate.confirm_inspection(refs)
        result = await gate.review_brief()
    assert result["outcome"] == "review_ready"
    coverage = session.current_claims().state.requirement_coverage["R1"]
    return session.evidence.snapshot()[-1], coverage.assessed, result


@pytest.mark.parametrize("command", ["pytest test_total.py; echo done", "pytest test_total.py || true"])
@pytest.mark.parametrize("output", ["1 failed", "1 passed"])
async def test_masked_status_does_not_override_the_verdict(tmp_path, command, output):
    record, assessed, result = await _review_after(tmp_path.resolve(), command, output)

    # Exit code 0 is the shell's: the record is a test attempt, not a passing run.
    assert (record.kind, record.action_class, record.outcome, record.exit_code) == ("test", "other", "ok", 0)
    assert assessed == "met"
    assert not result["open_items"]
    assert "passed_checks" not in result


@pytest.mark.parametrize(
    ("command", "output", "pipefail"),
    [
        ("pytest test_total.py", "1 passed", False),
        ("pytest test_total.py | tail -5", "1 passed", True),
        ('pytest test_total.py; echo "EXIT=$?"', "1 passed\nEXIT=0", False),
    ],
    ids=["plain", "pipefail", "printed-status"],
)
async def test_run_with_proven_status_still_settles_met(tmp_path, command, output, pipefail):
    record, assessed, result = await _review_after(tmp_path.resolve(), command, output, pipefail=pipefail)

    assert (record.kind, record.action_class) == ("test", "test")
    assert assessed == "met"
    assert not result["open_items"]


async def test_failed_run_is_recorded_as_an_error(tmp_path):
    record, assessed, _ = await _review_after(tmp_path.resolve(), "pytest test_total.py", "1 failed", exit_code=1)

    assert record.kind == "error"
    assert assessed == "met"


@pytest.mark.parametrize(
    ("command", "pipefail", "reusable"),
    [
        ("pytest test_total.py; echo done", False, False),
        ("pytest test_total.py || true", False, False),
        ("pytest test_total.py | tail -5", False, False),
        ("pytest test_total.py | tail -5", True, True),
        ("pytest test_total.py", False, True),
    ],
)
async def test_named_pass_needs_the_test_runners_status(tmp_path, command, pipefail, reusable):
    name = "test_total.py::test_total"
    output = f"{name} PASSED\n1 passed"
    record, assessed, result = await _review_after(tmp_path.resolve(), command, output, pipefail=pipefail)
    assert assessed == "met"
    assert bool(inspection_candidates("test_total", None, [record])) is reusable
    if reusable:
        assert result["passed_checks"] == {"E-001": [name]}
        assert "reuse" in result
    else:
        assert "passed_checks" not in result and "reuse" not in result
        assert not result["open_items"]


async def test_masked_mixed_result_is_preserved_but_never_supplies_test_names(tmp_path):
    gate, session = await open_gate(tmp_path.resolve(), RecordedModel())
    await session.goals.replace(GoalState("Fix total", (GoalConclusion("Return the total.", tag="criteria"),)))
    await record_observation(
        session.evidence,
        ToolObservation(
            tool_name="bash",
            tool_kind="shell",
            arguments={"command": "pytest test_total.py || true"},
            result="test_total.py::test_total PASSED\ntest_total.py::test_empty FAILED\n1 failed, 1 passed",
            exit_code=0,
            step=1,
        ),
    )
    await gate.automatic_brief()
    assert not await session.reusable_checks()
    evidence = (await session._assessment_evidence({"E-001"}, []))["E-001"]
    assert "1 failed" in evidence["output_end"]
    assert not evidence["tests"] and "verified_test_files" not in evidence
    assert "Recorded checks to inspect" not in await gate.inspect(["R1"])
    assert "1 failed" in await gate.inspect(["E-001"])
