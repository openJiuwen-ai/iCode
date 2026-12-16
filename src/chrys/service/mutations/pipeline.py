# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Mutation tracking pipeline for tool event middleware.

Provides before/after orchestration helpers shared by both
``ToolEventMiddleware`` and ``SubAgentEventMiddleware``, eliminating
duplicated mutation-tracking code.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import threading
import time
from contextvars import ContextVar
from dataclasses import dataclass, field
from functools import partial
from typing import TYPE_CHECKING

from chrys.foundation import guard
from chrys.foundation.platform.paths import resolve_workspace_path
from chrys.foundation.util.once_close import finish_close
from chrys.service.mutations.coordination import canonical_key, fold_case
from chrys.service.mutations.path_identity import is_physical_route
from chrys.service.mutations.tool_names import _FILE_TOOLS, _IMPLICIT_WRITE_TOOLS
from chrys.service.mutations.trace import (
    allocate_trace_file,
    discard_trace_file,
    parse_trace_write_keys,
    shell_trace_argv,
)
from chrys.service.mutations.types import (
    FileHashDiff,
    FileMutationTextSnapshot,
    MutationOp,
    MutationProvenance,
    MutationSource,
    SnapshotSkipReason,
)
from chrys.service.tools.background import BACKGROUND_DIR_NAME

if TYPE_CHECKING:
    from collections.abc import Callable, Generator
    from contextvars import Token

    from chrys.service.mutations.coordination import MutationCoordinator
    from chrys.service.mutations.git_calibrator import GitDiffCalibrator
    from chrys.service.mutations.scanner import FileStat
    from chrys.service.mutations.store import FileProbe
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
    # True for calls whose writes only implicit detection can observe
    # (shell / implicit write tools).  Every artifact below is optional —
    # coordination off, non-Git cwd, no heuristic targets, fsatrace
    # unavailable can all hold at once — so an abort after execution may
    # have started keys "detection died with the call" off this flag,
    # not off which artifacts happened to arm.
    implicit_detection: bool = False
    shell_capture: ShellCapture | None = None
    shell_recorded: bool = False
    shell_scan_before: _ShellScanBefore | None = None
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


@dataclass(frozen=True)
class _ShellScanBefore:
    cwd: str
    targets: list[str]
    directories: dict[str, tuple[int, int] | None]
    scan: dict[str, FileStat] | None
    probes: dict[str, FileProbe]
    move_destinations: set[str]
    directory_moves: dict[str, str]
    overwrites: set[str] = field(default_factory=set)
    explicit_deletions: set[str] = field(default_factory=set)
    uncertain_overwrites: set[str] = field(default_factory=set)
    children_skipped: bool = False

    def independent(self, row: _ShellObservation) -> bool:
        if row.calibrated:
            return False
        if row.operation is MutationOp.DELETE:
            return row.path in self.explicit_deletions
        return row.path in self.overwrites


@dataclass
class _ShellScanResult:
    observations: list[_ShellObservation] = field(default_factory=list)
    truncated: bool = False
    unsafe_move: bool = False
    protected: set[str] = field(default_factory=set)
    origins: dict[str, str] = field(default_factory=dict)


# ---------------------------------------------------------------------------
# Low-level helpers (moved from module-level in old middleware.py)
# ---------------------------------------------------------------------------


def _is_background_task_file(tracker: MutationTracker, path: str) -> bool:
    """Whether *path* is a background command's log or stop file, which no rollback restores."""
    directory = tracker.store.mutations_dir.parent / BACKGROUND_DIR_NAME
    return os.path.normcase(os.path.dirname(os.path.abspath(path))) == os.path.normcase(str(directory))


def _track_file_mutation_before(
    tracker: MutationTracker,
    tool_name: str,
    args: dict,
    call_id: str,
    workspace_cwd: str | None = None,
    tool_operation_id: str | None = None,
) -> FileMutation | None:
    """Snapshot file state before write_file/edit_file execution."""
    file_path = args.get("path", "")
    if not file_path:
        return None
    resolved = resolve_workspace_path(file_path, base_cwd=workspace_cwd)
    if _is_background_task_file(tracker, resolved):
        return None
    if tool_name == "write_file":
        op = MutationOp.CREATE if not os.path.exists(resolved) else MutationOp.MODIFY
        source = MutationSource.WRITE_FILE
    else:
        op = MutationOp.MODIFY
        source = MutationSource.EDIT_FILE
    return tracker.record(resolved, op, source, call_id, tool_operation_id=tool_operation_id)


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


