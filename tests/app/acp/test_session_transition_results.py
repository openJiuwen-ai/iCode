# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""ACP transition ownership survives replay, queueing and concurrent close/delete."""

from __future__ import annotations

import asyncio
from dataclasses import replace
from unittest.mock import create_autospec

import pytest

from chrys.app.acp.server import ChrysAcpServer
from chrys.app.acp.session_manager import AcpSessionError, ManagedSession
from tests.app.acp._server_fakes import _FakeClient
from tests.app.acp._session_manager_fakes import _manager
from tests.support.rollback_spec import ask
from tests.support.waiting import wait_for
from tests.support.workspace_engine import workspace_case as workspace_case


class _Host:
    def __init__(self, engine):
        self.engine = engine
        self.event_bus = engine.event_bus
        self.shutdowns = 0
        self.cancels = 0

    @property
    def rollbacks(self):
        from chrys.sdk import SessionRollbacks

        return SessionRollbacks(self.event_bus, self.engine.rollback.preview)

    @property
    def session_id(self):
        return self.engine.session_id

    async def cancel_current_turn(self):
        self.cancels += 1
        from chrys.foundation.events.types import UserInterrupt

        await self.event_bus.publish(UserInterrupt(session_id=self.session_id))

    async def shutdown(self):
        self.shutdowns += 1
        await self.engine.shutdown()


async def _active(workspace_case, tmp_path):
    engine = await workspace_case(tmp_path)
    await ask(engine, "first")
    await ask(engine, "second")
    manager = _manager(str(tmp_path), workspace_case.store)
    host = _Host(engine)
    session = ManagedSession(session_id=engine.session_id, initial_cwd=str(tmp_path), host=host)
    manager._sessions[session.session_id] = session
    return manager, session


@pytest.mark.parametrize("changed", ["turn", "revision", "cwd", "build", "host"])
async def test_queued_rollback_revalidates_captured_host_and_all_four_values(workspace_case, tmp_path, changed):
    manager, session = await _active(workspace_case, tmp_path)
    engine = session.host.engine
    entered = asyncio.Event()
    acquire = session.mutation_lock.acquire

    async def acquire_observed():
        entered.set()
        return await acquire()

    # The request has sampled the four values when it reaches the mutation lock.
    session.mutation_lock.acquire = acquire_observed
    await acquire()
    task = asyncio.create_task(
        manager.rollback(session.session_id, target_turn=1, revert_changes=False, selected_paths=None)
    )
    try:
        await entered.wait()
        assert not task.done()
        if changed == "turn":
            engine.session.turn_number += 1
        elif changed == "revision":
            engine.turns.turn_state.lease.advance_conversation_revision()
        elif changed == "build":
            engine.permits.advance_build_generation()
        elif changed == "cwd":
            other = tmp_path / "other"
            other.mkdir()
            plan = engine.session.workspace_plan
            engine.session.workspace_plan = replace(plan, workspace=replace(plan.workspace, primary_cwd=str(other)))
        else:
            manager._sessions[session.session_id] = replace(session)
        session.mutation_lock.release()
        with pytest.raises(
            AcpSessionError, match="not active" if changed == "host" else "conversation|workspace or runtime"
        ):
            await task
    finally:
        session.mutation_lock.acquire = acquire
        if session.mutation_lock.locked():
            session.mutation_lock.release()
        await asyncio.gather(task, return_exceptions=True)
        manager._sessions[session.session_id] = session
        await manager.close(session.session_id)


@pytest.mark.parametrize("late_failure", [False, True])
async def test_replay_uses_original_host_while_close_and_delete_join_one_task(
    workspace_case, tmp_path, monkeypatch, late_failure
):
    manager, session = await _active(workspace_case, tmp_path)
    server = ChrysAcpServer(manager, initial_vision=False)
    client = _FakeClient()
    server.on_connect(client)
    replay_entered, release_replay = asyncio.Event(), asyncio.Event()
    closing = asyncio.Event()
    synchronize = server._synchronize_rollback
    release_waits = manager.release_waits
    cleared = []
    manager.clear_cancellation_state = cleared.append
    deletes = []
    delete = workspace_case.store.delete_session

    async def delete_once(session_id, *, allow_active=False):
        deletes.append(session_id)
        await delete(session_id, allow_active=allow_active)

    monkeypatch.setattr(workspace_case.store, "delete_session", delete_once)
    if late_failure:
        save = session.host.engine.writer.save_current_session
        monkeypatch.setattr(
            session.host.engine.writer, "save_current_session", create_autospec(save, return_value=False)
        )

    async def blocked_sync(original, result):
        assert original is session
        replay_entered.set()
        await release_replay.wait()
        await synchronize(original, result)

    async def release(original):
        assert original is session
        closing.set()
        await release_waits(original)

    manager.release_waits = release
    rollback = asyncio.create_task(
        manager.rollback(
            session.session_id, target_turn=1, revert_changes=True, selected_paths=None, synchronize=blocked_sync
        )
    )
    close = delete_task = prompt = None
    try:
        await replay_entered.wait()
        assert session.prompt_lock.locked() and session.mutation_lock.locked()
        prompt_entered = asyncio.Event()

        async def prompt_waiting():
            async with session.prompt_lock:
                prompt_entered.set()

        prompt = asyncio.create_task(prompt_waiting())
        close = asyncio.create_task(manager.close(session.session_id))
        await closing.wait()
        delete_task = asyncio.create_task(manager.delete_session(cwd=str(tmp_path), session_id=session.session_id))
        await wait_for(lambda: session.delete_requested, description="delete joined the closing host")
        assert not prompt_entered.is_set() and not close.done() and not delete_task.done()

        def forbid_lookup(_session_id):
            raise AssertionError("Replay must use the captured ManagedSession.")

        monkeypatch.setattr(manager, "get", forbid_lookup)
        close.cancel()
        release_replay.set()
        if late_failure:
            with pytest.raises(AcpSessionError, match="Rolled back to turn 1, but"):
                await rollback
        else:
            assert (await rollback).reached_target is True
        with pytest.raises(asyncio.CancelledError):
            await close
        await delete_task
        await prompt
        assert session.host.shutdowns == 1
        assert session.host.cancels == 1
        assert deletes == cleared == [session.session_id]
        assert session.session_id not in manager._sessions
        assert manager._delete_claims == {}
        assert [method for method, _ in client.ext_notifications].count("chrys/rollback_result") == 1
        assert [method for method, _ in client.ext_notifications].count("chrys/runtime_update") == 1
    finally:
        release_replay.set()
        await asyncio.gather(
            *(task for task in (rollback, close, delete_task, prompt) if task is not None), return_exceptions=True
        )
        if late_failure:
            monkeypatch.setattr(session.host.engine.writer, "save_current_session", save)
        await manager.close(session.session_id)


