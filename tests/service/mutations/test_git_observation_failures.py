# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Git observation failures must not create destructive phantom mutation records."""

from __future__ import annotations

import asyncio
import os
import subprocess
from collections.abc import Callable
from pathlib import Path
from unittest.mock import create_autospec

import pytest

from chrys.foundation.platform import get_platform
from chrys.service.mutations import git_calibrator, git_state
from chrys.service.mutations.detector import ShellEvidence, ShellMutationDetector
from chrys.service.mutations.git_calibrator import GitDiffCalibrator
from chrys.service.mutations.git_state import GitDeltaResult
from chrys.service.mutations.pipeline import finalize_mutation_tracking, prepare_mutation_tracking
from chrys.service.mutations.store import SnapshotStore
from chrys.service.mutations.tracker import MutationTracker
from chrys.service.mutations.types import MutationOp, MutationSource, RollbackExclusionReason
from tests.service.mutations.shell_capture import run_and_reopen
from tests.support.symlinks import symlink_or_skip
from tests.support.waiting import wait_for


def _git(root: Path, *args: str) -> bytes:
    return subprocess.run(["git", *args], cwd=root, stdin=subprocess.DEVNULL, capture_output=True, check=True).stdout


@pytest.mark.parametrize("failure_at", [1, 2])
async def test_failed_head_probe_does_not_pollute_diff_or_delete_tracked_files_on_rollback(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], monkeypatch: pytest.MonkeyPatch, failure_at: int
) -> None:
    repo = git_repo_factory(tmp_path / "repo")
    for name, data in {
        "AGENTS.md": b"committed instructions",
        "pom.xml": b"<project/>",
        "scanner.exe": b"\x00\xffbinary",
    }.items():
        (repo / name).write_bytes(data)
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "tracked project")
    head = _git(repo, "rev-parse", "HEAD")
    agents = repo / "AGENTS.md"
    agents.write_bytes(b"pre-existing dirty instructions")
    before = {path: path.read_bytes() for path in repo.iterdir() if path.is_file()}
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    original = git_state._run_git
    head_reads = 0

    def run(root: str, args: list[str], *, timeout: float) -> subprocess.CompletedProcess[bytes] | None:
        nonlocal head_reads
        if args[:2] == ["rev-parse", "--verify"]:
            head_reads += 1
            if head_reads == failure_at:
                return subprocess.CompletedProcess(args, 128, b"", b"fatal: cannot read HEAD")
        return original(root, args, timeout=timeout)

    monkeypatch.setattr(git_state, "_run_git", create_autospec(original, side_effect=run))
    # Exercise the production observation/recording boundary around an opaque
    # shell command with no filesystem effects. Git calls other than the single
    # injected HEAD failure are real. The repository's HEAD remains intact.
    context = await prepare_mutation_tracking(
        tracker, "shell", {"command": "opaque-launcher", "workdir": str(repo)}, "launcher", True, str(repo)
    )
    result = await finalize_mutation_tracking(tracker, context, "launcher")
    assert head_reads >= failure_at
    assert _git(repo, "rev-parse", "HEAD") == head
    turn = tracker.get_turn_mutations(1)
    assert turn is not None
    assert turn.detection_truncated is True
    assert turn.mutations == []
    assert not result.shell_snapshots
    assert tracker.get_turn_file_summary(1) == {}

    # A later real edit still owns its normal before/after endpoints. Rolling
    # the turn back must restore only that edit and leave every tracked file.
    edit = tracker.record(str(agents), MutationOp.MODIFY, MutationSource.EDIT_FILE, "edit-agents")
    assert edit is not None
    agents.write_bytes(b"updated by edit_file")
    tracker.record_after(edit)
    summary = tracker.get_turn_file_summary(1)
    assert set(summary) == {str(agents)}
    assert summary[str(agents)].before == SnapshotStore.content_hash(before[agents])
    assert summary[str(agents)].after == SnapshotStore.content_hash(b"updated by edit_file")
    tracker.rollback_turns({1})
    assert {path: path.read_bytes() for path in before} == before


def test_unknown_old_head_never_enumerates_an_unborn_delta(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = git_repo_factory(tmp_path / "repo")
    head = _git(repo, "rev-parse", "HEAD").decode().strip()
    monkeypatch.setattr(
        git_calibrator,
        "read_git_head_oid",
        create_autospec(git_calibrator.read_git_head_oid, side_effect=[OSError("unreadable HEAD"), head]),
    )
    delta = create_autospec(git_calibrator.read_git_head_delta, return_value=GitDeltaResult(()))
    monkeypatch.setattr(git_calibrator, "read_git_head_delta", delta)
    calibrator = GitDiffCalibrator(str(repo))
    calibrator.capture_before()
    assert calibrator.detect_implicit_changes(set()) == []
    assert calibrator.detection_truncated is True
    delta.assert_not_called()


def test_missing_before_capture_is_not_a_confirmed_unborn_head(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path]
) -> None:
    repo = git_repo_factory(tmp_path / "repo")
    calibrator = GitDiffCalibrator(str(repo))
    assert calibrator.detect_implicit_changes(set()) == []
    assert calibrator.detection_truncated is True


async def test_real_initial_commit_keeps_new_file_detection_and_rollback(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path]
) -> None:
    repo = git_repo_factory(tmp_path / "repo")
    _git(repo, "checkout", "--orphan", "unborn")
    _git(repo, "rm", "-rf", "--", ".")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    context = await prepare_mutation_tracking(
        tracker, "shell", {"command": "opaque-generator", "workdir": str(repo)}, "initial-commit", True, str(repo)
    )
    created = repo / "created.txt"
    created.write_bytes(b"created and committed during the command")
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "first commit")
    await finalize_mutation_tracking(tracker, context, "initial-commit")
    turn = tracker.get_turn_mutations(1)
    assert turn is not None
    assert turn.detection_truncated is False
    assert [(row.path, row.operation, row.before_hash) for row in turn.mutations] == [
        (str(created), MutationOp.CREATE, None)
    ]
    assert turn.mutations[0].after_hash == SnapshotStore.content_hash(created.read_bytes())
    tracker.rollback_turns({1})
    assert not created.exists()


async def test_failed_old_tree_probe_cannot_turn_a_tracked_edit_into_create(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = git_repo_factory(tmp_path / "repo")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    context = await prepare_mutation_tracking(
        tracker, "shell", {"command": "opaque-generator", "workdir": str(repo)}, "generator", True, str(repo)
    )
    target = repo / "README.md"
    target.write_bytes(b"changed during command")
    original = git_state._run_git
    injected = False

    def run(root: str, args: list[str], *, timeout: float) -> subprocess.CompletedProcess[bytes] | None:
        nonlocal injected
        if args[0] in {"cat-file", "ls-tree"}:
            injected = True
            return subprocess.CompletedProcess(args, 128, b"", b"fatal: cannot read tree")
        return original(root, args, timeout=timeout)

    monkeypatch.setattr(git_state, "_run_git", create_autospec(original, side_effect=run))
    await finalize_mutation_tracking(tracker, context, "generator")
    assert injected
    turn = tracker.get_turn_mutations(1)
    assert turn is not None
    assert turn.detection_truncated is True
    assert turn.mutations == []
    tracker.rollback_turns({1})
    assert target.read_bytes() == b"changed during command"


@pytest.mark.parametrize("head_move", ["symbolic-ref", "checkout-orphan"])
@pytest.mark.parametrize("file_action", ["unchanged", "modified", "deleted"])
async def test_head_tree_deletion_uses_actual_worktree_endpoint(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], head_move: str, file_action: str
) -> None:
    repo = git_repo_factory(tmp_path / "repo")
    target = repo / "README.md"
    before = target.read_bytes()
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    context = await prepare_mutation_tracking(
        tracker, "shell", {"command": "opaque-git-wrapper", "workdir": str(repo)}, "orphan", True, str(repo)
    )
    if head_move == "symbolic-ref":
        _git(repo, "symbolic-ref", "HEAD", "refs/heads/unborn")
    else:
        _git(repo, "checkout", "--orphan", "unborn")
    if file_action == "modified":
        target.write_bytes(b"changed after HEAD move")
    elif file_action == "deleted":
        target.unlink()
    await finalize_mutation_tracking(tracker, context, "orphan")
    turn = tracker.get_turn_mutations(1)
    assert turn is not None
    assert len(turn.mutations) == 1
    row = turn.mutations[0]
    expected_operation = MutationOp.DELETE if file_action == "deleted" else MutationOp.MODIFY
    assert row.operation is expected_operation
    assert row.before_hash == SnapshotStore.content_hash(before)
    summary = tracker.get_turn_file_summary(1)[str(target)]
    assert summary.is_net_zero is (file_action == "unchanged")
    assert summary.after_exists is (file_action != "deleted")
    if file_action == "modified":
        assert turn.detection_truncated
        plan = tracker.get_rollback_plan()
        assert dict(plan.exclusions)[str(target)] is RollbackExclusionReason.UNVERIFIED_CONTENT
        recovery = []
        tracker.rollback_turns({1}, recovery_paths=recovery)
        assert target.read_bytes() == b"changed after HEAD move"
        assert any(p.read_bytes() == before for folder in recovery for p in Path(folder).glob("[0-9]*"))
    else:
        tracker.rollback_turns({1})
        assert target.read_bytes() == before


