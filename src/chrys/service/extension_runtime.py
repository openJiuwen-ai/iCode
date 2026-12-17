# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Conversation-owned extension resources. A registration may serve many concurrent conversations."""

from __future__ import annotations

import asyncio
import inspect
import logging
from contextlib import AsyncExitStack
from contextvars import ContextVar
from dataclasses import dataclass, field, replace
from typing import TYPE_CHECKING, Any

from chrys.foundation.models.invocations import current_invocation_origin
from chrys.kernel.context_plan import Ledger
from chrys.service import extension_state
from chrys.service.extension_callbacks import extension_callback
from chrys.service.extension_events import ExtensionEvents

if TYPE_CHECKING:
    from collections.abc import Callable, Sequence

    from chrys.extensions import ObserverDeclaration, RuntimeDeclaration, ToolContext
    from chrys.foundation.events.types import Warning
    from chrys.foundation.models.invocations import InvocationOrigin
    from chrys.service.extension_model import ExtensionModels

logger = logging.getLogger(__name__)

current_extension_scope: ContextVar[ExtensionScope | None] = ContextVar("current_extension_scope", default=None)


@dataclass(frozen=True, slots=True, eq=False)
class BoundRuntime:
    """A build-local identity. Even equal extension IDs in nested builds must never share instances."""

    extension_id: str
    declaration: RuntimeDeclaration | None
    observers: tuple[ObserverDeclaration, ...]
    context: ToolContext
    required: bool
    tool_names: tuple[str, ...]
    authorization: str = ""

    @property
    def state_key(self) -> str:
        """The public binding survives reauthorization, but the old instance state does not."""
        return f"{self.extension_id}#{self.authorization}" if self.authorization else self.extension_id

    def instance(self) -> Any:
        scope = current_extension_scope.get()
        if scope is None or self not in scope.instances:
            raise RuntimeError(f"Extension {self.extension_id} has no active runtime")
        return scope.instances[self]

    async def open(self, origin: InvocationOrigin, snapshot: bytes | None) -> Any:
        if self.declaration is None:
            return None
        context = replace(
            self.context, invocation_type=origin.kind, invocation_id=origin.invocation_id, snapshot=snapshot
        )
        async with asyncio.timeout(self.declaration.timeout):
            with extension_callback():
                instance = await self.declaration.func(context)
        if not inspect.iscoroutinefunction(getattr(instance, "aclose", None)):
            raise TypeError("a runtime must provide async aclose()")
        return instance

    async def close(self, instance: Any, blocked: set[str]) -> None:
        if self.declaration is None:
            return
        try:
            async with asyncio.timeout(self.declaration.timeout):
                with extension_callback():
                    await instance.aclose()
        except asyncio.CancelledError:
            blocked.add(self.extension_id)
            raise
        except Exception, SystemExit:
            blocked.add(self.extension_id)
            logger.warning("Closing extension %s failed", self.extension_id, exc_info=True)


class ExtensionActivationError(RuntimeError):
    """A required interceptor was unavailable. The invocation cannot proceed."""


@dataclass(slots=True)
class ExtensionHandoff:
    """Carry close failures across rebuilds, even through a build which was never activated."""

    released: asyncio.Event = field(default_factory=asyncio.Event)
    blocked: set[str] = field(default_factory=set)
    previous: ExtensionHandoff | None = None

    async def wait(self) -> None:
        predecessor = self.previous
        while predecessor is not None:
            await predecessor.released.wait()
            self.blocked.update(predecessor.blocked)
            predecessor = predecessor.previous
        self.previous = None


class ExtensionScope:
    """Acquire once before the first turn, then share only within this conversation."""

    def __init__(
        self, runtimes: Sequence[BoundRuntime], project: Callable[[dict[BoundRuntime, str]], tuple[Warning, ...]]
    ) -> None:
        self._runtimes = runtimes
        # A temporary failure to open an optional runtime does not change the observer grants.
        self.managed_observers = {r.extension_id: r.authorization for r in runtimes if r.authorization and r.observers}
        self._project = project
        self._lock = asyncio.Lock()
        self._resources = AsyncExitStack()
        self.instances: dict[BoundRuntime, Any] = {}
        self.failures: dict[str, str] = {}
        self.active = False
        self._closed = False
        self.events: ExtensionEvents | None = None
        self.models: ExtensionModels | None = None
        self.handoff = ExtensionHandoff()
        self.running = False
        self._restart = False

    def checkpoint(self, state: dict[str, Any]) -> None:
        if not self.active:
            return
        if self.running or self._lock.locked():
            state.pop(extension_state.STATE_KEY, None)
            return
        extension_state.checkpoint(state, self.instances, self.events)

    async def withdraw(
        self, origin: InvocationOrigin, segments: tuple[str, ...] = (), *, inputs: tuple[str, ...] = ()
    ) -> None:
        if self.events is not None:
            with current_invocation_origin.set(origin), current_extension_scope.set(self):
                self.events.withdraw(segments, inputs=inputs)
                await self.events.flush_changes()

    async def restart(self) -> None:
        """From-scratch workflow retry. Leave the original owner responsible for closing the next generation."""
        async with self._lock:
            self.active = False
            self.instances.clear()
            self.events = None
            self._restart = True
            await self._resources.aclose()

    async def activate(self, origin: InvocationOrigin, history: dict[str, Any] | None = None) -> tuple[Warning, ...]:
        async with self._lock:
            await self.handoff.wait()
            if self._closed:
                raise RuntimeError("Extension scope is closed")
            if self.active:
                return ()
            record = extension_state.restore(history) if history else {}
            instances: dict[BoundRuntime, Any] = {}
            failed: dict[BoundRuntime, str] = {}
            missing_snapshots: set[str] = set()
            async with AsyncExitStack() as opening:
                for runtime in self._runtimes:
                    try:
                        if runtime.extension_id in self.handoff.blocked:
                            raise RuntimeError("the previous instance did not close cleanly")
                        snapshot = extension_state.snapshot_for(record, runtime.state_key)
                        instance = await runtime.open(origin, snapshot)
                    except (Exception, SystemExit) as exc:
                        reason = f"runtime activation failed: {type(exc).__name__}: {exc}"
                        if runtime.required:
                            raise ExtensionActivationError(f"Extension {runtime.extension_id} {reason}") from exc
                        failed[runtime] = reason
                        continue
                    opening.push_async_callback(runtime.close, instance, self.handoff.blocked)
                    instances[runtime] = instance
                    if (
                        runtime.authorization
                        and snapshot is None
                        and inspect.getattr_static(instance, "snapshot", None)
                    ):
                        missing_snapshots.add(runtime.extension_id)
                events = None
                if any(bound.observers for bound in instances):
                    events = ExtensionEvents(instances, managed_observers=self.managed_observers)
                    if self._restart:
                        await events.change("restart", reset=True)
                    elif record or (history and history.get("messages")):
                        await events.restore(record)
                # Commit only after all cancellable work. A cancelled restore
                # must unwind resources and leave the registration untouched.
                warnings = self._project(failed)
                if history and events and missing_snapshots:
                    Ledger.withdraw(history, missing_snapshots.intersection(events.producers))
                self.failures = {runtime.extension_id: reason for runtime, reason in failed.items()}
                self.instances = instances
                self.events = events
                self._resources = opening.pop_all()
                self.active = True
                self._restart = False
                return warnings

    async def aclose(self) -> None:
        async with self._lock:
            self._closed = True
            self.active = False
            self.instances.clear()
            self.events = None
            try:
                await self._resources.aclose()
            finally:
                self.handoff.released.set()
