# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Exercise literal redirect arguments through the Bash auto-approval path."""

from __future__ import annotations

import pytest

from chrys.service.approval.prejudge_v2 import analyze
from chrys.service.approval.safety_classifier import ShellReviewReason, shell_command_review_reason
from tests.service.agent_middleware.test_prejudge_routing import _assert_carrier_sensitivity

pytestmark = pytest.mark.parametrize("mode", ["off", "shadow", "enforce"])
_SCRIPTS = ["bash ./build.sh", "env LC_ALL=C bash ./build.sh"]
_POSITIONS = ["if {}; then echo ok; fi", "while {}; do break; done", "! {}", "true && ! {}"]
_WRAPPERS = ["command", "command -p", "command env LC_ALL=C", "nice -n 1", "env LC_ALL=C", "/usr/bin/env LC_ALL=C"]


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
        ("{} <<'EOF'", "&& echo ok >result"),
        ("{} <<'EOF'", "&& echo ok && echo done"),
        ("{} <<'EOF'", "&& echo ok | cat"),
        ("{} <<'EOF'", "&& ! false"),
        ("<<'EOF' {}", "&& echo ok"),
        ("{} <<'EOF'", "|| echo fail"),
        ("{} <<'EOF'", "|| echo fail >result"),
        ("<<'EOF' {}", "|| echo fail"),
        ("{} <<'EOF'", "| cat"),
        ("{} <<'EOF'", "| cat >result"),
        ("{} <<'EOF'", "| cat | cat"),
        ("{} <<'EOF'", "| cat && echo ok"),
    ],
)
async def test_independent_heredoc_operand(monkeypatch, caplog, mode, argv, before_redirect, layout, tail):
    header = "--release " + layout.format("2>err") if before_redirect else layout.format("2>err --release")
    command = f"{argv} {header} {tail}\nhello\nEOF"
    await _assert_auto(monkeypatch, caplog, mode, command)
    first, *following = analyze(command).executable_nodes
    assert first.argv == (*argv.split(), "--release")
    standalone = analyze(tail.split(" ", 1)[1]).executable_nodes
    assert [node.argv for node in following] == [node.argv for node in standalone]
    assert first.source_span[1] <= command.index(tail) < following[0].source_span[0]


@pytest.mark.parametrize("redirect", ["2>err", ">/dev/null"])
@pytest.mark.parametrize("layout", ["{} build.log", "build.log {}"])
@pytest.mark.parametrize("position", ["{}", *_POSITIONS])
@pytest.mark.parametrize("prefix", ["grep", *(f"{wrapper} grep" for wrapper in _WRAPPERS)])
async def test_grep_file_arguments(monkeypatch, caplog, mode, redirect, layout, position, prefix):
    command = position.format(f"{prefix} -q ready {layout.format(redirect)}")
    await _assert_auto(monkeypatch, caplog, mode, command)


@pytest.mark.parametrize("redirect", ["2>err", ">/dev/null"])
@pytest.mark.parametrize("layout", ["{} ready <<'EOF'", "ready {} <<'EOF'", "<<'EOF' {} ready", "ready <<'EOF' {}"])
@pytest.mark.parametrize("wrapper", _WRAPPERS)
async def test_grep_heredoc_arguments(monkeypatch, caplog, mode, redirect, layout, wrapper):
    command = f"{wrapper} grep -q {layout.format(redirect)}\nready\nEOF"
    await _assert_auto(monkeypatch, caplog, mode, command)
    assert analyze(command).executable_nodes[0].argv == (*wrapper.split(), "grep", "-q", "ready")


@pytest.mark.parametrize("position", ["{}", *_POSITIONS])
@pytest.mark.parametrize("body", ["echo ready", "printf hello"])
@pytest.mark.parametrize("suffix", ["probe 2>err", "2>err probe"])
async def test_literal_child_command_label(monkeypatch, caplog, mode, position, body, suffix):
    command = position.format(f"bash -c '{body}' {suffix}")
    await _assert_auto(monkeypatch, caplog, mode, command)
    assert any(node.argv == ("bash", "-c", body, "probe") for node in analyze(command).executable_nodes)


@pytest.mark.parametrize("prefix", ["bash ./build.sh", "env LC_ALL=C grep -q ready"])
@pytest.mark.parametrize("name", ["notes#1.txt", "docs/guide.md#setup", "release#1"])
@pytest.mark.parametrize("quote", ["", '"'])
@pytest.mark.parametrize("comment", ["", " # comment"])
async def test_hash_inside_redirect_argument(monkeypatch, caplog, mode, prefix, name, quote, comment):
    command = f"{prefix} 2>err {quote}{name}{quote}{comment}"
    await _assert_auto(monkeypatch, caplog, mode, command)
    (node,) = analyze(command).executable_nodes
    assert node.argv == (*prefix.split(), name)
    assert node.source_span == (0, len(command) - len(comment))


@pytest.mark.parametrize("header", ["<<'EOF'", ">log <<'EOF'", "<<'EOF' >log"])
async def test_subshell_heredoc_preserves_ordinary_review(monkeypatch, caplog, mode, header):
    command = f"( bash ./build.sh ) {header}\nhello\nEOF"
    assert shell_command_review_reason(command, shell_name="bash") is ShellReviewReason.UNRESOLVED_SYNTAX
    await _assert_carrier_sensitivity(
        monkeypatch, caplog, mode, False, command, "bash", "clear", clear_reason="redirected_statement"
    )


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
        "! command -p 2>err grep",
        "! command env LC_ALL=C 2>err grep",
        "! nice -n 1 2>err grep",
        "if bash -c 2>err probe; then echo ok; fi",
        "! bash -cs 'echo ready' 2>err probe",
        "! command grep -q ready >$log build.log",
        "command grep -q 2>err ready <<EOF\nready\nEOF",
        "bash ./build.sh 2>err notes#*",
        "! env LC_ALL=C grep -q ready >$log build.log",
        "env LC_ALL=C grep -q 2>err ready <<EOF\nready\nEOF",
        "bash ./build.sh <<'EOF'word --release\nhello\nEOF",
        "bash ./build.sh 2>err --release <<'EOF' && bash -s\nhello\nEOF",
        "bash ./build.sh <<'EOF' 2>err --release || env LC_ALL=C bash\nhello\nEOF",
        "bash ./build.sh 2>err --release <<'EOF' | bash\nhello\nEOF",
        "bash ./build.sh 2>err --release <<'EOF' && echo ok | bash\nhello\nEOF",
        "bash ./build.sh 2>err --release <<'EOF' | cat && bash -s\nhello\nEOF",
    ],
)
async def test_unresolved_redirects_and_operands(monkeypatch, caplog, mode, command):
    await _assert_carrier_sensitivity(monkeypatch, caplog, mode, False, command, "", "unresolved")


@pytest.mark.parametrize("operator", ["&&", "||", "|", "&& echo ok |", "| cat &&"])
async def test_sensitive_heredoc_operand(monkeypatch, caplog, mode, operator):
    command = f"bash ./build.sh 2>err --release <<'EOF' {operator} cat .env\nhello\nEOF"
    await _assert_carrier_sensitivity(monkeypatch, caplog, mode, False, command, "", "legacy")


async def test_child_command_with_label_still_reviews_source(monkeypatch, caplog, mode):
    command = "! bash -c 'cat .env' 2>err probe"
    await _assert_carrier_sensitivity(monkeypatch, caplog, mode, False, command, "bash", "legacy")
