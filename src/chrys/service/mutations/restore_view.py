# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Read workspace files as they would appear after the selected rollback operations."""

from __future__ import annotations

import hashlib
import os
import stat
from dataclasses import dataclass, field
from functools import cached_property
from pathlib import Path, PurePath, PureWindowsPath
from typing import TYPE_CHECKING

from chrys.foundation.platform import get_platform
from chrys.foundation.platform.files import _strip_windows_extended_prefix
from chrys.service.mutations.path_identity import same_directory_entry, same_missing_name, spelling_key
from chrys.service.mutations.store import restored_regular_mode

if TYPE_CHECKING:
    from collections.abc import Callable

    from chrys.service.mutations.types import FileSnapshot


def _restore_spelling(path: PurePath) -> str:
    """Compare DOS and UNC links with their ordinary snapshot spellings."""
    if isinstance(path, PureWindowsPath) and (path.drive.endswith(":") or path.drive.startswith("\\\\?\\UNC\\")):
        return _strip_windows_extended_prefix(str(path))
    return str(path)


@dataclass
class _RestoreView:
    """Effects of the selected restores so far, in SnapshotStore.restore order."""

    names: dict[str, list[str]] = field(default_factory=dict)
    entries: dict[str, FileSnapshot] = field(default_factory=dict)
    # Projected directory -> existing ancestor for volume rules, actual mkdir spelling.
    directories: dict[str, tuple[str, str]] = field(default_factory=dict)
    # Entries detached from the original inode. Only a recreated regular file has a leaf name.
    replacements: dict[str, str | None] = field(default_factory=dict)

    def key(self, path: PurePath) -> str:
        """Keep lookup identity separate from the path spelling used for binding proofs."""
        text = _restore_spelling(path)
        names = self.names.setdefault(spelling_key(text), [])
        for name in names:
            if name == text:
                return name
            if self.directories and path.name:
                parent = self.key(path.parent)
                if created := self.directories.get(parent):
                    other = path.with_segments(name)
                    if self.key(other.parent) == parent and same_missing_name(created[0], other.name, path.name):
                        return name
                    continue
            if same_directory_entry(name, text):
                return name
        names.append(text)
        return text

    def current(self, path: Path) -> os.stat_result | None:
        # A recreated parent no longer exposes the old directory link's contents.
        if self.key(path) in self.replacements or self.key(path.parent) in self.directories:
            return None
        try:
            return path.lstat()
        except FileNotFoundError, NotADirectoryError:
            return None