async def test_welcome_rollback_sync_does_not_read_history(workspace_case, tmp_path, monkeypatch):
    manager, session = await _active(workspace_case, tmp_path)
    server = ChrysAcpServer(manager, initial_vision=False)
    client = _FakeClient()
    server.on_connect(client)
    session.answer_message_ids = {"old-turn": ("old-message",)}

    async def must_not_replay(*args, **kwargs):
        raise AssertionError("Welcome has no history to read.")

    monkeypatch.setattr("chrys.app.acp.server.replay_session_history", must_not_replay)
    try:
        result = await manager.rollback(
            session.session_id,
            target_turn=0,
            revert_changes=False,
            selected_paths=None,
            synchronize=server._synchronize_rollback,
        )
        assert result.reached_target is True
        assert session.answer_message_ids == {}
        assert [method for method, _ in client.ext_notifications] == ["chrys/rollback_result"]
        plans = [notification.update for notification in client.updates if notification.update.session_update == "plan"]
        assert len(plans) == 1 and plans[0].entries == []
    finally:
        await manager.close(session.session_id)


@pytest.mark.parametrize("deleting", [False, True])
async def test_cancelling_close_task_drains_shutdown_and_final_cleanup(workspace_case, tmp_path, deleting):
    manager, session = await _active(workspace_case, tmp_path)
    entered, release = asyncio.Event(), asyncio.Event()
    cleared, deleted = [], []
    manager.clear_cancellation_state = cleared.append
    original_delete = workspace_case.store.delete_session

    async def delete_once(sid):
        deleted.append(sid)
        await original_delete(sid)

    workspace_case.store.delete_session = delete_once
    release_waits = manager.release_waits

    async def blocked(original):
        entered.set()
        await release.wait()
        await release_waits(original)

    manager.release_waits = blocked
    operation = asyncio.create_task(
        manager.delete_session(cwd=str(tmp_path), session_id=session.session_id)
        if deleting
        else manager.close(session.session_id)
    )
    try:
        await entered.wait()
        assert session.close_task is not None
        session.close_task.cancel()
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await operation
        assert session.host.shutdowns == session.host.cancels == 1
        assert cleared == [session.session_id]
        assert deleted == ([session.session_id] if deleting else [])
        assert session.session_id not in manager._sessions
        assert not manager._delete_claims
    finally:
        release.set()
        await asyncio.gather(operation, return_exceptions=True)
        await manager.close(session.session_id)


async def test_delete_error_is_reported_only_to_delete_joiner(workspace_case, tmp_path, monkeypatch):
    manager, session = await _active(workspace_case, tmp_path)
    entered, release = asyncio.Event(), asyncio.Event()
    release_waits = manager.release_waits
    cleared = []
    manager.clear_cancellation_state = cleared.append

    async def blocked(original):
        entered.set()
        await release.wait()
        await release_waits(original)

    async def fail_delete(sid):
        raise OSError("disk deletion failed")

    manager.release_waits = blocked
    monkeypatch.setattr(workspace_case.store, "delete_session", fail_delete)
    closing = asyncio.create_task(manager.close(session.session_id))
    await entered.wait()
    deleting = asyncio.create_task(manager.delete_session(cwd=str(tmp_path), session_id=session.session_id))
    try:
        await wait_for(lambda: session.delete_requested, description="delete joined close")
        release.set()
        await closing
        with pytest.raises(OSError, match="disk deletion failed"):
            await deleting
        assert session.host.shutdowns == 1 and cleared == [session.session_id]
        assert session.session_id not in manager._sessions and not manager._delete_claims
    finally:
        release.set()
        await asyncio.gather(closing, deleting, return_exceptions=True)
        await manager.close(session.session_id)


async def test_shutdown_failure_never_deletes_archive_but_cleans_manager(workspace_case, tmp_path, monkeypatch):
    manager, session = await _active(workspace_case, tmp_path)
    shutdown = session.host.shutdown
    delete = create_autospec(workspace_case.store.delete_session)
    cleared = []
    manager.clear_cancellation_state = cleared.append
    monkeypatch.setattr(workspace_case.store, "delete_session", delete)

    async def failing_shutdown():
        await shutdown()
        raise OSError("host shutdown failed")

    monkeypatch.setattr(session.host, "shutdown", failing_shutdown)
    with pytest.raises(OSError, match="host shutdown failed"):
        await manager.delete_session(cwd=str(tmp_path), session_id=session.session_id)
    delete.assert_not_awaited()
    assert cleared == [session.session_id]
    assert session.session_id not in manager._sessions
    assert manager._delete_claims == {}
    assert await workspace_case.store.load_session(session.session_id) is not None


async def test_runtime_retirement_survives_cancel_before_close_task_claim(workspace_case, tmp_path):
    from chrys.foundation.events.types import SetApprovalMode

    manager, session = await _active(workspace_case, tmp_path)
    engine = session.host.engine
    lost = asyncio.Event()
    lock = manager._saved_session_lock(session.session_id)
    await lock.acquire()

    async def lose_runtime(_event):
        await engine.shutdown()
        lost.set()

    await engine.event_bus.subscribe(SetApprovalMode, lose_runtime)
    operation = asyncio.create_task(manager.set_approval_mode(session.session_id, "manual"))
    try:
        await wait_for(lambda: lost.is_set() or operation.done(), description="mutation loses its runtime")
        if operation.done():
            await operation
        await wait_for(lambda: session.closing, description="runtime audit marks the captured host closing")
        assert session.close_task is None
        assert not operation.done()
        operation.cancel()
        # Cancellation must not strand retirement before it can claim the close task.
        lock.release()
        with pytest.raises(asyncio.CancelledError):
            await operation
        assert session.close_task is not None and session.close_task.done()
        assert session.host.shutdowns == 1
        assert session.session_id not in manager._sessions
        assert manager._delete_claims == {}
    finally:
        if lock.locked():
            lock.release()
        await asyncio.gather(operation, return_exceptions=True)
        await engine.event_bus.unsubscribe(SetApprovalMode, lose_runtime)
        await manager.close(session.session_id)


