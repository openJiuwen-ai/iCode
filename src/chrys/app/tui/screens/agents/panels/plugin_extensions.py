# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Plugin attachments are individually confirmed transactions outside the agent YAML draft."""

from __future__ import annotations

import asyncio
from functools import partial
from pathlib import Path
from typing import TYPE_CHECKING, ClassVar

from rich.text import Text
from textual import on
from textual._path import CSSPathType
from textual.containers import HorizontalGroup, VerticalGroup, VerticalScroll
from textual.widgets import Button, Label

from chrys.app.tui.i18n import render_str, widget_locale_controller, widget_localizer
from chrys.app.tui.screens.dialogs import confirm as confirm_module
from chrys.app.tui.screens.dialogs.confirm import NoticeDialog
from chrys.app.tui.util.liveness import composed_live
from chrys.app.tui.util.removal import remove_children_shielded
from chrys.app.tui.util.rich_style import rich_style_from_textual_color
from chrys.app.tui.util.visibility import is_widget_displayed_on_active_screen
from chrys.foundation import platform
from chrys.foundation.branding import APP_COMMAND
from chrys.foundation.i18n import msg
from chrys.foundation.i18n.formatting import sanitize_legacy_scalar

if TYPE_CHECKING:
    from collections.abc import Callable

    from textual.app import ComposeResult
    from textual.widget import Widget

    from chrys.app.plugin_extensions import ExtensionListing, ExtensionMount
    from chrys.app.plugin_management import Preview, ToolContext
    from chrys.foundation.models.plugins import ScopeKind
    from chrys.service.plugins.resolver import EffectivePluginStatus

_TITLE = msg("tui.agent_config.plugins.title", fallback="Plugin Extensions · {agent}")
_DIRECTORY = msg("tui.agent_config.plugins.directory", fallback="Current directory")
_GLOBAL = msg("tui.agent_config.plugins.global", fallback="Global defaults")
_HERE_ON = msg("tui.agent_config.plugins.here_on", fallback="Enable here")
_HERE_OFF = msg("tui.agent_config.plugins.here_off", fallback="Disable here")
_GLOBAL_ON = msg("tui.agent_config.plugins.global_on", fallback="Enable globally")
_GLOBAL_OFF = msg("tui.agent_config.plugins.global_off", fallback="Disable globally")
_DEFAULT_ON = msg("tui.agent_config.plugins.default_on", fallback="Default on")
_DEFAULT_OFF = msg("tui.agent_config.plugins.default_off", fallback="Default off")
_LOCAL_ON = msg("tui.agent_config.plugins.local_on", fallback="Enabled in this directory")
_GLOBAL_HINT = msg(
    "tui.agent_config.plugins.global_hint",
    fallback="Global changes may require reauthorization in directories with their own settings.",
)
_SAVE_HINT = msg("tui.agent_config.plugins.save_hint", fallback="Confirm to save immediately. Close F2 to reload.")
_SOURCE_USER = msg("tui.agent_config.plugins.source_user", fallback="Installed globally")
_SOURCE_LOCAL = msg("tui.agent_config.plugins.source_local", fallback="Installed in this directory")
_EMPTY = msg(
    "tui.agent_config.plugins.empty",
    fallback="No installed plugins here provide extensions. Use /plugins to view installed plugins.",
)
_LOADING = msg("tui.agent_config.plugins.loading", fallback="Checking installed plugins…")
_SAVED = msg("tui.agent_config.plugins.saved", fallback="Save this agent before managing its plugin extensions.")
_SUB_AGENT = msg(
    "tui.agent_config.plugins.sub_agent",
    fallback="This agent only runs as a sub-agent. Use {command} plugin configure to manage its extensions.",
)
_SHADOWED = msg("tui.agent_config.plugins.shadowed", fallback="Edit this version under global defaults.")
_SOURCE_CHANGED = msg(
    "tui.agent_config.plugins.source_changed",
    fallback="The global plugin source changed. Review {command} to clear all settings and bindings for this plugin in this directory and resume global defaults.",
)
_NEEDS_GLOBAL = msg(
    "tui.agent_config.plugins.needs_global", fallback="Enable the plugin or its extension under global defaults first."
)
_DISABLED_EMPTY = msg(
    "tui.agent_config.plugins.disabled_empty",
    fallback="Plugin disabled. First attach the extension with {attach}, then run {enable}.",
)
_DISABLED = msg("tui.agent_config.plugins.disabled", fallback="Plugin disabled. Run {command} to enable it first.")
_INACTIVE = msg("tui.agent_config.plugins.inactive", fallback="Saved but inactive")
_STALE_GLOBAL = msg(
    "tui.agent_config.plugins.stale_global",
    fallback="This global binding is no longer valid. Choose Remove next to the extension before enabling it again.",
)
_BLOCKED = msg("tui.agent_config.plugins.blocked", fallback="Plugin blocked")
_DAMAGED = msg("tui.agent_config.plugins.damaged", fallback="Plugin damaged")
_STALE = msg("tui.agent_config.plugins.stale", fallback="Extension no longer available")
_ON = msg("tui.agent_config.plugins.on", fallback="Enabled")
_OFF = msg("tui.agent_config.plugins.off", fallback="Off")
_INHERITED = msg("tui.agent_config.plugins.inherited", fallback="Enabled by global default")
_HIDDEN = msg("tui.agent_config.plugins.hidden", fallback="Off in this directory")
_ENABLE = msg("tui.agent_config.plugins.enable", fallback="Enable")
_DISABLE = msg("tui.agent_config.plugins.disable", fallback="Disable")
_RESUME = msg("tui.agent_config.plugins.resume", fallback="Use default")
_REMOVE = msg("tui.agent_config.plugins.remove", fallback="Remove")
_ATTACH = msg("tui.agent_config.plugins.attach", fallback="Enable this extension for this agent?")
_DETACH = msg("tui.agent_config.plugins.detach", fallback="Disable this extension for this agent?")
_CLEANUP = msg("tui.agent_config.plugins.cleanup", fallback="Remove the inactive extension from this agent?")
_HIDE = msg("tui.agent_config.plugins.hide", fallback="Disable the global extension only in this directory?")
_RESTORE = msg("tui.agent_config.plugins.restore", fallback="Use the global default in this directory?")
_RECONFIRM = msg("tui.agent_config.plugins.reconfirm", fallback="Reauthorize")
_RECONFIRM_TITLE = msg(
    "tui.agent_config.plugins.reconfirm_title", fallback="Authorize this plugin again for the current directory?"
)
_INHERITED_INPUT = msg(
    "tui.agent_config.plugins.inherited_input",
    fallback="Restore the file or correct the directory input. If the global value is valid, use {command} with the input name to resume inheritance.",
)
_SHARED_INPUT = msg(
    "tui.agent_config.plugins.shared_input",
    fallback="Another binding still needs this input. Restore the file, or run {command} to disable the plugin for all agents in this scope before removing bindings.",
)
_FAILED = msg("tui.agent_config.plugins.failed", fallback="Could not change the plugin extension")


