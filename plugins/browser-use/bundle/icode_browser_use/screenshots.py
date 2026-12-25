# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Atomic screenshot persistence: staged write in a worker thread, serialized unique commit (zero chrys/CDP).

A screenshot's lifetime follows the plugin-owned folder it is saved in, never the browser that took it.
Auto-pruning is disabled in v0.3 so concurrent sessions or user-owned files sharing a parent directory
can never be deleted based on filename prefix or suffix heuristics. Closing a browser never invalidates
a path already handed to the model.
"""

from __future__ import annotations

import asyncio
import contextlib
import os
import secrets
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

from .protocol import ScreenshotOutcome

_MIME_EXT = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp"}

_LOCKS_GUARD = threading.Lock()
_DIR_LOCKS: dict[Path, threading.Lock] = {}
_LAST_COMMIT_NS: dict[Path, int] = {}


def _dir_lock(directory: Path) -> threading.Lock:
    key = directory.resolve()
    with _LOCKS_GUARD:
        lock = _DIR_LOCKS.get(key)
        if lock is None:
            lock = threading.Lock()
            _DIR_LOCKS[key] = lock
        return lock


def _consume_task_exception(task: asyncio.Future[Any]) -> None:
    if not task.cancelled():
        task.exception()


def _fill(staged: Path, data: bytes) -> None:
    with staged.open("wb") as fh:
        fh.write(data)


def _write_and_publish(
    staged: Path,
    directory: Path,
    ext: str,
    data: bytes,
    abandoned: list[bool],
    published: list[Path | None],
    lock: threading.Lock,
) -> Path | None:
    """Worker thread: write staged bytes unlocked, then commit to a unique path under *lock*."""
    try:
        _fill(staged, data)
        with lock:
            if abandoned[0]:
                return None
            dir_key = directory.resolve()
            commit_ns = max(time.time_ns(), _LAST_COMMIT_NS.get(dir_key, 0) + 1)
            _LAST_COMMIT_NS[dir_key] = commit_ns
            final = directory / f"shot-{commit_ns:020d}-{secrets.token_hex(6)}.{ext}"
            while final.exists():
                final = directory / f"shot-{commit_ns:020d}-{secrets.token_hex(6)}.{ext}"
            os.replace(staged, final)
            published[0] = final
            return final.resolve()
    finally:
        with contextlib.suppress(OSError):
            staged.unlink(missing_ok=True)


async def save_screenshot(directory: Path, shot: ScreenshotOutcome, *, keep: int = 0) -> Path:
    """Persist *shot* under *directory* and return its absolute path.

    *keep* is retained for signature compatibility only; v0.3 disables automatic directory pruning
    to avoid deleting user files or concurrent writers' shots without persistent ownership tracking.
    The staging file is created on the event loop, so the worker thread never creates folders. Only
    this call's own staging file or unreturned published file is ever unlinked on cancellation.
    """
    del keep
    ext = _MIME_EXT.get(shot.mime_type, "png")
    directory.mkdir(parents=True, exist_ok=True)
    lock = _dir_lock(directory)
    fd, staged = tempfile.mkstemp(prefix=".tmp-", suffix=".part", dir=directory)
    os.close(fd)
    abandoned = [False]
    published: list[Path | None] = [None]
    job = asyncio.ensure_future(
        asyncio.to_thread(_write_and_publish, Path(staged), directory, ext, shot.data, abandoned, published, lock)
    )
    job.add_done_callback(_consume_task_exception)
    try:
        final = await asyncio.shield(job)
    except asyncio.CancelledError:
        with lock:
            abandoned[0] = True
            if published[0] is not None:
                with contextlib.suppress(OSError):
                    published[0].unlink(missing_ok=True)
        raise
    if final is None:
        raise RuntimeError("Screenshot write ended without publishing a file.")
    return final
