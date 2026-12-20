# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""One settings document selects the early process guard and the shell backend."""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path

import pytest

from chrys.foundation import guard
from chrys.foundation.config.process_settings import (
    install_process_settings,
    reset_process_settings,
    route_restart_settings,
)
from chrys.foundation.config.settings import Settings
from chrys.foundation.config.settings_store import LoadedSettings, load_settings
from tests.support.secure_files import plant_owner_only_bytes


@pytest.mark.parametrize("backend", ["jiuwenbox", "process"])
@pytest.mark.parametrize("enabled", [False, True])
def test_saved_selection_round_trips_through_user_yaml_and_startup(backend: str, enabled: bool) -> None:
    from chrys.foundation.config.process_env import freeze_process_env
    from chrys.foundation.config.settings_store import persist
    from chrys.foundation.config.user_settings import user_settings_path

    freeze_process_env()
    updates = {"sandbox.backend": backend, "sandbox.enabled": enabled}
    saved = persist(updates)
    assert saved.ok
    assert saved.written == updates
    assert type(saved.written["sandbox.backend"]) is str
    loaded = load_settings()
    assert type(loaded.settings.sandbox_backend) is str
    selection = loaded.settings.sandbox_selection()
    assert (selection.backend, selection.enabled, selection.problem) == (backend, enabled, "")
    _, decision = guard.decide(["run", "hello"], user_settings_path().parent, env={})
    assert type(decision.backend) is str
    assert (decision.backend, decision.selected_enabled) == (backend, enabled)
    assert decision.enabled is (enabled and backend == "process")


@pytest.mark.parametrize("nested", [False, True])
def test_user_file_selects_process_before_runtime_start(tmp_path: Path, nested: bool) -> None:
    content = (
        "sandbox:\n  enabled: true\n  backend: process\n"
        if nested
        else "sandbox.enabled: true\nsandbox.backend: process\n"
    )
    plant_owner_only_bytes(tmp_path / "settings.yaml", content.encode())
    rest, decision = guard.decide(["run", "hello"], tmp_path, env={})
    assert rest == ["run", "hello"]
    assert decision.enabled is True
    assert decision.source == "settings"


@pytest.mark.parametrize("backend", ["jiuwenbox", "process"])
@pytest.mark.parametrize("enabled", [False, True])
def test_environment_and_startup_choose_the_same_backend(tmp_path: Path, backend: str, enabled: bool) -> None:
    env = {"CHRYS_SANDBOX_BACKEND": backend, "CHRYS_SANDBOX_ENABLED": str(enabled)}
    loaded = load_settings(env=env)
    selection = loaded.settings.sandbox_selection()
    _, decision = guard.decide(["run", "hello"], tmp_path, env=env)
    assert (selection.backend, selection.enabled) == (backend, enabled)
    assert decision.enabled is (enabled and backend == "process")


@pytest.mark.parametrize("backend", ["typo", "process.example", "../../other"])
def test_invalid_backend_cannot_silently_select_host_or_jiuwenbox(tmp_path: Path, backend: str) -> None:
    env = {"CHRYS_SANDBOX_BACKEND": backend, "CHRYS_SANDBOX_ENABLED": "true"}
    loaded = load_settings(env=env)
    assert loaded.settings.sandbox_selection().problem
    assert replace(loaded.settings, sandbox_token="another").sandbox_selection().problem
    with pytest.raises(ValueError, match=r"sandbox\.backend"):
        guard.decide(["run", "hello"], tmp_path, env=env)


def test_legacy_selectors_conflict_before_the_process_guard_starts(tmp_path: Path) -> None:
    plant_owner_only_bytes(tmp_path / "settings.yaml", b"sandbox.enabled: true\nsandbox.files.enabled: true\n")
    with pytest.raises(ValueError, match="Both"):
        guard.decide(["run", "hello"], tmp_path, env={})
    selection = Settings(sandbox_enabled=True, sandbox_files_enabled=True).sandbox_selection()
    assert selection.problem


@pytest.mark.parametrize("backend", ["", "jiuwenbox"])
def test_existing_jiuwenbox_enable_still_selects_jiuwenbox(backend: str) -> None:
    selection = Settings(sandbox_enabled=True, sandbox_backend=backend).sandbox_selection()
    assert (selection.backend, selection.enabled, selection.problem) == ("jiuwenbox", True, "")


def test_existing_file_enable_still_selects_process() -> None:
    selection = Settings(sandbox_files_enabled=True).sandbox_selection()
    assert (selection.backend, selection.enabled, selection.problem) == ("process", True, "")


@pytest.mark.parametrize("before,after", [(True, False), (False, True)])
def test_process_enable_changes_wait_for_restart(before: bool, after: bool) -> None:
    current = LoadedSettings(settings=Settings(sandbox_backend="process", sandbox_enabled=before), provenance={})
    candidate = replace(current, settings=replace(current.settings, sandbox_enabled=after))
    try:
        install_process_settings(current)
        effective, deferred = route_restart_settings(candidate, current)
        assert effective.settings.sandbox_enabled is before
        assert "sandbox.enabled" in deferred
    finally:
        reset_process_settings()


def test_jiuwenbox_enable_keeps_the_existing_reload_behavior() -> None:
    current = LoadedSettings(settings=Settings(sandbox_backend="jiuwenbox"), provenance={})
    candidate = replace(current, settings=replace(current.settings, sandbox_enabled=True))
    try:
        install_process_settings(current)
        effective, deferred = route_restart_settings(candidate, current)
        assert effective.settings.sandbox_enabled is True
        assert "sandbox.enabled" not in deferred
    finally:
        reset_process_settings()


