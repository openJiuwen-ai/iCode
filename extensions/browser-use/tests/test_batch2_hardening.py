# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Regression tests for Batch 2 hardening: targetCrashed fast-fail, parallel attach enable, RefTable LRU cap, stale profile sweep, and Win32 Job edge cases."""

from __future__ import annotations

import asyncio
import ctypes
import os
import struct
import time
from pathlib import Path
from typing import Any

import pytest

from icode_browser_use.cdp import _win32 as win32_mod
from icode_browser_use.cdp import launcher as launcher_mod
from icode_browser_use.cdp.process import ChildProcess
from icode_browser_use.driver import ChromeDriver
from icode_browser_use.driver.observe import RefTable
from icode_browser_use.driver.tabs import TabState, enable_page_session
from icode_browser_use.policy import BrowserConfig, Owner
from icode_browser_use.protocol import BrowserError, PageState


async def test_a7_target_crashed_fails_fast_and_recovers_on_goto() -> None:
    """A7: Inspector/Target targetCrashed fails follow-up reads fast and recovers cleanly on browser_goto."""
    drv = ChromeDriver(Owner(("crash", "session", ""), "session", 0.0), BrowserConfig())
    tab = TabState(tab_id="t1", target_id="tgt-1", session_id="sid-1", url="https://app.example", title="App")
    drv._tabs = {"t1": tab}
    drv._session_to_tab = {"sid-1": tab}
    drv._tab_order = ["t1"]
    drv._active_tab_id = "t1"
    sent: list[str] = []

    class _StubCdp:
        closed = False

        async def send(self, method: str, params: dict[str, Any] | None = None, **_kwargs: Any) -> dict[str, Any]:
            sent.append(method)
            if method == "Page.navigate":
                tab.url = str((params or {}).get("url") or tab.url)
                tab.dom_ready.set()
                return {"frameId": "f1"}
            return {}

    drv._cdp = _StubCdp()  # type: ignore[assignment]

    # Trigger crash event by targetId (Target.targetCrashed shape).
    await drv._on_target_crashed({"targetId": "tgt-1", "status": "oom"}, None)
    assert tab.crashed is True and tab.crash_reason == "oom"

    with pytest.raises(BrowserError) as exc_info:
        await drv.act([])
    assert exc_info.value.code == "unavailable" and "crashed" in exc_info.value.message
    assert sent == []  # Failed fast before sending any CDP commands.

    # browser_goto is allowed on a crashed tab and clears the crashed flag once Page.navigate succeeds.
    async def _fake_settle(_t: TabState, *, wait_dom_event: bool = True) -> None:
        return None

    async def _fake_capture(t: TabState) -> PageState:
        return PageState(url=t.url, title="Recovered")

    drv._settle_after_nav = _fake_settle  # type: ignore[method-assign]
    drv.capture_state = _fake_capture  # type: ignore[method-assign]
    out = await drv.goto(url="https://1.1.1.1/recovered")
    assert tab.crashed is False and out.state.title == "Recovered"
    assert "Page.navigate" in sent


async def test_a4_enable_page_session_runs_page_and_network_enable_concurrently() -> None:
    """A4: Page.enable and Network.enable run in parallel rather than serially stalling the event queue."""
    in_flight = 0
    max_in_flight = 0

    class _SlowEnableCdp:
        async def send(self, method: str, _params: dict[str, Any] | None = None, **_kwargs: Any) -> dict[str, Any]:
            nonlocal in_flight, max_in_flight
            if method in {"Page.enable", "Network.enable"}:
                in_flight += 1
                max_in_flight = max(max_in_flight, in_flight)
                try:
                    await asyncio.sleep(0.06)
                finally:
                    in_flight -= 1
            return {}

    t0 = asyncio.get_running_loop().time()
    await enable_page_session(_SlowEnableCdp(), "tgt-1", "sid-1", waiting_for_debugger=True)  # type: ignore[arg-type]
    elapsed = asyncio.get_running_loop().time() - t0
    assert max_in_flight == 2
    assert elapsed < 0.11


def test_defect10_ref_table_caps_entries_per_tab_with_lru_eviction() -> None:
    """Defect #10: RefTable stays bounded per tab while preserving recently accessed live refs."""
    table = RefTable(max_per_tab=3)
    r1 = table.ref_for("t1", 1, 101)
    r2 = table.ref_for("t1", 1, 102)
    r3 = table.ref_for("t1", 1, 103)
    # Touch r1 so r2 becomes the least-recently-used ref.
    assert table.ref_for("t1", 1, 101) == r1
    r4 = table.ref_for("t1", 1, 104)

    assert table.resolve(r1, tab_id="t1", doc_epoch=1) == 101
    assert table.resolve(r3, tab_id="t1", doc_epoch=1) == 103
    assert table.resolve(r4, tab_id="t1", doc_epoch=1) == 104
    with pytest.raises(BrowserError) as exc_info:
        table.resolve(r2, tab_id="t1", doc_epoch=1)
    assert exc_info.value.code == "stale_ref"
    assert len(table._ref_to_key) == 3

    # Independent tab keeps its own cap; pruning t1 does not touch t2.
    t2_ref = table.ref_for("t2", 1, 201)
    table.prune_tab("t1")
    assert table.resolve(t2_ref, tab_id="t2", doc_epoch=1) == 201
    assert len(table._ref_to_key) == 1


