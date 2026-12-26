# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Selection clipboard routing: full dispatch, fallback transports, and cut safety."""

from __future__ import annotations

from contextlib import asynccontextmanager
from dataclasses import replace
from types import ModuleType

import pytest
from textual.app import App
from textual.widgets import Static

from chrys.app.tui import clipboard
from chrys.app.tui.behaviors.right_click_copy import copy_selection_to_clipboards
from chrys.app.tui.widgets.text_area import EnhancedTextArea
from tests.support.toasts import shown_toasts


def _clipboard_platform(monkeypatch: pytest.MonkeyPatch, os_name: str) -> None:
    platform = clipboard.platform_helpers
    shadow = ModuleType(platform.__name__)
    shadow.__dict__.update(platform.__dict__)
    info = replace(platform.get_platform(), os_name=os_name)
    shadow.get_platform = lambda: info
    monkeypatch.setattr(clipboard, "platform_helpers", shadow)


def _reject_host(monkeypatch: pytest.MonkeyPatch, app: App[None]) -> tuple[list[str], list[str]]:
    terminal_copies: list[str] = []
    host_copies: list[str] = []

    def terminal_copy(text: str) -> None:
        terminal_copies.append(text)
        app._clipboard = text

    monkeypatch.setattr(app, "copy_to_clipboard", terminal_copy)
    monkeypatch.setattr(clipboard, "clipboard_copy", host_copies.append)
    return terminal_copies, host_copies


@asynccontextmanager
async def _mounted_clipboard_app(monkeypatch: pytest.MonkeyPatch, os_name: str | None, *, ssh: bool = False):
    """Mount a ``Static`` on a fresh app with recorded terminal/host copy routes."""
    if os_name is not None:
        _clipboard_platform(monkeypatch, os_name)
    if ssh:
        monkeypatch.setenv("SSH_CONNECTION", "client 123 server 22")
    app = App()
    async with app.run_test() as pilot:
        widget = Static("host")
        await app.screen.mount(widget)
        terminal_copies, host_copies = _reject_host(monkeypatch, app)
        app._clipboard = "previous"
        yield app, pilot, widget, terminal_copies, host_copies


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "payload",
    [
        pytest.param("a" * clipboard.OSC52_COPY_MAX_BYTES, id="ascii-at-old-cap"),
        pytest.param("a" * (clipboard.OSC52_COPY_MAX_BYTES + 1), id="ascii-over-old-cap"),
        pytest.param("中" * (clipboard.OSC52_COPY_MAX_BYTES // 3), id="multibyte-under-old-cap"),
        pytest.param("中" * (clipboard.OSC52_COPY_MAX_BYTES // 3 + 1), id="multibyte-over-old-cap"),
        pytest.param("a" + "中" * ((clipboard.OSC52_COPY_MAX_BYTES - 1) // 3), id="multibyte-exact-old-cap"),
        pytest.param("aa" + "中" * ((clipboard.OSC52_COPY_MAX_BYTES - 1) // 3), id="multibyte-one-byte-over-old-cap"),
    ],
)
async def test_remote_windows_selection_forwards_any_utf8_payload_to_osc52(
    monkeypatch: pytest.MonkeyPatch, payload: str
) -> None:
    async with _mounted_clipboard_app(monkeypatch, "windows", ssh=True) as (
        app,
        pilot,
        widget,
        terminal_copies,
        host_copies,
    ):
        outcome = copy_selection_to_clipboards(app, widget, payload)
        await pilot.pause()

        assert outcome == "copied"
        assert terminal_copies == [payload]
        assert host_copies == []
        assert app.clipboard == payload
        assert not shown_toasts(app)


@pytest.mark.asyncio
async def test_remote_windows_large_editor_cut_deletes_without_byte_cap(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _clipboard_platform(monkeypatch, "windows")
    monkeypatch.setenv("SSH_CONNECTION", "remote")
    app = App()
    async with app.run_test() as pilot:
        editor = EnhancedTextArea()
        await app.screen.mount(editor)
        payload = "a" * 80_000
        editor.text = payload
        editor.select_all()
        terminal_copies, host_copies = _reject_host(monkeypatch, app)
        app._clipboard = "previous"

        editor.action_cut()
        await pilot.pause()

        assert editor.text == ""
        assert terminal_copies == [payload]
        assert host_copies == []
        assert app.clipboard == payload
        assert not shown_toasts(app)


@pytest.mark.asyncio
@pytest.mark.parametrize(("os_name", "ssh"), [("macos", True), ("linux", True), ("linux", False)])
async def test_terminal_selection_uses_osc52_and_host_only_outside_ssh(
    monkeypatch: pytest.MonkeyPatch, os_name: str, ssh: bool
) -> None:
    monkeypatch.setattr(clipboard, "_clipboard_frontend", lambda: "terminal")
    async with _mounted_clipboard_app(monkeypatch, os_name, ssh=ssh) as (
        app,
        pilot,
        widget,
        terminal_copies,
        host_copies,
    ):
        payload = "a" * (clipboard.OSC52_COPY_MAX_BYTES + 1)

        outcome = copy_selection_to_clipboards(app, widget, payload)
        await pilot.pause()

        assert outcome == "copied"
        assert terminal_copies == [payload]
        assert host_copies == ([] if ssh else [payload])
        assert app.clipboard == payload
        assert not shown_toasts(app)


@pytest.mark.asyncio
@pytest.mark.parametrize("os_name", ["macos", "linux", "windows"])
async def test_failed_ssh_cut_preserves_selection_without_server_write(
    monkeypatch: pytest.MonkeyPatch, os_name: str
) -> None:
    _clipboard_platform(monkeypatch, os_name)
    monkeypatch.setenv("SSH_CONNECTION", "client 123 server 22")
    app = App()
    async with app.run_test() as pilot:
        editor = EnhancedTextArea()
        await app.screen.mount(editor)
        payload = "selected remote input"
        editor.text = payload
        editor.select_all()
        terminal_writes: list[str] = []
        host_copies: list[str] = []

        def reject_copy(text: str) -> None:
            terminal_writes.append(text)
            raise OSError("terminal unavailable")

        monkeypatch.setattr(app, "copy_to_clipboard", reject_copy)
        monkeypatch.setattr(clipboard, "clipboard_copy", host_copies.append)
        app._clipboard = "previous"

        editor.action_cut()
        await pilot.pause()

        assert editor.text == payload
        assert editor.selected_text == payload
        assert terminal_writes == [payload]
        assert host_copies == []
        assert app.clipboard == "previous"
        messages = [str(toast.message) for toast in shown_toasts(app)]
        assert len(messages) == 1
        assert "Could not copy" in messages[0]


@pytest.mark.asyncio
async def test_browser_selection_dispatches_like_main_despite_ssh_markers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(clipboard, "_clipboard_frontend", lambda: "browser")
    async with _mounted_clipboard_app(monkeypatch, None, ssh=True) as (
        app,
        pilot,
        widget,
        terminal_copies,
        host_copies,
    ):
        metas: list[dict[str, str]] = []
        monkeypatch.setattr(app._driver, "write_meta", metas.append, raising=False)
        payload = "a" * (clipboard.OSC52_COPY_MAX_BYTES + 16_000)

        outcome = copy_selection_to_clipboards(app, widget, payload)
        await pilot.pause()

        assert outcome == "copied"
        assert terminal_copies == [payload]
        assert host_copies == []
        assert metas == [{"type": clipboard.BROWSER_CLIPBOARD_META_TYPE, "text": payload}]
        assert app.clipboard == payload
        assert not shown_toasts(app)
