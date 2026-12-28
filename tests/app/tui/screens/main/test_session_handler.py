# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for SessionHandler restore, resume, fork and file-edit snapshot loading."""

from __future__ import annotations

import asyncio
from collections.abc import Coroutine
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import create_autospec

import pytest
from textual.widgets import Static

from chrys.app.tui.screens.main.screen import MainScreen
from chrys.app.tui.screens.main.session_handlers import RestoreRequest
from chrys.app.tui.screens.main.state import MainScreenServices, MainScreenState, RunState
from chrys.app.tui.widgets.chat.messages import ErrorMessage, UserMessage
from chrys.app.tui.widgets.chat.panel import ChatPanel
from chrys.app.tui.widgets.chrome.input_bar import InputBar
from chrys.app.tui.widgets.sidebar.workspaces import WorkspacePanel
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import (
    Error,
    ProfileSwitched,
    SessionClear,
    SessionFork,
    SessionForked,
    SessionNew,
    SessionReady,
    SessionRestore,
    UserRollback,
)
from chrys.foundation.models.history_markers import HistoryMarkerKind
from chrys.foundation.models.session_surface import SessionSurface
from chrys.foundation.util.session_ids import session_short_id
from chrys.kernel import Message
from chrys.orchestration.engine.build import builder
from chrys.sdk import SessionHistory
from chrys.service.llm.clients import create_client
from chrys.service.mutations.file_snapshot import FileSnapshotRef, file_snapshot_inline_char_limit
from chrys.service.mutations.store import SnapshotStore
from chrys.service.mutations.tracker import MutationTracker
from chrys.service.mutations.types import MutationOp, MutationSource
from chrys.service.profiles.agents.registry import AgentProfileRegistry
from chrys.service.profiles.agents.schema import AgentProfile
from chrys.service.state.store import JsonFileStateStore
from chrys.service.workspaces.registry import RegistrySnapshot
from tests.support.event_capture import capture_event_sequence, capture_events
from tests.support.rollback_spec import SpecClient, answer, ask, start_engine
from tests.support.tui_app_harness import make_chrys_app
from tests.support.tui_helpers import (
    main_screen_state_at,
    make_session_handler,
    status_text,
    workspace_session_rows,
)
from tests.support.waiting import wait_for


async def test_same_name_replacement_refreshes_profile_without_a_chat_marker(tmp_path: Path) -> None:
    registry = AgentProfileRegistry()
    registry.register(AgentProfile(name="Alpha", id="0123456789ab", display_name="Review", description="Review code"))
    app = make_chrys_app(tmp_path / "state", agent_registry=registry)
    async with app.run_test(size=(120, 40)):
        screen = app.screen
        assert isinstance(screen, MainScreen)
        bus = screen._services.bus
        await bus.publish(SessionReady(agent_profile="Alpha", display_name="Review"), raise_handler_errors=True)
        screen._sessions.set_has_messages(True)
        chat = screen.query_one(ChatPanel)
        assert chat.profile_name == "Review"
        registry.register(
            AgentProfile(name="Alpha", id="0123456789ac", display_name="Develop", description="Write code")
        )
        await bus.publish(
            ProfileSwitched(
                from_profile="Alpha", to_profile="Alpha", from_display_name="Review", to_display_name="Develop"
            ),
            raise_handler_errors=True,
        )
        assert screen._state.runtime.profile == chat.profile_name == "Develop"
        tag = screen.query_one("#profile-tag", Static)
        assert tag.render().plain == "Develop"
        assert str(tag.tooltip) == "Develop\nWrite code"
        assert screen._state.profile_marker.seq == 0