def _directory_identity(path: str) -> tuple[int, int] | None:
    try:
        info = os.lstat(path)
    except OSError, ValueError:
        return None
    return info.st_dev, info.st_ino


def _moved_parent(path: str, moves: dict[str, str]) -> str | None:
    """Find the closest directory moved into an ancestor of path."""
    parent = os.path.dirname(path)
    while parent != path:
        if parent in moves:
            return parent
        path, parent = parent, os.path.dirname(parent)
    return None


def _track_shell_scan_before(
    tracker: MutationTracker, args: dict, workspace_cwd: str | None, capture: ShellCapture | None
) -> _ShellScanBefore | None:
    """Pre-snapshot likely mutation targets before shell command execution."""
    from chrys.service.mutations.detector import ShellMutationDetector
    from chrys.service.mutations.git_state import entry_display_path
    from chrys.service.mutations.scanner import WorkspaceScanner

    command = args.get("command", "")
    raw_cwd = args.get("workdir") or args.get("cwd") or workspace_cwd
    cwd = resolve_workspace_path(raw_cwd, base_cwd=workspace_cwd) if raw_cwd else resolve_workspace_path(".")

    effects = ShellMutationDetector.detect_effects(command, cwd)
    resolved = {
        raw: entry_display_path(raw) for raw, _ in effects.targets if not _is_background_task_file(tracker, raw)
    }
    if not resolved:
        return None

    target_paths = list(dict.fromkeys(resolved.values()))
    overwrites = {resolved[path] for path in effects.overwrites if path in resolved}
    deletions = {resolved[path] for path in effects.deletions if path in resolved}
    moves = [(resolved[src], resolved[dst]) for src, dst in effects.moves if src in resolved and dst in resolved]
    move_paths = {fold_case(path) for pair in moves for path in pair}
    # A container in one segment can itself be the destination of another.
    # A directory removed earlier in the command may no longer be a container.
    removed = deletions | {src for src, _ in moves}
    move_destinations = {dst for _, dst in moves}
    move_destinations.update(
        resolved[path]
        for path, op in effects.targets
        if op is MutationOp.MOVE and path in resolved and resolved[path] in removed
    )

    # Keep a directory alias's children attached to the directory observed
    # before execution. Unlinking/retargeting the alias does not delete them.
    directory_targets = {path: os.path.realpath(path) for path in target_paths if os.path.isdir(path)}
    directory_moves = {
        resolved[dst]: resolved[src]
        for dst, src in effects.entry_state.items()
        if isinstance(src, str)
        and dst in resolved
        and src in resolved
        and resolved[src] in directory_targets
        and not os.path.islink(resolved[src])
    }
    scan_targets = [directory_targets.get(path, path) for path in target_paths]
    # Observe the link itself separately from the original directory's children.
    aliases = {path for path in directory_targets if os.path.islink(path)}
    scan_targets.extend(aliases)
    directories = {path: _directory_identity(path) for path in set(directory_targets.values())}
    scanner = WorkspaceScanner(cwd)
    try:
        scan = scanner.scan_paths(scan_targets, capture_links=True)
    except OSError:
        logger.debug("Shell before-scan failed", exc_info=True)
        tracker.note_shell_detection_truncated(capture)
        # Retain the physical routes even when only Git can supply candidates.
        return _ShellScanBefore(cwd, scan_targets, directories, None, {}, move_destinations, directory_moves)
    # Explicit file/missing/link targets refresh the hash chain independently
    # of the child budget. save() validates their existence; directory links
    # need their own entry backup as well as their children's stable scan.
    probe_targets = dict.fromkeys(path for path in target_paths if path not in directory_targets or path in aliases)
    children = {path: entry for path, entry in scan.items() if path not in probe_targets}
    children_skipped = (
        len(children) > _MAX_SHELL_CHILD_SNAPSHOT_FILES
        or sum(entry.size for entry in children.values()) > _MAX_SHELL_CHILD_SNAPSHOT_BYTES
    )
    if children_skipped:
        # Never replace a skipped before backup with a post-command read.
        # Drop directory observations at both endpoints; Git calibration can
        # still supply independently verified changes within its own limits.
        tracker.note_shell_detection_truncated(capture)
        scan_targets = [path for path in scan_targets if path in probe_targets]
        scan = {path: entry for path, entry in scan.items() if path in scan_targets}
    if capture is not None:
        tracker.pre_snapshot(list(dict.fromkeys([*probe_targets, *scan])), capture=capture)
    # Same-size rewrites can leave mtime_ns untouched on filesystems with
    # coarse timestamps, so a stat-only diff misses them. Keep bounded content
    # probes for explicit file targets (never directories) to catch that case;
    # the store's snapshot policy still withholds oversized content.
    probes = {path: tracker.store.probe(path) for path in probe_targets}
    if any(probe.skip_reason is SnapshotSkipReason.UNREADABLE for probe in probes.values()):
        tracker.note_shell_detection_truncated(capture)
    # A prior snapshot alone does not prove an independent write. In
    # particular, touch/chmod can name the sole copy left by a script.
    separate = {
        path
        for path in probes
        if fold_case(path) not in move_paths and fold_case(os.path.dirname(path)) not in move_paths
    }
    return _ShellScanBefore(
        cwd,
        scan_targets,
        directories,
        scan,
        probes,
        move_destinations,
        directory_moves,
        overwrites=separate & overwrites,
        uncertain_overwrites={resolved[path] for path in effects.uncertain_overwrites if path in resolved},
        explicit_deletions={path for path in separate & deletions if probes[path].content_hash is not None},
        children_skipped=children_skipped,
    )


