# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""ContextFoldWidget — visual representation of a context compression event."""

from __future__ import annotations

from typing import TYPE_CHECKING, NamedTuple

from rich.text import Text
from textual.containers import Vertical
from textual.geometry import Region
from textual.widget import Widget
from textual.widgets import Static

from chrys.app.tui.widgets.chat.fold_rows import FOLDED_ARROW, OPEN_ARROW
from chrys.app.tui.widgets.chat.guide_fold import SameCellClick
from chrys.app.tui.widgets.chat.transcript_panel import ChatTranscriptPanelMarker, note_fold
from chrys.app.tui.widgets.selection import NonSelectableStatic
from chrys.app.tui.widgets.sidebar.context import CONTEXT_BLOCK_MESSAGES, CONTEXT_TURN_RANGE, CONTEXT_TURN_SINGLE
from chrys.foundation.i18n import msg
from chrys.foundation.i18n.formatting import format_message

if TYPE_CHECKING:
    from collections.abc import Callable

    from textual.app import ComposeResult
    from textual.events import Click
    from textual.geometry import Offset

    from chrys.foundation.i18n import MessageRef

_CONTEXT_FOLD_COMPRESSED = msg("tui.transcript.fold.compressed", fallback="Compressed")
_CONTEXT_FOLD_SUMMARY = msg("tui.transcript.fold.summary", fallback="Summary {n}")


class ContextFoldBlock(NamedTuple):
    context_id: str
    summary: str
    freed_messages: int
    turn_range: tuple[int, int]