@pytest.mark.parametrize("action", ["rollback", "resume", "new", "clear", "restore-workspace"])
async def test_failed_session_load_after_close_clears_the_transcript_and_shows_the_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_engine, action: str
) -> None:
    store = JsonFileStateStore(tmp_path / "state")
    engine = await start_engine(agent_engine, monkeypatch, tmp_path, store, SpecClient([answer("one"), answer("two")]))
    engine.session.surface = SessionSurface.TUI
    await ask(engine, "first")
    await ask(engine, "second")
    sid = engine.session_id
    assert sid is not None
    monkeypatch.setattr(
        "chrys.app.tui.util.git_branch.GitBranchMonitor._start_observer", lambda _monitor, _target: None
    )
    app = make_chrys_app(tmp_path / "state", engine=engine, event_bus=engine.event_bus, state_store=store)
    async with app.run_test(size=(120, 40)) as pilot:
        screen = app.screen
        assert isinstance(screen, MainScreen)
        await screen._sessions.do_session_restore(sid)
        assert [message.text for message in screen.query(UserMessage)] == ["first", "second"]
        panel = screen.query_one(WorkspacePanel)
        await wait_for(
            lambda: any(row_id == sid and current for row_id, _title, current in workspace_session_rows(panel)),
            pilot=pilot,
            description="the sidebar marks the active session",
        )
        if action in {"resume", "restore-workspace"}:
            await store.save_session("another-session", {"messages": [Message("user", ["resume target"])]})

        build_failure = RuntimeError("build failed")
        broadcasts = await capture_events(engine.event_bus, Error)
        command_type = (
            UserRollback
            if action == "rollback"
            else SessionNew
            if action == "new"
            else SessionClear
            if action == "clear"
            else SessionRestore
        )
        async with capture_event_sequence(engine.event_bus, command_type) as requests:
            with monkeypatch.context() as patch:
                if action == "restore-workspace":
                    workspace = store.workspace_registry.create("Team", str(tmp_path))
                    patch.setattr(
                        engine.loader, "install", create_autospec(engine.loader.install, side_effect=build_failure)
                    )
                    await screen._sessions.do_session_restore("another-session", workspace_id=workspace.id)
                    assert (
                        store.workspace_registry.snapshot().workspace_id_for_session("another-session") == workspace.id
                    )
                else:
                    patch.setattr(builder, "create_client", create_autospec(create_client, side_effect=build_failure))
                    if action == "rollback":
                        screen.action_show_rollback("to 1")
                    elif action == "resume":
                        await screen._resume_session("").wait()
                    elif action == "new":
                        await screen._sessions.create_new_session()
                    else:
                        await screen._sessions.delete_current_and_new(sid)
                await wait_for(
                    lambda: any(
                        request.result is not None and request.result.error is not None for request in requests
                    ),
                    pilot=pilot,
                    description="terminal session load error",
                )
            (request,) = requests
            result = request.result
            assert result is not None
            failure = result.error
            assert isinstance(failure, Error)
            assert result.committed and result.runtime_session_id is None
            assert broadcasts == []
            assert (failure.code, failure.session_id) == (
                "workspace_membership_saved_open_failed"
                if action == "restore-workspace"
                else "session_new_failed"
                if action == "new"
                else "session_clear_failed"
                if action == "clear"
                else "session_restore_failed",
                "another-session" if action in {"resume", "restore-workspace"} else sid,
            )

        # Rollback can finish the command and dismiss its dialog before the
        # frontend has cleared the previous session and mounted the error.
        await wait_for(
            lambda: app.screen is screen and screen.chat_session_id == "" and bool(screen.query(ErrorMessage)),
            pilot=pilot,
            description="failed session load clears the old session and displays the error",
        )
        assert engine.session_id is None
        assert screen.chat_session_id == ""
        assert not screen.query(UserMessage)
        assert list(screen.query(ErrorMessage))
        await wait_for(lambda: any("build failed" in n.message for n in app._notifications), pilot=pilot)
        failures = [notice for notice in app._notifications if "build failed" in notice.message]
        assert len(failures) == 1
        assert not screen.query_one(InputBar).retry_mode

        if action == "clear":
            assert not (store.session_dir(sid) / "session.json").exists()
            await wait_for(
                lambda: all(row_id != sid for row_id, _title, _current in workspace_session_rows(panel)),
                pilot=pilot,
                description="the sidebar drops the deleted session",
            )
        else:
            await wait_for(
                lambda: panel.can_restore_session(sid), pilot=pilot, description="the sidebar can reopen the saved chat"
            )
            panel.post_message(WorkspacePanel.SessionSelected(sid))
            await wait_for(lambda: screen.chat_session_id == sid, pilot=pilot, description="saved chat reopened")
            expected = ["first"] if action == "rollback" else ["first", "second"]
            await wait_for(
                lambda: [message.text for message in screen.query(UserMessage)] == expected,
                pilot=pilot,
                description="saved transcript restored",
            )


