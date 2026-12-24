# Copyright (c) 2026 Chrys. All rights reserved.

"""Deterministic action facts used by the evidence Ledger.

The design follows Ledger's ``ActionTracker`` discipline: derive state only
from executed actions and the exact output shown to the worker, fail
conservatively when a write target cannot be proved, and never ask an LLM to
classify or validate evidence.
"""

from __future__ import annotations

import re
import shlex
from dataclasses import dataclass
from pathlib import Path
from typing import Final

from .models import EvidenceActionClass

ActionClass = EvidenceActionClass

_FILE_PATH_RE: Final[re.Pattern[str]] = re.compile(
    r"(?<![\w/])([a-zA-Z0-9_./-]+\."
    r"(?:py|pyx|c|h|cpp|hpp|js|jsx|ts|tsx|md|rst|txt|cfg|toml|yaml|yml|json|sh|ini|csv|html|css|java|go|rs))"
    r"(?![\w/])"
)
_RESULT_FILE_RE: Final[re.Pattern[str]] = re.compile(
    r"(?m)^(?:File:\s+)?([^\s:]+\.(?:py|pyx|c|h|cpp|hpp|js|jsx|ts|tsx|md|rst|txt|cfg|toml|yaml|yml|json|sh|ini|csv|html|css|java|go|rs))(?::\d+|\s|$)"
)
_TRUNCATION_RE: Final[re.Pattern[str]] = re.compile(
    r"\[[^\]\n]*truncated|output (?:of your last command )?(?:was |is )?too long",
    re.IGNORECASE,
)
_CD_PREFIX_RE: Final[re.Pattern[str]] = re.compile(r"^\s*cd\s+\S+\s*&&\s*")
_FILTER_PIPE_RE: Final[re.Pattern[str]] = re.compile(r"\|\s*(?:grep|wc|tail|head|awk|sort|uniq|cut|sed)\b")
_FULL_VIEW_RE: Final[re.Pattern[str]] = re.compile(r"\b(?:cat|nl|less|more)\s+\S+")
_REGION_STAGE_RE: Final[re.Pattern[str]] = re.compile(
    r"^\s*(?:sed\s+-n\s+['\"]?\d+(?:,\d+)?p\b|head\s+(?:-n\s*|-)\d+\b)"
)
_FULL_VIEW_STAGE_RE: Final[re.Pattern[str]] = re.compile(r"^\s*(?:cat\s+\S|nl(?:\s+-\S+)*\s+\S)")
_SED_RANGE_RE: Final[re.Pattern[str]] = re.compile(r"\bsed\s+-n\s+['\"]?(\d+),(\d+)p")
_SED_SINGLE_RE: Final[re.Pattern[str]] = re.compile(r"\bsed\s+-n\s+['\"]?(\d+)p")
_HEAD_RE: Final[re.Pattern[str]] = re.compile(r"\bhead\s+(?:-n\s*|-)(\d+)")
_REDIRECT_RE: Final[re.Pattern[str]] = re.compile(r"(?<![0-9>])(?:1)?>>?\s*(\S+\.\w+)")
_COPY_DEST_RE: Final[re.Pattern[str]] = re.compile(r"\b(?:cp|mv)\s+(?:-\S+\s+)*\S+\s+(\S+\.\w+)")
_DELETE_RE: Final[re.Pattern[str]] = re.compile(r"(?:^|[\s;&|])rm\s+([^|;&>\n]*)")
_SHELL_ASSIGNMENT_RE: Final[re.Pattern[str]] = re.compile(r"[A-Za-z_][A-Za-z0-9_]*=.*", re.DOTALL)
_HEREDOC_RE: Final[re.Pattern[str]] = re.compile(r"(?<!<)<<(?!<)-?\s*['\"]?(\w+)")
_ERREXIT_RE: Final[re.Pattern[str]] = re.compile(r"set\s+-[a-z]*e[a-z]*(?:\s+(?:-o\s+)?pipefail)?")
# A line that can skip later lines, opens a block or continues onto the next line.
_SCRIPT_CONTROL_RE: Final[re.Pattern[str]] = re.compile(
    r"(?:^|[;&|])\s*(?:(?:if|then|else|elif|fi|for|while|until|do|done|case|esac|function|exit|exec|return|trap|eval|source)\b"
    r"|[{}(]|\.\s)|\bset\s+\+|\w\(\)|[|&({\\]\s*$"
)
_SHELL_WORD: Final[str] = r"\"[^\"\n]*\"|'[^'\n]*'|[^\s;&|<>()\"']+"
_WRITE_TARGET_RE: Final[re.Pattern[str]] = re.compile(rf"(?<![0-9>])(?:1)?>>?\s*({_SHELL_WORD})")
# A redirection, or a file utility with its arguments, in the order they run.
_FILE_OP_RE: Final[re.Pattern[str]] = re.compile(
    rf"(?<![0-9>])(?:1)?>>?\s*({_SHELL_WORD})"
    rf"|(?:^|(?<=[\s;&|(]))(rm|cp|mv|touch|cd|sed\s+-i\S*)((?:[ \t]+(?:{_SHELL_WORD}))+)"
)
_TEMP_VAR_RE: Final[re.Pattern[str]] = re.compile(
    r"(?:^|[;&\n(])\s*(?:export\s+)?([A-Za-z_]\w*)=\"?(\$\(mktemp\b[^)\n]*\)|/tmp/|/var/tmp/)"
)
_TEMP_ROOTS: Final[tuple[str, ...]] = ("/tmp/", "/var/tmp/")
# Builtins that change how the rest of a command line runs or whether it runs.
_SHELL_STATE_BUILTINS: Final[frozenset[str]] = frozenset(
    {".", "alias", "eval", "exec", "exit", "export", "return", "set", "shopt", "source", "trap", "unset"}
)
_COMMIT_MESSAGE_RE: Final[re.Pattern[str]] = re.compile(
    r"(\bgit\s+commit\b[^;&|\n]*?\s-\w*m\s*)(\"(?:[^\"\\]|\\.)+\"|'[^']+')", re.DOTALL
)
_FILE_UTILITY_RE: Final[re.Pattern[str]] = re.compile(
    r"cat|cd|chmod|cp|echo|export|false|head|ls|mkdir|mktemp|mv|printf|pwd|rm|set|sleep|tail|touch|true|wc"
)
_PYTHON_EXECUTABLE_RE: Final[re.Pattern[str]] = re.compile(r"python(?:\d+(?:\.\d+)*)?")
_ALWAYS_TEST_RUNNERS: Final[frozenset[str]] = frozenset(
    {
        "ansible-test",
        "ctest",
        "jest",
        "nose",
        "nose2",
        "phpunit",
        "py.test",
        "pytest",
        "rspec",
        "runtest.py",
        "runtests.py",
        "tox",
        "vitest",
    }
)
_TEST_SUBCOMMAND_RUNNERS: Final[frozenset[str]] = frozenset({"buck", "cargo", "dotnet", "go", "mix", "swift"})
_TEST_GOAL_RUNNERS: Final[frozenset[str]] = frozenset({"gradle", "gradlew", "make", "mvn", "mvnw"})
_MAKE_VALUE_OPTIONS: Final[frozenset[str]] = frozenset(
    {"-C", "--directory", "-f", "--file", "-I", "--include-dir", "-o", "--old-file"}
)
_GRADLE_VALUE_OPTIONS: Final[frozenset[str]] = frozenset(
    {"-c", "--settings-file", "-g", "--gradle-user-home", "-p", "--project-dir"}
)
_MAVEN_VALUE_OPTIONS: Final[frozenset[str]] = frozenset({"-f", "--file", "-s", "--settings", "-t", "--toolchains"})
_BAZEL_VALUE_OPTIONS: Final[frozenset[str]] = frozenset(
    {
        "--bazelrc",
        "--host_jvm_args",
        "--output_base",
        "--output_user_root",
        "--server_javabase",
    }
)
_PACKAGE_MANAGER_VALUE_OPTIONS: Final[frozenset[str]] = frozenset(
    {"--cache", "--config", "--cwd", "--dir", "--prefix", "--store-dir"}
)
_UV_VALUE_OPTIONS: Final[frozenset[str]] = frozenset(
    {
        "--config-file",
        "--default-index",
        "--directory",
        "--exclude-newer",
        "--extra",
        "--index",
        "--index-strategy",
        "--project",
        "--python",
        "--python-platform",
        "--resolution",
        "--with",
        "--with-editable",
        "--with-requirements",
    }
)
_COMMON_NO_EXECUTION_OPTIONS: Final[frozenset[str]] = frozenset({"-h", "--help", "-V", "--version"})
_PYTEST_NO_EXECUTION_OPTIONS: Final[frozenset[str]] = frozenset(
    {
        "--co",
        "--collect-only",
        "--fixtures",
        "--fixtures-per-test",
        "--setup-only",
        "--setup-plan",
    }
)
_EXECUTION_INFLUENCING_ENV_NAMES: Final[frozenset[str]] = frozenset(
    {
        "BASHOPTS",
        "BASH_ENV",
        "CDPATH",
        "CLASSPATH",
        "COMSPEC",
        "ENV",
        "FPATH",
        "GNUMAKEFLAGS",
        "GOFLAGS",
        "IFS",
        "JDK_JAVA_OPTIONS",
        "JAVA_TOOL_OPTIONS",
        "MAKEFLAGS",
        "MFLAGS",
        "NODE_OPTIONS",
        "NODE_PATH",
        "PATH",
        "PATHEXT",
        "PERL5LIB",
        "PERL5OPT",
        "PYTHONHOME",
        "PYTHONPATH",
        "PYTHONSTARTUP",
        "PYTEST_ADDOPTS",
        "PYTEST_DISABLE_PLUGIN_AUTOLOAD",
        "PYTEST_PLUGINS",
        "RUBYLIB",
        "RUBYOPT",
        "SHELLOPTS",
        "YARN_IGNORE_SCRIPTS",
        "ZDOTDIR",
    }
)
_EXECUTION_INFLUENCING_ENV_PREFIXES: Final[tuple[str, ...]] = (
    "DYLD_",
    "LD_",
    "NPM_CONFIG_",
)
_TOX_VALUE_OPTIONS: Final[frozenset[str]] = frozenset(
    {
        "-c",
        "--conf",
        "-e",
        "--env",
        "--root",
        "--runner",
        "--workdir",
    }
)


