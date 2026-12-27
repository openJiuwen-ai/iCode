# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Safety classification helpers for approval gating."""

from __future__ import annotations

import json
import os
import posixpath
import re
import shlex
from collections.abc import Iterable, Mapping, Sequence
from enum import StrEnum
from itertools import chain
from typing import TYPE_CHECKING, Any, Literal

from chrys.service.tools.builtins.shell_filter import _REDIRECT_OPERATORS, _operator_tokens, approval_shell_words

if TYPE_CHECKING:
    from chrys.service.approval.prejudge_v2 import Analysis, CommandNode

_SENSITIVE_TARGET_RE = re.compile(
    r"""(?ix)
    (^|[\s'"`=:/\\])
    (
        \.env(?:\.(?!example|sample|template)\w[\w.-]*)?
        | \.envrc
        | \.git[/\\](?:config(?:\.worktree)?|hooks)
        | \.git-credentials
        | \.config[/\\]git[/\\]credentials
        | \.aws[/\\]credentials
        | aws[_-]?credentials
        | \.azure[/\\](?:accessTokens\.json|access_tokens\.json|msal_token_cache\.(?:json|bin)|service_principal_entries\.json)
        | \.config[/\\]gcloud[/\\]application_default_credentials\.json
        | \.config[/\\]gh[/\\]hosts\.ya?ml
        | \.kube[/\\]config
        | \.ssh[/\\](?:id_rsa|id_ed25519|id_ecdsa|id_dsa)
        | id_rsa|id_ed25519|id_ecdsa|id_dsa
        | \.npmrc|\.pypirc|\.netrc
        | \.docker[/\\]config\.json
        | credentials(?:\.json|\.ini|\.ya?ml)?
        | cookies(?:\.sqlite|\.txt)?
        | login\.keychain(?:-db)?|keychain(?:-db)?
        | bank[_-]?account|credit[_-]?card|card[_-]?number|payment[_-]?method
        | crypto[_-]?wallet|wallet\.dat
    )
    (?=$|[\s'"`;|&<>/\\])
    """
)
_ENV_DUMP_RE = re.compile(
    r"""(?ix)
    (^|[;&|\r\n]\s*)
    (
        printenv(?:$|[\s;&|])
        | env(?:$|[\s;&|](?![A-Za-z_][A-Za-z0-9_]*=))
        | env(?:\s+[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|(?:\\.|[^\s;&|])+))+\s*(?:$|[;&|])
        | env(?:\s+[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|(?:\\.|[^\s;&|])+))+\s+(?:env|printenv)(?:$|[\s;&|])
    )
    """
)
_POWERSHELL_ENV_ACCESS_RE = re.compile(
    r"""(?ix)
    (
        (^|[;&|\r\n]\s*)
        (?:Get-ChildItem|gci|dir|ls|Get-Item|gi|Get-Content|gc|cat|type)\b
        (?:(?![;&|]).)*\sEnv:(?:[\w:*?./\\-]+)?
        (?=$|[\s;&|])
        | \$Env:[A-Za-z_][A-Za-z0-9_]*
        | \$\{Env:[A-Za-z_][A-Za-z0-9_]*\}
    )
    """
)
_SENSITIVE_ENV_NAME_RE = re.compile(
    r"""(?ix)
    (^|_)
    (
        api[_-]?key
        | access[_-]?key
        | secret
        | token
        | password
        | passwd
        | credential
        | credentials
        | private[_-]?key
        | session
        | cookie
        | auth
    )
    (_|$)
    """
)
_WINDOWS_ENV_REFERENCE_RE = re.compile(r"%([A-Za-z_][A-Za-z0-9_]*)%")
_NAME = r"[A-Za-z_][A-Za-z0-9_]*"
_POSIX_ENV_REFERENCE_RE = re.compile(rf"\$\{{?({_NAME})")
_POSIX_VARIABLE = rf"(?:\${_NAME}|\$\{{{_NAME}\}})"
_POSIX_ENV_ASSIGNMENT_RE = re.compile(rf"{_NAME}=.*", re.DOTALL)
POSIX_SHELL_NAMES = frozenset({"bash", "sh", "zsh", "dash", "ksh", "fish", "tcsh", "csh"})
# Keep the expanded shell recognition exclusive to Structured Pre-Judge.
BUSYBOX_SHELL_APPLETS = frozenset({"ash", "hush", "sh"})
BUSYBOX_OPAQUE_CARRIER_APPLETS = frozenset({"env", "timeout", "xargs", "nohup", "setsid", "stdbuf", "su", "doas"})
BUSYBOX_SOURCE_CARRIER_APPLETS = BUSYBOX_SHELL_APPLETS | BUSYBOX_OPAQUE_CARRIER_APPLETS | {"printenv"}
_COMMAND_REQUIRED_WRAPPERS = frozenset({"nohup", "setsid", "stdbuf", "doas"})
_PREJUDGE_OPAQUE_WRAPPERS = frozenset({"su"})
_SOURCE_BUILTINS = frozenset({"source", "."})
PREJUDGE_SHELL_NAMES = POSIX_SHELL_NAMES | BUSYBOX_SHELL_APPLETS | frozenset({"mksh", "yash", "rbash"})
_POSIX_SHELL_LONG_OPTIONS_WITH_VALUES = frozenset({"--init-file", "--rcfile"})
_POSIX_SHELL_SHORT_OPTIONS_WITH_VALUES = frozenset({"-O", "-o", "+O", "+o"})
_PREJUDGE_BASH_LONG_FLAGS = frozenset({"--noprofile", "--norc", "--posix", "--login", "--restricted", "--verbose"})
_PREJUDGE_COMMON_SHELL_FLAGS = frozenset("cefilnsuvx")
_PREJUDGE_BASH_FLAGS = _PREJUDGE_COMMON_SHELL_FLAGS | frozenset("aBCEHhprPtT")
_STDIN_SCRIPT_PREFIXES = ("/dev/fd/", "/proc/self/fd/", "/proc/thread-self/fd/")
_SUDO_OPTIONS_WITH_VALUES = frozenset(
    {
        "-C",
        "-c",
        "-D",
        "-g",
        "-h",
        "-p",
        "-R",
        "-r",
        "-T",
        "-t",
        "-U",
        "-u",
        "--chdir",
        "--close-from",
        "--group",
        "--host",
        "--login-class",
        "--prompt",
        "--role",
        "--type",
        "--user",
    }
)
_ENV_OPTIONS_WITH_VALUES = frozenset({"-u", "--unset", "-C", "--chdir"})
_MAX_SHELL_INDIRECTION_ANALYSIS_CHARS = 8192
_MAX_SHELL_SENSITIVE_RECURSION = 3
# Only self-contained integer arithmetic is known not to evaluate child source.
_LITERAL_ARITHMETIC_RE = re.compile(r"\([ \t]*[0-9]+(?:[ \t]*[+*/%-][ \t]*[0-9]+)*[ \t]*\)")
_ORDINARY_ENV_CARRIERS = frozenset({"env", "printenv", "command", "sudo", "xargs"})
_POSIX_CONTROL_OPERATORS = frozenset({"(", ")", "|", "||", "|&", "&", "&&", ";"})
_SHELL_BUILTIN_CARRIERS = frozenset({"builtin", "command", "exec"})
_COMPOUND_PREFIX_WORDS = frozenset({"!", "{", "if", "elif", "then", "else", "do", "while", "until"})
_COMPOUND_HEADS = frozenset(
    {
        *_COMPOUND_PREFIX_WORDS,
        "}",
        "fi",
        "done",
        "for",
        "case",
        "esac",
        "select",
        "function",
    }
)
# Skip interleaved assignments and redirections with literals or simple variable references.
# The resulting command position is evidence of a carrier, never certified argv.
_POSIX_PREFIX_WORD_PART = (
    rf"""(?:'[^']*'|"(?:[^"\\$`]|\\[^\n]|{_POSIX_VARIABLE})*"|"""
    rf"""\\[^\n]|{_POSIX_VARIABLE}|[^\s'"\\$`<>()|;&])"""
)
_LEADING_REDIRECTIONS_RE = re.compile(
    r"(?:[ \t]*!(?=[ \t<>]|&>))?"
    rf"(?:(?:[ \t]*{_NAME}={_POSIX_PREFIX_WORD_PART}*+(?=[ \t<>]|&>))*"
    r"[ \t]*(?:&>>?|[0-9]*(?:<<<|<<-?|<>|>>|>\||[<>]&|[<>](?![<>])))[ \t]*"
    rf"{_POSIX_PREFIX_WORD_PART}++(?=[ \t<>]|&>|$))+"
)
_HEREDOC_WORD = r"""[^\s'"\\$`\r\n;|&<>()]+"""


