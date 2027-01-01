# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Exercise the bundle lifecycle through the same loaders used to build chat profiles."""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any

import pytest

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


async def _assemble_computer_bundle(tmp_path: Path, session_id: str) -> tuple[Any, Any, Path]:
    package = Path(__file__).resolve().parents[3] / "plugins" / "computer-use" / "bundle"
    source = fetch_source(str(package))
    archive = tmp_path / "computer.icode-plugin.zip"
    if not archive.exists():
        pack_canonical_tree_to_zip(source.tree, archive)
    directory = get_platform().config_dir
    helper = tmp_path / "trusted helper.exe"
    if not helper.exists():
        helper.write_bytes(b"must never execute")
    if not read_catalog(tmp_path).extensions:
        plan, fetched = plan_install(directory, str(archive), scope="workdir", primary_cwd=tmp_path, inactive=True)
        apply_plan(directory, plan, fetched_source=fetched, confirm_digest=plan.plan_digest)
        edit = BindingEdit(consumer="Code", attach=("extensions=extension/computer",), inputs={"helper": str(helper)})
        change = plan_configure(directory, "icode/computer-use", scope="workdir", primary_cwd=tmp_path, bindings=edit)
        apply_plan(directory, change, confirm_digest=change.plan_digest)
    entries = read_catalog(tmp_path).extensions["chat:Code"]
    await prepare_extensions(entries, str(tmp_path))
    build = ToolBuild(
        ToolsConfig(),
        "Code",
        SessionEnvironment(str(tmp_path), get_platform()),
        Settings(),
        session_id=session_id,
        vision=True,
    )
    parts = await assemble_extensions(build, [], taken=[], managed=entries)
    (runtime,) = parts.runtimes
    assert runtime.declaration is not None
    adapter: Any = sys.modules[runtime.declaration.func.__module__]
    return parts, adapter, helper