@dataclass(frozen=True, slots=True)
class ActionFacts:
    """Proven state-transition facts for one completed tool call."""

    files: tuple[str, ...] = ()
    read_range: tuple[int, int] | None = None
    read_full: bool = False
    opaque_write: bool = False
    creation_candidates: tuple[str, ...] = ()
    deleted_files: tuple[str, ...] = ()


def phase_name(value: str) -> str:
    """Keep the host-provided provenance label without assigning a workflow."""
    return value.strip()


def _git_commands(command: str):
    for stage in _shell_stages(command, allow_pipes=True, attempt_only=True):
        argv = _unwrap_command_argv(stage, attempt_only=True)
        if argv and _command_basename(argv[0]) == "git":
            args = _tail_after_options(argv[1:], value_options=frozenset({"-C", "-c", "--git-dir", "--work-tree"}))
            if args:
                yield args


def observes_git_status(command: str) -> bool:
    return any(args[0] == "status" for args in _git_commands(command))


def observes_clean_tree(command: str, output: str) -> bool:
    """A path-limited or dirty status is not a repository-wide clean-tree observation."""
    for args in _git_commands(command):
        if args[0] != "status" or _tail_after_options(args[1:]):
            continue
        if re.search(r"working tree clean|^## [^\n]*\s*\Z", output, re.MULTILINE):
            return True
        if not output.strip() and (
            len(args) == 1
            or any(
                arg in {"--short", "-z"}
                or arg.split("=")[0] == "--porcelain"
                or re.fullmatch(r"-[a-zA-Z]*s[a-zA-Z]*", arg)
                for arg in args[1:]
            )
        ):
            return True
    return False


def _edit_targets(command: str) -> tuple[tuple[str, ...], tuple[str, ...]]:
    """Separate literal touch operands from the input files of in-place sed."""
    touched, edited = [], []
    for stage in _shell_stages(command, allow_pipes=True, attempt_only=True):
        argv = _unwrap_command_argv(stage, attempt_only=True)
        if not argv:
            continue
        name, args = _command_basename(argv[0]), argv[1:]
        if name == "touch":
            paths = _option_positionals(args, value_options=frozenset({"-d", "-r", "-t", "--date", "--reference"}))
            targets = touched
        elif name == "sed" and args and args[0].startswith("-i"):
            args = args[1:]
            if args and not args[0]:  # BSD sed -i ''
                args = args[1:]
            paths = _option_positionals(args, value_options=frozenset({"-e", "-f", "--expression", "--file"}))
            if not any(arg in {"-e", "-f", "--expression", "--file"} for arg in args):
                paths = paths[1:]
            targets = edited
        else:
            continue
        targets.extend(
            normalize_path(path) for path in paths if Path(path).suffix and not any(c in path for c in "*?[$")
        )
    return _dedupe(touched), _dedupe(edited)


def _restore_targets(command: str) -> tuple[tuple[str, ...], bool]:
    """Keep literal paths and flag pathspecs whose scope cannot be enumerated."""
    paths = []
    opaque = False
    for args in _git_commands(command):
        if args[0] not in {"checkout", "restore"}:
            continue
        if "--" in args:
            targets = args[args.index("--") + 1 :]
        else:
            targets = _tail_after_options(args[1:], value_options=frozenset({"-s", "--source"}))
            if args[0] == "checkout" and not any("." in Path(arg).name for arg in targets):
                continue  # A branch checkout is not a list of files.
        opaque |= not targets or any(arg.startswith("--pathspec-from-file") for arg in args)
        for path in targets:
            if path.startswith("-") and "--" not in args:
                continue
            if path.startswith(":") or any(c in path for c in "*?[$") or not Path(path).suffix:
                opaque = True
            else:
                paths.append(normalize_path(path))
    return _dedupe(paths), opaque


def _file_read(arguments, result: str) -> tuple[tuple[int, int] | None, bool]:
    """Only credit complete lines returned by the host, never the requested limit."""
    requested = _line_range(arguments.get("line_range"))
    truncated = _TRUNCATION_RE.search(result) is not None
    partial = requested or arguments.get("offset", 1) != 1 or "limit" in arguments or "[Showing lines " in result
    if truncated or partial:
        numbers = []
        for line in result.splitlines():
            match = re.match(r"^(\d+)\|", line)
            if not match or line.endswith("... [truncated]"):
                break
            number = int(match[1])
            if numbers and number != numbers[-1] + 1:
                break
            numbers.append(number)
        if numbers:
            return (numbers[0], numbers[-1]), False
        if truncated or requested:
            return (None if truncated else requested), False
        if footer := re.search(r"(?:^|\n)\[Showing lines (\d+)-(\d+) of \d+[^\n]*\]\s*\Z", result):
            return _line_range([int(n) for n in footer.groups()]), False
        offset = arguments.get("offset")
        if isinstance(offset, int) and offset > 1:
            return (offset, -1), False
        return None, False
    return None, True


