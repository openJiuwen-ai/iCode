# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""F2 checks known tool names and explains directory authorization changes before saving."""

from __future__ import annotations

from copy import deepcopy
from typing import TYPE_CHECKING

import pytest

from chrys.app.plugin_extensions import (
    ToolNameConflict,
    list_extension_mounts,
    preview_extension_mount,
    profile_extension_tools,
    profile_tool_conflicts,
)
from chrys.app.plugin_management import ToolContext, preview_command, tool_conflicts
from chrys.app.plugin_summary import PluginSummary
from chrys.foundation.config.settings import Settings
from chrys.foundation.events.types import RuntimeExtensionDetails
from chrys.foundation.platform import get_platform
from chrys.service.mcp.adapter import mcp_catalog_key
from chrys.service.plugins.bindings import BindingEdit, native_consumers
from chrys.service.plugins.plan import (
    apply_plan,
    plan_configure,
    plan_disable,
    plan_install,
    plan_uninstall,
    plan_update,
)
from chrys.service.plugins.runtime import read_catalog
from chrys.service.plugins.state import load_state
from chrys.service.profiles.agents.schema import AgentProfile, MCPServerConfig, SubAgentRef
from tests.app.tui.screens._agent_config_support import _registry
from tests.app.tui.screens.test_agent_plugin_extensions import _install, _listing, _package, _tool_plugin

if TYPE_CHECKING:
    from pathlib import Path

    from chrys.foundation.models.plugins import ScopeKind


@pytest.mark.parametrize("scope", ["workdir", "user"])
def test_enable_checks_loaded_local_tools_only_for_profiles_using_them(tmp_path: Path, scope: ScopeKind) -> None:
    _package(tmp_path, "kit")
    config = get_platform().config_dir
    registry = _registry()
    code = registry.get("Code")
    code.extensions = ["local"]
    registry.save(code)
    context = ToolContext(extensions={"local": RuntimeExtensionDetails(tools=["tool_kit"])})
    listing = list_extension_mounts(config, tmp_path, scope, "Code", code.id, context=context)
    with pytest.raises(ToolNameConflict, match="tool_kit"):
        preview_extension_mount(config, tmp_path, listing, listing.rows[0])
    assert load_state(config).revision == listing.revision
    qa = list_extension_mounts(config, tmp_path, scope, "QA", registry.get("QA").id, context=context)
    preview_extension_mount(config, tmp_path, qa, qa.rows[0])


@pytest.mark.parametrize("progressive, tool", [(False, "lint_check"), (True, "mcp_srv_load_tool")])
async def test_restoring_default_checks_connected_mcp_tools_in_f2(
    tmp_path: Path, monkeypatch, progressive: bool, tool: str
) -> None:
    from chrys.app.tui.screens.agents.panels.plugin_extensions import _MountButton
    from tests.app.tui.screens._agent_config_support import _wait_for_selectors
    from tests.service.plugins._extensions import attach_conflicting_tools
    from tests.support.tui_app_harness import ShutdownOnlyEngine, await_engine_startup, make_chrys_app
    from tests.support.waiting import wait_for

    class Engine(ShutdownOnlyEngine):
        async def start(self, profile):
            pass

    monkeypatch.chdir(tmp_path)
    config = get_platform().config_dir
    registry = _registry()
    code = registry.get("Code")
    code.tools.mcp = [
        MCPServerConfig(name="srv", transport="stdio", command="python", use_progressive_disclosure=progressive)
    ]
    registry.save(code)
    attach_conflicting_tools(tmp_path, tool)
    listing = _listing(tmp_path)
    hide, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
    await hide.confirm(config)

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
        main = app.screen
        main.set_startup_agent_loading(False)
        main._state.runtime.profile_name = "Code"
        main._state.runtime.details_confirmed = True
        main._state.runtime.details.mcp_tools = {"srv": ["lint_check"]}
        main._state.runtime.details.mcp_catalog_keys = {"srv": mcp_catalog_key(vars(code.tools.mcp[0]), "")}
        main._open_agent_config_tab("plugins")
        await wait_for(lambda: app.screen is not main, pilot=pilot, timeout=10, description="F2")
        await _wait_for_selectors(app.screen, pilot, "_MountButton")
        button = next(b for b in app.screen.query(_MountButton) if b.listing.scope == "workdir")
        assert button.row.edit.unhide
        with pytest.raises(ToolNameConflict, match=f"Code · {tool}"):
            preview_extension_mount(config, tmp_path, button.listing, button.row)
        assert load_state(config).revision == button.listing.revision


def _connected_context(agent: AgentProfile, tool: str) -> ToolContext:
    server = agent.tools.mcp[0]
    return ToolContext(
        active_agent=agent,
        mcp_tools={server.name: [tool]},
        mcp_catalog_keys={server.name: mcp_catalog_key(vars(server), server.tool_name_prefix)},
    )


@pytest.mark.parametrize("field,value", [("timeout", "90"), ("prefix", "other")])
async def test_restore_after_saving_mcp_settings_in_same_editor(tmp_path: Path, field: str, value: str) -> None:
    from textual.widgets import Button, Input, TabbedContent

    from chrys.app.tui.screens.agents.panels.plugin_extensions import _MountButton
    from tests.app.tui.screens._agent_config_support import _wait_for_selectors, open_agent_config
    from tests.service.plugins._extensions import attach_conflicting_tools
    from tests.support.waiting import wait_for

    config = get_platform().config_dir
    registry = _registry()
    code = registry.get("Code")
    code.tools.mcp = [MCPServerConfig(name="srv", transport="stdio", command="python")]
    registry.save(code)
    attach_conflicting_tools(tmp_path, "echo")
    listing = _listing(tmp_path)
    hide, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
    await hide.confirm(config)
    context = _connected_context(code, "echo")
    async with open_agent_config(
        registry, current_profile="Code", plugin_context=context, initial_tab="mcp", workspace_cwd=str(tmp_path)
    ) as (screen, pilot):
        selector = f"#mcp-{field}-0"
        await _wait_for_selectors(screen, pilot, selector)
        screen.query_one(selector, Input).value = value
        save = screen.query_one("#ac-save", Button)
        await wait_for(lambda: not save.disabled, pilot=pilot, description="MCP edit ready")
        save.press()

        def saved() -> bool:
            server = registry.get("Code").tools.mcp[0]
            return server.request_timeout == 90 if field == "timeout" else server.tool_name_prefix == value

        await wait_for(saved, pilot=pilot, description="MCP edit saved")
        screen.query_one("#ac-tabs", TabbedContent).active = "plugins"
        await _wait_for_selectors(screen, pilot, "_MountButton")
        button = next(b for b in screen.query(_MountButton) if b.listing.scope == "workdir")
        assert button.row.edit.unhide
        if field == "timeout":
            with pytest.raises(ToolNameConflict, match="Code · echo"):
                preview_extension_mount(config, tmp_path, button.listing, button.row)
        else:
            preview_extension_mount(config, tmp_path, button.listing, button.row)
        assert load_state(config).revision == button.listing.revision


async def test_connected_mcp_tools_only_reserve_names_for_the_active_chat(tmp_path: Path) -> None:
    config = get_platform().config_dir
    registry = _registry()
    code, qa = registry.get("Code"), registry.get("QA")
    for agent in (code, qa):
        agent.tools.mcp = [MCPServerConfig(name="srv", transport="stdio", command="python")]
        registry.save(agent)
    _package(tmp_path, "kit")
    context = _connected_context(code, "tool_kit")
    defaults = list_extension_mounts(config, tmp_path, "user", "Code", code.id, context=context)
    with pytest.raises(ToolNameConflict, match="Code · tool_kit"):
        preview_extension_mount(config, tmp_path, defaults, defaults.rows[0])

    listing = list_extension_mounts(config, tmp_path, "workdir", "QA", qa.id, context=context)
    attach, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
    await attach.confirm(config)
    assert "chat:QA" in read_catalog(tmp_path).extensions

    # A disabled server's old catalog must not block the next change.
    saved = deepcopy(code)
    saved.tools.mcp[0].enabled = False
    registry.save(saved)
    listing = list_extension_mounts(config, tmp_path, "workdir", "Code", code.id, context=context)
    preview_extension_mount(config, tmp_path, listing, listing.rows[0])


async def test_global_attach_checks_other_extensions_retained_in_directory(tmp_path: Path) -> None:
    config = get_platform().config_dir
    _package(
        tmp_path, "kit", extra="  extension/variant: {path: tools.py, runtime: host, exports: {tools: [tool_kit]}}"
    )
    for name in ("Code", "QA"):
        listing = list_extension_mounts(
            config, tmp_path, "workdir", name, native_consumers()[f"chat:{name}"]["profile"]
        )
        row = next(r for r in listing.rows if r.component == "extension/tools")
        preview, _ = preview_extension_mount(config, tmp_path, listing, row)
        await preview.confirm(config)
    defaults = _listing(tmp_path, "user")
    variant = next(r for r in defaults.rows if r.component == "extension/variant")
    with pytest.raises(ToolNameConflict, match="Code · tool_kit") as exc:
        preview_extension_mount(config, tmp_path, defaults, variant)
    assert str(tmp_path.resolve()) in str(exc.value)
    assert load_state(config).revision == defaults.revision
    assert set(read_catalog(tmp_path).extensions) == {"chat:Code", "chat:QA"}
    same = next(r for r in defaults.rows if r.component == "extension/tools")
    preview_extension_mount(config, tmp_path, defaults, same)


@pytest.mark.parametrize("other_consumer", ["workflow:Code", "chat:Code"])
async def test_directory_fallback_checks_workflow_tools_per_consumer(tmp_path: Path, other_consumer: str) -> None:
    config = get_platform().config_dir
    _install(tmp_path, "user")
    _tool_plugin(tmp_path, "review", "local_check")
    _tool_plugin(tmp_path, "other", "lint_check")
    # The directory copy shadows Review's global workflow binding until Code detaches it.
    for plugin, scope, consumer in (
        ("acme/review", "user", "workflow:Code"),
        ("acme/review", "workdir", "chat:Code"),
        ("acme/other", "workdir", other_consumer),
    ):
        edit = BindingEdit(consumer=consumer, attach=("extensions=extension/checks",))
        plan = plan_configure(
            config, plugin, scope=scope, primary_cwd=tmp_path if scope == "workdir" else None, bindings=edit
        )
        apply_plan(config, plan, confirm_digest=plan.plan_digest)

    listing = _listing(tmp_path)
    row = next(r for r in listing.rows if r.plugin == "acme/review")
    assert row.checked and row.edit.detach
    if other_consumer == "workflow:Code":
        with pytest.raises(ToolNameConflict, match="workflow:Code · lint_check"):
            preview_extension_mount(config, tmp_path, listing, row)
        assert load_state(config).revision == listing.revision
        return

    preview, _ = preview_extension_mount(config, tmp_path, listing, row)
    await preview.confirm(config)
    chat = read_catalog(tmp_path).extensions["chat:Code"]
    workflow = read_catalog(tmp_path, workflow=True).extensions["workflow:Code"]
    assert [e.plugin_id for e in chat] == ["acme/other"]
    assert [e.plugin_id for e in workflow] == ["acme/review"]


