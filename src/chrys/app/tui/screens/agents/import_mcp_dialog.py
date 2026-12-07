# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Dialog that imports MCP servers configured in other applications.

The left pane lists the applications with MCP configuration on this machine;
the right pane lists the highlighted one's servers, each as the read-only card
the MCP tab will show after import, with its warnings and source file.
Each application shows how many of its servers are ticked; Import lists the
ticked servers by application for confirmation, then returns them for the MCP
tab to add as unsaved cards.
An 80 ms grace period lets fast reads compose the first frame, and slower
reads show loading only after a delay. Each opening preloads each source
once and keeps visited panes mounted across application switches, evicting
hidden panes LRU once total mounted cards exceed ``_MAX_MOUNTED_CARDS``.
"""

from __future__ import annotations

import asyncio
import logging
import os
import time
import unicodedata
from dataclasses import replace
from typing import TYPE_CHECKING, ClassVar, Literal

from rich.text import Text
from textual import on
from textual.compose import compose
from textual.containers import Horizontal, Vertical, VerticalScroll
from textual.content import Content
from textual.widgets import Button, ContentSwitcher, OptionList, Static
from textual.widgets.option_list import Option

from chrys.app.tui.binding_display import CANCEL_BINDING, localized_binding
from chrys.app.tui.i18n import render_str
from chrys.app.tui.screens.agents.import_mcp_view import (
    imported_config,
    names_field,
    original_setting,
    problem_text,
    source_error_text,
)
from chrys.app.tui.screens.agents.mcp_choices import (
    MCPConflict,
    MCPConflictKind,
    comparable_mcp_config,
    mcp_choice_conflict,
    mcp_name_key,
)
from chrys.app.tui.screens.agents.mcp_picker import conflict_message, mcp_target_summary
from chrys.app.tui.screens.agents.panels.mcp import MCPConnectionCard
from chrys.app.tui.screens.dialogs.base import BaseDialog
from chrys.app.tui.screens.dialogs.confirm import ConfirmDialog
from chrys.app.tui.util.removal import remove_shielded
from chrys.app.tui.util.visibility import set_widget_visibility_without_layout, set_widgets_visibility_without_layout
from chrys.app.tui.widgets import Checkbox, DialogButtonRow, DialogButtonSpec, HatchedEmptyState
from chrys.app.tui.widgets.config_card import CollapsibleConfigCard
from chrys.app.tui.widgets.loading import ChrysLoadingIndicator
from chrys.foundation.branding import APP_DISPLAY_NAME
from chrys.foundation.i18n import MessageRef, msg
from chrys.foundation.i18n.formatting import format_message, sanitize_legacy_scalar, sanitize_terminal_block
from chrys.foundation.platform.files import surrogate_safe_text
from chrys.service.mcp.importers import IMPORT_SOURCES, ImportContext, detected_sources
from chrys.service.mcp.validation import normalize_mcp_http_url
from chrys.service.profiles.agents.schema import MCPServerConfig

if TYPE_CHECKING:
    from collections.abc import Iterable, Sequence

    from textual.app import ComposeResult
    from textual.timer import Timer
    from textual.widget import Widget

    from chrys.app.tui.i18n import LocaleController
    from chrys.service.mcp.importers import McpImportCandidate, McpImportResult, McpImportSource

logger = logging.getLogger(__name__)

_TITLE = msg("tui.mcp.import.title", fallback="Import MCP Servers from Other Apps")
_IMPORT = msg("tui.mcp.import.button.import", fallback="Import")
_CANCEL = msg("tui.mcp.import.button.cancel", fallback="Cancel")
_UNAVAILABLE = msg("tui.mcp.import.status.unavailable", fallback="Can't import")
_DUPLICATE = msg("tui.mcp.import.status.duplicate", fallback="Duplicate")
# Short forms of the "+ Add" picker's reasons, which the badge's tooltip gives in full.
_NAME_IN_USE = msg("tui.mcp.import.status.name_in_use", fallback="Name in use")
_CONNECTION_IN_USE = msg("tui.mcp.import.status.connection_in_use", fallback="Connection in use")
_NOTES = msg("tui.mcp.import.notes", fallback="Notes")
_TICKED_CONFLICT = msg(
    "tui.mcp.import.note.conflict",
    fallback="Conflicts with {name} ({agent}), which is already selected; only one of them can be imported.",
)
_SOURCE = msg("tui.mcp.import.source", fallback="Configuration source: {path}")
_LOADING = msg("tui.mcp.import.loading", fallback="Reading MCP servers...")
_DETECT_FAILED = msg(
    "tui.mcp.import.detect_failed",
    fallback="Couldn't search for MCP configurations. Reopen import to try again. If it still fails, see the User Guide (F8) to find {app}'s debug.log.",
)
_READ_FAILED = msg(
    "tui.mcp.import.read_failed",
    fallback="Couldn't load MCP configurations from {agent}. Reopen import to try again. If it still fails, see the User Guide (F8) to find {app}'s debug.log.",
)
_NO_AGENTS = msg(
    "tui.mcp.import.no_agents",
    fallback="No user-level MCP configuration found for supported applications: {agents}.",
)
_AGENT_SEPARATOR = msg("tui.mcp.import.agent_separator", fallback=", ")
_EMPTY_SOURCE = msg("tui.mcp.import.empty_source", fallback="No user-level MCP servers configured")
_TICKED_COUNT = msg("tui.mcp.import.ticked_count", fallback="{agent} ({ticked})")
_CONFIRM_TITLE = msg(
    "tui.mcp.import.confirm.title",
    fallback="Confirm Importing {count} MCP Server",
    plural_fallback="Confirm Importing {count} MCP Servers",
)
_BACK = msg("tui.mcp.import.confirm.back", fallback="Back")

_SHORT_CONFLICT = {MCPConflictKind.NAME: _NAME_IN_USE, MCPConflictKind.CONNECTION: _CONNECTION_IN_USE}

OPEN_GRACE_SECONDS = 0.08
INITIAL_LOADING_DELAY_SECONDS = 0.20
SWITCH_LOADING_DELAY_SECONDS = 0.15
_INITIAL_MOUNT_BATCH = 24
_HYDRATE_MOUNT_BATCH = 24
_MAX_MOUNTED_CARDS = 260

type _State = Literal["importable", "unsupported", "conflict"]
_STATE_ORDER: dict[_State, int] = {"importable": 0, "conflict": 2, "unsupported": 3}


class _ImportSessionLoader:
    def __init__(self, context: ImportContext, all_sources: Sequence[McpImportSource]) -> None:
        self.context = context
        self.all_sources = tuple(all_sources)
        self.started_at = time.monotonic()
        self.sources: list[McpImportSource] = []
        self.detect_failed = False
        self.results: dict[str, McpImportResult | None] = {}
        self._reads: dict[str, asyncio.Task[None]] = {}
        self.initial_task = asyncio.create_task(self._load_initial())

    @property
    def initial_ready(self) -> bool:
        return self.initial_task.done() and not self.initial_task.cancelled()

    async def _load_initial(self) -> None:
        try:
            self.sources = await asyncio.to_thread(detected_sources, self.context, self.all_sources)
        except Exception:
            logger.exception("Listing applications to import MCP servers from failed")
            self.detect_failed = True
            return
        if self.sources:
            first = self.read(self.sources[0])
            for source in self.sources[1:]:
                self.read(source)
            await first

    def read(self, source: McpImportSource) -> asyncio.Task[None]:
        if source.source_id not in self._reads:
            self._reads[source.source_id] = asyncio.create_task(self._discover(source))
        return self._reads[source.source_id]

    async def _discover(self, source: McpImportSource) -> None:
        try:
            result = await asyncio.to_thread(source.discover, self.context)
        except Exception:
            logger.exception("Reading MCP servers from %s failed", source.display_name)
            result = None
        self.results[source.source_id] = result

    def close(self) -> None:
        self.initial_task.cancel()
        for task in self._reads.values():
            task.cancel()


def start_import_loader(
    workspace_cwd: str | None, *, sources: Sequence[McpImportSource] | None = None, context: ImportContext | None = None
) -> _ImportSessionLoader:
    return _ImportSessionLoader(
        context if context is not None else ImportContext.current(workspace_cwd),
        IMPORT_SOURCES if sources is None else sources,
    )


def _connection_key(config: MCPServerConfig) -> tuple[object, ...] | None:
    if not isinstance(config.tool_name_prefix, str):
        return None
    prefix = config.tool_name_prefix.strip()
    if config.transport == "stdio":
        if not isinstance(config.command, str) or not isinstance(config.args, list):
            return None
        return ("stdio", prefix, config.command.strip(), tuple(config.args))
    if not isinstance(config.url, str):
        return None
    return (config.transport, prefix, normalize_mcp_http_url(config.url))


class _ExistingIndex:
    """Hash-indexed lookup for existing server conflicts matching ``mcp_choice_conflict``."""

    def __init__(self, existing: Sequence[MCPServerConfig]) -> None:
        self.by_name: dict[str, list[MCPServerConfig]] = {}
        self.by_conn: dict[tuple[object, ...], list[MCPServerConfig]] = {}
        for config in existing:
            if not isinstance(config.name, str):
                continue
            self.by_name.setdefault(mcp_name_key(config.name), []).append(config)
            if config.allowed_tools != [] and (conn_key := _connection_key(config)) is not None:
                self.by_conn.setdefault(conn_key, []).append(config)


def _agent_conflict(
    imported: MCPServerConfig, existing: _ExistingIndex | Sequence[MCPServerConfig]
) -> MCPConflict | None:
    """Match the picker while allowing descriptions and enabled state to change after import."""
    index = existing if isinstance(existing, _ExistingIndex) else _ExistingIndex(existing)
    if name_bucket := index.by_name.get(mcp_name_key(imported.name)):
        target = comparable_mcp_config(imported)
        for config in name_bucket:
            if (
                comparable_mcp_config(replace(config, description=imported.description, enabled=imported.enabled))
                == target
            ):
                return MCPConflict(MCPConflictKind.ADDED, config.name)
        return MCPConflict(MCPConflictKind.NAME, name_bucket[0].name)
    if (
        imported.allowed_tools != []
        and (conn_key := _connection_key(imported)) is not None
        and (conn_bucket := index.by_conn.get(conn_key))
    ):
        return mcp_choice_conflict(imported, conn_bucket)
    return None


class _PreviewCard(MCPConnectionCard):
    """The read-only card a server becomes, its description included, with its status in the header."""

    _include_delete_button = False

    def __init__(self, config: MCPServerConfig, index: int, *, badge: Static, collapsed: bool) -> None:
        self.badge = badge
        super().__init__(config, index, read_only=True, collapsed=collapsed)

    def compose(self) -> ComposeResult:
        # The fields are most of a card's widgets. Mount them on first unfold.
        yield from self.compose_title_row()
        if not self.collapsed:
            yield from self.compose_fields()

    def compose_header_extras(self) -> ComposeResult:
        yield self.badge

    def set_collapsed(self, collapsed: bool, *, scroll_visible: bool = True) -> None:
        if not collapsed and self._body is None and self._title_widget is not None:
            # Composed folded, so without fields; card_body() records them, so this happens once.
            self.mount(*compose(self, self.compose_fields()))
        super().set_collapsed(collapsed, scroll_visible=scroll_visible)


class _RefusedCard(CollapsibleConfigCard):
    """A server that can't be imported: its name, then why not and where it is configured."""

    _include_delete_button = False

    def __init__(
        self, title: str, index: int, *, badge: Static, notes_title: str, notes: list[Widget], collapsed: bool
    ) -> None:
        self._title = title
        self.badge = badge
        self._notes_title = notes_title
        self._notes = notes
        super().__init__(index, collapsed=collapsed, read_only=True)

    def compose(self) -> ComposeResult:
        yield from self.compose_header(self._title, row_class="mcp-header-row", title_class="mcp-title")
        with self.card_body(), Vertical(classes="mcp-import-notes") as notes:
            notes.border_title = self._notes_title
            yield from self._notes

    def compose_header_extras(self) -> ComposeResult:
        yield self.badge


