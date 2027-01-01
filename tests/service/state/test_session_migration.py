# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for the session-migration service (copy sessions between two roots)."""

from __future__ import annotations

import errno
import json
import os
import shutil
import stat
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest

import chrys.service.state.session_migration as migration_module
from chrys.foundation.platform.files import secure_open_owner_only_binary
from chrys.foundation.util.lock import FileLock
from chrys.service.state.session_migration import (
    MigrationItem,
    SessionMigrationError,
    plan_session_migration,
    run_session_migration,
)
from chrys.service.state.session_mru import SESSION_MRU_FILE_NAME
from chrys.service.state.store import (
    SESSION_FILE_NAME,
    session_active_lock_path,
    session_dir_candidates,
    session_write_lock_path,
)
from tests.support.secure_files import plant_owner_only_bytes
from tests.support.waiting import ENGINE_TURN_TIMEOUT


def _make_session(root: Path, short_id: str, *, text: str = "hello") -> Path:
    session_dir = root / short_id
    session_dir.mkdir(parents=True)
    (session_dir / SESSION_FILE_NAME).write_text(json.dumps({"meta": {"session_id": short_id}, "text": text}))
    snapshots = session_dir / "snapshots"
    snapshots.mkdir()
    (snapshots / "turn_1.json").write_text("{}")
    return session_dir


def _snapshot_tree(root: Path) -> dict[str, bytes | None]:
    """Relative path -> file bytes (None for directories) for the whole tree."""
    tree: dict[str, bytes | None] = {}
    for path in sorted(root.rglob("*")):
        rel = path.relative_to(root).as_posix()
        tree[rel] = None if path.is_dir() else path.read_bytes()
    return tree


def _symlink_or_skip(link: Path, target: Path, *, directory: bool) -> None:
    try:
        link.symlink_to(target, target_is_directory=directory)
    except OSError:
        pytest.skip("symlinks unavailable on this platform")


def _partials(root: Path) -> list[Path]:
    return [p for p in root.iterdir() if ".partial-" in p.name]


def test_plan_and_run_copy_sessions_into_fresh_destination(tmp_path: Path) -> None:
    src = tmp_path / "src"
    dst = tmp_path / "dst"
    first_session = _make_session(src, "aaaaaaaaaaaa")
    _make_session(src, "bbbbbbbbbbbb", text="second")
    source_image = first_session / "doc_converter" / "image-copied.png"
    source_image.parent.mkdir()
    plant_owner_only_bytes(source_image, b"copied-image")
    (src / ".locks").mkdir()
    (src / ".locks" / "stray.write.lock").write_text("")
    (src / SESSION_MRU_FILE_NAME).write_text("{}")
    before = _snapshot_tree(src)

    plan = plan_session_migration(src, dst)
    assert [item.session_id for item in plan.items] == ["aaaaaaaaaaaa", "bbbbbbbbbbbb"]
    assert all(not item.already_present and not item.legacy_file for item in plan.items)
    assert plan.rejected == ()
    # Planning creates nothing.
    assert not dst.exists()

    with patch.object(
        migration_module,
        "reharden_document_image_artifacts",
        wraps=migration_module.reharden_document_image_artifacts,
    ) as reharden:
        report = run_session_migration(plan)

    assert report.copied == ("aaaaaaaaaaaa", "bbbbbbbbbbbb")
    assert report.skipped_present == report.skipped_active == report.skipped_busy == ()
    assert report.failed == ()
    assert reharden.call_count == 2
    assert (dst / ".locks").is_dir()
    for short_id in ("aaaaaaaaaaaa", "bbbbbbbbbbbb"):
        assert _snapshot_tree(dst / short_id) == _snapshot_tree(src / short_id)
    with secure_open_owner_only_binary(dst / "aaaaaaaaaaaa" / "doc_converter" / "image-copied.png") as copied:
        assert copied.read() == b"copied-image"
    # Root-level lock files and the MRU index are never carried over.
    assert not (dst / ".locks" / "stray.write.lock").exists()
    assert not (dst / SESSION_MRU_FILE_NAME).exists()
    assert _partials(dst) == []
    # Source is untouched apart from the lock files the copy took under .locks/.
    after = _snapshot_tree(src)
    assert {k: v for k, v in after.items() if not k.startswith(".locks/")} == {
        k: v for k, v in before.items() if not k.startswith(".locks/")
    }
    assert {k for k in after if k.startswith(".locks/")} == {
        ".locks/stray.write.lock",
        ".locks/aaaaaaaaaaaa.active.lock",
        ".locks/aaaaaaaaaaaa.write.lock",
        ".locks/bbbbbbbbbbbb.active.lock",
        ".locks/bbbbbbbbbbbb.write.lock",
    }
    assert session_dir_candidates(dst) == [dst / "aaaaaaaaaaaa", dst / "bbbbbbbbbbbb"]


def test_run_skips_already_present_destination_without_overwriting(tmp_path: Path) -> None:
    src = tmp_path / "src"
    dst = tmp_path / "dst"
    _make_session(src, "aaaaaaaaaaaa", text="from-source")
    _make_session(dst, "aaaaaaaaaaaa", text="already-there")
    _make_session(src, "bbbbbbbbbbbb")

    plan = plan_session_migration(src, dst)
    assert {item.session_id: item.already_present for item in plan.items} == {
        "aaaaaaaaaaaa": True,
        "bbbbbbbbbbbb": False,
    }

    report = run_session_migration(plan)

    assert report.skipped_present == ("aaaaaaaaaaaa",)
    assert report.copied == ("bbbbbbbbbbbb",)
    assert "already-there" in (dst / "aaaaaaaaaaaa" / SESSION_FILE_NAME).read_text()


def test_run_treats_destination_appearing_after_plan_as_present(tmp_path: Path) -> None:
    src = tmp_path / "src"
    dst = tmp_path / "dst"
    _make_session(src, "aaaaaaaaaaaa", text="from-source")
    plan = plan_session_migration(src, dst)
    assert plan.items[0].already_present is False

    _make_session(dst, "aaaaaaaaaaaa", text="raced-in")
    report = run_session_migration(plan)

    assert report.skipped_present == ("aaaaaaaaaaaa",)
    assert report.copied == ()
    assert "raced-in" in (dst / "aaaaaaaaaaaa" / SESSION_FILE_NAME).read_text()


def test_run_rechecks_the_destination_after_taking_its_write_lock(tmp_path: Path) -> None:
    """A second migration that lands the same session while this one waits for
    the destination lock must be left alone — even a legacy flat file, which
    ``os.replace`` would otherwise silently overwrite."""
    import threading

    src = tmp_path / "src"
    dst = tmp_path / "dst"
    src.mkdir()
    (src / "legacylegacy.json").write_text(json.dumps({"meta": {"session_id": "legacylegacy"}, "text": "mine"}))
    plan = plan_session_migration(src, dst)
    assert [item.legacy_file for item in plan.items] == [True]
    (dst / ".locks").mkdir(parents=True)
    holder = FileLock(session_write_lock_path(dst, "legacylegacy"), timeout=1.0)
    holder.acquire()

    def land_the_other_copy_then_release() -> None:
        (dst / "legacylegacy.json").write_text(json.dumps({"meta": {"session_id": "legacylegacy"}, "text": "theirs"}))
        holder.release()

    timer = threading.Timer(0.2, land_the_other_copy_then_release)
    timer.start()
    try:
        report = run_session_migration(plan)
    finally:
        timer.join()

    assert report.skipped_present == ("legacylegacy",)
    assert report.copied == ()
    assert "theirs" in (dst / "legacylegacy.json").read_text()