def test_profile_save_checks_workflow_alias_without_merging_chat_tools(tmp_path: Path) -> None:
    config = get_platform().config_dir
    registry = _registry()
    agent = AgentProfile(name="Alpha", id="aabbcc009911", display_name="Alpha", description="Test", instructions="Test")
    agent.sub_agents.agents = [SubAgentRef(profile="QA", tool_name="ask_qa")]
    registry.save(agent)
    registry.register(agent)
    _tool_plugin(tmp_path, "local", "ask_qa2")
    for role in ("workflow", "chat"):
        edit = BindingEdit(consumer=f"{role}:Alpha", attach=("extensions=extension/checks",))
        plan = plan_configure(config, "acme/local", scope="workdir", primary_cwd=tmp_path, bindings=edit)
        apply_plan(config, plan, confirm_digest=plan.plan_digest)
        scopes = profile_extension_tools(tmp_path).scopes
        draft = deepcopy(agent)
        draft.sub_agents.agents[0].tool_name = "ask_qa2"
        conflicts = profile_tool_conflicts(scopes, registry, [draft], None)
        assert "workflow:Alpha · ask_qa2" in conflicts
        assert ("Alpha · ask_qa2" in conflicts) == (role == "chat")


@pytest.mark.parametrize("has_shortcut", [False, True])
async def test_global_disable_names_directory_agent_and_recovery(tmp_path: Path, has_shortcut: bool) -> None:
    config = get_platform().config_dir
    if has_shortcut:
        _package(tmp_path, "kit")
    else:
        _install(tmp_path, "user")
    for name, scope in (("Code", "user"), ("QA", "workdir")):
        listing = list_extension_mounts(config, tmp_path, scope, name, native_consumers()[f"chat:{name}"]["profile"])
        preview, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
        await preview.confirm(config)
    defaults = _listing(tmp_path, "user")
    row = defaults.rows[0]
    change, restored = preview_extension_mount(config, tmp_path, defaults, row)
    summary = PluginSummary().extension_change(change, row, "Code", restored).plain
    assert str(tmp_path.resolve()) in summary and "QA" in summary
    assert "Reauthorize" in summary
    assert ("enable the plugin globally" in summary) is not has_shortcut
    await change.confirm(config)
    assert "chat:QA" in read_catalog(tmp_path).blocked


async def test_hiding_last_global_mount_does_not_hide_new_mounts_for_another_agent(tmp_path: Path) -> None:
    config = get_platform().config_dir
    _install(tmp_path, "user", attach=True)
    listing = _listing(tmp_path)
    hide, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
    await hide.confirm(config)
    assert not load_state(config).activations[listing.key]["acme/review"].enabled
    _tool_plugin(tmp_path, "local", "lint_check")
    qa = native_consumers()["chat:QA"]["profile"]
    local = list_extension_mounts(config, tmp_path, "workdir", "QA", qa)
    row = next(r for r in local.rows if r.plugin == "acme/local")
    attach, _ = preview_extension_mount(config, tmp_path, local, row)
    await attach.confirm(config)
    defaults = list_extension_mounts(config, tmp_path, "user", "QA", qa)
    with pytest.raises(ToolNameConflict, match="QA · lint_check"):
        preview_extension_mount(config, tmp_path, defaults, defaults.rows[0])
    assert load_state(config).revision == defaults.revision


@pytest.mark.parametrize("explicit", [False, True])
async def test_missing_directory_input_can_be_disabled_without_changing_global(tmp_path: Path, explicit: bool) -> None:
    config = get_platform().config_dir
    _package(tmp_path, "kit", header="inputs:\n  rules: {type: path, kind: file}", extension="    inputs: [rules]")
    for scope in ("workdir", "user") if explicit else ("user", "workdir"):
        rules = tmp_path / f"{scope}.txt"
        rules.write_text("test", encoding="utf-8")
        plan = plan_configure(
            config,
            "acme/kit",
            scope=scope,
            primary_cwd=tmp_path if scope == "workdir" else None,
            bindings=BindingEdit(inputs={"rules": str(rules)}),
        )
        apply_plan(config, plan, confirm_digest=plan.plan_digest)
        if explicit or scope == "user":
            listing = _listing(tmp_path, scope)
            attach, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
            await attach.confirm(config)
    (tmp_path / "workdir.txt").unlink()
    listing = _listing(tmp_path)
    row = listing.rows[0]
    assert row.status == "corrupted" and row.action("Code") == "hide"
    cleanup, _ = preview_extension_mount(config, tmp_path, listing, row)
    await cleanup.confirm(config)
    assert "chat:Code" not in read_catalog(tmp_path).blocked
    assert _listing(tmp_path, "user").rows[0].checked
    assert _listing(tmp_path).rows[0].edit.unhide


async def _attach(cwd: Path, name: str, scope: ScopeKind, component: str = "extension/tools") -> None:
    config = get_platform().config_dir
    listing = list_extension_mounts(config, cwd, scope, name, native_consumers()[f"chat:{name}"]["profile"])
    row = next(r for r in listing.rows if r.plugin == "acme/kit" and r.component == component)
    preview, _ = preview_extension_mount(config, cwd, listing, row)
    await preview.confirm(config)


async def test_repeat_global_attach_warns_even_without_directory_grants(tmp_path: Path) -> None:
    _package(tmp_path, "kit")
    config = get_platform().config_dir
    await _attach(tmp_path, "Code", "user")
    await _attach(tmp_path, "Code", "workdir")  # Hide Code here.
    qa = native_consumers()["chat:QA"]["profile"]
    for repeat in (False, True):
        if repeat:
            await _attach(tmp_path, "QA", "user")  # Turn off before renewing the directory grant.
            assert "chat:QA" not in read_catalog(tmp_path).blocked
        listing = list_extension_mounts(config, tmp_path, "user", "QA", qa)
        row = listing.rows[0]
        preview, restored = preview_extension_mount(config, tmp_path, listing, row)
        body = PluginSummary().extension_change(preview, row, "QA", restored).plain
        assert body.count("QA will be blocked") == 1 and str(tmp_path.resolve()) in body
        await preview.confirm(config)
        assert "chat:QA" in read_catalog(tmp_path).blocked


@pytest.mark.parametrize("order", [("Code", "QA"), ("QA", "Code")])
async def test_global_enable_preserves_directory_grants_across_agents(tmp_path: Path, order: tuple[str, str]) -> None:
    _package(tmp_path, "kit")
    for name in order:
        await _attach(tmp_path, name, "workdir")
    before = read_catalog(tmp_path).extensions
    await _attach(tmp_path, "QA", "user")
    after = read_catalog(tmp_path)
    assert not after.blocked
    assert after.extensions == before
    assert set(after.extensions) == {"chat:Code", "chat:QA"}


async def test_global_enable_still_requires_review_when_one_agents_extensions_reorder(tmp_path: Path) -> None:
    _package(tmp_path, "kit", extra="  extension/variant: {path: tools.py, runtime: host, exports: {tools: [other]}}")
    await _attach(tmp_path, "Code", "workdir")
    await _attach(tmp_path, "Code", "workdir", "extension/variant")
    await _attach(tmp_path, "Code", "user", "extension/variant")
    assert "chat:Code" in read_catalog(tmp_path).blocked
    assert _listing(tmp_path).rows[0].status == "reconfirm"


@pytest.mark.parametrize("original_status", ["removed", "unsupported", "available"])
async def test_global_reinstall_checks_only_remaining_directory_components(
    tmp_path: Path, original_status: str
) -> None:
    config = get_platform().config_dir
    _package(tmp_path, "kit")
    await _attach(tmp_path, "Code", "workdir")
    uninstall = plan_uninstall(config, "acme/kit", scope="user")
    apply_plan(config, uninstall, confirm_digest=uninstall.plan_digest)

    # Reinstalling from the same path retains the directory record without marking removed components stale.
    package = tmp_path / "kit"
    original = "  extension/tools: {path: tools.py, runtime: host, exports: {tools: [tool_kit]}}\n"
    if original_status == "unsupported":
        original = original.replace("runtime: host", "runtime: host, requires_features: [future_api]")
    (package / "icode.plugin.yaml").write_text(
        "plugin_api: 1\nid: acme/kit\nversion: 2.0.0\ncomponents:\n"
        "  extension/new: {path: tools.py, runtime: host, exports: {tools: [tool_kit]}}\n"
        + (original if original_status != "removed" else ""),
        encoding="utf-8",
    )
    install, source = plan_install(config, str(package), scope="user", inactive=True)
    apply_plan(config, install, fetched_source=source, confirm_digest=install.plan_digest)
    other = tmp_path / "other"
    other.mkdir()
    if original_status == "available":
        with pytest.raises(ToolNameConflict, match="Code · tool_kit"):
            await _attach(other, "Code", "user", "extension/new")
        assert not read_catalog(other).extensions
        return

    defaults = _listing(other, "user")
    row = defaults.rows[0]
    preview, restored = preview_extension_mount(config, other, defaults, row)
    summary = PluginSummary().extension_change(preview, row, "Code", restored).plain
    assert "Choose Reauthorize" not in summary
    assert "Remove invalid bindings" in summary and "extension/tools" in summary and str(tmp_path.resolve()) in summary
    await preview.confirm(config)
    assert [e.component for e in read_catalog(other).extensions["chat:Code"]] == ["extension/new"]
    assert "chat:Code" in read_catalog(tmp_path).blocked
    await _attach(tmp_path, "Code", "workdir")  # Remove the obsolete entry and resume inheritance.
    assert [e.component for e in read_catalog(tmp_path).extensions["chat:Code"]] == ["extension/new"]


@pytest.mark.parametrize("inactive", [False, True])
async def test_reauthorize_reinstalled_plugin_with_multiple_directory_mounts(tmp_path: Path, inactive: bool) -> None:
    config = get_platform().config_dir
    _package(tmp_path, "kit")
    for name in ("Code", "QA"):
        await _attach(tmp_path, name, "workdir")
    uninstall = plan_uninstall(config, "acme/kit", scope="user")
    apply_plan(config, uninstall, confirm_digest=uninstall.plan_digest)

    package = tmp_path / "kit"
    manifest = package / "icode.plugin.yaml"
    manifest.write_text(
        manifest.read_text(encoding="utf-8").replace("extension/tools", "extension/new"), encoding="utf-8"
    )
    install, source = plan_install(config, str(package), scope="user", inactive=inactive)
    apply_plan(config, install, fetched_source=source, confirm_digest=install.plan_digest)
    defaults = _listing(tmp_path, "user")
    row = defaults.rows[0]
    change, restored = preview_extension_mount(config, tmp_path, defaults, row)
    summary = PluginSummary().extension_change(change, row, "Code", restored).plain
    assert "extension/tools" in summary and "reauthorize the plugin" in summary
    await change.confirm(config)

    listing = _listing(tmp_path)
    renewal = next(row for row in listing.rows if row.status == "reconfirm")
    preview, _ = preview_extension_mount(config, tmp_path, listing, renewal)
    assert load_state(config).revision == listing.revision
    await preview.confirm(config)
    assert {"chat:Code", "chat:QA"} <= read_catalog(tmp_path).blocked
    await _attach(tmp_path, "Code", "workdir")  # Remove only this agent's stale mount.
    assert read_catalog(tmp_path).blocked == {"chat:QA"}
    await _attach(tmp_path, "QA", "workdir")
    catalog = read_catalog(tmp_path)
    assert not catalog.blocked
    assert [e.component for e in catalog.extensions["chat:Code"]] == ["extension/new"]
    assert "chat:QA" not in catalog.extensions


