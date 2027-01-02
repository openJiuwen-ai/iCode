# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for the /clear flow: confirm, then delete the current session and start fresh."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from chrys.app.tui.screens.main.navigation import MainNavigationController
from chrys.app.tui.screens.main.state import (
    MainScreenServices,
    MainScreenState,
    RunState,
    SessionViewState,
    SubmitCoordinator,
)
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import Error, SessionClear, SessionDeleted, SessionNew, SessionTransitionResult
from chrys.foundation.i18n import MessageRef
from chrys.foundation.i18n.formatting import format_message
from chrys.service.state.store import JsonFileStateStore
from tests.support.event_capture import capture_event_sequence
from tests.support.tui_helpers import make_backend_handler, make_session_handler

_SESSION_ID = "4201eebc-ca45-4328-8882-272f3d7c41cb"


class _FakeNavigationView:
    def __init__(self, session_id: str = _SESSION_ID) -> None:
        self.session_id = session_id
        self.dialogs: list[dict[str, Any]] = []
        self.notifications: list[tuple[str, str, str]] = []

    def current_session_id(self) -> str:
        return self.session_id

    def open_sessions_screen(self, _store, **kwargs: Any) -> None:
        self.dialogs.append(kwargs)

    def open_confirm_dialog(self, **kwargs: Any) -> None:
        self.dialogs.append(kwargs)

    def notify(
        self,
        message: MessageRef | str,
        *,
        title: MessageRef | str,
        severity: str = "information",
        timeout: float | None = 3,
    ) -> None:
        self.notifications.append((_render(message), _render(title), severity))


def _render(value: MessageRef | str) -> str:
    return value if isinstance(value, str) else format_message(value)


class _Harness:
    """Navigation controller wired to a fake view; workers are collected, not scheduled."""

    def __init__(
        self,
        *,
        session_id: str = _SESSION_ID,
        agent_running: bool = False,
        agent_loading: bool = False,
        submit_pending: bool = False,
        has_messages: bool = True,
        state_store: JsonFileStateStore | None = None,
    ) -> None:
        self.view = _FakeNavigationView(session_id)
        self.submit_pending = submit_pending
        self.deleted: list[str] = []
        self.workers: list[Callable[[], Awaitable[object]]] = []

        async def _delete_current_and_new(session_id: str) -> None:
            self.deleted.append(session_id)

        async def _unused(_session_id: str) -> None:
            return None

        async def _flush() -> None:
            return None

        def _start_worker(work: Callable[[], Awaitable[object]]) -> object:
            self.workers.append(work)
            return work

        self.engine = SimpleNamespace(session_generation=0, execution_busy=lambda: False)
        self.navigation = MainNavigationController(
            services=MainScreenServices(bus=EventBus(), state_store=state_store, engine_provider=lambda: self.engine),
            view=self.view,  # type: ignore[arg-type]
            is_agent_loading=lambda: agent_loading,
            is_agent_running=lambda: agent_running,
            is_submit_pending=lambda: self.submit_pending,
            is_workflow_mode=lambda: False,
            has_messages=lambda: has_messages,
            is_dashboard_visible=lambda: False,
            set_interrupt_confirm_active=lambda _active: None,
            publish_interrupt=lambda: None,
            dismiss_suggestions=lambda: False,
            cancel_pending_injection=lambda: False,
            delete_current_and_new=_delete_current_and_new,
            restore_session=_unused,
            flush_notifications=_flush,
            start_worker=_start_worker,
            debug=lambda _key, _msg: None,
        )

    async def run_workers(self) -> None:
        while self.workers:
            await self.workers.pop(0)()

    def confirm(self, result: bool) -> None:
        self.view.dialogs[-1]["on_result"](result)


@pytest.mark.asyncio
@pytest.mark.parametrize("via_picker", [False, True])
@pytest.mark.parametrize("reopen", ["before_confirm", "before_worker", "never"])
async def test_clear_only_deletes_the_confirmed_generation(tmp_path, via_picker, reopen):
    from chrys.app.tui.screens.sessions import SessionsScreen

    harness = _Harness(state_store=JsonFileStateStore(tmp_path))
    if via_picker:
        harness.navigation.sessions()
    else:
        harness.navigation.clear_session()
    if reopen == "before_confirm":
        harness.engine.session_generation += 1
    if via_picker:
        harness.view.dialogs[-1]["on_result"](SessionsScreen.DELETE_AND_NEW_PREFIX + _SESSION_ID)
    else:
        harness.confirm(True)
    if reopen == "before_worker":
        harness.engine.session_generation += 1
    await harness.run_workers()
    assert harness.deleted == ([_SESSION_ID] if reopen == "never" else [])


def test_clear_opens_confirmation_and_deletes_nothing_until_confirmed() -> None:
    harness = _Harness()

    harness.navigation.clear_session()

    assert len(harness.view.dialogs) == 1
    dialog = harness.view.dialogs[0]
    assert _render(dialog["title"]) == "Clear Session"
    assert _render(dialog["confirm_label"]) == "Delete"
    assert dialog["confirm_variant"] == "error"
    message = _render(dialog["message"])
    assert '"4201eebcca45"' in message
    assert "cannot be recovered" in message
    assert harness.workers == []
    assert harness.deleted == []


@pytest.mark.asyncio
async def test_clear_confirmed_deletes_current_session_and_starts_new() -> None:
    harness = _Harness()

    harness.navigation.clear_session()
    harness.confirm(True)
    await harness.run_workers()

    assert harness.deleted == [_SESSION_ID]


def test_clear_cancelled_keeps_current_session() -> None:
    harness = _Harness()

    harness.navigation.clear_session()
    harness.confirm(False)

    assert harness.workers == []
    assert harness.deleted == []


@pytest.mark.parametrize(("agent_running", "agent_loading"), [(True, False), (False, True)])
def test_clear_is_ignored_while_agent_running_or_loading(agent_running: bool, agent_loading: bool) -> None:
    harness = _Harness(agent_running=agent_running, agent_loading=agent_loading)

    harness.navigation.clear_session()

    assert harness.view.dialogs == []
    assert harness.workers == []
    assert harness.deleted == []


def test_clear_is_ignored_while_a_submit_is_pending() -> None:
    """agent_running flips only after admission; a prompt still being prepared blocks /clear."""
    harness = _Harness(submit_pending=True)

    harness.navigation.clear_session()

    assert harness.view.dialogs == []
    assert harness.workers == []
    assert harness.deleted == []


