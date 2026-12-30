# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Aborted calls settle file endpoints and close their observation windows."""

from __future__ import annotations

import asyncio
import threading
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import create_autospec

import pytest

from chrys.foundation.events.bus import EventBus
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.foundation.tool_kinds import KIND_SHELL
from chrys.service.agent_middleware.control.hook_commit import HookCommitMiddleware
from chrys.service.agent_middleware.events.tool_events import ToolEventMiddleware
from chrys.service.mutations import pipeline
from chrys.service.mutations.coordination import MutationCoordinator
from chrys.service.mutations.git_calibrator import GitDiffCalibrator
from chrys.service.mutations.pipeline import (
    MutationContext,
    abort_mutation_tracking,
    prepare_mutation_tracking,
)
from chrys.service.mutations.store import SnapshotPolicy, SnapshotStore
from chrys.service.mutations.tracker import MutationTracker, ShellCapture
from chrys.service.mutations.types import MutationOp, MutationSource
from tests.support.symlinks import symlink_or_skip
from tests.support.waiting import ENGINE_TURN_TIMEOUT, wait_for


@pytest.mark.parametrize("may_have_run", [False, True])
async def test_abort_file_captures_only_the_appropriate_endpoint(tmp_path: Path, may_have_run: bool) -> None:
    target = tmp_path / "file.txt"
    await asyncio.to_thread(target.write_text, "original", encoding="utf-8")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    row = await asyncio.to_thread(tracker.record, str(target), MutationOp.MODIFY, MutationSource.EDIT_FILE, "call")
    assert row is not None
    await asyncio.to_thread(target.write_text, "disk now", encoding="utf-8")
    coordinator = create_autospec(MutationCoordinator, instance=True)

    abort_mutation_tracking(
        MutationContext(file_mutation=row, window_id="window"), coordinator, tracker=tracker, may_have_run=may_have_run
    )

    assert tracker.store.read_blob(row.after_hash) == (b"disk now" if may_have_run else b"original")
    assert row.after_skip is None
    coordinator.close_window.assert_called_once_with("window")
    assert tracker.get_turn_mutations(1).detection_truncated is False


@pytest.mark.parametrize("tool", ["write_file", "edit_file"])
@pytest.mark.parametrize("next_turn", [False, True])
async def test_rejected_missing_file_does_not_authorize_deleting_a_later_file(
    tmp_path: Path, tool: str, next_turn: bool
) -> None:
    target = tmp_path / "file.txt"
    args = {"path": str(target)}
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    for call_id in ("denied", "retry"):
        ctx = await prepare_mutation_tracking(tracker, tool, args, call_id, is_shell=False)
        abort_mutation_tracking(ctx, None, tracker=tracker, may_have_run=False)
    tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    if next_turn:
        tracker.start_turn(2)
    await asyncio.to_thread(target.write_bytes, b"peer")
    edit = await prepare_mutation_tracking(tracker, "edit_file", args, "edit", is_shell=False)
    await asyncio.to_thread(target.write_bytes, b"edited")
    await pipeline.finalize_mutation_tracking(tracker, edit, "edit")

    assert tracker.get_file_edit_snapshots() == [("", ""), ("", ""), ("peer", "edited")]
    assert tracker.store.read_blob(tracker.get_session_file_summary()[str(target)].before) == b"peer"
    (result,) = await asyncio.to_thread(tracker.rollback_turns, {1, 2} if next_turn else {1})
    assert result.ok
    assert await asyncio.to_thread(target.read_bytes) == b"peer"


