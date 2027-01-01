# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""All mutation producers share stable entry identities and earliest backups."""

from __future__ import annotations

import os
from collections.abc import Callable
from pathlib import Path

import pytest

from chrys.foundation.platform import get_platform
from chrys.service.mutations.pipeline import finalize_mutation_tracking, prepare_mutation_tracking
from chrys.service.mutations.store import SnapshotStore
from chrys.service.mutations.tracker import MutationTracker
from chrys.service.mutations.types import MutationLog, MutationOp, MutationSource


@pytest.mark.skipif(get_platform().is_windows, reason="symlinks require privileges on Windows")
@pytest.mark.parametrize("shell_first", [False, True])
@pytest.mark.parametrize("shell_mode", ["targeted", "git", "opaque"])
@pytest.mark.parametrize("resume", [False, True])
@pytest.mark.parametrize("file_tool", ["edit_file", "write_file"])
async def test_file_tool_and_shell_alias_edits_restore_the_earliest_content(
    tmp_path: Path,
    git_repo_factory: Callable[[Path], Path],
    shell_first: bool,
    shell_mode: str,
    resume: bool,
    file_tool: str,
) -> None:
    if shell_mode != "targeted":
        real = git_repo_factory(tmp_path / "real")
        child = real / "README.md"
    else:
        real = tmp_path / "real"
        real.mkdir()
        child = real / "file.txt"
        child.write_bytes(b"original")
    alias = tmp_path / "alias"
    alias.symlink_to(real, target_is_directory=True)
    aliased = alias / child.name
    original = child.read_bytes()
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    cwd = str(real if shell_mode != "targeted" else tmp_path)
    for index, is_shell in enumerate([shell_first, not shell_first]):
        command = {
            "opaque": "opaque-launcher",
            "git": f"printf 'edit {index}' > {child.name}",
            "targeted": f"printf 'edit {index}' > alias/{child.name}",
        }[shell_mode]
        context = await prepare_mutation_tracking(
            tracker,
            "shell" if is_shell else file_tool,
            {"command": command, "workdir": cwd} if is_shell else {"path": str(aliased)},
            str(index),
            True,
            cwd,
        )
        aliased.write_bytes(f"edit {index}".encode())
        await finalize_mutation_tracking(tracker, context, str(index))
        if resume:
            tracker = MutationTracker.deserialize(tracker.serialize(), store)
    summary = tracker.get_turn_file_summary(1)
    assert set(summary) == {str(child)}
    if shell_mode == "opaque":
        recovery = []
        tracker.rollback_turns({1}, recovery_paths=recovery)
        assert child.read_bytes() == (b"edit 0" if shell_first else b"edit 1")
        assert (Path(recovery[0]) / "0").read_bytes() == original
        assert alias.is_symlink()
        return
    assert summary[str(child)].before == SnapshotStore.content_hash(original)
    assert summary[str(child)].after == SnapshotStore.content_hash(b"edit 1")
    assert len(tracker.log.snapshots) == 1
    assert tracker.get_snapshot(str(aliased), 1) is tracker.get_snapshot(str(child), 1)
    results = tracker.rollback_turns({1})
    assert results and all(result.ok for result in results)
    assert child.read_bytes() == original
    assert alias.is_symlink()


@pytest.mark.skipif(get_platform().is_windows, reason="symlinks require privileges on Windows")
def test_tracker_entry_points_share_keys_but_keep_the_final_link_distinct(tmp_path: Path) -> None:
    real = tmp_path / "real"
    real.mkdir()
    child = real / "file.txt"
    child.write_bytes(b"original")
    alias = tmp_path / "alias"
    alias.symlink_to(real, target_is_directory=True)
    aliased = alias / child.name
    link = real / "file-link"
    link.symlink_to("file.txt")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    tracker.pre_snapshot([str(aliased), str(child)])
    assert len(tracker.log.snapshots) == 1
    assert tracker.get_file_lock(str(aliased)) is tracker.get_file_lock(str(child))
    assert tracker.get_file_lock(str(link)) is not tracker.get_file_lock(str(child))
    child.write_bytes(b"modified")
    row = tracker.record_calibrated(str(aliased), MutationOp.MODIFY, b"original")
    assert row is not None and row.path == str(child)
    assert tracker.get_original_snapshot(str(aliased)) is tracker.get_original_snapshot(str(child))
    destination = real / "moved.txt"
    tracker.pre_snapshot([str(destination)])
    child.rename(destination)
    row = tracker.record(
        str(alias / destination.name), MutationOp.MOVE, MutationSource.SHELL, "move", old_path=str(aliased)
    )
    assert row is not None and row.old_path == str(child)
    assert row.path == str(destination)
    tracker.rollback_turns({1})
    assert child.read_bytes() == b"original"
    assert not destination.exists()
    assert link.is_symlink() and os.readlink(link) == "file.txt"