def test_do_session_restore_ignores_running_agent() -> None:
    """Direct restore calls should preserve state while a turn is running."""
    begin_calls: list[str] = []
    published: list[object] = []

    async def begin_session_restore_load(session_id: str) -> None:
        begin_calls.append(session_id)

    async def publish(event: object) -> None:
        published.append(event)

    restoring: list[bool] = []
    state = MainScreenState(run=RunState(agent_running=True))
    screen = SimpleNamespace(
        is_mounted=True,
        _state=state,
        _services=MainScreenServices(bus=SimpleNamespace(publish=publish)),
        _events=SimpleNamespace(begin_session_restore_load=begin_session_restore_load),
        _set_restoring_session=restoring.append,
    )

    asyncio.run(make_session_handler(screen).do_session_restore("busy"))

    assert state.session.restoring_session is False
    assert restoring == []
    assert begin_calls == []
    assert published == []


def test_do_session_restore_can_bypass_loading_guard_for_startup_restore() -> None:
    """Startup --session restore keeps input locked while publishing restore."""
    begin_calls: list[str] = []
    published: list[object] = []

    async def begin_session_restore_load(session_id: str) -> None:
        begin_calls.append(session_id)

    async def publish(event: object) -> None:
        published.append(event)

    restoring: list[bool] = []
    state = MainScreenState(run=RunState(agent_loading=True))
    screen = SimpleNamespace(
        is_mounted=True,
        _state=state,
        _services=MainScreenServices(bus=SimpleNamespace(publish=publish)),
        _events=SimpleNamespace(begin_session_restore_load=begin_session_restore_load),
        _set_restoring_session=restoring.append,
    )

    asyncio.run(make_session_handler(screen).do_session_restore("startup-session", allow_while_loading=True))

    assert state.session.restoring_session is True
    assert restoring == [True]
    assert begin_calls == ["startup-session"]
    assert len(published) == 1
    assert published[0].session_id == "startup-session"
    assert published[0].apply_saved_model is True


async def test_declining_startup_workspace_keeps_the_legacy_checkpoint_in_place(tmp_path: Path) -> None:
    store = JsonFileStateStore(tmp_path / "sessions")
    session_id = "12345678abcd"
    missing_cwd = tmp_path / "moved"
    await store.save_session(session_id, {"messages": []}, primary_cwd=str(missing_cwd))
    primary = store.session_dir(session_id) / "session.json"
    legacy = store.sessions_root / f"{session_id}.json"
    primary.replace(legacy)
    primary.with_suffix(".json.bak").unlink()
    original = legacy.read_bytes()
    resolved = await store.resolve_startup_session(session_id)
    assert resolved is not None

    async def decline(path: str, workspace_name: str | None) -> None:
        assert path == str(missing_cwd)
        assert workspace_name is None
        assert legacy.is_file() and not primary.exists()

    async def unexpected_publish(event: object) -> None:
        pytest.fail(f"Restore was published after the workspace prompt was declined: {event!r}")

    screen = SimpleNamespace(
        is_mounted=True,
        _state=MainScreenState(),
        _services=MainScreenServices(bus=SimpleNamespace(publish=unexpected_publish), state_store=store),
    )
    handler = make_session_handler(screen)
    handler._callbacks = replace(handler._callbacks, choose_missing_working_dir=decline)
    result = await handler.do_session_restore(session_id, saved_cwd=resolved.primary_cwd)
    assert result is RestoreRequest.DECLINED
    assert legacy.read_bytes() == original and not primary.exists()


def test_do_session_restore_disables_saved_model_when_startup_model_is_explicit() -> None:
    published: list[object] = []

    async def begin_session_restore_load(_session_id: str) -> None:
        return None

    async def publish(event: object) -> None:
        published.append(event)

    screen = SimpleNamespace(
        is_mounted=True,
        _state=MainScreenState(run=RunState(agent_loading=True)),
        _services=MainScreenServices(bus=SimpleNamespace(publish=publish), apply_saved_model_on_restore=False),
        _events=SimpleNamespace(begin_session_restore_load=begin_session_restore_load),
    )

    asyncio.run(make_session_handler(screen).do_session_restore("startup-session", allow_while_loading=True))

    assert len(published) == 1
    assert published[0].apply_saved_model is False


