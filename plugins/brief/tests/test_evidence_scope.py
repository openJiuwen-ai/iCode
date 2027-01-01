# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A shell result, a particular test's status and a possible write have different scopes."""

# ruff: noqa: S101 - pytest assertions in the standalone plugin test directory.

from __future__ import annotations

import json

import pytest
from brief_testing import ScriptedModel, claim, delta, open_gate, review, set_requirements, verdict
from plugins.brief.scripts.brief.implementation.evidence.actions import test_output_is_attributable as attributable
from plugins.brief.scripts.brief.implementation.evidence.models import is_passing_test
from plugins.brief.scripts.brief.implementation.evidence.observation import ToolObservation, record_observation
from plugins.brief.scripts.brief.implementation.evidence.semantics import read_coverage, stale_sequences
from plugins.brief.scripts.brief.implementation.evidence.tracker import EvidenceTracker


def shell(command, output="", *, cwd="", code=0, shortened=False):
    return ToolObservation(
        "bash",
        "shell",
        {"command": command},
        result=output,
        exit_code=code,
        failed=bool(code),
        working_dir=str(cwd),
        change_only=shortened,
    )


async def assessed(root, observation, dependencies=()):
    model = ScriptedModel(
        [delta(claims=[claim("Original result", ["E-001"], list(dependencies))], coverage={"R1": ["<new:0>"]})],
        [verdict("R1", "met", ["C-001"])],
    )
    gate, session = await open_gate(root, model)
    await set_requirements(session, "Keep the observed result")
    await record_observation(session.evidence, observation)
    await gate.update_brief()
    assert (await review(gate))["requirement_statuses"]["met"] == ["R1"]
    assert len(model.asked) == 1
    model.verdicts = [verdict("R1", "partial", [], check="Recheck the edited file")]
    return model, gate, session


@pytest.mark.parametrize("tail", [" || exit 1", " > test.log", " && rm next.py"])
@pytest.mark.parametrize("shortened", [False, True])
@pytest.mark.parametrize("test", [False, True])
async def test_failed_shell_preserves_possible_subdirectory_write_once(tmp_path, tail, shortened, test):
    root = tmp_path.resolve()
    (root / "sub").mkdir()
    (root / "total.py").write_text("unrelated root file", encoding="utf-8")
    initial = (
        shell("pytest sub/test_total.py", "1 passed", cwd=root)
        if test
        else ToolObservation("read_file", "filesystem.read", {"path": "sub/total.py"}, working_dir=str(root))
    )
    model, gate, session = await assessed(root, initial, ["sub/total.py"])
    (root / "sub/total.py").write_text("return a - b", encoding="utf-8")
    command = "cd sub && cp next.py total.py && pytest test_total.py" + tail
    items = await record_observation(
        session.evidence, shell(command, "1 failed", cwd=root, code=1, shortened=shortened)
    )
    _, edit, error = items
    assert edit.may_have_changed_files and "sub/total.py" in edit.files
    assert edit.outcome == "unknown" and not edit.deleted_files
    assert error.exit_code == 1 and error.kind == "error" and not is_passing_test(error)
    assert error.excerpt == ("" if shortened else "1 failed")
    await gate.update_brief()
    assert (await review(gate))["requirement_statuses"]["partial"] == ["R1"]
    assert json.loads(model.asked[-1])["changes"]["E-002"]["sub/total.py"] == "return a - b"
    assert "unrelated root file" not in model.asked[-1]
    await review(gate)
    assert len(model.asked) == 2


