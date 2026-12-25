# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""F2 edits the same scoped mount records that the chat runtime consumes."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING

import pytest
from rich.text import Text
from textual.widgets import Button, Input, Label, Static, TabbedContent

from chrys.app.plugin_extensions import bound_plugins, list_extension_mounts, preview_extension_mount
from chrys.app.plugin_management import ToolContext, preview_command
from chrys.app.plugin_summary import PluginSummary
from chrys.app.tui.screens.agents.panels.plugin_extensions import PluginExtensions, _MountButton
from chrys.app.tui.screens.agents.panels.tools import ToolsConfigPanel
from chrys.app.tui.widgets import Checkbox
from chrys.foundation.config.settings import Settings
from chrys.foundation.platform import get_platform
from chrys.service.plugins.bindings import BindingEdit, native_consumers
from chrys.service.plugins.plan import (
    apply_plan,
    plan_configure,
    plan_disable,
    plan_install,
    plan_uninstall,
    plan_update,
)
from chrys.service.plugins.runtime import Selection, check_session_profiles, read_catalog
from chrys.service.plugins.state import load_state
from chrys.service.profiles.agents.schema import AgentProfile, SubAgentRef
from tests.app.tui.screens._agent_config_support import (
    _registry,
    _wait_for_active_screen,
    _wait_for_confirm_button,
    _wait_for_selectors,
    open_agent_config,
)
from tests.support.waiting import wait_for

if TYPE_CHECKING:
    from pathlib import Path

    from textual.pilot import Pilot

    from chrys.app.tui.screens.agents.config import AgentsConfigScreen
    from chrys.foundation.models.plugins import ScopeKind


def _install(cwd: Path, scope: ScopeKind = "workdir", *, version: str = "1.0.0", attach: bool = False) -> None:
    directory = get_platform().config_dir
    package = cwd / scope
    package.mkdir()
    (package / "icode.plugin.yaml").write_text(
        f"""\
plugin_api: 1
id: acme/review
name: Review
version: {version}
components:
  extension/checks:
    path: checks.py
    runtime: host
    uses_model: true
    exports: {{tools: [lint_check]}}
""",
        encoding="utf-8",
    )
    (package / "checks.py").write_text('raise SystemExit("must never import during management")', encoding="utf-8")
    target = cwd if scope == "workdir" else None
    plan, source = plan_install(directory, str(package), scope=scope, primary_cwd=target, inactive=True)
    apply_plan(directory, plan, fetched_source=source, confirm_digest=plan.plan_digest)
    if attach:
        edit = BindingEdit(consumer="Code", attach=("extensions=extension/checks",))
        change = plan_configure(directory, "acme/review", scope=scope, primary_cwd=target, bindings=edit)
        apply_plan(directory, change, confirm_digest=change.plan_digest)


async def _action_button(
    screen: AgentsConfigScreen,
    pilot: Pilot,
    checked: bool,
    *,
    scope: ScopeKind = "workdir",
    previous: _MountButton | None = None,
) -> _MountButton:
    def match() -> _MountButton | None:
        for button in screen.query(_MountButton):
            if button.listing.scope == scope and button is not previous and button.row.checked is checked:
                return button
        return None

    await wait_for(lambda: match() is not None, pilot=pilot, timeout=10, description="plugin action")
    button = match()
    assert button is not None
    assert button.row.title == "Review"
    return button


async def _toggle(screen: AgentsConfigScreen, pilot: Pilot, button: _MountButton, *, accept: bool = True) -> None:
    button.focus()
    await wait_for(lambda: not button.has_class("-active"), pilot=pilot, timeout=8, description="button released")
    await pilot.press("enter")
    yes = await _wait_for_confirm_button(screen.app, pilot, timeout=8)
    dialog = screen.app.screen
    body = str(dialog.query_one("#confirm-message", Static).render())
    assert "Code" in body and "Review" in body and "chat:Code" not in body
    if not button.row.checked:
        assert "lint_check" in body and "can call the current model" in body
    if not accept:
        detail_button = dialog.query_one("#confirm-alternate", Button)
        detail_button.press()
        await pilot.pause()
        details = str(dialog.query_one("#confirm-message", Static).render())
        assert "chat:Code" in details and "extension/checks" in details
        detail_button.press()
        await pilot.pause()
        assert str(dialog.query_one("#confirm-message", Static).render()) == body
    (yes if accept else dialog.query_one("#confirm-no", Button)).press()
    await _wait_for_active_screen(screen.app, pilot, screen)
    await pilot.pause()


async def test_attach_cancel_detach_and_reload_without_saving_agent_yaml(tmp_path: Path) -> None:
    await asyncio.to_thread(_install, tmp_path)
    config = get_platform().config_dir
    async with open_agent_config(
        _registry(), current_profile="Code", initial_tab="plugins", workspace_cwd=str(tmp_path)
    ) as (screen, pilot):
        button = await _action_button(screen, pilot, False)
        badge = screen.query_one(".plugin-name", Label).content
        assert isinstance(badge, Text) and badge.plain == " Review " and badge.style == "reverse dim"
        assert str(screen.query_one(".plugin-status", Label).render()) == "Off"
        await _toggle(screen, pilot, button, accept=False)
        assert not button.row.checked and screen._cancel_result() == ""
        assert (await asyncio.to_thread(load_state, config)).revision == 1
        await _toggle(screen, pilot, button)
        button = await _action_button(screen, pilot, True)
        catalog = await asyncio.to_thread(read_catalog, tmp_path)
        assert catalog.extensions["chat:Code"][0].component == "extension/checks"
        assert not (await asyncio.to_thread(read_catalog, None)).extensions
        assert not screen.query(ToolsConfigPanel)
        assert str(screen.query_one(".plugin-status", Label).render()) == "Enabled"
        assert not screen.query(".plugin-default")
        assert button.label.plain == "Disable here"
        assert screen.query_one("#ac-save", Button).disabled
        assert screen._cancel_result() == "updated"
        await _toggle(screen, pilot, button)
        await _action_button(screen, pilot, False)
        assert not (await asyncio.to_thread(read_catalog, tmp_path)).extensions
        screen.query_one("#ac-tabs", TabbedContent).active = "tools"
        await _wait_for_selectors(screen, pilot, "#tc-extensions")
        assert screen.query_one(ToolsConfigPanel).get_config().extensions == []


async def test_inherited_mount_can_be_hidden_restored_and_removed_globally(tmp_path: Path) -> None:
    await asyncio.to_thread(_install, tmp_path, "user", attach=True)
    async with open_agent_config(
        _registry(), current_profile="Code", initial_tab="plugins", workspace_cwd=str(tmp_path)
    ) as (screen, pilot):
        button = await _action_button(screen, pilot, True)
        assert [b.listing.scope for b in screen.query(_MountButton)] == ["workdir", "user"]
        assert len(screen.query(".plugin-row")) == 1
        assert button.label.plain == "Disable here"
        assert str(screen.query_one(".plugin-status", Label).render()) == "Enabled by global default"
        assert not screen.query(".plugin-default")
        await _toggle(screen, pilot, button)
        button = await _action_button(screen, pilot, False)
        assert button.label.plain == "Use default"
        assert (await _action_button(screen, pilot, True, scope="user")).label.plain == "Disable globally"
        assert str(screen.query_one(".plugin-status", Label).render()) == "Off in this directory · Default on"
        assert not (await asyncio.to_thread(read_catalog, tmp_path)).extensions
        assert "chat:Code" in (await asyncio.to_thread(read_catalog, None)).extensions
        await _toggle(screen, pilot, button)
        await _action_button(screen, pilot, True)
        assert "chat:Code" in (await asyncio.to_thread(read_catalog, tmp_path)).extensions
        button = await _action_button(screen, pilot, True, scope="user")
        await _toggle(screen, pilot, button)
        assert (await _action_button(screen, pilot, False, scope="user")).label.plain == "Enable globally"
        assert any("Enable the plugin or its extension" in str(label.render()) for label in screen.query(Label))
        assert not (await asyncio.to_thread(read_catalog, tmp_path)).extensions
        assert not (await asyncio.to_thread(read_catalog, None)).extensions


async def test_local_enable_stays_explicit_when_the_default_changes(tmp_path: Path) -> None:
    # The shortcut keeps the plugin active even when the agent has no attachments.
    await asyncio.to_thread(_package, tmp_path, "review", header="name: Review")
    async with open_agent_config(
        _registry(), current_profile="Code", initial_tab="plugins", workspace_cwd=str(tmp_path)
    ) as (screen, pilot):
        local = await _action_button(screen, pilot, False)
        assert str(screen.query_one(".plugin-status", Label).render()) == "Off"
        assert not screen.query(".plugin-default")
        local.press()
        (await _wait_for_confirm_button(screen.app, pilot)).press()
        await _action_button(screen, pilot, True)
        default = await _action_button(screen, pilot, False, scope="user")
        assert str(screen.query_one(".plugin-status", Label).render()) == "Enabled in this directory · Default off"
        default.press()
        (await _wait_for_confirm_button(screen.app, pilot)).press()
        await _action_button(screen, pilot, True, scope="user")
        assert str(screen.query_one(".plugin-status", Label).render()) == "Enabled in this directory · Default on"


async def test_plugin_actions_fit_when_resizing(tmp_path: Path) -> None:
    from tests.support.tui_helpers import resize_when_settled

    await asyncio.to_thread(_install, tmp_path, "user", attach=True)
    async with open_agent_config(
        _registry(), current_profile="Code", initial_tab="plugins", workspace_cwd=str(tmp_path)
    ) as (screen, pilot):
        local = await _action_button(screen, pilot, True)
        default = await _action_button(screen, pilot, True, scope="user")
        card = screen.query_one(".plugin-row")
        for width in (80, 52, 64, 65, 120):
            await resize_when_settled(pilot, width, 24)
            if width < 65:
                assert local.region.bottom <= default.region.y
                panel = screen.query_one(PluginExtensions)
                panel.scroll_to_widget(default, center=True, animate=False, immediate=True)
                await pilot.pause()
                assert "Disable globally" in screen._compositor.render_strips()[default.region.y].text
            else:
                assert local.region.y == default.region.y
                assert local.region.right < default.region.x
            assert local.region in card.content_region and default.region in card.content_region
            name = card.query_one(".plugin-name")
            status = card.query_one(".plugin-status")
            assert status.region.width == card.content_region.width
            assert status.region.y == max(name.region.bottom, default.region.bottom)
            if width >= 80:
                assert local.region.y == name.region.y


async def test_read_only_shows_binding_but_cannot_edit(tmp_path: Path) -> None:
    await asyncio.to_thread(_install, tmp_path, attach=True)
    async with open_agent_config(
        _registry(), current_profile="Code", initial_tab="plugins", workspace_cwd=str(tmp_path), read_only=True
    ) as (screen, pilot):
        button = await _action_button(screen, pilot, True)
        assert button.disabled
        button.press()
        await pilot.pause()
        assert screen.app.screen is screen and button.row.checked


def test_dormant_directory_copy_is_separate_from_running_global_install(tmp_path: Path) -> None:
    _install(tmp_path, "user", attach=True)
    config = get_platform().config_dir
    agent_id = native_consumers()["chat:Code"]["profile"]
    before = list_extension_mounts(config, tmp_path, "workdir", "Code", agent_id)
    _install(tmp_path, version="2.0.0")
    with pytest.raises(ValueError, match="changed"):
        preview_extension_mount(config, tmp_path, before, before.rows[0])
    local, running = list_extension_mounts(config, tmp_path, "workdir", "Code", agent_id).rows
    assert not local.checked and local.version == "2.0.0" and local.edit and local.edit.attach
    assert running.checked and running.version == "1.0.0" and running.edit is None


