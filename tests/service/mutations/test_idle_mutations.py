# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Idle cleanup of ``mutations/`` file-backup blobs and rollback/diff degradation."""

from __future__ import annotations

import hashlib
import os
import time
from pathlib import Path

import pytest

from chrys.foundation.util.lock import FileLock
from chrys.service.mutations import idle_cleanup
from chrys.service.mutations.diff_entries import read_diff_content
from chrys.service.mutations.store import SnapshotStore
from chrys.service.mutations.tracker import MutationTracker
from chrys.service.mutations.types import MutationOp, MutationSource, RollbackExclusionReason
from chrys.service.state._session_files import (
    session_active_lock_path,
    session_active_owner_path,
    session_write_lock_path,
)
from tests.support.mutation_blobs import fail_blob_reads
from tests.support.symlinks import symlink_or_skip

OLD = time.time() - 100 * 86400
ID = "abcdef123456"


@pytest.fixture(autouse=True)
def no_pause(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(idle_cleanup, "_IDLE_DELETE_PAUSE_SECONDS", 0)


def _old(*paths: Path) -> None:
    for path in paths:
        os.utime(path, (OLD, OLD))


def _blob_name(seed: str) -> str:
    return hashlib.sha256(seed.encode()).hexdigest()


def _make_idle_session(root: Path, sid: str = ID, blob_count: int = 3) -> Path:
    session = root / sid
    mutations = session / "mutations"
    snapshots = session / "snapshots"
    mutations.mkdir(parents=True)
    snapshots.mkdir(parents=True)
    envelope = f'{{"meta": {{"schema_version": 1, "session_id": "{sid}"}}, "state": {{"messages": []}}}}'
    (session / "session.json").write_text(envelope, encoding="utf-8")
    (session / "session.json.bak").write_text(envelope, encoding="utf-8")
    (snapshots / "turn_1.json").write_text("{}", encoding="utf-8")
    (snapshots / "turn_2.json").write_text("{}", encoding="utf-8")
    for idx in range(blob_count):
        content = f"{sid}-{idx}".encode()
        (mutations / hashlib.sha256(content).hexdigest()).write_bytes(content)
    owner = session_active_owner_path(root, sid)
    owner.parent.mkdir(parents=True, exist_ok=True)
    owner.write_bytes(b"open record")
    _old(*session.rglob("*"), owner, session)
    return session


def test_idle_session_prunes_mutation_blobs_and_preserves_snapshots_and_history(tmp_path: Path) -> None:
    session = _make_idle_session(tmp_path, blob_count=40)
    idle_cleanup.delete_idle_mutation_blobs(tmp_path, 90)

    assert list((session / "mutations").iterdir()) == []
    assert (session / "session.json").exists()
    assert (session / "session.json.bak").exists()
    assert sorted(p.name for p in (session / "snapshots").iterdir()) == ["turn_1.json", "turn_2.json"]


def test_non_blob_files_in_mutations_are_preserved(tmp_path: Path) -> None:
    session = _make_idle_session(tmp_path, blob_count=2)
    note = session / "mutations" / "README.txt"
    note.write_text("keep me", encoding="utf-8")
    _old(note, session / "mutations", session)

    idle_cleanup.delete_idle_mutation_blobs(tmp_path, 90)
    assert [p.name for p in (session / "mutations").iterdir()] == ["README.txt"]


@pytest.mark.parametrize("days", [0, -1, 10**300])
def test_disabled_or_huge_max_idle_days_deletes_nothing(tmp_path: Path, days: int) -> None:
    session = _make_idle_session(tmp_path)
    idle_cleanup.delete_idle_mutation_blobs(tmp_path, days)
    assert len(list((session / "mutations").iterdir())) == 3


@pytest.mark.parametrize(
    "recent",
    [
        "session_dir",
        "primary",
        "owner",
        "one_blob",
        "workflows_dir",
        "workflow_child",
        "recovery_present",
    ],
)
def test_recent_activity_or_recovery_skips_session(tmp_path: Path, recent: str) -> None:
    session = _make_idle_session(tmp_path)
    if recent == "session_dir":
        os.utime(session, None)
    elif recent == "primary":
        os.utime(session / "session.json", None)
    elif recent == "owner":
        os.utime(session_active_owner_path(tmp_path, ID), None)
    elif recent == "one_blob":
        os.utime(next((session / "mutations").iterdir()), None)
    elif recent == "workflows_dir":
        wf = session / "workflows"
        wf.mkdir()
        _old(session)
    elif recent == "workflow_child":
        wf = session / "workflows"
        wf.mkdir()
        child = wf / "run-1"
        child.mkdir()
        _old(wf, session)
    elif recent == "recovery_present":
        rec = session / "session.recovery.json"
        rec.write_text("{}", encoding="utf-8")
        _old(rec, session)

    idle_cleanup.delete_idle_mutation_blobs(tmp_path, 90)
    assert len(list((session / "mutations").iterdir())) == 3


@pytest.mark.parametrize("link_kind", ["session_dir", "mutations_dir", "blob", "primary"])
def test_symlinks_skip_session(tmp_path: Path, link_kind: str) -> None:
    real_root = tmp_path / "real"
    real_session = _make_idle_session(real_root)
    if link_kind == "session_dir":
        scan_root = tmp_path / "scan"
        scan_root.mkdir()
        symlink_or_skip(scan_root / ID, real_session, target_is_directory=True)
        idle_cleanup.delete_idle_mutation_blobs(scan_root, 90)
        assert len(list((real_session / "mutations").iterdir())) == 3
        return

    if link_kind == "mutations_dir":
        target = tmp_path / "ext_mutations"
        (real_session / "mutations").rename(target)
        symlink_or_skip(real_session / "mutations", target, target_is_directory=True)
        _old(real_session)
        idle_cleanup.delete_idle_mutation_blobs(real_root, 90)
        assert len(list(target.iterdir())) == 3
        return

    if link_kind == "blob":
        ext = tmp_path / "ext_blob"
        ext.write_bytes(b"external")
        _old(ext)
        blob = next((real_session / "mutations").iterdir())
        blob.unlink()
        symlink_or_skip(blob, ext)
        if os.utime in os.supports_follow_symlinks:
            os.utime(blob, (OLD, OLD), follow_symlinks=False)
        assert idle_cleanup._regular_file_signature(blob) is None
        _old(real_session / "mutations", real_session)
    elif link_kind == "primary":
        ext = tmp_path / "ext_session.json"
        ext.write_text("{}", encoding="utf-8")
        _old(ext)
        primary = real_session / "session.json"
        primary.unlink()
        symlink_or_skip(primary, ext)
        if os.utime in os.supports_follow_symlinks:
            os.utime(primary, (OLD, OLD), follow_symlinks=False)
        _old(real_session)

    idle_cleanup.delete_idle_mutation_blobs(real_root, 90)
    assert len(list((real_session / "mutations").iterdir())) == 3


@pytest.mark.parametrize("lock_kind", ["active", "write"])
def test_held_session_lock_skips_session(tmp_path: Path, lock_kind: str) -> None:
    session = _make_idle_session(tmp_path)
    lock_path = (
        session_active_lock_path(tmp_path, ID) if lock_kind == "active" else session_write_lock_path(tmp_path, ID)
    )
    with FileLock(lock_path, timeout=0):
        idle_cleanup.delete_idle_mutation_blobs(tmp_path, 90)
    assert len(list((session / "mutations").iterdir())) == 3


def test_verify_root_false_mid_cleanup_stops_deletion(tmp_path: Path) -> None:
    first = _make_idle_session(tmp_path, "aaaaaa123456")
    second = _make_idle_session(tmp_path, "bbbbbb123456")
    checks = 0

    def verify() -> bool:
        nonlocal checks
        checks += 1
        return checks <= 1

    idle_cleanup.delete_idle_mutation_blobs(tmp_path, 90, verify_root=verify)
    # Only the first session entered preflight before verify_root flipped False inside the lock.
    assert len(list((first / "mutations").iterdir())) == 3
    assert len(list((second / "mutations").iterdir())) == 3


@pytest.mark.parametrize(
    "shape", ["missing-primary", "wrong-session-id", "corrupt-primary", "invalid-utf8", "deep-json"]
)
def test_unidentified_or_archived_dir_is_never_cleaned(
    tmp_path: Path, shape: str, caplog: pytest.LogCaptureFixture
) -> None:
    """Folders without a valid session.json matching their directory name must be skipped."""
    session = _make_idle_session(tmp_path)
    primary = session / "session.json"
    if shape == "missing-primary":
        primary.unlink()
    elif shape == "wrong-session-id":
        primary.write_text(
            '{"meta": {"schema_version": 1, "session_id": "999999999999"}, "state": {}}', encoding="utf-8"
        )
        _old(primary)
    elif shape == "corrupt-primary":
        primary.write_text("not json", encoding="utf-8")
        _old(primary)
    elif shape == "invalid-utf8":
        primary.write_bytes(b"\xff")
        _old(primary)
    elif shape == "deep-json":
        primary.write_bytes(b"[" * 5000 + b"]" * 5000)
        _old(primary)
    _old(session)
    with caplog.at_level("DEBUG", logger=idle_cleanup.__name__):
        idle_cleanup.delete_idle_mutation_blobs(tmp_path, 90)
    assert len(list((session / "mutations").iterdir())) == 3
    assert not any(record.exc_info for record in caplog.records if record.name == idle_cleanup.__name__)


def test_interrupted_partial_batch_finishes_on_next_startup(tmp_path: Path) -> None:
    """A newer mutations/ directory mtime (from an interrupted earlier batch) must not stall remaining old blobs."""
    session = _make_idle_session(tmp_path, blob_count=3)
    os.utime(session / "mutations", None)
    idle_cleanup.delete_idle_mutation_blobs(tmp_path, 90)
    assert list((session / "mutations").iterdir()) == []


def test_dir_replaced_between_preflight_and_delete_aborts_without_unlinking_replacement(tmp_path: Path) -> None:
    """If mutations/ is swapped to another directory inode before unlinking, deletion aborts."""
    session = _make_idle_session(tmp_path, blob_count=1)
    mutations = session / "mutations"
    orig_st = os.lstat(mutations)
    orig_identity = (orig_st.st_dev, orig_st.st_ino)
    blob = next(mutations.iterdir())
    blob_sig = idle_cleanup._regular_file_signature(blob)
    assert blob_sig is not None

    # Swap mutations/ for a fresh directory containing a file with the same name.
    backup = tmp_path / "old_mutations"
    mutations.rename(backup)
    mutations.mkdir()
    replacement_blob = mutations / blob.name
    replacement_blob.write_bytes(b"precious replacement")

    assert idle_cleanup._unlink_batch(mutations, orig_identity, [(blob.name, replacement_blob, blob_sig)]) is None
    assert replacement_blob.exists()

    # Handle-bound unlink also rejects a same-user replacement whose file signature changed,
    # and succeeds when given the replacement's actual signature.
    from chrys.foundation.platform.files import secure_unlink_owner_verified

    assert secure_unlink_owner_verified(replacement_blob, expected_signature=blob_sig, verify_owner=False) is False
    assert replacement_blob.exists()
    replacement_sig = idle_cleanup._regular_file_signature(replacement_blob)
    assert replacement_sig is not None
    assert (
        secure_unlink_owner_verified(replacement_blob, expected_signature=replacement_sig, verify_owner=False) is True
    )
    assert not replacement_blob.exists()


def test_rollback_and_diff_degrade_safely_after_idle_mutation_cleanup(tmp_path: Path) -> None:
    """Cleaned blobs mark modified files BACKUP_REMOVED, trigger MOVE_POISONED, and keep /diff safe."""
    sessions_root = tmp_path / "sessions"
    session = sessions_root / ID
    work = tmp_path / "work"
    work.mkdir()
    mod_file = work / "mod.txt"
    src_file = work / "src.txt"
    dst_file = work / "dst.txt"
    mod_file.write_text("before mod\n", encoding="utf-8")
    src_file.write_text("move payload\n", encoding="utf-8")

    store = SnapshotStore(session)
    tracker = MutationTracker(store)
    tracker.start_turn(1)

    # 1. Modify mod.txt
    m_mod = tracker.record(str(mod_file), MutationOp.MODIFY, MutationSource.EDIT_FILE, "c1")
    assert m_mod is not None
    mod_file.write_text("after mod\n", encoding="utf-8")
    tracker.record_after(m_mod)

    # 2. Move src.txt -> dst.txt
    m_move = tracker.record(str(dst_file), MutationOp.MOVE, MutationSource.WRITE_FILE, "c2", old_path=str(src_file))
    assert m_move is not None
    src_file.rename(dst_file)
    tracker.record_after(m_move)

    # Before cleanup: mod.txt, src.txt, and dst.txt are all restorable.
    plan_before = tracker.get_rollback_plan(1)
    assert not plan_before.exclusions
    assert {Path(p).resolve() for p, _ in plan_before.entries} == {
        mod_file.resolve(),
        src_file.resolve(),
        dst_file.resolve(),
    }

    # Age session and run idle mutation cleanup.
    (session / "session.json").write_text(
        f'{{"meta": {{"schema_version": 1, "session_id": "{ID}"}}, "state": {{"messages": []}}}}',
        encoding="utf-8",
    )
    _old(*session.rglob("*"), session)
    idle_cleanup.delete_idle_mutation_blobs(sessions_root, 90)
    assert list((session / "mutations").iterdir()) == []

    # /diff marks missing backups via content_omitted instead of misreporting empty/metadata-only diff.
    from chrys.app.acp.server import _diff_entry_payload
    from chrys.app.tui.screens.diff.screen import _entry_is_metadata_only_change
    from chrys.service.mutations.diff import _build_period_entries, _build_session_entries
    from chrys.service.mutations.file_snapshot import FileSnapshotRef, snapshot_payload_from_hashes

    diff = read_diff_content(store, m_mod.before_hash, m_mod.after_hash)
    assert diff.available is False
    assert m_mod.before_hash is not None
    assert store.blob_exists(m_mod.before_hash) is False
    missing_payload = snapshot_payload_from_hashes(store.mutations_dir, m_mod.before_hash, m_mod.after_hash)
    assert isinstance(missing_payload, FileSnapshotRef) and missing_payload.missing is True
    # One-sided missing blobs remain unavailable rather than looking like a full-file deletion.
    existing_hash = store.save_data_as_blob(b"still here\n").content_hash
    assert existing_hash is not None
    assert FileSnapshotRef(store.mutations_dir, existing_hash, m_mod.after_hash).resolve() is None

    session_entries = _build_session_entries(tracker, str(work))
    mod_entry = next(e for e in session_entries if Path(e.path).resolve() == mod_file.resolve())
    for single_file in (False, True):
        acp_entry = _diff_entry_payload(mod_entry, single_file=single_file)
        assert acp_entry.get("contentUnavailable") is True
        assert acp_entry["beforeText"] == ""
        assert acp_entry["afterText"] == ""
        assert ("relPath" in acp_entry) is single_file
        assert ("encoding" in acp_entry) is single_file

    assert mod_entry.content_omitted == "backup_removed"
    assert _entry_is_metadata_only_change(mod_entry) is False

    turn_entries = _build_period_entries(tracker, tracker.get_all_turns()[0], str(work))
    turn_mod = next(e for e in turn_entries if Path(e.path).resolve() == mod_file.resolve())
    assert turn_mod.content_omitted == "backup_removed"

    # /rollback excludes mod.txt and src.txt as BACKUP_REMOVED, and poisons dst.txt so it is NOT deleted!
    plan_after = tracker.get_rollback_plan(1)
    assert plan_after.entries == []
    assert {Path(p).resolve(): r for p, r in plan_after.exclusions} == {
        mod_file.resolve(): RollbackExclusionReason.BACKUP_REMOVED,
        src_file.resolve(): RollbackExclusionReason.BACKUP_REMOVED,
        dst_file.resolve(): RollbackExclusionReason.MOVE_POISONED,
    }


def test_live_diff_missing_blob_single_and_multi_edit(tmp_path: Path) -> None:
    """Live /diff marks single-edit missing blobs as backup_removed and preserves readable endpoints across merges."""
    from types import SimpleNamespace

    from chrys.app.tui.screens.diff.screen import _entry_is_metadata_only_change
    from chrys.service.mutations.live_diff import LiveDiffTracker, build_live_diff_entries
    from chrys.service.mutations.pipeline import _read_shell_snapshots
    from chrys.service.mutations.store import SnapshotStore
    from chrys.service.mutations.tracker import MutationTracker
    from chrys.service.mutations.types import FileHashDiff, MutationOp, MutationSource

    work = tmp_path / "work"
    work.mkdir()
    target = work / "note.txt"
    target.write_text("v1\n", encoding="utf-8", newline="\n")

    session_dir = tmp_path / "session"
    store = SnapshotStore(session_dir)
    tracker = MutationTracker(store)
    tracker.start_turn(1)

    m1 = tracker.record(str(target), MutationOp.MODIFY, MutationSource.EDIT_FILE, "c1")
    assert m1 is not None
    target.write_text("v2\n", encoding="utf-8", newline="\n")
    tracker.record_after(m1)

    m2 = tracker.record(str(target), MutationOp.MODIFY, MutationSource.EDIT_FILE, "c2")
    assert m2 is not None
    target.write_text("v3\n", encoding="utf-8", newline="\n")
    tracker.record_after(m2)

    assert m1.before_hash is not None and m1.after_hash is not None and m2.after_hash is not None
    # Remove only the intermediate blob (v2); v1 and v3 remain readable.
    (store.mutations_dir / m1.after_hash).unlink()

    controller = LiveDiffTracker()
    controller.record_tool_start("c1", "edit_file", {"path": str(target)}, workspace_cwd=str(work))
    controller.record_tool_result(
        SimpleNamespace(
            call_id="c1",
            metadata={
                "file_snapshot": ("v1\n", ""),
                "file_snapshot_missing": (False, True),
                "file_mutation_op": "modify",
                "file_bytes_changed": True,
                "file_mutation_hashes": FileHashDiff(before=m1.before_hash, after=m1.after_hash),
            },
        )
    )
    single_entries = build_live_diff_entries(controller.snapshot_file_mutations(), str(work))
    assert len(single_entries) == 1
    assert single_entries[0].content_omitted == "backup_removed"
    assert single_entries[0].before_text == ""
    assert single_entries[0].after_text == ""
    assert _entry_is_metadata_only_change(single_entries[0]) is False

    # Second edit supplies readable final content (v3); merged net diff recovers v1 -> v3.
    controller.record_tool_start("c2", "edit_file", {"path": str(target)}, workspace_cwd=str(work))
    controller.record_tool_result(
        SimpleNamespace(
            call_id="c2",
            metadata={
                "file_snapshot": ("", "v3\n"),
                "file_snapshot_missing": (True, False),
                "file_mutation_op": "modify",
                "file_bytes_changed": True,
                "file_mutation_hashes": FileHashDiff(before=m2.before_hash, after=m2.after_hash),
            },
        )
    )
    merged_entries = build_live_diff_entries(controller.snapshot_file_mutations(), str(work))
    assert len(merged_entries) == 1
    assert merged_entries[0].content_omitted == ""
    assert merged_entries[0].before_text == "v1\n"
    assert merged_entries[0].after_text == "v3\n"

    # Shell multi-mutation collapse preserves readable start/end endpoints too.
    shell_snaps = _read_shell_snapshots(tracker, [m1, m2])
    snap = next(iter(shell_snaps.values()))
    assert snap.before_text == "v1\n"
    assert snap.after_text == "v3\n"
    assert snap.before_missing is False
    assert snap.after_missing is False

    # Cross-turn All view: persisted Turn 1 (v1 -> v2_missing) + live Turn 2 (v2_missing -> v3)
    # resolves the readable session endpoints (v1 -> v3) instead of showing backup_removed.
    from chrys.service.mutations.diff import _build_session_entries
    from chrys.service.mutations.live_diff import merge_live_entries_into_all

    persisted_tracker = MutationTracker(store)
    persisted_tracker.start_turn(1)
    target.write_text("v1\n", encoding="utf-8", newline="\n")
    pm1 = persisted_tracker.record(str(target), MutationOp.MODIFY, MutationSource.EDIT_FILE, "p1")
    assert pm1 is not None
    target.write_text("v2\n", encoding="utf-8", newline="\n")
    persisted_tracker.record_after(pm1)
    assert pm1.after_hash is not None
    (store.mutations_dir / pm1.after_hash).unlink()
    persisted_all = _build_session_entries(persisted_tracker, str(work))
    assert persisted_all[0].content_omitted == "backup_removed"

    live_turn2 = LiveDiffTracker()
    live_turn2.record_tool_start("c2", "edit_file", {"path": str(target)}, workspace_cwd=str(work))
    live_turn2.record_tool_result(
        SimpleNamespace(
            call_id="c2",
            metadata={
                "file_snapshot": ("", "v3\n"),
                "file_snapshot_missing": (True, False),
                "file_mutation_op": "modify",
                "file_bytes_changed": True,
                "file_mutation_hashes": FileHashDiff(before=m2.before_hash, after=m2.after_hash),
            },
        )
    )
    live_muts = live_turn2.snapshot_file_mutations()
    live_entries = build_live_diff_entries(live_muts, str(work))
    assert live_entries[0].content_omitted == "backup_removed"

    cross_turn_all = merge_live_entries_into_all(persisted_all, live_entries, live_mutations=live_muts, store=store)
    assert len(cross_turn_all) == 1
    assert cross_turn_all[0].content_omitted == ""
    assert cross_turn_all[0].before_text == "v1\n"
    assert cross_turn_all[0].after_text == "v3\n"

    # Even if both v1 and v3 blobs are subsequently missing on disk, in-memory endpoints are reused.
    (store.mutations_dir / m1.before_hash).unlink()
    (store.mutations_dir / m2.after_hash).unlink()
    cross_turn_mem = merge_live_entries_into_all(persisted_all, live_entries, live_mutations=live_muts, store=store)
    assert len(cross_turn_mem) == 1
    assert cross_turn_mem[0].content_omitted == ""
    assert cross_turn_mem[0].before_text == "v1\n"
    assert cross_turn_mem[0].after_text == "v3\n"


def test_empty_mutations_dir_skips_session_json_parse(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Already-cleaned idle sessions return before reading/parsing session.json."""
    sessions = tmp_path / "sessions"
    session = _make_idle_session(sessions, "empty0001", blob_count=0)
    assert list((session / "mutations").iterdir()) == []

    called = False

    def _record_parse(path: Path) -> object:
        nonlocal called
        called = True
        return idle_cleanup.validated_checkpoint({})

    monkeypatch.setattr(idle_cleanup, "read_session_envelope", _record_parse)
    idle_cleanup.delete_idle_mutation_blobs(sessions, 90)
    assert called is False


def test_cross_turn_decomposed_move_after_idle_cleanup_and_reedit_keeps_destination(tmp_path: Path) -> None:
    """Decomposed shell move (DELETE+CREATE) -> idle cleanup -> resumed edit -> cross-turn rollback keeps new.txt."""
    sessions_root = tmp_path / "sessions"
    session = sessions_root / ID
    work = tmp_path / "work"
    work.mkdir()
    old_file = work / "old.txt"
    new_file = work / "new.txt"
    old_file.write_text("original content\n", encoding="utf-8", newline="\n")

    store = SnapshotStore(session)
    tracker = MutationTracker(store)

    # Turn 1: shell moves old.txt -> new.txt and edits content, observed as DELETE old.txt + CREATE new.txt.
    tracker.start_turn(1)
    tracker.pre_snapshot([str(old_file)])
    old_file.unlink()
    new_file.write_text("moved and edited v1\n", encoding="utf-8", newline="\n")
    m_del = tracker.record(str(old_file), MutationOp.DELETE, MutationSource.SHELL, "sh1")
    assert m_del is not None
    m_cre = tracker.record(str(new_file), MutationOp.CREATE, MutationSource.SHELL, "sh1")
    assert m_cre is not None

    # Age session and run idle cleanup (prunes both old.txt and new.txt Turn 1 blobs).
    (session / "session.json").write_text(
        f'{{"meta": {{"schema_version": 1, "session_id": "{ID}"}}, "state": {{"messages": []}}}}',
        encoding="utf-8",
    )
    _old(*session.rglob("*"), session)
    idle_cleanup.delete_idle_mutation_blobs(sessions_root, 90)
    assert list((session / "mutations").iterdir()) == []

    # Turn 2 (after resume): edit new.txt again, creating a fresh after_hash blob on disk.
    tracker.start_turn(2)
    m_mod2 = tracker.record(str(new_file), MutationOp.MODIFY, MutationSource.EDIT_FILE, "e2")
    assert m_mod2 is not None
    new_file.write_text("edited again after resume v2\n", encoding="utf-8", newline="\n")
    tracker.record_after(m_mod2)
    assert m_mod2.after_hash is not None
    assert store.blob_exists(m_mod2.after_hash) is True

    # Rolling back both turns must exclude old.txt as BACKUP_REMOVED and protect new.txt via MOVE_POISONED.
    plan = tracker.get_rollback_plan(2)
    assert plan.entries == []
    assert {Path(p).resolve(): r for p, r in plan.exclusions} == {
        old_file.resolve(): RollbackExclusionReason.BACKUP_REMOVED,
    }
    with pytest.raises(ValueError, match="idle cleanup"):
        tracker.rollback(2)
    assert not old_file.exists()
    assert new_file.exists()
    assert new_file.read_text(encoding="utf-8") == "edited again after resume v2\n"


def test_shell_move_and_recreate_source_protects_destination_after_idle_cleanup(tmp_path: Path) -> None:
    """Shell `mv a b && echo new > a` (MODIFY a + CREATE b) -> idle cleanup -> rollback keeps b."""
    sessions_root = tmp_path / "sessions"
    session = sessions_root / ID
    work = tmp_path / "work"
    work.mkdir()
    a_file = work / "a.txt"
    b_file = work / "b.txt"
    a_file.write_text("original A\n", encoding="utf-8", newline="\n")

    store = SnapshotStore(session)
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    tracker.pre_snapshot([str(a_file)])
    b_file.write_text("original A\n", encoding="utf-8", newline="\n")
    a_file.write_text("recreated A\n", encoding="utf-8", newline="\n")
    assert tracker.record(str(a_file), MutationOp.MODIFY, MutationSource.SHELL, "sh1") is not None
    assert tracker.record(str(b_file), MutationOp.CREATE, MutationSource.SHELL, "sh1") is not None

    (session / "session.json").write_text(
        f'{{"meta": {{"schema_version": 1, "session_id": "{ID}"}}, "state": {{"messages": []}}}}',
        encoding="utf-8",
    )
    _old(*session.rglob("*"), session)
    idle_cleanup.delete_idle_mutation_blobs(sessions_root, 90)
    assert list((session / "mutations").iterdir()) == []

    plan = tracker.get_rollback_plan(1)
    assert plan.entries == []
    assert {Path(p).resolve(): r for p, r in plan.exclusions} == {
        a_file.resolve(): RollbackExclusionReason.BACKUP_REMOVED,
        b_file.resolve(): RollbackExclusionReason.BACKUP_REMOVED,
    }
    with pytest.raises(ValueError, match="idle cleanup"):
        tracker.rollback(1)
    assert b_file.exists()
    assert b_file.read_text(encoding="utf-8") == "original A\n"


def test_intact_later_turn_restores_normally_while_cross_cleanup_window_is_protected(tmp_path: Path) -> None:
    """Rolling back only the intact Turn 2 restores c; rolling back across cleaned Turn 1 protects c."""
    sessions_root = tmp_path / "sessions"
    session = sessions_root / ID
    work = tmp_path / "work"
    work.mkdir()
    a_file = work / "a.txt"
    c_file = work / "c.txt"
    a_file.write_text("A original\n", encoding="utf-8", newline="\n")
    c_file.write_text("C original\n", encoding="utf-8", newline="\n")

    store = SnapshotStore(session)
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    tracker.pre_snapshot([str(a_file)])
    a_file.unlink()
    assert tracker.record(str(a_file), MutationOp.DELETE, MutationSource.SHELL, "sh1") is not None

    (session / "session.json").write_text(
        f'{{"meta": {{"schema_version": 1, "session_id": "{ID}"}}, "state": {{"messages": []}}}}',
        encoding="utf-8",
    )
    _old(*session.rglob("*"), session)
    idle_cleanup.delete_idle_mutation_blobs(sessions_root, 90)
    assert list((session / "mutations").iterdir()) == []

    tracker.start_turn(2)
    mc = tracker.record(str(c_file), MutationOp.MODIFY, MutationSource.EDIT_FILE, "e2")
    assert mc is not None
    c_file.write_text("C edited after resume\n", encoding="utf-8", newline="\n")
    tracker.record_after(mc)

    # Cross-boundary rollback across cleaned Turn 1 refuses destructive writes to c.
    plan_cross = tracker.get_rollback_plan(2)
    assert plan_cross.entries == []
    assert {Path(p).resolve(): r for p, r in plan_cross.exclusions} == {
        a_file.resolve(): RollbackExclusionReason.BACKUP_REMOVED,
    }

    assert plan_cross.blocked_by_missing_backup
    before_turns = tracker.get_all_turns()
    intact_blob = store.mutations_dir / mc.before_hash
    for rollback in (lambda: tracker.rollback(2), lambda: tracker.rollback_turns({1, 2})):
        with pytest.raises(ValueError, match="idle cleanup"):
            rollback()
        assert tracker.get_all_turns() == before_turns
        assert c_file.read_text(encoding="utf-8") == "C edited after resume\n"
        assert intact_blob.is_file()

    # Rolling back only the intact Turn 2 still restores c cleanly.
    plan_t2 = tracker.get_rollback_plan(1)
    assert {Path(p).resolve() for p, _ in plan_t2.entries} == {c_file.resolve()}
    assert plan_t2.exclusions == []
    tracker.rollback(1)
    assert c_file.read_text(encoding="utf-8") == "C original\n"


def test_64_hex_file_whose_content_does_not_match_sha256_is_preserved(tmp_path: Path) -> None:
    """A 64-hex file under mutations/ whose content digest does not match its name is not deleted."""
    session = _make_idle_session(tmp_path, blob_count=1)
    decoy_name = hashlib.sha256(b"other content").hexdigest()
    decoy = session / "mutations" / decoy_name
    decoy.write_bytes(b"user file with unrelated content")
    _old(decoy, session / "mutations", session)

    idle_cleanup.delete_idle_mutation_blobs(tmp_path, 90)
    assert [p.name for p in (session / "mutations").iterdir()] == [decoy_name]
    assert decoy.read_bytes() == b"user file with unrelated content"


def test_settings_disk_guard_blocks_unconfirmed_re_enable_when_disk_changed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """If another window changed max_idle_days from 30 to 0 (even via dotted key), write is rejected without rewriting."""
    from chrys.foundation.config import settings_store

    cfg = tmp_path / "settings.yaml"
    valid_root = tmp_path / "root"
    (valid_root / "sessions").mkdir(parents=True)
    original_text = (
        f"# keep comment\nstorage:\n  session_root_dir: {valid_root}\n"
        "mutations:\n  snapshot:\n    max_idle_days: 30\nmutations.snapshot.max_idle_days: 0\n"
    )
    cfg.write_text(original_text, encoding="utf-8")
    monkeypatch.setattr(settings_store, "user_settings_path", lambda: cfg)

    res = settings_store.persist(
        {"mutations.snapshot.max_idle_days": 60},
    )
    assert not res.ok
    assert "mutations.snapshot.max_idle_days" in res.rejected
    assert cfg.read_text(encoding="utf-8") == original_text
    assert not (tmp_path / "settings.yaml.bak").exists()


def test_chained_cross_turn_shell_move_after_idle_cleanup_protects_final_copy(tmp_path: Path) -> None:
    """Turn 1: a -> b (cleaned) -> Turn 2: b -> c -> cross-turn rollback keeps c via MOVE_POISONED."""
    sessions_root = tmp_path / "sessions"
    session = sessions_root / ID
    work = tmp_path / "work"
    work.mkdir()
    a_file = work / "a.txt"
    b_file = work / "b.txt"
    c_file = work / "c.txt"
    a_file.write_text("original A\n", encoding="utf-8", newline="\n")

    store = SnapshotStore(session)
    tracker = MutationTracker(store)

    tracker.start_turn(1)
    tracker.pre_snapshot([str(a_file)])
    a_file.unlink()
    b_file.write_text("original A + turn1\n", encoding="utf-8", newline="\n")
    assert tracker.record(str(a_file), MutationOp.DELETE, MutationSource.SHELL, "sh1") is not None
    assert tracker.record(str(b_file), MutationOp.CREATE, MutationSource.SHELL, "sh1") is not None

    (session / "session.json").write_text(
        f'{{"meta": {{"schema_version": 1, "session_id": "{ID}"}}, "state": {{"messages": []}}}}',
        encoding="utf-8",
    )
    _old(*session.rglob("*"), session)
    idle_cleanup.delete_idle_mutation_blobs(sessions_root, 90)
    assert list((session / "mutations").iterdir()) == []

    tracker.start_turn(2)
    tracker.pre_snapshot([str(b_file)])
    b_file.unlink()
    c_file.write_text("original A + turn1 + turn2\n", encoding="utf-8", newline="\n")
    assert tracker.record(str(b_file), MutationOp.DELETE, MutationSource.SHELL, "sh2") is not None
    assert tracker.record(str(c_file), MutationOp.CREATE, MutationSource.SHELL, "sh2") is not None

    plan = tracker.get_rollback_plan(2)
    assert plan.entries == []
    assert {Path(p).resolve(): r for p, r in plan.exclusions} == {
        a_file.resolve(): RollbackExclusionReason.BACKUP_REMOVED,
    }
    with pytest.raises(ValueError, match="idle cleanup"):
        tracker.rollback(2)
    assert c_file.exists()
    assert c_file.read_text(encoding="utf-8") == "original A + turn1 + turn2\n"


def test_copy_chain_after_idle_cleanup_protects_copied_file_on_cross_turn_rollback(tmp_path: Path) -> None:
    """Turn 1: mv a b (cleaned) -> Turn 2: cp b c -> Turn 3: overwrite b -> rollback 3 turns keeps c."""
    sessions_root = tmp_path / "sessions"
    session = sessions_root / ID
    work = tmp_path / "work"
    work.mkdir()
    a_file = work / "a.txt"
    b_file = work / "b.txt"
    c_file = work / "c.txt"
    a_file.write_text("original A\n", encoding="utf-8", newline="\n")

    store = SnapshotStore(session)
    tracker = MutationTracker(store)

    tracker.start_turn(1)
    tracker.pre_snapshot([str(a_file)])
    a_file.unlink()
    b_file.write_text("original A + turn1\n", encoding="utf-8", newline="\n")
    assert tracker.record(str(a_file), MutationOp.DELETE, MutationSource.SHELL, "sh1") is not None
    assert tracker.record(str(b_file), MutationOp.CREATE, MutationSource.SHELL, "sh1") is not None

    (session / "session.json").write_text(
        f'{{"meta": {{"schema_version": 1, "session_id": "{ID}"}}, "state": {{"messages": []}}}}',
        encoding="utf-8",
    )
    _old(*session.rglob("*"), session)
    idle_cleanup.delete_idle_mutation_blobs(sessions_root, 90)
    assert list((session / "mutations").iterdir()) == []

    # Turn 2: `cp b c` (only c is recorded as CREATE; b is unchanged).
    tracker.start_turn(2)
    c_file.write_text("original A + turn1\n", encoding="utf-8", newline="\n")
    assert tracker.record(str(c_file), MutationOp.CREATE, MutationSource.SHELL, "sh2") is not None

    # Turn 3: overwrite b via edit_file.
    tracker.start_turn(3)
    mb = tracker.record(str(b_file), MutationOp.MODIFY, MutationSource.EDIT_FILE, "e3")
    assert mb is not None
    b_file.write_text("overwritten B\n", encoding="utf-8", newline="\n")
    tracker.record_after(mb)

    plan = tracker.get_rollback_plan(3)
    assert plan.entries == []
    assert {Path(p).resolve(): r for p, r in plan.exclusions} == {
        a_file.resolve(): RollbackExclusionReason.BACKUP_REMOVED,
    }
    with pytest.raises(ValueError, match="idle cleanup"):
        tracker.rollback(3)
    assert c_file.exists()
    assert c_file.read_text(encoding="utf-8") == "original A + turn1\n"


def test_settings_disk_guard_treats_invalid_ancestor_as_disabled(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Invalid ``mutations: false`` or ``storage: false`` blocks unconfirmed writes that would enable cleanup."""
    from chrys.foundation.config import settings_store

    cfg = tmp_path / "settings.yaml"
    valid_root = tmp_path / "custom-root"
    (valid_root / "sessions").mkdir(parents=True)
    original_text = (
        f"storage:\n  session_root_dir: {valid_root}\nmutations: false\nmutations.snapshot.max_idle_days: 30\n"
    )
    cfg.write_text(original_text, encoding="utf-8")
    monkeypatch.setattr(settings_store, "user_settings_path", lambda: cfg)

    res = settings_store.persist({"mutations.snapshot.max_idle_days": 60})
    assert not res.ok
    assert cfg.read_text(encoding="utf-8") == original_text

    # Fixing ``storage: false`` while ``max_idle_days: 30`` is on disk would also enable cleanup 0 -> 30.
    storage_text = "storage: false\nmutations:\n  snapshot:\n    max_idle_days: 30\n"
    cfg.write_text(storage_text, encoding="utf-8")
    res_storage = settings_store.persist(
        {"storage.session_root_dir": str(valid_root)},
    )
    assert not res_storage.ok
    assert cfg.read_text(encoding="utf-8") == storage_text

    # Replacing an unusable root (a regular file) with a valid root while max_idle_days=30 also enables 0 -> 30.
    monkeypatch.delenv("CHRYS_SESSION_ROOT_DIR", raising=False)
    unusable_root = tmp_path / "not-a-dir"
    unusable_root.write_text("file", encoding="utf-8")
    unusable_text = f"storage:\n  session_root_dir: {unusable_root}\nmutations:\n  snapshot:\n    max_idle_days: 30\n"
    cfg.write_text(unusable_text, encoding="utf-8")
    res_unusable = settings_store.persist(
        {"storage.session_root_dir": str(valid_root)},
    )
    assert not res_unusable.ok
    assert cfg.read_text(encoding="utf-8") == unusable_text


def test_copy_overwriting_preexisting_file_after_idle_cleanup_is_protected(tmp_path: Path) -> None:
    """Turn 1: mv a b (cleaned) -> Turn 2: cp b onto pre-existing c -> Turn 3: overwrite b -> rollback keeps c."""
    sessions_root = tmp_path / "sessions"
    session = sessions_root / ID
    work = tmp_path / "work"
    work.mkdir()
    a_file = work / "a.txt"
    b_file = work / "b.txt"
    c_file = work / "c.txt"
    a_file.write_text("original A\n", encoding="utf-8", newline="\n")
    c_file.write_text("old C\n", encoding="utf-8", newline="\n")

    store = SnapshotStore(session)
    tracker = MutationTracker(store)

    tracker.start_turn(1)
    tracker.pre_snapshot([str(a_file)])
    a_file.unlink()
    b_file.write_text("original A + turn1\n", encoding="utf-8", newline="\n")
    assert tracker.record(str(a_file), MutationOp.DELETE, MutationSource.SHELL, "sh1") is not None
    assert tracker.record(str(b_file), MutationOp.CREATE, MutationSource.SHELL, "sh1") is not None

    (session / "session.json").write_text(
        f'{{"meta": {{"schema_version": 1, "session_id": "{ID}"}}, "state": {{"messages": []}}}}',
        encoding="utf-8",
    )
    _old(*session.rglob("*"), session)
    idle_cleanup.delete_idle_mutation_blobs(sessions_root, 90)
    assert list((session / "mutations").iterdir()) == []

    # Turn 2: `cp b c` overwrites pre-existing c.
    tracker.start_turn(2)
    tracker.pre_snapshot([str(c_file)])
    c_file.write_text("original A + turn1\n", encoding="utf-8", newline="\n")
    assert tracker.record(str(c_file), MutationOp.MODIFY, MutationSource.SHELL, "sh2") is not None

    # Turn 3: overwrite b.
    tracker.start_turn(3)
    mb = tracker.record(str(b_file), MutationOp.MODIFY, MutationSource.EDIT_FILE, "e3")
    assert mb is not None
    b_file.write_text("overwritten B\n", encoding="utf-8", newline="\n")
    tracker.record_after(mb)

    plan = tracker.get_rollback_plan(3)
    assert plan.entries == []
    assert {Path(p).resolve(): r for p, r in plan.exclusions} == {
        a_file.resolve(): RollbackExclusionReason.BACKUP_REMOVED,
    }
    with pytest.raises(ValueError, match="idle cleanup"):
        tracker.rollback(3)
    assert c_file.read_text(encoding="utf-8") == "original A + turn1\n"


def test_strip_windows_extended_prefix() -> None:
    from chrys.foundation.platform.files import _strip_windows_extended_prefix

    assert _strip_windows_extended_prefix(r"\\?\C:\Users\demo\file.txt") == r"C:\Users\demo\file.txt"
    assert _strip_windows_extended_prefix(r"\\?\UNC\server\share\file.txt") == r"\\server\share\file.txt"
    assert _strip_windows_extended_prefix(r"C:\Users\demo\file.txt") == r"C:\Users\demo\file.txt"


@pytest.mark.parametrize("existed", [False, True])
def test_cleanup_protects_create_turn_but_allows_no_change_turn(tmp_path: Path, existed: bool) -> None:
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    target = tmp_path / "target"
    if existed:
        target.write_text("same", encoding="utf-8")
    tracker.start_turn(1)
    mutation = tracker.record(
        str(target), MutationOp.MODIFY if existed else MutationOp.CREATE, MutationSource.WRITE_FILE, "write"
    )
    assert mutation is not None
    target.write_text("same", encoding="utf-8")
    tracker.record_after(mutation, settled=True)
    for blob in store.mutations_dir.iterdir():
        blob.unlink()
    plan = tracker.get_rollback_plan_for_turns({1})
    if existed:
        assert not plan.blocked_by_missing_backup
        tracker.rollback_turns({1}, plan=plan)
        assert target.read_text(encoding="utf-8") == "same"
    else:
        assert plan.blocked_by_missing_backup
        assert plan.entries == []
        with pytest.raises(ValueError, match="refused"):
            tracker.rollback_turns({1}, plan=plan)
        assert target.read_text(encoding="utf-8") == "same"


def test_supplied_rollback_plan_does_not_rescan_blobs(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    target = tmp_path / "target"
    tracker.start_turn(1)
    mutation = tracker.record(str(target), MutationOp.CREATE, MutationSource.WRITE_FILE, "write")
    assert mutation is not None
    target.write_text("new", encoding="utf-8")
    tracker.record_after(mutation)
    plan = tracker.get_rollback_plan_for_turns([1])

    def unexpected_scan(*args, **kwargs):
        pytest.fail("supplied rollback plan must not be rebuilt")

    monkeypatch.setattr(tracker, "get_rollback_plan_for_turns", unexpected_scan)
    tracker.rollback_turns([1], plan=plan)
    assert not target.exists()


@pytest.mark.parametrize("failure", ["open", "read"])
@pytest.mark.parametrize("entrypoint", ["rollback", "rollback_turns", "restore_files"])
def test_unreadable_move_blob_blocks_rollback_without_deleting_destination(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, failure: str, entrypoint: str
) -> None:
    src = tmp_path / "source.txt"
    dst = tmp_path / "destination.txt"
    src.write_text("precious", encoding="utf-8")
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    mutation = tracker.record(str(dst), MutationOp.MOVE, MutationSource.WRITE_FILE, "move", old_path=str(src))
    src.rename(dst)
    tracker.record_after(mutation)
    before = tracker.serialize()
    broken_stream = fail_blob_reads(monkeypatch, set(store.mutations_dir.iterdir()), on_open=failure == "open")
    plan = tracker.get_rollback_plan(1)
    assert plan.blocked_by_missing_backup is (failure == "open")
    with pytest.raises(ValueError, match="refused"):
        if entrypoint == "rollback":
            tracker.rollback(1)
        elif entrypoint == "rollback_turns":
            tracker.rollback_turns({1}, plan=plan)
        else:
            tracker.restore_files(plan)
    if failure == "read":
        broken_stream.return_value.read.assert_called()
    assert tracker.serialize() == before
    assert not src.exists()
    assert dst.read_text(encoding="utf-8") == "precious"


def test_missing_modified_blob_is_backup_removed_not_policy_skip(tmp_path: Path) -> None:
    target = tmp_path / "target"
    target.write_text("before", encoding="utf-8")
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    mutation = tracker.record(str(target), MutationOp.MODIFY, MutationSource.WRITE_FILE, "edit")
    target.write_text("after", encoding="utf-8")
    tracker.record_after(mutation)
    store.remove_all()
    plan = tracker.get_rollback_plan(1)
    assert plan.blocked_by_missing_backup
    assert plan.exclusions == [(str(target), RollbackExclusionReason.BACKUP_REMOVED)]


def test_missing_old_no_change_blob_does_not_block_other_path(tmp_path: Path) -> None:
    a, b = tmp_path / "a", tmp_path / "b"
    a.write_text("unchanged", encoding="utf-8")
    b.write_text("before", encoding="utf-8")
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    unchanged = tracker.record(str(a), MutationOp.MODIFY, MutationSource.WRITE_FILE, "noop")
    tracker.record_after(unchanged, settled=True)
    assert unchanged.proves_no_change
    store.remove_blobs({unchanged.before_hash})
    tracker.start_turn(2)
    changed = tracker.record(str(b), MutationOp.MODIFY, MutationSource.WRITE_FILE, "edit")
    b.write_text("after", encoding="utf-8")
    tracker.record_after(changed)
    plan = tracker.get_rollback_plan_for_turns({1, 2})
    assert not plan.blocked_by_missing_backup
    assert plan.paths == {str(b)}
    assert plan.exclusions == []
    results = tracker.rollback_turns({1, 2}, plan=plan)
    assert all(result.ok for result in results)
    assert b.read_text(encoding="utf-8") == "before"
    assert a.read_text(encoding="utf-8") == "unchanged"


@pytest.mark.parametrize("all_blobs_removed", [False, True])
def test_blocked_window_labels_only_paths_with_missing_backup(tmp_path: Path, all_blobs_removed: bool) -> None:
    existing, created = tmp_path / "existing", tmp_path / "created"
    existing.write_text("before", encoding="utf-8")
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    modified = tracker.record(str(existing), MutationOp.MODIFY, MutationSource.WRITE_FILE, "modify")
    existing.write_text("after", encoding="utf-8")
    tracker.record_after(modified, settled=True)
    mutation = tracker.record(str(created), MutationOp.CREATE, MutationSource.WRITE_FILE, "create")
    created.write_text("new", encoding="utf-8")
    tracker.record_after(mutation, settled=True)
    if all_blobs_removed:
        store.remove_all()
    else:
        store.remove_blobs({modified.before_hash})
    plan = tracker.get_rollback_plan(1)
    assert plan.blocked_by_missing_backup
    assert plan.entries == []
    missing = [created, existing] if all_blobs_removed else [existing]
    assert plan.exclusions == [(str(path), RollbackExclusionReason.BACKUP_REMOVED) for path in missing]


def test_prepare_rollback_stream_verifies_intermediate_blob_eio(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import errno

    target = tmp_path / "target"
    target.write_text("A", encoding="utf-8")
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    m1 = tracker.record(str(target), MutationOp.MODIFY, MutationSource.WRITE_FILE, "edit1")
    target.write_text("B", encoding="utf-8")
    tracker.record_after(m1, settled=True)
    tracker.start_turn(2)
    m2 = tracker.record(str(target), MutationOp.MODIFY, MutationSource.WRITE_FILE, "edit2")
    target.write_text("C", encoding="utf-8")
    tracker.record_after(m2, settled=True)

    plan = tracker.get_rollback_plan(2)
    hash_b = m1.after_hash
    assert hash_b is not None and hash_b in plan.required_blobs
    orig_open = Path.open

    class _EioHandle:
        def __enter__(self) -> _EioHandle:
            return self

        def __exit__(self, *_args: object) -> bool:
            return False

        def read(self, _size: int = -1) -> bytes:
            raise OSError(errno.EIO, "simulated intermediate blob EIO")

    def _open_with_eio(path: Path, *args: object, **kwargs: object) -> object:
        if path.name == hash_b:
            return _EioHandle()
        return orig_open(path, *args, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(Path, "open", _open_with_eio)
    assert tracker.prepare_rollback(plan) is None
    with pytest.raises(ValueError, match="missing or unreadable backups"):
        tracker.rollback_turns({1, 2}, plan=plan)
    assert target.read_text(encoding="utf-8") == "C"
    assert len(tracker.get_all_turns()) == 2


def test_prepared_rollback_consumes_bounded_preread_bytes_without_second_read(tmp_path: Path) -> None:
    target = tmp_path / "target"
    target.write_text("before", encoding="utf-8")
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    mutation = tracker.record(str(target), MutationOp.MODIFY, MutationSource.WRITE_FILE, "edit")
    target.write_text("after", encoding="utf-8")
    tracker.record_after(mutation, settled=True)
    plan = tracker.get_rollback_plan(1)
    contents = tracker.prepare_rollback(plan)
    assert contents is not None
    store.remove_all()
    results = tracker.rollback_turns({1}, plan=plan, blob_contents=contents)
    assert all(result.ok for result in results)
    assert target.read_text(encoding="utf-8") == "before"
    assert tracker.get_all_turns() == []


def test_failed_modify_does_not_block_independent_create_rollback(tmp_path: Path) -> None:
    from chrys.service.mutations.types import RestoreOutcome

    modified_file, created_file = tmp_path / "a.txt", tmp_path / "b.txt"
    modified_file.write_text("a0", encoding="utf-8")
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    ma = tracker.record(str(modified_file), MutationOp.MODIFY, MutationSource.WRITE_FILE, "edit-a")
    modified_file.write_text("a1", encoding="utf-8")
    tracker.record_after(ma, settled=True)
    mb = tracker.record(str(created_file), MutationOp.CREATE, MutationSource.WRITE_FILE, "create-b")
    created_file.write_text("b1", encoding="utf-8")
    tracker.record_after(mb, settled=True)

    modified_file.unlink()
    modified_file.mkdir()
    results = tracker.rollback_turns({1})
    by_path = {result.path: result.outcome for result in results}
    assert by_path[str(modified_file.resolve())] is RestoreOutcome.FAILED
    assert by_path[str(created_file.resolve())] is RestoreOutcome.APPLIED
    assert not created_file.exists()


def test_same_path_no_op_turn_does_not_block_newer_turn_rollback(tmp_path: Path) -> None:
    target = tmp_path / "same.txt"
    target.write_text("A", encoding="utf-8")
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    tracker.start_turn(1)
    m1 = tracker.record(str(target), MutationOp.MODIFY, MutationSource.WRITE_FILE, "noop")
    target.write_text("A", encoding="utf-8")
    tracker.record_after(m1, settled=True)
    assert m1.proves_no_change
    assert m1.before_hash is not None
    store.remove_blobs({m1.before_hash})

    target.write_text("B", encoding="utf-8")
    tracker.start_turn(2)
    m2 = tracker.record(str(target), MutationOp.MODIFY, MutationSource.WRITE_FILE, "edit")
    target.write_text("C", encoding="utf-8")
    tracker.record_after(m2, settled=True)

    plan = tracker.get_rollback_plan(2)
    assert not plan.blocked_by_missing_backup
    results = tracker.rollback(2)
    assert all(result.ok for result in results)
    assert target.read_text(encoding="utf-8") == "B"


def test_same_content_rewrite_intact_backup_restores_original_and_matches_modal_preview(tmp_path: Path) -> None:
    """An intact same-content rewrite preserves the original snapshot across later turns."""
    from chrys.service.mutations.rollback_entries import _build_cumulative_entries

    target = tmp_path / "same.txt"
    target.write_text("A", encoding="utf-8")
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)

    tracker.start_turn(1)
    m1 = tracker.record(str(target), MutationOp.MODIFY, MutationSource.WRITE_FILE, "noop")
    target.write_text("A", encoding="utf-8")
    tracker.record_after(m1, settled=True)
    assert m1.proves_no_change
    assert m1.before_hash is not None

    # User removes the file between turns; turn 2 recreates it with B.
    target.unlink()
    tracker.start_turn(2)
    m2 = tracker.record(str(target), MutationOp.CREATE, MutationSource.WRITE_FILE, "recreate")
    target.write_text("B", encoding="utf-8")
    tracker.record_after(m2, settled=True)

    plan = tracker.get_rollback_plan_for_turns({1, 2})
    assert not plan.blocked_by_missing_backup
    assert dict(plan.entries)[str(target)].existed is True
    assert dict(plan.entries)[str(target)].content_hash == m1.before_hash

    entries = _build_cumulative_entries(tracker, from_turn_id=1, cwd=str(tmp_path))
    assert len(entries) == 1
    assert entries[0].before_text == "A"
    assert entries[0].after_text == "B"

    results = tracker.rollback_turns({1, 2})
    assert all(result.ok for result in results)
    assert target.read_text(encoding="utf-8") == "A"


def test_failed_edit_on_missing_file_does_not_shadow_later_move_source(tmp_path: Path) -> None:
    """A no-op failed edit on a nonexistent file must not overwrite a later turn's move source snapshot."""
    from chrys.service.mutations.rollback_entries import _build_cumulative_entries

    src = tmp_path / "user.txt"
    dst = tmp_path / "archive.txt"
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)

    # Turn 1: failed edit on a file that did not exist yet (existed=False, proves_no_change=True).
    tracker.start_turn(1)
    m1 = tracker.record(str(src), MutationOp.MODIFY, MutationSource.EDIT_FILE, "failed-edit")
    tracker.record_after(m1, settled=True)
    assert m1.proves_no_change

    # User creates user.txt between turns; Turn 2 moves user.txt -> archive.txt.
    src.write_text("precious", encoding="utf-8")
    tracker.start_turn(2)
    m_del = tracker.record(str(src), MutationOp.DELETE, MutationSource.SHELL, "mv-src")
    m_cre = tracker.record(str(dst), MutationOp.CREATE, MutationSource.SHELL, "mv-dst")
    src.rename(dst)
    tracker.record_after(m_del, settled=True)
    tracker.record_after(m_cre, settled=True)

    plan = tracker.get_rollback_plan_for_turns({1, 2})
    assert not plan.blocked_by_missing_backup
    plan_snaps = dict(plan.entries)
    assert plan_snaps[str(src)].existed is True
    assert plan_snaps[str(dst)].existed is False

    entries = _build_cumulative_entries(tracker, from_turn_id=1, cwd=str(tmp_path))
    by_path = {entry.path: entry for entry in entries}
    assert by_path[str(src)].before_text == "precious"
    assert by_path[str(dst)].after_text == "precious"

    results = tracker.rollback_turns({1, 2})
    assert all(result.ok for result in results)
    assert src.read_text(encoding="utf-8") == "precious"
    assert not dst.exists()


def test_same_content_rewrite_missing_backup_preview_matches_newer_turn_plan(tmp_path: Path) -> None:
    """When an earlier no-op backup is missing, modal preview uses the same newer snapshot as the plan."""
    from chrys.service.mutations.rollback_entries import _build_cumulative_entries

    target = tmp_path / "same.txt"
    target.write_text("A", encoding="utf-8")
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)

    tracker.start_turn(1)
    m1 = tracker.record(str(target), MutationOp.MODIFY, MutationSource.WRITE_FILE, "noop")
    target.write_text("A", encoding="utf-8")
    tracker.record_after(m1, settled=True)
    assert m1.before_hash is not None
    store.remove_blobs({m1.before_hash})

    target.write_text("B", encoding="utf-8")
    tracker.start_turn(2)
    m2 = tracker.record(str(target), MutationOp.MODIFY, MutationSource.WRITE_FILE, "edit")
    target.write_text("C", encoding="utf-8")
    tracker.record_after(m2, settled=True)
    assert m2.before_hash is not None

    plan = tracker.get_rollback_plan_for_turns({1, 2})
    assert not plan.blocked_by_missing_backup
    assert dict(plan.entries)[str(target)].content_hash == m2.before_hash

    entries = _build_cumulative_entries(tracker, from_turn_id=1, cwd=str(tmp_path))
    assert len(entries) == 1
    assert entries[0].before_text == "B"
    assert entries[0].after_text == "C"


def test_recent_non_blob_entries_do_not_block_cleaning_old_blobs(tmp_path: Path) -> None:
    """Recent non-blob files (e.g. .DS_Store) and subdirectories must not block cleaning old blobs."""
    sessions = tmp_path / "sessions"
    sdir = _make_idle_session(sessions, "abcdef123499", blob_count=2)
    blobs = sorted(p for p in (sdir / "mutations").iterdir() if p.is_file())
    ds_store = sdir / "mutations" / ".DS_Store"
    ds_store.write_bytes(b"finder-meta")
    subdir = sdir / "mutations" / "notes"
    subdir.mkdir()
    (subdir / "keep.txt").write_text("keep", encoding="utf-8")

    idle_cleanup.delete_idle_mutation_blobs(sessions, 7)

    for blob in blobs:
        assert not blob.exists()
    assert ds_store.is_file()
    assert (subdir / "keep.txt").is_file()


def test_prepare_rollback_cross_budget_retains_within_budget_and_rereads_over_budget(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Selected blobs within budget are retained in memory; over-budget blobs are stream-verified and re-read."""
    small = tmp_path / "a_small.txt"
    large = tmp_path / "b_large.txt"
    small.write_text("12345", encoding="utf-8")
    large.write_text("x" * 64, encoding="utf-8")
    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)

    tracker.start_turn(1)
    m_small = tracker.record(str(small), MutationOp.MODIFY, MutationSource.WRITE_FILE, "small")
    small.write_text("small-after", encoding="utf-8")
    tracker.record_after(m_small, settled=True)
    m_large = tracker.record(str(large), MutationOp.MODIFY, MutationSource.WRITE_FILE, "large")
    large.write_text("large-after", encoding="utf-8")
    tracker.record_after(m_large, settled=True)
    assert m_small.before_hash is not None and m_large.before_hash is not None

    monkeypatch.setattr(tracker, "_PREREAD_BUDGET_BYTES", 16)
    plan = tracker.get_rollback_plan_for_turns({1})
    blob_contents = tracker.prepare_rollback(plan)
    assert blob_contents is not None
    assert m_small.before_hash in blob_contents
    assert m_large.before_hash not in blob_contents

    results = tracker.rollback_turns({1}, plan=plan, blob_contents=blob_contents)
    assert all(result.ok for result in results)
    assert small.read_text(encoding="utf-8") == "12345"
    assert large.read_text(encoding="utf-8") == "x" * 64


def test_foreign_backups_do_not_block_owned_rollback_when_cleaned(tmp_path: Path) -> None:
    from chrys.service.mutations.types import MutationProvenance

    store = SnapshotStore(tmp_path / "session")
    tracker = MutationTracker(store)
    peer = tmp_path / "peer"
    mine = tmp_path / "mine"
    tracker.start_turn(1)
    peer.write_text("peer before", encoding="utf-8")
    foreign = tracker.record(
        str(peer), MutationOp.MODIFY, MutationSource.EDIT_FILE, "peer", provenance=MutationProvenance.FOREIGN
    )
    assert foreign is not None
    peer.write_text("peer after", encoding="utf-8")
    tracker.record_after(foreign, settled=True)
    store.remove_all()

    tracker.start_turn(2)
    mine.write_text("before", encoding="utf-8")
    own = tracker.record(str(mine), MutationOp.MODIFY, MutationSource.EDIT_FILE, "mine")
    assert own is not None
    mine.write_text("after", encoding="utf-8")
    tracker.record_after(own, settled=True)
    plan = tracker.get_rollback_plan(2)
    assert plan.paths == {str(mine)}
    assert plan.exclusions == [(str(peer), RollbackExclusionReason.FOREIGN)]
    assert not plan.blocked_by_missing_backup
    tracker.rollback(2)
    assert mine.read_text(encoding="utf-8") == "before"
    assert peer.read_text(encoding="utf-8") == "peer after"


def test_cleanup_yields_between_slow_unlinks_and_rechecks_session(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from types import SimpleNamespace

    session = _make_idle_session(tmp_path)
    clock = 0.0
    acquired = []

    def monotonic() -> float:
        nonlocal clock
        clock += 0.06
        return clock

    def open_session(_seconds: float) -> None:
        lock = FileLock(session_active_lock_path(tmp_path, ID), timeout=0)
        lock.acquire()
        acquired.append(lock)

    monkeypatch.setattr(idle_cleanup, "time", SimpleNamespace(monotonic=monotonic, sleep=open_session, time=time.time))
    try:
        idle_cleanup.delete_idle_mutation_blobs(tmp_path, 90)
        assert len(acquired) == 1
        assert len(list((session / "mutations").iterdir())) == 2
    finally:
        for lock in acquired:
            lock.release()
