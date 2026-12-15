# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Invalid edits and startup overrides must not change the running protection."""

from dataclasses import asdict, replace
from pathlib import Path
from unittest.mock import create_autospec

import pytest

from chrys.foundation import guard
from chrys.foundation.config.process_settings import (
    install_process_settings,
    reset_process_settings,
    route_restart_settings,
)
from chrys.foundation.config.settings import Settings
from chrys.foundation.config.settings_store import LoadedSettings
from chrys.foundation.models.session_env import SessionEnvironment
from chrys.service.sandbox import backend
from chrys.service.tools.builtins.shell import ShellTools


@pytest.mark.parametrize("explicit", [False, True])
async def test_conflicting_reload_preserves_jiuwenbox_and_never_runs_host_shell(
    explicit: bool, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    old = LoadedSettings(
        settings=Settings(sandbox_backend="jiuwenbox" if explicit else "", sandbox_enabled=True), provenance={}
    )
    candidate = replace(old, settings=replace(old.settings, sandbox_enabled=False, sandbox_files_enabled=True))
    if explicit:
        assert candidate.settings.sandbox_selection().problem
    monkeypatch.setattr(guard, "_launch_decision", guard.Decision(backend="jiuwenbox", selected_enabled=True))
    run_backend = create_autospec(backend.run_shell, side_effect=backend.SandboxError("test backend unavailable"))
    monkeypatch.setattr(backend, "run_shell", run_backend)
    try:
        install_process_settings(old)
        routed, deferred = route_restart_settings(candidate, old)
        shell = ShellTools(SessionEnvironment.capture(), settings=routed.settings)
        await shell.execute("echo UNPROTECTED > audit-host-marker", reason="Check reload protection")
        assert not (Path.cwd() / "audit-host-marker").exists()
        run_backend.assert_called_once()
        assert routed.settings.sandbox_selection() == old.settings.sandbox_selection()
        assert "sandbox.enabled" in deferred
    finally:
        reset_process_settings()


@pytest.mark.parametrize("environment", [False, True])
def test_reload_compares_actual_cli_or_environment_backend(
    environment: bool, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _, decision = guard.decide(
        ["run", "hello"] if environment else ["--sandbox", "run", "hello"],
        tmp_path,
        env={"CHRYS_FILE_SANDBOX": "1"} if environment else {},
    )
    monkeypatch.setattr(guard, "_launch_decision", decision)
    old = LoadedSettings(settings=Settings(), provenance={})
    candidate = replace(old, settings=replace(old.settings, sandbox_enabled=True))
    assert guard.runtime_selection(old.settings.sandbox_selection()).backend == "process"
    try:
        install_process_settings(old)
        routed, deferred = route_restart_settings(candidate, old)
        actual = guard.runtime_selection(routed.settings.sandbox_selection())
        assert (actual.backend, actual.enabled, actual.problem) == ("process", True, "")
        assert "sandbox.enabled" in deferred
    finally:
        reset_process_settings()


@pytest.mark.parametrize("enabled", [False, True])
@pytest.mark.parametrize("explicit", [False, True])
async def test_invalid_enable_reload_refuses_shell_and_corrected_reload_recovers(
    enabled: bool, explicit: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    from chrys.foundation.config.settings_store import load_settings

    monkeypatch.setattr(guard, "_launch_decision", None)
    env = {"CHRYS_SANDBOX_BACKEND": "jiuwenbox"} if explicit else {}
    old = load_settings(env={**env, "CHRYS_SANDBOX_ENABLED": str(enabled)})
    invalid = load_settings(env={**env, "CHRYS_SANDBOX_ENABLED": "yess"})
    run_backend = create_autospec(backend.run_shell, side_effect=backend.SandboxError("test backend unavailable"))
    monkeypatch.setattr(backend, "run_shell", run_backend)
    try:
        install_process_settings(old)
        rejected, _ = route_restart_settings(invalid, old)
        shell = ShellTools(SessionEnvironment.capture(), settings=rejected.settings)
        await shell.execute("echo UNPROTECTED > invalid-reload-marker", reason="Check invalid reload")
        assert not (Path.cwd() / "invalid-reload-marker").exists()
        assert "sandbox.enabled" in rejected.sealed_keys
        assert rejected.settings.sandbox_selection().problem
        run_backend.assert_not_called()
        for corrected in (False, True):
            valid = load_settings(env={**env, "CHRYS_SANDBOX_ENABLED": str(corrected)})
            recovered, deferred = route_restart_settings(valid, rejected)
            assert recovered.settings.sandbox_selection() == valid.settings.sandbox_selection()
            assert "sandbox.enabled" not in recovered.sealed_keys
            assert not deferred
    finally:
        reset_process_settings()


@pytest.mark.parametrize("flag", [False, True])
def test_explicit_legacy_disable_stays_effective_after_settings_load(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, flag: bool
) -> None:
    from chrys.foundation.config.process_env import freeze_process_env
    from chrys.foundation.config.settings_store import load_settings
    from chrys.foundation.config.spec import Source
    from chrys.foundation.platform import get_platform
    from tests.support.secure_files import plant_owner_only_bytes

    config = get_platform().config_dir
    config.mkdir(parents=True, exist_ok=True)
    plant_owner_only_bytes(config / "settings.yaml", b"sandbox.files.enabled: true\n")
    env = {"CHRYS_SANDBOX_BACKEND": "jiuwenbox", "CHRYS_SANDBOX_ENABLED": "1"}
    # CLI must outrank an opposing environment value as well as the file.
    env["CHRYS_FILE_SANDBOX"] = "1" if flag else "0"
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    _, decision = guard.decide(["--no-sandbox", "run"] if flag else ["run"], config, env=env)
    monkeypatch.setattr(guard, "_launch_decision", decision)
    freeze_process_env()
    loaded = load_settings(manual_reload=True)
    selection = guard.runtime_selection(loaded.settings.sandbox_selection())
    assert (selection.backend, selection.enabled, selection.problem) == ("jiuwenbox", True, "")
    assert loaded.settings.sandbox_files_enabled is False
    assert loaded.provenance["sandbox.files.enabled"].layer is (Source.CLI if flag else Source.ENV)
    assert loaded.file_values["sandbox_files_enabled"] is True
    # An injected environment stays hermetic, even with a real CLI decision installed.
    assert load_settings(env={"CHRYS_FILE_SANDBOX": "1"}).settings.sandbox_files_enabled is True
    for key in ("CHRYS_SANDBOX_ENABLED", "CHRYS_SANDBOX_BACKEND"):
        invalid = load_settings(env={**env, key: "invalid"})
        assert guard.runtime_selection(invalid.settings.sandbox_selection()).problem


@pytest.mark.parametrize("enabled", [False, True])
@pytest.mark.parametrize("flag", [False, True])
def test_explicit_process_switch_matches_loaded_selection(
    monkeypatch: pytest.MonkeyPatch, enabled: bool, flag: bool
) -> None:
    from chrys.foundation.config.process_env import freeze_process_env
    from chrys.foundation.config.settings_store import load_settings
    from chrys.foundation.platform import get_platform
    from tests.support.secure_files import plant_owner_only_bytes

    config = get_platform().config_dir
    config.mkdir(parents=True, exist_ok=True)
    plant_owner_only_bytes(
        config / "settings.yaml",
        f"sandbox.backend: process\nsandbox.enabled: {str(not enabled).lower()}\n".encode(),
    )
    env = {"CHRYS_FILE_SANDBOX": str(not enabled if flag else enabled)}
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    _, decision = guard.decide(
        ["--sandbox" if enabled else "--no-sandbox", "run"] if flag else ["run"], config, env=env
    )
    monkeypatch.setattr(guard, "_launch_decision", decision)
    freeze_process_env()
    loaded = load_settings()
    selection = guard.runtime_selection(loaded.settings.sandbox_selection())
    assert (selection.backend, selection.enabled, selection.problem) == ("process", enabled, "")


def test_legacy_override_cannot_reattribute_a_rejected_common_enable() -> None:
    from chrys.foundation.config.settings_store import load_settings
    from chrys.foundation.config.spec import Source

    loaded = load_settings(
        env={"CHRYS_SANDBOX_BACKEND": "process", "CHRYS_SANDBOX_ENABLED": "typo", "CHRYS_FILE_SANDBOX": "1"}
    )
    assert loaded.settings.sandbox_selection().problem
    assert loaded.settings.sandbox_enabled is False
    assert loaded.source_for("sandbox.enabled").layer is Source.DEFAULT
    assert loaded.sealed_keys == frozenset({"sandbox.enabled"})


@pytest.mark.parametrize("enable", ["true", "yess"])
def test_backend_switch_holds_all_running_settings_until_restart(enable, monkeypatch):
    from chrys.foundation.config.process_env import freeze_process_env
    from chrys.foundation.config.settings_store import load_settings
    from chrys.foundation.config.user_settings import user_settings_path
    from tests.support.secure_files import plant_owner_only_bytes

    monkeypatch.setattr(guard, "_launch_decision", None)
    freeze_process_env()
    path = user_settings_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    plant_owner_only_bytes(
        path,
        b"sandbox.backend: jiuwenbox\nsandbox.enabled: true\nsandbox.url: http://localhost:9000\nsandbox.token: test-secret\nsandbox.network: offline\n",
    )
    old = load_settings()
    plant_owner_only_bytes(
        path,
        f"sandbox.backend: process\nsandbox.enabled: {enable}\nsandbox.network: guarded\nllm.retry.max_transient: 3\n".encode(),
    )
    candidate = load_settings(manual_reload=True)
    try:
        install_process_settings(old)
        routed, deferred = route_restart_settings(candidate, old)
        for name in ("sandbox_backend", "sandbox_enabled", "sandbox_url", "sandbox_token", "sandbox_network"):
            assert asdict(routed.settings)[name] == asdict(old.settings)[name]
        assert routed.settings.sandbox_selection() == old.settings.sandbox_selection()
        assert routed.sealed_keys == old.sealed_keys
        assert routed.settings.max_transient_retries == 3
        assert routed.provenance["sandbox.url"] == old.provenance["sandbox.url"]
        assert "sandbox.backend" in deferred
    finally:
        reset_process_settings()


def test_same_backend_connection_and_network_settings_still_reload(monkeypatch):
    monkeypatch.setattr(guard, "_launch_decision", None)
    old = LoadedSettings(
        settings=Settings(
            sandbox_backend="jiuwenbox",
            sandbox_enabled=True,
            sandbox_url="http://old:9000",
            sandbox_token="old",
            sandbox_network="offline",
        ),
        provenance={},
    )
    candidate = replace(
        old,
        settings=replace(
            old.settings,
            sandbox_url="http://new:9000",
            sandbox_token="new",
            sandbox_network="guarded",
            max_transient_retries=3,
        ),
    )
    try:
        install_process_settings(old)
        routed, deferred = route_restart_settings(candidate, old)
        assert routed.settings.sandbox_url == "http://new:9000"
        assert routed.settings.sandbox_token == "new"
        assert routed.settings.sandbox_network == "guarded"
        assert routed.settings.max_transient_retries == 3
        assert not deferred
    finally:
        reset_process_settings()
