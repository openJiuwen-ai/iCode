# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Pending rollback input must keep its target across preview reflow and layered dialogs."""

from __future__ import annotations

from pathlib import Path

import pytest
from textual import events
from textual.widgets import Button, OptionList, Select

from chrys.app.tui.screens.dialogs.confirm import ConfirmDialog, RollbackNoticeDialog
from chrys.app.tui.screens.diff.rollback_modal import RollbackModal, RollbackProgressModal
from chrys.app.tui.screens.diff.screen import CheckableTree, DiffPeriodPane
from chrys.app.tui.widgets.chat.messages import UserMessage
from chrys.app.tui.widgets.checkbox import Checkbox
from chrys.foundation.events import types as ev
from chrys.service.mutations.types import MutationOp, MutationSource
from tests.app.tui.screens.main.test_background_tasks_flow import _task
from tests.app.tui.screens.main.test_rollback_spec_entries import (
    click_message_rollback,
    drain,
    running_session,
    submit,
)
from tests.app.tui.screens.test_rollback_modal import (
    _make_tracker_with_two_changes,
    _ModalHostApp,
    _wait_for_content_ready,
)
from tests.support.event_capture import capture_events
from tests.support.pilot_barrier import screen_is_settled
from tests.support.tui_helpers import click_when_settled
from tests.support.waiting import ENGINE_TEST_WAIT_TIMEOUT, ENGINE_TURN_TIMEOUT, wait_for, with_wait_deadline


@pytest.fixture(autouse=True)
def no_native_git_watcher(monkeypatch):
    """The rollback contract does not involve macOS native Git watching."""
    monkeypatch.setattr(
        "chrys.app.tui.util.git_branch.GitBranchMonitor._start_observer", lambda _monitor, _target: None
    )


def _click(app, x: int, y: int) -> None:
    for event_type in (events.MouseDown, events.MouseUp):
        app.post_message(event_type(None, x, y, 0, 0, 1, False, False, False))


def _key(app, token: str) -> None:
    app.post_message(events.Key(token, " " if token == "space" else token if len(token) == 1 else None))


def _record_two_file_changes(session) -> list[Path]:
    files = [Path.cwd() / name for name in ("a.txt", "b.txt")]
    tracker = session.engine.mutation_tracker
    for path in files:
        path.write_text("original", encoding="utf-8")
        mutation = tracker.record(str(path), MutationOp.MODIFY, MutationSource.EDIT_FILE, path.name)
        assert mutation is not None
        path.write_text("changed", encoding="utf-8")
        tracker.record_after(mutation)
    return files


def _record_first_file_change(session) -> Path:
    first = Path.cwd() / "first.txt"
    first.write_text("before", encoding="utf-8")
    tracker = session.engine.mutation_tracker
    mutation = tracker.record(str(first), MutationOp.MODIFY, MutationSource.EDIT_FILE, "first-edit")
    assert mutation is not None
    first.write_text("first edit", encoding="utf-8")
    tracker.record_after(mutation)
    return first


async def _open_rollback_modal(session, *, start: str) -> RollbackModal:
    app, pilot = session.app, session.pilot
    await click_message_rollback(session, "second")
    await wait_for(
        lambda: (
            isinstance(app.screen, RollbackModal)
            and app.screen.is_mounted
            and app.screen._content_ready
            and screen_is_settled(app, app.screen)
        ),
        pilot=pilot,
        timeout=ENGINE_TURN_TIMEOUT,
        description="rollback picker ready",
    )
    modal = app.screen
    assert isinstance(modal, RollbackModal)
    assert len(modal.query_one(DiffPeriodPane).selected_paths()) == 2
    assert len(list(modal.query(".code-left"))) == 1
    assert len(list(modal.query(".code-right"))) == 1
    if start == "footer":
        footer = modal.query_one(Checkbox)
        await click_when_settled(pilot, footer)
        await click_when_settled(pilot, footer)
        await wait_for(
            lambda: (
                modal.query_one(Checkbox).has_focus
                and modal.query_one(Checkbox).value
                and screen_is_settled(app, modal)
            ),
            pilot=pilot,
            description="revert checkbox focused and checked",
        )
    else:
        tree = modal.query_one(".workspace-tree", CheckableTree)
        await click_when_settled(pilot, tree, offset=(6, 0))
        await wait_for(
            lambda: tree.has_focus and screen_is_settled(app, modal),
            pilot=pilot,
            description="file tree focused",
        )
    return modal