def test_global_mount_does_not_enable_a_masked_plugin_or_another_agent(tmp_path: Path) -> None:
    _install(tmp_path, "user", attach=True)
    config = get_platform().config_dir
    consumers = native_consumers()
    code_id = consumers["chat:Code"]["profile"]
    name, target = next(
        (n.removeprefix("chat:"), c)
        for n, c in consumers.items()
        if n.startswith("chat:") and "/" not in n and n != "chat:Code"
    )
    other = list_extension_mounts(config, tmp_path, "workdir", name, target["profile"]).rows[0]
    assert not other.checked and other.edit and other.edit.consumer == "chat:" + name
    disable = plan_disable(config, "acme/review", scope="workdir", primary_cwd=tmp_path)
    apply_plan(config, disable, confirm_digest=disable.plan_digest)
    row = list_extension_mounts(config, tmp_path, "workdir", "Code", code_id).rows[0]
    assert not row.checked and row.edit is None and row.status == "disabled"
    assert list_extension_mounts(config, tmp_path, "user", "Code", code_id).rows[0].checked


async def test_stale_preview_cannot_replace_a_new_install(tmp_path: Path) -> None:
    await asyncio.to_thread(_install, tmp_path, "user", attach=True)
    async with open_agent_config(
        _registry(), current_profile="Code", initial_tab="plugins", workspace_cwd=str(tmp_path)
    ) as (screen, pilot):
        button = await _action_button(screen, pilot, True)
        button.press()
        yes = await _wait_for_confirm_button(screen.app, pilot, timeout=8)
        await asyncio.to_thread(_install, tmp_path, version="2.0.0")
        yes.press()
        await _wait_for_active_screen(screen.app, pilot, screen)
        await wait_for(
            lambda: any(b.row.version == "2.0.0" for b in screen.query(_MountButton)),
            pilot=pilot,
            timeout=10,
            description="updated versions after rejected confirmation",
        )
        assert screen._cancel_result() == ""
        assert "chat:Code" in (await asyncio.to_thread(read_catalog, tmp_path)).extensions


async def test_returning_after_rename_cannot_attach_to_original_agent(tmp_path: Path) -> None:
    await asyncio.to_thread(_install, tmp_path)
    registry = _registry()
    profile = AgentProfile(
        name="Alpha", id="aabbcc009911", display_name="Alpha", description="Test", instructions="Test"
    )
    await asyncio.to_thread(registry.save, profile)
    registry.register(profile)
    async with open_agent_config(
        registry, current_profile="Alpha", initial_profile="Alpha", initial_tab="plugins", workspace_cwd=str(tmp_path)
    ) as (screen, pilot):
        await _action_button(screen, pilot, False)
        tabs = screen.query_one("#ac-tabs", TabbedContent)
        tabs.active = "basic"
        await _wait_for_selectors(screen, pilot, "#bc-name")
        screen.query_one("#bc-name", Input).value = "Beta"
        await pilot.pause()
        tabs.active = "plugins"
        await wait_for(lambda: not screen.query(_MountButton), pilot=pilot, timeout=10, description="unsaved profile")
        assert not screen.query("#plugin-extensions")


def test_disabled_plugin_requires_enable_before_another_attachment(tmp_path: Path) -> None:
    _install(tmp_path, "user", attach=True)
    config = get_platform().config_dir
    plan = plan_disable(config, "acme/review", scope="user")
    apply_plan(config, plan, confirm_digest=plan.plan_digest)
    agent = native_consumers()["chat:Code"]["profile"]
    qa = list_extension_mounts(config, tmp_path, "user", "QA", native_consumers()["chat:QA"]["profile"]).rows[0]
    assert qa.status == "disabled" and qa.edit is None
    listing = _listing(tmp_path, "user")
    row = listing.rows[0]
    assert not row.checked and row.edit.detach and row.action("Code") == "remove"
    preview, _ = preview_extension_mount(config, tmp_path, listing, row)
    assert not preview.operation.operation["enabled"] and not preview.operation.grants_to_issue
    asyncio.run(preview.confirm(config))
    assert not bound_plugins(config, "Code", agent, identity_changed=True)
    assert not load_state(config).activations["user"]["acme/review"].enabled


def test_removed_component_can_be_cleaned_up_after_update(tmp_path: Path) -> None:
    _install(tmp_path, "user", attach=True)
    config = get_platform().config_dir
    path = tmp_path / "user" / "icode.plugin.yaml"
    path.write_text(
        path.read_text(encoding="utf-8").replace("1.0.0", "2.0.0").replace("extension/checks", "extension/new"),
        encoding="utf-8",
    )
    plan, source = plan_update(config, "acme/review", scope="user")
    apply_plan(config, plan, fetched_source=source, confirm_digest=plan.plan_digest)
    agent = native_consumers()["chat:Code"]["profile"]
    listing = list_extension_mounts(config, tmp_path, "user", "Code", agent)
    stale = next(row for row in listing.rows if row.status == "stale")
    assert stale.component == "extension/checks" and stale.edit and stale.edit.detach
    assert "chat:Code" in read_catalog(tmp_path).blocked
    preview, _ = preview_extension_mount(config, tmp_path, listing, stale)
    asyncio.run(preview.confirm(config))
    assert "chat:Code" not in read_catalog(tmp_path).blocked


def test_detaching_directory_copy_previews_restored_global_permissions(tmp_path: Path) -> None:
    _install(tmp_path, "user", attach=True)
    _install(tmp_path, version="2.0.0", attach=True)
    config = get_platform().config_dir
    agent = native_consumers()["chat:Code"]["profile"]
    listing = list_extension_mounts(config, tmp_path, "workdir", "Code", agent)
    preview, restored = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
    summary = PluginSummary().extension_change(preview, listing.rows[0], "Code", restored).plain
    assert listing.rows[0].action("Code", restored) == "fallback"
    assert "1.0.0" in summary and "will stop using" not in summary and "lint_check" in summary
    assert "acme/review  ·  1.0.0" in summary
    source = next(line for line in summary.splitlines() if line.startswith("Source "))
    assert str(tmp_path / "user") in source
    asyncio.run(preview.confirm(config))
    assert list_extension_mounts(config, tmp_path, "user", "Code", agent).rows[0].checked


async def test_removing_directory_extension_can_resume_a_different_global_extension(tmp_path: Path) -> None:
    config = get_platform().config_dir
    _package(tmp_path, "review")
    defaults = _listing(tmp_path, "user")
    attach, _ = preview_extension_mount(config, tmp_path, defaults, defaults.rows[0])
    await attach.confirm(config)
    _install(tmp_path, version="2.0.0", attach=True)
    listing = _listing(tmp_path)
    row = listing.rows[0]
    preview, restored = preview_extension_mount(config, tmp_path, listing, row)
    summary = PluginSummary().extension_change(preview, row, "Code", restored).plain
    assert "global version 1.0.0" in summary.splitlines()[0] and "tools" in summary.splitlines()[0]
    assert "Runs Python" in summary and str(tmp_path / "review") in summary
    await preview.confirm(config)
    assert _listing(tmp_path).tools["acme/review"] == [("chat:Code", "tool_review")]


def _package(tmp_path: Path, name: str, *, extra: str = "", header: str = "", extension: str = "") -> None:
    package = tmp_path / name
    package.mkdir()
    (package / "icode.plugin.yaml").write_text(
        f"""plugin_api: 1
id: acme/{name}
version: 1.0.0
{header}
components:
  shortcut/hello:
    path: hi.md
    uses: [{{ref: extension/tools, tools: [tool_{name}]}}]
  extension/tools:
    path: tools.py
    runtime: host
    exports: {{tools: [tool_{name}]}}
{extension}
{extra}
""",
        encoding="utf-8",
    )
    (package / "hi.md").write_text("Hello", encoding="utf-8")
    (package / "tools.py").write_text("raise SystemExit", encoding="utf-8")
    (package / "agent.yaml").write_text("name: Review\ninstructions: Review", encoding="utf-8")
    config = get_platform().config_dir
    plan, source = plan_install(config, str(package), scope="user")
    apply_plan(config, plan, fetched_source=source, confirm_digest=plan.plan_digest)


def _listing(cwd: Path, scope: ScopeKind = "workdir"):
    return list_extension_mounts(
        get_platform().config_dir, cwd, scope, "Code", native_consumers()["chat:Code"]["profile"]
    )


async def test_plugin_card_groups_multiple_extensions_without_losing_actions(tmp_path: Path) -> None:
    await asyncio.to_thread(
        _package,
        tmp_path,
        "kit",
        extra="  extension/another: {path: tools.py, runtime: host, exports: {tools: [another]}}",
    )
    async with open_agent_config(
        _registry(), current_profile="Code", initial_tab="plugins", workspace_cwd=str(tmp_path)
    ) as (screen, pilot):
        await _wait_for_selectors(screen, pilot, "_MountButton")
        assert len(screen.query(".plugin-row")) == 1
        card = screen.query_one(".plugin-row")
        labels = "\n".join(str(label.render()) for label in card.query(Label))
        assert labels.count("acme/kit") == labels.count("1.0.0") == 1
        badges = [
            label.content.plain
            for label in card.query(Label)
            if isinstance(label.content, Text) and label.content.style == "reverse dim"
        ]
        assert badges == [" acme/kit "]
        buttons = list(card.query(_MountButton))
        assert len(buttons) == 4
        assert {(b.listing.scope, b.row.component) for b in buttons} == {
            (scope, ref) for scope in ("workdir", "user") for ref in ("extension/tools", "extension/another")
        }


async def test_plugin_card_keeps_directory_and_global_versions_distinct(tmp_path: Path) -> None:
    await asyncio.to_thread(_install, tmp_path, "user", attach=True)
    await asyncio.to_thread(_install, tmp_path, version="2.0.0")
    async with open_agent_config(
        _registry(), current_profile="Code", initial_tab="plugins", workspace_cwd=str(tmp_path)
    ) as (screen, pilot):
        await _wait_for_selectors(screen, pilot, "_MountButton")
        assert len(screen.query(".plugin-row")) == 1
        card = screen.query_one(".plugin-row")
        labels = "\n".join(str(label.render()) for label in card.query(Label))
        assert labels.count("Review") == labels.count("1.0.0") == labels.count("2.0.0") == 1
        assert [(b.listing.scope, b.row.version) for b in card.query(_MountButton)] == [
            ("workdir", "2.0.0"),
            ("user", "1.0.0"),
        ]


def test_switch_version_discloses_loss_of_other_agent_and_shortcut(tmp_path: Path) -> None:
    _package(tmp_path, "review")
    config = get_platform().config_dir
    plan = plan_configure(
        config, "acme/review", scope="user", bindings=BindingEdit(consumer="QA", attach=("extensions=extension/tools",))
    )
    apply_plan(config, plan, confirm_digest=plan.plan_digest)
    _install(tmp_path, version="2.0.0")
    listing = _listing(tmp_path)
    local = listing.rows[0]
    preview, restored = preview_extension_mount(config, tmp_path, listing, local)
    summary = PluginSummary().extension_change(preview, local, "Code", restored).plain
    assert all(s in summary for s in ("1.0.0", "2.0.0", "QA", "/hello"))
    assert "chat:QA" in read_catalog(tmp_path).extensions
    asyncio.run(preview.confirm(config))
    assert set(read_catalog(tmp_path).extensions) == {"chat:Code"}
    assert set(read_catalog(None).extensions) == {"chat:QA"}


def test_default_instance_preview_uses_only_its_own_shortcuts(tmp_path: Path) -> None:
    package = tmp_path / "kit"
    package.mkdir()
    (package / "icode.plugin.yaml").write_text(
        """\
plugin_api: 1
id: acme/kit
version: 1.0.0
components:
  shortcut/audit: {path: audit.md, uses: [{ref: extension/tools, as: audit, tools: [lint]}]}
  shortcut/check: {path: check.md, uses: [{ref: extension/tools, tools: [lint]}]}
  extension/tools: {path: tools.py, runtime: host, exports: {tools: [lint]}}
""",
        encoding="utf-8",
    )
    (package / "audit.md").write_text("---\ndescription: Strict audit\n---\nAudit", encoding="utf-8")
    (package / "check.md").write_text("---\ndescription: Basic check\n---\nCheck", encoding="utf-8")
    (package / "tools.py").write_text("raise SystemExit", encoding="utf-8")
    config = get_platform().config_dir
    plan, source = plan_install(config, str(package), scope="user")
    apply_plan(config, plan, fetched_source=source, confirm_digest=plan.plan_digest)

    listing = _listing(tmp_path)
    row = listing.rows[0]
    assert row.shortcuts == ("/acme/kit:shortcut/check",)
    assert row.description == "Basic check"
    change, restored = preview_extension_mount(config, tmp_path, listing, row)
    summary = PluginSummary().extension_change(change, row, "Code", restored).plain
    assert "/acme/kit:shortcut/check" in summary and "/acme/kit:shortcut/audit" not in summary


