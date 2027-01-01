# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Async loading tests for the main-screen diff controller."""

from __future__ import annotations

import asyncio
import logging
import threading
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import create_autospec

import pytest

from chrys.app.tui.screens.main.diff_controller import (
    DiffController,
)
from chrys.app.tui.screens.main.state import MainScreenServices, MainScreenState
from chrys.app.tui.screens.main.view_adapter import MainScreenViewAdapter
from chrys.app.tui.util.diff_comments import DiffComment, DiffDraft
from chrys.app.tui.util.diff_entries import DiffFocus
from chrys.foundation.auto_memory_paths import ReservedPathScan, auto_memory_global_dir, auto_memory_index_path
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import InvocationToolCallResult
from chrys.foundation.models.mutation_scope import ChatTurnScope
from chrys.service.mutations.diff import (
    _build_period_entries,
    _build_session_entries,
    _lifecycle_task_completed_successfully,
)
from chrys.service.mutations.diff_entries import DiffFileEntry, DiffLoadResult, filter_diff_entry
from chrys.service.mutations.live_diff import LiveDiffOwner, LiveDiffTracker, LiveFileMutation
from chrys.service.mutations.store import SnapshotStore
from chrys.service.mutations.tracker import MutationTracker
from chrys.service.mutations.types import (
    FileMutation,
    FileMutationTextSnapshot,
    FileSnapshot,
    MutationLog,
    MutationOp,
    MutationSource,
    SnapshotSkipReason,
    TurnMutations,
)
from tests.support.invocation_events import ORIGINS
from tests.support.tui_helpers import make_live_mutation


def _tracker_with_two_turns() -> MutationTracker:
    tracker = create_autospec(MutationTracker, instance=True, spec_set=True)
    period = TurnMutations(turn_id=77)
    tracker.get_all_turns.return_value = [TurnMutations(turn_id=11), period]
    tracker.current_period = period
    return tracker


def test_file_result_uses_recorded_change_time_instead_of_result_delivery_time(tmp_path: Path) -> None:
    workspace = tmp_path.resolve()
    live = LiveDiffTracker()
    live.record_tool_start("edit", "edit_file", {"path": "file.py"}, workspace_cwd=str(workspace))
    written_at = 123.25
    event = InvocationToolCallResult(
        origin=ORIGINS[0],
        timestamp=datetime(2026, 1, 1, tzinfo=UTC),
        call_id="edit",
        tool_name="edit_file",
        metadata={"file_snapshot": ("before", "after"), "file_changed_at": written_at},
    )

    assert live.record_tool_result(event)
    mutation = live.snapshot_file_mutations()[str(workspace / "file.py")]
    assert mutation.last_changed_at == written_at
    assert mutation.last_changed_at != event.timestamp.timestamp()


def _entry(
    *,
    path: str = "/repo/async.py",
    rel_path: str = "async.py",
    before_text: str = "before\n",
    after_text: str = "after\n",
) -> DiffFileEntry:
    return DiffFileEntry(
        path=path,
        rel_path=rel_path,
        operation=MutationOp.MODIFY,
        old_path=None,
        before_text=before_text,
        after_text=after_text,
        is_binary=False,
        encoding="utf-8",
        bytes_changed=True,
    )


class _DiffView:
    def __init__(self) -> None:
        self.load_data: Callable[[], Awaitable[DiffLoadResult]] | None = None
        self.opened = False
        self.focus: DiffFocus | None = None

    def diff_draft(self) -> DiffDraft:
        from unittest.mock import Mock

        return Mock(spec=DiffDraft)

    def current_chat_session_id(self) -> str:
        return "session-1"

    def notify(self, *_args: object, **_kwargs: object) -> None:
        raise AssertionError("the controller should open the loading screen before it knows the result")

    def open_diff_screen(
        self,
        _periods_data: dict[int, list[object]],
        *,
        cwd: str,
        subtitle_parts: tuple[str, ...],
        session_id: str,
        all_entries: list[object],
        load_data: Callable[[], Awaitable[DiffLoadResult]] | None = None,
        load_entry: Callable[[DiffFileEntry], Awaitable[DiffFileEntry]] | None = None,
        focus: DiffFocus | None = None,
        draft: DiffDraft | None = None,
        comments: list[DiffComment] | None = None,
        turn_prompt: Callable[[int], str | None] | None = None,
    ) -> None:
        assert cwd == "/repo"
        assert session_id == "session-1"
        assert all_entries == []
        assert isinstance(subtitle_parts, tuple)
        self.opened = True
        self.focus = focus
        self.load_data = load_data
        self.draft = draft
        self.comments = comments
        self.turn_prompt = turn_prompt


@pytest.mark.parametrize("focus", [None, DiffFocus(), DiffFocus("file.py")])
def test_show_diff_passes_focus_and_live_draft_to_the_loading_screen(focus: DiffFocus | None) -> None:
    view = _DiffView()
    controller = DiffController(
        services=MainScreenServices(bus=EventBus()),
        live_diff=LiveDiffTracker(),
        view=view,
        workspace_cwd=lambda: "/repo",
        run_generation=lambda: 0,
        session_generation=lambda: 1,
    )
    controller.show_diff(focus=focus)
    assert view.opened is True
    assert view.focus == focus
    assert view.draft is not None
    assert view.comments is controller._comments


@pytest.mark.parametrize("with_engine", [False, True])
def test_quotes_name_a_turn_by_the_user_message_read_when_the_comment_is_added(with_engine: bool) -> None:
    previews = {1: "first request"}
    engine = SimpleNamespace(turn_prompt_previews=lambda: previews)
    view = _DiffView()
    controller = DiffController(
        services=MainScreenServices(bus=EventBus(), engine_provider=(lambda: engine) if with_engine else None),
        live_diff=LiveDiffTracker(),
        view=view,
        workspace_cwd=lambda: "/repo",
        run_generation=lambda: 0,
        session_generation=lambda: 1,
    )
    controller.show_diff()
    assert view.turn_prompt is not None
    previews[2] = "a turn that ended after the Diff opened"
    if with_engine:
        assert view.turn_prompt(1) == "first request"
        assert view.turn_prompt(2) == "a turn that ended after the Diff opened"
        assert view.turn_prompt(3) is None
    else:
        assert view.turn_prompt(1) is None


def test_comments_survive_a_repeated_session_id_and_clear_at_a_session_change() -> None:
    """Sending and undoing keep the session, so its comments stay; another session starts with none."""
    view = _DiffView()
    controller = DiffController(
        services=MainScreenServices(bus=EventBus()),
        live_diff=LiveDiffTracker(),
        view=view,
        workspace_cwd=lambda: "/repo",
        run_generation=lambda: 0,
        session_generation=lambda: 1,
    )
    controller.chat_session_changed("session-1")
    controller.show_diff()  # Opening the Diff checks the same session again (the view reports session-1).
    comments = view.comments
    assert comments is not None
    comments.append(object())
    controller.chat_session_changed("session-1")
    controller.show_diff()
    assert len(comments) == 1
    controller.chat_session_changed("session-2")
    assert comments == []
    comments.append(object())
    controller.show_diff()  # Back in session-1: the other session's comments do not come along.
    assert comments == []
    assert view.comments is comments


