# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Browse a scoped plugin inventory and open the selected agent's F2 settings."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING, Any, ClassVar

from rich.cells import cell_len
from rich.text import Text
from textual import on, work
from textual.containers import HorizontalGroup, Vertical, VerticalGroup, VerticalScroll
from textual.widgets import Button, Static

from chrys.app import plugin_management
from chrys.app.plugin_summary import DETAILS_COMMAND, PluginSummary
from chrys.app.tui.binding_display import CLOSE_BINDING, localized_binding
from chrys.app.tui.i18n import widget_locale_controller
from chrys.app.tui.screens.dialogs.base import BaseDialog
from chrys.app.tui.screens.dialogs.confirm import SESSION_IN_USE_OK, NoticeDialog
from chrys.foundation.i18n import msg
from chrys.foundation.i18n.formatting import sanitize_legacy_block
from chrys.foundation.models.plugins import USER_SCOPE_KEY
from chrys.foundation.platform import get_platform

if TYPE_CHECKING:
    from collections.abc import Callable
    from pathlib import Path

    from textual.app import ComposeResult

    from chrys.foundation.i18n import MessageRef

PLUGIN_TITLE = msg("tui.plugins.title", fallback="Plugins")
_MANAGE = msg("tui.plugins.manage_extensions", fallback="Manage extensions")
_CLOSE = msg("tui.plugins.close", fallback="Close")


