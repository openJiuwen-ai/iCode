# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shell tokenization and command parsing helpers."""

from __future__ import annotations

import shlex
from dataclasses import dataclass

from chrys.foundation.util.shell_tokens import split_on_operators


# Coarse legacy parser used by configured filters and mutation hints.
def parse_commands(command: str) -> list[str]:
    """Extract all command names from a shell command string.

    Handles pipes (``|``), chaining (``&&``, ``||``), backgrounding
    (``&``), semicolons, and shell command newlines.
    Skips leading environment variable assignments (``KEY=val cmd``).

    Returns a list of command names (the first token of each segment).
    """
    segments = split_on_operators(command)
    commands: list[str] = []
    for segment in segments:
        segment = segment.strip()
        if not segment:
            continue
        try:
            tokens = shlex.split(segment)
        except ValueError:
            # Unbalanced quotes etc. — treat the raw first word as the command
            tokens = segment.split()
        if not tokens:
            continue
        # Skip env var assignments: KEY=val KEY2=val2 actual_command ...
        idx = 0
        while idx < len(tokens) and "=" in tokens[idx] and not tokens[idx].startswith("="):
            idx += 1
        if idx < len(tokens):
            commands.append(tokens[idx])
    return commands


def _has_unquoted(command: str, targets: set[str]) -> str | None:
    """Return the first *target* string found outside quotes, or ``None``."""
    i = 0
    in_single = False
    in_double = False

    while i < len(command):
        ch = command[i]

        if ch == "\\" and not in_single and i + 1 < len(command):
            i += 2
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
            i += 1
            continue
        if ch == '"' and not in_single:
            in_double = not in_double
            i += 1
            continue

        if not in_single and not in_double:
            for target in targets:
                if command[i : i + len(target)] == target:
                    return target

        i += 1

    return None


# Shell-aware token stream used by read-only approval analysis.
@dataclass(frozen=True)
class _ShellToken:
    text: str
    quoted: bool = False
    dynamic: bool = False
    home_prefix: bool = False
    fd_prefix: bool = False


_SHELL_OPERATORS = (
    "<<-",
    "<<<",
    "&>>",
    ">>",
    ">|",
    "&>",
    ">&",
    "<&",
    "&&",
    "||",
    "|&",
    "<<",
    "<>",
    ">",
    "<",
    "|",
    "&",
    ";",
    "(",
    ")",
)


def _shell_escape_char(shell_name: str) -> str:
    if shell_name in ("pwsh", "powershell"):
        return "`"
    if shell_name == "cmd":
        return "^"
    return "\\"


def _has_unquoted_for_shell(command: str, targets: set[str], *, shell_name: str = "") -> str | None:
    """Return the first target found outside shell-specific quotes/escapes."""
    i = 0
    in_single = False
    in_double = False
    escape_char = _shell_escape_char(shell_name)
    supports_single_quotes = shell_name != "cmd"

    while i < len(command):
        ch = command[i]

        if ch == escape_char and not in_single and i + 1 < len(command):
            i += 2
            continue
        if supports_single_quotes and ch == "'" and not in_double:
            in_single = not in_single
            i += 1
            continue
        if ch == '"' and not in_single:
            in_double = not in_double
            i += 1
            continue

        if not in_single:
            for target in targets:
                if command[i : i + len(target)] == target:
                    return target

        i += 1

    return None


def _operator_tokens(command: str, *, shell_name: str = "") -> list[_ShellToken]:
    """Tokenize shell operators while preserving whether words were quoted."""
    tokens: list[_ShellToken] = []
    current: list[str] = []
    current_quoted = False
    in_single = False
    in_double = False
    escape_char = _shell_escape_char(shell_name)
    cmd = shell_name == "cmd"
    powershell = shell_name in ("pwsh", "powershell")
    posix = not (cmd or powershell)
    windows_wildcards = "*?[" if powershell else "*?" if cmd else ""
    current_dynamic = False
    home_prefix = False
    i = 0

    def flush(*, before_redirect: bool = False) -> None:
        nonlocal current_quoted, current_dynamic, home_prefix
        if current or current_quoted:
            text = "".join(current)
            # Only unquoted digits touching '<' or '>' form an IO number.
            fd_prefix = posix and before_redirect and not current_quoted and text.isascii() and text.isdecimal()
            tokens.append(_ShellToken(text, current_quoted, current_dynamic, home_prefix, fd_prefix))
            current.clear()
            current_quoted = current_dynamic = home_prefix = False

    while i < len(command):
        ch = command[i]
        next_char = command[i + 1 : i + 2]

        if powershell and ch in "\u2018\u2019\u201a\u201b\u201c\u201d\u201e\u201f":
            msg = "PowerShell uses typographic quotation marks"
            raise ValueError(msg)
        if ch == escape_char and not in_single and not (cmd and in_double) and next_char:
            if next_char == "\n" and not cmd:
                i += 2
                continue
            if posix and in_double and next_char not in '$`"\\':
                current.append(ch)
                i += 1
                continue
            if (cmd and next_char in "%!") or next_char in windows_wildcards:
                current_dynamic = True
            current.append(next_char)
            current_quoted = True
            i += 2
            continue

        if not in_single and not in_double and ch == "$" and next_char in {"'", '"'} and posix:
            msg = "Shell uses a quoting form that is not statically analyzed"
            raise ValueError(msg)
        if not in_single and not cmd and ch == "$":
            if (
                powershell
                and command[i : i + 5].lower() == "$null"
                and (i + 5 == len(command) or command[i + 5] in " \t\r\n;|&<>")
            ):
                current.append(command[i : i + 5])
                i += 5
                continue
            if posix and in_double and not current and command.startswith(("$HOME/", "${HOME}/"), i):
                prefix = "${HOME}/" if next_char == "{" else "$HOME/"
                current.append(prefix)
                home_prefix = True
                i += len(prefix)
                continue
            current_dynamic = True
        if (posix and not in_single and ch == "`") or (cmd and ch in "%!"):
            current_dynamic = True
        # Windows command or provider path arguments can interpret
        # wildcards after the shell has already removed quotes or escapes.
        if ch in windows_wildcards:
            current_dynamic = True
        if posix and not in_single and not in_double and (ch in "*?[" or (ch == "{" and next_char != "}")):
            current_dynamic = True

        if not cmd and ch == "'" and not in_double:
            in_single = not in_single
            current_quoted = True
            i += 1
            continue

        if ch == '"' and not in_single:
            in_double = not in_double
            current_quoted = True
            i += 1
            continue

        if not in_single and not in_double and not (posix and ch == "\r"):
            if ch in "\r\n":
                flush()
                tokens.append(_ShellToken(";"))
                i += 1
                continue

            if ch.isspace():
                flush()
                i += 1
                continue

            matched_operator = next((op for op in _SHELL_OPERATORS if command.startswith(op, i)), "")
            if matched_operator:
                flush(before_redirect=matched_operator[0] in "<>")
                tokens.append(_ShellToken(matched_operator))
                i += len(matched_operator)
                continue

        current.append(ch)
        i += 1

    if in_single or in_double:
        msg = "No closing quotation"
        raise ValueError(msg)

    flush()
    return tokens


def approval_shell_words(command: str, *, shell_name: str = "") -> tuple[tuple[str, bool], ...] | None:
    """Return decoded words and whether their value is uncertain, or None for unsupported quoting."""
    try:
        return tuple((token.text, token.dynamic) for token in _operator_tokens(command, shell_name=shell_name))
    except ValueError:
        return None
