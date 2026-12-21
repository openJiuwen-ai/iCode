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
                    assert result.steps[-1].error_code == "timeout"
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


@pytest.mark.parametrize("scenario", ["nested", "wide", "siblings"])
async def test_real_helper_sampling_evidence(tmp_path: Path, scenario: str) -> None:
    from desktop_fixture import desktop_fixture
    from icode_computer_use.protocol import validate_steps
    from icode_computer_use.verification import verify_outcome

    cfg = ComputerConfig(helper_path=str(_require_real_helper()), block_system_input=True, semantic_continuation=True)
    driver = HelperDriver(Owner(("sampling", "session", ""), "session", 0.0), cfg)
    await driver.start()
    try:
        async with desktop_fixture(tmp_path, scenario) as (title, _):
            (target,) = [w for w in (await driver.list_apps()).windows if w.title == title]

            async def observe(depth: int):
                return (
                    await driver.observe(
                        ObserveRequest(mode="ui_tree", window_id=target.window_id, max_depth=depth, max_elements=300)
                    )
                ).state

            state = await observe(1 if scenario == "nested" else 14)
            if scenario == "siblings":
                assert state.truncated_elements and len(state.elements) <= 256
                return
            if scenario == "nested":
                # A same-window refresh must not silently broaden a partial sample.
                waited = await driver.act(validate_steps([{"op": "wait_text", "text": "Ready for automation"}]))
                assert waited.batch_complete and waited.state.truncated_elements
                full = await observe(2)
                assert any(e.name == "Submitted 123" for e in full.elements) and not full.truncated_elements
                assert all(e.name != "Submitted 123" for e in state.elements)
                assert state.truncated_elements
                return
            (edit,) = [e for e in state.elements if e.role == "edit"]
            assert state.elements.index(edit) >= 150 and not state.truncated_elements
            steps = validate_steps(
                [
                    {"op": "wait_text", "text": "Ready for automation"},
                    {"op": "type", "ref": edit.ref, "clear": True, "text": "temporary"},
                ],
                view_id=state.view_id,
            )
            result = await driver.act(steps)
            assert result.batch_complete, result.steps
            assert len(result.state.elements) > 150 and not result.state.truncated_elements
            (current,) = [e for e in result.state.elements if e.role == "edit"]
            assert current.value == "temporary"
            clear = validate_steps(
                [{"op": "type", "ref": current.ref, "text": "", "clear": True}], view_id=result.state.view_id
            )
            cleared = await driver.act(clear)
            assert verify_outcome([{"role": "edit", "value": ""}], result.state, cleared).checks == ("verified",), (
                cleared.steps
            )
    finally:
        await driver.close()


async def test_real_helper_rejects_keyboard_focus_change_within_the_same_window(tmp_path: Path) -> None:
    import json

    from desktop_fixture import await_quiet_desktop, desktop_fixture
    from testbed import focus_control

    helper = _require_real_helper()
    assert await await_quiet_desktop(), "Interactive desktop is busy or unavailable."
    config = ComputerConfig(helper_path=str(helper), block_system_input=True, allowed_apps=frozenset({"python"}))
    driver = HelperDriver(Owner(("keyboard-focus", "session", ""), "session", 0.0), config)
    await driver.start()
    try:
        async with desktop_fixture(tmp_path) as (title, path):
            oracle = json.loads(path.read_text(encoding="utf-8"))
            (window,) = [w for w in (await driver.list_apps()).windows if w.title == title and w.pid == oracle["pid"]]
            await driver.app(action="focus", window_id=window.window_id)

            async def capture() -> None:
                shot = await driver.observe(ObserveRequest("screenshot", window_id=window.window_id))
                assert shot.screenshot and shot.state.frame
                assert shot.state.active_window and shot.state.active_window.window_id == window.window_id

            typing = NormalizedStep("type", text="test", window_id=window.window_id)
            edit = await asyncio.to_thread(focus_control, oracle["hwnd"], "edit")
            await capture()
            checkbox = await asyncio.to_thread(focus_control, oracle["hwnd"], "check")
            assert edit != checkbox
            (stale,) = (await driver.act([typing])).steps
            assert stale.error_code == "stale_ref" and "Keyboard focus changed" in stale.detail, stale

            # With a fresh frame, only the independent HID prohibition should stop this request.
            await capture()
            (blocked,) = (await driver.act([typing])).steps
            assert blocked.error_code == "blocked" and "block_system_input" in blocked.detail, blocked
            # Even a refused dispatch consumes the native frame.
            (expired,) = (await driver.act([typing])).steps
            assert expired.error_code == "stale_ref", expired
            final = json.loads(path.read_text(encoding="utf-8"))
            assert final["changes"] == final["toggles"] == final["clicks"] == 0 and not final["submissions"]
    finally:
        await driver.close()