@pytest.mark.parametrize(
    "name",
    [
        "中文.txt",
        "has space.txt",
        "[literal].txt",
        pytest.param("tab\tline\n.txt", marks=pytest.mark.skipif(get_platform().is_windows, reason="Windows filename")),
    ],
)
def test_git_nul_names_preserve_dirty_and_new_paths(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], name: str
) -> None:
    repo = git_repo_factory(tmp_path / "repo")
    target = repo / name
    target.write_bytes(b"committed")
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "tracked filename")
    calibrator = GitDiffCalibrator(str(repo))
    calibrator.capture_before()
    target.write_bytes(b"changed")
    changes = calibrator.detect_implicit_changes(set())
    assert [(row.path, row.operation, row.before_data) for row in changes] == [
        (str(target), MutationOp.MODIFY, b"committed")
    ]
    assert set(calibrator.capture_before()) == {str(target)}
    new_path = repo / f"new-{name}"
    new_path.write_bytes(b"new")
    changes = calibrator.detect_implicit_changes(set())
    assert [(row.path, row.operation) for row in changes] == [(str(new_path), MutationOp.CREATE)]
    assert not calibrator.detection_truncated


@pytest.mark.parametrize("overflow", [False, True])
async def test_soft_reset_keeps_preexisting_edits(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], monkeypatch: pytest.MonkeyPatch, overflow: bool
) -> None:
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    path = repo / "README.md"
    await asyncio.to_thread(path.write_bytes, b"committed")
    await asyncio.to_thread(_git, repo, "commit", "-am", "second")
    await asyncio.to_thread(path.write_bytes, b"local edits")
    if overflow:
        monkeypatch.setattr(git_calibrator, "MAX_DIRTY_FILES", 1)
        await asyncio.to_thread((repo / "another").touch)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    ctx = await prepare_mutation_tracking(
        tracker, "shell", {"command": "git reset --soft HEAD~1"}, "reset", True, str(repo)
    )
    await asyncio.to_thread(_git, repo, "reset", "--soft", "HEAD~1")
    await finalize_mutation_tracking(tracker, ctx, "reset")
    await asyncio.to_thread(tracker.rollback_turns, {1})
    assert await asyncio.to_thread(path.read_bytes) == b"local edits"


@pytest.mark.parametrize(
    "incomplete_capture", ["untracked-overflow", "tracked-overflow", "tracked-read-failed", "listing-timeout"]
)
async def test_rollback_head_delta_preserves_preexisting_dirty_and_untracked_files(
    tmp_path: Path,
    git_repo_factory: Callable[[Path], Path],
    monkeypatch: pytest.MonkeyPatch,
    incomplete_capture: str,
) -> None:
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    dirty = repo / "README.md"
    clean = repo / "clean.txt"
    generated = repo / "generated.txt"
    untracked = repo / "z-user-file.txt"
    user_draft = b"untracked work before the command"
    old_dirty, old_clean = b"old committed content", b"clean before shell"
    user_edit, shell_edit = b"uncommitted work from the user", b"change made by shell"

    def setup_repo() -> None:
        dirty.write_bytes(old_dirty)
        clean.write_bytes(old_clean)
        overflow_files = [repo / f"overflow-{index}.txt" for index in range(git_calibrator.MAX_DIRTY_FILES)]
        if incomplete_capture == "tracked-overflow":
            for path in overflow_files:
                path.write_bytes(b"committed")
        _git(repo, "add", ".")
        _git(repo, "commit", "-m", "base")
        dirty.write_bytes(user_edit)
        if incomplete_capture != "tracked-read-failed":
            for path in overflow_files:
                path.write_bytes(b"dirty file")
        if incomplete_capture == "untracked-overflow":
            untracked.write_bytes(user_draft)

    await asyncio.to_thread(setup_repo)
    if incomplete_capture == "tracked-read-failed":
        read_names = GitDiffCalibrator._run_git_namelist

        def fail_tracked_read(calibrator: GitDiffCalibrator, args: list[str], out: set[str]) -> bool:
            if args[:2] == ["diff", "--name-only"]:
                return False
            return read_names(calibrator, args, out)

        monkeypatch.setattr(GitDiffCalibrator, "_run_git_namelist", fail_tracked_read)
    if incomplete_capture == "listing-timeout":
        original = git_calibrator._run_git_nul_stream

        def stream(
            root: str, args: list[str], *, timeout: float, consume: Callable[[bytes], bool]
        ) -> git_state._StreamResult:
            if "status" in args:
                raise TimeoutError
            return original(root, args, timeout=timeout, consume=consume)

        monkeypatch.setattr(git_calibrator, "_run_git_nul_stream", stream)

    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    context = await prepare_mutation_tracking(
        tracker, "shell", {"command": "opaque-launcher", "workdir": str(repo)}, "commit", True, str(repo)
    )

    def commit_user_and_shell_changes() -> None:
        clean.write_bytes(shell_edit)
        generated.write_bytes(b"created by this command")
        _git(repo, "add", dirty.name, clean.name, generated.name)
        if incomplete_capture == "untracked-overflow":
            _git(repo, "add", "--", untracked.name)
        _git(repo, "commit", "-m", "commit user and shell changes")

    await asyncio.to_thread(commit_user_and_shell_changes)
    await finalize_mutation_tracking(tracker, context, "commit")
    turn = tracker.get_turn_mutations(1)
    assert turn is not None and turn.detection_truncated
    await asyncio.to_thread(tracker.rollback_turns, {1})

    assert await asyncio.to_thread(dirty.read_bytes) == user_edit
    if incomplete_capture == "listing-timeout":
        assert await asyncio.to_thread(clean.read_bytes) == shell_edit
        assert await asyncio.to_thread(generated.read_bytes) == b"created by this command"
        return
    assert await asyncio.to_thread(clean.read_bytes) == old_clean
    assert not await asyncio.to_thread(generated.exists)

    if incomplete_capture == "untracked-overflow":
        assert await asyncio.to_thread(untracked.read_bytes) == user_draft


