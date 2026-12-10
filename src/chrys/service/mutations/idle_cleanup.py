# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Background cleanup of file-backup blobs under ``mutations/`` for idle sessions."""

from __future__ import annotations

import contextlib
import errno
import hashlib
import logging
import os
import stat
import sys
import time
from collections.abc import Callable
from pathlib import Path

from chrys.foundation.platform.files import secure_unlink_owner_verified
from chrys.foundation.util.lock import FileLock
from chrys.foundation.util.session_ids import session_short_id
from chrys.service.state._session_files import (
    SESSION_FILE_NAME,
    SESSION_RECOVERY_FILE_NAME,
    _ensure_lock_parent,
    read_session_envelope,
    session_active_lock_path,
    session_active_owner_path,
    session_write_lock_path,
    validated_checkpoint,
)

logger = logging.getLogger(__name__)

_IDLE_DELETE_BATCH_SIZE = 32
_IDLE_DELETE_PAUSE_SECONDS = 0.05
_IDLE_DELETE_LOCK_SLICE_SECONDS = 0.05
_HEX_CHARS = frozenset("0123456789abcdef")


def _is_link_dir(path: Path, *, entry: os.stat_result | None = None) -> bool:
    """Return True if *path* is a symlink or Windows junction (never follow)."""
    if entry is None:
        try:
            entry = os.lstat(path)
        except OSError:
            return True
    st = entry
    if stat.S_ISLNK(st.st_mode):
        return True
    if sys.platform == "win32":
        attrs = getattr(st, "st_file_attributes", 0)
        if attrs & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0):
            return True
    return False


def _stat_signature(st: os.stat_result) -> tuple[int, ...]:
    signature = (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns)
    return signature if sys.platform == "win32" else (*signature, st.st_ctime_ns)


def _regular_file_info(path: Path) -> tuple[tuple[int, ...], float] | None:
    """Return the file signature (including POSIX ctime) and mtime for a regular non-symlink file."""
    try:
        st = os.lstat(path)
    except OSError:
        return None
    if not stat.S_ISREG(st.st_mode):
        return None
    return _stat_signature(st), st.st_mtime


def _regular_file_signature(path: Path) -> tuple[int, ...] | None:
    info = _regular_file_info(path)
    return None if info is None else info[0]


def _recovery_is_absent(path: Path) -> bool:
    """Return True only when *path* is confirmed absent via ``lstat``."""
    try:
        os.lstat(path)
    except OSError as exc:
        return exc.errno == errno.ENOENT
    return False


def _is_blob_filename(name: str) -> bool:
    """Return True for a 64-char lowercase SHA-256 hex digest filename."""
    return len(name) == 64 and all(ch in _HEX_CHARS for ch in name)


def _blob_content_matches_name(
    target: Path | str,
    expected_hex: str,
    expected_sig: tuple[int, ...],
) -> bool:
    """Return True only when *target* is a regular file whose SHA-256 digest equals *expected_hex*."""
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0) | getattr(os, "O_CLOEXEC", 0)
    try:
        fd = os.open(target, flags)
    except OSError:
        return False
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            return False
        exp_dev, exp_ino, exp_size, exp_mtime_ns = expected_sig[:4]
        dev_matches = exp_dev == 0 or st.st_dev == 0 or st.st_dev == exp_dev or st.st_dev == (exp_dev & 0xFFFFFFFF)
        ino_matches = (
            exp_ino == 0 or st.st_ino == 0 or st.st_ino == exp_ino or st.st_ino == (exp_ino & 0xFFFFFFFFFFFFFFFF)
        )
        if not (dev_matches and ino_matches and st.st_size == exp_size and st.st_mtime_ns == exp_mtime_ns):
            return False
        if sys.platform != "win32" and _stat_signature(st) != expected_sig:
            return False
        hasher = hashlib.sha256()
        while chunk := os.read(fd, 65536):
            hasher.update(chunk)
        return hasher.hexdigest() == expected_hex
    except OSError:
        return False
    finally:
        with contextlib.suppress(OSError):
            os.close(fd)


def _dir_itself_recent(directory: Path, cutoff: float) -> bool:
    """O(1) check whether *directory* itself is a link, unreadable, or newer than *cutoff*."""
    try:
        st = os.lstat(directory)
    except OSError as exc:
        return exc.errno != errno.ENOENT
    if not stat.S_ISDIR(st.st_mode) or _is_link_dir(directory, entry=st):
        return True
    return st.st_mtime >= cutoff


