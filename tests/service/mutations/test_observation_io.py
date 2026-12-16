# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Unreadable filesystem evidence must not become destructive mutation endpoints."""

from __future__ import annotations

import errno
import ntpath
import os
import subprocess
from collections.abc import Callable
from pathlib import Path
from unittest.mock import create_autospec

import pytest

from chrys.foundation.models.workspace import Workspace
from chrys.foundation.platform import get_platform
from chrys.service.mutations import pipeline
from chrys.service.mutations.git_state import canonical_path
from chrys.service.mutations.pipeline import finalize_mutation_tracking, prepare_mutation_tracking
from chrys.service.mutations.scanner import WorkspaceScanner
from chrys.service.mutations.store import SnapshotPolicy, SnapshotStore
from chrys.service.mutations.tracker import MutationTracker
from chrys.service.mutations.types import MutationOp, MutationSource, RollbackExclusionReason, SnapshotSkipReason
from chrys.service.mutations.workspace_changes import (
    BaselineMode,
    DegradedReason,
    WorkspaceChangeTracker,
    _operation_from_summary,
)
from tests.support.symlinks import symlink_or_skip


def _block_lstat(monkeypatch: pytest.MonkeyPatch, target: Path, error_number: int) -> list[str]:
    original = os.lstat
    target_key = os.path.normcase(str(target))
    blocked: list[str] = []

    def lstat(path, *, dir_fd=None):
        observed = os.fsdecode(path)
        if os.path.normcase(observed) == target_key:
            blocked.append(observed)
            raise OSError(error_number, "injected stat failure", str(target))
        return original(path, dir_fd=dir_fd)

    monkeypatch.setattr(os, "lstat", create_autospec(original, side_effect=lstat))
    return blocked


def _block_read(monkeypatch: pytest.MonkeyPatch, target: Path) -> None:
    original = Path.read_bytes

    def read(path: Path) -> bytes:
        if path == target:
            raise PermissionError(errno.EACCES, "injected read failure", str(target))
        return original(path)

    monkeypatch.setattr(Path, "read_bytes", create_autospec(original, side_effect=read))


def _block_scandir(monkeypatch: pytest.MonkeyPatch, target: Path) -> None:
    original = os.scandir
    target_key = os.path.normcase(str(target))

    def scandir(path="."):
        if os.path.normcase(os.fsdecode(path)) == target_key:
            raise PermissionError(errno.EACCES, "injected directory failure", str(target))
        return original(path)

    monkeypatch.setattr(os, "scandir", create_autospec(original, side_effect=scandir))


@pytest.mark.parametrize("operation", ["lstat", "scandir"])
def test_fault_injection_matches_windows_case_and_separators(monkeypatch: pytest.MonkeyPatch, operation: str) -> None:
    target = Path(r"C:\Users\RunnerAdmin\Temp\WorkspaceCase\README.md")
    observed = r"c:/users/runneradmin/temp/workspacecase/README.md"
    # Exercise Windows spelling changes on every host without accessing a Windows drive.
    with monkeypatch.context() as patch:
        patch.setattr(os.path, "normcase", create_autospec(os.path.normcase, side_effect=ntpath.normcase))
        if operation == "lstat":
            _block_lstat(patch, target, errno.EIO)
            with pytest.raises(OSError, match="injected stat failure"):
                os.lstat(observed)
        else:
            _block_scandir(patch, target)
            with pytest.raises(PermissionError, match="injected directory failure"):
                os.scandir(observed)


@pytest.mark.parametrize("failure", ["read", "stat"])
def test_unreadable_before_survives_serialization_and_is_excluded_from_rollback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, failure: str
) -> None:
    target = tmp_path / "existing.txt"
    target.write_bytes(b"user content")
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    with monkeypatch.context() as patch:
        if failure == "read":
            _block_read(patch, target)
        else:
            _block_lstat(patch, target, errno.EACCES)
        mutation = tracker.record(str(target), MutationOp.MODIFY, MutationSource.EDIT_FILE, "edit")
    assert mutation is not None
    target.write_bytes(b"agent content")
    tracker.record_after(mutation)
    tracker = MutationTracker.deserialize(tracker.serialize(), store)
    summary = tracker.get_turn_file_summary(1)[str(target)]
    assert summary.before_skip is SnapshotSkipReason.UNREADABLE
    assert summary.content_unavailable
    assert _operation_from_summary(summary) is MutationOp.MODIFY
    turn = tracker.get_turn_mutations(1)
    assert turn is not None and turn.detection_truncated
    plan = tracker.get_rollback_plan()
    assert plan.entries == []
    assert plan.exclusions == [(str(target), RollbackExclusionReason.UNRESTORABLE)]
    tracker.rollback_turns({1})
    assert target.read_bytes() == b"agent content"


