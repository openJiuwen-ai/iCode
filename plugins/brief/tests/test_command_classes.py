# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""How a shell command is read: a change, a test run, an inspection, or none of them."""

# ruff: noqa: S101 - pytest assertions in the standalone plugin test directory.

from __future__ import annotations

import pytest
from plugins.brief.scripts.brief.adapters.hooks.tool_calls import PIPEFAIL_SHELLS
from plugins.brief.scripts.brief.implementation.evidence.actions import (
    EditAndCheck,
    classify_shell,
    extract_files,
    is_test_command,
    pipefail_test_stage,
    printed_test_status,
    split_trailing_check,
)

from chrys.service.tools.builtins import shell as host_shell

# The two lists under "Shell writes that are not recognized" in the README's known limitations.
_RECOGNIZED_WRITES = [
    "sed -i s/1/2/ total.py",
    "cp fixed.py total.py",
    "mv old.py total.py",
    "rm total.py",
    "echo x > total.py",
    "git checkout -- total.py",
    "git restore total.py",
    "git checkout -- .",
    "git apply fix.patch",
]
_UNRECOGNIZED_WRITES = [
    "git reset --hard",
    "git stash",
    "git merge feature",
    "git rebase main",
    "ruff format .",
    "black total.py",
    "prettier --write src/total.ts",
    "perl -pi -e s/1/2/ total.py",
    "tee total.py",
    "dd if=fixed.py of=total.py",
    # A redirection counts only when its target has an extension.
    "echo x > out",
]
_TEST_RUNS = [
    "pytest test_total.py",
    "python -m pytest tests/test_total.py -k total",
    "python -m unittest tests.test_total",
    "uv run pytest tests",
    "go test ./...",
    "cargo test",
    "npm test",
    "npx jest src/total.test.ts",
    "make test",
    "cd pkg && pytest test_total.py",
]
# The runner's own status is lost, or the runner executes no test.
_NO_TEST_RUN = [
    "pytest test_total.py; echo done",
    "pytest test_total.py || true",
    "pytest --collect-only",
]
_INSPECTIONS = [
    ("git status", "safe"),
    ("git log --oneline -3", "safe"),
    ("ls -la", "safe"),
    ("cat total.py", "read"),
    ("head -5 total.py", "read"),
    ("sed -n 1,5p total.py", "read"),
    ("grep -n total total.py", "search"),
    ("rg total", "search"),
]


@pytest.mark.parametrize("command", _RECOGNIZED_WRITES)
def test_write_the_readme_lists_as_recognized_is_a_change(command):
    assert classify_shell(command) == "change"


@pytest.mark.parametrize("command", _UNRECOGNIZED_WRITES)
def test_write_the_readme_lists_as_unrecognized_is_no_change(command):
    assert classify_shell(command) != "change"


@pytest.mark.parametrize("command", _TEST_RUNS)
def test_direct_run_of_a_test_runner_is_a_test(command):
    assert classify_shell(command) == "test"
    assert is_test_command(command)


@pytest.mark.parametrize("command", _NO_TEST_RUN)
def test_run_that_proves_no_test_result_is_not_a_test(command):
    assert classify_shell(command) == "other"
    assert not is_test_command(command)


@pytest.mark.parametrize(("command", "expected"), _INSPECTIONS)
def test_inspection_runs_no_project_code(command, expected):
    assert classify_shell(command) == expected


def test_test_file_the_session_wrote_is_a_new_test():
    command = "pytest test_total.py"
    written = frozenset({"test_total.py"})

    assert classify_shell(command, created_paths=written) == "new_test"
    assert classify_shell(command, modified_paths=written) == "new_test"
    # Another file the session wrote does not make this run its own test.
    assert classify_shell("pytest test_other.py", modified_paths=written) == "test"


def test_files_named_by_a_test_command():
    assert extract_files("pytest test_total.py") == ("test_total.py",)
    assert extract_files("python -m pytest tests/test_total.py -k total") == ("tests/test_total.py",)


@pytest.mark.parametrize(
    ("separator", "succeeded", "edit_confirmed", "check_status_known"),
    [
        ("\n", True, False, True),
        ("\n", False, False, True),
        ("; ", True, False, True),
        (" && ", True, True, True),
        (" && ", False, False, False),
        (" || ", True, False, False),
    ],
)
def test_edit_and_check_statuses_depend_on_shell_control_flow(separator, succeeded, edit_confirmed, check_status_known):
    edit = "sed -i 's/a/b/' calc.py"
    check = "python -m unittest tests.test_calc"
    assert split_trailing_check(edit + separator + check, succeeded=succeeded) == EditAndCheck(
        edit, check, edit_confirmed, check_status_known
    )


@pytest.mark.parametrize("succeeded", [False, True])
def test_errexit_can_stop_before_the_last_check(succeeded):
    edit = "set -e\ncp fixed.py total.py"
    check = "pytest test_total.py"
    assert split_trailing_check(f"{edit}\n{check}", succeeded=succeeded) == EditAndCheck(
        edit, check, succeeded, succeeded
    )


@pytest.mark.parametrize(
    "command", ["ls\npytest test_total.py", "cp fixed.py total.py\nls", "echo 'touch a.py && pytest'", "pytest | tail"]
)
def test_no_edit_or_no_following_check(command):
    assert split_trailing_check(command, succeeded=True) is None


@pytest.mark.parametrize(
    ("command", "output", "expected"),
    [
        ('pytest test_total.py; echo "EXIT=$?"', "1 passed\nEXIT=0", ("pytest test_total.py", 0)),
        ('pytest test_total.py; echo "EXIT=$?"', "1 failed\nEXIT=1", ("pytest test_total.py", 1)),
        # The labelled line is missing from the output.
        ('pytest test_total.py; echo "EXIT=$?"', "1 passed", None),
        # A bare number is never taken for a status.
        ("pytest test_total.py; echo $?", "1 passed\n0", None),
        ("pytest test_total.py; echo done", "1 passed\ndone", None),
        # The status printed is not a test runner's.
        ('ls; echo "EXIT=$?"', "total.py\nEXIT=0", None),
    ],
    ids=["passed", "failed", "label-not-printed", "bare-number", "no-status", "no-runner"],
)
def test_status_a_command_printed_for_its_test_run(command, output, expected):
    assert printed_test_status(command, output) == expected


def test_piped_runner_whose_status_pipefail_proves():
    assert pipefail_test_stage("pytest test_total.py | tail -5") == "pytest test_total.py"
    assert pipefail_test_stage("cat total.py | grep total") == ""
    # A later command discards the pipeline's status.
    assert pipefail_test_stage("pytest test_total.py | tail -5; echo done") == ""


def test_pipefail_shells_are_the_ones_icode_launches_with_pipefail():
    assert PIPEFAIL_SHELLS == host_shell._PIPEFAIL_SHELLS