@pytest.mark.parametrize("tool", ["edit_file", "write_file", "conflict"])
@pytest.mark.parametrize("peer", [False, True])
@pytest.mark.parametrize("rollback", ["together", "chat_first", "files_first"])
async def test_rejected_file_tool_preserves_earlier_rollback_unless_peer_edited(
    tmp_path: Path, tool: str, peer: bool, rollback: str
) -> None:
    target = tmp_path / "receipt.txt"
    path = str(target)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    target.write_bytes(b"due")
    first = tracker.record(path, MutationOp.MODIFY, MutationSource.EDIT_FILE, "first")
    assert first is not None
    target.write_bytes(b"paid")
    tracker.record_after(first, settled=True)
    checkpoint = tracker.serialize()

    tracker.start_turn(2)
    if tool == "conflict":
        attempt = tracker.record(path, MutationOp.MODIFY, MutationSource.EDIT_FILE, "conflict")
        if peer:
            target.write_bytes(b"peer")
        tracker.settle_failed_publication(attempt)
    else:
        ctx = await prepare_mutation_tracking(
            tracker, tool, {"path": path}, "denied", is_shell=False, capture_at_publication=True
        )
        if peer:
            target.write_bytes(b"peer")
        abort_mutation_tracking(ctx, None, tracker=tracker, may_have_run=False)
    tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    replay = ("paid", "paid") if tool == "conflict" else ("", "")
    assert tracker.get_file_edit_snapshots() == [("due", "paid"), replay]
    assert tracker.get_snapshot(path, 2) is None

    if rollback == "together":
        tracker.rollback_turns({1, 2})
        assert target.read_bytes() == (b"peer" if peer else b"due")
        return

    # Discard just the rejected turn, either conversation-only or with file restore.
    if rollback == "chat_first":
        tracker.protect_checkpoint(1, checkpoint["snapshots"])
    else:
        assert not tracker.rollback_turns({2})
        checkpoint = tracker.serialize()
    earlier = MutationTracker.deserialize(checkpoint, tracker.store)
    assert earlier.get_rollback_plan(1).paths == (set() if peer else {path})
    earlier.rollback_turns({1})
    assert target.read_bytes() == (b"peer" if peer else b"due")


@pytest.mark.parametrize("before", [None, b"peer"])
@pytest.mark.parametrize("cached", [False, True])
def test_missing_file_replay_slot_does_not_claim_a_later_calibrated_snapshot(
    tmp_path: Path, before: bytes | None, cached: bool
) -> None:
    target = tmp_path / "file.txt"
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    if cached:
        tracker.pre_snapshot([str(target)])
    denied = tracker.record(str(target), MutationOp.MODIFY, MutationSource.EDIT_FILE, "denied")
    assert denied is not None
    tracker.settle_unexecuted(denied)
    target.write_bytes(b"changed")
    operation = MutationOp.CREATE if before is None else MutationOp.MODIFY
    tracker.record_calibrated(str(target), operation, before_data=before)

    plan = tracker.get_rollback_plan(1)
    assert not plan.exclusions
    ((path, snapshot),) = plan.entries
    assert path == str(target)
    assert tracker.store.read_content(snapshot) == before


def _record_shell_create(tracker: MutationTracker, capture: ShellCapture, path: str) -> None:
    backup = tracker.stage_shell_backup(capture, path, MutationOp.CREATE, calibrated=False, before_data=None)
    assert backup is not None
    backups = {path: backup}
    with tracker.shell_recording(capture, backups) as live:
        assert live
        tracker.record(path, MutationOp.CREATE, MutationSource.SHELL, "shell", shell_backup=backups[path])


@pytest.mark.parametrize("cached", [False, True])
@pytest.mark.parametrize("accept_at", ["before", "during", "after"])
@pytest.mark.parametrize("shell_writes", [False, True])
def test_rejected_file_call_respects_pending_shell_snapshot(
    tmp_path: Path, cached: bool, accept_at: str, shell_writes: bool
) -> None:
    target = tmp_path / "file.txt"
    path = str(target)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    if cached:
        tracker.pre_snapshot([path])
    capture = tracker.begin_shell_capture()
    assert capture is not None
    tracker.pre_snapshot([path], capture=capture)
    if accept_at == "before":
        capture.accept()
    denied = tracker.record(path, MutationOp.CREATE, MutationSource.WRITE_FILE, "denied")
    assert denied is not None
    if accept_at == "during":
        capture.accept()
    if accept_at == "after":
        tracker.settle_unexecuted(denied)
        capture.accept()
    if shell_writes:
        target.write_bytes(b"shell")
    if accept_at != "after":
        tracker.settle_unexecuted(denied)
    # Another observation before the shell reports its output must not
    # turn that output into the original file.
    edit = tracker.record(path, MutationOp.MODIFY, MutationSource.EDIT_FILE, "edit")
    assert edit is not None
    tracker.settle_unexecuted(edit)
    if shell_writes:
        _record_shell_create(tracker, capture, path)
    else:
        # An unrelated creator and an edit can land before an idle shell
        # has finished reporting its empty observation set.
        target.write_bytes(b"peer")
        written = tracker.record(path, MutationOp.MODIFY, MutationSource.EDIT_FILE, "written")
        assert written is not None
        target.write_bytes(b"edited")
        tracker.record_after(written, settled=True)
    tracker.finish_shell_backups(capture)
    (result,) = tracker.rollback_turns({1})
    assert result.changed
    if shell_writes:
        assert not target.exists()
    else:
        assert target.read_bytes() == b"peer"