class ContextFoldWidget(SameCellClick, Vertical):
    """A centered compression marker whose summary starts folded; the marker row or /fold toggles it."""

    DEFAULT_CSS = """
    ContextFoldWidget {
        margin: 1 0;
        color: $text-muted;
        height: auto;
    }
    ContextFoldWidget > NonSelectableStatic {
        width: 1fr;
        height: 1;
        text-align: center;
        text-wrap: nowrap;
        text-overflow: ellipsis;
    }
    ContextFoldWidget > .fold-heading {
        text-align: center;
        text-style: dim;
    }
    ContextFoldWidget > .fold-heading-gap {
        margin-top: 1;
    }
    ContextFoldWidget > #summary, ContextFoldWidget > .fold-summary {
        padding: 0 1;
        text-align: center;
        text-style: dim italic;
    }
    """

    def __init__(
        self,
        compressed_context_id: str,
        summary: str,
        freed_messages: int = 0,
        turn_range: tuple[int, int] = (0, 0),
        *,
        resolve_message: Callable[[MessageRef], str] = format_message,
    ) -> None:
        self._compressed_context_id = compressed_context_id
        self._block_count = 0
        self._first_heading = ""
        self._ranges: list[str] = []
        self._last_range = (0, 0)
        self._message_count = 0
        self._message_detail = ""
        self._first_readable: int | None = None
        self._first_readable_widget: Static | None = None
        self._pending: list[tuple[int, str, str]] = []
        self._heading: Static | None = None
        self._collapsed = True
        self._resolve_message = resolve_message
        self._compressed_label = resolve_message(_CONTEXT_FOLD_COMPRESSED.bind())
        self._body = Static(summary, markup=False, id="summary")
        self._body.display = False
        self._title = NonSelectableStatic()
        super().__init__()
        self.add_block(ContextFoldBlock(compressed_context_id, summary, freed_messages, turn_range))

    def add_block(self, block: ContextFoldBlock) -> None:
        first, last = block.turn_range
        if 0 < first <= last:
            heading = self._resolve_message(
                CONTEXT_TURN_SINGLE.bind(turn=first)
                if first == last
                else CONTEXT_TURN_RANGE.bind(first=first, last=last)
            )
            if self._ranges and first == self._last_range[1] + 1:
                first = self._last_range[0]
                self._ranges[-1] = self._resolve_message(CONTEXT_TURN_RANGE.bind(first=first, last=last))
            else:
                self._ranges.append(heading)
            self._last_range = (first, last)
        elif count := block.freed_messages:
            heading = self._resolve_message(CONTEXT_BLOCK_MESSAGES.bind(count=count, formatted=f"{count:,}"))
            self._message_count += count
            total = self._message_count
            self._message_detail = (
                heading
                if total == count
                else self._resolve_message(CONTEXT_BLOCK_MESSAGES.bind(count=total, formatted=f"{total:,}"))
            )
        else:
            heading = self._resolve_message(_CONTEXT_FOLD_SUMMARY.bind(n=self._block_count + 1))
        index = self._block_count
        if self._first_readable is None and block.summary.strip():
            self._first_readable = index
            self._title.styles.pointer = "pointer"
            if index == 0:
                self._first_readable_widget = self._body
        if index:
            self._pending.append((index, heading, block.summary))
        else:
            self._first_heading = heading
        self._block_count += 1
        if self.is_mounted:
            self._refresh_title()
            if not self.collapsed:
                self._mount_sections()

    def _mount_sections(self) -> None:
        """Mount headings and extra summaries on first open or when appended while open."""
        if self._block_count < 2 or not self.is_attached or self._pruning:
            return
        inserted = False
        if self._heading is None:
            heading = Static(self._first_heading, markup=False, classes="fold-heading")
            self.mount(heading, before=self._body)
            self._heading = heading
            inserted = True
        if self._pending:
            new_widgets: list[Static] = []
            first_readable_widget = self._first_readable_widget
            for index, heading_text, summary in self._pending:
                new_widgets.append(Static(heading_text, markup=False, classes="fold-heading fold-heading-gap"))
                if summary.strip():
                    body = Static(summary, markup=False, classes="fold-summary")
                    if index == self._first_readable:
                        first_readable_widget = body
                    new_widgets.append(body)
            self.mount(*new_widgets)
            self._first_readable_widget = first_readable_widget
            self._pending = []
            inserted = True
        if inserted and isinstance(self.parent, ChatTranscriptPanelMarker):
            self.parent.entry_leaves_changed()

    def compose(self) -> ComposeResult:
        self._refresh_title()
        yield self._title
        yield self._body

    def on_mount(self) -> None:
        if not self.collapsed:
            self._mount_sections()

    def _refresh_title(self) -> None:
        label = self._title_label()
        self._title.update(Text.assemble(("═══ ", "magenta dim"), label, (" ═══", "magenta dim")), layout=False)

    @property
    def title_text(self) -> str:
        """Plain text of the marker label, without its decorative border."""
        return self._title_label().plain

    def _title_label(self) -> Text:
        label = Text()
        if self.has_summary():
            arrow = FOLDED_ARROW if self.collapsed else OPEN_ARROW
            label.append(f"{arrow} ", style="bold magenta")
        label.append(self._compressed_label, style="bold magenta")
        details = [*self._ranges, self._message_detail] if self._message_detail else self._ranges
        if details:
            label.append(f" ({', '.join(details)})", style="magenta")
        return label

    def has_summary(self) -> bool:
        """Whether any block has a nonblank summary."""
        return self._first_readable is not None

    @property
    def collapsed(self) -> bool:
        return self._collapsed

    @collapsed.setter
    def collapsed(self, collapsed: bool) -> None:
        if not self.has_summary() or self.collapsed == collapsed:
            return
        if collapsed:
            note_fold(self)
        self._collapsed = collapsed
        self._body.display = not collapsed and self._first_readable == 0
        for child in self.children:
            if child is not self._title and child is not self._body:
                child.display = not collapsed
        if self.is_attached:
            if not collapsed:
                self._mount_sections()
            self._refresh_title()

    def toggle_summary(self) -> None:
        """Show or hide the summary."""
        if not self.has_summary():
            return
        if self.collapsed:
            for ancestor in self.ancestors:
                if isinstance(ancestor, ChatTranscriptPanelMarker):
                    ancestor.pause_following()
                    break
            self.call_after_refresh(self._reveal_summary_start)
        self.collapsed = not self.collapsed

    def _reveal_summary_start(self) -> None:
        parent = self.parent
        if self.collapsed:
            return
        body = self._first_readable_widget
        if body is None or not body.display or not body.content_region.height:
            return
        region = self.virtual_region
        height = body.content_region.y - self._title.region.y + 1
        start = Region(region.x, region.y, region.width, height)
        if isinstance(parent, ChatTranscriptPanelMarker):
            parent.reveal_transcript_region(start)
        elif isinstance(parent, Widget):
            parent.scroll_to_region(start, animate=False, immediate=True, x_axis=False)

    def fold_click_at(self, origin: Widget, cell: Offset) -> bool:
        return origin is self._title and self.has_summary()

    def on_click(self, event: Click) -> None:
        if (
            self._block_count >= 2
            and event.chain == 3
            and isinstance(event.widget, Static)
            and event.widget is not self._title
            and event.widget.allow_select
            and self.screen.allow_select
            and self.app.ALLOW_SELECT
        ):
            # Textual triple-clicks select the containing marker. Preserve its original per-block scope.
            event.widget.text_select_all()
            event.stop()
            return
        if self.has_summary() and event.screen_offset in self._title.region:
            event.stop()
            if self.clicked_same_cell(event) and event.chain == 1:
                self.toggle_summary()


def place_context_fold(
    previous: Widget | None, block: ContextFoldBlock, *, resolve_message: Callable[[MessageRef], str]
) -> ContextFoldWidget | None:
    """Extend the adjacent marker or return a new one for the caller to place."""
    if isinstance(previous, ContextFoldWidget):
        previous.add_block(block)
        return None
    return ContextFoldWidget(
        compressed_context_id=block.context_id,
        summary=block.summary,
        freed_messages=block.freed_messages,
        turn_range=block.turn_range,
        resolve_message=resolve_message,
    )
