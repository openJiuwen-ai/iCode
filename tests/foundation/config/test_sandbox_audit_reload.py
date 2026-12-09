# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Invalid edits and startup overrides must not change the running protection."""

from dataclasses import replace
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