@pytest.mark.parametrize("component", ["variant", "checks", "distinct"])
async def test_global_reenable_checks_retained_directory_tools(tmp_path: Path, component: str) -> None:
    config = get_platform().config_dir
    package = tmp_path / "kit"
    package.mkdir()
    manifest = "plugin_api: 1\nid: acme/kit\nversion: 1.0.0\ncomponents:\n"
    for ref, tool in (
        ("checks", "lint_check"),
        ("variant", "lint_check"),
        ("other", "format_docs"),
        ("distinct", "review"),
    ):
        manifest += f"  extension/{ref}: {{path: {ref}.py, runtime: host, exports: {{tools: [{tool}]}}}}\n"
        (package / f"{ref}.py").write_text("raise SystemExit", encoding="utf-8")
    (package / "icode.plugin.yaml").write_text(manifest, encoding="utf-8")
    install, source = plan_install(config, str(package), scope="user", inactive=True)
    apply_plan(config, install, fetched_source=source, confirm_digest=install.plan_digest)
    await _attach(tmp_path, "QA", "user", "extension/checks")
    await _attach(tmp_path, "Code", "workdir", "extension/checks")
    await _attach(tmp_path, "Code", "workdir", "extension/other")
    await _attach(tmp_path, "QA", "user", "extension/checks")  # Remove the last global mount.
    assert not load_state(config).activations["user"]["acme/kit"].enabled

    defaults = _listing(tmp_path, "user")
    row = next(r for r in defaults.rows if r.component == f"extension/{component}")
    if component == "variant":
        with pytest.raises(ToolNameConflict, match="Code · lint_check") as exc:
            preview_extension_mount(config, tmp_path, defaults, row)
        assert str(tmp_path.resolve()) in str(exc.value)
        assert load_state(config).revision == defaults.revision
        return
    change, _ = preview_extension_mount(config, tmp_path, defaults, row)
    await change.confirm(config)
    listing = _listing(tmp_path)
    renew, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
    await renew.confirm(config)
    entries = read_catalog(tmp_path).extensions["chat:Code"]
    assert sorted(e.component for e in entries) == sorted({"extension/checks", "extension/other", row.component})


@pytest.mark.parametrize("consumer", ["chat:Code", "workflow:Code"])
@pytest.mark.parametrize("other_consumer", ["chat:Code", "workflow:Code"])
async def test_reenable_checks_other_agents_retained_directory_tools(
    tmp_path: Path, consumer: str, other_consumer: str
) -> None:
    config = get_platform().config_dir
    for name in ("kit", "other"):
        _tool_plugin(tmp_path, name, "lint_check", scope="user")
    await _attach(tmp_path, "QA", "user", "extension/checks")
    edit = BindingEdit(consumer=consumer, attach=("extensions=extension/checks",))
    local = plan_configure(config, "acme/kit", scope="workdir", primary_cwd=tmp_path, bindings=edit)
    apply_plan(config, local, confirm_digest=local.plan_digest)
    await _attach(tmp_path, "QA", "user", "extension/checks")
    # While kit is off, Code is free to use a different plugin.
    edit = BindingEdit(consumer=other_consumer, attach=("extensions=extension/checks",))
    other = plan_configure(config, "acme/other", scope="user", bindings=edit)
    apply_plan(config, other, confirm_digest=other.plan_digest)
    if consumer == other_consumer:
        before = load_state(config).revision
        with pytest.raises(ToolNameConflict, match="Code · lint_check"):
            await _attach(tmp_path, "QA", "user", "extension/checks")
        assert load_state(config).revision == before
        return
    await _attach(tmp_path, "QA", "user", "extension/checks")
    await _attach(tmp_path, "QA", "workdir", "extension/checks")
    for target in (consumer, other_consumer):
        catalog = read_catalog(tmp_path, workflow=target == "workflow:Code")
        assert not catalog.blocked and len(catalog.extensions[target]) == 1


async def test_reenable_checks_session_here_and_rechecks_directory_agent_at_confirmation(tmp_path: Path) -> None:
    config = get_platform().config_dir
    registry = _registry()
    agent = AgentProfile(name="Alpha", id="aabbcc009911", display_name="Alpha", description="Test", instructions="Test")
    agent.sub_agents.agents = [SubAgentRef(profile="QA", tool_name="ask_qa")]
    agent.tools.mcp = [MCPServerConfig(name="srv", transport="stdio", command="python")]
    registry.save(agent)
    registry.register(agent)
    _tool_plugin(tmp_path, "kit", "lint_check", scope="user")
    await _attach(tmp_path, "QA", "user", "extension/checks")
    await _attach(tmp_path, "Alpha", "workdir", "extension/checks")
    await _attach(tmp_path, "QA", "user", "extension/checks")
    context = _connected_context(agent, "lint_check")
    defaults = list_extension_mounts(config, tmp_path, "user", "QA", registry.get("QA").id, context=context)
    with pytest.raises(ToolNameConflict, match="Alpha · lint_check"):
        preview_extension_mount(config, tmp_path, defaults, defaults.rows[0])

    # The connected server in another session does not apply to this directory.
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    defaults = list_extension_mounts(config, elsewhere, "user", "QA", registry.get("QA").id, context=context)
    preview, _ = preview_extension_mount(config, elsewhere, defaults, defaults.rows[0])
    agent.sub_agents.agents[0].tool_name = "lint_check"
    registry.save(agent)
    with pytest.raises(ToolNameConflict, match="Alpha · lint_check"):
        await preview.confirm(config)
    assert load_state(config).revision == defaults.revision


async def test_global_enable_checks_directory_bindings_awaiting_reauthorization(tmp_path: Path) -> None:
    config = get_platform().config_dir
    _package(tmp_path, "kit")
    _tool_plugin(tmp_path, "other", "tool_kit", scope="user")
    await _attach(tmp_path, "Code", "workdir")
    await _attach(tmp_path, "QA", "user")
    listing = _listing(tmp_path)
    assert listing.rows[0].status == "reconfirm"
    defaults = _listing(tmp_path, "user")
    other = next(row for row in defaults.rows if row.plugin == "acme/other")
    with pytest.raises(ToolNameConflict, match="Code · tool_kit") as exc:
        preview_extension_mount(config, tmp_path, defaults, other)
    assert str(tmp_path.resolve()) in str(exc.value)
    assert load_state(config).revision == defaults.revision
    renew, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
    await renew.confirm(config)
    assert set(read_catalog(tmp_path).extensions) == {"chat:Code", "chat:QA"}


@pytest.mark.parametrize("role", ["chat", "workflow"])
async def test_profile_save_checks_retained_aliases_awaiting_reauthorization(tmp_path: Path, role: str) -> None:
    config = get_platform().config_dir
    registry = _registry()
    agent = AgentProfile(name="Alpha", id="aabbcc009911", display_name="Alpha", description="Test", instructions="Test")
    agent.sub_agents.agents = [SubAgentRef(profile="QA", tool_name="ask_qa")]
    registry.save(agent)
    registry.register(agent)
    _package(tmp_path, "kit")
    edit = BindingEdit(consumer=f"{role}:Alpha", attach=("extensions=extension/tools",))
    attach = plan_configure(config, "acme/kit", scope="workdir", primary_cwd=tmp_path, bindings=edit)
    apply_plan(config, attach, confirm_digest=attach.plan_digest)
    await _attach(tmp_path, "QA", "user")
    assert f"{role}:Alpha" in read_catalog(tmp_path, workflow=role == "workflow").blocked
    draft = deepcopy(agent)
    draft.sub_agents.agents[0].tool_name = "tool_kit"
    conflicts = profile_tool_conflicts(profile_extension_tools(tmp_path).scopes, registry, [draft], None)
    assert conflicts == [("workflow:" if role == "workflow" else "") + "Alpha · tool_kit"]


@pytest.mark.parametrize("tool, uses_model", [("web_fetch", True), ("tool_kit", False)])
async def test_reauthorization_after_update_drops_last_directory_setting(
    tmp_path: Path, tool: str, uses_model: bool
) -> None:
    config = get_platform().config_dir
    registry = _registry()
    agent = AgentProfile(name="Alpha", id="aabbcc009911", display_name="Alpha", description="Test", instructions="Test")
    agent.tools.builtins = ["filesystem.read"]
    registry.save(agent)
    registry.register(agent)
    setting = "settings:\n  language: {type: string, default: en}"
    _package(tmp_path, "kit", header=setting)
    await _attach(tmp_path, "Alpha", "user")
    local = plan_configure(config, "acme/kit", scope="workdir", primary_cwd=tmp_path, set_values={"language": "fr"})
    apply_plan(config, local, confirm_digest=local.plan_digest)

    manifest = tmp_path / "kit" / "icode.plugin.yaml"
    updated = manifest.read_text(encoding="utf-8").replace(setting, "").replace("1.0.0", "2.0.0")
    updated = updated.replace("tool_kit", tool).replace(
        "    exports:", f"    uses_model: {str(uses_model).lower()}\n    exports:"
    )
    manifest.write_text(updated, encoding="utf-8")
    plan, source = plan_update(config, "acme/kit", scope="user")
    apply_plan(config, plan, fetched_source=source, confirm_digest=plan.plan_digest)

    context = ToolContext(Settings(web_fetch_mode="on"))
    draft = deepcopy(agent)
    draft.tools.builtins.append("web_fetch")
    conflicts = profile_tool_conflicts(profile_extension_tools(tmp_path).scopes, registry, [draft], context)
    assert conflicts == (["Alpha · web_fetch"] if tool == "web_fetch" else [])

    listing = list_extension_mounts(config, tmp_path, "workdir", "Alpha", agent.id, context=context)
    row = listing.rows[0]
    assert row.status == "reconfirm"
    preview, restored = preview_extension_mount(config, tmp_path, listing, row)
    body = PluginSummary().extension_change(preview, row, "Alpha", restored).plain
    assert tool in body
    assert ("can call the current model" in body) == uses_model
    assert load_state(config).revision == listing.revision
    await preview.confirm(config)
    assert "chat:Alpha" in read_catalog(tmp_path).extensions


async def test_waiting_directory_checks_inherited_tool_against_session_on_save(tmp_path: Path) -> None:
    config = get_platform().config_dir
    registry = _registry()
    agent = AgentProfile(name="Alpha", id="aabbcc009911", display_name="Alpha", description="Test", instructions="Test")
    agent.tools.builtins = ["filesystem.read"]
    registry.save(agent)
    registry.register(agent)
    _tool_plugin(tmp_path, "web", "web_fetch", scope="user")
    for name, scope in (("Code", "user"), ("Code", "workdir"), ("Alpha", "user")):
        listing = list_extension_mounts(config, tmp_path, scope, name, registry.get(name).id)
        change, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
        await change.confirm(config)
    assert "chat:Alpha" in read_catalog(tmp_path).blocked
    draft = deepcopy(agent)
    draft.tools.builtins.append("web_fetch")
    context = ToolContext(Settings(web_fetch_mode="on"))
    assert profile_tool_conflicts(profile_extension_tools(tmp_path).scopes, registry, [draft], context) == [
        "Alpha · web_fetch"
    ]


