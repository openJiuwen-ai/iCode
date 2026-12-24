# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Exercise literal redirect arguments through the Bash auto-approval path."""

from __future__ import annotations

import pytest

from chrys.service.approval.prejudge_v2 import analyze
from chrys.service.approval.safety_classifier import shell_command_review_reason
from tests.service.agent_middleware.test_prejudge_routing import _assert_carrier_sensitivity

pytestmark = pytest.mark.parametrize("mode", ["off", "shadow", "enforce"])
_SCRIPTS = ["bash ./build.sh", "env LC_ALL=C bash ./build.sh"]
_POSITIONS = ["if {}; then echo ok; fi", "while {}; do break; done", "! {}", "true && ! {}"]


async def _assert_auto(monkeypatch, caplog, mode, command):
    assert shell_command_review_reason(command, shell_name="bash") is None
    reason = {"if": "if_statement", "while": "while_statement"}.get(command.split()[0], "redirected_statement")
    await _assert_carrier_sensitivity(monkeypatch, caplog, mode, False, command, "", "clear", clear_reason=reason)


@pytest.mark.parametrize("argv", _SCRIPTS)
@pytest.mark.parametrize("redirect", [">log", ">>log", ">|log"])
@pytest.mark.parametrize("gap", ["", " "])
@pytest.mark.parametrize("position", ["{}", "! {}", "if {}\nthen echo ok; fi"])
async def test_file_redirect_after_delimiter(monkeypatch, caplog, mode, argv, redirect, gap, position):
    command = position.format(f"{argv} <<'EOF'{gap}{redirect} --release\nhello\nEOF")
    await _assert_auto(monkeypatch, caplog, mode, command)
    assert analyze(command).executable_nodes[0].argv == (*argv.split(), "--release")


@pytest.mark.parametrize("argv", _SCRIPTS)
@pytest.mark.parametrize("before_redirect", [True, False])
@pytest.mark.parametrize(
    ("layout", "tail"),
    [
        ("{} <<'EOF'", "&& echo ok"),
        ("<<'EOF' {}", "&& echo ok"),
        ("{} <<'EOF'", "|| echo fail"),
        ("<<'EOF' {}", "|| echo fail"),
        ("{} <<'EOF'", "| cat"),
    ],
)
async def test_independent_heredoc_operand(monkeypatch, caplog, mode, argv, before_redirect, layout, tail):
    header = "--release " + layout.format("2>err") if before_redirect else layout.format("2>err --release")
    command = f"{argv} {header} {tail}\nhello\nEOF"
    await _assert_auto(monkeypatch, caplog, mode, command)
    first, second = analyze(command).executable_nodes
    assert first.argv == (*argv.split(), "--release")
    assert second.argv == tuple(tail.split()[1:])
    assert first.source_span[1] <= command.index(tail) < second.source_span[0]


@pytest.mark.parametrize("redirect", ["2>err", ">/dev/null"])
@pytest.mark.parametrize("layout", ["{} build.log", "build.log {}"])
@pytest.mark.parametrize("position", [p.format("env LC_ALL=C {}") for p in _POSITIONS] + ["{}", "env LC_ALL=C {}"])
async def test_grep_file_arguments(monkeypatch, caplog, mode, redirect, layout, position):
    command = position.format(f"grep -q ready {layout.format(redirect)}")
    await _assert_auto(monkeypatch, caplog, mode, command)


@pytest.mark.parametrize("redirect", ["2>err", ">/dev/null"])
@pytest.mark.parametrize("layout", ["{} ready <<'EOF'", "ready {} <<'EOF'", "<<'EOF' {} ready", "ready <<'EOF' {}"])
async def test_grep_heredoc_arguments(monkeypatch, caplog, mode, redirect, layout):
    command = f"env LC_ALL=C grep -q {layout.format(redirect)}\nready\nEOF"
    await _assert_auto(monkeypatch, caplog, mode, command)
    assert analyze(command).executable_nodes[0].argv == ("env", "LC_ALL=C", "grep", "-q", "ready")


@pytest.mark.parametrize("program", ["wc -l", "sort -u", "head -n 1", "cat"])
@pytest.mark.parametrize("position", _POSITIONS)
async def test_other_env_programs(monkeypatch, caplog, mode, program, position):
    command = position.format(f"env LC_ALL=C {program} 2>err build.log")
    await _assert_auto(monkeypatch, caplog, mode, command)


@pytest.mark.parametrize(
    "command",
    [
        "if env LC_ALL=C bash 2>err ./build.sh; then echo ok; fi",
        "! env LC_ALL=C 2>err cat file",
        "! env LC_ALL=C bash -s 2>err build.log",
        "! env LC_ALL=C xargs 2>err grep",
        "! env LC_ALL=C grep -q ready >$log build.log",
        "env LC_ALL=C grep -q 2>err ready <<EOF\nready\nEOF",
        "bash ./build.sh <<'EOF'word --release\nhello\nEOF",
        "bash ./build.sh 2>err --release <<'EOF' && bash -s\nhello\nEOF",
        "bash ./build.sh <<'EOF' 2>err --release || env LC_ALL=C bash\nhello\nEOF",
        "bash ./build.sh 2>err --release <<'EOF' | bash\nhello\nEOF",
    ],
)
async def test_unresolved_redirects_and_operands(monkeypatch, caplog, mode, command):
    await _assert_carrier_sensitivity(monkeypatch, caplog, mode, False, command, "", "unresolved")


@pytest.mark.parametrize("operator", ["&&", "||", "|"])
async def test_sensitive_heredoc_operand(monkeypatch, caplog, mode, operator):
    command = f"bash ./build.sh 2>err --release <<'EOF' {operator} cat .env\nhello\nEOF"
    await _assert_carrier_sensitivity(monkeypatch, caplog, mode, False, command, "", "legacy")
