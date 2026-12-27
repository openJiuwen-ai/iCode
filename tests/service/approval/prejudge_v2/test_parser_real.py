# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.
"""Run the actual Bash grammar when the optional feature is installed."""

from __future__ import annotations

import pytest

from chrys.service.approval.prejudge_v2 import CommandMatch, Matcher, Policy, Route, Rule, analyze, load_policy, route
from tests.support.prejudge import require_grammars

require_grammars("tree_sitter", "tree_sitter_bash")


@pytest.mark.parametrize(
    ("field", "tokens"), [("argv_exact", ("fixture-tool", "status")), ("argv_first", ("fixture-tool",))]
)
@pytest.mark.parametrize(
    ("executable", "allowed"), [("fixture-tool", True), ("FIXTURE-TOOL", False), ("/usr/bin/fixture-tool", False)]
)
def test_yaml_authorization_matches_the_literal_executable(field, tokens, executable, allowed):
    policy = Policy("enforce", "fixture", (Rule("fixture", Matcher(field, tokens)),))
    command = f"{executable} status"
    analysis = analyze(command, dialect="bash")
    assert analysis.coverage_complete
    assert analysis.executable_nodes[0].argv == (executable, "status")
    assert route(command, "bash", policy).route is (Route.ALLOW if allowed else Route.DEFER)


def test_rule_matches_are_grouped_by_command_node():
    rules = (
        Rule("echo", Matcher("argv_first", ("echo",))),
        Rule("echo-first", Matcher("argv_exact", ("echo", "one"))),
    )
    result = route("echo one; echo two", "bash", Policy("enforce", "fixture", rules))
    assert result.route is Route.ALLOW
    assert result.matches == (
        CommandMatch((0, 8), ("echo", "echo-first")),
        CommandMatch((10, 18), ("echo",)),
    )
    assert not result.matches_truncated


@pytest.mark.parametrize(
    ("command", "expected"),
    [
        ("cat 0</dev/null", (CommandMatch((0, 3), ("plain",)),)),
        ("cat 0<&- 0>&-", (CommandMatch((0, 3), ("plain",)),)),
        ("cat 0 </dev/null", (CommandMatch((0, 5), ("zero",)),)),
        ("! cat 0</dev/null", (CommandMatch((2, 5), ("plain",)),)),
        ("cat 0</dev/null extra", ()),
        ("cat >log 0 </dev/null", (CommandMatch((0, len("cat >log 0")), ("zero",)),)),
    ],
)
def test_shadow_exact_match_distinguishes_descriptors_from_arguments(command, expected):
    rules = (
        Rule("plain", Matcher("argv_exact", ("cat",))),
        Rule("zero", Matcher("argv_exact", ("cat", "0"))),
    )
    result = route(command, "bash", Policy("shadow", "fixture", rules))
    assert result.route is result.policy_candidate is Route.DEFER
    assert result.matches == expected


@pytest.mark.parametrize("operator", ["&&", "||"])
@pytest.mark.parametrize("left", ["echo first", "echo first 2>err"])
@pytest.mark.parametrize("gap", [" ", "\n  ", " # check\n  ", "\n# first\n# second\n\t"])
def test_list_redirect_belongs_to_final_command(operator, left, gap):
    prefix = f"{left} {operator}{gap}! "
    command = f"{prefix}cat 0</dev/null 2>&1"
    analysis = analyze(command)
    first, last = analysis.executable_nodes
    assert first.argv == ("echo", "first")
    assert last.argv == ("cat",)
    assert last.source_span == (len(prefix), len(prefix) + 3)
    assert analysis.command_suffixes[-1] == (last.source_span[1], len(command))
    assert all(end <= len(left) for _, end in analysis.command_suffixes[:-1])


