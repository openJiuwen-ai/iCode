# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The public request boundary owns transition outcomes, including late failure."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from threading import Event, current_thread
from unittest.mock import create_autospec

import pytest

from chrys.foundation.config.errors import INVALID_SETTING, ConfigError
from chrys.foundation.events.types import (
    Error,
    SessionClear,
    SessionDelete,
    SessionDeleted,
    SessionNew,
    SessionRestore,
    SettingsReload,
    UserInterrupt,
    UserMessage,
    UserRetry,
    UserRollback,
    Warning,
    WorkspaceChange,
    WorkspaceOperation,
    WorkspaceUpdated,
)
from chrys.foundation.i18n.formatting import format_message
from chrys.foundation.models.workspace import Workspace
from tests.orchestration.engine._rollback_helpers import interrupted_restore_warnings
from tests.support.event_capture import capture_event_sequence
from tests.support.rollback_spec import ask
from tests.support.waiting import ENGINE_TEST_WAIT_TIMEOUT, ENGINE_TURN_TIMEOUT, wait_for, with_wait_deadline
from tests.support.workspace_engine import workspace_case as workspace_case


def _record_turn2_mutation(engine, tmp_path):
    from chrys.service.mutations.types import MutationOp, MutationSource

    tracker = engine.mutation_tracker
    tracker.start_turn(2)
    path = tmp_path / "file.txt"
    path.write_text("before", encoding="utf-8")
    mutation = tracker.record(str(path), MutationOp.MODIFY, MutationSource.EDIT_FILE, "edit")
    path.write_text("after", encoding="utf-8")
    tracker.record_after(mutation)
    return tracker, path


def _hold_workspace_probe(
    monkeypatch,
    *,
    should_hold: Callable[[Workspace], bool] = lambda _workspace: True,
    assert_off_loop: bool = False,
) -> tuple[asyncio.Event, Event]:
    entered, release = asyncio.Event(), Event()
    loop = asyncio.get_running_loop()
    loop_thread = current_thread()
    missing_primary = Workspace.missing_primary

    def held(workspace: Workspace):
        if should_hold(workspace):
            if assert_off_loop:
                assert current_thread() is not loop_thread
            loop.call_soon_threadsafe(entered.set)
            if not release.wait(10):
                raise TimeoutError("directory probe was not released")
        return missing_primary(workspace)

    monkeypatch.setattr(Workspace, "missing_primary", held)
    return entered, release


@pytest.mark.parametrize("kind", ["rollback", "restore", "new", "clear", "workspace"])
@pytest.mark.parametrize("failure", ["workflow", "exception", "cancel", "missing-outcome"])
async def test_public_transition_always_settles_its_own_request(
    workspace_case, tmp_path, monkeypatch, caplog, kind, failure
):
    engine = await workspace_case(tmp_path)
    sid = engine.session_id
    match kind:
        case "rollback":
            command = UserRollback(session_id=sid)
            owner, name, original = engine.rollback, "on_user_rollback", engine.rollback.on_user_rollback
        case "restore":
            command = SessionRestore(session_id="target")
            owner, name, original = engine.lifecycle, "on_session_restore", engine.lifecycle.on_session_restore
        case "new":
            command = SessionNew()
            owner, name, original = engine.lifecycle, "on_new_session", engine.lifecycle.on_new_session
        case "clear":
            command = SessionClear(session_id=sid)
            owner, name, original = engine.lifecycle, "on_session_clear", engine.lifecycle.on_session_clear
        case _:
            command = WorkspaceChange(primary_cwd=str(tmp_path))
            owner, name, original = engine.controls, "on_workspace_change", engine.controls.on_workspace_change
    entered, release = asyncio.Event(), asyncio.Event()

    async def fail(*args, **kwargs):
        if failure == "exception":
            raise OSError("transition fault")
        if failure == "cancel":
            entered.set()
            await release.wait()

    monkeypatch.setattr(owner, name, create_autospec(original, side_effect=fail))
    lease = engine.turns.turn_state.lease
    workflow = lease.begin_workflow("run", "request") if failure == "workflow" else None
    try:
        async with capture_event_sequence(engine.event_bus, Error, Warning) as broadcasts:
            if failure == "cancel":
                task = asyncio.create_task(engine.event_bus.publish(command))
                try:
                    await entered.wait()
                    assert command.result is None and not task.done()
                    task.cancel()
                    with pytest.raises(asyncio.CancelledError):
                        await task
                finally:
                    release.set()
                    await asyncio.gather(task, return_exceptions=True)
            else:
                await engine.event_bus.publish(command)
        result = command.result
        assert result is not None and result.request_id == command.event_id
        assert result.committed is False and result.runtime_session_id == sid
        assert result.error is not None
        assert broadcasts == []
        if failure == "workflow":
            assert result.error.code == "workflow_active"
        elif failure == "cancel":
            assert result.error.code == (
                "workspace_change_cancelled" if kind == "workspace" else "session_transition_cancelled"
            )
        elif failure == "exception":
            assert result.error.message == "transition fault"
            if kind == "rollback":
                assert result.error.code == "rollback_failed"
        assert ("did not return an outcome" in caplog.text) is (failure == "missing-outcome")
    finally:
        if workflow is not None:
            lease.end_workflow(workflow)


