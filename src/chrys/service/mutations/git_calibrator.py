# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Per-shell-command implicit change detection using bounded Git state."""

from __future__ import annotations

import errno
import glob
import hashlib
import logging
import os
import stat
import struct
import time
from collections.abc import Iterable
from dataclasses import dataclass, replace
from functools import cache
from pathlib import PurePath
from typing import TYPE_CHECKING

from chrys.foundation.platform import get_platform
from chrys.service.mutations.git_state import (
    GIT_TIMEOUT_SECONDS,
    GitBlobAtPath,
    GitDeltaEntry,
    _run_git,
    _run_git_nul_stream,
    canonical_git_pathspecs,
    git_path_exists,
    indexed_file_ids,
    read_git_blob,
    read_git_blobs_at_paths,
    read_git_diff_delta,
    read_git_entry_meta,
    read_git_head_delta,
    read_git_head_oid,
    read_git_target_kind,
    repo_relative_git_path,
)
from chrys.service.mutations.path_identity import restore_parent_unchanged, same_directory_entry, spelling_key
from chrys.service.mutations.store import DEFAULT_MAX_SNAPSHOT_FILE_BYTES, SnapshotStore
from chrys.service.mutations.types import MutationOp, SnapshotSkipReason

if TYPE_CHECKING:
    from chrys.service.mutations.detector import GitRevision

logger = logging.getLogger(__name__)

MAX_DIRTY_FILES = 500
"""Skip status calibration when a repo exceeds this dirty-path count."""

_GIT_TIMEOUT = GIT_TIMEOUT_SECONDS
_MAX_EXACT_NAMES = 4096  # Names only. Ignored file contents are never read.


def _tracking_branch(directory: str, name: str, deadline: float) -> tuple[str | None, bool]:
    """Find a unique local remote-tracking ref, or report an inconclusive lookup."""
    candidates = _run_git(
        directory,
        ["for-each-ref", "--count=2", "--format=%(refname)", f"refs/remotes/*/{name}"],
        timeout=deadline - time.monotonic(),
    )
    if candidates is None or candidates.returncode:
        return None, True
    refs = candidates.stdout.splitlines()
    if not refs:
        return None, False
    if len(refs) == 1:
        return os.fsdecode(refs[0]), False
    # Multiple remotes may advertise the same branch. Git can still
    # choose one when the repository has a preferred checkout remote.
    preferred = _run_git(directory, ["config", "--get", "checkout.defaultRemote"], timeout=deadline - time.monotonic())
    if preferred is None or preferred.returncode or not preferred.stdout.strip():
        return None, True
    return f"refs/remotes/{os.fsdecode(preferred.stdout.strip())}/{name}", False


def _named_paths(directory: str, root: str, modes: tuple[str, ...], specs: list[str]) -> dict[str, set[str]]:
    """Index names spelled out by positive pathspecs, never their expansions."""
    named: dict[str, set[str]] = {}
    for spec in specs:
        base = directory
        magic: set[str] = set()
        if "--literal-pathspecs" not in modes and spec.startswith(":"):
            if spec.startswith(":/"):
                base, spec = root, spec[2:]
            elif spec.startswith(":("):
                flags, end, spec = spec[2:].partition(")")
                magic = set(flags.split(","))
                if not end or magic - {"top", "literal", "glob", "icase"}:
                    continue
                if "top" in magic:
                    base = root
            else:
                continue
        # Default Git pathspecs also match an exact name containing
        # brackets (e.g. app/[id]). Never include its other matches.
        literal = "literal" in magic or "--literal-pathspecs" in modes or "--noglob-pathspecs" in modes
        if not literal and (
            "*" in spec or "?" in spec or (("glob" in magic or "--glob-pathspecs" in modes) and glob.has_magic(spec))
        ):
            continue
        path = os.path.normpath(os.path.join(base, spec))
        named.setdefault(spelling_key(path), set()).add(path)
    return named