def test_do_session_restore_cleans_up_if_loading_ui_fails() -> None:
    """A pre-restore modal failure must not leave the screen stuck restoring."""
    cancel_calls: list[None] = []
    published: list[object] = []
    debug_calls: list[tuple[str, str]] = []

    async def begin_session_restore_load(_session_id: str) -> None:
        raise RuntimeError("push failed")

    async def publish(event: object) -> None:
        published.append(event)

    restoring: list[bool] = []
    state = MainScreenState()
    screen = SimpleNamespace(
        is_mounted=True,
        _state=state,
        _services=MainScreenServices(bus=SimpleNamespace(publish=publish)),
        _events=SimpleNamespace(
            begin_session_restore_load=begin_session_restore_load,
            cancel_agent_load=lambda: cancel_calls.append(None),
        ),
        _debug=lambda key, msg: debug_calls.append((key, msg)),
        _set_restoring_session=restoring.append,
    )

    asyncio.run(make_session_handler(screen).do_session_restore("broken"))

    assert state.session.restoring_session is False
    assert restoring == [True, False]
    assert cancel_calls == [None]
    assert published == []
    assert debug_calls == [("SessionRestore", "failed to open loading UI: push failed")]


def _resume_screen(
    *,
    latest: object,
    calls: list[tuple[str, object]],
    published: list[object],
    lookup_started: asyncio.Event | None = None,
    lookup_release: asyncio.Event | None = None,
    restoring: list[bool] | None = None,
) -> SimpleNamespace:
    async def begin_session_restore_load(session_id: str) -> None:
        calls.append(("lookup_modal" if not session_id else "restore_modal", session_id))

    class _FakeStateStore:
        async def load_latest_session_id(self, *, chat_only: bool = False) -> str | None:
            assert chat_only
            calls.append(("load_latest", None))
            if lookup_started is not None:
                lookup_started.set()
            if lookup_release is not None:
                await lookup_release.wait()
            if isinstance(latest, BaseException):
                raise latest
            return latest  # type: ignore[return-value]

        async def list_sessions(self) -> list[object]:
            raise AssertionError("resume must not scan list_sessions()")

        workspace_registry = SimpleNamespace(snapshot=RegistrySnapshot)

    async def publish(event: object) -> None:
        published.append(event)

    return SimpleNamespace(
        is_mounted=True,
        _state=MainScreenState(),
        _services=MainScreenServices(bus=SimpleNamespace(publish=publish), state_store=_FakeStateStore()),
        _events=SimpleNamespace(
            begin_session_restore_load=begin_session_restore_load,
            cancel_agent_load=lambda: calls.append(("cancel", None)),
        ),
        _debug=lambda key, msg: calls.append(("debug", (key, msg))),
        notify=lambda message, **kwargs: calls.append(("notify", (message, kwargs.get("severity")))),
        _set_restoring_session=(restoring if restoring is not None else []).append,
    )


def test_resume_last_session_opens_modal_before_lookup_and_restores_latest() -> None:
    calls: list[tuple[str, object]] = []
    published: list[object] = []
    restoring: list[bool] = []
    screen = _resume_screen(latest="latest-session", calls=calls, published=published, restoring=restoring)

    asyncio.run(make_session_handler(screen).resume_session())

    assert [name for name, _ in calls] == ["lookup_modal", "load_latest", "restore_modal"]
    assert ("restore_modal", "latest-session") in calls
    assert screen._state.session.restoring_session is True
    # Once for the lookup modal, once more for the restore itself.
    assert restoring == [True, True]
    assert len(published) == 1
    assert published[0].session_id == "latest-session"