async def test_delete_session_cancelled_during_cwd_validation_does_not_delete(workspace_case, tmp_path, monkeypatch):
    import threading

    project = tmp_path / "project"
    project.mkdir()
    session_id = "cancel-before-claim-session"
    await workspace_case.store.save_session(
        session_id,
        {"messages": []},
        agent_profile="Code",
        primary_cwd=str(project),
    )
    manager = _manager(str(project), workspace_case.store)
    entered = threading.Event()
    release = threading.Event()
    original_validate = manager._validate_saved_cwd

    def slow_validate(meta, requested_cwd):
        entered.set()
        release.wait(timeout=5.0)
        return original_validate(meta, requested_cwd)

    monkeypatch.setattr(manager, "_validate_saved_cwd", slow_validate)
    delete_task = asyncio.create_task(manager.delete_session(cwd=str(project), session_id=session_id))
    try:
        await wait_for(entered.is_set, description="saved cwd validation started")
        assert session_id not in manager._delete_claims
        delete_task.cancel()
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await delete_task
        assert session_id not in manager._delete_claims
        assert await workspace_case.store.load_session(session_id) is not None
    finally:
        release.set()
        await asyncio.gather(delete_task, return_exceptions=True)


async def test_delete_session_rejects_old_cwd_while_set_workspace_synchronizes(workspace_case, tmp_path):
    project_a = tmp_path / "project_a"
    project_b = tmp_path / "project_b"
    project_a.mkdir()
    project_b.mkdir()
    manager, session = await _active(workspace_case, tmp_path)
    await workspace_case.store.save_session(
        session.session_id,
        {"messages": []},
        agent_profile="Code",
        primary_cwd=str(session.cwd),
    )
    old_cwd = session.cwd
    sync_started = asyncio.Event()
    release_sync = asyncio.Event()

    async def slow_sync(_session, _updated) -> None:
        sync_started.set()
        await release_sync.wait()

    switch_task = asyncio.create_task(manager.set_workspace(session.session_id, str(project_b), synchronize=slow_sync))
    try:
        await wait_for(sync_started.is_set, description="set_workspace reached synchronize after installing B")
        with pytest.raises(AcpSessionError, match="belongs to cwd"):
            await manager.delete_session(cwd=old_cwd, session_id=session.session_id)
        release_sync.set()
        updated = await switch_task
        assert updated.primary_cwd == str(project_b.resolve())
        assert await workspace_case.store.load_session(session.session_id) is not None
    finally:
        release_sync.set()
        await asyncio.gather(switch_task, return_exceptions=True)
        await manager.close(session.session_id)


async def test_set_workspace_cancelled_after_install_still_synchronizes(workspace_case, tmp_path, monkeypatch):
    project_b = tmp_path / "project_b"
    project_b.mkdir()
    manager, session = await _active(workspace_case, tmp_path)
    synced: list[str] = []
    engine = session.host.engine
    original_finish = engine._loader._finish_workspace_install
    release_entered = asyncio.Event()
    proceed = asyncio.Event()

    async def finish_then_pause(replaced, **kwargs):
        # Pause during real old-build teardown after install has already committed B.
        release_entered.set()
        await proceed.wait()
        return await original_finish(replaced, **kwargs)

    async def sync_runtime(target_session, _updated) -> None:
        synced.append(target_session.cwd)

    monkeypatch.setattr(engine._loader, "_finish_workspace_install", finish_then_pause)
    switch_task = asyncio.create_task(
        manager.set_workspace(session.session_id, str(project_b), synchronize=sync_runtime)
    )
    try:
        await wait_for(release_entered.is_set, description="old-build teardown entered after installing B")
        switch_task.cancel()
        proceed.set()
        with pytest.raises(asyncio.CancelledError):
            await switch_task
        assert synced == [str(project_b.resolve())]
        assert session.cwd == str(project_b.resolve())
    finally:
        proceed.set()
        await asyncio.gather(switch_task, return_exceptions=True)
        await manager.close(session.session_id)


async def test_acp_set_workspace_and_cold_load_preserve_configuration_hints(workspace_case, tmp_path, monkeypatch):
    from chrys.foundation.config import yaml_store
    from chrys.foundation.events.types import Error, SessionTransitionResult
    from chrys.foundation.i18n.formatting import format_message
    from chrys.orchestration.session_host import HeadlessRunError

    hint = yaml_store._UNREADABLE.bind(path="settings.yaml", detail="sharing violation")
    hint_text = format_message(hint)

    # 1. session/set_workspace error preserves display_hint in AcpSessionError
    manager, session = await _active(workspace_case, tmp_path)
    project_b = tmp_path / "project_b"
    project_b.mkdir()

    async def fail_with_hint(command):
        command.result = SessionTransitionResult(
            request_id=command.event_id,
            session_id=session.session_id,
            runtime_session_id=session.session_id,
            error=Error(
                code="workspace_change_failed",
                message="Could not load workspace settings.",
                display_hint=hint,
                session_id=session.session_id,
            ),
        )

    monkeypatch.setattr(session.host.event_bus, "publish", fail_with_hint)
    try:
        with pytest.raises(AcpSessionError) as exc_info:
            await manager.set_workspace(session.session_id, str(project_b))
        assert hint_text in str(exc_info.value)
    finally:
        await manager.close(session.session_id)

    # 2. cold session/load HeadlessRunError preserves display_hint in AcpSessionError
    cold_id = "cold-load-hint-session"
    await workspace_case.store.save_session(
        cold_id,
        {"messages": []},
        agent_profile="Code",
        primary_cwd=str(project_b),
    )
    cold_manager = _manager(str(project_b), workspace_case.store)

    async def fail_start(_host, _warnings):
        raise HeadlessRunError(
            Error(
                code="session_restore_failed",
                message="Could not rebuild session.",
                display_hint=hint,
                session_id=cold_id,
            )
        )

    monkeypatch.setattr(cold_manager, "_start_host", fail_start)
    with pytest.raises(AcpSessionError) as cold_exc:
        await cold_manager.load_session(cwd=str(project_b), session_id=cold_id, mcp_servers=None)
    assert hint_text in str(cold_exc.value)