def test_workflow_diff_opens_without_a_comment_draft() -> None:
    view = _DiffView()
    controller = DiffController(
        services=MainScreenServices(bus=EventBus()),
        live_diff=LiveDiffTracker(),
        view=view,
        workspace_cwd=lambda: "/repo",
        run_generation=lambda: 0,
        session_generation=lambda: 1,
    )
    controller.show_workflow_diff("session-1", "/repo")
    assert view.opened is True
    assert view.draft is None
    assert view.comments is None


async def test_chat_opens_read_only_turn_diff_with_a_relative_path(tmp_path: Path) -> None:
    from textual.widgets import TextArea

    from chrys.app.tui.screens.diff import DiffScreen
    from chrys.app.tui.widgets.diff_view import DiffView
    from tests.support.toasts import shown_toasts
    from tests.support.tui_app_harness import SessionGenerationEngine, make_chrys_app
    from tests.support.waiting import wait_for

    engine = SessionGenerationEngine()
    engine.workspace_primary_cwd = str(tmp_path)
    tracker = engine.mutation_tracker = MutationTracker(SnapshotStore(tmp_path / "snapshots"))
    tracker.start_turn(2)
    path = tmp_path / "file with spaces.txt"
    path.write_text("before")
    edit = tracker.record(str(path), MutationOp.MODIFY, MutationSource.EDIT_FILE, "edit")
    assert edit is not None
    path.write_text("after")
    tracker.record_after(edit)
    path.unlink()

    app = make_chrys_app(tmp_path / "sessions", engine=engine)
    async with app.run_test() as pilot:
        composer = app.screen.query_one("#chat-input", TextArea)
        composer.focus()
        composer.text = "/diff --turn 2"
        await pilot.press("enter")
        await wait_for(lambda: any("/diff" in str(n.message) for n in shown_toasts(app)), pilot=pilot)
        assert app.screen is app._main_screen
        composer.text = "/diff --turn 2 file with spaces.txt"
        await pilot.press("enter")
        await wait_for(
            lambda: isinstance(app.screen, DiffScreen) and app.screen.is_mounted and app.screen._content_ready,
            pilot=pilot,
        )
        view = app.screen.query_one(DiffView)
        assert (view.code_before, view.code_after) == ("before", "after")
        assert not view.comments_enabled


@pytest.mark.parametrize(
    "argument",
    [
        "",
        "--turn 1",
        "--turn 0 note",
        "--turn wrong note",
        pytest.param("--turn " + "9" * 5000 + " note", id="oversized"),
    ],
)
def test_invalid_file_diff_does_not_request_the_whole_session(argument) -> None:
    from chrys.app.tui.util.file_diff import prepare_file_diff

    async def read(**kwargs):
        pytest.fail("Invalid syntax must not trigger a diff read")

    assert prepare_file_diff(argument, read) is None


async def test_full_diff_skips_refresh_when_session_changed_before_mount(monkeypatch) -> None:
    from chrys.sdk import SessionDiff

    async def refresh(self):
        pytest.fail("An old viewer must not refresh the new session")

    monkeypatch.setattr(SessionDiff, "refresh", refresh)
    view = _DiffView()
    generation = 1
    controller = DiffController(
        services=MainScreenServices(bus=EventBus()),
        live_diff=LiveDiffTracker(),
        view=view,
        workspace_cwd=lambda: "/repo",
        run_generation=lambda: 0,
        session_generation=lambda: generation,
    )
    controller.show_diff()
    generation += 1
    assert view.load_data is not None
    assert await view.load_data() == DiffLoadResult.empty()


async def test_single_file_diff_ignores_a_result_from_a_previous_session(monkeypatch) -> None:
    from chrys.sdk import SessionDiff

    view = _DiffView()
    generation = 1

    async def entries(self, *, path, turn):
        nonlocal generation
        assert (path, turn) == ("file with spaces.txt", 2)
        generation += 1
        return [_entry()]

    monkeypatch.setattr(SessionDiff, "entries", entries)
    controller = DiffController(
        services=MainScreenServices(bus=EventBus()),
        live_diff=LiveDiffTracker(),
        view=view,
        workspace_cwd=lambda: "/repo",
        run_generation=lambda: 0,
        session_generation=lambda: generation,
    )
    controller.show_file_diff("--turn 2 file with spaces.txt")
    assert view.opened and view.load_data is not None and view.draft is None
    assert await view.load_data() == DiffLoadResult.empty()
    assert generation == 2


def test_show_diff_pushes_first_and_loads_persisted_entries_off_event_loop(monkeypatch) -> None:
    import chrys.service.mutations.diff as diff_package

    load_thread_ids: list[int] = []
    result = DiffLoadResult(all_entries=[_entry()], per_period_entries={1: [_entry()]}, total_periods=1)

    def fake_load(_state_store: object, _session_id: str, _cwd: str, include_content: bool = True) -> DiffLoadResult:
        assert not include_content
        load_thread_ids.append(threading.get_ident())
        return result

    monkeypatch.setattr(diff_package, "load_diff_entries_by_period", fake_load)
    view = _DiffView()
    controller = DiffController(
        services=MainScreenServices(bus=EventBus(), state_store=SimpleNamespace(session_dir=Path)),
        live_diff=LiveDiffTracker(),
        view=view,
        workspace_cwd=lambda: "/repo",
        run_generation=lambda: 0,
        session_generation=lambda: 1,
    )
    event_loop_thread_id = threading.get_ident()

    controller.show_diff()

    assert view.opened is True
    assert load_thread_ids == []
    assert view.load_data is not None

    loaded = asyncio.run(view.load_data())

    assert loaded == result
    assert len(load_thread_ids) == 1
    assert load_thread_ids[0] != event_loop_thread_id


def test_deferred_diff_keeps_request_time_live_turn_when_agent_finishes(monkeypatch) -> None:
    import chrys.service.mutations.diff as diff_package

    load_started = threading.Event()
    release_load = threading.Event()

    def fake_load(_state_store: object, _session_id: str, _cwd: str, include_content: bool = True) -> DiffLoadResult:
        load_started.set()
        assert release_load.wait(timeout=2)
        return DiffLoadResult(all_entries=[], per_period_entries={}, total_periods=1)

    monkeypatch.setattr(diff_package, "load_diff_entries_by_period", fake_load)
    live_diff = LiveDiffTracker(
        owner=LiveDiffOwner(session_id="session-1", session_generation=1, run_generation=1),
        file_mutations={
            "/repo/live.py": LiveFileMutation(
                before_text="before\n",
                after_text="after\n",
                operation="modify",
                bytes_changed=True,
            )
        },
    )
    engine = SimpleNamespace(
        mutation_coordinator=None,
        mutation_tracker=_tracker_with_two_turns(),
        turn_lifecycle_task=None,
    )
    view = _DiffView()
    controller = DiffController(
        services=MainScreenServices(
            bus=EventBus(),
            state_store=SimpleNamespace(session_dir=Path),
            engine_provider=lambda: engine,
        ),
        live_diff=live_diff,
        view=view,
        workspace_cwd=lambda: "/repo",
        run_generation=lambda: 1,
        session_generation=lambda: 1,
    )
    controller.show_diff()
    assert view.load_data is not None

    async def finish_during_load() -> DiffLoadResult:
        task = asyncio.create_task(view.load_data())
        assert await asyncio.to_thread(load_started.wait, 2)
        engine.is_turn_active = False
        release_load.set()
        return await task

    loaded = asyncio.run(finish_during_load())

    assert [entry.path for entry in loaded.per_period_entries[2]] == ["/repo/live.py"]
    assert [entry.path for entry in loaded.all_entries] == ["/repo/live.py"]