def test_unreadable_after_is_not_a_deletion(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    target = tmp_path / "existing.txt"
    target.write_bytes(b"user content")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    mutation = tracker.record(str(target), MutationOp.MODIFY, MutationSource.EDIT_FILE, "edit")
    assert mutation is not None
    target.write_bytes(b"agent content")
    with monkeypatch.context() as patch:
        _block_read(patch, target)
        tracker.record_after(mutation)
    summary = tracker.get_turn_file_summary(1)[str(target)]
    assert summary.after_skip is SnapshotSkipReason.UNREADABLE
    assert _operation_from_summary(summary) is MutationOp.MODIFY
    # The known before snapshot remains a valid rollback target.
    tracker.rollback_turns({1})
    assert target.read_bytes() == b"user content"


@pytest.mark.parametrize("error_number", [errno.ENOENT, errno.ENOTDIR, errno.EACCES, errno.EIO])
def test_snapshot_stat_distinguishes_missing_from_unreadable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, error_number: int
) -> None:
    target = tmp_path / "file.txt"
    target.write_bytes(b"content")
    _block_lstat(monkeypatch, target, error_number)
    store = SnapshotStore(tmp_path / "session")
    snapshot = store.save(str(target), 1)
    blob = store.save_blob(str(target))
    absent = error_number in (errno.ENOENT, errno.ENOTDIR)
    assert snapshot.existed is not absent
    assert snapshot.restorable is absent
    assert snapshot.skip_reason is (None if absent else SnapshotSkipReason.UNREADABLE)
    assert blob.skip_reason is snapshot.skip_reason


@pytest.mark.skipif(get_platform().is_windows, reason="symlinks require privileges on Windows")
def test_unreadable_link_is_not_a_nonexistent_snapshot(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    target = tmp_path / "link"
    target.symlink_to("missing-target")
    original = os.readlink

    def readlink(path, *, dir_fd=None):
        if os.fsdecode(path) == str(target):
            raise OSError(errno.EIO, "injected readlink failure")
        return original(path, dir_fd=dir_fd)

    monkeypatch.setattr(os, "readlink", create_autospec(original, side_effect=readlink))
    store = SnapshotStore(tmp_path / "session")
    snapshot = store.save(str(target), 1)
    assert snapshot.existed and not snapshot.restorable
    assert snapshot.skip_reason is SnapshotSkipReason.UNREADABLE
    assert store.save_blob(str(target)).skip_reason is SnapshotSkipReason.UNREADABLE


@pytest.mark.parametrize("targeted", [False, True])
@pytest.mark.parametrize("failure", ["file_stat", "directory_stat", "directory_listing"])
def test_scans_reject_unreadable_coverage(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, targeted: bool, failure: str
) -> None:
    root = tmp_path / "tree"
    root.mkdir()
    target = root / "file.txt"
    target.write_bytes(b"content")
    if failure == "directory_listing":
        _block_scandir(monkeypatch, root)
    elif failure == "directory_stat":
        if not targeted:
            pytest.skip("Full walks discover directory errors through scandir")
        _block_lstat(monkeypatch, root, errno.EACCES)
    else:
        _block_lstat(monkeypatch, target, errno.EIO)
    scanner = WorkspaceScanner(str(root))
    with pytest.raises(OSError):
        if targeted:
            scanner.scan_paths([str(root)])
        else:
            scanner.scan()


@pytest.mark.parametrize("phase", ["before", "after"])
@pytest.mark.parametrize("failure", ["file_stat", "directory_listing"])
async def test_incomplete_shell_scans_cannot_override_healthy_git_or_delete_existing_files(
    tmp_path: Path,
    git_repo_factory: Callable[[Path], Path],
    monkeypatch: pytest.MonkeyPatch,
    phase: str,
    failure: str,
) -> None:
    repo = git_repo_factory(tmp_path / "repo")
    target = repo / "README.md"
    content = target.read_bytes()
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    with monkeypatch.context() as patch:
        if phase == "before":
            if failure == "file_stat":
                _block_lstat(patch, target, errno.EACCES)
            else:
                _block_scandir(patch, repo)
        context = await prepare_mutation_tracking(
            tracker, "shell", {"command": "chmod +x .", "workdir": str(repo)}, "noop", True, str(repo)
        )
    with monkeypatch.context() as patch:
        if phase == "after":
            if failure == "file_stat":
                _block_lstat(patch, target, errno.EACCES)
            else:
                _block_scandir(patch, repo)
        await finalize_mutation_tracking(tracker, context, "noop")
    turn = tracker.get_turn_mutations(1)
    assert turn is not None and turn.detection_truncated
    assert tracker.get_turn_file_summary(1) == {}
    tracker.rollback_turns({1})
    assert target.read_bytes() == content


@pytest.mark.parametrize("phase", ["before", "after"])
async def test_git_stat_failure_does_not_turn_existing_dirty_file_into_delete(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], monkeypatch: pytest.MonkeyPatch, phase: str
) -> None:
    repo = git_repo_factory(tmp_path / "repo")
    target = repo / "README.md"
    target.write_bytes(b"preexisting dirty content")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    with monkeypatch.context() as patch:
        if phase == "before":
            _block_lstat(patch, target, errno.EIO)
        context = await prepare_mutation_tracking(
            tracker, "shell", {"command": "opaque-launcher", "workdir": str(repo)}, "noop", True, str(repo)
        )
    with monkeypatch.context() as patch:
        if phase == "after":
            _block_lstat(patch, target, errno.EIO)
        await finalize_mutation_tracking(tracker, context, "noop")
    turn = tracker.get_turn_mutations(1)
    assert turn is not None and turn.detection_truncated
    assert turn.mutations == []
    tracker.rollback_turns({1})
    assert target.read_bytes() == b"preexisting dirty content"