@pytest.mark.parametrize("finish_at", ["before_rejection", "after_rejection", "after_edit"])
@pytest.mark.parametrize(("original", "expected"), [(b"peer", b"peer"), (b"peer\x00", b"edited")])
def test_idle_shell_releases_absence_when_a_file_tool_already_saw_the_peer(
    tmp_path: Path, finish_at: str, original: bytes, expected: bytes
) -> None:
    target = tmp_path / "peer"
    path = str(target)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    capture = tracker.begin_shell_capture()
    assert capture is not None
    tracker.pre_snapshot([path], capture=capture)
    capture.accept()

    # An external creation lands between the empty after-scan and its settlement.
    target.write_bytes(original)
    denied = tracker.record(path, MutationOp.MODIFY, MutationSource.EDIT_FILE, "denied")
    assert denied is not None
    if finish_at == "before_rejection":
        tracker.finish_shell_backups(capture)
    tracker.settle_unexecuted(denied)
    if finish_at == "after_rejection":
        tracker.finish_shell_backups(capture)

    edit = tracker.record(path, MutationOp.MODIFY, MutationSource.EDIT_FILE, "edit")
    assert edit is not None
    target.write_bytes(b"edited")
    tracker.record_after(edit, settled=True)
    if finish_at == "after_edit":
        tracker.finish_shell_backups(capture)

    tracker.cleanup_unused_snapshots()
    tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    tracker.rollback_turns({1})
    # A skipped binary backup cannot restore the original, but never permits deletion.
    assert target.read_bytes() == expected


@pytest.mark.parametrize("failed_create", [False, True])
def test_late_shell_acceptance_cannot_reclaim_released_absence(tmp_path: Path, failed_create: bool) -> None:
    target = tmp_path / "peer.txt"
    path = str(target)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    capture = tracker.begin_shell_capture()
    assert capture is not None
    tracker.pre_snapshot([path], capture=capture)
    attempt = tracker.record(path, MutationOp.CREATE, MutationSource.WRITE_FILE, "attempt")
    assert attempt is not None
    if failed_create:
        tracker.settle_failed_publication(attempt)
    else:
        tracker.settle_unexecuted(attempt)
    capture.accept()
    tracker.finish_shell_backups(capture)

    target.write_bytes(b"peer")
    edit = tracker.record(path, MutationOp.MODIFY, MutationSource.EDIT_FILE, "edit")
    assert edit is not None
    target.write_bytes(b"edited")
    tracker.record_after(edit, settled=True)
    tracker.rollback_turns({1})
    assert target.read_bytes() == b"peer"


@pytest.mark.parametrize("prior_attempt", [False, True])
def test_failed_exclusive_create_cannot_override_a_later_observed_file(tmp_path: Path, prior_attempt: bool) -> None:
    target = tmp_path / "peer.txt"
    path = str(target)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    if prior_attempt:
        prior = tracker.record(path, MutationOp.MODIFY, MutationSource.EDIT_FILE, "earlier")
        assert prior is not None
        tracker.settle_unexecuted(prior)
    capture = tracker.begin_shell_capture()
    assert capture is not None
    tracker.pre_snapshot([path], capture=capture)
    capture.accept()
    failed = tracker.record(path, MutationOp.CREATE, MutationSource.WRITE_FILE, "failed")
    assert failed is not None
    target.write_bytes(b"")
    tracker.settle_failed_publication(failed)
    edit = tracker.record(path, MutationOp.MODIFY, MutationSource.EDIT_FILE, "denied")
    assert edit is not None
    tracker.settle_unexecuted(edit)
    # A shell scan can report the same empty file without having created it.
    _record_shell_create(tracker, capture, path)
    tracker.finish_shell_backups(capture)
    tracker.rollback_turns({1})
    assert target.read_bytes() == b""


