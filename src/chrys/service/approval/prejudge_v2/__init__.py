# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.
"""Conservative AST and structured YAML pre-judge, independent of the legacy shell filter.

This module never executes or rewrites a command. Unsupported or incomplete
syntax cannot yield ALLOW. Only Tree-sitter is an optional runtime dependency.
"""

from __future__ import annotations

import hashlib
import logging
import re
from dataclasses import dataclass
from enum import StrEnum
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal

import yaml
from yaml.resolver import BaseResolver

from chrys.service.approval.safety_classifier import (
    AST_LITERAL_HEREDOC_PATTERN,
    BUSYBOX_SOURCE_CARRIER_APPLETS,
    PREJUDGE_SHELL_NAMES,
    busybox_applet_name,
    has_explicit_carrier_target,
    normalize_executable_name,
    prejudge_source_may_access_sensitive_data,
    scan_heredoc_header_end,
    shell_argv_may_access_sensitive_data,
)

from ._analysis import Analysis as Analysis
from ._analysis import CommandNode as CommandNode
from ._analysis import LiteralHeredoc, covered
from ._analysis import SourceCoverage as SourceCoverage

logger = logging.getLogger(__name__)


class _PolicyValidationError(ValueError):
    """Validation detail consisting only of fixed messages and rule positions."""


class _UniqueKeyLoader(yaml.SafeLoader):
    """Reject duplicate YAML keys instead of silently replacing a rule field."""


def _construct_unique_mapping(loader: _UniqueKeyLoader, node: yaml.MappingNode) -> dict[Any, Any]:
    result: dict[Any, Any] = {}
    for key_node, value_node in node.value:
        key = loader.construct_object(key_node, deep=True)
        if key in result:
            raise _PolicyValidationError("Duplicate YAML policy key")
        result[key] = loader.construct_object(value_node, deep=True)
    return result


_UniqueKeyLoader.add_constructor(
    BaseResolver.DEFAULT_MAPPING_TAG,
    _construct_unique_mapping,
)


class Route(StrEnum):
    ALLOW = "allow"
    DEFER = "defer"


_MATCH_DIAGNOSTIC_LIMIT = 32


@dataclass(frozen=True, slots=True)
class CommandMatch:
    source_span: tuple[int, int]
    rule_ids: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class PreJudgeResult:
    route: Route
    reason_code: str
    matches: tuple[CommandMatch, ...]
    policy_id: str
    analysis_digest: str
    matches_truncated: bool = False
    executables: tuple[str, ...] = ()
    sensitive: bool = False
    decoded_sensitive_target: bool = False
    policy_candidate: Route = Route.DEFER
    unresolved_carrier: bool = False


MatcherField = Literal["argv_exact", "argv_first"]


@dataclass(frozen=True, slots=True)
class Matcher:
    """A single checked operation on complete static argv."""

    field: MatcherField
    tokens: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class Rule:
    id: str
    match: Matcher


@dataclass(frozen=True, slots=True)
class Policy:
    mode: str
    policy_id: str
    rules: tuple[Rule, ...]


@lru_cache(maxsize=32)
def _warn_unsupported_dialect(dialect: str) -> None:
    logger.warning(
        "Structured Pre-Judge ALLOW rules are inactive for unsupported shell %r; "
        "AST rules cannot evaluate this dialect; ordinary approval, including the legacy readonly shortcut, applies",
        dialect,
    )


_BASH_DIALECTS = frozenset({"bash", "git_bash"})
_OPAQUE = PREJUDGE_SHELL_NAMES | frozenset(
    {
        ".",
        "[",
        "alias",
        "builtin",
        "cd",
        "chrt",
        "command",
        "coproc",
        "doas",
        "declare",
        "enable",
        "env",
        "eval",
        "exec",
        "export",
        "find",
        "getopts",
        "hash",
        "history",
        "ionice",
        "let",
        "mapfile",
        "nice",
        "nohup",
        "open",
        "osascript",
        "popd",
        "pushd",
        "read",
        "readarray",
        "readonly",
        "set",
        "setsid",
        "shopt",
        "source",
        "stdbuf",
        "su",
        "sudo",
        "test",
        "time",
        "timeout",
        "trap",
        "typeset",
        "unalias",
        "unset",
        "xargs",
    }
)
_CONTAINERS = frozenset(
    {
        "program",
        "list",
        "pipeline",
        "compound_statement",
        "subshell",
    }
)
_QUOTED = frozenset({"string", "raw_string", "ansi_c_string", "word", "number", "concatenation", "command_name"})
_HORIZONTAL = b" \t"
_LAYOUT = b" \t\n"
_CONTROL = re.compile(rb"[^\x20-\x7e\t\n]")
_ESCAPED_LAYOUT = re.compile(rb"\\[ \t\n]")
# The AST redirect span includes an optional file descriptor before the opener.
_QUOTED_HEREDOC = re.compile(rb"[0-9]*" + AST_LITERAL_HEREDOC_PATTERN.encode("ascii"))
_CONTAINER_PUNCTUATION = {
    "program": {b";"},
    "list": {b"&&", b"||"},
    "pipeline": {b"|"},
    "compound_statement": {b"{", b";", b"}"},
    "subshell": {b"(", b";", b")"},
}


