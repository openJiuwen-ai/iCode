# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The plugin manager shows one card per plugin and opens its agent settings."""

from __future__ import annotations

import asyncio
from pathlib import Path

import pytest
from textual.containers import VerticalScroll
from textual.widgets import Button, OptionList, Static

from chrys.app.plugin_extensions import preview_extension_mount
from chrys.app.tui.screens.agents.panels.plugin_extensions import PluginExtensions, _MountButton
from chrys.foundation.config.settings import Settings
from chrys.foundation.platform import get_platform
from chrys.service.plugins.plan import apply_plan, plan_install
from chrys.service.plugins.runtime import read_catalog
from chrys.service.profiles.agents.schema import AgentProfile
from tests.app.tui.screens._agent_config_support import (
    _registry,
    _wait_for_active_screen,
    _wait_for_confirm_button,
    _wait_for_selectors,
)
from tests.app.tui.screens.test_agent_plugin_extensions import _install, _listing, _package
from tests.support.waiting import wait_for


def test_inherited_inactive_plugin_shows_package_state_once(tmp_path: Path) -> None:
    from chrys.app.plugin_management import preview_command
    from chrys.app.plugin_summary import PluginSummary

    _install(tmp_path, "user")
    config = get_platform().config_dir
    agent = ("Code", _listing(tmp_path).profile_id)
    here = preview_command(config, tmp_path, ["list"], agent=agent)
    defaults = preview_command(config, tmp_path, ["list", "--scope", "user"], agent=agent)
    _, _, fields = PluginSummary().plugin_item(
        here["plugins"][0], here["target_scope"], None, default=defaults["plugins"][0]
    )
    assert fields == [("Plugin", "Inactive"), ("Extensions for Code", "Not enabled (global default)")]

    _install(tmp_path, "workdir", attach=True)
    here = preview_command(config, tmp_path, ["list"], agent=agent)
    _, _, fields = PluginSummary().plugin_item(
        here["plugins"][0], here["target_scope"], None, default=defaults["plugins"][0]
    )
    assert ("Global defaults", "Inactive") in fields


@pytest.mark.parametrize("command", ["list --scope user", "--scope user", "list", "", "agents plugins"])
async def test_plugin_overview_keeps_target_and_scope(tmp_path: Path, monkeypatch, command: str) -> None:
    from tests.support.tui_app_harness import ShutdownOnlyEngine, await_engine_startup, make_chrys_app

    class Engine(ShutdownOnlyEngine):
        async def start(self, profile):
            pass

    managed = command in ("", "agents plugins")
    monkeypatch.chdir(tmp_path)
    registry = _registry()
    if managed:
        await asyncio.to_thread(
            _package,
            tmp_path,
            "kit",
            extra="""  shortcut/help: {path: hi.md}
  agent/review: {path: agent.yaml}
bindings:
  agent/review:
    extensions: [{ref: extension/tools}]
""",
        )
        target = "acme/kit:agent/review"
    else:
        await asyncio.to_thread(_install, tmp_path, "user", attach=True)
        listing = _listing(tmp_path)
        preview, _ = preview_extension_mount(get_platform().config_dir, tmp_path, listing, listing.rows[0])
        await preview.confirm(get_platform().config_dir)
        registry.register(
            AgentProfile(name="Alpha", id="aabbcc009911", display_name="Code", description="Test", instructions="Test")
        )
        target = "Code"
    catalog = await asyncio.to_thread(read_catalog, tmp_path)
    app = make_chrys_app(
        tmp_path / "sessions",
        settings=Settings(locale="en"),
        engine=Engine(),
        agent_registry=registry,
        profile_name="Code",
        startup_workspace_cwd=str(tmp_path),
    )
    async with app.run_test(size=(120, 40)) as pilot:
        await await_engine_startup(app, pilot)
        catalog.publish(registry, None)
        screen = app.screen
        screen.set_startup_agent_loading(False)
        screen._state.runtime.profile_name = target
        if command == "agents plugins":
            screen._open_agent_config_tab("plugins")
        else:
            screen._open_plugins(command)
        await wait_for(
            lambda: bool(app.screen.query("#plugin-list")), pilot=pilot, timeout=8, description="plugin manager"
        )
        manager = app.screen
        await _wait_for_selectors(manager, pilot, ".plugin-details", "#plugin-help")
        assert not manager.query(OptionList)
        assert len(manager.query(".plugin-card")) == 1
        card = manager.query_one(".plugin-card")
        body = "\n".join(str(field.render()) for field in card.query(Static))
        assert f"Extensions for {target}" in body and "Enabled" in body
        if command == "list":
            assert "Current directory Not enabled" in body and "Global defaults Enabled" in body
            assert body.count("acme/review") == 1
        else:
            assert "Not enabled" not in body
        if managed:
            assert screen._suggestions.resolve_typed_name("/help").kind == "command"
            assert "/acme/kit:shortcut/help" in body
            assert "chat:" + target in catalog.extensions and not manager.query(".plugin-manage")
            manager.query_one(".plugin-details", Button).press()
            yes = await _wait_for_confirm_button(app, pilot)
            details = str(app.screen.query_one("#confirm-message", Static).render())
            assert details.count("acme/kit  ·  1.0.0") == 1
            yes.press()
            await _wait_for_active_screen(app, pilot, manager)
            await pilot.click(offset=(0, 0))
            await _wait_for_active_screen(app, pilot, screen)
            return
        assert "chat:Code" not in catalog.extensions
        await pilot.resize_terminal(64, 24)
        await pilot.pause()
        details_button = card.query_one(".plugin-details", Button)
        manage_button = card.query_one(".plugin-manage", Button)
        badge = card.query_one(".plugin-badge")
        assert badge.region.y == details_button.region.y == manage_button.region.y
        assert badge.region.right < details_button.region.x < details_button.region.right < manage_button.region.x
        assert manage_button.region.right == card.content_region.right
        assert card.query_one(".plugin-metadata").region.x == badge.region.x
        await pilot.resize_terminal(52, 24)
        await pilot.pause()
        assert badge.region.bottom <= details_button.region.y == manage_button.region.y
        assert manage_button.region in card.content_region
        details_button.focus()
        await pilot.press("enter")
        yes = await _wait_for_confirm_button(app, pilot, timeout=8)
        details = str(app.screen.query_one("#confirm-message", Static).render())
        assert "acme/review" in details
        if command == "list":
            assert "Current directory" in details and "Global defaults" in details
        assert not app.screen.query("#confirm-no")
        yes.press()
        await _wait_for_active_screen(app, pilot, manager)
        manager.query_one(".plugin-manage", Button).press()
        await wait_for(
            lambda: bool(app.screen.query(_MountButton)), pilot=pilot, timeout=10, description="global plugin settings"
        )
        panel = app.screen.query_one(PluginExtensions)
        assert panel.agent_name == "Code"
        assert [(b.listing.scope, b.row.checked) for b in panel.query(_MountButton)] == [
            ("workdir", False),
            ("user", True),
        ]