def test_clear_confirmed_while_a_submit_is_pending_does_not_delete() -> None:
    """A submit that started while the dialog was up must veto the confirmed delete."""
    harness = _Harness()

    harness.navigation.clear_session()
    harness.submit_pending = True
    harness.confirm(True)

    assert harness.workers == []
    assert harness.deleted == []


def test_clear_without_active_session_warns_and_never_publishes_delete() -> None:
    """An empty session id addresses the sessions root; it must never reach SessionDelete."""
    harness = _Harness(session_id="")

    harness.navigation.clear_session()

    assert harness.view.dialogs == []
    assert harness.workers == []
    assert harness.deleted == []
    assert harness.view.notifications == [("No active session to clear", "Clear Session", "warning")]


def test_clear_on_empty_session_warns_without_confirmation(tmp_path: Path) -> None:
    """A never-used session has nothing to delete; /clear warns instead of prompting (mirrors /fork)."""
    harness = _Harness(has_messages=False, state_store=JsonFileStateStore(tmp_path))

    harness.navigation.clear_session()

    assert harness.view.dialogs == []
    assert harness.workers == []
    assert harness.deleted == []
    assert harness.view.notifications == [
        ("Nothing to clear: the current session is empty", "Clear Session", "warning")
    ]


def test_clear_on_empty_chat_with_session_files_still_prompts(tmp_path: Path) -> None:
    """Empty transcript but files on disk (rollback-to-welcome keeps subagent artifacts): /clear proceeds."""
    store = JsonFileStateStore(tmp_path)
    artifact = store.session_dir(_SESSION_ID) / "sub_agents" / "child.json"
    artifact.parent.mkdir(parents=True)
    artifact.write_text("{}", encoding="utf-8")
    harness = _Harness(has_messages=False, state_store=store)

    harness.navigation.clear_session()

    assert harness.view.notifications == []
    assert len(harness.view.dialogs) == 1


def test_clear_confirmed_after_session_changed_does_not_delete() -> None:
    harness = _Harness()

    harness.navigation.clear_session()
    harness.view.session_id = "other-session"
    harness.confirm(True)

    assert harness.workers == []
    assert harness.deleted == []


def _make_clear_screen(bus: EventBus, loading: list[bool], creating: list[bool]) -> SimpleNamespace:
    return SimpleNamespace(
        is_mounted=True,
        _state=MainScreenState(run=RunState(has_messages=True)),
        _services=MainScreenServices(bus=bus),
        notify=lambda *_args, **_kwargs: None,
        _set_agent_loading=loading.append,
        _set_creating_new_session=creating.append,
        _debug=lambda *_args: None,
        query_one=lambda cls: SimpleNamespace(locked=True, unlock_and_keep=lambda: None),
    )


def test_delete_current_and_new_publishes_session_clear_with_input_blocked() -> None:
    """/clear is ONE backend op: input is blocked and the new-session flag set before it is published."""
    bus = EventBus()
    loading: list[bool] = []
    creating: list[bool] = []
    seen: list[tuple[str, bool, bool]] = []
    screen = _make_clear_screen(bus, loading, creating)

    async def fake_backend(event: SessionClear) -> None:
        seen.append((event.session_id, screen._state.run.agent_loading, screen._state.session.creating_new_session))
        await bus.publish(SessionDeleted(session_id=event.session_id))
        event.result = SessionTransitionResult(
            request_id=event.event_id, session_id=event.session_id, committed=True, runtime_session_id="new-session"
        )

    async def run() -> None:
        await bus.subscribe(SessionClear, fake_backend)
        await make_session_handler(screen).delete_current_and_new("session-1")

    asyncio.run(run())

    assert seen == [("session-1", True, True)]
    # Completion comes from the original command, even without load/ready observers.
    assert loading == [True, False]
    assert creating == [True, False]
    assert screen._state.session.creating_new_session is False


def test_delete_current_and_new_refusal_resets_new_session_state() -> None:
    """A refused command retains the runtime and releases the optimistic UI state."""
    bus = EventBus()
    loading: list[bool] = []
    creating: list[bool] = []
    screen = _make_clear_screen(bus, loading, creating)

    async def failing_backend(event: SessionClear) -> None:
        event.result = SessionTransitionResult(
            request_id=event.event_id,
            session_id=event.session_id,
            runtime_session_id=event.session_id,
            error=Error(code="session_clear_failed", message="Failed to delete session: boom"),
        )

    async def run() -> None:
        await bus.subscribe(SessionClear, failing_backend)
        await make_session_handler(screen).delete_current_and_new("session-1")

    asyncio.run(run())

    assert loading == [True, False]
    assert creating == [True, False]
    assert screen._state.session.creating_new_session is False


@pytest.mark.parametrize(
    ("running", "loading", "submitting"),
    [
        pytest.param(True, False, False, id="agent-running"),
        pytest.param(False, True, False, id="agent-loading"),
        pytest.param(False, False, True, id="submit-being-admitted"),
    ],
)
def test_delete_current_and_new_is_ignored_while_busy(running: bool, loading: bool, submitting: bool) -> None:
    """Running, loading, or a submit still being admitted all veto the worker (re-checked, not just preflight)."""
    published: list[object] = []
    loading_calls: list[bool] = []

    async def publish(event: object) -> None:
        published.append(event)

    screen = SimpleNamespace(
        is_mounted=True,
        _state=MainScreenState(
            run=RunState(agent_running=running, agent_loading=loading, has_messages=True),
            submit=SubmitCoordinator(active=submitting),
        ),
        _services=MainScreenServices(bus=SimpleNamespace(publish=publish)),
        _set_agent_loading=loading_calls.append,
    )
    handler = make_session_handler(screen)

    asyncio.run(handler.delete_current_and_new("session-1"))

    assert handler.creating_new_session is False
    assert published == []
    assert loading_calls == []


