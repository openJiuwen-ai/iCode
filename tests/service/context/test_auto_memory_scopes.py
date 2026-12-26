# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Auto Memory path ownership, Git/non-Git directory scopes and reference discovery."""

from __future__ import annotations

import asyncio
import contextlib
import os
import subprocess
import sys
import threading
import time
from collections.abc import Callable
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import create_autospec

import pytest

from chrys.foundation import auto_memory_paths as auto_memory_paths_module
from chrys.foundation.auto_memory_paths import (
    auto_memory_global_dir,
    auto_memory_index_path,
    auto_memory_project_dir,
    auto_memory_root,
    is_reserved_auto_memory_path,
)
from chrys.foundation.config.settings import Settings
from chrys.foundation.platform import get_platform
from chrys.foundation.platform.files import directory_ignores_case
from chrys.foundation.util.git_env import isolated_git_env
from chrys.service.context import auto_memory as auto_memory_module
from chrys.service.context.auto_memory import (
    _canonical_directory,
    _discover_workspace_scopes,
    _parse_common_dir,
    _workspace_candidates,
    directory_scope_id,
    workspace_scope_id,
)
from tests.service.context._auto_memory_helpers import (
    _isolate_git_home,
    _patch_module_os,
    _prepare,
    _workspace_scope,
    _write_bytes,
    _write_index,
)
from tests.support.symlinks import symlink_or_skip


def _run_git(repo: Path, *args: str) -> str:
    result = subprocess.run(
        ["git", *args],
        cwd=repo,
        env=isolated_git_env(None),
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        check=True,
    )
    return result.stdout.strip()


def test_reserved_auto_memory_path_matches_whole_components_only(tmp_path: Path) -> None:
    root = auto_memory_root()
    assert root == get_platform().config_dir / "memory"
    assert not is_reserved_auto_memory_path(root.parent / "auto-memory" / "global" / "MEMORY.md")
    assert is_reserved_auto_memory_path(root)
    assert is_reserved_auto_memory_path(root / "global" / "MEMORY.md")
    assert is_reserved_auto_memory_path(root / "projects" / "abc" / "topic.md")
    assert not is_reserved_auto_memory_path(f"{root}-old")
    assert not is_reserved_auto_memory_path(Path(f"{root}-old") / "MEMORY.md")
    assert not is_reserved_auto_memory_path(tmp_path / "memory" / "MEMORY.md")
    assert not is_reserved_auto_memory_path("memory/MEMORY.md")


def test_reserved_auto_memory_case_variant_follows_real_volume_identity(tmp_path: Path) -> None:
    config_dir = get_platform().config_dir
    config_dir.mkdir(parents=True, exist_ok=True)
    topic = auto_memory_global_dir() / "topic.md"
    _write_bytes(topic, b"topic\n")
    variant = config_dir / "Memory"
    expected = directory_ignores_case(str(config_dir))
    assert is_reserved_auto_memory_path(variant) is expected
    assert is_reserved_auto_memory_path(variant / "global" / "topic.md") is expected
    assert is_reserved_auto_memory_path(auto_memory_root() / "global" / "topic.md")
    assert not is_reserved_auto_memory_path(config_dir / "memory-backup" / "topic.md")
    if not expected:
        # A case-sensitive volume keeps an independently created sibling ordinary.
        assert not variant.exists()
        assert not is_reserved_auto_memory_path(variant / "global" / "NEW.md")


