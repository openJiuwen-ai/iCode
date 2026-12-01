# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Fixtures for the MCP import dialog's draft and confirmation flow."""

from __future__ import annotations

from dataclasses import dataclass
from threading import Event
from typing import TYPE_CHECKING

from textual.app import App
from textual.widgets import Button

from chrys.app.tui.screens.agents.import_mcp_dialog import ImportMcpServersDialog, _ImportItem
from chrys.app.tui.screens.agents.panels.mcp import MCPConfigPanel
from chrys.app.tui.screens.dialogs.confirm import ConfirmDialog
from chrys.service.mcp.importers import McpImportCandidate, McpImportResult
from chrys.service.profiles.agents.schema import MCPServerConfig
from tests.support.pilot_barrier import screen_is_settled
from tests.support.waiting import wait_for

if TYPE_CHECKING:
    from textual.pilot import Pilot

    from chrys.service.mcp.importers import ImportContext


@dataclass
class FakeSource:
    source_id: str
    display_name: str
    result: McpImportResult

    def detect(self, ctx: ImportContext) -> bool:
        return True

    def discover(self, ctx: ImportContext) -> McpImportResult:
        return self.result


class ControlledSource(FakeSource):
    def __init__(self, source_id: str, *, gate: Event | None = None) -> None:
        config = MCPServerConfig("Demo", "stdio", command="python", enabled=False)
        super().__init__(
            source_id, source_id.title(), McpImportResult((McpImportCandidate("Demo", "/config", config),))
        )
        self.reads = 0
        self.gate = gate

    def discover(self, ctx: ImportContext) -> McpImportResult:
        self.reads += 1
        if self.gate is not None and not self.gate.wait(15):
            raise TimeoutError(f"Test did not release {self.source_id}")
        return self.result


class ImportPanelApp(App):
    """Minimal host app containing an MCPConfigPanel for import dialog tests."""

    def compose(self):
        yield MCPConfigPanel()


async def open_import(app: App, pilot: Pilot, count: int) -> tuple[ImportMcpServersDialog, list[_ImportItem]]:
    app.screen.query_one("#mcp-import-btn", Button).press()

    def ready() -> bool:
        screen = app.screen
        return (
            isinstance(screen, ImportMcpServersDialog)
            and screen.is_mounted
            and len(screen.query(_ImportItem)) == count
            and screen_is_settled(app, screen)
        )

    await wait_for(ready, pilot=pilot, description=f"import dialog shows {count} candidates")
    dialog = app.screen
    assert isinstance(dialog, ImportMcpServersDialog)
    return dialog, list(dialog.query(_ImportItem))


async def confirm_import(dialog: ImportMcpServersDialog, pilot: Pilot) -> ConfirmDialog:
    button = dialog.query_one("#mcp-import-confirm", Button)
    await wait_for(lambda: not button.disabled, pilot=pilot, description="Import is enabled")
    button.press()
    app = dialog.app
    await wait_for(
        lambda: isinstance(app.screen, ConfirmDialog) and app.screen.is_mounted,
        pilot=pilot,
        description="import confirmation is open",
    )
    screen = app.screen
    assert isinstance(screen, ConfirmDialog)
    return screen