def git_worktree_targets(
    groups: dict[tuple[str, tuple[str, ...]], set[str]], revisions: list[GitRevision], limit: int, workspace: str
) -> tuple[list[str], bool]:
    """Bound named removals and revision changes by a shared count and deadline."""
    paths: list[str] = []
    deadline = time.monotonic() + min(_GIT_TIMEOUT, 2.0)

    # A working file may have different line endings and permissions
    # from its blob. Inspect only paths changed by the requested revision.
    queries: list[tuple[str, str, dict[str, set[str]] | None, list[str]]] = [
        (
            cwd,
            os.path.realpath(cwd),
            None,
            ["--no-literal-pathspecs", *modes, "ls-files", "--cached", "-z", "--", *sorted(specs)],
        )
        for (cwd, modes), specs in groups.items()
    ]
    workspace = os.path.realpath(workspace)
    for cwd, modes, revision, specs, command in revisions:
        # Pathspecs are interpreted from the command cwd but a checkout
        # can also change its siblings. Bound output to the workspace.
        directory = os.path.realpath(cwd)
        root = GitDiffCalibrator.find_repo_root(directory)
        if root is None:
            continue
        # Unlike diff and reset, the checkout family prefers a local
        # branch over a tag or index path of the same name. Resolve the
        # branch first, leaving revision expressions to Git as written.
        if command != "reset" and not any(char in revision for char in "~^{"):
            check = _run_git(
                directory,
                ["show-ref", "--verify", "--quiet", f"refs/heads/{revision}"],
                timeout=deadline - time.monotonic(),
            )
            if check is None or check.returncode not in (0, 1):
                return paths, True
            if check.returncode == 0:
                revision = f"refs/heads/{revision}"
            elif command in ("checkout", "switch"):
                # A normal revision wins over automatic branch creation.
                check = _run_git(
                    directory,
                    ["rev-parse", "--verify", "--quiet", f"{revision}^{{commit}}"],
                    timeout=deadline - time.monotonic(),
                )
                if check is None or check.returncode not in (0, 1):
                    return paths, True
                if check.returncode:
                    if specs:
                        # Multiple checkout operands can all be paths.
                        continue
                    remote, limited = _tracking_branch(directory, revision, deadline)
                    if limited or (remote is None and command == "switch"):
                        return paths, True
                    if remote is None:
                        # A bare path can restore a missing index entry.
                        continue
                    revision = remote
        base = directory
        if PurePath(directory).is_relative_to(workspace) and PurePath(workspace).is_relative_to(root):
            base = workspace
        prefix = PurePath(base).relative_to(root).as_posix()
        # An added Git path can replace a local, ignored file. Only read
        # such a file when the command names that exact operand. A branch
        # switch or wildcard must not start backing up ignored content.
        explicit = _named_paths(directory, root, modes, specs)
        args = [
            "--no-literal-pathspecs",
            *modes,
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--no-relative" if prefix == "." else f"--relative={prefix}/",
            "--diff-filter=ADMT" if explicit else "--diff-filter=DMT",
            "--name-status",
            "-z",
            "HEAD",
            revision,
            "--",
            *specs,
        ]
        queries.append((directory, base, explicit, args))
    for cwd, base, explicit, args in queries:
        if len(paths) >= limit:
            return paths, True
        status = None

        def collect(field: bytes, base: str = base, explicit: dict[str, set[str]] | None = explicit) -> bool:
            nonlocal status
            if explicit is not None and status is None:
                # --no-renames gives one status followed by exactly one path.
                if field not in (b"A", b"D", b"M", b"T"):
                    return False
                status = field
                return True
            path = os.path.normpath(os.path.join(base, os.fsdecode(field)))
            added = status == b"A"
            status = None
            if added:
                names = explicit.get(spelling_key(path)) if explicit else None
                if not names or not os.path.lexists(path):
                    return True
                if path not in names and not any(same_directory_entry(path, name) for name in names):
                    return True
            if len(paths) >= limit:
                return False
            paths.append(path)
            return True

        try:
            listing = _run_git_nul_stream(cwd, args, timeout=deadline - time.monotonic(), consume=collect)
        except OSError, ValueError:
            return paths, True
        if listing.returncode or listing.stopped or listing.malformed or status is not None:
            return paths, True
    return paths, False


def _name_key(path: str) -> bytes:
    # Git can change core.precomposeUnicode between the listing and the
    # delta. A collision here may only withhold a destructive operation.
    if get_platform().is_macos or get_platform().is_windows:
        path = spelling_key(path)
    return os.fsencode(path.replace(os.sep, "/"))


class _UnbackedNames:
    """Exact for ordinary listings, bounded negative membership proof for large ones."""

    def __init__(self) -> None:
        self._names: set[bytes] = set()
        self._overflow = bytearray()

    @staticmethod
    def _slots(path: bytes) -> tuple[int, ...]:
        # A Bloom filter can withhold deletion on a collision, never
        # authorize it for a name that was present before the command.
        digest = hashlib.blake2b(path, digest_size=32).digest()
        return tuple(word % (1 << 20) for word in struct.unpack("<8I", digest))

    def add(self, path: bytes) -> None:
        if len(self._names) < _MAX_EXACT_NAMES:
            self._names.add(path)
            return
        if not self._overflow:
            self._overflow = bytearray(1 << 20)
        for i, slot in enumerate(self._slots(path)):
            self._overflow[slot] |= 1 << i

    def __contains__(self, path: bytes) -> bool:
        return path in self._names or (
            bool(self._overflow) and all(self._overflow[slot] & (1 << i) for i, slot in enumerate(self._slots(path)))
        )


