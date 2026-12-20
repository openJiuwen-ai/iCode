# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for approval safety classification helpers."""

from __future__ import annotations

import pytest

from chrys.service.approval.safety_classifier import (
    ShellReviewReason,
    path_arg_may_access_sensitive_data,
    prejudge_source_may_access_sensitive_data,
    shell_arg_may_access_sensitive_data,
    shell_argv_may_access_sensitive_data,
    shell_command_may_access_sensitive_data,
    shell_command_review_reason,
    target_may_access_sensitive_data,
)
from chrys.service.tools.builtins.shell_filter import approval_shell_words
from tests.support.prejudge import require_grammars


@pytest.mark.parametrize(
    ("argv", "sensitive"),
    [
        (("grep", "-F", "$DEMO_TOKEN", "README.md"), False),
        (("printenv", "DEMO_TOKEN"), True),
        ((r"C:\Tools\PrInTeNv.EXE", "DEMO_TOKEN"), True),
        (("env", "A=1", "printenv"), True),
        ((r"C:\Tools\ENV.EXE", "A=1", "/usr/bin/PrintEnv.EXE"), True),
        (("bash", "-c", "echo '$DEMO_TOKEN'"), False),
        (("bash", "-c", 'echo "$DEMO_TOKEN"'), True),
        (("/bin/sh", "-c", "printf fixture"), None),
        (("/bin/sh", "-c", "</dev/null printf fixture"), None),
        (("/bin/sh", "-c", "printenv"), True),
        (("dash", "-c", "printf fixture"), None),
        (("zsh", "-c", "printf fixture"), None),
        (("timeout", "5", "/bin/sh", "-c", "printf fixture"), None),
        (("exec", "bash", "-c", "printenv"), True),
        (("exec", "-a", "fixture", "bash", "-c", "printenv"), True),
        (("exec", "-cla", "fixture", "bash", "-c", "echo fixture"), False),
        (("exec", "-clafixture", "bash", "-c", "printenv"), True),
        (("exec", "-clafixture", "bash", "-c", "echo fixture"), False),
        (("time", "-p", "printenv"), True),
        (("builtin", "eval", "printenv"), True),
        (("command", "exec", "bash", "-c", "printenv"), True),
        (("command", "builtin", "eval", "printenv"), True),
        (("coproc", "bash", "-c", "printenv"), None),
        (("EXEC", "bash", "-c", "printenv"), None),
        (("/tmp/builtin", "eval", "printenv"), None),
        (("xargs", "exec", "bash", "-c", "printenv"), None),
        (("exec", "-a"), None),
        (("exec", "-a", "fixture", "bash", "-c", "(printf fixture)"), None),
        (("builtin", "printf", "fixture"), False),
        (("builtin", "printenv"), False),
        (("builtin", "env"), False),
        (("builtin", "--", "bash", "-c", "printenv"), False),
        (("time", "-p", "printf", "fixture"), False),
        (("eval", "echo", "$DEMO_TOKEN"), True),
        (("eval", "echo", "'$DEMO_TOKEN'"), False),
        (("command", "-v", "eval", "echo $DEMO_TOKEN"), False),
        (("command", "-pv", "eval", "echo $DEMO_TOKEN"), False),
        (("command", "-pp", "eval", "echo $DEMO_TOKEN"), True),
        (("COMMAND", "-pv", "echo"), None),
        (("/tmp/command", "-pv", "echo"), None),
        (("xargs", "command", "-pv", "echo"), None),
        (("EvAl", "echo '$DEMO_TOKEN'"), None),
        (("/tmp/EVAL.EXE", "echo '$DEMO_TOKEN'"), None),
        (("env", "eval", "echo '$DEMO_TOKEN'"), None),
        (("timeout", "5", "bash", "-c", "echo $DEMO_TOKEN"), True),
        (("timeout", "--signal=TERM", "--", "5m", "/bin/bash", "-lc", "echo $DEMO_TOKEN"), True),
        (("nice", "-n", "5", "timeout", "5", "bash", "-c", "echo $DEMO_TOKEN"), True),
        (("xargs", "-0", "-n1", "bash", "-c", "echo $DEMO_TOKEN"), True),
        (("xargs", "-0", "-r", "-n", "1", "bash", "-c", "echo $DEMO_TOKEN"), True),
        (("xargs", "-0rn", "1", "bash", "-c", "echo $DEMO_TOKEN"), True),
        (("xargs", "-0rn1", "bash", "-c", "echo $DEMO_TOKEN"), True),
        (("XARGS.EXE", "-0rn1", "BASH.EXE", "-c", "echo $DEMO_TOKEN"), True),
        (("xargs.exe", "-0rn1", "bash.exe", "-c", "echo $DEMO_TOKEN"), True),
        (("/usr/bin/XaRgS", "-0rn1", "/bin/BaSh", "-c", "echo $DEMO_TOKEN"), True),
        ((r"C:\tools\XaRgS.EXE", "-0rn1", r"C:\tools\BaSh.EXE", "-c", "echo $DEMO_TOKEN"), True),
        (("TIMEOUT", "5", "Nice", "-n1", "XARGS", "-0rn1", "BASH", "-c", "echo $DEMO_TOKEN"), True),
        (("TIMEOUT", "5", "XaRgS", "-I{}", "BASH", "-c", "echo $DEMO_TOKEN"), None),
        (("XaRgS", "--version"), False),
        (("XARGS", "-0rn1", "BASH", "-c", "echo '$DEMO_TOKEN'"), False),
        (("echo", "XARGS", "BASH", "-c", "$DEMO_TOKEN"), False),
        (("xargs", "-0r", "--max-args=1", "--", "bash", "-c", "echo $DEMO_TOKEN"), True),
        (("xargs", "--null", "--max-args", "1", "bash", "-c", "echo $DEMO_TOKEN"), True),
        (("xargs", "-0rn", "1", "grep", "-F", "bash", "-c", "$DEMO_TOKEN"), False),
        (("xargs", "-0rd", "-", "grep", "-F", "$DEMO_TOKEN"), False),
        (("xargs", "-v", "bash", "-c", "echo $DEMO_TOKEN"), None),
        (("xargs", "-0rn"), None),
        (("xargs", "--max-args", "--", "bash", "-c", "echo $DEMO_TOKEN"), None),
        (("xargs", "--max-args="), None),
        (("xargs", "--version"), False),
        (("xargs", "-0r"), False),  # Default command is echo.
        (("timeout", "-vsTERM", "5", "bash", "-c", "echo $DEMO_TOKEN"), True),
        (("timeout", "-vs", "TERM", "5", "bash", "-c", "echo $DEMO_TOKEN"), True),
        (("timeout", "-vk", "5"), None),
        (("nice", "-n-5", "timeout", "-vsTERM", "5", "bash", "-c", "echo $DEMO_TOKEN"), True),
        (("nice", "-n"), None),
        (("nice", "--help"), False),
        (("sudo", "-nuroot", "nice", "-n1", "bash", "-c", "echo $DEMO_TOKEN"), True),
        (("sudo", "-nZ", "bash", "-c", "echo $DEMO_TOKEN"), None),
        (("timeout", "5", "env", "-iuDEMO", "bash", "-c", "echo $DEMO_TOKEN"), True),
        (("nice", "-n1", "env", "-S", "bash -c 'echo $DEMO_TOKEN'"), None),
        (("bash", "-c", "timeout 5 bash -c 'echo $DEMO_TOKEN'"), True),
        (("bash", "-c", "timeout 5 xargs -I{} bash -c 'echo $DEMO_TOKEN'"), None),
        (("bash", "-c", "xargs -I{} echo '{}' && echo \"$DEMO_TOKEN\""), True),
        (("echo", "bash", "-c", "$DEMO_TOKEN"), False),
        (("grep", "-F", "bash", "-c", "$DEMO_TOKEN"), False),
        (("timeout", "5", "grep", "-F", "bash", "-c", "$DEMO_TOKEN"), False),
        (("timeout", "--help", "5", "bash", "-c", "echo $DEMO_TOKEN"), False),
        (("xargs", "--replace=bash", "echo", "bash", "-c", "$DEMO_TOKEN"), None),
    ],
)
def test_certified_argv_keeps_literal_tokens_and_explicit_child_source_distinct(argv, sensitive):
    require_grammars("tree_sitter", "tree_sitter_bash")
    assert shell_argv_may_access_sensitive_data(argv, shell_name="bash") is sensitive


