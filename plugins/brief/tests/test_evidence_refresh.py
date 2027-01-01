# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Changes affect the evidence for a verdict. The next review owns the verdict."""

# ruff: noqa: S101 - pytest assertions in the standalone plugin test directory.

from __future__ import annotations

import asyncio
import json
import sys

import pytest
from brief_testing import ScriptedModel, claim, delta, open_gate, review, set_requirements, verdict
from plugins.brief.scripts.brief.implementation.briefing.failures import failed_check_reviews
from plugins.brief.scripts.brief.implementation.claims.inspection import ClaimInspector
from plugins.brief.scripts.brief.implementation.claims.models import (
    ClaimRecord,
    ClaimSnapshot,
    ClaimState,
    RequirementCoverage,
    serialize_claims,
)
from plugins.brief.scripts.brief.implementation.claims.store import ClaimDelta, ClaimStore
from plugins.brief.scripts.brief.implementation.evidence import observation
from plugins.brief.scripts.brief.implementation.evidence.models import MAX_EVIDENCE_FILES
from plugins.brief.scripts.brief.implementation.evidence.observation import ToolObservation, record_observation
from plugins.brief.scripts.brief.implementation.evidence.semantics import read_coverage
from plugins.brief.scripts.brief.implementation.evidence.tracker import EvidenceTracker
from plugins.brief.scripts.brief.implementation.model_calls.policy import ModelCallError
from plugins.brief.scripts.brief.implementation.ports import ModelReply
from plugins.brief.scripts.brief.implementation.task_contract.models import GoalConclusion, GoalState


def shell(command, code=0, output=""):
    return ToolObservation("bash", "shell", {"command": command}, result=output, exit_code=code, failed=bool(code))


@pytest.mark.parametrize(
    "command",
    [
        "git status --short",
        "cd .\ngit status --short",
        "git status --short 2>&1 | cat",
        "git status --porcelain=v2",
        "git status -z",
        "git -c color.status=no status",
        "git status -s",
        "git status --porcelain",
    ],
)
async def test_empty_repository_snapshot_needs_one_new_review_after_write(tmp_path, command):
    model = ScriptedModel(
        [delta(claims=[claim("Clean tree", ["E-001"], [])], coverage={"R1": ["<new:0>"]})],
        [verdict("R1", "met", ["C-001"])],
    )
    gate, session = await open_gate(tmp_path, model)
    await set_requirements(session, "Leave a clean working tree")
    await record_observation(session.evidence, shell(command))
    await gate.update_brief()
    assert (await review(gate))["requirement_statuses"]["met"] == ["R1"]
    assert len(model.asked) == 1
    await record_observation(session.evidence, ToolObservation("edit_file", "filesystem.write", {"path": "new.txt"}))
    await gate.update_brief()
    model.verdicts = [verdict("R1", "met", [])]
    assert (await review(gate))["requirement_statuses"]["met"] == ["R1"]
    await review(gate)
    assert len(model.asked) == 2


@pytest.mark.parametrize(
    ("command", "output"), [("git status --short -- total.py", ""), ("git status -s", " M total.py")]
)
async def test_status_of_one_path_or_dirty_tree_does_not_expire_after_unrelated_write(tmp_path, command, output):
    model = ScriptedModel([delta(claims=[claim("Observed total.py", ["E-001"], [])], coverage={"R1": ["<new:0>"]})])
    gate, session = await open_gate(tmp_path, model)
    await set_requirements(session, "Check total.py")
    await record_observation(session.evidence, shell(command, 0, output))
    await gate.update_brief()
    assert session.current_claims().state.active_ids == ("C-001",)
    await record_observation(session.evidence, shell("touch other.py"))
    assert session.current_claims().state.active_ids == ("C-001",)