def _digest(command: str, dialect: str) -> str:
    return hashlib.sha256((dialect + "\x00" + command).encode("utf-8", errors="surrogatepass")).hexdigest()


def _ansi_c_literal(source: str) -> str | None:
    """Decode verified, locale-independent Bash ANSI-C escapes only."""
    escapes = {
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
    result: list[str] = []
    i = 0
    while i < len(source):
        if source[i] != "\\":
            result.append(source[i])
            i += 1
            continue
        if i + 1 >= len(source):
            return None
        kind = source[i + 1]
        if kind in escapes:
            result.append(escapes[kind])
            i += 2
            continue
        if kind in "01234567":
            j = i + 1
            while j < min(len(source), i + 4) and source[j] in "01234567":
                j += 1
            value = int(source[i + 1 : j], 8)
        elif kind == "x":
            j = i + 2
            while j < min(len(source), i + 4) and source[j] in "0123456789abcdefABCDEF":
                j += 1
            if j == i + 2:
                return None
            value = int(source[i + 2 : j], 16)
        else:
            return None
        if not 0 < value < 128:
            return None
        result.append(chr(value))
        i = j
    return "".join(result)


def _literal_word(raw: str, *, redirect_word: bool = False) -> str | None:
    """Certify static Bash words; never interpret shlex output as Bash argv.

    Quoted concatenation and escapes are recognized, but globs, braces,
    tilde expansion, parameter substitution and unknown syntax remain dynamic.
    """
    result: list[str] = []
    i = 0
    while i < len(raw):
        ch = raw[i]
        if raw.startswith("$'", i):
            j = i + 2
            while j < len(raw):
                if raw[j] == "\\":
                    j += 2
                elif raw[j] == "'":
                    break
                else:
                    j += 1
            if j >= len(raw):
                return None
            decoded = _ansi_c_literal(raw[i + 2 : j])
            if decoded is None:
                return None
            result.append(decoded)
            i = j + 1
            continue
        if ch == "'":
            j = raw.find("'", i + 1)
            if j < 0:
                return None
            result.append(raw[i + 1 : j])
            i = j + 1
            continue
        if ch == '"':
            i += 1
            while i < len(raw) and raw[i] != '"':
                if raw[i] in ("$", "`"):
                    return None
                if raw[i] == "\\":
                    if i + 1 >= len(raw):
                        return None
                    following = raw[i + 1]
                    if following in ("$", "`", '"', "\\"):
                        result.append(following)
                        i += 2
                        continue
                    if following == "\n":
                        i += 2
                        continue
                    result.append("\\")
                    i += 1
                    continue
                result.append(raw[i])
                i += 1
            if i >= len(raw):
                return None
            i += 1
            continue
        if ch == "\\":
            if i + 1 >= len(raw):
                return None
            if raw[i + 1] != "\n":
                result.append(raw[i + 1])
            i += 2
            continue
        if ch in ("$", "`", "*", "?", "[", "{", "}", ";", "&", "|", "(", ")", "<", ">"):
            return None
        # Accept embedded # and ~ only in verified redirect words. At a word
        # boundary they can start a comment or a tilde expansion.
        if ch in " \t\n" or (ch in "#~" and (not redirect_word or i == 0)):
            return None
        # Bash also expands tildes in assignments such as PATH=/bin:~/bin.
        if ch == "~" and raw[i - 1] in "=:":
            return None
        result.append(ch)
        i += 1
    return "".join(result)


def _bash_word_shape(node: Any, data: bytes) -> bool:
    """Accept only literal subtrees, including their anonymous delimiters."""
    pending = [node]
    while pending:
        part = pending.pop()
        children = part.children
        if part.type in {"word", "number", "raw_string", "ansi_c_string", "string_content"}:
            if children:
                return False
        elif part.type in {"command_name", "concatenation"}:
            if not children or not covered(part, data, b"") or any(not child.is_named for child in children):
                return False
            pending.extend(children)
        elif part.type == "string":
            if (
                len(children) < 2
                or children[0].type != '"'
                or children[-1].type != '"'
                or any(child.type != "string_content" or child.children for child in children[1:-1])
            ):
                return False
        else:
            return False
    return True


def _end_before_redirect_fd(node: Any, data: bytes, following: Any | None) -> int:
    """Tree-sitter can attach a descriptor to the preceding command or redirect."""
    end = node.end_byte
    if node.child_count < 2 or data[end : end + 1] not in {b"<", b">"}:
        return end
    previous, fd = node.children[-2:]
    # In "2>& 1>log", the first number after >& is its required target.
    # A further number in "2>&1 0<file" can still belong to the next redirect.
    if previous.type in {">&", "<&"}:
        return end
    if (
        fd.type == "number"
        and data[fd.start_byte : end].isdigit()
        and previous.end_byte < fd.start_byte
        and following is not None
        and following.type == "file_redirect"
        and following.start_byte == end
    ):
        return previous.end_byte
    return end


def _parse_command(node: Any, data: bytes, command_end: int, redirect_arguments: list[Any] | None) -> CommandNode:
    end = redirect_arguments[-1].end_byte if redirect_arguments else command_end
    text = data[node.start_byte : end].decode("utf-8")
    head = node.child_by_field_name("name")
    if head is None:
        return CommandNode((node.start_byte, node.end_byte), None, (), text)
    argv_children = node.children if command_end == node.end_byte else node.children[:-1]
    children = argv_children + (redirect_arguments or [])
    complete = bool(children and children[0].id == head.id and covered(node, data, _HORIZONTAL))
    prefix: list[str] = []
    trailing_literals: list[str] = []
    for index, word in enumerate(children):
        field = "name" if word.id == head.id else "argument"
        if (
            not word.is_named
            or word.type not in _QUOTED
            or (index < len(argv_children) and node.field_name_for_child(index) != field)
            or (index and word.start_byte <= children[index - 1].end_byte)
            or not _bash_word_shape(word, data)
        ):
            complete = False
            continue
        raw = data[word.start_byte : word.end_byte].decode("ascii")
        token = _literal_word(raw, redirect_word=index >= len(argv_children))
        if token is None:
            complete = False
        elif (field == "name" and not prefix) or complete:
            prefix.append(token)
        else:
            trailing_literals.append(token)
    argv = tuple(prefix) if complete and redirect_arguments is not None else None
    if (
        argv
        and redirect_arguments
        and (redirect_arguments[0].parent.type == "file_redirect" or node.parent.type != "redirected_statement")
    ):
        # A wrapped command must not rely on a later redirect argument to resolve a carrier.
        prefix = prefix[: len(argv_children)]
    return CommandNode((node.start_byte, end), argv, tuple(prefix), text, tuple(trailing_literals))


def _file_redirect(node: Any, data: bytes) -> tuple[bool, list[Any] | None]:
    """Check whether the target is literal and return any trailing words, or None for uncertain argv."""
    if node.type != "file_redirect" or not covered(node, data, _HORIZONTAL):
        return False, None
    end = _end_before_redirect_fd(node, data, node.next_sibling)
    # The grammar also labels arguments after a redirect as destinations.
    destinations = node.children_by_field_name("destination")
    if end != node.end_byte:
        destinations = destinations[:-1]
    close = next((child for child in node.children if child.type in {">&-", "<&-"}), None)
    if close is not None:
        if not re.fullmatch(rb"[0-9]*[<>]&-", data[node.start_byte : close.end_byte]):
            return False, None
        target, arguments, literal = close, destinations, True
    elif destinations:
        target, *arguments = destinations
        raw = data[target.start_byte : target.end_byte].decode("ascii")
        literal = _bash_word_shape(target, data) and _literal_word(raw, redirect_word=True) is not None
    else:
        return False, None
    if (arguments[-1] if arguments else target).end_byte != end:
        return False, None
    if arguments and arguments[0].start_byte <= target.end_byte:
        return False, None
    return literal, arguments


def _heredoc_file_redirects(node: Any) -> list[Any]:
    """Collect sibling redirects before the opener and nested redirects after it."""
    return node.parent.children[1:-1] + node.children_by_field_name("redirect")


def _redirect_body(node: Any, data: bytes) -> Any:
    """Find the AST body whose trailing redirects belong to this command."""
    parent = node.parent
    if parent is not None and parent.type in {"subshell", "negated_command"}:
        expected = ["(", "command", ")"] if parent.type == "subshell" else ["!", "command"]
        if parent.child_count != len(expected) or [child.type for child in parent.children] != expected:
            return node
        if not covered(parent, data, _HORIZONTAL):
            return node
        node = parent
        parent = node.parent
    # Bash attaches trailing redirects to the last command, even when the
    # grammar wraps the entire pipeline (possibly inside a boolean list).
    if node.type == "command" and parent is not None and parent.type == "pipeline" and node.next_sibling is None:
        parts = [child for child in parent.children if child.type != "comment"]
        if (
            len(parts) >= 3
            and len(parts) % 2 == 1
            and all(child.is_named for child in parts[::2])
            and all(child.type in {"|", "|&"} for child in parts[1::2])
            and covered(parent, data, _LAYOUT)
        ):
            node = parent
            parent = node.parent
    # The grammar wraps "left && right >log" in a redirected list, even for "! right".
    # Only comments and layout may intervene between the operator and the final operand.
    if parent is not None and parent.type == "list" and parent.child_count >= 3:
        left, operator, *comments, right = parent.children
        if (
            right.id == node.id
            and right.type in {"command", "negated_command", "pipeline"}
            and left.is_named
            and operator.type in {"&&", "||"}
            and all(child.type == "comment" for child in comments)
            and covered(parent, data, _LAYOUT)
        ):
            return parent
    return node


def _command_suffix(
    node: Any, data: bytes, heredocs: dict[int, LiteralHeredoc], nested_redirects: set[int], prefix: CommandNode
) -> tuple[int | None, list[Any] | None]:
    """Return the verified segment end and any arguments held by a file redirect."""
    parent = node.parent
    subshell_end = node.end_byte if node.type == "subshell" else None
    if parent is None or parent.type != "redirected_statement":
        return subshell_end, []
    if parent.children[0].id != node.id or not covered(parent, data, _HORIZONTAL):
        return None, None
    redirects = parent.children[1:]
    if redirects and redirects[-1].type == "heredoc_redirect":
        heredoc = redirects[-1]
        literal_heredoc = heredocs.get(heredoc.id)
        if literal_heredoc is None:
            return None, None
        arguments = _heredoc_arguments(heredoc, literal_heredoc, data, prefix)
        if arguments is None or (arguments and node.type == "subshell"):
            return None, None
        # The fallback blanks the verified opener and body, leaving the file redirects.
        files = _heredoc_file_redirects(heredoc)
        return (files[-1].end_byte if files else subshell_end), arguments
    literal = bool(redirects)
    trailing: list[Any] = []
    for redirect in redirects:
        if redirect.type != "file_redirect":
            literal = False
            continue
        target_literal, arguments = _file_redirect(redirect, data)
        if arguments is None:
            return None, None
        trailing.extend(arguments)
        literal &= target_literal
    if trailing:
        if not literal:
            return None, None
        # A direct command owns its arguments even when the redirected statement
        # is itself an operand. The final redirect can extend past the last word.
        if node.type == "command" and parent.id in nested_redirects:
            return parent.end_byte, trailing
        # _redirect_body has already verified the final operand of a negated list.
        negated = node.type == "negated_command" or (
            node.type == "list" and node.children[-1].type == "negated_command"
        )
        condition = node.type == "command" and parent.parent.type in {"if_statement", "elif_clause", "while_statement"}
        if (negated or condition) and has_explicit_carrier_target(prefix.argv):
            return parent.end_byte, trailing
        standalone = node.type == "command" and parent.parent.type == "program"
        final_command = node.type in {"list", "pipeline"} and node.children[-1].type in {"command", "pipeline"}
        return None, trailing if standalone or final_command else None
    return (redirects[-1].end_byte if literal else None), []


def _literal_heredoc(node: Any, data: bytes, command: str) -> LiteralHeredoc | None:
    """Require the AST and the physical lines to agree on the quoted body."""
    children = node.children
    if len(children) < 4:
        return None
    opener = next((child for child in children if child.type == "heredoc_start"), None)
    body, end = children[-2:]
    if opener is None or body.type != "heredoc_body" or body.children or end.type != "heredoc_end":
        return None
    opener_end = opener.end_byte
    match = _QUOTED_HEREDOC.fullmatch(data, node.start_byte, opener_end)
    if (
        match is None
        or opener_end >= len(data)
        or data[opener_end] not in b" \t\n;&|()<>"
        or data[end.end_byte : end.end_byte + 1] not in {b"", b"\n"}
    ):
        return None
    # The first unquoted newline must follow the entire AST header, including
    # any multiline arguments. analyze() has already established ASCII offsets.
    header_end = scan_heredoc_header_end(command, opener_end)
    if header_end is None or not children[-3].end_byte <= header_end < end.start_byte:
        return None
    body_start = header_end + 1
    *lines, closing = data[body_start : end.end_byte].split(b"\n")
    delimiter = match["qdelim"] or match["edelim"]
    if match["tabs"]:
        lines = [line.lstrip(b"\t") for line in lines]
        closing = closing.lstrip(b"\t")
    if closing != delimiter or delimiter in lines:
        return None
    return LiteralHeredoc((node.start_byte, opener_end), (body_start, end.end_byte))


def _heredoc_argument_end(node: Any, data: bytes, header_end: int) -> int:
    """Stop before a separate AST operand that analyze() will visit independently."""
    last = node.children[-3]  # Before the verified body and terminator.
    if last.type == "comment" and last.end_byte == header_end:
        header_end = last.start_byte
        last = node.children[-4]
    if data[last.end_byte : header_end].strip(_HORIZONTAL):
        return header_end
    operator = node.child_by_field_name("operator")
    if (
        operator is not None
        and operator.type in {"&&", "||"}
        and last == node.child_by_field_name("right")
        and not data[operator.end_byte : last.start_byte].strip(_HORIZONTAL)
    ):
        return operator.start_byte
    # The grammar groups a leading pipe with its entire right operand.
    if last.type == "pipeline" and last.child_count == 2 and covered(last, data, _HORIZONTAL):
        pipe, operand = last.children
        if pipe.type in {"|", "|&"} and operand.is_named:
            return pipe.start_byte
    return header_end


def _heredoc_arguments(node: Any, literal: LiteralHeredoc, data: bytes, prefix: CommandNode) -> list[Any] | None:
    """Return verified header arguments, or None when the argv would be incomplete."""
    statement = node.parent
    if statement.children[-1].id != node.id or not covered(statement, data, _HORIZONTAL):
        return None
    trailing: list[Any] = []
    for redirect in _heredoc_file_redirects(node):
        target_literal, words = _file_redirect(redirect, data)
        if not target_literal or words is None:
            return None
        trailing.extend(words)
    if trailing and not has_explicit_carrier_target(prefix.argv):
        return None
    offset = literal.redirect_span[1]
    arguments = node.children_by_field_name("argument")
    if not arguments and not trailing:
        return []
    # A file redirect before the opener is a sibling. After the opener it is
    # a header child and its entire span must be accounted for.
    for child in node.children_by_field_name("redirect") + arguments:
        if offset == child.start_byte and child.type != "file_redirect":
            return None
        if offset > child.start_byte or data[offset : child.start_byte].strip(_HORIZONTAL):
            return None
        offset = child.end_byte
    header_end = _heredoc_argument_end(node, data, literal.body_span[0] - 1)
    if offset > header_end or data[offset:header_end].strip(_HORIZONTAL):
        return None
    return trailing + arguments


@lru_cache(maxsize=1)
def _language() -> Any:
    import tree_sitter_bash
    from tree_sitter import Language

    return Language(tree_sitter_bash.language())


def analyze(command: str, *, dialect: str = "bash") -> Analysis:
    if dialect not in _BASH_DIALECTS:
        return Analysis(SourceCoverage.UNPARSED, (), ("unsupported_dialect",))
    try:
        data = command.encode("utf-8")
    except UnicodeError:
        return Analysis(SourceCoverage.UNPARSED, (), ("parse_error",))
    if len(data) > 65536:
        return Analysis(SourceCoverage.UNPARSED, (), ("limit_exceeded",))
    if _CONTROL.search(data):
        return Analysis(SourceCoverage.UNPARSED, (), ("unsupported_input",))
    if _ESCAPED_LAYOUT.search(data):
        return Analysis(SourceCoverage.UNPARSED, (), ("line_continuation",))
    if b'$"' in data:
        return Analysis(SourceCoverage.UNPARSED, (), ("locale_translation",))
    try:
        from tree_sitter import Parser
    except ImportError as exc:
        raise RuntimeError("Enable the optional pre-judge dependencies first") from exc
    tree = Parser(_language()).parse(data)
    root = tree.root_node
    if root.has_error:
        return Analysis(SourceCoverage.UNPARSED, (), ("parse_error",))
    nodes: list[CommandNode] = []
    unsupported: list[str] = []
    literal_heredocs: dict[int, LiteralHeredoc] = {}
    nested_redirects: set[int] = set()
    command_suffixes: list[tuple[int, int]] = []
    arithmetic_shift_spans: list[tuple[int, int]] = []
    if (data[: root.start_byte] + data[root.end_byte :]).strip(_LAYOUT):
        unsupported.append("unaccounted_source")
    pending = [(root, 0)]
    count = 0
    while pending:
        node, depth = pending.pop()
        count += 1
        if count > 20000 or depth > 128:
            return Analysis(SourceCoverage.PARTIAL, tuple(nodes), ("limit_exceeded",))
        if node.type in {"ERROR", "MISSING"} or node.is_missing:
            # Recovered syntax is not reliable executable evidence.
            continue
        if node.type == "command":
            if node.has_error:
                unsupported.append("parse_error")
                continue
            body = _redirect_body(node, data)
            command_end = _end_before_redirect_fd(node, data, body.next_sibling)
            prefix = _parse_command(node, data, command_end, [])
            suffix_end, arguments = _command_suffix(body, data, literal_heredocs, nested_redirects, prefix)
            parsed = prefix if arguments == [] else _parse_command(node, data, command_end, arguments)
            if suffix_end is not None and parsed.argv and parsed.source_span[1] < suffix_end:
                command_suffixes.append((parsed.source_span[1], suffix_end))
            nodes.append(parsed)
            continue
        if node.type not in _CONTAINERS:
            unsupported.append(node.type)
        elif not covered(node, data, _LAYOUT):
            unsupported.append("unaccounted_source")
        if node.type == "redirected_statement":
            for redirect in node.children_by_field_name("redirect"):
                if (
                    redirect.type != "heredoc_redirect"
                    or (literal := _literal_heredoc(redirect, data, command)) is None
                ):
                    continue
                literal_heredocs[redirect.id] = literal
        elif node.type == "binary_expression":
            operator = node.child_by_field_name("operator")
            if operator is not None and operator.type in {"<<", "<<="}:
                arithmetic_shift_spans.append((operator.start_byte, operator.end_byte))
        allowed = _CONTAINER_PUNCTUATION.get(node.type, ())
        # A do_group contains only the loop body. In reverse order, "then"
        # separates an if/elif body from its condition.
        operand_or_body = node.type in {"list", "pipeline", "if_statement", "elif_clause", "else_clause", "do_group"}
        for child in reversed(node.children):
            if child.type == "then":
                operand_or_body = False
            if child.is_named:
                if operand_or_body and child.type == "redirected_statement":
                    nested_redirects.add(child.id)
                pending.append((child, depth + 1))
            elif data[child.start_byte : child.end_byte] not in allowed:
                unsupported.append("unsupported_punctuation")
    nodes.sort(key=lambda item: item.source_span)
    if not nodes:
        unsupported.append("no_commands")
    if any(n.argv is None for n in nodes):
        unsupported.append("dynamic_word")
    coverage = SourceCoverage.PARTIAL if unsupported else SourceCoverage.COMPLETE
    if any(_opaque(n.argv or n.prefix) for n in nodes):
        unsupported.append("opaque_carrier")
    return Analysis(
        coverage,
        tuple(nodes),
        tuple(dict.fromkeys(unsupported)),
        literal_heredocs=tuple(literal_heredocs.values()),
        command_suffixes=tuple(command_suffixes),
        arithmetic_shift_spans=tuple(arithmetic_shift_spans),
    )


def _ensure_bash_parser() -> None:
    """Fail during configuration, not at the first shell invocation."""
    try:
        from tree_sitter import Parser

        Parser(_language())
    except Exception as exc:
        raise RuntimeError(
            "Enabled pre-judge requires tree-sitter==0.25.2 and tree-sitter-bash==0.25.1 with a compatible Bash grammar"
        ) from exc


def _compile_matcher(raw: object) -> Matcher:
    if not isinstance(raw, dict) or len(raw) != 1:
        raise _PolicyValidationError("Each match must have exactly one matcher field")
    field, tokens = next(iter(raw.items()))
    if field not in {"argv_exact", "argv_first"}:
        raise _PolicyValidationError("Unsupported matcher field")
    if (
        not isinstance(tokens, list)
        or not tokens
        or len(tokens) > 128
        or any(type(token) is not str or not token or len(token) > 4096 for token in tokens)
    ):
        raise _PolicyValidationError(f"Matcher {field} needs a non-empty list of literal string tokens")
    if field != "argv_exact" and len(tokens) != 1:
        raise _PolicyValidationError(f"Matcher {field} requires exactly one token")
    return Matcher(field, tuple(tokens))


def _compile_enabled_policy(content: dict[str, Any], mode: str) -> Policy:
    ident = content.get("policy_id")
    raw_rules = content.get("rules")
    if not isinstance(ident, str) or not ident or not isinstance(raw_rules, list) or len(raw_rules) > 1000:
        raise _PolicyValidationError("Invalid pre-judge policy_id or rules")
    _ensure_bash_parser()
    rules: list[Rule] = []
    seen: set[str] = set()
    for position, raw in enumerate(raw_rules, start=1):
        try:
            if not isinstance(raw, dict) or set(raw) != {"id", "effect", "target", "match"}:
                raise _PolicyValidationError("Invalid pre-judge rule fields; expected id, effect, target, match")
            rid, effect, target = (raw[key] for key in ("id", "effect", "target"))
            if not isinstance(rid, str) or not rid or rid in seen:
                raise _PolicyValidationError("Duplicate or invalid pre-judge rule ID")
            if effect != "allow" or target != "command":
                raise _PolicyValidationError("Pre-Judge rules require effect: allow and target: command")
            matcher = _compile_matcher(raw["match"])
        except _PolicyValidationError as exc:
            raise _PolicyValidationError(f"rule {position}: {exc}") from None
        seen.add(rid)
        rules.append(Rule(rid, matcher))
    return Policy(mode, ident, tuple(rules))


def _matches(matcher: Matcher, node: CommandNode) -> bool:
    """No expansions, expression interpreter or implicit prefix matching."""
    if node.argv is None:
        return False
    if matcher.field == "argv_first":
        return bool(node.argv) and node.argv[0] == matcher.tokens[0]
    return node.argv == matcher.tokens


def load_policy(path: Path, *, report_shadow_failure: bool = False) -> Policy:
    """Load the trusted policy; never require a parser to turn it off."""
    content: Any = None
    parser_failure = False
    try:
        try:
            source = path.read_text(encoding="utf-8")
        except FileNotFoundError:
            return Policy("off", "", ())
        # _UniqueKeyLoader derives from SafeLoader and rejects duplicate keys.
        content = yaml.load(source, Loader=_UniqueKeyLoader)  # noqa: S506
        # PyYAML's YAML 1.1 resolver turns unquoted 'off' into False.
        if content is None or content is False:
            return Policy("off", "", ())
        if not isinstance(content, dict) or set(content) - {"schema_version", "mode", "policy_id", "rules"}:
            raise _PolicyValidationError("Invalid pre-judge configuration")
        mode = content.get("mode")
        if mode is False or mode == "off":
            return Policy("off", "", ())
        if not isinstance(mode, str) or mode not in ("shadow", "enforce"):
            raise _PolicyValidationError("mode must be 'off', 'shadow', or 'enforce'")
        if type(content.get("schema_version")) is not int or content["schema_version"] != 1:
            raise _PolicyValidationError("Invalid pre-judge schema_version")
        return _compile_enabled_policy(content, mode)
    except _PolicyValidationError as exc:
        detail = str(exc)
    except yaml.YAMLError:
        detail = "Invalid YAML syntax"
    except OSError, UnicodeError:
        detail = "Could not read UTF-8 policy"
    except RuntimeError:
        parser_failure = True
        detail = "Parser unavailable; check tree-sitter==0.25.2 and tree-sitter-bash==0.25.1"
    except Exception:
        detail = "Could not validate policy"
    # Startup callers can log the exception. Keep parser and YAML internals out of its chain.
    message = f"Pre-Judge policy {path}: {detail}. Check the YAML and parser installation, then restart iCode."
    if not report_shadow_failure and isinstance(content, dict) and content.get("mode") == "shadow":
        logger.warning("%s Disabling shadow observation.", message)
        return Policy("off", "", ())
    if parser_failure:
        raise RuntimeError(message)
    raise ValueError(message)


def _opaque(argv: tuple[str, ...]) -> bool:
    if not argv:
        return False
    head = normalize_executable_name(argv[0])
    if head == "busybox":
        applet = busybox_applet_name(argv[1:])
        return applet is None or applet in BUSYBOX_SOURCE_CARRIER_APPLETS
    return head in _OPAQUE or (
        head == "printf"
        and (
            any(arg.startswith("-v") for arg in argv[1:2])
            or any(re.search(r"%[-+ #'0-9.*]*n", arg) for arg in argv[1:])
        )
    )


def route(command: str, dialect: str, policy: Policy) -> PreJudgeResult:
    digest = _digest(command, dialect)
    if policy.mode == "off":
        return PreJudgeResult(Route.DEFER, "off", (), policy.policy_id, digest)
    analysis = analyze(command, dialect=dialect)
    if dialect not in _BASH_DIALECTS:
        _warn_unsupported_dialect(dialect)
    matches: list[CommandMatch] = []
    remaining_hits = _MATCH_DIAGNOSTIC_LIMIT
    matches_truncated = False
    all_allowed = analysis.coverage_complete
    reason = analysis.unsupported[0] if analysis.unsupported else "unmatched_unit"
    raw = prejudge_source_may_access_sensitive_data(command, shell_name=dialect, analysis=analysis)
    raw_sensitive = raw is True
    argv_sensitive = False
    unresolved_carrier = raw is None
    for node in analysis.executable_nodes:
        node_rule_ids: list[str] = []
        allowed = False
        for rule in policy.rules:
            # ALLOW requires complete argv, never only a static prefix.
            if _matches(rule.match, node):
                allowed = True
                if remaining_hits == 0:
                    # Further matches on this node cannot change its coverage.
                    matches_truncated = True
                    break
                node_rule_ids.append(rule.id)
                remaining_hits -= 1
        if node_rule_ids:
            matches.append(CommandMatch(node.source_span, tuple(node_rule_ids)))
        all_allowed &= allowed
        classified = shell_argv_may_access_sensitive_data(
            node.argv or node.prefix,
            shell_name=dialect,
            complete=node.argv is not None,
            trailing_literals=node.trailing_literals,
        )
        argv_sensitive |= classified is True
        unresolved_carrier |= classified is None
        if node.argv and node.prefix != node.argv:
            # A trailing word must not resolve an uncertain carrier such as "bash 2>&- extra".
            before_redirect = shell_argv_may_access_sensitive_data(node.prefix, shell_name=dialect)
            argv_sensitive |= before_redirect is True
            unresolved_carrier |= before_redirect is None
    policy_candidate = Route.ALLOW if all_allowed else Route.DEFER
    sensitive = raw_sensitive or argv_sensitive
    if sensitive or unresolved_carrier:
        all_allowed = False
        reason = "sensitive_target" if sensitive else "unresolved_carrier"
    return PreJudgeResult(
        route=Route.ALLOW if all_allowed else Route.DEFER,
        reason_code="all_units_allowed" if all_allowed else reason,
        matches=tuple(matches),
        policy_id=policy.policy_id,
        analysis_digest=digest,
        matches_truncated=matches_truncated,
        executables=tuple(node.argv[0] for node in analysis.executable_nodes if node.argv) if all_allowed else (),
        sensitive=sensitive,
        decoded_sensitive_target=argv_sensitive and not raw_sensitive,
        policy_candidate=policy_candidate,
        unresolved_carrier=unresolved_carrier,
    )
