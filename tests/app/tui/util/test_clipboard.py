# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for shared TUI clipboard helpers."""

from __future__ import annotations

from dataclasses import replace
from types import ModuleType

import pytest
from textual.app import App

from chrys.app.tui import clipboard as clipboard_module
from chrys.app.tui.clipboard import (
    BROWSER_CLIPBOARD_META_TYPE,
    copy_text_to_clipboards,
    paste_text_from_clipboards,
    uses_host_clipboard,
    uses_ssh_terminal,
)


class _ClipboardApp:
    def __init__(self) -> None:
        self._clipboard = ""

    @property
    def clipboard(self) -> str:
        return self._clipboard

    @clipboard.setter
    def clipboard(self, text: str) -> None:
        self._clipboard = text

    def copy_to_clipboard(self, text: str) -> None:
        self.clipboard = text


class _BrowserClipboardDriver:
    def __init__(self) -> None:
        self.meta: list[dict[str, str]] = []

    def write_meta(self, data: dict[str, str]) -> None:
        self.meta.append(data)


class _BrowserClipboardApp(_ClipboardApp):
    def __init__(self) -> None:
        super().__init__()
        self._driver = _BrowserClipboardDriver()


class _FailingClipboardApp:
    _clipboard = ""

    def copy_to_clipboard(self, _text: str) -> None:
        raise RuntimeError("terminal clipboard unavailable")


class _CacheWritingFailingClipboardApp(_ClipboardApp):
    """Simulate Textual caching the new value before its terminal driver write fails."""

    def copy_to_clipboard(self, text: str) -> None:
        self.clipboard = text
        raise RuntimeError("terminal clipboard unavailable")


@pytest.fixture(autouse=True)
def _local_posix_clipboard(monkeypatch: pytest.MonkeyPatch) -> None:
    # These existing cases exercise the POSIX OS fallback independently of
    # the runner; Windows routing has its own asynchronous regression cases.
    _set_platform_os(monkeypatch, "macos")


def _set_platform_os(monkeypatch: pytest.MonkeyPatch, os_name: str) -> ModuleType:
    platform = clipboard_module.platform_helpers
    shadow = ModuleType(platform.__name__)
    shadow.__dict__.update(platform.__dict__)
    info = replace(platform.get_platform(), os_name=os_name)
    shadow.get_platform = lambda: info
    monkeypatch.setattr(clipboard_module, "platform_helpers", shadow)
    return shadow


