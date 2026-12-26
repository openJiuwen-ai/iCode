# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shared right-click copy helpers for selectable TUI surfaces."""

from __future__ import annotations

from functools import partial
from typing import TYPE_CHECKING, Any, Literal, Protocol, cast, runtime_checkable

from textual.errors import NoWidget
from textual.events import Event, MouseDown, MouseMove
from textual.screen import Screen
from textual.widget import Widget
from textual.widgets import TextArea

from chrys.app.tui.clipboard import ClipboardApp
from chrys.app.tui.clipboard import copy_text_to_clipboards as _dispatch_copy
from chrys.app.tui.copy_messages import COPY_FAILED
from chrys.app.tui.i18n import render_str, widget_localizer

_RightClickScreenCopyBase = Screen[Any] if TYPE_CHECKING else object
# Ordinary selections dispatch like main's; a prepared expansion may narrow
# only its own terminal route, while local host fallback stays accepted.
copy_text_to_clipboards = partial(_dispatch_copy, accept_host_fallback=True)

CopyOutcome = Literal["empty", "copied", "failed", "deferred"]


class PreparedCopyPayload(Protocol):
    """A prepared clipboard write: its output text, or the notice when the whole request is refused."""

    @property
    def output(self) -> str: ...

    @property
    def notice(self) -> str | None: ...

    @property
    def max_terminal_bytes(self) -> int | None: ...

    @property
    def success_notice(self) -> str | None: ...


@runtime_checkable
class PreparedCopyProvider(Protocol):
    """A text widget that expands its selection for the clipboard before writing."""

    def prepare_copy(self, text: str, *, cut: bool = False) -> PreparedCopyPayload: ...


def _notify_copy_failed(widget: object) -> None:
    if isinstance(widget, Widget):
        widget.notify(render_str(widget_localizer(widget), COPY_FAILED.bind()), severity="error", markup=False)


def copy_selection_to_clipboards(app: ClipboardApp, widget: object, selected: str, *, cut: bool = False) -> CopyOutcome:
    """Write a widget's copy output and return the copy outcome.

    A prepared widget's output is written only after it has been expanded and
    checked; a refused preparation notifies and leaves the clipboard alone, and
    an accepted preparation with a success notice notifies once after dispatch.
    Stock Textual inputs and text areas copy the selection verbatim. A selection
    whose preparation or write fails returns ``"failed"`` after one notice, so
    callers keep the key and selection instead of treating it as empty.
    """
    if not selected:
        return "empty"
    if isinstance(widget, PreparedCopyProvider):
        prepared = widget.prepare_copy(selected, cut=cut)
        notice = prepared.notice
        if notice is not None:
            if isinstance(widget, Widget):
                widget.notify(notice, markup=False)
            return "failed"
        if prepared.max_terminal_bytes is None:
            accepted = copy_text_to_clipboards(app, prepared.output)
        else:
            accepted = copy_text_to_clipboards(app, prepared.output, max_terminal_bytes=prepared.max_terminal_bytes)
        if not accepted:
            _notify_copy_failed(widget)
            return "failed"
        if prepared.success_notice is not None and isinstance(widget, Widget):
            widget.notify(prepared.success_notice, markup=False)
        return "copied"
    if not copy_text_to_clipboards(app, selected):
        _notify_copy_failed(widget)
        return "failed"
    return "copied"


def _copy_screen_selection(screen: Screen, *, clear: bool) -> CopyOutcome:
    defer = getattr(screen, "defer_selected_text", None)
    if defer is not None and defer(
        partial(copy_screen_selection, screen, clear=clear), key=(copy_screen_selection, clear)
    ):
        return "deferred"
    selected = screen.get_selected_text()
    if not selected:
        return "empty"
    if not copy_text_to_clipboards(screen.app, selected):
        # Neither clipboard accepted the selection: keep it and notify once.
        _notify_copy_failed(screen)
        return "failed"
    if clear:
        screen.clear_selection()
    return "copied"


def copy_screen_selection(screen: Screen, *, clear: bool = False) -> CopyOutcome:
    """Copy the screen-level selected text and optionally clear it on success.

    Only ``"empty"`` means there was no selection to act on; ``"failed"`` and
    ``"deferred"`` still handled the key and keep the selection until a write
    succeeds.
    """
    return _copy_screen_selection(screen, clear=clear)


def cancel_textual_mouse_chain(screen: Screen) -> None:
    """End an interrupted gesture without synthesizing a click or clearing selected text."""
    # Textual internals: these private fields drive mouse-up selection
    # clearing and synthetic Click generation. Keep this aligned with
    # Textual's App.on_event / Screen._forward_event during upgrades.
    screen.app._mouse_down_widget = None
    screen._mouse_down_offset = None
    screen._selecting = False


