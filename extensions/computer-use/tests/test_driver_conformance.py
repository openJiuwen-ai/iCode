# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""``ComputerDriver`` behavioral contract that BOTH ``FakeDriver`` and real compiled ``HelperDriver`` must pass."""

from __future__ import annotations

import asyncio
import os
import signal
import subprocess
import sys
import threading
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any, cast

import pytest
from fake_driver import FakeDriver

from icode_computer_use.helper import HelperDriver, discover_helper, pid_alive
from icode_computer_use.helper.process import windows_hidden_kwargs, windows_system_exe
from icode_computer_use.policy import ComputerConfig, Owner
from icode_computer_use.protocol import ComputerDriver, ComputerError, NormalizedStep, ObserveRequest, WaitRequest

_RUN_REAL_HELPER = os.environ.get("ICODE_CUA_RUN_REAL_HELPER", "").strip().lower() in {"1", "true", "yes"}
_CONFIGURED_HELPER = os.environ.get("ICODE_CUA_HELPER", "").strip()
_HELPER_BIN = discover_helper(_CONFIGURED_HELPER) if _RUN_REAL_HELPER else None


def _require_real_helper() -> Path:
    if not _RUN_REAL_HELPER:
        pytest.skip("Set ICODE_CUA_RUN_REAL_HELPER=1 with built native helper to run real-helper conformance")
    if _HELPER_BIN is None:
        pytest.fail(
            "ICODE_CUA_RUN_REAL_HELPER=1 was set, but discover_helper(ICODE_CUA_HELPER) returned None "
            "(refusing false-positive skip)."
        )
    if _CONFIGURED_HELPER:
        assert _HELPER_BIN.resolve() == Path(_CONFIGURED_HELPER).expanduser().resolve()
    return _HELPER_BIN


@dataclass(frozen=True)
class DriverHarness:
    make: Callable[[], ComputerDriver]
    kill: Callable[[Any], None]


def _kill_real_helper(driver: HelperDriver) -> None:
    pid = driver.pid
    assert pid is not None
    if sys.platform == "win32":
        subprocess.run(
            [windows_system_exe("System32", "taskkill.exe"), "/F", "/T", "/PID", str(pid)],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=5,
            check=False,
            **windows_hidden_kwargs(),
        )
    else:
        posix_os = cast(Any, os)
        posix_os.killpg(posix_os.getpgid(pid), signal.SIGKILL)


def _harnesses() -> dict[str, DriverHarness]:
    out: dict[str, DriverHarness] = {
        "fake": DriverHarness(make=FakeDriver, kill=lambda d: d.trigger_disconnect()),
    }
    if _RUN_REAL_HELPER:
        helper_bin = _require_real_helper()
        owner = Owner(("conformance", "session", ""), "session", 0.0)
        cfg = ComputerConfig(helper_path=str(helper_bin), session_idle_seconds=0.0)
        out["helper"] = DriverHarness(
            make=lambda: HelperDriver(owner, cfg),
            kill=_kill_real_helper,
        )
    return out


@pytest.fixture(params=["fake", "helper"] if _RUN_REAL_HELPER else ["fake"])
def harness(request: pytest.FixtureRequest) -> DriverHarness:
    return _harnesses()[str(request.param)]


async def test_start_list_observe_close_and_terminate(harness: DriverHarness, tmp_path: Path) -> None:
    driver = harness.make()
    await driver.start(on_disconnect=lambda: None)
    assert driver.is_open
    try:
        if isinstance(driver, HelperDriver):
            from desktop_fixture import desktop_fixture

            async with desktop_fixture(tmp_path) as (title, _):
                apps = await driver.list_apps()
                (target,) = [w for w in apps.windows if w.title == title]
                obs = await driver.observe(
                    ObserveRequest(mode="ui_tree", window_id=target.window_id, max_depth=3, max_elements=30)
                )
                assert obs.state.target_window_id == target.window_id
                assert obs.state.elements
        else:
            apps = await driver.list_apps()
            obs = await driver.observe(ObserveRequest(mode="ui_tree", max_depth=3, max_elements=30))
        assert apps.state.platform
        assert obs.state.display.width >= 0
        await driver.release_held_inputs()
    finally:
        await driver.close()
    assert not driver.is_open
    driver.terminate_sync()
    driver.terminate_sync()


