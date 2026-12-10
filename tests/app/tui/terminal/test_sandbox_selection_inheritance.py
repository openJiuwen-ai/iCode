# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A terminal host may start the new window without the parent's environment."""

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from chrys.app.tui.terminal import launcher
from chrys.foundation import guard
from tests.support.secure_files import plant_owner_only_bytes

_CHILD = r"""
import json, sys
from chrys.app.cli.app import _enable_sandbox
from chrys.foundation import guard
from chrys.foundation.config.process_env import freeze_process_env
from chrys.foundation.config.settings_store import load_settings
rest = _enable_sandbox(sys.argv[1:])
freeze_process_env()
selection = guard.runtime_selection(load_settings().settings.sandbox_selection())
print(json.dumps({"rest": rest, "backend": selection.backend, "enabled": selection.enabled,
                  "problem": selection.problem, "process_active": guard.current().active,
                  "fork_flags": guard.fork_flags()}))
"""


@pytest.mark.parametrize("legacy", [False, True])
@pytest.mark.parametrize("enabled", [False, True])
def test_new_window_preserves_environment_selected_jiuwenbox(
    enabled: bool, legacy: bool, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    config = home / ("chrys" if sys.platform == "win32" else ".chrys")
    config.mkdir(parents=True)
    plant_owner_only_bytes(
        config / "settings.yaml",
        b"sandbox.files.enabled: true\n" if legacy else b"sandbox.backend: process\nsandbox.enabled: true\n",
    )
    _, parent = guard.decide(
        ["run", "hello"],
        config,
        env={"CHRYS_SANDBOX_BACKEND": "jiuwenbox", "CHRYS_SANDBOX_ENABLED": str(enabled), "CHRYS_FILE_SANDBOX": "0"},
    )
    assert (parent.backend, parent.selected_enabled, parent.enabled) == ("jiuwenbox", enabled, False)
    monkeypatch.setattr(guard, "_launch_decision", parent)
    monkeypatch.setattr(launcher, "_entrypoint_argv", lambda: [sys.executable, "-c", _CHILD])
    argv = launcher.build_chrys_tui_argv("session-without-inherited-env")
    env = {key: value for key, value in os.environ.items() if not key.startswith(("CHRYS_", "OTEL_"))}
    env.update(HOME=str(home), USERPROFILE=str(home), APPDATA=str(home), CHRYS_OTEL="0")
    done = subprocess.run(argv, cwd=home, env=env, capture_output=True, text=True, timeout=20, check=False)
    assert done.returncode == 0, done.stdout + done.stderr
    result = json.loads(done.stdout.strip().splitlines()[-1])
    next_flags = result.pop("fork_flags")
    assert result == {
        "rest": ["__tui_subprocess__", "--session", "session-without-inherited-env"],
        "backend": "jiuwenbox",
        "enabled": enabled,
        "problem": "",
        "process_active": False,
    }
    again = subprocess.run(
        [sys.executable, "-c", _CHILD, "__tui_subprocess__", "--session", "session-without-inherited-env", *next_flags],
        cwd=home,
        env=env,
        capture_output=True,
        text=True,
        timeout=20,
        check=False,
    )
    assert again.returncode == 0, again.stdout + again.stderr
    following = json.loads(again.stdout.strip().splitlines()[-1])
    following.pop("fork_flags")
    assert following == result


@pytest.mark.parametrize("payload", ["unknown:on", "jiuwenbox:invalid", "process:invalid", "jiuwenbox:on:extra"])
def test_invalid_private_window_selection_stops_before_runtime(payload: str, tmp_path: Path) -> None:
    env = {key: value for key, value in os.environ.items() if not key.startswith("CHRYS_")}
    env.update(HOME=str(tmp_path), USERPROFILE=str(tmp_path), APPDATA=str(tmp_path), CHRYS_OTEL="0")
    child = subprocess.run(
        [sys.executable, "-c", _CHILD, "__tui_subprocess__", f"--__sandbox-selection={payload}"],
        cwd=tmp_path,
        env=env,
        capture_output=True,
        text=True,
        timeout=20,
        check=False,
    )
    assert child.returncode == 2
    assert "invalid sandbox selection" in child.stderr
    assert not child.stdout


def test_new_window_preserves_disabled_process_over_user_jiuwenbox(tmp_path, monkeypatch):
    home = tmp_path / "home"
    config = home / ("chrys" if sys.platform == "win32" else ".chrys")
    config.mkdir(parents=True)
    plant_owner_only_bytes(config / "settings.yaml", b"sandbox.backend: jiuwenbox\nsandbox.enabled: true\n")
    _, decision = guard.decide([], config, env={"CHRYS_SANDBOX_BACKEND": "process", "CHRYS_SANDBOX_ENABLED": "0"})
    monkeypatch.setattr(guard, "_launch_decision", decision)
    monkeypatch.setattr(launcher, "_entrypoint_argv", lambda: [sys.executable, "-c", _CHILD])
    env = {k: v for k, v in os.environ.items() if not k.startswith(("CHRYS_", "OTEL_"))}
    env.update(HOME=str(home), USERPROFILE=str(home), APPDATA=str(home), CHRYS_OTEL="0")
    done = subprocess.run(
        launcher.build_chrys_tui_argv("inherited"),
        cwd=home,
        env=env,
        capture_output=True,
        text=True,
        timeout=20,
        check=False,
    )
    assert done.returncode == 0, done.stdout + done.stderr
    result = json.loads(done.stdout.strip().splitlines()[-1])
    assert (result["backend"], result["enabled"], result["process_active"], result["problem"]) == (
        "process",
        False,
        False,
        "",
    )