@pytest.mark.parametrize("git_mode", [False, True])
def test_unreadable_workspace_capture_is_degraded_instead_of_recording_absence(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], monkeypatch: pytest.MonkeyPatch, git_mode: bool
) -> None:
    root = tmp_path / "WorkspaceCase"
    if git_mode:
        root = git_repo_factory(root)
    else:
        root.mkdir()
    target = root / "README.md"
    target.write_bytes(b"dirty content")
    tracker = WorkspaceChangeTracker()
    tracker.apply_retarget(tracker.resolve_retarget(Workspace.from_cwd(str(root))))
    root_key = canonical_path(str(root))
    healthy = tracker.capture_baseline(1)
    assert healthy.roots[root_key].mode is (BaselineMode.GIT if git_mode else BaselineMode.SCAN)
    with monkeypatch.context() as patch:
        blocked = _block_lstat(patch, target, errno.EIO)
        baseline = tracker.capture_baseline(2)
    assert blocked, "The lstat failure must reach the canonical workspace path"
    assert not baseline.roots
    assert set(baseline.degraded) == {root_key}
    assert baseline.degraded[root_key].reason is DegradedReason.CAPTURE_FAILED
    recovered = tracker.capture_baseline(3)
    assert not recovered.degraded
    assert recovered.roots[root_key].files == healthy.roots[root_key].files


@pytest.mark.parametrize("calibrated", [False, True])
@pytest.mark.parametrize("after", ["unchanged", "modified", "missing", "unreadable"])
def test_delete_candidates_always_observe_the_after_endpoint(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, calibrated: bool, after: str
) -> None:
    target = tmp_path / "file.txt"
    before = b"before"
    target.write_bytes(before)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    tracker.pre_snapshot([str(target)])
    if after == "modified":
        target.write_bytes(b"after")
    elif after == "missing":
        target.unlink()
    if after == "unreadable":
        _block_read(monkeypatch, target)
    if calibrated:
        row = tracker.record_calibrated(str(target), MutationOp.DELETE, before)
    else:
        row = tracker.record(str(target), MutationOp.DELETE, MutationSource.SHELL, "shell")
    assert row is not None
    assert row.operation is (MutationOp.DELETE if after == "missing" else MutationOp.MODIFY)
    summary = tracker.get_turn_file_summary(1)[str(target)]
    assert summary.is_net_zero is (after == "unchanged")
    assert summary.after_exists is (after != "missing")
    assert summary.content_unavailable is (after == "unreadable")


@pytest.mark.parametrize("match_index", [0, 2])
def test_filtered_scan_stops_when_both_budgets_are_exhausted(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, match_index: int
) -> None:
    # One file per directory fixes the visit order independently of scandir ordering.
    cutoff = 2_000_000_000_000_000_000
    directory = tmp_path
    paths = []
    for index in range(3):
        path = directory / "file"
        path.touch()
        stamp = cutoff if index == match_index else cutoff // 2
        os.utime(path, ns=(stamp, stamp))
        paths.append(str(path))
        directory /= "nested"
        directory.mkdir()

    _block_scandir(monkeypatch, directory)
    scanner = WorkspaceScanner(str(tmp_path), max_files=1)
    assert set(scanner.scan(since_ns=cutoff)) == {paths[match_index]}