@pytest.mark.parametrize("peer_created", [False, True])
@pytest.mark.parametrize("observed_content", [None, b"unverified", b"other"])
def test_rejected_call_preserves_shell_input_before_rollback_protection(
    tmp_path: Path, peer_created: bool, observed_content: bytes | None
) -> None:
    target = tmp_path / "file.txt"
    path = str(target)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    denied = tracker.record(path, MutationOp.CREATE, MutationSource.WRITE_FILE, "denied")
    assert denied is not None
    if peer_created:
        target.write_bytes(b"peer")
    capture = tracker.begin_shell_capture()
    assert capture is not None
    tracker.pre_snapshot([path], capture=capture)
    capture.accept()
    tracker.settle_unexecuted(denied)
    if observed_content is not None:
        target.write_bytes(observed_content)
        observed = tracker.record(path, MutationOp.MODIFY, MutationSource.EDIT_FILE, "observed")
        assert observed is not None
        tracker.settle_unexecuted(observed)
    target.write_bytes(b"unverified")
    operation = MutationOp.MODIFY if peer_created else MutationOp.CREATE
    backup = tracker.stage_shell_backup(capture, path, operation, calibrated=True, before_data=None)
    assert backup is not None
    # The peer writes again while Git verifies the staged output. Restoring
    # our own pre-scan must not make this later version the command's output.
    target.write_bytes(b"later")
    backups = {path: backup}
    with tracker.shell_recording(capture, backups) as live:
        assert live
        row = tracker.record_calibrated(path, operation, before_data=None, shell_backup=backups[path])
        assert row is not None and row.after_hash == backup.after.content_hash
        snapshot = tracker.get_snapshot(path, 1)
        assert snapshot is not None
        expected = b"peer" if peer_created else None
        assert tracker.store.read_content(snapshot) == (b"other" if observed_content == b"other" else expected)
        tracker.protect_unbacked_moves(lambda name: name == path)
    tracker.finish_shell_backups(capture)
    assert tracker.get_rollback_plan().exclusions
    tracker.rollback_turns({1})
    assert target.read_bytes() == b"later"


@pytest.mark.parametrize("may_have_run", [False, True])
def test_abort_shell_only_marks_truncation_if_it_may_have_run(tmp_path: Path, may_have_run: bool) -> None:
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    coordinator = create_autospec(MutationCoordinator, instance=True)

    abort_mutation_tracking(
        MutationContext(implicit_detection=True, window_id="window"),
        coordinator,
        tracker=tracker,
        may_have_run=may_have_run,
    )

    assert tracker.get_turn_mutations(1).detection_truncated is may_have_run
    coordinator.close_window.assert_called_once_with("window")


def test_failed_endpoint_capture_does_not_prevent_window_cleanup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = tmp_path / "file.txt"
    target.write_text("original", encoding="utf-8")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    row = tracker.record(str(target), MutationOp.MODIFY, MutationSource.EDIT_FILE, "call")
    coordinator = create_autospec(MutationCoordinator, instance=True)

    def fail_capture(mutation):
        raise OSError("unavailable")

    monkeypatch.setattr(tracker, "record_after", fail_capture)

    abort_mutation_tracking(MutationContext(file_mutation=row, window_id="window"), coordinator, tracker=tracker)

    coordinator.close_window.assert_called_once_with("window")


