# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Main-screen gestures, translated restored cards and bounded archived replay."""

from __future__ import annotations

import asyncio
from pathlib import Path
from unittest.mock import Mock

import pytest
from textual.widget import Widget
from textual.widgets import Button, TextArea

from chrys.app.tui.i18n import LocaleController
from chrys.app.tui.screens.dialogs.confirm import ConfirmDialog
from chrys.app.tui.screens.main.screen import MainScreen
from chrys.app.tui.widgets.chat.context_fold import ContextFoldWidget
from chrys.app.tui.widgets.chat.messages import (
    ErrorMessage,
    InterruptedMessage,
    MessageCopyButton,
    MessageRollbackButton,
    UserMessage,
)
from chrys.app.tui.widgets.chat.panel import ChatPanel
from chrys.app.tui.widgets.chat.replay_mount import REPLAY_MOUNT_BATCH_SIZE
from chrys.app.tui.widgets.chat.tool_call import ToolGroup
from chrys.app.tui.widgets.chrome.input_bar import InputBar
from chrys.app.tui.widgets.welcome import WelcomeWidget
from chrys.foundation.config.settings import Settings
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import (
    Error,
    RollbackResult,
    SessionReady,
    SessionRestored,
    SessionTransitionResult,
    UserRetry,
    UserRollback,
)
from chrys.foundation.models.history_markers import HistoryMarkerKind
from chrys.kernel import Content, Message
from chrys.service.context.providers.history import CompressedBlock
from chrys.service.mutations.store import SnapshotStore
from chrys.service.mutations.tracker import MutationTracker
from chrys.service.mutations.types import RestoreOutcome, RestoreResult
from chrys.service.state.folds import FoldItem
from tests.app.tui.screens._rollback_preview import project_entries
from tests.support.async_tasks import running_task
from tests.support.event_capture import capture_events, collect_events
from tests.support.rollback_spec import ask
from tests.support.tui_app_harness import ShutdownOnlyEngine, make_chrys_app
from tests.support.tui_helpers import ChatPanelApp, click_when_settled, rich_plain
from tests.support.waiting import wait_for
from tests.support.workspace_engine import workspace_case as workspace_case

pytestmark = pytest.mark.usefixtures("frozen_earlier_heap")


@pytest.fixture(autouse=True)
def no_native_branch_observer(monkeypatch: pytest.MonkeyPatch) -> None:
    """These interaction tests do not need a native filesystem observer."""
    monkeypatch.setattr(
        "chrys.app.tui.util.git_branch.GitBranchMonitor._start_observer",
        lambda _monitor, _target: None,
    )


class _FirstTurnEngine(ShutdownOnlyEngine):
    """Real mutation projection with a deterministic first-turn rollback response."""

    current_turn_number = 1
    conversation_revision = 7
    build_generation = 1

    def __init__(self, root: Path) -> None:
        self.workspace_primary_cwd = str(root)
        self.mutation_tracker = MutationTracker(SnapshotStore(root))
        self.mutation_tracker.start_turn(1)
        self.fenced = False

    @property
    def rollback(self):
        return self

    async def project_entries(self, target_turn: int):
        assert self.fenced
        return await project_entries(self.mutation_tracker, target_turn, self.workspace_primary_cwd)

    def available_rollback_turns(self) -> list[int]:
        return [0]

    def turn_prompt_previews(self) -> dict[int, str]:
        return {1: "Edit this prompt"}

    async def begin_rollback_projection(self, *, session_id: str | None, session_generation: int) -> str:
        assert session_id is None
        assert session_generation == self.session_generation
        assert not self.fenced
        self.fenced = True
        return "first-turn-projection"

    def finish_rollback_projection(self, owner: str) -> None:
        assert owner == "first-turn-projection"
        assert self.fenced
        self.fenced = False