def _track_shell_scan_after(before_info: _ShellScanBefore, tracker: MutationTracker) -> _ShellScanResult:
    """Collect targeted file changes after shell command execution."""
    from chrys.service.mutations.scanner import WorkspaceScanner

    target_paths = before_info.targets
    before_scan = before_info.scan
    probes = before_info.probes
    # Target parents were resolved before execution. A replacement link
    # redirects both child reads and any eventual rollback through that path.
    redirected_parents = {path for path in target_paths if not is_physical_route(os.path.dirname(path))}
    unsafe_move = bool(redirected_parents) or any(
        not is_physical_route(path)
        or (
            (before_info.children_skipped or before_scan is None)
            and (identity is None or _directory_identity(path) != identity)
        )
        for path, identity in before_info.directories.items()
    )
    if before_scan is None:
        return _ShellScanResult(truncated=True, unsafe_move=unsafe_move)
    if unsafe_move:
        # An apparent creation elsewhere can be the only remaining copy of
        # a moved child. Keep only independently backed-up explicit edits.
        safe_paths = (before_info.overwrites | before_info.explicit_deletions) - redirected_parents
        probes = {
            path: probe for path, probe in probes.items() if path in safe_paths and probe.content_hash is not None
        }
        target_paths = list(probes)
        before_scan = {path: entry for path, entry in before_scan.items() if path in probes}
    scanner = WorkspaceScanner(before_info.cwd)
    try:
        # A missing explicit destination may now be a whole moved directory.
        depth = 0 if unsafe_move or before_info.children_skipped else 1
        after_scan = scanner.scan_paths(target_paths, shallow_depth=depth, capture_links=True)
    except OSError:
        logger.debug("Shell after-scan failed", exc_info=True)
        return _ShellScanResult(truncated=True, unsafe_move=unsafe_move or bool(before_info.move_destinations))
    changes = WorkspaceScanner.diff(before_scan, after_scan)

    # A stat diff cannot see an in-place rewrite that keeps both size and
    # mtime_ns (coarse-timestamp filesystems reuse the previous tick). Compare
    # the bounded content probes taken before the command and turn those missed
    # rewrites into MODIFY observations. Unreadable endpoints make detection
    # incomplete; policy-skipped endpoints stay unclaimed without a warning.
    changed_paths = {path for path, _ in changes}
    truncated = unsafe_move or before_info.children_skipped
    for path, before_probe in probes.items():
        if path in changed_paths or not before_probe.content_hash:
            continue
        after_probe = tracker.store.probe(path)
        if after_probe.skip_reason is SnapshotSkipReason.UNREADABLE:
            truncated = True
        if after_probe.content_hash and after_probe.content_hash != before_probe.content_hash:
            changes.append((path, MutationOp.MODIFY))

    # Pair observed entries, not just command tokens. A chain of renames
    # can displace several existing files, and later edits can change their
    # hashes. Do not persist filesystem identifiers or guess among hard links.
    departed: dict[tuple[int, int], str | None] = {}
    for path, entry in before_scan.items():
        identity = entry.identity
        if identity and identity[1] and (path not in after_scan or after_scan[path].identity != identity):
            departed[identity] = path if identity not in departed else None
    result = _ShellScanResult([_ShellObservation(path, op) for path, op in changes], truncated, unsafe_move)
    for path, entry in after_scan.items():
        if entry.identity and (source := departed.get(entry.identity)):
            result.origins[path] = source
        elif (
            path in before_info.overwrites
            and (unsafe_move or path in before_info.uncertain_overwrites)
            and (path not in before_scan or before_scan[path].identity != entry.identity)
        ):
            # A redirect truncates its open file. A replacement could be
            # another file moved over it by a later opaque command.
            result.protected.add(path)
    # Recreating a source in place is expected when its original entry
    # was observed at another path. Keep both rows for ordered recovery.
    result.protected.difference_update(result.origins.values())
    return result


