# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A persistent process header whose first-stage content remains adjacent siblings."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, ClassVar

from textual.events import Click
from textual.message import Message
from textual.reactive import reactive
from textual.widgets import Static

from chrys.app.tui.i18n import render_str, widget_localizer
from chrys.app.tui.widgets.chat.fold_gap import FoldGap
from chrys.app.tui.widgets.chat.fold_rows import (
    FOLDED_ARROW,
    OPEN_ARROW,
    FoldRow,
    ToolTally,
    fit_fold_row,
    fold_row_styles,
    render_resume_title,
)
from chrys.app.tui.widgets.chat.guide_fold import ProcessGuideMixin
from chrys.app.tui.widgets.chat.messages import ThinkingMessage, folds_with_turn
from chrys.app.tui.widgets.chat.process_visibility import ProcessMember
from chrys.app.tui.widgets.chat.tool_call import ToolGroup
from chrys.app.tui.widgets.chat.transcript_panel import note_fold
from chrys.foundation.i18n import MessageRef, msg

if TYPE_CHECKING:
    from rich.text import Text
    from textual.geometry import Size
    from textual.widget import Widget

_CALLS = msg("tui.chat.process.tool_calls", fallback="{count} tool call: ", plural_fallback="{count} tool calls: ")
_ACTIVITY = msg("tui.chat.process.activity", fallback="Activity")


def render_process_title(widget: Widget, tally: ToolTally, *, collapsed: bool) -> Text:
    """Render the shared process summary, keeping tool outcomes in view."""
    localizer = widget_localizer(widget)
    arrow = FOLDED_ARROW if collapsed else OPEN_ARROW
    if tally.total:
        calls = render_str(localizer, _CALLS.bind(count=tally.total))
        failed, interrupted = tally.outcomes(localizer)
        row = FoldRow(f"{arrow} {calls}", tally.count_words(localizer), failed, interrupted)
    else:
        row = FoldRow(f"{arrow} {render_str(localizer, _ACTIVITY.bind())}")
    return fit_fold_row(row, widget.content_size.width, fold_row_styles(widget, "processblock"))


class ProcessBlock(ProcessGuideMixin, FoldGap, Static, can_focus=False):
    """A turn's process header: the calls its tool groups made, by kind, and how many failed or were interrupted.

    Collapse intent survives blocking members; their terminal notifications retry it.
    """

    @dataclass
    class ToggleRequested(Message):
        block: ProcessBlock

    COMPONENT_CLASSES: ClassVar[set[str]] = {
        "processblock--detail",
        "processblock--failed",
        "processblock--interrupted",
    }

    DEFAULT_CSS = """
    ProcessBlock {
        height: auto;
        padding: 0 1 0 0;
        color: $text-muted;
        overflow: hidden;
    }
    ProcessBlock > .processblock--detail {
        color: $text-muted;
    }
    ProcessBlock > .processblock--failed {
        color: $text-error;
    }
    ProcessBlock > .processblock--interrupted {
        color: $text-warning;
    }
    """

    _resume_status = reactive[MessageRef | None](None, init=False)

    def __init__(self, members: list[ProcessMember], *, segment_index: int, tally: ToolTally) -> None:
        super().__init__()
        self.members = members
        self.segment_index = segment_index
        self.tally = tally
        """What its tool groups' calls were, kept current as they change."""
        self.collapsed = False
        self.requested_collapsed = True

    def _size_updated(self, size: Size, virtual_size: Size, container_size: Size, layout: bool = True) -> bool:
        # This fixed-height header paints at the size its parent just gave it.
        return super()._size_updated(size, virtual_size, container_size, layout=False)

    def focus_on_click(self) -> bool:
        """Keep transcript clicks in the composer, as tool and thinking headers do."""
        return False

    def guide_members(self) -> list[ProcessMember]:
        return self.members

    def ends_folded(self) -> bool:
        # Its one row heads the rows it opens to: a gap parts the first of them from it.
        return True

    def _content_rows(self, container: Size, viewport: Size, width: int) -> int:
        return 1

    @property
    def tool_count(self) -> int:
        return self.tally.total

    @property
    def blocked(self) -> bool:
        return any(
            (isinstance(member, ToolGroup) and (not member.all_complete or member.collapse_locked))
            or (isinstance(member, ThinkingMessage) and not member.foldable)
            for member in self.members
        )

    def render(self) -> Text:
        """``▸ 12 tool calls: 8 reads · 4 commands · 1 failed``, cut to the width with the outcomes kept in view.

        A turn that made no calls reads ``▸ Activity``.
        """
        if self.collapsed and self._resume_status is not None:
            return render_resume_title(self, self._resume_status)
        return render_process_title(self, self.tally, collapsed=self.collapsed)

    def set_resume_status(self, status: MessageRef | None) -> None:
        self._resume_status = status

    def try_finalize_fold(self) -> None:
        """Apply the latest intent, including after the last interactive member finishes."""
        collapsed = self.requested_collapsed and not self.blocked
        if self.is_mounted and collapsed:
            focused = self.app.focused
            if focused is not None and any(focused in member.walk_children(with_self=True) for member in self.members):
                self.screen.set_focus(None, scroll_visible=False)
        for member in self.members:
            if collapsed and folds_with_turn(member):
                member.collapsed = True
            member.set_process_hidden(collapsed)
        if self.collapsed != collapsed:
            if collapsed:
                self.clear_guide_hover()
                # Its members hide, folded as they ended or not.
                note_fold(self)
            self.collapsed = collapsed
            self.refresh(layout=False)

    def action_toggle_process(self) -> None:
        self.post_message(self.ToggleRequested(self))

    def on_click(self, event: Click) -> None:
        if self._click_guide(event):
            return
        event.prevent_default()
        event.stop()
        if self.clicked_same_cell(event) and self._process_title_at(event.screen_offset):
            self.action_toggle_process()