@pytest.mark.parametrize("shell_name", ["bash", "git_bash"])
@pytest.mark.parametrize("head", ["xargs", "/usr/bin/XARGS", r"C:\tools\XaRgS.EXE", "/bin/BaSh", "COMMAND", "EvAl"])
def test_incomplete_argv_preserves_potential_carrier_identity(shell_name, head):
    assert shell_argv_may_access_sensitive_data((head, "-c"), shell_name=shell_name, complete=False) is None


@pytest.mark.parametrize(
    ("argv", "sensitive"),
    [
        (("bash",), None),
        (("bash", "-s", "--", "fixture.sh"), None),
        (("sh", "-s", "fixture.sh"), None),
        (("sh", "--", "-"), None),
        (("bash", "/dev//stdin"), None),
        (("bash", "--", "/dev/fd/0"), None),
        (("bash", "--unknown", "fixture.sh"), None),
        (("bash", "-o"), None),
        (("bash", "-ce", "printf fixture"), False),
        (("bash", "-cs", "echo $DEMO_TOKEN"), True),
        (("bash", "--noprofile", "--", "./fixture.sh"), False),
        (("sh", "./fixture.sh"), False),
        (("bash", "--help"), False),
        (("bash", "--version"), False),
        (("timeout", "5", "ash"), None),
        (("busybox",), None),
        (("busybox", "--"), None),
        (("busybox", "--help"), False),
        (("busybox", "cat", "fixture.txt"), False),
        (("busybox", "sh", "fixture.sh"), False),
        (("busybox", "sh", "-s", "fixture.sh"), None),
        (("busybox", "ash", "-c", "printf fixture"), None),
        (("busybox", "hush", "-c", "printf fixture"), None),
        ((r"C:\Tools\BusyBox.EXE", "ASh.EXE", "-c", "echo $DEMO_TOKEN"), True),
        (("printf", "%s", "bash", "busybox", "sh"), False),
    ],
)
def test_child_source_input_from_argv(argv, sensitive):
    require_grammars("tree_sitter", "tree_sitter_bash")
    assert shell_argv_may_access_sensitive_data(argv, shell_name="bash") is sensitive


@pytest.mark.parametrize(
    ("argv", "sensitive"),
    [
        (("/bin/ASH.EXE",), None),
        (("mksh",), None),
        (("yash",), None),
        (("rbash",), None),
        (("hush",), None),
        (("BUSYBOX.EXE",), None),
        (("BUSYBOX.EXE", "sh"), None),
        (("busybox", "--"), None),
        (("busybox", "cat"), False),
    ],
)
def test_child_source_input_from_incomplete_argv(argv, sensitive):
    assert shell_argv_may_access_sensitive_data(argv, shell_name="git_bash", complete=False) is sensitive


@pytest.mark.parametrize("shell", ["ash", "mksh", "yash", "rbash", "hush"])
def test_child_source_input_preserves_legacy_shell_names(shell):
    require_grammars("tree_sitter", "tree_sitter_bash")
    command = f"{shell} -c 'printf fixture'"
    assert prejudge_source_may_access_sensitive_data(command, shell_name="bash") is None
    assert shell_command_may_access_sensitive_data(command, shell_name="bash") is False


@pytest.mark.parametrize("dialect", ["bash", "git_bash"])
@pytest.mark.parametrize(
    ("command", "sensitive"),
    [
        ("sh <<'EOF'\nprintf fixture\nEOF", None),
        ("bash <<'EOF'\nprintf fixture\nEOF", None),
        ("sh <<< 'printf fixture'", None),
        ("bash <<< 'printf fixture'", None),
        ("printf fixture | sh", None),
        ("printf fixture | bash", None),
        ("sh < fixture.sh", None),
        ("sh -s ./fixture.sh", None),
        ("bash -s -- ./fixture.sh", None),
        ("timeout 5 busybox hush", None),
        ('echo "$(printf fixture | /bin/ASH.EXE)"', None),
        ('busybox "$FIXTURE_APPLET"', None),
        ('busybox s"$FIXTURE_SUFFIX"', None),
        ('sh -s; echo "$DEMO_TOKEN"', True),
        ("printf '%s' 'bash' 'busybox sh'", False),
        ("bash -c 'printf fixture'", False),
        ("bash --help", False),
        ("busybox cat fixture.txt", False),
    ],
)
def test_child_source_input_from_source(command, sensitive, dialect):
    require_grammars("tree_sitter", "tree_sitter_bash")
    assert prejudge_source_may_access_sensitive_data(command, shell_name=dialect) is sensitive
    assert (shell_command_review_reason(command, shell_name=dialect) is ShellReviewReason.SENSITIVE_TARGET) is (
        sensitive is True
    )


