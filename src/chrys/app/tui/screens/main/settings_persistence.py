# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Debounced user-settings persistence for the main screen.

What accumulates across the debounce window is a patch, not a snapshot. The
panels edit a few fields at a time against a document other writers share, so
carrying a whole-document snapshot would let the last edit resurrect values a
concurrent writer had just changed. A patch merges — two edits inside one
window become one write, and each write touches only the keys that were
actually edited.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
from collections.abc import Callable, Iterable, Mapping
from typing import Any

from chrys.foundation.config.settings_store import (
    ConfirmedIdleCleanup,
    PersistResult,
    persist,
)
from chrys.foundation.util.once_close import finish_close

SETTINGS_SAVE_DELAY_SECONDS = 0.25
SETTINGS_FLUSH_LOCK_TIMEOUT_SECONDS = 0.1


def _ignore_written(_result: PersistResult) -> None:
    return None


class SettingsPersistenceQueue:
    """Persist settings-panel edits without blocking the TUI event loop."""

    def __init__(
        self,
        *,
        notify_failure: Callable[[Exception], None],
        notify_rejected: Callable[[PersistResult], None],
        logger: logging.Logger,
        on_written: Callable[[PersistResult], None] = _ignore_written,
        save_delay_seconds: float = SETTINGS_SAVE_DELAY_SECONDS,
        flush_lock_timeout_seconds: float = SETTINGS_FLUSH_LOCK_TIMEOUT_SECONDS,
    ) -> None:
        self._notify_failure = notify_failure
        self._notify_rejected = notify_rejected
        self._on_written = on_written
        self._logger = logger
        self._save_delay_seconds = save_delay_seconds
        self._flush_lock_timeout_seconds = flush_lock_timeout_seconds
        self._pending_values: dict[str, Any] = {}
        self._pending_removals: dict[str, None] = {}
        self.failures = 0
        self._flush_lock = asyncio.Lock()
        self._write_lock = asyncio.Lock()
        self.save_generation = 0
        self.save_task: asyncio.Task[None] | None = None
        self.save_persisting = False
        self.flush_requested = False

    def schedule(
        self,
        values: Mapping[str, Any] | None = None,
        *,
        remove: Iterable[str] = (),
    ) -> None:
        """Merge one edit into the pending patch and (re)arm the debounce.

        Within the patch a key is either set or removed, never both — the
        later instruction wins, exactly as it would have had the two writes
        gone to disk separately.
        """
        for key, value in (values or {}).items():
            self._pending_values[key] = value
            self._pending_removals.pop(key, None)
        for key in remove:
            self._pending_removals[key] = None
            self._pending_values.pop(key, None)
        if not self._pending_values and not self._pending_removals:
            return
        self.save_generation += 1
        self.flush_requested = False
        task = self.save_task
        if task is not None and not task.done():
            return
        task = asyncio.create_task(self._save_loop())
        self.save_task = task
        task.add_done_callback(self._on_save_done)

    def projected_value(self, key: str, fallback: Any) -> Any:
        """Include edits waiting in the debounce window."""
        return self._pending_values.get(key, fallback)

    async def flush(self) -> bool:
        """Join concurrent flushes, including their disk write, and report failure."""
        failures = self.failures
        async with self._flush_lock:
            await self._flush_pending()
            # An immediate write may already own the batch while the debounce
            # task is idle. A reload must wait for that write and its receipt.
            async with self._write_lock:
                return failures == self.failures

    async def _flush_pending(self) -> None:
        """Force any pending debounced write to complete immediately."""
        task = self.save_task
        if not self._pending_values and not self._pending_removals:
            if task is not None and not task.done():
                # An immediate write can take the pending patch while the
                # debounce task is still asleep. There is then nothing to wait for.
                if not self.save_persisting:
                    task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await task
            return

        self.flush_requested = True
        if task is not None and not task.done():
            if self.save_persisting:
                with contextlib.suppress(asyncio.CancelledError):
                    await task
                return
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task

        patch = self._take_pending()
        if patch is None:
            return
        self.flush_requested = False
        await self._write_in_order(patch, lock_timeout=self._flush_lock_timeout_seconds)

    async def persist_immediately(self, values: Mapping[str, Any]) -> None:
        """Write a confirmed choice after older edits, in its own transaction."""
        self.save_generation += 1
        await self._write_in_order(self._take_pending(), immediate_values=values)

    async def _write_in_order(
        self,
        patch: tuple[dict[str, Any], tuple[str, ...]] | None,
        *,
        immediate_values: Mapping[str, Any] | None = None,
        lock_timeout: float | None = None,
    ) -> None:
        await finish_close(self._start_write(patch, immediate_values=immediate_values, lock_timeout=lock_timeout))

    def schedule_cleanup_edit(
        self,
        values: Mapping[str, Any],
        on_receipt: Callable[[PersistResult | None], None],
        *,
        confirmed: ConfirmedIdleCleanup | None = None,
    ) -> None:
        """Order a cleanup edit separately from unrelated settings.

        Only the write owns the queue. A receipt that needs confirmation
        releases it before the panel can schedule a second attempt.
        """
        self.save_generation += 1
        self._start_write(
            self._take_pending(), immediate_values=values, cleanup_receipt=on_receipt, confirmed=confirmed
        ).add_done_callback(self._on_save_done)

    def _start_write(
        self,
        patch: tuple[dict[str, Any], tuple[str, ...]] | None,
        *,
        immediate_values: Mapping[str, Any] | None = None,
        lock_timeout: float | None = None,
        cleanup_receipt: Callable[[PersistResult | None], None] | None = None,
        confirmed: ConfirmedIdleCleanup | None = None,
    ) -> asyncio.Task[None]:
        async def commit() -> None:
            async with self._write_lock:
                if patch is not None:
                    values, removals = patch
                    await self._persist_patch(values, removals, lock_timeout=lock_timeout)
                if immediate_values is None:
                    return
                receipt = await self._persist_patch(
                    immediate_values, (), review_cleanup=cleanup_receipt is not None, confirmed=confirmed
                )
            if cleanup_receipt is not None:
                cleanup_receipt(receipt)

        # Reserve the lock in edit order. Once a patch leaves the pending map,
        # its write and receipt must finish even if its UI worker is cancelled.
        return asyncio.create_task(commit(), eager_start=True)

    async def _persist_patch(
        self,
        values: Mapping[str, Any],
        removals: Iterable[str],
        *,
        lock_timeout: float | None = None,
        review_cleanup: bool = False,
        confirmed: ConfirmedIdleCleanup | None = None,
    ) -> PersistResult | None:
        """Write one merged patch to the user settings document."""
        try:
            kwargs: dict[str, Any] = {"remove": removals}
            if lock_timeout is not None:
                kwargs["lock_timeout"] = lock_timeout
            if review_cleanup:
                kwargs.update(confirmed_idle_cleanup=confirmed, review_unavailable_cleanup=True)
            result = await asyncio.to_thread(persist, values, **kwargs)
        except Exception as exc:
            self.failures += 1
            self._logger.warning("Failed to save settings", exc_info=True)
            self._notify_failure(exc)
            return None
        if review_cleanup and result.cleanup_confirmation:
            return result
        if not result.ok:
            # Not an environmental failure: the panel handed over a value the
            # store refused, and the whole batch stayed out of the file. Always
            # surfaced, flush included — silence here is the panel showing an
            # edit that never landed.
            self.report_rejection(result)
        else:
            self._on_written(result)
        return result

    def report_rejection(self, result: PersistResult) -> None:
        """Surface a rejected write when the panel cannot ask for confirmation."""
        self.failures += 1
        self._logger.warning("Settings batch rejected: %s", ", ".join(result.rejected))
        self._notify_rejected(result)

    def _take_pending(self) -> tuple[dict[str, Any], tuple[str, ...]] | None:
        if not self._pending_values and not self._pending_removals:
            return None
        patch = (dict(self._pending_values), tuple(self._pending_removals))
        self._pending_values = {}
        self._pending_removals = {}
        return patch

    async def _save_loop(self) -> None:
        while True:
            observed_generation = self.save_generation
            if not self.flush_requested:
                await asyncio.sleep(self._save_delay_seconds)
                if observed_generation != self.save_generation:
                    continue

            self.flush_requested = False
            patch = self._take_pending()
            if patch is None:
                return

            self.save_persisting = True
            try:
                await self._write_in_order(patch)
            finally:
                self.save_persisting = False
            if not self._pending_values and not self._pending_removals:
                return

    def _on_save_done(self, task: asyncio.Task[None]) -> None:
        if task is self.save_task:
            self.save_task = None
        try:
            task.result()
        except asyncio.CancelledError:
            pass
        except Exception:
            self._logger.debug("Settings save task failed", exc_info=True)
