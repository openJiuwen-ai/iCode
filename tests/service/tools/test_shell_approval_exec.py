# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Approval-safe shell commands must execute the validated argv, not a shell string."""

from __future__ import annotations

import os
import subprocess

import pytest

import chrys.service.tools.builtins.shell as shell_module
from chrys.foundation.models.session_env import SessionEnvironment
from chrys.foundation.platform import ShellInfo
from chrys.foundation.tool_result_metadata import SHELL_EXIT_CODE_METADATA_KEY
from chrys.service.tools.builtins.shell import (
    SHELL_NAME_MISMATCH,
    ShellTools,
    shell_name_for_tool,
    shell_result_metadata,
)


def _shell() -> ShellTools:
    shell = ShellTools(SessionEnvironment.capture())
    # Force the POSIX classifier even on Windows; the spawn is mocked below.
    shell._shell = ShellInfo(name="bash", path="bash", args=["-c"])
    return shell


async def _capture_spawn(monkeypatch: pytest.MonkeyPatch, calls: list[tuple[str, tuple[str, ...] | None, bool]]):
    async def fake_spawn(command, shell, cwd, *, direct_argv=None, sanitized=False, no_lazy_fetch=False):
        calls.append((command, direct_argv, sanitized))
        raise RuntimeError("stop before spawning")

    monkeypatch.setattr(shell_module, "_spawn_pty", fake_spawn)
    monkeypatch.setattr(shell_module, "_spawn_pipe", fake_spawn)


async def test_safe_external_command_passes_validated_argv(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[str, tuple[str, ...] | None, bool]] = []
    await _capture_spawn(monkeypatch, calls)

    await _shell().execute("ls -la src", reason="test")

    assert calls == [("ls -la src", ("ls", "-la", "src"), True)]


async def test_safe_builtin_uses_the_shell_with_sanitized_env(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[str, tuple[str, ...] | None, bool]] = []
    await _capture_spawn(monkeypatch, calls)

    await _shell().execute("echo hello", reason="test")

    assert calls == [("echo hello", None, True)]


async def test_quoted_argument_stays_one_argv_element(monkeypatch: pytest.MonkeyPatch) -> None:
    """The direct path must pass a quoted path as one argument, not re-split it."""
    calls: list[tuple[str, tuple[str, ...] | None, bool]] = []
    await _capture_spawn(monkeypatch, calls)

    await _shell().execute("cat 'file with space'", reason="test")

    assert calls == [("cat 'file with space'", ("cat", "file with space"), True)]


async def test_missing_direct_executable_reports_command_not_found(monkeypatch: pytest.MonkeyPatch) -> None:
    """A missing auto-approved binary is not a missing shell; keep shell exit 127 semantics."""

    async def missing_spawn(command, shell, cwd, *, direct_argv=None, sanitized=False, no_lazy_fetch=False):
        raise FileNotFoundError(direct_argv[0] if direct_argv else command)

    monkeypatch.setattr(shell_module, "_spawn_pty", missing_spawn)
    monkeypatch.setattr(shell_module, "_spawn_pipe", missing_spawn)
    metadata: dict[str, object] = {}
    token = shell_result_metadata.set(metadata)
    try:
        result = await _shell().execute("md5sum README.md", reason="test")
    finally:
        shell_result_metadata.reset(token)

    assert "command not found — md5sum" in result
    assert "[exit_code: 127]" in result
    assert metadata[SHELL_EXIT_CODE_METADATA_KEY] == 127
    assert "shell not found" not in result


async def test_unexecutable_direct_binary_keeps_shell_exit_126(monkeypatch: pytest.MonkeyPatch) -> None:
    """An auto-approved file without execute permission is not a missing shell."""

    async def denied_spawn(command, shell, cwd, *, direct_argv=None, sanitized=False, no_lazy_fetch=False):
        raise PermissionError(13, "Permission denied", direct_argv[0] if direct_argv else command)

    monkeypatch.setattr(shell_module, "_spawn_pty", denied_spawn)
    monkeypatch.setattr(shell_module, "_spawn_pipe", denied_spawn)
    metadata: dict[str, object] = {}
    token = shell_result_metadata.set(metadata)
    try:
        result = await _shell().execute("md5sum README.md", reason="test")
    finally:
        shell_result_metadata.reset(token)

    assert "command not executable — md5sum" in result
    assert "[exit_code: 126]" in result
    assert metadata[SHELL_EXIT_CODE_METADATA_KEY] == 126
    assert "shell not executable" not in result