@pytest.mark.parametrize("entry", ["set_workspace", "slash"])
async def test_workspace_install_failure_still_synchronizes_runtime(workspace_case, tmp_path, monkeypatch, entry):
    from chrys.service.workspaces.commands import WorkspaceCommand

    manager, session = await _active(workspace_case, tmp_path)
    destination = tmp_path / "destination"
    destination.mkdir()
    engine = session.host.engine
    original_finish = engine.loader._finish_workspace_install
    server = ChrysAcpServer(manager, initial_vision=False)
    client = _FakeClient()
    server.on_connect(client)
    synced = []

    async def fail_after_install(replaced, *, announce, commit):
        await original_finish(replaced, announce=announce, commit=commit)
        raise OSError("post-install teardown failed")

    send_runtime = server._send_runtime_update

    async def synchronize(original):
        assert original is session and session.mutation_lock.locked()
        synced.append(original.cwd)
        await send_runtime(original)

    monkeypatch.setattr(engine.loader, "_finish_workspace_install", fail_after_install)
    monkeypatch.setattr(server, "_send_runtime_update", synchronize)
    try:
        if entry == "set_workspace":
            from acp import RequestError

            with pytest.raises(RequestError) as exc_info:
                await server.ext_method(
                    "session/set_workspace",
                    {"sessionId": session.session_id, "primaryCwd": str(destination)},
                )
            assert exc_info.value.code == -32602
            assert "post-install teardown failed" in str(exc_info.value.data)
            methods = [method for method, _payload in client.ext_notifications]
            assert "chrys/workspace_updated" in methods
            assert "chrys/runtime_update" in methods
            assert methods.index("chrys/workspace_updated") < methods.index("chrys/runtime_update")
            ws_payload = next(
                payload for method, payload in client.ext_notifications if method == "chrys/workspace_updated"
            )
            assert ws_payload["primaryCwd"] == str(destination.resolve())
        else:
            # A real /workspace command installs a named workspace in this folder.
            response = await server._run_workspace_command(session.session_id, WorkspaceCommand("new", "Installed"))
            assert response.stop_reason == "end_turn"
            assert any(
                "post-install teardown failed" in item.update.content.text
                for item in client.updates
                if item.update.session_update == "agent_message_chunk"
            )
        expected = str(destination.resolve()) if entry == "set_workspace" else str(tmp_path)
        assert synced == [expected]
        assert session.cwd == engine.workspace_primary_cwd == expected
        methods = [method for method, _ in client.ext_notifications]
        assert methods.count("chrys/runtime_update") == 1
        if entry == "slash":
            assert methods.index("chrys/workspace_updated") < methods.index("chrys/runtime_update")
    finally:
        await manager.close(session.session_id)


@pytest.mark.parametrize("action", ["cancel", "close"])
async def test_workspace_precheck_is_abandoned_by_stop_or_close(workspace_case, tmp_path, monkeypatch, action):
    import threading

    from chrys.app.acp import session_manager
    from chrys.foundation.events.types import WorkspaceChange

    manager, session = await _active(workspace_case, tmp_path)
    original_cwd = session.cwd
    entered, release, finished = threading.Event(), threading.Event(), threading.Event()
    resolve = session_manager._resolve_dir
    commands = []

    async def observe(command):
        commands.append(command)

    def slow_resolve(path):
        entered.set()
        try:
            if not release.wait(10):
                raise TimeoutError("precheck was not released")
            return resolve(path)
        finally:
            finished.set()

    monkeypatch.setattr(session_manager, "_resolve_dir", slow_resolve)
    await session.host.event_bus.subscribe(WorkspaceChange, observe)
    task = asyncio.create_task(manager.set_workspace(session.session_id, str(tmp_path)))
    try:
        await wait_for(lambda: entered.is_set() or task.done(), description="ACP directory precheck entered")
        if task.done():
            await task
        assert entered.is_set() and not task.done()
        assert not session.mutation_lock.locked()
        await (manager.cancel(session.session_id) if action == "cancel" else manager.close(session.session_id))
        # The read is still blocked; Stop/close must finish the request without joining it.
        await wait_for(task.done, description="precheck abandoned before directory read completes")
        with pytest.raises(AcpSessionError, match="cancelled"):
            await task
        release.set()
        assert commands == [] and session.cwd == original_cwd
        assert not session.workspace_preflight_stops
        assert session.closing is (action == "close")
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)
        if entered.is_set():
            await wait_for(finished.is_set, description="abandoned directory reader finished")
        await manager.close(session.session_id)


async def test_shutdown_closes_all_hosts_before_reporting_first_failure(workspace_case, tmp_path, monkeypatch):
    manager, first = await _active(workspace_case, tmp_path)
    other = tmp_path / "other"
    other.mkdir()
    _, second = await _active(workspace_case, other)
    manager._sessions[second.session_id] = second
    entered, release = asyncio.Event(), asyncio.Event()
    shutdown = first.host.shutdown

    async def failing_shutdown():
        entered.set()
        await release.wait()
        await shutdown()
        raise OSError("first host failed")

    monkeypatch.setattr(first.host, "shutdown", failing_shutdown)
    task = asyncio.create_task(manager.shutdown())
    try:
        await wait_for(lambda: entered.is_set() or task.done(), description="first host shutdown entered")
        if task.done():
            await task
        assert entered.is_set() and not task.done()
        assert first.closing is True and second.closing is True
        with pytest.raises(AcpSessionError, match="not active"):
            manager.get(second.session_id)
        release.set()
        with pytest.raises(OSError, match="first host failed"):
            await task
        assert first.host.shutdowns == second.host.shutdowns == 1
        assert manager._sessions == {}
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)
        await manager.shutdown()


async def test_rollback_error_preserves_english_repair_hint(workspace_case, tmp_path, monkeypatch):
    from chrys.foundation.config.errors import INVALID_SETTING, ConfigError
    from chrys.foundation.i18n.formatting import format_message

    manager, session = await _active(workspace_case, tmp_path)
    engine = session.host.engine
    hint = INVALID_SETTING.bind(key="model.profile.active")
    failure = ConfigError(INVALID_SETTING.bind(key="broken"), hint=hint)
    save = engine.writer.save_current_session
    failed = False

    async def fail_final_save(*, raise_on_error=False):
        nonlocal failed
        if engine.current_turn_number == 1 and not engine.session.suppress_save and not failed:
            failed = True
            raise failure
        return await save(raise_on_error=raise_on_error)

    monkeypatch.setattr(engine.writer, "save_current_session", fail_final_save)
    try:
        with pytest.raises(AcpSessionError) as raised:
            await manager.rollback(session.session_id, target_turn=1, revert_changes=True, selected_paths=None)
        assert str(failure) in str(raised.value)
        assert format_message(hint) in str(raised.value)
    finally:
        monkeypatch.setattr(engine.writer, "save_current_session", save)
        await manager.close(session.session_id)