@pytest.mark.parametrize("commit", [False, True], ids=["index-only", "head-delta"])
@pytest.mark.parametrize("ignore_change", ["none", "removed", "removed-after-overflow", "unicode"])
async def test_force_added_ignored_file_keeps_its_preexisting_content(
    tmp_path: Path,
    git_repo_factory: Callable[[Path], Path],
    monkeypatch: pytest.MonkeyPatch,
    commit: bool,
    ignore_change: str,
) -> None:
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    ignored = repo / ("café.env" if ignore_change == "unicode" else "z-existing.env")
    fresh = repo / "generated.txt"
    user_data = b"user-owned configuration"
    overflow = ignore_change == "removed-after-overflow"
    if overflow:
        monkeypatch.setattr(git_calibrator, "_MAX_EXACT_NAMES", 1)

    def prepare_repo() -> None:
        if ignore_change == "unicode":
            _git(repo, "config", "core.precomposeUnicode", "false")
        (repo / ".gitignore").write_text("*.env\n", encoding="utf-8")
        ignored.write_bytes(user_data)
        if overflow:
            (repo / "a.env").write_bytes(b"ignored")
            (repo / "b.env").write_bytes(b"ignored")
        _git(repo, "add", ".gitignore")
        _git(repo, "commit", "-m", "ignore configuration")

    def add_files() -> None:
        fresh.write_bytes(b"created by this shell call")
        if ignore_change.startswith("removed"):
            (repo / ".gitignore").write_text("# no ignore rules remain\n", encoding="utf-8")
        if ignore_change == "unicode":
            _git(repo, "-c", "core.precomposeUnicode=true", "add", "-f", "--", ".")
        else:
            _git(repo, "add", "-f", "--", ignored.name, fresh.name)
        if commit:
            _git(repo, "commit", "-m", "stage user file and new file")

    await asyncio.to_thread(prepare_repo)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    command = "opaque-launcher"
    context = await prepare_mutation_tracking(
        tracker, "shell", {"command": command, "workdir": str(repo)}, "force-add", True, str(repo)
    )
    await asyncio.to_thread(add_files)
    await finalize_mutation_tracking(tracker, context, "force-add")
    turn = tracker.get_turn_mutations(1)
    assert turn is not None and turn.detection_truncated

    plan = await asyncio.to_thread(tracker.get_rollback_plan)
    await asyncio.to_thread(tracker.rollback_turns, {1})
    assert await asyncio.to_thread(ignored.read_bytes) == user_data
    assert (str(ignored), RollbackExclusionReason.UNRESTORABLE) in plan.exclusions
    if commit:
        assert not await asyncio.to_thread(fresh.exists)
    else:
        # An opaque writer and a transient stage-zero entry do not prove
        # origin or provide a durable copy once the user unstages the file.
        assert fresh.read_bytes() == b"created by this shell call"


@pytest.mark.parametrize(
    ("mode", "dirty_source"),
    [
        ("index", False),
        ("index", True),
        ("explicit-overflow", True),
        ("implicit-overflow", False),
        ("implicit-overflow", True),
    ],
)
async def test_rollback_restores_both_endpoints_of_a_staged_git_move(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], dirty_source: bool, mode: str
) -> None:
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    source = repo / "source" / "notes.txt"
    destination = repo / "moved" / source.name
    committed = b"unchanged line\n" * 20
    original = committed + b"local edits before the rename" if dirty_source else committed

    def prepare_source() -> None:
        source.parent.mkdir()
        source.write_bytes(committed)
        _git(repo, "add", "--", source.relative_to(repo).as_posix())
        _git(repo, "commit", "-m", "track source")
        source.write_bytes(original)
        if mode != "index":
            for index in range(git_calibrator.MAX_DIRTY_FILES + 1):
                (repo / f"noise{index}").write_bytes(b"other work")

    await asyncio.to_thread(prepare_source)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    command = "git mv source moved && git commit -m moved" if mode == "explicit-overflow" else "opaque-launcher"
    context = await prepare_mutation_tracking(tracker, "shell", {"command": command}, "move", True, str(repo))
    await asyncio.to_thread(_git, repo, "mv", "source", "moved")
    if mode != "index":
        await asyncio.to_thread(_git, repo, "commit", "-m", "moved")
    await finalize_mutation_tracking(tracker, context, "move")
    await asyncio.to_thread(tracker.rollback_turns, {1})
    if dirty_source and mode == "implicit-overflow":
        assert await asyncio.to_thread(destination.read_bytes) == original
    else:
        assert await asyncio.to_thread(source.read_bytes) == original
        assert not await asyncio.to_thread(destination.exists)


@pytest.mark.parametrize("container", [False, True])
@pytest.mark.parametrize("backup_failure", [False, True])
async def test_moved_folder_checks_each_nested_file_against_its_own_source(
    tmp_path: Path,
    git_repo_factory: Callable[[Path], Path],
    monkeypatch: pytest.MonkeyPatch,
    backup_failure: bool,
    container: bool,
) -> None:
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    source = repo / "input" / "nested"
    destination = repo / "output"
    target = (destination / "input" if container else destination) / "nested"
    command = "mkdir output && mv input output" if container else "mv input output"

    def prepare() -> None:
        source.mkdir(parents=True)
        (repo / ".gitignore").write_bytes(b"/input/nested/local.txt\n")
        (source / "tracked.txt").write_bytes(b"committed")
        _git(repo, "add", ".gitignore", "input/nested/tracked.txt")
        _git(repo, "commit", "-m", "nested tracked file")
        (source / "local.txt").write_bytes(b"only copy")
        (source / "untracked.txt").write_bytes(b"user draft")

    await asyncio.to_thread(prepare)
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    context = await prepare_mutation_tracking(tracker, "shell", {"command": command}, "move", True, str(repo))
    if container:
        await asyncio.to_thread(destination.mkdir)
    await asyncio.to_thread(source.parent.rename, target.parent)
    if backup_failure:
        monkeypatch.setattr(store, "save_data_as_blob", create_autospec(store.save_data_as_blob, side_effect=OSError))
    await finalize_mutation_tracking(tracker, context, "move")
    tracker = MutationTracker.deserialize(tracker.serialize(), store)
    await asyncio.to_thread(tracker.rollback_turns, {1})
    restored = target if backup_failure else source
    assert await asyncio.to_thread((restored / "tracked.txt").read_bytes) == b"committed"
    assert await asyncio.to_thread((source / "untracked.txt").read_bytes) == b"user draft"
    assert await asyncio.to_thread((target / "local.txt").read_bytes) == b"only copy"
    remaining = ["local.txt", "tracked.txt"] if backup_failure else ["local.txt"]
    assert await asyncio.to_thread(lambda: sorted(p.name for p in target.iterdir())) == remaining


@pytest.mark.parametrize("staged", [False, True])
async def test_predeleted_source_does_not_hide_an_independent_creation(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], staged: bool
) -> None:
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    source, new = repo / "README.md", repo / "generated.md"
    original = await asyncio.to_thread(source.read_bytes)
    if staged:
        await asyncio.to_thread(_git, repo, "rm", source.name)
    else:
        await asyncio.to_thread(source.unlink)
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    ctx = await prepare_mutation_tracking(tracker, "shell", {"command": "build"}, "build", True, str(repo))
    await asyncio.to_thread(new.write_bytes, original)
    await asyncio.to_thread(_git, repo, "add", new.name)
    if not staged:
        await asyncio.to_thread(_git, repo, "add", "-u", "--", source.name)
    await asyncio.to_thread(_git, repo, "commit", "-m", "regenerate")
    await finalize_mutation_tracking(tracker, ctx, "build")
    tracker = MutationTracker.deserialize(tracker.serialize(), store)
    assert tracker.get_rollback_plan_for_turns({1}).paths == {str(new)}
    await asyncio.to_thread(tracker.rollback_turns, {1})
    assert not await asyncio.to_thread(new.exists)
    assert not await asyncio.to_thread(source.exists)