@pytest.mark.parametrize(
    ("argv", "expected"),
    [
        (("source", "/dev/stdin"), None),
        ((".", "--", "/dev/fd/0"), None),
        (("builtin", "source", "/dev//stdin"), None),
        (("command", ".", "/proc/1234/fd/7"), None),
        (("source", "/proc/1234/fd/0"), None),
        (("source", "/proc/0123//fd/2"), None),
        (("source", "/proc/12a/fd/0"), False),
        (("command", "-p", "builtin", "source", "--", "/dev/stdin"), None),
        (("source", "$FIXTURE_PATH"), None),
        (("source", "../../../../dev/stdin"), False),
        (("printf", "%s", "source", "/dev/fd/0"), False),
        (("bash", "/proc/1234/fd/0"), None),
        (("source",), None),
        (("source", "./fixture.sh"), False),
        ((".", "./fixture.sh"), False),
        (("nohup", "sh"), None),
        (("setsid", "-f", "sh", "-c", "printf fixture"), None),
        (("stdbuf", "-oL", "sh"), None),
        (("doas", "-u", "fixture", "sh"), None),
        (("nohup", "--", "bash", "-c", "echo $DEMO_TOKEN"), True),
        (("setsid", "-fw", "--", "bash", "-c", "echo $DEMO_TOKEN"), True),
        (("setsid", "--fork", "--wait", "printf", "fixture"), False),
        (("stdbuf", "--input=0", "--output", "L", "--", "bash", "-c", "echo $DEMO_TOKEN"), True),
        (("doas", "-nufixture", "--", "bash", "-c", "echo $DEMO_TOKEN"), True),
        (("su", "--shell", "/bin/sh", "fixture"), None),
        (("setsid", "--unknown", "printf", "fixture"), None),
        (("stdbuf", "--output"), None),
        (("doas", "-u"), None),
        (("doas", "--help", "printf", "fixture"), None),
        (("nohup", "--version", "printf", "fixture"), None),
        (("su", "--version"), False),
        (("su", "fixture"), None),
        (("busybox", "env", "sh"), None),
        (("busybox", "timeout", "5", "sh"), None),
        (("busybox", "xargs", "sh"), None),
        (("busybox", "nohup", "sh"), None),
        (("busybox", "env"), True),
        (("busybox", "env", "MODE=fixture"), True),
        (("busybox", "env", "-u", "MODE", "printf", "fixture"), None),
        ((r"C:\Tools\BuSyBoX.EXE", "TIMEOUT.EXE", "5", "bash"), None),
        (("nohup", "printf", "fixture"), False),
        (("setsid", "-f", "printf", "fixture"), False),
        (("stdbuf", "-oL", "printf", "fixture"), False),
        (("doas", "-u", "fixture", "printf", "fixture"), False),
        (("nohup", "--help"), False),
        (("busybox", "cat", "fixture.txt"), False),
        (("printf", "%s", "source /dev/stdin"), False),
    ],
)
def test_stream_source_carrier_argv(argv, expected):
    require_grammars("tree_sitter", "tree_sitter_bash")
    assert shell_argv_may_access_sensitive_data(argv, shell_name="bash") is expected


@pytest.mark.parametrize(
    ("argv", "expected"),
    [
        (("source",), None),
        ((".",), None),
        (("NOHUP.EXE",), None),
        (("setsid", "-w"), None),
        (("stdbuf",), None),
        (("doas",), None),
        (("su",), None),
        (("busybox", "nohup"), None),
        (("busybox", "env"), None),
        (("busybox", "setsid"), None),
        (("busybox", "cat"), False),
    ],
)
def test_stream_source_carrier_incomplete_argv(argv, expected):
    assert shell_argv_may_access_sensitive_data(argv, shell_name="git_bash", complete=False) is expected


@pytest.mark.parametrize("dialect", ["bash", "git_bash"])
@pytest.mark.parametrize(
    ("command", "expected"),
    [
        ("printf fixture | source /dev/stdin", None),
        ("printf fixture | . /dev/stdin", None),
        ("printf fixture | source /dev/fd/0", None),
        ("source <(printf fixture)", None),
        ("builtin source /dev/stdin", None),
        ("command . /proc/1234/fd/0", None),
        ("bash /proc/1234/fd/0", None),
        ('echo "$(source /dev/stdin)"', None),
        ("source ./fixture.sh", False),
        (". ./fixture.sh", False),
        ("printf fixture | nohup sh", None),
        ("setsid -f sh -c 'printf fixture'", None),
        ("stdbuf -oL sh", None),
        ("doas -u fixture sh", None),
        ("su fixture", None),
        ("busybox env sh", None),
        ("busybox timeout 5 sh", None),
        ("busybox xargs sh", None),
        ("busybox nohup sh", None),
        ("busybox env", True),
        ("BuSyBoX.EXE NOHUP.EXE bash", None),
        ("source '/proc/2/f'd/7", None),
        ('command -p source "$FIXTURE_PATH"', None),
        ("nohup bash -c 'echo $DEMO_TOKEN'", True),
        ("setsid --unknown printf fixture", None),
        ("doas -s", None),
        ('source /dev/stdin; echo "$DEMO_TOKEN"', True),
        ("nohup printf fixture", False),
        ("busybox cat fixture.txt", False),
        ("printf '%s' 'source /dev/stdin'", False),
    ],
)
def test_stream_source_carrier_source(command, expected, dialect):
    require_grammars("tree_sitter", "tree_sitter_bash")
    assert prejudge_source_may_access_sensitive_data(command, shell_name=dialect) is expected
    assert (shell_command_review_reason(command, shell_name=dialect) is ShellReviewReason.SENSITIVE_TARGET) is (
        command.startswith("source /dev/stdin;")
    )


def test_shell_sensitive_analysis_caps_pathological_unclosed_substitutions() -> None:
    """Large malformed substitution input is conservatively judged instead of rescanned quadratically."""
    assert shell_command_review_reason("$(" * 2000, shell_name="zsh") is ShellReviewReason.UNRESOLVED_SYNTAX
    command = "$(" * 5000
    assert shell_command_review_reason(command, shell_name="zsh") is ShellReviewReason.UNRESOLVED_SYNTAX
    assert prejudge_source_may_access_sensitive_data(command, shell_name="bash") is True


