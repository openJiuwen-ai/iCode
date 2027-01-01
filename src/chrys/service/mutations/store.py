# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""SnapshotStore — content-addressable blob persistence for file snapshots.

Stores original file content blobs under the session directory, keyed
by SHA-256 hash.  Identical files (across different turns or paths)
share storage automatically.

Blob writes are gated by a :class:`SnapshotPolicy` — oversized or
binary (non-text) file contents are not backed up.  The mutation
metadata is still recorded upstream; only the content blob is withheld
(marked via :class:`SnapshotSkipReason`).

Layout::

    {session_dir}/mutations/{sha256_hex}
"""

from __future__ import annotations

import contextlib
import errno
import hashlib
import json
import logging
import os
import shutil
import stat
import sys
import uuid
from dataclasses import dataclass, replace
from enum import Enum, auto
from pathlib import Path
from typing import TYPE_CHECKING, Final, NamedTuple

from chrys.foundation import guard
from chrys.foundation.platform import get_platform
from chrys.foundation.platform.files import (
    atomic_write_owner_only_bytes,
    create_owner_only_directory,
    fsync_directory,
    publish_file_no_replace,
    replace_with_retry,
    secure_open_owner_only_binary,
    secure_open_regular_binary,
    validate_link_free_parent,
)
from chrys.foundation.text.encoding import EncodingDetector
from chrys.service.mutations.path_identity import (
    parent_chain,
    recreate_parents,
    restore_parent_unchanged,
    with_recreated,
)
from chrys.service.mutations.types import (
    ROLLBACK_EDITED_LATER,
    FileSnapshot,
    RestoreOutcome,
    RestoreResult,
    SnapshotSkipReason,
)

if TYPE_CHECKING:
    from collections.abc import Callable
    from typing import Any

    from chrys.foundation.config.settings import Settings

logger = logging.getLogger(__name__)

DEFAULT_MAX_SNAPSHOT_FILE_BYTES: Final[int] = 50 * 1024 * 1024
"""Default per-file cap (50 MiB) on mutation backup blobs."""


def on_disk_link_kind(path: str) -> bool | None:
    """The file-vs-directory kind of the link *itself*, where links are typed.

    Windows reparse points carry the kind (dangling links included);
    POSIX links are untyped, so there is nothing to report — ``None``,
    never a value inferred from the current target.
    """
    try:
        st = os.lstat(path)
    except OSError:
        return None
    attrs = getattr(st, "st_file_attributes", None)
    if attrs is None:
        return None
    return bool(attrs & stat.FILE_ATTRIBUTE_DIRECTORY)


def link_targets_directory(path: str) -> bool:
    """Whether ``path`` is a symlink of the directory kind.

    Windows types the link itself (``FILE_ATTRIBUTE_DIRECTORY`` on the
    reparse point, present even when the link dangles) and demands the
    same answer back at creation time.  POSIX links are untyped, so the
    fallback consults the resolved target — a dangling link reads as
    False there, which is harmless because POSIX creation ignores the
    flag entirely.
    """
    if not os.path.islink(path):
        return False
    kind = on_disk_link_kind(path)
    if kind is not None:
        return kind
    return os.path.isdir(path)


def link_target_kind(link_path: str, target_text: str) -> bool | None:
    """Best-effort file-vs-directory kind of a link's *target text*.

    Anchors a relative target at the link's parent (the way the platform
    resolves it) and reports what sits there now: True for a directory,
    False for any other entry, None when the destination is absent — the
    kind is then unprovable and must not be asserted either way.
    """
    resolved = target_text if os.path.isabs(target_text) else os.path.join(os.path.dirname(link_path), target_text)
    if os.path.isdir(resolved):
        return True
    if os.path.lexists(resolved):
        return False
    return None


@dataclass(frozen=True)
class SnapshotPolicy:
    """Decides which file contents may be persisted as backup blobs.

    Applied by :class:`SnapshotStore` at every blob-write entry point,
    so all mutation sources (file tools, shell scan, git calibration)
    are gated uniformly.  Skipped files keep their mutation *records*;
    they just have no content backup (no diff rendering, no rollback
    restore for that side).
    """

    max_file_bytes: int = DEFAULT_MAX_SNAPSHOT_FILE_BYTES
    """Per-file size cap in bytes.  ``<= 0`` disables the size cap."""

    skip_binary: bool = True
    """Whether binary (non-text) file contents are excluded from backup."""

    @classmethod
    def from_settings(cls, settings: Settings) -> SnapshotPolicy:
        """Build the policy from application :class:`Settings`."""
        return cls(
            max_file_bytes=settings.mutation_snapshot_max_file_mb * 1024 * 1024,
            skip_binary=settings.mutation_snapshot_skip_binary,
        )

    def classify_size(self, size: int) -> SnapshotSkipReason | None:
        """Size-only gate — usable from a bare ``stat`` before any read."""
        if self.max_file_bytes > 0 and size > self.max_file_bytes:
            return SnapshotSkipReason.TOO_LARGE
        return None

    def classify_sample(self, sample: bytes) -> SnapshotSkipReason | None:
        """Content gate on an in-memory sample (prefix is sufficient)."""
        if self.skip_binary and EncodingDetector.looks_binary(sample):
            return SnapshotSkipReason.BINARY
        return None

    def classify_data(self, data: bytes) -> SnapshotSkipReason | None:
        """Full gate for content already held in memory."""
        return self.classify_size(len(data)) or self.classify_sample(data)


@dataclass(frozen=True)
class BlobSaveResult:
    """Outcome of a blob-write attempt.

    ``content_hash`` is ``None`` when nothing was persisted — either the
    file was confirmed missing (``skip_reason`` is ``None`` too), or the
    content was withheld/unreadable (``skip_reason`` says why).
    """

    content_hash: str | None
    skip_reason: SnapshotSkipReason | None = None
    is_symlink: bool = False
    revision: tuple[int, ...] = ()


def shared_names(path: str, entry: os.stat_result) -> list[bytes] | None:
    """Certify a complete set of sibling links, or require an independent replacement."""
    if not entry.st_ino or not 1 < entry.st_nlink <= 500:
        return None
    names = []
    try:
        with os.scandir(os.path.dirname(path)) as siblings:
            for index, sibling in enumerate(siblings):
                if index >= 4096:
                    return None
                if sibling.inode() == entry.st_ino:
                    candidate = sibling.stat(follow_symlinks=False)
                    if os.path.samestat(candidate, entry):
                        names.append(os.fsencode(sibling.name))
                        if len(names) == entry.st_nlink:
                            return sorted(names)
    except OSError:
        return None
    return None


def shared_names_digest(names: list[bytes]) -> str:
    return hashlib.sha256(b"\0".join(sorted(names))).hexdigest()


def _shared_names_hash(path: str, entry: os.stat_result) -> str | None:
    names = shared_names(path, entry)
    return shared_names_digest(names) if names else None


def _revision(entry: os.stat_result) -> tuple[int, ...]:
    """Bounded change check for withheld bytes, without storing file identities."""
    return entry.st_mode, entry.st_size, entry.st_mtime_ns, entry.st_ctime_ns


class EntryVersion(NamedTuple):
    """In-memory file identity and metadata, including the current link count."""

    device: int
    inode: int
    mode: int
    links: int
    size: int
    mtime_ns: int
    ctime_ns: int


def entry_version(path: str) -> EntryVersion | tuple[()]:
    """Bind a pending write to its directory entry. Only confirmed absence has an empty version."""
    try:
        entry = os.lstat(path)
    except FileNotFoundError:
        return ()
    return EntryVersion(
        entry.st_dev,
        entry.st_ino,
        entry.st_mode,
        entry.st_nlink,
        entry.st_size,
        entry.st_mtime_ns,
        entry.st_ctime_ns,
    )


@dataclass
class SharedOutput:
    """Track successful splits of one inode during this rollback."""

    version: EntryVersion
    removed: int = 0
    digest: bytes | None = None

    def matches_version(self, current: tuple[int, ...]) -> bool:
        # Allow a reduced link count only after we split this inode. An
        # editor can also replace a different name during the same batch.
        if not isinstance(current, EntryVersion):
            return False
        expected = self.version
        if self.removed:
            if current.links > expected.links - self.removed:
                return False
            expected = expected._replace(links=current.links, ctime_ns=current.ctime_ns)
        return current == expected

    def matches(self, path: str, current: tuple[int, ...]) -> bool:
        # For withheld outputs no snapshot digest is available. A same-size
        # edit can preserve mtime, so compare the bytes within this batch.
        if not isinstance(current, EntryVersion) or not self.matches_version(current):
            return False
        try:
            with secure_open_regular_binary(Path(path)) as stream:
                digest = hashlib.sha256()
                remaining = current.size
                while remaining:
                    block = stream.read(min(remaining, 256 * 1024))
                    if not block:
                        return False
                    digest.update(block)
                    remaining -= len(block)
            if entry_version(path) != current:
                return False
        except OSError:
            return False
        if self.digest is None:
            self.digest = digest.digest()
            return True
        return self.digest == digest.digest()


class SwapCleanup(Enum):
    COPIES_REMAIN = auto()
    METADATA_ONLY = auto()
    REMOVED = auto()


@dataclass(frozen=True)
class FileProbe:
    """An endpoint's existence and content identity, without storing a backup blob."""

    existed: bool
    content_hash: str | None = None
    skip_reason: SnapshotSkipReason | None = None
    is_symlink: bool = False


