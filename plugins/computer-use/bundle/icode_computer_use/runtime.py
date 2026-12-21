# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Single-desktop helper registry: 4-state lifecycle, deadlines, idle reclaim, and cross-process desktop lease.

Invariants (pinned by contract tests):
- Desktop is a physical singleton: at most one active helper holds the desktop at a time. Another
  in-process owner may reclaim an idle helper (``admitted == 0``), while an active or closing helper
  fails fast with ``lease_busy``.
- DesktopLease excludes other processes until confirmed exit and worker-side cleanup.
- The reader publishes disconnects. A disconnected process can still own the desktop.
- Every non-terminal state is bounded independently of driver cooperation with ``CancelledError``:
  ``start_timeout``, ``op_timeout``, ``close_timeout`` → ``terminate_sync()``. Quota & lease are
  released ONLY once exit is confirmed.
- One event loop per registry; ``atexit`` kills any surviving helper and releases our lease.
"""

from __future__ import annotations

import asyncio
import atexit
import contextlib
import functools
import logging
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Literal

from . import protocol as p
from .lease import DesktopLease, default_private_lease_dir
from .policy import ComputerConfig, Owner, OwnerKey

logger = logging.getLogger(__name__)

DriverFactory = Callable[[Owner, ComputerConfig], p.ComputerDriver]
_State = Literal["STARTING", "READY", "CLOSING", "CLOSED"]
_DEADLINE_CANCEL_GRACE_SECONDS = 0.05
_CALLER_CANCEL_GRACE_SECONDS = 1.0
_RELEASE_INPUTS_TIMEOUT_SECONDS = 1.5


def _consume_task_exception(task: asyncio.Future[Any]) -> None:
    if not task.cancelled():
        task.exception()


class _DeadlineExceeded(Exception):
    """Internal signal that a driver coroutine did not settle within its registry deadline."""


def _default_driver_factory(owner: Owner, config: ComputerConfig) -> p.ComputerDriver:
    from .helper import create_helper_driver

    return create_helper_driver(owner, config)


def _limit(seconds: float) -> float | None:
    return seconds if seconds > 0 else None


def _attach_cleanup_failure(result: Any, note: str) -> Any:
    if isinstance(result, (p.ActionOutcome, p.ObserveOutcome, p.AppListOutcome)):
        return replace(result, state=p.DesktopState(), cleanup_warning=f"{result.cleanup_warning} {note}".strip())
    if isinstance(result, p.ClipboardOutcome):
        return replace(result, cleanup_warning=f"{result.cleanup_warning} {note}".strip())
    if isinstance(result, tuple) and result:
        return (_attach_cleanup_failure(result[0], note), *result[1:])
    return result


def _running_loop() -> asyncio.AbstractEventLoop | None:
    try:
        return asyncio.get_running_loop()
    except RuntimeError:
        return None


@dataclass(eq=False)
class _Instance:
    owner: Owner
    driver: p.ComputerDriver
    state: _State = "STARTING"
    ever_ready: bool = False
    poisoned: bool = False
    last_used: float = field(default_factory=time.monotonic)
    close_task: asyncio.Task[None] | None = None
    reap_task: asyncio.Task[None] | None = None
    pending_tasks: set[asyncio.Task[Any]] = field(default_factory=set)


@dataclass
class _Slot:
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    admitted: int = 0
    close_epoch: int = 0
    invocation_id: str | None = None
    first_call: float = 0.0
    current: _Instance | None = None
    idle_task: asyncio.Task[None] | None = None


class ComputerRegistry:
    def __init__(self, factory: DriverFactory = _default_driver_factory, config: ComputerConfig | None = None) -> None:
        self._factory = factory
        self.config = config if config is not None else ComputerConfig.from_env()
        self._slots: dict[OwnerKey, _Slot] = {}
        # A takeover ends input for the host invocation, even across helper restarts.
        self._takeovers: dict[OwnerKey, str | None] = {}
        self._quota: set[_Instance] = set()
        self._loop: asyncio.AbstractEventLoop | None = None
        self._lease: DesktopLease | None = None

    def configure(self, *, factory: DriverFactory | None = None, config: ComputerConfig | None = None) -> None:
        if factory is not None:
            self._factory = factory
        if config is not None:
            self.config = config
            if not self._quota and self._lease is not None and not self._lease.held:
                self._lease = None

    def _require_control(self, key: OwnerKey, invocation_id: str | None) -> None:
        if key not in self._takeovers:
            return
        if not invocation_id or invocation_id == self._takeovers[key]:
            raise p.ComputerError("human_takeover", "User took control. Stop sending input for this invocation.")
        del self._takeovers[key]

    def yield_input(self, key: OwnerKey, invocation_id: str | None) -> None:
        self._takeovers[key] = invocation_id

    def _lease_obj(self) -> DesktopLease:
        if self._lease is None:
            base = Path(self.config.lease_dir) if self.config.lease_dir else default_private_lease_dir()
            self._lease = DesktopLease(base)
        return self._lease

    def invocation_start(self, key: OwnerKey, invocation_id: str | None, started: float) -> float:
        """Use the active slot only. No timers or state retained after the helper closes."""
        slot = self._slots[key]
        if not invocation_id or slot.invocation_id != invocation_id:
            slot.invocation_id = invocation_id
            slot.first_call = started
        return slot.first_call

    def peek_state(self, key: OwnerKey) -> p.DesktopState | None:
        slot = self._slots.get(key)
        inst = slot.current if slot is not None else None
        return inst.driver.peek_state() if inst is not None and self._usable(inst) else None

    async def run[T](
        self,
        owner: Owner,
        fn: Callable[[p.ComputerDriver], Awaitable[T]],
        *,
        lazy_start: bool = True,
        release_inputs_after: bool = False,
        requires_control: bool = False,
        invocation_id: str | None = None,
    ) -> T:
        """Run *fn* on *owner*'s desktop helper under its slot lock."""
        key = owner.key
        self._bind_loop()
        slot = self._slots.setdefault(key, _Slot()) if lazy_start else self._slots.get(key)
        bound = None if lazy_start or slot is None else slot.current
        if slot is None or (not lazy_start and (bound is None or bound.state not in {"STARTING", "READY"})):
            raise p.ComputerError("not_found", "No desktop automation helper is running.")
        seen_epoch = slot.close_epoch
        slot.admitted += 1
        try:
            async with slot.lock:
                # A queued call must see any takeover before it can (re)start a helper.
                if requires_control:
                    self._require_control(key, invocation_id)
                if lazy_start and slot.close_epoch != seen_epoch:
                    raise p.ComputerError("not_found", "Desktop helper was closed while waiting; retry the call.")
                inst = await self._acquire(slot, owner, bound, seen_epoch)
                self._cancel_idle(slot)
                try:
                    try:
                        result = await self._await_bounded(fn(inst.driver), self.config.op_timeout, inst, slot)
                    except p.ComputerError as exc:
                        if exc.code == "human_takeover":
                            self.yield_input(key, invocation_id)
                        if cleanup_note := await self._post_run_check(inst, slot, release_inputs_after):
                            msg = f"{exc.message} {cleanup_note}".strip()
                            raise p.ComputerError(exc.code, msg, cleanup_warning=cleanup_note) from exc
                        raise
                    except _DeadlineExceeded as exc:
                        logger.warning("Desktop op for %s exceeded %gs; closing helper", key, self.config.op_timeout)
                        close_task = self._begin_close(slot, inst, poison=True)
                        settled_closed = False
                        if close_task is not None:
                            settle_limit = min(_limit(self.config.close_timeout) or 3.0, 3.0)
                            with contextlib.suppress(Exception):  # Never swallow caller CancelledError.
                                await asyncio.wait_for(asyncio.shield(close_task), timeout=settle_limit)
                            settled_closed = inst.state == "CLOSED" and not inst.driver.is_open
                        status_note = (
                            "helper was closed and desktop lease released."
                            if settled_closed
                            else "helper shutdown is still settling; desktop remains reserved until exit is confirmed."
                        )
                        raise p.ComputerError(
                            "timeout", f"Desktop operation exceeded {self.config.op_timeout:g}s; {status_note}"
                        ) from exc
                    if cleanup_note := await self._post_run_check(inst, slot, release_inputs_after):
                        result = _attach_cleanup_failure(result, cleanup_note)
                    return result
                except asyncio.CancelledError:
                    # Cancelled in-flight RPC may still run on wire; poison and close so it is never reused.
                    logger.warning("Desktop operation for %s cancelled in flight; poisoning and closing helper", key)
                    self._begin_close(slot, inst, poison=True)
                    raise
                except p.ComputerError:
                    raise
                except Exception:
                    self._begin_close(slot, inst, poison=True)
                    raise
        finally:
            slot.admitted -= 1
            self._maybe_drop_slot(key, slot)

    async def _post_run_check(self, inst: _Instance, slot: _Slot, release_inputs_after: bool) -> str:
        disconnected = (
            "Helper disconnected before held-input release could be confirmed; re-observe without replaying."
            if release_inputs_after
            else "Native CUA helper disconnected; re-observe before acting."
        )
        if release_inputs_after and self._usable(inst):
            try:
                await asyncio.wait_for(inst.driver.release_held_inputs(), timeout=_RELEASE_INPUTS_TIMEOUT_SECONDS)
                disconnected = "Helper disconnected after held-input release; re-observe without replaying."
            except Exception:
                logger.warning("release_held_inputs failed for %s", inst.owner.key, exc_info=True)
                self._begin_close(slot, inst, poison=True)
                return "Failed to confirm held-input release; helper is being restarted. Re-observe without replaying."
        # Drain already queued transport notifications before committing the returned view.
        await asyncio.sleep(0)
        return "" if self._settle(slot, inst) else disconnected

    async def close(self, key: OwnerKey, *, drop_takeover: bool = False) -> bool:
        """Close every helper instance *key* holds; raises ``ComputerError('unavailable')`` if kill fails."""
        self._bind_loop()
        if drop_takeover and len(key) >= 2 and key[1] != "session":
            self._takeovers.pop(key, None)
        slot = self._slots.get(key)
        targets = {inst for inst in self._quota if inst.owner.key == key}
        if slot is not None:
            if targets or slot.current is not None or slot.admitted > 0:
                slot.close_epoch += 1
            if slot.current is not None:
                targets.add(slot.current)
        tasks = {
            task
            for inst in targets
            if (task := self._begin_close(slot, inst, poison=bool(inst.pending_tasks))) is not None
        }
        if tasks:
            results = await asyncio.gather(*(asyncio.shield(task) for task in tasks), return_exceptions=True)
            for result in results:
                if isinstance(result, BaseException):
                    raise result
        return bool(tasks)

    def terminate_all_sync(self) -> None:
        self._takeovers.clear()
        instances = set(self._quota) | {slot.current for slot in self._slots.values() if slot.current is not None}
        for slot in self._slots.values():
            self._cancel_idle(slot)
        survivors: set[_Instance] = set()
        for inst in instances:
            for task in (*inst.pending_tasks, inst.reap_task):
                if task is not None and not task.done():
                    with contextlib.suppress(RuntimeError):
                        task.cancel()
            inst.pending_tasks.clear()
            inst.reap_task = inst.close_task = None
            if self._terminate(inst):
                inst.state = "CLOSED"
            else:
                inst.state = "CLOSING"
                survivors.add(inst)
                self._arm_exit_watcher(inst)
        self._quota = survivors
        self._slots = {}
        self._loop = None
        if not self._quota and self._lease is not None:
            self._lease.release()

    def _bind_loop(self) -> None:
        loop = asyncio.get_running_loop()
        if self._loop is loop:
            return
        if self._loop is not None and (self._slots or self._quota):
            if not self._loop.is_closed():
                raise RuntimeError("The computer registry belongs to another running event loop.")
            logger.warning("Event loop of computer registry closed with helper running; killing it")
            self.terminate_all_sync()
        self._loop = loop

    @staticmethod
    def _terminate(inst: _Instance) -> bool:
        try:
            inst.driver.terminate_sync()
        except Exception:
            logger.exception("terminate_sync failed for CUA helper %s", inst.owner.key)
            return False
        if inst.driver.is_open:
            logger.error("terminate_sync returned for CUA helper %s but driver still reports open", inst.owner.key)
            return False
        return True

    @staticmethod
    def _usable(inst: _Instance) -> bool:
        return inst.state == "READY" and inst.driver.is_open and inst.driver.is_connected

    async def _await_bounded[T](
        self, coro: Awaitable[T], seconds: float, inst: _Instance, slot: _Slot | None = None
    ) -> T:
        limit = _limit(seconds)
        task = asyncio.ensure_future(coro)
        inst.pending_tasks.add(task)
        task.add_done_callback(_consume_task_exception)
        task.add_done_callback(inst.pending_tasks.discard)
        try:
            done, _ = await asyncio.wait({task}, timeout=limit)
            if task in done:
                if task.cancelled():
                    raise p.ComputerError("unavailable", "Desktop helper closed while the call was in flight.")
                return task.result()
            task.cancel()
            await asyncio.wait({task}, timeout=_DEADLINE_CANCEL_GRACE_SECONDS)
            raise _DeadlineExceeded
        except asyncio.CancelledError:
            current = asyncio.current_task()
            if current is not None and current.cancelling() == 0 and task.cancelled():
                raise p.ComputerError("unavailable", "Desktop helper closed while the call was in flight.") from None
            task.cancel()
            if not task.done():
                with contextlib.suppress(BaseException):
                    await asyncio.wait({task}, timeout=_CALLER_CANCEL_GRACE_SECONDS)
            if not task.done() and slot is not None:
                logger.warning(
                    "Desktop operation for %s ignored cancel grace (%gs); moving helper to CLOSING",
                    inst.owner.key,
                    _CALLER_CANCEL_GRACE_SECONDS,
                )
                self._begin_close(slot, inst)
            raise

    async def _drain_owner_closing(self, key: OwnerKey) -> None:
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
                raise p.ComputerError("not_found", "Desktop helper was closed or restarted.")
            return inst
        if inst is not None:
            return inst
        await self._drain_owner_closing(owner.key)
        if slot.close_epoch != seen_epoch:
            raise p.ComputerError("not_found", "Desktop helper was closed while waiting.")
        return await self._start(slot, owner, seen_epoch)

    async def _ensure_singleton_desktop(self, owner: Owner) -> None:
        """Reclaim an idle helper from another owner, or fail fast with ``lease_busy`` if active."""
        while self._quota:
            other = next((inst for inst in self._quota if inst.owner.key != owner.key), None)
            if other is None:
                break
            other_slot = self._slots.get(other.owner.key)
            is_idle = (
                other.state == "READY"
                and other_slot is not None
                and other_slot.current is other
                and other_slot.admitted == 0
                and not other_slot.lock.locked()
            )
            if not is_idle:
                raise p.ComputerError(
                    "lease_busy",
                    "The physical desktop is currently in use by another active invocation; wait for it to finish.",
                )
            logger.info("Reclaiming idle desktop helper from %s for %s", other.owner.key, owner.key)
            task = self._begin_close(other_slot, other)
            if task is not None:
                with contextlib.suppress(p.ComputerError):
                    await asyncio.shield(task)
            if other in self._quota:
                raise p.ComputerError(
                    "lease_busy",
                    "Previous desktop helper could not be terminated; desktop remains reserved.",
                )

    async def _start(self, slot: _Slot, owner: Owner, seen_epoch: int) -> _Instance:
        await self._ensure_singleton_desktop(owner)
        if slot.close_epoch != seen_epoch:
            raise p.ComputerError("not_found", "Desktop helper was closed while waiting.")
        lease = self._lease_obj()
        lease.acquire(str(owner.key))
        try:
            config = replace(self.config, helper_path=owner.helper_path) if owner.helper_path else self.config
            driver = self._factory(owner, config)
        except BaseException:
            if not self._quota:
                lease.release()
            raise
        inst = _Instance(owner, driver)
        self._quota.add(inst)
        slot.current = inst
        try:
            await self._await_bounded(
                inst.driver.start(on_disconnect=functools.partial(self._on_disconnect, inst)),
                self.config.start_timeout,
                inst,
            )
        except _DeadlineExceeded as exc:
            logger.warning("Desktop helper for %s did not start within %gs", owner.key, self.config.start_timeout)
            self._begin_close(slot, inst)
            raise p.ComputerError(
                "timeout", f"Desktop helper did not start within {self.config.start_timeout:g}s."
            ) from exc
        except BaseException:
            self._begin_close(slot, inst)
            raise
        if inst.state != "STARTING" or slot.current is not inst or not inst.driver.is_connected:
            self._begin_close(slot, inst)
            raise p.ComputerError("not_found", "Desktop helper closed during startup.")
        inst.state = "READY"
        inst.ever_ready = True
        return inst

    def _settle(self, slot: _Slot, inst: _Instance) -> bool:
        """Commit helper reuse and publication of its interaction IDs together."""
        inst.last_used = time.monotonic()
        if slot.current is not inst or inst.state != "READY":
            return False
        if not self._usable(inst):
            self._begin_close(slot, inst, poison=True)
            return False
        self._arm_idle(slot, inst)
        return True

    def _on_disconnect(self, inst: _Instance) -> None:
        if inst.state == "CLOSED":
            return
        if self._loop is None or self._loop is not _running_loop():
            logger.error("CUA driver for %s reported disconnect off the registry event loop", inst.owner.key)
            raise RuntimeError("on_disconnect must be called on the computer registry's event loop thread.")
        self._begin_close(self._slots.get(inst.owner.key), inst)

    def _begin_close(self, slot: _Slot | None, inst: _Instance, *, poison: bool = False) -> asyncio.Task[None] | None:
        if inst.state == "CLOSED":
            return None
        loop = asyncio.get_running_loop()
        if poison:
            inst.poisoned = True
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
        reason: str | None = None
        cleanup_error: p.ComputerError | None = None
        try:
            await self._await_bounded(inst.driver.close(), self.config.close_timeout, inst)
            if inst.driver.is_open:
                reason = "close() returned with driver still open"
        except p.ComputerError as exc:
            if not inst.driver.is_open:
                cleanup_error = exc  # Process is dead: release lease while propagating cleanup failure.
            else:
                reason = repr(exc)
        except _DeadlineExceeded:
            reason = f"timed out after {self.config.close_timeout:g}s"
        except Exception as exc:  # noqa: BLE001
            reason = repr(exc)
        except BaseException as exc:
            logger.warning("Graceful close of CUA helper %s interrupted (%r); killing it", inst.owner.key, exc)
            try:
                if await asyncio.to_thread(self._terminate, inst):
                    await self._finish(inst)
            finally:
                if inst.state != "CLOSED":
                    inst.close_task = None
                    self._arm_exit_watcher(inst)
            raise

        if reason is None:
            await self._finish(inst)
            if cleanup_error is not None:
                raise cleanup_error
            return

        logger.warning("Graceful close of CUA helper %s failed (%s); killing it", inst.owner.key, reason)
        if await asyncio.to_thread(self._terminate, inst):
            await self._finish(inst)
            return

        inst.close_task = None
        self._arm_exit_watcher(inst)
        raise p.ComputerError(
            "unavailable",
            f"Desktop helper for {inst.owner.key} could not be terminated; lease remains reserved until exit is confirmed.",
        )

    def _arm_exit_watcher(self, inst: _Instance) -> None:
        """Background reaper so a CLOSING instance that later exits (or finishes late-spawn reap) releases the lease."""
        if inst.state == "CLOSED" or (inst.reap_task is not None and not inst.reap_task.done()):
            return
        loop = _running_loop()
        if loop is None or loop.is_closed():
            return

        async def _watch() -> None:
            try:
                while inst.state == "CLOSING":
                    if not inst.driver.is_open:
                        await self._finish(inst)
                        return
                    await asyncio.sleep(0.05)
            except asyncio.CancelledError:
                return
            finally:
                if inst.reap_task is asyncio.current_task():
                    inst.reap_task = None

        inst.reap_task = loop.create_task(_watch())
        inst.reap_task.add_done_callback(_consume_task_exception)

    async def _finish(self, inst: _Instance) -> None:
        # Exit may race close()/terminate_sync() after their last alive check.
        try:
            await asyncio.to_thread(inst.driver.finalize_exit)
        except asyncio.CancelledError:
            self._arm_exit_watcher(inst)
            raise
        except Exception:
            logger.exception("Could not finalize an exited desktop helper")
        inst.state = "CLOSED"
        inst.close_task = None
        reap, inst.reap_task = inst.reap_task, None
        if reap is not None and not reap.done() and reap is not asyncio.current_task():
            with contextlib.suppress(RuntimeError):
                reap.cancel()
        self._quota.discard(inst)
        if not self._quota and self._lease is not None:
            self._lease.release()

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


registry = ComputerRegistry()
atexit.register(registry.terminate_all_sync)
