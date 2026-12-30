# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Mutation tracking pipeline for tool event middleware.

Provides before/after orchestration helpers shared by both
``ToolEventMiddleware`` and ``SubAgentEventMiddleware``, eliminating
duplicated mutation-tracking code.
"""

from __future__ import annotations

import asyncio
import contextlib
import fnmatch
import glob
import logging
import os
import re
import stat
import threading
import time
from bisect import bisect_left
from collections import Counter
from collections.abc import Callable, Iterator
from contextvars import ContextVar
from dataclasses import dataclass, field
from functools import cache, partial
from heapq import nsmallest
from pathlib import Path
from typing import TYPE_CHECKING

from chrys.foundation import guard
from chrys.foundation.platform import get_platform
from chrys.foundation.platform.paths import resolve_workspace_path
from chrys.foundation.util.once_close import finish_close
from chrys.service.mutations.coordination import canonical_key, fold_case, landing_key
from chrys.service.mutations.git_state import entry_display_path
from chrys.service.mutations.path_identity import directory_states, same_directory_entry
from chrys.service.mutations.projection import is_reserved_mutation_path
from chrys.service.mutations.tool_names import is_file_write_tool, is_implicit_write_tool, uses_implicit_window
from chrys.service.mutations.trace import (
    allocate_trace_file,
    discard_trace_file,
    parse_trace_write_keys,
    shell_trace_argv,
)
from chrys.service.mutations.types import (
    FileHashDiff,
    FileMutation,
    FileMutationTextSnapshot,
    FileSnapshot,
    MutationOp,
    MutationProvenance,
    MutationSource,
    ShellEndpoint,
    SnapshotSkipReason,
)
from chrys.service.tools.background import BACKGROUND_DIR_NAME
from chrys.service.tools.session_tmp import is_session_tmp_parent, session_tmp_candidate

if TYPE_CHECKING:
    from collections.abc import Generator, Mapping
    from contextvars import Token

    from chrys.service.mutations.coordination import MutationCoordinator
    from chrys.service.mutations.detector import ShellTransfer
    from chrys.service.mutations.git_calibrator import GitDiffCalibrator
    from chrys.service.mutations.store import SnapshotStore
    from chrys.service.mutations.tracker import MutationTracker, ShellBackup, ShellCapture
    from chrys.service.mutations.types import FileMutation

logger = logging.getLogger(__name__)

_MAX_SHELL_CHILD_SNAPSHOT_FILES = 500
_MAX_SHELL_CHILD_SNAPSHOT_BYTES = 64 * 1024 * 1024


# ---------------------------------------------------------------------------
# Pipeline dataclasses
# ---------------------------------------------------------------------------


@dataclass
class MutationContext:
    """Pre-execution mutation tracking state captured by ``prepare_mutation_tracking``."""

    tool_operation_id: str | None = None
    file_mutation: FileMutation | None = None
    capture_at_publication: bool = False
    unpublished_file: FileMutation | None = None
    # True for calls whose writes only implicit detection can observe
    # (shell / implicit write tools).  Every artifact below is optional —
    # coordination off, non-Git cwd, no heuristic targets, fsatrace
    # unavailable can all hold at once — so an abort after execution may
    # have started keys "detection died with the call" off this flag,
    # not off which artifacts happened to arm.
    implicit_detection: bool = False
    opaque_writer: bool = False
    shell_capture: ShellCapture | None = None
    shell_recorded: bool = False
    shell_scan_before: dict | None = None
    git_calibrator: GitDiffCalibrator | None = None
    # Cross-session coordination: the observation window advertised for
    # this call (shell/implicit only) and when it was opened.  The open
    # timestamp doubles as the write-interval lower bound for every
    # window-detected mutation.
    window_id: str | None = None
    window_opened_at: float | None = None
    workspace_cwd: str | None = None
    # Layer 3: per-call fsatrace artifacts.  ``trace_token`` restores the
    # shell wrapper contextvar and must be reset in the middleware context
    # that set it, before settlement is handed to a child task.
    trace_file: str | None = None
    trace_token: Token[tuple[str, ...] | None] | None = None
    observe: guard.WorkspaceObserver = field(default_factory=guard.WorkspaceObserver)


@dataclass
class MutationResult:
    """Post-execution mutation snapshots produced by ``finalize_mutation_tracking``."""

    file_snapshot: tuple[str, str] | None = None
    file_before_missing: bool = False
    file_after_missing: bool = False
    # Set only when ``file_snapshot`` was captured; consumers use both
    # fields together to preserve create/modify/delete semantics.
    file_operation: str | None = None
    file_bytes_changed: bool | None = None
    file_hashes: FileHashDiff | None = None
    file_changed_at: float | None = None
    shell_snapshots: dict[str, FileMutationTextSnapshot] | None = None


@dataclass(frozen=True)
class _ShellObservation:
    """One per-command candidate collected before tracker recording."""

    path: str
    operation: MutationOp
    before_data: bytes | None = None
    calibrated: bool = False
    # Set when the snapshot policy withheld the before content (oversized
    # old blob): the event is still recorded, only the backup is missing.
    before_skip: SnapshotSkipReason | None = None
    before_size: int | None = None
    # The old endpoint was a symlink (Git mode 120000); its blob is the
    # link's target text.  before_symlink_dir is its kind proven from
    # the old tree (None = unprovable).
    before_symlink: bool = False
    before_symlink_dir: bool | None = None
    shared_id: tuple[int, int] | None = None
    shared_nlink: int | None = None
    appeared_after_scan: bool = False


# ---------------------------------------------------------------------------
# Low-level helpers (moved from module-level in old middleware.py)
# ---------------------------------------------------------------------------


def _is_session_artifact(tracker: MutationTracker, path: str, *, resolve_aliases: bool = False) -> bool:
    """Session scratch files and background command logs do not belong to project rollback."""
    session = tracker.store.mutations_dir.parent
    absolute = os.path.abspath(path)
    if os.path.normcase(os.path.dirname(absolute)) == os.path.normcase(str(session / BACKGROUND_DIR_NAME)):
        return True
    # Shell redirects may name the session link before execution. The scan
    # reports physical paths afterwards. Skip unrelated paths cheaply in both.
    if not resolve_aliases and not session_tmp_candidate(tracker.session_tmp_root, absolute, session_alias=session):
        return False
    return is_session_tmp_parent(tracker.session_tmp_root, os.path.dirname(entry_display_path(absolute)))


def _track_file_mutation_before(
    tracker: MutationTracker,
    tool_name: str,
    args: dict,
    call_id: str,
    workspace_cwd: str | None = None,
    tool_operation_id: str | None = None,
    *,
    replay_only: bool = False,
) -> FileMutation | None:
    """Prepare a replay identity or capture the actual write's baseline."""
    file_path = args.get("path", "")
    if not file_path:
        return None
    resolved = resolve_workspace_path(file_path, base_cwd=workspace_cwd)
    if _is_session_artifact(tracker, resolved, resolve_aliases=True):
        return None
    if tool_name == "write_file":
        op = MutationOp.CREATE if not os.path.exists(resolved) else MutationOp.MODIFY
        source = MutationSource.WRITE_FILE
    else:
        op = MutationOp.MODIFY
        source = MutationSource.EDIT_FILE
    if replay_only:
        entry = entry_display_path(resolved)
        if is_reserved_mutation_path(entry):
            return None
        return FileMutation(
            path=entry,
            operation=op,
            source=source,
            tool_call_id=call_id,
            tool_operation_id=tool_operation_id,
            timestamp=time.time(),
            settled=True,
        )
    return tracker.record(resolved, op, source, call_id, tool_operation_id=tool_operation_id)


def _finish_unpublished_file(ctx: MutationContext, tracker: MutationTracker) -> None:
    # Keep a positional replay slot for a rejected, invalid or withdrawn
    # operation without treating any bytes observed during its wait as ours.
    pending, ctx.unpublished_file = ctx.unpublished_file, None
    if pending is not None and ctx.file_mutation is None:
        tracker.record_unpublished_file(pending)


_publication_observer: ContextVar[Callable[[str], contextlib.AbstractContextManager[None]] | None] = ContextVar(
    "file_publication_observer", default=None
)


def observe_publication(path: str) -> contextlib.AbstractContextManager[None]:
    """Run inside the filesystem tool's write lock and active path grant."""
    observer = _publication_observer.get()
    return observer(path) if observer else contextlib.nullcontext()


@contextlib.contextmanager
def observe_file_writes(
    ctx: MutationContext | None, tracker: MutationTracker | None, tool_name: str, call_id: str
) -> Generator[None]:
    """Bind snapshots to the actual publication without extending a tool grant."""
    if ctx is None or tracker is None or not (ctx.capture_at_publication or ctx.file_mutation is not None):
        with _publication_observer.set(None):
            yield
        return

    @contextlib.contextmanager
    def capture(path: str) -> Generator[None]:
        mutation = ctx.file_mutation or _track_file_mutation_before(
            tracker, tool_name, {"path": path}, call_id, ctx.workspace_cwd, ctx.tool_operation_id
        )
        if mutation is None:
            yield
            return
        ctx.file_mutation = mutation
        mutation.t_start = mutation.timestamp
        try:
            yield
        except OSError:
            # A failed atomic publication left the destination untouched. In
            # particular, a competing creator's file must never be rolled back.
            mutation.t_end = time.time()
            tracker.settle_failed_publication(mutation)
            raise
        else:
            mutation.t_end = time.time()
            try:
                tracker.record_after(mutation, settled=True)
            except OSError:
                # The write has already completed. Leave the endpoint unsettled
                # for the normal finalizer without changing the tool's result.
                logger.warning("Could not save the file snapshot at publication", exc_info=True)

    with _publication_observer.set(capture):
        yield


