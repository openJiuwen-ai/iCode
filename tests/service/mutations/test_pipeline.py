# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for the mutation pipeline: snapshot reads, finalize_mutation_tracking, and the per-file lock."""

from __future__ import annotations

import asyncio
import shlex
from types import SimpleNamespace

import pytest

from chrys.service.mutations.pipeline import (
    MutationContext,
    _read_file_snapshot_with_status,
    _read_shell_snapshots,
    finalize_mutation_tracking,
    observe_file_writes,
    prepare_mutation_tracking,
)
from chrys.service.mutations.store import SnapshotStore
from chrys.service.mutations.tracker import MutationTracker
from chrys.service.mutations.types import (
    FileHashDiff,
    FileMutation,
    FileMutationTextSnapshot,
    MutationOp,
    MutationSource,
)
from chrys.service.tools.background import BACKGROUND_DIR_NAME

# ──────────────── _read_file_snapshot_with_status ─────────────────────────────────


def _make_mutation(
    path: str = "/tmp/f.py",
    op: MutationOp = MutationOp.MODIFY,
    before_hash: str | None = "aaa",
    after_hash: str | None = "bbb",
    source: MutationSource = MutationSource.SHELL,
) -> FileMutation:
    return FileMutation(
        path=path,
        operation=op,
        source=source,
        tool_call_id="call-1",
        timestamp=0.0,
        before_hash=before_hash,
        after_hash=after_hash,
    )


def _make_tracker(blobs: dict[str, bytes]) -> SimpleNamespace:
    """Return a minimal tracker-like object with a fake store."""
    store = SimpleNamespace(read_blob=blobs.get)
    return SimpleNamespace(store=store)


def test_read_file_snapshot_with_status_basic() -> None:
    tracker = _make_tracker({"aaa": b"before content", "bbb": b"after content"})
    mutation = _make_mutation()
    result = _read_file_snapshot_with_status(tracker, mutation)
    assert result == ("before content", "after content", False, False)


def test_read_file_snapshot_with_status_no_before_hash() -> None:
    tracker = _make_tracker({"bbb": b"after"})
    mutation = _make_mutation(before_hash=None)
    result = _read_file_snapshot_with_status(tracker, mutation)
    assert result == ("", "after", False, False)


def test_read_file_snapshot_with_status_no_after_hash() -> None:
    tracker = _make_tracker({"aaa": b"before"})
    mutation = _make_mutation(after_hash=None)
    result = _read_file_snapshot_with_status(tracker, mutation)
    assert result == ("before", "", False, False)


def test_read_file_snapshot_with_status_both_none() -> None:
    tracker = _make_tracker({})
    mutation = _make_mutation(before_hash=None, after_hash=None)
    result = _read_file_snapshot_with_status(tracker, mutation)
    assert result == ("", "", False, False)


def test_read_file_snapshot_with_status_blob_missing_returns_empty() -> None:
    tracker = _make_tracker({})  # no blobs at all
    mutation = _make_mutation(before_hash="missing", after_hash="also_missing")
    result = _read_file_snapshot_with_status(tracker, mutation)
    assert result == ("", "", True, True)