@pytest.mark.parametrize("depth", [0, 1, 2])
def test_targeted_walk_stops_before_unreadable_directory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, depth: int
) -> None:
    directory = tmp_path / "directory"
    directory.mkdir()
    direct = tmp_path / "direct"
    direct.write_bytes(b"explicit")
    expected = {str(direct)}
    boundary = directory
    for _ in range(depth):
        child = boundary / "child"
        child.write_bytes(b"child")
        expected.add(str(child))
        boundary = boundary / "nested"
        boundary.mkdir()

    _block_scandir(monkeypatch, boundary)
    scanner = WorkspaceScanner(str(tmp_path))
    assert set(scanner.scan_paths(["directory", "direct"], shallow_depth=depth)) == expected
    with pytest.raises(PermissionError, match="injected directory failure"):
        scanner.scan_paths(["directory"], shallow_depth=depth + 1)


@pytest.mark.parametrize("unreadable_child", [False, True])
async def test_directory_scan_snapshots_child_before_actual_edit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, unreadable_child: bool
) -> None:
    repo = tmp_path / "workspace"
    repo.mkdir()
    target = repo / "file.txt"
    target.write_bytes(b"before")
    if unreadable_child:
        nested = repo / "nested"
        nested.mkdir()
        _block_scandir(monkeypatch, nested)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    context = await prepare_mutation_tracking(
        tracker, "shell", {"command": "chmod +x .", "workdir": str(repo)}, "shell", True, str(repo)
    )
    target.write_bytes(b"changed inside directory")
    await finalize_mutation_tracking(tracker, context, "shell")
    summary = tracker.get_turn_file_summary(1)[str(target)]
    assert summary.before == SnapshotStore.content_hash(b"before")
    assert summary.after == SnapshotStore.content_hash(b"changed inside directory")
    turn = tracker.get_turn_mutations(1)
    assert turn is not None and not turn.detection_truncated
    tracker.rollback_turns({1})
    assert target.read_bytes() == b"before"


def _commit_tree(repo: Path) -> None:
    for args in (["add", "."], ["commit", "-m", "initial files"]):
        subprocess.run(["git", *args], cwd=repo, check=True, stdin=subprocess.DEVNULL, capture_output=True)


@pytest.mark.parametrize("use_git", [False, True])
@pytest.mark.parametrize("blocked", ["before", "after", "root"])
async def test_replaced_shell_directory_does_not_own_new_link_children(
    tmp_path: Path,
    git_repo_factory: Callable[[Path], Path],
    monkeypatch: pytest.MonkeyPatch,
    use_git: bool,
    blocked: str,
) -> None:
    repo = git_repo_factory(tmp_path / "repo") if use_git else tmp_path / "repo"
    current = repo / "current"
    previous = repo / "previous"
    release = repo / "releases" / "v2"
    (current / "cache").mkdir(parents=True)
    (release / "nested").mkdir(parents=True)
    (current / "original").write_bytes(b"only copy")
    existing = release / "existing.txt"
    existing.write_bytes(b"untouched")
    independent = repo / "independent.txt"
    independent.write_bytes(b"before")
    if use_git:
        _commit_tree(repo)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    with monkeypatch.context() as patch:
        _block_scandir(patch, {"before": current / "cache", "after": current / "nested", "root": current}[blocked])
        command = "mv current previous && ln -s releases/v2 current && echo edited > independent.txt"
        context = await prepare_mutation_tracking(tracker, "shell", {"command": command}, "move", True, str(repo))
        current.rename(previous)
        symlink_or_skip(current, Path("releases/v2"), target_is_directory=True)
        if blocked != "root":
            independent.write_bytes(b"edited\n")
        await finalize_mutation_tracking(tracker, context, "move")
    assert str(existing) not in tracker.get_turn_file_summary(1)
    assert tracker.current_turn is not None and tracker.current_turn.detection_truncated
    tracker.rollback_turns({1})
    assert existing.read_bytes() == b"untouched"
    assert independent.read_bytes() == b"before"
    assert not (release / "original").exists()
    assert (previous / "original").read_bytes() == b"only copy"


@pytest.mark.parametrize("use_git", [False, True])
@pytest.mark.parametrize("link_kind", ["file", "directory", "dangling"])
async def test_shell_directory_swap_restores_link_entry(
    tmp_path: Path,
    git_repo_factory: Callable[[Path], Path],
    monkeypatch: pytest.MonkeyPatch,
    use_git: bool,
    link_kind: str,
) -> None:
    repo = git_repo_factory(tmp_path / "repo") if use_git else tmp_path / "repo"
    current = repo / "current"
    incoming = repo / "incoming"
    (current / "cache").mkdir(parents=True)
    incoming.mkdir()
    original = repo / "original"
    if link_kind == "directory":
        original.mkdir()
        (original / "keep").write_bytes(b"untouched")
    elif link_kind == "file":
        original.write_bytes(b"untouched")
    link = current / "config"
    symlink_or_skip(link, Path("../original"), target_is_directory=link_kind == "directory")
    target = os.readlink(link)
    (incoming / "config").write_bytes(b"replacement")
    if use_git:
        _commit_tree(repo)
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    with monkeypatch.context() as patch:
        _block_scandir(patch, current / "cache")
        context = await prepare_mutation_tracking(
            tracker, "shell", {"command": "mv current previous && mv incoming current"}, "swap", True, str(repo)
        )
        current.rename(repo / "previous")
        incoming.rename(current)
        await finalize_mutation_tracking(tracker, context, "swap")
    tracker = MutationTracker.deserialize(tracker.serialize(), store)
    tracker.rollback_turns({1})
    assert link.is_symlink() and os.readlink(link) == target
    assert (incoming / "config").read_bytes() == b"replacement"
    if link_kind == "directory":
        assert (original / "keep").read_bytes() == b"untouched"
    elif link_kind == "file":
        assert original.read_bytes() == b"untouched"