def test_skip_unparsed_shortcut_and_disambiguate_duplicate_aliases(tmp_path: Path) -> None:
    _package(
        tmp_path,
        "one",
        extra="""  shortcut/future:
    path: hi.md
    requires_features: [not_yet_supported]
    default_enabled: false
    uses: [future_format]""",
    )
    _package(tmp_path, "two")
    listing = _listing(tmp_path)
    assert len(listing.rows) == 2
    result = preview_command(get_platform().config_dir, tmp_path, [], agent=("Code", listing.profile_id))
    assert isinstance(result, dict)
    summary = PluginSummary().result(result, tmp_path, shortcut_route=lambda alias: "acme/one:shortcut/hello").plain
    assert "  /hello" in summary and "/acme/two:shortcut/hello" in summary
    for row in listing.rows:
        assert row.shortcuts == (f"/{row.plugin}:shortcut/hello",)
        assert row.shortcuts[0] in PluginSummary().result(result, tmp_path).plain


@pytest.mark.parametrize("scope", ["user", "workdir"])
async def test_file_input_visible_before_confirmation_and_removable_if_missing(
    tmp_path: Path, scope: ScopeKind
) -> None:
    _package(tmp_path, "kit", header="inputs:\n  rules: {type: path, kind: file}", extension="    inputs: [rules]")
    rules = tmp_path / "rules.txt"
    rules.write_text("test", encoding="utf-8")
    config = get_platform().config_dir
    plan = plan_configure(
        config,
        "acme/kit",
        scope=scope,
        primary_cwd=tmp_path if scope == "workdir" else None,
        bindings=BindingEdit(inputs={"rules": str(rules)}),
    )
    apply_plan(config, plan, confirm_digest=plan.plan_digest)
    listing = _listing(tmp_path, scope)
    row = listing.rows[0]
    preview, restored = preview_extension_mount(config, tmp_path, listing, row)
    assert "rules" in PluginSummary().extension_change(preview, row, "Code", restored).plain
    await preview.confirm(config)
    rules.unlink()
    assert "chat:Code" in read_catalog(tmp_path).blocked
    data = preview_command(config, tmp_path, [], agent=("Code", listing.profile_id))
    assert data["plugins"][0]["extensions"] == {"tools": False}
    listing = _listing(tmp_path, scope)
    row = listing.rows[0]
    assert row.status == "corrupted" and row.action("Code") == "remove"
    cleanup, _ = preview_extension_mount(config, tmp_path, listing, row)
    await cleanup.confirm(config)
    assert "chat:Code" not in read_catalog(tmp_path).blocked


def test_stale_global_translation_points_to_the_remove_action() -> None:
    from chrys.app.tui.screens.agents.panels.plugin_extensions import _REMOVE, _STALE_GLOBAL
    from chrys.foundation.i18n import Localizer

    for language in ("en", "zh-Hans"):
        localizer = Localizer(language)
        hint = localizer.render(_STALE_GLOBAL.bind())
        assert localizer.render(_REMOVE.bind()) in hint
        assert "管理全局默认" not in hint and "under global defaults" not in hint


def test_restored_component_does_not_revive_stale_parent_mount(tmp_path: Path) -> None:
    _package(tmp_path, "kit")
    config = get_platform().config_dir
    listing = _listing(tmp_path, "user")
    preview, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
    asyncio.run(preview.confirm(config))
    path = tmp_path / "kit" / "icode.plugin.yaml"
    src = path.read_text(encoding="utf-8")
    for version, component in (("2.0.0", "extension/new"), ("3.0.0", "extension/tools")):
        path.write_text(src.replace("1.0.0", version).replace("extension/tools", component), encoding="utf-8")
        plan, source = plan_update(config, "acme/kit", scope="user")
        apply_plan(config, plan, fetched_source=source, confirm_digest=plan.plan_digest)
        stale = next(row for row in _listing(tmp_path).rows if row.component == "extension/tools")
        assert not stale.checked and stale.edit is None
        assert stale.status == "stale_global"
    assert _listing(tmp_path, "user").rows[0].edit.detach


async def test_detaching_directory_copy_warns_about_blocked_global_agent(tmp_path: Path) -> None:
    config = get_platform().config_dir
    _package(tmp_path, "review")
    defaults = _listing(tmp_path, "user")
    attach, _ = preview_extension_mount(config, tmp_path, defaults, defaults.rows[0])
    await attach.confirm(config)
    _install(tmp_path, attach=True)
    manifest = tmp_path / "review" / "icode.plugin.yaml"
    content = manifest.read_text(encoding="utf-8").replace("1.0.0", "2.0.0")
    manifest.write_text(content.split("    uses:")[0], encoding="utf-8")
    plan, source = plan_update(config, "acme/review", scope="user")
    apply_plan(config, plan, fetched_source=source, confirm_digest=plan.plan_digest)
    listing = _listing(tmp_path)
    assert "chat:Code" not in read_catalog(tmp_path).blocked
    preview, restored = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
    summary = PluginSummary().extension_change(preview, listing.rows[0], "Code", restored).plain
    assert "cannot run" in summary and "Code" in summary
    await preview.confirm(config)
    assert "chat:Code" in read_catalog(tmp_path).blocked


async def test_restored_global_uses_directory_provider_masks(tmp_path: Path) -> None:
    from tests.service.plugins.test_composition import _consumer, _provider

    config = get_platform().config_dir
    package = _consumer(tmp_path, _provider(tmp_path))
    manifest = package / "icode.plugin.yaml"
    manifest.write_text(manifest.read_text(encoding="utf-8").replace("demo/kit", "acme/review"), encoding="utf-8")
    install, source = plan_install(config, str(package), scope="user")
    apply_plan(config, install, fetched_source=source, confirm_digest=install.plan_digest)
    defaults = _listing(tmp_path, "user")
    row = next(r for r in defaults.rows if r.plugin == "acme/review")
    attach, _ = preview_extension_mount(config, tmp_path, defaults, row)
    await attach.confirm(config)
    _install(tmp_path, version="2.0.0", attach=True)
    mask = plan_disable(config, "demo/common", scope="workdir", primary_cwd=tmp_path)
    apply_plan(config, mask, confirm_digest=mask.plan_digest)
    listing = _listing(tmp_path)
    assert not read_catalog(tmp_path).blocked
    row = next(r for r in listing.rows if r.plugin == "acme/review" and r.checked)
    preview, restored = preview_extension_mount(config, tmp_path, listing, row)
    summary = PluginSummary().extension_change(preview, row, "Code", restored).plain
    assert "cannot run" in summary and "demo/common" in summary and "will use" not in summary
    assert not read_catalog(tmp_path).blocked
    await preview.confirm(config)
    assert "chat:Code" in read_catalog(tmp_path).blocked


async def test_changing_provider_warns_about_dependents_before_confirmation(tmp_path: Path) -> None:
    from tests.service.plugins.test_composition import _consumer, _provider

    config = get_platform().config_dir
    package = _consumer(tmp_path, _provider(tmp_path))
    install, source = plan_install(config, str(package), scope="user")
    apply_plan(config, install, fetched_source=source, confirm_digest=install.plan_digest)
    defaults = _listing(tmp_path, "user")
    kit = next(r for r in defaults.rows if r.plugin == "demo/kit")
    attach, _ = preview_extension_mount(config, tmp_path, defaults, kit)
    await attach.confirm(config)
    for checked in (False, True):
        listing = _listing(tmp_path)
        common = next(r for r in listing.rows if r.plugin == "demo/common")
        assert common.checked is checked and not read_catalog(tmp_path).blocked
        preview, restored = preview_extension_mount(config, tmp_path, listing, common)
        summary = PluginSummary().extension_change(preview, common, "Code", restored).plain
        command = "enable demo/kit --scope workdir"
        assert command in summary and "Code" in summary and "cannot run" in summary
        await preview.confirm(config)
        assert "chat:Code" in read_catalog(tmp_path).blocked
        await preview_command(config, tmp_path, command.split()).confirm(config)
        assert not read_catalog(tmp_path).blocked


async def test_hidden_mount_with_directory_provider_must_reauthorize_before_restore(tmp_path: Path) -> None:
    from tests.service.plugins.test_composition import _consumer, _provider

    config = get_platform().config_dir
    package = _consumer(tmp_path, _provider(tmp_path))
    plan, source = plan_install(config, str(package), scope="user")
    apply_plan(config, plan, fetched_source=source, confirm_digest=plan.plan_digest)

    async def toggle(scope: ScopeKind, name: str, plugin: str) -> None:
        listing = list_extension_mounts(config, tmp_path, scope, name, native_consumers()[f"chat:{name}"]["profile"])
        row = next(r for r in listing.rows if r.plugin == plugin)
        preview, _ = preview_extension_mount(config, tmp_path, listing, row)
        await preview.confirm(config)

    await toggle("user", "Code", "demo/kit")
    await toggle("workdir", "Code", "demo/common")
    await preview_command(config, tmp_path, ["enable", "demo/kit", "--scope", "workdir"]).confirm(config)
    await toggle("workdir", "Code", "demo/kit")
    await toggle("user", "QA", "demo/kit")
    row = next(r for r in _listing(tmp_path).rows if r.plugin == "demo/kit")
    assert row.status == "reconfirm"
    await toggle("workdir", "Code", "demo/kit")
    assert not read_catalog(tmp_path).blocked
    assert next(r for r in _listing(tmp_path).rows if r.plugin == "demo/kit").edit.unhide


async def test_disabled_extension_only_package_has_actionable_instructions(tmp_path: Path) -> None:
    _install(tmp_path)
    config = get_platform().config_dir
    disable = plan_disable(config, "acme/review", scope="workdir", primary_cwd=tmp_path)
    apply_plan(config, disable, confirm_digest=disable.plan_digest)
    row = _listing(tmp_path).rows[0]
    command = "configure acme/review --scope workdir --consumer Code --attach extensions=extension/checks"
    assert row.status == "needs_attachment" and command in row.problem
    await preview_command(config, tmp_path, command.split()).confirm(config)
    await preview_command(config, tmp_path, ["enable", "acme/review", "--scope", "workdir"]).confirm(config)
    assert _listing(tmp_path).rows[0].checked


@pytest.mark.parametrize("local_agent", [None, "Code", "QA"])
async def test_global_provider_warns_only_for_affected_directory_consumers(
    tmp_path: Path, local_agent: str | None
) -> None:
    from tests.service.plugins.test_composition import _consumer, _provider

    config = get_platform().config_dir
    package = _consumer(tmp_path, _provider(tmp_path))
    if local_agent:
        local = list_extension_mounts(
            config, tmp_path, "workdir", local_agent, native_consumers()[f"chat:{local_agent}"]["profile"]
        )
        attach, _ = preview_extension_mount(config, tmp_path, local, local.rows[0])
        await attach.confirm(config)
    install, source = plan_install(config, str(package), scope="workdir", primary_cwd=tmp_path)
    apply_plan(config, install, fetched_source=source, confirm_digest=install.plan_digest)
    listing = _listing(tmp_path)
    kit = next(row for row in listing.rows if row.plugin == "demo/kit")
    attach, _ = preview_extension_mount(config, tmp_path, listing, kit)
    await attach.confirm(config)
    defaults = _listing(tmp_path, "user")
    row = defaults.rows[0]
    preview, restored = preview_extension_mount(config, tmp_path, defaults, row)
    summary = PluginSummary().extension_change(preview, row, "Code", restored).plain
    command = "enable demo/kit --scope workdir"
    await preview.confirm(config)
    provider = "enable demo/common --scope workdir"
    if local_agent == "Code":
        assert command not in summary and provider not in summary
        assert not read_catalog(tmp_path).blocked
        return
    assert command in summary and str(tmp_path.resolve()) in summary
    assert "chat:Code" in read_catalog(tmp_path).blocked
    if local_agent:
        assert summary.index(provider) < summary.index(command)
        await preview_command(config, tmp_path, provider.split()).confirm(config)
    else:
        assert provider not in summary
    await preview_command(config, tmp_path, command.split()).confirm(config)
    assert not read_catalog(tmp_path).blocked