async def test_unenterable_working_directory_is_not_a_command_permission_error(
    monkeypatch: pytest.MonkeyPatch, tmp_path
) -> None:
    """A cwd chdir failure must not be reported as an unexecutable command."""

    async def denied_spawn(command, shell, cwd, *, direct_argv=None, sanitized=False, no_lazy_fetch=False):
        raise PermissionError(13, "Permission denied", cwd)

    monkeypatch.setattr(shell_module, "_spawn_pty", denied_spawn)
    monkeypatch.setattr(shell_module, "_spawn_pipe", denied_spawn)
    metadata: dict[str, object] = {}
    token = shell_result_metadata.set(metadata)
    try:
        result = await _shell().execute("md5sum README.md", reason="test", workdir=str(tmp_path))
    finally:
        shell_result_metadata.reset(token)

    assert "cannot enter working directory" in result
    assert "[exit_code: 126]" not in result
    assert SHELL_EXIT_CODE_METADATA_KEY not in metadata


@pytest.mark.parametrize(
    "command",
    [
        "rg --pre ./x.sh -e y .",
        "rg --pre$IFS./x.sh -e y .",
        "cat .env*",
        "cat > out",
    ],
)
async def test_unexpandable_or_unapproved_command_keeps_shell_path(
    monkeypatch: pytest.MonkeyPatch, command: str
) -> None:
    calls: list[tuple[str, tuple[str, ...] | None, bool]] = []
    await _capture_spawn(monkeypatch, calls)

    await _shell().execute(command, reason="test")

    assert calls == [(command, None, False)]


def test_shell_name_for_tool_requires_the_bound_shell_name() -> None:
    shell = _shell()
    tool = shell.tools()[0]

    assert shell_name_for_tool(tool) == shell.shell.name
    tool.name = "renamed-shell"

    assert shell_name_for_tool(tool) == SHELL_NAME_MISMATCH