@pytest.mark.parametrize("command", ["python verify.py", "node -e 'check()'"])
async def test_linked_reproduction_failure_reopens_verdict(tmp_path, command):
    model = ScriptedModel(
        [delta(claims=[claim("Passed", ["E-001"], [])], coverage={"R1": ["<new:0>"]})],
        [verdict("R1", "met", ["C-001"])],
    )
    gate, session = await open_gate(tmp_path, model)
    await set_requirements(session, "The latest check must pass")
    await record_observation(session.evidence, shell(command, 0, "OK"))
    await gate.update_brief()
    assert (await review(gate))["requirement_statuses"]["met"] == ["R1"]
    await record_observation(session.evidence, shell(command, 1, "AssertionError"))
    model.deltas.append(delta(claims=[claim("Failed", ["E-002"], [])], coverage={"R1": ["C-001", "<new:0>"]}))
    model.verdicts = [verdict("R1", "partial", ["C-002"], check="Check the assertion")]
    await gate.update_brief()
    assert (await review(gate))["requirement_statuses"]["partial"] == ["R1"]
    await review(gate)
    assert len(model.asked) == 2


@pytest.mark.parametrize(
    "command",
    [
        "git restore -s HEAD a.py 'b c.py'",
        "git checkout v1.2 -- 'b c.py' a.py",
        "touch a.py 'b c.py'",
        "sed -i 's/a/b/' a.py 'b c.py'",
        "sed -i '' -e 's/a/b/' a.py 'b c.py'",
    ],
)
async def test_multi_file_change_records_all_literal_paths(command):
    (edit,) = await record_observation(EvidenceTracker(), shell(command))
    assert set(edit.files) == {"a.py", "b c.py"}
    assert not edit.opaque_write


async def test_restore_with_more_targets_than_the_storage_limit_marks_scope_unknown():
    paths = " ".join(f"file{n}.py" for n in range(MAX_EVIDENCE_FILES + 1))
    (edit,) = await record_observation(EvidenceTracker(), shell(f"git restore -- {paths}"))
    assert edit.opaque_write and len(edit.files) == MAX_EVIDENCE_FILES


async def test_ambiguous_pathspec_is_not_limited_to_last_file():
    (edit,) = await record_observation(EvidenceTracker(), shell("git restore -- 'src/*.py' a.py"))
    assert edit.opaque_write and edit.files == ("a.py",)


@pytest.mark.parametrize(
    ("args", "output", "expected"),
    [
        (
            {"offset": 10, "limit": 11},
            "".join(f"{i}|row\n" for i in range(10, 21))
            + "\n[Showing lines 10-20 of 100. Use offset=21, limit=11 to continue reading if needed.]",
            (10, 20),
        ),
        ({"offset": 99}, "99|a\n100|b\n", (99, 100)),
        ({}, "1|a\n2|b... [truncated]\n\n[Truncated at line 2, file has 10 lines.]", (1, 1)),
        ({"limit": 2}, "unstructured", None),
        ({"offset": 99, "limit": 2}, "last two lines", (99, -1)),
        ({"line_range": [11, 13]}, "region", (11, 13)),
        ({}, "rows\n[Showing lines 1-2000 of 2500. Use offset=2001 to continue.]", (1, 2000)),
    ],
)
async def test_partial_read_uses_only_complete_lines(args, output, expected):
    (read,) = await record_observation(
        EvidenceTracker(), ToolObservation("read_file", "filesystem.read", {"path": "file", **args}, result=output)
    )
    assert not read.read_full and read.read_range == expected


@pytest.mark.parametrize(
    ("command", "freshness"), [("rm f.py", "deleted"), ("git restore -- .", "unknown"), ("cp a.py f.py", "changed")]
)
async def test_reread_does_not_inherit_earlier_file_version(command, freshness):
    tracker = EvidenceTracker()
    await record_observation(tracker, shell("cat f.py"))
    await record_observation(tracker, shell(command))
    assert read_coverage(tracker.snapshot())[0].freshness == freshness
    await record_observation(tracker, shell("head -1 f.py"))
    (read,) = read_coverage(tracker.snapshot())
    assert not read.full and read.ranges == ((1, 1),) and read.freshness == "unchanged"