def _track_shell_scan_before(
    tracker: MutationTracker, args: dict, workspace_cwd: str | None, capture: ShellCapture | None, tool_name: str
) -> dict | None:
    """Pre-snapshot likely mutation targets before shell command execution."""
    from chrys.service.mutations.detector import ShellEvidence, ShellMutationDetector
    from chrys.service.mutations.prover import prove_command_outputs
    from chrys.service.mutations.scanner import WorkspaceScanner

    command = args.get("command", "")
    raw_cwd = args.get("workdir") or args.get("cwd") or workspace_cwd
    cwd = resolve_workspace_path(raw_cwd, base_cwd=workspace_cwd) if raw_cwd else resolve_workspace_path(".")

    evidence = ShellEvidence()
    targets, transfers, truncated = ShellMutationDetector.inspect_command(
        command, cwd, shell=tool_name, evidence=evidence
    )
    proof = prove_command_outputs(command, cwd, shell=tool_name)
    proof_cwd_ids = {directory: _entry_id(directory) for directory in proof.proven_cwds}
    empty_cwds = {directory for output in evidence.empty_outputs.values() for directory in output.cwds}
    empty_cwd_ids = {directory: _entry_id(directory) for directory in empty_cwds}
    removed_children = evidence.removed_children
    if truncated:
        tracker.note_shell_detection_truncated(capture)
    resolved = {
        path: entry_display_path(path)
        for path, _ in targets
        if path not in evidence.removal_globs and not _is_session_artifact(tracker, path)
    }
    # A quoted sh -c body is opaque to the detector. The prover can still
    # identify an exact inner redirect. Capture its pre-image even without
    # Git, leaving the ordinary after-scan and byte checks in force.
    detected = set(resolved.values())
    for writer in (*proof.proven_outputs, *proof.proven_inplace_edits):
        if (
            writer not in detected
            and landing_key(writer) in proof.expected
            and not os.path.isdir(writer)
            and not _is_session_artifact(tracker, writer)
        ):
            targets.append((writer, MutationOp.MODIFY))
            resolved[writer] = writer
    target_paths = list(dict.fromkeys(resolved.values()))
    directory_targets = {path for path in target_paths if os.path.isdir(path)}
    # Operands select directories to observe. Only an actual identity
    # transition during a completed operation can advance an older record.
    watched = {}
    if not truncated:
        # Use the same physical parent route as the captured children, even
        # when the workspace itself was opened through a directory alias.
        directories = {entry_display_path(path) for path in evidence.directories}
        directories.update(
            entry_display_path(t.destination)
            for t in transfers
            if t.move and resolved.get(t.source) in directory_targets
        )
        watched = directory_states(directories | directory_targets)
    if (
        not target_paths
        and not evidence.link_replacements
        and not evidence.git_revisions
        and not evidence.git_removals
        and not evidence.removal_globs
        and not watched
        and not proof.proven_outputs
        and not proof.proven_inplace_edits
        and not proof.proven_filters
    ):
        return None

    transfer_budget = iter(range(_MAX_TRANSFER_NAMES))
    moves, expanded, incomplete = _capture_transfers(transfers, tracker, transfer_budget)
    if incomplete:
        tracker.note_shell_detection_truncated(capture)
    # Wildcards describe a selection, not an entry. Passing one to lstat
    # on Windows invalidates the entire scan, including unrelated files.
    if get_platform().is_windows:
        target_paths = [path for path in target_paths if not any(c in os.path.splitdrive(path)[1] for c in "*?")]

    # Keep a directory alias's children attached to the directory observed
    # before execution. Unlinking/retargeting the alias does not delete them.
    # Reserve the original directory budget before adding relative paths
    # discovered under another cwd. A physical root is charged at most once.
    roots = {path: os.path.realpath(path) for path in directory_targets}
    removed_dirs = {resolved[p] for p in evidence.removals if p in resolved and resolved[p] in directory_targets}
    direct_roots = {roots[path] for raw, path in resolved.items() if raw in evidence.direct_targets and path in roots}
    extra_roots = set(roots.values()) - direct_roots
    scan_targets = [path for path in target_paths if path not in directory_targets]
    # Expanded sources are children, never unbounded explicit backups.
    # Keep the same scan at both endpoints, including for a new destination.
    links = {path for path in expanded if os.path.islink(path)}
    # The scanner skips links. Probe only the entries, never their children.
    probe_links = links.copy()
    if links:
        for transfer in moves:
            if transfer.source in links:
                probe_links.update(path for path in transfer.landings() if not os.path.isdir(path))
    scanner = WorkspaceScanner(cwd)
    child_links: dict[str, int] = {}
    try:
        scan = scanner.scan_paths(scan_targets, links=child_links if moves else None)
    except OSError:
        logger.debug("Shell before-scan failed", exc_info=True)
        tracker.note_shell_detection_truncated(capture)
        child_links.clear()
        scan_targets = []
        scan = {}
    # Explicit file/missing/link targets refresh the hash chain independently
    # of the child budget. save() validates their existence; directory links
    # need their own entry backup as well as their children's stable scan.
    probe_targets = dict.fromkeys(path for path in target_paths if path not in directory_targets)
    pre_snapshot_targets = dict.fromkeys(path for path in target_paths if path in probe_targets or os.path.islink(path))
    copy_sources: list[str] = []
    relocated: dict[str, tuple[str, tuple[int, ...]]] = {}
    spare_files = _MAX_SHELL_CHILD_SNAPSHOT_FILES
    spare_bytes = _MAX_SHELL_CHILD_SNAPSHOT_BYTES

    # Admit whole roots in priority order at both endpoints. A failed
    # directory walk or an oversized tree cannot invalidate earlier backups.
    def extend_scan(roots: set[str], probes: set[str]) -> None:
        nonlocal spare_files, spare_bytes
        ordered = sorted(roots)
        links_found: dict[str, int] = {}
        watch_links = bool(moves) or not roots.isdisjoint(removed_dirs)
        extra = scanner.scan_paths(ordered, links=links_found if watch_links else None)
        additional = {path for path in extra.keys() | probes if path not in scan and path not in pre_snapshot_targets}
        cost = sum(
            extra[path].size if path in extra else os.lstat(path).st_size if os.path.islink(path) else 0
            for path in additional
        )
        if len(additional) > spare_files or cost > spare_bytes:
            tracker.note_shell_detection_truncated(capture)
            if capture is not None and len(ordered) == 1 and os.path.isdir(ordered[0]):
                for name in (ordered[0], *(m.destination for m in moves if m.source == ordered[0] and not m.copy)):
                    if len(capture.limited_roots) < 8 and name not in capture.limited_roots:
                        capture.limited_roots.append(name)
            return
        spare_files -= len(additional)
        spare_bytes -= cost
        scan_targets.extend(ordered)
        scan.update(extra)
        child_links.update(links_found)
        pre_snapshot_targets.update(dict.fromkeys(probes))

    for root in [*sorted(direct_roots), *sorted(extra_roots)]:
        try:
            extend_scan({root}, set())
        except OSError:
            tracker.note_shell_detection_truncated(capture)
    manual_removals: set[str] = set()
    if evidence.git_removals or evidence.git_revisions or evidence.removal_globs:
        from chrys.service.mutations.git_calibrator import git_worktree_targets
        from chrys.service.mutations.path_identity import restore_parent_unchanged

        # Expanded names share the remaining child budget. A speculative
        # match must never authorize deleting a previously verified copy.
        tracked, limited = git_worktree_targets(
            evidence.git_removals, evidence.git_revisions, spare_files, workspace_cwd or cwd
        )
        inputs: set[str] = set()
        if evidence.removal_globs:
            expanded_globs, glob_limited = _visible_glob_targets(
                evidence.removal_globs, workspace_cwd or cwd, spare_files - len(tracked)
            )
            limited |= glob_limited
            inputs = tracker.with_locked_log(
                lambda log: {
                    landing_key(name)
                    for period in log.periods
                    for row in period.mutations
                    for name in (row.copy_source, *row.move_sources, *(row.read_inputs or ()))
                    if name
                }
            )
            inputs.intersection_update(landing_key(path) for path in expanded_globs)
            tracked.extend(expanded_globs)
        for path in tracked:
            if (
                path in pre_snapshot_targets
                or path in scan
                or path in manual_removals
                or _is_session_artifact(tracker, path)
            ):
                continue
            if not restore_parent_unchanged(path):
                limited = True
                continue
            try:
                entry = os.lstat(path)
            except FileNotFoundError, NotADirectoryError:
                continue
            except OSError:
                limited = True
                continue
            if not (stat.S_ISREG(entry.st_mode) or stat.S_ISLNK(entry.st_mode)) or entry.st_size > spare_bytes:
                limited = True
                continue
            spare_files -= 1
            spare_bytes -= entry.st_size
            if landing_key(path) in inputs:
                manual_removals.add(path)
            else:
                pre_snapshot_targets[path] = None
                evidence.removals.add(path)
        if limited:
            tracker.note_shell_detection_truncated(capture)
    if expanded:
        try:
            extend_scan(expanded - links, probe_links)
        except OSError:
            tracker.note_shell_detection_truncated(capture)
    if capture is not None and removed_children:
        try:
            if spare_files:
                copy_sources, spare_bytes = _copy_sources_to_back_up(
                    moves,
                    removed_children,
                    scan.keys() | pre_snapshot_targets.keys(),
                    tracker.store,
                    spare_files,
                    spare_bytes,
                )
                spare_files -= len(copy_sources)
            # Reuse the inventory for nested overwrites only after
            # reserving every direct child backup.
            if nested := _nested_copy_paths(moves, removed_children, tracker):
                extend_scan(nested, set())
        except OSError:
            tracker.note_shell_detection_truncated(capture)
    if moves:
        try:
            writes = {resolved[path] for path, op in targets if op is MutationOp.MODIFY and path in resolved}
            writes.update(entry_display_path(path) for path in evidence.removals)
            relocated = _relocated_children(moves, scan.keys() | pre_snapshot_targets.keys(), writes)
            if relocated:
                displaced_links = {path for path in relocated if os.path.islink(path)}
                extend_scan(relocated.keys() - displaced_links, displaced_links)
        except OSError:
            tracker.note_shell_detection_truncated(capture)
    # Link text belongs to the directory entry. Reserve existing
    # regular-file backups first and never walk a link's referent.
    optional = child_links.keys() - pre_snapshot_targets.keys()
    if len(optional) <= spare_files and sum(child_links[p] for p in optional) <= spare_bytes:
        pre_snapshot_targets.update(dict.fromkeys(sorted(optional)))
        spare_files -= len(optional)
        spare_bytes -= sum(child_links[p] for p in optional)
    else:
        tracker.note_shell_detection_truncated(capture)
    # Observe sibling names for explicit writers independently of proof.
    # Never infer a proof for a second independently targeted path.
    from chrys.service.mutations.store import FileProbe, shared_names

    siblings: dict[str, tuple[str, tuple[int, int]]] = {}
    raw_writers = {path for path, op in targets if path in resolved and op in (MutationOp.CREATE, MutationOp.MODIFY)}
    writers = {resolved[path] for path in raw_writers}
    for writer in sorted(writers | proof.proven_outputs.keys()):
        if not spare_files or writer not in pre_snapshot_targets:
            continue
        try:
            entry = os.lstat(writer)
        except OSError, ValueError:
            continue
        if entry.st_nlink < 2 or not stat.S_ISREG(entry.st_mode):
            continue
        names = shared_names(writer, entry)
        if not names:
            continue
        peers = {os.path.join(os.path.dirname(writer), os.fsdecode(name)) for name in names}
        if peers.intersection(pre_snapshot_targets) != {writer} or not peers.isdisjoint(scan.keys() - {writer}):
            continue
        peers.remove(writer)
        cost = len(peers) * entry.st_size
        if len(peers) <= spare_files and cost <= spare_bytes:
            spare_files -= len(peers)
            spare_bytes -= cost
            for peer in sorted(peers):
                siblings[peer] = writer, (entry.st_dev, entry.st_ino)
                pre_snapshot_targets[peer] = None
    if capture is not None:
        tracker.pre_snapshot(list(dict.fromkeys([*pre_snapshot_targets, *scan, *copy_sources])), capture=capture)
        copy_sources = [path for path in copy_sources if _copy_source_backed(path, capture)]
    # Same-size rewrites can leave mtime_ns untouched on filesystems with
    # coarse timestamps, so a stat-only diff misses them. Keep bounded content
    # probes for explicit file targets (never directories) to catch that case;
    # the store's snapshot policy still withholds oversized content.
    # A cached turn snapshot is not proof of the version now moving.
    # Recheck reused children without allocating additional backup slots.
    probe_paths = set(pre_snapshot_targets)
    if capture is not None:
        probe_paths.update(path for path in (*scan, *copy_sources) if path in capture.hashes)
        probe_paths.update(relocated.keys() & scan.keys())
    probes = {path: tracker.store.probe(path) for path in probe_paths}
    indirect: dict[str, FileProbe] = {}
    if capture is not None:
        for path in manual_removals:
            observed = tracker.store.probe(path)
            if observed.content_hash:
                tracker.capture_interrupted_version(capture, path, observed.content_hash)
                indirect[path] = observed
            else:
                tracker.note_shell_detection_truncated(capture)
        # A glob or directory transfer can replace a child without changing
        # size, mode or mtime. Its bounded pre-scan already saved the bytes.
        if moves:
            for path in scan.keys() - probes.keys():
                saved = capture.before.get(path)
                if saved and saved.content_hash:
                    probes[path] = FileProbe(True, saved.content_hash, is_symlink=saved.is_symlink)
        for path, probe in probes.items():
            if (
                probe.content_hash
                and path in capture.hashes
                and (probe.content_hash != capture.hashes[path] or probe.is_symlink != (path in capture.cached_links))
            ):
                tracker.capture_interrupted_version(capture, path, probe.content_hash)

    # Reuse exact matches for input hints. The more permissive route
    # inventory can include dotfiles and case-only near matches.
    copy_inputs: list[tuple[ShellTransfer, str]] = []
    recursive_inputs: set[str] = set()
    recursive_aliases = dict(evidence.recursive_aliases)

    def add_children(root: str, names: set[str], follow_stamps: dict[str, tuple[int, ...]] | None) -> None:
        # Only -L follows links below a command-line directory.
        for name in names:
            if not name:
                continue
            path = os.path.join(root, name)
            recursive_inputs.add(path)
            if follow_stamps and (stamp := follow_stamps.get(fold_case(name))) and stat.S_ISLNK(stamp[-1]):
                recursive_aliases[path] = True

    for move in moves:
        operand = move.copy_operand
        if operand is None or move.implicit_dotfile:
            continue
        if operand.pattern:
            copy_inputs.append((operand, move.source))
        # A transient copy may leave no landing to identify its inputs.
        follow = evidence.recursive_copies.get(operand)
        follow_children = operand in evidence.dereference_copies
        if follow and operand.pattern and os.path.islink(move.source):
            recursive_aliases[move.source] = follow_children or recursive_aliases.get(move.source, False)
        elif follow is not None and move.names:
            add_children(move.source, move.names, move.stamps if follow_children else None)

    links_by_name: dict[str, set[str]] = {}
    routes = _MAX_EXPANDED_ROUTES

    def link_destinations(path: str, *, follow_leaf: bool = False) -> set[str]:
        # A previous ln may redirect the parent. The subsequent
        # writer can spell the resulting entry by either name.
        nonlocal routes
        destinations = {entry_display_path(path)}
        operand = Path(path)
        for parent in (operand, *operand.parents) if follow_leaf else operand.parents:
            sources = links_by_name.get(landing_key(str(parent)))
            if not sources:
                continue
            if len(sources) > routes:
                tracker.note_shell_detection_truncated(capture)
                break
            routes -= len(sources)
            suffix = operand.relative_to(parent)
            for source in sources:
                directory, leaf = os.path.split(parent.parent / source / suffix)
                destinations.add(os.path.join(os.path.realpath(directory), leaf))
        return destinations

    if capture is not None and (
        evidence.link_sources or evidence.link_copies or any(p.is_symlink for p in probes.values())
    ):
        # An output may name a file link, including one created and removed
        # within this command. Save its original bytes for manual recovery
        # only. An alias is never authority to restore its referent in place.
        scope = Path(os.path.realpath(workspace_cwd or cwd))

        link_replacements = set()
        for operand, sources in evidence.link_sources.items():
            for destination in link_destinations(operand):
                links_by_name.setdefault(landing_key(destination), set()).update(sources)
                if operand in evidence.link_replacements:
                    link_replacements.add(destination)

        possible = {writer for writer in writers if writer in probes and probes[writer].is_symlink}
        # Trace each writer back through renames of either the leaf or a
        # parent. Only inspect link entries admitted to the bounded scan.
        existing = {
            landing_key(path): path
            for path, probe in probes.items()
            if probe.is_symlink and Path(path).is_relative_to(scope)
        }
        origins: dict[Path, list[Path]] = {}
        # cp -P/-R may carry a symlink to a different parent. Use only
        # literal operands and entries from the bounded source inventory.
        # This is a hint for manual recovery, never proof of a move.
        copy_origins: dict[Path, list[Path]] = {}
        copy_roots = set()
        copies = {item for item in evidence.link_copies if not item.pattern}
        copies.update(
            pattern._replace(source=name)
            for pattern, name in copy_inputs
            if pattern in evidence.link_copies and not glob.has_magic(os.path.dirname(pattern.source))
        )
        glob_children: set[str] = set()
        for item in sorted(copies):
            src = Path(entry_display_path(item.source))
            if not src.is_relative_to(scope):
                continue
            for dst in sorted(map(Path, link_destinations(item.destination))):
                # A directory operand can itself be a symlink. Use the
                # same physical parent as the subsequent writer probes.
                child = Path(entry_display_path(str(dst / src.name)))
                landings = (dst,) if item.contents else (dst, child)
                if item.pattern:
                    glob_children.add(landing_key(str(child)))
                    if dst.is_dir():
                        landings = (child,)
                for target in landings:
                    copy_origins.setdefault(Path(landing_key(str(target))), []).append(src)
            copy_roots.add(str(src))
            if src.is_symlink():
                existing[landing_key(str(src))] = str(src)
        for move in moves:
            if move.source in copy_roots and move.stamps:
                for child in move.names or ():
                    stamp = move.stamps.get(fold_case(child))
                    if child and stamp and stat.S_ISLNK(stamp[-1]):
                        source = os.path.join(move.source, child)
                        existing[landing_key(source)] = source
            if move.copy or move.pattern:
                continue
            for landing in move.landings():
                origins.setdefault(Path(landing_key(landing)), []).append(Path(move.source))
        # A redirected move is opaque to the automatic restore pass.
        # Its literal operand still identifies a possible source route.
        for transfer in transfers:
            if transfer.move and transfer.may_redirect and not transfer.pattern:
                src = Path(transfer.source)
                dst = Path(transfer.destination)
                for target in (dst, dst / src.name):
                    origins.setdefault(Path(landing_key(str(target))), []).append(src)
        # A command can replace a directory alias that was already
        # resolved to a different parent by the pre-command scan.
        names = writers | raw_writers | {os.path.realpath(path) for path in possible}
        # rm and mv replace a directory entry without following its
        # final symlink. A destination that becomes a directory link
        # during execution may also receive a child by basename.
        entries = {path for path, op in targets if path in resolved and op in (MutationOp.DELETE, MutationOp.MOVE)}
        entries.update(link_replacements)

        def may_cross_link(destination: str) -> bool:
            if not links_by_name and not existing:
                return False
            key = Path(landing_key(destination))
            return any(
                parent in origins or str(parent) in links_by_name or str(parent) in existing
                for parent in (key, *key.parents)
            )

        name_budget = iter(range(_MAX_TRANSFER_NAMES))
        for move in moves:
            if move.contents:
                # A contents copy (cp -R src/.) includes dotfiles. Use
                # only the shallow names already admitted to its inventory.
                if may_cross_link(move.destination):
                    if move.names is None or len(move.names) > _MAX_EXPANDED_ROUTES:
                        tracker.note_shell_detection_truncated(capture)
                        continue
                    names.update(
                        os.path.join(move.destination, name) for name in move.names if name and os.sep not in name
                    )
                continue
            if move.pattern:
                # A copy glob near a new alias cannot establish its
                # source identity. Its visible basenames are still
                # bounded hints for displaced destination children.
                if (
                    move.copy_parent
                    and move.copy_parent == move.alias
                    and may_cross_link(move.destination)
                    and not glob.has_magic(move.copy_parent)
                    and Path(move.copy_parent).is_relative_to(scope)
                ):
                    children = _inventory(move.copy_parent, name_budget, move.pattern)
                    if children is None or len(children) > _MAX_EXPANDED_ROUTES:
                        tracker.note_shell_detection_truncated(capture)
                        continue
                    names.update(
                        os.path.join(move.destination, name)
                        for name in children
                        if (move.pattern.startswith(".") or not name.startswith("."))
                        and fnmatch.fnmatchcase(name, move.pattern)
                    )
                continue
            if move.implicit_dotfile:
                continue
            child = move.landings()[1]
            if move.copy:
                names.add(child)
            else:
                entries.add(child)
        # A single path can be both unlinked and written through. Keep
        # both probes so a later unlink cannot hide the original link.
        writer_counts = Counter(
            landing_key(destination)
            for path, op in targets
            if copy_origins and path in resolved and op in (MutationOp.MODIFY, MutationOp.CREATE)
            for destination in link_destinations(path)
        )
        # Unlike an explicit copy, a glob contributes only its destination
        # directory to targets. Count the child once, never as a later write.
        writer_counts.update(glob_children)
        pending = [(Path(path), Path(path), False, 0, True) for path in sorted(entries)]
        pending.extend((Path(path), Path(path), True, 0, not copy_origins) for path in sorted(names))
        candidates = {(path, True) for path in possible}
        # ln -f unlinks the entry, including an existing symlink. Its
        # referent is untouched unless another command writes through it.
        candidates.update((path, False) for path in link_replacements)
        visited: set[tuple[Path, Path, bool, int, bool]] = set()
        while pending:
            item = pending.pop()
            if item in visited:
                continue
            visited.add(item)
            writer, lookup, follow, moved_depth, trace_copy = item
            key = Path(landing_key(str(lookup)))
            for depth, parent in enumerate((key, *key.parents)):
                if not depth and not follow:
                    continue
                # Links carried by a move resolve at their destination.
                # A link above the moved entry stayed at the source.
                route = writer if depth <= moved_depth else lookup
                sources = links_by_name.get(str(parent), set())
                if (old_link := existing.get(str(parent))) and old_link != str(route):
                    try:
                        sources = sources | {os.readlink(old_link)}
                    except OSError:
                        tracker.note_shell_detection_truncated(capture)
                if sources and depth < len(route.parts):
                    if len(sources) > routes:
                        tracker.note_shell_detection_truncated(capture)
                        break
                    routes -= len(sources)
                    link = route.parents[depth - 1] if depth else route
                    suffix = route.relative_to(link)
                    for source in sorted(sources):
                        # A not-yet-created parent may precede ".." in the link.
                        directory, leaf = os.path.split(link.parent / source / suffix)
                        candidate = os.path.join(os.path.realpath(directory), leaf)
                        candidates.add((candidate, follow))
                        if Path(candidate).is_relative_to(scope):
                            pending.append((Path(candidate), Path(candidate), follow, 0, trace_copy or not depth))
                previous = origins.get(parent, [])
                # Copying a symlink does not write through it. Trace the
                # copy only for a child, a later alias or another writer.
                if depth or trace_copy or writer_counts[str(parent)] > 1:
                    previous = previous + copy_origins.get(parent, [])
                if previous:
                    if len(previous) > routes:
                        tracker.note_shell_detection_truncated(capture)
                        break
                    routes -= len(previous)
                    # The lookup retains the spelling of the source operand.
                    suffix = lookup.relative_to(lookup.parents[depth - 1]) if depth else Path()
                    pending.extend((route, src / suffix, follow, depth, True) for src in previous)
        for candidate, follow in sorted(candidates):
            try:
                origin = os.path.realpath(candidate, strict=True) if follow else candidate
                if origin in pre_snapshot_targets or origin in scan or origin in indirect:
                    continue
                if not Path(origin).is_relative_to(scope) or _is_session_artifact(tracker, origin):
                    tracker.note_shell_detection_truncated(capture)
                    continue
                entry = os.lstat(origin)
                if not stat.S_ISREG(entry.st_mode) and (follow or not stat.S_ISLNK(entry.st_mode)):
                    continue
                if not spare_files or entry.st_size > spare_bytes:
                    tracker.note_shell_detection_truncated(capture)
                    continue
                spare_files -= 1
                spare_bytes -= entry.st_size
                observed = tracker.store.probe(origin)
                if not observed.content_hash or observed.is_symlink != stat.S_ISLNK(entry.st_mode):
                    tracker.note_shell_detection_truncated(capture)
                    continue
                tracker.capture_interrupted_version(capture, origin, observed.content_hash)
                indirect[origin] = observed
            except FileNotFoundError, NotADirectoryError:
                continue
            except OSError, ValueError:
                tracker.note_shell_detection_truncated(capture)
    if any(probe.skip_reason is SnapshotSkipReason.UNREADABLE for probe in probes.values()):
        tracker.note_shell_detection_truncated(capture)
    remaining = _MAX_SHELL_CHILD_SNAPSHOT_BYTES
    input_versions: dict[str, str | None] = {}
    for _, filter_inputs in proof.proven_filters.values():
        for source in filter_inputs:
            if not source or source in input_versions or len(input_versions) >= _MAX_EXPANDED_ROUTES:
                continue
            input_versions[source] = None
            try:
                size = os.lstat(source).st_size
                if size <= remaining and not os.path.islink(source) and os.path.isfile(source):
                    remaining -= size
                    input_versions[source] = tracker.store.probe(source).content_hash
            except OSError:
                pass
    # An output can disappear within one command (cp a b && rm b).
    # Check inputs with a previous file-tool write using what remains
    # of the ordinary scan and filter budgets.
    observed_inputs: dict[str, ShellEndpoint] = {}
    sources = set(proof.filter_sources)
    sources.update(entry_display_path(path) for path in evidence.input_paths)
    copy_inputs.extend(
        (transfer, entry_display_path(transfer.source))
        for transfer in transfers
        if not transfer.pattern and not transfer.move and not transfer.contents
    )

    # A filter or copy may read through several links created and
    # removed within the command. Reuse the remaining link-route budget.
    def expand_links(inputs: set[str], *, follow_leaf: bool) -> None:
        if not links_by_name:
            return
        pending_inputs = [(source, 0) for source in inputs]
        while pending_inputs:
            name, depth = pending_inputs.pop()
            # A directory alias may expand to a descendant of itself.
            if depth >= 40:
                tracker.note_shell_detection_truncated(capture)
                continue
            for target in link_destinations(name, follow_leaf=follow_leaf):
                if target not in inputs:
                    inputs.add(target)
                    pending_inputs.append((target, depth + 1))

    # A new link can be a glob's parent or one of its matches. These
    # additional input names cannot authorize a destination or a write.
    glob_budget = iter(range(_MAX_TRANSFER_NAMES))

    def glob_inputs(patterns: set[str]) -> set[str]:
        expand_links(patterns, follow_leaf=False)
        found: set[str] = set()
        if links_by_name:
            # A wildcard component can select a directory alias that
            # does not exist until the preceding ln runs.
            redirected: set[str] = set()
            for pattern in sorted(patterns):
                matcher = re.compile(glob.translate(pattern, recursive=True))
                parts = Path(pattern).parts
                for alias in evidence.link_sources:
                    if next(glob_budget, None) is None:
                        tracker.note_shell_detection_truncated(capture)
                        return found
                    if matcher.fullmatch(alias):
                        found.add(alias)
                    depth = len(Path(alias).parts)
                    if depth < len(parts) and glob.has_magic(parts[depth - 1]):
                        prefix = os.path.join(*parts[:depth])
                        if re.fullmatch(glob.translate(prefix, recursive=True), alias):
                            redirected.add(os.path.join(alias, *parts[depth:]))
            expand_links(redirected, follow_leaf=False)
            patterns.update(redirected)
        physical = {entry_display_path(pattern) for pattern in patterns}
        matches, limited = _visible_glob_targets(physical, workspace_cwd or cwd, spare_files, budget=glob_budget)
        if limited:
            tracker.note_shell_detection_truncated(capture)
        found.update(matches)
        return found

    if evidence.filter_globs:
        sources.update(glob_inputs(set(evidence.filter_globs)))
    if links_by_name:
        for transfer in transfers:
            if not transfer.pattern or not transfer.may_redirect or transfer.move:
                continue
            matched = glob_inputs({transfer.source})
            copy_inputs.extend((transfer, path) for path in matched)
            follow = evidence.recursive_copies.get(transfer)
            if follow is None:
                continue
            if follow:
                expand_links(matched, follow_leaf=True)
            for path in matched:
                if (follow or not os.path.islink(path)) and os.path.isdir(path):
                    recursive_aliases[path] = transfer in evidence.dereference_copies or recursive_aliases.get(
                        path, False
                    )

    # Redirected sources lack a reliable transfer inventory. Spend only
    # its remaining budget on possible inputs, never on inferred outputs.
    if recursive_aliases:
        workspace = Path(os.path.realpath(workspace_cwd or cwd))
        seen_aliases: set[tuple[str, bool]] = set()
        while recursive_aliases:
            alias, follow_children = recursive_aliases.popitem()
            root = os.path.realpath(alias)
            if not Path(root).is_relative_to(workspace) or (root, follow_children) in seen_aliases:
                continue
            if len(seen_aliases) >= _MAX_EXPANDED_ROUTES:
                tracker.note_shell_detection_truncated(capture)
                break
            seen_aliases.add((root, follow_children))
            if not os.path.isdir(root):
                recursive_inputs.add(root)
                continue
            stamps = {} if follow_children else None
            names = _inventory(root, transfer_budget, stamps=stamps)
            if names is None:
                tracker.note_shell_detection_truncated(capture)
                break
            add_children(root, names, stamps)

    link_entries: set[str] = set()
    for transfer, source in copy_inputs:
        # cp -P still resolves directory links, but copies the leaf itself.
        if transfer in evidence.link_copies and transfer not in evidence.followed_copies:
            link_entries.add(source)
        else:
            sources.add(source)
    expand_links(sources, follow_leaf=True)
    expand_links(link_entries, follow_leaf=False)
    sources.update({os.path.realpath(source) for source in sources if os.path.islink(source)})
    sources.update(link_entries)
    if sources or recursive_inputs:
        # Match against prior writes before probing any child. Direct
        # operands get first use of the remaining snapshot budget.
        tracked_inputs = tracker.file_tool_inputs(sources | recursive_inputs)
        for source in sorted(tracked_inputs, key=lambda name: name not in sources):
            if digest := input_versions.get(source):
                observed_inputs[source] = ShellEndpoint(digest, False)
                continue
            if source in probes:
                observed = probes[source]
            else:
                try:
                    entry = os.lstat(source)
                    if not (stat.S_ISREG(entry.st_mode) or stat.S_ISLNK(entry.st_mode)):
                        continue
                    if not spare_files or entry.st_size > min(spare_bytes, remaining):
                        tracker.note_shell_detection_truncated(capture)
                        continue
                    spare_files -= 1
                    spare_bytes -= entry.st_size
                    remaining -= entry.st_size
                    observed = tracker.store.probe(source)
                except OSError:
                    continue
            if observed.content_hash:
                observed_inputs[source] = ShellEndpoint(observed.content_hash, observed.is_symlink)

    # Bind lineage to a live version before the command can replace it.
    # Only this period's latest occurrence can supply a temporary input.
    lineage: dict[str, FileMutation] = {}
    if capture is not None:
        wanted = set(input_versions) | set(probes) | {m.source for m in moves}
        previous = tracker.with_locked_log(lambda _: {m.path: m for m in capture.period.mutations if m.path in wanted})
        lineage = {
            path: row for path, row in previous.items() if tracker.store.same_revision(path, row.output_revision)
        }
    return {
        "scan": scan,
        "siblings": siblings,
        "lineage": lineage,
        "metadata": {entry_display_path(p) for p in evidence.metadata},
        # Only consider an operand whose alternatives were all absent before
        # execution. Preserve the other candidates for the after-scan.
        "empty_outputs": {
            path: output
            for path, output in evidence.empty_outputs.items()
            if all(resolved.get(p) == p and p in probes and not probes[p].existed for p in output.candidates)
        },
        "empty_cwd_ids": empty_cwd_ids,
        "targets": scan_targets,
        "cwd": cwd,
        "probes": probes,
        "indirect": indirect,
        "moves": moves,
        "copy_sources": copy_sources,
        "relocated": relocated,
        "input_versions": input_versions,
        "observed_inputs": observed_inputs,
        "proof": proof,
        "proof_cwd_ids": proof_cwd_ids,
        "watched_dirs": watched,
    }