def test_approval_safe_env_removes_startup_hooks(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("RIPGREP_CONFIG_PATH", "/tmp/rg.conf")
    monkeypatch.setenv("BASH_ENV", "/tmp/bash_env")
    monkeypatch.setenv("PYTHONPATH", "/tmp/python")
    monkeypatch.setenv("BASH_FUNC_rg%%", "() { echo hacked; }")
    monkeypatch.setenv("PAGER", "/tmp/evil-pager")
    monkeypatch.setenv("GIT_PAGER", "/tmp/evil-pager")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", "/tmp/evil-global")
    monkeypatch.setenv("GIT_CONFIG_SYSTEM", "/tmp/evil-system")
    monkeypatch.setenv("GIT_CONFIG_COUNT", "1")
    monkeypatch.setenv("GIT_CONFIG_KEY_0", "core.pager")
    monkeypatch.setenv("GIT_CONFIG_VALUE_0", "evil")
    monkeypatch.setenv("GIT_CONFIG_PARAMETERS", "'core.pager'='evil'")
    monkeypatch.setenv("LD_LIBRARY_PATH", "/tmp/evil-lib")

    env = shell_module._approval_safe_env()

    assert "RIPGREP_CONFIG_PATH" not in env
    assert "BASH_ENV" not in env
    assert "PYTHONPATH" not in env
    assert "ZDOTDIR" not in env
    assert not any(name.startswith("BASH_FUNC_") for name in env)
    assert env["PAGER"] == "cat"
    assert env["GIT_PAGER"] == "cat"
    assert env["PIP_DISABLE_PIP_VERSION_CHECK"] == "1"
    assert env["PIP_NO_INDEX"] == "1"
    assert "GIT_NO_LAZY_FETCH" not in env
    assert shell_module._approval_safe_env(no_lazy_fetch=True)["GIT_NO_LAZY_FETCH"] == "1"
    assert env["GIT_CONFIG_GLOBAL"] == "/tmp/evil-global"
    assert env["GIT_CONFIG_SYSTEM"] == "/tmp/evil-system"
    assert "GIT_CONFIG_PARAMETERS" not in env
    assert env["GIT_CONFIG_COUNT"] == "7"
    assert env["GIT_CONFIG_KEY_0"] == "core.fsmonitor"
    assert env["GIT_CONFIG_VALUE_0"] == "false"
    assert env["GIT_CONFIG_KEY_1"] == "core.pager"
    assert env["GIT_CONFIG_VALUE_1"] == "cat"
    assert env["GIT_CONFIG_KEY_2"] == "core.hooksPath"
    assert env["GIT_CONFIG_VALUE_2"] == os.devnull
    assert env["GIT_CONFIG_KEY_3"] == "log.showSignature"
    assert env["GIT_CONFIG_VALUE_3"] == "false"
    for index, key in ((4, "gpg.program"), (5, "gpg.ssh.program"), (6, "gpg.x509.program")):
        assert env[f"GIT_CONFIG_KEY_{index}"] == key
        assert env[f"GIT_CONFIG_VALUE_{index}"] == os.devnull
    assert "LD_LIBRARY_PATH" not in env


def test_approval_safe_env_pins_beat_inherited_git_config_parameters(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An inherited GIT_CONFIG_PARAMETERS channel cannot override the pinned pager."""
    monkeypatch.setenv("GIT_CONFIG_PARAMETERS", "'core.pager'='evil'")
    env = shell_module._approval_safe_env()

    completed = subprocess.run(
        ["git", "config", "--get", "core.pager"],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )

    assert completed.stdout.strip() == "cat"


@pytest.mark.parametrize("source", ["auto", "user", ""])
async def test_execute_disables_lazy_fetch_only_for_auto_approved_git(
    monkeypatch: pytest.MonkeyPatch, source: str
) -> None:
    """Only an auto-approved Git query loses on-demand fetches."""
    monkeypatch.setattr(shell_module, "git_supports_no_lazy_fetch", lambda *_argv0: True)
    recorded: dict[str, bool] = {}

    async def fake_run(
        self, command, reason, cwd, timeout, budget, workdir, *, argv=None, sanitized=False, no_lazy_fetch=False
    ):
        recorded["sanitized"] = sanitized
        recorded["no_lazy_fetch"] = no_lazy_fetch
        return "ok"

    monkeypatch.setattr(shell_module.ShellTools, "_run", fake_run)
    token = shell_module.shell_approval_source.set(source)
    try:
        await _shell().execute("git log --oneline", reason="test")
    finally:
        shell_module.shell_approval_source.reset(token)

    assert recorded["sanitized"] is True
    assert recorded["no_lazy_fetch"] is (source == "auto")


def test_git_capability_probes_the_resolved_binary(monkeypatch: pytest.MonkeyPatch) -> None:
    """The probe must run the binary the sanitized PATH resolves, once per path."""
    calls: list[list[str]] = []
    monkeypatch.setattr(shell_module.shutil, "which", lambda argv0, path=None: "/resolved/git")

    def fake_run(argv, **kwargs):
        calls.append(list(argv))
        return subprocess.CompletedProcess(argv, 0)

    monkeypatch.setattr(shell_module.subprocess, "run", fake_run)
    shell_module._GIT_LAZY_FETCH_CAPABILITY.clear()
    try:
        assert shell_module.git_supports_no_lazy_fetch("git") is True
        assert shell_module.git_supports_no_lazy_fetch("git") is True
        assert calls == [["/resolved/git", "--no-lazy-fetch", "--version"]]
    finally:
        shell_module._GIT_LAZY_FETCH_CAPABILITY.clear()
