# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Retired sandbox resources go away without weakening live owners' access boundaries."""

from __future__ import annotations

import asyncio
import os
import socket
import weakref
from pathlib import Path
from types import SimpleNamespace

import psutil
import pytest

from chrys.foundation.platform import process
from chrys.foundation.sandbox.process import client, policy, reads, spawn
from chrys.foundation.sandbox.process.runtime import confine
from tests.support.waiting import wait_for

from .conftest import Sandbox, needs_kernel
from .test_broker_hardening import Broker, _start_helper
from .test_broker_hardening import broker as broker
from .test_event_table import home as home
from .test_event_table import rt as rt
from .test_execution_lifetime import _middleware


@pytest.mark.skipif(not hasattr(socket, "recv_fds"), reason="needs POSIX socket transport")
@pytest.mark.parametrize("ready", [False, True])
def test_disconnected_file_helper_closes_its_socket(ready: bool) -> None:
    from chrys.foundation.sandbox.process.file_helper import FileHelper, HelperGone

    local, remote = socket.socketpair()
    with local, remote:
        helper = FileHelper(local, frozenset(), 1)
        helper.ready = ready
        remote.close()
        with pytest.raises(HelperGone):
            helper.request({"op": "open"})
        assert helper.closed and local.fileno() == -1
        helper.retire()


@pytest.mark.skipif(not hasattr(socket, "send_fds"), reason="needs POSIX socket transport")
def test_broker_disconnect_closes_control_and_reports_once(rt: client.Runtime) -> None:
    local, remote = socket.socketpair()
    with local, remote:
        rt._control = local
        rt.status.state = "active"
        remote.close()
        for _ in range(2):
            with pytest.raises(confine.ConfineError):
                rt._call({"op": "ping"})
        assert local.fileno() == -1 and rt._control is None
        snapshot = rt.status_snapshot()
        assert snapshot.state == "degraded"
        assert len(snapshot.reasons) == 1


@pytest.mark.parametrize("operation", ["start", "slot"])
def test_failed_broker_setup_closes_both_sockets(
    rt: client.Runtime, monkeypatch: pytest.MonkeyPatch, operation: str
) -> None:
    pair = socket.socketpair()
    monkeypatch.setattr(socket, "socketpair", lambda: pair)

    def fail(*args, **kwargs):
        raise OSError("process unavailable")

    with pair[0], pair[1]:
        if operation == "start":
            monkeypatch.setattr(client.subprocess, "Popen", fail)
            with pytest.raises(OSError, match="process unavailable"):
                rt.start_broker()
        else:
            with pytest.raises(confine.ConfineError):
                rt.reserve_slot(None, unconfined=True)
        assert all(sock.fileno() == -1 for sock in pair)


@needs_kernel
async def test_retired_helpers_are_reaped_without_another_spawn(broker: Broker) -> None:
    helpers = [await asyncio.to_thread(_start_helper, broker) for _ in range(5)]
    assert all(helper is not None for helper in helpers)
    for helper in helpers:
        assert helper is not None
        ready, _fds = await asyncio.to_thread(confine.recv, helper)
        assert ready is not None and ready.get("ready")
    children = psutil.Process(broker.process.pid).children()
    assert len(children) == 5
    try:
        for helper in helpers:
            assert helper is not None
            helper.close()
        await wait_for(lambda: all(not child.is_running() for child in children))
        assert broker.alive()
    finally:
        for helper in helpers:
            if helper is not None:
                helper.close()


@needs_kernel
async def test_broker_shutdown_reaps_an_open_helper(broker: Broker) -> None:
    helper = await asyncio.to_thread(_start_helper, broker)
    assert helper is not None
    children = psutil.Process(broker.process.pid).children()
    assert len(children) == 1
    try:
        broker.control.close()
        await wait_for(lambda: broker.process.poll() is not None)
        assert all(not child.is_running() for child in children)
    finally:
        helper.close()