def test_deferred_diff_does_not_duplicate_live_turn_already_persisted(monkeypatch) -> None:
    import chrys.service.mutations.diff as diff_package

    persisted_entry = _entry()
    persisted = DiffLoadResult(
        all_entries=[persisted_entry],
        per_period_entries={2: [persisted_entry]},
        total_periods=2,
    )
    monkeypatch.setattr(diff_package, "load_diff_entries_by_period", lambda *_args, **_kwargs: persisted)
    live_diff = LiveDiffTracker(
        owner=LiveDiffOwner(session_id="session-1", session_generation=1, run_generation=1),
        file_mutations={
            persisted_entry.path: LiveFileMutation(
                before_text=persisted_entry.before_text,
                after_text=persisted_entry.after_text,
                operation="modify",
                bytes_changed=True,
            )
        },
    )
    engine = SimpleNamespace(
        mutation_coordinator=None,
        mutation_tracker=_tracker_with_two_turns(),
        turn_lifecycle_task=None,
    )
    view = _DiffView()
    controller = DiffController(
        services=MainScreenServices(
            bus=EventBus(),
            state_store=SimpleNamespace(session_dir=Path),
            engine_provider=lambda: engine,
        ),
        live_diff=live_diff,
        view=view,
        workspace_cwd=lambda: "/repo",
        run_generation=lambda: 1,
        session_generation=lambda: 1,
    )
    controller.show_diff()
    assert view.load_data is not None

    loaded = asyncio.run(view.load_data())

    assert loaded.per_period_entries == {2: [persisted_entry]}
    assert loaded.all_entries == [persisted_entry]


@pytest.mark.parametrize("replaced", [False, True])
async def test_equal_turn_count_waits_for_captured_lifecycle_then_reloads_final_persistence(
    monkeypatch, replaced
) -> None:
    import chrys.service.mutations.diff as diff_package

    load_started = threading.Event()
    release_first_load = threading.Event()
    release_finalization = asyncio.Event()
    checkpoint_entry = _entry(after_text="checkpoint\n")
    persisted_entry = _entry(after_text="final\n")
    persisted = [
        DiffLoadResult(all_entries=[checkpoint_entry], per_period_entries={2: [checkpoint_entry]}, total_periods=2)
    ]
    load_calls = 0

    def fake_load(_state_store: object, _session_id: str, _cwd: str, include_content: bool = True) -> DiffLoadResult:
        nonlocal load_calls
        load_calls += 1
        if load_calls == 1:
            load_started.set()
            assert release_first_load.wait(timeout=2)
        return persisted[0]

    monkeypatch.setattr(diff_package, "load_diff_entries_by_period", fake_load)
    live_diff = LiveDiffTracker(
        owner=LiveDiffOwner(session_id="session-1", session_generation=1, run_generation=7),
        file_mutations={
            persisted_entry.path: LiveFileMutation(
                before_text=persisted_entry.before_text,
                after_text=persisted_entry.after_text,
                operation="modify",
                bytes_changed=True,
            )
        },
    )

    async def finalize_and_save() -> None:
        await release_finalization.wait()
        persisted[0] = DiffLoadResult(
            all_entries=[persisted_entry],
            per_period_entries={2: [persisted_entry]},
            total_periods=2,
        )

    lifecycle_task = asyncio.create_task(finalize_and_save())
    engine = SimpleNamespace(
        mutation_coordinator=None,
        mutation_tracker=_tracker_with_two_turns(),
        turn_lifecycle_task=lifecycle_task,
        is_turn_active=True,
        was_turn_lifecycle_saved=lambda task: task is lifecycle_task and task.done(),
    )
    view = _DiffView()
    controller = DiffController(
        services=MainScreenServices(
            bus=EventBus(),
            state_store=SimpleNamespace(session_dir=Path),
            engine_provider=lambda: engine,
        ),
        live_diff=live_diff,
        view=view,
        workspace_cwd=lambda: "/repo",
        run_generation=lambda: 7,
        session_generation=lambda: 1,
    )
    controller.show_diff()
    assert view.load_data is not None

    load_task = asyncio.create_task(view.load_data())
    assert await asyncio.to_thread(load_started.wait, 2)
    if replaced:
        # A retry now owns execution. The viewer must still wait for the first save.
        engine.turn_lifecycle_task = asyncio.current_task()
    else:
        engine.is_turn_active = False
    release_first_load.set()
    await asyncio.sleep(0.05)
    assert load_task.done() is False

    release_finalization.set()
    loaded = await load_task

    assert lifecycle_task.done() is True
    assert load_calls == 2
    assert loaded.per_period_entries == {2: [persisted_entry]}
    assert loaded.all_entries == [persisted_entry]


@pytest.mark.parametrize(
    ("owner_session_id", "owner_session_generation"),
    [("session-old", 2), ("session-1", 1)],
)
def test_live_mutations_are_not_overlaid_across_session_or_rollback_boundaries(
    monkeypatch,
    owner_session_id: str,
    owner_session_generation: int,
) -> None:
    import chrys.service.mutations.diff as diff_package

    new_entry = _entry(path="/repo/new.py", rel_path="new.py", after_text="new\n")
    persisted = DiffLoadResult(all_entries=[new_entry], per_period_entries={1: [new_entry]}, total_periods=1)
    monkeypatch.setattr(diff_package, "load_diff_entries_by_period", lambda *_args, **_kwargs: persisted)
    live_diff = LiveDiffTracker(
        owner=LiveDiffOwner(
            session_id=owner_session_id,
            session_generation=owner_session_generation,
            run_generation=4,
        ),
        file_mutations={
            "/repo/old.py": LiveFileMutation(
                before_text="before\n",
                after_text="old\n",
                operation="modify",
                bytes_changed=True,
            )
        },
    )
    view = _DiffView()
    controller = DiffController(
        services=MainScreenServices(bus=EventBus(), state_store=SimpleNamespace(session_dir=Path)),
        live_diff=live_diff,
        view=view,
        workspace_cwd=lambda: "/repo",
        run_generation=lambda: 4,
        session_generation=lambda: 2,
    )

    controller.show_diff()
    assert view.load_data is not None
    loaded = asyncio.run(view.load_data())

    assert loaded == persisted
    assert [entry.path for entry in loaded.all_entries] == ["/repo/new.py"]