@pytest.mark.parametrize("already_staged", [False, True])
def test_rename_budget_preserves_unrelated_edit(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], monkeypatch: pytest.MonkeyPatch, already_staged: bool
) -> None:
    repo = git_repo_factory(tmp_path / "repo")
    edit = repo / "README.md"
    original = edit.read_bytes()
    (repo / "old").mkdir()
    for name in ("a", "b"):
        (repo / "old" / name).write_bytes(name.encode())
    _git(repo, "add", "old")
    _git(repo, "commit", "-m", "two files")
    monkeypatch.setattr(git_calibrator, "MAX_DIRTY_FILES", 3)
    if already_staged:
        _git(repo, "mv", "old", "new")
    calibrator = GitDiffCalibrator(str(repo))
    calibrator.capture_before()
    if not already_staged:
        _git(repo, "mv", "old", "new")
    edit.write_bytes(b"edited")

    changes = {change.path: change for change in calibrator.detect_implicit_changes(set())}
    assert not calibrator.detection_truncated
    assert changes[str(edit)].before_data == original
    if already_staged:
        assert set(changes) == {str(edit)}
        assert not calibrator.renames
    else:
        for name in ("a", "b"):
            source = str(repo / "old" / name)
            assert changes[source].before_data == name.encode()
            assert calibrator.renames[str(repo / "new" / name)] == source


@pytest.mark.parametrize("commit", [False, True], ids=["index", "head"])
@pytest.mark.parametrize("later", [False, True])
async def test_git_rename_keeps_destination_when_git_blob_cannot_be_saved(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], monkeypatch: pytest.MonkeyPatch, commit: bool, later: bool
) -> None:
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    source = repo / "README.md"
    await asyncio.to_thread(_git, repo, "config", "diff.renames", "false")
    contents = await asyncio.to_thread(source.read_bytes)
    dest = repo / "moved.md"
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    context = await prepare_mutation_tracking(tracker, "shell", {"command": "opaque-launcher"}, "move", True, str(repo))
    await asyncio.to_thread(_git, repo, "mv", source.name, dest.name)
    if commit:
        await asyncio.to_thread(_git, repo, "commit", "-m", "move")
    failed = create_autospec(store.save_data_as_blob, side_effect=OSError)
    monkeypatch.setattr(store, "save_data_as_blob", failed)
    await finalize_mutation_tracking(tracker, context, "move")
    failed.assert_called_once()
    if later:
        tracker.start_turn(2)
        edit = await prepare_mutation_tracking(tracker, "write_file", {"path": str(dest)}, "edit", False, str(repo))
        await asyncio.to_thread(dest.write_bytes, b"later edit")
        await finalize_mutation_tracking(tracker, edit, "edit")
    tracker = MutationTracker.deserialize(tracker.serialize(), store)
    await asyncio.to_thread(tracker.rollback_turns, {1, 2} if later else {1})
    assert await asyncio.to_thread(dest.read_bytes) == contents


@pytest.mark.parametrize("writer", ["./generate", "printf generated > output/child/new.txt"])
async def test_new_file_in_previously_empty_moved_directory_requires_writer_evidence(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], writer: str
) -> None:
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    source = repo / "input"
    dest = repo / "output"
    new = dest / "child" / "new.txt"
    await asyncio.to_thread((source / "child").mkdir, parents=True)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    context = await prepare_mutation_tracking(
        tracker, "git_bash", {"command": f"mv input output && {writer}"}, "move", True, str(repo)
    )
    await asyncio.to_thread(source.rename, dest)
    await asyncio.to_thread(new.write_bytes, b"generated")
    await finalize_mutation_tracking(tracker, context, "move")
    await asyncio.to_thread(tracker.rollback_turns, {1})
    if writer == "./generate":
        assert new.read_bytes() == b"generated"
    else:
        assert not await asyncio.to_thread(new.exists)


@pytest.mark.parametrize(
    ("operand", "recreate"), [("input", "none"), ("input/*", "none"), ("input", "native"), ("input", "reused")]
)
async def test_copy_then_remove_preserves_unobserved_nested_file(
    tmp_path: Path,
    git_repo_factory: Callable[[Path], Path],
    operand: str,
    recreate: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import shutil

    from chrys.service.mutations import pipeline

    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    source = repo / "input"
    container = repo / "output"
    dest = container / "input" if operand == "input" else container

    def prepare() -> None:
        (repo / ".gitignore").write_bytes(b"/input/\n")
        (source / "nested").mkdir(parents=True)
        (source / "nested" / "draft").write_bytes(b"only copy")

    def transfer() -> None:
        container.mkdir()
        shutil.copytree(source, dest, dirs_exist_ok=True)
        shutil.rmtree(source)
        if recreate != "none":
            source.mkdir()
        (container / "generated").write_bytes(b"new")

    await asyncio.to_thread(prepare)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    command = f"mkdir output && cp -R {operand} output && rm -rf input"
    if recreate != "none":
        command += " && mkdir input"
    command += " && printf new > output/generated"
    if recreate == "reused":
        # A filesystem may immediately recycle the removed directory's inode.
        entry_id = pipeline._entry_id
        original_id = await asyncio.to_thread(entry_id, str(source))
        assert original_id is not None

        def reused_id(path: str) -> tuple[int, int] | None:
            return original_id if path == str(source) else entry_id(path)

        monkeypatch.setattr(pipeline, "_entry_id", reused_id)
    context = await prepare_mutation_tracking(tracker, "git_bash", {"command": command}, "copy", True, str(repo))
    await asyncio.to_thread(transfer)
    await finalize_mutation_tracking(tracker, context, "copy")
    turn = tracker.get_turn_mutations(1)
    plan = tracker.get_rollback_plan()
    await asyncio.to_thread(tracker.rollback_turns, {1})
    assert await asyncio.to_thread((dest / "nested" / "draft").read_bytes) == b"only copy"
    if operand == "input/*":
        assert turn is not None and turn.detection_truncated
        assert dict(plan.exclusions)[str(container / "generated")] is RollbackExclusionReason.UNVERIFIED_CONTENT
        assert await asyncio.to_thread((container / "generated").read_bytes) == b"new"
    else:
        assert not await asyncio.to_thread((container / "generated").exists)


@pytest.mark.parametrize(("budget", "relocate"), [(1, False), (32768, False), (32768, True)])
async def test_copy_retains_only_missing_descendants_after_reopen(
    tmp_path: Path,
    git_repo_factory: Callable[[Path], Path],
    monkeypatch: pytest.MonkeyPatch,
    budget: int,
    relocate: bool,
) -> None:
    import shutil

    from chrys.service.mutations import pipeline

    monkeypatch.setattr(pipeline, "_MAX_TRANSFER_NAMES", budget)
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    source, dest = repo / "input", repo / "output"
    stage = repo / "stage" if relocate else dest
    missing = Path("removed/deep/draft")
    kept = Path("kept/deep/other")

    def prepare() -> None:
        (repo / ".gitignore").write_bytes(b"/input/\n")
        if relocate:
            stage.mkdir()
        for relative in (missing, kept):
            (source / relative).parent.mkdir(parents=True)
            (source / relative).write_bytes(b"user file")

    def transfer() -> None:
        if relocate:
            shutil.copytree(source, stage / "input")
            stage.rename(dest)
        else:
            shutil.copytree(source, dest)
        shutil.rmtree(source / "removed")
        if budget > 1:
            (landing / kept).write_bytes(b"edit after copy")

    await asyncio.to_thread(prepare)
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    landing = dest / "input" if relocate else dest
    command = "cp -R input stage && mv stage output" if relocate else "cp -R input output"
    command += " && rm -rf input/removed"
    if budget > 1:
        command += f" && printf 'edit after copy' > {(landing / kept).relative_to(repo).as_posix()}"
    ctx = await prepare_mutation_tracking(tracker, "git_bash", {"command": command}, "copy", True, str(repo))
    await asyncio.to_thread(transfer)
    await finalize_mutation_tracking(tracker, ctx, "copy")
    tracker = MutationTracker.deserialize(tracker.serialize(), store)
    await asyncio.to_thread(tracker.rollback_turns, {1})
    assert await asyncio.to_thread((landing / missing).read_bytes) == b"user file"
    assert await asyncio.to_thread((source / kept).read_bytes) == b"user file"
    assert not await asyncio.to_thread((landing / kept).exists)


@pytest.mark.parametrize("recreated", [False, True])
@pytest.mark.parametrize("mode", ["edit", "overflow", "commit", "overflow-commit", "opaque-overflow-commit"])
async def test_staged_rename_before_shell_does_not_own_a_later_edit(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], recreated: bool, mode: str
) -> None:
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    old = repo / "README.md"
    new = repo / "notes.md"
    original = b"original line\n" * 30
    await asyncio.to_thread(old.write_bytes, original)
    await asyncio.to_thread(_git, repo, "commit", "-am", "seed")
    await asyncio.to_thread(_git, repo, "mv", old.name, new.name)
    if recreated:
        await asyncio.to_thread(old.write_bytes, b"unrelated new draft")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)

    def generate() -> None:
        for index in range(git_calibrator.MAX_DIRTY_FILES + 1):
            (repo / f"output-{index}").touch()

    if mode.endswith("overflow-commit"):
        await asyncio.to_thread(generate)
    opaque = mode.startswith("opaque")
    command = "build" if opaque else "echo edit >> notes.md"
    if mode.endswith("commit"):
        command += " && git add notes.md && git commit -m edited"
    context = await prepare_mutation_tracking(tracker, "git_bash", {"command": command}, "edit", True, str(repo))
    await asyncio.to_thread(new.write_bytes, original + b"edit\n")
    if mode.endswith("commit"):
        await asyncio.to_thread(_git, repo, "add", new.name)
        await asyncio.to_thread(_git, repo, "commit", "-m", "edited")
    if mode == "overflow":
        await asyncio.to_thread(generate)
    await finalize_mutation_tracking(tracker, context, "edit")
    if opaque:
        turn = tracker.get_turn_mutations(1)
        assert turn is not None and turn.detection_truncated
    await asyncio.to_thread(tracker.rollback_turns, {1})
    assert await asyncio.to_thread(new.read_bytes) == (original + b"edit\n" if opaque else original)
    if recreated:
        assert await asyncio.to_thread(old.read_bytes) == b"unrelated new draft"
    else:
        assert not await asyncio.to_thread(old.exists)


