# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for workflow-scoped Phase-4 spill catalogs and cross-catalog quota eviction."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from chrys.kernel import Content, Message
from chrys.service.agent_middleware.reminders.archive_pointer import ArchivePointerSource
from chrys.service.context.compaction.scoped import ScopedGroup
from chrys.service.context.compaction.spill import (
    CATALOG_FILE_NAME,
    CATALOG_RELATIVE_PATH,
    SpillQuota,
    catalog_path_for_read,
    dropped_turn_relative_path,
    reconcile_spill_storage,
    rollback_spill_records,
    sub_agent_dropped_turn_relative_path,
    workflow_dropped_turn_relative_path,
    write_spill_batch,
)


def _tool_group(
    group_id: str,
    calls: list[tuple[str, str, dict[str, object], object, dict[str, object] | None]],
) -> ScopedGroup:
    call_contents = [
        Content.from_function_call(call_id, tool, arguments=arguments)
        for call_id, tool, arguments, _result, _metadata in calls
    ]
    result_contents = [
        Content.from_function_result(call_id, result=result, additional_properties=metadata)
        for call_id, _tool, _arguments, result, metadata in calls
    ]
    return ScopedGroup(
        group_id,
        "tool_call",
        (Message("assistant", call_contents), Message("tool", result_contents)),
        True,
    )


def test_scoped_catalog_projections_and_archive_pointer_isolate_loop_nodes(tmp_path: Path) -> None:
    """TC-CTX-01: main session, workflow loop node A, and node B each see only their own 1 record while sharing quota."""
    quota = SpillQuota()
    node_a_dir = workflow_dropped_turn_relative_path("run-1", "coder_a", 1)
    node_b_dir = workflow_dropped_turn_relative_path("run-1", "reviewer_b", 1)

    res_main = write_spill_batch(
        tmp_path,
        quota,
        [_tool_group("main", [("m1", "read_file", {"path": "main.py"}, "main-out", None)])],
        record_dir=dropped_turn_relative_path(1),
        absolute_turn=1,
        round_number=1,
        session_id="s",
    )
    res_a = write_spill_batch(
        tmp_path,
        quota,
        [_tool_group("a1", [("a1", "read_file", {"path": "a.py"}, "a-out", None)])],
        record_dir=node_a_dir,
        absolute_turn=1,
        round_number=1,
        session_id="s",
    )
    res_b = write_spill_batch(
        tmp_path,
        quota,
        [_tool_group("b1", [("b1", "read_file", {"path": "b.py"}, "b-out", None)])],
        record_dir=node_b_dir,
        absolute_turn=1,
        round_number=1,
        session_id="s",
    )

    main_catalog = catalog_path_for_read(tmp_path, relative_path=CATALOG_RELATIVE_PATH)
    a_catalog_rel = node_a_dir.parent / CATALOG_FILE_NAME
    b_catalog_rel = node_b_dir.parent / CATALOG_FILE_NAME
    a_catalog = catalog_path_for_read(tmp_path, relative_path=a_catalog_rel)
    b_catalog = catalog_path_for_read(tmp_path, relative_path=b_catalog_rel)
    assert main_catalog is not None and main_catalog.is_file()
    assert a_catalog is not None and a_catalog.is_file()
    assert b_catalog is not None and b_catalog.is_file()

    # Each catalog file on disk contains ONLY its own owner's record.
    main_lines = [json.loads(line) for line in main_catalog.read_text(encoding="utf-8").splitlines() if line]
    a_lines = [json.loads(line) for line in a_catalog.read_text(encoding="utf-8").splitlines() if line]
    b_lines = [json.loads(line) for line in b_catalog.read_text(encoding="utf-8").splitlines() if line]
    assert len(main_lines) == 1 and main_lines[0]["relative_path"] == res_main.entries[0].relative_path
    assert len(a_lines) == 1 and a_lines[0]["relative_path"] == res_a.entries[0].relative_path
    assert len(b_lines) == 1 and b_lines[0]["relative_path"] == res_b.entries[0].relative_path

    # Shared SpillQuota accounts for the exact sum of all three records.
    expected_bytes = sum((tmp_path / res.entries[0].relative_path).stat().st_size for res in (res_main, res_a, res_b))
    assert quota.spent_bytes == expected_bytes

    # All three ArchivePointerSources count ONLY their own 1 record and point ONLY to their own catalog.
    pointer_main = ArchivePointerSource(
        session_root=tmp_path,
        file_read_available=True,
        spill_quota=quota,
        enabled=True,
    )
    pointer_a = ArchivePointerSource(
        session_root=tmp_path,
        file_read_available=True,
        spill_quota=quota,
        enabled=True,
        catalog_relative_path=a_catalog_rel,
    )
    pointer_b = ArchivePointerSource(
        session_root=tmp_path,
        file_read_available=True,
        spill_quota=quota,
        enabled=True,
        catalog_relative_path=b_catalog_rel,
    )
    pointer_main.capture_live()
    pointer_a.capture_live()
    pointer_b.capture_live()
    text_main = pointer_main.current_text()
    text_a = pointer_a.current_text()
    text_b = pointer_b.current_text()
    assert text_main is not None and "archived 1 record " in text_main and CATALOG_RELATIVE_PATH.as_posix() in text_main
    assert a_catalog_rel.as_posix() not in text_main and b_catalog_rel.as_posix() not in text_main
    assert text_a is not None and "archived 1 record " in text_a and a_catalog_rel.as_posix() in text_a
    assert CATALOG_RELATIVE_PATH.as_posix() not in text_a and b_catalog_rel.as_posix() not in text_a
    assert text_b is not None and "archived 1 record " in text_b and b_catalog_rel.as_posix() in text_b
    assert CATALOG_RELATIVE_PATH.as_posix() not in text_b and a_catalog_rel.as_posix() not in text_b

    # Reconciling into a fresh quota restores all 3 records and preserves 3-way isolation.
    fresh_quota = SpillQuota()
    reconciled = reconcile_spill_storage(tmp_path, fresh_quota)
    assert reconciled.live_record_count == 3
    assert fresh_quota.spent_bytes == expected_bytes
    assert fresh_quota.live_record_count() == 1
    assert fresh_quota.live_record_count(directory_prefix=node_a_dir.parent) == 1
    assert fresh_quota.live_record_count(directory_prefix=node_b_dir.parent) == 1


