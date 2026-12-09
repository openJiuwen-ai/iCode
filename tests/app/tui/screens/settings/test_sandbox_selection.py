# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The settings panel cannot manufacture contradictory sandbox selectors."""

from collections.abc import Mapping
from typing import Any

import pytest
from textual.widgets import Checkbox

from chrys.foundation import guard
from chrys.foundation.config.process_env import freeze_process_env
from chrys.foundation.config.settings_store import load_settings, persist
from chrys.foundation.platform import get_platform
from tests.app.tui.screens.settings.support import Host, StubPorts
from tests.app.tui.screens.settings.test_dialog import _open, _rows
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
        row = _rows(dialog)["sandbox.files.enabled"]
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


async def test_legacy_only_user_can_still_enable_process_from_panel() -> None:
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