@pytest.mark.parametrize("save", ["false", "raise"])
async def test_rollback_reaches_target_before_late_save_failure(workspace_case, tmp_path, monkeypatch, save):
    engine = await workspace_case(tmp_path)
    await ask(engine, "first")
    await ask(engine, "second")
    sid = engine.session_id
    original = engine.writer.save_current_session

    async def fail_save(*args, **kwargs):
        if engine.current_turn_number != 1 or engine.session.suppress_save:
            return await original(*args, **kwargs)
        if save == "raise":
            raise OSError("late save failed")
        return False

    monkeypatch.setattr(engine.writer, "save_current_session", create_autospec(original, side_effect=fail_save))
    command = UserRollback(session_id=sid, target_turn=1, revert_changes=True)
    await engine.event_bus.publish(command)
    result = command.result
    assert result is not None and result.committed is True and result.runtime_session_id == sid
    assert result.error is not None
    assert result.error.code == "rollback_failed"
    assert result.rollback is not None and result.rollback.reached_target is True
    assert len(result.rollback.superseded_turn_ids) == 1
    assert engine.current_turn_number == 1
    assert [m.text for m in engine.history_messages if m.role == "user"] == ["first"]
    monkeypatch.setattr(engine.writer, "save_current_session", original)


@pytest.mark.parametrize("failure", ["lock", "partial", "deleted-open"])
async def test_clear_reports_storage_facts(workspace_case, tmp_path, monkeypatch, failure):
    engine = await workspace_case(tmp_path)
    await ask(engine, "keep me unless deletion committed")
    sid = engine.session_id
    if failure == "deleted-open":
        monkeypatch.setattr(
            engine.loader, "build", create_autospec(engine.loader.build, side_effect=OSError("open failed"))
        )
    else:
        exc = TimeoutError("write lock busy") if failure == "lock" else OSError("partial delete")
        monkeypatch.setattr(
            workspace_case.store,
            "delete_session",
            create_autospec(workspace_case.store.delete_session, side_effect=exc),
        )
    command = SessionClear(session_id=sid)
    await engine.event_bus.publish(command)
    result = command.result
    assert result is not None and result.error is not None
    assert result.error.code == "session_clear_failed"
    assert result.committed is (failure != "lock")
    assert result.runtime_session_id == (None if failure == "deleted-open" else sid)
    assert result.error.display_message is not None
    if failure == "lock":
        assert result.error.display_message.definition.key == "engine.clear_session_failed"
    elif failure == "partial":
        assert result.error.display_message.definition.key == "session.clear_partial_failed"
    else:
        assert result.error.display_message.definition.key == "session.clear_deleted_open_failed"


@pytest.mark.parametrize("target", [0, 1])
@pytest.mark.parametrize("failure", ["scan", "plan"])
async def test_rollback_preparation_failure_keeps_session_and_backup(
    workspace_case, tmp_path, monkeypatch, target, failure
):
    engine = await workspace_case(tmp_path)
    await ask(engine, "first")
    await ask(engine, "second")
    sid = engine.session_id
    tracker, path = _record_turn2_mutation(engine, tmp_path)
    if failure == "scan":
        monkeypatch.setattr(
            tracker, "get_all_turns", create_autospec(tracker.get_all_turns, side_effect=OSError("scan failed"))
        )
    else:
        monkeypatch.setattr(
            tracker,
            "get_rollback_plan_for_turns",
            create_autospec(tracker.get_rollback_plan_for_turns, side_effect=OSError("plan failed")),
        )
    command = UserRollback(session_id=sid, target_turn=target, revert_changes=True)
    async with capture_event_sequence(engine.event_bus, Error, Warning) as broadcasts:
        await engine.event_bus.publish(command)
    result = command.result
    assert result is not None and not result.committed and result.runtime_session_id == sid
    assert result.error is not None and result.error.code == "rollback_files_failed"
    assert result.error.message == f"{failure} failed"
    assert result.rollback is not None and not result.rollback.reached_target
    assert result.rollback.superseded_turn_ids == []
    assert broadcasts == []
    assert engine.current_turn_number == 2
    assert [m.text for m in engine.history_messages if m.role == "user"] == ["first", "second"]
    assert path.read_bytes() == b"after"
    assert engine.mutation_tracker is tracker
    assert tracker.store.read_content(tracker.get_snapshot(str(path), 2)) == b"before"


@pytest.mark.parametrize("target", [0, 1])
async def test_rollback_batch_failure_keeps_details_and_still_opens_target(
    workspace_case, tmp_path, monkeypatch, target
):
    engine = await workspace_case(tmp_path)
    await ask(engine, "first")
    await ask(engine, "second")
    sid = engine.session_id
    tracker, _path = _record_turn2_mutation(engine, tmp_path)
    monkeypatch.setattr(
        tracker, "rollback_turns", create_autospec(tracker.rollback_turns, side_effect=OSError("batch failed"))
    )
    command = UserRollback(session_id=sid, target_turn=target, revert_changes=True)
    async with capture_event_sequence(engine.event_bus, Error, Warning) as broadcasts:
        await engine.event_bus.publish(command)
    result = command.result
    assert result is not None and result.committed is True and result.runtime_session_id == sid
    assert result.error is not None and result.error.message == "batch failed"
    assert result.rollback is not None and result.rollback.reached_target is True
    assert result.rollback.warnings == interrupted_restore_warnings(result.rollback.recovery_path)
    assert len(result.rollback.superseded_turn_ids) == (2 if target == 0 else 1)
    assert broadcasts == []
    assert engine.current_turn_number == target


async def test_failed_welcome_delete_recovers_original_conversation_without_reaching_target(
    workspace_case, tmp_path, monkeypatch
):
    engine = await workspace_case(tmp_path)
    await ask(engine, "first")
    await ask(engine, "second")
    sid = engine.session_id

    def fail_delete(_session_dir):
        raise OSError("delete failed")

    monkeypatch.setattr("chrys.orchestration.engine.session_lifecycle._delete_reset_session_files", fail_delete)
    command = UserRollback(session_id=sid, target_turn=0)
    await engine.event_bus.publish(command)
    result = command.result
    assert result is not None and result.committed is True and result.runtime_session_id == sid
    assert result.error is not None and result.error.code == "rollback_reset_failed"
    assert result.rollback is not None and result.rollback.reached_target is False
    assert result.rollback.superseded_turn_ids == []
    assert [m.text for m in engine.history_messages if m.role == "user"] == ["first", "second"]