async def test_abortable_sender_close_settles_in_flight_and_queued_sends():
    """Closing AbortableMessageSender unblocks in-flight and queued sends so shielded sync exits."""
    from acp.task.supervisor import TaskSupervisor

    from chrys.app.acp.transport import AbortableMessageSender
    from chrys.foundation.util.once_close import finish_close

    drain_entered = asyncio.Event()
    drain_release = asyncio.Event()

    class _BlockingWriter:
        def is_closing(self) -> bool:
            return False

        def write(self, _data: bytes) -> None:
            return None

        async def drain(self) -> None:
            drain_entered.set()
            await drain_release.wait()

    supervisor = TaskSupervisor(source="test")
    sender = AbortableMessageSender(_BlockingWriter(), supervisor)  # type: ignore[arg-type]

    async def shielded_sync() -> None:
        in_flight = asyncio.create_task(sender.send({"seq": 1}))
        await wait_for(lambda: drain_entered.is_set() or in_flight.done(), description="sender entered drain")
        queued = asyncio.create_task(sender.send({"seq": 2}))
        await asyncio.gather(in_flight, queued)

    shielded = asyncio.create_task(shielded_sync())
    outer = asyncio.create_task(finish_close(shielded))
    try:
        await wait_for(
            lambda: (drain_entered.is_set() and len(sender._pending) == 2) or outer.done(),
            description="in-flight and queued sends",
        )
        assert drain_entered.is_set() and len(sender._pending) == 2 and not outer.done()
        # SDK Connection.close() closes the sender before cancelling request tasks.
        outer.cancel()
        await sender.close()
        await wait_for(lambda: not sender._pending, description="all pending sends settled on close")
        await wait_for(outer.done, description="shielded sync exited after sender close")
        with pytest.raises(asyncio.CancelledError):
            await outer
    finally:
        drain_release.set()
        if not shielded.done():
            shielded.cancel()
        if not outer.done():
            outer.cancel()
        await asyncio.gather(shielded, outer, return_exceptions=True)
        await sender.close()
        await supervisor.shutdown()


@pytest.mark.parametrize(
    ("write_error", "expected_type"),
    [
        (BrokenPipeError("peer disconnected"), BrokenPipeError),
        (OSError("transport io error"), ConnectionError),
    ],
)
async def test_abortable_sender_write_error_settles_queued_sends(
    write_error: OSError,
    expected_type: type[ConnectionError],
):
    """A pipe write error settles in-flight, queued and subsequent sends with normalized fresh exceptions."""
    from acp.task.supervisor import TaskSupervisor

    from chrys.app.acp.transport import AbortableMessageSender

    drain_entered = asyncio.Event()
    fail_drain = asyncio.Event()

    class _FailingWriter:
        def is_closing(self) -> bool:
            return False

        def write(self, _data: bytes) -> None:
            return None

        async def drain(self) -> None:
            drain_entered.set()
            await fail_drain.wait()
            raise write_error

    supervisor = TaskSupervisor(source="test")
    sender = AbortableMessageSender(_FailingWriter(), supervisor)  # type: ignore[arg-type]
    first = asyncio.create_task(sender.send({"seq": 1}))
    second: asyncio.Task[None] | None = None
    try:
        await wait_for(lambda: drain_entered.is_set() or first.done(), description="failing drain entered")
        second = asyncio.create_task(sender.send({"seq": 2}))
        await wait_for(lambda: len(sender._pending) == 2 or second.done(), description="second send queued")
        fail_drain.set()
        await wait_for(lambda: first.done() and second.done(), description="failed sends settled")
        results = await asyncio.gather(first, second, return_exceptions=True)
        assert isinstance(results[0], expected_type)
        assert isinstance(results[1], ConnectionError)
        with pytest.raises(ConnectionError):
            await sender.send({"seq": 3})
    finally:
        fail_drain.set()
        for pending_task in (first, second):
            if pending_task is not None and not pending_task.done():
                pending_task.cancel()
        await asyncio.gather(*(t for t in (first, second) if t is not None), return_exceptions=True)
        await sender.close()
        await supervisor.shutdown()


async def test_synchronize_workspace_suppresses_connection_error_during_disconnect(workspace_case, tmp_path):
    """When ACP closes mid-synchronization, ConnectionError on follow-up notifications must not escape shutdown."""
    from chrys.app.acp.server import ChrysAcpServer
    from chrys.foundation.events.types import WorkspaceUpdated
    from chrys.foundation.util.once_close import finish_close

    manager, session = await _active(workspace_case, tmp_path)

    class _DisconnectingClient:
        def __init__(self) -> None:
            self.calls = 0

        async def ext_notification(self, _method: str, _params: dict[str, object]) -> None:
            self.calls += 1
            if self.calls >= 2:
                raise ConnectionError("Connection closed")

    client = _DisconnectingClient()
    server = ChrysAcpServer(manager, initial_vision=False)
    server.on_connect(client)  # type: ignore[arg-type]
    updated = WorkspaceUpdated(session_id=session.session_id, primary_cwd=session.cwd)

    task = asyncio.create_task(finish_close(asyncio.create_task(server._synchronize_workspace(session, updated))))
    try:
        await wait_for(task.done, description="synchronize_workspace finished after disconnect")
        await task
        assert client.calls == 2
    finally:
        await manager.close(session.session_id)


@pytest.mark.parametrize("fail_final_save", [False, True])
async def test_rollback_replay_io_error_clears_stale_index_and_returns_internal_error(
    workspace_case, tmp_path, monkeypatch, fail_final_save: bool
):
    """A storage error during post-rollback replay clears stale IDs and returns internal_error (-32603)."""
    from acp import RequestError

    from chrys.app.acp.server import ChrysAcpServer

    manager, session = await _active(workspace_case, tmp_path)
    engine = session.host.engine
    save = engine.writer.save_current_session
    failed_save = False
    try:
        assert engine.current_turn_number == 2

        class _ReplayClient:
            def __init__(self) -> None:
                self.notifications: list[str] = []

            async def ext_notification(self, method: str, _params: dict[str, object]) -> None:
                self.notifications.append(method)

            async def session_update(self, *, session_id: str, update: object) -> None:
                _ = (session_id, update)

        if fail_final_save:

            async def fail_on_rollback_save(*, raise_on_error: bool = False):
                nonlocal failed_save
                if engine.current_turn_number == 1 and not engine.session.suppress_save and not failed_save:
                    failed_save = True
                    return False
                return await save(raise_on_error=raise_on_error)

            monkeypatch.setattr(engine.writer, "save_current_session", fail_on_rollback_save)

        async def fail_load_transcript(
            _session_id: str, *, prefer_recovery: bool = False, include_folds: bool = False
        ) -> object:
            _ = (prefer_recovery, include_folds)
            raise PermissionError("cannot read checkpoint")

        monkeypatch.setattr(manager.state_store, "load_session_transcript", fail_load_transcript)

        client = _ReplayClient()
        server = ChrysAcpServer(manager, initial_vision=False)
        server.on_connect(client)  # type: ignore[arg-type]
        session.answer_message_ids = {"turn-2": ("stale-id",)}

        with pytest.raises(RequestError) as raised:
            await server.ext_method(
                "session/rollback",
                {
                    "sessionId": session.session_id,
                    "targetTurn": 1,
                    "revertChanges": fail_final_save,
                },
            )
        assert raised.value.code == -32603
        details = str((raised.value.data or {}).get("details", ""))
        assert "Rolled back to turn 1" in details
        assert "cannot read checkpoint" in details
        if fail_final_save:
            assert failed_save is True
            assert "Failed to save the rolled-back session." in details
        assert session.answer_message_ids == {}
        assert engine.current_turn_number == 1
        assert "chrys/rollback_result" in client.notifications
    finally:
        monkeypatch.setattr(engine.writer, "save_current_session", save)
        await manager.close(session.session_id)


