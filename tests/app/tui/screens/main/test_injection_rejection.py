# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for what the backend does with a message sent while a turn runs.

It may refuse it, queue it for the turn, or — when the turn ended first —
open a new turn with it. Only the backend's own answer, given inside the
message's publish, decides what the screen shows.
"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from chrys.app.tui.screens.dialogs.vision_unsupported import VisionUnsupportedDialog
from chrys.app.tui.screens.main import MainScreen
from chrys.app.tui.screens.main.event_handlers import BackendEventHandler
from chrys.app.tui.screens.main.input_flow import InputFlowController
from chrys.app.tui.screens.main.ports import InputSubmission
from chrys.app.tui.screens.main.state import MainScreenServices, MainScreenState, RunState
from chrys.app.tui.widgets.chrome.input_bar import ChatDraft, InputBar
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import (
    Error,
    InvocationContentDelta,
    UserInjectResult,
    UserInterrupt,
    UserMessage,
    Warning,
)
from chrys.foundation.i18n import MessageRef
from chrys.foundation.i18n.formatting import format_message
from chrys.foundation.models.invocations import InvocationOrigin
from tests.support.tui_app_harness import SessionGenerationEngine, make_chrys_app
from tests.support.tui_helpers import click_when_settled, fake_session_title, make_backend_handler
from tests.support.waiting import wait_for

_BLOCK_REASON = "hook 'guard' blocked: denied"
_TEXT = "also check the logs"


async def _unused_turn_event(event: object) -> None:
    raise AssertionError(f"unexpected turn fact: {event!r}")


class _InputBar:
    """The composer: an injection keeps its text while the bar is locked."""

    def __init__(self) -> None:
        self._value = ""
        self.draft_revision = 0
        self.locked = False

    @property
    def value(self) -> str:
        return self._value

    @value.setter
    def value(self, text: str) -> None:
        self._value = text
        self.draft_revision += 1

    def lock_with_text(self) -> None:
        self.locked = True

    def draft(self) -> ChatDraft:
        return ChatDraft(self.value)

    def unlock_and_keep(self) -> None:
        self.locked = False

    def unlock_and_clear(self) -> None:
        self.locked = False
        self.value = ""

    def restore_draft(self, draft: str | ChatDraft) -> bool:
        text = draft.text if isinstance(draft, ChatDraft) else draft
        if not text or self.value:
            return False
        self.value = text
        return True


class _InputFlowView:
    """The input-flow surface MainScreen's view adapter provides, over the same composer."""

    def __init__(self, input_bar: _InputBar, shown: list[tuple[str, str]]) -> None:
        self._input_bar = input_bar
        self._shown = shown
        self.interrupted_renders = 0
        self.input_history: list[str] = []
        self.run_status: list[str] = []
        self.still_sending_flashes = 0

    def set_terminal_title_for_user_message(self, text: str) -> None:
        self._shown.append(("title", text))

    def clear_terminal_title_result(self) -> None:
        return None

    def lock_input_with_text(self) -> InputSubmission:
        self._input_bar.lock_with_text()
        return InputSubmission(self._input_bar.draft(), self._input_bar.draft_revision)

    def unlock_input_keep_if_locked(self) -> None:
        if self._input_bar.locked:
            self._input_bar.unlock_and_keep()

    def clear_submitted_input(self, submission: InputSubmission) -> None:
        if self._input_bar.draft_revision == submission.revision and self._input_bar.draft() == submission.draft:
            self._input_bar.unlock_and_clear()

    def current_chat_session_id(self) -> str:
        return "session-1"

    def add_input_history(self, text: str, *, session_id: str | None) -> None:
        self.input_history.append(text)

    def start_run_status(self, label: MessageRef | str) -> None:
        self.run_status.append(_text(label))

    async def render_user_message(self, text: str, *, created_at: object, contents: list[Any] | None) -> None:
        # Mounting yields to the loop, where the new run's task gets to run.
        await asyncio.sleep(0)
        self._shown.append(("turn opener", text))

    def update_toc(self, *, live: bool = False) -> None:
        return None

    def restore_input_draft(self, text: str) -> bool:
        return self._input_bar.restore_draft(text)

    def flash_submit_still_sending(self) -> None:
        self.still_sending_flashes += 1

    def flash_interrupted(self) -> None:
        return None

    def clear_ask_user_inline_prompts(self) -> None:
        return None

    async def render_interrupted(self) -> None:
        self.interrupted_renders += 1

    def set_retry_mode(self, _enabled: bool, *, label: object = "Retry") -> None:
        return None