def _literal_heredoc_pattern(quoted: str) -> str:
    return (
        rf"""<<(?P<tabs>-?)[ \t]*(?P<token>(?P<quote>['"])(?P<qdelim>{quoted})(?P=quote)"""
        rf"""|\\(?P<edelim>{_HEREDOC_WORD}))"""
    )


# Only the AST path independently verifies the complete token and closing line.
AST_LITERAL_HEREDOC_PATTERN = _literal_heredoc_pattern(r"""[^'"\\$`\r\n]+""")
LITERAL_HEREDOC_PATTERN = _literal_heredoc_pattern(_HEREDOC_WORD)
_LITERAL_HEREDOC_RE = re.compile(LITERAL_HEREDOC_PATTERN + r"(?=[ \t\r\n;|&<>]|$)")
_LITERAL_HEREDOC_HEADER_RE = re.compile(
    rf"[ \t]*(?:[\w./:=+%-]+[ \t]+)*{LITERAL_HEREDOC_PATTERN}(?:[ \t]+[\w./:=+%-]+)*[ \t]*"
)
_COMPOUND_PREFIX_RE = re.compile(r"(?:[(!{][ \t]*|(?:if|elif|then|else|do|while|until)[ \t]+)*")
_XARGS_OPTIONAL_LONG = frozenset({"--eof", "--replace", "--max-lines"})
_CARRIER_OPTIONS = {
    "builtin": (set(), set()),
    "command": ({"-p", "-v", "-V"}, set()),
    "exec": ({"-c", "-l"}, {"-a"}),
    "time": ({"-p"}, set()),
    "env": ({"-i", "--ignore-environment", "-0", "--null"}, _ENV_OPTIONS_WITH_VALUES),
    "nice": (set(), {"-n", "--adjustment"}),
    "nohup": (set(), set()),
    "setsid": ({"-c", "--ctty", "-f", "--fork", "-w", "--wait"}, set()),
    "stdbuf": (set(), {"-i", "--input", "-o", "--output", "-e", "--error"}),
    "doas": ({"-n"}, {"-u"}),
    "sudo": (
        {
            "-A",
            "--askpass",
            "-b",
            "--background",
            "-E",
            "--preserve-env",
            "-H",
            "--set-home",
            "-n",
            "--non-interactive",
            "-P",
            "--preserve-groups",
            "-S",
            "--stdin",
        },
        _SUDO_OPTIONS_WITH_VALUES,
    ),
    "timeout": ({"--foreground", "--preserve-status", "-v", "--verbose"}, {"-s", "--signal", "-k", "--kill-after"}),
    "xargs": (
        {"-0", "--null", "-r", "--no-run-if-empty", "-t", "--verbose", "-x", "--exit"},
        {"-d", "--delimiter", "-n", "--max-args", "-P", "--max-procs", "-s", "--max-chars"},
    ),
}


def target_may_access_sensitive_data(value: str) -> bool:
    """Return True when a command or path targets credentials/account data."""
    return bool(_SENSITIVE_TARGET_RE.search(value))


def _env_name_may_be_sensitive(name: str) -> bool:
    """Return True for environment variable names likely to contain secrets."""
    return bool(_SENSITIVE_ENV_NAME_RE.search(name))


def _posix_command_references_sensitive_env(command: str) -> bool:
    """Return True when POSIX shell syntax expands a sensitive env var."""
    in_single = False
    in_double = False
    escaped = False
    index = 0
    while index < len(command):
        char = command[index]
        if escaped:
            escaped = False
            index += 1
            continue
        if char == "\\" and not in_single:
            escaped = True
            index += 1
            continue
        if char == "'" and not in_double:
            in_single = not in_single
            index += 1
            continue
        if char == '"' and not in_single:
            in_double = not in_double
            index += 1
            continue
        if char != "$" or in_single:
            index += 1
            continue

        match = _POSIX_ENV_REFERENCE_RE.match(command, index)
        if match is not None and _env_name_may_be_sensitive(match.group(1)):
            return True
        index += 1

    return False


def _windows_command_references_sensitive_env(command: str) -> bool:
    """Return True when cmd-style syntax expands a sensitive env var."""
    return any(_env_name_may_be_sensitive(match.group(1)) for match in _WINDOWS_ENV_REFERENCE_RE.finditer(command))


def _read_posix_parenthesized_payload(command: str, start: int, *, decoded_carriers: bool) -> tuple[str, int] | None:
    """Return payload/end index for a POSIX ``$(...)`` or ``<(...)`` body."""
    depth = 1
    in_single = False
    in_double = False
    escaped = False
    index = start
    while index < len(command):
        char = command[index]
        if escaped:
            escaped = False
            index += 1
            continue
        if char == "\\" and not in_single:
            escaped = True
            index += 1
            continue
        if char == "'" and not in_double:
            in_single = not in_single
            index += 1
            continue
        if char == '"' and not in_single:
            in_double = not in_double
            index += 1
            continue
        delimiter = not in_single and (not decoded_carriers or not in_double)
        if delimiter and char == "(":
            depth += 1
        elif delimiter and char == ")":
            depth -= 1
            if depth == 0:
                return command[start:index], index
        index += 1
    return None


