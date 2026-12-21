# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Recovery-only choices and backup export in the rollback picker."""

from __future__ import annotations

import asyncio
from pathlib import Path

import pytest
from rich.cells import cell_len
from textual import events
from textual.widgets import Button, Static

from chrys.app.tui.i18n import LocaleController
from chrys.app.tui.screens.diff.rollback_modal import (
    RollbackModal,
    _RangeNote,
)
from chrys.app.tui.screens.diff.screen import (
    CheckableTree,
    DiffFileEntry,
    DiffPeriodPane,
)
from chrys.app.tui.widgets.checkbox import Checkbox
from chrys.foundation.config.settings import Settings
from chrys.service.mutations.store import SnapshotStore
from chrys.service.mutations.tracker import MutationTracker
from chrys.service.mutations.types import MutationOp, MutationSource
from tests.app.tui.screens.test_rollback_modal import (
    _make_tracker_with_two_changes,
    _ModalHostApp,
    _session_start_preview,
    _wait_for_content_ready,
)
from tests.support.pilot_barrier import screen_is_settled
from tests.support.tui_helpers import click_when_settled
from tests.support.waiting import wait_for


@pytest.mark.parametrize("size", [(60, 18), (90, 20), (100, 30)])
@pytest.mark.parametrize("locale", ["en", "zh-Hans"])
@pytest.mark.parametrize("keep", [True, False])
async def test_recovery_without_in_place_targets(
    tmp_path: Path, keep: bool, locale: str, size: tuple[int, int]
) -> None:
    tracker = _make_tracker_with_two_changes(tmp_path)
    tracker.protect_unbacked_moves(lambda path: True)
    modal = RollbackModal(
        tracker, [0, 1], str(tmp_path), initial_selection=0, locale_controller=LocaleController(Settings(locale=locale))
    )
    host = _ModalHostApp(modal)
    zh = locale == "zh-Hans"
    async with host.run_test(size=size) as pilot:
        await _wait_for_content_ready(modal, pilot)
        await wait_for(lambda: screen_is_settled(host, modal), description="recovery layout settled")
        cb = modal.query_one("#revert-checkbox", Checkbox)
        assert cb.display and cb.value and str(cb.label) == ("另存文件副本" if zh else "Save file copies")
        button = modal.query_one("#btn-rollback", Button)
        assert str(button.label) == ("撤回并保存副本" if zh else "Discard & save copies")
        assert button.content_region.width >= cell_len(str(button.label))
        assert modal.query_one("#rollback-container").content_region.contains_region(
            modal.query_one("#btn-close").region
        )
        note = modal.query_one("#rollback-range-note", _RangeNote)
        assert ("文件保持不变" if zh else "files stay as they are") in note._full.plain
        reason = modal.query_one("#rollback-exclusions-note", Static)
        text = str(reason.content)
        assert "a.txt" in text and "b.txt" in text
        assert text.count("以免丢失文件" if zh else "to avoid losing files") == 1
        assert modal.query_one("#rollback-diff-wrapper").content_region.contains_region(reason.region)
        if not keep:
            await click_when_settled(pilot, cb)
            assert str(button.label) == ("仅撤回对话" if zh else "Discard chat only")
        await click_when_settled(pilot, button)
    assert host.dismiss_result == (0, keep, [] if keep else None)


