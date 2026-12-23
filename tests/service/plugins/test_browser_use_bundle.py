# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Exercise the Browser Use v0.3 bundle lifecycle through the host plugin loaders."""

from __future__ import annotations

import json
from pathlib import Path

from chrys.foundation.config.settings import Settings
from chrys.foundation.models.invocations import InvocationOrigin, current_invocation_origin
from chrys.foundation.models.session_env import SessionEnvironment
from chrys.foundation.platform import get_platform
from chrys.foundation.tool_approval import declares_requires_approval
from chrys.foundation.tool_call_context import get_tool_context
from chrys.service.extension_runtime import current_extension_scope
from chrys.service.plugins.bindings import BindingEdit
from chrys.service.plugins.managed_extensions import prepare_extensions
from chrys.service.plugins.plan import apply_plan, plan_configure, plan_disable, plan_install
from chrys.service.plugins.resolver import verify_managed_admission
from chrys.service.plugins.runtime import read_catalog
from chrys.service.plugins.sources import fetch_source
from chrys.service.plugins.tree import pack_canonical_tree_to_zip
from chrys.service.profiles.agents.schema import ToolsConfig
from chrys.service.tools.packs import ToolBuild, assemble_extensions


async def test_browser_bundle_round_trip(tmp_path: Path) -> None:
    package = Path(__file__).resolve().parents[3] / "plugins" / "browser-use" / "bundle"
    source = fetch_source(str(package))
    archive = tmp_path / "browser.icode-plugin.zip"
    digest = pack_canonical_tree_to_zip(source.tree, archive)
    assert pack_canonical_tree_to_zip(source.tree, tmp_path / "again.zip") == digest
    directory = get_platform().config_dir
    plan, fetched = plan_install(directory, str(archive), scope="workdir", primary_cwd=tmp_path, inactive=True)
    apply_plan(directory, plan, fetched_source=fetched, confirm_digest=plan.plan_digest)
    assert not read_catalog(tmp_path).extensions

    helper = tmp_path / "trusted-helper.exe"
    helper.write_bytes(b"must never execute")
    edit = BindingEdit(consumer="Code", attach=("extensions=extension/browser",), inputs={"helper": str(helper)})
    change = plan_configure(directory, "icode/browser-use", scope="workdir", primary_cwd=tmp_path, bindings=edit)
    apply_plan(directory, change, confirm_digest=change.plan_digest)
    catalog = read_catalog(tmp_path)
    assert set(catalog.extensions) == {"chat:Code"}
    assert not read_catalog(tmp_path.parent).extensions
    entries = catalog.extensions["chat:Code"]
    (item,) = entries
    await prepare_extensions(entries, str(tmp_path))
    build = ToolBuild(
        ToolsConfig(),
        "Code",
        SessionEnvironment(str(tmp_path), get_platform()),
        Settings(),
        session_id="s1",
        vision=True,
    )
    parts = await assemble_extensions(build, [], taken=[], managed=entries)
    assert verify_managed_admission(
        directory, str(tmp_path), skill_pins=None, shortcut_pin=None, extensions=parts.details
    )
    tools = {tool.name: tool for tool in parts.tools}
    assert set(tools) == {"browser_open", "browser_query", "browser_run", "browser_close"}
    assert {name for name, tool in tools.items() if declares_requires_approval(tool)} == {
        "browser_open",
        "browser_run",
    }
    assert all(get_tool_context(tool) == {"plugin_binding": item.binding} for tool in tools.values())
    scope = parts.new_scope(list(parts.tools))
    origin = InvocationOrigin("turn", "s1", "turn-1", None)
    await scope.activate(origin)
    try:
        origin_token = current_invocation_origin.set(origin)
        try:
            with current_extension_scope.set(scope):
                context = parts.contexts[0].turn_context("check")
                assert context.settings == {"inline_screenshots": False}
                assert context.binding_id == item.binding
                assert context.inputs["helper"] == str(helper.resolve())
                closed = json.loads(await tools["browser_close"].invoke(arguments={}, skip_parsing=True))
                assert closed == {"closed": True, "quota_active": 0}
        finally:
            current_invocation_origin.reset(origin_token)
    finally:
        await scope.aclose()
    disable = plan_disable(directory, "icode/browser-use", scope="workdir", primary_cwd=tmp_path)
    apply_plan(directory, disable, confirm_digest=disable.plan_digest)
    assert not read_catalog(tmp_path).extensions
