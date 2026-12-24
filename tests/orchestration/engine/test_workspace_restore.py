# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Registry membership, explicit selections and rollback use the baselines in O/R/N."""

from __future__ import annotations

import asyncio
import json
import os
import re
import threading
from dataclasses import replace
from pathlib import Path
from unittest.mock import create_autospec

import pytest

from chrys.foundation.events.types import (
    Error,
    SessionNew,
    SessionRestore,
    SessionRestored,
    SetApprovalMode,
    UserRollback,
    Warning,
    WorkspaceChange,
    WorkspaceOperation,
)
from chrys.foundation.models.side_questions import SideQuestionEntry
from chrys.foundation.models.workspace import WorkspaceConfirmation
from chrys.foundation.util.session_ids import session_short_id
from chrys.kernel import Content, Message
from chrys.orchestration.engine import session_lifecycle
from chrys.service.context.compaction import spill
from chrys.service.context.compaction.scoped import ScopedGroup
from chrys.service.llm.mock import MockChatClient, MockResponse
from chrys.service.mcp.adapter import MCPAdapter
from chrys.service.profiles.agents.schema import MCPServerConfig, ToolsConfig
from chrys.service.session.side_questions import SideQuestionSessionSeed, load_side_questions
from chrys.service.tools.background import crash
from chrys.service.workspaces import registry as registry_module
from chrys.service.workspaces.registry import WorkspaceRegistry
from tests.support import workspace_engine
from tests.support.background_tasks import HeldProcess
from tests.support.event_capture import capture_event_sequence, capture_events
from tests.support.gc_isolation import freeze_prior_modules as freeze_prior_modules
from tests.support.rollback_spec import PROFILE, ask
from tests.support.waiting import ENGINE_TURN_TIMEOUT, wait_for
from tests.support.workspace_engine import (
    before_await,
    select_workspace,
    start_workspace_engine,
    workspace_restore,
    workspace_selection,
)
from tests.support.workspace_engine import workspace_case as workspace_case
from tests.support.workspace_registry import (
    choose_before_restore_lock,
    corrupt_workspace_registry,
    make_workdir_alias,
    make_workdirs,
    registry_disk_full,
    retarget_workdir_alias,
    save_chat_session,
)
from tests.support.workspace_registry import default_workspace_registry as default_workspace_registry
from tests.support.workspace_registry import workspace_store as workspace_store

pytestmark = pytest.mark.usefixtures("freeze_prior_modules")


@pytest.mark.parametrize("supply_preflight", [False, True], ids=["engine", "tui"])
async def test_restore_plans_membership_under_target_lock(workspace_case, tmp_path, monkeypatch, supply_preflight):
    first, second = make_workdirs(tmp_path, "first", "second")
    registry, store = workspace_case.registry, workspace_case.store
    a, b = registry.create("A", str(first)), registry.create("B", str(second))
    await save_chat_session(store, "target", first, profile=PROFILE.name)
    registry.set_session_workspace("target", a.id)
    engine = await workspace_case(tmp_path)
    original_id = engine.session_id
    request = SessionRestore(
        session_id="target",
        workspace_snapshot=registry.snapshot() if supply_preflight else None,
        opened_cwd=str(first),
    )
    acquire = engine.session.guard.acquire_for_restore

    acquired = False

    def move_then_lock(session_id, *, timeout=None):
        nonlocal acquired
        choose_before_restore_lock(store, registry, session_id, b.id)
        lock = acquire(session_id, timeout=timeout)
        acquired = True
        return lock

    reads = []
    read_snapshot = engine.lifecycle.workspaces.read_snapshot

    async def snapshot_after_lock():
        reads.append(acquired)
        assert reads == [True]
        return await read_snapshot()

    monkeypatch.setattr(engine.lifecycle.workspaces, "read_snapshot", snapshot_after_lock)
    monkeypatch.setattr(engine.session.guard, "acquire_for_restore", move_then_lock)
    async with capture_event_sequence(engine.event_bus, Error, SessionRestored) as outcomes:
        await engine.event_bus.publish((transition_command := request), raise_handler_errors=True)
    assert transition_command.result is not None
    assert reads == [True]
    if supply_preflight:
        assert outcomes == []
        outcome = transition_command.result.error
        assert isinstance(outcome, Error) and outcome.code == "session_workspace_changed"
        assert engine.session_id == original_id
    else:
        assert transition_command.result.error is None
        (outcome,) = outcomes
        assert isinstance(outcome, SessionRestored)
        assert engine.session.workspace_id == b.id
        assert engine.workspace.primary_cwd == str(second.resolve())
    assert registry.snapshot().workspace_id_for_session("target") == b.id


