# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Atomic screenshot persistence: staged write in a worker thread, non-blocking cancel & retention (zero chrys/OS)."""

from __future__ import annotations

import asyncio
import contextlib
import os
import secrets
import tempfile
import threading
import time
import weakref
from pathlib import Path
from typing import Any

from .protocol import ScreenshotOutcome

_MIME_EXT = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp"}
_STALE_PART_SECONDS = 600.0


class _DirLockEntry:
    """Weak-referenceable per-directory lock + monotonic timestamp; guarantees lock uniqueness while in use."""

    __slots__ = ("__weakref__", "last_commit_ns", "lock")

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.last_commit_ns = 0


_LOCKS_GUARD = threading.Lock()
_DIR_ENTRIES: weakref.WeakValueDictionary[Path, _DirLockEntry] = weakref.WeakValueDictionary()


def _dir_entry(directory: Path) -> _DirLockEntry:
    key = directory.resolve()
    with _LOCKS_GUARD:
        entry = _DIR_ENTRIES.get(key)
        if entry is None:
            entry = _DirLockEntry()
            _DIR_ENTRIES[key] = entry
        return entry


def _consume_task_exception(task: asyncio.Future[Any]) -> None:
    if not task.cancelled():
        task.exception()


def _fill(staged: Path, data: bytes) -> None:
    with staged.open("wb") as fh:
        fh.write(data)


class _SaveState:
    """Coordinates publish rollback and post-commit pruning under ``_DirLockEntry.lock``."""

    __slots__ = ("commit_ns", "prune_started", "published")

    def __init__(self) -> None:
        self.published: Path | None = None
        self.commit_ns = 0
        self.prune_started = False


def _prune_locked(directory: Path, keep: int, *, protect: Path | None = None) -> None:
    now = time.time()
    shots: list[Path] = []
    protected_name = protect.name if protect is not None else None
    protected_present = False
    with contextlib.suppress(OSError):
        for entry in directory.iterdir():
            if entry.name.startswith("cua-shot-"):
                if entry.name == protected_name:
                    protected_present = True
                else:
                    shots.append(entry)
            elif entry.suffix == ".part":
                with contextlib.suppress(OSError):
                    if now - entry.stat().st_mtime > _STALE_PART_SECONDS:
                        entry.unlink(missing_ok=True)
    limit = max(keep - (1 if protected_present else 0), 0)
    stale = sorted(shots, key=lambda path: path.name)
    to_remove = stale if limit == 0 else stale[:-limit]
    for old in to_remove:
        with contextlib.suppress(OSError):
            old.unlink(missing_ok=True)


def _write_and_publish(
    staged: Path,
    directory: Path,
    ext: str,
    data: bytes,
    abandoned: threading.Event,
    state: _SaveState,
    entry: _DirLockEntry,
) -> Path | None:
    try:
        if abandoned.is_set():
            return None
        _fill(staged, data)
        with entry.lock:
            if abandoned.is_set():
                return None
            commit_ns = max(time.time_ns(), entry.last_commit_ns + 1)
            entry.last_commit_ns = commit_ns
            final = directory / f"cua-shot-{commit_ns:020d}-{secrets.token_hex(3)}.{ext}"
            os.replace(staged, final)
            state.published = final
            state.commit_ns = commit_ns
            return final.resolve()
    finally:
        with contextlib.suppress(OSError):
            staged.unlink(missing_ok=True)


def _prune_if_committed(
    directory: Path,
    keep: int,
    abandoned: threading.Event,
    state: _SaveState,
    entry: _DirLockEntry,
) -> None:
    with entry.lock:
        if abandoned.is_set() or state.published is None or entry.last_commit_ns != state.commit_ns:
            return
        # Once pruning begins under entry.lock, rollback must no longer remove state.published.
        state.prune_started = True
        _prune_locked(directory, keep, protect=state.published)


def _rollback_if_published(state: _SaveState, entry: _DirLockEntry) -> None:
    with entry.lock:
        if state.prune_started:
            return
        target = state.published
        state.published = None
    if target is not None:
        with contextlib.suppress(OSError):
            target.unlink(missing_ok=True)


async def save_screenshot(directory: Path, shot: ScreenshotOutcome, *, keep: int = 0) -> Path:
    """Persist *shot* under *directory* atomically without ever blocking the event loop on cancel."""
    ext = _MIME_EXT.get(shot.mime_type, "png")
    directory.mkdir(parents=True, exist_ok=True)
    entry = _dir_entry(directory)
    fd, staged = tempfile.mkstemp(prefix=".tmp-", suffix=".part", dir=directory)
    os.close(fd)
    abandoned = threading.Event()
    state = _SaveState()
    job = asyncio.ensure_future(
        asyncio.to_thread(_write_and_publish, Path(staged), directory, ext, shot.data, abandoned, state, entry)
    )
    job.add_done_callback(_consume_task_exception)
    try:
        final = await asyncio.shield(job)
    except asyncio.CancelledError:
        abandoned.set()
        # Roll back off the event loop once the worker thread settles (never acquire threading.Lock on the loop).
        cleanup = asyncio.ensure_future(_wait_and_rollback(job, state, entry))
        cleanup.add_done_callback(_consume_task_exception)
        raise
    if final is None:
        raise RuntimeError("Screenshot write ended without publishing a file.")
    if keep > 0:
        prune_job = asyncio.ensure_future(
            asyncio.to_thread(_prune_if_committed, directory, keep, abandoned, state, entry)
        )
        prune_job.add_done_callback(_consume_task_exception)
        try:
            await asyncio.shield(prune_job)
        except asyncio.CancelledError:
            abandoned.set()
            cleanup = asyncio.ensure_future(_wait_and_rollback(prune_job, state, entry))
            cleanup.add_done_callback(_consume_task_exception)
            raise
    return final


async def _wait_and_rollback(job: asyncio.Future[Any], state: _SaveState, entry: _DirLockEntry) -> None:
    with contextlib.suppress(BaseException):
        await asyncio.shield(job)
    await asyncio.to_thread(_rollback_if_published, state, entry)
