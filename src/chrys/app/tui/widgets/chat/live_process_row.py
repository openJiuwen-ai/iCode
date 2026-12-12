# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A temporary one-line view of the current activity in a running process."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, ClassVar

from rich.text import Span, Text
from textual.events import Click
from textual.message import Message
from textual.widgets import Static

from chrys.app.tui.util.visibility import is_widget_shown_on_active_screen
from chrys.app.tui.widgets.chat.fold_gap import FOLD_GAP_ROWS, FoldGap
from chrys.app.tui.widgets.chat.fold_rows import FOLDED_ARROW, ToolTally, render_resume_title
from chrys.app.tui.widgets.chat.guide_fold import ProcessGuideMixin
from chrys.app.tui.widgets.chat.messages import AgentMessage, SystemMessage, ThinkingMessage
from chrys.app.tui.widgets.chat.process_block import render_process_title
from chrys.app.tui.widgets.chat.process_visibility import LiveStatus
from chrys.app.tui.widgets.chat.tool_call import ToolGroup
from chrys.app.tui.widgets.loading import RunningTitle

if TYPE_CHECKING:
    from collections.abc import Callable

    from textual.geometry import Size
    from textual.widget import Widget

    from chrys.foundation.i18n import MessageRef

type LiveProcessMember = AgentMessage | ThinkingMessage | ToolGroup


class LiveProcessRow(ProcessGuideMixin, RunningTitle, FoldGap, Static, can_focus=False):
    """Show the latest activity or pending reply progress while closed, and a tally above the members while open."""

    @dataclass
    class ToggleRequested(Message):
        row: LiveProcessRow

    SHIMMER_COMPONENT: ClassVar[str] = "toolgrouptitle--shimmer"
    COMPONENT_CLASSES: ClassVar[set[str]] = {
        "processblock--detail",
        "processblock--failed",
        "processblock--interrupted",
        "liveprocessrow--thought",
        "liveprocessrow--reply",
        "liveprocessrow--text",
        "toolgrouptitle--detail",
        "toolgrouptitle--running",
        "toolgrouptitle--failed",
        SHIMMER_COMPONENT,
    }
    DEFAULT_CSS = """
    LiveProcessRow {
        height: auto;
        padding: 0 1 0 0;
        color: $text-muted;
        overflow: hidden;
    }
    LiveProcessRow > .processblock--detail { color: $text-muted; }
    LiveProcessRow > .processblock--failed { color: $text-error; }
    LiveProcessRow > .processblock--interrupted { color: $text-warning; }
    LiveProcessRow > .liveprocessrow--thought { color: $text-primary; }
    LiveProcessRow > .liveprocessrow--reply { color: $text-success; }
    LiveProcessRow > .liveprocessrow--text { color: $text; }
    LiveProcessRow > .toolgrouptitle--detail { color: $text-warning; }
    LiveProcessRow > .toolgrouptitle--running { color: $text-muted; }
    LiveProcessRow > .toolgrouptitle--failed { color: $text-error; }
    LiveProcessRow > .toolgrouptitle--shimmer { color: $text; }
    """

    def __init__(
        self, occurrence: Callable[[Widget], int | None], resume_status: Callable[[LiveProcessRow], MessageRef | None]
    ) -> None:
        super().__init__()
        self._occurrence = occurrence
        self._resume_status = resume_status
        self.collapsed = True
        self.members: list[LiveProcessMember] = []
        self.notices: set[SystemMessage] = set()
        self.tally = ToolTally()
        self._group_tallies: dict[ToolGroup, ToolTally] = {}
        self.settled = False
        self.sealed_before_injection = False
        self.summarized = False
        self.stopped_members: set[LiveProcessMember] = set()
        """Members carried over from the stopped title, until removed from this row."""
        self.answering: AgentMessage | None = None
        """The pending preview alongside this segment's members."""
        self._status: LiveStatus | None = None
        self._last_painted_title: tuple[str, tuple[Span, ...]] | None = None

    @property
    def resumed(self) -> bool:
        """Only stopped steps remain, so the row reads as it did before Continue."""
        return bool(self.stopped_members) and len(self.stopped_members) == len(self.members)

    @property
    def latest(self) -> LiveProcessMember | None:
        return self.members[-1] if self.members else None

    def focus_on_click(self) -> bool:
        return False

    def guide_members(self) -> list[LiveProcessMember]:
        if self.answering is not None and self.answering.is_provisional:
            return [*self.members, self.answering]
        return self.members

    def ends_folded(self) -> bool:
        return True

    def takes_fold_gap(self) -> bool:
        return True

    def _content_rows(self, container: Size, viewport: Size, width: int) -> int:
        return 1 + (FOLD_GAP_ROWS if self.gap_above else 0)

    def _size_updated(self, size: Size, virtual_size: Size, container_size: Size, layout: bool = True) -> bool:
        # The layout that measured the gap already placed this row.
        return super()._size_updated(size, virtual_size, container_size, layout=False)

    def set_group_tally(self, group: ToolGroup, tally: ToolTally | None) -> None:
        """Replace one group's contribution, including late results after this row settles."""
        previous = self._group_tallies.get(group)
        if previous == tally:
            return
        if previous is not None:
            self.tally -= previous
        if tally is None:
            self._group_tallies.pop(group)
        else:
            self._group_tallies[group] = tally
            self.tally += tally
        if self.summarized or not self.collapsed:
            self.refresh(layout=False)

    def status_member(self) -> LiveProcessMember | None:
        latest = self.latest
        answer = self.answering
        if self.settled or answer is None or not answer.is_provisional:
            return latest
        if latest is None or (self._occurrence(answer) or 0) > (self._occurrence(latest) or 0):
            return answer
        return latest

    def update_status(self, *, resample: bool = False) -> None:
        member = self.status_member()
        if not self.settled or resample:
            self._status = member.live_status() if member is not None else None
        animating = member is not None and not self.settled and member.live_status_animates
        self.set_running(self.collapsed and not self.summarized and animating and self._resume_status(self) is None)
        self.refresh(layout=False)

    def automatic_refresh(self) -> None:
        if is_widget_shown_on_active_screen(self):
            line = self._render_title()
            if (line.plain, tuple(line.spans)) != self._last_painted_title:
                self.refresh(layout=False)
        if not (self._animating and self._composited):
            self._sync_timer()

    def render(self) -> Text:
        line = self._render_title()
        self._last_painted_title = (line.plain, tuple(line.spans))
        return Text.assemble(self.gap_text(), "\n", line) if self.gap_above else line

    def _render_title(self) -> Text:
        if self.collapsed and (status := self._resume_status(self)) is not None:
            return render_resume_title(self, status)
        if not self.collapsed or self.summarized or self._status is None:
            return render_process_title(self, self.tally, collapsed=self.collapsed)
        width = self.content_size.width
        text = self._status(self, max(width - 2, 0), self._work_running)
        line = Text.assemble(f"{FOLDED_ARROW} ", text)
        if width:
            line.truncate(width, overflow="ellipsis")
        return line

    def on_click(self, event: Click) -> None:
        if self._click_guide(event):
            return
        event.prevent_default()
        event.stop()
        if self.clicked_same_cell(event) and self._process_title_at(event.screen_offset):
            self.post_message(self.ToggleRequested(self))
