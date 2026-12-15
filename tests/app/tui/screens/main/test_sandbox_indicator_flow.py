# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The native footer reflects the process guard without importing its backend."""

from __future__ import annotations

from pathlib import Path

import pytest

from chrys.app.tui.widgets.chrome.sandbox_indicator import SandboxIndicator
from chrys.foundation import guard as core_guard
from chrys.foundation.events.bus import EventBus
from tests.support.waiting import wait_for

from .test_hook_indicator_flow import _frame, _make_app, _ready


def _set(state: str, *, requested: bool, reasons: list[str] | None = None) -> None:
    status = core_guard.GuardStatus(state=state, requested=requested, mechanism="Seatbelt", reasons=reasons or [])
    core_guard.set_current(core_guard._NoGuard(status))


async def test_hidden_when_the_sandbox_is_off(tmp_path: Path) -> None:
    _set("inactive", requested=False)
    app = _make_app(tmp_path, EventBus())
    async with app.run_test(size=(160, 40)) as pilot:
        main = await _ready(pilot)
        assert not main.query(SandboxIndicator)
        assert "Sandbox" not in _frame(app).splitlines()[-1]


@pytest.mark.parametrize(
    ("state", "requested", "shown"),
    [
        ("active", True, "🛡"),
        ("degraded", True, "Sandbox: degraded"),
        ("inactive", True, "Sandbox NOT active"),
    ],
)
async def test_every_requested_state_is_visible(tmp_path: Path, state: str, requested: bool, shown: str) -> None:
    _set(state, requested=requested, reasons=["probe"])
    app = _make_app(tmp_path, EventBus())
    async with app.run_test(size=(160, 40)) as pilot:
        await _ready(pilot)
        await wait_for(
            lambda: shown in _frame(app).splitlines()[-1], pilot=pilot, description=f"footer shows {shown!r}"
        )


async def test_indicator_explains_unavailable_sandbox_without_opening_a_panel(tmp_path: Path) -> None:
    reason = "Landlock is not available in this kernel"
    _set("inactive", requested=True, reasons=[reason])
    app = _make_app(tmp_path, EventBus())
    async with app.run_test(size=(160, 40)) as pilot:
        main = await _ready(pilot)
        indicator = main.query_one(SandboxIndicator)
        assert reason in str(indicator.tooltip)
        await pilot.click(SandboxIndicator)
        assert app.screen is main
        await pilot.press("f7")
        assert app.screen is main


async def test_degraded_indicator_refreshes_on_language_change(tmp_path: Path) -> None:
    _set("degraded", requested=True)
    app = _make_app(tmp_path, EventBus())
    async with app.run_test(size=(160, 40)) as pilot:
        main = await _ready(pilot)
        indicator = main.query_one(SandboxIndicator)
        assert "File-access sandbox" in str(indicator.tooltip)
        app.locale_controller.switch_locale("zh-Hans")
        await wait_for(lambda: "已降级" in _frame(app).splitlines()[-1], pilot=pilot, description="translated status")
        assert "文件访问沙箱" in str(indicator.tooltip)
