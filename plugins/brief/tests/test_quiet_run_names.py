# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Separate source definitions and file summaries from individually identified passes."""

# ruff: noqa: S101 - pytest assertions in the standalone plugin test directory.

from __future__ import annotations

import pytest
from brief_testing import RecordedModel, open_gate
from plugins.brief.scripts.brief.implementation.evidence.observation import ToolObservation, record_observation

_VITEST_FILE = "it('adds numbers', () => {})\nit('keeps an empty total', () => {})\n"
_GO_FILE = (
    "package total\n\nfunc TestMain(m *testing.M) {}\nfunc TestSum(t *testing.T) {}\nfunc TestEmpty(t *testing.T) {}\n"
)
_GO_OK = "ok  \texample.com/total/pkg\t0.071s\n"


async def _shown(root, command, output, files=None, *, then_edit="", working_dir=""):
    """What the assessment is shown of one passing shell call in a repository holding ``files``."""
    for name, text in (files or {}).items():
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        (root / name).write_text(text, encoding="utf-8")
    _, session = await open_gate(root, RecordedModel())
    await record_observation(
        session.evidence,
        ToolObservation(
            tool_name="bash",
            tool_kind="shell",
            arguments={"command": command},
            result=output,
            exit_code=0,
            step=1,
            shell_pipefail=True,
            working_dir=working_dir,
        ),
    )
    if then_edit:
        await session.evidence.record(
            kind="change",
            outcome="ok",
            tool_name="edit",
            step=2,
            target=then_edit,
            summary="changed",
            files=(then_edit,),
        )
    return (await session._assessment_evidence({"E-001"}, []))["E-001"]


async def test_a_line_for_the_whole_file_is_no_test_name(tmp_path):
    # vitest's default reporter prints one line per file. Taken as a test name, it kept the file's tests out.
    shown = await _shown(
        tmp_path.resolve(),
        "cd packages/core && npx vitest run src/total.test.ts",
        " ✓ src/total.test.ts (2 tests) 44ms\n\n Test Files  1 passed (1)\n      Tests  2 passed (2)\n",
        {"packages/core/src/total.test.ts": _VITEST_FILE},
    )

    assert not shown["tests"]
    assert shown["source_definitions"] == ["adds numbers", "keeps an empty total"]
    assert shown["source_files"] == ["packages/core/src/total.test.ts"]


async def test_a_verbose_title_keeps_its_end(tmp_path):
    title = "Toolbar > shared container > clears the active editor state when the active editor is removed"
    line = f" ✓ |chromium| test/unit/modules/toolbar.spec.ts > {title}\n"

    shown = await _shown(
        tmp_path.resolve(), "npx vitest run test/unit/modules/toolbar.spec.ts --reporter=verbose", line
    )

    assert shown["tests"] == [title]


async def test_a_suite_run_names_the_files_it_reports_with_their_count(tmp_path):
    output = " ✓ src/total.test.ts (2 tests) 12ms\n ✓ src/other.test.ts (5 tests) 9ms\n ✓ src/part.test.ts (2 tests | 1 skipped)\n"

    shown = await _shown(
        tmp_path.resolve(),
        "npm test",
        output,
        # Neither a file that defines another number of tests nor one with a skipped test says which ones passed.
        {"src/total.test.ts": _VITEST_FILE, "src/other.test.ts": _VITEST_FILE, "src/part.test.ts": _VITEST_FILE},
    )

    assert not shown["tests"]
    assert shown["source_definitions"] == ["adds numbers", "keeps an empty total"]
    assert shown["source_files"] == ["src/total.test.ts"]


@pytest.mark.parametrize(
    ("command", "names"),
    [
        ("go test ./pkg/", ["TestSum", "TestEmpty"]),
        ("gofmt -w pkg/total.go && go test ./pkg -run 'TestSum$|TestMissing' -count=1 2>&1 | tail -20", ["TestSum"]),
        ("cd pkg && go test -run TestEmpty/zero", ["TestEmpty"]),
        ("go test ./...", ["TestSum", "TestEmpty"]),
    ],
    ids=["package", "run-pattern", "current-package", "recursive"],
)
async def test_go_package_run_identifies_source_definitions(tmp_path, command, names):
    shown = await _shown(tmp_path.resolve(), command, _GO_OK, {"pkg/total_test.go": _GO_FILE, "pkg/total.go": ""})

    assert not shown["tests"]
    assert shown["source_definitions"] == names
    assert shown["source_files"] == ["pkg/total_test.go"]


@pytest.mark.parametrize(
    ("command", "output", "then_edit"),
    [
        ("go test example.com/total/pkg", _GO_OK, ""),
        ("go test ./pkg -skip TestSum", _GO_OK, ""),
        # A build constraint can keep a defined test out of the run.
        ("go test ./pkg -run TestSum", "ok  \texample.com/total/pkg\t0.01s [no tests to run]\n", ""),
        ("go test ./pkg", "?   \texample.com/total/pkg\t[no test files]\n", ""),
        ("go test ./pkg", _GO_OK, "pkg/total_test.go"),
        ("gofmt -l . && cd pkg && go test .", _GO_OK, ""),
    ],
    ids=["import-path", "skip", "nothing-ran", "no-ok-line", "edited-later", "later-cd"],
)
async def test_go_run_of_unknown_scope_names_nothing(tmp_path, command, output, then_edit):
    files = {"pkg/total_test.go": _GO_FILE, "total_test.go": _GO_FILE}

    shown = await _shown(tmp_path.resolve(), command, output, files, then_edit=then_edit)

    assert shown["tests"] == []


