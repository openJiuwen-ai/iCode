# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Recover explicitly backed-up edits without sacrificing a moved file's last copy."""

from __future__ import annotations

import json
import os
import subprocess
from collections.abc import Callable
from pathlib import Path

import pytest

from chrys.service.mutations.pipeline import finalize_mutation_tracking, prepare_mutation_tracking
from chrys.service.mutations.store import SnapshotStore
from chrys.service.mutations.tracker import MutationTracker
from chrys.service.mutations.types import RestoreOutcome
from tests.support.symlinks import symlink_or_skip

_SWITCH = "mv current previous && ln -s release current"
_ORIGINAL = b"uncommitted bytes"


@pytest.fixture
def repo(tmp_path: Path, git_repo_factory: Callable[[Path], Path], use_git: bool) -> Path:
    root = git_repo_factory(tmp_path / "repo") if use_git else tmp_path / "repo"
    (root / "current").mkdir(parents=True)
    (root / "release").mkdir()
    (root / "current/config").write_bytes(b"committed")
    (root / "saved").write_bytes(b"prior")
    (root / "note").write_bytes(b"before")
    if use_git:
        for args in (["add", "."], ["commit", "-m", "baseline"]):
            subprocess.run(["git", *args], cwd=root, check=True, stdin=subprocess.DEVNULL, capture_output=True)
    (root / "current/config").write_bytes(_ORIGINAL)
    return root


@pytest.fixture
def tracker(tmp_path: Path) -> MutationTracker:
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    return tracker


async def _run(tracker: MutationTracker, root: Path, command: str, action: Callable[[], object], call: str) -> None:
    ctx = await prepare_mutation_tracking(tracker, "shell", {"command": command}, call, True, str(root))
    action()
    await finalize_mutation_tracking(tracker, ctx, call)


def _switch(root: Path) -> None:
    (root / "current").rename(root / "previous")
    symlink_or_skip(root / "current", Path("release"), target_is_directory=True)


def _resume(tracker: MutationTracker) -> MutationTracker:
    return MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), tracker.store)


@pytest.mark.parametrize("use_git", [False, True])
@pytest.mark.parametrize("window", ["same", "both", "last"])
@pytest.mark.parametrize("target", ["previous/config", "saved"])
async def test_backup_after_move(repo: Path, tracker: MutationTracker, window: str, target: str) -> None:
    moved = repo / target

    def move() -> None:
        if target == "saved":
            (repo / "current/config").replace(moved)
        _switch(repo)

    command = ("mv current/config saved && " if target == "saved" else "") + _SWITCH
    await _run(tracker, repo, command, move, "move")
    if window != "same":
        tracker.start_turn(2)
    await _run(tracker, repo, f"rm {target}", moved.unlink, "remove")
    tracker = _resume(tracker)
    tracker.rollback_turns({"same": {1}, "both": {1, 2}, "last": {2}}[window])
    assert moved.read_bytes() == _ORIGINAL
    assert not (repo / "release/config").exists()


@pytest.mark.parametrize("use_git", [True])
@pytest.mark.parametrize("suffix", ["", " && touch saved", " && chmod 644 saved"])
async def test_metadata_is_not_an_independent_write(repo: Path, tracker: MutationTracker, suffix: str) -> None:
    saved = repo / "saved"

    def switch() -> None:
        (repo / "current/config").replace(saved)
        _switch(repo)
        if "touch" in suffix:
            saved.touch()
        if "chmod" in suffix:
            saved.chmod(0o644)

    await _run(tracker, repo, "./switch" + suffix, switch, "switch")
    _resume(tracker).rollback_turns({1})
    assert saved.read_bytes() == _ORIGINAL
    assert not (repo / "release/config").exists()


@pytest.mark.parametrize("use_git", [True])
@pytest.mark.parametrize("command", ["./switch", "./extract && " + _SWITCH])
async def test_git_destination_with_earlier_edit(repo: Path, tracker: MutationTracker, command: str) -> None:
    saved = repo / "saved"
    await _run(tracker, repo, "echo touched > saved", lambda: saved.write_bytes(b"touched"), "edit")

    def switch() -> None:
        (repo / "current/config").replace(saved)
        _switch(repo)

    await _run(tracker, repo, command, switch, "switch")
    _resume(tracker).rollback_turns({1})
    assert saved.read_bytes() == _ORIGINAL
    assert not (repo / "release/config").exists()


@pytest.mark.parametrize("use_git", [False, True])
@pytest.mark.parametrize("delete", [True, False])
async def test_independent_change(repo: Path, tracker: MutationTracker, delete: bool) -> None:
    note = repo / "note"

    def change() -> None:
        if delete:
            _switch(repo)
            note.unlink()
        else:
            (repo / "current/config").write_bytes(b"changed")
            note.write_bytes(b"edited")

    command = _SWITCH + " && rm note" if delete else "echo changed > current/config && echo edited > note"
    await _run(tracker, repo, command, change, "change")
    if not delete:
        await _run(tracker, repo, _SWITCH, lambda: _switch(repo), "switch")
    _resume(tracker).rollback_turns({1})
    assert note.read_bytes() == b"before"
    assert not (repo / "release/config").exists()