@dataclass(frozen=True)
class ConfirmedEntry:
    """The directory entry and bytes accepted for a workflow file restore."""

    version: tuple[int, ...]
    probe: FileProbe


def restored_regular_mode(snapshot: FileSnapshot, current: os.stat_result | None) -> int:
    """Restore saved permissions on creation and keep later restrictions on existing files."""
    if current is None or not stat.S_ISREG(current.st_mode):
        return snapshot.regular_mode if snapshot.regular_mode is not None else 0o600
    mode = current.st_mode & 0o777
    return mode if snapshot.regular_mode is None else mode & snapshot.regular_mode


def _staging_directory(stack: contextlib.ExitStack, target: Path) -> int | None:
    """Keep cleanup relative to the original directory even if it moves."""
    if sys.platform == "win32":
        return None
    directory = os.open(target.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    stack.callback(os.close, directory)
    return directory


def _replace_link(
    target: Path,
    source: str,
    before_write: Callable[[], None] | None,
    *,
    directory_link: bool = False,
    hardlink: os.stat_result | None = None,
) -> None:
    """Publish only our staged link and never unlink a colliding entry."""
    with contextlib.ExitStack() as stack:
        directory = _staging_directory(stack, target)
        for _ in range(10):
            temporary = target.with_name(f".{uuid.uuid4().hex}.chrys-link-tmp")
            name = str(temporary) if directory is None else temporary.name
            try:
                if hardlink is None:
                    os.symlink(source, name, target_is_directory=directory_link, dir_fd=directory)
                else:
                    os.link(source, name, dst_dir_fd=directory, follow_symlinks=False)
            except FileExistsError:
                continue
            break
        else:
            raise OSError("could not allocate a unique temporary link name")
        staged = os.lstat(name, dir_fd=directory)

        def confirm() -> None:
            if before_write is not None:
                before_write()
            latest = temporary.lstat()
            if (
                not os.path.samestat(latest, staged)
                or latest.st_nlink != staged.st_nlink
                or _revision(latest) != _revision(staged)
            ):
                raise OSError("Rollback temporary link changed")

        # If the entry was replaced before the first stat, it is not ours
        # to clean up. Never follow the temporary link to inspect its target.
        if hardlink is not None:
            if not os.path.samestat(staged, hardlink):
                raise OSError("Hard link changed during rollback")
        elif not stat.S_ISLNK(staged.st_mode) or os.readlink(name, dir_fd=directory) != source:
            raise OSError("Rollback temporary link changed")
        try:
            replace_with_retry(temporary, target, before_write=confirm)
        finally:
            with contextlib.suppress(FileNotFoundError):
                if staged.st_ino and os.path.samestat(os.lstat(name, dir_fd=directory), staged):
                    os.unlink(name, dir_fd=directory)


def _stage_private(
    target: Path, content: bytes, mode: int | None, before_write: Callable[[], None] | None, *, replacing: bool
) -> os.stat_result | None:
    """Pin the staging directory so cleanup follows a rename, never a replacement tree."""
    temporary = target.with_name(f".{uuid.uuid4().hex}.chrys-tmp")
    with contextlib.ExitStack() as stack:
        directory = _staging_directory(stack, target)
        name = str(temporary) if directory is None else temporary.name
        flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, "O_BINARY", 0)
        fd = os.open(name, flags, 0o600, dir_fd=directory)
        output = stack.enter_context(os.fdopen(fd, "wb"))
        staged = os.fstat(fd)

        def confirm() -> None:
            if before_write is not None:
                before_write()
            entry = temporary.lstat()
            if not os.path.samestat(staged, entry) or entry.st_nlink != 1:
                raise OSError("Rollback temporary file changed")
            if mode is not None:
                if sys.platform != "win32":
                    os.fchmod(fd, mode & 0o777)
                elif replacing:
                    temporary.chmod(mode & 0o777)

        try:
            output.write(content)
            output.flush()
            os.fsync(fd)
            if sys.platform == "win32":
                output.close()
            if replacing:
                replace_with_retry(temporary, target, before_write=confirm)
                return staged
            confirm()
            try:
                publish_file_no_replace(temporary, target)
                return staged
            except OSError as exc:
                if exc.errno not in {errno.ENOTSUP, errno.EOPNOTSUPP, errno.ENOSYS, errno.EINVAL}:
                    raise
                return None
        finally:
            if sys.platform == "win32":
                output.close()
            with contextlib.suppress(FileNotFoundError):
                entry = os.lstat(name, dir_fd=directory)
                if staged.st_ino and os.path.samestat(staged, entry):
                    if sys.platform == "win32" and not entry.st_mode & stat.S_IWRITE:
                        temporary.chmod(stat.S_IWRITE)
                    os.unlink(name, dir_fd=directory)


