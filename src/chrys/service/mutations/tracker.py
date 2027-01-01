# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""MutationTracker — records file mutations and manages per-execution snapshots.

Created once per session.  Passed to tool implementations so they can
record mutations. Each file keeps one rollback snapshot per turn.
A protected move can supersede the original snapshot at its destination.

Typical lifecycle::

    tracker = MutationTracker(SnapshotStore(session_dir))

    # --- turn 1 ---
    tracker.start_turn(1)
    # Called BEFORE the actual write — snapshots the pre-mutation file
    tracker.record("foo.py", MODIFY, EDIT_FILE, "call-001")
    tracker.record("foo.py", MODIFY, EDIT_FILE, "call-002")  # no re-snapshot

    # --- turn 2 (no file changes) ---
    tracker.start_turn(2)   # empty turn, still recorded

    # --- turn 3 ---
    tracker.start_turn(3)
    tracker.record("foo.py", MODIFY, EDIT_FILE, "call-005")  # re-snapshots

    # Multi-step rollback: undo turns 3+2 -> foo.py restored to turn-1 state
"""

from __future__ import annotations

import asyncio
import logging
import os
import stat
import time
from collections import Counter, deque
from collections.abc import Awaitable, Callable, Collection, Generator, Iterable, Mapping
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from itertools import islice
from threading import RLock
from typing import Any, TypeVar

from chrys.foundation import guard
from chrys.foundation.models.mutation_scope import MutationScope, WorkflowRunScope
from chrys.foundation.platform import get_platform
from chrys.service.mutations.coordination import landing_key
from chrys.service.mutations.git_state import entry_display_path
from chrys.service.mutations.path_identity import (
    MISSING_PARENT,
    ParentChain,
    directory_states,
    parent_chain,
    parent_continues,
    parent_identity,
    recreate_parents,
    restore_parent_unchanged,
    restore_path_available,
    same_directory_entry,
    spelling_key,
    with_recreated,
)
from chrys.service.mutations.projection import (
    MutationPathClassifier,
    is_reserved_mutation_path,
    project_mutation_endpoints,
)
from chrys.service.mutations.store import (
    BlobSaveResult,
    ConfirmedEntry,
    EntryVersion,
    PrivateLinkGroup,
    SharedOutput,
    SnapshotStore,
    entry_version,
    shared_names_digest,
)
from chrys.service.mutations.types import (
    ROLLBACK_EDITED_LATER,
    ROLLBACK_SOURCE_NOT_RESTORED,
    EntryTypeChange,
    FileEditSnapshotRef,
    FileHashDiff,
    FileMutation,
    FileSnapshot,
    MutationLog,
    MutationOp,
    MutationPeriod,
    MutationProvenance,
    MutationSource,
    RestoreOutcome,
    RestoreResult,
    RollbackExclusionReason,
    RollbackFileWarning,
    RollbackPlan,
    RollbackWarning,
    RunMutations,
    ShellEndpoint,
    SnapshotSkipReason,
    TurnMutations,
    blocked_landings,
)

logger = logging.getLogger(__name__)


def _is_reserved_stored_path(path: str | None, *, classifier: MutationPathClassifier | None = None) -> bool:
    """Whether an already-normalized stored path lies under the auto-memory root."""
    if classifier is not None:
        return classifier.is_reserved(path)
    return is_reserved_mutation_path(path)


def _is_reserved_path(path: str | None, *, classifier: MutationPathClassifier | None = None) -> bool:
    """Whether an entry/write path or its resolved spelling lies under the auto-memory root."""
    if not path:
        return False
    if _is_reserved_stored_path(path, classifier=classifier):
        return True
    try:
        return _is_reserved_stored_path(entry_display_path(path), classifier=classifier)
    except OSError, ValueError:
        return False


def _entry_path_unless_reserved(path: str, *, classifier: MutationPathClassifier | None = None) -> str | None:
    """Normalize an entry path once, rejecting reserved paths after route resolution."""
    if _is_reserved_stored_path(path, classifier=classifier):
        return None
    try:
        norm = entry_display_path(path)
    except OSError, ValueError:
        return None
    return None if _is_reserved_stored_path(norm, classifier=classifier) else norm


_T = TypeVar("_T")


def _observed_absence_only(row: FileMutation) -> bool:
    """An empty file-tool replay slot cannot own a later operation's snapshot."""
    return (
        row.before_hash is None
        and row.source in (MutationSource.WRITE_FILE, MutationSource.EDIT_FILE)
        and row.proves_no_change
    )


def _latest_entry_write(path: str, newest_first: Iterable[FileMutation]) -> FileMutation | None:
    """An intervening write may have used another spelling of this directory entry."""
    key = spelling_key(path)
    for row in newest_first:
        if _observed_absence_only(row):
            continue
        if row.path == path or (spelling_key(row.path) == key and same_directory_entry(row.path, path)):
            return row
    return None


def _prior_version(row: FileMutation | None, original: FileSnapshot | None) -> tuple[str | None, bool | None]:
    """Link text and ordinary file bytes can hash identically."""
    if row is not None:
        return row.after_hash, row.after_symlink
    return (original.content_hash, original.is_symlink) if original else (None, False)


def _guarded_landings(
    log: MutationLog, aliases: dict[str, str], indices: set[int], store: SnapshotStore
) -> Iterable[tuple[int, str]]:
    """Guard writes and intervening edits observed by a later no-op file tool."""
    previous: dict[str, ShellEndpoint] = {}
    for period in sorted(log.periods, key=lambda p: p.period_index):
        index = period.period_index
        chat = isinstance(period, TurnMutations)
        for row in period.mutations:
            name = aliases.get(row.path, row.path)
            if chat and not row.proves_no_change:
                previous[name] = ShellEndpoint(row.after_hash, row.after_symlink, row.after_skip)
                if row.old_path and row.operation is MutationOp.MOVE:
                    old = aliases.get(row.old_path, row.old_path)
                    if old != name:
                        previous[old] = ShellEndpoint(None, False)
            if index not in indices:
                continue
            guarded = (
                row.source in (MutationSource.SHELL, MutationSource.IMPLICIT)
                or row.move_sources
                or row.copy_source
                or row.read_inputs is not None
            )
            if not guarded:
                if not chat:
                    continue
                if row.proves_no_change:
                    prior = previous.get(name)
                    if prior is None:
                        continue
                    snap = log.snapshots.get(MutationLog.snapshot_key(row.path, index))
                    if snap is None:
                        # A rejected edit or a failed publication has no backup
                        # of any intervening edits. Check the last real output.
                        current = store.probe(row.path)
                        if current.skip_reason is None and prior == ShellEndpoint(
                            current.content_hash, current.is_symlink
                        ):
                            continue
                    elif (
                        prior.digest == row.before_hash
                        and prior.is_symlink == row.before_symlink
                        and prior.matches(snap)
                    ):
                        continue
            yield index, row.path
            if row.old_path:
                yield index, row.old_path


def _retained_landings(
    candidates: Iterable[str],
    dependencies: Mapping[str, Collection[str]],
    results: Iterable[RestoreResult],
    *,
    excluded: Collection[str] = (),
    live_copies: Collection[str] = (),
    redundant: Callable[[str], bool],
) -> set[str]:
    """Carry skipped copies forward unless their source was safely restored."""
    restored: set[str] = set()
    protected = {landing_key(path) for path in (*excluded, *live_copies)}
    for result in results:
        if result.ok:
            restored.add(result.path)
        else:
            # A failed landing can contain a later user edit, even when
            # the original move source was restored successfully.
            protected.add(landing_key(result.path))
    satisfied = {
        path
        for path in dependencies.keys() - blocked_landings(dependencies, restored)
        if path not in restored and landing_key(path) not in protected and redundant(path)
    }
    # Candidates and results use the verified spellings from the same plan.
    # A case-folding collision alone must never release another file's guard.
    return set(candidates) - (restored | satisfied)


@dataclass
class CheckpointMoves:
    """Only guards newly added for a pending restore may be released."""

    changed: bool = False
    # Keep the live, earlier snapshot so checkpoint release observes the
    # same decision made by rollback_turns under the workspace grant.
    temporary: dict[str, FileSnapshot | None] = field(default_factory=dict)

    def released_keys(self, results: list[RestoreResult]) -> list[str]:
        # rollback_turns has already checked the restored sources, skipped
        # entries and aliases under the workspace grant. Do not infer those
        # identities again after files have moved or disappeared.
        if not results:
            return []
        return [
            key
            for key, snapshot in self.temporary.items()
            if snapshot is not None and not snapshot.from_before_unbacked_move
        ]


def _file_parent_continues(before: ParentChain, after: ParentChain) -> bool:
    """File tools can create missing directories, but cannot replace an existing ancestor."""
    for level, identity in enumerate(before):
        if identity != MISSING_PARENT:
            return parent_continues(before[level:], after[level:])
    return False


def _rollback_aliases(periods: list[MutationPeriod], *, protect_missing: bool = False) -> dict[str, str]:
    """Use the first spelling in this window. Only probe the filesystem on collisions.

    Missing aliases may extend a guard on earlier snapshots, never select a backup.
    """
    aliases: dict[str, str] = {}
    candidates: dict[str, list[str]] = {}
    for period in periods:
        for mutation in period.mutations:
            for path in (mutation.old_path, mutation.path):
                if not path or path in aliases:
                    continue
                key = spelling_key(path)
                names = candidates.setdefault(key, [])
                if path in names:
                    continue
                for name in names:
                    if same_directory_entry(name, path, protect_missing=protect_missing):
                        aliases[path] = name
                        break
                else:
                    names.append(path)
    return aliases


class _ProvenanceBadges:
    """Accumulates per-path provenance badge state while folding summaries.

    Shared by the turn and session summary folds so both apply the same
    rules: a ``FOREIGN`` row never contributes endpoints (and a path
    with only foreign rows is absent); a path that mixes foreign rows
    with ours renders contested (disk may differ from "our" after);
    ``inferred`` marks folds whose net change includes window-diff
    inference.  MOVE rows badge both ``path`` and ``old_path``,
    mirroring rollback's two-path treatment.
    """

    def __init__(self) -> None:
        self._foreign: set[str] = set()
        self._contested: set[str] = set()
        self._inferred: set[str] = set()

    def observe(self, m: FileMutation) -> bool:
        """Register one row; True when it is FOREIGN (caller skips folding)."""
        targets = (m.path, m.old_path) if m.old_path else (m.path,)
        if m.provenance is MutationProvenance.FOREIGN:
            self._foreign.update(targets)
            return True
        if m.contested:
            self._contested.update(targets)
        if m.provenance is MutationProvenance.ASSUMED:
            self._inferred.update(targets)
        return False

    def apply(self, result: dict[str, FileHashDiff]) -> dict[str, FileHashDiff]:
        """Set folded badges on entries (foreign-only paths are already absent)."""
        from dataclasses import replace

        for path, diff in result.items():
            contested = path in self._contested or path in self._foreign
            inferred = path in self._inferred
            if contested != diff.contested or inferred != diff.inferred:
                result[path] = replace(diff, contested=contested, inferred=inferred)
        return result


@dataclass(eq=False, slots=True)
class ShellCapture:
    """One tool's before evidence and its original ledger period."""

    owner: MutationTracker
    period: MutationPeriod
    hashes: dict[str, str | None]
    prior_count: int
    before: dict[str, FileSnapshot | BlobSaveResult] = field(default_factory=dict)
    cached_links: set[str] = field(default_factory=set)
    released_paths: set[str] = field(default_factory=set)
    # A file tool can see an existing file before this command reports whether
    # it created it. Keep that first observation as the fallback for an idle shell.
    unclaimed_absences: dict[str, FileSnapshot | None] = field(default_factory=dict)
    interrupted: dict[str, FileSnapshot] = field(default_factory=dict)
    created: set[str] = field(default_factory=set)
    pinned: set[str] = field(default_factory=set)
    truncated: bool = False
    limited_roots: list[str] = field(default_factory=list)
    accepted: bool = False
    discarded: bool = False
    prepare: Callable[[dict], Awaitable[None]] | None = None

    def accept(self) -> None:
        """Accept without waiting for the tracker lock at the tool commit point."""
        if not self.accepted and not self.discarded:
            self.accepted = True
            if self.truncated:
                self.period.detection_truncated = True
                for path in self.limited_roots:
                    if len(self.period.limited_roots) < 8 and path not in self.period.limited_roots:
                        self.period.limited_roots.append(path)
            self.owner._committed_shell_captures.append(self)


@dataclass(frozen=True, slots=True)
class ShellBackup:
    """Stored endpoints available before a group of Shell rows is published."""

    path: str
    operation: MutationOp
    after: BlobSaveResult
    prior: BlobSaveResult | None
    parent_id: ParentChain
    snapshot: FileSnapshot | None = None
    git_before: BlobSaveResult | None = None