def test_resume_last_session_modal_is_open_while_lookup_blocks() -> None:
    calls: list[tuple[str, object]] = []
    published: list[object] = []

    async def scenario() -> None:
        started = asyncio.Event()
        release = asyncio.Event()
        screen = _resume_screen(
            latest="slow-session",
            calls=calls,
            published=published,
            lookup_started=started,
            lookup_release=release,
        )
        handler = make_session_handler(screen)
        task = asyncio.create_task(handler.resume_session())
        await started.wait()
        assert calls == [("lookup_modal", ""), ("load_latest", None)]
        assert published == []
        release.set()
        await task

    asyncio.run(scenario())

    assert ("restore_modal", "slow-session") in calls
    assert len(published) == 1


def test_resume_last_session_without_sessions_closes_modal_and_notifies() -> None:
    calls: list[tuple[str, object]] = []
    published: list[object] = []
    restoring: list[bool] = []
    screen = _resume_screen(latest=None, calls=calls, published=published, restoring=restoring)

    asyncio.run(make_session_handler(screen).resume_session())

    assert [name for name, _ in calls] == ["lookup_modal", "load_latest", "cancel", "notify"]
    assert calls[-1][1][1] == "warning"
    assert screen._state.session.restoring_session is False
    assert restoring == [True, False]
    assert published == []


def test_resume_last_session_lookup_failure_cleans_up() -> None:
    calls: list[tuple[str, object]] = []
    published: list[object] = []
    restoring: list[bool] = []
    screen = _resume_screen(
        latest=RuntimeError("index exploded"), calls=calls, published=published, restoring=restoring
    )

    asyncio.run(make_session_handler(screen).resume_session())

    assert ("cancel", None) in calls
    assert ("debug", ("SessionRestore", "failed to look up latest session: index exploded")) in calls
    assert screen._state.session.restoring_session is False
    assert restoring == [True, False]
    assert screen._state.run.agent_loading is False
    assert published == []


def test_resume_last_session_ignores_running_or_loading_agent() -> None:
    calls: list[tuple[str, object]] = []
    published: list[object] = []
    screen = _resume_screen(latest="ignored", calls=calls, published=published)
    screen._state.run.agent_running = True

    asyncio.run(make_session_handler(screen).resume_session())

    assert calls == []
    assert published == []


def test_fork_current_session_rejects_missing_session_identity() -> None:
    published: list[object] = []
    notifications: list[tuple[str, str, str]] = []

    async def publish(event: object) -> None:
        published.append(event)

    screen = SimpleNamespace(
        is_mounted=True,
        _services=MainScreenServices(bus=SimpleNamespace(publish=publish)),
        notify=lambda message, **_kwargs: notifications.append(message),
        query_one=lambda _type: SimpleNamespace(session_id=""),
    )

    asyncio.run(make_session_handler(screen).fork_current_session())

    assert published == []
    assert notifications == ["No active session to fork"]


def test_fork_current_session_publishes_session_fork_and_opens_loading_modal(monkeypatch: pytest.MonkeyPatch) -> None:
    from chrys.app.tui.terminal import launcher

    published: list[object] = []
    pushed: list[object] = []
    callbacks: list[object] = []
    loading: list[bool] = []
    monkeypatch.delenv("SSH_CONNECTION", raising=False)
    monkeypatch.delenv("SSH_CLIENT", raising=False)
    monkeypatch.delenv("SSH_TTY", raising=False)
    monkeypatch.setattr(launcher, "can_access_local_desktop", lambda _env=None: True)

    async def publish(event: object) -> None:
        assert state.run.agent_loading is True
        published.append(event)

    def query_one(cls: type) -> object:
        if cls.__name__ == "ChatPanel":
            return SimpleNamespace(session_id="session-1")
        raise AssertionError(cls)

    def push_screen(dialog: object, callback=None) -> None:
        pushed.append(dialog)
        callbacks.append(callback)

    state = MainScreenState(run=RunState(has_messages=True))
    screen = SimpleNamespace(
        is_mounted=True,
        _state=state,
        _services=MainScreenServices(bus=SimpleNamespace(publish=publish)),
        app=SimpleNamespace(push_screen=push_screen),
        query_one=query_one,
        notify=lambda *_args, **_kwargs: None,
        _set_agent_loading=loading.append,
        _debug=lambda *_args: None,
    )

    asyncio.run(make_session_handler(screen).fork_current_session())

    assert len(published) == 1
    assert isinstance(published[0], SessionFork)
    assert published[0].session_id == "session-1"
    assert [type(dialog).__name__ for dialog in pushed] == ["ForkSessionDialog"]
    assert pushed[0]._state == "loading"
    assert pushed[0]._show_new_window is True
    assert callbacks[0] is not None
    assert loading == [True]