def test_abortable_sender_sdk_contract_pin():
    """Pin the ACP SDK _PendingSend payload/future shape used by AbortableMessageSender."""
    import dataclasses

    from acp.task.sender import _PendingSend

    assert tuple(field.name for field in dataclasses.fields(_PendingSend)) == ("payload", "future")


@pytest.mark.parametrize("limit", ["timeout", "frames", "bytes", "closed", "overflow"])
async def test_stalled_pipe_disconnects_even_after_the_first_send_is_cancelled(monkeypatch, limit):
    from acp.task.supervisor import TaskSupervisor

    from chrys.app.acp import transport

    entered = asyncio.Event()
    release = asyncio.Event()
    errors = []

    class Writer:
        def is_closing(self):
            return limit == "closed"

        def write(self, data):
            assert data == b'{"n":1}\n'

        async def drain(self):
            entered.set()
            await release.wait()

    supervisor = TaskSupervisor(source="test")
    monkeypatch.setattr(transport, "_WRITE_TIMEOUT", 0.1)
    if limit in ("frames", "overflow"):
        monkeypatch.setattr(transport, "_MAX_SENDERS", 1)
    if limit == "bytes":
        monkeypatch.setattr(transport, "DEFAULT_STDIO_BUFFER_LIMIT_BYTES", 15)
    sender = transport.AbortableMessageSender(Writer(), supervisor, on_failure=errors.append)
    try:
        if limit != "closed":
            task = asyncio.create_task(sender.send({"n": 1}))
            await entered.wait()
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            assert sender._pending_bytes == 8
        if limit == "overflow":
            waiter = asyncio.create_task(sender.send({"n": 2}), eager_start=True)
            assert not waiter.done()
            with pytest.raises(ConnectionError, match="Too many"):
                await sender.send({"n": 3})
            with pytest.raises(ConnectionError):
                await waiter
            assert sender._waiting == 0
        else:
            with pytest.raises(ConnectionError):
                await sender.send({"n": 2})
        await wait_for(lambda: not sender._pending, description="all write reservations released")
        assert sender._pending_bytes == 0
        assert len(errors) == 1 and isinstance(errors[0], ConnectionError)
        with pytest.raises(ConnectionError):
            await sender.send({"n": 3})
        assert len(errors) == 1
    finally:
        release.set()
        await sender.close()
        await supervisor.shutdown()


@pytest.mark.parametrize(
    "case", ["changed", "older", "duplicate", "outside", "none", "all", "chat", "history", "save_failed"]
)
async def test_confirmed_rollback_is_single_use_and_pinned_to_the_preview(workspace_case, tmp_path, case, monkeypatch):
    from chrys.service.mutations.types import MutationOp, MutationSource

    manager, session = await _active(workspace_case, tmp_path)
    engine = session.host.engine
    path = tmp_path / "document.txt"
    tracker = engine.mutation_tracker
    tracker.start_turn(2)
    path.write_text("before", encoding="utf-8")
    mutation = tracker.record(str(path), MutationOp.MODIFY, MutationSource.EDIT_FILE, path.name)
    path.write_text("after", encoding="utf-8")
    tracker.record_after(mutation)
    client = _FakeClient()
    server = ChrysAcpServer(manager, initial_vision=False)
    server.on_connect(client)
    args = {"sessionId": session.session_id, "targetTurn": 1}
    try:
        view = await server.ext_method("session/preview_rollback", args)
        assert view["paths"] == [str(path)]
        commit = {**args, "previewId": view["previewId"], "revertChanges": case != "chat"}
        if case == "older":
            await server.ext_method("session/preview_rollback", args)
        if case == "history":
            await ask(engine, "later")
        if case in ("changed", "chat"):
            path.write_text("other", encoding="utf-8")
        if case == "outside":
            commit["selectedPaths"] = [str(tmp_path / "other")]
        if case == "duplicate":
            commit["selectedPaths"] = [str(path)] * 2
        if case == "none":
            commit["selectedPaths"] = []
        if case == "save_failed":
            monkeypatch.setattr(
                engine.writer,
                "save_current_session",
                create_autospec(engine.writer.save_current_session, return_value=False),
            )
        expected = case in ("none", "all", "chat", "save_failed")
        result = await server.ext_method("session/commit_rollback", commit)
        assert result["committed"] is result["reachedTarget"] is result["synchronized"] is expected, result
        if case == "save_failed":
            assert result["saveSucceeded"] is False
            assert result["errorCode"] == "rollback_failed"
        else:
            # Chat-only rollback also persists a reminder for the retained document.
            assert result["saveSucceeded"] is (True if expected else None)
        assert engine.current_turn_number == (1 if expected else 3 if case == "history" else 2)
        if not expected:
            assert result["errorCode"] == "rollback_preview_changed"
        replay = await server.ext_method("session/commit_rollback", commit)
        assert not replay["committed"]
        assert path.read_text(encoding="utf-8") == (
            "other" if case in ("changed", "chat") else "before" if case in ("all", "save_failed") else "after"
        )
        assert sum(m == "chrys/rollback_result" for m, _ in client.ext_notifications) == int(expected)
    finally:
        await manager.close(session.session_id)


async def test_confirmed_rollback_keeps_a_write_that_arrives_after_commit(workspace_case, tmp_path, monkeypatch):
    from chrys.service.mutations.types import MutationOp, MutationSource

    manager, session = await _active(workspace_case, tmp_path)
    tracker = session.host.engine.mutation_tracker
    path = tmp_path / "record.txt"
    path.write_text("before", encoding="utf-8")
    tracker.start_turn(2)
    edit = tracker.record(str(path), MutationOp.MODIFY, MutationSource.EDIT_FILE, path.name)
    path.write_text("after", encoding="utf-8")
    tracker.record_after(edit)
    restore = tracker.rollback_turns

    def external_edit(*args, **kwargs):
        path.write_text("someone else", encoding="utf-8")
        return restore(*args, **kwargs)

    monkeypatch.setattr(tracker, "rollback_turns", external_edit)
    server = ChrysAcpServer(manager, initial_vision=False)
    server.on_connect(_FakeClient())
    args = {"sessionId": session.session_id, "targetTurn": 1}
    try:
        view = await server.ext_method("session/preview_rollback", args)
        result = await server.ext_method(
            "session/commit_rollback", {**args, "revertChanges": True, "previewId": view["previewId"]}
        )
        assert result["committed"] and result["reachedTarget"]
        assert path.read_text(encoding="utf-8") == "someone else"
        assert not result["result"]["restoreResults"][0]["ok"]
    finally:
        await manager.close(session.session_id)


