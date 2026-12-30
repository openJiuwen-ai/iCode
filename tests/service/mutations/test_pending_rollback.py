# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Retention, reconciliation and delivery of pending rollback notices."""

from pathlib import Path

from chrys.service.mutations.store import SnapshotStore
from chrys.service.mutations.tracker import MutationTracker
from chrys.service.mutations.types import RollbackFileWarning
from chrys.service.mutations.workspace_changes import WorkspaceChangeTracker
from tests.service.mutations.test_workspace_changes import _workspace


def test_rollback_retains_machine_readable_paths_until_delivery(tmp_path: Path) -> None:
    tracker = WorkspaceChangeTracker()
    tracker.queue_safety_notice("unrelated", cwd=str(tmp_path))
    paths = (str(tmp_path / "first.txt"), str(tmp_path / "second.txt"))
    tracker.queue_safety_notice("previous", cwd=str(tmp_path), retained_paths=paths)
    restored = WorkspaceChangeTracker()
    restored.restore(tracker.serialize(), _workspace(tmp_path))
    assert restored.pending_rollback(str(tmp_path / "other")).paths == ()
    assert restored.pending_rollback(str(tmp_path)).paths == paths
    undelivered = restored.take_pending_notice()
    assert undelivered is not None
    restored.requeue_notice(undelivered, cwd=str(tmp_path))
    assert restored.pending_rollback(str(tmp_path)).paths == paths
    restored.discard_rollback_notices()
    restored.queue_safety_notice("updated", cwd=str(tmp_path), retained_paths=paths[1:])
    assert restored.take_pending_notice().split() == ["unrelated", "updated"]
    assert not restored.pending_rollback(str(tmp_path)).paths


def test_pending_rollback_rechecks_prior_versions_conservatively(tmp_path: Path) -> None:
    root = tmp_path / "work"
    root.mkdir()
    changed = root / "changed"
    matched = root / "matched"
    removed = root / "removed"
    unknown = root / "unknown"
    outside = tmp_path / "outside"
    for target in (changed, matched, unknown, outside):
        target.write_bytes(b"original")
    changed.write_bytes(b"modified")
    digest = SnapshotStore.content_hash(b"original")
    paths = tuple(map(str, (matched, changed, removed, unknown, outside)))
    targets = {str(matched): digest, str(changed): digest, str(removed): None, str(outside): digest}
    notices = WorkspaceChangeTracker()
    notices.queue_safety_notice("retained", cwd=str(root), retained_paths=paths, retained_targets=targets)
    notice = notices.take_pending_notice()
    assert notice is not None
    notices.requeue_notice(notice)
    restored = WorkspaceChangeTracker()
    restored.restore(notices.serialize(), _workspace(root))
    pending = restored.pending_rollback(str(root))
    assert pending.paths == paths
    assert pending.targets == targets
    pending.check_prior(MutationTracker(SnapshotStore(tmp_path / "store")), str(root))
    assert pending.matched == {str(matched), str(removed)}


def test_rollback_warning_survives_restart_and_requeue_without_paths(tmp_path: Path) -> None:
    changes = WorkspaceChangeTracker()
    cwd = str(tmp_path)
    changes.queue_safety_notice("unrelated", cwd=cwd)
    changes.queue_safety_notice("unknown", cwd=cwd, rollback_warnings=[RollbackFileWarning.RESTORE_UNKNOWN])
    restored = WorkspaceChangeTracker()
    restored.restore(changes.serialize(), _workspace(tmp_path))
    notice = restored.take_pending_notice()
    assert notice is not None
    restored.requeue_notice(notice)
    assert restored.pending_rollback(cwd).warnings == {RollbackFileWarning.RESTORE_UNKNOWN}
    restored.discard_rollback_notices()
    assert restored.take_pending_notice() == "unrelated"