def test_session_fork_dialog_hides_new_window_over_ssh(monkeypatch: pytest.MonkeyPatch) -> None:
    pushed: list[object] = []
    loading: list[bool] = []
    monkeypatch.setenv("SSH_CONNECTION", "127.0.0.1 50000 127.0.0.1 22")

    def push_screen(dialog: object, callback=None) -> None:
        del callback
        pushed.append(dialog)

    screen = SimpleNamespace(
        is_mounted=True,
        app=SimpleNamespace(push_screen=push_screen),
        _set_agent_loading=loading.append,
    )
    handler = make_session_handler(screen)

    asyncio.run(handler._open_session_fork_dialog("session-1"))

    assert pushed[0]._show_new_window is False
    assert loading == [True]


def test_on_session_forked_routes_dialog_results() -> None:
    def run_case(
        result: str, new_session_id: str
    ) -> tuple[list[str], list[str], list[tuple[str, str, str]], list[bool]]:
        pushes: list[object] = []
        callbacks: list[object] = []
        flashes: list[str] = []
        restores: list[str] = []
        notifications: list[tuple[str, str, str]] = []
        loading: list[bool] = []
        debug_calls: list[tuple[str, str]] = []

        class _FakeStatusBar:
            def flash(self, message: str) -> None:
                flashes.append(message)

        def query_one(cls: type) -> object:
            if cls.__name__ == "ChatPanel":
                return SimpleNamespace(session_id="current-session")
            if cls.__name__ == "StatusBar":
                return _FakeStatusBar()
            raise AssertionError(cls)

        def push_screen(dialog: object, callback=None) -> None:
            pushes.append(dialog)
            callbacks.append(callback)

        def set_agent_loading(value: bool) -> None:
            loading.append(value)

        started_workers: list[Coroutine[object, object, None]] = []
        screen = SimpleNamespace(
            is_mounted=True,
            app=SimpleNamespace(push_screen=push_screen),
            query_one=query_one,
            _started_workers=started_workers,
            notify=lambda message, *, title, severity="information", **_kwargs: notifications.append(
                (title, severity, message)
            ),
            _set_agent_loading=set_agent_loading,
            _state=main_screen_state_at("/workspace"),
            _debug=lambda key, value: debug_calls.append((key, value)),
        )
        handler = make_session_handler(screen)

        async def record_restore(session_id: str) -> None:
            restores.append(session_id)

        handler.do_session_restore = record_restore  # type: ignore[method-assign]

        asyncio.run(handler._open_session_fork_dialog("current-session"))
        assert pushes[0]._state == "loading"
        asyncio.run(
            handler.on_session_forked(
                SessionForked(
                    session_id="current-session",
                    parent_session_id="current-session",
                    new_session_id=new_session_id,
                )
            )
        )
        assert pushes[0]._state == "success"
        assert pushes[0]._fork_id == new_session_id
        assert pushes[0]._cwd == "/workspace"
        assert loading == [True, False]
        callbacks[0](result)
        for worker in started_workers:
            asyncio.run(worker)
        assert debug_calls == [("SessionForked", session_short_id(new_session_id))]
        return flashes, restores, notifications, loading

    flashes, restores, notifications, loading = run_case("stay", "fork-stay")
    assert [status_text(message) for message in flashes] == [f"Fork created: {session_short_id('fork-stay')}"]
    assert restores == []
    assert notifications == [("Fork", "information", f"Created fork {session_short_id('fork-stay')}")]
    assert loading == [True, False, False]

    flashes, restores, notifications, loading = run_case("switch", "fork-switch")
    assert flashes == []
    assert restores == ["fork-switch"]
    assert notifications == [("Fork", "information", f"Created fork {session_short_id('fork-switch')}")]
    assert loading == [True, False, False]

    flashes, restores, notifications, loading = run_case("new_window", "fork-window")
    assert [status_text(message) for message in flashes] == [f"Opened fork: {session_short_id('fork-window')}"]
    assert restores == []
    assert notifications == [("Fork", "information", f"Created fork {session_short_id('fork-window')}")]
    assert loading == [True, False, False]