class _ImportItem(Horizontal):
    """One server: its tick, then its card."""

    def __init__(
        self,
        source: McpImportSource,
        index: int,
        *,
        imported: MCPServerConfig | None,
        conflict: MCPConflict | None,
        tick: Checkbox,
        card: _PreviewCard | _RefusedCard,
    ) -> None:
        super().__init__(classes="mcp-import-item")
        self.source = source
        self.index = index
        # The server as it would be imported, and its conflict with a server the agent already has.
        self.imported = imported
        self.conflict = conflict
        self.tick = tick
        self.card = card
        self._status_key: tuple[bool, str, str | None] | None = None

    def compose(self) -> ComposeResult:
        yield self.tick
        yield self.card


class _SourcePane(VerticalScroll):
    def __init__(
        self,
        dialog: ImportMcpServersDialog,
        source: McpImportSource,
        widgets: list[Widget] | None = None,
        folds: dict[int, bool] | None = None,
    ) -> None:
        super().__init__(id=f"mcp-import-source-{source.source_id}", classes="mcp-import-servers")
        self.dialog = dialog
        self.source = source
        self._folds: dict[int, bool] = dict(folds) if folds is not None else {}
        self._recompose_generation = 0
        if widgets is not None:
            self._initial_widgets: list[Widget] | None = widgets[:_INITIAL_MOUNT_BATCH]
            self._pending_widgets: list[Widget] = widgets[_INITIAL_MOUNT_BATCH:]
            self.card_count = sum(1 for widget in self._initial_widgets if isinstance(widget, _ImportItem))
        else:
            self._initial_widgets = None
            self._pending_widgets = []
            self.card_count = 0

    @property
    def has_pending_widgets(self) -> bool:
        return bool(self._pending_widgets)

    def compose(self) -> ComposeResult:
        if self._initial_widgets is not None:
            widgets, self._initial_widgets = self._initial_widgets, None
        else:
            all_widgets = self.dialog._pane_widgets(self.source, self._folds)
            widgets = all_widgets[:_INITIAL_MOUNT_BATCH]
            self._pending_widgets = all_widgets[_INITIAL_MOUNT_BATCH:]
            self.card_count = sum(1 for widget in widgets if isinstance(widget, _ImportItem))
        yield from widgets

    async def recompose(self) -> None:
        # A locale change translates even the fields inside unfolded previews.
        self.dialog._cancel_hydration(pane=self)
        recompose_generation = self._recompose_generation
        self._folds = self.dialog._record_folds(self.source.source_id, self)
        self._initial_widgets = None
        self._pending_widgets.clear()
        await super().recompose()
        if (
            self.is_mounted
            and not self._pruning
            and not self._closing
            and self.dialog._is_live()
            and self._recompose_generation == recompose_generation
            and self.dialog._source_panes.get(self.source.source_id) is self
            and self.id == self.dialog._switcher.current
            and self.has_pending_widgets
        ):
            self.dialog._schedule_hydrate(self)


