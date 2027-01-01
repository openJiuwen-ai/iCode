# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for SnapshotStore save/restore semantics, including the symlink snapshot family."""

from __future__ import annotations

import asyncio
import dataclasses
import json
import os
import subprocess
from collections.abc import Callable
from pathlib import Path
from types import ModuleType

import pytest

from chrys.foundation.models.mutation_scope import WorkflowRunScope
from chrys.foundation.platform import get_platform
from chrys.service.mutations import store as mutation_store
from chrys.service.mutations.pipeline import finalize_mutation_tracking, prepare_mutation_tracking
from chrys.service.mutations.store import SnapshotStore
from chrys.service.mutations.tracker import MutationTracker
from chrys.service.mutations.types import FileSnapshot, RestoreOutcome, RestoreResult
from tests.service.mutations.shell_capture import run_and_reopen


class TestSnapshotStore:
    """SnapshotStore blob persistence and restore."""

    def test_save_and_read_content(self, tmp_path: Path) -> None:
        f = tmp_path / "test.txt"
        f.write_text("hello world", encoding="utf-8")

        store = SnapshotStore(tmp_path)
        snap = store.save(str(f), period_index=1)
        assert snap.existed is True
        assert snap.content_hash is not None
        assert snap.size == len(b"hello world")

        content = store.read_content(snap)
        assert content == b"hello world"

    def test_save_nonexistent_file(self, tmp_path: Path) -> None:
        store = SnapshotStore(tmp_path)
        snap = store.save(str(tmp_path / "nope.txt"), period_index=1)
        assert snap.existed is False
        assert snap.content_hash is None
        assert store.read_content(snap) is None

    @pytest.mark.parametrize("original", [None, b"original"])
    def test_rechecks_parent_before_unconditional_restore(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, original: bytes | None
    ) -> None:
        parent = tmp_path / "work"
        parent.mkdir()
        target = parent / "note"
        if original is not None:
            target.write_bytes(original)
        store = SnapshotStore(tmp_path / "session")
        snap = store.save(str(target), 1)
        target.write_bytes(b"agent")
        old = tmp_path / "moved"
        check = mutation_store.restore_parent_unchanged

        def swap_after_check(path, expected=None):
            eligible = check(path, expected)
            if not old.exists():
                assert eligible
                parent.rename(old)
                parent.mkdir()
                target.write_bytes(b"peer")
            return eligible

        monkeypatch.setattr(mutation_store, "restore_parent_unchanged", swap_after_check)
        result = store.restore(snap)
        assert target.read_bytes() == b"peer"
        assert (old / "note").read_bytes() == b"agent"
        assert result.outcome is RestoreOutcome.FAILED

    @pytest.mark.parametrize("hard_link", [True, False])
    def test_rechecks_links_before_in_place_restore(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, hard_link: bool
    ) -> None:
        from tests.support.symlinks import symlink_or_skip

        target = tmp_path / "note"
        peer = tmp_path / "peer"
        target.write_bytes(b"old")
        store = SnapshotStore(tmp_path / "session")
        snap = store.save(str(target), 1)
        target.write_bytes(b"new")
        read = Path.read_bytes

        def link_after_comparison(path: Path) -> bytes:
            data = read(path)
            if path == target:
                if hard_link:
                    peer.hardlink_to(target)
                else:
                    peer.write_bytes(b"new")
                    target.unlink()
                    symlink_or_skip(target, peer)
            return data

        with monkeypatch.context() as patch:
            patch.setattr(Path, "read_bytes", link_after_comparison)
            result = store.restore(snap)
        assert peer.read_bytes() == b"new"
        assert result.outcome is RestoreOutcome.FAILED

    def test_restore_existing_file(self, tmp_path: Path) -> None:
        f = tmp_path / "restore_me.txt"
        f.write_text("original", encoding="utf-8")

        store = SnapshotStore(tmp_path)
        snap = store.save(str(f), period_index=1)

        f.write_text("overwritten", encoding="utf-8")
        assert store.restore(snap).ok
        assert f.read_text(encoding="utf-8") == "original"

    @pytest.mark.skipif(get_platform().is_windows, reason="symlinks require privileges on Windows")
    def test_symlink_snapshot_restores_link_not_file(self, tmp_path: Path) -> None:
        """A symlink is snapshotted as itself (target text, the Git blob
        representation) and restored as a link — never materialized as a
        regular file."""
        dest = tmp_path / "dest.txt"
        dest.write_text("dest content", encoding="utf-8")
        link = tmp_path / "link"
        link.symlink_to(dest)

        store = SnapshotStore(tmp_path / "session")
        snap = store.save(str(link), period_index=1)
        assert snap.existed is True
        assert snap.is_symlink is True
        assert snap.symlink_target_is_dir is False
        assert store.read_content(snap) == os.fsencode(str(dest))
        assert FileSnapshot.from_dict(snap.to_dict()).is_symlink is True

        other = tmp_path / "other.txt"
        other.write_text("other", encoding="utf-8")
        link.unlink()
        link.symlink_to(other)
        assert store.restore(snap).ok
        assert link.is_symlink()
        assert os.readlink(link) == str(dest)
        assert dest.read_text(encoding="utf-8") == "dest content"

    @pytest.mark.skipif(get_platform().is_windows, reason="symlinks require privileges on Windows")
    def test_symlink_snapshot_replaces_regular_file_and_noops_on_match(self, tmp_path: Path) -> None:
        dest = tmp_path / "dest.txt"
        dest.write_text("dest content", encoding="utf-8")
        link = tmp_path / "link"
        link.symlink_to(dest)
        store = SnapshotStore(tmp_path / "session")
        snap = store.save(str(link), period_index=1)

        link.unlink()
        link.write_text("plain file", encoding="utf-8")
        result = store.restore(snap)
        assert result.outcome is RestoreOutcome.APPLIED
        assert link.is_symlink()
        assert os.readlink(link) == str(dest)

        assert store.restore(snap).outcome is RestoreOutcome.NOOP

    @pytest.mark.skipif(get_platform().is_windows, reason="symlinks require privileges on Windows")
    def test_dangling_symlink_snapshot_is_an_existing_entry(self, tmp_path: Path) -> None:
        link = tmp_path / "dangling"
        link.symlink_to(tmp_path / "missing.txt")
        store = SnapshotStore(tmp_path / "session")
        snap = store.save(str(link), period_index=1)
        assert snap.existed is True
        assert snap.is_symlink is True

    @pytest.mark.skipif(get_platform().is_windows, reason="symlinks require privileges on Windows")
    def test_save_blob_hashes_symlink_target_text(self, tmp_path: Path) -> None:
        """The entry's identity is the link: its blob is the target text,
        never the destination's content."""
        dest = tmp_path / "dest.txt"
        dest.write_text("dest content", encoding="utf-8")
        link = tmp_path / "link"
        link.symlink_to(dest)
        store = SnapshotStore(tmp_path / "session")
        result = store.save_blob(str(link))
        assert result.content_hash == SnapshotStore.content_hash(os.fsencode(str(dest)))

    @pytest.mark.skipif(get_platform().is_windows, reason="symlinks require privileges on Windows")
    def test_failed_symlink_restore_preserves_existing_entry(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """A refused link creation (Windows without privilege, filesystem
        without symlink support) reports FAILED with whatever sits at the
        path untouched — the replacement is built at a sibling temp path
        and swapped in only once it exists."""
        dest = tmp_path / "dest.txt"
        dest.write_text("dest content", encoding="utf-8")
        link = tmp_path / "link"
        link.symlink_to(dest)
        store = SnapshotStore(tmp_path / "session")
        snap = store.save(str(link), period_index=1)

        link.unlink()
        link.write_text("survivor", encoding="utf-8")

        def _refuse(*args: object, **kwargs: object) -> None:
            raise OSError("symlink creation refused")

        monkeypatch.setattr(os, "symlink", _refuse)
        result = store.restore(snap)
        assert result.outcome is RestoreOutcome.FAILED
        assert not link.is_symlink()
        assert link.read_text(encoding="utf-8") == "survivor"
        assert not list(tmp_path.glob(".link.*"))

    @pytest.mark.skipif(get_platform().is_windows, reason="symlinks require privileges on Windows")
    def test_directory_symlink_snapshot_persists_target_type(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """Windows needs ``target_is_directory`` to recreate a directory
        link; the snapshot persists the kind and restore forwards it."""
        folder = tmp_path / "folder"
        folder.mkdir()
        link = tmp_path / "dirlink"
        link.symlink_to(folder, target_is_directory=True)
        store = SnapshotStore(tmp_path / "session")
        snap = store.save(str(link), period_index=1)
        assert snap.is_symlink is True
        assert snap.symlink_target_is_dir is True
        assert FileSnapshot.from_dict(snap.to_dict()).symlink_target_is_dir is True

        link.unlink()
        real_symlink = os.symlink
        forwarded: dict[str, bool] = {}

        def _spy(src: str, dst: str, target_is_directory: bool = False, *, dir_fd: int | None = None) -> None:
            forwarded["target_is_directory"] = target_is_directory
            real_symlink(src, dst, dir_fd=dir_fd)

        monkeypatch.setattr(os, "symlink", _spy)
        assert store.restore(snap).ok
        assert forwarded["target_is_directory"] is True
        assert link.is_symlink()
        assert os.readlink(link) == str(folder)

    @pytest.mark.skipif(get_platform().is_windows, reason="symlinks require privileges on Windows")
    def test_symlink_restore_verifies_recorded_link_kind(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        """The kind participates in NOOP only where links are typed:
        POSIX links are untyped, so a matching text is NOOP regardless
        of the recorded kind — rebuilding could not change anything.
        Where links are typed (simulated), a mismatched kind rebuilds,
        a matching or unprovable kind NOOPs, and rebuilding with an
        unprovable kind infers it from what the target resolves to."""
        dest = tmp_path / "dest.txt"
        dest.write_text("dest content", encoding="utf-8")
        link = tmp_path / "link"
        link.symlink_to(dest)
        store = SnapshotStore(tmp_path / "session")
        snap = store.save(str(link), period_index=1)
        assert snap.symlink_target_is_dir is False

        mismatch = dataclasses.replace(snap, symlink_target_is_dir=True)
        assert store.restore(mismatch).outcome is RestoreOutcome.NOOP

        # Simulate a typed-link platform for the middle phase only — the
        # context manager takes the patch back out at the end of the block so
        # the last phase runs against the real (POSIX, untyped) probe again.
        with pytest.MonkeyPatch.context() as typed_links:
            typed_links.setattr(mutation_store, "on_disk_link_kind", lambda path: False)
            result = store.restore(mismatch)
            assert result.outcome is RestoreOutcome.APPLIED
            assert link.is_symlink()
            assert os.readlink(link) == str(dest)
            assert store.restore(snap).outcome is RestoreOutcome.NOOP
            unknown = dataclasses.replace(snap, symlink_target_is_dir=None)
            assert store.restore(unknown).outcome is RestoreOutcome.NOOP

        folder = tmp_path / "folder"
        folder.mkdir()
        dlink = tmp_path / "dlink"
        dlink.symlink_to(folder, target_is_directory=True)
        dsnap = dataclasses.replace(store.save(str(dlink), period_index=1), symlink_target_is_dir=None)
        dlink.unlink()
        real_symlink = os.symlink
        forwarded: dict[str, bool] = {}

        def _spy(src: str, dst: str, target_is_directory: bool = False, *, dir_fd: int | None = None) -> None:
            forwarded["target_is_directory"] = target_is_directory
            real_symlink(src, dst, dir_fd=dir_fd)

        monkeypatch.setattr(os, "symlink", _spy)
        assert store.restore(dsnap).ok
        assert forwarded["target_is_directory"] is True

    @pytest.mark.skipif(get_platform().is_windows, reason="symlinks require privileges on Windows")
    def test_symlink_restore_spares_unrelated_sibling_entries(self, tmp_path: Path) -> None:
        """The swap must never claim a name it did not create: a user
        entry that happens to sit at a would-be temporary name survives
        the restore untouched."""
        dest = tmp_path / "dest.txt"
        dest.write_text("dest content", encoding="utf-8")
        link = tmp_path / "link"
        link.symlink_to(dest)
        store = SnapshotStore(tmp_path / "session")
        snap = store.save(str(link), period_index=1)

        bystander = tmp_path / ".link.chrys-link-tmp"
        bystander.write_text("user data", encoding="utf-8")
        other = tmp_path / "other.txt"
        other.write_text("other", encoding="utf-8")
        link.unlink()
        link.symlink_to(other)

        assert store.restore(snap).outcome is RestoreOutcome.APPLIED
        assert os.readlink(link) == str(dest)
        assert bystander.read_text(encoding="utf-8") == "user data"
        assert not list(tmp_path.glob(".link.*.chrys-link-tmp"))

    def test_restore_deletes_created_file(self, tmp_path: Path) -> None:
        f = tmp_path / "created_later.txt"

        store = SnapshotStore(tmp_path)
        snap = store.save(str(f), period_index=1)  # existed=False
        assert snap.existed is False

        f.write_text("I was created", encoding="utf-8")
        assert store.restore(snap).ok
        assert not f.exists()

    # -------- Revert edge cases --------
    #
    # Contract reminder: revert is unconditional — each selected file
    # is forced to the snapshot's pre-turn state.  The user has
    # already reviewed the target state in the rollback modal's diff
    # view and consented by leaving the path checked.  See
    # ``SnapshotStore.restore`` docstring for the full rationale.

    def test_restore_recreates_missing_file(self, tmp_path: Path) -> None:
        """Case 1: snapshot says restore-content but file is missing → APPLIED.

        User explicitly kept this path checked in the modal, so we
        recreate it.  If they wanted it gone, they'd have de-selected.
        """
        f = tmp_path / "was_here.txt"
        f.write_text("original", encoding="utf-8")
        store = SnapshotStore(tmp_path)
        snap = store.save(str(f), period_index=1)

        f.unlink()
        assert not f.exists()

        result = store.restore(snap)
        assert result.outcome is RestoreOutcome.APPLIED
        assert f.read_text(encoding="utf-8") == "original"

    def test_restore_overwrites_divergent_content(self, tmp_path: Path) -> None:
        """Case 2: file exists with unrelated content → APPLIED, overwritten.

        Matches the agreed "what the diff view shows IS what you get"
        contract — the user's checkbox IS the consent.
        """
        f = tmp_path / "conflict.txt"
        f.write_text("original", encoding="utf-8")
        store = SnapshotStore(tmp_path)
        snap = store.save(str(f), period_index=1)

        f.write_text("manual edit", encoding="utf-8")
        result = store.restore(snap)
        assert result.outcome is RestoreOutcome.APPLIED
        assert f.read_text(encoding="utf-8") == "original"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("command", ["rm sub/a", "mv sub/a b", "mv sub/deep/a b", "mv sub/deep elsewhere"])
@pytest.mark.parametrize("stale", [False, True])
@pytest.mark.parametrize("workflow", [False, True])
async def test_replaced_real_parent_never_receives_backup(
    tmp_path: Path, command: str, stale: bool, workflow: bool
) -> None:
    root = tmp_path / "repo"
    parent = root / "sub"
    source = parent / ("deep/a" if "sub/deep" in command else "a")
    source.parent.mkdir(parents=True)
    source.write_bytes(b"private")
    tracker = await run_and_reopen(root, command, workflow=workflow)

    def plan_now():
        return (
            tracker.get_rollback_plan_for_periods({WorkflowRunScope("run")})
            if workflow
            else tracker.get_rollback_plan()
        )

    plan = plan_now() if stale else None
    parent.rename(root / "moved")
    parent.mkdir()
    if plan is None:
        plan = plan_now()
        assert str(source) not in plan.paths
    recovery = []
    if workflow:
        results = tracker.restore_files(plan, recovery_paths=recovery)
    else:
        results = tracker.rollback_turns({1}, plan=plan, recovery_paths=recovery)
    assert not source.exists()
    assert not any(r.ok and r.path == str(source) for r in results)
    if command.startswith("mv"):
        landing = root / ("elsewhere/a" if command.endswith(" elsewhere") else "b")
        assert landing.read_bytes() == b"private"
    assert any(
        (Path(folder) / key).read_bytes() == b"private"
        for folder in recovery
        for key, item in json.loads((Path(folder) / "index.json").read_bytes()).items()
        if item["path"] == str(source)
    )


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
async def test_recreated_parent_shared_by_restored_siblings(tmp_path: Path) -> None:
    root = tmp_path / "repo"
    parent = root / "sub"
    parent.mkdir(parents=True)
    for name in ("a", "b"):
        (parent / name).write_bytes(name.encode())
    tracker = await run_and_reopen(root, "mv sub moved")
    results = tracker.rollback_turns({1})
    assert results and all(r.ok for r in results)
    assert [(parent / name).read_bytes() for name in ("a", "b")] == [b"a", b"b"]


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX permissions")
@pytest.mark.parametrize(
    ("mode", "current", "linked", "expected"),
    [
        (0o600, None, False, 0o600),
        (0o700, None, False, 0o700),
        (None, None, False, 0o600),
        (0o644, 0o600, True, 0o600),
        (0o600, 0o644, False, 0o600),
        (0o644, 0o600, False, 0o600),
    ],
)
def test_restore_does_not_expand_access(
    tmp_path: Path, mode: int | None, current: int | None, linked: bool, expected: int
) -> None:
    path = tmp_path / "private"
    path.write_bytes(b"secret")
    path.chmod(mode or 0o644)
    store = SnapshotStore(tmp_path / "session")
    data = store.save(str(path), 1).to_dict()
    if mode is None:
        data.pop("regular_mode")
    snapshot = FileSnapshot.from_dict(data)
    path.unlink()
    if current is not None:
        path.write_bytes(b"public")
        path.chmod(current)
    if linked:
        (tmp_path / "peer").hardlink_to(path)
    assert store.restore(snapshot).ok
    assert path.read_bytes() == b"secret"
    assert path.stat().st_mode & 0o777 == expected
    if linked:
        assert (tmp_path / "peer").read_bytes() == b"public"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("split", [True, False])
async def test_later_write_in_replacement_parent_does_not_rebind_move_source(tmp_path: Path, split: bool) -> None:
    root = tmp_path / "repo"
    parent = root / "sub"
    parent.mkdir(parents=True)
    source = parent / "a"
    source.write_bytes(b"private")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)

    async def run(command: str, call: str) -> None:
        ctx = await prepare_mutation_tracking(tracker, "shell", {"command": command}, call, True, str(root))
        await asyncio.to_thread(
            subprocess.run, ["/bin/sh", "-c", command], cwd=root, stdin=subprocess.DEVNULL, check=True
        )
        await finalize_mutation_tracking(tracker, ctx, call)

    await run("mv sub/a b", "move")
    parent.rename(root / "previous")
    parent.mkdir()
    if split:
        tracker.start_turn(2)
    await run("printf later > sub/a", "write")
    tracker = MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), tracker.store)
    tracker.rollback_turns({1, 2} if split else {1})
    assert source.read_bytes() == b"later"
    assert (root / "b").read_bytes() == b"private"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
