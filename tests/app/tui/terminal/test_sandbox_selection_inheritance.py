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


@pytest.mark.parametrize(
    "user_yaml",
    [
        b"sandbox.backend: jiuwenbox\nsandbox.enabled: true\n",
        b"sandbox.backend: jiuwenbox\nsandbox.enabled: false\n",
        b"sandbox.enabled: true\n",
    ],
)
@pytest.mark.parametrize("on_unavailable", ["refuse", "warn"])
def test_fork_flags_carry_enabled_process_over_user_jiuwenbox(
    user_yaml: bytes, on_unavailable: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    plant_owner_only_bytes(tmp_path / "settings.yaml", user_yaml)
    _, parent = guard.decide(
        [],
        tmp_path,
        env={
            "CHRYS_SANDBOX_BACKEND": "process",
            "CHRYS_SANDBOX_ENABLED": "1",
            "CHRYS_FILE_SANDBOX_ON_UNAVAILABLE": on_unavailable,
        },
    )
    assert (parent.backend, parent.enabled, parent.selected_enabled, parent.on_unavailable) == (
        "process",
        True,
        True,
        on_unavailable,
    )
    monkeypatch.setattr(guard, "_launch_decision", parent)
    flags = guard.fork_flags()
    assert flags == ["--__sandbox-selection=process:on", "--sandbox", f"--sandbox-on-unavailable={on_unavailable}"]
    for key in (
        "CHRYS_SANDBOX_BACKEND",
        "CHRYS_SANDBOX_ENABLED",
        "CHRYS_FILE_SANDBOX",
        "CHRYS_FILE_SANDBOX_ON_UNAVAILABLE",
    ):
        monkeypatch.setenv(key, "")
        os.environ.pop(key, None)
    child_argv = guard.restore_fork_selection(flags)
    _, child = guard.decide(child_argv, tmp_path, env=dict(os.environ))
    assert (child.backend, child.enabled, child.selected_enabled, child.on_unavailable) == (
        "process",
        True,
        True,
        on_unavailable,
    )


@pytest.mark.parametrize(
    "user_yaml",
    [
        b"sandbox.backend: jiuwenbox\nsandbox.enabled: true\n",
        b"sandbox.enabled: true\n",
    ],
)
def test_new_window_preserves_enabled_process_over_user_jiuwenbox(
    user_yaml: bytes, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    config = home / ("chrys" if sys.platform == "win32" else ".chrys")
    config.mkdir(parents=True)
    plant_owner_only_bytes(config / "settings.yaml", user_yaml)
    _, decision = guard.decide(
        [],
        config,
        env={
            "CHRYS_SANDBOX_BACKEND": "process",
            "CHRYS_SANDBOX_ENABLED": "1",
            "CHRYS_FILE_SANDBOX_ON_UNAVAILABLE": "warn",
        },
    )
    monkeypatch.setattr(guard, "_launch_decision", decision)
    monkeypatch.setattr(launcher, "_entrypoint_argv", lambda: [sys.executable, "-c", _CHILD])
    env = {k: v for k, v in os.environ.items() if not k.startswith(("CHRYS_", "OTEL_"))}
    env.update(HOME=str(home), USERPROFILE=str(home), APPDATA=str(home), CHRYS_OTEL="0")
    done = subprocess.run(
        launcher.build_chrys_tui_argv("inherited-process-on"),
        cwd=home,
        env=env,
        capture_output=True,
        text=True,
        timeout=20,
        check=False,
    )
    assert done.returncode == 0, done.stdout + done.stderr
    result = json.loads(done.stdout.strip().splitlines()[-1])
    next_flags = result.pop("fork_flags")
    assert (result["rest"], result["backend"], result["enabled"], result["problem"]) == (
        ["__tui_subprocess__", "--session", "inherited-process-on"],
        "process",
        True,
        "",
    )
    again = subprocess.run(
        [sys.executable, "-c", _CHILD, "__tui_subprocess__", "--session", "inherited-process-on", *next_flags],
        cwd=home,
        env=env,
        capture_output=True,
        text=True,
        timeout=20,
        check=False,
    )
    assert again.returncode == 0, again.stdout + again.stderr
    following = json.loads(again.stdout.strip().splitlines()[-1])
    assert (following["rest"], following["backend"], following["enabled"], following["problem"]) == (
        ["__tui_subprocess__", "--session", "inherited-process-on"],
        "process",
        True,
        "",
    )


@pytest.mark.parametrize(
    "pending_disk_yaml",
    [
        b"sandbox.backend: process\nsandbox.enabled: true\n",
        b"sandbox.backend: process\nsandbox.enabled: false\n",
        b"sandbox.backend: process\nsandbox.enabled: yess\n",
        b"sandbox.files.enabled: true\n",
    ],
)
def test_new_window_keeps_running_jiuwenbox_while_pending_process_switch_waits_for_restart(
    pending_disk_yaml: bytes, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    config = home / ("chrys" if sys.platform == "win32" else ".chrys")
    config.mkdir(parents=True)
    plant_owner_only_bytes(config / "settings.yaml", b"sandbox.backend: jiuwenbox\nsandbox.enabled: true\n")
    _, parent = guard.decide([], config, env={})
    assert (parent.backend, parent.selected_enabled, parent.enabled, parent.source) == (
        "jiuwenbox",
        True,
        False,
        "settings",
    )
    # User saved a pending backend switch on disk, but the parent has not restarted.
    plant_owner_only_bytes(config / "settings.yaml", pending_disk_yaml)
    monkeypatch.setattr(guard, "_launch_decision", parent)
    monkeypatch.setattr(launcher, "_entrypoint_argv", lambda: [sys.executable, "-c", _CHILD])
    env = {k: v for k, v in os.environ.items() if not k.startswith(("CHRYS_", "OTEL_"))}
    env.update(HOME=str(home), USERPROFILE=str(home), APPDATA=str(home), CHRYS_OTEL="0")
    done = subprocess.run(
        launcher.build_chrys_tui_argv("pending-switch-from-jiuwenbox"),
        cwd=home,
        env=env,
        capture_output=True,
        text=True,
        timeout=20,
        check=False,
    )
    assert done.returncode == 0, done.stdout + done.stderr
    result = json.loads(done.stdout.strip().splitlines()[-1])
    next_flags = result.pop("fork_flags")
    assert (result["rest"], result["backend"], result["enabled"], result["process_active"], result["problem"]) == (
        ["__tui_subprocess__", "--session", "pending-switch-from-jiuwenbox"],
        "jiuwenbox",
        True,
        False,
        "",
    )
    again = subprocess.run(
        [sys.executable, "-c", _CHILD, "__tui_subprocess__", "--session", "pending-switch-from-jiuwenbox", *next_flags],
        cwd=home,
        env=env,
        capture_output=True,
        text=True,
        timeout=20,
        check=False,
    )
    assert again.returncode == 0, again.stdout + again.stderr
    following = json.loads(again.stdout.strip().splitlines()[-1])
    assert (following["backend"], following["enabled"], following["process_active"], following["problem"]) == (
        "jiuwenbox",
        True,
        False,
        "",
    )


def test_new_window_keeps_running_process_while_pending_jiuwenbox_switch_waits_for_restart(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    config = home / ("chrys" if sys.platform == "win32" else ".chrys")
    config.mkdir(parents=True)
    plant_owner_only_bytes(
        config / "settings.yaml",
        b"sandbox.backend: process\nsandbox.enabled: true\nsandbox.files.on_unavailable: warn\n",
    )
    _, parent = guard.decide([], config, env={})
    assert (parent.backend, parent.selected_enabled, parent.enabled, parent.source) == (
        "process",
        True,
        True,
        "settings",
    )
    plant_owner_only_bytes(config / "settings.yaml", b"sandbox.backend: jiuwenbox\nsandbox.enabled: true\n")
    monkeypatch.setattr(guard, "_launch_decision", parent)
    monkeypatch.setattr(launcher, "_entrypoint_argv", lambda: [sys.executable, "-c", _CHILD])
    env = {k: v for k, v in os.environ.items() if not k.startswith(("CHRYS_", "OTEL_"))}
    env.update(HOME=str(home), USERPROFILE=str(home), APPDATA=str(home), CHRYS_OTEL="0")
    done = subprocess.run(
        launcher.build_chrys_tui_argv("pending-switch-from-process"),
        cwd=home,
        env=env,
        capture_output=True,
        text=True,
        timeout=20,
        check=False,
    )
    assert done.returncode == 0, done.stdout + done.stderr
    result = json.loads(done.stdout.strip().splitlines()[-1])
    assert (result["rest"], result["backend"], result["enabled"], result["problem"]) == (
        ["__tui_subprocess__", "--session", "pending-switch-from-process"],
        "process",
        True,
        "",
    )


def test_new_window_keeps_live_reloaded_jiuwenbox_enable_while_pending_process_switch_waits_for_restart(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from chrys.foundation.config.process_settings import (
        install_process_settings,
        reset_process_settings,
        route_restart_settings,
    )
    from chrys.foundation.config.settings import Settings
    from chrys.foundation.config.settings_store import LoadedSettings

    home = tmp_path / "home"
    config = home / ("chrys" if sys.platform == "win32" else ".chrys")
    config.mkdir(parents=True)
    plant_owner_only_bytes(config / "settings.yaml", b"sandbox.backend: jiuwenbox\nsandbox.enabled: false\n")
    _, parent = guard.decide([], config, env={})
    monkeypatch.setattr(guard, "_launch_decision", parent)
    startup = LoadedSettings(settings=Settings(sandbox_backend="jiuwenbox", sandbox_enabled=False), provenance={})
    reloaded = LoadedSettings(settings=Settings(sandbox_backend="jiuwenbox", sandbox_enabled=True), provenance={})
    pending = LoadedSettings(settings=Settings(sandbox_backend="process", sandbox_enabled=True), provenance={})
    try:
        install_process_settings(startup)
        in_force, _ = route_restart_settings(reloaded, startup)
        _held, deferred = route_restart_settings(pending, in_force)
        assert "sandbox.backend" in deferred
        plant_owner_only_bytes(config / "settings.yaml", b"sandbox.backend: process\nsandbox.enabled: true\n")
        monkeypatch.setattr(launcher, "_entrypoint_argv", lambda: [sys.executable, "-c", _CHILD])
        env = {k: v for k, v in os.environ.items() if not k.startswith(("CHRYS_", "OTEL_"))}
        env.update(HOME=str(home), USERPROFILE=str(home), APPDATA=str(home), CHRYS_OTEL="0")
        done = subprocess.run(
            launcher.build_chrys_tui_argv("live-reloaded-jiuwenbox"),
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
            "jiuwenbox",
            True,
            False,
            "",
        )
    finally:
        reset_process_settings()