@pytest.mark.parametrize("timeout", [False, True], ids=["complete", "timeout"])
@pytest.mark.parametrize("writer", ["build", """sh -c "echo output > generated.txt" """])
async def test_long_ignored_listing_requires_complete_evidence_to_undo_an_implicit_creation(
    tmp_path: Path,
    git_repo_factory: Callable[[Path], Path],
    monkeypatch: pytest.MonkeyPatch,
    timeout: bool,
    writer: str,
) -> None:
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    generated = repo / "generated.txt"
    ignored = repo / "private.log"
    explicit = repo / "known.txt"
    (repo / ".gitignore").write_bytes(b"*.log\n")
    ignored.write_bytes(b"private")
    original = git_calibrator._run_git_nul_stream
    interrupted = timeout

    def stream(
        root: str, args: list[str], *, timeout: float, consume: Callable[[bytes], bool]
    ) -> git_state._StreamResult:
        if "--ignored" not in args:
            return original(root, args, timeout=timeout, consume=consume)
        if interrupted:
            raise TimeoutError
        assert consume(b"private.log")
        for index in range(65_537):
            if not consume(f"build-{index}.log".encode()):
                return git_state._StreamResult(1, True, False)
        return git_state._StreamResult(0, False, False)

    monkeypatch.setattr(git_calibrator, "_run_git_nul_stream", stream)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    command = f"{writer} && git add -f private.log && echo known > known.txt"
    context = await prepare_mutation_tracking(tracker, "shell", {"command": command}, "build", True, str(repo))
    await asyncio.to_thread(generated.write_bytes, b"output")
    await asyncio.to_thread(_git, repo, "add", "-f", "private.log")
    explicit.write_bytes(b"known")
    await finalize_mutation_tracking(tracker, context, "build")
    turn = tracker.get_turn_mutations(1)
    plan = tracker.get_rollback_plan()
    await asyncio.to_thread(tracker.rollback_turns, {1})
    assert turn is not None and turn.detection_truncated
    expected_reason = RollbackExclusionReason.UNRESTORABLE if timeout else RollbackExclusionReason.UNVERIFIED_CONTENT
    assert dict(plan.exclusions)[str(generated)] is expected_reason
    assert await asyncio.to_thread(generated.exists)
    assert await asyncio.to_thread(generated.read_bytes) == b"output"
    assert ignored.read_bytes() == b"private"
    # Unmodeled commands and double-quoted sh -c fail closed for the entire chain.
    assert explicit.exists()


@pytest.mark.parametrize(
    "args",
    [
        ("rm", "-q", "scripts/run", "scripts/data"),
        ("-c", "color.ui=false", "-C", "scripts", "rm", "--", "run", "data", "-flag"),
        ("rm", "-r", "scripts"),
    ],
)
async def test_git_rm_preserves_clean_worktree_bytes_and_mode(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], args: tuple[str, ...]
) -> None:
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    scripts = repo / "scripts"
    scripts.mkdir()
    (repo / ".gitattributes").write_bytes(b"scripts/data text eol=crlf\n")
    executable = scripts / "run"
    executable.write_bytes(b"#!/bin/sh\nexit 0\n")
    executable.chmod(0o750)
    (scripts / "data").write_bytes(b"one\r\ntwo\r\n")
    (scripts / "-flag").write_bytes(b"flag")
    (scripts / "-flag").chmod(0o640)
    await asyncio.to_thread(_git, repo, "add", ".")
    await asyncio.to_thread(_git, repo, "commit", "-m", "scripts")
    assert await asyncio.to_thread(_git, repo, "status", "--porcelain") == b""
    assert await asyncio.to_thread(_git, repo, "show", "HEAD:scripts/data") == b"one\ntwo\n"
    before = {path: (path.read_bytes(), path.stat().st_mode) for path in scripts.iterdir()}
    tracker = await run_and_reopen(repo, "git " + " ".join(args), "git", *args)
    assert not executable.exists() and not (scripts / "data").exists()
    results = tracker.rollback_turns({1})
    assert results and all(result.ok for result in results)
    for path, (data, mode) in before.items():
        assert path.read_bytes() == data
        if not get_platform().is_windows:
            assert path.stat().st_mode == mode


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX ctime tracks content changes")
async def test_git_implicit_rewrite_preserving_dirty_mtime_retains_prior_bytes(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path]
) -> None:
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    target = repo / "notes"
    target.write_bytes(b"base")
    await asyncio.to_thread(_git, repo, "add", "notes")
    await asyncio.to_thread(_git, repo, "commit", "-m", "base")
    target.write_bytes(b"ONLY")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    context = await prepare_mutation_tracking(tracker, "shell", {"command": "opaque-launcher"}, "edit", True, str(repo))
    before = target.stat()

    def rewritten_on_a_new_tick() -> bool:
        # Model a script that preserves mode, mtime, inode and size. Make the
        # ctime-only change explicit even on coarse timestamp filesystems.
        target.write_bytes(b"base")
        os.utime(target, ns=(before.st_atime_ns, before.st_mtime_ns))
        return target.stat().st_ctime_ns != before.st_ctime_ns

    await wait_for(rewritten_on_a_new_tick, description="rewrite has changed ctime while preserving mtime")
    await finalize_mutation_tracking(tracker, context, "edit")
    tracker.cleanup_unused_snapshots()
    tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    tracker.rollback_turns({1})
    assert target.read_bytes() == b"ONLY"


