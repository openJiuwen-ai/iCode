# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Route-A path filtering for reserved auto-memory files in mutations, rollback and TUI diffs."""

from __future__ import annotations

import json
import os
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import pytest

import chrys.foundation.auto_memory_paths as auto_memory_paths_module
import chrys.service.mutations.tracker as tracker_module
import chrys.service.mutations.types as types_module
from chrys.foundation.auto_memory_paths import (
    auto_memory_global_dir,
    auto_memory_index_path,
    auto_memory_root,
    is_reserved_auto_memory_path,
)
from chrys.foundation.config.settings import Settings
from chrys.foundation.platform import get_platform
from chrys.foundation.platform.files import directory_ignores_case
from chrys.service.mutations.diff import _build_period_entries, _build_session_entries
from chrys.service.mutations.diff_entries import DiffFileEntry, DiffLoadResult, filter_diff_load_result
from chrys.service.mutations.live_diff import LiveFileMutation, build_live_diff_entries, merge_live_entries_into_all
from chrys.service.mutations.projection import MutationPathClassifier
from chrys.service.mutations.store import SnapshotStore
from chrys.service.mutations.tracker import MutationTracker
from chrys.service.mutations.types import (
    FileMutation,
    FileSnapshot,
    MutationLog,
    MutationOp,
    MutationSource,
    RestoreOutcome,
    RollbackExclusionReason,
    RollbackPlan,
    ShellEndpoint,
)
from tests.service.context._auto_memory_helpers import _OsPathProxy, _patch_module_os


def _memory_path() -> Path:
    return auto_memory_index_path(auto_memory_global_dir())


def _start_tracker(tmp_path: Path) -> MutationTracker:
    tracker = MutationTracker(SnapshotStore(tmp_path / "snapshots"))
    tracker.start_turn(1)
    return tracker


def _append_row(tracker: MutationTracker, row: FileMutation, snapshot: FileSnapshot | None = None) -> None:
    tracker._append_mutation(tracker.log.periods[-1], row)
    if snapshot is not None:
        tracker.log.snapshots[MutationLog.snapshot_key(snapshot.path, snapshot.period_index)] = snapshot


def _row(
    path: str, *, old_path: str | None = None, operation: MutationOp | None = None, **kwargs: object
) -> FileMutation:
    return FileMutation(
        path=path,
        operation=operation or (MutationOp.MOVE if old_path is not None else MutationOp.MODIFY),
        source=MutationSource.SHELL,
        tool_call_id="test",
        timestamp=1.0,
        old_path=old_path,
        **kwargs,
    )


def _digest(tracker: MutationTracker, data: bytes) -> str:
    result = tracker.store.save_data_as_blob(data)
    assert result.content_hash is not None
    return result.content_hash


def _diff_entry(path: str, old_path: str | None = None) -> DiffFileEntry:
    return DiffFileEntry(
        path=path,
        rel_path=path,
        operation=MutationOp.MOVE if old_path else MutationOp.MODIFY,
        old_path=old_path,
        before_text="before",
        after_text="after",
        is_binary=False,
        encoding="utf-8",
        bytes_changed=True,
        before_hash="before-hash",
    )


def _spy_preserve_swap(
    monkeypatch: pytest.MonkeyPatch, tracker: MutationTracker
) -> tuple[list[list[FileSnapshot]], list[dict[str, dict[str, object]]]]:
    groups: list[list[FileSnapshot]] = []
    indices: list[dict[str, dict[str, object]]] = []
    original = tracker.store.preserve_swap

    def spy(group: list[FileSnapshot], contents: dict[str, bytes]) -> Path:
        directory = original(group, contents)
        groups.append(list(group))
        indices.append(json.loads((directory / "index.json").read_text(encoding="utf-8")))
        return directory

    monkeypatch.setattr(tracker.store, "preserve_swap", spy)
    return groups, indices


def _index_paths(index: dict[str, dict[str, object]]) -> set[str]:
    paths: set[str] = set()
    for entry in index.values():
        path = entry.get("path")
        if isinstance(path, str):
            paths.add(path)
        extra = entry.get("additional_snapshots")
        if isinstance(extra, list):
            paths.update(item["path"] for item in extra if isinstance(item, dict) and isinstance(item.get("path"), str))
    return paths


def _assert_recovery_has(recovery_paths: list[str], expected: set[tuple[str, bytes]]) -> None:
    found: set[tuple[str, bytes]] = set()
    for raw in recovery_paths:
        directory = Path(raw)
        index = json.loads((directory / "index.json").read_text(encoding="utf-8"))
        assert all(not is_reserved_auto_memory_path(path) for path in _index_paths(index))
        for name, entry in index.items():
            found.add((str(entry["path"]), (directory / name).read_bytes()))
    assert expected <= found


@pytest.mark.parametrize("memory_enabled", [False, True], ids=["switch-off", "switch-on"])
def test_record_snapshot_and_calibration_skip_reserved_while_switch_is_off(
    tmp_path: Path, memory_enabled: bool
) -> None:
    assert Settings().memory_enabled is False
    assert Settings(memory_enabled=memory_enabled).memory_enabled is memory_enabled
    tracker = _start_tracker(tmp_path)
    memory = _memory_path()
    memory.parent.mkdir(parents=True)
    memory.write_text("before\n", encoding="utf-8")

    assert tracker.record(str(memory), MutationOp.MODIFY, MutationSource.WRITE_FILE, "c1") is None
    assert not tracker.log.periods[-1].mutations
    assert not tracker.log.snapshots
    assert tracker.get_changed_files_set() == set()

    tracker.pre_snapshot([str(memory)])
    assert not tracker.log.snapshots
    capture = tracker.begin_shell_capture()
    assert capture is not None
    tracker.pre_snapshot([str(memory)], capture=capture)
    assert not capture.before
    backup = tracker.stage_shell_backup(capture, str(memory), MutationOp.MODIFY, calibrated=False, before_data=None)
    assert backup is not None
    assert backup.after.content_hash is None
    assert not tracker.log.snapshots
    assert tracker.record_calibrated(str(memory), MutationOp.MODIFY, b"old") is None
    assert not tracker.log.periods[-1].mutations
    assert not tracker.log.snapshots


@pytest.mark.parametrize("directory", ["memory-old", "auto-memory"])
def test_non_reserved_siblings_remain_visible_and_restorable(tmp_path: Path, directory: str) -> None:
    tracker = _start_tracker(tmp_path)
    lookalike = get_platform().config_dir / directory / "global" / "MEMORY.md"
    lookalike.parent.mkdir(parents=True)
    lookalike.write_bytes(b"lookalike before\n")
    row = tracker.record(str(lookalike), MutationOp.MODIFY, MutationSource.WRITE_FILE, "c2")
    assert row is not None
    lookalike.write_bytes(b"lookalike after\n")
    tracker.record_after(row)
    plan = tracker.get_rollback_plan()
    assert plan.paths == {str(lookalike)}
    assert [entry.path for entry in _build_period_entries(tracker, tracker.log.periods[0], str(lookalike.parent))] == [
        str(lookalike)
    ]
    assert [result.path for result in tracker.restore_files(plan)] == [str(lookalike)]
    assert lookalike.read_bytes() == b"lookalike before\n"