async def test_terminate_sync_is_safe_before_start(harness: DriverHarness) -> None:
    driver = harness.make()
    driver.terminate_sync()
    assert not driver.is_open


async def test_unexpected_death_is_pushed_once_on_event_loop_thread(harness: DriverHarness) -> None:
    pushes: list[int] = []
    driver = harness.make()
    await driver.start(on_disconnect=lambda: pushes.append(threading.get_ident()))
    harness.kill(driver)
    for _ in range(150):
        if pushes:
            break
        await asyncio.sleep(0.02)
    assert pushes == [threading.get_ident()]
    assert not driver.is_open
    driver.terminate_sync()


async def test_step_failure_preserves_earlier_progress(harness: DriverHarness) -> None:
    driver = harness.make()
    await driver.start()
    out = await driver.act(
        [
            NormalizedStep("wait", timeout_ms=50),
            NormalizedStep("click", ref="e999999"),
        ]
    )
    assert out.steps[0].status == "ok"
    assert out.steps[-1].status == "error"
    assert out.steps[-1].error_code == "stale_ref"
    assert out.stop_reason == "step_failed"
    await driver.close()


def _settled(task: asyncio.Task[Any]) -> None:
    if not task.cancelled():
        task.exception()


async def test_close_makes_an_inflight_operation_finish_promptly(harness: DriverHarness) -> None:
    driver = harness.make()
    await driver.start()
    op = asyncio.create_task(driver.act([NormalizedStep("wait", timeout_ms=10000)]))
    await asyncio.sleep(0.05)
    await asyncio.wait_for(driver.close(), 5)
    done, _ = await asyncio.wait({op}, timeout=2)
    assert op in done, "an operation must never outlive close()"
    _settled(op)


async def test_close_concurrent_with_start_settles_both(harness: DriverHarness) -> None:
    driver = harness.make()
    starting = asyncio.create_task(driver.start())
    await asyncio.sleep(0)
    await asyncio.wait_for(driver.close(), 5)
    done, _ = await asyncio.wait({starting}, timeout=5)
    assert starting in done
    _settled(starting)
    driver.terminate_sync()
    assert not driver.is_open


async def test_real_helper_strict_observe_and_wait_timeout_warning() -> None:
    helper_bin = _require_real_helper()
    owner = Owner(("strict-check", "session", ""), "session", 0.0)
    cfg = ComputerConfig(helper_path=str(helper_bin), session_idle_seconds=0.0)
    drv = HelperDriver(owner, cfg)
    await drv.start()
    try:
        with pytest.raises(ComputerError) as exc:
            await drv.observe(ObserveRequest(mode="ui_tree", window_id="w:deadbeef"))
        assert exc.value.code == "not_found"

        wait_out = await drv.wait(WaitRequest(until="window", app_id="nonexistent_cua_app_xyz", timeout_ms=150))
        assert "timed out" in wait_out.warning.lower()
    finally:
        await drv.close()


async def test_real_helper_leaves_zero_orphan_processes_on_close_and_kill() -> None:
    helper_bin = _require_real_helper()
    owner = Owner(("orphan-check", "session", ""), "session", 0.0)
    cfg = ComputerConfig(helper_path=str(helper_bin), session_idle_seconds=0.0)

    drv = HelperDriver(owner, cfg)
    await drv.start()
    pid = drv.pid
    assert pid is not None and pid_alive(pid)
    await drv.close()
    assert not drv.is_open
    assert not pid_alive(pid), f"Helper process {pid} survived close()"

    drv2 = HelperDriver(owner, cfg)
    await drv2.start()
    pid2 = drv2.pid
    assert pid2 is not None and pid_alive(pid2)
    drv2.terminate_sync()
    assert not drv2.is_open
    assert not pid_alive(pid2), f"Helper process {pid2} survived terminate_sync()"