def inspect_action(
    tool_name: str,
    tool_kind: str,
    arguments: dict[str, object],
    result: str,
    *,
    succeeded: bool,
    created_paths: frozenset[str] = frozenset(),
    modified_paths: frozenset[str] = frozenset(),
    working_dir: str = "",
) -> ActionFacts:
    """Extract only facts justified by a completed action and visible output."""
    if not succeeded:
        # A failed read still names the object observed (notably a missing
        # file). Retain that dependency without claiming its content was read.
        path = _argument_text(arguments, "path", "file_path")
        command = _argument_text(arguments, "cmd", "command", "script")
        if tool_kind == "filesystem.read" and path:
            return ActionFacts(files=(normalize_path(path),))
        if tool_kind == "shell" and classify_shell(command) == "read":
            return ActionFacts(files=extract_files(command))
        return ActionFacts()

    path = _argument_text(arguments, "path", "file_path")
    if tool_kind == "filesystem.read" and path and tool_name != "view_image":
        line_range, full = _file_read(arguments, result)
        return ActionFacts(files=(normalize_path(path),), read_range=line_range, read_full=full)

    if tool_kind == "filesystem.write" and path:
        normalized = normalize_path(path)
        creation_candidates = ()
        if "write" in tool_name.lower():
            creation_candidates = (normalized,)
        return ActionFacts(files=(normalized,), creation_candidates=creation_candidates)

    command = _argument_text(arguments, "cmd", "command", "script")
    if tool_kind != "shell" or not command:
        files = _dedupe([normalize_path(path)] if path else [])
        if tool_kind == "search":
            files = _dedupe(
                [
                    *files,
                    *(normalize_path(item) for item in _RESULT_FILE_RE.findall(result)),
                ]
            )
        return ActionFacts(files=files)

    category = classify_shell(
        command, created_paths=created_paths, modified_paths=modified_paths, working_dir=working_dir
    )
    command_files = extract_files(_test_invocations(command) if category in {"test", "new_test"} else command)
    if category == "read":
        line_range = extract_read_range(command)
        trustworthy_range = line_range is not None and region_read_is_trustworthy(command)
        full = (
            len(command_files) == 1
            and _FULL_VIEW_RE.search(command) is not None
            and _FILTER_PIPE_RE.search(command) is None
            and _TRUNCATION_RE.search(result) is None
        )
        return ActionFacts(
            files=command_files,
            read_range=line_range if trustworthy_range and _TRUNCATION_RE.search(result) is None else None,
            read_full=full,
        )

    if category == "search":
        result_files = tuple(normalize_path(item) for item in _RESULT_FILE_RE.findall(result))
        return ActionFacts(files=_dedupe([*command_files, *result_files]))

    touched, edited = _edit_targets(command) if category == "change" else ((), ())
    created = _dedupe(
        [
            *(normalize_path(match) for match in _REDIRECT_RE.findall(_without_program_heredocs(command))),
            *(normalize_path(match) for match in _COPY_DEST_RE.findall(command)),
            *touched,
        ]
    )
    if category == "change":
        restored, opaque = _restore_targets(command)
        deleted = extract_deleted_files(command)
        changed = _dedupe(
            [
                *edited,
                *restored,
                *created,
            ]
        )
        return ActionFacts(
            files=_dedupe([*changed, *deleted]),
            opaque_write=opaque or not bool(changed or deleted),
            creation_candidates=created,
            deleted_files=deleted,
        )

    # Tests and arbitrary programs can execute repository code and write files
    # without naming every target. Withholding a freshness claim is safer than
    # telling the worker that an old read is still current.
    opaque = category in {
        "test",
        "new_test",
        "self_script",
        "environment",
        "reproduce",
        "other",
    }
    # A check may write its own fixtures or log outside the repository; a later
    # run of such a file is still candidate-authored.
    return ActionFacts(files=command_files, opaque_write=opaque, creation_candidates=created)


def classify_shell(
    command: str,
    *,
    created_paths: frozenset[str] = frozenset(),
    modified_paths: frozenset[str] = frozenset(),
    working_dir: str = "",
) -> ActionClass:
    """Classify a shell command for Ledger state updates, first match wins.

    ``created_paths`` are files this session created; ``modified_paths`` are
    files it wrote to, created or not. A test run that includes either kind
    of session-authored test source is ``new_test``: a repository test the
    agent edited is no more independent than one it wrote from scratch.
    """
    command = _strip_cd_prefixes(command)
    # A commit message is text, not shell: an arrow or the word "touch" in it writes nothing.
    while (emptied := _COMMIT_MESSAGE_RE.sub(r'\1""', command)) != command:
        command = emptied
    if re.search(
        r"\b(?:pip|pip3|conda|mamba|poetry|uv)\s+install|\bapt(?:-get)?\s+install",
        command,
    ):
        return "environment"
    # A check may redirect its output to a log without editing source. Keep
    # arbitrary/source redirections classified as changes and retain opaque_write.
    check_attempt = is_verification_attempt(command)
    mutation_command = command
    if check_attempt:
        mutation_command = _REDIRECT_RE.sub(
            lambda match: "" if match.group(1).strip("\"'").endswith(".log") else match.group(0), command
        )
    # A check that sets up its own fixtures in a temp directory edits nothing in
    # the repository. Writing there without running anything stays a change.
    without_temp, temp_written = _without_temp_writes(mutation_command, working_dir=working_dir)
    if temp_written and _runs_a_program(without_temp):
        mutation_command = without_temp
        created_paths = created_paths | frozenset(normalize_path(path) for path in temp_written)
    else:
        temp_written = ()
    # The body of a heredoc fed to an interpreter is program text: an arrow, "cp" or "rm" in it is
    # not a shell redirection or command. The inline-writer rule below still reads it as code.
    if re.search(
        r"\bsed\s+-i\b|\bgit\s+(?:apply|am)\b|\bpatch\s+-p\d?\b|"
        r"(?<![0-9>])(?:1)?>>?\s*\S+\.\w+|\b(?:cp|mv|touch)\b|"
        r"(?:^|[\s;&|])rm\s+",
        _without_program_heredocs(mutation_command),
    ) or ("git" in mutation_command and any(_restore_targets(mutation_command))):
        return "change"
    # An inline script that writes files and launches nothing is an edit, not a
    # behavior check, on whichever line of the command it sits. ponytail: text
    # heuristic; a script that exercises code in-process after writing a fixture
    # is under-counted as a change.
    if (
        (check_attempt or temp_written or _HEREDOC_RE.search(command))
        and re.search(r"\.write_(?:text|bytes)\(|\bopen\([^)\n]*,\s*['\"][wa]|\bwriteFileSync\(", command)
        and not re.search(
            r"\bsubprocess\b|\bos\.(?:system|popen|exec)|\bchild_process\b|\b(?:exec|spawn)Sync\(", command
        )
    ):
        return "change"
    test_command = is_test_command(command)
    # Only test-looking edits count: changing production code must not turn
    # the repository tests that cover it into candidate-authored ones.
    session_test_paths = created_paths | frozenset(path for path in modified_paths if _looks_like_test_source(path))
    executed_created_paths = tuple(
        created
        for script_path in _executed_script_paths(command)
        for created in session_test_paths
        if _paths_equivalent(script_path, created)
    )
    # Only the test invocations say which tests ran: a file another part of
    # the command reads must not make a run of candidate-authored tests look
    # like a run of named repository tests.
    named_files = extract_files(_test_invocations(command) if test_command else command)
    named_created_paths = tuple(
        created
        for named_path in named_files
        for created in session_test_paths
        if _paths_equivalent(named_path, created)
    )
    if test_command and (
        executed_created_paths
        or named_created_paths
        or (not named_files and any(_looks_like_test_source(created) for created in session_test_paths))
    ):
        # A green run that includes candidate-authored tests is useful, but it
        # is not equivalent to a repository-owned oracle that predated the fix.
        return "new_test"
    if any(
        _paths_equivalent(script_path, created)
        for script_path in _executed_script_paths(command)
        for created in created_paths
    ):
        return "self_script"
    if test_command:
        return "test"
    if contains_test_attempt(command):
        # A filter after a runner is not a source-code read, and its exit code
        # cannot give the upstream test repository-test grounding.
        return "other"
    if check_attempt or temp_written:
        return "reproduce"
    if re.search(r"\b(?:cat|head|tail|less|more|nl)\b|\bsed\s+-n\b|\bgit\s+diff\b", command):
        return "read"
    if re.search(r"\b(?:grep|rg|ag)\b|\bfind\b\s+\S+\s+.*-name", command):
        return "search"
    if ("git" in command and observes_git_status(command)) or re.search(
        r"\b(?:ls|tree|pwd)\b|\bgit\s+(?:status|log|rev-parse|branch|show)\b|^cd\s",
        command,
    ):
        return "safe"
    return "other"