def test_case_variant_paths(tmp_path: Path) -> None:
    config_dir = get_platform().config_dir
    config_dir.mkdir(parents=True, exist_ok=True)
    variant = config_dir / "Memory" / "global" / "MEMORY.md"
    variant.parent.mkdir(parents=True)
    if directory_ignores_case(str(config_dir)):
        memory = _memory_path()
        memory.write_bytes(b"reserved\n")
        memo_tracker = _start_tracker(tmp_path / "case")
        assert memo_tracker.record(str(variant), MutationOp.MODIFY, MutationSource.WRITE_FILE, "c3") is None
        assert not memo_tracker.log.snapshots
        live = {str(variant): LiveFileMutation("before", "after", "modify", True)}
        assert build_live_diff_entries(live, str(tmp_path)) == []
    else:
        variant.write_bytes(b"ordinary before\n")
        other = _start_tracker(tmp_path / "case")
        other_row = other.record(str(variant), MutationOp.MODIFY, MutationSource.WRITE_FILE, "c3")
        assert other_row is not None
        variant.write_bytes(b"ordinary after\n")
        other.record_after(other_row)
        other_plan = other.get_rollback_plan()
        assert other_plan.paths == {str(variant)}
        other.restore_files(other_plan)
        assert variant.read_bytes() == b"ordinary before\n"
        assert not auto_memory_root().exists()


def test_mixed_records_restore_ordinary_only_and_keep_memory(tmp_path: Path) -> None:
    tracker = _start_tracker(tmp_path)
    ordinary = tmp_path / "code.py"
    ordinary.write_text("original\n", encoding="utf-8")
    memory = _memory_path()
    memory.parent.mkdir(parents=True)
    memory.write_text("memory original\n", encoding="utf-8")

    row = tracker.record(str(ordinary), MutationOp.MODIFY, MutationSource.WRITE_FILE, "c1")
    assert row is not None
    ordinary.write_text("changed\n", encoding="utf-8")
    tracker.record_after(row)
    assert tracker.record(str(memory), MutationOp.MODIFY, MutationSource.WRITE_FILE, "c2") is None
    memory.write_text("memory changed\n", encoding="utf-8")

    plan = tracker.get_rollback_plan()
    assert plan.paths == {str(ordinary)}
    assert plan.exclusions == []
    results = tracker.restore_files(plan)
    assert [(result.path, result.outcome) for result in results] == [(str(ordinary), RestoreOutcome.APPLIED)]
    assert ordinary.read_text(encoding="utf-8") == "original\n"
    assert memory.read_text(encoding="utf-8") == "memory changed\n"
    assert {entry.path for entry in _build_session_entries(tracker, str(tmp_path))} == {str(ordinary)}


def test_historical_memory_missing_backup_is_excluded_not_blocking(tmp_path: Path) -> None:
    tracker = _start_tracker(tmp_path)
    memory = str(_memory_path())
    ordinary = str(tmp_path / "created.txt")
    _append_row(
        tracker,
        _row(memory, before_hash="missing-before", after_hash="missing-after"),
        FileSnapshot(memory, 1, existed=True, content_hash="missing-before"),
    )
    created = Path(ordinary)
    row = tracker.record(ordinary, MutationOp.CREATE, MutationSource.WRITE_FILE, "c1")
    assert row is not None
    created.write_text("created\n", encoding="utf-8")
    tracker.record_after(row)

    plan = tracker.get_rollback_plan()
    assert not plan.blocked_by_missing_backup
    assert plan.paths == {ordinary}
    assert dict(plan.exclusions) == {memory: RollbackExclusionReason.AUTO_MEMORY}
    assert [(r.path, r.outcome) for r in tracker.restore_files(plan)] == [(ordinary, RestoreOutcome.APPLIED)]
    assert not created.exists()


@pytest.mark.parametrize("destination_is_memory", [True, False], ids=["ordinary-to-memory", "memory-to-ordinary"])
def test_historical_moves_keep_the_ordinary_endpoint(tmp_path: Path, destination_is_memory: bool) -> None:
    tracker = _start_tracker(tmp_path)
    memory_path = _memory_path()
    memory_path.parent.mkdir(parents=True)
    ordinary_path = tmp_path / "moved.txt"
    ordinary = str(ordinary_path)
    memory = str(memory_path)
    moved_digest = _digest(tracker, b"moved bytes\n")
    if destination_is_memory:
        ordinary_path.write_bytes(b"moved bytes\n")
        snapshot = tracker.store.save(ordinary, 1)
        ordinary_path.unlink()
        memory_path.write_bytes(b"memory after\n")
        _append_row(
            tracker,
            _row(memory, old_path=ordinary, after_hash=moved_digest),
            snapshot,
        )
        expected_path = ordinary
        expected_bytes = b"moved bytes\n"
    else:
        ordinary_path.write_bytes(b"moved bytes\n")
        _append_row(
            tracker,
            _row(ordinary, old_path=memory, after_hash=moved_digest),
            FileSnapshot(ordinary, 1, existed=False),
        )
        expected_path = ordinary
        expected_bytes = None

    plan = tracker.get_rollback_plan()
    assert plan.paths == {expected_path}
    assert dict(plan.exclusions).get(memory) is RollbackExclusionReason.AUTO_MEMORY
    results = tracker.restore_files(plan)
    assert [(result.path, result.outcome) for result in results] == [(expected_path, RestoreOutcome.APPLIED)]
    if expected_bytes is None:
        assert not ordinary_path.exists()
    else:
        assert ordinary_path.read_bytes() == expected_bytes
    if destination_is_memory:
        assert memory_path.read_bytes() == b"memory after\n"
    else:
        assert not memory_path.exists()


@pytest.mark.parametrize("field", ["read_inputs", "copy_source"])
def test_read_only_memory_inputs_retain_live_copy_baseline(tmp_path: Path, field: str) -> None:
    tracker = _start_tracker(tmp_path)
    ordinary = tmp_path / "output.txt"
    memory = _memory_path()
    memory.parent.mkdir(parents=True)
    memory.write_bytes(b"shared bytes\n")
    memory_digest = _digest(tracker, b"shared bytes\n")
    ordinary.write_bytes(b"ordinary before\n")
    snapshot = tracker.store.save(str(ordinary), 1)
    assert snapshot.content_hash is not None
    ordinary.write_bytes(b"shared bytes\n")
    kwargs: dict[str, object] = (
        {"read_inputs": {str(memory): memory_digest}} if field == "read_inputs" else {"copy_source": str(memory)}
    )
    _append_row(
        tracker,
        _row(str(ordinary), before_hash=snapshot.content_hash, after_hash=memory_digest, **kwargs),
        snapshot,
    )

    plan = tracker.get_rollback_plan()
    assert plan.paths == {str(ordinary)}
    assert not plan.blocked_by_missing_backup
    assert plan.live_copies == {str(ordinary): {str(memory): memory_digest}}
    assert [(r.path, r.outcome) for r in tracker.restore_files(plan)] == [(str(ordinary), RestoreOutcome.APPLIED)]
    assert ordinary.read_bytes() == b"ordinary before\n"
    assert memory.read_bytes() == b"shared bytes\n"


