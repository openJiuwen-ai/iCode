# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Parse Bash command words and verify file redirects and literal heredocs."""

from __future__ import annotations

import re
from typing import Any, Literal

from chrys.service.approval.safety_classifier import (
    AST_LITERAL_HEREDOC_PATTERN,
    has_explicit_carrier_target,
    scan_heredoc_header_end,
)

from ._analysis import CommandNode, LiteralHeredoc, covered

_QUOTED = frozenset({"string", "raw_string", "ansi_c_string", "word", "number", "concatenation", "command_name"})
_HORIZONTAL = b" \t"
_LAYOUT = b" \t\n"
_ASSIGNMENT_PREFIX = re.compile(r"[A-Za-z_][A-Za-z0-9_]*\+?=")
# The AST redirect span includes an optional file descriptor before the opener.
_QUOTED_HEREDOC = re.compile(rb"[0-9]*" + AST_LITERAL_HEREDOC_PATTERN.encode("ascii"))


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


def _literal_word(raw: str, *, redirect_word: Literal["argument", "target"] | None = None) -> str | None:
    """Certify static Bash words; never interpret shlex output as Bash argv.

    Quoted concatenation and escapes are recognized, but globs, braces,
    tilde expansion, parameter substitution and unknown syntax remain dynamic.
    """
    # Bash expands ~ after = or : in assignments such as PATH=/bin:~/bin.
    # Only certify these sequences in non-assignment arguments after redirects.
    literal_after_separator = redirect_word == "argument" and not _ASSIGNMENT_PREFIX.match(raw)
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
        if ch in " \t\n" or (ch in "#~" and (redirect_word is None or i == 0)):
            return None
        if ch == "~" and raw[i - 1] in "=:" and not literal_after_separator:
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


def _command_node(node: Any, data: bytes, command_end: int, redirect_arguments: list[Any] | None) -> CommandNode:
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
        token = _literal_word(raw, redirect_word="argument" if index >= len(argv_children) else None)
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
        literal = _bash_word_shape(target, data) and _literal_word(raw, redirect_word="target") is not None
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


def literal_heredoc(node: Any, data: bytes, command: str) -> LiteralHeredoc | None:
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


def parse_command(
    node: Any, data: bytes, literal_heredocs: dict[int, LiteralHeredoc], nested_redirects: set[int]
) -> tuple[CommandNode, int | None]:
    """Return the command including redirect arguments and the verified suffix end."""
    body = _redirect_body(node, data)
    command_end = _end_before_redirect_fd(node, data, body.next_sibling)
    prefix = _command_node(node, data, command_end, [])
    suffix_end, arguments = _command_suffix(body, data, literal_heredocs, nested_redirects, prefix)
    parsed = prefix if arguments == [] else _command_node(node, data, command_end, arguments)
    return parsed, suffix_end