def _read_posix_backtick_payload(
    command: str, start: int, *, decoded_carriers: bool, in_double: bool = False
) -> tuple[str, int] | None:
    """Return payload/end index for a POSIX backtick substitution."""
    escaped = False
    payload: list[str] = []
    index = start
    while index < len(command):
        char = command[index]
        if escaped:
            if decoded_carriers and char not in "\\$`" and not (in_double and char == '"'):
                # In a double-quoted backtick substitution, an escaped double quote is also unescaped.
                payload.append("\\")
            payload.append(char)
            escaped = False
            index += 1
            continue
        if char == "\\":
            escaped = True
            index += 1
            continue
        if char == "`":
            return "".join(payload), index
        payload.append(char)
        index += 1
    return None


def scan_heredoc_header_end(command: str, start: int) -> int | None:
    """Find the unquoted newline unless a second heredoc shares the header."""
    in_single = in_double = escaped = False
    at_word_start = True
    index = start
    while index < len(command):
        char = command[index]
        if escaped:
            escaped = False
            at_word_start = char == "\n"
            index += 2 if command.startswith("\r\n", index) else 1
            continue
        if char == "\\" and not in_single:
            escaped = True
            index += 1
            continue
        if char == "'" and not in_double:
            in_single = not in_single
            at_word_start = False
        elif char == '"' and not in_single:
            in_double = not in_double
            at_word_start = False
        elif not in_single and not in_double:
            if char == "\n":
                return index
            if char == "#" and at_word_start:
                end = command.find("\n", index)
                return None if end == -1 else end
            if command.startswith("<<<", index):
                index += 3
                at_word_start = True
                continue
            if command.startswith("<<", index):
                return None
            at_word_start = char in " \t\r;|&<>"
        index += 1
    return None


def _literal_heredoc_bounds(
    command: str, start: int, operator: int, *, decoded_carriers: bool
) -> tuple[int, int, int] | None:
    """Return the ends of the header, delimiter token and body."""
    if decoded_carriers:
        header_end = command.find("\n", operator + 2)
        if header_end == -1 or start != command.rfind("\n", 0, operator) + 1:
            return None
        match = _LITERAL_HEREDOC_HEADER_RE.fullmatch(command, start, header_end)
        if match is None or match.start("tabs") != operator + 2:
            return None
    else:
        match = _LITERAL_HEREDOC_RE.match(command, operator)
        if match is None:
            return None
        header_end = scan_heredoc_header_end(command, match.end("token"))
        if header_end is None:
            return None
    delimiter = match["qdelim"] if match["qdelim"] is not None else match["edelim"]
    if delimiter is None:
        return None
    tabs = r"\t*" if match["tabs"] else ""
    end = re.compile(rf"^{tabs}{re.escape(delimiter)}\r?(?:\n|$)", re.MULTILINE).search(command, header_end + 1)
    return (header_end, match.end("token"), end.end()) if end is not None else None


def _posix_source_parts(
    command: str,
    *,
    decoded_carriers: bool,
    uncovered_source: bool = False,
    known_commands: Mapping[int, CommandNode] | None = None,
) -> tuple[list[tuple[str, bool]], list[str | None]]:
    """Find substitutions and mark command positions established by the Pre-Judge AST."""
    segments: list[tuple[str, bool]] = []
    segment_pieces: list[str] = []
    payloads: list[str | None] = []
    in_single = False
    in_double = False
    in_ansi_c = False
    escaped = False
    at_word_start = True
    heredoc_uncertain = False
    literal_header_end = literal_body_end = -1
    last_bare_redirect_char = -2
    index = 0
    start = 0

    def append_segment(end: int) -> None:
        segment = command[start:end]
        if not decoded_carriers:
            segments.append(("".join(segment_pieces) + segment, False))
            segment_pieces.clear()
            return
        node = known_commands.get(start + len(segment.rstrip(" \t"))) if known_commands else None
        if node is None or not node.argv:
            segments.append((segment, False))
            return
        left = start + len(segment) - len(segment.lstrip(" \t"))
        head = node.source_span[0]
        if left == head and not _is_potential_carrier(normalize_executable_name(node.argv[0])):
            return
        # The segment can include a verified closing parenthesis or file redirects.
        known_position = left <= head and _COMPOUND_PREFIX_RE.fullmatch(command, left, head) is not None
        segments.append((segment, known_position))

    while index < len(command):
        char = command[index]
        if escaped:
            escaped = False
            if char != "\n":
                at_word_start = False
            index += 1
            continue
        if char == "\\" and (not in_single or in_ansi_c):
            escaped = True
            index += 1
            continue
        if decoded_carriers and not in_single and not in_double and command.startswith("$'", index):
            in_single = in_ansi_c = True
            at_word_start = False
            index += 2
            continue
        if char == "'" and not in_double:
            in_single = not in_single
            in_ansi_c = False
            at_word_start = False
            index += 1
            continue
        if char == '"' and not in_single:
            in_double = not in_double
            at_word_start = False
            index += 1
            continue
        if in_single:
            index += 1
            continue
        process_start = (
            not in_double and last_bare_redirect_char != index - 1 and command.startswith(("<(", ">("), index)
        )
        parenthesized = command.startswith("$(", index) or process_start
        if parenthesized:
            payload = _read_posix_parenthesized_payload(command, index + 2, decoded_carriers=decoded_carriers)
        elif char == "`":
            payload = _read_posix_backtick_payload(
                command, index + 1, decoded_carriers=decoded_carriers, in_double=in_double
            )
        else:
            payload = None
        if payload is not None:
            body, end = payload
            if not (decoded_carriers and command.startswith("$((", index) and _LITERAL_ARITHMETIC_RE.fullmatch(body)):
                # Nonliteral arithmetic can evaluate substitutions; keep inspecting it as child source.
                payloads.append(body)
            if process_start and not decoded_carriers:
                # Preserve the surrounding word while inspecting the process body separately.
                segment_pieces.append(command[start:index])
                segment_pieces.append("/dev/fd/0")
                start = end + 1
            at_word_start = False
            index = end + 1
            continue
        if parenthesized or char == "`":
            if decoded_carriers:
                payloads.append(None)
            break

        if not in_double:
            if char == "#" and at_word_start:
                append_segment(index)
                end = command.find("\n", index)
                index = len(command) if end == -1 else end + 1
                if end != -1 and end == literal_header_end:
                    index = literal_body_end
                start = index
                continue
            if (
                (uncovered_source or not decoded_carriers)
                and not heredoc_uncertain
                and command.startswith("<<", index)
                and command[index - 1 : index] != "<"
                and not command.startswith("<<<", index)
            ):
                bounds = _literal_heredoc_bounds(command, start, index, decoded_carriers=decoded_carriers)
                if bounds is None:
                    # Do not guess where an unrecognized body ends. Preserve review
                    # and keep scanning for positive evidence without skipping text.
                    if decoded_carriers:
                        payloads.append(None)
                    heredoc_uncertain = True
                elif not decoded_carriers:
                    literal_header_end, _, literal_body_end = bounds
                else:
                    header_end, delimiter_end, body_end = bounds
                    header = command[start:header_end]
                    # Leading redirects already use the conservative prefix path.
                    # Else separate the recognized redirect before decoding argv.
                    if _LEADING_REDIRECTIONS_RE.match(header) is None:
                        header = command[start:index] + " " + command[delimiter_end:header_end]
                    segments.append((header, False))
                    index = start = body_end
                    at_word_start = True
                    continue
            # Only a standalone > starts >|. After >>, <> or &> the pipe is a boundary.
            if char == ">" and last_bare_redirect_char != index - 1 and command.startswith(">|", index):
                at_word_start = True
                index += 2
                continue
            if char in "<>&":
                last_bare_redirect_char = index
            if char in ";|\n" or (
                char == "&" and command[index - 1 : index] not in {"<", ">"} and command[index + 1 : index + 2] != ">"
            ):
                append_segment(index)
                if index == literal_header_end:
                    index = start = literal_body_end
                    at_word_start = True
                    continue
                start = index + 1
            at_word_start = char in " \t\n;|&<>"
        index += 1
    append_segment(index if decoded_carriers else len(command))
    return segments, payloads


