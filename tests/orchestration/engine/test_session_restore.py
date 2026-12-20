# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Session restore and new-session transitions: sidecars, profile resolution, transition fences, and the failed-startup reset."""

from __future__ import annotations

import asyncio
import os
import re
import threading
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, create_autospec

import pytest

from chrys.foundation.config.settings import (
    Settings,
)
from chrys.foundation.config.settings_store import LoadedSettings
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import (
    Error,
    SessionNew,
    SessionRestore,
    SessionRestored,
    SettingsReload,
    Warning,
)
from chrys.foundation.i18n import DisplayPath
from chrys.foundation.models.session_surface import SessionSurface
from chrys.foundation.models.workspace import Workspace
from chrys.foundation.util.lock import FileLock
from chrys.foundation.util.session_ids import session_short_id
from chrys.orchestration.engine.assembly import assemble_agent_engine
from chrys.service.approval.policy import ApprovalMode
from chrys.service.mutations import workspace_changes
from chrys.service.state.locks import ActiveSessionGuard
from chrys.service.state.store import SESSION_RECOVERY_FILE_NAME, ChatRestoreKindError, JsonFileStateStore
from tests.orchestration.engine._recovery_helpers import (
    _profile,
    _registry,
    _seed_recovery_sidecar,
    _seed_restorable_session,
    stub_engine_lifecycle,
    stub_engine_shutdown,
)
from tests.support.components import plan_workspace
from tests.support.event_capture import assert_display_message, capture_event_sequence, collect_events
from tests.support.symlinks import symlink_or_skip
from tests.support.workspace_engine import stub_workspace_start
from tests.support.workspace_engine import workspace_case as workspace_case


async def test_restore_clears_the_session_after_in_place_teardown_fails(workspace_case, tmp_path, monkeypatch):
    from tests.support.rollback_spec import ask

    engine = await workspace_case(tmp_path)
    await ask(engine, "keep this conversation")
    sid = engine.session_id
    assert sid is not None
    close = engine.lifecycle.close_session_in_place

    async def close_then_fail(**kwargs):
        await close(**kwargs)
        raise RuntimeError("in-place teardown failed")

    monkeypatch.setattr(engine.lifecycle, "close_session_in_place", close_then_fail)
    async with capture_event_sequence(engine.event_bus, Error, SessionRestored) as events:
        await engine.event_bus.publish(transition_command := SessionRestore(session_id=sid))

    assert events == []
    assert transition_command.result is not None
    error = transition_command.result.error
    assert isinstance(error, Error)
    assert (error.code, error.session_id) == ("session_restore_failed", sid)
    assert engine.current.loaded is None
    assert engine.session_id is None
    assert not engine.session.guard.owns(sid)
    saved = await workspace_case.store.load_session(sid)
    assert saved is not None
    assert [message.text for message in saved["messages"] if message.role == "user"] == ["keep this conversation"]


async def test_restore_reports_busy_when_linked_recovery_is_claimed_after_lookup(tmp_path: Path) -> None:
    source = JsonFileStateStore(tmp_path / "source")
    store = JsonFileStateStore(tmp_path / "sessions")
    session_id = "abcdef123456"
    source.save_recovery_session(session_id, {})
    path = store.session_dir(session_id) / SESSION_RECOVERY_FILE_NAME
    path.parent.mkdir()
    symlink_or_skip(path, source.session_dir(session_id) / path.name)
    assert await store.resolve_startup_session(session_id, require_inactive=True) is not None

    errors: list[Error] = []
    bus = EventBus()
    await bus.subscribe(Error, lambda event: collect_events(errors, event))
    engine = assemble_agent_engine(bus, settings=Settings(), state_store=store)
    try:
        with FileLock(source.active_lock_path(session_id), timeout=0):
            await engine.on_session_restore(transition_command := SessionRestore(session_id=session_id))
            assert transition_command.result is not None
            assert errors == []
            assert [
                (e.code, e.session_id)
                for e in (
                    [transition_command.result.error] if isinstance(transition_command.result.error, Error) else []
                )
            ] == [("session_in_use", session_id)]
            assert engine.session.session_id is None
            with FileLock(store.active_lock_path(session_id), timeout=0):
                assert path.is_symlink()
    finally:
        await engine.shutdown()