async def _shell_call(tracker, cwd, command, body, *, approve=True, coordinator=None):
    middleware = ToolEventMiddleware(
        EventBus(),
        session_id="s",
        mutation_tracker=tracker,
        mutation_coordinator=coordinator,
        workspace_cwd=str(cwd),
        origin=InvocationOrigin("turn", "s", "test-turn", None),
    )
    context = SimpleNamespace(
        function=SimpleNamespace(name="shell", chrys_kind=KIND_SHELL),
        arguments={"command": command},
        result=None,
        metadata={},
    )

    async def dispatch():
        if not approve:
            raise asyncio.CancelledError
        await HookCommitMiddleware().process(context, body)

    await middleware.process(context, dispatch)


@pytest.mark.parametrize("reopen", [False, True])
@pytest.mark.parametrize("shell_command", ["true || touch peer", 'true || touch peer; cd "$PWD"'])
async def test_skipped_shell_target_does_not_claim_a_later_file(
    tmp_path: Path, reopen: bool, shell_command: str
) -> None:
    root = tmp_path / "work"
    root.mkdir()
    peer = root / "peer"
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)

    async def command() -> None:
        pass  # The shell succeeds without running touch.

    await _shell_call(tracker, root, shell_command, command)
    if "$PWD" in shell_command:
        assert tracker.get_turn_mutations(1).detection_truncated
    if reopen:
        tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    await asyncio.to_thread(peer.write_bytes, b"peer")
    edit = await prepare_mutation_tracking(tracker, "edit_file", {"path": str(peer)}, "edit", is_shell=False)
    await asyncio.to_thread(peer.write_bytes, b"edited")
    await pipeline.finalize_mutation_tracking(tracker, edit, "edit")

    tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    await asyncio.to_thread(tracker.rollback_turns, {1})
    assert await asyncio.to_thread(peer.read_bytes) == b"peer"


async def test_failed_shell_scan_keeps_the_original_absence(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    root = tmp_path / "work"
    root.mkdir()
    target = root / "peer"
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)

    async def command() -> None:
        await asyncio.to_thread(target.write_bytes, b"shell")

    def fail_scan(*args: object) -> None:
        raise OSError("after-scan failed")

    monkeypatch.setattr(pipeline, "_track_shell_scan_after", fail_scan)
    await _shell_call(tracker, root, "printf shell > peer", command)
    tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    snapshot = tracker.get_snapshot(str(target), 1)
    assert snapshot is not None and not snapshot.existed


@pytest.mark.parametrize("partial_first", [True, False])
def test_partial_scan_releases_only_confirmed_absences_across_observers(tmp_path: Path, partial_first: bool) -> None:
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    absent, unknown = str(tmp_path / "absent"), str(tmp_path / "unknown")
    idle = tracker.begin_shell_capture()
    partial = tracker.begin_shell_capture()
    assert idle is not None and partial is not None
    for capture in (idle, partial):
        tracker.pre_snapshot([absent, unknown], capture=capture)
        capture.accept()
    tracker.note_shell_detection_truncated(partial)
    if not partial_first:
        tracker.finish_shell_backups(idle)
    tracker.finish_shell_backups(partial, still_absent={absent})
    if partial_first:
        tracker.finish_shell_backups(idle)

    assert tracker.get_snapshot(absent, 1) is None
    snapshot = tracker.get_snapshot(unknown, 1)
    assert snapshot is not None and not snapshot.existed


@pytest.mark.parametrize("outcome", ["idle", "created", "interrupted"])
@pytest.mark.parametrize("idle_first", [True, False])
@pytest.mark.parametrize("observed_by_edit", [False, True])
def test_skipped_target_respects_another_shell_capture(
    tmp_path: Path, outcome: str, idle_first: bool, observed_by_edit: bool
) -> None:
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    target = tmp_path / "peer"
    path = str(target)
    idle = tracker.begin_shell_capture()
    other = tracker.begin_shell_capture()
    assert idle is not None and other is not None
    for capture in (idle, other):
        tracker.pre_snapshot([path], capture=capture)
        capture.accept()
    if outcome == "created":
        target.write_bytes(b"shell")
    if observed_by_edit:
        if outcome != "created":
            target.write_bytes(b"peer")
        denied = tracker.record(path, MutationOp.MODIFY, MutationSource.EDIT_FILE, "denied")
        assert denied is not None
        tracker.settle_unexecuted(denied)
    if idle_first:
        tracker.finish_shell_backups(idle)
        assert tracker.get_snapshot(path, 1) is not None

    if outcome == "created":
        _record_shell_create(tracker, other, path)
    elif outcome == "interrupted":
        tracker.note_shell_detection_truncated(other)
    tracker.finish_shell_backups(other)
    if not idle_first:
        tracker.finish_shell_backups(idle)

    tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    snapshot = tracker.get_snapshot(path, 1)
    if outcome == "idle":
        if observed_by_edit:
            assert snapshot is not None and tracker.store.read_content(snapshot) == b"peer"
        else:
            assert snapshot is None
    else:
        assert snapshot is not None and not snapshot.existed
    if outcome == "created":
        tracker.rollback_turns({1})
        assert not target.exists()