def _posix_command_argv(source: str, *, shell_name: str) -> list[str] | None:
    """Remove redirections while keeping quoted operators as literal arguments."""
    try:
        tokens = iter(_operator_tokens(source, shell_name=shell_name))
    except ValueError:
        return None
    words: list[str] = []
    for token in tokens:
        if token.fd_prefix:
            continue
        if not token.quoted and token.text in _POSIX_CONTROL_OPERATORS:
            # A remaining command boundary means this is not a single simple command.
            return None
        if not token.quoted and token.text in _REDIRECT_OPERATORS:
            if token.text in {"&>", "&>>"} and shell_name not in {"bash", "zsh", "git_bash"}:
                return None
            target = next(tokens, None)
            if target is None or (not target.quoted and target.text in _REDIRECT_OPERATORS | _POSIX_CONTROL_OPERATORS):
                return None
            continue
        words.append(token.text)
    return words


def _carrier_target_index(
    segment: Sequence[str], index: int, carrier: str, *, ordinary_xargs: bool = False
) -> int | None:
    """Return the command index, len(segment) for a known no-command form, or None."""
    flags, values = _CARRIER_OPTIONS[carrier]
    if ordinary_xargs:
        values = values | {"-E", "-I", "-L"}
    first_argument = index + 1
    index = first_argument
    while index < len(segment) and segment[index].startswith("-"):
        option = segment[index]
        index += 1
        if option == "--":
            break
        if ordinary_xargs and option == "-":
            return None
        if carrier not in _SHELL_BUILTIN_CARRIERS | {"time"} and option in {"--help", "--version"}:
            if (ordinary_xargs or carrier in _COMMAND_REQUIRED_WRAPPERS) and (
                index != first_argument + 1 or index != len(segment)
            ):
                return None
            return len(segment)
        if (carrier == "nice" and option[1:].isdecimal()) or (carrier == "env" and option == "-"):
            continue
        if option == "-":
            index -= 1
            break

        name = ""
        value = None
        takes_value = False
        if option.startswith("--"):
            name, separator, attached = option.partition("=")
            if name in values or (ordinary_xargs and separator and name in _XARGS_OPTIONAL_LONG):
                takes_value = True
                value = attached if separator else None
            elif option not in flags:
                return None
        else:
            for end, char in enumerate(option[1:], start=2):
                name = "-" + char
                if name in values:
                    takes_value = True
                    value = option[end:] if end < len(option) else None
                    break
                if name not in flags:
                    return None
                if carrier == "command" and name in {"-v", "-V"}:
                    return len(segment)
        if takes_value:
            if value is None:
                if index >= len(segment):
                    return None
                value = segment[index]
                index += 1
            allow_empty = ordinary_xargs and name in {"-E", "--eof"}
            if (not value and not allow_empty) or value == "--":
                return None

    if carrier in {"env", "sudo"}:
        while index < len(segment) and _POSIX_ENV_ASSIGNMENT_RE.fullmatch(segment[index]):
            index += 1
        if index >= len(segment):
            # Without a program operand, env itself is the executable that prints the environment.
            return first_argument - 1 if carrier == "env" else None
    if carrier == "timeout":
        if index + 1 >= len(segment) or not re.fullmatch(r"(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)[smhd]?", segment[index]):
            return None
        index += 1
    if carrier in _COMMAND_REQUIRED_WRAPPERS and index >= len(segment):
        return None
    # xargs has a fixed default command (echo). nice and command are inert without a command.
    return index


def normalize_executable_name(word: str) -> str:
    """Group potential carriers across filesystems, including case-sensitive ones."""
    return word.replace("\\", "/").rsplit("/", 1)[-1].lower().removesuffix(".exe")


def _is_potential_carrier(head: str) -> bool:
    return (
        head in _CARRIER_OPTIONS
        or head in PREJUDGE_SHELL_NAMES
        or head in _SOURCE_BUILTINS
        or head in _PREJUDGE_OPAQUE_WRAPPERS
        or head in {"busybox", "coproc", "eval", "printenv", "trap"}
    )


def _carrier_after_compound_prefix(segment: Sequence[str], *, redirected: bool = False) -> tuple[int, str] | None:
    """Recognize carrier evidence when the AST has not established the command position."""
    compound = redirected
    for index, word in enumerate(segment):
        if word in _COMPOUND_PREFIX_WORDS:
            compound = True
            continue
        head = word.removeprefix("(")
        compound |= head != word
        if not head or _POSIX_ENV_ASSIGNMENT_RE.fullmatch(head):
            continue
        name = normalize_executable_name(head)
        return (index, name) if compound and _is_potential_carrier(name) else None
    return None


def _is_shell_builtin(segment: Sequence[str], index: int, name: str) -> bool:
    """Require the literal builtin at a shell position, not an external wrapper's operand."""
    if segment[index] != name:
        return False
    prefix = 0
    while prefix < index and _POSIX_ENV_ASSIGNMENT_RE.fullmatch(segment[prefix]):
        prefix += 1
    while prefix < index:
        carrier = segment[prefix]
        if carrier not in {"command", "builtin"} and not (prefix == 0 and carrier == "time"):
            return False
        target = _carrier_target_index(segment, prefix, carrier)
        if target is None or target > index:
            return False
        prefix = target
    return True


