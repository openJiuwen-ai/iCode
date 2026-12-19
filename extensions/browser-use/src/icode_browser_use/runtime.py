# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Single-process browser registry: per-owner slots, 4-state lifecycle, reserved quota, deadlines, idle reclaim.

Invariants (each pinned by a contract test):

- Liveness has one source of truth, this registry's state. A driver reports an unexpected death only by
  calling ``on_disconnect`` on the event-loop thread; ``is_open`` is read in exactly one place, ``_usable``.
- Every non-terminal state is bounded independently of driver cooperation with ``CancelledError``:
  STARTING by ``start_timeout``, a running operation by ``op_timeout``, CLOSING by ``close_timeout`` and
  then ``terminate_sync()``. Quota is returned ONLY once exit is confirmed (graceful close or kill succeeds
  and ``not is_open``); a failed kill retains the instance and quota for retry / ``atexit`` and raises.
- Per-owner generational boundary: one owner never holds a CLOSING and a READY browser simultaneously, and
  a ``lazy_start`` call queued before an explicit ``close()`` does not resurrect a browser after close.
- The quota covers STARTING, READY and CLOSING. Invocation-scoped owners (sub-agents, workflow nodes)
  hold at most ``max_instances - 1`` slots, so one always stays free for a session's main chat. When
  full, idle READY instances belonging to other owners (``admitted == 0``) are closed and confirmed
  exited before starting a new browser; active or non-idle saturation fails fast with ``unavailable``.
- One event loop per registry; drivers get settings only from this registry's ``BrowserConfig``.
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
_DEADLINE_CANCEL_GRACE_SECONDS = 0.05
_CALLER_CANCEL_GRACE_SECONDS = 1.0


class _DeadlineExceeded(Exception):
    """Internal signal that a driver coroutine did not settle within its registry deadline."""


def _unwired_factory(_owner: Owner, _config: BrowserConfig) -> BrowserDriver:
    raise BrowserError("unavailable", "Browser driver is not configured yet (ChromeDriver lands in Commit #3).")


def _default_driver_factory(owner: Owner, config: BrowserConfig) -> BrowserDriver:
    from .driver import create_chrome_driver

    return create_chrome_driver(owner, config)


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
    exit_check: asyncio.TimerHandle | None = None
    exit_check_started: bool = False
    pending_tasks: set[asyncio.Task[Any]] = field(default_factory=set)


@dataclass
class _Slot:
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    admitted: int = 0
    close_epoch: int = 0
    current: _Instance | None = None
    idle_task: asyncio.Task[None] | None = None