@pytest.mark.parametrize("entry", ["restore", "workspace"])
async def test_saved_workspace_open_failure_preserves_original_config_hint(
    workspace_case, tmp_path, monkeypatch, entry
):
    from chrys.foundation.config.errors import INVALID_SETTING, ConfigError
    from chrys.foundation.events.types import AgentLoadFailed, WorkspaceOperation
    from tests.support.rollback_spec import PROFILE

    engine = await workspace_case(tmp_path)
    sid = engine.session_id
    destination = tmp_path / "destination"
    destination.mkdir()
    selected = workspace_case.registry.create("Selected", str(destination))
    if entry == "restore":
        await workspace_case.store.save_session(
            "target", {"messages": []}, primary_cwd=str(tmp_path), agent_profile=PROFILE.name
        )
        command = SessionRestore(
            session_id="target", workspace_operation=WorkspaceOperation.SELECT, workspace_id=selected.id
        )
    else:
        command = WorkspaceChange(
            session_id=sid, workspace_operation=WorkspaceOperation.SELECT, workspace_id=selected.id
        )
    hint = INVALID_SETTING.bind(key="model.profile.active")
    error = ConfigError(INVALID_SETTING.bind(key="test"), hint=hint)
    monkeypatch.setattr(engine.loader, "build", create_autospec(engine.loader.build, side_effect=error))
    async with capture_event_sequence(engine.event_bus, Error, AgentLoadFailed) as events:
        await engine.event_bus.publish(command)
    result = command.result
    assert result is not None and result.committed is True and result.runtime_session_id == sid
    assert result.error is not None and result.error.code == "workspace_membership_saved_open_failed"
    assert result.error.display_hint is hint
    assert len(events) == 1 and isinstance(events[0], AgentLoadFailed) and events[0].report_error is False


async def test_current_session_workspace_restore_settles_only_the_original_command(workspace_case, tmp_path):
    from chrys.foundation.events.types import WorkspaceOperation

    engine = await workspace_case(tmp_path)
    workspace = workspace_case.registry.create("Selected", str(tmp_path))
    request = SessionRestore(
        session_id=engine.session_id, workspace_operation=WorkspaceOperation.SELECT, workspace_id=workspace.id
    )
    async with capture_event_sequence(engine.event_bus, WorkspaceChange) as children:
        await engine.event_bus.publish(request)
    assert children == []
    assert request.result is not None and request.result.request_id == request.event_id
    assert request.result.committed is True and request.result.error is None
    assert request.result.workspace_update.workspace.id == workspace.id


@pytest.mark.parametrize("entry", ["new", "restore"])
async def test_cancel_after_handoff_finishes_protected_runtime_and_preserves_outcome(workspace_case, tmp_path, entry):
    from chrys.foundation.events.types import SessionReady
    from tests.support.rollback_spec import PROFILE

    engine = await workspace_case(tmp_path)
    await ask(engine, "outgoing")
    previous = engine.session_id
    if entry == "restore":
        await workspace_case.store.save_session(
            "target", {"messages": []}, primary_cwd=str(tmp_path), agent_profile=PROFILE.name
        )
        command = SessionRestore(session_id="target")
    else:
        command = SessionNew()
    entered, release = asyncio.Event(), asyncio.Event()

    async def hold_ready(event):
        entered.set()
        await release.wait()

    await engine.event_bus.subscribe(SessionReady, hold_ready)
    task = asyncio.create_task(engine.event_bus.publish(command))
    try:
        await entered.wait()
        assert command.result is None and engine.session_id != previous
        task.cancel()
        assert not task.done()
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        result = command.result
        assert result is not None and result.committed is True and result.error is None
        assert result.runtime_session_id == engine.session_id and result.runtime_session_id != previous
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)
        await engine.event_bus.unsubscribe(SessionReady, hold_ready)


@pytest.mark.parametrize("kind", ["rollback", "restore", "new", "clear", "workspace"])
async def test_no_profile_paths_have_explicit_outcomes(tmp_path, kind, caplog, engine_services):
    from chrys.kernel import Message
    from chrys.service.state.store import JsonFileStateStore
    from tests.orchestration.engine._rollback_helpers import _make_engine

    engine = _make_engine(tmp_path, engine_services=engine_services)
    await engine.prepare()
    sid = engine.session_id
    engine.session.turn_number = 1
    engine_services(engine).history.bind({"messages": [Message("user", ["first"])]})
    if kind == "rollback":
        command = UserRollback(session_id=sid, target_turn=0)
    elif kind == "restore":
        await JsonFileStateStore(tmp_path).save_session("target", {"messages": [Message("user", ["saved"])]})
        command = SessionRestore(session_id="target")
    elif kind == "new":
        command = SessionNew()
    elif kind == "clear":
        command = SessionClear(session_id=sid)
    else:
        command = WorkspaceChange(primary_cwd=str(tmp_path))
    try:
        await engine.event_bus.publish(command)
        result = command.result
        assert result is not None and result.request_id == command.event_id
        assert "did not return an outcome" not in caplog.text
        assert result.runtime_session_id is None
        assert result.committed is (kind in {"rollback", "restore"})
        assert (result.error is None) is (kind not in {"clear", "workspace"})
        if kind == "rollback":
            assert result.rollback is not None and result.rollback.reached_target
    finally:
        await engine.shutdown()