@pytest.mark.parametrize("peer_edit", [False, True])
async def test_recovery_keeps_file_tool_backup_when_parent_returns(
    tmp_path: Path, engine_services, peer_edit: bool
) -> None:
    from chrys.foundation.events.types import UserRollback
    from chrys.foundation.models.workspace import Workspace
    from tests.orchestration.engine._rollback_helpers import _make_engine, _state_after_turns, fake_reset
    from tests.support.components import plan_workspace

    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    parent = tmp_path / "dir"
    parent.mkdir()
    target = parent / "file"
    target.write_bytes(b"prior")
    edit = tracker.record(str(target), MutationOp.MODIFY, MutationSource.EDIT_FILE, "edit")
    assert edit is not None
    target.write_bytes(b"changed")
    tracker.record_after(edit, settled=True)

    original = parent.rename(tmp_path / "saved")
    parent.mkdir()
    modal, host = _session_start_preview(tracker, tmp_path)
    async with host.run_test() as pilot:
        await _wait_for_content_ready(modal, pilot)
        assert not modal.query(DiffPeriodPane)
        assert modal.query_one("#revert-checkbox", Checkbox).value
        # Returning the original directory makes this file eligible again.
        parent.rmdir()
        original.rename(parent)
        assert tracker.get_rollback_plan().paths == {str(target)}
        modal.query_one("#btn-rollback", Button).press()
        await pilot.pause()
    choice = host.dismiss_result
    assert isinstance(choice, tuple)
    engine = _make_engine(tmp_path, engine_services=engine_services)
    engine.session.install_workspace(plan_workspace(Workspace.from_cwd(str(tmp_path))))
    engine_services(engine).history.bind(_state_after_turns(1))
    engine.session.mutation_tracker = tracker
    engine.lifecycle.reset_session_to_welcome = fake_reset(engine, engine_services=engine_services)  # type: ignore[assignment]
    if peer_edit:
        from chrys.service.mutations.coordination import MutationCoordinator

        registry = tmp_path / "registry"
        engine.session.mutation_coordinator = MutationCoordinator(registry_root=registry, session_id="ours")
        peer = MutationCoordinator(registry_root=registry, session_id="peer")
        other = MutationTracker(SnapshotStore(tmp_path / "other"))
        other.start_turn(1)
        row = other.record(str(target), MutationOp.MODIFY, MutationSource.EDIT_FILE, "peer")
        assert row is not None
        target.write_bytes(b"peer")
        other.record_after(row, settled=True)
        assert peer.publish_claims([row], fallback_root=str(tmp_path)) == 1
        peer.close()

    event = UserRollback(
        target_turn=choice[0],
        revert_changes=choice[1],
        selected_paths=choice[2],
        recovery_only=choice[3] if len(choice) == 4 else (),
    )
    await engine._on_user_rollback(event)
    assert event.result.committed and event.result.error is None
    assert target.read_bytes() == (b"peer" if peer_edit else b"changed")
    result = event.result.rollback
    if peer_edit:
        assert result.exclusions == [(str(target), "peer_modified_since")]
    assert result.recovery_path
    assert any(p.read_bytes() == b"prior" for p in Path(result.recovery_path).glob("[0-9]*"))


@pytest.mark.parametrize("modified", ["source", "target"])
async def test_preview_with_changed_copy_offers_only_recovery(tmp_path: Path, modified: str) -> None:
    from chrys.foundation.platform import get_platform
    from tests.service.mutations.shell_capture import run_and_reopen

    if get_platform().is_windows:
        pytest.skip("POSIX shell")
    root = tmp_path / "work"
    root.mkdir()
    (root / "source").write_bytes(b"copy")
    (root / "target").write_bytes(b"prior")
    tracker = await run_and_reopen(root, "cp source target")
    (root / modified).write_bytes(b"user edit")
    modal, host = _session_start_preview(tracker, root)
    async with host.run_test() as pilot:
        await _wait_for_content_ready(modal, pilot)
        assert not modal.query(DiffPeriodPane)
        assert "target" in str(modal.query_one("#rollback-exclusions-note", Static).content)
        assert modal.query_one("#revert-checkbox", Checkbox).value
        modal.query_one("#btn-rollback", Button).press()
        await pilot.pause()
    assert host.dismiss_result == (0, True, [], (str(root / "target"),))
    assert (root / modified).read_bytes() == b"user edit"
    assert not (get_platform().config_dir / "rollback-recovery").exists()