@pytest.mark.parametrize(
    ("scenario", "expect_b_blocked"),
    [
        ("cancel_then_immediate_aclose", True),
        ("cancel_then_delayed_aclose", True),
        ("observe_then_aclose_fail", True),
        ("explicit_close_fail", False),
        ("observe_then_aclose_ok", False),
    ],
)
async def test_computer_bundle_host_scope_aclose_vs_explicit_close_takeover_gate(
    tmp_path: Path, scenario: str, expect_b_blocked: bool
) -> None:
    """Host ExtensionScope.aclose() swallows close errors into logs/handoff and MUST preserve TakeoverGate
    for an independent session B, while explicit computer_close already surfaced the error (no double-block).
    """
    import asyncio
    import importlib

    parts_a, adapter, _ = await _assemble_computer_bundle(tmp_path, f"s-a-{scenario}")
    parts_b, _, _ = await _assemble_computer_bundle(tmp_path, f"s-b-{scenario}")
    tools_a = {t.name: t for t in parts_a.tools}
    tools_b = {t.name: t for t in parts_b.tools}
    helper_mod: Any = importlib.import_module(adapter.__package__ + ".helper.driver")

    wire_log = tmp_path / f"wire_{scenario}.log"
    fail_shutdown = scenario != "observe_then_aclose_ok"
    script = tmp_path / f"helper_{scenario}.py"
    script.write_text(
        f"""
import json, sys, time
FAIL = {fail_shutdown!r}
TAG = sys.argv[1]
log = open({str(wire_log)!r}, "a", encoding="utf-8")
for raw in sys.stdin:
    req = json.loads(raw)
    rid, m = req["id"], req["method"]
    log.write(f"{{TAG}}:{{m}}\\n")
    log.flush()
    if m == "hello":
        st = {{"platform": "windows", "windows": []}}
        print(json.dumps({{"id": rid, "ok": True, "result": {{"protocol_version": 2, "capabilities": ["targeted_hid"], "state": st}}}}), flush=True)
    elif m == "observe":
        st = {{"platform": "windows", "target_window_id": "w:1", "active_window": {{"window_id": "w:1", "app_id": "app", "pid": 1, "title": "App", "process_name": "app.exe", "process_create_time": 1, "bounds": {{"x": 0, "y": 0, "width": 400, "height": 400}}, "is_active": True}}, "elements": [{{"ref": "e1", "role": "button", "name": "OK", "window_id": "w:1"}}]}}
        print(json.dumps({{"id": rid, "ok": True, "result": {{"state": st}}}}), flush=True)
    elif m == "act":
        time.sleep(2.0)
        st = {{"platform": "windows", "target_window_id": "w:1", "elements": []}}
        print(json.dumps({{"id": rid, "ok": True, "result": {{"state": st, "steps": [], "stop_reason": ""}}}}), flush=True)
    elif m == "app":
        st = {{"platform": "windows", "target_window_id": "w:1", "windows": []}}
        print(json.dumps({{"id": rid, "ok": True, "result": {{"state": st, "warning": ""}}}}), flush=True)
    elif m == "cancel":
        print(json.dumps({{"id": rid, "ok": True, "result": {{"cancelled": True}}}}), flush=True)
    elif m == "shutdown":
        if TAG == "A" and FAIL:
            time.sleep(0.18)
            print(json.dumps({{"id": rid, "ok": False, "error": {{"code": "unavailable", "message": "Failed to release held inputs: left_mouse"}}}}), flush=True)
            break
        print(json.dumps({{"id": rid, "ok": True, "result": {{"shutdown": True}}}}), flush=True)
        break
log.close()
""",
        encoding="utf-8",
    )

    cfg = adapter.ComputerConfig(lease_dir=str(tmp_path / f"lease-{scenario}"), session_idle_seconds=0.0)
    adapter.configure_driver_factory(
        lambda owner, c: helper_mod.HelperDriver(
            owner, c, helper_argv=[sys.executable, str(script), "A" if owner.key[0].startswith("s-a-") else "B"]
        ),
        cfg,
    )
    scope_a = parts_a.new_scope(list(parts_a.tools))
    scope_b = parts_b.new_scope(list(parts_b.tools))
    await scope_a.activate(InvocationOrigin("turn", f"s-a-{scenario}", "turn-a", None))
    await scope_b.activate(InvocationOrigin("turn", f"s-b-{scenario}", "turn-b", None))
    try:
        with current_extension_scope.set(scope_a):
            await tools_a["computer_observe"].invoke(arguments={"mode": "ui_tree"}, skip_parsing=True)
            if scenario.startswith("cancel_"):
                drag_task = asyncio.create_task(
                    tools_a["computer_act"].invoke(
                        arguments={"steps": [{"op": "drag", "x": 10, "y": 10, "to_x": 50, "to_y": 50}]},
                        skip_parsing=True,
                    )
                )
                for _ in range(100):
                    if wire_log.exists() and "A:act" in wire_log.read_text(encoding="utf-8"):
                        break
                    await asyncio.sleep(0.01)
                drag_task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await drag_task
                if scenario == "cancel_then_delayed_aclose":
                    await asyncio.sleep(0.35)
            elif scenario == "explicit_close_fail":
                close_res = await tools_a["computer_close"].invoke(arguments={}, skip_parsing=True)
                assert "left_mouse" in str(close_res)
        await scope_a.aclose()

        with current_extension_scope.set(scope_b):
            first_b = await tools_b["computer_app"].invoke(
                arguments={"action": "open", "app_id": "notepad"}, skip_parsing=True
            )
            if expect_b_blocked:
                assert "No new operation was sent" in str(first_b)
                assert "left_mouse" not in str(first_b)
                assert "B:hello" not in wire_log.read_text(encoding="utf-8")
                # Retry succeeds after one-shot notice is consumed.
                second_b = await tools_b["computer_app"].invoke(
                    arguments={"action": "open", "app_id": "notepad"}, skip_parsing=True
                )
                assert "No new operation was sent" not in str(second_b)
                assert "B:app" in wire_log.read_text(encoding="utf-8")
            else:
                assert "No new operation was sent" not in str(first_b)
                assert "B:app" in wire_log.read_text(encoding="utf-8")
    finally:
        await scope_b.aclose()
        adapter.reset_runtime_for_testing()