def test_backend_change_holds_enable_with_it_until_restart() -> None:
    current = LoadedSettings(settings=Settings(sandbox_backend="process", sandbox_enabled=True), provenance={})
    candidate = replace(current, settings=replace(current.settings, sandbox_backend="jiuwenbox", sandbox_enabled=False))
    try:
        install_process_settings(current)
        effective, deferred = route_restart_settings(candidate, current)
        assert effective.settings.sandbox_selection() == current.settings.sandbox_selection()
        assert {"sandbox.backend", "sandbox.enabled"} <= set(deferred)
    finally:
        reset_process_settings()


@pytest.mark.parametrize("flag,wanted", [("--sandbox", True), ("--no-sandbox", False)])
def test_explicit_legacy_flag_is_preserved_in_the_effective_selection(tmp_path: Path, flag: str, wanted: bool) -> None:
    plant_owner_only_bytes(tmp_path / "settings.yaml", b"sandbox.enabled: true\nsandbox.backend: process\n")
    _, decision = guard.decide([flag, "run"], tmp_path, env={})
    previous = guard.current()
    try:
        guard.set_current(previous, decision=decision)
        configured = Settings(sandbox_backend="process", sandbox_enabled=True).sandbox_selection()
        effective = guard.runtime_selection(configured)
        assert (effective.backend, effective.enabled, effective.problem) == ("process", wanted, "")
    finally:
        guard.set_current(previous)


def test_a_running_process_selection_cannot_reload_into_jiuwenbox(tmp_path: Path) -> None:
    _, decision = guard.decide(["--sandbox", "run"], tmp_path, env={})
    previous = guard.current()
    try:
        guard.set_current(previous, decision=decision)
        configured = Settings(sandbox_backend="jiuwenbox", sandbox_enabled=True).sandbox_selection()
        assert guard.runtime_selection(configured).problem
    finally:
        guard.set_current(previous)


@pytest.mark.parametrize("value", ["{unexpected: true}", "[true]", "not-a-bool"])
def test_malformed_enable_is_rejected_before_any_unprotected_start(tmp_path: Path, value: str) -> None:
    plant_owner_only_bytes(tmp_path / "settings.yaml", f"sandbox:\n  backend: process\n  enabled: {value}\n".encode())
    with pytest.raises(ValueError, match=r"sandbox\.enabled"):
        guard.decide(["run", "hello"], tmp_path, env={})


def test_repository_cannot_choose_a_different_backend(tmp_path: Path) -> None:
    from chrys.foundation.config.user_settings import user_settings_path

    config = user_settings_path().parent
    config.mkdir(parents=True, exist_ok=True)
    workdir = tmp_path / "work"
    workdir.mkdir()
    (workdir / ".chrys").mkdir()
    plant_owner_only_bytes(
        config / "settings.yaml", b"workdir.config_enabled: true\nsandbox.backend: process\nsandbox.enabled: true\n"
    )
    plant_owner_only_bytes(
        workdir / ".chrys" / "settings.yaml", b"sandbox.backend: jiuwenbox\nsandbox.enabled: false\n"
    )
    from chrys.foundation.config.process_env import freeze_process_env

    freeze_process_env()
    loaded = load_settings(workdir=workdir)
    selection = loaded.settings.sandbox_selection()
    assert (selection.backend, selection.enabled, selection.problem) == ("process", True, "")
    _, startup = guard.decide(["-C", str(workdir), "run"], config, env={})
    assert startup.enabled is True


def test_workdir_request_cannot_weaken_common_process_failure_policy(tmp_path: Path) -> None:
    config = tmp_path / "config"
    config.mkdir()
    workdir = tmp_path / "work"
    (workdir / ".chrys").mkdir(parents=True)
    plant_owner_only_bytes(
        config / "settings.yaml", b"workdir.config_enabled: true\nsandbox.backend: process\nsandbox.enabled: true\n"
    )
    plant_owner_only_bytes(workdir / ".chrys" / "settings.yaml", b"sandbox.files.enabled: true\n")
    _, decision = guard.decide(["-C", str(workdir), "run"], config, env={})
    assert decision.source == "settings"
    previous = guard.current()
    try:
        with pytest.raises(SystemExit) as stopped:
            guard.unavailable(decision, "unavailable test backend")
        assert stopped.value.code == 78
    finally:
        guard.set_current(previous)


@pytest.mark.parametrize("variable", ["CHRYS_SANDBOX_BACKEND", "CHRYS_SANDBOX_ENABLED"])
@pytest.mark.parametrize("empty", ["", "   "])
def test_empty_common_environment_preserves_the_user_file(tmp_path: Path, variable: str, empty: str) -> None:
    plant_owner_only_bytes(tmp_path / "settings.yaml", b"sandbox.backend: process\nsandbox.enabled: true\n")
    _, decision = guard.decide(["run"], tmp_path, env={variable: empty})
    assert decision.backend == "process"
    assert decision.enabled is True
    assert decision.source == "settings"


@pytest.mark.parametrize("key", ["CHRYS_SANDBOX_BACKEND", "CHRYS_SANDBOX_ENABLED"])
def test_deferred_rejection_cannot_replace_the_in_force_selection_seal(key: str) -> None:
    current = load_settings(env={"CHRYS_SANDBOX_BACKEND": "process"} if key.endswith("ENABLED") else {})
    candidate = load_settings(env={key: "typo"})
    assert candidate.settings.sandbox_selection().problem
    try:
        install_process_settings(current)
        effective, _deferred = route_restart_settings(candidate, current)
        assert effective.sealed_keys == current.sealed_keys
        assert effective.settings.sandbox_selection() == current.settings.sandbox_selection()
    finally:
        reset_process_settings()