async def test_unspecified_missing_directory_probe_can_be_abandoned(workspace_case, tmp_path, monkeypatch):
    engine = await workspace_case(tmp_path)
    started, release = _hold_workspace_probe(monkeypatch, assert_off_loop=True)
    command = WorkspaceChange(primary_cwd=str(tmp_path / "missing"))
    task = asyncio.create_task(engine.event_bus.publish(command))
    try:
        await started.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert not release.is_set()
        assert command.result is not None and not command.result.committed
        assert command.result.runtime_session_id == engine.session_id
        assert command.result.error.code == "workspace_change_cancelled"
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)


async def test_welcome_rollback_reaches_target_before_audit_failure(
    workspace_case, tmp_path, monkeypatch, engine_services
):
    engine = await workspace_case(tmp_path)
    await ask(engine, "first")
    sid = engine.session_id
    recorder = engine_services(engine).trajectory_recorder
    monkeypatch.setattr(recorder, "rollback", create_autospec(recorder.rollback, side_effect=OSError("audit failed")))
    command = UserRollback(session_id=sid, target_turn=0)
    await engine.event_bus.publish(command)
    result = command.result
    assert result.committed and result.runtime_session_id == sid
    assert result.error is not None and result.error.message == "audit failed"
    assert result.rollback.reached_target and len(result.rollback.superseded_turn_ids) == 1
    assert engine.current_turn_number == 0 and not engine.history_messages


async def test_partial_clear_reattach_failure_keeps_the_storage_diagnostic(workspace_case, tmp_path, monkeypatch):
    engine = await workspace_case(tmp_path)
    await ask(engine, "first")
    sid = engine.session_id
    monkeypatch.setattr(
        workspace_case.store,
        "delete_session",
        create_autospec(workspace_case.store.delete_session, side_effect=OSError("partial deletion")),
    )
    monkeypatch.setattr(
        engine.session,
        "reattach_after_failed_delete",
        create_autospec(engine.session.reattach_after_failed_delete, side_effect=OSError("reattach failed")),
    )
    command = SessionClear(session_id=sid)
    await engine.event_bus.publish(command)
    result = command.result
    assert result.committed and result.runtime_session_id is None
    assert result.error.code == "session_clear_failed" and "partial deletion" in result.error.message
    assert result.error.display_message.definition.key == "session.clear_partial_failed"


@pytest.mark.parametrize("bind_session", [False, True])
async def test_cd_probe_keeps_its_original_session_owner(workspace_case, tmp_path, monkeypatch, bind_session):
    engine = await workspace_case(tmp_path)
    original_id = engine.session_id
    target = tmp_path / "destination"
    target.mkdir()
    entered, release = _hold_workspace_probe(monkeypatch, should_hold=lambda ws: ws.primary_cwd == str(target))
    command = WorkspaceChange(primary_cwd=str(target), session_id=original_id if bind_session else None)
    async with capture_event_sequence(engine.event_bus, Error, Warning, WorkspaceUpdated) as notices:
        task = asyncio.create_task(engine.event_bus.publish(command))
        try:
            await wait_for(lambda: entered.is_set() or task.done())
            assert entered.is_set() and not task.done()
            new_command = SessionNew()
            await engine.event_bus.publish(new_command)
            new_id = engine.session_id
            assert new_id != original_id
            assert new_command.result is not None and new_command.result.error is None
            release.set()
            await task
        finally:
            release.set()
            await asyncio.gather(task, return_exceptions=True)
    assert command.result is not None and command.result.committed is False
    assert command.result.error is not None and command.result.error.code == "runtime_mutation_session_changed"
    assert command.result.runtime_session_id == new_id
    assert engine.session_id == new_id and engine.workspace_primary_cwd == str(tmp_path)
    assert notices == []


async def test_cd_refuses_stale_explicit_owner_before_directory_probe(workspace_case, tmp_path, monkeypatch):
    engine = await workspace_case(tmp_path)
    probe = create_autospec(Workspace.missing_primary, side_effect=AssertionError("stale request probed a directory"))
    monkeypatch.setattr(Workspace, "missing_primary", probe)
    command = WorkspaceChange(primary_cwd=str(tmp_path), session_id="another-session")
    async with capture_event_sequence(engine.event_bus, Error, Warning, WorkspaceUpdated) as notices:
        await engine.event_bus.publish(command)
    assert command.result is not None and command.result.committed is False
    assert command.result.error is not None and command.result.error.code == "workspace_change_failed"
    assert command.result.error.session_id == "another-session"
    assert notices == []
    probe.assert_not_called()


async def test_same_command_instance_cannot_reenter_while_cd_is_in_flight(workspace_case, tmp_path, monkeypatch):
    engine = await workspace_case(tmp_path)
    probes = 0

    def first_probe(_workspace: Workspace) -> bool:
        nonlocal probes
        probes += 1
        return probes == 1

    entered, release = _hold_workspace_probe(monkeypatch, should_hold=first_probe)
    command = WorkspaceChange(primary_cwd=str(tmp_path), session_id=engine.session_id)
    async with capture_event_sequence(engine.event_bus, Error, Warning, WorkspaceUpdated) as notices:
        task = asyncio.create_task(engine.event_bus.publish(command))
        try:
            await wait_for(lambda: entered.is_set() or task.done())
            assert entered.is_set() and not task.done()
            await engine.event_bus.publish(command)
            assert command.result is None
            release.set()
            await task
            result = command.result
            await engine.event_bus.publish(command)
            assert command.result is result
        finally:
            release.set()
            await asyncio.gather(task, return_exceptions=True)
    assert probes == 1
    assert result is not None and result.error is None and result.committed is True
    assert len(notices) == 1 and isinstance(notices[0], WorkspaceUpdated)
    assert notices[0].session_id == engine.session_id
    assert notices[0].primary_cwd == str(tmp_path)


