# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Single-process owner registry, 4-state lifecycle, quota, shared close, and idle reclaim."""

from __future__ import annotations

import asyncio
import atexit
import contextlib
import functools
import os
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal

from .protocol import BrowserDriver, BrowserError, PageState, ScreenshotOutcome
from .screenshots import ScreenshotStore, consume_task_exception

OwnerKey = tuple[str | None, str, str]
DriverFactory = Callable[[OwnerKey], BrowserDriver]
_State = Literal["STARTING", "READY", "CLOSING", "CLOSED"]
DEFAULT_IDLE_SECONDS = 600.0
DEFAULT_MAX_INSTANCES = 4


def _unwired_factory(_owner: OwnerKey) -> BrowserDriver:
    raise BrowserError("unavailable", "Browser driver is not configured yet (ChromeDriver lands in Commit #3).")


@dataclass(eq=False)
class _Instance:
    key: OwnerKey
    driver: BrowserDriver
    state: _State = "STARTING"
    last_used: float = field(default_factory=time.monotonic)
    close_task: asyncio.Task[None] | None = None


@dataclass
class _Slot:
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    admitted: int = 0
    current: _Instance | None = None
    idle_task: asyncio.Task[None] | None = None


def _env_float(name: str, default: float, *, minimum: float = 0.0) -> float:
    try:
        return max(minimum, float(raw)) if (raw := os.environ.get(name, "").strip()) else default
    except ValueError:
        return default


