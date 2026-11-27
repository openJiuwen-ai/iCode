# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Single-process browser registry: per-owner slots, 4-state lifecycle, reserved quota, deadlines, idle reclaim.

Invariants (each pinned by a contract test):

- Liveness has one source of truth, this registry's state. A driver reports an unexpected death only by
  calling ``on_disconnect`` on the event-loop thread; ``is_open`` is read in exactly one place, ``_usable``.
- Every non-terminal state is bounded: STARTING by ``start_timeout``, a running operation by ``op_timeout``,
  CLOSING by ``close_timeout`` and then ``terminate_sync()``. Every instance therefore reaches CLOSED and
  returns its quota slot exactly once, whatever the driver does; every escalation is logged.
- The quota covers STARTING, READY and CLOSING. Invocation-scoped owners (sub-agents, workflow nodes)
  hold at most ``max_instances - 1`` slots, so one always stays free for a session's main chat.
- One event loop per registry: locks and tasks belong to the loop that first used them. A registry whose
  loop has closed is reset (its browsers killed) on next use; using it from a second live loop raises.
- Drivers get their settings only from this registry's ``BrowserConfig`` (via the factory), so there is
  exactly one configuration source.
"""

from __future__ import annotations

import asyncio
import atexit
import contextlib
import functools
import logging
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any, Literal

from .policy import BrowserConfig, Owner, OwnerKey
from .protocol import BrowserDriver, BrowserError, PageState

logger = logging.getLogger(__name__)


def _consume_task_exception(task: asyncio.Future[Any]) -> None:
    if not task.cancelled():
        task.exception()


DriverFactory = Callable[[Owner, BrowserConfig], BrowserDriver]
"""Builds one driver for *owner*; the driver takes every setting it needs from the given config."""
_State = Literal["STARTING", "READY", "CLOSING", "CLOSED"]


def _unwired_factory(_owner: Owner, _config: BrowserConfig) -> BrowserDriver:
    raise BrowserError("unavailable", "Browser driver is not configured yet (ChromeDriver lands in Commit #3).")


def _limit(seconds: float) -> float | None:
    return seconds if seconds > 0 else None


def _running_loop() -> asyncio.AbstractEventLoop | None:
    try:
        return asyncio.get_running_loop()
    except RuntimeError:
        return None


@dataclass(eq=False)
class _Instance:
    owner: Owner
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


class BrowserRegistry:
    def __init__(self, factory: DriverFactory = _unwired_factory, config: BrowserConfig | None = None) -> None:
        self._factory = factory
        self.config = config if config is not None else BrowserConfig.from_env()
        self._slots: dict[OwnerKey, _Slot] = {}
        self._quota: set[_Instance] = set()
        self._loop: asyncio.AbstractEventLoop | None = None

    def configure(self, *, factory: DriverFactory | None = None, config: BrowserConfig | None = None) -> None:
        if factory is not None:
            self._factory = factory
        if config is not None:
            self.config = config

    def peek_state(self, key: OwnerKey) -> PageState | None:
        slot = self._slots.get(key)
        inst = slot.current if slot is not None else None
        return inst.driver.peek_state() if inst is not None and self._usable(inst) else None

    async def run[T](
        self,
        owner: Owner,
        fn: Callable[[BrowserDriver], Awaitable[T]],
        *,
        lazy_start: bool = False,
        allow_dialog: bool = False,
    ) -> T:
        """Run *fn* on *owner*'s driver under its slot lock.

        Only a *lazy_start* call may launch a browser; any other call binds, at admission, to the
        instance then current and fails with ``not_found`` if that instance is gone by its turn.
        """
        key = owner.key
        self._bind_loop()
        slot = self._slots.setdefault(key, _Slot()) if lazy_start else self._slots.get(key)
        bound = None if lazy_start or slot is None else slot.current
        if slot is None or (not lazy_start and (bound is None or bound.state not in {"STARTING", "READY"})):
            raise BrowserError("not_found", "No browser is open; call browser_goto first.")
        slot.admitted += 1
        try:
            async with slot.lock:
                self._cancel_idle(slot)
                inst = await self._acquire(slot, owner, bound)
                deadline = asyncio.timeout(_limit(self.config.op_timeout))
                try:
                    if not allow_dialog and (state := inst.driver.peek_state()) is not None and state.dialog:
                        raise BrowserError("dialog_open", "A JavaScript dialog is open; call browser_dialog first.")
                    async with deadline:
                        return await fn(inst.driver)
                except TimeoutError as exc:
                    if not deadline.expired():
                        raise
                    logger.warning("Browser operation for %s exceeded %gs; closing it", key, self.config.op_timeout)
                    self._begin_close(slot, inst)
                    raise BrowserError(
                        "timeout", f"Browser operation exceeded {self.config.op_timeout:g}s; the browser was closed."
                    ) from exc
                finally:
                    self._settle(slot, inst)
        finally:
            slot.admitted -= 1
            self._maybe_drop_slot(key, slot)

    async def close(self, key: OwnerKey) -> bool:
        """Close every instance *key* still holds; never raises for a failed graceful close (it escalates)."""
        self._bind_loop()
        slot = self._slots.get(key)
        targets = {inst for inst in self._quota if inst.owner.key == key}
        if slot is not None and slot.current is not None:
            targets.add(slot.current)
        tasks = {task for inst in targets if (task := self._begin_close(slot, inst)) is not None}
        for task in tasks:
            await asyncio.shield(task)
        return bool(tasks)

    def terminate_all_sync(self) -> None:
        """Synchronously kill every instance (for ``atexit``); one failing driver never skips the others."""
        instances = set(self._quota) | {slot.current for slot in self._slots.values() if slot.current is not None}
        for slot in self._slots.values():
            self._cancel_idle(slot)
        for inst in instances:
            inst.state = "CLOSED"
            inst.close_task = None
            self._terminate(inst)
        self._quota = set()
        self._slots = {}
        self._loop = None

    def _bind_loop(self) -> None:
        """Pin the registry to one event loop: reset it if its old loop closed, refuse a second live loop."""
        loop = asyncio.get_running_loop()
        if self._loop is loop:
            return
        if self._loop is not None and (self._slots or self._quota):
            if not self._loop.is_closed():
                raise RuntimeError("The browser registry belongs to another running event loop.")
            logger.warning("Event loop of the browser registry closed with browsers open; killing them")
            self.terminate_all_sync()
        self._loop = loop

    @staticmethod
    def _terminate(inst: _Instance) -> None:
        """Hard-kill one driver; a failure is logged (the process may be orphaned) but never propagates."""
        try:
            inst.driver.terminate_sync()
        except Exception:
            logger.exception("terminate_sync failed for browser %s; its process may be orphaned", inst.owner.key)

    @staticmethod
    def _usable(inst: _Instance) -> bool:
        return inst.state == "READY" and inst.driver.is_open

    async def _acquire(self, slot: _Slot, owner: Owner, bound: _Instance | None) -> _Instance:
        inst = slot.current
        if inst is not None and not self._usable(inst):
            self._begin_close(slot, inst)
            inst = None
        if bound is not None:
            if inst is not bound:
                raise BrowserError("not_found", "Browser was closed or restarted; call browser_goto first.")
            return inst
        return inst if inst is not None else await self._start(slot, owner)

    async def _start(self, slot: _Slot, owner: Owner) -> _Instance:
        self._check_capacity(owner)
        inst = _Instance(owner, self._factory(owner, self.config))
        self._quota.add(inst)
        slot.current = inst
        deadline = asyncio.timeout(_limit(self.config.start_timeout))
        try:
            async with deadline:
                await inst.driver.start(on_disconnect=functools.partial(self._on_disconnect, inst))
        except BaseException as exc:
            self._begin_close(slot, inst)
            if isinstance(exc, TimeoutError) and deadline.expired():
                logger.warning("Browser for %s did not start within %gs", owner.key, self.config.start_timeout)
                raise BrowserError("timeout", f"Browser did not start within {self.config.start_timeout:g}s.") from exc
            raise
        if inst.state != "STARTING" or slot.current is not inst:
            self._begin_close(slot, inst)
            raise BrowserError("not_found", "Browser closed during startup; call browser_goto again.")
        inst.state = "READY"
        return inst

    def _check_capacity(self, owner: Owner) -> None:
        limit = self.config.max_instances
        if len(self._quota) >= limit:
            raise BrowserError("unavailable", f"All {limit} browsers are in use; close one with browser_close first.")
        if owner.scope == "invocation" and limit > 1:
            held = sum(1 for inst in self._quota if inst.owner.scope == "invocation")
            if held >= limit - 1:
                raise BrowserError(
                    "unavailable",
                    f"Sub-agents and workflow nodes may hold {limit - 1} of {limit} browsers; "
                    "one stays reserved for the main chat.",
                )

    def _settle(self, slot: _Slot, inst: _Instance) -> None:
        inst.last_used = time.monotonic()
        if slot.current is not inst or inst.state != "READY":
            return
        if self._usable(inst):
            self._arm_idle(slot, inst)
        else:
            self._begin_close(slot, inst)

    def _on_disconnect(self, inst: _Instance) -> None:
        """Driver push, event-loop thread only: the browser died, so reclaim exactly this instance."""
        if inst.state == "CLOSED":
            return
        if self._loop is None or self._loop is not _running_loop():
            logger.error("Driver for %s reported a disconnect off the registry's event loop", inst.owner.key)
            raise RuntimeError("on_disconnect must be called on the browser registry's event loop thread.")
        self._begin_close(self._slots.get(inst.owner.key), inst)

    def _begin_close(self, slot: _Slot | None, inst: _Instance) -> asyncio.Task[None] | None:
        if inst.state == "CLOSED":
            return None
        loop = asyncio.get_running_loop()  # raises off the loop thread before any state changes
        inst.state = "CLOSING"
        if slot is not None and slot.current is inst:
            self._cancel_idle(slot)
            slot.current = None
            self._maybe_drop_slot(inst.owner.key, slot)
        if inst.close_task is None or inst.close_task.done():
            inst.close_task = loop.create_task(self._run_close(inst))
            inst.close_task.add_done_callback(_consume_task_exception)
        return inst.close_task

    async def _run_close(self, inst: _Instance) -> None:
        try:
            async with asyncio.timeout(_limit(self.config.close_timeout)):
                await inst.driver.close()
        except BaseException as exc:
            # A failed or overrunning graceful close escalates to a hard kill, so CLOSED is always reached.
            logger.warning("Graceful close of browser %s failed (%r); killing it", inst.owner.key, exc)
            self._terminate(inst)
            if not isinstance(exc, Exception):
                self._finish(inst)
                raise
        self._finish(inst)

    def _finish(self, inst: _Instance) -> None:
        inst.state = "CLOSED"
        inst.close_task = None
        self._quota.discard(inst)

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
        idle = inst.owner.idle_seconds
        if idle <= 0 or inst.state != "READY":
            return

        async def _reclaim() -> None:
            with contextlib.suppress(asyncio.CancelledError):
                while slot.current is inst and inst.state == "READY":
                    remaining = idle - (time.monotonic() - inst.last_used)
                    if remaining > 0 or slot.admitted > 0:
                        await asyncio.sleep(remaining if remaining > 0 else min(idle, 0.05))
                        continue
                    slot.idle_task = None
                    self._begin_close(slot, inst)
                    return
            if slot.idle_task is asyncio.current_task():
                slot.idle_task = None
                self._maybe_drop_slot(inst.owner.key, slot)

        slot.idle_task = asyncio.get_running_loop().create_task(_reclaim())


registry = BrowserRegistry()
atexit.register(registry.terminate_all_sync)