def is_verification_attempt(command: str) -> bool:
    """Recognize execution checks, without asserting their success.

    Unlike is_test_command this also accepts status-masking tails: it assigns
    only reproduction provenance, never repository-test grounding. Quoted
    mentions (echo/grep) are not executed commands. Heredoc bodies are data.
    """
    header = command.split("\n", 1)[0]
    if "<<" in header:
        command = header.split("<<", 1)[0]
    for stage in _shell_stages(command, allow_pipes=True):
        argv = _unwrap_command_argv(stage, attempt_only=True)
        if not argv:
            continue
        executable, arguments = _command_basename(argv[0]), argv[1:]
        if _has_option(arguments, _COMMON_NO_EXECUTION_OPTIONS):
            continue
        if executable == "tsc":
            return True
        if executable == "bandit":
            return True
        if re.fullmatch(r"python[\d.]*", executable) and (
            not arguments
            or arguments[0] in {"-c", "-"}
            or arguments[:2] == ("-m", "bandit")
            or arguments[0].endswith(".py")
        ):
            return True
        if executable == "node" and (
            "<<" in header
            or any(arg in {"-e", "--eval", "-p", "--print", "-"} for arg in arguments)
            or any(arg.startswith(("--eval=", "--print=")) for arg in arguments)
        ):
            return True
        if executable in {"npm", "pnpm", "yarn"} and arguments[:2] in {
            ("run", "build"),
            ("run", "typecheck"),
        }:
            return True
    return False


def _without_program_heredocs(command: str) -> str:
    """``command`` without the bodies of heredocs fed to an interpreter (python, node, ruby, perl)."""
    kept: list[str] = []
    until = ""
    for line in command.split("\n"):
        if until:
            if line.strip() == until:
                until = ""
            continue
        kept.append(line)
        if (match := _HEREDOC_RE.search(line)) and re.search(
            r"(?:^|[\s;&|/])(?:python[\d.]*|node|ruby|perl)\b[^|;&\n]*$", line[: match.start()]
        ):
            until = match.group(1)
    return "\n".join(kept)


def printed_test_status(command: str, output: str) -> tuple[str, int] | None:
    """Test runs whose own exit status the command printed, as (test command, status).

    ``pytest tests; echo "EXIT=$?"`` discards the runner's status from the shell's, but prints it:
    the labelled line in the output is that run's status. Only a runner that stands alone (not
    behind ``&&`` or in a pipe) directly before the ``echo`` counts, and the echo needs a label,
    so that a bare number in the output is never taken for a status. With every printed status
    zero the passing runs are returned joined by ``&&``; otherwise the first failing run.
    """
    steps: list[tuple[str, str] | None] = []  # (segment, operator after it); None where parsing stops
    until = ""
    for line in command.split("\n"):
        if until:
            if line.strip() == until:
                until = ""
            continue
        if match := _HEREDOC_RE.search(line):
            until = match.group(1)
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        operators: list[str] = []
        segments = _status_proving_segments(line, allow_pipes=True, operators=operators)
        if not segments or _SCRIPT_CONTROL_RE.search(line):
            steps.append(None)
            continue
        steps.extend(zip(segments, [*operators, ";"], strict=True))
    output = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", output)
    found: list[tuple[str, re.Pattern[str]]] = []
    for index, step in enumerate(steps[:-1]):
        following = steps[index + 1]
        before = steps[index - 1] if index else None
        if step is None or following is None or step[1] != ";" or (before is not None and before[1] != ";"):
            continue
        try:
            runner = tuple(shlex.split(step[0]))
            echo = shlex.split(following[0])
        except ValueError:
            continue
        if not echo or echo[0] != "echo" or "'" in following[0] or not _argv_is_test(runner, depth=0):
            continue
        text = " ".join(word for word in echo[1:] if not re.fullmatch(r"-[neE]+", word))
        if text.count("$?") != 1 or len(text.replace("$?", "").strip()) < 3:
            continue
        pattern = re.escape(text).replace(re.escape("$?"), r"(\d+)")
        found.append((step[0], re.compile(rf"(?m)^{pattern}\s*$")))
    statuses: list[tuple[str, int]] = []
    used: dict[str, int] = {}
    for runner_text, pattern in found:
        matches = pattern.findall(output)
        # Runs sharing a label print it once each, in order; any other count proves nothing.
        if len(matches) != sum(other.pattern == pattern.pattern for _, other in found):
            return None
        position = used.get(pattern.pattern, 0)
        used[pattern.pattern] = position + 1
        statuses.append((runner_text, int(matches[position])))
    if not statuses:
        return None
    failed = next(((text, status) for text, status in statuses if status), None)
    return failed or (" && ".join(text for text, _ in statuses), 0)


@dataclass(frozen=True, slots=True)
class EditAndCheck:
    edit: str
    check: str
    edit_confirmed: bool
    check_status_known: bool


def split_trailing_check(command: str, *, succeeded: bool, working_dir: str = "") -> EditAndCheck | None:
    """Separate write targets from a subsequent check, preserving shell status semantics.

    A failed AND chain may stop before the check. An OR tail can hide either
    failure. In both cases, keep the possible edit and the whole shell result.
    """
    if classify_shell(command, working_dir=working_dir) != "change":
        return None
    statements = _script_statements(command)
    if statements and len(statements[-1]) == 1:
        check = statements[-1][0].strip()
        edit = "\n".join(line for statement in statements[:-1] for line in statement)
        errexit = any(_ERREXIT_RE.match(statement[0].strip()) for statement in statements)
        edit_confirmed = errexit and succeeded
        check_status_known = not errexit or succeeded
    else:
        operators: list[str] = []
        parts = _status_proving_segments(command, allow_pipes=True, attempt_only=True, operators=operators)
        if len(parts) < 2 or _SCRIPT_CONTROL_RE.search(command):
            return None
        # Only use top-level operators. Text inside quotes is not shell control flow.
        kinds = [classify_shell(part, working_dir=working_dir) for part in parts]
        last_edit = max((i for i, kind in enumerate(kinds) if kind == "change"), default=-1)
        if last_edit < 0 or last_edit == len(parts) - 1:
            return None

        def join(start: int, stop: int) -> str:
            return parts[start] + "".join(f" {operators[i]} {parts[i + 1]}" for i in range(start, stop))

        edit = join(0, last_edit)
        check = join(last_edit + 1, len(operators))
        edit_confirmed = succeeded and all(op == "&&" for op in operators)
        check_status_known = edit_confirmed or operators[last_edit] == ";"
    if classify_shell(edit, working_dir=working_dir) != "change":
        return None
    if classify_shell(check, working_dir=working_dir) == "change":
        return None
    if not (contains_test_attempt(check) or is_verification_attempt(check)):
        return None
    return EditAndCheck(edit, check, edit_confirmed, check_status_known)


def _script_statements(command: str) -> list[list[str]]:
    """Top-level lines of a multi-line script, each with the heredoc body it feeds.

    Empty when a line could skip later lines, sit inside a block or an open
    quote: the script's status then says nothing about any single line.
    """
    statements: list[list[str]] = []
    until = ""
    for line in command.strip().split("\n"):
        if until:
            statements[-1].append(line)
            if line.strip() == until:
                until = ""
        elif line.strip() and not line.lstrip().startswith("#"):
            statements.append([line])
            if match := _HEREDOC_RE.search(line):
                until = match.group(1)
    headers = [statement[0] for statement in statements]
    try:
        shlex.split("\n".join(headers))
    except ValueError:
        return []
    if until or len(statements) < 2 or any(_SCRIPT_CONTROL_RE.search(header) for header in headers):
        return []
    return statements


