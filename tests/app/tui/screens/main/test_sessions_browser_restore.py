# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Restoring the chat selected in the F1 sessions browser or the workspace sidebar."""

from __future__ import annotations

from pathlib import Path

import pytest
from textual.widgets import DataTable, Tree

from chrys.app.tui.screens.main.session_handlers import RestoreRequest
from chrys.app.tui.screens.sessions.presenter import SessionPick, WorkflowSessionPick
from chrys.app.tui.screens.sessions.screen import SessionsScreen
from chrys.app.tui.widgets.chrome.input_bar import InputBar
from chrys.app.tui.widgets.sidebar.workspaces import WorkspacePanel
from chrys.foundation.events.types import Error, SessionRestore
from chrys.kernel import Message
from tests.support.event_capture import capture_events
from tests.support.tui_app_harness import make_chrys_app
from tests.support.tui_helpers import settle_workspace_page_reads
from tests.support.waiting import wait_for
from tests.support.workspace_registry import corrupt_workspace_registry, save_chat_session

from ._workflow_support import WorkflowEngine


@pytest.mark.parametrize("sending", [True, False])
async def test_a_skipped_f1_restore_says_the_previous_message_is_still_sending(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, sending: bool
) -> None:
    app = make_chrys_app(tmp_path / "sessions", engine=WorkflowEngine())
    async with app.run_test(size=(145, 45)) as pilot:
        main = app._main_screen
        store = main._services.state_store if main is not None else None
        if main is None or store is None:
            raise AssertionError("the app has no main screen or state store")
        await store.save_session("saved", {"messages": [Message("user", ["hello"])]}, primary_cwd=str(tmp_path))
        await pilot.press("f1")
        await wait_for(
            lambda: isinstance(app.screen, SessionsScreen) and app.screen.is_mounted and not app.screen._loading,
            pilot=pilot,
        )
        # The submit has taken the execution lease, so the restore is skipped either way.
        monkeypatch.setattr(main._services, "execution_busy", lambda: True)
        main._state.submit.active = sending
        flashes: list[None] = []
        monkeypatch.setattr(main._view_adapter, "flash_submit_still_sending", lambda: flashes.append(None))
        restore = main._sessions.do_session_restore
        results: list[RestoreRequest] = []

        async def recorded_restore(session_id: str | WorkflowSessionPick, **kwargs) -> RestoreRequest:
            results.append(await restore(session_id, **kwargs))
            return results[-1]

        monkeypatch.setattr(main._sessions, "do_session_restore", recorded_restore)
        restore_or_flash = main._restore_session_or_flash
        finished: list[None] = []

        async def recorded_restore_or_flash(session_id: SessionPick) -> None:
            await restore_or_flash(session_id)
            finished.append(None)

        monkeypatch.setattr(main, "_restore_session_or_flash", recorded_restore_or_flash)
        app.screen.query_one(DataTable).focus()
        await pilot.press("enter")
        # Wait until the flash decision is made, so the negative case cannot pass early.
        await wait_for(lambda: bool(finished), pilot=pilot)

        assert results == [RestoreRequest.SKIPPED]
        assert main.chat_session_id != "saved"
        assert len(flashes) == (1 if sending else 0)


@pytest.mark.parametrize("move_after_display", [False, True])
async def test_f1_restores_only_the_workspace_shown_in_the_selected_row(live_workspace_chat, move_after_display):
    pilot, main, engine, registry, current, target = live_workspace_chat
    sid = "saved-chat"
    await save_chat_session(main._services.state_store, sid, Path(current.primary_cwd))
    registry.set_session_workspace(sid, current.id)
    original = engine.session_id
    runtime = engine.current.require_loaded()
    requests = await capture_events(engine.event_bus, SessionRestore)
    broadcasts = await capture_events(engine.event_bus, Error)

    await pilot.press("f1")
    await wait_for(
        lambda: (
            isinstance(pilot.app.screen, SessionsScreen)
            and pilot.app.screen.is_mounted
            and pilot.app.screen._page_loaded
        ),
        pilot=pilot,
    )
    table = pilot.app.screen.query_one(DataTable)
    assert table.get_cell(sid, "workspace").plain == current.name
    table.move_cursor(row=table.get_row_index(sid))
    table.focus()
    if move_after_display:
        registry.set_session_workspace(sid, target.id)
    await pilot.press("enter")

    if move_after_display:
        await _assert_open_refused(pilot, main, engine, runtime, requests, sid, original, current.id)
        assert registry.snapshot().workspace_id_for_session(sid) == target.id
    else:
        await wait_for(
            lambda: main.chat_session_id == sid and bool(requests) and requests[-1].result is not None,
            pilot=pilot,
        )
        assert engine.session_id == sid and engine.workspace.id == current.id
        assert requests and all(request.result is not None and request.result.error is None for request in requests)
        await wait_for(lambda: pilot.app.screen is main, pilot=pilot)
        assert not main._state.session.restoring_session and not main._state.run.agent_loading
    assert broadcasts == []


_CHANGED_NOTICE = "The workspace of this session changed while it was opening. Open the session again."


async def _assert_open_refused(pilot, main, engine, runtime, requests, sid: str, original: str, workspace_id: str):
    await wait_for(lambda: any(notice.message == _CHANGED_NOTICE for notice in pilot.app._notifications), pilot=pilot)
    assert [
        (request.result.error.session_id, request.result.error.code)
        for request in requests
        if request.result and request.result.error is not None
    ] == [(sid, "session_workspace_changed")]
    assert engine.session_id == main.chat_session_id == original
    assert engine.current.require_loaded() is runtime
    assert engine.workspace.id == workspace_id
    await wait_for(lambda: pilot.app.screen is main, pilot=pilot)
    assert not main._state.session.restoring_session and not main._state.run.agent_loading


