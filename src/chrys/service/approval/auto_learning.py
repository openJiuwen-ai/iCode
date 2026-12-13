# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Schedule offline approval learning at saved main-agent reply boundaries."""

from __future__ import annotations

import asyncio
import logging
from contextvars import Context
from dataclasses import replace
from typing import TYPE_CHECKING, Any

from chrys.foundation.errors import format_exception_log_summary
from chrys.foundation.util.session_ids import session_id_key
from chrys.service.session.runtime_metadata import BASELINE_REPLY_COUNT_KEY

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable
    from pathlib import Path

    from chrys.service.profiles.models.schema import ModelProfile


logger = logging.getLogger(__name__)
_CLOSE_TIMEOUT_SECONDS = 1.0


async def save_counted_reply(
    state: dict[str, Any], session_id: str, interval: int, save: Callable[[], Awaitable[bool]]
) -> tuple[bool, bool]:
    """Commit the cadence with the reply. A fork starts its own count."""
    owner = session_id_key(session_id)
    previous = state.get(BASELINE_REPLY_COUNT_KEY)
    count = previous.get("replies", 0) if isinstance(previous, dict) and previous.get("session") == owner else 0
    count = count if type(count) is int and count >= 0 else 0
    due = count + 1 >= interval
    state[BASELINE_REPLY_COUNT_KEY] = {"session": owner, "replies": 0 if due else count + 1}
    saved = False
    try:
        saved = await save()
        return saved, saved and due
    finally:
        if not saved:
            if previous is None:
                state.pop(BASELINE_REPLY_COUNT_KEY, None)
            else:
                state[BASELINE_REPLY_COUNT_KEY] = previous


class AutoBaselineLearner:
    """Run one extraction per engine, keeping only the latest model and save per pending session."""

    def __init__(self) -> None:
        self._closed = False
        self._pause = asyncio.Event()
        self._task: asyncio.Task[None] | None = None
        self._pending: dict[tuple[Path, str], tuple[Path, ModelProfile, str]] = {}

    @property
    def pause_signal(self) -> asyncio.Event:
        """A pause invalidates earlier work even if learning immediately resumes."""
        return self._pause

    def pause(self) -> None:
        """Discard queued saves and let a request already sent finish and checkpoint."""
        self._pending.clear()
        self._pause.set()
        self._pause = asyncio.Event()

    def submit(
        self, config_dir: Path, folder: Path, session_id: str, profile: ModelProfile, *, content_hash: str
    ) -> None:
        if self._closed or not content_hash:
            return
        # ModelProfile is mutable. Replace the entire pending request together.
        self._pending[folder, session_id_key(session_id)] = config_dir, replace(profile), content_hash
        if self._task is None or self._task.done():
            self._task = asyncio.create_task(self._extract_pending(), name="chrys.approval.learn", context=Context())

    async def _extract_pending(self) -> None:
        from chrys.service.approval.baselines import BaselineStore
        from chrys.service.approval.session_learning import learn_examples, saved_examples

        while self._pending:
            folder, session_id = next(iter(self._pending))
            config_dir, profile, content_hash = self._pending.pop((folder, session_id))
            paused = self._pause
            try:
                examples = await asyncio.to_thread(saved_examples, config_dir, folder, session_id, content_hash)
                if not examples or paused.is_set():
                    continue
                result = await learn_examples(
                    examples,
                    BaselineStore(config_dir),
                    profile,
                    "both",
                    checkpoint=folder / "approval-learning.json",
                    paused=paused,
                )
                logger.info("Baseline learning for %s validated %d suggestion(s)", session_id, result.suggestions)
            except Exception as exc:
                logger.error(
                    "Automatic baseline learning failed for session %s: %s",
                    session_id,
                    format_exception_log_summary(exc),
                )

    async def drain(self) -> None:
        task = self._task
        if task is not None:
            await asyncio.wait({task})
            if not task.cancelled():
                task.result()

    async def close(self) -> None:
        """Stop scheduling and give the in-flight model client a bounded cleanup window."""
        task = self._task
        if not self._closed:
            self._closed = True
            self.pause()
            if task is not None:
                task.cancel()
        if task is not None and not task.done():
            _, pending = await asyncio.wait({task}, timeout=_CLOSE_TIMEOUT_SECONDS)
            if pending:
                task.cancel()
                logger.warning("Baseline learner exceeded its shutdown grace period")