async def test_old_delete_record_cannot_certify_a_replacement_directory(tmp_path: Path) -> None:
    root = tmp_path / "repo"
    parent = root / "sub"
    parent.mkdir(parents=True)
    source = parent / "a"
    source.write_bytes(b"private")
    tracker = await run_and_reopen(root, "rm sub/a")
    data = tracker.serialize()
    for snapshot in data["snapshots"].values():
        snapshot.pop("parent_id", None)
    for turn in data["turns"]:
        for row in turn["mutations"]:
            row.pop("after_parent", None)
    parent.rename(root / "previous")
    parent.mkdir()
    tracker = MutationTracker.deserialize(data, tracker.store)
    assert str(source) not in tracker.get_rollback_plan().paths
    tracker.rollback_turns({1})
    assert not source.exists()


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("workflow", [False, True])
@pytest.mark.parametrize("external", [False, True])
async def test_restored_parent_survives_reload_only_while_still_ours(
    tmp_path: Path, workflow: bool, external: bool
) -> None:
    root = tmp_path / "repo"
    parent = root / "sub"
    parent.mkdir(parents=True)
    first, second = parent / "a", parent / "b"
    first.write_bytes(b"first")
    second.write_bytes(b"private")
    scope = {WorkflowRunScope("run")}
    if workflow:
        tracker = await run_and_reopen(root, "mv sub moved", workflow=True)
        tracker.restore_files(tracker.get_rollback_plan_for_periods(scope), {str(first)})
        assert not second.exists()
    else:
        tracker = await run_and_reopen(root, ("printf edited > sub/b", "mv sub moved"), split_turns=True)
        tracker.rollback_turns({2})
        assert second.read_bytes() == b"edited"
    assert first.read_bytes() == b"first"
    tracker = MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), tracker.store)
    if external:
        parent.rename(root / "ours")
        parent.mkdir()
        if not workflow:
            second.write_bytes(b"edited")
    if workflow:
        tracker.restore_files(tracker.get_rollback_plan_for_periods(scope), {str(second)})
    else:
        tracker.rollback_turns({1})
    if external and workflow:
        assert not second.exists()
    else:
        assert second.read_bytes() == (b"edited" if external else b"private")


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("external", [False, True])
async def test_retry_under_recreated_intermediate_directory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, external: bool
) -> None:
    root = tmp_path / "repo"
    parent = root / "sub"
    deep = parent / "deep"
    deep.mkdir(parents=True)
    (deep / "a").write_bytes(b"first")
    second = parent / "b"
    second.write_bytes(b"private")
    scope = {WorkflowRunScope("run")}
    tracker = await run_and_reopen(root, "mv sub/deep elsewhere && mv sub moved", workflow=True)
    restore = tracker.store.restore

    def fail_second(
        snapshot: FileSnapshot, *, content: bytes | None = None, before_write: Callable[[], None] | None = None
    ) -> RestoreResult:
        if snapshot.path == str(second):
            return RestoreResult(snapshot.path, RestoreOutcome.FAILED, "temporary failure")
        return restore(snapshot, content=content, before_write=before_write)

    with monkeypatch.context() as patch:
        patch.setattr(tracker.store, "restore", fail_second)
        results = tracker.restore_files(tracker.get_rollback_plan_for_periods(scope))
    assert any(row.path == str(second) and row.reason == "temporary failure" for row in results)
    assert (deep / "a").read_bytes() == b"first"
    assert (root / "moved/b").read_bytes() == b"private"
    tracker = MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), tracker.store)
    if external:
        parent.rename(root / "ours")
        parent.mkdir()
    tracker.restore_files(tracker.get_rollback_plan_for_periods(scope))
    if external:
        assert not second.exists()
        assert (root / "moved/b").read_bytes() == b"private"
    else:
        assert second.read_bytes() == b"private"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("external", [False, True])