@pytest.mark.parametrize("missing_transcript", [True, False])
async def test_a_failed_rollback_replay_does_not_undo_commit_or_report_synchronized(
    workspace_case, tmp_path, monkeypatch, missing_transcript
):
    manager, session = await _active(workspace_case, tmp_path)

    class Disconnecting(_FakeClient):
        async def ext_notification(self, method, params):
            if missing_transcript:
                load = manager.state_store.load_session_transcript
                monkeypatch.setattr(
                    manager.state_store, "load_session_transcript", create_autospec(load, return_value=None)
                )
                return
            raise ConnectionError("peer disconnected")

    server = ChrysAcpServer(manager, initial_vision=False)
    server.on_connect(Disconnecting())
    args = {"sessionId": session.session_id, "targetTurn": 1}
    try:
        view = await server.ext_method("session/preview_rollback", args)
        result = await server.ext_method("session/commit_rollback", {**args, "previewId": view["previewId"]})
        assert result["committed"] and result["reachedTarget"]
        assert not result["synchronized"]
        assert session.host.engine.current_turn_number == 1
    finally:
        await manager.close(session.session_id)


async def test_preview_excludes_unverifiable_files_and_keeps_their_backups(workspace_case, tmp_path, monkeypatch):
    from chrys.service.mutations.store import FileProbe
    from chrys.service.mutations.types import MutationOp, MutationSource, SnapshotSkipReason

    manager, session = await _active(workspace_case, tmp_path)
    server = ChrysAcpServer(manager, initial_vision=False)
    server.on_connect(_FakeClient())
    args = {"sessionId": session.session_id, "targetTurn": 1}
    tracker = session.host.engine.mutation_tracker
    tracker.start_turn(2)
    text, binary = tmp_path / "text.txt", tmp_path / "data.bin"
    content = bytes(range(256)) * 16
    try:
        for path, data in ((text, b"after"), (binary, content)):
            path.write_bytes(b"before")
            mutation = tracker.record(str(path), MutationOp.MODIFY, MutationSource.EDIT_FILE, path.name)
            path.write_bytes(data)
            tracker.record_after(mutation)
        probe = tracker.store.probe

        def unreadable(path):
            if path == str(binary):
                return FileProbe(True, skip_reason=SnapshotSkipReason.UNREADABLE)
            return probe(path)

        monkeypatch.setattr(tracker.store, "probe", unreadable)
        view = await server.ext_method("session/preview_rollback", args)
        assert view["paths"] == [str(text)]
        assert view["recoveryOnly"] == [str(binary)]
        assert view["exclusions"] == [{"path": str(binary), "reason": "unverified_content"}]
        result = await server.ext_method(
            "session/commit_rollback", {**args, "previewId": view["previewId"], "revertChanges": True}
        )
        assert result["committed"] and result["recoveryPath"]
        assert text.read_bytes() == b"before"
        assert binary.read_bytes() == content
    finally:
        await manager.close(session.session_id)


@pytest.mark.parametrize("binary, changed", [(False, False), (True, False), (True, True)])
async def test_confirmed_rollback_removes_only_the_previewed_creation(workspace_case, tmp_path, binary, changed):
    from chrys.foundation.platform import get_platform
    from chrys.service.mutations.types import MutationOp, MutationSource

    manager, session = await _active(workspace_case, tmp_path)
    tracker = session.host.engine.mutation_tracker
    tracker.start_turn(2)
    path = tmp_path / "output"
    creation = tracker.record(str(path), MutationOp.CREATE, MutationSource.WRITE_FILE, path.name)
    path.write_bytes(bytes(range(256)) * 16 if binary else b"created")
    tracker.record_after(creation)
    if not binary:
        path.write_bytes(b"edited before preview")
    folder = get_platform().config_dir / "rollback-recovery"
    existing = set(folder.glob("*"))
    try:
        rollbacks = session.host.rollbacks
        preview = await rollbacks.preview(1)
        assert preview.paths == (str(path),)
        if changed:
            path.write_bytes(bytes(range(256)) * 20)
        result = await rollbacks.commit(preview, revert_changes=True)
        assert result.committed is not changed
        assert path.exists() is changed
        assert set(folder.glob("*")) == existing
    finally:
        await manager.close(session.session_id)


@pytest.mark.parametrize("limit", ["frames", "bytes", "response"])
async def test_sender_isolates_a_large_reply_and_drains_transient_bursts(monkeypatch, limit):
    import json

    from acp.task.supervisor import TaskSupervisor

    from chrys.app.acp import transport

    frames = []
    release = asyncio.Event()

    class Writer:
        def is_closing(self):
            return False

        def write(self, data):
            frames.append(json.loads(data))

        async def drain(self):
            await release.wait()

    monkeypatch.setattr(transport, "_MAX_SENDERS", 1 if limit == "frames" else 64)
    monkeypatch.setattr(transport, "DEFAULT_STDIO_BUFFER_LIMIT_BYTES", 160)
    supervisor = TaskSupervisor(source="test")
    sender = transport.AbortableMessageSender(Writer(), supervisor)
    first = {"jsonrpc": "2.0", "id": 1, "result": "x" * 80}
    second = {"jsonrpc": "2.0", "id": 2, "result": "x" * (200 if limit == "response" else 80)}
    try:
        async with asyncio.TaskGroup() as tasks:
            tasks.create_task(sender.send(first))
            await wait_for(lambda: bool(frames), description="first write in flight")
            blocked = tasks.create_task(sender.send(second))
            await asyncio.sleep(0)
            assert not blocked.done()
            release.set()
        await sender.send({"n": 3})
        assert frames[0] == first and frames[2] == {"n": 3}
        if limit == "response":
            assert frames[1]["id"] == 2 and frames[1]["error"]["code"] == -32603
            assert "result" not in frames[1]
        else:
            assert frames[1] == second
    finally:
        release.set()
        await sender.close()
        await supervisor.shutdown()