async def _run_inputs(session, modal: RollbackModal, sequence: str, *, stepwise: bool) -> None:
    app, pilot = session.app, session.pilot
    for token in sequence.split():
        if token == "click":
            if app.screen is modal:
                button = modal.query_one("#btn-rollback", Button)
                _click(app, button.region.x + 1, button.region.y + 1)
        else:
            _key(app, token)
        if stepwise:
            await pilot.pause()
            await wait_for(
                lambda: app.screen is not modal or screen_is_settled(app, modal),
                pilot=pilot,
                timeout=ENGINE_TURN_TIMEOUT,
                description="rollback modal settled after input",
            )


async def _wait_outcome(session, requests: list[ev.UserRollback]) -> None:
    app, pilot, main = session.app, session.pilot, session.main
    await pilot.pause()
    await wait_for(
        lambda: app.screen is main and not main._rollback_controller._entry_pending and screen_is_settled(app, main),
        pilot=pilot,
        timeout=ENGINE_TURN_TIMEOUT,
        description="rollback outcome settled on the main screen",
    )
    if requests:
        await wait_for(
            lambda: all(request.result is not None for request in requests),
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="rollback result settled",
        )


def _rollback_actual(session, files: list[Path], requests: list[ev.UserRollback]):
    summary = [
        (
            request.target_turn,
            request.revert_changes,
            [Path(path).name for path in (request.selected_paths or [])],
        )
        for request in requests
    ]
    contents = [path.read_text(encoding="utf-8") for path in files]
    return summary, session.engine.current_turn_number, contents


@pytest.mark.parametrize("stepwise", [True, False], ids=["stepwise", "burst"])
@pytest.mark.parametrize(
    "sequence",
    [
        "space shift+tab shift+tab shift+tab shift+tab enter",
        "space shift+tab tab tab tab enter",
    ],
    ids=["reverse", "reverse-then-forward"],
)
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_preview_reflow_keeps_reverse_focus_cancel_intent(
    agent_engine, tmp_path, monkeypatch, sequence: str, stepwise: bool
) -> None:
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        await submit(session, "first")
        await submit(session, "second")
        files = _record_two_file_changes(session)
        requests = await capture_events(session.bus, ev.UserRollback)
        modal = await _open_rollback_modal(session, start="footer")
        await _run_inputs(session, modal, sequence, stepwise=stepwise)
        await _wait_outcome(session, requests)
        actual = _rollback_actual(session, files, requests)
        assert actual == ([], 2, ["changed", "changed"]), actual


@pytest.mark.parametrize("stepwise", [True, False], ids=["stepwise", "burst"])
@pytest.mark.parametrize(
    ("sequence", "expected_requests", "expected_turn"),
    [
        ("down enter tab tab tab enter click", [(1, False, [])], 1),
        ("space tab tab tab tab enter click", [], 2),
    ],
    ids=["tree-switch-unchecks", "space-then-cancel"],
)
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_queued_keyboard_decision_survives_late_click(
    agent_engine,
    tmp_path,
    monkeypatch,
    sequence: str,
    expected_requests: list[tuple[int, bool, list[str]]],
    expected_turn: int,
    stepwise: bool,
) -> None:
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        await submit(session, "first")
        await submit(session, "second")
        files = _record_two_file_changes(session)
        requests = await capture_events(session.bus, ev.UserRollback)
        modal = await _open_rollback_modal(session, start="tree")
        await _run_inputs(session, modal, sequence, stepwise=stepwise)
        await _wait_outcome(session, requests)
        actual = _rollback_actual(session, files, requests)
        assert actual == (expected_requests, expected_turn, ["changed", "changed"]), actual