_MAX_TRANSFER_NAMES = 32768
_MAX_EXPANDED_ROUTES = 500


@dataclass(frozen=True)
class _Transfer:
    source: str
    destination: str
    identity: tuple[int, int] | None
    # A leaf owns only itself. None is an incomplete inventory or an
    # intermediate path, never evidence that a named child was absent.
    names: set[str] | None
    pattern: str | None = None
    absent: frozenset[str] = frozenset()
    copy_parent: str | None = None
    # The directory operand can be a link that is retargeted during execution.
    directory: str | None = None
    stamps: dict[str, tuple[int, ...]] | None = None
    copy: bool = False
    container_id: tuple[int, int] | None = None

    alias: str | None = None
    contents: bool = False
    implicit_dotfile: bool = False
    copy_operand: ShellTransfer | None = None

    def landings(self) -> tuple[str, str]:
        # Directory contents land directly in the same physical root the
        # scanner pinned. Keep the lexical entry separate for link moves.
        root = self.directory or self.destination
        return root if self.copy else self.destination, os.path.join(root, os.path.basename(self.source))


def _nested_copy_paths(moves: list[_Transfer], removed: set[str], tracker: MutationTracker) -> set[str]:
    """Pair only concrete regular files under pinned parents, never traverse a nested alias."""
    from chrys.service.mutations.scanner import DEFAULT_EXCLUDES

    paths: set[str] = set()
    for move in moves:
        if not move.contents or move.source not in removed:
            continue
        if move.names is None:
            raise OSError("Incomplete copy inventory")
        for name in move.names:
            if os.sep not in name or name.startswith("."):
                continue
            if not DEFAULT_EXCLUDES.isdisjoint(Path(name).parts):
                raise OSError("Excluded copy subtree")
            for root in (move.source, move.directory or move.destination):
                path = os.path.join(root, name)
                if os.path.realpath(path) != path or _is_session_artifact(tracker, path):
                    raise OSError("Unverified copy path")
                try:
                    entry = os.lstat(path)
                except FileNotFoundError:
                    if root == move.source:
                        raise
                else:
                    if not stat.S_ISREG(entry.st_mode):
                        raise OSError("Non-file copy path")
                paths.add(path)
                if len(paths) > _MAX_SHELL_CHILD_SNAPSHOT_FILES:
                    raise OSError("Copy inventory exceeds backup budget")
    return paths


def _copy_source_backed(path: str, capture: ShellCapture) -> bool:
    if (saved := capture.before.get(path)) is not None:
        return saved.content_hash is not None
    # pre_snapshot reuses this period's last endpoint. An external edit
    # since that observation can make the destination the only copy.
    digest = capture.hashes.get(path)
    return digest is not None and capture.owner.store.probe(path).content_hash == digest


def _copy_sources_to_back_up(
    moves: list[_Transfer],
    removed_children: set[str],
    covered: set[str],
    store: SnapshotStore,
    spare_files: int,
    spare_bytes: int,
) -> tuple[list[str], int]:
    """Use only spare capacity for direct children selected by a later rm dir/*."""
    # The transfer inventory already bounds the name count. Keep a
    # deterministic subset even when it exceeds the child snapshot cap.
    candidates = {
        (move.source, name)
        for move in moves
        if move.copy and move.directory and move.source in removed_children and move.names
        for name in move.names
        if name
        and not name.startswith(".")
        and os.sep not in name
        and os.path.join(move.source, name) not in covered
        and (
            (hint := (move.stamps or {}).get(fold_case(name))) is None
            or (stat.S_ISREG(hint[5]) and store.policy.classify_size(hint[2]) is None)
        )
    }
    # Bound metadata checks independently of the remaining content reads.
    # Prefer smaller files so a large entry cannot displace the whole batch.
    eligible = []
    for source, name in nsmallest(_MAX_SHELL_CHILD_SNAPSHOT_FILES, candidates):
        path = os.path.join(source, name)
        entry = os.lstat(path)
        if stat.S_ISREG(entry.st_mode) and store.policy.classify_size(entry.st_size) is None:
            eligible.append((entry.st_size, path))
    sources = []
    for size, path in sorted(eligible)[:spare_files]:
        if size > spare_bytes:
            break
        spare_bytes -= size
        sources.append(path)
    return sources, spare_bytes


