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


@pytest.mark.parametrize("use_git", [False, True])
@pytest.mark.parametrize("link", [False, True])
async def test_new_directory_takes_all_move_sources(repo: Path, tracker: MutationTracker, link: bool) -> None:
    first, second, dest = repo / "first", repo / "saved", repo / "dest"
    if link:
        symlink_or_skip(first, Path("missing"))
    else:
        first.write_bytes(_ORIGINAL)

    def move() -> None:
        dest.mkdir()
        first.rename(dest / first.name)
        second.rename(dest / second.name)

    await _run(tracker, repo, "mkdir dest && mv first saved dest", move, "move")
    _resume(tracker).rollback_turns({1})
    assert second.read_bytes() == b"prior"
    if link:
        assert first.is_symlink() and os.readlink(first) == "missing"
    else:
        assert first.read_bytes() == _ORIGINAL
    assert not list(dest.iterdir())


@pytest.mark.parametrize("use_git", [False])
@pytest.mark.parametrize("link", [False, True])
@pytest.mark.parametrize("chain", [False, True])
async def test_deeper_destination_scan_cannot_invent_creations(
    repo: Path, tracker: MutationTracker, link: bool, chain: bool
) -> None:
    source, dest = repo / "src", repo / "dst"
    (source / "sub").mkdir(parents=True)
    if link:
        symlink_or_skip(source / "sub/file", Path("missing"))
    else:
        (source / "sub/file").write_bytes(_ORIGINAL)
    (source / "direct").write_bytes(b"direct")

    def move() -> None:
        if chain:
            source.rename(repo / "stage").rename(dest)
        else:
            source.rename(dest)

    command = "mv src stage && mv stage dst" if chain else "mv src dst"
    await _run(tracker, repo, command + " && chmod 755 dst/sub", move, "move")
    assert tracker.current_turn is not None and tracker.current_turn.detection_truncated
    _resume(tracker).rollback_turns({1})
    assert (source / "direct").read_bytes() == b"direct"
    if link:
        assert os.readlink(dest / "sub/file") == "missing"
    else:
        assert (dest / "sub/file").read_bytes() == _ORIGINAL


@pytest.mark.parametrize("use_git", [False, True])
async def test_recreated_source_directory_with_skipped_children(
    repo: Path, tracker: MutationTracker, monkeypatch: pytest.MonkeyPatch
) -> None:
    from chrys.service.mutations import pipeline

    previous = repo / "previous"
    previous.mkdir()
    (previous / "config").write_bytes(b"prior")
    (repo / "current/second").write_bytes(b"second")
    monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_FILES", 1)

    def remove() -> None:
        (previous / "config").unlink()
        previous.rmdir()

    def move() -> None:
        (repo / "current").rename(previous)
        (repo / "current").mkdir()

    await _run(tracker, repo, "rm -rf previous", remove, "remove")
    await _run(tracker, repo, "mv current previous && mkdir current", move, "move")
    _resume(tracker).rollback_turns({1})
    assert (previous / "config").read_bytes() == _ORIGINAL
    assert (previous / "second").read_bytes() == b"second"


@pytest.mark.parametrize("use_git", [False, True])
async def test_redirect_before_script_does_not_prove_final_write(repo: Path, tracker: MutationTracker) -> None:
    saved = repo / "saved"

    def move() -> None:
        saved.write_bytes(b"touched")
        (repo / "current/config").replace(saved)
        _switch(repo)

    await _run(tracker, repo, "echo touched > saved && sh switch", move, "switch")
    _resume(tracker).rollback_turns({1})
    assert saved.read_bytes() == _ORIGINAL


@pytest.mark.parametrize("use_git", [False])
async def test_move_destination_can_also_be_a_container(repo: Path, tracker: MutationTracker) -> None:
    source, dest = repo / "current/sub", repo / "dest/sub"
    source.mkdir()
    dest.mkdir(parents=True)
    (source / "config").write_bytes(_ORIGINAL)
    (dest / "config").write_bytes(b"old")
    await _run(tracker, repo, "rm dest/sub/config", (dest / "config").unlink, "remove")

    def move() -> None:
        dest.rmdir()
        source.rename(dest)
        (repo / "current/config").rename(dest / "config2")
        _switch(repo)

    command = "mv current/sub dest && mv current/config dest/sub/config2 && " + _SWITCH
    await _run(tracker, repo, command, move, "move")
    _resume(tracker).rollback_turns({1})
    assert (dest / "config").read_bytes() == _ORIGINAL


@pytest.mark.parametrize("use_git", [False, True])
@pytest.mark.parametrize("payload", [b"ab" * 128, b"\x89PNG\r\n\x1a\n\x00\x01"], ids=["large", "binary"])
async def test_skipped_move_source_with_text_destination(repo: Path, tmp_path: Path, payload: bytes) -> None:
    from chrys.service.mutations.store import SnapshotPolicy

    tracker = MutationTracker(SnapshotStore(tmp_path / "session", policy=SnapshotPolicy(max_file_bytes=64)))
    tracker.start_turn(1)
    source, target = repo / "current/config", repo / "trimmed"
    source.write_bytes(payload)

    def move() -> None:
        source.rename(target)
        target.write_bytes(b"retained text")
        (repo / "note").write_bytes(b"edited")

    await _run(tracker, repo, "mv current/config trimmed && convert trimmed && echo edited > note", move, "move")
    _resume(tracker).rollback_turns({1})
    assert target.read_bytes() == b"retained text"
    assert (repo / "note").read_bytes() == b"before"


