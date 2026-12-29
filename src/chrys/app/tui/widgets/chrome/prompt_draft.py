# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The chat draft as one value, and what it belongs to when a prompt shortcut expanded into it.

Everything that edits a draft (the input box, the message editor) holds and
hands back a whole :class:`ChatDraft`; the prompt-shortcut card reads the
owner from it: one draft, one owner.
"""

from __future__ import annotations

import re
from collections.abc import Sequence
from dataclasses import dataclass
from typing import TYPE_CHECKING

from chrys.foundation.text.draft_references import (
    EMPTY_REFERENCES,
    DraftReferences,
    ReferenceLabel,
    expand_references,
    iter_reference_labels,
    reference_replacement,
)
from chrys.foundation.text.slash import parse_slash_draft

if TYPE_CHECKING:
    from chrys.foundation.models.plugins import ManagedComponentPin
    from chrys.foundation.text.slash import SlashDraft


_NON_LF_LINE_BREAKS = re.compile(r"[\r\x0b\x0c\x1c-\x1e\x85\u2028\u2029]")


def written_text(text: str, newline: str = "\n") -> str:
    """Replacement *text* as Textual's document stores it, normalized to its newline."""
    if not text:
        return ""
    if newline == "\n" and not _NON_LF_LINE_BREAKS.search(text):
        return text
    lines = text.splitlines()
    if text.endswith(("\r\n", "\n", "\r")):
        lines.append("")
    return newline.join(lines)


@dataclass(frozen=True, slots=True)
class ShortcutIntent:
    """What an expanded prompt shortcut declares for its draft, kept whatever the session uses now.

    Keeping the declaration, showing it and switching for it are separate: the
    card shows only what differs from the session now, and a send compares
    again when it switches. A shortcut naming the agent already in use keeps
    that name, so a send that changes the agent meanwhile does not lose it.
    How many ``!`command``` placeholders the draft holds is read from its text.
    """

    name: str
    agent: str
    """The frontmatter ``agent``, as written; empty when it names none."""
    model: str
    """The frontmatter ``model``, as written; empty when it names none."""
    switch_dropped: bool = False
    """✕, or the user's own agent or model pick: the session keeps its agent and model."""
    path: str = ""
    """The shortcut file the draft was expanded from (``PromptShortcut.path``): the engine checks it still loads it."""
    plugin_pin: ManagedComponentPin | None = None
    typed_text: str = ""


type PromptField = tuple[int, int]
"""``[start, end)`` code-point span of an unfilled prompt-shortcut placeholder in the draft."""


@dataclass(frozen=True, slots=True)
class CommandSource:
    """One normalized reading of a draft as a possible command or slash name.

    ``text`` starts after any leading whitespace of the draft, so a normal
    draft keeps its trailing whitespace in ``slash`` (``/name `` is not a bare
    token). ``slash`` is parsed from it with every blank run folded, so its
    argument starts are offsets into ``text``. ``source_start`` maps ``text``
    back to :attr:`ChatDraft.text`, or is ``None`` when the reading comes from
    a folded paste. In that case ``materialized`` holds the new coordinates
    of any live labels among the arguments.
    """

    text: str
    source_start: int | None
    slash: SlashDraft | None
    materialized: ChatDraft | None = None


def shift_prompt_fields(fields: Sequence[PromptField], start: int, end: int, inserted: int) -> tuple[PromptField, ...]:
    """Return *fields* after ``[start, end)`` is replaced by *inserted* characters.

    The draft editor expands an edit that touches a field to take it whole;
    the replaced field stops being a field. Text inserted exactly at a field's
    edge leaves the field as it was, moving it when the text lands before it.
    """
    delta = inserted - (end - start)
    kept: list[PromptField] = []
    for field_start, field_end in fields:
        if end <= field_start:
            kept.append((field_start + delta, field_end + delta))
        elif start >= field_end:
            kept.append((field_start, field_end))
    return tuple(kept)