def test_run_skips_session_whose_active_lock_is_held(tmp_path: Path) -> None:
    src = tmp_path / "src"
    dst = tmp_path / "dst"
    _make_session(src, "aaaaaaaaaaaa")
    _make_session(src, "bbbbbbbbbbbb")
    (src / ".locks").mkdir()
    holder = FileLock(session_active_lock_path(src, "aaaaaaaaaaaa"), timeout=1.0)
    holder.acquire()
    try:
        report = run_session_migration(plan_session_migration(src, dst))
    finally:
        holder.release()

    assert report.skipped_active == ("aaaaaaaaaaaa",)
    assert report.copied == ("bbbbbbbbbbbb",)
    assert not (dst / "aaaaaaaaaaaa").exists()
    assert (dst / "bbbbbbbbbbbb" / SESSION_FILE_NAME).exists()


def test_run_holds_source_active_lock_while_copying(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    src = tmp_path / "src"
    dst = tmp_path / "dst"
    _make_session(src, "aaaaaaaaaaaa")
    real_copytree = shutil.copytree
    contended: list[str] = []

    # copytree recurses through the module attribute, so nested calls land
    # here too (positionally); only probe the session-root call.
    def probing_copytree(source: object, *args: object, **kwargs: object) -> object:
        source_path = Path(str(source))
        if source_path.parent == src:
            probe = FileLock(session_active_lock_path(src, source_path.name), timeout=0)
            try:
                probe.acquire()
            except TimeoutError:
                contended.append(source_path.name)
            else:
                probe.release()
        return real_copytree(source, *args, **kwargs)

    monkeypatch.setattr(shutil, "copytree", probing_copytree)
    report = run_session_migration(plan_session_migration(src, dst))

    assert report.copied == ("aaaaaaaaaaaa",)
    assert contended == ["aaaaaaaaaaaa"]
    # Released afterwards: the lock is free again.
    with FileLock(session_active_lock_path(src, "aaaaaaaaaaaa"), timeout=0):
        pass


@pytest.mark.parametrize("busy_root", ["source", "destination"])
def test_run_skips_session_whose_write_lock_is_busy(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, busy_root: str
) -> None:
    monkeypatch.setattr(migration_module, "MIGRATION_WRITE_LOCK_TIMEOUT_SECONDS", 0.05)
    src = tmp_path / "src"
    dst = tmp_path / "dst"
    _make_session(src, "aaaaaaaaaaaa")
    _make_session(src, "bbbbbbbbbbbb")
    lock_root = src if busy_root == "source" else dst
    (lock_root / ".locks").mkdir(parents=True)
    holder = FileLock(session_write_lock_path(lock_root, "aaaaaaaaaaaa"), timeout=1.0)
    holder.acquire()
    try:
        report = run_session_migration(plan_session_migration(src, dst))
    finally:
        holder.release()

    assert report.skipped_busy == ("aaaaaaaaaaaa",)
    assert report.copied == ("bbbbbbbbbbbb",)
    assert not (dst / "aaaaaaaaaaaa").exists()


def test_failed_session_does_not_stop_others_and_leaves_no_partial(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    src = tmp_path / "src"
    dst = tmp_path / "dst"
    for short_id in ("aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc"):
        _make_session(src, short_id)
    real_copytree = shutil.copytree

    def failing_copytree(source: object, destination: object, *args: object, **kwargs: object) -> object:
        if Path(str(source)) == src / "bbbbbbbbbbbb":
            # Leave a half-written partial behind so cleanup has work to do.
            Path(str(destination)).mkdir(exist_ok=True)
            (Path(str(destination)) / SESSION_FILE_NAME).write_text("{}")
            raise OSError("boom")
        return real_copytree(source, destination, *args, **kwargs)

    monkeypatch.setattr(shutil, "copytree", failing_copytree)
    report = run_session_migration(plan_session_migration(src, dst))

    assert report.copied == ("aaaaaaaaaaaa", "cccccccccccc")
    assert report.failed == ((src / "bbbbbbbbbbbb", "boom"),)
    assert not (dst / "bbbbbbbbbbbb").exists()
    assert _partials(dst) == []
    # Locks are released again after the failure.
    with FileLock(session_active_lock_path(src, "bbbbbbbbbbbb"), timeout=0):
        pass
    with FileLock(session_write_lock_path(dst, "bbbbbbbbbbbb"), timeout=0):
        pass


def test_unlockable_session_is_reported_and_does_not_stop_the_others(tmp_path: Path) -> None:
    """A lock path that cannot be opened fails that session only."""
    src = tmp_path / "src"
    dst = tmp_path / "dst"
    for short_id in ("aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc"):
        _make_session(src, short_id)
    # A directory where the source write lock file should be: ``os.open``
    # refuses it with an ``OSError`` that is not a timeout.
    session_write_lock_path(src, "bbbbbbbbbbbb").mkdir(parents=True)

    report = run_session_migration(plan_session_migration(src, dst))

    assert report.copied == ("aaaaaaaaaaaa", "cccccccccccc")
    assert [path for path, _reason in report.failed] == [src / "bbbbbbbbbbbb"]
    assert not (dst / "bbbbbbbbbbbb").exists()
    assert _partials(dst) == []
    # The active lock taken before the failure was released again.
    with FileLock(session_active_lock_path(src, "bbbbbbbbbbbb"), timeout=0):
        pass


def test_session_dir_copy_leaves_a_pre_existing_partial_dir_alone(tmp_path: Path) -> None:
    """The partial is created exclusively; a folder planted at the old predictable name is not removed."""
    src = tmp_path / "src"
    dst = tmp_path / "dst"
    _make_session(src, "aaaaaaaaaaaa")
    dst.mkdir()
    planted = dst / f".partial-aaaaaaaaaaaa-{os.getpid()}"
    planted.mkdir()
    (planted / "keep.txt").write_text("mine")

    report = run_session_migration(plan_session_migration(src, dst))

    assert report.copied == ("aaaaaaaaaaaa",)
    assert (dst / "aaaaaaaaaaaa" / SESSION_FILE_NAME).read_bytes() == (
        src / "aaaaaaaaaaaa" / SESSION_FILE_NAME
    ).read_bytes()
    assert (planted / "keep.txt").read_text() == "mine"
    assert [p.name for p in _partials(dst)] == [planted.name]


def test_a_session_dir_swapped_for_a_link_after_planning_is_not_followed(tmp_path: Path) -> None:
    """The plan saw a real folder; a link put in its place before the copy is refused."""
    src = tmp_path / "src"
    dst = tmp_path / "dst"
    _make_session(src, "aaaaaaaaaaaa")
    _make_session(src, "bbbbbbbbbbbb")
    victim = tmp_path / "victim"
    victim.mkdir()
    outside_locks = victim.parent / ".locks"
    outside_locks.mkdir()
    (victim / SESSION_FILE_NAME).write_text(json.dumps({"secret": True}))
    plan = plan_session_migration(src, dst)
    assert [item.session_id for item in plan.items] == ["aaaaaaaaaaaa", "bbbbbbbbbbbb"]

    shutil.rmtree(src / "aaaaaaaaaaaa")
    _symlink_or_skip(src / "aaaaaaaaaaaa", victim, directory=True)
    report = run_session_migration(plan)

    assert report.copied == ("bbbbbbbbbbbb",)
    assert report.failed == ((src / "aaaaaaaaaaaa", "linked entry"),)
    assert not (dst / "aaaaaaaaaaaa").exists()
    assert not list(outside_locks.iterdir())
    assert _partials(dst) == []


def test_a_session_dir_swapped_for_a_junction_after_planning_is_not_followed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """``lstat`` sees a junction as a plain directory; the run-time re-check asks by name too."""
    src = tmp_path / "src"
    dst = tmp_path / "dst"
    session_dir = _make_session(src, "aaaaaaaaaaaa")
    _make_session(src, "bbbbbbbbbbbb")
    plan = plan_session_migration(src, dst)
    assert [item.session_id for item in plan.items] == ["aaaaaaaaaaaa", "bbbbbbbbbbbb"]

    # "Replace" the planned folder with a junction: same real directory on
    # disk (junctions cannot be created on POSIX), reported as one from now on.
    planted = os.path.normcase(os.path.abspath(session_dir))
    real_isjunction = os.path.isjunction

    def fake_isjunction(candidate: object) -> bool:
        return os.path.normcase(os.path.abspath(candidate)) == planted or real_isjunction(candidate)  # type: ignore[arg-type]

    monkeypatch.setattr(os.path, "isjunction", fake_isjunction)
    report = run_session_migration(plan)

    assert report.copied == ("bbbbbbbbbbbb",)
    assert report.failed == ((src / "aaaaaaaaaaaa", "linked entry"),)
    assert not (dst / "aaaaaaaaaaaa").exists()


def test_a_legacy_file_swapped_for_a_link_after_planning_is_not_followed(tmp_path: Path) -> None:
    src = tmp_path / "src"
    dst = tmp_path / "dst"
    src.mkdir()
    (src / "legacylegacy.json").write_text(json.dumps({"meta": {"session_id": "legacylegacy"}}))
    victim = tmp_path / "victim.json"
    victim.write_text(json.dumps({"secret": True}))
    plan = plan_session_migration(src, dst)
    assert [item.session_id for item in plan.items] == ["legacylegacy"]

    (src / "legacylegacy.json").unlink()
    _symlink_or_skip(src / "legacylegacy.json", victim, directory=False)
    report = run_session_migration(plan)

    assert report.copied == ()
    assert report.failed == ((src / "legacylegacy.json", "linked entry"),)
    assert not (dst / "legacylegacy.json").exists()
    assert _partials(dst) == []


def test_a_legacy_file_open_refuses_a_link_even_without_the_lstat_check(tmp_path: Path) -> None:
    """The descriptor-level guard: opening the leaf never follows a link."""
    victim = tmp_path / "victim.json"
    victim.write_text("{}")
    link = tmp_path / "link.json"
    _symlink_or_skip(link, victim, directory=False)
    with pytest.raises(OSError):
        migration_module._open_source_file(link)


def test_leftover_partial_dirs_are_not_sessions(tmp_path: Path) -> None:
    root = tmp_path / "root"
    _make_session(root, "aaaaaaaaaaaa")
    leftover = root / ".partial-bbbbbbbbbbbb-4242"
    leftover.mkdir()
    (leftover / SESSION_FILE_NAME).write_text("{}")

    assert session_dir_candidates(root) == [root / "aaaaaaaaaaaa"]
    plan = plan_session_migration(root, tmp_path / "dst")
    assert [item.session_id for item in plan.items] == ["aaaaaaaaaaaa"]


def test_legacy_flat_file_is_copied(tmp_path: Path) -> None:
    src = tmp_path / "src"
    dst = tmp_path / "dst"
    src.mkdir()
    plant_owner_only_bytes(src / "legacylegacy.json", json.dumps({"meta": {"session_id": "legacylegacy"}}).encode())
    (src / SESSION_MRU_FILE_NAME).write_text("{}")

    plan = plan_session_migration(src, dst)
    assert plan.items == (
        MigrationItem(
            session_id="legacylegacy",
            source=src / "legacylegacy.json",
            destination=dst / "legacylegacy.json",
            legacy_file=True,
            already_present=False,
        ),
    )

    report = run_session_migration(plan)

    assert report.copied == ("legacylegacy",)
    assert (dst / "legacylegacy.json").read_bytes() == (src / "legacylegacy.json").read_bytes()
    assert not (dst / SESSION_MRU_FILE_NAME).exists()
    assert _partials(dst) == []


def test_legacy_file_copy_never_follows_a_planted_partial_symlink(tmp_path: Path) -> None:
    """A predictable partial name planted as a symlink must not redirect the copy."""
    src = tmp_path / "src"
    dst = tmp_path / "dst"
    src.mkdir()
    dst.mkdir()
    payload = json.dumps({"meta": {"session_id": "legacylegacy"}})
    plant_owner_only_bytes(src / "legacylegacy.json", payload.encode())
    victim = tmp_path / "victim.txt"
    victim.write_text("untouched")
    _symlink_or_skip(dst / f"legacylegacy.json.partial-{os.getpid()}", victim, directory=False)

    plan = plan_session_migration(src, dst)
    report = run_session_migration(plan)

    assert report.copied == ("legacylegacy",)
    assert victim.read_text() == "untouched"
    landed = dst / "legacylegacy.json"
    assert not landed.is_symlink() and landed.read_text() == payload
    assert landed.stat().st_mtime == (src / "legacylegacy.json").stat().st_mtime
    # Only the planted link is left behind; the copy's own partial is gone.
    assert [p.name for p in _partials(dst)] == [f"legacylegacy.json.partial-{os.getpid()}"]


def test_legacy_file_already_present_is_skipped(tmp_path: Path) -> None:
    src = tmp_path / "src"
    dst = tmp_path / "dst"
    src.mkdir()
    dst.mkdir()
    (src / "legacylegacy.json").write_text("source")
    (dst / "legacylegacy.json").write_text("existing")

    report = run_session_migration(plan_session_migration(src, dst))

    assert report.skipped_present == ("legacylegacy",)
    assert (dst / "legacylegacy.json").read_text() == "existing"


def test_plan_rejects_same_and_nested_roots(tmp_path: Path) -> None:
    root = tmp_path / "sessions"
    root.mkdir()
    with pytest.raises(SessionMigrationError):
        plan_session_migration(root, root)
    with pytest.raises(SessionMigrationError):
        plan_session_migration(root, root / "child")
    with pytest.raises(SessionMigrationError):
        plan_session_migration(root / "child", root)
    with pytest.raises(SessionMigrationError):
        plan_session_migration(root, root / "a" / "b" / "c")
    # Nothing was created while validating.
    assert list(root.iterdir()) == []


def test_plan_rejects_same_and_nested_roots_spelled_in_another_case(tmp_path: Path) -> None:
    """On a case-insensitive volume the roots are compared by identity, not spelling."""
    root = tmp_path / "sessions"
    root.mkdir()
    alias = tmp_path / "SESSIONS"
    if not alias.is_dir() or not os.path.samefile(root, alias):
        pytest.skip("case-sensitive filesystem")
    with pytest.raises(SessionMigrationError, match="same directory"):
        plan_session_migration(root, alias)
    with pytest.raises(SessionMigrationError, match="inside source"):
        plan_session_migration(root, alias / "nested" / "deeper")
    with pytest.raises(SessionMigrationError, match="inside destination"):
        plan_session_migration(root / "child", alias)
    assert list(root.iterdir()) == []


def test_plan_rejects_same_root_through_symlink(tmp_path: Path) -> None:
    root = tmp_path / "sessions"
    root.mkdir()
    link = tmp_path / "sessions-link"
    _symlink_or_skip(link, root, directory=True)
    with pytest.raises(SessionMigrationError):
        plan_session_migration(root, link)
    with pytest.raises(SessionMigrationError):
        plan_session_migration(link, root / "nested")


def test_plan_rejects_source_that_is_not_a_directory(tmp_path: Path) -> None:
    with pytest.raises(SessionMigrationError):
        plan_session_migration(tmp_path / "missing", tmp_path / "dst")
    file_source = tmp_path / "file"
    file_source.write_text("")
    with pytest.raises(SessionMigrationError):
        plan_session_migration(file_source, tmp_path / "dst")


def test_symlinked_session_root_is_rejected_not_copied(tmp_path: Path) -> None:
    src = tmp_path / "src"
    dst = tmp_path / "dst"
    _make_session(src, "aaaaaaaaaaaa")
    real = _make_session(tmp_path / "elsewhere", "linklinklink")
    _symlink_or_skip(src / "linklinklink", real, directory=True)

    plan = plan_session_migration(src, dst)
    assert [item.session_id for item in plan.items] == ["aaaaaaaaaaaa"]
    assert plan.rejected == ((src / "linklinklink", "linked entry"),)

    report = run_session_migration(plan)

    assert report.copied == ("aaaaaaaaaaaa",)
    assert report.failed == ((src / "linklinklink", "linked entry"),)
    assert not os.path.lexists(dst / "linklinklink")


def test_symlinked_legacy_file_is_rejected_not_copied(tmp_path: Path) -> None:
    src = tmp_path / "src"
    dst = tmp_path / "dst"
    src.mkdir()
    real = tmp_path / "elsewhere.json"
    real.write_text("{}")
    _symlink_or_skip(src / "linklinklink.json", real, directory=False)

    plan = plan_session_migration(src, dst)
    assert plan.items == ()
    assert plan.rejected == ((src / "linklinklink.json", "linked entry"),)

    report = run_session_migration(plan)
    assert report.failed == ((src / "linklinklink.json", "linked entry"),)
    assert not os.path.lexists(dst / "linklinklink.json")


def test_junctions_dropped_when_nested_and_rejected_at_root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """NT directory junctions cannot be created on POSIX; simulate them via os.path.isjunction."""
    src = tmp_path / "src"
    dst = tmp_path / "dst"
    session_dir = _make_session(src, "aaaaaaaaaaaa")
    nested_junction = session_dir / "compactions" / "planted"
    nested_junction.mkdir(parents=True)
    (nested_junction / "payload.txt").write_text("x")
    (session_dir / "compactions" / "real").mkdir()
    (session_dir / "compactions" / "real" / "keep.txt").write_text("y")
    root_junction = _make_session(src, "jjjjjjjjjjjj")
    planted_keys = {
        os.path.normcase(os.path.abspath(nested_junction)),
        os.path.normcase(os.path.abspath(root_junction)),
    }
    real_isjunction = os.path.isjunction

    def fake_isjunction(candidate: object) -> bool:
        return os.path.normcase(os.path.abspath(candidate)) in planted_keys or real_isjunction(candidate)  # type: ignore[arg-type]

    monkeypatch.setattr(os.path, "isjunction", fake_isjunction)

    plan = plan_session_migration(src, dst)
    assert [item.session_id for item in plan.items] == ["aaaaaaaaaaaa"]
    assert plan.rejected == ((root_junction, "linked entry"),)

    report = run_session_migration(plan)

    assert report.copied == ("aaaaaaaaaaaa",)
    assert report.failed == ((root_junction, "linked entry"),)
    assert not (dst / "jjjjjjjjjjjj").exists()
    assert not (dst / "aaaaaaaaaaaa" / "compactions" / "planted").exists()
    assert (dst / "aaaaaaaaaaaa" / "compactions" / "real" / "keep.txt").read_text() == "y"


@pytest.mark.parametrize("mode", [0o600, 0o644])
def test_legacy_permissions_are_accepted_but_destination_is_private(tmp_path: Path, mode: int) -> None:
    src = tmp_path / "src"
    src.mkdir()
    source = src / "legacylegacy.json"
    # Deliberately reproduce an older writer, including the elevated token's
    # default owner on Windows, rather than planting a modern owner-only file.
    source.write_bytes(b'{"legacy":true}')
    source.chmod(mode)
    dst = tmp_path / "dst"
    report = run_session_migration(plan_session_migration(src, dst))
    assert report.failed == ()
    assert report.copied == ("legacylegacy",)
    copied = dst / source.name
    assert copied.read_bytes() == b'{"legacy":true}'
    assert source.read_bytes() == b'{"legacy":true}'
    if os.name != "nt":
        # The copy never inherits a broad legacy mode: it is written as
        # privately as the session store writes its own files.
        assert stat.S_IMODE(copied.stat().st_mode) == 0o600
        assert source.stat().st_mode & 0o777 == mode


@pytest.mark.skipif(os.name == "nt", reason="POSIX file modes")
def test_session_folder_copy_keeps_files_private_and_their_timestamps(tmp_path: Path) -> None:
    src = tmp_path / "src"
    session = _make_session(src, "aaaaaaaaaaaa")
    readable = {SESSION_FILE_NAME: 0o644, "snapshots/turn_1.json": 0o640, "hook.sh": 0o755}
    (session / "hook.sh").write_text("#!/bin/sh\n")
    for relative, mode in readable.items():
        (session / relative).chmod(mode)
    os.utime(session / SESSION_FILE_NAME, (1_000_000, 1_000_000))
    dst = tmp_path / "dst"

    report = run_session_migration(plan_session_migration(src, dst))

    assert report.failed == ()
    assert report.copied == ("aaaaaaaaaaaa",)
    copied = dst / "aaaaaaaaaaaa"
    assert {relative: stat.S_IMODE((copied / relative).stat().st_mode) for relative in readable} == {
        SESSION_FILE_NAME: 0o600,
        "snapshots/turn_1.json": 0o600,
        "hook.sh": 0o700,
    }
    assert (copied / SESSION_FILE_NAME).stat().st_mtime == 1_000_000
    assert {relative: stat.S_IMODE((session / relative).stat().st_mode) for relative in readable} == readable


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS file flags")
def test_locked_session_files_are_copied_private_and_stay_locked(tmp_path: Path) -> None:
    src = tmp_path / "src"
    session = _make_session(src, "aaaaaaaaaaaa")
    locked = session / SESSION_FILE_NAME
    locked.chmod(0o644)
    content = locked.read_bytes()
    dst = tmp_path / "dst"
    copied = dst / "aaaaaaaaaaaa" / SESSION_FILE_NAME
    # Finder's "Locked": copy2 copies it after the mode, and a locked file
    # refuses even its owner's chmod.
    os.chflags(locked, stat.UF_IMMUTABLE)
    try:
        report = run_session_migration(plan_session_migration(src, dst))

        assert report.failed == ()
        assert report.copied == ("aaaaaaaaaaaa",)
        info = os.stat(copied)
        assert stat.S_IMODE(info.st_mode) == 0o600
        assert info.st_flags & stat.UF_IMMUTABLE
        with secure_open_owner_only_binary(copied) as handle:
            assert handle.read() == content
    finally:
        for path in (locked, copied):
            if os.path.lexists(path):
                os.chflags(path, 0)


@pytest.mark.skipif(os.name == "nt", reason="POSIX file modes")
@pytest.mark.parametrize(("error", "migrates"), [(errno.EPERM, True), (errno.EIO, False)])
def test_only_a_filesystem_that_refuses_the_mode_keeps_a_broad_copy(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, error: int, migrates: bool
) -> None:
    src = tmp_path / "src"
    session = _make_session(src, "aaaaaaaaaaaa")
    (session / SESSION_FILE_NAME).chmod(0o644)
    real_chmod = os.chmod

    def refuse_narrowing(path: str, mode: int, *, follow_symlinks: bool = True) -> None:
        # copy2 still copies the source's mode; only the narrowing is refused.
        if mode == 0o600:
            raise OSError(error, os.strerror(error), path)
        real_chmod(path, mode, follow_symlinks=follow_symlinks)

    monkeypatch.setattr(migration_module.os, "chmod", refuse_narrowing)
    dst = tmp_path / "dst"

    report = run_session_migration(plan_session_migration(src, dst))

    if migrates:
        # exFAT, FAT and some network shares refuse modes: the copy keeps the
        # one the filesystem reports, as the store's own saves do there.
        assert report.failed == ()
        assert report.copied == ("aaaaaaaaaaaa",)
        assert stat.S_IMODE((dst / "aaaaaaaaaaaa" / SESSION_FILE_NAME).stat().st_mode) == 0o644
    else:
        assert report.copied == ()
        assert [source for source, _reason in report.failed] == [session]
        assert os.strerror(errno.EIO) in report.failed[0][1]
        assert not (dst / "aaaaaaaaaaaa").exists()


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS ACLs grant access beside the mode bits")
def test_migrated_copies_drop_an_acl_the_destination_passes_on(tmp_path: Path) -> None:
    from chrys.foundation.platform import files

    shared = tmp_path / "shared"
    shared.mkdir()
    granted = subprocess.run(
        ["/bin/chmod", "+a", "group:everyone allow read,list,search,file_inherit,directory_inherit", str(shared)],
        timeout=ENGINE_TURN_TIMEOUT,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        check=False,
    )
    if granted.returncode != 0:
        pytest.skip(f"this volume cannot carry ACLs: {granted.stderr!r}")

    def assert_no_acl(path: Path) -> None:
        fd = os.open(path, os.O_RDONLY)
        try:
            files._verify_darwin_no_acl(fd)
        finally:
            os.close(fd)

    # The destination really passes its ACL on to what is created in it.
    (shared / "control.json").write_text("{}")
    with pytest.raises(files.SecureFileError, match="extended ACL"):
        assert_no_acl(shared / "control.json")
    src = tmp_path / "src"
    _make_session(src, "aaaaaaaaaaaa")
    (src / "legacylegacy.json").write_bytes(b"legacy")
    dst = shared / "sessions"

    report = run_session_migration(plan_session_migration(src, dst))

    assert report.failed == ()
    assert set(report.copied) == {"aaaaaaaaaaaa", "legacylegacy"}
    session = dst / "aaaaaaaaaaaa"
    for copied in (dst / "legacylegacy.json", session / SESSION_FILE_NAME, session / "snapshots" / "turn_1.json"):
        # Owner-only, as the session store's secure readers require: 0600 and no ACL.
        with secure_open_owner_only_binary(copied) as handle:
            assert handle.read()
    for directory in (session, session / "snapshots"):
        assert_no_acl(directory)


def test_legacy_copy_does_not_require_a_filesystem_that_stores_owner_only_modes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # exFAT, FAT and some network shares report a fixed broad mode; the store
    # still saves sessions there, so migration must still copy into them.
    from chrys.foundation.platform import files

    def cannot_store_owner_only(_fd: int) -> None:
        raise files.SecureFileError("Secure file permissions are not owner-only.")

    monkeypatch.setattr(files, "verify_owner_only_fd", cannot_store_owner_only)
    src = tmp_path / "src"
    src.mkdir()
    (src / "legacylegacy.json").write_bytes(b"legacy")
    dst = tmp_path / "dst"
    report = run_session_migration(plan_session_migration(src, dst))
    assert report.failed == ()
    assert report.copied == ("legacylegacy",)
    assert (dst / "legacylegacy.json").read_bytes() == b"legacy"
    assert _partials(dst) == []


def test_migration_accepts_parent_aliases_for_legacy_files_and_directories(tmp_path: Path) -> None:
    import chrys.service.state._fork_spills as fork_spills
    import chrys.service.tools.session_artifacts as session_artifacts

    real = tmp_path / "real"
    real.mkdir()
    alias = tmp_path / "alias"
    _symlink_or_skip(alias, real, directory=True)
    src = alias / "src"
    session = _make_session(src, "aaaaaaaaaaaa")
    (session / "doc_converter").mkdir()
    # Written as an older release did, not as an owner-only publish.
    (session / "doc_converter" / "image-copied.png").write_bytes(b"copied-image")
    (session / "tool_results").mkdir()
    (session / "tool_results" / "shell_12345678.txt").write_bytes(b"legacy output")
    (src / "legacylegacy.json").write_bytes(b"legacy")
    dst = alias / "dst"
    # Exercise both Windows owner-only copy paths on every host.
    windows = SimpleNamespace(is_windows=True)
    with (
        patch.object(session_artifacts, "get_platform", return_value=windows),
        patch.object(fork_spills, "get_platform", return_value=windows),
    ):
        report = run_session_migration(plan_session_migration(src, dst))
    assert report.failed == ()
    assert set(report.copied) == {"aaaaaaaaaaaa", "legacylegacy"}
    assert (dst / "legacylegacy.json").read_bytes() == b"legacy"
    migrated = real / "dst" / "aaaaaaaaaaaa"
    with secure_open_owner_only_binary(migrated / "tool_results" / "shell_12345678.txt") as copied:
        assert copied.read() == b"legacy output"
    with secure_open_owner_only_binary(migrated / "doc_converter" / "image-copied.png") as copied:
        assert copied.read() == b"copied-image"


@pytest.mark.skipif(os.name == "nt", reason="POSIX ownership boundary")
def test_legacy_import_accepts_readable_foreign_owner_without_relaxing_secure_reads(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from chrys.foundation.platform import files

    source = tmp_path.resolve() / "legacy.json"
    source.write_bytes(b"old elevated session")
    actual_uid = source.stat().st_uid
    monkeypatch.setattr(files, "_posix_effective_uid", lambda: actual_uid + 1)
    with pytest.raises(files.SecureFileError, match="not owned"):
        files.secure_open_owner_verified_binary(source)
    with migration_module._open_source_file(source) as handle:
        assert handle.read() == b"old elevated session"


@pytest.mark.skipif(os.name == "nt", reason="POSIX directory search permission")
def test_legacy_file_migrates_beneath_an_ancestor_that_can_be_entered_but_not_listed(tmp_path: Path) -> None:
    if os.geteuid() == 0:
        pytest.skip("root ignores directory permissions")
    ancestor = tmp_path / "enter-only"
    src = ancestor / "src"
    _make_session(src, "aaaaaaaaaaaa")
    (src / "legacylegacy.json").write_bytes(b"legacy")
    dst = tmp_path / "dst"
    ancestor.chmod(0o111)
    try:
        report = run_session_migration(plan_session_migration(src, dst))
    finally:
        ancestor.chmod(0o755)
    assert report.failed == ()
    assert set(report.copied) == {"aaaaaaaaaaaa", "legacylegacy"}
    assert (dst / "legacylegacy.json").read_bytes() == b"legacy"


@pytest.mark.skipif(os.name == "nt", reason="POSIX file permissions")
def test_unreadable_legacy_file_reports_the_system_reason(tmp_path: Path) -> None:
    if os.geteuid() == 0:
        pytest.skip("root ignores file permissions")
    src = tmp_path / "src"
    src.mkdir()
    source = src / "legacylegacy.json"
    source.write_bytes(b"legacy")
    source.chmod(0)
    try:
        report = run_session_migration(plan_session_migration(src, tmp_path / "dst"))
    finally:
        source.chmod(0o600)
    assert report.copied == ()
    # The dialog tells the user to fix what the reason names.
    assert report.failed == ((source, f"[Errno 13] Permission denied: '{source}'"),)


def test_legacy_missing_source_has_actionable_reason(tmp_path: Path) -> None:
    with pytest.raises(OSError, match="source changed since planning"):
        migration_module._open_source_file(tmp_path / "missing.json")


@pytest.mark.parametrize("legacy", [True, False])
def test_partial_cleanup_failure_logs_path_without_masking_copy_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture, legacy: bool
) -> None:
    src = tmp_path / "src"
    if legacy:
        src.mkdir()
        (src / "legacylegacy.json").write_bytes(b"session data")
    else:
        session = _make_session(src, "aaaaaaaaaaaa")
        (session / "nested").mkdir()
        (session / "nested" / "blocked.txt").write_text("held open")
        for index in range(5):
            (session / "nested" / f"turn-{index}.json").write_text("{}")
    dst = tmp_path / "dst"

    def fail_replace(source: object, destination: object) -> None:
        raise OSError("original publish failure")

    monkeypatch.setattr(migration_module.os, "replace", fail_replace)
    if legacy:
        original_unlink = Path.unlink

        def fail_partial_unlink(path: Path, missing_ok: bool = False) -> None:
            if ".partial-" in path.name:
                raise PermissionError("cleanup refused")
            original_unlink(path, missing_ok=missing_ok)

        monkeypatch.setattr(Path, "unlink", fail_partial_unlink)
    else:
        original_os_unlink = os.unlink

        def refuse_blocked_unlink(path: str, *, dir_fd: int | None = None) -> None:
            if os.path.basename(os.fspath(path)) == "blocked.txt":
                raise PermissionError("cleanup refused")
            original_os_unlink(path, dir_fd=dir_fd)

        monkeypatch.setattr(migration_module.os, "unlink", refuse_blocked_unlink)

    report = run_session_migration(plan_session_migration(src, dst))
    assert report.copied == ()
    assert len(report.failed) == 1
    assert report.failed[0][1] == "original publish failure"
    leftovers = _partials(dst)
    assert len(leftovers) == 1
    if not legacy:
        # One undeletable entry must not keep every other copied file behind.
        assert [entry.name for entry in leftovers[0].rglob("*") if entry.is_file()] == ["blocked.txt"]
    assert str(leftovers[0]) in caplog.text
    assert "PermissionError" in caplog.text
    assert "cleanup refused" not in caplog.text
    assert "may contain session data" in caplog.text


@pytest.mark.parametrize("failure_persists", [False, True])
@pytest.mark.parametrize("report_path", [False, True])
def test_partial_cleanup_retries_scan_at_most_once(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    failure_persists: bool,
    report_path: bool,
) -> None:
    partial = tmp_path / ".partial-session"
    partial.mkdir()
    (partial / "session.json").write_text("session data", encoding="utf-8")
    real_rmtree = shutil.rmtree
    real_scandir = os.scandir
    scans = 0

    def scan(path: str | int):
        nonlocal scans
        scans += 1
        if scans > 2:
            pytest.fail("cleanup retried more than once")
        if scans == 1 or failure_persists:
            raise PermissionError(errno.EACCES, "cannot scan partial directory", path)
        return real_scandir(path)

    def remove(path: Path, *, onexc) -> None:
        def report(function, entry, exc) -> None:
            # Windows' path-based rmtree forwards the exception's optional filename.
            onexc(function, entry if report_path else None, exc)

        with monkeypatch.context() as during_rmtree:
            during_rmtree.setattr(os, "scandir", scan)
            real_rmtree(path, onexc=report)

    monkeypatch.setattr(shutil, "rmtree", remove)
    migration_module._remove_partial_dir(partial)

    assert scans == 2
    assert partial.exists() is failure_persists
    assert ("PermissionError" in caplog.text) is failure_persists
    assert "cannot scan partial directory" not in caplog.text


@pytest.mark.skipif(not shutil.rmtree.avoids_symlink_attacks, reason="requires fd-based rmtree")
def test_partial_cleanup_retries_directory_open(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    partial = tmp_path / ".partial-session"
    partial.mkdir()
    (partial / "session.json").write_text("session data", encoding="utf-8")
    real_open = os.open
    attempts = 0

    def open_directory(path: Path, flags: int, mode: int = 0o777, *, dir_fd: int | None = None) -> int:
        nonlocal attempts
        if path == partial:
            attempts += 1
            if attempts == 1:
                raise PermissionError(errno.EACCES, "cannot open partial directory", path)
        return real_open(path, flags, mode, dir_fd=dir_fd)

    monkeypatch.setattr(os, "open", open_directory)
    migration_module._remove_partial_dir(partial)

    assert attempts == 2
    assert not partial.exists()


def test_migration_copies_read_only_raw_http_log_owner_only(tmp_path: Path) -> None:
    from chrys.service.state.store import RAW_HTTP_LOG_FILE_NAME

    src = tmp_path / "src"
    dst = tmp_path / "dst"
    session_dir = src / "sess-ro-log"
    session_dir.mkdir(parents=True)
    (session_dir / "session.json").write_text('{"session_id":"sess-ro-log"}', encoding="utf-8")
    raw_log = session_dir / RAW_HTTP_LOG_FILE_NAME
    raw_log.write_text('{"event":"request"}\n', encoding="utf-8")
    pinned_mtime = 1_700_000_000
    os.utime(raw_log, (pinned_mtime, pinned_mtime))
    raw_log.chmod(0o400)
    copied_log = dst / "sess-ro-log" / RAW_HTTP_LOG_FILE_NAME
    try:
        report = run_session_migration(plan_session_migration(src, dst))
        assert report.copied == ("sess-ro-log",)
        assert report.failed == ()
        assert copied_log.read_text(encoding="utf-8") == '{"event":"request"}\n'
        assert int(copied_log.stat().st_mtime) == pinned_mtime
        if sys.platform == "win32":
            assert not copied_log.stat().st_mode & stat.S_IWRITE
        else:
            assert stat.S_IMODE(copied_log.stat().st_mode) == 0o400
    finally:
        for path in (raw_log, copied_log):
            if path.exists():
                path.chmod(0o600)


@pytest.mark.skipif(os.name == "nt", reason="POSIX file modes")
@pytest.mark.parametrize("source_mode", [0o600, 0o400])
def test_raw_http_migration_checks_read_write_on_fixed_owner_only_mode(tmp_path, monkeypatch, source_mode) -> None:
    from chrys.service.state.store import RAW_HTTP_LOG_FILE_NAME

    source = tmp_path / "src"
    target = tmp_path / "dst"
    session = _make_session(source, "fixed-mode")
    raw = session / RAW_HTTP_LOG_FILE_NAME
    raw.write_bytes(b"log record")
    raw.chmod(source_mode)

    real_open = migration_module.secure_open_owner_only_append
    real_fchmod = os.fchmod
    fixed_file: tuple[int, int] | None = None

    def fixed_owner_only_open(path: Path):
        nonlocal fixed_file
        opened = real_open(path)
        real_fchmod(opened.fd, 0o700)
        info = os.fstat(opened.fd)
        fixed_file = info.st_dev, info.st_ino
        return opened

    def fixed_owner_only_chmod(fd: int, mode: int) -> None:
        info = os.fstat(fd)
        if (info.st_dev, info.st_ino) != fixed_file:
            real_fchmod(fd, mode)

    monkeypatch.setattr(migration_module, "secure_open_owner_only_append", fixed_owner_only_open)
    monkeypatch.setattr(os, "fchmod", fixed_owner_only_chmod)
    report = run_session_migration(plan_session_migration(source, target))
    migrated = target / session.name / raw.name
    if source_mode == 0o600:
        assert report.failed == ()
        assert migrated.read_bytes() == b"log record"
        assert stat.S_IMODE(migrated.stat().st_mode) == 0o700
    else:
        assert not migrated.exists()
        assert "could not preserve" in report.failed[0][1]
        assert _partials(target) == []
        assert stat.S_IMODE(raw.stat().st_mode) == source_mode


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS immutable file flag")
def test_migration_preserves_locked_raw_http_log(tmp_path: Path) -> None:
    from chrys.service.state.store import RAW_HTTP_LOG_FILE_NAME

    source = tmp_path / "src"
    session = _make_session(source, "locked-log")
    raw = session / RAW_HTTP_LOG_FILE_NAME
    raw.write_text("record\n", encoding="utf-8")
    raw.chmod(0o640)
    flags = stat.UF_IMMUTABLE | stat.UF_HIDDEN
    os.chflags(raw, flags)
    target = tmp_path / "dst"
    copied = target / session.name / raw.name
    try:
        report = run_session_migration(plan_session_migration(source, target))
        assert report.failed == ()
        assert copied.read_text(encoding="utf-8") == "record\n"
        assert stat.S_IMODE(copied.stat().st_mode) == 0o600
        assert copied.stat().st_flags & flags == flags
        assert stat.S_IMODE(raw.stat().st_mode) == 0o640
        assert raw.stat().st_flags & flags == flags
    finally:
        for path in (raw, copied):
            if path.exists():
                os.chflags(path, 0)


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS flags")
@pytest.mark.parametrize(("flags", "copied"), [(stat.UF_HIDDEN, True), (stat.UF_IMMUTABLE, False)])
def test_raw_log_migration_requires_locks_but_not_optional_flags(tmp_path, monkeypatch, flags, copied) -> None:
    from chrys.service.state.store import RAW_HTTP_LOG_FILE_NAME

    source = tmp_path / "src"
    target = tmp_path / "dst"
    session = _make_session(source, "bsd-flags")
    raw = session / RAW_HTTP_LOG_FILE_NAME
    raw.write_bytes(b"log record")
    real_chflags = os.chflags
    real_chflags(raw, flags)

    def unsupported_raw_flags(path, new_flags, *, follow_symlinks=True):
        if Path(path).name == RAW_HTTP_LOG_FILE_NAME and Path(path).parent.name.startswith(".partial-"):
            raise OSError(errno.ENOTSUP, "flags unavailable on target volume", path)
        return real_chflags(path, new_flags, follow_symlinks=follow_symlinks)

    monkeypatch.setattr(os, "chflags", unsupported_raw_flags)
    try:
        report = run_session_migration(plan_session_migration(source, target))
        expected = target / session.name / raw.name
        if copied:
            assert report.failed == ()
            assert expected.read_bytes() == b"log record"
        else:
            assert not expected.exists()
            assert "flags unavailable on target volume" in report.failed[0][1]
        assert _partials(target) == []
        assert raw.read_bytes() == b"log record"
        assert raw.stat().st_flags & flags == flags
    finally:
        real_chflags(raw, 0)


@pytest.mark.parametrize("failure_code", [None, errno.EPERM, errno.ENOTSUP, errno.ENOSYS, errno.ENOSPC])
def test_migration_aborts_session_when_raw_http_log_owner_only_open_fails(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    failure_code: int | None,
) -> None:
    from chrys.foundation.platform.files import SecureFileError
    from chrys.service.state.store import RAW_HTTP_LOG_FILE_NAME

    src = tmp_path / "src"
    dst = tmp_path / "dst"
    session_dir = src / "sess-fail"
    session_dir.mkdir(parents=True)
    (session_dir / "session.json").write_text('{"session_id":"sess-fail"}', encoding="utf-8")
    (session_dir / RAW_HTTP_LOG_FILE_NAME).write_text('{"event":"request"}\n', encoding="utf-8")

    def _fail_owner_only(path: Path, *, tighten_legacy_permissions: bool = False):
        del path, tighten_legacy_permissions
        if failure_code is None:
            raise SecureFileError("filesystem cannot enforce owner-only mode.")
        raise OSError(failure_code, "owner-only open failed")

    monkeypatch.setattr(migration_module, "secure_open_owner_only_append", _fail_owner_only)

    report = run_session_migration(plan_session_migration(src, dst))
    assert report.copied == ()
    [(failed_path, reason)] = report.failed
    assert failed_path == session_dir
    assert "owner-only raw HTTP log" in reason
    assert "choose a destination that supports owner-only file permissions" in reason
    detail = "filesystem cannot enforce owner-only mode" if failure_code is None else "owner-only open failed"
    assert f"{detail}. Resolve the reported error" in reason
    assert not (dst / "sess-fail").exists()
    assert _partials(dst) == []
    assert (session_dir / RAW_HTTP_LOG_FILE_NAME).read_text(encoding="utf-8") == '{"event":"request"}\n'


def test_migration_fails_explicitly_on_symlinked_root_raw_http_log(tmp_path: Path) -> None:
    from chrys.service.state.store import RAW_HTTP_LOG_FILE_NAME
    from tests.support.symlinks import symlink_or_skip

    src = tmp_path / "src"
    dst = tmp_path / "dst"
    session_dir = src / "sess-symlink-raw"
    session_dir.mkdir(parents=True)
    (session_dir / "session.json").write_text('{"session_id":"sess-symlink-raw"}', encoding="utf-8")
    outside = tmp_path / "outside.jsonl"
    outside.write_text('{"secret":true}\n', encoding="utf-8")
    symlink_or_skip(session_dir / RAW_HTTP_LOG_FILE_NAME, outside)

    report = run_session_migration(plan_session_migration(src, dst))
    assert report.copied == ()
    assert len(report.failed) == 1
    assert "non-regular raw HTTP log" in report.failed[0][1]
    assert not (dst / "sess-symlink-raw").exists()
    assert (session_dir / "session.json").exists()


@pytest.mark.parametrize("path_ctime_differs", [False, True])
def test_migration_keeps_a_single_case_variant_available_for_capture(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    path_ctime_differs: bool,
) -> None:
    from chrys.service.state.store import RAW_HTTP_LOG_FILE_NAME

    source = tmp_path / "src"
    target = tmp_path / "dst"
    session = _make_session(source, "case-variant")
    original = session / RAW_HTTP_LOG_FILE_NAME.upper()
    first = b'{"event":"legacy"}\n'
    second = b'{"event":"request"}\n'
    original.write_bytes(first)
    if sys.platform != "win32":
        original.chmod(0o600)

    if path_ctime_differs:
        # Model Windows returning creation time from lstat and change time from fstat.
        real_lstat = os.lstat

        def _lstat_with_creation_time(path, *args, **kwargs):
            info = real_lstat(path, *args, **kwargs)
            if path != original:
                return info
            return os.stat_result(
                info,
                {
                    "st_atime_ns": info.st_atime_ns,
                    "st_mtime_ns": info.st_mtime_ns,
                    "st_ctime_ns": info.st_ctime_ns - 1_000_000_000,
                },
            )

        monkeypatch.setattr(migration_module.os, "lstat", _lstat_with_creation_time)
    report = run_session_migration(plan_session_migration(source, target))

    assert report.failed == ()
    assert report.copied == (session.name,), report
    migrated = target / session.name / RAW_HTTP_LOG_FILE_NAME
    raw_names = {entry.name for entry in migrated.parent.iterdir() if entry.name.casefold() == migrated.name}
    assert raw_names == {RAW_HTTP_LOG_FILE_NAME}
    appended = migration_module.secure_open_owner_only_append(
        migrated, tighten_legacy_permissions=True, write_only=True
    )
    with os.fdopen(appended.fd, "ab") as writer:
        assert not appended.created
        writer.write(second)
    assert migrated.read_bytes() == first + second
    assert original.read_bytes() == first
    assert {entry.name for entry in session.iterdir() if entry.name.casefold() == migrated.name} == {original.name}
    assert _partials(target) == []


def test_migration_rejects_case_variants_of_the_same_raw_http_log(tmp_path: Path) -> None:
    from chrys.service.state.store import RAW_HTTP_LOG_FILE_NAME

    src = tmp_path / "src"
    dst = tmp_path / "dst"
    session = _make_session(src, "case-variants")
    raw = session / RAW_HTTP_LOG_FILE_NAME
    alias = raw.with_name(raw.name.upper())
    raw.write_bytes(b"first record")
    if alias.exists():
        pytest.skip("case-sensitive source filesystem required")
    alias.write_bytes(b"second record")
    raw.chmod(0o400)
    try:
        report = run_session_migration(plan_session_migration(src, dst))
        assert report.copied == ()
        assert "Conflicting raw HTTP log filenames" in report.failed[0][1]
        assert raw.name in report.failed[0][1] and alias.name in report.failed[0][1]
        assert raw.read_bytes() == b"first record"
        assert alias.read_bytes() == b"second record"
        assert _partials(dst) == []
    finally:
        raw.chmod(0o600)


def test_migration_aborts_when_raw_http_log_replaced_or_added_during_copy(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import shutil

    from chrys.service.state.store import RAW_HTTP_LOG_FILE_NAME

    # Case 1: same-name replacement during copytree aborts instead of publishing stale bytes.
    src1 = tmp_path / "src1"
    dst1 = tmp_path / "dst1"
    sess1 = src1 / "sess-replace"
    sess1.mkdir(parents=True)
    (sess1 / "session.json").write_text('{"session_id":"sess-replace"}', encoding="utf-8")
    raw1 = sess1 / RAW_HTTP_LOG_FILE_NAME
    raw1.write_text('{"event":"old"}\n', encoding="utf-8")

    real_copytree = shutil.copytree

    def _replace_then_copy(src_dir, dst_dir, **kwargs):
        replacement = sess1 / "replacement.tmp"
        replacement.write_text('{"event":"newer-replacement"}\n', encoding="utf-8")
        replacement.replace(raw1)
        return real_copytree(src_dir, dst_dir, **kwargs)

    monkeypatch.setattr(shutil, "copytree", _replace_then_copy)
    report1 = run_session_migration(plan_session_migration(src1, dst1))
    assert report1.copied == ()
    assert len(report1.failed) == 1
    assert "changed during migration" in report1.failed[0][1]
    assert not (dst1 / "sess-replace").exists()

    # Case 2: late-appearing raw log during copytree aborts instead of silently omitting it.
    src2 = tmp_path / "src2"
    dst2 = tmp_path / "dst2"
    sess2 = src2 / "sess-late"
    sess2.mkdir(parents=True)
    (sess2 / "session.json").write_text('{"session_id":"sess-late"}', encoding="utf-8")

    def _create_then_copy(src_dir, dst_dir, **kwargs):
        (sess2 / RAW_HTTP_LOG_FILE_NAME).write_text('{"event":"late"}\n', encoding="utf-8")
        return real_copytree(src_dir, dst_dir, **kwargs)

    monkeypatch.setattr(shutil, "copytree", _create_then_copy)
    report2 = run_session_migration(plan_session_migration(src2, dst2))
    assert report2.copied == ()
    assert len(report2.failed) == 1
    assert "appeared during migration" in report2.failed[0][1]
    assert not (dst2 / "sess-late").exists()

    # Case 3: destination collision (handle.created=False) aborts instead of merging files.
    src3 = tmp_path / "src3"
    dst3 = tmp_path / "dst3"
    sess3 = src3 / "sess-collide"
    sess3.mkdir(parents=True)
    (sess3 / "session.json").write_text('{"session_id":"sess-collide"}', encoding="utf-8")
    (sess3 / RAW_HTTP_LOG_FILE_NAME).write_text('{"event":"one"}\n', encoding="utf-8")
    monkeypatch.setattr(shutil, "copytree", real_copytree)
    real_open = migration_module.secure_open_owner_only_append

    def _non_created_open(path: Path, *, tighten_legacy_permissions: bool = False):
        handle = real_open(path, tighten_legacy_permissions=tighten_legacy_permissions)
        return type(handle)(fd=handle.fd, created=False)

    monkeypatch.setattr(migration_module, "secure_open_owner_only_append", _non_created_open)
    report3 = run_session_migration(plan_session_migration(src3, dst3))
    assert report3.copied == ()
    assert len(report3.failed) == 1
    assert "Conflicting raw HTTP log" in report3.failed[0][1]
    assert RAW_HTTP_LOG_FILE_NAME in report3.failed[0][1]
    assert "remove or rename" in report3.failed[0][1]
    assert not (dst3 / "sess-collide").exists()

    # Case 4: replacement during reharden_document_image_artifacts (after copytree) also aborts.
    monkeypatch.setattr(migration_module, "secure_open_owner_only_append", real_open)
    src4 = tmp_path / "src4"
    dst4 = tmp_path / "dst4"
    sess4 = src4 / "sess-reharden-replace"
    sess4.mkdir(parents=True)
    (sess4 / "session.json").write_text('{"session_id":"sess-reharden-replace"}', encoding="utf-8")
    raw4 = sess4 / RAW_HTTP_LOG_FILE_NAME
    raw4.write_text('{"event":"old"}\n', encoding="utf-8")
    real_reharden = migration_module.reharden_document_image_artifacts

    def _replace_during_reharden(src_dir: Path, dst_dir: Path, *, legacy_import: bool = False) -> None:
        real_reharden(src_dir, dst_dir, legacy_import=legacy_import)
        replacement = sess4 / "replacement2.tmp"
        replacement.write_text('{"event":"replaced-in-reharden"}\n', encoding="utf-8")
        replacement.replace(raw4)

    monkeypatch.setattr(migration_module, "reharden_document_image_artifacts", _replace_during_reharden)
    report4 = run_session_migration(plan_session_migration(src4, dst4))
    assert report4.copied == ()
    assert len(report4.failed) == 1
    assert "changed during migration" in report4.failed[0][1]
    assert not (dst4 / "sess-reharden-replace").exists()
    assert list(dst4.glob(".partial-*")) == []

    # Case 5: a 0500 read-only archive whose final validation fails still cleans up its .partial-* staging dir.
    if sys.platform != "win32" and os.geteuid() != 0:
        src5 = tmp_path / "src5"
        dst5 = tmp_path / "dst5"
        sess5 = src5 / "sess-ro-dir-fail"
        sess5.mkdir(parents=True)
        (sess5 / "session.json").write_text('{"session_id":"sess-ro-dir-fail"}', encoding="utf-8")
        raw5 = sess5 / RAW_HTTP_LOG_FILE_NAME
        raw5.write_text('{"event":"ro-old"}\n', encoding="utf-8")
        sess5.chmod(0o500)

        def _fail_after_copystat(src_dir: Path, dst_dir: Path, *, legacy_import: bool = False) -> None:
            real_reharden(src_dir, dst_dir, legacy_import=legacy_import)
            raise OSError("simulated late validation failure")

        monkeypatch.setattr(migration_module, "reharden_document_image_artifacts", _fail_after_copystat)
        try:
            report5 = run_session_migration(plan_session_migration(src5, dst5))
            assert report5.copied == ()
            assert len(report5.failed) == 1
            assert not (dst5 / "sess-ro-dir-fail").exists()
            assert list(dst5.glob(".partial-*")) == []
        finally:
            sess5.chmod(0o700)