async def test_intermediate_parent_belongs_to_retained_turn(tmp_path: Path, external: bool) -> None:
    root = tmp_path / "repo"
    parent = root / "sub"
    deep = parent / "deep"
    deep.mkdir(parents=True)
    (deep / "a").write_bytes(b"first")
    second = parent / "b"
    second.write_bytes(b"private")
    tracker = await run_and_reopen(root, ("rm sub/b", "mv sub/deep elsewhere && rmdir sub"), split_turns=True)
    tracker.rollback_turns({2})
    assert (deep / "a").read_bytes() == b"first"
    assert not second.exists()
    tracker = MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), tracker.store)
    if external:
        parent.rename(root / "ours")
        parent.mkdir()
    tracker.rollback_turns({1})
    if external:
        assert not second.exists()
    else:
        assert second.read_bytes() == b"private"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
async def test_recreated_parent_keeps_distinct_directory_histories_separate(tmp_path: Path) -> None:
    root = tmp_path / "repo"
    parent = root / "sub"
    parent.mkdir(parents=True)
    (parent / "x").write_bytes(b"unrelated")
    tracker = await run_and_reopen(root, "rm sub/x")
    parent.rename(root / "old")
    parent.mkdir()
    target = parent / "b"
    target.write_bytes(b"private")
    for turn, command in enumerate(("printf edited > sub/b", "mv sub moved"), start=2):
        tracker.start_turn(turn)
        call = str(turn)
        ctx = await prepare_mutation_tracking(tracker, "shell", {"command": command}, call, True, str(root))
        await asyncio.to_thread(
            subprocess.run, ["/bin/sh", "-c", command], cwd=root, stdin=subprocess.DEVNULL, check=True
        )
        await finalize_mutation_tracking(tracker, ctx, call)
    for turn, expected in [(3, b"edited"), (2, b"private"), (1, b"private")]:
        tracker = MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), tracker.store)
        tracker.rollback_turns({turn})
        assert target.read_bytes() == expected
        assert not (parent / "x").exists()


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("external", [False, True])
async def test_repeated_recreation_uses_current_directory_identity(tmp_path: Path, external: bool) -> None:
    root = tmp_path / "repo"
    parent = root / "sub"
    parent.mkdir(parents=True)
    for name in ("x", "y", "z"):
        (parent / name).write_bytes(name.encode())
    tracker = await run_and_reopen(root, ("rm sub/x", "rm sub/y", "mv sub moved"), split_turns=True)
    tracker.rollback_turns({3})
    assert (parent / "z").read_bytes() == b"z"
    parent.rename(root / "aside")
    tracker = MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), tracker.store)
    tracker.rollback_turns({2})
    assert (parent / "y").read_bytes() == b"y"
    if external:
        parent.rename(root / "second")
        parent.mkdir()
    tracker = MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), tracker.store)
    tracker.rollback_turns({1})
    if external:
        assert not (parent / "x").exists()
    else:
        assert (parent / "x").read_bytes() == b"x"


def test_recovery_keeps_one_copy_per_path_version_and_role(tmp_path: Path) -> None:
    store = SnapshotStore(tmp_path / "session")
    target = tmp_path / "note"
    target.write_bytes(b"old")
    old = store.save(str(target), 1)
    again = store.save(str(target), 2)
    target.write_bytes(b"new")
    new = store.save(str(target), 3)
    group = [old, again, new, dataclasses.replace(old, shell_output=True)]
    directory = store.preserve_swap(group, {})
    index = json.loads((directory / "index.json").read_bytes())
    assert {key: (directory / key).read_bytes() for key in index} == {"0": b"old", "2": b"new", "3": b"old"}
    assert index["0"]["additional_snapshots"] == [again.to_dict()]
    assert index["3"]["shell_output"] is True
    assert store.clear_swap(directory, len(group)) is mutation_store.SwapCleanup.REMOVED
    assert not directory.exists()


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("external", [False, True])
async def test_nested_move_checks_ancestor_between_turns(tmp_path: Path, external: bool) -> None:
    root = tmp_path / "repo"
    sub = root / "sub"
    deep = sub / "deep"
    deep.mkdir(parents=True)
    target = deep / "a"
    target.write_bytes(b"private")
    tracker = await run_and_reopen(root, "rm sub/deep/a")
    if external:
        sub.rename(root / "old")
        deep.mkdir(parents=True)
    target.write_bytes(b"other")
    tracker.start_turn(2)
    command = "mv sub/deep elsewhere"
    ctx = await prepare_mutation_tracking(tracker, "shell", {"command": command}, "2", True, str(root))
    await asyncio.to_thread(subprocess.run, ["/bin/sh", "-c", command], cwd=root, stdin=subprocess.DEVNULL, check=True)
    await finalize_mutation_tracking(tracker, ctx, "2")
    tracker = MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), tracker.store)
    saved = []
    tracker.rollback_turns({1, 2}, recovery_paths=saved)
    recovered = {file.read_bytes() for folder in saved for file in Path(folder).glob("[0-9]*")}
    if external:
        assert not target.exists()
        assert (root / "elsewhere/a").read_bytes() == b"other"
        assert b"private" in recovered
    else:
        assert target.read_bytes() == b"private"
        assert b"other" in recovered


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("remove", ["rm -r dir", "mv dir moved"])
@pytest.mark.parametrize("split", [False, True])
async def test_shell_rebuilt_parent(tmp_path: Path, remove: str, split: bool) -> None:
    root = tmp_path / "repo"
    source = root / "dir/f"
    source.parent.mkdir(parents=True)
    source.write_bytes(b"prior")
    tracker = await run_and_reopen(root, (remove, "mkdir dir && echo new > dir/f"), split_turns=split)
    if split:
        tracker.rollback_turns({2})
        assert not source.exists()
        tracker = MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), tracker.store)
    tracker.rollback_turns({1})
    assert source.read_bytes() == b"prior"
    assert not (root / "moved/f").exists()


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("split", [False, True])
@pytest.mark.parametrize(
    "steps",
    [
        ("mv dir moved", "mkdir dir", "echo new > dir/f"),
        ("mv dir moved", "mv other dir", "echo new > dir/f"),
        ("echo first > dir/f", "mv dir moved", "mkdir dir && echo new > dir/f"),
        ("mv dir moved", "mkdir dir && echo new > dir/f", "mv dir next", "mkdir dir && echo last > dir/f"),
    ],
)
async def test_observed_parent_transitions(tmp_path: Path, split: bool, steps: tuple[str, ...]) -> None:
    root = tmp_path / "repo"
    source = root / "dir/f"
    source.parent.mkdir(parents=True)
    source.write_bytes(b"prior")
    (root / "other").mkdir()
    (root / "other/keep").write_bytes(b"unrelated")
    tracker = await run_and_reopen(root, steps, split_turns=split)
    for turn in range(len(steps) if split else 1, 0, -1):
        tracker.rollback_turns({turn})
        tracker = MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), tracker.store)
    assert source.read_bytes() == b"prior"
    assert (root / "other/keep").read_bytes() == b"unrelated"
    assert not (root / "moved/f").exists()
    assert not (root / "next/f").exists()


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("when", ["between", "after", "preview"])
async def test_external_parent_is_not_owned_by_a_later_write(tmp_path: Path, when: str) -> None:
    root = tmp_path / "repo"
    source = root / "dir/f"
    source.parent.mkdir(parents=True)
    source.write_bytes(b"private")
    tracker = await run_and_reopen(root, "mv dir moved")
    if when == "between":
        source.parent.mkdir()
    tracker.start_turn(2)
    command = "mkdir -p dir && echo new > dir/f"
    ctx = await prepare_mutation_tracking(tracker, "shell", {"command": command}, "2", True, str(root))
    await asyncio.to_thread(subprocess.run, ["/bin/sh", "-ec", command], cwd=root, stdin=subprocess.DEVNULL, check=True)
    await finalize_mutation_tracking(tracker, ctx, "2")
    tracker = MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), tracker.store)
    plan = tracker.get_rollback_plan(2) if when == "preview" else None
    if when != "between":
        source.parent.rename(root / "replaced")
        source.parent.mkdir()
        source.write_bytes(b"new\n")
    tracker.rollback_turns({1, 2}, plan=plan)
    assert source.read_bytes() == b"new\n"
    assert (root / "moved/f").read_bytes() == b"private"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("operation", ["rm -r dir", "mv dir moved", "mv Dir moved"])