async def test_clear_config_failure_keeps_deleted_fact_and_config_hint(workspace_case, tmp_path, monkeypatch):
    engine = await workspace_case(tmp_path)
    await ask(engine, "delete this chat")
    sid = engine.session_id
    hint = INVALID_SETTING.bind(key="model.profile.active")
    exc = ConfigError(INVALID_SETTING.bind(key="broken-model"), hint=hint)
    monkeypatch.setattr(engine.loader, "build", create_autospec(engine.loader.build, side_effect=exc))
    command = SessionClear(session_id=sid)
    async with capture_event_sequence(engine.event_bus, Error, Warning) as notices:
        await engine.event_bus.publish(command)
    assert command.result is not None and command.result.committed is True
    assert command.result.runtime_session_id is None
    error = command.result.error
    assert error is not None and error.code == "session_clear_failed"
    assert "The old chat was deleted" in error.message and str(exc) in error.message
    assert error.display_message is not None
    display = format_message(error.display_message)
    assert "The old chat was deleted" in display and str(exc) in display
    assert error.display_hint is hint
    assert await workspace_case.store.load_session(sid) is None
    assert notices == []


async def test_named_workspace_staging_failure_preserves_config_hint(workspace_case, tmp_path, monkeypatch):
    engine = await workspace_case(tmp_path)
    destination = tmp_path / "destination"
    destination.mkdir()
    selected = workspace_case.registry.create("Selected", str(destination))
    hint = INVALID_SETTING.bind(key="model.profile.active")
    exc = ConfigError(INVALID_SETTING.bind(key="broken-model"), hint=hint)
    monkeypatch.setattr(
        engine.lifecycle,
        "stage_workspace_settings",
        create_autospec(engine.lifecycle.stage_workspace_settings, side_effect=exc),
    )
    command = WorkspaceChange(
        session_id=engine.session_id, workspace_operation=WorkspaceOperation.SELECT, workspace_id=selected.id
    )
    async with capture_event_sequence(engine.event_bus, Error, Warning, WorkspaceUpdated) as notices:
        await engine.event_bus.publish(command)
    assert command.result is not None and command.result.committed is False
    assert command.result.runtime_session_id == engine.session_id
    assert command.result.error is not None and command.result.error.message == str(exc)
    assert command.result.error.display_message is exc.display
    assert command.result.error.display_hint is hint
    assert engine.session.workspace_id is None and engine.workspace_primary_cwd == str(tmp_path)
    assert notices == []


@pytest.mark.parametrize("save", ["false", "raise"])
async def test_rollback_reports_both_file_batch_and_final_save_failure(workspace_case, tmp_path, monkeypatch, save):
    engine = await workspace_case(tmp_path)
    await ask(engine, "first")
    await ask(engine, "second")
    tracker, path = _record_turn2_mutation(engine, tmp_path)
    monkeypatch.setattr(
        tracker, "rollback_turns", create_autospec(tracker.rollback_turns, side_effect=OSError("file batch failed"))
    )
    original_save = engine.writer.save_current_session

    async def fail_final_save(*, raise_on_error=False):
        if engine.current_turn_number == 1 and not engine.session.suppress_save:
            if save == "raise":
                raise OSError("final save failed")
            return False
        return await original_save(raise_on_error=raise_on_error)

    monkeypatch.setattr(engine.writer, "save_current_session", fail_final_save)
    command = UserRollback(session_id=engine.session_id, target_turn=1, revert_changes=True)
    try:
        async with capture_event_sequence(engine.event_bus, Error, Warning) as notices:
            await engine.event_bus.publish(command)
        result = command.result
        assert result is not None and result.committed is True and result.runtime_session_id == engine.session_id
        assert result.rollback is not None and result.rollback.reached_target is True
        assert result.rollback.warnings == interrupted_restore_warnings(result.rollback.recovery_path)
        assert result.error is not None and result.error.code == "rollback_failed"
        save_message = "final save failed" if save == "raise" else "Failed to save the rolled-back session."
        assert result.error.message == f"file batch failed\n\n{save_message}"
        assert result.error.display_message is not None
        assert "file batch failed" in format_message(result.error.display_message)
        assert save_message in format_message(result.error.display_message)
        assert engine.current_turn_number == 1
        assert [m.text for m in engine.history_messages if m.role == "user"] == ["first"]
        assert path.read_text(encoding="utf-8") == "after"
        assert notices == []
    finally:
        monkeypatch.setattr(engine.writer, "save_current_session", original_save)


async def test_transition_result_is_frozen_and_sealed_after_settlement(workspace_case, tmp_path):
    from dataclasses import FrozenInstanceError

    from chrys.orchestration.engine.transitions import (
        Transition,
        current_transition,
        transition_committed,
        transition_complete,
        transition_is_active,
    )

    project_b = tmp_path / "project_b"
    project_b.mkdir()
    engine = await workspace_case(tmp_path)
    command = WorkspaceChange(primary_cwd=str(project_b), session_id=engine.session_id)
    await engine.event_bus.publish(command)

    result = command.result
    assert result is not None
    assert result.committed is True
    assert result.workspace_update is not None
    assert result.workspace_update.primary_cwd == str(project_b.resolve())
    with pytest.raises(FrozenInstanceError):
        result.committed = False  # type: ignore[misc]

    # A lingering context copy cannot mutate a settled Transition accumulator.
    lingering = Transition(request_id="req-1", session_id="s1")
    token = current_transition.set(lingering)
    try:
        assert transition_is_active() is True
        frozen = lingering.freeze(runtime_session_id="s1")
        assert transition_is_active() is False
        transition_committed()
        transition_complete(Error(code="late", message="should be ignored"))
    finally:
        current_transition.reset(token)
    assert lingering.committed is False
    assert lingering.error is None
    assert frozen.committed is False
    assert frozen.error is None