async def test_real_helper_rejects_wrong_live_value_before_invoke(tmp_path: Path) -> None:
    import json

    from desktop_fixture import desktop_fixture

    from icode_computer_use.protocol import Guard

    cfg = ComputerConfig(helper_path=str(_require_real_helper()), block_system_input=True)
    drv = HelperDriver(Owner(("guard", "session", ""), "session", 0.0), cfg)
    await drv.start()
    try:
        async with desktop_fixture(tmp_path, "orders") as (title, path):
            (target,) = [w for w in (await drv.list_apps()).windows if w.title == title]
            state = (await drv.observe(ObserveRequest(mode="ui_tree", window_id=target.window_id))).state
            (button,) = [e for e in state.elements if e.name == "Submit Order"]
            (edit,) = [e for e in state.elements if e.role == "edit"]
            step = NormalizedStep(
                "click", ref=button.ref, expected_name=button.name, guards=(Guard(edit.ref, value="not in form"),)
            )
            result = await drv.act([step])
            assert result.steps[0].error_code == "blocked"
            assert not json.loads(path.read_text(encoding="utf-8"))["submissions"]
    finally:
        await drv.close()


@pytest.mark.parametrize("scenario", ["normal", "replace", "modal", "prefix", "single"])
async def test_real_helper_checkpoint_verifies_continuation_identity(tmp_path: Path, scenario: str) -> None:
    import json

    from desktop_fixture import desktop_fixture

    from icode_computer_use.protocol import validate_steps
    from icode_computer_use.stages import prepare_actions
    from icode_computer_use.verification import verify_outcome

    cfg = ComputerConfig(
        helper_path=str(_require_real_helper()),
        block_system_input=True,
        semantic_continuation=True,
        guarded_actions=frozenset({"submit order"}),
    )
    driver = HelperDriver(Owner(("checkpoint", "session", ""), "session", 0.0), cfg)
    await driver.start()
    try:
        async with desktop_fixture(tmp_path, "normal" if scenario in {"prefix", "single"} else scenario) as (
            title,
            path,
        ):
            (target,) = [w for w in (await driver.list_apps()).windows if w.title == title]
            state = (await driver.observe(ObserveRequest(mode="ui_tree", window_id=target.window_id))).state
            (button,) = [e for e in state.elements if e.name == "Increment Counter"]
            (edit,) = [e for e in state.elements if e.role == "edit"]
            (box,) = [e for e in state.elements if e.role == "checkbox"]
            steps = validate_steps(
                [
                    {"op": "click", "ref": button.ref},
                    {"op": "set_checked", "ref": box.ref, "checked": True},
                    {"op": "type", "ref": edit.ref, "text": "after checkpoint", "clear": True},
                ],
                view_id=state.view_id,
            )
            plan = prepare_actions(
                steps[:1] if scenario == "single" else steps,
                state,
                cfg,
                [],
                [{"role": "text", "new_text": "Counter=1"}]
                if scenario == "single"
                else [{"role": "checkbox", "checked": True}, {"role": "edit", "value": "after checkpoint"}],
                "Counter=" if scenario == "prefix" else "Counter=1",
            )
            result = verify_outcome(plan.checks, state, await driver.act(plan.steps, track_refs=plan.track_refs))
            oracle = json.loads(path.read_text(encoding="utf-8"))
            assert oracle["clicks"] == 1 and not oracle["submissions"]
            if scenario == "single":
                assert result.batch_complete and result.checks == ("verified",), result.steps
                assert oracle["changes"] == oracle["toggles"] == 0
                assert result.steps[-1].detail.startswith("checkpoint_verified;")
            elif scenario == "normal":
                assert result.checks == ("verified", "verified"), (result.steps, result.warning)
                assert result.steps[1].detail.startswith("checkpoint_verified;new=0;wakes=")
                assert oracle["toggles"] == 1 and oracle["changes"] == 1
                # Resume with just the remaining field while checking both original objects.
                state = result.state
                (new_edit,) = [e for e in state.elements if e.role == "edit"]
                (new_box,) = [e for e in state.elements if e.role == "checkbox"]
                recovery = prepare_actions(
                    validate_steps(
                        [{"op": "set_checked", "ref": new_box.ref, "checked": False}], view_id=state.view_id
                    ),
                    state,
                    cfg,
                    [],
                    [
                        {"role": "edit", "ref": new_edit.ref, "value": "after checkpoint"},
                        {"role": "checkbox", "ref": new_box.ref, "checked": False},
                    ],
                    "",
                )
                resumed = await driver.act(recovery.steps, track_refs=recovery.track_refs)
                assert verify_outcome(recovery.checks, state, resumed).checks == ("verified", "verified")
                final = json.loads(path.read_text(encoding="utf-8"))
                assert final["changes"] == 1 and final["toggles"] == 2 and final["clicks"] == 1
            else:
                assert not result.batch_complete
                assert oracle["toggles"] == oracle["changes"] == 0
                if scenario == "prefix":
                    assert result.steps[-1].error_code == "blocked"
                elif scenario == "replace":
                    assert oracle["replaced"] and result.steps[-1].error_code == "stale_ref", result.steps
                else:
                    assert result.stop_reason == "dialog_opened"
    finally:
        await driver.close()


