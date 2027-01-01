# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Run the TUI entry point with real workspace arguments and a mock client."""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path

import pytest

from chrys.app.tui.app import ChrysApp


@pytest.fixture
def workspace_argv(monkeypatch, tmp_path, frozen_earlier_heap):
    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "")
    from chrys.app.tui import app as tui_app
    from chrys.service.llm.mock import MockChatClient
    from chrys.service.profiles.agents.registry import AgentProfileRegistry
    from chrys.service.profiles.models.serializer import save_profile
    from chrys.service.state.store import JsonFileStateStore
    from tests.orchestration import _session_host_helpers as helpers

    profile = helpers._make_profile()
    AgentProfileRegistry().save(profile)
    _, models = helpers._make_settings_and_models()
    save_profile(models.get("mock-profile"))
    helpers._patch_runtime(monkeypatch, [MockChatClient() for _ in range(3)], [])
    monkeypatch.setattr("chrys.orchestration.startup.configure_utf8_stdio", lambda: None)
    monkeypatch.setattr(tui_app, "ask_terminal", lambda *args, **kwargs: None)
    monkeypatch.setattr(tui_app, "_restore_terminal_after_run", lambda app: None)
    monkeypatch.setattr(tui_app, "_reset_terminal_title_after_run", lambda: None)
    monkeypatch.chdir(tmp_path)
    messages = []

    def launch(args, examine):
        class HeadlessTui(ChrysApp):
            CSS_PATH = Path(sys.modules[ChrysApp.__module__].__file__).with_name("chrys.tcss")

            def run(self):
                async def drive():
                    async with self.run_test(size=(120, 40)) as pilot:
                        await examine(self, pilot)

                asyncio.run(drive())

            def exit(self, result=None, return_code=0, message=None):
                if message:
                    messages.append(str(message))
                super().exit(result, return_code, message)

        monkeypatch.setattr(sys, "argv", ["icode", "-a", profile.name, "-m", "mock-profile", *args])
        tui_app.main(app_cls=HeadlessTui)

    return JsonFileStateStore(), launch, messages