@pytest.mark.parametrize("sandboxed", [False, True])
@pytest.mark.parametrize("workflow", [False, True])
@pytest.mark.parametrize("retry", [False, True])
async def test_failed_exclusive_publication_does_not_claim_concurrent_file(
    tmp_path, monkeypatch, retry: bool, workflow: bool, sandboxed: bool
) -> None:
    from chrys.foundation import guard
    from chrys.foundation.models.mutation_scope import WorkflowRunScope
    from chrys.service.tools.approval_targets import ApprovedTargets, approved_targets, file_write_target
    from chrys.service.tools.builtins import filesystem

    target = tmp_path / "new.txt"
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    if workflow:
        tracker.start_workflow_run("run")
    else:
        tracker.start_turn(1)
    monkeypatch.setattr(guard, "current", lambda: SimpleNamespace(active=sandboxed))
    args = {"path": str(target)}
    ctx = await prepare_mutation_tracking(tracker, "write_file", args, "race", is_shell=False)
    assert ctx.capture_at_publication is sandboxed
    approved = ApprovedTargets(files=(file_write_target(str(target)),), existed=False)
    publish = filesystem.publish_file_no_replace

    def competing_create(source, destination):
        destination.write_bytes(b"concurrent")
        publish(source, destination)

    monkeypatch.setattr(filesystem, "publish_file_no_replace", competing_create)
    with (
        pytest.raises(FileExistsError),
        observe_file_writes(ctx, tracker, "write_file", "race"),
        approved_targets(approved),
    ):
        filesystem._atomic_write(str(target), "ours")

    result = await finalize_mutation_tracking(tracker, ctx, "race", tool_errored=True)
    assert result.file_bytes_changed is False
    if retry:
        edit = await prepare_mutation_tracking(tracker, "edit_file", args, "retry", is_shell=False)
        with observe_file_writes(edit, tracker, "edit_file", "retry"):
            filesystem._atomic_write(str(target), "edited")
        await finalize_mutation_tracking(tracker, edit, "retry")
        assert target.read_bytes() == b"edited"
    if workflow:
        plan = tracker.get_rollback_plan_for_periods({WorkflowRunScope("run")})
        restored = tracker.restore_files(plan)
    else:
        restored = tracker.rollback_turns({1})
    assert len(restored) == int(retry)
    assert target.read_bytes() == b"concurrent"


async def test_finalize_mutation_tracking_reports_file_operation(tmp_path) -> None:
    file_path = tmp_path / "empty.txt"
    file_path.write_text("", encoding="utf-8")
    tracker = MutationTracker(SnapshotStore(tmp_path))
    tracker.start_turn(1)
    mutation = tracker.record(str(file_path), MutationOp.MODIFY, MutationSource.EDIT_FILE, "call-1")
    assert mutation is not None

    file_path.write_text("new content", encoding="utf-8")
    result = await finalize_mutation_tracking(tracker, MutationContext(file_mutation=mutation), "call-1")

    assert result.file_snapshot == ("", "new content")
    assert result.file_operation == "modify"
    assert result.file_bytes_changed is True
    assert result.file_hashes == FileHashDiff(before=mutation.before_hash, after=mutation.after_hash)
    assert result.file_changed_at == mutation.t_end
    assert result.file_changed_at >= mutation.timestamp


@pytest.mark.parametrize("line_ending", ["\n", "\r\n"], ids=["lf", "crlf"])
async def test_finalize_unmodified_file_does_not_publish_a_change_time(tmp_path, line_ending: str) -> None:
    file_path = tmp_path / "unchanged.txt"
    content = f"before{line_ending}"
    file_path.write_bytes(content.encode("utf-8"))
    tracker = MutationTracker(SnapshotStore(tmp_path))
    tracker.start_turn(1)
    mutation = tracker.record(str(file_path), MutationOp.MODIFY, MutationSource.EDIT_FILE, "failed-edit")
    assert mutation is not None

    result = await finalize_mutation_tracking(
        tracker, MutationContext(file_mutation=mutation), "failed-edit", tool_errored=True
    )

    assert result.file_snapshot == (content, content)
    assert result.file_bytes_changed is False
    assert mutation.t_end is not None
    assert result.file_changed_at is None


# ──────────────── _read_shell_snapshots ───────────────────────────────


def test_read_shell_snapshots_single_mutation() -> None:
    tracker = _make_tracker({"aaa": b"old", "bbb": b"new"})
    mutations = [_make_mutation(path="/tmp/x.py")]
    result = _read_shell_snapshots(tracker, mutations)
    assert result == {
        "/tmp/x.py": FileMutationTextSnapshot(
            before_text="old",
            after_text="new",
            operation="modify",
            bytes_changed=True,
            source="shell",
            before_hash="aaa",
            after_hash="bbb",
            provenance="assumed",
        )
    }