def _text(message: MessageRef | str) -> str:
    return message if isinstance(message, str) else format_message(message)


def _answer_delta(text: str) -> InvocationContentDelta:
    return InvocationContentDelta(
        origin=InvocationOrigin("turn", "", "turn-test", None), segment_id="s1", channel="answer", text=text
    )


@dataclass
class _Harness:
    """A live turn with the real submit flow and backend-event handler on one bus."""

    bus: EventBus = field(default_factory=EventBus)
    state: MainScreenState = field(default_factory=lambda: MainScreenState(run=RunState(agent_running=True)))
    input_bar: _InputBar = field(default_factory=_InputBar)
    running: list[bool] = field(default_factory=list)
    flashes: list[str] = field(default_factory=list)
    chat_errors: list[str] = field(default_factory=list)
    notifications: list[tuple[str, str, str]] = field(default_factory=list)
    # Terminal-tab titles, user bubbles and agent messages, in the order shown.
    shown: list[tuple[str, str]] = field(default_factory=list)
    published: list[UserMessage] = field(default_factory=list)
    interrupts: list[UserInterrupt] = field(default_factory=list)
    workers: list[Callable[[], Awaitable[object]]] = field(default_factory=list)

    def __post_init__(self) -> None:
        harness = self

        class _StatusBar:
            def flash(
                self,
                message: MessageRef | str,
                *,
                warn: bool = False,
                error: bool = False,
                caution: bool = False,
                trail: str = "",
            ) -> None:
                harness.flashes.append(_text(message))

            def show(self, text: object) -> None:
                pass

            def note_output_text(self, text: str) -> None:
                pass

        class _ChatPanel:
            async def add_error(self, message: str, *, action_label: str | None = "Retry") -> None:
                harness.chat_errors.append(message)

            async def add_error_notice(self, message: str, *, action_label: MessageRef | str | None = None) -> None:
                harness.chat_errors.append(message)

            async def add_user_message(
                self,
                text: str,
                *,
                is_injection: bool = False,
                created_at: Any = None,
                contents: list[Any] | None = None,
                item_id: str | None = None,
                client_message_id: str | None = None,
            ) -> None:
                assert is_injection is True
                harness.shown.append(("bubble", text))

            async def add_answer_delta(self, segment_id: str, text: str) -> None:
                harness.shown.append(("agent", text))

            async def add_agent_message(
                self,
                text: str,
                *,
                structured_output_completed: bool = False,
                created_at: Any = None,
            ) -> None:
                harness.shown.append(("agent", text))

        def query_one(cls: type) -> object:
            if cls.__name__ == "InputBar":
                return self.input_bar
            if cls.__name__ == "StatusBar":
                return _StatusBar()
            if cls.__name__ == "ChatPanel":
                return _ChatPanel()
            raise AssertionError(f"unexpected query_one({cls.__name__})")

        def notify(
            message: MessageRef | str,
            *,
            title: MessageRef | str,
            severity: str,
            timeout: float | None,
            markup: bool,
        ) -> None:
            self.notifications.append((_text(title), severity, _text(message)))

        def set_agent_running(running: bool) -> None:
            self.running.append(running)
            # As MainScreen does: a run's end hands a locked composer back.
            if not running:
                self.state.pending_injection.clear()
                if self.input_bar.locked:
                    self.input_bar.unlock_and_keep()

        screen = SimpleNamespace(
            _state=self.state,
            _set_agent_running=set_agent_running,
            _session_title=fake_session_title(
                set_terminal_title_for_user_message=lambda text: self.shown.append(("title", text))
            ),
            query_one=query_one,
            notify=notify,
            _debug=lambda *_args: None,
        )
        self.handler: BackendEventHandler = make_backend_handler(screen)
        self.view = _InputFlowView(self.input_bar, self.shown)
        self.controller = InputFlowController(
            state=self.state,
            services=MainScreenServices(bus=self.bus),
            view=self.view,  # type: ignore[arg-type]
            # Workers are recorded, never run: a withdrawal's backend cancel
            # stays queued, as when the hook answers before it gets to run.
            start_worker=self.workers.append,
            handle_agent_message=self.handler.on_agent_message,
            handle_agent_content=self.handler.on_agent_content,
            handle_error=self.handler.on_error,
            handle_turn_event=_unused_turn_event,
            handle_answer_withdrawn=_unused_turn_event,
            set_agent_running=self.handler.set_agent_running,
            set_has_messages=lambda _has: None,
            clear_workspace_marker=lambda: None,
            clear_pending_questions=lambda: None,
            commit_profile_switch_marker=lambda: None,
            post_gc_message=lambda _message: None,
            debug=lambda _key, _msg: None,
            pending_switch=lambda _draft: None,
            model_left_out=lambda: None,
            show_error_notice=lambda _error: None,
        )

    async def start(self, on_message: Callable[[UserMessage], Awaitable[None]] | None = None) -> None:
        """Answer each user message with *on_message*, inside its own publish."""

        async def backend(event: UserMessage) -> None:
            self.published.append(event)
            if on_message is not None:
                await on_message(event)
            else:
                event.queued = True

        async def record_interrupt(event: UserInterrupt) -> None:
            self.interrupts.append(event)

        await self.bus.subscribe(UserMessage, backend)
        await self.bus.subscribe(Error, self.handler.on_error)
        await self.bus.subscribe(UserInjectResult, self.handler.on_injection_outcome)
        await self.bus.subscribe(UserInterrupt, record_interrupt)

    async def send_mid_run(self, text: str) -> None:
        # Enter while the agent runs leaves the text in the composer.
        self.input_bar.value = text
        await self.controller.queue_injection(text)


