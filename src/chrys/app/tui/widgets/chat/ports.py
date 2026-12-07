# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Narrow migration ports for chat transcript collaborators."""

from __future__ import annotations

from collections.abc import Callable
from fractions import Fraction
from typing import Any, Protocol, Self

from rich.text import Text
from textual._arrange import DockArrangeResult
from textual.geometry import Offset, Region, Size
from textual.timer import Timer
from textual.widget import Widget

from chrys.app.tui.widgets.chat.messages import AgentMessage, UserMessage
from chrys.app.tui.widgets.chat.tool_call import ToolGroup
from chrys.foundation.i18n import MessageRef


class TranscriptLocalizationPort(Protocol):
    """Mount-time localization used by live and replay transcript renderers."""

    def render(self, reference: MessageRef) -> str: ...


class ChatMountPort(Protocol):
    """Mounting operations exposed to staged transcript collaborators."""

    async def mount_transcript_widget(self, widget: Widget) -> bool:
        """Mount one widget and report whether it remained attached."""
        ...

    async def mount_transcript_widgets(
        self, widgets: list[Widget], *, process_failures_after: tuple[Widget, ...] = ()
    ) -> None:
        """Mount replayed entries with omitted failure boundaries anchored after existing widgets.

        Older entries may still be landing when this returns. Surfaces without
        completed-turn folding need not retain the failure boundaries.
        """
        ...

    async def remove_transcript_widget(self, widget: Widget) -> None: ...

    def call_after_refresh(self, callback: Callable[..., object], *args: Any, **kwargs: Any) -> bool: ...


class TranscriptUiPort(Protocol):
    """Temporary facade for transcript lifecycle behavior during extraction."""

    async def dismiss_welcome_for_content(self) -> None: ...

    def on_live_user_turn_started(self) -> None: ...

    def on_replay_started(self) -> None: ...

    def scroll_user_message_to_top(self, widget: Widget) -> None: ...

    def on_final_response_started(self) -> None: ...

    def schedule_anchor_sync(self) -> None: ...

    def on_status_message_mounted(self) -> None: ...

    def scroll_inline_prompt_to_top_after_refresh(self, widget: Widget) -> None: ...

    def on_inline_prompt_resized(self, group: ToolGroup | None) -> None: ...

    def after_replay_history_mounted(self) -> None: ...


class StatusCleanupPort(Protocol):
    """Mounted-child status cleanup operations."""

    async def remove_trailing_status(self, *, replacing: bool = False) -> None:
        """Remove the active status card; *replacing* when a new status card takes its place, not new output.

        A retry notice is not a replacement: the turn goes on after it, and output that follows sees only the notice.
        """
        ...

    def failed_turn_status(self) -> Widget | None:
        """Find a trailing failure past context notices, but never newer user input."""
        ...

    def preceding_content(self, widget: Widget) -> Widget | None:
        """Return the adjacent predecessor, skipping chrome but not system notices."""
        ...


class ChatWidgetQueryPort(Protocol):
    """Read-only mounted widget queries used by chat collaborators."""

    def mounted_tool_groups(self) -> list[ToolGroup]: ...

    def mounted_agent_messages(self) -> list[AgentMessage]: ...

    def mounted_user_messages(self) -> list[UserMessage]: ...

    def direct_children(self) -> list[Widget]: ...

    def last_transcript_content(self) -> Widget | None:
        """Return the last mounted chat entry, skipping persistent chrome."""
        ...

    def transcript_content_children(self) -> list[Widget]: ...


class TranscriptReadPort(ChatWidgetQueryPort, Protocol):
    """Widget queries for reading a transcript whose replay may still be landing."""

    def pending_transcript_widgets(self) -> list[Widget]:
        """Replayed entries not mounted yet, in document order."""
        ...

    def transcript_seq(self, widget: Widget) -> Fraction | None:
        """The document order of a mounted or pending transcript entry."""
        ...


