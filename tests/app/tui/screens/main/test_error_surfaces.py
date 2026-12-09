# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for on_error / on_warning user-visible surfaces: modals, toasts and prompt restore."""

from __future__ import annotations

import asyncio
from collections.abc import Coroutine
from dataclasses import dataclass, field, replace
from datetime import timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import create_autospec

import pytest
from textual.widgets import Button, Static

from chrys.app.tui.i18n import LocaleController
from chrys.app.tui.screens.dialogs.agent_load import AgentLoadDialog
from chrys.app.tui.screens.dialogs.confirm import ConfirmDialog
from chrys.app.tui.screens.main.event_handlers import (
    _UNKNOWN_ERROR,
    BackendEventHandler,
    _WarningDedupeKey,
)
from chrys.app.tui.screens.main.state import MainScreenState, RunState, SessionViewState, SubmitKind
from chrys.app.tui.support.gc_freeze import (
    GcAbsorbReason,
    GcAbsorbRequested,
)
from chrys.app.tui.widgets.chat.live_process_row import LiveProcessRow
from chrys.app.tui.widgets.chat.messages import ERROR_RETRY_ACTION, ErrorMessage, InterruptedMessage, UserMessage
from chrys.app.tui.widgets.chat.panel import ChatPanel
from chrys.app.tui.widgets.chat.process_block import ProcessBlock
from chrys.app.tui.widgets.chat.tool_call import ToolGroup
from chrys.app.tui.widgets.chat.waiting_row import WaitingRow
from chrys.app.tui.widgets.chrome.input_bar import ChatDraft, InputBar
from chrys.app.tui.widgets.chrome.prompt_draft import ShortcutIntent
from chrys.foundation.branding import APP_DISPLAY_NAME
from chrys.foundation.config.settings import Settings
from chrys.foundation.events.types import (
    AgentLoadFailed,
    Error,
    Warning,
)
from chrys.foundation.i18n import Localizer, MessageRef
from chrys.foundation.models.workspace import Workspace
from chrys.foundation.text.draft_references import EMPTY_REFERENCES, DraftReferences
from chrys.foundation.tool_kinds import KIND_FILESYSTEM_READ
from chrys.kernel import Content, Message
from chrys.orchestration.engine.workspaces import LeaveConfirmationRequired
from chrys.service.workspaces import registry as workspace_registry
from tests.support.event_capture import capture_events
from tests.support.tui_helpers import (
    ChatPanelApp,
    fake_session_title,
    main_screen_state_at,
    make_backend_handler,
    make_session_handler,
    status_text,
)
from tests.support.waiting import ENGINE_TURN_TIMEOUT, wait_for
from tests.support.workspace_registry import registry_disk_full


def test_session_in_use_error_uses_modal_not_chat_or_status() -> None:
    """Session ownership conflicts should be modal-only, not chat/status noise."""

    pushed: list[object] = []
    debug_calls: list[tuple[str, str]] = []
    running: list[bool] = []

    def query_one(_cls: object) -> object:
        raise AssertionError("session_in_use should not query chat, status, or input widgets")

    def push_screen(dialog: object) -> None:
        pushed.append(dialog)

    def set_agent_running(value: bool) -> None:
        running.append(value)

    def debug(key: str, msg: str) -> None:
        debug_calls.append((key, msg))

    restoring: list[bool] = []
    screen = SimpleNamespace(
        is_mounted=True,
        _state=MainScreenState(session=SessionViewState(restoring_session=True)),
        _set_restoring_session=restoring.append,
        app=SimpleNamespace(push_screen=push_screen),
        _set_agent_running=set_agent_running,
        query_one=query_one,
        _debug=debug,
    )
    handler = make_backend_handler(screen)
    handler._agent_load_dialog = None

    message = f"Session '40d9a0483e08' is already open in another {APP_DISPLAY_NAME} instance (pid=47219)."
    asyncio.run(handler.on_error(Error(code="session_in_use", message=message)))

    assert screen._state.session.restoring_session is False
    assert restoring == [False]
    assert running == [False]
    assert len(pushed) == 1
    dialog = pushed[0]
    assert isinstance(dialog, ConfirmDialog)
    assert dialog._title == "Session In Use"
    assert dialog._message.plain == f"Session Already Open\n\n{message}"
    assert dialog._message.spans[0].start == 0
    assert dialog._message.spans[0].end == len("Session Already Open")
    assert str(dialog._message.spans[0].style) == "bold"
    assert dialog._confirm_label == "OK"
    assert dialog._cancel_label is None
    assert dialog._confirm_variant == "warning"
    assert dialog.has_class("-warning-border")
    assert debug_calls and debug_calls[0][0] == "Error"


@pytest.mark.parametrize("code", ["hosted_web_tools_preferred", "workspace_membership_write_failed"])
def test_hosted_web_warning_uses_modal_once_per_configuration(code: str) -> None:
    """A capability handover reaches the user as a modal, and only once per configuration."""

    pushed: list[object] = []
    debug_calls: list[tuple[str, str]] = []
    notified: list[object] = []

    def push_screen(dialog: object) -> None:
        pushed.append(dialog)

    def notify(*args: object, **kwargs: object) -> None:
        notified.append((args, kwargs))

    def debug(key: str, message: str) -> None:
        debug_calls.append((key, message))

    screen = SimpleNamespace(
        is_mounted=True,
        app=SimpleNamespace(push_screen=push_screen),
        notify=notify,
        _debug=debug,
    )
    handler = make_backend_handler(screen)
    engine = SimpleNamespace(session_generation=1)
    handler._services.engine_provider = lambda: engine
    event = Warning(
        code=code,
        message="Provider-hosted web tools own local web_search; model profile test-id",
        session_id="session-1",
    )

    asyncio.run(handler.on_warning(event))

    assert len(pushed) == 1
    dialog = pushed[0]
    assert isinstance(dialog, ConfirmDialog)
    assert dialog._confirm_label == "OK"
    assert dialog._cancel_label is None
    assert dialog._confirm_variant == "warning"
    assert dialog.has_class("-warning-border")
    assert notified == []
    assert debug_calls and debug_calls[0][0] == "Warning"

    # Rebuilding the same configuration must not notify twice.
    asyncio.run(handler.on_warning(event))
    assert len(pushed) == 1

    # A new chat session with the same model configuration is still the same notice.
    asyncio.run(handler.on_warning(replace(event, session_id="session-2")))
    assert len(pushed) == (1 if code == "hosted_web_tools_preferred" else 2)

    # Reopening the same session starts another warning cycle; capability ownership remains global.
    engine.session_generation += 1
    asyncio.run(handler.on_warning(event))
    assert len(pushed) == (1 if code == "hosted_web_tools_preferred" else 3)

    # A different configuration is a new notice.
    asyncio.run(handler.on_warning(replace(event, message="...; model profile other-id")))
    assert len(pushed) == (2 if code == "hosted_web_tools_preferred" else 4)