@pytest.mark.parametrize("layered", [True, False], ids=["progress-and-stop-ask", "single-ask"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_stop_task_cancel_keeps_draft_against_old_enter_and_accepts_fresh_enter(
    agent_engine, tmp_path, monkeypatch, layered: bool
) -> None:
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        await submit(session, "first")
        app, pilot = session.app, session.pilot
        session.chat.load_text("unsent draft")
        await wait_for(
            lambda: session.chat.has_focus and session.chat.text == "unsent draft",
            pilot=pilot,
            description="draft ready in the composer",
        )
        sent = await capture_events(session.bus, ev.UserMessage)
        if layered:
            await session.bus.publish(
                ev.BackgroundTasksChanged(session_id=session.engine.session_id, tasks=(_task(),)),
                raise_handler_errors=True,
            )
            await wait_for(lambda: session.main.background_tasks_running, pilot=pilot, description="task projected")

        await click_message_rollback(session, "first")
        await wait_for(
            lambda: (
                isinstance(app.screen, ConfirmDialog) and app.screen.is_mounted and screen_is_settled(app, app.screen)
            ),
            pilot=pilot,
            description="first rollback confirmation",
        )
        if layered:
            await click_when_settled(pilot, "#confirm-yes")
            await wait_for(
                lambda: (
                    isinstance(app.screen, RollbackNoticeDialog)
                    and app.screen.is_mounted
                    and screen_is_settled(app, app.screen)
                ),
                pilot=pilot,
                description="stop background task confirmation",
            )
            assert any(isinstance(screen, RollbackProgressModal) for screen in app.screen_stack)
        else:
            assert not any(isinstance(screen, RollbackProgressModal) for screen in app.screen_stack)

        assert app.get_widget_at(1, 1)[0] is app.screen
        late_enter = events.Key("enter", None)
        _click(app, 1, 1)
        await wait_for(
            lambda: app.screen is session.main and screen_is_settled(app, session.main),
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="main screen restored after cancelling rollback",
        )
        assert session.chat.has_focus
        assert session.chat.text == "unsent draft"

        app.post_message(late_enter)
        await pilot.pause()
        await wait_for(
            lambda: screen_is_settled(app, session.main),
            pilot=pilot,
            description="late Enter handled",
        )
        if session.chat.text != "unsent draft":
            # When a broken delivery cleared the draft, finish its turn so the failure names the result.
            await wait_for(lambda: bool(sent), pilot=pilot, description="late Enter submission observed")
            await drain(session.engine)
        observed = (session.chat.text, [event.text for event in sent], session.engine.current_turn_number)
        assert observed == ("unsent draft", [], 1), observed

        await pilot.press("enter")
        await wait_for(lambda: bool(sent), pilot=pilot, description="fresh Enter submits the kept draft")
        await drain(session.engine)
        assert [event.text for event in sent] == ["unsent draft"]
        assert session.chat.text == ""
        assert session.engine.current_turn_number == 2


@pytest.mark.parametrize("stepwise", [True, False], ids=["stepwise", "burst"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_no_file_turns_menu_tab_round_trip_keeps_history_and_reopens_menu(
    agent_engine, tmp_path, monkeypatch, stepwise: bool
) -> None:
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        await submit(session, "first")
        await submit(session, "second")
        requests = await capture_events(session.bus, ev.UserRollback)
        await click_message_rollback(session, "first")
        app, pilot = session.app, session.pilot
        await wait_for(
            lambda: (
                isinstance(app.screen, RollbackModal)
                and app.screen.is_mounted
                and app.screen._content_ready
                and screen_is_settled(app, app.screen)
            ),
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="rollback picker ready",
        )
        modal = app.screen
        assert isinstance(modal, RollbackModal)
        assert not list(modal.query(CheckableTree))
        picker = modal.query_one(Select)
        overlay = picker.query_one(OptionList)
        await pilot.click(picker, offset=(4, 1))
        await wait_for(
            lambda: picker.expanded and overlay.has_focus and screen_is_settled(app, modal),
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="rollback turn menu expanded",
        )
        for key in ("tab", "shift+tab", "enter"):
            app.post_message(events.Key(key, None))
            if stepwise:
                await pilot.pause()
                await wait_for(
                    lambda: app.screen is not modal or screen_is_settled(app, modal),
                    pilot=pilot,
                    timeout=ENGINE_TURN_TIMEOUT,
                    description="rollback modal settled after key",
                )
        await wait_for(
            lambda: (
                (app.screen is modal and picker.expanded and overlay.has_focus and screen_is_settled(app, modal))
                or bool(requests)
            ),
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="menu reopened or rollback requested",
        )
        if requests:
            await wait_for(
                lambda: requests[0].result is not None,
                pilot=pilot,
                timeout=ENGINE_TURN_TIMEOUT,
                description="unexpected rollback settled",
            )
        outcome = (
            [(request.target_turn, request.revert_changes) for request in requests],
            session.engine.current_turn_number,
            app.screen is modal,
            picker.expanded,
            overlay.has_focus,
            [message.text for message in session.main.query(UserMessage)],
        )
        assert outcome == ([], 2, True, True, True, ["first", "second"]), outcome


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_picker_change_during_initial_reveal_loads_latest_target(agent_engine, tmp_path, monkeypatch) -> None:
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        await submit(session, "first")
        await submit(session, "second")
        _record_two_file_changes(session)
        original_reveal = RollbackModal._reveal_deferred_content
        selected_target: list[int] = []

        async def reveal(modal: RollbackModal, content) -> None:
            picker = modal.query_one("#rollback-turn-select", Select)
            if not selected_target:
                selected_target.append(0)
                picker.value = 0
            await original_reveal(modal, content)

        monkeypatch.setattr(RollbackModal, "_reveal_deferred_content", reveal)
        requests = await capture_events(session.bus, ev.UserRollback)
        await click_message_rollback(session, "second")
        app, pilot = session.app, session.pilot
        await wait_for(
            lambda: (
                isinstance(app.screen, RollbackModal)
                and app.screen.is_mounted
                and app.screen._content_ready
                and not app.screen._preview_refreshing
                and app.screen.query_one("#rollback-turn-select", Select).value == 0
                and screen_is_settled(app, app.screen)
            ),
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="latest target loaded after initial reveal",
        )
        modal = app.screen
        assert isinstance(modal, RollbackModal)
        assert len(modal.query_one(DiffPeriodPane).selected_paths()) == 2
        assert not modal.query_one("#btn-rollback", Button).disabled
        await click_when_settled(pilot, "#btn-rollback")
        await wait_for(
            lambda: bool(requests) and requests[0].result is not None,
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="latest target confirmed",
        )
        assert requests[0].target_turn == 0


async def _settle_modal_input(host: _ModalHostApp, modal: RollbackModal, pilot) -> None:
    await pilot.pause()
    await wait_for(
        lambda: host._exception is not None or host.dismiss_result != "<unset>" or screen_is_settled(host, modal),
        pilot=pilot,
        description="rollback modal settled after input",
    )
    if host._exception is not None:
        raise host._exception


def _choice_summary(choice: object) -> tuple[object, object, list[str]]:
    assert isinstance(choice, tuple) and len(choice) >= 3
    return choice[0], choice[1], sorted(Path(path).name for path in (choice[2] or []))


async def _confirm_host_choice(host: _ModalHostApp, modal: RollbackModal, pilot) -> object:
    button = modal.query_one("#btn-rollback", Button)
    await wait_for(
        lambda: not button.disabled and not modal._preview_refreshing and screen_is_settled(host, modal),
        pilot=pilot,
        description="rollback confirmation ready",
    )
    await click_when_settled(pilot, "#btn-rollback")
    await wait_for(lambda: host.dismiss_result != "<unset>", pilot=pilot, description="rollback choice delivered")
    return host.dismiss_result


@pytest.mark.parametrize("stepwise", [True, False], ids=["stepwise", "burst"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_no_file_turns_menu_down_tab_round_trip_keeps_selected_turn_and_restores_draft(
    agent_engine, tmp_path, monkeypatch, stepwise: bool
) -> None:
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        await submit(session, "first")
        await submit(session, "second")
        requests = await capture_events(session.bus, ev.UserRollback)
        await click_message_rollback(session, "first")
        app, pilot = session.app, session.pilot
        await wait_for(
            lambda: (
                isinstance(app.screen, RollbackModal)
                and app.screen.is_mounted
                and app.screen._content_ready
                and screen_is_settled(app, app.screen)
            ),
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="rollback picker ready",
        )
        modal = app.screen
        assert isinstance(modal, RollbackModal)
        picker = modal.query_one(Select)
        overlay = picker.query_one(OptionList)
        modal.set_focus(picker)
        await wait_for(
            lambda: picker.has_focus and screen_is_settled(app, modal),
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="turn picker focused",
        )
        await pilot.press("enter")
        await wait_for(
            lambda: picker.expanded and overlay.has_focus and screen_is_settled(app, modal),
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="turn menu opened for target selection",
        )
        await pilot.press("up")
        await pilot.pause()
        await pilot.press("enter")
        await wait_for(
            lambda: (
                picker.value == 1
                and not picker.expanded
                and not modal._preview_refreshing
                and screen_is_settled(app, modal)
            ),
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="keep first turn selected",
        )
        await pilot.press("enter")
        await wait_for(
            lambda: picker.expanded and overlay.has_focus and screen_is_settled(app, modal),
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="turn menu reopened for round trip",
        )
        for token in ("down", "tab", "shift+tab", "enter", "enter"):
            _key(app, token)
            if stepwise:
                await pilot.pause()
                await wait_for(
                    lambda: app.screen is not modal or screen_is_settled(app, modal),
                    pilot=pilot,
                    timeout=ENGINE_TURN_TIMEOUT,
                    description="rollback modal settled after key",
                )
        await pilot.pause()
        await wait_for(
            lambda: (
                app.screen is not modal
                or (not picker.expanded and not modal._preview_refreshing and screen_is_settled(app, modal))
            ),
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="turn menu round trip settled",
        )
        selected = picker.value
        button = modal.query_one("#btn-rollback", Button)
        await wait_for(
            lambda: not button.disabled and not modal._preview_refreshing and screen_is_settled(app, modal),
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="rollback confirmation ready",
        )
        await click_when_settled(pilot, "#btn-rollback")
        await wait_for(
            lambda: (
                bool(requests)
                and all(request.result is not None for request in requests)
                and bool(session.chat.text)
                and app.screen is session.main
                and not session.main._rollback_controller._entry_pending
                and screen_is_settled(app, session.main)
            ),
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="rollback delivered with restored draft",
        )
        actual = (
            selected,
            [(request.target_turn, request.revert_changes, request.selected_paths) for request in requests],
            session.engine.current_turn_number,
            [message.text for message in session.main.query(UserMessage)],
            session.chat.text,
        )
        assert actual == (1, [(1, False, None)], 1, ["first"], "second"), actual
        assert len(requests) == 1


@pytest.mark.parametrize("stepwise", [True, False], ids=["stepwise", "burst"])
@pytest.mark.parametrize("token", ["up", "b"], ids=["navigation-up", "search-b"])
async def test_menu_reopen_after_abandon_ignores_old_navigation_and_search(
    tmp_path: Path, token: str, stepwise: bool
) -> None:
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path),
        available_turns=[0, 1, 2],
        cwd=str(tmp_path),
        initial_selection=0,
        turn_prompts={1: "alpha one", 2: "bravo two", 3: "charlie three"},
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 36)) as pilot:
        await _wait_for_content_ready(modal, pilot)
        picker = modal.query_one(Select)
        overlay = picker.query_one(OptionList)
        modal.set_focus(picker)
        await wait_for(lambda: picker.has_focus and screen_is_settled(host, modal), pilot=pilot)
        _key(host, "enter")
        await _settle_modal_input(host, modal, pilot)
        await wait_for(
            lambda: picker.expanded and overlay.has_focus and screen_is_settled(host, modal),
            pilot=pilot,
            description="turn menu expanded",
        )
        for key in (token, "tab", "shift+tab", "enter", "enter"):
            _key(host, key)
            if stepwise:
                await _settle_modal_input(host, modal, pilot)
        await _settle_modal_input(host, modal, pilot)
        await wait_for(
            lambda: not picker.expanded and not modal._preview_refreshing and screen_is_settled(host, modal),
            pilot=pilot,
            description="turn menu round trip settled",
        )
        selected = picker.value
        choice = await _confirm_host_choice(host, modal, pilot)
        assert (selected, _choice_summary(choice)) == (0, (0, True, ["a.txt", "b.txt"]))


@pytest.mark.parametrize("stepwise", [True, False], ids=["stepwise", "burst"])
@pytest.mark.parametrize("page_key", ["pagedown", "pageup"])
async def test_menu_reopen_after_page_abandon_keeps_original_turn(
    tmp_path: Path, page_key: str, stepwise: bool
) -> None:
    turns = list(range(35))
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path),
        available_turns=turns,
        turn_prompts={i + 1: f"{chr(ord('a') + (i % 26))} prompt {i}" for i in turns},
        cwd=str(tmp_path),
        initial_selection=17,
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 30)) as pilot:
        await _wait_for_content_ready(modal, pilot)
        picker = modal.query_one(Select)
        overlay = picker.query_one(OptionList)
        modal.set_focus(picker)
        await wait_for(lambda: picker.has_focus and screen_is_settled(host, modal), pilot=pilot)
        _key(host, "enter")
        await _settle_modal_input(host, modal, pilot)
        await wait_for(
            lambda: picker.expanded and overlay.has_focus and screen_is_settled(host, modal),
            pilot=pilot,
            description="turn menu expanded",
        )
        for key in (page_key, "tab", "shift+tab", "enter", "enter"):
            _key(host, key)
            if stepwise:
                await _settle_modal_input(host, modal, pilot)
        await _settle_modal_input(host, modal, pilot)
        await wait_for(
            lambda: not picker.expanded and not modal._preview_refreshing and screen_is_settled(host, modal),
            pilot=pilot,
            description="turn menu round trip settled",
        )
        selected = picker.value
        choice = await _confirm_host_choice(host, modal, pilot)
        assert (selected, _choice_summary(choice)) == (17, (17, False, []))


