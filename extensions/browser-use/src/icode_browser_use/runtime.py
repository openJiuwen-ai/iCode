# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Single-process owner registry, per-owner locking, idle reclaim, and ``atexit`` cleanup (zero chrys/CDP)."""

from __future__ import annotations

import asyncio
import atexit
import contextlib
import os
import secrets
import tempfile
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path

from .protocol import BrowserDriver, BrowserError, PageState, ScreenshotOutcome

OwnerKey = tuple[str | None, str, str]
DriverFactory = Callable[[OwnerKey], BrowserDriver]

DEFAULT_IDLE_SECONDS = 600.0
DEFAULT_MAX_INSTANCES = 4
_MIME_EXT = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp"}


def _unwired_factory(_owner: OwnerKey) -> BrowserDriver:
    raise BrowserError("unavailable", "Browser driver is not configured yet (ChromeDriver lands in Commit #3).")


@dataclass
class _OwnerSlot:
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    driver: BrowserDriver | None = None
    last_used: float = 0.0
    idle_task: asyncio.Task[None] | None = None
    shot_seq: int = 0
    fallback_dir: tempfile.TemporaryDirectory[str] | None = None


def _env_float(name: str, default: float, *, minimum: float = 0.0) -> float:
    raw = os.environ.get(name, "").strip()
    try:
        return max(minimum, float(raw)) if raw else default
    except ValueError:
        return default


def _write_bytes(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)


class BrowserRegistry:
    """In-memory single-process registry of per-owner ``BrowserDriver`` instances."""

    def __init__(self, factory: DriverFactory = _unwired_factory) -> None:
        self._factory: DriverFactory = factory
        self._slots: dict[OwnerKey, _OwnerSlot] = {}

    def configure_factory(self, factory: DriverFactory) -> None:
        self._factory = factory

    def peek_state(self, key: OwnerKey) -> PageState | None:
        slot = self._slots.get(key)
        return slot.driver.peek_state() if slot and slot.driver and slot.driver.is_open else None

    async def run[T](self, key: OwnerKey, fn: Callable[[BrowserDriver], Awaitable[T]], *, lazy_start: bool = True) -> T:
        max_inst = int(_env_float("ICODE_BROWSER_MAX_INSTANCES", float(DEFAULT_MAX_INSTANCES), minimum=1.0))
        if lazy_start and ((cur := self._slots.get(key)) is None or cur.driver is None):
            await self._evict_if_full(key, max_inst)
        slot = self._slots.setdefault(key, _OwnerSlot())
        async with slot.lock:
            self._cancel_idle(slot)
            slot.last_used = time.monotonic()
            try:
                if slot.driver is None:
                    if not lazy_start:
                        raise BrowserError("not_found", "No browser is open; call browser_goto first.")
                    if self._open_count(exclude=slot) >= max_inst:
                        raise BrowserError(
                            "unavailable",
                            f"Maximum concurrent browsers ({max_inst}) are busy; close an open browser first.",
                        )
                    slot.driver = self._factory(key)
                return await fn(slot.driver)
            finally:
                slot.last_used = time.monotonic()
                if slot.driver is None or not slot.driver.is_open:
                    slot.driver = None
                    self._drop_slot(key, slot)
                else:
                    self._arm_idle(key, slot)

    async def save_screenshot(
        self, key: OwnerKey, session_dir: Path | None, out: ScreenshotOutcome
    ) -> tuple[Path, str]:
        slot = self._slots.setdefault(key, _OwnerSlot())
        slot.shot_seq += 1
        name = f"shot-{slot.shot_seq:03d}-{secrets.token_hex(3)}.{_MIME_EXT.get(out.mime_type, 'png')}"
        if session_dir is not None:
            path, rel = session_dir / "screenshots" / name, f"screenshots/{name}"
        else:
            slot.fallback_dir = slot.fallback_dir or tempfile.TemporaryDirectory(prefix="icode-browser-shots-")
            path, rel = Path(slot.fallback_dir.name) / name, name
        await asyncio.to_thread(_write_bytes, path, out.data)
        return path.resolve(), rel

    async def close(self, key: OwnerKey) -> bool:
        slot = self._slots.get(key)
        if slot is None:
            return False
        async with slot.lock:
            self._cancel_idle(slot)
            return await self._close_locked(key, slot)

    def terminate_all_sync(self) -> None:
        """Synchronous ``atexit``/test teardown: terminate every driver without touching an event loop."""
        for slot in list(self._slots.values()):
            self._cancel_idle(slot)
            driver, slot.driver = slot.driver, None
            if driver is not None:
                with contextlib.suppress(OSError, RuntimeError):
                    driver.terminate_sync()
            self._cleanup_fallback(slot)
        self._slots.clear()

    def _open_count(self, *, exclude: _OwnerSlot | None = None) -> int:
        return sum(1 for s in self._slots.values() if s is not exclude and s.driver is not None and s.driver.is_open)

    async def _evict_if_full(self, exclude_key: OwnerKey, max_inst: int) -> None:
        while self._open_count() >= max_inst:
            idle = [
                (k, s)
                for k, s in list(self._slots.items())
                if k != exclude_key and s.driver and s.driver.is_open and not s.lock.locked()
            ]
            if not idle:
                return
            await self.close(min(idle, key=lambda item: item[1].last_used)[0])

    async def _close_locked(self, key: OwnerKey, slot: _OwnerSlot) -> bool:
        driver, slot.driver = slot.driver, None
        try:
            if driver is not None:
                await driver.close()
        finally:
            self._drop_slot(key, slot)
        return driver is not None

    def _drop_slot(self, key: OwnerKey, slot: _OwnerSlot) -> None:
        self._cleanup_fallback(slot)
        if self._slots.get(key) is slot:
            self._slots.pop(key, None)

    def _cancel_idle(self, slot: _OwnerSlot) -> None:
        task, slot.idle_task = slot.idle_task, None
        if task is None or task.done():
            return
        with contextlib.suppress(RuntimeError):
            if task is asyncio.current_task():
                return
        with contextlib.suppress(RuntimeError):
            task.cancel()

    def _cleanup_fallback(self, slot: _OwnerSlot) -> None:
        tmp, slot.fallback_dir = slot.fallback_dir, None
        if tmp is not None:
            tmp.cleanup()

    def _arm_idle(self, key: OwnerKey, slot: _OwnerSlot) -> None:
        self._cancel_idle(slot)
        idle = _env_float("ICODE_BROWSER_IDLE_SECONDS", DEFAULT_IDLE_SECONDS)
        if idle <= 0 or slot.driver is None or not slot.driver.is_open:
            return

        async def _reclaim() -> None:
            with contextlib.suppress(asyncio.CancelledError):
                while True:
                    if (rem := idle - (time.monotonic() - slot.last_used)) > 0:
                        await asyncio.sleep(rem)
                    async with slot.lock:
                        if slot.driver is None or not slot.driver.is_open:
                            slot.idle_task = None
                            return
                        if time.monotonic() - slot.last_used < idle:
                            continue
                        slot.idle_task = None
                        await self._close_locked(key, slot)
                        return

        slot.idle_task = asyncio.get_running_loop().create_task(_reclaim())


registry = BrowserRegistry()
atexit.register(registry.terminate_all_sync)