def _posix_unwrapped_command_index(segment: Sequence[str], *, decoded_carriers: bool) -> int | None:
    """Return the executable position after recognized wrappers."""
    index = 0
    if not decoded_carriers:
        while index < len(segment) and segment[index] in _COMPOUND_PREFIX_WORDS:
            index += 1
    while index < len(segment):
        while index < len(segment) and _POSIX_ENV_ASSIGNMENT_RE.fullmatch(segment[index]):
            index += 1
        if index >= len(segment):
            return index

        word = segment[index]
        wrapper_name = normalize_executable_name(word)
        if decoded_carriers:
            if wrapper_name == "coproc":
                # A coprocess can contain a named compound command. Do not guess its operand.
                return None
            if wrapper_name not in _CARRIER_OPTIONS:
                return index
            if wrapper_name in _SHELL_BUILTIN_CARRIERS and not _is_shell_builtin(segment, index, wrapper_name):
                return None
            if wrapper_name == "time" and (index != 0 or word != "time"):
                return None
        elif wrapper_name == "xargs":
            start = _carrier_target_index(segment, index, wrapper_name, ordinary_xargs=True)
            if start is None or (
                start < len(segment) and _is_potential_carrier(normalize_executable_name(segment[start]))
            ):
                return None
            return len(segment)
        elif wrapper_name not in {"env", "command", "sudo"}:
            return index

        target = _carrier_target_index(segment, index, wrapper_name)
        if target is None or target == index or target == len(segment):
            return target
        operand = segment[target]
        if not decoded_carriers:
            if operand.startswith("-") or (wrapper_name == "env" and "=" in operand):
                return None
            # A wrapped carrier outside ordinary shell inspection is not a known-safe program.
            head = normalize_executable_name(operand)
            if (
                _is_potential_carrier(head)
                and head not in _ORDINARY_ENV_CARRIERS
                and os.path.basename(operand) not in POSIX_SHELL_NAMES
            ):
                return None
            index = target
            continue
        if operand.startswith(("$", "`", "<", ">")):
            return None
        # Bash's builtin dispatcher never invokes an external command.
        if wrapper_name == "builtin" and operand not in _SHELL_BUILTIN_CARRIERS | _SOURCE_BUILTINS | {"eval", "trap"}:
            return len(segment)
        # The time keyword allows assignments before the command it times.
        if wrapper_name != "time" and _POSIX_ENV_ASSIGNMENT_RE.fullmatch(operand):
            return target
        index = target
    return index


type _SourcePayload = tuple[str, str] | Literal[True] | None


def busybox_applet_name(args: Sequence[str], *, complete: bool = True) -> str | None:
    """Recognize an explicit applet or a standalone listing request."""
    if not args:
        return None
    word = args[0]
    if complete and len(args) == 1 and word in {"--help", "--list", "--list-full"}:
        return word
    if (
        not word
        or word.startswith(("-", "+", "<", ">", "("))
        or any(char in word for char in ("$", "`", "*", "?", "{", "}"))
        or ("[" in word and word not in {"[", "[["})
    ):
        return None
    return normalize_executable_name(word) or None


def _uncertain_script_operand(operand: str) -> bool:
    """Recognize source operands that may refer to a stream rather than a script file."""
    path = "/" + posixpath.normpath(operand).lstrip("/") if operand.startswith("/") else operand
    return (
        not operand
        or operand == "-"
        or path == "/dev/stdin"
        or path.startswith(_STDIN_SCRIPT_PREFIXES)
        or re.match(r"/proc/[0-9]+/fd/", path) is not None
        or operand.startswith(("<", ">", "$", "`", "(", "-", "+"))
    )


def _prejudge_shell_payloads(shell: str, args: Sequence[str]) -> list[_SourcePayload]:
    """Locate explicit child source, or preserve approval if it may come from stdin."""
    if len(args) == 1 and args[0] in {"--help", "--version"}:
        return []
    bash = shell in {"bash", "rbash"}
    # Fish and (t)csh have different option grammars. Only inspect a small,
    # unambiguous subset; an unknown option is not evidence of a script file.
    flags = (
        _PREJUDGE_BASH_FLAGS
        if bash
        else frozenset("cs")
        if shell in {"fish", "csh", "tcsh"}
        else _PREJUDGE_COMMON_SHELL_FLAGS
    )
    command_mode = False
    stdin_mode = False
    index = 0
    while index < len(args):
        option = args[index]
        # A standalone Bash plus is ignored; further options may follow.
        if bash and option == "+":
            index += 1
            continue
        # Bash consumes these terminators before selecting its script or -c operand.
        if option == "--" or (bash and option == "-"):
            index += 1
            break
        if option == "-":
            return [None]
        if not option.startswith(("-", "+")):
            break
        if bash and option in _PREJUDGE_BASH_LONG_FLAGS:
            index += 1
            continue
        if bash and option.partition("=")[0] in _POSIX_SHELL_LONG_OPTIONS_WITH_VALUES:
            if "=" in option:
                if not option.partition("=")[2]:
                    return [None]
                index += 1
            else:
                if index + 1 >= len(args) or args[index + 1].startswith(("-", "+")):
                    return [None]
                index += 2
            continue
        short_options = option[1:] if option.startswith("-") else ""
        takes_value = (bash and (short_options.endswith(("o", "O")) or option == "+O")) or (
            shell not in {"fish", "csh", "tcsh"} and option in {"-o", "+o"}
        )
        if takes_value:
            if index + 1 >= len(args) or args[index + 1].startswith(("-", "+")):
                return [None]
            short_options = short_options[:-1]
            index += 1
        elif not short_options:
            return [None]
        if any(char not in flags for char in short_options):
            return [None]
        command_mode |= "c" in short_options
        stdin_mode |= "s" in short_options
        index += 1

    if index >= len(args):
        return [None]
    operand = args[index]
    if command_mode:
        # Keep a confirmed positive even when a competing stdin mode is present.
        payloads: list[_SourcePayload] = [(shell, operand)]
        if stdin_mode:
            payloads.append(None)
        return payloads
    if stdin_mode or _uncertain_script_operand(operand):
        return [None]
    # An explicit ordinary script file is an external-program boundary.
    return []


