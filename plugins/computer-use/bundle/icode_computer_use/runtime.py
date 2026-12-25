# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Single-desktop helper registry: 4-state lifecycle, deadlines, idle reclaim, and cross-process desktop lease.

Physical desktop is a singleton: idle helpers can be reclaimed while active/closing helpers fail fast
with ``lease_busy``. Non-terminal states are deadline-bounded independently of ``CancelledError``;
quota and ``DesktopLease`` release only after confirmed exit and worker cleanup. Scope: one live
event loop per host process (cross-loop switch only after prior loop close; closed-executor cleanup is best-effort).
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
from . import shutdown as sd
from .lease import DesktopLease, default_private_lease_dir
from .policy import ComputerConfig, Owner, OwnerKey
from .shutdown import CloseOutcome, TakeoverGate

logger = logging.getLogger(__name__)

DriverFactory = Callable[[Owner, ComputerConfig], p.ComputerDriver]
_State = Literal["STARTING", "READY", "CLOSING", "CLOSED"]
_DEADLINE_CANCEL_GRACE_SECONDS = 0.05
_CALLER_CANCEL_GRACE_SECONDS = 1.0
_RELEASE_INPUTS_TIMEOUT_SECONDS = 1.5


class _DeadlineExceeded(Exception):
    """Internal signal that a driver coroutine did not settle within its registry deadline."""


def _default_driver_factory(owner: Owner, config: ComputerConfig) -> p.ComputerDriver:
    from .helper import create_helper_driver

    return create_helper_driver(owner, config)


def _limit(seconds: float) -> float | None:
    return seconds if seconds > 0 else None