async def test_restore_refuses_frontend_snapshot_with_previous_primary(workspace_case, tmp_path):
    previous, current = make_workdirs(tmp_path, "previous", "current")
    registry = workspace_case.registry
    workspace = registry.create("Team", str(current))
    await save_chat_session(workspace_case.store, "target", previous, profile=PROFILE.name)
    registry.set_session_workspace("target", workspace.id)
    preflight = replace(registry.snapshot(), workspaces=(replace(workspace, primary_cwd=str(previous)),))
    engine = await workspace_case(tmp_path)
    original_id = engine.session_id

    async with capture_event_sequence(engine.event_bus, Error, SessionRestored) as outcomes:
        await engine.event_bus.publish(
            (
                transition_command := SessionRestore(
                    session_id="target", workspace_snapshot=preflight, opened_cwd=str(previous)
                )
            ),
            raise_handler_errors=True,
        )
    assert outcomes == []
    assert transition_command.result is not None
    error = transition_command.result.error
    assert isinstance(error, Error) and error.code == "session_workspace_changed"
    assert engine.session_id == original_id
    assert registry.snapshot().session_workspace("target") == workspace


async def test_restore_refuses_a_selected_workspace_whose_primary_moved_after_selection(workspace_case, tmp_path):
    previous, current = make_workdirs(tmp_path, "previous", "current")
    registry = workspace_case.registry
    workspace = registry.create("Team", str(current))
    await save_chat_session(workspace_case.store, "target", previous, profile=PROFILE.name)
    preflight = replace(registry.snapshot(), workspaces=(replace(workspace, primary_cwd=str(previous)),))
    engine = await workspace_case(tmp_path)
    original_id = engine.session_id

    async with capture_event_sequence(engine.event_bus, Error, SessionRestored) as outcomes:
        await engine.event_bus.publish(
            (
                transition_command := SessionRestore(
                    session_id="target",
                    workspace_operation=WorkspaceOperation.SELECT,
                    workspace_id=workspace.id,
                    workspace_snapshot=preflight,
                    opened_cwd=str(previous),
                )
            ),
            raise_handler_errors=True,
        )
    assert outcomes == []
    assert transition_command.result is not None
    error = transition_command.result.error
    assert isinstance(error, Error) and error.code == "session_workspace_changed"
    assert engine.session_id == original_id
    assert registry.snapshot().session_workspace("target") is None


async def test_restore_reports_a_registry_that_became_unreadable_after_selection(workspace_case, tmp_path):
    (primary,) = make_workdirs(tmp_path, "primary")
    registry = workspace_case.registry
    workspace = registry.create("Team", str(primary))
    await save_chat_session(workspace_case.store, "target", primary, profile=PROFILE.name)
    registry.set_session_workspace("target", workspace.id)
    preflight = registry.snapshot()
    engine = await workspace_case(tmp_path)
    original_id = engine.session_id
    corrupt_workspace_registry(registry)

    async with capture_event_sequence(engine.event_bus, Error, SessionRestored) as outcomes:
        await engine.event_bus.publish(
            (
                transition_command := SessionRestore(
                    session_id="target", workspace_snapshot=preflight, opened_cwd=str(primary)
                )
            ),
            raise_handler_errors=True,
        )
    assert outcomes == []
    assert transition_command.result is not None
    error = transition_command.result.error
    assert isinstance(error, Error) and error.code == "workspace_registry_unreadable"
    assert engine.session_id == original_id


async def test_preflight_directory_removed_before_restore_lock(workspace_case, tmp_path, monkeypatch):
    (primary,) = make_workdirs(tmp_path, "primary")
    registry, store = workspace_case.registry, workspace_case.store
    workspace = registry.create("Team", str(primary))
    await save_chat_session(store, "target", primary, profile=PROFILE.name)
    registry.set_session_workspace("target", workspace.id)
    engine = await workspace_case(tmp_path)
    original = engine.session_id
    request = SessionRestore(session_id="target", workspace_snapshot=registry.snapshot(), opened_cwd=str(primary))
    acquire = engine.session.guard.acquire_for_restore

    def remove_then_lock(session_id, *, timeout=None):
        primary.rmdir()
        return acquire(session_id, timeout=timeout)

    monkeypatch.setattr(engine.session.guard, "acquire_for_restore", remove_then_lock)
    async with capture_event_sequence(engine.event_bus, Error, SessionRestored) as outcomes:
        await engine.event_bus.publish((transition_command := request), raise_handler_errors=True)
    assert outcomes == []
    assert transition_command.result is not None
    error = transition_command.result.error
    assert isinstance(error, Error) and error.code == "session_cwd_missing"
    assert engine.session_id == original


@pytest.mark.parametrize(
    "mapped_id",
    ["4201eebc-ca45-4328-8882-272f3d7c41cb", "4201eebcca45"],
    ids=["two-full-ids", "saved-short-id"],
)
async def test_restore_ignores_membership_of_another_session_with_same_prefix(workspace_case, tmp_path, mapped_id):
    mapped_cwd, target_cwd = make_workdirs(tmp_path, "mapped", "target")
    store, registry = workspace_case.store, workspace_case.registry
    workspace = registry.create("Mapped", str(mapped_cwd))
    target_id = "4201eebc-ca45-4999-8882-000000000000"
    await save_chat_session(store, target_id, target_cwd, profile=PROFILE.name, messages=[Message("user", ["B"])])
    checkpoint = json.loads((store.session_dir(target_id) / "session.json").read_text(encoding="utf-8"))
    checkpoint["meta"].update(session_id=mapped_id, primary_cwd=str(mapped_cwd))
    archive = store.sessions_root / f"{session_short_id(mapped_id)}.json"
    archive.write_text(json.dumps(checkpoint), encoding="utf-8")
    registry.set_session_workspace(mapped_id, workspace.id)

    engine = await workspace_case(tmp_path)
    await engine.event_bus.publish((SessionRestore(session_id=target_id)), raise_handler_errors=True)

    assert engine.session_id == target_id
    assert engine.session.workspace_id is None
    assert engine.workspace.primary_cwd == str(target_cwd)
    assert registry.snapshot().sessions == {mapped_id: workspace.id}