@pytest.mark.parametrize(
    "prefix",
    [
        "true && ",
        "false || ",
        "true &&\n  ",
        "false || # check\n  ",
        "printf hello | ",
        "printf hello |& ",
        "printf hello | # check\n  ",
        "printf hello | tr a b | ",
        "true && printf hello | ",
    ],
)
@pytest.mark.parametrize(
    ("suffix", "expected"),
    [
        (">log extra", ("cat", "extra")),
        (">log extra 2>&1", ("cat", "extra")),
        (">log extra 2>err more", ("cat", "extra", "more")),
        ("0</dev/null", ("cat",)),
        ("0 </dev/null", ("cat", "0")),
        (">log '$arg'", ("cat", "$arg")),
        ('>log "$arg"', None),
    ],
)
def test_shadow_exact_match_for_final_command(prefix, suffix, expected):
    command = f"{prefix}cat {suffix}"
    *before, last = analyze(command).executable_nodes
    assert before[0].argv == (("printf", "hello") if prefix.startswith("printf") else (prefix.split()[0],))
    assert tuple(before) == analyze(prefix + "cat").executable_nodes[:-1]
    assert last.argv == expected
    rules = tuple(
        Rule(" ".join(argv), Matcher("argv_exact", argv))
        for argv in [("cat",), ("cat", "0"), ("cat", "extra"), ("cat", "extra", "more"), ("cat", "$arg")]
    )
    result = route(command, "bash", Policy("shadow", "fixture", rules))
    assert result.route is result.policy_candidate is Route.DEFER
    matches = (CommandMatch(last.source_span, (" ".join(expected),)),) if expected else ()
    assert result.matches == matches


@pytest.mark.parametrize(
    "template",
    [
        "{} && echo ok",
        "{} || echo retry",
        "{} | cat",
        "if true; then {}; fi",
        "if false; then :; elif true; then echo start; {}; fi",
        "if false; then :; else {}; fi",
        "! {}",
        "true && ! {}",
        "if {}; then :; fi",
        "if false; then :; elif {}; then :; fi",
        "while {}; do break; done",
        "until {}; do break; done",
    ],
)
def test_nested_redirect_preserves_argument_span_and_prefix(template):
    command = template.format("bash ./build.sh >log --release 2>&1")
    start = command.index("bash")
    end = command.index(" 2>&1")
    analysis = analyze(command)
    (script,) = (node for node in analysis.executable_nodes if node.source_span[0] == start)
    assert script.argv == ("bash", "./build.sh", "--release")
    assert script.prefix == ("bash", "./build.sh")
    assert script.source_span == (start, end)
    assert (end, end + len(" 2>&1")) in analysis.command_suffixes


@pytest.mark.parametrize("prefix", ["bash ./build.sh", "env LC_ALL=C bash -e ./build.sh"])
@pytest.mark.parametrize(
    ("header", "arguments"),
    [
        ("2>err --release <<'EOF'", ("--release",)),
        ("<<'EOF' >out --release 2>&1", ("--release",)),
        (">out one <<'EOF' two", ("one", "two")),
        ("2>err one <<'EOF' >out two # note", ("one", "two")),
        ("<<'EOF' >out \"$arg\"", None),
        ("2> 0</dev/null extra <<'EOF'", None),
        ("2>err --release <<EOF", None),
    ],
)
def test_script_redirect_argv_around_heredoc(prefix, header, arguments):
    command = f"{prefix} {header}\nhello\nEOF"
    (script,) = analyze(command).executable_nodes
    before = tuple(prefix.split())
    assert script.prefix == before
    assert script.argv == (before + arguments if arguments else None)
    if arguments:
        assert script.source_span == (0, command.index(arguments[-1]) + len(arguments[-1]))