def _without_temp_writes(command: str, *, working_dir: str = "") -> tuple[str, tuple[str, ...]]:
    """Remove writes that leave the repository as it was; also return what they wrote.

    A path is temp when it is a literal /tmp path, starts with a variable this
    same command assigns from ``mktemp`` or a literal /tmp path, or is relative
    after a line of the command has changed into such a directory. Literal /tmp
    counts only when the command does not itself run under /tmp. A file the
    command removes again after writing it counts too: a throwaway test file.
    ponytail: that assumes the file did not exist before; a tracked file
    overwritten and then deleted is missed.
    """
    literal = not working_dir.startswith(_TEMP_ROOTS)
    names = frozenset(name for name, value in _TEMP_VAR_RE.findall(command) if literal or value.startswith("$"))
    written: list[str] = []
    inside = False  # the script has changed into a temp directory
    # Paths the command removes. A removal that comes before the write is not
    # dropped below, so it still makes the command a change.
    removed: set[str] = set()
    until = ""
    for line in command.split("\n"):
        if until:
            until = "" if line.strip() == until else until
            continue
        if heredoc := _HEREDOC_RE.search(line):
            until = heredoc.group(1)
        for match in _FILE_OP_RE.finditer(line):
            if match[2] == "rm":
                removed.update(normalize_path(word) for word in match[3].split())

    def temp(path: str) -> bool:
        if ".." in path or path.startswith("~"):
            return False
        if path == "/dev/null" or (literal and path.startswith(_TEMP_ROOTS)):
            return True
        if not path.startswith(("/", "$")):
            return inside
        match = re.match(r"\$(?:(\w+)|\{(\w+)\})(?:/|$)", path)
        return match is not None and (match[1] or match[2]) in names

    def scratch(path: str) -> bool:
        return temp(path) or normalize_path(path) in removed

    def drop(match: re.Match[str]) -> str:
        nonlocal inside
        target, verb, arguments = match.groups()
        if target is not None:
            path = target.strip("\"'")
            if not scratch(path):
                return match[0]
            if path != "/dev/null":
                written.append(path)
            return ""
        try:
            paths = [word for word in shlex.split(arguments) if not word.startswith("-")]
        except ValueError:
            return match[0]
        if verb == "cd":
            # A subshell's ``cd`` ends with it; ``cd -`` (no path left) and ``cd ..`` leave.
            if "(" not in match.string[: match.start()]:
                inside = len(paths) == 1 and temp(paths[0])
            return match[0]
        if verb == "rm":
            # Removing temp files, or the throwaway files this command wrote, changes nothing.
            gone = {normalize_path(path) for path in written}
            return "" if paths and all(temp(path) or normalize_path(path) in gone for path in paths) else match[0]
        targets = paths if verb == "touch" else paths[-1:]
        if not targets or not all(scratch(target) for target in targets):
            return match[0]
        written.extend(targets)
        return ""

    kept: list[str] = []
    until = ""
    for line in command.split("\n"):
        if until:
            until = "" if line.strip() == until else until
            continue
        if line.lstrip().startswith(")"):
            inside = False  # a subshell ended; its directory change ended with it
        stripped = _FILE_OP_RE.sub(drop, line)
        heredoc = _HEREDOC_RE.search(line)
        if heredoc and stripped != line and not _WRITE_TARGET_RE.search(stripped):
            until = heredoc.group(1)  # the body is the temp file's content, not shell
        kept.append(stripped)
    return "\n".join(kept), tuple(written)


def _runs_a_program(command: str) -> bool:
    """Whether the command executes anything beyond file utilities.

    ponytail: splits on shell punctuation without honouring quotes, so a word
    after ``;`` inside an echoed string counts as a program; parse stages if
    that ever matters.
    """
    for piece in re.split(r"[\n;&|()]+", command):
        words = [word for word in piece.split() if not _SHELL_ASSIGNMENT_RE.fullmatch(word)]
        name = _command_basename(words[0].strip("\"'")) if words else ""
        if re.match(r"[\w.]", name) and not _FILE_UTILITY_RE.fullmatch(name):
            return True
    return False


def is_read_only_command(command: str) -> bool:
    """Return whether the deterministic shell classifier considers a command read-only."""
    return classify_shell(command) in {"read", "search", "safe"}


def is_build_command(command: str) -> bool:
    """Recognize direct package builds whose process status is not masked."""
    for stage in _shell_stages(command):
        argv = _unwrap_command_argv(stage)
        if len(argv) < 2:
            continue
        executable = _command_basename(argv[0])
        arguments = argv[1:]
        if _has_option(arguments, _COMMON_NO_EXECUTION_OPTIONS):
            continue
        if executable == "go" and arguments[0] in {"build", "vet"}:
            return True
        if executable == "cargo" and arguments[0] in {"build", "check"}:
            return True
        if executable in {"npm", "pnpm", "yarn"} and arguments[:2] in {
            ("run", "build"),
            ("run", "typecheck"),
        }:
            return True
    return False


def go_test_covers_file(command: str, *, working_dir: str, path: str) -> bool:
    """Prove only explicit local Go package scope, never inferred dependency coverage.

    Other runners, import-path targets, file-list tests and compound/cd commands
    remain unknown. This is a scope check, not proof of requirement coverage.
    """
    stages = _shell_stages(command)
    if len(stages) != 1 or not working_dir:
        return False
    argv = _unwrap_command_argv(stages[0])
    if len(argv) < 2 or _command_basename(argv[0]) != "go" or argv[1] != "test":
        return False
    arguments = argv[2:]
    if any(arg.endswith(".go") or (arg.startswith("-") and arg not in {"-v", "-race", "-short"}) for arg in arguments):
        return False
    targets = tuple(arg for arg in arguments if arg == "." or arg.startswith("./"))
    if not targets:
        # Default current package is clear only without extra flags/arguments.
        targets = (".",) if not arguments else ()
    for target in targets:
        recursive = target.endswith("/...")
        root = Path(working_dir) / (target[:-4] if recursive else target)
        try:
            relative = Path(path).relative_to(root)
        except ValueError:
            continue
        if ".." not in relative.parts and (recursive or len(relative.parts) == 1 or relative.parts[0] == "testdata"):
            return True
    return False


def is_test_command(command: str) -> bool:
    """Return whether an actual shell stage invokes a recognized test runner.

    Runner names in arguments are deliberately ignored.  This keeps commands
    such as ``echo pytest`` and ``rg 'cargo test'`` from being promoted to test
    evidence while still recognizing option-bearing test-runner invocations.
    Malformed shell input fails closed.
    """
    return _is_test_command(command, depth=0)


def is_test_attempt(command: str) -> bool:
    """Recognize runner stages in pipelines/sequences without claiming they passed."""
    return _is_test_command(command, depth=0, allow_pipes=True)


def opaque_command_reports_test_failure(command: str, output: str) -> bool:
    """Retain failed runner reports when shell syntax cannot be classified.

    Heredocs and loops are intentionally rejected by the status-proof parser.
    That uncertainty must not discard an observed failure summary. This is a
    review fallback only: it cannot grant test provenance or prove execution,
    coverage or success. Simple read/echo commands still use normal classification.
    """
    if not command.strip() or _shell_stages(command, allow_pipes=True):
        return False
    output = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", output)
    return bool(
        (
            re.search(r"(?m)^Test Suites:\s*[1-9]\d* failed\b", output)
            and re.search(r"(?m)^Tests:\s*.*\b\d+ total\s*$", output)
        )
        # Vitest reports in compound edit-and-run commands remain historical
        # failures even when the shell parser cannot establish execution scope.
        or (
            re.search(r"(?m)^\s*Test Files\s+[1-9]\d* failed\b", output)
            and re.search(r"(?m)^\s*Tests\s+.*\b[1-9]\d* failed\b", output)
        )
        # A pytest infrastructure abort may end with "2 passed" and no failed
        # summary. Keep the runner report, without claiming any test coverage.
        or (
            re.search(r"(?m)^INTERNALERROR>\s+(?:Traceback|File )", output)
            and re.search(r"(?m)^INTERNALERROR>.*(?:[/\\]_pytest[/\\]|\bpytest_internalerror\b)", output)
            and re.search(r"(?m)^INTERNALERROR>\s+(?:[\w.]+(?:Error|Exception)|KeyboardInterrupt):", output)
        )
        or re.search(r"(?m)^=+ .*\b[1-9]\d* (?:failed|errors?)\b.* =+$", output)
        or re.search(
            r"(?m)^FAILED \((?:failures|errors)=[1-9]\d*(?:, (?:failures|errors)=\d+)?\)\s*$",
            output,
        )
    )


def pipefail_test_stage(command: str) -> str:
    """Find the test pipeline whose success a zero status proves.

    The caller must independently establish shell pipefail and exit zero. Do
    not inherit pipefail through nested shells or accept status-masking shell
    control flow. Under pipefail an ``&&`` chain of pipelines exits zero only
    when every stage did, so other commands may stand before and after the
    runner in that chain, as they may for an unpiped ``&&`` chain. A ``;``
    discards the status before it: only harmless preparation may precede it,
    and nothing may follow the runner after one.
    """
    operators: list[str] = []
    segments = _status_proving_segments(command, allow_pipes=True, operators=operators)
    stages = _shell_stages(command, allow_pipes=True)
    if not stages or len(stages) != len(segments):
        return ""
    runners = []
    for index, stage in enumerate(stages):
        argv = _unwrap_command_argv(stage)
        if not argv:
            return ""
        name = _command_basename(argv[0])
        if name in _SHELL_STATE_BUILTINS:
            return ""  # e.g. ``set +o pipefail`` removes the very guarantee relied on here
        if name not in {"bash", "sh", "zsh"} and _argv_is_test(stage, depth=0):
            if runners and operators[index - 1] != "&&":
                return ""
            runners.append(segments[index])
        elif not runners:
            joined = operators[index] if index < len(operators) else ""
            if joined not in {"&&", "|"} and (joined != ";" or name not in {"cd", "ls", "sync"}):
                return ""
        elif operators[index - 1] == "|":
            if name not in {"tail", "cat", "head"}:
                return ""
        elif operators[index - 1] != "&&":
            return ""
    return " && ".join(runners)