@dataclass(frozen=True, slots=True)
class _FileStat:
    """Lightweight file stat for change detection."""

    mtime_ns: int
    # A same-size in-place rewrite can preserve mtime (e.g. cp -p).
    ctime_ns: int
    size: int
    mode: int
    shared_id: tuple[int, int] | None = None
    single_id: tuple[int, int] | None = None
    shared_nlink: int | None = None


@dataclass(frozen=True, slots=True)
class ImplicitChange:
    """A file change detected by status or a scoped HEAD delta.

    ``before_skip``/``before_size`` mark a before endpoint whose content
    the snapshot policy withheld (oversized old blob): the mutation event
    is still recorded, only the backup is missing.  ``before_symlink``
    marks an old endpoint that was a symlink (Git mode 120000), whose
    blob is the link's target text; ``before_symlink_dir`` is that
    link's file-vs-directory kind proven from the old tree (None =
    unprovable — never inferred from the post-command filesystem).
    """

    path: str
    operation: MutationOp
    before_data: bytes | None
    before_skip: SnapshotSkipReason | None = None
    before_size: int | None = None
    before_symlink: bool = False
    before_symlink_dir: bool | None = None
    shared_id: tuple[int, int] | None = None
    shared_nlink: int | None = None


class GitDiffCalibrator:
    """Collect per-command Git observations without mutating the tracker."""

    def __init__(
        self,
        repo_root: str,
        *,
        scope_paths: list[str] | None = None,
        max_snapshot_file_bytes: int = DEFAULT_MAX_SNAPSHOT_FILE_BYTES,
        backup_dir: str | None = None,
    ) -> None:
        self._root = os.path.normpath(os.path.abspath(repo_root))
        self._scope_pathspecs = self._normalize_scope_pathspecs(scope_paths)
        self._max_snapshot_file_bytes = max_snapshot_file_bytes
        self._backup_dir = os.path.realpath(backup_dir) if backup_dir is not None else None
        self.renames: dict[str, str] = {}
        self._before_stats: dict[str, _FileStat] = {}
        self._before_paths: set[str] = set()
        self._restore_ids: dict[str, bytes] = {}
        self._staged_deletes: dict[str, _FileStat | None] = {}
        self._hidden = _UnbackedNames()
        self._listed = _UnbackedNames() if get_platform().is_macos or get_platform().is_windows else None
        self._unbacked = _UnbackedNames()
        self._unbacked_complete = False
        self._new_head: str | None = None
        self._old_head: str | None = None
        self._old_head_known = False
        self._active = True
        self._detection_truncated = False

    @property
    def detection_truncated(self) -> bool:
        """Whether required status, delta, or old-content data was unavailable."""
        return self._detection_truncated

    def mark_detection_truncated(self) -> None:
        """Record an advisory failure raised outside the calibrator core."""
        self._detection_truncated = True

    @staticmethod
    def find_repo_root(path: str) -> str | None:
        """Walk upward to a repository or linked-worktree ``.git`` entry."""
        current = os.path.abspath(path)
        while True:
            if os.path.exists(os.path.join(current, ".git")):
                return current
            parent = os.path.dirname(current)
            if parent == current:
                return None
            current = parent

    def capture_before(self) -> list[str]:
        """Capture old HEAD plus dirty path stats before a shell command."""
        self._detection_truncated = False
        try:
            self._old_head = read_git_head_oid(self._root)
            self._old_head_known = True
        except OSError:
            self._old_head = None
            self._old_head_known = False
            self._detection_truncated = True

        staged: dict[str, str] = {}
        self._restore_ids.clear()
        self._hidden = _UnbackedNames()
        self._listed = _UnbackedNames() if get_platform().is_macos or get_platform().is_windows else None
        self._before_paths, status_failed = self._git_changed_files(staged, staged_ids=self._restore_ids)
        self._active = not status_failed and len(self._before_paths) <= MAX_DIRTY_FILES
        self._before_stats = {}
        self._staged_deletes.clear()
        if self._active:
            self._before_paths.update(staged.values())
            try:
                self._before_stats = {
                    path: file_stat for path in self._before_paths if (file_stat := self._stat(path)) is not None
                }
            except OSError:
                self._active = False
        if not self._active:
            self._restore_ids.clear()
        self._detection_truncated |= not self._active
        self._unbacked, self._unbacked_complete = self._capture_unbacked_names()
        return list(self._before_paths) if self._active else []

    def detect_implicit_changes(self, already_tracked: set[str]) -> list[ImplicitChange]:
        """Return per-command candidates, excluding only same-call detector paths."""
        changes: dict[str, ImplicitChange] = {}
        normalized_skip = {os.path.normpath(os.path.abspath(path)) for path in already_tracked}

        self.renames.clear()
        self._new_head = None
        if self._active:
            after_paths, status_failed = self._git_changed_files(self.renames)
            if status_failed or len(after_paths) > MAX_DIRTY_FILES:
                self.renames.clear()
                self._detection_truncated = True
            else:
                try:
                    after_paths.update(self.renames.values())
                    self._collect_status_changes(after_paths, normalized_skip, changes)
                except OSError:
                    self.renames.clear()
                    changes.clear()
                    self._detection_truncated = True

        if not self._old_head_known or (not self._active and not self._unbacked_complete):
            # A HEAD delta cannot supply the prior working-tree content
            # without proof that its tracked paths were clean.
            self._detection_truncated = True
            return list(changes.values())

        try:
            new_head = read_git_head_oid(self._root)
        except OSError:
            new_head = self._old_head
            self._detection_truncated = True
        if new_head != self._old_head:
            delta = read_git_head_delta(
                self._root,
                self._old_head,
                new_head,
                self._scope_pathspecs,
                detect_renames=True,
                max_paths=MAX_DIRTY_FILES,
            )
            if delta.failed or delta.truncated:
                self._detection_truncated = True
            else:
                # A commit can change HEAD without changing the worktree.
                # Do not replace observed worktree states with old tree blobs.
                observed = self._before_paths if self._active else set()
                self._collect_head_delta(delta.entries, normalized_skip | observed, changes)
                self._new_head = new_head
        self._protect_unverified_changes(changes)
        return list(changes.values())

    def restored_from_index(self, path: str, digest: str, store: SnapshotStore) -> bool:
        oid = self._restore_ids.get(path)
        return oid is not None and (data := store.read_blob(digest)) is not None and self._matches_blob(data, oid)

    def committed_copies(self, endpoints: dict[str, tuple[str, bool]], budget: int) -> set[str]:
        """A mutable index entry can vanish on unstage. Require a committed copy."""
        if self._new_head is not None:
            head = self._new_head
        else:
            try:
                head = read_git_head_oid(self._root)
            except OSError:
                return set()
        if not head or not endpoints or len(endpoints) > MAX_DIRTY_FILES:
            return set()
        relative = {rel: path for path in endpoints if (rel := repo_relative_git_path(self._root, path)) is not None}
        # Bound this optional proof independently of the pre-command pass.
        blobs = read_git_blobs_at_paths(
            self._root, head, relative, max_blob_bytes=self._max_snapshot_file_bytes, total_bytes=budget
        )
        return {
            path
            for rel, path in relative.items()
            if (blob := blobs.get(rel)) is not None
            and blob.data is not None
            and blob.meta.symlink == endpoints[path][1]
            and SnapshotStore.content_hash(blob.data) == endpoints[path][0]
        }

    @staticmethod
    def _matches_blob(data: bytes, oid: bytes) -> bool:
        digest = hashlib.new("sha1" if len(oid) == 40 else "sha256", usedforsecurity=False)
        digest.update(f"blob {len(data)}\0".encode())
        digest.update(data)
        return digest.hexdigest().encode() == oid

    def _ignored_args(self) -> list[str]:
        return ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory", *self._pathspec_args()]

    def _capture_unbacked_names(self) -> tuple[_UnbackedNames, bool]:
        """Record names absent from the backup pass, never file contents.

        When the status budget was exceeded, all dirty names matter.
        This independent listing can still prove a HEAD-delta path clean.
        """
        names = _UnbackedNames()
        # The ordinary pass already listed tracked changes. Only request
        # ignored names here so Git need not repeat the tracked diff.
        if self._active:
            args = self._ignored_args()
        else:
            args = [
                "--no-optional-locks",
                "status",
                "--porcelain=v1",
                "-z",
                "--no-renames",
                "--untracked-files=normal",
                "--ignored=matching",
            ]
            args.extend(self._pathspec_args())

        def collect(row: bytes) -> bool:
            if not self._active:
                if len(row) < 4 or row[2:3] != b" ":
                    return False
                # --no-renames reports the old side of a staged move as
                # a deletion. Capture that endpoint even on status overflow.
                if row.startswith(b"D ") and len(self._staged_deletes) < MAX_DIRTY_FILES:
                    source = os.path.normpath(os.path.join(self._root, os.fsdecode(row[3:])))
                    try:
                        self._staged_deletes[source] = self._stat(source)
                    except OSError:
                        self._detection_truncated = True
                row = row[3:]
            names.add(_name_key(os.fsdecode(row)))
            return True

        try:
            # The stream bounds time and the name filter bounds memory.
            # Ending at a row count would invalidate every unrelated create.
            deadline = time.monotonic() + min(_GIT_TIMEOUT, 2.0)
            if not self._active:
                # The dirty pass may have stopped before seeing index flags.
                # Status alone cannot establish that these paths were clean.
                flags = ["ls-files", "-v", "-z", "--cached", *self._pathspec_args()]
                listing = _run_git_nul_stream(
                    self._root, flags, timeout=deadline - time.monotonic(), consume=self._record_index_flag
                )
                if listing.returncode or listing.stopped or listing.malformed:
                    return names, False
            listing = _run_git_nul_stream(self._root, args, timeout=deadline - time.monotonic(), consume=collect)
        except OSError:
            return names, False
        return names, listing.returncode == 0 and not listing.stopped and not listing.malformed

    def _protect_unverified_changes(self, changes: dict[str, ImplicitChange]) -> None:
        # HEAD alone proves neither absence on disk nor a clean worktree.
        # In particular, removing an ignore rule before staging a file
        # tells us nothing about its presence before the command.
        for path, change in list(changes.items()):
            if self._active and (change.operation is not MutationOp.CREATE or path in self._before_paths):
                continue
            relative = repo_relative_git_path(self._root, path)
            if self._unbacked_complete and relative is not None:
                key = _name_key(relative)
                # An alternate spelling in the new tree can look absent
                # in HEAD even for a clean tracked file. The listing only
                # vetoes a creation, never supplies a replacement snapshot.
                if not self._was_unbacked(key) and (
                    change.operation is not MutationOp.CREATE or self._listed is None or key not in self._listed
                ):
                    continue
            self._detection_truncated = True
            if change.operation is MutationOp.CREATE:
                changes[path] = replace(change, operation=MutationOp.MODIFY, before_skip=SnapshotSkipReason.UNREADABLE)
            else:
                del changes[path]

    def _was_unbacked(self, relative: bytes) -> bool:
        if relative in self._unbacked:
            return True
        while relative:
            relative, separator, _ = relative.rpartition(b"/")
            if relative + separator in self._unbacked:
                return True
        return False

    def _source_changed(self, path: str, after: _FileStat | None) -> bool:
        if not self._active:
            return path not in self._staged_deletes or self._staged_deletes[path] != after
        return path not in self._before_paths or self._before_stats.get(path) != after

    def _collect_status_changes(
        self,
        after_paths: set[str],
        same_call_paths: set[str],
        changes: dict[str, ImplicitChange],
    ) -> None:
        # A clean path disappears from Git's listing. Observe every path
        # admitted before execution again, including confirmed absences.
        # Stat failures other than absence abort this pass in the caller.
        after_stats = {
            path: file_stat for path in after_paths | self._before_paths if (file_stat := self._stat(path)) is not None
        }
        # A staged rename can predate this call. If its source has
        # not changed on disk, an edit to the destination stands alone.
        self.renames = {
            dst: src for dst, src in self.renames.items() if self._source_changed(src, after_stats.get(src))
        }
        # Git can report two modifications when an uncommitted file
        # replaces an existing path. A redirected parent may later suppress
        # the source row, but its landing still needs the dependency.
        departed = {}
        for source, entry in self._before_stats.items():
            identity = entry.single_id
            if identity and (source not in after_stats or after_stats[source].single_id != identity):
                departed[identity] = source if identity not in departed else None
        for destination, entry in after_stats.items():
            if entry.single_id and (origin := departed.get(entry.single_id)):
                self.renames.setdefault(destination, origin)
        # HEAD is a fallback only for paths outside the initial dirty set.
        created_or_first_dirty = after_paths - self._before_paths
        old_blobs = self._read_old_blobs({os.path.normpath(path) for path in created_or_first_dirty} - same_call_paths)
        linked = {
            path: rel
            for path in after_stats.keys() & created_or_first_dirty
            if after_stats[path].shared_id
            and path not in same_call_paths
            and (rel := repo_relative_git_path(self._root, path)) is not None
        }
        indexed = indexed_file_ids(self._root, linked.values())
        for path, after_stat in after_stats.items():
            norm = os.path.normpath(path)
            if norm in same_call_paths:
                continue
            before_stat = self._before_stats.get(path)
            if before_stat is None and path in self._before_paths:
                changes[norm] = ImplicitChange(norm, MutationOp.CREATE, None)
            elif before_stat is None:
                candidate = self._candidate_from_old_head(norm, old_blobs, present_after=True)
                if candidate is not None:
                    cached = indexed.get(linked.get(path, ""))
                    # A command may have staged a newly linked file. Its
                    # index identity is useful only for the original blob.
                    if cached and cached[:2] == after_stat.shared_id and candidate.before_data is not None:
                        data = candidate.before_data
                        if self._matches_blob(data, cached[2]):
                            candidate = replace(
                                candidate, shared_id=after_stat.shared_id, shared_nlink=after_stat.shared_nlink
                            )
                    changes[norm] = candidate
            elif before_stat != after_stat:
                changes[norm] = ImplicitChange(norm, MutationOp.MODIFY, None)

        for path in (after_paths | self._before_stats.keys()) - after_stats.keys():
            norm = os.path.normpath(path)
            if norm in same_call_paths:
                continue
            if path in self._before_stats:
                changes[norm] = ImplicitChange(norm, MutationOp.DELETE, None)
            elif path not in self._before_paths:
                candidate = self._candidate_from_old_head(norm, old_blobs, present_after=False)
                if candidate is not None and candidate.operation is not MutationOp.CREATE:
                    changes[norm] = replace(candidate, operation=MutationOp.DELETE)

    def _collect_head_delta(
        self,
        entries: tuple[GitDeltaEntry, ...],
        same_call_paths: set[str],
        changes: dict[str, ImplicitChange],
    ) -> None:
        candidates = {os.path.normpath(os.path.join(self._root, entry.path)) for entry in entries}
        candidates.update(
            os.path.normpath(os.path.join(self._root, entry.old_path))
            for entry in entries
            if entry.status.startswith("R") and entry.old_path is not None
        )
        old_blobs = self._read_old_blobs(candidates - same_call_paths - changes.keys())
        for entry in entries:
            status = entry.status[:1]
            destination = os.path.normpath(os.path.join(self._root, entry.path))
            if status == "R" and entry.old_path is not None:
                source = os.path.normpath(os.path.join(self._root, entry.old_path))
                # Committing an already staged rename does not move the
                # working-tree entry a second time.
                if source in (self._before_paths if self._active else self._staged_deletes):
                    try:
                        if not self._source_changed(source, self._stat(source)):
                            # Git pairs similar contents even when the source
                            # was gone before this command created the target.
                            if destination not in self._before_paths:
                                self._add_old_endpoint_destination(destination, same_call_paths, changes, old_blobs)
                            continue
                    except OSError:
                        self._detection_truncated = True
                        continue
                self._add_delta_candidate(source, MutationOp.DELETE, same_call_paths, changes, old_blobs)
                self._add_old_endpoint_destination(destination, same_call_paths, changes, old_blobs)
                self.renames[destination] = source
            elif status == "C":
                self._add_old_endpoint_destination(destination, same_call_paths, changes, old_blobs)
            elif status == "D":
                self._add_delta_candidate(destination, MutationOp.DELETE, same_call_paths, changes, old_blobs)
            elif status == "A":
                self._add_old_endpoint_destination(destination, same_call_paths, changes, old_blobs)
            else:
                self._add_delta_candidate(destination, MutationOp.MODIFY, same_call_paths, changes, old_blobs)

    def _add_old_endpoint_destination(
        self,
        path: str,
        same_call_paths: set[str],
        changes: dict[str, ImplicitChange],
        old_blobs: dict[str, GitBlobAtPath | None],
    ) -> None:
        # A path another detector already covered wins outright — probing the
        # old HEAD for it wastes subprocesses and can flag truncation for a
        # row that is already complete.
        norm = os.path.normpath(path)
        if norm in same_call_paths or norm in changes:
            return
        candidate = self._candidate_from_old_head(norm, old_blobs, present_after=True)
        if candidate is not None:
            changes[norm] = candidate

    def _add_delta_candidate(
        self,
        path: str,
        operation: MutationOp,
        same_call_paths: set[str],
        changes: dict[str, ImplicitChange],
        old_blobs: dict[str, GitBlobAtPath | None],
    ) -> None:
        norm = os.path.normpath(path)
        if norm in same_call_paths or norm in changes:
            return
        candidate = self._candidate_from_old_head(norm, old_blobs, present_after=operation is not MutationOp.DELETE)
        if candidate is not None:
            changes[norm] = replace(candidate, operation=operation)

    def _read_old_blobs(self, paths: Iterable[str]) -> dict[str, GitBlobAtPath | None]:
        if self._old_head is None:
            return {}
        relative = {part for path in paths if (part := repo_relative_git_path(self._root, path)) is not None}
        if len(relative) < 2:
            return {}
        return read_git_blobs_at_paths(
            self._root, self._old_head, sorted(relative), max_blob_bytes=self._max_snapshot_file_bytes
        )

    def _candidate_from_old_head(
        self, path: str, old_blobs: dict[str, GitBlobAtPath | None], *, present_after: bool
    ) -> ImplicitChange | None:
        if not self._old_head_known:
            self._detection_truncated = True
            return None
        rel = repo_relative_git_path(self._root, path)
        if rel is None or _name_key(rel) in self._hidden:
            # No pre-command working copy was admitted for this entry.
            self._detection_truncated = True
            return None
        if self._old_head is None:
            return ImplicitChange(path, MutationOp.CREATE, None)
        blob = old_blobs.get(rel)
        if rel in old_blobs:
            if blob is None:
                return ImplicitChange(path, MutationOp.CREATE, None)
            meta = blob.meta
        else:
            existed = git_path_exists(self._root, self._old_head, rel)
            if existed is False:
                return ImplicitChange(path, MutationOp.CREATE, None)
            if existed is None:
                self._detection_truncated = True
                return None
            meta = read_git_entry_meta(self._root, self._old_head, rel)
        if meta is None or meta.size is None:
            self._detection_truncated = True
            return None
        operation = MutationOp.MODIFY if present_after else MutationOp.DELETE
        if self._max_snapshot_file_bytes > 0 and meta.size > self._max_snapshot_file_bytes:
            # The policy withholds the content backup; the mutation event
            # itself is still recorded — a content skip is not detection
            # truncation, and the oversized blob is never read.
            return ImplicitChange(
                path,
                operation,
                None,
                before_skip=SnapshotSkipReason.TOO_LARGE,
                before_size=meta.size,
                before_symlink=meta.symlink,
            )
        before_data = blob.data if blob is not None else read_git_blob(self._root, self._old_head, rel)
        if before_data is None:
            self._detection_truncated = True
            return None
        kind = self._old_target_kind(self._old_head, path, before_data) if meta.symlink else None
        return ImplicitChange(path, operation, before_data, before_symlink=meta.symlink, before_symlink_dir=kind)

    def _old_target_kind(self, head: str, link_path: str, target_blob: bytes) -> bool | None:
        """Old-tree kind of a symlink's target — the only evidence that
        predates the command; the live filesystem may have been rewritten
        by it.  Outside-repo or untracked targets stay unprovable."""
        target_text = os.fsdecode(target_blob)
        resolved = target_text if os.path.isabs(target_text) else os.path.join(os.path.dirname(link_path), target_text)
        rel = repo_relative_git_path(self._root, resolved)
        if rel is None:
            return None
        return read_git_target_kind(self._root, head, rel)

    def _git_changed_files(
        self, renames: dict[str, str], *, staged_ids: dict[str, bytes] | None = None
    ) -> tuple[set[str], bool]:
        files: set[str] = set()
        pathspec_args = self._pathspec_args()
        # Match Git's name-only budget. A rename counts once, but both
        # endpoints need stats after the bounded listing succeeds.
        diff_args = ["diff", "--name-only", "-z"]
        commands: tuple[list[str] | None, ...]
        if staged_ids is None:
            # After execution, one read-only status stream covers unstaged
            # changes and untracked names. The cached diff owns staged pairs.
            commands = (
                [
                    "--no-optional-locks",
                    "status",
                    "--porcelain=v1",
                    "-z",
                    "--no-renames",
                    "--untracked-files=all",
                    *pathspec_args,
                ],
                None,
            )
        else:
            commands = (
                [*diff_args, *([] if self._old_head is None else ["HEAD"]), *pathspec_args],
                None,
                ["ls-files", "-v", "-z", "--cached", "--others", "--exclude-standard", *pathspec_args],
            )
        failed = False
        for args in commands:
            if args is None:
                # A staged rename can outlive a failed backup. Keep its
                # pairing even when the targeted scan owns one endpoint.
                delta = read_git_diff_delta(
                    self._root,
                    ["--cached", "-M"],
                    self._scope_pathspecs,
                    max_paths=MAX_DIRTY_FILES,
                    count_rename_sources=False,
                )
                failed |= delta.failed or delta.truncated
                for entry in delta.entries:
                    destination = os.path.normpath(os.path.join(self._root, entry.path))
                    if self._is_backup_directory(os.path.dirname(destination)):
                        continue
                    files.add(destination)
                    if staged_ids is not None and entry.staged_oid is not None:
                        staged_ids[destination] = entry.staged_oid
                    if entry.status.startswith("R") and entry.old_path is not None:
                        source = os.path.normpath(os.path.join(self._root, entry.old_path))
                        renames[destination] = source
            elif not self._run_git_namelist(args, files):
                failed = True
            if len(files) > MAX_DIRTY_FILES:
                break  # Callers give up past the limit; the rest would only be read and dropped.
        return files, failed

    def _pathspec_args(self) -> list[str]:
        return ["--", *self._scope_pathspecs] if self._scope_pathspecs else []

    def _normalize_scope_pathspecs(self, scope_paths: list[str] | None) -> tuple[str, ...]:
        if not scope_paths:
            return ()
        root = os.path.abspath(self._root)
        specs: list[str] = []
        for raw in scope_paths:
            if not raw:
                continue
            abs_path = os.path.abspath(raw)
            try:
                if os.path.commonpath([root, abs_path]) != root:
                    continue
            except ValueError:
                continue
            rel = PurePath(os.path.relpath(abs_path, root)).as_posix()
            specs.append("." if rel == "." else rel)
        return canonical_git_pathspecs(specs)

    def _is_backup_directory(self, parent: str) -> bool:
        backup_dir = self._backup_dir
        if backup_dir is None or os.path.basename(parent).casefold() != os.path.basename(backup_dir).casefold():
            return False
        try:
            return os.path.samefile(parent, backup_dir)
        except OSError:
            return False

    def _record_index_flag(self, row: bytes) -> bool:
        """Remember paths hidden from Git diff before a command can clear the flags."""
        if len(row) < 3 or row[1:2] != b" ":
            return False
        if self._listed is not None:
            name = row[2:]
            self._listed.add(name.lower() if name.isascii() else _name_key(os.fsdecode(name)))
        # -v lowercases assume-unchanged entries. S marks skip-worktree.
        if row[:1] == b"S" or row[:1].islower():
            self._hidden.add(_name_key(os.fsdecode(row[2:])))
        return True

    def _run_git_namelist(self, args: list[str], out: set[str]) -> bool:
        """Add the paths *args* lists to *out*, stopping Git once *out* holds more than ``MAX_DIRTY_FILES``."""

        is_backup_directory = cache(self._is_backup_directory)

        def _consume(field: bytes) -> bool:
            hidden = False
            if args[0] == "ls-files":
                # Reuse the untracked listing for hidden tracked entries.
                # Normal tracked names must not consume the backup budget.
                if not self._record_index_flag(field):
                    raise ValueError("malformed git ls-files record")
                hidden = field[:1] == b"S" or field[:1].islower()
                if not hidden and field[:1] != b"?":
                    return True
                if hidden and len(out) >= MAX_DIRTY_FILES:
                    return True
                field = field[2:]
            elif args[:2] == ["--no-optional-locks", "status"]:
                if len(field) < 4 or field[2:3] != b" ":
                    raise ValueError("malformed git status record")
                if field[1:2] == b" ":
                    return True
                field = field[3:]
            if field:
                path = os.path.normpath(os.path.join(self._root, os.fsdecode(field)))
                if hidden and not restore_parent_unchanged(path):
                    self._detection_truncated = True
                    return True
                # The targeted detector may have written these backups
                # before Git runs. They belong to the ledger, not the tool.
                if not is_backup_directory(os.path.dirname(path)):
                    out.add(path)
            return len(out) <= MAX_DIRTY_FILES

        try:
            stream = _run_git_nul_stream(self._root, args, timeout=_GIT_TIMEOUT, consume=_consume)
        except OSError, ValueError:
            logger.debug("GitDiffCalibrator: git command failed: %s", args, exc_info=True)
            return False
        return stream.stopped or (stream.returncode == 0 and not stream.malformed)

    @staticmethod
    def _stat(path: str) -> _FileStat | None:
        try:
            value = os.lstat(path)
            shared = (value.st_dev, value.st_ino) if value.st_nlink > 1 and value.st_ino else None
            single = (value.st_dev, value.st_ino) if value.st_nlink == 1 and value.st_ino else None
            shared_nlink = value.st_nlink if shared else None
            return _FileStat(
                value.st_mtime_ns,
                value.st_ctime_ns,
                value.st_size,
                stat.S_IMODE(value.st_mode),
                shared,
                single,
                shared_nlink,
            )
        except OSError as exc:
            if exc.errno in (errno.ENOENT, errno.ENOTDIR):
                return None
            raise