def test_session_fork_error_updates_pending_dialog() -> None:
    pushes: list[object] = []
    callbacks: list[object] = []
    flashes: list[tuple[str, bool]] = []
    notifications: list[tuple[str, str, str]] = []
    loading: list[bool] = []
    unlocked: list[None] = []

    class _FakeStatusBar:
        def flash(self, message: str, *, error: bool = False) -> None:
            flashes.append((message, error))

    class _FakeInputBar:
        locked = True

        def unlock_and_keep(self) -> None:
            self.locked = False
            unlocked.append(None)

    input_bar = _FakeInputBar()

    def query_one(cls: type) -> object:
        if cls.__name__ == "StatusBar":
            return _FakeStatusBar()
        if cls.__name__ == "InputBar":
            return input_bar
        raise AssertionError(cls)

    def push_screen(dialog: object, callback=None) -> None:
        pushes.append(dialog)
        callbacks.append(callback)

    def set_agent_loading(value: bool) -> None:
        loading.append(value)

    screen = SimpleNamespace(
        is_mounted=True,
        app=SimpleNamespace(push_screen=push_screen),
        query_one=query_one,
        notify=lambda message, *, title, severity, **_kwargs: notifications.append((title, severity, message)),
        _set_agent_loading=set_agent_loading,
    )
    handler = make_session_handler(screen)

    asyncio.run(handler._open_session_fork_dialog("current-session"))
    assert pushes[0]._state == "loading"

    handler.on_session_fork_error(
        Error(session_id="current-session", code="session_fork_busy", message="Session is busy."),
        message="Session is busy.",
        severity="warning",
    )

    assert pushes[0]._state == "error"
    assert loading == [True, False]
    assert [(status_text(message), error) for message, error in flashes] == [("Fork: Session is busy.", False)]
    assert notifications == [("Fork", "warning", "Session is busy.")]
    assert unlocked == [None]

    callbacks[0](None)
    assert loading == [True, False, False]


def _snapshot_tracker(tmp_path: Path) -> tuple[JsonFileStateStore, MutationTracker]:
    """Create a saved "sid" session plus a tracker writing into its snapshot store."""
    store = JsonFileStateStore(tmp_path / "sessions")
    asyncio.run(store.save_session("sid", {"messages": [], "compressed_msgs": []}))
    tracker = MutationTracker(SnapshotStore(store.session_dir("sid")))
    tracker.start_turn(1)
    return store, tracker


def _record_edit(tracker: MutationTracker, target: Path, before: str, after: str, call_id: str) -> None:
    """Record one edit_file MODIFY mutation with the given before/after texts."""
    target.write_text(before, encoding="utf-8")
    mutation = tracker.record(str(target), MutationOp.MODIFY, MutationSource.EDIT_FILE, call_id)
    assert mutation is not None
    target.write_text(after, encoding="utf-8")
    tracker.record_after(mutation)


def test_load_file_edit_snapshots_uses_loaded_state_not_primary_session_file(tmp_path: Path) -> None:
    store, tracker = _snapshot_tracker(tmp_path)
    _record_edit(tracker, tmp_path / "work.py", "before", "after", "runtime-call")
    recovered_state = {"chrys_mutations": tracker.serialize()}
    messages = [
        {
            "role": "assistant",
            "contents": [{"type": "function_call", "name": "edit_file", "call_id": "fw-call"}],
        }
    ]
    screen = SimpleNamespace(is_mounted=True, _services=MainScreenServices(bus=EventBus(), state_store=store))

    snapshots = SessionHistory(make_session_handler(screen).state_store).file_snapshots(
        "sid", messages, recovered_state
    )

    assert snapshots == {"fw-call": [("before", "after")]}