class BrowserRegistry:
    def __init__(self, factory: DriverFactory = _default_driver_factory, config: BrowserConfig | None = None) -> None:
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
        seen_epoch = slot.close_epoch
        slot.admitted += 1
        try:
            async with slot.lock:
                if lazy_start and slot.close_epoch != seen_epoch:
                    raise BrowserError("not_found", "Browser was closed while waiting; call browser_goto again.")
                inst = await self._acquire(slot, owner, bound, seen_epoch)
                self._cancel_idle(slot)
                try:
                    if not allow_dialog and (state := inst.driver.peek_state()) is not None and state.dialog:
                        raise BrowserError("dialog_open", "A JavaScript dialog is open; call browser_dialog first.")
                    try:
                        return await self._await_bounded(fn(inst.driver), self.config.op_timeout, inst, slot)
                    except _DeadlineExceeded as exc:
                        logger.warning("Browser operation for %s exceeded %gs; closing it", key, self.config.op_timeout)
                        self._begin_close(slot, inst)
                        raise BrowserError(
                            "timeout",
                            f"Browser operation exceeded {self.config.op_timeout:g}s; the browser was closed.",
                        ) from exc
                finally:
                    self._settle(slot, inst)
        finally:
            slot.admitted -= 1
            self._maybe_drop_slot(key, slot)

    async def close(self, key: OwnerKey) -> bool:
        """Close every instance *key* still holds; raises ``BrowserError('unavailable')`` if kill fails."""
        self._bind_loop()
        slot = self._slots.get(key)
        targets = {inst for inst in self._quota if inst.owner.key == key}
        if slot is not None:
            if targets or slot.current is not None or slot.admitted > 0:
                slot.close_epoch += 1
            if slot.current is not None:
                targets.add(slot.current)
        tasks = {task for inst in targets if (task := self._begin_close(slot, inst)) is not None}
        if tasks:
            results = await asyncio.gather(*(asyncio.shield(task) for task in tasks), return_exceptions=True)
            for result in results:
                if isinstance(result, BaseException):
                    raise result
        return bool(tasks)

    def terminate_all_sync(self) -> None:
        """Synchronously kill every instance; keep ownership/quota for any driver that refuses to exit."""
        instances = set(self._quota) | {slot.current for slot in self._slots.values() if slot.current is not None}
        for slot in self._slots.values():
            self._cancel_idle(slot)
        survivors: set[_Instance] = set()
        for inst in instances:
            self._cancel_exit_check(inst)
            for pending in list(inst.pending_tasks):
                with contextlib.suppress(RuntimeError):
                    pending.cancel()
            inst.pending_tasks.clear()
            inst.close_task = None
            if self._terminate(inst):
                inst.state = "CLOSED"
            else:
                inst.state = "CLOSING"
                survivors.add(inst)
        self._quota = survivors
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
    def _terminate(inst: _Instance) -> bool:
        """Hard-kill one driver; returns True only when kill succeeded and the driver reports closed."""
        try:
            inst.driver.terminate_sync()
        except Exception:
            logger.exception("terminate_sync failed for browser %s; its process may be orphaned", inst.owner.key)
            return False
        if BrowserRegistry._usable(inst, require_ready=False):
            logger.error("terminate_sync returned for browser %s but driver still reports open", inst.owner.key)
            return False
        return True

    @staticmethod
    def _usable(inst: _Instance, *, require_ready: bool = True) -> bool:
        """Only teardown may probe the underlying process independently of admission state."""
        return (not require_ready or inst.state == "READY") and inst.driver.is_open

    async def _await_bounded[T](
        self, coro: Awaitable[T], seconds: float, inst: _Instance, slot: _Slot | None = None
    ) -> T:
        """Await *coro* up to *seconds* without hanging or allowing post-cancel operation overlap."""
        limit = _limit(seconds)
        task = asyncio.ensure_future(coro)
        inst.pending_tasks.add(task)
        task.add_done_callback(_consume_task_exception)
        task.add_done_callback(inst.pending_tasks.discard)
        try:
            done, _ = await asyncio.wait({task}, timeout=limit)
            if task in done:
                if task.cancelled():
                    raise BrowserError("unavailable", "Browser closed while the call was in flight.")
                return task.result()
            task.cancel()
            await asyncio.wait({task}, timeout=_DEADLINE_CANCEL_GRACE_SECONDS)
            raise _DeadlineExceeded
        except asyncio.CancelledError:
            current = asyncio.current_task()
            if current is not None and current.cancelling() == 0 and task.cancelled():
                raise BrowserError("unavailable", "Browser closed while the call was in flight.") from None
            task.cancel()
            if not task.done():
                with contextlib.suppress(BaseException):
                    await asyncio.wait({task}, timeout=_CALLER_CANCEL_GRACE_SECONDS)
            if not task.done() and slot is not None:
                logger.warning(
                    "Browser operation for %s ignored cancel grace (%gs); moving instance to CLOSING",
                    inst.owner.key,
                    _CALLER_CANCEL_GRACE_SECONDS,
                )
                self._begin_close(slot, inst)
            raise

    async def _drain_owner_closing(self, key: OwnerKey) -> None:
        """Wait for any in-flight CLOSING instances of *key* so one owner never holds two browsers at once."""
        closing = [inst for inst in self._quota if inst.owner.key == key and inst.state == "CLOSING"]
        for inst in closing:
            task = self._begin_close(None, inst)
            if task is not None:
                await asyncio.shield(task)

    async def _acquire(self, slot: _Slot, owner: Owner, bound: _Instance | None, seen_epoch: int) -> _Instance:
        inst = slot.current
        if inst is not None and not self._usable(inst):
            self._begin_close(slot, inst)
            inst = None
        if bound is not None:
            if inst is not bound:
                raise BrowserError("not_found", "Browser was closed or restarted; call browser_goto first.")
            return inst
        if inst is not None:
            return inst
        await self._drain_owner_closing(owner.key)
        if slot.close_epoch != seen_epoch:
            raise BrowserError("not_found", "Browser was closed while waiting; call browser_goto again.")
        return await self._start(slot, owner, seen_epoch)

    async def _start(self, slot: _Slot, owner: Owner, seen_epoch: int) -> _Instance:
        await self._ensure_capacity(owner)
        if slot.close_epoch != seen_epoch:
            raise BrowserError("not_found", "Browser was closed while waiting; call browser_goto again.")
        inst = _Instance(owner, self._factory(owner, self.config))
        self._quota.add(inst)
        slot.current = inst
        try:
            await self._await_bounded(
                inst.driver.start(on_disconnect=functools.partial(self._on_disconnect, inst)),
                self.config.start_timeout,
                inst,
            )
        except _DeadlineExceeded as exc:
            logger.warning("Browser for %s did not start within %gs", owner.key, self.config.start_timeout)
            self._begin_close(slot, inst)
            raise BrowserError("timeout", f"Browser did not start within {self.config.start_timeout:g}s.") from exc
        except BaseException:
            self._begin_close(slot, inst)
            raise
        if inst.state != "STARTING" or slot.current is not inst:
            self._begin_close(slot, inst)
            raise BrowserError("not_found", "Browser closed during startup; call browser_goto again.")
        inst.state = "READY"
        return inst

    def _capacity_pressure(self, owner: Owner) -> Literal["ok", "invocation", "total"]:
        limit = self.config.max_instances
        if owner.scope == "invocation" and limit > 1:
            held = sum(1 for inst in self._quota if inst.owner.scope == "invocation")
            if held >= limit - 1:
                return "invocation"
        if len(self._quota) >= limit:
            return "total"
        return "ok"

    def _pick_idle_victim(self, owner: Owner, *, invocation_only: bool) -> tuple[_Slot, _Instance] | None:
        candidates: list[tuple[int, float, _Slot, _Instance]] = []
        for inst in self._quota:
            if inst.owner.key == owner.key or inst.state != "READY":
                continue
            if invocation_only and inst.owner.scope != "invocation":
                continue
            slot = self._slots.get(inst.owner.key)
            if slot is None or slot.current is not inst or slot.admitted > 0 or slot.lock.locked():
                continue
            # Evict idle invocation-scoped browsers before idle user sessions, oldest last_used first.
            scope_rank = 0 if inst.owner.scope == "invocation" else 1
            candidates.append((scope_rank, inst.last_used, slot, inst))
        if not candidates:
            return None
        _, _, victim_slot, victim = min(candidates, key=lambda item: (item[0], item[1]))
        return victim_slot, victim

    async def _ensure_capacity(self, owner: Owner) -> None:
        limit = self.config.max_instances
        while (pressure := self._capacity_pressure(owner)) != "ok":
            picked = self._pick_idle_victim(owner, invocation_only=(pressure == "invocation"))
            if picked is None:
                if pressure == "invocation":
                    raise BrowserError(
                        "unavailable",
                        f"Sub-agents and workflow nodes may hold {limit - 1} of {limit} browsers; "
                        "one stays reserved for the main chat.",
                    )
                raise BrowserError(
                    "unavailable",
                    f"All {limit} browsers are currently active or closing; wait for one to finish or close an active browser.",
                )
            victim_slot, victim = picked
            logger.info(
                "Browser quota (%d) full for %s; reclaiming idle browser owned by %s",
                limit,
                owner.key,
                victim.owner.key,
            )
            task = self._begin_close(victim_slot, victim)
            if task is not None:
                with contextlib.suppress(BrowserError):
                    await asyncio.shield(task)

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
            self._cancel_exit_check(inst)
            inst.close_task = loop.create_task(self._run_close(inst))
            inst.close_task.add_done_callback(_consume_task_exception)
        return inst.close_task

    @staticmethod
    def _cancel_exit_check(inst: _Instance) -> None:
        if inst.exit_check is not None:
            inst.exit_check.cancel()
            inst.exit_check = None

    def _check_late_exit(self, inst: _Instance, deadline: float) -> None:
        """Retry cleanup on observed late exit. A timer alone can never return quota."""
        inst.exit_check = None
        if inst not in self._quota or inst.state != "CLOSING" or inst.close_task is not None:
            return
        loop = asyncio.get_running_loop()
        if not self._usable(inst, require_ready=False):
            self._begin_close(None, inst)
        elif loop.time() < deadline:
            inst.exit_check = loop.call_later(0.5, self._check_late_exit, inst, deadline)

    async def _run_close(self, inst: _Instance) -> None:
        reason: str | None = None
        try:
            await self._await_bounded(inst.driver.close(), self.config.close_timeout, inst)
            if self._usable(inst, require_ready=False):
                reason = "close() returned with driver still open"
        except _DeadlineExceeded:
            reason = f"timed out after {self.config.close_timeout:g}s"
        except Exception as exc:  # noqa: BLE001 — any graceful-close error escalates to terminate_sync
            reason = repr(exc)
        except BaseException as exc:
            logger.warning("Graceful close of browser %s interrupted (%r); killing it", inst.owner.key, exc)
            try:
                terminated = await asyncio.to_thread(self._terminate, inst)
            except asyncio.CancelledError:
                inst.close_task = None
                raise
            if terminated:
                self._finish(inst)
            else:
                inst.close_task = None
            raise

        if reason is None:
            self._finish(inst)
            return

        logger.warning("Graceful close of browser %s failed (%s); killing it", inst.owner.key, reason)
        if await asyncio.to_thread(self._terminate, inst):
            self._finish(inst)
            return

        # Keep inst in CLOSING and in _quota until exit is confirmed; allow retry via browser_close or atexit.
        inst.close_task = None
        if not inst.exit_check_started:
            inst.exit_check_started = True
            loop = asyncio.get_running_loop()
            inst.exit_check = loop.call_later(0.5, self._check_late_exit, inst, loop.time() + 10.0)
        raise BrowserError(
            "unavailable",
            f"Browser for {inst.owner.key} could not be terminated; slot remains reserved until exit is confirmed.",
        )

    def _finish(self, inst: _Instance) -> None:
        self._cancel_exit_check(inst)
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