@pytest.mark.parametrize("use_git", [False])
@pytest.mark.parametrize("chain", [False, True])
@pytest.mark.parametrize("existing", [False, True])
@pytest.mark.parametrize("recreate", [False, True])
async def test_source_failure_preserves_destination(
    repo: Path, tracker: MutationTracker, monkeypatch: pytest.MonkeyPatch, chain: bool, existing: bool, recreate: bool
) -> None:
    source = repo / "current/link"
    symlink_or_skip(source, Path("config"))
    saved = repo / "saved"
    if not existing:
        saved.unlink()

    def move() -> None:
        source.replace(saved)
        if recreate:
            source.write_bytes(b"new")

    command = "mv current/link saved" + (" && echo new > current/link" if recreate else "")
    await _run(tracker, repo, command, move, "move")
    final = repo / "final" if chain else saved
    if chain:
        await _run(tracker, repo, "mv saved final", lambda: saved.rename(final), "chain")
    note = repo / "note"
    await _run(tracker, repo, "echo edited > note", lambda: note.write_bytes(b"edited"), "edit")
    tracker = _resume(tracker)

    def deny_link(*args: object, **kwargs: object) -> None:
        raise PermissionError("source directory is now read-only")

    monkeypatch.setattr(os, "symlink", deny_link)
    results = tracker.rollback_turns({1})
    outcomes = {row.path: row.outcome for row in results}
    assert outcomes[str(source)] is RestoreOutcome.FAILED
    assert final.is_symlink() and os.readlink(final) == "config"
    assert outcomes[str(final)] is RestoreOutcome.FAILED
    assert note.read_bytes() == b"before"


@pytest.mark.parametrize("use_git", [False])
async def test_source_failure_preserves_displaced_copy(
    repo: Path, tracker: MutationTracker, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = repo / "current/link"
    symlink_or_skip(source, Path("config"))
    saved = repo / "saved"
    displaced = repo / "displaced"
    # Vacate the destination first. Failure to restore the source now
    # prevents us from restoring either original to its previous name.
    await _run(tracker, repo, "mv saved displaced", lambda: saved.rename(displaced), "vacate")
    await _run(tracker, repo, "mv current/link saved", lambda: source.rename(saved), "move")

    def deny_link(*args: object, **kwargs: object) -> None:
        raise PermissionError("source directory is now read-only")

    monkeypatch.setattr(os, "symlink", deny_link)
    results = _resume(tracker).rollback_turns({1})
    assert saved.is_symlink() and os.readlink(saved) == "config"
    assert displaced.read_bytes() == b"prior"
    assert {result.path for result in results if not result.ok} == {str(source), str(saved), str(displaced)}


@pytest.mark.parametrize("use_git", [False])
@pytest.mark.parametrize("stale", [False, True])
async def test_displaced_copy_requires_restorable_source(repo: Path, tracker: MutationTracker, stale: bool) -> None:
    saved, displaced = repo / "saved", repo / "displaced"
    source = repo / "current/config"
    await _run(tracker, repo, "mv saved displaced", lambda: saved.rename(displaced), "vacate")
    await _run(tracker, repo, "mv current/config saved", lambda: source.rename(saved), "move")
    preview = tracker.get_rollback_plan() if stale else None
    source.mkdir()
    tracker.rollback_turns({1}, only_paths={str(displaced)}, plan=preview)
    assert saved.read_bytes() == _ORIGINAL
    assert displaced.read_bytes() == b"prior"


@pytest.mark.parametrize(("use_git", "reason"), [(False, "switch"), (False, "binary"), (True, "opaque")])
async def test_displaced_copy_of_protected_destination(repo: Path, tracker: MutationTracker, reason: str) -> None:
    saved, displaced = repo / "saved", repo / "displaced"
    source = repo / "current/config"
    if reason == "binary":
        source.write_bytes(b"\x89PNG\r\n\x1a\n\x00\x01\x00")
    payload = source.read_bytes()
    await _run(tracker, repo, "mv saved displaced", lambda: saved.rename(displaced), "vacate")

    def move() -> None:
        source.rename(saved)
        if reason != "binary":
            _switch(repo)

    command = "mv current/config saved" + (" && " + _SWITCH if reason == "switch" else "")
    if reason == "opaque":
        command = "./switch"
    await _run(tracker, repo, command, move, "move")
    _resume(tracker).rollback_turns({1})
    assert saved.read_bytes() == payload
    assert displaced.read_bytes() == b"prior"


@pytest.mark.parametrize("use_git", [False])
async def test_long_link_restore(repo: Path, tracker: MutationTracker) -> None:
    source = repo / "current" / ("a" * 230)
    symlink_or_skip(source, Path("config"))
    saved = repo / "saved"
    saved.unlink()
    await _run(tracker, repo, f"mv current/{source.name} saved", lambda: source.rename(saved), "move")
    tracker.rollback_turns({1})
    assert source.is_symlink() and os.readlink(source) == "config"
    assert not saved.is_symlink()