@pytest.mark.parametrize("use_git", [False])
async def test_stale_source_does_not_block_unrelated_restore(repo: Path, tracker: MutationTracker) -> None:
    source, target, note = repo / "current/config", repo / "copy", repo / "note"
    await _run(tracker, repo, "echo edited > note", lambda: note.write_bytes(b"edited"), "edit")
    await _run(tracker, repo, "mv current/config copy", lambda: source.rename(target), "move")
    plan = tracker.get_rollback_plan()
    source.mkdir()
    results = tracker.rollback_turns({1}, plan=plan)
    assert {result.path for result in results if not result.ok} == {str(source), str(target)}
    assert note.read_bytes() == b"before"
    assert target.read_bytes() == _ORIGINAL


@pytest.mark.parametrize("use_git", [False])
@pytest.mark.parametrize("late", [False, True])
async def test_peer_recreated_source_protects_move_chain(
    repo: Path, tracker: MutationTracker, tmp_path: Path, late: bool
) -> None:
    from chrys.service.mutations.coordination import MutationCoordinator

    coord, other = [MutationCoordinator(registry_root=tmp_path / "registry", session_id=s) for s in ("first", "second")]
    peer = MutationTracker(SnapshotStore(tmp_path / "peer"))
    peer.start_turn(1)
    source, middle, final = repo / "link", repo / "middle", repo / "final"
    symlink_or_skip(source, Path("note"))
    ctx = await prepare_mutation_tracking(tracker, "shell", {"command": "mv link middle"}, "mv", True, str(repo), coord)
    source.rename(middle)
    if late:
        await finalize_mutation_tracking(tracker, ctx, "mv", coord)
    write = await prepare_mutation_tracking(peer, "write_file", {"path": str(source)}, "w", False, str(repo), other)
    source.write_bytes(b"peer")
    await finalize_mutation_tracking(peer, write, "w", other)
    if not late:
        await finalize_mutation_tracking(tracker, ctx, "mv", coord)
    await _run(tracker, repo, "mv middle final", lambda: middle.rename(final), "chain")
    tracker = _resume(tracker)
    coord.reclassify(tracker, force=True, fallback_root=str(repo))
    plan = coord.augment_rollback_plan(
        tracker, tracker.get_rollback_plan(), scope_paths=[str(repo)], fallback_root=str(repo)
    )
    assert str(final) not in plan.paths
    tracker.rollback_turns({1}, plan=plan)
    assert source.read_bytes() == b"peer"
    assert os.readlink(final) == "note"


