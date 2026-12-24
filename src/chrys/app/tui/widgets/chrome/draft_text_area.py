# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Editing a chat draft: the rules the input box and the message editor share.

A draft is text plus what lives in it (:class:`ChatDraft`): the labels'
references, the unfilled prompt fields and the prompt shortcut it belongs to.
:class:`DraftTextArea` is the one implementation of how the input box and
the expanded message editor edit their whole units:

- labels and prompt fields are whole units (:func:`unit_boundary` for every
  cursor move, :func:`unit_safe_range` for every edit); clicking a label opens
  it, and clicking inside a prompt field selects it while text can be typed,
  or rests on its start otherwise;
- prompt fields shift with edits, undo and redo; an edit that covers a field
  ends it, unless the entire replacement writes back exactly the same text;
  writers leave unchanged units outside their ranges; undo restores fields removed
  whole by an edit, unless the draft was empty when the batch was undone;
  an edit after an undo starts a batch of its own;
- an edit that empties the draft ends its fields and owner;
- a draft that leaves (sent, or taken in by a running turn) is one undo
  step that brings it back whole, labels live (:meth:`leave_draft`);
  otherwise a reference table that is replaced rather than grown drops the
  undo steps that would bring back labels with nothing behind them;
- the input box folds long pastes and registers image labels; the expanded
  editor keeps pasted text and inserts images in their sending form.