def _dir_or_children_recent(directory: Path, cutoff: float) -> bool:
    """Return True if *directory* or any immediate child is a link, unreadable, or newer than *cutoff*."""
    try:
        st = os.lstat(directory)
    except OSError as exc:
        return exc.errno != errno.ENOENT
    if not stat.S_ISDIR(st.st_mode) or _is_link_dir(directory, entry=st) or st.st_mtime >= cutoff:
        return True
    try:
        with os.scandir(directory) as entries:
            for entry in entries:
                try:
                    est = entry.stat(follow_symlinks=False)
                except OSError:
                    return True
                if _is_link_dir(Path(entry.path), entry=est) or est.st_mtime >= cutoff:
                    return True
    except OSError:
        return True
    return False


def _session_envelope_matches_dir(primary: Path, session_dir_name: str) -> bool:
    """Confirm *primary* is a valid session checkpoint belonging to *session_dir_name*."""
    try:
        _raw, envelope = read_session_envelope(primary)
    except OSError, ValueError, RecursionError:
        return False
    checked = validated_checkpoint(envelope)
    if checked is None:
        return False
    session_id = checked["meta"].get("session_id")
    return isinstance(session_id, str) and bool(session_id) and session_short_id(session_id) == session_dir_name


def _open_verified_dir_fd(directory: Path, expected_identity: tuple[int, int]) -> int | None:
    """Open *directory* with ``O_DIRECTORY | O_NOFOLLOW`` on POSIX and verify its ``(st_dev, st_ino)``."""
    flags = (
        getattr(os, "O_RDONLY", 0)
        | getattr(os, "O_DIRECTORY", 0)
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_CLOEXEC", 0)
    )
    try:
        fd = os.open(directory, flags)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISDIR(st.st_mode) or (st.st_dev, st.st_ino) != expected_identity:
            os.close(fd)
            return None
        return fd
    except OSError:
        with contextlib.suppress(OSError):
            os.close(fd)
        return None


def _unlink_batch(
    mutations_dir: Path,
    mutations_identity: tuple[int, int],
    batch: list[tuple[str, Path, tuple[int, ...]]],
    *,
    deadline: float = float("inf"),
) -> int | None:
    """Return the processed prefix length, or None if the verified batch cannot continue.

    A slow system call can exceed the slice. Check between files so such a
    call cannot cause more deletions under the same lock.
    """
    if sys.platform != "win32" and hasattr(os, "O_DIRECTORY") and hasattr(os, "O_NOFOLLOW"):
        dir_fd = _open_verified_dir_fd(mutations_dir, mutations_identity)
        if dir_fd is None:
            return None
        try:
            for index, (name, _path, expected_sig) in enumerate(batch):
                if index and time.monotonic() >= deadline:
                    return index
                try:
                    st = os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
                except OSError:
                    return None
                if not stat.S_ISREG(st.st_mode) or _stat_signature(st) != expected_sig:
                    return None
                if st.st_uid != os.geteuid():
                    return None
                try:
                    os.unlink(name, dir_fd=dir_fd)
                except FileNotFoundError:
                    continue
                except OSError:
                    logger.debug("Failed to prune mutation blob %s/%s", mutations_dir, name, exc_info=True)
                    return None
            return len(batch)
        finally:
            with contextlib.suppress(OSError):
                os.close(dir_fd)

    try:
        cur_st = os.lstat(mutations_dir)
    except OSError:
        return None
    if not stat.S_ISDIR(cur_st.st_mode) or _is_link_dir(mutations_dir, entry=cur_st):
        return None
    if (cur_st.st_dev, cur_st.st_ino) != mutations_identity:
        return None
    for index, (_name, path, expected_sig) in enumerate(batch):
        if index and time.monotonic() >= deadline:
            return index
        if _regular_file_signature(path) != expected_sig:
            return None
        if (
            not secure_unlink_owner_verified(
                path, expected_signature=expected_sig, verify_owner=(sys.platform != "win32")
            )
            and path.exists()
        ):
            logger.debug("Failed to prune mutation blob %s", path)
            return None
    return len(batch)


def delete_idle_mutation_blobs(
    sessions_dir: Path,
    max_idle_days: int,
    *,
    verify_root: Callable[[], bool] | None = None,
) -> None:
    """Delete ``mutations/`` file-backup blobs for sessions unused for *max_idle_days*.

    Conversation history, ``session.json``, ``snapshots/``, trajectories, and
    non-blob files are never touched. Any active, recently touched, linked,
    unidentified, or unreadable session is skipped without error.
    """
    if max_idle_days <= 0:
        return
    try:
        seconds = float(max_idle_days) * 86400.0
    except OverflowError:
        return
    now = time.time()
    if seconds >= now:
        return
    cutoff = now - seconds
    try:
        entries = list(sessions_dir.iterdir())
    except OSError:
        return
    for session_dir in entries:
        if verify_root is not None and not verify_root():
            return
        if session_dir.name.startswith(".") or _is_link_dir(session_dir) or not session_dir.is_dir():
            continue
        try:
            _delete_idle_session_mutations(session_dir, cutoff, verify_root=verify_root)
        except Exception:
            logger.debug("Skipping idle mutation cleanup for %s", session_dir, exc_info=True)