async def test_restore_records_membership_with_the_saved_session_id(workspace_case, tmp_path):
    store, registry = workspace_case.store, workspace_case.registry
    saved_id = "4201eebc-ca45-4328-8882-272f3d7c41cb"
    requested_id = saved_id.upper()
    await save_chat_session(store, requested_id, tmp_path, profile=PROFILE.name, messages=[Message("user", ["Saved"])])
    path = store.session_dir(requested_id) / "session.json"
    checkpoint = json.loads(path.read_text(encoding="utf-8"))
    checkpoint["meta"]["session_id"] = saved_id
    path.write_text(json.dumps(checkpoint), encoding="utf-8")
    workspace = registry.create("Selected", str(tmp_path))

    engine = await workspace_case(tmp_path)
    await engine.event_bus.publish((SessionRestore(session_id=requested_id)), raise_handler_errors=True)
    assert engine.session_id == requested_id
    await select_workspace(engine.event_bus, workspace.id, require_leave_confirmation=False)

    assert registry.snapshot().sessions == {saved_id: workspace.id}


async def test_btw_only_workspace_choice_survives_shutdown_and_recovery_restore(
    workspace_case, agent_engine, monkeypatch, tmp_path
) -> None:
    """N9/G5: a newer recovery copy must retain the choice made in a btw-only conversation."""
    project = workspace_case.registry.create("Selected", str(tmp_path))
    store = workspace_case.store
    entry = SideQuestionEntry("2026-11-01T15:08:47+00:00", "Side question", "Side answer", "btw-thread")
    await store.save_side_question(
        "target",
        entry,
        SideQuestionSessionSeed(agent_profile=PROFILE.name, primary_cwd=str(tmp_path)),
    )
    await asyncio.to_thread(
        store.save_recovery_session,
        "target",
        {"messages": []},
        agent_profile=PROFILE.name,
        primary_cwd=str(tmp_path),
    )
    with monkeypatch.context() as scoped:
        engine = await start_workspace_engine(agent_engine, scoped, tmp_path, store=store)
        await engine.event_bus.publish(
            (SessionRestore(require_leave_confirmation=False, session_id="target")), raise_handler_errors=True
        )
        assert engine.session.recovered_from_sidecar
        assert engine.session.workspace_id is None

        await select_workspace(engine.event_bus, project.id, require_leave_confirmation=False)
        await engine.shutdown()

    reopened = await workspace_case(tmp_path)
    await reopened.event_bus.publish(
        (SessionRestore(require_leave_confirmation=False, session_id="target")), raise_handler_errors=True
    )
    assert reopened.session.recovered_from_sidecar
    assert reopened.session.workspace_id == project.id
    assert reopened.session.session_workspace is not None and reopened.session.session_workspace.id == project.id
    assert reopened.history_messages == []
    assert load_side_questions(store.session_dir("target"), "target") == (entry,)


async def test_workspace_rollback_pins_install_after_definition_edit(workspace_case, tmp_path, monkeypatch):
    primary, historical, extra = make_workdirs(tmp_path, "primary", "historical", "extra")
    registry = workspace_case.registry
    workspace = registry.create("Live", str(primary))
    engine = await workspace_case(historical)
    await ask(engine, "historical turn")
    await select_workspace(engine.event_bus, workspace.id)
    await ask(engine, "installed turn")
    historical.rmdir()
    registry.update(workspace.id, name="Edited", primary=str(primary), folders=[str(extra)])
    registry_bytes = registry.path.read_bytes()

    def unexpected_registry_read(self):
        pytest.fail("Rollback must use the already installed workspace without reading the registry")

    with monkeypatch.context() as patch:
        patch.setattr(WorkspaceRegistry, "snapshot", unexpected_registry_read)
        await engine.event_bus.publish((UserRollback(target_turn=1)), raise_handler_errors=True)

    assert engine.session.turn_number == 1
    assert engine.workspace == workspace
    assert registry.path.read_bytes() == registry_bytes
    assert [message.text for message in engine.history_messages if message.role == "user"] == ["historical turn"]


