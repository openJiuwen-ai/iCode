# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Closed literal-output prover for shell rollback authorization.

This module is part of the small trusted computing base (TCB) that decides
whether a shell command's output bytes at a given path are provably
reproducible without inspecting arbitrary command semantics.

Design invariant:
- Fail closed on every unmodeled syntax construct, shell builtin/keyword,
  variable/command expansion, glob, pipeline, or dynamic redirection.
- Expand the command table only; never expand the accepted shell grammar.
- Resolve ``..`` physically across symlinks component-by-component, matching
  kernel pathname resolution rather than lexical ``normpath``.
- Keep pure literal outputs separate from in-place edits (``>>``, ``sed -i``):
  in-place edits retain pre-existing file content and never propagate as
  zero-dependency literals to downstream ``cp``/``mv``/filters.
"""

from __future__ import annotations

import os
import re
import stat
from dataclasses import dataclass, field

from chrys.foundation.platform import get_platform
from chrys.service.mutations.coordination import landing_key
from chrys.service.mutations.git_state import entry_display_path, may_run_index_hook
from chrys.service.mutations.path_identity import spelling_key

_POSIX_UNQUOTED_WORD_CHARS = frozenset("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_./:@%+=,-")
_WINDOWS_UNQUOTED_WORD_CHARS = _POSIX_UNQUOTED_WORD_CHARS | frozenset("\\")
_DOUBLE_QUOTE_FORBIDDEN = frozenset("$`!\n\r")
_DOUBLE_QUOTE_ESCAPE_FORBIDDEN = frozenset('$`"\n\r')
_HEREDOC_HEADER_RE = re.compile(
    r"""^[ \t]*cat[ \t]+<<[ \t]*'([A-Za-z0-9_]+)'[ \t]*>[ \t]*([A-Za-z0-9_./:@%+,-]+)[ \t]*$"""
)

_FORBIDDEN_SHELL_COMMANDS = frozenset(
    {
        ".",
        "alias",
        "bg",
        "bind",
        "break",
        "builtin",
        "caller",
        "case",
        "command",
        "compgen",
        "complete",
        "compopt",
        "continue",
        "coproc",
        "declare",
        "dirs",
        "disown",
        "do",
        "done",
        "elif",
        "else",
        "enable",
        "esac",
        "eval",
        "exec",
        "exit",
        "export",
        "fc",
        "fg",
        "fi",
        "for",
        "function",
        "getopts",
        "hash",
        "help",
        "history",
        "if",
        "in",
        "jobs",
        "kill",
        "let",
        "local",
        "logout",
        "mapfile",
        "popd",
        "pushd",
        "read",
        "readarray",
        "readonly",
        "return",
        "select",
        "set",
        "shift",
        "shopt",
        "source",
        "suspend",
        "then",
        "time",
        "times",
        "trap",
        "type",
        "typeset",
        "ulimit",
        "umask",
        "unalias",
        "unset",
        "until",
        "wait",
        "while",
    }
)

_LITERAL_WRITERS = frozenset({"echo", "printf", "true", "false", ":"})
_READONLY_COMMANDS = frozenset({"cat", "wc", "head", "tail", "ls", "stat", "test", "cmp", "diff", "pwd"})
_SAFE_EXTERNAL_MUTATORS = frozenset({"mv", "cp", "rm", "ln", "mkdir", "rmdir", "chmod", "touch"})
_CAT_FLAGS = frozenset({"-n", "-b", "-s"})
_SORT_FLAGS = frozenset({"-r", "-n", "-u", "-f", "-i", "-d", "-b", "-g", "-h", "-V"})
_WC_FLAGS = frozenset({"-l", "-w", "-c", "-m", "-L"})
_GIT_STATUS_FLAGS = frozenset({"-s", "--short", "-b", "--branch", "--porcelain"})
_SED_ALLOWED_FLAGS = frozenset("gIim")

type _Token = tuple[str, bool, bool]  # (text, is_operator, was_single_quoted)
type RawTarget = tuple[str, str]  # (raw_cwd, raw_operand)


@dataclass(frozen=True)
class LiteralProof:
    """Paths whose on-disk output bytes are provably reproducible."""

    proven_outputs: dict[str, set[RawTarget]]
    proven_inplace_edits: dict[str, set[RawTarget]]
    proven_filters: dict[str, tuple[set[RawTarget], tuple[str, ...]]]
    proven_cwds: frozenset[str] = frozenset()
    # Literal bytes, or the appended suffix for an in-place edit. An absent
    # value cannot establish authorship of the final on-disk version.
    expected: dict[str, bytes] = field(default_factory=dict)
    substitutions: dict[str, str] = field(default_factory=dict)
    filters: dict[str, tuple[str, tuple[str, ...]]] = field(default_factory=dict)
    # A later operation can replace the output without invalidating the
    # input observation. These names never authorize output removal.
    filter_sources: tuple[str, ...] = ()


EMPTY_PROOF = LiteralProof(
    proven_outputs={},
    proven_inplace_edits={},
    proven_filters={},
    proven_cwds=frozenset(),
)


def expected_edit(proof: LiteralProof, path: str, original: bytes) -> bytes | None:
    """Evaluate only deterministic edits. Never run a command or interpret arbitrary regexes."""
    key = landing_key(path)
    payload = proof.expected.get(key)
    if key not in proof.substitutions:
        return original + payload if payload is not None else None
    script = proof.substitutions[key]
    pieces = script[2:].split(script[1])
    if len(pieces) != 3:
        return None
    pattern, replacement, flags = pieces
    if flags not in ("", "g") or not pattern or re.search(r"[^a-zA-Z0-9_ -]", pattern + replacement):
        return None
    source = original if payload is None else payload
    old, new = pattern.encode(), replacement.encode()
    # Bound expansion and allocations before applying a substitution.
    if len(new) > len(old) and len(source) + source.count(old) * (len(new) - len(old)) > 8 * 1024 * 1024:
        return None
    if flags == "g":
        return source.replace(old, new)
    if source.count(b"\n") > 100_000:
        return None
    return b"\n".join(line.replace(old, new, 1) for line in source.split(b"\n"))


def expected_filter(proof: LiteralProof, path: str, data: bytes) -> bytes | None:
    """Model a bounded single-input filter without relying on its name alone."""
    cmd, args = proof.filters[landing_key(path)]
    options = args[:-1]
    if cmd == "cat" and not options:
        return data
    if cmd == "wc" and options == ("-c",):
        count = str(len(data))
        return os.fsencode(f"{count:>8} {args[-1]}\n" if get_platform().is_macos else f"{count} {args[-1]}\n")
    if cmd in ("head", "tail"):
        if not options:
            count = "10"
        elif len(options) == 2 and options[0] in ("-n", "-c"):
            count = options[1]
        else:
            return None
        if len(count) > 8 or not count.isascii() or not count.isdecimal():
            return None
        limit = int(count)
        if not limit:
            return b""
        if options and options[0] == "-c":
            return data[:limit] if cmd == "head" else data[-limit:]
        if b"\r" in data or data.count(b"\n") > 100_000:
            return None
        lines = data.splitlines(keepends=True)
        return b"".join(lines[:limit] if cmd == "head" else lines[-limit:])
    if (
        cmd == "sort"
        and options in ((), ("-r",))
        and data.isascii()
        and b"\r" not in data
        and data.count(b"\n") <= 100_000
    ):
        return b"".join(line + b"\n" for line in sorted(data.splitlines(), reverse=bool(options)))
    return None


def resolve_physical_target(raw_cwd: str, operand: str) -> str:
    """Resolve *operand* relative to *raw_cwd* physically across symlinks for ``..``.

    Matches kernel pathname resolution: every directory component before the
    final basename is resolved physically before traversing ``..``, while the
    final basename itself is not followed so post-execution checks can still
    detect a symlink at the target entry.
    """
    base = os.path.realpath(raw_cwd)
    normalized_op = operand.replace("\\", "/") if os.sep == "\\" else operand
    if os.path.isabs(operand):
        drive, tail = os.path.splitdrive(operand)
        root = (drive + os.sep) if drive else os.sep
        current = root
        normalized_tail = tail.replace("\\", "/") if os.sep == "\\" else tail
        parts = [p for p in normalized_tail.split("/") if p]
    else:
        current = base
        parts = [p for p in normalized_op.split("/") if p]

    if not parts:
        return entry_display_path(current)

    for part in parts[:-1]:
        if part == ".":
            continue
        if part == "..":
            current = os.path.dirname(os.path.realpath(current))
        else:
            current = os.path.realpath(os.path.join(current, part))

    last = parts[-1]
    if last in (".", ".."):
        final = os.path.realpath(os.path.join(current, last))
        return entry_display_path(final)
    return entry_display_path(os.path.join(os.path.realpath(current), last))


def _resolve_raw(raw_cwd: str, operand: str) -> tuple[RawTarget, str]:
    return (raw_cwd, operand), resolve_physical_target(raw_cwd, operand)


def _tokenize_chain(command: str, *, windows_paths: bool = False) -> list[list[_Token]] | None:
    """Strictly tokenize a ``&&``-separated command chain, or return ``None``."""
    word_chars = _WINDOWS_UNQUOTED_WORD_CHARS if windows_paths else _POSIX_UNQUOTED_WORD_CHARS
    segments: list[list[_Token]] = []
    current: list[_Token] = []
    i = 0
    n = len(command)

    while i < n:
        ch = command[i]
        if ch in (" ", "\t"):
            i += 1
            continue
        if ch == "&":
            if i + 1 < n and command[i + 1] == "&" and (i + 2 >= n or command[i + 2] != "&"):
                if not current:
                    return None
                segments.append(current)
                current = []
                i += 2
                continue
            return None
        if ch == ">":
            if i + 1 < n and command[i + 1] == ">":
                if i + 2 < n and command[i + 2] in (">", "&"):
                    return None
                current.append((">>", True, False))
                i += 2
            else:
                if i + 1 < n and command[i + 1] in ("&", "|"):
                    return None
                current.append((">", True, False))
                i += 1
            continue
        # Recognized exact stderr discard: 2>/dev/null
        if (
            not windows_paths
            and (i == 0 or command[i - 1] in (" ", "\t", "&"))
            and command.startswith("2>/dev/null", i)
            and (i + 11 == n or command[i + 11] in (" ", "\t", "&"))
        ):
            current.append(("2>/dev/null", True, False))
            i += 11
            continue
        # Parse one word token (possibly composed of adjacent quoted/unquoted parts)
        buf: list[str] = []
        single_only = True
        has_part = False
        has_quoted_part = False
        while i < n:
            c = command[i]
            if c in (" ", "\t", "&", ">"):
                break
            if c == "'":
                if windows_paths and has_quoted_part:
                    return None
                has_part = True
                has_quoted_part = True
                i += 1
                start = i
                while i < n and command[i] != "'":
                    if command[i] in ("\n", "\r"):
                        return None
                    i += 1
                if i >= n:
                    return None
                buf.append(command[start:i])
                i += 1
            elif c == '"':
                if windows_paths and has_quoted_part:
                    return None
                has_part = True
                has_quoted_part = True
                single_only = False
                i += 1
                while i < n and command[i] != '"':
                    dc = command[i]
                    if dc in _DOUBLE_QUOTE_FORBIDDEN:
                        return None
                    if dc == "\\":
                        if windows_paths:
                            buf.append(dc)
                            i += 1
                            continue
                        if i + 1 >= n or command[i + 1] in _DOUBLE_QUOTE_ESCAPE_FORBIDDEN:
                            return None
                        nxt = command[i + 1]
                        # POSIX double quotes unescape only \\ (others in _DOUBLE_QUOTE_ESCAPE_FORBIDDEN are rejected).
                        buf.append("\\" if nxt == "\\" else "\\" + nxt)
                        i += 2
                        continue
                    buf.append(dc)
                    i += 1
                if i >= n:
                    return None
                i += 1
            elif c in word_chars:
                if windows_paths and c == "@":
                    return None
                if not windows_paths and not has_part and c == "=":
                    return None
                has_part = True
                single_only = False
                buf.append(c)
                i += 1
            else:
                return None
        if not has_part:
            return None
        word = "".join(buf)
        # POSIX IO_NUMBER is an unquoted digit sequence adjacent to
        # the operator. Only stdout is equivalent to an omitted number.
        if not windows_paths and not has_quoted_part and i < n and command[i] == ">" and word.isdecimal():
            if word != "1":
                return None
            continue
        current.append((word, False, single_only))

    if not current:
        return None
    segments.append(current)
    return segments


def _parse_segment(
    tokens: list[_Token],
) -> tuple[str, list[tuple[str, bool]], tuple[str, str] | None] | None:
    """Extract ``(cmd, args, stdout_redirect)`` from one segment, or return ``None``."""
    words: list[tuple[str, bool]] = []
    redirect: tuple[str, str] | None = None
    i = 0
    while i < len(tokens):
        text, is_op, single_quoted = tokens[i]
        if is_op:
            if text == "2>/dev/null":
                i += 1
                continue
            if text in (">", ">>"):
                if redirect is not None or i + 1 >= len(tokens):
                    return None
                target, target_is_op, _ = tokens[i + 1]
                if target_is_op or not target or target == "-":
                    return None
                redirect = (text, target)
                i += 2
                continue
            return None
        words.append((text, single_quoted))
        i += 1

    if not words:
        return None
    cmd = words[0][0]
    if not cmd or "=" in cmd:
        return None
    return cmd, words[1:], redirect


def _bare_command_name(cmd: str, *, windows_paths: bool) -> str | None:
    """Return bare command name (rejecting path/drive prefixes); POSIX is case-sensitive."""
    if cmd == ":" and not windows_paths:
        return ":"
    if not cmd or "/" in cmd or "\\" in cmd or ":" in cmd:
        return None
    return cmd.lower() if windows_paths else cmd


def _literal_bytes(command: str, args: list[tuple[str, bool]]) -> bytes | None:
    words = [arg for arg, _ in args]
    if command in ("true", "false", ":"):
        return b""
    if command == "echo":
        # Escape handling and option clusters differ across shell builtins.
        newline = words[:1] != ["-n"]
        payload = words if newline else words[1:]
        if any("\\" in word for word in payload) or (payload and re.fullmatch("-[neE]+", payload[0])):
            return None
        return os.fsencode(" ".join(payload) + ("\n" if newline else ""))
    # Some builtins consume -- as an option terminator, not as the format.
    if command != "printf" or not words or words[0] == "--":
        return None
    fmt, *values = words
    if "\\" in fmt:
        # Consume escape pairs once so a literal backslash before n stays literal.
        escapes = {"n": "\n", "t": "\t", "r": "\r", "\\": "\\"}
        parts = []
        chars = iter(fmt)
        for char in chars:
            if char == "\\":
                escape = next(chars, "")
                if escape not in escapes:
                    return None
                char = escapes[escape]
            parts.append(char)
        fmt = "".join(parts)
    if fmt in ("%s", "%s\n"):
        return os.fsencode("".join(fmt % value for value in values or [""]))
    if "%" not in fmt:
        return os.fsencode(fmt)
    return None


def _parse_pure_literal_writer_body(body: str) -> tuple[bytes | None, tuple[str, str] | None]:
    """Return expected bytes and redirect for a single literal writer."""
    segments = _tokenize_chain(body)
    if segments is None or len(segments) != 1:
        return None, None
    parsed = _parse_segment(segments[0])
    if parsed is None:
        return None, None
    cmd, args, redirect = parsed
    base = _bare_command_name(cmd, windows_paths=False)
    if base not in _LITERAL_WRITERS:
        return None, None
    if base == "printf" and any(arg == "-v" or arg.startswith("-v") for arg, _ in args):
        return None, None
    return _literal_bytes(base, args), redirect


def filter_operands(cmd_base: str, raw_args: list[str]) -> list[str] | None:
    """Extract operands of supported filters without interpreting shell expansions."""
    inputs: list[str] = []
    i = 0
    if cmd_base == "cat":
        while i < len(raw_args) and raw_args[i].startswith("-") and raw_args[i] != "-":
            if raw_args[i] == "--":
                i += 1
                break
            if raw_args[i] not in _CAT_FLAGS:
                return None
            i += 1
        inputs = raw_args[i:]
    elif cmd_base in ("head", "tail"):
        while i < len(raw_args) and raw_args[i].startswith("-") and raw_args[i] != "-":
            flag = raw_args[i]
            if flag == "--":
                i += 1
                break
            if flag in ("-n", "-c"):
                if i + 1 >= len(raw_args) or not raw_args[i + 1].lstrip("+").isdigit():
                    return None
                i += 2
            elif len(flag) > 1 and flag[1:].isdigit():
                i += 1
            else:
                return None
        inputs = raw_args[i:]
    elif cmd_base == "sort":
        while i < len(raw_args) and raw_args[i].startswith("-") and raw_args[i] != "-":
            if raw_args[i] == "--":
                i += 1
                break
            if raw_args[i] not in _SORT_FLAGS:
                return None
            i += 1
        inputs = raw_args[i:]
    elif cmd_base == "wc":
        while i < len(raw_args) and raw_args[i].startswith("-") and raw_args[i] != "-":
            if raw_args[i] == "--":
                i += 1
                break
            if raw_args[i] not in _WC_FLAGS:
                return None
            i += 1
        inputs = raw_args[i:]
    else:
        return None

    if not inputs or any(not p or p == "-" or p.startswith("-") for p in inputs):
        return None
    return inputs


def _is_simple_sed_substitution(script: str) -> bool:
    """Return True iff *script* is strictly a single ``s<d>pat<d>rep<d>[gIim]*``."""
    if len(script) < 4 or script[0] != "s":
        return False
    delim = script[1]
    if delim in ("\\", "\n", "\r", " ", "\t"):
        return False
    i = 2
    n = len(script)
    # Scan pattern and replacement segments; unescaped delimiter terminates each.
    for _ in range(2):
        while i < n:
            ch = script[i]
            if ch in ("\n", "\r"):
                return False
            if ch == "\\":
                if i + 1 >= n or script[i + 1] in ("\n", "\r"):
                    return False
                i += 2
                continue
            if ch == delim:
                i += 1
                break
            i += 1
        else:
            return False
    return all(ch in _SED_ALLOWED_FLAGS for ch in script[i:])


def _parse_safe_sed_inplace(args: list[tuple[str, bool]]) -> str | None:
    """Return the single target file for ``sed -i s/.../.../ file``, or ``None``."""
    raw = [arg for arg, _ in args]
    if len(raw) == 3 and raw[0] == "-i":
        script, target = raw[1], raw[2]
    elif len(raw) == 4 and raw[0] == "-i" and raw[1] == "":
        script, target = raw[2], raw[3]
    else:
        return None
    if not target or target == "-" or target.startswith("-"):
        return None
    if not _is_simple_sed_substitution(script):
        return None
    return target


def _powershell_output(text: str, encoding: str, legacy: bool) -> bytes | None:
    # Windows PowerShell's default Out-File (also >) writes a UTF-16 BOM.
    # Never infer a locale-dependent code page for non-ASCII text.
    if encoding == "unicode":
        return b"\xff\xfe" + text.encode("utf-16-le", "surrogatepass")
    if encoding == "utf8bom" or (encoding == "utf8" and legacy):
        return text.encode("utf-8-sig", "surrogatepass")
    if encoding in ("utf8", "utf8nobom"):
        return text.encode("utf-8", "surrogatepass")
    if encoding == "ascii" and text.isascii():
        return text.encode("ascii")
    return None


def _parse_powershell_literal_write(
    cmd_base: str, args: list[tuple[str, bool]], *, legacy: bool
) -> tuple[str, bool, bytes] | None:
    """Return ``(target_path, is_append, expected_bytes)`` for a closed literal PowerShell write cmdlet."""
    if cmd_base not in ("set-content", "sc", "add-content", "ac", "out-file"):
        return None
    is_append = cmd_base in ("add-content", "ac")
    path_flags = ("-filepath", "-literalpath") if cmd_base == "out-file" else ("-path", "-literalpath")
    value_flags = ("-inputobject",) if cmd_base == "out-file" else ("-value",)
    raw = [arg for arg, _ in args]
    target: str | None = None
    value: str | None = None
    newline = "\r\n" if legacy else os.linesep
    encoding = ("unicode" if cmd_base == "out-file" else "ascii") if legacy else "utf8"
    positional: list[str] = []
    i = 0
    while i < len(raw):
        tok = raw[i]
        low = tok.lower()
        if low in path_flags:
            if target is not None or i + 1 >= len(raw):
                return None
            target = raw[i + 1]
            i += 2
        elif low in value_flags:
            if value is not None or i + 1 >= len(raw):
                return None
            value = raw[i + 1]
            i += 2
        elif low in ("-nonewline", "-force"):
            if low == "-nonewline":
                newline = ""
            i += 1
        elif low == "-encoding":
            if i + 1 >= len(raw):
                return None
            encoding = raw[i + 1].lower()
            i += 2
        elif low.startswith("-"):
            return None
        else:
            positional.append(tok)
            i += 1
    if target is None and positional:
        target = positional.pop(0)
    if value is None and positional:
        value = positional.pop(0)
    if positional or not target or target == "-" or value is None:
        return None
    payload = _powershell_output(value + newline, encoding, legacy)
    return (target, is_append, payload) if payload is not None else None


def _is_readonly_file_cmd(args: list[tuple[str, bool]]) -> bool:
    """Return True if ``file`` has no compile/write flags (``-C`` / ``--compile``)."""
    for arg, _ in args:
        if arg in ("-C", "--compile"):
            return False
        if arg.startswith("-") and not arg.startswith("--") and "C" in arg:
            return False
    return True


def _plain_file(path: str, *, allow_missing: bool = False) -> bool:
    try:
        entry = os.lstat(path)
    except FileNotFoundError:
        return allow_missing
    except OSError, ValueError:
        return False
    return stat.S_ISREG(entry.st_mode) and entry.st_nlink == 1


def touch_has_time_operand(operands: list[str]) -> bool:
    """BSD touch can interpret the first operand as MMDDhhmm[YY], even after --."""
    return len(operands) > 1 and re.fullmatch(r"[0-9]{8}(?:[0-9]{2})?", operands[0]) is not None


def supports_empty_output_tracking(command: str) -> bool:
    """Whether this POSIX command leaves the enclosing shell's control flow predictable."""
    return (
        command in _LITERAL_WRITERS
        or command in _READONLY_COMMANDS
        # chmod can prevent a later group redirection from opening its target.
        or (command in _SAFE_EXTERNAL_MUTATORS and command != "chmod")
        or command in ("cd", "unlink", "/bin/touch", "/usr/bin/touch")
    )


