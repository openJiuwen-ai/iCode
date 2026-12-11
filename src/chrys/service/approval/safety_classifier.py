# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Safety classification helpers for approval gating."""

from __future__ import annotations

import json
import os
import re
import shlex
from enum import StrEnum
from typing import Any

from chrys.service.tools.builtins.shell_filter import approval_shell_words

_SENSITIVE_TARGET_RE = re.compile(
    r"""(?ix)
    (^|[\s'"`=:/\\*?])
    (
        \.env(?:\.(?!example|sample|template)\w[\w.-]*)?
        | \.envrc
        | proc[/\\](?:self|thread-self|\d+)[/\\]environ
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
    (?=$|[\s'"`;|&<>/\\*?])
    """
)
_ENV_DUMP_RE = re.compile(
    r"""(?ix)
    (^|[;&|\r\n]\s*)
    (
        printenv(?:$|[\s;&|])
        | env(?:$|[\s;&|](?![A-Za-z_][A-Za-z0-9_]*=))
        | env(?:\s+[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|(?:\\.|[^\s;&|])*))+\s*(?:$|[;&|])
        | env(?:\s+[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|(?:\\.|[^\s;&|])*))+\s+(?:env|printenv)(?:$|[\s;&|])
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
_POSIX_ENV_ASSIGNMENT_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*=.*")
_POSIX_COMMAND_OPERATORS = frozenset({";", "&", "&&", "|", "|&", "||", "\n"})
_POSIX_SHELL_NAMES = frozenset({"bash", "sh", "zsh", "dash", "ksh", "fish", "tcsh", "csh"})
_KNOWN_SHELL_NAMES = _POSIX_SHELL_NAMES | frozenset({"", "git_bash", "cmd", "powershell", "pwsh"})
_POSIX_SHELL_LONG_OPTIONS_WITH_VALUES = frozenset({"--init-file", "--rcfile"})
_POSIX_SHELL_SHORT_OPTIONS_WITH_VALUES = frozenset({"-O", "-o", "+O", "+o"})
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
        "--askpass",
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

        if index + 1 < len(command) and command[index + 1] == "{":
            match = re.match(r"\{([A-Za-z_][A-Za-z0-9_]*)", command[index + 1 :])
            if match is not None and _env_name_may_be_sensitive(match.group(1)):
                return True
            index += 1
            continue

        match = re.match(r"[A-Za-z_][A-Za-z0-9_]*", command[index + 1 :])
        if match is not None and _env_name_may_be_sensitive(match.group(0)):
            return True
        index += 1

    return False


def _windows_command_references_sensitive_env(command: str) -> bool:
    """Return True when cmd-style syntax expands a sensitive env var."""
    return any(_env_name_may_be_sensitive(match.group(1)) for match in _WINDOWS_ENV_REFERENCE_RE.finditer(command))


def _read_posix_parenthesized_payload(command: str, start: int) -> tuple[str, int] | None:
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
        if not in_single and char == "(":
            depth += 1
        elif not in_single and char == ")":
            depth -= 1
            if depth == 0:
                return command[start:index], index
        index += 1
    return None


def _read_posix_backtick_payload(command: str, start: int) -> tuple[str, int] | None:
    """Return payload/end index for a POSIX backtick substitution."""
    escaped = False
    payload: list[str] = []
    index = start
    while index < len(command):
        char = command[index]
        if escaped:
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


def _posix_substitution_payloads(command: str) -> list[str]:
    """Return POSIX command/process substitution payloads that will execute."""
    payloads: list[str] = []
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
        if in_single:
            index += 1
            continue
        if command.startswith(("$(", "<("), index):
            payload = _read_posix_parenthesized_payload(command, index + 2)
            if payload is not None:
                body, end = payload
                payloads.append(body)
                index = end + 1
                continue
            return payloads
        if char == "`":
            payload = _read_posix_backtick_payload(command, index + 1)
            if payload is not None:
                body, end = payload
                payloads.append(body)
                index = end + 1
                continue
            return payloads
        index += 1
    return payloads


def _posix_newlines_as_operators(command: str) -> str:
    """Return command text with unquoted newlines normalized to semicolons."""
    normalized: list[str] = []
    in_single = False
    in_double = False
    escaped = False
    index = 0
    while index < len(command):
        char = command[index]
        if escaped:
            normalized.append(char)
            escaped = False
            index += 1
            continue
        if char == "\\" and not in_single:
            normalized.append(char)
            escaped = True
            index += 1
            continue
        if char == "'" and not in_double:
            in_single = not in_single
            normalized.append(char)
            index += 1
            continue
        if char == '"' and not in_single:
            in_double = not in_double
            normalized.append(char)
            index += 1
            continue
        if char in "\r\n" and not in_single and not in_double:
            normalized.append(" ; ")
            if char == "\r" and index + 1 < len(command) and command[index + 1] == "\n":
                index += 2
            else:
                index += 1
            continue
        normalized.append(char)
        index += 1
    return "".join(normalized)


def _posix_command_segments(command: str) -> list[list[str]]:
    """Split a POSIX command into coarse token segments separated by operators."""
    try:
        lexer = shlex.shlex(_posix_newlines_as_operators(command), posix=True, punctuation_chars=True)
        lexer.whitespace_split = True
        tokens = list(lexer)
    except ValueError:
        return []

    segments: list[list[str]] = []
    current: list[str] = []
    for token in tokens:
        if token in _POSIX_COMMAND_OPERATORS:
            if current:
                segments.append(current)
                current = []
            continue
        current.append(token)
    if current:
        segments.append(current)
    return segments


def _posix_env_command_target_index(segment: list[str], index: int) -> int:
    """Return index after an ``env`` wrapper and its options/assignments."""
    index += 1
    while index < len(segment):
        token = segment[index]
        if _POSIX_ENV_ASSIGNMENT_RE.fullmatch(token):
            index += 1
            continue
        if token in _ENV_OPTIONS_WITH_VALUES:
            index += 2
            continue
        if token.startswith("-"):
            index += 1
            continue
        break
    return index


def _posix_command_builtin_target_index(segment: list[str], index: int) -> int:
    """Return index after a POSIX ``command`` wrapper."""
    index += 1
    while index < len(segment):
        token = segment[index]
        if token == "--":
            return index + 1
        if token.startswith("-"):
            index += 1
            continue
        break
    return index


def _sudo_option_consumes_value(option: str) -> bool:
    """Return True for sudo options whose argument is the next token."""
    option_name = option.split("=", 1)[0]
    if option_name in _SUDO_OPTIONS_WITH_VALUES:
        return "=" not in option
    return (
        option.startswith("-")
        and not option.startswith("--")
        and option[-1:] in {"C", "c", "D", "g", "h", "p", "R", "r", "T", "t", "U", "u"}
    )


def _posix_sudo_target_index(segment: list[str], index: int) -> int:
    """Return index after a ``sudo`` wrapper and its options."""
    index += 1
    while index < len(segment):
        token = segment[index]
        if token == "--":
            index += 1
            break
        if _POSIX_ENV_ASSIGNMENT_RE.fullmatch(token):
            index += 1
            continue
        if token.startswith("-"):
            index += 2 if _sudo_option_consumes_value(token) else 1
            continue
        break

    while index < len(segment) and _POSIX_ENV_ASSIGNMENT_RE.fullmatch(segment[index]):
        index += 1
    return index


def _posix_unwrapped_command_index(segment: list[str]) -> int:
    """Return the command index after leading env/command/sudo wrappers."""
    index = 0
    while index < len(segment):
        while index < len(segment) and _POSIX_ENV_ASSIGNMENT_RE.fullmatch(segment[index]):
            index += 1
        if index >= len(segment):
            return index

        wrapper_name = os.path.basename(segment[index])
        if wrapper_name == "env":
            index = _posix_env_command_target_index(segment, index)
            continue
        if wrapper_name == "command":
            index = _posix_command_builtin_target_index(segment, index)
            continue
        if wrapper_name == "sudo":
            index = _posix_sudo_target_index(segment, index)
            continue
        return index
    return index


def _posix_shell_c_payloads(command: str) -> list[tuple[str, str]]:
    """Return ``(shell_name, payload)`` for POSIX shell ``-c`` invocations."""
    payloads: list[tuple[str, str]] = []
    for segment in _posix_command_segments(command):
        index = _posix_unwrapped_command_index(segment)
        if index >= len(segment):
            continue

        shell_name = os.path.basename(segment[index])
        if shell_name not in _POSIX_SHELL_NAMES:
            continue

        option_index = index + 1
        while option_index < len(segment):
            option = segment[option_index]
            if option == "-c" or (option.startswith("-") and not option.startswith("--") and "c" in option[1:]):
                if option_index + 1 < len(segment):
                    payloads.append((shell_name, segment[option_index + 1]))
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


class ShellReviewReason(StrEnum):
    """Why a command cannot use an automatic approval shortcut."""

    SENSITIVE_TARGET = "sensitive_target"
    UNRESOLVED_SYNTAX = "unresolved_shell_syntax"


def _posix_indirection_review_reason(command: str, *, shell_name: str, depth: int) -> ShellReviewReason | None:
    if depth >= _MAX_SHELL_SENSITIVE_RECURSION:
        return None
    payloads = [(shell_name, payload) for payload in _posix_substitution_payloads(command)]
    payloads.extend(_posix_shell_c_payloads(command))
    reason = None
    for nested_shell, payload in payloads:
        nested_reason = _shell_review_reason(payload, shell_name=nested_shell, depth=depth + 1)
        if nested_reason is ShellReviewReason.SENSITIVE_TARGET:
            return nested_reason
        if nested_reason is not None:
            reason = nested_reason
    return reason


_NAME = r"[A-Za-z_][A-Za-z0-9_]*"
_POSIX_VARIABLE = rf"(?:\${_NAME}|\$\{{{_NAME}\}})"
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
    # An executor whose dialect is unknown (for example an extension's custom
    # KIND_SHELL tool) still gets every dialect's sensitive-access checks.
    unknown_shell = shell_name not in _KNOWN_SHELL_NAMES
    powershell_env_access = (unknown_shell or shell_name in ("pwsh", "powershell")) and (
        _POWERSHELL_ENV_ACCESS_RE.search(command)
    )
    posix_env_access = unknown_shell or shell_name in (
        "",
        "bash",
        "zsh",
        "fish",
        "sh",
        "dash",
        "ksh",
        "tcsh",
        "csh",
        "git_bash",
    )
    windows_env_access = unknown_shell or shell_name in ("", "cmd")
    if (
        _ENV_DUMP_RE.search(command)
        or powershell_env_access
        or (posix_env_access and _posix_command_references_sensitive_env(command))
        or (windows_env_access and _windows_command_references_sensitive_env(command))
        or target_may_access_sensitive_data(command)
    ):
        return ShellReviewReason.SENSITIVE_TARGET

    if posix_env_access and len(command) > _MAX_SHELL_INDIRECTION_ANALYSIS_CHARS:
        return ShellReviewReason.UNRESOLVED_SYNTAX

    words = approval_shell_words(command, shell_name=shell_name)
    if words is not None:
        if any(target_may_access_sensitive_data(word) for word, _ in words):
            return ShellReviewReason.SENSITIVE_TARGET
        if not any(dynamic for _, dynamic in words):
            # Quote concatenation hides wrappers and assignments from the raw
            # text (``en''v``), so classify the words the shell would pass too.
            normalized = shlex.join(word for word, _ in words)
            if (
                _ENV_DUMP_RE.search(normalized)
                or (posix_env_access and _posix_command_references_sensitive_env(normalized))
                or (windows_env_access and _windows_command_references_sensitive_env(normalized))
                or target_may_access_sensitive_data(normalized)
            ):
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