@pytest.mark.parametrize("scope", ["same", "split", "workflow"])
@pytest.mark.parametrize("external", [False, True])
async def test_parent_continuity_survives_absence(tmp_path: Path, operation: str, scope: str, external: bool) -> None:
    root = tmp_path / "repo"
    directory = root / "dir"
    directory.mkdir(parents=True)
    if "Dir" in operation and (not (root / "Dir").exists() or not directory.samefile(root / "Dir")):
        pytest.skip("requires a case-insensitive directory")
    source = directory / "f"
    source.write_bytes(b"prior")
    note = root / "note"
    note.write_bytes(b"independent")
    workflow = scope == "workflow"
    tracker = await run_and_reopen(root, "echo first > dir/f && echo changed > note", workflow=workflow)
    if external:
        directory.rename(root / "held")
        directory.mkdir()
        source.write_bytes(b"external")
    if scope == "split":
        tracker.start_turn(2)
    ctx = await prepare_mutation_tracking(tracker, "shell", {"command": operation}, "2", True, str(root))
    await asyncio.to_thread(
        subprocess.run, ["/bin/sh", "-ec", operation], cwd=root, stdin=subprocess.DEVNULL, check=True
    )
    await finalize_mutation_tracking(tracker, ctx, "2")
    tracker = MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), tracker.store)
    plan = (
        tracker.get_rollback_plan_for_periods({WorkflowRunScope("run")}) if workflow else tracker.get_rollback_plan(2)
    )
    assert (str(source) in plan.paths) is not external
    recovery = []
    if workflow:
        tracker.restore_files(plan, recovery_paths=recovery)
    else:
        tracker.rollback_turns({1, 2}, plan=plan, recovery_paths=recovery)
    assert note.read_bytes() == b"independent"
    if external:
        assert not source.exists()
        assert (root / "held/f").read_bytes() == b"first\n"
        saved = {file.read_bytes() for folder in recovery for file in Path(folder).glob("[0-9]*")}
        assert b"prior" in saved
        assert b"external" in saved or (root / "moved/f").read_bytes() == b"external"
    else:
        assert source.read_bytes() == b"prior"
        assert not (root / "moved/f").exists()


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX permissions")
@pytest.mark.parametrize("workflow", [False, True])
@pytest.mark.parametrize("case", ["directory", "nested", "symlink", "failure"])
async def test_recreated_directories_are_private(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, workflow: bool, case: str
) -> None:
    from chrys.service.mutations import path_identity

    work = tmp_path / "work"
    parent = work / "B"
    directory = parent if case == "directory" else parent / "nested"
    directory.mkdir(parents=True)
    work.chmod(0o755)
    parent.chmod(0o750)
    directory.chmod(0o700)
    target = directory / "x"
    if case == "symlink":
        target.symlink_to("missing")
    else:
        target.write_bytes(b"private")
        target.chmod(0o644)
    cmd = "mv B C" if case == "directory" else "mv B/nested/x out && rmdir B/nested B"
    tracker = await run_and_reopen(tmp_path, "cd work && " + cmd, workflow=workflow)
    plan = tracker.get_rollback_plan_for_periods({WorkflowRunScope("run")}) if workflow else tracker.get_rollback_plan()

    created: list[tuple[str, int]] = []

    def mkdir(path: str, mode: int = 0o777) -> None:
        created.append((path, mode))
        if case == "failure" and path == str(directory):
            raise PermissionError("injected mkdir failure")
        os.mkdir(path, mode)

    shadow = ModuleType("os")
    shadow.__dict__.update(vars(os), mkdir=mkdir)
    monkeypatch.setattr(path_identity, "os", shadow)
    results = tracker.restore_files(plan) if workflow else tracker.rollback_turns({1}, plan=plan)
    assert work.stat().st_mode & 0o777 == 0o755
    assert created and all(mode == 0o700 for _, mode in created)
    if case == "failure":
        assert any(not r.ok for r in results)
        assert (work / "out").read_bytes() == b"private"
        return
    assert results and all(r.ok for r in results)
    assert directory.stat().st_mode & 0o777 == parent.stat().st_mode & 0o777 == 0o700
    if case == "symlink":
        assert os.readlink(target) == "missing"
    else:
        assert target.read_bytes() == b"private"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX permissions")