It is a mixin for a ``TextArea`` host listed before the host class, which
declares :data:`DRAFT_COMPONENT_CLASSES` and :func:`draft_text_area_css`
itself (Textual reads both only from widget classes).
"""

from __future__ import annotations

import re
import weakref
from bisect import bisect_right
from collections.abc import Callable, Generator, Sequence
from contextlib import contextmanager
from dataclasses import dataclass, field, fields, replace
from itertools import accumulate
from pathlib import Path
from typing import TYPE_CHECKING, ClassVar

from rich.text import Text
from textual import events
from textual.message import Message
from textual.widgets.text_area import Document, Edit, EditResult, Location, Selection, TextAreaTheme

from chrys.app.tui.clipboard import (
    OSC52_COPY_MAX_BYTES,
    clipboard_safe_text,
    native_clipboard_write_pending,
    uses_host_clipboard,
    uses_ssh_terminal,
)
from chrys.app.tui.i18n import render_str, widget_localizer
from chrys.app.tui.util.diff_comments import CommentProbe, CommentReplacement
from chrys.app.tui.widgets.chrome.image_paste import pasted_image_paths, save_clipboard_image_to_file
from chrys.app.tui.widgets.chrome.prompt_draft import ChatDraft, PromptField, ShortcutIntent, shift_prompt_fields
from chrys.app.tui.widgets.editor import MESSAGE_EDITOR_MAX_CHARACTERS
from chrys.foundation.i18n import MessageRef, msg
from chrys.foundation.platform import safe_getcwd
from chrys.foundation.text.draft_references import (
    EMPTY_REFERENCES,
    DraftReference,
    DraftReferences,
    ReferenceKind,
    ReferenceLabel,
    bracketed_label_spellings,
    iter_reference_labels,
    paste_folds,
    quote_form,
    reference_separators,
    unit_boundary,
    unit_replacement,
    unit_safe_range,
)
from chrys.foundation.text.lines import normalize_line_endings
from chrys.foundation.text.mentions import format_file_mention
from chrys.foundation.text.tokenizer import TOKEN_UNITS_PER_TOKEN, MixedLanguageTokenizer

if TYPE_CHECKING:
    from chrys.app.tui.widgets import EnhancedTextArea

    _DraftTextAreaBase = EnhancedTextArea
else:
    _DraftTextAreaBase = object

# A label's words follow the composer's language, inside the brackets this
# module adds; it keeps the text it was written with (``DraftReference.label``).
# The English text is ``english_label``'s.
_LABEL_IMAGE = msg("tui.draft.label.image", fallback="Image #{number}")
_LABEL_QUOTE = msg("tui.draft.label.quote", fallback="Quote #{number}")
_LABEL_PASTE = msg("tui.draft.label.paste", fallback="Pasted text #{number}")
_LABEL_PASTE_LINES = msg("tui.draft.label.paste_lines", fallback="Pasted text #{number} +{lines} lines")
_COPY_CHARACTER_LIMIT = msg(
    "tui.draft.copy_character_limit",
    fallback=(
        "Nothing was copied or cut because expanding the selected tags exceeds {editor_limit} characters. "
        "Select smaller sections instead."
    ),
)
_CUT_TOKEN_LIMIT = msg(
    "tui.draft.cut_token_limit",
    fallback=(
        "Nothing was cut because expanding the selected tags exceeds the {limit}-token paste limit. "
        "Cut smaller sections instead."
    ),
)
_COPY_TERMINAL_LIMIT = msg(
    "tui.draft.copy_terminal_limit",
    fallback=(
        "Nothing was copied or cut because expanding the selected tags exceeds the 64 KiB terminal "
        "clipboard limit. Select smaller sections instead."
    ),
)
_SSH_COPY_UNCONFIRMED = msg(
    "tui.draft.ssh_copy_unconfirmed",
    fallback=("Saved expanded text to the in-app clipboard. System clipboard updates over SSH cannot be confirmed."),
)
QUOTE_TRUNCATED_TITLE = msg("tui.draft.title.quote_truncated", fallback="Quote truncated")
QUOTE_TRUNCATED = msg(
    "tui.draft.quote_truncated",
    fallback="Quote truncated: {original_tokens} tokens exceeds the {limit}-token limit.",
)

DRAFT_COMPONENT_CLASSES = frozenset({"draft--reference", "draft--prompt-field"})
"""The component classes a :class:`DraftTextArea` host declares."""

_NON_LF_LINE_BREAKS = re.compile(r"[\r\x0b\x0c\x1c-\x1e\x85\u2028\u2029]")


def draft_text_area_css(host: str) -> str:
    """The ``DEFAULT_CSS`` rules a :class:`DraftTextArea` host declares, scoped to *host*."""
    return f"""
    {host} > .draft--prompt-field {{
        background: $accent 30%;
    }}
    {host} > .draft--reference {{
        color: $accent;
        text-style: bold underline;
    }}
    """


def _nowhere() -> object:
    return None


@dataclass
class _DraftTheme(TextAreaTheme):
    """A theme whose cursor line paints only its background.

    Textual paints the cursor line over each line ``get_line`` returns, with
    the component's whole style (``TextAreaTheme.apply_css`` reads it
    non-partial, so it carries the text color): a label on the cursor's line
    would lose its color. The background still loses to the cursor line, so
    prompt fields turn the line highlight off instead
    (``_repaint_prompt_fields``).
    """

    @classmethod
    def of(cls, theme: TextAreaTheme) -> _DraftTheme:
        return cls(**{item.name: getattr(theme, item.name) for item in fields(theme) if item.init})

    def apply_css(self, text_area) -> None:
        super().apply_css(text_area)
        if self.cursor_line_style is not None:
            self.cursor_line_style = self.cursor_line_style.background_style


@dataclass
class _DraftLeft(Edit):
    """The edit that empties the composer as its draft leaves it (:meth:`DraftTextArea.leave_draft`).

    Undoing it brings *draft* back whole: its labels live, its fields and its
    owner. Only native owners are dropped on a change of *place*. *table_after*
    is the table the composer holds once it is empty again: the empty one the
    draft left, or the next draft's, which an undo across this step keeps for
    the redo that comes back to it.
    """

    draft: ChatDraft = field(kw_only=True)
    place: object = field(kw_only=True)
    table_after: DraftReferences = field(default=EMPTY_REFERENCES, kw_only=True)


@dataclass(frozen=True, slots=True)
class _DraftEndpoint:
    """What one endpoint of a whole-draft step holds besides its text.

    Empty endpoints carry no live label positions, fields or owner, while the
    reference table may keep dormant entries an earlier undo still needs.
    """

    references: DraftReferences = EMPTY_REFERENCES
    fields: tuple[PromptField, ...] = ()
    managed: ShortcutIntent | None = None


@dataclass
class _DraftReplaced(Edit):
    """A single replacement with the normalized endpoints on either side of it.

    The ``after`` endpoint's references are refreshed from the live table on
    undo, so a later edit undone first keeps the labels its own redo will
    need. Managed provenance is recorded per nonempty endpoint; ordinary
    owners follow the existing rules instead of being restored from a snapshot.
    """

    before_endpoint: _DraftEndpoint = field(kw_only=True)
    after_endpoint: _DraftEndpoint = field(kw_only=True)


@dataclass(slots=True, weakref_slot=True)
class _DraftWriteTables:
    """The normalized endpoints of one edit in a whole-draft write.

    ``after_endpoint``'s references are refreshed from the live table on undo,
    so a later edit undone first keeps the labels its own redo will need.
    Fields stay as recorded: an empty tuple says the side had no fields, while
    no record at all says the edit was not a whole-draft write. ``operation``
    links the two edits of a nonempty-to-nonempty rewrite through weak
    references so a user's switch or owner decision on one endpoint is not
    undone on another without keeping an evicted edit's endpoints alive
    through its sibling.
    """

    before_endpoint: _DraftEndpoint
    after_endpoint: _DraftEndpoint
    operation: list[weakref.ReferenceType[_DraftWriteTables]] | None = None


_EMPTY_ENDPOINT = _DraftEndpoint()


@dataclass(frozen=True, slots=True)
class _PreparedCopy:
    """One copy request before the clipboard write: its output, or why the whole request was refused."""

    output: str
    notice: str | None = None
    max_terminal_bytes: int | None = None
    success_notice: str | None = None


def _left_draft(edits: Sequence[Edit]) -> _DraftLeft | None:
    # ``leave_draft`` checkpoints before and after its edit, so it is a batch of its own.
    if len(edits) == 1 and isinstance(edits[0], _DraftLeft):
        return edits[0]
    return None


def _fields_after_edit(
    fields: Sequence[PromptField], start: int, replaced: str, text: str
) -> tuple[tuple[PromptField, ...], tuple[PromptField, ...]]:
    """The fields after *replaced* at *start* becomes *text*, and those it removed, relative to *start*.

    Both strings are in document storage form. Only an entirely identical
    replacement leaves the fields alone; writers exclude unchanged units.
    """
    if replaced == text:
        return tuple(fields), ()
    end = start + len(replaced)
    removed = tuple((low - start, high - start) for low, high in fields if start <= low < high <= end)
    return shift_prompt_fields(fields, start, end, len(text)), removed


def _bind_spans_to_entries(
    spans: Sequence[ReferenceLabel], entries: Sequence[DraftReference]
) -> tuple[ReferenceLabel, ...]:
    """Bind *spans* to the entries of the same logical identity and label; drop the rest."""
    current = {entry.identity: entry for entry in entries}
    bound: list[ReferenceLabel] = []
    for span in spans:
        entry = current.get(span.reference.identity)
        if entry is None or entry.label != span.reference.label:
            continue
        bound.append(span if span.reference is entry else replace(span, reference=entry))
    return tuple(bound)


class DraftTextArea(_DraftTextAreaBase):
    """The draft-editing rules of a ``TextArea`` host (module docstring)."""

    FOLD_PASTES: ClassVar[bool] = True

    def __init__(self, *args, **kwargs) -> None:
        # Before the host's init: it sets the selection and may load text, which read these.
        self._references: DraftReferences = EMPTY_REFERENCES
        self._prompt_fields: tuple[PromptField, ...] = ()
        self._draft_owner: ShortcutIntent | None = None
        # Set while a whole draft is written: its own clearing must not end the owner it brings.
        self._writing_draft: ChatDraft | None = None
        self._pending_write_tables: _DraftWriteTables | None = None
        self._user_cursor_placed = False
        self._cursor_intent_epoch = 0
        self._prompt_field_columns_of: tuple[PromptField, ...] | None = None
        self._prompt_field_columns_cache: dict[int, list[tuple[int, int]]] = {}
        self._line_anchor: tuple[int, int] | None = None
        self._fixed_line_anchor: tuple[int, int] | None = None
        self._line_start_row: int | None = None
        self._field_mouse_down: Location | None = None
        self._field_mouse_moved = False
        # Session restore/workspace updates replace this before normal use; this covers early paste during startup.
        self._paste_cwd: str = safe_getcwd()
        self._clipboard_image_dir: Path | None = None
        self._pending_insert: tuple[tuple[DraftReference, int], ...] | None = None
        self.draft_place: Callable[[], object] = _nowhere
        """The session and folder in which a native shortcut owner can be restored."""
        super().__init__(*args, **kwargs)
        # A snapshot of the initial setting: prompt fields turn the line highlight
        # off while they show and restore this value, not one set later.
        self._highlights_cursor_line = self.highlight_cursor_line

    @contextmanager
    def programmatic_cursor(self) -> Generator[None]:
        """Exclude internal cursor changes from the user gesture currently being dispatched."""
        # The epoch survives the context: even a whole write back to identical text
        # must not turn the surrounding key/click into an intentional cursor move.
        self._cursor_intent_epoch += 1
        yield

    def _forget_cursor_placement(self) -> None:
        self._user_cursor_placed = False
        self._cursor_intent_epoch += 1

    async def on_event(self, event: events.Event) -> None:
        """Recognise cursor-only user gestures across all key and mouse handlers."""
        if not isinstance(event, (events.Key, events.MouseDown, events.MouseMove, events.MouseUp, events.Click)):
            await super().on_event(event)
            return
        text, selection, epoch = self.text, self.selection, self._cursor_intent_epoch
        if isinstance(event, (events.MouseDown, events.Click)):
            location = self.get_target_document_location(event)
            index = self.document.get_index_from_location(location)
            if any(label.start <= index < label.end for label in iter_reference_labels(text, self._references)):
                with self.programmatic_cursor():
                    await super().on_event(event)
                return
        await super().on_event(event)
        if epoch == self._cursor_intent_epoch and self.text == text and self.selection != selection:
            self._user_cursor_placed = True

    class ReferenceClicked(Message):
        """Posted when a live draft label is clicked: *reference* is what it stands for."""

        def __init__(self, reference: DraftReference, start: int) -> None:
            self.reference = reference
            self.start = start
            super().__init__()

    class DraftOwnerChanged(Message):
        """Posted when the prompt shortcut the draft belongs to changes (``ChatDraft.owner``)."""

        def __init__(self, owner: ShortcutIntent | None) -> None:
            self.owner = owner
            super().__init__()

    def _set_theme(self, theme: str) -> None:
        # Textual 8.2.7 ``TextArea._set_theme`` copies the named theme into ``_theme``.
        super()._set_theme(theme)
        if self._theme is not None:
            self._theme = _DraftTheme.of(self._theme)

    @property
    def prompt_fields(self) -> tuple[PromptField, ...]:
        """Unfilled placeholders left by the last prompt-shortcut expansion."""
        return self._prompt_fields

    def set_prompt_fields(self, fields: Sequence[PromptField], *, select: bool = True) -> None:
        """Highlight valid single-line *fields* and, with *select*, select the first one."""
        text = self.text
        self._prompt_fields = tuple(
            sorted(
                (start, end)
                for start, end in fields
                if 0 <= start < end <= len(text) and "\n" not in text[start:end] and "\r" not in text[start:end]
            )
        )
        self.selection = self.selection
        self._repaint_prompt_fields()
        if select and self._prompt_fields:
            self._select_prompt_field(self._prompt_fields[0])

    @property
    def draft_owner(self) -> ShortcutIntent | None:
        """The prompt shortcut this draft belongs to, if a shortcut expanded into it."""
        return self._draft_owner

    def set_draft_owner(self, owner: ShortcutIntent | None) -> None:
        """Make *owner* the draft's, keeping its text and fields; posts the change."""
        if owner == self._draft_owner:
            return
        self._draft_owner = owner
        self.post_message(self.DraftOwnerChanged(owner))

    def chat_draft(self) -> ChatDraft:
        """The draft now: text, unfilled fields, owner and label references."""
        return ChatDraft(self.text, self._prompt_fields, self._draft_owner, self._references)

    def _references_for_draft(self, references: DraftReferences, text: str) -> DraftReferences:
        """Choose the table rule when a whole draft enters the composer.

        Every frontend binds the copies it actually has in *text*, keeping an
        explicit positional table (including an empty one).
        """
        if not references or not text:
            return EMPTY_REFERENCES
        if references.bound is None:
            return references.at(tuple(iter_reference_labels(text, references)))
        return references

    def write_draft(self, draft: ChatDraft, *, select_field: bool = False) -> None:
        """Replace the whole draft with *draft* as a normal reset; the cursor ends at its end.

        With *select_field* the first field is selected instead. A normal
        reset keeps its existing rule for dropping undo steps whose labels the
        installed table no longer supports.
        """
        self._write_draft(draft, select_field=select_field, preserve_history=False)

    def rewrite_draft(self, draft: ChatDraft, *, select_field: bool = False) -> None:
        """Replace the whole draft as a reversible user edit, keeping both sides on the undo stack.

        This is the one entry for prompt history, Ctrl+R selection and shortcut
        expansion: an actual edit keeps the steps that bring the old draft back,
        while two empty drafts change nothing and keep any dormant table.
        """
        self._write_draft(draft, select_field=select_field, preserve_history=True)

    @staticmethod
    def _managed_owner(owner: ShortcutIntent | None) -> ShortcutIntent | None:
        return owner if owner is not None and owner.plugin_pin is not None else None

    @staticmethod
    def _same_managed_shortcut(first: ShortcutIntent, second: ShortcutIntent) -> bool:
        return first.name == second.name and first.path == second.path and first.plugin_pin == second.plugin_pin

    def _current_endpoint(self) -> _DraftEndpoint:
        """The actual state of this end of a whole-draft edit, before the document changes."""
        references = self._references
        if not self.text:
            # An empty endpoint has no live positions, fields or owner; its
            # dormant entries stay for whatever undo step still needs them.
            if references.bound:
                references = references.at(())
            return _DraftEndpoint(references)
        return _DraftEndpoint(references, self._prompt_fields, self._managed_owner(self._draft_owner))

    def _reconciled_endpoint(
        self,
        endpoint: _DraftEndpoint,
        *,
        expected: ShortcutIntent | None,
        live: ShortcutIntent | None,
    ) -> _DraftEndpoint:
        """Apply a live owner's legal decision to a recorded managed endpoint."""
        managed = endpoint.managed
        if managed is None:
            return endpoint
        if expected is not None and live is None and self._same_managed_shortcut(expected, managed):
            return replace(endpoint, managed=None)
        if (
            live is not None
            and live.switch_dropped
            and not managed.switch_dropped
            and self._same_managed_shortcut(live, managed)
        ):
            return replace(endpoint, managed=replace(managed, switch_dropped=True))
        return endpoint

    def _install_endpoint(self, endpoint: _DraftEndpoint) -> None:
        """Apply one recorded endpoint after its text is back in the document."""
        if not self.text:
            references = endpoint.references
            if references.bound:
                references = references.at(())
            self._adopt_references(references)
            self.set_prompt_fields((), select=False)
            self.set_draft_owner(None)
            return
        self._adopt_references(endpoint.references)
        self.set_prompt_fields(endpoint.fields, select=False)
        owner = endpoint.managed
        live = self._managed_owner(self._draft_owner)
        if owner is not None:
            if (
                live is not None
                and live.switch_dropped
                and not owner.switch_dropped
                and self._same_managed_shortcut(live, owner)
            ):
                owner = replace(owner, switch_dropped=True)
            self.set_draft_owner(owner)
        elif live is not None:
            self.set_draft_owner(None)

    def _write_draft(self, draft: ChatDraft, *, select_field: bool, preserve_history: bool) -> None:
        """Write a whole draft; *preserve_history* is fixed by the named entry that called us."""
        if preserve_history and not self.text and not draft.text:
            # No carrier step means no table to restore it through: keep the
            # dormant entries that the previous undo step depends on.
            return
        self._forget_cursor_placement()
        source = self._current_endpoint()
        had_text = bool(self.text)
        references = self._references_for_draft(draft.references, draft.text)
        writing = replace(draft, references=references) if draft.text else draft
        self._writing_draft = writing
        clear_record: _DraftWriteTables | None = None
        insert_record: _DraftWriteTables | None = None
        operation: list[weakref.ReferenceType[_DraftWriteTables]] = []
        try:
            self._drop_prompt_fields()
            self.history.checkpoint()
            clear_record = _DraftWriteTables(source, _EMPTY_ENDPOINT)
            linked = had_text and bool(draft.text)
            if linked:
                operation.append(weakref.ref(clear_record))
                clear_record.operation = operation
            self._pending_write_tables = clear_record
            self.clear()
            if draft.text:
                before_insert = source if not had_text else _EMPTY_ENDPOINT
                insert_record = _DraftWriteTables(before_insert, _EMPTY_ENDPOINT)
                if linked:
                    operation.append(weakref.ref(insert_record))
                    insert_record.operation = operation
                self._pending_write_tables = insert_record
                self.insert(draft.text)
        finally:
            self._pending_write_tables = None
            self._writing_draft = None
        target_references = references if draft.text else EMPTY_REFERENCES
        if preserve_history:
            self._adopt_references(target_references)
        else:
            self._set_references(target_references)
        self.set_prompt_fields(draft.fields if draft.text else (), select=select_field)
        self.set_draft_owner(draft.owner if draft.text else None)
        if insert_record is not None:
            insert_record.after_endpoint = self._current_endpoint()
        self.history.checkpoint()

    def _sync_owner(self, edit: Edit | None) -> None:
        """Keep managed provenance on ordinary edits that cross an empty draft."""
        if self.document.end != (0, 0):
            if (owner := getattr(edit, "_managed_owner", None)) is not None:
                self.set_draft_owner(owner)
            return
        write_record = edit.__dict__.get("_draft_write_tables") if edit is not None else None
        explicit_step = isinstance(edit, _DraftLeft | _DraftReplaced) or isinstance(write_record, _DraftWriteTables)
        # A sent draft already holds its own metadata. Whole writes record
        # their own endpoints instead of capturing an implicit owner on a
        # crossing edit that an undo or redo will replay separately.
        if (
            edit is not None
            and not explicit_step
            and self._draft_owner is not None
            and self._draft_owner.plugin_pin is not None
        ):
            edit.__dict__["_managed_owner"] = self._draft_owner
            self.history.checkpoint()
        if not self._writing_draft:
            self._forget_cursor_placement()
            self._drop_prompt_fields()
            self.set_draft_owner(None)

    def replace_draft(self, draft: ChatDraft) -> None:
        """Apply an editor result as one undo step, leaving ordinary ownership to its rules.

        The step owns both normalized endpoints, so switching their tables
        cannot discard history and an empty side never carries an owner,
        field or live label position.
        """
        if not self.text and not draft.text:
            return
        self._forget_cursor_placement()
        before = self._current_endpoint()
        self._drop_prompt_fields()
        references = self._references_for_draft(draft.references, draft.text)
        self._references = references if draft.text else EMPTY_REFERENCES
        self.history.checkpoint()
        replacement = _DraftReplaced(
            draft.text,
            (0, 0),
            self.document.end,
            maintain_selection_offset=False,
            before_endpoint=before,
            after_endpoint=_EMPTY_ENDPOINT,
        )
        self.edit(replacement)
        self._adopt_references(self._references)
        self.set_prompt_fields(draft.fields if self.text else (), select=False)
        self.set_draft_owner(draft.owner if self.text else None)
        replacement.after_endpoint = self._current_endpoint()
        self.history.checkpoint()

    def edit_paste(self, entry: DraftReference, content: str, *, start: int) -> None:
        """Save edited *content* for the paste *entry* as one undo step.

        The result is what pasting *content* now would give: still long, the
        same numbered label (its line count updated); short, the text itself;
        empty, nothing. Every place the label appears changes alike, and the
        cursor ends after the one at *start* (else the first). Unchanged
        content, or a draft that no longer shows the label, changes nothing.
        """
        draft = self.chat_draft()
        same = [label for label in iter_reference_labels(draft.text, draft.references) if label.reference is entry]
        if entry.kind != "paste" or not same:
            return
        if all(label.start != start for label in same):
            start = same[0].start
        content = normalize_line_endings(content)
        if content == entry.content:
            return
        references = draft.references
        replacement = content
        folded = bool(content and paste_folds(content, screen_rows=self.app.size.height))
        if folded:
            replacement = self._label("paste", str(entry.number), content)
            updated = replace(entry, content=content, label=replacement)
            references = references.with_replaced(updated)
            added = (ReferenceLabel(updated, 0, len(replacement)),)
        else:
            added = ()
        delta = len(replacement) - len(entry.label)
        output: list[str] = []
        fields = draft.fields
        if draft.references.bound is None:
            last = shift = 0
            for label in same:
                low, high = label.start + shift, label.end + shift
                output.extend((draft.text[last : label.start], replacement))
                last = label.end
                fields = shift_prompt_fields(fields, low, high, len(replacement))
                shift += delta
            text = "".join((*output, draft.text[last:]))
            earlier = sum(1 for label in same if label.start < start)
            cursor = start + earlier * delta + len(replacement)
            self.replace_draft(ChatDraft(text, fields, draft.owner, references))
            with self.programmatic_cursor():
                self.move_cursor(Document(text).get_location_from_index(cursor))
            return
        spans: list[ReferenceLabel] = []
        cursor = last = shift = 0
        for item in draft.references.bound or ():
            low, high = item.start + shift, item.end + shift
            if item.reference is not entry:
                spans.append(ReferenceLabel(item.reference, low, high))
                continue
            output.extend((draft.text[last : item.start], replacement))
            last = item.end
            spans.extend(ReferenceLabel(x.reference, low + x.start, low + x.end) for x in added)
            fields = shift_prompt_fields(fields, low, high, len(replacement))
            if item.start == start:
                cursor = low + len(replacement)
            shift += delta
        text = "".join((*output, draft.text[last:]))
        references = references.at(tuple(spans))
        self.replace_draft(ChatDraft(text, fields, draft.owner, references))
        with self.programmatic_cursor():
            self.move_cursor(Document(text).get_location_from_index(cursor))

    def _comment_label(self, entry: DraftReference) -> ReferenceLabel | None:
        """The one live occurrence of *entry* in the draft, if there is exactly one."""
        if not any(candidate is entry for candidate in self._references.entries):
            return None
        labels = [label for label in iter_reference_labels(self.text, self._references) if label.reference is entry]
        return labels[0] if len(labels) == 1 else None

    def _rejected_copy(self, message: MessageRef) -> _PreparedCopy:
        return _PreparedCopy("", render_str(widget_localizer(self), message))

    @staticmethod
    def _copy_parts(text: str, label: ReferenceLabel, cache: dict[object, str]) -> tuple[str, str, str]:
        """The separated pieces one live *label* becomes in the clipboard text.

        *text* is the sent context (the draft stripped at both ends) and
        *label* uses coordinates in it, so a label-only selection keeps the
        separators it sends. Repeated occurrences share the cached base text,
        so a huge label never duplicates its body before the size limits have
        been checked.
        """
        entry = label.reference
        base = cache.get(entry.identity)
        if base is None:
            if entry.kind == "paste":
                base = normalize_line_endings(entry.content)
            elif entry.kind == "image":
                base = normalize_line_endings(format_file_mention(entry.content))
            else:
                base = normalize_line_endings(quote_form("", ReferenceLabel(entry, 0, 0)))
            cache[entry.identity] = base
        before, after = reference_separators(text, label)
        return before, base, after

    def prepare_copy(self, text: str, *, cut: bool = False) -> _PreparedCopy:
        """Build the clipboard output without changing the draft or joining oversized text.

        Expand every active label in the selection once, in place, to what it
        sends: a paste's text, a quote's Markdown block, an image's ``@path``
        mention. An expanded selection is refused whole when it exceeds the
        full editor's character ceiling; a cut is also refused when it exceeds
        this widget's paste token limit. Only that expansion narrows the
        terminal OSC52 route to its byte cap; a selection without active labels
        copies verbatim.
        """
        if not text:
            return _PreparedCopy("")
        offset = self.document.get_index_from_location(min(self.selection))
        labels = iter_reference_labels(text, self._references, offset=offset)
        if not labels:
            return _PreparedCopy(clipboard_safe_text(normalize_line_endings(text)))
        editor_limit = MESSAGE_EDITOR_MAX_CHARACTERS
        limit = self._max_paste_tokens if cut else None
        cache: dict[object, str] = {}
        parts: list[str] = []
        chars = 0

        def add(piece: str) -> bool:
            nonlocal chars
            if not piece:
                return True
            chars += len(piece)
            if chars > editor_limit:
                return False
            parts.append(piece)
            return True

        # Separators follow ChatDraft.sent_text: the draft stripped at both ends
        # with labels at their coordinates there. Selected text still keeps its
        # own whitespace.
        sent_context = self.text.strip()
        leading = len(self.text) - len(self.text.lstrip())
        last = 0
        for label in labels:
            if not add(normalize_line_endings(text[last : label.start])):
                return self._rejected_copy(_COPY_CHARACTER_LIMIT.bind(editor_limit=f"{editor_limit:,}"))
            sent_label = ReferenceLabel(
                label.reference,
                offset + label.start - leading,
                offset + label.end - leading,
            )
            for piece in self._copy_parts(sent_context, sent_label, cache):
                if not add(piece):
                    return self._rejected_copy(_COPY_CHARACTER_LIMIT.bind(editor_limit=f"{editor_limit:,}"))
            last = label.end
        if not add(normalize_line_endings(text[last:])):
            return self._rejected_copy(_COPY_CHARACTER_LIMIT.bind(editor_limit=f"{editor_limit:,}"))

        if limit is not None:
            tokenizer = MixedLanguageTokenizer()
            units = 0
            units_by_piece: dict[int, int] = {}
            for piece in parts:
                key = id(piece)
                if key not in units_by_piece:
                    units_by_piece[key] = tokenizer.count_token_units(piece)
                units += units_by_piece[key]
                if units // TOKEN_UNITS_PER_TOKEN > limit:
                    return self._rejected_copy(_CUT_TOKEN_LIMIT.bind(limit=f"{limit:,}"))
        output = clipboard_safe_text("".join(parts))
        if uses_ssh_terminal():
            if len(output.encode("utf-8")) > OSC52_COPY_MAX_BYTES:
                return self._rejected_copy(_COPY_TERMINAL_LIMIT.bind())
            return _PreparedCopy(
                output,
                max_terminal_bytes=OSC52_COPY_MAX_BYTES,
                success_notice=render_str(widget_localizer(self), _SSH_COPY_UNCONFIRMED.bind()),
            )
        return _PreparedCopy(output, max_terminal_bytes=OSC52_COPY_MAX_BYTES)

    def _written_text(self, text: str) -> str:
        """Replacement *text* as Textual's document stores it, normalized to its newline."""
        if not text:
            return ""
        newline = self.document.newline
        if newline == "\n" and not _NON_LF_LINE_BREAKS.search(text):
            return text
        lines = text.splitlines()
        if text.endswith(("\r\n", "\n", "\r")):
            lines.append("")
        return newline.join(lines)

    def _label_change(self, edit: Edit, written: str) -> None:
        """Move and record the bound label spans for one ordinary *edit*."""
        pending_insert = self._pending_insert
        self._pending_insert = None
        writing = self._writing_draft
        if self._references.bound is None and (writing is None or writing.references.bound is None):
            return
        start = self._index_at(edit.top)
        end = self._index_at(edit.bottom)
        before = self._references.bound or ()
        if writing is not None:
            inserted = (writing.references.bound or ()) if written else ()
        elif pending_insert is not None:
            inserted = tuple(
                ReferenceLabel(entry, offset, offset + len(entry.label))
                for entry, offset in pending_insert
                if offset >= 0 and written[offset : offset + len(entry.label)] == entry.label
            )
        else:
            inserted = ()
        after = unit_replacement(before, start, end, len(written), inserted)
        if after is not before:
            removed = tuple(
                ReferenceLabel(item.reference, item.start - start, item.end - start)
                for item in before
                if start <= item.start and item.end <= end
            )
            edit.__dict__["_label_change"] = (start, end - start, len(written), removed, inserted)
            self._references = self._references.at(after)

    def probe_comment(self, entry: DraftReference) -> CommentProbe:
        """Presence follows the actual reference object; its recorded comment must follow the label exactly once."""
        references = self._references
        if not any(candidate is entry for candidate in references.entries):
            return "absent"
        labels = [label for label in iter_reference_labels(self.text, references) if label.reference is entry]
        if not labels:
            return "absent"
        if len(labels) != 1:
            return "changed"
        label = labels[0]
        comment = references.following_text(entry)
        if comment is None:
            return "changed"
        paragraph = entry.label + "\n" + (comment + "\n" if comment else "")
        if self.text[label.start : label.start + len(paragraph)] != paragraph:
            return "changed"
        return "original" if self.text.count(paragraph) == 1 else "changed"

    def comment(self, entry: DraftReference) -> str | None:
        """The comment last written after *entry*'s label, as undo and redo left it."""
        return self._references.following_text(entry)

    def replace_comment(self, entry: DraftReference, old: str, new: str) -> CommentReplacement:
        """Replace *old*, the recorded comment, by *new* in one undo step that records *new* in the table."""
        if self.read_only:
            return "unavailable"
        if self.comment(entry) != old or self.probe_comment(entry) != "original":
            return "changed"
        if old == new:
            return "success"
        draft = self.chat_draft()
        label = self._comment_label(entry)
        if label is None:
            return "changed"
        start = label.end + 1
        end = start + (len(old) + 1 if old else 0)
        replacement = new + "\n" if new else ""
        text = draft.text[:start] + replacement + draft.text[end:]
        fields = shift_prompt_fields(draft.fields, start, end, len(replacement))
        # The cursor stays where the user left it, so the next Diff quote still lands after the last one.
        cursor = self.document.get_index_from_location(self.cursor_location)
        if cursor >= end:
            cursor += len(replacement) - (end - start)
        elif cursor > start:
            cursor = start + len(replacement)
        # A local edit of one comment is not a new draft: a cursor the user placed stays theirs.
        placed = self._user_cursor_placed
        table = draft.references.with_following_text(entry, new)
        if table.bound is not None:
            spans = unit_replacement(table.bound, start, end, len(replacement), ())
            table = table.at(spans)
        self.replace_draft(ChatDraft(text, fields, draft.owner, table))
        with self.programmatic_cursor():
            self.move_cursor(Document(text).get_location_from_index(cursor))
        self._user_cursor_placed = placed
        return "success"

    def clear(self) -> EditResult:
        """Empty the composer and end what its labels stand for.

        The next draft numbers from 1 (``_set_references`` drops the undo
        steps that would bring the labels back). A draft that leaves goes
        through :meth:`leave_draft` instead, which keeps it for undo. A whole
        write sets its own table once its text is in.
        """
        self._forget_cursor_placement()
        result = super().clear()
        if not self._writing_draft:
            self._set_references(EMPTY_REFERENCES)
        return result

    def leave_draft(self) -> None:
        """Empty the composer because its draft left it (sent, or taken in by a running turn), as one undo step.

        Undoing that step brings the draft back whole (:class:`_DraftLeft`),
        whether or not it holds labels, as plain text always came back. The
        next draft starts over, numbering from 1; the step, not the composer,
        keeps the old table. Nothing leaves an empty composer.
        """
        self._forget_cursor_placement()
        if not self.text:
            return
        draft = self.chat_draft()
        # Set directly: the step holds the table, so no undo step loses what its labels stand for.
        self._references = EMPTY_REFERENCES
        self.history.checkpoint()
        self.edit(
            _DraftLeft(
                "",
                (0, 0),
                self.document.end,
                maintain_selection_offset=False,
                draft=draft,
                # Read only for a shortcut's draft, the one it matters to (as ``take_draft_for`` does).
                place=self.draft_place() if draft.owner is not None else None,
            )
        )
        self.history.checkpoint()

    def take_back(self, draft: ChatDraft, *, replaces: bool = False) -> bool:
        """Bring *draft* back by undoing the last draft's leaving, if that is the last step; else False.

        It must be the draft that left, unchanged. With *replaces*, *draft*
        is what that draft comes back as (a refused send hands it back, its
        owner perhaps dropped): the step takes it in place of what left, as
        long as the text is the same. Where it cannot be undone (its text
        was rewritten, or other steps came after), the undo steps end, so
        none brings back what the hand-back took away. Either way the
        leaving did not happen after all, so no redo repeats it (Textual
        8.2.7 ``EditHistory._redo_stack``), as a written draft leaves none.
        """
        if self.text:
            return False
        stack = self.history.undo_stack
        left = _left_draft(stack[-1]) if stack else None
        if left is not None and (left.draft == draft or (replaces and left.draft.text == draft.text)):
            left.draft = draft
            left.place = self.draft_place() if draft.owner is not None else None
            self.undo()
            self.history._redo_stack.clear()
            return True
        if replaces and any(_left_draft(batch) is not None for batch in stack):
            self.history.clear()
        return False

    def _drop_prompt_fields(self) -> None:
        if self._prompt_fields:
            self._prompt_fields = ()
            self._repaint_prompt_fields()

    def _repaint_prompt_fields(self) -> None:
        # The cursor line is styled over each line ``get_line`` returns, which
        # would hide a field on the cursor's line: leave it unstyled while
        # fields are shown.
        self.highlight_cursor_line = self._highlights_cursor_line and not self._prompt_fields
        # The rendered-line cache is keyed on text, cursor and theme, not on
        # these spans: drop it so the next paint restyles the lines.
        self._line_cache.clear()
        self.refresh()

    def _select_prompt_field(self, span: PromptField) -> None:
        self.history.checkpoint()
        document = self.document
        start, end = span
        self.selection = Selection(document.get_location_from_index(start), document.get_location_from_index(end))

    def select_next_prompt_field(self) -> bool:
        """Select the field after the current selection, wrapping around; False with none left."""
        fields = self._prompt_fields
        if not fields:
            return False
        document = self.document
        first, last = sorted(self.selection)
        start = document.get_index_from_location(first)
        end = document.get_index_from_location(last)
        if (start, end) in fields:
            following = fields[(fields.index((start, end)) + 1) % len(fields)]
        else:
            following = next((span for span in fields if span[0] >= start), fields[0])
        self._select_prompt_field(following)
        return True

    def edit(self, edit: Edit) -> EditResult:
        self._cursor_intent_epoch += 1
        if self._pending_write_tables is not None and not isinstance(edit, _DraftLeft | _DraftReplaced):
            edit.__dict__["_draft_write_tables"] = self._pending_write_tables
            self._pending_write_tables = None
        self._keep_units_whole(edit)
        tracks_offsets = bool(self._references or self._prompt_fields or self._writing_draft)
        written = self._written_text(edit.text) if tracks_offsets else edit.text
        if not isinstance(edit, _DraftLeft | _DraftReplaced) and (self._references or self._writing_draft):
            self._label_change(edit, written)
        else:
            if isinstance(edit, _DraftLeft | _DraftReplaced):
                self._line_anchor = None
                self._fixed_line_anchor = None
        if self._prompt_fields:
            document = self.document
            # Move the fields before the base edit validates the selection, posts Changed and
            # repaints. Offsets count the document's own line breaks, so the new text is compared
            # as the document will store it: its lines joined by the document's newline.
            self._prompt_fields, removed = _fields_after_edit(
                self._prompt_fields,
                self._index_at(edit.top),
                document.get_text_range(edit.top, edit.bottom),
                written,
            )
            # Textual's recorded Edit owns the fields its replacement removes, relative to its start.
            edit.__dict__["_removed_prompt_fields"] = removed
            if not self._prompt_fields:
                self.highlight_cursor_line = self._highlights_cursor_line
        # Reads of edit.bottom above can move the anchor; put it back on the first
        # edited line immediately before the document changes, and drop a fixed
        # anchor that an edit above it would shift.
        if tracks_offsets and not isinstance(edit, _DraftLeft | _DraftReplaced):
            top_row = edit.top[0]
            self._line_start(top_row)
            if self._fixed_line_anchor is not None and self._fixed_line_anchor[0] > top_row:
                self._fixed_line_anchor = None
        else:
            self._line_anchor = None
            self._fixed_line_anchor = None
        result = super().edit(edit)
        self._sync_owner(edit)
        return result

    # Undo and redo replay a batch of recorded edits straight on the document,
    # not through ``edit()`` (Textual 8.2.7 ``TextArea._undo_batch`` /
    # ``_redo_batch``). Each recorded edit knows the exact span it changed, so
    # the fields move across those spans; telling them apart by comparing the
    # text before and after would misplace a change next to a field whose
    # characters match it.

    # A draft's leaving (``_DraftLeft``) swaps the whole draft instead: an empty
    # composer holds no fields or owner, only the table of a next draft whose
    # text was undone, kept for the redo.

    def _replay_labels(self, edits: Sequence[Edit], *, undo: bool) -> None:
        """Move and restore bound label spans across *edits* replayed by undo or redo."""
        table = self._references
        if table.bound is None:
            return
        spans = table.bound or ()
        changed = False
        restored = False
        for edit in reversed(edits) if undo else edits:
            if change := edit.__dict__.get("_label_change"):
                changed = True
                start, old, new, removed, inserted = change
                if undo:
                    spans = unit_replacement(spans, start, start + new, old, removed)
                    restored = restored or bool(removed)
                else:
                    spans = unit_replacement(spans, start, start + old, new, inserted)
                    restored = restored or bool(inserted)
        if changed:
            if restored and spans:
                spans = _bind_spans_to_entries(spans, table.entries)
            self._references = table.at(spans)

    @staticmethod
    def _write_batch_records(edits: Sequence[Edit]) -> list[_DraftWriteTables]:
        records: list[_DraftWriteTables] = []
        for edit in edits:
            record = edit.__dict__.get("_draft_write_tables")
            if isinstance(record, _DraftWriteTables) and not any(record is item for item in records):
                records.append(record)
        return records

    @staticmethod
    def _capture_after_references(
        records: Sequence[_DraftReplaced | _DraftWriteTables], references: DraftReferences
    ) -> None:
        """Refresh each recorded endpoint's table from the live one before replay."""
        for record in records:
            record.after_endpoint = replace(record.after_endpoint, references=references)

    @staticmethod
    def _linked_write_records(records: Sequence[_DraftWriteTables]) -> list[_DraftWriteTables]:
        """The write records linked through weak operation references, including *records*."""
        operation: list[_DraftWriteTables] = []
        for record in records:
            members: list[_DraftWriteTables] = []
            if record.operation is None:
                members.append(record)
            else:
                for reference in record.operation:
                    member = reference()
                    if member is not None:
                        members.append(member)
            for member in members:
                if not any(member is item for item in operation):
                    operation.append(member)
        return operation

    def _transition_replay(
        self,
        *,
        replacement: _DraftReplaced | None,
        write_records: Sequence[_DraftWriteTables],
        undo: bool,
    ) -> _DraftEndpoint:
        """Reconcile shared endpoints and return the incoming endpoint of one replay step.

        Both replay kinds restore the same reference table, fields and managed
        owner through this one endpoint path.
        """
        leaving: _DraftReplaced | _DraftWriteTables
        incoming: _DraftReplaced | _DraftWriteTables
        if replacement is not None:
            records: Sequence[_DraftReplaced | _DraftWriteTables] = (replacement,)
            leaving = incoming = replacement
        else:
            records = self._linked_write_records(write_records)
            leaving = write_records[-1] if undo else write_records[0]
            incoming = write_records[0] if undo else write_records[-1]
        leaving_endpoint = leaving.after_endpoint if undo else leaving.before_endpoint
        expected = leaving_endpoint.managed
        live = self._managed_owner(self._draft_owner)
        for record in records:
            record.before_endpoint = self._reconciled_endpoint(record.before_endpoint, expected=expected, live=live)
            record.after_endpoint = self._reconciled_endpoint(record.after_endpoint, expected=expected, live=live)
        if undo:
            leaving.after_endpoint = replace(leaving.after_endpoint, managed=live)
            return incoming.before_endpoint
        leaving.before_endpoint = replace(leaving.before_endpoint, managed=live)
        return incoming.after_endpoint

    def _undo_batch(self, edits: Sequence[Edit]) -> None:
        self._cursor_intent_epoch += 1
        self._line_anchor = None
        self._fixed_line_anchor = None
        left = _left_draft(edits)
        replacement = edits[0] if len(edits) == 1 and isinstance(edits[0], _DraftReplaced) else None
        write_records = self._write_batch_records(edits)
        if replacement is not None:
            self._capture_after_references((replacement,), self._references)
        self._capture_after_references(write_records, self._references)
        incoming = _EMPTY_ENDPOINT
        endpoint_step = replacement is not None or bool(write_records)
        if endpoint_step:
            incoming = self._transition_replay(replacement=replacement, write_records=write_records, undo=True)
            self._drop_prompt_fields()
            self._references = EMPTY_REFERENCES
            if replacement is not None:
                # Textual refreshes scrollbars before restoring the recorded cursor.
                # Their watcher must see a location valid on either side of a whole replacement.
                with self.programmatic_cursor():
                    self.move_cursor((0, 0))
        elif left is not None:
            left.table_after = self._references
        elif edits and (self._prompt_fields or any(getattr(edit, "_removed_prompt_fields", ()) for edit in edits)):
            steps: list[tuple[Location, Location, str, tuple[PromptField, ...]] | None] = []
            for recorded in reversed(edits):
                # The span the edit wrote, and the text it replaced there.
                done = recorded._edit_result
                removed = getattr(recorded, "_removed_prompt_fields", ())
                steps.append(None if done is None else (recorded.top, done.end_location, done.replaced_text, removed))
            self._replay_prompt_fields(steps)
        if not write_records:
            self._replay_labels(edits, undo=True)
        super()._undo_batch(edits)
        # Textual checkpoints after a redo only: without this, the next short edit would join
        # the batch this undo uncovers, and a sent draft would no longer be recognised
        # as its own step.
        self.history.checkpoint()
        if endpoint_step:
            self._install_endpoint(incoming)
        elif left is not None:
            draft = left.draft
            self._adopt_references(draft.references)
            self.set_prompt_fields(draft.fields, select=False)
            owner = draft.owner
            if owner is not None and not draft.is_managed_shortcut and self.draft_place() != left.place:
                owner = None
            self.set_draft_owner(owner)
        self._sync_owner(edits[-1] if edits else None)

    def _redo_batch(self, edits: Sequence[Edit]) -> None:
        self._cursor_intent_epoch += 1
        self._line_anchor = None
        self._fixed_line_anchor = None
        left = _left_draft(edits)
        replacement = edits[0] if len(edits) == 1 and isinstance(edits[0], _DraftReplaced) else None
        write_records = self._write_batch_records(edits)
        incoming = _EMPTY_ENDPOINT
        endpoint_step = replacement is not None or bool(write_records)
        if endpoint_step:
            incoming = self._transition_replay(replacement=replacement, write_records=write_records, undo=False)
            self._drop_prompt_fields()
            self._references = EMPTY_REFERENCES
            if replacement is not None:
                with self.programmatic_cursor():
                    self.move_cursor((0, 0))
        elif left is not None:
            # Textual refreshes scrollbars before restoring the cursor to the empty composer.
            with self.programmatic_cursor():
                self.move_cursor((0, 0))
        elif self._prompt_fields and edits:
            self._replay_prompt_fields([(recorded.top, recorded.bottom, recorded.text, ()) for recorded in edits])
        if not write_records:
            self._replay_labels(edits, undo=False)
        super()._redo_batch(edits)
        if endpoint_step:
            self._install_endpoint(incoming)
        elif left is not None:
            self._adopt_references(left.table_after)
        self._sync_owner(edits[-1] if edits else None)

    def _replay_prompt_fields(
        self, steps: Sequence[tuple[Location, Location, str, tuple[PromptField, ...]] | None]
    ) -> None:
        """Move and restore fields across *steps*, replacements applied in order to the current text.

        Each step is ``(top, bottom, text, removed_fields)`` against the text the
        step before it left; removed fields are relative to its start. A scratch
        document turns locations into offsets, as ``edit()`` does on the live
        one. A step that cannot be placed drops every field: a field is only
        highlighted where it is known to be.
        """
        # Joining every line does not change the live document's newline.
        # Seed that storage form before loading text that may now be one line.
        scratch = Document(self.document.newline)
        scratch.replace_range((0, 0), scratch.end, self.text)
        fields = self._prompt_fields
        for step in steps:
            if step is None:
                fields = ()
                break
            top, bottom, text, removed = step
            start = scratch.get_index_from_location(top)
            written = scratch.replace_range(top, bottom, text)
            fields, _removed = _fields_after_edit(
                fields, start, written.replaced_text, scratch.get_text_range(top, written.end_location)
            )
            if removed:
                fields = tuple(sorted((*fields, *((start + low, start + high) for low, high in removed))))
        self._prompt_fields = fields
        self._repaint_prompt_fields()

    def _set_document(self, text: str, language: str | None) -> None:
        # Invalidate before base replaces the document and moves/validates selection.
        self._line_anchor = None
        self._fixed_line_anchor = None
        super()._set_document(text, language)

    def load_text(self, text: str) -> None:
        self._forget_cursor_placement()
        # A plain whole write: a new draft, no fields, no owner, no references.
        self._drop_prompt_fields()
        self._set_references(EMPTY_REFERENCES)
        super().load_text(text)
        self.set_draft_owner(None)

    def get_line(self, line_index: int) -> Text:
        line = super().get_line(line_index)
        if self._references and "[" in line.plain:
            labels = self._live_line_labels(line_index, line.plain)
            if labels:
                style = self.get_component_rich_style("draft--reference", partial=False)
                for label in labels:
                    line.stylize(style, label.start, label.end)
        if not self._prompt_fields:
            return line
        spans = self._prompt_field_columns().get(line_index)
        if spans:
            style = self.get_component_rich_style("draft--prompt-field", partial=False)
            for start, end in spans:
                line.stylize(style, start, end)
        return line

    def _prompt_field_columns(self) -> dict[int, list[tuple[int, int]]]:
        """The columns each line's fields cover, worked out once per change of the fields.

        Every change of the text makes new fields (``edit()``, undo, redo,
        ``load_text``), so the fields themselves key this. Paint asks line by
        line, and a line's offset in the text costs a walk over every line
        above it: done per painted line, a long draft paints slowly.
        """
        fields = self._prompt_fields
        if self._prompt_field_columns_of is not fields:
            document = self.document
            lines = document.lines
            newline = len(document.newline)
            line_starts = list(accumulate((len(text) + newline for text in lines), initial=0))
            columns: dict[int, list[tuple[int, int]]] = {}
            for start, end in fields:
                row = bisect_right(line_starts, start) - 1
                line_start = line_starts[row]
                columns.setdefault(row, []).append((start - line_start, end - line_start))
            self._prompt_field_columns_cache = columns
            self._prompt_field_columns_of = fields
        return self._prompt_field_columns_cache

    def _line_start(self, row: int) -> int:
        """The absolute offset where *row* begins, walked from the nearest valid anchor or zero."""
        self._line_start_row = row
        if row <= 0:
            self._line_anchor = (0, 0)
            return 0
        document = self.document
        lines = document.lines
        line_count = len(lines)
        newline = len(document.newline)
        base_row, start, nearest = 0, 0, row
        for anchor in (self._line_anchor, self._fixed_line_anchor):
            if anchor is not None and 0 <= anchor[0] < line_count:
                distance = abs(row - anchor[0])
                if distance < nearest:
                    base_row, start = anchor
                    nearest = distance
        if row >= base_row:
            for line_index in range(base_row, row):
                start += len(lines[line_index]) + newline
        else:
            for line_index in range(base_row - 1, row - 1, -1):
                start -= len(lines[line_index]) + newline
        if row < line_count:
            self._line_anchor = (row, start)
        return start

    def _index_at(self, location: Location) -> int:
        row, column = location
        return self._line_start(row) + column

    def _live_line_labels(self, row: int, line: str) -> list[ReferenceLabel]:
        """The live labels on *row*, using the row offset only when it may hold one."""
        references = self._references
        if not references or "[" not in line:
            return []
        bound = references.bound
        if bound is None:
            return iter_reference_labels(line, references)
        if not bound:
            return []
        return iter_reference_labels(line, references, offset=self._index_at((row, 0)))

    @property
    def references(self) -> DraftReferences:
        """What the draft's labels stand for."""
        return self._references

    def _set_references(self, references: DraftReferences) -> None:
        previous = self._references
        # Equal text can belong to a different entry object after a whole write.
        if references is previous:
            return
        if references.entries[: len(previous.entries)] != previous.entries:
            # A table that does not just grow ends the old one: its undo steps
            # would bring back labels with nothing, or something else, behind them.
            self.history.clear()
        self._adopt_references(references)

    def _adopt_references(self, references: DraftReferences) -> None:
        """Make *references* the live table, leaving the undo steps alone (an undo or redo swaps tables this way)."""
        # Bind replayed positions to this revision of each logical entry.
        if references.bound:
            bound = _bind_spans_to_entries(references.bound, references.entries)
            if len(bound) != len(references.bound) or any(
                span is not original for span, original in zip(bound, references.bound, strict=True)
            ):
                references = replace(references, bound=bound)
        self._references = references
        # Newly live labels may hold the cursor: put it back on an edge.
        self.selection = self.selection
        # The rendered-line cache is keyed on text, cursor and theme, not on
        # which labels are live: drop it so the next paint restyles them.
        self._line_cache.clear()
        self.refresh()

    def _restore_references(self, before: DraftReferences) -> None:
        """Take back entries registered for a label that never reached the text; no undo step names them, so all stay."""
        self._references = before
        self._line_cache.clear()

    def _replace_via_keyboard(self, insert: str, start: Location, end: Location) -> EditResult | None:
        """Discard any reference insertion positions once the keyboard replacement has run."""
        try:
            return super()._replace_via_keyboard(insert, start, end)
        finally:
            self._pending_insert = None

    def _finish_paste_attempt(self) -> None:
        self._pending_insert = None

    def _register(self, kind: ReferenceKind, contents: Sequence[str]) -> str:
        """Register *contents* as the draft's next references of *kind*; the labels naming them, space-separated."""
        references = self._references
        avoid_labels = bracketed_label_spellings(self.text)
        labels: list[str] = []
        for content in contents:
            # The composer and its labels share LF storage, so expansion only shifts offsets by length.
            content = normalize_line_endings(content)
            references, entry = references.with_new(kind, content, label=self._label, avoid_labels=avoid_labels)
            labels.append(entry.label)
        self._set_references(references.at(references.bound or ()))
        return " ".join(labels)

    def _label(self, kind: ReferenceKind, number: str, content: str) -> str:
        """The label for a new entry, in the composer's language."""
        if kind == "image":
            message = _LABEL_IMAGE.bind(number=number)
        elif kind == "quote":
            message = _LABEL_QUOTE.bind(number=number)
        elif lines := content.count("\n"):
            message = _LABEL_PASTE_LINES.bind(number=number, lines=str(lines))
        else:
            message = _LABEL_PASTE.bind(number=number)
        return f"[{render_str(widget_localizer(self), message)}]"

    def _spaced_for_insert(
        self, text: str, *, trailing_space: bool = True, selection: tuple[Location, Location] | None = None
    ) -> str:
        """Set *text* apart at the selection, optionally leaving a space at the draft's end for more input."""
        document = self.document
        first, last = sorted(self.selection if selection is None else selection)
        start = document.get_index_from_location(first)
        end = document.get_index_from_location(last)
        draft = self.text
        before = " " if start > 0 and not draft[start - 1].isspace() else ""
        after = " " if (end >= len(draft) and trailing_space) or (end < len(draft) and not draft[end].isspace()) else ""
        return f"{before}{text}{after}"

    def insert_reference(self, kind: ReferenceKind, content: str, *, following_text: str | None = None) -> str | None:
        """Insert a label, returning it on success; optionally add a comment as one edit."""
        if self.read_only:
            return None
        if kind == "quote":
            # A quote holds what a paste of the same text would: the same cap.
            content = self._cap_to_paste_tokens(content, notice=QUOTE_TRUNCATED, title=QUOTE_TRUNCATED_TITLE)
        before = self._references
        label = self._register(kind, [content])
        if following_text is not None:
            # Recorded with the table, so undo and redo keep it matching the text after the label.
            self._set_references(self._references.with_following_text(self._references.entries[-1], following_text))
        if following_text is None:
            selection = self.selection
            text = self._spaced_for_insert(label, selection=selection)
        else:
            position = self.cursor_location if self._user_cursor_placed else self.document.end
            selection = (position, position)
            prefix = "\n" if selection[0][1] else ""
            text = prefix + label + "\n" + (following_text + "\n" if following_text else "")
        entry = self._references.entries[-1]
        self._pending_insert = ((entry, text.index(label)),)
        result = self._replace_via_keyboard(text, *selection)
        if not result:
            self._restore_references(before)
            return None
        with self.programmatic_cursor():
            self.move_cursor(result.end_location)
        return label

    def _sanitize_paste_text(self, text: str) -> str:
        """Turn a paste of images into image labels, else fold a long paste into a ``[Pasted text #n]`` label.

        Images never fold, however many: a folded paste holds plain text only
        (one level, as Claude Code does), so label text in it is just text.
        A folded label stands exactly where the text would have gone, with no
        spaces added: sending it puts the text back as if it had been pasted.
        Text folds after the base normalizes and caps it.
        """
        self._pending_insert = None
        images = self._image_paste_text(text)
        if images is not None:
            return images
        text = super()._sanitize_paste_text(text)
        if self.read_only:
            return text
        if not self.FOLD_PASTES or not paste_folds(text, screen_rows=self.app.size.height):
            return text
        label = self._register("paste", [text])
        self._pending_insert = ((self._references.entries[-1], 0),)
        return label

    def _validate_selection(self, selection: Selection) -> Selection:
        """Keep each selection end off the inside of a live label or prompt field.

        Every cursor move passes here (keys, clicks, drags, programmatic moves);
        an end landing inside a unit goes to its edge in the direction it moved.
        Units hold no newline, so only that end's line is read.
        """
        selection = super()._validate_selection(selection)
        if not self._prompt_fields and (not self._references or self._references.bound == ()):
            return selection
        previous = self.selection
        previous_anchor = self._line_anchor
        self._line_start_row = None
        start = self._unit_edge(selection.start, forward=selection.start >= previous.start)
        if self._line_start_row == selection.start[0]:
            self._fixed_line_anchor = self._line_anchor
        self._line_start_row = None
        # Keep the moving end's hot anchor for the end edge instead of overwriting it
        # with the fixed end's line start.
        self._line_anchor = previous_anchor
        end = self._unit_edge(selection.end, forward=selection.end >= previous.end)
        return Selection(start, end)

    def _unit_spans(self, row: int | None = None) -> list[tuple[int, int]]:
        """The live labels and fields, ordered as absolute offsets or columns on *row*."""
        references = self._references
        has_labels = bool(references) and references.bound != ()
        if not self._prompt_fields and not has_labels:
            return []
        if row is None:
            fields = list(self._prompt_fields)
            labels = (
                [(label.start, label.end) for label in iter_reference_labels(self.text, references)]
                if has_labels
                else []
            )
            return sorted(labels + fields)
        line = self.document[row]
        labels = (
            [(label.start, label.end) for label in self._live_line_labels(row, line)]
            if has_labels and "[" in line
            else []
        )
        fields = self._prompt_field_columns().get(row, ()) if self._prompt_fields else ()
        if not labels and not fields:
            return []
        if not fields:
            return labels
        return sorted([*labels, *fields])

    def _unit_edge(self, location: Location, *, forward: bool) -> Location:
        row, column = location
        return row, unit_boundary(self._unit_spans(row), column, forward=forward)

    def _keep_units_whole(self, edit: Edit) -> None:
        """Make *edit* take any unit it reaches into whole, or insert beside one it falls in."""
        if not self._prompt_fields and (not self._references or self._references.bound == ()):
            return
        start = self._index_at(edit.top)
        end = self._index_at(edit.bottom)
        safe_start, safe_end = unit_safe_range(self._unit_spans(), start, end)
        if (safe_start, safe_end) != (start, end):
            document = self.document
            edit.from_location = document.get_location_from_index(safe_start)
            edit.to_location = document.get_location_from_index(safe_end)

    async def _on_mouse_down(self, event: events.MouseDown) -> None:
        # Textual dispatches each MRO class's handler once; the base owns the selection.
        self._field_mouse_down = self.get_target_document_location(event)
        self._field_mouse_moved = False

    async def _on_mouse_move(self, event: events.MouseMove) -> None:
        # Only between a press and its click, and only until the mouse first leaves the pressed cell.
        if (
            self._field_mouse_down is not None
            and not self._field_mouse_moved
            and self.get_target_document_location(event) != self._field_mouse_down
        ):
            self._field_mouse_moved = True

    def _accepts_text(self) -> bool:
        """Whether typing writes into the draft now (the editor's Vim Normal and Visual modes do not)."""
        return True

    async def _on_click(self, event) -> None:
        """Select a clicked field while typing, rest on its start otherwise, or open a live label."""
        pressed = self._field_mouse_down if not self._field_mouse_moved else None
        self._field_mouse_down = None
        row, column = self.get_target_document_location(event)
        if row >= self.document.line_count or column >= len(self.document[row]):
            return
        index = self.document.get_index_from_location((row, column))
        if pressed == (row, column):
            for start, end in self._prompt_fields:
                if start <= index < end:
                    event.stop()
                    if self._accepts_text():
                        self._select_prompt_field((start, end))
                    else:
                        self.move_cursor(self.document.get_location_from_index(start))
                    return
        if not self._references or not self.selection.is_empty:
            return
        for label in iter_reference_labels(self.text, self._references):
            if label.start <= index < label.end:
                event.stop()
                self.post_message(self.ReferenceClicked(label.reference, label.start))
                return

    def _image_paste_text(self, text: str) -> str | None:
        """Text for pasted/dropped image paths, or a terminal's empty paste of a clipboard image; else ``None``.

        Every paste path reaches here once its host has accepted the paste (the
        editor's Vim mode accepts only in Insert), so images follow the same
        gate as text.
        """
        try:
            if not text:
                return self._prepare_clipboard_image_paste_text()
            return self._prepare_image_path_paste_text(text)
        except OSError, RuntimeError, ValueError:
            return None

    def _prepare_image_path_paste_text(self, text: str) -> str | None:
        """Prepare pasted image paths in the host's insertion form; ``None`` otherwise."""
        if self.read_only:
            return None
        paths = pasted_image_paths(text, cwd=Path(self._paste_cwd))
        if not paths:
            return None
        return self._images_for_insert([str(path) for path in paths])

    def _images_for_insert(self, paths: Sequence[str]) -> str:
        """How every accepted image paste appears in this host's draft."""
        before = len(self._references.entries)
        text = self._spaced_for_insert(self._register("image", paths))
        entries = self._references.entries[before:]
        positions: list[tuple[DraftReference, int]] = []
        offset = 0
        for entry in entries:
            start = text.index(entry.label, offset)
            positions.append((entry, start))
            offset = start + len(entry.label)
        self._pending_insert = tuple(positions) if positions else None
        return text

    def set_paste_cwd(self, cwd: str) -> None:
        """Set the cwd used to resolve relative pasted/dropped image paths."""
        self._paste_cwd = cwd

    def set_clipboard_image_dir(self, directory: str | Path | None) -> None:
        """Set the session-scoped directory used for clipboard image attachments."""
        self._clipboard_image_dir = Path(directory) if directory is not None else None

    def _prepare_clipboard_image_paste_text(self) -> str | None:
        """Return paste text for a bitmap image currently on the platform clipboard."""
        # TODO(perf): Clipboard capture may run osascript/PIL/file I/O. Move
        # this boundary to a worker when paste completion can remain ordered
        # with subsequent input events.
        # A queued text copy supersedes the old OS bitmap. Let the text paste
        # path use the accepted text without opening the clipboard again.
        if self.read_only or not uses_host_clipboard() or native_clipboard_write_pending(self.app):
            return None
        path = save_clipboard_image_to_file(self._clipboard_image_dir)
        if path is None:
            return None
        return self._images_for_insert([str(path)])

    def _insert_clipboard_image_paste(self) -> bool:
        before = self._references
        text = self._prepare_clipboard_image_paste_text()
        if not text:
            return False
        result = self._replace_via_keyboard(text, *self.selection)
        if result is None:
            self._restore_references(before)
            return False
        with self.programmatic_cursor():
            self.move_cursor(result.end_location)
        return True

    def action_paste(self) -> None:
        """Paste a platform clipboard image in the host's insertion form, else the clipboard's text."""
        if self.read_only:
            return
        if not self._insert_clipboard_image_paste():
            super().action_paste()


__all__ = ["DRAFT_COMPONENT_CLASSES", "DraftTextArea", "draft_text_area_css"]
