# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Exercise review freshness through the queue, the requirement model, and the saved UI."""

# ruff: noqa: S101 - standalone pytest tests.

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import pytest
from brief_testing import ScriptedModel, claim, delta, open_gate, record_run, review, set_requirements, verdict
from plugins.brief import status
from plugins.brief.scripts.brief.adapters.ui.commands import status_report, status_snapshot
from plugins.brief.scripts.brief.implementation.evidence import observation
from plugins.brief.scripts.brief.implementation.evidence.observation import ToolObservation
from plugins.brief.scripts.brief.implementation.gate.controller import STATE
from plugins.brief.scripts.brief.implementation.model_calls.policy import ModelCallError
from plugins.brief.scripts.brief.implementation.ports import ModelReply
from plugins.brief.scripts.brief.implementation.review import claim_sources
from plugins.brief.scripts.brief.implementation.task_contract.extraction import requirement_entries

_TASK = "total() must return the sum of its arguments."
_CONSTRAINTS = ("Add CHANGELOG.md.", "Do not modify Python source files.")


def _contract(*, requirements=(), constraints=()):
    def rows(prefix, texts):
        return [{"id": f"{prefix}{n}", "text": text, "reference_derived": False} for n, text in enumerate(texts, 1)]

    return {
        "goal": " ".join(constraints) or _TASK,
        "requirements": rows("R", requirements),
        "constraints": rows("K", constraints),
        "signature_changes": [],
    }


class _Model(ScriptedModel):
    def __init__(self, *contracts):
        super().__init__(verdicts=[verdict("R1", "met", ["C-001"])])
        self.contracts = list(contracts)
        self.fail = ""
        self.pause = None

    async def complete(self, *, response_schema, **kwargs):
        title = response_schema["title"]
        if title == "IssueRequirementExtraction":
            self.calls.append(title)
            answer = self.contracts.pop(0)
            if answer is None:
                raise ModelCallError("provider_error")
            return ModelReply(json.dumps(answer))
        if title == self.fail:
            raise ModelCallError("provider_error")
        if title == "BriefRequirementAssessment" and self.pause:
            entered, resume = self.pause
            entered.set()
            await resume.wait()
        return await super().complete(response_schema=response_schema, **kwargs)


def _write(step):
    return ToolObservation("write_file", "filesystem.write", {"path": "total.py"}, result="ok", step=step)


def _report(gate):
    return status_report(status_snapshot(SimpleNamespace(gate=gate, model=SimpleNamespace(maintenance_notice=""))))


@pytest.mark.parametrize("retry", [False, True])
async def test_no_items_cannot_complete_a_review(tmp_path, retry):
    model = _Model(*([None] if retry else []), _contract())
    gate, _ = await open_gate(tmp_path, model)
    gate.capture_user_input("m1", _TASK)
    gate.observe(_write(1))
    result = await review(gate)
    assert result["outcome"] == "review_incomplete"
    assert "Reuse current" not in str(result)
    assert not model.asked
    assert gate.requirements_missing(await gate.ready())


@pytest.mark.parametrize("bad", [None, _contract()])
async def test_failed_refresh_retains_last_contract_but_prevents_reuse(tmp_path, bad):
    model = _Model(_contract(requirements=[_TASK]), bad, bad, bad)
    gate, _ = await open_gate(tmp_path, model)
    gate.capture_user_input("m1", _TASK)
    gate.observe(_write(1))
    assert (await review(gate))["assessment"]["met"] == 1
    gate.capture_user_input("m2", "Add tests too.")
    result = await gate.update_requirements()
    assert result["outcome"] == "requirements_incomplete" and "Retry once" in result["next_step"]
    gate, session = await open_gate(tmp_path, model)
    assert gate.requirements_missing(session)
    assert "Reuse current" not in gate.latest_brief()["body"]
    assert requirement_entries(session.goals.snapshot()) == (("R1", _TASK),)
    assert session.claims.snapshot().state.requirement_status["R1"].status == "met"
    assert (await gate.update_requirements())["next_step"].startswith("Continue")
    assert (await review(gate))["outcome"] == "review_incomplete"


