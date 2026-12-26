# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""RC1-RC6 runtime lifecycle, DesktopLease contention & stale recovery, and input-release guarantees."""

from __future__ import annotations

import asyncio
import threading
from pathlib import Path

import pytest
from fake_driver import FakeDriver
from icode_computer_use.policy import ComputerConfig, Owner
from icode_computer_use.protocol import ActionOutcome, ComputerError, NormalizedStep
from icode_computer_use.runtime import ComputerRegistry, DesktopLease


async def test_desktop_lease_kernel_lock_excludes_contender_and_releases_cleanly(tmp_path: Path) -> None:
    lease_dir = tmp_path / "lease"
    lease = DesktopLease(lease_dir)
    lease.acquire("sess-live")
    assert lease.held
    assert lease.path.is_file()

    # A second lease instance contending on the same kernel lock fails fast with lease_busy.
    contender = DesktopLease(lease_dir)
    with pytest.raises(ComputerError) as exc:
        contender.acquire("other-owner")
    assert exc.value.code == "lease_busy"

    lease.release()
    assert not lease.held

    # Immediately acquirable after release (or kernel auto-release on crash) with zero stale-file TOCTOU.
    contender.acquire("other-owner")
    assert contender.held
    contender.release()


async def test_factory_failure_releases_desktop_lease_without_leaking(tmp_path: Path) -> None:
    def broken_factory(_owner: Owner, _cfg: ComputerConfig) -> FakeDriver:
        raise ComputerError("unavailable", "Simulated factory crash")

    lease_dir = tmp_path / "lease"
    cfg = ComputerConfig(lease_dir=str(lease_dir), session_idle_seconds=0.0)
    reg = ComputerRegistry(factory=broken_factory, config=cfg)
    owner = Owner(("s1", "session", ""), "session", 0.0)

    with pytest.raises(ComputerError) as exc:
        await reg.run(owner, lambda d: d.list_apps())
    assert exc.value.code == "unavailable"

    # Another contender must be able to acquire the lease immediately (no leaked lock).
    contender = DesktopLease(lease_dir)
    contender.acquire("after-failure")
    assert contender.held
    contender.release()


async def test_singleton_desktop_reclaims_idle_owner_and_blocks_active_owner(tmp_path: Path) -> None:
    created: list[FakeDriver] = []

    def factory(_owner: Owner, _cfg: ComputerConfig) -> FakeDriver:
        drv = FakeDriver()
        created.append(drv)
        return drv

    cfg = ComputerConfig(lease_dir=str(tmp_path / "lease"), session_idle_seconds=0.0, invocation_idle_seconds=0.0)
    reg = ComputerRegistry(factory=factory, config=cfg)
    owner_a = Owner(("s1", "session", ""), "session", 0.0)
    owner_b = Owner(("s1", "sub_agent", "sub-1"), "invocation", 0.0)

    # Owner A starts and goes idle.
    await reg.run(owner_a, lambda d: d.list_apps())
    assert len(created) == 1 and created[0].is_open

    # Owner B cleanly reclaims idle Owner A (closing & releasing held inputs) and starts its own helper.
    await reg.run(owner_b, lambda d: d.list_apps())
    assert len(created) == 2
    assert not created[0].is_open and created[0].close_calls == 1 and created[0].release_calls >= 1
    assert created[1].is_open

    # While Owner B is actively running a slow step, Owner A fails fast with lease_busy.
    slow = asyncio.create_task(
        reg.run(owner_b, lambda d: d.act([NormalizedStep("wait", timeout_ms=250)]), release_inputs_after=True)
    )
    await asyncio.sleep(0.05)
    with pytest.raises(ComputerError) as exc:
        await reg.run(owner_a, lambda d: d.list_apps())
    assert exc.value.code == "lease_busy"
    await slow
    assert created[1].release_calls >= 1

    await reg.close(owner_b.key)
    assert not created[1].is_open


async def test_op_timeout_closes_helper_and_escalates_kill_when_close_fails(tmp_path: Path) -> None:
    drv = FakeDriver(fail_close=True)
    cfg = ComputerConfig(
        lease_dir=str(tmp_path / "lease"),
        op_timeout=0.08,
        close_timeout=0.2,
        session_idle_seconds=0.0,
    )
    reg = ComputerRegistry(factory=lambda _o, _c: drv, config=cfg)
    owner = Owner(("s1", "session", ""), "session", 0.0)

    with pytest.raises(ComputerError) as exc:
        await reg.run(owner, lambda d: d.act([NormalizedStep("wait", timeout_ms=1000)]))
    assert exc.value.code == "timeout"

    # Wait briefly for background _run_close escalation to terminate_sync.
    for _ in range(50):
        if not drv.is_open and drv.terminate_calls >= 1:
            break
        await asyncio.sleep(0.02)
    assert drv.terminate_calls >= 1
    assert not drv.is_open