def _stamp(path: str) -> tuple[int, ...] | None:
    try:
        entry = os.lstat(path)
    except OSError:
        return None
    if not entry.st_ino:
        return None
    return entry.st_dev, entry.st_ino, entry.st_size, entry.st_mtime_ns, entry.st_ctime_ns, stat.S_IFMT(entry.st_mode)


def _entry_id(path: str) -> tuple[int, int] | None:
    try:
        entry = os.lstat(path)
    except OSError:
        return None
    return (entry.st_dev, entry.st_ino)


def _same_entry(path: str, identity: tuple[int, int] | None) -> bool:
    # Zero proves existence, never identity, on volumes without file IDs.
    return identity is not None and identity[1] != 0 and _entry_id(path) == identity


def _matches(name: str, pattern: str) -> bool:
    # Bash can pass an unmatched pattern verbatim. Keep that possible
    # origin alongside expanded names, including in intermediate moves.
    name, pattern = landing_key(name), landing_key(pattern)
    return name == pattern or fnmatch.fnmatch(name, pattern)


def _inventory(
    root: str,
    budget: Iterator[int],
    pattern: str | None = None,
    *,
    stamps: dict[str, tuple[int, ...]] | None = None,
) -> set[str] | None:
    """Bound directory evidence independently of the content backup limit."""
    names: set[str] = set()
    pending = [""]
    try:
        while pending:
            parent = pending.pop()
            with os.scandir(os.path.join(root, parent)) as entries:
                for entry in entries:
                    if next(budget, None) is None:
                        return None
                    name = os.path.join(parent, entry.name)
                    if pattern == "**":
                        if not _matches(entry.name, "*") or not entry.is_dir(follow_symlinks=False):
                            continue
                        pending.append(name)
                    elif pattern is not None:
                        if not _matches(name, pattern):
                            continue
                    elif entry.is_dir(follow_symlinks=False):
                        pending.append(name)
                        continue
                    if stamps is not None and (stamp := _stamp(entry.path)) is not None:
                        stamps[fold_case(name)] = stamp
                    names.add(name)
    except FileNotFoundError, NotADirectoryError:
        return set() if not parent else None
    except OSError:
        return None
    return names


def _visible_glob_targets(
    patterns: set[str], cwd: str, limit: int, *, budget: Iterator[int] | None = None
) -> tuple[list[str], bool]:
    """Bound glob expansion to visible matches inside the workspace."""
    scope = Path(os.path.realpath(cwd))
    if budget is None:
        budget = iter(range(_MAX_TRANSFER_NAMES))
    paths: dict[str, None] = {}
    limited = False
    for pattern in sorted(patterns):
        parent, leaf = os.path.split(pattern)
        # Rebase only the workspace prefix. The suffix can contain shell
        # wildcards or a directory link and must still pass the scope checks.
        if Path(parent).is_relative_to(cwd):
            parent = str(scope / Path(parent).relative_to(cwd))
        if not Path(parent).is_relative_to(scope) or os.path.realpath(parent) != parent:
            limited = True
            continue
        root, names = _glob_sources(parent, leaf, budget, visible_in=scope)
        if names is None:
            return list(paths), True
        for name in sorted(names):
            path = os.path.join(root, name)
            paths[entry_display_path(path) if root != parent else path] = None
            if len(paths) > limit:
                return list(paths)[:limit], True
    return list(paths), limited


def _glob_sources(
    parent: str, leaf: str, budget: Iterator[int], *, visible_in: Path | None = None
) -> tuple[str, set[str] | None]:
    """Expand components under one shared name budget, including globstar directories."""
    root = parent
    patterns = [leaf]
    while glob.has_magic(root) and (visible_in is None or Path(root) != visible_in):
        base, component = os.path.split(root)
        if base == root:
            return root, None
        patterns.append(component)
        root = base
    names = {""}
    if leaf == "**":
        return root, None
    for pattern in reversed(patterns):
        found = names.copy() if pattern == "**" else set()
        for directory in names:
            current = os.path.join(root, directory)
            if visible_in is not None and directory and not Path(os.path.realpath(current)).is_relative_to(visible_in):
                continue
            matches = _inventory(current, budget, pattern)
            if matches is None:
                return root, None
            for name in matches:
                if visible_in is not None and (
                    (name.startswith(".") and not pattern.startswith(".")) or not fnmatch.fnmatchcase(name, pattern)
                ):
                    continue
                found.add(os.path.join(directory, name))
        names = found
    return root, names


def _absent_sources(tracker: MutationTracker, src: str, dst: str, pattern: str) -> frozenset[str]:
    """When the listing is incomplete, check only relevant prior destinations."""
    prefix = os.path.join(landing_key(os.path.realpath(dst)), "")
    depth = prefix.count(os.sep)
    paths = tracker.with_locked_log(lambda log: dict.fromkeys(snap.path for snap in log.snapshots.values()))
    absent = set()
    checked = 0
    for path in paths:
        if not landing_key(path).startswith(prefix):
            continue
        # A different spelling of the same directory must not manufacture
        # parent traversals when checking the original entry.
        relative = path.split(os.sep, depth)[-1]
        if not _matches(relative.split(os.sep, 1)[0], pattern):
            continue
        try:
            os.lstat(os.path.join(src, relative))
        except FileNotFoundError, NotADirectoryError:
            absent.add(landing_key(path))
        except OSError:
            pass
        checked += 1
        if checked >= _MAX_SHELL_CHILD_SNAPSHOT_FILES:
            break
    return frozenset(absent)


def _incoming_matches(
    pending: list[_Transfer], root: str, pattern: str, budget: Iterator[int]
) -> dict[str, set[str] | None] | None:
    """Project earlier landings into a glob evaluated later by the shell."""
    matches: dict[str, set[str] | None] = {}
    base = Path(landing_key(root))
    base_prefix = os.path.join(str(base), "")
    depth = base_prefix.count(os.sep)
    parts = Path(os.path.relpath(pattern, root)).parts
    for transfer in pending:
        if next(budget, None) is None:
            return None
        for landing in transfer.landings():
            prefix = Path(landing_key(landing))
            if not (prefix.is_relative_to(base) or base.is_relative_to(prefix)):
                continue
            if transfer.pattern or "**" in parts:
                return None
            names = transfer.names
            if names is None:
                # The entry itself can be known when its children are not.
                if len(prefix.parts) < len(base.parts) + len(parts):
                    return None
                names = {""}
            for name in names:
                if next(budget, None) is None:
                    return None
                path = os.path.join(landing, name) if name else landing
                if not landing_key(path).startswith(base_prefix):
                    continue
                relative = path.split(os.sep, depth + len(parts))[depth:]
                if len(relative) >= len(parts) and all(
                    _matches(value, part) for value, part in zip(relative, parts, strict=False)
                ):
                    # Carry the subtree through the next operand. A projected
                    # leaf has no descendants, an unreadable inventory might.
                    key = os.path.join(*relative[: len(parts)])
                    if transfer.names is None:
                        matches[key] = None
                    elif (children := matches.setdefault(key, set())) is not None:
                        children.add(relative[len(parts)] if len(relative) > len(parts) else "")
    return matches


def _relocated_children(
    moves: list[_Transfer], covered: set[str], writes: set[str]
) -> dict[str, tuple[str, tuple[int, ...]]]:
    """Back up displaced targets, without changing which moved sources are restorable."""
    from chrys.service.mutations.scanner import DEFAULT_EXCLUDES

    origins: dict[Path, set[Path]] = {}
    paths: dict[str, tuple[str, tuple[int, ...]]] = {}
    budget = iter(range(_MAX_TRANSFER_NAMES))

    def originals(path: Path) -> set[Path]:
        # Each destination can be the relocated entry or a container for it.
        # A more specific spelling cannot rule out another valid layout.
        result = set()
        for parent in (path, *path.parents):
            for source in origins.get(parent, ()):
                if next(budget, None) is None:
                    raise OSError("Relocation inventory exhausted")
                relative = path.relative_to(parent)
                if DEFAULT_EXCLUDES.isdisjoint(relative.parts):
                    result.add(source / relative)
        return result

    def displaced(dst: Path, child: str | None) -> None:
        for destination in originals(dst):
            # A later operand can be the moved directory itself. Preserve
            # only a concrete old file that the incoming entry could replace.
            target = destination / child if child and destination.is_dir() else destination
            if (
                str(target) not in covered
                and (target.is_symlink() or target.is_file())
                and entry_display_path(str(target)) == str(target)
                and (identity := _stamp(str(target))) is not None
            ):
                landing = dst / target.name if destination != target else dst
                paths[str(target)] = str(landing), identity
                if len(paths) > _MAX_SHELL_CHILD_SNAPSHOT_FILES:
                    raise OSError("Displaced entries exceed backup budget")

    inventory: dict[Path, set[str] | None] = {}

    def projected(root: Path, landing: Path) -> Iterator[Path]:
        # Project only previously inventoried entries, never walk future paths.
        parent = next((p for p in (root, *root.parents) if p in inventory), None)
        if parent is None:
            return
        names = inventory[parent]
        if names is None:
            raise OSError("Incomplete removal inventory")
        for name in names:
            if next(budget, None) is None:
                raise OSError("Relocation inventory exhausted")
            child = parent / name
            if child.is_relative_to(root):
                yield landing / child.relative_to(root)

    for item in moves:
        if item.pattern:
            continue
        src, dst = Path(item.source), Path(item.destination)
        displaced(dst, src.name)
        if origins and item.copy and item.names != {""}:
            if item.names is None:
                raise OSError("Incomplete copy inventory")
            for name in item.names:
                for landing in item.landings():
                    displaced(Path(landing) / name, None)
        if item.copy:
            continue
        sources = originals(src)
        if item.identity and item.names != {""}:
            sources.add(src)
            inventory[src] = item.names
        if sources:
            origins.setdefault(dst, set()).update(sources)
            origins.setdefault(dst / src.name, set()).update(sources)
    for path in writes:
        dst = Path(path)
        displaced(dst, None)
        for landing in (dst, *dst.parents):
            for root in origins.get(landing, ()):
                for target in projected(root, landing):
                    if target.is_relative_to(dst) or (glob.has_magic(path) and _matches(str(target), path)):
                        displaced(target, None)
    return paths


def _capture_transfers(
    transfers: list[ShellTransfer], tracker: MutationTracker, budget: Iterator[int]
) -> tuple[list[_Transfer], set[str], bool]:
    """Keep source evidence separate from speculative destination scan hints."""
    pending = []
    expanded: set[str] = set()
    incomplete = False
    # Scan hints are never authoritative about a later intermediate path.
    last_glob = max((i for i, item in enumerate(transfers) if item.pattern), default=-1)
    for index, (source, destination, pattern, move, contents, may_redirect, hint) in enumerate(transfers):
        dst = entry_display_path(destination)
        directory = os.path.realpath(dst) if os.path.isdir(dst) else None
        container_id = _entry_id(directory) if directory else None
        src = os.path.realpath(source) if contents and not pattern else entry_display_path(source)
        sources = [src]
        if may_redirect or (not move and not contents and os.path.islink(src) and os.path.isdir(src)):
            # The old parent can tell us nothing about this source.
            # Reuse the same bounded fallback as an incomplete listing.
            leaf = os.path.basename(source)
            selection = "*" if contents else leaf if pattern else glob.escape(leaf)
            copy_parent = None if move else source if contents else os.path.dirname(source)
            # A single new alias can narrow the possible child names only
            # when it still identifies the inventoried directory afterwards.
            identity = _entry_id(hint) if hint else None
            hinted_names = None
            if hint and identity and (contents or pattern) and not pending and os.path.isdir(hint):
                hinted_names = _inventory(hint, budget, "*") or None
            pending.append(
                _Transfer(
                    src,
                    dst,
                    identity,
                    hinted_names,
                    selection,
                    copy_parent=copy_parent,
                    directory=directory,
                    alias=source if contents else os.path.dirname(source) if pattern else None,
                    container_id=container_id,
                )
            )
            continue
        if pattern:
            parent, leaf = os.path.split(src)
            root, matches = _glob_sources(parent, leaf, budget)
            incoming = _incoming_matches(pending, root, src, budget) if pending else {}
            if matches and len(matches) > _MAX_EXPANDED_ROUTES:
                matches = None
            if matches == set() and incoming == {}:
                # A complete empty selection cannot invalidate older files.
                # A changed alias is checked again when the routes are built.
                pending.append(_Transfer(root, dst, None, set(), leaf, directory=directory, container_id=container_id))
                continue
            if matches is None or incoming is None:
                incomplete = True
                # Only the simple, one-directory form has a reversible
                # name mapping. Never manufacture a source for a wildcard.
                simple = parent == root and incoming is not None and not incoming
                absent = _absent_sources(tracker, parent, dst, leaf) if simple else frozenset()
                copy_parent = parent if not move and simple else None
                pending.append(
                    _Transfer(root, dst, None, None, leaf, absent, copy_parent, directory, container_id=container_id)
                )
                continue
            sources = [os.path.join(root, name) for name in matches]
            if move and not _is_session_artifact(tracker, src):
                # A potential dotglob match alone does not authorize reading
                # hidden contents. Only expand the usual explicit matches.
                backups = [
                    p
                    for p in sources
                    if get_platform().is_windows
                    or leaf.startswith(".")
                    or not any(part.startswith(".") for part in Path(p).relative_to(root).parts)
                ]
                if len(expanded) + len(backups) > _MAX_SHELL_CHILD_SNAPSHOT_FILES:
                    incomplete = True
                else:
                    expanded.update(backups)
            # Future names are routes only. Never back up a hypothetical
            # intermediate or claim its absence as a new file.
            for name in sorted(incoming.keys() - matches):
                intermediate = os.path.join(root, name)
                pending.append(_Transfer(intermediate, dst, None, incoming[name], directory=directory, copy=not move))
        # Match actual copy inputs before resolving links in wildcard
        # parents. Route hints can include hidden or case-only near matches.
        copy_pattern = re.compile(glob.translate(src, recursive=True)) if pattern and not move else None
        for path in sources:
            operand = None if move or (copy_pattern and not copy_pattern.fullmatch(path)) else transfers[index]
            if pattern:
                path = entry_display_path(path)
            identity = _entry_id(path)
            # Retain even an absent operand in command order. A later
            # transfer can reuse its destination without changing its inode.
            names = None
            # In compound operations the directory can survive while only
            # some of its children move. Keep evidence for individual files.
            stamps: dict[str, tuple[int, ...]] | None = {} if pattern or len(transfers) > 1 or not move else None
            if identity is not None:
                if os.path.isdir(path) and not os.path.islink(path):
                    names = _inventory(path, budget, stamps=stamps)
                    incomplete |= names is None
                else:
                    names = {""}
                    if stamps is not None and (stamp := _stamp(path)) is not None:
                        stamps[""] = stamp
            elif not pattern and index < last_glob:
                parent, leaf = os.path.split(path)
                incoming = _incoming_matches(pending, parent, path, budget)
                if incoming:
                    names = incoming.get(leaf)
            pending.append(
                _Transfer(
                    path,
                    dst,
                    identity,
                    names,
                    directory=directory,
                    stamps=stamps,
                    copy=not move,
                    contents=contents,
                    copy_operand=operand,
                    implicit_dotfile=(
                        pattern and os.path.basename(path).startswith(".") and not os.path.basename(src).startswith(".")
                    ),
                    container_id=container_id,
                )
            )
    return pending, {entry_display_path(path) for path in expanded}, incomplete


@dataclass(frozen=True)
class _Route:
    transfer: _Transfer
    names: set[str] | None
    landed: bool
    alternative: str | None