@pytest.mark.parametrize("first", ["cd sub && touch f", "cd sub && printf one > f"])
@pytest.mark.parametrize("undo", [("restore", "sub/f"), ("reset", "--hard", "HEAD")])
async def test_git_displaces_external_edit_between_same_turn_commands(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], first: str, undo: tuple[str, ...]
) -> None:
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    target = repo / "sub" / "f"
    target.parent.mkdir()
    target.write_bytes(b"orig")
    await asyncio.to_thread(_git, repo, "add", "sub/f")
    await asyncio.to_thread(_git, repo, "commit", "-m", "base")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    ctx = await prepare_mutation_tracking(tracker, "bash", {"command": first}, "first", True, str(repo))
    if "touch" in first:
        target.touch()
    else:
        target.write_bytes(b"one")
    await finalize_mutation_tracking(tracker, ctx, "first")
    target.write_bytes(b"ONLY")
    ctx = await prepare_mutation_tracking(tracker, "bash", {"command": "git " + " ".join(undo)}, "git", True, str(repo))
    await asyncio.to_thread(_git, repo, *undo)
    await finalize_mutation_tracking(tracker, ctx, "git")
    tracker.cleanup_unused_snapshots()
    tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    recovery = []
    await asyncio.to_thread(tracker.rollback_turns, {1}, recovery_paths=recovery)
    versions = {file.read_bytes() for directory in recovery for file in Path(directory).glob("[0-9]*")}
    versions.add(target.read_bytes())
    assert {b"orig", b"ONLY"} <= versions


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX Git link behavior")
async def test_git_restore_keeps_intervening_link_with_identical_target_text(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path]
) -> None:
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    target = repo / "f"
    target.write_bytes(b"orig")
    await asyncio.to_thread(_git, repo, "add", "f")
    await asyncio.to_thread(_git, repo, "commit", "-m", "base")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    ctx = await prepare_mutation_tracking(tracker, "bash", {"command": "printf one > f"}, "first", True, str(repo))
    target.write_bytes(b"one")
    await finalize_mutation_tracking(tracker, ctx, "first")
    target.unlink()
    symlink_or_skip(target, Path("orig"))
    ctx = await prepare_mutation_tracking(tracker, "bash", {"command": "git restore f"}, "git", True, str(repo))
    await asyncio.to_thread(_git, repo, "restore", "f")
    await finalize_mutation_tracking(tracker, ctx, "git")
    tracker.cleanup_unused_snapshots()
    tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    versions = tracker.get_rollback_plan().recovery_snapshots
    assert any(s.path == str(target) and s.is_symlink for s in versions)


async def test_git_confirmation_allows_concurrent_tracker_reads(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    import threading

    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    ctx = await prepare_mutation_tracking(tracker, "bash", {"command": "printf new | tee f"}, "call", True, str(repo))
    (repo / "f").write_bytes(b"new")
    assert ctx.git_calibrator is not None
    original = ctx.git_calibrator.committed_copies
    completed = threading.Event()
    observed = []

    def read_turns() -> None:
        tracker.get_all_turns()
        completed.set()

    def confirm(endpoints, budget):
        reader = threading.Thread(target=read_turns)
        reader.start()
        observed.append(completed.wait(timeout=3))
        return original(endpoints, budget)

    monkeypatch.setattr(ctx.git_calibrator, "committed_copies", confirm)
    await finalize_mutation_tracking(tracker, ctx, "call")
    assert observed == [True]


@pytest.mark.parametrize(
    ("command", "operands"),
    [
        ("git rm -r sub", ("rm", "-r", "sub")),
        ("git --no-pager rm run.sh", ("--no-pager", "rm", "run.sh")),
        ("git --literal-pathspecs rm -r sub", ("--literal-pathspecs", "rm", "-r", "sub")),
        (
            "git -C sub -P --icase-pathspecs rm -r 'TWO WORDS'",
            ("-C", "sub", "-P", "--icase-pathspecs", "rm", "-r", "TWO WORDS"),
        ),
        ("git rm -q -- '*.sh'", ("rm", "-q", "--", "*.sh")),
        ("git rm *.sh", ("rm", "run.sh")),
        ("git --literal-pathspecs rm *.sh", ("--literal-pathspecs", "rm", "run.sh")),
        ("git --noglob-pathspecs rm *.sh", ("--noglob-pathspecs", "rm", "run.sh")),
        ("git -C sub rm -r 'two words'", ("-C", "sub", "rm", "-r", "two words")),
    ],
)
async def test_git_rm_pathspecs_preserve_nested_worktree_entries(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], command: str, operands: tuple[str, ...]
) -> None:
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    nested = repo / "sub" / "two words"
    nested.mkdir(parents=True)
    (repo / ".gitattributes").write_bytes(b"*.sh text eol=crlf\n")
    paths = (repo / "run.sh", nested / "run.sh")
    for path in paths:
        path.write_bytes(b"#!/bin/sh\r\nexit 0\r\n")
        path.chmod(0o755)
    await asyncio.to_thread(_git, repo, "add", ".")
    await asyncio.to_thread(_git, repo, "commit", "-m", "scripts")
    # The unquoted wildcard models expansion by the shell, including Git Bash on Windows.
    shell = "git_bash" if command.endswith("rm *.sh") else "shell"
    tracker = await run_and_reopen(repo, command, "git", *operands, shell=shell)
    assert any(not path.exists() for path in paths)
    results = tracker.rollback_turns({1})
    assert results and all(result.ok for result in results)
    for path in paths:
        assert path.read_bytes() == b"#!/bin/sh\r\nexit 0\r\n"
        if not get_platform().is_windows:
            assert path.stat().st_mode & 0o777 == 0o755


@pytest.mark.parametrize("cap", ["files", "bytes"])
async def test_git_rm_shares_scan_budget_without_displacing_explicit_files(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], monkeypatch: pytest.MonkeyPatch, cap: str
) -> None:
    from chrys.service.mutations import pipeline

    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    (repo / "sub").mkdir()
    explicit = repo / "run"
    explicit.write_bytes(b"#!/bin/sh\nexit 0\n")
    explicit.chmod(0o755)
    for name in ("sub/a", "sub/b", "unrelated"):
        (repo / name).write_bytes(b"demo")
    await asyncio.to_thread(_git, repo, "add", ".")
    await asyncio.to_thread(_git, repo, "commit", "-m", "tracked files")
    monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_FILES", 1 if cap == "files" else 10)
    monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_BYTES", 4 if cap == "bytes" else 1024)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    ctx = await prepare_mutation_tracking(tracker, "shell", {"command": "git rm -r sub run"}, "rm", True, str(repo))
    await asyncio.to_thread(_git, repo, "rm", "-r", "sub", "run")
    await finalize_mutation_tracking(tracker, ctx, "rm")
    assert ctx.shell_capture and ctx.shell_capture.truncated
    assert set(ctx.shell_capture.before) == {str(explicit), str(repo / "sub/a")}
    tracker.rollback_turns({1})
    assert explicit.read_bytes() == b"#!/bin/sh\nexit 0\n"
    if not get_platform().is_windows:
        assert explicit.stat().st_mode & 0o777 == 0o755


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX directory symlink")
async def test_git_rm_directory_link_does_not_scan_its_referent(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path]
) -> None:
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "other").write_bytes(b"unrelated")
    link = repo / "link"
    link.symlink_to(outside, target_is_directory=True)
    await asyncio.to_thread(_git, repo, "add", "link")
    await asyncio.to_thread(_git, repo, "commit", "-m", "tracked link")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    ctx = await prepare_mutation_tracking(tracker, "shell", {"command": "git rm link"}, "rm", True, str(repo))
    await asyncio.to_thread(_git, repo, "rm", "link")
    await finalize_mutation_tracking(tracker, ctx, "rm")
    assert ctx.shell_capture and set(ctx.shell_capture.before) == {str(link)}
    tracker.rollback_turns({1})
    assert link.is_symlink() and link.readlink() == outside


@pytest.mark.parametrize("command", ["git rm -fn file", "git rm -rn -- '*.sh'"])
def test_git_rm_dry_run_does_not_capture_deleted_files(tmp_path: Path, command: str) -> None:
    evidence = ShellEvidence()
    targets, _, _ = ShellMutationDetector.inspect_command(command, str(tmp_path), evidence=evidence)
    assert not targets
    assert not evidence.git_removals