@pytest.mark.parametrize("failure", ["missing-before", "primary-disappears", "cancel"])
async def test_workspace_rollback_at_the_commit_boundary(
    workspace_case, tmp_path, monkeypatch, engine_services, failure
):
    primary = tmp_path / "primary"
    primary.mkdir()
    missing_before = failure == "missing-before"
    if missing_before:
        (tmp_path / "replacement").mkdir()
    store = workspace_case.store
    engine, workspace = await workspace_case.start_selected(primary, "App")
    kept, removed = ("first", "second") if missing_before else ("keep this", "remove this")
    await ask(engine, kept)
    await ask(engine, removed)
    sid = engine.session_id
    primary_file = store.session_dir(sid) / "session.json"
    command = UserRollback(target_turn=1)
    if missing_before:
        stored = primary_file.read_bytes()
        registry = workspace_case.registry
        registry_bytes = registry.path.read_bytes()
        primary.rmdir()
        errors = await capture_events(engine.event_bus, Error)
        await engine.event_bus.publish((transition_command := command), raise_handler_errors=True)
        assert transition_command.result is not None
        assert errors == []
        assert [
            error.code
            for error in (
                [transition_command.result.error] if isinstance(transition_command.result.error, Error) else []
            )
        ] == ["workspace_primary_missing"]
        assert transition_command.result is not None
        assert errors == []
        assert (
            str(primary)
            in ([transition_command.result.error] if isinstance(transition_command.result.error, Error) else [])[
                0
            ].message
        )
        assert transition_command.result is not None
        assert errors == []
        assert (
            dict(
                ([transition_command.result.error] if isinstance(transition_command.result.error, Error) else [])[
                    0
                ].display_message.args
            )["name"]
            == "App"
        )
        assert engine.session.turn_number == 2
        assert primary_file.read_bytes() == stored
        assert registry.path.read_bytes() == registry_bytes
        return

    bytes_at_swap = []

    async def late_failure_after_swap(**kwargs):
        bytes_at_swap.append(primary_file.read_bytes())
        if failure == "cancel":
            raise asyncio.CancelledError
        primary.rmdir()

    monkeypatch.setattr(engine_services(engine).trajectory_recorder, "rollback", late_failure_after_swap)
    if failure == "cancel":
        with pytest.raises(asyncio.CancelledError):
            await engine.event_bus.publish((transition_command := command), raise_handler_errors=True)
    else:
        await engine.event_bus.publish((transition_command := command), raise_handler_errors=True)

    assert engine.session.turn_number == 1
    assert engine.workspace.primary_cwd == str(primary)
    assert engine.session.workspace_id == workspace.id
    assert [message.text for message in engine.history_messages if message.role == "user"] == ["keep this"]
    assert primary_file.read_bytes() == bytes_at_swap[0]
    state = await store.load_session(sid)
    assert [message.text for message in state["messages"] if message.role == "user"] == ["keep this"]


@pytest.mark.parametrize("failure", ["write", "build"])
async def test_cross_session_select_failure_does_not_install_target(workspace_case, tmp_path, monkeypatch, failure):
    registry, store = workspace_case.registry, workspace_case.store
    workspace = registry.create("App", str(tmp_path))
    await store.save_session("target", {"messages": []}, agent_profile=PROFILE.name, primary_cwd=str(tmp_path))
    engine = await workspace_case(tmp_path)
    await ask(engine, "active history")
    old_id = engine.session_id
    engine.history_messages.append(Message("user", ["only in memory"]))
    request = workspace_restore("target", workspace.id)

    if failure == "build":
        monkeypatch.setattr(
            engine.loader, "build", create_autospec(engine.loader.build, side_effect=RuntimeError("build failed"))
        )
        await engine.event_bus.publish((transition_command := request), raise_handler_errors=True)
        assert transition_command.result is not None
        assert transition_command.result.error is not None
        assert re.search("build failed", transition_command.result.error.message)
    else:
        import errno

        replace_file = os.replace

        def disk_full(source, target, *args, **kwargs):
            if Path(target) == registry.path:
                raise OSError(errno.ENOSPC, "registry disk full")
            return replace_file(source, target, *args, **kwargs)

        with monkeypatch.context() as patch:
            patch.setattr(os, "replace", disk_full)
            await engine.event_bus.publish((transition_command := request), raise_handler_errors=True)
            assert transition_command.result is not None
            assert transition_command.result.error is not None
            assert re.search("registry disk full", transition_command.result.error.message)

    assert engine.session_id == old_id
    assert engine.history_messages[-1].text == "only in memory"
    assert engine.session.guard.owns(old_id)
    assert registry.snapshot().workspace_id_for_session("target") == (workspace.id if failure == "build" else None)
    assert engine.session.turn_number == 1
    await ask(engine, "continue the outgoing session")
    assert engine.session.turn_number == 2
    assert any(message.text == "only in memory" for message in engine.history_messages)


async def test_strict_restore_records_use_without_probing_the_installed_primary(workspace_case, tmp_path, monkeypatch):
    running, destination = make_workdirs(tmp_path, "running", "destination")
    registry, store = workspace_case.registry, workspace_case.store
    target = registry.create("Target", str(destination))
    await save_chat_session(store, "target", destination, profile=PROFILE.name, messages=[Message("user", ["saved"])])
    engine = await workspace_case(running)
    isdir = os.path.isdir

    def check_isdir(path):
        if path == target.primary_cwd and threading.current_thread().name == "icode-workspace-folders":
            assert engine.session.workspace_id != target.id, "restoring probed the named primary after installation"
        return isdir(path)

    monkeypatch.setattr(os.path, "isdir", check_isdir)
    await engine.event_bus.publish((workspace_restore("target", target.id)), raise_handler_errors=True)
    assert engine.session.workspace_id == target.id
    assert registry.snapshot().last_used_at[target.id]