@pytest.mark.parametrize("keep_fold", [False, True])
async def test_rollback_rebuilds_chat_from_restored_folds(tmp_path: Path, workspace_case, keep_fold: bool) -> None:
    engine = await workspace_case(tmp_path)
    await ask(engine, "before compression")
    await ask(engine, "after compression")
    backend = engine.current.require_loaded().bindings.backend
    state = backend.history_state
    messages = state["messages"]
    split = next(
        i for i, message in enumerate(messages) if message.role == "user" and message.text == "after compression"
    )
    summary = Message(
        "assistant",
        ["Summary: folded"],
        additional_properties={HistoryMarkerKind.KEY: HistoryMarkerKind.SUMMARY, "_block_id": "fold"},
    )
    backend.history_state = {
        **state,
        "messages": [summary, *messages[split:]],
        "compressed_msgs": [CompressedBlock("fold", messages[:split], "folded", "turn_1", (1, 1))],
    }
    await engine.writer.save_current_session(raise_on_error=True)
    await ask(engine, "discard this")
    bus = engine.event_bus
    app = make_chrys_app(tmp_path / "state", engine=engine, event_bus=bus, state_store=workspace_case.store)
    restored = SessionRestored(
        session_id=engine.session_id, agent_profile="Spec", message_count=3, primary_cwd=str(tmp_path)
    )
    async with app.run_test(size=(80, 32)) as pilot:
        main = pilot.app.screen
        assert isinstance(main, MainScreen)
        panel = main.query_one(ChatPanel)
        await bus.publish(restored, raise_handler_errors=True)
        await panel.wait_replay_complete()
        assert len(panel.query(ContextFoldWidget)) == 1
        command = UserRollback(session_id=engine.session_id, target_turn=2 if keep_fold else 1, revert_changes=False)
        # Use the frontend publisher, real checkpoint replacement and result consumer.
        await main._rollback_controller._publish(command)
        assert command.result is not None and command.result.error is None
        assert command.result.rollback is not None and command.result.rollback.reached_target is True
        assert command.result.rollback.target_turn == command.target_turn
        await panel.wait_replay_complete()
        await pilot.pause()
        headline = "Discarded turn 3." if keep_fold else "Discarded turn 2 and later turns."
        assert any(notice.message == headline for notice in app._notifications)
        assert len(panel.query(ContextFoldWidget)) == int(keep_fold)
        assert [message.text for message in panel.query(UserMessage)] == [
            "before compression",
            *(["after compression"] if keep_fold else []),
        ]


@pytest.mark.parametrize("entry", ["interrupted", "message"])
async def test_main_screen_mouse_rollback_needs_no_model_and_restores_first_prompt(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    entry: str,
) -> None:
    bus = EventBus()
    engine = _FirstTurnEngine(tmp_path / "mutations")
    app = make_chrys_app(tmp_path / "state", engine=engine, event_bus=bus)
    requests: list[UserRollback] = []

    async def restore(event: UserRollback) -> None:
        requests.append(event)
        event.result = SessionTransitionResult(
            request_id=event.event_id,
            committed=True,
            runtime_session_id="restored",
            rollback=RollbackResult(
                session_id="restored", target_turn=0, reached_target=True, rolled_back_user_text="Edit this prompt"
            ),
        )

    await bus.subscribe(UserRollback, restore)
    async with app.run_test(size=(80, 32)) as pilot:
        screen = app.screen
        assert isinstance(screen, MainScreen)

        def forbidden_model_check() -> bool:
            raise AssertionError("Rollback must not consult model configuration")

        monkeypatch.setattr(screen, "_model_unconfigured", forbidden_model_check)
        panel = screen.query_one(ChatPanel)
        await panel.add_user_message("Edit this prompt")
        panel.apply_turn_started(1)
        await panel.add_interrupted("Execution interrupted by user")
        screen.query_one(InputBar).retry_mode = True
        if entry == "interrupted":
            button = panel.query_one(InterruptedMessage).query_one(".status-rollback-btn", Button)
        else:
            button = panel.query_one(UserMessage).query_one(MessageRollbackButton)
        await click_when_settled(pilot, button)
        # Both entries ask even for the latest turn without file changes.
        await wait_for(lambda: isinstance(app.screen, ConfirmDialog) and app.screen.is_mounted, pilot=pilot)
        assert requests == []
        await click_when_settled(pilot, "#confirm-yes")
        await wait_for(
            lambda: (
                len(requests) == 1 and screen.query_one(InputBar).value == "Edit this prompt" and app.screen is screen
            ),
            pilot=pilot,
            description="first-turn rollback restores the welcome composer",
        )
        assert requests[0].preview_id == "latest-preview"
        assert requests[0].expected_conversation_revision == 7
        assert requests[0].relative_turns == (1 if entry == "interrupted" else None)
        assert requests[0].target_turn == 0
        assert not list(panel.query(UserMessage))
        assert not list(panel.query(InterruptedMessage))
        assert panel.query_one(WelcomeWidget).display
        text_area = screen.query_one(InputBar).query_one("#chat-input", TextArea)
        assert text_area.has_focus
        assert text_area.cursor_location == (0, len("Edit this prompt"))


