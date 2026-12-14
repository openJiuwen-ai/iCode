# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Permission decisions do bounded filesystem work and never retain stale path identities."""

from collections import Counter
from pathlib import Path

import pytest

from chrys.foundation.sandbox.process import policy
from chrys.foundation.sandbox.process.runtime import confine
from tests.support.symlinks import symlink_or_skip


def test_one_floor_decision_does_not_restat_the_candidate_for_each_protected_root(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    candidate = tmp_path / "candidate"
    candidate.mkdir()
    protected = [tmp_path / f"protected-{i}" for i in range(64)]
    for path in protected:
        path.mkdir()
    monkeypatch.setattr(policy, "floor", lambda extra=(): [str(p) for p in protected])
    counts: Counter[str] = Counter()
    original_stat, original_lstat = confine.os.stat, confine.os.lstat

    def stat(path, *args, **kwargs):
        if str(path) == str(candidate):
            counts["stat"] += 1
        if str(path) == str(tmp_path):
            counts["parent"] += 1
        return original_stat(path, *args, **kwargs)

    def lstat(path, *args, **kwargs):
        if str(path) == str(candidate):
            counts["lstat"] += 1
        return original_lstat(path, *args, **kwargs)

    monkeypatch.setattr(confine.os, "stat", stat)
    monkeypatch.setattr(confine.os, "lstat", lstat)
    assert not policy.is_protected(str(candidate))
    assert counts["stat"] == counts["parent"] == 1, counts
    assert counts["lstat"] <= 1, counts


def test_a_new_decision_observes_a_retargeted_symlink(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    safe, secret = tmp_path / "safe", tmp_path / "secret"
    safe.mkdir()
    secret.mkdir()
    alias = tmp_path / "alias"
    symlink_or_skip(alias, safe)
    monkeypatch.setattr(policy, "floor", lambda extra=(): [str(secret)])
    assert not policy.is_protected(str(alias))
    alias.unlink()
    symlink_or_skip(alias, secret)
    assert policy.is_protected(str(alias))
    assert policy.is_protected(str(alias / "not-created-yet"))
    assert policy.is_protected(str(tmp_path))


def test_inode_aliases_still_overlap_in_both_directions(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    protected = tmp_path / "protected"
    protected.write_text("secret")
    alias = tmp_path / "alias"
    alias.hardlink_to(protected)
    monkeypatch.setattr(policy, "floor", lambda extra=(): [str(protected)])
    assert policy.is_protected(str(alias))
    monkeypatch.setattr(policy, "floor", lambda extra=(): [str(alias)])
    assert policy.is_protected(str(protected))


def test_child_allow_rechecks_a_floor_symlink_on_the_next_decision(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(policy, "_frozen_home", [])
    monkeypatch.setenv("HOME", str(tmp_path))
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    config = tmp_path / ".chrys"
    config.mkdir()
    assert str(workspace) in policy.child_allow(config, [str(workspace)])
    symlink_or_skip(tmp_path / ".ssh", workspace)
    assert str(workspace) not in policy.child_allow(config, [str(workspace)])


def test_batch_path_decisions_keep_single_pair_semantics(tmp_path: Path) -> None:
    root = tmp_path / "Root"
    (root / "inside").mkdir(parents=True)
    sibling = tmp_path / "sibling"
    sibling.mkdir()
    alias = tmp_path / "alias"
    symlink_or_skip(alias, root)
    paths = [root, root / "inside", root / "missing", sibling, alias, alias / "inside", tmp_path, tmp_path / "ROOT"]
    checks = confine.PathRelations()
    for a in paths:
        for b in paths:
            assert checks.same_or_nested(str(a), str(b)) == confine.same_or_nested(str(a), str(b)), (a, b)


def test_shared_ancestors_are_scanned_once_per_decision(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    base = tmp_path.resolve()
    monkeypatch.setattr(policy, "is_private", lambda p: Path(p).is_relative_to(base))
    paths = [str(base / folder / f"file-{i}") for folder in ("a", "b") for i in range(10)]
    project = base / "package.json"
    original = policy.os.path.isfile
    probes = 0

    def is_file(path):
        nonlocal probes
        if path == str(project):
            probes += 1
        return original(path)

    monkeypatch.setattr(policy.os.path, "isfile", is_file)
    assert policy.ancestor_configs(paths) == []
    assert probes == 1
    project.write_text("{}", encoding="utf-8")
    assert policy.ancestor_configs(paths) == [str(project)]
    assert probes == 2


@pytest.mark.parametrize("alternate", ["CAFÉ", "Cafe\u0301"])
def test_alternate_directory_spelling_requires_matching_identity(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, alternate: str
) -> None:
    root = tmp_path / "Café"
    root.mkdir()
    other = tmp_path / "other"
    other.mkdir()
    alias = f"/project/{alternate}"
    candidate = f"{alias}/missing/file.txt"
    # Exercise both kinds of macOS volumes without depending on the CI disk.
    monkeypatch.setattr(confine, "PLATFORM", "macos")
    lstat = confine.os.lstat
    spelling = {"/project/Café": root, alias: root}

    def lookup(path, *args, **kwargs):
        return lstat(spelling.get(path, path), *args, **kwargs)

    monkeypatch.setattr(confine.os, "lstat", lookup)
    assert confine.matching_root(candidate, "/project/Café") == alias
    assert confine.is_within(candidate, "/project/Café")
    spelling[alias] = other
    assert not confine.is_within(candidate, "/project/Café")
    assert not confine.is_within("/project/Caféteria", "/project/Café")