@pytest.mark.parametrize("prefix", ["! ", "printf hello | ", "true && ! "])
@pytest.mark.parametrize(
    ("header", "expected"),
    [
        ("<<'EOF' extra", ("cat", "extra")),
        ("<<'EOF' extra # comment", ("cat", "extra")),
        ("<<'EOF'", ("cat",)),
        ("<<'EOF' >out extra", None),
        ("<<'EOF' $arg", None),
        ("<<EOF extra", None),
    ],
)
def test_shadow_heredoc_arguments_belong_to_final_command(prefix, header, expected):
    command = f"{prefix}cat {header}\nhi\nEOF"
    node = analyze(command).executable_nodes[-1]
    assert node.argv == expected
    rules = (
        Rule("plain", Matcher("argv_exact", ("cat",))),
        Rule("extra", Matcher("argv_exact", ("cat", "extra"))),
    )
    result = route(command, "bash", Policy("shadow", "fixture", rules))
    assert result.route is result.policy_candidate is Route.DEFER
    if expected is None:
        assert not result.matches
    else:
        start = len(prefix)
        end = start + len("cat") if len(expected) == 1 else command.index("extra") + len("extra")
        assert result.matches == (CommandMatch((start, end), ("plain" if len(expected) == 1 else "extra",)),)


@pytest.mark.parametrize(
    ("redirects", "expected_argv"),
    [
        ('>"$log"', ("cat",)),
        ('>"$log" 2>&1', ("cat",)),
        ('2>&1 >"$log"', ("cat",)),
        (">log extra", ("cat", "extra")),
        (">log 'two words'", ("cat", "two words")),
        (">log extra 2>&1", ("cat", "extra")),
        (">log 2>&1 extra", ("cat", "extra")),
        ('>"$log" extra 2>&1', None),
        ('>"$log" extra', None),
        ("2>&- extra", ("cat", "extra")),
    ],
)
def test_redirect_target_is_not_argv(monkeypatch, redirects, expected_argv):
    monkeypatch.setenv("log", "out")
    command = f"cat {redirects}"
    analysis = analyze(command)
    (node,) = analysis.executable_nodes
    assert node.argv == expected_argv
    assert not analysis.command_suffixes
    rules = (
        Rule("plain", Matcher("argv_exact", ("cat",))),
        Rule("extra", Matcher("argv_exact", ("cat", "extra"))),
    )
    result = route(command, "bash", Policy("shadow", "fixture", rules))
    assert result.route is result.policy_candidate is Route.DEFER
    if expected_argv == ("cat",):
        assert result.matches == (CommandMatch((0, 3), ("plain",)),)
    elif expected_argv == ("cat", "extra"):
        end = command.index("extra") + len("extra")
        assert result.matches == (CommandMatch((0, end), ("extra",)),)
    else:
        assert not result.matches


@pytest.mark.parametrize(
    ("header", "expected_argv"),
    [
        ("cat >out.txt <<'TAG' file", ("cat", "file")),
        ("cat <<'TAG' file # comment", ("cat", "file")),
        ("cat 2>log >out.txt <<'TAG' file # comment", ("cat", "file")),
        ("cat >out.txt extra <<'TAG' file", None),
        ("cat >out.txt <<'TAG' file $other # comment", None),
        ("cat <<'TAG' >out.txt file", None),
        ("cat 2>log <<'TAG' >out.txt file # comment", None),
        ("cat <<'TAG' >out.txt 2>log file", None),
        ("cat <<'TAG' >out.txt", ("cat",)),
    ],
)
def test_shadow_heredoc_matches_only_complete_argv(header, expected_argv):
    command = f"{header}\nfixture\nTAG"
    rules = (
        Rule("short", Matcher("argv_exact", ("cat",))),
        Rule("full", Matcher("argv_exact", ("cat", "file"))),
    )
    (node,) = analyze(command).executable_nodes
    assert node.argv == expected_argv
    result = route(command, "bash", Policy("shadow", "fixture", rules))
    assert result.route is result.policy_candidate is Route.DEFER
    if expected_argv is None:
        assert not result.matches
    elif expected_argv == ("cat",):
        assert result.matches == (CommandMatch((0, 3), ("short",)),)
    else:
        end = len(header.split(" #")[0])
        assert result.matches == (CommandMatch((0, end), ("full",)),)