async def test_failed_runner_with_or_tail_is_visible_without_granting_test_provenance():
    items = await record_observation(EvidenceTracker(), shell("pytest bad.py || exit 1", 1, "1 failed"))
    assert items[0].action_class == "other"
    assert failed_check_reviews(ClaimSnapshot(), items)[0]["evidence_id"] == "E-001"


@pytest.mark.parametrize("result", ["met", "partial", "unverified"])
async def test_new_observation_is_reviewed_independent_of_exit_code(tmp_path, result):
    model = ScriptedModel(
        [delta(claims=[claim("First result", ["E-001"], [])], coverage={"R1": ["<new:0>"]})], [verdict("R1", "met", [])]
    )
    gate, session = await open_gate(tmp_path, model)
    await set_requirements(session, "The report must show a positive value.")
    await record_observation(session.evidence, shell("cat report.txt", 0, "1"))
    await gate.update_brief()
    await review(gate)
    await record_observation(session.evidence, shell("cat report.txt", 0, "0"))
    model.deltas.append(
        delta(
            augment=[{"id": "C-001", "evidence_refs": ["E-002"], "evidence_digest": "The latest value is 0"}],
            coverage={"R1": ["C-001"]},
        )
    )
    model.verdicts = [verdict("R1", result, [], check="" if result == "met" else "Check the report")]
    await gate.update_brief()
    assert (await review(gate))["requirement_statuses"][result] == ["R1"]
    assert "The latest value is 0" in model.asked[-1]
    await review(gate)
    assert len(model.asked) == 2


@pytest.mark.parametrize("order", [("a", "b"), ("b", "a")])
async def test_mixed_pipeline_never_appears_to_be_only_repository_tests(order):
    tracker = EvidenceTracker()
    await record_observation(tracker, ToolObservation("edit_file", "filesystem.write", {"path": "test_b.py"}))
    command = " && ".join(f"pytest test_{name}.py | tail -5" for name in order) + " && cat unrelated.py"
    await record_observation(
        tracker,
        ToolObservation(
            "bash", "shell", {"command": command}, result="1 passed\n1 passed", exit_code=0, shell_pipefail=True
        ),
    )
    assert tracker.snapshot()[-1].action_class == "new_test"
    restored = await EvidenceTracker().restore(tracker.serialize())
    assert set(restored[-1].files) == {"test_a.py", "test_b.py"}
    stages = restored[-1].runner_sources
    assert len(stages) == 2
    for name, stage in zip(order, stages, strict=True):
        assert f"pytest test_{name}.py" in stage
        assert ("new_test:" in stage) == (name == "b")


async def test_expired_script_failure_remains_in_history():
    tracker = EvidenceTracker()
    await record_observation(tracker, ToolObservation("write_file", "filesystem.write", {"path": "check.sh"}))
    items = await record_observation(tracker, shell("bash check.sh", 1, "failed"))
    assert items[-1].action_class == "self_script"
    unlinked = ClaimSnapshot(state=ClaimState(), claims=())
    assert not failed_check_reviews(unlinked, items)
    state = ClaimState(requirement_coverage={"R1": RequirementCoverage(expired_ids=("C-001",))})
    original = ClaimRecord("C-001", "Failed", "observation", "", 2, evidence_refs=("E-002",), needs_refresh=True)
    reviews = failed_check_reviews(ClaimSnapshot(state=ClaimState(), claims=(original,)), items)
    assert [row["evidence_id"] for row in reviews] == ["E-002"]

    store = ClaimStore(evidence_lookup=lambda ref: items[int(ref[2:]) - 1])
    await store.restore(serialize_claims(ClaimSnapshot(state=state, claims=(original,))))
    result = await store.commit(
        ClaimDelta(),
        phase="maintenance",
        evidence_delta_ids=frozenset(),
        processed_evidence_seq=2,
        processed_step=2,
        replace_requirement_coverage=True,
        append_brief=False,
    )
    legacy = serialize_claims(result.snapshot)
    legacy["state"]["historical_requirement_claim_ids"] = ["C-001"]
    restored = await store.restore(legacy)
    assert not restored.state.requirement_coverage and not restored.state.active_ids
    assert "historical_requirement_claim_ids" not in serialize_claims(restored)["state"]
    assert [row["evidence_id"] for row in failed_check_reviews(restored, items)] == ["E-002"]