def test_workflow_spill_small_quota_eviction_and_safe_degradation(tmp_path: Path) -> None:
    """TC-CTX-02: tight SpillQuota evicts older workflow records cleanly and degrades without crashing."""
    quota = SpillQuota(limit_bytes=1_100)
    node_a_turn1 = workflow_dropped_turn_relative_path("run-q", "coder_a", 1)
    node_a_turn2 = workflow_dropped_turn_relative_path("run-q", "coder_a", 2)

    first = write_spill_batch(
        tmp_path,
        quota,
        [_tool_group("g1", [("c1", "execute", {"command": "one"}, "x" * 350, None)])],
        record_dir=node_a_turn1,
        absolute_turn=1,
        round_number=1,
        session_id="s",
    )
    assert first.entries[0].relative_path
    first_path = tmp_path / first.entries[0].relative_path
    assert first_path.is_file()

    # Second write exceeds 1,100 bytes total -> evicts first record via tombstone in workflow catalog.
    second = write_spill_batch(
        tmp_path,
        quota,
        [_tool_group("g2", [("c2", "execute", {"command": "two"}, "y" * 350, None)])],
        record_dir=node_a_turn2,
        absolute_turn=2,
        round_number=1,
        session_id="s",
    )
    assert not second.unexpected_io_failure
    assert first.entries[0].relative_path in second.evicted_relative_paths
    assert not first_path.exists()
    assert second.entries[0].relative_path
    assert quota.live_record_count(directory_prefix=node_a_turn1.parent) == 1
    assert quota.live_record_count() == 0

    # A single record larger than the entire session quota degrades cleanly with no_record_reason='quota'.
    oversized = write_spill_batch(
        tmp_path,
        quota,
        [_tool_group("g3", [("c3", "execute", {"command": "big"}, "z" * 2_000, None)])],
        record_dir=workflow_dropped_turn_relative_path("run-q", "coder_a", 3),
        absolute_turn=3,
        round_number=1,
        session_id="s",
    )
    assert not oversized.unexpected_io_failure
    assert oversized.entries[0].no_record_reason == "quota"
    # Workflow catalog stays readable for surviving records and main root catalog was never touched.
    assert not (tmp_path / CATALOG_RELATIVE_PATH).exists()
    wf_catalog_rel = node_a_turn1.parent / CATALOG_FILE_NAME
    assert (
        catalog_path_for_read(tmp_path, relative_path=wf_catalog_rel) is not None
        or quota.live_record_count(directory_prefix=node_a_turn1.parent) == 0
    )


def test_reconcile_spill_storage_maintains_workflow_catalogs_and_leaves_sub_agents_without_mirror(
    tmp_path: Path,
) -> None:
    """Sub-agent spills stay in the root catalog without mirror files; emptied workflow catalogs are unlinked."""
    quota = SpillQuota()
    sub_dir = sub_agent_dropped_turn_relative_path("coder", "scope-reconcile", 1)
    sub_result = write_spill_batch(
        tmp_path,
        quota,
        [_tool_group("r1", [("r1", "read_file", {"path": "x.py"}, "content", None)])],
        record_dir=sub_dir,
        absolute_turn=1,
        round_number=1,
        session_id="s",
    )
    assert len(sub_result.entries) == 1
    sub_catalog = tmp_path / sub_dir.parent / CATALOG_FILE_NAME
    assert not sub_catalog.exists()
    assert (tmp_path / CATALOG_RELATIVE_PATH).is_file()

    wf_dir = workflow_dropped_turn_relative_path("run-reconcile", "coder", 1, scope_id="s1")
    wf_result = write_spill_batch(
        tmp_path,
        quota,
        [_tool_group("w1", [("w1", "read_file", {"path": "y.py"}, "wf-content", None)])],
        record_dir=wf_dir,
        absolute_turn=1,
        round_number=1,
        session_id="s",
    )
    assert len(wf_result.entries) == 1
    wf_catalog_rel = wf_dir.parent / CATALOG_FILE_NAME
    wf_catalog = tmp_path / wf_catalog_rel
    assert wf_catalog.is_file()

    # Reconcile keeps the workflow catalog live and still creates no mirror catalog for sub_agents.
    reconcile_spill_storage(tmp_path, SpillQuota())
    assert not sub_catalog.exists()
    assert catalog_path_for_read(tmp_path, relative_path=wf_catalog_rel) == wf_catalog.resolve()

    # Empty the workflow catalog and reconcile: the dead workflow catalog file is unlinked.
    wf_catalog.write_text("", encoding="utf-8")
    reconcile_spill_storage(tmp_path, SpillQuota())
    assert not wf_catalog.exists()
    assert catalog_path_for_read(tmp_path, relative_path=wf_catalog_rel) is None