@pytest.mark.parametrize("target_turn", [0, 1])
async def test_committed_rollback_reports_files_and_later_failure_in_one_toast(tmp_path, target_turn):
    bus = EventBus()
    app = make_chrys_app(tmp_path / "state", engine=_FirstTurnEngine(tmp_path / "mutations"), event_bus=bus)
    commands = []

    async def reached_target_then_failed(command: UserRollback) -> None:
        commands.append(command)
        command.result = SessionTransitionResult(
            request_id=command.event_id,
            session_id="restored",
            committed=True,
            runtime_session_id="restored",
            error=Error(code="rollback_failed", message="file batch failed; final session save failed"),
            rollback=RollbackResult(
                session_id="restored",
                target_turn=target_turn,
                reached_target=True,
                rolled_back_user_text="restored prompt",
                restore_results=[RestoreResult(str(tmp_path / "kept.py"), RestoreOutcome.FAILED, "blob missing")],
            ),
        )

    await bus.subscribe(UserRollback, reached_target_then_failed)
    errors = await capture_events(bus, Error)
    terminals = []
    await bus.subscribe(SessionTransitionResult, lambda event: collect_events(terminals, event))
    async with app.run_test(size=(80, 32), notifications=True) as pilot:
        main = app.screen
        assert isinstance(main, MainScreen)
        panel = main.query_one(ChatPanel)
        await panel.add_user_message("discarded prompt")
        main._state.run.has_messages = True
        composer = main.query_one(InputBar)
        composer.lock_with_text()
        before = tuple(app._notifications)
        command = UserRollback(target_turn=target_turn, session_id="restored")
        await main._rollback_controller._publish(command)
        await wait_for(lambda: len(app._notifications) > len(before), pilot=pilot)
        notices = [notice for notice in app._notifications if notice not in before]
        assert len(notices) == 1
        assert notices[0].severity == "error"
        assert "kept.py" in notices[0].message and "blob missing" in notices[0].message
        assert "file batch failed" in notices[0].message and "final session save failed" in notices[0].message
        error_cards = list(panel.query(ErrorMessage))
        assert len(error_cards) == 1
        assert "kept.py" in error_cards[0]._text and "file batch failed" in error_cards[0]._text
        assert composer.value == "restored prompt" and composer.locked is False
        if target_turn == 0:
            assert panel.query_one(WelcomeWidget).display
            assert not list(panel.query(UserMessage))
        else:
            assert [message.text for message in panel.query(UserMessage)] == ["discarded prompt"]
        assert (
            command.result is not None
            and command.result.error.message == "file batch failed; final session save failed"
        )
        assert errors == [] and terminals == []