class ImportMcpServersDialog(BaseDialog[list[MCPServerConfig] | None]):
    """Pick MCP servers from other applications; dismisses with the ticked servers' configs, or None."""

    BINDINGS: ClassVar[list] = [localized_binding("escape", "cancel", CANCEL_BINDING, show=False, priority=True)]

    CSS_PATH = "import_mcp_dialog.tcss"

    def __init__(
        self,
        *,
        workspace_cwd: str | None,
        existing: Sequence[MCPServerConfig],
        locale_controller: LocaleController | None,
        sources: Sequence[McpImportSource] | None = None,
        context: ImportContext | None = None,
        loader: _ImportSessionLoader | None = None,
    ) -> None:
        self._locale_controller = locale_controller
        self._existing = list(existing)
        self._existing_index = _ExistingIndex(self._existing)
        self._workspace_cwd = workspace_cwd
        self._import_context = context
        self._configured_sources = sources
        self._loader = loader
        self._source_panes: dict[str, _SourcePane] = {}
        self._saved_folds: dict[str, dict[int, bool]] = {}
        self._mount_locks: dict[str, asyncio.Lock] = {}
        self._status_override: tuple[MessageRef, bool] | None = None
        self._ticked: dict[str, set[int]] = {}
        self._ticked_index_dirty = True
        self._ticked_by_name: dict[str, list[tuple[int, int, McpImportSource, McpImportCandidate]]] = {}
        self._ticked_by_conn: dict[tuple[object, ...], list[tuple[int, int, McpImportSource, McpImportCandidate]]] = {}
        self._shown_source: str | None = None
        self._source_prompts: dict[str, Content] = {}
        self._generation = 0
        self._hydrate_generation = 0
        self._locale_generation = 0
        self._hydrating_pane: _SourcePane | None = None
        self._loading_timer: Timer | None = None
        super().__init__()

    def _is_live(self) -> bool:
        return self.is_mounted and self._composed_live

    def _reset_sidebar(self) -> None:
        self._sidebar.display = False
        self._options.clear_options()
        self._source_prompts.clear()
        self._shown_source = None

    def _cancel_hydration(self, *, pane: _SourcePane | None = None) -> None:
        if pane is not None:
            pane._recompose_generation += 1
            if self._hydrating_pane is not pane and self._switcher.current != pane.id:
                return
        self._hydrate_generation += 1
        self._hydrating_pane = None
        self.workers.cancel_group(self, "mcp-import-hydrate")

    def _record_folds(self, source_id: str, pane: _SourcePane) -> dict[int, bool]:
        folds = dict(self._saved_folds.get(source_id, {}))
        folds.update(pane._folds)
        for widget in pane._pending_widgets:
            if isinstance(widget, _ImportItem):
                folds[widget.index] = widget.card.collapsed
        for item in pane.query(_ImportItem):
            folds[item.index] = item.card.collapsed
        self._saved_folds[source_id] = folds
        pane._folds = dict(folds)
        return pane._folds

    @property
    def _session(self) -> _ImportSessionLoader:
        if self._loader is None:
            raise RuntimeError("MCP import has not started")
        return self._loader

    def _render_message(self, reference: MessageRef) -> str:
        controller = self._locale_controller
        text = format_message(reference) if controller is None else render_str(controller.localizer, reference)
        return sanitize_terminal_block(text)

    def compose(self) -> ComposeResult:
        self._options = OptionList(id="mcp-import-sources")
        self._sidebar = Vertical(self._options, id="mcp-import-sidebar")
        self._sidebar.display = False
        self._status = Static(classes="mcp-import-message")
        self._loading_label = Static(Text(self._render_message(_LOADING.bind())))
        initial = "mcp-import-blank"
        first = None
        if self._loader and self._loader.initial_ready:
            first = self._initial_content(register=True)
            initial = first.id if first is not None else "mcp-import-status-pane"
        self._switcher = ContentSwitcher(
            Vertical(id="mcp-import-blank"),
            Vertical(ChrysLoadingIndicator(), self._loading_label, id="mcp-import-loading"),
            VerticalScroll(self._status, id="mcp-import-status-pane"),
            *([first] if first is not None else []),
            initial=initial,
            id="mcp-import-switcher",
        )
        with Vertical(id="mcp-import-container") as container:
            container.border_title = Text(self._render_message(_TITLE.bind()))
            with Horizontal(id="mcp-import-body"):
                yield self._sidebar
                with Vertical(id="mcp-import-right"):
                    yield self._switcher
                    yield DialogButtonRow(
                        DialogButtonSpec(
                            Text(self._render_message(_IMPORT.bind())), id="mcp-import-confirm", disabled=True
                        ),
                        DialogButtonSpec(
                            Text(self._render_message(_CANCEL.bind())), id="mcp-import-cancel", variant="warning"
                        ),
                        id="mcp-import-buttons",
                    )

    def on_mount(self) -> None:
        if not self._composed_live:
            return
        if self._locale_controller is not None:
            self._locale_controller.register_surface(self)
        if self._switcher.current != "mcp-import-blank":
            if self._sidebar.display:
                self._options.focus()
            if self._shown_source is not None and (pane := self._source_panes.get(self._shown_source)):
                self._schedule_hydrate(pane)
            return
        if self._loader is None:
            self._loader = start_import_loader(
                self._workspace_cwd, sources=self._configured_sources, context=self._import_context
            )
        task = self._loader.initial_task
        remaining = INITIAL_LOADING_DELAY_SECONDS - (time.monotonic() - self._loader.started_at)
        self._delay_loading(task, remaining)
        self.run_worker(self._finish_initial(task), group="mcp-import-initial", exclusive=True, exit_on_error=False)

    async def _finish_initial(self, task: asyncio.Task[None]) -> None:
        try:
            await task
            if not self._is_live():
                return
            self._stop_loading_timer()
            with self.app.batch_update():
                locale_gen = self._locale_generation
                generation = self._generation
                pane = self._initial_content(register=False)
                if pane is None:
                    self._switcher.current = "mcp-import-status-pane"
                else:
                    source_id = pane.source.source_id
                    async with self._mount_locks.setdefault(source_id, asyncio.Lock()):
                        if not self._is_live():
                            return
                        if existing := self._source_panes.get(source_id):
                            if generation == self._generation:
                                self._switcher.current = existing.id
                                self._options.focus()
                                self._schedule_hydrate(existing)
                            return
                        pane.display = False
                        try:
                            await self._switcher.mount(pane)
                            if not (self._is_live() and pane.parent is not None):
                                return
                            self._source_panes[source_id] = pane
                            if generation == self._generation:
                                self._switcher.current = pane.id
                                self._options.focus()
                            if locale_gen != self._locale_generation:
                                pane.refresh(recompose=True)
                            elif generation == self._generation:
                                self._schedule_hydrate(pane)
                        except BaseException:
                            if self._source_panes.get(source_id) is pane:
                                del self._source_panes[source_id]
                            if pane.parent is not None:
                                await remove_shielded(pane)
                            raise
        except Exception:
            logger.exception("Showing the MCP import dialog failed")
            if self._is_live():
                self._stop_loading_timer()
                self._reset_sidebar()
                self._status_override = None
                self._session.detect_failed = True
                self._refresh_status()
                self._switcher.current = "mcp-import-status-pane"

    def _initial_content(self, *, register: bool) -> _SourcePane | None:
        sources = self._session.sources
        if not sources:
            self._status_override = None
            self._refresh_status()
            return None
        options: list[Option | None] = []
        for source in sources:
            if options:
                options.append(None)
            prompt = self._source_prompt(source)
            self._source_prompts[source.source_id] = prompt
            options.append(Option(prompt, id=source.source_id))
        self._shown_source = sources[0].source_id
        with self._options.prevent(OptionList.OptionHighlighted):
            self._options.add_options(options)
            self._options.highlighted = 0
        self._sidebar.display = True
        folds = self._saved_folds.get(sources[0].source_id, {})
        pane = _SourcePane(self, sources[0], self._pane_widgets(sources[0], folds), folds=folds)
        if register:
            self._source_panes[sources[0].source_id] = pane
        return pane

    def _refresh_status(self) -> None:
        if self._status_override is not None:
            reference, error = self._status_override
        elif self._session.detect_failed:
            reference, error = _DETECT_FAILED.bind(app=APP_DISPLAY_NAME), True
        else:
            separator = self._render_message(_AGENT_SEPARATOR.bind())
            agents = separator.join(source.display_name for source in self._session.all_sources)
            reference, error = _NO_AGENTS.bind(agents=agents), False
        self._status.classes = "mcp-import-error" if error else "mcp-import-message"
        self._status.update(Text(self._render_message(reference)))

    def on_unmount(self) -> None:
        self._hydrate_generation += 1
        self._hydrating_pane = None
        self._stop_loading_timer()
        if self._loader is not None:
            self._loader.close()
        if self._locale_controller is not None:
            self._locale_controller.unregister_surface(self)

    def refresh_localization(self) -> None:
        self._locale_generation += 1
        self._cancel_hydration()
        self.query_one("#mcp-import-container").border_title = Text(self._render_message(_TITLE.bind()))
        self.query_one("#mcp-import-confirm", Button).label = Text(self._render_message(_IMPORT.bind()))
        self.query_one("#mcp-import-cancel", Button).label = Text(self._render_message(_CANCEL.bind()))
        self._loading_label.update(Text(self._render_message(_LOADING.bind())))
        self._sync_source_counts()
        if self._switcher.current == "mcp-import-status-pane":
            self._refresh_status()
        for pane in self._source_panes.values():
            pane.refresh(recompose=True)

    def _stop_loading_timer(self) -> None:
        if self._loading_timer is not None:
            self._loading_timer.stop()
            self._loading_timer = None

    def _delay_loading(self, task: asyncio.Task[None], delay: float) -> None:
        generation = self._generation

        def show_loading() -> None:
            if generation == self._generation and not task.done():
                self._switcher.current = "mcp-import-loading"

        if not task.done():
            if delay <= 0:
                show_loading()
            else:
                self._loading_timer = self.set_timer(delay, show_loading)

    @on(OptionList.OptionHighlighted, "#mcp-import-sources")
    async def _on_source_highlighted(self, event: OptionList.OptionHighlighted) -> None:
        if (
            self._sidebar.display
            and event.option.id is not None
            and event.option.id in self._source_prompts
            and event.option.id != self._shown_source
        ):
            await self._request_source(event.option.id)

    async def _request_source(self, source_id: str) -> None:
        self._generation += 1
        generation = self._generation
        self._cancel_hydration()
        self._stop_loading_timer()
        self._status_override = None
        self._shown_source = source_id
        if pane := self._source_panes.get(source_id):
            self._touch_pane(source_id)
            self._update_statuses(pane.query(_ImportItem))
            self._switcher.current = pane.id
            self._schedule_hydrate(pane)
            return
        source = next((source for source in self._session.sources if source.source_id == source_id), None)
        if source is None:
            return
        task = self._session.read(source)
        if task.done():
            await self._show_source_safely(source, generation)
        else:
            if self._switcher.current != "mcp-import-loading":
                self._delay_loading(task, SWITCH_LOADING_DELAY_SECONDS)
            self.run_worker(
                self._finish_source(source, task, generation),
                group="mcp-import-pane",
                exit_on_error=False,
            )

    async def _finish_source(self, source: McpImportSource, task: asyncio.Task[None], generation: int) -> None:
        try:
            await asyncio.shield(task)
        except Exception:
            logger.exception("Showing the MCP servers of %s failed", source.display_name)
            if self._is_live() and generation == self._generation:
                self._show_source_error(source)
            return
        if not self._is_live() or generation != self._generation:
            return
        self._stop_loading_timer()
        await self._show_source_safely(source, generation)

    async def _show_source_safely(self, source: McpImportSource, generation: int) -> None:
        try:
            await self._mount_source(source, generation)
        except Exception:
            logger.exception("Showing the MCP servers of %s failed", source.display_name)
            if self._is_live() and generation == self._generation:
                self._show_source_error(source)

    def _show_source_error(self, source: McpImportSource) -> None:
        self._stop_loading_timer()
        self._status_override = (_READ_FAILED.bind(agent=source.display_name, app=APP_DISPLAY_NAME), True)
        self._refresh_status()
        self._switcher.current = "mcp-import-status-pane"

    def _touch_pane(self, source_id: str) -> None:
        if pane := self._source_panes.pop(source_id, None):
            self._source_panes[source_id] = pane

    async def _evict_hidden_panes(self, *, keep: str) -> None:
        total_cards = sum(pane.card_count for pane in self._source_panes.values())
        while self._is_live() and total_cards > _MAX_MOUNTED_CARDS and len(self._source_panes) > 1:
            candidate = next(
                (
                    (sid, pane)
                    for sid, pane in self._source_panes.items()
                    if sid != keep and sid != self._shown_source and pane.id != self._switcher.current
                ),
                None,
            )
            if candidate is None:
                break
            sid, pane = candidate
            async with self._mount_locks.setdefault(sid, asyncio.Lock()):
                if not self._is_live():
                    return
                if (
                    self._source_panes.get(sid) is not pane
                    or sid == self._shown_source
                    or pane.id == self._switcher.current
                ):
                    continue
                self._record_folds(sid, pane)
                pane._pending_widgets.clear()
                del self._source_panes[sid]
                total_cards -= pane.card_count
                await remove_shielded(pane)

    def _schedule_hydrate(self, pane: _SourcePane) -> None:
        self._cancel_hydration()
        if not pane.has_pending_widgets or not self._composed_live:
            return
        hydrate_generation = self._hydrate_generation
        self._hydrating_pane = pane
        self.run_worker(
            self._hydrate_pane(pane, self._generation, hydrate_generation, pane._recompose_generation),
            group="mcp-import-hydrate",
            exclusive=True,
            exit_on_error=False,
        )

    def _hydrate_valid(
        self,
        pane: _SourcePane,
        generation: int,
        hydrate_generation: int,
        pane_generation: int,
    ) -> bool:
        return (
            self._is_live()
            and pane.is_mounted
            and not pane._pruning
            and not pane._closing
            and generation == self._generation
            and hydrate_generation == self._hydrate_generation
            and pane_generation == pane._recompose_generation
            and self._switcher.current == pane.id
            and self._source_panes.get(pane.source.source_id) is pane
        )

    async def _hydrate_pane(
        self,
        pane: _SourcePane,
        generation: int,
        hydrate_generation: int,
        pane_generation: int,
    ) -> None:
        try:
            while pane._pending_widgets:
                await asyncio.sleep(0)
                if not self._hydrate_valid(pane, generation, hydrate_generation, pane_generation):
                    return
                chunk = pane._pending_widgets[:_HYDRATE_MOUNT_BATCH]
                del pane._pending_widgets[:_HYDRATE_MOUNT_BATCH]
                self._update_statuses(widget for widget in chunk if isinstance(widget, _ImportItem))
                await_mount = pane.mount(*chunk)
                pane.card_count += sum(
                    1 for widget in chunk if isinstance(widget, _ImportItem) and widget.parent is pane
                )
                await await_mount
                if not self._hydrate_valid(pane, generation, hydrate_generation, pane_generation):
                    return
            if self._hydrate_valid(pane, generation, hydrate_generation, pane_generation):
                await self._evict_hidden_panes(keep=pane.source.source_id)
        except Exception:
            logger.exception("Hydrating MCP import pane for %s failed", pane.source.display_name)
        finally:
            if self._hydrating_pane is pane and hydrate_generation == self._hydrate_generation:
                self._hydrating_pane = None

    async def _mount_source(self, source: McpImportSource, generation: int) -> None:
        async with self._mount_locks.setdefault(source.source_id, asyncio.Lock()):
            if not self._is_live():
                return
            if pane := self._source_panes.get(source.source_id):
                self._touch_pane(source.source_id)
                if generation == self._generation:
                    self._update_statuses(pane.query(_ImportItem))
                    self._switcher.current = pane.id
                    self._schedule_hydrate(pane)
                return
            locale_gen = self._locale_generation
            folds = self._saved_folds.get(source.source_id, {})
            pane = _SourcePane(self, source, self._pane_widgets(source, folds), folds=folds)
            pane.display = False
            try:
                with self.app.batch_update():
                    await self._switcher.mount(pane)
                    if not (self._is_live() and pane.parent is not None):
                        return
                    self._source_panes[source.source_id] = pane
                    if generation == self._generation:
                        self._switcher.current = pane.id
                    if locale_gen != self._locale_generation:
                        pane.refresh(recompose=True)
                    elif generation == self._generation:
                        self._schedule_hydrate(pane)
            except BaseException:
                if self._source_panes.get(source.source_id) is pane:
                    del self._source_panes[source.source_id]
                if pane.parent is not None:
                    await remove_shielded(pane)
                raise
        if self._is_live():
            await self._evict_hidden_panes(keep=source.source_id)

    def _pane_widgets(self, source: McpImportSource, folds: dict[int, bool]) -> list[Widget]:
        result = self._session.results[source.source_id]
        agent = source.display_name
        if result is None:
            message = _READ_FAILED.bind(agent=agent, app=APP_DISPLAY_NAME)
            return [Static(Text(self._render_message(message)), classes="mcp-import-error")]
        widgets: list[Widget] = [
            Static(Text(self._render_message(source_error_text(error, agent))), classes="mcp-import-error")
            for error in result.source_errors
        ]
        ticked = self._ticked.setdefault(source.source_id, set())
        items = [
            self._item(source, index, candidate, collapsed=folds.get(index, True))
            for index, candidate in enumerate(result.candidates)
        ]
        for item in items:
            with item.tick.prevent(Checkbox.Changed):
                item.tick.value = item.index in ticked
        self._update_statuses(items)
        ordered: list[_ImportItem] = sorted(items, key=self._order)
        widgets.extend(ordered)
        if not result.candidates and not result.source_errors:
            widgets.append(HatchedEmptyState(self._render_message(_EMPTY_SOURCE.bind())))
        return widgets

    def _imported(self, source: McpImportSource, candidate: McpImportCandidate) -> MCPServerConfig | None:
        """The server as Import adds it: what conflicts are judged on, as the "+ Add" picker judges them."""
        return imported_config(candidate, source.display_name, self._render_message)

    def _item(
        self, source: McpImportSource, index: int, candidate: McpImportCandidate, *, collapsed: bool
    ) -> _ImportItem:
        imported = self._imported(source, candidate)
        badge = Static(classes="mcp-import-badge")
        card: _PreviewCard | _RefusedCard
        if imported is None:
            reason = self._note(problem_text(candidate, source.display_name), "mcp-import-problem")
            field = [self._note(original_setting(candidate.problem_field), "mcp-import-problem")]
            path = self._display_path(candidate.source_path)
            where = self._note(_SOURCE.bind(path=path), "mcp-import-source")
            notes: list[Widget] = [*(field if names_field(candidate) else []), reason, where]
            title = sanitize_legacy_scalar(surrogate_safe_text(candidate.name))
            # Control characters become visible replacement glyphs during sanitization.
            if not title.strip() or all(ch.isspace() or unicodedata.category(ch) == "Cc" for ch in candidate.name):
                title = sanitize_legacy_scalar(surrogate_safe_text(candidate.problem_field))
            card = _RefusedCard(
                title,
                index,
                badge=badge,
                notes_title=self._render_message(_NOTES.bind()),
                notes=notes,
                collapsed=collapsed,
            )
        else:
            card = _PreviewCard(imported, index, badge=badge, collapsed=collapsed)
        conflict = None if imported is None else _agent_conflict(imported, self._existing_index)
        tick = Checkbox("", classes="mcp-import-tick")
        return _ImportItem(source, index, imported=imported, conflict=conflict, tick=tick, card=card)

    def _note(self, reference: MessageRef, classes: str) -> Static:
        return Static(Text(self._render_message(reference)), classes=classes)

    def _display_path(self, path: str) -> str:
        home = str(self._session.context.home)
        text = "~" + path[len(home) :] if path == home or path.startswith(home + os.sep) else path
        return sanitize_legacy_scalar(surrogate_safe_text(text))

    def _order(self, item: _ImportItem) -> tuple[int, str, str]:
        """Each group by name: importable, clashing with a ticked server, clashing with the agent's, can't import.

        The order is set when the pane is built, so a tick never moves the cards under the pointer.
        """
        name = self._candidate(item).name
        state = self._state(item)
        rank = 1 if state == "importable" and self._ticked_conflict(item) is not None else _STATE_ORDER[state]
        return rank, name.casefold(), name

    def _state(self, item: _ImportItem) -> _State:
        if item.imported is None:
            return "unsupported"
        return "conflict" if item.conflict is not None else "importable"

    def _update_statuses(self, items: Iterable[_ImportItem]) -> None:
        visibility_changes: list[tuple[Widget, bool | None]] = []
        for item in items:
            self._update_status(item, visibility_changes=visibility_changes)
        if visibility_changes:
            set_widgets_visibility_without_layout(visibility_changes)

    def _update_status(
        self,
        item: _ImportItem,
        *,
        visibility_changes: list[tuple[Widget, bool | None]] | None = None,
    ) -> None:
        state = self._state(item)
        ticked_conflict = self._ticked_conflict(item) if state == "importable" else None
        disabled = state != "importable" or ticked_conflict is not None
        detail = ticked_conflict
        if state == "unsupported":
            label = self._render_message(_UNAVAILABLE.bind())
        elif item.conflict is not None:
            label = self._render_message(conflict_message(item.conflict))
            if short := _SHORT_CONFLICT.get(item.conflict.kind):
                label, detail = self._render_message(short.bind()), label
        elif ticked_conflict is not None:
            label = self._render_message(_DUPLICATE.bind())
        else:
            label = ""
        status_key = (disabled, label, detail)
        if item._status_key == status_key:
            return
        item._status_key = status_key
        badge = item.card.badge
        item.tick.disabled = disabled
        # A server that can't be ticked hides its tick while keeping its 4-column gutter.
        if visibility_changes is not None:
            visibility_changes.append((item.tick, not disabled))
        else:
            set_widget_visibility_without_layout(item.tick, not disabled)
        badge.tooltip = None if detail is None else Text(detail)
        badge.update(Text(label))
        badge.display = bool(label)

    def _candidate(self, item: _ImportItem) -> McpImportCandidate:
        result = self._session.results[item.source.source_id]
        if result is None:
            raise LookupError(f"{item.source.display_name} has no servers listed")
        return result.candidates[item.index]

    def _invalidate_ticked_index(self) -> None:
        self._ticked_index_dirty = True

    def _ensure_ticked_index(self) -> None:
        if not self._ticked_index_dirty:
            return
        self._ticked_index_dirty = False
        by_name: dict[str, list[tuple[int, int, McpImportSource, McpImportCandidate]]] = {}
        by_conn: dict[tuple[object, ...], list[tuple[int, int, McpImportSource, McpImportCandidate]]] = {}
        for source_pos, source in enumerate(self._session.sources):
            result = self._session.results.get(source.source_id)
            if result is None:
                continue
            for other_index in sorted(self._ticked.get(source.source_id, ())):
                other = result.candidates[other_index]
                other_config = other.config
                if other_config is None:
                    continue
                entry = (source_pos, other_index, source, other)
                by_name.setdefault(mcp_name_key(other_config.name), []).append(entry)
                if other_config.allowed_tools != [] and (conn_key := _connection_key(other_config)) is not None:
                    by_conn.setdefault(conn_key, []).append(entry)
        self._ticked_by_name = by_name
        self._ticked_by_conn = by_conn

    def _ticked_conflict(self, item: _ImportItem) -> str | None:
        """Why a server a ticked one from any application conflicts with can't be ticked too.

        A ticked server is never locked, so ticking stays reversible.
        """
        if item.imported is None or item.index in self._ticked.get(item.source.source_id, ()):
            return None
        self._ensure_ticked_index()
        name_matches = self._ticked_by_name.get(mcp_name_key(item.imported.name), ())
        conn_key = _connection_key(item.imported) if item.imported.allowed_tools != [] else None
        conn_matches = self._ticked_by_conn.get(conn_key, ()) if conn_key is not None else ()
        best: tuple[int, int, McpImportSource, McpImportCandidate] | None = None
        for entry in (*name_matches, *conn_matches):
            if best is not None and (entry[0], entry[1]) >= (best[0], best[1]):
                continue
            other_config = entry[3].config
            if other_config is not None and mcp_choice_conflict(item.imported, [other_config]) is not None:
                best = entry
        if best is None:
            return None
        _, _, source, other = best
        name = sanitize_legacy_scalar(surrogate_safe_text(other.name))
        return self._render_message(_TICKED_CONFLICT.bind(name=name, agent=source.display_name))

    @on(Checkbox.Changed, ".mcp-import-tick")
    def _on_tick_changed(self, event: Checkbox.Changed) -> None:
        event.stop()
        item = next((node for node in event.checkbox.ancestors if isinstance(node, _ImportItem)), None)
        if item is None or self._state(item) != "importable":
            return
        if item.source.source_id != self._shown_source:
            with event.checkbox.prevent(Checkbox.Changed):
                event.checkbox.value = not event.value
            return
        ticked = self._ticked.setdefault(item.source.source_id, set())
        if event.value:
            if self._ticked_conflict(item) is not None:
                with event.checkbox.prevent(Checkbox.Changed):
                    event.checkbox.value = False
                return
            ticked.add(item.index)
        else:
            ticked.discard(item.index)
        self._invalidate_ticked_index()
        if isinstance(pane := self._switcher.visible_content, _SourcePane):
            self._update_statuses(other for other in pane.query(_ImportItem) if other is not item)
        self._sync_import_button()

    def _sync_import_button(self) -> None:
        self.query_one("#mcp-import-confirm", Button).disabled = not any(self._ticked.values())
        self._sync_source_counts()

    def _source_prompt(self, source: McpImportSource) -> Content:
        count = len(self._ticked.get(source.source_id, ()))
        label = self._render_message(_TICKED_COUNT.bind(agent=source.display_name, ticked=count))
        return Content.styled(label if count else source.display_name, "bold")

    def _sync_source_counts(self) -> None:
        for source in self._session.sources:
            if source.source_id not in self._source_prompts:
                continue
            prompt = self._source_prompt(source)
            if self._source_prompts.get(source.source_id) != prompt:
                self._source_prompts[source.source_id] = prompt
                self._options.replace_option_prompt(source.source_id, prompt)

    def _selected(self) -> list[tuple[McpImportSource, MCPServerConfig]]:
        selected: list[tuple[McpImportSource, MCPServerConfig]] = []
        for source in self._session.sources:
            result = self._session.results.get(source.source_id)
            ticked = self._ticked.get(source.source_id, set())
            for index, candidate in enumerate(result.candidates if result else ()):
                if index not in ticked:
                    continue
                config = self._imported(source, candidate)
                taken = [*self._existing, *(chosen for _source, chosen in selected)]
                # Ticks lock conflicting servers; this still keeps the first of two ticked at once.
                if config is not None and mcp_choice_conflict(config, taken) is None:
                    selected.append((source, config))
        return selected

    def _confirmation(self, selected: list[tuple[McpImportSource, MCPServerConfig]]) -> Text:
        """The servers Import adds, grouped under their application as the sidebar lists them, one per line."""
        text = Text()
        for source in self._session.sources:
            configs = sorted(
                (config for chosen, config in selected if chosen is source),
                key=lambda config: (config.name.casefold(), config.name),
            )
            if configs:
                if text:
                    text.append("\n\n")
                text.append(source.display_name, style="bold")
                for config in configs:
                    name = sanitize_legacy_scalar(config.name)
                    summary = " · ".join(
                        part for part in (config.transport.upper(), mcp_target_summary(config)) if part
                    )
                    text.append(f"\n  - {name} ({summary})" if summary else f"\n  - {name}")
        return text

    @on(Button.Pressed, "#mcp-import-confirm")
    def _on_import(self, event: Button.Pressed) -> None:
        event.stop()
        selected = self._selected()
        # A second press queued behind the first would stack a second confirmation.
        if not selected or self is not self.app.screen:
            return
        confirm = ConfirmDialog(
            _CONFIRM_TITLE.bind(count=len(selected)),
            self._confirmation(selected),
            _IMPORT.bind(),
            _BACK.bind(),
            locale_controller=self._locale_controller,
            message_align="left",
        )

        def _confirmed(confirmed: bool | None) -> None:
            # Back keeps the ticks: this dialog stays open under the confirmation.
            if confirmed and self.is_attached and self is self.app.screen:
                self.dismiss([config for _source, config in selected])

        self.app.push_screen(confirm, callback=_confirmed)

    @on(Button.Pressed, "#mcp-import-cancel")
    def _on_cancel(self, event: Button.Pressed) -> None:
        event.stop()
        self.action_cancel()

    def action_cancel(self) -> None:
        if self is self.app.screen:
            self.dismiss(None)

    def _default_dismiss_result(self) -> list[MCPServerConfig] | None:  # type: ignore[override]
        return None