def test_reconcile_restores_global_chronological_eviction_order_across_catalogs(tmp_path: Path) -> None:
    """TC-CTX-02: Reloading main + workflow catalogs restores global chronological FIFO eviction order."""

    def _rec(call_id: str, body: str) -> ScopedGroup:
        return _tool_group(call_id, [(call_id, "read_file", {"path": f"{call_id}.txt"}, body, None)])

    # Scenario A: Workflow record written BEFORE Main session record -> reload -> eviction must drop older Workflow record!
    root_a = tmp_path / "scenario_a"
    root_a.mkdir()
    q_a = SpillQuota()
    wf_dir = workflow_dropped_turn_relative_path("run-1", "coder_scope", 1)
    wf_res = write_spill_batch(
        root_a,
        q_a,
        [_rec("wf-old", "W" * 600)],
        record_dir=wf_dir,
        absolute_turn=1,
        round_number=1,
        session_id="s",
    )
    main_res = write_spill_batch(
        root_a,
        q_a,
        [_rec("main-new", "M" * 600)],
        record_dir=dropped_turn_relative_path(1),
        absolute_turn=1,
        round_number=1,
        session_id="s",
    )
    assert len(wf_res.entries) == 1 and len(main_res.entries) == 1
    wf_path = wf_res.entries[0].relative_path
    main_path = main_res.entries[0].relative_path
    wf_size = (root_a / wf_path).stat().st_size
    main_size = (root_a / main_path).stat().st_size

    # Reload into a tight quota that fits ~2 records so writing a 3rd record evicts strictly the oldest (wf-old)!
    reloaded_a = SpillQuota(limit_bytes=wf_size + main_size + 100)
    reconcile_spill_storage(root_a, reloaded_a)
    ordered_a = [r.relative_path for r in reloaded_a.live_catalog_records()]
    assert ordered_a == [wf_path, main_path]

    third_res = write_spill_batch(
        root_a,
        reloaded_a,
        [_rec("main-third", "T" * 600)],
        record_dir=dropped_turn_relative_path(2),
        absolute_turn=2,
        round_number=1,
        session_id="s",
    )
    assert len(third_res.entries) == 1
    assert wf_path in third_res.evicted_relative_paths
    assert main_path not in third_res.evicted_relative_paths
    assert not (root_a / wf_path).exists()
    assert (root_a / main_path).is_file()

    # Scenario B: Lexicographically later workflow path 'zz_older' written BEFORE 'aa_newer' across runs -> reload -> evicts 'zz_older'!
    root_b = tmp_path / "scenario_b"
    root_b.mkdir()
    q_b = SpillQuota()
    zz_dir = workflow_dropped_turn_relative_path("run-zz", "zz_older", 1)
    aa_dir = workflow_dropped_turn_relative_path("run-aa", "aa_newer", 1)
    zz_res = write_spill_batch(
        root_b,
        q_b,
        [_rec("zz-old", "Z" * 600)],
        record_dir=zz_dir,
        absolute_turn=1,
        round_number=1,
        session_id="s",
    )
    aa_res = write_spill_batch(
        root_b,
        q_b,
        [_rec("aa-new", "A" * 600)],
        record_dir=aa_dir,
        absolute_turn=1,
        round_number=1,
        session_id="s",
    )
    zz_path = zz_res.entries[0].relative_path
    aa_path = aa_res.entries[0].relative_path
    zz_size = (root_b / zz_path).stat().st_size
    aa_size = (root_b / aa_path).stat().st_size

    reloaded_b = SpillQuota(limit_bytes=zz_size + aa_size + 100)
    reconcile_spill_storage(root_b, reloaded_b)
    ordered_b = [r.relative_path for r in reloaded_b.live_catalog_records()]
    assert ordered_b == [zz_path, aa_path]

    bb_res = write_spill_batch(
        root_b,
        reloaded_b,
        [_rec("bb-third", "B" * 600)],
        record_dir=workflow_dropped_turn_relative_path("run-bb", "bb_newest", 1),
        absolute_turn=1,
        round_number=1,
        session_id="s",
    )
    assert len(bb_res.entries) == 1
    assert zz_path in bb_res.evicted_relative_paths
    assert aa_path not in bb_res.evicted_relative_paths
    assert not (root_b / zz_path).exists()
    assert (root_b / aa_path).is_file()


