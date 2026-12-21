# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shared base class for dismissable modal dialogs."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from typing import Any, ClassVar, TypeVar

from textual import events
from textual.actions import SkipAction
from textual.await_complete import AwaitComplete
from textual.binding import Binding
from textual.css.query import NoMatches
from textual.errors import NoWidget
from textual.screen import ModalScreen
from textual.widget import Widget
from textual.widgets import Button

from chrys.app.tui.behaviors.click_outside_dismiss import ClickOutsideDismissMixin
from chrys.app.tui.behaviors.insert_clipboard import INSERT_CLIPBOARD_BINDINGS, InsertClipboardScreenMixin
from chrys.app.tui.behaviors.right_click_copy import RightClickScreenCopyMixin
from chrys.app.tui.util.liveness import composed_live

DialogResultT = TypeVar("DialogResultT")


class BaseDialog(
    RightClickScreenCopyMixin,
    ClickOutsideDismissMixin,
    InsertClipboardScreenMixin,
    ModalScreen[DialogResultT],
):
    """Base for modal dialogs that may dismiss from a backdrop click.

    Keep this under ``screens/dialogs`` because it subclasses
    :class:`textual.screen.ModalScreen`. Non-dismissable dialogs can either
    pass ``dismiss_on_backdrop=False`` or override
    ``_allow_click_outside_dismiss`` for state-dependent gates.
    """

    # Modal screens end Textual's non-priority binding chain, so the
    # app-level Insert clipboard fallbacks must be repeated here.
    BINDINGS: ClassVar[list] = [*INSERT_CLIPBOARD_BINDINGS]

    def __init__(self, *args: Any, dismiss_on_backdrop: bool = True, **kwargs: Any) -> None:
        self._dismiss_on_backdrop = dismiss_on_backdrop
        self._deferred_dismiss: tuple[object | None] | None = None
        super().__init__(*args, **kwargs)

    def dismiss(self, result: object | None = None) -> AwaitComplete:
        """Dismiss once, running the pre-dismiss hook before first close."""
        if self._chrys_dismiss_await_complete is None:
            self._before_dismiss(result)
        return super().dismiss(result)

    @property
    def dismiss_requested(self) -> bool:
        return self._deferred_dismiss is not None or self._chrys_dismiss_await_complete is not None

    @property
    def _composed_live(self) -> bool:
        """See :func:`composed_live`."""
        return composed_live(self)

    def dismiss_when_topmost(self, result: object | None = None) -> None:
        """Retain completion while covered or mounting; never pop a screen belonging to another operation."""
        if self._chrys_dismiss_await_complete is not None:
            return
        if self._deferred_dismiss is None:
            self._deferred_dismiss = (result,)
        # Removing a dialog that is still composing mounts its widgets without their children.
        if self.is_mounted and self.is_attached and self.app.screen is self:
            (result,) = self._deferred_dismiss
            self._deferred_dismiss = None
            self.dismiss(result)
        else:
            self._on_deferred_dismiss()

    def _on_deferred_dismiss(self) -> None:
        """Hook for hiding completed content while another modal owns the stack."""

    def _on_mount(self, event: events.Mount) -> None:
        if self._deferred_dismiss is not None:
            # The dialog counts as mounted only once its mount handlers have returned.
            self.call_later(self.dismiss_when_topmost)

    def _on_screen_resume(self, event: events.ScreenResume) -> None:
        if self._deferred_dismiss is not None:
            self.dismiss_when_topmost()

    def _allow_click_outside_dismiss(self) -> bool:
        return self._dismiss_on_backdrop

    def _before_dismiss(self, _result: object | None = None) -> None:
        """Hook for subclasses that need cleanup before the modal closes."""
        return


