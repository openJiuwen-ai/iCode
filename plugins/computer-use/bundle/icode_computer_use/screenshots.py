# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Atomic screenshot persistence: staged write in a worker thread, non-blocking cancel & publish-order retention (zero chrys/OS).

Scope: plugin calls serialize per owner under ``_Slot.lock``; no cross-process directory lock or
cross-caller commit-order promise is provided for unserialized concurrent writers sharing one directory.
"""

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
    """Weak-referenceable per-directory lock + monotonic counter + pending publish set."""

    __slots__ = ("__weakref__", "last_commit_ns", "lock", "pending", "seeded")

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.last_commit_ns = 0
        self.pending: set[str] = set()
        self.seeded = False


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

    __slots__ = ("committed", "published")

    def __init__(self) -> None:
        self.published: Path | None = None
        self.committed = False


def _seed_commit_ns_locked(directory: Path, entry: _DirLockEntry) -> None:
    """Recover the highest existing screenshot sequence on first use so clock rollbacks stay monotonic."""
    if entry.seeded:
        return
    max_ns = entry.last_commit_ns
    with contextlib.suppress(OSError):
        for item in directory.iterdir():
            name = item.name
            if not name.startswith("cua-shot-"):
                continue
            parts = name.split("-", 3)
            if len(parts) >= 3 and parts[2].isdigit():
                max_ns = max(max_ns, int(parts[2]))
    entry.last_commit_ns = max_ns
    entry.seeded = True


def _prune_locked(
    directory: Path,
    keep: int,
    *,
    protect: Path | None = None,
    ignore: set[str] | None = None,
) -> None:
    now = time.time()
    shots: list[Path] = []
    protected_name = protect.name if protect is not None else None
    ignored = ignore or set()
    protected_present = False
    with contextlib.suppress(OSError):
        for entry in directory.iterdir():
            if entry.name.startswith("cua-shot-"):
                if entry.name in ignored:
                    continue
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
            _seed_commit_ns_locked(directory, entry)
            commit_ns = max(time.time_ns(), entry.last_commit_ns + 1)
            entry.last_commit_ns = commit_ns
            final = directory / f"cua-shot-{commit_ns:020d}-{secrets.token_hex(3)}.{ext}"
            os.replace(staged, final)
            state.published = final
            entry.pending.add(final.name)
            return final.resolve()
    finally:
        with contextlib.suppress(OSError):
            staged.unlink(missing_ok=True)


def _commit_and_prune(
    directory: Path,
    keep: int,
    abandoned: threading.Event,
    state: _SaveState,
    entry: _DirLockEntry,
) -> None:
    with entry.lock:
        if abandoned.is_set() or state.published is None:
            return
        # Transition from pending to committed under entry.lock: rollback will no longer remove this file,
        # and retention counts only committed screenshots (ignoring any concurrent pending publishes).
        entry.pending.discard(state.published.name)
        state.committed = True
        if keep > 0:
            _prune_locked(directory, keep, protect=state.published, ignore=entry.pending)


def _rollback_if_published(state: _SaveState, entry: _DirLockEntry) -> None:
    with entry.lock:
        if state.committed:
            return
        target = state.published
        state.published = None
        if target is not None:
            with contextlib.suppress(OSError):
                target.unlink(missing_ok=True)
            entry.pending.discard(target.name)


async def save_screenshot(directory: Path, shot: ScreenshotOutcome, *, keep: int = 0) -> Path:
    """Persist *shot* under *directory* atomically without ever blocking the event loop on cancel.

    Normal plugin callers serialize per owner via ``_Slot.lock``. Concurrent direct callers share
    publish-order sequence retention among committed files (no cross-caller commit-order promise).
    """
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
    commit_job = asyncio.ensure_future(asyncio.to_thread(_commit_and_prune, directory, keep, abandoned, state, entry))
    commit_job.add_done_callback(_consume_task_exception)
    try:
        await asyncio.shield(commit_job)
    except asyncio.CancelledError:
        abandoned.set()
        cleanup = asyncio.ensure_future(_wait_and_rollback(commit_job, state, entry))
        cleanup.add_done_callback(_consume_task_exception)
        raise
    return final


async def _wait_and_rollback(job: asyncio.Future[Any], state: _SaveState, entry: _DirLockEntry) -> None:
    with contextlib.suppress(asyncio.CancelledError, Exception):
        await asyncio.shield(job)
    try:
        await asyncio.to_thread(_rollback_if_published, state, entry)
    except RuntimeError:
        _rollback_if_published(state, entry)