async def test_constraint_only_contract_is_reviewable_once(tmp_path):
    model = _Model(_contract(constraints=_CONSTRAINTS))
    model.requirements = {"K1", "K2"}
    model.verdicts = [verdict(key, "met", []) for key in sorted(model.requirements)]
    gate, _ = await open_gate(tmp_path, model)
    gate.capture_user_input("m1", " ".join(_CONSTRAINTS))
    for _ in range(2):
        assert (await gate.update_requirements())["outcome"] == "requirements_ready"
    assert (await review(gate))["requirement_statuses"]["met"] == ["K1", "K2"]
    assert model.calls.count("IssueRequirementExtraction") == 1


async def test_contract_recovery_respects_later_instructions(tmp_path):
    model = _Model(None, _contract(requirements=[_TASK]))
    gate, _ = await open_gate(tmp_path, model)
    gate.capture_user_input("m1", "Explain the bug in total.py. Do not edit any files yet.")
    gate.capture_user_input("m2", "Now fix it. " + _TASK)
    gate.observe(_write(1))
    assert (await review(gate))["requirement_statuses"]["met"] == ["R1"]
    assert requirement_entries((await gate.ready()).goals.snapshot()) == (("R1", _TASK),)
    assert "Do not edit" not in gate.latest_brief()["body"]


async def _passing(root, *, automatic=False):
    if automatic:
        (root / "brief.json").write_text('{"auto_update_requirement_status":true}', encoding="utf-8")
    model = _Model()
    model.deltas.append(delta(claims=[claim("Passed", ["E-001"], [])], coverage={"R1": ["<new:0>"]}))
    gate, session = await open_gate(root, model)
    await set_requirements(session, "The latest test must pass.")
    await record_run(session, step=1)
    await gate.update_brief()
    if not automatic:
        await review(gate)
    assert len(model.asked) == 1
    return model, gate, session


@pytest.mark.parametrize("automatic", [False, True])
async def test_failed_reassessment_marks_all_views_until_success(tmp_path, automatic):
    model, gate, session = await _passing(tmp_path, automatic=automatic)
    await record_run(session, step=2, passed=False)
    model.deltas.append(delta(claims=[claim("Failed", ["E-002"], [])], coverage={"R1": ["C-001", "<new:0>"]}))
    model.fail = "BriefRequirementAssessment"
    result = await gate.update_brief() if automatic else await review(gate)
    assert "provider_error" in str(result) and "reuse" not in result
    assert "Reuse current" not in gate.latest_brief()["body"]
    saved = status.snapshot(tmp_path / "session")
    assert saved["pending_review"] == {"R1": "new_evidence"}
    assert saved["assessment_errors"] == {"R1": "provider_error"}
    assert saved["assessments"] == {"R1": "met"}
    gate, session = await open_gate(tmp_path, model)
    for view in (_report(gate), await gate.inspect(["R1"]), gate.latest_brief()["body"]):
        assert "pending review" in view.lower() and "provider_error" in view
        assert "no evidence change recorded" not in view
    model.fail = ""
    model.verdicts = [verdict("R1", "partial", ["E-002"], check="Fix the failing case.")]
    assert (await review(gate))["assessment"]["partial"] == 1
    assert not session.current_claims().state.pending_review
    assert "provider_error" not in _report(gate)


@pytest.mark.parametrize("maintenance_error", [False, True])
@pytest.mark.parametrize("decision", ["partial", "met"])
async def test_unlinked_rerun_reaches_reviewer_without_prescribing_a_verdict(tmp_path, maintenance_error, decision):
    model, gate, session = await _passing(tmp_path)
    if maintenance_error:
        model.fail = "ClaimMaintenanceDelta"
    await record_run(session, step=2, passed=False)
    model.verdicts = [verdict("R1", decision, ["E-002"], check="Check result.")]
    result = await review(gate)
    assert len(model.asked) == 2
    latest = json.loads(model.asked[-1])["recent_checks"]["E-002"]
    assert (latest["target"], latest["outcome"], latest["exit_code"]) == ("pytest test_total.py", "error", 1)
    assert result["assessment"][decision] == 1
    assert "E-002" in session.claims.snapshot().state.requirement_status["R1"].evidence_refs
    model.fail = ""
    await review(gate)
    assert len(model.asked) == 2