@pytest.mark.parametrize("switch_source", [False, True])
async def test_provider_recovery_respects_dependency_order_and_pins(tmp_path: Path, switch_source: bool) -> None:
    import shutil

    from tests.service.plugins.test_composition import _consumer, _provider

    config = get_platform().config_dir
    manifest = _consumer(tmp_path, _provider(tmp_path)) / "icode.plugin.yaml"
    manifest.write_text(
        manifest.read_text(encoding="utf-8").replace("components:", "public: [agent/main]\ncomponents:"),
        encoding="utf-8",
    )
    install, source = plan_install(config, str(manifest.parent), scope="user")
    apply_plan(config, install, fetched_source=source, confirm_digest=install.plan_digest)
    local = tmp_path / "local"
    local.mkdir()
    if switch_source:
        package = shutil.copytree(tmp_path / "common", local / "common")
        path = package / "icode.plugin.yaml"
        path.write_text(path.read_text(encoding="utf-8").replace("1.0.0", "2.0.0"), encoding="utf-8")
    else:
        pin = f"{{plugin_id: demo/kit, origin: '{source.origin.canonical}', revision: '{source.revision}', tree: '{source.tree.tree_sha256}'}}"
        package = _consumer(local, pin, "")
        path = package / "icode.plugin.yaml"
        text = path.read_text(encoding="utf-8").replace("demo/kit\nversion", "demo/abc\nversion")
        path.write_text(text.split("  extension/private:\n    resources:")[0], encoding="utf-8")
    install, source = plan_install(config, str(package), scope="workdir", primary_cwd=tmp_path, inactive=switch_source)
    apply_plan(config, install, fetched_source=source, confirm_digest=install.plan_digest)
    listing = _listing(tmp_path)
    row = next(r for r in listing.rows if r.plugin == "demo/common" and r.edit)
    preview, restored = preview_extension_mount(config, tmp_path, listing, row)
    summary = PluginSummary().extension_change(preview, row, "Code", restored).plain
    await preview.confirm(config)
    assert read_catalog(tmp_path).blocked
    if switch_source:
        assert "pinned" in summary and "demo/kit" in summary
    else:
        assert summary.index("enable demo/kit") < summary.index("enable demo/abc")
        for pid in ["demo/kit", "demo/abc"]:
            await preview_command(config, tmp_path, ["enable", pid, "--scope", "workdir"]).confirm(config)
        assert not read_catalog(tmp_path).blocked


async def test_directory_attachment_survives_repeated_global_toggles(tmp_path: Path) -> None:
    _package(tmp_path, "kit")
    config = get_platform().config_dir
    directory = _listing(tmp_path)
    attach, _ = preview_extension_mount(config, tmp_path, directory, directory.rows[0])
    await attach.confirm(config)
    for enabled in (True, False, True):
        defaults = _listing(tmp_path, "user")
        change, _ = preview_extension_mount(config, tmp_path, defaults, defaults.rows[0])
        assert not any(d.code == "workdir_reconfirmation_required" for d in change.operation.diagnostics)
        await change.confirm(config)
        assert _listing(tmp_path, "user").rows[0].checked is enabled
        assert _listing(tmp_path).rows[0].checked
        catalog = read_catalog(tmp_path)
        assert not catalog.blocked
        assert len(catalog.extensions["chat:Code"]) == 1

    directory = _listing(tmp_path)
    hide, _ = preview_extension_mount(config, tmp_path, directory, directory.rows[0])
    await hide.confirm(config)
    for enabled in (False, True):
        defaults = _listing(tmp_path, "user")
        change, _ = preview_extension_mount(config, tmp_path, defaults, defaults.rows[0])
        await change.confirm(config)
        assert _listing(tmp_path, "user").rows[0].checked is enabled
        assert not _listing(tmp_path).rows[0].checked
        assert not read_catalog(tmp_path).blocked
    assert _listing(tmp_path).rows[0].edit.unhide


@pytest.mark.parametrize("keep_shortcut", [True, False])
async def test_directory_opt_out_can_be_cleared_while_global_extension_is_off(
    tmp_path: Path, keep_shortcut: bool
) -> None:
    config = get_platform().config_dir
    if keep_shortcut:
        _package(tmp_path, "kit")
    else:
        _install(tmp_path, "user")
    for scope in ("user", "workdir", "user"):
        listing = _listing(tmp_path, scope)
        change, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
        await change.confirm(config)
    async with open_agent_config(
        _registry(), current_profile="Code", initial_tab="plugins", workspace_cwd=str(tmp_path)
    ) as (screen, pilot):
        await _wait_for_selectors(screen, pilot, "_MountButton")
        assert "Off in this directory" in str(screen.query_one(".plugin-status", Label).render())
        buttons = {b.label.plain: b for b in screen.query(_MountButton)}
        assert ("Enable here" in buttons) == keep_shortcut
        if keep_shortcut:
            reset = buttons["Use default"]
            reset.focus()
            await pilot.pause()
            assert screen.focused is reset
            await screen.query_one(PluginExtensions)._refresh_rows()
            await pilot.pause()
            buttons = {b.label.plain: b for b in screen.query(_MountButton)}
            assert screen.focused is buttons["Use default"]
        buttons["Use default"].press()
        yes = await _wait_for_confirm_button(screen.app, pilot)
        body = str(screen.app.screen.query_one("#confirm-message", Static).render())
        assert "tool_kit" not in body and "lint_check" not in body
        yes.press()
        await _wait_for_active_screen(screen.app, pilot, screen)
    assert not read_catalog(tmp_path).extensions
    defaults = _listing(tmp_path, "user")
    enable, _ = preview_extension_mount(config, tmp_path, defaults, defaults.rows[0])
    await enable.confirm(config)
    assert "chat:Code" in read_catalog(tmp_path).extensions


@pytest.mark.parametrize("detach_order", ["c", "cd", "abc", "disable"])
async def test_global_detach_leaves_only_directory_opt_outs(tmp_path: Path, detach_order: str) -> None:
    config = get_platform().config_dir
    names = "abcd" if detach_order == "cd" else "abc"
    package = tmp_path / "kit"
    package.mkdir()
    (package / "icode.plugin.yaml").write_text(
        "plugin_api: 1\nid: acme/kit\nversion: 1.0.0\ncomponents:\n"
        + "".join(
            f"  extension/{name}: {{path: tools.py, runtime: host, exports: {{tools: [tool_{name}]}}}}\n"
            for name in names
        ),
        encoding="utf-8",
    )
    (package / "tools.py").write_text("raise SystemExit", encoding="utf-8")
    plan, source = plan_install(config, str(package), scope="user", inactive=True)
    apply_plan(config, plan, fetched_source=source, confirm_digest=plan.plan_digest)

    async def toggle(scope: ScopeKind, name: str):
        listing = _listing(tmp_path, scope)
        row = next(r for r in listing.rows if r.component == f"extension/{name}")
        preview, _ = preview_extension_mount(config, tmp_path, listing, row)
        await preview.confirm(config)
        return preview.operation

    for name in names:
        await toggle("user", name)
    for name in "ab":
        await toggle("workdir", name)
    if detach_order == "disable":
        disable = plan_disable(config, "acme/kit", scope="user")
        apply_plan(config, disable, confirm_digest=disable.plan_digest)
        listing = _listing(tmp_path)
        assert all(not row.reset for row in listing.rows)
        assert "disable acme/kit --scope workdir" in listing.rows[0].problem
        return
    for name in detach_order:
        detach = await toggle("user", name)
    assert not any(d.code == "workdir_reconfirmation_required" for d in detach.diagnostics)
    listing = _listing(tmp_path)
    if detach_order == "abc":
        assert not listing.blockers and not read_catalog(tmp_path).blocked
        assert listing.rows[0].reset.unhide
        await toggle("user", "a")
    else:
        assert [r.action("Code") for r in listing.rows] == ["restore", "restore"] + ["attach"] * len(names[2:])
    overview = preview_command(config, tmp_path, [], agent=("Code", listing.profile_id))
    assert not overview["plugins"][0].get("reconfirm")
    assert not read_catalog(tmp_path).extensions
    await toggle("workdir", "a")
    await toggle("workdir", "c")
    assert {e.component for e in read_catalog(tmp_path).extensions["chat:Code"]} == {"extension/a", "extension/c"}


async def test_single_hidden_override_can_restore_when_same_agent_is_blocked(tmp_path: Path) -> None:
    config = get_platform().config_dir
    _package(tmp_path, "kit", extra="  extension/another: {path: tools.py, runtime: host, exports: {tools: [another]}}")
    for scope, component in [("user", "tools"), ("workdir", "tools"), ("user", "another")]:
        listing = _listing(tmp_path, scope)
        row = next(r for r in listing.rows if r.component == f"extension/{component}")
        preview, _ = preview_extension_mount(config, tmp_path, listing, row)
        await preview.confirm(config)
    listing = _listing(tmp_path)
    row = next(r for r in listing.rows if r.component == "extension/tools")
    assert listing.blockers and row.edit and row.edit.unhide
    preview, restored = preview_extension_mount(config, tmp_path, listing, row)
    summary = PluginSummary().extension_change(preview, row, "Code", restored).plain
    assert "extension/another" in summary and "tool_kit" in summary
    await preview.confirm(config)
    assert not read_catalog(tmp_path).blocked


async def test_keep_global_defaults_across_tabs(tmp_path: Path) -> None:
    await asyncio.to_thread(_install, tmp_path, "user", attach=True)
    async with open_agent_config(_registry(), current_profile="Code", workspace_cwd=str(tmp_path)) as (screen, pilot):
        tabs = screen.query_one("#ac-tabs", TabbedContent)
        tabs.active = "plugins"
        button = await _action_button(screen, pilot, True, scope="user")
        tabs.active = "tools"
        await _wait_for_selectors(screen, pilot, "#tc-extensions")
        tabs.active = "plugins"
        await pilot.pause()
        assert list(screen.query(_MountButton)) == [await _action_button(screen, pilot, True), button]


@pytest.mark.parametrize("start", ["workdir", "user"])
async def test_saving_display_name_remounts_the_active_plugin_panel(tmp_path: Path, start) -> None:
    registry = _registry()
    profile = AgentProfile(
        name="Alpha", id="aabbcc009911", display_name="Alpha", description="Test", instructions="Test"
    )
    await asyncio.to_thread(registry.save, profile)
    registry.register(profile)
    await asyncio.to_thread(_install, tmp_path, "user", attach=True)
    async with open_agent_config(registry, current_profile="Alpha", workspace_cwd=str(tmp_path)) as (screen, pilot):
        screen.query_one("#bc-display-name", Input).value = "New Alpha"
        await pilot.pause()
        screen.query_one("#ac-tabs", TabbedContent).active = "plugins"
        old = await _action_button(screen, pilot, False, scope=start)
        screen.query_one("#ac-save", Button).press()
        new = await _action_button(screen, pilot, False, scope=start, previous=old)
        assert new.listing.scope == start and len(screen.query(".plugin-row")) == 1
        assert len(screen.query(_MountButton)) == 2
        assert registry.get("Alpha").display_name == "New Alpha"
        assert not new.disabled and new.row.edit.consumer == "chat:Alpha"


