# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Legacy and common selectors retain protection across reload and launch boundaries."""

from dataclasses import replace
from pathlib import Path
from unittest.mock import create_autospec

import pytest

from chrys.foundation import guard
from chrys.foundation.config.process_env import freeze_process_env
from chrys.foundation.config.process_settings import (
    install_process_settings,
    reset_process_settings,
    route_restart_settings,
)
from chrys.foundation.config.settings import Settings
from chrys.foundation.config.settings_store import LoadedSettings, load_settings
from chrys.foundation.platform import get_platform
from tests.support.secure_files import plant_owner_only_bytes


@pytest.mark.parametrize("explicit", [False, True])
@pytest.mark.parametrize("reverse", [False, True])
def test_effective_backend_switch_holds_enable_until_restart(explicit: bool, reverse: bool) -> None:
    jiuwenbox = Settings(sandbox_enabled=True, sandbox_backend="jiuwenbox" if explicit else "")
    process = Settings(
        sandbox_files_enabled=not explicit, sandbox_backend="process" if explicit else "", sandbox_enabled=explicit
    )
    before, after = (process, jiuwenbox) if reverse else (jiuwenbox, process)
    current = LoadedSettings(settings=before, provenance={})
    try:
        install_process_settings(current)
        effective, deferred = route_restart_settings(replace(current, settings=after), current)
        assert effective.settings.sandbox_selection() == before.sandbox_selection()
        assert deferred
    finally:
        reset_process_settings()


@pytest.mark.parametrize("backend", ["", "jiuwenbox", "process"])
@pytest.mark.parametrize("enabled", [False, True])
@pytest.mark.parametrize("environment", [False, True])
def test_common_selection_outranks_project_legacy_switch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, backend: str, enabled: bool, environment: bool
) -> None:
    config = get_platform().config_dir
    config.mkdir(parents=True, exist_ok=True)
    project = tmp_path / "project"
    (project / ".chrys").mkdir(parents=True)
    document = "workdir.config_enabled: true\n"
    env = {}
    if environment:
        env = {"CHRYS_SANDBOX_ENABLED": str(enabled)}
        if backend:
            env["CHRYS_SANDBOX_BACKEND"] = backend
        for key, value in env.items():
            monkeypatch.setenv(key, value)
    else:
        document += f"sandbox.enabled: {str(enabled).lower()}\n"
        if backend:
            document += f"sandbox.backend: {backend}\n"
    plant_owner_only_bytes(config / "settings.yaml", document.encode())
    plant_owner_only_bytes(project / ".chrys/settings.yaml", b"sandbox.files.enabled: true\n")
    freeze_process_env()
    loaded = load_settings(workdir=project)
    selection = loaded.settings.sandbox_selection()
    assert (selection.backend, selection.enabled, selection.problem) == (backend or "jiuwenbox", enabled, "")
    _, decision = guard.decide(["run", "hello"], config, env=env, resolve_launch_roots=lambda _: [str(project)])
    assert (decision.backend, decision.selected_enabled) == (selection.backend, selection.enabled)


def test_project_legacy_request_still_works_without_common_selection(tmp_path: Path) -> None:
    config = get_platform().config_dir
    config.mkdir(parents=True, exist_ok=True)
    project = tmp_path / "project"
    (project / ".chrys").mkdir(parents=True)
    plant_owner_only_bytes(config / "settings.yaml", b"workdir.config_enabled: true\n")
    plant_owner_only_bytes(project / ".chrys/settings.yaml", b"sandbox.files.enabled: true\n")
    freeze_process_env()
    selection = load_settings(workdir=project).settings.sandbox_selection()
    _, decision = guard.decide(["run", "hello"], config, env={}, resolve_launch_roots=lambda _: [str(project)])
    assert (selection.backend, selection.enabled, selection.problem) == ("process", True, "")
    assert decision.enabled is True and decision.source == "workdir"


@pytest.mark.parametrize("source", ["env", "settings"])
def test_explicit_common_process_disable_survives_new_window(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, source: str
) -> None:
    plant_owner_only_bytes(
        tmp_path / "settings.yaml",
        f"sandbox.backend: process\nsandbox.enabled: {str(source == 'env').lower()}\n".encode(),
    )
    env = {"CHRYS_SANDBOX_ENABLED": "0"} if source == "env" else {}
    _, parent = guard.decide(["run", "hello"], tmp_path, env=env)
    assert parent.enabled is False
    assert parent.source == source
    monkeypatch.setattr(guard, "_launch_decision", parent)
    flags = guard.fork_flags()
    assert flags == (["--__sandbox-selection=process:off"] if source == "env" else []) + ["--no-sandbox"]
    _, child = guard.decide([*flags, "run", "hello"], tmp_path, env={})
    assert child.enabled is False


async def test_deferred_backend_switch_cannot_fall_through_to_host_shell(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from chrys.foundation.models.session_env import SessionEnvironment
    from chrys.service.sandbox import backend
    from chrys.service.tools.builtins.shell import ShellTools

    current = LoadedSettings(settings=Settings(sandbox_enabled=True), provenance={})
    candidate = replace(current, settings=replace(current.settings, sandbox_enabled=False, sandbox_files_enabled=True))
    monkeypatch.setattr(
        guard, "_launch_decision", guard.Decision(backend="jiuwenbox", selected_enabled=True, source="settings")
    )
    monkeypatch.chdir(tmp_path)
    run_backend = create_autospec(backend.run_shell, side_effect=backend.SandboxError("backend unavailable"))
    monkeypatch.setattr(backend, "run_shell", run_backend)
    try:
        install_process_settings(current)
        effective, deferred = route_restart_settings(candidate, current)
        assert deferred
        shell = ShellTools(SessionEnvironment.capture(), settings=effective.settings)
        await shell.execute("echo UNPROTECTED > route-marker.txt", reason="Check deferred backend routing")
        assert not (tmp_path / "route-marker.txt").exists()
        run_backend.assert_called_once()
    finally:
        reset_process_settings()