@pytest.mark.parametrize("phase", ["waiting", "queued", "sent"])
async def test_cancelled_reverse_request_releases_its_correlation(monkeypatch, phase):
    from acp.connection import Connection

    from chrys.app.acp import transport

    writes = []
    release = asyncio.Event()

    class Writer:
        def is_closing(self):
            return False

        def write(self, data):
            writes.append(data)

        async def drain(self):
            await release.wait()

    monkeypatch.setattr(transport, "_MAX_SENDERS", 1 if phase == "waiting" else 2)
    store = transport.ConnectionMessageStore()
    connection = Connection(
        None,
        Writer(),
        asyncio.StreamReader(),
        state_store=store,
        sender_factory=transport.AbortableMessageSender,
        listening=False,
    )
    try:
        async with asyncio.TaskGroup() as tasks:
            if phase != "sent":
                tasks.create_task(connection.send_notification("session/update", {}))
                await wait_for(lambda: bool(writes), description="output saturated")
            else:
                release.set()
            permission = tasks.create_task(connection.send_request("session/request_permission", {}))

            def ready() -> bool:
                if phase == "waiting":
                    return connection._sender._waiting == 1
                if phase == "queued":
                    return len(connection._sender._pending) == 2
                return bool(writes) and not connection._sender._pending

            await wait_for(lambda: ready() or permission.done(), description="permission " + phase)
            assert not permission.done()
            assert len(store._outgoing) == 1
            permission.cancel()
            with pytest.raises(asyncio.CancelledError):
                await permission
            release.set()
        assert permission.cancelled()
        assert not store._outgoing
        await connection.send_notification("session/update", {})
        frames = b"".join(writes).splitlines()
        assert len(frames) == 2
        assert (b"session/request_permission" in frames[0]) == (phase == "sent")
    finally:
        release.set()
        await connection.close()


async def test_sender_reuses_one_slot_and_restarts_the_stall_budget_on_progress(monkeypatch):
    from acp.task.supervisor import TaskSupervisor

    from chrys.app.acp import transport

    frames = []
    first, second = asyncio.Event(), asyncio.Event()

    class Writer:
        def is_closing(self):
            return False

        def write(self, data):
            frames.append(data)

        async def drain(self):
            await (first if len(frames) == 1 else second).wait()

    monkeypatch.setattr(transport, "_MAX_SENDERS", 2)
    supervisor = TaskSupervisor(source="test")
    sender = transport.AbortableMessageSender(Writer(), supervisor)
    try:
        async with asyncio.TaskGroup() as tasks:
            for index in range(3):
                tasks.create_task(sender.send({"n": index}), eager_start=True)
            try:
                await wait_for(lambda: len(frames) == 1, description="first frame in flight")
                assert len(sender._pending) == 2 and sender._waiting == 1
                deadline = sender._deadline
                first.set()
                await wait_for(lambda: sender._waiting == 0, description="the third frame reuses the first slot")
                assert len(frames) == 2 and len(sender._pending) == 2
                assert deadline.cancelled() and sender._deadline is not None
            finally:
                first.set()
                second.set()
        assert frames == [b'{"n":0}\n', b'{"n":1}\n', b'{"n":2}\n']
        assert sender._deadline is None
    finally:
        await sender.close()
        await supervisor.shutdown()


async def test_rollback_skips_a_user_edit_after_the_agent_undid_its_own_changes(workspace_case, tmp_path):
    from chrys.service.mutations.types import MutationOp, MutationSource

    manager, session = await _active(workspace_case, tmp_path)
    server = ChrysAcpServer(manager, initial_vision=False)
    server.on_connect(_FakeClient())
    try:
        tracker = session.host.engine.mutation_tracker
        tracker.start_turn(2)
        path = tmp_path / "notes.txt"
        path.write_bytes(b"before")
        for name, value in (("edit", b"changed"), ("undo", b"before")):
            edit = tracker.record(str(path), MutationOp.MODIFY, MutationSource.EDIT_FILE, name)
            path.write_bytes(value)
            tracker.record_after(edit, settled=True)
        path.write_bytes(b"user draft")

        args = {"sessionId": session.session_id, "targetTurn": 1}
        local = await session.host.rollbacks.preview(1)
        remote = await server.ext_method("session/preview_rollback", args)
        assert list(local.paths) == remote["paths"] == []
        assert not tracker.get_rollback_plan_for_turns({2}).entries
        result = await server.ext_method(
            "session/commit_rollback", {**args, "previewId": remote["previewId"], "revertChanges": True}
        )
        assert result["committed"] and not result["result"]["restoreResults"]
        assert path.read_bytes() == b"user draft"
    finally:
        await manager.close(session.session_id)


@pytest.mark.parametrize("case", ["all", "none", "late_edit"])
async def test_rollback_previews_omit_files_already_back_at_their_original_state(
    workspace_case, tmp_path, monkeypatch, case
):
    from chrys.service.mutations.types import MutationOp, MutationSource

    manager, session = await _active(workspace_case, tmp_path)
    server = ChrysAcpServer(manager, initial_vision=False)
    server.on_connect(_FakeClient())
    try:
        tracker = session.host.engine.mutation_tracker
        tracker.start_turn(2)
        edited, restored, removed = (tmp_path / name for name in ("edited", "restored", "removed"))
        for path in (edited, restored, removed):
            if path != removed:
                path.write_bytes(b"before")
            op = MutationOp.CREATE if path == removed else MutationOp.MODIFY
            mutation = tracker.record(str(path), op, MutationSource.EDIT_FILE, path.name)
            path.write_bytes(b"after")
            tracker.record_after(mutation)
        restored.write_bytes(b"before")
        removed.unlink()

        args = {"sessionId": session.session_id, "targetTurn": 1}
        local = await session.host.rollbacks.preview(1)
        remote = await server.ext_method("session/preview_rollback", args)
        assert list(local.paths) == remote["paths"] == [str(edited)]
        commit = {**args, "previewId": remote["previewId"], "revertChanges": True}
        if case == "none":
            commit["selectedPaths"] = []
        if case == "late_edit":
            restore = tracker.rollback_turns

            def external_edit(*args, **kwargs):
                restored.write_bytes(b"external")
                return restore(*args, **kwargs)

            monkeypatch.setattr(tracker, "rollback_turns", external_edit)

        result = await server.ext_method("session/commit_rollback", commit)
        assert result["committed"]
        assert result["untouchedPaths"] == {"all": [], "none": [str(edited)], "late_edit": [str(restored)]}[case]
        expected_writes = [] if case == "none" else [str(edited)]
        assert [row["path"] for row in result["result"]["restoreResults"]] == expected_writes
        assert edited.read_bytes() == (b"after" if case == "none" else b"before")
        assert restored.read_bytes() == (b"external" if case == "late_edit" else b"before")
        assert not removed.exists()
    finally:
        await manager.close(session.session_id)