def test_read_shell_snapshots_collapse_multi_mutations() -> None:
    """Multiple mutations to the same path should keep the first before_text."""
    tracker = _make_tracker({"h1": b"original", "h2": b"middle", "h3": b"final"})
    mutations = [
        _make_mutation(path="/tmp/x.py", before_hash="h1", after_hash="h2"),
        _make_mutation(path="/tmp/x.py", before_hash="h2", after_hash="h3"),
    ]
    result = _read_shell_snapshots(tracker, mutations)
    assert result["/tmp/x.py"] == FileMutationTextSnapshot(
        before_text="original",
        after_text="final",
        operation="modify",
        bytes_changed=True,
        source="shell",
        before_hash="h1",
        after_hash="h3",
        provenance="assumed",
    )


def test_read_shell_snapshots_preserves_first_op() -> None:
    """Collapsed mutations should keep the operation from the first mutation."""
    tracker = _make_tracker({"h1": b"", "h2": b"v1", "h3": b"v2"})
    mutations = [
        _make_mutation(path="/tmp/x.py", op=MutationOp.CREATE, before_hash="h1", after_hash="h2"),
        _make_mutation(path="/tmp/x.py", op=MutationOp.MODIFY, before_hash="h2", after_hash="h3"),
    ]
    result = _read_shell_snapshots(tracker, mutations)
    assert result["/tmp/x.py"].operation == "create"


def test_read_shell_snapshots_collapse_preserves_implicit_source() -> None:
    """A collapsed path should stay marked implicit if any mutation was implicit."""
    tracker = _make_tracker({"h1": b"original", "h2": b"middle", "h3": b"final"})
    mutations = [
        _make_mutation(path="/tmp/x.py", before_hash="h1", after_hash="h2", source=MutationSource.SHELL),
        _make_mutation(path="/tmp/x.py", before_hash="h2", after_hash="h3", source=MutationSource.IMPLICIT),
    ]
    result = _read_shell_snapshots(tracker, mutations)
    assert result["/tmp/x.py"].source == "implicit"


def test_read_shell_snapshots_multiple_paths() -> None:
    tracker = _make_tracker({"a1": b"A-old", "a2": b"A-new", "b1": b"B-old", "b2": b"B-new"})
    mutations = [
        _make_mutation(path="/tmp/a.py", before_hash="a1", after_hash="a2"),
        _make_mutation(path="/tmp/b.py", before_hash="b1", after_hash="b2"),
    ]
    result = _read_shell_snapshots(tracker, mutations)
    assert len(result) == 2
    assert result["/tmp/a.py"] == FileMutationTextSnapshot(
        before_text="A-old",
        after_text="A-new",
        operation="modify",
        bytes_changed=True,
        source="shell",
        before_hash="a1",
        after_hash="a2",
        provenance="assumed",
    )
    assert result["/tmp/b.py"] == FileMutationTextSnapshot(
        before_text="B-old",
        after_text="B-new",
        operation="modify",
        bytes_changed=True,
        source="shell",
        before_hash="b1",
        after_hash="b2",
        provenance="assumed",
    )


def test_read_shell_snapshots_empty_list() -> None:
    tracker = _make_tracker({})
    result = _read_shell_snapshots(tracker, [])
    assert result == {}


def test_shell_snapshots_keep_latest_change_time_and_legacy_timestamp() -> None:
    tracker = _make_tracker({"h1": b"original", "h2": b"middle", "h3": b"final"})
    first = _make_mutation(path="/tmp/x.py", before_hash="h1", after_hash="h2")
    first.timestamp = 10
    second = _make_mutation(path="/tmp/x.py", before_hash="h2", after_hash="h3")
    second.timestamp = 11
    second.t_end = 20

    assert _read_shell_snapshots(tracker, [first])[first.path].last_changed_at == 10
    snapshot = _read_shell_snapshots(tracker, [first, second])[first.path]
    assert snapshot.last_changed_at == 20
    assert (snapshot.before_text, snapshot.after_text) == ("original", "final")