@pytest.mark.parametrize("code", ["session_in_use", "workspace_leave_confirmation_required"])
def test_restore_refusal_dismisses_active_load_modal(code: str) -> None:
    """A restore refusal closes loading UI before showing its error."""

    pushed: list[object] = []
    debug_calls: list[tuple[str, str]] = []
    running: list[bool] = []
    loading: list[bool] = []
    notifications: list[str] = []
    status_snapshot = {"visible": True, "flash": None, "status": "Idle"}
    status_restores: list[dict[str, object]] = []

    class _FakeDialog:
        def __init__(self) -> None:
            self.dismissed = False
            self.result_calls: list[tuple[bool, str, bool]] = []

        def request_dismiss(self) -> None:
            self.dismissed = True

        def set_result(self, success: bool, message: str, allow_esc: bool = False) -> None:
            self.result_calls.append((success, message, allow_esc))

    class _FakeStatusBar:
        def restore(self, state: dict[str, object]) -> None:
            status_restores.append(state)

    def query_one(cls: object) -> object:
        if cls.__name__ == "StatusBar":
            return _FakeStatusBar()
        if cls.__name__ == "InputBar":
            return SimpleNamespace(locked=False, unlock_and_keep=lambda: None)
        raise AssertionError(f"unexpected query_one({cls.__name__})")

    def push_screen(dialog: object) -> None:
        pushed.append(dialog)

    def debug(key: str, msg: str) -> None:
        debug_calls.append((key, msg))

    fake_dialog = _FakeDialog()
    restoring: list[bool] = []
    screen = SimpleNamespace(
        is_mounted=True,
        _state=MainScreenState(run=RunState(agent_loading=True), session=SessionViewState(restoring_session=True)),
        _set_restoring_session=restoring.append,
        app=SimpleNamespace(push_screen=push_screen),
        _set_agent_running=running.append,
        _set_agent_loading=loading.append,
        query_one=query_one,
        notify=lambda message, **_kwargs: notifications.append(message),
        _debug=debug,
    )
    handler = make_backend_handler(screen)
    handler._agent_load_dialog = fake_dialog
    handler._agent_load_status_snapshot = status_snapshot

    from chrys.foundation.events.types import SessionTransitionResult

    message = f"Session '40d9a0483e08' is already open in another {APP_DISPLAY_NAME} instance (pid=47219)."
    if code == "session_in_use":
        event = Error(code=code, message=message)
        asyncio.run(handler.on_error(event))
    else:
        error = LeaveConfirmationRequired()
        event = Error(code=code, message=str(error), display_message=error.display_message)
        asyncio.run(
            handler.finish_transition(
                SessionTransitionResult(request_id="restore", runtime_session_id="current", error=event)
            )
        )

    assert screen._state.session.restoring_session is False
    assert restoring == [False]
    assert fake_dialog.dismissed is True
    assert fake_dialog.result_calls == []
    assert handler._agent_load_dialog is None
    assert loading == [False]
    assert status_restores == [status_snapshot]
    if code == "session_in_use":
        assert running == [False]
        assert len(pushed) == 1
        assert isinstance(pushed[0], ConfirmDialog)
        assert debug_calls and debug_calls[0][0] == "Error"
    else:
        assert pushed == []
        assert notifications == [event.message]


def test_session_fork_error_uses_notification_without_retry_mode() -> None:
    flashes: list[tuple[str, bool]] = []
    notifications: list[tuple[str, str, str]] = []
    unlocked: list[None] = []
    running: list[bool] = []
    loading: list[bool] = []
    debug_calls: list[tuple[str, str]] = []

    class _FakeStatusBar:
        def flash(self, message: str, *, error: bool = False) -> None:
            flashes.append((message, error))

    class _FakeInputBar(_RestorableDraftFake):
        locked = True
        retry_mode = False

        def unlock_and_keep(self) -> None:
            self.locked = False
            unlocked.append(None)

    input_bar = _FakeInputBar()

    def query_one(cls: type) -> object:
        if cls.__name__ == "StatusBar":
            return _FakeStatusBar()
        if cls.__name__ == "InputBar":
            return input_bar
        raise AssertionError(f"unexpected query_one({cls.__name__})")

    def notify(message: str, *, title: str, severity: str, **_kwargs: object) -> None:
        notifications.append((title, severity, message))

    restoring: list[bool] = []
    screen = SimpleNamespace(
        is_mounted=True,
        _state=MainScreenState(run=RunState(agent_running=True), session=SessionViewState(restoring_session=True)),
        _set_restoring_session=restoring.append,
        _set_agent_running=running.append,
        _set_agent_loading=loading.append,
        query_one=query_one,
        notify=notify,
        _debug=lambda key, value: debug_calls.append((key, value)),
    )
    screen._sessions = make_session_handler(screen)
    handler = make_backend_handler(screen)
    handler._agent_load_dialog = None

    asyncio.run(handler.on_error(Error(code="session_fork_empty", message="Cannot fork an empty session.")))

    assert screen._state.session.restoring_session is False
    assert restoring == [False]
    assert running == []
    assert loading == [False]
    assert [(status_text(message), error) for message, error in flashes] == [
        ("Fork: Cannot fork an empty session.", False)
    ]
    assert notifications == [("Fork", "warning", "Cannot fork an empty session.")]
    assert unlocked == [None]
    assert input_bar.retry_mode is False
    assert debug_calls == [("Error", "[session_fork_empty] Cannot fork an empty session.")]