@pytest.mark.parametrize("action", ["new", "clear"])
@pytest.mark.parametrize("change", ["session", "submit"])
async def test_new_and_clear_recheck_after_background_confirmation(action: str, change: str) -> None:
    bus = EventBus()
    loading: list[bool] = []
    screen = _make_clear_screen(bus, loading, [])
    sessions = make_session_handler(screen)

    async def confirm() -> bool:
        if change == "session":
            screen._state.runtime.main_usage_source_id = "another-session"
        else:
            screen._state.submit.begin("hello")
        return True

    sessions._callbacks = replace(sessions._callbacks, confirm_stopping_background_tasks=confirm)
    async with capture_event_sequence(bus, SessionNew, SessionClear) as requests:
        if action == "new":
            await sessions.create_new_session()
        else:
            await sessions.delete_current_and_new(_SESSION_ID)
    assert requests == []
    assert loading == []
    assert not screen._state.transition_busy


async def test_new_only_forwards_the_supplied_request_while_its_confirmation_is_current() -> None:
    bus = EventBus()
    sessions = make_session_handler(_make_clear_screen(bus, [], []))
    request = SessionNew(workspace_id="team")
    async with capture_event_sequence(bus, SessionNew) as requests:
        await sessions.create_new_session(SessionNew(), confirmation_is_current=lambda: False)
        assert requests == []
        await sessions.create_new_session(request, confirmation_is_current=lambda: True)
    assert len(requests) == 1 and requests[0] is request


async def test_workspace_confirmation_expires_while_confirming_background_tasks() -> None:
    bus = EventBus()
    loading: list[bool] = []
    screen = _make_clear_screen(bus, loading, [])
    sessions = make_session_handler(screen)
    current = True

    async def confirm() -> bool:
        nonlocal current
        current = False
        return True

    sessions._callbacks = replace(sessions._callbacks, confirm_stopping_background_tasks=confirm)
    async with capture_event_sequence(bus, SessionNew) as requests:
        await sessions.create_new_session(SessionNew(workspace_id="team"), confirmation_is_current=lambda: current)
    assert not current
    assert requests == []
    assert loading == []
    assert not screen._state.transition_busy


async def test_clear_rechecks_the_owner_after_blocking_input() -> None:
    bus = EventBus()
    screen = _make_clear_screen(bus, [], [])

    def on_loading(loading: bool) -> None:
        if loading:
            screen._state.runtime.main_usage_source_id = "another-session"

    screen._set_agent_loading = on_loading
    async with capture_event_sequence(bus, SessionClear) as requests:
        await make_session_handler(screen).delete_current_and_new(_SESSION_ID)
    assert requests == []
    assert screen._state.session.foreground_transition is None
    assert screen._state.runtime.main_usage_source_id == "another-session"


@pytest.mark.parametrize("action", ["new", "clear"])
@pytest.mark.parametrize("owner_changed", [False, True])
async def test_cancelled_new_and_clear_only_reset_their_own_ui(action: str, owner_changed: bool) -> None:
    bus = EventBus()
    screen = _make_clear_screen(bus, [], [])
    sessions = make_session_handler(screen)

    async def cancel(_request: SessionNew | SessionClear) -> None:
        if owner_changed:
            screen._state.runtime.main_usage_source_id = "another-session"
        raise asyncio.CancelledError

    await bus.subscribe(SessionNew, cancel)
    await bus.subscribe(SessionClear, cancel)
    with pytest.raises(asyncio.CancelledError):
        if action == "new":
            await sessions.create_new_session()
        else:
            await sessions.delete_current_and_new(_SESSION_ID)
    assert screen._state.session.foreground_transition is None
    assert sessions.agent_loading is owner_changed
    assert sessions.creating_new_session is owner_changed


@pytest.mark.parametrize("action", ["new", "clear"])
async def test_cancelled_transition_finishes_its_result_once_before_releasing_the_claim(action: str) -> None:
    bus = EventBus()
    screen = _make_clear_screen(bus, [], [])
    sessions = make_session_handler(screen)
    finish = sessions._callbacks.finish_transition
    finished: list[SessionTransitionResult] = []
    requests: list[SessionNew | SessionClear] = []

    async def cancel(request: SessionNew | SessionClear) -> None:
        requests.append(request)
        if len(requests) > 1:
            return
        # The engine writes the result in its finally block even on cancellation.
        request.result = SessionTransitionResult(
            request_id=request.event_id,
            runtime_session_id=_SESSION_ID,
            error=Error(code="session_transition_cancelled", message="Cancelled"),
        )
        raise asyncio.CancelledError

    async def finish_and_retry(result: SessionTransitionResult) -> None:
        finished.append(result)
        await finish(result)
        # Loading has ended. Only the foreground claim still blocks another request.
        assert not sessions.agent_loading
        assert screen._state.session.foreground_transition is not None
        await sessions.create_new_session()
        await sessions.delete_current_and_new(_SESSION_ID)

    sessions._callbacks = replace(sessions._callbacks, finish_transition=finish_and_retry)
    await bus.subscribe(SessionNew, cancel)
    await bus.subscribe(SessionClear, cancel)
    with pytest.raises(asyncio.CancelledError):
        if action == "new":
            await sessions.create_new_session()
        else:
            await sessions.delete_current_and_new(_SESSION_ID)
    assert len(requests) == len(finished) == 1
    assert finished[0] is requests[0].result
    assert not screen._state.transition_busy


def test_session_clear_error_toasts_and_keeps_session_without_retry_mode() -> None:
    """``session_clear_failed`` is a toast + state reset, never the generic chat error / retry mode."""
    flashes: list[tuple[str, bool]] = []
    notifications: list[tuple[str, str, str]] = []
    unlocked: list[None] = []
    running: list[bool] = []
    loading: list[bool] = []
    creating: list[bool] = []
    errors_added: list[str] = []

    class _FakeStatusBar:
        def flash(self, message: str, *, error: bool = False) -> None:
            flashes.append((message, error))

    class _FakeInputBar:
        locked = True
        retry_mode = False

        def unlock_and_keep(self) -> None:
            self.locked = False
            unlocked.append(None)

    class _FakeChatPanel:
        async def add_error(self, message: str, *, action_label: str | None = "Retry") -> None:
            errors_added.append(message)

    input_bar = _FakeInputBar()

    def query_one(cls: type) -> object:
        if cls.__name__ == "StatusBar":
            return _FakeStatusBar()
        if cls.__name__ == "InputBar":
            return input_bar
        if cls.__name__ == "ChatPanel":
            return _FakeChatPanel()
        raise AssertionError(f"unexpected query_one({cls.__name__})")

    def notify(message: str, *, title: str, severity: str, **_kwargs: object) -> None:
        notifications.append((title, severity, message))

    state = MainScreenState(run=RunState(agent_loading=True), session=SessionViewState(creating_new_session=True))
    screen = SimpleNamespace(
        is_mounted=True,
        _state=state,
        _set_agent_running=running.append,
        _set_agent_loading=loading.append,
        _set_creating_new_session=creating.append,
        query_one=query_one,
        notify=notify,
        _debug=lambda *_args: None,
    )
    screen._sessions = make_session_handler(screen)
    handler = make_backend_handler(screen)
    handler._agent_load_dialog = None

    asyncio.run(
        handler.finish_transition(
            SessionTransitionResult(
                request_id="clear",
                runtime_session_id="original",
                error=Error(code="session_clear_failed", message="Failed to delete session: boom"),
            )
        )
    )

    assert notifications == [("Warning", "error", "Failed to delete session: boom")]
    assert loading == [False]
    assert creating == [False]
    assert state.session.creating_new_session is False
    assert unlocked == [None]
    assert running == []
    assert flashes == []
    assert errors_added == []
    assert input_bar.retry_mode is False