async def test_preview_omits_an_already_restored_shell_output(tmp_path: Path) -> None:
    from chrys.app.tui.screens.diff.rollback_modal import _build_preview_state
    from chrys.foundation.platform import get_platform
    from tests.service.mutations.shell_capture import run_and_reopen

    if get_platform().is_windows:
        pytest.skip("POSIX shell")
    root = tmp_path / "work"
    root.mkdir()
    target = root / "target"
    target.write_bytes(b"prior")
    tracker = await run_and_reopen(root, ("printf mine > target", "printf new > extra"))
    target.write_bytes(b"prior")
    entries, plan = _build_preview_state(tracker, 0, str(root))
    assert [entry.path for entry in entries] == [str(root / "extra")]
    assert plan and not plan.exclusions and not plan.recovery_snapshots
    assert target.read_bytes() == b"prior"


@pytest.mark.parametrize("fully_restored", [False, True])
async def test_move_preview_keeps_only_required_sources(tmp_path: Path, fully_restored: bool) -> None:
    from chrys.app.tui.screens.diff.rollback_modal import _build_preview_state
    from chrys.foundation.platform import get_platform
    from tests.service.mutations.shell_capture import run_and_reopen

    if get_platform().is_windows:
        pytest.skip("POSIX shell")
    root = tmp_path / "work"
    root.mkdir()
    source, target = root / "source", root / "target"
    source.write_bytes(b"original")
    target.write_bytes(b"prior")
    tracker = await run_and_reopen(root, ("mv source tmp", "mv tmp target"))
    source.write_bytes(b"original")
    if fully_restored:
        target.write_bytes(b"prior")

    entries, plan = _build_preview_state(tracker, 0, str(root))
    assert plan and not plan.exclusions
    if fully_restored:
        assert not entries and not plan.entries
    else:
        # The source must still be checked before undoing the landing.
        assert plan.blocked_selection({str(target)}) == {str(target)}
        assert not plan.blocked_selection({entry.path for entry in entries})


async def _copy_then_edit_source(root: Path) -> MutationTracker:
    from chrys.foundation.platform import get_platform
    from chrys.service.mutations.pipeline import (
        finalize_mutation_tracking,
        observe_file_writes,
        prepare_mutation_tracking,
    )
    from chrys.service.tools.builtins.filesystem import _edit_file_impl
    from tests.service.mutations.shell_capture import run_and_reopen

    if get_platform().is_windows:
        pytest.skip("POSIX shell")
    root.mkdir()
    source, target = root / "source", root / "target"
    source.write_bytes(b"original")
    target.write_bytes(b"prior")
    tracker = await run_and_reopen(root, "cp source target")
    ctx = await prepare_mutation_tracking(tracker, "edit_file", {"path": str(source)}, "edit", False, str(root))
    with observe_file_writes(ctx, tracker, "edit_file", "edit"):
        _edit_file_impl(str(source), "original", "changed")
    await finalize_mutation_tracking(tracker, ctx, "edit")
    assert source.read_bytes() == b"changed"
    return tracker


async def test_blocked_copy_stays_backup_only_when_source_returns_before_confirmation(tmp_path: Path) -> None:
    root = tmp_path / "work"
    tracker = await _copy_then_edit_source(root)
    source, target = root / "source", root / "target"
    modal, host = _session_start_preview(tracker, root)
    async with host.run_test() as pilot:
        await _wait_for_content_ready(modal, pilot)
        tree = modal.query_one(".workspace-tree", CheckableTree)
        leaf = next(c for c in tree.root.children if isinstance(c.data, DiffFileEntry) and c.data.path == str(source))
        modal.query_one(DiffPeriodPane).toggle_check_node(leaf)
        cb = modal.query_one("#revert-checkbox", Checkbox)
        await wait_for(lambda: "Save file copies" in str(cb.label), pilot=pilot, description="copy is blocked")
        assert cb.value and "files stay as they are" in modal.query_one("#rollback-range-note", _RangeNote)._full.plain
        source.write_bytes(b"original")
        modal.query_one("#btn-rollback", Button).press()
        await pilot.pause()
    choice = host.dismiss_result
    assert isinstance(choice, tuple) and choice[1]
    selected = set(choice[2])
    local = tracker.get_rollback_plan()
    assert not local.blocked_selection({str(target)})
    confirmed = local.for_confirmation(selected, choice[3] if len(choice) == 4 else (), before_peer_check=local)
    recovery: list[str] = []
    tracker.rollback_turns({1}, selected, plan=confirmed, recovery_paths=recovery)
    assert target.read_bytes() == b"original"
    assert choice == (0, True, [], (str(target),))
    assert any(p.read_bytes() == b"prior" for folder in recovery for p in Path(folder).glob("[0-9]*"))