async def test_failed_terminate_retains_quota_and_fails_close(tmp_path: Path) -> None:
    drv = FakeDriver(fail_close=True, refuse_terminate=True)
    cfg = ComputerConfig(lease_dir=str(tmp_path / "lease"), close_timeout=0.1, session_idle_seconds=0.0)
    reg = ComputerRegistry(factory=lambda _o, _c: drv, config=cfg)
    owner = Owner(("s1", "session", ""), "session", 0.0)

    await reg.run(owner, lambda d: d.list_apps())
    with pytest.raises(ComputerError) as exc:
        await reg.close(owner.key)
    assert exc.value.code == "unavailable"
    assert drv.is_open

    # Allow terminate now (while graceful close still fails): helper exits and releases quota/lease,
    # while close() honestly reports forceful termination without confirmed input release.
    drv._refuse_terminate = False
    with pytest.raises(ComputerError, match="without confirming clean shutdown/input release") as force_exc:
        await reg.close(owner.key)
    assert force_exc.value.code == "unavailable"
    assert not drv.is_open
    assert await reg.close(owner.key) is False


async def test_off_loop_on_disconnect_raises_without_corrupting_state(tmp_path: Path) -> None:
    drv = FakeDriver()
    cfg = ComputerConfig(lease_dir=str(tmp_path / "lease"), session_idle_seconds=0.0)
    reg = ComputerRegistry(factory=lambda _o, _c: drv, config=cfg)
    owner = Owner(("s1", "session", ""), "session", 0.0)
    await reg.run(owner, lambda d: d.list_apps())

    caught: list[Exception] = []

    def bad_thread() -> None:
        try:
            assert drv._on_disconnect is not None
            drv._on_disconnect()
        except RuntimeError as exc:
            caught.append(exc)

    t = threading.Thread(target=bad_thread)
    t.start()
    t.join(timeout=2)
    assert caught and isinstance(caught[0], RuntimeError)
    await reg.close(owner.key)


async def test_idle_reclaim_closes_helper_automatically(tmp_path: Path) -> None:
    drv = FakeDriver()
    cfg = ComputerConfig(lease_dir=str(tmp_path / "lease"), session_idle_seconds=0.08)
    reg = ComputerRegistry(factory=lambda _o, _c: drv, config=cfg)
    owner = Owner(("s1", "session", ""), "session", 0.08)

    await reg.run(owner, lambda d: d.list_apps())
    assert drv.is_open
    for _ in range(50):
        if not drv.is_open:
            break
        await asyncio.sleep(0.02)
    assert not drv.is_open