@pytest.mark.parametrize("stepwise", [True, False], ids=["stepwise", "burst"])
async def test_menu_reopen_new_first_char_searches_without_previous_query(tmp_path: Path, stepwise: bool) -> None:
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path),
        available_turns=[0, 1, 2],
        cwd=str(tmp_path),
        initial_selection=0,
        turn_prompts={1: "alpha one", 2: "bravo two", 3: "charlie three"},
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 36)) as pilot:
        await _wait_for_content_ready(modal, pilot)
        picker = modal.query_one(Select)
        overlay = picker.query_one(OptionList)
        modal.set_focus(picker)
        await wait_for(lambda: picker.has_focus and screen_is_settled(host, modal), pilot=pilot)
        _key(host, "enter")
        await _settle_modal_input(host, modal, pilot)
        await wait_for(
            lambda: picker.expanded and overlay.has_focus and screen_is_settled(host, modal),
            pilot=pilot,
            description="turn menu expanded",
        )
        _key(host, "b")
        await _settle_modal_input(host, modal, pilot)
        assert overlay.highlighted == 1
        for key in ("tab", "shift+tab", "enter"):
            _key(host, key)
            if stepwise:
                await _settle_modal_input(host, modal, pilot)
        _key(host, "c")
        await _settle_modal_input(host, modal, pilot)
        assert picker.expanded and overlay.has_focus
        assert picker.value == 0
        assert overlay.highlighted == 0
        _key(host, "enter")
        await _settle_modal_input(host, modal, pilot)
        await wait_for(
            lambda: not picker.expanded and not modal._preview_refreshing and screen_is_settled(host, modal),
            pilot=pilot,
            description="fresh search selection committed",
        )
        assert picker.value == 2