@dataclass(frozen=True, slots=True)
class ChatDraft:
    """The chat draft as one value: its text, unfilled prompt fields, shortcut owner and label references.

    Whatever moves a draft as a whole (history, the editor, a send that
    gives it back) moves all of it together, so a draft comes back the way
    it left. An edit that empties the text ends the fields and owner; the
    references last until the draft itself is over, so undo and redo still
    find what a label stands for. A draft that leaves the composer is one
    undo step that brings all of it back (``DraftTextArea.leave_draft``).
    """

    text: str
    fields: tuple[PromptField, ...] = ()
    owner: ShortcutIntent | None = None
    references: DraftReferences = EMPTY_REFERENCES

    def __post_init__(self) -> None:
        references = self.references
        if references and references.bound is not None:
            labels = tuple(iter_reference_labels(self.text, references))
            if len(labels) != len(references.bound):
                object.__setattr__(self, "references", references.at(labels))

    @property
    def is_managed_shortcut(self) -> bool:
        return self.owner is not None and self.owner.plugin_pin is not None

    def same_identity(self, other: ChatDraft) -> bool:
        """Whether *other* equals this draft and carries the same reference identities."""
        return self == other and self.references.same_identity(other.references)

    def sent_text(self) -> str:
        """The text this draft sends: stripped, its labels expanded (``expand_references``)."""
        return expand_references(self.text.strip(), self.references, offset=len(self.text) - len(self.text.lstrip()))

    def command_source(self) -> CommandSource:
        """The command text a submit reads, its start in this draft, and its parsed slash reading.

        A draft that starts with ``/`` is read as written, so a label among a
        shortcut's arguments stays one argument; the source start is its left
        trim in :attr:`text`. One that starts with a label is read as it sends:
        a long paste folds by its size, so a command it holds is the command
        that goes out. Separate arguments stay whole as labels, including
        quotes the shortcut must check against its shell commands.
        A managed expansion is always message text.
        """
        if self.is_managed_shortcut:
            return CommandSource("", None, None)
        source_start = len(self.text) - len(self.text.lstrip())
        text = self.text[source_start:]
        stripped = text.strip()
        if parse_slash_draft(stripped) is not None or not self.references or not stripped.startswith("["):
            return CommandSource(text, source_start, parse_slash_draft(text))
        labels = iter_reference_labels(stripped, self.references, offset=source_start)
        if labels and labels[0].start == 0 and labels[0].reference.kind == "paste":
            for index, label in enumerate(labels[1:], start=1):
                # Adjacent pastes form one command. After a typed separator,
                # keep the next block whole so its contents cannot fill other fields.
                quote = label.reference.kind == "quote"
                if not quote and not stripped[label.start - 1].isspace():
                    continue
                prefix = expand_references(stripped[: label.start], self.references, offset=source_start).lstrip()
                if quote and prefix and not prefix.endswith("\n"):
                    prefix += "\n"
                sent = prefix + stripped[label.start :]
                shift = len(prefix) - label.start
                spans = tuple(
                    ReferenceLabel(item.reference, item.start + shift, item.end + shift) for item in labels[index:]
                )
                materialized = ChatDraft(sent, references=self.references.at(spans))
                return CommandSource(sent, None, parse_slash_draft(sent), materialized)
        sent = self.sent_text().strip()
        return CommandSource(sent, None, parse_slash_draft(sent))

    def command_text(self) -> str:
        """The text a submit reads a ``/command`` from: the one rule for routing and the send button."""
        return self.command_source().text.strip()


@dataclass(frozen=True, slots=True)
class ExpandedReference:
    """One label's original and expanded ``[start, end)`` positions, including spacing it sends."""

    original_start: int
    original_end: int
    start: int
    end: int


@dataclass(frozen=True, slots=True)
class ExpandedDraft:
    """The editor's label-free draft, cursor and the map back to the untouched input draft."""

    draft: ChatDraft
    cursor: int
    references: tuple[ExpandedReference, ...]

    @property
    def text(self) -> str:
        return self.draft.text

    def original_position(self, position: int) -> int:
        """Map an editor position back; positions strictly inside an expansion rest after its original label."""
        delta = 0
        for reference in self.references:
            if position <= reference.start:
                break
            if position < reference.end:
                return reference.original_end
            delta = reference.end - reference.original_end
        return position - delta


def _expanded_position(position: int, references: Sequence[ExpandedReference]) -> int:
    delta = 0
    for reference in references:
        if position <= reference.original_start:
            break
        if position < reference.original_end:
            return reference.end
        delta = reference.end - reference.original_end
    return position + delta


def expand_draft(draft: ChatDraft, position: int) -> ExpandedDraft:
    """Open the whole send text without stripping it, keeping fields, owner and cursor in place.

    Sending and this view use the same per-label replacement. Only the editor
    loses its references; the original draft stays intact until a changed
    editor result replaces it.
    """
    pieces: list[str] = []
    references: list[ExpandedReference] = []
    last = length = 0
    for label in iter_reference_labels(draft.text, draft.references):
        pieces.append(draft.text[last : label.start])
        length += label.start - last
        replacement = reference_replacement(draft.text, label)
        pieces.append(replacement)
        references.append(ExpandedReference(label.start, label.end, length, length + len(replacement)))
        length += len(replacement)
        last = label.end
    pieces.append(draft.text[last:])
    fields = tuple(
        (_expanded_position(start, references), _expanded_position(end, references)) for start, end in draft.fields
    )
    return ExpandedDraft(
        ChatDraft("".join(pieces), fields=fields, owner=draft.owner),
        _expanded_position(position, references),
        tuple(references),
    )


__all__ = [
    "ChatDraft",
    "CommandSource",
    "ExpandedDraft",
    "ExpandedReference",
    "PromptField",
    "ShortcutIntent",
    "expand_draft",
    "shift_prompt_fields",
]
