# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shutdown observations shared by the helper driver and desktop registry."""

from __future__ import annotations

import asyncio
import contextlib
import inspect
import logging
from collections.abc import Callable, Sequence
from dataclasses import dataclass, replace
from typing import Any

from .protocol import (
    ActionOutcome,
    AppListOutcome,
    ClipboardOutcome,
    ComputerDriver,
    ComputerError,
    DesktopState,
    ObserveOutcome,
    ShutdownReport,
)

_TAKEOVER_BLOCKED_MESSAGE = (
    "No new operation was sent. Previous desktop input release failed or could not be confirmed. "
    "Check the desktop before trying again."
)


def takeover_blocked_error() -> ComputerError:
    return ComputerError("blocked", _TAKEOVER_BLOCKED_MESSAGE)


def record_takeover(takeovers: dict[Any, str | None], key: Any, invocation_id: str | None, *, limit: int = 512) -> None:
    """Latch ``human_takeover`` with bounded FIFO memory instead of clearing on host teardown."""
    takeovers.pop(key, None)
    takeovers[key] = invocation_id
    while len(takeovers) > limit:
        takeovers.pop(next(iter(takeovers)))


def first_cleanup_error(outcomes: Sequence[CloseOutcome]) -> ComputerError | None:
    return next((out.cleanup_error for out in outcomes if out.cleanup_error is not None), None)


def consume_task_exception(task: asyncio.Future[Any]) -> None:
    if not task.cancelled():
        task.exception()


def running_loop() -> asyncio.AbstractEventLoop | None:
    try:
        return asyncio.get_running_loop()
    except RuntimeError:
        return None


def cancel_tasks(*tasks: asyncio.Future[Any] | None, loop_closed: bool = False) -> None:
    for task in tasks:
        if task is None or task.done():
            continue
        if loop_closed:
            if isinstance(task, asyncio.Task):
                coro = task.get_coro()
                if inspect.iscoroutine(coro):
                    with contextlib.suppress(BaseException):
                        coro.close()
        else:
            with contextlib.suppress(RuntimeError):
                task.cancel()


async def run_sync[T](fn: Callable[..., T], *args: Any) -> T:
    """Run blocking cleanup off-loop, falling back inline if the default executor is shut down."""
    try:
        return await asyncio.to_thread(fn, *args)
    except RuntimeError:
        return fn(*args)


def terminate_driver(driver: ComputerDriver, owner_key: Any, log: logging.Logger) -> bool:
    try:
        driver.terminate_sync()
    except Exception:
        log.exception("terminate_sync failed for CUA helper %s", owner_key)
        return False
    if driver.is_open:
        log.error("terminate_sync returned for CUA helper %s but driver still reports open", owner_key)
        return False
    return True


def attach_cleanup_failure(result: Any, note: str) -> Any:
    if isinstance(result, (ActionOutcome, ObserveOutcome, AppListOutcome)):
        return replace(result, state=DesktopState(), cleanup_warning=f"{result.cleanup_warning} {note}".strip())
    if isinstance(result, ClipboardOutcome):
        return replace(result, cleanup_warning=f"{result.cleanup_warning} {note}".strip())
    if isinstance(result, tuple) and result:
        return (attach_cleanup_failure(result[0], note), *result[1:])
    return result


class TakeoverGate:
    """In-memory one-shot desktop admission notice for unreported input-release failures."""

    def __init__(self) -> None:
        self._pending: object | None = None

    def clear(self) -> None:
        self._pending = None

    def record(self, source: Any, out: CloseOutcome) -> None:
        if out.blocks_takeover and not source.failure_reported:
            self._pending = source

    def acknowledge(self, source: Any, out: CloseOutcome) -> None:
        if out.cleanup_error is not None:
            source.failure_reported = True
            if self._pending is source:
                self._pending = None

    def acknowledge_many(self, sources: Sequence[Any], outcomes: Sequence[CloseOutcome]) -> ComputerError | None:
        first_err: ComputerError | None = None
        for source, out in zip(sources, outcomes, strict=True):
            self.acknowledge(source, out)
            if first_err is None and out.cleanup_error is not None:
                first_err = out.cleanup_error
        return first_err

    def consume(self) -> ComputerError | None:
        if self._pending is None:
            return None
        self._pending = None
        return takeover_blocked_error()