async def test_stale_shell_closes_its_observation_window(tmp_path: Path) -> None:
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    target = tmp_path / "original"
    await asyncio.to_thread(target.write_text, "before", encoding="utf-8")
    coordinator = create_autospec(MutationCoordinator, instance=True)
    coordinator.open_window.return_value = "old-window"

    async def command() -> None:
        await asyncio.to_thread(target.replace, tmp_path / "moved")
        tracker.start_turn(2)

    await _shell_call(tracker, tmp_path, "mv original moved", command, coordinator=coordinator)

    coordinator.close_window.assert_called_once_with("old-window")
    prior = tracker.get_turn_mutations(1)
    current = tracker.get_turn_mutations(2)
    assert prior is not None and prior.detection_truncated
    assert current is not None and not current.detection_truncated and not current.mutations


async def test_cancelled_shell_does_not_own_originals_or_remove_shared_backup(tmp_path: Path, monkeypatch) -> None:
    tmp_path = tmp_path.resolve()
    session = tmp_path / "session"
    tracker = MutationTracker(SnapshotStore(session))
    tracker.start_turn(1)
    target = tmp_path / "notes"
    shared = tmp_path / "shared"
    other = tmp_path / "another"
    await asyncio.to_thread(target.write_bytes, b"cancelled original")
    await asyncio.to_thread(shared.write_bytes, b"shared original")
    await asyncio.to_thread(other.write_bytes, b"shared original")
    committed = tracker.record(str(shared), MutationOp.MODIFY, MutationSource.EDIT_FILE, "shared")
    assert committed is not None
    await asyncio.to_thread(shared.write_bytes, b"edited")
    tracker.record_after(committed, settled=True)
    monkeypatch.setattr(pipeline, "allocate_trace_file", lambda _directory: None)

    async def uncalled():
        pytest.fail("the tool body ran without passing the execution commit")

    with pytest.raises(asyncio.CancelledError):
        await _shell_call(tracker, tmp_path, "touch notes another", uncalled, approve=False)

    tracker.cleanup_unused_snapshots()
    assert tracker.store.read_blob(tracker.store.content_hash(b"cancelled original")) is None
    assert tracker.store.read_blob(committed.before_hash) == b"shared original"
    assert tracker.get_snapshot(str(target), 1) is None
    assert tracker.get_snapshot(str(other), 1) is None

    await asyncio.to_thread(target.write_bytes, b"user edit after cancellation")
    row = tracker.record(str(target), MutationOp.MODIFY, MutationSource.EDIT_FILE, "edit")
    assert row is not None
    await asyncio.to_thread(target.write_bytes, b"agent edit")
    tracker.record_after(row, settled=True)
    assert all(result.ok for result in tracker.rollback(1))
    assert await asyncio.to_thread(target.read_bytes) == b"user edit after cancellation"
    assert await asyncio.to_thread(shared.read_bytes) == b"shared original"


