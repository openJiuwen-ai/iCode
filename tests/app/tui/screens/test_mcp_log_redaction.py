# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for MCP connection test log redaction in the TUI panel."""

from __future__ import annotations

import asyncio
import logging
from unittest.mock import AsyncMock

import pytest
from textual.app import App, ComposeResult
from textual.widgets import Static, TextArea

from chrys.app.tui.i18n import LocaleController
from chrys.app.tui.screens.agents.panels.mcp import MCPConfigPanel, MCPConnectionCard
from chrys.app.tui.screens.dialogs.connection_test import ConnectionTestDialog
from chrys.foundation.config.settings import Settings
from chrys.service.mcp.adapter import MCPConnectionError
from tests.support.waiting import wait_for


class _MCPPanelApp(App):
    locale_controller = LocaleController(Settings(locale="en"))

    def compose(self) -> ComposeResult:
        yield Static("placeholder")


async def _mount_connection_card(app: App, pilot) -> tuple[MCPConfigPanel, MCPConnectionCard]:
    panel = MCPConfigPanel([])
    await app.mount(panel)

    panel.query_one("#mcp-add-btn").press()
    await wait_for(
        lambda: panel.query("#mcp-cmd-0") and panel.query("#mcp-test-btn-0"),
        pilot=pilot,
        description="MCP connection command and test button mounted",
    )
    card = panel.query(MCPConnectionCard).first()
    card.query_one("#mcp-cmd-0", TextArea).text = "python -V"
    return panel, card


async def _wait_for_failed_dialog(app: App, pilot) -> None:
    def _dialog() -> ConnectionTestDialog | None:
        for screen in reversed(app.screen_stack):
            if isinstance(screen, ConnectionTestDialog) and screen.has_class("-error"):
                return screen
        return None

    await wait_for(_dialog, pilot=pilot, description="failed ConnectionTestDialog")


@pytest.mark.asyncio
async def test_mcp_connection_test_cancelled_logs_redacted_summary(
    caplog: pytest.LogCaptureFixture,
) -> None:
    app = _MCPPanelApp()
    cause = RuntimeError("https://mcp.example.test/sse?token=cancel-secret Authorization: Bearer cancel-bearer")
    cancelled = asyncio.CancelledError("cancelled")
    cancelled.__cause__ = cause

    async with app.run_test(size=(120, 40)) as pilot:
        panel, card = await _mount_connection_card(app, pilot)
        panel.test_adapter.test_connection = AsyncMock(side_effect=cancelled)  # type: ignore[method-assign]

        with caplog.at_level(logging.INFO, logger="chrys.app.tui.screens.agents.panels.mcp"):
            card.query_one("#mcp-test-btn-0").press()
            await _wait_for_failed_dialog(app, pilot)

    records = [
        record
        for record in caplog.records
        if record.name == "chrys.app.tui.screens.agents.panels.mcp"
        and "MCP connection test cancelled:" in record.getMessage()
    ]
    (record,) = records
    message = record.getMessage()
    assert "CancelledError" in message
    assert "RuntimeError" in message
    assert "mcp.example.test" not in message
    assert "cancel-secret" not in message
    assert "cancel-bearer" not in message
    assert record.exc_info is None


@pytest.mark.asyncio
async def test_mcp_connection_test_failed_logs_redacted_summary_without_exc_info(
    caplog: pytest.LogCaptureFixture,
) -> None:
    app = _MCPPanelApp()
    cause = RuntimeError("GET https://mcp.example.test/mcp?api_key=fail-secret x-api-key: fail-hdr")
    err = MCPConnectionError("srv", "http", cause, stderr_tail="GITHUB_TOKEN=fail-env-secret")

    async with app.run_test(size=(120, 40)) as pilot:
        panel, card = await _mount_connection_card(app, pilot)
        panel.test_adapter.test_connection = AsyncMock(side_effect=err)  # type: ignore[method-assign]

        with caplog.at_level(logging.DEBUG, logger="chrys.app.tui.screens.agents.panels.mcp"):
            card.query_one("#mcp-test-btn-0").press()
            await _wait_for_failed_dialog(app, pilot)

    records = [
        record
        for record in caplog.records
        if record.name == "chrys.app.tui.screens.agents.panels.mcp"
        and "MCP connection test failed (" in record.getMessage()
    ]
    (record,) = records
    message = record.getMessage()
    assert "MCPConnectionError" in message
    assert "MCPConnectionError <- RuntimeError" in message
    assert "mcp.example.test" not in message
    assert record.exc_info is None
    for secret in ("fail-secret", "fail-hdr", "fail-env-secret"):
        assert secret not in message

    tb_records = [
        rec
        for rec in caplog.records
        if rec.name == "chrys.app.tui.screens.agents.panels.mcp"
        and rec.levelno == logging.DEBUG
        and "MCP connection test failure traceback:" in rec.getMessage()
    ]
    (tb_record,) = tb_records
    tb_msg = tb_record.getMessage()
    assert "Traceback (most recent call last):" in tb_msg
    for secret in ("fail-secret", "fail-hdr", "fail-env-secret"):
        assert secret not in tb_msg
