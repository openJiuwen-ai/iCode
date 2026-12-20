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
@pytest.mark.parametrize("enabled", [True, False])
def test_new_window_keeps_running_jiuwenbox_while_pending_process_switch_waits_for_restart(
    enabled: bool, pending_disk_yaml: bytes, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    config = home / ("chrys" if sys.platform == "win32" else ".chrys")
    config.mkdir(parents=True)
    if enabled:
        plant_owner_only_bytes(config / "settings.yaml", b"sandbox.backend: jiuwenbox\nsandbox.enabled: true\n")
    _, parent = guard.decide([], config, env={})
    assert (parent.backend, parent.selected_enabled, parent.enabled, parent.source) == (
        "jiuwenbox",
        enabled,
        False,
        "settings" if enabled else "default",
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
        enabled,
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
        enabled,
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
        held, deferred = route_restart_settings(pending, in_force)
        assert "sandbox.backend" in deferred
        # Unrelated previews (such as workflow settings preview) calling route_restart_settings
        # must not mutate global guard fork flags when no window selection is supplied.
        assert guard.fork_flags() == ["--__sandbox-selection=jiuwenbox:off", "--no-sandbox"]
        plant_owner_only_bytes(config / "settings.yaml", b"sandbox.backend: process\nsandbox.enabled: true\n")
        monkeypatch.setattr(launcher, "_entrypoint_argv", lambda: [sys.executable, "-c", _CHILD])
        env = {k: v for k, v in os.environ.items() if not k.startswith(("CHRYS_", "OTEL_"))}
        env.update(HOME=str(home), USERPROFILE=str(home), APPDATA=str(home), CHRYS_OTEL="0")
        live_selection = guard.runtime_selection(held.settings.sandbox_selection())
        done = subprocess.run(
            launcher.build_chrys_tui_argv("live-reloaded-jiuwenbox", sandbox_selection=live_selection),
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


_FORKED_RELOAD_CHILD = r"""
import json, os, sys
from pathlib import Path
from chrys.app.cli.app import _enable_sandbox
from chrys.app.tui.screens.settings.provenance import provenance_view
from chrys.foundation import guard
from chrys.foundation.config.process_env import freeze_process_env
from chrys.foundation.config.process_settings import install_process_settings, route_restart_settings
from chrys.foundation.config.settings_store import load_settings
from chrys.foundation.config.user_settings import user_settings_path

rest = _enable_sandbox(sys.argv[1:])
freeze_process_env()
startup = load_settings()
install_process_settings(startup)
editable_at_startup = provenance_view(startup, "sandbox.enabled").editable
settings_path = user_settings_path()
settings_path.write_bytes(b"sandbox.backend: jiuwenbox\nsandbox.enabled: false\n")
if os.name != "nt":
    settings_path.chmod(0o600)
candidate_off = load_settings(manual_reload=True)
reloaded_off, deferred_off = route_restart_settings(candidate_off, startup)
settings_path.write_bytes(b"sandbox.backend: process\nsandbox.enabled: true\n")
if os.name != "nt":
    settings_path.chmod(0o600)
candidate_process = load_settings(manual_reload=True)
reloaded_process, deferred_process = route_restart_settings(candidate_process, reloaded_off)
print(json.dumps({
    "startup_backend": startup.settings.sandbox_backend,
    "startup_enabled": startup.settings.sandbox_enabled,
    "editable_at_startup": editable_at_startup,
    "reloaded_backend": reloaded_off.settings.sandbox_backend,
    "reloaded_enabled": reloaded_off.settings.sandbox_enabled,
    "deferred_off": list(deferred_off),
    "pending_backend": reloaded_process.settings.sandbox_backend,
    "pending_enabled": reloaded_process.settings.sandbox_enabled,
    "deferred_process": list(deferred_process),
}))
"""


def test_forked_jiuwenbox_window_can_live_reload_enabled_from_settings_yaml(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    config = home / ("chrys" if sys.platform == "win32" else ".chrys")
    config.mkdir(parents=True)
    plant_owner_only_bytes(config / "settings.yaml", b"sandbox.backend: jiuwenbox\nsandbox.enabled: true\n")
    _, parent = guard.decide([], config, env={})
    monkeypatch.setattr(guard, "_launch_decision", parent)
    monkeypatch.setattr(launcher, "_entrypoint_argv", lambda: [sys.executable, "-c", _FORKED_RELOAD_CHILD])
    env = {k: v for k, v in os.environ.items() if not k.startswith(("CHRYS_", "OTEL_"))}
    env.update(HOME=str(home), USERPROFILE=str(home), APPDATA=str(home), CHRYS_OTEL="0")
    done = subprocess.run(
        launcher.build_chrys_tui_argv("forked-jiuwenbox-reload"),
        cwd=home,
        env=env,
        capture_output=True,
        text=True,
        timeout=20,
        check=False,
    )
    assert done.returncode == 0, done.stdout + done.stderr
    result = json.loads(done.stdout.strip().splitlines()[-1])
    assert result["startup_backend"] == "jiuwenbox"
    assert result["startup_enabled"] is True
    assert result["editable_at_startup"] is True
    assert result["reloaded_backend"] == "jiuwenbox"
    assert result["reloaded_enabled"] is False
    assert result["deferred_off"] == []
    assert result["pending_backend"] == "jiuwenbox"
    assert result["pending_enabled"] is False
    assert "sandbox.backend" in result["deferred_process"]


_FORKED_RESTORE_CHILD = r"""
import asyncio, json, os, sys
from pathlib import Path
from types import SimpleNamespace
from chrys.app.cli.app import _enable_sandbox
from chrys.foundation.config.context import EvalContext
from chrys.foundation.config.process_settings import route_restart_settings
from chrys.foundation.config.settings_store import SettingsHandle, load_settings
from chrys.orchestration.engine.session_lifecycle import SessionLifecycle
from chrys.orchestration.startup import bootstrap_runtime

rest = _enable_sandbox(sys.argv[1:])
root = Path(os.getcwd())
other_ws = root / "other-ws"
third_ws = root / "third-ws"
other_ws.mkdir(exist_ok=True)
third_ws.mkdir(exist_ok=True)
bootstrap = bootstrap_runtime(workdir=root)
handle = SettingsHandle(bootstrap.loaded)
# Direct workspace-switch settings load must preserve the inherited selection.
direct_switch = load_settings(workdir=other_ws)
fake_lifecycle = SimpleNamespace(
    _settings_handle=handle,
    _reload_eval_context=lambda: EvalContext(frontend_default_max_transient_retries=3),
    _session_pin_overrides=lambda: {},
)
staged = asyncio.run(SessionLifecycle.stage_workspace_settings(fake_lifecycle, str(other_ws)))
handle.install(staged)
# Preparing an explicit reload reads YAML while ordinary loads still inherit.
candidate_reload = load_settings(workdir=other_ws, manual_reload=True)
reloaded, deferred = route_restart_settings(candidate_reload, handle.base)
after_candidate_switch = load_settings(workdir=third_ws)
print(json.dumps({
    "startup_enabled": bootstrap.loaded.settings.sandbox_enabled,
    "direct_switch_enabled": direct_switch.settings.sandbox_enabled,
    "direct_switch_layer": direct_switch.source_for("sandbox.enabled").layer.name,
    "after_restore_enabled": staged.settings.sandbox_enabled,
    "after_restore_layer": staged.source_for("sandbox.enabled").layer.name,
    "after_explicit_reload_enabled": reloaded.settings.sandbox_enabled,
    "after_explicit_reload_layer": reloaded.source_for("sandbox.enabled").layer.name,
    "after_candidate_switch_enabled": after_candidate_switch.settings.sandbox_enabled,
    "deferred": list(deferred),
}))
"""


def test_forked_jiuwenbox_window_keeps_inherited_value_across_initial_restore_until_reload(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    config = home / ("chrys" if sys.platform == "win32" else ".chrys")
    config.mkdir(parents=True)
    # Disk says jiuwenbox:false, while parent enabled jiuwenbox via env var.
    plant_owner_only_bytes(config / "settings.yaml", b"sandbox.backend: jiuwenbox\nsandbox.enabled: false\n")
    _, parent = guard.decide(
        [],
        config,
        env={"CHRYS_SANDBOX_BACKEND": "jiuwenbox", "CHRYS_SANDBOX_ENABLED": "1", "CHRYS_FILE_SANDBOX": "0"},
    )
    assert (parent.backend, parent.selected_enabled, parent.enabled) == ("jiuwenbox", True, False)
    monkeypatch.setattr(guard, "_launch_decision", parent)
    monkeypatch.setattr(launcher, "_entrypoint_argv", lambda: [sys.executable, "-c", _FORKED_RESTORE_CHILD])
    env = {k: v for k, v in os.environ.items() if not k.startswith(("CHRYS_", "OTEL_"))}
    env.update(HOME=str(home), USERPROFILE=str(home), APPDATA=str(home), CHRYS_OTEL="0")
    done = subprocess.run(
        launcher.build_chrys_tui_argv("forked-jiuwenbox-restore"),
        cwd=home,
        env=env,
        capture_output=True,
        text=True,
        timeout=20,
        check=False,
    )
    assert done.returncode == 0, done.stdout + done.stderr
    result = json.loads(done.stdout.strip().splitlines()[-1])
    assert result["startup_enabled"] is True
    assert result["direct_switch_enabled"] is True
    assert result["direct_switch_layer"] == "CLI"
    assert result["after_restore_enabled"] is True
    assert result["after_restore_layer"] == "CLI"
    assert result["after_explicit_reload_enabled"] is False
    assert result["after_explicit_reload_layer"] == "USER"
    assert result["after_candidate_switch_enabled"] is True
    assert result["deferred"] == []