@pytest.mark.asyncio
async def test_completed_lifecycle_without_successful_save_keeps_live_snapshot(monkeypatch) -> None:
    import chrys.service.mutations.diff as diff_package

    checkpoint_entry = _entry(after_text="checkpoint\n")
    persisted = DiffLoadResult(
        all_entries=[checkpoint_entry],
        per_period_entries={2: [checkpoint_entry]},
        total_periods=2,
    )
    load_calls = 0

    def fake_load(*_args: object, include_content: bool = True) -> DiffLoadResult:
        nonlocal load_calls
        load_calls += 1
        return persisted

    monkeypatch.setattr(diff_package, "load_diff_entries_by_period", fake_load)
    lifecycle_task = asyncio.create_task(asyncio.sleep(0))
    await lifecycle_task
    live_diff = LiveDiffTracker(
        owner=LiveDiffOwner(session_id="session-1", session_generation=1, run_generation=7),
        file_mutations={
            checkpoint_entry.path: LiveFileMutation(
                before_text=checkpoint_entry.before_text,
                after_text="final\n",
                operation="modify",
                bytes_changed=True,
            )
        },
    )
    engine = SimpleNamespace(
        mutation_coordinator=None,
        mutation_tracker=_tracker_with_two_turns(),
        turn_lifecycle_task=lifecycle_task,
        is_turn_active=False,
        was_turn_lifecycle_saved=lambda task: False,
    )
    view = _DiffView()
    controller = DiffController(
        services=MainScreenServices(
            bus=EventBus(),
            state_store=SimpleNamespace(session_dir=Path),
            engine_provider=lambda: engine,
        ),
        live_diff=live_diff,
        view=view,
        workspace_cwd=lambda: "/repo",
        run_generation=lambda: 7,
        session_generation=lambda: 1,
    )

    controller.show_diff()
    assert view.load_data is not None
    loaded = await view.load_data()

    assert load_calls == 1
    assert loaded.per_period_entries[2][0].after_text == "final\n"
    assert loaded.all_entries[0].after_text == "final\n"


@pytest.mark.asyncio
async def test_successful_save_remains_authoritative_when_after_hook_fails(monkeypatch) -> None:
    import chrys.service.mutations.diff as diff_package

    checkpoint_entry = _entry(after_text="checkpoint\n")
    final_entry = _entry(after_text="final\n")
    persisted = [
        DiffLoadResult(
            all_entries=[checkpoint_entry],
            per_period_entries={2: [checkpoint_entry]},
            total_periods=2,
        ),
        DiffLoadResult(all_entries=[final_entry], per_period_entries={2: [final_entry]}, total_periods=2),
    ]
    load_calls = 0

    def fake_load(*_args: object, include_content: bool = True) -> DiffLoadResult:
        nonlocal load_calls
        result = persisted[min(load_calls, 1)]
        load_calls += 1
        return result

    async def fail_after_save() -> None:
        raise RuntimeError("after-turn hook failed")

    monkeypatch.setattr(diff_package, "load_diff_entries_by_period", fake_load)
    lifecycle_task = asyncio.create_task(fail_after_save())
    live_diff = LiveDiffTracker(
        owner=LiveDiffOwner(session_id="session-1", session_generation=1, run_generation=7),
        file_mutations={
            final_entry.path: LiveFileMutation(
                before_text=final_entry.before_text,
                after_text="captured-before-save\n",
                operation="modify",
                bytes_changed=True,
            )
        },
    )
    engine = SimpleNamespace(
        mutation_coordinator=None,
        mutation_tracker=_tracker_with_two_turns(),
        turn_lifecycle_task=lifecycle_task,
        is_turn_active=False,
        was_turn_lifecycle_saved=lambda task: task is lifecycle_task and task.done(),
    )
    view = _DiffView()
    controller = DiffController(
        services=MainScreenServices(
            bus=EventBus(),
            state_store=SimpleNamespace(session_dir=Path),
            engine_provider=lambda: engine,
        ),
        live_diff=live_diff,
        view=view,
        workspace_cwd=lambda: "/repo",
        run_generation=lambda: 7,
        session_generation=lambda: 1,
    )

    controller.show_diff()
    assert view.load_data is not None
    loaded = await view.load_data()

    assert load_calls == 2
    assert loaded == persisted[1]


@pytest.mark.asyncio
async def test_lifecycle_wait_timeout_keeps_task_alive_for_live_overlay() -> None:
    release = asyncio.Event()

    async def slow_lifecycle() -> None:
        await release.wait()

    lifecycle_task = asyncio.create_task(slow_lifecycle())
    try:
        assert (
            await _lifecycle_task_completed_successfully(
                lifecycle_task,
                timeout_seconds=0.01,
            )
            is False
        )
        assert lifecycle_task.done() is False
        assert lifecycle_task.cancelled() is False
    finally:
        release.set()
        await lifecycle_task


@pytest.mark.asyncio
async def test_lifecycle_wait_propagates_caller_cancellation_when_both_tasks_cancel() -> None:
    lifecycle_started = asyncio.Event()

    async def lifecycle() -> None:
        lifecycle_started.set()
        await asyncio.Event().wait()

    lifecycle_task = asyncio.create_task(lifecycle())
    waiter = asyncio.create_task(_lifecycle_task_completed_successfully(lifecycle_task))
    await lifecycle_started.wait()
    lifecycle_task.cancel()
    waiter.cancel()

    with pytest.raises(asyncio.CancelledError):
        await waiter


@pytest.mark.asyncio
async def test_lifecycle_wait_treats_lifecycle_only_cancellation_as_incomplete() -> None:
    lifecycle_task = asyncio.create_task(asyncio.sleep(10))
    lifecycle_task.cancel()

    assert await _lifecycle_task_completed_successfully(lifecycle_task) is False


def test_equal_turn_count_without_completed_persistence_overlays_captured_live_rows() -> None:
    checkpoint_entry = _entry(after_text="checkpoint\n")
    persisted_only = _entry(
        path="/repo/persisted-only.py",
        rel_path="persisted-only.py",
        after_text="persisted\n",
    )
    persisted = DiffLoadResult(
        all_entries=[checkpoint_entry, persisted_only],
        per_period_entries={2: [checkpoint_entry, persisted_only]},
        total_periods=2,
    )
    controller = DiffController(
        services=MainScreenServices(bus=EventBus()),
        live_diff=LiveDiffTracker(),
        view=_DiffView(),
        workspace_cwd=lambda: "/repo",
        run_generation=lambda: 1,
        session_generation=lambda: 1,
    )

    loaded = controller._services.diffs.merge_live(
        persisted,
        "/repo",
        {
            checkpoint_entry.path: LiveFileMutation(
                before_text=checkpoint_entry.before_text,
                after_text="final\n",
                operation="modify",
                bytes_changed=True,
            )
        },
        2,
        False,
        ChatTurnScope(77),
    )

    by_path = {entry.path: entry for entry in loaded.per_period_entries[2]}
    assert loaded.scopes[2] == ChatTurnScope(77)
    assert by_path[checkpoint_entry.path].after_text == "final\n"
    assert by_path[persisted_only.path] == persisted_only


def test_equal_turn_count_prefers_disk_only_with_completed_persistence_boundary() -> None:
    persisted_entry = _entry(after_text="final\n")
    persisted = DiffLoadResult(
        all_entries=[persisted_entry],
        per_period_entries={2: [persisted_entry]},
        total_periods=2,
    )
    controller = DiffController(
        services=MainScreenServices(bus=EventBus()),
        live_diff=LiveDiffTracker(),
        view=_DiffView(),
        workspace_cwd=lambda: "/repo",
        run_generation=lambda: 1,
        session_generation=lambda: 1,
    )

    loaded = controller._services.diffs.merge_live(
        persisted,
        "/repo",
        {
            persisted_entry.path: LiveFileMutation(
                before_text=persisted_entry.before_text,
                after_text="captured-before-final\n",
                operation="modify",
                bytes_changed=True,
            )
        },
        2,
        True,
    )

    assert loaded == persisted


