# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shell tokenization and command parsing helpers."""

from __future__ import annotations

import re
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
    # Whether an unquoted expansion in this word can split it into several
    # words, which no static argument check can follow.
    unquoted_expansion: bool = False


_CMD_ENV_EXPANSION_RE = re.compile(r"%[A-Za-z_][A-Za-z0-9_]*%")
_SHELL_SPECIAL_VARIABLE_CHARS = frozenset("?#$^@!*-")


def _shell_expansion_end(text: str, start: int, *, shell_name: str) -> int | None:
    """Return the index just past the expansion that starts at ``text[start] == "$"``.

    An expansion is recognized, never evaluated: its value is only known to
    the executing shell. Braced and parenthesized forms are followed to their
    closing delimiter; a variable name is followed to its last identifier
    character, including PowerShell's ``$env:NAME`` provider form.
    """
    if start + 1 >= len(text):
        return None
    next_char = text[start + 1]
    if next_char == "{":
        end = text.find("}", start + 2)
        return end + 1 if end != -1 else None
    if next_char == "(":
        depth = 0
        for index in range(start + 1, len(text)):
            if text[index] == "(":
                depth += 1
            elif text[index] == ")":
                depth -= 1
                if depth == 0:
                    return index + 1
        return None
    if next_char.isascii() and (next_char.isalnum() or next_char == "_"):
        index = start + 2
        while index < len(text) and text[index].isascii() and (text[index].isalnum() or text[index] == "_"):
            index += 1
        if shell_name in ("pwsh", "powershell") and text[index : index + 1] == ":":
            index += 1
            while index < len(text) and text[index].isascii() and (text[index].isalnum() or text[index] == "_"):
                index += 1
        return index
    if next_char in _SHELL_SPECIAL_VARIABLE_CHARS:
        return start + 2
    return None


def strip_shell_expansions(text: str, *, shell_name: str = "", replacement: str = "") -> tuple[str, bool]:
    """Return *text* with shell expansions replaced by *replacement*, and whether any was found.

    Callers compare the static text around an expansion with the words a
    program acts on, or check whether an expansion could have supplied a
    whole word. Backticks substitute a command only in POSIX shells: PowerShell
    uses them as an escape character, which tokenization has already decoded.
    """
    out: list[str] = []
    expanded = False
    index = 0
    while index < len(text):
        char = text[index]
        if char == "$" and shell_name != "cmd":
            end = _shell_expansion_end(text, index, shell_name=shell_name)
            if end is not None:
                expanded = True
                out.append(replacement)
                index = end
                continue
        if char == "`" and shell_name not in ("pwsh", "powershell", "cmd"):
            end = text.find("`", index + 1)
            if end != -1:
                expanded = True
                out.append(replacement)
                index = end + 1
                continue
        if char == "%" and shell_name == "cmd":
            match = _CMD_ENV_EXPANSION_RE.match(text, index)
            if match is not None:
                expanded = True
                out.append(replacement)
                index = match.end()
                continue
        out.append(char)
        index += 1
    return "".join(out), expanded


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


_POSIX_ANSI_C_SHELLS = frozenset({"", "bash", "git_bash", "ksh", "sh", "zsh"})
_ANSI_C_SIMPLE_ESCAPES = {
    "a": "\a",
    "b": "\b",
    "e": "\x1b",
    "E": "\x1b",
    "f": "\f",
    "n": "\n",
    "r": "\r",
    "t": "\t",
    "v": "\v",
    "\\": "\\",
    "'": "'",
    '"': '"',
    "?": "?",
}


def _ansi_c_quote(command: str, start: int, quote: str) -> tuple[str, int]:
    """Decode the static subset of a Bash/Zsh ANSI-C quoted word.

    Backslash-octal, hex, Unicode and control escapes have shell-version-specific
    lengths and behavior. They stay out of the read-only analysis rather than
    risking a token different from the one the shell executes.
    """
    decoded: list[str] = []
    i = start + 2
    while i < len(command):
        char = command[i]
        if char == quote:
            return "".join(decoded), i + 1
        if char != "\\":
            decoded.append(char)
            i += 1
            continue
        i += 1
        if i >= len(command):
            raise ValueError("No closing quotation")
        if command[i] == "\n":
            i += 1
            continue
        if quote == '"' and command[i] not in {'"', "\\", "$", "`"}:
            decoded.extend(("\\", command[i]))
            i += 1
            continue
        escaped = _ANSI_C_SIMPLE_ESCAPES.get(command[i])
        if escaped is None:
            raise ValueError("Complex ANSI-C escape")
        decoded.append(escaped)
        i += 1
    raise ValueError("No closing quotation")


def _operator_tokens(command: str, *, shell_name: str = "") -> list[_ShellToken]:
    """Tokenize shell operators while preserving whether words were quoted."""
    tokens: list[_ShellToken] = []
    current: list[str] = []
    current_quoted = False
    current_unquoted_expansion = False
    in_single = False
    in_double = False
    escape_char = _shell_escape_char(shell_name)
    supports_single_quotes = shell_name != "cmd"
    i = 0

    def flush() -> None:
        nonlocal current_quoted, current_unquoted_expansion
        if current or current_quoted:
            tokens.append(_ShellToken("".join(current), current_quoted, current_unquoted_expansion))
            current.clear()
            current_quoted = False
            current_unquoted_expansion = False

    while i < len(command):
        ch = command[i]

        if (
            shell_name in _POSIX_ANSI_C_SHELLS
            and ch == "$"
            and not in_single
            and not in_double
            and i + 1 < len(command)
            and command[i + 1] in "'\""
        ):
            decoded, next_index = _ansi_c_quote(command, i, command[i + 1])
            current.append(decoded)
            i = next_index
            current_quoted = True
            continue

        if ch == "$" and shell_name != "cmd" and not in_single and not in_double:
            # One call, so the index stays an ``int``: an ``int | None`` flowing into
            # ``i`` would poison every later use of it in this loop for the type checker.
            expansion_end = _shell_expansion_end(command, i, shell_name=shell_name)
            if expansion_end is not None:
                current.append(command[i:expansion_end])
                current_unquoted_expansion = True
                i = expansion_end
                continue

        if (
            ch == "`"
            and shell_name not in ("pwsh", "powershell", "cmd")
            and not in_single
            and not in_double
            and command.find("`", i + 1) != -1
        ):
            end = command.find("`", i + 1)
            current.append(command[i : end + 1])
            current_unquoted_expansion = True
            i = end + 1
            continue

        if ch == "%" and shell_name == "cmd":
            env_match = _CMD_ENV_EXPANSION_RE.match(command, i)
            if env_match is not None:
                current.append(env_match.group(0))
                current_unquoted_expansion = True
                i = env_match.end()
                continue

        if ch == escape_char and not in_single and i + 1 < len(command):
            current.append(command[i + 1])
            current_quoted = True
            i += 2
            continue

        if supports_single_quotes and ch == "'" and not in_double:
            in_single = not in_single
            current_quoted = True
            i += 1
            continue

        if ch == '"' and not in_single:
            in_double = not in_double
            current_quoted = True
            i += 1
            continue

        if not in_single and not in_double:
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
                flush()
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