def discard_detached_selection_hit(screen: Screen, event: Event) -> bool:
    """Consume mouse events that would reach a widget removed since the last layout.

    Until the next layout the screen still hits such a widget. Textual focuses what a press hits,
    and requires the widget it starts or extends a selection on to have a parent.
    """
    if event.is_forwarded or not isinstance(event, (MouseDown, MouseMove)):
        return False
    if isinstance(event, MouseDown):
        # With or without a selection on the screen, and also where no offset in the widget comes back.
        try:
            widget, _region = screen.get_widget_at(event.x, event.y)
        except NoWidget:
            return False
    elif screen._selecting:
        # Only a drag extending a selection needs the widget under a move to have a parent.
        widget, _offset = screen.get_widget_and_offset_at(event.x, event.y)
        if widget is None:
            return False
    else:
        return False
    if widget.is_attached:
        return False

    screen.clear_selection()
    cancel_textual_mouse_chain(screen)
    event.prevent_default()
    event.stop()
    return True


def _right_clicked_editor(screen: Screen, event: MouseDown) -> TextArea | None:
    """Resolve the editor under a right-click, including its scrollbars."""
    try:
        widget, _region = screen.get_widget_at(event.screen_x, event.screen_y)
    except NoWidget:
        return None
    return next((ancestor for ancestor in widget.ancestors_with_self if isinstance(ancestor, TextArea)), None)


class RightClickScreenCopyMixin(_RightClickScreenCopyBase):
    """Mixin for screens whose right-click should copy screen-selected text.

    Windows Terminal's native right-click copy is unavailable while Textual
    owns mouse reporting, so Chrys mirrors that workflow for selectable UI.
    Put this mixin before ``Screen`` / ``ModalScreen`` in the class bases so
    ``super()._forward_event`` resolves to Textual's screen implementation.
    """

    def on_mouse_down(self, event: MouseDown) -> None:
        """Copy selected screen text on right-click."""
        if event.button != 3 or _right_clicked_editor(cast(Screen, self), event) is not None:
            return
        self._handle_right_click_copy(event)

    def _handle_right_click_copy(self, event: MouseDown) -> bool:
        if event.button != 3:
            return False
        screen = cast(Screen, self)
        if _copy_screen_selection(screen, clear=True) == "empty":
            return False
        # A rejected copy keeps the selection and swallows the press, so the
        # release cannot clear what the user may try to copy again.
        cancel_textual_mouse_chain(screen)
        event.prevent_default()
        event.stop()
        return True

    def _forward_event(self, event: Event) -> None:
        """Intercept right-click copy before Textual mutates selection state."""
        screen = cast(Screen, self)
        # Ahead of the detached-widget check, so a right-click over a widget just removed still copies.
        if isinstance(event, MouseDown) and not event.is_forwarded and event.button == 3:
            editor = _right_clicked_editor(screen, event)
            if editor is None:
                if self._handle_right_click_copy(event):
                    return
            elif editor.is_attached and screen.app.mouse_captured is None:
                # Textual starts a new screen selection before delivering the
                # press. Give the editor the existing selection first.
                handle_copy = getattr(editor, "handle_right_click_copy", None)
                if handle_copy is not None and handle_copy(event):
                    return
        if discard_detached_selection_hit(screen, event):
            return
        super()._forward_event(event)

    def _copy_selected_text(self, *, clear: bool = False) -> CopyOutcome:
        return copy_screen_selection(cast(Screen, self), clear=clear)


def copy_text_area_or_screen_selection(text_area: TextArea, *, clear: bool = False) -> CopyOutcome:
    """Copy a text-area selection, falling back to the owning screen selection."""
    selected = text_area.selected_text
    if selected:
        outcome = copy_selection_to_clipboards(text_area.app, text_area, selected)
        if clear and outcome == "copied":
            _, end = text_area.selection
            text_area.selection = type(text_area.selection).cursor(end)
        return outcome
    return copy_screen_selection(text_area.screen, clear=clear)


def handle_text_area_right_click_copy(text_area: TextArea, event: MouseDown) -> bool:
    """Copy selected text for a text-area right-click and consume a handled press.

    The selection is resolved once: a text-area selection first, otherwise the
    screen selection (which may defer extraction while cold history mounts).
    Only a truly empty selection lets the press through.
    """
    if event.button != 3:
        return False
    if copy_text_area_or_screen_selection(text_area, clear=True) == "empty":
        return False
    # A rejected copy keeps the selection and swallows the press, so Textual
    # does not move the cursor or start a new selection over it.
    cancel_textual_mouse_chain(text_area.screen)
    event.prevent_default()
    event.stop()
    return True