def has_explicit_carrier_target(argv: tuple[str, ...] | None) -> bool:
    """Check the literal prefix alone, before accepting arguments from a redirect."""
    if not argv:
        return False
    index = _posix_unwrapped_command_index(argv, decoded_carriers=True)
    if index is None or index >= len(argv):
        return False
    program = normalize_executable_name(argv[index])
    if program in PREJUDGE_SHELL_NAMES:
        args = argv[index + 1 :]
        # An explicit script or -c payload fixes the source before any positional
        # arguments. An unresolved operand or competing stdin mode still needs review.
        return args not in {("--help",), ("--version",)} and None not in _prejudge_shell_payloads(program, args)
    # Require a program already identified by the wrapper parser. Never use
    # a redirect's words to complete a wrapper or choose its target.
    return (
        index > 0
        and bool(program)
        and not argv[index].startswith("-")
        and "=" not in argv[index]
        and not _is_potential_carrier(program)
    )


def _posix_shell_payloads(
    segments: Iterable[Sequence[str] | None], *, shell_name: str, decoded_carriers: bool, nested_source: bool = False
) -> list[_SourcePayload]:
    """Extract child source, confirmed environment dumps, or unresolved executable forms."""
    payloads: list[_SourcePayload] = []
    for segment in segments:
        if segment is None:
            payloads.append(None)
            continue
        index = _posix_unwrapped_command_index(segment, decoded_carriers=decoded_carriers)
        if index is None:
            payloads.append(None)
            continue
        if index >= len(segment):
            continue

        word = segment[index]
        nested_shell = normalize_executable_name(word)
        if decoded_carriers and nested_source and (word in _COMPOUND_HEADS or "(" in word or ")" in word):
            # The coarse source lexer cannot establish command positions in compound syntax.
            # At the top level the AST already supplies executable nodes; inside child source it does not.
            payloads.append(None)
            continue
        if decoded_carriers and nested_shell == "busybox":
            applet = busybox_applet_name(segment[index + 1 :])
            if applet == "env" and all(_POSIX_ENV_ASSIGNMENT_RE.fullmatch(arg) for arg in segment[index + 2 :]):
                payloads.append(True)
                continue
            if applet is None or applet in BUSYBOX_OPAQUE_CARRIER_APPLETS:
                # BusyBox applets have their own option grammar; do not assume GNU semantics.
                payloads.append(None)
                continue
            if applet not in BUSYBOX_SOURCE_CARRIER_APPLETS:
                continue
            nested_shell = applet
            index += 1
        if nested_shell in {"env", "printenv"}:
            payloads.append(True)
            continue
        if decoded_carriers and nested_shell == "eval":
            if not _is_shell_builtin(segment, index, "eval"):
                payloads.append(None)
                continue
            args = segment[index + 1 :]
            if args and args[0] == "--":
                args = args[1:]
            if args:
                # The Bash eval builtin explicitly joins its arguments as source.
                payloads.append((shell_name, " ".join(args)))
            continue

        if decoded_carriers:
            if nested_shell == "trap" and _is_shell_builtin(segment, index, "trap"):
                args = segment[index + 1 :]
                if args and args[0] in {"-l", "-p"}:
                    continue
                if args and args[0] == "--":
                    args = args[1:]
                if len(args) > 1 and args[0] not in {"", "-"}:
                    payloads.append(None)
                continue
            if nested_shell in _SOURCE_BUILTINS:
                if not _is_shell_builtin(segment, index, nested_shell):
                    payloads.append(None)
                    continue
                args = segment[index + 1 :]
                if args and args[0] == "--":
                    args = args[1:]
                if not args or _uncertain_script_operand(args[0]):
                    payloads.append(None)
                continue
            if nested_shell in _PREJUDGE_OPAQUE_WRAPPERS:
                args = segment[index + 1 :]
                if len(args) != 1 or args[0] not in {"--help", "--version"}:
                    payloads.append(None)
                continue
            if nested_shell in PREJUDGE_SHELL_NAMES:
                payloads.extend(_prejudge_shell_payloads(nested_shell, segment[index + 1 :]))
            continue

        # Ordinary child-shell inspection uses only the original, case-sensitive shell names.
        nested_shell = os.path.basename(word)
        if nested_shell not in POSIX_SHELL_NAMES:
            continue

        option_index = index + 1
        while option_index < len(segment):
            option = segment[option_index]
            if option == "-c" or (option.startswith("-") and not option.startswith("--") and "c" in option[1:]):
                if option_index + 1 < len(segment):
                    payloads.append((nested_shell, segment[option_index + 1]))
                elif decoded_carriers:
                    payloads.append(None)
                break
            if option == "--":
                break
            if option in _POSIX_SHELL_SHORT_OPTIONS_WITH_VALUES:
                option_index += 2
                continue
            if option.startswith("--"):
                option_name = option.split("=", 1)[0]
                option_index += 1 if "=" in option or option_name not in _POSIX_SHELL_LONG_OPTIONS_WITH_VALUES else 2
                continue
            if not option.startswith("-"):
                break
            option_index += 1
    return payloads


def _source_payloads_may_access_sensitive_data(
    payloads: Iterable[_SourcePayload], *, depth: int, decoded_carriers: bool
) -> bool | None:
    unresolved = False
    for payload in payloads:
        if payload is True:
            return True
        if payload is None:
            unresolved = True
            continue
        nested_shell, command = payload
        sensitive = _shell_command_may_access_sensitive_data(
            command, shell_name=nested_shell, depth=depth, decoded_carriers=decoded_carriers
        )
        if sensitive is True:
            return True
        unresolved |= sensitive is None
    return None if unresolved else False


def _certified_child_source_may_access_sensitive_data(command: str, *, shell_name: str, depth: int) -> bool | None:
    """Do not trust a negative coarse-lexer result without certified child argv."""
    if not command.strip(" \t\n"):
        return False

    try:
        # Pre-Judge requires this grammar, while legacy inspection stays parser-free.
        # analyze() does not call the classifier.
        from chrys.service.approval.prejudge_v2 import analyze

        analysis = analyze(command, dialect=shell_name)
    except Exception:
        # A failed boundary check is uncertainty, never a negative finding.
        return None
    unresolved = not analysis.source_complete
    for node in analysis.executable_nodes:
        complete = node.argv is not None
        classified = _decoded_argv_may_access_sensitive_data(
            node.argv or node.prefix,
            shell_name=shell_name,
            complete=complete,
            depth=depth + 1,
            trailing_literals=node.trailing_literals,
        )
        if classified is True:
            return True
        unresolved |= not complete or classified is None
    return None if unresolved else False


