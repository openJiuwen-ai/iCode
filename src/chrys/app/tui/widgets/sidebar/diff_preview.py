# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Compact session file changes below the conversation directory."""

from __future__ import annotations

from typing import TYPE_CHECKING, ClassVar, NamedTuple

from rich.style import Style
from rich.text import Text
from textual.app import ScreenStackError
from textual.containers import Horizontal, Vertical
from textual.dom import NoScreen
from textual.message import Message
from textual.widget import Widget
from textual.widgets import Static

from chrys.app.tui.i18n import render_str
from chrys.app.tui.util.diff_entries import MAX_PREVIEW_FILES
from chrys.app.tui.util.diff_labels import entry_display_key, entry_label_parts
from chrys.app.tui.util.liveness import composed_live
from chrys.app.tui.util.paths import middle_cut_path
from chrys.app.tui.util.visibility import LayoutRefreshWaiter, is_widget_shown, is_widget_shown_on_active_screen
from chrys.app.tui.widgets.sidebar.toc import ConversationToc
from chrys.foundation.i18n import MessageRef, msg
from chrys.foundation.i18n.formatting import format_message, sanitize_legacy_scalar
from chrys.service.mutations.diff_entries import DiffFileEntry

if TYPE_CHECKING:
    from textual.app import ComposeResult
    from textual.events import Click, Leave, MouseEvent, MouseMove

    from chrys.app.tui.i18n import LocaleController

_TITLE = msg(
    "tui.sidebar.changes.title",
    fallback="File Changes ({count})",
    plural_fallback="File Changes ({count})",
)
_VIEW_ALL = msg("tui.sidebar.changes.view_all", fallback="View all")


def _counts_text(counts: tuple[int, int]) -> Text:
    added, removed = counts
    return Text.assemble((f"+{added}", "bold green"), " ", (f"-{removed}", "bold red"))