def test_defect4_sweep_stale_profiles_only_removes_old_chrome_dirs(tmp_path: Path) -> None:
    """Defect #4: Startup sweep deletes icode-chrome-* dirs older than 24h without touching fresh or unrelated dirs."""
    old_dir = tmp_path / "icode-chrome-old"
    fresh_dir = tmp_path / "icode-chrome-fresh"
    excluded_dir = tmp_path / "icode-chrome-excluded"
    unrelated_dir = tmp_path / "other-temp-dir"
    for d in (old_dir, fresh_dir, excluded_dir, unrelated_dir):
        d.mkdir()
        (d / "marker.txt").write_text("x", encoding="utf-8")

    old_ts = time.time() - 90000.0
    os.utime(old_dir, (old_ts, old_ts))
    os.utime(excluded_dir, (old_ts, old_ts))
    os.utime(unrelated_dir, (old_ts, old_ts))

    removed = launcher_mod.sweep_stale_profiles(base_dir=tmp_path, exclude=excluded_dir, max_age_seconds=86400.0)
    assert removed == 1
    assert not old_dir.exists()
    assert fresh_dir.exists()
    assert excluded_dir.exists()
    assert unrelated_dir.exists()


def test_defect6_win_job_pids_grows_buffer_past_64(monkeypatch: pytest.MonkeyPatch) -> None:
    """Defect #6: win_job_pids retries with a larger buffer when a Job contains >64 processes."""
    total_pids = tuple(1000 + i for i in range(80))
    calls: list[int] = []

    class _FakeKernel32:
        def QueryInformationJobObject(self, _job: int, _cls: int, buf: Any, buf_len: int, _ret: Any) -> int:
            cap = (buf_len - 8) // win32_mod._WIN_PTR_BYTES
            calls.append(cap)
            if cap < len(total_pids):
                struct.pack_into("<II", buf, 0, len(total_pids), 0)
                return 0
            struct.pack_into("<II", buf, 0, len(total_pids), len(total_pids))
            for i, pid in enumerate(total_pids):
                struct.pack_into(win32_mod._WIN_PTR_FMT, buf, 8 + i * win32_mod._WIN_PTR_BYTES, pid)
            return 1

    monkeypatch.setattr(win32_mod.sys, "platform", "win32")
    monkeypatch.setattr(win32_mod, "_kernel32", lambda: _FakeKernel32())
    if hasattr(ctypes, "set_last_error"):
        ctypes.set_last_error(win32_mod._ERROR_MORE_DATA)

    pids = win32_mod.win_job_pids(999)
    assert pids == total_pids
    assert len(calls) == 2 and calls[0] == 64 and calls[1] >= 80


def test_defect5_win_job_query_repeated_failure_falls_back_to_captured_rundown_handles(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Defect #5: After repeated Job query failures, fall back to captured rundown handles once all have exited."""
    monkeypatch.setattr("icode_browser_use.cdp.process.sys.platform", "win32")
    monkeypatch.setattr("icode_browser_use.cdp.process._win_close_handle", lambda _h: None)
    monkeypatch.setattr("icode_browser_use.cdp.process._win_job_alive", lambda _job: None)
    monkeypatch.setattr("icode_browser_use.cdp.process._win_job_pids", lambda _job: (4321,))
    monkeypatch.setattr("icode_browser_use.cdp.process._win_open_sync_handles", lambda _pids: [777])
    monkeypatch.setattr("icode_browser_use.cdp.process._terminate_windows", lambda _pid, _job: None)
    handle_alive = True
    monkeypatch.setattr("icode_browser_use.cdp.process._win_handle_alive", lambda _h: handle_alive)

    class _ExitedPopen:
        pid = 4321

        def poll(self) -> int:
            return 0

    child = ChildProcess(pid=4321, start_time=time.time(), _popen=_ExitedPopen(), _job=1234)  # type: ignore[arg-type]
    # Simulate _kill_once capturing rundown handle 777.
    child._kill_once()
    assert child._win_rundown_captured is True
    # First two query failures stay fail-closed.
    assert child.alive is True
    assert child.alive is True
    # Third query failure checks rundown handle 777: still alive while handle is open.
    assert child.alive is True
    # Once handle 777 finishes kernel exit rundown, child confirms exit instead of wedging quota forever.
    handle_alive = False
    assert child.alive is False
