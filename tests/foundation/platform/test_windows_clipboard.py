# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Win32 clipboard ownership and allocation cleanup, runnable on any host."""

from __future__ import annotations

import ctypes
import io
from dataclasses import replace
from types import ModuleType, SimpleNamespace

import pytest

from chrys.foundation import platform
from chrys.foundation.platform import clipboard_worker


@pytest.mark.parametrize("failure", [PermissionError, OSError])
def test_public_windows_copy_preserves_best_effort_contract(monkeypatch: pytest.MonkeyPatch, failure) -> None:
    info = replace(platform.get_platform(), os_name="windows")
    monkeypatch.setattr(platform, "get_platform", lambda: info)

    def busy(text: str) -> None:
        raise failure("clipboard unavailable")

    monkeypatch.setattr(platform, "_clipboard_copy_windows", busy)
    assert platform.clipboard_copy("new selection") is None


class _User32:
    def __init__(self, calls: list[tuple], failure: str) -> None:
        self.calls = calls
        self.failure = failure

    def CreateWindowExW(self, exstyle, class_name, title, style, x, y, width, height, parent, menu, instance, param):
        self.calls.append(("window", class_name, parent))
        return 0 if self.failure == "window" else 41

    def DestroyWindow(self, window: int) -> bool:
        self.calls.append(("destroy", window))
        return True

    def OpenClipboard(self, window: int | None) -> bool:
        self.calls.append(("open", window))
        return True

    def EmptyClipboard(self) -> bool:
        self.calls.append(("empty",))
        return self.failure != "empty"

    def SetClipboardData(self, format: int, handle: int) -> int:
        self.calls.append(("set", format, handle))
        return 0 if self.failure == "set" else handle

    def CloseClipboard(self) -> bool:
        self.calls.append(("close",))
        return True


class _Kernel32:
    def __init__(self, calls: list[tuple]) -> None:
        self.calls = calls
        self.buffer = ctypes.create_string_buffer(200)

    def GlobalAlloc(self, flags: int, size: int) -> int:
        self.calls.append(("alloc", flags, size))
        return 73

    def GlobalLock(self, handle: int) -> int:
        return ctypes.addressof(self.buffer)

    def GlobalUnlock(self, handle: int) -> bool:
        return True

    def GlobalFree(self, handle: int) -> int:
        self.calls.append(("free", handle))
        return 0


@pytest.mark.parametrize("failure", ["", "window", "empty", "set"])
def test_windows_copy_owns_window_and_transfers_or_frees_memory(monkeypatch: pytest.MonkeyPatch, failure: str) -> None:
    calls: list[tuple] = []
    user32, kernel32 = _User32(calls, failure), _Kernel32(calls)
    api = platform._Win32ClipboardAPI(user32, kernel32)
    monkeypatch.setattr(platform, "_win32_clipboard_api", lambda: api)
    monkeypatch.setattr(platform, "_win32_error", lambda: OSError("native failure"))
    text = "中文😀\nnext line"
    expected_bytes = text.encode("utf-16-le") + b"\x00\x00"
    if failure:
        with pytest.raises(OSError, match="native failure"):
            platform._clipboard_copy_windows(text)
    else:
        platform._clipboard_copy_windows(text)

    expected = [("alloc", platform.GMEM_MOVEABLE, len(expected_bytes)), ("window", "STATIC", -3)]
    if failure != "window":
        expected.extend([("open", 41), ("empty",)])
        if failure != "empty":
            expected.append(("set", platform.CF_UNICODETEXT, 73))
        expected.extend([("close",), ("destroy", 41)])
    if failure:
        expected.append(("free", 73))
    assert calls == expected
    assert kernel32.buffer.raw[: len(expected_bytes)] == expected_bytes


@pytest.mark.parametrize(
    ("scenario", "status"),
    [
        ("transient", 0),
        ("persistent", 2),
        ("set", 1),
        ("empty", 1),
        ("other", 1),
        ("superseded", 2),
        ("late", 2),
        ("oversleep", 2),
    ],
)
def test_worker_retries_only_contention_before_emptying_the_clipboard(
    monkeypatch: pytest.MonkeyPatch, scenario: str, status: int
) -> None:
    calls: list[tuple] = []
    now = 0.0

    class BusyUser32(_User32):
        def OpenClipboard(self, window: int | None) -> bool:
            self.calls.append(("open", window))
            return scenario in ("empty", "set") or (scenario in ("transient", "late") and now >= 0.35)

    def sleep(seconds: float) -> None:
        nonlocal now
        now += seconds + (clipboard_worker.OPEN_RETRY_SECONDS if scenario == "oversleep" else 0)
        assert now < 2.0

    clock = ModuleType("clipboard_clock")
    clock.monotonic = lambda: now
    clock.sleep = sleep
    monkeypatch.setattr(clipboard_worker, "time", clock)
    api = platform._Win32ClipboardAPI(BusyUser32(calls, scenario), _Kernel32(calls))
    monkeypatch.setattr(platform, "_win32_clipboard_api", lambda: api)
    error = OSError if scenario == "other" else PermissionError
    monkeypatch.setattr(platform, "_win32_error", lambda: error("failure"))

    class Replies(io.BytesIO):
        def read(self, size: int = -1) -> bytes:
            nonlocal now
            if scenario == "late":
                now += clipboard_worker.OPEN_RETRY_SECONDS
            return super().read(size)

    output = io.BytesIO()
    replies = b"" if scenario == "superseded" else b"Y" * 100
    monkeypatch.setattr(
        clipboard_worker,
        "sys",
        SimpleNamespace(
            stdin=SimpleNamespace(buffer=Replies(b'"text"\n' + replies)), stdout=SimpleNamespace(buffer=output)
        ),
    )
    assert clipboard_worker.main() == status
    # Exactly one retry request per failed open, except the final denied
    # attempt when the budget expires. Only a committed write is acknowledged.
    retries = calls.count(("open", 41)) - int(scenario not in ("superseded", "late"))
    assert output.getvalue() == b"2" + b"B" * retries + (b"D" if status == 0 else b"")
    assert calls.count(("window", "STATIC", -3)) == calls.count(("destroy", 41)) == 1
    assert calls.count(("empty",)) == int(scenario in ("transient", "empty", "set"))
    assert calls.count(("set", platform.CF_UNICODETEXT, 73)) == int(scenario in ("transient", "set"))
    assert calls.count(("free", 73)) == int(status != 0)
    if scenario == "persistent":
        assert 1.0 <= now < 2.0
    elif scenario in ("superseded", "late", "oversleep"):
        assert calls.count(("open", 41)) == 1
    elif scenario == "transient":
        assert 0.35 <= now < 0.4
    else:
        assert calls.count(("open", 41)) == 1
        assert now == 0