_REVIEW_DETAILS = msg("tui.plugins.review_details", fallback="Technical details")
_REVIEW_BACK = msg("tui.plugins.review_back", fallback="Back to summary")


class _ConfirmMount(NoticeDialog):
    """Keep the agent editor covered until the confirmed operation has finished."""

    CSS_PATH: ClassVar[CSSPathType | None] = [
        str(Path(confirm_module.__file__).with_name(name)) for name in ("confirm.tcss", "notice.tcss")
    ]

    def __init__(
        self, owner: PluginExtensions, row: ExtensionMount, preview: Preview, restored: EffectivePluginStatus | None
    ) -> None:
        from chrys.app.plugin_summary import PluginSummary

        self._applying = False
        self.preview = preview
        self.owner = owner
        render = partial(render_str, widget_localizer(owner))
        self._overview = PluginSummary(render).extension_change(preview, row, owner.agent_name, restored)
        # Reauthorization already shows the full plugin plan, including other agents.
        details = PluginSummary(render)
        if row.status != "reconfirm":
            details.line(f"chat:{owner.agent_name}  →  {row.plugin}:{row.component}", heading=True)
            details.preview(preview, restored=restored)
        self._details = details.body
        title, confirm = _ACTIONS[row.action(owner.agent_name, restored)]
        super().__init__(
            title=title.bind(),
            message=self._overview,
            confirm_label=confirm.bind(),
            alternate_label=_REVIEW_DETAILS.bind() if self._details else None,
            message_align="left",
            default_cancel=True,
            locale_controller=widget_locale_controller(owner),
        )

    @on(Button.Pressed, "#confirm-alternate")
    def _toggle_details(self, event: Button.Pressed) -> None:
        event.stop()
        event.prevent_default()
        if self._applying:
            return
        show_details = self._message_value is self._overview
        self._message_value = self._details if show_details else self._overview
        self._alternate_label_message = (_REVIEW_BACK if show_details else _REVIEW_DETAILS).bind()
        self.refresh_localization()
        self.query_one("#notice-scroll", VerticalScroll).scroll_home(animate=False)

    def action_cancel(self) -> None:
        if not self._applying:
            super().action_cancel()

    def _allow_click_outside_dismiss(self) -> bool:
        return not self._applying

    @on(Button.Pressed, "#confirm-yes")
    async def _apply_attachment(self, event: Button.Pressed) -> None:
        event.prevent_default()
        event.stop()
        if self.dismiss_requested or self.app.screen is not self:
            return
        self._applying = True
        for button in self.query(Button):
            button.disabled = True
        try:
            await self.preview.confirm(self.owner.config_dir)
        except Exception as exc:
            self.owner.report_error(exc)
        else:
            self.owner.on_applied()
        self.dismiss_when_topmost(True)