def _create_private(target: Path, content: bytes, mode: int | None, before_write: Callable[[], None]) -> None:
    """Publish complete bytes only if the missing entry is still absent."""
    if _stage_private(target, content, mode, before_write, replacing=False) is not None:
        return

    # Some volumes (e.g. macOS exFAT) support neither hard links nor
    # exclusive rename. Keep exclusive creation and clean up only our inode.
    before_write()
    fd = os.open(target, os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, "O_BINARY", 0), 0o600)
    try:
        created = os.fstat(fd)
    except OSError:
        os.close(fd)
        raise
    try:
        with os.fdopen(fd, "wb") as output:
            output.write(content)
            output.flush()
            if sys.platform != "win32" and mode is not None:
                os.fchmod(fd, mode & 0o777)
            os.fsync(fd)
    except OSError:
        with contextlib.suppress(OSError):
            if created.st_ino and os.path.samestat(created, target.lstat()):
                target.unlink()
        raise


def _replace_private(
    target: Path, content: bytes, mode: int, before_write: Callable[[], None] | None
) -> os.stat_result:
    staged = _stage_private(target, content, mode, before_write, replacing=True)
    if staged is None:
        raise OSError("Rollback replacement failed")
    return staged


@dataclass
class PrivateLinkGroup:
    """One restore attempt. Never reuse the original, more accessible inode."""

    original: os.stat_result
    remaining: int
    anchor: str = ""
    restored: os.stat_result | None = None

    def apply(
        self, store: SnapshotStore, snap: FileSnapshot, content: bytes | None, before_write: Callable[[], None] | None
    ) -> RestoreResult:
        path = snap.path
        current = os.lstat(path)
        if (
            not os.path.samestat(current, self.original)
            or current.st_mode != self.original.st_mode
            or current.st_nlink != self.remaining
        ):
            raise OSError("Hard link group changed before rollback")
        if not self.anchor:
            if _shared_names_hash(path, current) != snap.shared_names_hash:
                raise OSError("Hard link names changed before rollback")
            if content is None:
                content = store.read_content(snap)
            if content is None or store.content_hash(content) != snap.content_hash:
                raise OSError("Invalid hard link backup")
            staged = _replace_private(Path(path), content, current.st_mode & (snap.regular_mode or 0), before_write)
            self.anchor = path
        else:
            anchor = staged = os.lstat(self.anchor)
            if (
                self.restored is None
                or not os.path.samestat(anchor, self.restored)
                or anchor.st_nlink != self.original.st_nlink - self.remaining
                or _revision(anchor) != _revision(self.restored)
            ):
                raise OSError("Restored hard link changed")

            def check_link() -> None:
                # The temporary link shares the anchor's bytes. Finish the
                # potentially slow read before the final destination checks.
                if store.probe(self.anchor).content_hash != snap.content_hash:
                    raise OSError("Restored hard link changed")
                if before_write is not None:
                    before_write()
                latest = os.lstat(self.anchor)
                destination = os.lstat(path)
                if (
                    not os.path.samestat(latest, anchor)
                    or latest.st_nlink != anchor.st_nlink + 1
                    or latest.st_mode != anchor.st_mode
                    or not os.path.samestat(destination, current)
                    or _revision(destination) != _revision(current)
                    or destination.st_nlink != current.st_nlink
                ):
                    raise OSError("Hard link changed during rollback")

            _replace_link(Path(path), self.anchor, check_link, hardlink=anchor)
        installed = os.lstat(path)
        if (
            not stat.S_ISREG(installed.st_mode)
            or not os.path.samestat(installed, staged)
            or installed.st_nlink != self.original.st_nlink - self.remaining + 1
            or installed.st_mode & 0o777 != (self.original.st_mode & (snap.regular_mode or 0))
            or store.probe(path).content_hash != snap.content_hash
        ):
            raise OSError("Restored hard link no longer matches")
        self.restored = installed
        self.remaining -= 1
        return RestoreResult(path, RestoreOutcome.APPLIED)