def test_reserved_auto_memory_missing_root_respects_parent_case_sensitivity(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    config_dir = get_platform().config_dir
    config_dir.mkdir(parents=True, exist_ok=True)
    root = auto_memory_root()
    assert not root.exists()
    variant = config_dir / "MEMORY" / "global" / "MEMORY.md"
    monkeypatch.setattr(auto_memory_paths_module, "directory_ignores_case", lambda _path: False)
    assert not is_reserved_auto_memory_path(variant)
    assert is_reserved_auto_memory_path(root / "global" / "MEMORY.md")
    monkeypatch.setattr(auto_memory_paths_module, "directory_ignores_case", lambda _path: True)
    assert is_reserved_auto_memory_path(variant)


def test_reserved_auto_memory_case_variant_distinct_inode_is_ordinary(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    config_dir = get_platform().config_dir
    root = auto_memory_root()
    (root / "global").mkdir(parents=True, exist_ok=True)
    variant = config_dir / "Memory"
    _patch_module_os(monkeypatch, auto_memory_paths_module, samefile=lambda _first, _second: False)
    assert not is_reserved_auto_memory_path(variant)
    assert not is_reserved_auto_memory_path(variant / "global" / "MEMORY.md")
    assert is_reserved_auto_memory_path(root / "global" / "MEMORY.md")


@pytest.mark.skipif(get_platform().is_windows, reason="non-Windows component spelling rule")
def test_reserved_auto_memory_unicode_alias_uses_samefile_and_keeps_distinct_inode_ordinary(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    composed = tmp_path / "Café"
    config_dir = composed / "config"
    _write_bytes(auto_memory_index_path(auto_memory_global_dir(config_dir)), b"topic\n")
    decomposed_config = tmp_path / "Cafe\u0301" / "config"
    candidate = decomposed_config / "memory" / "global" / "topic.md"
    alias_same = False
    if os.path.exists(decomposed_config):
        try:
            alias_same = os.path.samefile(composed, decomposed_config.parent)
        except OSError:
            alias_same = False
    if alias_same:
        assert is_reserved_auto_memory_path(candidate, config_dir=config_dir)
        _patch_module_os(monkeypatch, auto_memory_paths_module, samefile=lambda _left, _right: False)
        assert not is_reserved_auto_memory_path(candidate, config_dir=config_dir)
    else:
        assert not is_reserved_auto_memory_path(candidate, config_dir=config_dir)
        decomposed_config.mkdir(parents=True)
        assert os.path.samefile(decomposed_config, decomposed_config)
        assert not is_reserved_auto_memory_path(candidate, config_dir=config_dir)


@pytest.mark.skipif(get_platform().is_windows, reason="non-Windows component spelling rule")
def test_reserved_auto_memory_missing_root_unicode_uses_parent_normalization(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    config_dir = tmp_path / "Café" / "config"
    config_dir.mkdir(parents=True)
    assert not auto_memory_root(config_dir).exists()
    candidate = tmp_path / "Cafe\u0301" / "config" / "memory" / "global" / "MEMORY.md"
    candidate_parent = tmp_path / "Cafe\u0301" / "config"
    if os.path.isdir(candidate_parent):
        assert is_reserved_auto_memory_path(candidate, config_dir=config_dir)
        _patch_module_os(monkeypatch, auto_memory_paths_module, samefile=lambda _left, _right: False)
        assert not is_reserved_auto_memory_path(candidate, config_dir=config_dir)
    else:
        monkeypatch.setattr(auto_memory_paths_module, "directory_normalizes_unicode", lambda _path: False)
        assert not is_reserved_auto_memory_path(candidate, config_dir=config_dir)
        monkeypatch.setattr(auto_memory_paths_module, "directory_normalizes_unicode", lambda _path: True)
        assert is_reserved_auto_memory_path(candidate, config_dir=config_dir)


@pytest.mark.skipif(get_platform().is_windows, reason="non-Windows component spelling rule")
def test_reserved_auto_memory_missing_root_and_parent_uses_volume_normalization(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    config_dir = tmp_path / "Café" / "missing" / "config"
    candidate = tmp_path / "Cafe\u0301" / "missing" / "config" / "memory" / "global" / "MEMORY.md"
    assert not config_dir.exists()
    monkeypatch.setattr(auto_memory_paths_module, "directory_normalizes_unicode", lambda _path: False)
    assert not is_reserved_auto_memory_path(candidate, config_dir=config_dir)
    monkeypatch.setattr(auto_memory_paths_module, "directory_normalizes_unicode", lambda _path: True)
    assert is_reserved_auto_memory_path(candidate, config_dir=config_dir)


@pytest.mark.skipif(get_platform().is_windows, reason="non-Windows component spelling rule")
def test_reserved_auto_memory_missing_root_checks_parent_identity_before_leaf_case(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    config_dir = tmp_path / "Café" / "config"
    config_dir.mkdir(parents=True)
    candidate_parent = tmp_path / "Cafe\u0301" / "config"
    candidate_parent.mkdir(parents=True, exist_ok=True)
    assert not auto_memory_root(config_dir).exists()
    candidate = candidate_parent / "MEMORY" / "global" / "MEMORY.md"

    calls: list[tuple[str, str]] = []
    original_samefile = auto_memory_paths_module.os.path.samefile

    def spy(left: str, right: str) -> bool:
        calls.append((left, right))
        return original_samefile(left, right)

    _patch_module_os(monkeypatch, auto_memory_paths_module, samefile=spy)
    monkeypatch.setattr(auto_memory_paths_module, "directory_ignores_case", lambda _path: True)
    assert is_reserved_auto_memory_path(candidate, config_dir=config_dir) is original_samefile(
        candidate_parent, config_dir
    )
    assert calls and Path(calls[0][0]) == candidate_parent and Path(calls[0][1]) == config_dir

    _patch_module_os(monkeypatch, auto_memory_paths_module, samefile=lambda _left, _right: False)
    assert not is_reserved_auto_memory_path(candidate, config_dir=config_dir)
    _patch_module_os(monkeypatch, auto_memory_paths_module, samefile=lambda _left, _right: True)
    monkeypatch.setattr(auto_memory_paths_module, "directory_ignores_case", lambda _path: False)
    assert not is_reserved_auto_memory_path(candidate, config_dir=config_dir)
    monkeypatch.setattr(auto_memory_paths_module, "directory_ignores_case", lambda _path: True)
    assert is_reserved_auto_memory_path(candidate, config_dir=config_dir)


def test_windows_case_variant_uses_directory_sensitivity_instead_of_normcase(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    config_dir = get_platform().config_dir
    config_dir.mkdir(parents=True, exist_ok=True)
    root = auto_memory_root()
    assert not root.exists()
    variant = config_dir / "Memory" / "global" / "MEMORY.md"
    platform_info = SimpleNamespace(is_windows=True, config_dir=config_dir, logical_config_dir=None)
    monkeypatch.setattr(auto_memory_paths_module, "get_platform", lambda: platform_info)
    monkeypatch.setattr(auto_memory_paths_module, "directory_ignores_case", lambda _path: False)
    assert not is_reserved_auto_memory_path(variant)
    assert not is_reserved_auto_memory_path(variant.with_name("MEMORY.md"))
    assert is_reserved_auto_memory_path(root / "global" / "MEMORY.md")
    monkeypatch.setattr(auto_memory_paths_module, "directory_ignores_case", lambda _path: True)
    assert is_reserved_auto_memory_path(variant)
    monkeypatch.setattr(auto_memory_paths_module, "directory_ignores_case", lambda _path: False)
    (root / "global").mkdir(parents=True, exist_ok=True)
    _patch_module_os(monkeypatch, auto_memory_paths_module, samefile=lambda _first, _second: False)
    assert not is_reserved_auto_memory_path(config_dir / "Memory")
    assert is_reserved_auto_memory_path(root / "global" / "MEMORY.md")


def test_ordinary_lookalike_paths_never_probe_the_filesystem(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    def fail_ignores_case(path: str) -> bool:
        raise AssertionError("ordinary paths must stay lexical")

    def fail_root_identity(candidate_prefix: str, root: str) -> bool:
        raise AssertionError("ordinary paths must stay lexical")

    monkeypatch.setattr(auto_memory_paths_module, "directory_ignores_case", fail_ignores_case)
    monkeypatch.setattr(auto_memory_paths_module, "_same_memory_root_identity", fail_root_identity)
    assert not is_reserved_auto_memory_path(tmp_path / "memory" / "MEMORY.md")
    assert not is_reserved_auto_memory_path(auto_memory_root().with_name("Memory-backup") / "MEMORY.md")
    assert is_reserved_auto_memory_path(auto_memory_root() / "global" / "MEMORY.md")


async def test_directory_scope_checks_git_entry_after_canonicalizing_symlink(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    (repo / ".git").mkdir(parents=True)
    inside_repo = repo / "source"
    inside_repo.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    link_to_outside = repo / "link-out"
    symlink_or_skip(link_to_outside, outside)
    link_to_repo = tmp_path / "link-in"
    symlink_or_skip(link_to_repo, inside_repo)

    assert auto_memory_module._resolve_directory_scope(str(link_to_outside), allow_git_entry=False) == (
        directory_scope_id(_canonical_directory(outside))
    )
    assert auto_memory_module._resolve_directory_scope(str(link_to_repo), allow_git_entry=False) is None


async def test_git_scope_matches_repo_subdir_and_worktree_but_isolates_clone_and_external_git_dir(
    git_repo_factory, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _isolate_git_home(monkeypatch, tmp_path)
    repo = git_repo_factory(tmp_path / "repo")
    subdir = repo / "nested" / "dir"
    subdir.mkdir(parents=True)
    worktree = tmp_path / "worktree"
    _run_git(repo, "worktree", "add", "-b", "auto-memory-test", str(worktree))
    clone = tmp_path / "clone"
    _run_git(tmp_path, "clone", str(repo), str(clone))

    base_scope = await auto_memory_module._discover_workspace_scope(str(repo))
    assert base_scope is not None
    assert await auto_memory_module._discover_workspace_scope(str(subdir)) == base_scope
    assert await auto_memory_module._discover_workspace_scope(str(worktree)) == base_scope
    assert await auto_memory_module._discover_workspace_scope(str(clone)) not in (None, base_scope)

    other = git_repo_factory(tmp_path / "other")
    monkeypatch.setenv("GIT_DIR", str(other / ".git"))
    assert await auto_memory_module._discover_workspace_scope(str(repo)) == base_scope


async def test_git_scope_handles_non_repo_missing_and_bad_paths(tmp_path: Path) -> None:
    plain = tmp_path / "plain"
    plain.mkdir()
    plain_scope = await auto_memory_module._discover_workspace_scope(str(plain))
    assert plain_scope == directory_scope_id(_canonical_directory(plain))
    assert await auto_memory_module._discover_workspace_scope(str(tmp_path / "missing")) is None
    assert await auto_memory_module._discover_workspace_scope("bad\x00path") is None
    assert await auto_memory_module._discover_workspace_scope("bad\udcffpath") is None
    assert await auto_memory_module._discover_workspace_scope("") is None


async def test_plain_directory_scope_is_isolated_by_real_directory_and_domain(tmp_path: Path) -> None:
    first = tmp_path / "first"
    second = tmp_path / "second"
    first.mkdir()
    second.mkdir()
    first_scope = await auto_memory_module._discover_workspace_scope(str(first))
    assert first_scope is not None
    assert first_scope == await auto_memory_module._discover_workspace_scope(str(first / "."))
    assert first_scope == directory_scope_id(_canonical_directory(first))
    assert first_scope != workspace_scope_id(_canonical_directory(first))
    assert first_scope != await auto_memory_module._discover_workspace_scope(str(second))


def _managed_git_adapter(
    context_factory: Callable[[], contextlib.AbstractAsyncContextManager[object]],
):
    """Adapt a no-arg subprocess context factory to the exact production Git call."""

    @contextlib.asynccontextmanager
    async def adapter(
        executable: str,
        change_dir_flag: str,
        cwd: str,
        subcommand: str,
        work_tree_flag: str,
        common_dir_flag: str,
        *,
        stdin: int | None = None,
        stdout: int | None = None,
        stderr: int | None = None,
        env: dict[str, str] | None = None,
        creationflags: int = 0,
        startupinfo: object | None = None,
    ):
        async with context_factory() as proc:
            yield proc

    return adapter


def _fake_git_context(*, returncode: int, stdout: bytes = b"", stderr: bytes = b""):
    stdout_bytes = stdout
    stderr_bytes = stderr

    @contextlib.asynccontextmanager
    async def context():
        class Proc:
            def __init__(self) -> None:
                self.returncode = returncode

            async def communicate(self) -> tuple[bytes, bytes]:
                return stdout_bytes, stderr_bytes

        yield Proc()

    return _managed_git_adapter(context)


@pytest.mark.parametrize(
    "stderr",
    [
        b"fatal: not a git repository (or any of the parent directories): .git\n",
        b"fatal: not a git repository (or any of the parent directories): .git\r\n",
    ],
)
async def test_exact_non_repo_error_falls_back_to_directory_scope(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, stderr: bytes
) -> None:
    plain = tmp_path / "plain"
    plain.mkdir()
    monkeypatch.setattr(auto_memory_module, "managed_subprocess", _fake_git_context(returncode=128, stderr=stderr))
    assert await auto_memory_module._discover_workspace_scope(str(plain)) == directory_scope_id(
        _canonical_directory(plain)
    )


@pytest.mark.parametrize(
    "stderr",
    [
        b"fatal: not a git repository (or any parent up to mount point /Volumes/Work)\nStopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).\n",
        b"fatal: not a git repository (or any parent up to mount point /Volumes/Work)\r\nStopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).\r\n",
        b"fatal: not a git repository (or any parent up to mount point /)\nStopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).",
    ],
    ids=["lf", "crlf", "no-trailing-newline"],
)
async def test_mount_boundary_non_repo_diagnostic_falls_back_to_directory_scope(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, stderr: bytes
) -> None:
    plain = tmp_path / "plain"
    plain.mkdir()
    monkeypatch.setattr(auto_memory_module, "managed_subprocess", _fake_git_context(returncode=128, stderr=stderr))
    assert await auto_memory_module._discover_workspace_scope(str(plain)) == directory_scope_id(
        _canonical_directory(plain)
    )


@pytest.mark.parametrize(
    "stderr",
    [
        b"warning: unsafe repository\nfatal: not a git repository (or any of the parent directories): .git\n",
        b"fatal: not a git repository (or any of the parent directories): .git extra\n",
        b"fatal: not a git repository: (null)\n",
        b"fatal: cannot change to '/tmp/plain': Permission denied\n",
        b"fatal: detected dubious ownership in repository at '/tmp/plain'\n",
        b"",
        b"warning: could not look up configuration\nfatal: not a git repository (or any parent up to mount point /Volumes/Work)\nStopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).\n",
        b"fatal: not a git repository (or any parent up to mount point /Volumes/Work)\nStopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).\nwarning: additional detail\n",
        b"fatal: not a git repository (or any parent up to mount point /Volumes/Work)\n",
        b"fatal: not a git repository (or any parent up to mount point /Volumes/Work)\nStopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM set).\n",
        b"fatal: not a git repository (or any parent up to mount point )\nStopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).\n",
        b"fatal: not a git repository (or any parent up to mount point   )\nStopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).\n",
        b"fatal: not a git repository (or any parent up to mount point /Volumes/Work) extra\nStopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).\n",
    ],
    ids=[
        "warning",
        "extra-suffix",
        "corrupt-gitfile",
        "permission",
        "untrusted",
        "empty",
        "mount-warning-prefix",
        "mount-warning-suffix",
        "mount-missing-stopping",
        "mount-altered-stopping",
        "mount-empty",
        "mount-whitespace",
        "mount-extra-suffix",
    ],
)
async def test_non_repo_fallback_rejects_warnings_and_other_errors(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, stderr: bytes
) -> None:
    plain = tmp_path / "plain"
    plain.mkdir()
    monkeypatch.setattr(auto_memory_module, "managed_subprocess", _fake_git_context(returncode=128, stderr=stderr))
    assert await auto_memory_module._discover_workspace_scope(str(plain)) is None


def _fake_device_boundary(monkeypatch: pytest.MonkeyPatch, mounts: dict[Path, Path]) -> None:
    """Give each mounted directory a distinct st_dev from its parent."""
    real_stat = os.stat
    targets = {path.resolve(): path.resolve() for path in mounts}
    mount_devices = {path.resolve(): index + 10_000 for index, path in enumerate(mounts)}

    def fake_stat(path: object) -> os.stat_result:
        result = real_stat(path)
        try:
            candidate = Path(os.fspath(path)).resolve()
        except TypeError, OSError, ValueError:
            return result
        if candidate in targets:
            values = list(result)
            values[2] = result.st_dev + mount_devices[candidate]
            return os.stat_result(values)
        return result

    _patch_module_os(monkeypatch, auto_memory_module, stat=fake_stat)


async def test_mount_boundary_fallback_stays_on_volume_and_checks_volume_git_entry(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    outer = tmp_path / "outer"
    (outer / ".git").mkdir(parents=True)
    mount_plain = outer / "mount-plain"
    mount_corrupt = outer / "mount-corrupt"
    mount_plain.mkdir()
    (mount_corrupt / ".git").mkdir(parents=True)
    mount_stderr = (
        b"fatal: not a git repository (or any parent up to mount point /Volumes/Outer)\n"
        b"Stopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).\n"
    )
    _fake_device_boundary(monkeypatch, {mount_plain: mount_plain, mount_corrupt: mount_corrupt})
    monkeypatch.setattr(
        auto_memory_module,
        "managed_subprocess",
        _fake_git_context(returncode=128, stderr=mount_stderr),
    )
    assert await auto_memory_module._discover_workspace_scope(str(mount_plain)) == directory_scope_id(
        _canonical_directory(mount_plain)
    )
    assert await auto_memory_module._discover_workspace_scope(str(mount_corrupt)) is None


def test_has_git_entry_stops_at_device_boundary_without_losing_volume_root_checks(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    outer = tmp_path / "outer"
    (outer / ".git").mkdir(parents=True)
    mount = outer / "mount"
    mount.mkdir()
    _fake_device_boundary(monkeypatch, {mount: mount})
    assert auto_memory_module._has_git_entry(mount) is False
    (mount / ".git").mkdir()
    assert auto_memory_module._has_git_entry(mount) is True


def test_has_git_entry_treats_stat_errors_as_present(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    plain = tmp_path / "plain"
    plain.mkdir()
    real_stat = os.stat

    def failing_parent_stat(path: object) -> os.stat_result:
        if Path(os.fspath(path)) == plain.parent:
            raise PermissionError("denied")
        return real_stat(path)

    _patch_module_os(monkeypatch, auto_memory_module, stat=failing_parent_stat)
    assert auto_memory_module._has_git_entry(plain) is True


def test_has_git_entry_treats_starting_stat_error_as_present(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    plain = tmp_path / "plain"
    plain.mkdir()
    real_stat = os.stat

    def failing_start_stat(path: object) -> os.stat_result:
        if Path(os.fspath(path)) == plain:
            raise PermissionError("denied")
        return real_stat(path)

    _patch_module_os(monkeypatch, auto_memory_module, stat=failing_start_stat)
    assert auto_memory_module._has_git_entry(plain) is True


def test_has_git_entry_recognizes_bare_repository_markers_in_ancestors(tmp_path: Path) -> None:
    bare = tmp_path / "bare"
    (bare / "objects").mkdir(parents=True)
    (bare / "refs").mkdir()
    (bare / "HEAD").write_text("ref: refs/heads/main\n", encoding="utf-8")
    nested = bare / "nested" / "child"
    nested.mkdir(parents=True)
    sibling = tmp_path / "sibling"
    sibling.mkdir()
    assert auto_memory_module._has_git_entry(bare) is True
    assert auto_memory_module._has_git_entry(nested) is True
    assert auto_memory_module._has_git_entry(sibling) is False
    (bare / "refs").rmdir()
    assert auto_memory_module._has_git_entry(nested) is False


def test_has_git_entry_treats_uncertain_bare_marker_stat_as_present(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    bare = tmp_path / "bare"
    (bare / "objects").mkdir(parents=True)
    (bare / "refs").mkdir()
    (bare / "HEAD").write_text("ref: refs/heads/main\n", encoding="utf-8")
    real_stat = os.stat

    def failing_refs_stat(path: object) -> os.stat_result:
        if Path(os.fspath(path)) == bare / "refs":
            raise PermissionError("denied")
        return real_stat(path)

    _patch_module_os(monkeypatch, auto_memory_module, stat=failing_refs_stat)
    assert auto_memory_module._has_git_entry(bare) is True


async def test_corrupt_git_entry_does_not_use_directory_fallback(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    plain = tmp_path / "plain"
    (plain / ".git").mkdir(parents=True)
    monkeypatch.setattr(
        auto_memory_module,
        "managed_subprocess",
        _fake_git_context(
            returncode=128,
            stderr=b"fatal: not a git repository (or any of the parent directories): .git\n",
        ),
    )
    assert await auto_memory_module._discover_workspace_scope(str(plain)) is None


async def test_missing_git_executable_uses_directory_scope_only_outside_git_entries(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    plain = tmp_path / "plain"
    plain.mkdir()
    repo = tmp_path / "repo"
    nested = repo / "nested"
    nested.mkdir(parents=True)
    (repo / ".git").mkdir()

    missing_git = create_autospec(
        auto_memory_module.managed_subprocess,
        side_effect=FileNotFoundError(2, "No such file or directory", "git"),
    )
    monkeypatch.setattr(auto_memory_module, "managed_subprocess", missing_git)
    assert await auto_memory_module._discover_workspace_scope(str(plain)) == directory_scope_id(
        _canonical_directory(plain)
    )
    assert await auto_memory_module._discover_workspace_scope(str(tmp_path / "missing")) is None
    assert await auto_memory_module._discover_workspace_scope(str(repo)) is None
    assert await auto_memory_module._discover_workspace_scope(str(nested)) is None


async def test_missing_git_bare_root_and_subdir_see_only_global_but_plain_sibling_loads_sentinel(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    bare = tmp_path / "bare-repo"
    await asyncio.to_thread(_init_bare_repo, bare)
    subdir = bare / "nested"
    subdir.mkdir()
    plain = tmp_path / "plain-dir"
    plain.mkdir()
    _write_index(auto_memory_global_dir(), "Global only\n")
    sentinels = {candidate: f"Directory sentinel {candidate.name}" for candidate in (bare, subdir, plain)}
    for candidate, sentinel in sentinels.items():
        canonical = _canonical_directory(candidate)
        assert canonical is not None
        _write_index(auto_memory_project_dir(directory_scope_id(canonical)), sentinel)

    missing_git = create_autospec(
        auto_memory_module.managed_subprocess,
        side_effect=FileNotFoundError(2, "No such file or directory", "git"),
    )
    monkeypatch.setattr(auto_memory_module, "managed_subprocess", missing_git)
    assert await auto_memory_module._discover_workspace_scope(str(bare)) is None
    assert await auto_memory_module._discover_workspace_scope(str(subdir)) is None
    assert await auto_memory_module._discover_workspace_scope(str(plain)) == directory_scope_id(
        _canonical_directory(plain)
    )

    unavailable = "Unavailable (project scope could not be resolved). Do not save project-specific notes to Global."
    for candidate in (bare, subdir):
        snapshot = await _prepare(Settings(memory_enabled=True), str(candidate))
        assert "Global only" in snapshot.reminder_text
        assert sentinels[candidate] not in snapshot.reminder_text
        assert unavailable in snapshot.reminder_text

    plain_snapshot = await _prepare(Settings(memory_enabled=True), str(plain))
    assert "Global only" in plain_snapshot.reminder_text
    assert sentinels[plain] in plain_snapshot.reminder_text
    assert unavailable not in plain_snapshot.reminder_text


@pytest.mark.parametrize("error", [PermissionError(13, "denied"), TimeoutError()])
async def test_other_git_launch_failures_do_not_fall_back(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, error: BaseException
) -> None:
    plain = tmp_path / "plain"
    plain.mkdir()

    failed = create_autospec(auto_memory_module.managed_subprocess, side_effect=error)
    monkeypatch.setattr(auto_memory_module, "managed_subprocess", failed)
    assert await auto_memory_module._discover_workspace_scope(str(plain)) is None


def _init_bare_repo(bare: Path) -> None:
    subprocess.run(
        ["git", "init", "--bare", "-q", str(bare)],
        env=isolated_git_env(None),
        stdin=subprocess.DEVNULL,
        capture_output=True,
        check=True,
    )


async def test_bare_repository_scope_is_skipped(tmp_path: Path) -> None:
    bare = tmp_path / "bare"
    await asyncio.to_thread(_init_bare_repo, bare)
    assert await auto_memory_module._discover_workspace_scope(str(bare)) is None


async def test_git_discovery_uses_c_locale_and_preserves_existing_git_scope_domain(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    repo = tmp_path / "repo"
    (repo / ".git").mkdir(parents=True)
    captured: dict[str, object] = {}

    @contextlib.asynccontextmanager
    async def fake_git(
        executable: str,
        change_dir_flag: str,
        cwd: str,
        subcommand: str,
        work_tree_flag: str,
        common_dir_flag: str,
        *,
        stdin: int | None = None,
        stdout: int | None = None,
        stderr: int | None = None,
        env: dict[str, str] | None = None,
        creationflags: int = 0,
        startupinfo: object | None = None,
    ):
        captured["args"] = (executable, change_dir_flag, cwd, subcommand, work_tree_flag, common_dir_flag)
        captured["env"] = env

        class Proc:
            returncode = 0

            async def communicate(self) -> tuple[bytes, bytes]:
                return b"true\n.git\n", b""

        yield Proc()

    monkeypatch.setattr(auto_memory_module, "managed_subprocess", fake_git)
    scope = await auto_memory_module._discover_workspace_scope(str(repo))
    assert scope == workspace_scope_id(_canonical_directory(repo / ".git"))
    env = captured["env"]
    assert isinstance(env, dict)
    assert env["LC_ALL"] == "C"
    assert env["LANG"] == "C"
    assert env["GIT_TERMINAL_PROMPT"] == "0"


def test_common_dir_parser_rejects_malformed_protocol_and_unsafe_paths(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    (repo / ".git").mkdir(parents=True)
    assert _parse_common_dir(b"true\n.git\n", repo, windows=False) == (repo / ".git").resolve()
    assert _parse_common_dir(b"true\r\n.git\r\n", repo, windows=False) == (repo / ".git").resolve()
    assert _parse_common_dir(b"false\n.git\n", repo, windows=False) is None
    assert _parse_common_dir(b"true\n.git\n extra\n", repo, windows=False) is None
    assert _parse_common_dir(b"true\n.git\x00\n", repo, windows=False) is None
    assert _parse_common_dir(b"true\n.git\rbad\n", repo, windows=False) is None
    assert _parse_common_dir(b"true\nC:relative\n", repo, windows=True) is None
    assert _parse_common_dir(b"true\n\\rooted\n", repo, windows=True) is None
    assert _parse_common_dir(b"true\n../missing\n", repo, windows=False) is None
    assert _parse_common_dir(b"true\n\xff\n", repo, windows=True) is None
    assert _parse_common_dir(b"true\n\xff\n", repo, windows=False) is None


def test_common_dir_parser_catches_strict_fsdecode_and_fsencode_errors(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    repo = tmp_path / "repo"
    (repo / ".git").mkdir(parents=True)
    original_fsdecode = os.fsdecode
    original_fsencode = os.fsencode

    def strict_fsdecode(path: bytes | str) -> str:
        if isinstance(path, bytes):
            return path.decode("utf-8", "strict")
        return original_fsdecode(path)

    def failing_fsencode(path: str) -> bytes:
        raise UnicodeEncodeError("utf-8", path, 0, 1, "unencodable")

    _patch_module_os(monkeypatch, auto_memory_module, fsdecode=strict_fsdecode)
    assert os.fsdecode is original_fsdecode
    assert os.fsencode is original_fsencode
    assert _parse_common_dir(b"true\n\xff\n", repo, windows=False) is None

    _patch_module_os(monkeypatch, auto_memory_module, fsdecode=strict_fsdecode, fsencode=failing_fsencode)
    assert os.fsdecode is original_fsdecode
    assert os.fsencode is original_fsencode
    assert _parse_common_dir(b"true\n.git\n", repo, windows=True) is None
    assert _parse_common_dir(b"true\n.git\n", repo, windows=False) is None


async def test_git_discovery_timeout_covers_startup_before_the_subprocess_yields(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    cleanups: list[str] = []
    yielded = False

    @contextlib.asynccontextmanager
    async def slow_start_context():
        nonlocal yielded
        try:
            await asyncio.Event().wait()
            yielded = True
            yield None  # pragma: no cover - timeout fires before startup yields
        finally:
            cleanups.append("closed")

    monkeypatch.setattr(auto_memory_module, "managed_subprocess", _managed_git_adapter(slow_start_context))
    monkeypatch.setattr(auto_memory_module, "GIT_TIMEOUT_SECONDS", 0.05)

    assert await auto_memory_module._discover_workspace_scope(str(tmp_path)) is None
    assert yielded is False
    assert cleanups == ["closed"]


async def test_git_discovery_uses_one_timeout_around_communicate_and_parse(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    repo = tmp_path / "repo"
    (repo / ".git").mkdir(parents=True)
    timeouts: list[float] = []
    parse_calls: list[str] = []
    cleanups: list[str] = []
    release_parse = threading.Event()
    parse_started = threading.Event()
    real_timeout = asyncio.timeout
    real_parse = auto_memory_module._parse_common_dir

    def spy_timeout(seconds: float):
        timeouts.append(seconds)
        return real_timeout(seconds)

    class FakeProc:
        returncode = 0

        async def communicate(self) -> tuple[bytes, bytes]:
            return b"true\n.git\n", b""

    @contextlib.asynccontextmanager
    async def managed_context():
        try:
            yield FakeProc()
        finally:
            cleanups.append("closed")

    def slow_parse(stdout: bytes, abs_cwd: Path, *, windows: bool) -> Path | None:
        parse_calls.append("icode-auto-memory-git-dir")
        parse_started.set()
        assert release_parse.wait(timeout=5)
        return real_parse(stdout, abs_cwd, windows=windows)

    class FakeAsyncio:
        subprocess = asyncio.subprocess
        timeout = staticmethod(spy_timeout)

    monkeypatch.setattr(auto_memory_module, "asyncio", FakeAsyncio)
    monkeypatch.setattr(auto_memory_module, "managed_subprocess", _managed_git_adapter(managed_context))
    monkeypatch.setattr(auto_memory_module, "_parse_common_dir", slow_parse)
    monkeypatch.setattr(auto_memory_module, "GIT_TIMEOUT_SECONDS", 0.05)

    try:
        assert await auto_memory_module._discover_workspace_scope(str(repo)) is None
    finally:
        release_parse.set()

    assert await asyncio.to_thread(parse_started.wait, 2)
    assert timeouts == [pytest.approx(min(0.05, auto_memory_module.GIT_TIMEOUT_SECONDS))]
    assert parse_calls == ["icode-auto-memory-git-dir"]
    assert cleanups == ["closed"]


async def test_git_discovery_communicate_timeout_closes_the_context(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    cleanups: list[str] = []
    started = asyncio.Event()

    @contextlib.asynccontextmanager
    async def managed_context():
        class FakeProc:
            returncode = None

            async def communicate(self) -> tuple[bytes, bytes]:
                started.set()
                await asyncio.Event().wait()
                return b"", b""

        try:
            yield FakeProc()
        finally:
            cleanups.append("closed")

    monkeypatch.setattr(auto_memory_module, "managed_subprocess", _managed_git_adapter(managed_context))
    monkeypatch.setattr(auto_memory_module, "GIT_TIMEOUT_SECONDS", 0.05)

    assert await auto_memory_module._discover_workspace_scope(str(tmp_path)) is None
    assert started.is_set()
    assert cleanups == ["closed"]


async def test_git_discovery_propagates_caller_cancellation_and_closes_context(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    cleanups: list[str] = []
    started = asyncio.Event()

    @contextlib.asynccontextmanager
    async def managed_context():
        class FakeProc:
            returncode = None

            async def communicate(self) -> tuple[bytes, bytes]:
                started.set()
                await asyncio.Event().wait()
                return b"", b""

        try:
            yield FakeProc()
        finally:
            cleanups.append("closed")

    monkeypatch.setattr(auto_memory_module, "managed_subprocess", _managed_git_adapter(managed_context))
    monkeypatch.setattr(auto_memory_module, "GIT_TIMEOUT_SECONDS", 60)

    task = asyncio.create_task(auto_memory_module._discover_workspace_scope(str(tmp_path)))
    await asyncio.wait_for(started.wait(), timeout=2)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert cleanups == ["closed"]


async def test_git_discovery_timeout_reaps_the_real_subprocess(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    import psutil

    real_managed = auto_memory_module.managed_subprocess
    real_timeout = asyncio.timeout
    captured: list[psutil.Process] = []
    timeout_holder: list[asyncio.Timeout] = []

    class ShadowAsyncio:
        subprocess = asyncio.subprocess

        @staticmethod
        def timeout(seconds: float) -> asyncio.Timeout:
            timeout = real_timeout(seconds)
            timeout_holder.append(timeout)
            return timeout

    @contextlib.asynccontextmanager
    async def slow_git_context():
        async with real_managed(
            sys.executable,
            "-c",
            "import time; time.sleep(60)",
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        ) as proc:
            process = psutil.Process(proc.pid)
            assert process.is_running()
            captured.append(process)
            # Start the timeout only after the real child is confirmed running.
            timeout_holder[0].reschedule(asyncio.get_running_loop().time() + 0.05)
            yield proc

    monkeypatch.setattr(auto_memory_module, "asyncio", ShadowAsyncio)
    monkeypatch.setattr(auto_memory_module, "managed_subprocess", _managed_git_adapter(slow_git_context))
    monkeypatch.setattr(auto_memory_module, "GIT_TIMEOUT_SECONDS", 60)

    assert await auto_memory_module._discover_workspace_scope(str(tmp_path)) is None
    assert len(timeout_holder) == 1
    assert len(captured) == 1
    assert not captured[0].is_running()


async def test_git_discovery_failure_falls_back_to_global_only(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _write_index(auto_memory_global_dir(), "Global only\n")

    async def broken_git(cwd: str | None) -> str | None:
        return None

    monkeypatch.setattr(auto_memory_module, "_discover_workspace_scope", broken_git)
    snapshot = await _prepare(Settings(memory_enabled=True), str(tmp_path))
    assert "Global only" in snapshot.reminder_text
    assert "Unavailable (project scope could not be resolved). Do not save project-specific notes to Global." in (
        snapshot.reminder_text
    )


async def test_git_and_plain_directory_scopes_normalize_macos_volume_spelling(git_repo_factory, tmp_path: Path) -> None:
    repo = git_repo_factory(tmp_path / "Café-repo")
    plain = tmp_path / "Café-plain"
    plain.mkdir()
    for actual, path_factory in (
        (repo, lambda: tmp_path / "Cafe\u0301-repo"),
        (plain, lambda: tmp_path / "Cafe\u0301-plain"),
    ):
        alias = path_factory()
        scopes: tuple[str | None, str | None] | None = None
        if os.path.exists(alias):
            try:
                same = os.path.samefile(actual, alias)
            except OSError:
                same = False
            if same:
                scopes = (
                    await auto_memory_module._discover_workspace_scope(str(actual)),
                    await auto_memory_module._discover_workspace_scope(str(alias)),
                )
        if scopes is not None:
            assert scopes[0] is not None
            assert scopes == (scopes[0], scopes[0])
        else:
            assert await auto_memory_module._discover_workspace_scope(str(actual)) is not None
            assert await auto_memory_module._discover_workspace_scope(str(alias)) is None

    case_dir = tmp_path / "CaseRepo"
    case_dir.mkdir()
    alternate = tmp_path / "caserepo"
    with contextlib.suppress(OSError):
        alternate.mkdir()
    if alternate.exists():
        same = os.path.samefile(case_dir, alternate)
        left = await auto_memory_module._discover_workspace_scope(str(case_dir))
        right = await auto_memory_module._discover_workspace_scope(str(alternate))
        assert (left == right) is same


async def test_discover_scopes_bounds_concurrency_and_preserves_order(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    started = 0
    active = 0
    max_active = 0
    release = asyncio.Event()

    async def fake_discover(cwd: str | None) -> str | None:
        nonlocal active, max_active, started
        active += 1
        started += 1
        max_active = max(max_active, active)
        if started == 4:
            release.set()
        await release.wait()
        active -= 1
        return f"scope:{cwd}"

    monkeypatch.setattr(auto_memory_module, "_discover_workspace_scope", fake_discover)
    monkeypatch.setattr(auto_memory_module, "GIT_TIMEOUT_SECONDS", 5.0)
    candidates = [_workspace_candidates(str(tmp_path / f"dir{index}"), (), ())[0] for index in range(8)]
    resolved = await _discover_workspace_scopes(candidates)
    assert max_active == 4
    assert started == 8
    assert [scope for _candidate, scope in resolved] == [f"scope:{candidate.path}" for candidate in candidates]


async def test_discover_scopes_shares_one_deadline_and_keeps_fast_results(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    slow_started: list[str] = []
    cancelled = asyncio.Event()

    async def fake_discover(cwd: str | None) -> str | None:
        if cwd is not None and cwd.endswith("fast"):
            return "fast-scope"
        slow_started.append(cwd or "")
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            cancelled.set()
            raise
        return "unexpected"

    monkeypatch.setattr(auto_memory_module, "_discover_workspace_scope", fake_discover)
    monkeypatch.setattr(auto_memory_module, "GIT_TIMEOUT_SECONDS", 0.15)
    candidates = [_workspace_candidates(str(tmp_path / "fast"), (), ())[0]]
    candidates.extend(_workspace_candidates(str(tmp_path / f"slow{index}"), (), ())[0] for index in range(5))
    started_at = time.monotonic()
    resolved = await _discover_workspace_scopes(candidates)
    elapsed = time.monotonic() - started_at
    assert [scope for _candidate, scope in resolved] == ["fast-scope"]
    assert len(slow_started) == 4
    assert str(tmp_path / "slow4") not in slow_started
    assert cancelled.is_set()
    assert elapsed < 0.8


async def test_discover_scopes_external_cancel_cancels_and_awaits_children(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    started = 0
    active = 0
    cancelled = 0
    started_four = asyncio.Event()

    async def fake_discover(cwd: str | None) -> str | None:
        nonlocal started, active, cancelled
        started += 1
        active += 1
        if started == 4:
            started_four.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            cancelled += 1
            raise
        finally:
            active -= 1
        return "unexpected"

    monkeypatch.setattr(auto_memory_module, "_discover_workspace_scope", fake_discover)
    monkeypatch.setattr(auto_memory_module, "GIT_TIMEOUT_SECONDS", 60)
    candidates = [_workspace_candidates(str(tmp_path / f"dir{index}"), (), ())[0] for index in range(6)]
    task = asyncio.create_task(_discover_workspace_scopes(candidates))
    await asyncio.wait_for(started_four.wait(), timeout=2)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert started == 4
    assert cancelled == 4
    assert active == 0


async def test_prepare_loads_workspace_projects_with_labels_dedupe_and_order(git_repo_factory, tmp_path: Path) -> None:
    primary = git_repo_factory(tmp_path / "primary")
    nested = primary / "nested"
    nested.mkdir()
    reference = git_repo_factory(tmp_path / "reference")
    _write_index(auto_memory_project_dir(_workspace_scope(primary)), "primary row\n")
    _write_index(auto_memory_project_dir(_workspace_scope(reference)), "reference row\n")
    snapshot = await _prepare(
        Settings(memory_enabled=True),
        str(primary),
        workspace_folders=(str(reference), str(reference)),
        working_dirs=(str(nested), str(reference)),
    )
    text = snapshot.reminder_text
    primary_heading = f"## Project (primary: {primary})"
    reference_heading = f"## Project (reference: {reference})"
    assert f"{primary_heading}\nreference: {nested}\nPath:" in text
    assert reference_heading in text
    assert text.index(primary_heading) < text.index(reference_heading)
    assert text.count("primary row") == 1
    assert text.count("reference row") == 1
    assert snapshot.fingerprint is not None
    assert snapshot.fingerprint["workspace_scope_ids"] == [_workspace_scope(primary), _workspace_scope(reference)]


@pytest.mark.skipif(get_platform().is_windows, reason="POSIX directory names can contain tab characters")
async def test_prepare_prefers_displayable_reference_for_unsafe_primary_same_repo(
    git_repo_factory, tmp_path: Path
) -> None:
    repo = git_repo_factory(tmp_path / "repo")
    other = git_repo_factory(tmp_path / "other")
    unsafe = repo / "bad\tname"
    unsafe.mkdir()
    _write_index(auto_memory_project_dir(_workspace_scope(repo)), "shared row\n")
    _write_index(auto_memory_project_dir(_workspace_scope(other)), "other row\n")
    snapshot = await _prepare(
        Settings(memory_enabled=True),
        str(unsafe),
        workspace_folders=(str(repo), str(other)),
    )
    text = snapshot.reminder_text
    assert text.count("shared row") == 1
    assert "other row" in text
    assert "\t" not in text
    assert str(unsafe) not in text
    assert text.count(f"## Project (primary repository, reference: {repo})") == 1
    assert f"## Project (reference: {repo})" not in text
    assert text.index("shared row") < text.index("other row")
    assert snapshot.fingerprint is not None
    assert snapshot.fingerprint["workspace_scope_id"] == _workspace_scope(repo)
    assert snapshot.fingerprint["workspace_scope_ids"] == [_workspace_scope(repo), _workspace_scope(other)]
    assert "\t" not in repr(snapshot.fingerprint)


async def test_prepare_non_git_workspace_dirs_use_directory_scopes_and_clear_labels(
    tmp_path: Path,
) -> None:
    primary = tmp_path / "plain-primary"
    reference = tmp_path / "plain-reference"
    primary.mkdir()
    reference.mkdir()
    primary_scope = await auto_memory_module._discover_workspace_scope(str(primary))
    reference_scope = await auto_memory_module._discover_workspace_scope(str(reference))
    assert primary_scope is not None and reference_scope is not None
    _write_index(auto_memory_project_dir(primary_scope), "plain primary\n")
    _write_index(auto_memory_project_dir(reference_scope), "plain reference\n")
    snapshot = await _prepare(
        Settings(memory_enabled=True),
        str(primary),
        workspace_folders=(str(reference),),
    )
    assert f"## Project (primary: {primary})" in snapshot.reminder_text
    assert f"## Project (reference: {reference})" in snapshot.reminder_text
    assert snapshot.fingerprint is not None
    assert snapshot.fingerprint["workspace_scope_ids"] == [primary_scope, reference_scope]
    assert "(project scope could not be resolved)" not in snapshot.reminder_text


async def test_fingerprint_tracks_ordered_scopes_and_content_changes(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    primary = tmp_path / "primary"
    ref_a = tmp_path / "ref-a"
    ref_b = tmp_path / "ref-b"
    for directory in (primary, ref_a, ref_b):
        directory.mkdir()
    scopes = {str(primary): "scope-primary", str(ref_a): "scope-a", str(ref_b): "scope-b"}

    async def fake_discover(cwd: str | None) -> str | None:
        return scopes.get(cwd or "")

    monkeypatch.setattr(auto_memory_module, "_discover_workspace_scope", fake_discover)
    _write_index(auto_memory_project_dir("scope-primary"), "primary content\n")
    _write_index(auto_memory_project_dir("scope-a"), "a content\n")
    _write_index(auto_memory_project_dir("scope-b"), "b content\n")
    first = await _prepare(
        Settings(memory_enabled=True),
        str(primary),
        workspace_folders=(str(ref_a), str(ref_b)),
    )
    swapped = await _prepare(
        Settings(memory_enabled=True),
        str(primary),
        workspace_folders=(str(ref_b), str(ref_a)),
    )
    changed = await _prepare(
        Settings(memory_enabled=True),
        str(primary),
        workspace_folders=(str(ref_a), str(ref_b)),
    )
    assert first.fingerprint is not None and swapped.fingerprint is not None and changed.fingerprint is not None
    assert first.fingerprint == changed.fingerprint
    assert first.fingerprint != swapped.fingerprint

    _write_index(auto_memory_project_dir("scope-a"), "a content changed\n")
    updated = await _prepare(
        Settings(memory_enabled=True),
        str(primary),
        workspace_folders=(str(ref_a), str(ref_b)),
    )
    assert updated.fingerprint is not None
    assert updated.fingerprint != first.fingerprint
    assert "a content changed" in updated.reminder_text


async def test_fingerprint_primary_scope_stays_none_when_only_reference_resolves(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    primary = tmp_path / "primary"
    reference = tmp_path / "reference"
    primary.mkdir()
    reference.mkdir()

    async def fake_discover(cwd: str | None) -> str | None:
        return "scope-reference" if cwd == str(reference) else None

    monkeypatch.setattr(auto_memory_module, "_discover_workspace_scope", fake_discover)
    _write_index(auto_memory_project_dir("scope-reference"), "reference row\n")
    snapshot = await _prepare(
        Settings(memory_enabled=True),
        str(primary),
        workspace_folders=(str(reference),),
    )
    assert snapshot.fingerprint is not None
    assert snapshot.fingerprint["workspace_scope_id"] is None
    assert snapshot.fingerprint["workspace_scope_ids"] == ["scope-reference"]
    assert f"## Project (reference: {reference})" in snapshot.reminder_text
    assert "reference row" in snapshot.reminder_text


async def test_same_folders_rebound_between_repositories_change_visible_mapping(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    a, b, c = (str(tmp_path / name) for name in ("a", "b", "c"))
    scopes = {a: "first", b: "second", c: "first"}

    async def discover(cwd: str | None) -> str | None:
        return scopes.get(cwd or "")

    monkeypatch.setattr(auto_memory_module, "_discover_workspace_scope", discover)
    for scope in ("first", "second"):
        _write_index(auto_memory_project_dir(scope), f"{scope} index")
    settings = Settings(memory_enabled=True)
    first = await _prepare(settings, a, workspace_folders=(b, c), working_dirs=(c,))
    scopes[c] = "second"
    second = await _prepare(settings, a, workspace_folders=(b, c), working_dirs=(c,))
    for snapshot in (first, second):
        assert snapshot.reminder_text.count("first index") == snapshot.reminder_text.count("second index") == 1
        assert snapshot.reminder_text.count(f"reference: {c}") == 1
    assert f"## Project (primary: {a})\nreference: {c}\nPath:" in first.reminder_text
    assert f"## Project (reference: {b})\nreference: {c}\nPath:" in second.reminder_text
    assert first.fingerprint != second.fingerprint