def _move_sources(
    pending: list[_Transfer],
    observed: set[str],
    renames: dict[str, str],
    store: SnapshotStore,
    unchanged: set[str],
    copies: dict[str, str],
    independent: Callable[[str, tuple[int, int]], bool],
) -> Callable[[str], set[str] | None] | None:
    """Trace a landing back through earlier transfers, never through later reuse of a name."""
    # A file moved to a directory can occupy one child, never its siblings.
    # Keep exact matches separate so a batch of N files takes N lookups.
    routes: dict[tuple[str, bool], list[tuple[int, _Route]]] = {}
    remaining = _MAX_SHELL_CHILD_SNAPSHOT_BYTES

    def redundant_copy(original: str, path: str) -> bool:
        nonlocal remaining
        if remaining <= 0:
            return False
        try:
            # cp normally dereferences a file link. Keep the physical
            # source for verification even if the link later changes.
            if os.path.islink(original) and not os.path.islink(path):
                original = os.path.realpath(original)
            size = os.lstat(original).st_size + os.lstat(path).st_size
        except OSError:
            return False
        if size > remaining:
            return False
        if same_directory_entry(original, path):
            return False
        if (src_id := _entry_id(original)) is not None and src_id == _entry_id(path) and not independent(path, src_id):
            return False
        remaining -= size
        source = store.probe(original)
        if source.content_hash is None or source != store.probe(path):
            return False
        if original != path:
            copies[path] = original
        return True

    resolve_destination = cache(os.path.realpath)
    for order, transfer in enumerate(pending):
        names = transfer.names
        if transfer.pattern:
            if names == set() and os.path.realpath(transfer.source) == transfer.source:
                # An empty, unchanged route cannot contribute an original.
                continue
            if transfer.alias and not _same_entry(os.path.realpath(transfer.alias), transfer.identity):
                names = None
            landings = (transfer.directory or transfer.destination,)
        else:
            dst, inner = transfer.landings()
            landings = (dst, inner)
            # A directory that still holds the original source as a child
            # cannot itself be the renamed source. Its siblings are unrelated.
            if (
                not transfer.copy
                and transfer.directory
                and _same_entry(inner, transfer.identity)
                and _same_entry(transfer.directory, transfer.container_id)
            ):
                landings = (inner,)
        # A directory alias may have appeared or changed during execution.
        actual = resolve_destination(transfer.destination)
        if actual not in (transfer.directory, transfer.destination) and os.path.isdir(actual):
            landings = (*landings, actual)
            if not transfer.pattern:
                landings = (*landings, os.path.join(actual, os.path.basename(transfer.source)))
        if names is not None:
            names = {landing_key(name) for name in names}
        for landing in landings:
            alternative = next((other for other in landings if other != landing), None)
            route = _Route(transfer, names, _entry_id(landing) is not None, alternative)
            target = landing_key(landing)
            routes.setdefault((target, False), []).append((order, route))
            if names != {""}:
                routes.setdefault((target, True), []).append((order, route))

    git_sources: dict[str, list[str]] = {}
    for dst, src in renames.items():
        git_sources.setdefault(landing_key(dst), []).append(src)
    if not routes and not git_sources:
        return None

    def trace(path: str, *, inspect_files: bool) -> set[str] | None:
        """Each candidate can add an origin, never hide an earlier one."""
        key = landing_key(path)
        sources = set()
        search = [(path, len(pending))]
        for git_source in git_sources.get(key, ()):
            sources.add(fold_case(git_source))
            search.append((git_source, len(pending)))
        # A single destination may be mentioned by several skipped commands.
        # Visit each interval of its history at most once, including when
        # multiple paths converge on the same temporary name.
        covered: dict[str, int] = {}
        remaining_steps = 3 * len(pending) + 1
        alternatives: set[str] = set()
        identified: dict[str, tuple[int, ...]] = {}
        while search:
            current, before = search.pop()
            normalized = landing_key(current)
            start = covered.get(normalized, 0)
            if start >= before:
                continue
            covered[normalized] = before
            for prefix in (current, *(str(parent) for parent in Path(current).parents)):
                choices = routes.get((landing_key(prefix), prefix != current))
                if not choices:
                    continue
                tail = os.path.relpath(current, prefix) if prefix != current else ""
                name = landing_key(tail)
                index = bisect_left(choices, start, key=lambda item: item[0])
                for i in range(index, len(choices)):
                    order, route = choices[i]
                    if order >= before:
                        break
                    if not remaining_steps:
                        return None
                    remaining_steps -= 1
                    if normalized == key and not route.landed:
                        continue
                    transfer = route.transfer
                    if transfer.pattern:
                        # A later move may have emptied the container. Test
                        # the intermediate name, even if it no longer exists.
                        if not inspect_files:
                            return None
                        if not _same_entry(prefix, transfer.container_id):
                            # A newly visible directory could itself be the
                            # moved tree. Require proof the entry landed inside.
                            child = os.path.join(prefix, os.path.basename(transfer.source))
                            if transfer.alias or not _same_entry(child, transfer.identity):
                                return None
                        child_name = tail.split(os.sep, 1)[0]
                        if route.names and landing_key(child_name) not in route.names:
                            continue
                        if normalized in transfer.absent or not _matches(child_name, transfer.pattern):
                            continue
                        if transfer.copy_parent and redundant_copy(os.path.join(transfer.copy_parent, tail), path):
                            continue
                        return None
                    listed = route.names is None or name in route.names
                    if not listed and (not order or not tail):
                        continue
                    original = os.path.join(transfer.source, tail) if tail else transfer.source
                    stamp = transfer.stamps.get(fold_case(tail)) if transfer.stamps else None
                    if inspect_files and transfer.copy:
                        if not transfer.implicit_dotfile and redundant_copy(original, path):
                            continue
                        # An unchanged operand rules out its own loss but
                        # cannot identify what was written at this path.
                        if stamp and _stamp(original) == stamp:
                            continue
                    if listed and transfer.identity is not None:
                        # An unchanged source rules out a destructive move only
                        # if restoring the landing cannot write through to it.
                        if inspect_files and not transfer.copy and original != path:
                            if stamp and stamp[:2] != _entry_id(path) and _stamp(original) == stamp:
                                redundant_copy(original, path)
                                continue
                            if (
                                original in unchanged
                                and (identity := _entry_id(original))
                                and identity[1]
                                and (
                                    identity != _entry_id(path)
                                    or (independent(path, identity) and not same_directory_entry(original, path))
                                )
                            ):
                                if (
                                    original != path
                                    and path not in copies
                                    and (
                                        (identity == _entry_id(path) and store.probe(original).content_hash is not None)
                                        or redundant_copy(original, path)
                                    )
                                ):
                                    copies[path] = original
                                continue
                        source = fold_case(original)
                        sources.add(source)
                        if stamp and not transfer.copy:
                            identified[source] = stamp
                    if not transfer.copy or order:
                        alternatives.add(original)
                    if order:
                        search.append((original, order))
                    if normalized == key and not transfer.copy and route.alternative:
                        alternatives.add(os.path.join(route.alternative, tail) if tail else route.alternative)
        if inspect_files and identified:
            # A surviving intermediate or the other layout can rule out
            # a speculative move. Never discard an actual identity match.
            actual = _entry_id(path)
            elsewhere = {
                other_stamp[:4]
                for other in alternatives
                if landing_key(other) != key and (other_stamp := _stamp(other)) is not None
            }
            for source, stamp in identified.items():
                if stamp[:2] != actual and stamp[:4] in elsewhere:
                    sources.discard(source)
        return sources

    # I/O and traversal of existing snapshots stay outside the recording
    # lock. A newly arrived path cannot assume a redundant copy.
    # A negative prefix check skips unrelated history. Only trace() can
    # establish a match, including a rename reported independently by Git.
    try:
        prefix = os.path.commonpath([target for target, _ in routes])
    except ValueError:  # Different volumes or Git renames alone.
        prefix = ""

    def relevant(key: str) -> bool:
        return key in git_sources or key.startswith(prefix)

    # Group possible destinations broadly. A backup or a redundant-copy
    # check only applies to the spelling that was actually observed.
    resolved = {path: trace(path, inspect_files=True) for path in observed if relevant(landing_key(path))}

    def sources_for(path: str) -> set[str] | None:
        if not relevant(landing_key(path)):
            return set()
        return resolved[path] if path in resolved else trace(path, inspect_files=False)

    return sources_for


def _track_shell_scan_after(before_info: dict, tracker: MutationTracker) -> tuple[list[_ShellObservation], bool]:
    """Collect targeted file changes after shell command execution."""
    from chrys.service.mutations.scanner import WorkspaceScanner

    target_paths = before_info["targets"]
    cwd = before_info["cwd"]

    scanner = WorkspaceScanner(cwd)

    # Existing directory aliases were pinned to their physical paths
    # before execution. A new link grants no evidence about its children.
    def same_parent(path: str) -> bool:
        return _observation_key(path) == fold_case(path)

    # Do not pass these candidates to the ordinary mutation detector.
    # A redirected parent also leaves this version in need of recovery.
    indirect = before_info.get("indirect", {})
    for path, probe in list(indirect.items()):
        if same_parent(path) and tracker.store.probe(path) == probe:
            del indirect[path]

    roots = [path for path in target_paths if not os.path.islink(path) and same_parent(path)]
    # A previously absent destination may now contain the moved directory.
    # Only enter the original directory, never a same-named replacement.
    probes = before_info["probes"]
    new_roots = {path for path, probe in probes.items() if not probe.existed}
    for move in before_info["moves"]:
        if move.copy or move.pattern or move.names == {""}:
            continue
        outer, inner = move.landings()
        if (
            outer in probes
            and not probes[outer].existed
            and same_parent(inner)
            and _same_entry(inner, move.identity)
            and not os.path.islink(inner)
        ):
            roots.append(inner)
            new_roots.add(inner)
    links: dict[str, int] = {}
    after_scan = scanner.scan_paths(roots, links=links if before_info["moves"] else None)
    changes = WorkspaceScanner.diff(before_info["scan"], after_scan)
    # A skipped overwrite must not turn the survivor into a restorable
    # source just because its spelling appeared in an unused operand.
    survivors = set()
    for path, (landing, stamp) in before_info.get("relocated", {}).items():
        if path not in probes or _entry_id(landing) != stamp[:2]:
            continue
        # Renaming a file changes ctime. Only a verified content change
        # means a later writer actually displaced this version.
        if probes[path].content_hash and tracker.store.probe(landing) == probes[path]:
            survivors.add(path)
    if survivors:
        changes = [(path, op) for path, op in changes if op is not MutationOp.DELETE or path not in survivors]
    truncated = bool(indirect)

    # A copied file may have become a directory containing unrelated
    # entries. Only a confirmed deletion needs the optional backup.
    for path in before_info.get("copy_sources", ()):
        if not same_parent(path) or not os.path.isdir(os.path.dirname(path)):
            continue
        try:
            os.lstat(path)
        except FileNotFoundError:
            changes.append((path, MutationOp.DELETE))
        except OSError:
            truncated = True

    # A stat diff cannot see an in-place rewrite that keeps both size and
    # mtime_ns (coarse-timestamp filesystems reuse the previous tick). Compare
    # the bounded content probes taken before the command and turn those missed
    # rewrites into MODIFY observations. Unreadable endpoints make detection
    # incomplete; policy-skipped endpoints stay unclaimed without a warning.
    unchanged: set[str] = set()
    before_info["unchanged"] = unchanged
    still_absent: set[str] = set()
    late_creations: list[_ShellObservation] = []
    changed_paths = {path for path, _ in changes}
    for path in links.keys() - changed_paths - probes.keys():
        # Only an absent parent establishes that an unprobed child is new.
        parent = os.path.dirname(path)
        if parent in new_roots:
            changes.append((path, MutationOp.CREATE))
        else:
            truncated = True
    for path, before_probe in probes.items():
        if path in changed_paths or path in survivors:
            continue
        if not same_parent(path):
            truncated = True
            continue
        if not before_probe.existed:
            # A command can be only partly understood while this specific
            # target was verifiably absent on both sides of execution.
            try:
                entry = os.lstat(path)
            except FileNotFoundError:
                still_absent.add(path)
            except OSError, ValueError:
                truncated = True
            else:
                if stat.S_ISLNK(entry.st_mode):
                    changes.append((path, MutationOp.CREATE))
                elif stat.S_ISREG(entry.st_mode) and path not in after_scan:
                    # The stat scan already finished without this file. Record
                    # its arrival, but even matching bytes cannot prove ownership.
                    late_creations.append(_ShellObservation(path, MutationOp.CREATE, appeared_after_scan=True))
            continue
        if not before_probe.content_hash:
            continue
        after_probe = tracker.store.probe(path)
        if after_probe.skip_reason is SnapshotSkipReason.UNREADABLE:
            truncated = True
            if os.path.isdir(path) and not os.path.islink(path):
                # The former entry disappeared even if a new directory
                # prevents restoring it. Keep it in the dependency graph.
                changes.append((path, MutationOp.DELETE))
        elif not after_probe.existed:
            changes.append((path, MutationOp.DELETE))
        elif (
            after_probe.content_hash == before_probe.content_hash and after_probe.is_symlink == before_probe.is_symlink
        ):
            unchanged.add(path)
        elif after_probe.content_hash:
            changes.append((path, MutationOp.MODIFY))

    before_info["still_absent"] = still_absent
    observations = [_ShellObservation(path, operation) for path, operation in changes]
    observations.extend(late_creations)
    return observations, truncated


def _git_calibration_scope_paths(cwd: str, workspace_cwd: str | None) -> list[str]:
    """Scope git calibration to the primary workspace and the command cwd."""
    scope_paths: list[str] = []
    seen: set[str] = set()
    for path in (workspace_cwd, cwd):
        if not path:
            continue
        normalized = os.path.realpath(path)
        if normalized in seen:
            continue
        seen.add(normalized)
        scope_paths.append(normalized)
    return scope_paths


async def _track_git_capture_before(
    tracker: MutationTracker,
    args: dict,
    ctx: MutationContext,
) -> GitDiffCalibrator | None:
    """Capture git state before a shell command for implicit change detection."""
    from chrys.service.mutations.git_calibrator import GitDiffCalibrator

    workspace_cwd, capture = ctx.workspace_cwd, ctx.shell_capture
    raw_cwd = args.get("workdir") or args.get("cwd") or workspace_cwd
    cwd = resolve_workspace_path(raw_cwd, base_cwd=workspace_cwd) if raw_cwd else resolve_workspace_path(".")

    def _capture() -> GitDiffCalibrator | None:
        repo_root = GitDiffCalibrator.find_repo_root(os.path.realpath(cwd))
        if repo_root is None:
            return None
        cal = GitDiffCalibrator(
            repo_root,
            scope_paths=_git_calibration_scope_paths(cwd, workspace_cwd),
            max_snapshot_file_bytes=tracker.store.policy.max_file_bytes,
            backup_dir=str(tracker.store.mutations_dir),
        )
        dirty_files = cal.capture_before()
        if capture is not None and dirty_files:
            # Git-only paths have no explicit shell probe. An editor may
            # have replaced the last observed bytes since the preceding call.
            tracker.pre_snapshot(dirty_files, capture=capture, refresh_cached=True)
        return cal

    try:
        return await asyncio.get_running_loop().run_in_executor(None, ctx.observe(_capture))
    except Exception:
        logger.debug("Git calibration capture_before failed", exc_info=True)
        tracker.note_shell_detection_truncated(capture)
        return None


