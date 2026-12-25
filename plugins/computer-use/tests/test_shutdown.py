# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Exercise shutdown evidence across real JSONL pipes, deadlines and owner changes."""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path

import pytest
from fake_driver import FakeDriver
from icode_computer_use.helper.driver import HelperDriver
from icode_computer_use.lease import DesktopLease
from icode_computer_use.policy import ComputerConfig, Owner
from icode_computer_use.protocol import ComputerError, NormalizedStep, ObserveRequest
from icode_computer_use.runtime import ComputerRegistry

A = Owner(("owner-a", "session", ""), "session", 0.0)
B = Owner(("owner-b", "session", ""), "session", 0.0)

_PEER = """
import json, sys, time
mode = sys.argv[1]
for line in sys.stdin:
    req = json.loads(line)
    method = req["method"]
    if method == "act":
        continue
    reply = dict(id=req["id"], ok=True, result=dict(state=dict(platform="windows")))
    if method == "shutdown":
        if mode == "silent":
            time.sleep(10)
        if mode in ("failed", "delayed"):
            if mode == "delayed":
                time.sleep(0.38)
            reply.update(ok=False, error=dict(code="unavailable", message="Failed to release held inputs: left_mouse"))
        else:
            reply["result"] = dict(shutdown=mode != "unknown")
    print(json.dumps(reply), flush=True)
    if method == "shutdown":
        if mode in ("delayed", "slow"):
            time.sleep(10)
        break
"""


def registry_for(path: Path, mode: str, timeout: float) -> tuple[ComputerRegistry, list[HelperDriver]]:
    drivers = []

    def factory(owner: Owner, config: ComputerConfig) -> HelperDriver:
        argv = [
            getattr(sys, "_base_executable", sys.executable),
            "-u",
            "-c",
            _PEER,
            mode if owner.key == A.key else "ok",
        ]
        driver = HelperDriver(owner, config, helper_argv=argv)
        drivers.append(driver)
        return driver

    cfg = ComputerConfig(lease_dir=str(path), session_idle_seconds=0, op_timeout=0.12, close_timeout=timeout)
    return ComputerRegistry(factory=factory, config=cfg), drivers


async def test_operation_timeout_keeps_observed_error_before_exit(tmp_path: Path) -> None:
    reg, drivers = registry_for(tmp_path, "delayed", 0.5)
    try:
        with pytest.raises(ComputerError) as caught:
            await reg.run(A, lambda d: d.act([NormalizedStep("wait", timeout_ms=1)]))
        error = caught.value
        assert error.code == "timeout"
        assert "left_mouse" in error.cleanup_warning
        assert "still settling" in error.message
        assert "exited" not in error.message and "lease released" not in error.message
        assert drivers[0].peek_shutdown().release == "failed"
        # Join the same close if its background reaper is still running.
        try:
            assert not await reg.close(A.key)
        except ComputerError as cleanup:
            assert "left_mouse" in cleanup.message
        assert not drivers[0].is_open
        lease = DesktopLease(tmp_path)
        lease.acquire("after-timeout")
        lease.release()
    finally:
        reg.terminate_all_sync()


@pytest.mark.parametrize("timeout", [0.5, 8.0], ids=["registry-kill", "driver-kill"])
async def test_ack_survives_forceful_exit(tmp_path: Path, timeout: float) -> None:
    reg, drivers = registry_for(tmp_path, "slow", timeout)
    try:
        await reg.run(A, lambda d: d.list_apps())
        with pytest.raises(ComputerError, match="forcefully terminated") as caught:
            await reg.close(A.key)
        assert "after confirmed input release" in caught.value.message
        assert "without confirming" not in caught.value.message
        assert drivers[0].peek_shutdown().release == "confirmed"
        assert drivers[0].peek_shutdown().forced
        assert not drivers[0].is_open
    finally:
        reg.terminate_all_sync()