def test_shell_noop_does_not_make_an_earlier_change_more_recent() -> None:
    tracker = _make_tracker({"before": b"before", "after": b"after"})
    changed = _make_mutation(before_hash="before", after_hash="after")
    changed.t_end = 20.0
    unchanged = _make_mutation(before_hash="after", after_hash="after")
    unchanged.t_end = 30.0

    snapshot = _read_shell_snapshots(tracker, [changed, unchanged])[changed.path]
    assert snapshot.last_changed_at == 20.0
    assert (snapshot.before_text, snapshot.after_text) == ("before", "after")
    assert _read_shell_snapshots(tracker, [unchanged])[unchanged.path].last_changed_at == 0.0


# ──────────────── File lock serialization ───────────────────────────────


async def test_file_lock_serializes_concurrent_edits(tmp_path) -> None:
    """Concurrent edit_file calls to the same file are serialized by file lock.

    Without the lock, asyncio.gather dispatches both record() calls before
    either record_after() runs, breaking the _last_known_hash chain so
    mutation 2 gets the wrong before_hash.  The lock ensures sequential
    execution: record+edit+record_after for edit 1 completes before edit 2
    starts.
    """

    f = tmp_path / "test.py"
    f.write_text("original", encoding="utf-8")

    tracker = MutationTracker(SnapshotStore(tmp_path))
    tracker.start_turn(1)

    async def simulate_edit(content: str, call_id: str) -> None:
        """Simulate an edit_file tool call under the file lock."""
        async with tracker.get_file_lock(str(f)):
            m = tracker.record(str(f), MutationOp.MODIFY, MutationSource.EDIT_FILE, call_id)
            # Simulate async tool execution with a yield point
            await asyncio.sleep(0)
            f.write_text(content, encoding="utf-8")
            tracker.record_after(m)

    # Concurrent edits must serialize through MutationTracker.get_file_lock.
    await asyncio.gather(
        simulate_edit("v2", "c1"),
        simulate_edit("v3", "c2"),
    )

    turn = tracker.current_turn
    assert len(turn.mutations) == 2
    m1, m2 = turn.mutations

    # Key assertion: the incremental before_hash chain is correct
    # m1.after == m2.before (not m1.before == m2.before which is the bug)
    assert m1.after_hash == m2.before_hash, "Lock should serialize mutations so m2.before_hash reflects m1's result"


def test_shell_and_calibration_mutations_keep_the_tool_operation(tmp_path) -> None:
    from chrys.service.mutations.pipeline import _record_shell_observations, _ShellObservation

    tracker = MutationTracker(SnapshotStore(tmp_path / "snapshots"))
    tracker.start_turn(1)
    paths = [tmp_path / "shell.txt", tmp_path / "calibrated.txt"]
    for path in paths:
        path.write_text("after\n", encoding="utf-8")
    operation_id = "a" * 32
    mutations = _record_shell_observations(
        tracker,
        [
            _ShellObservation(str(paths[0]), MutationOp.CREATE, None),
            _ShellObservation(str(paths[1]), MutationOp.CREATE, None, calibrated=True),
        ],
        "short-id",
        operation_id,
    )
    assert len(mutations) == 2
    assert {mutation.tool_operation_id for mutation in mutations} == {operation_id}
    assert {mutation.tool_call_id for mutation in mutations} == {"short-id"}
    assert all(mutation.to_dict()["tool_operation_id"] == operation_id for mutation in mutations)


async def test_shell_detected_mutations_keep_the_tool_operation_from_prepare_to_finalize(tmp_path) -> None:
    repo = tmp_path / "workspace"
    repo.mkdir()
    target = repo / "file.txt"
    target.write_bytes(b"before")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    operation_id = "b" * 32
    context = await prepare_mutation_tracking(
        tracker,
        "shell",
        {"command": "chmod +x .", "workdir": str(repo)},
        "shell",
        True,
        str(repo),
        tool_operation_id=operation_id,
    )
    target.write_bytes(b"changed")
    await finalize_mutation_tracking(tracker, context, "shell")
    turn = tracker.get_turn_mutations(1)
    assert turn is not None
    assert str(target) in {m.path for m in turn.mutations}
    assert {m.tool_operation_id for m in turn.mutations} == {operation_id}