@pytest.mark.parametrize("change", ["rename", "delete", "sub_agent"])
async def test_bound_profile_cannot_invalidate_shared_plugin(tmp_path: Path, change: str) -> None:
    registry = _registry()
    profile = AgentProfile(
        name="Alpha", id="aabbcc009911", display_name="Alpha", description="Test", instructions="Test"
    )
    await asyncio.to_thread(registry.save, profile)
    registry.register(profile)
    await asyncio.to_thread(_install, tmp_path, "user", attach=True)
    config = get_platform().config_dir
    plan = plan_configure(
        config,
        "acme/review",
        scope="user",
        bindings=BindingEdit(consumer="Alpha", attach=("extensions=extension/checks",)),
    )
    apply_plan(config, plan, confirm_digest=plan.plan_digest)
    async with open_agent_config(
        registry, current_profile="Code", initial_profile="Alpha", workspace_cwd=str(tmp_path)
    ) as (screen, pilot):
        if change == "delete":
            screen._do_delete(screen._selected_draft_key)
        else:
            if change == "rename":
                screen.query_one("#bc-name", Input).value = "Beta"
            else:
                screen.query_one("#bc-sub-agent-only", Checkbox).value = True
            await pilot.pause()
            screen.query_one("#ac-save", Button).press()
        await pilot.pause()
        assert any("acme/review" in n.message for n in screen.app._notifications)
        assert registry.get("Alpha") and not registry.get("Alpha").sub_agent_only
        assert set(read_catalog(tmp_path).extensions) == {"chat:Code", "chat:Alpha"}


def test_only_installed_plugins_bound_to_the_exact_agent_prevent_rename(tmp_path: Path) -> None:
    _package(tmp_path, "kit")
    config = get_platform().config_dir
    listing = _listing(tmp_path)
    preview, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
    asyncio.run(preview.confirm(config))
    assert bound_plugins(config, "Code", listing.profile_id, identity_changed=True)
    assert not bound_plugins(config, "Other", listing.profile_id, identity_changed=True)
    plan = plan_uninstall(config, "acme/kit", scope="user")
    apply_plan(config, plan, confirm_digest=plan.plan_digest)
    assert not bound_plugins(config, "Code", listing.profile_id, identity_changed=True)


def test_offline_bindings_include_a_working_directory_cleanup_command(tmp_path: Path) -> None:
    project = tmp_path / "project"
    project.mkdir()
    _install(project, attach=True)
    config = get_platform().config_dir
    listing = _listing(project)
    original = str(project.resolve())
    project.rename(tmp_path / "moved")
    [(label, command)] = bound_plugins(config, "Code", listing.profile_id, identity_changed=True)
    assert original in label and command.endswith(f"plugin uninstall acme/review --scope-id {listing.key}")
    uninstall = plan_uninstall(config, "acme/review", scope_id=listing.key)
    apply_plan(config, uninstall, confirm_digest=uninstall.plan_digest)
    assert not bound_plugins(config, "Code", listing.profile_id, identity_changed=True)


async def test_conflicting_reauthorization_can_drop_last_directory_mount(tmp_path: Path) -> None:
    config = get_platform().config_dir
    _package(
        tmp_path, "kit", extra="  extension/alternative: {path: tools.py, runtime: host, exports: {tools: [tool_kit]}}"
    )
    # F2 now prevents creating this conflict. Older or CLI-created bindings still need recovery.
    for scope, ref in (("workdir", "extension/tools"), ("user", "extension/alternative")):
        plan = plan_configure(
            config,
            "acme/kit",
            scope=scope,
            primary_cwd=tmp_path if scope == "workdir" else None,
            bindings=BindingEdit(consumer="Code", attach=(f"extensions={ref}",)),
        )
        apply_plan(config, plan, confirm_digest=plan.plan_digest)
    registry = _registry()
    async with open_agent_config(
        registry, current_profile="Code", initial_tab="plugins", workspace_cwd=str(tmp_path)
    ) as (screen, pilot):
        await _wait_for_selectors(screen, pilot, "_MountButton")
        (review,) = [b for b in screen.query(_MountButton) if b.label.plain == "Reauthorize"]
        with pytest.raises(ValueError, match="tool_kit"):
            preview_extension_mount(config, tmp_path, review.listing, review.row)
        (remove,) = [b for b in screen.query(_MountButton) if b.label.plain == "Remove"]
        assert remove.row.component == "extension/tools" and remove.listing.scope == "workdir"
        remove.press()
        yes = await _wait_for_confirm_button(screen.app, pilot)
        body = str(screen.app.screen.query_one("#confirm-message", Static).render())
        assert "alternative" in body and "tool_kit" in body
        assert "chat:Code" in read_catalog(tmp_path).blocked
        yes.press()
        await _wait_for_active_screen(screen.app, pilot, screen)
    assert [e.component for e in read_catalog(tmp_path).extensions["chat:Code"]] == ["extension/alternative"]
    assert check_session_profiles(str(tmp_path), registry.get("Code"), registry, None, Settings())


@pytest.mark.parametrize("agent", ["Code", "QA"])
async def test_changed_global_permissions_require_directory_review(tmp_path: Path, agent: str) -> None:
    _package(tmp_path, "kit")
    config = get_platform().config_dir
    listing = _listing(tmp_path)
    preview, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
    await preview.confirm(config)
    plan = plan_configure(
        config, "acme/kit", scope="user", bindings=BindingEdit(consumer="QA", attach=("extensions=extension/tools",))
    )
    apply_plan(config, plan, confirm_digest=plan.plan_digest)
    row = _listing(tmp_path).rows[0]
    assert row.status == "reconfirm" and row.edit is None
    overview = preview_command(config, tmp_path, [], agent=("Code", listing.profile_id))
    assert isinstance(overview, dict) and overview["plugins"][0]["extensions"] == {"tools": False}
    body = PluginSummary().result(overview, tmp_path).plain
    assert "Review required" in body and "\n   Global settings changed" in body
    assert "\n   /plugins enable acme/kit --scope workdir" in body
    assert "User activation changed" not in body
    # An editable card leads to F2's permission review instead of suggesting a second enable path.
    _, _, fields = PluginSummary().plugin_item(overview["plugins"][0], overview["target_scope"], None, can_manage=True)
    assert not any("/plugins enable" in value for _, value in fields)
    _install(tmp_path)
    other = next(r for r in _listing(tmp_path).rows if r.plugin == "acme/review")
    assert other.status == "blocked" and other.edit is None
    with pytest.raises(ValueError):
        read_catalog(tmp_path).admission(Selection("Code", (), ()))
    overview = preview_command(config, tmp_path, [], agent=("Code", listing.profile_id))
    assert overview["agent_blockers"] == {"acme/kit": []}
    assert overview["plugins"][1]["agent_blocked"]

    async with open_agent_config(
        _registry(), current_profile=agent, initial_tab="plugins", workspace_cwd=str(tmp_path)
    ) as (screen, pilot):
        await _wait_for_selectors(screen, pilot, "_MountButton")
        button = screen.query(_MountButton).first()
        assert button.listing.consumer == f"chat:{agent}"
        assert button.row.status == "reconfirm" and button.label.plain == "Reauthorize"
        button.press()
        await _wait_for_confirm_button(screen.app, pilot, timeout=8)
        body = str(screen.app.screen.query_one("#confirm-message", Static).render())
        assert "QA" in body and "Code" in body and "tool_kit" in body
        screen.app.screen.query_one("#confirm-no", Button).press()
        await _wait_for_active_screen(screen.app, pilot, screen)
        assert "chat:Code" in read_catalog(tmp_path).blocked
        await pilot.pause()
        button.press()
        yes = await _wait_for_confirm_button(screen.app, pilot, timeout=8)
        yes.press()
        await _wait_for_active_screen(screen.app, pilot, screen)
        await wait_for(
            lambda: any(b.row.checked for b in screen.query(_MountButton)),
            pilot=pilot,
            timeout=8,
            description="directory authorization refreshed",
        )
        assert not read_catalog(tmp_path).blocked
        assert set(read_catalog(tmp_path).extensions) == {"chat:Code", "chat:QA"}


async def _update_bound_kit(tmp_path: Path, *, replacement: bool, child: str = "") -> None:
    _package(tmp_path, "kit")
    config = get_platform().config_dir
    listing = _listing(tmp_path, "user")
    if child:
        plan = plan_configure(
            config,
            "acme/kit",
            scope="user",
            bindings=BindingEdit(consumer=child, attach=("extensions=extension/tools",)),
        )
        apply_plan(config, plan, confirm_digest=plan.plan_digest)
    else:
        preview, _ = preview_extension_mount(
            config, tmp_path, listing, next(row for row in listing.rows if row.plugin == "acme/kit")
        )
        await preview.confirm(config)
    _update_kit(tmp_path, replacement=replacement)


def _update_kit(tmp_path: Path, *, replacement: bool) -> None:
    config = get_platform().config_dir
    manifest = tmp_path / "kit" / "icode.plugin.yaml"
    content = manifest.read_text(encoding="utf-8").replace("1.0.0", "2.0.0")
    manifest.write_text(
        content.replace("extension/tools", "extension/new") if replacement else content.split("    uses:")[0],
        encoding="utf-8",
    )
    plan, source = plan_update(config, "acme/kit", scope="user")
    apply_plan(config, plan, fetched_source=source, confirm_digest=plan.plan_digest)


@pytest.mark.parametrize("replacement", [True, False])
async def test_stale_binding_blocks_new_mount_until_runtime_can_admit_agent(tmp_path: Path, replacement: bool) -> None:
    await _update_bound_kit(tmp_path, replacement=replacement)
    config = get_platform().config_dir
    listing = _listing(tmp_path, "user")
    with pytest.raises(ValueError):
        read_catalog(tmp_path).admission(Selection("Code", (), ()))
    if replacement:
        blocked = next(r for r in _listing(tmp_path).rows if r.component == "extension/new")
        assert blocked.edit is None and blocked.status == "blocked"
    data = preview_command(config, tmp_path, [], agent=("Code", listing.profile_id))
    assert "extension/tools" in PluginSummary().list_header(data, tmp_path).plain
    assert data["plugins"][0]["stale_extensions"] == ["extension/tools"]
    replacement_agent = list_extension_mounts(config, tmp_path, "workdir", "Code", "another_id")
    assert "--scope user --detach" in PluginSummary().blocked_agent(replacement_agent.blockers).plain
    stale = next(r for r in listing.rows if r.status == "stale")
    preview, _ = preview_extension_mount(config, tmp_path, listing, stale)
    await preview.confirm(config)
    if replacement:
        listing = _listing(tmp_path, "user")
        preview, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
        await preview.confirm(config)
        assert _listing(tmp_path).rows[0].checked
    read_catalog(tmp_path).admission(Selection("Code", (), ()))


async def test_removing_bound_sub_agent_is_blocked_before_save(tmp_path: Path) -> None:
    registry = _registry()
    parent = AgentProfile(
        name="Alpha", id="aabbcc009911", display_name="Alpha", description="Test", instructions="Test"
    )
    parent.sub_agents.agents = [SubAgentRef(profile="QA")]
    await asyncio.to_thread(registry.save, parent)
    registry.register(parent)
    await asyncio.to_thread(_install, tmp_path, "user", attach=True)
    config = get_platform().config_dir
    plan = plan_configure(
        config,
        "acme/review",
        scope="user",
        bindings=BindingEdit(consumer="chat:Alpha/sub_agents:QA", attach=("extensions=extension/checks",)),
    )
    apply_plan(config, plan, confirm_digest=plan.plan_digest)
    async with open_agent_config(
        registry, current_profile="Alpha", initial_tab="sub-agents", workspace_cwd=str(tmp_path)
    ) as (screen, pilot):
        await _wait_for_selectors(screen, pilot, "#sa-delete-btn-0")
        screen.query_one("#sa-delete-btn-0", Button).press()
        await pilot.pause()
        screen.query_one("#ac-save", Button).press()
        await pilot.pause()
        assert any("acme/review" in n.message for n in screen.app._notifications)
        assert registry.get("Alpha").sub_agents.agents[0].profile == "QA"
        draft = screen._drafts[screen._selected_draft_key]
        draft.profile.sub_agents.agents = [SubAgentRef(profile="QA", tool_name="review")]
        assert not screen._plugin_bindings_block_change(draft)
        assert not bound_plugins(config, "Alpha", parent.id, identity_changed=False, removed_children={"Other"})
        assert "chat:Code" in read_catalog(tmp_path).extensions