@pytest.mark.parametrize("use_git", [False, True])
@pytest.mark.parametrize("earlier_edit", [False, True])
async def test_move_over_existing_file_with_redirected_source(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], use_git: bool, earlier_edit: bool
) -> None:
    repo = git_repo_factory(tmp_path / "repo") if use_git else tmp_path / "repo"
    current = repo / "current"
    current.mkdir(parents=True)
    (repo / "release").mkdir()
    source = current / "config"
    source.write_bytes(b"only copy")
    saved = repo / "saved"
    saved.write_bytes(b"old destination")
    note = repo / "note"
    note.write_bytes(b"before")
    if use_git:
        _commit_tree(repo)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    if earlier_edit:
        command = "echo touched > saved"
        context = await prepare_mutation_tracking(tracker, "shell", {"command": command}, "edit", True, str(repo))
        saved.write_bytes(b"touched\n")
        await finalize_mutation_tracking(tracker, context, "edit")
    command = "mv current/config saved && mv current previous && ln -s release current && echo edited > note"
    context = await prepare_mutation_tracking(tracker, "shell", {"command": command}, "mv", True, str(repo))
    source.replace(saved)
    current.rename(repo / "previous")
    symlink_or_skip(current, Path("release"), target_is_directory=True)
    note.write_bytes(b"edited\n")
    await finalize_mutation_tracking(tracker, context, "mv")
    assert tracker.current_turn is not None and tracker.current_turn.detection_truncated
    tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    if earlier_edit:
        assert dict(tracker.get_rollback_plan().exclusions)[str(saved)] is RollbackExclusionReason.MOVE_POISONED
    tracker.rollback_turns({1})
    assert saved.read_bytes() == b"only copy"
    assert note.read_bytes() == b"before"
    assert not (repo / "release" / "config").exists()


@pytest.mark.parametrize("use_git", [False, True])
@pytest.mark.parametrize("layout", ["replaced", "existing", "multiple"])
async def test_earlier_child_snapshot_cannot_overwrite_moved_directory(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], use_git: bool, layout: str
) -> None:
    existing_dir = layout != "replaced"
    repo = git_repo_factory(tmp_path / "repo") if use_git else tmp_path / "repo"
    current, dest = repo / "current", repo / "dest"
    current.mkdir(parents=True)
    dest.mkdir()
    (repo / "release").mkdir()
    (current / "config").write_bytes(b"only copy")
    if layout == "multiple":
        (current / "second").write_bytes(b"second")
    saved = dest / "config"
    saved.write_bytes(b"old")
    sibling = dest / "note" if existing_dir else repo / "dest-other"
    sibling.write_bytes(b"before")
    if use_git:
        _commit_tree(repo)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    first = (
        "echo touched > dest/config && echo edited > dest/note"
        if existing_dir
        else "rm -rf dest && echo edited > dest-other"
    )
    context = await prepare_mutation_tracking(tracker, "shell", {"command": first}, "edit", True, str(repo))
    sibling.write_bytes(b"edited")
    if existing_dir:
        saved.write_bytes(b"touched")
    else:
        saved.unlink()
        dest.rmdir()
    await finalize_mutation_tracking(tracker, context, "edit")
    sources = "current/config current/second" if layout == "multiple" else "current/config"
    move = f"mv {sources} dest && mv current previous" if existing_dir else "mv current dest"
    command = move + " && ln -s release current"
    context = await prepare_mutation_tracking(tracker, "shell", {"command": command}, "mv", True, str(repo))
    if existing_dir:
        (current / "config").replace(saved)
        if layout == "multiple":
            (current / "second").rename(dest / "second")
        current.rename(repo / "previous")
    else:
        current.rename(dest)
    symlink_or_skip(current, Path("release"), target_is_directory=True)
    await finalize_mutation_tracking(tracker, context, "mv")
    tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    tracker.rollback_turns({1})
    assert saved.read_bytes() == b"only copy"
    assert sibling.read_bytes() == b"before"
    if layout == "multiple":
        assert (dest / "second").read_bytes() == b"second"