@pytest.mark.parametrize(
    ("command", "expected", "freshness"),
    [
        ("cd sub && mv total.py previous.py", {"sub/previous.py", "sub/total.py"}, "deleted"),
        ("cd sub && rm total.py && cp replacement.py total.py", {"sub/total.py"}, "changed"),
        ("rm sub/total.py && git -C sub restore -- total.py", {"sub/total.py"}, "changed"),
        ("cd sub && cp replacement.py total.py && rm total.py", {"sub/total.py"}, "deleted"),
        ("git -C sub restore -- total.py other.py", {"sub/total.py", "sub/other.py"}, "changed"),
        ("cd sub && printf x > total.py", {"sub/total.py"}, "changed"),
        ("cd sub && printf x > 'another name.py'", {"sub/another name.py"}, "unchanged"),
        ("cd sub && cp total.py other.py", {"sub/other.py"}, "unchanged"),
        ("(cd sub && cp fixed.py total.py)", {"sub/total.py"}, "changed"),
        ("rm sub/total.py; cd other && cp fixed.py ../sub/total.py", {"sub/total.py"}, "changed"),
        ("(cd sub && cp fixed.py other.py) && cp fixed.py total.py", {"sub/other.py", "total.py"}, "unchanged"),
        ("(cd sub && cat fixed.py) > total.py", {"total.py"}, "unchanged"),
        ("(cd other; (cd ../sub; cp fixed.py total.py))", {"sub/total.py"}, "changed"),
        ("(\n  cd sub\n  cp fixed.py total.py\n)\ntouch notes.md", {"sub/total.py", "notes.md"}, "changed"),
        ("{ cd sub; cp fixed.py total.py; }", {"sub/total.py"}, "changed"),
        ("pushd sub > /dev/null && cp fixed.py total.py && popd && touch a.py", {"sub/total.py", "a.py"}, "changed"),
        ("(pushd sub; cp fixed.py other.py); cp fixed.py total.py", {"sub/other.py", "total.py"}, "unchanged"),
        ("env -C sub cp fixed.py total.py && touch a.py", {"sub/total.py", "a.py"}, "changed"),
        ("env -u X --chdir=sub A=1 cp fixed.py total.py", {"sub/total.py"}, "changed"),
        ("X=$(date) cp fixed.py sub/total.py", {"sub/total.py"}, "changed"),
    ],
)
async def test_path_scope_and_operation_order(command, expected, freshness):
    tracker = EvidenceTracker()
    await record_observation(tracker, shell("cat sub/total.py"))
    items = await record_observation(tracker, shell(command))
    assert set(items[-1].files) == expected
    assert read_coverage(items)[0].freshness == freshness


@pytest.mark.parametrize(
    "change",
    [
        'cd "$pkg"',
        "cd $(git rev-parse --show-toplevel)",
        "pushd +1",
        "popd",
        "cd -",
        '(cd "$pkg"',
        'env -C "$pkg" true; cd ~',
    ],
)
async def test_unresolved_directory_does_not_supply_a_root_file(change):
    command = f"{change} && cp x.py y.py && pytest" + (")" if change.startswith("(") else "")
    edit, check = await record_observation(EvidenceTracker(), shell(command, code=1))
    assert edit.opaque_write and not edit.files
    assert not is_passing_test(check)


@pytest.mark.parametrize("command", ["(cd sub && {})", "pushd sub && {}", "env -C sub {}"])
@pytest.mark.parametrize("test", [False, True])
async def test_scoped_directory_reviews_the_file_that_changed(tmp_path, command, test):
    root = tmp_path.resolve()
    (root / "sub").mkdir()
    (root / "total.py").write_text("unrelated root file", encoding="utf-8")
    initial = (
        shell("pytest sub/test_total.py", "1 passed", cwd=root)
        if test
        else ToolObservation("read_file", "filesystem.read", {"path": "sub/total.py"}, working_dir=str(root))
    )
    model, gate, session = await assessed(root, initial, ["sub/total.py"])
    (root / "sub/total.py").write_text("return a - b", encoding="utf-8")
    command = command.format("cp next.py total.py && pytest -q test_total.py")
    await record_observation(session.evidence, shell(command, "1 failed", cwd=root, code=1))
    await gate.update_brief()
    assert (await review(gate))["requirement_statuses"]["partial"] == ["R1"]
    assert json.loads(model.asked[-1])["changes"]["E-002"] == {"sub/total.py": "return a - b"}
    await review(gate)
    assert len(model.asked) == 2