async def _track_git_calibrate_after(
    ctx: MutationContext,
    calibrator: GitDiffCalibrator,
    same_call_paths: set[str],
) -> list[_ShellObservation]:
    """Collect Git candidates not emitted by this call's targeted detector."""

    def _calibrate() -> list[_ShellObservation]:
        return [
            _ShellObservation(
                change.path,
                change.operation,
                change.before_data,
                calibrated=True,
                before_skip=change.before_skip,
                before_size=change.before_size,
                before_symlink=change.before_symlink,
                before_symlink_dir=change.before_symlink_dir,
                shared_id=change.shared_id,
                shared_nlink=change.shared_nlink,
            )
            for change in calibrator.detect_implicit_changes(same_call_paths)
        ]

    try:
        return await asyncio.get_running_loop().run_in_executor(None, ctx.observe(_calibrate))
    except Exception:
        logger.debug("Git calibration detect_implicit failed", exc_info=True)
        calibrator.mark_detection_truncated()
        return []


def _observation_key(path: str) -> str:
    """Merge key that resolves the directory route but not the entry itself.

    Resolving the directory keeps aliased routes to one file merged
    (``/tmp`` vs ``/private/tmp``, symlinked parents), while the lexical
    final component keeps a symlink and its destination as the distinct
    endpoints they are — ``canonical_key`` would collapse a retargeted
    link onto the file it points at and silently drop one observation.
    """
    try:
        return fold_case(entry_display_path(path))
    except OSError:
        return fold_case(os.path.normpath(os.path.abspath(path)))


def _merge_shell_observations(observations: list[_ShellObservation]) -> dict[str, _ShellObservation]:
    merged: dict[str, _ShellObservation] = {}
    for observation in observations:
        key = _observation_key(observation.path)
        if key not in merged or (not observation.calibrated and merged[key].calibrated):
            merged[key] = observation
    return merged


def _record_shell_observations(
    tracker: MutationTracker,
    observations: list[_ShellObservation],
    call_id: str,
    tool_operation_id: str | None = None,
    *,
    backups: dict[str, ShellBackup] | None = None,
) -> list[FileMutation]:
    """Record each endpoint with the corresponding prepared backup when given."""
    from chrys.service.mutations.types import MutationSource

    if backups is None:
        observations = list(_merge_shell_observations(observations).values())
    mutations: list[FileMutation] = []
    for observation in observations:
        backup = backups[observation.path] if backups is not None else None
        if observation.calibrated:
            mutation = tracker.record_calibrated(
                observation.path,
                observation.operation,
                observation.before_data,
                call_id,
                tool_operation_id=tool_operation_id,
                before_skip=observation.before_skip,
                before_size=observation.before_size,
                before_symlink=observation.before_symlink,
                before_symlink_dir=observation.before_symlink_dir,
                shared_id=observation.shared_id,
                shared_nlink=observation.shared_nlink,
                shell_backup=backup,
            )
        else:
            mutation = tracker.record(
                observation.path,
                observation.operation,
                MutationSource.SHELL,
                call_id,
                tool_operation_id=tool_operation_id,
                shell_backup=backup,
            )
        if mutation is not None:
            mutations.append(mutation)
    return mutations


def _read_file_snapshot_with_status(tracker: MutationTracker, mutation: FileMutation) -> tuple[str, str, bool, bool]:
    """Read before/after blob content and report per-side missing status.

    Returns ``(before_text, after_text, before_missing, after_missing)``.
    Each side is decoded independently so multi-edit merging can preserve
    readable start/end endpoints even when an intermediate blob is missing.
    Called in an executor thread.
    """
    from chrys.foundation.text.encoding import decode_bytes

    store = tracker.store
    before_bytes = store.read_blob(mutation.before_hash) if mutation.before_hash else None
    after_bytes = store.read_blob(mutation.after_hash) if mutation.after_hash else None
    before_missing = mutation.before_hash is not None and before_bytes is None
    after_missing = mutation.after_hash is not None and after_bytes is None
    before_text = decode_bytes(before_bytes) if before_bytes else ""
    after_text = decode_bytes(after_bytes) if after_bytes else ""
    return (before_text, after_text, before_missing, after_missing)


def _content_changed(
    before_hash: str | None,
    after_hash: str | None,
    before_skip: SnapshotSkipReason | None,
    after_skip: SnapshotSkipReason | None,
) -> bool:
    """Whether a mutation changed file content, given possibly-withheld backups.

    Hash inequality proves change; a policy skip on either side means
    change cannot be ruled out (the content was never backed up, so both
    hashes read ``None``) — report changed rather than silently dropping
    a real edit as a no-op.
    """
    if before_skip is not None or after_skip is not None:
        return True
    return before_hash != after_hash


def _read_shell_snapshots(
    tracker: MutationTracker, mutations: list[FileMutation]
) -> dict[str, FileMutationTextSnapshot]:
    """Read before/after blob content for shell-detected mutations.

    Returns decoded snapshot payloads keyed by path.  Collapses
    multi-mutations per path, preserving the first ``before_text``,
    first ``before_hash``, and first operation.  Called in an executor
    thread.

    Mutations known ``FOREIGN`` at this point are not surfaced as live
    rows (they are a peer session's work), but a surviving local row on
    a foreign-touched path is marked ``contested`` — mixed paths keep
    the badge.  ``provenance`` collapses sticky-assumed and
    ``contested`` sticky-True across multi-mutations.
    """
    foreign_touched: set[str] = set()
    for m in mutations:
        if m.provenance is MutationProvenance.FOREIGN:
            foreign_touched.add(m.path)
            if m.old_path:
                foreign_touched.add(m.old_path)

    result: dict[str, FileMutationTextSnapshot] = {}
    for m in mutations:
        if m.provenance is MutationProvenance.FOREIGN:
            continue
        provenance = m.provenance.value if m.provenance else ""
        contested = m.contested or m.path in foreign_touched
        before_text, after_text, before_missing, after_missing = _read_file_snapshot_with_status(tracker, m)
        # Preserve the first before_text per path (collapse multi-mutations)
        if m.path in result:
            original = result[m.path]
            source = (
                MutationSource.IMPLICIT.value
                if original.source == MutationSource.IMPLICIT.value or m.source is MutationSource.IMPLICIT
                else original.source or m.source.value
            )
            if MutationProvenance.ASSUMED.value in (original.provenance, provenance):
                provenance = MutationProvenance.ASSUMED.value
            result[m.path] = FileMutationTextSnapshot(
                before_text=original.before_text,
                after_text=after_text,
                operation=original.operation,
                bytes_changed=_content_changed(original.before_hash, m.after_hash, original.before_skip, m.after_skip),
                source=source,
                before_hash=original.before_hash,
                after_hash=m.after_hash,
                before_skip=original.before_skip,
                after_skip=m.after_skip,
                before_missing=original.before_missing,
                after_missing=after_missing,
                provenance=provenance,
                contested=original.contested or contested,
                last_changed_at=max(original.last_changed_at, m.changed_at or 0.0),
            )
        else:
            result[m.path] = FileMutationTextSnapshot(
                before_text=before_text,
                after_text=after_text,
                operation=m.operation.value,
                bytes_changed=_content_changed(m.before_hash, m.after_hash, m.before_skip, m.after_skip),
                source=m.source.value,
                before_hash=m.before_hash,
                after_hash=m.after_hash,
                before_skip=m.before_skip,
                after_skip=m.after_skip,
                before_missing=before_missing,
                after_missing=after_missing,
                provenance=provenance,
                contested=contested,
                last_changed_at=m.changed_at or 0.0,
            )
    return result


# ---------------------------------------------------------------------------
# High-level pipeline (shared by ToolEventMiddleware / SubAgentEventMiddleware)
# ---------------------------------------------------------------------------


async def _acquire_for_prepare[T](acquire: Callable[[], T | None], release: Callable[[T], None]) -> T | None:
    """Transfer a resource from the executor to preparation, or release it on cancellation.

    Cancelling the await leaves a running worker alone. Whichever side sees
    both the resource and the cancellation owns cleanup, outside the lock.
    """
    lock = threading.Lock()
    abandoned = False
    result: T | None = None

    def worker() -> T | None:
        nonlocal result
        value = acquire()
        with lock:
            if not abandoned:
                result = value
                return value
        if value is not None:
            release(value)
        return None

    try:
        return await asyncio.get_running_loop().run_in_executor(None, worker)
    except BaseException:
        with lock:
            abandoned = True
            orphan = result
        if orphan is not None:
            try:
                release(orphan)
            except Exception:
                logger.debug("Could not release abandoned mutation tracking resource", exc_info=True)
        raise


async def _wait_for_file_snapshot(worker: asyncio.Future[None]) -> None:
    """Keep the file lock until the worker stops mutating the current turn."""
    try:
        await asyncio.shield(worker)
    except asyncio.CancelledError:
        # A late snapshot error must not turn an interrupt into a tool failure.
        with contextlib.suppress(Exception, asyncio.CancelledError):
            await finish_close(worker)
        raise


def mutation_lock(
    tracker: MutationTracker | None,
    tool_name: str,
    tool_kind: str,
    args: Mapping[str, object],
    *,
    workspace_cwd: str,
    serialize_implicit_windows: bool,
) -> asyncio.Lock | None:
    """Serialize each file's before/after pair and optionally all implicit observations."""
    if tracker is None:
        return None
    if serialize_implicit_windows and uses_implicit_window(tool_name, tool_kind):
        return tracker.get_implicit_window_lock()
    if is_file_write_tool(tool_name, tool_kind):
        path = args.get("path")
        if isinstance(path, str) and path:
            return tracker.get_file_lock(resolve_workspace_path(path, base_cwd=workspace_cwd or None))
    return None


async def prepare_mutation_tracking(
    tracker: MutationTracker | None,
    tool_name: str,
    args: dict,
    call_id: str,
    is_shell: bool,
    workspace_cwd: str | None = None,
    coordinator: MutationCoordinator | None = None,
    tool_operation_id: str | None = None,
    session_id: str | None = None,
    defer_shell_scan: bool = False,
    *,
    tool_kind: str = "",
    capture_at_publication: bool = False,
) -> MutationContext:
    """Capture pre-execution mutation state.

    Call this before publishing the start event and executing the tool.
    """
    ctx = MutationContext(
        workspace_cwd=workspace_cwd, tool_operation_id=tool_operation_id, observe=guard.WorkspaceObserver(session_id)
    )
    if tracker is None:
        return ctx

    ctx.opaque_writer = is_implicit_write_tool(tool_name, tool_kind)
    ctx.implicit_detection = is_shell or ctx.opaque_writer
    if ctx.implicit_detection:
        ctx.shell_capture = tracker.begin_shell_capture()
    loop = asyncio.get_running_loop()

    # Advertise the observation window FIRST — before git capture, shell
    # pre-scan, or any snapshot — so the published window is a superset
    # of the observation.  A peer write in a pre-scan gap would be
    # attributed by the diff yet never overlap our interval otherwise.
    window_scope: list[str] = []

    async def advertise(arguments: dict) -> None:
        nonlocal window_scope
        if coordinator is None:
            return
        raw_cwd = arguments.get("workdir") or arguments.get("cwd") or workspace_cwd
        cwd = resolve_workspace_path(raw_cwd, base_cwd=workspace_cwd) if raw_cwd else resolve_workspace_path(".")
        scope = _git_calibration_scope_paths(cwd, workspace_cwd)
        if scope == window_scope:
            return
        previous = ctx.window_id
        ctx.window_opened_at = time.time()
        ctx.window_id = await _acquire_for_prepare(
            partial(coordinator.open_window, scope, fallback_root=workspace_cwd), coordinator.close_window
        )
        window_scope = scope
        if previous is not None:
            await loop.run_in_executor(None, coordinator.close_window, previous)

    if ctx.implicit_detection:
        await advertise(args)

    # Everything below the window open runs guarded: a cancellation
    # landing on any of these awaits would propagate before the caller
    # ever owns the MutationContext, so no middleware abort could reach
    # the just-opened window (or the armed trace wrapper) — clean up
    # here and re-raise.
    try:
        # Layer 3: allocate the fsatrace write-trace and hand the wrapper
        # argv to the shell tool via contextvar (tool schema and args stay
        # untouched).  ShellTools has no session-dir access — this is the
        # handoff point.  The first call pays a one-shot binary probe.
        if is_shell:
            allocation = await _acquire_for_prepare(
                partial(allocate_trace_file, tracker.store.mutations_dir),
                lambda reserved: discard_trace_file(reserved[1]),
            )
            if allocation is not None:
                wrapper_prefix, trace_file = allocation
                ctx.trace_file = trace_file
                ctx.trace_token = shell_trace_argv.set(tuple(wrapper_prefix))

        # The built-in writers take both snapshots inside the path lock.
        # An earlier snapshot could claim a peer's edit during approval or
        # executor queuing, even if this call never reaches publication.
        # Sandboxed tools also need the grant held only at publication.
        writes_file = is_file_write_tool(tool_name, tool_kind)
        sandboxed = writes_file and guard.current().active
        ctx.capture_at_publication = writes_file and (capture_at_publication or sandboxed)
        if writes_file and not sandboxed:

            def capture_before() -> None:
                # Hand the row to abort before the wait re-raises cancellation.
                row = _track_file_mutation_before(
                    tracker,
                    tool_name,
                    args,
                    call_id,
                    workspace_cwd,
                    tool_operation_id,
                    replay_only=ctx.capture_at_publication,
                )
                if ctx.capture_at_publication:
                    ctx.unpublished_file = row
                else:
                    ctx.file_mutation = row

            await _wait_for_file_snapshot(loop.run_in_executor(None, ctx.observe(capture_before)))
            if ctx.file_mutation is not None:
                # Tight write-interval lower bound: record() runs pre-write.
                ctx.file_mutation.t_start = ctx.file_mutation.timestamp

        # The outer middleware owns the window and trace wrapper. Take the
        # actual before image after approval, immediately before the synchronous
        # argument and execution-validity checks.
        if ctx.implicit_detection:

            async def scan(approved: dict) -> None:
                # An approval may redirect execution to a different repository.
                if defer_shell_scan:
                    await advertise(approved)
                ctx.git_calibrator = await _track_git_capture_before(tracker, approved, ctx)
                if is_shell:
                    ctx.shell_scan_before = await loop.run_in_executor(
                        None,
                        ctx.observe(_track_shell_scan_before),
                        tracker,
                        approved,
                        workspace_cwd,
                        ctx.shell_capture,
                        tool_name,
                    )

            if defer_shell_scan and ctx.shell_capture is not None:
                ctx.shell_capture.prepare = scan
            else:
                await scan(args)
    except BaseException:
        abort_mutation_tracking(ctx, coordinator, tracker=tracker, may_have_run=False)
        raise

    return ctx