def prove_command_outputs(command: str, cwd: str, *, shell: str = "shell") -> LiteralProof:
    """Prove which output paths in *command* are strictly reproducible literals or pure filters."""
    if not command or not command.strip() or "\x00" in command or "\x00" in cwd:
        return EMPTY_PROOF
    platform = get_platform()
    if shell == "cmd" or (shell == "shell" and platform.is_windows and platform.shell.name == "cmd"):
        return EMPTY_PROOF
    windows_paths = platform.is_windows if shell == "shell" else shell in ("powershell", "pwsh")

    legacy_ps = windows_paths and (platform.shell.name if shell == "shell" else shell) == "powershell"

    # Strip only a final terminator. Quoted tokens end with their closing
    # quote, escapes stay subject to the tokenizer, and heredoc data is raw.
    if not windows_paths:
        single = command.rstrip(" \t\n")
        if "\n" not in single:
            command = single.removesuffix(";")

    # Exact single-quoted heredoc special form (POSIX only): cat << 'EOF' > P\n...\nEOF
    if not windows_paths and "\n" in command:
        header, _, body = command.partition("\n")
        match = _HEREDOC_HEADER_RE.fullmatch(header)
        if not match:
            return EMPTY_PROOF
        delim, target = match.group(1), match.group(2)
        lines = body.removesuffix("\n").split("\n")
        if not lines or lines[-1] != delim or delim in lines[:-1]:
            return EMPTY_PROOF
        raw_p, phys = _resolve_raw(cwd, target)
        return LiteralProof(
            proven_outputs={phys: {raw_p}},
            proven_inplace_edits={},
            proven_filters={},
            proven_cwds=frozenset({os.path.realpath(cwd)}),
            expected={landing_key(phys): os.fsencode(body[: -len(delim) - int(body.endswith("\n"))])},
        )

    segments = _tokenize_chain(command, windows_paths=windows_paths)
    if segments is None:
        return EMPTY_PROOF

    proven_outputs: dict[str, set[RawTarget]] = {}
    proven_keys: dict[str, str] = {}
    proven_inplace_edits: dict[str, set[RawTarget]] = {}
    inplace_keys: dict[str, str] = {}
    proven_filters: dict[str, tuple[set[RawTarget], tuple[str, ...]]] = {}
    filter_sources: dict[str, None] = {}
    inputs_only = False
    filter_keys: dict[str, str] = {}
    proven_cwds: set[str] = set()
    expected: dict[str, bytes] = {}
    substitutions: dict[str, str] = {}
    filters: dict[str, tuple[str, tuple[str, ...]]] = {}
    modified_keys: set[str] = set()
    possible_dirs: set[str] | None = set()
    has_unknown = False
    crossed_symlink_in_cd = False
    raw_cwd = os.path.realpath(cwd)
    phys_cwd = raw_cwd

    def drop_target(phys: str) -> None:
        key = landing_key(phys)
        expected.pop(key, None)
        substitutions.pop(key, None)
        filters.pop(key, None)
        if (existing := proven_keys.pop(key, None)) is not None:
            proven_outputs.pop(existing, None)
        if (existing := inplace_keys.pop(key, None)) is not None:
            proven_inplace_edits.pop(existing, None)
        if (existing := filter_keys.pop(key, None)) is not None:
            proven_filters.pop(existing, None)
        proven_outputs.pop(phys, None)
        proven_inplace_edits.pop(phys, None)
        proven_filters.pop(phys, None)

    def record_output(phys: str, raw_p: RawTarget) -> None:
        key = landing_key(phys)
        if (existing := proven_keys.get(key)) is not None and existing != phys:
            proven_outputs.pop(existing, None)
        if (existing := inplace_keys.pop(key, None)) is not None:
            proven_inplace_edits.pop(existing, None)
        if (existing := filter_keys.pop(key, None)) is not None:
            proven_filters.pop(existing, None)
        proven_keys[key] = phys
        proven_outputs.setdefault(phys, set()).add(raw_p)
        proven_inplace_edits.pop(phys, None)
        proven_filters.pop(phys, None)
        proven_cwds.add(phys_cwd)

    def record_inplace(phys: str, raw_p: RawTarget) -> None:
        key = landing_key(phys)
        if (existing := inplace_keys.get(key)) is not None and existing != phys:
            proven_inplace_edits.pop(existing, None)
        inplace_keys[key] = phys
        proven_inplace_edits.setdefault(phys, set()).add(raw_p)
        proven_cwds.add(phys_cwd)

    def mark_unknown() -> None:
        nonlocal has_unknown
        has_unknown = True
        expected.clear()
        substitutions.clear()
        filters.clear()
        proven_outputs.clear()
        proven_keys.clear()
        proven_inplace_edits.clear()
        inplace_keys.clear()
        proven_filters.clear()
        filter_keys.clear()
        proven_cwds.clear()

    removed: str | None = None
    for seg in segments:
        previous_unlink, removed = removed, None
        parsed = _parse_segment(seg)
        if parsed is None:
            return EMPTY_PROOF
        cmd, args, redirect = parsed
        cmd_base = _bare_command_name(cmd, windows_paths=windows_paths)
        if cmd_base is None or cmd_base.lower() in _FORBIDDEN_SHELL_COMMANDS:
            return EMPTY_PROOF

        if cmd_base == "cd":
            if has_unknown or redirect is not None or len(args) != 1:
                return EMPTY_PROOF
            target_dir = args[0][0]
            if not target_dir or target_dir.startswith("-"):
                return EMPTY_PROOF
            phys_target = resolve_physical_target(raw_cwd, target_dir)
            logical_target = os.path.normpath(os.path.join(raw_cwd, target_dir))
            # Fail closed if cd uses '..' across/inside a symlink (POSIX default cd -L vs physical cd -P).
            if ".." in target_dir.replace("\\", "/").split("/") and (
                crossed_symlink_in_cd or phys_target != os.path.realpath(logical_target)
            ):
                return EMPTY_PROOF
            if phys_target != logical_target or os.path.islink(logical_target):
                crossed_symlink_in_cd = True
            raw_cwd = phys_target
            phys_cwd = os.path.realpath(phys_target)
            continue

        # Class 1a: PowerShell closed literal-writer cmdlets (Windows/PowerShell)
        if windows_paths and redirect is None:
            ps_write = _parse_powershell_literal_write(cmd_base, args, legacy=legacy_ps)
            if ps_write is not None:
                ps_target, ps_append, payload = ps_write
                raw_p, phys = _resolve_raw(raw_cwd, ps_target)
                key = landing_key(phys)
                if not ps_append:
                    drop_target(phys)
                    record_output(phys, raw_p)
                    expected[key] = payload
                elif not has_unknown and key not in modified_keys:
                    record_inplace(phys, raw_p)
                    expected[key] = payload
                else:
                    drop_target(phys)
                modified_keys.add(key)
                continue

        # Class 1: Literal writers (echo, printf without -v, true, false, :, or sh -c '<literal>')
        is_literal_writer = cmd_base in _LITERAL_WRITERS and not (
            cmd_base == "printf" and any(arg == "-v" or arg.startswith("-v") for arg, _ in args)
        )
        literal = _literal_bytes(cmd_base, args) if is_literal_writer else None
        if windows_paths and cmd_base == "echo" and redirect is not None:
            # Multiple objects and append encodings depend on formatting or prior bytes.
            literal = None
            if len(args) == 1 and not args[0][0].startswith("-") and redirect[0] == ">":
                literal = _powershell_output(
                    args[0][0] + ("\r\n" if legacy_ps else os.linesep), "unicode" if legacy_ps else "utf8", legacy_ps
                )
        effective_redirect = redirect
        if (
            not windows_paths
            and not is_literal_writer
            and cmd_base in ("sh", "bash")
            and len(args) == 2
            and args[0][0] == "-c"
            and args[1][1]
        ):
            literal, inner_redirect = _parse_pure_literal_writer_body(args[1][0])
            if literal is not None and (inner_redirect is None or redirect is None):
                is_literal_writer = True
                if inner_redirect is not None:
                    effective_redirect = inner_redirect

        if is_literal_writer:
            if effective_redirect is None:
                continue
            op, target = effective_redirect
            raw_p, phys = _resolve_raw(raw_cwd, target)
            key = landing_key(phys)
            if literal is None:
                drop_target(phys)
            elif op == ">" or (op == ">>" and phys == previous_unlink):
                drop_target(phys)
                record_output(phys, raw_p)
                expected[key] = literal
            elif op == ">>" and key in expected and key in proven_keys and key not in substitutions:
                record_output(phys, raw_p)
                expected[key] += literal
            elif (
                op == ">>"
                and not has_unknown
                and (key not in modified_keys or (key in inplace_keys and key in expected))
            ):
                record_inplace(phys, raw_p)
                expected[key] = expected.get(key, b"") + literal
            else:
                drop_target(phys)
            modified_keys.add(key)
            continue

        # Class 1b: Safe in-place sed substitution (POSIX)
        if not windows_paths and cmd_base == "sed" and redirect is None:
            sed_target = _parse_safe_sed_inplace(args)
            if sed_target is not None:
                raw_p, phys = _resolve_raw(raw_cwd, sed_target)
                key = landing_key(phys)
                if not os.path.islink(phys) and key not in substitutions:
                    substitutions[key] = args[-2][0]
                    if key in proven_keys and key in expected:
                        record_output(phys, raw_p)
                        modified_keys.add(key)
                        continue
                    if not has_unknown and key not in modified_keys:
                        # In-place edit on existing regular file: authorize self-restore only, never propagate.
                        record_inplace(phys, raw_p)
                        modified_keys.add(key)
                        continue

        # A direct transfer can propagate a literal, or leave independent
        # writes alone. Neither outcome certifies an unobserved source.
        if not windows_paths and cmd_base in ("mv", "cp") and redirect is None and not has_unknown:
            flags = ("-f", "-p") if cmd_base == "cp" else ("-f",)
            start = 0
            while start < len(args) and args[start][0] in flags:
                start += 1
            operands = [arg for arg, _ in args[start:]]
            if len(operands) == 2 and all(op and not op.startswith("-") for op in operands):
                _, src_phys = _resolve_raw(raw_cwd, operands[0])
                dst_raw, dst_phys = _resolve_raw(raw_cwd, operands[1])
                # A prior mkdir can change the actual landing to dst/basename(src).
                # Neither literal propagation nor disjointness follows from the pre-scan.
                if possible_dirs is None or spelling_key(dst_phys) in possible_dirs:
                    mark_unknown()
                    continue
                src_key = landing_key(src_phys)
                dst_key = landing_key(dst_phys)
                if (
                    src_key in proven_keys
                    and src_key != dst_key
                    and not os.path.islink(src_phys)
                    and not os.path.islink(dst_phys)
                    and not operands[1].endswith("/")
                    and not os.path.isdir(dst_phys)
                ):
                    drop_target(dst_phys)
                    if src_key in expected and src_key not in substitutions:
                        expected[dst_key] = expected[src_key]
                    if cmd_base == "mv":
                        drop_target(src_phys)
                        modified_keys.add(src_key)
                    record_output(dst_phys, dst_raw)
                    modified_keys.add(dst_key)
                    continue
                # Disjoint writes stay independent in either command order.
                # Mark both names touched without claiming either output.
                if (
                    not operands[1].endswith("/")
                    and not proven_filters
                    and _plain_file(src_phys)
                    and _plain_file(dst_phys, allow_missing=True)
                    and {spelling_key(src_phys), spelling_key(dst_phys)}.isdisjoint(
                        spelling_key(key) for key in modified_keys
                    )
                ):
                    modified_keys.update((src_key, dst_key))
                    continue

        # Removal invalidates prior writes even when only some operands
        # were produced here. A recursive removal also invalidates children.
        if not windows_paths and cmd_base == "rm" and redirect is None:
            rm_raw = [arg for arg, _ in args]
            rm_i = 0
            while rm_i < len(rm_raw) and re.fullmatch("-[frRv]+", rm_raw[rm_i]):
                rm_i += 1
            terminated = rm_raw[rm_i : rm_i + 1] == ["--"]
            operands = rm_raw[rm_i + int(terminated) :]
            if operands and all(op and (terminated or not op.startswith("-")) for op in operands):
                resolved_rm = [_resolve_raw(raw_cwd, op)[1] for op in operands]
                # Only an adjacent, literal unlink of an untouched regular
                # file in an && chain gives append an empty starting point.
                if not has_unknown and len(resolved_rm) == 1:
                    candidate = resolved_rm[0]
                    if (
                        landing_key(candidate) not in modified_keys
                        and not os.path.islink(candidate)
                        and os.path.isfile(candidate)
                    ):
                        removed = candidate
                if any("r" in option.lower() for option in rm_raw[:rm_i]):
                    prefixes = tuple(landing_key(p).rstrip(os.sep) + os.sep for p in resolved_rm)
                    for key, target in (proven_keys | inplace_keys | filter_keys).items():
                        if key.startswith(prefixes):
                            drop_target(target)
                for target_phys in resolved_rm:
                    drop_target(target_phys)
                    modified_keys.add(landing_key(target_phys))
            else:
                mark_unknown()
            continue

        # Class 1e: Literal touch (no flags, no stdout redirect) when no unknown command ran
        if not windows_paths and cmd_base == "touch" and redirect is None and not has_unknown:
            touch_raw = [arg for arg, _ in args]
            if touch_raw and all(op and not op.startswith("-") for op in touch_raw):
                if touch_has_time_operand(touch_raw):
                    touch_raw = touch_raw[1:]
                for op in touch_raw:
                    raw_p, target_phys = _resolve_raw(raw_cwd, op)
                    key = landing_key(target_phys)
                    if not os.path.lexists(target_phys) and key not in modified_keys:
                        record_output(target_phys, raw_p)
                        expected[key] = b""
                        modified_keys.add(key)
                continue

        # Class 2: Pure filters (cat, head, tail, sort, wc) -> > P
        if not windows_paths and redirect is not None and redirect[0] == ">":
            filter_inputs = filter_operands(cmd_base, [arg for arg, _ in args])
            if filter_inputs is not None:
                resolved_inputs = tuple(_resolve_raw(raw_cwd, inp)[1] for inp in filter_inputs)
                filter_sources.update(dict.fromkeys(resolved_inputs))
                if has_unknown:
                    # Continue collecting literal reads without admitting
                    # any output proof from this unsupported chain.
                    inputs_only = True
                    continue
                raw_p, phys = _resolve_raw(raw_cwd, redirect[1])
                key = landing_key(phys)
                external_inputs = tuple(inp for inp in resolved_inputs if landing_key(inp) not in proven_keys)
                if not any(landing_key(inp) in modified_keys for inp in external_inputs):
                    if not external_inputs:
                        values = [
                            expected.get(k) if k not in substitutions else None
                            for k in map(landing_key, resolved_inputs)
                        ]
                        drop_target(phys)
                        record_output(phys, raw_p)
                        if (
                            cmd_base == "cat"
                            and len(args) == len(values)
                            and None not in values
                            and sum(len(v) for v in values if v is not None) <= len(command) * 4
                        ):
                            expected[key] = b"".join(v for v in values if v is not None)
                    else:
                        # Writing from external files invalidates earlier literal proofs (guards case/link aliases).
                        mark_unknown()
                        filters[key] = (cmd_base, tuple(arg for arg, _ in args))
                        filter_keys[key] = phys
                        proven_filters[phys] = ({raw_p}, external_inputs)
                        proven_cwds.add(phys_cwd)
                    modified_keys.add(key)
                    continue

        # Class 3: Pure read-only commands (no stdout redirect)
        if redirect is None:
            if cmd_base in _READONLY_COMMANDS:
                continue
            if cmd_base == "file" and _is_readonly_file_cmd(args):
                continue
            if (
                cmd_base == "git"
                and args
                and args[0][0] == "status"
                and all(arg in _GIT_STATUS_FLAGS for arg, _ in args[1:])
                and not may_run_index_hook(phys_cwd)
            ):
                continue

        # These operations cannot supply new bytes to a previously proven
        # regular file. The final version still has to match its expected bytes.
        if not windows_paths and redirect is None and cmd_base in ("chmod", "mkdir"):
            if cmd_base == "mkdir" and possible_dirs is not None:
                for name, _ in args:
                    # A nested operand can also create intermediate directories (-p).
                    if "/" in name.rstrip("/"):
                        possible_dirs = None
                        break
                    if name:
                        possible_dirs.add(spelling_key(resolve_physical_target(raw_cwd, name)))
            continue

        # Class 4: Modeled POSIX external mutators (never shell builtins; cannot spawn arbitrary scripts)
        if not windows_paths and (
            cmd_base in _SAFE_EXTERNAL_MUTATORS
            or (cmd_base == "git" and args and args[0][0] == "mv" and not may_run_index_hook(phys_cwd))
        ):
            mark_unknown()
            continue

        # Any unmodeled command fails closed for the entire chain.
        return EMPTY_PROOF

    if inputs_only:
        mark_unknown()
    return LiteralProof(
        proven_outputs=proven_outputs,
        proven_inplace_edits=proven_inplace_edits,
        proven_filters=proven_filters,
        proven_cwds=frozenset(proven_cwds),
        expected=expected,
        substitutions=substitutions,
        filters=filters,
        filter_sources=tuple(filter_sources),
    )