async def test_successful_noop_releases_the_new_session_ui():
    state = MainScreenState(session=SessionViewState(creating_new_session=True))
    screen = SimpleNamespace(
        is_mounted=True, _state=state, query_one=lambda _cls: SimpleNamespace(locked=False), _debug=lambda *_args: None
    )
    handler = make_backend_handler(screen)
    await handler.finish_transition(SessionTransitionResult(request_id="new", runtime_session_id="original"))
    assert not state.session.creating_new_session
    assert not state.session.restoring_session and state.session.load_owner is None


async def test_new_session_preflight_blocks_concurrent_resume_and_cleans_up_on_failure(tmp_path):
    from chrys.app.tui.screens.main.state import MainScreenServices
    from chrys.foundation.events.bus import EventBus
    from chrys.service.state.store import JsonFileStateStore

    bus = EventBus()
    store = JsonFileStateStore(tmp_path)
    state = MainScreenState()
    notifications: list[str] = []
    entered, release = asyncio.Event(), asyncio.Event()

    async def hold_new(command: SessionNew) -> None:
        entered.set()
        await release.wait()
        command.result = SessionTransitionResult(
            request_id=command.event_id,
            runtime_session_id="original",
            error=Error(code="workspace_primary_missing", message="primary missing"),
        )

    await bus.subscribe(SessionNew, hold_new)
    screen = SimpleNamespace(
        is_mounted=True,
        _state=state,
        _services=MainScreenServices(bus=bus, state_store=store),
        query_one=lambda _cls: SimpleNamespace(locked=False),
        notify=lambda message, **_kwargs: notifications.append(str(message)),
        _debug=lambda *_args: None,
    )
    handler = make_backend_handler(screen)
    screen._events = handler
    sessions = make_session_handler(screen)
    task = asyncio.create_task(sessions.create_new_session())
    try:
        await entered.wait()
        assert state.run.agent_loading is True
        assert state.session.creating_new_session is True
        # Concurrent /resume must be refused while /new holds agent_loading during preflight.
        await sessions.resume_session("missing-id")
        assert state.session.load_owner is None
        assert state.session.restoring_session is False
        release.set()
        await task
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)
    assert state.run.agent_loading is False
    assert state.session.creating_new_session is False
    assert notifications == ["primary missing"]


async def test_uncommitted_finish_transition_preserves_concurrent_restore_loading():
    restore_owner = object()
    state = MainScreenState(
        run=RunState(agent_loading=True),
        session=SessionViewState(restoring_session=True, load_owner=restore_owner),
    )
    notifications: list[str] = []
    screen = SimpleNamespace(
        is_mounted=True,
        _state=state,
        query_one=lambda _cls: SimpleNamespace(locked=False),
        notify=lambda message, **_kwargs: notifications.append(str(message)),
        _debug=lambda *_args: None,
    )
    handler = make_backend_handler(screen)
    await handler.finish_transition(
        SessionTransitionResult(
            request_id="chdir",
            runtime_session_id="original",
            error=Error(code="workspace_change_failed", message="dir failed"),
        )
    )
    assert state.session.load_owner is restore_owner
    assert state.session.restoring_session is True
    assert state.run.agent_loading is True
    assert notifications == ["dir failed"]

    # A committed /new finishing after SessionReady (e.g. after session_start hook)
    # must also preserve a newer /resume that started once SessionReady closed loading.
    await handler.finish_transition(
        SessionTransitionResult(request_id="old-new", committed=True, runtime_session_id="new-session")
    )
    assert state.session.load_owner is restore_owner
    assert state.session.restoring_session is True
    assert state.run.agent_loading is True


def test_try_claim_transition_refuses_overwrite_and_reentry():
    state = MainScreenState()
    changes: list[bool] = []
    state.session.on_transition_change = lambda: changes.append(state.transition_busy)
    token = object()
    claim = state.session.try_claim_transition(token)
    assert claim is not None
    with claim:
        assert state.session.foreground_transition is token
        assert state.transition_busy is True
        assert state.session.try_claim_transition() is None
        assert state.session.try_claim_transition(token) is None
        assert state.session.foreground_transition is token
    assert state.session.foreground_transition is None
    assert state.transition_busy is False
    assert changes == [True, False]

    # A failing UI callback must not leak the claim or mask exceptions on release.
    def boom() -> None:
        raise RuntimeError("ui sync failed")

    state.session.on_transition_change = boom
    claim2 = state.session.try_claim_transition(token)
    assert claim2 is not None
    with claim2:
        assert state.session.foreground_transition is token
    assert state.session.foreground_transition is None
    assert state.transition_busy is False