@pytest.mark.parametrize("shell_name", ["bash", "git_bash"])
@pytest.mark.parametrize(
    ("command", "enhanced", "ordinary_sensitive"),
    [
        ('echo "$(bash -c printenv)"', True, True),
        ('echo "$(BaSh -c printenv)"', True, False),
        ("echo `BASH -c printenv`", True, False),
        ("cat <(BASH -c printenv)", True, False),
        ("echo fixture > >(BASH -c printenv)", True, False),
        ('echo "$(XARGS -0rn1 BASH -c printenv)"', True, False),
        ('echo "$(nice bash -c printenv)"', True, False),
        ('echo "$(eval printenv)"', True, False),
        ("exec bash -c printenv", True, False),
        ("/bin/sh -c 'printf fixture'", None, False),
        ("/bin/sh -c '</dev/null printf fixture'", None, False),
        ("/bin/sh -c printenv", True, True),
        ("echo \"$(/bin/sh -c 'printf fixture')\"", None, False),
        ("exec -a x bash -c printenv", True, False),
        ("time printenv", True, False),
        ("builtin eval printenv", True, False),
        ("command exec bash -c printenv", True, False),
        ("coproc bash -c printenv", None, False),
        ('echo "$( (bash -c printenv) )"', None, False),
        ('echo "$({ printenv; })"', None, True),
        ('echo "$(if true; then bash -c printenv; fi)"', None, True),
        ('echo "$(for i in 1; do xargs -0 bash -c printenv; done)"', None, False),
        ('echo "$(! printenv)"', None, True),
        ('echo "$(time printenv)"', True, False),
        ('echo "$(time -p x=1 printenv)"', True, False),
        ('echo "$(x=1 printenv)"', True, True),
        ('echo "$( (cat .env) )"', None, True),
        ('echo "$(x=1 env)"', True, True),
        ('echo "$(coproc fixture { printf fixture; })"', None, False),
        ('echo "$(f () { printf fixture; }; f)"', None, False),
        ('echo "$(f() { printf fixture; }; f)"', None, False),
        ('echo "$(case x in x) printf fixture;; esac)"', None, False),
        ('echo "$(time (printf fixture))"', None, False),
        ('echo "$(time -p printf fixture)"', False, False),
        ("echo \"$(exec -a fixture bash -c 'echo fixture')\"", False, False),
        ('echo "$(builtin printf fixture)"', False, False),
        ('echo "$(builtin printenv)"', False, False),
        ('echo "$(builtin -- bash -c printenv)"', False, False),
        ("grep -F '$(if true; then printenv; fi)' README.md", False, False),
        ("echo 'exec bash -c printenv'", False, False),
        ('echo "$(echo "$(XARGS -Z BASH -c x)")"', None, False),
        ('echo "$(xargs "$FIXTURE_FLAGS" BASH -c printenv)"', None, False),
        ('echo "$(echo "$(BASH -c printenv)")"', True, False),
        ("""echo "$(printf '%s' ")"; XARGS -0rn1 BASH -c printenv)" """.strip(), True, False),
        ('echo "$(BASH -c printenv</dev/null)"', True, False),
        ('echo "$(BASH -c)"', None, False),
        ('echo "$(eval printenv); $(XARGS -Z BASH -c x)"', True, False),
        ("echo \"$(xargs -0 bash -c 'echo fixture')\"", False, False),
        ('grep -F "$DEMO_TOKEN" README.md', True, True),
        ("grep -F '$DEMO_TOKEN' README.md", False, False),
        ("grep -F '$(XARGS -0 BASH -c printenv)' README.md", False, False),
        (r'grep -F "\$(XARGS -0 BASH -c printenv)" README.md', False, False),
        (r'echo "\`BASH -c printenv\`"', False, False),
        ('grep -F "<(BASH -c printenv)" README.md', False, False),
        ('grep -F ">(BASH -c printenv)" README.md', False, False),
        ("echo ';' XARGS -0 BASH -c printenv", False, False),
        (r"echo \; XARGS -0 BASH -c printenv", False, False),
        ("echo fixture # $(XARGS -0 BASH -c printenv)", False, False),
        (r"echo fixture\ #$(BASH -c printenv)", True, False),
        ("grep -F bash -c printenv README.md", False, False),
        ("echo $(echo $(echo $(echo $(echo fixture))))", None, False),
        ("cat .env", True, True),
        ('echo "$(xargs -0 bash -c printenv </dev/null)"', True, False),
        ('echo "$(</dev/null xargs -0 bash -c printenv)"', None, False),
        ('echo "`xargs -0 bash -c printenv`"', True, False),
        ('echo "`\\"xargs\\" -0 bash -c printenv`"', True, False),
        ('echo "$(xargs -n 1 bash -c printenv)"', True, False),
        ("echo \"$(xargs -n $(printf '%s' 1) bash -c printenv)\"", None, False),
        ("echo \"$(cat .e'n'v)\"", True, True),
        ('echo "$((1 + 2))"', False, False),
        ('echo "$((1 + $(xargs -n 1 bash -c printenv)))"', True, False),
        ("echo '$((1 + 2))'", False, False),
        ('echo "$( \t\n )"', False, False),
        ('echo "$(\u00a0)"', None, False),
    ],
)
def test_carrier_aware_prejudge_source_analysis(command, enhanced, ordinary_sensitive, shell_name):
    require_grammars("tree_sitter", "tree_sitter_bash")
    assert prejudge_source_may_access_sensitive_data(command, shell_name=shell_name) is enhanced
    assert (shell_command_review_reason(command, shell_name=shell_name) is ShellReviewReason.SENSITIVE_TARGET) is (
        ordinary_sensitive
    )


@pytest.mark.parametrize(
    ("source", "expected"),
    [
        (r"echo $'\''$(xargs -Z printf fixture)", None),
        (r"echo $'\''$(printf fixture)", False),
        ("""bash -c 'trap "printf fixture" EXIT'""", None),
        ("""bash -c 'builtin trap "printf fixture" EXIT'""", None),
        ("bash -c 'trap -p'", False),
        ("bash -c 'printf fixture'", False),
    ],
)
def test_review_p2_dec07_child_source(source, expected):
    require_grammars("tree_sitter", "tree_sitter_bash")
    assert prejudge_source_may_access_sensitive_data(source, shell_name="bash") is expected


def test_review_p2_dec07_decoded_prefix_is_checked_before_uncertainty():
    assert shell_argv_may_access_sensitive_data(("cat", ".env"), shell_name="bash", complete=False) is True
    assert shell_argv_may_access_sensitive_data(("cat", "fixture.txt"), shell_name="bash", complete=False) is False