def _make_screen_for_image_rejection(
    *, text: str, cwd: str | None = None
) -> tuple[SimpleNamespace, SimpleNamespace, list[object], list[bool]]:
    class _FakeInputBar(_RestorableDraftFake):
        def __init__(self) -> None:
            self.value = ""
            self.locked = True
            self.unlocked = False

        def unlock_and_keep(self) -> None:
            self.locked = False
            self.unlocked = True

    input_bar = _FakeInputBar()
    pushed: list[object] = []
    callbacks: list[object | None] = []
    running: list[bool] = []

    class _FakeApp:
        def push_screen(self, screen: object, callback: object | None = None) -> None:
            pushed.append(screen)
            callbacks.append(callback)

    def query_one(cls: object) -> object:
        if cls.__name__ == "InputBar":
            return input_bar
        raise AssertionError(f"unexpected query_one({cls.__name__})")

    state = MainScreenState() if cwd is None else main_screen_state_at(cwd)
    state.submit.begin(text)
    screen = SimpleNamespace(
        is_mounted=True,
        _state=state,
        app=_FakeApp(),
        _pushed_callbacks=callbacks,
        _set_agent_running=running.append,
        query_one=query_one,
        _debug=lambda *_args: None,
    )
    return screen, input_bar, pushed, running


def test_image_attachment_error_from_backend_uses_modal_and_restores_prompt() -> None:
    screen, input_bar, pushed, running = _make_screen_for_image_rejection(text="describe @shot.png")
    handler = make_backend_handler(screen)
    handler._agent_load_dialog = None

    _refuse_during_submit(
        handler,
        handler.on_error(
            Error(
                code="vision_unsupported",
                message='The active model profile "Model" does not support image input.',
            )
        ),
    )

    assert handler._state.submit.blocked is True
    assert running == []
    assert input_bar.value == "describe @shot.png"
    assert input_bar.unlocked is True
    assert len(pushed) == 1
    dialog = pushed[0]
    assert dialog._title == "Image Input Not Available"
    assert "does not support image input" in dialog._message
    assert screen._pushed_callbacks[0] is not None


def test_image_rejection_dialog_action_rewrites_image_mentions_to_paths(tmp_path: Path) -> None:
    first = tmp_path / "shot.png"
    second = tmp_path / "screen two.jpg"
    text = f'inspect @{first.name} and @"{second}" but keep @notes.txt'
    screen, input_bar, pushed, running = _make_screen_for_image_rejection(text=text, cwd=str(tmp_path))
    handler = make_backend_handler(screen)
    handler._agent_load_dialog = None

    _refuse_during_submit(
        handler,
        handler.on_error(
            Error(
                code="vision_unsupported",
                message='The active model profile "Model" does not support image input.',
            )
        ),
    )

    from chrys.app.tui.screens.dialogs.vision_unsupported import USE_IMAGE_PATHS_RESULT

    callback = screen._pushed_callbacks[0]
    assert callback is not None
    callback(USE_IMAGE_PATHS_RESULT)

    assert running == []
    assert input_bar.value == f"inspect {first} and {second} but keep @notes.txt"
    assert len(pushed) == 1
    dialog = pushed[0]
    assert dialog._show_path_action is True


def test_image_attachment_timeout_error_uses_modal_and_restores_prompt() -> None:
    screen, input_bar, pushed, running = _make_screen_for_image_rejection(text="describe @huge.png")
    handler = make_backend_handler(screen)
    handler._agent_load_dialog = None
    message = (
        "We couldn't attach this image.\n\n"
        "- @huge.png: Image preparation took longer than 1 second. "
        "Resize oversized images or send fewer images, then try again."
    )

    _refuse_during_submit(handler, handler.on_error(Error(code="image_attachment_error", message=message)))

    assert handler._state.submit.blocked is True
    assert running == []
    assert input_bar.value == "describe @huge.png"
    assert input_bar.unlocked is True
    assert len(pushed) == 1
    dialog = pushed[0]
    assert dialog._title == "Image Not Attached"
    assert "Image preparation took longer than 1 second" in dialog._message


def _refuse_during_submit(handler: BackendEventHandler, delivery: Coroutine[Any, Any, None]) -> None:
    """Deliver *delivery* as the backend refuses a submit: inside the submit's own publish."""

    async def publish() -> None:
        handler._state.submit.publish_from_current_task()
        await delivery

    asyncio.run(publish())


def _blocked_prompt_state() -> MainScreenState:
    """A submit still being admitted while its user bubble renders."""
    state = MainScreenState()
    state.submit.begin("blocked prompt")
    state.render_gate.begin()
    return state


def test_pending_turn_error_leaves_the_draft_for_the_sender_without_inline_retry_action() -> None:
    class _FakeStatusBar:
        def flash(self, _message: str, *, error: bool = False) -> None:
            assert error is True

    class _FakeChatPanel:
        async def add_error_notice(self, message: str, *, action_label: MessageRef | str | None = None) -> None:
            chat_errors.append((message, action_label))

    chat_errors: list[tuple[str, MessageRef | str | None]] = []
    running: list[bool] = []

    def query_one(cls: object) -> object:
        if cls.__name__ == "StatusBar":
            return _FakeStatusBar()
        if cls.__name__ == "ChatPanel":
            return _FakeChatPanel()
        raise AssertionError(f"unexpected query_one({cls.__name__})")

    screen = SimpleNamespace(
        is_mounted=True,
        _state=_blocked_prompt_state(),
        _set_agent_running=running.append,
        query_one=query_one,
        _debug=lambda *_args: None,
    )
    handler = make_backend_handler(screen)
    handler._agent_load_dialog = None

    _refuse_during_submit(handler, handler.on_error(Error(code="hook_blocked", message="Prompt denied")))

    assert handler._state.submit.blocked is True
    assert running == []
    assert handler._state.submit.returned is False
    assert chat_errors == [("Prompt denied", None)]