def test_rollback_spill_records_keeps_quota_charged_until_failed_unlink_succeeds(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P3-1: A failed unlink hides the rolled-back record from live views without releasing its quota until deleted."""
    quota = SpillQuota()
    wf_dir = workflow_dropped_turn_relative_path("run-rb", "coder_rb", 1)
    res = write_spill_batch(
        tmp_path,
        quota,
        [_tool_group("rb1", [("rb1", "read_file", {"path": "x.py"}, "X" * 400, None)])],
        record_dir=wf_dir,
        absolute_turn=1,
        round_number=1,
        session_id="s",
    )
    rel_path = res.entries[0].relative_path
    file_path = tmp_path / rel_path
    size_on_disk = file_path.stat().st_size
    assert quota.spent_bytes == size_on_disk

    orig_unlink = Path.unlink
    fail_target = True

    def _flaky_unlink(self: Path, *args: object, **kwargs: object) -> None:
        if fail_target and self.resolve(strict=False) == file_path.resolve(strict=False):
            raise PermissionError("file temporarily locked")
        orig_unlink(self, *args, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(Path, "unlink", _flaky_unlink)
    removed = rollback_spill_records(
        tmp_path,
        quota,
        directory_prefix=wf_dir.parent,
        after_commit_seq=0,
    )
    # Failed unlink: record is hidden from live catalog/pointers, NOT reported removed, and bytes stay charged!
    assert removed == ()
    assert file_path.is_file()
    assert quota.live_record_count(directory_prefix=wf_dir.parent) == 0
    assert quota.catalog_records_under(wf_dir.parent) == ()
    assert not quota.is_record_available(rel_path)
    assert quota.spent_bytes == size_on_disk
    assert quota.pending_unlink_paths() == (rel_path,)

    # Once the file lock clears, a subsequent rollback/eviction drains pending unlinks and reclaims bytes!
    fail_target = False
    rollback_spill_records(
        tmp_path,
        quota,
        directory_prefix=wf_dir.parent,
        after_commit_seq=0,
    )
    assert not file_path.exists()
    assert quota.spent_bytes == 0
    assert quota.pending_unlink_paths() == ()


def test_write_spill_batch_drains_pending_unlinks_without_double_reserving_tight_quota(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P2: Draining pending unlinks inside _evict_until_reservable releases its probe reservation before write_spill_batch reserves."""
    wf_dir_1 = workflow_dropped_turn_relative_path("run-tight", "coder_tight", 1)
    wf_dir_2 = workflow_dropped_turn_relative_path("run-tight", "coder_tight", 2)

    # First measure one record's exact size so we can configure a tight quota that fits ONLY ONE copy (not two!).
    probe_dir = tmp_path / "probe"
    probe_dir.mkdir()
    probe_res = write_spill_batch(
        probe_dir,
        SpillQuota(),
        [_tool_group("p1", [("p1", "read_file", {"path": "a.py"}, "A" * 400, None)])],
        record_dir=wf_dir_1,
        absolute_turn=1,
        round_number=1,
        session_id="s",
    )
    one_record_size = (probe_dir / probe_res.entries[0].relative_path).stat().st_size

    # Tight quota: fits 1 record with tiny headroom (+32 bytes), strictly < 2 * one_record_size.
    root = tmp_path / "run"
    root.mkdir()
    limit_bytes = one_record_size + 32
    quota = SpillQuota(limit_bytes=limit_bytes)

    first = write_spill_batch(
        root,
        quota,
        [_tool_group("r1", [("r1", "read_file", {"path": "a.py"}, "A" * 400, None)])],
        record_dir=wf_dir_1,
        absolute_turn=1,
        round_number=1,
        session_id="s",
    )
    first_path = root / first.entries[0].relative_path
    assert first_path.is_file()
    assert quota.spent_bytes == first_path.stat().st_size

    orig_unlink = Path.unlink
    fail_target = True

    def _flaky_unlink(self: Path, *args: object, **kwargs: object) -> None:
        if fail_target and self.resolve(strict=False) == first_path.resolve(strict=False):
            raise PermissionError("locked during rollback")
        orig_unlink(self, *args, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(Path, "unlink", _flaky_unlink)
    removed = rollback_spill_records(
        root,
        quota,
        directory_prefix=wf_dir_1.parent,
        after_commit_seq=0,
    )
    assert removed == ()
    assert quota.pending_unlink_paths() == (first.entries[0].relative_path,)
    assert quota.spent_bytes == first_path.stat().st_size

    # Unlock the file and write a new same-sized record directly via write_spill_batch (NOT another rollback!).
    # _evict_until_reservable must drain the pending unlink and leave zero leaked reservation so the tight
    # quota accommodates the new record cleanly.
    fail_target = False
    second = write_spill_batch(
        root,
        quota,
        [_tool_group("r2", [("r2", "read_file", {"path": "b.py"}, "B" * 400, None)])],
        record_dir=wf_dir_2,
        absolute_turn=2,
        round_number=1,
        session_id="s",
    )
    assert not second.unexpected_io_failure
    assert second.entries[0].no_record_reason == ""
    assert second.entries[0].relative_path
    second_path = root / second.entries[0].relative_path
    assert second_path.is_file()
    assert not first_path.exists()
    assert quota.pending_unlink_paths() == ()
    second_size = second_path.stat().st_size
    assert quota.spent_bytes == second_size
    # Verify zero leaked reservation: the entire remaining headroom is still reservable and disable_storage succeeds.
    remaining = limit_bytes - second_size
    assert remaining >= 0
    assert quota.try_reserve(remaining) is True
    quota.release(remaining)
    quota.disable_storage()


def test_reconcile_preserves_per_catalog_fifo_replay_order_when_reappended_record_has_older_timestamp(
    tmp_path: Path,
) -> None:
    """P3-2: K-way merge never inverts within-catalog FIFO order when a re-appended record retains an older created_at."""
    quota = SpillQuota()
    res_a = write_spill_batch(
        tmp_path,
        quota,
        [_tool_group("a", [("a", "read_file", {"path": "a.txt"}, "A" * 500, None)])],
        record_dir=dropped_turn_relative_path(1),
        absolute_turn=1,
        round_number=1,
        session_id="s",
    )
    res_b = write_spill_batch(
        tmp_path,
        quota,
        [_tool_group("b", [("b", "read_file", {"path": "b.txt"}, "B" * 500, None)])],
        record_dir=dropped_turn_relative_path(2),
        absolute_turn=2,
        round_number=1,
        session_id="s",
    )
    wf_res = write_spill_batch(
        tmp_path,
        quota,
        [_tool_group("c", [("c", "read_file", {"path": "c.txt"}, "C" * 500, None)])],
        record_dir=workflow_dropped_turn_relative_path("run-fifo", "coder_fifo", 1),
        absolute_turn=1,
        round_number=1,
        session_id="s",
    )
    a_path = res_a.entries[0].relative_path
    b_path = res_b.entries[0].relative_path
    wf_path = wf_res.entries[0].relative_path

    # Simulate A being tombstoned and re-appended with its original (older) created_at after unlink failure.
    root_catalog = tmp_path / CATALOG_RELATIVE_PATH
    lines = [line for line in root_catalog.read_text(encoding="utf-8").splitlines() if line]
    rec_a_line = json.loads(lines[0])
    tombstone = {"record_id": rec_a_line["record_id"], "tombstone": True, "created_at": "2099-01-01T00:00:00+00:00"}
    lines.append(json.dumps(tombstone, sort_keys=True))
    lines.append(json.dumps(rec_a_line, sort_keys=True))
    root_catalog.write_text("\n".join(lines) + "\n", encoding="utf-8")

    reloaded = SpillQuota()
    reconcile_spill_storage(tmp_path, reloaded)
    ordered_paths = [r.relative_path for r in reloaded.live_catalog_records()]
    # Within root catalog, B MUST remain before A (matching single-catalog replay FIFO order),
    # and workflow record C (written after B) stays after B.
    assert ordered_paths.index(b_path) < ordered_paths.index(a_path)
    assert ordered_paths == [b_path, a_path, wf_path]


def test_workflow_dropped_turn_relative_path_bounds_long_unicode_node_names(tmp_path: Path) -> None:
    """P3-2: Long CJK node names + 32-hex scope_id stay within 255 UTF-8 bytes and remain collision-free."""
    scope_id = "a1b2c3d4e5f60718293a4b5c6d7e8f90"
    long_cjk_a = "循环代码审查节点" * 13 + "甲"  # > 300 UTF-8 bytes
    long_cjk_b = "循环代码审查节点" * 13 + "乙"
    long_run_id = "运行标识" * 30  # > 360 UTF-8 bytes

    path_a = workflow_dropped_turn_relative_path(long_run_id, long_cjk_a, 1, scope_id=scope_id)
    path_b = workflow_dropped_turn_relative_path(long_run_id, long_cjk_b, 1, scope_id=scope_id)

    for rel_path in (path_a, path_b):
        for part in rel_path.parts:
            assert len(part.encode("utf-8")) <= 255
        # Node directory keeps the unique scope_id suffix intact.
        assert rel_path.parts[3].endswith(f"_{scope_id}")
    assert path_a.parts[3] != path_b.parts[3]

    # Actually write a spill batch under the bounded path to verify filesystem creation succeeds.
    quota = SpillQuota()
    result = write_spill_batch(
        tmp_path,
        quota,
        [_tool_group("g1", [("c1", "read_file", {"path": "x.txt"}, "X" * 200, None)])],
        record_dir=path_a,
        absolute_turn=1,
        round_number=1,
        session_id="s-cjk",
    )
    assert len(result.entries) == 1
    assert (tmp_path / result.entries[0].relative_path).is_file()


def test_spill_quota_catalog_root_index_matches_full_scan_across_writes_reclaims_reconcile_and_exclusions(
    tmp_path: Path,
) -> None:
    """Catalog-root index stays exact across writes, exclusions, sub-directory queries, rollback, reconcile, and disable."""
    quota = SpillQuota()
    root_dir = dropped_turn_relative_path(1).parent
    node_a_dir = workflow_dropped_turn_relative_path("run-idx", "node_a", 1, scope_id="s1").parent
    node_b_dir = workflow_dropped_turn_relative_path("run-idx", "node_b", 1, scope_id="s2").parent

    res_main = write_spill_batch(
        tmp_path,
        quota,
        [_tool_group("m1", [("m1", "read_file", {"path": "m1.txt"}, "M" * 300, None)])],
        record_dir=dropped_turn_relative_path(1),
        absolute_turn=1,
        round_number=1,
        session_id="s-idx",
    )
    res_a1 = write_spill_batch(
        tmp_path,
        quota,
        [_tool_group("a1", [("a1", "read_file", {"path": "a1.txt"}, "A" * 300, None)])],
        record_dir=workflow_dropped_turn_relative_path("run-idx", "node_a", 1, scope_id="s1"),
        absolute_turn=1,
        round_number=1,
        session_id="s-idx",
    )
    node_a_checkpoint_seq = quota.commit_sequence()
    res_b1 = write_spill_batch(
        tmp_path,
        quota,
        [_tool_group("b1", [("b1", "read_file", {"path": "b1.txt"}, "B" * 300, None)])],
        record_dir=workflow_dropped_turn_relative_path("run-idx", "node_b", 1, scope_id="s2"),
        absolute_turn=1,
        round_number=1,
        session_id="s-idx",
    )
    res_a2 = write_spill_batch(
        tmp_path,
        quota,
        [_tool_group("a2", [("a2", "read_file", {"path": "a2.txt"}, "A" * 320, None)])],
        record_dir=workflow_dropped_turn_relative_path("run-idx", "node_a", 2, scope_id="s1"),
        absolute_turn=2,
        round_number=1,
        session_id="s-idx",
    )

    main_path = res_main.entries[0].relative_path
    a1_path = res_a1.entries[0].relative_path
    a2_path = res_a2.entries[0].relative_path
    b1_path = res_b1.entries[0].relative_path

    # Indexed catalog-root queries preserve exact per-node order without scanning unrelated nodes.
    assert [r.relative_path for r in quota.catalog_records_under(node_a_dir)] == [a1_path, a2_path]
    assert [r.relative_path for r in quota.catalog_records_under(node_b_dir)] == [b1_path]
    assert [r.relative_path for r in quota.catalog_records_under(root_dir)] == [main_path]
    # Deeper turn-level prefix still works via fallback.
    assert [
        r.relative_path
        for r in quota.catalog_records_under(workflow_dropped_turn_relative_path("run-idx", "node_a", 2, scope_id="s1"))
    ] == [a2_path]
    # Global FIFO order across root + workflow catalogs is preserved verbatim.
    assert [r.relative_path for r in quota.live_catalog_records()] == [main_path, a1_path, b1_path, a2_path]

    # live_record_count respects exclusions for indexed catalog roots and ignores exclusions from other roots.
    assert quota.live_record_count(directory_prefix=node_a_dir) == 2
    assert quota.live_record_count(directory_prefix=node_a_dir, excluded_relative_paths=(a2_path, b1_path)) == 1
    assert quota.live_record_count(directory_prefix=node_b_dir, excluded_relative_paths=(a2_path,)) == 1
    assert quota.live_record_count(directory_prefix=root_dir, excluded_relative_paths=(main_path,)) == 0

    # Rollback removes only the post-checkpoint record under node_a, leaving pre-checkpoint a1 and sibling b1 intact.
    rollback_spill_records(tmp_path, quota, directory_prefix=node_a_dir, after_commit_seq=node_a_checkpoint_seq)
    assert [r.relative_path for r in quota.catalog_records_under(node_a_dir)] == [a1_path]
    assert quota.live_record_count(directory_prefix=node_a_dir) == 1
    assert [r.relative_path for r in quota.live_catalog_records()] == [main_path, a1_path, b1_path]

    # Reconciling into a fresh SpillQuota rebuilds the catalog-root index identically.
    reloaded = SpillQuota()
    reconcile_spill_storage(tmp_path, reloaded)
    assert [r.relative_path for r in reloaded.catalog_records_under(node_a_dir)] == [a1_path]
    assert [r.relative_path for r in reloaded.catalog_records_under(node_b_dir)] == [b1_path]
    assert reloaded.live_record_count(directory_prefix=node_a_dir) == 1
    assert reloaded.live_record_count(directory_prefix=node_b_dir) == 1

    reloaded.disable_storage()
    assert reloaded.catalog_records_under(node_a_dir) == ()
    assert reloaded.live_record_count(directory_prefix=node_a_dir) == 0


def test_rollback_spill_records_tolerates_projection_io_error_and_fsyncs_directories(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P1-6: Projection rebuild OSError during rollback must not abort rollback; directories are fsynced."""
    import chrys.service.context.compaction.spill as spill_module

    quota = SpillQuota()
    turn_dir = workflow_dropped_turn_relative_path("run-rb-err", "coder", 1, scope_id="s1")
    node_dir = turn_dir.parent
    result = write_spill_batch(
        tmp_path,
        quota,
        [_tool_group("c1", [("c1", "read_file", {"path": "a.txt"}, "X" * 300, None)])],
        record_dir=turn_dir,
        absolute_turn=1,
        round_number=1,
        session_id="s-rb-err",
    )
    record_rel = result.entries[0].relative_path
    fsynced: list[set[Path]] = []

    def _boom(*_args: object, **_kwargs: object) -> None:
        raise OSError("manifest locked")

    def _spy_fsync(_root: Path, directories: object) -> None:
        fsynced.append(set(directories))  # type: ignore[arg-type]

    monkeypatch.setattr(spill_module, "_rebuild_manifest_projections", _boom)
    monkeypatch.setattr(spill_module, "_fsync_directory_chains", _spy_fsync)

    removed = rollback_spill_records(tmp_path, quota, directory_prefix=node_dir, after_commit_seq=0)
    assert removed == (record_rel,)
    assert not (tmp_path / record_rel).exists()
    assert quota.live_record_count(directory_prefix=node_dir) == 0
    assert fsynced and (tmp_path / turn_dir) in fsynced[0] and (tmp_path / node_dir) in fsynced[0]


def test_incremental_scoped_catalog_projections_do_not_scan_full_session_catalog(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P1-7: Incremental workflow/sub-agent spill writes and rollbacks must use indexed buckets, not live_catalog_records()."""
    quota = SpillQuota()
    write_spill_batch(
        tmp_path,
        quota,
        [_tool_group("m1", [("m1", "read_file", {"path": "m1.txt"}, "M" * 300, None)])],
        record_dir=dropped_turn_relative_path(1),
        absolute_turn=1,
        round_number=1,
        session_id="s-no-scan",
    )

    def _forbid_full_scan() -> tuple[object, ...]:
        raise AssertionError("incremental scoped catalog projection must not call live_catalog_records()")

    monkeypatch.setattr(quota, "live_catalog_records", _forbid_full_scan)

    wf_dir = workflow_dropped_turn_relative_path("run-scan", "coder", 1, scope_id="s1")
    write_spill_batch(
        tmp_path,
        quota,
        [_tool_group("w1", [("w1", "read_file", {"path": "w1.txt"}, "W" * 300, None)])],
        record_dir=wf_dir,
        absolute_turn=1,
        round_number=1,
        session_id="s-no-scan",
    )
    write_spill_batch(
        tmp_path,
        quota,
        [_tool_group("w2", [("w2", "read_file", {"path": "w2.txt"}, "W" * 300, None)])],
        record_dir=workflow_dropped_turn_relative_path("run-scan", "coder", 2, scope_id="s1"),
        absolute_turn=2,
        round_number=1,
        session_id="s-no-scan",
    )
    sub_dir = sub_agent_dropped_turn_relative_path("helper", "inv-1", 1)
    write_spill_batch(
        tmp_path,
        quota,
        [_tool_group("sa1", [("sa1", "read_file", {"path": "s1.txt"}, "S" * 300, None)])],
        record_dir=sub_dir,
        absolute_turn=1,
        round_number=1,
        session_id="s-no-scan",
    )
    assert not (tmp_path / sub_dir.parent / "catalog.jsonl").exists()

    rollback_spill_records(tmp_path, quota, directory_prefix=wf_dir.parent, after_commit_seq=0)
    assert not (tmp_path / wf_dir.parent / "catalog.jsonl").exists()


def test_validated_catalog_path_rejects_dotdot_segments_in_scoped_layout(tmp_path: Path) -> None:
    """P2-2: Scoped catalog path validation must reject '.' and '..' scope segments."""
    from chrys.service.context.compaction.spill import (
        _safe_dropped_directory_relative_path,
        _safe_record_directory_relative_path,
        _UnsafeCatalogPathError,
        _validated_catalog_path,
    )

    escaped_wf = Path("compactions/workflows/../../dropped/catalog.jsonl")
    escaped_sa = Path("compactions/sub_agents/./../dropped/catalog.jsonl")
    assert _safe_dropped_directory_relative_path(escaped_wf.parent) is False
    assert _safe_dropped_directory_relative_path(escaped_sa.parent) is False
    assert _safe_record_directory_relative_path(Path("compactions/workflows/../../dropped/turn001")) is False

    with pytest.raises(_UnsafeCatalogPathError):
        _validated_catalog_path(tmp_path.resolve(), relative_path=escaped_wf)
    with pytest.raises(_UnsafeCatalogPathError):
        _validated_catalog_path(tmp_path.resolve(), relative_path=escaped_sa)


def test_rollback_spill_records_removes_reused_record_id_at_new_path_after_eviction(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P3: Evicting an old record and reusing its 8-hex ID at another path must still roll back the new record."""
    from types import SimpleNamespace

    import chrys.service.context.compaction.spill as spill_module

    wf_dir_1 = workflow_dropped_turn_relative_path("run-reuse", "coder", 1, scope_id="s1")
    wf_dir_2 = workflow_dropped_turn_relative_path("run-reuse", "coder", 2, scope_id="s1")
    node_dir = wf_dir_1.parent

    # Measure record A (larger) and a smaller record so quota fits A+K or K+C+B,
    # making C evict A (freeing A's ID) and letting B reuse A's ID while K stays live.
    probe_dir = tmp_path / "probe"
    probe_dir.mkdir()
    probe_large = write_spill_batch(
        probe_dir,
        SpillQuota(),
        [_tool_group("pa", [("pa", "read_file", {"path": "a.py"}, "A" * 900, None)])],
        record_dir=wf_dir_1,
        absolute_turn=1,
        round_number=1,
        session_id="s-reuse",
    )
    probe_small = write_spill_batch(
        probe_dir,
        SpillQuota(),
        [_tool_group("pk", [("pk", "read_file", {"path": "k.py"}, "K" * 150, None)])],
        record_dir=wf_dir_1,
        absolute_turn=1,
        round_number=2,
        session_id="s-reuse",
    )
    large_size = (probe_dir / probe_large.entries[0].relative_path).stat().st_size
    small_size = (probe_dir / probe_small.entries[0].relative_path).stat().st_size
    assert small_size * 3 <= large_size + small_size

    root = tmp_path / "run"
    root.mkdir()
    # Fits A + K (and K + C + B after A is evicted), but NOT A + K + C.
    quota = SpillQuota(limit_bytes=large_size + small_size + 32)
    assert quota._limit_bytes < large_size + small_size * 2

    # Fixed UUID sequence: A='aaaaaaaa', K='bbbbbbbb', C='cccccccc' (evicts A), B='aaaaaaaa' (reuses A's ID).
    fixed_ids = iter(["aaaaaaaa", "bbbbbbbb", "cccccccc", "aaaaaaaa"])
    monkeypatch.setattr(spill_module, "uuid4", lambda: SimpleNamespace(hex=next(fixed_ids) + "0" * 24))

    res_a = write_spill_batch(
        root,
        quota,
        [_tool_group("a1", [("a1", "read_file", {"path": "a.py"}, "A" * 900, None)])],
        record_dir=wf_dir_1,
        absolute_turn=1,
        round_number=1,
        session_id="s-reuse",
    )
    res_k = write_spill_batch(
        root,
        quota,
        [_tool_group("k1", [("k1", "read_file", {"path": "k.py"}, "K" * 150, None)])],
        record_dir=wf_dir_1,
        absolute_turn=1,
        round_number=2,
        session_id="s-reuse",
    )
    assert res_a.entries[0].record_id == "aaaaaaaa"
    assert res_k.entries[0].record_id == "bbbbbbbb"

    # Capture the O(1) monotonic commit sequence, as LoopNodeSession.acquire() does.
    checkpoint_seq = quota.commit_sequence()
    assert checkpoint_seq == 2

    # First post-checkpoint write C evicts A (oldest FIFO), freeing 'aaaaaaaa' from the live catalog.
    res_c = write_spill_batch(
        root,
        quota,
        [_tool_group("c1", [("c1", "read_file", {"path": "c.py"}, "C" * 150, None)])],
        record_dir=wf_dir_2,
        absolute_turn=2,
        round_number=1,
        session_id="s-reuse",
    )
    path_a = res_a.entries[0].relative_path
    path_k = res_k.entries[0].relative_path
    path_c = res_c.entries[0].relative_path
    assert path_a in res_c.evicted_relative_paths
    assert not (root / path_a).exists()

    # Second post-checkpoint write B reuses 'aaaaaaaa' at a new path in turn 2 while K stays live.
    res_b = write_spill_batch(
        root,
        quota,
        [_tool_group("b1", [("b1", "read_file", {"path": "b.py"}, "B" * 150, None)])],
        record_dir=wf_dir_2,
        absolute_turn=2,
        round_number=2,
        session_id="s-reuse",
    )
    path_b = res_b.entries[0].relative_path
    assert res_b.entries[0].record_id == "aaaaaaaa"
    assert path_b != path_a
    assert (root / path_b).is_file()
    assert (root / path_k).is_file()

    # Rollback must delete C and B (despite B reusing A's record_id) while keeping pre-checkpoint K intact.
    removed = rollback_spill_records(root, quota, directory_prefix=node_dir, after_commit_seq=checkpoint_seq)
    assert removed == (path_c, path_b)
    assert not (root / path_c).exists()
    assert not (root / path_b).exists()
    assert (root / path_k).is_file()
    assert [r.relative_path for r in quota.catalog_records_under(node_dir)] == [path_k]
    assert quota.spent_bytes == (root / path_k).stat().st_size


def test_rollback_spill_records_rebuilds_projections_and_fsyncs_when_later_tombstone_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P3: A mid-loop tombstone OSError must still rebuild projections and fsync already-deleted directories."""
    import chrys.service.context.compaction.spill as spill_module

    quota = SpillQuota()
    turn_dir = workflow_dropped_turn_relative_path("run-partial-rb", "coder", 1, scope_id="s1")
    node_dir = turn_dir.parent
    res1 = write_spill_batch(
        tmp_path,
        quota,
        [_tool_group("r1", [("r1", "read_file", {"path": "a.txt"}, "A" * 300, None)])],
        record_dir=turn_dir,
        absolute_turn=1,
        round_number=1,
        session_id="s-partial-rb",
    )
    res2 = write_spill_batch(
        tmp_path,
        quota,
        [_tool_group("r2", [("r2", "read_file", {"path": "b.txt"}, "B" * 300, None)])],
        record_dir=turn_dir,
        absolute_turn=1,
        round_number=2,
        session_id="s-partial-rb",
    )
    path1 = res1.entries[0].relative_path
    path2 = res2.entries[0].relative_path

    orig_append = spill_module._append_catalog_line_for
    tombstone_calls = 0
    fsynced: list[set[Path]] = []

    def _fail_second_tombstone(root: Path, payload: dict[str, object], relative_path: str) -> None:
        nonlocal tombstone_calls
        if payload.get("tombstone") is True:
            tombstone_calls += 1
            if tombstone_calls == 2:
                raise OSError("disk full on second tombstone")
        orig_append(root, payload, relative_path)

    def _spy_fsync(_root: Path, directories: object) -> None:
        fsynced.append(set(directories))  # type: ignore[arg-type]

    monkeypatch.setattr(spill_module, "_append_catalog_line_for", _fail_second_tombstone)
    monkeypatch.setattr(spill_module, "_fsync_directory_chains", _spy_fsync)

    with pytest.raises(OSError, match="disk full on second tombstone"):
        rollback_spill_records(tmp_path, quota, directory_prefix=node_dir, after_commit_seq=0)

    # First record was deleted; its projection and directory durability must still be flushed in finally.
    assert not (tmp_path / path1).exists()
    assert (tmp_path / path2).is_file()
    manifest_text = (tmp_path / turn_dir / "manifest.md").read_text(encoding="utf-8")
    assert Path(path1).name not in manifest_text
    assert Path(path2).name in manifest_text
    assert fsynced and (tmp_path / turn_dir) in fsynced[0] and (tmp_path / node_dir) in fsynced[0]


def test_commit_sequence_stays_monotonic_across_disable_and_reinitialize(tmp_path: Path) -> None:
    """SpillQuota commit sequences stay monotonic even after disable_storage() and re-reconciliation."""
    quota = SpillQuota()
    turn_dir = workflow_dropped_turn_relative_path("run-seq", "coder", 1, scope_id="s1")
    node_dir = turn_dir.parent

    assert quota.commit_sequence() == 0
    write_spill_batch(
        tmp_path,
        quota,
        [_tool_group("s1", [("s1", "read_file", {"path": "a.txt"}, "A" * 300, None)])],
        record_dir=turn_dir,
        absolute_turn=1,
        round_number=1,
        session_id="s-seq",
    )
    seq_after_first = quota.commit_sequence()
    assert seq_after_first == 1

    quota.disable_storage()
    assert quota.commit_sequence() == seq_after_first

    reconcile_spill_storage(tmp_path, quota)
    assert quota.commit_sequence() > seq_after_first
    assert len(quota.catalog_records_under(node_dir, after_commit_seq=seq_after_first)) == 1
    assert quota.catalog_records_under(node_dir, after_commit_seq=quota.commit_sequence()) == ()