def _is_test_command(command: str, *, depth: int, allow_pipes: bool = False) -> bool:
    if depth > 4:
        return False
    stages = _shell_stages(command, allow_pipes=allow_pipes)
    if not stages and depth == 0 and not allow_pipes:
        return bool(_errexit_test_lines(command))
    return any(_argv_is_test(stage, depth=depth, allow_pipes=allow_pipes) for stage in stages)


def _errexit_test_lines(command: str) -> tuple[str, ...]:
    """Test lines that a successful ``set -e`` script proves.

    A zero status proves every simple-command line. An ``&&`` list can skip
    its last command without stopping the script, so it proves nothing.
    """
    statements = _script_statements(command)
    if not statements or _ERREXIT_RE.fullmatch(statements[0][0].strip()) is None:
        return ()
    return tuple(
        statement[0]
        for statement in statements[1:]
        if len(line := _shell_stages(statement[0])) == 1 and _argv_is_test(line[0], depth=1)
    )


def test_runner_stages(command: str) -> tuple[str, ...]:
    """Return the original runner segments, preserving quoting and excluding filters and later reads."""
    lines = (command,) if _shell_stages(command) else _errexit_test_lines(command)
    return tuple(
        segment
        for line in lines
        for segment, stage in zip(_status_proving_segments(line), _shell_stages(line), strict=True)
        if _argv_is_test(stage, depth=0)
    )


def _test_invocations(command: str) -> str:
    return "\n".join(test_runner_stages(command))


def _argv_is_test(tokens: tuple[str, ...], *, depth: int, allow_pipes: bool = False) -> bool:
    argv = _unwrap_command_argv(tokens, attempt_only=allow_pipes)
    if not argv:
        return False
    executable = _command_basename(argv[0])
    arguments = argv[1:]

    if executable in {"bash", "sh", "zsh"}:
        script = _shell_command_string(arguments)
        return bool(script) and _is_test_command(script, depth=depth + 1, allow_pipes=allow_pipes)
    if _has_option(arguments, _COMMON_NO_EXECUTION_OPTIONS) or _runner_skips_execution(executable, arguments):
        return False
    if allow_pipes and executable == "timeout" and depth < 4:
        tail = _tail_after_options(arguments, value_options=frozenset({"-k", "--kill-after", "-s", "--signal"}))
        return bool(
            len(tail) > 1
            and re.fullmatch(r"(?:\d+(?:\.\d*)?|\.\d+)[smhd]?", tail[0])
            and _argv_is_test(tail[1:], depth=depth + 1, allow_pipes=True)
        )
    if allow_pipes and executable == "mocha":
        return not _has_option(arguments, frozenset({"--dry-run"}))
    if executable in _ALWAYS_TEST_RUNNERS:
        return True
    if _PYTHON_EXECUTABLE_RE.fullmatch(executable):
        return _python_invokes_test(arguments)
    if executable in {"npm", "pnpm", "yarn"}:
        positionals = _option_positionals(arguments, value_options=_PACKAGE_MANAGER_VALUE_OPTIONS)
        return bool(positionals) and (
            positionals[0] == "test" or (len(positionals) > 1 and positionals[:2] == ("run", "test"))
        )
    if executable in _TEST_SUBCOMMAND_RUNNERS:
        positionals = _option_positionals(arguments)
        return bool(positionals) and positionals[0] == "test"
    if executable == "bazel":
        positionals = _option_positionals(arguments, value_options=_BAZEL_VALUE_OPTIONS)
        return bool(positionals) and positionals[0] == "test"
    if executable in _TEST_GOAL_RUNNERS:
        value_options: frozenset[str] = frozenset()
        joined_value_options: tuple[str, ...] = ()
        if executable == "make":
            value_options = _MAKE_VALUE_OPTIONS
            joined_value_options = ("-C", "-f", "-I", "-o")
        elif executable in {"gradle", "gradlew"}:
            value_options = _GRADLE_VALUE_OPTIONS
            joined_value_options = ("-c", "-g", "-p")
        elif executable in {"mvn", "mvnw"}:
            value_options = _MAVEN_VALUE_OPTIONS
            joined_value_options = ("-f", "-s", "-t")
        goals = _option_positionals(
            arguments,
            value_options=value_options,
            joined_value_options=joined_value_options,
        )
        return any(
            goal == "test" or (executable in {"gradle", "gradlew", "mvn", "mvnw"} and goal.endswith(":test"))
            for goal in goals
        )
    return False


def _shell_stages(
    command: str, *, allow_pipes: bool = False, attempt_only: bool = False
) -> tuple[tuple[str, ...], ...]:
    """Parse only control flow whose successful status proves every prior stage.

    A simple command and an all-``&&`` chain preserve that implication.  Other
    shell composition can hide a failed test behind a successful final stage,
    so it is rejected rather than partially classified.
    """
    stages: list[tuple[str, ...]] = []
    segments = _status_proving_segments(command, allow_pipes=allow_pipes, attempt_only=attempt_only)
    if not segments:
        return ()
    try:
        for segment in segments:
            lexer = shlex.shlex(segment, posix=True, punctuation_chars="<>")
            lexer.whitespace_split = True
            lexer.commenters = ""
            tokens = tuple(lexer)
            if not tokens:
                return ()
            stages.append(tokens)
    except ValueError:
        return ()
    return tuple(stages)


def _status_proving_segments(
    command: str, *, allow_pipes: bool = False, operators: list[str] | None = None, attempt_only: bool = False
) -> tuple[str, ...]:
    segments: list[str] = []
    start = 0
    index = 0
    quote = ""
    redirection_index = -2
    end = len(command)
    while index < len(command):
        character = command[index]
        if quote == "'":
            if character == "'":
                quote = ""
            index += 1
            continue
        if quote == '"':
            if character == "\\":
                index += 2
                continue
            if character == '"':
                quote = ""
                index += 1
                continue
            if character == "`" or (character == "$" and command[index + 1 : index + 2] == "("):
                return ()
            index += 1
            continue
        if character == "\\":
            if index + 1 >= len(command):
                return ()
            index += 2
            continue
        if character in {"'", '"'}:
            quote = character
            index += 1
            continue
        if character == "`" or (character == "$" and command[index + 1 : index + 2] == "("):
            return ()
        if character in {"|", ";"} and allow_pipes:
            if attempt_only and command[index : index + 2] == "||":
                segment = command[start:index].strip()
                if not segment:
                    return ()
                segments.append(segment)
                if operators is not None:
                    operators.append("||")
                start = index + 2
                index += 2
                continue
            if command[index + 1 : index + 2] in {"|", "&", ";"}:
                return ()
            segment = command[start:index].strip()
            if not segment:
                return ()
            segments.append(segment)
            if operators is not None:
                operators.append(character)
            start = index + 1
            index += 1
            continue
        if character == "\n" or character in {";", "|", "(", ")"}:
            return ()
        if character == "#" and (index == 0 or command[index - 1].isspace() or command[index - 1] in ";&|()"):
            if "\n" in command[index:]:
                return ()
            end = index
            break
        if character in {">", "<"}:
            redirection_index = index
            index += 1
            continue
        if character != "&":
            index += 1
            continue
        following = command[index + 1 : index + 2]
        if following == "&":
            segment = command[start:index].strip()
            if not segment:
                return ()
            segments.append(segment)
            if operators is not None:
                operators.append("&&")
            start = index + 2
            index += 2
            continue
        if redirection_index == index - 1 or following == ">":
            index += 1
            continue
        return ()
    if quote:
        return ()
    tail = command[start:end].strip()
    if not tail:
        return ()
    segments.append(tail)
    return tuple(segments)