@pytest.mark.parametrize(
    ("last_command", "expected_candidate", "expected_route", "reason", "truncated"),
    [
        ("fixture-tool ok", Route.ALLOW, Route.ALLOW, "all_units_allowed", True),
        ("unknown", Route.DEFER, Route.DEFER, "unmatched_unit", False),
        ("fixture-tool .e'n'v", Route.ALLOW, Route.DEFER, "sensitive_target", True),
    ],
)
def test_rule_match_budget_does_not_limit_routing(last_command, expected_candidate, expected_route, reason, truncated):
    echo_rules = tuple(Rule(f"echo-{index}", Matcher("argv_first", ("echo",))) for index in range(32))
    rules = (*echo_rules, Rule("fixture", Matcher("argv_first", ("fixture-tool",))))
    result = route(f"echo ok; {last_command}", "bash", Policy("enforce", "fixture", rules))
    assert result.policy_candidate is expected_candidate
    assert result.route is expected_route
    assert result.reason_code == reason
    assert result.matches == (CommandMatch((0, 7), tuple(rule.id for rule in echo_rules)),)
    assert result.matches_truncated is truncated
    if expected_route is Route.ALLOW:
        assert result.executables == ("echo", "fixture-tool")


@pytest.mark.parametrize("dialect", ["bash", "git_bash"])
@pytest.mark.parametrize("source", ["printf -v label sample", "printf -vlabel sample", "printf '%n' label"])
def test_bash_stateful_printf_defers_even_with_a_matching_rule(dialect, source):
    policy = Policy("enforce", "fixture", (Rule("printf", Matcher("argv_first", ("printf",))),))
    assert route(source, dialect, policy).reason_code == "opaque_carrier"


@pytest.mark.parametrize(
    "cmd",
    [
        "git status",
        "git status && echo ok",
        "git status | wc -l",
        "git status; echo ok",
        "git 'status'",
        "g''it status",
        "{ git status; echo ok; }",
        "(git status; echo ok)",
    ],
)
def test_real_ast_never_mistakes_unknown_syntax_for_full_coverage(cmd):
    result = analyze(cmd, dialect="bash")
    assert result.syntax_valid
    assert result.executable_nodes
    assert result.coverage_complete
    assert all(node.argv is not None for node in result.executable_nodes)


@pytest.mark.parametrize(
    "cmd",
    [
        "rm -rf fixture 2>/dev/null",
        "FOO=1 rm fixture",
        "if true; then rm fixture; fi",
        "echo $(rm fixture)",
        'rm "$TARGET"',
        "git status > out.txt",
        "{rm,-rf,fixture}",
        "r? fixture",
        "command rm fixture",
        "env rm fixture",
        "time rm fixture",
    ],
)
def test_unsupported_commands_cannot_be_fully_allowed(cmd):
    result = analyze(cmd, dialect="bash")
    assert not result.coverage_complete


@pytest.mark.parametrize("dialect", ["cmd", "dash", "fish", "sh"])
def test_unsupported_shell_dialect_is_explicit_defer(dialect):
    result = analyze("git status", dialect=dialect)
    assert "unsupported_dialect" in result.unsupported
    assert not result.coverage_complete


@pytest.mark.parametrize(
    "cmd",
    [
        "rm -rf fixture 2>/dev/null",
        "FOO=1 rm fixture",
        "if true; then rm fixture; fi",
        "echo $(rm fixture)",
        "! rm fixture",
        "export A=$(rm fixture)",
    ],
)
def test_nested_executables_do_not_allow_unsupported_syntax(cmd):
    from chrys.service.approval.prejudge_v2 import Matcher, Policy, Rule

    result = analyze(cmd, dialect="bash")
    assert not result.coverage_complete
    policy = Policy(
        "enforce",
        "nested",
        tuple(Rule(name, Matcher("argv_first", (name,))) for name in ("rm", "echo", "true", "export")),
    )
    assert route(cmd, "bash", policy).route is Route.DEFER


