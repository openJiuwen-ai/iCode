# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""MutationTracker — records file mutations and manages per-execution snapshots.

Created once per session.  Passed to tool implementations so they can
record mutations.  Each file is snapshotted at most once per turn
(first mutation wins for that turn).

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
import time
from collections import deque
from collections.abc import Callable, Generator, Iterable, Iterator
from contextlib import contextmanager, suppress
from dataclasses import dataclass, field, replace
from graphlib import CycleError, TopologicalSorter
from threading import RLock
from typing import Any, TypeVar

from chrys.foundation.models.mutation_scope import MutationScope, WorkflowRunScope
from chrys.service.mutations.git_state import entry_display_path
from chrys.service.mutations.path_identity import (
    is_physical_route,
    is_restorable_leaf,
    same_directory_entry,
    spelling_key,
)
from chrys.service.mutations.store import BlobSaveResult, SnapshotStore
from chrys.service.mutations.types import (
    FileEditSnapshotRef,
    FileHashDiff,
    FileMutation,
    FileSnapshot,
    MoveDependencies,
    MutationLog,
    MutationOp,
    MutationPeriod,
    MutationProvenance,
    MutationSource,
    RestoreResult,
    RollbackExclusionReason,
    RollbackMove,
    RollbackPlan,
    RunMutations,
    SnapshotSkipReason,
    TurnMutations,
)

logger = logging.getLogger(__name__)

_T = TypeVar("_T")


def _rollback_paths(period: MutationPeriod) -> Iterator[str]:
    for mutation in period.mutations:
        if mutation.old_path:
            yield mutation.old_path
        yield mutation.path
    yield from sorted(period.protected_move_destinations)


def _rollback_aliases(periods: list[MutationPeriod]) -> dict[str, str]:
    """Use the first spelling in this window. Only probe the filesystem on collisions."""
    aliases: dict[str, str] = {}
    candidates: dict[str, list[str]] = {}
    for period in periods:
        for path in _rollback_paths(period):
            if not path or path in aliases:
                continue
            key = spelling_key(path)
            names = candidates.setdefault(key, [])
            if path in names:
                continue
            for name in names:
                if same_directory_entry(name, path):
                    aliases[path] = name
                    break
            else:
                names.append(path)
    return aliases


def _rollback_moves(period: MutationPeriod, aliases: dict[str, str]) -> Iterator[tuple[int, RollbackMove]]:
    """Group decomposed moves in execution order, regardless of scan order."""
    calls: dict[tuple[str, str | None], list[tuple[int, FileMutation]]] = {}
    for index, m in enumerate(period.mutations):
        # Dedicated write/edit tools never imply a move, even when they
        # reuse a call id. Explicit moves still carry an old_path.
        if not m.independent_edit and (m.old_path or m.source in (MutationSource.SHELL, MutationSource.IMPLICIT)):
            calls.setdefault((m.tool_call_id, m.tool_operation_id), []).append((index, m))
    for rows in calls.values():
        index = rows[0][0]
        move = RollbackMove()
        arrived = {m.after_hash for _, m in rows if m.after_hash is not None}
        departed = {m.before_hash for _, m in rows if m.before_hash is not None}
        for _, m in rows:
            path = aliases.get(m.path, m.path)
            if m.move_origin:
                origin = aliases.get(m.move_origin, m.move_origin)
                if origin != path:
                    yield index, RollbackMove({origin}, {path})
            # With both a recreated source and an overwritten destination
            # the scanner reports two MODIFYs. The original content tells
            # us which path must be recovered first.
            recreated = m.operation is MutationOp.MODIFY and m.before_hash in arrived and m.after_hash not in departed
            if not m.move_origin and m.operation is not MutationOp.DELETE and not recreated:
                move.destinations.add(path)
            if m.old_path:
                move.sources.add(aliases.get(m.old_path, m.old_path))
            elif m.operation is not MutationOp.CREATE or m.after_skip is SnapshotSkipReason.UNREADABLE:
                move.sources.add(path)
        if not move.destinations:
            continue
        if len(move.destinations) == 1:
            move.sources.difference_update(move.destinations)
        if not move.sources:
            continue
        yield index, move

        # In "mv b c && mv a b", b is both a source and a destination.
        # The call-wide constraint puts a before both b and c but gives
        # no order between them. Preserve the displaced bytes' own edge
        # even when c was also an existing file.
        middle = move.sources & move.destinations
        if middle:
            by_hash: dict[str, RollbackMove] = {}
            for _, m in rows:
                path = aliases.get(m.path, m.path)
                if path in middle and m.before_hash is not None and m.before_hash != m.after_hash:
                    by_hash.setdefault(m.before_hash, RollbackMove()).sources.add(path)
                if path in move.destinations and m.after_hash is not None and m.before_hash != m.after_hash:
                    by_hash.setdefault(m.after_hash, RollbackMove()).destinations.add(path)
            for displaced in by_hash.values():
                if displaced.sources and displaced.destinations:
                    yield index, displaced


