# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shared doubles and builders for the Brief plugin tests."""

# ruff: noqa: S101 - pytest assertions in the standalone plugin test directory.

from __future__ import annotations

import json

from plugins.brief.scripts.brief.adapters.session.config import load_brief_options
from plugins.brief.scripts.brief.adapters.session.storage import Artifacts
from plugins.brief.scripts.brief.implementation.gate.controller import BriefGate
from plugins.brief.scripts.brief.implementation.ports import ModelReply
from plugins.brief.scripts.brief.implementation.task_contract.models import GoalConclusion, GoalState


class RecordedModel:
    def __init__(self):
        self.calls = []

    async def complete(self, *, response_schema, **_):
        title = response_schema["title"]
        self.calls.append(title)
        if title == "ClaimMaintenanceDelta":
            first = self.calls.count(title) == 1
            claim = {
                "statement": "pytest test_total.py passed.",
                "kind": "observation",
                "dependency_files": ["test_total.py"],
                "evidence_refs": ["E-001"],
                "evidence_digest": "1 passed",
                "assumes_external_provision": False,
            }
            delta = {
                "new_claims": [claim] if first else [],
                "augment": [],
                "merge": [],
                "deactivate": [],
                "conflicts": [],
                "contradiction_scan": [],
                "coverage_retractions": [],
                "requirement_coverage": [{"requirement_id": "R1", "covered_by": ["<new:0>"] if first else []}],
            }
            return ModelReply(json.dumps(delta))
        if title == "RequirementCheck":
            return ModelReply('{"checks":[]}')
        assert title == "BriefRequirementAssessment"
        # Repeat the old citation even after an edit. Only the link should be dropped.
        row = verdict("R1", "met", ["C-001"])
        return ModelReply(json.dumps({"assessments": [row]}))


def claim(statement, evidence, files):
    """A Claim as the maintenance model proposes it."""
    return {
        "statement": statement,
        "kind": "observation",
        "dependency_files": list(files),
        "evidence_refs": list(evidence),
        "evidence_digest": statement,
        "assumes_external_provision": False,
    }


def delta(*, claims=(), augment=(), coverage=None):
    """One maintenance reply; ``coverage`` maps a requirement to the Claims it links (``<new:N>`` or C-IDs)."""
    return {
        "new_claims": list(claims),
        "augment": list(augment),
        "merge": [],
        "deactivate": [],
        "conflicts": [],
        "contradiction_scan": [],
        "coverage_retractions": [],
        "requirement_coverage": [
            {"requirement_id": key, "covered_by": list(ids)} for key, ids in (coverage or {}).items()
        ],
    }


def with_every_requirement(reply, seen):
    """A maintenance reply must carry a row for each requirement: add an empty one for those it left out.

    ``seen`` collects the requirement IDs of earlier replies. A reply without a requirement's row is
    saved only in part, and the review then reports unresolved maintenance.
    """
    rows = reply["requirement_coverage"]
    seen.update(row["requirement_id"] for row in rows)
    named = {row["requirement_id"] for row in rows}
    extra = [{"requirement_id": key, "covered_by": []} for key in sorted(seen - named)]
    return reply | {"requirement_coverage": [*rows, *extra]}


def verdict(requirement, status, refs, *, check="", about="behaviour"):
    """One row of the assessment model's answer."""
    return {
        "id": requirement,
        "about": about,
        "status": status,
        "why": f"{requirement} is {status}",
        "check": check,
        "refs": list(refs),
    }


class ScriptedModel:
    """Answers from a script: one maintenance reply per call, then empty ones; the assessment rows as given.

    ``verdicts`` is the answer to every assessment call. Each call's requested IDs are kept in
    ``asked``, read from the schema the session sends, so a test can tell which requirements it sent.
    """

    def __init__(self, deltas=(), verdicts=()):
        self.calls = []
        self.deltas = list(deltas)
        self.verdicts = list(verdicts)
        self.asked = []
        self.requirements = set()

    async def complete(self, *, response_schema, user_prompt="", **_):
        title = response_schema["title"]
        self.calls.append(title)
        if title == "ClaimMaintenanceDelta":
            reply = self.deltas.pop(0) if self.deltas else delta()
            return ModelReply(json.dumps(with_every_requirement(reply, self.requirements)))
        if title == "RequirementCheck":
            return ModelReply('{"checks":[]}')
        assert title == "BriefRequirementAssessment"
        self.asked.append(user_prompt)
        return ModelReply(json.dumps({"assessments": self.verdicts}))


async def open_gate(root, model):
    options = load_brief_options(root)
    options.pop("delivery_mode")
    options.pop("turn_budget_calls")
    options.pop("turn_budget_tokens")
    gate = BriefGate(
        directory=root / "session", cwd=root, session_id="test", model=model, artifacts=Artifacts(), **options
    )
    gate.standalone = True
    gate.bind()
    return gate, await gate.ready()


async def record_test_run(session, *, step=1):
    """One goal with requirement R1 and one passing run of its test file."""
    if not session.goals.snapshot().description:
        await session.goals.replace(GoalState("Fix total", (GoalConclusion("Return the total.", tag="criteria"),)))
    await session.evidence.record(
        kind="test",
        outcome="ok",
        tool_name="bash",
        tool_kind="shell",
        action_class="test",
        exit_code=0,
        step=step,
        target="pytest test_total.py",
        summary="1 passed",
        excerpt="1 passed",
        raw_result="1 passed",
        files=("test_total.py",),
    )


async def set_requirements(session, *texts):
    """One goal whose requirements are R1, R2, … in the order given."""
    await session.goals.replace(GoalState("Fix total", tuple(GoalConclusion(text, tag="criteria") for text in texts)))


async def record_run(session, *, step, target="pytest test_total.py", files=("test_total.py",), passed=True):
    """One test run as the recorder stores it: a failed run is an error record of class test."""
    summary = "1 passed" if passed else "1 failed"
    await session.evidence.record(
        kind="test" if passed else "error",
        outcome="ok" if passed else "error",
        tool_name="bash",
        tool_kind="shell",
        action_class="test",
        exit_code=0 if passed else 1,
        step=step,
        target=target,
        summary=summary,
        excerpt=summary,
        raw_result=summary,
        files=files,
    )


async def record_edit(session, path, *, step):
    await session.evidence.record(
        kind="change", outcome="ok", tool_name="edit", step=step, target=path, summary="changed", files=(path,)
    )


async def review(gate):
    """Review, following each inspection the review asks for first, as the agent does."""
    for _ in range(4):
        result = await gate.review_brief()
        if result["outcome"] != "needs_inspect":
            return result
        refs = result["next_action"]["refs"]
        await gate.inspect(refs)
        gate.confirm_inspection(refs)
        gate.begin_request()
    raise AssertionError("the review kept asking for an inspection")