@pytest.mark.parametrize("overflow", [False, True])
@pytest.mark.parametrize("flag", ["skip-worktree", "assume-unchanged", "sparse"])
async def test_soft_reset_does_not_own_hidden_worktree_changes(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], monkeypatch: pytest.MonkeyPatch, flag: str, overflow: bool
) -> None:
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    path = repo / "sub" / "file"

    def prepare() -> None:
        path.parent.mkdir()
        for version in (b"one", b"two"):
            path.write_bytes(version)
            _git(repo, "add", "sub/file")
            _git(repo, "commit", "-m", "base")
        if flag == "sparse":
            _git(repo, "sparse-checkout", "init", "--cone")
            _git(repo, "sparse-checkout", "set", "--cone", "other")
            assert not path.exists()
        else:
            _git(repo, "update-index", "--" + flag, "sub/file")
            path.write_bytes(b"one")
        if overflow:
            (repo / "extra").touch()
            (repo / "extra2").touch()

    await asyncio.to_thread(prepare)
    if overflow:
        monkeypatch.setattr(git_calibrator, "MAX_DIRTY_FILES", 1)
    tracker = await run_and_reopen(repo, "git reset --soft HEAD~1", "git", "reset", "--soft", "HEAD~1")
    assert str(path) not in tracker.get_rollback_plan().paths
    tracker.rollback_turns({1})
    if flag == "sparse":
        assert not path.exists()
    else:
        assert path.read_bytes() == b"one"


@pytest.mark.parametrize("flag", ["skip-worktree", "assume-unchanged"])
async def test_clearing_index_flag_then_restoring_keeps_local_version(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], flag: str
) -> None:
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    path = repo / "README.md"
    await asyncio.to_thread(_git, repo, "update-index", "--" + flag, path.name)
    path.write_bytes(b"local draft")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    command = f"git update-index --no-{flag} README.md && git restore README.md"
    ctx = await prepare_mutation_tracking(tracker, "shell", {"command": command}, "call", True, str(repo))
    await asyncio.to_thread(_git, repo, "update-index", "--no-" + flag, path.name)
    await asyncio.to_thread(_git, repo, "restore", path.name)
    assert path.read_bytes() != b"local draft"
    await finalize_mutation_tracking(tracker, ctx, "call")
    tracker.cleanup_unused_snapshots()
    tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    tracker.rollback_turns({1})
    assert path.read_bytes() == b"local draft"


@pytest.mark.parametrize("kind", ["ignored", "untracked", "tracked"])
@pytest.mark.parametrize(("directory", "alias"), [("Docs", "docs"), ("Σ", "ς")])
async def test_git_add_through_alias_does_not_create_an_existing_file(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], directory: str, alias: str, kind: str
) -> None:
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    original = repo / directory / "draft.txt"
    original.parent.mkdir()
    if not (repo / alias).is_dir():
        pytest.skip("requires equivalent directory spellings")
    fresh = repo / "new"
    data = b"user draft"

    def prepare() -> None:
        (repo / ".gitignore").write_bytes(b"*.txt\n" if kind == "ignored" else b"")
        original.write_bytes(data)
        _git(repo, "add", ".gitignore")
        if kind == "tracked":
            _git(repo, "add", "--", f"{directory}/draft.txt")
        _git(repo, "commit", "-m", "setup")

    def commit() -> None:
        fresh.write_bytes(b"generated")
        _git(repo, "-c", "core.ignorecase=false", "add", "-f", "--", f"{alias}/draft.txt")
        _git(repo, "add", "new")
        _git(repo, "commit", "-m", "added")

    await asyncio.to_thread(prepare)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    ctx = await prepare_mutation_tracking(tracker, "shell", {"command": "script"}, "call", True, str(repo))
    await asyncio.to_thread(commit)
    await finalize_mutation_tracking(tracker, ctx, "call")
    await asyncio.to_thread(tracker.rollback_turns, {1})
    assert original.read_bytes() == data
    assert not fresh.exists()


@pytest.mark.parametrize("flag", ["--literal-pathspecs", "--noglob-pathspecs"])
def test_git_rm_quoted_wildcard_stays_literal(tmp_path: Path, flag: str) -> None:
    evidence = ShellEvidence()
    ShellMutationDetector.inspect_command(
        f"git {flag} rm -- '*.sh' *.txt", str(tmp_path), shell="git_bash", evidence=evidence
    )
    assert evidence.git_removals == {
        (str(tmp_path), (flag,)): {"*.sh"},
        (str(tmp_path), ("--glob-pathspecs",)): {"*.txt"},
    }


@pytest.mark.parametrize(
    "args",
    [
        ("restore", "--source=HEAD~1", "--", "run.sh"),
        ("restore", "-s", "HEAD~1", "--", "*.sh"),
        ("reset", "--hard", "HEAD~1"),
        ("checkout", "--detach", "HEAD~1"),
        ("checkout", "--no-overlay", "HEAD~1", "run.sh"),
        ("restore", "-sHEAD~1", "run.sh"),
        ("switch", "--detach", "HEAD~1"),
        ("switch", "-c", "from-base", "HEAD~1"),
        ("checkout", "-b", "from-base", "HEAD~1"),
        ("switch", "--discard-changes", "-"),
        ("checkout", "-"),
        ("restore", "-s", "@{-1}", "--", "run.sh"),
        ("-C", "sub", "reset", "--hard", "HEAD~1"),
        ("-C", "sub", "restore", "--source=HEAD~1", "--", "../run.sh"),
        ("checkout", "sub"),
        ("checkout", "-b", "from-base", "sub"),
        ("checkout", "legacy"),
        ("switch", "legacy"),
        ("restore", "--source", "legacy", "--", "run.sh"),
        ("checkout", "topic/remote"),
        ("switch", "topic/remote"),
        ("checkout", "-t", "origin/topic/remote"),
        ("switch", "--track", "origin/topic/remote"),
        ("switch", "topic/shared"),
    ],
)
@pytest.mark.parametrize("change", ["deleted", "overwritten"])
async def test_git_revision_keeps_working_copy_before_replacement(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], args: tuple[str, ...], change: str
) -> None:
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    target = repo / "run.sh"
    original = b"#!/bin/sh\r\nexit 0\r\n"

    def prepare() -> None:
        (repo / ".gitattributes").write_bytes(b"*.sh text eol=crlf\n")
        (repo / "sub").mkdir()
        (repo / "sub/keep").touch()
        if change == "overwritten":
            target.write_bytes(b"old\r\n")
        _git(repo, "add", ".")
        _git(repo, "commit", "-m", "base")
        if args[-1] == "sub":
            _git(repo, "branch", "sub")
        if "legacy" in args:
            _git(repo, "branch", "legacy")
        if args[-1].endswith("topic/remote") or args[-1] == "topic/shared":
            _git(repo, "remote", "add", "origin", ".")
            _git(repo, "update-ref", f"refs/remotes/origin/{args[-1].removeprefix('origin/')}", "HEAD")
        if "-" in args or "@{-1}" in args:
            _git(repo, "checkout", "-b", "with-script")
        target.write_bytes(original)
        target.chmod(0o755)
        _git(repo, "add", ".")
        _git(repo, "commit", "-m", "script")
        if "legacy" in args:
            _git(repo, "tag", "legacy")
        if args[-1] == "topic/shared":
            _git(repo, "remote", "add", "backup", ".")
            _git(repo, "update-ref", "refs/remotes/backup/topic/shared", "HEAD")
            _git(repo, "config", "checkout.defaultRemote", "origin")

    await asyncio.to_thread(prepare)
    command = "git " + " ".join("'*.sh'" if arg == "*.sh" else arg for arg in args)
    tracker = await run_and_reopen(repo, command, "git", *args)
    assert target.exists() == (change == "overwritten")
    exports: list[str] = []
    await asyncio.to_thread(tracker.rollback_turns, {1}, recovery_paths=exports)
    if change == "deleted":
        assert target.read_bytes() == original
        if not get_platform().is_windows:
            assert target.stat().st_mode & 0o777 == 0o755
    else:
        # A normalized Git blob cannot establish the origin of CRLF output.
        assert target.read_bytes() == original or any(
            p.read_bytes() == original for folder in exports for p in Path(folder).glob("[0-9]*")
        )


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell wildcard expansion")
@pytest.mark.parametrize("order", ["git-first", "git-last"])
async def test_mixed_removals_share_budget_and_keep_worktree_bytes(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], order: str
) -> None:
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    (repo / "scripts").mkdir()
    (repo / ".gitattributes").write_bytes(b"*.sh text eol=crlf\n")
    scripts = (repo / "scripts/run.sh", repo / "top.sh")
    for script in scripts:
        script.write_bytes(b"#!/bin/sh\r\n")
        script.chmod(0o755)
    await asyncio.to_thread(_git, repo, "add", ".")
    await asyncio.to_thread(_git, repo, "commit", "-m", "scripts")
    command = "git rm -r scripts && rm *.sh" if order == "git-first" else "rm *.sh && git rm -r scripts"
    tracker = await run_and_reopen(repo, command)
    assert all(not script.exists() for script in scripts)
    await asyncio.to_thread(tracker.rollback_turns, {1})
    for script in scripts:
        assert script.read_bytes() == b"#!/bin/sh\r\n"
        assert script.stat().st_mode & 0o777 == 0o755