class SnapshotStore:
    """Persists original file content blobs to disk.

    Content-addressable: blobs are named by their SHA-256 hash, so
    identical files deduplicate automatically.
    """

    def __init__(self, session_dir: Path, *, policy: SnapshotPolicy | None = None) -> None:
        self._dir = session_dir / "mutations"
        self._policy = policy if policy is not None else SnapshotPolicy()

    @property
    def mutations_dir(self) -> Path:
        """The directory where blobs are stored."""
        return self._dir

    @property
    def policy(self) -> SnapshotPolicy:
        """The blob-write gate applied by this store."""
        return self._policy

    @staticmethod
    def content_hash(data: bytes) -> str:
        """SHA-256 hex digest of raw bytes."""
        return hashlib.sha256(data).hexdigest()

    @staticmethod
    def revision(path: str) -> tuple[int, ...]:
        try:
            return _revision(os.lstat(path))
        except OSError:
            return ()

    @staticmethod
    def same_revision(path: str, revision: tuple[int, ...]) -> bool:
        return bool(revision) and SnapshotStore.revision(path) == revision

    @staticmethod
    def link_kind_matches(snapshot: FileSnapshot) -> bool:
        """POSIX links are untyped. Windows must also match the recorded kind."""
        recorded = snapshot.symlink_target_is_dir
        actual = on_disk_link_kind(snapshot.path)
        return recorded is None or actual is None or recorded == actual

    def probe_restoration(
        self, path: str, digest: str | None, contents: dict[str, bytes] | None, classified: set[str]
    ) -> FileProbe:
        """Compare with the exact preverified bytes when they are already in memory."""
        data = contents.get(digest) if contents and digest else None
        if digest and data is not None and len(data) <= 1024 * 1024:
            if digest not in classified:
                if self._policy.classify_data(data) is not None:
                    return self.probe(path)
                classified.add(digest)
            try:
                entry = os.lstat(path)
                if stat.S_ISREG(entry.st_mode) and entry.st_size == len(data):
                    with Path(path).open("rb") as stream:
                        if stream.read(len(data) + 1) == data:
                            return FileProbe(True, digest)
            except OSError:
                pass
        return self.probe(path)

    def probe(self, path: str) -> FileProbe:
        """Hash the current endpoint with bounded reads and this store's snapshot policy.

        Symlinks hash their target text, as snapshots do. Unreadable endpoints
        conservatively count as existing; only confirmed absence allows deletion.
        """
        return self._probe(path)

    def preview_file(self, snapshot: FileSnapshot) -> tuple[FileProbe, bytes | None]:
        """Read the current side of a file-tool diff without persisting user edits."""
        if not restore_parent_unchanged(snapshot.path, snapshot.parent_id):
            return FileProbe(True, skip_reason=SnapshotSkipReason.UNREADABLE), None
        data = bytearray()
        current = self._probe(snapshot.path, data)
        return current, bytes(data) if current.content_hash is not None else None

    def _probe(self, path: str, data: bytearray | None = None) -> FileProbe:
        try:
            entry = os.lstat(path)
        except ValueError:
            return FileProbe(False)
        except OSError as exc:
            if exc.errno in (errno.ENOENT, errno.ENOTDIR):
                return FileProbe(False)
            return FileProbe(True, skip_reason=SnapshotSkipReason.UNREADABLE)
        try:
            if stat.S_ISLNK(entry.st_mode):
                target = os.fsencode(os.readlink(path))
                if data is not None:
                    data.extend(target)
                return FileProbe(True, self.content_hash(target), is_symlink=True)
            if not stat.S_ISREG(entry.st_mode):
                return FileProbe(True, skip_reason=SnapshotSkipReason.UNREADABLE)
            skip = self._policy.classify_size(entry.st_size)
            if skip is not None:
                return FileProbe(True, skip_reason=skip)
            digest = hashlib.sha256()
            size = 0
            with Path(path).open("rb") as stream:
                while block := stream.read(64 * 1024):
                    skip = self._policy.classify_sample(block) if size == 0 else None
                    size += len(block)
                    skip = self._policy.classify_size(size) or skip
                    if skip is not None:
                        return FileProbe(True, skip_reason=skip)
                    digest.update(block)
                    if data is not None:
                        data.extend(block)
            return FileProbe(True, digest.hexdigest())
        except OSError:
            return FileProbe(True, skip_reason=SnapshotSkipReason.UNREADABLE)

    def _save_content(
        self,
        data: bytes,
        note_created: Callable[[str], None] | None = None,
    ) -> str:
        digest = self.content_hash(data)
        blob_path = self._dir / digest

        if not blob_path.exists():
            self._dir.mkdir(parents=True, exist_ok=True)
            temporary = self._dir / f".{digest}.{uuid.uuid4().hex}.tmp"
            try:
                temporary.write_bytes(data)
                temporary.replace(blob_path)
            finally:
                with contextlib.suppress(OSError):
                    temporary.unlink(missing_ok=True)
            if note_created is not None:
                note_created(digest)
        return digest

    def save(
        self,
        path: str,
        period_index: int,
        *,
        note_created: Callable[[str], None] | None = None,
    ) -> FileSnapshot:
        """Snapshot a file's current content before mutation.

        Reads the file, stores its content as a blob, and returns
        a :class:`FileSnapshot`.  If the file does not exist, returns
        a snapshot with ``existed=False`` (no blob written).  If the
        content is withheld by :class:`SnapshotPolicy` (too large /
        binary), returns ``existed=True`` with ``content_hash=None``
        and ``skip_reason`` set — oversized files are rejected from a
        bare ``stat`` without ever being read into memory. Unreadable or
        unsupported endpoints use ``UNREADABLE`` and conservatively keep
        ``existed=True`` so rollback can never turn a failed probe into deletion.

        A symlink entry (including a dangling one or a link to a
        directory) is snapshotted as the link itself: the blob holds
        its target text and ``is_symlink`` is set, so restore can
        recreate the link rather than materializing its destination.
        """
        norm = os.path.normpath(os.path.abspath(path))
        parent_id = parent_chain(norm)
        try:
            entry = os.lstat(norm)
        except ValueError:
            # Invalid filesystem identities (e.g. embedded NUL) cannot exist.
            return FileSnapshot(path=norm, period_index=period_index, existed=False)
        except OSError as exc:
            if exc.errno in (errno.ENOENT, errno.ENOTDIR):
                return FileSnapshot(path=norm, period_index=period_index, existed=False, parent_id=parent_id)
            logger.warning("Failed to stat file for snapshot: %s — %s", norm, exc)
            return self._skipped_snapshot(norm, period_index, 0, SnapshotSkipReason.UNREADABLE)
        if stat.S_ISLNK(entry.st_mode):
            try:
                data = os.fsencode(os.readlink(norm))
            except OSError as exc:
                logger.warning("Failed to read symlink for snapshot: %s — %s", norm, exc)
                return self._skipped_snapshot(norm, period_index, entry.st_size, SnapshotSkipReason.UNREADABLE)
            h = self._save_content(data, note_created)
            return FileSnapshot(
                path=norm,
                period_index=period_index,
                existed=True,
                content_hash=h,
                size=len(data),
                is_symlink=True,
                parent_id=parent_id,
                symlink_target_is_dir=link_targets_directory(norm),
            )
        if not stat.S_ISREG(entry.st_mode):
            return self._skipped_snapshot(norm, period_index, entry.st_size, SnapshotSkipReason.UNREADABLE)
        size = entry.st_size

        skip = self._policy.classify_size(size)
        if skip is not None:
            return self._skipped_snapshot(norm, period_index, size, skip)

        try:
            data = Path(norm).read_bytes()
        except OSError as exc:
            logger.warning("Failed to read file for snapshot: %s — %s", norm, exc)
            return self._skipped_snapshot(norm, period_index, size, SnapshotSkipReason.UNREADABLE)

        skip = self._policy.classify_data(data)
        if skip is not None:
            return self._skipped_snapshot(norm, period_index, len(data), skip)

        h = self._save_content(data, note_created)

        return FileSnapshot(
            path=norm,
            period_index=period_index,
            existed=True,
            content_hash=h,
            size=len(data),
            parent_id=parent_id,
            regular_mode=entry.st_mode & 0o777,
            shared_id=(entry.st_dev, entry.st_ino) if entry.st_nlink > 1 and entry.st_ino else None,
            shared_names_hash=_shared_names_hash(norm, entry),
            shared_nlink=entry.st_nlink if entry.st_nlink > 1 and entry.st_ino else None,
        )

    def _skipped_snapshot(self, norm: str, period_index: int, size: int, skip: SnapshotSkipReason) -> FileSnapshot:
        """Build an ``existed=True`` snapshot whose content was withheld."""
        logger.debug("Snapshot content withheld for %s (%s, %d bytes)", norm, skip.value, size)
        return FileSnapshot(path=norm, period_index=period_index, existed=True, size=size, skip_reason=skip)

    def read_content(self, snapshot: FileSnapshot) -> bytes | None:
        """Read stored blob content for a snapshot.

        Returns ``None`` if the file didn't exist at snapshot time or
        the blob is missing from disk.
        """
        if not snapshot.existed or snapshot.content_hash is None:
            return None
        return self.read_blob(snapshot.content_hash)

    @guard.host_storage()
    def preserve_swap(self, group: list[FileSnapshot], contents: dict[str, bytes]) -> Path:
        """Keep originals reachable even if chat truncation removes the last blob reference."""
        directory = get_platform().config_dir / "rollback-recovery" / uuid.uuid4().hex
        validate_link_free_parent(directory)
        create_owner_only_directory(directory.parent, parents=True, exist_ok=True)
        create_owner_only_directory(directory)
        try:
            atomic_write_owner_only_bytes(directory / ".gitignore", b"*\n", create_parents=False)
            index: dict[str, dict[str, Any]] = {}
            # Repeated turns can retain the same version. Share its verified
            # export only inside this operation, never across editable folders.
            versions: dict[tuple[str, str, bool, bool], str] = {}
            for number, snapshot in enumerate(group):
                if not snapshot.existed:
                    continue
                if not snapshot.content_hash:
                    raise OSError(f"Missing backup for {snapshot.path}")
                version = (snapshot.path, snapshot.content_hash, snapshot.is_symlink, snapshot.shell_output)
                if version in versions:
                    entry = index[versions[version]]
                    entry.setdefault("additional_snapshots", []).append(snapshot.to_dict())
                    continue
                data = contents.get(snapshot.content_hash)
                if data is None:
                    data = self.read_content(snapshot)
                if data is None or self.content_hash(data) != snapshot.content_hash:
                    raise OSError(f"Missing or invalid backup for {snapshot.path}")
                name = str(number)
                atomic_write_owner_only_bytes(directory / name, data, create_parents=False)
                with secure_open_owner_only_binary(directory / name) as saved:
                    digest = hashlib.sha256()
                    while chunk := saved.read(1024 * 1024):
                        digest.update(chunk)
                    if digest.hexdigest() != snapshot.content_hash:
                        raise OSError(f"Invalid recovery copy for {snapshot.path}")
                index[name] = snapshot.to_dict() | {"size": len(data)}
                versions[version] = name
            atomic_write_owner_only_bytes(
                directory / "index.json", json.dumps(index, indent=2).encode(), create_parents=False
            )
            fsync_directory(directory)
            fsync_directory(directory.parent)
        except OSError as exc:
            if self.clear_swap(directory, len(group)) is not SwapCleanup.REMOVED:
                raise OSError(f"{exc} ({directory})") from exc
            raise
        return directory

    def release_restored_swap(self, directory: Path, group: list[FileSnapshot]) -> bool:
        """Successful writes can go stale before the last temporary copy is removed."""
        return self.versions_present(group) and self.clear_swap(directory, len(group)) is not SwapCleanup.COPIES_REMAIN

    def versions_present(self, group: list[FileSnapshot]) -> bool:
        """Verify the live bytes independently of any cached backup before dropping protection."""
        versions = {}
        for snap in group:
            if not snap.existed:
                continue
            if not snap.content_hash or not restore_parent_unchanged(snap.path):
                return False
            versions[snap.path] = self.revision(snap.path)
            if not versions[snap.path]:
                return False
            current = self.probe(snap.path)
            if current.content_hash != snap.content_hash or current.is_symlink != snap.is_symlink:
                return False
            if snap.is_symlink and not self.link_kind_matches(snap):
                return False
        return all(self.same_revision(path, stamp) for path, stamp in versions.items())

    @staticmethod
    @guard.host_storage()
    def clear_swap(directory: Path, count: int) -> SwapCleanup:
        """Distinguish recovery copies from a directory left behind after releasing them."""
        try:
            if directory.parent != get_platform().config_dir / "rollback-recovery":
                raise OSError("Unexpected recovery directory")
            validate_link_free_parent(directory / "index.json")
            for number in range(count):
                (directory / str(number)).unlink(missing_ok=True)
        except OSError:
            logger.warning("Could not clean up recovery copies in %s", directory, exc_info=True)
            return SwapCleanup.COPIES_REMAIN
        # Only the numbered files contain recovery data. An unrelated entry
        # can prevent rmdir after the copies and their index are already gone.
        try:
            (directory / "index.json").unlink(missing_ok=True)
            (directory / ".gitignore").unlink(missing_ok=True)
            directory.rmdir()
        except OSError:
            logger.warning("Could not remove recovery metadata or directory %s", directory, exc_info=True)
            return SwapCleanup.METADATA_ONLY
        return SwapCleanup.REMOVED

    def restore(
        self,
        snapshot: FileSnapshot,
        *,
        content: bytes | None = None,
        before_write: Callable[[], None] | None = None,
        confirmed: ConfirmedEntry | None = None,
    ) -> RestoreResult:
        """Restore a file to its snapshotted pre-turn state.

        The caller owns selection and conflict policy. For guarded Shell
        changes it supplies a final version check, run after preparation
        and before each destructive filesystem operation. A confirmed
        file-tool version adds a check to the ordinary entry safeguards.

        Behaviour by snapshot shape:

        - ``existed=False``: the file was created during the rolled-back
          turn → target state is "absent".  Unlink if present; no-op if
          already absent.  Refuses to ``rmtree`` a directory that now
          sits at the path (returns :data:`RestoreOutcome.FAILED`) — the
          blast radius of that operation is far beyond the single path
          the user consented to.
        - ``existed=True``: the file existed at turn start → target
          state is the stored blob content.  Overwrites whatever is at
          the path; creates missing parent directories.  If the path is
          currently a symlink we replace the link itself with a
          privately staged file so its target remains untouched.
          A directory at the path is likewise treated as FAILED.
        - ``is_symlink=True``: the entry was a symlink at turn start →
          target state is a link pointing at the stored target text.
          The replacement link is built at a temporary sibling path and
          swapped over whatever sits at the path (file or link) with
          ``os.replace``, so a failed creation (Windows without
          privilege, filesystems without symlink support) reports
          FAILED with the existing entry preserved — never degraded to
          a regular file, never destroyed.  The temporary name is
          unique per call; an existing entry at a candidate name is
          never unlinked.  A directory at the path is FAILED.
          ``symlink_target_is_dir`` is forwarded as
          ``target_is_directory`` so Windows directory links recreate
          with the right kind (POSIX ignores it); on platforms whose
          links are typed, NOOP additionally requires the on-disk
          link's kind to match the recorded one — POSIX links are
          untyped, so the text match alone is NOOP there.  An
          unprovable recorded kind (``None``) is inferred from what
          the target text resolves to at restore time.

        Returns a :class:`RestoreResult` — APPLIED when we mutated disk,
        NOOP when it was already in target state, FAILED otherwise with
        ``reason`` populated.
        """
        target = Path(snapshot.path)
        # Guarded deletions are already probed and will revalidate the
        # parent and the entry at unlink. No separate path walk is needed.
        if (snapshot.existed or before_write is None) and not restore_parent_unchanged(
            snapshot.path, snapshot.parent_id
        ):
            return RestoreResult(snapshot.path, RestoreOutcome.FAILED, "Rollback path is no longer restorable")

        recreated: dict[str, tuple[int, int]] = {}

        def check_write(*, in_place: os.stat_result | None = None, replacing: os.stat_result | None = None) -> None:
            # Shell guards already verify the parent and source versions.
            # A file-tool selection allows replacing later edits, but never
            # an entry in a different directory, even after a sharing retry.
            if before_write is not None:
                before_write()
                return
            expected = snapshot.parent_id
            if expected and recreated:
                expected = with_recreated(snapshot.path, expected, recreated)
            if not restore_parent_unchanged(snapshot.path, expected):
                raise OSError("Rollback path is no longer restorable")
            if replacing is not None:
                latest = target.lstat()
                if not os.path.samestat(replacing, latest) or latest.st_mode != replacing.st_mode:
                    raise OSError("Rollback path is no longer restorable")
            if in_place is not None:
                # The comparison read may have taken time. A new link
                # must not redirect the write or extend it to a peer.
                latest = target.lstat()
                if not os.path.samestat(in_place, latest) or latest.st_nlink != 1 or latest.st_mode != in_place.st_mode:
                    raise OSError("Rollback path is no longer restorable")

            if confirmed is not None and entry_version(snapshot.path) != confirmed.version:
                raise OSError(ROLLBACK_EDITED_LATER.fallback)

        # -- Delete branch: target state is "file does not exist".
        if not snapshot.existed:
            if before_write is None and not target.is_symlink():
                if not target.exists():
                    return RestoreResult(snapshot.path, RestoreOutcome.NOOP)
                if target.is_dir():
                    return RestoreResult.directory_conflict(snapshot)
            try:
                check_write()
                target.unlink()
                logger.debug("Rollback: deleted %s (created after turn %d)", snapshot.path, snapshot.period_index)
                return RestoreResult(path=snapshot.path, outcome=RestoreOutcome.APPLIED)
            except OSError as exc:
                logger.warning("Rollback: failed to delete %s — %s", snapshot.path, exc)
                return RestoreResult(path=snapshot.path, outcome=RestoreOutcome.FAILED, reason=str(exc))

        # -- Write branch: target state is the snapshotted blob content.
        if content is None:
            content = self.read_content(snapshot)
        if content is None:
            # Rollback plans exclude non-restorable snapshots, so a
            # policy-skipped snapshot reaching here is defense-in-depth.
            if snapshot.skip_reason is not None:
                reason = f"snapshot content not stored ({snapshot.skip_reason.value})"
            else:
                reason = f"blob missing (hash={snapshot.content_hash})"
            logger.warning("Rollback: %s for %s", reason, snapshot.path)
            return RestoreResult(path=snapshot.path, outcome=RestoreOutcome.FAILED, reason=reason)

        # -- Symlink branch: target state is "a link pointing at the
        # stored target text" — never a regular file with that text.
        if snapshot.is_symlink:
            target_text = os.fsdecode(content)
            recorded_kind = snapshot.symlink_target_is_dir
            if target.is_symlink():
                try:
                    if os.readlink(target) == target_text and self.link_kind_matches(snapshot):
                        return RestoreResult(path=snapshot.path, outcome=RestoreOutcome.NOOP)
                except OSError:
                    pass
            elif target.is_dir():
                return RestoreResult.directory_conflict(snapshot)
            if recorded_kind is None:
                # Kind unprovable at record time: infer from whatever the
                # target text resolves to now (POSIX ignores it anyway).
                recorded_kind = link_target_kind(str(target), target_text)
            # Build the replacement link beside the target and swap it in
            # atomically — a failed creation (Windows without privilege,
            # filesystems without symlink support) must leave whatever
            # currently sits at the path intact.  The temporary name is
            # unique per call: a colliding name belongs to someone else
            # and is never unlinked.
            try:
                recreate_parents(str(target.parent), recreated)
                _replace_link(target, target_text, check_write, directory_link=bool(recorded_kind))
                logger.debug("Rollback: recreated symlink %s -> %s", snapshot.path, target_text)
            except OSError as exc:
                logger.warning("Rollback: failed to swap in symlink %s — %s", snapshot.path, exc)
                return RestoreResult(path=snapshot.path, outcome=RestoreOutcome.FAILED, reason=str(exc))
            return RestoreResult(path=snapshot.path, outcome=RestoreOutcome.APPLIED)

        try:
            recreate_parents(str(target.parent), recreated)
            try:
                current = target.lstat()
            except FileNotFoundError:
                current = None
            if current is not None and stat.S_ISDIR(current.st_mode):
                return RestoreResult.directory_conflict(snapshot)
            if current is not None and stat.S_ISLNK(current.st_mode):
                # Stage beside a link so a failed final check leaves it intact.
                _replace_private(
                    target, content, restored_regular_mode(snapshot, current), lambda: check_write(replacing=current)
                )
                return RestoreResult(snapshot.path, RestoreOutcome.APPLIED)
            if current is None:
                _create_private(target, content, snapshot.regular_mode, check_write)
                return RestoreResult(path=snapshot.path, outcome=RestoreOutcome.APPLIED)
            if not stat.S_ISREG(current.st_mode):
                return RestoreResult(snapshot.path, RestoreOutcome.FAILED, "Rollback path is no longer restorable")
            # Guarded writes have already compared the observed endpoint.
            if before_write is None and current.st_size == len(content):
                try:
                    if target.read_bytes() == content:
                        return RestoreResult(snapshot.path, RestoreOutcome.NOOP)
                except OSError:
                    pass
            # A later restriction must survive both replacement and in-place writes.
            mode = restored_regular_mode(snapshot, current)
            if (sys.platform != "win32" and mode != current.st_mode & 0o777) or (
                current.st_nlink > 1
                and (
                    # A standalone restore has no group selection authorizing changes to other names.
                    before_write is None
                    or snapshot.independent_of((current.st_dev, current.st_ino))
                    or snapshot.shared_nlink is None
                    or current.st_nlink != snapshot.shared_nlink
                    or not snapshot.shared_names_hash
                    or _shared_names_hash(str(target), current) != snapshot.shared_names_hash
                )
            ):
                # Stage restricted bytes privately before replacing a more
                # permissive entry or separating an unverified hard link.
                _replace_private(target, content, mode, lambda: check_write(replacing=current))
            else:
                check_write(in_place=current)
                target.write_bytes(content)
            logger.debug("Rollback: restored %s to turn %d state", snapshot.path, snapshot.period_index)
        except OSError as exc:
            logger.warning("Rollback: failed to restore %s — %s", snapshot.path, exc)
            return RestoreResult(path=snapshot.path, outcome=RestoreOutcome.FAILED, reason=str(exc))
        return RestoreResult(path=snapshot.path, outcome=RestoreOutcome.APPLIED)

    def save_blob(
        self,
        path: str,
        *,
        note_created: Callable[[str], None] | None = None,
    ) -> BlobSaveResult:
        """Read a file and save its content as a blob.

        Returns a :class:`BlobSaveResult` — ``content_hash=None`` if the
        file is confirmed missing. Unreadable content carries ``UNREADABLE``;
        content withheld by :class:`SnapshotPolicy` also sets ``skip_reason`` (the
        size gate runs on a bare ``stat`` so oversized files are never
        read into memory).  Unlike :meth:`save`, this does not create a
        ``FileSnapshot`` record — it only stores the blob for later
        retrieval via :meth:`read_blob`.

        A symlink entry hashes as its target text (the Git symlink-blob
        representation), never as the destination's content — the
        entry's identity is the link.
        """
        norm = os.path.normpath(os.path.abspath(path))
        try:
            entry = os.lstat(norm)
        except ValueError:
            return BlobSaveResult(content_hash=None)
        except OSError as exc:
            if exc.errno in (errno.ENOENT, errno.ENOTDIR):
                return BlobSaveResult(content_hash=None)
            logger.warning("Failed to stat file for blob: %s — %s", norm, exc)
            return BlobSaveResult(content_hash=None, skip_reason=SnapshotSkipReason.UNREADABLE)
        if stat.S_ISLNK(entry.st_mode):
            try:
                return replace(
                    self.save_data_as_blob(os.fsencode(os.readlink(norm)), note_created=note_created), is_symlink=True
                )
            except OSError as exc:
                logger.warning("Failed to read symlink for blob: %s — %s", norm, exc)
                return BlobSaveResult(content_hash=None, skip_reason=SnapshotSkipReason.UNREADABLE)
        if not stat.S_ISREG(entry.st_mode):
            return BlobSaveResult(content_hash=None, skip_reason=SnapshotSkipReason.UNREADABLE)
        size = entry.st_size
        skip = self._policy.classify_size(size)
        if skip is not None:
            logger.debug("Blob content withheld for %s (%s, %d bytes)", norm, skip.value, size)
            return BlobSaveResult(content_hash=None, skip_reason=skip, revision=_revision(entry))
        try:
            data = Path(norm).read_bytes()
        except OSError as exc:
            logger.warning("Failed to read file for blob: %s — %s", norm, exc)
            return BlobSaveResult(content_hash=None, skip_reason=SnapshotSkipReason.UNREADABLE)
        skip = self._policy.classify_data(data)
        if skip is not None:
            logger.debug("Blob content withheld for %s (%s, %d bytes)", norm, skip.value, len(data))
            return BlobSaveResult(content_hash=None, skip_reason=skip, revision=_revision(entry))
        h = self._save_content(data, note_created)
        return BlobSaveResult(content_hash=h, revision=_revision(entry))

    def save_data_as_blob(
        self,
        data: bytes,
        *,
        note_created: Callable[[str], None] | None = None,
    ) -> BlobSaveResult:
        """Store arbitrary bytes as a blob, subject to :class:`SnapshotPolicy`.

        Used by git calibration to store HEAD content for files that
        were clean at turn start but became dirty during the turn.
        """
        skip = self._policy.classify_data(data)
        if skip is not None:
            logger.debug("Blob content withheld for in-memory data (%s, %d bytes)", skip.value, len(data))
            return BlobSaveResult(content_hash=None, skip_reason=skip)
        h = self._save_content(data, note_created)
        return BlobSaveResult(content_hash=h)

    def blob_exists(self, content_hash: str) -> bool:
        """Return whether the backup blob for *content_hash* exists and is readable on disk."""
        blob_path = self._dir / content_hash
        try:
            if not blob_path.is_file():
                return False
            with blob_path.open("rb"):
                return True
        except OSError:
            return False

    def verify_blob_readable(self, content_hash: str, *, retain_limit: int = 0) -> tuple[bool, bytes | None]:
        """Verify the blob against its SHA-256 name while reading bounded chunks.

        When *retain_limit* is positive and the blob fits within it, returns
        ``(True, data)`` so callers can consume the verified bytes directly
        without a second fallible read. Larger blobs return ``(True, None)``.
        """
        blob_path = self._dir / content_hash
        try:
            if not blob_path.is_file():
                return False, None
            digest = hashlib.sha256()
            chunks: list[bytes] | None = [] if retain_limit > 0 else None
            total = 0
            with blob_path.open("rb") as fh:
                while chunk := fh.read(65536):
                    digest.update(chunk)
                    if chunks is not None:
                        total += len(chunk)
                        if total <= retain_limit:
                            chunks.append(chunk)
                        else:
                            chunks = None
            if digest.hexdigest() != content_hash:
                return False, None
            return True, (b"".join(chunks) if chunks is not None else None)
        except OSError:
            return False, None

    def blob_size(self, content_hash: str) -> int:
        """Input bytes for a pending read. Unavailable blobs are reported by read_blob."""
        try:
            return (self._dir / content_hash).stat().st_size
        except OSError:
            return 0

    def read_blob(self, content_hash: str) -> bytes | None:
        """Read blob content by its SHA-256 hash.

        Returns ``None`` if the blob is not found or unreadable on disk.
        """
        blob_path = self._dir / content_hash
        try:
            return blob_path.read_bytes()
        except OSError:
            return None

    # -- Cleanup --

    def remove_blobs(self, hashes: set[str]) -> None:
        """Delete specific blob files by their content hashes.

        Silently skips hashes whose blob files do not exist on disk.
        """
        for h in hashes:
            blob_path = self._dir / h
            if blob_path.is_file():
                try:
                    blob_path.unlink()
                except OSError as exc:
                    logger.warning("Failed to delete blob %s — %s", h, exc)

    def remove_all(self) -> None:
        """Delete the entire mutations blob directory.

        Called when a session is deleted to reclaim disk space.
        """
        if self._dir.is_dir():
            shutil.rmtree(self._dir, ignore_errors=True)