async def test_real_helper_window_crop_preserves_pixel_mapping_and_expires_the_previous_frame(tmp_path: Path) -> None:
    from desktop_fixture import desktop_fixture
    from icode_computer_use.protocol import Bounds

    helper = _require_real_helper()
    config = ComputerConfig(helper_path=str(helper), block_system_input=True, allowed_apps=frozenset({"python"}))
    driver = HelperDriver(Owner(("crop", "session", ""), "session", 0.0), config)
    await driver.start()
    try:
        async with desktop_fixture(tmp_path) as (title, _):
            apps = await driver.list_apps()
            (window,) = [w for w in apps.windows if w.title == title]
            full = await driver.observe(ObserveRequest("both", window_id=window.window_id))
            shot = full.screenshot
            assert shot and full.state.frame and full.state.view_id
            area = Bounds(12, 24, 96, 64)
            crop = await driver.observe(ObserveRequest("screenshot", window_id=window.window_id, region=area))
            image = crop.screenshot
            assert image and image.zoom == 2
            assert (image.width, image.height) == (192, 128)
            assert (image.origin_x, image.origin_y) == (shot.origin_x + 12, shot.origin_y + 24)
            assert crop.state.target_window_id == window.window_id
            assert crop.state.frame and crop.state.frame.id != full.state.frame.id
            assert not crop.state.view_id and not crop.state.elements
            await driver.list_apps()
            assert driver.peek_state() == crop.state
            with pytest.raises(ComputerError, match="Region"):
                await driver.observe(
                    ObserveRequest("screenshot", window_id=window.window_id, region=Bounds(1, 1, 8192, 64))
                )
            # A failed capture may have replaced the native view. Do not reuse the previous image.
            assert driver.peek_state() is None
    finally:
        await driver.close()


async def test_real_helper_adapter_registry_long_lived_session_no_deadlock(tmp_path: Path) -> None:
    """Full-entry real compiled helper through adapter -> ComputerRegistry -> HelperDriver under strict timeout."""
    from chrys.extensions import ToolContext
    from icode_computer_use.adapter import (
        computer_close,
        computer_list_apps,
        configure_driver_factory,
        reset_runtime_for_testing,
    )

    helper_bin = _require_real_helper()
    cfg = ComputerConfig(
        helper_path=str(helper_bin),
        lease_dir=str(tmp_path / "lease-real-adapter"),
        session_idle_seconds=0.0,
    )
    created: list[HelperDriver] = []

    def factory(owner: Owner, config: ComputerConfig) -> HelperDriver:
        drv = HelperDriver(owner, config)
        created.append(drv)
        return drv

    configure_driver_factory(factory, cfg)
    ctx = ToolContext.for_testing(
        tmp_path,
        data_dir=tmp_path / "data",
        session_data_dir=tmp_path / "session",
        session_id="real-helper-long-lived",
        invocation_type="turn",
    )
    try:
        async with asyncio.timeout(10.0):
            first = await computer_list_apps(ctx)
            assert "[APPS]" in first and "[WARNING]" not in first
            assert len(created) == 1 and created[0].is_connected
            pid = created[0].pid
            assert pid is not None and pid_alive(pid)

            # The reader is now waiting for a new reply on the same synchronous Windows pipe.
            loop = asyncio.get_running_loop()
            tick = loop.create_future()
            started = loop.time()
            timer = loop.call_later(0.03, lambda: tick.set_result(loop.time() - started))
            try:
                await asyncio.sleep(0.01)
                assert created[0].is_connected
                assert await tick < 0.25
            finally:
                timer.cancel()

            second = await computer_list_apps(ctx)
            assert "[APPS]" in second and "[WARNING]" not in second
            assert len(created) == 1 and created[0].pid == pid and created[0].is_connected

            closed = await computer_close(ctx)
            assert closed == "Desktop helper closed."
            assert not created[0].is_open and not pid_alive(pid)
    finally:
        await computer_close(ctx)
        reset_runtime_for_testing()


async def test_real_helper_reaps_resources_when_natural_exit_follows_failed_termination(tmp_path: Path) -> None:
    """Only the kill attempt is suppressed. The helper, reader, EOF and lease are real."""
    from icode_computer_use.lease import DesktopLease
    from icode_computer_use.runtime import ComputerRegistry

    loop_thread = threading.get_ident()
    finalizers: list[int] = []

    class DeferredExit(HelperDriver):
        async def close(self) -> None:
            self._closing = True

        def terminate_sync(self) -> None:
            pass

        def finalize_exit(self) -> None:
            finalizers.append(threading.get_ident())
            super().finalize_exit()

    cfg = ComputerConfig(helper_path=str(_require_real_helper()), lease_dir=str(tmp_path), session_idle_seconds=0)
    owner = Owner(("reaper", "session", ""), "session", 0)
    driver = DeferredExit(owner, cfg)
    registry = ComputerRegistry(lambda *_: driver, config=cfg)
    contender = DesktopLease(tmp_path)
    try:
        await registry.run(owner, lambda d: d.list_apps())
        pid, proc, logs = driver.pid, driver._proc, driver._log_dir
        assert pid and proc and logs and (logs / "helper.stderr.log").is_file()
        stdout = proc.stdout
        with pytest.raises(ComputerError, match="lease remains reserved"):
            await registry.close(owner.key)
        assert driver.is_open and pid_alive(pid)
        with pytest.raises(ComputerError) as busy:
            contender.acquire("before")
        assert busy.value.code == "lease_busy"

        # Closing only the parent writer lets the child finish on EOF.
        proc.stdin.close()
        async with asyncio.timeout(5):
            while not contender.held:
                await asyncio.sleep(0.02)
                try:
                    contender.acquire("after")
                except ComputerError as exc:
                    assert exc.code == "lease_busy"
        assert not pid_alive(pid) and stdout.closed and not logs.exists()
        assert finalizers and loop_thread not in finalizers
        assert not await registry.close(owner.key)
        await asyncio.to_thread(driver.finalize_exit)
    finally:
        contender.release()
        await asyncio.to_thread(HelperDriver.terminate_sync, driver)