_ACTIONS = {
    "reconfirm": (_RECONFIRM_TITLE, _RECONFIRM),
    "remove": (_CLEANUP, _REMOVE),
    "hide": (_HIDE, _DISABLE),
    "restore": (_RESTORE, _RESUME),
    "fallback": (_RESTORE, _RESUME),
    "detach": (_DETACH, _DISABLE),
    "attach": (_ATTACH, _ENABLE),
}


class _MountButton(Button):
    """Preview a change without optimistically changing the displayed state."""

    def __init__(
        self, listing: ExtensionListing, row: ExtensionMount, label: str, *, disabled: bool, reset: bool
    ) -> None:
        self.listing = listing
        self.row = row
        self.focus_key = (listing.scope, row.plugin, row.component, reset)
        super().__init__(label, disabled=disabled, variant="warning" if row.checked else "primary")


class _MountActions(HorizontalGroup):
    """Keep the scope labels visible even when the sidebar leaves little room."""

    def on_resize(self) -> None:
        width = sum(button.get_content_width(self.size, self.app.size) for button in self.children)
        self.set_class(width + 1 > self.size.width, "-stacked")


class PluginExtensions(VerticalScroll):
    """One card per plugin, with separate actions for this directory and global defaults."""

    DEFAULT_CSS = """
    PluginExtensions {
        padding: 1 0 0 2;
        scrollbar-size-vertical: 1;
    }
    PluginExtensions #plugin-extensions { padding-right: 1; }
    PluginExtensions Label {
        width: 1fr;
        height: auto;
        text-wrap: wrap;
        text-overflow: fold;
    }
    PluginExtensions .plugin-title {
        color: $secondary;
        text-style: bold;
    }
    PluginExtensions .plugin-detail {
        color: $text-muted;
    }
    PluginExtensions .plugin-row {
        height: auto;
        margin-top: 1;
        padding: 1;
        background: $foreground 5%;
    }
    PluginExtensions .plugin-actions { width: auto; }
    PluginExtensions.-tight .plugin-heading { layout: vertical; }
    PluginExtensions.-tight .plugin-actions { width: 1fr; align-horizontal: right; }
    PluginExtensions .plugin-actions Button:last-child { margin-left: 1; }
    PluginExtensions.-tight .plugin-actions.-stacked { layout: vertical; }
    PluginExtensions.-tight .plugin-actions.-stacked Button { width: 1fr; margin: 0; }
    PluginExtensions.-tight { padding: 1 0; }
    PluginExtensions.-tight .plugin-row { padding: 1 0; }
    """

    def __init__(
        self,
        name: str,
        profile_id: str,
        cwd: str | None,
        *,
        sub_agent_only: bool,
        plugin_id: str = "",
        context: ToolContext | None = None,
        read_only: bool,
        on_applied: Callable[[], None],
    ) -> None:
        super().__init__()
        self.agent_name = name
        self.profile_id = profile_id
        self.sub_agent_only = sub_agent_only
        self.cwd = Path(cwd or platform.safe_getcwd())
        self.config_dir = platform.get_platform().config_dir
        self.read_only = read_only
        self.on_applied = on_applied
        self._plugin_id = plugin_id
        self._tool_context = context
        self._listings: dict[ScopeKind, ExtensionListing] = {}
        self._busy = False

    def compose(self) -> ComposeResult:
        render = partial(render_str, widget_localizer(self))
        yield Label(Text(render(_TITLE.bind(agent=sanitize_legacy_scalar(self.agent_name)))), classes="plugin-title")
        if self.sub_agent_only or not self.profile_id:
            yield Label(
                render(_SUB_AGENT.bind(command=APP_COMMAND) if self.sub_agent_only else _SAVED.bind()),
                classes="plugin-detail",
            )
            return
        with VerticalGroup(id="plugin-extensions"):
            yield Label(render(_LOADING.bind()), classes="plugin-detail")

    def on_mount(self) -> None:
        if self.profile_id and not self.sub_agent_only:
            self._load()

    def on_resize(self) -> None:
        # Move the actions below the heading before wrapping the buttons themselves.
        self.set_class(self.size.width < 68, "-narrow")
        self.set_class(self.size.width < 40, "-tight")

    @on(Button.Pressed, "_MountButton")
    def _request_change(self, event: Button.Pressed) -> None:
        event.stop()
        button = event.button
        if not isinstance(button, _MountButton) or self.read_only or self._busy:
            return
        if self._listings.get(button.listing.scope) is not button.listing:
            return
        self._busy = True
        self.run_worker(self._change(button.listing, button.row), group="plugin-attachment", exit_on_error=False)

    def _status(self, listing: ExtensionListing, row: ExtensionMount, default: ExtensionMount | None = None) -> Widget:
        render = partial(render_str, widget_localizer(self))
        state = _ON if row.checked else _OFF
        details: list[str] = []
        if row.status == "reconfirm":
            from chrys.app.plugin_summary import RECONFIRM_NEEDED

            state = RECONFIRM_NEEDED
        elif row.status == "source_changed":
            state = _BLOCKED
            details.append(render(_SOURCE_CHANGED.bind(command=row.problem)))
        elif row.status in ("blocked", "corrupted"):
            state = _BLOCKED if row.status == "blocked" else _DAMAGED
            if row.problem:
                details.append(row.problem)
        elif row.status == "stale_global":
            state = _STALE
            details.append(render(_STALE_GLOBAL.bind()))
        elif row.status == "needs_attachment":
            command = f"{APP_COMMAND} plugin enable {row.plugin} --scope {listing.scope}"
            details.append(render(_DISABLED_EMPTY.bind(attach=row.problem, enable=command)))
        elif row.problem:
            details.append(row.problem)
        elif row.status == "global_only":
            details.append(render(_SHADOWED.bind()))
        elif row.status == "needs_global":
            if row.reset:
                state = _HIDDEN
            else:
                details.append(render(_NEEDS_GLOBAL.bind()))
        elif row.status == "disabled":
            if row.edit:
                state = _INACTIVE
            command = f"{APP_COMMAND} plugin enable {row.plugin} --scope {listing.scope}"
            details.append(render(_DISABLED.bind(command=command)))
        elif row.status in ("inactive", "stale"):
            state = _STALE if row.status == "stale" else _INACTIVE
        elif row.hidden:
            state = _HIDDEN
        elif row.inherited:
            state = _INHERITED
        elif listing.scope == "workdir" and row.installed_globally and row.checked:
            state = _LOCAL_ON
        title = Text()
        if listing.scope == "user":
            title.append(render(_GLOBAL.bind()) + " · ", style="dim")
        active = row.checked and row.status != "blocked"
        if row.load_issue:
            from chrys.app.plugin_summary import LOAD_ISSUES

            issue = render(LOAD_ISSUES[row.load_issue])
            if active:
                title.append(issue, style="dim")
            elif row.child_users:
                details.append(f"{', '.join(row.child_users)} · {issue}")
        if not (active and row.load_issue):
            title.append(
                render(state.bind()),
                style=rich_style_from_textual_color(self.app.current_theme.success) if active else "dim",
            )
        if default and state in (_LOCAL_ON, _HIDDEN):
            title.append(" · ", style="dim")
            title.append(render((_DEFAULT_ON if default.checked else _DEFAULT_OFF).bind()), style="dim")
        line = Label(title, classes="plugin-status" if listing.scope == "workdir" else "plugin-default")
        content: list[Widget] = []
        if reset := row.reset_mount:
            content.append(HorizontalGroup(line, self._action_button(listing, reset, reset=True)))
        else:
            content.append(line)
        if details:
            content.append(Label(Text(sanitize_legacy_scalar(" · ".join(details))), classes="plugin-detail"))
        return VerticalGroup(*content)

    def _action_button(self, listing: ExtensionListing, row: ExtensionMount, *, reset: bool = False) -> _MountButton:
        render = partial(render_str, widget_localizer(self))
        action = row.action(self.agent_name)
        button = _ACTIONS[action][1]
        if action in ("attach", "detach", "hide"):
            if listing.scope == "user":
                button = _GLOBAL_ON if action == "attach" else _GLOBAL_OFF
            else:
                button = _HERE_ON if action == "attach" else _HERE_OFF
        return _MountButton(listing, row, render(button.bind()), disabled=self.read_only, reset=reset)

    def _cards(self) -> list[Widget]:
        groups: dict[str, list[tuple[ExtensionListing, ExtensionMount]]] = {}
        for listing in self._listings.values():
            for row in listing.rows:
                groups.setdefault(row.plugin, []).append((listing, row))
        return [self._card(groups[pid]) for pid in sorted(groups, key=lambda name: name != self._plugin_id)]

    def _card(self, entries: list[tuple[ExtensionListing, ExtensionMount]]) -> Widget:
        from chrys.app.plugin_summary import LOAD_ISSUES, RECONFIRM_HINT, plugin_badge

        render = partial(render_str, widget_localizer(self))
        # A dormant local copy and the running global copy can share a version string.
        components: dict[tuple[bool, str], list[tuple[ExtensionListing, ExtensionMount]]] = {}
        for listing, row in entries:
            components.setdefault((row.installed_globally, row.component), []).append((listing, row))

        first = entries[0][1]
        badge = Label(plugin_badge(first.plugin_name), classes="plugin-name")
        content: list[Widget] = []
        footer: list[Widget] = []
        review = next(((listing, row) for listing, row in entries if row.status == "reconfirm"), None)
        if len(components) > 1:
            content.append(badge)
        if review:
            message = render(RECONFIRM_HINT.bind())
            if review[1].load_issue == "restart":
                message += " " + render(LOAD_ISSUES["restart"])
            hint = Label(message)
            if len(components) > 1:
                content.append(HorizontalGroup(hint, self._action_button(*review)))
        seen_sources: set[bool] = set()
        descriptions: set[str] = set()
        for pair in components.values():
            first_listing, row = pair[0]
            if row.installed_globally not in seen_sources:
                seen_sources.add(row.installed_globally)
                source = render((_SOURCE_USER if row.installed_globally else _SOURCE_LOCAL).bind())
                metadata = " · ".join(
                    filter(None, (row.plugin if row.plugin != first.plugin_name else "", row.version, source))
                )
                # Show the source before each group, or below a single extension.
                target = content if len(components) > 1 else footer
                target.append(Label(Text(sanitize_legacy_scalar(metadata)), classes="plugin-detail"))
            heading = badge
            if len(components) > 1:
                name = row.component.removeprefix("extension/")
                heading = Label(Text(sanitize_legacy_scalar(name), style="bold"))
            buttons = [self._action_button(listing, entry) for listing, entry in pair if entry.edit]
            if review and len(components) == 1:
                buttons.insert(0, self._action_button(*review))
            if buttons:
                content.append(
                    HorizontalGroup(
                        heading, _MountActions(*buttons, classes="plugin-actions"), classes="plugin-heading"
                    )
                )
            else:
                content.append(heading)
            if review and len(components) == 1:
                content.append(hint)
            # The status uses the full card width, including the space below the actions.
            if len(pair) == 2 and all(
                entry.status == "effective" and not entry.problem and not (entry.checked and entry.load_issue)
                for _, entry in pair
            ):
                content.append(self._status(first_listing, row, pair[1][1]))
            else:
                content.extend(self._status(listing, entry) for listing, entry in pair)
            if (
                row.description
                and row.description not in descriptions
                and row.status not in ("stale", "stale_global", "reconfirm")
            ):
                descriptions.add(row.description)
                content.append(Label(Text(sanitize_legacy_scalar(row.description))))
        return VerticalGroup(*content, *footer, classes="plugin-row")

    def _load(self) -> None:
        self._listings.clear()
        self.run_worker(self._refresh_rows(), group="plugin-extensions", exclusive=True, exit_on_error=False)

    async def _section(self, scope: ScopeKind) -> list[Widget]:
        from chrys.app.plugin_extensions import list_extension_mounts

        render = partial(render_str, widget_localizer(self))
        rows: list[Widget] = []
        label = render((_GLOBAL if scope == "user" else _DIRECTORY).bind())
        try:
            listing = await asyncio.to_thread(
                list_extension_mounts,
                self.config_dir,
                self.cwd,
                scope,
                self.agent_name,
                self.profile_id,
                context=self._tool_context,
            )
        except Exception as exc:
            rows.append(Label(Text(sanitize_legacy_scalar(f"{label} · {exc}"))))
            return rows

        self._listings[scope] = listing
        if listing.blockers or listing.conflicts:
            from chrys.app.plugin_summary import PluginSummary

            explained = {row.plugin for row in listing.rows if row.status == "reconfirm"}
            if message := PluginSummary(render).blocked_agent(listing.blockers, listing.conflicts, explained=explained):
                rows.append(Label(Text(f"{label} · ").append(message)))
        rows.extend(Label(Text(sanitize_legacy_scalar(f"{label} · {p}"))) for p in listing.problems)
        return rows

    async def _refresh_rows(self) -> None:
        render = partial(render_str, widget_localizer(self))
        notices = await self._section("workdir")
        directory = self._listings.get("workdir")
        if directory and directory.has_global:
            notices.extend(await self._section("user"))
        rows: list[Widget] = [Label(Text(sanitize_legacy_scalar(f"{render(_DIRECTORY.bind())}  {self.cwd}")))]
        cards = self._cards()
        if cards:
            hints = [render(_GLOBAL_HINT.bind())] if "user" in self._listings else []
            if not self.read_only:
                hints.append(render(_SAVE_HINT.bind()))
            if hints:
                rows.append(Label(" ".join(hints), classes="plugin-detail"))
        elif not notices:
            rows.append(Label(render(_EMPTY.bind()), classes="plugin-row"))
        rows.extend(notices)
        rows.extend(cards)
        if not composed_live(self):
            return
        box = self.query_one("#plugin-extensions", VerticalGroup)
        focused = self.screen.focused
        previous = focused if isinstance(focused, _MountButton) else None
        with self.app.batch_update():
            if previous:
                self.focus(scroll_visible=False)
            await remove_children_shielded(box)
            if composed_live(self):
                await box.mount(*rows)
                if previous and composed_live(self):
                    for button in box.query(_MountButton):
                        if button.focus_key == previous.focus_key:
                            button.focus()
                            break

    def report_error(self, exc: Exception, *, hint: str = "") -> None:
        from chrys.app.plugin_extensions import ToolNameConflict
        from chrys.app.plugin_summary import TOOL_CONFLICT

        message = str(exc)
        if isinstance(exc, ToolNameConflict):
            message = render_str(widget_localizer(self), TOOL_CONFLICT.bind(tools=message))
        if hint:
            message += " " + hint
        self.notify(
            sanitize_legacy_scalar(message),
            title=render_str(widget_localizer(self), _FAILED.bind()),
            severity="error",
            markup=False,
        )

    async def _change(self, listing: ExtensionListing, row: ExtensionMount) -> None:
        from chrys.app.plugin_extensions import preview_extension_mount

        try:
            preview, restored = await asyncio.to_thread(
                preview_extension_mount, self.config_dir, self.cwd, listing, row
            )
            if (
                listing is not self._listings.get(listing.scope)
                or not composed_live(self)
                or not is_widget_displayed_on_active_screen(self)
            ):
                return
            if not await self.app.push_screen_wait(_ConfirmMount(self, row, preview, restored)):
                return
        except Exception as exc:
            from chrys.service.plugins.errors import PluginError

            hint = ""
            if row.status == "corrupted" and isinstance(exc, PluginError) and exc.code == "invalid_input":
                if row.inherited:
                    command = f"{APP_COMMAND} plugin configure {row.plugin} --scope workdir --unset-input"
                    recovery = _INHERITED_INPUT
                else:
                    command = f"{APP_COMMAND} plugin disable {row.plugin} --scope {listing.scope}"
                    recovery = _SHARED_INPUT
                hint = render_str(widget_localizer(self), recovery.bind(command=command))
            self.report_error(exc, hint=hint)
        finally:
            self._busy = False
        if composed_live(self):
            self._load()