async def test_slow_session_start_hook_serializes_follow_up_new_clear_resume_and_input(tmp_path):
    """During a slow session_start hook after SessionReady, foreground_transition blocks follow-ups."""
    from chrys.app.tui.screens.main.input_flow import InputFlowController
    from chrys.app.tui.screens.main.state import MainScreenServices
    from chrys.foundation.events.bus import EventBus
    from chrys.service.state.store import JsonFileStateStore
    from tests.support.waiting import wait_for

    bus = EventBus()
    store = JsonFileStateStore(tmp_path)
    state = MainScreenState()
    published_new: list[SessionNew] = []
    published_clear: list[SessionClear] = []
    restored_drafts: list[object] = []
    hook_entered, hook_release = asyncio.Event(), asyncio.Event()

    screen = SimpleNamespace(
        is_mounted=True,
        _state=state,
        _services=MainScreenServices(bus=bus, state_store=store),
        query_one=lambda _cls: SimpleNamespace(locked=False, is_mounted=True),
        notify=lambda *_a, **_k: None,
        _debug=lambda *_args: None,
    )
    handler = make_backend_handler(screen)
    screen._events = handler
    sessions = make_session_handler(screen)

    async def handle_new(command: SessionNew) -> None:
        published_new.append(command)
        # Simulate SessionReady finishing the loading modal while session_start hook still runs.
        handler.set_agent_loading(False)
        state.session.creating_new_session = False
        hook_entered.set()
        await hook_release.wait()
        command.result = SessionTransitionResult(
            request_id=command.event_id,
            committed=True,
            runtime_session_id="new-session",
        )

    async def handle_clear(command: SessionClear) -> None:
        published_clear.append(command)

    await bus.subscribe(SessionNew, handle_new)
    await bus.subscribe(SessionClear, handle_clear)

    async def _noop(*_a, **_k) -> None:
        return None

    flow = InputFlowController(
        state=state,
        services=screen._services,
        view=SimpleNamespace(restore_input_draft=restored_drafts.append),  # type: ignore[arg-type]
        start_worker=lambda fn: fn,
        handle_agent_message=_noop,
        handle_agent_content=_noop,
        handle_error=_noop,
        handle_turn_event=_noop,
        handle_answer_withdrawn=_noop,
        set_agent_running=lambda _v: None,
        set_has_messages=lambda _v: None,
        clear_workspace_marker=lambda: None,
        clear_pending_questions=lambda: None,
        commit_profile_switch_marker=lambda: None,
        post_gc_message=lambda _m: None,
        debug=lambda *_a: None,
        pending_switch=lambda _d: None,
        model_left_out=lambda: None,
        show_error_notice=lambda _e: None,
    )

    task = asyncio.create_task(sessions.create_new_session())
    try:
        await wait_for(lambda: hook_entered.is_set() or task.done())
        assert hook_entered.is_set() and not task.done()
        # SessionReady cleared agent_loading, yet foreground_transition keeps the slot claimed.
        assert state.run.agent_loading is False
        assert state.session.foreground_transition is not None
        assert state.transition_busy is True

        # Follow-up /new, /clear, /resume, submit, and retry are all refused cleanly.
        await sessions.create_new_session()
        await sessions.delete_current_and_new("new-session")
        await sessions.resume_session("missing-id")
        await flow.send_user_message("hello")
        assert flow._begin_retry("continue") is None
        assert len(published_new) == 1
        assert published_clear == []
        assert state.session.restoring_session is False
        assert state.submit.active is False
        assert restored_drafts == ["hello"]

        hook_release.set()
        await task
    finally:
        hook_release.set()
        await asyncio.gather(task, return_exceptions=True)

    assert state.session.foreground_transition is None
    assert state.transition_busy is False


async def test_resume_workflow_session_releases_chat_claim_before_mode_switch(tmp_path, monkeypatch):
    """Resuming a workflow session from chat must release foreground_transition before switching mode."""
    from chrys.app.tui.screens.main import session_handlers as sh_mod
    from chrys.app.tui.screens.main.state import MainScreenServices
    from chrys.foundation.events.bus import EventBus
    from chrys.service.state.store import JsonFileStateStore

    state = MainScreenState()
    observed_claim_on_workflow_open: list[object | None] = []
    workflow_meta = SimpleNamespace(session_id="wf-1", kind="workflow", primary_cwd=str(tmp_path))

    async def fake_lookup(_store, _selector):
        return workflow_meta

    monkeypatch.setattr(sh_mod, "lookup_session", fake_lookup)

    async def restore_workflow(session_id: str, *, open_from_chat: bool = False) -> None:
        assert session_id == "wf-1" and open_from_chat is True
        observed_claim_on_workflow_open.append(state.session.foreground_transition)

    screen = SimpleNamespace(
        is_mounted=True,
        _state=state,
        _services=MainScreenServices(bus=EventBus(), state_store=JsonFileStateStore(tmp_path)),
        app=SimpleNamespace(is_running=True, push_screen=lambda *_a, **_k: None),
        query_one=lambda _cls: SimpleNamespace(
            locked=False,
            is_mounted=True,
            snapshot=dict,
            restore=lambda _s: None,
            start_run=lambda: None,
            show=lambda *_a, **_k: None,
            lock=lambda *_a, **_k: None,
            unlock_and_keep=lambda: None,
            set_clipboard_image_dir=lambda *_a, **_k: None,
            clear_status=lambda: None,
        ),
        notify=lambda *_a, **_k: None,
        _debug=lambda *_a: None,
    )
    handler = make_backend_handler(screen)
    screen._events = handler
    sessions = make_session_handler(screen)
    monkeypatch.setattr(sessions._view, "restore_workflow_session", restore_workflow)

    await sessions.resume_session("wf-1")
    assert observed_claim_on_workflow_open == [None]
    assert state.session.foreground_transition is None


