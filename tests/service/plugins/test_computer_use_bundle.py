# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Exercise the bundle lifecycle through the same loaders used to build chat profiles."""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any

import pytest

from chrys.foundation.config.settings import Settings
from chrys.foundation.models.invocations import InvocationOrigin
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


@pytest.mark.parametrize("explicit_close", [False, True])
async def test_computer_bundle_round_trip(tmp_path: Path, explicit_close: bool) -> None:
    package = Path(__file__).resolve().parents[3] / "plugins" / "computer-use" / "bundle"
    source = fetch_source(str(package))
    archive = tmp_path / "computer.icode-plugin.zip"
    digest = pack_canonical_tree_to_zip(source.tree, archive)
    assert pack_canonical_tree_to_zip(source.tree, tmp_path / "again.zip") == digest
    directory = get_platform().config_dir
    plan, fetched = plan_install(directory, str(archive), scope="workdir", primary_cwd=tmp_path, inactive=True)
    apply_plan(directory, plan, fetched_source=fetched, confirm_digest=plan.plan_digest)
    assert not read_catalog(tmp_path).extensions

    helper = tmp_path / "trusted helper.exe"
    helper.write_bytes(b"must never execute")
    edit = BindingEdit(consumer="Code", attach=("extensions=extension/computer",), inputs={"helper": str(helper)})
    change = plan_configure(directory, "icode/computer-use", scope="workdir", primary_cwd=tmp_path, bindings=edit)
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
    assert len(tools) == 7
    assert {name for name, tool in tools.items() if declares_requires_approval(tool)} == {
        "computer_act",
        "computer_app",
        "computer_clipboard",
    }
    assert all(get_tool_context(tool) == {"plugin_binding": item.binding} for tool in tools.values())
    (runtime,) = parts.runtimes
    assert runtime.declaration is not None
    adapter: Any = sys.modules[runtime.declaration.func.__module__]
    lease_module: Any = sys.modules[adapter.__package__ + ".lease"]
    lease_dir = tmp_path / "lease"
    another = lease_module.DesktopLease(lease_dir)

    class Driver:
        is_open = False
        close_calls = 0
        starts = 0

        @property
        def is_connected(self) -> bool:
            return self.is_open

        async def start(self, *, on_disconnect: Any) -> None:
            self.starts += 1
            self.is_open = True

        async def list_apps(self) -> Any:
            return adapter.p.AppListOutcome(adapter.p.DesktopState())

        def peek_state(self) -> Any:
            return adapter.p.DesktopState()

        def peek_shutdown(self) -> Any:
            return adapter.p.ShutdownReport("confirmed" if self.close_calls else "unknown")

        async def close(self) -> None:
            self.is_open = False
            self.close_calls += 1

        def finalize_exit(self) -> None: ...

        def terminate_sync(self) -> None:
            self.is_open = False

    driver = Driver()
    adapter.configure_driver_factory(lambda *_: driver, adapter.ComputerConfig(lease_dir=str(lease_dir)))
    scope = parts.new_scope(list(parts.tools))
    await scope.activate(InvocationOrigin("turn", "s1", "turn-1", None))
    try:
        with current_extension_scope.set(scope):
            context = parts.contexts[0].turn_context("check")
            assert context.settings == {"inline_screenshots": False}
            assert context.binding_id == item.binding
            assert context.inputs["helper"] == str(helper.resolve())
            assert (
                await tools["computer_close"].invoke(arguments={}, skip_parsing=True)
                == "No running desktop helper to close."
            )
            for turn in ("turn-1", "turn-2"):
                await scope.activate(InvocationOrigin("turn", "s1", turn, None))
                await tools["computer_list_apps"].invoke(arguments={}, skip_parsing=True)
                assert driver.is_open and driver.starts == 1
            with pytest.raises(adapter.p.ComputerError) as busy:
                another.acquire("other")
            assert busy.value.code == "lease_busy"
            if explicit_close:
                await tools["computer_close"].invoke(arguments={}, skip_parsing=True)
                assert driver.close_calls == 1
    finally:
        await scope.aclose()
    try:
        assert driver.close_calls == 1 and not driver.is_open
        another.acquire("other")
    finally:
        another.release()
        adapter.reset_runtime_for_testing()
    disable = plan_disable(directory, "icode/computer-use", scope="workdir", primary_cwd=tmp_path)
    apply_plan(directory, disable, confirm_digest=disable.plan_digest)
    assert not read_catalog(tmp_path).extensions