def _git_calibration_scope_paths(cwd: str, workspace_cwd: str | None) -> list[str]:
    """Scope git calibration to the primary workspace and the command cwd."""
    scope_paths: list[str] = []
    seen: set[str] = set()
    for path in (workspace_cwd, cwd):
        if not path:
            continue
        normalized = os.path.normpath(os.path.abspath(path))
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
        repo_root = GitDiffCalibrator.find_repo_root(cwd)
        if repo_root is None:
            return None
        cal = GitDiffCalibrator(
            os.path.realpath(repo_root),
            scope_paths=[os.path.realpath(path) for path in _git_calibration_scope_paths(cwd, workspace_cwd)],
            max_snapshot_file_bytes=tracker.store.policy.max_file_bytes,
            backup_dir=str(tracker.store.mutations_dir),
        )
        dirty_files = cal.capture_before()
        if capture is not None and dirty_files:
            tracker.pre_snapshot(dirty_files, capture=capture)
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
    parent, name = os.path.split(os.path.normpath(os.path.abspath(path)))
    try:
        resolved = os.path.realpath(parent)
    except OSError:
        resolved = parent
    return fold_case(os.path.join(resolved, name))


def _merge_shell_observations(observations: list[_ShellObservation]) -> list[_ShellObservation]:
    merged: dict[str, _ShellObservation] = {}
    for observation in observations:
        key = _observation_key(observation.path)
        if key not in merged or (not observation.calibrated and merged[key].calibrated):
            merged[key] = observation
    return list(merged.values())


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
        observations = _merge_shell_observations(observations)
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
) -> MutationContext:
    """Capture pre-execution mutation state.

    Call this before publishing the start event and executing the tool.
    """
    ctx = MutationContext(
        workspace_cwd=workspace_cwd, tool_operation_id=tool_operation_id, observe=guard.WorkspaceObserver(session_id)
    )
    if tracker is None:
        return ctx

    ctx.implicit_detection = is_shell or tool_name in _IMPLICIT_WRITE_TOOLS
    if ctx.implicit_detection:
        ctx.shell_capture = tracker.begin_shell_capture()
    loop = asyncio.get_running_loop()

    # Advertise the observation window FIRST — before git capture, shell
    # pre-scan, or any snapshot — so the published window is a superset
    # of the observation.  A peer write in a pre-scan gap would be
    # attributed by the diff yet never overlap our interval otherwise.
    if coordinator is not None and (is_shell or tool_name in _IMPLICIT_WRITE_TOOLS):
        raw_cwd = args.get("workdir") or args.get("cwd") or workspace_cwd
        cwd = resolve_workspace_path(raw_cwd, base_cwd=workspace_cwd) if raw_cwd else resolve_workspace_path(".")
        scope = _git_calibration_scope_paths(cwd, workspace_cwd)
        ctx.window_opened_at = time.time()
        ctx.window_id = await _acquire_for_prepare(
            partial(coordinator.open_window, scope, fallback_root=workspace_cwd), coordinator.close_window
        )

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

        # File mutation snapshot (write_file / edit_file)
        # A sandboxed tool can receive its path grant after preparation and
        # release it before finalization. Choose the capture site once per call.
        ctx.capture_at_publication = tool_name in _FILE_TOOLS and guard.current().active
        if tool_name in _FILE_TOOLS and not ctx.capture_at_publication:
            ctx.file_mutation = await loop.run_in_executor(
                None,
                ctx.observe(_track_file_mutation_before),
                tracker,
                tool_name,
                args,
                call_id,
                workspace_cwd,
                tool_operation_id,
            )
            if ctx.file_mutation is not None:
                # Tight write-interval lower bound: record() runs pre-write.
                ctx.file_mutation.t_start = ctx.file_mutation.timestamp

        # Git calibration + shell heuristic scan
        if is_shell or tool_name in _IMPLICIT_WRITE_TOOLS:
            ctx.git_calibrator = await _track_git_capture_before(tracker, args, ctx)
            if is_shell:
                ctx.shell_scan_before = await loop.run_in_executor(
                    None, ctx.observe(_track_shell_scan_before), tracker, args, workspace_cwd, ctx.shell_capture
                )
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

    # Capture after-content for file mutations (for DiffView replay)
    if ctx.file_mutation is not None:
        if not ctx.file_mutation.settled:
            await loop.run_in_executor(
                None, ctx.observe(partial(tracker.record_after, ctx.file_mutation, settled=True))
            )
            ctx.file_mutation.t_end = time.time()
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
        shell_mutations = await _finish_shell_capture(tracker, ctx, call_id, coordinator, tool_errored)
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
) -> list[FileMutation]:
    _release_trace_wrapper(ctx)
    if ctx.shell_capture is not None:
        ctx.shell_capture.accept()
    # The tool has returned. Cancellation can abandon its presentation,
    # but the turn stays owned until both detectors and the shared ledger
    # have settled. An older row may otherwise remove the only surviving
    # copy of content that moved before the tool returned.
    return await finish_close(
        asyncio.create_task(_record_completed_shell(tracker, ctx, call_id, coordinator, tool_errored))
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
            await _finish_shell_capture(tracker, ctx, call_id, coordinator, False)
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
) -> list[FileMutation]:
    loop = asyncio.get_running_loop()
    # Collect per-command observations before recording. Targeted scan rows
    # own the worktree endpoint; Git fills only paths that scan did not see.
    result = _ShellScanResult()
    if ctx.shell_scan_before is not None:
        result = await loop.run_in_executor(None, ctx.observe(_track_shell_scan_after), ctx.shell_scan_before, tracker)

    # Git may be the sole witness to an opaque move in a compound command.
    # Settlement uses these paths for protection only after redirection.
    if ctx.git_calibrator is not None:
        same_call_paths = {observation.path for observation in result.observations}
        result.observations.extend(await _track_git_calibrate_after(ctx, ctx.git_calibrator, same_call_paths))
        result.truncated |= ctx.git_calibrator.detection_truncated

    mutations, proven = await loop.run_in_executor(
        None, ctx.observe(_settle_shell_observations), tracker, ctx, result, call_id
    )
    if coordinator is not None:
        await loop.run_in_executor(
            None, ctx.observe(_coordinate_after_detection), tracker, ctx, coordinator, tool_errored, proven
        )
    return mutations


