# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""F2 and /plugins explain how to resume a disabled or updated Python extension."""

from __future__ import annotations

import shlex
from typing import TYPE_CHECKING

import pytest
from textual.widgets import Label

from chrys.app.plugin_extensions import list_extension_mounts, preview_extension_mount
from chrys.app.plugin_management import preview_command
from chrys.app.plugin_summary import PluginSummary
from chrys.app.tui.screens.agents.panels.plugin_extensions import _MountButton
from chrys.foundation.platform import get_platform
from chrys.service.plugins.bindings import native_consumers
from chrys.service.plugins.managed_extensions import check_loaded_extensions, prepare_extensions
from chrys.service.plugins.plan import apply_plan, plan_configure, plan_disable, plan_install
from chrys.service.plugins.runtime import read_catalog
from chrys.service.profiles.agents.schema import AgentProfile
from tests.app.tui.screens._agent_config_support import _registry, _wait_for_selectors, open_agent_config
from tests.app.tui.screens.test_agent_plugin_extensions import _action_button, _install, _listing, _package
from tests.service.plugins._extensions import attach_conflicting_tools

if TYPE_CHECKING:
    from pathlib import Path

    from chrys.foundation.models.plugins import ScopeKind


@pytest.mark.parametrize("upgrade", [True, False])
async def test_plugin_state_reflects_loaded_code_and_still_allows_disable(tmp_path: Path, upgrade: bool) -> None:
    config = get_platform().config_dir
    if upgrade:
        attach_conflicting_tools(tmp_path, "lint_check")
    else:
        _install(tmp_path, "user", attach=True)  # The fixture raises SystemExit on import.
    entries = read_catalog(tmp_path).extensions["chat:Code"]
    await prepare_extensions(entries, str(tmp_path))
    if upgrade:
        check_loaded_extensions(entries)
        manifest = tmp_path / "package" / "icode.plugin.yaml"
        manifest.write_text(manifest.read_text(encoding="utf-8").replace("1.0.0", "2.0.0"), encoding="utf-8")
        change = preview_command(config, tmp_path, ["update", "acme/tools", "--scope", "user"])
        result = await change.confirm(config)
        receipt = PluginSummary().result(result, tmp_path, change.operation).plain
        assert "Restart iCode" in receipt and "next turn" not in receipt
    with pytest.raises(ValueError, match="Restart" if upgrade else "Cannot load"):
        check_loaded_extensions(read_catalog(tmp_path).extensions["chat:Code"])

    expected = "Restart iCode" if upgrade else "Failed to load"
    data = preview_command(config, tmp_path, [], agent=("Code", native_consumers()["chat:Code"]["profile"]))
    assert expected in PluginSummary().result(data, tmp_path).plain
    async with open_agent_config(
        _registry(), current_profile="Code", initial_tab="plugins", workspace_cwd=str(tmp_path)
    ) as (screen, pilot):
        await _wait_for_selectors(screen, pilot, ".plugin-row")
        assert any(expected in str(label.render()) for label in screen.query(Label))
        button = screen.query_one(_MountButton)
        assert button.row.checked and not button.disabled and button.row.edit.hide
    async with open_agent_config(
        _registry(), current_profile="QA", initial_tab="plugins", workspace_cwd=str(tmp_path)
    ) as (screen, pilot):
        await _wait_for_selectors(screen, pilot, ".plugin-status")
        assert str(screen.query_one(".plugin-status", Label).render()) == "Off"
        assert not screen.query(".plugin-default")