async def test_computer_bundle_workflow_fresh_restart_preserves_human_takeover(tmp_path: Path) -> None:
    """Automatic workflow FRESH retry (scope.restart() reusing invocation_id) MUST keep human_takeover
    latched; only a fresh invocation_id may resume desktop input.
    """
    parts, adapter, _ = await _assemble_computer_bundle(tmp_path, "s-wf-fresh")
    tools = {t.name: t for t in parts.tools}

    class _TakeoverDriver:
        is_open = False
        clipboard_writes = 0

        @property
        def is_connected(self) -> bool:
            return self.is_open

        async def start(self, *, on_disconnect: Any) -> None:
            self.is_open = True

        async def act(self, *_a: Any, **_kw: Any) -> Any:
            return adapter.p.ActionOutcome(
                state=adapter.p.DesktopState(),
                steps=(adapter.p.StepReport(1, "click", "stopped", error_code="human_takeover"),),
                stop_reason="human_takeover",
            )

        async def clipboard(self, *, action: str, text: str = "") -> Any:
            if action == "write":
                self.clipboard_writes += 1
            return adapter.p.ClipboardOutcome(action=action, text=text)

        def peek_state(self) -> Any:
            return adapter.p.DesktopState()

        def peek_shutdown(self) -> Any:
            return adapter.p.ShutdownReport("confirmed")

        async def release_held_inputs(self) -> None: ...
        async def close(self) -> None:
            self.is_open = False

        def finalize_exit(self) -> None: ...
        def terminate_sync(self) -> None:
            self.is_open = False

    drv = _TakeoverDriver()
    adapter.configure_driver_factory(
        lambda *_: drv, adapter.ComputerConfig(lease_dir=str(tmp_path / "lease-wf"), session_idle_seconds=0.0)
    )
    scope = parts.new_scope(list(parts.tools))
    origin_a1 = InvocationOrigin("workflow_node", "s-wf-fresh", "wf-inv-1", None, attempt=1)
    origin_a2 = InvocationOrigin("workflow_node", "s-wf-fresh", "wf-inv-1", None, attempt=2)
    origin_new = InvocationOrigin("workflow_node", "s-wf-fresh", "wf-inv-2", None, attempt=1)
    try:
        await scope.activate(origin_a1)
        with current_invocation_origin.set(origin_a1), current_extension_scope.set(scope):
            act_res = await tools["computer_act"].invoke(
                arguments={"steps": [{"op": "wait", "timeout_ms": 100}]}, skip_parsing=True
            )
            assert "human_takeover" in str(act_res)
            blocked_before = await tools["computer_clipboard"].invoke(
                arguments={"action": "write", "text": "nope"}, skip_parsing=True
            )
            assert "human_takeover" in str(blocked_before) and drv.clipboard_writes == 0

        # Workflow FRESH retry calls scope.restart() and keeps invocation_id="wf-inv-1".
        await scope.restart()
        await scope.activate(origin_a2)
        with current_invocation_origin.set(origin_a2), current_extension_scope.set(scope):
            blocked_after = await tools["computer_clipboard"].invoke(
                arguments={"action": "write", "text": "still-nope"}, skip_parsing=True
            )
            assert "human_takeover" in str(blocked_after) and drv.clipboard_writes == 0

        # A brand-new invocation_id may resume.
        scope2 = parts.new_scope(list(parts.tools))
        await scope2.activate(origin_new)
        try:
            with current_invocation_origin.set(origin_new), current_extension_scope.set(scope2):
                ok = await tools["computer_clipboard"].invoke(
                    arguments={"action": "write", "text": "allowed"}, skip_parsing=True
                )
                assert "action=write" in str(ok) and drv.clipboard_writes == 1
        finally:
            await scope2.aclose()
    finally:
        await scope.aclose()
        adapter.reset_runtime_for_testing()