@pytest.mark.parametrize("reuse_number", [False, True])
async def test_cancelled_git_capture_cannot_anchor_another_turn(tmp_path: Path, monkeypatch, reuse_number) -> None:
    tmp_path = tmp_path.resolve()
    target = tmp_path / "notes"
    await asyncio.to_thread(target.write_bytes, b"original")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    monkeypatch.setattr(pipeline, "allocate_trace_file", lambda _directory: None)
    monkeypatch.setattr(GitDiffCalibrator, "find_repo_root", staticmethod(lambda path: path))

    entered = threading.Event()
    release = threading.Event()
    jobs = []
    loop = asyncio.get_running_loop()
    submit = loop.run_in_executor

    def capture(calibrator):
        entered.set()
        if not release.wait(ENGINE_TURN_TIMEOUT):
            raise TimeoutError("test did not release Git capture")
        return [str(target)]

    def keep_worker(executor, fn, *args):
        work = submit(executor, fn, *args)
        jobs.append(work)
        return asyncio.shield(work)

    monkeypatch.setattr(GitDiffCalibrator, "capture_before", capture)
    monkeypatch.setattr(loop, "run_in_executor", keep_worker)
    task = asyncio.create_task(
        prepare_mutation_tracking(tracker, "shell", {"command": "git status"}, "old", True, str(tmp_path))
    )
    try:
        await wait_for(lambda: entered.is_set() or task.done(), timeout=ENGINE_TURN_TIMEOUT)
        if task.done():
            await task
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        if reuse_number:
            tracker.discard_empty_turn(1)
        tracker.start_turn(1 if reuse_number else 2)
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)
        await asyncio.gather(*jobs)

    await asyncio.to_thread(target.write_bytes, b"user edit after cancellation")
    row = tracker.record(str(target), MutationOp.MODIFY, MutationSource.EDIT_FILE, "edit")
    assert row is not None
    await asyncio.to_thread(target.write_bytes, b"agent edit")
    tracker.record_after(row, settled=True)
    (restored,) = tracker.rollback(1)
    assert restored.ok
    assert await asyncio.to_thread(target.read_bytes) == b"user edit after cancellation"


@pytest.mark.parametrize("cwd_kind", ["physical", "symlink", "case"])
async def test_git_does_not_observe_backups_written_by_the_targeted_detector(
    tmp_path, git_repo_factory, cwd_kind
) -> None:
    workspace = git_repo_factory(tmp_path / "work")
    target = workspace / "README.md"
    contents = target.read_bytes()
    store = SnapshotStore(workspace / "local-session")
    tracker = MutationTracker(store)
    tracker.start_turn(1)

    async def command():
        await asyncio.to_thread(target.write_bytes, b"changed")

    cwd = workspace
    if cwd_kind == "symlink":
        cwd = tmp_path / "alias"
        symlink_or_skip(cwd, workspace, target_is_directory=True)
    elif cwd_kind == "case":
        cwd = workspace.with_name("WORK")
        if not cwd.is_dir():
            pytest.skip("The workspace filesystem is case-sensitive")
    await _shell_call(tracker, cwd, "printf changed > README.md", command)

    plan = tracker.get_rollback_plan(1)
    (path,) = plan.paths
    assert Path(path).samefile(target)
    assert all(result.ok for result in tracker.rollback(1))
    assert target.read_bytes() == contents


def test_rejected_shell_releases_capture_without_adopting_it(tmp_path: Path) -> None:
    target = tmp_path / "a"
    target.write_bytes(b"before")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    capture = tracker.begin_shell_capture()
    assert capture is not None
    tracker.pre_snapshot([str(target)], capture=capture)
    assert capture in tracker._pending_shell_captures and capture.pinned
    ctx = MutationContext(implicit_detection=True, shell_capture=capture)
    abort_mutation_tracking(ctx, None, tracker=tracker, may_have_run=False)
    assert capture not in tracker._pending_shell_captures
    assert not tracker.log.snapshots
    assert not tracker.get_turn_mutations(1).detection_truncated
    tracker.cleanup_discarded_shell_captures()
    assert all(tracker.store.read_blob(digest) is None for digest in capture.pinned)