async def test_workspace_cancel_after_membership_save_reports_once(workspace_case, tmp_path, monkeypatch):
    from chrys.foundation.models.workspace import WorkspaceConfirmation

    primary = tmp_path / "primary"
    destination = tmp_path / "destination"
    primary.mkdir()
    destination.mkdir()
    engine, workspace = await workspace_case.start_selected(primary)
    confirmation = WorkspaceConfirmation.capture(workspace.id, str(destination))
    original_install = engine.loader.install

    def cancel_after_membership_save(*args, **kwargs):
        raise asyncio.CancelledError

    monkeypatch.setattr(engine.loader, "install", cancel_after_membership_save)
    command = WorkspaceChange(primary_cwd=str(destination), confirmation=confirmation)
    try:
        async with capture_event_sequence(engine.event_bus, Warning) as warnings:
            with pytest.raises(asyncio.CancelledError):
                await engine.event_bus.publish(command)
        assert [w.code for w in warnings] == ["workspace_membership_saved_open_failed"]
        assert command.result is not None
        assert command.result.committed is True
        assert command.result.error is None
    finally:
        monkeypatch.setattr(engine.loader, "install", original_install)


async def test_retained_notice_failure_does_not_report_file_rollback_failure(
    workspace_case, engine_services, tmp_path, monkeypatch
):
    from chrys.orchestration.engine import rollback
    from chrys.service.mutations.workspace_changes import RETAINED_CHANGES_FALLBACK_NOTICE

    engine = await workspace_case(tmp_path)
    await ask(engine, "keep the files")
    queued_notices: list[str] = []
    tracker = engine_services(engine).workspace_change_tracker
    original_queue = tracker.queue_safety_notice

    def record_safety_notice(notice: str, *, cwd: str) -> None:
        queued_notices.append(notice)
        original_queue(notice, cwd=cwd)

    monkeypatch.setattr(tracker, "queue_safety_notice", record_safety_notice)
    monkeypatch.setattr(
        rollback,
        "format_retained_changes_notice",
        create_autospec(rollback.format_retained_changes_notice, side_effect=RuntimeError("notice failed")),
    )
    command = UserRollback(session_id=engine.session_id, target_turn=0, revert_changes=False)
    async with capture_event_sequence(engine.event_bus, Error, Warning) as notices:
        await engine.event_bus.publish(command)
    assert command.result is not None and command.result.error is None
    assert command.result.rollback is not None and command.result.rollback.reached_target is True
    assert command.result.rollback.warnings == []
    assert queued_notices == [RETAINED_CHANGES_FALLBACK_NOTICE]
    assert engine.current_turn_number == 0 and notices == []


async def test_cancellation_after_recorded_error_preserves_original_error(workspace_case, tmp_path, monkeypatch):
    """Cancelling after transition_complete(Error) must not overwrite the concrete error."""
    from chrys.foundation.events.types import Error, SessionNew
    from chrys.orchestration.engine.transitions import transition_complete

    engine = await workspace_case(tmp_path)
    original = Error(code="session_new_failed", message="original failure")

    async def fail_then_cancel(_event: SessionNew) -> None:
        transition_complete(original)
        raise asyncio.CancelledError

    monkeypatch.setattr(engine.lifecycle, "on_new_session", fail_then_cancel)
    command = SessionNew()
    with pytest.raises(asyncio.CancelledError):
        await engine.event_bus.publish(command)
    assert command.result is not None
    assert command.result.error is original


async def test_rollback_empty_selected_paths_reverts_no_files(workspace_case, tmp_path):
    """An explicit empty selected_paths list reverts no files while still discarding turns."""
    engine = await workspace_case(tmp_path)
    await ask(engine, "turn 1")
    await ask(engine, "turn 2")
    _tracker, edited = _record_turn2_mutation(engine, tmp_path)

    command = UserRollback(session_id=engine.session_id, target_turn=1, revert_changes=True, selected_paths=[])
    await engine.event_bus.publish(command)

    assert command.result is not None
    assert command.result.committed is True
    assert command.result.error is None
    assert command.result.rollback is not None
    assert command.result.rollback.reached_target is True
    assert command.result.rollback.files_reverted == 0
    assert command.result.rollback.untouched_paths == [str(edited)]
    assert edited.read_text(encoding="utf-8") == "after"
    assert engine.current_turn_number == 1


async def test_clear_cancelled_after_disk_deletion_commits_and_reopens(workspace_case, tmp_path, monkeypatch):
    engine = await workspace_case(tmp_path)
    await ask(engine, "first")
    sid = engine.session_id
    original = workspace_case.store.delete_session
    entered, release = asyncio.Event(), asyncio.Event()

    async def delayed(*args, **kwargs):
        await original(*args, **kwargs)
        entered.set()
        await release.wait()

    monkeypatch.setattr(workspace_case.store, "delete_session", create_autospec(original, side_effect=delayed))
    command = SessionClear(session_id=sid)
    task = asyncio.create_task(engine.event_bus.publish(command))
    try:
        await wait_for(lambda: entered.is_set() or task.done(), description="session removed")
        assert entered.is_set()
        task.cancel()
        await asyncio.sleep(0)
    finally:
        release.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert command.result is not None and command.result.committed and command.result.error is None
    assert engine.session_id and engine.session_id != sid
    assert await workspace_case.store.load_session(sid) is None
    await ask(engine, "second")