@pytest.mark.parametrize("scenario", ["dynamic", "ambiguous"])
async def test_real_helper_delayed_creation_and_verified_identity(tmp_path: Path, scenario: str) -> None:
    from desktop_fixture import desktop_fixture

    from icode_computer_use.protocol import validate_steps
    from icode_computer_use.stages import prepare_actions
    from icode_computer_use.verification import verify_outcome

    cfg = ComputerConfig(
        helper_path=str(_require_real_helper()),
        block_system_input=True,
        semantic_continuation=True,
        local_refresh=True,
        incremental=True,
    )
    driver = HelperDriver(Owner(("new-field", "session", ""), "session", 0.0), cfg)
    await driver.start()
    try:
        async with desktop_fixture(tmp_path, scenario) as (title, _):
            (target,) = [w for w in (await driver.list_apps()).windows if w.title == title]
            state = (await driver.observe(ObserveRequest(mode="ui_tree", window_id=target.window_id))).state
            (button,) = [e for e in state.elements if e.name == "Increment Counter"]
            assert all(e.role != "edit" for e in state.elements)
            steps = validate_steps(
                [
                    {"op": "click", "ref": button.ref},
                    {"op": "type", "new_role": "edit", "text": "fresh", "clear": True},
                ],
                view_id=state.view_id,
            )
            plan = prepare_actions(steps, state, cfg, [], [{"role": "edit", "value": "fresh"}], "Counter=1")
            result = verify_outcome(plan.checks, state, await driver.act(plan.steps, track_refs=plan.track_refs))
            if scenario == "ambiguous":
                assert len(result.steps) == 2 and result.steps[1].status != "ok", result.steps
                edits = [e.value for e in result.state.elements if e.role == "edit"]
                assert edits == ["", ""]
                return
            assert result.checks == ("verified",), (result.steps, result.warning)
            assert result.steps[1].detail.startswith("checkpoint_verified;new=1;wakes=")
            assert any(
                e.role == "edit" and e.source_ref == steps[-1].ref and e.ref != e.source_ref
                for e in result.state.elements
            )
    finally:
        await driver.close()
