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
    assert flags == ["--__sandbox-selection=process:off", "--no-sandbox"]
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


def test_unavailable_policy_environment_matches_startup(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(guard.ENV_ON_UNAVAILABLE, "warn")
    freeze_process_env()
    _, decision = guard.decide(["run", "test"], tmp_path)
    assert load_settings().settings.sandbox_files_on_unavailable == decision.on_unavailable == "warn"


def test_invalid_legacy_selector_warns_at_startup(tmp_path: Path) -> None:
    plant_owner_only_bytes(tmp_path / "settings.yaml", b"sandbox.files.enabled: sometimes\n")
    _, decision = guard.decide(["run", "test"], tmp_path, env={})
    assert any("sandbox.files.enabled" in warning for warning in decision.configuration_warnings)


@pytest.mark.parametrize("key", ["main.allow_paths", "commands.allow_paths", "commands.write_paths", "floor.extra"])
@pytest.mark.parametrize("mixed", [False, True])
def test_path_lists_are_loaded_and_changes_deferred(key: str, mixed: bool) -> None:
    config = get_platform().config_dir
    config.mkdir(parents=True, exist_ok=True)
    name = f"sandbox.files.{key}"
    path = config / "settings.yaml"
    freeze_process_env()
    extra = ", 12" if mixed else ""
    plant_owner_only_bytes(path, f'{name}: ["/first,one", "/second"{extra}]\n'.encode())
    initial = load_settings(manual_reload=True)
    assert any(warning.key == name for warning in initial.warnings) is mixed
    assert initial.file_values[name.replace(".", "_")] == "/first,one\n/second"
    try:
        install_process_settings(initial)
        plant_owner_only_bytes(path, f'{name}: ["/third"{extra}]\n'.encode())
        changed = load_settings(manual_reload=True)
        effective, deferred = route_restart_settings(changed, initial)
        assert name in deferred
        assert effective.settings == initial.settings
    finally:
        reset_process_settings()


@pytest.mark.parametrize(
    "document",
    [
        b"sandbox.backend: process\nsandbox.enabled: true\n",
        b"sandbox.files.enabled: true\n",
        b"session.title.auto: false\n",
    ],
)
def test_fork_reload_reports_only_effective_process_changes(monkeypatch: pytest.MonkeyPatch, document: bytes) -> None:
    from chrys.foundation.sandbox.selection import SandboxSelection

    path = get_platform().config_dir / "settings.yaml"
    path.parent.mkdir(parents=True, exist_ok=True)
    plant_owner_only_bytes(path, document)
    freeze_process_env()
    selection = SandboxSelection("process", True)
    monkeypatch.setattr(guard, "_fork_selection", selection)
    _, launch = guard.decide(["--sandbox"], path.parent, env={})
    monkeypatch.setattr(guard, "_launch_decision", launch)
    current = load_settings()
    try:
        install_process_settings(current)
        active, deferred = route_restart_settings(load_settings(manual_reload=True), current)
        assert active.settings.sandbox_selection() == selection
        assert not deferred
        path.write_bytes(b"sandbox.backend: process\nsandbox.enabled: false\n")
        effective, deferred = route_restart_settings(load_settings(), current)
        assert effective.settings.sandbox_selection() == selection
        assert "sandbox.enabled" in deferred
        path.write_bytes(document)
        guard.clear_fork_selection()
        active, deferred = route_restart_settings(load_settings(manual_reload=True), active)
        assert active.settings.sandbox_selection() == selection
        assert not deferred
        path.write_bytes(b"sandbox.backend: process\nsandbox.enabled: false\n")
        active, deferred = route_restart_settings(load_settings(manual_reload=True), active)
        assert active.settings.sandbox_selection() == selection
        assert "sandbox.enabled" in deferred
    finally:
        reset_process_settings()


def test_fork_without_parent_environment_releases_the_synthetic_cli_origin(monkeypatch: pytest.MonkeyPatch) -> None:
    from chrys.foundation.config.spec import Source

    config = get_platform().config_dir
    freeze_process_env()
    monkeypatch.setattr(guard, "_fork_selection", None)
    _, parent = guard.decide([], config, env={"CHRYS_FILE_SANDBOX": "1"})
    monkeypatch.setattr(guard, "_launch_decision", parent)
    _, child = guard.decide(guard.restore_fork_selection(guard.fork_flags()), config, env={})
    monkeypatch.setattr(guard, "_launch_decision", child)
    current = load_settings()
    try:
        install_process_settings(current)
        active, deferred = route_restart_settings(load_settings(manual_reload=True), current)
        assert not deferred
        assert active.settings.sandbox_selection() == current.settings.sandbox_selection()
        assert active.next_source_for("sandbox.backend").layer is Source.DEFAULT
        assert active.next_source_for("sandbox.files.enabled").layer is Source.DEFAULT
        assert active.settings.sandbox_selection().enabled
        assert active.sandbox_next_start["sandbox.files.enabled"][0] is False
        assert active.sandbox_next_start["sandbox.enabled"][0] is False
        assert not active.sandbox_next_start["sandbox.backend"][0]
    finally:
        reset_process_settings()


@pytest.mark.parametrize("manual", [True, False])
@pytest.mark.parametrize(
    "document,flag",
    [
        (b"sandbox.files.enabled: false\n", "--sandbox"),
        (b"sandbox.files.enabled: true\n", "--no-sandbox"),
        (b"sandbox.enabled: false\n", "--sandbox"),
        (b"sandbox.backend: process\nsandbox.enabled: true\n", "--no-sandbox"),
    ],
)
def test_fork_preserves_explicit_process_flag_on_reload(
    monkeypatch: pytest.MonkeyPatch, document: bytes, flag: str, manual: bool
) -> None:
    path = get_platform().config_dir / "settings.yaml"
    path.parent.mkdir(parents=True, exist_ok=True)
    plant_owner_only_bytes(path, document)
    freeze_process_env()
    monkeypatch.setattr(guard, "_fork_selection", None)
    _, parent = guard.decide([flag], path.parent, env={})
    monkeypatch.setattr(guard, "_launch_decision", parent)
    flags = guard.restore_fork_selection(guard.fork_flags())
    rest, child = guard.decide(flags, path.parent, env={})
    assert rest == []
    monkeypatch.setattr(guard, "_launch_decision", child)
    current = load_settings()
    try:
        install_process_settings(current)
        active, deferred = route_restart_settings(load_settings(manual_reload=manual), current)
        assert active.settings.sandbox_selection() == current.settings.sandbox_selection()
        assert not deferred
    finally:
        reset_process_settings()


@pytest.mark.parametrize("source", ["cli", "env"])
def test_temporary_process_request_after_disabling_jiuwenbox(monkeypatch, source):
    config = get_platform().config_dir
    config.mkdir(parents=True, exist_ok=True)
    path = config / "settings.yaml"
    saved = b"sandbox:\n  backend: jiuwenbox\n  enabled: false\n  files:\n    enabled: false\n"
    plant_owner_only_bytes(path, saved)
    argv = ["--sandbox"] if source == "cli" else []
    env = {"CHRYS_FILE_SANDBOX": "1"} if source == "env" else {}
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    freeze_process_env()
    _, decision = guard.decide(argv, config, env=env)
    assert decision.backend == "process" and decision.enabled
    monkeypatch.setattr(guard, "_launch_decision", decision)
    for manual in (False, True):
        loaded = load_settings(manual_reload=manual)
        selection = loaded.settings.sandbox_selection()
        assert (selection.backend, selection.enabled, selection.problem) == ("process", True, "")
        assert loaded.provenance["sandbox.backend"] == loaded.provenance["sandbox.files.enabled"]
    _, regular = guard.decide([], config, env={})
    assert regular.backend == "jiuwenbox" and not regular.selected_enabled


@pytest.mark.parametrize("enabled,argv", [(True, ["--sandbox"]), (False, [])])
def test_jiuwenbox_still_rejects_simultaneous_or_conflicting_file_choices(tmp_path, enabled, argv):
    document = f"sandbox.backend: jiuwenbox\nsandbox.enabled: {str(enabled).lower()}\nsandbox.files.enabled: true\n"
    plant_owner_only_bytes(tmp_path / "settings.yaml", document.encode())
    with pytest.raises(ValueError, match="conflicts"):
        guard.decide(argv, tmp_path, env={})
