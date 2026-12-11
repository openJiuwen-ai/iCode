# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The settings panel cannot manufacture contradictory sandbox selectors."""

from collections.abc import Mapping
from pathlib import Path
from typing import Any

import pytest
from textual.widgets import Checkbox

from chrys.foundation import guard
from chrys.foundation.config.process_env import freeze_process_env
from chrys.foundation.config.process_settings import (
    install_process_settings,
    reset_process_settings,
    route_restart_settings,
)
from chrys.foundation.config.settings_store import load_settings, persist
from chrys.foundation.platform import get_platform
from tests.app.tui.screens.settings.support import Host, StubPorts
from tests.app.tui.screens.settings.test_dialog import _open, _rows
from tests.support.secure_files import plant_owner_only_bytes
from tests.support.waiting import wait_for


class _PersistPorts(StubPorts):
    def schedule_persist(self, values: Mapping[str, Any]) -> None:
        super().schedule_persist(values)
        result = persist(values)
        assert result.ok, result


@pytest.mark.parametrize("backend", ["", "jiuwenbox", "process"])
@pytest.mark.parametrize("enabled", [False, True])
async def test_common_selection_hides_legacy_switch_and_remains_startable(backend: str, enabled: bool) -> None:
    freeze_process_env()
    values: dict[str, Any] = {"sandbox.enabled": enabled}
    if backend:
        values["sandbox.backend"] = backend
    assert persist(values).ok
    ports = _PersistPorts(settings=load_settings().settings, provenance=load_settings().provenance)
    app = Host()
    async with app.run_test(size=(100, 46)) as pilot:
        dialog = await _open(pilot, ports, initial_tab="safety")
        rows = _rows(dialog)
        assert "sandbox.enabled" not in rows
        row = rows["sandbox.files.enabled"]
        checkbox = row.query_one(Checkbox)
        assert row.display is False
        assert checkbox.disabled is True
        # A queued change from before a reload must not save a now-hidden row.
        checkbox.value = True
        await pilot.pause()
        assert ports.persisted == []
        await dialog.dismiss(None)
    _, decision = guard.decide(["run", "hello"], get_platform().config_dir, env={})
    assert (decision.backend, decision.selected_enabled) == (backend or "jiuwenbox", enabled)


async def test_legacy_only_user_can_still_enable_process_from_panel(monkeypatch) -> None:
    monkeypatch.setattr(guard, "process_platform_supported", lambda: True)
    freeze_process_env()
    ports = _PersistPorts(settings=load_settings().settings)
    app = Host()
    async with app.run_test(size=(100, 46)) as pilot:
        dialog = await _open(pilot, ports, initial_tab="safety")
        row = _rows(dialog)["sandbox.files.enabled"]
        checkbox = row.query_one(Checkbox)
        assert row.display is True and checkbox.disabled is False
        checkbox.focus()
        await wait_for(lambda: checkbox.has_focus, pilot=pilot, description="legacy process toggle focused")
        await pilot.press("space")
        await wait_for(lambda: bool(ports.persisted), pilot=pilot, description="legacy process selection saved")
        assert ports.persisted == [{"sandbox.files.enabled": True}]
        await dialog.dismiss(None)
    _, decision = guard.decide(["run", "hello"], get_platform().config_dir, env={})
    assert decision.backend == "process" and decision.enabled is True


@pytest.mark.parametrize("case", ["sealed-enabled", "sealed-backend", "external-reload", "external-invalid-backend"])
async def test_legacy_switch_cannot_write_over_sealed_or_restart_pending_selection(case: str, tmp_path: Path) -> None:
    if case.startswith("sealed"):
        key = "CHRYS_SANDBOX_ENABLED" if case == "sealed-enabled" else "CHRYS_SANDBOX_BACKEND"
        loaded = load_settings(env={key: "invalid"})
        assert loaded.sealed_keys
    else:
        freeze_process_env()
        old = load_settings()
        config = get_platform().config_dir
        config.mkdir(parents=True, exist_ok=True)
        document = (
            b"sandbox.backend: invalid\n"
            if case == "external-invalid-backend"
            else b"sandbox.backend: process\nsandbox.enabled: true\n"
        )
        plant_owner_only_bytes(config / "settings.yaml", document)
        candidate = load_settings(manual_reload=True)
        try:
            install_process_settings(old)
            loaded, deferred = route_restart_settings(candidate, old)
            assert deferred or candidate.sealed_keys
        finally:
            reset_process_settings()
    ports = _PersistPorts()
    ports.handle.install(loaded)
    app = Host()
    async with app.run_test(size=(100, 46)) as pilot:
        dialog = await _open(pilot, ports, initial_tab="safety")
        row = _rows(dialog)["sandbox.files.enabled"]
        control = row.query_one(Checkbox)
        assert row.display is False and control.disabled is True
        control.value = True
        await pilot.pause()
        assert ports.persisted == []
        await dialog.dismiss(None)
    if case == "external-reload":
        _, decision = guard.decide(["run", "hello"], get_platform().config_dir, env={})
        assert decision.backend == "process" and decision.enabled is True


async def test_unsupported_process_platform_cannot_save_enable(monkeypatch):
    monkeypatch.setattr(guard, "process_platform_supported", lambda: False)
    freeze_process_env()
    ports = _PersistPorts(settings=load_settings().settings)
    app = Host()
    async with app.run_test(size=(100, 46)) as pilot:
        dialog = await _open(pilot, ports, initial_tab="safety")
        row = _rows(dialog)["sandbox.files.enabled"]
        control = row.query_one(Checkbox)
        assert row.display and control.disabled
        assert "macOS" in row.hint_text() and "Linux" in row.hint_text()
        control.value = True
        await pilot.pause()
        assert not ports.persisted
        await dialog.dismiss(None)


@pytest.mark.parametrize("os_name,supported", [("windows", False), ("macos", True), ("linux", True)])
def test_process_platform_gate(os_name, supported, monkeypatch):
    from dataclasses import replace

    from chrys.foundation import platform

    info = replace(platform.get_platform(), os_name=os_name)
    monkeypatch.setattr(platform, "get_platform", lambda: info)
    assert guard.process_platform_supported() is supported