@dataclass(eq=False)
class _Instance:
    owner: Owner
    driver: p.ComputerDriver
    state: _State = "STARTING"
    ever_ready: bool = False
    poisoned: bool = False
    failure_reported: bool = False
    last_used: float = field(default_factory=time.monotonic)
    close_task: asyncio.Task[CloseOutcome] | None = None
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
        self._takeover_gate = TakeoverGate()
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
        sd.record_takeover(self._takeovers, key, invocation_id)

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
                        out = None
                        if (close_task := self._begin_close(slot, inst, poison=True)) is not None:
                            limit = min(_limit(self.config.close_timeout) or 3.0, 3.0)
                            with contextlib.suppress(Exception):  # Never swallow caller CancelledError.
                                out = await asyncio.wait_for(asyncio.shield(close_task), timeout=limit)
                        if out is None:
                            out = CloseOutcome.snapshot(inst.driver, finished=inst.state == "CLOSED")
                        self._takeover_gate.acknowledge(inst, out)
                        raise out.operation_timeout(self.config.op_timeout) from exc
                    if cleanup_note := await self._post_run_check(inst, slot, release_inputs_after):
                        result = sd.attach_cleanup_failure(result, cleanup_note)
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
                inst.failure_reported = True
                self._begin_close(slot, inst, poison=True)
                return "Failed to confirm held-input release; helper is being restarted. Re-observe without replaying."
        # Drain already queued transport notifications before committing the returned view.
        await asyncio.sleep(0)
        if self._settle(slot, inst):
            return ""
        inst.failure_reported = True
        return disconnected

    async def close(self, key: OwnerKey, *, caller_visible: bool = True) -> bool:
        """Close *key*'s helpers; only caller-visible closes acknowledge ``TakeoverGate``."""
        self._bind_loop()
        slot = self._slots.get(key)
        targets = {inst for inst in self._quota if inst.owner.key == key}
        if slot is not None:
            if targets or slot.current is not None or slot.admitted > 0:
                slot.close_epoch += 1
            if slot.current is not None:
                targets.add(slot.current)
        pairs = [
            (inst, task)
            for inst in targets
            if (task := self._begin_close(slot, inst, poison=bool(inst.pending_tasks))) is not None
        ]
        if pairs:
            outcomes = await asyncio.gather(*(asyncio.shield(task) for _, task in pairs))
            err = (
                self._takeover_gate.acknowledge_many([i for i, _ in pairs], outcomes)
                if caller_visible
                else sd.first_cleanup_error(outcomes)
            )
            if err is not None:
                raise err
        return bool(pairs)

    def terminate_all_sync(self) -> None:
        self._takeovers.clear()
        self._takeover_gate.clear()
        instances = set(self._quota) | {slot.current for slot in self._slots.values() if slot.current is not None}
        for slot in self._slots.values():
            self._cancel_idle(slot)
        loop_closed = self._loop is None or self._loop.is_closed()
        survivors: set[_Instance] = set()
        for inst in instances:
            sd.cancel_tasks(*inst.pending_tasks, inst.reap_task, inst.close_task, loop_closed=loop_closed)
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
        return sd.terminate_driver(inst.driver, inst.owner.key, logger)

    @staticmethod
    def _usable(inst: _Instance) -> bool:
        return inst.state == "READY" and inst.driver.is_open and inst.driver.is_connected

    async def _await_bounded[T](
        self, coro: Awaitable[T], seconds: float, inst: _Instance, slot: _Slot | None = None
    ) -> T:
        limit = _limit(seconds)
        task = asyncio.ensure_future(coro)
        inst.pending_tasks.add(task)
        task.add_done_callback(sd.consume_task_exception)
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
                with contextlib.suppress(asyncio.CancelledError, Exception):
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
        for inst in [inst for inst in self._quota if inst.owner.key == key and inst.state == "CLOSING"]:
            if (task := self._begin_close(None, inst)) is not None:
                out = await asyncio.shield(task)
                self._takeover_gate.acknowledge(inst, out)
                if out.cleanup_error is not None:
                    raise out.cleanup_error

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
            if (task := self._begin_close(other_slot, other)) is not None:
                out = await asyncio.shield(task)
            else:
                continue
            if other in self._quota:
                raise p.ComputerError(
                    "lease_busy",
                    "Previous desktop helper could not be terminated; desktop remains reserved.",
                )

            # A forced exit alone is harmless after a positive release acknowledgement.
            if out.blocks_takeover:
                self._takeover_gate.acknowledge(other, out)
                raise sd.takeover_blocked_error()

    async def _start(self, slot: _Slot, owner: Owner, seen_epoch: int) -> _Instance:
        await self._ensure_singleton_desktop(owner)
        if slot.close_epoch != seen_epoch:
            raise p.ComputerError("not_found", "Desktop helper was closed while waiting.")
        if (blocked := self._takeover_gate.consume()) is not None:
            raise blocked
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
            self._retire_or_close(slot, inst)
            raise p.ComputerError(
                "timeout", f"Desktop helper did not start within {self.config.start_timeout:g}s."
            ) from exc
        except GeneratorExit:
            raise
        except BaseException:
            self._retire_or_close(slot, inst)
            raise
        if inst.state != "STARTING" or slot.current is not inst or not inst.driver.is_connected:
            self._retire_or_close(slot, inst)
            raise p.ComputerError("not_found", "Desktop helper closed during startup.")
        inst.state = "READY"
        inst.ever_ready = True
        return inst

    def _retire_or_close(self, slot: _Slot, inst: _Instance) -> None:
        """Retire an already-closed unstarted instance synchronously so loop teardown never leaks a close task."""
        if not inst.ever_ready and not inst.driver.is_open:
            inst.state = "CLOSED"
            if slot.current is inst:
                self._cancel_idle(slot)
                slot.current = None
                self._maybe_drop_slot(inst.owner.key, slot)
            self._quota.discard(inst)
            if not self._quota and self._lease is not None:
                self._lease.release()
            with contextlib.suppress(Exception):
                inst.driver.finalize_exit()
            return
        self._begin_close(slot, inst)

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
        if self._loop is None or self._loop is not sd.running_loop():
            logger.error("CUA driver for %s reported disconnect off the registry event loop", inst.owner.key)
            raise RuntimeError("on_disconnect must be called on the computer registry's event loop thread.")
        self._begin_close(self._slots.get(inst.owner.key), inst)

    def _begin_close(
        self, slot: _Slot | None, inst: _Instance, *, poison: bool = False
    ) -> asyncio.Task[CloseOutcome] | None:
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
            inst.close_task.add_done_callback(sd.consume_task_exception)
        return inst.close_task

    async def _run_close(self, inst: _Instance) -> CloseOutcome:
        reason: str | None = None
        cleanup_error: p.ComputerError | None = None
        try:
            await self._await_bounded(inst.driver.close(), self.config.close_timeout, inst)
            if inst.driver.is_open:
                reason = "close() returned with driver still open"
        except p.ComputerError as exc:
            cleanup_error = exc
            if inst.driver.is_open:
                reason = repr(exc)
        except _DeadlineExceeded:
            reason = f"timed out after {self.config.close_timeout:g}s"
        except Exception as exc:  # noqa: BLE001
            reason = repr(exc)
        except GeneratorExit:
            # Never await or submit to ThreadPoolExecutor during coroutine GC destruction.
            raise
        except BaseException as exc:
            logger.warning("Graceful close of CUA helper %s interrupted (%r); killing it", inst.owner.key, exc)
            try:
                if await sd.run_sync(self._terminate, inst):
                    await self._finish(inst)
            finally:
                if inst.state != "CLOSED":
                    inst.close_task = None
                    self._arm_exit_watcher(inst)
            raise

        if reason is None:
            out = CloseOutcome.snapshot(inst.driver, finished=True, error=cleanup_error)
            await self._finish(inst, out)
            return out

        logger.warning("Graceful close of CUA helper %s failed (%s); killing it", inst.owner.key, reason)
        if await sd.run_sync(self._terminate, inst):
            forced = reason if inst.driver.peek_shutdown().forced else None
            out = CloseOutcome.snapshot(inst.driver, finished=True, error=cleanup_error, forced_reason=forced)
            await self._finish(inst, out)
            return out

        inst.close_task = None
        self._arm_exit_watcher(inst)
        msg = f"Desktop helper for {inst.owner.key} could not be terminated; lease remains reserved until exit is confirmed."
        out = CloseOutcome.snapshot(inst.driver, error=cleanup_error)
        if out.cleanup_error is not None:
            msg = f"{out.cleanup_error.message} {msg}"
        return replace(out, cleanup_error=p.ComputerError("unavailable", msg))

    def _arm_exit_watcher(self, inst: _Instance) -> None:
        """Background reaper so a CLOSING instance that later exits (or finishes late-spawn reap) releases the lease."""
        if inst.state == "CLOSED" or (inst.reap_task is not None and not inst.reap_task.done()):
            return
        loop = sd.running_loop()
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
        inst.reap_task.add_done_callback(sd.consume_task_exception)

    async def _finish(self, inst: _Instance, out: CloseOutcome | None = None) -> None:
        # Exit may race close()/terminate_sync() after their last alive check.
        try:
            await sd.run_sync(inst.driver.finalize_exit)
        except asyncio.CancelledError:
            self._arm_exit_watcher(inst)
            raise
        except Exception:
            logger.exception("Could not finalize an exited desktop helper")
        self._takeover_gate.record(inst, out or CloseOutcome.snapshot(inst.driver, finished=True))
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
