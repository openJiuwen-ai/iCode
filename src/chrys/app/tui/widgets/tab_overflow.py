# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Overflow marks for every tab strip: a chevron on a side whose tabs are cut off.

A strip wider than its host hides the tabs past its edge, with no sign that they
exist. Each tab strip built from :class:`OverflowTabbedContent` or
:class:`OverflowTabs` shows a one-cell chevron on a side where a label is cut
off: clicking it pages one page towards that side, and the wheel over the tab
row slides the strip four cells. A strip whose labels all fit shows nothing,
keeps every cell and leaves the wheel to its surroundings.

The cached ``Widget.arrange`` result owns tab positions. Only a new result
compares placements and label text; scrolling and unrelated layouts do O(1)
work without looking up an offscreen active tab, and rebuild the compositor's
map only when a mark appears or disappears.
The strip moves by itself only for a fact: a selection it was not yet aligned
with, tabs laid out differently, or a row shown after it was hidden. Anything
else, such as a dialog closing or the row scrolling back into view, leaves it
where the user scrolled it. A structural change reveals the selection
synchronously; a selection change animates to the same place once its layout
commits. Manual commands run in input order after
the same layout, so structural correction cannot undo them. Waiting commands
wake on layout signals, never retry themselves; hidden, covered or removed
hosts discard them. A covered strip takes no input but follows its own tabs and
selection: behind a dialog they may change, or a scroll animation may end.
A mark takes its cell by rearranging the row alone, never by a screen layout.

Textual 8.2.7 dependencies: ``#tabs-scroll`` / ``#tabs-list``; cached arrangement
identity, ordered Tab placements and uniform native padding; ContentTabs'
``_tabs`` / ``_first_active`` composition and TabbedContent's exact-type child
lookup; Tabs' ``_on_resize``, ``_scroll_active_tab`` and ``_highlight_active``;
immediate layout signals once sizes are applied; after-refresh callback ordering;
unvalidated ``set_scroll`` writes before the marks take their cells; a margin
rule written without a layout, with the row's arrangement cache cleared by hand.
Recheck these adapters when upgrading Textual.
"""

from __future__ import annotations

from bisect import bisect_left, bisect_right
from collections import deque
from collections.abc import Callable
from functools import partial
from typing import TYPE_CHECKING, ClassVar, Literal, NamedTuple, TypeVar, cast

from textual.dom import NoScreen
from textual.events import Click
from textual.geometry import Spacing
from textual.message import Message
from textual.widget import Widget
from textual.widgets import Tab, TabbedContent, Tabs
from textual.widgets._tabbed_content import ContentTab, ContentTabs

from chrys.app.tui.util.formatting import iter_cell_graphemes, iter_layout_graphemes
from chrys.app.tui.util.liveness import composed_live
from chrys.app.tui.util.visibility import set_widgets_visibility_without_layout
from chrys.app.tui.widgets.click_affordance import ClickAffordance

if TYPE_CHECKING:
    from textual import events
    from textual.app import ComposeResult
    from textual.content import ContentType
    from textual.events import MouseScrollDown, MouseScrollLeft, MouseScrollRight, MouseScrollUp
    from textual.geometry import Region
    from textual.layout import DockArrangeResult, WidgetPlacement
    from textual.screen import Screen

_WidgetT = TypeVar("_WidgetT", bound=Widget)

TAB_STRIP_SCROLL_CELLS = 4
"""How far one wheel step moves the tab strip."""
MARK_CELLS = 1
"""Cells a visible overflow mark takes from the tab strip, matching its CSS width."""
TAB_PADDING = 1
"""Textual's ``Tab`` padding on each side, dropped on a strip too narrow to keep it."""


def _sure_character_view(character: int) -> int:
    """The narrowest unpadded strip that shows a whole character wherever it is scrolled.

    One cell less than two characters: any narrower, a strip can sit across two halves.
    """
    return 2 * character - 1