@pytest.mark.parametrize(
    ("command", "output", "files"),
    [
        ("cd sub && cat total.py", "return a + b", {"sub/total.py"}),
        ("(cd sub && cat total.py)", "return a + b", {"sub/total.py"}),
        ("pushd sub && cat total.py", "return a + b", {"sub/total.py"}),
        ("env -C sub cat total.py", "return a + b", {"sub/total.py"}),
        ("cd sub && cat total.py ../a.py", "return a + b", {"sub/total.py", "a.py"}),
        ("cd sub && grep -rn return .", "total.py:1:return a + b", {"sub/total.py"}),
        ("(cd sub && pytest -q test_total.py)", "1 passed", {"sub/test_total.py"}),
        ('cd "$pkg" && cat total.py', "return a + b", set()),
        ("cat total.py", "return a + b", {"total.py"}),
        ("grep -rn return .", "sub/total.py:1:return a + b", {"sub/total.py"}),
    ],
)
async def test_observed_files_belong_to_the_directory_that_was_read(command, output, files):
    (row,) = await record_observation(EvidenceTracker(), shell(command, output))
    assert set(row.files) == files
    assert row.kind == ("test" if "pytest" in command else "observation")


@pytest.mark.parametrize("command", ["cd sub && cat total.py", "(cd sub && cat total.py)", "env -C sub cat total.py"])
async def test_edit_reopens_a_file_read_from_another_directory(tmp_path, command):
    root = tmp_path.resolve()
    model, gate, session = await assessed(root, shell(command, "return a + b", cwd=root))
    for path, count in (("total.py", 1), ("sub/total.py", 2)):
        edit = {"path": path, "old_string": "+", "new_string": "-"}
        await record_observation(
            session.evidence, ToolObservation("edit_file", "filesystem.write", edit, result="ok", working_dir=str(root))
        )
        await gate.update_brief()
        await review(gate)
        assert len(model.asked) == count


async def test_env_directory_does_not_leak_into_the_following_check(tmp_path):
    command = "env -C sub cp x.py total.py && pytest test_total.py"
    items = await record_observation(EvidenceTracker(), shell(command, "1 passed", cwd=tmp_path))
    assert items[0].files == ("sub/total.py",)
    assert items[-1].working_dir == str(tmp_path) and is_passing_test(items[-1])


async def test_workdir_and_split_runner_refer_to_the_same_directory(tmp_path):
    tracker = EvidenceTracker()
    await record_observation(tracker, shell("cat sub/test_total.py", cwd=tmp_path))
    items = await record_observation(
        tracker, shell("cd sub && cp x.py test_total.py && pytest test_total.py", cwd=tmp_path)
    )
    assert items[-1].working_dir == str(tmp_path / "sub")
    assert items[-1].action_class == "new_test"
    items = await record_observation(tracker, shell("rm test_total.py", cwd=tmp_path / "sub"))
    assert read_coverage(items)[0].freshness == "deleted"
    assert stale_sequences(items) == {1, 3}


async def test_case_alias_requires_the_same_file(tmp_path):
    original, alternate = tmp_path / "total.py", tmp_path / "TOTAL.py"
    original.write_text("before", encoding="utf-8")
    model, gate, session = await assessed(tmp_path, shell("cat total.py", "before", cwd=tmp_path))
    alternate.write_text("after", encoding="utf-8")
    items = await record_observation(session.evidence, shell("cp fixed.py TOTAL.py", cwd=tmp_path))
    same = original.samefile(alternate)
    assert read_coverage(items)[0].freshness == ("changed" if same else "unchanged")
    await gate.update_brief()
    await review(gate)
    assert len(model.asked) == (2 if same else 1)