class MutationTracker:
    """Records file mutations and manages per-execution snapshots.

    Two layers of state tracking:

    1. **Turn-level snapshots** (``_ensure_snapshot``): captured once per
       (path, turn) at the first mutation.  Used for rollback — represents
       the file state at the *start* of the turn.

    2. **Last-known hash** (``_last_known_hash``): tracks the most recent
       observed content hash for each path *within the current turn*.
       Updated after every ``record_after()`` and shell ``record()``.
       Used to set accurate ``before_hash`` on each ``FileMutation`` so
       per-mutation DiffView shows the *incremental* change, not a diff
       against the turn-start state.

    Live write/lock inputs resolve their parent directories once, keeping
    the final entry (including symlinks) distinct. All producers then share
    the earliest snapshot and hash chain. Persisted paths and snapshot keys
    remain lexical: later link retargeting must not reinterpret history.
    """

    def __init__(self, store: SnapshotStore) -> None:
        from chrys.service.tools.session_tmp import session_tmp_root

        self._store = store
        self.session_tmp_root = session_tmp_root(store.mutations_dir.parent)
        self._log = MutationLog()
        self._directory_rows: dict[str, dict[str, list[FileMutation]]] = {}
        self._pending_shell_captures: set[ShellCapture] = set()
        self._committed_shell_captures: deque[ShellCapture] = deque()
        self._unclaimed_shell_hashes: set[str] = set()
        # Tracks which (path, turn_id) pairs have been snapshotted
        self._snapshotted: set[str] = set()  # uses MutationLog.snapshot_key
        # Last-known content hash per normalized path within the current turn.
        # Cleared on start_turn().  Enables accurate per-mutation before_hash
        # when the same file is mutated multiple times in one turn.
        self._last_known_hash: dict[str, str | None] = {}
        # Companion to _last_known_hash: why the last-known content backup
        # was withheld (SnapshotPolicy skip), or None when the hash is real
        # or the file was absent.  Keyed/cleared identically.
        self._last_known_skip: dict[str, SnapshotSkipReason | None] = {}
        # Per-file asyncio locks for serializing concurrent mutations to the
        # same file. The Chrys tool loop dispatches parallel tool calls via
        # asyncio.gather(); these locks ensure that record() → call_next() →
        # record_after() for the same file execute sequentially, keeping the
        # _last_known_hash chain accurate.  Acquired/released from the event
        # loop thread only (never from run_in_executor threads).
        self._file_locks: dict[str, asyncio.Lock] = {}
        # Serializes shell / implicit-detection windows inside a session so
        # before/after observers do not attribute another concurrent shell or
        # skill subprocess to the current tool call.
        self._implicit_window_lock = asyncio.Lock()
        # Protects tracker state because mutation finalization still performs
        # some recording work from executor threads.  Keep asyncio locks above
        # event-loop-only; this lock guards plain Python state and blob refs.
        self._state_lock = RLock()

    @property
    def log(self) -> MutationLog:
        """The underlying mutation log (read-only access)."""
        return self._log

    @property
    def store(self) -> SnapshotStore:
        """The snapshot store backing this tracker."""
        return self._store

    def with_locked_log(self, fn: Callable[[MutationLog], _T]) -> _T:
        """Run ``fn`` on the log under the tracker's state lock.

        Generic synchronization seam for components that read or
        re-attribute log rows without the tracker knowing about them
        (cross-session coordination reclassifies provenance this way —
        the tracker itself stays coordination-unaware).  Re-entering
        tracker methods from ``fn`` is safe (RLock), but ``fn`` must
        not block on I/O while holding the lock.
        """
        with self._state_lock:
            return fn(self._log)

    def begin_shell_capture(self) -> ShellCapture | None:
        # Period and cache switches run on the event loop. A worker checks
        # this identity under the state lock before writing any backup.
        try:
            period = self._log.periods[-1]
        except IndexError:
            return None
        return ShellCapture(self, period, self._last_known_hash, len(period.mutations))

    def _shell_capture_is_live(self, capture: ShellCapture) -> bool:
        return (
            capture.owner is self
            and not capture.discarded
            and self._last_known_hash is capture.hashes
            and bool(self._log.periods)
            and self._log.periods[-1] is capture.period
        )

    def stage_shell_backup(
        self,
        capture: ShellCapture,
        path: str,
        operation: MutationOp,
        *,
        calibrated: bool,
        before_data: bytes | None,
    ) -> ShellBackup | None:
        """Store one file's endpoints under the ordinary per-file backup lock."""
        with self._state_lock:
            self._adopt_shell_captures()
            if not self._shell_capture_is_live(capture):
                return None
            self._pending_shell_captures.add(capture)
            norm = entry_display_path(path)
            if _is_reserved_stored_path(norm):
                return ShellBackup(norm, operation, BlobSaveResult(None), None, ())
            snapshot = None
            git_before = None
            index = capture.period.period_index
            try:
                if calibrated:
                    if before_data is not None and norm not in self._last_known_hash:
                        git_before = self._store.save_data_as_blob(before_data, note_created=capture.created.add)
                elif (
                    operation is not MutationOp.CREATE
                    and MutationLog.snapshot_key(norm, index) not in self._snapshotted
                ):
                    snapshot = self._store.save(norm, index, note_created=capture.created.add)
            except OSError:
                logger.warning("Failed to back up the before state for %s", norm, exc_info=True)
                if calibrated:
                    git_before = BlobSaveResult(None, SnapshotSkipReason.UNREADABLE)
                else:
                    snapshot = FileSnapshot(
                        path=norm, period_index=index, existed=True, skip_reason=SnapshotSkipReason.UNREADABLE
                    )
            parent = parent_chain(norm)
            after = self._save_shell_after(norm, note_created=capture.created.add)
            for endpoint in (snapshot, git_before, after):
                if endpoint is not None and endpoint.content_hash is not None:
                    capture.pinned.add(endpoint.content_hash)
            return ShellBackup(norm, operation, after, self._known_shell_endpoint(norm), parent, snapshot, git_before)

    @contextmanager
    def shell_recording(
        self, capture: ShellCapture | None, backups: dict[str, ShellBackup] | None = None
    ) -> Generator[bool]:
        """Keep a command's rows and their attribution in one ledger update."""
        with self._state_lock:
            self._adopt_shell_captures()
            live = bool(self._log.periods) and (capture is None or self._shell_capture_is_live(capture))
            if live and capture is not None and capture.released_paths and backups:
                self._restore_shell_inputs(capture, backups)
            yield live

    def _restore_shell_inputs(self, capture: ShellCapture, backups: dict[str, ShellBackup]) -> None:
        """Reattach the command's own inputs before recording and checking rollback safety."""
        pending = capture.released_paths
        for row in capture.period.mutations:
            if not row.proves_no_change:
                pending.discard(row.path)
                if row.old_path:
                    pending.discard(row.old_path)
        for name, backup in backups.items():
            path = backup.path
            if path not in pending:
                continue
            before = capture.before.get(path)
            if not isinstance(before, FileSnapshot):
                continue
            key = MutationLog.snapshot_key(path, capture.period.period_index)
            current = self._log.snapshots.get(key)
            if current is not None:
                # An intervening no-op can have observed the command's output.
                # Never override a different baseline or an unbacked move.
                output = ShellEndpoint(backup.after.content_hash, backup.after.is_symlink, backup.after.skip_reason)
                expected = MutationOp.MODIFY if before.existed else MutationOp.CREATE
                if backup.operation is not expected or not current.existed or current.from_before_unbacked_move:
                    continue
                if not output.matches(current):
                    continue
            self._register_snapshot(before, key=key)
            self._last_known_hash[path] = before.content_hash
            self._last_known_skip[path] = before.skip_reason
            # Reattaching this input is not a write. Only adjust the staged
            # comparison for paths whose input we actually restored.
            backups[name] = replace(backup, prior=self._known_shell_endpoint(path))

    def _known_shell_endpoint(self, path: str) -> BlobSaveResult | None:
        if path not in self._last_known_hash:
            return None
        return BlobSaveResult(self._last_known_hash[path], self._last_known_skip.get(path))

    def _save_shell_after(self, path: str, *, note_created: Callable[[str], None] | None = None) -> BlobSaveResult:
        try:
            return self._store.save_blob(path, note_created=note_created)
        except OSError:
            # A failed backup is an unknown endpoint. Keep the whole set of
            # observed paths so previous rows cannot hide a partial move.
            logger.warning("Failed to back up the after state for %s", path, exc_info=True)
            return BlobSaveResult(None, SnapshotSkipReason.UNREADABLE)

    def _apply_shell_backup(self, mutation: FileMutation, backup: ShellBackup) -> None:
        # A parallel explicit tool may have advanced this path's chain while
        # other files were being backed up. Record the current endpoint in
        # that case, just as recording this row individually would do.
        after = backup.after
        if backup.prior != self._known_shell_endpoint(backup.path):
            after = self._save_shell_after(backup.path)
            self._apply_after_blob(mutation, after)
        else:
            self._apply_after_blob(mutation, after, parent_id=backup.parent_id)

    def discard_shell_capture(self, capture: ShellCapture) -> None:
        capture.discarded = True
        # A cancelled executor may still hold the lock while writing a blob.
        # Leave that capture to cleanup_discarded_shell_captures in this case.
        if self._state_lock.acquire(blocking=False):
            try:
                self._pending_shell_captures.discard(capture)
                self._unclaimed_shell_hashes.update(capture.created)
            finally:
                self._state_lock.release()

    def finish_shell_backups(self, capture: ShellCapture, *, still_absent: Collection[str] = ()) -> None:
        with self._state_lock:
            self._adopt_shell_captures()
            self._pending_shell_captures.discard(capture)
            self._unclaimed_shell_hashes.update(capture.created)
            if capture.accepted and self._shell_capture_is_live(capture):
                self._release_unused_absences(capture, still_absent)

    def _release_unused_absences(self, capture: ShellCapture, still_absent: Collection[str]) -> None:
        """Release missing targets only after the last observing command finishes."""
        unused = capture.unclaimed_absences
        # An incomplete scan can miss a write. Keep those baselines regardless
        # of which observer owns them, except where the after-scan proved absence.
        uncertain = capture.before.keys() - still_absent if capture.truncated else set()
        for path in unused.keys() & uncertain:
            del unused[path]
        for pending in self._pending_shell_captures:
            if not pending.accepted or not self._shell_capture_is_live(pending):
                continue
            for path in pending.unclaimed_absences.keys() & uncertain:
                del pending.unclaimed_absences[path]
            for path in unused.keys() & pending.before.keys():
                pending.unclaimed_absences[path] = unused.pop(path)
        for path, fallback in unused.items():
            key = MutationLog.snapshot_key(path, capture.period.period_index)
            snapshot = self._log.snapshots.get(key)
            if snapshot is not None and not snapshot.existed and not snapshot.from_before_unbacked_move:
                if fallback is None:
                    self._drop_unused_snapshot(path, key)
                else:
                    self._register_snapshot(fallback, key=key)
                    if self._last_known_hash.get(path) is None and self._last_known_skip.get(path) is None:
                        self._last_known_hash[path] = fallback.content_hash
                        self._last_known_skip[path] = fallback.skip_reason

    def _drop_unused_snapshot(self, path: str, key: str) -> None:
        del self._log.snapshots[key]
        self._snapshotted.discard(key)
        self._last_known_hash.pop(path, None)
        self._last_known_skip.pop(path, None)

    def _prepare_shell_before(
        self, paths: list[str], capture: ShellCapture, *, refresh_cached: bool, normalized: bool = False
    ) -> None:
        prior_rows: dict[str, list[FileMutation]] | None = None
        classifier = MutationPathClassifier() if not normalized else None
        for path in paths:
            with self._state_lock:
                if not self._shell_capture_is_live(capture):
                    return
                self._adopt_shell_captures()
                self._pending_shell_captures.add(capture)
                norm = path if normalized else entry_display_path(path)
                if classifier is not None and _is_reserved_stored_path(norm, classifier=classifier):
                    continue
                index = capture.period.period_index
                key = MutationLog.snapshot_key(norm, index)
                needs_snapshot = key not in self._snapshotted or self._protected_snapshot(key)
                if norm in capture.before:
                    continue
                # Retry and reload clear the live cache, not the period's history.
                # A prior command can also observe a path without writing a row.
                previous = None
                if not needs_snapshot:
                    if prior_rows is None:
                        prior_rows = {}
                        for row in islice(capture.period.mutations, capture.prior_count):
                            prior_rows.setdefault(spelling_key(row.path), []).append(row)
                    prior = _latest_entry_write(norm, reversed(prior_rows.get(spelling_key(norm), [])))
                    previous = _prior_version(prior, self._log.snapshots[key])
                    # The cached value under an older spelling is stale.
                    # Never invalidate a concurrent writer's newer observation.
                    if prior and prior.path != norm and len(capture.period.mutations) == capture.prior_count:
                        self._last_known_hash.pop(norm, None)
                        self._last_known_skip.pop(norm, None)
                    # A missing snapshot may be released by a rejected file
                    # call before this command is accepted. Capture it locally.
                    if (
                        not refresh_cached
                        and norm in self._last_known_hash
                        and (self._log.snapshots[key].existed or self._last_known_hash[norm] is not None)
                    ):
                        if previous[1]:
                            capture.cached_links.add(norm)
                        continue
                saved = self._store.save(norm, index, note_created=capture.created.add)
                if previous and saved.content_hash and previous != (saved.content_hash, saved.is_symlink):
                    capture.interrupted[norm] = saved
                if not self._shell_capture_is_live(capture):
                    return
                capture.before[norm] = saved
                if saved.content_hash is not None:
                    capture.pinned.add(saved.content_hash)
                if saved.skip_reason is SnapshotSkipReason.UNREADABLE:
                    capture.truncated = True

    def capture_interrupted_version(self, capture: ShellCapture, path: str, digest: str) -> None:
        """Keep a newly observed version until we know if the command displaced it."""
        with self._state_lock:
            if not self._shell_capture_is_live(capture) or path in capture.before or _is_reserved_path(path):
                return
            saved = self._store.save(path, capture.period.period_index, note_created=capture.created.add)
            if saved.content_hash == digest:
                capture.interrupted[path] = saved
                capture.pinned.add(digest)
            else:
                capture.truncated = True

    def retain_displaced_backups(self, capture: ShellCapture, paths: Iterable[str]) -> None:
        """Keep backed-up prior versions for landings dropped by move/alias filters."""
        classifier = MutationPathClassifier()
        with self._state_lock:
            for path in paths:
                if _is_reserved_path(path, classifier=classifier):
                    continue
                saved = capture.interrupted.get(path) or capture.before.get(path)
                if not isinstance(saved, FileSnapshot) or not saved.existed or saved.content_hash is None:
                    continue
                self._retain_recovery_copy(replace(saved, from_before_unbacked_move=True), classifier=classifier)

    def note_shell_detection_truncated(self, capture: ShellCapture | None) -> None:
        if capture is None:
            self.mark_detection_truncated()
        else:
            capture.truncated = True
            if capture.accepted:
                capture.period.detection_truncated = True

    def _adopt_shell_captures(self) -> None:
        while self._committed_shell_captures:
            capture = self._committed_shell_captures.popleft()
            period = capture.period
            # A period switch adopts committed captures before replacing
            # the current period. A retired owner cannot register new rows.
            if not self._shell_capture_is_live(capture):
                self._pending_shell_captures.discard(capture)
                self._unclaimed_shell_hashes.update(capture.created)
                continue
            used: set[str] = set()
            for path, saved in capture.before.items():
                # Acceptance can follow a rejected file call. Only recording
                # an actual change may reclaim that command's released input.
                if path in capture.released_paths:
                    continue
                if isinstance(saved, FileSnapshot):
                    key = MutationLog.snapshot_key(path, period.period_index)
                    if key not in self._snapshotted or (self._protected_snapshot(key) and saved.content_hash):
                        self._register_snapshot(saved, key=key)
                        if not saved.existed:
                            capture.unclaimed_absences[path] = None
                        if saved.content_hash is not None:
                            used.add(saved.content_hash)
                if path not in self._last_known_hash:
                    self._last_known_hash[path] = saved.content_hash
                    self._last_known_skip[path] = saved.skip_reason
                    if saved.content_hash is not None:
                        used.add(saved.content_hash)
            # Keep the capture until finish_shell_backups. Its before image
            # can still be needed by a shell whose rows have not arrived.
            self._unclaimed_shell_hashes.update(capture.created - used)

    def cleanup_discarded_shell_captures(self) -> None:
        """Reclaim new blobs left by rejected calls while this tracker owns the session."""
        with self._state_lock:
            self._adopt_shell_captures()
            discarded = {
                capture for capture in self._pending_shell_captures if not self._shell_capture_is_live(capture)
            }
            for capture in discarded:
                self._unclaimed_shell_hashes.update(capture.created)
            self._pending_shell_captures.difference_update(discarded)
            if self._unclaimed_shell_hashes:
                pending = self._pending_shell_hashes()
                cached = {digest for digest in self._last_known_hash.values() if digest is not None}
                in_use = pending | cached
                unused = self._unclaimed_shell_hashes - self._all_referenced_hashes(in_use)
                self._store.remove_blobs(unused)
                self._unclaimed_shell_hashes.intersection_update(in_use)

    def _pending_shell_hashes(self) -> set[str]:
        return {digest for capture in self._pending_shell_captures for digest in capture.pinned}

    # -- Turn lifecycle --

    def start_turn(self, turn_id: int) -> None:
        """Begin tracking a new agent turn.

        Must be called at the start of each ``agent.run()`` cycle,
        even if no file mutations are expected.  This ensures the
        turn timeline is continuous for multi-step rollback.

        Clears ``_last_known_hash`` so each turn starts fresh —
        the first mutation per file reads from disk.
        """
        with self._state_lock:
            self._adopt_shell_captures()
            self._log.require_chat()  # Validate the Chat-only lifecycle boundary.
            self._log.periods.append(TurnMutations(turn_id=turn_id))
            self._last_known_hash = {}
            self._last_known_skip = {}

    def start_workflow_run(self, run_id: str) -> None:
        """Open one mutation period shared by every node and retry in this run.

        The ordinal belongs to the snapshot ledger, not to a Chat turn. Persist
        the run identity beside it so history can select a run without guessing
        from the position of a node or an attempt.
        """
        with self._state_lock:
            self._adopt_shell_captures()
            if not run_id or any(isinstance(period, TurnMutations) for period in self._log.periods):
                raise ValueError("A workflow run requires a Workflow mutation ledger and a nonempty run_id")
            if any(period.scope == WorkflowRunScope(run_id) for period in self._log.periods):
                raise ValueError(f"Mutation period already exists for run {run_id}")
            ordinal = max((period.period_index for period in self._log.periods), default=0) + 1
            self._log.periods.append(RunMutations(run_id=run_id, period_index=ordinal))
            self._last_known_hash = {}
            self._last_known_skip = {}

    def reset_file_cache(self) -> None:
        """Clear per-file hash cache without starting a new turn.

        Used by retry/resume so subsequent mutations read fresh content
        from disk while still recording under the same turn.
        """
        with self._state_lock:
            self._adopt_shell_captures()
            self._last_known_hash = {}
            self._last_known_skip = {}

    def has_turn_work(self, turn_id: int) -> bool:
        """Whether a Chat turn owns mutations, incomplete detection, or snapshots."""
        with self._state_lock:
            self._adopt_shell_captures()
            return any(
                turn.turn_id == turn_id and (turn.mutations or turn.detection_truncated) for turn in self._log.turns
            ) or any(snapshot.period_index == turn_id for snapshot in self._log.snapshots.values())

    def discard_empty_turn(self, turn_id: int) -> None:
        """Forget the last no-work Chat turn before its ordinal is reused."""
        with self._state_lock:
            turn = self.current_turn
            if turn is None or turn.turn_id != turn_id:
                return
            if self.has_turn_work(turn_id):
                raise ValueError("Cannot discard a turn containing file work")
            self._log.periods.pop()
            self._last_known_hash = {}
            self._last_known_skip = {}

    def mark_detection_truncated(self) -> None:
        """Record that the active turn's implicit detection was incomplete."""
        with self._state_lock:
            if self._log.periods:
                self._log.periods[-1].detection_truncated = True

    def _retain_recovery_copy(
        self, snapshot: FileSnapshot, *, classifier: MutationPathClassifier | None = None
    ) -> None:
        if _is_reserved_stored_path(snapshot.path, classifier=classifier):
            return
        key = MutationLog.snapshot_key(snapshot.path, snapshot.period_index)
        self._log.snapshots[f"recovery:{snapshot.is_symlink}:{snapshot.content_hash}:{key}"] = snapshot

    def retain_interrupted_versions(self, capture: ShellCapture, mutations: list[FileMutation]) -> None:
        """Only accepted writes that displaced a different version need an export."""
        classifier = MutationPathClassifier()
        for row in mutations:
            if _is_reserved_stored_path(row.path, classifier=classifier):
                continue
            saved = capture.interrupted.get(row.path)
            if saved and (saved.content_hash, saved.is_symlink) != (row.after_hash, row.after_symlink):
                self._retain_recovery_copy(replace(saved, from_before_unbacked_move=True), classifier=classifier)

    @staticmethod
    def _input_lookup(inputs: Collection[str]) -> Callable[[str], str | None]:
        candidates: dict[str, list[str]] = {}
        for path in inputs:
            candidates.setdefault(spelling_key(path), []).append(path)

        def input_for(path: str) -> str | None:
            if path in inputs:
                return path
            names = candidates.get(spelling_key(path), ())
            return next((name for name in names if same_directory_entry(name, path)), None)

        return input_for

    def file_tool_inputs(self, inputs: Collection[str]) -> dict[str, ShellEndpoint]:
        """Only explicit sources whose latest write used a file tool need an extra check."""
        pending = set(inputs)
        input_for = self._input_lookup(pending)
        versions = {}
        with self._state_lock:
            for period in reversed(self._log.periods):
                for row in reversed(period.mutations):
                    if not pending:
                        return versions
                    if row.proves_no_change:
                        continue
                    name = input_for(row.path)
                    if name is None or name not in pending:
                        continue
                    pending.remove(name)
                    if row.source in (MutationSource.EDIT_FILE, MutationSource.WRITE_FILE):
                        versions[name] = row.restored_endpoint or ShellEndpoint(row.after_hash, row.after_symlink)
        return versions

    def protect_changed_inputs(self, inputs: Mapping[str, ShellEndpoint]) -> None:
        """A shell input has no mutation row. Preserve an intervening edit
        even if its output disappears before the end of the command.
        """
        with self._state_lock:
            changed = {name for name, version in self.file_tool_inputs(inputs).items() if version != inputs[name]}
            if changed:
                input_for = self._input_lookup(changed)
                paths = {s.path for s in self._log.snapshots.values() if input_for(s.path) is not None}
                self.protect_unbacked_moves(paths.__contains__, unverified={landing_key(path) for path in paths})

    def protect_unbacked_moves(self, protected: Callable[[str], bool], *, unverified: Collection[str] = ()) -> None:
        """Block snapshots taken before an unbacked entry arrived."""
        with self._state_lock:
            for snapshot in self._log.snapshots.values():
                if not snapshot.from_before_unbacked_move and protected(snapshot.path):
                    snapshot.from_before_unbacked_move = True
                    snapshot.unverified_content = landing_key(snapshot.path) in unverified
                    self._last_known_hash.pop(snapshot.path, None)
                    self._last_known_skip.pop(snapshot.path, None)

    def protect_checkpoint(self, target_turn: int, snapshots: dict[str, Any]) -> CheckpointMoves:
        """Carry output protections across the swap even when no files were selected."""
        moves = CheckpointMoves()
        with self._state_lock:
            # Use the entire history so an old file-tool snapshot can match
            # a later shell write under another verified spelling.
            aliases = _rollback_aliases(self._log.periods, protect_missing=True)
            permanent = {
                (aliases.get(s.path, s.path), s.period_index)
                for key, s in self._log.snapshots.items()
                if s.from_before_unbacked_move
                and s.period_index <= target_turn
                and key == MutationLog.snapshot_key(s.path, s.period_index)
            }
            discarded = {turn.turn_id for turn in self._log.turns if turn.turn_id > target_turn}
            landings = {
                aliases.get(path, path) for _, path in _guarded_landings(self._log, aliases, discarded, self._store)
            }
            if permanent or landings:
                for key, raw in snapshots.items():
                    snap = FileSnapshot.from_dict(raw)
                    if snap.from_before_unbacked_move:
                        continue
                    landing = aliases.get(snap.path, snap.path)
                    if (landing, snap.period_index) not in permanent:
                        if landing not in landings:
                            continue
                        moves.temporary[key] = self._log.snapshots.get(key)
                    raw["from_before_unbacked_move"] = True
                    moves.changed = True
        return moves

    def _protected_snapshot(self, key: str) -> bool:
        snapshot = self._log.snapshots.get(key)
        return snapshot is not None and snapshot.from_before_unbacked_move

    @property
    def current_period(self) -> MutationPeriod | None:
        """The active execution period, shared by all its tools and nodes."""
        with self._state_lock:
            return self._log.periods[-1] if self._log.periods else None

    @property
    def current_turn(self) -> TurnMutations | None:
        """Chat-only accessor; Workflow callers use current_period."""
        with self._state_lock:
            turns = self._log.turns
            return turns[-1] if turns else None

    def get_file_lock(self, path: str) -> asyncio.Lock:
        """Get an asyncio lock for serializing concurrent mutations to a file.

        The Chrys tool loop dispatches parallel tool calls via
        ``asyncio.gather()``. Callers (middleware) acquire this lock
        before ``record()`` and release after ``record_after()`` to
        ensure the ``_last_known_hash`` chain stays accurate.

        Must be called from the event loop thread, never from
        ``run_in_executor`` threads.
        """
        norm = entry_display_path(path)
        if norm not in self._file_locks:
            self._file_locks[norm] = asyncio.Lock()
        return self._file_locks[norm]

    def get_implicit_window_lock(self) -> asyncio.Lock:
        """Lock for serializing shell and implicit mutation observation windows."""
        return self._implicit_window_lock

    # -- Recording mutations --

    def _append_mutation(
        self, period: MutationPeriod, row: FileMutation, *, file_before: FileSnapshot | None = None
    ) -> None:
        for capture in self._pending_shell_captures:
            # A file tool records before approval. Seeing the file is not
            # evidence that the pending shell created it.
            unused = capture.unclaimed_absences
            if file_before is not None and file_before.existed:
                if row.path in unused and unused[row.path] is None:
                    unused[row.path] = file_before
            else:
                unused.pop(row.path, None)
            if row.old_path:
                unused.pop(row.old_path, None)
        period.mutations.append(row)
        self._index_parents(row)

    def record(
        self,
        path: str,
        operation: MutationOp,
        source: MutationSource,
        tool_call_id: str,
        *,
        tool_operation_id: str | None = None,
        old_path: str | None = None,
        provenance: MutationProvenance | None = None,
        shell_backup: ShellBackup | None = None,
    ) -> FileMutation | None:
        """Record a file mutation.

        **Calling convention**:

        - For file tools (``write_file``, ``edit_file``): call BEFORE
          the actual write, then call :meth:`record_after` when done.
        - For shell commands: call :meth:`pre_snapshot` BEFORE execution,
          then call ``record()`` AFTER execution for each detected change
          (no ``record_after`` needed).

        The turn-level snapshot (for rollback) is taken once per (path,
        turn) via ``_ensure_snapshot``.  The per-mutation ``before_hash``
        reflects the *actual current state* of the file — using
        ``_last_known_hash`` if the file was already mutated earlier in
        this turn, or falling back to the turn-level snapshot hash.

        ``provenance`` refines attribution beyond the source-derived
        default (``None``) — e.g. a trace-confirmed shell write records
        as ``PROVEN``.

        Returns the :class:`FileMutation` or ``None`` if no active turn.
        """
        with self._state_lock:
            self._adopt_shell_captures()
            turn = self._log.periods[-1] if self._log.periods else None
            if turn is None:
                logger.warning("MutationTracker.record() called with no active turn")
                return None

            norm = shell_backup.path if shell_backup is not None else entry_display_path(path)
            if _is_reserved_stored_path(norm):
                return None

            # Shell mutations call ``record()`` AFTER execution — reading from
            # disk now (via ``_ensure_snapshot``) would capture post-exec state
            # as the turn-start snapshot.  For CREATEs the scanner discovered
            # without a pre-snapshot (e.g. a file inside a newly-created dir),
            # synthesise the correct ``existed=False`` turn-start directly;
            # otherwise the mutation's before_hash == after_hash and the entry
            # drops out of rollback-diff aggregation as net-zero.
            snap_key = MutationLog.snapshot_key(norm, turn.period_index)
            already_snapshotted = snap_key in self._snapshotted
            if source == MutationSource.SHELL and operation == MutationOp.CREATE and snap_key not in self._snapshotted:
                snap = self._register_snapshot(
                    FileSnapshot(path=norm, period_index=turn.period_index, existed=False), key=snap_key
                )
            elif shell_backup is not None and shell_backup.snapshot is not None and snap_key not in self._snapshotted:
                snap = self._register_snapshot(shell_backup.snapshot, key=snap_key)
            else:
                snap = self._ensure_snapshot(norm, turn.period_index, key=snap_key)

            # A peer may have changed the file since our previous call, even
            # within one turn. Keep the turn snapshot for rollback, but read
            # the actual pre-write endpoint for each subsequent file tool.
            file_tool = source in (MutationSource.EDIT_FILE, MutationSource.WRITE_FILE)
            before_symlink = file_tool and snap is not None and snap.is_symlink
            current = None
            if already_snapshotted and file_tool:
                current = self._store.save(norm, turn.period_index)
                if self._protected_snapshot(snap_key):
                    if current.content_hash:
                        self._register_snapshot(current, key=snap_key)
                else:
                    # The hash cache lacks entry types and is cleared by retries.
                    prior = _latest_entry_write(norm, reversed(turn.mutations))
                    if current.content_hash and (current.content_hash, current.is_symlink) != _prior_version(
                        prior, snap
                    ):
                        self._retain_recovery_copy(replace(current, from_before_unbacked_move=True))
                before_hash = current.content_hash
                before_skip = current.skip_reason
                before_symlink = current.is_symlink
            elif norm in self._last_known_hash:
                # Shell records are post-execution. Only their pre-scan can
                # supply the prior endpoint.
                before_hash = self._last_known_hash[norm]
                before_skip = self._last_known_skip.get(norm)
            else:
                before_hash = snap.content_hash if snap else None
                before_skip = snap.skip_reason if snap else None

            # For MOVE, also snapshot the old path; reserved sources are filtered.
            old_norm = None
            if old_path is not None:
                old_norm = _entry_path_unless_reserved(old_path)
                if old_norm:
                    self._ensure_snapshot(old_norm, turn.period_index)

            mutation = FileMutation(
                path=norm,
                operation=operation,
                source=source,
                tool_call_id=tool_call_id,
                tool_operation_id=tool_operation_id,
                timestamp=time.time(),
                old_path=old_norm,
                before_symlink=before_symlink,
                provisional_snapshot=snap if file_tool and not already_snapshotted else None,
                awaiting_after=file_tool,
                before_hash=before_hash,
                before_skip=before_skip,
                provenance=provenance,
            )
            self._append_mutation(turn, mutation, file_before=current)

            # For shell mutations (recorded post-execution): capture the
            # post-execution state as after_hash and update last known hash.
            # File-tool mutations set after_hash via record_after() instead.
            if source == MutationSource.SHELL:
                if shell_backup is None:
                    self.record_after(mutation)
                else:
                    self._apply_shell_backup(mutation, shell_backup)

            return mutation

    def record_unpublished_file(self, row: FileMutation) -> None:
        """Retain the tool occurrence without registering a rollback snapshot or changing a shell observation."""
        with self._state_lock:
            period = self.current_period
            if period is None:
                return
            row.t_end = time.time()
            period.mutations.append(row)
            self._index_parents(row)

    def settle_unexecuted(self, mutation: FileMutation) -> None:
        """Keep a replay slot for a file tool that never ran."""
        self._settle_unwritten_file(mutation, failed_publication=False)

    def settle_failed_publication(self, mutation: FileMutation) -> None:
        """Release the attempted publication's own baseline, retaining earlier writes."""
        self._settle_unwritten_file(mutation, failed_publication=True)

    def _settle_unwritten_file(self, mutation: FileMutation, *, failed_publication: bool) -> None:
        with self._state_lock:
            self._adopt_shell_captures()
            if failed_publication and mutation.before_skip is not None:
                # An atomic replace that never happened proves no change
                # even when we could not back up the source. Keep only the
                # replay slot, as for a write withdrawn before publication.
                mutation.before_hash = None
                mutation.before_skip = None
                mutation.before_symlink = False
            mutation.awaiting_after = False
            mutation.after_hash = mutation.before_hash
            mutation.after_symlink = mutation.before_symlink
            mutation.after_skip = mutation.before_skip
            mutation.settled = True

            # A skipped write or edit cannot establish absence for a later
            # edit. A peer may create the file before that edit starts.
            period = self.current_period
            provisional, mutation.provisional_snapshot = mutation.provisional_snapshot, None
            if period is None or mutation.before_skip is not None:
                return
            path = mutation.path
            key = MutationLog.snapshot_key(path, period.period_index)
            snapshot = self._log.snapshots.get(key)
            if snapshot is None or snapshot.from_before_unbacked_move:
                return
            if snapshot.existed:
                # Keep the no-op replay row, but let a retry after a conflict
                # back up the peer's version rather than the rejected one.
                if (
                    failed_publication
                    and snapshot is provisional
                    and not any(path in capture.before for capture in self._pending_shell_captures)
                    and not any(
                        path in (row.path, row.old_path) and not row.proves_no_change for row in period.mutations
                    )
                ):
                    self._drop_unused_snapshot(path, key)
                return
            if mutation.before_hash is not None:
                return

            slot = None
            failed_create = failed_publication and mutation.operation is MutationOp.CREATE
            sole_row = True
            for index, row in enumerate(period.mutations):
                if row is mutation:
                    slot = index
                elif path in (row.path, row.old_path):
                    if not row.proves_no_change:
                        return  # An earlier write or move still owns the baseline.
                    sole_row = False
            if slot is None:
                return
            self._drop_unused_snapshot(path, key)
            if failed_create and sole_row:
                del period.mutations[slot]
            for capture in self._pending_shell_captures:
                before = capture.before.get(path)
                if not isinstance(before, FileSnapshot) or not self._shell_capture_is_live(capture):
                    continue
                # Only a command reporting a change may reclaim its pre-scan.
                # An exclusive create failure can instead mean a peer won.
                if failed_create and not before.existed:
                    capture.released_paths.discard(path)
                    del capture.before[path]
                else:
                    capture.released_paths.add(path)

    def record_after(self, mutation: FileMutation, *, settled: bool = False) -> None:
        """Snapshot the file AFTER mutation and store the hash.

        Called after a tool (write_file, edit_file) completes to
        capture the post-mutation content for session replay diffs.
        *settled* only once the tool has returned, so nothing can still
        write the endpoint (see :attr:`FileMutation.settled`).

        Also updates ``_last_known_hash`` so subsequent mutations to
        the same file within this turn get an accurate ``before_hash``.
        """
        with self._state_lock:
            try:
                after = self._store.save_blob(mutation.path)
            except OSError:
                # Publication succeeded, but the backup failed. A later retry can fill it in.
                if mutation.awaiting_after:
                    mutation.awaiting_after = False
                    mutation.after_skip = SnapshotSkipReason.UNREADABLE
                raise
            self._apply_after_blob(mutation, after, settled=settled)

    def _apply_after_blob(
        self,
        mutation: FileMutation,
        after: BlobSaveResult,
        *,
        settled: bool = False,
        parent_id: ParentChain | None = None,
    ) -> None:
        # The output belongs to the directory observed with this operation.
        # Keep it separate from the immutable pre-operation byte snapshot.
        mutation.after_parent = parent_id or parent_chain(mutation.path)
        mutation.awaiting_after = False
        mutation.after_hash = after.content_hash
        mutation.after_symlink = after.is_symlink
        # A later file tool may have replaced a name split by an earlier
        # write. Preserve its own proof without changing Shell input lineage.
        mutation.after_revision = after.revision if settled or after.skip_reason else ()
        mutation.after_skip = after.skip_reason
        mutation.settled = settled
        mutation.provisional_snapshot = None
        # A detector's DELETE is a candidate, not proof of absence:
        # refs can move without touching the worktree, and filesystem
        # probes can fail. Only an observed missing endpoint is deleted.
        if mutation.operation is MutationOp.DELETE and (
            after.content_hash is not None or after.skip_reason is not None
        ):
            mutation.operation = MutationOp.MODIFY
        if SnapshotSkipReason.UNREADABLE in (mutation.before_skip, mutation.after_skip):
            self.mark_detection_truncated()
        norm = os.path.normpath(os.path.abspath(mutation.path))
        self._last_known_hash[norm] = after.content_hash
        self._last_known_skip[norm] = after.skip_reason

    def pre_snapshot(
        self, paths: list[str], *, capture: ShellCapture | None = None, refresh_cached: bool = False
    ) -> None:
        """Snapshot files before a shell command that may modify them.

        Called with paths identified by :class:`ShellMutationDetector` or
        :class:`WorkspaceScanner` before shell execution.  The actual
        mutation recording happens after execution via :meth:`record`.

        Also initializes ``_last_known_hash`` for files not yet tracked
        in this turn, so that post-execution ``record()`` calls get
        accurate ``before_hash`` values.
        """
        classifier = MutationPathClassifier()
        paths = [
            norm for path in paths if (norm := _entry_path_unless_reserved(path, classifier=classifier)) is not None
        ]
        if capture is not None:
            self._prepare_shell_before(paths, capture, refresh_cached=refresh_cached, normalized=True)
            return
        with self._state_lock:
            turn = self._log.periods[-1] if self._log.periods else None
            if turn is None:
                return
            for norm in paths:
                snap_key = MutationLog.snapshot_key(norm, turn.period_index)
                chain_severed = snap_key in self._snapshotted and norm not in self._last_known_hash
                snap = self._ensure_snapshot(norm, turn.period_index, key=snap_key, classifier=classifier)
                # Initialize last known hash if this is the first time we see
                # this file in the current turn.  Uses the snapshot hash
                # (avoids a redundant file read since _ensure_snapshot already
                # read and hashed the content).
                if norm not in self._last_known_hash:
                    if chain_severed:
                        # Snapshotted this turn but the content chain was
                        # cleared (retry/resume) or never completed (an
                        # interrupted write): the snapshot may predate
                        # earlier same-turn mutations, so the chain must
                        # restart from what is on disk right now.  The
                        # snapshot stays the rollback anchor untouched.
                        current = self._store.save_blob(norm)
                        self._last_known_hash[norm] = current.content_hash
                        self._last_known_skip[norm] = current.skip_reason
                    else:
                        self._last_known_hash[norm] = snap.content_hash if snap else None
                        self._last_known_skip[norm] = snap.skip_reason if snap else None

    def record_calibrated(
        self,
        path: str,
        operation: MutationOp,
        before_data: bytes | None,
        tool_call_id: str = "git_calibration",
        *,
        tool_operation_id: str | None = None,
        provenance: MutationProvenance | None = None,
        before_skip: SnapshotSkipReason | None = None,
        before_size: int | None = None,
        before_symlink: bool = False,
        before_symlink_dir: bool | None = None,
        shared_id: tuple[int, int] | None = None,
        shared_nlink: int | None = None,
        shell_backup: ShellBackup | None = None,
    ) -> FileMutation | None:
        """Record an implicit mutation detected by git calibration at turn end.

        Unlike :meth:`record`, this is called *after* the turn completes
        with explicit before-content (typically from ``git show HEAD:path``).
        The before endpoint is resolved in priority order:

        - the ``_last_known_hash`` chain (content already tracked this
          turn) — same as :meth:`record` — so a path edited by a tool and
          then by an opaque shell command does not re-attribute the tool
          edit to this command;
        - fresh *before_data*: after a retry severs the chain, the old-HEAD
          blob is this mutation's true before endpoint, even when the path
          already has a turn snapshot from the earlier attempt;
        - *before_skip* (policy withheld the oversized old blob): the event
          is recorded with the skip reason, only the backup is missing;
        - the existing turn snapshot as post-hoc fallback; and
        - the nonexistent endpoint of a Git-confirmed CREATE.

        The turn-start snapshot stays the rollback anchor in every branch:
        it is registered only when the (path, turn) key has none yet, never
        rewritten.  Sets both ``before_hash`` and ``after_hash`` on the
        mutation.
        """
        with self._state_lock:
            self._adopt_shell_captures()
            turn = self._log.periods[-1] if self._log.periods else None
            if turn is None:
                return None

            norm = shell_backup.path if shell_backup is not None else entry_display_path(path)
            if _is_reserved_stored_path(norm):
                return None
            snap_key = MutationLog.snapshot_key(norm, turn.period_index)

            if norm in self._last_known_hash:
                # Content already tracked this turn: chain from the last
                # known state so this row's diff starts where the previous
                # same-turn mutation ended, not at the turn-start snapshot.
                before_hash = self._last_known_hash[norm]
                before_skip = self._last_known_skip.get(norm)
            elif before_data is not None:
                # Fresh Git evidence beats the turn snapshot: with the chain
                # severed by a retry, the old-HEAD blob is this mutation's
                # true before endpoint.
                before_blob = shell_backup.git_before if shell_backup is not None else None
                if before_blob is None:
                    before_blob = self._store.save_data_as_blob(before_data)
                before_hash = before_blob.content_hash
                before_skip = before_blob.skip_reason
                if snap_key not in self._snapshotted:
                    self._register_snapshot(
                        FileSnapshot(
                            path=norm,
                            period_index=turn.period_index,
                            existed=True,
                            content_hash=before_hash,
                            size=len(before_data),
                            shared_id=shared_id,
                            shared_nlink=shared_nlink,
                            skip_reason=before_skip,
                            is_symlink=before_symlink,
                            # The kind is old-tree evidence supplied by the
                            # calibrator — the live filesystem is post-change
                            # and proves nothing about the old endpoint.
                            symlink_target_is_dir=before_symlink_dir if before_symlink else None,
                        ),
                        key=snap_key,
                    )
            elif before_skip is not None:
                # Policy withheld the before content (oversized old blob):
                # record the event with the skip reason; only the content
                # backup is missing.
                before_hash = None
                if snap_key not in self._snapshotted:
                    self._register_snapshot(
                        FileSnapshot(
                            path=norm,
                            period_index=turn.period_index,
                            existed=True,
                            size=before_size or 0,
                            skip_reason=before_skip,
                            is_symlink=before_symlink,
                        ),
                        key=snap_key,
                    )
            elif snap_key in self._snapshotted:
                # Snapshotted this turn but no fresh evidence for this pass:
                # calibration runs post-hoc, so the snapshot is the only
                # before endpoint left.
                snap = self._log.snapshots.get(snap_key)
                before_hash = snap.content_hash if snap else None
                before_skip = snap.skip_reason if snap else None
            else:
                # No before-data and no pre-snapshot (untracked new file)
                before_hash = None
                before_skip = None
                self._register_snapshot(
                    FileSnapshot(path=norm, period_index=turn.period_index, existed=False),
                    key=snap_key,
                )

            mutation = FileMutation(
                path=norm,
                operation=operation,
                source=MutationSource.IMPLICIT,
                tool_call_id=tool_call_id,
                tool_operation_id=tool_operation_id,
                timestamp=time.time(),
                before_hash=before_hash,
                before_skip=before_skip,
                provenance=provenance,
            )
            if shell_backup is None:
                self.record_after(mutation)
            else:
                self._apply_shell_backup(mutation, shell_backup)
            self._append_mutation(turn, mutation)
            return mutation

    def get_changed_files_set(self) -> set[str]:
        """Normalized absolute paths of all files mutated in the current turn.

        ``FOREIGN`` rows are excluded: a path demoted to a peer session
        must stay eligible for fresh local detection (git calibration's
        already-tracked skip), or a later real local change on it would
        be silently dropped as "already tracked".
        """
        with self._state_lock:
            turn = self._log.periods[-1] if self._log.periods else None
            if turn is None:
                return set()
            paths: set[str] = set()
            for m in turn.mutations:
                if m.provenance is MutationProvenance.FOREIGN:
                    continue
                paths.add(m.path)
                if m.old_path:
                    paths.add(m.old_path)
            return paths

    def cleanup_unused_snapshots(self) -> int:
        """Remove snapshots from the current turn that have no corresponding mutations.

        Pre-snapshots are taken eagerly before shell commands for all git-dirty
        files, in case the command modifies them.  If no mutation is recorded
        for a file, its snapshot is wasted.  This method removes those orphans
        and deletes any blob files that are no longer referenced.

        Returns the number of snapshots removed.
        """
        with self._state_lock:
            self.cleanup_discarded_shell_captures()
            turn = self._log.periods[-1] if self._log.periods else None
            if turn is None:
                return 0

            # Paths that have actual mutations in this turn
            mutated_paths: set[str] = set()
            for m in turn.mutations:
                mutated_paths.add(m.path)
                if m.old_path:
                    mutated_paths.add(m.old_path)

            # Find snapshots for this turn whose paths have no mutations
            orphan_keys: list[str] = []
            orphan_hashes: set[str] = set()
            for key, snap in self._log.snapshots.items():
                if (
                    snap.period_index == turn.period_index
                    and snap.path not in mutated_paths
                    and not snap.needs_recovery_copy
                ):
                    orphan_keys.append(key)
                    if snap.content_hash:
                        orphan_hashes.add(snap.content_hash)

            if not orphan_keys:
                return 0

            # Remove orphan snapshot entries
            for key in orphan_keys:
                del self._log.snapshots[key]
                self._snapshotted.discard(key)

            # Only delete blobs not referenced by any remaining snapshot or mutation
            if orphan_hashes:
                still_referenced = self._all_referenced_hashes()
                truly_orphaned = orphan_hashes - still_referenced
                if truly_orphaned:
                    self._store.remove_blobs(truly_orphaned)

            logger.debug(
                "cleanup_unused_snapshots: removed %d orphan snapshots for turn %d", len(orphan_keys), turn.period_index
            )
            return len(orphan_keys)

    def _ensure_snapshot(
        self,
        norm_path: str,
        turn_id: int,
        *,
        key: str | None = None,
        classifier: MutationPathClassifier | None = None,
    ) -> FileSnapshot | None:
        """Snapshot a file if not already done for this (path, turn).

        ``key`` is an optional caller-computed ``MutationLog.snapshot_key`` —
        pass it through to avoid recomputing the same string on the hot
        path (``record()`` already has it in hand).
        """
        if _is_reserved_stored_path(norm_path, classifier=classifier):
            return None
        if key is None:
            key = MutationLog.snapshot_key(norm_path, turn_id)
        if key not in self._snapshotted:
            return self._register_snapshot(self._store.save(norm_path, turn_id), key=key, classifier=classifier)
        return self._log.snapshots.get(key)

    def _register_snapshot(
        self,
        snapshot: FileSnapshot,
        *,
        key: str | None = None,
        classifier: MutationPathClassifier | None = None,
    ) -> FileSnapshot:
        """Insert a snapshot into the log and mark its (path, turn) key seen.

        Single bookkeeping primitive shared by ``_ensure_snapshot`` (disk
        read), the post-exec CREATE guard in ``record()`` (synthetic
        ``existed=False``), and ``record_calibrated`` (git-HEAD blob).
        """
        if key is None:
            key = MutationLog.snapshot_key(snapshot.path, snapshot.period_index)
        previous = self._log.snapshots.get(key)
        if previous is not None and previous.needs_recovery_copy:
            # A later edit gets its own rollback baseline. Keep the displaced
            # version under a non-path key so it can only be exported.
            self._retain_recovery_copy(previous, classifier=classifier)
        self._log.snapshots[key] = snapshot
        self._snapshotted.add(key)
        if snapshot.skip_reason is SnapshotSkipReason.UNREADABLE:
            self.mark_detection_truncated()
        return snapshot

    # -- Query methods --

    def get_period(self, scope: MutationScope) -> MutationPeriod:
        """Resolve an exact execution identity, refusing unknown targets."""
        with self._state_lock:
            for period in self._log.periods:
                if period.scope == scope:
                    return period
            raise KeyError(f"Unknown mutation scope: {scope}")

    def get_all_periods(self) -> list[MutationPeriod]:
        """All execution periods in ledger order, including empty periods."""
        with self._state_lock:
            return list(self._log.periods)

    def get_turn_mutations(self, turn_id: int) -> TurnMutations | None:
        """Chat-only query retained for conversation consumers."""
        with self._state_lock:
            return next((turn for turn in self._log.turns if turn.turn_id == turn_id), None)

    def get_all_turns(self) -> list[TurnMutations]:
        """Chat-only periods; runs cannot be mistaken for conversation turns."""
        with self._state_lock:
            return list(self._log.turns)

    def get_changed_files(self) -> list[str]:
        """Unique file paths mutated across all turns (ordered by first mutation)."""
        with self._state_lock:
            seen: dict[str, None] = {}
            for turn in self._log.periods:
                for m in turn.mutations:
                    seen.setdefault(m.path, None)
                    if m.old_path:
                        seen.setdefault(m.old_path, None)
            return list(seen)

    def get_original_snapshot(self, path: str) -> FileSnapshot | None:
        """Get the *earliest* snapshot for a file — its pre-session state.

        Used by ``/diff`` to compare original state vs current disk.
        """
        with self._state_lock:
            norm = os.path.normpath(os.path.abspath(path))
            # Prefer an already recorded identity; resolve only a new query
            # route, never rewrite a saved path after directory retargeting.
            if not any(snap.path == norm for snap in self._log.snapshots.values()):
                norm = entry_display_path(path)
            earliest: FileSnapshot | None = None
            for snap in self._log.snapshots.values():
                if snap.path == norm and (earliest is None or snap.period_index < earliest.period_index):
                    earliest = snap
            return earliest

    def get_snapshot(self, path: str, turn_id: int) -> FileSnapshot | None:
        """Chat-only snapshot lookup; runs use get_period_snapshot."""
        with self._state_lock:
            self._log.require_chat()
            return self._snapshot_at_index(path, turn_id)

    def get_period_snapshot(self, path: str, scope: MutationScope) -> FileSnapshot | None:
        """Get the file's pre-execution snapshot using an exact Turn/Run ID."""
        with self._state_lock:
            return self._snapshot_at_index(path, self.get_period(scope).period_index)

    def _snapshot_at_index(self, path: str, period_index: int) -> FileSnapshot | None:
        if _is_reserved_path(path):
            return None
        with self._state_lock:
            key = MutationLog.snapshot_key(path, period_index)
            if key not in self._log.snapshots:
                key = MutationLog.snapshot_key(entry_display_path(path), period_index)
            return self._log.snapshots.get(key)

    def get_period_file_summary(self, scope: MutationScope) -> dict[str, FileHashDiff]:
        """Net changes made by this exact Turn or Run, independent of later edits."""
        with self._state_lock:
            return self._period_file_summary(self.get_period(scope).period_index)

    def get_turn_file_summary(self, turn_id: int) -> dict[str, FileHashDiff]:
        """Chat-only file summary for the existing conversation interfaces."""
        with self._state_lock:
            turn = self.get_turn_mutations(turn_id)
            return {} if turn is None else self._period_file_summary(turn.period_index)

    def _period_file_summary(self, period_index: int) -> dict[str, FileHashDiff]:
        """Fold every touched path, including both ends of a move."""
        with self._state_lock:
            periods = [period for period in self._log.periods if period.period_index == period_index]
            return self._summarize_periods(periods)

    def get_session_file_summary(self, *, after_turn: int | None = None) -> dict[str, FileHashDiff]:
        """Return net changes across the session, or just the chat turns after a checkpoint.

        - ``before``: file state at the start of the *first* turn that
          touched the file (i.e. its pre-session state).  ``None`` means
          the file did not exist before the session.
        - ``after``: file state after the last observed endpoint. A file
          tool still publishing its change leaves the previous endpoint visible.

        MOVE mutations (``m.old_path`` set) contribute an implicit
        DELETE on the old path — consistent with ``get_changed_files``
        and ``get_rollback_plan``.

        Entries with ``is_net_zero`` (no provable net change — hashes
        match and existence didn't flip) are excluded.  This gives the
        true session-wide before/after state for every file that was
        meaningfully modified.  Skip-marked creates/deletes ARE included
        (existence changed even though both hashes read ``None``); the
        fully-skipped modify is the one skip case that stays excluded.

        Turns are iterated in ``turn_id`` order so "earliest before" and
        "latest after" are chronological, not insertion-order — session
        restore / retry paths can append turns with non-monotonic ids.

        ``FOREIGN`` rows are excluded from the fold — see
        :meth:`get_turn_file_summary` — and folded ``contested`` /
        ``inferred`` badges are set on the surviving entries.
        """
        with self._state_lock:
            periods = self._log.periods
            if after_turn is not None:
                periods = [turn for turn in self._log.turns if turn.turn_id > after_turn]
            return {path: diff for path, diff in self._summarize_periods(periods).items() if not diff.is_net_zero}

    def _summarize_periods(self, periods: Iterable[MutationPeriod]) -> dict[str, FileHashDiff]:
        """One fold for both period and session summaries, including MOVE sources."""
        with self._state_lock:
            result: dict[str, FileHashDiff] = {}
            original_links: set[str] = set()
            badges = _ProvenanceBadges()
            classifier = MutationPathClassifier()

            def _set_before_if_first(path: str, turn_id: int) -> tuple[str | None, SnapshotSkipReason | None]:
                """Record earliest before_hash/skip for ``path``; return them."""
                if path not in result:
                    snap_key = MutationLog.snapshot_key(path, turn_id)
                    snap = self._log.snapshots.get(snap_key)
                    before = snap.content_hash if snap else None
                    before_skip = snap.skip_reason if snap else None
                    if snap and snap.is_symlink:
                        original_links.add(path)
                    result[path] = FileHashDiff(before=before, after=None, before_skip=before_skip)
                    return before, before_skip
                return result[path].before, result[path].before_skip

            for turn in sorted(periods, key=lambda period: period.period_index):
                for m in turn.mutations:
                    if m.awaiting_after:
                        continue
                    if badges.observe(m):
                        continue  # foreign row — never folds into endpoints
                    projected = project_mutation_endpoints(
                        m.path,
                        m.operation,
                        m.old_path,
                        before_hash=m.before_hash,
                        before_skip=m.before_skip,
                        classifier=classifier,
                    )
                    if projected is None:
                        continue
                    if projected.source_delete:
                        old_before, old_before_skip = _set_before_if_first(projected.path, turn.period_index)
                        result[projected.path] = FileHashDiff(
                            before=old_before, after=None, before_skip=old_before_skip
                        )
                        continue
                    # A rejected publication can keep its before/after hashes
                    # for replay while releasing its provisional baseline.
                    if _observed_absence_only(m) or (
                        m.proves_no_change
                        and MutationLog.snapshot_key(m.path, turn.period_index) not in self._log.snapshots
                    ):
                        continue
                    # A denied or interrupted edit can observe a temporary
                    # version without changing it. Keep the last real change
                    # in the summary without treating the tool as settled.
                    if (
                        m.path in result
                        and m.endpoints_match
                        and (m.settled or m.source in (MutationSource.WRITE_FILE, MutationSource.EDIT_FILE))
                    ):
                        continue
                    before, before_skip = _set_before_if_first(m.path, turn.period_index)
                    diff_type = (
                        EntryTypeChange
                        if m.after_symlink is not None and (m.path in original_links) != m.after_symlink
                        else FileHashDiff
                    )
                    result[m.path] = diff_type(
                        before=before,
                        after=m.after_hash,
                        before_skip=before_skip,
                        after_skip=m.after_skip,
                    )

                    # MOVE: old_path is effectively deleted (its content moved away).
                    if projected.old_path:
                        old_before, old_before_skip = _set_before_if_first(projected.old_path, turn.period_index)
                        result[projected.old_path] = FileHashDiff(
                            before=old_before, after=None, before_skip=old_before_skip
                        )

            return badges.apply(result)

    def get_file_edit_snapshots(self) -> list[tuple[str | None, str | None]]:
        """Decode file-tool snapshot refs, preserving unavailable endpoints as ``None``."""
        from chrys.foundation.text.encoding import decode_bytes

        def read_endpoint(content_hash: str | None, skip: SnapshotSkipReason | None) -> str | None:
            if content_hash is None:
                return "" if skip is None else None
            data = self._store.read_blob(content_hash)
            return decode_bytes(data) if data is not None else None

        return [
            (read_endpoint(ref.before, ref.before_skip), read_endpoint(ref.after, ref.after_skip))
            for ref in self.get_file_edit_snapshot_refs()
        ]

    def get_file_edit_snapshot_refs(self) -> list[FileEditSnapshotRef]:
        """Return before/after blob hashes for all file-tool mutations, in order."""
        with self._state_lock:
            _file_sources = {MutationSource.WRITE_FILE, MutationSource.EDIT_FILE}
            results: list[FileEditSnapshotRef] = []
            for turn in self._log.periods:
                for m in turn.mutations:
                    if m.source not in _file_sources:
                        continue
                    results.append(
                        FileEditSnapshotRef(
                            before=m.before_hash,
                            after=m.after_hash,
                            before_skip=m.before_skip,
                            after_skip=m.after_skip,
                            tool_operation_id=m.tool_operation_id,
                        )
                    )
            return results

    # -- Rollback --

    def _has_blob(self, content_hash: str, blob_cache: dict[str, bool] | None = None) -> bool:
        """Return whether *content_hash* exists on disk, optionally memoized in *blob_cache*."""
        if blob_cache is not None:
            cached = blob_cache.get(content_hash)
            if cached is None:
                cached = self._store.blob_exists(content_hash)
                blob_cache[content_hash] = cached
            return cached
        return self._store.blob_exists(content_hash)

    def _snapshot_is_restorable(self, snap: FileSnapshot, blob_cache: dict[str, bool] | None = None) -> bool:
        """Return whether *snap* is restorable from metadata and on-disk blob availability."""
        return not self._snapshot_policy_blocked(snap) and not self._snapshot_blob_missing(snap, blob_cache)

    @staticmethod
    def _snapshot_policy_blocked(snap: FileSnapshot) -> bool:
        return not snap.restorable

    def _snapshot_blob_missing(self, snap: FileSnapshot, blob_cache: dict[str, bool] | None = None) -> bool:
        return (
            snap.restorable
            and snap.existed
            and (snap.content_hash is None or not self._has_blob(snap.content_hash, blob_cache))
        )

    def _build_rollback_plan(self, rolled_back: list[MutationPeriod]) -> RollbackPlan:
        """Earliest-wins restore plan over ``rolled_back`` turns.

        Caller must hold ``_state_lock``.

        Paths whose rows all prove no change (equal hashes, no skips or
        moves) are omitted outright, without a safety exclusion.

        Safety filters run AFTER earliest-wins selection; every unsafe
        path is reported via :attr:`RollbackPlan.exclusions`:

        1. **Provenance** — a path touched by a ``FOREIGN`` row, or by a
           ``contested`` row, is excluded outright (poisoning-style):
           restoring "our" pre-window snapshot over a path a peer
           session also wrote would revert the peer's work.
        2. **Restorability** — a non-restorable earliest snapshot
           (content withheld by :class:`SnapshotPolicy`) excludes the
           file outright rather than silently restoring a misleading
           mid-window state.
        3. **Move safety** — a MOVE is atomic for rollback: when the
           source's pre-window content is unrecoverable, deleting (or
           overwriting) the destination would destroy the only surviving
           copy, so the destination is excluded too.  Applied through
           the explicit ``old_path`` pairing (with chronological
           propagation across chained moves), plus a conservative
           fallback for scanner-decomposed moves (``mv`` observed as
           independent CREATE + DELETE): if any unrecoverable-origin
           file was vacated in-window (or its after endpoint is unreadable
           and may have been vacated), every plan entry whose current
           on-disk content is skip-marked is left untouched — it may be
           that escaped content.
        """
        reserved = MutationPathClassifier().is_reserved

        periods = sorted(rolled_back, key=lambda t: t.period_index)
        aliases = {
            key: value for key, value in _rollback_aliases(periods).items() if not reserved(key) and not reserved(value)
        }
        earliest: dict[str, FileSnapshot] = {}
        observed_parents: dict[str, ParentChain] = {}
        changed_parents: set[str] = set()
        changed: set[str] = set()
        unsettled: set[str] = set()
        foreign_touched: set[str] = set()
        contested: set[str] = set()
        blob_cache: dict[str, bool] = {}
        for turn in periods:
            for m in turn.mutations:
                for raw in (m.old_path, m.path):
                    if not raw or reserved(raw):
                        continue
                    path = aliases.get(raw, raw)
                    if m.provenance is MutationProvenance.FOREIGN:
                        foreign_touched.add(path)
                    if m.contested:
                        contested.add(path)
                    if _observed_absence_only(m):
                        continue
                    if not m.proves_no_change:
                        changed.add(path)
                        if not m.settled and m.source in (MutationSource.EDIT_FILE, MutationSource.WRITE_FILE):
                            unsettled.add(path)
                        # The command may itself exchange directories. Across
                        # separate operations the same spelling alone cannot
                        # transfer an earlier backup to a different parent.
                        parent = m.restored_parent or m.after_parent
                        if raw == m.path and parent is not None:
                            previous_parent = observed_parents.get(path)
                            if previous_parent is not None and not parent_continues(previous_parent, parent):
                                changed_parents.add(path)
                            observed_parents[path] = parent
                    # A later edit can restore the surviving copy independently
                    # of a protected snapshot from before an unbacked move.
                    if path in earliest and (m.proves_no_change or not earliest[path].from_before_unbacked_move):
                        continue
                    # Keep stored keys intact for saved sessions and single-turn rollback.
                    key = MutationLog.snapshot_key(raw, turn.period_index)
                    snap = self._log.snapshots.get(key)
                    if snap is None:
                        continue
                    # A same-content rewrite can supply an earlier baseline, but
                    # its missing backup must not block a later real change.
                    if m.proves_no_change and (not snap.existed or self._snapshot_blob_missing(snap, blob_cache)):
                        continue
                    # No-op and interrupted tools may have no after-parent. A
                    # move's after-parent belongs to its destination only.
                    if m.proves_no_change or raw != m.path or not (m.restored_parent or m.after_parent):
                        baseline_parent = m.restored_parent if raw == m.path else None
                        if anchor := baseline_parent or snap.parent_id:
                            observed_parents[path] = anchor
                        elif m.proves_no_change:
                            changed_parents.add(path)
                    elif (
                        m.source in (MutationSource.WRITE_FILE, MutationSource.EDIT_FILE)
                        and snap.parent_id
                        and m.after_parent is not None
                        and not _file_parent_continues(snap.parent_id, m.after_parent)
                    ):
                        changed_parents.add(path)
                    earliest[path] = snap if snap.path == path else replace(snap, path=path)

        legacy: set[str] = set()
        dependencies: dict[str, set[str]] = {}
        poisoned: set[str] = set()
        vacated: set[str] = set()
        last_after: dict[str, SnapshotSkipReason | None] = {}
        endpoints: dict[str, ShellEndpoint] = {}
        # Carry protective dependencies even if the source deletion
        # precedes the landing in a batch or in a reloaded ledger.
        origins: dict[str, tuple[str, bool | None, str | dict[str, str]]] = {}
        inherited: dict[tuple[str, str], str | dict[str, str]] = {}
        # The earliest snapshot restores the path, but a later period
        # may have captured a different version supplied between calls.
        previous: dict[str, ShellEndpoint] = {}
        exports: dict[tuple[str, int, str | None, bool], FileSnapshot] = {}

        def preserve(snapshot: FileSnapshot) -> None:
            if reserved(snapshot.path):
                return
            # Different spellings can capture distinct drafts of one entry
            # within a single turn. Only collapse identical saved versions.
            exports[snapshot.path, snapshot.period_index, snapshot.content_hash, snapshot.is_symlink] = snapshot

        for turn in periods:
            for m in turn.mutations:
                path = aliases.get(m.path, m.path)
                if reserved(path):
                    old = aliases.get(m.old_path, m.old_path) if m.old_path else None
                    if old and not reserved(old):
                        vacated.add(old)
                        if m.operation is MutationOp.MOVE and m.source is MutationSource.SHELL:
                            endpoints[old] = m.restored_source or ShellEndpoint(
                                None, False, period_index=turn.period_index
                            )
                    continue
                move_sources = [raw for raw in m.move_sources if not reserved(raw)]
                if m.operation is MutationOp.DELETE or m.after_skip is SnapshotSkipReason.UNREADABLE:
                    # An unreadable endpoint may be a vacated move source.
                    vacated.add(path)
                if path in previous and path not in foreign_touched and path not in contested:
                    snap = self._log.snapshots.get(MutationLog.snapshot_key(m.path, turn.period_index))
                    if (
                        snap
                        and snap.content_hash
                        and snap.content_hash == m.before_hash
                        and snap != earliest.get(path)
                        and not previous[path].matches(snap)
                    ):
                        preserve(snap)
                    elif (
                        m.source in (MutationSource.WRITE_FILE, MutationSource.EDIT_FILE)
                        and m.proves_no_change
                        and m.after_parent is None
                        and m.restored_endpoint is None
                    ):
                        # An unpublished attempt is no proof that the previous
                        # output is still on disk. Recheck it at restore time.
                        endpoints.setdefault(path, previous[path])
                # An unchanged first write can supply the earliest snapshot.
                # Keep its baseline until a tool actually changes the path.
                if path not in previous or not m.proves_no_change:
                    previous[path] = ShellEndpoint(m.after_hash, m.after_symlink, m.after_skip)
                # A denied or ineffective file edit may have observed someone
                # else's bytes. Two withheld endpoints also cannot establish
                # a write. Keep the previous shell output and dependencies,
                # unless a workflow restore recorded its own observation.
                if (
                    m.source in (MutationSource.EDIT_FILE, MutationSource.WRITE_FILE)
                    and (m.proves_no_change or (m.before_skip is not None and m.after_skip is not None))
                    and m.restored_endpoint is None
                ):
                    # An atomic save can split a hard link without changing its
                    # bytes. Refresh only that name's proof, keeping the original
                    # content requirement and dependencies.
                    if m.after_hash and m.after_revision and endpoints.get(path) == m.rollback_endpoint():
                        endpoints[path] = replace(endpoints[path], output_revision=m.after_revision)
                    continue
                last_after[path] = m.after_skip
                if m.source in (MutationSource.SHELL, MutationSource.IMPLICIT) or (
                    path in endpoints and (m.settled or m.restored_endpoint is not None)
                ):
                    # Legacy shell rows predate endpoint type and origin checks.
                    # A matching digest alone never authorizes undo of those rows.
                    if m.after_symlink is None and m.source in (MutationSource.SHELL, MutationSource.IMPLICIT):
                        legacy.add(path)
                    endpoints[path] = m.restored_endpoint or m.rollback_endpoint(period_index=turn.period_index)
                previous_origin = origins.get(path)
                if not m.after_hash or m.before_hash != m.after_hash:
                    origins.pop(path, None)
                if m.after_hash:
                    if m.read_inputs is not None:
                        origins[path] = (m.after_hash, m.after_symlink, m.read_inputs)
                    elif m.copy_source:
                        origins[path] = (m.after_hash, m.after_symlink, aliases.get(m.copy_source, m.copy_source))
                    elif m.output_revision:
                        origins.pop(path, None)
                    # Non-truncating edits still consume the previous bytes.
                    if (
                        previous_origin
                        and not move_sources
                        and not m.copy_source
                        and not (m.output_revision and m.read_inputs is None)
                    ):
                        prior_inputs = previous_origin[2]
                        if isinstance(prior_inputs, str):
                            prior_inputs = {prior_inputs: previous_origin[0]}
                        combined = m.read_inputs or {}
                        if not prior_inputs.items() <= combined.items():
                            combined = combined | prior_inputs
                        origins[path] = (m.after_hash, m.after_symlink, combined)
                    for raw in move_sources:
                        source = aliases.get(raw, raw)
                        upstream = inherited.get((source, m.after_hash))
                        if upstream:
                            existing = origins.get(path)
                            if existing and existing[2] != upstream:
                                # Conflicting routes cannot authorize disposal.
                                upstream = {"": ""}
                            origins[path] = (m.after_hash, m.after_symlink, upstream)
                    if path in origins:
                        inherited[path, m.after_hash] = origins[path][2]
                for raw_source in move_sources:
                    source = aliases.get(raw_source, raw_source)
                    if path != source:
                        dependencies.setdefault(path, set()).add(source)
                if m.old_path and not reserved(m.old_path):
                    old = aliases.get(m.old_path, m.old_path)
                    vacated.add(old)
                    if old != path and m.operation is MutationOp.MOVE and m.source is MutationSource.SHELL:
                        # A single MOVE row records both the landing and
                        # the absence of its source, superseding prior edits.
                        endpoints[old] = m.restored_source or ShellEndpoint(None, False, period_index=turn.period_index)
                        dependencies.setdefault(path, set()).add(old)
                    src = earliest.get(old)
                    if src is None or not self._snapshot_is_restorable(src, blob_cache) or old in poisoned:
                        poisoned.add(path)

        # A copy is redundant only while its source still exists. If a
        # later tool removed it, reuse the ordinary move dependency graph.
        live_copies = {}
        available: dict[str, bool] = {}
        changed_keys = {landing_key(p) for p in changed}

        def available_input(src: str) -> bool:
            if src not in available:
                available[src] = (
                    bool(src)
                    and landing_key(src) not in changed_keys
                    and restore_parent_unchanged(src)
                    and os.path.lexists(src)
                )
            return available[src]

        # Resolve unambiguous moves before adding copy edges. Restoring
        # the landing undoes its own change (creation or replacement).
        # Only the original source can recover the version copied from it.
        move_landings = set(dependencies)
        moved_versions: dict[str, str] = {}
        for landing, sources in dependencies.items():
            if len(sources) != 1 or landing not in earliest or not earliest[landing].restorable:
                continue
            (original_path,) = sources
            version = endpoints.get(landing)
            if (
                version is not None
                and version.digest
                and version.is_symlink is False
                and original_path not in dependencies
                and original_path in earliest
                and version.matches(earliest[original_path])
                and endpoints.get(original_path) == ShellEndpoint(None, False)
            ):
                moved_versions[landing] = original_path

        for path, endpoint in endpoints.items():
            origin = origins.get(path)
            if not origin or origin[:2] != (endpoint.digest, endpoint.is_symlink):
                continue
            source = origin[2]
            if not source or path == source:
                continue
            if path in earliest and endpoints[path].matches(earliest[path]):
                continue
            if isinstance(source, str):
                original = earliest.get(source)
                if original and original.content_hash == endpoint.digest and source in changed:
                    dependencies.setdefault(path, set()).add(source)
                    continue
                moved_from = moved_versions.get(source)
                if moved_from and moved_from != path and path not in dependencies and endpoints[source] == endpoint:
                    # Require both writes to finish and recheck both results
                    # before discarding the copy, even after partial selection.
                    dependencies[path] = {source, moved_from}
                    continue
                # A single invocation can record several verified copies
                # before any of them enters the ledger. Follow only identical
                # file versions to a live input outside the rollback set.
                seen = {path}
                while source in changed and source not in seen and len(seen) <= 64:
                    upstream = origins.get(source)
                    if (
                        not upstream
                        or upstream[:2] != origin[:2]
                        or endpoint.is_symlink is not False
                        or not isinstance(upstream[2], str)
                        or source in move_landings
                    ):
                        break
                    seen.add(source)
                    source = upstream[2]
                source = {source: origin[0]}
            if all(available_input(src) and not same_directory_entry(src, path) for src in source):
                live_copies[path] = source
            else:
                poisoned.add(path)
                if path in earliest and earliest[path].content_hash:
                    preserve(earliest[path])

        # A landing can have travelled through temporary names or a swap.
        # Bind cleanup to the ancestor restoring these bytes, so the final
        # pre-write check verifies that version even across indirect moves.
        for path, sources in dependencies.items():
            end = endpoints.get(path)
            if not end or not end.digest or any(s in earliest and end.matches(earliest[s]) for s in sources):
                continue
            seen = {path}
            pending = list(sources)
            # Bounded search is optional: longer chains export their output.
            while pending and len(seen) <= 64:
                source = pending.pop()
                if source in seen:
                    continue
                seen.add(source)
                if source in earliest and end.matches(earliest[source]):
                    sources.add(source)
                    break
                pending.extend(dependencies.get(source, ()))

        unrecoverable_policy_escape = any(
            (snap := earliest.get(path)) is not None and not snap.restorable for path in vacated
        )
        if unrecoverable_policy_escape:
            for path in earliest:
                after_skip = last_after.get(path)
                if after_skip is not None:
                    poisoned.add(path)
        # Another session's changes are excluded even if their backups are intact.
        # The availability of those backups cannot determine whether ours are recoverable.
        protected_paths = {
            path for path, snapshot in earliest.items() if path in changed and snapshot.from_before_unbacked_move
        }
        # Explicit period selections need not be a suffix. A file tool in
        # an earlier period cannot undo a later, unselected landing.
        indices = {period.period_index for period in periods}
        unverified = legacy.copy()
        if periods and len(indices) < len(self._log.periods):
            omitted = {
                p.period_index
                for p in self._log.periods
                if p.period_index > periods[0].period_index and p.period_index not in indices
            }
            if omitted:
                history = _rollback_aliases(self._log.periods)
                selected = {history.get(path, path): path for path in earliest}
                for index, raw in _guarded_landings(self._log, history, omitted, self._store):
                    name = selected.get(history.get(raw, raw))
                    if name and earliest[name].period_index < index:
                        unverified.add(name)
        for path in unverified - foreign_touched - contested:
            if path in changed and (snap := earliest.get(path)) is not None:
                protected_paths.add(path)
                if snap.content_hash:
                    preserve(snap)
        owned_paths = changed - foreign_touched - protected_paths
        missing_paths = {
            path
            for path, snap in earliest.items()
            if path in owned_paths and self._snapshot_blob_missing(snap, blob_cache)
        }
        required_blobs: set[str] = {
            snap.content_hash
            for path, snap in earliest.items()
            if path in owned_paths and snap.restorable and snap.existed and snap.content_hash is not None
        }
        for turn in periods:
            for m in turn.mutations:
                path = aliases.get(m.path, m.path)
                if reserved(path):
                    continue
                if path in foreign_touched or path in protected_paths:
                    continue
                if not m.proves_no_change:
                    for content_hash in (m.before_hash, m.after_hash):
                        if content_hash is not None:
                            required_blobs.add(content_hash)
                            if not self._has_blob(content_hash, blob_cache):
                                missing_paths.add(path)
                if m.old_path and not reserved(m.old_path):
                    old = aliases.get(m.old_path, m.old_path)
                    if old in missing_paths:
                        missing_paths.add(path)
        window_has_missing_blob = bool(missing_paths)
        # Reason precedence (display-only, one per path): strongest
        # attribution first — not-ours beats ours-but-conflicted beats
        # content-availability mechanics.
        cancelled_edits: list[FileSnapshot] = []
        entries: list[tuple[str, FileSnapshot]] = []
        exclusions: list[tuple[str, RollbackExclusionReason]] = []
        sources = {source for names in dependencies.values() for source in names}
        for path, snap in earliest.items():
            if path not in changed:
                continue
            if path in observed_parents and observed_parents[path] != snap.parent_id:
                snap = replace(snap, parent_id=observed_parents[path])
            if path in foreign_touched:
                exclusions.append((path, RollbackExclusionReason.FOREIGN))
            elif path in contested:
                exclusions.append((path, RollbackExclusionReason.CONTESTED))
            elif path in protected_paths:
                reason = (
                    RollbackExclusionReason.MOVE_POISONED if snap.restorable else RollbackExclusionReason.UNRESTORABLE
                )
                if snap.restorable and (path in unverified or snap.unverified_content):
                    reason = RollbackExclusionReason.UNVERIFIED_CONTENT
                exclusions.append((path, reason))
            elif (
                self._snapshot_policy_blocked(snap)
                or path in changed_parents
                or not restore_parent_unchanged(path, snap.parent_id)
                or (snap.is_symlink and not restore_path_available(path))
                or (snap.parent_id is None and snap.existed and path in endpoints and endpoints[path].digest is None)
            ):
                exclusions.append((path, RollbackExclusionReason.UNRESTORABLE))
                if snap.content_hash and snap.restorable:
                    preserve(snap)
            elif path in missing_paths and (snap.existed or path not in poisoned):
                exclusions.append((path, RollbackExclusionReason.BACKUP_REMOVED))
            elif path in poisoned:
                exclusions.append((path, RollbackExclusionReason.MOVE_POISONED))
            elif (
                path not in unsettled
                and path not in endpoints
                and path not in dependencies
                and path not in sources
                and (last := previous.get(path)) is not None
                and last.matches(snap)
            ):
                # Settled file edits cancelled one another. A later user edit
                # is outside this rollback, even when restoring all files.
                cancelled_edits.append(snap)
            else:
                entries.append((path, snap))
        # Replacing one name cannot undo an in-place edit through an
        # unobserved hard link. Keep the original available for those names
        # and report partial coverage even when every visible path succeeds.
        link_counts = Counter(snap.shared_id for _, snap in entries if snap.shared_id)
        incomplete_links = False
        for _, snap in entries:
            if snap.shared_id and (not snap.shared_names_hash or link_counts[snap.shared_id] != snap.shared_nlink):
                incomplete_links = True
                if snap.content_hash:
                    preserve(snap)
        # Report skipped directories without manufacturing per-file changes.
        limited = {root for period in periods for root in period.limited_roots if not reserved(root)}
        exclusions.extend((path, RollbackExclusionReason.BACKUP_LIMIT) for path in limited - changed)
        reserved_targets = {
            path
            for period in periods
            for m in period.mutations
            for path in (m.path, m.old_path)
            if path and reserved(path)
        }
        reserved_targets.update(root for period in periods for root in period.limited_roots if reserved(root))
        excluded = {path for path, _ in exclusions}
        exclusions.extend(
            (path, RollbackExclusionReason.AUTO_MEMORY) for path in sorted(reserved_targets) if path not in excluded
        )
        exclusions.sort(key=lambda item: item[0])
        for snap in self._log.snapshots.values():
            if snap.period_index in indices and snap.needs_recovery_copy:
                preserve(snap)
        for snap in exports.values():
            if snap.content_hash is not None:
                required_blobs.add(snap.content_hash)
                if not self._has_blob(snap.content_hash, blob_cache):
                    window_has_missing_blob = True
        warnings: list[RollbackWarning] = []
        if legacy or incomplete_links or any(period.detection_truncated for period in periods):
            warnings.append(
                RollbackWarning(code="detection_incomplete", message=RollbackFileWarning.DETECTION_INCOMPLETE)
            )
        # A file-tool source already restored by the user has no visible diff.
        # It can witness a copy without granting permission to write the source.
        matched_sources = frozenset(
            path
            for path, snap in entries
            if path in sources and path not in endpoints and snap.existed and self._store.versions_present([snap])
        )
        return RollbackPlan(
            matched_sources=matched_sources,
            cancelled_edits=tuple(cancelled_edits),
            endpoints=endpoints,
            live_copies=live_copies,
            recovery_snapshots=() if window_has_missing_blob else tuple(exports.values()),
            entries=[] if window_has_missing_blob else entries,
            exclusions=exclusions,
            warnings=warnings,
            blocked_by_missing_backup=window_has_missing_blob,
            required_blobs=tuple(sorted(required_blobs)),
            aliases=aliases,
            move_sources={path: tuple(sorted(sources)) for path, sources in dependencies.items()},
        ).exclude_blocked_moves()

    def get_rollback_plan_for_periods(self, scopes: set[MutationScope]) -> RollbackPlan:
        """Build a file-only plan from exact execution identities.

        No conversation/session restoration is implied. Unknown IDs fail rather
        than silently producing an empty plan. File ownership and unavailable
        snapshot exclusions are shared with Chat rollback.
        """
        with self._state_lock:
            periods = [self.get_period(scope) for scope in scopes]
            return self._build_rollback_plan(periods)

    _PREREAD_BUDGET_BYTES = 64 * 1024 * 1024

    def prepare_rollback(self, plan: RollbackPlan, only_paths: set[str] | None = None) -> dict[str, bytes] | None:
        """Stream-verify every required rollback blob before files or history can change.

        Retains verified bytes for selected restore entries up to
        ``_PREREAD_BUDGET_BYTES`` so normal rollbacks consume the exact verified
        payload without a second fallible read, while oversized windows stay
        memory-bounded and fall back to per-file reads.
        """
        with self._state_lock:
            plan = plan._without_reserved_entries()
            if plan.blocked_by_missing_backup:
                return None
            selected_hashes: set[str] = set()
            for _, snapshot in plan.selected_entries(only_paths):
                if not snapshot.existed:
                    continue
                if snapshot.content_hash is None:
                    return None
                selected_hashes.add(snapshot.content_hash)
            to_verify = sorted(set(plan.required_blobs) | selected_hashes)
            contents: dict[str, bytes] = {}
            remaining_budget = self._PREREAD_BUDGET_BYTES
            for content_hash in to_verify:
                retain_limit = remaining_budget if content_hash in selected_hashes else 0
                ok, data = self._store.verify_blob_readable(content_hash, retain_limit=retain_limit)
                if not ok:
                    return None
                if data is not None:
                    contents[content_hash] = data
                    remaining_budget -= len(data)
            return contents

    def restore_files(
        self,
        plan: RollbackPlan,
        only_paths: set[str] | None = None,
        *,
        blob_contents: dict[str, bytes] | None = None,
        recovery_paths: list[str] | None = None,
        confirmed_versions: Mapping[str, ConfirmedEntry] | None = None,
    ) -> list[RestoreResult]:
        """Apply an already selected file plan, preserving the execution history.

        The session owner supplies locking, stale-selection checks, attribution
        refresh, persistence and result reporting. Chat's destructive rollback
        methods separately truncate its conversation mutation timeline.
        """
        with self._state_lock:
            plan = plan._without_reserved_entries()
            if blob_contents is None:
                blob_contents = self.prepare_rollback(plan, only_paths)
            if blob_contents is None:
                raise ValueError(
                    "Rollback window contains missing or unreadable backups (possibly removed by idle cleanup); file rollback refused."
                )
            results = self._restore_plan(
                plan,
                only_paths,
                blob_contents=blob_contents,
                recovery_paths=recovery_paths,
                confirmed_versions=confirmed_versions,
            )
            # Workflow retains the ledger. Bind the accepted disk version
            # to the latest occurrence without rewriting its recorded output.
            applied = {r.path for r in results if r.ok}
            if applied.difference(plan.endpoints) and isinstance(self.current_period, RunMutations):
                # The selected runs may contain only file tools, yet a later
                # rollback spanning an earlier shell write will need this
                # restored endpoint. Match spellings over that wider history.
                reserved = MutationPathClassifier().is_reserved
                aliases = {
                    key: value
                    for key, value in _rollback_aliases(self._log.periods).items()
                    if not reserved(key) and not reserved(value)
                }
                guarded = {
                    aliases.get(path, path)
                    for period in self._log.periods
                    for row in period.mutations
                    if row.source in (MutationSource.SHELL, MutationSource.IMPLICIT)
                    for path in (row.path, row.old_path)
                    if path
                }
                applied = {path for path in applied if path in plan.endpoints or aliases.get(path, path) in guarded}
            snapshots = dict(plan.entries)
            for period in reversed(self._log.periods):
                if not applied or not isinstance(period, RunMutations):
                    break
                for mutation in reversed(period.mutations):
                    path = plan.path_for(mutation.path)
                    if path in applied:
                        snap = snapshots[path]
                        mutation.restored_endpoint = ShellEndpoint(snap.content_hash, snap.is_symlink)
                        applied.remove(path)
                    if (
                        mutation.old_path
                        and mutation.operation is MutationOp.MOVE
                        and mutation.source is MutationSource.SHELL
                    ):
                        source = plan.path_for(mutation.old_path)
                        if source in applied:
                            snap = snapshots[source]
                            mutation.restored_source = ShellEndpoint(snap.content_hash, snap.is_symlink)
                            applied.remove(source)
            return results

    def get_rollback_plan(self, num_turns: int = 1) -> RollbackPlan:
        """Compute which files to restore for rolling back the last N turns.

        For each file mutated in the rolled-back turns, the snapshot
        from the *earliest* rolled-back turn that touched that file is
        used — representing the file state just before those turns began.

        Returns:
            A :class:`RollbackPlan`.  ``entries`` holds ``(path,
            snapshot)`` pairs: ``existed=False`` snapshots mean the file
            should be deleted (it was created during the rolled-back
            turns), ``existed=True`` means restore from blob.  Files
            rollback cannot safely act on are listed in ``exclusions``
            with their reason — see :meth:`_build_rollback_plan` for the
            exact filters.
        """
        with self._state_lock:
            self._log.require_chat()  # Chat rollback owns conversation truncation.
            if not self._log.periods or num_turns < 1:
                return RollbackPlan(entries=[])

            n = min(num_turns, len(self._log.periods))
            return self._build_rollback_plan(self._log.periods[-n:])

    def get_rollback_plan_for_turns(self, turn_ids: set[int]) -> RollbackPlan:
        """Compute which files to restore for rolling back explicit turn IDs.

        Unlike :meth:`get_rollback_plan`, this is independent of log
        insertion order.  Rollback controller callers use this when they
        already know the target turn and need to undo every mutation with
        ``turn_id > target_turn``.
        """
        with self._state_lock:
            self._log.require_chat()  # Chat rollback owns conversation truncation.
            if not self._log.periods or not turn_ids:
                return RollbackPlan(entries=[])

            return self._build_rollback_plan([turn for turn in self._log.periods if turn.period_index in turn_ids])

    def rollback(
        self, num_turns: int = 1, only_paths: set[str] | None = None, *, recovery_paths: list[str] | None = None
    ) -> list[RestoreResult]:
        """Execute a rollback of the last N turns.

        Restores each affected file to its pre-rollback-window state
        using :meth:`SnapshotStore.restore`, then removes the
        rolled-back turns and their snapshots from the log.

        Selection authorizes restoration of the observed shell endpoint.
        Preserve later changes to that endpoint and retain displaced backups
        if a move or a concurrent edit prevents restoration.

        Args:
            num_turns: How many most-recent turns to remove from the log.
            only_paths: If not ``None``, restore only the files whose
                absolute path is in this set.  Paths not in the set keep
                their current on-disk content — the rollback modal's
                per-file checkbox selection passes the checked paths
                here.  ``None`` preserves the historical "restore
                everything in the plan" behaviour for non-UI callers.

        Returns:
            One :class:`RestoreResult` per file in the plan (after
            ``only_paths`` filtering), carrying the per-path outcome.
            Use ``r.changed`` to count files whose on-disk state
            actually changed, ``r.ok`` for "ended up in target state
            (applied or already matched)", or inspect ``r.reason`` on
            FAILED entries for the specific failure mode.
        """
        with self._state_lock:
            self._log.require_chat()  # Chat rollback owns conversation truncation.
            if num_turns < 1:
                return []
            return self.rollback_turns(
                {turn.period_index for turn in self._log.periods[-num_turns:]},
                only_paths,
                recovery_paths=recovery_paths,
            )

    def rollback_turns(
        self,
        turn_ids: set[int],
        only_paths: set[str] | None = None,
        *,
        plan: RollbackPlan | None = None,
        blob_contents: dict[str, bytes] | None = None,
        recovery_paths: list[str] | None = None,
    ) -> list[RestoreResult]:
        """Execute a rollback for explicit turn IDs.

        This is the controller-facing variant used when the target turn
        is known.  It removes all matching turn entries from the mutation
        log, regardless of their insertion order.

        ``plan`` lets the caller execute from a pre-built
        :class:`RollbackPlan` — the engine builds the plan *first* so
        its exclusions/warnings can still be reported after this method
        removes the turns they were derived from (they cannot be
        reconstructed afterwards).  ``None`` builds the plan here.
        """
        with self._state_lock:
            self._log.require_chat()  # Chat rollback owns conversation truncation.
            if not turn_ids:
                return []

            direct = plan is None
            if plan is None:
                plan = self.get_rollback_plan_for_turns(turn_ids)
            plan = plan._without_reserved_entries()
            if blob_contents is None:
                blob_contents = self.prepare_rollback(plan, only_paths)
            if blob_contents is None:
                raise ValueError(
                    "Rollback window contains missing or unreadable backups (possibly removed by idle cleanup); file rollback refused."
                )
            # Match earlier snapshots to this window while the original
            # directory entries are still available for identity checks.
            reserved = MutationPathClassifier().is_reserved
            aliases = {
                key: value
                for key, value in _rollback_aliases(self._log.periods, protect_missing=True).items()
                if not reserved(key) and not reserved(value)
            }
            landings = {
                path for _, path in _guarded_landings(self._log, aliases, turn_ids, self._store) if not reserved(path)
            }
            results = self._restore_plan(
                plan, only_paths, blob_contents=blob_contents, discard=True, recovery_paths=recovery_paths
            )
            entries = dict(plan.entries)
            # A cancelled pair can release earlier snapshots and retire its
            # claims just like a successful restore, but only while the file
            # still matches the pre-image. Never write to make it match.
            verified_edits: dict[str, FileSnapshot] = {}
            for snap in plan.cancelled_edits:
                if not restore_parent_unchanged(snap.path, snap.parent_id):
                    continue
                try:
                    matches = self._store.versions_present([snap]) if snap.existed else entry_version(snap.path) == ()
                    if matches:
                        verified_edits[plan.path_for(snap.path)] = snap
                except OSError:
                    # Keep the earlier guard if the live version is unreadable.
                    continue

            if verified_edits:
                # Count restored sources and verified no-ops together. An
                # unchecked or failed member still blocks the entire move.
                restored_paths = {row.path for row in results if row.ok}
                settled = plan.complete_cancellations(restored_paths | verified_edits.keys())
                for path, snap in verified_edits.items():
                    if path in settled:
                        entries[path] = snap
                        results.append(RestoreResult(path, RestoreOutcome.NOOP))

            def redundant(path: str) -> bool:
                # An omitted landing has no restore result. Releasing an
                # older snapshot is safe only if the landing still holds
                # the bytes recovered at a move source.
                expected = plan.endpoints.get(path)
                snap = entries.get(path)
                if (
                    not expected
                    or not expected.digest
                    or not snap
                    or not restore_parent_unchanged(path, snap.parent_id)
                ):
                    return False
                try:
                    current = self._store.probe(path)
                    # This landing is evidence of a copy, not a pending write.
                    actual = ShellEndpoint(current.content_hash, current.is_symlink, current.skip_reason)
                    if actual != expected:
                        return False
                    return any(
                        source in entries
                        and expected.matches(entries[source])
                        and self._store.versions_present([entries[source]])
                        for source in plan.move_sources[path]
                    )
                except OSError:
                    # This optional check only releases an older guard.
                    # A failed read must not invalidate completed restores.
                    return False

            retained = _retained_landings(
                (plan.path_for(path) for path in landings),
                plan.move_sources,
                results,
                excluded=[path for path, _ in plan.exclusions],
                live_copies=plan.live_copies.keys(),
                redundant=redundant,
            )
            protected_names = {aliases.get(path, path) for path in retained}
            # Undoing a write may have just restored a user's
            # intervening edit. Earlier file-tool snapshots must not erase
            # that version on the next rollback, even after checkpoint reload.
            if landings and results:
                restored = {aliases.get(r.path, r.path): entries[r.path] for r in results if r.ok}
                for turn in sorted(self._log.turns, key=lambda t: t.turn_id, reverse=True):
                    if not restored:
                        break
                    if turn.turn_id in turn_ids:
                        continue
                    for row in reversed(turn.mutations):
                        if row.proves_no_change:
                            continue
                        name = aliases.get(row.path, row.path)
                        snap = restored.get(name)
                        if not snap or turn.turn_id >= snap.period_index:
                            continue
                        del restored[name]
                        if not ShellEndpoint(row.after_hash, row.after_symlink, row.after_skip).matches(snap):
                            protected_names.add(name)
            if protected_names:
                self.protect_unbacked_moves(lambda path: aliases.get(path, path) in protected_names)
            # A direct caller receives no preview exclusions. Report denied
            # writes even when a changed parent already ruled out restoration.
            if direct and guard.current().active:
                selected = None if only_paths is None else {plan.path_for(path) for path in only_paths}
                for path, reason in plan.exclusions:
                    if reason is not RollbackExclusionReason.UNRESTORABLE or (
                        selected is not None and path not in selected
                    ):
                        continue
                    if not restore_parent_unchanged(path):
                        try:
                            guard.check_entry_write(path)
                        except OSError as exc:
                            results.append(RestoreResult(path, RestoreOutcome.FAILED, str(exc)))
            if not any(row.recovery_error for row in results):
                # A conversation-only rollback or an omitted path must never
                # retire a publication. For a move both endpoints must be back.
                restored_paths = {row.path for row in results if row.ok}
                self._log.reverted_claims.update(
                    row.published_claim
                    for turn in self._log.turns
                    if turn.turn_id in turn_ids
                    for row in turn.mutations
                    if row.published_claim
                    and plan.path_for(row.path) in restored_paths
                    and (not row.old_path or plan.path_for(row.old_path) in restored_paths)
                )
                self._remove_turn_ids(turn_ids)
            return results

    def preview_rollback(self, plan: RollbackPlan, *, hide_matched: bool = False) -> RollbackPlan:
        """Hide stale shell restores, retaining their prior versions for recovery."""
        plan = plan._without_reserved_entries()
        if plan.blocked_by_missing_backup or not plan.endpoints or not plan.entries:
            return plan
        matched: set[str] | None = set() if hide_matched else None
        with self._state_lock:
            rows = self._restore_plan(plan, None, preview=True, matched=matched)
        blocked = {
            row.path: (
                RollbackExclusionReason.MOVE_POISONED
                if row.reason == ROLLBACK_SOURCE_NOT_RESTORED.fallback
                else RollbackExclusionReason.UNVERIFIED_CONTENT
            )
            for row in rows
            if not row.ok
        }
        projected = plan.exclude_unavailable(blocked).exclude_blocked_moves()
        return projected.without_matched(matched) if matched else projected

    def projected_restores(
        self, plan: RollbackPlan, only_paths: set[str] | None, blob_contents: dict[str, bytes]
    ) -> list[tuple[str, FileSnapshot]]:
        """Project the selected files for session restart without writing or exporting.

        A later edit can make an otherwise restorable shell endpoint or one of
        its dependencies ineligible. Actual restoration rechecks all of them.
        """
        with self._state_lock:
            plan = plan._without_reserved_entries()
            rows = self._restore_plan(plan, only_paths, blob_contents=blob_contents, preview=True)
            eligible = {row.path for row in rows if row.ok}
            return [(path, snap) for path, snap in plan.entries if path in eligible]

    def _restore_plan(
        self,
        plan: RollbackPlan,
        only_paths: set[str] | None,
        *,
        blob_contents: dict[str, bytes] | None = None,
        discard: bool = False,
        recovery_paths: list[str] | None = None,
        confirmed_versions: Mapping[str, ConfirmedEntry] | None = None,
        preview: bool = False,
        matched: set[str] | None = None,
    ) -> list[RestoreResult]:
        """Restore each snapshot best-effort or check eligibility without applying it."""

        plan = plan._without_reserved_entries()
        if preview:
            plan = plan.without_recovery_snapshots()

        # Chat clears this list after exporting before checkpoint publication.
        # Direct and workflow callers still own the history here.
        selection = plan.select(only_paths)
        if discard and not plan.prepared_recovery:
            plan = selection.preserve_omitted_versions()
        exports = list(plan.recovery_snapshots)
        if not plan.prepared_recovery:
            outputs, source_backups = selection.output_protection()
            exports.extend(outputs)
        else:
            source_backups = {}
        if exports:
            directory = self._store.preserve_swap(exports, blob_contents or {})
            if recovery_paths is not None:
                recovery_paths.append(str(directory))
        entries = dict(selection.entries)
        results: dict[str, RestoreResult] = {}
        selected = set(entries)
        verify_only = selection.verify_only
        # In-place writes affect every name of an inode. Only shell
        # observations can establish a complete group. File tools replace
        # individual entries, even when their pre-images share an inode.
        # Otherwise replace just the selected entry, leaving its peers intact.
        links: dict[tuple[int, int], list[str]] = {}
        for path, snapshot in entries.items():
            if snapshot.shared_id and snapshot.shared_names_hash:
                links.setdefault(snapshot.shared_id, []).append(path)
        invalid_links: set[str] = set()
        private_links: dict[str, PrivateLinkGroup] = {}

        def write_version(path: str) -> tuple[int, ...] | None:
            try:
                return entry_version(path)
            except OSError:
                return None

        # Chat captures versions when preparing the direct restore or preview.
        # Workflows bind them to the confirmation token. Check both identically,
        # including Shell restores that use their own final write callback.
        pinned = (
            {path: entry.version for path, entry in confirmed_versions.items()}
            if confirmed_versions is not None
            else plan.write_versions
        )
        # Only a second selected write can encounter a link removed by
        # this batch. Never stream withheld bytes for a single selected name.
        groups: dict[EntryVersion, list[str]] = {}
        for path in entries:
            if path in verify_only or path in selection.blocked:
                continue
            version = pinned.get(path)
            # entry_version uses lstat: replacing one name also drops the
            # link count of a hard-linked symlink, without touching its target.
            if (
                isinstance(version, EntryVersion)
                and version.inode
                and version.links > 1
                and (stat.S_ISREG(version.mode) or stat.S_ISLNK(version.mode))
            ):
                groups.setdefault(version, []).append(path)
        shared: dict[str, SharedOutput] = {}
        for version, paths in groups.items():
            if len(paths) > 1:
                shared.update(dict.fromkeys(paths, SharedOutput(version)))

        # A split is safe only when each name is independently accounted for.
        # Keep its identity stable through the normal content and pre-write checks.
        split_versions: dict[str, tuple[int, ...]] = {}

        def independent_output(path: str, version: tuple[int, ...]) -> bool:
            expected = plan.endpoints[path]
            if expected.skip or expected.is_symlink is not False or expected.matches(entries[path]):
                return False
            if not version:
                return expected.digest is None
            device, inode, mode, count, *_ = version
            # Removing a sibling changes the original inode's ctime. New files
            # must still match the output observed when the tool finished.
            return (
                bool(expected.digest)
                and stat.S_ISREG(mode)
                and count == 1
                and (
                    (device, inode) == entries[path].shared_id
                    or self._store.same_revision(path, expected.output_revision)
                )
            )

        def classify_split(names: list[str]) -> None:
            versions = {}
            for path in names:
                version = write_version(path)
                if version is None or not independent_output(path, version):
                    invalid_links.update(names)
                    return
                versions[path] = version
            split_versions.update(versions)

        for names in links.values():
            first = entries[names[0]]
            digest = shared_names_digest([os.fsencode(os.path.basename(path)) for path in names])
            if len(names) != first.shared_nlink or not all(
                entries[path].shared_names_hash == digest
                and entries[path].content_hash == first.content_hash
                and entries[path].regular_mode == first.regular_mode
                and os.path.dirname(path) == os.path.dirname(first.path)
                and path not in verify_only
                and path not in plan.move_sources
                and path in plan.endpoints
                and not plan.endpoints[path].file_tool
                for path in names
            ):
                for path in names:
                    entries[path] = replace(entries[path], shared_names_hash=None)
            elif any(plan.endpoints[path] != plan.endpoints[first.path] for path in names):
                classify_split(names)
            elif (
                not get_platform().is_windows
                and first.regular_mode is not None
                and plan.endpoints[first.path].digest
                and plan.endpoints[first.path].is_symlink is False
            ):
                # A failed attempt may have replaced only the first name.
                # No single member is representative until identity is verified.
                try:
                    members = [os.lstat(name) for name in names]
                except OSError:
                    invalid_links.update(names)
                    continue
                allowed = first.regular_mode
                if not any(member.st_mode & 0o777 & ~allowed for member in members):
                    continue
                entry = members[0]
                if (
                    entry.st_nlink != len(names)
                    or first.independent_of((entry.st_dev, entry.st_ino))
                    or not all(os.path.samestat(entry, member) for member in members)
                ):
                    classify_split(names)
                    continue
                private_links.update(dict.fromkeys(names, PrivateLinkGroup(entry, len(names))))
        completed: set[str] = set()
        exported: set[str] = set()

        # Cache content checks only while the source revision is unchanged.
        # An earlier restore can invalidate an input even within a single batch.
        verified: dict[tuple[str, str, bool | None], tuple[int, ...]] = {}

        classified: set[str] = set()

        # Retain a witness until every dependent write has finished.
        witnesses: dict[tuple[str, str | None], FileSnapshot] = {}
        # Versions used to authorize a write live only for this restore group.
        dependencies: dict[str, tuple[int, ...]] = {}

        def inputs_intact(path: str, expected: ShellEndpoint) -> bool:
            live_inputs = plan.live_copies.get(path, {})
            if not live_inputs:
                return True
            parents: set[str] = set()
            target_snap = entries.get(path)
            target_shared = target_snap.shared_id if target_snap is not None and target_snap.existed else None
            for source, digest in live_inputs.items():
                if same_directory_entry(source, path):
                    return False
                if target_shared is not None:
                    try:
                        src_stat = os.lstat(source)
                    except OSError:
                        return False
                    if (src_stat.st_dev, src_stat.st_ino) == target_shared:
                        return False
                parent = os.path.dirname(source)
                if parent not in parents:
                    if not restore_parent_unchanged(source):
                        return False
                    parents.add(parent)
                key = (source, digest, expected.is_symlink)
                cached = verified.get(key)
                revision = write_version(source)
                if not revision:
                    return False
                if cached == revision:
                    continue
                live = self._store.probe(source)
                if live.content_hash != digest or (
                    expected.is_symlink is not None and live.is_symlink != expected.is_symlink
                ):
                    return False
                verified[key] = revision
            return True

        # Siblings of a moved directory may share a parent recreated by
        # this very rollback. Never adopt a pre-existing replacement.
        recreated: dict[str, tuple[int, int]] = {}
        recreated_names: dict[str, tuple[int, int]] = {}
        changed_parents: set[str] = set()

        def claim_parents(parent: str) -> None:
            created: dict[str, tuple[int, int]] = {}
            try:
                recreate_parents(parent, created)
            finally:
                # Retain physical owners separately so spelling variants in the
                # same batch share a check without splitting the history group.
                recreated.update(created)
                recreated_names.update(created)
                for directory, identity in created.items():
                    for alias in self._directory_rows.get(spelling_key(directory), {}):
                        if alias != directory and same_directory_entry(alias, directory):
                            recreated_names[alias] = identity

        def restore(path: str, *, check_only: bool = False) -> RestoreResult:
            snapshot = entries[path]
            parent = os.path.dirname(path)
            if recreated and snapshot.parent_id:
                snapshot = replace(snapshot, parent_id=with_recreated(path, snapshot.parent_id, recreated_names))
                entries[path] = snapshot
            try:
                if not restore_parent_unchanged(path, snapshot.parent_id):
                    changed_parents.add(path)
                    return RestoreResult(path, RestoreOutcome.FAILED, ROLLBACK_EDITED_LATER.fallback)
                link_group = private_links.get(path)
                if path in invalid_links:
                    return RestoreResult(path, RestoreOutcome.FAILED, ROLLBACK_EDITED_LATER.fallback)
                before_write = None
                output = shared.get(path)
                if path in verify_only and path not in plan.endpoints:
                    if snapshot.existed and self._store.versions_present([snapshot]):
                        return RestoreResult(path, RestoreOutcome.NOOP)
                    return RestoreResult(path, RestoreOutcome.FAILED, ROLLBACK_SOURCE_NOT_RESTORED.fallback)
                if path in plan.endpoints:
                    expected = plan.endpoints[path]
                    # Hash potentially large dependencies first. A target already
                    # restored is a no-op even when its input no longer exists.
                    inputs_ok = inputs_intact(path, expected)
                    version = write_version(path)
                    if version is None or (path in split_versions and split_versions[path] != version):
                        return RestoreResult(path, RestoreOutcome.FAILED, ROLLBACK_EDITED_LATER.fallback)
                    current = self._store.probe_restoration(path, expected.digest, blob_contents, classified)
                    actual = ShellEndpoint(current.content_hash, current.is_symlink, current.skip_reason)
                    if actual.matches(snapshot) and (
                        not snapshot.is_symlink or self._store.link_kind_matches(snapshot)
                    ):
                        if matched is not None:
                            matched.add(path)
                        return RestoreResult(path, RestoreOutcome.NOOP)
                    if path in verify_only:
                        return RestoreResult(path, RestoreOutcome.FAILED, ROLLBACK_SOURCE_NOT_RESTORED.fallback)
                    if not inputs_ok:
                        return RestoreResult(path, RestoreOutcome.FAILED, ROLLBACK_SOURCE_NOT_RESTORED.fallback)
                    if path in pinned and version != pinned[path] and not (output and output.matches_version(version)):
                        return RestoreResult(path, RestoreOutcome.FAILED, ROLLBACK_EDITED_LATER.fallback)
                    if isinstance(version, EntryVersion) and stat.S_ISDIR(version.mode):
                        return RestoreResult.directory_conflict(snapshot)
                    # A version sampled at rollback time only detects later races.
                    # Two failed reads never establish that the output is ours.
                    if expected.skip is None:
                        unchanged = actual == expected
                    elif expected.skip is SnapshotSkipReason.UNREADABLE or current.skip_reason != expected.skip:
                        unchanged = False
                    elif expected.revision or not expected.file_tool:
                        unchanged = self._store.same_revision(path, expected.revision)
                    elif output and not check_only:
                        unchanged = output.matches(path, version)
                    else:
                        unchanged = bool(version) and version == pinned.get(path)
                    # A missing recorded output is also a later edit. Only
                    # an observed deletion permits recreating an absent file.
                    if not unchanged or (
                        only_paths is not None and expected.matches(snapshot) and not snapshot.is_symlink
                    ):
                        return RestoreResult(path, RestoreOutcome.FAILED, ROLLBACK_EDITED_LATER.fallback)

                    def check_versions() -> None:
                        # Revalidate after staging and at every replacement attempt.
                        # The final filesystem operation is not a compare-and-swap.
                        for source, digest in plan.live_copies.get(path, {}).items():
                            if (
                                not restore_parent_unchanged(source)
                                or write_version(source) != verified[source, digest, expected.is_symlink]
                            ):
                                raise OSError(ROLLBACK_SOURCE_NOT_RESTORED.fallback)
                        for source in plan.move_sources.get(path, ()):
                            # Cyclic dependencies have an independent group backup.
                            if source in members:
                                continue
                            if (
                                not restore_parent_unchanged(source, entries[source].parent_id)
                                or write_version(source) != dependencies[source]
                            ):
                                raise OSError(ROLLBACK_SOURCE_NOT_RESTORED.fallback)
                        if not restore_parent_unchanged(path, snapshot.parent_id) or write_version(path) != version:
                            raise OSError(ROLLBACK_EDITED_LATER.fallback)

                    if not check_only:
                        for witness in source_backups.get(path, ()):
                            if witness.path not in members:
                                witnesses[witness.path, witness.content_hash] = witness
                    before_write = check_versions
                if check_only:
                    return RestoreResult(path, RestoreOutcome.NOOP)
                if snapshot.existed and parent_identity(path) is None:
                    claim_parents(parent)
                    chain = snapshot.parent_id or parent_chain(path)
                    snapshot = replace(snapshot, parent_id=with_recreated(path, chain, recreated_names))
                    entries[path] = snapshot
                content = (blob_contents or {}).get(snapshot.content_hash) if snapshot.content_hash else None
                if link_group:
                    result = link_group.apply(self._store, snapshot, content, before_write)
                elif before_write is None and confirmed_versions is not None:
                    accepted = confirmed_versions[path]
                    if output:
                        current_version = write_version(path)
                        if not current_version or not output.matches_version(current_version):
                            return RestoreResult(path, RestoreOutcome.FAILED, ROLLBACK_EDITED_LATER.fallback)
                        if accepted.probe.skip_reason:
                            matches = output.matches(path, current_version)
                        else:
                            matches = current_version == accepted.version or self._store.probe(path) == accepted.probe
                        if not matches:
                            return RestoreResult(path, RestoreOutcome.FAILED, ROLLBACK_EDITED_LATER.fallback)
                        accepted = replace(accepted, version=current_version)
                    result = self._store.restore(snapshot, content=content, confirmed=accepted)
                else:
                    result = self._store.restore(snapshot, content=content, before_write=before_write)
                if output and result.changed:
                    output.removed += 1
                return result
            except Exception as exc:
                logger.exception("Rollback: unexpected error restoring %s", path)
                return RestoreResult(path, RestoreOutcome.FAILED, str(exc))

        def source_restored(source: str) -> bool:
            # Completion alone is stale if another writer replaced the source.
            if source not in completed:
                return False
            if preview:
                # The projected source has passed its own checks. Its restored
                # bytes are only on disk during the real apply pass.
                return True
            snapshot = entries[source]
            if not restore_parent_unchanged(source, snapshot.parent_id):
                return False
            version = write_version(source)
            if version is None:
                return False
            dependencies[source] = version
            current = self._store.probe_restoration(source, snapshot.content_hash, blob_contents, classified)
            return (
                current.existed == snapshot.existed
                and ShellEndpoint(current.content_hash, current.is_symlink, current.skip_reason).matches(snapshot)
                and (not snapshot.is_symlink or self._store.link_kind_matches(snapshot))
            )

        for group in plan.restore_groups(selected):
            dependencies.clear()
            members = set(group)
            ready = selection.blocked.isdisjoint(members) and all(
                (source in members or source_restored(source)) and not same_directory_entry(source, path)
                for path in group
                for source in plan.move_sources.get(path, ())
            )
            recovery = None
            report = next((p for p in group if p not in verify_only), group[0])
            if ready and len(group) > 1:
                # Restore originals before deleting names created inside the window.
                group.sort(key=lambda path: (not entries[path].existed, path))
                ready = all(
                    restore_path_available(path, writable=entries[path].existed) and restore(path, check_only=True).ok
                    for path in group
                )
                if ready and not plan.prepared_recovery and any(entries[path].existed for path in group):
                    try:
                        recovery = self._store.preserve_swap([entries[path] for path in group], blob_contents or {})
                    except OSError as exc:
                        ready = False
                        results[report] = RestoreResult(
                            report, RestoreOutcome.FAILED, str(exc), recovery_error=str(exc)
                        )
            for path in group:
                if not ready:
                    if not entries[path].existed and not os.path.lexists(path):
                        # A vanished temporary name can already carry the group's export failure.
                        results.setdefault(path, RestoreResult(path, RestoreOutcome.NOOP))
                        continue
                    results.setdefault(
                        path, RestoreResult(path, RestoreOutcome.FAILED, ROLLBACK_SOURCE_NOT_RESTORED.fallback)
                    )
                    continue
                results[path] = restore(path, check_only=preview)
                ready = results[path].ok
            if ready:
                completed.update(group)
                if recovery is not None and self._store.release_restored_swap(
                    recovery, [entries[path] for path in group]
                ):
                    recovery = None
            if recovery is not None:
                exported.update(group)
                if recovery_paths is not None:
                    recovery_paths.append(str(recovery))
                results[report] = replace(results[report], recovery_path=str(recovery))
        if (
            (discard or changed_parents or witnesses)
            and not plan.prepared_recovery
            and not any(r.recovery_error for r in results.values())
        ):
            failed = [
                s
                for s in selection.guarded_backups()
                if (discard or s.path in changed_parents) and not results[s.path].ok and s.path not in exported
            ]
            if witnesses and not self._store.versions_present(list(witnesses.values())):
                failed.extend(witnesses.values())
            if failed:
                # Keep each independent recovery folder visible to callers
                # that consume only per-file results.
                first = min(
                    (p for p in entries if p not in verify_only),
                    key=lambda p: (bool(results[p].recovery_path), results[p].ok),
                )
                try:
                    directory = self._store.preserve_swap(failed, blob_contents or {})
                except OSError as exc:
                    results[first] = replace(results[first], recovery_error=str(exc))
                else:
                    results[first] = replace(results[first], recovery_path=str(directory))
                    if recovery_paths is not None:
                        recovery_paths.append(str(directory))
        if recreated:
            self._bind_recreated_parents(plan, recreated)
        return [results[path] for path in entries if path not in verify_only]

    def restored_chat_parents(self) -> dict[tuple[int, int, str, float], ParentChain]:
        """Match a retained occurrence in the pre-restore checkpoint, never just its path."""
        with self._state_lock:
            return {
                (turn.turn_id, index, row.path, row.timestamp): row.restored_parent
                for turn in self._log.turns
                for index, row in enumerate(turn.mutations)
                if row.restored_parent is not None
            }

    def observe_directories(self, watched: dict[str, ParentChain], *, completed: bool, observed: set[str]) -> None:
        """Advance only records matching the exact pre-operation directory chain."""
        current = directory_states(watched) if completed else {}
        # A later absence cannot erase a mismatch already visible before
        # this operation. Use the same untrusted chain as an unreadable
        # parent. It survives reload and cannot match a recreated directory.
        handled: set[int] = set()
        observed_path = self._input_lookup(observed)
        for directory in sorted(watched, key=len, reverse=True):
            before = watched[directory]
            after = current.get(directory)
            for row in self._rows_for_directory(directory):
                if id(row) in handled:
                    continue
                chain = row.restored_parent or row.after_parent or ()
                if len(chain) < len(before):
                    continue
                handled.add(id(row))
                previous = chain[-len(before) :]
                if previous != before:
                    if not parent_continues(previous, before):
                        row.restored_parent = ((0, 0),)
                elif after and after != before:
                    # Replacing a directory does not transfer absent, unobserved
                    # children to the incoming tree.
                    if before[0] != MISSING_PARENT and after[0] != MISSING_PARENT and observed_path(row.path) is None:
                        row.restored_parent = ((0, 0),)
                    else:
                        # Removing an ancestor also removes every directory below
                        # it at the old path. A later mkdir can then match the
                        # complete missing prefix, including intermediate names.
                        prefix = chain[: -len(before)]
                        if after[0] == MISSING_PARENT:
                            prefix = (MISSING_PARENT,) * len(prefix)
                        row.restored_parent = (*prefix, *after)

    def _rows_for_directory(self, directory: str) -> Iterable[FileMutation]:
        """Use spelling only to narrow the search, never as proof of identity."""
        for path, rows in self._directory_rows.get(spelling_key(directory), {}).items():
            if path == directory or same_directory_entry(path, directory):
                yield from rows

    def _index_parents(self, row: FileMutation) -> None:
        """Keep directory observations proportional to the affected subtree."""
        directory = os.path.dirname(row.path)
        while directory and directory != os.path.dirname(directory):
            self._directory_rows.setdefault(spelling_key(directory), {}).setdefault(directory, []).append(row)
            directory = os.path.dirname(directory)

    def _reindex_parents(self) -> None:
        self._directory_rows.clear()
        for period in self._log.periods:
            for row in period.mutations:
                self._index_parents(row)

    def _bind_recreated_parents(self, plan: RollbackPlan, recreated: dict[str, tuple[int, int]]) -> None:
        """Recognize our own directories across restores, never merge distinct histories."""
        # A direct child identifies the directory being restored, even when
        # earlier turns used the same name for a different directory. For
        # intermediate directories the ledger may be the only witness.
        direct = {(path, entry.period_index) for path, entry in plan.entries if entry.existed}
        captured: dict[str, set[tuple[int, int]]] = {}
        # A retained turn can use a different spelling of the recreated directory.
        recreated_path = self._input_lookup(recreated)
        owners: dict[str, dict[tuple[int, int], list[tuple[FileMutation, int]]]] = {}
        for period in self._log.periods:
            for mutation in period.mutations:
                directory = mutation.path
                chain = mutation.restored_parent or mutation.after_parent or ()
                for level, previous in enumerate(chain):
                    directory = os.path.dirname(directory)
                    created = recreated_path(directory)
                    if created is None:
                        continue
                    if previous == MISSING_PARENT:
                        key = MutationLog.snapshot_key(mutation.path, period.period_index)
                        snapshot = self._log.snapshots.get(key)
                        if snapshot and snapshot.parent_id and level < len(snapshot.parent_id):
                            previous = snapshot.parent_id[level]
                    if previous[1] > 0:
                        owners.setdefault(created, {}).setdefault(previous, []).append((mutation, level))
                        if (mutation.path, period.period_index) in direct:
                            captured.setdefault(created, set()).add(previous)
        for directory, identities in owners.items():
            candidates = captured.get(directory) or set(identities)
            if len(candidates) == 1:
                for row, level in identities.get(next(iter(candidates)), []):
                    chain = row.restored_parent or row.after_parent or ()
                    row.restored_parent = (*chain[:level], recreated[directory], *chain[level + 1 :])

    # -- Cleanup --

    def remove_turn(self, turn_id: int) -> set[str]:
        """Remove a specific turn and its snapshots from the log.

        Deletes blob files that are no longer referenced by any remaining
        snapshot or mutation.  Returns the set of content hashes whose
        blobs were removed from disk.

        This is a data-management operation — it does NOT restore files.
        Use :meth:`rollback` to undo mutations.
        """
        with self._state_lock:
            self._log.require_chat()  # Chat rollback owns conversation truncation.
            # Collect all hashes from this turn: snapshots + mutation after_hashes
            turn_hashes: set[str] = set()
            keys_to_remove: list[str] = []
            for key, snap in self._log.snapshots.items():
                if snap.period_index == turn_id:
                    if snap.content_hash:
                        turn_hashes.add(snap.content_hash)
                    keys_to_remove.append(key)
                    self._snapshotted.discard(key)

            # Collect after_hash values from this turn's mutations
            removed_turn = None
            for t in self._log.periods:
                if t.period_index == turn_id:
                    removed_turn = t
                    break
            if removed_turn:
                for m in removed_turn.mutations:
                    if m.before_hash:
                        turn_hashes.add(m.before_hash)
                    if m.after_hash:
                        turn_hashes.add(m.after_hash)

            for key in keys_to_remove:
                del self._log.snapshots[key]

            # Remove the turn entry
            self._log.periods = [t for t in self._log.periods if t.period_index != turn_id]
            self._reindex_parents()

            # Find hashes still referenced by remaining snapshots or mutations
            still_referenced = self._all_referenced_hashes()
            orphaned = turn_hashes - still_referenced

            if orphaned:
                self._store.remove_blobs(orphaned)

            return orphaned

    def clear(self) -> None:
        """Remove all turns, snapshots, and blob files.

        Called when a session is deleted or fully reset.
        """
        with self._state_lock:
            self._pending_shell_captures.clear()
            self._committed_shell_captures.clear()
            self._unclaimed_shell_hashes.clear()
            self._log.periods.clear()
            self._log.reverted_claims.clear()
            self._directory_rows.clear()
            self._log.snapshots.clear()
            self._snapshotted.clear()
            self._store.remove_all()

    def _all_referenced_hashes(self, pending: set[str] | None = None) -> set[str]:
        """Collect all content hashes still referenced by remaining data."""
        hashes = self._pending_shell_hashes() if pending is None else pending.copy()
        for s in self._log.snapshots.values():
            if s.content_hash:
                hashes.add(s.content_hash)
        for t in self._log.periods:
            for m in t.mutations:
                if m.before_hash:
                    hashes.add(m.before_hash)
                if m.after_hash:
                    hashes.add(m.after_hash)
        return hashes

    def _remove_turn_ids(self, turn_ids: set[int]) -> None:
        """Remove explicit turn IDs and clean up orphaned blobs."""
        if not turn_ids or not self._log.periods:
            return

        removed_turns = [turn for turn in self._log.periods if turn.period_index in turn_ids]
        if not removed_turns:
            return
        self._log.periods = [turn for turn in self._log.periods if turn.period_index not in turn_ids]
        self._reindex_parents()

        removed_hashes: set[str] = set()
        for turn in removed_turns:
            for m in turn.mutations:
                if m.before_hash:
                    removed_hashes.add(m.before_hash)
                if m.after_hash:
                    removed_hashes.add(m.after_hash)

        keys_to_remove = [key for key, snap in self._log.snapshots.items() if snap.period_index in turn_ids]
        for key in keys_to_remove:
            snap = self._log.snapshots.pop(key)
            self._snapshotted.discard(key)
            if snap.content_hash:
                removed_hashes.add(snap.content_hash)

        still_referenced = self._all_referenced_hashes()
        orphaned = removed_hashes - still_referenced
        if orphaned:
            self._store.remove_blobs(orphaned)

    # -- Serialization --

    def serialize(self) -> dict[str, Any]:
        """Serialize for session persistence (JSON-compatible dict)."""
        with self._state_lock:
            self._adopt_shell_captures()
            return {
                ("runs" if any(isinstance(period, RunMutations) for period in self._log.periods) else "turns"): [
                    period.to_dict() for period in self._log.periods
                ],
                "snapshots": {k: s.to_dict() for k, s in self._log.snapshots.items()},
                **({"reverted_claims": sorted(self._log.reverted_claims)} if self._log.reverted_claims else {}),
            }

    @classmethod
    def deserialize(
        cls, data: dict[str, Any], store: SnapshotStore, *, inherited_turns: frozenset[int] = frozenset()
    ) -> MutationTracker:
        """Restore a MutationTracker from serialized session data."""
        tracker = cls(store)
        if "runs" in data and "turns" in data:
            raise ValueError("A mutation ledger cannot mix Chat turns and Workflow runs")
        if isinstance(claims := data.get("reverted_claims"), list):
            tracker._log.reverted_claims.update(c for c in claims if isinstance(c, str))
        for t_data in data.get("turns", []):
            if "run_id" in t_data:
                raise ValueError("Workflow runs require their own mutation ledger")
            turn = TurnMutations.from_dict(t_data)
            # Old forks identify inherited turns but not individual edits.
            # Require a content check even if a local retry extended the
            # turn. Never infer ownership of any peer publication from it.
            if turn.turn_id in inherited_turns and not any(row.inherited for row in turn.mutations):
                for row in turn.mutations:
                    if not row.published_claim:
                        row.inherited = True
            tracker._log.periods.append(turn)
        for item in data.get("runs", []):
            period = RunMutations.from_dict(item)
            if any(
                prior.scope == period.scope or prior.period_index >= period.period_index
                for prior in tracker._log.periods
            ):
                raise ValueError("Duplicate or unordered workflow mutation period")
            tracker._log.periods.append(period)
        for key, s_data in data.get("snapshots", {}).items():
            snap = FileSnapshot.from_dict(s_data)
            tracker._log.snapshots[key] = snap
            tracker._snapshotted.add(key)
        tracker._reindex_parents()
        return tracker