async def test_child_extension_restart_hint_preserves_the_parent_toggle(tmp_path: Path) -> None:
    config = get_platform().config_dir
    child = "chat:Code/sub_agents:Explore"
    attach_conflicting_tools(tmp_path, "lint_check", child)
    await prepare_extensions(read_catalog(tmp_path).extensions[child], str(tmp_path))
    manifest = tmp_path / "package" / "icode.plugin.yaml"
    manifest.write_text(manifest.read_text(encoding="utf-8").replace("1.0.0", "2.0.0"), encoding="utf-8")
    await preview_command(config, tmp_path, ["update", "acme/tools", "--scope", "user"]).confirm(config)
    for name in ("Code", "QA"):
        agent = _registry().get(name)
        data = preview_command(config, tmp_path, [], agent=(name, agent.id))
        summary = PluginSummary().result(data, tmp_path).plain
        assert ("Explore" in summary and "Restart iCode" in summary) == (name == "Code")
    async with open_agent_config(
        _registry(), current_profile="Code", initial_tab="plugins", workspace_cwd=str(tmp_path)
    ) as (screen, pilot):
        await _wait_for_selectors(screen, pilot, "_MountButton")
        assert any(
            "Explore" in str(label.render()) and "Restart iCode" in str(label.render()) for label in screen.query(Label)
        )
        assert all(not button.row.checked for button in screen.query(_MountButton))


@pytest.mark.parametrize("action, drop_setting", [("update", False), ("rollback", False), ("update", True)])
async def test_directory_extension_revision_warns_before_reauthorization(
    tmp_path: Path, action: str, drop_setting: bool
) -> None:
    config = get_platform().config_dir
    package = tmp_path / "kit"
    package.mkdir()
    manifest = package / "icode.plugin.yaml"
    setting = "settings: {language: {type: string, default: en}}\n"
    manifest.write_text(
        f"plugin_api: 1\nid: acme/kit\nversion: 1.0.0\n{setting if drop_setting else ''}components:\n"
        "  shortcut/hello: {path: hi.md}\n  extension/tools: {path: tools.py, runtime: host, exports: {}}\n",
        encoding="utf-8",
    )
    (package / "hi.md").write_text("Hello", encoding="utf-8")
    (package / "tools.py").write_text(
        "from chrys.extensions import Extension\nextension = Extension()\n", encoding="utf-8"
    )
    plan, source = plan_install(config, str(package), scope="user")
    apply_plan(config, plan, fetched_source=source, confirm_digest=plan.plan_digest)
    updated = manifest.read_text(encoding="utf-8").replace("1.0.0", "2.0.0")
    manifest.write_text(updated.replace(setting, ""), encoding="utf-8")
    if action == "rollback":
        upgrade = preview_command(config, tmp_path, ["update", "acme/kit", "--scope", "user"])
        assert "Restart iCode" not in PluginSummary().preview(upgrade).plain
        await upgrade.confirm(config)

    listing = _listing(tmp_path, "user" if drop_setting else "workdir")
    attach, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
    await attach.confirm(config)
    if drop_setting:
        local = plan_configure(config, "acme/kit", scope="workdir", primary_cwd=tmp_path, set_values={"language": "fr"})
        apply_plan(config, local, confirm_digest=local.plan_digest)
    entries = read_catalog(tmp_path).extensions["chat:Code"]
    await prepare_extensions(entries, str(tmp_path))
    check_loaded_extensions(entries)

    change = preview_command(config, tmp_path, [action, "acme/kit", "--scope", "user"])
    result = await change.confirm(config)
    receipt = PluginSummary().result(result, tmp_path, change.operation).plain
    assert "Restart iCode" in receipt and "next turn" not in receipt
    listing = _listing(tmp_path)
    row = listing.rows[0]
    assert row.status == "reconfirm"
    preview, restored = preview_extension_mount(config, tmp_path, listing, row)
    assert (restored is not None) == drop_setting
    assert PluginSummary().extension_change(preview, row, "Code", restored).plain.count("Restart iCode") == 1
    data = preview_command(config, tmp_path, [], agent=("Code", listing.profile_id))
    assert "Restart iCode" in PluginSummary().result(data, tmp_path).plain
    async with open_agent_config(
        _registry(), current_profile="Code", initial_tab="plugins", workspace_cwd=str(tmp_path)
    ) as (screen, pilot):
        await _wait_for_selectors(screen, pilot, ".plugin-row")
        assert any("Restart iCode" in str(label.render()) for label in screen.query(Label))
    await preview.confirm(config)
    with pytest.raises(ValueError, match="Restart iCode"):
        check_loaded_extensions(read_catalog(tmp_path).extensions["chat:Code"])