async def test_chinese_questions_fall_back_to_words_and_keep_exact_file_lookup(tmp_path):
    class Offline:
        async def complete(self, **kwargs):
            raise ModelCallError("provider_error")

    gate, session = await open_gate(tmp_path, Offline())
    await session.goals.replace(
        GoalState(
            "Login",
            (
                GoalConclusion("禁止空密码登录", tag="criteria"),
                GoalConclusion("仅限本地操作", tag="constraint"),
            ),
        )
    )
    await record_observation(session.evidence, shell("cat src/登录.py", 0, "saffron"))
    for question in ("禁止空密码登录", "上次读过src/登录.py吗\uff1f", "检查过src/登录.py", "src/登录.py?"):
        text = await gate.inspect([question])
        assert "matched by keyword" in text and "- R1:" in text
        assert "requirements, constraints and active Claims only" in text and "failure_review" not in text
    text = await gate.inspect(["仅限本地操作"])
    assert "matched by keyword" in text and "- K1: 仅限本地操作" in text
    assert "Open constraints: 1/1 (K1)" in text
    text = await gate.inspect(["saffron"])
    assert "No requirement, constraint or active Claim matched" in text and "E-001" not in text
    assert "仅限本地操作" in await gate.inspect(["K1"])
    assert "E-001" in await gate.inspect(["src/登录.py"])
    for missing in ("missing.py", "docs/不存在.md", "缺失/文件.py"):
        assert "not found: no recorded evidence" in await gate.inspect([missing])
    assert "saffron" in await gate.inspect(["E-001"])


async def test_question_candidates_exclude_raw_evidence_and_stale_claims_before_maintenance(tmp_path):
    inputs = []

    class SearchModel(ScriptedModel):
        async def complete(self, *, response_schema, user_prompt="", **kwargs):
            if response_schema["title"] != "BriefRecordSearch":
                return await super().complete(response_schema=response_schema, user_prompt=user_prompt, **kwargs)
            inputs.append(json.loads(user_prompt)["candidates"])
            matches = [
                {"id": "C-001", "why": "addition"},
                {"id": "E-001", "why": "forbidden"},
                {"id": "K1", "why": "deployment restriction"},
            ]
            if len(inputs) == 1:
                matches.append({"id": "R1", "why": "sum requirement"})
            return ModelReply(json.dumps({"matches": matches}))

    model = SearchModel([delta(claims=[claim("Sum", ["E-001"], ["total.py"])], coverage={"R1": ["<new:0>"]})])
    gate, session = await open_gate(tmp_path, model)
    await set_requirements(session, "Return the sum")
    await record_observation(session.evidence, shell("cat total.py", 0, "private output"))
    await gate.update_brief()
    await session.goals.replace(
        GoalState(
            "Fix total",
            (
                GoalConclusion("Return the sum", tag="criteria"),
                GoalConclusion("Do not deploy", tag="constraint"),
            ),
        )
    )
    text = await gate.inspect(["Sum?"])
    assert inputs[-1] == {"R1": "Return the sum", "K1": "Do not deploy", "C-001": "Sum"}
    assert "- C-001: Sum" in text and "Match: addition" in text
    assert "- R1: Return the sum" in text and "Not yet reviewed" in text
    assert "- K1: Do not deploy [Not yet reviewed]" in text
    assert "Covered by:" not in text
    assert all(word not in text for word in ("forbidden", "E-001", "Evidence", "cat total.py", "private output"))
    assert "E-001" in await gate.inspect(["C-001"])
    await record_observation(session.evidence, shell("touch total.py"))
    text = await gate.inspect(["Sum?"])
    assert set(inputs[-1]) == {"R1", "K1"} and "- K1: Do not deploy" in text
    assert "C-001" not in text and "E-001" not in text
    assert "requirements, constraints and active Claims only" in text and "failure_review" not in text
    assert "C-001" in await gate.inspect(["claims"])
    assert "private output" in await gate.inspect(["E-001"])