class _TabSpan(NamedTuple):
    """Where one shown tab lies along the tab strip, in cells from its start."""

    start: int
    label_start: int
    label_end: int
    end: int
    tab: Tab

    def first_cell(self, page: int) -> int:
        """Where a page *page* cells wide starts on this tab: past its padding if the label needs every cell."""
        needs_padding_cell = self.label_end - self.label_start <= page < self.label_end - self.start
        return self.label_start if needs_padding_cell else self.start

    def graphemes(self) -> list[tuple[int, int]]:
        """Where each grapheme of the label starts and ends, read now (a page is a click, not a frame)."""
        edges: list[tuple[int, int]] = []
        x = self.label_start
        # The layout's own widths: an edge past ``label_end`` would page into cells
        # the label does not own.
        for _, cells in iter_layout_graphemes(self.tab.label.plain):
            edges.append((x, x + cells))
            x += cells
        return edges


def _widest_grapheme(tabs: Tabs) -> int:
    """The cells of the widest grapheme in any tab label, hidden tabs included."""
    return max(
        (cells for tab in tabs.query(Tab).results(Tab) for _, cells in iter_cell_graphemes(tab.label.plain)),
        default=1,
    )


def narrowest_strip_width(tabs: Tabs) -> int:
    """The narrowest tab row that still shows one whole grapheme beside both marks."""
    return 2 * MARK_CELLS + _sure_character_view(_widest_grapheme(tabs))


class _WheelRow:
    """Slide the strip by the wheel steps Textual sends the row: never those of a list over it or of a drag."""

    _overflow: _OverflowStrip | None = None

    def on_mouse_scroll_down(self, event: MouseScrollDown) -> None:
        if self._overflow is not None:
            self._overflow.scroll_wheel(event, TAB_STRIP_SCROLL_CELLS)

    def on_mouse_scroll_up(self, event: MouseScrollUp) -> None:
        if self._overflow is not None:
            self._overflow.scroll_wheel(event, -TAB_STRIP_SCROLL_CELLS)

    def on_mouse_scroll_right(self, event: MouseScrollRight) -> None:
        if self._overflow is not None:
            self._overflow.scroll_wheel(event, TAB_STRIP_SCROLL_CELLS)

    def on_mouse_scroll_left(self, event: MouseScrollLeft) -> None:
        if self._overflow is not None:
            self._overflow.scroll_wheel(event, -TAB_STRIP_SCROLL_CELLS)


class TabOverflowMark(_WheelRow, ClickAffordance):
    """One edge of the tab strip: a clickable chevron that pages hidden tabs into view.

    A shown chevron occupies one cell at its edge, in the unselected tab's
    colour (``chrys.tcss``). An edge without a chevron leaves the cell to the
    strip.
    """

    DEFAULT_CSS = """
    TabOverflowMark {
        width: 1;
        height: 1;
        layer: marks;
        visibility: hidden;
    }
    TabOverflowMark.-left {
        dock: left;
    }
    TabOverflowMark.-right {
        dock: right;
    }
    TabOverflowMark.-shown {
        pointer: pointer;
    }
    """

    class Pressed(Message):
        """A shown mark was clicked."""

        def __init__(self, mark: TabOverflowMark) -> None:
            super().__init__()
            self.mark = mark

    ALLOW_SELECT = False

    _GLYPHS: ClassVar[dict[str, str]] = {"left": "❮", "right": "❯"}  # noqa: RUF001

    def __init__(self, direction: Literal["left", "right"]) -> None:
        super().__init__(self._GLYPHS[direction], classes=f"-{direction}")
        self.direction = direction
        self._shown = False

    @property
    def shown(self) -> bool:
        """Whether this side currently hides a label."""
        return self._shown

    def set_shown(self, shown: bool) -> None:
        """Show the glyph on a side with a hidden label."""
        if shown == self._shown:
            return
        self._shown = shown
        self.set_class(shown, "-shown")

    def on_click(self, event: Click) -> None:
        if not self._shown:
            return
        event.prevent_default()
        event.stop()
        self.post_message(self.Pressed(self))