class PluginManager(BaseDialog[str | None]):
    """Display one card per plugin and open F2 at the requested plugin."""

    HORIZONTAL_BREAKPOINTS: list[tuple[int, str]] | None = [(0, "-narrow"), (61, "-regular")]  # noqa: RUF012 - Textual declares the base as an instance attribute.
    BINDINGS: ClassVar[list] = [localized_binding("escape", "dismiss", CLOSE_BINDING)]
    DEFAULT_CSS = """
    PluginManager { align: center middle; }
    PluginManager > Vertical {
        overflow-y: hidden;
        width: 96; max-width: 96%; height: auto; max-height: 90%;
        border: round $tui-border-primary $border-opacity;
        border-title-color: $primary; border-title-style: bold;
        padding-top: 1; background: $surface;
    }
    PluginManager #plugin-list {
        height: auto; max-height: 100%; scrollbar-size-vertical: 1;
    }
    PluginManager #plugin-list > * { margin: 0 2; }
    PluginManager #plugin-list .plugin-card {
        margin: 1 2 0 2; padding: 1 2; background: $foreground 5%;
    }
    PluginManager .plugin-card:focus-within { background: $foreground 8%; }
    PluginManager .plugin-badge { width: 1fr; margin-right: 1; }
    PluginManager .plugin-actions { width: auto; }
    PluginManager .plugin-metadata { color: $text-muted; }
    PluginManager .plugin-fields { margin-top: 1; }
    PluginManager .plugin-key { margin-right: 2; max-width: 40%; color: $text-muted; }
    PluginManager .plugin-value { width: 1fr; }
    PluginManager.-narrow .plugin-heading { layout: vertical; }
    PluginManager.-narrow .plugin-actions { width: 1fr; align-horizontal: right; }
    PluginManager.-narrow Button { padding: 0; }
    PluginManager Button {
        height: 1; border: none; min-width: 12; padding: 0 1;
    }
    PluginManager .plugin-manage { margin-left: 1; }
    PluginManager #plugin-footer { margin: 1 2 0 2; }
    PluginManager #plugin-toolbar {
        dock: bottom; height: 3; padding: 1 2;
    }
    PluginManager #plugin-help { width: 1fr; color: $text-muted; }
    """

    def __init__(
        self,
        data: dict[str, Any],
        cwd: Path,
        render: Callable[[MessageRef], str],
        shortcut_route: Callable[[str], str],
        *,
        editable: bool,
        defaults: dict[str, Any] | None = None,
    ) -> None:
        super().__init__()
        self.data = data
        self.cwd = cwd
        self._render_label = render
        self._shortcut_route = shortcut_route
        self._editable = editable
        self._defaults = defaults
        self._global = {item["plugin_id"]: item for item in defaults["plugins"]} if defaults else {}

    def compose(self) -> ComposeResult:
        render = self._render_label
        with Vertical() as box:
            box.border_title = Text(render(PLUGIN_TITLE.bind()))
            with VerticalScroll(id="plugin-list"):
                header = PluginSummary(render)
                header.list_header(self.data, self.cwd)
                if self._defaults and (self._defaults.get("agent_blockers") or self._defaults.get("tool_conflicts")):
                    header.list_header(self._defaults, self.cwd)
                yield Static(header.body)
                for item in self.data["plugins"]:
                    yield from self._card(item)
                notes = PluginSummary(render).list_footer(self.data, self._defaults, include_help=False)
                if notes:
                    yield Static(notes, id="plugin-footer")
            with HorizontalGroup(id="plugin-toolbar"):
                yield Static(PluginSummary(render).plugin_help(), id="plugin-help")
                yield Button(render(_CLOSE.bind()), id="plugin-close", variant="warning", compact=True)

    def _card(self, item: dict[str, Any]) -> ComposeResult:
        render = self._render_label
        pid = item["plugin_id"]
        default = self._global.get(pid)
        can_manage = self._editable and any(
            entry.get(key)
            for entry in (item, default or {})
            for key in ("extensions", "local_extensions", "stale_extensions")
        )
        badge, metadata, fields = PluginSummary(render).plugin_item(
            item, self.data["target_scope"], self._shortcut_route, default=default, can_manage=can_manage
        )
        with VerticalGroup(classes="plugin-card", name=pid):
            with HorizontalGroup(classes="plugin-heading"):
                yield Static(badge, classes="plugin-badge")
                with HorizontalGroup(classes="plugin-actions"):
                    yield Button(
                        render(DETAILS_COMMAND.bind()),
                        name=pid,
                        classes="plugin-details",
                        compact=True,
                        variant="primary",
                    )
                    if can_manage:
                        yield Button(
                            render(_MANAGE.bind()),
                            name=pid,
                            classes="plugin-manage",
                            compact=True,
                            variant="success",
                        )
            if metadata:
                yield Static(Text(metadata), classes="plugin-metadata")
            if fields:
                key_width = max(cell_len(key) for key, _ in fields)
                with VerticalGroup(classes="plugin-fields"):
                    for key, value in fields:
                        with HorizontalGroup():
                            if key:
                                label = Static(Text(key), classes="plugin-key")
                                label.styles.width = key_width
                                yield label
                            yield Static(Text(value), classes="plugin-value")

    @on(Button.Pressed)
    def _button(self, event: Button.Pressed) -> None:
        event.stop()
        button = event.button
        if button.id == "plugin-close":
            self.dismiss()
        elif button.has_class("plugin-manage"):
            self.dismiss(button.name)
        elif button.name:
            self._details(button.name)

    @work(exclusive=True)
    async def _details(self, pid: str) -> None:
        scopes = ["user"] if self.data["target_scope"] == USER_SCOPE_KEY else ["workdir"]
        if pid in self._global:
            scopes.append("user")
        try:
            summary = PluginSummary(self._render_label)
            for scope in scopes:
                data = await asyncio.to_thread(
                    plugin_management.preview_command,
                    get_platform().config_dir,
                    self.cwd,
                    ["show", pid, "--scope", scope],
                )
                if not isinstance(data, dict):
                    return
                # With no local installation or overrides, this already describes the global plugin.
                if (
                    scope == "workdir"
                    and data["auth_scope"] == USER_SCOPE_KEY
                    and not data["target_installation"]
                    and not data["target_activation"]
                ):
                    summary.result(data, self.cwd)
                    break
                if len(scopes) > 1:
                    summary.scope_heading(scope)
                summary.result(data, self.cwd)
            body = summary.body
        except Exception as exc:
            body = Text(sanitize_legacy_block(str(exc)))
        if self.app.screen is self:
            self.app.push_screen(
                NoticeDialog(
                    title=PLUGIN_TITLE.bind(),
                    message=body,
                    message_align="left",
                    confirm_label=SESSION_IN_USE_OK.bind(),
                    cancel_label=None,
                    locale_controller=widget_locale_controller(self),
                )
            )