@pytest.mark.parametrize("tool_name", ["shell", "write_file", "edit_file"])
@pytest.mark.parametrize("component", ["parent", "leaf"])
async def test_nul_path_normalization_cannot_abort_tool_tracking(
    tmp_path: Path, tool_name: str, component: str
) -> None:
    invalid = str(tmp_path / ("bad\0parent/file.txt" if component == "parent" else "bad\0file.txt"))
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    args = (
        {"command": f'echo data > "{invalid}"', "workdir": str(tmp_path)} if tool_name == "shell" else {"path": invalid}
    )
    context = await prepare_mutation_tracking(tracker, tool_name, args, "invalid", True, str(tmp_path))
    await finalize_mutation_tracking(tracker, context, "invalid")
    if tool_name == "shell":
        assert tracker.get_turn_file_summary(1) == {}
    else:
        row = context.file_mutation
        assert row is not None and row.before_hash is None and row.after_hash is None
        assert row.before_skip is None and row.after_skip is None


@pytest.mark.skipif(get_platform().is_windows, reason="symlinks require privileges on Windows")
def test_saved_legacy_alias_keys_are_not_reinterpreted_after_retarget(tmp_path: Path) -> None:
    real = tmp_path / "real"
    real.mkdir()
    (real / "file.txt").write_bytes(b"original")
    alias = tmp_path / "alias"
    alias.symlink_to(real, target_is_directory=True)
    path = str(alias / "file.txt")
    store = SnapshotStore(tmp_path / "session")
    # Earlier releases persisted lexical aliases. Loading and querying these
    # snapshots must preserve their captured identities, even if links changed.
    snapshot = store.save(path, 1)
    key = MutationLog.snapshot_key(path, 1)
    tracker = MutationTracker.deserialize({"turns": [], "snapshots": {key: snapshot.to_dict()}}, store)
    alias.unlink()
    alias.symlink_to("different-directory", target_is_directory=True)
    saved = tracker.get_snapshot(path, 1)
    assert saved is not None and saved.content_hash == SnapshotStore.content_hash(b"original")
    assert tracker.get_original_snapshot(path) is saved
    assert list(tracker.serialize()["snapshots"]) == [key]


@pytest.mark.parametrize(
    "ending",
    [
        "edit",
        "delete",
        "foreign",
        "contested",
        "missing_backup",
        "hardlink",
        "delete_unicode",
        "delete_sigma",
        "delete_dotted",
        "delete_sharp_s",
        "hardlink_unicode",
    ],
)
def test_rollback_across_entry_spellings_after_resume(tmp_path: Path, ending: str) -> None:
    from chrys.service.mutations.types import MutationProvenance, RollbackExclusionReason

    target = tmp_path / "note.txt"
    alias = tmp_path / "NOTE.txt"
    if ending in {"delete_unicode", "hardlink_unicode"}:
        target, alias = tmp_path / "Café", tmp_path / "Cafe\u0301"
    if ending == "delete_sigma":
        target, alias = tmp_path / "Σ.txt", tmp_path / "ς.txt"
    if ending == "delete_sharp_s":
        target, alias = tmp_path / "ẞ.txt", tmp_path / "ß.txt"
    if ending == "delete_dotted":
        target, alias = tmp_path / "İ.txt", tmp_path / "i\u0307.txt"
    target.write_bytes(b"original")
    if not alias.exists() or not alias.samefile(target):
        pytest.skip("requires a case-insensitive directory")
    if ending in {"hardlink", "hardlink_unicode"}:
        (tmp_path / "other").hardlink_to(target)
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    for turn, path in enumerate((target, alias), 1):
        tracker.start_turn(turn)
        deleting = turn == 2 and ending.startswith("delete")
        op = MutationOp.DELETE if deleting else MutationOp.MODIFY
        row = tracker.record(str(path), op, MutationSource.EDIT_FILE, str(turn))
        assert row is not None
        if deleting:
            path.unlink()
        else:
            path.write_bytes(b"middle" if turn == 1 else b"final")
        tracker.record_after(row)
        if turn == 2 and ending == "foreign":
            row.provenance = MutationProvenance.FOREIGN
        if turn == 2 and ending == "contested":
            row.contested = True
    tracker = MutationTracker.deserialize(tracker.serialize(), store)
    if ending == "missing_backup":
        store.remove_blobs({store.content_hash(b"middle")})
    plan = tracker.get_rollback_plan(2)
    if ending in {"foreign", "contested"}:
        assert plan.exclusions == [(str(target), RollbackExclusionReason(ending))]
        assert not plan.entries
    elif ending == "missing_backup":
        assert plan.blocked_by_missing_backup and not plan.entries
    else:
        assert plan.paths == {str(target)}
        assert len(tracker.rollback_turns({1, 2}, only_paths=plan.paths)) == 1
        assert target.read_bytes() == b"original"