class _OverflowStrip:
    """One tab strip's marks: their state, paging, wheel and realignment.

    Not a widget: the two hosts below create it, own it and forward events to
    it, so it registers no Textual message handlers of its own.
    """

    def __init__(self, host: Widget, tabs: _LayoutSelectionTabs, left: TabOverflowMark, right: TabOverflowMark) -> None:
        self._host = host
        self._tabs = tabs
        self._list = tabs.query_one("#tabs-list")
        self._left = left
        self._right = right
        self._strip = tabs.query_one("#tabs-scroll")
        self._screen: Screen | None = None
        self._key: tuple[int, bool] | None = None
        self._was_shown = False
        self._arrangement: DockArrangeResult | None = None
        # The tab positions and labels, and the selection, the strip was last aligned with.
        self._laid_out: tuple[tuple[Region, str], ...] = ()
        self._aligned = ""
        self._pending: deque[Callable[[], None]] = deque()

    def attach(self) -> None:
        """Watch scrolling and committed layouts."""
        host = self._host
        host.watch(self._strip, "scroll_x", self._on_scroll, init=False)
        try:
            screen = host.screen
        except NoScreen:
            return
        self._screen = screen
        for part in (self._tabs, self._left, self._right):
            part._overflow = self
        screen.screen_layout_refresh_signal.subscribe(host, self._on_layout, immediate=True)

    def detach(self) -> None:
        screen, self._screen = self._screen, None
        self._pending.clear()
        for part in (self._tabs, self._left, self._right):
            part._overflow = None
        if screen is not None:
            screen.screen_layout_refresh_signal.unsubscribe(self._host)

    def _park(self) -> None:
        """Drop waiting input and the layout result, which keeps removed tabs alive, while hidden."""
        self._pending.clear()
        self._arrangement = None

    def _takes_space(self) -> bool:
        """Whether the row is laid out on its screen. Covered or scrolled out of view, it still is."""
        tabs = self._tabs
        return (
            self._strip.container_size.width > 0
            and tabs.outer_size.width > 0
            and tabs.visible
            and all(node.display for node in tabs.ancestors_with_self if isinstance(node, Widget))
        )

    def _available(self) -> bool:
        return composed_live(self._host) and self._screen is self._host.app.screen and self._takes_space()

    def _on_layout(self, _screen: Screen | None = None) -> None:
        """Judge both edges from the layout Textual just finished."""
        host = self._host
        if not composed_live(host):
            self._pending.clear()
            return
        tabs = self._tabs
        if not self._takes_space():
            self._was_shown = False
            self._laid_out = ()
            # The row is hidden (its own or an ancestor's display, CSS hiding it,
            # a workflow panel gone empty) or has no width yet. Take any shown
            # mark away rather than leave it on an empty panel.
            self._show_marks(left=False, right=False)
            self._park()
            return
        if self._screen is not host.app.screen:
            # Covered: no input reaches the row, and the selection is aligned below.
            self._pending.clear()
        arrangement = self._list.arrange(self._list.container_size)
        key = (self._content_width(), tabs.has_class("-tight"))
        changed = key != self._key
        if arrangement is not self._arrangement:
            laid_out = tuple(
                (placement.region + placement.offset, placement.widget.label.plain)
                for placement in arrangement.placements
                if isinstance(placement.widget, Tab)
            )
            changed |= laid_out != self._laid_out
            self._arrangement = arrangement
            self._laid_out = laid_out
        if changed:
            tight = self._tight_needed()
            if tabs.has_class("-tight") != tight:
                tabs.set_class(tight, "-tight")
                return
            self._key = key
        # A queued selection change scrolls there itself, animated; a dropped one is made up for here.
        if not self._was_shown or (not self._pending if tabs.active != self._aligned else changed):
            self._center_active()
        self._was_shown = True
        self._update_marks()
        self._drain_pending()

    @property
    def _placements(self) -> list[WidgetPlacement]:
        """The tabs' places, read from the layout result last judged."""
        return [] if self._arrangement is None else self._arrangement.placements

    @staticmethod
    def _span(placement: WidgetPlacement) -> _TabSpan:
        tab = placement.widget
        if not isinstance(tab, Tab):
            raise TypeError("The Textual tab list must contain Tab placements")
        region = placement.region + placement.offset
        padding = tab.styles.padding
        return _TabSpan(region.x, region.x + padding.left, region.right - padding.right, region.right, tab)

    @property
    def _edges(self) -> tuple[_TabSpan, _TabSpan] | None:
        """Only the first and last tab, which is all that scrolling has to judge."""
        placements = self._placements
        return (self._span(placements[0]), self._span(placements[-1])) if placements else None

    def _padded_end(self, edges: tuple[_TabSpan, _TabSpan]) -> int:
        """Native padded label extent, including when tight mode removed the padding."""
        first, last = edges
        removed_padding = 2 * TAB_PADDING - first.tab.styles.padding.width
        return last.end - first.start + removed_padding * len(self._placements) - TAB_PADDING

    def _tight_needed(self) -> bool:
        """Whether the padding must go for a whole grapheme to fit beside both marks."""
        width = self._content_width()
        edges = self._edges
        if edges is None or self._padded_end(edges) <= width:
            return False
        return width - 2 * MARK_CELLS < _sure_character_view(_widest_grapheme(self._tabs)) + 2 * TAB_PADDING

    def _content_width(self) -> int:
        """The tab row's width, from cached sizes: reading its region would rebuild the compositor's map."""
        tabs = self._tabs
        return tabs.outer_size.width - tabs.styles.gutter.width

    def _update_marks(self) -> None:
        """Give each edge with a cut label one cell. Padding alone does not count as a cut label.

        Judge the right edge as if its mark were absent so that the mark cannot
        keep itself visible. Only the first and last label matter: spans are in
        position order, so a label cut on the left is the first one's, and one
        cut on the right is the last one's.
        """
        edges = self._edges
        if edges is None:
            self._show_marks(left=False, right=False)
            return
        first, last = edges
        width = self._content_width()
        overflow = self._padded_end(edges) > width
        position = round(self._strip.scroll_x)
        left = overflow and first.label_start < position
        available = width - int(left) * MARK_CELLS
        right = overflow and last.label_end > position + available
        # Keep Tabs itself the same size. A Tabs resize would recenter the
        # selected tab and undo the scrolling that brought the mark into view.
        self._show_marks(left=left, right=right)

    def _show_marks(self, *, left: bool, right: bool) -> None:
        """Show the marks and give them their cells without laying the screen out: only the row changes."""
        strip = self._strip
        margin = Spacing(0, int(right) * MARK_CELLS, 0, int(left) * MARK_CELLS)
        if margin == strip.styles.margin and left == self._left.shown and right == self._right.shown:
            return
        self._left.set_shown(left)
        self._right.set_shown(right)
        if strip.styles.set_rule("margin", margin):
            self._tabs._clear_arrangement_cache()
        set_widgets_visibility_without_layout([(self._left, left), (self._right, right)])

    def _active_position(self) -> int | None:
        """Where the strip shows the selection, in the viewport the marks will leave."""
        tabs = self._tabs
        placement = next((p for p in self._placements if p.widget.id == tabs.active), None)
        if placement is None:
            return None
        span = self._span(placement)
        width = self._content_width()
        last = self._span(self._placements[-1])
        # Center within the narrowest page the marks can leave. If a mark disappears the page
        # only grows, so the selection stays visible; exact centering can have no fixed point.
        view = max(1, self._cells_for(span))
        maximum = max(0, last.end - width + int(last.label_end > width) * MARK_CELLS)
        target = (span.start + span.end - view) // 2
        if span.end - span.start > view:
            target = span.first_cell(view)
        return max(0, min(target, maximum))

    def _cells_for(self, span: _TabSpan) -> int:
        """The room for *span* whole beside the marks that stay: a tab at either end has none beyond it."""
        first, last = self._span(self._placements[0]), self._span(self._placements[-1])
        return self._content_width() - MARK_CELLS * ((span != first) + (span != last))

    def _center_active(self) -> None:
        """Commit layout correction synchronously."""
        self._aligned = self._tabs.active
        destination = self._active_position()
        if destination is None:
            return
        self._tabs._highlight_active()
        strip = self._strip
        # Public immediate scrolling cancels an old animation, even at the same position.
        strip.scroll_to(x=destination, animate=False, force=True, immediate=True)
        # The marks take their cells after this; the final maximum may exceed the
        # present one by one cell. set_scroll is Textual's unvalidated API.
        strip.set_scroll(destination, None)

    def follow_selection(self) -> None:
        """Bring a new selection into view: in order with the waiting input, or at once if covered, which has none."""
        if self._available():
            self._apply_after_layout(self._center_selection)
        elif composed_live(self._host) and self._takes_space() and self._layout_is_judged():
            self._center_selection()

    def _center_selection(self) -> None:
        """Scroll to a new selection, as long as Textual's own centering takes."""
        self._aligned = self._tabs.active
        destination = self._active_position()
        if destination is not None:
            self._strip.scroll_to(x=destination, duration=0.2, force=True, immediate=True)

    def _on_scroll(self) -> None:
        if self._arrangement is not None and composed_live(self._host) and self._takes_space():
            self._update_marks()

    def scroll_wheel(self, event: events.MouseEvent, cells: int) -> None:
        """Slide the strip with the wheel over its row, where it hides a label; else leave the wheel alone."""
        if not (self._left.shown or self._right.shown):
            return
        event.stop()
        # Forced: the strip hides its overflow, so it takes no scroll of its own.
        # Also prevents a scrolling host such as the question prompt from moving
        # its body by the same wheel step.
        event.prevent_default()
        # Each deferred command scrolls immediately relative to the previous one,
        # so wheel steps queued in one frame accumulate.
        self._apply_after_layout(partial(self._apply_wheel, cells))

    def _apply_after_layout(self, action: Callable[[], None]) -> None:
        """Queue a command once; a pending layout, never a retry callback, wakes it."""
        if not self._available():
            self._pending.clear()
            return
        first = not self._pending
        self._pending.append(action)
        if first and not self._host.call_after_refresh(self._drain_pending):
            self._pending.clear()

    def _drain_pending(self) -> None:
        while self._pending:
            if not self._available():
                self._pending.clear()
                return
            if not self._layout_is_judged():
                return
            self._pending.popleft()()

    def _layout_is_judged(self) -> bool:
        """Whether the last judged layout is the current one; otherwise one is on its way and is judged then."""
        key = (self._content_width(), self._tabs.has_class("-tight"))
        return self._key == key and self._arrangement is self._list.arrange(self._list.container_size)

    def _apply_wheel(self, cells: int) -> None:
        self._strip.scroll_relative(x=cells, animate=False, force=True, immediate=True)

    def page(self, direction: Literal["left", "right"]) -> None:
        self._apply_after_layout(partial(self._apply_page, direction))

    def _apply_page(self, direction: Literal["left", "right"]) -> None:
        """Page towards *direction*: the edge-most cut tab becomes whole at that edge.

        A label that fits beside the marks that stay becomes whole. A wider one is
        revealed one page at a time, its left edge on a grapheme boundary, so no
        click skips part of a grapheme; its page is the row minus both marks,
        because both may show once the strip moves. Only at the last page, where
        just the left mark shows, may it move a cell further; a strip too narrow
        for one grapheme and its marks reaches its end instead. A click borrows the current placements
        and label content, including grapheme changes at an equal cell width.
        """
        strip = self._strip
        position = round(strip.scroll_x)
        view = strip.container_size.width
        page = self._content_width() - 2 * MARK_CELLS
        if page <= 0:
            return
        if direction == "right":
            destination = self._page_forward(position, view, page)
        else:
            destination = self._page_back(position, page)
        if destination is None or destination == position:
            return
        strip.scroll_to(x=destination, animate=False, force=True, immediate=True)

    def _tab_ending_after(self, x: int) -> _TabSpan | None:
        """The first tab whose label ends past *x*; the tabs lie in position order."""
        placements = self._placements
        index = bisect_right(placements, x, key=lambda placement: self._span(placement).label_end)
        return self._span(placements[index]) if index < len(placements) else None

    def _tab_starting_before(self, x: int) -> _TabSpan | None:
        """The last tab whose label starts before *x*."""
        placements = self._placements
        index = bisect_left(placements, x, key=lambda placement: self._span(placement).label_start)
        return self._span(placements[index - 1]) if index else None

    def _page_forward(self, position: int, view: int, page: int) -> int | None:
        """One page towards the right, never past the strip's last page."""
        target = self._tab_ending_after(position + view)
        if target is None:
            return None
        cells = self._cells_for(target)
        if target.label_end - target.label_start <= cells:
            destination = target.first_cell(cells)
        else:
            # The first grapheme not yet whole. Opening on the tab instead is worth the
            # click only if it takes another label out of the way and shows that grapheme.
            graphemes = target.graphemes()
            cut = next((grapheme for grapheme in graphemes if grapheme[1] > position + view), None)
            if cut is None:
                return None
            opens = target != self._tab_ending_after(position) and cut[1] <= target.start + page
            destination = target.start if opens else cut[0]
            if destination <= position:
                # A grapheme wider than the visible row: move past it instead of not at all.
                destination = next((start for start, _ in graphemes if start > position), target.end)
        # At the last page only the left mark shows: stop where the content ends.
        width = self._content_width()
        last = self._span(self._placements[-1])
        last_page = last.end - (width - MARK_CELLS)
        if destination <= last_page:
            return destination
        # The last page can fall inside a wide grapheme. Keep its left edge on a
        # grapheme boundary where the trailing padding still covers the last label.
        snapped = self._grapheme_floor(last_page)
        if snapped + width - MARK_CELLS >= last.label_end:
            return snapped
        return last_page

    def _page_back(self, position: int, page: int) -> int | None:
        """One page towards the left: the last tab cut on the left ends at the right edge."""
        target = self._tab_starting_before(position)
        if target is None:
            return None
        cells = self._cells_for(target)
        if target.label_end - target.label_start <= cells:
            # The whole label fits: end it at the right edge, its padding too if there is room.
            end = target.end if target.end - target.label_start <= cells else target.label_end
            # Snapped right, the row still holds the whole label: the cut label lies before it.
            return self._grapheme_ceiling(max(end - cells, 0))
        graphemes = target.graphemes()
        cut = next((grapheme for grapheme in reversed(graphemes) if grapheme[0] < position), None)
        if cut is None:
            return None
        if cut[1] - page <= target.start:
            # The tab's start already sits within a page of the cut: start there,
            # so the page still reaches the cut and the strip can reach its start.
            destination = target.start
        else:
            destination = next((start for start, _ in graphemes if start >= cut[1] - page), target.label_end)
        if destination >= position:
            # A grapheme wider than the visible row: move to the boundary before it.
            destination = cut[0]
        return max(destination, 0)

    def _grapheme_ceiling(self, position: int) -> int:
        """The first grapheme boundary at or after *position*, when it falls inside a label."""
        span = self._tab_ending_after(position)
        if span is None or span.label_start > position:
            return position
        return next((start for start, _ in span.graphemes() if start >= position), span.label_end)

    def _grapheme_floor(self, position: int) -> int:
        """The largest grapheme start at or before *position*, when it falls inside a label."""
        span = self._tab_ending_after(position)
        if span is None or span.label_start > position:
            return position
        return next((start for start, _ in reversed(span.graphemes()) if start <= position), position)