@pytest.mark.parametrize("cwd,target", [("", "pytest unrelated.py"), ("other", "pytest test_total.py")])
@pytest.mark.parametrize("maintenance_error", [False, True])
async def test_unrelated_failure_does_not_force_reassessment(tmp_path, cwd, target, maintenance_error):
    model, gate, session = await _passing(tmp_path)
    if maintenance_error:
        model.fail = "ClaimMaintenanceDelta"
    await session.evidence.record(
        kind="error",
        outcome="error",
        tool_name="bash",
        tool_kind="shell",
        target=target,
        action_class="test",
        working_dir=cwd,
        step=2,
        exit_code=1,
    )
    result = await review(gate)
    assert len(model.asked) == 1 and result["assessment"]["met"] == 1


async def test_write_queued_during_assessment_blocks_stale_verdict(tmp_path):
    model = _Model()
    gate, session = await open_gate(tmp_path, model)
    await set_requirements(session, _TASK)
    gate.save()
    gate.observe(_write(1))
    entered, resume = model.pause = asyncio.Event(), asyncio.Event()
    task = asyncio.create_task(review(gate))
    await asyncio.wait_for(entered.wait(), timeout=3)
    gate.observe(_write(2))
    assert "Showing previous status" in _report(gate)
    resume.set()
    result = await task
    assert result["outcome"] == "review_incomplete"
    assert result["pending_evidence_steps"] == 1 and result["assessment"]["met"] == 0
    assert not session.claims.snapshot().state.requirement_status
    assert (await review(gate))["assessment"]["met"] == 1


async def test_cancelled_compound_observation_publishes_each_stage_once(tmp_path, monkeypatch):
    gate, session = await open_gate(tmp_path, _Model())
    item = ToolObservation(
        "bash",
        "shell",
        {"command": "cp fixed.py total.py && pytest -q test_total.py"},
        working_dir=str(tmp_path),
        result="1 passed",
        step=1,
        exit_code=0,
    )
    gate.observe(item)
    entered = asyncio.Event()

    async def wait_for_cancel(_):
        entered.set()
        await asyncio.Event().wait()

    with monkeypatch.context() as patch:
        patch.setattr(observation, "_git_dirty_paths", wait_for_cancel)
        task = asyncio.create_task(gate.flush_observations(session))
        await asyncio.wait_for(entered.wait(), timeout=3)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert not session.evidence.snapshot() and len(gate.state()[STATE]["pending"]) == 1
    await gate.flush_observations(session)
    gate.observe(item)
    await gate.flush_observations(session)
    _, restored = await open_gate(tmp_path, _Model())
    assert [row.kind for row in restored.evidence.snapshot()] == ["change", "test"] * 2


async def _switched(root):
    model = _Model(_contract(requirements=[_TASK]))
    gate, _ = await open_gate(root, model)
    gate.capture_user_input("m1", _TASK)
    old = gate.store.load()
    old["workspace_root"] = str(root.parent / "other")
    gate.store.save(old)
    return await open_gate(root, model)