@pytest.mark.parametrize("use_git", [False, True])
async def test_move_into_existing_empty_child_directory(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], use_git: bool
) -> None:
    repo = git_repo_factory(tmp_path / "repo") if use_git else tmp_path / "repo"
    current, dest = repo / "current", repo / "dest"
    source, saved = current / "sub" / "config", dest / "sub" / "config"
    source.parent.mkdir(parents=True)
    saved.parent.mkdir(parents=True)
    (repo / "release").mkdir()
    source.write_bytes(b"only copy")
    saved.write_bytes(b"old")
    if use_git:
        _commit_tree(repo)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    context = await prepare_mutation_tracking(
        tracker, "shell", {"command": "rm dest/sub/config"}, "rm", True, str(repo)
    )
    saved.unlink()
    await finalize_mutation_tracking(tracker, context, "rm")
    command = "mv current/sub dest && mv current previous && ln -s release current"
    context = await prepare_mutation_tracking(tracker, "shell", {"command": command}, "mv", True, str(repo))
    saved.parent.rmdir()
    source.parent.rename(saved.parent)
    current.rename(repo / "previous")
    symlink_or_skip(current, Path("release"), target_is_directory=True)
    await finalize_mutation_tracking(tracker, context, "mv")
    tracker.rollback_turns({1})
    assert saved.read_bytes() == b"only copy"


@pytest.mark.parametrize("use_git", [False, True])
@pytest.mark.parametrize("existing", [False, True])
@pytest.mark.parametrize("blocked_by", ["redirect", "policy"])
async def test_recreated_move_source_unrestorable(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], use_git: bool, existing: bool, blocked_by: str
) -> None:
    repo = git_repo_factory(tmp_path / "repo") if use_git else tmp_path / "repo"
    current = repo / "current"
    current.mkdir(parents=True)
    (repo / "release").mkdir()
    source = current / "config"
    payload = b"only copy" * 16
    source.write_bytes(payload)
    saved = repo / "saved"
    if existing:
        saved.write_bytes(b"old destination")
    note = repo / "note"
    note.write_bytes(b"before")
    if use_git:
        _commit_tree(repo)
    store = SnapshotStore(
        tmp_path / "session", policy=SnapshotPolicy(max_file_bytes=64 if blocked_by == "policy" else 256)
    )
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    command = "mv current/config saved && echo new > current/config && echo edited > note"
    context = await prepare_mutation_tracking(tracker, "shell", {"command": command}, "mv", True, str(repo))
    source.replace(saved)
    source.write_bytes(b"new\n")
    note.write_bytes(b"edited\n")
    await finalize_mutation_tracking(tracker, context, "mv")
    if blocked_by == "redirect":
        assert str(saved) in dict(tracker.get_rollback_plan().entries)
        command = "mv current previous && ln -s release current"
        context = await prepare_mutation_tracking(tracker, "shell", {"command": command}, "swap", True, str(repo))
        current.rename(repo / "previous")
        symlink_or_skip(current, Path("release"), target_is_directory=True)
        await finalize_mutation_tracking(tracker, context, "swap")
    tracker = MutationTracker.deserialize(tracker.serialize(), store)
    plan = tracker.get_rollback_plan()
    assert dict(plan.exclusions)[str(saved)] is RollbackExclusionReason.MOVE_POISONED
    tracker.rollback_turns({1}, plan=plan)
    assert saved.read_bytes() == payload
    assert note.read_bytes() == b"before"
    assert not (repo / "release" / "config").exists()


@pytest.mark.parametrize("use_git", [False, True])
@pytest.mark.parametrize("preview", ["fresh", "stale", "destination_only", "unrelated_only"])
async def test_moved_link_survives_directory_at_original_path(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], use_git: bool, preview: str
) -> None:
    repo = git_repo_factory(tmp_path / "repo") if use_git else tmp_path / "repo"
    (repo / "release").mkdir(parents=True)
    current, saved = repo / "current", repo / "saved"
    symlink_or_skip(current, Path("release"), target_is_directory=True)
    target = os.readlink(current)
    note = repo / "note"
    note.write_bytes(b"before")
    if use_git:
        _commit_tree(repo)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    stale = preview != "fresh"
    command = "mv current saved" if stale else "mv current saved && mkdir current"
    context = await prepare_mutation_tracking(tracker, "shell", {"command": command}, "mv", True, str(repo))
    current.rename(saved)
    if not stale:
        current.mkdir()
    await finalize_mutation_tracking(tracker, context, "mv")
    if preview == "unrelated_only":
        command = "echo edited > note"
        context = await prepare_mutation_tracking(tracker, "shell", {"command": command}, "edit", True, str(repo))
        note.write_bytes(b"edited")
        await finalize_mutation_tracking(tracker, context, "edit")
    plan = tracker.get_rollback_plan()
    if stale:
        assert str(saved) in dict(plan.entries)
        current.mkdir()
    else:
        assert dict(plan.exclusions)[str(current)] is RollbackExclusionReason.UNRESTORABLE
        assert dict(plan.exclusions)[str(saved)] is RollbackExclusionReason.MOVE_POISONED
    (current / "keep").write_bytes(b"unrelated")
    selected = {"destination_only": {str(saved)}, "unrelated_only": {str(note)}}.get(preview)
    tracker.rollback_turns({1}, only_paths=selected, plan=plan)
    assert note.read_bytes() == b"before"
    assert saved.is_symlink() and os.readlink(saved) == target
    assert (current / "keep").read_bytes() == b"unrelated"