@pytest.mark.parametrize(
    ("command", "expected"),
    [
        ("<fixture.txt time printf café", None),
        (">| /dev/null time printf café", None),
        ('<"$FIXTURE_PATH" time printf café', None),
        ("FIXTURE_MODE=1 <fixture.txt time printf café", None),
        ("<fixture.txt FIXTURE_MODE=1 >fixture-output.txt time printf café", None),
        ('<<<"time" time printf café', None),
        ("! <fixture.txt time printf café", None),
        ("<fixture.txt&>fixture-output.txt time printf café", None),
        ("<<'FIXTURE' time bash\nprintf café\nFIXTURE\n", None),
        ("time bash <<'FIXTURE'\nprintf café\nFIXTURE\n", None),
        ("<<-'FIXTURE' time bash\n\tprintf café\n\tFIXTURE\n", None),
        ("time bash <<-'FIXTURE'\n\tprintf café\n\tFIXTURE\n", None),
        ("FIXTURE_MODE=1&>fixture-output.txt time printf café", None),
        ("FIXTURE_MODE=1 &>fixture-output.txt time printf café", None),
        ("FIXTURE_MODE=1&>>fixture-output.txt time printf café", None),
        ("FIXTURE_MODE=1 &>>fixture-output.txt time printf café", None),
        ("<<'time' printf café time\nfixture time\ntime\n", False),
        ("<<-'time' printf café time\n\tfixture time\n\ttime\n", False),
        ("<<'FIXTURE' printf café\n<<'literal' time bash\nFIXTURE\n", False),
        ("printf café <<-'FIXTURE'\n\t<<'literal' time bash\n\tFIXTURE\n", False),
        ("printf café <<\\FIXTURE\n<<'literal' time bash\nFIXTURE\n", False),
        ("<<'FIXTURE' printf café\n<<'literal' time bash\nFIXTURE\n<fixture.txt time printf café", None),
        ("FIXTURE_MODE=time&>time printf café time", False),
        ("FIXTURE_MODE=time &>time printf café time", False),
        ("FIXTURE_MODE=time&>>time printf café time", False),
        ('FIXTURE_MODE="&>time" printf café time', False),
        ('<<<"time" printf café time', False),
        ("! <time printf café time", False),
        ("<fixture.txt&>time printf café time", False),
        ("'!' <fixture.txt time printf café", False),
        (r"<fixture\&\>time printf café time", False),
        ("<time& printf café time", False),
        ("<time FIXTURE_MODE=time >fixture-output.txt printf café time", False),
        ("FIXTURE_MODE=time printf café", False),
        ("2>fixture.txt time printf café", None),
        ('<"${FIXTURE_PATH}" printf café time', False),
        ("FIXTURE_MODE=1 <time printf café", False),
        ("<time printf café time", False),
        ("""'>' fixture.txt time printf café""", False),
        ("2 >fixture.txt time printf café", False),
        pytest.param("cat <<'FIXTURE'\n'\nFIXTURE\n<fixture.txt time printf café\n# '\n", None, id="first-line-quoted"),
        pytest.param(
            "printf café\ncat <<'FIXTURE'\n'\nFIXTURE\n<fixture.txt time printf café\n# '\n",
            None,
            id="later-line-quoted",
        ),
        pytest.param(
            "printf café\ncat <<-'FIXTURE'\n\t'\n\tFIXTURE\n<fixture.txt time printf café\n# '\n",
            None,
            id="later-line-tabs",
        ),
        pytest.param(
            "cat <<'ONE'\nfixture\nONE\ncat <<'FIXTURE'\n'\nFIXTURE\n<fixture.txt time printf café\n# '\n",
            None,
            id="sequential-quoted",
        ),
        pytest.param(
            "printf café\ncat <<'FIXTURE'\n'\nFIXTURE\nprintf café time\n# '\n",
            False,
            id="later-line-no-carrier",
        ),
        pytest.param(
            "printf café\ncat <<'FIXTURE'\n<<'literal' time bash\nFIXTURE\nprintf café",
            False,
            id="literal-body-not-command",
        ),
        pytest.param("printf '%s' 'café\ncat <<FIXTURE\nfixture\nFIXTURE\n'", False, id="multiline-quoted-text"),
        pytest.param("cat <<FIXTURE\nfixture café\nFIXTURE\nprintf café", None, id="uncertified-unquoted"),
        pytest.param("cat <<'ONE' <<'TWO'\nfirst café\nONE\nsecond\nTWO\nprintf café", None, id="uncertified-multiple"),
        pytest.param("cat <<'FIXTURE'\nfixture café\n", None, id="uncertified-unterminated"),
        pytest.param("bash -o <<'FIXTURE' posix\nprintf café\nFIXTURE\n", None, id="header-option-interleaved"),
        pytest.param("bash -o posix <<'FIXTURE'\nprintf café\nFIXTURE\n", None, id="header-option-trailing"),
        pytest.param(
            "time bash -O <<-'FIXTURE' extglob\n\tprintf café\n\tFIXTURE\n",
            None,
            id="header-wrapped-option-interleaved",
        ),
        pytest.param(
            "time bash -O extglob <<-'FIXTURE'\n\tprintf café\n\tFIXTURE\n",
            None,
            id="header-wrapped-option-trailing",
        ),
        pytest.param(
            "bash -o <<'FIXTURE' posix ./fixture.sh\nprintf café\nFIXTURE\n",
            False,
            id="header-explicit-script",
        ),
        pytest.param("printf <<'bash' café time\nfixture\nbash\n", False, id="header-non-carrier"),
        pytest.param("<<'FIXTURE' time printf café\nfixture\nFIXTURE\n", None, id="header-leading-prefix-preserved"),
        pytest.param("bash -o <<FIXTURE posix\nprintf café\nFIXTURE\n", None, id="header-unsupported-header"),
    ],
)
def test_review_p2_leading_redirection_source(command, expected):
    from chrys.service.approval.prejudge_v2 import analyze

    require_grammars("tree_sitter", "tree_sitter_bash")
    analysis = analyze(command)
    assert not analysis.executable_nodes
    assert analysis.unsupported == ("unsupported_input",)
    assert prejudge_source_may_access_sensitive_data(command, shell_name="bash", missing_ast=True) is expected


def test_uncertified_child_source_preserves_approval_on_parser_failure(monkeypatch):
    from chrys.service.approval import prejudge_v2

    def failed_analysis(command: str, *, dialect: str):
        raise ImportError("fixture grammar unavailable")

    monkeypatch.setattr(prejudge_v2, "analyze", failed_analysis)
    command = 'echo "$(printf fixture)"'
    assert prejudge_source_may_access_sensitive_data(command, shell_name="bash") is None
    assert shell_command_review_reason(command, shell_name="bash") is ShellReviewReason.UNRESOLVED_SYNTAX


@pytest.mark.parametrize(
    "path",
    [
        "~/.git-credentials",
        "~/Library/Keychains/login.keychain-db",
        "~/.kube/config",
        "~/.config/gh/hosts.yml",
        "~/.azure/accessTokens.json",
        "~/.azure/msal_token_cache.json",
        "~/.azure/msal_token_cache.bin",
    ],
)
def test_path_arg_flags_common_credential_stores(path: str) -> None:
    assert path_arg_may_access_sensitive_data({"path": path}) is True


@pytest.mark.parametrize(
    "raw_args",
    [
        {"arguments": ["~/.git-credentials"]},
        {"args": {"input": "~/.ssh/id_rsa"}},
    ],
)
def test_opaque_skill_script_arguments_are_not_reinterpreted_as_path_fields(raw_args: dict[str, object]) -> None:
    """Script tokens stay opaque; mandatory script approval is their security boundary."""
    assert path_arg_may_access_sensitive_data(raw_args) is False


@pytest.mark.parametrize(
    "path",
    [
        ".git/config",
        ".git/config.worktree",
        ".git/hooks/pre-commit",
        "/workspace/repo/.git/hooks/post-checkout",
    ],
)
def test_target_flags_git_execution_surfaces(path: str) -> None:
    assert target_may_access_sensitive_data(path) is True


@pytest.mark.parametrize("command", ["echo $PATH", "echo %PATH%", "echo hi"])
def test_shell_classification_does_not_escalate_non_sensitive_commands(command: str) -> None:
    assert shell_command_may_access_sensitive_data(command) is False


@pytest.mark.parametrize("path", [".env.example", ".env.sample", ".env.template"])
def test_env_template_exclusions_are_not_sensitive_but_env_is(path: str) -> None:
    assert target_may_access_sensitive_data(path) is False
    assert target_may_access_sensitive_data(".env") is True


@pytest.mark.parametrize(
    "command",
    [
        "cat .env*",
        "cat .env?",
        "cat *.env",
        "cat '*.env'",
        "cat ~/.ssh/id_rsa*",
        "grep secret .env*",
    ],
)
def test_shell_classification_flags_globbed_sensitive_targets(command: str) -> None:
    """Globs must not hide .env or private-key reads from the approval gate."""
    assert shell_command_may_access_sensitive_data(command) is True