@pytest.mark.parametrize("field", ["read_inputs", "copy_source"])
def test_read_only_source_change_protects_only_its_copy(tmp_path: Path, field: str) -> None:
    tracker = _start_tracker(tmp_path)
    ordinary = tmp_path / "copy.txt"
    memory = _memory_path()
    memory.parent.mkdir(parents=True)
    memory.write_bytes(b"shared bytes\n")
    memory_digest = _digest(tracker, b"shared bytes\n")
    ordinary.write_bytes(b"ordinary before\n")
    snapshot = tracker.store.save(str(ordinary), 1)
    assert snapshot.content_hash is not None
    ordinary.write_bytes(b"shared bytes\n")
    kwargs: dict[str, object] = (
        {"read_inputs": {str(memory): memory_digest}} if field == "read_inputs" else {"copy_source": str(memory)}
    )
    _append_row(
        tracker,
        _row(str(ordinary), before_hash=snapshot.content_hash, after_hash=memory_digest, **kwargs),
        snapshot,
    )
    unrelated = tmp_path / "unrelated.txt"
    unrelated.write_text("unrelated before\n", encoding="utf-8")
    unrelated_row = tracker.record(str(unrelated), MutationOp.MODIFY, MutationSource.WRITE_FILE, "c3")
    assert unrelated_row is not None
    unrelated.write_text("unrelated after\n", encoding="utf-8")
    tracker.record_after(unrelated_row)

    plan = tracker.get_rollback_plan()
    assert plan.paths == {str(ordinary), str(unrelated)}
    assert plan.live_copies == {str(ordinary): {str(memory): memory_digest}}
    memory.write_bytes(b"memory changed after copy\n")
    outcomes = {result.path: result.outcome for result in tracker.restore_files(plan)}
    assert outcomes == {str(ordinary): RestoreOutcome.FAILED, str(unrelated): RestoreOutcome.APPLIED}
    assert ordinary.read_bytes() == b"shared bytes\n"
    assert unrelated.read_text(encoding="utf-8") == "unrelated before\n"
    assert memory.read_bytes() == b"memory changed after copy\n"


def _record_copy_row(tracker: MutationTracker, *, target: Path, source: Path, field: str) -> str:
    target.write_bytes(b"ordinary before\n")
    snapshot = tracker.store.save(str(target), 1)
    assert snapshot.content_hash is not None
    source_digest = _digest(tracker, source.read_bytes())
    target.write_bytes(source.read_bytes())
    kwargs: dict[str, object] = (
        {"read_inputs": {str(source): source_digest}} if field == "read_inputs" else {"copy_source": str(source)}
    )
    _append_row(
        tracker,
        _row(str(target), before_hash=snapshot.content_hash, after_hash=source_digest, **kwargs),
        snapshot,
    )
    return source_digest


@pytest.mark.parametrize("field", ["read_inputs", "copy_source"])
@pytest.mark.parametrize("source_state", ["unchanged", "changed_before", "changed_after_write"])
def test_direct_restore_output_protection_exports_only_ordinary_target(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, field: str, source_state: str
) -> None:
    tracker = _start_tracker(tmp_path)
    memory = _memory_path()
    memory.parent.mkdir(parents=True)
    memory.write_bytes(b"shared secret\n")
    target = tmp_path / "copy.txt"
    _record_copy_row(tracker, target=target, source=memory, field=field)
    unrelated = tmp_path / "unrelated.txt"
    unrelated.write_text("unrelated before\n", encoding="utf-8")
    unrelated_row = tracker.record(str(unrelated), MutationOp.MODIFY, MutationSource.WRITE_FILE, "c3")
    assert unrelated_row is not None
    unrelated.write_text("unrelated after\n", encoding="utf-8")
    tracker.record_after(unrelated_row)

    plan = tracker.get_rollback_plan()
    assert plan.paths == {str(target), str(unrelated)}
    groups, indices = _spy_preserve_swap(monkeypatch, tracker)
    if source_state == "changed_before":
        memory.write_bytes(b"memory changed before\n")
    elif source_state == "changed_after_write":
        original_restore = tracker.store.restore

        def interleave(snapshot: FileSnapshot, *, content: bytes | None = None, before_write=None):
            result = original_restore(snapshot, content=content, before_write=before_write)
            if snapshot.path == str(target):
                memory.write_bytes(b"memory changed after write\n")
            return result

        monkeypatch.setattr(tracker.store, "restore", interleave)

    recovery_paths: list[str] = []
    results = tracker.restore_files(
        plan,
        only_paths={str(memory), str(target), str(unrelated)},
        recovery_paths=recovery_paths,
    )
    outcomes = {result.path: result.outcome for result in results}
    expected_target = RestoreOutcome.FAILED if source_state == "changed_before" else RestoreOutcome.APPLIED
    assert outcomes == {str(target): expected_target, str(unrelated): RestoreOutcome.APPLIED}
    assert target.read_bytes() == (b"shared secret\n" if source_state == "changed_before" else b"ordinary before\n")
    assert unrelated.read_text(encoding="utf-8") == "unrelated before\n"
    expected_memory = {
        "unchanged": b"shared secret\n",
        "changed_before": b"memory changed before\n",
        "changed_after_write": b"memory changed after write\n",
    }[source_state]
    assert memory.read_bytes() == expected_memory

    assert groups
    assert {snapshot.path for group in groups for snapshot in group} == {str(target)}
    for index in indices:
        assert _index_paths(index) == {str(target)}
    _assert_recovery_has(recovery_paths, {(str(target), b"shared secret\n")})
    recovery_root = get_platform().config_dir / "rollback-recovery"
    if recovery_root.exists():
        for index_file in recovery_root.glob("*/index.json"):
            index = json.loads(index_file.read_text(encoding="utf-8"))
            assert all(not is_reserved_auto_memory_path(path) for path in _index_paths(index))


def test_output_protection_does_not_export_memory_alias_witness(tmp_path: Path) -> None:
    from tests.support.symlinks import symlink_or_skip

    tracker = _start_tracker(tmp_path)
    memory = _memory_path()
    memory.parent.mkdir(parents=True)
    memory.write_bytes(b"shared alias bytes\n")
    alias = tmp_path / "memory-alias"
    symlink_or_skip(alias, memory)
    target = tmp_path / "copy.txt"
    _record_copy_row(tracker, target=target, source=alias, field="copy_source")
    plan = tracker.get_rollback_plan()
    assert plan.paths == {str(target)}
    outputs, witnesses = plan.select(None).output_protection()
    assert witnesses == {}
    assert [snapshot.path for snapshot in outputs] == [str(target)]
    assert outputs[0].content_hash == _digest(tracker, b"shared alias bytes\n")