@pytest.mark.parametrize(("active_name", "expected"), [("Code", "Code"), ("", "Alpha")])
async def test_initial_plugin_agent_by_registry_name_or_display_label(
    tmp_path: Path, active_name: str, expected: str
) -> None:
    registry = _registry()
    registry.register(
        AgentProfile(name="Alpha", id="aabbcc009911", display_name="Code", description="Test", instructions="Test")
    )
    async with open_agent_config(
        registry,
        current_profile="Code",
        active_profile_name=active_name,
        initial_profile="Code",
        workspace_cwd=str(tmp_path),
    ) as (screen, pilot):
        screen.query_one("#ac-tabs", TabbedContent).active = "plugins"
        await _wait_for_selectors(screen, pilot, "#plugin-extensions")
        assert screen.query_one(PluginExtensions).agent_name == expected


async def test_technical_details_show_effective_inherited_settings(tmp_path: Path) -> None:
    _package(
        tmp_path,
        "kit",
        header="settings:\n  mode: {type: string, default: TEST_MODE}",
        extension="    settings: [mode]",
    )
    config = get_platform().config_dir
    plan = plan_configure(config, "acme/kit", scope="user", set_values={"mode": "testValue"})
    apply_plan(config, plan, confirm_digest=plan.plan_digest)
    async with open_agent_config(
        _registry(), current_profile="Code", initial_tab="plugins", workspace_cwd=str(tmp_path)
    ) as (screen, pilot):
        await _wait_for_selectors(screen, pilot, "_MountButton")
        screen.query_one(_MountButton).press()
        await _wait_for_confirm_button(screen.app, pilot, timeout=8)
        dialog = screen.app.screen
        dialog.query_one("#confirm-alternate", Button).press()
        await pilot.pause()
        details = str(dialog.query_one("#confirm-message", Static).render())
        assert "mode" in details and "testValue" in details


async def test_blocked_agent_does_not_show_inherited_extension_as_enabled(tmp_path: Path) -> None:
    _install(tmp_path, "user", attach=True)
    await _update_bound_kit(tmp_path, replacement=False)
    async with open_agent_config(
        _registry(), current_profile="Code", initial_tab="plugins", workspace_cwd=str(tmp_path)
    ) as (screen, pilot):
        button = await _action_button(screen, pilot, True)
        assert button.row.edit.hide
        labels = [str(label.render()) for label in screen.query(PluginExtensions).first().query(Label)]
        assert "Plugin blocked" in labels
        assert not any("Enabled by global default" in label for label in labels)


async def test_stale_child_blocks_parent_without_offering_direct_detach(tmp_path: Path) -> None:
    parent = AgentProfile(
        name="Alpha", id="aabbcc009911", display_name="Alpha", description="Test", instructions="Test"
    )
    parent.sub_agents.agents = [SubAgentRef(profile="QA")]
    await asyncio.to_thread(_registry().save, parent)
    child = "chat:Alpha/sub_agents:QA"
    await _update_bound_kit(tmp_path, replacement=True, child=child)
    config = get_platform().config_dir
    with pytest.raises(ValueError):
        read_catalog(tmp_path).admission(Selection("Alpha", ("QA",), ()))
    listing = list_extension_mounts(config, tmp_path, "workdir", "Alpha", parent.id)
    assert all(row.status == "blocked" and row.edit is None for row in listing.rows)
    data = preview_command(config, tmp_path, [], agent=("Alpha", parent.id))
    assert not data["plugins"][0]["stale_extensions"]
    text = PluginSummary().list_header(data, tmp_path).plain
    assert child in text and "plugin configure acme/kit --scope user --detach" in text
    assert not _listing(tmp_path).blockers
    assert not list_extension_mounts(config, tmp_path, "user", "Alpha", "other_id").blockers


async def test_global_attachment_warns_for_directory_with_only_hidden_mount(tmp_path: Path) -> None:
    _install(tmp_path, "user", attach=True)
    config = get_platform().config_dir
    listing = _listing(tmp_path)
    preview, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
    await preview.confirm(config)
    assert _listing(tmp_path).rows[0].edit.unhide
    qa = native_consumers()["chat:QA"]["profile"]
    global_qa = list_extension_mounts(config, tmp_path, "user", "QA", qa)
    row = global_qa.rows[0]
    preview, restored = preview_extension_mount(config, tmp_path, global_qa, row)
    summary = PluginSummary().extension_change(preview, row, "QA", restored).plain
    command = "plugin enable acme/review --scope workdir"
    assert str(tmp_path.resolve()) in summary and command in summary
    await preview.confirm(config)
    assert read_catalog(tmp_path).blocked == {"chat:QA"}
    overview = preview_command(config, tmp_path, [], agent=("Code", listing.profile_id))
    _, _, fields = PluginSummary().plugin_item(overview["plugins"][0], overview["target_scope"], None, can_manage=True)
    assert ("", "/plugins enable acme/review --scope workdir") in fields
    qa_listing = list_extension_mounts(config, tmp_path, "workdir", "QA", qa)
    assert qa_listing.rows[0].status == "reconfirm"
    preview_extension_mount(config, tmp_path, qa_listing, qa_listing.rows[0])
    listing = _listing(tmp_path)
    assert listing.rows[0].edit.unhide
    preview, restored = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
    assert restored and restored.status == "active"
    summary = PluginSummary().extension_change(preview, listing.rows[0], "Code", restored).plain
    assert "QA" in summary and "chat:QA" not in summary
    await preview.confirm(config)
    assert set(read_catalog(tmp_path).extensions) == {"chat:Code", "chat:QA"}
    assert not read_catalog(tmp_path).blocked


def test_unresolved_agent_uses_component_names_when_blocked(tmp_path: Path) -> None:
    _install(tmp_path, "user")
    data = preview_command(get_platform().config_dir, tmp_path, [], agent=("", ""))
    item = data["plugins"][0]
    item["agent_blocked"] = True
    body = PluginSummary().result(data, tmp_path).plain
    assert "Extensions for" not in body and "checks" in body


@pytest.mark.parametrize("agents", [("Code",), ("Code", "QA"), ("Code", "chat:Alpha/sub_agents:QA")])
async def test_removed_directory_mounts_after_global_update(tmp_path: Path, agents: tuple[str, ...]) -> None:
    _package(tmp_path, "kit")
    config = get_platform().config_dir
    parent = AgentProfile(
        name="Alpha", id="aabbcc009911", display_name="Alpha", description="Test", instructions="Test"
    )
    parent.sub_agents.agents = [SubAgentRef(profile="QA")]
    await asyncio.to_thread(_registry().save, parent)
    for name in agents:
        plan = plan_configure(
            config,
            "acme/kit",
            scope="workdir",
            primary_cwd=tmp_path,
            bindings=BindingEdit(consumer=name, attach=("extensions=extension/tools",)),
        )
        apply_plan(config, plan, confirm_digest=plan.plan_digest)
    _update_kit(tmp_path, replacement=False)
    listing = _listing(tmp_path)
    row = listing.rows[0]
    if len(agents) > 1:
        assert row.edit is None and "plugin enable acme/kit --scope workdir" in row.problem
        if "chat:Alpha/sub_agents:QA" in agents:
            listing = list_extension_mounts(config, tmp_path, "workdir", "Alpha", parent.id)
            notice = PluginSummary().blocked_agent(listing.blockers).plain
            assert "plugin enable acme/kit --scope workdir" in notice and "--detach" not in notice
        change = preview_command(config, tmp_path, ["enable", "acme/kit", "--scope", "workdir"])
        await change.confirm(config)
        listing = _listing(tmp_path)
        row = listing.rows[0]
    else:
        data = preview_command(config, tmp_path, [], agent=("Code", listing.profile_id))
        assert data["plugins"][0]["stale_extensions"] == ["extension/tools"]
    assert row.edit.detach
    preview, _ = preview_extension_mount(config, tmp_path, listing, row)
    await preview.confirm(config)
    assert "chat:Code" not in read_catalog(tmp_path).blocked


async def test_remove_directory_binding_after_global_disable_without_reauthorizing(tmp_path: Path) -> None:
    registry = _registry()
    alpha = AgentProfile(name="Alpha", id="aabbcc009911", display_name="Alpha", description="Test", instructions="Test")
    await asyncio.to_thread(registry.save, alpha)
    registry.register(alpha)
    _package(tmp_path, "kit")
    config = get_platform().config_dir
    listing = list_extension_mounts(config, tmp_path, "workdir", "Alpha", alpha.id)
    preview, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
    await preview.confirm(config)
    disable = plan_disable(config, "acme/kit", scope="user")
    apply_plan(config, disable, confirm_digest=disable.plan_digest)
    assert bound_plugins(config, alpha.name, alpha.id, identity_changed=True)
    assert _listing(tmp_path).rows[0].edit is None
    listing = list_extension_mounts(config, tmp_path, "workdir", "Alpha", alpha.id)
    row = listing.rows[0]
    assert row.edit and row.edit.detach and row.action("Alpha") == "remove"
    preview, restored = preview_extension_mount(config, tmp_path, listing, row)
    assert not preview.operation.grants_to_issue and restored is None
    assert "Remove the inactive entry" in PluginSummary().extension_change(preview, row, "Alpha", restored).plain
    await preview.confirm(config)
    assert not bound_plugins(config, alpha.name, alpha.id, identity_changed=True)
    assert not load_state(config).activations["user"]["acme/kit"].enabled


def _tool_plugin(cwd: Path, name: str, tool: str, *, scope: ScopeKind = "workdir") -> None:
    package = cwd / name
    package.mkdir()
    (package / "icode.plugin.yaml").write_text(
        f"plugin_api: 1\nid: acme/{name}\nversion: 1.0.0\ncomponents:\n"
        f"  extension/checks: {{path: checks.py, runtime: host, exports: {{tools: [{tool}]}}}}\n",
        encoding="utf-8",
    )
    (package / "checks.py").write_text('raise SystemExit("must not import")', encoding="utf-8")
    config = get_platform().config_dir
    plan, source = plan_install(
        config, str(package), scope=scope, primary_cwd=cwd if scope == "workdir" else None, inactive=True
    )
    apply_plan(config, plan, fetched_source=source, confirm_digest=plan.plan_digest)


async def test_conflicting_extensions_are_rejected_and_existing_conflicts_are_repairable(tmp_path: Path) -> None:
    config = get_platform().config_dir
    _install(tmp_path, attach=True)
    _tool_plugin(tmp_path, "second", "lint_check")
    listing = _listing(tmp_path)
    row = listing.rows[1]
    with pytest.raises(ValueError, match="lint_check"):
        preview_extension_mount(config, tmp_path, listing, row)
    assert load_state(config).revision == listing.revision
    qa = list_extension_mounts(config, tmp_path, "workdir", "QA", native_consumers()["chat:QA"]["profile"])
    preview, _ = preview_extension_mount(config, tmp_path, qa, qa.rows[1])
    await preview.confirm(config)
    # Simulate an existing conflicting configuration created outside F2.
    plan = plan_configure(config, row.plugin, scope="workdir", primary_cwd=tmp_path, bindings=row.edit)
    apply_plan(config, plan, confirm_digest=plan.plan_digest)
    listing = _listing(tmp_path)
    assert all(r.status == "blocked" and r.edit.detach for r in listing.rows)
    data = preview_command(config, tmp_path, [], agent=("Code", listing.profile_id))
    summary = PluginSummary().result(data, tmp_path).plain
    assert "lint_check" in summary and "Blocked" in summary
    preview, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[1])
    await preview.confirm(config)
    assert _listing(tmp_path).rows[0].status == "effective"
    assert set(read_catalog(tmp_path).extensions) == {"chat:Code", "chat:QA"}


@pytest.mark.parametrize("tool", ["read_file", "explore_agent"])
def test_reserved_extension_tool_is_rejected(tmp_path: Path, tool: str) -> None:
    _tool_plugin(tmp_path, "reserved", tool)
    listing = _listing(tmp_path)
    with pytest.raises(ValueError, match=tool):
        preview_extension_mount(get_platform().config_dir, tmp_path, listing, listing.rows[0])