@dataclass(frozen=True)
class RollbackFiles:
    """Selected entries only. Read backup bytes lazily if they exceeded the pre-read budget."""

    entries: list[tuple[str, FileSnapshot]]
    blobs: dict[str, bytes]
    read_content: Callable[[FileSnapshot], bytes | None]

    @cached_property
    def _view(self) -> _RestoreView:
        view = _RestoreView()
        for _, snap in self.entries:
            path = Path(snap.path)
            parent = self._walk(path.parent, view, mkdir=snap.existed, for_stat=True, follow_links=False)
            if parent is None or parent[1] is not None:
                continue
            folder = parent[0]
            if view.key(folder) not in view.directories and not folder.is_dir():
                continue
            target = view.key(folder / path.name)
            current = view.current(folder / path.name)
            # All three restore operations leave real directories intact.
            if target in view.directories or (current and stat.S_ISDIR(current.st_mode)):
                continue
            # A shared inode is restored in place only when all its names
            # are selected with identical backups. Never project an edit
            # onto a sibling absent from the selection.
            view.entries[target] = snap
            if not snap.existed or snap.is_symlink:
                # Removing or swapping this name breaks its connection to the old inode.
                view.replacements[target] = None
            elif current is None or not stat.S_ISREG(current.st_mode):
                # Later writes or NOOPs through another directory alias keep the first spelling.
                view.replacements[target] = view.replacements.get(target) or path.name
        return view

    def iterdir(self, directory: Path) -> list[Path]:
        """List the names visible after the selected files are restored, retaining the caller's directory."""
        resolved = self._walk(directory, self._view, for_stat=True, strict_links=True)
        if resolved is None:
            return []
        folder, snapshot = resolved
        if snapshot is not None:
            raise NotADirectoryError(str(directory))
        view = self._view
        parent = view.key(folder)
        names = {} if parent in view.directories else {view.key(p): p.name for p in folder.iterdir()}
        for key, snap in view.entries.items():
            if view.key(Path(key).parent) != parent:
                continue
            if not snap.existed:
                names.pop(key, None)
            elif key in view.replacements:
                names[key] = view.replacements[key] or Path(snap.path).name
        return [directory / name for name in names.values()]

    def is_symlink(self, path: Path) -> bool:
        """Check the projected directory entry without following its final link."""
        parent = self._walk(path.parent, self._view, for_stat=True, strict_links=True)
        if parent is None or parent[1] is not None:
            return False
        entry = parent[0] / path.name
        key = self._view.key(entry)
        if key in self._view.directories:
            return False
        if snapshot := self._view.entries.get(key):
            return snapshot.existed and snapshot.is_symlink
        current = self._view.current(entry)
        return current is not None and stat.S_ISLNK(current.st_mode)

    def read_bytes(self, path: Path, reader: Callable[[Path], bytes] | None = None) -> bytes:
        """Distinguish an absent document from a broken link for configuration recovery."""
        planned = self._walk(path, self._view, for_stat=True, strict_links=True)
        if planned is None:
            raise FileNotFoundError(str(path))
        target, snapshot = planned
        if self._view.key(target) in self._view.directories:
            raise IsADirectoryError(str(path))
        if snapshot:
            return self.content(snapshot)
        return reader(target) if reader else target.read_bytes()

    def executable(self, path: Path, snapshot: FileSnapshot) -> bool:
        """Check the permissions of the projected interpreter, including recreated files."""
        if os.name == "nt":
            return True
        current = self._view.current(path)
        mode = restored_regular_mode(snapshot, current)
        if current is not None and stat.S_ISREG(current.st_mode):
            if mode == current.st_mode & 0o777:
                return os.access(path, os.X_OK)
            # Equal contents are a no-op, including the current permissions.
            if current.st_size == snapshot.size:
                with path.open("rb") as stream:
                    if hashlib.file_digest(stream, "sha256").hexdigest() == snapshot.content_hash:
                        return os.access(path, os.X_OK)
        # New files and staged replacements are owned by this process.
        return bool(mode & (0o111 if os.geteuid() == 0 else 0o100))

    def resolve(self, path: Path, *, for_stat: bool = False) -> tuple[Path, FileSnapshot | None] | None:
        """Follow links as they will exist after the selected entries are restored."""
        try:
            result = self._walk(path, self._view, for_stat=for_stat)
        except OSError as exc:
            # Hook loading tolerates unreadable sources, not an indeterminate restore plan.
            raise ValueError(f"Cannot determine rollback state for {path}: {exc}") from exc
        if result and self._view.key(result[0]) in self._view.directories:
            # A newly created directory has no surviving file content or pinned inode.
            raise IsADirectoryError(str(result[0]))
        if result and os.name == "nt":
            # Windows realpath retains an explicit prefix and reports the existing file's case.
            target, snapshot = result
            if snapshot and (leaf := self._view.replacements.get(self._view.key(target))):
                # Recreated entries get the spelling used by mkdir and write_bytes.
                names = [leaf]
                folder = target.parent
                while created := self._view.directories.get(self._view.key(folder)):
                    names.append(created[1])
                    folder = folder.parent
                target = folder.resolve(strict=True).joinpath(*reversed(names))
            elif snapshot:
                target = target.resolve(strict=True)
            if str(path) == _restore_spelling(path):
                target = Path(_restore_spelling(target))
            return target, snapshot
        return result

    def _walk(
        self,
        path: Path,
        view: _RestoreView,
        *,
        for_stat: bool,
        mkdir: bool = False,
        strict_links: bool = False,
        follow_links: bool = True,
    ) -> tuple[Path, FileSnapshot | None] | None:
        # A single stat on macOS is limited to 32 hops. Path.resolve reads links individually.
        max_hops = 32 if for_stat and get_platform().is_macos else 40
        active: set[str] = set()
        hops = 0

        def traversable(path: Path, snapshot: FileSnapshot | None) -> bool:
            return view.key(path) in view.directories or (
                snapshot is None and path.is_dir() and os.access(path, os.X_OK)
            )

        def walk(path: Path, create: bool) -> tuple[Path, FileSnapshot | None] | None:
            nonlocal hops
            entry = Path(path.anchor)
            if path.anchor == "//" and os.path.samefile("//", "/"):
                entry = Path("/")
            snapshot = None
            for part in path.parts[1:]:
                # A missing or non-directory component cannot be undone by a later "..".
                if not traversable(entry, snapshot):
                    if strict_links:
                        raise NotADirectoryError(str(entry))
                    return None
                if part == "..":
                    entry = entry.parent
                    continue
                entry /= part
                key = view.key(entry)
                snapshot = None
                if key in view.directories:
                    continue
                snapshot = view.entries.get(key)
                current = view.current(entry)
                if (snapshot is None and current is None) or (snapshot and not snapshot.existed):
                    if not create:
                        return None
                    parent = view.key(entry.parent)
                    ancestor = view.directories[parent][0] if parent in view.directories else parent
                    view.directories[key] = (ancestor, entry.name)
                    snapshot = None
                    continue
                if snapshot:
                    if not snapshot.is_symlink:
                        continue
                elif not current or not (stat.S_ISLNK(current.st_mode) or (os.name == "nt" and entry.is_junction())):
                    continue
                # A restore never traverses a redirected parent. Reading a
                # plugin input against the finished view can still follow it.
                if not follow_links:
                    return None
                target = os.fsdecode(self.content(snapshot)) if snapshot else os.readlink(entry)
                # A link may be visited again once its own target has been resolved.
                hops += 1
                resolved = None
                if key not in active and hops <= max_hops:
                    active.add(key)
                    resolved = walk(entry.parent / target, False)
                    active.remove(key)
                # Path normalizes away the trailing slash or dot, but POSIX requires a directory.
                needs_dir = os.name == "posix" and target.endswith(("/", "/."))
                if resolved is None or (needs_dir and not traversable(*resolved)):
                    if strict_links:
                        raise OSError(f"Cannot resolve rollback link {entry}")
                    return None
                entry, snapshot = resolved
            return entry, snapshot

        # Windows realpath calls normpath before handling extended-length prefixes.
        if get_platform().is_windows:
            path = Path(os.path.normpath(path))
        return walk(path, mkdir)

    def content(self, snapshot: FileSnapshot) -> bytes:
        data = self.blobs.get(snapshot.content_hash or "")
        if data is None:
            data = self.read_content(snapshot)
        if data is None:
            raise ValueError(f"Cannot read rollback backup for {snapshot.path}.")
        return data