def _posix_command_indirection_may_access_sensitive_data(
    command: str,
    *,
    shell_name: str,
    depth: int,
    decoded_carriers: bool,
    uncovered_source: bool = False,
    known_commands: Mapping[int, CommandNode] | None = None,
) -> bool | None:
    """Return True if shell indirection executes sensitive env access."""
    if depth >= _MAX_SHELL_SENSITIVE_RECURSION:
        return None if decoded_carriers else False
    if len(command) > _MAX_SHELL_INDIRECTION_ANALYSIS_CHARS:
        return True
    source_segments, substitutions = _posix_source_parts(
        command,
        decoded_carriers=decoded_carriers,
        uncovered_source=uncovered_source,
        known_commands=known_commands,
    )
    if decoded_carriers:
        segments: list[list[str] | None] = []
        for segment, known_position in source_segments:
            if depth > 0 and re.match(r"\s*[A-Za-z_][A-Za-z0-9_]*\s+\(\s*\)", segment):
                # A spaced function declaration also hides its command positions.
                substitutions.append(None)
                continue
            redirections = _LEADING_REDIRECTIONS_RE.match(segment) if uncovered_source else None
            source = segment[redirections.end() :] if redirections else segment
            lexer = shlex.shlex(source, posix=True, punctuation_chars="<>")
            lexer.whitespace_split = True
            lexer.commenters = ""
            words: list[str] = []
            try:
                words.extend(lexer)
            except ValueError:
                # Keep the known prefix so a malformed carrier is still unresolved.
                head = next((word for word in words if not _POSIX_ENV_ASSIGNMENT_RE.fullmatch(word)), "")
                if depth > 0 or _is_potential_carrier(normalize_executable_name(head)):
                    substitutions.append(None)
            else:
                if redirections is None:
                    segments.append(words)
                if (
                    uncovered_source
                    and not known_position
                    and _carrier_after_compound_prefix(words, redirected=redirections is not None)
                ):
                    substitutions.append(None)
    else:
        segments = [_posix_command_argv(source, shell_name=shell_name) for source, _ in source_segments]
    payloads = _posix_shell_payloads(
        segments, shell_name=shell_name, decoded_carriers=decoded_carriers, nested_source=depth > 0
    )
    payloads.extend(None if payload is None else (shell_name, payload) for payload in substitutions)
    classified = _source_payloads_may_access_sensitive_data(
        payloads, depth=depth + 1, decoded_carriers=decoded_carriers
    )
    if classified is False and decoded_carriers and depth > 0:
        # A coarse lexer cannot certify command boundaries or argument expansion.
        # Only Bash/Git Bash have an AST boundary check in this version. Do not
        # treat another shell (including sh, which may not be Bash) as certified.
        if shell_name not in {"bash", "git_bash"}:
            return None
        return _certified_child_source_may_access_sensitive_data(command, shell_name=shell_name, depth=depth)
    return classified


def _source_has_sensitive_target(command: str, *, shell_name: str, posix_env_access: bool) -> bool:
    powershell_env_access = shell_name in ("pwsh", "powershell") and _POWERSHELL_ENV_ACCESS_RE.search(command)
    windows_env_access = shell_name in ("", "cmd")
    return bool(
        powershell_env_access
        or (posix_env_access and _posix_command_references_sensitive_env(command))
        or (windows_env_access and _windows_command_references_sensitive_env(command))
        or target_may_access_sensitive_data(command)
    )


def _shell_command_may_access_sensitive_data(
    command: str, *, shell_name: str, depth: int, decoded_carriers: bool = False
) -> bool | None:
    """Recursive implementation for shell sensitive-data classification."""
    posix_env_access = (
        shell_name in ("", "git_bash")
        or shell_name in POSIX_SHELL_NAMES
        or (decoded_carriers and shell_name in PREJUDGE_SHELL_NAMES)
    )
    if _ENV_DUMP_RE.search(command) or _source_has_sensitive_target(
        command, shell_name=shell_name, posix_env_access=posix_env_access
    ):
        return True
    if posix_env_access:
        return _posix_command_indirection_may_access_sensitive_data(
            command, shell_name=shell_name, depth=depth, decoded_carriers=decoded_carriers
        )
    return False


def _blank_source_spans(command: str, spans: Iterable[tuple[int, int]]) -> str:
    """Hide verified ASCII regions while retaining layout and source offsets."""
    # analyze() rejects non-ASCII input via _CONTROL before producing any
    # spans. Only then are Tree-sitter byte offsets also Python str indices.
    parts: list[str] = []
    offset = 0
    for start, end in sorted(spans):
        if end <= offset:
            continue
        start = max(start, offset)
        parts.append(command[offset:start])
        parts.append(re.sub(r"[^\n]", " ", command[start:end]))
        offset = end
    parts.append(command[offset:])
    return "".join(parts)


def prejudge_source_may_access_sensitive_data(
    command: str, *, shell_name: str, analysis: Analysis | None = None
) -> bool | None:
    """Inspect source using any verified AST boundaries supplied by Pre-Judge."""
    bash = shell_name in {"bash", "git_bash"}
    if analysis is None or not bash:
        return _shell_command_may_access_sensitive_data(command, shell_name=shell_name, depth=0, decoded_carriers=bash)
    source = _blank_source_spans(command, (heredoc.body_span for heredoc in analysis.literal_heredocs))
    if _ENV_DUMP_RE.search(source) or _source_has_sensitive_target(
        source, shell_name=shell_name, posix_env_access=True
    ):
        return True
    if len(command) > _MAX_SHELL_INDIRECTION_ANALYSIS_CHARS:
        return True
    if analysis.coverage_complete:
        return False

    # Hide only verified heredoc openers and arithmetic shift operators.
    # Keep trailing arguments, operands and substitutions visible to the fallback.
    openers = (heredoc.redirect_span for heredoc in analysis.literal_heredocs)
    fallback = _blank_source_spans(source, chain(openers, analysis.arithmetic_shift_spans))
    known_commands = {node.source_span[1]: node for node in analysis.executable_nodes if node.argv}
    for command_end, enclosing_end in analysis.command_suffixes:
        if command_end in known_commands:
            known_commands[enclosing_end] = known_commands[command_end]
    return _posix_command_indirection_may_access_sensitive_data(
        fallback,
        shell_name=shell_name,
        depth=0,
        decoded_carriers=True,
        uncovered_source=not analysis.source_complete,
        known_commands=known_commands,
    )


def shell_argv_may_access_sensitive_data(
    argv: tuple[str, ...], *, shell_name: str, complete: bool = True, trailing_literals: tuple[str, ...] = ()
) -> bool | None:
    """Inspect decoded argv, returning None when a carrier's command cannot be located."""
    return _decoded_argv_may_access_sensitive_data(
        argv, shell_name=shell_name, complete=complete, depth=1, trailing_literals=trailing_literals
    )