@pytest.mark.parametrize(
    ("scope", "source"), [("workdir", "local"), ("user", "local"), ("workdir", "inherited"), ("workdir", "both")]
)
async def test_missing_shared_file_explains_recovery(tmp_path: Path, scope: ScopeKind, source: str) -> None:
    from chrys.app.tui.screens.agents.panels.plugin_extensions import _MountButton
    from tests.app.tui.screens._agent_config_support import _wait_for_selectors, open_agent_config
    from tests.support.waiting import wait_for

    config = get_platform().config_dir
    _package(tmp_path, "kit", header="inputs:\n  rules: {type: path, kind: file}", extension="    inputs: [rules]")
    targets = {"local": (scope,), "inherited": ("user", "workdir"), "both": ("workdir", "user")}
    for target in targets[source]:
        rules = tmp_path / f"{target}.txt"
        rules.write_text("test", encoding="utf-8")
        plan = plan_configure(
            config,
            "acme/kit",
            scope=target,
            primary_cwd=tmp_path if target == "workdir" else None,
            bindings=BindingEdit(inputs={"rules": str(rules)}),
        )
        apply_plan(config, plan, confirm_digest=plan.plan_digest)
        if source != "inherited" or target == "user":
            for name in ("Code", "QA"):
                await _attach(tmp_path, name, target)
    (tmp_path / f"{scope}.txt").unlink()
    revision = load_state(config).revision
    async with open_agent_config(
        _registry(), current_profile="Code", initial_tab="plugins", workspace_cwd=str(tmp_path)
    ) as (screen, pilot):
        await _wait_for_selectors(screen, pilot, "_MountButton")
        button = next(b for b in screen.query(_MountButton) if b.listing.scope == scope)
        assert button.row.status == "corrupted"
        assert bool(button.row.edit.detach) == (source != "inherited")
        assert bool(button.row.edit.hide) == (source != "local")
        button.press()
        await wait_for(
            lambda: any("rules" in n.message for n in screen.app._notifications),
            pilot=pilot,
            timeout=8,
            description="missing input error",
        )
        message = next(n.message for n in screen.app._notifications if "rules" in n.message)
    assert load_state(config).revision == revision
    if source == "inherited":
        assert "--unset-input" in message and "plugin disable" not in message
        restore = plan_configure(
            config, "acme/kit", scope="workdir", primary_cwd=tmp_path, bindings=BindingEdit(unset=("rules",))
        )
        apply_plan(config, restore, confirm_digest=restore.plan_digest)
        assert set(read_catalog(tmp_path).extensions) == {"chat:Code", "chat:QA"}
        return
    assert f"plugin disable acme/kit --scope {scope}" in message
    disable = plan_disable(config, "acme/kit", scope=scope, primary_cwd=tmp_path if scope == "workdir" else None)
    apply_plan(config, disable, confirm_digest=disable.plan_digest)
    for name in ("Code", "QA"):
        listing = list_extension_mounts(config, tmp_path, scope, name, native_consumers()[f"chat:{name}"]["profile"])
        cleanup, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
        await cleanup.confirm(config)
    assert not read_catalog(tmp_path).blocked


@pytest.mark.parametrize("change", ["progressive", "prefix", "rename"])
def test_profile_save_checks_new_mcp_controls_without_reusing_old_catalog(change: str) -> None:
    registry = _registry()
    code = registry.get("Code")
    code.tools.mcp = [
        MCPServerConfig(
            name="srv",
            transport="stdio",
            command="python",
            use_progressive_disclosure=change == "prefix",
            tool_name_prefix="old",
        )
    ]
    context = _connected_context(code, "old_remote")
    draft = deepcopy(code)
    server = draft.tools.mcp[0]
    server.use_progressive_disclosure = True
    if change == "prefix":
        server.tool_name_prefix = "new"
    if change == "rename":
        server.name = "git"
        server.tool_name_prefix = ""
    tool = f"{server.tool_name_prefix or 'mcp_git'}_load_tool"
    scopes = [("", {"acme/kit": [("chat:Code", tool)]})]
    assert profile_tool_conflicts(scopes, registry, [draft], context) == [f"Code · {tool}"]
    server.tool_name_prefix = "safe"
    assert not profile_tool_conflicts(scopes, registry, [draft], context)
    remote = {"acme/kit": [("chat:Code", "old_remote")]}
    assert tool_conflicts(remote, context, agents=registry)
    staged = deepcopy(registry)
    staged.register(draft)
    assert not tool_conflicts(remote, context, agents=staged)
    server.tool_name_prefix = tool.removesuffix("_load_tool")
    server.enabled = False
    assert not profile_tool_conflicts(scopes, registry, [draft], context)
    server.enabled = True
    server.use_progressive_disclosure = False
    assert not profile_tool_conflicts(scopes, registry, [draft], context)


@pytest.mark.parametrize("local", ["extension", "mcp_only", "hook", "agent"])
async def test_global_change_warns_about_directory_mcp_consumers(tmp_path: Path, local: str) -> None:
    config = get_platform().config_dir
    package = tmp_path / "kit"
    package.mkdir()
    (package / "git.yaml").write_text(
        "name: git\ntransport: http\nurl: https://git.example.org/mcp\n", encoding="utf-8"
    )
    (package / "tools.py").write_text("raise SystemExit", encoding="utf-8")
    (package / "hi.md").write_text("Hello", encoding="utf-8")
    extra = ""
    if local == "agent":
        (package / "agent.yaml").write_text("name: Review\ninstructions: Review.", encoding="utf-8")
        extra = "  agent/review: {path: agent.yaml}\n"
    if local == "hook":
        (package / "format.yaml").write_text(
            "version: 1\nhooks:\n  - id: format\n    event: before_tool_call\n"
            "    run: {type: script, path: tools.py}\n    execution: {mode: blocking}\n",
            encoding="utf-8",
        )
        extra = "  hook/format: {path: format.yaml, entry: format, default_enabled: true}\n"
    (package / "icode.plugin.yaml").write_text(
        "plugin_api: 1\nid: acme/kit\nversion: 1.0.0\ncomponents:\n"
        "  shortcut/hello: {path: hi.md}\n"
        "  mcp/git: {path: git.yaml}\n"
        "  extension/other: {path: tools.py, runtime: host, exports: {}}\n"
        "  extension/tools: {path: tools.py, runtime: host, exports: {tools: [tool_kit]}}\n" + extra,
        encoding="utf-8",
    )
    install, source = plan_install(config, str(package), scope="user")
    apply_plan(config, install, fetched_source=source, confirm_digest=install.plan_digest)
    if local == "extension":
        await _attach(tmp_path, "Code", "workdir", "extension/other")
    edit = BindingEdit(consumer="QA", attach=("mcp=mcp/git",))
    plan = plan_configure(config, "acme/kit", scope="workdir", primary_cwd=tmp_path, bindings=edit)
    apply_plan(config, plan, confirm_digest=plan.plan_digest)
    listing = _listing(tmp_path, "user")
    row = next(r for r in listing.rows if r.component == "extension/tools")
    preview, restored = preview_extension_mount(config, tmp_path, listing, row)
    body = PluginSummary().extension_change(preview, row, "Code", restored).plain
    expected = {"hook": "All agents", "agent": "Code, QA, agent/review"}.get(local, "Code, QA")
    assert f"{expected} will be blocked" in body
    await preview.confirm(config)
    blocked = read_catalog(tmp_path).blocked
    assert {"chat:Code", "chat:QA"} <= blocked
    assert ("*" in blocked) == (local == "hook")
    assert ("chat:acme/kit:agent/review" in blocked) == (local == "agent")


async def test_detach_directory_extra_extension_keeps_existing_global_tool(tmp_path: Path) -> None:
    config = get_platform().config_dir
    _package(
        tmp_path, "kit", extra="  extension/other: {path: tools.py, runtime: host, exports: {tools: [extra_tool]}}"
    )
    await _attach(tmp_path, "Code", "user")
    await _attach(tmp_path, "Code", "workdir", "extension/other")
    listing = _listing(tmp_path)
    row = next(r for r in listing.rows if r.component == "extension/other")
    preview, restored = preview_extension_mount(config, tmp_path, listing, row)
    body = PluginSummary().extension_change(preview, row, "Code", restored).plain
    assert "Code will stop using acme/kit / other" in body and "extra_tool" in body
    assert "Runs Python" not in body and "from global version" not in body
    await preview.confirm(config)
    assert _listing(tmp_path).tools["acme/kit"] == [("chat:Code", "tool_kit")]


@pytest.mark.parametrize("change", ["same", "replaced", "offline"])
async def test_global_change_only_points_to_available_reauthorization(tmp_path: Path, change: str) -> None:
    config = get_platform().config_dir
    # Exercise Windows separators even on POSIX, where a backslash is a literal filename character.
    project = tmp_path / r"work\project"
    project.mkdir(parents=True)
    _package(tmp_path, "kit")
    await _attach(project, "Code", "workdir")
    if change == "replaced":
        await preview_command(config, tmp_path, ["uninstall", "acme/kit", "--scope", "user"]).confirm(config)
        other = tmp_path / "other"
        other.mkdir()
        _package(other, "kit")
    elif change == "offline":
        project.rename(tmp_path / "moved")
    qa = native_consumers()["chat:QA"]["profile"]
    listing = list_extension_mounts(config, tmp_path, "user", "QA", qa)
    row = listing.rows[0]
    preview, restored = preview_extension_mount(config, tmp_path, listing, row)
    body = PluginSummary().extension_change(preview, row, "QA", restored).plain
    assert str(project.resolve()) in body
    assert ("Choose Reauthorize" in body) == (change == "same")
    if change != "offline":
        await preview.confirm(config)
        status = _listing(project).rows[0].status
        assert status == ("reconfirm" if change == "same" else "source_changed")
        overview = preview_command(config, project, [], agent=("QA", qa))
        assert bool(overview["plugins"][0].get("reconfirm")) == (change == "same")


async def _check_hidden_renewal(tmp_path: Path, *, remains_active: bool) -> None:
    from chrys.service.plugins.errors import PlanError
    from chrys.service.plugins.plan import plan_enable
    from chrys.service.plugins.runtime import Selection

    config = get_platform().config_dir
    qa = native_consumers()["chat:QA"]["profile"]
    listing = list_extension_mounts(config, tmp_path, "workdir", "QA", qa)
    assert listing.rows[0].status == "reconfirm"
    if not remains_active:
        with pytest.raises(PlanError, match="no components"):
            plan_enable(config, "acme/kit", scope="workdir", primary_cwd=tmp_path, selected_roots=())
    renewal, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
    assert bool(renewal.operation.grants_to_issue) == remains_active
    await renewal.confirm(config)
    catalog = read_catalog(tmp_path)
    for name in ("QA", "Code"):
        catalog.admission(Selection(name, (), ()))
    assert _listing(tmp_path).rows[0].hidden and not catalog.extensions
    await _attach(tmp_path, "QA", "workdir", listing.rows[0].component)
    assert set(read_catalog(tmp_path).extensions) == {"chat:QA"}