async def test_restore_during_live_delete_is_refused_before_rebinding(workspace_case, tmp_path, monkeypatch):
    engine = await workspace_case(tmp_path)
    await ask(engine, "archived")
    archived = engine.session_id
    await engine.event_bus.publish(SessionNew())
    await ask(engine, "current")
    current = engine.session_id
    assert current and archived and current != archived
    hook = engine.lifecycle.fire_session_end_hooks
    attempted = SessionRestore(session_id=archived)

    async def reentrant():
        await engine.event_bus.publish(attempted)
        await hook()

    monkeypatch.setattr(engine.lifecycle, "fire_session_end_hooks", create_autospec(hook, side_effect=reentrant))
    await engine.event_bus.publish(SessionDelete(session_id=current))
    assert attempted.result is not None and not attempted.result.committed
    assert attempted.result.error is not None and attempted.result.error.code == "session_busy"
    assert await workspace_case.store.load_session(current) is None
    detached_prompt = UserMessage(text="must not run without an archive")
    detached_retry = UserRetry(text="also refused")
    await engine.event_bus.publish(detached_prompt)
    await engine.event_bus.publish(detached_retry)
    assert not detached_prompt.started_turn and detached_retry.accepted is False
    monkeypatch.setattr(engine.lifecycle, "fire_session_end_hooks", hook)
    restore = SessionRestore(session_id=archived)
    await engine.event_bus.publish(restore)
    assert restore.result is not None and restore.result.error is None and engine.session_id == archived
    await ask(engine, "saved again")
    assert await workspace_case.store.load_session(archived) is not None


@pytest.mark.parametrize("operation", [SessionClear, SessionDelete])
async def test_deletion_rejects_reentrant_requests_before_they_wait_on_their_own_gate(
    workspace_case, tmp_path, operation
):
    engine = await workspace_case(tmp_path)
    await ask(engine, "old")
    sid = engine.session_id
    bus = engine.event_bus
    nested = SessionNew()
    prompt, retry = UserMessage(text="from listener"), UserRetry(text="from listener")

    async def on_deleted(event):
        # A host submits input on a child task while it drains its response stream.
        await asyncio.create_task(bus.publish(prompt))
        await asyncio.create_task(bus.publish(retry))
        await bus.publish(nested)
        await bus.publish(SettingsReload(manual=True))

    await bus.subscribe(SessionDeleted, on_deleted)
    try:
        async with capture_event_sequence(bus, Error) as errors:
            await bus.publish(operation(session_id=sid), raise_handler_errors=True)
    finally:
        await bus.unsubscribe(SessionDeleted, on_deleted)
    assert not prompt.started_turn and retry.accepted is False
    assert [(error.code, error.refused_input) for error in errors] == [
        ("not_ready", "prompt"),
        ("not_ready", "retry_note"),
        ("manual_settings_reload_denied", None),
    ]
    assert nested.result is not None and not nested.result.committed
    assert nested.result.error is not None and nested.result.error.code == "session_busy"
    assert await workspace_case.store.load_session(sid) is None
    assert not engine.turns.turn_state.lease.prompt_admission_closed


@pytest.mark.parametrize("operation", [SessionClear, SessionDelete])
async def test_cancelled_listener_cannot_strand_a_deleted_runtime(workspace_case, tmp_path, operation):
    engine = await workspace_case(tmp_path)
    await ask(engine, "old")
    sid = engine.session_id
    bus = engine.event_bus
    cancelled = asyncio.get_running_loop().create_future()
    cancelled.cancel()

    async def on_deleted(event):
        await cancelled

    await bus.subscribe(SessionDeleted, on_deleted)
    command = operation(session_id=sid)
    await bus.publish(command, raise_handler_errors=True)
    assert await workspace_case.store.load_session(sid) is None
    if isinstance(command, SessionClear):
        assert command.result is not None and command.result.committed and command.result.error is None
        assert engine.session_id and engine.session_id != sid
    else:
        prompt = UserMessage(text="detached")
        await bus.publish(prompt)
        assert not prompt.started_turn
        assert engine.session_id is None and not engine.can_retry
        await bus.publish(SessionNew())
    await ask(engine, "new")
    assert [message.text for message in engine.history_messages if message.role == "user"] == ["new"]


@pytest.mark.parametrize("operation", [SessionClear, SessionDelete])
async def test_delete_during_prompt_admission_leaves_the_original_archive(workspace_case, tmp_path, operation):
    engine = await workspace_case(tmp_path)
    await ask(engine, "preserve")
    sid = engine.session_id
    lease = engine.turns.turn_state.lease
    admission = lease.reserve_prompt_admission(
        kind="fresh", session_generation=engine.session_generation, build_generation=engine.build_generation
    )
    assert admission is not None
    try:
        command = operation(session_id=sid)
        async with capture_event_sequence(engine.event_bus, Error) as errors:
            await engine.event_bus.publish(command, raise_handler_errors=True)
        if isinstance(command, SessionClear):
            assert command.result is not None and not command.result.committed and command.result.error is not None
        else:
            assert [e.code for e in errors] == ["session_busy"]
    finally:
        lease.release_prompt_admission(admission)
    assert engine.session_id == sid and await workspace_case.store.load_session(sid) is not None
    await ask(engine, "still usable")