def unconfirmed() -> ShutdownReport:
    return ShutdownReport(
        error=ComputerError("unavailable", "Shutdown interrupted without confirming clean shutdown/input release.")
    )


def shutdown_error(report: ShutdownReport, forced_reason: str | None = None) -> ComputerError | None:
    if not report.forced or (forced_reason is None and report.release == "unknown" and report.error is None):
        # Idle pre-write disconnects have no outstanding release obligation; non-forced exits never claim kill.
        return report.error
    reason = f" ({forced_reason})" if forced_reason else ""
    if report.error is not None:
        return ComputerError(report.error.code, f"{report.error.message} Helper was forcefully terminated{reason}.")
    detail = (
        "after confirmed input release"
        if report.release == "confirmed"
        else "without confirming clean shutdown/input release"
    )
    return ComputerError("unavailable", f"Desktop helper was forcefully terminated{reason} {detail}.")


class OperationTimeoutError(ComputerError):
    """Timeout error carrying the structured ``CloseOutcome`` from registry teardown."""

    def __init__(self, message: str, *, cleanup_warning: str, outcome: CloseOutcome) -> None:
        super().__init__("timeout", message, cleanup_warning=cleanup_warning)
        self.outcome = outcome


@dataclass(frozen=True)
class CloseOutcome:
    exited: bool
    lease_released: bool
    report: ShutdownReport
    cleanup_error: ComputerError | None

    @classmethod
    def snapshot(
        cls,
        driver: ComputerDriver,
        *,
        finished: bool = False,
        error: ComputerError | None = None,
        forced_reason: str | None = None,
    ) -> CloseOutcome:
        """Only completed registry cleanup authorizes a lease-release claim."""
        report = driver.peek_shutdown()
        if error is not None and report.error is None and not report.forced:
            report = replace(report, error=error)
        return cls(
            exited=not driver.is_open,
            lease_released=finished,
            report=report,
            cleanup_error=shutdown_error(report, forced_reason),
        )

    @property
    def blocks_takeover(self) -> bool:
        return self.report.release != "confirmed" and self.cleanup_error is not None

    def _status_note(self) -> str:
        if self.lease_released:
            return "helper was closed and desktop lease released."
        if self.exited:
            return "helper exited; desktop remains reserved while cleanup finishes."
        return "helper shutdown is still settling; desktop remains reserved until exit is confirmed."

    def operation_timeout(self, seconds: float) -> OperationTimeoutError:
        note = self._status_note()
        if not self.lease_released and self.report.release == "confirmed":
            note += " Input release was confirmed."
        warn = self.cleanup_error.message if self.cleanup_error is not None else ""
        msg = f"Desktop operation exceeded {seconds:g}s; {note}"
        return OperationTimeoutError(f"{msg} {warn}".rstrip(), cleanup_warning=warn, outcome=self)

    def followup_timeout_warning(self, *, tracks_held_inputs: bool) -> str:
        """Single source of truth for post-action follow-up screenshot timeout warnings."""
        status = self._status_note()
        if self.report.release == "confirmed":
            if self.cleanup_error is not None:
                tail = "lease released" if self.lease_released else status
                return f"Follow-up screenshot timed out; {self.cleanup_error.message} ({tail})"
            return f"Follow-up screenshot timed out; input release confirmed; {status}"
        if self.report.release == "failed" and self.cleanup_error is not None:
            return f"Follow-up screenshot timed out: {self.cleanup_error.message} ({status})"
        lead = (
            "Follow-up screenshot timed out; held-input release unconfirmed"
            if tracks_held_inputs
            else "Follow-up screenshot timed out"
        )
        if self.cleanup_error is not None:
            return f"{lead}: {self.cleanup_error.message} ({status})"
        return f"{lead}; {status}"


async def wait_for_close(task: asyncio.Task[None], driver: ComputerDriver) -> None:
    """Synchronous teardown can cancel the shared worker independently of its waiters."""
    try:
        await asyncio.shield(task)
    except asyncio.CancelledError:
        caller = asyncio.current_task()
        if not task.cancelled() or (caller is not None and caller.cancelling()):
            raise
        if driver.is_open:
            raise ComputerError("unavailable", "Desktop helper termination is still pending.") from None
        await run_sync(driver.finalize_exit)