@pytest.mark.parametrize("case", ["single", "stale", "chained"])
async def test_redirected_move_source_preserves_copy(tmp_path: Path, case: str) -> None:
    repo = tmp_path / "repo"
    current = repo / "current"
    current.mkdir(parents=True)
    (repo / "release").mkdir()
    source = current / "a"
    source.write_bytes(b"only copy")
    destination = repo / "copy"
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    context = await prepare_mutation_tracking(tracker, "shell", {"command": "mv current/a copy"}, "mv", True, str(repo))
    source.rename(destination)
    await finalize_mutation_tracking(tracker, context, "mv")
    if case == "chained":
        context = await prepare_mutation_tracking(tracker, "shell", {"command": "mv copy next"}, "mv2", True, str(repo))
        destination = destination.rename(repo / "next")
        await finalize_mutation_tracking(tracker, context, "mv2")
    plan = tracker.get_rollback_plan()
    assert str(destination) in dict(plan.entries)
    current.rename(repo / "saved")
    symlink_or_skip(current, Path("release"), target_is_directory=True)
    if case != "stale":
        plan = tracker.get_rollback_plan()
        assert dict(plan.exclusions)[str(destination)] is RollbackExclusionReason.MOVE_POISONED
    tracker.rollback_turns({1}, plan=plan)
    assert destination.read_bytes() == b"only copy"
    assert not (repo / "release" / "a").exists()


@pytest.mark.parametrize("use_git", [False, True])
async def test_multi_file_write_with_skipped_before_image(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], use_git: bool
) -> None:
    repo = git_repo_factory(tmp_path / "repo") if use_git else tmp_path / "repo"
    repo.mkdir(exist_ok=True)
    big, note = repo / "big", repo / "note"
    big.write_bytes(b"x" * 128)
    note.write_bytes(b"before")
    if use_git:
        _commit_tree(repo)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session", policy=SnapshotPolicy(max_file_bytes=64)))
    tracker.start_turn(1)
    command = "echo small > big && echo edited > note"
    context = await prepare_mutation_tracking(tracker, "shell", {"command": command}, "write", True, str(repo))
    big.write_bytes(b"small")
    note.write_bytes(b"edited")
    await finalize_mutation_tracking(tracker, context, "write")
    tracker.rollback_turns({1})
    assert big.read_bytes() == b"small"
    assert note.read_bytes() == b"before"


@pytest.mark.parametrize("overwrite", [False, True])
@pytest.mark.parametrize("explicit", [False, True])
async def test_git_only_move_cannot_restore_through_replaced_directory(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], explicit: bool, overwrite: bool
) -> None:
    repo = git_repo_factory(tmp_path / "repo")
    current = repo / "current"
    current.mkdir()
    (current / "a").write_bytes(b"only copy")
    (repo / "release").mkdir()
    note = repo / "note"
    note.write_bytes(b"before")
    saved = repo / "saved"
    if overwrite:
        saved.write_bytes(b"prior destination")
    _commit_tree(repo)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    if overwrite:
        context = await prepare_mutation_tracking(
            tracker, "shell", {"command": "echo touched > saved"}, "edit", True, str(repo)
        )
        saved.write_bytes(b"touched")
        await finalize_mutation_tracking(tracker, context, "edit")
    command = "switch-release && echo edited > note" if explicit else "switch-release"
    context = await prepare_mutation_tracking(tracker, "shell", {"command": command}, "mv", True, str(repo))
    if overwrite:
        (current / "a").replace(saved)
    current.rename(repo / "previous")
    symlink_or_skip(current, Path("release"), target_is_directory=True)
    if explicit:
        note.write_bytes(b"edited\n")
    await finalize_mutation_tracking(tracker, context, "mv")
    assert tracker.current_turn is not None and tracker.current_turn.detection_truncated
    expected = {str(note)} if explicit else set()
    if overwrite:
        expected.add(str(saved))
    assert set(tracker.get_turn_file_summary(1)) == expected
    tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    tracker.rollback_turns({1})
    assert note.read_bytes() == b"before"
    survivor = saved if overwrite else repo / "previous" / "a"
    assert survivor.read_bytes() == b"only copy"
    assert not (repo / "release" / "a").exists()