async def test_chdir_cancel_after_agent_load_started_releases_claim_and_loading(tmp_path):
    """Uncommitted /chdir cancel after AgentLoadStarted must still settle and release claim/loading."""
    from chrys.app.tui.screens.main.state import MainScreenServices
    from chrys.app.tui.screens.main.workspace_actions import WorkspaceCallbacks, WorkspaceController
    from chrys.foundation.events.bus import EventBus
    from chrys.foundation.events.types import AgentLoadStarted, WorkspaceChange
    from chrys.service.state.store import JsonFileStateStore
    from tests.support.waiting import wait_for

    bus = EventBus()
    state = MainScreenState()
    entered, release = asyncio.Event(), asyncio.Event()
    notifications: list[str] = []

    screen = SimpleNamespace(
        is_mounted=True,
        _state=state,
        _services=MainScreenServices(bus=bus, state_store=JsonFileStateStore(tmp_path)),
        app=SimpleNamespace(is_running=True, push_screen=lambda *_a, **_k: None),
        query_one=lambda _cls: SimpleNamespace(
            locked=False,
            is_mounted=True,
            snapshot=dict,
            restore=lambda _s: None,
            start_run=lambda: None,
            show=lambda *_a, **_k: None,
            lock=lambda *_a, **_k: None,
            unlock_and_keep=lambda: None,
            set_clipboard_image_dir=lambda *_a, **_k: None,
            clear_status=lambda: None,
        ),
        notify=lambda message, **_kwargs: notifications.append(str(message)),
        _debug=lambda *_args: None,
    )
    handler = make_backend_handler(screen)
    handler._agent_load_dialog = None

    async def start_then_wait(command: WorkspaceChange) -> None:
        await handler.on_agent_load_started(AgentLoadStarted(operation="workspace_change"))
        entered.set()
        try:
            await release.wait()
        except asyncio.CancelledError:
            command.result = SessionTransitionResult(
                request_id=command.event_id,
                runtime_session_id="original",
                error=Error(code="workspace_change_cancelled", message="cancelled"),
            )
            raise

    await bus.subscribe(WorkspaceChange, start_then_wait)
    controller = WorkspaceController(
        state=state,
        services=screen._services,
        view=SimpleNamespace(is_attached=True, notify=lambda *_a, **_k: None),  # type: ignore[arg-type]
        callbacks=WorkspaceCallbacks(
            start_worker=lambda fn: fn,
            debug=lambda *_a: None,
            finish_transition=handler.finish_transition,
        ),
    )
    target = tmp_path / "dest"
    target.mkdir()
    task = asyncio.create_task(controller.apply_chdir(str(target)))
    try:
        await wait_for(lambda: entered.is_set() or task.done())
        assert entered.is_set() and not task.done()
        assert state.run.agent_loading is True
        assert state.session.foreground_transition is not None
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)

    assert state.session.foreground_transition is None
    assert state.run.agent_loading is False
    assert state.transition_busy is False
    assert notifications == ["cancelled"]


async def test_restore_agent_load_started_preserves_attempt_owner_across_precommit_failure_and_cancel(tmp_path):
    """AgentLoadStarted(restore) must keep the restore attempt as load_owner so failure/cancel cleans up."""
    from chrys.app.tui.screens.main.state import MainScreenServices
    from chrys.foundation.events.bus import EventBus
    from chrys.foundation.events.types import AgentLoadStarted, Error, SessionRestore
    from chrys.service.state.store import JsonFileStateStore
    from tests.support.waiting import wait_for

    bus = EventBus()
    store = JsonFileStateStore(tmp_path)
    state = MainScreenState()
    state.runtime.main_usage_source_id = "original-session"
    clipboard_dirs: list[object] = []
    entered, release = asyncio.Event(), asyncio.Event()
    mode = "fail"
    published: list[SessionRestore] = []

    screen = SimpleNamespace(
        is_mounted=True,
        _state=state,
        _services=MainScreenServices(bus=bus, state_store=store),
        query_one=lambda _cls: SimpleNamespace(
            locked=False,
            is_mounted=True,
            snapshot=dict,
            start_run=lambda: None,
            show=lambda *_a, **_k: None,
            restore_snapshot=lambda *_a, **_k: None,
            set_clipboard_image_dir=clipboard_dirs.append,
            focus_input=lambda: None,
        ),
        app=SimpleNamespace(push_screen=lambda *_a, **_k: None),
        notify=lambda *_a, **_k: None,
        _debug=lambda *_args: None,
    )
    handler = make_backend_handler(screen)
    screen._events = handler
    sessions = make_session_handler(screen)

    async def handle_restore(command: SessionRestore) -> None:
        published.append(command)
        await handler.on_agent_load_started(AgentLoadStarted(operation="restore", session_id=command.session_id))
        if mode == "fail":
            # Pre-commit build failure without AgentLoadFailed: original runtime survives.
            command.result = SessionTransitionResult(
                request_id=command.event_id,
                committed=False,
                runtime_session_id="original-session",
                error=Error(code="session_restore_failed", message="build failed"),
            )
            return
        if mode == "cancel":
            entered.set()
            try:
                await release.wait()
            except asyncio.CancelledError:
                command.result = SessionTransitionResult(
                    request_id=command.event_id,
                    committed=False,
                    runtime_session_id="original-session",
                    error=Error(code="session_restore_cancelled", message="cancelled"),
                )
                raise
        command.result = SessionTransitionResult(
            request_id=command.event_id,
            committed=True,
            runtime_session_id=command.session_id,
        )

    await bus.subscribe(SessionRestore, handle_restore)

    # 1. Pre-commit build failure must clear load_owner & restoring_session and restore clipboard dir.
    await sessions.do_session_restore("target-1", primary_cwd=str(tmp_path))
    assert state.session.load_owner is None
    assert state.session.restoring_session is False
    assert state.session.foreground_transition is None
    assert state.run.agent_loading is False
    assert clipboard_dirs[-1] == store.session_dir("original-session") / "attachments" / "clipboard"

    # 2. Cancel after AgentLoadStarted must also clear load_owner & restoring_session.
    mode = "cancel"
    task = asyncio.create_task(sessions.do_session_restore("target-2", primary_cwd=str(tmp_path)))
    try:
        await wait_for(lambda: entered.is_set() or task.done())
        assert entered.is_set() and not task.done()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)
    assert state.session.load_owner is None
    assert state.session.restoring_session is False
    assert state.session.foreground_transition is None
    assert state.run.agent_loading is False

    # 3. Pre-commit build failure with no prior session installed clears clipboard dir to None.
    state.runtime.main_usage_source_id = ""
    mode = "fail"
    await sessions.do_session_restore("target-empty", primary_cwd=str(tmp_path))
    assert state.session.load_owner is None
    assert state.session.foreground_transition is None
    assert clipboard_dirs[-1] is None

    # 4. An immediate follow-up restore must not be blocked by stale load ownership.
    state.runtime.main_usage_source_id = "original-session"
    mode = "ok"
    await sessions.do_session_restore("target-3", primary_cwd=str(tmp_path))
    assert [cmd.session_id for cmd in published] == ["target-1", "target-2", "target-empty", "target-3"]
    assert state.session.load_owner is None
    assert state.session.foreground_transition is None


