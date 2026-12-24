# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Main-screen host for input-bar tests that need the real screen and suggestion list."""

from __future__ import annotations

from textual.app import App, ComposeResult

from chrys.app.tui.screens.main.screen import MainScreen
from chrys.foundation.events.bus import EventBus


class _MainScreenInputBindingApp(App[None]):
    def __init__(self) -> None:
        super().__init__()
        self.main_screen = MainScreen(EventBus(), engine_provider=None)

    def compose(self) -> ComposeResult:
        yield from ()

    async def on_mount(self) -> None:
        await self.push_screen(self.main_screen)
