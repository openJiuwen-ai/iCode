# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Expand a prompt shortcut's template into draft text.

The placeholder syntax is the subset opencode and Claude Code share:

* ``$ARGUMENTS`` is everything typed after the command name;
* ``$1``, ``$2``, … are the arguments split on whitespace, a quoted run
  that opens an argument counting as one; the highest-numbered placeholder
  takes every remaining argument;
* a template with no placeholder gets the typed arguments appended after a
  blank line.

Unlike opencode, which sends at once and turns a missing argument into an
empty string, the expansion lands in the draft: a placeholder with no
argument becomes its hint text, and its span is returned as a *field* the
frontend highlights for the user to fill in.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass

_ARGUMENT_RE = re.compile(r"\$(?:ARGUMENTS|([1-9]\d*))")
_POSITIONAL_RE = re.compile(r"\$([1-9]\d*)")
_ARGS_RE = re.compile(
    r"""
    (?<!\S)"((?:\\.|[^"\\])*)"             # a quoted run that opens an argument; \" escapes its quote
    | (?<!\S)"((?:\\.|[^"\\])*\\)"(?!\S)  # one closed only by a quote after its own backslash: "C:\dir\"
    | (?<!\S)'((?:\\.|[^'\\])*)'
    | (?<!\S)'((?:\\.|[^'\\])*\\)'(?!\S)
    | ([^\s"']\S*)                          # a bare word: a quote after its first character is part of it
    """,
    re.VERBOSE,
)

type ReferenceSpan = tuple[int, int, int]
"""A ``(start, end, occurrence_index)`` span; ends are exclusive and indexes are call-local."""

_MASK_CHAR = "x"
"""One ordinary word character standing in for every code point of a live label while tokenizing."""


@dataclass(frozen=True, slots=True)
class PromptExpansion:
    """Expanded draft text, unfilled field spans, and the live label occurrences it carries."""

    text: str
    fields: tuple[tuple[int, int], ...]
    references: tuple[ReferenceSpan, ...] = ()


@dataclass(frozen=True, slots=True)
class _Fragment:
    text: str
    references: tuple[ReferenceSpan, ...] = ()


def parse_arguments(arguments: str) -> list[str]:
    """Split typed arguments on whitespace, keeping quoted runs together without their quotes.

    A quote opens a quoted run only at the start of an argument: inside a word
    it is part of the word, so ``it's broken`` is ``it's`` and ``broken``.

    As opencode's documentation shows, a quote inside a quoted argument is
    escaped with a backslash: ``"{ \\"key\\": \\"value\\" }"`` is ``{ "key": "value" }``.
    Any other backslash stays as typed, so a Windows path keeps its separators.
    """
    return [fragment.text for fragment in _parse_fragments(arguments, ())]


def expand_template(
    template: str,
    arguments: str,
    *,
    default_hint: Callable[[int | None], str],
    references: Sequence[ReferenceSpan] = (),
) -> PromptExpansion:
    """Expand *template* with the typed *arguments*.

    *default_hint* gives an unfilled placeholder its hint text: it gets the
    1-based position of ``$n``, or None for ``$ARGUMENTS``. *references* names
    live label spans in the original *arguments* by local position and
    call-local occurrence index; the expansion never discovers a span from
    text it writes, only carries the occurrences each fragment was given.
    """
    validated = _validate_input_references(arguments, references)
    stripped_arguments, shifted_references = _trim_references(arguments, validated)
    raw_fragment = _Fragment(stripped_arguments, shifted_references)
    last = max((int(match) for match in _POSITIONAL_RE.findall(template)), default=0)
    fragments = _parse_fragments(stripped_arguments, shifted_references) if last else ()
    tail: _Fragment | None = None

    pieces: list[str] = []
    fields: list[tuple[int, int]] = []
    output_references: list[ReferenceSpan] = []
    length = 0
    cursor = 0
    has_placeholder = False
    for match in _ARGUMENT_RE.finditer(template):
        has_placeholder = True
        literal = template[cursor : match.start()]
        pieces.append(literal)
        length += len(literal)
        cursor = match.end()
        position = match.group(1)
        if position is None:
            if stripped_arguments:
                replacement = raw_fragment
                is_field = False
            else:
                replacement = _Fragment(default_hint(None))
                is_field = True
        else:
            index = int(position) - 1
            if index < len(fragments):
                if index + 1 == last:
                    if tail is None:
                        tail = _join_fragments(fragments[index:])
                    replacement = tail
                else:
                    replacement = fragments[index]
                is_field = False
            else:
                replacement = _Fragment(default_hint(index + 1))
                is_field = True
        pieces.append(replacement.text)
        if is_field and replacement.text:
            fields.append((length, length + len(replacement.text)))
        for start, end, occurrence in replacement.references:
            output_references.append((length + start, length + end, occurrence))
        length += len(replacement.text)
    pieces.append(template[cursor:])
    text = "".join(pieces)

    if not has_placeholder and stripped_arguments:
        prefix_length = len(text) + 2
        output_references = [
            (start + prefix_length, end + prefix_length, occurrence) for start, end, occurrence in shifted_references
        ]
        text = f"{text}\n\n{stripped_arguments}"
    stripped_text = text.lstrip()
    shift = len(text) - len(stripped_text)
    text = stripped_text.rstrip()
    retained_end = shift + len(text)
    clipped = tuple(
        (start - shift, end - shift) for start, end in fields if start - shift >= 0 and end - shift <= len(text)
    )
    clipped_references: list[ReferenceSpan] = []
    for start, end, occurrence in output_references:
        if end <= shift or start >= retained_end:
            continue
        if start < shift or end > retained_end:
            raise ValueError("reference span clipped by output trimming")
        clipped_references.append((start - shift, end - shift, occurrence))
    _validate_output_references(text, clipped_references)
    return PromptExpansion(text=text, fields=clipped, references=tuple(clipped_references))