def test_equal_turn_count_overlays_fresher_live_rows_on_partial_persistence() -> None:
    stale_entry = _entry(after_text="stale\n")
    persisted_only = _entry(
        path="/repo/persisted-only.py",
        rel_path="persisted-only.py",
        after_text="persisted\n",
    )
    persisted = DiffLoadResult(
        all_entries=[stale_entry, persisted_only],
        per_period_entries={2: [stale_entry, persisted_only]},
        total_periods=2,
    )
    controller = DiffController(
        services=MainScreenServices(bus=EventBus()),
        live_diff=LiveDiffTracker(),
        view=_DiffView(),
        workspace_cwd=lambda: "/repo",
        run_generation=lambda: 1,
        session_generation=lambda: 1,
    )

    loaded = controller._services.diffs.merge_live(
        persisted,
        "/repo",
        {
            stale_entry.path: LiveFileMutation(
                before_text=stale_entry.before_text,
                after_text="fresh\n",
                operation="modify",
                bytes_changed=True,
            )
        },
        2,
        False,
    )

    by_path = {entry.path: entry for entry in loaded.per_period_entries[2]}
    assert by_path[stale_entry.path].after_text == "fresh\n"
    assert by_path[persisted_only.path] == persisted_only
    all_by_path = {entry.path: entry for entry in loaded.all_entries}
    assert all_by_path[stale_entry.path].after_text == "fresh\n"


def test_live_overlay_preserves_persisted_only_row_metadata() -> None:
    persisted_entry = DiffFileEntry(
        path="/repo/moved.py",
        rel_path="moved.py",
        operation=MutationOp.MOVE,
        old_path="/repo/old.py",
        before_text="before\n",
        after_text="checkpoint\n",
        is_binary=True,
        encoding="latin-1",
        bytes_changed=True,
    )
    persisted = DiffLoadResult(
        all_entries=[persisted_entry],
        per_period_entries={2: [persisted_entry]},
        total_periods=2,
    )
    controller = DiffController(
        services=MainScreenServices(bus=EventBus()),
        live_diff=LiveDiffTracker(),
        view=_DiffView(),
        workspace_cwd=lambda: "/repo",
        run_generation=lambda: 1,
        session_generation=lambda: 1,
    )

    loaded = controller._services.diffs.merge_live(
        persisted,
        "/repo",
        {
            persisted_entry.path: LiveFileMutation(
                before_text="before\n",
                after_text="live\n",
                operation="modify",
                bytes_changed=True,
            )
        },
        2,
        False,
    )

    overlaid = loaded.per_period_entries[2][0]
    assert overlaid.after_text == "live\n"
    assert overlaid.old_path == "/repo/old.py"
    assert overlaid.is_binary is True
    assert overlaid.encoding == "latin-1"


def test_known_new_live_turn_is_not_deduplicated_against_identical_prior_turn() -> None:
    persisted_entry = _entry()
    persisted = DiffLoadResult(
        all_entries=[persisted_entry],
        per_period_entries={1: [persisted_entry]},
        total_periods=1,
    )
    controller = DiffController(
        services=MainScreenServices(bus=EventBus()),
        live_diff=LiveDiffTracker(),
        view=_DiffView(),
        workspace_cwd=lambda: "/repo",
        run_generation=lambda: 1,
        session_generation=lambda: 1,
    )

    loaded = controller._services.diffs.merge_live(
        persisted,
        "/repo",
        {
            persisted_entry.path: LiveFileMutation(
                before_text=persisted_entry.before_text,
                after_text=persisted_entry.after_text,
                operation="modify",
                bytes_changed=True,
            )
        },
        2,
        True,
    )

    assert loaded.per_period_entries == {1: [persisted_entry], 2: [persisted_entry]}
    assert loaded.all_entries == [persisted_entry]


def test_persistence_newer_than_captured_live_turn_remains_authoritative() -> None:
    persisted_entry = _entry(after_text="final\n")
    persisted = DiffLoadResult(
        all_entries=[persisted_entry],
        per_period_entries={3: [persisted_entry]},
        total_periods=3,
    )
    controller = DiffController(
        services=MainScreenServices(bus=EventBus()),
        live_diff=LiveDiffTracker(),
        view=_DiffView(),
        workspace_cwd=lambda: "/repo",
        run_generation=lambda: 1,
        session_generation=lambda: 1,
    )

    loaded = controller._services.diffs.merge_live(
        persisted,
        "/repo",
        {
            persisted_entry.path: LiveFileMutation(
                before_text="before\n",
                after_text="captured-stale\n",
                operation="modify",
                bytes_changed=True,
            )
        },
        2,
        True,
    )

    assert loaded == persisted


def _show_diff_for_test_screen(
    screen: SimpleNamespace,
    *,
    state_store: object | None,
    file_mutations: dict[str, LiveFileMutation],
) -> None:
    session_id = screen.query_one(object).session_id
    live_diff = LiveDiffTracker(
        owner=LiveDiffOwner(session_id=session_id, session_generation=0, run_generation=0),
        file_mutations=file_mutations,
    )
    controller = DiffController(
        services=MainScreenServices(bus=EventBus(), state_store=state_store),
        live_diff=live_diff,
        view=MainScreenViewAdapter(screen, state=MainScreenState()),  # type: ignore[arg-type]
        workspace_cwd=lambda: "/repo",
        run_generation=lambda: 0,
        session_generation=lambda: 0,
    )
    controller.show_diff()


def test_action_show_diff_opens_when_only_all_entries_survive(monkeypatch) -> None:
    import chrys.service.mutations.diff as diff_pkg
    from chrys.app.tui.screens.diff import DiffFileEntry, DiffLoadResult, DiffScreen

    seen_cwds: list[str] = []
    entry = DiffFileEntry(
        path="/repo/Power.yaml",
        rel_path="Power.yaml",
        operation=MutationOp.MODIFY,
        old_path=None,
        before_text="name: Power\n",
        after_text="name: Power\r\n",
        is_binary=False,
        encoding="utf-8",
    )

    def fake_load_diff_entries_by_period(_state_store, _session_id, cwd, include_content: bool = True):
        seen_cwds.append(cwd)
        return DiffLoadResult(all_entries=[entry], per_period_entries={}, total_periods=1)

    monkeypatch.setattr(diff_pkg, "load_diff_entries_by_period", fake_load_diff_entries_by_period)
    pushed: list[object] = []
    notifications: list[tuple[tuple, dict]] = []
    screen = SimpleNamespace(
        app=SimpleNamespace(push_screen=pushed.append),
        query_one=lambda _cls: SimpleNamespace(session_id="session-1"),
        notify=lambda *args, **kwargs: notifications.append((args, kwargs)),
    )

    _show_diff_for_test_screen(screen, state_store=SimpleNamespace(session_dir=Path), file_mutations={})

    assert notifications == []
    assert len(pushed) == 1
    assert isinstance(pushed[0], DiffScreen)
    loader = pushed[0]._load_data
    assert loader is not None
    result = asyncio.run(loader())

    assert result.per_period_entries == {}
    assert result.all_entries == [entry]
    assert seen_cwds == ["/repo"]