async def test_sub_agent_tool_reservation_is_scoped_to_its_parent(tmp_path: Path) -> None:
    config = get_platform().config_dir
    agent = AgentProfile(name="Alpha", id="aabbcc009911", display_name="Alpha", description="Test", instructions="Test")
    agent.sub_agents.agents = [SubAgentRef(profile="QA", tool_name="check_with_qa")]
    await asyncio.to_thread(_registry().save, agent)
    _tool_plugin(tmp_path, "local", "check_with_qa")
    alpha = list_extension_mounts(config, tmp_path, "workdir", agent.name, agent.id)
    with pytest.raises(ValueError, match="check_with_qa"):
        preview_extension_mount(config, tmp_path, alpha, alpha.rows[0])
    code = _listing(tmp_path)
    preview, _ = preview_extension_mount(config, tmp_path, code, code.rows[0])
    await preview.confirm(config)
    assert not _listing(tmp_path).conflicts


async def test_web_tool_is_reserved_only_when_available(tmp_path: Path) -> None:
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from chrys.service.profiles.models.schema import ModelProfile

    config = get_platform().config_dir
    agent = AgentProfile(name="Alpha", id="aabbcc009911", display_name="Alpha", description="Test", instructions="Test")
    agent.tools.builtins = ["web_fetch"]
    await asyncio.to_thread(_registry().save, agent)
    _tool_plugin(tmp_path, "local", "web_fetch")
    listing = list_extension_mounts(config, tmp_path, "workdir", agent.name, agent.id)
    with pytest.raises(ValueError, match="web_fetch"):
        preview_extension_mount(config, tmp_path, listing, listing.rows[0])

    context = ToolContext(Settings(web_fetch_mode="off"))
    listing = list_extension_mounts(config, tmp_path, "workdir", agent.name, agent.id, context=context)
    preview, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
    await preview.confirm(config)
    assert "web_fetch" in list_extension_mounts(config, tmp_path, "workdir", agent.name, agent.id).conflicts[0]
    assert not preview_command(config, tmp_path, [], agent=(agent.name, agent.id), context=context).get(
        "tool_conflicts"
    )
    models = ModelProfileRegistry()
    models.register(
        ModelProfile(
            id="host", name="Hosted", provider="mock", model_id="mock", chat_options='{"tools":[{"type":"web_fetch"}]}'
        )
    )
    hosted = ToolContext(Settings(web_fetch_mode="off", model_profile="host"), models)
    data = preview_command(config, tmp_path, [], agent=(agent.name, agent.id), context=hosted)
    assert "web_fetch" in data["tool_conflicts"][0]


@pytest.mark.parametrize(("tab", "tool"), [("tools", "web_fetch"), ("sub-agents", "ask_qa2")])
async def test_saving_agent_rechecks_plugin_attached_after_draft_edit(tmp_path: Path, tab: str, tool: str) -> None:
    registry = _registry()
    agent = AgentProfile(name="Alpha", id="aabbcc009911", display_name="Alpha", description="Test", instructions="Test")
    agent.tools.builtins = ["filesystem.read"]
    agent.sub_agents.agents = [SubAgentRef(profile="QA", tool_name="ask_qa")]
    await asyncio.to_thread(registry.save, agent)
    registry.register(agent)
    await asyncio.to_thread(_tool_plugin, tmp_path, "local", tool)
    async with open_agent_config(registry, current_profile="Alpha", initial_tab=tab, workspace_cwd=str(tmp_path)) as (
        screen,
        pilot,
    ):
        if tab == "tools":
            await _wait_for_selectors(screen, pilot, "#tc-cat-web-fetch")
            screen.query_one("#tc-cat-web-fetch", Checkbox).value = True
        else:
            await _wait_for_selectors(screen, pilot, "#sa-tool-name-0")
            screen.query_one("#sa-tool-name-0", Input).value = tool
        await pilot.pause()
        screen.query_one("#ac-tabs", TabbedContent).active = "plugins"
        await _wait_for_selectors(screen, pilot, "_MountButton")
        screen.query_one(_MountButton).press()
        (await _wait_for_confirm_button(screen.app, pilot, timeout=8)).press()
        await _wait_for_active_screen(screen.app, pilot, screen)
        await wait_for(
            lambda: any(btn.row.checked for btn in screen.query(_MountButton)),
            pilot=pilot,
            timeout=8,
            description="extension attached",
        )
        screen.query_one("#ac-save", Button).press()
        await wait_for(
            lambda: any(tool in n.message for n in screen.app._notifications),
            pilot=pilot,
            timeout=8,
            description="new tool conflict prevents saving",
        )
        saved = registry.get("Alpha")
        assert "web_fetch" not in saved.tools.builtins and saved.sub_agents.agents[0].tool_name == "ask_qa"
        assert "chat:Alpha" in read_catalog(tmp_path).extensions
        screen.query_one(_MountButton).press()
        (await _wait_for_confirm_button(screen.app, pilot, timeout=8)).press()
        await _wait_for_active_screen(screen.app, pilot, screen)
        await wait_for(
            lambda: any(not btn.row.checked for btn in screen.query(_MountButton)),
            pilot=pilot,
            timeout=8,
            description="conflicting extension removed",
        )
        screen.query_one("#ac-save", Button).press()
        await wait_for(
            lambda: (
                registry.get("Alpha").sub_agents.agents[0].tool_name == tool
                or tool in registry.get("Alpha").tools.builtins
            ),
            pilot=pilot,
            timeout=8,
            description="same draft can now be saved",
        )


async def test_stale_editor_cannot_restore_a_now_conflicting_alias(tmp_path: Path) -> None:
    from copy import deepcopy

    registry = _registry()
    agent = AgentProfile(name="Alpha", id="aabbcc009911", display_name="Alpha", description="Test", instructions="Test")
    agent.sub_agents.agents = [SubAgentRef(profile="QA", tool_name="ask_qa")]
    registry.register(agent)
    await asyncio.to_thread(registry.save, agent)
    async with open_agent_config(registry, current_profile="Alpha", workspace_cwd=str(tmp_path)) as (screen, pilot):
        latest = deepcopy(agent)
        latest.sub_agents.agents[0].tool_name = "ask_qa2"
        await asyncio.to_thread(_registry().save, latest)
        _tool_plugin(tmp_path, "local", "ask_qa")
        config = get_platform().config_dir
        listing = list_extension_mounts(config, tmp_path, "workdir", agent.name, agent.id)
        preview, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
        await preview.confirm(config)
        screen.query_one("#bc-display-name", Input).value = "New Alpha"
        await pilot.pause()
        screen.query_one("#ac-save", Button).press()
        await wait_for(
            lambda: any(n.message for n in screen.app._notifications), pilot=pilot, timeout=8, description="save result"
        )
        assert any("ask_qa" in n.message for n in screen.app._notifications)
        assert not list_extension_mounts(config, tmp_path, "workdir", agent.name, agent.id).conflicts


@pytest.mark.parametrize("change", ["replace_delete", "replace_save", "new_child", "rename_target"])
async def test_old_editor_respects_newly_bound_disk_profile(tmp_path: Path, change: str) -> None:
    from copy import deepcopy

    registry = _registry()
    agent = AgentProfile(name="Alpha", id="aabbcc009911", display_name="Alpha", description="Test", instructions="Test")
    registry.register(agent)
    await asyncio.to_thread(registry.save, agent)
    _install(tmp_path, "user", attach=True)
    config = get_platform().config_dir
    async with open_agent_config(
        registry, current_profile="Code", initial_profile="Alpha", workspace_cwd=str(tmp_path)
    ) as (screen, pilot):
        latest = deepcopy(agent)
        if change == "new_child":
            latest.sub_agents.agents = [SubAgentRef(profile="QA")]
            consumer = "chat:Alpha/sub_agents:QA"
        else:
            latest.id = "bbccaa119900"
            if change == "rename_target":
                latest.name = "Beta"
            consumer = f"chat:{latest.name}"
        await asyncio.to_thread(_registry().save, latest)
        plan = plan_configure(
            config,
            "acme/review",
            scope="user",
            bindings=BindingEdit(consumer=consumer, attach=("extensions=extension/checks",)),
        )
        apply_plan(config, plan, confirm_digest=plan.plan_digest)
        path = registry.directory / f"{latest.name}.yaml"
        before = path.read_bytes()
        if change == "replace_delete":
            screen._do_delete(screen._selected_draft_key)
        else:
            if change == "rename_target":
                screen.query_one("#bc-name", Input).value = "Beta"
            else:
                screen.query_one("#bc-display-name", Input).value = "New Alpha"
            await pilot.pause()
            screen.query_one("#ac-save", Button).press()
        await wait_for(
            lambda: any(n.message for n in screen.app._notifications), pilot=pilot, timeout=8, description="edit result"
        )
        assert path.exists() and path.read_bytes() == before
        assert set(read_catalog(tmp_path).extensions) == {"chat:Code", consumer}


async def test_delete_rechecks_attachment_committed_while_waiting_for_lock(tmp_path: Path, monkeypatch) -> None:
    from contextlib import contextmanager

    from chrys.service.profiles.agents import serializer

    registry = _registry()
    agent = AgentProfile(name="Alpha", id="aabbcc009911", display_name="Alpha", description="Test", instructions="Test")
    registry.register(agent)
    await asyncio.to_thread(registry.save, agent)
    _install(tmp_path, "user", attach=True)
    config = get_platform().config_dir
    plan = plan_configure(
        config,
        "acme/review",
        scope="user",
        bindings=BindingEdit(consumer="Alpha", attach=("extensions=extension/checks",)),
    )
    lock = serializer.profile_directory_lock

    @contextmanager
    def attach_before_lock(directory, **kwargs):
        apply_plan(config, plan, confirm_digest=plan.plan_digest)
        with lock(directory, **kwargs):
            yield

    async with open_agent_config(
        registry, current_profile="Code", initial_profile="Alpha", workspace_cwd=str(tmp_path)
    ) as (screen, pilot):
        monkeypatch.setattr(serializer, "profile_directory_lock", attach_before_lock)
        screen._do_delete(screen._selected_draft_key)
        await pilot.pause()
        assert registry.get("Alpha") is not None and (registry.directory / "Alpha.yaml").exists()
        assert any("acme/review" in n.message for n in screen.app._notifications)
        assert set(read_catalog(tmp_path).extensions) == {"chat:Code", "chat:Alpha"}


async def test_confirm_rechecks_other_agents_restored_from_global_defaults(tmp_path: Path) -> None:
    config = get_platform().config_dir
    agent = AgentProfile(name="Alpha", id="aabbcc009911", display_name="Alpha", description="Test", instructions="Test")
    await asyncio.to_thread(_registry().save, agent)
    _install(tmp_path, "user", attach=True)
    plan = plan_configure(
        config,
        "acme/review",
        scope="user",
        bindings=BindingEdit(consumer="Alpha", attach=("extensions=extension/checks",)),
    )
    apply_plan(config, plan, confirm_digest=plan.plan_digest)
    _install(tmp_path, version="2.0.0", attach=True)
    listing = _listing(tmp_path)
    preview, restored = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
    assert restored and restored.status == "active"
    agent.id = "bbccaa119900"
    await asyncio.to_thread(_registry().save, agent)
    with pytest.raises(ValueError, match="changed"):
        await preview.confirm(config)
    assert load_state(config).revision == listing.revision
    assert not read_catalog(tmp_path).blocked and _listing(tmp_path).rows[0].checked


async def test_confirm_rechecks_alias_edited_in_another_window(tmp_path: Path) -> None:
    registry = _registry()
    agent = AgentProfile(name="Alpha", id="aabbcc009911", display_name="Alpha", description="Test", instructions="Test")
    agent.sub_agents.agents = [SubAgentRef(profile="QA", tool_name="ask_qa")]
    await asyncio.to_thread(registry.save, agent)
    _tool_plugin(tmp_path, "local", "ask_qa2")
    config = get_platform().config_dir
    listing = list_extension_mounts(config, tmp_path, "workdir", agent.name, agent.id)
    preview, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
    agent.sub_agents.agents[0].tool_name = "ask_qa2"
    await asyncio.to_thread(registry.save, agent)
    with pytest.raises(ValueError, match="ask_qa2"):
        await preview.confirm(config)
    assert load_state(config).revision == listing.revision
    assert not read_catalog(tmp_path).extensions