async def test_f1_current_row_is_refused_when_its_workspace_is_deleted_after_display(live_workspace_chat):
    pilot, main, engine, registry, current, _target = live_workspace_chat
    original = engine.session_id
    assert original is not None
    await save_chat_session(main._services.state_store, original, Path(current.primary_cwd))
    runtime = engine.current.require_loaded()
    requests = await capture_events(engine.event_bus, SessionRestore)
    broadcasts = await capture_events(engine.event_bus, Error)

    await pilot.press("f1")
    await wait_for(
        lambda: (
            isinstance(pilot.app.screen, SessionsScreen)
            and pilot.app.screen.is_mounted
            and pilot.app.screen._page_loaded
        ),
        pilot=pilot,
    )
    table = pilot.app.screen.query_one(DataTable)
    table.move_cursor(row=table.get_row_index(original))
    table.focus()
    registry.delete(current.id)
    await pilot.press("enter")

    await _assert_open_refused(pilot, main, engine, runtime, requests, original, original, current.id)
    assert broadcasts == []


@pytest.mark.parametrize("change", ["unchanged", "move", "unassign", "delete"])
async def test_sidebar_restores_only_the_workspace_its_row_was_grouped_under(live_workspace_chat, change):
    pilot, main, engine, registry, current, target = live_workspace_chat
    sid = "saved-chat"
    await save_chat_session(main._services.state_store, sid, Path(current.primary_cwd))
    registry.set_session_workspace(sid, current.id)
    original = engine.session_id
    runtime = engine.current.require_loaded()
    requests = await capture_events(engine.event_bus, SessionRestore)
    broadcasts = await capture_events(engine.event_bus, Error)
    panel = main.query_one(WorkspacePanel)
    panel.refresh_sessions()
    await wait_for(lambda: panel.can_restore_session(sid), pilot=pilot)
    await wait_for(lambda: not main._workspace_refresh_pending and main._workspace_refining is None, pilot=pilot)
    await settle_workspace_page_reads(panel)
    if change == "move":
        registry.set_session_workspace(sid, target.id)
    elif change == "unassign":
        registry.set_session_workspace(sid, None)
    elif change == "delete":
        registry.delete(current.id)
    tree = panel.query_one(Tree)
    tree.select_node(next(node for node in tree.root.children if node.data == sid))

    if change != "unchanged":
        await _assert_open_refused(pilot, main, engine, runtime, requests, sid, original, current.id)
        expected_workspace_id = target.id if change == "move" else None
        assert registry.snapshot().workspace_id_for_session(sid) == expected_workspace_id
        # The refusal refreshes the resident sidebar without reopening or switching its page.
        await wait_for(
            lambda: (
                panel._loaded_snapshot is not None
                and panel._loaded_snapshot.error is None
                and panel._loaded_snapshot.workspace_id_for_session(sid) == expected_workspace_id
                and panel.can_restore_session(sid)
            ),
            pilot=pilot,
        )
        tree.select_node(next(node for node in tree.root.children if node.data == sid))
        await wait_for(
            lambda: main.chat_session_id == sid and len(requests) == 2 and requests[-1].result is not None,
            pilot=pilot,
        )
        assert engine.session_id == sid and engine.workspace.id == (expected_workspace_id or "")
        assert sum(request.result is not None and request.result.error is not None for request in requests) == 1
    else:
        await wait_for(
            lambda: main.chat_session_id == sid and bool(requests) and requests[-1].result is not None,
            pilot=pilot,
        )
        assert engine.session_id == sid and engine.workspace.id == current.id
        assert requests and all(request.result is not None and request.result.error is None for request in requests)
    assert broadcasts == []


async def test_sidebar_row_whose_workspace_list_breaks_before_opening_leaves_the_current_chat_alone(
    live_workspace_chat,
):
    pilot, main, engine, registry, current, _target = live_workspace_chat
    sid = "saved-chat"
    await save_chat_session(main._services.state_store, sid, Path(current.primary_cwd))
    registry.set_session_workspace(sid, current.id)
    original = engine.session_id
    runtime = engine.current.require_loaded()
    requests = await capture_events(engine.event_bus, SessionRestore)
    broadcasts = await capture_events(engine.event_bus, Error)
    panel = main.query_one(WorkspacePanel)
    panel.refresh_sessions()
    await wait_for(lambda: panel.can_restore_session(sid), pilot=pilot)
    await wait_for(lambda: not main._workspace_refresh_pending and main._workspace_refining is None, pilot=pilot)
    await settle_workspace_page_reads(panel)
    corrupt_workspace_registry(registry)
    tree = panel.query_one(Tree)
    tree.select_node(next(node for node in tree.root.children if node.data == sid))

    def unreadable_notices() -> list[str]:
        return [
            notice.message for notice in pilot.app._notifications if "Cannot read the workspace list" in notice.message
        ]

    await wait_for(unreadable_notices, pilot=pilot)
    assert [
        (request.result.error.session_id, request.result.error.code)
        for request in requests
        if request.result and request.result.error is not None
    ] == [(sid, "workspace_registry_unreadable")]
    assert len(unreadable_notices()) == 1
    assert broadcasts == []
    assert engine.session_id == main.chat_session_id == original
    assert engine.current.require_loaded() is runtime
    await wait_for(lambda: not main._state.session.restoring_session and not main._state.run.agent_loading, pilot=pilot)
    assert main.query_one(InputBar).retry_mode is False
    await wait_for(
        lambda: (
            panel._loaded_snapshot is not None
            and panel._loaded_snapshot.error is not None
            and panel._registry_error is not None
        ),
        pilot=pilot,
    )
