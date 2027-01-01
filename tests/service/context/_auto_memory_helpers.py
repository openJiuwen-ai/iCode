# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shared helpers for the Auto Memory context test modules."""

from __future__ import annotations

import contextlib
import os
import subprocess
from collections.abc import Callable
from pathlib import Path

import pytest

from chrys.foundation.auto_memory_paths import auto_memory_index_path
from chrys.foundation.config.settings import Settings
from chrys.foundation.util.git_env import isolated_git_env
from chrys.service.context import auto_memory as auto_memory_module
from chrys.service.context.auto_memory import prepare_auto_memory, workspace_scope_id
from tests.support.secure_files import plant_owner_only_bytes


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


def _replay_workspace_probes(monkeypatch: pytest.MonkeyPatch, *folders: Path) -> None:
    """Keep Git process startup out of the shared discovery deadline in rendering tests."""
    flags = ("rev-parse", "--is-inside-work-tree", "--git-common-dir")
    outputs = {folder: (_run_git(folder, *flags) + "\n").encode() for folder in folders}

    def replay(executable, change_dir, cwd, *args, **kwargs):
        assert (executable, change_dir, args) == ("git", "-C", flags)
        probe = _fake_git_context(returncode=0, stdout=outputs[Path(cwd)])
        return probe(executable, change_dir, cwd, *args, **kwargs)

    monkeypatch.setattr(auto_memory_module, "managed_subprocess", replay)


def _write_bytes(path: Path, data: bytes) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.unlink(missing_ok=True)
    plant_owner_only_bytes(path, data)
    path.chmod(0o644)
    return path


def _write_index(directory: Path, text: str) -> Path:
    return _write_bytes(auto_memory_index_path(directory), text.encode("utf-8"))


def _workspace_scope(repo: Path) -> str:
    return workspace_scope_id((repo / ".git").resolve())


class _OsProxy:
    """Module-like os replacement that leaves the shared stdlib ``os`` untouched."""

    def __init__(self, **overrides: object) -> None:
        self._overrides = overrides

    def __getattr__(self, name: str) -> object:
        if name in self._overrides:
            return self._overrides[name]
        return getattr(os, name)


class _OsPathProxy:
    """Module-like os.path replacement scoped to one patched module reference."""

    def __init__(self, **overrides: object) -> None:
        self._overrides = overrides

    def __getattr__(self, name: str) -> object:
        if name in self._overrides:
            return self._overrides[name]
        return getattr(os.path, name)


def _patch_module_os(
    monkeypatch: pytest.MonkeyPatch,
    module: object,
    *,
    samefile: object | None = None,
    **overrides: object,
) -> None:
    if samefile is not None:
        overrides["path"] = _OsPathProxy(samefile=samefile)
    monkeypatch.setattr(module, "os", _OsProxy(**overrides))


async def _prepare(
    settings: Settings,
    cwd: str | None,
    *,
    host_eligible: bool = True,
    has_read_tool: bool = True,
    has_write_tool: bool = True,
    read_only_requested: bool = False,
    max_context_tokens: int | None = None,
    static_memory_text: str = "",
    workspace_folders: tuple[str, ...] = (),
    working_dirs: tuple[str, ...] = (),
):
    return await prepare_auto_memory(
        settings,
        host_eligible=host_eligible,
        cwd=cwd,
        has_read_tool=has_read_tool,
        has_write_tool=has_write_tool,
        read_only_requested=read_only_requested,
        max_context_tokens=max_context_tokens,
        static_memory_text=static_memory_text,
        workspace_folders=workspace_folders,
        working_dirs=working_dirs,
    )


def _isolate_git_home(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    monkeypatch.setenv("APPDATA", str(home))