async def test_manager_shows_both_scopes_and_selects_dormant_directory_extension(tmp_path: Path, monkeypatch) -> None:
    from tests.support.tui_app_harness import ShutdownOnlyEngine, await_engine_startup, make_chrys_app

    class Engine(ShutdownOnlyEngine):
        async def start(self, profile):
            pass

    monkeypatch.chdir(tmp_path)
    app = make_chrys_app(
        tmp_path / "sessions",
        settings=Settings(locale="en"),
        engine=Engine(),
        agent_registry=_registry(),
        profile_name="Code",
        startup_workspace_cwd=str(tmp_path),
    )
    async with app.run_test(size=(80, 24)) as pilot:
        await await_engine_startup(app, pilot)
        main = app.screen
        main.set_startup_agent_loading(False)
        main._state.runtime.profile_name = "Code"
        main._open_plugins("")
        await wait_for(
            lambda: bool(app.screen.query("#plugin-footer")), pilot=pilot, timeout=8, description="empty inventory"
        )
        assert "/plugins install" in str(app.screen.query_one("#plugin-footer", Static).render())
        assert not app.screen.query(Button)
        await pilot.press("escape")
        await _wait_for_active_screen(app, pilot, main)
        for name in ("kit", "sky", "ui", "vm", "web"):
            _package(tmp_path, name)
        pkg = tmp_path / "global"
        pkg.mkdir()
        (pkg / "icode.plugin.yaml").write_text(
            "plugin_api: 1\nid: acme/review\nversion: 1.0.0\ncomponents:\n  shortcut/go: {path: go.md}\n",
            encoding="utf-8",
        )
        (pkg / "go.md").write_text("Go", encoding="utf-8")
        config = get_platform().config_dir
        plan, source = plan_install(config, str(pkg), scope="user")
        apply_plan(config, plan, fetched_source=source, confirm_digest=plan.plan_digest)
        _install(tmp_path, version="2.0.0")
        main._open_plugins("")
        await wait_for(
            lambda: bool(app.screen.query("#plugin-list")), pilot=pilot, timeout=8, description="plugin inventory"
        )
        manager = app.screen
        await _wait_for_selectors(manager, pilot, ".plugin-manage", "#plugin-help")
        await pilot.pause()
        assert not manager.query(OptionList)
        assert len(manager.query(".plugin-card")) == 6
        cards = list(manager.query(".plugin-card"))
        card = next(c for c in cards if c.name == "acme/review")
        body = "\n".join(str(field.render()) for field in card.query(Static))
        assert "1.0.0" in body and "2.0.0" in body and "checks" in body
        assert "Extensions for Code" not in body
        scroll = manager.query_one("#plugin-list", VerticalScroll)
        assert scroll.max_scroll_y > 0
        assert scroll.vertical_scrollbar.region.right == scroll.parent.region.right - 1
        help_line = manager.query_one("#plugin-help", Static)
        assert "/man plugins" in str(help_line.render())
        assert not manager.query("#plugin-close")
        assert help_line.region.bottom == help_line.parent.content_region.bottom
        help_y = help_line.region.y
        cards[-1].query_one(".plugin-details", Button).focus()
        await pilot.press("tab")
        await pilot.pause()
        assert scroll.scroll_y > 0 and manager.focused is cards[-1].query_one(".plugin-manage", Button)
        assert help_line.region.y == help_y
        manage = card.query_one(".plugin-manage", Button)
        manage.focus()
        await pilot.press("enter")
        await wait_for(
            lambda: sum(b.listing.scope == "workdir" for b in app.screen.query(_MountButton)) == 6,
            pilot=pilot,
            timeout=10,
            description="selected plugin first",
        )
        await pilot.pause()
        panel = app.screen.query_one(PluginExtensions)
        assert panel.max_scroll_y > 0
        assert panel.vertical_scrollbar.region.right == panel.region.right
        assert panel.query_one(".plugin-row").region.right + 1 == panel.vertical_scrollbar.region.x
        row = app.screen.query(_MountButton).first().row
        assert row.plugin == "acme/review" and row.version == "2.0.0" and not row.checked