@pytest.mark.parametrize("workflow", [False, True])
@pytest.mark.parametrize("command", ["chmod 644 B/x && echo changed > B/x", "cp -p public B/x"])
@pytest.mark.parametrize(
    "case", ["full", "partial", "extra", "substitute", "fail", "edit", "mode", "anchor", "staged_anchor", "probe_edit"]
)
async def test_restrictive_hardlink_restore(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, workflow: bool, command: str, case: str
) -> None:
    root = tmp_path / "repo"
    directory = root / "B"
    directory.mkdir(parents=True)
    x, y = directory / "x", directory / "y"
    x.write_bytes(b"private")
    x.chmod(0o600)
    y.hardlink_to(x)
    public = root / "public"
    public.write_bytes(b"public")
    public.chmod(0o644)
    tracker = await run_and_reopen(root, command, workflow=workflow)
    scope = {WorkflowRunScope("run")}
    plan = tracker.get_rollback_plan_for_periods(scope) if workflow else tracker.get_rollback_plan()
    assert plan.paths == {str(x), str(y)}
    initial = x.read_bytes()
    assert x.samefile(y) and x.stat().st_mode & 0o777 == 0o644
    external = directory / "external"
    if case == "extra":
        external.hardlink_to(x)
    if case == "substitute":
        y.rename(external)
        y.write_bytes(initial)

    installed: list[Path] = []
    replace = mutation_store.replace_with_retry

    def install(src: str | Path, dst: Path, *, before_write: Callable[[], None] | None = None) -> None:
        if installed and case == "staged_anchor":
            installed[0].write_bytes(b"user")
        if installed and case == "fail":
            raise OSError("injected second replacement failure")
        replace(src, dst, before_write=before_write)
        installed.append(dst)
        if len(installed) == 1:
            other = x if dst == y else y
            if case == "edit":
                other.write_bytes(b"user")
            elif case == "mode":
                other.chmod(0o400)
            elif case == "anchor":
                dst.write_bytes(b"user")

    probe = tracker.store.probe

    def edit_during_probe(path: str):
        if installed and Path(path) == installed[0] and any(directory.glob("*.chrys-link-tmp")):
            (x if installed[0] == y else y).write_bytes(b"user")
        return probe(path)

    selection = {str(x)} if case == "partial" else None
    confirmed = None
    if case == "full":
        from chrys.service.mutations.rollback_preview import FileEvidence
        from chrys.service.mutations.store import ConfirmedEntry, entry_version

        if workflow:
            confirmed = {p: ConfirmedEntry(entry_version(p), tracker.store.probe(p)) for p, _ in plan.entries}
        else:
            evidence, _ = FileEvidence.capture(tracker, plan)
            plan = evidence.guard_writes(plan)
    with x.open("rb") as old, monkeypatch.context() as patch:
        if case == "probe_edit":
            patch.setattr(tracker.store, "probe", edit_during_probe)
        patch.setattr(mutation_store, "replace_with_retry", install)
        results = (
            tracker.restore_files(plan, selection, confirmed_versions=confirmed)
            if workflow
            else tracker.rollback_turns({1}, plan=plan, only_paths=selection)
        )
        assert old.read() != b"private"
    assert results
    if case in ("extra", "substitute"):
        assert external.read_bytes() == initial and all(not r.ok for r in results)
        return
    assert set(directory.iterdir()) == {x, y}
    if case in ("full", "partial"):
        assert all(r.ok for r in results)
        assert x.read_bytes() == b"private" and x.stat().st_mode & 0o777 == 0o600
        assert x.samefile(y) is (case == "full")
        if case == "partial":
            assert y.read_bytes() == initial and y.stat().st_mode & 0o777 == 0o644
        return
    assert len(installed) == 1 and any(not r.ok for r in results)
    first = installed[0]
    other = x if first == y else y
    assert other.read_bytes() == (b"user" if case in ("edit", "probe_edit") else initial)
    if case == "mode":
        assert other.stat().st_mode & 0o777 == 0o400
    if case in ("anchor", "staged_anchor"):
        assert first.read_bytes() == b"user"
    else:
        assert first.read_bytes() == b"private"
    if workflow:
        tracker = MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), tracker.store)
        retry = tracker.restore_files(tracker.get_rollback_plan_for_periods(scope))
        assert retry and any(not r.ok for r in retry)
        assert other.read_bytes() == (b"user" if case in ("edit", "probe_edit") else initial)


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX mode change triggers staged replacement")
@pytest.mark.parametrize("move", [False, True])
async def test_staged_replacement_rechecks_after_sharing_conflict(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, move: bool
) -> None:
    from chrys.foundation.platform import files
    from tests.support.windows_replace import briefly_locked_rename

    root = tmp_path / "work"
    root.mkdir()
    target = root / "note"
    target.write_bytes(b"private")
    target.chmod(0o600)
    source = root / "source"
    if move:
        source.write_bytes(b"public")
        source.chmod(0o644)
    tracker = await run_and_reopen(root, "mv source note" if move else "chmod 644 note && printf public > note")
    plan = tracker.get_rollback_plan()

    def edit_while_waiting(delay: float) -> None:
        (source if move else target).write_bytes(b"USER")

    attempts = []

    def guarded_replace(src: str | Path, dst: Path, *, before_write: Callable[[], None] | None = None) -> None:
        with monkeypatch.context() as patch:
            held = briefly_locked_rename(patch, failures=1)
            shadow = ModuleType("time")
            shadow.sleep = edit_while_waiting
            patch.setattr(files, "time", shadow)
            try:
                files.replace_with_retry(src, dst, before_write=before_write)
            finally:
                attempts.extend(held.attempts)

    monkeypatch.setattr(mutation_store, "replace_with_retry", guarded_replace)
    results = tracker.restore_files(plan)
    assert attempts == [str(target)]
    assert any(r.path == str(target) and not r.ok for r in results)
    assert (source if move else target).read_bytes() == b"USER"
    if move:
        assert target.read_bytes() == b"public"
    assert set(root.iterdir()) == ({source, target} if move else {target})


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell and permissions")
@pytest.mark.parametrize("workflow", [False, True])
@pytest.mark.parametrize(
    "commands",
    [
        ("printf new > a", "rm a"),
        ("printf new > a", "rm a && printf other > a"),
        ("printf new > a", "rm a && printf new > a"),
        ("rm a b && printf new > a && printf new > b",),
    ],
)
async def test_rollback_split_hardlinks(tmp_path: Path, commands: tuple[str, ...], workflow: bool) -> None:
    root = tmp_path / "work"
    root.mkdir()
    a, b = root / "a", root / "b"
    a.write_bytes(b"private")
    a.chmod(0o600)
    b.hardlink_to(a)
    tracker = await run_and_reopen(root, commands, workflow=workflow)
    assert b.read_bytes() == b"new" and b.stat().st_nlink == 1
    if workflow:
        plan = tracker.get_rollback_plan_for_periods({WorkflowRunScope("run")})
        results = tracker.restore_files(plan)
    else:
        results = tracker.rollback_turns({1}, plan=tracker.get_rollback_plan())
    assert len(results) == 2 and all(result.ok for result in results)
    assert a.read_bytes() == b.read_bytes() == b"private"
    assert a.stat().st_mode & 0o777 == b.stat().st_mode & 0o777 == 0o600
    assert not a.samefile(b)


@pytest.mark.parametrize("preview", [False, True], ids=["direct", "preview"])
@pytest.mark.parametrize(
    "outputs",
    [(b"same", b"same"), (b"shell",), (b"second",), (b"first", b"second"), (b"shell", b"second"), (b"first", b"shell")],
)
def test_mixed_shell_and_file_tool_hardlinks(tmp_path: Path, preview: bool, outputs: tuple[bytes, ...]) -> None:
    from chrys.service.mutations.rollback_preview import FileEvidence
    from chrys.service.mutations.types import MutationOp, MutationSource

    a, b = tmp_path / "a", tmp_path / "b"
    a.write_bytes(b"original")
    b.hardlink_to(a)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    tracker.pre_snapshot([str(a), str(b)])
    a.write_bytes(b"shell")
    for path in (a, b):
        tracker.record(str(path), MutationOp.MODIFY, MutationSource.SHELL, "shell")
    turns = {1}
    for turn, data in enumerate(outputs, start=2):
        tracker.start_turn(turn)
        turns.add(turn)
        path = a if turn == 2 else b
        row = tracker.record(str(path), MutationOp.MODIFY, MutationSource.WRITE_FILE, path.name)
        assert row is not None
        staged = tmp_path / "staged"
        staged.write_bytes(data)
        staged.replace(path)
        tracker.record_after(row, settled=True)
    assert not a.samefile(b)

    tracker = MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), tracker.store)
    plan = tracker.get_rollback_plan_for_turns(turns)
    if preview:
        evidence, visible = FileEvidence.capture(tracker, tracker.preview_rollback(plan, hide_matched=True))
        assert visible and visible.paths == {str(a), str(b)}
    else:
        evidence = FileEvidence.for_direct_writes(tracker, plan, None)
    results = tracker.rollback_turns(turns, plan=evidence.guard_writes(plan))
    assert len(results) == 2 and all(row.changed for row in results)
    assert a.read_bytes() == b.read_bytes() == b"original"


@pytest.mark.parametrize("existing", [False, True], ids=["create", "modify"])
@pytest.mark.parametrize("state", ["absent", "unreadable"])
def test_direct_rollback_requires_observed_shell_output(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, existing: bool, state: str
) -> None:
    from chrys.service.mutations.rollback_preview import FileEvidence
    from chrys.service.mutations.types import ROLLBACK_EDITED_LATER, MutationOp, MutationSource

    path = tmp_path / "note.txt"
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    if existing:
        path.write_bytes(b"original")
        tracker.pre_snapshot([str(path)])
    path.write_bytes(b"shell")
    op = MutationOp.MODIFY if existing else MutationOp.CREATE
    tracker.record(str(path), op, MutationSource.SHELL, "shell")
    plan = tracker.get_rollback_plan()
    if state == "absent":
        path.unlink()
        evidence = FileEvidence.for_direct_writes(tracker, plan, None)
        path.write_bytes(b"shell")
    else:

        def deny_read(path: str) -> None:
            raise PermissionError(path)

        with monkeypatch.context() as patch:
            patch.setattr("chrys.service.mutations.store.entry_version", deny_read)
            evidence = FileEvidence.for_direct_writes(tracker, plan, None)
    (result,) = tracker.rollback_turns({1}, plan=evidence.guard_writes(plan))
    assert not result.ok and result.reason == ROLLBACK_EDITED_LATER.fallback
    assert path.read_bytes() == b"shell"


@pytest.mark.parametrize("change", ["replace", "chmod"])
@pytest.mark.parametrize("preview", [False, True], ids=["direct", "preview"])
@pytest.mark.parametrize("operation", ["create", "modify", "fork_shell", "fork_file"])
def test_rollback_preserves_same_content_edits(tmp_path: Path, change: str, preview: bool, operation: str) -> None:
    from chrys.service.mutations.coordination import guard_inherited_files
    from chrys.service.mutations.rollback_preview import FileEvidence
    from chrys.service.mutations.types import ROLLBACK_EDITED_LATER, MutationOp, MutationSource

    if change == "chmod" and get_platform().is_windows:
        pytest.skip("requires POSIX executable permissions")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    path = tmp_path / "run.sh"
    if operation == "fork_shell":
        # Shell creates are discovered after execution.
        path.write_bytes(b"script")
        row = tracker.record(str(path), MutationOp.CREATE, MutationSource.SHELL, "shell")
    else:
        if operation == "modify":
            path.write_bytes(b"original")
        op = MutationOp.MODIFY if path.exists() else MutationOp.CREATE
        row = tracker.record(str(path), op, MutationSource.WRITE_FILE, "write")
        assert row is not None
        path.write_bytes(b"script")
        tracker.record_after(row, settled=True)
    assert row is not None
    row.inherited = operation.startswith("fork_")
    plan = tracker.get_rollback_plan()
    if preview:
        plan = guard_inherited_files(tracker, plan, "child")
        evidence, _ = FileEvidence.capture(tracker, plan)
    else:
        evidence = FileEvidence.for_direct_writes(tracker, plan, None)
        plan = guard_inherited_files(tracker, plan, "child")

    if change == "replace":
        staged = tmp_path / "save.tmp"
        staged.write_bytes(path.read_bytes())
        staged.replace(path)
    else:
        path.chmod(0o755)
    (result,) = tracker.rollback_turns({1}, plan=evidence.guard_writes(plan))
    assert not result.ok and result.reason == ROLLBACK_EDITED_LATER.fallback
    assert path.read_bytes() == b"script"
    if change == "chmod":
        assert path.stat().st_mode & 0o777 == 0o755