def _unpaired_children(before: _ShellScanBefore, result: _ShellScanResult, tracker: MutationTracker) -> set[str]:
    """Protect moved children outside the source scan, including earlier rollback targets."""
    from chrys.service.mutations.scanner import DEFAULT_EXCLUDES

    # A previous segment may have vacated a directory that looked like
    # a container to the command parser. Check the actual directory now.
    moved = dict(before.directory_moves)
    originals = {identity: path for path, identity in before.directories.items() if identity is not None}
    for dest in before.move_destinations:
        if is_physical_route(dest) and (identity := _directory_identity(dest)) is not None:
            source = originals.get(identity)
            if source is not None and source != dest:
                moved[dest] = source
    sources = {row.path for row in result.observations if row.operation is not MutationOp.CREATE}
    present = {row.path for row in result.observations if row.operation is not MutationOp.DELETE}
    protected: set[str] = set()
    for path in present.union(tracker.get_changed_files()):
        if parent := _moved_parent(path, moved):
            origin = result.origins.get(path, moved[parent] + path[len(parent) :])
            # The shallow source scan proves absence only for included
            # direct children. A genuinely new child can be removed.
            if (
                before.scan is not None
                and not before.children_skipped
                and os.path.dirname(origin) == moved[parent]
                and os.path.basename(origin) not in DEFAULT_EXCLUDES
                and origin not in before.scan
            ):
                continue
            if (path in present and origin not in sources) or (path not in present and os.path.lexists(path)):
                protected.add(path)
    return protected