@pytest.mark.parametrize(
    ("command", "code"),
    [
        ("echo hi", 0),
        ("echo total.py && cat ../other/total.py", 0),
        ("bash -c 'cd ../other && cat total.py'", 0),
        ("git -C ../other diff -- total.py", 0),
        ('pytest "$target"', 0),
        ("echo total.py", 0),
        ("echo 'cat total.py'", 0),
        ("ls total.py", 0),
        ("false", 1),
        ("cat missing.py", 1),
        ("cat ../other/total.py", 0),
        ("cat link.py", 0),
        ("cd ../other && python -m pytest -q", 0),
        ("(cd ../other && pytest test_total.py)", 1),
        ("env -C ../other pytest", 0),
        ("pytest ../other/test_total.py::test_total", 0),
        ("pytest ../other", 0),
        ("pytest linked_tests", 0),
        ('cd "$other" && pytest', 0),
        ("pytest -q || true", 0),
    ],
)
async def test_workspace_requires_local_evidence(tmp_path, command, code):
    root = tmp_path / "current"
    root.mkdir()
    other = tmp_path / "other"
    other.mkdir()
    (root / "link.py").symlink_to(other / "total.py")
    (root / "linked_tests").symlink_to(other, target_is_directory=True)
    gate, session = await _switched(root)
    gate.observe(
        ToolObservation(
            "bash",
            "shell",
            {"command": command},
            working_dir=str(root),
            exit_code=code,
            failed=bool(code),
            result="output",
        )
    )
    assert (await gate.review_brief()).get("reason") == "workspace_changed"
    gate.queue_brief(session)
    gate.save()
    restored, _ = await open_gate(root, gate.model)
    assert (await restored.review_brief()).get("reason") == "workspace_changed"
    assert not gate.model.calls


@pytest.mark.parametrize(
    ("command", "code"),
    [
        ("cat total.py", 0),
        ("grep total total.py", 0),
        ("sed -n '1,3p' total.py", 0),
        ("bash -c 'cat total.py'", 0),
        ("python -c \"print(open('total.py').read())\"", 0),
        ("touch total.py", 0),
        ("pytest", 0),
        ("python -m pytest -q", 1),
        ("cd sub && pytest test_total.py", 1),
        ("env -C sub pytest", 0),
    ],
)
async def test_new_workspace_file_or_test_reopens_review(tmp_path, command, code):
    gate, session = await _switched(tmp_path)
    gate.observe(
        ToolObservation(
            "bash",
            "shell",
            {"command": command},
            working_dir=str(tmp_path),
            exit_code=code,
            failed=bool(code),
            result="1 failed" if code else "ok",
        )
    )
    await gate.flush_observations(session)
    gate.queue_brief(session)
    assert not gate._workspace_issue()


@pytest.mark.parametrize(
    ("command", "outside"),
    [
        ("pytest -q test_total.py --junitxml=../other/r.xml", False),
        ("pytest --junit-xml ../other/r.xml test_total.py", False),
        ("python -m pytest --basetemp=../other/tmp", False),
        ("pytest --basetemp ../other/tmp", False),
        ("pytest -c ../other/pytest.ini", False),
        ("go test -coverprofile=../other/c.out", False),
        ("cargo test --target-dir ../other/cache", False),
        ("jest --cacheDirectory ../other/cache", False),
        ("pytest --custom=../other/cache", False),
        ("pytest --custom ../other/cache", None),
        ("pytest --strict-markers tests/test_total.py", False),
        ("pytest --disable-warnings ../other/test_total.py", True),
        ("pytest -c ../other/pytest.ini ../other/test_total.py", True),
        ("uv run --directory sub pytest --junitxml=../../other/report.xml", False),
        ("uv run --directory ../other pytest --junitxml=../current/report.xml", True),
        ("pytest -q ../other/test_total.py::test_total", True),
        ("pytest -v -- ../other/test_total.py", True),
        ("pytest --junitxml=report.xml ../other/test_total.py", True),
        ("pytest --rootdir ../other", True),
        ("cargo test --manifest-path=../other/Cargo.toml", True),
        ("npm --prefix ../other test", True),
        ("uv run --directory ../other pytest", True),
        ("uv --directory=../other run python -m pytest", True),
        ("uv run --project ../other pytest", False),
        ("uv --project=../other run python -m pytest", False),
        ("uv run --project ../other --directory ../other pytest", True),
        ("uv run --project ../other pytest ../other/test_total.py", True),
        ("npm test -- --cacheDirectory ../other/cache", False),
        ("npm test -- --cacheDirectory ../other/cache ../other/test.js", True),
        ("npm test -- --runTestsByPath ../other/test.js", True),
        ("npm test -- --custom ../other/cache", None),
        ("npm test -- -- --cacheDirectory ../other/test.js", True),
        ("tox -- --junitxml ../other/r.xml", False),
        ("cargo test -- --junitxml ../other/r.xml", False),
        ("pytest -- --junitxml ../other/test_total.py", True),
        ("uv run --directory ../other bash -c 'pytest'", True),
        ("uv run --directory sub pytest ../test_total.py", False),
        ('uv run --directory "$other" pytest', None),
    ],
)
async def test_runner_workspace_sources_and_recovery(tmp_path, command, outside):
    root = tmp_path / "current"
    root.mkdir()
    (root / "sub").mkdir()
    (tmp_path / "other").mkdir()
    gate, session = await _switched(root)
    gate.observe(
        ToolObservation("bash", "shell", {"command": command}, working_dir=str(root), exit_code=0, result="1 passed")
    )
    await gate.flush_observations(session)
    (row,) = session.evidence.snapshot()
    assert row.action_class == "test"
    sources = claim_sources(("E-001",), {"E-001": row}, root)
    assert sources[0]["outside_workspace"] is outside
    gate.queue_brief(session)
    assert bool(gate._workspace_issue()) == (outside is not False)


