# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The MCP import dialog adds disabled drafts and recognizes them after saving."""

from __future__ import annotations

import asyncio
from threading import Event

from textual.app import App
from textual.widgets import Button, ContentSwitcher, OptionList, Static, TextArea

from chrys.app.tui import i18n as tui_i18n
from chrys.app.tui.i18n import LocaleController, render_str
from chrys.app.tui.screens.agents import import_mcp_dialog
from chrys.app.tui.screens.agents.panels.mcp import MCPConfigPanel, MCPConnectionCard
from chrys.app.tui.widgets import Checkbox
from chrys.foundation.config.settings import Settings
from chrys.service.mcp.importers import (
    FieldOrigin,
    ImportContext,
    ImportWarning,
    McpImportCandidate,
    McpImportResult,
    Problem,
    WarningKind,
)
from chrys.service.profiles.agents.schema import MCPServerConfig
from tests.app.tui.screens._agent_config_support import make_profile, open_agent_config, registry_with
from tests.app.tui.screens._mcp_import_support import (
    ControlledSource,
    FakeSource,
    ImportPanelApp,
    confirm_import,
    open_import,
)
from tests.support.pilot_barrier import screen_is_settled
from tests.support.waiting import wait_for


async def test_import_review_save_and_reopen(monkeypatch):
    source_path = "/source/.claude.json"
    clean = MCPServerConfig("Alpha", "stdio", command="python", enabled=False)
    with_warnings = MCPServerConfig(
        "Beta",
        "http",
        url="https://example.test/mcp",
        headers={"Authorization": "${TOKEN:-sensitive-default}"},
        enabled=False,
        description="Original description.",
    )
    warnings = (
        ImportWarning(
            WarningKind.NOT_IMPORTED,
            (FieldOrigin(source_path, "mcpServers.Beta.timeout"), FieldOrigin(source_path, "mcpServers.Beta.oauth")),
        ),
        ImportWarning(
            WarningKind.VARIABLE_DEFAULT_NOT_SUPPORTED,
            (FieldOrigin(source_path, "mcpServers.Beta.headers.Authorization"),),
            "TOKEN",
        ),
    )
    source = FakeSource(
        "claude",
        "Claude Code",
        McpImportResult(
            (
                McpImportCandidate(" ", source_path, None, Problem.INVALID_CONFIGURATION, "mcpServers. "),
                McpImportCandidate("Beta", source_path, with_warnings, warnings=warnings),
                McpImportCandidate("Alpha", source_path, clean),
                McpImportCandidate("Broken", source_path, None, Problem.INVALID_CONFIGURATION, "mcpServers.Broken"),
                McpImportCandidate("\x1b\t", source_path, None, Problem.VALUE_NOT_REPRESENTABLE, "name"),
            )
        ),
    )
    monkeypatch.setattr(import_mcp_dialog, "IMPORT_SOURCES", (source,))
    registry = registry_with(make_profile("Local", display_name="Local", description="Local agent"))

    async with open_agent_config(registry, current_profile="Local", initial_tab="mcp") as (screen, pilot):
        dialog, (first, second, control, blank, broken) = await open_import(screen.app, pilot, 5)
        assert not dialog.query(".mcp-import-error")
        assert [item.imported.name for item in (first, second) if item.imported] == ["Alpha", "Beta"]
        assert "mcpServers." in str(blank.card.query_one(".config-card-title").render())
        assert "name" in str(control.card.query_one(".config-card-title").render())
        assert control.tick.disabled
        for item in (blank, broken):
            assert item.tick.disabled
            assert str(item.card.badge.render()) == "Can't import"
            assert "Fix it in the original configuration file" in " ".join(
                str(note.render()) for note in item.card.query(".mcp-import-notes Static")
            )
        assert not second.card.query(".config-card-body")
        second.card.set_collapsed(False, scroll_visible=False)
        await wait_for(lambda: bool(second.card.query("#mcp-desc-1")), pilot=pilot, description="preview expanded")
        preview_description = second.card.query_one("#mcp-desc-1", TextArea).text
        first.tick.value = second.tick.value = True

        confirmation = await confirm_import(dialog, pilot)
        await wait_for(lambda: screen_is_settled(pilot.app, confirmation), pilot=pilot)
        assert str(confirmation.query_one("#confirm-container").border_title) == "Confirm Importing 2 MCP Servers"
        assert (
            str(confirmation.query_one("#confirm-message", Static).render())
            == "Claude Code\n  - Alpha (STDIO · python)\n  - Beta (HTTP · example.test)"
        )
        confirmation.query_one("#confirm-no", Button).press()
        await wait_for(lambda: screen.app.screen is dialog, pilot=pilot, description="back returns to import dialog")
        panel = screen.query_one(MCPConfigPanel)
        assert not panel.query(MCPConnectionCard)
        assert first.tick.value and second.tick.value

        confirmation = await confirm_import(dialog, pilot)
        confirmation.query_one("#confirm-yes", Button).press()
        await wait_for(
            lambda: len(panel.query(MCPConnectionCard)) == 2 and screen.app.screen is screen,
            pilot=pilot,
            description="draft cards inserted",
        )
        cards = list(panel.query(MCPConnectionCard))
        assert all(not card.collapsed for card in cards)
        beta, alpha = panel.get_config()
        assert (beta.name, alpha.name) == ("Beta", "Alpha")
        for config in (alpha, beta):
            assert (config.enabled, config.tool_name_prefix, config.request_timeout) == (False, "", None)
            assert (config.allowed_tools, config.use_progressive_disclosure, config.always_load) == (None, False, [])
        assert beta.description == preview_description
        assert beta.description.startswith(f"Original description.\nImported from Claude Code ({source_path}).")
        assert beta.description.count("⚠") == 2
        assert all(item.field in beta.description for warning in warnings for item in warning.items)
        assert "{{TOKEN}}" in beta.description
        assert "sensitive-default" not in beta.description
        assert "Imported 2 MCP servers (disabled and unsaved)" in [
            notification.message for notification in screen.app._notifications
        ]

        persisted = registry.get("Local")
        assert persisted is not None and not persisted.tools.mcp
        cards[0].query_one("#mcp-enabled-0", Checkbox).value = True
        save = screen.query_one("#ac-save", Button)
        await wait_for(lambda: not save.disabled, pilot=pilot, description="Save is enabled")
        save.press()
        await pilot.pause()
        saved = registry.get("Local")
        assert saved is not None
        assert {server.name: server.enabled for server in saved.tools.mcp} == {"Alpha": False, "Beta": True}, [
            notice.message for notice in screen.app._notifications
        ]
        assert next(server.description for server in saved.tools.mcp if server.name == "Beta") == preview_description

        _dialog, (added_alpha, added_beta, *_refused) = await open_import(screen.app, pilot, 5)
        for item in (added_alpha, added_beta):
            assert item.tick.disabled and str(item.card.badge.render()) == "Already added"