async def test_a_hook_rejection_leaves_the_crash_recovered_turn_expanded() -> None:
    class _StatusBar:
        def flash(self, _message: MessageRef | str, *, error: bool = False) -> None:
            assert error

    history = [
        Message("user", [Content.from_text("The recovered prompt")]).to_dict(),
        Message(
            "assistant",
            [Content.from_function_call(call_id="c1", name="read_file", arguments="{}")],
        ).to_dict(),
        Message("tool", [Content.from_function_result(call_id="c1", result="ok")]).to_dict(),
    ]
    async with ChatPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(ChatPanel)
        await panel.replay_history(history, recovered_from_sidecar=True)
        await panel.wait_replay_complete()
        steps = panel.query_one(ToolGroup)
        assert steps.display and not panel.query(ProcessBlock)

        state = _blocked_prompt_state()
        widgets = {"ChatPanel": panel, "StatusBar": _StatusBar()}
        screen = SimpleNamespace(is_mounted=True, _state=state, query_one=lambda cls: widgets[cls.__name__])
        handler = make_backend_handler(screen)
        state.submit.publish_from_current_task()
        await handler.on_error(Error(code="hook_blocked", message="Prompt denied"))

        assert state.submit.blocked
        assert [prompt.text for prompt in panel.query(UserMessage)] == ["The recovered prompt"]
        notice = panel.query_one(ErrorMessage)
        assert notice._text == "Prompt denied" and not notice.query(".status-action-btn")
        assert panel.transcript_entry_after(steps) is notice
        assert steps.display and not panel.query(ProcessBlock)


@pytest.mark.parametrize("previous", ["crash-recovered", "crash-recovered-during-tool", "interrupted", "running"])
async def test_error_preserves_settled_history_and_ends_a_live_turn(previous: str) -> None:
    """A failed directory change preserves settled history; a live failure still ends its turn."""

    class _StatusBar:
        def flash(self, _message: MessageRef | str, *, error: bool = False) -> None:
            assert error

    class _InputBar(_RestorableDraftFake):
        locked = False
        retry_mode = False

        def unlock_and_keep(self) -> None:
            self.locked = False

    async with ChatPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(ChatPanel)
        recovered = previous.startswith("crash-recovered")
        if recovered:
            history = [
                Message("user", [Content.from_text("The recovered prompt")]).to_dict(),
                Message(
                    "assistant",
                    [Content.from_function_call(call_id="c1", name="read_file", arguments="{}")],
                ).to_dict(),
                Message("tool", [Content.from_function_result(call_id="c1", result="ok")]).to_dict(),
            ]
            if previous == "crash-recovered-during-tool":
                history.pop()
            await panel.replay_history(history, recovered_from_sidecar=True)
            await panel.wait_replay_complete()
            assert panel.query_one(ToolGroup).display and not panel.query(ProcessBlock)
            assert not panel.query_one(ToolGroup).shows_running
            assert not panel.query(LiveProcessRow) and not panel.query_one(WaitingRow).display
        else:
            panel.agent_running = True
            await panel.add_user_message("Read the file")
            await panel.add_tool_start("c1", "read_file", KIND_FILESYSTEM_READ, args={"path": "/tmp/a.py"})
            await panel.add_tool_result("c1", "read_file", "ok")
            if previous == "interrupted":
                await panel.add_interrupted()
                panel.agent_running = False
                stopped = panel.query_one(ProcessBlock)
                assert stopped.collapsed
                notice = panel.query_one(InterruptedMessage)
                assert str(notice.query_one(".status-action-btn", Button).label) == "Continue"
                assert str(notice.query_one(".status-rollback-btn", Button).label) == "Discard This Turn"

        state = MainScreenState(run=RunState(agent_running=previous == "running"))
        input_bar = _InputBar()
        widgets = {"ChatPanel": panel, "StatusBar": _StatusBar(), "InputBar": input_bar}
        screen = SimpleNamespace(
            is_mounted=True,
            _state=state,
            _session_title=fake_session_title(),
            query_one=lambda cls: widgets[cls.__name__],
            _set_agent_running=lambda running: setattr(panel, "agent_running", running),
        )
        handler = make_backend_handler(screen)
        code = "executor_error" if previous == "running" else "workspace_change_failed"
        message = "Model request failed" if previous == "running" else "Could not load settings in /tmp/new"
        await handler.on_error(Error(code=code, message=message))

        error = panel.query_one(ErrorMessage)
        assert error._text == message
        assert error.query_one(".status-body", Static).render().plain == f"✗ Error\n{message}"
        assert str(error.query_one(".status-action-btn", Button).label) == "Retry"
        assert error.display and input_bar.retry_mode and not state.run.agent_running
        assert not panel.query(InterruptedMessage) and not panel.query(".status-rollback-btn")
        steps = panel.query_one(ToolGroup)
        if recovered:
            assert steps.display and not panel.query(ProcessBlock)
        else:
            block = panel.query_one(ProcessBlock)
            assert block.collapsed and not steps.display
            if previous == "interrupted":
                assert block is stopped
        assert panel.transcript_entry_after(steps) is error
        assert not panel.query(LiveProcessRow) and not panel.query_one(WaitingRow).display


