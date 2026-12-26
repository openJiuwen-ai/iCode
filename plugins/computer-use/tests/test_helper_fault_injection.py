# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Real ``HelperDriver`` + ``ComputerRegistry`` fault-injection tests (P0-1, P0-2, lease security, frame caps).

Unlike ``FakeDriver`` tests, these exercise the real ``HelperDriver`` state machine against a
controllable fake ``ChildProcess`` so failed kills, late-arriving ``to_thread`` spawns, oversized
JSONL frames, and lease retention are verified directly.
"""

from __future__ import annotations

import asyncio
import io
import json
import threading
from pathlib import Path
from typing import Any

import pytest
from icode_computer_use.helper import driver as driver_mod
from icode_computer_use.helper.driver import HelperDriver
from icode_computer_use.policy import ComputerConfig, Owner
from icode_computer_use.protocol import ComputerError, NormalizedStep, ObserveRequest
from icode_computer_use.runtime import ComputerRegistry, DesktopLease


class _ControllableChildProcess:
    """In-memory stand-in for ``ChildProcess`` that can simulate unkillable processes & blocked spawns."""

    def __init__(self, *, pid: int = 77777, refuse_kill: bool = False, reply_hello: bool = True) -> None:
        self.pid = pid
        self.start_time = 0.0
        self.refuse_kill = refuse_kill
        self._alive = True
        self.terminate_calls = 0
        self.stdout_closed = False
        self.wire_methods: list[str] = []
        self.sent_lines: list[bytes] = []
        self._reply_lines: list[bytes] = []
        self._cond = threading.Condition()
        self.stdin = _CallbackWriter(self._on_write, reply_hello=reply_hello)
        self.stdout = _CondReader(self._cond, self._reply_lines)

    def _on_write(self, line: bytes, *, reply_hello: bool) -> None:
        try:
            req = json.loads(line.decode("utf-8"))
        except UnicodeDecodeError, json.JSONDecodeError:
            return
        req_id = req.get("id", 0)
        method = str(req.get("method", ""))
        self.sent_lines.append(line)
        self.wire_methods.append(method)
        if method == "hello" and reply_hello:
            self.push_line(
                json.dumps({"id": req_id, "ok": True, "result": {"state": {"platform": "test"}}}).encode() + b"\n"
            )
        elif method == "cancel":
            self.push_line(
                json.dumps({"id": req_id, "ok": True, "result": {"cancelled": True, "had_active": True}}).encode()
                + b"\n"
            )
        elif method == "shutdown" and not self.refuse_kill:
            self.push_line(json.dumps({"id": req_id, "ok": True, "result": {"shutdown": True}}).encode() + b"\n")
            self._alive = False
            self.push_eof()

    def push_line(self, data: bytes) -> None:
        with self._cond:
            self._reply_lines.append(data)
            self._cond.notify_all()

    def push_eof(self) -> None:
        with self._cond:
            self._reply_lines.append(b"")
            self._cond.notify_all()

    @property
    def alive(self) -> bool:
        return self._alive

    async def wait_for_exit(self, *, timeout: float = 1.0) -> bool:
        await asyncio.sleep(min(timeout, 0.02))
        return not self._alive

    def terminate_tree_sync(self, *, timeout: float = 3.0) -> None:
        self.terminate_calls += 1
        if not self.refuse_kill:
            self._alive = False
            self.push_eof()

    async def terminate_tree(self, *, timeout: float = 3.0) -> None:
        self.terminate_tree_sync(timeout=timeout)

    def close_stdout(self) -> None:
        self.stdout_closed = True


class _CallbackWriter(io.RawIOBase):
    def __init__(self, cb: Any, *, reply_hello: bool) -> None:
        self._cb = cb
        self._reply_hello = reply_hello
        self._buf = bytearray()

    def write(self, b: Any) -> int:
        data = bytes(b)
        self._buf.extend(data)
        while b"\n" in self._buf:
            idx = self._buf.index(b"\n")
            line = bytes(self._buf[: idx + 1])
            del self._buf[: idx + 1]
            self._cb(line, reply_hello=self._reply_hello)
        return len(data)


class _CondReader(io.RawIOBase):
    def __init__(self, cond: threading.Condition, queue: list[bytes]) -> None:
        self._cond = cond
        self._queue = queue
        self._eof = False

    def readline(self, size: int | None = -1) -> bytes:
        with self._cond:
            while not self._queue and not self._eof:
                self._cond.wait(timeout=0.5)
            if not self._queue:
                return b""
            chunk = self._queue.pop(0)
            if chunk == b"":
                self._eof = True
                return b""
            if size is not None and size > 0 and len(chunk) > size:
                self._queue.insert(0, chunk[size:])
                return chunk[:size]
            return chunk


async def test_p0_1_failed_kill_keeps_is_open_true_and_retains_desktop_lease(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Reproduces P0-1: if terminate fails and OS proc stays alive, HelperDriver.is_open stays True and lease stays held."""
    fake_proc = _ControllableChildProcess(refuse_kill=True)
    monkeypatch.setattr(driver_mod, "spawn_helper", lambda argv, log_path: fake_proc)

    lease_dir = tmp_path / "lease"
    cfg = ComputerConfig(
        helper_path=str(tmp_path / "fake.exe"),
        lease_dir=str(lease_dir),
        close_timeout=0.2,
        session_idle_seconds=0.0,
    )
    (tmp_path / "fake.exe").write_bytes(b"")

    holder_driver: list[HelperDriver] = []

    def factory(owner: Owner, config: ComputerConfig) -> HelperDriver:
        drv = HelperDriver(owner, config)
        holder_driver.append(drv)
        return drv

    reg = ComputerRegistry(factory=factory, config=cfg)
    owner = Owner(("s1", "session", ""), "session", 0.0)
    await reg.run(owner, lambda d: d.release_held_inputs() if False else asyncio.sleep(0))
    drv = holder_driver[0]
    assert drv.is_open is True

    with pytest.raises(ComputerError) as exc:
        await reg.close(owner.key)
    assert exc.value.code == "unavailable"
    assert fake_proc.alive is True
    assert drv.is_open is True  # MUST NOT be masked by _closing!

    # Desktop lease MUST remain held so no second contender can acquire the desktop!
    contender = DesktopLease(lease_dir)
    with pytest.raises(ComputerError) as lease_exc:
        contender.acquire("contender")
    assert lease_exc.value.code == "lease_busy"

    # Once kill is allowed to succeed, retry closes cleanly and releases the lease.
    fake_proc.refuse_kill = False
    assert await reg.close(owner.key) is True
    assert drv.is_open is False
    contender.acquire("contender")
    assert contender.held
    contender.release()