def preview_rows(total: int, height: int) -> int:
    """Keep at least half of Chat for the conversation directory."""
    return max(0, min(total, MAX_PREVIEW_FILES, height // 2 - 3))


class _Row(NamedTuple):
    """What a file row shows, but for how much of its path fits."""

    path: str
    note: Text
    counts: Text


class _FileRows(Widget):
    """The file rows, each cut to fit the width it is drawn at.

    Textual renders a widget's content as it draws it, for the size it has then, so the rows are
    built here rather than when they change. Built ahead, they took the width last laid out (none
    while the preview was hidden), and the frames before the next Resize showed them so: without
    their file names when the preview appeared, sized for the old width when the sidebar's changed.
    """

    def __init__(self) -> None:
        super().__init__(id="diff-preview-rows")
        self._rows: tuple[_Row, ...] = ()
        self._hovered: int | None = None
        self._hover = Style()

    def show(self, rows: tuple[_Row, ...], hovered: int | None, hover: Style) -> None:
        self._rows = rows
        self._hovered = hovered
        self._hover = hover
        self.refresh()

    def render(self) -> Text:
        # Called when the rows change or their size does; Textual draws every other frame from what it returned.
        width = self.content_size.width
        text = Text()
        for index, (path, note, counts) in enumerate(self._rows):
            if index:
                text.append("\n")
            room = max(0, width - note.cell_len - counts.cell_len - bool(counts))
            row = Text.assemble(middle_cut_path(path, room), note)
            row.append(" " * max(0, width - row.cell_len - counts.cell_len))
            row.append_text(counts)
            if index == self._hovered:
                row.stylize(self._hover)
            text.append_text(row)
        return text


class DiffPreview(Vertical, can_focus=False):
    """A fixed, non-scrolling set of file rows; clicks open the shared diff viewer."""

    class Opened(Message):
        def __init__(self, display_key: str | None = None) -> None:
            super().__init__()
            self.display_key = display_key

    class RefreshRequested(Message):
        """The Chat panel became visible; catch up any deferred refresh."""

    COMPONENT_CLASSES: ClassVar[set[str]] = {"diff-preview--hover"}
    DEFAULT_CSS = """
    DiffPreview {
        display: none;
    }
    DiffPreview > .diff-preview--hover {
        background: $primary 30%;
    }
    DiffPreview #diff-preview-footer {
        height: 1;
        align: left middle;
    }
    DiffPreview #diff-preview-all {
        width: auto;
        height: 1;
        color: $text-muted;
        text-style: underline;
        pointer: pointer;
    }
    DiffPreview > #diff-preview-box {
        height: 1fr;
        border: round $tui-border-primary-darken-3 $inner-border-opacity;
        border-title-color: $text-muted;
        border-title-style: bold;
        padding: 0 1;
        overflow: hidden hidden;
    }
    DiffPreview #diff-preview-rows {
        width: 100%;
        height: 1fr;
        pointer: pointer;
    }
    """

    def __init__(self, *, locale_controller: LocaleController | None = None) -> None:
        super().__init__()
        self._locale_controller = locale_controller
        self.entries: tuple[DiffFileEntry, ...] = ()
        self._total_counts: tuple[int, int] | None = None
        self._total_counts_lower_bound = False
        self._shown_title: str | None = None
        self.rows = 0
        self._hovered: int | None = None

    def compose(self) -> ComposeResult:
        with Vertical(id="diff-preview-box"):
            yield _FileRows()
            with Horizontal(id="diff-preview-footer"):
                yield Static(Text(self._text(_VIEW_ALL.bind())), id="diff-preview-all")

    def on_mount(self) -> None:
        self.refresh_localization()

    def set_entries(self, entries: tuple[DiffFileEntry, ...]) -> None:
        self.entries = entries
        self._total_counts = None
        self._total_counts_lower_bound = False
        added = removed = known = 0
        for entry in entries:
            if entry.line_count_result == "pending":
                break
            if (counts := entry.line_counts) is not None:
                known += 1
                added += counts[0]
                removed += counts[1]
        else:
            if known:
                self._total_counts = added, removed
                self._total_counts_lower_bound = known < len(entries)
        self._paint()

    def resize_rows(self, rows: int) -> None:
        if rows == self.rows:
            return
        self.rows = rows
        self.styles.height = rows + 3
        self.display = rows > 0
        self._hovered = None
        self._paint()

    def refresh_localization(self) -> None:
        if self.is_mounted:
            self.query_one("#diff-preview-all", Static).update(Text(self._text(_VIEW_ALL.bind())))
            self._paint()

    def _text(self, reference: MessageRef) -> str:
        controller = self._locale_controller
        return format_message(reference) if controller is None else render_str(controller.localizer, reference)

    def _paint(self) -> None:
        if not self.is_mounted:
            return
        box = self.query_one("#diff-preview-box")
        title = Text(self._text(_TITLE.bind(count=len(self.entries))))
        if self._total_counts is not None:
            title.append(" ")
            if self._total_counts_lower_bound:
                title.append("≥", "bold green")
            title.append_text(_counts_text(self._total_counts))
        if self._shown_title != title.plain:
            box.border_title = title
            self._shown_title = title.plain
        hover = Style(bgcolor=self.get_component_rich_style("diff-preview--hover").bgcolor)
        rows = tuple(self._row(entry) for entry in self.entries[: self.rows])
        self.query_one(_FileRows).show(rows, self._hovered, hover)

    def _row(self, entry: DiffFileEntry) -> _Row:
        _, note = entry_label_parts(entry, self._text)
        counts = _counts_text(entry.line_counts) if entry.line_counts is not None else Text()
        if entry.line_count_result == "pending":
            counts = Text("…", style="dim")
        return _Row(sanitize_legacy_scalar(entry_display_key(entry)), note, counts)

    def _clear_hover(self) -> None:
        if self._hovered is not None:
            self._hovered = None
            self._paint()

    def on_resize(self) -> None:
        # The rows may have moved out from under the pointer.
        self._clear_hover()

    def on_hide(self) -> None:
        self._clear_hover()

    def on_click(self, event: Click) -> None:
        if event.chain != 1:
            return
        if event.get_content_offset(self.query_one("#diff-preview-all", Static)) is not None:
            event.stop()
            event.prevent_default()
            self.post_message(self.Opened())
        elif (row := self._row_at(event)) is not None:
            event.stop()
            event.prevent_default()
            self.post_message(self.Opened(entry_display_key(self.entries[row])))

    def _row_at(self, event: MouseEvent) -> int | None:
        target = self.query_one(_FileRows)
        offset = event.get_content_offset(target) if event.widget is target else None
        return offset.y if offset is not None and 0 <= offset.y < min(self.rows, len(self.entries)) else None

    def on_mouse_move(self, event: MouseMove) -> None:
        hovered = self._row_at(event)
        if hovered != self._hovered:
            self._hovered = hovered
            self._paint()

    def on_leave(self, _event: Leave) -> None:
        self._clear_hover()


class SidebarChatPanel(Vertical, can_focus=False):
    """Conversation directory and a height-bounded file-change preview."""

    DEFAULT_CSS = "SidebarChatPanel { height: 1fr; }"

    def __init__(self, *, locale_controller: LocaleController | None = None) -> None:
        super().__init__()
        self._locale_controller = locale_controller
        self._split_pending = False
        self._refresh_pending = False
        self._layout_waiter = LayoutRefreshWaiter(self, self._on_layout_refresh)

    def _is_displayed(self) -> bool:
        return all(node.display for node in self.ancestors_with_self)

    def _sync_layout_waiter(self) -> None:
        if self._split_pending or self._refresh_pending:
            self._layout_waiter.wait()
        else:
            self._layout_waiter.cancel()

    def on_unmount(self) -> None:
        self._split_pending = False
        self._refresh_pending = False
        self._layout_waiter.cancel()

    def compose(self) -> ComposeResult:
        yield ConversationToc(locale_controller=self._locale_controller)
        yield DiffPreview(locale_controller=self._locale_controller)

    def set_entries(self, entries: tuple[DiffFileEntry, ...]) -> None:
        preview = self.query_one(DiffPreview)
        previous_count = len(preview.entries)
        preview.set_entries(entries)
        if len(entries) != previous_count:
            self._split()

    def _post_refresh_requested(self) -> None:
        # Stamp self as sender so cross-widget resume calls (SidebarPanel -> screen_resumed)
        # never bind an ancestor pump that would stop bubbling before MainScreen/App.
        self.post_message(DiffPreview.RefreshRequested().set_sender(self))

    def screen_resumed(self) -> None:
        """Request deferred preview refresh once Chat is shown on the active screen."""
        if not composed_live(self) or not self._is_displayed():
            return
        try:
            if self.screen is not self.app.screen:
                return
        except NoScreen, ScreenStackError:
            return
        if is_widget_shown_on_active_screen(self):
            self._refresh_pending = False
            self._split()
            self._sync_layout_waiter()
            self._post_refresh_requested()
            return
        self._refresh_pending = True
        self._sync_layout_waiter()

    def on_resize(self) -> None:
        self._refresh_pending = False
        self._split()
        self._sync_layout_waiter()
        self._post_refresh_requested()

    def on_show(self) -> None:
        self._refresh_pending = False
        self._split()
        self._sync_layout_waiter()
        self._post_refresh_requested()

    def _on_layout_refresh(self) -> None:
        if self._split_pending and is_widget_shown(self):
            self._split()
        if self._refresh_pending:
            if not self._is_displayed():
                self._refresh_pending = False
            elif is_widget_shown_on_active_screen(self):
                self._refresh_pending = False
                self._split()
                self._post_refresh_requested()
        self._sync_layout_waiter()

    def _split(self) -> None:
        if not self.is_mounted:
            return
        preview = self.query_one(DiffPreview)
        if preview.entries and not is_widget_shown(self):
            self._split_pending = True
            self._sync_layout_waiter()
            return
        self._split_pending = False
        self._sync_layout_waiter()
        rows = preview_rows(len(preview.entries), self.content_size.height)
        preview.resize_rows(rows)