async def test_quiet_pytest_run_names_the_tests_its_command_selects(tmp_path):
    command = "python -m pytest tests/test_total.py::test_sum 'tests/test_total.py::test_empty[zero]' -q"

    shown = await _shown(
        tmp_path.resolve(), command, "..                                   [100%]\n2 passed in 0.01s\n"
    )

    assert shown["tests"] == ["tests/test_total.py::test_sum", "tests/test_total.py::test_empty[zero]"]


@pytest.mark.parametrize("summary", ["1 passed, 1 skipped in 0.01s", "1 passed, 1 xfailed in 0.01s"])
async def test_selected_pytest_test_that_did_not_pass_names_nothing(tmp_path, summary):
    command = "python -m pytest tests/test_total.py::test_sum tests/test_total.py::test_empty -q"

    shown = await _shown(tmp_path.resolve(), command, f".s\n{summary}\n")

    assert shown["tests"] == []


async def test_node_id_in_a_warning_does_not_make_a_whole_file_run_filtered(tmp_path):
    output = "..\ntests/test_total.py::test_sum\n  DeprecationWarning: old call\n2 passed, 1 warning in 0.01s\n"

    shown = await _shown(
        tmp_path.resolve(),
        "python -m pytest tests/test_total.py -q",
        output,
        {"tests/test_total.py": "def test_sum():\n    pass\n\n\ndef test_empty():\n    pass\n"},
    )

    assert not shown["tests"]
    assert shown["source_definitions"] == ["test_sum", "test_empty"]


_PYTEST_FILE = {"tests/test_total.py": "def test_sum():\n    pass\n\n\ndef test_empty():\n    pass\n"}


@pytest.mark.parametrize(
    ("command", "names"),
    [
        ("python3 -m py_compile total.py && python3.14 -m pytest tests/test_total.py -q 2>&1 | tail -3", True),
        ("python -m pytest tests/test_total.py -q -m slow 2>&1 | tail -3", False),
    ],
    ids=["module-run", "marker-filter"],
)
async def test_only_a_marker_filter_keeps_a_file_run_from_naming_its_tests(tmp_path, command, names):
    shown = await _shown(tmp_path.resolve(), command, "..\n2 passed in 0.01s\n", _PYTEST_FILE)

    assert not shown["tests"]
    assert shown.get("source_definitions", []) == (["test_sum", "test_empty"] if names else [])


@pytest.mark.parametrize("then_edit", ["", "packages/core/src/total.test.ts"], ids=["current", "edited-later"])
async def test_a_file_named_after_cd_is_read_and_checked_from_the_repository_root(tmp_path, then_edit):
    # jest names the file from the directory it was started in; the edit names it from the root.
    shown = await _shown(
        tmp_path.resolve(),
        "cd packages/core && npx jest src/total.test.ts",
        "PASS src/total.test.ts\nTests:       2 passed, 2 total\n",
        {"packages/core/src/total.test.ts": _VITEST_FILE},
        then_edit=then_edit,
    )

    assert not shown["tests"]
    assert shown.get("source_definitions", []) == ([] if then_edit else ["adds numbers", "keeps an empty total"])


@pytest.mark.parametrize(("cwd", "prefix"), [("sub", ""), ("", "cd sub && "), ("sub", "cd nested && ")])
@pytest.mark.parametrize("passed", [1, 2, 3])
async def test_only_runner_targets_in_actual_directory_supply_source(tmp_path, cwd, prefix, passed):
    directory = "sub/nested" if "nested" in prefix else "sub"
    shown = await _shown(
        tmp_path.resolve(),
        prefix + "pytest -q test_a.py && cat test_b.py",
        f"{passed} passed in 0.01s",
        {
            "test_a.py": "def test_wrong(): pass",
            f"{directory}/test_a.py": "def test_real(): pass\nclass Helper:\n    def test_uncollected(self): pass",
            f"{directory}/test_b.py": "def test_not_run(): pass",
        },
        working_dir=cwd,
    )
    if passed < 2:
        assert "source_files" not in shown and "source_definitions" not in shown
    else:
        assert shown["source_files"] == [f"{directory}/test_a.py"]
        assert shown["source_definitions"] == ["test_real", "test_uncollected"]
    assert not shown["tests"] and "verified_test_files" not in shown


async def test_pytest_banner_cannot_claim_more_cases_than_the_reported_count(tmp_path):
    shown = await _shown(
        tmp_path.resolve(),
        "pytest test_a.py",
        "===== 1 passed in 0.01s =====",
        {"test_a.py": "def test_one(): pass\ndef test_two(): pass\n"},
    )
    assert not shown["tests"] and not shown.get("source_definitions")