@pytest.mark.parametrize("original", ["absent", "text", "symlink"])
@pytest.mark.parametrize("action", ["direct", "preview", "readable", "directory"])
def test_rollback_after_shell_replaced_file_with_directory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, original: str, action: str
) -> None:
    from chrys.service.mutations.rollback_preview import FileEvidence
    from chrys.service.mutations.types import MutationOp, MutationSource, SnapshotSkipReason
    from tests.support.symlinks import symlink_or_skip

    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    path = tmp_path / "note"
    if original == "symlink":
        symlink_or_skip(path, tmp_path / "target")
    else:
        path.write_bytes(b"before")
    if original == "absent":
        tracker.record(str(path), MutationOp.CREATE, MutationSource.SHELL, "create")
    tracker.pre_snapshot([str(path)])
    path.unlink()
    path.mkdir()
    tracker.record(str(path), MutationOp.MODIFY, MutationSource.SHELL, "mkdir")
    if action != "directory":
        path.rmdir()
        path.write_bytes(b"user")
    original_open = Path.open
    if action in ("direct", "preview"):
        # Simulate a write-only file even when the test runner can bypass mode bits.
        def open_file(self, mode="r", *args, **kwargs):
            if self == path and "r" in mode:
                raise PermissionError(path)
            return original_open(self, mode, *args, **kwargs)

        monkeypatch.setattr(Path, "open", open_file)

    plan = tracker.get_rollback_plan()
    assert plan.endpoints[str(path)].skip is SnapshotSkipReason.UNREADABLE
    if action == "directory" and original == "symlink":
        assert path.is_dir() and not plan.paths
        return
    assert plan.paths == {str(path)}
    if action == "preview":
        assert not tracker.preview_rollback(plan, hide_matched=True).paths
    else:
        evidence = FileEvidence.for_direct_writes(tracker, plan, None)
        (result,) = tracker.rollback_turns({1}, plan=evidence.guard_writes(plan))
        assert not result.ok
        if action == "directory":
            assert path.is_dir() and "directory" in result.reason
            return
    assert not path.is_symlink()
    with original_open(path, "rb") as stream:
        assert stream.read() == b"user"


def _restore_batch(tracker: MutationTracker, mode: str) -> list[RestoreResult]:
    from chrys.service.mutations.rollback_preview import FileEvidence
    from chrys.service.mutations.store import ConfirmedEntry, entry_version

    if mode == "workflow":
        plan = tracker.get_rollback_plan_for_periods({WorkflowRunScope("run")})
        confirmed = {p: ConfirmedEntry(entry_version(p), tracker.store.probe(p)) for p, _ in plan.entries}
        return tracker.restore_files(plan, confirmed_versions=confirmed)
    plan = tracker.get_rollback_plan()
    if mode == "direct":
        evidence = FileEvidence.for_direct_writes(tracker, plan, None)
    else:
        evidence, _ = FileEvidence.capture(tracker, plan)
    return tracker.rollback_turns({1}, plan=evidence.guard_writes(plan))


@pytest.mark.skipif(os.link not in os.supports_follow_symlinks, reason="requires hard links to symlinks")
@pytest.mark.parametrize("mode", ["direct", "preview", "workflow"])
@pytest.mark.parametrize("dangling", [False, True])
@pytest.mark.parametrize("replace_one", [False, True])
def test_rollback_hardlinked_symlinks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mode: str, dangling: bool, replace_one: bool
) -> None:
    from chrys.service.mutations.types import MutationOp, MutationSource
    from tests.support.symlinks import symlink_or_skip

    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    if mode == "workflow":
        tracker.start_workflow_run("run")
    else:
        tracker.start_turn(1)
    target = tmp_path / "target"
    if not dangling:
        target.write_bytes(b"untouched")
    paths = [tmp_path / name for name in ("a", "b", "c")]
    for path in paths:
        path.write_bytes(path.name.encode())
        row = tracker.record(str(path), MutationOp.MODIFY, MutationSource.WRITE_FILE, path.name)
        assert row is not None
        path.write_bytes(b"output")
        tracker.record_after(row, settled=True)
        path.unlink()
        if path == paths[0]:
            symlink_or_skip(path, target)
        else:
            os.link(paths[0], path, follow_symlinks=False)
    assert all(p.is_symlink() and p.lstat().st_nlink == 3 for p in paths)

    restore = store.restore
    replaced = None

    def replace_after_first(snapshot, **kwargs):
        nonlocal replaced
        result = restore(snapshot, **kwargs)
        if replace_one and result.changed and replaced is None:
            replaced = next(p for p in paths if p.is_symlink())
            replaced.unlink()
            symlink_or_skip(replaced, target)
        return result

    monkeypatch.setattr(store, "restore", replace_after_first)
    results = _restore_batch(tracker, mode)
    assert len(results) == 3
    assert {Path(r.path) for r in results if not r.ok} == ({replaced} if replace_one else set())
    for path in paths:
        if path == replaced:
            assert path.is_symlink() and path.readlink() == target
        else:
            assert not path.is_symlink() and path.read_bytes() == path.name.encode()
    assert not target.exists() if dangling else target.read_bytes() == b"untouched"


@pytest.mark.parametrize("mode", ["direct", "preview", "workflow"])
@pytest.mark.parametrize("kind", ["binary", "large", "text"])
@pytest.mark.parametrize("edit", ["none", "replace", "in_place"])
def test_rollback_deduplicated_outputs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mode: str, kind: str, edit: str
) -> None:
    from chrys.service.mutations.store import SnapshotPolicy
    from chrys.service.mutations.types import MutationOp, MutationSource, SnapshotSkipReason

    store = SnapshotStore(tmp_path / "session", policy=SnapshotPolicy(max_file_bytes=128))
    tracker = MutationTracker(store)
    if mode == "workflow":
        tracker.start_workflow_run("run")
    else:
        tracker.start_turn(1)
    paths = [tmp_path / name for name in ("a", "b", "c")]
    generated = {"binary": b"\x89PNG\r\n\x1a\n" + bytes(80), "large": b"x" * 129, "text": b"text"}[kind]
    skip = {"binary": SnapshotSkipReason.BINARY, "large": SnapshotSkipReason.TOO_LARGE}.get(kind)
    for path in paths:
        existing = path != paths[1]
        if existing:
            path.write_bytes(path.name.encode())
        op = MutationOp.MODIFY if existing else MutationOp.CREATE
        row = tracker.record(str(path), op, MutationSource.WRITE_FILE, path.name)
        assert row is not None
        path.write_bytes(generated)
        tracker.record_after(row, settled=True)
        assert row.after_skip == skip
    for path in paths[1:]:
        path.unlink()
        path.hardlink_to(paths[0])

    # A save through either remaining name after the first split changes
    # both. Keep the original size, type and mtime to require a byte check.
    saved = generated[:-1] + b"!"
    restore = store.restore
    edited: list[Path] = []

    def save_after_first(snapshot, *, content=None, before_write=None, confirmed=None):
        result = restore(snapshot, content=content, before_write=before_write, confirmed=confirmed)
        if result.changed and edit != "none" and not edited:
            remaining = [path for path in paths if path != Path(snapshot.path)]
            target = remaining[0]
            if edit == "replace":
                staged = tmp_path / "editor"
                staged.write_bytes(saved)
                staged.replace(target)
                edited.append(target)
            else:
                before = target.stat()
                target.write_bytes(saved)
                os.utime(target, ns=(before.st_atime_ns, before.st_mtime_ns))
                edited.extend(remaining)
        return result

    monkeypatch.setattr(store, "restore", save_after_first)
    results = _restore_batch(tracker, mode)
    assert len(edited) == {"none": 0, "replace": 1, "in_place": 2}[edit]
    assert len(results) == 3 and sum(r.changed for r in results) == 3 - len(edited)
    for path in paths:
        if path in edited:
            assert path.read_bytes() == saved
        elif path == paths[1]:
            assert not path.exists()
        else:
            assert path.read_bytes() == path.name.encode()