def test_uses_ssh_terminal_keeps_browser_priority_and_wsl_local(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("TEXTUAL_DRIVER", raising=False)
    for name in ("SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY", "WSL_DISTRO_NAME", "WSL_INTEROP"):
        monkeypatch.delenv(name, raising=False)
    _set_platform_os(monkeypatch, "macos")
    assert not uses_ssh_terminal()

    for name in ("SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"):
        monkeypatch.setenv(name, "marker")
        assert uses_ssh_terminal()
        assert not uses_host_clipboard()
        monkeypatch.delenv(name)

    monkeypatch.setenv("SSH_CONNECTION", "client 123 server 22")
    monkeypatch.setenv("TEXTUAL_DRIVER", "textual.drivers.web_driver:WebDriver")
    assert not uses_ssh_terminal()
    monkeypatch.delenv("TEXTUAL_DRIVER")

    _set_platform_os(monkeypatch, "windows")
    monkeypatch.delenv("SSH_CONNECTION")
    monkeypatch.setenv("WSL_DISTRO_NAME", "Ubuntu")
    assert not uses_ssh_terminal()
    assert not uses_host_clipboard()
    monkeypatch.setenv("SSH_TTY", "/dev/pts/0")
    assert uses_ssh_terminal()
    assert not uses_host_clipboard()


def test_paste_text_from_clipboards_prefers_os_clipboard_for_native_tui(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("TEXTUAL_DRIVER", raising=False)
    monkeypatch.setattr("chrys.app.tui.clipboard.platform_helpers.clipboard_paste", lambda: "fresh-os-text")
    app = _ClipboardApp()
    app.clipboard = "stale-app-text"

    assert paste_text_from_clipboards(app) == "fresh-os-text"


def test_paste_text_from_clipboards_falls_back_to_app_clipboard(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("TEXTUAL_DRIVER", raising=False)
    monkeypatch.setattr("chrys.app.tui.clipboard.platform_helpers.clipboard_paste", lambda: "")
    app = _ClipboardApp()
    app.clipboard = "app-text"

    assert paste_text_from_clipboards(app) == "app-text"


def test_paste_text_from_clipboards_does_not_read_server_clipboard_in_browser(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def fail_server_clipboard_read() -> str:
        raise AssertionError("server clipboard must stay isolated from browser sessions")

    monkeypatch.setenv("TEXTUAL_DRIVER", "textual.drivers.web_driver:WebDriver")
    monkeypatch.setattr("chrys.app.tui.clipboard.platform_helpers.clipboard_paste", fail_server_clipboard_read)
    app = _ClipboardApp()
    app.clipboard = "browser-session-text"

    assert paste_text_from_clipboards(app) == "browser-session-text"


def test_copy_text_to_clipboards_replaces_unencodable_surrogates(monkeypatch: pytest.MonkeyPatch) -> None:
    copied: list[str] = []
    monkeypatch.setattr("chrys.app.tui.clipboard.clipboard_copy", copied.append)
    app = _ClipboardApp()

    assert copy_text_to_clipboards(app, "bad\udcfftext")

    assert app.clipboard == r"bad\udcfftext"
    assert copied == [r"bad\udcfftext"]


def test_copy_text_to_clipboards_sizes_sanitized_text(monkeypatch: pytest.MonkeyPatch) -> None:
    copied: list[str] = []
    monkeypatch.setattr("chrys.app.tui.clipboard.clipboard_copy", copied.append)
    app = _ClipboardApp()

    assert not copy_text_to_clipboards(app, "\udcff", max_terminal_bytes=5)

    assert app.clipboard == ""
    assert copied == [r"\udcff"]


def test_copy_text_to_clipboards_suppresses_terminal_copy_errors(monkeypatch: pytest.MonkeyPatch) -> None:
    copied: list[str] = []
    monkeypatch.setattr("chrys.app.tui.clipboard.clipboard_copy", copied.append)

    assert not copy_text_to_clipboards(_FailingClipboardApp(), "text")

    assert copied == ["text"]


def test_copy_text_to_clipboards_suppresses_os_copy_errors(monkeypatch: pytest.MonkeyPatch) -> None:
    def fail_os_copy(_text: str) -> None:
        raise RuntimeError("os clipboard unavailable")

    monkeypatch.setattr("chrys.app.tui.clipboard.clipboard_copy", fail_os_copy)
    app = _ClipboardApp()

    assert copy_text_to_clipboards(app, "text")

    assert app.clipboard == "text"


@pytest.mark.parametrize("fallback_read", ["empty", "error"])
def test_host_success_after_terminal_write_failure_keeps_new_cache_for_read_fallback(
    monkeypatch: pytest.MonkeyPatch, fallback_read: str
) -> None:
    monkeypatch.delenv("TEXTUAL_DRIVER", raising=False)
    host_writes: list[str] = []
    monkeypatch.setattr(clipboard_module, "clipboard_copy", host_writes.append)
    app = _CacheWritingFailingClipboardApp()
    app.clipboard = "previous"

    assert not copy_text_to_clipboards(app, "new")

    assert app.clipboard == "new"
    assert host_writes == ["new"]
    if fallback_read == "empty":
        monkeypatch.setattr(
            "chrys.app.tui.clipboard.platform_helpers.clipboard_paste",
            lambda: "",
        )
    else:

        def reject_read() -> str:
            raise OSError("host clipboard read failed")

        monkeypatch.setattr(
            "chrys.app.tui.clipboard.platform_helpers.clipboard_paste",
            reject_read,
        )
    assert paste_text_from_clipboards(app) == "new"


def test_proactive_terminal_skip_and_double_failure_keep_previous_cache(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("TEXTUAL_DRIVER", raising=False)
    host_writes: list[str] = []
    monkeypatch.setattr(clipboard_module, "clipboard_copy", host_writes.append)
    app = _CacheWritingFailingClipboardApp()
    app.clipboard = "previous"

    assert not copy_text_to_clipboards(app, "over cap", max_terminal_bytes=1)

    assert host_writes == ["over cap"]
    assert app.clipboard == "previous"

    def reject_host(_text: str) -> None:
        raise RuntimeError("host clipboard unavailable")

    app.clipboard = "previous-again"
    monkeypatch.setattr(clipboard_module, "clipboard_copy", reject_host)
    assert not copy_text_to_clipboards(app, "new")

    assert app.clipboard == "previous-again"


@pytest.mark.parametrize("os_name", ["windows", "macos", "linux"])
@pytest.mark.parametrize("terminal_path", ["normal", "too-large", "unavailable"])
def test_copy_text_to_clipboards_dispatches_browser_meta_without_touching_server_clipboard(
    monkeypatch: pytest.MonkeyPatch, os_name: str, terminal_path: str
) -> None:
    copied: list[str] = []
    platform = clipboard_module.platform_helpers
    info = replace(platform.get_platform(), os_name=os_name)
    monkeypatch.setattr(platform, "get_platform", lambda: info)
    monkeypatch.setattr(platform, "clipboard_copy", copied.append)
    monkeypatch.setenv("TEXTUAL_DRIVER", "textual.drivers.web_driver:WebDriver")
    app = _BrowserClipboardApp()

    def reject(text: str) -> None:
        raise RuntimeError("terminal unavailable")

    if terminal_path == "unavailable":
        monkeypatch.setattr(app, "copy_to_clipboard", reject)

    assert copy_text_to_clipboards(app, "browser text", max_terminal_bytes=1 if terminal_path == "too-large" else None)

    assert app.clipboard == "browser text"
    assert app._driver.meta == [{"type": BROWSER_CLIPBOARD_META_TYPE, "text": "browser text"}]
    assert copied == []


@pytest.mark.asyncio
async def test_failed_textual_driver_write_keeps_the_cached_clipboard_when_all_routes_reject(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    app = App()
    async with app.run_test():
        app._clipboard = "previous"

        def reject_write(_data: str) -> None:
            raise OSError("terminal unavailable")

        def reject_host(_text: str) -> None:
            raise OSError("host unavailable")

        monkeypatch.setattr(app._driver, "write", reject_write)
        monkeypatch.setattr(clipboard_module, "clipboard_copy", reject_host)
        monkeypatch.setattr(clipboard_module, "_clipboard_frontend", lambda: "terminal")

        assert not copy_text_to_clipboards(app, "new")

        assert app.clipboard == "previous"


@pytest.mark.asyncio
@pytest.mark.parametrize("frontend", ["browser", "terminal"])
async def test_fallback_after_driver_write_failure_updates_the_cached_clipboard(
    monkeypatch: pytest.MonkeyPatch, frontend: str
) -> None:
    app = App()
    async with app.run_test():
        app._clipboard = "previous"
        metas: list[dict[str, str]] = []
        host_writes: list[str] = []

        def reject_write(_data: str) -> None:
            raise OSError("terminal unavailable")

        monkeypatch.setattr(app._driver, "write", reject_write)
        monkeypatch.setattr(app._driver, "write_meta", metas.append, raising=False)
        monkeypatch.setattr(clipboard_module, "_clipboard_frontend", lambda: frontend)
        monkeypatch.setattr(clipboard_module, "clipboard_copy", host_writes.append)

        assert copy_text_to_clipboards(app, f"{frontend} text", accept_host_fallback=True)

        assert app.clipboard == f"{frontend} text"
        if frontend == "browser":
            assert metas == [{"type": BROWSER_CLIPBOARD_META_TYPE, "text": f"{frontend} text"}]
            assert host_writes == []
        else:
            assert metas == []
            assert host_writes == [f"{frontend} text"]


@pytest.mark.asyncio
async def test_ssh_terminal_write_errors_and_over_cap_keep_cache_without_host_write(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("TEXTUAL_DRIVER", raising=False)
    monkeypatch.setenv("SSH_CONNECTION", "client 123 server 22")
    app = App()
    async with app.run_test():
        app._clipboard = "previous"
        driver_writes: list[str] = []
        host_writes: list[str] = []

        def reject_write(data: str) -> None:
            driver_writes.append(data)
            raise OSError("terminal unavailable")

        monkeypatch.setattr(app._driver, "write", reject_write)
        monkeypatch.setattr(clipboard_module, "clipboard_copy", host_writes.append)

        assert not copy_text_to_clipboards(app, "selection", accept_host_fallback=True)
        assert len(driver_writes) == 1
        assert host_writes == []
        assert app.clipboard == "previous"

        app._clipboard = "previous-again"
        driver_writes.clear()
        host_writes.clear()
        assert not copy_text_to_clipboards(app, "over cap", accept_host_fallback=True, max_terminal_bytes=3)
        assert driver_writes == []
        assert host_writes == []
        assert app.clipboard == "previous-again"


def test_ssh_terminal_success_updates_slot_without_host_writes(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("TEXTUAL_DRIVER", raising=False)
    monkeypatch.setenv("SSH_CONNECTION", "client 123 server 22")
    host_writes: list[str] = []
    monkeypatch.setattr(clipboard_module, "clipboard_copy", host_writes.append)
    app = _ClipboardApp()
    app.clipboard = "previous"

    assert copy_text_to_clipboards(app, "selection", accept_host_fallback=True)
    assert app.clipboard == "selection"
    assert host_writes == []


def test_ssh_terminal_missing_driver_rejects_without_touching_cache_or_host(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("TEXTUAL_DRIVER", raising=False)
    monkeypatch.setenv("SSH_CONNECTION", "client 123 server 22")

    class _NoDriverApp(_ClipboardApp):
        _driver = None

        def __init__(self) -> None:
            super().__init__()
            self.calls: list[str] = []

        def copy_to_clipboard(self, text: str) -> None:
            self.calls.append(text)
            super().copy_to_clipboard(text)

    host_writes: list[str] = []
    monkeypatch.setattr(clipboard_module, "clipboard_copy", host_writes.append)
    app = _NoDriverApp()
    app.clipboard = "previous"

    assert not copy_text_to_clipboards(app, "selection", accept_host_fallback=True)
    assert app.calls == []
    assert app.clipboard == "previous"
    assert host_writes == []


def test_ssh_terminal_sync_error_rejects_and_keeps_cache_without_host_write(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("TEXTUAL_DRIVER", raising=False)
    monkeypatch.setenv("SSH_CONNECTION", "client 123 server 22")
    host_writes: list[str] = []
    monkeypatch.setattr(clipboard_module, "clipboard_copy", host_writes.append)

    class _FailingDriverApp(_ClipboardApp):
        _driver = object()

        def copy_to_clipboard(self, text: str) -> None:
            self.clipboard = text
            raise RuntimeError("terminal write failed")

    app = _FailingDriverApp()
    app.clipboard = "previous"

    assert not copy_text_to_clipboards(app, "selection", accept_host_fallback=True)
    assert app.clipboard == "previous"
    assert host_writes == []


def test_ssh_terminal_utf8_byte_cap_allows_65536_and_rejects_65537(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("TEXTUAL_DRIVER", raising=False)
    monkeypatch.setenv("SSH_CONNECTION", "client 123 server 22")
    host_writes: list[str] = []
    monkeypatch.setattr(clipboard_module, "clipboard_copy", host_writes.append)
    app = _ClipboardApp()

    at_limit = "a" * 65_536
    assert copy_text_to_clipboards(app, at_limit, accept_host_fallback=True, max_terminal_bytes=65_536)
    assert app.clipboard == at_limit
    app.clipboard = "previous"
    assert not copy_text_to_clipboards(app, "a" * 65_537, accept_host_fallback=True, max_terminal_bytes=65_536)
    assert app.clipboard == "previous"
    assert host_writes == []


def test_browser_with_ssh_markers_never_writes_server_clipboard(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("SSH_CONNECTION", "client 123 server 22")
    monkeypatch.setenv("TEXTUAL_DRIVER", "textual.drivers.web_driver:WebDriver")
    host_writes: list[str] = []
    monkeypatch.setattr(clipboard_module, "clipboard_copy", host_writes.append)
    app = _BrowserClipboardApp()

    assert copy_text_to_clipboards(app, "browser text", accept_host_fallback=True)

    assert app.clipboard == "browser text"
    assert app._driver.meta == [{"type": BROWSER_CLIPBOARD_META_TYPE, "text": "browser text"}]
    assert host_writes == []
    assert not uses_ssh_terminal()


def test_ssh_posix_terminal_paste_reads_app_slot_without_server_clipboard(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("TEXTUAL_DRIVER", raising=False)
    monkeypatch.setenv("SSH_CONNECTION", "client 123 server 22")

    def fail_server_clipboard_read() -> str:
        raise AssertionError("server clipboard must stay isolated from SSH terminals")

    monkeypatch.setattr("chrys.app.tui.clipboard.platform_helpers.clipboard_paste", fail_server_clipboard_read)
    app = _ClipboardApp()
    app.clipboard = "app slot text"

    assert paste_text_from_clipboards(app) == "app slot text"