@pytest.mark.parametrize(
    ("code", "with_workdir"),
    [
        ("workspace_change_failed", False),
        ("workspace_change_failed", True),
        ("workspace_selection_failed", False),
        ("workspace_primary_missing", False),
    ],
)
@pytest.mark.parametrize("initial_retry", [False, True])
def test_directory_error_outside_submit_keeps_the_existing_retry_surface(
    code: str, with_workdir: bool, initial_retry: bool
) -> None:
    """A failed /cd is an ordinary UI error rather than a rejected submit."""
    in_submit = False
    message = "Working directory does not exist: /gone"

    class _FakeInputBar(_RestorableDraftFake):
        retry_mode = initial_retry
        _retry_label = ""
        value = ""
        locked = in_submit

        def unlock_and_keep(self) -> None:
            self.locked = False

    class _FakeStatusBar:
        def flash(self, flashed: str, *, error: bool = False) -> None:
            flashes.append((flashed, error))

    class _FakeChatPanel:
        async def add_error_notice(self, shown: str, *, action_label: MessageRef | str | None = None) -> None:
            assert action_label is ERROR_RETRY_ACTION
            chat_errors.append(shown)

    input_bar = _FakeInputBar()
    flashes: list[tuple[str, bool]] = []
    chat_errors: list[str] = []
    notifications: list[str] = []
    running: list[bool] = []

    def query_one(cls: object) -> object:
        return {"InputBar": input_bar, "StatusBar": _FakeStatusBar(), "ChatPanel": _FakeChatPanel()}[cls.__name__]

    state = MainScreenState()
    state.workspace.membership = (
        Workspace(primary_cwd=state.workspace.current_cwd, id="workspace-id") if with_workdir else None
    )
    screen = SimpleNamespace(
        is_mounted=True,
        _state=state,
        _set_agent_running=running.append,
        notify=lambda shown, **_kwargs: notifications.append(shown),
        query_one=query_one,
        _debug=lambda *_args: None,
    )
    handler = make_backend_handler(screen)
    handler._agent_load_dialog = None
    from chrys.foundation.events.types import SessionTransitionResult

    error = Error(code=code, message=message)

    asyncio.run(
        handler.finish_transition(
            SessionTransitionResult(request_id="workspace", runtime_session_id="current", error=error)
        )
    )

    assert state.submit.blocked is False
    assert running == []
    assert chat_errors == []
    assert flashes == []
    assert notifications == [message]
    assert input_bar.retry_mode is initial_retry


def test_rollback_backup_removed_transition_shows_persistent_chat_notice() -> None:
    from unittest.mock import AsyncMock

    from chrys.foundation.events.types import SessionTransitionResult, Warning

    chat_errors: list[str] = []
    notifications: list[tuple[object, object]] = []
    state = MainScreenState()

    def query_one(selector, *_args, **_kwargs):
        if selector in ("#chat-panel", ChatPanel):
            return SimpleNamespace(add_error_notice=AsyncMock(side_effect=lambda msg, **_kw: chat_errors.append(msg)))
        if selector in ("#input-bar", InputBar):
            return SimpleNamespace(locked=False, unlock_and_keep=lambda: None)
        raise AssertionError(f"Unexpected selector: {selector}")

    screen = SimpleNamespace(
        _state=state,
        _set_agent_running=lambda _running: None,
        notify=lambda shown, **kwargs: notifications.append((shown, kwargs.get("severity"))),
        query_one=query_one,
        _debug=lambda *_args: None,
    )
    handler = make_backend_handler(screen)
    handler._agent_load_dialog = None

    warning = Warning(code="rollback_backup_removed", message="Backups removed by idle cleanup.")
    asyncio.run(
        handler.finish_transition(SessionTransitionResult(request_id="rb", runtime_session_id="current", error=warning))
    )

    assert chat_errors == ["Backups removed by idle cleanup."]
    assert notifications == [("Backups removed by idle cleanup.", "error")]


def test_pending_submit_error_display_localizes_chat_but_debug_keeps_protocol_english() -> None:
    from chrys.orchestration.engine.run.turn_hooks import _TURN_HOOKS_PROMPT_BLOCKED

    class _FakeInputBar(_RestorableDraftFake):
        def __init__(self) -> None:
            self.value = ""
            self.locked = True

        def unlock_and_keep(self) -> None:
            self.locked = False

    class _FakeStatusBar:
        def flash(self, message: MessageRef | str, *, error: bool = False) -> None:
            flashes.append(message)

    class _FakeChatPanel:
        async def add_error_notice(self, message: str, *, action_label: MessageRef | str | None = None) -> None:
            chat_errors.append((message, action_label))

    input_bar = _FakeInputBar()
    flashes: list[MessageRef | str] = []
    chat_errors: list[tuple[str, MessageRef | str | None]] = []
    debug_calls: list[tuple[str, str]] = []

    def query_one(cls: object) -> object:
        if cls.__name__ == "InputBar":
            return input_bar
        if cls.__name__ == "StatusBar":
            return _FakeStatusBar()
        if cls.__name__ == "ChatPanel":
            return _FakeChatPanel()
        raise AssertionError(f"unexpected query_one({cls.__name__})")

    screen = SimpleNamespace(
        is_mounted=True,
        _state=_blocked_prompt_state(),
        query_one=query_one,
        _debug=lambda key, msg: debug_calls.append((key, msg)),
    )
    handler = make_backend_handler(screen, locale_controller=LocaleController(Settings(locale="zh-Hans")))
    handler._agent_load_dialog = None

    _refuse_during_submit(
        handler,
        handler.on_error(
            Error(
                code="hook_blocked",
                message="Prompt blocked by hook.",
                display_message=_TURN_HOOKS_PROMPT_BLOCKED.bind(),
            )
        ),
    )

    assert chat_errors == [("提示已被钩子阻止。", None)]
    chinese = Localizer("zh-Hans")
    assert [chinese.render(message) for message in flashes] == ["错误：提示已被钩子阻止。"]  # noqa: RUF001
    assert debug_calls == [("Error", "[hook_blocked] Prompt blocked by hook.")]