@pytest.mark.asyncio
@pytest.mark.parametrize("code", ["hook_blocked", "prompt_admission_conflict"])
@pytest.mark.parametrize("withdrawn", [False, True], ids=["queued", "withdrawn_during_hook"])
async def test_refused_mid_run_message_leaves_the_turn_running(code: str, withdrawn: bool) -> None:
    h = _Harness()

    async def refuse(_event: UserMessage) -> None:
        # As the backend's admission does: the Error is published from the
        # handler the message's own publish awaits.
        if withdrawn:
            # Esc while the hook runs withdraws the queued message.
            assert h.controller.cancel_pending_injection() is True
        await h.bus.publish(Error(code=code, message=_BLOCK_REASON))

    await h.start(refuse)
    await h.send_mid_run(_TEXT)

    # The turn the message was meant for is still running: only the message
    # was refused, so the run UI, its status line and its tool cards stay.
    assert h.running == []
    assert h.state.run.agent_running is True
    assert h.flashes == []
    assert h.chat_errors == []
    assert h.notifications == [("Message not sent", "error", _BLOCK_REASON)]
    assert h.input_bar.locked is False
    assert h.input_bar.value == _TEXT
    assert h.state.pending_injection.active is False
    assert h.state.submit.active is False
    assert h.shown == []

    # Esc still reaches the backend turn.
    await h.controller.publish_interrupt()

    assert len(h.interrupts) == 1
    assert h.view.interrupted_renders == 1
    assert h.running == [False]


@pytest.mark.asyncio
async def test_error_the_running_turn_publishes_meanwhile_is_the_turns() -> None:
    """A blocking code from another task is no refusal of the message being admitted."""
    h = _Harness()

    async def turn_ends_meanwhile(_event: UserMessage) -> None:
        # The turn's own task ends it — a queued retry dropped for a deleted
        # working folder — while the message is still being admitted.
        await asyncio.create_task(h.bus.publish(Error(code="working_dir_missing", message="Working directory is gone")))

    await h.start(turn_ends_meanwhile)
    await h.send_mid_run(_TEXT)

    assert h.running == [False]
    assert h.chat_errors == ["Working directory is gone"]
    assert h.notifications == []
    # Admission may still be pending, but the ended turn no longer owns the composer.
    assert h.state.pending_injection.active is False
    assert h.input_bar.value == _TEXT


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["consumed", "consumed_after_turn_end", "queued", "abandoned", "withdrawn"])
async def test_terminal_title_names_a_mid_run_message_once_the_turn_gets_it(outcome: str) -> None:
    h = _Harness()
    await h.start()
    await h.send_mid_run(_TEXT)
    injection_id = h.state.pending_injection.injection_id

    if outcome == "withdrawn":
        # Esc while the message waits for the next model call; the turn then
        # drains it unused.
        assert h.controller.cancel_pending_injection() is True
    if outcome == "consumed_after_turn_end":
        # The turn finished first and its result already owns the tab.
        h.state.run.agent_running = False
    if outcome in ("abandoned", "withdrawn"):
        await h.bus.publish(UserInjectResult(text=_TEXT, consumed=False, injection_id=injection_id))
    if outcome.startswith("consumed"):
        await h.bus.publish(UserInjectResult(text=_TEXT, consumed=True, injection_id=injection_id))

    expected = {
        # The tab is named before the bubble's mount awaits, which a turn
        # result could otherwise land during and be overwritten after.
        "consumed": [("title", _TEXT), ("bubble", _TEXT)],
        "consumed_after_turn_end": [("bubble", _TEXT)],
    }
    assert h.shown == expected.get(outcome, [])