async def test_lease_rejects_directory_junction_and_release_failure_adds_warning(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Junction rejection on lease directory.
    junction_dir = tmp_path / "junc"
    orig_is_junction = Path.is_junction
    monkeypatch.setattr(Path, "is_junction", lambda self: self == junction_dir or orig_is_junction(self))
    with pytest.raises(ComputerError) as junc_exc:
        DesktopLease(junction_dir).acquire("owner")
    assert junc_exc.value.code == "permission_denied"

    # _release_after_act failure surfaces a warning while poisoning/closing the helper.
    class _FailReleaseDriver(FakeDriver):
        async def release_held_inputs(self) -> None:
            raise ComputerError("unavailable", "simulated release error")

    drv = _FailReleaseDriver()
    cfg = ComputerConfig(lease_dir=str(tmp_path / "lease-rel"), session_idle_seconds=0.0)
    reg = ComputerRegistry(factory=lambda _o, _c: drv, config=cfg)
    inv_owner = Owner(("s1", "sub_agent", "sub-99"), "invocation", 0.0)
    outcome = await reg.run(
        inv_owner,
        lambda d: d.act([NormalizedStep("wait", timeout_ms=50)]),
        release_inputs_after=True,
    )
    assert "Failed to confirm held-input release" in outcome.cleanup_warning
    assert outcome.warning == ""
    assert outcome.state.view_id == "" and outcome.state.elements == ()
    for _ in range(50):
        if not drv.is_open:
            break
        await asyncio.sleep(0.02)
    assert not drv.is_open

    # Helper disconnecting AFTER act() returns and BEFORE _release_after_act runs MUST also warn and strip dead refs.
    class _DisconnectAfterActDriver(FakeDriver):
        async def act(self, steps, *, block_system_input=False, track_refs=(), require_full_refresh=False):  # type: ignore[override]
            res = await super().act(
                steps,
                block_system_input=block_system_input,
                track_refs=track_refs,
                require_full_refresh=require_full_refresh,
            )
            self._open = False
            if self._on_disconnect is not None:
                self._on_disconnect()
            return res

    disc_drv = _DisconnectAfterActDriver()
    reg_disc = ComputerRegistry(
        factory=lambda _o, _c: disc_drv,
        config=ComputerConfig(lease_dir=str(tmp_path / "lease-disc"), session_idle_seconds=0.0),
    )
    disc_outcome = await reg_disc.run(
        inv_owner,
        lambda d: d.act([NormalizedStep("wait", timeout_ms=50)]),
        release_inputs_after=True,
    )
    assert "disconnected before held-input release" in disc_outcome.cleanup_warning
    assert disc_outcome.warning == ""
    assert disc_outcome.state.view_id == "" and disc_outcome.state.elements == ()
    assert not disc_drv.is_open

    # Model-callable close() MUST NOT clear takeover for sub_agent/workflow_node (prevents bypass).
    sess_owner = Owner(("s1", "session", ""), "session", 0.0)
    reg.yield_input(inv_owner.key, "sub-99")
    reg.yield_input(sess_owner.key, "turn-1")
    await reg.close(inv_owner.key)
    await reg.close(sess_owner.key)
    assert inv_owner.key in reg._takeovers
    assert sess_owner.key in reg._takeovers
    with pytest.raises(ComputerError) as inv_blocked:
        await reg.run(inv_owner, lambda d: d.list_apps(), requires_control=True, invocation_id="sub-99")
    assert inv_blocked.value.code == "human_takeover"

    # Host teardown (caller_visible=False, including workflow FRESH scope.restart()) MUST NOT clear
    # human_takeover for the same invocation_id; only a fresh invocation_id or new session turn resumes.
    await reg.close(inv_owner.key, caller_visible=False)
    await reg.close(sess_owner.key, caller_visible=False)
    assert inv_owner.key in reg._takeovers
    assert sess_owner.key in reg._takeovers
    with pytest.raises(ComputerError) as inv_still_blocked:
        await reg.run(inv_owner, lambda d: d.list_apps(), requires_control=True, invocation_id="sub-99")
    assert inv_still_blocked.value.code == "human_takeover"
    # Bounded FIFO cap keeps _takeovers memory bounded without clearing active invocations on teardown.
    for idx in range(600):
        reg.yield_input(("s-cap", "workflow_node", f"wf-{idx}"), f"wf-{idx}")
    assert len(reg._takeovers) <= 512


async def test_disconnect_after_release_preserves_the_acknowledged_cleanup(tmp_path: Path) -> None:
    class Driver(FakeDriver):
        async def release_held_inputs(self) -> None:
            await super().release_held_inputs()
            asyncio.get_running_loop().call_soon(self.trigger_disconnect)

    drv = Driver()
    owner = Owner(("late-eof", "session", ""), "session", 0.0)
    registry = ComputerRegistry(factory=lambda *_: drv, config=ComputerConfig(lease_dir=str(tmp_path / "lease")))
    try:
        outcome = await registry.run(
            owner, lambda d: d.act([NormalizedStep("wait", timeout_ms=50)]), release_inputs_after=True
        )
        assert outcome.steps[0].status == "ok"
        assert "disconnected after held-input release" in outcome.cleanup_warning
        assert not outcome.state.elements and registry.peek_state(owner.key) is None
    finally:
        await registry.close(owner.key)


@pytest.mark.parametrize("close_mode", ["clean", "release_failed", "still_open"])
async def test_timeout_preserves_known_release_failure_and_lease_settlement(tmp_path: Path, close_mode: str) -> None:
    from icode_computer_use.lease import DesktopLease

    lease_dir = tmp_path / f"lease-{close_mode}"

    class TimeoutDriver(FakeDriver):
        async def act(self, steps: object, **kwargs: object) -> ActionOutcome:
            await asyncio.Event().wait()
            raise AssertionError("unreachable")

        async def close(self) -> None:
            if close_mode == "still_open":
                await asyncio.Event().wait()
            self._open = False
            if close_mode == "release_failed":
                raise ComputerError(
                    "unavailable",
                    "Desktop helper exited, but shutdown cleanup failed: Failed to release held inputs: left_mouse",
                )

        def terminate_sync(self) -> None:
            if close_mode != "still_open":
                self._open = False

    drv = TimeoutDriver()
    cfg = ComputerConfig(
        lease_dir=str(lease_dir),
        op_timeout=0.05,
        close_timeout=0.08,
        session_idle_seconds=0.0,
    )
    registry = ComputerRegistry(factory=lambda *_: drv, config=cfg)
    owner = Owner((f"to-{close_mode}", "session", ""), "session", 0.0)
    try:
        with pytest.raises(ComputerError) as exc:
            await registry.run(owner, lambda d: d.act([NormalizedStep("drag", x=10, y=10, to_x=50, to_y=50)]))
        assert exc.value.code == "timeout"
        contender = DesktopLease(lease_dir)
        if close_mode == "clean":
            assert exc.value.cleanup_warning == ""
            assert "helper was closed and desktop lease released." in exc.value.message
            contender.acquire("after-clean")
            contender.release()
        elif close_mode == "release_failed":
            assert "Failed to release held inputs: left_mouse" in exc.value.cleanup_warning
            assert "Failed to release held inputs: left_mouse" in exc.value.message
            assert "helper was closed and desktop lease released." in exc.value.message
            contender.acquire("after-release-failed")
            contender.release()
        else:
            assert exc.value.cleanup_warning == ""
            assert "still settling" in exc.value.message
            with pytest.raises(ComputerError) as busy:
                contender.acquire("while-settling")
            assert busy.value.code == "lease_busy"
    finally:
        drv._open = False
        registry.terminate_all_sync()


async def test_lease_dir_oserror_screenshot_oserror_and_dual_app_policy_boundaries(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Boundary hygiene: lease mkdir OSError -> permission_denied, observe screenshot OSError -> ToolError,
    and computer_app checks BOTH app_id and app_name against blocked_apps.
    """
    from chrys.extensions import ToolContext, ToolError
    from icode_computer_use import adapter

    # 1. Lease directory occupied by a regular file raises ComputerError("permission_denied"), not raw OSError.
    not_a_dir = tmp_path / "lease-as-file"
    not_a_dir.write_text("file", encoding="utf-8")
    with pytest.raises(ComputerError) as lease_err:
        DesktopLease(not_a_dir).acquire("caller")
    assert lease_err.value.code == "permission_denied"

    # 2. computer_observe screenshot persistence OSError becomes sanitized ToolError("unavailable").
    drv = FakeDriver()
    cfg = ComputerConfig(lease_dir=str(tmp_path / "lease-bound"), session_idle_seconds=0.0)
    adapter.configure_driver_factory(lambda *_: drv, cfg)
    ctx = ToolContext.for_testing(
        tmp_path,
        data_dir=tmp_path / "data",
        session_data_dir=tmp_path / "session",
        session_id="s-bound",
        invocation_type="turn",
    )
    try:

        async def _fail_save(*_a: object, **_kw: object) -> Path:
            raise PermissionError("disk read-only")

        monkeypatch.setattr(adapter, "save_screenshot", _fail_save)
        with pytest.raises(ToolError, match="Failed to save screenshot") as obs_err:
            await adapter.computer_observe(ctx, mode="both")
        assert obs_err.value.code == "unavailable"

        # 3. Passing an allowed app_id together with a blocked app_name MUST still be rejected pre-dispatch.
        with pytest.raises(ToolError, match="blocked by desktop safety policy") as app_err:
            await adapter.computer_app(ctx, action="focus", app_id="notepad", app_name="1password")
        assert app_err.value.code == "blocked"
    finally:
        adapter.reset_runtime_for_testing()


@pytest.mark.parametrize("with_session_dir", [True, False])
async def test_observe_lazy_parent_dir_creation_oserror_maps_to_tool_error(
    tmp_path: Path, with_session_dir: bool
) -> None:
    """When host ToolContext.session_data_dir or fallback data_dir lazily creates its parent directory
    via ensure_owner_only_directory and hits FileExistsError/OSError, computer_observe must return
    ToolError('unavailable') rather than leaking raw OSError.
    """
    from functools import partial

    from chrys.extensions import ToolContext, ToolError
    from chrys.service.extensions import _no_dir, _private_dir
    from icode_computer_use import adapter

    occupied = tmp_path / ("occupied-session" if with_session_dir else "occupied-data")
    occupied.write_text("regular file blocking dir creation", encoding="utf-8")

    drv = FakeDriver()
    cfg = ComputerConfig(lease_dir=str(tmp_path / f"lease-parent-{with_session_dir}"), session_idle_seconds=0.0)
    adapter.configure_driver_factory(lambda *_: drv, cfg)
    ctx = ToolContext(
        agent_name="test",
        settings={},
        inputs={},
        data_format="json",
        cwd=str(tmp_path),
        workspace_dirs=(str(tmp_path),),
        session_id=f"s-parent-{with_session_dir}",
        invocation_type="turn",
        _data_dir=partial(_private_dir, tmp_path / "ok-data" if with_session_dir else occupied),
        _session_data_dir=partial(_private_dir, occupied) if with_session_dir else _no_dir,
    )
    try:
        with pytest.raises(ToolError, match="Failed to save screenshot") as obs_err:
            await adapter.computer_observe(ctx, mode="both")
        assert obs_err.value.code == "unavailable"
    finally:
        adapter.reset_runtime_for_testing()