async def test_stale_uncommitted_rollback_result_preserves_new_session_loading(tmp_path):
    bus = EventBus()
    app = make_chrys_app(tmp_path / "state", engine=_FirstTurnEngine(tmp_path / "mutations"), event_bus=bus)
    entered, release = asyncio.Event(), asyncio.Event()

    async def refuse_after_session_change(command: UserRollback) -> None:
        entered.set()
        await release.wait()
        command.result = SessionTransitionResult(
            request_id=command.event_id,
            session_id=command.session_id,
            error=Error(code="rollback_failed", message="The session changed."),
        )

    await bus.subscribe(UserRollback, refuse_after_session_change)
    async with app.run_test(size=(80, 32), notifications=True) as pilot:
        main = app.screen
        assert isinstance(main, MainScreen)
        await bus.publish(SessionReady(session_id="original", primary_cwd=str(tmp_path)), raise_handler_errors=True)
        command = UserRollback(target_turn=0, session_id="original")
        async with running_task(main._rollback_controller._publish(command)) as rolling_back:
            await wait_for(lambda: entered.is_set() or rolling_back.done(), pilot=pilot)
            assert entered.is_set() and not rolling_back.done()
            await bus.publish(
                SessionReady(session_id="replacement", primary_cwd=str(tmp_path)), raise_handler_errors=True
            )
            main._set_agent_loading(True)
            composer = main.query_one(InputBar)
            composer.value = "new session draft"
            composer.lock_with_text()
            main._state.session.load_owner = "replacement-load"
            before = tuple(app._notifications)
            release.set()
            await rolling_back
            assert command.result is not None and command.result.committed is False
            assert main._state.run.agent_loading is True
            assert main._state.session.load_owner == "replacement-load"
            assert composer.locked is True and composer.value == "new session draft"
            assert tuple(app._notifications) == before
            main._set_agent_loading(False)
            composer.unlock_and_keep()


@pytest.mark.parametrize("entry", ["interrupted", "message"])
async def test_loading_rollback_entry_restores_button_and_shows_running_notice(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    entry: str,
) -> None:
    app = make_chrys_app(tmp_path / "state", engine=_FirstTurnEngine(tmp_path / "mutations"))
    async with app.run_test(size=(80, 32)) as pilot:
        screen = app.screen
        assert isinstance(screen, MainScreen)
        panel = screen.query_one(ChatPanel)
        await panel.add_user_message("Edit this prompt")
        panel.apply_turn_started(1)
        await panel.add_interrupted("Execution interrupted by user")
        if entry == "interrupted":
            button = panel.query_one(InterruptedMessage).query_one(".status-rollback-btn", Button)
        else:
            button = panel.query_one(UserMessage).query_one(MessageRollbackButton)
        notify = Mock()
        monkeypatch.setattr(screen, "notify", notify)
        screen._state.run.agent_loading = True

        await click_when_settled(pilot, button)

        await wait_for(
            lambda: notify.call_count == 1 and not button.disabled,
            pilot=pilot,
            description="loading rollback gives the running notice and restores its source button",
        )
        notify.assert_called_once_with(
            "Cannot discard while the agent is running.",
            title="Discard",
            severity="warning",
            timeout=3,
            markup=False,
        )
        assert app.screen is screen