def test_action_show_diff_keeps_live_metadata_only_change() -> None:
    from chrys.app.tui.screens.diff import DiffScreen

    pushed: list[object] = []
    notifications: list[tuple[tuple, dict]] = []
    screen = SimpleNamespace(
        app=SimpleNamespace(push_screen=pushed.append),
        query_one=lambda _cls: SimpleNamespace(session_id=""),
        notify=lambda *args, **kwargs: notifications.append((args, kwargs)),
    )
    file_mutations = {
        "/repo/Power.yaml": make_live_mutation(
            "name: Power\n",
            "name: Power\n",
            "modify",
            bytes_changed=True,
            before_hash="hash-with-bom",
            after_hash="hash-without-bom",
        )
    }

    _show_diff_for_test_screen(screen, state_store=None, file_mutations=file_mutations)

    assert notifications == []
    assert len(pushed) == 1
    assert isinstance(pushed[0], DiffScreen)
    loader = pushed[0]._load_data
    assert loader is not None
    result = asyncio.run(loader())
    entry = result.per_period_entries[1][0]
    assert entry.before_text == "name: Power\n"
    assert entry.after_text == "name: Power\n"
    assert entry.bytes_changed is True
    assert entry.before_hash == "hash-with-bom"
    assert entry.after_hash == "hash-without-bom"


def test_action_show_diff_drops_all_entry_when_live_change_restores_original_bytes(monkeypatch) -> None:
    import chrys.service.mutations.diff as diff_pkg
    from chrys.app.tui.screens.diff import DiffFileEntry, DiffLoadResult, DiffScreen

    persisted = DiffFileEntry(
        path="/repo/Power.yaml",
        rel_path="Power.yaml",
        operation=MutationOp.MODIFY,
        old_path=None,
        before_text="A\n",
        after_text="B\n",
        is_binary=False,
        encoding="utf-8",
        bytes_changed=True,
        before_hash="hash-A",
        after_hash="hash-B",
    )

    def fake_load_diff_entries_by_period(_state_store, _session_id, _cwd, include_content: bool = True):
        return DiffLoadResult(all_entries=[persisted], per_period_entries={1: [persisted]}, total_periods=1)

    monkeypatch.setattr(diff_pkg, "load_diff_entries_by_period", fake_load_diff_entries_by_period)
    pushed: list[object] = []
    screen = SimpleNamespace(
        app=SimpleNamespace(push_screen=pushed.append),
        query_one=lambda _cls: SimpleNamespace(session_id="session-1"),
        notify=lambda *_args, **_kwargs: None,
    )
    file_mutations = {
        "/repo/Power.yaml": make_live_mutation(
            "B\n",
            "A\n",
            "modify",
            bytes_changed=True,
            before_hash="hash-B",
            after_hash="hash-A",
        ),
    }

    _show_diff_for_test_screen(screen, state_store=SimpleNamespace(session_dir=Path), file_mutations=file_mutations)

    assert len(pushed) == 1
    assert isinstance(pushed[0], DiffScreen)
    loader = pushed[0]._load_data
    assert loader is not None
    result = asyncio.run(loader())

    assert result.all_entries == []
    assert result.per_period_entries[2][0].after_text == "A\n"


@pytest.mark.parametrize(
    ("coordinator", "expected_refreshes"),
    [
        pytest.param(object(), [False], id="coordinated"),
        pytest.param(None, [], id="uncoordinated"),
    ],
)
def test_show_diff_opens_loading_screen_before_attribution_refresh(
    coordinator: object | None,
    expected_refreshes: list[bool],
) -> None:
    """The loading screen opens immediately; only a coordinated engine refreshes attribution."""
    refreshed: list[bool] = []
    notified: list[str] = []
    pushed: list[object] = []

    class _FakeEngine:
        mutation_coordinator = coordinator

        async def refresh_mutation_attribution(self, *, force: bool = False) -> bool:
            refreshed.append(force)
            return False

    screen = SimpleNamespace(
        query_one=lambda _cls: SimpleNamespace(session_id=""),
        notify=lambda message, **_kwargs: notified.append(message),
        app=SimpleNamespace(push_screen=pushed.append),
    )
    controller = DiffController(
        services=MainScreenServices(bus=EventBus(), engine_provider=_FakeEngine),
        live_diff=LiveDiffTracker(),
        view=MainScreenViewAdapter(screen, state=MainScreenState()),  # type: ignore[arg-type]
        workspace_cwd=lambda: "/repo/workspace",
        run_generation=lambda: 0,
        session_generation=lambda: 0,
    )

    controller.show_diff()

    assert len(pushed) == 1
    assert refreshed == []
    loader = pushed[0]._load_data
    assert loader is not None
    result = asyncio.run(loader())

    assert refreshed == expected_refreshes
    assert result == DiffLoadResult.empty()
    assert notified == []