@pytest.mark.parametrize("change", ["update", "rollback", "keep_shortcut", "remove_qa"])
async def test_renew_hidden_extension_after_global_revision(tmp_path: Path, change: str) -> None:
    from chrys.service.plugins.plan import plan_enable

    config = get_platform().config_dir
    pid = "acme/kit"
    package = tmp_path / "kit"
    _tool_plugin(tmp_path, "kit", "check", scope="user")
    await _attach(tmp_path, "Code", "user", "extension/checks")
    manifest = package / "icode.plugin.yaml"
    original = manifest.read_text(encoding="utf-8")
    (package / "hi.md").write_text("Hello", encoding="utf-8")
    with_shortcut = original + "  shortcut/hello: {path: hi.md}\n"
    manifest.write_text(with_shortcut, encoding="utf-8")
    await preview_command(config, tmp_path, ["update", pid, "--scope", "user"]).confirm(config)
    activate = plan_enable(config, pid, scope="user", selected_roots=("shortcut/hello",))
    apply_plan(config, activate, confirm_digest=activate.plan_digest)
    if change == "remove_qa":
        await _attach(tmp_path, "QA", "user", "extension/checks")
    await _attach(tmp_path, "Code", "workdir", "extension/checks")

    action = "rollback" if change == "rollback" else "update"
    if action == "update":
        text = with_shortcut if change == "keep_shortcut" else original
        manifest.write_text(text.replace("1.0.0", "2.0.0"), encoding="utf-8")
    await preview_command(config, tmp_path, [action, pid, "--scope", "user"]).confirm(config)
    if change == "remove_qa":
        # Removing the last visible mount retires the stale grant automatically.
        await _attach(tmp_path, "QA", "user", "extension/checks")
        assert _listing(tmp_path).rows[0].hidden
        await _attach(tmp_path, "QA", "workdir", "extension/checks")
        assert set(read_catalog(tmp_path).extensions) == {"chat:QA"}
    else:
        await _check_hidden_renewal(tmp_path, remains_active=change == "keep_shortcut")


async def test_only_the_hidden_agent_can_reset_while_globally_disabled(tmp_path: Path) -> None:
    from chrys.service.plugins.errors import PlanError
    from chrys.service.plugins.plan import plan_enable

    config = get_platform().config_dir
    _tool_plugin(tmp_path, "kit", "check", scope="user")
    with pytest.raises(PlanError, match="no components"):
        plan_enable(config, "acme/kit", scope="user")
    await _attach(tmp_path, "Code", "user", "extension/checks")
    await _attach(tmp_path, "QA", "user", "extension/checks")
    await _attach(tmp_path, "Code", "workdir", "extension/checks")
    await preview_command(config, tmp_path, ["disable", "acme/kit", "--scope", "user"]).confirm(config)
    qa = native_consumers()["chat:QA"]["profile"]
    blocked = list_extension_mounts(config, tmp_path, "workdir", "QA", qa)
    assert blocked.blockers and blocked.rows[0].status == "blocked" and not blocked.rows[0].reset
    assert _listing(tmp_path).rows[0].reset.unhide

    # Removing QA while disabled leaves just the hidden Code attachment on renewal.
    await _attach(tmp_path, "QA", "user", "extension/checks")
    await preview_command(config, tmp_path, ["enable", "acme/kit", "--scope", "user"]).confirm(config)
    await _check_hidden_renewal(tmp_path, remains_active=False)


@pytest.mark.parametrize("cancel", [True, False])
async def test_profile_save_waiting_for_lock_respects_escape(tmp_path: Path, monkeypatch, cancel: bool) -> None:
    import asyncio
    from contextlib import asynccontextmanager

    from textual import events
    from textual.widgets import Button, Input, OptionList, TabbedContent

    from chrys.service.profiles.agents import serializer
    from tests.app.tui.screens._agent_config_support import _wait_for_hydrated, open_agent_config
    from tests.support.waiting import wait_for

    registry = _registry()
    agent = AgentProfile(name="Alpha", id="aabbcc009911", display_name="Alpha", description="Test", instructions="Test")
    registry.register(agent)
    await asyncio.to_thread(registry.save, agent)
    path = registry.directory / "Alpha.yaml"
    before = path.read_bytes()
    lock = serializer.async_profile_directory_lock
    waiting, release, finished = asyncio.Event(), asyncio.Event(), asyncio.Event()

    @asynccontextmanager
    async def delayed_lock(directory):
        waiting.set()
        await release.wait()
        async with lock(directory):
            yield
        finished.set()

    monkeypatch.setattr(serializer, "async_profile_directory_lock", delayed_lock)
    async with open_agent_config(registry, current_profile="Alpha", workspace_cwd=str(tmp_path)) as (screen, pilot):
        screen.query_one("#bc-display-name", Input).value = "Beta"
        await pilot.pause()
        screen.query_one("#ac-tabs", TabbedContent).active = "plugins"
        await pilot.pause()
        sidebar = screen.query_one("#ac-list", OptionList)
        sidebar.highlighted = sidebar.get_option_index(screen._find_visible_draft_key("QA"))
        sidebar.focus()
        await pilot.press("enter")
        await _wait_for_hydrated(screen, pilot)
        screen.query_one("#ac-save", Button).press()
        try:
            await wait_for(waiting.is_set, description="save waiting for lock")
            if cancel:
                screen.app.post_message(events.Key("escape", None))
                await wait_for(lambda: screen.dismiss_requested, description="F2 dismissed")
        finally:
            release.set()
        await wait_for(finished.is_set, description="save released the profile lock")
        assert registry.get("Alpha").display_name == ("Alpha" if cancel else "Beta")
        assert (path.read_bytes() == before) == cancel
        if cancel:
            assert not list(screen.app._notifications)


@pytest.mark.parametrize("global_agent", ["Code", "QA"])
async def test_removing_blocked_override_explains_resumed_access(tmp_path: Path, global_agent: str) -> None:
    config = get_platform().config_dir
    _package(tmp_path, "kit")
    await _attach(tmp_path, "Code", "workdir")
    await _attach(tmp_path, global_agent, "user")
    manifest = tmp_path / "kit" / "icode.plugin.yaml"
    manifest.write_text(manifest.read_text(encoding="utf-8").replace("1.0.0", "2.0.0"), encoding="utf-8")
    await preview_command(config, tmp_path, ["update", "acme/kit", "--scope", "user"]).confirm(config)
    listing = _listing(tmp_path)
    row = listing.rows[0].reset_mount
    assert listing.rows[0].status == "reconfirm" and row
    preview, restored = preview_extension_mount(config, tmp_path, listing, row)
    summary = PluginSummary().extension_change(preview, row, "Code", restored).plain
    assert "tool_kit" in summary and "2.0.0" in summary
    assert ("Code will use" in summary) == (global_agent == "Code")
    assert ("Runs Python" in summary) == (global_agent == "Code")
    await preview.confirm(config)
    assert set(read_catalog(tmp_path).extensions) == {f"chat:{global_agent}"}


def _install_mcp_kit(tmp_path: Path, progressive: bool, tool: str, *, shortcut: bool = True) -> None:
    config = get_platform().config_dir
    package = tmp_path / "kit"
    package.mkdir()
    (package / "hi.md").write_text("Hello", encoding="utf-8")
    (package / "git.yaml").write_text(
        f"name: git\ntransport: http\nurl: https://git.example.org/mcp\nuse_progressive_disclosure: {str(progressive).lower()}\n",
        encoding="utf-8",
    )
    (package / "tools.py").write_text("raise SystemExit", encoding="utf-8")
    shortcut_yaml = "  shortcut/hello: {path: hi.md}\n" if shortcut else ""
    (package / "icode.plugin.yaml").write_text(
        "plugin_api: 1\nid: acme/kit\nversion: 1.0.0\n"
        "settings:\n  prefix: {type: string, default: mcp_git}\n"
        "bindings:\n  mcp/git:\n    tool_name_prefix: {setting: prefix}\n"
        f"components:\n{shortcut_yaml}"
        "  mcp/git: {path: git.yaml}\n"
        f"  extension/tools: {{path: tools.py, runtime: host, exports: {{tools: [{tool}]}}}}\n",
        encoding="utf-8",
    )
    install, source = plan_install(config, str(package), scope="user", inactive=not shortcut)
    apply_plan(config, install, fetched_source=source, confirm_digest=install.plan_digest)


def _mount_plugin_mcp(tmp_path: Path, progressive: bool, tool: str, scope: ScopeKind) -> None:
    config = get_platform().config_dir
    _install_mcp_kit(tmp_path, progressive, tool)
    _tool_plugin(tmp_path, "other", tool, scope="user")
    edit = BindingEdit(consumer="QA", attach=("extensions=extension/checks",))
    plan = plan_configure(config, "acme/other", scope="user", bindings=edit)
    apply_plan(config, plan, confirm_digest=plan.plan_digest)
    edit = BindingEdit(consumer="Code", attach=("mcp=mcp/git",))
    plan = plan_configure(
        config, "acme/kit", scope=scope, primary_cwd=tmp_path if scope == "workdir" else None, bindings=edit
    )
    apply_plan(config, plan, confirm_digest=plan.plan_digest)


@pytest.mark.parametrize(("progressive", "tool"), [(False, "lint_check"), (True, "mcp_git_load_tool")])
@pytest.mark.parametrize("scope", ["workdir", "user"])
async def test_connected_plugin_mcp_reserves_names_until_detached(
    tmp_path: Path, progressive: bool, tool: str, scope: ScopeKind
) -> None:
    config = get_platform().config_dir
    _mount_plugin_mcp(tmp_path, progressive, tool, "workdir")
    code = _registry().get("Code")
    assert not code.tools.mcp and read_catalog(tmp_path).servers["chat:Code"][0].name == "git"
    context = ToolContext(
        active_agent=code,
        mcp_tools={"git": ["lint_check"]},
        mcp_catalog_keys={"git": mcp_catalog_key(vars(read_catalog(tmp_path).servers["chat:Code"][0]), "mcp_git")},
    )
    listing = list_extension_mounts(config, tmp_path, scope, "Code", code.id, context=context)
    assert len(listing.rows) == 2
    for row in listing.rows:
        with pytest.raises(ToolNameConflict, match=tool):
            preview_extension_mount(config, tmp_path, listing, row)
    local = load_state(config).activations[_listing(tmp_path).key]["acme/kit"]
    edit = BindingEdit(detach=tuple(local.choices.mounts))
    plan = plan_configure(config, "acme/kit", scope="workdir", primary_cwd=tmp_path, bindings=edit)
    apply_plan(config, plan, confirm_digest=plan.plan_digest)
    listing = list_extension_mounts(config, tmp_path, scope, "Code", code.id, context=context)
    for row in listing.rows:
        preview_extension_mount(config, tmp_path, listing, row)


@pytest.mark.parametrize(
    ("server_scope", "scope"), [("user", "user"), ("user", "workdir"), ("workdir", "user"), ("workdir", "workdir")]
)
@pytest.mark.parametrize(
    ("progressive", "tool", "conflict"),
    [(True, "mcp_git_load_tool", True), (False, "mcp_git_load_tool", False), (True, "lint_check", False)],
)
def test_plugin_mcp_controls_before_connection(
    tmp_path: Path, server_scope: ScopeKind, scope: ScopeKind, progressive: bool, tool: str, conflict: bool
) -> None:
    config = get_platform().config_dir
    _mount_plugin_mcp(tmp_path, progressive, tool, server_scope)
    registry = _registry()
    qa = registry.get("QA")
    context = ToolContext(active_agent=qa)
    listing = list_extension_mounts(config, tmp_path, scope, "Code", registry.get("Code").id, context=context)
    assert len(listing.rows) == 2
    for row in listing.rows:
        if conflict:
            with pytest.raises(ToolNameConflict, match=tool):
                preview_extension_mount(config, tmp_path, listing, row)
        else:
            preview_extension_mount(config, tmp_path, listing, row)
    assert load_state(config).revision == listing.revision
    other = list_extension_mounts(config, tmp_path, scope, "QA", qa.id, context=context)
    assert not other.conflicts