async def test_strict_restore_reports_membership_saved_before_open_failed(workspace_case, tmp_path, monkeypatch):
    running, destination = make_workdirs(tmp_path, "running", "destination")
    registry, store = workspace_case.registry, workspace_case.store
    before = registry.create("Before", str(running))
    after = registry.create("After", str(destination))
    await save_chat_session(store, "target", running, profile=PROFILE.name, messages=[Message("user", ["saved"])])
    registry.set_session_workspace("target", before.id)
    engine = await workspace_case(running)

    async def fail_to_close():
        raise RuntimeError("close failed")

    request = workspace_restore("target", after.id)
    with monkeypatch.context() as patch:
        patch.setattr(engine.lifecycle, "close_session", fail_to_close)
        await engine.event_bus.publish((transition_command := request), raise_handler_errors=True)
        assert transition_command.result is not None
        assert transition_command.result.error is not None
        assert re.search("Membership was saved for After", transition_command.result.error.message)

    assert f"This run is at {running}" in request.result.error.message
    assert "Reopening uses After" in request.result.error.message
    assert registry.snapshot().workspace_id_for_session("target") == after.id
    assert engine.workspace.primary_cwd == str(running)
    await engine.event_bus.publish(
        (transition_command := SessionRestore(session_id="target")), raise_handler_errors=True
    )
    assert engine.workspace.primary_cwd == str(destination)
    assert [message.text for message in engine.history_messages if message.role == "user"] == ["saved"]


async def test_reopening_uses_the_workspace_primary_validated_by_the_tui(workspace_case, tmp_path, monkeypatch):
    original, moved, link = make_workdir_alias(tmp_path, "original", "moved", "link")
    registry = workspace_case.registry
    workspace = registry.create("Team", str(link))
    engine = await workspace_case(original, workspace_id=workspace.id)
    await ask(engine, "save an open session")
    sid = engine.session_id
    retarget_workdir_alias(link, moved)
    opened_cwd = session_lifecycle.validate_workspace_primary(workspace.primary_cwd)
    snapshot = registry.snapshot()
    link.unlink()

    def unexpected_validation(*args):
        pytest.fail("the TUI already validated the primary from this snapshot")

    monkeypatch.setattr(session_lifecycle, "validate_workspace_primary", unexpected_validation)
    await engine.event_bus.publish(
        (SessionRestore(session_id=sid, workspace_snapshot=snapshot, opened_cwd=opened_cwd)), raise_handler_errors=True
    )
    assert engine.current.require_loaded().runtime.cwd == str(moved)
    assert registry.snapshot().workspace_id_for_session(sid) == workspace.id


async def test_in_place_restore_to_replacement_keeps_background_tasks(workspace_case, tmp_path, monkeypatch):
    primary, replacement = make_workdirs(tmp_path, "primary", "replacement")
    engine, workspace = await workspace_case.start_selected(primary)
    await ask(engine, "save an open session")
    sid = engine.session_id
    tasks = engine.session.background_tasks
    assert tasks is not None
    monkeypatch.setattr(crash, "_members", lambda _pid: ())
    process = HeldProcess()
    task = tasks.adopt(process, command="serve", trigger="timeout", cwd=str(primary))
    assert task is not None
    try:
        primary.rename(tmp_path / "moved")
        await engine.event_bus.publish(
            (
                SessionRestore(
                    session_id=sid,
                    primary_cwd=str(replacement),
                    confirmation=WorkspaceConfirmation.capture(workspace.id, str(replacement)),
                )
            ),
            raise_handler_errors=True,
        )

        assert engine.session_id == sid
        assert engine.workspace.primary_cwd == str(replacement)
        assert engine.session.workspace_id is None
        assert engine.session.background_tasks is tasks
        assert tasks.running == [task]
        assert process.signals == []
        await engine.shutdown()
        assert task.outcome == "stopped at session end"
        assert process.closed
    finally:
        await tasks.close()


def _refuse_membership_write(*args, **kwargs):
    raise registry_module._write_failed(OSError("membership write refused"))