def _restore_order(plan: list[tuple[str, FileSnapshot]], moves: list[RollbackMove]) -> list[str]:
    """Restore sources before touching their copies, including through unselected intermediates."""
    order = TopologicalSorter[str | int]()
    for path, _ in plan:
        order.add(path)
    for index, move in enumerate(moves):
        # An overwritten destination is also a MODIFY candidate. Prefer
        # definite sources when present; never make a path wait on itself.
        sources = move.sources - move.destinations or move.sources
        # Intermediate nodes avoid a quadratic number of edges for a
        # command moving many files.
        order.add(index, *sources)
        for path in move.destinations - sources:
            order.add(path, index)
        # Even if a later edit changed the moved bytes, finish restoring
        # overwritten names before removing any newly-created copies.
        middle = move.destinations & move.sources
        if middle:
            barrier = -index - 1
            order.add(barrier, *middle)
            for path in move.destinations - middle:
                order.add(path, barrier)
    # A round trip can put a path on both sides of a chain. Other
    # components still have a valid restore order.
    with suppress(CycleError):
        order.prepare()
    paths: list[str] = []
    while order.is_active():
        ready = order.get_ready()
        paths.extend(node for node in ready if isinstance(node, str))
        order.done(*ready)
    visited = set(paths)
    cyclic = [(path, snap) for path, snap in plan if path not in visited]
    paths.extend(path for path, _ in sorted(cyclic, key=lambda item: not item[1].existed))
    return paths


def _protected_move_paths(roots: dict[str, int], paths: Iterable[str]) -> dict[str, int]:
    """A moved directory can replace any earlier snapshot under its new name."""
    if not roots:
        return {}
    candidates: dict[str, list[str]] = {}
    for root in roots:
        candidates.setdefault(spelling_key(root), []).append(root)
    protected: dict[str, int] = {}
    for path in paths:
        entry = path
        while entry:
            for root in candidates.get(spelling_key(entry), ()):
                if root == entry or same_directory_entry(root, entry):
                    protected[path] = max(protected.get(path, 0), roots[root])
            parent = os.path.dirname(entry)
            if parent == entry:
                break
            entry = parent
    return protected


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
    before: dict[str, FileSnapshot | BlobSaveResult] = field(default_factory=dict)
    created: set[str] = field(default_factory=set)
    pinned: set[str] = field(default_factory=set)
    truncated: bool = False
    accepted: bool = False
    discarded: bool = False

    def accept(self) -> None:
        """Accept without waiting for the tracker lock at the tool commit point."""
        if not self.accepted and not self.discarded:
            self.accepted = True
            if self.truncated:
                self.period.detection_truncated = True
            self.owner._committed_shell_captures.append(self)