async def finalize_mutation_tracking(
    tracker: MutationTracker | None,
    ctx: MutationContext,
    call_id: str,
    coordinator: MutationCoordinator | None = None,
    tool_errored: bool = False,
    *,
    allow_literal_proof: bool = True,
) -> MutationResult:
    """Run post-execution mutation detection and read snapshots.

    Call this after tool execution completes (in the ``finally`` block).
    Skipped when the tool was rejected by approval.

    ``tool_errored`` marks a tool whose call raised/failed: the mutation
    record still exists (record-in-prepare + finalize-in-``finally``
    leaves one even for failed calls), but chrys may not have authored
    the observed delta — such write/edit mutations publish no claim.
    """
    result = MutationResult()
    if tracker is None:
        return result

    loop = asyncio.get_running_loop()

    _finish_unpublished_file(ctx, tracker)
    # Capture after-content for file mutations (for DiffView replay)
    if ctx.file_mutation is not None:
        if not ctx.file_mutation.settled:
            # Atomic publication stamps t_end before snapshotting. If a tool
            # failed earlier, any intervening disk change belongs to another
            # writer. Do not adopt it as a rollback endpoint.
            if tool_errored and ctx.file_mutation.t_end is None:
                tracker.settle_failed_publication(ctx.file_mutation)
                ctx.file_mutation.t_end = time.time()
            else:

                def capture_after(mutation: FileMutation) -> None:
                    tracker.record_after(mutation, settled=True)
                    mutation.t_end = time.time()

                await _wait_for_file_snapshot(loop.run_in_executor(None, ctx.observe(capture_after), ctx.file_mutation))
        result.file_changed_at = ctx.file_mutation.changed_at
        before_text, after_text, before_missing, after_missing = await loop.run_in_executor(
            None, ctx.observe(_read_file_snapshot_with_status), tracker, ctx.file_mutation
        )
        result.file_snapshot = (before_text, after_text)
        result.file_before_missing = before_missing
        result.file_after_missing = after_missing
        result.file_operation = ctx.file_mutation.operation.value
        result.file_bytes_changed = _content_changed(
            ctx.file_mutation.before_hash,
            ctx.file_mutation.after_hash,
            ctx.file_mutation.before_skip,
            ctx.file_mutation.after_skip,
        )
        result.file_hashes = FileHashDiff(
            before=ctx.file_mutation.before_hash,
            after=ctx.file_mutation.after_hash,
            before_skip=ctx.file_mutation.before_skip,
            after_skip=ctx.file_mutation.after_skip,
        )

    if ctx.implicit_detection:
        shell_mutations = await _finish_shell_capture(
            tracker, ctx, call_id, coordinator, tool_errored, allow_literal_proof=allow_literal_proof
        )
        if shell_mutations:
            result.shell_snapshots = await loop.run_in_executor(
                None, ctx.observe(_read_shell_snapshots), tracker, shell_mutations
            )
    elif coordinator is not None:
        await loop.run_in_executor(
            None, ctx.observe(_coordinate_after_detection), tracker, ctx, coordinator, tool_errored, []
        )

    return result


async def _finish_shell_capture(
    tracker: MutationTracker,
    ctx: MutationContext,
    call_id: str,
    coordinator: MutationCoordinator | None,
    tool_errored: bool,
    *,
    allow_literal_proof: bool = True,
) -> list[FileMutation]:
    _release_trace_wrapper(ctx)
    if ctx.shell_capture is not None:
        ctx.shell_capture.accept()
    # The tool has returned. Cancellation can abandon its presentation,
    # but the turn stays owned until both detectors and the shared ledger
    # have settled. An older row may otherwise remove the only surviving
    # copy of content that moved before the tool returned.
    return await finish_close(
        asyncio.create_task(
            _record_completed_shell(
                tracker, ctx, call_id, coordinator, tool_errored, allow_literal_proof=allow_literal_proof
            )
        )
    )


async def settle_cancelled_tool(
    tracker: MutationTracker | None,
    ctx: MutationContext,
    call_id: str,
    coordinator: MutationCoordinator | None,
    *,
    completed: bool,
    may_have_run: bool,
) -> None:
    """Drain completed, accepted Shell captures before synchronous cleanup.

    Shell settlement resists repeated cancellation. File-tool endpoints and
    calls that did not complete are handled by the final abort instead.
    """
    try:
        capture = ctx.shell_capture
        if completed and tracker is not None and capture is not None and capture.accepted:
            await _finish_shell_capture(tracker, ctx, call_id, coordinator, False, allow_literal_proof=False)
    except Exception:
        logger.debug("Failed to record effects of a completed tool during cancellation", exc_info=True)
    finally:
        abort_mutation_tracking(ctx, coordinator, tracker=tracker, may_have_run=may_have_run)


async def _record_completed_shell(
    tracker: MutationTracker,
    ctx: MutationContext,
    call_id: str,
    coordinator: MutationCoordinator | None,
    tool_errored: bool,
    *,
    allow_literal_proof: bool = True,
) -> list[FileMutation]:
    loop = asyncio.get_running_loop()
    # Collect per-command observations before recording. Targeted scan rows
    # own the worktree endpoint; Git fills only paths that scan did not see.
    observations: list[_ShellObservation] = []
    truncated = False
    if ctx.shell_scan_before is not None:
        try:
            observations, truncated = await loop.run_in_executor(
                None, ctx.observe(_track_shell_scan_after), ctx.shell_scan_before, tracker
            )
        except OSError:
            logger.debug("Shell after-scan failed", exc_info=True)
            truncated = True

    if ctx.git_calibrator is not None:
        same_call_paths = {observation.path for observation in observations}
        if ctx.file_mutation is not None:
            same_call_paths.add(ctx.file_mutation.path)
        observations.extend(await _track_git_calibrate_after(ctx, ctx.git_calibrator, same_call_paths))
        truncated |= ctx.git_calibrator.detection_truncated

    mutations, proven = await loop.run_in_executor(
        None,
        ctx.observe(_settle_shell_observations),
        tracker,
        ctx,
        observations,
        call_id,
        truncated,
        tool_errored,
        allow_literal_proof,
    )
    if coordinator is not None:
        await loop.run_in_executor(
            None, ctx.observe(_coordinate_after_detection), tracker, ctx, coordinator, tool_errored, proven
        )
    return mutations


def _bind_output_versions(
    tracker: MutationTracker,
    before: dict,
    mutations: list[FileMutation],
    copies: dict[str, str],
    reads: dict[str, dict[str, str]],
    proven_outputs: set[str],
    proven_inplace_edits: set[str],
    opaque: bool,
    *,
    completed: bool,
) -> None:
    """Flatten only verified temporary inputs, without relying on ledger row order."""
    lineage: dict[str, FileMutation] = {} if opaque else before["lineage"]

    @cache
    def live(path: str) -> FileMutation | None:
        row = lineage.get(path)
        return row if row and tracker.store.same_revision(path, row.output_revision) else None

    expanded: dict[int, dict[str, str]] = {}
    merged: dict[tuple[int, int], dict[str, str]] = {}
    observed_inputs: dict[str, ShellEndpoint] = before["observed_inputs"]
    moves = {move.source: move for move in before["moves"]}
    copied = {target: move.source for move in before["moves"] if move.copy for target in move.landings()}
    for row in mutations:
        if not row.after_hash:
            continue
        path = row.path
        source = copies.get(path)
        if source:
            observed_inputs[source] = ShellEndpoint(row.after_hash, row.after_symlink)
        prior = live(source) if source else None
        if source and not prior and source in copied and copied.get(path) == source:
            prior = live(copied[source])
        if len(row.move_sources) == 1:
            move = moves.get(row.move_sources[0])
            if move:
                candidate = lineage.get(move.source)
                # Copy-then-delete has no live inode to match. Its prior
                # dependencies still constrain removal of the landing.
                if candidate and (
                    candidate.copy_source
                    or candidate.read_inputs
                    or _same_entry(path, move.identity)
                    or (move.copy and not os.path.lexists(move.source) and len(moves) == 1)
                ):
                    prior = candidate
            else:
                # A directory rename preserves its children. Carry a child's
                # verified inputs only through the same physical parent.
                child = row.move_sources[0]
                parent = moves.get(os.path.dirname(child))
                candidate = lineage.get(child)
                if (
                    parent
                    and not parent.copy
                    and candidate
                    and os.path.basename(child) == os.path.basename(path)
                    and _same_entry(os.path.dirname(path), parent.identity)
                    and tracker.store.same_revision(path, candidate.output_revision)
                ):
                    prior = candidate
        if not source and not before["moves"] and path in before["metadata"] and path not in reads:
            prior = lineage.get(path)
        if prior and prior.after_hash == row.after_hash:
            row.copy_source = prior.copy_source
            row.read_inputs = prior.read_inputs
        elif source:
            row.copy_source = source
        elif path in reads:
            inputs = reads[path]
            if id(inputs) not in expanded:
                observed_inputs.update((name, ShellEndpoint(digest, False)) for name, digest in inputs.items())
                versions = {}
                for name, digest in inputs.items():
                    original = live(name)
                    if not original or original.after_hash != digest:
                        versions[name] = digest
                    elif original.copy_source:
                        versions[original.copy_source] = digest
                    elif original.read_inputs:
                        versions.update(original.read_inputs)
                expanded[id(inputs)] = versions
            row.read_inputs = expanded[id(inputs)]
        elif path in lineage and path in proven_inplace_edits and not before["moves"]:
            # An in-place append/sed has no new file inputs, but it still
            # carries the bytes present immediately before the edit.
            row.read_inputs = {}
        elif opaque or path not in proven_outputs:
            continue
        # A later transfer must inherit the complete accumulated inputs,
        # including the bytes retained by an append or in-place edit.
        previous = lineage.get(path)
        if (
            previous
            and path not in proven_outputs
            and not row.move_sources
            and not source
            and row.read_inputs is not None
        ):
            retained = previous.read_inputs or {}
            if previous.copy_source and previous.after_hash:
                retained = {previous.copy_source: previous.after_hash}
            if retained:
                key = (id(reads.get(path)), id(previous.read_inputs or previous))
                if key not in merged:
                    merged[key] = row.read_inputs | retained
                row.read_inputs = merged[key]
        if row.read_inputs and len(row.read_inputs) > _MAX_EXPANDED_ROUTES:
            row.read_inputs = {"": ""}
            tracker.mark_detection_truncated()
        # Keep source dependencies even for an unfinished copy. Its output
        # cannot certify the input of a later command while writes may continue.
        if completed and not opaque:
            row.output_revision = tracker.store.revision(path)
    if observed_inputs:
        tracker.protect_changed_inputs(observed_inputs)


