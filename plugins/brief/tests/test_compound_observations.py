# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A shell invocation may contain a write and a check with different outcomes."""

# ruff: noqa: S101 - pytest assertions in the standalone plugin test directory.

from __future__ import annotations

import json

import pytest
from brief_testing import ScriptedModel, claim, delta, open_gate, record_test_run, review, set_requirements, verdict
from plugins.brief.scripts.brief.implementation.evidence.models import is_passing_test
from plugins.brief.scripts.brief.implementation.evidence.observation import ToolObservation, record_observation
from plugins.brief.scripts.brief.implementation.evidence.semantics import read_coverage
from plugins.brief.scripts.brief.implementation.evidence.tracker import EvidenceTracker


def shell(command, code, output):
    return ToolObservation(
        tool_name="bash",
        tool_kind="shell",
        arguments={"command": command},
        result=output,
        exit_code=code,
        failed=code not in (0, None),
        step=2,
        tool_call_id="run-2",
    )


@pytest.mark.parametrize(
    ("command", "code", "decision"),
    [
        ("cp replacement.py total.py && pytest -q", 1, "partial"),
        ("sed -i 's/a/b/' total.py && pytest -q || true", 0, "met"),
        ("mv next.py total.py; python check.py", 1, "unverified"),
        ("git apply changes.patch && cargo test", 1, "unverified"),
    ],
)
async def test_review_receives_current_code_once_and_keeps_the_models_decision(tmp_path, command, code, decision):
    root = tmp_path.resolve()
    model = ScriptedModel(
        [delta(claims=[claim("Passing sum check", ["E-001"], ["total.py"])], coverage={"R1": ["<new:0>"]})],
        [verdict("R1", "met", ["C-001"])],
    )
    gate, session = await open_gate(root, model)
    assert not gate.auto_update_requirement_status
    await record_test_run(session)
    assert (await review(gate))["requirement_statuses"]["met"] == ["R1"]
    assert len(model.asked) == 1

    source = "def total(a, b): return a - b"
    (root / "total.py").write_text(source, encoding="utf-8")
    await record_observation(session.evidence, shell(command, code, "1 failed"))
    await gate.update_brief()
    model.verdicts = [verdict("R1", decision, [], check="" if decision == "met" else "Check subtraction")]
    result = await review(gate)
    assert len(model.asked) == 2
    changes = json.loads(model.asked[-1])["changes"]
    edit = session.evidence.snapshot()[1]
    if edit.opaque_write:
        assert not changes
    else:
        assert changes["E-002"] == {"total.py": source}
    assert result["requirement_statuses"][decision] == ["R1"]
    assert (await review(gate))["requirement_statuses"][decision] == ["R1"]
    assert len(model.asked) == 2


@pytest.mark.parametrize(
    ("command", "code", "output"),
    [
        ("mv next.ts app.ts && npm test", 1, "source missing"),
        ("mv next.ts app.ts && npm test || echo done", 0, "2 failed"),
        ("mv next.ts app.ts && npm test | tail", 0, "1 passed"),
        ("mv next.ts app.ts && npm test", None, "no exit status"),
    ],
)
async def test_shell_status_cannot_prove_individual_stages(command, code, output):
    tracker = EvidenceTracker()
    await record_observation(tracker, shell(command, code, output))
    restored = EvidenceTracker()
    edit, check = await restored.restore(tracker.serialize())
    assert edit.tool_call_id == check.tool_call_id == "run-2"
    assert edit.may_have_changed_files and set(edit.files) == {"next.ts", "app.ts"}
    assert edit.outcome == "unknown" and edit.exit_code is None
    assert not edit.creation_candidates and not edit.deleted_files
    assert check.exit_code == code and check.excerpt == output
    assert check.action_input == command and check.action_class == "other"
    assert not is_passing_test(check)