async def test_switch_reuses_cards_and_preloaded_results():
    gate = Event()
    first, second, slow = ControlledSource("alpha"), ControlledSource("beta"), ControlledSource("gamma", gate=gate)
    dialog = import_mcp_dialog.ImportMcpServersDialog(
        workspace_cwd=None, existing=(), locale_controller=None, sources=(first, second, slow)
    )
    async with App().run_test() as pilot:
        try:
            await pilot.app.push_screen(dialog)
            options = dialog.query_one(OptionList)
            switcher = dialog.query_one(ContentSwitcher)
            await wait_for(lambda: dialog.query(import_mcp_dialog._ImportItem) and slow.reads, pilot=pilot)
            alpha = dialog.query_one(import_mcp_dialog._ImportItem)
            alpha.card.set_collapsed(False, scroll_visible=False)
            alpha.tick.value = True
            await wait_for(lambda: "Alpha (1)" in str(options.get_option("alpha").prompt), pilot=pilot)
            assert second.reads == 1

            options.highlighted = options.get_option_index("beta")
            await wait_for(lambda: switcher.current == "mcp-import-source-beta", pilot=pilot)
            beta = switcher.visible_content.query_one(import_mcp_dialog._ImportItem)
            assert beta.tick.disabled and str(beta.card.badge.render()) == "Duplicate"

            options.highlighted = options.get_option_index("gamma")
            options.highlighted = options.get_option_index("alpha")
            await pilot.pause()
            assert switcher.current == "mcp-import-source-alpha"
            assert switcher.visible_content.query_one(import_mcp_dialog._ImportItem) is alpha
            assert not alpha.card.collapsed and alpha.tick.value

            gate.set()
            await dialog.workers.wait_for_complete()
            options.highlighted = options.get_option_index("gamma")
            await wait_for(lambda: switcher.current == "mcp-import-source-gamma", pilot=pilot)
            gamma = switcher.visible_content.query_one(import_mcp_dialog._ImportItem)
            assert gamma.tick.disabled and str(gamma.card.badge.render()) == "Duplicate"

            options.highlighted = options.get_option_index("alpha")
            await wait_for(lambda: switcher.current == "mcp-import-source-alpha", pilot=pilot)
            restored = switcher.visible_content.query_one(import_mcp_dialog._ImportItem)
            assert restored is alpha
            assert not restored.card.collapsed and restored.tick.value
            assert (first.reads, second.reads, slow.reads) == (1, 1, 1)
        finally:
            gate.set()