@pytest.mark.parametrize("field", ["read_inputs", "copy_source"])
@pytest.mark.parametrize("changed_after_write", [False, True], ids=["stable", "source-changed"])
def test_direct_restore_ordinary_copy_source_keeps_existing_witness(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, field: str, changed_after_write: bool
) -> None:
    tracker = _start_tracker(tmp_path)
    source = tmp_path / "source.txt"
    source.write_bytes(b"shared ordinary bytes\n")
    target = tmp_path / "copy.txt"
    _record_copy_row(tracker, target=target, source=source, field=field)
    plan = tracker.get_rollback_plan()
    assert plan.paths == {str(target)}
    groups, indices = _spy_preserve_swap(monkeypatch, tracker)
    if changed_after_write:
        original_restore = tracker.store.restore

        def interleave(snapshot: FileSnapshot, *, content: bytes | None = None, before_write=None):
            result = original_restore(snapshot, content=content, before_write=before_write)
            if snapshot.path == str(target):
                source.write_bytes(b"ordinary source changed\n")
            return result

        monkeypatch.setattr(tracker.store, "restore", interleave)

    recovery_paths: list[str] = []
    results = tracker.restore_files(plan, recovery_paths=recovery_paths)
    assert [(result.path, result.outcome) for result in results] == [(str(target), RestoreOutcome.APPLIED)]
    assert target.read_bytes() == b"ordinary before\n"
    if not changed_after_write:
        assert source.read_bytes() == b"shared ordinary bytes\n"
        assert groups == []
        assert recovery_paths == []
    else:
        assert source.read_bytes() == b"ordinary source changed\n"
        assert groups and {snapshot.path for group in groups for snapshot in group} == {str(source)}
        for index in indices:
            assert _index_paths(index) == {str(source)}
        _assert_recovery_has(recovery_paths, {(str(source), b"shared ordinary bytes\n")})