@pytest.mark.parametrize("budget", ["files", "bytes"])
async def test_over_budget_directory_move_keeps_unbacked_children(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, budget: str
) -> None:
    repo = tmp_path / "repo"
    source = repo / "current"
    source.mkdir(parents=True)
    (source / "a").write_bytes(b"only copy")
    (source / "b").write_bytes(b"another")
    monkeypatch.setattr(
        pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_FILES" if budget == "files" else "_MAX_SHELL_CHILD_SNAPSHOT_BYTES", 1
    )
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    context = await prepare_mutation_tracking(
        tracker, "shell", {"command": "mv current previous"}, "mv", True, str(repo)
    )
    source.rename(repo / "previous")
    await finalize_mutation_tracking(tracker, context, "mv")
    assert tracker.current_turn is not None and tracker.current_turn.detection_truncated
    tracker.rollback_turns({1})
    assert (repo / "previous" / "a").read_bytes() == b"only copy"
    assert (repo / "previous" / "b").read_bytes() == b"another"


@pytest.mark.parametrize("created", [True, False])
def test_earlier_backup_cannot_restore_through_replaced_parent(tmp_path: Path, created: bool) -> None:
    current = tmp_path / "current"
    release = tmp_path / "release"
    current.mkdir()
    release.mkdir()
    target = current / "config"
    untouched = release / "config"
    untouched.write_bytes(b"unrelated")
    if not created:
        target.write_bytes(b"original")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    operation = MutationOp.CREATE if created else MutationOp.MODIFY
    mutation = tracker.record(str(target), operation, MutationSource.WRITE_FILE, "earlier")
    assert mutation is not None
    target.write_bytes(b"written")
    tracker.record_after(mutation)
    old_plan = tracker.get_rollback_plan()
    assert len(old_plan.entries) == 1

    current.rename(tmp_path / "saved")
    symlink_or_skip(current, Path("release"), target_is_directory=True)
    plan = tracker.get_rollback_plan()
    assert plan.entries == []
    assert plan.exclusions == [(str(target), RollbackExclusionReason.UNRESTORABLE)]
    # The route may have changed since the user opened the rollback preview.
    results = tracker.restore_files(old_plan)
    assert len(results) == 1 and not results[0].ok
    tracker.rollback_turns({1})
    assert untouched.read_bytes() == b"unrelated"


async def test_explicit_child_parent_replaced_by_link(tmp_path: Path) -> None:
    repo = tmp_path / "work"
    parent = repo / "parent"
    other = repo / "other"
    parent.mkdir(parents=True)
    other.mkdir()
    (parent / "file").write_bytes(b"original")
    (other / "file").write_bytes(b"unrelated")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    context = await prepare_mutation_tracking(
        tracker, "shell", {"command": "touch parent/file"}, "touch", True, str(repo)
    )
    parent.rename(repo / "saved")
    symlink_or_skip(parent, Path("other"), target_is_directory=True)
    await finalize_mutation_tracking(tracker, context, "touch")
    assert tracker.current_turn is not None and tracker.current_turn.detection_truncated
    assert tracker.get_turn_file_summary(1) == {}
    tracker.rollback_turns({1})
    assert (other / "file").read_bytes() == b"unrelated"


@pytest.mark.skipif(get_platform().is_windows, reason="symlinks require privileges on Windows")
def test_targeted_scan_preserves_explicit_directory_alias(tmp_path: Path) -> None:
    directory = tmp_path / "directory"
    directory.mkdir()
    (directory / "file.txt").write_bytes(b"content")
    alias = tmp_path / "alias"
    alias.symlink_to(directory, target_is_directory=True)
    file_link = tmp_path / "file-link"
    file_link.symlink_to(directory / "file.txt")
    scanner = WorkspaceScanner(str(tmp_path))
    assert set(scanner.scan_paths([str(alias), str(file_link)])) == {str(alias / "file.txt")}


def test_failed_after_blob_persistence_does_not_publish_a_half_calibrated_row(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = tmp_path / "file.txt"
    target.write_bytes(b"before")
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    tracker.pre_snapshot([str(target)])
    monkeypatch.setattr(
        store, "save_blob", create_autospec(store.save_blob, side_effect=OSError(errno.ENOSPC, "blob storage full"))
    )
    with pytest.raises(OSError, match="blob storage full"):
        tracker.record_calibrated(str(target), MutationOp.DELETE, b"before")
    assert tracker.get_turn_file_summary(1) == {}
    assert tracker.get_rollback_plan().entries == []
