# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shutdown observations shared by the helper driver and desktop registry."""

from __future__ import annotations

import asyncio
from collections.abc import Sequence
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

    def operation_timeout(self, seconds: float) -> ComputerError:
        if self.lease_released:
            note = "helper was closed and desktop lease released."
        elif self.exited:
            note = "helper exited; desktop remains reserved while cleanup finishes."
        else:
            note = "helper shutdown is still settling; desktop remains reserved until exit is confirmed."
        if not self.lease_released and self.report.release == "confirmed":
            note += " Input release was confirmed."
        warn = self.cleanup_error.message if self.cleanup_error is not None else ""
        msg = f"Desktop operation exceeded {seconds:g}s; {note}"
        return ComputerError("timeout", f"{msg} {warn}".rstrip(), cleanup_warning=warn)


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
        await asyncio.to_thread(driver.finalize_exit)