@dataclass(frozen=True, slots=True)
class ShellBackup:
    """Stored endpoints available before a group of Shell rows is published."""

    path: str
    after: BlobSaveResult
    prior: BlobSaveResult | None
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
        self._store = store
        self._log = MutationLog()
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
        return ShellCapture(self, period, self._last_known_hash)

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
            after = self._save_shell_after(norm, note_created=capture.created.add)
            for endpoint in (snapshot, git_before, after):
                if endpoint is not None and endpoint.content_hash is not None:
                    capture.pinned.add(endpoint.content_hash)
            return ShellBackup(norm, after, self._known_shell_endpoint(norm), snapshot, git_before)

    @contextmanager
    def shell_recording(self, capture: ShellCapture | None) -> Generator[bool]:
        """Keep a command's rows and their attribution in one ledger update."""
        with self._state_lock:
            self._adopt_shell_captures()
            yield bool(self._log.periods) and (capture is None or self._shell_capture_is_live(capture))

    def _known_shell_endpoint(self, path: str) -> BlobSaveResult | None:
        if path not in self._last_known_hash:
            return None
        return BlobSaveResult(self._last_known_hash[path], self._last_known_skip.get(path))

    def protect_move_destinations(self, paths: set[str]) -> None:
        """End the old snapshot chain at an unpaired move, under shell_recording."""
        period = self._log.periods[-1]
        roots = dict.fromkeys(sorted(paths), len(period.mutations))
        period.protected_move_destinations.update(roots)
        # A pre-scan may have cached the destination's old contents or
        # absence without ever recording a row. A subsequent edit needs
        # the bytes that arrived with the move as its before-image.
        recorded = {path for m in period.mutations for path in (m.path, m.old_path) if path}
        candidates = (
            snap.path
            for snap in self._log.snapshots.values()
            if snap.period_index == period.period_index and snap.path not in recorded
        )
        for path in _protected_move_paths(roots, candidates):
            key = MutationLog.snapshot_key(path, period.period_index)
            snap = self._log.snapshots.pop(key)
            self._snapshotted.discard(key)
            self._last_known_hash.pop(path, None)
            self._last_known_skip.pop(path, None)
            if snap.content_hash is not None:
                self._unclaimed_shell_hashes.add(snap.content_hash)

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

    def finish_shell_backups(self, capture: ShellCapture) -> None:
        with self._state_lock:
            self._adopt_shell_captures()
            self._pending_shell_captures.discard(capture)
            self._unclaimed_shell_hashes.update(capture.created)

    def _prepare_shell_before(self, paths: list[str], capture: ShellCapture) -> None:
        for path in paths:
            with self._state_lock:
                if not self._shell_capture_is_live(capture):
                    return
                self._adopt_shell_captures()
                self._pending_shell_captures.add(capture)
                norm = entry_display_path(path)
                index = capture.period.period_index
                needs_snapshot = MutationLog.snapshot_key(norm, index) not in self._snapshotted
                if norm in capture.before or (norm in self._last_known_hash and not needs_snapshot):
                    continue
                if needs_snapshot:
                    saved = self._store.save(norm, index, note_created=capture.created.add)
                else:
                    saved = self._store.save_blob(norm, note_created=capture.created.add)
                if not self._shell_capture_is_live(capture):
                    return
                capture.before[norm] = saved
                if saved.content_hash is not None:
                    capture.pinned.add(saved.content_hash)
                if saved.skip_reason is SnapshotSkipReason.UNREADABLE:
                    capture.truncated = True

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
                if isinstance(saved, FileSnapshot):
                    key = MutationLog.snapshot_key(path, period.period_index)
                    if key not in self._snapshotted:
                        self._register_snapshot(saved, key=key)
                        if saved.content_hash is not None:
                            used.add(saved.content_hash)
                if path not in self._last_known_hash:
                    self._last_known_hash[path] = saved.content_hash
                    self._last_known_skip[path] = saved.skip_reason
                    if saved.content_hash is not None:
                        used.add(saved.content_hash)
            self._pending_shell_captures.discard(capture)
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
            if already_snapshotted and source in (MutationSource.EDIT_FILE, MutationSource.WRITE_FILE):
                current = self._store.save_blob(norm)
                before_hash = current.content_hash
                before_skip = current.skip_reason
            elif norm in self._last_known_hash:
                # Shell records are post-execution. Only their pre-scan can
                # supply the prior endpoint.
                before_hash = self._last_known_hash[norm]
                before_skip = self._last_known_skip.get(norm)
            else:
                before_hash = snap.content_hash if snap else None
                before_skip = snap.skip_reason if snap else None

            # For MOVE, also snapshot the old path
            if old_path is not None:
                old_norm = entry_display_path(old_path)
                self._ensure_snapshot(old_norm, turn.period_index)
            else:
                old_norm = None

            mutation = FileMutation(
                path=norm,
                operation=operation,
                source=source,
                tool_call_id=tool_call_id,
                tool_operation_id=tool_operation_id,
                timestamp=time.time(),
                old_path=old_norm,
                before_hash=before_hash,
                before_skip=before_skip,
                provenance=provenance,
            )
            turn.mutations.append(mutation)

            # For shell mutations (recorded post-execution): capture the
            # post-execution state as after_hash and update last known hash.
            # File-tool mutations set after_hash via record_after() instead.
            if source == MutationSource.SHELL:
                if shell_backup is None:
                    self.record_after(mutation)
                else:
                    self._apply_shell_backup(mutation, shell_backup)

            return mutation

    def settle_unexecuted(self, mutation: FileMutation) -> None:
        """Close a file-tool row whose tool never ran: after equals before."""
        with self._state_lock:
            mutation.after_hash = mutation.before_hash
            mutation.after_skip = mutation.before_skip
            mutation.settled = True

    def settle_failed_publication(self, mutation: FileMutation) -> None:
        """A failed atomic create cannot establish absence for a later edit."""
        with self._state_lock:
            self.settle_unexecuted(mutation)
            period = self.current_period
            if period is None or mutation.operation is not MutationOp.CREATE:
                return
            key = MutationLog.snapshot_key(mutation.path, period.period_index)
            snapshot = self._log.snapshots.get(key)
            if snapshot is None or snapshot.existed:
                return
            # Keep any earlier write's rollback baseline, including a move source.
            if any(m is not mutation and mutation.path in (m.path, m.old_path) for m in period.mutations):
                return
            for index, row in enumerate(period.mutations):
                if row is mutation:
                    del period.mutations[index]
                    del self._log.snapshots[key]
                    self._snapshotted.discard(key)
                    break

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
            self._apply_after_blob(mutation, self._store.save_blob(mutation.path), settled=settled)

    def _apply_after_blob(self, mutation: FileMutation, after: BlobSaveResult, *, settled: bool = False) -> None:
        mutation.after_hash = after.content_hash
        mutation.after_skip = after.skip_reason
        mutation.settled = settled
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

    def pre_snapshot(self, paths: list[str], *, capture: ShellCapture | None = None) -> None:
        """Snapshot files before a shell command that may modify them.

        Called with paths identified by :class:`ShellMutationDetector` or
        :class:`WorkspaceScanner` before shell execution.  The actual
        mutation recording happens after execution via :meth:`record`.

        Also initializes ``_last_known_hash`` for files not yet tracked
        in this turn, so that post-execution ``record()`` calls get
        accurate ``before_hash`` values.
        """
        if capture is not None:
            self._prepare_shell_before(paths, capture)
            return
        with self._state_lock:
            turn = self._log.periods[-1] if self._log.periods else None
            if turn is None:
                return
            for path in paths:
                norm = entry_display_path(path)
                snap_key = MutationLog.snapshot_key(norm, turn.period_index)
                chain_severed = snap_key in self._snapshotted and norm not in self._last_known_hash
                snap = self._ensure_snapshot(norm, turn.period_index, key=snap_key)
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
            turn.mutations.append(mutation)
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
                if snap.period_index == turn.period_index and snap.path not in mutated_paths:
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

    def _ensure_snapshot(self, norm_path: str, turn_id: int, *, key: str | None = None) -> FileSnapshot | None:
        """Snapshot a file if not already done for this (path, turn).

        ``key`` is an optional caller-computed ``MutationLog.snapshot_key`` —
        pass it through to avoid recomputing the same string on the hot
        path (``record()`` already has it in hand).
        """
        if key is None:
            key = MutationLog.snapshot_key(norm_path, turn_id)
        if key not in self._snapshotted:
            return self._register_snapshot(self._store.save(norm_path, turn_id), key=key)
        return self._log.snapshots.get(key)

    def _register_snapshot(self, snapshot: FileSnapshot, *, key: str | None = None) -> FileSnapshot:
        """Insert a snapshot into the log and mark its (path, turn) key seen.

        Single bookkeeping primitive shared by ``_ensure_snapshot`` (disk
        read), the post-exec CREATE guard in ``record()`` (synthetic
        ``existed=False``), and ``record_calibrated`` (git-HEAD blob).
        """
        if key is None:
            key = MutationLog.snapshot_key(snapshot.path, snapshot.period_index)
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

    def get_session_file_summary(self) -> dict[str, FileHashDiff]:
        """Return per-file ``{path: FileHashDiff}`` aggregated across all turns.

        - ``before``: file state at the start of the *first* turn that
          touched the file (i.e. its pre-session state).  ``None`` means
          the file did not exist before the session.
        - ``after``: file state after the *last* mutation to that file
          across the entire session.  ``None`` means the file was deleted
          (or ``record_after()`` was never called, e.g. for shell
          mutations).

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
            return {
                path: diff for path, diff in self._summarize_periods(self._log.periods).items() if not diff.is_net_zero
            }

    def _summarize_periods(self, periods: list[MutationPeriod]) -> dict[str, FileHashDiff]:
        """One fold for both period and session summaries, including MOVE sources."""
        with self._state_lock:
            result: dict[str, FileHashDiff] = {}
            badges = _ProvenanceBadges()

            def _set_before_if_first(path: str, turn_id: int) -> tuple[str | None, SnapshotSkipReason | None]:
                """Record earliest before_hash/skip for ``path``; return them."""
                if path not in result:
                    snap_key = MutationLog.snapshot_key(path, turn_id)
                    snap = self._log.snapshots.get(snap_key)
                    before = snap.content_hash if snap else None
                    before_skip = snap.skip_reason if snap else None
                    result[path] = FileHashDiff(before=before, after=None, before_skip=before_skip)
                    return before, before_skip
                return result[path].before, result[path].before_skip

            for turn in sorted(periods, key=lambda period: period.period_index):
                for m in turn.mutations:
                    if badges.observe(m):
                        continue  # foreign row — never folds into endpoints
                    before, before_skip = _set_before_if_first(m.path, turn.period_index)
                    result[m.path] = FileHashDiff(
                        before=before,
                        after=m.after_hash,
                        before_skip=before_skip,
                        after_skip=m.after_skip,
                    )

                    # MOVE: old_path is effectively deleted (its content moved away).
                    if m.old_path:
                        old_before, old_before_skip = _set_before_if_first(m.old_path, turn.period_index)
                        result[m.old_path] = FileHashDiff(before=old_before, after=None, before_skip=old_before_skip)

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
           explicit pairing and observed file identities, with conservative
           grouping for ambiguous shell changes. An unbacked source may
           have moved and then changed size or format. Also preserve any
           skip-marked endpoint in the window when such a source escaped.
        """
        periods = sorted(rolled_back, key=lambda t: t.period_index)
        aliases = _rollback_aliases(periods)
        earliest: dict[str, FileSnapshot] = {}
        first_row: dict[str, tuple[int, int]] = {}
        changed: set[str] = set()
        foreign_touched: set[str] = set()
        contested: set[str] = set()
        blob_cache: dict[str, bool] = {}
        for turn in periods:
            for index, m in enumerate(turn.mutations):
                for raw in (m.old_path, m.path):
                    if not raw:
                        continue
                    path = aliases.get(raw, raw)
                    if m.provenance is MutationProvenance.FOREIGN:
                        foreign_touched.add(path)
                    if m.contested:
                        contested.add(path)
                    if not m.proves_no_change:
                        changed.add(path)
                    if path in earliest:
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
                    earliest[path] = snap if snap.path == path else replace(snap, path=path)
                    first_row[path] = (turn.period_index, index)

        # Ordinary edits still report individual restore failures. Only
        # preflight a leaf when a move could put another entry at risk.
        moves: list[RollbackMove] = []
        blocked_entries = {path for path in earliest if not is_physical_route(os.path.dirname(path))}
        poisoned = foreign_touched | contested
        vacated: set[str] = set()
        last_after: dict[str, SnapshotSkipReason | None] = {}
        for turn in periods:
            # Only a snapshot from before the move can overwrite its
            # destination. Later backups restore the moved contents.
            protected = {
                path: boundary
                for path, boundary in _protected_move_paths(turn.protected_move_destinations, earliest).items()
                if first_row[path] < (turn.period_index, boundary)
            }
            paired = {aliases.get(m.old_path, m.old_path) for m in turn.mutations if m.old_path}
            for index, move in _rollback_moves(turn, aliases):
                moves.append(move)
                unavailable = False
                for path in move.sources:
                    if path not in blocked_entries and not is_restorable_leaf(path):
                        blocked_entries.add(path)
                    src = earliest.get(path)
                    # A moved file can be shortened or converted before the
                    # after-scan. Its final size cannot vouch for its source.
                    if src is not None and src.skip_reason in (SnapshotSkipReason.TOO_LARGE, SnapshotSkipReason.BINARY):
                        vacated.add(path)
                    if (
                        src is None
                        or not src.restorable
                        or path in blocked_entries
                        # Missing blobs already block the entire window.
                        # Only explicit moves carry that reason across paths.
                        or (path in paired and self._snapshot_blob_missing(src, blob_cache))
                        or path in poisoned
                        or (path in protected and protected[path] <= index)
                    ):
                        unavailable = True
                if unavailable:
                    poisoned.update(move.destinations)
            poisoned.update(protected)
            for m in turn.mutations:
                path = aliases.get(m.path, m.path)
                if m.operation is MutationOp.DELETE or m.after_skip is SnapshotSkipReason.UNREADABLE:
                    vacated.add(path)
                last_after[path] = m.after_skip
                if m.old_path:
                    vacated.add(aliases.get(m.old_path, m.old_path))

        unrecoverable_policy_escape = any(
            (snap := earliest.get(path)) is not None and not snap.restorable for path in vacated
        )
        if unrecoverable_policy_escape:
            for path in earliest:
                after_skip = last_after.get(path)
                if after_skip is not None:
                    poisoned.add(path)
        if poisoned:
            # If B was moved to C to make room for A, preserving B also
            # requires keeping C. Include directory moves and policy skips.
            poisoned.update(MoveDependencies(moves).follow(poisoned))
        # Another session's changes are excluded even if their backups are intact.
        # The availability of those backups cannot determine whether ours are recoverable.
        owned_paths = changed - foreign_touched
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
                if path in foreign_touched:
                    continue
                if not m.proves_no_change:
                    for content_hash in (m.before_hash, m.after_hash):
                        if content_hash is not None:
                            required_blobs.add(content_hash)
                            if not self._has_blob(content_hash, blob_cache):
                                missing_paths.add(path)
                if m.old_path and aliases.get(m.old_path, m.old_path) in missing_paths:
                    missing_paths.add(path)
        window_has_missing_blob = bool(missing_paths)
        # Reason precedence (display-only, one per path): strongest
        # attribution first — not-ours beats ours-but-conflicted beats
        # content-availability mechanics.
        entries: list[tuple[str, FileSnapshot]] = []
        exclusions: list[tuple[str, RollbackExclusionReason]] = []
        for path, snap in earliest.items():
            if path not in changed:
                continue
            if path in foreign_touched:
                exclusions.append((path, RollbackExclusionReason.FOREIGN))
            elif path in contested:
                exclusions.append((path, RollbackExclusionReason.CONTESTED))
            elif not snap.restorable or path in blocked_entries:
                exclusions.append((path, RollbackExclusionReason.UNRESTORABLE))
            elif path in missing_paths and (snap.existed or path not in poisoned):
                exclusions.append((path, RollbackExclusionReason.BACKUP_REMOVED))
            elif path in poisoned:
                exclusions.append((path, RollbackExclusionReason.MOVE_POISONED))
            else:
                entries.append((path, snap))
        exclusions.sort(key=lambda item: item[0])
        return RollbackPlan(
            entries=[] if window_has_missing_blob else entries,
            exclusions=exclusions,
            blocked_by_missing_backup=window_has_missing_blob,
            required_blobs=tuple(sorted(required_blobs)),
            aliases=aliases,
            moves=moves,
        )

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
    ) -> list[RestoreResult]:
        """Apply an already selected file plan, preserving the execution history.

        The session owner supplies locking, stale-selection checks, attribution
        refresh, persistence and result reporting. Chat's destructive rollback
        methods separately truncate its conversation mutation timeline.
        """
        with self._state_lock:
            if blob_contents is None:
                blob_contents = self.prepare_rollback(plan, only_paths)
            if blob_contents is None:
                raise ValueError(
                    "Rollback window contains missing or unreadable backups (possibly removed by idle cleanup); file rollback refused."
                )
            return self._restore_plan(plan, only_paths, blob_contents=blob_contents)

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

    def rollback(self, num_turns: int = 1, only_paths: set[str] | None = None) -> list[RestoreResult]:
        """Execute a rollback of the last N turns.

        Restores each affected file to its pre-rollback-window state
        using :meth:`SnapshotStore.restore`, then removes the
        rolled-back turns and their snapshots from the log.

        CONTRACT (see :meth:`SnapshotStore.restore` for the full text):
        revert is unconditional — each file in the plan is forced to
        the snapshot's pre-turn state regardless of its current disk
        state.  Users opt out of a file by de-selecting it in the
        rollback modal before pressing confirm; by the time we get
        here the selection IS the user's decision.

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
            plan = self.get_rollback_plan(num_turns)
            blob_contents = self.prepare_rollback(plan, only_paths)
            if blob_contents is None:
                raise ValueError(
                    "Rollback window contains missing or unreadable backups (possibly removed by idle cleanup); file rollback refused."
                )
            results = self._restore_plan(plan, only_paths, blob_contents=blob_contents)

            # Remove rolled-back turns from the log + clean up
            self._remove_last_turns(min(num_turns, len(self._log.periods)))

            return results

    def rollback_turns(
        self,
        turn_ids: set[int],
        only_paths: set[str] | None = None,
        *,
        plan: RollbackPlan | None = None,
        blob_contents: dict[str, bytes] | None = None,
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

            if plan is None:
                plan = self.get_rollback_plan_for_turns(turn_ids)
            if blob_contents is None:
                blob_contents = self.prepare_rollback(plan, only_paths)
            if blob_contents is None:
                raise ValueError(
                    "Rollback window contains missing or unreadable backups (possibly removed by idle cleanup); file rollback refused."
                )
            results = self._restore_plan(plan, only_paths, blob_contents=blob_contents)
            self._remove_turn_ids(turn_ids)
            return results

    def _restore_plan(
        self,
        rollback: RollbackPlan,
        only_paths: set[str] | None,
        *,
        blob_contents: dict[str, bytes] | None = None,
    ) -> list[RestoreResult]:
        """Restore each snapshot in a rollback plan best-effort."""
        from chrys.service.mutations.types import RestoreOutcome

        # Validate the selection before deleting any move destinations.
        # A stale preview can list a destination before the redirected source.
        plan = rollback.selected_entries(only_paths)
        # A source unchecked in the preview can still be paired with a
        # selected destination. Validate those sources too.
        check = {path for path, _ in plan}
        move_sources = MoveDependencies(rollback.moves, reverse=True).follow(check)
        check.update(move_sources)

        def can_restore(path: str) -> bool:
            return is_physical_route(os.path.dirname(path)) and (path not in move_sources or is_restorable_leaf(path))

        # Preflight the complete selection, but a stale path only prevents
        # restoration of that path and the copies that depend on it.
        invalid = {path for path in check if not can_restore(path)}
        dependents = MoveDependencies(rollback.moves)
        blocked = dependents.follow(invalid)
        selected = dict(plan)
        results: dict[str, RestoreResult] = {}
        for path in _restore_order(plan, rollback.moves):
            if path not in selected:
                continue
            if path in invalid:
                results[path] = RestoreResult(path, RestoreOutcome.FAILED, "rollback path is no longer restorable")
                continue
            if path in blocked:
                results[path] = RestoreResult(path, RestoreOutcome.FAILED, "move source could not be restored")
                continue
            snapshot = selected[path]
            try:
                # A preview or an earlier restore may have changed the route.
                if not can_restore(snapshot.path):
                    results[path] = RestoreResult(path, RestoreOutcome.FAILED, "rollback path is no longer restorable")
                else:
                    content = (
                        blob_contents.get(snapshot.content_hash)
                        if blob_contents is not None and snapshot.content_hash is not None
                        else None
                    )
                    results[path] = (
                        self._store.restore(snapshot)
                        if content is None
                        else self._store.restore(snapshot, content=content)
                    )
            except Exception as exc:
                logger.exception("Rollback: unexpected error restoring %s", snapshot.path)
                results[path] = RestoreResult(path, RestoreOutcome.FAILED, str(exc))
            if not results[path].ok:
                blocked.update(dependents.follow([path]))
        return [results[path] for path, _ in plan]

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

    def _remove_last_turns(self, n: int) -> None:
        """Remove the last *n* turns and clean up orphaned blobs."""
        if n <= 0 or not self._log.periods:
            return

        removed_turns = self._log.periods[-n:]
        self._log.periods = self._log.periods[:-n]

        removed_hashes: set[str] = set()
        for turn in removed_turns:
            for m in turn.mutations:
                # A calibrated row's fresh before blob is neither the turn
                # snapshot nor any after endpoint — collect both sides.
                if m.before_hash:
                    removed_hashes.add(m.before_hash)
                if m.after_hash:
                    removed_hashes.add(m.after_hash)
                # Collect snapshot (before) hashes
                key = MutationLog.snapshot_key(m.path, turn.period_index)
                snap = self._log.snapshots.pop(key, None)
                self._snapshotted.discard(key)
                if snap and snap.content_hash:
                    removed_hashes.add(snap.content_hash)
                if m.old_path:
                    old_key = MutationLog.snapshot_key(m.old_path, turn.period_index)
                    old_snap = self._log.snapshots.pop(old_key, None)
                    self._snapshotted.discard(old_key)
                    if old_snap and old_snap.content_hash:
                        removed_hashes.add(old_snap.content_hash)

        # Only delete blobs not referenced by remaining snapshots/mutations
        still_referenced = self._all_referenced_hashes()
        orphaned = removed_hashes - still_referenced
        if orphaned:
            self._store.remove_blobs(orphaned)

    def _remove_turn_ids(self, turn_ids: set[int]) -> None:
        """Remove explicit turn IDs and clean up orphaned blobs."""
        if not turn_ids or not self._log.periods:
            return

        removed_turns = [turn for turn in self._log.periods if turn.period_index in turn_ids]
        if not removed_turns:
            return
        self._log.periods = [turn for turn in self._log.periods if turn.period_index not in turn_ids]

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
            }

    @classmethod
    def deserialize(cls, data: dict[str, Any], store: SnapshotStore) -> MutationTracker:
        """Restore a MutationTracker from serialized session data."""
        tracker = cls(store)
        if "runs" in data and "turns" in data:
            raise ValueError("A mutation ledger cannot mix Chat turns and Workflow runs")
        for t_data in data.get("turns", []):
            if "run_id" in t_data:
                raise ValueError("Workflow runs require their own mutation ledger")
            tracker._log.periods.append(TurnMutations.from_dict(t_data))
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
        return tracker
