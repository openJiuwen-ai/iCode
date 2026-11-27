# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Atomic screenshot persistence: staged write in a worker thread, ``os.replace`` publish, retention (zero chrys/CDP).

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
import time
from datetime import datetime
from pathlib import Path
from typing import Any

from .protocol import ScreenshotOutcome

_MIME_EXT = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp"}
_STALE_PART_SECONDS = 600.0


def _consume_task_exception(task: asyncio.Future[Any]) -> None:
    if not task.cancelled():
        task.exception()


def _fill(staged: Path, data: bytes) -> None:
    with staged.open("wb") as fh:
        fh.write(data)


def _prune(directory: Path, keep: int) -> None:
    """Keep the newest *keep* shots and drop staging files a crashed process left behind."""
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


def _write_and_publish(staged: Path, final: Path, data: bytes, abandoned: list[bool], keep: int) -> None:
    """Worker thread: fill the pre-created staging file and publish it unless the caller gave up."""
    try:
        _fill(staged, data)
        if not abandoned[0]:
            os.replace(staged, final)
    finally:
        with contextlib.suppress(OSError):
            staged.unlink(missing_ok=True)
    if keep > 0:
        _prune(final.parent, keep)


async def save_screenshot(directory: Path, shot: ScreenshotOutcome, *, keep: int = 0) -> Path:
    """Persist *shot* under *directory* and return its absolute path; ``keep > 0`` prunes older shots.

    The staging file is created on the event loop, so the worker thread never creates folders. A caller
    cancelled before the write finishes publishes nothing; the write itself is shielded and drains alone.
    """
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    final = directory / f"shot-{stamp}-{secrets.token_hex(3)}.{_MIME_EXT.get(shot.mime_type, 'png')}"
    directory.mkdir(parents=True, exist_ok=True)
    fd, staged = tempfile.mkstemp(prefix=".tmp-", suffix=".part", dir=directory)
    os.close(fd)
    abandoned = [False]
    job = asyncio.ensure_future(asyncio.to_thread(_write_and_publish, Path(staged), final, shot.data, abandoned, keep))
    job.add_done_callback(_consume_task_exception)
    try:
        await asyncio.shield(job)
    except asyncio.CancelledError:
        abandoned[0] = True
        raise
    return final.resolve()