async def test_unmount_during_grace_cancels_pending_import(monkeypatch):
    gate = Event()
    source = ControlledSource("alpha", gate=gate)
    monkeypatch.setattr(import_mcp_dialog, "IMPORT_SOURCES", (source,))
    monkeypatch.setattr(import_mcp_dialog, "OPEN_GRACE_SECONDS", 10)
    app = ImportPanelApp()
    async with app.run_test() as pilot:
        try:
            panel = app.screen.query_one(MCPConfigPanel)
            app.screen.query_one("#mcp-import-btn", Button).press()
            await wait_for(lambda: panel._opening_import_loader is not None and source.reads == 1, pilot=pilot)
            loader = panel._opening_import_loader
            assert loader is not None
            await panel.remove()
            assert panel._opening_import_loader is None
            await wait_for(loader.initial_task.cancelled, pilot=pilot)
            gate.set()
            await pilot.pause()
            assert not any(isinstance(screen, import_mcp_dialog.ImportMcpServersDialog) for screen in app.screen_stack)
        finally:
            gate.set()


async def test_source_read_error_survives_switch():
    class FailingSource(FakeSource):
        def discover(self, ctx: ImportContext) -> McpImportResult:
            raise RuntimeError("boom")

    alpha = ControlledSource("alpha")
    broken = FailingSource("broken", "Broken", McpImportResult())
    dialog = import_mcp_dialog.ImportMcpServersDialog(
        workspace_cwd=None, existing=(), locale_controller=None, sources=(alpha, broken)
    )
    async with App().run_test() as pilot:
        await pilot.app.push_screen(dialog)
        options = dialog.query_one(OptionList)
        switcher = dialog.query_one(ContentSwitcher)
        await wait_for(lambda: bool(dialog.query(import_mcp_dialog._ImportItem)), pilot=pilot)

        options.highlighted = options.get_option_index("broken")
        await wait_for(
            lambda: (
                switcher.current == "mcp-import-source-broken"
                and "Couldn't load MCP configurations from Broken"
                in str(switcher.visible_content.query_one(".mcp-import-error", Static).render())
            ),
            pilot=pilot,
        )
        options.highlighted = options.get_option_index("alpha")
        await wait_for(lambda: switcher.current == "mcp-import-source-alpha", pilot=pilot)
        assert switcher.visible_content.query_one(import_mcp_dialog._ImportItem).imported is not None
        options.highlighted = options.get_option_index("broken")
        await wait_for(lambda: switcher.current == "mcp-import-source-broken", pilot=pilot)
        assert "Couldn't load MCP configurations from Broken" in str(
            switcher.visible_content.query_one(".mcp-import-error", Static).render()
        )