async def test_refused_in_place_select_preserves_spill_before_catalog_append(workspace_case, tmp_path, monkeypatch):
    registry = workspace_case.registry
    target = registry.create("Target", str(tmp_path))
    engine = await workspace_case(tmp_path)
    await ask(engine, "save a turn")
    active_id = engine.session_id
    session_dir = engine.session.session_dir
    record_dir = spill.dropped_turn_relative_path(1)
    entered, released = threading.Event(), threading.Event()
    append = spill._append_catalog_line

    def append_after_release(root, record):
        entered.set()
        released.wait()
        append(root, record)

    monkeypatch.setattr(spill, "_append_catalog_line", append_after_release)
    monkeypatch.setattr(WorkspaceRegistry, "set_session_workspace", _refuse_membership_write)
    worker = asyncio.create_task(
        asyncio.to_thread(
            spill.write_spill_batch,
            session_dir,
            engine.session.spill_quota,
            [ScopedGroup("g", "assistant", (Message("assistant", [Content.from_text("archive")]),), True)],
            record_dir=record_dir,
            absolute_turn=1,
            round_number=1,
            session_id=active_id,
        )
    )
    try:
        await wait_for(
            lambda: entered.is_set() or worker.done(),
            timeout=ENGINE_TURN_TIMEOUT,
            description="the spill worker reached its catalog append",
        )
        if worker.done():
            await worker
        assert entered.is_set()
        assert not worker.done()
        (archive,) = (session_dir / record_dir).glob(f"*{spill.RECORD_FILE_SUFFIX}")
        content = archive.read_bytes()
        errors = await capture_events(engine.event_bus, Error)
        await engine.event_bus.publish(
            (transition_command := workspace_restore(active_id, target.id)),
            raise_handler_errors=True,
        )
        assert transition_command.result is not None
        assert errors == []
        assert any(
            "membership write refused" in event.message
            for event in (
                [transition_command.result.error] if isinstance(transition_command.result.error, Error) else []
            )
        )
        assert engine.session_id == active_id
        assert archive.read_bytes() == content
    finally:
        released.set()
        result = await worker
    assert not result.unexpected_io_failure
    assert archive.read_bytes() == content
    relative = archive.relative_to(session_dir).as_posix()
    assert result.entries[0].relative_path == relative
    assert any(row.relative_path == relative for row in spill.catalog_live_records(session_dir))


async def test_strict_restore_defers_session_file_repairs_until_membership_is_written(
    workspace_case, tmp_path, monkeypatch
):
    registry, store = workspace_case.registry, workspace_case.store
    workspace = registry.create("Target", str(tmp_path))
    await save_chat_session(store, "target", tmp_path, profile=PROFILE.name, messages=[Message("user", ["saved"])])
    primary, recovery = store._session_file("target"), store._recovery_file("target")
    primary.write_text("broken primary", encoding="utf-8")
    recovery.write_text("broken recovery", encoding="utf-8")
    engine = await workspace_case(tmp_path)
    old_id = engine.session_id
    request = workspace_restore("target", workspace.id)
    profile = replace(
        PROFILE, tools=replace(PROFILE.tools, mcp=[MCPServerConfig(name="target", transport="stdio", command="unused")])
    )
    profile_path = engine.loader._agent_registry.save(profile)
    legacy_path = profile_path.with_name("legacy.yaml")
    original = profile_path.read_text(encoding="utf-8")
    legacy_path.write_text(
        "# preserve user comment\n"
        + "".join(line for line in original.splitlines(keepends=True) if not line.startswith("id:")),
        encoding="utf-8",
    )
    profile_path.unlink()
    before_agents = {path.name: path.read_bytes() for path in legacy_path.parent.glob("*.yaml")}
    connect = create_autospec(MCPAdapter.connect_all, return_value=[])
    monkeypatch.setattr(MCPAdapter, "connect_all", connect)

    with monkeypatch.context() as patch:
        patch.setattr(WorkspaceRegistry, "set_session_workspace", _refuse_membership_write)
        await engine.event_bus.publish((transition_command := request), raise_handler_errors=True)
        assert transition_command.result is not None
        assert transition_command.result.error is not None
        assert re.search("membership write refused", transition_command.result.error.message)
        assert engine.session_id == old_id
        assert primary.read_text(encoding="utf-8") == "broken primary"
        assert recovery.read_text(encoding="utf-8") == "broken recovery"
        assert registry.snapshot().workspace_id_for_session("target") is None
        assert {path.name: path.read_bytes() for path in legacy_path.parent.glob("*.yaml")} == before_agents
        connect.assert_not_awaited()

    request = replace(request)
    await engine.event_bus.publish(transition_command := request)
    assert engine.session_id == "target"
    assert engine.workspace.id == workspace.id
    assert json.loads(primary.read_text(encoding="utf-8"))["meta"]["primary_cwd"] == str(tmp_path)
    assert not recovery.exists()
    assert profile_path.exists()
    assert not legacy_path.exists()
    connect.assert_awaited()


async def test_selector_and_restore_open_backup_when_primary_is_invalid_utf8(workspace_case, tmp_path):
    store = workspace_case.store
    target = "abcdef123456"
    await save_chat_session(store, target, tmp_path, profile=PROFILE.name, messages=[Message("user", ["from backup"])])
    primary = store._session_file(target)
    primary.replace(primary.with_suffix(".json.bak"))
    primary.write_bytes(b"\xff")
    meta = await store.resolve_startup_session(target)
    assert meta is not None
    selected = meta.session_id
    assert selected == target
    assert primary.read_bytes() == b"\xff"

    engine = await workspace_case(tmp_path)
    await engine.event_bus.publish((SessionRestore(session_id=selected)), raise_handler_errors=True)
    assert engine.session_id == selected
    assert any(message.text == "from backup" for message in engine.history_messages)