async def test_restore_loads_winning_recovery_sidecar_after_acquiring_lock(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    profile = _profile()
    store = JsonFileStateStore(tmp_path)
    await _seed_restorable_session(store, text="primary", agent_profile=profile.name)
    await _seed_recovery_sidecar(store, agent_profile=profile.name)
    events: list[SessionRestored] = []
    bus = EventBus()
    await bus.subscribe(SessionRestored, lambda event: collect_events(events, event))
    engine = assemble_agent_engine(bus, settings=Settings(), state_store=store, agent_registry=_registry(profile))

    stub_engine_lifecycle(monkeypatch, engine)

    try:
        await engine.on_session_restore(SessionRestore(session_id="restore_me"))
    finally:
        engine.session.guard.release()

    assert engine.session.turn_number == 9
    assert engine.recovered_from_sidecar is True
    assert len(events) == 1
    assert events[0].recovered_from_sidecar is True


async def test_tui_replays_the_accepted_linked_recovery_when_source_opens(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    profile = _profile()
    source = JsonFileStateStore(tmp_path / "source")
    store = JsonFileStateStore(tmp_path / "sessions")
    await _seed_recovery_sidecar(source, agent_profile=profile.name)
    sid = "restore_me"
    path = store.session_dir(sid) / SESSION_RECOVERY_FILE_NAME
    path.parent.mkdir()
    symlink_or_skip(path, source.session_dir(sid) / path.name)
    bus = EventBus()
    events: list[SessionRestored] = []
    await bus.subscribe(SessionRestored, lambda event: collect_events(events, event))
    engine = assemble_agent_engine(
        bus, settings=Settings(), state_store=store, agent_registry=_registry(profile), surface=SessionSurface.TUI
    )
    stub_engine_lifecycle(monkeypatch, engine)
    try:
        await engine.on_session_restore(SessionRestore(session_id=sid))
        with FileLock(source.active_lock_path(sid), timeout=0):
            assert await store.load_session_for_replay(sid, prefer_recovery=True) is None
            [restored] = events
            assert restored.replay is not None
            assert restored.replay.transcript.messages[0]["contents"][0]["text"] == "recovery"
    finally:
        engine.session.guard.release()


async def test_cancelled_restore_releases_the_lock_returned_after_cancellation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = JsonFileStateStore(tmp_path)
    session_id = "restore_me"
    engine = assemble_agent_engine(EventBus(), settings=Settings(), state_store=store)
    acquired = asyncio.Event()
    proceed = threading.Event()
    loop = asyncio.get_running_loop()
    acquire = engine.session.guard.acquire_for_restore

    def delayed_acquire(session_id: str, *, timeout: float) -> FileLock:
        lock = acquire(session_id, timeout=timeout)
        assert lock is not None
        loop.call_soon_threadsafe(acquired.set)
        if not proceed.wait(5):
            lock.release()
            raise TimeoutError("Test did not release the lock worker")
        return lock

    monkeypatch.setattr(engine.session.guard, "acquire_for_restore", delayed_acquire)
    restore = asyncio.create_task(engine.on_session_restore(SessionRestore(session_id=session_id)))
    try:
        async with asyncio.timeout(5):
            await acquired.wait()
            restore.cancel()
            await asyncio.sleep(0)
            restore.cancel()
            await asyncio.sleep(0)
            assert not restore.done()
    finally:
        proceed.set()
        try:
            with pytest.raises(asyncio.CancelledError):
                await restore
            async with asyncio.timeout(5):
                permit = await engine.permits.prepare_session_transition("test_after_cancel")
            assert permit is not None
            engine.permits.finish_session_transition(permit)
        finally:
            await engine.shutdown()

    with FileLock(store.active_lock_path(session_id), timeout=0):
        assert not engine.session.guard.owns(session_id)


def test_runner_shutdown_releases_the_lock_returned_after_task_cancellation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = JsonFileStateStore(tmp_path)
    guard = ActiveSessionGuard(store)
    acquire = guard.acquire_for_restore
    session_id = "restore_me"
    proceed = threading.Event()

    async def start_acquiring() -> None:
        loop = asyncio.get_running_loop()
        acquired = asyncio.Event()
        notifier_started = asyncio.Event()

        def delayed_acquire(session_id: str, *, timeout: float) -> FileLock:
            lock = acquire(session_id, timeout=timeout)
            assert lock is not None
            loop.call_soon_threadsafe(acquired.set)
            if not proceed.wait(5):
                lock.release()
                raise TimeoutError("Test did not observe Runner shutdown")
            return lock

        async def signal_shutdown() -> None:
            notifier_started.set()
            try:
                await asyncio.Future()
            finally:
                proceed.set()

        monkeypatch.setattr(guard, "acquire_for_restore", delayed_acquire)
        notifier = asyncio.create_task(signal_shutdown())
        pending = asyncio.create_task(guard.acquire_for_restore_async(session_id, timeout=0))
        async with asyncio.timeout(5):
            await notifier_started.wait()
            await acquired.wait()
        assert not notifier.done() and not pending.done()

    asyncio.run(start_acquiring())
    with FileLock(store.active_lock_path(session_id), timeout=0):
        assert not guard.owns(session_id)


async def test_new_session_cannot_release_current_lock_during_restore_repair(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    profile = _profile()
    store = JsonFileStateStore(tmp_path)
    session_id = "restore_me"
    await _seed_restorable_session(store, text="backup", agent_profile=profile.name)
    primary = store.session_dir(session_id) / "session.json"
    primary.unlink()
    engine = assemble_agent_engine(
        EventBus(), settings=Settings(), state_store=store, agent_registry=_registry(profile)
    )
    engine.session.session_id = session_id
    engine.session.agent_profile = profile
    engine.session.guard.install(session_id, engine.session.guard.acquire_for_restore(session_id, timeout=0))
    repairing = asyncio.Event()
    proceed = threading.Event()
    loop = asyncio.get_running_loop()
    load = store._load_chat_for_restore_sync

    def delayed_load(session_id: str, *, prefer_recovery: bool, ignore_recovery: bool, repair: bool = True):
        loop.call_soon_threadsafe(repairing.set)
        assert proceed.wait(5)
        return load(session_id, prefer_recovery=prefer_recovery, ignore_recovery=ignore_recovery, repair=repair)

    monkeypatch.setattr(store, "_load_chat_for_restore_sync", delayed_load)
    restore = asyncio.create_task(engine.on_session_restore(SessionRestore(session_id=session_id)))
    new_session: asyncio.Task[None] | None = None
    try:
        async with asyncio.timeout(5):
            await repairing.wait()
            new_session = asyncio.create_task(engine.lifecycle.on_new_session(SessionNew()))
            await asyncio.sleep(0)
            assert not new_session.done()
            assert engine.session.guard.owns(session_id)
            with pytest.raises(TimeoutError), FileLock(store.active_lock_path(session_id), timeout=0):
                pass
            proceed.set()
            await asyncio.gather(restore, new_session)
            with FileLock(store.active_lock_path(session_id), timeout=0):
                assert engine.session.session_id != session_id
                assert primary.is_file()
    finally:
        proceed.set()
        tasks = [restore] if new_session is None else [restore, new_session]
        await asyncio.gather(*tasks, return_exceptions=True)
        await engine.shutdown()


@pytest.mark.parametrize("repair_fails", [False, True])
async def test_cancelled_restore_keeps_active_lock_until_checkpoint_repair_finishes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, repair_fails: bool
) -> None:
    store = JsonFileStateStore(tmp_path)
    await _seed_restorable_session(store)
    primary = store.session_dir("restore_me") / "session.json"
    primary.unlink()
    engine = assemble_agent_engine(EventBus(), settings=Settings(), state_store=store)
    entered = asyncio.Event()
    proceed = threading.Event()
    loop = asyncio.get_running_loop()
    load = store._load_chat_for_restore_sync

    def delayed_load(session_id: str, *, prefer_recovery: bool, ignore_recovery: bool, repair: bool = True):
        loop.call_soon_threadsafe(entered.set)
        assert proceed.wait(5)
        if repair_fails:
            raise ChatRestoreKindError("Open this session in Workflow mode.")
        return load(session_id, prefer_recovery=prefer_recovery, ignore_recovery=ignore_recovery, repair=repair)

    monkeypatch.setattr(store, "_load_chat_for_restore_sync", delayed_load)
    restore = asyncio.create_task(engine.on_session_restore(SessionRestore(session_id="restore_me")))
    try:
        async with asyncio.timeout(5):
            await entered.wait()
            restore.cancel()
            await asyncio.sleep(0)
            assert not restore.done()
            with pytest.raises(TimeoutError), FileLock(store.active_lock_path("restore_me"), timeout=0):
                pass
    finally:
        proceed.set()
        try:
            with pytest.raises(asyncio.CancelledError):
                await restore
        finally:
            await engine.shutdown()

    with FileLock(store.active_lock_path("restore_me"), timeout=0):
        assert primary.is_file() is not repair_fails


async def test_restore_snapshots_settings_inside_the_transition_fence(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A settings reload racing the restore must not be silently clobbered:
    the restore takes the transition boundary (shared with the rebuild gate)
    before it snapshots and derives, so a concurrent reload either lands
    before the snapshot or waits and is *audibly denied* — never committed
    and then overwritten by a staged load routed against a stale copy."""
    profile = _profile()
    store = JsonFileStateStore(tmp_path)
    await _seed_restorable_session(store, agent_profile=profile.name)
    original_settings = Settings()
    restore_settings = Settings(default_approval_mode="manual")
    replacement_settings = Settings(default_approval_mode="auto")
    errors: list[Error] = []
    bus = EventBus()
    await bus.subscribe(Error, lambda event: collect_events(errors, event))
    engine = assemble_agent_engine(
        bus, settings=original_settings, state_store=store, agent_registry=_registry(profile)
    )
    engine.session.agent_profile = profile

    loop = asyncio.get_running_loop()
    release_restore_load = threading.Event()
    restore_load_entered = asyncio.Event()

    def hanging_restore_load(**kwargs: Any) -> LoadedSettings:
        loop.call_soon_threadsafe(restore_load_entered.set)
        release_restore_load.wait(5)
        return LoadedSettings(settings=restore_settings, provenance={})

    async def fake_shutdown(*, keep_side_answers: bool = False) -> None:
        pass

    def fake_start(*, staged_loaded, session, **_):
        if staged_loaded is not None:
            engine.settings_handle.install_prepared(engine.settings_handle.prepare(staged_loaded, session=session))

    monkeypatch.setattr("chrys.orchestration.engine.session_lifecycle.load_settings", hanging_restore_load)
    monkeypatch.setattr(
        "chrys.orchestration.engine.state.controls.load_settings",
        lambda **kwargs: LoadedSettings(settings=replacement_settings, provenance={}),
    )
    stub_workspace_start(monkeypatch, engine, fake_start, close=fake_shutdown)

    try:
        restore = asyncio.create_task(
            engine.on_session_restore(transition_command := SessionRestore(session_id="restore_me"))
        )
        await restore_load_entered.wait()
        reload = asyncio.create_task(engine._on_settings_reload(SettingsReload()))
        for _ in range(5):
            await asyncio.sleep(0)
        # The reload is parked at the shared gate: nothing it does may land
        # between the restore's snapshot and the restore's install.
        assert engine.settings is original_settings
        release_restore_load.set()
        await asyncio.gather(restore, reload)
    finally:
        release_restore_load.set()
        engine.session.guard.release()

    # The restore's derivation is in force, the parked reload's never was —
    # its token predates the transition, so it was denied out loud instead of
    # committing first and being silently overwritten.
    assert engine.settings is restore_settings
    assert transition_command.result is not None
    assert transition_command.result.error is None
    assert [(error.code, error.session_id) for error in errors] == [("runtime_mutation_session_changed", None)]


async def test_failed_restore_load_leaves_the_old_session_generation_intact(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The transition fence is *prepared* before the load but *committed* only
    after it succeeds: the generation bump and the turn-state invalidation
    (pending retries, injection) live in that one commit, so a load failure
    must release the fence with the generation unchanged — and a reload that
    was parked behind the failed restore proceeds instead of being denied."""
    profile = _profile()
    store = JsonFileStateStore(tmp_path)
    await _seed_restorable_session(store, agent_profile=profile.name)
    original_settings = Settings()
    replacement_settings = Settings(default_approval_mode="auto")
    errors: list[Error] = []
    bus = EventBus()
    await bus.subscribe(Error, lambda event: collect_events(errors, event))
    engine = assemble_agent_engine(
        bus, settings=original_settings, state_store=store, agent_registry=_registry(profile)
    )
    generation_before = engine.permits.session_generation

    loop = asyncio.get_running_loop()
    release_restore_load = threading.Event()
    restore_load_entered = asyncio.Event()

    def failing_restore_load(**kwargs: Any) -> LoadedSettings:
        loop.call_soon_threadsafe(restore_load_entered.set)
        release_restore_load.wait(5)
        raise RuntimeError("unreadable config")

    monkeypatch.setattr("chrys.orchestration.engine.session_lifecycle.load_settings", failing_restore_load)
    monkeypatch.setattr(
        "chrys.orchestration.engine.state.controls.load_settings",
        lambda **kwargs: LoadedSettings(settings=replacement_settings, provenance={}),
    )

    try:
        restore = asyncio.create_task(
            engine.on_session_restore(transition_command := SessionRestore(session_id="restore_me"))
        )
        await restore_load_entered.wait()
        reload = asyncio.create_task(engine._on_settings_reload(SettingsReload()))
        for _ in range(5):
            await asyncio.sleep(0)
        assert engine.settings is original_settings
        release_restore_load.set()
        results = await asyncio.gather(restore, reload, return_exceptions=True)
    finally:
        release_restore_load.set()
        engine.session.guard.release()

    # The load failure aborted the restore out loud with the old session intact.
    assert results[0] is None
    assert transition_command.result.error.message == "unreadable config"
    assert results[1] is None
    assert engine.permits.session_generation == generation_before
    # The parked reload went through: an uncommitted fence leaves its token
    # valid, so nothing denied it and its derivation is now in force.
    assert engine.settings is replacement_settings
    # The failure is a bus event, not just a raised exception: interactive
    # callers publish with swallow-and-log delivery, and the Error is what
    # clears their restore loading state.
    assert transition_command.result is not None
    assert errors == []
    assert [
        error.code
        for error in ([transition_command.result.error] if isinstance(transition_command.result.error, Error) else [])
    ] == ["session_restore_failed"]
    assert transition_command.result is not None
    assert errors == []
    assert ([transition_command.result.error] if isinstance(transition_command.result.error, Error) else [])[
        0
    ].session_id == "restore_me"


@pytest.mark.parametrize("raise_handler_errors", [False, True])
async def test_restore_hydration_failure_publishes_error_after_releasing_transition(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, raise_handler_errors: bool, *, engine_services
) -> None:
    """The interactive bus swallows handler errors; hydration must still terminate its loading UI."""
    profile = _profile()
    store = JsonFileStateStore(tmp_path)
    await _seed_restorable_session(store, agent_profile=profile.name, primary_cwd=str(tmp_path))
    bus = EventBus()
    engine = assemble_agent_engine(bus, settings=Settings(), state_store=store, agent_registry=_registry(profile))
    stub_engine_lifecycle(monkeypatch, engine)
    errors: list[Error] = []
    restored: list[SessionRestored] = []

    async def on_error(event: Error) -> None:
        assert not engine.permits.current_task_owns_session_transition_permit()
        errors.append(event)

    await bus.subscribe(Error, on_error)
    await bus.subscribe(SessionRestored, lambda event: collect_events(restored, event))
    await bus.subscribe(SessionRestore, engine.on_session_restore)
    failure = ValueError("path is on a different mount")
    tracker = engine_services(engine).workspace_change_tracker
    monkeypatch.setattr(
        tracker,
        "restore",
        create_autospec(tracker.restore, side_effect=failure),
    )
    try:
        if raise_handler_errors:
            await bus.publish(
                (transition_command := SessionRestore(session_id="restore_me")), raise_handler_errors=True
            )
            assert transition_command.result is not None
            assert transition_command.result.error is not None
            assert re.search("different mount", transition_command.result.error.message)
        else:
            await bus.publish(transition_command := SessionRestore(session_id="restore_me"))
    finally:
        engine.session.guard.release()

    assert restored == []
    assert errors == []
    assert not engine.permits.current_task_owns_session_transition_permit()
    assert [(error.code, error.session_id, error.message) for error in [transition_command.result.error]] == [
        ("session_restore_failed", "restore_me", str(failure))
    ]


async def test_failed_startup_restore_reset_releases_target_without_saving(tmp_path: Path) -> None:
    store = JsonFileStateStore(tmp_path)
    await _seed_restorable_session(store, text="saved target", agent_profile="Code")
    session_file = store.session_dir("restore_me") / "session.json"
    original_payload = session_file.read_bytes()
    target_cwd = tmp_path / "restored-workspace"
    target_cwd.mkdir()

    engine = assemble_agent_engine(EventBus(), settings=Settings(), state_store=store)
    engine.session.session_id = "restore_me"
    engine.session.install_workspace(plan_workspace(Workspace.from_cwd(str(target_cwd))))
    target_lock = engine.session.guard.acquire_for_restore("restore_me")
    engine.session.guard.install("restore_me", target_lock)

    await engine.reset_after_failed_startup_restore()

    assert engine.session.session_id is None
    assert engine.session.workspace is None
    assert engine.current.loaded is None
    assert engine.session.mutation_tracker is None
    assert engine.session.suppress_save is False
    assert not engine.session.guard.owns("restore_me")
    assert session_file.read_bytes() == original_payload


async def test_failed_startup_restore_reset_restores_save_flag_when_cleanup_raises(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = assemble_agent_engine(EventBus(), settings=Settings(), state_store=JsonFileStateStore(tmp_path))

    def fail_cleanup() -> None:
        raise RuntimeError("cleanup failed")

    stub_engine_shutdown(monkeypatch, engine)
    monkeypatch.setattr(engine.lifecycle, "reset_turn_runtime_after_session_shutdown", fail_cleanup)

    with pytest.raises(RuntimeError, match="cleanup failed"):
        await engine.reset_after_failed_startup_restore()

    assert engine.session.suppress_save is False


async def test_failed_startup_restore_reset_rederives_settings_for_the_fallback_root(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Fallback startup runs in the process cwd, so whatever the failed target
    left installed describes the wrong workdir trust domain."""
    replacement_settings = Settings(default_approval_mode="auto")
    engine = assemble_agent_engine(EventBus(), settings=Settings(), state_store=JsonFileStateStore(tmp_path))
    load_kwargs: dict[str, Any] = {}

    def fake_load(**kwargs: Any) -> LoadedSettings:
        load_kwargs.update(kwargs)
        return LoadedSettings(settings=replacement_settings, provenance={})

    monkeypatch.setattr("chrys.orchestration.engine.session_lifecycle.load_settings", fake_load)
    stub_engine_shutdown(monkeypatch, engine)

    await engine.reset_after_failed_startup_restore()

    assert load_kwargs["workdir"] == Path(os.getcwd())
    assert engine.settings is replacement_settings


async def test_failed_startup_restore_rederivation_failure_keeps_the_installed_settings(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Best-effort: the reset must never mask the original failure, and the
    live settings remain a usable baseline without the re-derivation."""
    engine = assemble_agent_engine(EventBus(), settings=Settings(), state_store=JsonFileStateStore(tmp_path))
    installed = engine.loaded_settings

    def fail_load(**_kwargs: Any) -> LoadedSettings:
        raise OSError("config unreadable")

    monkeypatch.setattr("chrys.orchestration.engine.session_lifecycle.load_settings", fail_load)
    stub_engine_shutdown(monkeypatch, engine)

    await engine.reset_after_failed_startup_restore()

    assert engine.loaded_settings is installed


async def test_ignore_recovery_restore_discards_recovery_sidecar(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Rollback-style restores must not consume a live/stale checkpoint sidecar."""
    profile = _profile()
    store = JsonFileStateStore(tmp_path)
    await _seed_restorable_session(store, text="primary", agent_profile=profile.name)
    await _seed_recovery_sidecar(store, agent_profile=profile.name)

    engine = assemble_agent_engine(
        EventBus(), settings=Settings(), state_store=store, agent_registry=_registry(profile)
    )
    active_lock = engine.session.guard.acquire_for_restore("restore_me")
    engine.session.guard.install("restore_me", active_lock)

    stub_engine_lifecycle(monkeypatch, engine)

    try:
        await engine.on_session_restore(SessionRestore(session_id="restore_me", ignore_recovery=True))
    finally:
        engine.session.guard.release()

    assert engine.session.turn_number == 1
    assert not (store.session_dir("restore_me") / SESSION_RECOVERY_FILE_NAME).exists()


async def test_ignore_recovery_restore_removes_recovery_only_session_dir(tmp_path: Path) -> None:
    bus = EventBus()
    errors: list[Error] = []
    await bus.subscribe(Error, lambda event: collect_events(errors, event))
    store = JsonFileStateStore(tmp_path)
    await _seed_recovery_sidecar(store, agent_profile="Code")
    session_dir = store.session_dir("restore_me")
    assert session_dir.is_dir()

    engine = assemble_agent_engine(bus, settings=Settings(), state_store=store)
    await engine.on_session_restore(transition_command := SessionRestore(session_id="restore_me", ignore_recovery=True))

    assert transition_command.result is not None
    assert errors == []
    assert [
        event.code
        for event in ([transition_command.result.error] if isinstance(transition_command.result.error, Error) else [])
    ] == ["session_not_found"]
    assert not session_dir.exists()


async def test_ignore_recovery_restore_keeps_current_recovery_only_session_dir(tmp_path: Path) -> None:
    bus = EventBus()
    errors: list[Error] = []
    await bus.subscribe(Error, lambda event: collect_events(errors, event))
    store = JsonFileStateStore(tmp_path)
    await _seed_recovery_sidecar(store, agent_profile="Code")
    session_dir = store.session_dir("restore_me")

    engine = assemble_agent_engine(bus, settings=Settings(), state_store=store)
    active_lock = engine.session.guard.acquire_for_restore("restore_me")
    engine.session.guard.install("restore_me", active_lock)
    try:
        await engine.on_session_restore(
            transition_command := SessionRestore(session_id="restore_me", ignore_recovery=True)
        )
    finally:
        engine.session.guard.release()

    assert transition_command.result is not None
    assert errors == []
    assert [
        event.code
        for event in ([transition_command.result.error] if isinstance(transition_command.result.error, Error) else [])
    ] == ["session_not_found"]
    assert not (session_dir / SESSION_RECOVERY_FILE_NAME).exists()
    assert session_dir.exists()


async def test_current_recovered_session_restore_keeps_recovery_sidecar(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    profile = _profile()
    store = JsonFileStateStore(tmp_path)
    await _seed_restorable_session(store, text="primary", agent_profile=profile.name)
    await _seed_recovery_sidecar(store, agent_profile=profile.name)

    engine = assemble_agent_engine(
        EventBus(), settings=Settings(), state_store=store, agent_registry=_registry(profile)
    )
    active_lock = engine.session.guard.acquire_for_restore("restore_me")
    engine.session.guard.install("restore_me", active_lock)
    engine.session.recovered_from_sidecar = True

    stub_engine_lifecycle(monkeypatch, engine)

    try:
        await engine.on_session_restore(SessionRestore(session_id="restore_me"))
    finally:
        engine.session.guard.release()

    assert engine.session.turn_number == 9
    assert engine.recovered_from_sidecar is True
    assert (store.session_dir("restore_me") / SESSION_RECOVERY_FILE_NAME).exists()


async def test_session_restore_keeps_admission_closed_through_restored_event(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    profile = _profile()
    store = JsonFileStateStore(tmp_path)
    await _seed_restorable_session(store, text="primary", agent_profile=profile.name)
    bus = EventBus()
    engine = assemble_agent_engine(bus, settings=Settings(), state_store=store, agent_registry=_registry(profile))
    restored_event_closed_states: list[bool] = []
    start_closed_states: list[bool] = []
    shutdown_closed_states: list[bool] = []
    await bus.subscribe(
        SessionRestored,
        lambda _event: collect_events(
            restored_event_closed_states, engine.turns.turn_state.lease.prompt_admission_closed
        ),
    )

    async def fake_shutdown(*, keep_side_answers: bool = False) -> None:
        shutdown_closed_states.append(engine.turns.turn_state.lease.prompt_admission_closed)

    def fake_start(**_):
        start_closed_states.append(engine.turns.turn_state.lease.prompt_admission_closed)

    stub_workspace_start(monkeypatch, engine, fake_start, close=fake_shutdown)

    try:
        await engine.on_session_restore(SessionRestore(session_id="restore_me"))
    finally:
        engine.session.guard.release()

    assert shutdown_closed_states == [True]
    assert start_closed_states == [True]
    assert restored_event_closed_states == [True]
    assert engine.turns.turn_state.lease.prompt_admission_closed is False


async def test_new_session_keeps_admission_closed_through_restart(monkeypatch: pytest.MonkeyPatch) -> None:
    profile = _profile()
    engine = assemble_agent_engine(EventBus(), settings=Settings())
    engine.session.agent_profile = profile
    states: list[tuple[str, bool]] = []

    async def fake_shutdown(*, keep_side_answers: bool = False) -> None:
        states.append(("shutdown", engine.turns.turn_state.lease.prompt_admission_closed))

    def fake_start(**_):
        states.append(("start", engine.turns.turn_state.lease.prompt_admission_closed))

    stub_workspace_start(monkeypatch, engine, fake_start, close=fake_shutdown)

    await engine._on_new_session(SessionNew())

    assert states == [("shutdown", True), ("start", True)]
    assert engine.session_generation == 1
    assert engine.turns.turn_state.lease.prompt_admission_closed is False


async def test_new_session_uses_profile_after_transition_permit(monkeypatch: pytest.MonkeyPatch) -> None:
    old_profile = _profile("Code")
    new_profile = _profile("Explore")
    engine = assemble_agent_engine(EventBus(), settings=Settings())
    engine.session.agent_profile = old_profile

    prepare = engine.permits.prepare_session_transition

    async def choose_profile_after_prepare(operation: str) -> str | None:
        assert operation == "new_session"
        owner = await prepare(operation)
        engine.session.agent_profile = new_profile
        return owner

    monkeypatch.setattr(engine.permits, "prepare_session_transition", choose_profile_after_prepare)
    stubbed = stub_engine_lifecycle(monkeypatch, engine)

    await engine._on_new_session(SessionNew())

    assert stubbed.start_calls == [(new_profile, "new_session")]


async def test_new_session_keeps_the_approval_mode_chosen_this_launch(monkeypatch: pytest.MonkeyPatch) -> None:
    profile = _profile()
    engine = assemble_agent_engine(EventBus(), settings=Settings(default_approval_mode="auto"))
    engine.session.agent_profile = profile
    engine.session.approval_mode = ApprovalMode.BYPASS
    stubbed = stub_engine_lifecycle(monkeypatch, engine)

    await engine._on_new_session(SessionNew())

    assert stubbed.start_calls == [(profile, "new_session")]
    assert engine.session.approval_mode is ApprovalMode.BYPASS


async def test_prepared_startup_profile_is_blank_session_restore_fallback(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fallback_profile = _profile("Code")
    store = JsonFileStateStore(tmp_path)
    await _seed_restorable_session(store, text="primary", agent_profile="")
    engine = assemble_agent_engine(EventBus(), settings=Settings(), state_store=store, agent_registry=_registry())
    await engine.prepare(fallback_profile)

    async def fake_begin_session_transition(operation: str) -> str:
        assert operation == "restore"
        return "session:restore:test"

    monkeypatch.setattr(engine.permits, "begin_session_transition", fake_begin_session_transition)
    monkeypatch.setattr(engine.permits, "finish_session_transition", lambda _owner: None)
    stubbed = stub_engine_lifecycle(monkeypatch, engine)

    try:
        await engine.on_session_restore(SessionRestore(session_id="restore_me"))
    finally:
        engine.session.guard.release()

    assert stubbed.start_calls == [(fallback_profile, "restore")]


async def test_session_restore_live_profile_fallback_is_sampled_after_transition(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    old_profile = _profile("Code")
    new_profile = _profile("Explore")
    store = JsonFileStateStore(tmp_path)
    await _seed_restorable_session(store, text="primary", agent_profile="")
    engine = assemble_agent_engine(EventBus(), settings=Settings(), state_store=store, agent_registry=_registry())
    engine.session.agent_profile = old_profile

    prepare_transition = engine.permits.prepare_session_transition

    async def fake_prepare_session_transition(operation: str) -> str:
        # The boundary acquisition is the exclusion point: a profile switch
        # landing just before it must be what the fallback then samples.
        assert operation == "restore"
        owner = await prepare_transition(operation)
        engine.session.agent_profile = new_profile
        return owner

    monkeypatch.setattr(engine.permits, "prepare_session_transition", fake_prepare_session_transition)
    stubbed = stub_engine_lifecycle(monkeypatch, engine)

    try:
        await engine.on_session_restore(SessionRestore(session_id="restore_me"))
    finally:
        engine.session.guard.release()

    assert stubbed.start_calls == [(new_profile, "restore")]


@pytest.mark.parametrize("mode", ["cold", "rollback", "explicit"])
async def test_saved_native_agent_name_can_look_like_a_plugin_id(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mode: str
) -> None:
    from chrys.service.mutations.snapshot_files import SnapshotAgent

    profile = _profile("agent_0123456789abcdef01234567")
    profile.id = "native-reviewer"
    store = JsonFileStateStore(tmp_path)
    await _seed_restorable_session(store, agent_profile=profile.name, agent_profile_id=profile.id)
    engine = assemble_agent_engine(
        EventBus(), settings=Settings(), state_store=store, agent_registry=_registry(_profile(), profile)
    )
    engine.session.surface = SessionSurface.TUI
    stubbed = stub_engine_lifecycle(monkeypatch, engine)
    event = SessionRestore(session_id="restore_me", profile_name=profile.name if mode == "explicit" else "")
    try:
        if mode == "rollback":
            await engine.lifecycle.check_rollback_bindings(SnapshotAgent(profile.name, profile.id, ""))
            await engine.lifecycle.on_session_restore(event, for_rollback=True)
        else:
            await engine.on_session_restore(event)
    finally:
        engine.session.guard.release()

    if mode == "explicit":
        # An explicitly requested plugin ID must never fall back to a matching native name.
        assert not stubbed.start_calls
        assert event.result is not None and isinstance(event.result.error, Error)
        assert event.result.error.code == "requested_agent_profile_unresolved"
    else:
        assert stubbed.start_calls == [(profile, "restore")]


@pytest.mark.parametrize("mode", ["cold", "rollback"])
async def test_missing_native_agent_cannot_be_replaced_by_plugin_with_same_id(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mode: str
) -> None:
    from chrys.service.mutations.snapshot_files import SnapshotAgent
    from chrys.service.plugins import runtime
    from chrys.service.profiles.agents.schema import BoundAgentProfile

    plugin = BoundAgentProfile(name="acme/review-kit:agent/reviewer", id="agent_" + "a" * 24, binding="review")
    current = _profile("Code")
    agents = _registry(current)
    agents.managed[plugin.name] = plugin
    store = JsonFileStateStore(tmp_path)
    await _seed_restorable_session(store, agent_profile="Deleted", agent_profile_id=plugin.id)
    engine = assemble_agent_engine(EventBus(), settings=Settings(), state_store=store, agent_registry=agents)
    engine.session.surface = SessionSurface.TUI
    engine.session.agent_profile = current
    stubbed = stub_engine_lifecycle(monkeypatch, engine)
    event = SessionRestore(session_id="restore_me")
    try:
        if mode == "rollback":
            check = create_autospec(runtime.check_session_profiles)
            monkeypatch.setattr(runtime, "check_session_profiles", check)
            await engine.lifecycle.check_rollback_bindings(SnapshotAgent("Deleted", plugin.id, ""))
            assert check.call_args.args[1] is current
            await engine.lifecycle.on_session_restore(event, for_rollback=True)
        else:
            await engine.on_session_restore(event)
    finally:
        engine.session.guard.release()
    assert stubbed.start_calls == [(current, "restore")]


async def test_session_restore_resolves_saved_agent_by_id_after_rename(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    renamed_profile = _profile("Renamed")
    renamed_profile.id = "stable-agent-id"
    stale_name_collision = _profile("OldName")
    stale_name_collision.id = "different-agent-id"
    store = JsonFileStateStore(tmp_path)
    await _seed_restorable_session(store, agent_profile="OldName", agent_profile_id="stable-agent-id")
    engine = assemble_agent_engine(
        EventBus(),
        settings=Settings(),
        state_store=store,
        agent_registry=_registry(stale_name_collision, renamed_profile),
    )
    stubbed = stub_engine_lifecycle(monkeypatch, engine)

    try:
        await engine.on_session_restore(SessionRestore(session_id="restore_me"))
    finally:
        engine.session.guard.release()

    assert stubbed.start_calls == [(renamed_profile, "restore")]


async def test_session_restore_unresolved_explicit_agent_stops_instead_of_falling_back(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    current_profile = _profile("Current")
    first_available = _profile("First")
    store = JsonFileStateStore(tmp_path)
    await _seed_restorable_session(store, agent_profile="Saved")
    bus = EventBus()
    errors: list[Error] = []
    await bus.subscribe(Error, lambda event: collect_events(errors, event))
    engine = assemble_agent_engine(
        bus,
        settings=Settings(),
        state_store=store,
        agent_registry=_registry(first_available),
    )
    engine.session.agent_profile = current_profile
    start = AsyncMock()
    monkeypatch.setattr(engine.lifecycle, "start", start)

    await engine.on_session_restore(
        transition_command := SessionRestore(session_id="restore_me", profile_name="Missing")
    )

    start.assert_not_awaited()
    assert transition_command.result is not None
    assert errors == []
    resolution_errors = [
        event
        for event in ([transition_command.result.error] if isinstance(transition_command.result.error, Error) else [])
        if event.code == "requested_agent_profile_unresolved"
    ]
    assert len(resolution_errors) == 1
    assert_display_message(
        resolution_errors[0],
        "restore.requested_agent_profile_unresolved",
        {"profile": "Missing"},
    )
    assert not engine.session.guard.owns("restore_me")


async def test_session_restore_stale_agent_id_does_not_match_reused_name(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    current_profile = _profile("Current")
    replacement_profile = _profile("Legacy")
    replacement_profile.id = "new-profile-id"
    store = JsonFileStateStore(tmp_path)
    await _seed_restorable_session(
        store,
        agent_profile=replacement_profile.name,
        # Deliberately equals the replacement's name: an id-only lookup must
        # not reinterpret this stale identity as a generic name selector.
        agent_profile_id=replacement_profile.name,
    )
    bus = EventBus()
    warnings: list[Warning] = []
    await bus.subscribe(Warning, lambda event: collect_events(warnings, event))
    engine = assemble_agent_engine(
        bus,
        settings=Settings(),
        state_store=store,
        agent_registry=_registry(replacement_profile),
    )
    engine.session.agent_profile = current_profile
    stubbed = stub_engine_lifecycle(monkeypatch, engine)

    try:
        await engine.on_session_restore(transition_command := SessionRestore(session_id="restore_me"))
    finally:
        engine.session.guard.release()

    assert stubbed.start_calls == [(current_profile, "restore")]
    assert transition_command.result is not None
    assert transition_command.result.error is None
    assert [event.code for event in warnings] == ["saved_agent_profile_unresolved"]
    resolution_warnings = warnings
    assert len(resolution_warnings) == 1
    assert_display_message(
        resolution_warnings[0],
        "restore.agent_profile_unresolved_using_current",
        {"saved": "Legacy", "current": "Current"},
    )


async def test_session_restore_ambiguous_agent_id_uses_saved_name_without_current_agent(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    first_match = _profile("First")
    first_match.id = "shared-agent-id"
    saved_profile = _profile("Second")
    saved_profile.id = "shared-agent-id"
    store = JsonFileStateStore(tmp_path)
    await _seed_restorable_session(store, agent_profile=saved_profile.name, agent_profile_id=saved_profile.id)
    engine = assemble_agent_engine(
        EventBus(),
        settings=Settings(),
        state_store=store,
        agent_registry=_registry(first_match, saved_profile),
    )
    stubbed = stub_engine_lifecycle(monkeypatch, engine)

    try:
        await engine.on_session_restore(SessionRestore(session_id="restore_me"))
    finally:
        engine.session.guard.release()

    assert stubbed.start_calls == [(saved_profile, "restore")]


async def test_session_restore_unresolved_agent_id_without_current_agent_stops(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    replacement_profile = _profile("Legacy")
    replacement_profile.id = "new-profile-id"
    store = JsonFileStateStore(tmp_path)
    await _seed_restorable_session(store, agent_profile=replacement_profile.name, agent_profile_id="deleted-profile-id")
    bus = EventBus()
    errors: list[Error] = []
    await bus.subscribe(Error, lambda event: collect_events(errors, event))
    engine = assemble_agent_engine(
        bus,
        settings=Settings(),
        state_store=store,
        agent_registry=_registry(replacement_profile),
    )
    start = AsyncMock()
    monkeypatch.setattr(engine.lifecycle, "start", start)

    await engine.on_session_restore(transition_command := SessionRestore(session_id="restore_me"))

    start.assert_not_awaited()
    assert transition_command.result is not None
    assert errors == []
    resolution_errors = [
        event
        for event in ([transition_command.result.error] if isinstance(transition_command.result.error, Error) else [])
        if event.code == "saved_agent_profile_unresolved"
    ]
    assert len(resolution_errors) == 1
    assert_display_message(
        resolution_errors[0],
        "restore.agent_profile_unresolved",
        {"saved": "Legacy"},
    )
    assert not engine.session.guard.owns("restore_me")


async def test_session_restore_missing_saved_profile_keeps_current_agent(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    current_profile = _profile("Current")
    first_available = _profile("First")
    store = JsonFileStateStore(tmp_path)
    await _seed_restorable_session(store, agent_profile="Deleted")
    engine = assemble_agent_engine(
        EventBus(),
        settings=Settings(),
        state_store=store,
        agent_registry=_registry(first_available),
    )
    engine.session.agent_profile = current_profile
    stubbed = stub_engine_lifecycle(monkeypatch, engine)

    try:
        await engine.on_session_restore(SessionRestore(session_id="restore_me"))
    finally:
        engine.session.guard.release()

    assert stubbed.start_calls == [(current_profile, "restore")]


async def test_session_restore_missing_saved_profile_without_current_agent_uses_first_available(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    first_available = _profile("First")
    second_available = _profile("Second")
    store = JsonFileStateStore(tmp_path)
    await _seed_restorable_session(store, agent_profile="Deleted")
    engine = assemble_agent_engine(
        EventBus(),
        settings=Settings(),
        state_store=store,
        agent_registry=_registry(first_available, second_available),
    )
    stubbed = stub_engine_lifecycle(monkeypatch, engine)

    try:
        await engine.on_session_restore(SessionRestore(session_id="restore_me"))
    finally:
        engine.session.guard.release()

    assert stubbed.start_calls == [(first_available, "restore")]


async def test_session_restore_derives_settings_from_the_target_sessions_root(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The restore crosses into the target's workdir trust domain: its root —
    not the current session's — is what the staged load is derived from."""
    agent_profile = _profile("Code")
    target_cwd = tmp_path / "restored-workspace"
    target_cwd.mkdir()
    store = JsonFileStateStore(tmp_path / "sessions")
    await _seed_restorable_session(store, agent_profile=agent_profile.name, primary_cwd=str(target_cwd))
    replacement_settings = Settings(default_approval_mode="auto")
    engine = assemble_agent_engine(
        EventBus(), settings=Settings(), state_store=store, agent_registry=_registry(agent_profile)
    )
    load_kwargs: dict[str, Any] = {}

    def fake_load(**kwargs: Any) -> LoadedSettings:
        load_kwargs.update(kwargs)
        return LoadedSettings(settings=replacement_settings, provenance={})

    monkeypatch.setattr("chrys.orchestration.engine.session_lifecycle.load_settings", fake_load)
    stub_engine_lifecycle(monkeypatch, engine, expect_operation="restore")

    try:
        await engine.on_session_restore(SessionRestore(session_id="restore_me"))
    finally:
        engine.session.guard.release()

    assert load_kwargs["workdir"] == Path(str(target_cwd))
    assert engine.settings is replacement_settings


async def test_session_restore_hydrates_the_workspace_baseline_with_the_target_sessions_notice_setting(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The baseline restore runs before the build commits the staged settings:
    with the notice on in the live session but off for the restored target,
    it must read the target's value and skip the root probes."""
    agent_profile = _profile("Code")
    target_cwd = tmp_path / "restored-workspace"
    target_cwd.mkdir()
    store = JsonFileStateStore(tmp_path / "sessions")
    await _seed_restorable_session(store, agent_profile=agent_profile.name, primary_cwd=str(target_cwd))
    engine = assemble_agent_engine(
        EventBus(),
        settings=Settings(workspace_change_notice=True),
        state_store=store,
        agent_registry=_registry(agent_profile),
    )
    assert engine.settings.workspace_change_notice is True

    def fake_load(**_kwargs: Any) -> LoadedSettings:
        return LoadedSettings(settings=Settings(workspace_change_notice=False), provenance={})

    probed: list[Path] = []

    def _record(path: Path, *_args: Any, **_kwargs: Any) -> Path | None:
        probed.append(path)
        return None

    monkeypatch.setattr("chrys.orchestration.engine.session_lifecycle.load_settings", fake_load)
    stub_engine_lifecycle(monkeypatch, engine, expect_operation="restore")
    # Installed after construction: the live engine's own retarget legitimately probes.
    monkeypatch.setattr(workspace_changes, "resolve_git_root", _record)

    try:
        await engine.on_session_restore(SessionRestore(session_id="restore_me"))
    finally:
        engine.session.guard.release()

    assert engine.settings.workspace_change_notice is False
    assert probed == []


async def test_session_restore_aborts_before_teardown_when_the_settings_load_fails(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Loaded before anything is torn down: an unreadable config file must
    abort the restore with the current session intact."""
    agent_profile = _profile("Code")
    store = JsonFileStateStore(tmp_path / "sessions")
    await _seed_restorable_session(store, agent_profile=agent_profile.name)
    engine = assemble_agent_engine(
        EventBus(), settings=Settings(), state_store=store, agent_registry=_registry(agent_profile)
    )
    engine.session.session_id = "current-session"
    installed = engine.loaded_settings

    def fail_load(**_kwargs: Any) -> LoadedSettings:
        raise OSError("config unreadable")

    monkeypatch.setattr("chrys.orchestration.engine.session_lifecycle.load_settings", fail_load)
    shutdown_calls = stub_engine_shutdown(monkeypatch, engine)

    await engine.on_session_restore(transition_command := SessionRestore(session_id="restore_me"))
    assert transition_command.result is not None
    assert transition_command.result.error is not None
    assert re.search("config unreadable", transition_command.result.error.message)

    assert shutdown_calls == []
    assert engine.session.session_id == "current-session"
    assert engine.loaded_settings is installed


async def test_session_restore_refuses_a_session_whose_working_dir_is_gone(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Nothing is torn down or switched; the target's lock is free again for the next attempt."""
    profile = _profile()
    store = JsonFileStateStore(tmp_path / "sessions")
    gone = tmp_path / "gone"
    await _seed_restorable_session(store, agent_profile=profile.name, primary_cwd=str(gone))
    bus = EventBus()
    errors: list[Error] = []
    restored: list[SessionRestored] = []
    await bus.subscribe(Error, lambda event: collect_events(errors, event))
    await bus.subscribe(SessionRestored, lambda event: collect_events(restored, event))
    engine = assemble_agent_engine(bus, settings=Settings(), state_store=store, agent_registry=_registry(profile))
    engine.session.session_id = "current-session"
    start = AsyncMock()
    monkeypatch.setattr(engine.lifecycle, "start", start)
    shutdown_calls = stub_engine_shutdown(monkeypatch, engine)

    await engine.on_session_restore(transition_command := SessionRestore(session_id="restore_me"))

    assert transition_command.result is not None
    assert errors == []
    assert [
        (event.code, event.session_id)
        for event in ([transition_command.result.error] if isinstance(transition_command.result.error, Error) else [])
    ] == [("session_cwd_missing", "restore_me")]
    assert transition_command.result is not None
    assert errors == []
    assert ([transition_command.result.error] if isinstance(transition_command.result.error, Error) else [])[
        0
    ].message == f"Working directory of session {session_short_id('restore_me')} no longer exists: {gone}"
    assert transition_command.result is not None
    assert errors == []
    assert_display_message(
        ([transition_command.result.error] if isinstance(transition_command.result.error, Error) else [])[0],
        "restore.session_cwd_missing",
        {"path": DisplayPath(str(gone))},
    )
    assert restored == []
    start.assert_not_awaited()
    assert shutdown_calls == []
    assert engine.session.session_id == "current-session"
    assert not engine.session.guard.owns("restore_me")
    other = ActiveSessionGuard(store)
    try:
        assert await asyncio.to_thread(other.ensure, "restore_me")
    finally:
        other.release()


async def test_current_session_restore_keeps_a_missing_working_dir_as_a_warning(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Rolling back the session already open is not a switch: it proceeds and only warns."""
    profile = _profile()
    store = JsonFileStateStore(tmp_path / "sessions")
    gone = tmp_path / "gone"
    await _seed_restorable_session(store, agent_profile=profile.name, primary_cwd=str(gone))
    bus = EventBus()
    errors: list[Error] = []
    restored: list[SessionRestored] = []
    await bus.subscribe(Error, lambda event: collect_events(errors, event))
    await bus.subscribe(SessionRestored, lambda event: collect_events(restored, event))
    engine = assemble_agent_engine(bus, settings=Settings(), state_store=store, agent_registry=_registry(profile))
    active_lock = engine.session.guard.acquire_for_restore("restore_me")
    engine.session.guard.install("restore_me", active_lock)
    stubbed = stub_engine_lifecycle(monkeypatch, engine)

    try:
        await engine.on_session_restore(transition_command := SessionRestore(session_id="restore_me"))
    finally:
        engine.session.guard.release()

    assert transition_command.result is not None
    assert errors == []
    assert ([transition_command.result.error] if isinstance(transition_command.result.error, Error) else []) == []
    assert [(event.session_id, event.cwd_warning) for event in restored] == [
        ("restore_me", f"Working directory no longer exists: {gone}")
    ]
    assert len(stubbed.start_calls) == 1


async def test_session_restore_into_a_chosen_directory_passes_the_gate(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The frontend's recovery path: the user picked another directory for the session."""
    profile = _profile()
    store = JsonFileStateStore(tmp_path / "sessions")
    chosen = tmp_path / "chosen"
    chosen.mkdir()
    await _seed_restorable_session(store, agent_profile=profile.name, primary_cwd=str(tmp_path / "gone"))
    bus = EventBus()
    errors: list[Error] = []
    restored: list[SessionRestored] = []
    await bus.subscribe(Error, lambda event: collect_events(errors, event))
    await bus.subscribe(SessionRestored, lambda event: collect_events(restored, event))
    engine = assemble_agent_engine(bus, settings=Settings(), state_store=store, agent_registry=_registry(profile))
    stubbed = stub_engine_lifecycle(monkeypatch, engine)

    try:
        await engine.on_session_restore(
            transition_command := SessionRestore(session_id="restore_me", primary_cwd=str(chosen))
        )
    finally:
        engine.session.guard.release()

    assert transition_command.result is not None
    assert errors == []
    assert ([transition_command.result.error] if isinstance(transition_command.result.error, Error) else []) == []
    assert [(event.session_id, event.primary_cwd, event.cwd_warning) for event in restored] == [
        ("restore_me", str(chosen), "")
    ]
    assert engine.session.workspace is not None
    assert engine.session.workspace.primary_cwd == str(chosen)
    assert len(stubbed.start_calls) == 1