@pytest.mark.parametrize("mode", ["direct", "preview", "fork", "editor"])
def test_parallel_file_tools_restore_each_replaced_hardlink(tmp_path: Path, mode: str) -> None:
    from chrys.service.mutations.coordination import guard_inherited_files
    from chrys.service.mutations.rollback_preview import FileEvidence
    from chrys.service.mutations.types import MutationOp, MutationSource

    a, b = tmp_path / "a", tmp_path / "b"
    a.write_bytes(b"original")
    b.hardlink_to(a)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    # Both tools take their pre-images before either publishes its private file.
    writes = [tracker.record(str(p), MutationOp.MODIFY, MutationSource.WRITE_FILE, p.name) for p in (a, b)]
    for row, path, data in zip(writes, (a, b), (b"alpha", b"beta"), strict=True):
        assert row is not None
        staged = tmp_path / "staged"
        staged.write_bytes(data)
        staged.replace(path)
        tracker.record_after(row, settled=True)
        row.inherited = mode == "fork"
    plan = tracker.get_rollback_plan()
    (_, first), (_, second) = plan.entries
    assert first.shared_id is not None and first.shared_id == second.shared_id
    if mode == "direct":
        evidence = FileEvidence.for_direct_writes(tracker, plan, None)
    else:
        plan = guard_inherited_files(tracker, plan, "child")
        evidence, preview = FileEvidence.capture(tracker, tracker.preview_rollback(plan, hide_matched=True))
        assert preview and preview.paths == {str(a), str(b)}
    if mode == "editor":
        b.write_bytes(b"editor")

    rows = tracker.rollback_turns({1}, plan=evidence.guard_writes(plan))
    assert {r.path: r.ok for r in rows} == {str(a): True, str(b): mode != "editor"}
    assert a.read_bytes() == b"original"
    assert b.read_bytes() == (b"editor" if mode == "editor" else b"original")
    assert not a.samefile(b)


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell and permissions")
async def test_same_bytes_do_not_authorize_an_external_hardlink_split(tmp_path: Path) -> None:
    root = tmp_path / "work"
    root.mkdir()
    a, b = root / "a", root / "b"
    a.write_bytes(b"private")
    a.chmod(0o600)
    b.hardlink_to(a)
    tracker = await run_and_reopen(root, "chmod 644 a && printf new > a")
    plan = tracker.get_rollback_plan()
    a.unlink()
    a.write_bytes(b"new")
    a.chmod(0o640)
    results = tracker.rollback_turns({1}, plan=plan)
    assert len(results) == 2 and all(not result.ok for result in results)
    assert a.read_bytes() == b.read_bytes() == b"new"
    assert a.stat().st_mode & 0o777 == 0o640


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("restored", [True, False])
async def test_copy_input_parent_became_file(tmp_path: Path, restored: bool) -> None:
    from chrys.service.mutations.types import ROLLBACK_SOURCE_NOT_RESTORED

    root = tmp_path / "work"
    parent, target = root / "src", root / "note"
    parent.mkdir(parents=True)
    (parent / "input").write_bytes(b"new")
    target.write_bytes(b"old")
    tracker = await run_and_reopen(root, "cp src/input note")
    plan = tracker.get_rollback_plan()
    assert str(target) in plan.live_copies
    parent.rename(root / "moved")
    parent.write_bytes(b"USER")
    if restored:
        target.write_bytes(b"old")
    (result,) = tracker.rollback_turns({1}, plan=plan)
    assert parent.read_bytes() == b"USER"
    assert target.read_bytes() == (b"old" if restored else b"new")
    if restored:
        assert result.outcome is RestoreOutcome.NOOP
    else:
        assert result.outcome is RestoreOutcome.FAILED
        assert result.reason == ROLLBACK_SOURCE_NOT_RESTORED.fallback


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("denied", ["source", "target"])
@pytest.mark.parametrize("late", [False, True])
async def test_copy_unreadable_version(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, denied: str, late: bool
) -> None:
    from chrys.service.mutations import tracker as tracker_module
    from chrys.service.mutations.types import ROLLBACK_EDITED_LATER, ROLLBACK_SOURCE_NOT_RESTORED

    root = tmp_path / "work"
    root.mkdir()
    source, target = root / "input", root / "note"
    source.write_bytes(b"new")
    target.write_bytes(b"old")
    tracker = await run_and_reopen(root, "cp input note")
    plan = tracker.get_rollback_plan()
    blocked = str(source if denied == "source" else target)
    checks = 0

    original_version = tracker_module.entry_version

    def version(path: str) -> tuple[int, ...]:
        nonlocal checks
        if path == blocked:
            checks += 1
            if not late or checks > 1:
                raise PermissionError("injected permission change")
        return original_version(path)

    monkeypatch.setattr(tracker_module, "entry_version", version)
    (result,) = tracker.rollback_turns({1}, plan=plan)
    assert checks == (2 if late else 1)
    assert result.outcome is RestoreOutcome.FAILED
    expected = ROLLBACK_SOURCE_NOT_RESTORED if denied == "source" else ROLLBACK_EDITED_LATER
    assert result.reason == expected.fallback
    assert source.read_bytes() == target.read_bytes() == b"new"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("use_git", [False, True])
@pytest.mark.parametrize("existing", [False, True])
@pytest.mark.parametrize("edit", ["none", "source_probe", "landing_probe", "parent"])
async def test_move_source_must_survive_landing_probe(
    tmp_path: Path,
    git_repo_factory: Callable[[Path], Path],
    monkeypatch: pytest.MonkeyPatch,
    use_git: bool,
    existing: bool,
    edit: str,
) -> None:
    root = tmp_path / "work"
    if use_git:
        await asyncio.to_thread(git_repo_factory, root)
    else:
        root.mkdir()
    directory = root / "dir"
    directory.mkdir()
    source, landing = directory / "a", root / "b"
    source.write_bytes(b"UNIQUE")
    if existing:
        landing.write_bytes(b"prior")
    tracker = await run_and_reopen(root, "mv dir/a b")
    plan = tracker.get_rollback_plan()
    assert plan.move_sources[str(landing)] == (str(source),)
    probe = tracker.store.probe_restoration
    injected = False

    def interleave(
        path: str, digest: str | None, contents: dict[str, bytes] | None, classified: set[str]
    ) -> mutation_store.FileProbe:
        nonlocal injected
        current = probe(path, digest, contents, classified)
        if not injected and source.exists() and path == str(source if edit == "source_probe" else landing):
            injected = True
            if edit == "parent":
                directory.rename(root / "moved")
                directory.mkdir()
                (root / "moved/a").rename(source)
            elif edit != "none":
                source.write_bytes(b"USER")
        return current

    monkeypatch.setattr(tracker.store, "probe_restoration", interleave)
    recovery = []
    results = tracker.rollback_turns({1}, plan=plan, recovery_paths=recovery)
    assert injected
    if edit == "none":
        assert all(r.ok for r in results) and source.read_bytes() == b"UNIQUE"
        assert (landing.read_bytes() if landing.exists() else None) == (b"prior" if existing else None)
    else:
        assert any(r.path == str(landing) and not r.ok for r in results)
        assert landing.read_bytes() == b"UNIQUE"
        assert source.read_bytes() == (b"UNIQUE" if edit == "parent" else b"USER")
        if existing:
            assert any(f.read_bytes() == b"prior" for folder in recovery for f in Path(folder).glob("[0-9]*"))


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("command", ["mv a b", "cp a b"])
@pytest.mark.parametrize("full", [False, True])
async def test_last_copy_after_restore_before_history_cleanup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, command: str, full: bool
) -> None:
    root = tmp_path / "work"
    root.mkdir()
    a, b = root / "a", root / "b"
    a.write_bytes(b"UNIQUE")
    b.write_bytes(b"prior")
    tracker = await run_and_reopen(root, command)
    store = tracker.store
    original = store.restore

    def edit(snapshot, *, content=None, before_write=None):
        result = original(snapshot, content=content, before_write=before_write)
        if snapshot.path == str(b):
            assert result.ok and a.read_bytes() == b"UNIQUE"
            a.write_bytes(b"USER")
        return result

    def no_space(group, contents):
        raise OSError(28, "ENOSPC")

    monkeypatch.setattr(store, "restore", edit)
    if full:
        monkeypatch.setattr(store, "preserve_swap", no_space)
    paths = []
    results = tracker.rollback_turns({1}, recovery_paths=paths)
    assert a.read_bytes() == b"USER" and b.read_bytes() == b"prior"
    if full:
        assert any(row.recovery_error for row in results)
        assert tracker.get_rollback_plan().paths
        assert store.read_blob(store.content_hash(b"UNIQUE")) == b"UNIQUE"
    else:
        assert any(f.read_bytes() == b"UNIQUE" for folder in paths for f in Path(folder).glob("[0-9]*"))


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
async def test_workflow_reports_both_swap_and_source_recovery(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    root = tmp_path / "work"
    root.mkdir()
    x, y, a, b = [root / name for name in "xyab"]
    for path in (x, y, a, b):
        path.write_bytes(path.name.encode())
    tracker = await run_and_reopen(root, ("mv x t && mv y x && mv t y", "mv a b"), workflow=True)
    plan = tracker.get_rollback_plan_for_periods({WorkflowRunScope("run")})
    original = tracker.store.restore

    def edit(snapshot, *, content=None, before_write=None):
        result = original(snapshot, content=content, before_write=before_write)
        if snapshot.path == str(y):
            x.write_bytes(b"USERX")
        if snapshot.path == str(b):
            a.write_bytes(b"USERA")
        return result

    monkeypatch.setattr(tracker.store, "restore", edit)
    paths = []
    results = tracker.restore_files(plan, recovery_paths=paths)
    assert x.read_bytes() == b"USERX" and a.read_bytes() == b"USERA"
    assert len(set(paths)) == 2
    assert {r.recovery_path for r in results if r.recovery_path} == set(paths)
    assert {(Path(d) / k).read_bytes() for d in paths for k in json.loads((Path(d) / "index.json").read_bytes())} == {
        b"x",
        b"y",
        b"a",
    }


@pytest.mark.parametrize("cancelled", [False, True])
@pytest.mark.parametrize("split", [False, True])
def test_no_change_baseline_cannot_follow_replacement_parent(tmp_path: Path, cancelled: bool, split: bool) -> None:
    from chrys.service.mutations.types import MutationOp, MutationSource, RollbackExclusionReason

    parent = tmp_path / "sub"
    parent.mkdir()
    target = parent / "f"
    path = str(target)
    target.write_bytes(b"private")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    first = tracker.record(path, MutationOp.MODIFY, MutationSource.WRITE_FILE, "first")
    if cancelled:
        tracker.settle_unexecuted(first)
    else:
        target.write_bytes(b"private")
        tracker.record_after(first, settled=True)
    assert first.proves_no_change
    parent.rename(tmp_path / "archived")
    parent.mkdir()
    target.write_bytes(b"unrelated")
    if split:
        tracker.cleanup_unused_snapshots()
        tracker = MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), tracker.store)
        tracker.start_turn(2)
    second = tracker.record(path, MutationOp.MODIFY, MutationSource.WRITE_FILE, "second")
    target.write_bytes(b"changed")
    tracker.record_after(second, settled=True)
    tracker.cleanup_unused_snapshots()
    tracker = MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), tracker.store)
    turns = {1, 2} if split else {1}
    plan = tracker.get_rollback_plan_for_turns(turns)
    assert path not in plan.paths
    assert (path, RollbackExclusionReason.UNRESTORABLE) in plan.exclusions
    recovery = []
    tracker.rollback_turns(turns, only_paths=plan.paths, recovery_paths=recovery)
    assert target.read_bytes() == b"changed"
    assert (tmp_path / "archived/f").read_bytes() == b"private"
    assert any(
        (Path(folder) / key).read_bytes() == b"private"
        for folder in recovery
        for key, item in json.loads((Path(folder) / "index.json").read_bytes()).items()
        if item["path"] == path
    )