async def test_startup_restore_holds_foreground_transition_until_settled(tmp_path):
    """Startup --session restore also holds foreground_transition until its command settles."""
    from chrys.app.tui.screens.main.state import MainScreenServices
    from chrys.foundation.events.bus import EventBus
    from chrys.foundation.events.types import SessionRestore
    from chrys.service.state.store import JsonFileStateStore
    from tests.support.waiting import wait_for

    bus = EventBus()
    store = JsonFileStateStore(tmp_path)
    state = MainScreenState(run=RunState(agent_loading=True))
    hook_entered, hook_release = asyncio.Event(), asyncio.Event()

    async def begin_session_restore_load(_session_id: str) -> None:
        return None

    screen = SimpleNamespace(
        is_mounted=True,
        _state=state,
        _services=MainScreenServices(bus=bus, state_store=store),
        _events=SimpleNamespace(begin_session_restore_load=begin_session_restore_load),
    )
    sessions = make_session_handler(screen)

    async def handle_restore(command: SessionRestore) -> None:
        # Simulate history replay ending agent_loading while session_restored hook still runs.
        state.run.agent_loading = False
        hook_entered.set()
        await hook_release.wait()
        command.result = SessionTransitionResult(
            request_id=command.event_id,
            committed=True,
            runtime_session_id="startup-session",
        )

    await bus.subscribe(SessionRestore, handle_restore)
    task = asyncio.create_task(
        sessions.do_session_restore("startup-session", allow_while_loading=True, primary_cwd=str(tmp_path))
    )
    try:
        await wait_for(lambda: hook_entered.is_set() or task.done())
        assert hook_entered.is_set() and not task.done()
        assert state.run.agent_loading is False
        assert state.session.foreground_transition is not None
        assert state.transition_busy is True
        hook_release.set()
        result = await task
    finally:
        hook_release.set()
        await asyncio.gather(task, return_exceptions=True)

    assert isinstance(result, SessionTransitionResult) and result.committed
    assert state.session.foreground_transition is None
    assert state.transition_busy is False


def test_navigation_and_suggestions_respect_transition_busy_vs_agent_loading(tmp_path):
    """During a post-modal slow hook, read-only navigation works while mutating actions and suggestions wait."""
    from chrys.app.tui.screens.main.navigation import CLEAR_SESSION_TITLE, MainNavigationController
    from chrys.app.tui.screens.main.state import MainScreenServices
    from chrys.app.tui.screens.main.suggestions import SuggestionCallbacks, SuggestionHandler
    from chrys.app.tui.widgets.chrome.commands import SlashCommandDef
    from chrys.foundation.events.bus import EventBus
    from chrys.service.state.store import JsonFileStateStore

    state = MainScreenState()
    services = MainScreenServices(bus=EventBus(), state_store=JsonFileStateStore(tmp_path))
    nav_calls: list[str] = []

    async def _noop(*_a, **_k) -> None:
        return None

    nav = MainNavigationController(
        services=services,
        view=SimpleNamespace(  # type: ignore[arg-type]
            open_log_viewer=lambda: nav_calls.append("logs"),
            toggle_sidebar=lambda: nav_calls.append("sidebar"),
            open_sessions_screen=lambda *_a, **_k: nav_calls.append("sessions"),
            current_session_id=lambda: "sid-1",
            open_confirm_dialog=lambda *_a, **_k: nav_calls.append("confirm"),
            notify=lambda *_a, **_k: nav_calls.append("notify"),
        ),
        is_agent_loading=lambda: state.run.agent_loading,
        is_transition_busy=lambda: state.transition_busy,
        is_agent_running=lambda: False,
        is_submit_pending=lambda: False,
        is_workflow_mode=lambda: False,
        has_messages=lambda: True,
        is_dashboard_visible=lambda: False,
        set_interrupt_confirm_active=lambda _v: None,
        publish_interrupt=lambda: None,
        dismiss_suggestions=lambda: False,
        cancel_pending_injection=lambda: False,
        delete_current_and_new=_noop,
        restore_session=_noop,
        flush_notifications=_noop,
        start_worker=lambda fn: fn,
        debug=lambda *_a: None,
    )

    input_values: list[str] = ["/"]
    executed: list[str] = []
    updated_disabled: list[set[str] | None] = []
    suggestions = SuggestionHandler(
        state=state,
        services=services,
        view=SimpleNamespace(  # type: ignore[arg-type]
            is_attached=False,
            input_value=lambda: input_values[-1],
            consume_suggestion_input=lambda: input_values.append(""),
            hide_suggestions=lambda: None,
            show_suggestions=lambda *_a, **_k: executed.append("show"),
            update_suggestions=lambda _items, *, disabled=None, **_k: updated_disabled.append(disabled),
        ),
        command_actions=SimpleNamespace(),  # type: ignore[arg-type]
        callbacks=SuggestionCallbacks(
            notify_warning=lambda *_a: None,
            start_worker=lambda fn: fn,
            submit_user_text=lambda t: executed.append(f"submit:{t}"),
            start_agent_profile_switch=lambda a: executed.append(f"agent:{a}"),
            start_model_profile_switch=lambda m: executed.append(f"model:{m}"),
        ),
        buddy_view=SimpleNamespace(),  # type: ignore[arg-type]
    )
    suggestions._slash_commands = [
        SlashCommandDef(
            name="clear", description=CLEAR_SESSION_TITLE.bind(), action=lambda _a: executed.append("clear")
        )
    ]

    claim = state.session.try_claim_transition(object())
    assert claim is not None
    with claim:
        # Read-only navigation remains usable once the loading modal closed.
        nav.show_log_viewer()
        nav.toggle_sidebar()
        assert nav_calls == ["logs", "sidebar"]
        # Mutating/trajectory navigation stays gated while the foreground transition settles.
        nav.sessions()
        nav.clear_session()
        assert nav.can_toggle_trajectory_dashboard() is False
        assert nav_calls == ["logs", "sidebar"]
        # Suggestions do not open #/$ pickers or clear/execute commands while transition_busy.
        assert suggestions._disabled_commands() == {"clear"}
        suggestions.on_agent_triggered()
        suggestions.on_model_triggered()
        suggestions.on_suggestion_selected("commands", "clear", execute=True)
        suggestions.on_suggestion_selected("agents", "Code", execute=True)
        suggestions.on_suggestion_selected("models", "fast", execute=True)
        assert executed == []
        assert input_values == ["/"]
        # An open "/" command list stays disabled during the hook and re-enables on release.
        suggestions._suggestion_mode = "commands"
        suggestions.refresh_command_availability()
        assert updated_disabled[-1] == {"clear"}

    assert nav.can_toggle_trajectory_dashboard() is True
    assert suggestions._disabled_commands() == set()
    suggestions.refresh_command_availability()
    assert updated_disabled[-1] == set()

    # InputBar does not swallow "!" into a dropped ShellModeRequested while agent_loading/transition_busy is True.
    from chrys.app.tui.widgets.chrome.input_bar import InputBar

    bar = InputBar()
    bar.set_reactive(InputBar.agent_running, False)
    bar.set_reactive(InputBar.agent_loading, True)
    assert bar._request_shell_mode() is False