def _unwrap_command_argv(tokens: tuple[str, ...], *, attempt_only: bool = False) -> tuple[str, ...]:
    argv = _without_leading_assignments(tokens, attempt_only=attempt_only)
    for _ in range(4):
        if not argv:
            return ()
        executable = _command_basename(argv[0])
        arguments = argv[1:]
        unwrapped: tuple[str, ...] | None = None
        if executable == "env":
            if not attempt_only and _env_changes_execution_context(arguments):
                return ()
            unwrapped = _tail_after_options(
                arguments,
                value_options=frozenset({"-C", "--chdir", "-S", "--split-string", "-u", "--unset"}),
                skip_assignments=True,
                attempt_only=attempt_only,
            )
        elif executable == "command":
            if any(item in {"-p", "-v", "-V"} for item in arguments):
                return argv
            unwrapped = _tail_after_options(arguments)
        elif executable == "uv":
            command_tail = _tail_after_options(arguments, value_options=_UV_VALUE_OPTIONS)
            if command_tail and command_tail[0] == "run":
                unwrapped = _tail_after_options(
                    command_tail[1:],
                    value_options=_UV_VALUE_OPTIONS,
                    skip_assignments=True,
                    attempt_only=attempt_only,
                )
        elif executable in {"pipenv", "poetry"}:
            command_tail = _tail_after_options(
                arguments,
                value_options=frozenset({"-C", "--directory", "--project"}),
            )
            if command_tail and command_tail[0] == "run":
                unwrapped = _without_leading_assignments(command_tail[1:], attempt_only=attempt_only)
        elif executable == "bundle" and arguments[:1] == ("exec",):
            unwrapped = arguments[1:]
        elif executable == "npx":
            unwrapped = _tail_after_options(
                arguments,
                value_options=frozenset({"-c", "--call", "-p", "--package"}),
            )
        if unwrapped is None:
            return argv
        argv = _without_leading_assignments(unwrapped, attempt_only=attempt_only)
    return argv


def _without_leading_assignments(tokens: tuple[str, ...], *, attempt_only: bool = False) -> tuple[str, ...]:
    index = 0
    while index < len(tokens) and _SHELL_ASSIGNMENT_RE.fullmatch(tokens[index]):
        if not attempt_only and _execution_influencing_env_name(tokens[index].split("=", 1)[0]):
            return ()
        index += 1
    return tokens[index:]


def _env_changes_execution_context(arguments: tuple[str, ...]) -> bool:
    """Reject ``env`` forms that can replace the runner or alter its startup."""
    index = 0
    while index < len(arguments):
        argument = arguments[index]
        if argument == "--":
            for item in arguments[index + 1 :]:
                if not _SHELL_ASSIGNMENT_RE.fullmatch(item):
                    break
                if _execution_influencing_env_name(item.split("=", 1)[0]):
                    return True
            return False
        if argument in {"-i", "--ignore-environment"}:
            return True
        if argument in {"-u", "--unset"}:
            if index + 1 >= len(arguments):
                return True
            if _execution_influencing_env_name(arguments[index + 1]):
                return True
            index += 2
            continue
        if argument.startswith("-u") and not argument.startswith("--") and len(argument) > 2:
            if _execution_influencing_env_name(argument[2:]):
                return True
            index += 1
            continue
        if argument.startswith("--unset="):
            if _execution_influencing_env_name(argument.split("=", 1)[1]):
                return True
            index += 1
            continue
        if _SHELL_ASSIGNMENT_RE.fullmatch(argument):
            if _execution_influencing_env_name(argument.split("=", 1)[0]):
                return True
            index += 1
            continue
        if not argument.startswith("-") or argument == "-":
            return False
        option = argument.split("=", 1)[0]
        index += 1
        if option in {"-C", "--chdir", "-S", "--split-string"} and "=" not in argument:
            index += 1
    return False


def _execution_influencing_env_name(value: str) -> bool:
    normalized = value.strip().upper()
    return normalized in _EXECUTION_INFLUENCING_ENV_NAMES or normalized.startswith(_EXECUTION_INFLUENCING_ENV_PREFIXES)


def _tail_after_options(
    arguments: tuple[str, ...],
    *,
    value_options: frozenset[str] = frozenset(),
    skip_assignments: bool = False,
    attempt_only: bool = False,
) -> tuple[str, ...]:
    index = 0
    while index < len(arguments):
        argument = arguments[index]
        if argument == "--":
            return (
                _without_leading_assignments(arguments[index + 1 :], attempt_only=attempt_only)
                if skip_assignments
                else arguments[index + 1 :]
            )
        if skip_assignments and _SHELL_ASSIGNMENT_RE.fullmatch(argument):
            if not attempt_only and _execution_influencing_env_name(argument.split("=", 1)[0]):
                return ()
            index += 1
            continue
        if not argument.startswith("-") or argument == "-":
            return arguments[index:]
        option = argument.split("=", 1)[0]
        index += 1
        if option in value_options and "=" not in argument and index < len(arguments):
            index += 1
    return ()


def _option_positionals(
    arguments: tuple[str, ...],
    *,
    value_options: frozenset[str] = frozenset(),
    joined_value_options: tuple[str, ...] = (),
) -> tuple[str, ...]:
    result: list[str] = []
    index = 0
    options_ended = False
    while index < len(arguments):
        argument = arguments[index]
        if not options_ended and argument == "--":
            options_ended = True
            index += 1
            continue
        if not options_ended and argument.startswith("-") and argument != "-":
            option = argument.split("=", 1)[0]
            joined_value = any(argument.startswith(prefix) and argument != prefix for prefix in joined_value_options)
            index += 1
            if option in value_options and "=" not in argument and not joined_value and index < len(arguments):
                index += 1
            continue
        result.append(argument)
        index += 1
    return tuple(result)


def _command_basename(value: str) -> str:
    name = value.replace("\\", "/").rsplit("/", 1)[-1].lower()
    for suffix in (".exe", ".cmd", ".bat"):
        if name.endswith(suffix):
            return name[: -len(suffix)]
    return name


def _python_invokes_test(arguments: tuple[str, ...]) -> bool:
    try:
        module_index = arguments.index("-m")
    except ValueError:
        module_index = -1
    if module_index >= 0 and module_index + 1 < len(arguments):
        module = arguments[module_index + 1]
        module_arguments = arguments[module_index + 2 :]
        if _runner_skips_execution(module, module_arguments):
            return False
        if module in {"nose", "nose2", "pytest", "tox", "unittest"}:
            return True
        if module == "django":
            return "test" in arguments[module_index + 2 :]
    positionals = _option_positionals(
        arguments,
        value_options=frozenset({"-c", "-m", "-W", "-X"}),
        joined_value_options=("-W", "-X"),
    )
    return bool(positionals) and (
        _command_basename(positionals[0]) in {"runtest.py", "runtests.py"}
        or (_command_basename(positionals[0]) == "manage.py" and "test" in positionals[1:])
    )


def _shell_command_string(arguments: tuple[str, ...]) -> str:
    for index, argument in enumerate(arguments):
        if argument in {"-c", "-lc"} and index + 1 < len(arguments):
            return arguments[index + 1]
    return ""


def _has_option(arguments: tuple[str, ...], options: frozenset[str]) -> bool:
    return any(argument.split("=", 1)[0] in options for argument in arguments)