def test_session_registration_prunes_finished_links_but_keeps_live_descendants(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(process, "_linked_sessions", {})
    process.link_process_session(1, lambda: 4321)
    process.link_process_session(2, lambda: 0)
    for pid in range(3, 260):
        process.link_process_session(pid, lambda: -1)
    assert len(process._linked_sessions) <= 66
    assert process._linked_session(1) == 4321
    assert 2 in process._linked_sessions


def test_stale_resolution_cannot_remove_a_replacement_link(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(process, "_linked_sessions", {})

    def replaced() -> int:
        process.link_process_session(123, lambda: 456)
        return -1

    process.link_process_session(123, replaced)
    process._linked_session(123)
    assert process._linked_session(123) == 456


def test_evicted_slot_of_finished_stub_is_retired(rt: client.Runtime, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(process, "_linked_sessions", {})
    monkeypatch.setattr(rt, "slot_pid", lambda slot: 0)
    owner = SimpleNamespace(returncode=0)
    # The runtime's hook owns a Popen; this explicit double avoids stealing a child watcher's waitpid.
    spawn._link_session(os.getpid(), rt, 5000, lambda: owner)
    assert process._linked_session(os.getpid()) == 0
    assert os.getpid() not in process._linked_sessions


@pytest.mark.parametrize("live_command", [False, True])
def test_finished_stub_preserves_live_command_descendants(
    rt: client.Runtime, monkeypatch: pytest.MonkeyPatch, live_command: bool
) -> None:
    monkeypatch.setattr(process, "_linked_sessions", {})
    monkeypatch.setattr(rt, "slot_pid", lambda slot: 4321)
    monkeypatch.setattr(spawn, "_still_the_command", lambda pid, parent: live_command)
    owner = SimpleNamespace(returncode=0)
    spawn._link_session(os.getpid(), rt, 1, lambda: owner)
    assert process._linked_session(os.getpid()) == (4321 if live_command else 0)
    assert (os.getpid() in process._linked_sessions) is live_command


def test_reused_stub_pid_cannot_reach_the_old_command(rt: client.Runtime, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(process, "_linked_sessions", {})
    monkeypatch.setattr(rt, "slot_pid", lambda slot: 4321)
    monkeypatch.setattr(spawn, "_still_the_command", lambda pid, parent: True)
    spawn._link_session(os.getpid(), rt, 1)
    assert process._linked_session(os.getpid()) == 4321
    monkeypatch.setattr(psutil, "Process", lambda pid: SimpleNamespace(create_time=lambda: -1))
    assert process._linked_session(os.getpid()) == 0
    assert os.getpid() not in process._linked_sessions


@needs_kernel
async def test_runtime_reaps_its_broker_after_control_closes(rt: client.Runtime) -> None:
    await asyncio.to_thread(rt.start_broker)
    child = psutil.Process(rt.broker_pid())
    assert rt._control is not None
    control = rt._control
    rt.close_control()
    assert control.fileno() == -1
    await wait_for(lambda: not child.is_running())


@needs_kernel
def test_real_finished_commands_do_not_accumulate_links(sandbox: Sandbox) -> None:
    observed = sandbox.run(
        """
from chrys.foundation.platform import process
before = len(process._linked_sessions)
# Pruning starts at 32 links. Cross that threshold twice with real
# launches. The registration tests exercise 259 links and per-launch cost.
for _ in range(65):
    subprocess.run(['/bin/sh', '-c', 'exit 0'], check=True)
results['remaining'] = len(process._linked_sessions) - before
results['usable'] = subprocess.check_output(['/bin/cat', os.path.join(WS, 'f.txt')], text=True)
results['denied'] = subprocess.run(['/bin/cat', os.path.join(OTHER, 'f.txt')], capture_output=True).returncode
"""
    )
    assert observed["remaining"] < 64
    assert observed["usable"] == "WS"
    assert observed["denied"] != 0


def test_link_does_not_keep_a_runtime_alive(rt: client.Runtime, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(process, "_linked_sessions", {})
    runtime = client.Runtime(config_dir=rt.config_dir, settings=rt.settings)
    ref = weakref.ref(runtime)
    spawn._link_session(os.getpid(), runtime, 1)
    del runtime
    assert ref() is None
    assert process._linked_session(os.getpid()) == 0
    assert os.getpid() not in process._linked_sessions


async def test_closed_adapter_releases_host_and_cannot_revoke_a_new_owners_turn(
    rt: client.Runtime, home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    mw, _bus, _latch = _middleware(rt, home, monkeypatch)
    calls = mw._guard_calls
    await mw.close()
    assert calls._host is None
    scope = policy.Scope(key="lifetime", roots=(str(home / "ws"),), workdir_root=str(home / "ws"))
    rt.hold_scope(scope.key)
    rt.bind_scope(scope)
    try:
        grant = rt.grant(scope, "turn", str(home / "other"))
        calls.end_turn()
        calls.close()
        assert grant in rt.grants.entries(scope.key)
        ran = []

        async def proceed() -> None:
            ran.append(True)

        with pytest.raises(asyncio.CancelledError):
            await calls.run(None, proceed)
        assert not ran
    finally:
        rt.release_scope(scope.key)


async def test_close_during_path_preparation_cannot_run_or_recreate_scope(
    rt: client.Runtime, home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from tests.service.agent_middleware.test_approval import _ctx

    mw, _bus, _latch = _middleware(rt, home, monkeypatch)
    original = reads.candidate_paths

    def prepare(kind, arguments, cwd):
        result = original(kind, arguments, cwd)
        mw._guard_calls.close()
        return result

    monkeypatch.setattr(reads, "candidate_paths", prepare)
    ran = []

    async def proceed() -> None:
        ran.append(True)

    try:
        with pytest.raises(asyncio.CancelledError):
            await mw._guard_calls.run(_ctx("read_file", "filesystem.read", {"path": str(home / "ws")}), proceed)
        assert not ran
        assert "lifetime" not in rt._scopes
    finally:
        await mw.close()


@pytest.mark.parametrize("first_fails", [False, True])
async def test_parallel_tool_denials_stay_with_their_call(rt, home, monkeypatch, first_fails):
    from chrys.foundation.events.types import SandboxAccessDenied
    from chrys.service.agent_middleware.events.hook_dispatch import set_call_id
    from tests.service.agent_middleware.test_approval import _ctx
    from tests.support.event_capture import capture_events

    mw, bus, _latch = _middleware(rt, home, monkeypatch)
    seen = await capture_events(bus, SandboxAccessDenied)
    first_recorded = asyncio.Event()
    release_first = asyncio.Event()
    first = _ctx("test_tool", "test", {})
    second = _ctx("test_tool", "test", {})
    set_call_id(first, "first")
    set_call_id(second, "second")
    path_a, path_b = str(home / "first"), str(home / "second")

    async def run_first():
        await asyncio.to_thread(rt.record_denial, path_a, "lifetime", "", "denied")
        first_recorded.set()
        await release_first.wait()
        if first_fails:
            raise PermissionError("tool refused by its file hook")

    async def run_second():
        rt.record_denial(path_b, "lifetime", "", "denied")

    task = asyncio.create_task(mw._guard_calls.run(first, run_first))
    try:
        await wait_for(first_recorded.is_set)
        await mw._guard_calls.run(second, run_second)
        assert [event.path for event in seen] == [path_b]
        release_first.set()
        if first_fails:
            with pytest.raises(PermissionError, match="tool refused"):
                await task
        else:
            await task
        assert [(event.path, event.tool_call_id) for event in seen] == [(path_b, "second"), (path_a, "first")]
    finally:
        release_first.set()
        await asyncio.gather(task, return_exceptions=True)
        await mw.close()


def test_last_owner_discards_unsaved_audit_lines_but_sibling_does_not(rt: client.Runtime) -> None:
    rt.hold_scope("unsaved")
    rt.hold_scope("unsaved")
    rt.audit("test", scope="unsaved")
    rt.release_scope("unsaved")
    assert rt._session_lines["unsaved"]
    rt.release_scope("unsaved")
    assert "unsaved" not in rt._session_lines
    rt.audit("late_cleanup", scope="unsaved")
    assert "unsaved" not in rt._session_lines
    assert "late_cleanup" in rt.audit_path.read_text(encoding="utf-8")


def test_retired_workspace_caches_do_not_grow_or_rebind_a_live_git_root(
    rt: client.Runtime, home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = str(home / "ws")
    rt.register_roots("active", [root])
    git_dir = str(home / "original-git")
    monkeypatch.setattr(policy, "git_write_paths", lambda root, read, *, opened: [git_dir])
    assert rt._git_dirs([root]) == [git_dir]
    git_dir = str(home / "substituted-git")
    for index in range(300):
        temporary = str(home / f"temporary-{index}")
        rt.register_roots("temporary", [temporary])
        rt._git_dirs([temporary])
        rt._writable_only([temporary])
        rt.unregister_roots("temporary")
    assert len(rt._git_write_paths) <= 256
    assert len(rt._write_protected) <= 256
    assert rt._git_dirs([root]) == [str(home / "original-git")]
    rt.register_roots("sibling", [root])
    rt.unregister_roots("active")
    assert rt._git_dirs([root]) == [str(home / "original-git")]
    rt.unregister_roots("sibling")
    assert root not in rt._git_write_paths
    for index in range(300):
        rt._git_dirs([str(home / f"one-shot-{index}")])
    assert not rt._git_write_paths


@needs_kernel
async def test_helpers_close_before_outstanding_command_slots(broker: Broker) -> None:
    helper = await asyncio.to_thread(_start_helper, broker)
    assert helper is not None
    children = psutil.Process(broker.process.pid).children()
    assert len(children) == 1
    slot = broker.reserve(broker.profile())
    try:
        broker.control.close()
        await wait_for(lambda: not children[0].is_running(), description="release helper while command slot is open")
    finally:
        slot.close()
        helper.close()
    await wait_for(lambda: broker.process.poll() is not None)


def test_session_link_cleanup_is_bounded_per_launch(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(process, "_linked_sessions", {})
    calls = 0

    def finished() -> int:
        nonlocal calls
        calls += 1
        return -1

    for pid in range(1, 260):
        calls = 0
        process.link_process_session(pid, finished)
        assert calls <= 4
    assert len(process._linked_sessions) < 64