@pytest.mark.parametrize("operation", [WorkspaceOperation.SELECT, WorkspaceOperation.UNSPECIFY])
async def test_workspace_restore_keeps_the_turn_finished_at_the_fence(workspace_case, monkeypatch, tmp_path, operation):
    from chrys.foundation.events.types import UserMessage
    from tests.support.rollback_spec import drain

    primary = tmp_path / "primary"
    primary.mkdir()
    workspace = workspace_case.registry.create("Team", str(primary))
    client = MockChatClient(
        responses=[
            MockResponse(text="old answer"),
            MockResponse(text="new answer"),
            MockResponse(text="follow-up answer"),
        ]
    )
    selecting = operation is WorkspaceOperation.SELECT
    engine = await workspace_case(
        tmp_path if selecting else primary,
        workspace_id=None if selecting else workspace.id,
        client=client,
    )
    await ask(engine, "saved before selection")
    sid = engine.session_id
    errors = await capture_events(engine.event_bus, Error)
    warnings = await capture_events(engine.event_bus, Warning)

    save = workspace_case.gate(workspace_case.store, "save_session")

    async def finish_turn():
        save.open()
        await drain(engine)

    for method in ("prepare_session_transition", "acquire_rebuild_permit"):
        before_await(monkeypatch, engine.permits, method, finish_turn)
    await engine.event_bus.publish(UserMessage(text="finished at the selection fence"), raise_handler_errors=True)
    try:
        await asyncio.wait_for(save.entered.wait(), timeout=ENGINE_TURN_TIMEOUT)
        request = SessionRestore(
            session_id=sid,
            workspace_operation=operation,
            workspace_id=workspace.id if selecting else None,
        )
        await engine.event_bus.publish((request), raise_handler_errors=True)
    finally:
        save.open()
        await drain(engine)

    assert errors == []
    assert warnings == []
    terminal = request.result
    assert terminal is not None
    assert terminal.request_id == request.event_id
    assert terminal.error is None
    assert engine.session_id == sid
    assert engine.workspace.id == (workspace.id if selecting else "")
    assert [message.text for message in engine.history_messages if message.text][-2:] == [
        "finished at the selection fence",
        "new answer",
    ]

    await ask(engine, "follow up after the workspace change")
    sent, _ = client.call_history[-1]
    assert "finished at the selection fence" in " ".join(message.text for message in sent)
    assert "new answer" in [message.text for message in sent if message.role == "assistant"]


@pytest.mark.parametrize("membership", ["replaced", "removed"])
async def test_tui_restore_rejects_confirmation_after_membership_changes(
    workspace_case, tmp_path, monkeypatch, membership
):
    old_root, new_root, replacement = make_workdirs(tmp_path, "old", "new", "replacement")
    registry, store = workspace_case.registry, workspace_case.store
    old = registry.create("Old", str(old_root))
    current = registry.create("Current", str(new_root))
    sid = "target"
    await store.save_session(sid, {"messages": []}, agent_profile=PROFILE.name, primary_cwd=str(old_root))
    registry.set_session_workspace(sid, old.id)
    engine = await workspace_case(tmp_path)
    active_id = engine.session_id
    current_id = current.id if membership == "replaced" else None
    acquire = engine.session.guard.acquire_for_restore

    def acquire_after_move(session_id, **kwargs):
        choose_before_restore_lock(store, registry, sid, current_id)
        return acquire(session_id, **kwargs)

    monkeypatch.setattr(engine.session.guard, "acquire_for_restore", acquire_after_move)
    async with capture_event_sequence(engine.event_bus, Error, SessionRestored) as outcomes:
        await engine.event_bus.publish(
            (
                transition_command := SessionRestore(
                    session_id=sid,
                    primary_cwd=str(replacement),
                    confirmation=WorkspaceConfirmation.capture(old.id, str(replacement)),
                )
            ),
            raise_handler_errors=True,
        )
    assert outcomes == []
    assert transition_command.result is not None
    error = transition_command.result.error
    assert isinstance(error, Error)
    assert error.code == "workspace_leave_confirmation_required"
    assert error.session_id == sid
    assert engine.session_id == active_id
    assert registry.snapshot().workspace_id_for_session(sid) == current_id