def _settle_shell_observations(
    tracker: MutationTracker,
    ctx: MutationContext,
    result: _ShellScanResult,
    call_id: str,
) -> tuple[list[FileMutation], list[FileMutation]]:
    capture = ctx.shell_capture
    observations = result.observations
    # An opaque command may expose the move only through Git. Validate
    # parents before merging aliases, while the original spelling is intact.
    parents = {os.path.dirname(row.path) for row in observations}
    redirected = {parent for parent in parents if not is_physical_route(parent)}
    before = ctx.shell_scan_before
    protected = result.protected
    if before is not None and before.directory_moves and not (result.unsafe_move or redirected):
        protected.update(_unpaired_children(before, result, tracker))
    if protected:
        result.truncated = True
        observations = [row for row in observations if row.path not in protected]
    if before is not None and (result.unsafe_move or redirected):
        protected.update(before.move_destinations)
    if result.unsafe_move or redirected:
        # Git may have observed both sides of an opaque directory move.
        # Retain only edits with independent evidence from the targeted scan.
        retained = []
        for row in observations:
            if before is not None and before.independent(row) and os.path.dirname(row.path) not in redirected:
                retained.append(row)
            elif row.operation is not MutationOp.DELETE:
                # An opaque command can expose the destination only through Git.
                protected.add(row.path)
        observations = retained
    observations = _merge_shell_observations(observations)
    # Without a before-image a redirect may have created a file that was
    # later replaced by a script. Retain the move fallback for such rows.
    independent = {
        row.path
        for row in observations
        if before is not None and before.independent(row) and row.operation is not MutationOp.CREATE
    }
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
        trace_paths = {}
        if ctx.trace_file is not None:
            from chrys.service.mutations.git_state import entry_display_path

            paths = (
                [backup.path for backup in backups.values()]
                if backups is not None
                else [entry_display_path(observation.path) for observation in observations]
            )
            trace_paths = {path: canonical_key(path) for path in paths}
        trace_hits = _trace_write_keys(ctx, set(trace_paths.values()))
        with tracker.shell_recording(capture) as owns_period:
            if not owns_period:
                tracker.note_shell_detection_truncated(capture)
                return [], []
            if result.truncated or redirected:
                tracker.mark_detection_truncated()
            mutations = _record_shell_observations(
                tracker, observations, call_id, ctx.tool_operation_id, backups=backups
            )
            # Dropping an unsafe observation alone would still let an
            # earlier write roll back over the only copy of a moved file.
            if protected:
                tracker.protect_move_destinations(protected)
            for mutation in mutations:
                origin = result.origins.get(mutation.path)
                if origin is not None:
                    mutation.move_origin = origin
                else:
                    mutation.independent_edit = mutation.path in independent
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
            tracker.finish_shell_backups(capture)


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
            ctx.shell_capture.discarded = True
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