@pytest.mark.parametrize("target", ["math.test.js", "another.test.js"])
async def test_added_case_reopens_the_covering_test_file_only(tmp_path, target):
    model, gate, session = await assessed(tmp_path, shell("npm test -- math.test.js", "1 passed"), ["math.test.js"])
    header = "test('sum', () => {"
    body = "test('diff', () => {\n  assert.equal(3-2,5)\n})\n" + header
    items = await record_observation(
        session.evidence,
        ToolObservation("edit_file", "filesystem.write", {"path": target, "old_string": header, "new_string": body}),
    )
    assert items[-1].added_test_case
    await gate.update_brief()
    await review(gate)
    assert len(model.asked) == (2 if target == "math.test.js" else 1)


@pytest.mark.parametrize(
    ("observation", "unrelated", "affected"),
    [
        (shell("git status --short", "[exit_code: 0]"), None, "new.py"),
        (shell("git status --porcelain", "\n[exit_code: 0]"), None, "new.py"),
        (shell("git status -s", " M total.py\n\n[exit_code: 0]"), "other.py", "total.py"),
        (shell("git status -s -- total.py", "[exit_code: 0]"), "other.py", "total.py"),
        (shell("git diff", "diff --git a/total.py b/total.py\n[exit_code: 0]"), "other.py", "total.py"),
        (
            ToolObservation("grep", "search", {"pattern": "old", "path": "src", "glob": "*.py"}),
            "src/new.txt",
            "src/sub/new.py",
        ),
        (ToolObservation("glob", "search", {"pattern": "old_*.py", "path": "."}), "new.py", "old_api.py"),
        (ToolObservation("glob", "search", {"pattern": "old_*.py", "path": "src"}), "old_api.py", "src/old_api.py"),
    ],
)
async def test_empty_or_populated_observation_respects_scope(tmp_path, observation, unrelated, affected):
    model, gate, session = await assessed(tmp_path, observation)
    if unrelated:
        await record_observation(
            session.evidence, ToolObservation("write_file", "filesystem.write", {"path": unrelated})
        )
        await gate.update_brief()
        await review(gate)
        assert len(model.asked) == 1
    await record_observation(session.evidence, ToolObservation("write_file", "filesystem.write", {"path": affected}))
    await gate.update_brief()
    await review(gate)
    await review(gate)
    assert len(model.asked) == 2


@pytest.mark.parametrize("reverse", [False, True])
async def test_mixed_runner_scope_keeps_session_test_provenance(reverse):
    tracker = EvidenceTracker()
    await record_observation(tracker, ToolObservation("edit_file", "filesystem.write", {"path": "tests/test_b.py"}))
    commands = ["pytest tests/test_a.py", "pytest tests/"]
    if reverse:
        commands.reverse()
    command = " && ".join(commands)
    _, check = await record_observation(tracker, shell(command, "1 passed\n2 passed"))
    assert check.action_class == "new_test"
    assert "new_test" in check.runner_sources[int(not reverse)]
    assert attributable(command)
    assert not attributable(command + " && cat previous.log")
    assert not attributable("cat previous.log && " + command)
    assert not attributable("pytest tests | tail previous.log")


@pytest.mark.parametrize(
    ("excerpt", "lines", "full"),
    [
        (
            "File: f.py (100 lines, 500 chars)\n10|a\n20|b\n\n[Showing lines 10-20 of 100. Use offset=21.]",
            (10, 20),
            False,
        ),
        ("File: f.py (100 lines)\n1|a... [truncated]\n\n[Truncated at line 1, file has 100 lines.]", None, False),
        ("File: f.py (2 lines)\n1|a\n2|b\n", None, True),
        ("", None, False),
    ],
)
async def test_restore_legacy_full_read_checks_the_host_output(excerpt, lines, full):
    item = {
        "sequence": 1,
        "kind": "observation",
        "tool_name": "read_file",
        "tool_kind": "filesystem.read",
        "action_input": '{"path":"f.py","limit":2000}',
        "read_full": True,
        "excerpt": excerpt,
        "files": ["f.py"],
    }
    tracker = EvidenceTracker()
    (record,) = await tracker.restore([item])
    assert record.read_full is full and record.read_range == lines
    assert await tracker.restore(tracker.serialize()) == (record,)