@pytest.mark.parametrize("error_code", ["executor_error", "retry_missing_user_anchor"])
@pytest.mark.parametrize("pending_submit", [False, True], ids=["running", "submitting"])
def test_prior_run_error_cannot_interrupt_newer_run(error_code: str, pending_submit: bool) -> None:
    """A rejection delivered after a newer run starts must retain stale-error protection."""
    event = Error(code=error_code, message="old failure")
    state = MainScreenState()
    state.run.agent_running = True
    state.run.started_at = event.timestamp + timedelta(seconds=1)
    if pending_submit:
        state.submit.begin("newer input")

    def query_one(_cls: object) -> object:
        raise AssertionError("stale errors must not touch the current run's widgets")

    screen = SimpleNamespace(
        is_mounted=True,
        _state=state,
        query_one=query_one,
        _debug=lambda *_args: None,
        _session_title=fake_session_title(),
    )
    handler = make_backend_handler(screen)

    asyncio.run(handler.on_error(event))

    assert state.run.agent_running is True
    assert state.submit.active is pending_submit
    assert state.submit.blocked is False


def test_backend_handler_defers_error_while_user_bubble_is_rendering() -> None:
    state = MainScreenState()
    state.render_gate.begin()
    state.run.agent_running = True
    state.submit.begin("hello")

    def query_one(_cls: object) -> object:
        raise AssertionError("error should be deferred before querying live widgets")

    screen = SimpleNamespace(
        is_mounted=True,
        _state=state,
        query_one=query_one,
    )
    handler = make_backend_handler(screen)
    event = Error(code="executor_error", message="fast failure")

    asyncio.run(handler.on_error(event))

    assert state.run.agent_running is True
    assert state.submit.blocked is False
    replayed: list[object] = []

    async def replay(deferred: object) -> None:
        replayed.append(deferred)

    asyncio.run(state.render_gate.drain(replay))
    assert replayed == [event]


def test_live_turn_error_requests_terminal_absorb_after_render() -> None:
    order: list[str] = []

    class _GcMessages(list[object]):
        def append(self, message: object) -> None:
            order.append("gc")
            super().append(message)

    class _FakeStatusBar:
        def flash(self, _message: str, *, error: bool = False) -> None:
            assert error is True
            order.append("status")

    class _FakeInputBar(_RestorableDraftFake):
        locked = True
        retry_mode = False
        _retry_label = ""

        def unlock_and_keep(self) -> None:
            self.locked = False
            order.append("unlock")

    class _FakeChatPanel:
        async def add_error(self, _message: str, *, action_label: MessageRef | str | None = None) -> None:
            assert action_label is ERROR_RETRY_ACTION
            assert handler._state.run.agent_running is True
            assert input_bar.locked is True
            order.append("render")

    status = _FakeStatusBar()
    input_bar = _FakeInputBar()
    panel = _FakeChatPanel()

    def query_one(cls: type) -> object:
        if cls.__name__ == "StatusBar":
            return status
        if cls.__name__ == "InputBar":
            return input_bar
        if cls.__name__ == "ChatPanel":
            return panel
        raise AssertionError(f"unexpected query_one({cls.__name__})")

    gc_messages = _GcMessages()
    screen = SimpleNamespace(
        is_mounted=True,
        _state=MainScreenState(run=RunState(agent_running=True)),
        _gc_messages=gc_messages,
        _session_title=fake_session_title(mark_terminal_title_failed=lambda: order.append("failed")),
        _set_agent_running=lambda _value: order.append("idle"),
        query_one=query_one,
        _debug=lambda *_args: None,
    )

    handler = make_backend_handler(screen)
    asyncio.run(handler.on_error(Error(code="executor_error", message="failed")))

    assert order == ["status", "render", "failed", "idle", "unlock", "gc"]
    assert len(gc_messages) == 1
    assert isinstance(gc_messages[0], GcAbsorbRequested)
    assert gc_messages[0].reason is GcAbsorbReason.TURN_TERMINAL
    assert gc_messages[0].terminal_boundary is True


def test_live_turn_error_render_failure_releases_input_without_absorb() -> None:
    class _FakeStatusBar:
        def flash(self, _message: str, *, error: bool = False) -> None:
            assert error is True

    class _FakeInputBar(_RestorableDraftFake):
        locked = True
        retry_mode = False
        _retry_label = ""

        def unlock_and_keep(self) -> None:
            self.locked = False

    class _FailingChatPanel:
        async def add_error(self, _message: str, *, action_label: MessageRef | str | None = None) -> None:
            assert action_label is ERROR_RETRY_ACTION
            assert handler._state.run.agent_running is True
            raise RuntimeError("render failed")

    status = _FakeStatusBar()
    input_bar = _FakeInputBar()
    panel = _FailingChatPanel()

    def query_one(cls: type) -> object:
        if cls.__name__ == "StatusBar":
            return status
        if cls.__name__ == "InputBar":
            return input_bar
        if cls.__name__ == "ChatPanel":
            return panel
        raise AssertionError(f"unexpected query_one({cls.__name__})")

    running: list[bool] = []
    gc_messages: list[object] = []
    screen = SimpleNamespace(
        is_mounted=True,
        _state=MainScreenState(run=RunState(agent_running=True)),
        _gc_messages=gc_messages,
        _session_title=fake_session_title(),
        _set_agent_running=running.append,
        query_one=query_one,
        _debug=lambda *_args: None,
    )
    handler = make_backend_handler(screen)

    with pytest.raises(RuntimeError, match="render failed"):
        asyncio.run(handler.on_error(Error(code="executor_error", message="failed")))

    assert running == [False]
    assert handler._state.run.agent_running is False
    assert input_bar.locked is False
    assert gc_messages == []
    assert input_bar.retry_mode is False


def test_image_attachment_warning_from_backend_uses_modal_and_restores_prompt() -> None:
    screen, input_bar, pushed, running = _make_screen_for_image_rejection(text="continue with @shot.png")
    handler = make_backend_handler(screen)
    message = "Images cannot be attached to retry or continuation prompts."
    handler._seen_warnings = {
        _WarningDedupeKey(
            session_id=None,
            code="image_attachment_retry_unsupported",
            message=message,
        )
    }

    _refuse_during_submit(
        handler,
        handler.on_warning(
            Warning(
                code="image_attachment_retry_unsupported",
                message=message,
            )
        ),
    )

    assert handler._state.submit.blocked is True
    assert running == []
    assert input_bar.value == "continue with @shot.png"
    assert input_bar.unlocked is True
    assert len(pushed) == 1
    dialog = pushed[0]
    assert dialog._title == "Image Not Attached"
    assert "retry or continuation prompts" in dialog._message


