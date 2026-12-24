# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Rollback selection across preview, confirmation and filesystem restore."""

from __future__ import annotations

from pathlib import Path

import pytest

from chrys.foundation.platform import get_platform
from chrys.service.mutations.types import FileSnapshot, RollbackExclusionReason, RollbackPlan
from tests.service.mutations.shell_capture import run_and_reopen


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
@pytest.mark.parametrize(
    ("requested", "projected"),
    [
        (None, {"src", "temp", "dst"}),
        (set(), set()),
        ({"dst"}, set()),
        ({"src"}, {"src"}),
        ({"src", "dst"}, {"src", "dst"}),
    ],
)
async def test_move_selection_after_reload(tmp_path: Path, requested: set[str] | None, projected: set[str]) -> None:
    root = tmp_path / "work"
    root.mkdir()
    src, dst = root / "src", root / "dst"
    src.write_bytes(b"unique")
    dst.write_bytes(b"old")
    tracker = await run_and_reopen(root, ("mv src temp", "mv temp dst"))
    preview = tracker.preview_rollback(tracker.get_rollback_plan(), hide_matched=True)
    only = None if requested is None else {str(root / name) for name in requested}
    blocked = {str(dst)} if requested == {"dst"} else set()
    if only is not None:
        assert preview.blocked_selection(only) == blocked

    plan = preview.for_confirmation(only, (), before_peer_check=preview)
    assert dict(plan.exclusions) == dict.fromkeys(blocked, RollbackExclusionReason.MOVE_POISONED)
    blobs = tracker.prepare_rollback(plan, only)
    assert blobs is not None
    expected = {str(root / name) for name in projected}
    assert {p for p, _ in tracker.projected_restores(plan, only, blobs)} == expected
    assert not src.exists() and dst.read_bytes() == b"unique"

    recovery = []
    rows = tracker.rollback_turns({1}, only, plan=plan, blob_contents=blobs, recovery_paths=recovery)
    assert {row.path for row in rows} == expected
    assert all(row.ok for row in rows)
    assert (src.read_bytes() if src.exists() else None) == (b"unique" if "src" in projected else None)
    assert dst.read_bytes() == (b"old" if "dst" in projected else b"unique")
    assert not (root / "temp").exists()
    assert [p.read_bytes() for folder in recovery for p in Path(folder).glob("[0-9]*")] == ([b"old"] if blocked else [])


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell")
async def test_hidden_intermediate_changed_after_projection(tmp_path: Path) -> None:
    root = tmp_path / "work"
    root.mkdir()
    src, temp, dst = root / "src", root / "temp", root / "dst"
    src.write_bytes(b"unique")
    tracker = await run_and_reopen(root, ("mv src temp", "mv temp dst"))
    only = {str(src), str(dst)}
    plan = tracker.get_rollback_plan()
    blobs = tracker.prepare_rollback(plan, only)
    assert blobs is not None
    assert {p for p, _ in tracker.projected_restores(plan, only, blobs)} == only

    temp.write_bytes(b"peer")
    results = tracker.restore_files(plan, only, blob_contents=blobs)
    assert {r.path: r.ok for r in results} == {str(src): True, str(dst): False}
    assert temp.read_bytes() == b"peer"
    assert dst.read_bytes() == src.read_bytes() == b"unique"


@pytest.mark.parametrize("only", [None, set(), {"target"}])
def test_export_only_alias_blocks_dependents_even_when_source_is_available(only: set[str] | None) -> None:
    source = FileSnapshot("source", 1, existed=True, content_hash="original")
    target = FileSnapshot("target", 1, existed=False)
    plan = RollbackPlan(
        entries=[("source", source), ("target", target)],
        aliases={"alias": "source"},
        matched_sources=frozenset({"source"}),
        move_sources={"target": ("source",)},
    )
    assert not plan.blocked_selection({"target"})
    assert plan.select({"target"}).guarded_backups() == []
    assert plan.select({"alias", "target"}).guarded_backups() == [source]

    confirmed = plan.for_confirmation(only, ("alias",), before_peer_check=plan)
    assert not confirmed.entries
    assert confirmed.recovery_snapshots == (source,)
    assert dict(confirmed.exclusions) == {
        "source": RollbackExclusionReason.UNVERIFIED_CONTENT,
        "target": RollbackExclusionReason.MOVE_POISONED,
    }


def test_hidden_sources_propagate_blocks_without_becoming_targets() -> None:
    plan = RollbackPlan(
        entries=[(name, FileSnapshot(name, 1, existed=True, content_hash=name)) for name in ("src", "mid", "dst")],
        aliases={"alias": "dst"},
        matched_sources=frozenset({"mid"}),
        move_sources={"dst": ("mid",), "mid": ("src",)},
    )
    assert plan.blocked_selection({"alias"}) == {"dst"}
    selection = plan.select({"src", "alias"})
    assert not selection.blocked_targets
    assert selection.targets == {"src", "dst"}
    assert selection.verify_only == {"mid"}
    assert [s.path for s in selection.guarded_backups()] == ["src", "dst"]