@pytest.mark.parametrize("aliased_store", [False, True])
async def test_rollback_skips_session_tmp_through_directory_alias_but_restores_leaf_link(
    tmp_path, aliased_store
) -> None:
    from chrys.service.tools.builtins.filesystem import edit_file, write_file
    from tests.support.symlinks import symlink_or_skip

    root = tmp_path.resolve()
    session = root / "session"
    scratch = session / "tmp" / "main"
    scratch.mkdir(parents=True)
    if aliased_store:
        symlink_or_skip(root / "store", session, target_is_directory=True)
        session = root / "store"
    alias = root / "scratch"
    symlink_or_skip(alias, scratch, target_is_directory=True)
    target = scratch / "check.txt"
    leaf = root / "project.txt"
    tracker = MutationTracker(SnapshotStore(session))
    tracker.start_turn(1)

    async def apply(tool, call_id, args):
        ctx = await prepare_mutation_tracking(tracker, tool.name, args, call_id, is_shell=False)
        with observe_file_writes(ctx, tracker, tool.name, call_id):
            result = await asyncio.to_thread(tool.func, **args)
        assert not result.startswith("Error:"), result
        await finalize_mutation_tracking(tracker, ctx, call_id)

    path = str(alias / target.name)
    await apply(write_file, "create", {"path": path, "content": "before"})
    await apply(edit_file, "edit", {"path": path, "old_string": "before", "new_string": "after"})
    # A write to a final symlink replaces the project entry, not the scratch file.
    symlink_or_skip(leaf, target)
    await apply(write_file, "replace", {"path": str(leaf), "content": "project", "overwrite": True})
    assert not leaf.is_symlink() and leaf.read_bytes() == b"project"

    assert tracker.get_rollback_plan().paths == {str(leaf)}
    tracker.rollback_turns({1})
    assert leaf.is_symlink() and leaf.samefile(target)
    assert target.read_bytes() == b"after"


async def test_background_task_files_are_never_tracked(tmp_path) -> None:
    session = tmp_path / "session"
    tracker = MutationTracker(SnapshotStore(session))
    tracker.start_turn(1)
    stop_file = session / BACKGROUND_DIR_NAME / "bg-abcdef.stop"
    stop_file.parent.mkdir(parents=True)
    other = tmp_path / "bg-abcdef.stop"

    for index, path in enumerate((stop_file, other)):
        command = {"command": f"touch {shlex.quote(str(path))}"}
        context = await prepare_mutation_tracking(tracker, "shell", command, f"shell-{index}", True, str(tmp_path))
        path.touch()
        await finalize_mutation_tracking(tracker, context, f"shell-{index}")
    log = {"path": str(stop_file.with_suffix(".log")), "content": "x"}
    assert (
        await prepare_mutation_tracking(tracker, "write_file", log, "log", False, str(tmp_path))
    ).file_mutation is None

    turn = tracker.get_turn_mutations(1)
    assert turn is not None
    assert [mutation.path for mutation in turn.mutations] == [str(other)]


@pytest.mark.parametrize("previous_shell", [True, False])
@pytest.mark.parametrize("content", [b"editor draft", b"\x89PNG\r\n\x1a\n" + bytes(500)])
async def test_failure_before_publication_does_not_adopt_concurrent_editor_write(
    tmp_path, previous_shell: bool, content: bytes
) -> None:
    root = tmp_path.resolve() / "work"
    root.mkdir()
    path = root / "f"
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    if previous_shell:
        ctx = await prepare_mutation_tracking(
            tracker, "shell", {"command": "printf created >f"}, "first", True, str(root)
        )
        path.write_bytes(b"created")
        await finalize_mutation_tracking(tracker, ctx, "first")
    tool = "edit_file" if previous_shell else "write_file"
    ctx = await prepare_mutation_tracking(tracker, tool, {"path": "f"}, "failed", False, str(root))
    path.write_bytes(content)
    result = await finalize_mutation_tracking(tracker, ctx, "failed", tool_errored=True)
    tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    tracker.rollback_turns({1})
    assert path.read_bytes() == content
    assert result.file_bytes_changed is False