async def test_p0_2_cancelled_start_reaps_late_spawn_and_close_blocks_contender(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Reproduces P0-2: cancelling start() or calling close() during slow to_thread(spawn_helper) reaps late proc and holds lease."""
    spawn_entered = threading.Event()
    release_spawn = threading.Event()
    late_proc = _ControllableChildProcess(pid=88888, refuse_kill=False)

    def slow_spawn(_argv: list[str], *, log_path: Path) -> Any:
        spawn_entered.set()
        release_spawn.wait(timeout=5.0)
        return late_proc

    monkeypatch.setattr(driver_mod, "spawn_helper", slow_spawn)
    (tmp_path / "fake.exe").write_bytes(b"")
    lease_dir = tmp_path / "lease"
    cfg = ComputerConfig(
        helper_path=str(tmp_path / "fake.exe"),
        lease_dir=str(lease_dir),
        close_timeout=2.0,
        session_idle_seconds=0.0,
    )
    reg = ComputerRegistry(factory=lambda o, c: HelperDriver(o, c), config=cfg)
    owner = Owner(("s2", "session", ""), "session", 0.0)

    start_task = asyncio.create_task(reg.run(owner, lambda _d: asyncio.sleep(0)))
    for _ in range(100):
        if spawn_entered.is_set():
            break
        await asyncio.sleep(0.01)
    assert spawn_entered.is_set()

    # Cancel start while spawn_helper is still blocked in worker thread.
    start_task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await start_task

    # While spawn_helper has not returned yet, contender MUST NOT acquire lease!
    contender = DesktopLease(lease_dir)
    with pytest.raises(ComputerError) as exc:
        contender.acquire("contender-during-spawn")
    assert exc.value.code == "lease_busy"

    # Now let the late spawn return -> reaper MUST kill it and only THEN release lease!
    release_spawn.set()
    for _ in range(100):
        if late_proc.terminate_calls >= 1 and not late_proc.alive:
            break
        await asyncio.sleep(0.02)
    assert late_proc.terminate_calls >= 1
    assert late_proc.alive is False

    # Wait briefly for registry close task to finish releasing lease.
    for _ in range(100):
        try:
            contender.acquire("contender-after-reap")
            break
        except ComputerError:
            await asyncio.sleep(0.02)
    assert contender.held
    contender.release()


async def test_oversized_jsonl_frame_terminates_helper_safely(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    fake_proc = _ControllableChildProcess(refuse_kill=False)
    monkeypatch.setattr(driver_mod, "spawn_helper", lambda argv, log_path: fake_proc)
    monkeypatch.setattr(driver_mod, "MAX_RPC_LINE_BYTES", 256)
    (tmp_path / "fake.exe").write_bytes(b"")

    owner = Owner(("s3", "session", ""), "session", 0.0)
    cfg = ComputerConfig(helper_path=str(tmp_path / "fake.exe"), session_idle_seconds=0.0)
    drv = HelperDriver(owner, cfg)
    await drv.start()

    req_task = asyncio.create_task(drv.list_apps())
    await asyncio.sleep(0.02)
    fake_proc.push_line(b"x" * 512 + b"\n")
    with pytest.raises(ComputerError) as exc:
        await req_task
    assert exc.value.code == "unavailable"
    assert fake_proc.terminate_calls >= 1
    await drv.close()


async def test_recoverable_oversize_observe_error_keeps_helper_alive_for_list_apps(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """When native helper caps an oversize observe reply into a small same-ID error, list_apps still succeeds."""
    fake_proc = _ControllableChildProcess(refuse_kill=False)
    monkeypatch.setattr(driver_mod, "spawn_helper", lambda argv, log_path: fake_proc)
    (tmp_path / "fake.exe").write_bytes(b"")

    owner = Owner(("s-oversize-ok", "session", ""), "session", 0.0)
    cfg = ComputerConfig(helper_path=str(tmp_path / "fake.exe"), session_idle_seconds=0.0)
    drv = HelperDriver(owner, cfg)
    await drv.start()

    obs_task = asyncio.create_task(drv.observe(ObserveRequest(mode="screenshot")))
    await asyncio.sleep(0.02)
    req_id = json.loads(fake_proc.sent_lines[-1])["id"]
    fake_proc.push_line(
        json.dumps(
            {
                "id": req_id,
                "ok": False,
                "error": {
                    "code": "unavailable",
                    "message": "Response exceeded maximum 32 MiB frame size; resize the window or capture a smaller region.",
                },
            }
        ).encode()
        + b"\n"
    )
    with pytest.raises(ComputerError) as exc:
        await obs_task
    assert exc.value.code == "unavailable"
    assert "region" in exc.value.message
    assert drv.is_open and fake_proc.terminate_calls == 0

    list_task = asyncio.create_task(drv.list_apps())
    await asyncio.sleep(0.02)
    list_id = json.loads(fake_proc.sent_lines[-1])["id"]
    fake_proc.push_line(
        json.dumps({"id": list_id, "ok": True, "result": {"state": {"platform": "windows"}, "windows": []}}).encode()
        + b"\n"
    )
    listed = await list_task
    assert listed.state.platform == "windows"
    await drv.close()


async def test_timeout_error_honestly_reports_whether_helper_closed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Timeout text must reflect real settlement: never claim 'helper was closed' when kill failed."""
    unkillable = _ControllableChildProcess(pid=70001, refuse_kill=True)
    monkeypatch.setattr(driver_mod, "spawn_helper", lambda argv, log_path: unkillable)
    (tmp_path / "fake.exe").write_bytes(b"")

    cfg = ComputerConfig(
        helper_path=str(tmp_path / "fake.exe"),
        lease_dir=str(tmp_path / "lease-to"),
        op_timeout=0.08,
        close_timeout=0.15,
        session_idle_seconds=0.0,
    )
    reg = ComputerRegistry(factory=lambda o, c: HelperDriver(o, c), config=cfg)
    owner = Owner(("s-timeout", "session", ""), "session", 0.0)

    # list_apps is never answered by _ControllableChildProcess -> hits op_timeout!
    with pytest.raises(ComputerError) as exc:
        await reg.run(owner, lambda d: d.list_apps())
    assert exc.value.code == "timeout"
    assert any(
        phrase in exc.value.message
        for phrase in ("still settling", "still be running", "did not confirm exit", "remains reserved")
    )
    assert "helper was closed and held inputs released" not in exc.value.message
    assert unkillable.alive is True

    unkillable.refuse_kill = False
    try:
        await reg.close(owner.key)
    except ComputerError as close_exc:
        assert close_exc.code == "unavailable"
        assert "without confirming clean shutdown/input release" in close_exc.message
    assert unkillable.alive is False


async def test_cancelled_act_sends_cancel_first_without_ordinary_release_and_poisons_helper(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Reproduces P0: cancelling an in-flight ``act`` sends ``cancel`` before ``shutdown``, skips ordinary
    ``release_held_inputs``, and poisons/closes the helper so the next call spawns fresh.
    """
    spawned: list[_ControllableChildProcess] = []

    def make_proc(_argv: list[str], *, log_path: Path) -> Any:
        proc = _ControllableChildProcess(pid=71000 + len(spawned), refuse_kill=False)
        spawned.append(proc)
        return proc

    monkeypatch.setattr(driver_mod, "spawn_helper", make_proc)
    (tmp_path / "fake.exe").write_bytes(b"")
    cfg = ComputerConfig(
        helper_path=str(tmp_path / "fake.exe"),
        lease_dir=str(tmp_path / "lease-cancel-act"),
        close_timeout=1.0,
        session_idle_seconds=0.0,
    )
    reg = ComputerRegistry(factory=lambda o, c: HelperDriver(o, c), config=cfg)
    owner = Owner(("s-cancel-act", "session", ""), "session", 0.0)

    task = asyncio.create_task(
        reg.run(
            owner,
            lambda d: d.act([NormalizedStep("wait", timeout_ms=15000)]),
            release_inputs_after=True,
        )
    )
    for _ in range(100):
        if spawned and "act" in spawned[0].wire_methods:
            break
        await asyncio.sleep(0.01)
    assert len(spawned) == 1
    assert "act" in spawned[0].wire_methods

    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    for _ in range(100):
        if not spawned[0].alive:
            break
        await asyncio.sleep(0.02)
    assert spawned[0].alive is False

    wire = spawned[0].wire_methods
    assert "cancel" in wire, f"Expected cancel on wire, got {wire}"
    assert "shutdown" in wire, f"Expected shutdown on wire, got {wire}"
    assert wire.index("cancel") < wire.index("shutdown"), f"cancel must precede shutdown: {wire}"
    assert "release_held_inputs" not in wire, f"ordinary release_held_inputs must not queue ahead of cancel: {wire}"

    # Next operation MUST spawn a fresh helper instance.
    await reg.run(owner, lambda _d: asyncio.sleep(0))
    assert len(spawned) == 2
    await reg.close(owner.key)


async def test_cancelled_app_and_clipboard_poison_helper_and_send_cancel_first(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Reproduces P0 non-act cancel: cancelling ``app`` or ``clipboard`` poisons helper and sends cancel-first."""
    spawned: list[_ControllableChildProcess] = []

    def make_proc(_argv: list[str], *, log_path: Path) -> Any:
        proc = _ControllableChildProcess(pid=72000 + len(spawned), refuse_kill=False)
        spawned.append(proc)
        return proc

    monkeypatch.setattr(driver_mod, "spawn_helper", make_proc)
    (tmp_path / "fake.exe").write_bytes(b"")
    cfg = ComputerConfig(
        helper_path=str(tmp_path / "fake.exe"),
        lease_dir=str(tmp_path / "lease-cancel-other"),
        close_timeout=1.0,
        session_idle_seconds=0.0,
    )
    reg = ComputerRegistry(factory=lambda o, c: HelperDriver(o, c), config=cfg)
    owner = Owner(("s-cancel-other", "session", ""), "session", 0.0)

    for method_name, call in (
        ("app", lambda d: d.app(action="open", app_id="notepad")),
        ("clipboard", lambda d: d.clipboard(action="read")),
    ):
        before = len(spawned)
        task = asyncio.create_task(reg.run(owner, call))
        for _ in range(100):
            if len(spawned) > before and method_name in spawned[-1].wire_methods:
                break
            await asyncio.sleep(0.01)
        proc = spawned[-1]
        assert method_name in proc.wire_methods
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        for _ in range(100):
            if not proc.alive:
                break
            await asyncio.sleep(0.02)
        assert proc.alive is False
        assert "cancel" in proc.wire_methods
        assert "release_held_inputs" not in proc.wire_methods

    await reg.run(owner, lambda _d: asyncio.sleep(0))
    assert len(spawned) == 3
    await reg.close(owner.key)


async def test_p1_3_closing_background_reaper_releases_lease_on_later_exit_and_late_spawn(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Reproduces P1-3: if kill fails initially or slow spawn outlives close_timeout, background reaper releases lease."""
    # Case A: kill fails initially, then process exits later on its own without retry close().
    fake_proc = _ControllableChildProcess(pid=73001, refuse_kill=True)
    logs: list[Path] = []

    def spawn(argv: list[str], log_path: Path) -> _ControllableChildProcess:
        log_path.write_text("fixture", encoding="utf-8")
        logs.append(log_path)
        return fake_proc

    monkeypatch.setattr(driver_mod, "spawn_helper", spawn)
    (tmp_path / "fake.exe").write_bytes(b"")
    lease_dir = tmp_path / "lease-reaper-a"
    cfg = ComputerConfig(
        helper_path=str(tmp_path / "fake.exe"),
        lease_dir=str(lease_dir),
        close_timeout=0.1,
        session_idle_seconds=0.0,
    )
    reg = ComputerRegistry(factory=lambda o, c: HelperDriver(o, c), config=cfg)
    owner = Owner(("s-reap-a", "session", ""), "session", 0.0)
    await reg.run(owner, lambda _d: asyncio.sleep(0))

    with pytest.raises(ComputerError) as exc:
        await reg.close(owner.key)
    assert exc.value.code == "unavailable"

    contender = DesktopLease(lease_dir)
    with pytest.raises(ComputerError) as busy:
        contender.acquire("contender")
    assert busy.value.code == "lease_busy"

    # Process now exits on its own -> background reaper MUST release lease automatically!
    fake_proc._alive = False
    fake_proc.push_eof()
    for _ in range(100):
        try:
            contender.acquire("contender-after-natural-exit")
            break
        except ComputerError:
            await asyncio.sleep(0.02)
    assert contender.held
    contender.release()

    assert fake_proc.stdout_closed
    assert not logs[0].exists() and not logs[0].parent.exists()
    assert not await reg.close(owner.key)

    # Case B: slow spawn outlives close_timeout + terminate_sync wait, then returns & reaps later.
    spawn_entered = threading.Event()
    release_spawn = threading.Event()
    late_proc = _ControllableChildProcess(pid=73002, refuse_kill=False)

    def slow_spawn(_argv: list[str], *, log_path: Path) -> Any:
        spawn_entered.set()
        release_spawn.wait(timeout=5.0)
        return late_proc

    monkeypatch.setattr(driver_mod, "spawn_helper", slow_spawn)
    lease_dir_b = tmp_path / "lease-reaper-b"
    cfg_b = ComputerConfig(
        helper_path=str(tmp_path / "fake.exe"),
        lease_dir=str(lease_dir_b),
        close_timeout=0.05,
        session_idle_seconds=0.0,
    )
    reg_b = ComputerRegistry(factory=lambda o, c: HelperDriver(o, c), config=cfg_b)
    owner_b = Owner(("s-reap-b", "session", ""), "session", 0.0)
    start_task = asyncio.create_task(reg_b.run(owner_b, lambda _d: asyncio.sleep(0)))
    for _ in range(100):
        if spawn_entered.is_set():
            break
        await asyncio.sleep(0.01)
    assert spawn_entered.is_set()

    start_task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await start_task

    await asyncio.sleep(0.15)
    contender_b = DesktopLease(lease_dir_b)
    with pytest.raises(ComputerError) as busy_b:
        contender_b.acquire("contender-b-while-blocked")
    assert busy_b.value.code == "lease_busy"

    release_spawn.set()
    for _ in range(150):
        try:
            contender_b.acquire("contender-b-after-late-reap")
            break
        except ComputerError:
            await asyncio.sleep(0.02)
    assert late_proc.alive is False
    assert contender_b.held
    contender_b.release()


async def test_p1_1_explicit_registry_close_concurrent_with_act_sends_cancel_first_without_ordinary_release(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Reproduces P1-1: explicit ``reg.close()`` during an active ``act`` must send ``cancel`` before ``shutdown``
    with NO ordinary ``release_held_inputs`` queued behind ``act``.
    """
    proc = _ControllableChildProcess(pid=74001, refuse_kill=False)
    monkeypatch.setattr(driver_mod, "spawn_helper", lambda argv, log_path: proc)
    (tmp_path / "fake.exe").write_bytes(b"")
    cfg = ComputerConfig(
        helper_path=str(tmp_path / "fake.exe"),
        lease_dir=str(tmp_path / "lease-p1-1"),
        close_timeout=1.0,
        session_idle_seconds=0.0,
    )
    reg = ComputerRegistry(factory=lambda o, c: HelperDriver(o, c), config=cfg)
    owner = Owner(("s-p1-1", "session", ""), "session", 0.0)

    act_task = asyncio.create_task(
        reg.run(owner, lambda d: d.act([NormalizedStep("wait", timeout_ms=15000)]), release_inputs_after=True)
    )
    for _ in range(100):
        if "act" in proc.wire_methods:
            break
        await asyncio.sleep(0.01)
    assert "act" in proc.wire_methods

    closed = await reg.close(owner.key)
    assert closed is True
    with pytest.raises(ComputerError):
        await act_task

    wire = proc.wire_methods
    assert "cancel" in wire, f"Expected cancel on wire, got {wire}"
    assert "shutdown" in wire, f"Expected shutdown on wire, got {wire}"
    assert wire.index("cancel") < wire.index("shutdown"), f"cancel must precede shutdown: {wire}"
    assert "release_held_inputs" not in wire, f"ordinary release_held_inputs must not queue ahead of cancel: {wire}"


async def test_p1_2_post_act_release_timeout_sends_cancel_first_on_poisoned_close(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Reproduces P1-2: if post-act ``release_held_inputs`` itself hangs and times out, poisoned close MUST send ``cancel``."""
    from icode_computer_use import runtime as runtime_mod

    class _ActOkReleaseHangsProc(_ControllableChildProcess):
        def _on_write(self, line: bytes, *, reply_hello: bool) -> None:
            try:
                req = json.loads(line.decode("utf-8"))
            except UnicodeDecodeError, json.JSONDecodeError:
                return
            req_id = req.get("id", 0)
            method = str(req.get("method", ""))
            if method == "act":
                self.wire_methods.append(method)
                self.push_line(
                    json.dumps(
                        {
                            "id": req_id,
                            "ok": True,
                            "result": {
                                "state": {"platform": "test"},
                                "steps": [{"index": 1, "op": "wait", "status": "ok"}],
                                "stop_reason": "",
                                "warning": "",
                                "total_steps": 1,
                            },
                        }
                    ).encode()
                    + b"\n"
                )
                return
            super()._on_write(line, reply_hello=reply_hello)

    proc = _ActOkReleaseHangsProc(pid=74002, refuse_kill=False)
    monkeypatch.setattr(driver_mod, "spawn_helper", lambda argv, log_path: proc)
    monkeypatch.setattr(runtime_mod, "_RELEASE_INPUTS_TIMEOUT_SECONDS", 0.08)
    (tmp_path / "fake.exe").write_bytes(b"")
    cfg = ComputerConfig(
        helper_path=str(tmp_path / "fake.exe"),
        lease_dir=str(tmp_path / "lease-p1-2"),
        close_timeout=1.0,
        session_idle_seconds=0.0,
    )
    reg = ComputerRegistry(factory=lambda o, c: HelperDriver(o, c), config=cfg)
    owner = Owner(("s-p1-2", "session", ""), "session", 0.0)

    await reg.run(owner, lambda d: d.act([NormalizedStep("wait", timeout_ms=50)]), release_inputs_after=True)
    for _ in range(100):
        if not proc.alive:
            break
        await asyncio.sleep(0.02)
    assert proc.alive is False
    wire = proc.wire_methods
    assert wire == ["hello", "act", "release_held_inputs", "cancel", "shutdown"], f"Unexpected wire: {wire}"


async def test_cluster1_cancelled_act_before_write_lock_never_lands_after_cancel(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Reproduces P1-1 (round 5): cancelled act blocked before ``_write_line`` MUST NOT land on wire after ``cancel``."""
    proc = _ControllableChildProcess(pid=75001, refuse_kill=False)
    monkeypatch.setattr(driver_mod, "spawn_helper", lambda argv, log_path: proc)
    (tmp_path / "fake.exe").write_bytes(b"")
    cfg = ComputerConfig(
        helper_path=str(tmp_path / "fake.exe"),
        lease_dir=str(tmp_path / "lease-late-write"),
        close_timeout=1.0,
        session_idle_seconds=0.0,
    )
    reg = ComputerRegistry(factory=lambda o, c: HelperDriver(o, c), config=cfg)
    owner = Owner(("s-late-write", "session", ""), "session", 0.0)

    # Start helper cleanly first.
    await reg.run(owner, lambda _d: asyncio.sleep(0))
    orig_write = HelperDriver._write_line
    act_entered = threading.Event()
    release_act_write = threading.Event()

    def gated_write(self: HelperDriver, p: Any, req_id: int, is_control: bool, payload: bytes) -> None:
        if b'"method": "act"' in payload:
            act_entered.set()
            release_act_write.wait(timeout=5.0)
        orig_write(self, p, req_id, is_control, payload)

    monkeypatch.setattr(HelperDriver, "_write_line", gated_write)

    act_task = asyncio.create_task(
        reg.run(owner, lambda d: d.act([NormalizedStep("wait", timeout_ms=5000)]), release_inputs_after=True)
    )
    for _ in range(100):
        if act_entered.is_set():
            break
        await asyncio.sleep(0.01)
    assert act_entered.is_set()

    # Cancel act BEFORE its executor thread enters _write_lock, wait for poisoned close (cancel+shutdown),
    # THEN release the old act writer thread!
    act_task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await act_task
    for _ in range(100):
        if not proc.alive:
            break
        await asyncio.sleep(0.02)
    release_act_write.set()
    await asyncio.sleep(0.05)

    wire = proc.wire_methods
    assert "act" not in wire, f"Cancelled act MUST NOT land on wire after cancel: {wire}"
    assert wire == ["hello", "cancel", "shutdown"], f"Expected strictly ['hello', 'cancel', 'shutdown'], got {wire}"


async def test_cluster1_shutdown_cleanup_failure_releases_lease_and_propagates_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Reproduces P1-4 (round 5): shutdown reporting release failure while exiting still releases lease AND raises error."""

    class _ShutdownCleanupFailProc(_ControllableChildProcess):
        def _on_write(self, line: bytes, *, reply_hello: bool) -> None:
            try:
                req = json.loads(line.decode("utf-8"))
            except UnicodeDecodeError, json.JSONDecodeError:
                return
            if req.get("method") == "shutdown":
                self.wire_methods.append("shutdown")
                self.push_line(
                    json.dumps(
                        {
                            "id": req.get("id", 0),
                            "ok": False,
                            "error": {"code": "unavailable", "message": "Failed to release held inputs: vk:0x11"},
                        }
                    ).encode()
                    + b"\n"
                )
                self._alive = False
                self.push_eof()
                return
            super()._on_write(line, reply_hello=reply_hello)

    proc = _ShutdownCleanupFailProc(pid=75002, refuse_kill=False)
    monkeypatch.setattr(driver_mod, "spawn_helper", lambda argv, log_path: proc)
    (tmp_path / "fake.exe").write_bytes(b"")
    lease_dir = tmp_path / "lease-cleanup-err"
    cfg = ComputerConfig(
        helper_path=str(tmp_path / "fake.exe"),
        lease_dir=str(lease_dir),
        close_timeout=1.0,
        session_idle_seconds=0.0,
    )
    reg = ComputerRegistry(factory=lambda o, c: HelperDriver(o, c), config=cfg)
    owner = Owner(("s-cleanup-err", "session", ""), "session", 0.0)
    await reg.run(owner, lambda _d: asyncio.sleep(0))

    with pytest.raises(ComputerError) as exc:
        await reg.close(owner.key)
    assert "Failed to release held inputs" in exc.value.message
    assert proc.alive is False

    # Quota & desktop lease MUST still be released since the process IS dead!
    contender = DesktopLease(lease_dir)
    contender.acquire("contender-after-cleanup-err")
    assert contender.held
    contender.release()


async def test_cluster1_lone_surrogate_rpc_does_not_leak_pending_state(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    proc = _ControllableChildProcess(pid=75003, refuse_kill=False)
    monkeypatch.setattr(driver_mod, "spawn_helper", lambda argv, log_path: proc)
    (tmp_path / "fake.exe").write_bytes(b"")
    cfg = ComputerConfig(helper_path=str(tmp_path / "fake.exe"), session_idle_seconds=0.0)
    drv = HelperDriver(Owner(("s-surr", "session", ""), "session", 0.0), cfg)
    await drv.start()
    try:
        with pytest.raises(ComputerError) as exc:
            await drv.clipboard(action="write", text="\ud800")
        assert exc.value.code == "bad_request"
        assert len(drv._pending) == 0
        assert len(drv._unsettled_rpcs) == 0
    finally:
        await drv.close()


async def test_reader_skips_malformed_ids_and_act_validates_receipt_before_publish(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    class _QuirkyProc(_ControllableChildProcess):
        def _on_write(self, line: bytes, *, reply_hello: bool) -> None:
            req = json.loads(line.decode("utf-8"))
            method = req.get("method")
            req_id = req.get("id", 0)
            if method == "list_apps":
                # Emit malformed id lines first (None, bool, str) — reader thread MUST stay alive!
                self.push_line(json.dumps({"id": None, "ok": True}).encode() + b"\n")
                self.push_line(json.dumps({"id": True, "ok": True}).encode() + b"\n")
                self.push_line(json.dumps({"id": "not-an-int", "ok": True}).encode() + b"\n")
                self.push_line(
                    json.dumps(
                        {"id": req_id, "ok": True, "result": {"state": {"platform": "test"}, "windows": []}}
                    ).encode()
                    + b"\n"
                )
                return
            if method == "act":
                # Invalid receipt (missing steps) with a state payload that MUST NOT be published!
                self.push_line(
                    json.dumps(
                        {
                            "id": req_id,
                            "ok": True,
                            "result": {
                                "state": {
                                    "platform": "test",
                                    "target_window_id": "w:1:2:3",
                                    "elements": [{"ref": "e1", "role": "button", "name": "Bad"}],
                                },
                                "steps": [],
                                "total_steps": 1,
                            },
                        }
                    ).encode()
                    + b"\n"
                )
                return
            super()._on_write(line, reply_hello=reply_hello)

    proc = _QuirkyProc(pid=75004, refuse_kill=False)
    monkeypatch.setattr(driver_mod, "spawn_helper", lambda argv, log_path: proc)
    (tmp_path / "fake.exe").write_bytes(b"")
    cfg = ComputerConfig(helper_path=str(tmp_path / "fake.exe"), session_idle_seconds=0.0)
    drv = HelperDriver(Owner(("s-quirky", "session", ""), "session", 0.0), cfg)
    await drv.start()
    try:
        apps = await drv.list_apps()
        assert apps.state.platform == "test"
        with pytest.raises(ComputerError, match="Invalid batch receipt"):
            await drv.act([NormalizedStep("wait", timeout_ms=50)])
        assert drv.peek_state() is None
        assert drv._view_id == ""
    finally:
        await drv.close()


async def test_shutdown_broken_pipe_winerror_109_treated_as_already_closed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    proc = _ControllableChildProcess(pid=75005, refuse_kill=False)
    monkeypatch.setattr(driver_mod, "spawn_helper", lambda argv, log_path: proc)
    (tmp_path / "fake.exe").write_bytes(b"")
    cfg = ComputerConfig(helper_path=str(tmp_path / "fake.exe"), session_idle_seconds=0.0)
    drv = HelperDriver(Owner(("s-pipe", "session", ""), "session", 0.0), cfg)
    await drv.start()

    orig_write = drv._write_line

    def fail_shutdown_pipe(p: Any, req_id: int, is_control: bool, payload: bytes) -> None:
        if b'"method": "shutdown"' in payload:
            proc._alive = False
            proc.push_eof()
            raise ComputerError(
                "unavailable",
                "Failed writing to CUA helper: [WinError 109] The pipe has been ended",
            )
        orig_write(p, req_id, is_control, payload)

    monkeypatch.setattr(drv, "_write_line", fail_shutdown_pipe)
    await drv.close()
    assert not drv.is_open


async def test_release_held_inputs_proc_death_race_surfaces_cleanup_warning_and_strips_state(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """If proc.alive flips to False right after _usable(inst) passes or right as release returns, surface warning & strip state."""

    class _ActAndReleaseProc(_ControllableChildProcess):
        def __init__(self, *, pid: int, die_on_release_reply: bool = False) -> None:
            super().__init__(pid=pid, refuse_kill=False)
            self._die_on_release_reply = die_on_release_reply

        def _on_write(self, line: bytes, *, reply_hello: bool) -> None:
            req = json.loads(line.decode("utf-8"))
            req_id = req.get("id", 0)
            method = str(req.get("method", ""))
            if method == "act":
                self.wire_methods.append(method)
                self.push_line(
                    json.dumps(
                        {
                            "id": req_id,
                            "ok": True,
                            "result": {
                                "state": {
                                    "platform": "test",
                                    "target_window_id": "w:1:2:3",
                                    "elements": [{"ref": "e1", "role": "button", "name": "Ok"}],
                                },
                                "steps": [{"index": 1, "op": "wait", "status": "ok"}],
                                "stop_reason": "",
                                "warning": "",
                                "total_steps": 1,
                            },
                        }
                    ).encode()
                    + b"\n"
                )
                return
            if method == "release_held_inputs":
                self.wire_methods.append(method)
                self.push_line(json.dumps({"id": req_id, "ok": True, "result": {"released": True}}).encode() + b"\n")
                if self._die_on_release_reply:
                    self._alive = False
                return
            super()._on_write(line, reply_hello=reply_hello)

    (tmp_path / "fake.exe").write_bytes(b"")

    # Case 1: proc.alive flips to False AFTER _usable(inst) passes and BEFORE HelperDriver.release_held_inputs() checks it.
    proc1 = _ActAndReleaseProc(pid=75011)
    monkeypatch.setattr(driver_mod, "spawn_helper", lambda argv, log_path: proc1)

    class _DieOnReleaseEntryDriver(HelperDriver):
        async def release_held_inputs(self) -> None:
            proc1._alive = False
            await super().release_held_inputs()

    cfg1 = ComputerConfig(
        helper_path=str(tmp_path / "fake.exe"),
        lease_dir=str(tmp_path / "lease-rel-race-1"),
        session_idle_seconds=0.0,
    )
    reg1 = ComputerRegistry(factory=lambda o, c: _DieOnReleaseEntryDriver(o, c), config=cfg1)
    owner1 = Owner(("s-rel-race-1", "session", ""), "session", 0.0)
    outcome1 = await reg1.run(
        owner1,
        lambda d: d.act([NormalizedStep("wait", timeout_ms=50)]),
        release_inputs_after=True,
    )
    assert "Failed to confirm held-input release" in outcome1.cleanup_warning
    assert outcome1.state.view_id == "" and outcome1.state.elements == ()
    proc1.push_eof()
    await reg1.close(owner1.key)

    # Case 2: proc.alive flips to False right as release_held_inputs() returns (before reader EOF/disconnect fires).
    proc2 = _ActAndReleaseProc(pid=75012, die_on_release_reply=True)
    monkeypatch.setattr(driver_mod, "spawn_helper", lambda argv, log_path: proc2)
    cfg2 = ComputerConfig(
        helper_path=str(tmp_path / "fake.exe"),
        lease_dir=str(tmp_path / "lease-rel-race-2"),
        session_idle_seconds=0.0,
    )
    reg2 = ComputerRegistry(factory=lambda o, c: HelperDriver(o, c), config=cfg2)
    owner2 = Owner(("s-rel-race-2", "session", ""), "session", 0.0)
    outcome2 = await reg2.run(
        owner2,
        lambda d: d.act([NormalizedStep("wait", timeout_ms=50)]),
        release_inputs_after=True,
    )
    assert proc2.wire_methods.count("release_held_inputs") == 1
    assert "disconnected after held-input release" in outcome2.cleanup_warning
    assert outcome2.state.view_id == "" and outcome2.state.elements == ()
    proc2.push_eof()
    await reg2.close(owner2.key)

    # Direct check: HelperDriver.release_held_inputs() on a non-running helper raises unavailable instead of silent return.
    drv_closed = HelperDriver(Owner(("s-rel-closed", "session", ""), "session", 0.0), cfg2)
    with pytest.raises(ComputerError) as closed_err:
        await drv_closed.release_held_inputs()
    assert closed_err.value.code == "unavailable"


@pytest.mark.parametrize(
    "tool_mode",
    ["observe_screenshot", "app_focus_screenshot", "observe_ui_tree", "list_apps", "clipboard_read", "clipboard_write"],
)
@pytest.mark.parametrize("close_behavior", ["exit_after_eof", "stay_alive_after_eof"])
async def test_post_screenshot_eof_strips_dead_frame_id_and_warns_across_non_act_tools(
    tmp_path: Path, tool_mode: str, close_behavior: str
) -> None:
    """Real subprocess HelperDriver + ComputerRegistry + adapter: valid reply followed by immediate stdout EOF
    must strip dead frame_id/view_id/refs, emit [WARNING] to re-observe, and close fast without shutdown RPC hang.
    """
    import base64
    import sys
    import time

    from chrys.extensions import ToolContext
    from fake_driver import MINI_PNG
    from icode_computer_use.adapter import (
        computer_app,
        computer_clipboard,
        computer_close,
        computer_list_apps,
        computer_observe,
        configure_driver_factory,
        reset_runtime_for_testing,
    )

    png_b64 = base64.b64encode(MINI_PNG).decode("ascii")
    helper_script = tmp_path / f"eof_helper_{tool_mode}_{close_behavior}.py"
    stay_alive = close_behavior == "stay_alive_after_eof"
    helper_script.write_text(
        f"""\
import json, os, sys, time

WIN = {{
    "window_id": "w:1001:42:99",
    "app_id": "demo_app",
    "pid": 42,
    "title": "Demo Window",
    "process_name": "demo_app.exe",
    "process_create_time": 99,
    "is_active": True,
}}
ELEMENTS = [
    {{
        "ref": "e1",
        "role": "button",
        "name": "Submit",
        "bounds": {{"x": 100, "y": 200, "width": 80, "height": 30}},
        "window_id": "w:1001:42:99",
        "patterns": ["invoke"],
    }}
]

def send_and_eof(reply):
    sys.stdout.write(json.dumps(reply) + "\\n")
    sys.stdout.flush()
    os.close(1)
    if {stay_alive!r}:
        time.sleep(5.0)
    os._exit(0)

for line in sys.stdin:
    req = json.loads(line)
    rid = req["id"]
    method = req["method"]
    if method == "hello":
        reply = {{
            "id": rid,
            "ok": True,
            "result": {{
                "protocol_version": 2,
                "capabilities": ["targeted_hid", "continuous_capture"],
                "state": {{"platform": "windows", "target_window_id": "w:1001:42:99", "active_window": WIN}},
            }},
        }}
        sys.stdout.write(json.dumps(reply) + "\\n")
        sys.stdout.flush()
    elif method == "list_apps":
        send_and_eof({{
            "id": rid,
            "ok": True,
            "result": {{
                "state": {{"platform": "windows", "target_window_id": "w:1001:42:99", "active_window": WIN, "windows": [WIN]}},
                "windows": [WIN],
            }},
        }})
    elif method == "app":
        reply = {{
            "id": rid,
            "ok": True,
            "result": {{
                "warning": "",
                "state": {{"platform": "windows", "target_window_id": "w:1001:42:99", "active_window": WIN}},
            }},
        }}
        sys.stdout.write(json.dumps(reply) + "\\n")
        sys.stdout.flush()
    elif method == "observe":
        want_shot = req.get("params", {{}}).get("mode") != "ui_tree"
        result = {{
            "state": {{
                "platform": "windows",
                "target_window_id": "w:1001:42:99",
                "active_window": WIN,
                "elements": [] if want_shot else ELEMENTS,
            }},
        }}
        if want_shot:
            result["screenshot"] = {{
                "data_base64": {png_b64!r},
                "mime_type": "image/png",
                "width": 1,
                "height": 1,
                "scale_factor": 1.0,
                "origin_x": 100,
                "origin_y": 200,
                "zoom": 1,
            }}
        send_and_eof({{"id": rid, "ok": True, "result": result}})
    elif method == "clipboard":
        action = req.get("params", {{}}).get("action", "read")
        text = req.get("params", {{}}).get("text", "") if action == "write" else "copied payload"
        send_and_eof({{"id": rid, "ok": True, "result": {{"text": text, "truncated": False}}}})
""",
        encoding="utf-8",
    )

    lease_dir = tmp_path / f"lease-{tool_mode}-{close_behavior}"
    # Deliberately large close_timeout so any dead-reader shutdown RPC hang would trip the elapsed check.
    cfg = ComputerConfig(
        lease_dir=str(lease_dir),
        close_timeout=4.0,
        session_idle_seconds=0.0,
    )
    created: list[HelperDriver] = []

    real_python = getattr(sys, "_base_executable", sys.executable)

    def factory(owner: Owner, config: ComputerConfig) -> HelperDriver:
        drv = HelperDriver(owner, config, helper_argv=[real_python, "-u", str(helper_script)])
        created.append(drv)
        return drv

    configure_driver_factory(factory, cfg)
    ctx = ToolContext.for_testing(
        tmp_path,
        data_dir=tmp_path / "data",
        session_data_dir=tmp_path / "session",
        session_id=f"s-{tool_mode}-{close_behavior}",
        invocation_type="turn",
    )
    try:
        if tool_mode == "observe_screenshot":
            out = await computer_observe(ctx, mode="screenshot", window_id="w:1001:42:99")
        elif tool_mode == "app_focus_screenshot":
            out = await computer_app(ctx, action="focus", window_id="w:1001:42:99", screenshot=True)
        elif tool_mode == "observe_ui_tree":
            out = await computer_observe(ctx, mode="ui_tree", window_id="w:1001:42:99")
        elif tool_mode == "clipboard_read":
            out = await computer_clipboard(ctx, action="read")
        elif tool_mode == "clipboard_write":
            out = await computer_clipboard(ctx, action="write", text="hello clip")
        else:
            out = await computer_list_apps(ctx)
        assert isinstance(out, str)
        assert "frame_id=" not in out
        assert "Pass frame_id" not in out
        assert "[e1]" not in out
        assert "[WARNING]" in out and "re-observe" in out.lower()

        if tool_mode in {"observe_screenshot", "app_focus_screenshot"}:
            assert "view_id=none" in out
            assert "[SCREENSHOT] saved=" in out
            shots = list((tmp_path / "session" / "screenshots").glob("*.png"))
            assert len(shots) == 1 and shots[0].read_bytes().startswith(b"\x89PNG\r\n\x1a\n")
        elif tool_mode == "observe_ui_tree":
            assert "view_id=none" in out
        elif tool_mode == "list_apps":
            assert "view_id=none" in out
            assert "w:1001:42:99" in out
        elif tool_mode == "clipboard_read":
            assert "[CLIPBOARD] action=read" in out and "copied payload" in out
        elif tool_mode == "clipboard_write":
            assert "[CLIPBOARD] action=write chars=10" in out

        # Dead/EOF helper must be poisoned and terminated fast (never hanging on shutdown RPC).
        close_started = time.monotonic()
        contender = DesktopLease(lease_dir)
        for _ in range(100):
            if created and not created[0].is_open:
                try:
                    contender.acquire("after-eof-cleanup")
                    break
                except ComputerError:
                    pass
            await asyncio.sleep(0.02)
        elapsed_close = time.monotonic() - close_started
        assert created and not created[0].is_open
        assert contender.held
        assert elapsed_close < 1.5, f"Dead-reader close hung ({elapsed_close:.2f}s >= 1.5s)"
        contender.release()
    finally:
        await computer_close(ctx)
        reset_runtime_for_testing()


async def test_healthy_long_lived_subprocess_helper_full_entry_no_deadlock(tmp_path: Path) -> None:
    """Positive control for Windows PeekNamedPipe deadlock fix: full adapter -> ComputerRegistry -> HelperDriver
    flow against a healthy long-lived subprocess must complete sequential calls promptly without deadlock.
    """
    import sys

    from chrys.extensions import ToolContext
    from icode_computer_use.adapter import (
        computer_clipboard,
        computer_close,
        computer_list_apps,
        computer_observe,
        configure_driver_factory,
        reset_runtime_for_testing,
    )

    helper_script = tmp_path / "healthy_helper.py"
    helper_script.write_text(
        """\
import json, sys

WIN = {
    "window_id": "w:1001:42:99",
    "app_id": "demo_app",
    "pid": 42,
    "title": "Demo Window",
    "process_name": "demo_app.exe",
    "process_create_time": 99,
    "is_active": True,
}
ELEMENTS = [
    {
        "ref": "e1",
        "role": "button",
        "name": "Submit",
        "bounds": {"x": 100, "y": 200, "width": 80, "height": 30},
        "window_id": "w:1001:42:99",
        "patterns": ["invoke"],
    }
]
clip_value = "initial"

def send(obj):
    sys.stdout.write(json.dumps(obj) + "\\n")
    sys.stdout.flush()

for line in sys.stdin:
    req = json.loads(line)
    rid = req["id"]
    method = req["method"]
    if method == "hello":
        send({
            "id": rid,
            "ok": True,
            "result": {
                "protocol_version": 2,
                "capabilities": ["targeted_hid"],
                "state": {"platform": "windows", "target_window_id": "w:1001:42:99", "active_window": WIN},
            },
        })
    elif method == "list_apps":
        send({
            "id": rid,
            "ok": True,
            "result": {
                "state": {"platform": "windows", "target_window_id": "w:1001:42:99", "active_window": WIN, "windows": [WIN]},
                "windows": [WIN],
            },
        })
    elif method == "observe":
        send({
            "id": rid,
            "ok": True,
            "result": {
                "state": {
                    "platform": "windows",
                    "target_window_id": "w:1001:42:99",
                    "active_window": WIN,
                    "elements": ELEMENTS,
                },
            },
        })
    elif method == "clipboard":
        params = req.get("params", {})
        if params.get("action") == "write":
            clip_value = str(params.get("text", ""))
        send({"id": rid, "ok": True, "result": {"text": clip_value, "truncated": False}})
    elif method == "shutdown":
        send({"id": rid, "ok": True, "result": {"shutdown": True}})
        break
""",
        encoding="utf-8",
    )

    lease_dir = tmp_path / "lease-healthy"
    cfg = ComputerConfig(lease_dir=str(lease_dir), close_timeout=2.0, session_idle_seconds=0.0)
    created: list[HelperDriver] = []
    real_python = getattr(sys, "_base_executable", sys.executable)

    def factory(owner: Owner, config: ComputerConfig) -> HelperDriver:
        drv = HelperDriver(owner, config, helper_argv=[real_python, "-u", str(helper_script)])
        created.append(drv)
        return drv

    configure_driver_factory(factory, cfg)
    ctx = ToolContext.for_testing(
        tmp_path,
        data_dir=tmp_path / "data",
        session_data_dir=tmp_path / "session",
        session_id="s-healthy-long-lived",
        invocation_type="turn",
    )
    try:
        async with asyncio.timeout(5.0):
            apps1 = await computer_list_apps(ctx)
            assert "[APPS]" in apps1 and "w:1001:42:99" in apps1 and "[WARNING]" not in apps1
            assert len(created) == 1 and created[0].is_connected
            first_pid = created[0].pid

            obs = await computer_observe(ctx, mode="ui_tree", window_id="w:1001:42:99")
            assert isinstance(obs, str) and "[e1]" in obs and "[WARNING]" not in obs
            assert len(created) == 1 and created[0].pid == first_pid and created[0].is_connected

            clip_w = await computer_clipboard(ctx, action="write", text="roundtrip")
            assert "[CLIPBOARD] action=write chars=9" in clip_w and "[WARNING]" not in clip_w
            clip_r = await computer_clipboard(ctx, action="read")
            assert "[CLIPBOARD] action=read" in clip_r and "roundtrip" in clip_r and "[WARNING]" not in clip_r

            apps2 = await computer_list_apps(ctx)
            assert "[APPS]" in apps2 and "[WARNING]" not in apps2
            assert len(created) == 1 and created[0].pid == first_pid and created[0].is_connected

            closed = await computer_close(ctx)
            assert closed == "Desktop helper closed."
            assert not created[0].is_open
            assert not created[0].is_connected
    finally:
        await computer_close(ctx)
        reset_runtime_for_testing()


async def test_stay_alive_after_eof_after_hello_rejects_rpc_without_writing_stdin(tmp_path: Path) -> None:
    """Standalone HelperDriver on stay_alive_after_eof after hello must fail list_apps fast with unavailable,
    never write list_apps to stdin, never hang, and report peek_state() == None.
    """
    import sys

    stdin_log = tmp_path / "hello_eof_stdin.log"
    helper_script = tmp_path / "hello_eof_stay_alive.py"
    helper_script.write_text(
        f"""\
import json, os, sys, threading

threading.Timer(6.0, lambda: os._exit(0)).start()
LOG = {str(stdin_log)!r}

def log_method(method):
    with open(LOG, "a", encoding="utf-8") as fh:
        fh.write(method + "\\n")

for line in sys.stdin:
    req = json.loads(line)
    rid = req["id"]
    method = req["method"]
    log_method(method)
    if method == "hello":
        reply = {{
            "id": rid,
            "ok": True,
            "result": {{
                "protocol_version": 2,
                "capabilities": ["targeted_hid"],
                "state": {{"platform": "windows", "target_window_id": "w:1001:42:99"}},
            }},
        }}
        os.write(1, (json.dumps(reply) + "\\n").encode("utf-8"))
        os.close(1)
""",
        encoding="utf-8",
    )

    real_python = getattr(sys, "_base_executable", sys.executable)
    cfg = ComputerConfig(lease_dir=str(tmp_path / "lease-hello-eof"), close_timeout=4.0, session_idle_seconds=0.0)
    drv = HelperDriver(
        Owner(("s-hello-eof", "session", ""), "session", 0.0),
        cfg,
        helper_argv=[real_python, "-u", str(helper_script)],
    )
    try:
        await drv.start()
        for _ in range(50):
            if not drv.is_connected:
                break
            await asyncio.sleep(0.01)
        assert drv.is_open is True
        assert drv.is_connected is False
        assert drv.peek_state() is None

        async with asyncio.timeout(1.0):
            with pytest.raises(ComputerError) as exc:
                await drv.list_apps()
        assert exc.value.code == "unavailable"
    finally:
        async with asyncio.timeout(2.0):
            await drv.close()

    assert not drv.is_open
    recorded = [m for m in stdin_log.read_text(encoding="utf-8").splitlines() if m]
    assert recorded == ["hello"], f"Expected only ['hello'] on stdin after EOF, got {recorded}"

    # Registry startup must also reject a helper whose stdout hit EOF immediately after hello.
    stdin_log.unlink(missing_ok=True)
    reg_drivers: list[HelperDriver] = []

    def reg_factory(owner: Owner, config: ComputerConfig) -> HelperDriver:
        d = HelperDriver(owner, config, helper_argv=[real_python, "-u", str(helper_script)])
        reg_drivers.append(d)
        return d

    reg = ComputerRegistry(factory=reg_factory, config=cfg)
    owner = Owner(("s-hello-eof-reg", "session", ""), "session", 0.0)
    try:
        async with asyncio.timeout(2.0):
            with pytest.raises(ComputerError) as reg_exc:
                await reg.run(owner, lambda d: d.list_apps())
        assert reg_exc.value.code in {"not_found", "unavailable"}
        for _ in range(100):
            if reg_drivers and not reg_drivers[0].is_open:
                break
            await asyncio.sleep(0.02)
        assert reg_drivers and not reg_drivers[0].is_open
    finally:
        await reg.close(owner.key)


async def test_act_screenshot_stay_alive_after_eof_skips_observe_and_preserves_steps(tmp_path: Path) -> None:
    """computer_act(..., screenshot=True) on stay_alive_after_eof right after act reply must NOT write a spurious
    observe RPC to stdin, must NOT hang, and must preserve completed act steps with disconnect warning & zero stale refs.
    """
    import sys
    import time

    from chrys.extensions import ToolContext
    from icode_computer_use.adapter import (
        computer_act,
        computer_close,
        computer_observe,
        configure_driver_factory,
        reset_runtime_for_testing,
    )

    stdin_log = tmp_path / "act_eof_stdin.log"
    helper_script = tmp_path / "act_eof_stay_alive.py"
    helper_script.write_text(
        f"""\
import json, os, sys, threading

threading.Timer(6.0, lambda: os._exit(0)).start()
LOG = {str(stdin_log)!r}
WIN = {{
    "window_id": "w:1001:42:99",
    "app_id": "demo_app",
    "pid": 42,
    "title": "Demo Window",
    "process_name": "demo_app.exe",
    "process_create_time": 99,
    "is_active": True,
}}
ELEMENTS = [
    {{
        "ref": "e1",
        "role": "button",
        "name": "Submit",
        "bounds": {{"x": 100, "y": 200, "width": 80, "height": 30}},
        "window_id": "w:1001:42:99",
        "patterns": ["invoke"],
    }}
]

def log_method(method):
    with open(LOG, "a", encoding="utf-8") as fh:
        fh.write(method + "\\n")

def send(obj):
    os.write(1, (json.dumps(obj) + "\\n").encode("utf-8"))

for line in sys.stdin:
    req = json.loads(line)
    rid = req["id"]
    method = req["method"]
    log_method(method)
    if method == "hello":
        send({{
            "id": rid,
            "ok": True,
            "result": {{
                "protocol_version": 2,
                "capabilities": ["targeted_hid", "continuous_capture"],
                "state": {{"platform": "windows", "target_window_id": "w:1001:42:99", "active_window": WIN}},
            }},
        }})
    elif method == "observe":
        send({{
            "id": rid,
            "ok": True,
            "result": {{
                "state": {{
                    "platform": "windows",
                    "target_window_id": "w:1001:42:99",
                    "active_window": WIN,
                    "elements": ELEMENTS,
                }},
            }},
        }})
    elif method == "act":
        send({{
            "id": rid,
            "ok": True,
            "result": {{
                "state": {{
                    "platform": "windows",
                    "target_window_id": "w:1001:42:99",
                    "active_window": WIN,
                    "elements": ELEMENTS,
                }},
                "steps": [{{"index": 1, "op": "click", "status": "ok", "target": "e1"}}],
                "stop_reason": "",
                "warning": "",
                "total_steps": 1,
            }},
        }})
        os.close(1)
""",
        encoding="utf-8",
    )

    lease_dir = tmp_path / "lease-act-eof"
    cfg = ComputerConfig(lease_dir=str(lease_dir), close_timeout=4.0, session_idle_seconds=0.0)
    created: list[HelperDriver] = []
    real_python = getattr(sys, "_base_executable", sys.executable)

    def factory(owner: Owner, config: ComputerConfig) -> HelperDriver:
        drv = HelperDriver(owner, config, helper_argv=[real_python, "-u", str(helper_script)])
        created.append(drv)
        return drv

    configure_driver_factory(factory, cfg)
    ctx = ToolContext.for_testing(
        tmp_path,
        data_dir=tmp_path / "data",
        session_data_dir=tmp_path / "session",
        session_id="s-act-eof-stay-alive",
        invocation_type="turn",
    )
    try:
        obs = await computer_observe(ctx, mode="ui_tree", window_id="w:1001:42:99")
        assert isinstance(obs, str) and "[e1]" in obs and "[WARNING]" not in obs

        async with asyncio.timeout(2.0):
            out = await computer_act(ctx, [{"op": "click", "ref": "e1"}], screenshot=True)
        assert isinstance(out, str)
        assert "[RESULT] batch_complete=true ok=1/1" in out
        assert "1/1 ok click e1" in out
        assert "[SCREENSHOT]" not in out
        assert "frame_id=" not in out
        assert "view_id=none" in out
        assert "[e1]" not in out
        assert "[WARNING] Follow-up screenshot unavailable." in out
        assert "[WARNING]" in out and "disconnected" in out.lower() and "held-input release" in out.lower()

        close_started = time.monotonic()
        contender = DesktopLease(lease_dir)
        for _ in range(100):
            if created and not created[0].is_open:
                try:
                    contender.acquire("after-act-eof-cleanup")
                    break
                except ComputerError:
                    pass
            await asyncio.sleep(0.02)
        elapsed_close = time.monotonic() - close_started
        assert created and not created[0].is_open
        assert contender.held
        assert elapsed_close < 1.5, f"Dead-reader close hung ({elapsed_close:.2f}s >= 1.5s)"
        contender.release()

        recorded = [m for m in stdin_log.read_text(encoding="utf-8").splitlines() if m]
        assert recorded == ["hello", "observe", "act"], f"Spurious RPC written to stdin after act EOF: {recorded}"
    finally:
        await computer_close(ctx)
        reset_runtime_for_testing()


async def test_legacy_focus_keeps_state_without_replay_or_automatic_capture(tmp_path: Path) -> None:
    import base64
    import sys

    from chrys.extensions import ToolContext
    from fake_driver import MINI_PNG
    from icode_computer_use import adapter

    calls = tmp_path / "calls"
    helper = tmp_path / "legacy.py"
    helper.write_text(
        f"""import sys, json
win = dict(window_id="w:1001:42:99", pid=42, title="Legacy", app_id="demo")
state = dict(platform="windows", active_window=win, target_window_id=win["window_id"], windows=[win],
             elements=[dict(ref="e1", role="button", name="Buy", window_id=win["window_id"])])
for line in sys.stdin:
    request = json.loads(line)
    method = request["method"]
    with open({str(calls)!r}, "a") as log:
        print(method, file=log)
    result = dict(state=state, shutdown=method == "shutdown")
    if method == "hello":
        result.update(protocol_version=2, capabilities=["targeted_hid", "keyboard_focus"])
    if method == "observe":
        result["screenshot"] = dict(data_base64={base64.b64encode(MINI_PNG).decode()!r},
            mime_type="image/png", width=1, height=1, scale_factor=1.0, origin_x=0, origin_y=0, zoom=1)
    print(json.dumps(dict(id=request["id"], ok=True, result=result)), flush=True)
    if method == "shutdown":
        break
""",
        encoding="utf-8",
    )
    python = getattr(sys, "_base_executable", sys.executable)
    adapter.configure_driver_factory(
        lambda o, c: HelperDriver(o, c, helper_argv=[python, "-u", str(helper)]),
        ComputerConfig(lease_dir=str(tmp_path / "lease"), session_idle_seconds=0.0),
    )
    ctx = ToolContext.for_testing(tmp_path, data_dir=tmp_path / "data", session_id="legacy", invocation_type="turn")
    try:
        wid = "w:1001:42:99"
        result = await adapter.computer_app(ctx, action="focus", window_id=wid, screenshot=True)
        state = adapter.registry.peek_state(adapter._owner(ctx).key)
        assert state and state.view_id and state.target_window_id == wid
        assert f"target={wid}" in result and f"view_id={state.view_id}" in result and 'active="Legacy"' in result
        assert "Upgrade" in result and "computer_observe" in result and "frame_id=" not in result
        assert "observe" not in calls.read_text().splitlines()
        shot = await adapter.computer_observe(ctx, mode="screenshot", window_id=wid)
        assert "frame_id=" in shot
        methods = calls.read_text().splitlines()
        assert methods.count("app") == methods.count("observe") == 1
    finally:
        await adapter.computer_close(ctx)
        adapter.reset_runtime_for_testing()


async def test_close_propagates_late_shutdown_release_error_and_unconfirmed_exit_while_releasing_lease(
    tmp_path: Path,
) -> None:
    import sys

    from chrys.extensions import ToolContext, ToolError
    from icode_computer_use import adapter

    python = getattr(sys, "_base_executable", sys.executable)

    # 1. Helper delays 1.15s before replying with a shutdown held-input release failure, then exits.
    #    close() must track reply + exit under a single deadline, surface the error, and release the lease.
    late_err_helper = tmp_path / "late_err_helper.py"
    late_err_helper.write_text(
        """import json, sys, time
win = dict(window_id="w:1001:42:99", pid=42, title="Demo", app_id="demo")
state = dict(platform="windows", active_window=win, target_window_id=win["window_id"], windows=[win], elements=[])
for line in sys.stdin:
    req = json.loads(line)
    rid = req["id"]
    method = req["method"]
    if method == "hello":
        print(json.dumps(dict(id=rid, ok=True, result=dict(state=state, protocol_version=2, capabilities=["targeted_hid"]))), flush=True)
    elif method == "shutdown":
        time.sleep(1.15)
        print(json.dumps(dict(id=rid, ok=False, error=dict(code="unavailable", message="Failed to release held inputs: left_mouse"))), flush=True)
        break
    else:
        print(json.dumps(dict(id=rid, ok=True, result=dict(state=state))), flush=True)
""",
        encoding="utf-8",
    )
    lease_dir = tmp_path / "lease-late-err"
    adapter.configure_driver_factory(
        lambda o, c: HelperDriver(o, c, helper_argv=[python, "-u", str(late_err_helper)]),
        ComputerConfig(lease_dir=str(lease_dir), session_idle_seconds=0.0),
    )
    ctx = ToolContext.for_testing(tmp_path, data_dir=tmp_path / "data", session_id="late-err", invocation_type="turn")
    try:
        await adapter.computer_list_apps(ctx)
        with pytest.raises(ToolError, match="Failed to release held inputs: left_mouse"):
            await adapter.computer_close(ctx)
        contender = DesktopLease(lease_dir)
        contender.acquire("contender-1")
        assert contender.held
        contender.release()
    finally:
        adapter.reset_runtime_for_testing()

    # 2. Helper ignores shutdown until killed (no confirmation): close() must report unconfirmed shutdown
    #    and still release the lease once terminated.
    silent_helper = tmp_path / "silent_helper.py"
    silent_helper.write_text(
        """import json, sys, time
win = dict(window_id="w:1001:42:99", pid=42, title="Demo", app_id="demo")
state = dict(platform="windows", active_window=win, target_window_id=win["window_id"], windows=[win], elements=[])
for line in sys.stdin:
    req = json.loads(line)
    rid = req["id"]
    method = req["method"]
    if method == "hello":
        print(json.dumps(dict(id=rid, ok=True, result=dict(state=state, protocol_version=2, capabilities=["targeted_hid"]))), flush=True)
    elif method == "shutdown":
        time.sleep(10.0)
    else:
        print(json.dumps(dict(id=rid, ok=True, result=dict(state=state))), flush=True)
""",
        encoding="utf-8",
    )
    lease_dir_2 = tmp_path / "lease-silent"
    adapter.configure_driver_factory(
        lambda o, c: HelperDriver(o, c, helper_argv=[python, "-u", str(silent_helper)]),
        ComputerConfig(lease_dir=str(lease_dir_2), session_idle_seconds=0.0),
    )
    ctx2 = ToolContext.for_testing(tmp_path, data_dir=tmp_path / "data", session_id="silent", invocation_type="turn")
    try:
        await adapter.computer_list_apps(ctx2)
        with pytest.raises(ToolError, match="without confirming clean shutdown/input release"):
            await adapter.computer_close(ctx2)
        contender2 = DesktopLease(lease_dir_2)
        contender2.acquire("contender-2")
        assert contender2.held
        contender2.release()
    finally:
        adapter.reset_runtime_for_testing()


@pytest.mark.parametrize(
    ("case_name", "shutdown_body", "close_timeout"),
    [
        ("exit_rc1_no_reply", "sys.exit(1)", 2.0),
        ("outer_timeout_kill", "time.sleep(1.0)", 0.25),
        (
            "string_false_reply",
            'print(json.dumps(dict(id=rid, ok=True, result=dict(shutdown="false"))), flush=True)\n        break',
            2.0,
        ),
        (
            "string_false_ok_envelope",
            'print(json.dumps(dict(id=rid, ok="false", result=dict(shutdown=True))), flush=True)\n        break',
            2.0,
        ),
        (
            "rpc_error_containing_closed_word",
            'print(json.dumps(dict(id=rid, ok=False, error=dict(code="unavailable", message="Failed to release held inputs: target desktop closed"))), flush=True)\n        break',
            2.0,
        ),
        (
            "rpc_error_then_hang_short_timeout",
            'print(json.dumps(dict(id=rid, ok=False, error=dict(code="unavailable", message="Failed to release held inputs: left_mouse"))), flush=True)\n        time.sleep(10.0)',
            0.5,
        ),
        (
            "rpc_error_delayed_038s_then_hang_short_timeout",
            'time.sleep(0.38)\n        print(json.dumps(dict(id=rid, ok=False, error=dict(code="unavailable", message="Failed to release held inputs: left_mouse"))), flush=True)\n        time.sleep(10.0)',
            0.5,
        ),
    ],
)
async def test_close_reports_unconfirmed_release_on_crash_outer_timeout_and_non_bool_reply(
    tmp_path: Path, case_name: str, shutdown_body: str, close_timeout: float
) -> None:
    import sys

    from chrys.extensions import ToolContext, ToolError
    from icode_computer_use import adapter

    python = getattr(sys, "_base_executable", sys.executable)
    helper = tmp_path / f"helper_{case_name}.py"
    helper.write_text(
        f"""import json, sys, time
win = dict(window_id="w:1001:42:99", pid=42, title="Demo", app_id="demo")
state = dict(platform="windows", active_window=win, target_window_id=win["window_id"], windows=[win], elements=[])
for line in sys.stdin:
    req = json.loads(line)
    rid = req["id"]
    method = req["method"]
    if method == "hello":
        print(json.dumps(dict(id=rid, ok=True, result=dict(state=state, protocol_version=2, capabilities=["targeted_hid"]))), flush=True)
    elif method == "shutdown":
        {shutdown_body}
    else:
        print(json.dumps(dict(id=rid, ok=True, result=dict(state=state))), flush=True)
""",
        encoding="utf-8",
    )
    lease_dir = tmp_path / f"lease-{case_name}"
    adapter.configure_driver_factory(
        lambda o, c: HelperDriver(o, c, helper_argv=[python, "-u", str(helper)]),
        ComputerConfig(lease_dir=str(lease_dir), close_timeout=close_timeout, session_idle_seconds=0.0),
    )
    ctx = ToolContext.for_testing(
        tmp_path, data_dir=tmp_path / "data", session_id=f"s-{case_name}", invocation_type="turn"
    )
    try:
        await adapter.computer_list_apps(ctx)
        expected_msg = (
            "Helper call 'shutdown' failed"
            if case_name == "string_false_ok_envelope"
            else "Failed to release held inputs: target desktop closed"
            if case_name == "rpc_error_containing_closed_word"
            else "Failed to release held inputs: left_mouse"
            if case_name in {"rpc_error_then_hang_short_timeout", "rpc_error_delayed_038s_then_hang_short_timeout"}
            else "without confirming clean shutdown/input release"
        )
        with pytest.raises(ToolError, match=expected_msg) as exc_info:
            await adapter.computer_close(ctx)
        if case_name == "rpc_error_delayed_038s_then_hang_short_timeout":
            assert "forcefully terminated" in str(exc_info.value)
        contender = DesktopLease(lease_dir)
        contender.acquire(f"contender-{case_name}")
        assert contender.held
        contender.release()
    finally:
        adapter.reset_runtime_for_testing()


async def test_close_reports_unconfirmed_when_helper_crashes_during_inflight_cancel(tmp_path: Path) -> None:
    import contextlib
    import sys

    from chrys.extensions import ToolContext, ToolError
    from icode_computer_use import adapter

    python = getattr(sys, "_base_executable", sys.executable)
    helper = tmp_path / "helper_crash_cancel.py"
    helper.write_text(
        """import json, os, sys, threading, time
win = dict(window_id="w:1001:42:99", pid=42, title="Demo", app_id="demo")
state = dict(platform="windows", active_window=win, target_window_id=win["window_id"], windows=[win], elements=[])
for line in sys.stdin:
    req = json.loads(line)
    rid = req["id"]
    method = req["method"]
    if method == "hello":
        print(json.dumps(dict(id=rid, ok=True, result=dict(state=state, protocol_version=2, capabilities=["targeted_hid"]))), flush=True)
    elif method == "act":
        threading.Thread(target=lambda: time.sleep(5.0), daemon=True).start()
    elif method == "cancel":
        os._exit(1)
    else:
        print(json.dumps(dict(id=rid, ok=True, result=dict(state=state))), flush=True)
""",
        encoding="utf-8",
    )
    lease_dir = tmp_path / "lease-crash-cancel"
    adapter.configure_driver_factory(
        lambda o, c: HelperDriver(o, c, helper_argv=[python, "-u", str(helper)]),
        ComputerConfig(lease_dir=str(lease_dir), close_timeout=2.0, session_idle_seconds=0.0),
    )
    ctx = ToolContext.for_testing(
        tmp_path, data_dir=tmp_path / "data", session_id="s-crash-cancel", invocation_type="turn"
    )
    try:
        await adapter.computer_list_apps(ctx)
        act_task = asyncio.create_task(adapter.computer_act(ctx, [{"op": "wait", "timeout_ms": 5000}]))
        await asyncio.sleep(0.15)
        with pytest.raises(ToolError, match="without confirming clean shutdown/input release"):
            await adapter.computer_close(ctx)
        with contextlib.suppress(BaseException):
            await act_task
        contender = DesktopLease(lease_dir)
        contender.acquire("contender-crash-cancel")
        assert contender.held
        contender.release()
    finally:
        adapter.reset_runtime_for_testing()


async def test_start_timeout_slow_exit_sends_single_close_sequence(tmp_path: Path) -> None:
    """When start_timeout cancels start() and helper exits slowly, start cleanup and registry close share one close."""
    import sys

    from chrys.extensions import ToolContext, ToolError
    from icode_computer_use import adapter

    python = getattr(sys, "_base_executable", sys.executable)
    log_file = tmp_path / "wire.log"
    helper = tmp_path / "helper_slow_start_exit.py"
    helper.write_text(
        f"""import json, sys, time
log_path = {str(log_file)!r}
for line in sys.stdin:
    req = json.loads(line)
    rid = req["id"]
    method = req["method"]
    with open(log_path, "a", encoding="utf-8") as fh:
        fh.write(f"{{rid}}:{{method}}\\n")
    if method == "hello":
        continue
    if method == "cancel":
        print(json.dumps(dict(id=rid, ok=True, result=dict(cancelled=True, had_active=True))), flush=True)
    elif method == "shutdown":
        print(json.dumps(dict(id=rid, ok=True, result=dict(shutdown=True))), flush=True)
        time.sleep(0.3)
        break
""",
        encoding="utf-8",
    )
    lease_dir = tmp_path / "lease-slow-start"
    adapter.configure_driver_factory(
        lambda o, c: HelperDriver(o, c, helper_argv=[python, "-u", str(helper)]),
        ComputerConfig(lease_dir=str(lease_dir), start_timeout=0.3, close_timeout=2.0, session_idle_seconds=0.0),
    )
    ctx = ToolContext.for_testing(
        tmp_path, data_dir=tmp_path / "data", session_id="s-slow-start", invocation_type="turn"
    )
    try:
        with pytest.raises(ToolError, match="did not start within"):
            await adapter.computer_list_apps(ctx)
        # Wait for the single background close task to finish and release the desktop lease.
        contender = DesktopLease(lease_dir)
        for _ in range(100):
            try:
                contender.acquire("contender-after-start-timeout")
                break
            except ComputerError:
                await asyncio.sleep(0.02)
        assert contender.held
        contender.release()
        methods = [line.split(":", 1)[1] for line in log_file.read_text(encoding="utf-8").splitlines()]
        assert methods == ["hello", "cancel", "shutdown"], f"Expected single close sequence, got {methods}"
    finally:
        adapter.reset_runtime_for_testing()

    # Standalone HelperDriver.start() failure still cleans up its subprocess directly.
    standalone_log = tmp_path / "standalone.log"
    standalone_helper = tmp_path / "helper_standalone_bad_hello.py"
    standalone_helper.write_text(
        f"""import json, sys
for line in sys.stdin:
    req = json.loads(line)
    rid, method = req["id"], req["method"]
    with open({str(standalone_log)!r}, "a", encoding="utf-8") as fh:
        fh.write(method + "\\n")
    if method == "hello":
        print(json.dumps(dict(id=rid, ok=False, error=dict(code="unavailable", message="bad hello"))), flush=True)
    elif method == "shutdown":
        print(json.dumps(dict(id=rid, ok=True, result=dict(shutdown=True))), flush=True)
        break
""",
        encoding="utf-8",
    )
    drv = HelperDriver(
        Owner(("s-standalone", "session", ""), "session", 0.0),
        ComputerConfig(lease_dir=str(tmp_path / "lease-standalone"), session_idle_seconds=0.0),
        helper_argv=[python, "-u", str(standalone_helper)],
    )
    with pytest.raises(ComputerError, match="bad hello"):
        await drv.start()
    assert not drv.is_open
    assert standalone_log.read_text(encoding="utf-8").splitlines() == ["hello", "shutdown"]


async def test_release_held_inputs_requires_strict_boolean_true(tmp_path: Path) -> None:
    import sys

    python = getattr(sys, "_base_executable", sys.executable)
    helper = tmp_path / "helper_release_str_false.py"
    helper.write_text(
        """import json, sys
win = dict(window_id="w:1001:42:99", pid=42, title="Demo", app_id="demo")
state = dict(platform="windows", active_window=win, target_window_id=win["window_id"], windows=[win], elements=[])
for line in sys.stdin:
    req = json.loads(line)
    rid = req["id"]
    method = req["method"]
    if method == "hello":
        print(json.dumps(dict(id=rid, ok=True, result=dict(state=state, protocol_version=2, capabilities=["targeted_hid"]))), flush=True)
    elif method == "release_held_inputs":
        print(json.dumps(dict(id=rid, ok=True, result=dict(released="false"))), flush=True)
    elif method == "shutdown":
        print(json.dumps(dict(id=rid, ok=True, result=dict(shutdown=True))), flush=True)
        break
    else:
        print(json.dumps(dict(id=rid, ok=True, result=dict(state=state))), flush=True)
""",
        encoding="utf-8",
    )
    drv = HelperDriver(
        Owner(("s-rel-str", "session", ""), "session", 0.0),
        ComputerConfig(lease_dir=str(tmp_path / "lease-rel"), session_idle_seconds=0.0),
        helper_argv=[python, "-u", str(helper)],
    )
    await drv.start()
    try:
        with pytest.raises(ComputerError, match="failed to release all held inputs"):
            await drv.release_held_inputs()
    finally:
        await drv.close()


async def test_disconnect_with_unsettled_input_requires_confirmation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    class DisconnectOnAct(_ControllableChildProcess):
        def _on_write(self, line: bytes, *, reply_hello: bool) -> None:
            super()._on_write(line, reply_hello=reply_hello)
            if json.loads(line)["method"] == "act":
                self.push_eof()

    proc = DisconnectOnAct()
    monkeypatch.setattr(driver_mod, "spawn_helper", lambda argv, log_path: proc)
    owner = Owner(("disconnect", "session", ""), "session", 0.0)
    drv = HelperDriver(owner, ComputerConfig(), helper_argv=["fake"])
    await drv.start()
    with pytest.raises(ComputerError):
        await drv.act([NormalizedStep("wait", timeout_ms=1)])
    assert proc.alive and not drv.is_connected
    with pytest.raises(ComputerError, match="without confirming clean shutdown/input release"):
        await drv.close()
    assert drv.peek_shutdown_error() is not None
    assert not drv.is_open and proc.terminate_calls == 1


async def test_close_distinguishes_waiter_and_worker_cancellation(monkeypatch: pytest.MonkeyPatch) -> None:
    shutdown = threading.Event()

    class PausedShutdown(_ControllableChildProcess):
        def _on_write(self, line: bytes, *, reply_hello: bool) -> None:
            if json.loads(line)["method"] == "shutdown":
                shutdown.set()
                return
            super()._on_write(line, reply_hello=reply_hello)

    proc = PausedShutdown()
    monkeypatch.setattr(driver_mod, "spawn_helper", lambda argv, log_path: proc)
    drv = HelperDriver(Owner(("cancel", "session", ""), "session", 0.0), ComputerConfig(), helper_argv=["fake"])
    await drv.start()
    waiter = asyncio.create_task(drv.close())
    assert await asyncio.to_thread(shutdown.wait, 2)
    waiter.cancel()
    with pytest.raises(asyncio.CancelledError):
        await waiter
    assert drv.is_open
    drv.terminate_sync()
    assert not drv.is_open
    await drv.close()
    await drv.close()
    assert proc.terminate_calls == 1