class ReplayMountHost(Protocol):
    """Panel operations behind tail-first replay mounting."""

    @property
    def size(self) -> Size: ...

    def stamp_transcript_order(self, widgets: list[Widget]) -> None:
        """Stamp document order for entries that will not mount in that order."""
        ...

    async def mount_replay_batch(self, batch: list[Widget], *, before: Widget | None) -> None:
        """Mount one bounded batch, before ``before`` or below all content."""
        ...

    def transcript_entry_after(self, widget: Widget) -> Widget | None:
        """The oldest mounted entry stamped after ``widget``: the insertion point above it."""
        ...

    def can_mount_replay(self) -> bool: ...

    def report_replay_progress(self, current: int, total: int) -> None: ...

    def begin_view_hold(self) -> None: ...

    def end_view_hold(self) -> None: ...

    def scroll_to_turn(self, turn_id: str) -> None: ...

    def call_after_refresh(self, callback: Callable[..., object], *args: Any, **kwargs: Any) -> bool: ...


class ChatChromeHost(Protocol):
    """Textual/chrome effects used by future ChatPanelChrome."""

    profile_name: str
    workspace_cwd: str

    def set_border_title(self, title: Text | None) -> None: ...

    def set_border_subtitle(self, subtitle: Text | None) -> None: ...

    def border_region(self) -> Region: ...

    def has_border_subtitle(self) -> bool: ...

    def is_ask_user_interactive_target(self, target: object) -> bool: ...

    def post_title_clicked(self) -> None: ...

    def post_working_dir_clicked(self) -> None: ...


class ChatScrollHost(Protocol):
    """Textual-private scroll/layout adapter surface."""

    @property
    def scroll_y(self) -> float: ...

    @scroll_y.setter
    def scroll_y(self, value: float) -> None: ...

    @property
    def max_scroll_y(self) -> int: ...

    @property
    def size(self) -> Size: ...

    @property
    def virtual_size(self) -> Size: ...

    @property
    def scrollbar_size_horizontal(self) -> int: ...

    def call_super_arrange(self, size: Size, *, optimal: bool = False) -> DockArrangeResult: ...

    def history_layout_is_held(self) -> bool: ...

    def history_layout_is_windowed(self) -> bool: ...

    def call_super_scroll_to_region(self, region: Region, **kwargs: Any) -> Offset: ...

    def call_super_size_updated(
        self,
        size: Size,
        virtual_size: Size,
        container_size: Size,
        layout: bool,
    ) -> bool: ...

    def call_super_watch_scroll_y(self, old_value: float, new_value: float) -> None: ...

    @property
    def is_anchored(self) -> bool: ...

    def is_anchor_released(self) -> bool: ...

    def set_anchor_released(self, released: bool) -> None: ...

    def anchor(self) -> None: ...

    def set_scroll_y_reactive(self, y: float) -> None: ...

    def set_scroll_target_y_reactive(self, y: float) -> None: ...

    def set_scroll_target_y(self, y: float) -> None: ...

    def stop_scroll_y_animation(self) -> None: ...

    def set_vertical_scrollbar_position(self, y: float) -> None: ...

    def get_container_size(self) -> Size: ...

    def set_container_size(self, size: Size) -> None: ...

    def apply_held_shrink_size_update(self, size: Size, container_size: Size) -> bool: ...

    def place_fixed_scroll_button(self, result: DockArrangeResult, size: Size) -> None: ...

    def is_infrastructure(self, widget: Widget) -> bool: ...

    def bottom_spacer(self) -> Widget | None: ...

    def scroll_to_bottom_button(self) -> Widget | None: ...

    def set_screen_scroll_required_and_check_idle(self) -> None: ...

    def scroll_end(self, *, animate: bool = False, immediate: bool = False) -> object: ...

    def scroll_to_widget_top(self, widget: Widget) -> None: ...

    def call_after_refresh(self, callback: Callable[..., object], *args: Any, **kwargs: Any) -> bool: ...

    def refresh(self, *, layout: bool = False) -> Self: ...

    def set_timer(self, delay: float, callback: Callable[[], object]) -> Timer: ...