async def test_approved_workdir_is_covered_before_deferred_scan(tmp_path: Path) -> None:
    workspace = tmp_path / "project"
    approved = tmp_path / "elsewhere"
    workspace.mkdir()
    approved.mkdir()
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    coordinator = create_autospec(MutationCoordinator, instance=True)
    coordinator.open_window.side_effect = ["original", "approved"]
    ctx = await prepare_mutation_tracking(
        tracker, "bash", {"command": "true"}, "one", True, str(workspace), coordinator, defer_shell_scan=True
    )
    try:
        assert ctx.shell_capture is not None and ctx.shell_capture.prepare is not None
        await ctx.shell_capture.prepare({"command": "true", "workdir": str(approved)})
        assert coordinator.open_window.call_args.args[0] == [str(workspace.resolve()), str(approved.resolve())]
        coordinator.close_window.assert_called_once_with("original")
    finally:
        abort_mutation_tracking(ctx, coordinator, tracker=tracker, may_have_run=False)
    assert coordinator.close_window.call_args.args == ("approved",)


@pytest.mark.parametrize("completed", [False, True])
async def test_unfinished_copy_cannot_certify_a_later_input(tmp_path: Path, completed: bool) -> None:
    root = tmp_path / "repo"
    root.mkdir()
    (root / "source").write_bytes(b"original")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    ctx = await prepare_mutation_tracking(tracker, "bash", {"command": "cp source copy"}, "one", True, str(root))
    (root / "copy").write_bytes(b"original")
    await pipeline.finalize_mutation_tracking(tracker, ctx, "one", allow_literal_proof=completed)
    row = next(row for row in tracker.get_turn_mutations(1).mutations if row.path == str(root / "copy"))
    assert row.copy_source == str(root / "source")
    assert bool(row.output_revision) is completed
    (root / "source").write_bytes(b"later")
    tracker.rollback_turns({1})
    assert (root / "copy").read_bytes() == b"original"


@pytest.mark.parametrize("prior", ["none", "written", "snapshot"])
@pytest.mark.parametrize("reload", [False, True])
def test_failed_publication_does_not_take_ownership_of_a_retry(tmp_path: Path, prior: str, reload: bool) -> None:
    target = tmp_path / "file.txt"
    path = str(target)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    target.write_bytes(b"start")
    if prior == "written":
        first = tracker.record(path, MutationOp.MODIFY, MutationSource.EDIT_FILE, "first")
        target.write_bytes(b"written")
        tracker.record_after(first, settled=True)
    elif prior == "snapshot":
        tracker.pre_snapshot([path])

    failed = tracker.record(path, MutationOp.MODIFY, MutationSource.EDIT_FILE, "conflict")
    target.write_bytes(b"peer")
    tracker.settle_failed_publication(failed)
    assert failed.proves_no_change
    assert tracker.get_rollback_plan(1).paths == ({path} if prior == "written" else set())
    if reload:
        tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)

    retry = tracker.record(path, MutationOp.MODIFY, MutationSource.EDIT_FILE, "retry")
    target.write_bytes(b"edited")
    tracker.record_after(retry, settled=True)
    tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    assert tracker.get_file_edit_snapshots()[-1] == ("peer", "edited")
    tracker.rollback_turns({1})
    assert target.read_bytes() == (b"peer" if prior == "none" else b"start")


def test_rejected_oversized_edit_does_not_block_a_later_backup(tmp_path: Path) -> None:
    target = tmp_path / "report.csv"
    path = str(target)
    store = SnapshotStore(tmp_path / "session", policy=SnapshotPolicy(max_file_bytes=8))
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    target.write_bytes(b"too large for a backup")
    failed = tracker.record(path, MutationOp.MODIFY, MutationSource.EDIT_FILE, "conflict")
    assert failed is not None and failed.before_skip is not None
    target.write_bytes(b"peer")
    tracker.settle_failed_publication(failed)
    tracker = MutationTracker.deserialize(tracker.serialize(), store)
    plan = tracker.get_rollback_plan(1)
    assert not plan.paths and not plan.exclusions
    assert not tracker.get_session_file_summary()
    assert tracker.get_snapshot(path, 1) is None
    (row,) = tracker.get_turn_mutations(1).mutations
    assert row.proves_no_change
    retry = tracker.record(path, MutationOp.MODIFY, MutationSource.EDIT_FILE, "retry")
    assert retry is not None
    target.write_bytes(b"edited")
    tracker.record_after(retry, settled=True)
    tracker.rollback_turns({1})
    assert target.read_bytes() == b"peer"