@pytest.mark.parametrize("use_git", [False])
@pytest.mark.parametrize("existing", [False, True])
async def test_compound_move_restores_displaced_file_before_its_copy(
    repo: Path, tracker: MutationTracker, existing: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    source, middle, final = repo / "current/config", repo / "middle", repo / "final"
    symlink_or_skip(middle, Path("note"))
    if existing:
        final.write_bytes(b"previous")

    def move() -> None:
        middle.replace(final)
        source.rename(middle)

    await _run(tracker, repo, "mv middle final && mv current/config middle", move, "move")

    def deny_link(*args: object, **kwargs: object) -> None:
        raise PermissionError("cannot recreate link")

    tracker = _resume(tracker)
    plan = tracker.get_rollback_plan()
    # Pin both constraints independently of set iteration order.
    assert any(edge.sources == {str(middle)} and edge.destinations == {str(final)} for edge in plan.moves)
    monkeypatch.setattr(os, "symlink", deny_link)
    results = tracker.rollback_turns({1}, plan=plan)
    assert source.read_bytes() == _ORIGINAL
    assert {row.path for row in results if not row.ok} == {str(middle), str(final)}
    assert os.readlink(final) == "note"


@pytest.mark.parametrize("use_git", [False, True])
async def test_recreated_source_child_is_part_of_directory_move(repo: Path, tracker: MutationTracker) -> None:
    source, target = repo / "current", repo / "previous"

    def move() -> None:
        source.rename(target)
        source.mkdir()
        (source / "config").write_bytes(b"replacement")

    await _run(tracker, repo, "mv current previous && mkdir current && echo next > current/config", move, "move")
    _resume(tracker).rollback_turns({1})
    assert (source / "config").read_bytes() == _ORIGINAL
    assert not (target / "config").exists()


@pytest.mark.parametrize("use_git", [False])
async def test_skipped_source_does_not_block_separate_move(repo: Path, tracker: MutationTracker) -> None:
    source = repo / "current/config"
    payload = b"\x89PNG\r\n\x1a\n\x00\x01"
    source.write_bytes(payload)

    def move() -> None:
        source.rename(repo / "binary")
        (repo / "saved").rename(repo / "other")

    await _run(tracker, repo, "mv current/config binary && mv saved other", move, "move")
    _resume(tracker).rollback_turns({1})
    assert (repo / "saved").read_bytes() == b"prior"
    assert not (repo / "other").exists()
    assert (repo / "binary").read_bytes() == payload


@pytest.mark.parametrize("use_git", [False, True])
async def test_move_into_just_created_container_then_create_child(repo: Path, tracker: MutationTracker) -> None:
    source, dest = repo / "current", repo / "dest/current"

    def move() -> None:
        dest.parent.mkdir()
        source.rename(dest)
        (dest / "new").write_bytes(b"new")

    await _run(tracker, repo, "mkdir dest && mv current dest && echo new > dest/current/new", move, "move")
    assert tracker.current_turn is not None and not tracker.current_turn.detection_truncated
    _resume(tracker).rollback_turns({1})
    assert (source / "config").read_bytes() == _ORIGINAL
    assert not list(dest.iterdir())


@pytest.mark.parametrize("use_git", [False])
@pytest.mark.parametrize("command", ["rm note && echo new > note", "echo x > note && sed -i s/x/y/ note"])
async def test_explicit_replacement_can_undo_redirect(repo: Path, tracker: MutationTracker, command: str) -> None:
    note = repo / "note"

    def edit() -> None:
        replacement = repo / "replacement"
        replacement.write_bytes(b"new")
        replacement.replace(note)

    await _run(tracker, repo, command, edit, "edit")
    assert tracker.current_turn is not None and not tracker.current_turn.detection_truncated
    _resume(tracker).rollback_turns({1})
    assert note.read_bytes() == b"before"


@pytest.mark.parametrize("use_git", [False, True])
@pytest.mark.parametrize("leaf", [False, True])
@pytest.mark.parametrize("prefix", ["", "rm -rf stage && ", "mv stage old && "])
async def test_move_out_of_intermediate_directory(
    repo: Path, tracker: MutationTracker, leaf: bool, prefix: str
) -> None:
    source, stage, dest = repo / "current", repo / "stage", repo / "dest"
    child = "sub/file" if leaf else "sub"
    (source / "sub").mkdir()
    (source / "sub/file").write_bytes(_ORIGINAL)

    if prefix:
        stage.mkdir()
        (stage / "prior").write_bytes(b"prior")

    def move() -> None:
        if prefix.startswith("rm"):
            (stage / "prior").unlink()
            stage.rmdir()
        elif prefix:
            stage.rename(repo / "old")
        source.rename(stage)
        (stage / child).rename(dest)

    await _run(tracker, repo, f"{prefix}mv current stage && mv stage/{child} dest", move, "move")
    _resume(tracker).rollback_turns({1})
    assert (source / "config").read_bytes() == _ORIGINAL
    assert (source / "sub/file").read_bytes() == _ORIGINAL
    assert not dest.exists() or not list(dest.iterdir())
    if prefix:
        assert (stage / "prior").read_bytes() == b"prior"


@pytest.mark.parametrize("use_git", [False])
@pytest.mark.parametrize("existing", [False, True])
async def test_redirect_replaced_by_unobserved_move(repo: Path, tracker: MutationTracker, existing: bool) -> None:
    target = repo / "out"
    if existing:
        target.write_bytes(b"old")

    def replace() -> None:
        target.unlink(missing_ok=True)
        target.write_bytes(b"x")
        (repo / "current/config").replace(target)

    await _run(tracker, repo, "rm -f out && echo x > out && sh replace", replace, "replace")
    assert tracker.current_turn is not None and tracker.current_turn.detection_truncated
    _resume(tracker).rollback_turns({1})
    assert target.read_bytes() == _ORIGINAL


@pytest.mark.parametrize("use_git", [False])
@pytest.mark.parametrize("command", ["cat note > out", "echo before > out && cat out"])
async def test_simple_redirect_can_undo_creation(repo: Path, tracker: MutationTracker, command: str) -> None:
    target = repo / "out"
    await _run(tracker, repo, command, lambda: target.write_bytes(b"before"), "create")
    _resume(tracker).rollback_turns({1})
    assert not target.exists()


@pytest.mark.parametrize("use_git", [False, True])
@pytest.mark.parametrize("chain", [False, True])
async def test_move_into_relocated_subdirectory(repo: Path, tracker: MutationTracker, chain: bool) -> None:
    current, stage = repo / "current", repo / "stage"
    (current / "sub").mkdir()
    (current / "sub/saved").write_bytes(b"displaced")
    dest = repo / "dest" if chain else stage / "sub"

    def move() -> None:
        current.rename(stage)
        if chain:
            (stage / "sub").rename(dest)
        (repo / "saved").replace(dest / "saved")

    command = "mv current stage && " + ("mv stage/sub dest && mv saved dest" if chain else "mv saved stage/sub")
    await _run(tracker, repo, command, move, "move")
    _resume(tracker).rollback_turns({1})
    assert (current / "sub/saved").read_bytes() == b"displaced"
    assert (repo / "saved").read_bytes() == b"prior"
    assert not (dest / "saved").exists()