@pytest.mark.parametrize("kind", ["turn", "injection", "retry"])
def test_submit_blocking_warning_returns_only_injection_and_retry_drafts(kind: SubmitKind) -> None:
    class _FakeInputBar(_RestorableDraftFake):
        def __init__(self) -> None:
            self.value = ""
            self.locked = True
            self.unlocked = False

        def unlock_and_keep(self) -> None:
            self.locked = False
            self.unlocked = True

    input_bar = _FakeInputBar()
    notifications: list[tuple[str, str, str]] = []
    pushed: list[object] = []

    def query_one(cls: object) -> object:
        if cls.__name__ == "InputBar":
            return input_bar
        raise AssertionError(f"unexpected query_one({cls.__name__})")

    def notify(message: str, *, title: str, severity: str, **_kwargs: object) -> None:
        notifications.append((message, title, severity))

    state = MainScreenState()
    text = "retry after the other agent finishes"
    state.submit.begin(text, kind=kind)
    screen = SimpleNamespace(
        is_mounted=True,
        _state=state,
        app=SimpleNamespace(push_screen=pushed.append),
        notify=notify,
        query_one=query_one,
        _debug=lambda *_args: None,
    )
    handler = make_backend_handler(screen)
    handler._seen_warnings = set()

    _refuse_during_submit(
        handler,
        handler.on_warning(
            Warning(
                code="sub_agent_paused",
                message="Resolve paused sub-agent(s) first.",
            )
        ),
    )

    assert handler._state.submit.blocked is True
    if kind == "turn":
        assert state.submit.returned is False
        assert input_bar.value == ""
    else:
        assert input_bar.value == text
        assert input_bar.unlocked is True
    assert pushed == []
    assert notifications == [("Resolve paused sub-agent(s) first.", "Warning", "warning")]


def test_error_event_empty_message_uses_code_fallback() -> None:
    """Blank backend error messages should not render as an empty chat/status error."""
    flashes: list[tuple[str, bool]] = []
    chat_errors: list[str] = []
    running: list[bool] = []
    unlocked: list[bool] = []
    debug_calls: list[tuple[str, str]] = []

    class _FakeStatusBar:
        def flash(self, message: str, *, error: bool = False) -> None:
            flashes.append((message, error))

    class _FakeInputBar(_RestorableDraftFake):
        def __init__(self) -> None:
            self.locked = True
            self._retry_label = ""
            self.retry_mode = False

        def unlock_and_keep(self) -> None:
            unlocked.append(True)
            self.locked = False

    class _FakeChatPanel:
        async def add_error_notice(self, message: str, *, action_label: MessageRef | str | None = None) -> None:
            assert action_label is ERROR_RETRY_ACTION
            chat_errors.append(message)

    status = _FakeStatusBar()
    input_bar = _FakeInputBar()
    panel = _FakeChatPanel()

    def query_one(cls: type):
        if cls.__name__ == "StatusBar":
            return status
        if cls.__name__ == "InputBar":
            return input_bar
        if cls.__name__ == "ChatPanel":
            return panel
        raise AssertionError(f"unexpected query_one({cls})")

    def set_agent_running(value: bool) -> None:
        running.append(value)

    def debug(key: str, msg: str) -> None:
        debug_calls.append((key, msg))

    restoring: list[bool] = []
    screen = SimpleNamespace(
        is_mounted=True,
        _state=MainScreenState(session=SessionViewState(restoring_session=True)),
        _set_restoring_session=restoring.append,
        _set_agent_running=set_agent_running,
        query_one=query_one,
        _debug=debug,
    )
    handler = make_backend_handler(screen)
    handler._agent_load_dialog = None

    asyncio.run(handler.on_error(Error(code="executor_error", message="")))

    assert screen._state.session.restoring_session is False
    assert restoring == [False]
    assert running == [False]
    assert [(status_text(message), error) for message, error in flashes] == [("Error: Executor error", True)]
    assert chat_errors == ["Executor error"]
    assert unlocked == [True]
    assert isinstance(input_bar._retry_label, MessageRef)
    assert status_text(input_bar._retry_label) == "Retry"
    assert input_bar.retry_mode is True
    assert debug_calls == [("Error", "[executor_error] Executor error")]


def test_error_display_message_localizes_ui_surfaces_and_keeps_raw_debug() -> None:
    """Errors carrying a display reference show it on the status bar and in
    the chat panel; debug lines keep the raw protocol message."""
    flashes: list[tuple[MessageRef | str, bool]] = []
    chat_errors: list[str] = []
    debug_calls: list[tuple[str, str]] = []

    class _FakeStatusBar:
        def flash(self, message: MessageRef | str, *, error: bool = False) -> None:
            flashes.append((message, error))

    class _FakeInputBar(_RestorableDraftFake):
        def __init__(self) -> None:
            self.locked = True
            self._retry_label = ""
            self.retry_mode = False

        def unlock_and_keep(self) -> None:
            self.locked = False

    class _FakeChatPanel:
        async def add_error_notice(self, message: str, *, action_label: MessageRef | str | None = None) -> None:
            chat_errors.append(message)

    status = _FakeStatusBar()
    input_bar = _FakeInputBar()
    panel = _FakeChatPanel()

    def query_one(cls: type):
        if cls.__name__ == "StatusBar":
            return status
        if cls.__name__ == "InputBar":
            return input_bar
        if cls.__name__ == "ChatPanel":
            return panel
        raise AssertionError(f"unexpected query_one({cls})")

    screen = SimpleNamespace(
        is_mounted=True,
        query_one=query_one,
        _debug=lambda key, msg: debug_calls.append((key, msg)),
    )
    handler = make_backend_handler(screen, locale_controller=LocaleController(Settings(locale="zh-Hans")))
    handler._agent_load_dialog = None

    asyncio.run(
        handler.on_error(Error(code="run_failed", message="Unknown error", display_message=_UNKNOWN_ERROR.bind()))
    )

    chinese = Localizer("zh-Hans")
    assert [(chinese.render(message), error) for message, error in flashes] == [("错误：未知错误", True)]  # noqa: RUF001
    assert chat_errors == ["未知错误"]
    assert debug_calls == [("Error", "[run_failed] Unknown error")]