@pytest.mark.parametrize("mode", ["ok", "slow", "failed", "unknown", "silent"])
async def test_reclaim_checks_release_before_spawning_next_owner(
    tmp_path: Path, mode: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    from chrys.extensions import ToolContext, ToolError
    from icode_computer_use import adapter

    reg, drivers = registry_for(tmp_path, mode, 0.5)
    monkeypatch.setattr(adapter, "registry", reg)
    a = ToolContext.for_testing(tmp_path, data_dir=tmp_path / "data", session_id=A.key[0], invocation_type="turn")
    b = ToolContext.for_testing(tmp_path, data_dir=tmp_path / "data", session_id=B.key[0], invocation_type="turn")
    try:
        await adapter.computer_list_apps(a)
        if mode in ("failed", "unknown", "silent"):
            with pytest.raises(ToolError, match="Check the desktop") as caught:
                await adapter.computer_clipboard(b, action="write", text="new")
            assert caught.value.code == "blocked"
            message = str(caught.value)
            assert "Effects may be unknown" not in message and "No new operation was sent" in message
            assert "left_mouse" not in message and "owner-a" not in message
            assert len(drivers) == 1
        # A fresh explicit request after checking the desktop is allowed.
        assert "action=write chars=3" in await adapter.computer_clipboard(b, action="write", text="new")
        assert not drivers[0].is_open
        assert len(drivers) == 2
        assert await reg.close(B.key)
    finally:
        reg.terminate_all_sync()


async def test_exit_before_worker_cleanup_does_not_release_lease(tmp_path: Path) -> None:
    import asyncio
    import threading

    from fake_driver import FakeDriver

    finish = threading.Event()

    class SlowFinalizer(FakeDriver):
        def finalize_exit(self) -> None:
            finish.wait(timeout=5)

    driver = SlowFinalizer()
    config = ComputerConfig(lease_dir=str(tmp_path), session_idle_seconds=0, op_timeout=0.05, close_timeout=0.2)
    reg = ComputerRegistry(factory=lambda owner, config: driver, config=config)
    contender = DesktopLease(tmp_path)
    try:
        with pytest.raises(ComputerError, match="helper exited; desktop remains reserved") as caught:
            await reg.run(A, lambda d: asyncio.Event().wait())
        assert caught.value.code == "timeout"
        assert not driver.is_open
        with pytest.raises(ComputerError) as busy:
            contender.acquire("other")
        assert busy.value.code == "lease_busy"
    finally:
        finish.set()
        await reg.close(A.key)
    contender.acquire("other")
    contender.release()


async def test_background_close_failure_blocks_next_takeover_once_across_cancel_and_idle(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import asyncio

    from chrys.extensions import ToolContext, ToolError
    from icode_computer_use import adapter

    peer_cancel = """
import json, sys
mode = sys.argv[1]
log_path = sys.argv[2]
win = dict(window_id="w:1001:42:99", pid=42, title="Demo", app_id="demo", is_active=True,
           bounds=dict(x=0, y=0, width=800, height=600))
state = dict(platform="windows", active_window=win, target_window_id=win["window_id"], windows=[win], elements=[])
for line in sys.stdin:
    req = json.loads(line)
    m = req["method"]
    with open(log_path, "a", encoding="utf-8") as fh:
        fh.write(m + "\\n")
    reply = dict(id=req["id"], ok=True, result=dict(state=state))
    if m == "hello":
        reply["result"].update(protocol_version=2, capabilities=["targeted_hid"])
    if m == "act":
        continue
    if m == "shutdown":
        if mode == "failed":
            reply.update(ok=False, error=dict(code="unavailable", message="Failed to release held inputs: left_mouse"))
        else:
            reply["result"] = dict(shutdown=True)
    print(json.dumps(reply), flush=True)
    if m == "shutdown":
        break
"""

    async def _run_cancel_scenario(name: str, mode: str) -> None:
        sub = tmp_path / name
        sub.mkdir()
        a_log = sub / "a.log"
        b_log = sub / "b.log"
        drivers: list[HelperDriver] = []

        def factory(owner: Owner, config: ComputerConfig) -> HelperDriver:
            log_file = a_log if owner.key == A.key else b_log
            m = mode if owner.key == A.key else "ok"
            drv = HelperDriver(
                owner,
                config,
                helper_argv=[
                    getattr(sys, "_base_executable", sys.executable),
                    "-u",
                    "-c",
                    peer_cancel,
                    m,
                    str(log_file),
                ],
            )
            drivers.append(drv)
            return drv

        cfg = ComputerConfig(lease_dir=str(sub / "lease"), session_idle_seconds=0.0, op_timeout=5.0, close_timeout=8.0)
        reg = ComputerRegistry(factory=factory, config=cfg)
        monkeypatch.setattr(adapter, "registry", reg)
        ctx_a = ToolContext.for_testing(sub, data_dir=sub / "da", session_id=A.key[0], invocation_type="turn")
        ctx_b = ToolContext.for_testing(sub, data_dir=sub / "db", session_id=B.key[0], invocation_type="turn")
        try:
            await adapter.computer_observe(ctx_a, mode="ui_tree", window_id="w:1001:42:99")
            drag_task = asyncio.create_task(
                adapter.computer_act(ctx_a, [{"op": "drag", "x": 10, "y": 10, "to_x": 40, "to_y": 40}])
            )
            for _ in range(100):
                if a_log.exists() and "act" in a_log.read_text(encoding="utf-8").splitlines():
                    break
                await asyncio.sleep(0.01)
            drag_task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await drag_task
            # Wait for background close of A to finish completely (instance removed from _quota).
            for _ in range(150):
                if not reg._quota and not drivers[0].is_open:
                    break
                await asyncio.sleep(0.02)
            assert not reg._quota and not drivers[0].is_open
            if mode == "failed":
                with pytest.raises(ToolError, match="Check the desktop") as blocked:
                    await adapter.computer_app(ctx_b, action="open", app_name="demo")
                assert blocked.value.code == "blocked"
                assert "left_mouse" not in str(blocked.value)
                assert len(drivers) == 1 and not b_log.exists()
                # Explicit retry after notice is allowed without double-blocking.
                await adapter.computer_app(ctx_b, action="open", app_name="demo")
                assert len(drivers) == 2 and b_log.exists()
            else:
                await adapter.computer_app(ctx_b, action="open", app_name="demo")
                assert len(drivers) == 2 and b_log.exists()
        finally:
            reg.terminate_all_sync()

    # 1. Negative: cancelled drag with unreported background release failure blocks B once (no B spawn).
    await _run_cancel_scenario("cancel-failed", "failed")
    # 2. Positive control: cancelled drag with confirmed release lets B proceed immediately.
    await _run_cancel_scenario("cancel-ok", "ok")

    # 3. Negative: idle auto-close failure also blocks next takeover once without spawning B.
    sub_idle = tmp_path / "idle-failed"
    sub_idle.mkdir()
    idle_drivers: list[HelperDriver] = []
    idle_a = Owner(("idle-a", "session", ""), "session", 0.05)

    def idle_factory(owner: Owner, config: ComputerConfig) -> HelperDriver:
        m = "failed" if owner.key == idle_a.key else "ok"
        drv = HelperDriver(
            owner,
            config,
            helper_argv=[getattr(sys, "_base_executable", sys.executable), "-u", "-c", _PEER, m],
        )
        idle_drivers.append(drv)
        return drv

    reg_idle = ComputerRegistry(
        factory=idle_factory,
        config=ComputerConfig(lease_dir=str(sub_idle / "lease"), session_idle_seconds=0.05, close_timeout=2.0),
    )
    try:
        await reg_idle.run(idle_a, lambda d: d.list_apps())
        for _ in range(150):
            if not reg_idle._quota and not idle_drivers[0].is_open:
                break
            await asyncio.sleep(0.02)
        assert not reg_idle._quota and not idle_drivers[0].is_open
        with pytest.raises(ComputerError, match="Check the desktop") as blocked:
            await reg_idle.run(B, lambda d: d.list_apps())
        assert blocked.value.code == "blocked"
        assert "left_mouse" not in blocked.value.message
        assert len(idle_drivers) == 1
        await reg_idle.run(B, lambda d: d.list_apps())
        assert len(idle_drivers) == 2
    finally:
        reg_idle.terminate_all_sync()

    # 4. Anti-false-positive control: failure ALREADY reported via explicit close() must NOT double-block B.
    sub_ack = tmp_path / "explicit-ack"
    sub_ack.mkdir()
    reg_ack, ack_drivers = registry_for(sub_ack, "failed", 2.0)
    try:
        await reg_ack.run(A, lambda d: d.list_apps())
        with pytest.raises(ComputerError, match="left_mouse"):
            await reg_ack.close(A.key)
        assert not ack_drivers[0].is_open
        await reg_ack.run(B, lambda d: d.list_apps())
        assert len(ack_drivers) == 2
    finally:
        reg_ack.terminate_all_sync()

    # 5. Anti-false-positive control: mid-action or read-only disconnect ALREADY warned via _post_run_check
    #    must NOT double-block the caller's follow-up re-observe.
    for crash_op in ("act", "list_apps"):
        sub_crash = tmp_path / f"mid-{crash_op}-crash"
        sub_crash.mkdir()
        peer_crash = f"""
import json, os, sys
mode = sys.argv[1]
win = dict(window_id="w:1001:42:99", pid=42, title="Demo", app_id="demo", is_active=True,
           bounds=dict(x=0, y=0, width=800, height=600))
state = dict(platform="windows", active_window=win, target_window_id=win["window_id"], windows=[win], elements=[])
for line in sys.stdin:
    req = json.loads(line)
    m = req["method"]
    reply = dict(id=req["id"], ok=True, result=dict(state=state))
    if m == "hello":
        reply["result"].update(protocol_version=2, capabilities=["targeted_hid"])
    elif m == {crash_op!r} and mode == "crash":
        os._exit(1)
    elif m == "shutdown":
        reply["result"] = dict(shutdown=True)
    print(json.dumps(reply), flush=True)
    if m == "shutdown":
        break
"""
        crash_drivers: list[HelperDriver] = []

        def crash_factory(
            owner: Owner, config: ComputerConfig, *, _drivers: list[HelperDriver] = crash_drivers, _p: str = peer_crash
        ) -> HelperDriver:
            m = "crash" if not _drivers else "ok"
            drv = HelperDriver(
                owner, config, helper_argv=[getattr(sys, "_base_executable", sys.executable), "-u", "-c", _p, m]
            )
            _drivers.append(drv)
            return drv

        reg_crash = ComputerRegistry(
            factory=crash_factory, config=ComputerConfig(lease_dir=str(sub_crash / "lease"), session_idle_seconds=0.0)
        )
        monkeypatch.setattr(adapter, "registry", reg_crash)
        ctx_crash = ToolContext.for_testing(
            sub_crash, data_dir=sub_crash / "d", session_id=A.key[0], invocation_type="turn"
        )
        try:
            if crash_op == "act":
                await adapter.computer_observe(ctx_crash, mode="ui_tree", window_id="w:1001:42:99")
                with pytest.raises(ToolError, match="re-observe without replaying"):
                    await adapter.computer_act(ctx_crash, [{"op": "drag", "x": 10, "y": 10, "to_x": 40, "to_y": 40}])
            else:
                with pytest.raises(ToolError, match="re-observe before acting"):
                    await adapter.computer_list_apps(ctx_crash)
            for _ in range(100):
                if not reg_crash._quota:
                    break
                await asyncio.sleep(0.02)
            assert not reg_crash._quota
            reobs = await adapter.computer_observe(ctx_crash, mode="ui_tree", window_id="w:1001:42:99")
            assert "target=w:1001:42:99" in reobs and len(crash_drivers) == 2
        finally:
            reg_crash.terminate_all_sync()


async def test_slow_log_cleanup_after_clean_exit_does_not_claim_forceful_termination(tmp_path: Path) -> None:
    """When process exited cleanly (rc=0, release='confirmed', forced=False) and only log-dir cleanup
    exceeds close_timeout, reg.close() must NOT falsely report forceful termination.
    """
    import threading
    import time

    reg, drivers = registry_for(tmp_path, "ok", 0.2)
    try:
        await reg.run(A, lambda d: d.list_apps())
        log_dir = drivers[0]._log_dir
        assert log_dir is not None and log_dir.is_dir()
        blocker = log_dir / "keep-busy"
        blocker.mkdir()

        def release_dir() -> None:
            time.sleep(0.36)
            blocker.rmdir()

        thread = threading.Thread(target=release_dir, daemon=True)
        thread.start()
        assert await reg.close(A.key) is True
        thread.join(timeout=2.0)
        report = drivers[0].peek_shutdown()
        assert report.release == "confirmed" and not report.forced
        assert not drivers[0].is_open
        assert not log_dir.exists()
        lease = DesktopLease(tmp_path)
        lease.acquire("after-slow-log-cleanup")
        lease.release()
    finally:
        reg.terminate_all_sync()


async def test_standalone_terminate_sync_with_inflight_act_records_unconfirmed_shutdown(tmp_path: Path) -> None:
    import asyncio

    drv = HelperDriver(
        A,
        ComputerConfig(lease_dir=str(tmp_path / "lease"), session_idle_seconds=0.0),
        helper_argv=[getattr(sys, "_base_executable", sys.executable), "-u", "-c", _PEER, "ok"],
    )
    await drv.start()
    act_task = asyncio.create_task(drv.act([NormalizedStep("wait", timeout_ms=5000)]))
    await asyncio.sleep(0.08)
    drv.terminate_sync()
    with pytest.raises(ComputerError):
        await act_task
    await drv.close()
    report = drv.peek_shutdown()
    assert report.release == "unknown"
    assert report.forced is True
    assert report.error is not None
    assert "without confirming" in report.error.message


def test_win_rundown_concurrent_poll_does_not_commit_premature_exit(monkeypatch: pytest.MonkeyPatch) -> None:
    """Two-thread barrier test: thread B checking alive while thread A probes the last live rundown
    handle must NOT observe an empty list or commit _exited=True prematurely.
    """
    import threading
    from types import SimpleNamespace

    from icode_computer_use.helper import process as proc_mod

    monkeypatch.setattr(proc_mod.sys, "platform", "win32")
    monkeypatch.setattr(proc_mod, "_win_job_alive", lambda _job: None)

    entered_probe = threading.Event()
    release_probe = threading.Event()
    handle_alive_flag = True
    closed: list[int] = []

    def fake_handle_alive(handle: int) -> bool:
        assert handle == 101
        entered_probe.set()
        release_probe.wait(timeout=3.0)
        return handle_alive_flag

    monkeypatch.setattr(proc_mod, "_win_handle_alive", fake_handle_alive)
    monkeypatch.setattr(proc_mod, "_win_close_handle", closed.append)

    popen = SimpleNamespace(poll=lambda: 0, stdin=None, stdout=None)
    cp = proc_mod.ChildProcess(
        pid=4242,
        start_time=0.0,
        _popen=popen,  # type: ignore[arg-type]
        _job=22,
        _win_rundown_handles=[101],
        _win_rundown_captured=True,
        _win_job_query_failures=2,
    )

    result_a: list[bool] = []
    thread_a = threading.Thread(target=lambda: result_a.append(cp.alive))
    thread_a.start()
    assert entered_probe.wait(timeout=2.0)

    # Thread B checks alive concurrently while A is paused probing handle 101.
    assert cp.alive is True
    assert cp._exited is False
    assert closed == []

    release_probe.set()
    thread_a.join(timeout=2.0)
    assert result_a == [True]
    assert cp._exited is False
    assert cp._win_rundown_handles == [101]

    # Once handle 101 actually exits, alive becomes False and each handle is closed strictly once.
    handle_alive_flag = False
    assert cp.alive is False
    assert cp._exited is True
    assert closed.count(101) == 1
    assert closed.count(22) == 1
    # Repeated alive checks do not double-close anything.
    assert cp.alive is False
    assert closed.count(101) == 1 and closed.count(22) == 1


def test_win_kill_once_keeps_job_handle_open_until_terminate_completes(monkeypatch: pytest.MonkeyPatch) -> None:
    """Two-thread barrier test: _mark_exited() running while _kill_once() is suspended must defer
    closing the Job handle until _terminate_windows finishes, without blocking the alive check.
    """
    import threading
    from types import SimpleNamespace

    from icode_computer_use.helper import process as proc_mod

    monkeypatch.setattr(proc_mod.sys, "platform", "win32")

    entered_open = threading.Event()
    release_open = threading.Event()
    events: list[tuple[object, ...]] = []

    monkeypatch.setattr(proc_mod, "_win_job_alive", lambda _job: False)
    monkeypatch.setattr(proc_mod, "_win_job_pids", lambda job: (4242,) if job == 22 else ())

    def fake_open_sync(pids: tuple[int, ...]) -> list[int]:
        entered_open.set()
        release_open.wait(timeout=3.0)
        return [303] if pids else []

    monkeypatch.setattr(proc_mod, "_win_open_sync_handles", fake_open_sync)
    monkeypatch.setattr(proc_mod, "_terminate_windows", lambda pid, job: events.append(("terminate", pid, job)))
    monkeypatch.setattr(proc_mod, "_win_close_handle", lambda h: events.append(("close", h)))

    popen = SimpleNamespace(poll=lambda: 0, stdin=None, stdout=None)
    cp = proc_mod.ChildProcess(
        pid=4242,
        start_time=0.0,
        _popen=popen,  # type: ignore[arg-type]
        _job=22,
    )

    thread_a = threading.Thread(target=cp._kill_once)
    thread_a.start()
    assert entered_open.wait(timeout=2.0)

    # Thread B observes exit while A holds the Job borrow; B must not block and must not close handle 22 yet.
    assert cp.alive is False
    assert cp._exited is True
    assert ("close", 22) not in events

    release_open.set()
    thread_a.join(timeout=2.0)
    assert ("terminate", 4242, 22) in events
    assert ("close", 22) in events
    assert events.index(("terminate", 4242, 22)) < events.index(("close", 22))
    assert events.count(("close", 22)) == 1
    # Late-opened sync handle after _exited=True must also be discarded cleanly rather than leaked.
    assert events.count(("close", 303)) == 1
    assert cp._win_rundown_handles == []


def test_win_handle_alive_treats_wait_failed_conservatively_as_alive(monkeypatch: pytest.MonkeyPatch) -> None:
    from types import SimpleNamespace

    from icode_computer_use.helper import _win32

    monkeypatch.setattr(_win32.sys, "platform", "win32")
    outcomes = iter([0, 0x00000102, 0xFFFFFFFF])
    monkeypatch.setattr(
        _win32, "_kernel32", lambda: SimpleNamespace(WaitForSingleObject=lambda _h, _ms: next(outcomes))
    )
    assert _win32.win_handle_alive(99) is False  # WAIT_OBJECT_0 -> exited
    assert _win32.win_handle_alive(99) is True  # WAIT_TIMEOUT -> alive
    assert _win32.win_handle_alive(99) is True  # WAIT_FAILED -> conservatively alive
    assert _win32.win_handle_alive(0) is False


async def test_failed_screenshot_blocks_stale_ref_even_when_view_id_omitted(tmp_path: Path) -> None:
    """After observe(screenshot) fails with not_found, both explicit and omitted view_id reject stale refs
    with zero act RPCs on the wire, while omitted view_id still works when a live view exists.
    """
    log_path = tmp_path / "wire.log"
    script = tmp_path / "helper_stale_ref.py"
    script.write_text(
        f"""
import json, sys
log = open({str(log_path)!r}, "a", encoding="utf-8")
for raw in sys.stdin:
    req = json.loads(raw)
    rid, m, params = req["id"], req["method"], req.get("params", {{}})
    log.write(m + "\\n")
    log.flush()
    if m == "hello":
        res = {{"protocol_version": 2, "capabilities": ["continuous_capture", "targeted_hid"], "state": {{"platform": "windows", "windows": []}}}}
        print(json.dumps({{"id": rid, "ok": True, "result": res}}), flush=True)
    elif m == "observe":
        if params.get("mode") == "screenshot" and params.get("window_id") == "w:missing":
            print(json.dumps({{"id": rid, "ok": False, "error": {{"code": "not_found", "message": "Target window was not found for screenshot."}}}}), flush=True)
        else:
            st = {{"platform": "windows", "target_window_id": "w:1001", "elements": [{{"ref": "e1", "role": "button", "name": "OK", "window_id": "w:1001"}}]}}
            print(json.dumps({{"id": rid, "ok": True, "result": {{"state": st}}}}), flush=True)
    elif m == "act":
        st = {{"platform": "windows", "target_window_id": "w:1001", "elements": [{{"ref": "e1", "role": "button", "name": "OK", "window_id": "w:1001"}}]}}
        print(json.dumps({{"id": rid, "ok": True, "result": {{"state": st, "steps": [{{"index": 1, "op": "click", "status": "ok"}}], "stop_reason": ""}}}}), flush=True)
    elif m == "shutdown":
        print(json.dumps({{"id": rid, "ok": True, "result": {{"shutdown": True}}}}), flush=True)
        break
log.close()
""",
        encoding="utf-8",
    )
    owner = Owner(("stale-ref", "session", ""), "session", 0.0)
    drv = HelperDriver(owner, ComputerConfig(), helper_argv=[sys.executable, str(script)])
    await drv.start()
    try:
        obs = await drv.observe(ObserveRequest("ui_tree", window_id="w:1001"))
        assert obs.state.view_id
        # Positive control: omitting view_id succeeds while a live view exists.
        ok = await drv.act([NormalizedStep("click", ref="e1")])
        assert ok.batch_complete and ok.state.view_id
        old_vid = ok.state.view_id

        # Failed screenshot clears published view.
        with pytest.raises(ComputerError) as nf:
            await drv.observe(ObserveRequest("screenshot", window_id="w:missing"))
        assert nf.value.code == "not_found"
        assert drv.peek_state() is None

        wire_before = log_path.read_text(encoding="utf-8").splitlines()
        # Both explicit old view_id and omitted view_id MUST fail with stale_ref and send 0 act RPCs.
        for step in (NormalizedStep("click", ref="e1", view_id=old_vid), NormalizedStep("click", ref="e1")):
            with pytest.raises(ComputerError) as stale:
                await drv.act([step])
            assert stale.value.code == "stale_ref"
        assert log_path.read_text(encoding="utf-8").splitlines() == wire_before
    finally:
        await drv.close()
    # Single-start contract: a closed HelperDriver must reject a second start() call.
    with pytest.raises(ComputerError, match="started once"):
        await drv.start()


def test_kill_once_terminates_before_closing_stdin_when_write_blocks(monkeypatch: pytest.MonkeyPatch) -> None:
    """Lock-contention simulation: a writer blocked on the UCRT stdin fd lock must not block _kill_once
    from reaching _terminate_windows; stdin closes only after exit is confirmed.
    """
    import subprocess
    import threading

    from icode_computer_use.helper import process as proc_mod

    monkeypatch.setattr(proc_mod.sys, "platform", "win32")
    fd_lock = threading.Lock()
    writer_entered = threading.Event()
    killed_ev = threading.Event()
    events: list[str] = []

    class _LockedStdin:
        def write(self, _data: bytes) -> int:
            with fd_lock:
                writer_entered.set()
                killed_ev.wait(timeout=3.0)
                raise OSError("Broken pipe after kill")

        def close(self) -> None:
            with fd_lock:
                events.append("stdin_close")

    class _FakePopen:
        def __init__(self) -> None:
            self.stdin = _LockedStdin()
            self.stdout = None
            self.alive = True

        def poll(self) -> int | None:
            return None if self.alive else 1

        def wait(self, timeout: float | None = None) -> int:
            if not killed_ev.wait(timeout=timeout):
                raise subprocess.TimeoutExpired("fake", timeout or 0.0)
            return 1

        def kill(self) -> None:
            self.alive = False
            killed_ev.set()

    popen = _FakePopen()

    def fake_terminate(_pid: int, _job: int | None) -> None:
        events.append("terminate")
        popen.alive = False
        killed_ev.set()

    monkeypatch.setattr(proc_mod, "_win_job_pids", lambda _j: ())
    monkeypatch.setattr(proc_mod, "_win_open_sync_handles", lambda _p: [])
    monkeypatch.setattr(proc_mod, "_win_job_alive", lambda _j: False)
    monkeypatch.setattr(proc_mod, "_terminate_windows", fake_terminate)
    monkeypatch.setattr(proc_mod, "_win_close_handle", lambda _h: None)

    cp = proc_mod.ChildProcess(pid=7777, start_time=0.0, _popen=popen, _job=33)  # type: ignore[arg-type]
    writer_err: list[OSError | ValueError] = []

    def writer() -> None:
        try:
            popen.stdin.write(b"x" * 65536)
        except (OSError, ValueError) as exc:
            writer_err.append(exc)

    t = threading.Thread(target=writer)
    t.start()
    assert writer_entered.wait(timeout=2.0)

    assert cp.terminate_tree_sync(timeout=0.2) is True
    t.join(timeout=2.0)
    assert not t.is_alive()
    assert writer_err and isinstance(writer_err[0], OSError)
    assert events == ["terminate", "stdin_close"]


def test_real_subprocess_full_stdin_pipe_terminates_without_deadlock(tmp_path: Path) -> None:
    """Real OS pipe test: child stops reading stdin, writer blocks on a full pipe, terminate_tree_sync
    must kill the child promptly and unblock the writer without waiting for child reads.
    """
    import threading
    import time

    from icode_computer_use.helper.process import spawn_helper

    script = tmp_path / "ignore_stdin.py"
    script.write_text("import time\ntime.sleep(30)\n", encoding="utf-8")
    proc = spawn_helper([sys.executable, str(script)], log_path=tmp_path / "stderr.log")
    writer_started = threading.Event()
    writer_done = threading.Event()
    writer_err: list[OSError | ValueError] = []

    def flood_stdin() -> None:
        writer_started.set()
        chunk = b"A" * 65536
        try:
            for _ in range(128):
                proc.stdin.write(chunk)
                proc.stdin.flush()
        except (OSError, ValueError) as exc:
            writer_err.append(exc)
        finally:
            writer_done.set()

    t = threading.Thread(target=flood_stdin, daemon=True)
    t.start()
    assert writer_started.wait(timeout=2.0)
    # Give the writer a brief moment to fill the OS pipe buffer and block in write().
    time.sleep(0.08)
    assert not writer_done.is_set(), "Expected writer to block on full OS pipe"

    t0 = time.monotonic()
    assert proc.terminate_tree_sync(timeout=0.5) is True
    elapsed = time.monotonic() - t0
    assert elapsed < 3.0, f"terminate_tree_sync stalled ({elapsed:.2f}s)"
    assert not proc.alive
    assert writer_done.wait(timeout=2.0)
    assert writer_err and isinstance(writer_err[0], (OSError, ValueError))


def test_queued_spawn_cancelled_before_start_releases_lease(tmp_path: Path) -> None:
    """Cancelling an event loop while _spawn_owned_sync is still queued in a busy executor must clear
    _spawn_inflight and release the desktop lease for the next event loop, while already-started spawns
    still reap late children.
    """
    import threading
    from concurrent.futures import ThreadPoolExecutor

    lease_dir = tmp_path / "lease-queued"
    cfg = ComputerConfig(lease_dir=str(lease_dir), start_timeout=5.0, close_timeout=1.0)
    script = tmp_path / "noop_helper.py"
    script.write_text("import time\ntime.sleep(5)\n", encoding="utf-8")
    drivers: list[HelperDriver] = []

    def factory(owner: Owner, config: ComputerConfig) -> HelperDriver:
        drv = HelperDriver(owner, config, helper_argv=[sys.executable, str(script)])
        drivers.append(drv)
        return drv

    reg = ComputerRegistry(factory=factory, config=cfg)
    blocker_started = threading.Event()
    blocker_release = threading.Event()

    def occupy_worker() -> None:
        blocker_started.set()
        blocker_release.wait(timeout=3.0)

    async def run_and_abort() -> None:
        loop = asyncio.get_running_loop()
        executor = ThreadPoolExecutor(max_workers=1)
        loop.set_default_executor(executor)
        asyncio.create_task(asyncio.to_thread(occupy_worker))
        while not blocker_started.is_set():
            await asyncio.sleep(0.005)
        asyncio.create_task(reg.run(Owner(("queued", "session", ""), "session", 0.0), lambda d: d.list_apps()))
        # Wait until driver has submitted _spawn_owned_sync to the busy 1-worker executor, then exit
        # asyncio.run() directly so loop shutdown cancels the queued task before the worker runs.
        for _ in range(100):
            if drivers and drivers[0]._spawn_inflight:
                break
            await asyncio.sleep(0.005)
        assert drivers and drivers[0]._spawn_inflight and not drivers[0]._spawn_started
        threading.Timer(0.2, blocker_release.set).start()

    asyncio.run(run_and_abort())
    drv = drivers[0]
    assert drv.pid is None
    assert drv.is_open is False
    assert drv._spawn_done.is_set()
    assert not reg._quota
    reg.terminate_all_sync()

    # A new event loop with a different owner must acquire the desktop without lease_busy.
    async def next_owner() -> None:
        reg.configure(factory=lambda _o, _c: FakeDriver(), config=cfg)
        await reg.run(Owner(("next", "session", ""), "session", 0.0), lambda d: d.list_apps())
        await reg.close(("next", "session", ""))

    asyncio.run(next_owner())


def test_cross_loop_queued_spawn_teardown_and_gc_never_deadlock_or_leak_tasks(tmp_path: Path) -> None:
    """Repeating queued-spawn loop teardown + GC across loops must leave zero pending close tasks,
    zero unraisable exceptions, and never deadlock when _run_close receives GeneratorExit during GC.
    """
    import gc
    import threading
    from concurrent.futures import ThreadPoolExecutor

    lease_dir = tmp_path / "lease-gc"
    cfg = ComputerConfig(lease_dir=str(lease_dir), start_timeout=5.0, close_timeout=1.0)
    script = tmp_path / "noop_gc_helper.py"
    script.write_text("import time\ntime.sleep(5)\n", encoding="utf-8")

    def _run_cycle(idx: int) -> None:
        drivers: list[HelperDriver] = []

        def factory(owner: Owner, config: ComputerConfig) -> HelperDriver:
            drv = HelperDriver(owner, config, helper_argv=[sys.executable, str(script)])
            drivers.append(drv)
            return drv

        reg = ComputerRegistry(factory=factory, config=cfg)
        started = threading.Event()
        release = threading.Event()

        def occupy() -> None:
            started.set()
            release.wait(timeout=2.0)

        async def run_once() -> None:
            loop = asyncio.get_running_loop()
            loop.set_default_executor(ThreadPoolExecutor(max_workers=1))
            asyncio.create_task(asyncio.to_thread(occupy))
            while not started.is_set():
                await asyncio.sleep(0.005)
            asyncio.create_task(reg.run(Owner((f"q-{idx}", "session", ""), "session", 0.0), lambda d: d.list_apps()))
            for _ in range(100):
                if drivers and drivers[0]._spawn_inflight:
                    break
                await asyncio.sleep(0.005)
            threading.Timer(0.05, release.set).start()

        asyncio.run(run_once())
        assert not reg._quota
        reg.terminate_all_sync()
        gc.collect()

    for i in range(6):
        _run_cycle(i)

    # Direct GeneratorExit probe: closing an abandoned _run_close coroutine must NOT await or submit to executor.
    reg_probe = ComputerRegistry(factory=lambda _o, _c: FakeDriver(close_delay=5.0), config=cfg)
    inst_drv = FakeDriver(close_delay=5.0)
    inst_drv._open = True
    from icode_computer_use.runtime import _Instance

    inst = _Instance(Owner(("gc-probe", "session", ""), "session", 0.0), inst_drv)
    coro = reg_probe._run_close(inst)
    # Prime coroutine past first await point via a temporary loop, then close it directly with GeneratorExit.
    loop = asyncio.new_event_loop()
    try:
        task = loop.create_task(coro)
        loop.run_until_complete(asyncio.sleep(0.01))
        assert not task.done()
        # Closing the coroutine directly injects GeneratorExit; must return cleanly without RuntimeError/deadlock.
        coro.close()
        task._log_destroy_pending = False  # type: ignore[attr-defined]
    finally:
        loop.close()


async def test_async_terminate_tree_skips_win_pid_fallback_if_exited_while_queued(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """If the helper exits naturally and _mark_exited() closes the Job while _kill_once is queued in
    ThreadPoolExecutor, _kill_once must re-check _exited, skip _terminate_windows/taskkill, and return False.
    """
    import threading
    from concurrent.futures import ThreadPoolExecutor
    from types import SimpleNamespace

    from icode_computer_use.helper import process as proc_mod

    monkeypatch.setattr(proc_mod.sys, "platform", "win32")
    terminated: list[tuple[int, int | None]] = []
    closed_handles: list[int] = []
    job_alive_flag = True
    poll_rc: int | None = None

    monkeypatch.setattr(proc_mod, "_win_job_alive", lambda _job: job_alive_flag)
    monkeypatch.setattr(proc_mod, "_win_job_pids", lambda _job: ())
    monkeypatch.setattr(proc_mod, "_win_open_sync_handles", lambda _pids: [])
    monkeypatch.setattr(proc_mod, "_terminate_windows", lambda pid, job: terminated.append((pid, job)))
    monkeypatch.setattr(proc_mod, "_win_close_handle", closed_handles.append)

    popen = SimpleNamespace(poll=lambda: poll_rc, stdin=None, stdout=None, kill=lambda: None, wait=lambda **_kw: 0)
    cp = proc_mod.ChildProcess(pid=8888, start_time=0.0, _popen=popen, _job=44)  # type: ignore[arg-type]

    loop = asyncio.get_running_loop()
    old_exec = getattr(loop, "_default_executor", None)
    executor = ThreadPoolExecutor(max_workers=1)
    loop.set_default_executor(executor)
    blocker_started = threading.Event()
    blocker_release = threading.Event()

    def block_worker() -> None:
        blocker_started.set()
        blocker_release.wait(timeout=3.0)

    try:
        busy = asyncio.create_task(asyncio.to_thread(block_worker))
        while not blocker_started.is_set():
            await asyncio.sleep(0.005)
        # Child is still alive when terminate_tree() queues _kill_once on the busy single-worker executor.
        term_task = asyncio.create_task(cp.terminate_tree(timeout=0.2))
        await asyncio.sleep(0.02)

        # Child exits naturally before _kill_once starts; alive check commits _exited=True and closes Job 44.
        poll_rc = 0
        job_alive_flag = False
        assert cp.alive is False
        assert cp._exited is True
        assert closed_handles == [44]

        # Release executor so queued _kill_once runs; it must NOT invoke _terminate_windows or report forced kill.
        blocker_release.set()
        killed = await term_task
        await busy
        assert killed is False
        assert terminated == []
    finally:
        blocker_release.set()
        executor.shutdown(wait=True)
        if old_exec is not None:
            loop.set_default_executor(old_exec)
        else:
            loop.set_default_executor(ThreadPoolExecutor())


@pytest.mark.parametrize(
    ("mode", "expected_present", "expected_absent"),
    [
        (
            "confirmed",
            ["input release confirmed", "helper was closed and desktop lease released."],
            ["held-input release unconfirmed"],
        ),
        ("failed", ["Failed to release held inputs: left_mouse", "Do not replay"], ["held-input release unconfirmed"]),
        ("unknown", ["without confirming clean shutdown/input release", "Do not replay"], ["input release confirmed"]),
        (
            "confirmed_slow",
            ["input release confirmed", "still settling", "Do not replay"],
            ["held-input release unconfirmed", "Input release was…"],
        ),
    ],
)
async def test_followup_screenshot_timeout_matches_shutdown_report_across_three_states(
    tmp_path: Path, mode: str, expected_present: list[str], expected_absent: list[str]
) -> None:
    """computer_act(..., screenshot=True) follow-up screenshot timeout must truthfully reflect confirmed,
    failed (preserving left_mouse without 200-char truncation), and unknown shutdown reports.
    """
    from chrys.extensions import ToolContext
    from icode_computer_use import adapter

    script = tmp_path / f"followup_{mode}.py"
    script.write_text(
        f"""
import json, sys, time
MODE = {mode!r}
for raw in sys.stdin:
    req = json.loads(raw)
    rid, m, params = req["id"], req["method"], req.get("params", {{}})
    if m == "hello":
        res = {{"protocol_version": 2, "capabilities": ["continuous_capture", "targeted_hid"], "state": {{"platform": "windows", "windows": []}}}}
        print(json.dumps({{"id": rid, "ok": True, "result": res}}), flush=True)
    elif m == "observe":
        if params.get("mode") == "screenshot":
            continue  # hang follow-up screenshot until op_timeout
        st = {{"platform": "windows", "target_window_id": "w:1001", "elements": [{{"ref": "e1", "role": "button", "name": "OK", "window_id": "w:1001"}}]}}
        print(json.dumps({{"id": rid, "ok": True, "result": {{"state": st}}}}), flush=True)
    elif m == "act":
        st = {{"platform": "windows", "target_window_id": "w:1001", "elements": [{{"ref": "e1", "role": "button", "name": "OK", "window_id": "w:1001"}}]}}
        print(json.dumps({{"id": rid, "ok": True, "result": {{"state": st, "steps": [{{"index": 1, "op": "click", "status": "ok"}}], "stop_reason": ""}}}}), flush=True)
    elif m == "cancel":
        print(json.dumps({{"id": rid, "ok": True, "result": {{"cancelled": True}}}}), flush=True)
    elif m == "shutdown":
        if MODE == "confirmed":
            print(json.dumps({{"id": rid, "ok": True, "result": {{"shutdown": True}}}}), flush=True)
            break
        if MODE == "failed":
            print(json.dumps({{"id": rid, "ok": False, "error": {{"code": "unavailable", "message": "Failed to release held inputs: left_mouse"}}}}), flush=True)
            break
        if MODE == "confirmed_slow":
            print(json.dumps({{"id": rid, "ok": True, "result": {{"shutdown": True}}}}), flush=True)
            time.sleep(5.0)
            break
        time.sleep(5.0)
""",
        encoding="utf-8",
    )
    cfg = ComputerConfig(
        lease_dir=str(tmp_path / f"lease-{mode}"),
        session_idle_seconds=0.0,
        op_timeout=0.25,
        close_timeout=0.45,
    )
    adapter.configure_driver_factory(
        lambda owner, c: HelperDriver(owner, c, helper_argv=[sys.executable, str(script)]), cfg
    )
    ctx = ToolContext.for_testing(
        tmp_path,
        data_dir=tmp_path / "data",
        session_data_dir=tmp_path / "session",
        session_id=f"s-fu-{mode}",
        invocation_type="turn",
    )
    try:
        await adapter.computer_observe(ctx, mode="ui_tree")
        out = await adapter.computer_act(ctx, [{"op": "click", "ref": "e1"}], screenshot=True)
        assert isinstance(out, str)
        assert "[RESULT] batch_complete=true ok=1/1" in out
        for needle in expected_present:
            assert needle in out, f"Missing {needle!r} in:\n{out}"
        for forbidden in expected_absent:
            assert forbidden not in out, f"Unexpected {forbidden!r} in:\n{out}"
    finally:
        adapter.reset_runtime_for_testing()


@pytest.mark.asyncio
async def test_run_sync_falls_back_inline_when_executor_shut_down(monkeypatch: pytest.MonkeyPatch) -> None:
    """Cleanup off-loop helper runs normally in worker thread and falls back inline on executor RuntimeError."""
    import threading

    from icode_computer_use import shutdown as sd

    loop_tid = threading.get_ident()
    normal_tid = await sd.run_sync(threading.get_ident)
    assert normal_tid != loop_tid

    async def _shutdown_executor(*_args: object, **_kwargs: object) -> object:
        raise RuntimeError("cannot schedule new futures after shutdown")

    monkeypatch.setattr(sd.asyncio, "to_thread", _shutdown_executor)
    fallback_tid = await sd.run_sync(threading.get_ident)
    assert fallback_tid == loop_tid