async def test_already_saved_turn_reads_once_and_cached_refresh_stays_in_memory(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    finish_hook = asyncio.Event()
    lifecycle = asyncio.create_task(finish_hook.wait())
    live = LiveDiffTracker(owner=LiveDiffOwner("session-1", 1, 7))
    live.accumulate_live_mutation("/repo/async.py", "before\n", "after\n")
    engine = SimpleNamespace(
        mutation_coordinator=None,
        mutation_tracker=_tracker_with_two_turns(),
        turn_lifecycle_task=lifecycle,
        is_turn_active=False,
        was_turn_lifecycle_saved=lambda task: task is lifecycle,
    )
    controller = DiffController(
        services=MainScreenServices(bus=EventBus(), engine_provider=lambda: engine),
        live_diff=live,
        view=_DiffView(),
        workspace_cwd=lambda: "/repo",
        run_generation=lambda: 7,
        session_generation=lambda: 1,
    )
    disk = DiffLoadResult([_entry()], {2: [_entry()]}, 2)
    from chrys.sdk import SessionDiff

    read = create_autospec(SessionDiff.load, return_value=disk)
    monkeypatch.setattr(SessionDiff, "load", read)
    try:
        assert (await controller.load_current()).merged == disk
        assert read.call_count == 1
        assert read.call_args.kwargs["include_content"] is False
    finally:
        finish_hook.set()
        await lifecycle
    assert (await controller.load_current(persisted=disk)).merged == disk
    assert read.call_count == 1


def test_diff_controller_hides_memory_from_saved_and_live_rows_without_mutating_saved() -> None:
    memory = str(auto_memory_index_path(auto_memory_global_dir()))
    ordinary = "/repo/code.py"
    memory_entry = _entry(path=memory, rel_path="MEMORY.md")
    moved = DiffFileEntry(
        path=ordinary,
        rel_path="code.py",
        operation=MutationOp.MOVE,
        old_path=memory,
        before_text="before\n",
        after_text="checkpoint\n",
        is_binary=False,
        encoding="utf-8",
        bytes_changed=True,
    )
    persisted = DiffLoadResult(
        all_entries=[memory_entry, moved],
        per_period_entries={1: [memory_entry], 2: [moved]},
        total_periods=2,
    )
    controller = DiffController(
        services=MainScreenServices(bus=EventBus()),
        live_diff=LiveDiffTracker(),
        view=_DiffView(),
        workspace_cwd=lambda: "/repo",
        run_generation=lambda: 1,
        session_generation=lambda: 1,
    )

    saved_only = controller._services.diffs.merge_live(persisted, "/repo", {}, 2, True)
    assert persisted.all_entries == [memory_entry, moved]
    assert persisted.per_period_entries == {1: [memory_entry], 2: [moved]}
    assert saved_only.per_period_entries.keys() == {2}
    assert [entry.path for entry in saved_only.all_entries] == [ordinary]
    assert saved_only.all_entries[0].old_path is None
    assert saved_only.all_entries[0].operation is MutationOp.CREATE

    live = {
        memory: LiveFileMutation("before\n", "live\n", "modify", True),
        ordinary: LiveFileMutation("before\n", "live\n", "modify", True),
    }
    loaded = controller._services.diffs.merge_live(
        persisted, "/repo", live, 2, False, ChatTurnScope(77), session_id="session-1"
    )
    assert [entry.path for entry in loaded.all_entries] == [ordinary]
    assert [entry.path for entry in loaded.per_period_entries[2]] == [ordinary]
    overlaid = loaded.per_period_entries[2][0]
    assert overlaid.after_text == "live\n"
    assert overlaid.old_path is None
    assert overlaid.operation is MutationOp.MODIFY

    memory_only = controller._services.diffs.merge_live(
        DiffLoadResult([memory_entry], {1: [memory_entry]}, 1),
        "/repo",
        {memory: LiveFileMutation("before\n", "live\n", "modify", True)},
        1,
        True,
    )
    assert memory_only.all_entries == []
    assert memory_only.per_period_entries == {}


def test_live_diff_tracker_ignores_memory_tool_and_shell_mutations(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    memory = str(auto_memory_index_path(auto_memory_global_dir()))
    ordinary = str(tmp_path.resolve() / "code.py")
    tracker = LiveDiffTracker(call_paths={"m": memory})
    tracker.record_tool_start("m2", "write_file", {"path": memory}, workspace_cwd=str(tmp_path))
    tracker.record_tool_start("o", "write_file", {"path": ordinary}, workspace_cwd=str(tmp_path))
    assert "m2" not in tracker.call_paths
    assert tracker.call_paths["o"] == ordinary

    event = InvocationToolCallResult(
        origin=ORIGINS[0],
        timestamp=datetime(2026, 1, 1, tzinfo=UTC),
        call_id="m",
        tool_name="write_file",
        metadata={"file_snapshot": ("before\n", "after\n")},
    )
    assert tracker.record_tool_result(event) is False
    tracker.accumulate_live_mutation(memory, "before\n", "after\n")
    tracker.accumulate_live_mutation(ordinary, "before\n", "after\n")
    assert list(tracker.file_mutations) == [ordinary]

    snapshot = FileMutationTextSnapshot(
        before_text="before\n", after_text="after\n", operation="modify", bytes_changed=True
    )
    shell_event = InvocationToolCallResult(
        origin=ORIGINS[0],
        timestamp=datetime(2026, 1, 1, tzinfo=UTC),
        call_id="shell",
        tool_name="run_shell",
        metadata={
            "shell_file_snapshots": {
                memory: {"before_text": "MEMORY_SECRET_BEFORE\n", "after_text": "MEMORY_SECRET_AFTER\n"},
                ordinary: snapshot,
            }
        },
    )
    with caplog.at_level(logging.DEBUG):
        assert tracker.record_tool_result(shell_event) is True
    assert list(tracker.file_mutations) == [ordinary]
    assert "MEMORY_SECRET" not in caplog.text
    assert memory not in caplog.text


def test_legacy_single_row_move_projection_keeps_source_delete_and_target_operation() -> None:
    memory = str(auto_memory_index_path(auto_memory_global_dir()))
    hidden_other = f"{memory}.other"
    source = "/repo/source.py"
    target = "/repo/target.py"

    move_in = DiffFileEntry(
        path=memory,
        rel_path="MEMORY.md",
        operation=MutationOp.MOVE,
        old_path=source,
        before_text="memory before\n",
        after_text="memory after\n",
        is_binary=False,
        encoding="utf-8",
        bytes_changed=True,
        before_hash="memory-before",
        after_hash="memory-after",
        line_count_result=(1, 1),
    )
    projected_in = filter_diff_entry(move_in)
    assert projected_in is not None
    assert projected_in.path == source
    assert projected_in.rel_path == source
    assert projected_in.operation is MutationOp.DELETE
    assert projected_in.old_path is None
    assert projected_in.before_text == "" and projected_in.after_text == ""
    assert projected_in.before_hash is None and projected_in.after_hash is None
    assert projected_in.line_count_result == "unavailable"
    assert "memory" not in projected_in.rel_path + projected_in.before_text + projected_in.after_text

    def move_out(**overrides: object) -> DiffFileEntry:
        fields: dict[str, object] = {
            "path": target,
            "rel_path": "target.py",
            "operation": MutationOp.MOVE,
            "old_path": memory,
            "before_text": "",
            "after_text": "after\n",
            "is_binary": False,
            "encoding": "utf-8",
            "bytes_changed": True,
        }
        fields.update(overrides)
        return DiffFileEntry(**fields)  # type: ignore[arg-type]

    created = filter_diff_entry(move_out())
    assert created is not None
    assert (created.path, created.operation, created.old_path) == (target, MutationOp.CREATE, None)
    assert filter_diff_entry(move_out(before_skip=SnapshotSkipReason.TOO_LARGE)) is not None
    skipped = filter_diff_entry(move_out(before_skip=SnapshotSkipReason.TOO_LARGE))
    assert skipped is not None and skipped.operation is MutationOp.MODIFY
    existing_hash = filter_diff_entry(move_out(before_hash="target-before"))
    assert existing_hash is not None and existing_hash.operation is MutationOp.MODIFY
    no_evidence = filter_diff_entry(move_out(before_text="existing\n"))
    assert no_evidence is not None and no_evidence.operation is MutationOp.CREATE

    plain_move = DiffFileEntry(
        path="/repo/moved.py",
        rel_path="moved.py",
        operation=MutationOp.MOVE,
        old_path="/repo/origin.py",
        before_text="",
        after_text="after\n",
        is_binary=False,
        encoding="utf-8",
        bytes_changed=True,
    )
    assert filter_diff_entry(plain_move) is plain_move
    assert filter_diff_entry(move_out(path=memory, rel_path="MEMORY.md", old_path=hidden_other)) is None


def _memory_tracker(tmp_path: Path) -> MutationTracker:
    tracker = MutationTracker(SnapshotStore(tmp_path / "snapshots"))
    tracker.start_turn(1)
    return tracker


def _append_memory_row(
    tracker: MutationTracker,
    row: FileMutation,
    snapshot: FileSnapshot | None = None,
) -> None:
    tracker._append_mutation(tracker.log.periods[0], row)
    if snapshot is not None:
        tracker.log.snapshots[MutationLog.snapshot_key(snapshot.path, snapshot.period_index)] = snapshot


def _memory_digest(tracker: MutationTracker, data: bytes) -> str:
    saved = tracker.store.save_data_as_blob(data)
    assert saved.content_hash is not None
    return saved.content_hash


def test_tui_diff_builders_project_legacy_moves_and_keep_source_snapshot(tmp_path: Path) -> None:
    tracker = _memory_tracker(tmp_path)
    memory = str(auto_memory_index_path(auto_memory_global_dir()))
    hidden_other = f"{memory}.other"
    source = str(tmp_path / "source.txt")
    created = str(tmp_path / "created.txt")
    modified = str(tmp_path / "modified.txt")
    source_hash = _memory_digest(tracker, b"source original\n")
    created_hash = _memory_digest(tracker, b"created\n")
    modified_hash = _memory_digest(tracker, b"modified\n")
    memory_hash = _memory_digest(tracker, b"memory target\n")

    _append_memory_row(
        tracker,
        FileMutation(
            path=memory,
            operation=MutationOp.MOVE,
            source=MutationSource.SHELL,
            tool_call_id="mv-in",
            timestamp=1.0,
            old_path=source,
            before_hash=memory_hash,
            after_hash=memory_hash,
        ),
        FileSnapshot(source, 1, existed=True, content_hash=source_hash),
    )
    _append_memory_row(
        tracker,
        FileMutation(
            path=hidden_other,
            operation=MutationOp.MOVE,
            source=MutationSource.SHELL,
            tool_call_id="mv-hidden",
            timestamp=2.0,
            old_path=memory,
            before_hash=memory_hash,
            after_hash=memory_hash,
        ),
        FileSnapshot(memory, 1, existed=True, content_hash=memory_hash),
    )
    _append_memory_row(
        tracker,
        FileMutation(
            path=created,
            operation=MutationOp.MOVE,
            source=MutationSource.SHELL,
            tool_call_id="mv-out-new",
            timestamp=3.0,
            old_path=memory,
            before_hash=None,
            after_hash=created_hash,
        ),
        FileSnapshot(created, 1, existed=False),
    )
    _append_memory_row(
        tracker,
        FileMutation(
            path=modified,
            operation=MutationOp.MOVE,
            source=MutationSource.SHELL,
            tool_call_id="mv-out-old",
            timestamp=4.0,
            old_path=memory,
            before_hash=None,
            before_skip=SnapshotSkipReason.TOO_LARGE,
            after_hash=modified_hash,
        ),
        FileSnapshot(modified, 1, existed=True, skip_reason=SnapshotSkipReason.TOO_LARGE),
    )

    period_entries = _build_period_entries(tracker, tracker.log.periods[0], str(tmp_path), include_content=False)
    session_entries = _build_session_entries(tracker, str(tmp_path), include_content=False)
    for entries in (period_entries, session_entries):
        by_path = {entry.path: entry for entry in entries}
        assert hidden_other not in by_path
        assert memory not in by_path
        assert set(by_path) == {source, created, modified}
        assert by_path[source].operation is MutationOp.DELETE
        assert by_path[source].old_path is None
        assert by_path[source].before_hash == source_hash
        assert by_path[source].after_hash is None
        assert by_path[created].operation is MutationOp.CREATE
        assert by_path[created].old_path is None
        assert by_path[modified].operation is MutationOp.MODIFY
        assert by_path[modified].old_path is None
        assert by_path[modified].before_skip is SnapshotSkipReason.TOO_LARGE


def test_tui_diff_builders_keep_net_zero_for_hidden_moves(tmp_path: Path) -> None:
    memory = str(auto_memory_index_path(auto_memory_global_dir()))
    created_tracker = _memory_tracker(tmp_path / "created")
    memory_hash = _memory_digest(created_tracker, b"memory\n")

    created_then_moved = str(tmp_path / "created_then_moved.txt")
    _append_memory_row(
        created_tracker,
        FileMutation(
            path=memory,
            operation=MutationOp.MOVE,
            source=MutationSource.SHELL,
            tool_call_id="mv-created",
            timestamp=1.0,
            old_path=created_then_moved,
            before_hash=memory_hash,
            after_hash=memory_hash,
        ),
        FileSnapshot(created_then_moved, 1, existed=False),
    )
    assert _build_period_entries(created_tracker, created_tracker.log.periods[0], str(tmp_path)) == []
    assert _build_session_entries(created_tracker, str(tmp_path)) == []

    restored = str(tmp_path / "restored.txt")
    restored_hash = _memory_digest(created_tracker, b"restored\n")

    restored_tracker = _memory_tracker(tmp_path / "restored_case")
    _append_memory_row(
        restored_tracker,
        FileMutation(
            path=memory,
            operation=MutationOp.MOVE,
            source=MutationSource.SHELL,
            tool_call_id="mv-away",
            timestamp=1.0,
            old_path=restored,
            before_hash=memory_hash,
            after_hash=memory_hash,
        ),
        FileSnapshot(restored, 1, existed=True, content_hash=restored_hash),
    )
    _append_memory_row(
        restored_tracker,
        FileMutation(
            path=restored,
            operation=MutationOp.MOVE,
            source=MutationSource.SHELL,
            tool_call_id="mv-back",
            timestamp=2.0,
            old_path=memory,
            before_hash=None,
            after_hash=restored_hash,
        ),
    )
    assert _build_period_entries(restored_tracker, restored_tracker.log.periods[0], str(tmp_path)) == []
    assert _build_session_entries(restored_tracker, str(tmp_path)) == []


def test_mutation_summary_classifies_each_path_once(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import chrys.service.mutations.projection as projection_module

    tracker = _memory_tracker(tmp_path)
    ordinary = str(tmp_path / "ordinary.txt")
    for index in range(5):
        _append_memory_row(
            tracker,
            FileMutation(
                path=ordinary,
                operation=MutationOp.MODIFY,
                source=MutationSource.SHELL,
                tool_call_id=f"c{index}",
                timestamp=float(index),
                before_hash="before",
                after_hash="after",
            ),
        )
    calls: list[str | None] = []
    original = projection_module.is_reserved_mutation_path

    def spy(path: str | None, *, scan: ReservedPathScan | None = None) -> bool:
        calls.append(path)
        return original(path, scan=scan)

    monkeypatch.setattr(projection_module, "is_reserved_mutation_path", spy)
    summary = tracker.get_session_file_summary()
    assert ordinary in summary
    assert calls == [ordinary]


def test_session_diff_live_period_matches_captured_turn() -> None:
    from chrys.sdk import SessionDiff

    assert SessionDiff(None).live_period() == (None, None)
    engine = SimpleNamespace(mutation_tracker=_tracker_with_two_turns(), turn_lifecycle_task=None)
    diffs = SessionDiff(None, engine)
    assert diffs.live_period() == (2, engine.mutation_tracker.current_period.scope)
    live = LiveDiffTracker()
    live.accumulate_live_mutation("/repo/file", "before", "after")
    request = diffs.capture("session", "/repo", live)
    assert (request._period, request._scope) == diffs.live_period()