@pytest.mark.parametrize(
    "command",
    [
        "git reset --soft HEAD~1",
        "git restore --staged -s HEAD~1 .",
        "git checkout -- file",
        "git checkout -b topic",
        "git switch -c new",
        "git checkout -- -",
    ],
)
def test_skip_git_revision_probe_for_index_or_file_operands(tmp_path: Path, command: str) -> None:
    (tmp_path / "file").touch()
    evidence = ShellEvidence()
    ShellMutationDetector.inspect_command(command, str(tmp_path), evidence=evidence)
    assert not evidence.git_revisions


def test_git_revision_probe_skips_plain_checkout_path(tmp_path: Path, git_repo_factory: Callable[[Path], Path]) -> None:
    repo = git_repo_factory(tmp_path / "repo")
    (repo / "file").touch()
    (repo / "second").touch()
    _git(repo, "add", "file", "second")
    _git(repo, "commit", "-m", "base")
    evidence = ShellEvidence()
    ShellMutationDetector.inspect_command("git checkout file", str(repo), evidence=evidence)
    assert git_calibrator.git_worktree_targets({}, evidence.git_revisions, 1, str(repo)) == ([], False)
    (repo / "file").unlink()
    evidence = ShellEvidence()
    ShellMutationDetector.inspect_command("git checkout file second", str(repo), evidence=evidence)
    assert git_calibrator.git_worktree_targets({}, evidence.git_revisions, 1, str(repo)) == ([], False)
    evidence = ShellEvidence()
    ShellMutationDetector.inspect_command("git checkout file", str(repo), evidence=evidence)
    assert git_calibrator.git_worktree_targets({}, evidence.git_revisions, 1, str(repo)) == ([], False)


def test_git_revision_probe_stays_inside_workspace_and_budget(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path]
) -> None:
    repo = git_repo_factory(tmp_path / "repo")
    workspace = repo / "app"
    (workspace / "sub").mkdir(parents=True)
    (workspace / "sub/keep").touch()
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "base")
    for path in (repo / "outside", workspace / "first", workspace / "sub/second"):
        path.touch()
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "added")
    evidence = ShellEvidence()
    ShellMutationDetector.inspect_command("git -C sub reset --hard HEAD~1", str(workspace), evidence=evidence)
    for limit in (1, 2):
        paths, limited = git_calibrator.git_worktree_targets({}, evidence.git_revisions, limit, str(workspace))
        assert paths == [str(workspace / "first"), str(workspace / "sub/second")][:limit]
        assert limited == (limit == 1)


@pytest.mark.parametrize(
    ("operation", "options", "spec"),
    [
        ("restore", (), "app/[id]/page.tsx"),
        ("checkout", ("--literal-pathspecs",), "app/[id]/page.tsx"),
        ("restore", ("--noglob-pathspecs",), "app/[id]/page.tsx"),
        ("restore", (), ":(literal)app/[id]/page.tsx"),
        ("checkout", ("-C", "app"), ":(top,literal)app/[id]/page.tsx"),
        ("restore", ("-C", "app"), ":/app/[id]/page.tsx"),
        ("restore", ("--icase-pathspecs",), ":(literal)app/[id]/page.tsx"),
    ],
)
async def test_git_restore_saves_only_named_ignored_route(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], operation: str, options: tuple[str, ...], spec: str
) -> None:
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    target = repo / "app/[id]/page.tsx"
    other = repo / "app/i/page.tsx"

    def prepare() -> None:
        for path in (target, other):
            path.parent.mkdir(parents=True)
            path.write_bytes(b"committed")
        _git(repo, "add", "app")
        _git(repo, "commit", "-m", "base")
        _git(repo, "rm", "-r", "app")
        (repo / ".gitignore").write_bytes(b"app/\n")
        _git(repo, "add", ".gitignore")
        _git(repo, "commit", "-m", "removed")
        for path, data in ((target, b"draft"), (other, b"other draft")):
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)

    await asyncio.to_thread(prepare)
    if "--icase-pathspecs" in options and target.with_name("PAGE.tsx").exists():
        spec = spec.replace("page.tsx", "PAGE.tsx")
    source = ("restore", "-s") if operation == "restore" else ("checkout",)
    args = ("git", *options, *source, "HEAD~1", "--")
    tracker = await run_and_reopen(repo, " ".join(args) + f' "{spec}"', *args, spec)
    assert target.read_bytes() == b"committed"
    assert not tracker.store.blob_exists(SnapshotStore.content_hash(b"other draft"))
    exports: list[str] = []
    await asyncio.to_thread(tracker.rollback_turns, {1}, recovery_paths=exports)
    assert target.read_bytes() == b"draft" or any(
        p.read_bytes() == b"draft" for folder in exports for p in Path(folder).glob("[0-9]*")
    )


@pytest.mark.parametrize(
    ("kind", "command"),
    [(kind, command) for kind in ("ignored", "untracked", "staged") for command in ("restore", "checkout")]
    + [("ignored", "reset"), ("ignored", "wildcard"), ("ignored", "directory")],
)
async def test_git_revision_probe_for_local_file_absent_from_head(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path], kind: str, command: str
) -> None:
    repo = await asyncio.to_thread(git_repo_factory, tmp_path / "repo")
    target = repo / "note"

    def prepare() -> None:
        target.write_bytes(b"committed")
        _git(repo, "add", "note")
        _git(repo, "commit", "-m", "base")
        _git(repo, "rm", "note")
        if kind == "ignored":
            (repo / ".gitignore").write_bytes(b"note\n")
            _git(repo, "add", ".gitignore")
        _git(repo, "commit", "-m", "removed")
        target.write_bytes(b"draft")
        if kind == "staged":
            _git(repo, "add", "note")

    await asyncio.to_thread(prepare)
    args = {
        "restore": ("restore", "-s", "HEAD~1", "--", "note"),
        "checkout": ("checkout", "HEAD~1", "note"),
        "reset": ("reset", "--hard", "HEAD~1"),
        "wildcard": ("restore", "-s", "HEAD~1", "--", "n*"),
        "directory": ("restore", "-s", "HEAD~1", "--", "."),
    }[command]
    shell = "git " + " ".join(args).replace("n*", "'n*'")
    tracker = await run_and_reopen(repo, shell, "git", *args)
    assert target.read_bytes() == b"committed"
    if command in ("reset", "wildcard", "directory"):
        # No implicit bulk capture of ignored contents.
        assert not tracker.store.blob_exists(SnapshotStore.content_hash(b"draft"))
        return
    exports: list[str] = []
    await asyncio.to_thread(tracker.rollback_turns, {1}, recovery_paths=exports)
    assert target.read_bytes() == b"draft" or any(
        p.read_bytes() == b"draft" for folder in exports for p in Path(folder).glob("[0-9]*")
    )