def _delete_idle_session_mutations(
    session_dir: Path,
    cutoff: float,
    *,
    verify_root: Callable[[], bool] | None = None,
) -> None:
    mutations_dir = session_dir / "mutations"
    try:
        mut_st = os.lstat(mutations_dir)
    except OSError:
        return
    # Do not check mutations_dir.st_mtime >= cutoff: an interrupted earlier batch
    # updates the directory mtime when unlinking blobs, and every blob is checked below.
    if not stat.S_ISDIR(mut_st.st_mode) or _is_link_dir(mutations_dir, entry=mut_st):
        return
    mutations_identity = (mut_st.st_dev, mut_st.st_ino)

    primary = session_dir / SESSION_FILE_NAME
    recovery = session_dir / SESSION_RECOVERY_FILE_NAME
    owner = session_active_owner_path(session_dir.parent, session_dir.name, follow_session_links=False)
    workflows_dir = session_dir / "workflows"

    primary_info = _regular_file_info(primary)
    if primary_info is None or primary_info[1] >= cutoff:
        return
    primary_sig = primary_info[0]

    def recently_used(*, scan_workflows: bool = True) -> bool:
        try:
            if os.lstat(session_dir).st_mtime >= cutoff:
                return True
        except OSError:
            return True
        if _regular_file_signature(primary) != primary_sig:
            return True
        try:
            owner_st = os.lstat(owner)
        except OSError as exc:
            if exc.errno != errno.ENOENT:
                return True
        else:
            if not stat.S_ISREG(owner_st.st_mode) or owner_st.st_mtime >= cutoff:
                return True
        return (
            _dir_or_children_recent(workflows_dir, cutoff)
            if scan_workflows
            else _dir_itself_recent(workflows_dir, cutoff)
        )

    if recently_used() or not _recovery_is_absent(recovery):
        return

    planned: list[tuple[str, Path, tuple[int, ...]]] = []
    try:
        with os.scandir(mutations_dir) as it:
            for entry in it:
                if not _is_blob_filename(entry.name):
                    continue
                path = Path(entry.path)
                info = _regular_file_info(path)
                if info is None or info[1] >= cutoff:
                    return
                planned.append((entry.name, path, info[0]))
    except OSError:
        return
    if not planned:
        return

    if not _session_envelope_matches_dir(primary, session_dir.name):
        return

    active = session_active_lock_path(session_dir.parent, session_dir.name, follow_session_links=False)
    write = session_write_lock_path(session_dir.parent, session_dir.name, follow_session_links=False)
    _ensure_lock_parent(active)

    def lock_state_changed() -> bool:
        # Keep lock-held checks O(1) (no directory walks inside FileLock).
        return (
            (verify_root is not None and not verify_root())
            or _is_link_dir(session_dir)
            or _is_link_dir(mutations_dir)
            or recently_used(scan_workflows=False)
            or not _recovery_is_absent(recovery)
        )

    # Quick non-blocking lock probe before reading blob contents so an actively
    # open session incurs zero SHA-256 disk I/O.
    try:
        with FileLock(active, timeout=0), FileLock(write, timeout=0):
            if lock_state_changed():
                return
    except TimeoutError:
        return

    for offset in range(0, len(planned), _IDLE_DELETE_BATCH_SIZE):
        raw_batch = planned[offset : offset + _IDLE_DELETE_BATCH_SIZE]
        # Verify SHA-256 blob identity outside the session locks so large blobs
        # never extend lock hold time past interactive session-open timeouts.
        verified_batch = [
            (name, path, sig) for name, path, sig in raw_batch if _blob_content_matches_name(path, name, sig)
        ]
        consumed = 0
        while consumed < len(verified_batch):
            started = time.monotonic()
            try:
                with FileLock(active, timeout=0), FileLock(write, timeout=0):
                    if lock_state_changed():
                        return
                    processed = _unlink_batch(
                        mutations_dir,
                        mutations_identity,
                        verified_batch[consumed:],
                        deadline=started + _IDLE_DELETE_LOCK_SLICE_SECONDS,
                    )
                    if processed is None:
                        return
                    consumed += processed
            except TimeoutError:
                return
            if consumed < len(verified_batch) or offset + _IDLE_DELETE_BATCH_SIZE < len(planned):
                # Give interactive opens time to acquire the lock before the next slice.
                time.sleep(max(_IDLE_DELETE_PAUSE_SECONDS, time.monotonic() - started))