@pytest.mark.parametrize("via_new", [False, True])
async def test_clear_queued_before_restore_cannot_delete_the_reopened_session(workspace_case, tmp_path, via_new):
    from chrys.sdk import SessionTransitions

    engine = await workspace_case(tmp_path)
    await ask(engine, "preserve this turn")
    sid = engine.session_id
    generation = engine.session_generation
    transitions = SessionTransitions(engine.event_bus)
    clear = SessionClear(session_id=sid)
    # Exit the gate before joining the contenders, queued in FIFO order.
    async with (
        capture_event_sequence(engine.event_bus, SessionDeleted, Error) as notifications,
        asyncio.TaskGroup() as tasks,
        engine.permits.gate_lock,
    ):
        if via_new:
            new = tasks.create_task(transitions.apply(SessionNew()), eager_start=True)
            assert not new.done()
        restore = tasks.create_task(transitions.apply(SessionRestore(session_id=sid)), eager_start=True)
        stale = tasks.create_task(transitions.apply(clear), eager_start=True)
        assert not restore.done() and not stale.done()
    if via_new:
        assert new.result().committed and new.result().runtime_session_id != sid
    assert restore.result().committed and restore.result().error is None
    assert restore.result().runtime_session_id == sid
    result = stale.result()
    assert result is clear.result and result.request_id == clear.event_id
    assert not result.committed and result.error.code == "session_clear_failed"
    assert result.error.display_message.definition.key == "controls.workspace_session_changed"
    assert result.runtime_session_id == engine.session_id == sid
    assert engine.session_generation == generation + 1 + int(via_new)
    assert not notifications
    assert await workspace_case.store.load_session(sid) is not None
    assert [m.text for m in engine.history_messages if m.role == "user"] == ["preserve this turn"]
    assert not engine.permits.gate_lock.locked()
    assert not engine.turns.turn_state.lease.prompt_admission_closed


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_clear_during_committed_restore_cannot_delete_the_reopened_session(workspace_case, tmp_path):
    from chrys.sdk import SessionTransitions

    engine = await workspace_case(tmp_path)
    await ask(engine, "preserve this turn")
    sid = engine.session_id
    generation = engine.session_generation
    transitions = SessionTransitions(engine.event_bus)
    gate = workspace_case.gate(engine.lifecycle, "close_session_in_place")
    async with (
        capture_event_sequence(engine.event_bus, SessionDeleted, Error) as notifications,
        asyncio.TaskGroup() as tasks,
    ):
        restore = tasks.create_task(transitions.apply(SessionRestore(session_id=sid)))
        try:
            await wait_for(lambda: gate.entered.is_set() or restore.done(), timeout=ENGINE_TURN_TIMEOUT)
            if restore.done():
                await restore
            assert gate.entered.is_set() and not restore.done()
            assert engine.session_id == sid and engine.session_generation == generation + 1
            stale = tasks.create_task(transitions.apply(SessionClear(session_id=sid)), eager_start=True)
        finally:
            gate.open()
    assert restore.result().committed and restore.result().error is None
    result = stale.result()
    assert not result.committed and result.error.code == "session_clear_failed"
    assert not notifications
    assert engine.session_id == sid and await workspace_case.store.load_session(sid) is not None
    await ask(engine, "still usable")


@pytest.mark.parametrize("operation", [SessionClear, UserInterrupt])
@pytest.mark.parametrize("during_restore", [True, False])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_delayed_command_preserves_reopened_session_and_new_messages(
    monkeypatch, tmp_path, during_restore, operation
):
    from chrys.foundation.events.bus import EventBus
    from chrys.foundation.events.types import SessionRestored
    from chrys.orchestration.session_host import ChrysSessionHost
    from chrys.sdk import EventSubscription, SessionEvents, TurnInputs
    from chrys.service.llm.mock import MockChatClient, MockResponse
    from chrys.service.state.store import JsonFileStateStore
    from tests.orchestration._session_host_helpers import (
        _make_agent_registry,
        _make_profile,
        _make_settings_and_models,
        _patch_runtime,
    )
    from tests.support.async_tasks import wait_for_started

    bus = EventBus()
    observer = SessionEvents(bus)
    entered, release = asyncio.Event(), asyncio.Event()

    async def hold_command(_event: SessionClear | UserInterrupt) -> None:
        entered.set()
        await release.wait()

    await observer.observe(EventSubscription(operation, hold_command))
    store = JsonFileStateStore(tmp_path / "sessions")
    profile = _make_profile()
    settings, models = _make_settings_and_models()
    _patch_runtime(monkeypatch, [MockChatClient(responses=[MockResponse(text="done")]) for _ in range(3)], [])
    host = ChrysSessionHost(
        profile_name=profile.name,
        settings=settings,
        event_bus=bus,
        agent_registry=_make_agent_registry(profile),
        model_registry=models,
        state_store=store,
        cwd=str(tmp_path),
    )
    try:
        await host.start()
        assert (await host.turns.prompt("before")).kind == "end_turn"
        sid = host.session_id
        state = host.engine.turns.turn_state
        revision = state.interrupt_revision
        async with asyncio.TaskGroup() as tasks:
            if operation is SessionClear:
                pending = tasks.create_task(host.transitions.apply(SessionClear(session_id=sid)))
            else:
                pending = tasks.create_task(TurnInputs(bus).cancel(sid))
            try:
                await wait_for_started(entered, pending, description="command observer")
                # Restore publishes under the gate. A stale request must settle
                # without reacquiring that gate when an observer needs its result.
                if during_restore:

                    async def join_command(_event: SessionRestored) -> None:
                        release.set()
                        await pending

                    await observer.observe(EventSubscription(SessionRestored, join_command))
                restored = await host.transitions.apply(SessionRestore(session_id=sid))
                if during_restore:
                    assert release.is_set() and pending.done()
                assert restored.committed and restored.error is None and host.session_id == sid
                assert (await host.turns.prompt("after")).kind == "end_turn"
            finally:
                release.set()
        result = pending.result()
        if operation is SessionClear:
            assert not result.committed and result.error.code == "session_clear_failed"
        else:
            assert result is False and state.interrupt_revision == revision
        saved = await store.load_session(sid)
        assert [m.text for m in saved["messages"] if m.role == "user"] == ["before", "after"]
    finally:
        await observer.close()
        await host.shutdown()