@pytest.mark.parametrize("existing", [True, False])
def test_file_tool_parent_replaced_before_completion(tmp_path: Path, existing: bool) -> None:
    from chrys.service.mutations.types import MutationOp, MutationSource, RollbackExclusionReason

    parent = tmp_path / "sub"
    parent.mkdir()
    target = parent / "f"
    if existing:
        target.write_bytes(b"private")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    operation = MutationOp.MODIFY if existing else MutationOp.CREATE
    row = tracker.record(str(target), operation, MutationSource.WRITE_FILE, "write")
    parent.rename(tmp_path / "archived")
    parent.mkdir()
    target.write_bytes(b"changed")
    tracker.record_after(row, settled=True)
    tracker = MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), tracker.store)
    plan = tracker.get_rollback_plan_for_turns({1})
    assert (str(target), RollbackExclusionReason.UNRESTORABLE) in plan.exclusions
    recovery = []
    tracker.rollback_turns({1}, recovery_paths=recovery)
    assert target.read_bytes() == b"changed"
    if existing:
        assert any(p.read_bytes() == b"private" for folder in recovery for p in Path(folder).glob("[0-9]*"))


@pytest.mark.parametrize("swap", [True, False])
def test_file_tool_creating_parents_keeps_existing_ancestor(tmp_path: Path, swap: bool) -> None:
    from chrys.service.mutations.types import MutationOp, MutationSource

    parent = tmp_path / "sub"
    parent.mkdir()
    target = parent / "new/deep/f"
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    row = tracker.record(str(target), MutationOp.CREATE, MutationSource.WRITE_FILE, "create")
    if swap:
        parent.rename(tmp_path / "archived")
    target.parent.mkdir(parents=True)
    target.write_bytes(b"new")
    tracker.record_after(row, settled=True)
    tracker.rollback_turns({1})
    if swap:
        assert target.read_bytes() == b"new"
    else:
        assert not target.exists()


@pytest.mark.parametrize("move", [False, True])
def test_source_without_after_parent_cannot_follow_replacement(tmp_path: Path, move: bool) -> None:
    from chrys.service.mutations.types import MutationOp, MutationSource

    parent = tmp_path / "sub"
    parent.mkdir()
    target = parent / "f"
    target.write_bytes(b"private")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    if move:
        tracker.pre_snapshot([str(target)])
        dest = tmp_path / "moved"
        target.rename(dest)
        tracker.record(str(dest), MutationOp.MOVE, MutationSource.SHELL, "mv", old_path=str(target))
    else:
        tracker.record(str(target), MutationOp.MODIFY, MutationSource.WRITE_FILE, "interrupted")
    tracker.start_turn(2)
    parent.rename(tmp_path / "archived")
    parent.mkdir()
    target.write_bytes(b"unrelated")
    row = tracker.record(str(target), MutationOp.MODIFY, MutationSource.WRITE_FILE, "write")
    target.write_bytes(b"changed")
    tracker.record_after(row, settled=True)
    tracker = MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), tracker.store)
    assert str(target) not in tracker.get_rollback_plan_for_turns({1, 2}).paths
    tracker.rollback_turns({1, 2})
    assert target.read_bytes() == b"changed"


def test_legacy_file_restore_binds_its_recreated_directory(tmp_path: Path) -> None:
    from chrys.service.mutations.types import MutationOp, MutationSource

    target = tmp_path / "sub/f"
    target.parent.mkdir()
    target.write_bytes(b"before")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    row = tracker.record(str(target), MutationOp.MODIFY, MutationSource.WRITE_FILE, "write")
    target.write_bytes(b"after")
    tracker.record_after(row, settled=True)
    data = tracker.serialize()
    for snap in data["snapshots"].values():
        snap.pop("parent_id", None)
    data["turns"][0]["mutations"][0].pop("after_parent")
    tracker = MutationTracker.deserialize(data, tracker.store)
    target.unlink()
    target.parent.rmdir()
    results = tracker.rollback_turns({1})
    assert len(results) == 1 and results[0].ok
    assert target.read_bytes() == b"before"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
async def test_directory_exchange_does_not_adopt_unobserved_child(tmp_path: Path) -> None:
    from chrys.service.mutations.types import MutationOp, MutationSource

    root = tmp_path / "repo"
    target = root / "dir/f"
    target.parent.mkdir(parents=True)
    (root / "incoming").mkdir()
    target.write_bytes(b"private")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    row = tracker.record(str(target), MutationOp.MODIFY, MutationSource.WRITE_FILE, "edit")
    target.write_bytes(b"changed")
    tracker.record_after(row, settled=True)
    target.unlink()
    tracker.start_turn(2)
    command = "mv dir prev && mv incoming dir"
    ctx = await prepare_mutation_tracking(tracker, "bash", {"command": command}, "swap", True, str(root))
    await asyncio.to_thread(subprocess.run, ["/bin/sh", "-ec", command], cwd=root, check=True)
    await finalize_mutation_tracking(tracker, ctx, "swap")
    tracker.rollback_turns({2})
    tracker = MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), tracker.store)
    recovery = []
    tracker.rollback_turns({1}, recovery_paths=recovery)
    assert not target.exists()
    assert any(p.read_bytes() == b"private" for folder in recovery for p in Path(folder).glob("[0-9]*"))


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
async def test_rollback_observes_directory_rebuilt_via_workspace_alias(tmp_path: Path) -> None:
    from tests.support.symlinks import symlink_or_skip

    root = tmp_path / "work"
    alias = tmp_path / "alias"
    source = root / "dir/f"
    source.parent.mkdir(parents=True)
    source.write_bytes(b"prior")
    symlink_or_skip(alias, root)
    tracker = await run_and_reopen(alias, ("mv dir moved", "mkdir dir", "echo new > dir/f"))
    tracker.rollback_turns({1})
    assert source.read_bytes() == b"prior"
    assert not (root / "moved/f").exists()


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
async def test_workflow_swap_export_error_survives_absent_temporary_name(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "work"
    root.mkdir()
    first, second = root / "c", root / "d"
    first.write_bytes(b"first")
    second.write_bytes(b"second")
    tracker = await run_and_reopen(root, ("mv c a", "mv d c", "mv a d"), workflow=True)
    plan = tracker.get_rollback_plan_for_periods({WorkflowRunScope("run")})

    def fail_export(*args, **kwargs):
        raise OSError("disk full")

    monkeypatch.setattr(tracker.store, "preserve_swap", fail_export)
    results = tracker.restore_files(plan)
    assert any(row.recovery_error == "disk full" and not row.ok for row in results)
    assert first.read_bytes() == b"second" and second.read_bytes() == b"first"
    assert not (root / "a").exists()


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
async def test_recreated_parent_shared_by_different_spellings_in_one_batch(tmp_path: Path) -> None:
    root = tmp_path / "work"
    parent = root / "dir"
    parent.mkdir(parents=True)
    alias = root / "Dir"
    if not alias.exists() or not alias.samefile(parent):
        pytest.skip("requires a case-insensitive directory")
    first, second = parent / "a", parent / "b"
    first.write_bytes(b"first")
    second.write_bytes(b"second")
    tracker = await run_and_reopen(root, ("rm dir/a", "rm Dir/b", "rmdir dir"), split_turns=True)
    tracker.rollback_turns({1, 2, 3})
    assert first.read_bytes() == b"first"
    assert second.read_bytes() == b"second"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("split", [False, True])
async def test_rebuilt_nested_parent_after_ancestor_move(tmp_path: Path, split: bool) -> None:
    root = tmp_path / "repo"
    target = root / "dir/sub/f"
    target.parent.mkdir(parents=True)
    target.write_bytes(b"prior")
    steps = ("rm dir/sub/f", "mv dir moved", "mkdir -p dir/sub && printf new > dir/sub/f")
    tracker = await run_and_reopen(root, steps, split_turns=True)
    for turns in [{3}, {2}, {1}] if split else [{1, 2, 3}]:
        tracker.rollback_turns(turns)
        tracker = MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), tracker.store)
    assert target.read_bytes() == b"prior"


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize("command", ["rm *.txt", "cd notes && rm *.txt"])
async def test_removal_glob_via_workspace_alias(tmp_path: Path, command: str) -> None:
    from tests.support.symlinks import symlink_or_skip

    root = tmp_path / "work"
    alias = tmp_path / "alias"
    (root / "notes").mkdir(parents=True)
    symlink_or_skip(alias, root)
    target = (root / "notes" if "cd" in command else root) / "a.txt"
    target.write_bytes(b"prior")
    tracker = await run_and_reopen(alias, command)
    assert not target.exists()
    tracker.rollback_turns({1})
    assert target.read_bytes() == b"prior"
