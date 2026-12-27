# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Current chat's delegations, one clickable line per run."""

from __future__ import annotations

from time import monotonic
from typing import TYPE_CHECKING, ClassVar

from rich.cells import cell_len
from rich.segment import Segment
from rich.style import Style
from rich.text import Text
from textual.geometry import Region, Size
from textual.scroll_view import ScrollView
from textual.strip import Strip

from chrys.app.tui.i18n import render_str
from chrys.app.tui.util.formatting import elide_end
from chrys.app.tui.util.visibility import is_widget_shown_on_active_screen
from chrys.app.tui.widgets.chat.delegations import Delegation, SubAgentOpened
from chrys.app.tui.widgets.chat.tool_call import fmt_duration
from chrys.app.tui.widgets.sidebar.background_tasks import one_line, over_border_link
from chrys.foundation.i18n import MessageRef, msg
from chrys.foundation.i18n.formatting import format_message

if TYPE_CHECKING:
    from textual.events import Click, MouseMove
    from textual.timer import Timer

    from chrys.app.tui.i18n import LocaleController

_TITLE = msg("tui.sidebar.sub_agents.title", fallback="Subagents")
_RUNNING = msg("tui.sidebar.sub_agents.running", fallback="{count} running", plural_fallback="{count} running")
_PAUSED = msg("tui.sidebar.sub_agents.paused", fallback="{count} paused", plural_fallback="{count} paused")
_STOPPING = msg("tui.sidebar.sub_agents.stopping", fallback="{count} stopping", plural_fallback="{count} stopping")
_EMPTY = msg("tui.sidebar.sub_agents.empty", fallback="No subagent tasks")
_IDLE = msg("tui.sidebar.sub_agents.idle", fallback="No active tasks")
_HIDE = msg("tui.sidebar.sub_agents.hide", fallback="Hide ended")
_SHOW = msg("tui.sidebar.sub_agents.show", fallback="Show ended")

_ICONS = {
    "running": "●",
    "paused": "▪",
    "stopping": "■",
    "failed": "✗",
    "cancelled": "■",
    "completed": "✓",
    "unknown": "○",
}