@pytest.mark.parametrize(
    "command",
    [
        "cat /proc/self/environ",
        "cat /proc/thread-self/environ",
        "cat /proc/1234/environ",
    ],
)
def test_shell_classification_flags_proc_environ(command: str) -> None:
    assert shell_command_may_access_sensitive_data(command) is True


@pytest.mark.parametrize("command", ["env A=", "env A= B=", "env A=0 B="])
def test_env_empty_assignment_still_dumps_the_environment(command: str) -> None:
    assert shell_command_may_access_sensitive_data(command) is True


@pytest.mark.parametrize("command", ["cat .en''v", "rg secret .en''v", "en''v", "'env'"])
def test_shell_args_normalize_quote_concatenation(command: str) -> None:
    """Some approvals show a normalized command; sensitivity must read the same tokens."""
    assert shell_arg_may_access_sensitive_data({"command": command}, shell_name="bash") is True


def test_shell_args_json_payload_classifies_and_malformed_json_fails_open() -> None:
    assert shell_arg_may_access_sensitive_data('{"command": "echo $API_KEY"}') is True
    assert shell_arg_may_access_sensitive_data('{"command":') is False


@pytest.mark.parametrize(
    ("arguments", "sensitive"),
    [
        (("-c", "-", "printenv PR_DEC03_FIXTURE"), True),
        (("-c", "--", "printenv PR_DEC03_FIXTURE"), True),
        (("-c", "+", "printenv PR_DEC03_FIXTURE"), True),
        (("-c", "+", "-o", "posix", "printenv PR_DEC04_FIXTURE"), True),
        (("+", "-c", "printenv PR_DEC04_FIXTURE"), True),
        (("-c", "+", "-o", "posix", "printf fixture", "printenv PR_DEC04_FIXTURE"), False),
        (("-xc", "-", "printenv PR_DEC03_FIXTURE"), True),
        (("-co", "posix", "-", "printenv PR_DEC03_FIXTURE"), True),
        (("-c", "-O", "extglob", "--", "printenv PR_DEC03_FIXTURE"), True),
        (("-c", "+o", "posix", "-", "printf fixture"), False),
        (("-c", "-", "printf fixture", "printenv PR_DEC03_FIXTURE", "printenv PR_DEC03_FIXTURE"), False),
        (("-c", "-", ""), False),
        (("-c", "-", "--", "printenv PR_DEC03_FIXTURE"), False),
        (("-c", "-"), None),
        (("-c", "--"), None),
        (("-c", "+", "-o", "posix"), None),
        (("-co", "-"), None),
        (("-c", "--unknown", "printf fixture"), None),
        (("-oc", "posix", "-", "printf fixture"), None),
        (("-", "./fixture.sh"), False),
    ],
)
@pytest.mark.parametrize("dialect", ["bash", "git_bash"])
def test_review_p2_bash_command_argv(arguments, sensitive, dialect):
    require_grammars("tree_sitter", "tree_sitter_bash")
    assert shell_argv_may_access_sensitive_data(("BaSh.EXE", *arguments), shell_name=dialect) is sensitive


@pytest.mark.parametrize(
    ("command", "sensitive"),
    [
        ("bash -c - 'printenv PR_DEC03_FIXTURE'", True),
        ("bash -c + -o posix 'printenv PR_DEC04_FIXTURE'", True),
        ("bash + -c 'printf fixture' 'printenv PR_DEC04_FIXTURE'", False),
        ("timeout 5 bash -c - 'printenv PR_DEC03_FIXTURE'", True),
        ("echo \"$(bash -c - 'printenv PR_DEC03_FIXTURE')\"", True),
        ("bash -c - 'printenv PR_DEC03_FIXTURE'; sh", True),
        ('bash -c - "$FIXTURE_COMMAND"', None),
        ("bash -c - 'printf fixture' 'printenv PR_DEC03_FIXTURE'", False),
        ("sh -c - 'printf fixture'", None),
    ],
)
def test_review_p2_bash_command_source(command, sensitive):
    require_grammars("tree_sitter", "tree_sitter_bash")
    assert shell_command_review_reason(command, shell_name="bash") is not ShellReviewReason.SENSITIVE_TARGET
    assert prejudge_source_may_access_sensitive_data(command, shell_name="bash") is sensitive


@pytest.mark.parametrize("dialect", ["bash", "git_bash"])
@pytest.mark.parametrize("complete", [False, True])
@pytest.mark.parametrize(
    "argv",
    [("busybox", "printenv"), ("/usr/bin/BuSyBoX.EXE", "PrInTeNv.ExE", "PR_DEC03_FIXTURE")],
)
def test_review_p2_busybox_environment_argv(argv, complete, dialect):
    classified = shell_argv_may_access_sensitive_data(argv, shell_name=dialect, complete=complete)
    assert classified is (True if complete else None)
    assert classified is shell_argv_may_access_sensitive_data(argv[1:], shell_name=dialect, complete=complete)


@pytest.mark.parametrize(
    ("command", "sensitive"),
    [
        ("busybox printenv", True),
        ("/usr/bin/BuSyBoX.EXE PrInTeNv.ExE PR_DEC03_FIXTURE", True),
        ("timeout 5 busybox printenv PR_DEC03_FIXTURE", True),
        ('echo "$(busybox printenv PR_DEC03_FIXTURE)"', True),
        ('busybox printenv "$FIXTURE_VARIABLE"', True),
        ("busybox printenv PR_DEC03_FIXTURE; sh", True),
        ("busybox env", True),
        ("busybox env MODE=fixture", True),
        ("busybox env sh", None),
        ("busybox --unknown printenv", None),
        ('busybox "$FIXTURE_APPLET"', None),
        ("busybox cat fixture.txt", False),
        ("busybox --list", False),
        ("printf '%s' 'busybox printenv'", False),
    ],
)
def test_review_p2_busybox_environment_source(command, sensitive):
    require_grammars("tree_sitter", "tree_sitter_bash")
    assert shell_command_review_reason(command, shell_name="bash") is not ShellReviewReason.SENSITIVE_TARGET
    assert prejudge_source_may_access_sensitive_data(command, shell_name="bash") is sensitive


def test_shell_classification_uses_decoded_words_and_preserves_templates() -> None:
    assert shell_command_may_access_sensitive_data('cat ".env"', shell_name="bash")
    assert not shell_command_may_access_sensitive_data('cat "$HOME/.env.example"', shell_name="bash")
    assert shell_command_review_reason('cat "$path"', shell_name="bash") is ShellReviewReason.UNRESOLVED_SYNTAX
    assert shell_command_review_reason('cat ".env" "$path"', shell_name="bash") is ShellReviewReason.SENSITIVE_TARGET


def test_approval_shell_words_join_literal_fragments() -> None:
    assert approval_shell_words("""cat 'Release 'Notes.txt""", shell_name="bash") == (
        ("cat", False),
        ("Release Notes.txt", False),
    )