@pytest.mark.parametrize("cancel", [True, False])
async def test_git_probe_reaps_its_child_on_timeout_or_cancellation(tmp_path, monkeypatch, cancel):
    started = asyncio.Event()
    launch = asyncio.create_subprocess_exec
    wait_for = asyncio.wait_for
    children = []

    async def spawn(*args, **kwargs):
        child = await launch(sys.executable, "-c", "import time; time.sleep(30)", **kwargs)
        children.append(child)
        started.set()
        return child

    async def short_timeout(awaitable, timeout):
        return await wait_for(awaitable, 0.01)

    monkeypatch.setattr(observation.asyncio, "create_subprocess_exec", spawn)
    if not cancel:
        monkeypatch.setattr(observation.asyncio, "wait_for", short_timeout)
    task = asyncio.create_task(observation._git_dirty_paths(str(tmp_path)))
    try:
        await wait_for(started.wait(), 5)
        if cancel:
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        else:
            assert await task == frozenset()
        assert children[0].returncode is not None
    finally:
        for child in children:
            if child.returncode is None:
                child.kill()
                await child.wait()


async def test_deleted_file_freshness_changes_when_recreated():
    tracker = EvidenceTracker()
    await record_observation(tracker, shell("cat f.py"))
    await record_observation(tracker, shell("rm f.py"))
    assert read_coverage(tracker.snapshot())[0].freshness == "deleted"
    await record_observation(tracker, shell("touch f.py"))
    assert read_coverage(tracker.snapshot())[0].freshness == "changed"


async def test_search_has_no_candidate_cutoff_for_current_claims(tmp_path):
    _, session = await open_gate(tmp_path, ScriptedModel())
    await set_requirements(session, "Check every group")
    claims = tuple(ClaimRecord(f"C-{n:03}", f"Group {n}", "observation", "", n) for n in range(1, 46))
    active = tuple(item.id for item in claims[:-1])
    snapshot = ClaimSnapshot(state=ClaimState(active_ids=active), claims=claims)
    inspector = ClaimInspector(session.claims, session.evidence, session.goals, None, snapshot=snapshot)
    assert set(inspector._search_candidates()) == {"R1", *active}


@pytest.mark.parametrize(("count", "expected"), [(100, None), (2, (1, 2))])
async def test_limit_uses_the_host_file_header_and_returned_lines(count, expected):
    output = "File: total.py (100 lines, 500 chars)\n" + "".join(f"{i}|line\n" for i in range(1, count + 1))
    (read,) = await record_observation(
        EvidenceTracker(),
        ToolObservation("read_file", "filesystem.read", {"path": "total.py", "limit": 2000}, result=output),
    )
    assert read.read_full is (count == 100)
    assert read.read_range == expected


async def test_cancellation_bounds_cleanup_when_another_process_keeps_stdout_open(monkeypatch):
    started = asyncio.Event()

    class Child:
        returncode = None

        def kill(self):
            self.returncode = -1

        async def communicate(self):
            started.set()
            await asyncio.Event().wait()

    child = Child()

    async def spawn(*args, **kwargs):
        return child

    monkeypatch.setattr(observation.asyncio, "create_subprocess_exec", spawn)
    task = asyncio.create_task(observation._git_dirty_paths("."))
    await asyncio.wait_for(started.wait(), 2)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, 2)
    assert child.returncode == -1