class SubAgentList(ScrollView, can_focus=False):
    """Paint just the viewport, ticking only its active prefix while the page is visible."""

    COMPONENT_CLASSES: ClassVar[set[str]] = {"sub-agents--active", "sub-agents--hover", "sub-agents--muted"}

    DEFAULT_CSS = """
    SubAgentList {
        height: 1fr;
        width: 100%;
        border: round $tui-border-primary-darken-3 $inner-border-opacity;
        border-title-color: $text-muted;
        border-title-style: bold;
        border-subtitle-align: right;
        border-subtitle-color: $text-muted;
        scrollbar-size: 1 1;
        overflow-x: hidden;
        background: transparent;
    }
    SubAgentList > .sub-agents--active { color: $warning; }
    SubAgentList > .sub-agents--hover { background: $primary 30%; }
    SubAgentList > .sub-agents--muted { color: $text-muted; }
    """

    def __init__(self, *, locale_controller: LocaleController | None = None) -> None:
        super().__init__()
        self._locale_controller = locale_controller
        self._rows: list[Delegation] = []
        self._active_count = 0
        self._collapsed = False
        self._hovered = ""
        self._link = ""
        self._timer: Timer | None = None
        self._visible = False

    def _text(self, reference: MessageRef) -> str:
        controller = self._locale_controller
        return format_message(reference) if controller is None else render_str(controller.localizer, reference)

    def on_mount(self) -> None:
        self._timer = self.set_interval(1, self._tick, pause=True)
        self.refresh_localization()

    def on_show(self) -> None:
        self._visible = True
        self._sync_timer()
        self.refresh()

    def on_hide(self) -> None:
        self._visible = False
        self._sync_timer()

    def _sync_timer(self) -> None:
        if self._timer is not None:
            if self._visible and self._active_count:
                self._timer.resume()
            else:
                self._timer.pause()

    def _tick(self) -> None:
        first = self.scroll_offset.y
        count = min(self._active_count - first, self.scrollable_content_region.height)
        if count > 0 and is_widget_shown_on_active_screen(self):
            self.refresh_lines(first, count)

    def set_runs(self, runs: tuple[Delegation, ...]) -> None:
        if not runs or (self._rows and self._rows[0].session_id != runs[0].session_id):
            self._collapsed = False
            self.scroll_home(animate=False)
        self._rows = sorted(runs, key=lambda r: (not r.active, r.started if r.active else -r.ended))
        self._active_count = sum(run.active for run in runs)
        self.refresh_localization()
        self._sync_timer()

    def refresh_localization(self) -> None:
        self.on_leave()
        active = self._rows[: self._active_count]
        counts = []
        for status, label in (("running", _RUNNING), ("paused", _PAUSED), ("stopping", _STOPPING)):
            if n := sum(run.status == status for run in active):
                counts.append(self._text(label.bind(count=n)))
        title = self._text(_TITLE.bind())
        self.border_title = Text(f"{title} ({' · '.join(counts)})" if counts else title)
        self._link = self._text((_SHOW if self._collapsed else _HIDE).bind()) if len(active) < len(self._rows) else ""
        self.border_subtitle = Text(self._link, style="underline") if self._link else None
        self.virtual_size = Size(0, len(active) if self._collapsed else len(self._rows))
        self.refresh()

    def reveal(self, run_id: str) -> None:
        """Keep the source row in view when the run changed position under its detail."""
        index = next((i for i, r in enumerate(self._rows) if r.run_id == run_id), None)
        if index is not None and index < self.virtual_size.height:
            self.scroll_to_region(Region(0, index, 1, 1), animate=False, force=True)

    def render_line(self, y: int) -> Strip:
        width, height = self.scrollable_content_region.size
        index = self.scroll_offset.y + y
        base = self.visual_style.rich_style
        if not self.virtual_size.height and y == height // 2:
            text = elide_end(self._text((_IDLE if self._rows else _EMPTY).bind()), width)
            label = " " * max(0, (width - cell_len(text)) // 2) + text
            return Strip([Segment(label, self.get_component_rich_style("sub-agents--muted"))]).adjust_cell_length(
                width, base
            )
        if not 0 <= index < self.virtual_size.height:
            return Strip.blank(width, base)
        run = self._rows[index]
        if run.run_id == self._hovered:
            base += self.get_component_rich_style("sub-agents--hover").background_style
        base += Style.from_meta({"sub_agent": run.run_id})
        active = Style(color=self.get_component_rich_style("sub-agents--active").color)
        muted = Style(dim=True)
        icon = "○" if run.cancel_source == "parent" else _ICONS[run.status]
        tint = (
            active
            if run.active
            else {"completed": Style(color="green"), "failed": Style(color="red")}.get(run.status, muted)
        )
        status = self._text(run.label)
        room = width - cell_len(status) - 5
        if room < 0:
            return Strip([Segment(elide_end(status, width), base + tint)]).adjust_cell_length(width, base)
        elapsed = fmt_duration(max(0, int((monotonic() - run.started) * 1000)) if run.active else run.duration_ms)
        # Match the approval link and detail even when sibling tasks have the same prefix.
        identity = elide_end(one_line(run.short_id), room)
        remaining = room - cell_len(identity)
        duration = f"{elapsed} " if remaining >= cell_len(elapsed) + 14 else ""
        column = remaining - cell_len(duration)
        label = elide_end(f" {run.summary or one_line(run.alias)}", column)
        return Strip(
            [
                Segment(f" {icon} ", base + tint),
                Segment(identity, base + muted),
                Segment(label + " " * (column - cell_len(label) + 1), base),
                Segment(f"{duration}{status} ", base + (active if run.active else muted)),
            ]
        )

    def on_click(self, event: Click) -> None:
        if over_border_link(self, event, self._link):
            event.stop()
            self._collapsed = not self._collapsed
            self.refresh_localization()
        elif run_id := event.style.meta.get("sub_agent"):
            # Resolve the ID the user saw, even if settlement has just reordered the rows.
            event.stop()
            self.post_message(SubAgentOpened(run_id, from_sidebar=True))

    def on_mouse_move(self, event: MouseMove) -> None:
        run_id = event.style.meta.get("sub_agent", "")
        pointer = "pointer" if run_id or over_border_link(self, event, self._link) else "default"
        if pointer != self.styles.pointer:
            self.styles.pointer = pointer
        if run_id != self._hovered:
            self._hovered = run_id
            run = next((r for r in self._rows if r.run_id == run_id), None) if run_id else None
            self.tooltip = Text(f"{one_line(run.alias)} · {run.run_id}\n{run.summary}") if run else None
            self.refresh()

    def watch_scroll_y(self, old_value: float, new_value: float) -> None:
        super().watch_scroll_y(old_value, new_value)
        self.on_leave()

    def on_leave(self) -> None:
        if self._hovered:
            self._hovered = ""
            self.tooltip = None
            self.refresh()