async def test_profile_lock_wait_rechecks_new_extension_grants(tmp_path: Path, monkeypatch) -> None:
    from contextlib import asynccontextmanager

    from chrys.service.profiles.agents import serializer

    registry = _registry()
    agent = AgentProfile(name="Alpha", id="aabbcc009911", display_name="Alpha", description="Test", instructions="Test")
    agent.sub_agents.agents = [SubAgentRef(profile="QA", tool_name="ask_qa")]
    registry.register(agent)
    await asyncio.to_thread(registry.save, agent)
    lock = serializer.async_profile_directory_lock

    @asynccontextmanager
    async def attach_before_lock(directory):
        await asyncio.to_thread(_tool_plugin, tmp_path, "local", "ask_qa2")
        config = get_platform().config_dir
        listing = list_extension_mounts(config, tmp_path, "workdir", agent.name, agent.id)
        preview, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
        await preview.confirm(config)
        async with lock(directory):
            yield

    monkeypatch.setattr(serializer, "async_profile_directory_lock", attach_before_lock)
    async with open_agent_config(
        registry, current_profile="Alpha", initial_tab="sub-agents", workspace_cwd=str(tmp_path)
    ) as (screen, pilot):
        await _wait_for_selectors(screen, pilot, "#sa-tool-name-0")
        screen.query_one("#sa-tool-name-0", Input).value = "ask_qa2"
        await pilot.pause()
        screen.query_one("#ac-save", Button).press()
        await wait_for(
            lambda: any(n.message for n in screen.app._notifications), pilot=pilot, timeout=8, description="save result"
        )
        assert any("ask_qa2" in n.message for n in screen.app._notifications)
        assert registry.get("Alpha").sub_agents.agents[0].tool_name == "ask_qa"


async def test_saved_alias_must_not_break_another_directory(tmp_path: Path) -> None:
    registry = _registry()
    agent = AgentProfile(name="Alpha", id="aabbcc009911", display_name="Alpha", description="Test", instructions="Test")
    agent.sub_agents.agents = [SubAgentRef(profile="QA", tool_name="ask_qa")]
    await asyncio.to_thread(registry.save, agent)
    registry.register(agent)
    other = tmp_path / "other"
    other.mkdir()
    _tool_plugin(other, "local", "ask_qa2")
    config = get_platform().config_dir
    listing = list_extension_mounts(config, other, "workdir", agent.name, agent.id)
    preview, _ = preview_extension_mount(config, other, listing, listing.rows[0])
    await preview.confirm(config)
    async with open_agent_config(
        registry, current_profile="Alpha", initial_tab="sub-agents", workspace_cwd=str(tmp_path)
    ) as (screen, pilot):
        await _wait_for_selectors(screen, pilot, "#sa-tool-name-0")
        screen.query_one("#sa-tool-name-0", Input).value = "ask_qa2"
        await pilot.pause()
        screen.query_one("#ac-save", Button).press()
        await wait_for(
            lambda: any(n.message for n in screen.app._notifications), pilot=pilot, timeout=8, description="save result"
        )
        assert any("ask_qa2" in n.message and str(other.resolve()) in n.message for n in screen.app._notifications)
        assert registry.get("Alpha").sub_agents.agents[0].tool_name == "ask_qa"


@pytest.mark.parametrize("source", ["profile", "model", "session"])
def test_other_directories_only_reserve_web_tools_fixed_by_profile(source: str) -> None:
    from copy import deepcopy

    from chrys.app.plugin_extensions import profile_tool_conflicts
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from chrys.service.profiles.models.schema import ModelProfile
    from chrys.service.tools.builtins.web.config import WebFetchConfigPatch

    registry = _registry()
    agent = AgentProfile(name="Alpha", id="aabbcc009911", display_name="Alpha", description="Test", instructions="Test")
    agent.tools.builtins = ["filesystem.read"]
    registry.register(agent)
    draft = deepcopy(agent)
    draft.tools.builtins.append("web_fetch")
    models = ModelProfileRegistry()
    models.register(
        ModelProfile(
            id="host", name="Hosted", provider="mock", model_id="mock", chat_options='{"tools":[{"type":"web_fetch"}]}'
        )
    )
    if source == "profile":
        draft.tools.web_fetch = WebFetchConfigPatch(mode="on")
    elif source == "model":
        draft.model.profile_id = "host"
    context = ToolContext(Settings(web_fetch_mode="on" if source == "session" else "off"), models)
    scopes = [("other", {"acme/local": [("chat:Alpha", "web_fetch")]})]
    conflicts = profile_tool_conflicts(scopes, registry, [draft], context)
    assert bool(conflicts) == (source != "session")


async def test_session_web_tools_only_block_inherited_global_extensions(tmp_path: Path) -> None:
    from copy import deepcopy

    from chrys.app.plugin_extensions import profile_extension_tools, profile_tool_conflicts

    config = get_platform().config_dir
    registry = _registry()
    agent = AgentProfile(name="Alpha", id="aabbcc009911", display_name="Alpha", description="Test", instructions="Test")
    agent.tools.builtins = ["filesystem.read"]
    registry.register(agent)
    await asyncio.to_thread(registry.save, agent)
    _tool_plugin(tmp_path, "global", "web_fetch", scope="user")
    context = ToolContext(Settings(web_fetch_mode="on"))
    defaults = list_extension_mounts(config, tmp_path, "user", agent.name, agent.id, context=context)
    attach, _ = preview_extension_mount(config, tmp_path, defaults, defaults.rows[0])
    await attach.confirm(config)
    draft = deepcopy(agent)
    draft.tools.builtins.append("web_fetch")
    assert profile_tool_conflicts(profile_extension_tools(tmp_path).scopes, registry, [draft], context)
    mask = plan_disable(config, "acme/global", scope="workdir", primary_cwd=tmp_path)
    apply_plan(config, mask, confirm_digest=mask.plan_digest)
    assert not profile_tool_conflicts(profile_extension_tools(tmp_path).scopes, registry, [draft], context)
    await asyncio.to_thread(registry.save, draft)
    defaults = list_extension_mounts(config, tmp_path, "user", agent.name, agent.id, context=context)
    assert not defaults.conflicts
    detach, _ = preview_extension_mount(config, tmp_path, defaults, defaults.rows[0])
    await detach.confirm(config)
    defaults = list_extension_mounts(config, tmp_path, "user", agent.name, agent.id, context=context)
    preview_extension_mount(config, tmp_path, defaults, defaults.rows[0])
    other = tmp_path / "other"
    other.mkdir()
    with pytest.raises(ValueError, match="web_fetch"):
        preview_extension_mount(config, other, defaults, defaults.rows[0])


async def test_replaced_user_origin_does_not_offer_detach_from_old_source(tmp_path: Path) -> None:
    config = get_platform().config_dir
    _package(tmp_path, "kit")
    listing = _listing(tmp_path)
    preview, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
    await preview.confirm(config)
    uninstall = plan_uninstall(config, "acme/kit", scope="user")
    apply_plan(config, uninstall, confirm_digest=uninstall.plan_digest)
    replacement = tmp_path / "replacement"
    replacement.mkdir()
    _package(replacement, "kit")
    disable = plan_disable(config, "acme/kit", scope="workdir", primary_cwd=tmp_path)
    apply_plan(config, disable, confirm_digest=disable.plan_digest)
    row = _listing(tmp_path).rows[0]
    command = "uninstall acme/kit --scope workdir"
    assert row.edit is None and row.status == "source_changed" and command in row.problem
    await preview_command(config, tmp_path, command.split()).confirm(config)
    assert not bound_plugins(config, "Code", listing.profile_id, identity_changed=True)
    assert _listing(tmp_path).rows[0].edit.attach


async def test_global_attach_checks_only_inheriting_directory(tmp_path: Path) -> None:
    config = get_platform().config_dir
    _tool_plugin(tmp_path, "local", "lint_check")
    _install(tmp_path, "user")
    local = _listing(tmp_path)
    attach, _ = preview_extension_mount(config, tmp_path, local, local.rows[0])
    await attach.confirm(config)
    defaults = _listing(tmp_path, "user")
    with pytest.raises(ValueError, match="lint_check"):
        preview_extension_mount(config, tmp_path, defaults, defaults.rows[0])
    assert load_state(config).revision == defaults.revision
    other = tmp_path / "other"
    other.mkdir()
    with pytest.raises(ValueError, match="lint_check"):
        preview_extension_mount(config, other, defaults, defaults.rows[0])
    mask = plan_disable(config, "acme/review", scope="workdir", primary_cwd=tmp_path)
    apply_plan(config, mask, confirm_digest=mask.plan_digest)
    defaults = _listing(tmp_path, "user")
    preview, _ = preview_extension_mount(config, tmp_path, defaults, defaults.rows[0])
    await preview.confirm(config)
    assert not _listing(tmp_path).conflicts
    assert _listing(tmp_path, "user").rows[0].checked


async def test_disabled_global_with_multiple_mounts_gives_working_cleanup_command(tmp_path: Path) -> None:
    config = get_platform().config_dir
    _package(tmp_path, "kit")
    for name in ("Code", "QA"):
        listing = list_extension_mounts(
            config, tmp_path, "workdir", name, native_consumers()[f"chat:{name}"]["profile"]
        )
        preview, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
        await preview.confirm(config)
    disable = plan_disable(config, "acme/kit", scope="user")
    apply_plan(config, disable, confirm_digest=disable.plan_digest)
    command = "disable acme/kit --scope workdir"
    assert command in _listing(tmp_path).rows[0].problem
    data = preview_command(config, tmp_path, [], agent=("Code", _listing(tmp_path).profile_id))
    assert command in PluginSummary().result(data, tmp_path).plain
    await preview_command(config, tmp_path, command.split()).confirm(config)
    listing = _listing(tmp_path)
    preview, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
    assert not preview.operation.grants_to_issue
    await preview.confirm(config)
    assert not bound_plugins(config, "Code", listing.profile_id, identity_changed=True)
    assert bound_plugins(config, "QA", native_consumers()["chat:QA"]["profile"], identity_changed=True)


async def test_restore_checks_tools_in_directory_before_confirmation(tmp_path: Path) -> None:
    config = get_platform().config_dir
    _install(tmp_path, "user", attach=True)
    listing = _listing(tmp_path)
    hide, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
    await hide.confirm(config)
    _tool_plugin(tmp_path, "second", "lint_check")
    listing = _listing(tmp_path)
    attach, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[1])
    await attach.confirm(config)
    async with open_agent_config(
        _registry(), current_profile="Code", initial_tab="plugins", workspace_cwd=str(tmp_path)
    ) as (screen, pilot):
        await wait_for(
            lambda: len(screen.query(_MountButton)) == 3,
            pilot=pilot,
            timeout=8,
            description="directory and global actions",
        )
        restore = screen.query(_MountButton).first()
        assert restore.row.edit.unhide
        restore.press()
        await wait_for(
            lambda: any("lint_check" in n.message for n in screen.app._notifications),
            pilot=pilot,
            timeout=8,
            description="tool conflict warning",
        )
        assert screen.app.screen is screen
        assert _listing(tmp_path).rows[0].edit.unhide


@pytest.mark.parametrize("theme", ["ansi-dark", "ansi-light"])
async def test_enabled_extension_renders_in_ansi_theme(tmp_path: Path, theme: str) -> None:
    await asyncio.to_thread(_install, tmp_path, "user", attach=True)
    async with open_agent_config(
        _registry(), current_profile="Code", initial_tab="plugins", workspace_cwd=str(tmp_path)
    ) as (screen, pilot):
        button = await _action_button(screen, pilot, True)
        screen.app.theme = theme
        await _toggle(screen, pilot, button)
        await _toggle(screen, pilot, await _action_button(screen, pilot, False))
        await _action_button(screen, pilot, True)
        assert str(screen.query_one(".plugin-status", Label).render()) == "Enabled by global default"