@pytest.mark.parametrize("stepwise", [True, False], ids=["stepwise", "burst"])
async def test_menu_pointer_blur_reopen_new_first_char_searches_without_previous_query(
    tmp_path: Path, stepwise: bool
) -> None:
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path),
        available_turns=[0, 1, 2],
        cwd=str(tmp_path),
        initial_selection=0,
        turn_prompts={1: "alpha one", 2: "bravo two", 3: "charlie three"},
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 36)) as pilot:
        await _wait_for_content_ready(modal, pilot)
        picker = modal.query_one(Select)
        overlay = picker.query_one(OptionList)
        footer = modal.query_one(Checkbox)
        modal.set_focus(picker)
        await wait_for(lambda: picker.has_focus and screen_is_settled(host, modal), pilot=pilot)
        _key(host, "enter")
        await _settle_modal_input(host, modal, pilot)
        await wait_for(
            lambda: picker.expanded and overlay.has_focus and screen_is_settled(host, modal),
            pilot=pilot,
            description="turn menu expanded",
        )
        _key(host, "b")
        await _settle_modal_input(host, modal, pilot)
        assert overlay.highlighted == 1
        footer_x, footer_y = footer.region.x + 1, footer.region.y
        title_x, title_y = picker.region.x + 5, picker.region.y + 1
        _click(host, footer_x, footer_y)
        if stepwise:
            await _settle_modal_input(host, modal, pilot)
            assert footer.has_focus and not overlay.has_focus and not picker.expanded
        _click(host, title_x, title_y)
        if stepwise:
            await _settle_modal_input(host, modal, pilot)
        _key(host, "c")
        await _settle_modal_input(host, modal, pilot)
        assert picker.expanded and overlay.has_focus
        assert picker.value == 0
        assert overlay.highlighted == 0
        _key(host, "enter")
        await _settle_modal_input(host, modal, pilot)
        await wait_for(
            lambda: not picker.expanded and not modal._preview_refreshing and screen_is_settled(host, modal),
            pilot=pilot,
            description="fresh search selection committed",
        )
        assert picker.value == 2