def _spy_types_realpath(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Replace only the tested module's os with a local double and record realpath calls."""
    calls: list[str] = []
    original_realpath = os.path.realpath

    class _OsPathDouble:
        def realpath(self, path: str, *, strict: bool = False) -> str:
            calls.append(path)
            return original_realpath(path, strict=strict)

        def __getattr__(self, name: str) -> object:
            return getattr(os.path, name)

    class _OsDouble:
        path = _OsPathDouble()

        def __getattr__(self, name: str) -> object:
            return getattr(os, name)

    monkeypatch.setattr(types_module, "os", _OsDouble())
    assert os.path.realpath is original_realpath
    return calls


def test_output_protection_caches_source_realpath_per_selection(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = tmp_path / "source.txt"
    source.write_text("shared\n", encoding="utf-8")
    target_one = tmp_path / "one.txt"
    target_two = tmp_path / "two.txt"
    for target in (target_one, target_two):
        target.write_text("before\n", encoding="utf-8")
    digest = "d" * 64
    plan = RollbackPlan(
        entries=[
            (str(target_one), FileSnapshot(str(target_one), 1, True, "before")),
            (str(target_two), FileSnapshot(str(target_two), 1, True, "before")),
            (str(source), FileSnapshot(str(source), 1, True, digest)),
        ],
        endpoints={
            str(target_one): ShellEndpoint(digest=digest, is_symlink=False),
            str(target_two): ShellEndpoint(digest=digest, is_symlink=False),
        },
        live_copies={
            str(target_one): {str(source): digest},
            str(target_two): {str(source): digest},
        },
    )
    original_global_realpath = os.path.realpath
    calls = _spy_types_realpath(monkeypatch)
    assert os.path.realpath is original_global_realpath
    outputs, witnesses = plan.select(None).output_protection()
    assert outputs == []
    assert {path: [snapshot.path for snapshot in group] for path, group in witnesses.items()} == {
        str(target_one): [str(source)],
        str(target_two): [str(source)],
    }
    assert calls == [str(source)]
    assert os.path.realpath is original_global_realpath


def test_output_protection_compares_digest_before_resolving_move_or_copy_sources(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = tmp_path / "source.txt"
    source.write_text("source\n", encoding="utf-8")
    target = tmp_path / "target.txt"
    target.write_text("target\n", encoding="utf-8")
    plan = RollbackPlan(
        entries=[
            (str(target), FileSnapshot(str(target), 1, True, "target-before")),
            (str(source), FileSnapshot(str(source), 1, True, "source-old")),
        ],
        endpoints={str(target): ShellEndpoint(digest="target-after", is_symlink=False)},
        move_sources={str(target): (str(source),)},
        live_copies={str(target): {str(source): "live-mismatch"}},
    )
    original_global_realpath = os.path.realpath
    calls = _spy_types_realpath(monkeypatch)
    assert os.path.realpath is original_global_realpath
    outputs, witnesses = plan.select(None).output_protection()
    assert calls == []
    assert witnesses == {}
    assert [(snapshot.path, snapshot.content_hash) for snapshot in outputs] == [(str(target), "target-after")]
    assert os.path.realpath is original_global_realpath


def test_plan_reuses_live_copy_inputs_and_select_none_does_not_rescan(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    tracker = _start_tracker(tmp_path)
    ordinary = tmp_path / "ordinary.txt"
    ordinary.write_bytes(b"ordinary\n")
    memory = str(_memory_path())
    digest = _digest(tracker, b"shared\n")
    memory_snapshot = FileSnapshot(memory, 1, existed=True, content_hash=digest)
    ordinary_snapshot = FileSnapshot(str(ordinary), 1, existed=True, content_hash=digest)
    inputs = {memory: digest}
    plan = RollbackPlan(
        entries=[(memory, memory_snapshot), (str(ordinary), ordinary_snapshot)],
        live_copies={str(ordinary): inputs},
    )
    assert plan._sanitized is True
    selection = plan.select(None)
    assert selection.plan.live_copies[str(ordinary)] is inputs
    assert {path for path, _ in selection.entries} == {str(ordinary)}

    calls = 0
    original = RollbackPlan._without_reserved_entries

    def count(self: RollbackPlan) -> RollbackPlan:
        nonlocal calls
        calls += 1
        return original(self)

    monkeypatch.setattr(RollbackPlan, "_without_reserved_entries", count)
    selection.plan.select(None)
    assert calls == 0
    assert selection.plan._without_reserved_entries() is selection.plan
    assert calls == 1


def test_sanitized_plan_does_not_rescan_on_selection_and_guard_queries(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    memory = _memory_path()
    memory.parent.mkdir(parents=True)
    memory.write_bytes(b"memory\n")
    paths = [str(tmp_path / name) for name in ("a", "b", "c")]
    snapshots = {path: FileSnapshot(path, 1, existed=True, content_hash="hash") for path in paths}
    plan = RollbackPlan(
        entries=[(str(memory), FileSnapshot(str(memory), 1, existed=True)), *snapshots.items()],
        move_sources={paths[2]: (paths[0],)},
    )
    assert plan._sanitized is True
    assert plan.paths == set(paths)
    assert str(memory) not in plan._ordinary_paths
    assert set(paths) <= plan._ordinary_paths

    checked: list[str] = []
    original = types_module._is_reserved_auto_memory

    def spy(path: str | None) -> bool:
        checked.append(path or "")
        return original(path)

    monkeypatch.setattr(types_module, "_is_reserved_auto_memory", spy)
    assert plan.paths == set(paths)
    assert plan.select(None).blocked_targets == set()
    assert plan.select({str(memory)}).requested == set()
    assert plan.select(set(paths)).requested == set(paths)
    assert plan.blocked_selection(set()) == set()
    assert plan.for_confirmation(None, (), before_peer_check=plan) is plan
    assert checked == []

    blocked = plan.blocked_selection({paths[2]})
    assert blocked == {paths[2]}
    assert checked == []
    narrowed = plan.for_confirmation({paths[1], paths[2]}, (), before_peer_check=plan)
    assert paths[2] not in narrowed.paths
    assert dict(narrowed.exclusions) == {paths[2]: RollbackExclusionReason.MOVE_POISONED}
    assert checked == []


def test_prepare_rollback_uses_sanitized_plan_without_rescan(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    tracker = _start_tracker(tmp_path)
    ordinary = tmp_path / "ordinary.txt"
    ordinary.write_text("before\n", encoding="utf-8")
    row = tracker.record(str(ordinary), MutationOp.MODIFY, MutationSource.WRITE_FILE, "c1")
    assert row is not None
    ordinary.write_text("after\n", encoding="utf-8")
    tracker.record_after(row)
    plan = tracker.get_rollback_plan()
    assert plan._sanitized is True

    checked: list[str] = []
    original = types_module._is_reserved_auto_memory

    def spy(path: str | None) -> bool:
        checked.append(path or "")
        return original(path)

    monkeypatch.setattr(types_module, "_is_reserved_auto_memory", spy)
    blobs = tracker.prepare_rollback(plan)
    assert blobs is not None
    assert checked == []
    projected = tracker.projected_restores(plan, None, blobs)
    assert [path for path, _snap in projected] == [str(ordinary)]
    assert checked == []


def test_replace_with_new_unsanitized_plan_data_stays_protected(tmp_path: Path) -> None:
    ordinary = str(tmp_path / "ordinary.txt")
    memory = str(_memory_path())
    digest = "d" * 64
    ordinary_snap = FileSnapshot(ordinary, 1, existed=True, content_hash="ordinary-hash")
    memory_snap = FileSnapshot(memory, 1, existed=True, content_hash=digest)
    plan = RollbackPlan(entries=[(ordinary, ordinary_snap)])
    assert plan._sanitized is True

    updated = replace(
        plan,
        entries=[(ordinary, ordinary_snap), (memory, memory_snap)],
        recovery_snapshots=(memory_snap,),
        move_sources={ordinary: (memory,), memory: (ordinary,)},
        endpoints={
            ordinary: ShellEndpoint(digest=digest, is_symlink=False),
            memory: ShellEndpoint(digest=digest, is_symlink=False),
        },
        live_copies={ordinary: {memory: digest}, memory: {ordinary: digest}},
        aliases={ordinary: ordinary, memory: ordinary},
    )
    assert updated._sanitized is True
    assert updated.entries == [(ordinary, ordinary_snap)]
    assert updated.recovery_snapshots == ()
    assert updated.move_sources == {ordinary: ()}
    assert updated.endpoints == {ordinary: ShellEndpoint(digest=digest, is_symlink=False)}
    assert updated.live_copies == {ordinary: {memory: digest}}
    assert updated.aliases == {ordinary: ordinary}
    assert ordinary in updated._ordinary_paths
    assert memory not in updated._ordinary_paths
    assert updated.select({memory}).requested == set()
    outputs, witnesses = updated.select(None).output_protection()
    assert witnesses == {}
    assert [snapshot.path for snapshot in outputs] == [ordinary]
    assert outputs[0].content_hash == digest

    alias_guarded = replace(plan, aliases={ordinary: memory})
    assert alias_guarded.entries == []
    assert alias_guarded._ordinary_paths == frozenset()


def test_plan_detaches_caller_containers_and_keeps_live_copy_inputs(tmp_path: Path) -> None:
    ordinary = str(tmp_path / "ordinary.txt")
    other = str(tmp_path / "other.txt")
    memory = str(_memory_path())
    digest = "e" * 64
    ordinary_snap = FileSnapshot(ordinary, 1, existed=True, content_hash="ordinary-hash")
    memory_snap = FileSnapshot(memory, 1, existed=True, content_hash=digest)
    entries = [(ordinary, ordinary_snap)]
    moves = {ordinary: (other,)}
    endpoints = {ordinary: ShellEndpoint(digest=digest, is_symlink=False)}
    inputs = {memory: digest}
    copies = {ordinary: inputs}
    aliases = {ordinary: ordinary}
    plan = RollbackPlan(
        entries=entries,
        move_sources=moves,
        endpoints=endpoints,
        live_copies=copies,
        aliases=aliases,
    )
    assert plan.entries is not entries
    assert plan.move_sources is not moves
    assert plan.endpoints is not endpoints
    assert plan.live_copies is not copies
    assert plan.aliases is not aliases
    assert plan.live_copies[ordinary] is inputs

    entries.append((memory, memory_snap))
    moves[memory] = (ordinary,)
    endpoints[memory] = ShellEndpoint(digest=digest, is_symlink=False)
    copies[other] = inputs
    aliases[memory] = ordinary
    assert plan.paths == {ordinary}
    assert plan.move_sources == {ordinary: (other,)}
    assert plan.endpoints == {ordinary: ShellEndpoint(digest=digest, is_symlink=False)}
    assert plan.live_copies == {ordinary: inputs}
    assert plan.aliases == {ordinary: ordinary}
    assert memory not in plan._ordinary_paths


def test_logical_config_dir_folded_and_explicit_config_dir_kept(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    real_config = tmp_path / "real-config"
    logical_config = tmp_path / "logical-config"
    other_config = tmp_path / "other-config"
    platform_info = SimpleNamespace(
        config_dir=real_config,
        logical_config_dir=logical_config,
        is_windows=get_platform().is_windows,
    )
    monkeypatch.setattr(auto_memory_paths_module, "get_platform", lambda: platform_info)
    real_memory = auto_memory_root(real_config) / "global" / "MEMORY.md"
    logical_memory = auto_memory_root(logical_config) / "global" / "MEMORY.md"
    other_memory = auto_memory_root(other_config) / "global" / "MEMORY.md"

    assert is_reserved_auto_memory_path(real_memory)
    assert is_reserved_auto_memory_path(logical_memory)
    assert not is_reserved_auto_memory_path(logical_config / "memory-old" / "MEMORY.md")
    assert is_reserved_auto_memory_path(other_memory, config_dir=other_config)
    assert not is_reserved_auto_memory_path(real_memory, config_dir=other_config)
    assert not is_reserved_auto_memory_path(logical_memory, config_dir=other_config)


def test_ordinary_path_check_skips_candidate_normalization(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    config_dir = tmp_path / "config"
    root = auto_memory_root(config_dir)
    assert is_reserved_auto_memory_path(auto_memory_index_path(root / "global"), config_dir=config_dir)

    normalize_calls = 0
    original_normalize = auto_memory_paths_module.unicodedata.normalize

    class _UnicodeDouble:
        @staticmethod
        def normalize(form: str, text: str) -> str:
            nonlocal normalize_calls
            normalize_calls += 1
            return original_normalize(form, text)

    monkeypatch.setattr(auto_memory_paths_module, "unicodedata", _UnicodeDouble())
    candidates = [tmp_path / "project" / f"file{index}.py" for index in range(50)]
    assert not any(is_reserved_auto_memory_path(path, config_dir=config_dir) for path in candidates)
    assert normalize_calls == 0


def test_root_profile_cache_is_bounded_by_config_dir(tmp_path: Path) -> None:
    auto_memory_paths_module._root_profile.cache_clear()
    try:
        limit = auto_memory_paths_module._ROOT_PROFILE_CACHE_SIZE
        for index in range(limit + 4):
            config_dir = tmp_path / f"config-{index}"
            assert is_reserved_auto_memory_path(
                auto_memory_root(config_dir) / "global" / "MEMORY.md", config_dir=config_dir
            )
        info = auto_memory_paths_module._root_profile.cache_info()
        assert info.maxsize == limit
        assert info.currsize == limit
    finally:
        auto_memory_paths_module._root_profile.cache_clear()


def test_config_dir_profile_avoids_rebuilding_root_paths(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    config_dir = tmp_path / "config"
    auto_memory_paths_module._root_profile.cache_clear()
    try:
        assert is_reserved_auto_memory_path(
            auto_memory_root(config_dir) / "global" / "MEMORY.md", config_dir=config_dir
        )
        calls = 0
        original_root = auto_memory_paths_module.auto_memory_root

        def count_root(base=None):
            nonlocal calls
            calls += 1
            return original_root(base)

        monkeypatch.setattr(auto_memory_paths_module, "auto_memory_root", count_root)
        candidates = [tmp_path / "project" / f"file{index}.py" for index in range(50)]
        assert not any(is_reserved_auto_memory_path(path, config_dir=config_dir) for path in candidates)
        assert calls == 0
    finally:
        auto_memory_paths_module._root_profile.cache_clear()


@pytest.mark.parametrize("with_capture", [False, True], ids=["direct", "captured"])
def test_pre_snapshot_resolves_ordinary_entry_path_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, with_capture: bool
) -> None:
    tracker = _start_tracker(tmp_path)
    ordinary = tmp_path / "file.txt"
    ordinary.write_text("before\n", encoding="utf-8")
    capture = tracker.begin_shell_capture() if with_capture else None
    assert not with_capture or capture is not None
    calls: list[str] = []
    original = tracker_module.entry_display_path

    def spy(path: str) -> str:
        calls.append(path)
        return original(path)

    monkeypatch.setattr(tracker_module, "entry_display_path", spy)
    tracker.pre_snapshot([str(ordinary)], capture=capture)
    assert calls == [str(ordinary)]


def test_mixed_selection_filters_reserved_and_only_reserved_restores_nothing(tmp_path: Path) -> None:
    tracker = _start_tracker(tmp_path)
    first = tmp_path / "first.txt"
    second = tmp_path / "second.txt"
    memory = _memory_path()
    memory.parent.mkdir(parents=True)
    memory.write_bytes(b"memory\n")
    for name, call_id in ((first, "c1"), (second, "c2")):
        row = tracker.record(str(name), MutationOp.CREATE, MutationSource.WRITE_FILE, call_id)
        assert row is not None
        name.write_text("created\n", encoding="utf-8")
        tracker.record_after(row)
    plan = tracker.get_rollback_plan()
    assert plan.paths == {str(first), str(second)}
    assert plan.select({str(memory)}).entries == []
    assert {path for path, _ in plan.select({str(first), str(memory)}).entries} == {str(first)}

    mixed = tracker.restore_files(plan, only_paths={str(first), str(memory)})
    assert [(result.path, result.outcome) for result in mixed] == [(str(first), RestoreOutcome.APPLIED)]
    assert not first.exists()
    assert second.exists()
    only_memory = tracker.restore_files(plan, only_paths={str(memory)})
    assert only_memory == []
    assert not first.exists()
    assert second.exists()
    assert memory.read_bytes() == b"memory\n"


def test_manual_plan_restore_and_recovery_never_touch_reserved(tmp_path: Path) -> None:
    tracker = _start_tracker(tmp_path)
    ordinary = tmp_path / "ordinary.txt"
    ordinary.write_bytes(b"ordinary\n")
    memory = _memory_path()
    memory.parent.mkdir(parents=True)
    memory.write_bytes(b"memory\n")
    ordinary_snap = FileSnapshot(str(ordinary), 1, existed=False)
    memory_snap = FileSnapshot(str(memory), 1, existed=False)
    memory_backup = FileSnapshot(str(memory), 1, existed=True, content_hash=_digest(tracker, b"memory backup\n"))
    plan = RollbackPlan(
        entries=[(str(memory), memory_snap), (str(ordinary), ordinary_snap)],
        recovery_snapshots=(memory_backup,),
    )
    recoveries: list[str] = []
    results = tracker.restore_files(plan, recovery_paths=recoveries)
    assert [(r.path, r.outcome) for r in results] == [(str(ordinary), RestoreOutcome.APPLIED)]
    assert not ordinary.exists()
    assert memory.read_bytes() == b"memory\n"
    assert recoveries == []


def test_tui_diff_builders_and_live_merge_hide_reserved_and_keep_ordinary(tmp_path: Path) -> None:
    tracker = _start_tracker(tmp_path)
    ordinary = tmp_path / "code.py"
    ordinary.write_text("before\n", encoding="utf-8")
    row = tracker.record(str(ordinary), MutationOp.MODIFY, MutationSource.WRITE_FILE, "c1")
    assert row is not None
    ordinary.write_text("after\n", encoding="utf-8")
    tracker.record_after(row)
    memory = str(_memory_path())
    moved = tmp_path / "moved.txt"
    moved.write_text("moved\n", encoding="utf-8")
    memory_digest = _digest(tracker, b"memory\n")
    _append_row(
        tracker,
        _row(memory, before_hash=memory_digest, after_hash=memory_digest),
        FileSnapshot(memory, 1, existed=True, content_hash=memory_digest),
    )
    _append_row(
        tracker,
        _row(str(moved), old_path=memory, after_hash=_digest(tracker, b"moved\n")),
        FileSnapshot(str(moved), 1, existed=False),
    )
    source = tmp_path / "source.txt"
    source.write_text("source\n", encoding="utf-8")
    source_digest = _digest(tracker, b"source\n")
    _append_row(
        tracker,
        _row(memory, old_path=str(source), after_hash=source_digest),
        FileSnapshot(str(source), 1, existed=True, content_hash=source_digest),
    )

    period_entries = _build_period_entries(tracker, tracker.log.periods[0], str(tmp_path))
    session_entries = _build_session_entries(tracker, str(tmp_path))
    for entries in (period_entries, session_entries):
        by_path = {entry.path: entry for entry in entries}
        assert memory not in by_path
        assert str(ordinary) in by_path
        assert str(moved) in by_path
        assert by_path[str(moved)].old_path is None
        assert str(source) in by_path
        assert by_path[str(source)].old_path is None

    live = {
        memory: LiveFileMutation("before", "after", "modify", True),
        str(ordinary): LiveFileMutation("before", "after", "modify", True),
    }
    assert [entry.path for entry in build_live_diff_entries(live, str(tmp_path))] == [str(ordinary)]
    historical = [_diff_entry(memory), _diff_entry(str(ordinary), old_path=memory)]
    merged = merge_live_entries_into_all(historical, build_live_diff_entries(live, str(tmp_path)))
    assert [entry.path for entry in merged] == [str(ordinary)]
    assert merged[0].old_path is None
    assert merged[0].operation is MutationOp.MODIFY

    without_before_hash = replace(historical[1], before_hash=None, before_skip=None)
    recreated = merge_live_entries_into_all(
        [historical[0], without_before_hash], build_live_diff_entries(live, str(tmp_path))
    )
    assert [entry.path for entry in recreated] == [str(ordinary)]
    assert recreated[0].operation is MutationOp.CREATE

    persisted = DiffLoadResult(
        all_entries=[_diff_entry(memory), _diff_entry(str(ordinary), old_path=memory)],
        per_period_entries={
            1: [_diff_entry(memory)],
            2: [_diff_entry(str(ordinary), old_path=memory)],
            3: [],
        },
        total_periods=3,
    )
    filtered = filter_diff_load_result(persisted)
    assert filtered is not persisted
    assert [entry.path for entry in filtered.all_entries] == [str(ordinary)]
    assert filtered.all_entries[0].old_path is None
    assert filtered.per_period_entries == {2: filtered.all_entries}
    plain = DiffLoadResult(all_entries=[_diff_entry(str(ordinary))], per_period_entries={}, total_periods=1)
    assert filter_diff_load_result(plain) is plain
    empty_period = DiffLoadResult(
        all_entries=[_diff_entry(str(ordinary))],
        per_period_entries={1: []},
        total_periods=1,
    )
    filtered_empty = filter_diff_load_result(empty_period)
    assert filtered_empty is not empty_period
    assert filtered_empty.per_period_entries == {}
    assert filtered_empty.all_entries is empty_period.all_entries


def test_reserved_path_scan_reuses_variant_probe_and_reevaluates_new_scan(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    config_dir = get_platform().config_dir
    config_dir.mkdir(parents=True, exist_ok=True)
    root = auto_memory_root()
    root.mkdir(parents=True, exist_ok=True)
    alias = config_dir / "Memory"
    candidates = [str(alias / "projects" / f"scope-{index}" / "MEMORY.md") for index in range(4)]
    probes: list[tuple[str, str]] = []
    aliases = [False]

    def samefile(left: str, right: str) -> bool:
        probes.append((left, right))
        return aliases[0]

    monkeypatch.setattr(auto_memory_paths_module, "directory_ignores_case", lambda _path: True)
    _patch_module_os(monkeypatch, auto_memory_paths_module, samefile=samefile)

    classifier = MutationPathClassifier()
    assert [classifier.is_reserved(path) for path in candidates] == [False] * len(candidates)
    assert len(probes) == 1

    aliases[0] = True
    new_scan = MutationPathClassifier()
    assert [new_scan.is_reserved(path) for path in candidates] == [True] * len(candidates)
    assert len(probes) == 2

    aliases[0] = False
    probes.clear()
    plan = RollbackPlan(
        entries=[
            (path, FileSnapshot(path, 1, existed=True, content_hash=f"hash-{index}"))
            for index, path in enumerate(candidates)
        ]
    )
    assert plan.paths == set(candidates)
    assert len(probes) == 1

    tracker = _start_tracker(tmp_path)
    for index, path in enumerate(candidates):
        _append_row(
            tracker,
            _row(path, before_hash=None, after_hash=f"a{index}"),
            FileSnapshot(path, 1, existed=False),
        )
    probes.clear()
    tracker.get_rollback_plan()
    assert 1 <= len(probes) <= 2

    aliases[0] = True
    direct_before = len(probes)
    assert is_reserved_auto_memory_path(candidates[0]) is True
    assert is_reserved_auto_memory_path(candidates[0]) is True
    assert len(probes) == direct_before + 2


def test_output_protection_reuses_variant_scan_and_reevaluates_calls(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    config_dir = get_platform().config_dir
    config_dir.mkdir(parents=True, exist_ok=True)
    alias = config_dir / "Memory"
    sources = [str(alias / "projects" / f"scope-{index}" / "MEMORY.md") for index in range(4)]
    target = str(tmp_path / "target.txt")
    digest = "d" * 64
    probes: list[tuple[str, str]] = []
    aliases = [False]

    def samefile(left: str, right: str) -> bool:
        probes.append((left, right))
        return aliases[0]

    realpaths: list[str] = []
    original_realpath = os.path.realpath

    def realpath(path: str) -> str:
        realpaths.append(path)
        if path in sources:
            return path
        return original_realpath(path)

    monkeypatch.setattr(auto_memory_paths_module, "directory_ignores_case", lambda _path: True)
    _patch_module_os(monkeypatch, auto_memory_paths_module, samefile=samefile)
    _patch_module_os(monkeypatch, types_module, path=_OsPathProxy(realpath=realpath))

    plan = RollbackPlan(
        entries=[(target, FileSnapshot(target, 1, existed=True, content_hash="target-before"))],
        endpoints={target: ShellEndpoint(digest=digest, is_symlink=False)},
        live_copies={target: dict.fromkeys(sources, digest)},
    )
    probes.clear()
    realpaths.clear()
    aliases[0] = True
    outputs, witnesses = plan.select(None).output_protection()
    assert len(probes) == 1
    assert witnesses == {}
    assert [(snap.path, snap.content_hash) for snap in outputs] == [(target, digest)]
    assert realpaths == []

    probes.clear()
    realpaths.clear()
    aliases[0] = False
    outputs, witnesses = plan.select(None).output_protection()
    assert len(probes) == 1
    assert outputs == []
    assert [snap.path for snap in witnesses[target]] == sources
    assert realpaths == sources


def test_restore_files_variant_alias_filters_share_one_scan_and_reevaluate(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    config_dir = get_platform().config_dir
    config_dir.mkdir(parents=True, exist_ok=True)
    alias = config_dir / "Memory"
    candidates = [str(alias / "projects" / f"scope-{index}" / "MEMORY.md") for index in range(4)]
    probes: list[tuple[str, str]] = []
    aliases = [False]

    def samefile(left: str, right: str) -> bool:
        probes.append((left, right))
        return aliases[0]

    def alias_map(_periods: list[object], *, protect_missing: bool = False) -> dict[str, str]:
        assert not protect_missing
        return {candidates[index]: candidates[0] for index in range(1, len(candidates))}

    monkeypatch.setattr(auto_memory_paths_module, "directory_ignores_case", lambda _path: True)
    _patch_module_os(monkeypatch, auto_memory_paths_module, samefile=samefile)
    monkeypatch.setattr(tracker_module, "_rollback_aliases", alias_map)
    tracker = MutationTracker(SnapshotStore(tmp_path / "snapshots"))
    tracker.start_workflow_run("run-1")
    for index, path in enumerate(candidates):
        _append_row(
            tracker,
            _row(path, before_hash=None, after_hash=f"a{index}"),
            FileSnapshot(path, 1, existed=False),
        )
    for index, checked in enumerate((False, True)):
        target = tmp_path / f"target-{index}.txt"
        target.write_text("before\n", encoding="utf-8")
        plan = RollbackPlan(entries=[(str(target), FileSnapshot(str(target), 1, existed=False))])
        probes.clear()
        aliases[0] = checked
        results = tracker.restore_files(plan, blob_contents={}, recovery_paths=[])
        assert [(result.path, result.outcome) for result in results] == [(str(target), RestoreOutcome.APPLIED)]
        assert not target.exists()
        assert len(probes) == 1


def test_rollback_turns_variant_alias_and_landing_filters_share_one_scan_and_reevaluate(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    config_dir = get_platform().config_dir
    config_dir.mkdir(parents=True, exist_ok=True)
    alias = config_dir / "Memory"
    candidates = [str(alias / "projects" / f"scope-{index}" / "MEMORY.md") for index in range(4)]
    probes: list[tuple[str, str]] = []
    aliases = [False]

    def samefile(left: str, right: str) -> bool:
        probes.append((left, right))
        return aliases[0]

    def alias_map(_periods: list[object], *, protect_missing: bool = False) -> dict[str, str]:
        assert protect_missing
        return {candidates[index]: candidates[0] for index in range(1, len(candidates))}

    monkeypatch.setattr(auto_memory_paths_module, "directory_ignores_case", lambda _path: True)
    _patch_module_os(monkeypatch, auto_memory_paths_module, samefile=samefile)
    monkeypatch.setattr(tracker_module, "_rollback_aliases", alias_map)
    work = tmp_path / "rollback"
    work.mkdir()
    tracker = _start_tracker(work)
    for index, checked in enumerate((False, True)):
        if index:
            tracker.start_turn(2)
        turn_id = index + 1
        for candidate_index, path in enumerate(candidates):
            _append_row(
                tracker,
                _row(path, before_hash=None, after_hash=f"a{candidate_index}"),
                FileSnapshot(path, turn_id, existed=False),
            )
        target = work / f"target-{index}.txt"
        target.write_text("before\n", encoding="utf-8")
        plan = RollbackPlan(entries=[(str(target), FileSnapshot(str(target), turn_id, existed=False))])
        probes.clear()
        aliases[0] = checked
        results = tracker.rollback_turns({turn_id}, plan=plan, blob_contents={}, recovery_paths=[])
        assert [(result.path, result.outcome) for result in results] == [(str(target), RestoreOutcome.APPLIED)]
        assert not target.exists()
        assert len(probes) == 1


def test_pre_snapshot_batch_reuses_scan_and_excludes_alias_per_batch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    config_dir = get_platform().config_dir
    config_dir.mkdir(parents=True, exist_ok=True)
    alias = config_dir / "Memory"
    candidates = [str(alias / "projects" / f"scope-{index}" / "MEMORY.md") for index in range(4)]
    for index, path in enumerate(candidates):
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        Path(path).write_text(f"backup {index}\n", encoding="utf-8")
    probes: list[tuple[str, str]] = []
    aliases = [False]

    def samefile(left: str, right: str) -> bool:
        probes.append((left, right))
        return aliases[0]

    monkeypatch.setattr(auto_memory_paths_module, "directory_ignores_case", lambda _path: True)
    _patch_module_os(monkeypatch, auto_memory_paths_module, samefile=samefile)
    tracker = _start_tracker(tmp_path)

    sibling_capture = tracker.begin_shell_capture()
    assert sibling_capture is not None
    tracker.pre_snapshot(candidates, capture=sibling_capture)
    assert len(probes) == 1
    assert len(sibling_capture.before) == len(candidates)
    assert all(
        isinstance(snapshot, FileSnapshot) and snapshot.content_hash is not None
        for snapshot in sibling_capture.before.values()
    )

    probes.clear()
    aliases[0] = True
    alias_capture = tracker.begin_shell_capture()
    assert alias_capture is not None
    tracker.pre_snapshot(candidates, capture=alias_capture)
    assert len(probes) == 1
    assert alias_capture.before == {}

    probes.clear()
    aliases[0] = False
    direct_capture = tracker.begin_shell_capture()
    assert direct_capture is not None
    tracker._prepare_shell_before(candidates, direct_capture, refresh_cached=False)
    assert len(probes) == 1
    assert len(direct_capture.before) == len(candidates)


def test_retention_batches_reuse_scan_and_exclude_alias_per_batch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    config_dir = get_platform().config_dir
    config_dir.mkdir(parents=True, exist_ok=True)
    alias = config_dir / "Memory"
    candidates = [str(alias / "projects" / f"scope-{index}" / "MEMORY.md") for index in range(4)]
    probes: list[tuple[str, str]] = []
    aliases = [False]

    def samefile(left: str, right: str) -> bool:
        probes.append((left, right))
        return aliases[0]

    monkeypatch.setattr(auto_memory_paths_module, "directory_ignores_case", lambda _path: True)
    _patch_module_os(monkeypatch, auto_memory_paths_module, samefile=samefile)
    tracker = _start_tracker(tmp_path)
    capture = tracker.begin_shell_capture()
    assert capture is not None

    def recovery() -> dict[str, FileSnapshot]:
        return {key: snapshot for key, snapshot in tracker.log.snapshots.items() if key.startswith("recovery:")}

    for index, path in enumerate(candidates):
        snapshot = FileSnapshot(path, 1, existed=True, content_hash=f"displaced-{index}")
        capture.before[path] = snapshot
        capture.interrupted[path] = snapshot
    probes.clear()
    tracker.retain_displaced_backups(capture, candidates)
    assert len(probes) == 1
    assert {snapshot.path for snapshot in recovery().values()} == set(candidates)

    capture.interrupted.clear()
    for index, path in enumerate(candidates):
        capture.before[path] = FileSnapshot(path, 1, existed=True, content_hash=f"alias-displaced-{index}")
    probes.clear()
    aliases[0] = True
    tracker.retain_displaced_backups(capture, candidates)
    assert len(probes) == 1
    assert len(recovery()) == len(candidates)

    aliases[0] = False
    capture.interrupted.clear()
    mutations = []
    for index, path in enumerate(candidates):
        capture.interrupted[path] = FileSnapshot(path, 1, existed=True, content_hash=f"interrupted-{index}")
        mutations.append(_row(path, after_hash="after"))
    probes.clear()
    tracker.retain_interrupted_versions(capture, mutations)
    assert len(probes) == 1
    assert len(recovery()) == len(candidates) * 2

    aliases[0] = True
    capture.interrupted.clear()
    mutations = []
    for index, path in enumerate(candidates):
        capture.interrupted[path] = FileSnapshot(path, 1, existed=True, content_hash=f"alias-interrupted-{index}")
        mutations.append(_row(path, after_hash="after"))
    probes.clear()
    tracker.retain_interrupted_versions(capture, mutations)
    assert len(probes) == 1
    assert len(recovery()) == len(candidates) * 2


def test_last_turn_recovery_classifies_only_selected_candidates(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    tracker = _start_tracker(tmp_path)
    digest = _digest(tracker, b"saved")
    old = {str(tmp_path / f"old-{i}") for i in range(500)}
    for path in old:
        tracker.log.snapshots[path] = FileSnapshot(
            path, 1, existed=True, content_hash=digest, from_before_unbacked_move=True
        )
    tracker.start_turn(2)
    target = tmp_path / "new"
    row = tracker.record(str(target), MutationOp.CREATE, MutationSource.WRITE_FILE, "last")
    assert row is not None
    target.write_text("new", encoding="utf-8")
    tracker.record_after(row)
    memory = str(_memory_path())
    ordinary = str(tmp_path / "draft")
    for path in (memory, ordinary):
        tracker.log.snapshots[f"recovery:{path}"] = FileSnapshot(
            path, 2, existed=True, content_hash=digest, from_before_unbacked_move=True
        )
    visited: set[str | None] = set()
    original = MutationPathClassifier.is_reserved

    def classify(self: MutationPathClassifier, path: str | None) -> bool:
        visited.add(path)
        return original(self, path)

    monkeypatch.setattr(MutationPathClassifier, "is_reserved", classify)
    plan = tracker.get_rollback_plan(num_turns=1)
    assert visited.isdisjoint(old)
    assert memory in visited and ordinary in visited
    assert plan.paths == {str(target)}
    assert [snap.path for snap in plan.recovery_snapshots] == [ordinary]