@pytest.mark.asyncio
@pytest.mark.parametrize("agent_running", [True, False], ids=["mid_run", "new_turn"])
async def test_second_submit_in_the_same_tick_goes_back_to_the_composer(agent_running: bool) -> None:
    """Two submits scheduled before either worker runs: only the first is sent.

    The submit in flight owns the admission state: a second one would be sent
    on top of it, and the first's cleanup would erase the second's refusal.
    """
    h = _Harness(state=MainScreenState(run=RunState(agent_running=agent_running)))
    hook_entered = asyncio.Event()
    release_hook = asyncio.Event()

    async def hold_then_refuse(_event: UserMessage) -> None:
        # Only the first message is held; any later one is refused at once.
        if not hook_entered.is_set():
            hook_entered.set()
            await release_hook.wait()
        await h.bus.publish(Error(code="hook_blocked", message=_BLOCK_REASON))

    await h.start(hold_then_refuse)
    # A running turn reserves its unchanged draft synchronously; a new turn's
    # Enter clears it and a second submission is handed back by its worker.
    h.input_bar.value = _TEXT if agent_running else ""
    second = _TEXT if agent_running else "second message"
    h.controller.submit_user_text(_TEXT)
    h.controller.submit_user_text(second)
    assert len(h.workers) == (1 if agent_running else 2)

    first_task = asyncio.create_task(h.workers[0]())
    await wait_for(lambda: hook_entered.is_set() or first_task.done(), description="first submit in its hook")
    if not agent_running:
        await h.workers[1]()

    assert not first_task.done()
    assert [event.text for event in h.published] == [_TEXT]
    assert h.input_bar.value == second
    # Only text that visibly came back says why.
    assert h.view.still_sending_flashes == (0 if agent_running else 1)

    release_hook.set()
    await first_task

    # Nothing stays reserved: the next submit is sent.
    assert h.state.submit.active is False
    h.controller.submit_user_text(second)
    await h.workers[-1]()
    assert [event.text for event in h.published] == [_TEXT, second]


@pytest.mark.asyncio
@pytest.mark.parametrize("meanwhile", ["nothing", "esc", "edit"])
async def test_mid_run_message_whose_run_ended_first_shows_the_turn_it_opened(meanwhile: str) -> None:
    h = _Harness()
    first_events: list[asyncio.Task[None]] = []

    async def admit_as_new_turn(event: UserMessage) -> None:
        # The run finished while the message waited for admission (the UI saw
        # its end), so the backend opened a new turn with it instead.
        h.handler.set_agent_running(False)
        if meanwhile == "esc":
            # Its backend cancel arrives too late.
            assert h.controller.withdraw_submit() is True
        if meanwhile == "edit":
            # The run's end handed the composer back, so it is editable.
            h.input_bar.value = "edited draft"
        event.started_turn = True
        # The new run's task: its first event comes once the publish returned.
        first_events.append(asyncio.create_task(h.bus.publish(_answer_delta("first step"))))

    await h.bus.subscribe(InvocationContentDelta, h.handler.on_agent_content)
    await h.start(admit_as_new_turn)
    await h.send_mid_run(_TEXT)
    await asyncio.gather(*first_events)

    assert h.running == [False, True]
    assert h.state.run.agent_running is True
    # The turn's first event waited for its opener.
    assert h.shown == [("title", _TEXT), ("turn opener", _TEXT), ("agent", "first step")]
    assert h.view.input_history == [_TEXT]
    assert h.view.run_status == ["Thinking"]
    assert h.state.pending_injection.active is False
    assert h.state.submit.active is False
    assert h.state.render_gate.active is False
    assert h.input_bar.locked is False
    # Only the unchanged, unwithdrawn sent draft is cleared after delayed admission.
    assert h.input_bar.value == {"nothing": "", "esc": _TEXT, "edit": "edited draft"}[meanwhile]


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["consumed", "abandoned", "dropped"])
async def test_new_turn_message_the_finishing_run_took_opens_no_turn(outcome: str) -> None:
    """The screen saw the turn end, but the backend's run was still finishing.

    The backend took the message for that run instead of opening a turn, and
    says so only by not marking it ``started_turn``; the run's outcome for it
    comes later, as for any queued message — or never, when it was dropped.
    """
    h = _Harness(state=MainScreenState(run=RunState(agent_running=False)))
    await h.start()
    # A new turn's Enter clears the composer.
    await h.controller.send_user_message(_TEXT)

    assert h.running == []
    assert h.shown == []
    assert h.view.run_status == []
    assert h.state.render_gate.active is False
    assert h.state.submit.active is False
    assert h.input_bar.value == _TEXT

    if outcome != "dropped":
        await h.bus.publish(UserInjectResult(text=_TEXT, consumed=outcome == "consumed", injection_id=None))

    assert h.shown == ([("bubble", _TEXT)] if outcome == "consumed" else [])
    assert h.input_bar.value == ("" if outcome == "consumed" else _TEXT)


