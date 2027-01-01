# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Session migration — copy sessions between two session roots.

Pure filesystem service with no UI dependency: :func:`plan_session_migration`
enumerates what a source root holds and :func:`run_session_migration` copies
each session into the destination root under the same locks the store uses,
never deleting from the source and never overwriting an existing destination.
"""

from __future__ import annotations

import contextlib
import errno
import logging
import os
import shutil
import stat
import sys
import tempfile
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO

from chrys.foundation.errors import format_exception_log_summary, redact_single_line_log_text
from chrys.foundation.platform import get_platform
from chrys.foundation.platform.files import (
    SecureFileError,
    secure_open_owner_only_append,
    secure_open_regular_binary,
    strip_inherited_acl,
    strip_inherited_directory_acl,
    verify_owner_only_fd,
)
from chrys.foundation.util.lock import FileLock
from chrys.service.state._fork_spills import spill_copy_function
from chrys.service.state.store import (
    RAW_HTTP_LOG_FILE_NAME,
    legacy_session_files,
    make_junction_dropping_ignore,
    session_active_lock_path,
    session_dir_candidates,
    session_write_lock_path,
)
from chrys.service.tools.session_artifacts import reharden_document_image_artifacts

logger = logging.getLogger(__name__)

# Per-session wait for the source/destination write locks. Longer than a
# single envelope write, far shorter than the store's own writer timeout so a
# busy session is reported instead of stalling the whole migration.
MIGRATION_WRITE_LOCK_TIMEOUT_SECONDS = 2.0

_LINKED_ENTRY_REASON = "linked entry"
_SOURCE_CHANGED_REASON = "source changed since planning"
# Flags under which even a file's owner cannot change its mode (macOS).
_LOCK_FLAGS = stat.UF_IMMUTABLE | stat.UF_APPEND | stat.SF_IMMUTABLE | stat.SF_APPEND
# How a filesystem that cannot store a file mode refuses to change it.
_MODE_REFUSED_ERRNOS = frozenset({errno.EPERM, errno.ENOTSUP, errno.EOPNOTSUPP, errno.ENOSYS})


class SessionMigrationError(ValueError):
    """Raised when the source/destination pair cannot be migrated at all."""


@dataclass(frozen=True, slots=True)
class MigrationItem:
    """One session the planner intends to copy."""

    session_id: str
    """Short id: the session folder name or the legacy file stem."""
    source: Path
    """Session folder or legacy flat ``<short>.json`` file under the source root."""
    destination: Path
    """``<destination root>/<name>`` — same folder or file name as the source."""
    legacy_file: bool
    already_present: bool
    """The destination path already existed at plan time (never overwritten)."""


@dataclass(frozen=True, slots=True)
class MigrationPlan:
    source_dir: Path
    destination_dir: Path
    items: tuple[MigrationItem, ...]
    rejected: tuple[tuple[Path, str], ...]
    """Entries the planner refuses to copy: ``(path, reason)``."""


@dataclass(frozen=True, slots=True)
class MigrationReport:
    copied: tuple[str, ...]
    skipped_present: tuple[str, ...]
    skipped_active: tuple[str, ...]
    skipped_busy: tuple[str, ...]
    failed: tuple[tuple[Path, str], ...]
    """``(path, reason)`` — planner rejections first, then per-session copy failures."""


def _canonical_key(path: Path) -> Path:
    """Best-effort canonical form for same/ancestor comparisons (missing paths allowed)."""
    try:
        resolved = path.resolve()
    except OSError:
        resolved = path.absolute()
    return Path(os.path.normcase(str(resolved)))


def _same_directory(left: Path, right: Path) -> bool:
    """Whether two existing paths name one directory (device/inode identity)."""
    try:
        return os.path.samefile(left, right)
    except OSError:
        return False


def _existing_ancestor_names(path: Path, other: Path) -> bool:
    """Whether an existing strict ancestor of *path* is the directory *other*.

    String comparison misses case-insensitive volumes (macOS APFS: ``resolve``
    keeps the caller's casing and ``normcase`` is a no-op there), so the parts
    that exist on disk are compared by filesystem identity instead. *path* may
    not exist yet; only ancestors that do are consulted.
    """
    if not other.exists():
        return False
    return any(ancestor.exists() and _same_directory(ancestor, other) for ancestor in path.absolute().parents)


def _is_linked_root(path: Path) -> bool:
    """Whether the candidate root itself is a symlink or an NT junction."""
    return path.is_symlink() or os.path.isjunction(path)


def plan_session_migration(source_dir: Path, destination_dir: Path) -> MigrationPlan:
    """Enumerate the sessions under *source_dir* to copy into *destination_dir*.

    Validates the root pair first (nothing is created on disk): the roots
    must differ and neither may contain the other, and the source must be an
    existing directory. The destination may not exist yet. Candidate roots
    that are links (symlink/junction) and legacy candidates that are not
    plain regular files land in :attr:`MigrationPlan.rejected`.
    """
    source = Path(source_dir)
    destination = Path(destination_dir)
    source_key = _canonical_key(source)
    destination_key = _canonical_key(destination)
    if source_key == destination_key or (
        source.exists() and destination.exists() and _same_directory(source, destination)
    ):
        raise SessionMigrationError(f"Source and destination are the same directory: {source}")
    if source_key in destination_key.parents or _existing_ancestor_names(destination, source):
        raise SessionMigrationError(f"Destination {destination} lies inside source {source}")
    if destination_key in source_key.parents or _existing_ancestor_names(source, destination):
        raise SessionMigrationError(f"Source {source} lies inside destination {destination}")
    if not source.is_dir():
        raise SessionMigrationError(f"Source is not a directory: {source}")

    items: list[MigrationItem] = []
    rejected: list[tuple[Path, str]] = []

    for candidate in session_dir_candidates(source):
        if _is_linked_root(candidate):
            rejected.append((candidate, _LINKED_ENTRY_REASON))
            continue
        target = destination / candidate.name
        items.append(
            MigrationItem(
                session_id=candidate.name,
                source=candidate,
                destination=target,
                legacy_file=False,
                already_present=os.path.lexists(target),
            )
        )

    for legacy in legacy_session_files(source):
        try:
            mode = os.lstat(legacy).st_mode
        except OSError as exc:
            rejected.append((legacy, str(exc)))
            continue
        if stat.S_ISDIR(mode):
            # A real directory that merely ends in ``.json`` is judged as a
            # session folder above, never as a flat file.
            continue
        if legacy.is_symlink() or not stat.S_ISREG(mode):
            rejected.append((legacy, _LINKED_ENTRY_REASON))
            continue
        target = destination / legacy.name
        items.append(
            MigrationItem(
                session_id=legacy.stem,
                source=legacy,
                destination=target,
                legacy_file=True,
                already_present=os.path.lexists(target),
            )
        )

    return MigrationPlan(
        source_dir=source,
        destination_dir=destination,
        items=tuple(items),
        rejected=tuple(rejected),
    )


def _raw_log_identity(info: os.stat_result) -> tuple[int, int, int, int, int, int]:
    return (
        info.st_dev,
        info.st_ino,
        info.st_size,
        info.st_mtime_ns,
        info.st_ctime_ns,
        info.st_mode,
    )


def _copy_session_dir(item: MigrationItem) -> None:
    """Copy a session folder via an exclusively created partial dir, then rename into place.

    The partial comes from ``mkdtemp`` (random dot-prefixed name, created by
    us), so nothing pre-existing at a predictable path is ever removed or
    written through; ``copystat`` at the end of the copy restores the source
    folder's own mode over the temporary directory's. Until then the partial
    is 0700, so no copied file is readable by others before its mode is
    narrowed. The partial drops any ACL it inherited from the destination
    before the copy (macOS), so nothing copied into it inherits one either.
    """
    partial = Path(tempfile.mkdtemp(prefix=f".partial-{item.session_id}-", dir=item.destination.parent))
    try:
        strip_inherited_directory_acl(partial)
        # Stream raw HTTP logs directly into the writable 0700 partial directory BEFORE
        # copytree runs copystat (which may restore a 0500 mode on the directory), and
        # exclude every root-level case variant of the reserved raw-log filename from
        # copytree so symlinks or post-scan entries never bypass owner-only creation.
        partial_resolved = partial.resolve()
        staged_raw_identities: dict[str, tuple[int, int, int, int, int, int]] = {}
        for entry in item.source.iterdir():
            if entry.name.casefold() != RAW_HTTP_LOG_FILE_NAME.casefold():
                continue
            if staged_raw_identities:
                first = next(iter(staged_raw_identities))
                raise SecureFileError(
                    f"Conflicting raw HTTP log filenames in source session {item.session_id!r} "
                    f"({first!r} and {entry.name!r}); remove or rename the duplicate file before migrating."
                )
            if entry.is_symlink() or not entry.is_file():
                raise SecureFileError(
                    f"Refusing to migrate non-regular raw HTTP log {entry.name!r}; "
                    "remove or replace the link before migrating."
                )
            # Capture always appends to the canonical spelling on the destination.
            migrated_raw_log = partial_resolved / RAW_HTTP_LOG_FILE_NAME
            with secure_open_regular_binary(entry) as src_fh:
                src_stat = os.fstat(src_fh.fileno())
                try:
                    handle = secure_open_owner_only_append(migrated_raw_log)
                except OSError as exc:
                    raise SecureFileError(
                        f"Could not create an owner-only raw HTTP log {entry.name!r} at the destination: "
                        f"{str(exc).rstrip('.')}. "
                        "Resolve the reported error or choose a destination that supports owner-only file permissions."
                    ) from exc
                fd = handle.fd
                try:
                    if not handle.created:
                        raise SecureFileError(
                            f"Conflicting raw HTTP log filename {entry.name!r} at the destination for "
                            f"session {item.session_id!r}; remove or rename the duplicate file before migrating."
                        )
                    with os.fdopen(fd, "ab") as dst_fh:
                        fd = -1
                        shutil.copyfileobj(src_fh, dst_fh)
                        dst_fh.flush()
                        if sys.platform != "win32":
                            with contextlib.suppress(OSError):
                                os.utime(dst_fh.fileno(), ns=(src_stat.st_atime_ns, src_stat.st_mtime_ns))
                            # Keep the old owner's mode without restoring group or other access.
                            owner_mode = stat.S_IMODE(src_stat.st_mode) & 0o700
                            dst_fd = dst_fh.fileno()
                            if owner_mode != stat.S_IMODE(os.fstat(dst_fd).st_mode):
                                os.fchmod(dst_fd, owner_mode)
                                # Some filesystems report a fixed owner-only mode. The log's
                                # owner read/write permissions must still match the source.
                                if (owner_mode ^ os.fstat(dst_fd).st_mode) & 0o600:
                                    raise SecureFileError("The destination could not preserve the raw HTTP log's mode.")
                            verify_owner_only_fd(dst_fd)
                    if sys.platform == "win32":
                        with contextlib.suppress(OSError):
                            os.utime(migrated_raw_log, ns=(src_stat.st_atime_ns, src_stat.st_mtime_ns))
                        # Windows chmod only updates the read-only attribute and leaves the verified DACL in place.
                        if not src_stat.st_mode & stat.S_IWRITE:
                            os.chmod(migrated_raw_log, stat.S_IREAD, follow_symlinks=False)
                    elif sys.platform == "darwin":
                        keep_flags = src_stat.st_flags & (_LOCK_FLAGS | stat.UF_HIDDEN | stat.UF_NODUMP)
                        if keep_flags:
                            try:
                                os.chflags(migrated_raw_log, keep_flags, follow_symlinks=False)
                            except OSError as exc:
                                if exc.errno not in {errno.ENOTSUP, errno.EOPNOTSUPP}:
                                    raise
                                # Some volumes cannot store display flags. A source lock
                                # still has to be preserved or the migration must fail.
                                lock_flags = keep_flags & _LOCK_FLAGS
                                if lock_flags:
                                    os.chflags(migrated_raw_log, lock_flags, follow_symlinks=False)
                finally:
                    if fd >= 0:
                        os.close(fd)
            staged_raw_identities[entry.name] = _raw_log_identity(src_stat)

        source_root_key = os.path.normcase(os.path.abspath(item.source))
        drop_junctions = make_junction_dropping_ignore()

        def _migration_ignore(path: str, names: list[str]) -> set[str]:
            excluded = drop_junctions(path, names)
            if os.path.normcase(os.path.abspath(path)) == source_root_key:
                for name in names:
                    if name.casefold() == RAW_HTTP_LOG_FILE_NAME.casefold():
                        if name not in staged_raw_identities:
                            raise SecureFileError(
                                f"Raw HTTP log {name!r} appeared during migration of session {item.session_id!r}; retry."
                            )
                        excluded.add(name)
            return excluded

        # Owner-only writes must match the handle's final path, including
        # spill files created during the copy under an aliased parent.
        shutil.copytree(
            item.source,
            partial_resolved,
            symlinks=True,
            ignore=_migration_ignore,
            copy_function=spill_copy_function(item.source, _copy_file_privately, legacy_import=True),
            dirs_exist_ok=True,
        )
        reharden_document_image_artifacts(item.source, partial_resolved, legacy_import=True)
        # Revalidate the complete root raw-log inventory and identities right before publication
        # so late additions or same-name replacements during copytree/rehardening never publish stale data.
        current_raw_names: set[str] = set()
        for entry in item.source.iterdir():
            if entry.name.casefold() != RAW_HTTP_LOG_FILE_NAME.casefold():
                continue
            current_raw_names.add(entry.name)
            expected_identity = staged_raw_identities.get(entry.name)
            if expected_identity is None:
                raise SecureFileError(
                    f"Raw HTTP log {entry.name!r} appeared during migration of session {item.session_id!r}; retry."
                )
            try:
                # Compare two no-follow opens using fstat. On Windows, lstat's
                # ctime is creation time for compatibility, whereas fstat's
                # ctime is the metadata change time.
                with secure_open_regular_binary(entry) as current:
                    current_identity = _raw_log_identity(os.fstat(current.fileno()))
            except OSError as exc:
                raise SecureFileError(
                    f"Raw HTTP log {entry.name!r} changed during migration of session {item.session_id!r}; retry."
                ) from exc
            if current_identity != expected_identity:
                raise SecureFileError(
                    f"Raw HTTP log {entry.name!r} changed during migration of session {item.session_id!r}; retry."
                )
        if current_raw_names != set(staged_raw_identities):
            raise SecureFileError(
                f"Raw HTTP log inventory changed during migration of session {item.session_id!r}; retry."
            )
        os.replace(partial, item.destination)
    finally:
        if os.path.lexists(partial):
            _remove_partial_dir(partial)


def _copy_file_privately(source: str, destination: str) -> str:
    """``copy2`` whose copy is never readable by other users on POSIX.

    The session store writes its files 0600, but an older release may have
    left them 0644: the copy keeps the source's content, timestamps, owner
    bits and flags, never group or other access.
    """
    shutil.copy2(source, destination)
    if not get_platform().is_windows:
        _narrow_to_owner(destination)
    return destination


def _narrow_to_owner(path: str) -> None:
    """Drop group and other access from the file *path*, keeping its flags.

    ``copy2`` copies a macOS lock (``chflags uchg``) after the mode, and a
    locked file refuses even its owner's chmod: the lock is lifted while the
    mode narrows and put back after, and a lock that cannot be lifted fails
    the copy. A filesystem that cannot store the mode (exFAT, FAT, some
    network shares) refuses the chmod itself; the copy then keeps whatever
    mode it reports, as the store's own saves do there.
    """
    info = os.stat(path)
    mode = stat.S_IMODE(info.st_mode)
    if not mode & 0o077:
        return
    locks = 0
    if sys.platform == "darwin":
        locks = info.st_flags & _LOCK_FLAGS
        if locks:
            os.chflags(path, info.st_flags & ~locks)
    try:
        os.chmod(path, mode & ~0o077)
    except OSError as exc:
        if exc.errno not in _MODE_REFUSED_ERRNOS:
            raise
    if sys.platform == "darwin" and locks:
        os.chflags(path, info.st_flags)


def _remove_partial_dir(partial: Path) -> None:
    """Remove as much of *partial* as possible, logging it when anything is left.

    One undeletable entry (a handle held open on Windows) must not stop the
    removal of every other copied file, so errors are collected, not raised.
    Read-only modes restored by ``copytree`` (such as ``0o500`` on archived
    sessions) are temporarily relaxed on the owned staging tree before retrying.
    """
    failures: list[BaseException] = []
    partial_root = os.path.abspath(partial)

    def _make_owner_writable(target: str) -> None:
        try:
            st = os.lstat(target)
        except OSError:
            return
        if stat.S_ISLNK(st.st_mode) or os.path.isjunction(target):
            return
        if sys.platform == "darwin":
            locks = st.st_flags & _LOCK_FLAGS
            if locks:
                with contextlib.suppress(OSError):
                    os.chflags(target, st.st_flags & ~locks)
        new_mode = (
            (stat.S_IMODE(st.st_mode) | 0o700) if stat.S_ISDIR(st.st_mode) else (stat.S_IMODE(st.st_mode) | 0o600)
        )
        with contextlib.suppress(OSError):
            os.chmod(target, new_mode)

    def _record_and_relax(_function: Callable[..., object], path: str | None, exc: BaseException) -> None:
        failures.append(exc)
        # The path-based rmtree implementation may forward an absent OSError filename.
        if isinstance(exc, PermissionError) and path is not None:
            _make_owner_writable(path)
            parent = os.path.dirname(os.path.abspath(path))
            if parent == partial_root or parent.startswith(partial_root + os.sep):
                _make_owner_writable(parent)

    _make_owner_writable(partial_root)
    for root, dirs, _files in os.walk(partial_root, topdown=True, followlinks=False):
        # os.walk's symlink check does not prune Windows junctions.
        dirs[:] = [dirname for dirname in dirs if not os.path.isjunction(os.path.join(root, dirname))]
        for dirname in dirs:
            _make_owner_writable(os.path.join(root, dirname))
    shutil.rmtree(partial, onexc=_record_and_relax)
    if any(isinstance(exc, PermissionError) for exc in failures) and os.path.lexists(partial):
        # rmtree owns its traversal and descriptors. Retry the remaining tree once.
        failures.clear()
        shutil.rmtree(partial, onexc=lambda _function, _path, exc: failures.append(exc))
    if failures and os.path.lexists(partial):
        logger.warning(
            "Unable to remove partial session directory %s; it may contain session data: %s",
            redact_single_line_log_text(str(partial)),
            format_exception_log_summary(failures[0]),
        )


def _source_changed_reason(item: MigrationItem) -> str | None:
    """Why *item*'s source no longer is what the plan saw, or ``None`` if it still is.

    The plan filtered links and non-sessions, but the copy runs later — after
    the user confirmed the dialog and the locks were taken — so the entry is
    inspected again with ``lstat`` (never following) right before it is read.
    """
    try:
        mode = os.lstat(item.source).st_mode
    except OSError as exc:
        return str(exc)
    # An NT junction reads as a plain directory to ``lstat``: ask for it by name.
    if stat.S_ISLNK(mode) or os.path.isjunction(item.source):
        return _LINKED_ENTRY_REASON
    if item.legacy_file and not stat.S_ISREG(mode):
        return _SOURCE_CHANGED_REASON
    if not item.legacy_file and not stat.S_ISDIR(mode):
        return _SOURCE_CHANGED_REASON
    return None


def _open_source_file(path: Path) -> BinaryIO:
    """Open the leaf without following it; translate stale-source failures."""
    try:
        return secure_open_regular_binary(path)
    except OSError as exc:
        if exc.errno == errno.ELOOP or path.is_symlink() or os.path.isjunction(path):
            raise OSError(_LINKED_ENTRY_REASON) from exc
        if exc.errno in {errno.ENOENT, errno.ENOTDIR}:
            raise OSError(_SOURCE_CHANGED_REASON) from exc
        # Anything else (a permission error, a device that went away) is
        # reported as the system put it: the lstat re-check already found the
        # entry unchanged.
        raise


def _copy_legacy_file(item: MigrationItem) -> None:
    """Copy a legacy flat session file via an exclusively created partial, then rename into place.

    The partial is created by ``mkstemp`` (random name, ``O_EXCL``, 0600 on
    POSIX — the same private mode the session store writes with) and written
    through its descriptor, so a pre-planted path can neither be followed nor
    overwritten. Any ACL the destination passes on is stripped before the
    content is written (macOS). The copy keeps the source's timestamps, never
    its broader mode; nothing verifies the mode afterwards, so filesystems that
    cannot store it (exFAT, FAT, some network shares) still migrate, as they
    still save.
    """
    fd, name = tempfile.mkstemp(prefix=f"{item.destination.name}.partial-", dir=item.destination.parent)
    partial = Path(name)
    try:
        with os.fdopen(fd, "wb") as out, _open_source_file(item.source) as src:
            strip_inherited_acl(out.fileno())
            shutil.copyfileobj(src, out)
            source_stat = os.fstat(src.fileno())
        os.utime(partial, ns=(source_stat.st_atime_ns, source_stat.st_mtime_ns))
        os.replace(partial, item.destination)
    finally:
        try:
            partial.unlink()
        except FileNotFoundError:
            pass  # Successful replacement already consumed the partial.
        except OSError as exc:
            # Preserve the original copy failure while making sensitive
            # leftovers visible; never sweep other migrations' partials.
            logger.warning(
                "Unable to remove partial session file %s; it may contain session data: %s",
                redact_single_line_log_text(str(partial)),
                format_exception_log_summary(exc),
            )


def run_session_migration(plan: MigrationPlan) -> MigrationReport:
    """Copy every planned session; blocking, meant to run in a worker thread.

    Per session: an already-present destination is skipped without locking;
    the source active lock is taken non-blocking (held by a live session →
    ``skipped_active``) and HELD through the copy; the source and destination
    write locks are taken with a short timeout (``skipped_busy``); the source
    entry is re-checked with ``lstat`` (swapped for a link → ``failed``); the
    copy lands in a partial path and is renamed into place. A failing session is
    reported and never stops the others. The source is never modified beyond
    ensuring its ``.locks`` folder exists.
    """
    source_root = plan.source_dir
    destination_root = plan.destination_dir
    (source_root / ".locks").mkdir(parents=True, exist_ok=True)
    (destination_root / ".locks").mkdir(parents=True, exist_ok=True)

    copied: list[str] = []
    skipped_present: list[str] = []
    skipped_active: list[str] = []
    skipped_busy: list[str] = []
    failed: list[tuple[Path, str]] = list(plan.rejected)

    for item in plan.items:
        if item.already_present or os.path.lexists(item.destination):
            skipped_present.append(item.session_id)
            continue
        with contextlib.ExitStack() as locks:
            # This copy accepts only direct entries. Lock the planned names even
            # if a session folder was replaced by a link before validation below.
            # ``TimeoutError`` is an ``OSError``: the timeout branches must come
            # first. Any other failure to take a lock (an unwritable ``.locks``
            # folder, a lock path occupied by a directory or a symlink) is
            # that session's failure, not the migration's.
            try:
                locks.enter_context(
                    FileLock(
                        session_active_lock_path(source_root, item.session_id, follow_session_links=False), timeout=0
                    )
                )
            except TimeoutError:
                skipped_active.append(item.session_id)
                continue
            except OSError as exc:
                failed.append((item.source, str(exc)))
                continue
            try:
                locks.enter_context(
                    FileLock(
                        session_write_lock_path(source_root, item.session_id, follow_session_links=False),
                        timeout=MIGRATION_WRITE_LOCK_TIMEOUT_SECONDS,
                    )
                )
                locks.enter_context(
                    FileLock(
                        session_write_lock_path(destination_root, item.session_id, follow_session_links=False),
                        timeout=MIGRATION_WRITE_LOCK_TIMEOUT_SECONDS,
                    )
                )
            except TimeoutError:
                skipped_busy.append(item.session_id)
                continue
            except OSError as exc:
                failed.append((item.source, str(exc)))
                continue
            # Another migration may have landed the same session while this
            # one waited for the destination lock; never overwrite it.
            if os.path.lexists(item.destination):
                skipped_present.append(item.session_id)
                continue
            # The entry may have been swapped for a link since the plan looked.
            reason = _source_changed_reason(item)
            if reason is not None:
                failed.append((item.source, reason))
                continue
            try:
                if item.legacy_file:
                    _copy_legacy_file(item)
                else:
                    _copy_session_dir(item)
            except Exception as exc:
                failed.append((item.source, str(exc)))
            else:
                copied.append(item.session_id)

    return MigrationReport(
        copied=tuple(copied),
        skipped_present=tuple(skipped_present),
        skipped_active=tuple(skipped_active),
        skipped_busy=tuple(skipped_busy),
        failed=tuple(failed),
    )