@pytest.mark.parametrize("global_agent", ["Code", "QA"])
async def test_restoring_global_version_previews_restart_after_loading_local_update(
    tmp_path: Path, global_agent: str, monkeypatch
) -> None:
    attach_conflicting_tools(tmp_path, "lint_check", global_agent)
    config = get_platform().config_dir
    manifest = tmp_path / "package" / "icode.plugin.yaml"
    manifest.write_text(manifest.read_text(encoding="utf-8").replace("1.0.0", "2.0.0"), encoding="utf-8")
    for command in (
        "install ./package --scope workdir --inactive",
        "configure acme/tools --scope workdir --consumer Code --attach extensions=extension/first",
    ):
        change = preview_command(config, tmp_path, command.split())
        result = await change.confirm(config)
    assert "next turn" in PluginSummary().result(result, tmp_path, change.operation).plain
    listing = _listing(tmp_path)
    row = listing.rows[0]
    preview, restored = preview_extension_mount(config, tmp_path, listing, row)
    assert "Restart iCode" not in PluginSummary().extension_change(preview, row, "Code", restored).plain
    assert "Restart iCode" not in PluginSummary().preview(preview, restored=restored).plain

    await prepare_extensions(read_catalog(tmp_path).extensions["chat:Code"], str(tmp_path))
    listing = _listing(tmp_path)
    row = listing.rows[0]
    preview, restored = preview_extension_mount(config, tmp_path, listing, row)
    body = PluginSummary().extension_change(preview, row, "Code", restored).plain
    assert ("global version 1.0.0" if global_agent == "Code" else "QA") in body
    assert body.count("Restart iCode") == 1
    assert PluginSummary().preview(preview, restored=restored).plain.count("Restart iCode") == 1
    if global_agent == "Code":
        await preview.confirm(config)
    else:
        await _detach_via_plugins(tmp_path, row.edit.detach[0], monkeypatch)
    with pytest.raises(ValueError, match="Restart iCode"):
        check_loaded_extensions(read_catalog(tmp_path).extensions[f"chat:{global_agent}"])


async def _detach_via_plugins(tmp_path: Path, mount: str, monkeypatch) -> None:
    from textual.widgets import Static

    from chrys.foundation.config.settings import Settings
    from tests.app.tui.screens._agent_config_support import _wait_for_confirm_button
    from tests.support.tui_app_harness import ShutdownOnlyEngine, await_engine_startup, make_chrys_app
    from tests.support.waiting import wait_for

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
    async with app.run_test(size=(120, 40)) as pilot:
        await await_engine_startup(app, pilot)
        main = app.screen
        main.set_startup_agent_loading(False)
        main._open_plugins(f"configure acme/tools --scope workdir --detach {mount}")
        yes = await _wait_for_confirm_button(app, pilot)
        preview = app.screen
        assert str(preview.query_one("#confirm-message", Static).render()).count("Restart iCode") == 1
        yes.press()
        await wait_for(lambda: app.screen is not preview, pilot=pilot, description="preview dismissed")
        await _wait_for_confirm_button(app, pilot)
        receipt = str(app.screen.query_one("#confirm-message", Static).render())
        assert receipt.count("Restart iCode") == 1 and "next turn" not in receipt