@pytest.mark.parametrize("resume", [False, True])
@pytest.mark.parametrize("shell", [False, True])
@pytest.mark.parametrize("undo", [False, True])
async def test_reused_spelling_compares_with_latest_alias_write(
    tmp_path: Path, resume: bool, shell: bool, undo: bool
) -> None:
    root = tmp_path / "work"
    root.mkdir()
    path, alternate = root / "note", root / "NOTE"
    path.write_bytes(b"initial")
    aliases = alternate.exists() and alternate.samefile(path)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)

    def write(target: Path, data: bytes) -> None:
        row = tracker.record(str(target), MutationOp.MODIFY, MutationSource.WRITE_FILE, "write")
        assert row is not None
        target.write_bytes(data)
        tracker.record_after(row, settled=True)

    write(path, b"first")
    write(alternate, b"second")
    if resume:
        tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    if undo:
        # The user undoes the second write before the original spelling is reused.
        path.write_bytes(b"first")
    if shell:
        ctx = await prepare_mutation_tracking(
            tracker, "bash", {"command": "printf final >note"}, "replace", True, str(root)
        )
        path.write_bytes(b"final")
        await finalize_mutation_tracking(tracker, ctx, "replace")
    else:
        write(path, b"final")

    tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    exports: list[str] = []
    results = tracker.rollback_turns({1}, recovery_paths=exports)
    versions = {p.read_bytes() for folder in exports for p in Path(folder).glob("[0-9]*")}
    if aliases and undo and shell:
        # An intervening user edit invalidates the command's proof of origin.
        assert not results and path.read_bytes() == b"final"
        assert b"initial" in versions
    else:
        assert results and all(result.ok for result in results)
        assert path.read_bytes() == b"initial"
    assert (b"first" in versions) == (aliases and undo)
    assert b"second" not in versions


@pytest.mark.parametrize("distinct", [False, True])
@pytest.mark.parametrize("link", [False, True])
def test_same_turn_drafts_across_entry_spellings_survive_reload(tmp_path: Path, link: bool, distinct: bool) -> None:
    import json

    from tests.support.symlinks import symlink_or_skip

    names = ("note", "second", "third") if distinct else ("note", "NOTE", "Note")
    paths = [tmp_path / name for name in names]
    paths[0].write_bytes(b"original")
    aliases = paths[1].exists() and paths[1].samefile(paths[0])
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    for index, path in enumerate(paths):
        if index == 1:
            path.write_bytes(b"draft")
        elif index == 2:
            if link:
                # Same bytes as the preceding draft, different entry type.
                path.unlink(missing_ok=True)
                symlink_or_skip(path, Path("draft"))
            else:
                path.write_bytes(b"later")
        row = tracker.record(str(path), MutationOp.MODIFY, MutationSource.WRITE_FILE, str(index))
        assert row is not None
        path.unlink()
        path.write_bytes(f"agent{index}".encode())
        tracker.record_after(row, settled=True)

    tracker = MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), tracker.store)
    exports: list[str] = []
    results = tracker.rollback_turns({1}, recovery_paths=exports)
    assert all(result.ok for result in results)
    assert paths[0].read_bytes() == b"original"
    if aliases:
        (folder,) = map(Path, exports)
        index_data = json.loads((folder / "index.json").read_bytes())
        versions = [((folder / key).read_bytes(), item.get("is_symlink", False)) for key, item in index_data.items()]
        assert versions == [
            (b"draft", False),
            (b"draft" if link else b"later", link),
        ]
    else:
        assert not exports
        assert paths[1].read_bytes() == b"draft"
        if link:
            assert paths[2].readlink() == Path("draft")
        else:
            assert paths[2].read_bytes() == b"later"