class _RestorableDraftFake:
    """Mirrors ``InputBar.restore_draft`` for the composer fakes in this module.

    The hand-back writes only into an empty composer, so a draft that landed
    while the rejection was in flight survives — the invariant these tests are
    here to pin, not an implementation detail of the fakes.
    """

    value = ""
    draft_owner: ShortcutIntent | None = None
    references: DraftReferences = EMPTY_REFERENCES

    def restore_draft(self, draft: str | ChatDraft) -> bool:
        whole = draft if isinstance(draft, ChatDraft) else ChatDraft(draft)
        if not whole.text or self.value:
            return False
        self.value = whole.text
        self.references = whole.references
        return True

    def replace_draft(self, text: str) -> None:
        self.value = text
        self.references = EMPTY_REFERENCES

    def set_draft(self, draft: ChatDraft) -> None:
        self.value = draft.text
        self.draft_owner = draft.owner
        self.references = draft.references

    def draft(self) -> ChatDraft:
        return ChatDraft(self.value, owner=self.draft_owner, references=self.references)


@dataclass
class _AgentLoadErrorProbe:
    """Surfaces an error raised while the agent is still loading must reach."""

    flashes: list[str] = field(default_factory=list)
    chat_errors: list[str] = field(default_factory=list)
    loading: list[bool] = field(default_factory=list)
    running: list[bool] = field(default_factory=list)


def _make_agent_load_error_handler(dialog: object) -> tuple[BackendEventHandler, _AgentLoadErrorProbe]:
    """Wire a handler that is mid agent-load with ``dialog`` as its load dialog."""
    probe = _AgentLoadErrorProbe()

    class _FakeStatusBar:
        def flash(self, message: str, *, error: bool = False) -> None:
            probe.flashes.append(message)
            assert error is True

    class _FakeInputBar(_RestorableDraftFake):
        locked = False
        _retry_label = ""
        retry_mode = False

    class _FakeChatPanel:
        async def add_error_notice(self, message: str, *, action_label: MessageRef | str | None = None) -> None:
            assert action_label is ERROR_RETRY_ACTION
            probe.chat_errors.append(message)

    def query_one(cls: type):
        if cls.__name__ == "StatusBar":
            return _FakeStatusBar()
        if cls.__name__ == "InputBar":
            return _FakeInputBar()
        if cls.__name__ == "ChatPanel":
            return _FakeChatPanel()
        raise AssertionError(f"unexpected query_one({cls})")

    screen = SimpleNamespace(
        is_mounted=True,
        _state=MainScreenState(run=RunState(agent_loading=True), session=SessionViewState(restoring_session=True)),
        _set_agent_loading=probe.loading.append,
        _set_agent_running=probe.running.append,
        query_one=query_one,
        _debug=lambda *_args: None,
    )
    handler = make_backend_handler(screen)
    handler._agent_load_dialog = dialog
    return handler, probe


def test_error_event_empty_message_during_agent_loading_uses_load_fallback() -> None:
    """Startup fallback errors should preserve the agent-load specific message."""
    dialog_results: list[tuple[bool, str, bool]] = []

    class _FakeDialog:
        def set_result(self, success: bool, message: str, *, allow_esc: bool = False) -> None:
            dialog_results.append((success, message, allow_esc))

    handler, probe = _make_agent_load_error_handler(_FakeDialog())
    handler._agent_load_status_snapshot = {"visible": True, "flash": None, "status": "Before load"}

    asyncio.run(handler.on_error(Error(code="executor_error", message="   ")))

    assert dialog_results == [(False, "Agent failed to load.", True)]
    assert handler._agent_load_status_snapshot is None
    assert probe.loading == [False]
    assert probe.running == [False]
    assert [status_text(message) for message in probe.flashes] == ["Error: Agent failed to load."]
    assert probe.chat_errors == ["Agent failed to load."]


def test_error_event_during_agent_loading_clears_loading_if_dialog_update_fails() -> None:
    """A stale loading dialog must not prevent the input bar from unlocking."""

    class _BrokenDialog:
        def set_result(self, *_args: object, **_kwargs: object) -> None:
            raise RuntimeError("dialog already gone")

    handler, probe = _make_agent_load_error_handler(_BrokenDialog())

    asyncio.run(handler.on_error(Error(code="executor_error", message="   ")))

    assert handler._agent_load_dialog is None
    assert probe.loading == [False]
    assert probe.running == [False]
    assert [status_text(message) for message in probe.flashes] == ["Error: Agent failed to load."]
    assert probe.chat_errors == ["Agent failed to load."]


async def test_workspace_slash_rename_write_failure_has_one_error_surface(live_workspace_chat, monkeypatch):
    pilot, main, engine, registry, current, _ = live_workspace_chat
    app = pilot.app
    failed = await capture_events(engine.event_bus, AgentLoadFailed)
    errors = await capture_events(engine.event_bus, Error)
    write = create_autospec(workspace_registry.atomic_write_text, side_effect=registry_disk_full)
    composer = main.query_one(InputBar)
    composer.value = "/workspace rename Renamed"
    expected = "Workspace list could not be saved: registry disk full"
    with monkeypatch.context() as patch:
        patch.setattr(workspace_registry, "atomic_write_text", write)
        await composer.action_submit()
        await wait_for(
            lambda: any(notice.message == expected for notice in app._notifications),
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
        )

    write.assert_called_once()
    assert [notice.message for notice in app._notifications if notice.message == expected] == [expected]
    (load_failure,) = failed
    assert not load_failure.report_error
    assert not errors
    assert not main._state.run.agent_loading
    assert not any(isinstance(screen, AgentLoadDialog) for screen in app.screen_stack)
    assert registry.snapshot().workspace(current.id) == current