def test_load_file_edit_snapshots_skips_marker_carried_file_calls(tmp_path: Path) -> None:
    # The tracker records snapshots only for executed calls; a marker-carried
    # file call is chrome that replay never renders, so it must not shift the
    # positional call↔snapshot zip away from the visible real call.
    store, tracker = _snapshot_tracker(tmp_path)
    _record_edit(tracker, tmp_path / "work.py", "before", "after", "runtime-call")
    recovered_state = {"chrys_mutations": tracker.serialize()}
    messages = [
        {
            "role": "assistant",
            "contents": [{"type": "function_call", "name": "edit_file", "call_id": "hidden"}],
            "additional_properties": {HistoryMarkerKind.KEY: HistoryMarkerKind.INTERRUPTED},
        },
        {
            "role": "assistant",
            "contents": [{"type": "function_call", "name": "edit_file", "call_id": "fw-call"}],
        },
    ]
    screen = SimpleNamespace(is_mounted=True, _services=MainScreenServices(bus=EventBus(), state_store=store))

    snapshots = SessionHistory(make_session_handler(screen).state_store).file_snapshots(
        "sid", messages, recovered_state
    )

    assert snapshots == {"fw-call": [("before", "after")]}


def test_load_file_edit_snapshots_externalizes_large_snapshot(tmp_path: Path) -> None:
    store, tracker = _snapshot_tracker(tmp_path)
    large_after = "x" * (file_snapshot_inline_char_limit() + 1)
    _record_edit(tracker, tmp_path / "large.py", "before", large_after, "runtime-call")
    recovered_state = {"chrys_mutations": tracker.serialize()}
    messages = [
        {
            "role": "assistant",
            "contents": [{"type": "function_call", "name": "edit_file", "call_id": "fw-call"}],
        }
    ]
    screen = SimpleNamespace(is_mounted=True, _services=MainScreenServices(bus=EventBus(), state_store=store))

    snapshots = SessionHistory(make_session_handler(screen).state_store).file_snapshots(
        "sid", messages, recovered_state
    )

    payload = snapshots["fw-call"][0]
    assert isinstance(payload, FileSnapshotRef)
    assert payload.resolve() == ("before", large_after)


def test_load_file_edit_snapshots_truthy_unhashable_id_discards_all_buckets(tmp_path: Path) -> None:
    """A truthy unhashable snapshot call id aborts the whole load fail-soft:
    every bucket is discarded, including valid ones."""
    store, tracker = _snapshot_tracker(tmp_path)
    for index in range(2):
        _record_edit(tracker, tmp_path / f"work{index}.py", "before", "after", f"runtime-{index}")
    recovered_state = {"chrys_mutations": tracker.serialize()}
    messages = [
        {
            "role": "assistant",
            "contents": [
                {"type": "function_call", "name": "edit_file", "call_id": "fw-call"},
                {"type": "function_call", "name": "edit_file", "call_id": ["x"]},
            ],
        }
    ]
    screen = SimpleNamespace(is_mounted=True, _services=MainScreenServices(bus=EventBus(), state_store=store))

    snapshots = SessionHistory(make_session_handler(screen).state_store).file_snapshots(
        "sid", messages, recovered_state
    )

    assert snapshots == {}


def test_load_file_edit_snapshots_falsy_unhashable_id_skipped_buckets_kept(tmp_path: Path) -> None:
    """A falsy unhashable snapshot call id fails the truthiness gate and is
    skipped; valid buckets survive."""
    store, tracker = _snapshot_tracker(tmp_path)
    _record_edit(tracker, tmp_path / "work.py", "before", "after", "runtime-call")
    recovered_state = {"chrys_mutations": tracker.serialize()}
    messages = [
        {
            "role": "assistant",
            "contents": [
                {"type": "function_call", "name": "edit_file", "call_id": []},
                {"type": "function_call", "name": "edit_file", "call_id": "fw-call"},
            ],
        }
    ]
    screen = SimpleNamespace(is_mounted=True, _services=MainScreenServices(bus=EventBus(), state_store=store))

    snapshots = SessionHistory(make_session_handler(screen).state_store).file_snapshots(
        "sid", messages, recovered_state
    )

    assert snapshots == {"fw-call": [("before", "after")]}