class _LayoutSelectionTabs(_WheelRow, Tabs):
    """Scroll to a new selection only behind its completed layout."""

    def _scroll_active_tab(self) -> None:
        if self._overflow is not None:
            self._overflow.follow_selection()

    def _on_resize(self, event: events.Resize | None = None) -> None:
        # Layout owns structural correction; watch_active owns selection changes.
        if event is not None:
            event.prevent_default()


class _OverflowContentTabs(ContentTabs, _LayoutSelectionTabs):
    """ContentTabs with layout-owned structural and selection scrolling."""


class _OverflowHost:
    """Forward row interactions for both public overflow hosts."""

    _overflow: _OverflowStrip | None = None
    _left_mark: TabOverflowMark
    _right_mark: TabOverflowMark

    def on_unmount(self) -> None:
        if self._overflow is not None:
            self._overflow.detach()
            self._overflow = None

    def on_tab_overflow_mark_pressed(self, event: TabOverflowMark.Pressed) -> None:
        if self._overflow is None or event.mark not in (self._left_mark, self._right_mark):
            return
        event.stop()
        self._overflow.page(event.mark.direction)


class OverflowTabbedContent(_OverflowHost, TabbedContent):
    """A TabbedContent whose tab strip shows overflow marks at its cut-off edges.

    The marks are siblings of the ``ContentTabs`` and of the ``ContentSwitcher``,
    docked in their own layer: they occupy the strip's cells without changing
    the row's or the body's size.
    """

    DEFAULT_CSS = """
    OverflowTabbedContent {
        layers: default marks;
    }
    OverflowTabbedContent > ContentTabs.-tight Tab {
        padding: 0;
    }
    """

    def __init__(
        self,
        *titles: ContentType,
        initial: str = "",
        name: str | None = None,
        id: str | None = None,
        classes: str | None = None,
        disabled: bool = False,
    ) -> None:
        super().__init__(*titles, initial=initial, name=name, id=id, classes=classes, disabled=disabled)
        self._left_mark = TabOverflowMark("left")
        self._right_mark = TabOverflowMark("right")

    def compose(self) -> ComposeResult:
        for child in super().compose():
            if isinstance(child, ContentTabs):
                active = child._first_active
                child = _OverflowContentTabs(
                    *child._tabs,
                    active=None if active is None else ContentTab.sans_prefix(active),
                    tabbed_content=self,
                )
            yield child
        yield self._left_mark
        yield self._right_mark

    def get_child_by_type(self, expect_type: type[_WidgetT]) -> _WidgetT:
        if expect_type is ContentTabs:
            return cast(_WidgetT, super().get_child_by_type(_OverflowContentTabs))
        return super().get_child_by_type(expect_type)

    def on_mount(self) -> None:
        tabs = next((child for child in self.children if isinstance(child, _OverflowContentTabs)), None)
        if (
            tabs is None
            or next(iter(tabs.query("#tabs-scroll").results()), None) is None
            or next(iter(tabs.query("#tabs-list").results()), None) is None
        ):
            # Removal prunes the strip before the tabbed content unmounts: nothing to watch.
            return
        self._overflow = _OverflowStrip(self, tabs, self._left_mark, self._right_mark)
        self._overflow.attach()