@pytest.mark.parametrize("stepwise", [True, False], ids=["stepwise", "burst"])
async def test_cancelled_backup_export_survives_burst_and_late_selection_notification(
    tmp_path: Path, stepwise: bool
) -> None:
    root = tmp_path / "work"
    tracker = await _copy_then_edit_source(root)
    source = root / "source"
    modal, host = _session_start_preview(tracker, root)
    async with host.run_test(size=(120, 40)) as pilot:
        await _wait_for_content_ready(modal, pilot)
        tree = modal.query_one(".workspace-tree", CheckableTree)
        cb = modal.query_one("#revert-checkbox", Checkbox)
        button = modal.query_one("#btn-rollback", Button)
        modal.set_focus(tree)
        await wait_for(lambda: tree.has_focus and screen_is_settled(host, modal), pilot=pilot)
        assert tree.cursor_node.data.path == str(source)
        host.post_message(events.Key("x", "x"))
        if stepwise:
            await wait_for(
                lambda: "Save file copies" in str(cb.label) and cb.value and screen_is_settled(host, modal),
                pilot=pilot,
                description="source cancellation leaves only the blocked copy",
            )
        x, y = cb.region.x + 1, cb.region.y
        assert host.get_widget_at(x, y)[0] is cb
        for event_type in (events.MouseDown, events.MouseUp):
            host.post_message(event_type(None, x, y, 0, 0, 1, False, False, False))
        await pilot.pause()
        await wait_for(
            lambda: (
                "Save file copies" in str(cb.label)
                and cb.value is False
                and "Discard chat only" in str(button.label)
                and screen_is_settled(host, modal)
            ),
            pilot=pilot,
            description="explicit backup cancellation stays selected",
        )
        await click_when_settled(pilot, button)
        await wait_for(lambda: host.dismiss_result != "<unset>", pilot=pilot, description="rollback result delivered")
    assert host.dismiss_result == (0, False, None)