def test_yaml_matchers_with_real_bash_ast(tmp_path):
    """Do not mock either the parser or the policy loader."""
    file = tmp_path / "prejudge.yaml"
    file.write_text(
        'schema_version: 1\nmode: "enforce"\npolicy_id: smoke\n'
        "rules:\n"
        "  - id: allow-status\n    effect: allow\n    target: command\n"
        "    match:\n      argv_exact: [git, status]\n"
        "  - id: allow-echo\n    effect: allow\n    target: command\n"
        "    match:\n      argv_first: [echo]\n",
        encoding="utf-8",
    )
    policy = load_policy(file)
    cases = (
        ("git status", Route.ALLOW),
        ("rm fixture", Route.DEFER),
        ('echo "rm"', Route.ALLOW),
        ("git status && rm fixture", Route.DEFER),
        ("git status && unknown_tool", Route.DEFER),
        ('echo "$(rm fixture)"', Route.DEFER),
        ('rm "$TARGET"', Route.DEFER),
        ("git status > out.txt", Route.DEFER),
        ("/bin/rm -rf fixture", Route.DEFER),
        ("command rm fixture", Route.DEFER),
    )
    for command, expected in cases:
        result = route(command, "bash", policy)
        assert result.route is expected, (command, expected, result)


@pytest.mark.parametrize(
    ("command", "argv"),
    [
        ("git\\\nstatus", ("git", "status")),
        ('rm -f "pyproject."*', ("rm", "-f", "pyproject.*")),
        ("rm -f {a,b}.txt", ("rm", "-f", "{a,b}.txt")),
        ("echo ~", ("echo", "~")),
    ],
)
def test_expansions_never_mistaken_for_static_exact_argv(command, argv):
    from chrys.service.approval.prejudge_v2 import Matcher, Policy, Rule

    # Structured matching must not confuse shell expansion with literal argv.
    policy = Policy("enforce", "regression", (Rule("allow", Matcher("argv_exact", argv)),))
    assert route(command, "bash", policy).route is not Route.ALLOW


@pytest.mark.parametrize("command", ["$'rm' x", r"$'\x72m' x"])
def test_ansi_c_literals_match_complete_argv(command):
    from chrys.service.approval.prejudge_v2 import Matcher, Policy, Rule

    policy = Policy(
        "enforce",
        "regression",
        (Rule("allow-rm", Matcher("argv_exact", ("rm", "x"))),),
    )
    analysis = analyze(command)
    assert analysis.syntax_valid
    assert analysis.coverage_complete
    assert analysis.executable_nodes[0].argv == ("rm", "x")
    result = route(command, "bash", policy)
    assert result.route is Route.ALLOW, (command, result)


def test_quoted_tilde_remains_literal():
    from chrys.service.approval.prejudge_v2 import Matcher, Policy, Rule

    policy = Policy("enforce", "regression", (Rule("allow", Matcher("argv_exact", ("echo", "~"))),))
    assert route("echo '~'", "bash", policy).route is Route.ALLOW


def test_assignment_prefix_cannot_certify_complete_argv():
    from chrys.service.approval.prejudge_v2 import Matcher, Policy, Rule

    allow = Policy(
        "enforce",
        "regression",
        (Rule("allow-rm", Matcher("argv_exact", ("rm", "fixture"))),),
    )
    result = analyze("FOO=1 rm fixture")
    assert any(node.prefix[:1] == ("rm",) for node in result.executable_nodes)
    assert route("FOO=1 rm fixture", "bash", allow).route is Route.DEFER


def test_numeric_pipeline_arguments_remain_static():
    result = analyze("cat file.txt | head -20 | grep pattern")
    assert result.syntax_valid
    assert result.coverage_complete
    assert [node.argv for node in result.executable_nodes] == [
        ("cat", "file.txt"),
        ("head", "-20"),
        ("grep", "pattern"),
    ]


@pytest.mark.parametrize("command", ["rm x\n)", "git status &&", "echo ok; ("])
def test_malformed_command_always_defers(command):
    from chrys.service.approval.prejudge_v2 import Matcher, Policy, Rule

    policy = Policy(
        "enforce",
        "regression",
        (Rule("allow-rm", Matcher("argv_exact", ("rm", "x"))),),
    )
    result = analyze(command)
    assert not result.syntax_valid
    assert not result.coverage_complete
    assert route(command, "bash", policy).route is Route.DEFER
