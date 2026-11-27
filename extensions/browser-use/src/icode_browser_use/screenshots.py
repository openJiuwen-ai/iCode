# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Atomic screenshot persistence: staged write in a worker thread, serialized commit & retention (zero chrys/CDP).

A screenshot's lifetime follows the folder it is saved in, never the browser that took it: the session's
own folder, or the extension's per-user folder (pruned to the newest ``keep`` shots) when there is no
session. Closing a browser therefore never invalidates a path already handed to the model.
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
_STALE_PART_SECONDS = 600.0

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


def _prune_locked(directory: Path, keep: int) -> None:
    """Keep the newest *keep* shots (by monotonic commit order) and drop stale staging files."""
    now = time.time()
    shots: list[Path] = []
    with contextlib.suppress(OSError):
        for entry in directory.iterdir():
            if entry.name.startswith("shot-"):
                shots.append(entry)
            elif entry.suffix == ".part" and now - entry.stat().st_mtime > _STALE_PART_SECONDS:
                entry.unlink(missing_ok=True)
    for old in sorted(shots, key=lambda path: path.name)[:-keep]:
        with contextlib.suppress(OSError):
            old.unlink(missing_ok=True)


def _write_and_publish(
    staged: Path,
    directory: Path,
    ext: str,
    data: bytes,
    abandoned: list[bool],
    published: list[Path | None],
    lock: threading.Lock,
    keep: int,
) -> Path | None:
    """Worker thread: write staged bytes unlocked, then commit and prune atomically under *lock*."""
    try:
        _fill(staged, data)
        with lock:
            if abandoned[0]:
                return None
            dir_key = directory.resolve()
            commit_ns = max(time.time_ns(), _LAST_COMMIT_NS.get(dir_key, 0) + 1)
            _LAST_COMMIT_NS[dir_key] = commit_ns
            final = directory / f"shot-{commit_ns:020d}-{secrets.token_hex(3)}.{ext}"
            os.replace(staged, final)
            published[0] = final
            if keep > 0:
                _prune_locked(directory, keep)
            return final.resolve()
    finally:
        with contextlib.suppress(OSError):
            staged.unlink(missing_ok=True)


async def save_screenshot(directory: Path, shot: ScreenshotOutcome, *, keep: int = 0) -> Path:
    """Persist *shot* under *directory* and return its absolute path; ``keep > 0`` prunes older shots.

    The staging file is created on the event loop, so the worker thread never creates folders. Publish
    and retention share a per-directory commit lock with monotonic nanosecond filenames, so a cancelled
    caller never leaves a published file behind and a concurrent writer never prunes its own fresh shot.
    """
    ext = _MIME_EXT.get(shot.mime_type, "png")
    directory.mkdir(parents=True, exist_ok=True)
    lock = _dir_lock(directory)
    fd, staged = tempfile.mkstemp(prefix=".tmp-", suffix=".part", dir=directory)
    os.close(fd)
    abandoned = [False]
    published: list[Path | None] = [None]
    job = asyncio.ensure_future(
        asyncio.to_thread(_write_and_publish, Path(staged), directory, ext, shot.data, abandoned, published, lock, keep)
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