@pytest.mark.parametrize("stepwise", [True, False], ids=["stepwise", "burst"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_file_switch_then_turn_chain_confirms_latest_turn(
    agent_engine, tmp_path, monkeypatch, stepwise: bool
) -> None:
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        await submit(session, "first")
        first = _record_first_file_change(session)
        await submit(session, "second")
        files = _record_two_file_changes(session)
        all_files = [first, *files]
        requests = await capture_events(session.bus, ev.UserRollback)
        modal = await _open_rollback_modal(session, start="tree")
        picker = modal.query_one(Select)
        assert picker.value == 1
        await _run_inputs(session, modal, "down enter shift+tab enter down enter enter up enter", stepwise=stepwise)
        app, pilot = session.app, session.pilot
        await pilot.pause()
        await wait_for(
            lambda: not modal._preview_refreshing and screen_is_settled(app, modal),
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="rollback modal settled after chained turn inputs",
        )
        await click_when_settled(pilot, "#btn-rollback")
        await _wait_outcome(session, requests)
        await wait_for(
            lambda: bool(requests) and all(request.result is not None for request in requests),
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="rollback request completed",
        )
        actual = _rollback_actual(session, all_files, requests)
        assert len(requests) == 1
        assert actual == ([(1, True, ["a.txt", "b.txt"])], 1, ["first edit", "original", "original"])


@pytest.mark.parametrize("stepwise", [True, False], ids=["stepwise", "burst"])
@pytest.mark.parametrize(
    ("sequence", "expected_turn", "expected_menu"),
    [
        ("down enter shift+tab enter up enter", 0, False),
        ("down enter shift+tab enter up enter enter", 0, True),
        ("down enter shift+tab enter up enter shift+tab enter", None, False),
    ],
    ids=["select-first-turn", "reopen", "cancel-tail"],
)
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_file_switch_then_turn_chain_tail_matches_stepwise(
    agent_engine, tmp_path, monkeypatch, stepwise: bool, sequence: str, expected_turn: int | None, expected_menu: bool
) -> None:
    async with running_session(agent_engine, tmp_path, monkeypatch) as session:
        await submit(session, "first")
        first = _record_first_file_change(session)
        await submit(session, "second")
        files = _record_two_file_changes(session)
        all_files = [first, *files]
        requests = await capture_events(session.bus, ev.UserRollback)
        modal = await _open_rollback_modal(session, start="tree")
        picker = modal.query_one(Select)
        await _run_inputs(session, modal, sequence, stepwise=stepwise)
        app, pilot = session.app, session.pilot
        if expected_turn is None:
            await _wait_outcome(session, requests)
            assert app.screen is session.main
            assert not requests
            assert _rollback_actual(session, all_files, requests) == ([], 2, ["first edit", "changed", "changed"])
            return
        await pilot.pause()
        await wait_for(
            lambda: not modal._preview_refreshing and screen_is_settled(app, modal),
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="rollback modal settled after chained turn inputs",
        )
        assert app.screen is modal
        assert picker.expanded is expected_menu
        assert picker.value == expected_turn
        if expected_menu:
            assert picker.query_one(OptionList).has_focus
            app.post_message(events.Key("escape", None))
            await _wait_outcome(session, requests)
            assert not requests
            assert _rollback_actual(session, all_files, requests) == ([], 2, ["first edit", "changed", "changed"])
            return
        await click_when_settled(pilot, "#btn-rollback")
        await _wait_outcome(session, requests)
        await wait_for(
            lambda: bool(requests) and all(request.result is not None for request in requests),
            pilot=pilot,
            timeout=ENGINE_TURN_TIMEOUT,
            description="rollback request completed",
        )
        assert _rollback_actual(session, all_files, requests) == (
            [(0, True, ["a.txt", "b.txt", "first.txt"])],
            0,
            ["before", "original", "original"],
        )