async def test_chdir_failure_preserves_same_session_settings_reload_load_dialog(tmp_path):
    """A failing /chdir must not close a loading dialog owned by a same-session SettingsReload."""
    from chrys.app.tui.screens.main.state import MainScreenServices
    from chrys.app.tui.screens.main.workspace_actions import WorkspaceCallbacks, WorkspaceController
    from chrys.foundation.events.bus import EventBus
    from chrys.foundation.events.types import AgentLoadStarted, Error, WorkspaceChange
    from chrys.service.state.store import JsonFileStateStore

    bus = EventBus()
    store = JsonFileStateStore(tmp_path)
    state = MainScreenState()
    state.runtime.main_usage_source_id = "same-session"
    notifications: list[str] = []
    settings_reload_owner: list[object | None] = []

    screen = SimpleNamespace(
        is_mounted=True,
        _state=state,
        _services=MainScreenServices(bus=bus, state_store=store),
        query_one=lambda _cls: SimpleNamespace(
            locked=False,
            is_mounted=True,
            snapshot=dict,
            start_run=lambda: None,
            show=lambda *_a, **_k: None,
            restore_snapshot=lambda *_a, **_k: None,
            set_clipboard_image_dir=lambda *_a, **_k: None,
            focus_input=lambda: None,
        ),
        app=SimpleNamespace(push_screen=lambda *_a, **_k: None),
        notify=lambda message, **_k: notifications.append(str(message)),
        _debug=lambda *_args: None,
    )
    handler = make_backend_handler(screen)
    handler._agent_load_dialog = None

    async def fail_after_settings_reload(command: WorkspaceChange) -> None:
        # While /chdir is checking the destination asynchronously, a same-session SettingsReload opens a load dialog.
        await handler.on_agent_load_started(AgentLoadStarted(operation="settings_reload"))
        settings_reload_owner.append(state.session.load_owner)
        command.result = SessionTransitionResult(
            request_id=command.event_id,
            committed=False,
            runtime_session_id="same-session",
            error=Error(code="workspace_change_failed", message="dir unavailable"),
        )

    await bus.subscribe(WorkspaceChange, fail_after_settings_reload)
    controller = WorkspaceController(
        state=state,
        services=screen._services,
        view=SimpleNamespace(is_attached=True, notify=lambda *_a, **_k: None),  # type: ignore[arg-type]
        callbacks=WorkspaceCallbacks(
            start_worker=lambda fn: fn,
            debug=lambda *_a: None,
            finish_transition=handler.finish_transition,
        ),
    )
    target = tmp_path / "dest"
    target.mkdir()
    await controller.apply_chdir(str(target))

    assert settings_reload_owner and settings_reload_owner[0] is not None
    assert state.session.load_owner is settings_reload_owner[0]
    assert state.run.agent_loading is True
    assert state.session.foreground_transition is None
    assert notifications == ["dir unavailable"]


async def test_settings_reload_superseding_resume_lookup_does_not_leave_ui_blocked(tmp_path, monkeypatch):
    """If SettingsReload overtakes /resume during slow disk lookup, UI unblocks as soon as reload finishes."""
    from chrys.app.tui.screens.main import session_handlers as sh_mod
    from chrys.app.tui.screens.main.state import MainScreenServices
    from chrys.foundation.events.bus import EventBus
    from chrys.foundation.events.types import AgentLoadStarted, SessionRestore
    from chrys.service.state.store import JsonFileStateStore
    from tests.support.waiting import wait_for

    bus = EventBus()
    store = JsonFileStateStore(tmp_path)
    state = MainScreenState()
    lookup_entered, lookup_release = asyncio.Event(), asyncio.Event()
    published: list[SessionRestore] = []

    async def handle_restore(command: SessionRestore) -> None:
        published.append(command)

    await bus.subscribe(SessionRestore, handle_restore)

    async def slow_lookup(_store, _selector):
        lookup_entered.set()
        await lookup_release.wait()
        return SimpleNamespace(session_id="stale-session", kind="chat", primary_cwd=str(tmp_path))

    monkeypatch.setattr(sh_mod, "lookup_session", slow_lookup)

    screen = SimpleNamespace(
        is_mounted=True,
        _state=state,
        _services=MainScreenServices(bus=bus, state_store=store),
        query_one=lambda _cls: SimpleNamespace(
            locked=False,
            is_mounted=True,
            snapshot=dict,
            start_run=lambda: None,
            show=lambda *_a, **_k: None,
            restore_snapshot=lambda *_a, **_k: None,
            set_clipboard_image_dir=lambda *_a, **_k: None,
            focus_input=lambda: None,
        ),
        app=SimpleNamespace(push_screen=lambda *_a, **_k: None),
        notify=lambda *_a, **_k: None,
        _debug=lambda *_args: None,
    )
    handler = make_backend_handler(screen)
    screen._events = handler
    sessions = make_session_handler(screen)

    task = asyncio.create_task(sessions.resume_session("stale-session"))
    try:
        await wait_for(lambda: lookup_entered.is_set() or task.done())
        assert lookup_entered.is_set() and not task.done()
        assert state.session.foreground_transition is None

        # A settings reload overtakes the lookup modal and finishes before disk lookup returns.
        await handler.on_agent_load_started(AgentLoadStarted(operation="settings_reload"))
        handler.finish_agent_load()
        assert state.run.agent_loading is False
        assert state.session.foreground_transition is None
        assert state.transition_busy is False

        lookup_release.set()
        await task
    finally:
        lookup_release.set()
        await asyncio.gather(task, return_exceptions=True)

    assert published == []
    assert state.session.foreground_transition is None
    assert state.transition_busy is False