def _runner_skips_execution(executable: str, arguments: tuple[str, ...]) -> bool:
    if executable in {"pytest", "py.test"}:
        return _has_option(arguments, _PYTEST_NO_EXECUTION_OPTIONS)
    if executable == "cargo":
        harness_arguments = _arguments_after_separator(arguments)
        return _has_option(arguments, frozenset({"--no-run"})) or _has_option(
            harness_arguments,
            frozenset({"--list"}),
        )
    if executable == "go":
        return _has_option(arguments, frozenset({"-list", "--list"}))
    if executable == "dotnet":
        return _has_option(arguments, frozenset({"-t", "--list-tests"}))
    if executable == "make":
        return _has_option(
            arguments,
            frozenset(
                {
                    "-n",
                    "-q",
                    "-t",
                    "--dry-run",
                    "--just-print",
                    "--question",
                    "--recon",
                    "--touch",
                }
            ),
        ) or _has_compact_short_option(arguments, frozenset({"n", "q", "t"}))
    if executable in {"gradle", "gradlew"}:
        return _has_option(arguments, frozenset({"-m", "--dry-run"}))
    if executable in {"mvn", "mvnw"}:
        return any(argument.startswith(("-DskipTests", "-Dmaven.test.skip")) for argument in arguments)
    if executable == "bazel":
        return _has_option(arguments, frozenset({"--nobuild"}))
    if executable == "buck":
        return _has_option(arguments, frozenset({"--dry-run", "--list"}))
    if executable == "ctest":
        return _has_option(arguments, frozenset({"-N", "--print-labels", "--show-only"}))
    if executable == "rspec":
        return _has_option(arguments, frozenset({"--dry-run"}))
    if executable in {"jest", "vitest"}:
        if _has_option(
            arguments,
            frozenset({"--clearCache", "--init", "--list", "--listTests", "--showConfig"}),
        ):
            return True
        return executable == "vitest" and _first_positional(arguments) == "list"
    if executable == "tox":
        if _has_option(
            arguments,
            frozenset({"-a", "-l", "--list", "--listenvs", "--listenvs-all", "--showconfig"}),
        ):
            return True
        return _first_positional(arguments, value_options=_TOX_VALUE_OPTIONS) in {
            "c",
            "config",
            "d",
            "devenv",
            "exec",
            "l",
            "list",
            "q",
            "quickstart",
        }
    if executable in {"nose", "nose2"}:
        return _has_option(arguments, frozenset({"--collect-only"}))
    if executable == "phpunit":
        return _has_option(
            arguments,
            frozenset(
                {
                    "--dry-run",
                    "--list-groups",
                    "--list-suites",
                    "--list-tests",
                    "--list-tests-xml",
                }
            ),
        )
    if executable == "swift":
        return (
            _has_option(arguments, frozenset({"--list-tests"}))
            or _first_positional(_arguments_after_positional(arguments, "test")) == "list"
        )
    if executable == "ansible-test":
        return _has_option(arguments, frozenset({"--list-targets"}))
    if executable in {"npm", "pnpm", "yarn"}:
        return _has_option(arguments, frozenset({"--dry-run", "--if-present"})) or _has_option(
            _arguments_after_separator(arguments),
            frozenset({"--dry-run", "--list", "--listTests"}),
        )
    return False


def _arguments_after_separator(arguments: tuple[str, ...]) -> tuple[str, ...]:
    try:
        index = arguments.index("--")
    except ValueError:
        return ()
    return arguments[index + 1 :]


def _arguments_after_positional(arguments: tuple[str, ...], value: str) -> tuple[str, ...]:
    try:
        index = arguments.index(value)
    except ValueError:
        return ()
    return arguments[index + 1 :]


def _first_positional(
    arguments: tuple[str, ...],
    *,
    value_options: frozenset[str] = frozenset(),
) -> str:
    positionals = _option_positionals(arguments, value_options=value_options)
    return positionals[0] if positionals else ""


def _has_compact_short_option(arguments: tuple[str, ...], options: frozenset[str]) -> bool:
    return any(
        argument.startswith("-")
        and not argument.startswith("--")
        and argument != "-"
        and bool(set(argument[1:]) & options)
        for argument in arguments
    )


def extract_files(command: str) -> tuple[str, ...]:
    return _dedupe(normalize_path(item) for item in _FILE_PATH_RE.findall(command))


def extract_read_range(command: str) -> tuple[int, int] | None:
    match = _SED_RANGE_RE.search(command)
    if match:
        return int(match.group(1)), int(match.group(2))
    match = _SED_SINGLE_RE.search(command)
    if match:
        value = int(match.group(1))
        return value, value
    match = _HEAD_RE.search(command)
    if match:
        return 1, int(match.group(1))
    return None


def region_read_is_trustworthy(command: str) -> bool:
    """Whether an extracted range provably describes unfiltered file lines."""
    stages = command.split("|")
    if len(stages) == 1:
        return _REGION_STAGE_RE.match(stages[0]) is not None
    if len(stages) == 2:
        first, last = stages
        return _FULL_VIEW_STAGE_RE.match(first) is not None and _REGION_STAGE_RE.match(last) is not None
    return False


def extract_deleted_files(command: str) -> tuple[str, ...]:
    deleted: list[str] = []
    for match in _DELETE_RE.finditer(command):
        for token in match.group(1).split():
            if token.startswith("-"):
                continue
            deleted.append(normalize_path(token.rstrip("/")))
    return _dedupe(deleted)


def normalize_path(path: str) -> str:
    clean = path.strip().strip("'\"")
    while clean.startswith("./"):
        clean = clean[2:]
    return clean


def _paths_equivalent(left: str, right: str) -> bool:
    normalized_left, normalized_right = normalize_path(left), normalize_path(right)
    return (
        normalized_left == normalized_right
        or normalized_left.endswith(f"/{normalized_right}")
        or normalized_right.endswith(f"/{normalized_left}")
    )


def _executed_script_paths(command: str, *, _depth: int = 0) -> tuple[str, ...]:
    if _depth > 4:
        return ()
    paths: list[str] = []
    for stage in _shell_stages(command):
        argv = _unwrap_command_argv(stage)
        if not argv:
            continue
        executable = _command_basename(argv[0])
        arguments = argv[1:]
        if executable in {"bash", "sh", "zsh"}:
            nested = _shell_command_string(arguments)
            if nested:
                paths.extend(_executed_script_paths(nested, _depth=_depth + 1))
                continue
            positionals = _option_positionals(arguments)
            if positionals and positionals[0].endswith((".bash", ".py", ".sh")):
                paths.append(positionals[0])
            continue
        if not _PYTHON_EXECUTABLE_RE.fullmatch(executable):
            continue
        try:
            module_index = arguments.index("-m")
        except ValueError:
            module_index = -1
        if module_index >= 0 and module_index + 1 < len(arguments):
            if arguments[module_index + 1] == "pytest":
                paths.extend(extract_files(" ".join(arguments[module_index + 2 :])))
            continue
        positionals = _option_positionals(
            arguments,
            value_options=frozenset({"-c", "-m", "-W", "-X"}),
            joined_value_options=("-W", "-X"),
        )
        if positionals and positionals[0].endswith(".py"):
            paths.append(positionals[0])
    return _dedupe(normalize_path(path) for path in paths)


def _looks_like_test_source(path: str) -> bool:
    candidate = normalize_path(path).lower()
    parts = tuple(part for part in candidate.split("/") if part)
    name = parts[-1] if parts else candidate
    return (
        any(part in {"test", "tests", "spec", "specs"} for part in parts[:-1])
        or name.startswith(("test_", "spec_"))
        or name.endswith(
            (
                "_test.py",
                "_test.go",
                "_test.rs",
                ".test.js",
                ".test.ts",
                ".spec.js",
                ".spec.ts",
            )
        )
    )


def _strip_cd_prefixes(command: str) -> str:
    stripped = command
    while match := _CD_PREFIX_RE.match(stripped):
        stripped = stripped[match.end() :]
    return stripped


def _line_range(value: object) -> tuple[int, int] | None:
    if not isinstance(value, list) or len(value) != 2:
        return None
    start, end = value
    if not isinstance(start, int) or isinstance(start, bool) or start < 1:
        return None
    if not isinstance(end, int) or isinstance(end, bool) or (end != -1 and end < start):
        return None
    return start, end


def _argument_text(arguments: dict[str, object], *keys: str) -> str:
    for key in keys:
        value = arguments.get(key)
        if isinstance(value, str) and value.strip():
            return value
    return ""


def _dedupe(values) -> tuple[str, ...]:
    result: list[str] = []
    for value in values:
        if value and value not in result:
            result.append(value)
    return tuple(result)


# Compatibility name used by existing host-independent observers.
def contains_test_attempt(command: str) -> bool:
    """Also recognize a runner before an OR tail, without proving its status."""
    return any(
        _argv_is_test(stage, depth=0, allow_pipes=True)
        for stage in _shell_stages(command, allow_pipes=True, attempt_only=True)
    )