async def test_trimmed_card_dom_and_lru_eviction_preserves_state(monkeypatch):
    def make_source(source_id: str) -> FakeSource:
        return FakeSource(
            source_id,
            source_id.title(),
            McpImportResult(
                (
                    McpImportCandidate(
                        f"{source_id}-srv",
                        f"/{source_id}.json",
                        MCPServerConfig(f"{source_id}-srv", "stdio", command="python", enabled=False),
                    ),
                )
            ),
        )

    monkeypatch.setattr(import_mcp_dialog, "_MAX_MOUNTED_CARDS", 2)
    alpha, beta, gamma = make_source("alpha"), make_source("beta"), make_source("gamma")
    dialog = import_mcp_dialog.ImportMcpServersDialog(
        workspace_cwd=None, existing=(), locale_controller=None, sources=(alpha, beta, gamma)
    )
    async with App().run_test() as pilot:
        await pilot.app.push_screen(dialog)
        options = dialog.query_one(OptionList)
        switcher = dialog.query_one(ContentSwitcher)
        await wait_for(lambda: bool(dialog.query(import_mcp_dialog._ImportItem)), pilot=pilot)

        alpha_item = dialog.query_one(import_mcp_dialog._ImportItem)
        alpha_item.card.set_collapsed(False, scroll_visible=False)
        alpha_item.tick.value = True
        await pilot.pause()

        options.highlighted = options.get_option_index("beta")
        await wait_for(lambda: switcher.current == "mcp-import-source-beta", pilot=pilot)
        assert len(dialog.query(".mcp-import-servers")) == 2

        options.highlighted = options.get_option_index("gamma")
        await wait_for(lambda: switcher.current == "mcp-import-source-gamma", pilot=pilot)
        assert len(dialog.query(".mcp-import-servers")) == 2
        assert not dialog.query("#mcp-import-source-alpha")

        options.highlighted = options.get_option_index("alpha")
        await wait_for(lambda: switcher.current == "mcp-import-source-alpha", pilot=pilot)
        restored = switcher.visible_content.query_one(import_mcp_dialog._ImportItem)
        assert restored.tick.value and not restored.card.collapsed
        assert len(dialog.query(".mcp-import-servers")) == 2
        assert not dialog.query("#mcp-import-source-beta")


async def test_batch_duplicate_tick_disables_conflicts_and_blurs_focus():
    shared_candidates = tuple(
        McpImportCandidate(
            f"dup-{i}",
            "/alpha.json",
            MCPServerConfig(f"dup-{i}", "stdio", command="python", args=["shared.py"], enabled=False),
        )
        for i in range(3)
    )
    source = FakeSource("alpha", "Alpha", McpImportResult(shared_candidates))
    dialog = import_mcp_dialog.ImportMcpServersDialog(
        workspace_cwd=None, existing=(), locale_controller=None, sources=(source,)
    )

    async with App().run_test() as pilot:
        await pilot.app.push_screen(dialog)
        switcher = dialog.query_one(ContentSwitcher)
        await wait_for(
            lambda: (
                switcher.current == "mcp-import-source-alpha"
                and len(dialog.query(import_mcp_dialog._ImportItem)) == 3
                and screen_is_settled(pilot.app, dialog)
            ),
            pilot=pilot,
        )
        first, second, third = dialog.query(import_mcp_dialog._ImportItem)
        second.tick.focus()
        await wait_for(lambda: dialog.focused is second.tick, pilot=pilot)

        first.tick.value = True
        await wait_for(lambda: second.tick.disabled and third.tick.disabled, pilot=pilot)
        assert str(second.card.badge.render()) == "Duplicate"
        assert str(third.card.badge.render()) == "Duplicate"
        assert dialog.focused is not second.tick

        first.tick.value = False
        await wait_for(lambda: not second.tick.disabled and not third.tick.disabled, pilot=pilot)
        assert not second.card.badge.display
        assert not third.card.badge.display