@pytest.mark.parametrize(
    ("shell", "command"),
    [
        ("cmd", "echo Done!"),
        ("cmd", "echo 100%"),
        ("pwsh", "Compare-Object $a $b"),
        ("bash", 'echo "$PATH"'),
        ("bash", 'cat "${HOME}/.env.example"'),
    ],
)
def test_literal_punctuation_and_simple_data_words_do_not_require_sensitive_review(shell, command):
    assert not shell_command_may_access_sensitive_data(command, shell_name=shell)


def test_cmd_environment_expansion_still_requires_review():
    assert shell_command_may_access_sensitive_data("echo %PATH%", shell_name="cmd")


@pytest.mark.parametrize(
    ("shell", "command", "reason"),
    [
        ("pwsh", "Get-Content 'report-?.txt'", ShellReviewReason.UNRESOLVED_SYNTAX),
        ("powershell", 'Get-Content "report-[0-9].txt"', ShellReviewReason.UNRESOLVED_SYNTAX),
        ("cmd", "dir report-*.txt", ShellReviewReason.UNRESOLVED_SYNTAX),
        ("pwsh", "Get-Content report.txt", None),
        ("cmd", "dir report.txt", None),
        ("bash", "grep 'a*b' report.txt", None),
    ],
)
def test_wildcards_in_windows_path_arguments_require_review(shell, command, reason):
    assert shell_command_review_reason(command, shell_name=shell) is reason


def test_nested_indirection_beyond_recursion_limit_fails_closed():
    """Shell indirection deeper than _MAX_SHELL_SENSITIVE_RECURSION must require review instead of failing open."""
    deep_sensitive = """bash -c 'bash -c '\\''bash -c "bash -c printenv"'\\'''"""
    assert shell_command_review_reason(deep_sensitive, shell_name="bash") is ShellReviewReason.UNRESOLVED_SYNTAX
    assert shell_command_may_access_sensitive_data(deep_sensitive, shell_name="bash") is True

    # 3 levels deep with a plain non-sensitive leaf still finishes analysis cleanly.
    three_deep_benign = """bash -c 'bash -c "bash -c echo"'"""
    assert shell_command_review_reason(three_deep_benign, shell_name="bash") is None
    assert shell_command_may_access_sensitive_data(three_deep_benign, shell_name="bash") is False


@pytest.mark.parametrize(
    "command",
    [
        "'printenv'",
        "'env'",
        'pr""intenv',
        r"pr\intenv",
        "pr\\\nintenv",
        "/usr/bin/env",
        "/usr/bin/printenv",
        "PRINTENV",
        "/usr/bin/PRINTENV",
        "ENV",
        "PrInTeNv.EXE",
        "LANG=C printenv",
        "LANG=C env",
        "FOO=1 printenv",
        'FOO="a\nb" printenv',
        "env -u BAR FOO=1 printenv",
        "env -iu BAR printenv",
        "env --unset=BAR FOO=1 printenv",
        "env -i",
        "env -u BAR",
        "env FOO=1",
        "env >/dev/null",
        "env 2>/dev/null",
        "ls >| /dev/null | printenv",
        "ls >| /dev/null |& printenv",
        "ls >|| printenv",
        r"echo \>| printenv",
        "ls >>| printenv",
        "ls &>| printenv",
        "ls <>| printenv",
        ">| /dev/null printenv",
        "env 2\\\n>/dev/null",
        "env&>out",
        "echo a\r#; printenv",
        "env -C a\r# printenv echo",
        "sudo -u 0 >/dev/null printenv echo",
        "env -C 1 >/dev/null printenv echo",
        "env -C '1'>/dev/null printenv echo",
        "env -C 1&>out printenv echo",
        "command printenv",
        "command -p printenv",
        "sudo env",
        "sudo -u root printenv",
        "sudo -nuroot printenv",
        "sudo --askpass printenv",
        "for i in 1 2; do env LANG=C; done",
        "for i in 1 2; do sh -c 'printenv'; done",
        "if sudo printenv; then echo ok; fi",
        "diff <(ls a) <(printenv)",
        "tee >(printenv) </dev/null",
        "echo hi > >(printenv)",
        "env FOO=<(ls) printenv",
        "diff <(ls) <(ls) # input\nprintenv",
        "tee >(cat); printenv",
        "cat <<\\EOF\nhello (world)\nEOF\nprintenv",
        r"cat <<'EOF' | echo \<<" + "\nhello (world)\nEOF\nprintenv",
        "cat <<'END-OF-FILE'\nhello (world)\nEND-OF-FILE\nprintenv",
        "cat <<'END.OF.FILE'\nENDXOFXFILE\nEND.OF.FILE\nprintenv",
        "cat <<'END.OF.FILE'\nENDXOFXFILE\nprintenv",
    ],
)
def test_decoded_environment_dump_requires_review(command):
    assert shell_command_review_reason(command, shell_name="bash") is ShellReviewReason.SENSITIVE_TARGET
    assert shell_command_may_access_sensitive_data(command)


@pytest.mark.parametrize(
    "command",
    [
        "env FOO=1 -u BAR printenv",
        "env -S 'printenv'",
        "env >\\\n>/dev/null",
        "env > >out",
        "env >",
        "env > (",
        "env > )",
        "ls >|",
        "ls >| | wc -l",
        "sudo --unknown printenv",
        "xargs --help printenv",
        "xargs --version printenv",
        "xargs -0 --help",
        "xargs -n 1 --version",
        "xargs -",
        "xargs --eof sh",
        "xargs --replace sh",
        "xargs --max-lines sh",
        "xargs -Z wc -l",
        "xargs -n",
        "xargs -n '' wc -l",
        "xargs -I '' wc -l",
        "xargs -E",
        "xargs -E -- wc -l",
        "xargs -E '' printenv",
        "xargs --eof= printenv",
        "xargs -n1 printenv",
        "xargs -I{} env",
        "xargs -P4 bash -c 'echo hi'",
        "xargs -0rn1 sudo printenv",
        "for i in 1 2; do xargs -n 1 printenv; done",
        "diff <(ls a",
        "diff <(ls a) <(ls b",
        "cat <<(ls)",
        "cat >>(ls)",
        r"echo \<<",
        r"cat <<'EOF' | echo \<<" + "\nhello (world)\nEOF",
        "cat <<EOF\nhello (world)\nEOF",
        "cat <<'EOF' | cat <<'EOF2'\nhello\nEOF\n(printenv)\nEOF2",
        "cat <<'END.OF.FILE'\nENDXOFXFILE\nhello (world)",
        "if command -Z git; then echo ok; fi",
    ],
)
def test_uncertain_command_positions_require_review(command):
    assert shell_command_review_reason(command, shell_name="bash") is ShellReviewReason.UNRESOLVED_SYNTAX


@pytest.mark.parametrize("operator", ["&>", "&>>"])
@pytest.mark.parametrize("shell", ["dash", "sh", "", "bash", "zsh", "git_bash"])
def test_combined_output_redirect_depends_on_shell(shell, operator):
    command = f": {operator}/dev/null printenv"
    expected = None if shell in {"bash", "zsh", "git_bash"} else ShellReviewReason.UNRESOLVED_SYNTAX
    assert shell_command_review_reason(command, shell_name=shell) is expected
    assert shell_command_review_reason(f"env{operator}out", shell_name=shell) is not None