async def test_cancelled_backup_export_survives_slow_preview_completion(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from chrys.app.tui.widgets.diff_view import DiffView

    root = tmp_path / "work"
    tracker = await _copy_then_edit_source(root)
    source = root / "source"
    modal, host = _session_start_preview(tracker, root)
    async with host.run_test(size=(120, 40)) as pilot:
        await _wait_for_content_ready(modal, pilot)
        tree = modal.query_one(".workspace-tree", CheckableTree)
        cb = modal.query_one("#revert-checkbox", Checkbox)
        button = modal.query_one("#btn-rollback", Button)
        modal.set_focus(tree)
        await wait_for(lambda: tree.has_focus and screen_is_settled(host, modal), pilot=pilot)
        assert tree.cursor_node.data.path == str(source)
        ready, release = asyncio.Event(), asyncio.Event()
        prepare = DiffView.prepare

        async def hold_preview(view: DiffView) -> None:
            ready.set()
            await release.wait()
            await prepare(view)

        monkeypatch.setattr(DiffView, "prepare", hold_preview)
        try:
            for key in ("down", "enter"):
                host.post_message(events.Key(key, None))
            await wait_for(ready.is_set)
            host.post_message(events.Key("up", None))
            host.post_message(events.Key("x", "x"))
            await wait_for(lambda: "Save file copies" in str(cb.label) and cb.value)
            await modal.wait_for_refresh()
            x, y = cb.region.x + 1, cb.region.y
            assert host.get_widget_at(x, y)[0] is cb
            for event_type in (events.MouseDown, events.MouseUp):
                host.post_message(event_type(None, x, y, 0, 0, 1, False, False, False))
            await wait_for(lambda: not cb.value)
            await modal.wait_for_refresh()
            assert str(button.label) == "Discard chat only"
        finally:
            release.set()
        await pilot.pause()
        await wait_for(
            lambda: (
                "Save file copies" in str(cb.label)
                and cb.value is False
                and "Discard chat only" in str(button.label)
                and screen_is_settled(host, modal)
            ),
            pilot=pilot,
            description="cancelled backup export stays off after preview completes",
        )
        await click_when_settled(pilot, button)
        await wait_for(lambda: host.dismiss_result != "<unset>", pilot=pilot, description="rollback result delivered")
    assert host.dismiss_result == (0, False, None)


@pytest.mark.parametrize("transfer", ["copy", "move"])
async def test_footer_select_all_reselects_source_for_blocked_new_destination(tmp_path: Path, transfer: str) -> None:
    from chrys.foundation.platform import get_platform
    from chrys.service.mutations.pipeline import (
        finalize_mutation_tracking,
        observe_file_writes,
        prepare_mutation_tracking,
    )
    from chrys.service.tools.builtins.filesystem import _edit_file_impl
    from tests.service.mutations.shell_capture import run_and_reopen

    if get_platform().is_windows:
        pytest.skip("POSIX shell")
    root = tmp_path / "work"
    root.mkdir()
    source, target = root / "source", root / "target"
    source.write_bytes(b"original")
    if transfer == "move":
        tracker = await run_and_reopen(root, "mv source target")
    else:
        tracker = await run_and_reopen(root, "cp source target")
        ctx = await prepare_mutation_tracking(tracker, "edit_file", {"path": str(source)}, "edit", False, str(root))
        with observe_file_writes(ctx, tracker, "edit_file", "edit"):
            _edit_file_impl(str(source), "original", "changed")
        await finalize_mutation_tracking(tracker, ctx, "edit")

    modal, host = _session_start_preview(tracker, root)
    async with host.run_test(size=(120, 40)) as pilot:
        await _wait_for_content_ready(modal, pilot)
        tree = modal.query_one(".workspace-tree", CheckableTree)
        pane = modal.query_one(DiffPeriodPane)
        cb = modal.query_one("#revert-checkbox", Checkbox)
        button = modal.query_one("#btn-rollback", Button)
        modal.set_focus(tree)
        await wait_for(lambda: tree.has_focus and screen_is_settled(host, modal), pilot=pilot)
        assert tree.cursor_node.data.path == str(source)
        await pilot.press("x")
        await wait_for(
            lambda: (
                pane.selected_paths() == [str(target)]
                and cb.value is False
                and "Also restore all files" in str(cb.label)
                and "Discard chat only" in str(button.label)
                and screen_is_settled(host, modal)
            ),
            pilot=pilot,
            description="source cancelled and only blocked target remains",
        )
        await click_when_settled(pilot, cb)
        await wait_for(
            lambda: (
                set(pane.selected_paths()) == {str(source), str(target)}
                and cb.value is True
                and "Also restore 2 files" in str(cb.label)
                and "Discard & restore" in str(button.label)
                and screen_is_settled(host, modal)
            ),
            pilot=pilot,
            description="footer select-all reselects source and target",
        )
        await click_when_settled(pilot, button)
        await wait_for(lambda: host.dismiss_result != "<unset>", pilot=pilot, description="rollback result delivered")
    assert host.dismiss_result == (0, True, [str(source), str(target)])


@pytest.mark.parametrize("changed_after_preview", [False, True])
async def test_already_restored_file_tool_copy_source_is_read_only(tmp_path: Path, changed_after_preview: bool) -> None:
    from chrys.app.tui.screens.diff.rollback_modal import _build_preview_state

    root = tmp_path / "work"
    tracker = await _copy_then_edit_source(root)
    source, target = root / "source", root / "target"
    selected = {str(target)}
    entries, plan = _build_preview_state(tracker, 0, str(root))
    assert {entry.path for entry in entries} == {str(source), str(target)}
    assert plan and plan.blocked_selection(selected) == selected

    source.write_bytes(b"original")
    entries, plan = _build_preview_state(tracker, 0, str(root))
    assert [entry.path for entry in entries] == [str(target)]
    assert plan and not plan.blocked_selection(selected)
    local = tracker.get_rollback_plan()
    confirmed = local.for_confirmation(selected, (), before_peer_check=local)
    if changed_after_preview:
        source.write_bytes(b"user edit")
    before = source.stat()
    results = tracker.rollback_turns({1}, selected, plan=confirmed)
    assert [row.path for row in results] == [str(target)]
    assert results[0].ok is not changed_after_preview
    after = source.stat()
    assert (after.st_ino, after.st_mtime_ns) == (before.st_ino, before.st_mtime_ns)
    assert source.read_bytes() == (b"user edit" if changed_after_preview else b"original")
    assert target.read_bytes() == (b"original" if changed_after_preview else b"prior")


async def test_hidden_intermediate_is_not_counted_as_a_checked_file(tmp_path: Path) -> None:
    from chrys.foundation.platform import get_platform
    from tests.service.mutations.shell_capture import run_and_reopen

    if get_platform().is_windows:
        pytest.skip("POSIX shell")
    root = tmp_path / "work"
    root.mkdir()
    (root / "a").write_bytes(b"unique")
    (root / "b").write_bytes(b"prior")
    tracker = await run_and_reopen(root, ("mv a tmp", "mv tmp b", "echo new > note"))
    modal, host = _session_start_preview(tracker, root)
    async with host.run_test() as pilot:
        await _wait_for_content_ready(modal, pilot)
        tree = modal.query_one(".workspace-tree", CheckableTree)
        source = next(
            c for c in tree.root.children if isinstance(c.data, DiffFileEntry) and c.data.path == str(root / "a")
        )
        modal.query_one(DiffPeriodPane).toggle_check_node(source)
        cb = modal.query_one("#revert-checkbox", Checkbox)
        await wait_for(
            lambda: "Also restore 1 file" in str(cb.label), pilot=pilot, description="only note can be restored"
        )
        assert "restore 1 file" in modal.query_one("#rollback-range-note", _RangeNote)._full.plain
        summary = modal.query_one("#rollback-move-summary", Static)
        assert summary.display and "b will stay unchanged" in str(summary.content)
        assert "tmp" not in str(summary.content)
        assert not modal.query_one("#rollback-move-note", Static).display
        assert str(modal.query_one("#btn-rollback", Button).label) == "Discard & restore"
        modal.query_one("#btn-rollback", Button).press()
        await pilot.pause()
    assert host.dismiss_result == (0, True, [str(root / "note")], (str(root / "b"),))


async def test_partial_reselection_submits_the_visible_file(tmp_path: Path) -> None:
    modal, host = _session_start_preview(_make_tracker_with_two_changes(tmp_path), tmp_path)
    async with host.run_test() as pilot:
        await _wait_for_content_ready(modal, pilot)
        pane = modal.query_one(DiffPeriodPane)
        cb = modal.query_one("#revert-checkbox", Checkbox)
        cb.value = False
        await wait_for(lambda: not pane.selected_paths(), pilot=pilot, description="empty selection")
        tree = modal.query_one(".workspace-tree", CheckableTree)
        leaf = next(c for c in tree.root.children if isinstance(c.data, DiffFileEntry))
        pane.toggle_check_node(leaf)
        await wait_for(lambda: cb.value, pilot=pilot, description="reselected file")
        selected = pane.selected_paths()
        assert len(selected) == 1
        modal.query_one("#btn-rollback", Button).press()
        await pilot.pause()
    assert host.dismiss_result == (0, True, selected)


@pytest.mark.asyncio
async def test_move_warning_tracks_the_missing_source(tmp_path: Path) -> None:
    tracker = _make_tracker_with_two_changes(tmp_path)
    first, second = tracker.get_turn_mutations(1).mutations
    second.move_sources = (first.path,)
    modal, host = _session_start_preview(tracker, tmp_path)
    async with host.run_test() as pilot:
        await _wait_for_content_ready(modal, pilot)
        pane = host.screen.query_one(DiffPeriodPane)
        tree = host.screen.query_one(".workspace-tree", CheckableTree)
        note = host.screen.query_one("#rollback-move-note", Static)
        assert not note.display
        source = next(c for c in tree.root.children if isinstance(c.data, DiffFileEntry) and c.data.path == first.path)
        pane.toggle_check_node(source)
        await wait_for(lambda: note.display, pilot=pilot, description="selected destination needs its source")
        assert "files stay as they are" in modal.query_one("#rollback-range-note", _RangeNote)._full.plain
        assert "b.txt will stay unchanged" in str(note.content) and "also check a.txt" in str(note.content)
        assert not pane.query_one(".diff-content").display
        target = next(c for c in tree.root.children if isinstance(c.data, DiffFileEntry) and c.data.path == second.path)
        assert "[!]" in str(target.label)
        pane.toggle_check_node(source)
        await wait_for(lambda: not note.display, pilot=pilot, description="source selected again")
        assert "[x]" in str(target.label)
        assert pane.query_one(".diff-content").display
        assert str(modal.query_one("#btn-rollback", Button).label) == "Discard & restore"


@pytest.mark.parametrize("size", [(80, 24), (60, 18)])
async def test_recovery_notices_leave_room_for_the_file_tree(tmp_path: Path, size: tuple[int, int]) -> None:
    tracker = _make_tracker_with_two_changes(tmp_path)
    path = tracker.get_turn_mutations(1).mutations[0].path
    tracker.protect_unbacked_moves(lambda candidate: candidate == path)
    modal, host = _session_start_preview(tracker, tmp_path)
    async with host.run_test(size=size) as pilot:
        await _wait_for_content_ready(modal, pilot)
        await wait_for(lambda: screen_is_settled(host, modal), description="mixed recovery preview")
        tree = modal.query_one(".workspace-tree", CheckableTree)
        assert tree.region.height >= 3
        assert modal.region.contains_region(modal.query_one("#btn-close").region)
        assert tree.region.bottom <= modal.query_one("#rollback-notices").region.y
        pane = modal.query_one(DiffPeriodPane)
        cb = modal.query_one("#revert-checkbox", Checkbox)
        selected = pane.selected_paths()
        assert len(selected) == 1
        await click_when_settled(pilot, cb)
        await wait_for(lambda: not pane.selected_paths(), pilot=pilot, description="footer cleared selection")
        assert not cb.value and "Save file copies" in str(cb.label)
        await click_when_settled(pilot, cb)
        await pilot.pause()
        assert cb.value and not pane.selected_paths()
        assert "Save file copies" in str(cb.label)
        leaf = next(c for c in tree.root.children if isinstance(c.data, DiffFileEntry))
        tree.focus()
        tree.move_cursor(leaf)
        await pilot.press("x")
        assert pane.selected_paths() == selected
        assert cb.value and "Save file copies" not in str(cb.label)
        await pilot.press("x")
        assert cb.value and "Save file copies" in str(cb.label)
        assert not pane.query_one(".diff-content").display
        await click_when_settled(pilot, "#btn-rollback")
    assert host.dismiss_result == (0, True, [])