async def test_locale_switch_during_pane_mount_recomposes_with_new_locale(monkeypatch):
    def make_refused_source(source_id: str, *, gate: Event | None = None) -> FakeSource:
        candidates = tuple(
            McpImportCandidate(
                f"{source_id}-{i}",
                f"/{source_id}.json",
                None,
                Problem.INVALID_CONFIGURATION,
                f"mcpServers.{source_id}-{i}",
            )
            for i in range(2)
        )
        source = ControlledSource(source_id, gate=gate)
        source.result = McpImportResult(candidates)
        return source

    monkeypatch.setattr(tui_i18n, "persist_locale", lambda _locale: None)
    monkeypatch.setattr(import_mcp_dialog, "_INITIAL_MOUNT_BATCH", 1)
    monkeypatch.setattr(import_mcp_dialog, "_HYDRATE_MOUNT_BATCH", 1)

    gate = Event()
    alpha = make_refused_source("alpha", gate=gate)
    beta = make_refused_source("beta")
    controller = LocaleController(Settings(locale="en"))
    dialog = import_mcp_dialog.ImportMcpServersDialog(
        workspace_cwd=None, existing=(), locale_controller=controller, sources=(alpha, beta)
    )

    async with App().run_test() as pilot:
        try:
            await pilot.app.push_screen(dialog)
            await wait_for(lambda: dialog.is_mounted and alpha.reads == 1, pilot=pilot)
            switcher = dialog.query_one(ContentSwitcher)
            options = dialog.query_one(OptionList)

            original_mount = switcher.mount
            mount_entered = asyncio.Event()
            release_mount = asyncio.Event()

            def gated_mount(*widgets, **kwargs):
                await_mount = original_mount(*widgets, **kwargs)
                if any(isinstance(widget, import_mcp_dialog._SourcePane) for widget in widgets):

                    async def _wait_and_mount():
                        mount_entered.set()
                        await release_mount.wait()
                        return await await_mount

                    return _wait_and_mount()
                return await_mount

            monkeypatch.setattr(switcher, "mount", gated_mount)

            # 1) Locale switches while _finish_initial() is suspended in switcher.mount(pane).
            gate.set()
            await asyncio.wait_for(mount_entered.wait(), timeout=5)
            controller.switch_locale("zh-Hans")
            zh_unavailable = render_str(controller.localizer, import_mcp_dialog._UNAVAILABLE.bind())
            assert zh_unavailable != "Can't import"
            release_mount.set()

            await wait_for(
                lambda: (
                    switcher.current == "mcp-import-source-alpha"
                    and len(switcher.visible_content.query(import_mcp_dialog._ImportItem)) == 2
                    and all(
                        str(item.card.badge.render()) == zh_unavailable
                        for item in switcher.visible_content.query(import_mcp_dialog._ImportItem)
                    )
                ),
                pilot=pilot,
                description="initial pane recomposes with zh-Hans locale",
            )

            # 2) Locale switches while _mount_source() is suspended in switcher.mount(pane).
            mount_entered.clear()
            release_mount.clear()
            options.highlighted = options.get_option_index("beta")
            await asyncio.wait_for(mount_entered.wait(), timeout=5)
            controller.switch_locale("en")
            release_mount.set()

            await wait_for(
                lambda: (
                    switcher.current == "mcp-import-source-beta"
                    and len(switcher.visible_content.query(import_mcp_dialog._ImportItem)) == 2
                    and all(
                        str(item.card.badge.render()) == "Can't import"
                        for item in switcher.visible_content.query(import_mcp_dialog._ImportItem)
                    )
                ),
                pilot=pilot,
                description="switched pane recomposes with en locale",
            )
        finally:
            gate.set()
            release_mount.set()