async def test_successful_chain_preserves_the_edit_and_the_independent_check():
    edit, check = await record_observation(
        EvidenceTracker(), shell("echo 'a && b' > result.py && pytest tests", 0, "1 passed")
    )
    assert (edit.kind, edit.outcome, edit.files) == ("change", "ok", ("result.py",))
    assert check.target == "pytest tests"
    assert is_passing_test(check)


async def test_unknown_write_scope_is_opaque():
    edit, check = await record_observation(
        EvidenceTracker(), shell("git apply changes.patch && cargo test", 1, "compilation failed")
    )
    assert edit.may_have_changed_files and edit.opaque_write and not edit.files
    assert check.kind == "error"


async def test_a_possible_write_only_questions_reads_of_its_target():
    tracker = EvidenceTracker()
    for path in ("app.ts", "other.ts"):
        await record_observation(
            tracker, ToolObservation("read_file", "filesystem.read", {"path": path}, result="original")
        )
    await record_observation(tracker, shell("cp next.ts app.ts && npm test", 1, "source missing"))
    assert {r.path: r.freshness for r in read_coverage(tracker.snapshot())} == {
        "app.ts": "unknown",
        "other.ts": "unchanged",
    }


@pytest.mark.parametrize(
    ("suffix", "code", "passed"),
    [
        (" && pytest -q", 1, False),
        (" && pytest -q || true", 0, False),
        ("; pytest -q", 0, True),
        (" && pytest -q", 0, True),
    ],
)
async def test_named_write_survives_a_compound_test(suffix, code, passed):
    edit, check = await record_observation(EvidenceTracker(), shell("cp fixed.py total.py" + suffix, code, "output"))
    assert edit.may_have_changed_files and edit.files == ("total.py",)
    assert check.exit_code == code and check.excerpt == "output"
    assert is_passing_test(check) is passed


async def test_failure_without_a_following_check_is_not_a_write():
    (error,) = await record_observation(EvidenceTracker(), shell("cp missing.py total.py", 1, "missing"))
    assert error.kind == "error" and not error.may_have_changed_files


async def test_known_edit_does_not_drop_unrelated_file_observations(tmp_path):
    model = ScriptedModel([delta(claims=[claim("Notes", ["E-001"], [])], coverage={"R1": ["<new:0>"]})])
    gate, session = await open_gate(tmp_path, model)
    await set_requirements(session, "Read the notes")
    await record_observation(session.evidence, shell("cat notes.txt", 0, "notes"))
    await gate.update_brief()
    assert session.current_claims().state.active_ids == ("C-001",)
    await record_observation(session.evidence, shell("sed -i 's/a/b/' other.py && pytest", 1, "failed"))
    assert session.current_claims().state.active_ids == ("C-001",)


@pytest.mark.parametrize(
    ("command", "status", "opaque"),
    [
        ("cd .\nsed -i 's/+/-/' total.py", 0, False),
        ("sed -i 's/a/b/' other.py\nsed -i 's/+/-/' total.py", 0, False),
        ("touch other.py\ntouch total.py", 0, False),
        ("git restore other.py\ngit restore total.py", 0, False),
        ("sed -i \\\n 's/+/-/' total.py", 0, False),
        ("sed -i 's/total()/sum()/' total.py && pytest -q", 1, False),
        ("cp a.py b.py\nsed -i 's/+/-/' total.py\npytest -q", 1, False),
        ("git apply fix.patch", 0, True),
        ("git checkout -- .", 0, True),
        ("git restore .", 0, True),
        ("git apply changes.patch && pytest", 1, True),
        ("git apply fix.patch\ntouch other.py", 0, True),
    ],
)
async def test_review_refreshes_an_affected_read_once(tmp_path, command, status, opaque):
    root = tmp_path.resolve()
    model = ScriptedModel(
        [delta(claims=[claim("Returns the sum", ["E-001"], [])], coverage={"R1": ["<new:0>"]})],
        [verdict("R1", "met", ["C-001"])],
    )
    gate, session = await open_gate(root, model)
    await set_requirements(session, "Return the sum")
    await record_observation(
        session.evidence, ToolObservation("read_file", "filesystem.read", {"path": "total.py"}, result="return a + b")
    )
    await gate.update_brief()
    assert (await review(gate))["requirement_statuses"]["met"] == ["R1"]
    (root / "total.py").write_text("return a - b", encoding="utf-8")
    await record_observation(session.evidence, shell(command, status, ""))
    edit = session.evidence.snapshot()[1]
    assert edit.may_have_changed_files and edit.opaque_write is opaque
    if not opaque:
        assert "total.py" in edit.files
    assert not session.current_claims().state.active_ids
    await gate.update_brief()
    model.verdicts = [verdict("R1", "partial", [], check="Check subtraction")]
    assert (await review(gate))["requirement_statuses"]["partial"] == ["R1"]
    payload = json.loads(model.asked[-1])
    assert "C-001" not in payload["claims"]
    if opaque:
        assert "E-002" in payload["incomplete_changes"]
        assert payload["current_reads"]["E-001"] == {"total.py": "return a - b"}
    else:
        assert payload["changes"]["E-002"]["total.py"] == "return a - b"
    await review(gate)
    assert len(model.asked) == 2