def _decoded_argv_may_access_sensitive_data(
    argv: tuple[str, ...], *, shell_name: str, complete: bool, depth: int, trailing_literals: tuple[str, ...]
) -> bool | None:
    """Share the recursion budget with inspection of certified child commands."""
    # Disconnected literals can identify targets, but cannot establish executable or option positions.
    for token in (*argv, *trailing_literals):
        if target_may_access_sensitive_data(token):
            return True
        if shell_name in {"powershell", "pwsh", "git_bash"}:
            # A drive prefix, provider qualifier or stream suffix may border a path component.
            normalized = "/".join(part.rstrip(" .") for part in re.split(r"[/:\\]", token))
            if target_may_access_sensitive_data(normalized):
                return True
    head = normalize_executable_name(argv[0]) if argv and shell_name in {"bash", "git_bash"} else ""
    if not complete:
        # A certified non-shell BusyBox applet is not a shell carrier.
        if head == "busybox":
            applet = busybox_applet_name(argv[1:], complete=False)
            return False if applet is not None and applet not in BUSYBOX_SOURCE_CARRIER_APPLETS else None
        if _is_potential_carrier(head):
            return None
        return False
    if head:
        if head == "printenv":
            return True
        if head == "env":
            target = next((arg for arg in argv[1:] if not _POSIX_ENV_ASSIGNMENT_RE.fullmatch(arg)), "")
            if not target or target.startswith("-") or normalize_executable_name(target) in {"env", "printenv"}:
                return True
        return _source_payloads_may_access_sensitive_data(
            _posix_shell_payloads((argv,), shell_name=shell_name, decoded_carriers=True),
            depth=depth,
            decoded_carriers=True,
        )
    return False


class ShellReviewReason(StrEnum):
    """Why a command cannot use an automatic approval shortcut."""

    SENSITIVE_TARGET = "sensitive_target"
    UNRESOLVED_SYNTAX = "unresolved_shell_syntax"


def _posix_indirection_review_reason(command: str, *, shell_name: str, depth: int) -> ShellReviewReason | None:
    sources, substitutions = _posix_source_parts(command, decoded_carriers=False)
    payloads: list[_SourcePayload] = [(shell_name, payload) for payload in substitutions if payload is not None]
    segments = (_posix_command_argv(source, shell_name=shell_name) for source, _ in sources)
    payloads.extend(_posix_shell_payloads(segments, shell_name=shell_name, decoded_carriers=False))
    reason = None
    for payload in payloads:
        if payload is True:
            return ShellReviewReason.SENSITIVE_TARGET
        if payload is None or depth >= _MAX_SHELL_SENSITIVE_RECURSION:
            reason = ShellReviewReason.UNRESOLVED_SYNTAX
            continue
        nested_shell, source = payload
        nested_reason = _shell_review_reason(source, shell_name=nested_shell, depth=depth + 1)
        if nested_reason is ShellReviewReason.SENSITIVE_TARGET:
            return nested_reason
        if nested_reason is not None:
            reason = nested_reason
    return reason


_SIMPLE_POSIX_ECHO = re.compile(rf'echo[ \t]+(?:{_POSIX_VARIABLE}|"{_POSIX_VARIABLE}")')
_SIMPLE_CMD_ECHO = re.compile(r"echo[ \t]+[A-Za-z0-9 \t.,:_+!?%\-]+", re.IGNORECASE)
_SIMPLE_POWERSHELL_COMPARISON = re.compile(rf"Compare-Object(?:[ \t]+\${_NAME})+", re.IGNORECASE)


def _dynamic_words_need_review(command: str, shell_name: str) -> bool:
    command = command.strip(" \t\r\n")
    # These exact commands use simple variables as data, without using their
    # values as paths, actions, or shell syntax.
    if shell_name in {"pwsh", "powershell"}:
        return _SIMPLE_POWERSHELL_COMPARISON.fullmatch(command) is None
    if shell_name == "cmd":
        # A lone delimiter can matter to a filename when delayed expansion
        # is enabled. Exempt it only in a plain echo with no expansion pair.
        return not (_SIMPLE_CMD_ECHO.fullmatch(command) and command.count("%") < 2 and command.count("!") < 2)
    return _SIMPLE_POSIX_ECHO.fullmatch(command) is None


def _shell_review_reason(command: str, *, shell_name: str, depth: int) -> ShellReviewReason | None:
    posix_env_access = shell_name in ("", "git_bash") or shell_name in POSIX_SHELL_NAMES
    if (not posix_env_access and _ENV_DUMP_RE.search(command)) or _source_has_sensitive_target(
        command, shell_name=shell_name, posix_env_access=posix_env_access
    ):
        return ShellReviewReason.SENSITIVE_TARGET

    if posix_env_access and len(command) > _MAX_SHELL_INDIRECTION_ANALYSIS_CHARS:
        return ShellReviewReason.UNRESOLVED_SYNTAX

    words = approval_shell_words(command, shell_name=shell_name)
    if words is not None and any(target_may_access_sensitive_data(word) for word, _ in words):
        return ShellReviewReason.SENSITIVE_TARGET

    nested_reason = (
        _posix_indirection_review_reason(command, shell_name=shell_name, depth=depth) if posix_env_access else None
    )
    if nested_reason is not None:
        return nested_reason

    if words is None or (any(dynamic for _, dynamic in words) and _dynamic_words_need_review(command, shell_name)):
        return ShellReviewReason.UNRESOLVED_SYNTAX
    return None


def shell_command_review_reason(command: str, *, shell_name: str = "") -> ShellReviewReason | None:
    """Classify known sensitive access separately from syntax we cannot resolve."""
    return _shell_review_reason(command, shell_name=shell_name, depth=0)


def shell_command_may_access_sensitive_data(command: str, *, shell_name: str = "") -> bool:
    """Return True when sensitivity cannot be ruled out."""
    return shell_command_review_reason(command, shell_name=shell_name) is not None


def _parsed_args(raw_args: Any) -> dict[str, Any]:
    """Return dict-like tool arguments when possible."""
    if isinstance(raw_args, dict):
        return raw_args
    if isinstance(raw_args, str):
        try:
            parsed_args = json.loads(raw_args)
        except json.JSONDecodeError, TypeError:
            return {}
        return parsed_args if isinstance(parsed_args, dict) else {}
    try:
        return dict(raw_args) if raw_args else {}
    except TypeError, ValueError:
        return {}


def path_arg_may_access_sensitive_data(raw_args: Any) -> bool:
    """Return True when tool arguments include a sensitive path target."""
    parsed_args = _parsed_args(raw_args)
    path = parsed_args.get("path", "") if isinstance(parsed_args, dict) else ""
    return isinstance(path, str) and target_may_access_sensitive_data(path)


def shell_arg_review_reason(raw_args: Any, *, shell_name: str = "") -> ShellReviewReason | None:
    """Classify approval requirements for a shell tool's command argument."""
    command = _parsed_args(raw_args).get("command")
    return shell_command_review_reason(command, shell_name=shell_name) if isinstance(command, str) else None


def shell_arg_may_access_sensitive_data(raw_args: Any, *, shell_name: str = "") -> bool:
    """Return True when sensitivity cannot be ruled out for the command argument."""
    return shell_arg_review_reason(raw_args, shell_name=shell_name) is not None