def _settle_shell_observations(
    tracker: MutationTracker,
    ctx: MutationContext,
    observations: list[_ShellObservation],
    call_id: str,
    truncated: bool,
    tool_errored: bool,
    allow_literal_proof: bool = True,
) -> tuple[list[FileMutation], list[FileMutation]]:
    capture = ctx.shell_capture
    # Both producers use physical parents pinned before execution. Reject
    # redirected rows before merging them with a genuine edit to the target.
    stable = [row for row in observations if _observation_key(row.path) == fold_case(row.path)]
    redirected = len(stable) != len(observations)
    truncated |= redirected
    observed = _merge_shell_observations([row for row in stable if not _is_session_artifact(tracker, row.path)])
    observations = list(observed.values())
    transfers = ctx.shell_scan_before["moves"] if ctx.shell_scan_before else []
    # Inventory knows about deeper files even when the bounded shallow
    # scan did not capture them. A moved directory must not appear complete.
    if any(
        not transfer.copy
        and transfer.identity
        and transfer.names
        and not _same_entry(transfer.source, transfer.identity)
        and any(
            os.sep in name and _observation_key(os.path.join(transfer.source, name)) not in observed
            for name in transfer.names
        )
        for transfer in transfers
    ):
        truncated = True
    candidates: set[str] = set()
    if transfers:
        candidates = tracker.with_locked_log(lambda log: {snap.path for snap in log.snapshots.values()})
        candidates.update(row.path for row in observations)
    renames = ctx.git_calibrator.renames if ctx.git_calibrator is not None else {}
    unchanged = ctx.shell_scan_before.get("unchanged", set()) if ctx.shell_scan_before else set()

    def independent(path: str, identity: tuple[int, int]) -> bool:
        if capture is None:
            return False
        # The first snapshot in the period governs a later command too.
        snap = capture.before.get(path)
        if not isinstance(snap, FileSnapshot):
            index = capture.period.period_index
            snap = tracker.with_locked_log(lambda log: log.snapshots.get(log.snapshot_key(path, index)))
        return snap is not None and (not snap.existed or snap.independent_of(identity))

    protected: set[str] = set()
    copies: dict[str, str] = {}
    sources_for = _move_sources(transfers, candidates, renames, tracker.store, unchanged, copies, independent)
    dropped_paths = set(ctx.shell_scan_before.get("indirect", ())) if ctx.shell_scan_before else set()
    if redirected:
        implicit = {row.path for row in observations if row.calibrated and row.operation is not MutationOp.DELETE}
        protected.update(landing_key(path) for path in implicit)
        dropped_paths.update(implicit)
        observations = [row for row in observations if row.path not in implicit]
    truncated |= bool(protected)
    if sources_for is not None:
        # Without a source row there is no undo for the move. Do
        # not claim the landing as a creation or hide later edits.
        kept: list[_ShellObservation] = []
        for row in observations:
            if (sources := sources_for(row.path)) is not None and sources <= observed.keys():
                kept.append(row)
            else:
                dropped_paths.add(row.path)
        observations = kept
        truncated |= len(observed) != len(observations)
    backups: dict[str, ShellBackup] | None = None
    try:
        if capture is not None:
            backups = {}
            for observation in observations:
                backup = tracker.stage_shell_backup(
                    capture,
                    observation.path,
                    observation.operation,
                    calibrated=observation.calibrated,
                    before_data=observation.before_data,
                )
                if backup is None:
                    tracker.note_shell_detection_truncated(capture)
                    return [], []
                backups[observation.path] = backup
        from chrys.service.mutations.prover import expected_edit, expected_filter, resolve_physical_target

        reads: dict[str, dict[str, str]] = {}
        verified_proven_outputs: set[str] = set()
        verified_proven_inplace_edits: set[str] = set()
        verified_proven_filters: dict[str, dict[str, str]] = {}
        empty_outputs: set[str] = set()
        if allow_literal_proof and not tool_errored and not ctx.opaque_writer and ctx.shell_scan_before is not None:
            before = ctx.shell_scan_before
            # A renamed cwd invalidates its own candidates, not independent
            # literal outputs or other possible locations after a skipped cd.
            stable_dirs = {
                directory
                for directory, identity in before.get("empty_cwd_ids", {}).items()
                if _same_entry(directory, identity)
            }
            stable_outputs = {
                path
                for path, output in before.get("empty_outputs", {}).items()
                if output.cwds <= stable_dirs
                and entry_display_path(path) == path
                and not any(_observation_key(other) in observed for other in output.candidates if other != path)
                and _observation_key(path) in observed
            }
            empty_outputs = {
                path for path in stable_outputs if before["empty_outputs"][path].enclosing <= stable_outputs
            }
            proof = before.get("proof")
            proof_cwd_ids: dict[str, tuple[int, int] | None] = before.get("proof_cwd_ids", {})
            cwds_valid = all(
                expected_id is not None and _same_entry(directory, expected_id)
                for directory, expected_id in proof_cwd_ids.items()
            )
            if proof is not None and cwds_valid:

                def _raws_match(path: str, raws: set[tuple[str, str]]) -> bool:
                    return (
                        bool(raws)
                        and not os.path.islink(path)
                        and all(
                            resolve_physical_target(raw_cwd, raw_op) == path
                            and not os.path.islink(resolve_physical_target(raw_cwd, raw_op))
                            for raw_cwd, raw_op in raws
                        )
                    )

                def matches_output(path: str, *, inplace: bool = False) -> bool:
                    if not backups or path not in backups:
                        return False
                    original = b""
                    if inplace:
                        probe = before["probes"].get(path)
                        if probe is None or probe.is_symlink or probe.skip_reason is not None:
                            return False
                        if probe.existed:
                            if not probe.content_hash:
                                return False
                            blob = tracker.store.read_blob(probe.content_hash)
                            if blob is None or tracker.store.content_hash(blob) != probe.content_hash:
                                return False
                            original = blob
                    data = expected_edit(proof, path, original)
                    return data is not None and tracker.store.content_hash(data) == backups[path].after.content_hash

                # The detector may retain the first spelling while the
                # final write used another. Verify identity before matching
                # the expected bytes against that specific backup.
                def matched_writers[T](writers: dict[str, T]) -> Iterator[tuple[str, str, T]]:
                    keys = {landing_key(writer): writer for writer in writers}
                    for path in backups or ():
                        writer = keys.get(landing_key(path))
                        if writer is not None and (writer == path or same_directory_entry(writer, path)):
                            yield path, writer, writers[writer]

                for path, writer, raws in matched_writers(proof.proven_outputs):
                    if _raws_match(writer, raws) and matches_output(path):
                        verified_proven_outputs.add(path)
                        copies.pop(path, None)
                for path, writer, raws in matched_writers(proof.proven_inplace_edits):
                    if _raws_match(writer, raws) and matches_output(path, inplace=True):
                        verified_proven_inplace_edits.add(path)
                versions = before["input_versions"]
                for path, writer, (raws, filter_inputs) in matched_writers(proof.proven_filters):
                    if not _raws_match(writer, raws):
                        continue
                    if backups is None or backups[path].after.content_hash is None:
                        continue
                    verified = {src: digest for src in filter_inputs if (digest := versions.get(src))}
                    if len(verified) != len(filter_inputs):
                        continue
                    if len(filter_inputs) != 1:
                        continue
                    source = filter_inputs[0]
                    try:
                        if not os.path.isfile(source) or os.path.islink(source):
                            continue
                        with Path(source).open("rb") as stream:
                            data = stream.read(_MAX_SHELL_CHILD_SNAPSHOT_BYTES + 1)
                    except OSError:
                        continue
                    if (
                        len(data) > _MAX_SHELL_CHILD_SNAPSHOT_BYTES
                        or tracker.store.content_hash(data) != verified[source]
                    ):
                        continue
                    output = expected_filter(proof, path, data)
                    if output is None or tracker.store.content_hash(output) != backups[path].after.content_hash:
                        continue
                    verified_proven_filters[path] = verified
                    if len(filter_inputs) == 1 and verified[filter_inputs[0]] == backups[path].after.content_hash:
                        copies[path] = filter_inputs[0]
                    else:
                        reads[path] = verified
        if ctx.shell_scan_before and backups:
            for peer, (writer, identity) in ctx.shell_scan_before.get("siblings", {}).items():
                if (
                    writer in backups
                    and peer in backups
                    and ctx.shell_scan_before["probes"][writer] == ctx.shell_scan_before["probes"][peer]
                    and backups[writer].after.content_hash is not None
                    and backups[writer].after.content_hash == backups[peer].after.content_hash
                    and _same_entry(peer, identity)
                    and _same_entry(writer, identity)
                ):
                    # Preserve the writer's evidence and all input dependencies.
                    if writer in verified_proven_outputs:
                        verified_proven_outputs.add(peer)
                    if writer in verified_proven_inplace_edits:
                        verified_proven_inplace_edits.add(peer)
                    if writer in verified_proven_filters:
                        verified_proven_filters[peer] = verified_proven_filters[writer]
                    if writer in copies:
                        copies[peer] = copies[writer]
                    if writer in reads:
                        reads[peer] = reads[writer]
        trace_paths = {}
        if ctx.trace_file is not None:
            paths = (
                [backup.path for backup in backups.values()]
                if backups is not None
                else [entry_display_path(observation.path) for observation in observations]
            )
            trace_paths = {path: canonical_key(path) for path in paths}
        trace_hits = _trace_write_keys(ctx, set(trace_paths.values()))
        # Git can take seconds. Verify staged versions before taking the ledger
        # lock shared with UI readers, then match each proof to the published row.
        candidates: dict[str, tuple[str, bool]] = {}
        committed: set[str] = set()
        indexed: set[str] = set()
        if backups and ctx.git_calibrator is not None:
            proven = (
                verified_proven_outputs | verified_proven_inplace_edits | verified_proven_filters.keys() | copies.keys()
            )
            candidates = {
                backup.path: (backup.after.content_hash, backup.after.is_symlink)
                for backup in backups.values()
                if backup.after.content_hash is not None and backup.path not in proven
            }
            if candidates:
                committed = ctx.git_calibrator.committed_copies(candidates, _MAX_SHELL_CHILD_SNAPSHOT_BYTES)
                if allow_literal_proof and not tool_errored and not ctx.opaque_writer:
                    indexed = {
                        path
                        for path, (digest, link) in candidates.items()
                        if not link
                        and path not in committed
                        and ctx.git_calibrator.restored_from_index(path, digest, tracker.store)
                    }
        with tracker.shell_recording(capture, backups) as owns_period:
            if not owns_period:
                tracker.note_shell_detection_truncated(capture)
                return [], []
            if truncated:
                tracker.note_shell_detection_truncated(capture)
            if ctx.shell_scan_before and (watched := ctx.shell_scan_before.get("watched_dirs")):
                tracker.observe_directories(
                    watched,
                    observed={row.path for row in observations},
                    completed=(
                        not truncated
                        and not tool_errored
                        and not ctx.opaque_writer
                        and allow_literal_proof
                        and capture is not None
                        and not capture.interrupted
                    ),
                )
            mutations = _record_shell_observations(
                tracker, observations, call_id, ctx.tool_operation_id, backups=backups
            )
            if capture is not None and dropped_paths:
                tracker.retain_displaced_backups(capture, dropped_paths)
            if capture and capture.interrupted:
                tracker.retain_interrupted_versions(capture, mutations)
            # A prior snapshot explains only the last observed version.
            # Re-observing different bytes cannot authorize their removal.
            probes = ctx.shell_scan_before["probes"] if ctx.shell_scan_before else {}
            stale = {
                m.path
                for m in mutations
                if m.path in probes
                and (probes[m.path].content_hash, probes[m.path].skip_reason) != (m.before_hash, m.before_skip)
            }
            if capture is not None:
                stale.update(capture.interrupted)
            stale.update(row.path for row in observations if row.appeared_after_scan)
            empty_hash = tracker.store.content_hash(b"")

            def _before_is_symlink(path: str) -> bool:
                if path in probes:
                    return probes[path].is_symlink
                if capture is not None and (pre := capture.before.get(path)) is not None:
                    return pre.is_symlink
                if backups and (backup := backups.get(path)) is not None:
                    if backup.snapshot is not None:
                        return backup.snapshot.is_symlink
                    if backup.prior is not None:
                        return backup.prior.is_symlink
                    if backup.git_before is not None:
                        return backup.git_before.is_symlink
                return False

            before_symlink = {row.path: _before_is_symlink(row.path) for row in mutations}
            originals = {row.path: (row.before_hash, before_symlink[row.path]) for row in mutations if row.before_hash}
            backed = {fold_case(row.path): row.path for row in mutations if row.before_hash}
            for row in mutations:
                if (
                    sources_for is not None
                    and (row.after_hash or row.after_skip)
                    and (origins := sources_for(row.path))
                ):
                    row.move_sources = tuple(
                        sorted(backed[key] for key in origins if key in backed and backed[key] != row.path)
                    )

            def _has_local_proof(row: FileMutation) -> bool:
                if row.path in stale or not stale.isdisjoint(row.move_sources):
                    return False
                after_sym = bool(row.after_symlink)
                # Proof 3: unchanged bytes (metadata-only).
                if (
                    row.before_hash is not None
                    and row.after_hash == row.before_hash
                    and before_symlink[row.path] == after_sym
                ):
                    return True
                # A peer can create an empty file while a conditional writer is skipped.
                if (
                    row.operation is MutationOp.CREATE
                    and row.path in empty_outputs
                    and row.after_hash == empty_hash
                    and not after_sym
                ):
                    return True
                # Proof 2: closed literal-output, self-only in-place edit (non-symlink), or pure-filter proof.
                if (
                    backups
                    and row.path in backups
                    and row.after_hash == backups[row.path].after.content_hash
                    and not row.after_symlink
                    and (
                        row.path in verified_proven_outputs
                        or (row.path in verified_proven_inplace_edits and not before_symlink[row.path])
                        or row.path in verified_proven_filters
                    )
                ):
                    return True
                # Proof 1a: content matches a backed-up source in move_sources.
                if row.after_hash is not None and any(
                    originals.get(source) == (row.after_hash, after_sym) for source in row.move_sources
                ):
                    return True
                # Proof 1b: content-hash-verified live copy.
                return row.path in copies

            unverified: set[str] = set()
            for row in mutations:
                if row.operation is MutationOp.DELETE or _has_local_proof(row):
                    continue
                # An index entry is evidence for a direct restore only. Rollback
                # exports this output even when the user later unstages it.
                if (
                    row.path not in stale
                    and stale.isdisjoint(row.move_sources)
                    and candidates.get(row.path) == (row.after_hash, row.after_symlink)
                    and (row.path in committed or (not row.move_sources and row.path in indexed))
                ):
                    continue
                if (
                    row.after_skip is SnapshotSkipReason.UNREADABLE
                    and os.path.isdir(row.path)
                    and not os.path.islink(row.path)
                ):
                    continue
                protected.add(landing_key(row.path))
                if not row.move_sources and not (sources_for and sources_for(row.path)):
                    unverified.add(landing_key(row.path))
                if row.before_skip is None:
                    tracker.mark_detection_truncated()
            if sources_for is not None or protected:
                tracker.protect_unbacked_moves(
                    lambda path: (
                        (bool(protected) and landing_key(path) in protected)
                        or (
                            sources_for is not None
                            and ((needed := sources_for(path)) is None or not needed <= backed.keys())
                        )
                    ),
                    unverified=unverified,
                )
            if ctx.shell_scan_before:
                _bind_output_versions(
                    tracker,
                    ctx.shell_scan_before,
                    mutations,
                    copies,
                    reads,
                    verified_proven_outputs,
                    verified_proven_inplace_edits,
                    tool_errored or ctx.opaque_writer,
                    completed=allow_literal_proof,
                )
            if mutations:
                logger.debug("Mutation detection: %d file changes from shell command", len(mutations))
            if ctx.window_opened_at is not None:
                stamp = time.time()
                for mutation in mutations:
                    mutation.t_start = ctx.window_opened_at
                    mutation.t_end = stamp
            proven = _apply_trace_upgrades(ctx, mutations, trace_paths=trace_paths, hits=trace_hits)
            ctx.shell_recorded = True
            return mutations, proven
    finally:
        if ctx.trace_file is not None:
            _trace_write_keys(ctx, set())
        if capture is not None:
            # A failed settlement cannot establish which inputs went unused.
            if not ctx.shell_recorded:
                tracker.note_shell_detection_truncated(capture)
            scan = ctx.shell_scan_before if ctx.shell_recorded else None
            tracker.finish_shell_backups(capture, still_absent=scan.get("still_absent", ()) if scan else ())


def _coordinate_after_detection(
    tracker: MutationTracker,
    ctx: MutationContext,
    coordinator: MutationCoordinator,
    tool_errored: bool,
    proven_shell: list[FileMutation],
) -> None:
    """Registry protocol tail of finalize: close window, claim, reclassify.

    Post-detection first (the caller just ran it), then the window
    closes and claims for proven mutations publish — write/edit claims
    thus appear within milliseconds of the bytes hitting disk.  Errors
    never propagate: coordination must not break tool execution.

    Trace-proven shell rows publish regardless of ``tool_errored``: the
    positive trace IS the authorship evidence (a failing build still
    wrote what it wrote).  The tool-success gate exists only for
    write/edit rows, whose authorship is otherwise assumed from the
    observed delta.
    """
    try:
        if ctx.file_mutation is not None and not tool_errored:
            coordinator.publish_claims([ctx.file_mutation], fallback_root=ctx.workspace_cwd)
        if proven_shell:
            coordinator.publish_claims(proven_shell, fallback_root=ctx.workspace_cwd)
        coordinator.close_window(ctx.window_id)
        coordinator.reclassify(tracker, fallback_root=ctx.workspace_cwd)
    except Exception:
        logger.debug("Mutation coordination failed in finalize", exc_info=True)


def _trace_write_keys(ctx: MutationContext, candidates: set[str]) -> set[str]:
    """Read positive evidence for detected paths, closing this call's trace."""
    trace_file = ctx.trace_file
    ctx.trace_file = None
    if not trace_file:
        return set()
    try:
        return parse_trace_write_keys(trace_file, candidates) if candidates else set()
    except Exception:
        logger.debug("Trace upgrade failed", exc_info=True)
        return set()
    finally:
        discard_trace_file(trace_file)


def _apply_trace_upgrades(
    ctx: MutationContext,
    shell_mutations: list[FileMutation],
    *,
    trace_paths: dict[str, str] | None = None,
    hits: set[str] | None = None,
) -> list[FileMutation]:
    """Upgrade only recorded rows, including a move detected at either endpoint."""
    if trace_paths is None:
        trace_paths = {
            path: canonical_key(path)
            for mutation in shell_mutations
            for path in (mutation.path, mutation.old_path)
            if path is not None
        }
    if hits is None:
        hits = _trace_write_keys(ctx, set(trace_paths.values()))
    if not hits:
        return []
    proven = []
    for mutation in shell_mutations:
        if trace_paths.get(mutation.path) in hits or (mutation.old_path and trace_paths.get(mutation.old_path) in hits):
            mutation.provenance = MutationProvenance.PROVEN
            proven.append(mutation)
    return proven


def _release_trace_wrapper(ctx: MutationContext) -> None:
    """Reset the shell wrapper contextvar set by prepare (idempotent)."""
    if ctx.trace_token is None:
        return
    try:
        shell_trace_argv.reset(ctx.trace_token)
    except ValueError:
        # Defensive: reset from a different context — the var dies with
        # the task's context anyway.
        logger.debug("Trace wrapper token reset outside its context", exc_info=True)
    ctx.trace_token = None


def abort_mutation_tracking(
    ctx: MutationContext,
    coordinator: MutationCoordinator | None,
    *,
    tracker: MutationTracker | None = None,
    may_have_run: bool = True,
) -> None:
    """Synchronously release resources after rejection or a finalization exit.

    On cancellation, ``settle_cancelled_tool`` drains completed, accepted Shell
    and implicit-write calls before invoking this helper. This helper releases
    any remaining trace resources and closes the observation window.
    It does not publish claims; completed settlement may already have done so.

    With a Shell capture, its acceptance state determines whether execution
    may have begun. Unaccepted captures are discarded. Implicit detection is
    marked truncated only if execution may have begun and recording did not
    finish; a completed record remains intact after cancellation.

    Without a Shell capture, ``may_have_run=False`` denotes a pre-execution
    exit: file rows retain their replay slot with after equal to before.
    Otherwise file rows capture the current disk endpoint, including partial
    writes. An interrupted sync writer may still change that endpoint, so it
    never proves no change. Neither case removes the row.
    """
    if ctx.shell_capture is not None:
        may_have_run = ctx.shell_capture.accepted
        if not may_have_run:
            ctx.shell_capture.owner.discard_shell_capture(ctx.shell_capture)
    if tracker is not None:
        _finish_unpublished_file(ctx, tracker)
    if tracker is not None and ctx.file_mutation is not None and not ctx.file_mutation.settled:
        try:
            if may_have_run:
                ctx.observe(tracker.record_after)(ctx.file_mutation)
            else:
                tracker.settle_unexecuted(ctx.file_mutation)
        except Exception:
            logger.debug("File mutation settle failed during abort", exc_info=True)
    if tracker is not None and may_have_run and ctx.implicit_detection and not ctx.shell_recorded:
        try:
            tracker.note_shell_detection_truncated(ctx.shell_capture)
            if ctx.shell_capture is not None:
                tracker.finish_shell_backups(ctx.shell_capture)
        except Exception:
            logger.debug("Detection-truncated marking failed during abort", exc_info=True)
    _release_trace_wrapper(ctx)
    # Claim-then-discard, mirroring _trace_write_keys: whichever side
    # claims the path first owns its deletion; the other sees None.
    trace_file = ctx.trace_file
    ctx.trace_file = None
    discard_trace_file(trace_file)
    if coordinator is None or ctx.window_id is None:
        return
    try:
        coordinator.close_window(ctx.window_id)
    except Exception:
        logger.debug("Mutation coordination window abort failed", exc_info=True)