def test_global_enable_checks_mcp_only_in_the_directory_that_mounts_it(tmp_path: Path) -> None:
    config = get_platform().config_dir
    _mount_plugin_mcp(tmp_path, True, "mcp_git_load_tool", "workdir")
    other = tmp_path / "other-project"
    other.mkdir()
    listing = _listing(other)
    preview_extension_mount(config, other, listing, listing.rows[0])
    defaults = _listing(other, "user")
    with pytest.raises(ToolNameConflict, match="mcp_git_load_tool") as exc:
        preview_extension_mount(config, other, defaults, defaults.rows[0])
    assert str(tmp_path.resolve()) in str(exc.value)


def test_plugin_mcp_conflict_is_visible_and_can_be_removed_offline(tmp_path: Path) -> None:
    config = get_platform().config_dir
    tool = "mcp_git_load_tool"
    _mount_plugin_mcp(tmp_path, True, tool, "user")
    edit = BindingEdit(consumer="Code", attach=("extensions=extension/checks",))
    plan = plan_configure(config, "acme/other", scope="user", bindings=edit)
    apply_plan(config, plan, confirm_digest=plan.plan_digest)
    listing = _listing(tmp_path)
    assert listing.conflicts == [f"Code · {tool}"]
    data = preview_command(config, tmp_path, [], agent=("Code", listing.profile_id))
    assert data["tool_conflicts"] == listing.conflicts
    assert all(plugin["agent_blocked"] for plugin in data["plugins"])
    preview_extension_mount(config, tmp_path, listing, next(row for row in listing.rows if row.checked))


@pytest.mark.parametrize("tool", ["mcp_git_load_tool", "unrelated"])
async def test_restore_global_mcp_checks_existing_extension_on_another_agent(tmp_path: Path, tool: str) -> None:
    config = get_platform().config_dir
    _mount_plugin_mcp(tmp_path, True, tool, "user")
    project = tmp_path / "project"
    project.mkdir()
    _tool_plugin(project, "kit", "local_tool")
    for plugin, name in [("acme/kit", "QA"), ("acme/other", "Code")]:
        edit = BindingEdit(consumer=name, attach=("extensions=extension/checks",))
        plan = plan_configure(config, plugin, scope="workdir", primary_cwd=project, bindings=edit)
        apply_plan(config, plan, confirm_digest=plan.plan_digest)
    assert not _listing(project).conflicts
    qa = list_extension_mounts(config, project, "workdir", "QA", native_consumers()["chat:QA"]["profile"])
    row = next(r for r in qa.rows if r.plugin == "acme/kit" and r.checked)
    if tool == "mcp_git_load_tool":
        with pytest.raises(ToolNameConflict, match="Code · mcp_git_load_tool"):
            preview_extension_mount(config, project, qa, row)
        assert load_state(config).revision == qa.revision
    else:
        preview, _ = preview_extension_mount(config, project, qa, row)
        await preview.confirm(config)
        assert read_catalog(project).servers["chat:Code"][0].name == "git"
        assert not _listing(project).conflicts


@pytest.mark.parametrize(("consumer", "server"), [("Code", "git"), ("Code", "other"), ("QA", "git")])
async def test_restore_global_mcp_server_name_per_consumer(tmp_path: Path, consumer: str, server: str) -> None:
    from chrys.service.mcp.adapter import enabled_mcp_configs

    config = get_platform().config_dir
    _install_mcp_kit(tmp_path, True, "unrelated")
    edit = BindingEdit(consumer="Code", attach=("mcp=mcp/git",))
    plan = plan_configure(config, "acme/kit", scope="user", bindings=edit)
    apply_plan(config, plan, confirm_digest=plan.plan_digest)
    project = tmp_path / "project"
    project.mkdir()
    _tool_plugin(project, "kit", "local_tool")
    await _attach(project, "QA", "workdir", "extension/checks")
    package = project / "second"
    package.mkdir()
    (package / "icode.plugin.yaml").write_text(
        "plugin_api: 1\nid: acme/second\nversion: 1.0.0\ncomponents:\n  mcp/other: {path: other.yaml}\n",
        encoding="utf-8",
    )
    (package / "other.yaml").write_text(
        f"name: {server}\ntransport: http\nurl: https://example.org/mcp\ntool_name_prefix: other\n",
        encoding="utf-8",
    )
    install, source = plan_install(config, str(package), scope="workdir", primary_cwd=project, inactive=True)
    apply_plan(config, install, fetched_source=source, confirm_digest=install.plan_digest)
    edit = BindingEdit(consumer=consumer, attach=("mcp=mcp/other",))
    plan = plan_configure(config, "acme/second", scope="workdir", primary_cwd=project, bindings=edit)
    apply_plan(config, plan, confirm_digest=plan.plan_digest)
    qa = list_extension_mounts(config, project, "workdir", "QA", native_consumers()["chat:QA"]["profile"])
    row = next(r for r in qa.rows if r.checked)
    if consumer == "Code" and server == "git":
        with pytest.raises(ToolNameConflict, match="Code · MCP · git"):
            preview_extension_mount(config, project, qa, row)
        assert load_state(config).revision == qa.revision
    else:
        preview, _ = preview_extension_mount(config, project, qa, row)
        await preview.confirm(config)
        servers = read_catalog(project).servers
        assert sum(len(enabled_mcp_configs(group)) for group in servers.values()) == 2


@pytest.mark.parametrize("progressive", [True, False])
def test_profile_checks_mcp_names_separately_from_tool_names(tmp_path: Path, progressive: bool) -> None:
    _mount_plugin_mcp(tmp_path, progressive, "git", "workdir")
    registry = _registry()
    draft = deepcopy(registry.get("Code"))
    scopes = profile_extension_tools(tmp_path).scopes
    draft.tools.mcp = [MCPServerConfig(name="git", transport="stdio", command="python", tool_name_prefix="other")]
    assert profile_tool_conflicts(scopes, registry, [draft], None) == ["Code · MCP · git"]
    draft.tools.mcp[0].enabled = False
    assert not profile_tool_conflicts(scopes, registry, [draft], None)
    listing = _listing(tmp_path)
    preview_extension_mount(get_platform().config_dir, tmp_path, listing, listing.rows[0])


def test_profile_checks_remote_tools_only_for_connected_plugin_consumer(tmp_path: Path) -> None:
    _mount_plugin_mcp(tmp_path, False, "unrelated", "workdir")
    registry = _registry()
    scopes = profile_extension_tools(tmp_path).scopes
    draft = deepcopy(registry.get("Code"))
    draft.sub_agents.agents = [SubAgentRef(profile="QA", tool_name="git_status")]
    for active in ("Code", "QA"):
        context = ToolContext(
            active_agent=registry.get(active),
            mcp_tools={"git": ["git_status"]},
            mcp_catalog_keys={"git": mcp_catalog_key(vars(read_catalog(tmp_path).servers["chat:Code"][0]), "mcp_git")},
        )
        expected = ["Code · git_status"] if active == "Code" else []
        assert profile_tool_conflicts(scopes, registry, [draft], context) == expected
    assert not profile_tool_conflicts(scopes, registry, [draft], None)


@pytest.mark.parametrize(
    ("progressive", "prefix", "upgrade"),
    [
        (True, "mcp_git", False),
        (False, "mcp_git", False),
        (True, "other", False),
        (True, "other", True),
        (False, "other", True),
    ],
)
async def test_global_reenable_checks_directory_mcp_before_reauthorization(
    tmp_path: Path, progressive: bool, prefix: str, upgrade: bool
) -> None:
    config = get_platform().config_dir
    _install_mcp_kit(tmp_path, progressive, "mcp_git_load_tool", shortcut=False)
    await _attach(tmp_path, "QA", "user")
    edit = BindingEdit(consumer="Code", attach=("mcp=mcp/git",))
    plan = plan_configure(
        config, "acme/kit", scope="workdir", primary_cwd=tmp_path, bindings=edit, set_values={"prefix": prefix}
    )
    apply_plan(config, plan, confirm_digest=plan.plan_digest)
    await _attach(tmp_path, "QA", "user")
    if upgrade:
        # The old directory override no longer applies. Renewal uses the new setting's default.
        path = tmp_path / "kit" / "icode.plugin.yaml"
        updated = path.read_text(encoding="utf-8").replace("1.0.0", "2.0.0")
        path.write_text(
            updated.replace("  prefix:", "  current:").replace("setting: prefix", "setting: current"), encoding="utf-8"
        )
        update, source = plan_update(config, "acme/kit", scope="user")
        apply_plan(config, update, fetched_source=source, confirm_digest=update.plan_digest)
    if progressive and (upgrade or prefix == "mcp_git"):
        with pytest.raises(ToolNameConflict, match="Code · mcp_git_load_tool"):
            await _attach(tmp_path, "Code", "user")
        assert not load_state(config).activations["user"]["acme/kit"].enabled
    else:
        await _attach(tmp_path, "Code", "user")
        await _attach(tmp_path, "Code", "workdir")
        assert not _listing(tmp_path).conflicts and not read_catalog(tmp_path).blocked


async def test_global_reenable_with_unset_directory_mcp_prefix(tmp_path: Path) -> None:
    config = get_platform().config_dir
    _install_mcp_kit(tmp_path, True, "mcp_git_load_tool", shortcut=False)
    await _attach(tmp_path, "QA", "user")
    edit = BindingEdit(consumer="Code", attach=("mcp=mcp/git",))
    plan = plan_configure(config, "acme/kit", scope="workdir", primary_cwd=tmp_path, bindings=edit)
    apply_plan(config, plan, confirm_digest=plan.plan_digest)
    await _attach(tmp_path, "QA", "user")
    path = tmp_path / "kit" / "icode.plugin.yaml"
    updated = path.read_text(encoding="utf-8").replace("1.0.0", "2.0.0")
    path.write_text(updated.replace(", default: mcp_git", ""), encoding="utf-8")
    update, source = plan_update(config, "acme/kit", scope="user")
    apply_plan(config, update, fetched_source=source, confirm_digest=update.plan_digest)

    # The server name is known, but the directory cannot renew until the prefix is configured.
    registry = _registry()
    code = registry.get("Code")
    code.tools.mcp = [MCPServerConfig(name="git", transport="stdio", command="python")]
    registry.save(code)
    with pytest.raises(ToolNameConflict, match="Code · MCP · git"):
        await _attach(tmp_path, "Code", "user")
    code.tools.mcp = []
    registry.save(code)
    await _attach(tmp_path, "Code", "user")
    assert "chat:Code" in read_catalog(tmp_path).blocked
    plan = plan_configure(config, "acme/kit", scope="user", set_values={"prefix": "other"})
    apply_plan(config, plan, confirm_digest=plan.plan_digest)
    await _attach(tmp_path, "Code", "workdir")
    assert read_catalog(tmp_path).servers["chat:Code"][0].tool_name_prefix == "other"


