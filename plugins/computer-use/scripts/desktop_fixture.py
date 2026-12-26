# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Own a single explicitly addressed Win32 test window and its independent receipt."""

from __future__ import annotations

import asyncio
import json
import secrets
import sys
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path

from icode_computer_use.helper.process import windows_hidden_kwargs


async def await_quiet_desktop(*, timeout: float = 30, quiet_ms: int = 3000) -> bool:
    """Start a GUI case only after a quiet interval. Never retry an interrupted batch."""
    if sys.platform != "win32":
        return False
    import ctypes
    from ctypes import wintypes

    class LastInput(ctypes.Structure):
        _fields_ = [("cbSize", wintypes.UINT), ("dwTime", wintypes.DWORD)]

    last = LastInput(ctypes.sizeof(LastInput), 0)
    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        if not ctypes.windll.user32.GetLastInputInfo(ctypes.byref(last)):
            return False
        if (ctypes.windll.kernel32.GetTickCount() - last.dwTime) & 0xFFFFFFFF >= quiet_ms:
            return True
        await asyncio.sleep(0.25)
    return False


@asynccontextmanager
async def desktop_fixture(directory: Path, scenario: str = "normal") -> AsyncIterator[tuple[str, Path]]:
    title = f"iCode CUA Testbed {secrets.token_hex(5)}"
    oracle = directory / f"{scenario}.json"
    child = await asyncio.create_subprocess_exec(
        str(Path(sys.base_prefix) / "python.exe") if sys.platform == "win32" else sys.executable,
        str(Path(__file__).with_name("testbed.py")),
        "--state-file",
        str(oracle),
        "--title",
        title,
        "--timeout",
        "235",
        "--scenario",
        scenario,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.DEVNULL,
        **windows_hidden_kwargs(),
    )
    try:
        async with asyncio.timeout(10):
            while child.returncode is None:
                try:
                    data = json.loads(oracle.read_text(encoding="utf-8"))
                except FileNotFoundError, PermissionError:
                    # A Windows atomic replacement can temporarily deny a reader.
                    pass
                else:
                    if data.get("ready") and data.get("title") == title:
                        break
                await asyncio.sleep(0.05)
            else:
                raise RuntimeError(f"Testbed exited with code {child.returncode}")
        yield title, oracle
    finally:
        if child.returncode is None:
            child.terminate()
        try:
            await asyncio.wait_for(child.wait(), 3)
        except TimeoutError:
            child.kill()
            await asyncio.wait_for(child.wait(), 3)