class BrowserRegistry:
    def __init__(self, factory: DriverFactory = _unwired_factory) -> None:
        self._factory, self._slots, self._quota, self._shots = factory, {}, set(), ScreenshotStore()
        self._slots: dict[OwnerKey, _Slot]
        self._quota: set[_Instance]

    def configure_factory(self, factory: DriverFactory) -> None:
        self._factory = factory

    def peek_state(self, key: OwnerKey) -> PageState | None:
        inst = slot.current if (slot := self._slots.get(key)) else None
        return inst.driver.peek_state() if inst and inst.state == "READY" and inst.driver.is_open else None

    async def run[T](self, key: OwnerKey, fn: Callable[[BrowserDriver], Awaitable[T]], *, lazy_start: bool = True) -> T:
        slot = self._slots.setdefault(key, _Slot()) if lazy_start else self._slots.get(key)
        bound = None if lazy_start else (slot.current if slot else None)
        if slot is None or (not lazy_start and (bound is None or bound.state not in {"STARTING", "READY"})):
            raise BrowserError("not_found", "No browser is open; call browser_goto first.")
        slot.admitted += 1
        try:
            async with slot.lock:
                self._cancel_idle(slot)
                inst = slot.current
                if bound is not None:
                    if inst is not bound or inst.state != "READY":
                        raise BrowserError("not_found", "Browser was closed or restarted; call browser_goto first.")
                elif inst is None or inst.state != "READY":
                    max_n = int(_env_float("ICODE_BROWSER_MAX_INSTANCES", float(DEFAULT_MAX_INSTANCES), minimum=1.0))
                    if len(self._quota) >= max_n:
                        raise BrowserError("unavailable", f"Max concurrent browsers ({max_n}) in use; close one first.")
                    inst = _Instance(key, self._factory(key))
                    self._quota.add(inst)
                    slot.current = inst
                    try:
                        await inst.driver.start(on_disconnect=functools.partial(self._on_disconnect, inst))
                    except BaseException:
                        self._begin_close(slot, inst)
                        raise
                    if inst.state != "STARTING" or slot.current is not inst:
                        self._begin_close(slot, inst)
                        raise BrowserError("not_found", "Browser closed during startup; call browser_goto again.")
                    inst.state = "READY"
                inst.last_used = time.monotonic()
                try:
                    return await fn(inst.driver)
                finally:
                    inst.last_used = time.monotonic()
                    if inst.state == "READY" and slot.current is inst:
                        self._begin_close(slot, inst) if not inst.driver.is_open else self._arm_idle(slot, inst)
        finally:
            slot.admitted -= 1
            self._maybe_drop_slot(key, slot)

    async def save_screenshot(
        self, key: OwnerKey, session_dir: Path | None, out: ScreenshotOutcome
    ) -> tuple[Path, str]:
        inst = slot.current if (slot := self._slots.get(key)) else None
        if inst is None or inst.state != "READY":
            raise BrowserError("not_found", "No open browser for screenshot.")
        can_pub = (lambda: True) if session_dir is not None else (lambda: inst.state == "READY")
        return await self._shots.save(inst, session_dir, out, can_publish=can_pub)

    async def close(self, key: OwnerKey) -> bool:
        slot = self._slots.get(key)
        targets = {i for i in self._quota if i.key == key} | ({slot.current} if slot and slot.current else set())
        tasks = {t for i in targets if (t := self._begin_close(slot, i)) is not None}
        for task in tasks:
            await asyncio.shield(task)
        return bool(tasks)

    def terminate_all_sync(self) -> None:
        insts = set(self._quota) | {s.current for s in self._slots.values() if s.current}
        for slot in self._slots.values():
            self._cancel_idle(slot)
        for inst in insts:
            inst.state, inst.close_task = "CLOSED", None
            with contextlib.suppress(Exception):
                inst.driver.terminate_sync()
        self._shots.cleanup_all_sync()
        self._quota, self._slots = set(), {}

    def _on_disconnect(self, inst: _Instance) -> None:
        if inst.state != "CLOSED":
            with contextlib.suppress(RuntimeError):
                self._begin_close(self._slots.get(inst.key), inst)

    def _begin_close(self, slot: _Slot | None, inst: _Instance) -> asyncio.Task[None] | None:
        if inst.state == "CLOSED":
            return None
        inst.state = "CLOSING"
        if slot is not None and slot.current is inst:
            self._cancel_idle(slot)
            slot.current = None
            self._maybe_drop_slot(inst.key, slot)
        if inst.close_task is None or inst.close_task.done():
            inst.close_task = asyncio.get_running_loop().create_task(self._run_close(inst))
            inst.close_task.add_done_callback(consume_task_exception)
        return inst.close_task

    async def _run_close(self, inst: _Instance) -> None:
        try:
            await inst.driver.close()
        except BaseException:
            inst.close_task = None
            raise
        inst.state, inst.close_task = "CLOSED", None
        self._quota.discard(inst)
        await self._shots.release_owner(inst)

    def _maybe_drop_slot(self, key: OwnerKey, slot: _Slot) -> None:
        if slot.current is None and slot.admitted == 0 and slot.idle_task is None and self._slots.get(key) is slot:
            self._slots.pop(key, None)

    def _cancel_idle(self, slot: _Slot) -> None:
        task, slot.idle_task = slot.idle_task, None
        with contextlib.suppress(RuntimeError):
            if task is not None and not task.done() and task is not asyncio.current_task():
                task.cancel()

    def _arm_idle(self, slot: _Slot, inst: _Instance) -> None:
        self._cancel_idle(slot)
        if (idle := _env_float("ICODE_BROWSER_IDLE_SECONDS", DEFAULT_IDLE_SECONDS)) <= 0 or inst.state != "READY":
            return

        async def _reclaim() -> None:
            with contextlib.suppress(asyncio.CancelledError):
                while slot.current is inst and inst.state == "READY":
                    if (rem := idle - (time.monotonic() - inst.last_used)) > 0 or slot.admitted > 0:
                        await asyncio.sleep(rem if rem > 0 else min(idle, 0.05))
                        continue
                    slot.idle_task = None
                    self._begin_close(slot, inst)
                    return
            if slot.idle_task is asyncio.current_task():
                slot.idle_task = None
                self._maybe_drop_slot(inst.key, slot)

        slot.idle_task = asyncio.get_running_loop().create_task(_reclaim())


registry = BrowserRegistry()
atexit.register(registry.terminate_all_sync)