@pytest.mark.asyncio
async def test_mid_run_message_failing_before_its_publish_releases_the_submit(monkeypatch: pytest.MonkeyPatch) -> None:
    """A claimed submit that raises before publishing must not refuse every later submit."""
    h = _Harness()
    await h.start()

    def screen_gone() -> None:
        raise RuntimeError("input bar is gone")

    monkeypatch.setattr(h.view, "lock_input_with_text", screen_gone)
    with pytest.raises(RuntimeError, match="input bar is gone"):
        await h.controller.queue_injection(_TEXT)

    assert h.state.submit.active is False
    assert h.state.pending_injection.active is False
    assert h.published == []


@pytest.mark.parametrize("end", ["active", "before_dispatch", "during_admission", "edited", "edited_in_dialog"])
async def test_use_paths_instead_rewrites_a_mid_run_message_refused_for_its_image(tmp_path: Path, end: str) -> None:
    """The message stays in the input box while it is sent, so the box is not
    empty when the refusal hands it back; the button still rewrites it."""
    app = make_chrys_app(tmp_path, engine=SessionGenerationEngine())
    image = tmp_path / "shot.png"
    image.write_bytes(b"\x89PNG\r\n\x1a\n")
    sent: list[UserMessage] = []

    async def refuse_images(event: UserMessage) -> None:
        sent.append(event)
        if end in ("during_admission", "edited", "edited_in_dialog"):
            main._set_agent_running(False)
            if end == "edited":
                # A replacement with the same text is still a different draft.
                input_bar.value = "later draft"
                input_bar.value = event.text
        if end != "active":
            await app._bus.publish(Error(code="vision_unsupported", message="This model cannot receive images."))
            return
        await app._bus.publish(
            Warning(
                code="image_attachment_while_running", message="Images cannot be added while the agent is responding."
            )
        )

    await app._bus.subscribe(UserMessage, refuse_images)
    async with app.run_test(size=(120, 40)) as pilot:
        await pilot.pause()
        main = app.screen
        assert isinstance(main, MainScreen)
        main._state.workspace.current_cwd = str(tmp_path)
        main._state.runtime.details_confirmed = True
        main._state.runtime.details.model.model_id = "vendor/model"
        main._set_agent_running(True)
        input_bar = main.query_one(InputBar)
        input_bar.value = f'look at @"{image}"'
        input_bar.focus_input()
        await wait_for(lambda: input_bar.query_one("#chat-input").has_focus, pilot=pilot)

        if end == "before_dispatch":
            input_bar.submit_input()
            main._set_agent_running(False)
        else:
            await pilot.press("enter")
        await wait_for(lambda: isinstance(app.screen, VisionUnsupportedDialog) and app.screen.is_mounted, pilot=pilot)
        assert [event.injection_id is not None for event in sent] == [end != "before_dispatch"]
        if end == "edited_in_dialog":
            input_bar.value = "new draft"
            input_bar.value = sent[0].text
        if end == "edited":
            assert not app.screen.query("#vision-unsupported-use-paths")
            await click_when_settled(pilot, "#vision-unsupported-ok")
        else:
            await click_when_settled(pilot, "#vision-unsupported-use-paths")
        await wait_for(lambda: app.screen is main, pilot=pilot)

        assert input_bar.value == (sent[0].text if end.startswith("edited") else f"look at {image}")
        assert not input_bar.locked
