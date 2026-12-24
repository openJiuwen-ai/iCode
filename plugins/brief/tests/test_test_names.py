# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Test names read from a runner's output and from test files, and the time that takes on blank-heavy text."""

# ruff: noqa: S101 - pytest assertions in the standalone plugin test directory.

from __future__ import annotations

import time

import pytest
from plugins.brief.scripts.brief.implementation.session import _DEFINED_TEST_RE, _PASSED_TEST_RE, _test_names

_RUNNER_OUTPUT = """
  ✓ adds numbers (5 ms)
✔ renders the list

tests/test_total.py::test_counts_every_value PASSED                 [ 50%]
tests/test_total.py::test_empty FAILED                              [100%]
--- PASS: TestSum (0.00s)
    --- PASS: TestSum/empty (0.00s)
test parser::tests::reads ... ok
test_total (test_total.TestTotal) ... ok
test_other (test_total.TestTotal) ... FAIL
collected 3 items
"""
_PASSED_NAMES = [
    "adds numbers",
    "renders the list",
    "tests/test_total.py::test_counts_every_value",
    "TestSum",
    "TestSum/empty",
    "parser::tests::reads",
    "test_total",
]
_TEST_FILE = """
def test_one():
    pass


class TestTotal:
    async def test_two(self):
        pass

func TestSum(t *testing.T) {
  it('adds', () => {
it.skip("handles a later case", check)
def helper():
"""


@pytest.mark.parametrize("newline", ["\n", "\r\n"], ids=["lf", "crlf"])
def test_passed_names_from_each_runner(newline):
    assert _test_names(_PASSED_TEST_RE, _RUNNER_OUTPUT.replace("\n", newline)) == _PASSED_NAMES


def test_defined_names_from_each_language():
    assert _test_names(_DEFINED_TEST_RE, _TEST_FILE) == [
        "test_one",
        "test_two",
        "TestSum",
        "adds",
        "handles a later case",
    ]


@pytest.mark.parametrize(
    ("pattern", "line"),
    [(_PASSED_TEST_RE, "  tests/test_total.py::test_empty PASSED  "), (_DEFINED_TEST_RE, "    def test_one():")],
    ids=["passed", "defined"],
)
def test_a_match_starts_on_the_line_of_its_test(pattern, line):
    # Starting at the first of the blank lines is what made a run of them cost quadratic time.
    blank = "\n \n\t\n\n"

    found = pattern.search(blank + line + "\n\n")

    assert found is not None
    assert found.start() == len(blank)
    assert "\n" not in found.group(0)


@pytest.mark.parametrize("pattern", [_PASSED_TEST_RE, _DEFINED_TEST_RE], ids=["passed", "defined"])
@pytest.mark.parametrize("blank", ["\n", "   \n"], ids=["empty-lines", "space-lines"])
def test_blank_lines_are_read_in_linear_time(pattern, blank):
    # Scanned again from each blank line, this text took several seconds; read once it takes about a millisecond,
    # so the bound holds on a loaded machine.
    text = blank * 12_000 + "collected 3 items\n"

    started = time.perf_counter()
    names = _test_names(pattern, text)

    assert names == []
    assert time.perf_counter() - started < 1