def dismiss_rollback_layer[Result](
    dialog: BaseDialog[Result], dismiss: Callable[[object | None], AwaitComplete], result: object | None
) -> AwaitComplete:
    """Hand Enter back only when popping a rollback layer exposes the composer."""
    if dialog._chrys_dismiss_await_complete is not None:
        return dialog._chrys_dismiss_await_complete
    if not dialog.is_attached or dialog.app.screen is not dialog:
        dialog.dismiss_when_topmost(result)
        return AwaitComplete.nothing()

    complete = dismiss(result)
    if dialog.app.screen is not dialog:
        from chrys.app.tui.widgets.chrome.input_bar import InputBar

        try:
            bar = dialog.app.screen.query_one(InputBar)
        except NoMatches:
            pass
        else:
            bar.resume_after_rollback()
    return complete


class RollbackDecisionDialog[Result](BaseDialog[Result]):
    """Settle a rollback decision at input time, before queued button messages."""

    BINDINGS: ClassVar[list] = [
        Binding("tab", "move_focus(1)", show=False, priority=True),
        Binding("shift+tab", "move_focus(-1)", show=False, priority=True),
        Binding("enter", "decide", show=False, priority=True),
    ]
    _decided = False
    _pressed_target: Widget | None = None

    def dismiss(self, result: object | None = None) -> AwaitComplete:
        return dismiss_rollback_layer(self, super().dismiss, result)

    async def action_move_focus(self, direction: int) -> None:
        self._move_decision_focus(direction)

    def _move_decision_focus(self, direction: int) -> None:
        if not self._decided:
            if direction > 0:
                self.focus_next()
            else:
                self.focus_previous()

    async def action_decide(self) -> None:
        if self._decided or self._pressed_target is self:
            return
        if not isinstance(self.focused, Button):
            raise SkipAction
        self._press_decision(self.focused)

    def _press_decision(self, button: Button) -> None:
        if button.is_disabled or not button.display or self._decided:
            return
        with button.prevent(Button.Pressed):
            button.press()
        self._decide(self._button_result(button))

    def on_button_pressed(self, event: Button.Pressed) -> None:
        # Programmatic activation goes through the same single decision.
        event.prevent_default()
        event.stop()
        if not event.button.is_disabled and event.button.display:
            self._decide(self._button_result(event.button))

    def _button_result(self, button: Button) -> Result:
        raise NotImplementedError

    def _decide(self, result: Result) -> None:
        if self._decided or self.dismiss_requested:
            return
        self._decided = True
        # Keep ownership through the pressed frame, including trailing input
        # in the same batch as an Escape or a backdrop click.
        self.refresh()
        if not self.call_after_refresh(self.dismiss_when_topmost, result):
            self.dismiss_when_topmost(result)

    def _forward_event(self, event: events.Event) -> None:
        if isinstance(event, (events.MouseDown, events.MouseUp, events.Click)) and not event.is_forwarded:
            if self._decided or (isinstance(event, events.Click) and event.button != 1):
                return
            if event.button == 1:
                try:
                    target, _ = self.get_widget_at(*event.screen_offset)
                except NoWidget:
                    self._pressed_target = None
                    return
                if isinstance(event, events.MouseDown):
                    self._pressed_target = None if target.is_disabled else target
                elif target is not self._pressed_target:
                    self._pressed_target = None
                    if isinstance(event, events.Click):
                        return
                if isinstance(event, events.Click):
                    self._pressed_target = None
                if self._handle_pointer(target, event):
                    return
        super()._forward_event(event)

    def _handle_pointer(self, target: Widget, event: events.MouseDown | events.MouseUp | events.Click) -> bool:
        if isinstance(event, events.Click):
            if isinstance(target, Button):
                self._press_decision(target)
                return True
            if target is self and self._allow_click_outside_dismiss():
                self._decide(self._default_dismiss_result())
                return True
        return False


async def ask_dialog[ResultT](
    push_screen: Callable[[BaseDialog[ResultT], Callable[[ResultT | None], None]], object],
    dialog: BaseDialog[ResultT],
) -> ResultT | None:
    """Push *dialog* and wait for its result; a cancelled wait closes the dialog when it is on top."""
    result: asyncio.Future[ResultT | None] = asyncio.get_running_loop().create_future()

    def settle(value: ResultT | None) -> None:
        if not result.done():
            result.set_result(value)

    push_screen(dialog, settle)
    try:
        return await result
    finally:
        dialog.dismiss_when_topmost()