@pytest.mark.parametrize(
    "command",
    [
        "env BUILD.ID=sample",
        "for x in 1; do 'printenv'; done",
        "env su -c printenv",
        "env busybox env",
        "env eval printenv",
        "env coproc printenv",
        "env nice -n 10 printenv",
        "env nice bash -c printenv",
    ],
)
def test_environment_dump_or_opaque_wrapper_cannot_skip_review(command):
    assert shell_command_may_access_sensitive_data(command, shell_name="zsh")


@pytest.mark.parametrize(
    "command",
    [
        'echo "|" printenv',
        "echo 'left; printenv right'",
        "echo '>'",
        "echo 2 >/dev/null",
        "ls >/dev/null",
        "ls >| /dev/null",
        "ls 1>| /dev/null",
        "ls >|/dev/null",
        "ls >| /dev/null | wc -l",
        r"echo \>| /dev/null",
        r"echo \\>| /dev/null",
        "xargs --help",
        "xargs --version",
        "xargs -E '' wc -l",
        'xargs -E "" wc -l',
        "xargs --eof= wc -l",
        "xargs --eof='' wc -l",
        "xargs -0E '' wc -l",
        "env 2&>out",
        "env 2&>>out",
        "echo > '>'",
        "echo foo\\ ",
        "command -v printenv",
        "command -V env",
        "command -pv printenv",
        "if command -v git >/dev/null; then echo ok; fi",
        "if command -p -v git >/dev/null; then echo ok; fi",
        "if ! command -v git >/dev/null; then echo missing; fi",
        "while command -V git >/dev/null; do echo ok; done",
        "if command -pv git; then echo ok; fi",
        "env -u BAR ls",
        "for x in 1; do echo hi; done",
        "for i in 1 2; do xargs -n 1 wc -l; done",
        "for i in 1 2; do LANG=C xargs -n 1 wc -l; done",
        "if env FOO=1 true; then echo ok; fi",
        "for i in 1 2; do env LANG=C ls; done",
        "if sudo -n true; then echo ok; fi",
        "if command ls; then echo ok; fi",
        "! command ls",
        "diff <(ls a) <(ls b)",
        "tee >(cat) </dev/null",
        "echo hi > >(cat)",
        'echo "<(printenv)"',
    ],
)
def test_literal_data_and_non_dump_commands_do_not_require_review(command):
    assert shell_command_review_reason(command, shell_name="bash") is None


@pytest.mark.parametrize(
    "command",
    [
        "cat <<'END-OF-FILE'\nhello (world)\nEND-OF-FILE",
        'cat <<"END-OF-FILE"\nhello (world)\nEND-OF-FILE',
        "cat <<-'END-OF-FILE'\n\thello (world)\n\tEND-OF-FILE",
        "cat <<'END-OF-FILE' | grep hello\nhello (world)\nEND-OF-FILE",
        "cat <<'END.OF.FILE'\nENDXOFXFILE\nhello (world)\nEND.OF.FILE",
        "cat <<'EOF' | grep hello\nhello (world)\nEOF",
        "cat <<'EOF' | grep hello # literal input\nhello (world)\nEOF",
        "cat <<'EOF' | grep '<<'\nstd::cout << f(x);\nEOF",
        "cat <<'EOF' | grep \"<<\"\nstd::cout << f(x);\nEOF",
        "cat <<'EOF' <<< foo\nhello (world)\nEOF",
        "cat <<'EOF' # see << docs\nhello (world)\nEOF",
        r"cat <<'EOF' | echo \<\<" + "\nhello (world)\nEOF",
        "cat <<\\EOF\nhello (world)\nEOF",
        "cat <<-\\END-OF-FILE\n\thello (world)\n\tEND-OF-FILE",
        "cat <<'EOF'\r\nhello (world)\r\nEOF",
        "cat <<'EOF' | grep \\\n'<<'\nhello (world)\nEOF",
        "cat <<'EOF'\r\nhello (world)\r\nEOF\r\nls",
        "cat <<'EOF' > notes.txt\nhello (world)\nEOF",
        "cat <<'EOF' >| /dev/null\nhello (world)\nEOF",
        "cd dir && cat <<'EOF'\nhello (world)\nEOF",
        'true || cat <<"EOF" 2>/dev/null\nhello (world)\nEOF',
        "true; cat <<-'EOF' | grep hello\n\thello (world)\n\tEOF",
        'cat <<-"EOF" > notes.txt\n\thello (world)\n\tEOF',
    ],
)
def test_literal_heredoc_skips_body(command):
    assert shell_command_review_reason(command, shell_name="bash") is None


@pytest.mark.parametrize(
    "command",
    [
        "cat <<'EOF' | printenv\nhello\nEOF",
        "cd dir && cat <<'EOF' | 'printenv'\nhello\nEOF",
        "printenv && cat <<'EOF'\nhello\nEOF",
        "cat <<'EOF' > .env\nhello\nEOF",
        "ls >| .env",
        "cat <<'EOF' | xargs --eof sh\nhello\nEOF",
        "cat <<'EOF' | grep hello\nhello (world)\nEOF\n(printenv)",
        "cat <<'END-OF-FILE'\nhello (world)\nEND-OF-FILE\n(printenv)",
        "cd dir && cat <<'EOF'\nhello (world)\nEOF\nprintenv",
        "if command printenv; then echo ok; fi",
        "if command -p env; then echo ok; fi",
        "if env; then echo ok; fi",
        "for x in 1; do 'printenv'; done",
    ],
)
def test_compound_commands_still_require_review(command):
    assert shell_command_review_reason(command, shell_name="bash") is not None


@pytest.mark.parametrize(
    "options",
    [
        "-n1",
        "-P4",
        "-I{}",
        "-L1",
        "-EEOF",
        r"-d\n",
        "-s1024",
        "-0rn1",
        "-0rI{}",
        "-0P4",
        "-n 1",
        "-P 4",
        "-I {}",
        "-L 1",
        "-E EOF",
        "--replace={}",
        "--max-lines=1",
        "--eof=EOF",
        "--max-args=1",
        "--max-procs=4",
        r"--delimiter=\n",
        "--max-chars=1024",
    ],
)
def test_xargs_explicit_options_preserve_benign_target(options):
    command = f"find . -name '*.py' | xargs {options} wc -l {{}}"
    assert shell_command_review_reason(command, shell_name="bash") is None


def test_prejudge_retains_environment_dump_detection_for_sh():
    assert prejudge_source_may_access_sensitive_data("printenv", shell_name="sh") is True


def test_literal_heredoc_parentheses_do_not_hide_a_following_subshell():
    literal = "cat <<'EOF'\nhello (world)\nEOF\n"
    assert shell_command_review_reason(literal, shell_name="bash") is None
    for command in ("(printenv)", literal + "(printenv)"):
        assert shell_command_review_reason(command, shell_name="bash") is ShellReviewReason.UNRESOLVED_SYNTAX
