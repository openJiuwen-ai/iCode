# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""``[Image #n]`` / ``[Quote #n]`` / ``[Pasted text #n +L lines]`` labels in a chat draft.

Every label kind follows the same rules; only what a label sends differs.

An unbound reference table resolves whole labels by spelling. A composer
binds them to occurrences. Consumers read those occurrences, including
when the same spelling elsewhere in a draft is ordinary text.

In the composer a live label is one unit. Two rules keep it whole, applied
where every cursor move and every edit already pass: a cursor or selection
end never rests inside a unit (:func:`unit_boundary`), and an edit that
reaches into a unit takes all of it (:func:`unit_safe_range`); the composer
passes its live labels and prompt fields as the units. Typing,
pasting, deleting and inserting a new label follow from those two.

A label's text is written once, when its entry is registered, in the
composer's language (:data:`LabelMaker`), and kept with the entry: a label
stays live when the language changes later.

Sending uses :func:`expand_references`,
and each label becomes what it stands for in place: an image label its
``@file`` mention (the engine's attachment path), a pasted-text label the text
it folded, a quote label its text as a block quote. One level only, as
Claude Code does: label text inside a paste or a quote is just text. What is
sent is what the model, the transcript and the prompt history see; labels
exist only in the composer, and sent text never turns back into them.

A quote is what someone else said, so nothing in it acts: an ``@file`` in it
attaches nothing and a ``!`command``` in it runs nothing. Each is written with
a backslash before it (:func:`inert_quote`), which every scanner of sent text
reads as plain text, wherever that text goes later (history, a fork, a retry).
Pasted text is the user's own words and acts like typed text.
"""

from __future__ import annotations

import re
from bisect import bisect_left
from collections.abc import Callable, Sequence, Set
from dataclasses import dataclass, field, replace
from typing import Literal

from chrys.foundation.text.mentions import format_file_mention, is_mention_boundary

type ReferenceKind = Literal["image", "quote", "paste"]

type LabelMaker = Callable[[ReferenceKind, str, str], str]
"""Render a label with the supplied number text verbatim, in the composer's language."""

_WORD_BY_KIND: dict[ReferenceKind, str] = {"image": "Image", "quote": "Quote", "paste": "Pasted text"}


def english_label(kind: ReferenceKind, number: int | str, content: str) -> str:
    """The English label: ``[Image #1]``, ``[Quote #1]``, ``[Pasted text #1 +3 lines]`` (newlines, as Claude Code counts)."""
    word = _WORD_BY_KIND[kind]
    lines = content.count("\n") if kind == "paste" else 0
    return f"[{word} #{number} +{lines} lines]" if lines else f"[{word} #{number}]"


def bracketed_label_spellings(text: str) -> frozenset[str]:
    """Every bracketed label spelling in *text* that a new label must avoid."""
    return frozenset(re.findall(r"\[[^\[\]\n]*\]", text)) if text else frozenset()


PASTE_FOLD_MIN_CHARS = 800
"""A paste longer than this many characters folds into a label (as Claude Code does)."""


def paste_folds(text: str, *, screen_rows: int) -> bool:
    """Whether pasted *text* folds into a ``[Pasted text #n]`` label rather than showing inline.

    It folds when it is longer than :data:`PASTE_FOLD_MIN_CHARS` or holds more
    than five visible lines. A trailing newline does not add a line; a very
    short terminal keeps fewer lines, leaving ten rows for the rest of the UI.
    """
    # Newlines only, as the label counts them: other line separators stay inside a line.
    newlines = text.removesuffix("\n").count("\n")
    return len(text) > PASTE_FOLD_MIN_CHARS or newlines > max(0, min(screen_rows - 10, 4))


@dataclass(frozen=True, slots=True, weakref_slot=True)
class DraftReference:
    """One thing a draft label stands for: the same fields for every kind.

    *content* is the image's path, the quoted text, or the pasted text;
    *label* is the draft text that names it (English when none is given).
    """

    kind: ReferenceKind
    number: int
    content: str
    label: str = ""
    identity: object = field(default_factory=object, compare=False, repr=False, kw_only=True)

    def __post_init__(self) -> None:
        if not self.label:
            object.__setattr__(self, "label", english_label(self.kind, self.number, self.content))


@dataclass(frozen=True, slots=True)
class DraftReferences:
    """What a draft's labels stand for, numbered from 1 per kind.

    Grows while the draft lives, so undo finds what a label stood for; the
    next message starts over, numbering from 1. Saving an edited paste replaces
    its entry in one undo step that keeps both tables. *following* is the text
    a writer put right after an entry's label (a Diff comment), keyed by the
    entry object, so that writer can later rewrite exactly that text; undo and
    redo bring it back with the rest of the table.
    """

    entries: tuple[DraftReference, ...] = ()
    following: tuple[tuple[DraftReference, str], ...] = ()

    bound: tuple[ReferenceLabel, ...] | None = field(default=None, kw_only=True)

    def at(self, labels: tuple[ReferenceLabel, ...]) -> DraftReferences:
        return self if labels is self.bound or not self.entries else replace(self, bound=labels)

    def same_identity(self, other: DraftReferences) -> bool:
        """Whether *other* has these equal values and the same entry, following and bound identities."""
        if self != other:
            return False
        if any(left.identity is not right.identity for left, right in zip(self.entries, other.entries, strict=True)):
            return False
        if any(
            left[0].identity is not right[0].identity
            for left, right in zip(self.following, other.following, strict=True)
        ):
            return False
        if self.bound is None or other.bound is None:
            return self.bound is other.bound
        return all(
            left.reference.identity is right.reference.identity
            for left, right in zip(self.bound, other.bound, strict=True)
        )

    def __bool__(self) -> bool:
        return bool(self.entries)

    def get(self, kind: ReferenceKind, number: int) -> DraftReference | None:
        """The entry label *number* of *kind* stands for, if registered."""
        return next((entry for entry in self.entries if entry.kind == kind and entry.number == number), None)

    def with_new(
        self,
        kind: ReferenceKind,
        content: str,
        *,
        label: LabelMaker = english_label,
        avoid_text: str = "",
        avoid_labels: Set[str] | None = None,
    ) -> tuple[DraftReferences, DraftReference]:
        """These references plus a new entry of *kind*, numbered after the last one of its kind, labelled by *label*.

        The label skips every bracketed label in *avoid_labels* when given,
        else spelled in *avoid_text*, so registering it never turns ordinary
        text elsewhere into a live label.
        """
        number = max((entry.number for entry in self.entries if entry.kind == kind), default=0) + 1
        template = label(kind, "{number}", content)
        occupied = avoid_labels if avoid_labels is not None else bracketed_label_spellings(avoid_text)
        name = template.replace("{number}", str(number))
        if occupied:
            attempts = 0
            while name in occupied:
                number += 1
                attempts += 1
                name = template.replace("{number}", str(number))
                if attempts > len(occupied):
                    raise ValueError("Label maker must produce distinct bracketed labels")
        entry = DraftReference(kind, number, content, name)
        return replace(self, entries=(*self.entries, entry)), entry

    def with_replaced(self, entry: DraftReference) -> DraftReferences:
        """Replace the entry with the same kind and number, keeping its table companions.

        A replacement that keeps the entry's logical identity carries its
        following text over to the new object.
        """
        entries = tuple(entry if (old.kind, old.number) == (entry.kind, entry.number) else old for old in self.entries)
        replacements = {
            id(old): new
            for old, new in zip(self.entries, entries, strict=True)
            if old is not new and old.identity is new.identity
        }
        kept = {id(kept_entry) for kept_entry in entries}

        def current(owner: DraftReference) -> DraftReference | None:
            if id(owner) in replacements:
                return replacements[id(owner)]
            return owner if id(owner) in kept else None

        following = tuple((mapped, text) for owner, text in self.following if (mapped := current(owner)) is not None)
        return replace(self, entries=entries, following=following)

    def following_text(self, entry: DraftReference) -> str | None:
        """The text last written right after *entry*'s label by its writer, if any."""
        return next((text for owner, text in self.following if owner is entry), None)

    def with_following_text(self, entry: DraftReference, text: str) -> DraftReferences:
        """These references with *text* recorded as what follows *entry*'s label."""
        following = tuple(pair for pair in self.following if pair[0] is not entry)
        return replace(self, following=(*following, (entry, text)))


EMPTY_REFERENCES = DraftReferences()


@dataclass(frozen=True, slots=True)
class ReferenceLabel:
    """A live label in a draft's text, ``[start, end)`` code points, and what it stands for."""

    reference: DraftReference
    start: int
    end: int


def iter_reference_labels(text: str, references: DraftReferences, *, offset: int = 0) -> list[ReferenceLabel]:
    """Read a range of the draft in range-relative coordinates.

    Bound spans are sorted, non-overlapping and carry absolute offsets, so a
    range finds its first candidate by binary search instead of scanning the
    whole table for every painted line.
    """
    if not references:
        return []
    bound = references.bound
    if bound is not None:
        if not bound:
            return []
        end = offset + len(text)
        index = bisect_left(bound, offset, key=lambda item: item.start)
        labels: list[ReferenceLabel] = []
        total = len(bound)
        while index < total:
            item = bound[index]
            index += 1
            if item.end > end:
                break
            if text.startswith(item.reference.label, item.start - offset):
                labels.append(
                    ReferenceLabel(item.reference, item.start - offset, item.end - offset) if offset else item
                )
        return labels
    entries = {entry.label: entry for entry in references.entries}
    return [
        ReferenceLabel(entry, m.start(), m.end())
        for m in re.finditer(r"\[[^\[\]\n]*\]", text)
        if (entry := entries.get(m[0])) is not None
    ]


def unit_replacement(
    spans: tuple[ReferenceLabel, ...], start: int, end: int, length: int, inserted: tuple[ReferenceLabel, ...]
) -> tuple[ReferenceLabel, ...]:
    """Move whole occurrences around an edit, preserving all untouched identities."""
    if not inserted and (not spans or spans[-1].end <= start):
        return spans
    delta = length - (end - start)
    return (
        *(item for item in spans if item.end <= start),
        *(ReferenceLabel(item.reference, start + item.start, start + item.end) for item in inserted),
        *(ReferenceLabel(item.reference, item.start + delta, item.end + delta) for item in spans if item.start >= end),
    )


def unit_boundary(spans: Sequence[tuple[int, int]], index: int, *, forward: bool) -> int:
    """*index*, or the edge in its direction that falls inside none of the ordered unit *spans*."""
    while True:
        previous = index
        for start, end in spans:
            if start < index < end:
                index = end if forward else start
        if index == previous:
            return index


def unit_safe_range(spans: Sequence[tuple[int, int]], start: int, end: int) -> tuple[int, int]:
    """The ``[start, end)`` an edit applies to so that it cuts none of the ordered unit *spans*.

    A range reaching into a unit grows until it takes every intersecting unit
    whole; an insertion point inside one moves to the next safe edge.
    """
    if start == end:
        index = unit_boundary(spans, start, forward=True)
        return index, index
    while True:
        previous = start, end
        for unit_start, unit_end in spans:
            if unit_start < end and start < unit_end:
                start, end = min(start, unit_start), max(end, unit_end)
        if (start, end) == previous:
            return start, end


# Stands in for a space inside a label in the legacy word-splitting encoding;
# kept only for the compatibility exports below, not for user draft text.
_LABEL_SPACE = "\ue000"


def labels_as_words(text: str, references: DraftReferences) -> str:
    """*text* with each live label made one word in the legacy placeholder encoding.

    Only the compatibility path for callers that still split a pre-span
    argument string on whitespace uses this encoding; user draft text goes
    through positional reference spans instead. Offsets are kept, and
    :func:`labels_from_words` turns the placeholders back.
    """
    pieces: list[str] = []
    cursor = 0
    for label in iter_reference_labels(text, references):
        pieces.append(text[cursor : label.start])
        pieces.append(text[label.start : label.end].replace(" ", _LABEL_SPACE))
        cursor = label.end
    pieces.append(text[cursor:])
    return "".join(pieces)


def labels_from_words(text: str) -> str:
    """Undo the legacy :func:`labels_as_words` placeholder encoding for every label-word *text* holds."""
    return text.replace(_LABEL_SPACE, " ")


def expand_references(text: str, references: DraftReferences, *, offset: int = 0) -> str:
    """*text* as it leaves the composer: every live label replaced, in place, by what it sends.

    An image label becomes its ``@file`` mention, a pasted-text label the text
    it folded, a quote label its text as a Markdown block quote on lines of
    its own (:func:`quote_form`). Text without live labels comes back unchanged.
    """
    return expand_with_quote_spans(text, references, offset=offset)[0]


def expand_with_quote_spans(
    text: str, references: DraftReferences, *, offset: int = 0
) -> tuple[str, list[tuple[int, int]]]:
    """:func:`expand_references`, and the ``[start, end)`` of each quote in the result, its block quote markers included."""
    pieces: list[str] = []
    quotes: list[tuple[int, int]] = []
    length = 0
    last = 0
    for label in iter_reference_labels(text, references, offset=offset):
        entry = label.reference
        pieces.append(text[last : label.start])
        length += label.start - last
        replacement = reference_replacement(text, label)
        if entry.kind == "quote":
            quotes.append((length, length + len(replacement)))
        pieces.append(replacement)
        length += len(replacement)
        last = label.end
    pieces.append(text[last:])
    return "".join(pieces), quotes


def reference_replacement(text: str, label: ReferenceLabel) -> str:
    """The send form of one live *label*, shared by sending and opening the prompt editor."""
    entry = label.reference
    if entry.kind == "quote":
        return quote_form(text, label)
    if entry.kind == "image":
        return _set_apart(text, label, format_file_mention(entry.content))
    return entry.content


def image_labels_to_paths(text: str, references: DraftReferences) -> str:
    """*text* with its image labels replaced by their bare paths, every other label kept, for a model without vision."""
    labels = [label for label in iter_reference_labels(text, references) if label.reference.kind == "image"]
    return _replace_labels(text, labels, lambda entry: entry.content)


def image_label_path(text: str, label: ReferenceLabel) -> str:
    """The bare path an image *label* in *text* becomes, spaced like its send form."""
    return _set_apart(text, label, label.reference.content)


_ACTING_COMMAND = "!`"


def inert_quote(text: str) -> str:
    """*text* as a quote sends it: every ``@file`` mention and ``!`command``` in it escaped, so none acts."""
    escaped = re.sub("@", lambda match: r"\@" if is_mention_boundary(text, match.start()) else "@", text)
    return escaped.replace(_ACTING_COMMAND, "\\" + _ACTING_COMMAND)


def reference_separators(text: str, label: ReferenceLabel) -> tuple[str, str]:
    """Whitespace that sets *label* apart from adjoining text in its send form.

    A quote sits on lines of its own and ends with a blank line; an image is
    separated by spaces so its ``@file`` mention keeps its boundaries. Other
    label kinds expand in place.
    """
    kind = label.reference.kind
    if kind == "image":
        before = " " if label.start > 0 and not text[label.start - 1].isspace() else ""
        after = " " if label.end < len(text) and not text[label.end].isspace() else ""
        return before, after
    if kind == "quote":
        before = "\n" if label.start > 0 and text[label.start - 1] != "\n" else ""
        after = ""
        if label.end < len(text) and not text.startswith("\n\n", label.end):
            after = "\n" if text.startswith("\n", label.end) else "\n\n"
        return before, after
    return "", ""


def quote_form(text: str, label: ReferenceLabel) -> str:
    """What the quote *label* in *text* sends: its text, made inert (:func:`inert_quote`).

    It goes as a Markdown block quote, one line or several, set on lines of
    its own and ended by a blank line, so it shows as a quote in the message
    and the Markdown someone else wrote (a heading, a list, a code fence)
    stays inside it instead of reshaping the message around it.
    """
    body = inert_quote(label.reference.content).strip("\n")
    block = "\n".join(f"> {line}" if line else ">" for line in body.split("\n"))
    before, after = reference_separators(text, label)
    return f"{before}{block}{after}"


def _set_apart(text: str, label: ReferenceLabel, replacement: str) -> str:
    """*replacement* for an image *label*, spaced so a mention opens after whitespace and runs to whitespace."""
    before, after = reference_separators(text, label)
    return f"{before}{replacement}{after}"


def _replace_labels(text: str, labels: list[ReferenceLabel], form: Callable[[DraftReference], str]) -> str:
    """*text* with each of *labels* replaced by ``form(entry)``."""
    pieces: list[str] = []
    last = 0
    for label in labels:
        entry = label.reference
        replacement = form(entry)
        if entry.kind == "image":
            replacement = _set_apart(text, label, replacement)
        pieces.append(text[last : label.start])
        pieces.append(replacement)
        last = label.end
    pieces.append(text[last:])
    return "".join(pieces)


__all__ = [
    "EMPTY_REFERENCES",
    "PASTE_FOLD_MIN_CHARS",
    "DraftReference",
    "DraftReferences",
    "LabelMaker",
    "ReferenceKind",
    "ReferenceLabel",
    "english_label",
    "expand_references",
    "expand_with_quote_spans",
    "image_label_path",
    "image_labels_to_paths",
    "inert_quote",
    "iter_reference_labels",
    "labels_as_words",
    "labels_from_words",
    "paste_folds",
    "quote_form",
    "reference_replacement",
    "reference_separators",
    "unit_boundary",
    "unit_replacement",
    "unit_safe_range",
]