@pytest.mark.parametrize("source", ["local_extension", "profile_mcp"])
def test_profile_save_checks_plugin_mcp_without_extension_mounts(tmp_path: Path, source: str) -> None:
    config = get_platform().config_dir
    _install_mcp_kit(tmp_path, True, "unrelated")
    edit = BindingEdit(consumer="Code", attach=("mcp=mcp/git",))
    plan = plan_configure(config, "acme/kit", scope="workdir", primary_cwd=tmp_path, bindings=edit)
    apply_plan(config, plan, confirm_digest=plan.plan_digest)
    registry = _registry()
    draft = deepcopy(registry.get("Code"))
    context = ToolContext(extensions={"local": RuntimeExtensionDetails(tools=["mcp_git_load_tool"])})
    scopes = profile_extension_tools(tmp_path).scopes
    if source == "local_extension":
        draft.extensions = ["local"]
    else:
        draft.tools.mcp = [
            MCPServerConfig(
                name="second",
                transport="stdio",
                command="python",
                use_progressive_disclosure=True,
                tool_name_prefix="mcp_git",
            )
        ]
    assert "Code · mcp_git_load_tool" in profile_tool_conflicts(scopes, registry, [draft], context)
    if source == "local_extension":
        draft.extensions = []
    else:
        draft.tools.mcp[0].tool_name_prefix = "second"
    assert not profile_tool_conflicts(scopes, registry, [draft], context)


def test_stdio_catalog_follows_the_launch_command_without_reading_credentials() -> None:
    server = MCPServerConfig(name="git", transport="stdio", command="python", args=["git.py"])
    original = mcp_catalog_key(vars(server), "git")
    server.description = "Updated"
    server.env = {"TOKEN": "test"}
    assert mcp_catalog_key(vars(server), "git") == original
    server.args = ["other.py"]
    assert mcp_catalog_key(vars(server), "git") != original


@pytest.mark.parametrize("scope", ["workdir", "user"])
@pytest.mark.parametrize("change", ["prefix", "allowed_tools", "description", "url"])
def test_plugin_mcp_catalog_follows_the_connected_settings(tmp_path: Path, scope: ScopeKind, change: str) -> None:
    config = get_platform().config_dir
    _mount_plugin_mcp(tmp_path, False, "mcp_git_lint", "user")
    code = _registry().get("Code")
    context = ToolContext(
        active_agent=code,
        mcp_tools={"git": ["mcp_git_lint"]},
        mcp_catalog_keys={"git": mcp_catalog_key(vars(read_catalog(tmp_path).servers["chat:Code"][0]), "mcp_git")},
    )

    def preview() -> None:
        listing = list_extension_mounts(config, tmp_path, scope, "Code", code.id, context=context)
        preview_extension_mount(config, tmp_path, listing, next(r for r in listing.rows if r.plugin == "acme/other"))

    with pytest.raises(ToolNameConflict, match="mcp_git_lint"):
        preview()
    if change == "prefix":
        plan = plan_configure(config, "acme/kit", scope="user", set_values={"prefix": "updated"})
        apply_plan(config, plan, confirm_digest=plan.plan_digest)
    else:
        server = tmp_path / "kit" / "git.yaml"
        data = server.read_text(encoding="utf-8")
        if change == "url":
            data = data.replace("git.example.org", "other.example.org")
        else:
            data += "allowed_tools: []\n" if change == "allowed_tools" else "description: Updated\n"
        server.write_text(data, encoding="utf-8")
        update, source = plan_update(config, "acme/kit", scope="user")
        apply_plan(config, update, fetched_source=source, confirm_digest=update.plan_digest)
    draft = deepcopy(code)
    draft.sub_agents.agents = [SubAgentRef(profile="QA", tool_name="mcp_git_lint")]
    conflicts = profile_tool_conflicts(profile_extension_tools(tmp_path).scopes, _registry(), [draft], context)
    assert conflicts == (["Code · mcp_git_lint"] if change == "description" else [])
    if change == "description":
        with pytest.raises(ToolNameConflict, match="mcp_git_lint"):
            preview()
    else:
        preview()


def test_connected_native_mcp_follows_a_renamed_chat_by_id() -> None:
    registry = _registry()
    saved = AgentProfile(name="Beta", id="aabbcc009911", display_name="Beta", instructions="Test", description="Test")
    saved.tools.mcp = [MCPServerConfig(name="srv", transport="stdio", command="python")]
    registry.register(saved)
    active = deepcopy(saved)
    active.name = "Alpha"
    context = _connected_context(active, "lint_check")
    tools = {"acme/kit": [("chat:Beta", "lint_check"), ("workflow:Beta", "lint_check")]}
    assert tool_conflicts(tools, context, agents=registry) == {("chat:Beta", "lint_check")}
    active.id = "aabbcc009922"
    assert not tool_conflicts(tools, context, agents=registry)


def test_mcp_description_preserves_connected_tools_but_changing_connection_does_not() -> None:
    registry = _registry()
    code = registry.get("Code")
    code.tools.mcp = [MCPServerConfig(name="srv", transport="stdio", command="python")]
    context = _connected_context(deepcopy(code), "lint_check")
    code.tools.mcp[0].description = "New description"
    tools = {"acme/kit": [("chat:Code", "lint_check")]}
    assert tool_conflicts(tools, context, agents=registry) == {("chat:Code", "lint_check")}
    code.tools.mcp[0].env = {"PROJECT": "other"}
    assert not tool_conflicts(tools, context, agents=registry)
    code.tools.mcp[0].env.clear()
    code.tools.mcp[0].command = "other"
    assert not tool_conflicts(tools, context, agents=registry)


@pytest.mark.parametrize("tool", ["echo", "web_search"])
@pytest.mark.parametrize("conflict", [True, False])
async def test_reauthorization_checks_updated_plugin_agent_tools(tmp_path: Path, tool: str, conflict: bool) -> None:
    from chrys.service.plugins.runtime import check_profile_bindings, prepare_profiles

    config = get_platform().config_dir
    package = tmp_path / "kit"
    package.mkdir()
    manifest = package / "icode.plugin.yaml"
    manifest.write_text(
        "plugin_api: 1\nid: acme/kit\nversion: 1.0.0\ncomponents:\n"
        "  agent/review: {path: agent.yaml}\n"
        "  agent/helper: {path: agent.yaml, default_enabled: false}\n"
        "  model/local: {path: local.yaml, default_enabled: false}\n"
        f"  extension/checks: {{path: tools.py, runtime: host, exports: {{tools: [{tool}]}}}}\n"
        "bindings:\n  agent/review:\n    sub_agents: [{ref: agent/helper}]\n    model: {ref: model/local}\n",
        encoding="utf-8",
    )
    (package / "agent.yaml").write_text("name: Review\ninstructions: Review", encoding="utf-8")
    (package / "tools.py").write_text("raise SystemExit", encoding="utf-8")
    model = package / "local.yaml"
    model.write_text("name: Local\nprovider: mock\n", encoding="utf-8")
    install, source = plan_install(config, str(package), scope="user")
    apply_plan(config, install, fetched_source=source, confirm_digest=install.plan_digest)
    name = "acme/kit:agent/review"
    edit = BindingEdit(consumer=name, attach=("extensions=extension/checks",))
    attach = plan_configure(config, "acme/kit", scope="workdir", primary_cwd=tmp_path, bindings=edit)
    apply_plan(config, attach, confirm_digest=attach.plan_digest)

    def check_runtime() -> None:
        agent = read_catalog(tmp_path).agents[name]
        settings = Settings()
        _, admission, main, children, endpoints = prepare_profiles(str(tmp_path), agent, _registry(), None, settings)
        check_profile_bindings(str(tmp_path), settings, admission.selection, main, children, endpoints)

    check_runtime()
    text = manifest.read_text(encoding="utf-8").replace("1.0.0", "2.0.0")
    if tool == "echo":
        text = text.replace("agent/helper", "agent/echo" if conflict else "agent/other")
    else:
        hosted = "web_search" if conflict else "web_fetch"
        model.write_text(
            "name: Local\nprovider: mock\n" + f"""chat_options: '{{"tools":[{{"type":"{hosted}"}}]}}'\n""",
            encoding="utf-8",
        )
    manifest.write_text(text, encoding="utf-8")
    update, source = plan_update(config, "acme/kit", scope="user")
    apply_plan(config, update, fetched_source=source, confirm_digest=update.plan_digest)
    listing = _listing(tmp_path)
    row = listing.rows[0]
    assert row.status == "reconfirm"
    if conflict:
        with pytest.raises(ToolNameConflict, match=f"{name} · {tool}"):
            preview_extension_mount(config, tmp_path, listing, row)
        assert load_state(config).revision == listing.revision
    else:
        preview, _ = preview_extension_mount(config, tmp_path, listing, row)
        await preview.confirm(config)
        check_runtime()


@pytest.mark.parametrize("target", ["node", "inherited", "independent", "no_conflict"])
async def test_reauthorization_checks_workflow_model_overrides(tmp_path: Path, target: str) -> None:
    from tests.service.plugins.test_workflow_nodes import _install as install_workflow

    hosted = "web_fetch" if target == "no_conflict" else "web_search"
    model = "    model: {ref: model/local}\n"
    if target in ("inherited", "independent"):
        child = "    sub_agents: [{ref: agent/helper}]\n"
        model = child + "  agent/helper:\n" + model if target == "independent" else model + child
    config = install_workflow(
        tmp_path,
        """components:
  workflow/main: {path: main.py}
  agent/review: {path: review.yaml, default_enabled: false}
  agent/helper: {path: review.yaml, default_enabled: false}
  model/local: {path: local.yaml, default_enabled: false}
  extension/search: {path: tools.py, runtime: host, exports: {tools: [web_search]}}
bindings:
  workflow/main:
    agents: {Reviewer: {ref: agent/review}}
  agent/review:
"""
        + model,
        **{
            "main.py": "pass",
            "review.yaml": "name: Review\ninstructions: Review",
            "local.yaml": f"""name: Local\nprovider: mock\nchat_options: '{{"tools":[{{"type":"{hosted}"}}]}}'""",
            "tools.py": "raise SystemExit",
        },
    )
    listing = _listing(tmp_path)
    preview, _ = preview_extension_mount(config, tmp_path, listing, listing.rows[0])
    await preview.confirm(config)
    manifest = tmp_path / "package" / "icode.plugin.yaml"
    text = manifest.read_text(encoding="utf-8").replace("1.0.0", "2.0.0")
    if target == "inherited":
        text += "  agent/helper:\n"
    manifest.write_text(text + "    extensions: [{ref: extension/search}]\n", encoding="utf-8")
    update, source = plan_update(config, "acme/flow", scope="user")
    apply_plan(config, update, fetched_source=source, confirm_digest=update.plan_digest)
    listing = _listing(tmp_path)
    row = listing.rows[0]
    assert row.status == "reconfirm"
    if target == "independent":
        with pytest.raises(ToolNameConflict, match="agent/helper · web_search"):
            preview_extension_mount(config, tmp_path, listing, row)
        return
    preview, restored = preview_extension_mount(config, tmp_path, listing, row)
    summary = PluginSummary().extension_change(preview, row, "Code", restored).plain
    assert ("A workflow node using its default model" in summary) == (target != "no_conflict")
    if target != "no_conflict":
        assert "Reviewer" in preview.workflow_warnings and "web_search" in preview.workflow_warnings
    await preview.confirm(config)
    assert not read_catalog(tmp_path, workflow=True).blocked