@pytest.mark.parametrize("kind", ["file", "hardlink", "symlink"])
def test_case_sensitive_twins_remain_separate_entries(tmp_path: Path, kind: str) -> None:
    # Full Unicode folding collides even for distinct directory entries on APFS.
    first, second = tmp_path / "straße", tmp_path / "strasse"
    first.write_bytes(b"first")
    if second.exists():
        pytest.skip("requires distinct entries whose Unicode case folds match")
    if kind == "file":
        second.write_bytes(b"second")
    elif kind == "hardlink":
        second.hardlink_to(first)
    else:
        from tests.support.symlinks import symlink_or_skip

        symlink_or_skip(second, first)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    for turn, path in enumerate((first, second), 1):
        tracker.start_turn(turn)
        assert tracker.record(str(path), MutationOp.MODIFY, MutationSource.EDIT_FILE, str(turn))
    assert tracker.get_rollback_plan(2).paths == {str(first), str(second)}


def test_rollback_after_case_variant_directory_is_removed(tmp_path: Path) -> None:
    first, other = tmp_path / "Dir" / "file", tmp_path / "dir" / "file"
    first.parent.mkdir()
    first.write_bytes(b"original")
    if not other.exists() or not first.samefile(other):
        pytest.skip("requires a case-insensitive directory")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    row = tracker.record(str(first), MutationOp.MODIFY, MutationSource.WRITE_FILE, "edit")
    assert row is not None
    first.write_bytes(b"middle")
    tracker.record_after(row, settled=True)
    tracker.start_turn(2)
    tracker.pre_snapshot([str(other)])
    other.unlink()
    other.parent.rmdir()
    tracker.record(str(other), MutationOp.DELETE, MutationSource.SHELL, "delete")
    assert tracker.get_rollback_plan(2).paths == {str(first)}
    assert len(tracker.rollback_turns({1, 2})) == 1
    assert first.read_bytes() == b"original"


@pytest.mark.parametrize("ignores_case", [False, True])
def test_deleted_directory_can_protect_an_alias_without_sharing_a_backup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, ignores_case: bool
) -> None:
    from chrys.service.mutations import path_identity

    monkeypatch.setattr(path_identity, "directory_ignores_case", lambda path: ignores_case and path == str(tmp_path))
    monkeypatch.setattr(path_identity, "directory_normalizes_unicode", lambda _: True)
    first, second = (str(tmp_path / "removed" / name) for name in ("Straße", "Strasse"))
    assert not path_identity.same_directory_entry(first, second)
    assert path_identity.same_directory_entry(first, second, protect_missing=True) is ignores_case


@pytest.mark.parametrize("normalizes", [False, True])
def test_missing_names_do_not_assume_multicharacter_case_expansion(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, normalizes: bool
) -> None:
    from chrys.service.mutations import path_identity

    monkeypatch.setattr(path_identity, "directory_ignores_case", lambda _: True)
    monkeypatch.setattr(path_identity, "directory_normalizes_unicode", lambda _: normalizes)
    assert not path_identity.same_directory_entry(str(tmp_path / "ßs"), str(tmp_path / "sß"))
    assert not path_identity.same_directory_entry(str(tmp_path / "ß"), str(tmp_path / "ss"))
    for a, b in [("Straße", "Strasse"), ("oﬃce", "office"), ("Café", "Cafe\u0301")]:
        assert (
            path_identity.same_directory_entry(str(tmp_path / a), str(tmp_path / b), protect_missing=True) is normalizes
        )
    assert path_identity.same_directory_entry(str(tmp_path / "README"), str(tmp_path / "readme"), protect_missing=True)
    assert path_identity.same_directory_entry(str(tmp_path / "ẞΣ"), str(tmp_path / "ßς")) is normalizes


@pytest.mark.parametrize(
    ("ordinary", "extended"),
    [
        (r"C:\repo\source.yaml", r"\\?\C:\repo\source.yaml"),
        (r"\\server\share\source.yaml", r"\\?\UNC\server\share\source.yaml"),
    ],
)
def test_rollback_windows_link_target_matches_snapshot(ordinary: str, extended: str) -> None:
    from pathlib import PureWindowsPath

    from chrys.service.mutations.restore_view import _RestoreView

    view = _RestoreView()
    assert view.key(PureWindowsPath(ordinary)) == view.key(PureWindowsPath(extended))


def test_rollback_windows_case_twins_require_filesystem_confirmation(monkeypatch: pytest.MonkeyPatch) -> None:
    from pathlib import PureWindowsPath

    from chrys.service.mutations import restore_view

    lower = PureWindowsPath(r"C:\repo\hooks.yaml")
    upper = lower.with_name("HOOKS.YAML")
    monkeypatch.setattr(restore_view, "same_directory_entry", lambda left, right: left == right)
    view = restore_view._RestoreView()
    assert lower == upper
    assert view.key(lower) != view.key(upper)