async def test_main_screen_continue_hides_both_interrupted_actions(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    bus = EventBus()
    app = make_chrys_app(tmp_path, engine=_FirstTurnEngine(tmp_path / "mutations"), event_bus=bus)
    retries: list[UserRetry] = []

    async def resumed(event: UserRetry) -> None:
        event.accepted = True
        retries.append(event)

    await bus.subscribe(UserRetry, resumed)
    async with app.run_test(size=(80, 28)) as pilot:
        screen = app.screen
        assert isinstance(screen, MainScreen)
        monkeypatch.setattr(screen, "_model_unconfigured", lambda: False)
        panel = screen.query_one(ChatPanel)
        await panel.add_user_message("Original prompt")
        await panel.add_interrupted()
        composer = screen.query_one(InputBar)
        composer.retry_mode = True
        status = panel.query_one(InterruptedMessage)
        assert status.query_one(".status-rollback-btn", Button).display
        await click_when_settled(pilot, status.query_one(".status-action-btn", Button))
        await wait_for(
            lambda: len(retries) == 1 and not status.query_one(".status-action-row").display,
            pilot=pilot,
            description="Continue consumes the whole interruption action row",
        )
        assert retries[0].text == ""
        assert not status.query_one(".status-action-row").display


class _ChinesePanelApp(ChatPanelApp):
    def __init__(self) -> None:
        controller = LocaleController(Settings(locale="zh-Hans"))
        super().__init__(localization=controller.localizer)
        self.locale_controller = controller


@pytest.mark.parametrize("source", ["user", "session_closed"])
async def test_restored_interruption_has_translated_actions_on_one_row_at_60_columns(source: str) -> None:
    messages = [
        Message("user", [Content.from_text("请修改这条消息")]).to_dict(),
        Message(
            "assistant",
            [Content.from_text("Execution interrupted")],
            additional_properties={HistoryMarkerKind.KEY: HistoryMarkerKind.INTERRUPTED, "_interrupted_by": source},
        ).to_dict(),
        _marker(1).to_dict(),
    ]
    async with _ChinesePanelApp().run_test(size=(60, 24)) as pilot:
        panel = pilot.app.query_one(ChatPanel)
        await panel.replay_history(messages, rollback_targets={0})
        await panel.wait_replay_complete()
        await pilot.pause()
        user = panel.query_one(UserMessage)
        status = panel.query_one(InterruptedMessage)
        rollback = status.query_one(".status-rollback-btn", Button)
        resume = status.query_one(".status-action-btn", Button)
        assert str(rollback.label) == "撤回本轮"
        assert str(resume.label) == "继续"
        assert rich_plain(user.query_one(MessageRollbackButton).render()) == "↺ 撤回本轮及之后"
        assert rich_plain(user.query_one(MessageCopyButton).render()) == "复制"
        assert rollback.region.y == resume.region.y
        assert rollback.region.right <= 60
        assert user.query_one(MessageRollbackButton).region.height == 1


def _marker(turn: int) -> Message:
    return Message(
        "assistant", [], additional_properties={HistoryMarkerKind.KEY: HistoryMarkerKind.TURN, "_turn": turn}
    )


async def test_long_archived_tool_history_keeps_tail_first_bounded_mounting(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    count = 48
    archived: list[Message] = []
    for turn in range(1, count + 1):
        call_id = f"read-{turn}"
        archived.extend(
            (
                Message("user", [Content.from_text(f"Question {turn}")]),
                Message(
                    "assistant",
                    [Content.from_function_call(call_id=call_id, name="read_file", arguments={"path": "a.txt"})],
                ),
                Message("tool", [Content.from_function_result(call_id=call_id, result="text")]),
                Message("assistant", [Content.from_text(f"Answer {turn}\n\nMore details")]),
                _marker(turn),
            )
        )
    block = CompressedBlock(compressed_context_id="long-archive", messages=archived)
    summary = Message(
        "assistant",
        [Content.from_text("Archive summary")],
        additional_properties={HistoryMarkerKind.KEY: HistoryMarkerKind.SUMMARY, "_block_id": "long-archive"},
    )
    async with ChatPanelApp().run_test(size=(80, 24)) as pilot:
        panel = pilot.app.query_one(ChatPanel)
        original_mount = panel.mount_replay_batch
        release = asyncio.Event()
        prepend_started = asyncio.Event()
        batch_sizes: list[int] = []

        async def mount_batch(batch: list[Widget], *, before: Widget | None) -> None:
            batch_sizes.append(len(batch))
            await original_mount(batch, before=before)
            if before is not None and not prepend_started.is_set():
                prepend_started.set()
                await release.wait()

        monkeypatch.setattr(panel, "mount_replay_batch", mount_batch)
        try:
            await panel.replay_history(
                [summary.to_dict()],
                folds=[FoldItem("long-archive", "condensed", block=block)],
                rollback_targets=set(range(count)),
            )
            assert panel.replay_in_progress
            assert any(isinstance(widget, ToolGroup) for widget in panel.pending_transcript_widgets())
            assert len(list(panel.query(UserMessage))) < count
            await wait_for(prepend_started.is_set, pilot=pilot, description="archived history prepend held")
            assert panel.pending_transcript_widgets()
        finally:
            release.set()
            await panel.wait_replay_complete()
        assert all(0 < size <= REPLAY_MOUNT_BATCH_SIZE for size in batch_sizes)
        assert len(batch_sizes) > 1
        assert len(list(panel.query(UserMessage))) == count
        groups = list(panel.query(ToolGroup))
        assert len(groups) == count
        assert all(group.has_class("--compressed") for group in groups)
        assert all(message.query_one(MessageCopyButton).display for message in panel.query(UserMessage))
        assert panel.pending_transcript_widgets() == []


@pytest.mark.parametrize("with_hint", [False, True])
async def test_lost_runtime_keeps_a_localized_explanation_in_chat(tmp_path, with_hint):
    from chrys.foundation.config.errors import INVALID_SETTING

    controller = LocaleController(Settings(locale="zh-Hans"))
    app = make_chrys_app(tmp_path / "state", settings=Settings(locale="zh-Hans"))
    hint = INVALID_SETTING.bind(key="model.profile.active")
    async with app.run_test() as pilot:
        screen = app.screen
        assert isinstance(screen, MainScreen)
        screen._events._locale_controller = controller
        result = SessionTransitionResult(
            request_id="restore",
            committed=True,
            error=Error(code="session_restore_failed", message="raw failure", display_hint=hint) if with_hint else None,
        )
        await screen._events.finish_transition(result)
        await pilot.pause()
        panel = screen.query_one(ChatPanel)
        from chrys.app.tui.widgets.chat.messages import ErrorMessage

        text = "\n".join(message._text for message in panel.query(ErrorMessage))
        expected = "raw failure" if with_hint else "无法打开会话"
        assert expected in text
        notices = [str(notice.message) for notice in app._notifications]
        assert any(expected in message for message in notices)
        if with_hint:
            hint_text = controller.localizer.render(hint)
            assert hint_text in text and any(hint_text in message for message in notices)


@pytest.mark.parametrize("with_hint", [False, True])
async def test_failed_rollback_shows_remaining_recovery_directories_once(tmp_path, with_hint):
    from chrys.service.mutations.types import recovery_notices

    controller = LocaleController(Settings(locale="zh-Hans"))
    app = make_chrys_app(tmp_path / "state", settings=Settings(locale="zh-Hans"))
    async with app.run_test() as pilot:
        screen = app.screen
        assert isinstance(screen, MainScreen)
        screen._events._locale_controller = controller
        first, second = str(tmp_path / "originals"), str(tmp_path / "outputs")
        hint = next(iter(recovery_notices([], first).values())) if with_hint else None
        result = SessionTransitionResult(
            request_id="rb",
            runtime_session_id="current",
            error=Error(code="rollback_swap_failed", message="cannot publish checkpoint", display_hint=hint),
            rollback=RollbackResult(target_turn=1, recovery_path=first, swap_recovery_path=second),
        )
        await screen._events.finish_transition(result)
        await pilot.pause()
        panel = screen.query_one(ChatPanel)
        (notice,) = panel.query(ErrorMessage)
        (notification,) = (str(n.message) for n in app._notifications if "cannot publish" in str(n.message))
        for text in (notice._text, notification):
            assert "cannot publish checkpoint" in text
            assert text.count("恢复文件保留在") == 2
            assert text.count(first) == text.count(second) == 1