class OverflowTabs(_OverflowHost, _LayoutSelectionTabs):
    """A Tabs whose own row shows overflow marks at its cut-off edges."""

    DEFAULT_CSS = """
    OverflowTabs {
        layers: default marks;
    }
    OverflowTabs.-tight Tab {
        padding: 0;
    }
    """

    def __init__(
        self,
        *tabs: Tab | ContentType,
        active: str | None = None,
        name: str | None = None,
        id: str | None = None,
        classes: str | None = None,
        disabled: bool = False,
    ) -> None:
        super().__init__(*tabs, active=active, name=name, id=id, classes=classes, disabled=disabled)
        self._left_mark = TabOverflowMark("left")
        self._right_mark = TabOverflowMark("right")

    def compose(self) -> ComposeResult:
        yield from super().compose()
        yield self._left_mark
        yield self._right_mark

    def on_mount(self) -> None:
        if (
            next(iter(self.query("#tabs-scroll").results()), None) is None
            or next(iter(self.query("#tabs-list").results()), None) is None
        ):
            # Removal prunes the strip before the tabs unmount: nothing to watch.
            return
        self._overflow = _OverflowStrip(self, self, self._left_mark, self._right_mark)
        self._overflow.attach()

    def focus_on_click(self) -> bool:
        """Refuse focus when the click landed on a mark: clicking an arrow never moves focus."""
        point = self.app.mouse_position
        if any(mark.shown and mark.region.contains_point(point) for mark in (self._left_mark, self._right_mark)):
            return False
        return super().focus_on_click()


__all__ = [
    "OverflowTabbedContent",
    "OverflowTabs",
    "TabOverflowMark",
    "narrowest_strip_width",
]