def _validate_input_references(arguments: str, references: Sequence[ReferenceSpan]) -> tuple[ReferenceSpan, ...]:
    """Accept only ordered, non-overlapping, in-range spans with unique occurrence indexes."""
    validated: list[ReferenceSpan] = []
    seen: set[int] = set()
    previous_end = 0
    for start, end, occurrence in references:
        if start < 0 or end <= start or end > len(arguments):
            raise ValueError("reference span out of range")
        if start < previous_end:
            raise ValueError("reference spans are unsorted or overlapping")
        if occurrence < 0 or occurrence in seen:
            raise ValueError("reference occurrence indexes must be non-negative and unique")
        seen.add(occurrence)
        previous_end = end
        validated.append((start, end, occurrence))
    return tuple(validated)


def _trim_references(arguments: str, references: Sequence[ReferenceSpan]) -> tuple[str, tuple[ReferenceSpan, ...]]:
    """Strip *arguments* at both ends and move every span that survives into the stripped text."""
    left = len(arguments) - len(arguments.lstrip())
    stripped = arguments.strip()
    right = left + len(stripped)
    shifted: list[ReferenceSpan] = []
    for start, end, occurrence in references:
        if end <= left or start >= right:
            continue
        if start < left or end > right:
            raise ValueError("reference span clipped by argument trimming")
        shifted.append((start - left, end - left, occurrence))
    return stripped, tuple(shifted)


def _parse_fragments(arguments: str, references: Sequence[ReferenceSpan]) -> list[_Fragment]:
    """Split *arguments* into fragments, each label whole at its source position.

    The tokenizer sees an equal-length view where every live label code point
    is an ordinary word character; it reads only the regex group spans from
    that view, never its contents. Groups are sliced from the original text:
    only ordinary text before or after a label is unescaped, and every label
    is copied whole at its actual output offset.
    """
    view = arguments
    if references:
        chars = list(arguments)
        for start, end, _ in references:
            chars[start:end] = [_MASK_CHAR] * (end - start)
        view = "".join(chars)
    fragments: list[_Fragment] = []
    next_reference = 0
    total = len(references)
    for match in _ARGS_RE.finditer(view):
        if next_reference < total and references[next_reference][1] <= match.start():
            raise ValueError("reference span is outside any argument fragment")
        group_index = next((index for index in range(1, 6) if match.group(index) is not None), 0)
        if group_index == 0:
            raise ValueError("argument fragment matched no capture group")
        group_start, group_end = match.span(group_index)
        quote = '"' if group_index in (1, 2) else "'" if group_index in (3, 4) else None
        pieces: list[str] = []
        output_references: list[ReferenceSpan] = []
        length = 0
        cursor = group_start
        while next_reference < total and references[next_reference][0] < group_end:
            start, end, occurrence = references[next_reference]
            if start < group_start or end > group_end:
                raise ValueError("reference span crosses an argument boundary")
            normal = arguments[cursor:start]
            if quote is not None:
                normal = normal.replace("\\" + quote, quote)
            pieces.append(normal)
            length += len(normal)
            label = arguments[start:end]
            output_references.append((length, length + len(label), occurrence))
            pieces.append(label)
            length += len(label)
            cursor = end
            next_reference += 1
        trailing = arguments[cursor:group_end]
        if quote is not None:
            trailing = trailing.replace("\\" + quote, quote)
        pieces.append(trailing)
        fragments.append(_Fragment("".join(pieces), tuple(output_references)))
    if next_reference != total:
        raise ValueError("reference span is outside any argument fragment")
    return fragments


def _join_fragments(fragments: Sequence[_Fragment]) -> _Fragment:
    """Join fragments with single spaces, moving their local spans by actual output offsets."""
    pieces: list[str] = []
    references: list[ReferenceSpan] = []
    length = 0
    for index, fragment in enumerate(fragments):
        if index:
            pieces.append(" ")
            length += 1
        pieces.append(fragment.text)
        for start, end, occurrence in fragment.references:
            references.append((length + start, length + end, occurrence))
        length += len(fragment.text)
    return _Fragment("".join(pieces), tuple(references))


def _validate_output_references(text: str, references: Sequence[ReferenceSpan]) -> None:
    previous_end = 0
    for start, end, _ in references:
        if start < 0 or end <= start or end > len(text) or start < previous_end:
            raise ValueError("output reference spans are out of order or bounds")
        previous_end = end
