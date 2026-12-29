# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""SandboxIndicator — the file-access sandbox's state, in the footer row.

Always shown when the sandbox was requested, so "requested but not active" can
never go unnoticed; hidden when the sandbox is simply off.
"""

from __future__ import annotations

from typing import ClassVar

from rich.text import Text

from chrys.app.tui.i18n import render_str, widget_locale_controller, widget_localizer
from chrys.app.tui.widgets.selection import NonSelectableStatic
from chrys.foundation import guard
from chrys.foundation.i18n import MessageDef, msg

# Use one glyph for active protection so the footer keys keep their room.
# Trouble states spell themselves out.
_ACTIVE = msg("tui.sandbox.indicator.active", fallback="🛡")
_DEGRADED = msg("tui.sandbox.indicator.degraded", fallback="🛡 Sandbox: degraded")
_OFF = msg("tui.sandbox.indicator.off", fallback="⚠ Sandbox NOT active")
_TOOLTIP_STATE = msg("tui.sandbox.indicator.tooltip_state", fallback="File-access sandbox: {state} ({mechanism})")
_LABELS = {
    "active": (_ACTIVE, "sandbox-indicator--active"),
    "degraded": (_DEGRADED, "sandbox-indicator--degraded"),
    "requested-not-active": (_OFF, "sandbox-indicator--off"),
}


def sandbox_label(status: guard.GuardStatus) -> MessageDef | None:
    entry = _LABELS.get(status.label())
    return entry[0] if entry else None


class SandboxIndicator(NonSelectableStatic):
    """``🛡`` while confined; a spelled-out warning when requested but degraded or off."""

    COMPONENT_CLASSES: ClassVar[set[str]] = {
        "sandbox-indicator--active",
        "sandbox-indicator--degraded",
        "sandbox-indicator--off",
    }

    DEFAULT_CSS = """
    SandboxIndicator {
        width: auto;
        max-width: 100%;
        height: 1;
        padding: 0 1;
        background: $footer-item-background;
        text-wrap: nowrap;
    }
    SandboxIndicator > .sandbox-indicator--active {
        color: $success;
    }
    SandboxIndicator > .sandbox-indicator--degraded {
        color: $warning;
        text-style: bold;
    }
    SandboxIndicator > .sandbox-indicator--off {
        color: $error;
        text-style: bold;
    }
    """

    def on_mount(self) -> None:
        self._shown: tuple[str, str, tuple[str, ...]] | None = None
        self._locale_controller = widget_locale_controller(self)
        if self._locale_controller is not None:
            self._locale_controller.register_surface(self)
        self.refresh_state()
        # The state changes rarely (a lost broker, a degraded start); the tick
        # repaints only when it did.
        if guard.current().active:
            self.set_interval(2.0, self.refresh_state)

    def on_unmount(self) -> None:
        if self._locale_controller is not None:
            self._locale_controller.unregister_surface(self)

    def refresh_localization(self) -> None:
        self._shown = None
        self.refresh_state()

    def refresh_state(self) -> None:
        status = guard.status()
        key = (status.label(), status.mechanism, tuple(status.reasons[-3:]))
        if key == self._shown:
            return
        self._shown = key
        entry = _LABELS.get(status.label())
        self.display = entry is not None
        if entry is None:
            return
        definition, component = entry
        localizer = widget_localizer(self)
        self.update(Text(render_str(localizer, definition.bind()), style=self.get_component_rich_style(component)))
        lines = [render_str(localizer, _TOOLTIP_STATE.bind(state=status.label(), mechanism=status.mechanism or "-"))]
        lines += [f"• {reason}" for reason in status.reasons[-3:]]
        self.tooltip = "\n".join(lines)