@pytest.mark.parametrize("global_binding", [True, False])
async def test_stale_removal_discloses_new_opt_out(tmp_path: Path, global_binding: bool) -> None:
    from tests.app.tui.screens.test_agent_plugin_extensions import _update_kit

    config = get_platform().config_dir
    _package(tmp_path, "kit")
    await _attach(tmp_path, "Code", "workdir")
    _update_kit(tmp_path, replacement=True)
    await preview_command(config, tmp_path, ["rollback", "acme/kit", "--scope", "user"]).confirm(config)
    if global_binding:
        await _attach(tmp_path, "Code", "user")
    await preview_command(config, tmp_path, ["enable", "acme/kit", "--scope", "workdir"]).confirm(config)
    listing = _listing(tmp_path)
    row = listing.rows[0]
    assert row.status == "stale"
    preview, restored = preview_extension_mount(config, tmp_path, listing, row)
    summary = PluginSummary().extension_change(preview, row, "Code", restored).plain
    assert ("stay off here even if enabled globally" in summary) == global_binding
    await preview.confirm(config)
    assert _listing(tmp_path).rows[0].hidden == global_binding


@pytest.mark.parametrize("masked", [True, False])
async def test_clear_opt_out_explains_directory_plugin_mask(tmp_path: Path, masked: bool) -> None:
    config = get_platform().config_dir
    _package(tmp_path, "kit")
    await _attach(tmp_path, "Code", "user")
    await _attach(tmp_path, "Code", "workdir")
    if masked:
        await preview_command(config, tmp_path, ["disable", "acme/kit", "--scope", "workdir"]).confirm(config)
    await preview_command(config, tmp_path, ["disable", "acme/kit", "--scope", "user"]).confirm(config)
    listing = _listing(tmp_path)
    row = listing.rows[0].reset_mount
    assert row
    preview, restored = preview_extension_mount(config, tmp_path, listing, row)
    summary = PluginSummary().extension_change(preview, row, "Code", restored).plain
    assert ("plugin stays disabled in this directory" in summary) == masked
    assert ("will use the global setting" in summary) != masked
    await preview.confirm(config)
    await preview_command(config, tmp_path, ["enable", "acme/kit", "--scope", "user"]).confirm(config)
    assert ("chat:Code" in read_catalog(tmp_path).extensions) != masked


@pytest.mark.parametrize("tool", ["echo", "different"])
async def test_plugin_agent_inventory_respects_private_child_tool_names(tmp_path: Path, tool: str) -> None:
    config = get_platform().config_dir
    _package(
        tmp_path,
        "kit",
        extra=(
            "  agent/review: {path: agent.yaml}\n"
            "  agent/echo: {path: agent.yaml, default_enabled: false}\n"
            f"  extension/checks: {{path: tools.py, runtime: host, exports: {{tools: [{tool}]}}}}\n"
            "bindings:\n  agent/review:\n    sub_agents: [{ref: agent/echo}]"
        ),
    )
    target = read_catalog(tmp_path).agents["acme/kit:agent/review"]
    edit = BindingEdit(consumer=target.name, attach=("extensions=extension/checks",))
    plan = plan_configure(config, "acme/kit", scope="user", bindings=edit)
    apply_plan(config, plan, confirm_digest=plan.plan_digest)
    data = preview_command(config, tmp_path, ["list"], agent=(target.name, target.id))
    assert data.get("tool_conflicts", []) == ([f"{target.name} · echo"] if tool == "echo" else [])
    assert data["plugins"][0]["agent_blocked"] == (tool == "echo")

    project = tmp_path / "project"
    project.mkdir()
    _tool_plugin(project, "kit", "local_tool")
    await _attach(project, "Code", "workdir", "extension/checks")
    if tool == "echo":
        with pytest.raises(ToolNameConflict, match="acme/kit:agent/review · echo"):
            await _attach(project, "Code", "workdir", "extension/checks")
        assert not read_catalog(project).agents
    else:
        await _attach(project, "Code", "workdir", "extension/checks")
        assert target.name in read_catalog(project).agents


@pytest.mark.parametrize("initial", ["inherited", "local", "hidden"])
async def test_disable_here_preserves_only_existing_global_exceptions(tmp_path: Path, initial: str) -> None:
    _package(tmp_path, "kit")
    if initial == "hidden":
        await _attach(tmp_path, "Code", "user")
        await _attach(tmp_path, "Code", "workdir")
        await _attach(tmp_path, "Code", "user")
    await _attach(tmp_path, "Code", "user" if initial == "inherited" else "workdir")
    await _attach(tmp_path, "Code", "workdir")
    assert not read_catalog(tmp_path).extensions
    if initial == "inherited":
        await _attach(tmp_path, "Code", "user")
    await _attach(tmp_path, "Code", "user")
    assert "chat:Code" in read_catalog(None).extensions
    assert ("chat:Code" in read_catalog(tmp_path).extensions) == (initial == "local")


@pytest.mark.parametrize("provider", ["inherited", "configured", "disabled"])
async def test_restore_last_hidden_extension_uses_effective_provider(tmp_path: Path, provider: str) -> None:
    from tests.service.plugins.test_composition import _provider

    config = get_platform().config_dir
    pin = _provider(tmp_path)
    package = tmp_path / "kit"
    package.mkdir()
    (package / "tools.py").write_text("raise SystemExit", encoding="utf-8")
    (package / "icode.plugin.yaml").write_text(
        f"plugin_api: 1\nid: acme/kit\nversion: 1.0.0\nimports:\n  common: {pin}\n"
        "components:\n  extension/tools: {path: tools.py, runtime: host, exports: {}}\n"
        "bindings:\n  extension/tools:\n    resources:\n      rules: {import: common, ref: file/rules}\n",
        encoding="utf-8",
    )
    install, source = plan_install(config, str(package), scope="user", inactive=True)
    apply_plan(config, install, fetched_source=source, confirm_digest=install.plan_digest)
    local_provider = provider != "inherited"
    if provider == "disabled":
        change = plan_disable(config, "demo/common", scope="workdir", primary_cwd=tmp_path)
        apply_plan(config, change, confirm_digest=change.plan_digest)
    elif local_provider:
        change = plan_configure(
            config, "demo/common", scope="workdir", primary_cwd=tmp_path, set_values={"language": "zh"}
        )
        apply_plan(config, change, confirm_digest=change.plan_digest)
    listing = _listing(tmp_path, "user")
    row = next(r for r in listing.rows if r.plugin == "acme/kit")
    preview, restored = preview_extension_mount(config, tmp_path, listing, row)
    for body in (PluginSummary().extension_change(preview, row, "Code", restored), PluginSummary().preview(preview)):
        assert ("enable acme/kit --scope workdir" in body.plain) == local_provider
        if local_provider:
            assert f"Code will be blocked in {tmp_path.resolve()}" in body.plain and "demo/common" in body.plain
    await preview.confirm(config)
    assert ("chat:Code" in read_catalog(tmp_path).blocked) == local_provider
    if provider == "disabled":
        await preview_command(config, tmp_path, ["enable", "demo/common", "--scope", "workdir"]).confirm(config)
        assert not read_catalog(tmp_path).blocked
        return
    if local_provider:
        await preview_command(config, tmp_path, ["enable", "acme/kit", "--scope", "workdir"]).confirm(config)
    await _attach(tmp_path, "Code", "workdir")
    assert not read_catalog(tmp_path).extensions
    await _attach(tmp_path, "Code", "workdir")
    catalog = read_catalog(tmp_path)
    assert not catalog.blocked and "chat:Code" in catalog.extensions
    local = load_state(config).activations.get(_listing(tmp_path).key, {}).get("acme/kit")
    assert bool(local and local.enabled) == local_provider


@pytest.mark.parametrize("hook", [True, False])
async def test_restore_summary_includes_additional_global_hook_only_when_active(tmp_path: Path, hook: bool) -> None:
    from chrys.service.plugins.plan import plan_enable

    config = get_platform().config_dir
    package = tmp_path / "kit"
    package.mkdir()
    (package / "tools.py").write_text("raise SystemExit", encoding="utf-8")
    (package / "format.yaml").write_text(
        "version: 1\nhooks:\n  - id: format\n    event: before_tool_call\n"
        "    run: {type: script, path: tools.py}\n    execution: {mode: blocking}\n",
        encoding="utf-8",
    )
    (package / "icode.plugin.yaml").write_text(
        "plugin_api: 1\nid: acme/kit\nversion: 1.0.0\ncomponents:\n"
        "  hook/format: {path: format.yaml, entry: format, default_enabled: false}\n"
        "  extension/tools: {path: tools.py, runtime: host, exports: {}}\n",
        encoding="utf-8",
    )
    install, source = plan_install(config, str(package), scope="user", inactive=True)
    apply_plan(config, install, fetched_source=source, confirm_digest=install.plan_digest)
    await _attach(tmp_path, "Code", "user")
    await _attach(tmp_path, "Code", "workdir")
    if hook:
        enable = plan_enable(config, "acme/kit", scope="user", selected_roots=("hook/format",))
        apply_plan(config, enable, confirm_digest=enable.plan_digest)
    listing = _listing(tmp_path)
    row = listing.rows[0]
    preview, restored = preview_extension_mount(config, tmp_path, listing, row)
    text = PluginSummary().extension_change(preview, row, "Code", restored).plain
    assert ("hook/format" in text) == hook
    assert ("before_tool_call" in text) == hook
    await preview.confirm(config)
    assert bool(read_catalog(tmp_path).hooks) == hook


@pytest.mark.parametrize("private_search", [True, False])
def test_plugin_inventory_uses_private_model_instead_of_default_for_hosted_tools(
    tmp_path: Path, private_search: bool
) -> None:
    from chrys.service.plugins.plan import plan_enable
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from chrys.service.profiles.models.schema import ModelProfile
    from tests.service.plugins.test_bindings import _install as install_package

    options = '{"tools":[{"type":"web_search"}]}'
    model = "name: Local\nprovider: mock\n"
    if private_search:
        model += f"chat_options: '{options}'\n"
    config = install_package(
        tmp_path,
        """plugin_api: 1
id: acme/review-kit
version: 1.0.0
components:
  agent/reviewer: {path: reviewer.yaml}
  model/local: {path: local.yaml, default_enabled: false}
  extension/check: {path: check.py, runtime: host, exports: {tools: [web_search]}}
bindings:
  agent/reviewer:
    model: {ref: model/local}
    extensions: [{ref: extension/check}]
""",
        model=model,
    )
    enable = plan_enable(config, "acme/review-kit", scope="user")
    apply_plan(config, enable, confirm_digest=enable.plan_digest)
    target = read_catalog(tmp_path).agents["acme/review-kit:agent/reviewer"]
    models = ModelProfileRegistry()
    models.register(
        ModelProfile(id="default", name="Default", provider="mock", chat_options="" if private_search else options)
    )
    context = ToolContext(Settings(web_search_mode="off", web_fetch_mode="off", model_profile="default"), models)
    data = preview_command(config, tmp_path, ["list"], agent=(target.name, target.id), context=context)
    assert data["plugins"][0]["agent_blocked"] == private_search
    assert not models.managed