async def test_hydration_cancel_at_mount_keeps_card_count_accurate(monkeypatch):
    candidates = tuple(
        McpImportCandidate(
            f"srv-{i}",
            "/alpha.json",
            MCPServerConfig(f"srv-{i}", "stdio", command="python", enabled=False),
        )
        for i in range(5)
    )
    alpha = FakeSource("alpha", "Alpha", McpImportResult(candidates))
    beta = ControlledSource("beta")

    monkeypatch.setattr(import_mcp_dialog, "_INITIAL_MOUNT_BATCH", 1)
    monkeypatch.setattr(import_mcp_dialog, "_HYDRATE_MOUNT_BATCH", 2)

    original_pane_mount = import_mcp_dialog._SourcePane.mount
    chunk_mount_entered = asyncio.Event()
    stall_forever = asyncio.Event()

    def stalling_pane_mount(self_pane, *widgets, **kwargs):
        await_mount = original_pane_mount(self_pane, *widgets, **kwargs)
        if self_pane.dialog._hydrating_pane is self_pane and any(
            isinstance(widget, import_mcp_dialog._ImportItem) for widget in widgets
        ):

            async def _stall():
                chunk_mount_entered.set()
                await stall_forever.wait()
                return await await_mount

            return _stall()
        return await_mount

    monkeypatch.setattr(import_mcp_dialog._SourcePane, "mount", stalling_pane_mount)

    dialog = import_mcp_dialog.ImportMcpServersDialog(
        workspace_cwd=None, existing=(), locale_controller=None, sources=(alpha, beta)
    )
    async with App().run_test() as pilot:
        try:
            await pilot.app.push_screen(dialog)
            await asyncio.wait_for(chunk_mount_entered.wait(), timeout=5)

            # Switching sources cancels the in-flight hydration worker while awaiting mount.
            options = dialog.query_one(OptionList)
            switcher = dialog.query_one(ContentSwitcher)
            options.highlighted = options.get_option_index("beta")
            await wait_for(lambda: switcher.current == "mcp-import-source-beta", pilot=pilot)

            alpha_pane = dialog._source_panes["alpha"]
            mounted_cards = [child for child in alpha_pane.children if isinstance(child, import_mcp_dialog._ImportItem)]
            assert len(mounted_cards) == 3
            assert alpha_pane.card_count == len(mounted_cards)
        finally:
            stall_forever.set()


async def test_switching_source_during_initial_mount_keeps_selected_source(monkeypatch):
    gate = Event()
    alpha = ControlledSource("alpha", gate=gate)
    alpha.result = McpImportResult(
        (
            McpImportCandidate(
                "alpha-srv", "/alpha.json", MCPServerConfig("alpha-srv", "stdio", command="python", enabled=False)
            ),
        )
    )
    beta = FakeSource(
        "beta",
        "Beta",
        McpImportResult(
            (
                McpImportCandidate(
                    "beta-srv", "/beta.json", MCPServerConfig("beta-srv", "stdio", command="node", enabled=False)
                ),
            )
        ),
    )

    dialog = import_mcp_dialog.ImportMcpServersDialog(
        workspace_cwd=None, existing=(), locale_controller=None, sources=(alpha, beta)
    )

    async with App().run_test() as pilot:
        mount_entered = asyncio.Event()
        release_mount = asyncio.Event()
        try:
            await pilot.app.push_screen(dialog)
            await wait_for(lambda: dialog.is_mounted and alpha.reads == 1, pilot=pilot)
            switcher = dialog.query_one(ContentSwitcher)
            options = dialog.query_one(OptionList)

            original_mount = switcher.mount

            def gated_mount(*widgets, **kwargs):
                await_mount = original_mount(*widgets, **kwargs)
                if any(
                    isinstance(widget, import_mcp_dialog._SourcePane) and widget.source.source_id == "alpha"
                    for widget in widgets
                ):

                    async def _wait_and_mount():
                        mount_entered.set()
                        await release_mount.wait()
                        return await await_mount

                    return _wait_and_mount()
                return await_mount

            monkeypatch.setattr(switcher, "mount", gated_mount)

            gate.set()
            await asyncio.wait_for(mount_entered.wait(), timeout=5)
            # Switch away while _finish_initial() is still awaiting switcher.mount(alpha_pane).
            options.highlighted = options.get_option_index("beta")
            await wait_for(lambda: switcher.current == "mcp-import-source-beta", pilot=pilot)
            release_mount.set()
            await pilot.pause()

            assert switcher.current == "mcp-import-source-beta"
            # Switching back reuses the mounted alpha pane without DuplicateIds.
            options.highlighted = options.get_option_index("alpha")
            await wait_for(lambda: switcher.current == "mcp-import-source-alpha", pilot=pilot)
        finally:
            gate.set()
            release_mount.set()