@pytest.mark.parametrize("reopened", [False, True], ids=["this-run", "reopened"])
async def test_failed_membership_does_not_prevent_workspace_folder_file_rollback(
    registry, store, agent_engine, monkeypatch, tmp_path, reopened
) -> None:
    primary, related = make_workdirs(tmp_path, "primary", "related")
    target = related / "note.txt"
    original = b"Original file contents.\n"
    target.write_bytes(original)
    project = registry.create("Current", str(primary), [str(related)])
    monkeypatch.setattr(workspace_engine, "PROFILE", replace(PROFILE, tools=ToolsConfig(builtins=["filesystem.write"])))
    client = MockChatClient(
        responses=[
            MockResponse(
                tool_calls=[
                    ("write_file", "edit-note", {"path": str(target), "content": "Changed.\n", "overwrite": True})
                ]
            ),
            MockResponse(text="Edited the note."),
            MockResponse(text="A second turn."),
        ]
    )

    async def roll_back(current) -> None:
        await current.event_bus.publish((UserRollback(target_turn=0, revert_changes=True)), raise_handler_errors=True)
        assert current.session_id == session_id
        assert current.session.turn_number == 0
        assert target.read_bytes() == original
        assert current.session.workspace_id == (None if reopened else project.id)
        assert current.session.session_workspace == (None if reopened else live_workspace)

    with monkeypatch.context() as runtime:
        engine = await start_workspace_engine(
            agent_engine, runtime, primary, workspace_id=project.id, store=store, client=client
        )
        live_workspace = engine.session.session_workspace

        with runtime.context() as failed_write:
            failed_write.setattr(registry_module, "atomic_write_text", registry_disk_full)
            await engine.event_bus.publish((SessionNew()), raise_handler_errors=True)
        session_id = engine.session_id
        assert engine.session.session_workspace == live_workspace
        assert registry.snapshot().workspace_id_for_session(session_id) is None
        await engine.event_bus.publish(SetApprovalMode(mode="bypass", persist=False), raise_handler_errors=True)
        await ask(engine, "Change the note in the other project folder.")
        assert target.read_bytes() == b"Changed.\n"
        await ask(engine, "Keep the change for now.")
        if not reopened:
            await roll_back(engine)
        await engine.shutdown()

    if reopened:
        restored = await start_workspace_engine(agent_engine, monkeypatch, primary, store=store, client=client)
        await restored.event_bus.publish((SessionRestore(session_id=session_id)), raise_handler_errors=True)
        assert restored.session.session_workspace is None
        await roll_back(restored)
        await restored.shutdown()


@pytest.mark.parametrize("select", [False, True])
async def test_only_workspace_selection_rejects_a_baseline_changed_at_install(
    workspace_case, tmp_path, monkeypatch, engine_services, select
):
    primary = tmp_path / "primary"
    primary.mkdir()
    workspace = workspace_case.registry.create("Team", str(primary))
    engine = await workspace_case(tmp_path)
    await ask(engine, "save the session before selecting a workspace")
    sid = engine.session_id
    runtime = engine.current.loaded
    tracker = engine_services(engine).workspace_change_tracker
    build = engine.loader.build

    async def update_baseline(*args, **kwargs):
        candidate = await build(*args, **kwargs)
        tracker.invalidate()
        return candidate

    monkeypatch.setattr(engine.loader, "build", update_baseline)
    errors = await capture_events(engine.event_bus, Error)
    request = workspace_selection(workspace.id) if select else WorkspaceChange(primary_cwd=str(primary))
    await engine.event_bus.publish(request)
    if not select:
        assert errors == []
        assert engine.workspace.primary_cwd == str(primary)
        return

    assert errors == []
    error = request.result.error
    assert error.code == "workspace_membership_saved_open_failed"
    assert "Reopening uses Team" in error.message
    assert engine.workspace.primary_cwd == str(tmp_path)
    assert workspace_case.registry.snapshot().workspace_id_for_session(sid) == workspace.id
    assert engine.current.loaded is runtime
    assert engine.session_id == sid
    await ask(engine, "continue in the original chat")
    assert engine.session_id == sid
    assert engine.session.turn_number == 2
    assert [message.text for message in engine.history_messages if message.role == "user"] == [
        "save the session before selecting a workspace",
        "continue in the original chat",
    ]


async def test_restore_completes_with_old_recent_use_while_another_writer_holds_lock(
    workspace_case, tmp_path, monkeypatch
):
    from chrys.foundation.util.lock import FileLock
    from tests.support.async_tasks import running_task

    monkeypatch.setattr(registry_module, "_LOCK_TIMEOUT", 30)
    store, registry = workspace_case.store, workspace_case.registry
    primary = tmp_path / "primary"
    primary.mkdir()
    workspace = registry.create("Target", str(primary))
    await save_chat_session(store, "target", primary, profile=PROFILE.name)
    registry.set_session_workspace("target", workspace.id)
    engine = await workspace_case(tmp_path)
    before = registry.snapshot().last_used_at
    entered, release = threading.Event(), threading.Event()

    def writer():
        with FileLock(registry._lock_path, timeout=0):
            entered.set()
            if not release.wait(ENGINE_TURN_TIMEOUT + 5):
                raise TimeoutError("registry writer was not released")

    async with running_task(asyncio.to_thread(writer)) as holder:
        try:
            await wait_for(lambda: entered.is_set() or holder.done())
            if holder.done():
                await holder
            assert entered.is_set()
            async with running_task(
                engine.event_bus.publish((SessionRestore(session_id="target")), raise_handler_errors=True)
            ) as restore:
                await wait_for(restore.done, timeout=ENGINE_TURN_TIMEOUT)
                await restore
                assert engine.session_id == "target" and engine.session.workspace_id == workspace.id
                assert not release.is_set() and not holder.done()
                assert registry.snapshot().last_used_at == before
        finally:
            release.set()
        await holder