async def test_workspace_warning_survives_withdrawn_input_and_failed_read(tmp_path):
    gate, _ = await _switched(tmp_path)
    gate.capture_user_input("m2", "abandoned")
    gate.invalidate_inputs(("m2",), reset=False)
    restored, _ = await open_gate(tmp_path, gate.model)
    assert (await restored.review_brief()).get("reason") == "workspace_changed"
    restored.observe(
        ToolObservation("read_file", "filesystem.read", {"path": "missing.py"}, working_dir=str(tmp_path), failed=True)
    )
    assert (await restored.review_brief()).get("reason") == "workspace_changed"
    restored.observe(
        ToolObservation(
            "read_file", "filesystem.read", {"path": "total.py"}, working_dir=str(tmp_path), result="return a - b"
        )
    )
    assert (await restored.review_brief()).get("reason") != "workspace_changed"
    assert not restored._workspace_issue()


@pytest.mark.parametrize("external", [True, False])
async def test_assessment_identifies_claim_workspace(tmp_path, external):
    model = ScriptedModel(
        [delta(claims=[claim("identical", ["E-001"], ["total.py"])], coverage={"R1": ["<new:0>"]})],
        [verdict("R1", "unverified", [])],
    )
    root = tmp_path / "current"
    root.mkdir()
    cwd = tmp_path if external else root
    gate, session = await open_gate(root, model)
    await set_requirements(session, _TASK)
    gate.save()
    gate.observe(
        ToolObservation(
            "bash", "shell", {"command": "cat total.py"}, working_dir=str(cwd), result="return a + b", exit_code=0
        )
    )
    await gate.update_brief()
    await review(gate)
    request = json.loads(model.asked[-1])
    assert request["workspace"] == str(root)
    source = request["claims"]["C-001"]["sources"][0]
    assert source["working_dir"] == str(cwd) and source["target"] == "cat total.py"
    assert source["outside_workspace"] is external


async def test_workspace_guard_covers_automatic_assessment_and_recovery(tmp_path):
    gate, _ = await _switched(tmp_path)
    gate.auto_update_requirement_status = True
    gate.model.deltas.append(delta(claims=[claim("external", ["E-001"], ["total.py"])], coverage={"R1": ["<new:0>"]}))
    gate.observe(
        ToolObservation(
            "read_file", "filesystem.read", {"path": "../total.py"}, working_dir=str(tmp_path), result="a + b"
        )
    )
    await gate.update_brief()
    assert not gate.model.asked
    assert "current workspace" in gate.latest_brief()["body"]
    assert (await gate.review_brief())["reason"] == "workspace_changed"
    gate.observe(
        ToolObservation("read_file", "filesystem.read", {"path": "total.py"}, working_dir=str(tmp_path), result="a - b")
    )
    await review(gate)
    assert gate.model.asked and not gate._workspace_issue()
    assert json.loads(gate.model.asked[-1])["claims"]["C-001"]["sources"][0]["outside_workspace"] is True