@pytest.mark.parametrize("scope", ["user", "workdir"])
@pytest.mark.parametrize("disabled", [True, False])
async def test_saved_attachment_shows_enable_command_only_when_disabled(
    tmp_path: Path, disabled: bool, scope: ScopeKind
) -> None:
    _install(tmp_path, scope, attach=True)
    config = get_platform().config_dir
    if disabled:
        await preview_command(config, tmp_path, ["disable", "acme/review", "--scope", scope]).confirm(config)
    command = f"plugin enable acme/review --scope {scope}"
    async with open_agent_config(
        _registry(), current_profile="Code", initial_tab="plugins", workspace_cwd=str(tmp_path)
    ) as (screen, pilot):
        button = await _action_button(screen, pilot, not disabled, scope=scope)
        assert any(command in str(label.render()) for label in screen.query(".plugin-detail")) == disabled
        if disabled:
            assert button.row.action("Code") == "remove"
    if disabled:
        await preview_command(config, tmp_path, command.split()[1:]).confirm(config)
        assert _listing(tmp_path).rows[0].checked


@pytest.mark.parametrize("parent_enabled", [True, False])
async def test_saved_directory_attachment_needs_an_enabled_global_plugin(tmp_path: Path, parent_enabled: bool) -> None:
    _package(tmp_path, "kit")
    config = get_platform().config_dir
    listing = _listing(tmp_path)
    preview, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
    await preview.confirm(config)
    await preview_command(config, tmp_path, ["disable", "acme/kit", "--scope", "workdir"]).confirm(config)
    if not parent_enabled:
        await preview_command(config, tmp_path, ["disable", "acme/kit", "--scope", "user"]).confirm(config)
    command = "plugin enable acme/kit --scope workdir"
    async with open_agent_config(
        _registry(), current_profile="Code", initial_tab="plugins", workspace_cwd=str(tmp_path)
    ) as (screen, pilot):
        await _wait_for_selectors(screen, pilot, ".plugin-row")
        assert any(command in str(label.render()) for label in screen.query(".plugin-detail")) == parent_enabled
        assert any(b.row.action("Code") == "remove" for b in screen.query(_MountButton))
    if parent_enabled:
        await preview_command(config, tmp_path, command.split()[1:]).confirm(config)
        assert _listing(tmp_path).rows[0].checked


async def test_reenable_masked_plugin_with_only_hidden_mount(tmp_path: Path) -> None:
    config = get_platform().config_dir
    _install(tmp_path, "user", attach=True)
    listing = _listing(tmp_path)
    hide, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
    await hide.confirm(config)
    disable = plan_disable(config, "acme/review", scope="workdir", primary_cwd=tmp_path)
    apply_plan(config, disable, confirm_digest=disable.plan_digest)
    row = _listing(tmp_path).rows[0]
    assert row.status == "needs_attachment" and "--unhide-binding" in row.problem
    await preview_command(config, tmp_path, row.problem.split()[2:]).confirm(config)
    await preview_command(config, tmp_path, ["enable", "acme/review", "--scope", "workdir"]).confirm(config)
    assert _listing(tmp_path).rows[0].checked


@pytest.mark.parametrize(("hide", "name"), [(True, "QA"), (False, "QA"), (True, "Code Review"), (True, "-Test")])
async def test_reenable_inherited_plugin_for_another_agent(tmp_path: Path, hide: bool, name: str) -> None:
    config = get_platform().config_dir
    _install(tmp_path, "user", attach=True)
    if hide:
        listing = _listing(tmp_path)
        change, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
        await change.confirm(config)
    await preview_command(config, tmp_path, ["disable", "acme/review", "--scope", "workdir"]).confirm(config)
    if name != "QA":
        profile = AgentProfile(name=name, id="aabbcc009911", display_name=name, description="Test", instructions="Test")
        _registry().save(profile)
    agent = native_consumers()[f"chat:{name}"]["profile"]
    row = list_extension_mounts(config, tmp_path, "workdir", name, agent).rows[0]
    if hide:
        assert row.status == "needs_attachment"
        await preview_command(config, tmp_path, shlex.split(row.problem)[2:]).confirm(config)
    else:
        assert row.status == "disabled" and not row.problem
    await preview_command(config, tmp_path, ["enable", "acme/review", "--scope", "workdir"]).confirm(config)
    assert set(read_catalog(tmp_path).extensions) == ({f"chat:{name}"} if hide else {"chat:Code"})