async def test_heredoc_body_is_data_and_its_test_is_session_authored():
    command = "cat > verify_total.py <<'EOF'\nsed -i 's/a/b/' total.py\ncp a.py b.py\nEOF\npytest -q verify_total.py"
    edit, check = await record_observation(EvidenceTracker(), shell(command, 0, "1 passed"))
    assert edit.files == ("verify_total.py",)
    assert edit.outcome == "unknown"
    assert check.action_class == "new_test"


@pytest.mark.parametrize(
    ("command", "expected"),
    [
        ("echo 'git apply p; sed -i s/x/y/ other.py'\ntouch real.py", ("real.py",)),
        ("cd src\nsed -i 's/a;b/c/' 'my file.py'", ("src/my file.py",)),
        ("cd src && git restore -- total.py", ("src/total.py",)),
        ("sed -i s/a/b/ total.py; echo $(pwd)", ("total.py",)),
    ],
)
async def test_write_targets_only_use_shell_operands(command, expected):
    (row,) = await record_observation(EvidenceTracker(), shell(command, 0, ""))
    assert row.files == expected and not row.opaque_write


async def test_restoring_an_existing_script_does_not_make_it_session_authored():
    _, check = await record_observation(
        EvidenceTracker(), shell("git restore verify_total.py\npytest verify_total.py", 0, "1 passed")
    )
    assert check.action_class == "test"


async def test_patch_refreshes_only_the_previously_read_range(tmp_path):
    root = tmp_path.resolve()
    model = ScriptedModel(
        [delta(claims=[claim("Returns the sum", ["E-001"], [])], coverage={"R1": ["<new:0>"]})],
        [verdict("R1", "met", ["C-001"])],
    )
    gate, session = await open_gate(root, model)
    await set_requirements(session, "Return the sum")
    read = ToolObservation(
        "read_file", "filesystem.read", {"path": "total.py", "line_range": [2, 2]}, result="2|return a + b"
    )
    await record_observation(session.evidence, read)
    await gate.update_brief()
    await review(gate)
    (root / "total.py").write_text("unrelated\nreturn a - b\nunrelated\n", encoding="utf-8")
    await record_observation(session.evidence, shell("git apply fix.patch", 0, ""))
    await gate.update_brief()
    model.verdicts = [verdict("R1", "partial", [], check="Check subtraction")]
    await review(gate)
    assert len(model.asked) == 2
    assert json.loads(model.asked[-1])["current_reads"]["E-001"] == {"total.py": "[lines 2-2]\nreturn a - b"}
    assert "unrelated" not in model.asked[-1]


async def test_printed_command_is_not_a_write():
    (row,) = await record_observation(
        EvidenceTracker(), shell("""python -c 'print("sed -i x total.py")'""", 0, "sed -i x total.py")
    )
    assert not row.may_have_changed_files
