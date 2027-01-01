# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Mutation tracking data types — enums and dataclasses.

These types form the serialization-friendly schema for the mutation log.
All paths stored in these structures are absolute and normalized.
"""

from __future__ import annotations

import hashlib
import os
from collections.abc import Collection, Iterator, Mapping
from copy import copy
from dataclasses import dataclass, field, replace
from enum import Enum, StrEnum
from typing import TYPE_CHECKING, Any, cast

from chrys.foundation.auto_memory_paths import ReservedPathScan, is_reserved_auto_memory_path
from chrys.foundation.i18n import DisplayJoined, DisplayPath, DisplaySequence, MessageDef, MessageRef, msg
from chrys.foundation.models.mutation_scope import ChatTurnScope, WorkflowRunScope
from chrys.foundation.platform.paths import display_relpath
from chrys.service.mutations.path_identity import ParentChain

if TYPE_CHECKING:
    from chrys.foundation.events.types import RollbackResult

ROLLBACK_DETECTION_INCOMPLETE = msg(
    "rollback.detection_incomplete",
    fallback="Some file changes from the discarded turns could not be detected.",
)
ROLLBACK_RESTORE_UNKNOWN = msg(
    "rollback.restore_unknown",
    fallback="File restoration results are unknown. Check the working files.",
)

_FILES_RESTORED = msg(
    "rollback.result.files_restored",
    fallback="{count} file restored",
    plural_fallback="{count} files restored",
)
_ALREADY_MATCHED = msg("rollback.result.already_matched", fallback="{matched_count} already matched")
_FAILED_COUNT = msg("rollback.result.failed_count", fallback="{failed_count} failed")
_FAILED_PREVIEW = msg("rollback.result.failed_preview", fallback="Failed: {preview}{suffix}")
_FILES_EXCLUDED = msg(
    "rollback.result.files_excluded",
    fallback="{count} file excluded from revert: {preview}{suffix}",
    plural_fallback="{count} files excluded from revert: {preview}{suffix}",
)
ROLLBACK_EDITED_LATER = msg("rollback.result.edited_later", fallback="File was edited later, keeping current content")
ROLLBACK_SOURCE_NOT_RESTORED = msg(
    "rollback.result.source_not_restored",
    fallback="Kept to avoid deleting the only copy because the original was not restored",
)
_RECOVERY_RETAINED = msg(
    "rollback.result.recovery_retained",
    fallback="Rollback recovery files remain in {path}, so check index.json against the original paths.",
)
_RECOVERY_FAILED = msg(
    "rollback.result.recovery_failed",
    fallback="Could not create or verify recovery copies; these files were not modified: {error}",
)
_ERROR_REASON = msg("rollback.result.error_reason", fallback="error")
_MORE_SUFFIX = msg("rollback.result.more_suffix", fallback=" (+{extra_count} more)")
ROLLBACK_WARNING_NOTE = msg("rollback.warning_note", fallback="⚠ {message}")
_EXCLUSION_UNRESTORABLE = msg(
    "rollback.exclusion.unrestorable",
    fallback="no restorable backup",
)
_EXCLUSION_BACKUP_LIMIT = msg("rollback.exclusion.backup_limit", fallback="over backup limit, partial scan/revert")
_EXCLUSION_UNVERIFIED_CONTENT = msg(
    "rollback.exclusion.unverified_content", fallback="cannot verify that undoing this change is safe"
)
_EXCLUSION_MOVE_POISONED = msg(
    "rollback.exclusion.move_poisoned",
    fallback="to avoid losing files",
)
_EXCLUSION_BACKUP_REMOVED = msg(
    "rollback.exclusion.backup_removed",
    fallback="backup missing or unreadable",
)
_EXCLUSION_FOREIGN = msg(
    "rollback.exclusion.foreign",
    fallback="changed by another session",
)
_EXCLUSION_CONTESTED = msg(
    "rollback.exclusion.contested",
    fallback="modified internally and externally",
)
_EXCLUSION_PEER_MODIFIED_SINCE = msg(
    "rollback.exclusion.peer_modified_since",
    fallback="changed by another session since",
)
_EXCLUSION_AUTO_MEMORY = msg(
    "rollback.exclusion.auto_memory",
    fallback="auto-memory files are kept across sessions",
)
EXCLUSION_PREVIEW_ITEM = msg(
    "rollback.exclusion.preview_item",
    fallback="{path} ({reason})",
)

_RESTORE_COUNTS = msg("rollback.restore_counts", fallback="{counts}.")
_RESTORE_FAILURE_ITEM = msg("rollback.restore_failure_item", fallback="{path}: {reason}")
_ROLLBACK_UNSELECTED = msg(
    "rollback.unselected_files",
    fallback="{count} file left unchanged: {paths}{suffix}",
    plural_fallback="{count} files left unchanged: {paths}{suffix}",
)
_ROLLBACK_PREVIEW_LIMIT = 3


# ---------------------------------------------------------------------------
# Enums
# ---------------------------------------------------------------------------


class MutationOp(Enum):
    """Type of file system mutation."""

    CREATE = "create"  # file did not exist -> now exists
    MODIFY = "modify"  # file existed -> content changed
    DELETE = "delete"  # file existed -> removed
    MOVE = "move"  # file relocated (old_path -> path)


class MutationSource(Enum):
    """Which tool caused the mutation."""

    WRITE_FILE = "write_file"
    EDIT_FILE = "edit_file"
    SHELL = "shell"
    IMPLICIT = "implicit"  # detected by git calibration, not a specific tool


class MutationProvenance(Enum):
    """Confidence level of a mutation's attribution to this session.

    ``FOREIGN`` mutations are kept in the raw event log for audit and
    conflict detection but excluded from every net-change surface (file
    summaries, diff payloads) and from rollback plans.
    """

    PROVEN = "proven"  # chrys itself performed the write (write_file /
    # edit_file), or the shell child process tree was positively
    # observed writing it (trace evidence).
    ASSUMED = "assumed"  # window-diff inference; could be a concurrent
    # third-party write.
    FOREIGN = "foreign"  # positively attributed to another chrys
    # session (peer claim with content identity).


def default_provenance(source: MutationSource) -> MutationProvenance:
    """Source-derived default: exact tools are proven, window diffs assumed."""
    if source in (MutationSource.WRITE_FILE, MutationSource.EDIT_FILE):
        return MutationProvenance.PROVEN
    return MutationProvenance.ASSUMED


def parse_provenance(value: Any, source: MutationSource) -> MutationProvenance:
    """Deserialize a provenance value leniently.

    Unknown values (from newer chrys versions) and missing keys (legacy
    logs) degrade to the source-derived default, so old sessions load
    with exactly today's implied semantics.
    """
    if value:
        try:
            return MutationProvenance(value)
        except ValueError:
            pass
    return default_provenance(source)


class SnapshotSkipReason(Enum):
    """Why a file's content blob was withheld from the snapshot store.

    Recorded on :class:`FileSnapshot` (before-content) and
    :class:`FileMutation` (per-side) when the :class:`SnapshotPolicy`
    declines to persist a backup blob, or the endpoint cannot be read.
    The mutation *event* is still
    logged — only the content backup is missing, so diff rendering and
    rollback restore are unavailable for the affected side.
    """

    TOO_LARGE = "too_large"  # file exceeds SnapshotPolicy.max_file_bytes
    BINARY = "binary"  # content looks binary (non-text) per EncodingDetector
    UNREADABLE = "unreadable"  # IO failure; neither content nor absence is proven


def parse_skip_reason(value: Any) -> SnapshotSkipReason | None:
    """Deserialize a skip reason leniently.

    Unknown values (from newer chrys versions) degrade to ``None`` —
    restorability and rendering decisions key off missing content
    hashes, not the reason label, so this only loses display detail.
    """
    if not value:
        return None
    try:
        return SnapshotSkipReason(value)
    except ValueError:
        return None


class RestoreOutcome(Enum):
    """Outcome of restoring a single file during a rollback.

    See :meth:`chrys.service.mutations.store.SnapshotStore.restore` for the
    full "force to expected state" contract.  Three-way summary so the
    TUI can report "N reverted, M already matched, K failed" without
    having to reason about disk state itself.
    """

    APPLIED = "applied"  # disk state changed to match the snapshot target
    NOOP = "noop"  # disk was already in the target state — nothing to do
    FAILED = "failed"  # could not apply (IO error, dir-where-file, blob missing, ...)


# ---------------------------------------------------------------------------
# Dataclasses
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class FileHashDiff:
    """Before/after content hashes for a file across one turn or an entire session.

    Returned as the value type of ``MutationTracker.get_turn_file_summary``
    and ``get_session_file_summary``.  Each hash is a SHA-256 hex pointer
    into the session's ``SnapshotStore``; ``None`` means the file did not
    exist at that point (either pre-mutation or post-deletion) — unless the
    matching ``*_skip`` field is set, in which case the backup was withheld
    by policy or unreadable. ``UNREADABLE`` never proves absence; existence
    predicates conservatively keep that endpoint present.
    """

    before: str | None
    after: str | None
    before_skip: SnapshotSkipReason | None = None
    after_skip: SnapshotSkipReason | None = None
    # Folded provenance badges (display-level).
    # ``contested``: a peer session also wrote this path (any contested row,
    # or foreign rows mixed with ours) — disk may differ from "our" after.
    # ``inferred``: the folded net change includes window-diff inference
    # (any contributing row has ASSUMED provenance).
    contested: bool = False
    inferred: bool = False

    @property
    def is_net_zero(self) -> bool:
        """True when there is no *provable* net change.

        Hash equality alone is not enough once SnapshotPolicy skips are
        in play: a skipped create/delete reads ``(None, None)`` but the
        file's existence flipped — a real, provable net change.  Only
        when the hashes match AND existence didn't change is the entry
        net-zero.  That includes the fully-skipped modify (exists →
        exists, both backups withheld), where a net change cannot be
        proven either way — net-content views drop it, per-turn event
        views surface it via ``content_unavailable``.
        """
        return self.before == self.after and self.before_exists == self.after_exists

    @property
    def content_unavailable(self) -> bool:
        """True when either side's content backup was withheld by policy.

        Such entries cannot be rendered as a truthful diff (a ``None``
        hash would read as create/delete) — UI surfaces skip them.
        """
        return self.before_skip is not None or self.after_skip is not None

    @property
    def before_exists(self) -> bool:
        """Whether the file existed before — a real hash OR a skipped backup."""
        return self.before is not None or self.before_skip is not None

    @property
    def after_exists(self) -> bool:
        """Whether the file exists after — a real hash OR a skipped backup."""
        return self.after is not None or self.after_skip is not None


class EntryTypeChange(FileHashDiff):
    """A link and a regular file may share a digest but require different restores.

    Keep the hash payload unchanged for clients that serialize dataclass fields.
    """

    @property
    def is_net_zero(self) -> bool:
        return False


@dataclass(frozen=True)
class FileEditSnapshotRef(FileHashDiff):
    """One file-tool occurrence's blob endpoints and stable operation identity."""

    tool_operation_id: str | None = None


@dataclass(frozen=True)
class FileMutationTextSnapshot:
    """Decoded before/after content plus metadata for one file mutation."""

    before_text: str
    after_text: str
    operation: str
    bytes_changed: bool
    source: str = ""
    before_hash: str | None = None
    after_hash: str | None = None
    # Why a side's content backup was withheld by SnapshotPolicy (its
    # ``*_text`` is then "" and ``*_hash`` is None without meaning the
    # file was absent/empty).
    before_skip: SnapshotSkipReason | None = None
    after_skip: SnapshotSkipReason | None = None
    # True when a non-None hash on that side failed to read from disk.
    before_missing: bool = False
    after_missing: bool = False
    # MutationProvenance value of the underlying mutation(s); "assumed"
    # sticky across collapsed multi-mutations (any assumed row → assumed).
    provenance: str = ""
    contested: bool = False
    # Epoch seconds of the write interval end, independent of result delivery.
    last_changed_at: float = 0


@dataclass(frozen=True)
class RestoreResult:
    """Per-file outcome bundle returned by ``rollback``/``restore``.

    ``path`` is the absolute normalized file path the rollback plan
    targeted.  ``outcome`` is the three-way verdict; ``reason`` is a
    short human-readable string populated only when ``outcome`` is
    :data:`RestoreOutcome.FAILED` (e.g. "blob missing", "directory at
    path").  Callers that just want "which files did we actually
    change?" can use :attr:`changed`.
    """

    path: str
    outcome: RestoreOutcome
    reason: str = ""
    recovery_path: str = ""
    recovery_error: str = ""

    @classmethod
    def directory_conflict(cls, snapshot: FileSnapshot) -> RestoreResult:
        operation = "overwrite" if snapshot.existed else "remove"
        expected = "symlink" if snapshot.is_symlink else "file"
        reason = f"refusing to {operation} directory at path (expected {expected})"
        return cls(snapshot.path, RestoreOutcome.FAILED, reason)

    @property
    def changed(self) -> bool:
        """True when disk state was mutated (APPLIED only, not NOOP)."""
        return self.outcome is RestoreOutcome.APPLIED

    @property
    def ok(self) -> bool:
        """True when the file ended up in the target state (APPLIED or NOOP)."""
        return self.outcome is not RestoreOutcome.FAILED


class RollbackExclusionReason(Enum):
    """Why a mutated path was dropped from a rollback plan.

    Display-only — every exclusion is surfaced (modal note section,
    ``RollbackResult`` event, ACP ``session/rollback`` response), never
    silent.  ``FOREIGN``/``CONTESTED``/``PEER_MODIFIED_SINCE`` are
    produced once cross-session coordination lands (Layer 2); the values
    exist now so the schema is complete.
    """

    UNRESTORABLE = "unrestorable"  # snapshot content withheld by policy
    BACKUP_LIMIT = "backup_limit"
    UNVERIFIED_CONTENT = "unverified_content"
    MOVE_POISONED = "move_poisoned"  # move-atomicity conservation
    BACKUP_REMOVED = "backup_removed"  # a backup in the rollback window is missing or unreadable
    FOREIGN = "foreign"  # change attributed to a peer session
    CONTESTED = "contested"  # local + peer writes on the same path
    PEER_MODIFIED_SINCE = "peer_modified_since"  # peer claim newer than our last mutation
    AUTO_MEMORY = "auto_memory"  # reserved cross-session auto-memory data


def _is_reserved_auto_memory(path: str | None, *, scan: ReservedPathScan | None = None) -> bool:
    if not path:
        return False
    try:
        return is_reserved_auto_memory_path(path, scan=scan)
    except OSError, ValueError:
        return False


_EXCLUSION_LABELS: dict[RollbackExclusionReason, MessageDef] = {
    RollbackExclusionReason.UNRESTORABLE: _EXCLUSION_UNRESTORABLE,
    RollbackExclusionReason.MOVE_POISONED: _EXCLUSION_MOVE_POISONED,
    RollbackExclusionReason.BACKUP_LIMIT: _EXCLUSION_BACKUP_LIMIT,
    RollbackExclusionReason.UNVERIFIED_CONTENT: _EXCLUSION_UNVERIFIED_CONTENT,
    RollbackExclusionReason.BACKUP_REMOVED: _EXCLUSION_BACKUP_REMOVED,
    RollbackExclusionReason.FOREIGN: _EXCLUSION_FOREIGN,
    RollbackExclusionReason.CONTESTED: _EXCLUSION_CONTESTED,
    RollbackExclusionReason.PEER_MODIFIED_SINCE: _EXCLUSION_PEER_MODIFIED_SINCE,
    RollbackExclusionReason.AUTO_MEMORY: _EXCLUSION_AUTO_MEMORY,
}


def exclusion_reason_label(reason: RollbackExclusionReason | str) -> MessageRef | str:
    """Human label for an exclusion reason — enum or raw ``.value`` string.

    Event payloads carry reasons as primitive strings (foundation must
    not import the service enum); unknown values render verbatim so a
    newer engine never breaks an older consumer.
    """
    if isinstance(reason, str):
        try:
            reason = RollbackExclusionReason(reason)
        except ValueError:
            return str(reason)
    definition = _EXCLUSION_LABELS.get(reason)
    return reason.value if definition is None else definition.bind()


def _rollback_more_suffix(size: int) -> str | MessageRef:
    return _MORE_SUFFIX.bind(extra_count=size - _ROLLBACK_PREVIEW_LIMIT) if size > _ROLLBACK_PREVIEW_LIMIT else ""


class RollbackFileWarning(StrEnum):
    """File outcome advisories, serialized as their existing English warning strings."""

    DETECTION_INCOMPLETE = ROLLBACK_DETECTION_INCOMPLETE.fallback
    RESTORE_UNKNOWN = ROLLBACK_RESTORE_UNKNOWN.fallback

    def reported_in(self, warnings: list[str]) -> bool:
        return any(warning is self for warning in warnings)


def recovery_notices(results: list[RestoreResult], recovery_path: str = "") -> dict[str, MessageRef]:
    """Expose recovery locations even when the failure preview is truncated."""
    notices: dict[str, MessageRef] = {}
    for path in (recovery_path, *(row.recovery_path for row in results)):
        if path:
            notices[_RECOVERY_RETAINED.fallback.format(path=path)] = _RECOVERY_RETAINED.bind(path=DisplayPath(path))
    for row in results:
        if row.recovery_error:
            notices[_RECOVERY_FAILED.fallback.format(error=row.recovery_error)] = _RECOVERY_FAILED.bind(
                error=row.recovery_error
            )
    return notices


def rollback_file_result_messages(result: RollbackResult, cwd: str) -> list[MessageRef]:
    """Summarize the same file outcomes after either a successful or a failed restart."""
    results, exclusions = result.restore_results, result.exclusions
    notices = recovery_notices(results, result.recovery_path)
    notices.update(recovery_notices([], result.swap_recovery_path))
    warnings = [w for w in result.warnings if not isinstance(w, RollbackFileWarning) and w not in notices]
    retained = result.untouched_paths
    lines: list[MessageRef] = []
    if results:
        restored = sum(result.changed for result in results)
        matched = sum(result.ok and not result.changed for result in results)
        failed = [result for result in results if not result.ok]
        counts = [_FILES_RESTORED.bind(count=restored)]
        if matched:
            counts.append(_ALREADY_MATCHED.bind(matched_count=matched))
        if failed:
            counts.append(_FAILED_COUNT.bind(failed_count=len(failed)))
        lines.append(_RESTORE_COUNTS.bind(counts=DisplayJoined(tuple(counts), ", ")))
        if failed:
            preview = tuple(
                _RESTORE_FAILURE_ITEM.bind(
                    path=DisplayPath(os.path.basename(result.path)),
                    reason=ROLLBACK_SOURCE_NOT_RESTORED.bind()
                    if result.reason == ROLLBACK_SOURCE_NOT_RESTORED.fallback
                    else ROLLBACK_EDITED_LATER.bind()
                    if result.reason == ROLLBACK_EDITED_LATER.fallback
                    else result.reason or _ERROR_REASON.bind(),
                )
                for result in failed[:_ROLLBACK_PREVIEW_LIMIT]
            )
            lines.append(
                _FAILED_PREVIEW.bind(
                    preview=DisplayJoined(preview, "; "),
                    suffix=_rollback_more_suffix(len(failed)),
                )
            )
    lines.extend(notices.values())
    if exclusions:
        preview = tuple(
            EXCLUSION_PREVIEW_ITEM.bind(
                path=DisplayPath(os.path.basename(path)),
                reason=exclusion_reason_label(reason),
            )
            for path, reason in exclusions[:_ROLLBACK_PREVIEW_LIMIT]
        )
        lines.append(
            _FILES_EXCLUDED.bind(
                count=len(exclusions),
                preview=DisplayJoined(preview, "; "),
                suffix=_rollback_more_suffix(len(exclusions)),
            )
        )
    if warnings:
        preview = DisplayJoined(tuple(warnings[:_ROLLBACK_PREVIEW_LIMIT]), " ")
        lines.append(
            ROLLBACK_WARNING_NOTE.bind(message=DisplayJoined((preview, _rollback_more_suffix(len(warnings))), ""))
        )
    if retained:
        lines.append(
            _ROLLBACK_UNSELECTED.bind(
                count=len(retained),
                paths=DisplaySequence(
                    DisplayPath(display_relpath(path, cwd)) for path in retained[:_ROLLBACK_PREVIEW_LIMIT]
                ),
                suffix=_rollback_more_suffix(len(retained)),
            )
        )
    if RollbackFileWarning.DETECTION_INCOMPLETE.reported_in(result.warnings):
        lines.append(ROLLBACK_DETECTION_INCOMPLETE.bind())
    if RollbackFileWarning.RESTORE_UNKNOWN.reported_in(result.warnings):
        lines.append(ROLLBACK_RESTORE_UNKNOWN.bind())
    return lines


@dataclass(frozen=True)
class RollbackWarning:
    """Advisory, non-blocking notice attached to a rollback plan.

    Repo-level only (e.g. "another chrys session has an active command
    here") — per-path hazards are exclusions, never warnings.  Populated
    by cross-session coordination (Layer 2); the slot exists now so plan
    consumers have a stable shape.
    """

    code: str
    message: str


def _dependents(dependencies: Mapping[str, Collection[str]]) -> dict[str, list[str]]:
    targets: dict[str, list[str]] = {}
    for target, sources in dependencies.items():
        for source in sources:
            targets.setdefault(source, []).append(target)
    return targets


def blocked_landings(dependencies: Mapping[str, Collection[str]], available: set[str]) -> set[str]:
    """A missing source blocks its dependents, including the rest of its cycle."""
    return _blocked_by_missing(_dependents(dependencies), available)


def _blocked_by_missing(targets: dict[str, list[str]], available: set[str]) -> set[str]:
    pending = list(targets.keys() - available)
    blocked: set[str] = set()
    while pending:
        for target in targets.get(pending.pop(), ()):
            if target not in blocked:
                blocked.add(target)
                pending.append(target)
    return blocked


@dataclass(frozen=True)
class ShellEndpoint:
    """Expected state before restore, including explicit absence and withheld content."""

    digest: str | None
    is_symlink: bool | None
    skip: SnapshotSkipReason | None = None
    revision: tuple[int, ...] = ()
    period_index: int | None = field(default=None, compare=False)
    output_revision: tuple[int, ...] = field(default=(), compare=False)
    # A file-tool guard verifies one entry. It neither authorizes a shared
    # inode write nor identifies a shell output to export.
    file_tool: bool = field(default=False, compare=False)

    def matches(self, snapshot: FileSnapshot) -> bool:
        return (
            self.skip is None
            and snapshot.restorable
            and (self.digest, self.is_symlink) == (snapshot.content_hash, snapshot.is_symlink)
        )


@dataclass(frozen=True)
class RollbackPlan:
    """Result of rollback-plan construction: actionable entries plus
    everything that was dropped and why.

    ``entries`` is the exact ``(path, snapshot)`` list rollback will act
    on (plan-WYSIWYG: display set == plan paths).  ``exclusions`` and
    ``warnings`` are display/reporting-only.
    """

    entries: list[tuple[str, FileSnapshot]]
    exclusions: list[tuple[str, RollbackExclusionReason]] = field(default_factory=list)
    warnings: list[RollbackWarning] = field(default_factory=list)
    blocked_by_missing_backup: bool = False
    required_blobs: tuple[str, ...] = ()
    aliases: dict[str, str] = field(default_factory=dict)

    move_sources: dict[str, tuple[str, ...]] = field(default_factory=dict)

    endpoints: dict[str, ShellEndpoint] = field(default_factory=dict)
    # Per-path authorization for this restore only. Missing key = not sampled,
    # () = confirmed absent, None = inspection failed. Not part of content identity.
    write_versions: dict[str, tuple[int, ...] | None] = field(default_factory=dict)
    live_copies: dict[str, dict[str, str]] = field(default_factory=dict)

    # These backups can have no mutation row and are never in-place restore targets.
    recovery_snapshots: tuple[FileSnapshot, ...] = ()
    prepared_recovery: bool = False
    # File-tool sources already back at their pre-image when planning.
    matched_sources: frozenset[str] = frozenset()

    # Settled edits with no net effect. Verify at commit, never offer as writes.
    cancelled_edits: tuple[FileSnapshot, ...] = ()

    # Set once __post_init__ has removed reserved paths from every write surface.
    _sanitized: bool = field(default=False, init=False, repr=False, compare=False)
    # Sanitized paths a selection may name, built once with the plan.
    _ordinary_paths: frozenset[str] = field(default=frozenset(), init=False, repr=False, compare=False)

    def __post_init__(self) -> None:
        """Remove reserved auto-memory data once, at construction or replacement."""
        reserved_cache: dict[str, bool] = {}
        scan = ReservedPathScan()

        def reserved(path: str) -> bool:
            cached = reserved_cache.get(path)
            if cached is None:
                cached = _is_reserved_auto_memory(path, scan=scan)
                reserved_cache[path] = cached
            return cached

        def ordinary(path: str) -> bool:
            return not reserved(path) and not reserved(self.path_for(path))

        entries = [(path, snap) for path, snap in self.entries if ordinary(path) and not reserved(snap.path)]
        recovery = tuple(snap for snap in self.recovery_snapshots if ordinary(snap.path))
        moves = {
            path: tuple(source for source in sources if ordinary(source))
            for path, sources in self.move_sources.items()
            if ordinary(path)
        }
        endpoints = {path: endpoint for path, endpoint in self.endpoints.items() if ordinary(path)}
        copies = {path: inputs for path, inputs in self.live_copies.items() if ordinary(path)}
        aliases = {path: mapped for path, mapped in self.aliases.items() if ordinary(path) and ordinary(mapped)}
        matched_sources = frozenset(path for path in self.matched_sources if ordinary(path))
        # Always detach caller-owned containers: a post-init append must not
        # reintroduce a reserved path.  live_copies keeps its input dict objects.
        object.__setattr__(self, "entries", entries)
        object.__setattr__(self, "recovery_snapshots", recovery)
        object.__setattr__(self, "cancelled_edits", tuple(s for s in self.cancelled_edits if ordinary(s.path)))
        object.__setattr__(self, "move_sources", moves)
        object.__setattr__(self, "endpoints", endpoints)
        object.__setattr__(self, "live_copies", copies)
        object.__setattr__(self, "aliases", aliases)
        object.__setattr__(self, "matched_sources", matched_sources)
        ordinary_paths: set[str] = set(matched_sources)
        ordinary_paths.update(path for path, _snap in entries)
        ordinary_paths.update(snap.path for snap in recovery)
        ordinary_paths.update(moves)
        ordinary_paths.update(source for sources in moves.values() for source in sources)
        ordinary_paths.update(endpoints)
        ordinary_paths.update(copies)
        ordinary_paths.update(aliases)
        ordinary_paths.update(aliases.values())
        ordinary_paths.update(path for path, _reason in self.exclusions if ordinary(path))
        object.__setattr__(self, "_ordinary_paths", frozenset(ordinary_paths))
        object.__setattr__(self, "_sanitized", True)

    def _copy_sanitized(self) -> RollbackPlan:
        """Shallow-copy a sanitized plan before a field-level filtered update."""
        plan = copy(self)
        object.__setattr__(plan, "_sanitized", True)
        return plan

    def _without_reserved_entries(self) -> RollbackPlan:
        """Keep the tracker-facing guard cheap for an already sanitized plan."""
        return self if self._sanitized else replace(self)

    def without_recovery_snapshots(self) -> RollbackPlan:
        """Mark recovery snapshots exported without changing any path set."""
        if not self.recovery_snapshots and self.prepared_recovery:
            return self
        plan = self._copy_sanitized()
        object.__setattr__(plan, "recovery_snapshots", ())
        object.__setattr__(plan, "prepared_recovery", True)
        return plan

    def restore_groups(self, selected: set[str]) -> Iterator[list[str]]:
        """Iterative Kosaraju traversal, yielding each source group before its landings."""
        targets = _dependents(self.move_sources)
        seen: set[str] = set()
        finished: list[str] = []
        for path, _ in self.entries:
            if path not in selected or path in seen:
                continue
            if path not in targets and path not in self.move_sources:
                yield [path]
                continue
            stack = [(path, False)]
            while stack:
                node, closing = stack.pop()
                if closing:
                    finished.append(node)
                elif node in selected and node not in seen:
                    seen.add(node)
                    stack.append((node, True))
                    stack.extend((target, False) for target in targets.get(node, ()))

        for path in reversed(finished):
            if path not in seen:
                continue
            group = []
            pending = [path]
            while pending:
                node = pending.pop()
                if node in seen:
                    seen.remove(node)
                    group.append(node)
                    pending.extend(self.move_sources.get(node, ()))
            yield group

    def complete_cancellations(self, paths: set[str]) -> set[str]:
        """Settle a move only if every connected name is back at its pre-image."""
        if not paths or not self.move_sources:
            return paths
        neighbours = _dependents(self.move_sources)
        for target, sources in self.move_sources.items():
            neighbours.setdefault(target, []).extend(sources)
        return paths - _blocked_by_missing(neighbours, paths)

    def without_matched(self, matched: set[str]) -> RollbackPlan:
        """Hide no-ops unless a pending restore still depends on them through a move."""
        retained = self.paths - matched
        pending = list(retained)
        while pending:
            for source in self.move_sources.get(pending.pop(), ()):
                if source in matched and source not in retained:
                    retained.add(source)
                    pending.append(source)
        # A hidden landing can be back at its pre-image while its source
        # still needs a write. Only execution knows which moves completed.
        cancelled = tuple(
            snap
            for path, snap in self.entries
            if path not in retained
            and path not in self.live_copies
            and (end := self.endpoints.get(path)) is not None
            and end.matches(snap)
        )
        return replace(
            self,
            entries=[row for row in self.entries if row[0] in retained],
            cancelled_edits=self.cancelled_edits + cancelled,
        )

    def exclude_blocked_moves(self) -> RollbackPlan:
        """Apply source exclusions to the preview, including later peer claims."""
        if not self.move_sources:
            return self
        return self.select(None).exclude_blocked_moves()

    def exclude_unavailable(self, blocked: dict[str, RollbackExclusionReason]) -> RollbackPlan:
        """Keep the earlier bytes when the current destination cannot be replaced."""
        added = [(path, blocked[path]) for path, _ in self.entries if path in blocked]
        if not added:
            return self
        recovery = self.recovery_snapshots + tuple(
            snap for path, snap in self.entries if path in blocked and snap.content_hash
        )
        plan = self._copy_sanitized()
        object.__setattr__(plan, "recovery_snapshots", recovery)
        object.__setattr__(plan, "entries", [row for row in self.entries if row[0] not in blocked])
        object.__setattr__(plan, "exclusions", sorted([*self.exclusions, *added], key=lambda row: row[0]))
        return plan

    def path_for(self, path: str) -> str:
        """The spelling shared by preview, peer checks and restoration in this window."""
        return self.aliases.get(path, path)

    def recovery_only_paths(self) -> tuple[str, ...]:
        """Excluded backups promised by the picker, apart from permanent move guards."""
        backed_up = {self.path_for(s.path) for s in self.recovery_snapshots if not s.needs_recovery_copy}
        return tuple(path for path, _ in self.exclusions if path in backed_up)

    def for_confirmation(
        self, only_paths: set[str] | None, recovery_only: tuple[str, ...], *, before_peer_check: RollbackPlan
    ) -> RollbackPlan:
        """Narrow the peer-checked plan without losing backups offered in preview."""
        base = self
        plan = base
        if recovery_only:
            # A path that became eligible again is still only authorized for export.
            pinned = {mapped for path in recovery_only if (mapped := base.path_for(path)) in base._ordinary_paths}
            plan = base.exclude_unavailable(
                dict.fromkeys(pinned, RollbackExclusionReason.UNVERIFIED_CONTENT)
            ).exclude_blocked_moves()
            # Peer claims already removed their entries. Keep the peer reason
            # and take only the promised pre-images from the unfiltered plan.
            claimed = {
                path
                for path, reason in base.exclusions
                if path in pinned and reason is RollbackExclusionReason.PEER_MODIFIED_SINCE
            }
            if claimed:
                copies = tuple(s for p, s in before_peer_check.entries if p in claimed and s.content_hash)
                snapshots = plan.recovery_snapshots + copies
                plan = plan._copy_sanitized()
                object.__setattr__(plan, "recovery_snapshots", snapshots)
        if not only_paths:
            return plan
        selection = plan.select(only_paths)
        narrowed = selection.exclude_blocked_moves()
        if narrowed is not plan:
            selection = narrowed.select(only_paths)
        return selection.preserve_omitted_versions()

    def select(self, only_paths: set[str] | None) -> RollbackSelection:
        """Resolve one choice against this plan, without consulting the filesystem."""
        if only_paths is None:
            paths = {path for path, _snap in self.entries}
            return RollbackSelection(self, self.entries, paths, set(), blocked_landings(self.move_sources, paths))
        requested = {self.path_for(path) for path in only_paths}
        requested = {path for path in requested if path in self._ordinary_paths}
        included = requested.copy()
        # A hidden intermediate can satisfy a dependency, never grant write access.
        if requested and self.move_sources:
            temporary = {
                path
                for path, snap in self.entries
                if path in self.matched_sources or ((endpoint := self.endpoints.get(path)) and endpoint.matches(snap))
            }
            pending = list(requested)
            while pending:
                for source in self.move_sources.get(pending.pop(), ()):
                    if source in temporary and source not in included:
                        included.add(source)
                        pending.append(source)
        entries = [row for row in self.entries if row[0] in included]
        available = {path for path, _ in entries}
        return RollbackSelection(
            plan=self,
            entries=entries,
            requested=requested,
            verify_only=available - requested,
            blocked=blocked_landings(self.move_sources, available),
        )

    def selected_entries(self, only_paths: set[str] | None) -> list[tuple[str, FileSnapshot]]:
        return self.select(only_paths).entries

    def blocked_selection(self, selected: set[str]) -> set[str]:
        """Report only selected destinations blocked by a missing source."""
        return self.select(selected).blocked_targets

    def displaced_outputs(self, only_paths: set[str] | None) -> list[FileSnapshot]:
        outputs, _ = self.select(only_paths).output_protection()
        return outputs

    @property
    def paths(self) -> set[str]:
        """Paths the plan will act on."""
        return {path for path, _snap in self.entries}


@dataclass(frozen=True)
class RollbackSelection:
    """One plan's ordered checks and targets. Disk evidence is rechecked at restore time.

    A write requires an explicit target outside the blocked set. A hidden
    dependency can block its group even though it gets no restore result.
    """

    plan: RollbackPlan
    entries: list[tuple[str, FileSnapshot]]
    requested: set[str]
    verify_only: set[str]
    blocked: set[str]

    @property
    def blocked_targets(self) -> set[str]:
        # A blocked hidden source stops its dependents but has no picker row.
        return self.requested & self.blocked

    @property
    def targets(self) -> set[str]:
        """Requested entries, including failures that need a restore result."""
        return {path for path, _ in self.entries if path not in self.verify_only}

    def exclude_blocked_moves(self) -> RollbackPlan:
        return self.plan.exclude_unavailable(dict.fromkeys(self.blocked_targets, RollbackExclusionReason.MOVE_POISONED))

    def preserve_omitted_versions(self) -> RollbackPlan:
        """Keep bytes about to disappear from both disk and discarded history.

        Equal content does not imply a move or authorize restoring a peer.
        It only tells us which omitted backup can preserve those bytes.
        """
        plan = self.plan
        if not plan.endpoints or not self.entries or len(self.entries) == len(plan.entries):
            return plan
        selected = dict(self.entries)
        blocked = self.blocked_targets
        at_risk = {
            end.digest
            for path, snap in selected.items()
            if path not in blocked and (end := plan.endpoints.get(path)) and end.digest and not end.matches(snap)
        }
        extra = tuple(
            snap
            for path, snap in plan.entries
            if path not in selected
            and snap.content_hash in at_risk
            and path in plan.endpoints
            and not plan.endpoints[path].matches(snap)
        )
        if not extra:
            return plan
        updated = plan._copy_sanitized()
        object.__setattr__(updated, "recovery_snapshots", plan.recovery_snapshots + extra)
        return updated

    def output_protection(self) -> tuple[list[FileSnapshot], dict[str, list[FileSnapshot]]]:
        """A prediction may select a file, but cannot discard its only recorded version.

        A move source is restored before its landing (or protected by the
        swap group). Live copies are checked at the write boundary. Every
        other nonempty output must survive cleanup of the mutation ledger.
        """
        witnesses: dict[str, list[FileSnapshot]] = {}
        if not self.plan.endpoints:
            return [], witnesses
        selected = dict(self.entries)
        empty = hashlib.sha256(b"").hexdigest()
        outputs = []
        source_cache: dict[str, bool] = {}
        scan = ReservedPathScan()

        def exportable_source(path: str) -> bool:
            cached = source_cache.get(path)
            if cached is not None:
                return cached
            result = True
            if any(_is_reserved_auto_memory(candidate, scan=scan) for candidate in (path, self.plan.path_for(path))):
                result = False
            else:
                try:
                    result = not _is_reserved_auto_memory(os.path.realpath(path), scan=scan)
                except OSError, ValueError:
                    result = True
            source_cache[path] = result
            return result

        for path, snap in selected.items():
            end = self.plan.endpoints.get(path)
            if (
                path in self.blocked
                or not end
                or end.file_tool
                or not end.digest
                or end.digest == empty
                or end.matches(snap)
            ):
                continue
            for source in self.plan.move_sources.get(path, ()):
                if source in selected and end.matches(selected[source]) and exportable_source(source):
                    witnesses.setdefault(path, []).append(selected[source])
            for source, digest in self.plan.live_copies.get(path, {}).items():
                if digest == end.digest and exportable_source(source):
                    witnesses.setdefault(path, []).append(
                        FileSnapshot(
                            path=source,
                            period_index=snap.period_index,
                            existed=True,
                            content_hash=digest,
                            is_symlink=bool(end.is_symlink),
                        )
                    )
            if path in witnesses:
                continue
            outputs.append(
                FileSnapshot(
                    path=path,
                    period_index=end.period_index if end.period_index is not None else snap.period_index,
                    existed=True,
                    content_hash=end.digest,
                    is_symlink=bool(end.is_symlink),
                    shell_output=True,
                )
            )
        return outputs, witnesses

    def guarded_backups(self) -> list[FileSnapshot]:
        """Even a failed restore can lose its pre-image when history is discarded."""
        return [snap for path, snap in self.entries if path not in self.verify_only and snap.content_hash]


def _recorded_parent(data: dict[str, Any], key: str) -> ParentChain | None:
    if key not in data:
        return None
    chain = data[key]
    if (
        isinstance(chain, list)
        and chain
        and all(isinstance(pair, list) and len(pair) == 2 and all(type(n) is int for n in pair) for pair in chain)
    ):
        return tuple((pair[0], pair[1]) for pair in chain)
    return ((0, 0),)


@dataclass
class FileSnapshot:
    """Metadata for a snapshotted file.

    The actual content blob is stored on disk, keyed by ``content_hash``.
    If the file did not exist at snapshot time, ``existed`` is False
    and ``content_hash`` is None (no blob written).  If the file existed
    but its content backup was withheld by :class:`SnapshotPolicy`,
    ``existed`` is True, ``content_hash`` is None, and ``skip_reason``
    says why (``size`` still records the on-disk byte count). An unreadable
    endpoint also uses ``existed=True`` with ``UNREADABLE``: its prior absence
    was not proven, so it cannot authorize deletion during rollback.

    A symlink entry is snapshotted as itself, never as its destination:
    ``is_symlink=True`` and the blob holds the link's target text (the
    same representation Git uses for symlink blobs), so restore
    recreates the link instead of writing a regular file over it.
    """

    path: str  # absolute, normalized
    period_index: int  # ledger index of the owning period
    existed: bool  # did the file exist before mutation?
    content_hash: str | None = None  # SHA-256 hex (None if !existed or skipped)
    size: int = 0  # original byte count (0 if !existed)
    skip_reason: SnapshotSkipReason | None = None  # why content was withheld
    is_symlink: bool = False  # entry is a symlink; blob = target text
    # Windows encodes file-vs-directory in the link itself and requires
    # it again at creation time; POSIX links are untyped and ignore it.
    # None = kind unprovable (calibrated old endpoints whose target no
    # longer witnesses it) — restore then infers from the target text.
    symlink_target_is_dir: bool | None = None
    # An unbacked directory move can put someone else's bytes at this
    # path. The older snapshot must not erase them on a later rollback.
    from_before_unbacked_move: bool = False
    # Write through hard links only on the original shared file.
    regular_mode: int | None = None
    shared_id: tuple[int, int] | None = None
    shared_nlink: int | None = None
    shared_names_hash: str | None = None
    unverified_content: bool = False
    shell_output: bool = False
    parent_id: ParentChain | None = None

    @property
    def needs_recovery_copy(self) -> bool:
        return self.from_before_unbacked_move and self.existed and self.content_hash is not None

    def independent_of(self, identity: tuple[int, int]) -> bool:
        """Restoring this snapshot will not write through a link to this file."""
        return not identity[1] or self.shared_id != identity

    @property
    def restorable(self) -> bool:
        """Whether rollback can bring the file to this snapshot's state.

        ``existed=False`` restores by deleting the file (no content
        needed); ``existed=True`` needs the stored blob — a snapshot
        whose content was withheld or unreadable cannot be restored.
        """
        return not self.existed or self.content_hash is not None

    def to_dict(self) -> dict[str, Any]:
        d: dict[str, Any] = {
            "path": self.path,
            "period_index": self.period_index,
            "existed": self.existed,
            "content_hash": self.content_hash,
            "size": self.size,
        }
        if self.skip_reason is not None:
            d["skip_reason"] = self.skip_reason.value
        if self.is_symlink:
            d["is_symlink"] = True
        if self.symlink_target_is_dir is not None:
            d["symlink_target_is_dir"] = self.symlink_target_is_dir
        if self.parent_id is not None:
            d["parent_id"] = [list(pair) for pair in self.parent_id]
        if self.regular_mode is not None:
            d["regular_mode"] = self.regular_mode
        if self.shared_id is not None:
            d["shared_id"] = list(self.shared_id)
        if self.shared_nlink is not None:
            d["shared_nlink"] = self.shared_nlink
        if self.shared_names_hash:
            d["shared_names_hash"] = self.shared_names_hash
        if self.shell_output:
            d["shell_output"] = True
        if self.unverified_content:
            d["unverified_content"] = True
        if self.from_before_unbacked_move:
            d["from_before_unbacked_move"] = True
        return d

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> FileSnapshot:
        return cls(
            path=d["path"],
            period_index=d["period_index"] if "period_index" in d else d["turn_id"],
            existed=d["existed"],
            content_hash=d.get("content_hash"),
            size=d.get("size", 0),
            skip_reason=parse_skip_reason(d.get("skip_reason")),
            is_symlink=bool(d.get("is_symlink", False)),
            symlink_target_is_dir=(None if (kind := d.get("symlink_target_is_dir")) is None else bool(kind)),
            parent_id=_recorded_parent(d, "parent_id"),
            regular_mode=mode if type(mode := d.get("regular_mode")) is int else None,
            shared_id=(shared[0], shared[1])
            if isinstance(shared := d.get("shared_id"), list)
            and len(shared) == 2
            and all(type(n) is int for n in shared)
            else None,
            shared_names_hash=d.get("shared_names_hash"),
            shell_output=d.get("shell_output") is True,
            unverified_content=d.get("unverified_content") is True,
            shared_nlink=nlink if type(nlink := d.get("shared_nlink")) is int and nlink > 1 else None,
            from_before_unbacked_move=d.get("from_before_unbacked_move") is True,
        )


@dataclass
class FileMutation:
    """Record of a single file mutation event.

    ``before_skip`` / ``after_skip`` mark sides whose content backup was
    withheld by :class:`SnapshotPolicy` — the corresponding hash is then
    ``None`` even though content existed on disk.

    ``provenance`` defaults to the source-derived value (see
    :func:`default_provenance`) when constructed with ``None`` — pass it
    explicitly only to refine attribution (trace evidence, peer claims).
    ``contested`` marks a mutation that stays ours but conflicts with a
    peer session's proven claim on the same path — it never changes
    provenance, it poisons rollback.

    ``t_start``/``t_end`` bound when the disk write actually occurred —
    tight ``[record, record_after]`` for write/edit, the full
    observation window for shell/implicit detection.  Cross-session
    matching uses these intervals, never ``timestamp``: the point
    timestamp sits on opposite sides of the write depending on source
    (pre-write for file tools, post-window for shell/implicit).
    Persisted so resumed sessions can still match at a post-restart
    rollback; ``None`` (legacy rows) simply never matches — a missed
    demotion, not a correctness hazard.

    ``settled`` marks a file-tool row whose after endpoint is final: the
    tool returned before it was read, or never ran and after is before.
    Only a settled row can prove no change. An interrupted call's sync
    writer may still be running when its endpoint is read, and rows from
    older sessions carry no such evidence, so neither ever proves one.
    """

    path: str  # absolute, normalized
    operation: MutationOp
    source: MutationSource
    tool_call_id: str  # links to originating tool call
    timestamp: float  # time.time() when recorded
    old_path: str | None = None  # source path for MOVE operations
    before_hash: str | None = None  # SHA-256 of content before mutation
    after_hash: str | None = None  # SHA-256 of content after mutation
    before_skip: SnapshotSkipReason | None = None  # why before-content was withheld
    after_skip: SnapshotSkipReason | None = None  # why after-content was withheld
    provenance: MutationProvenance | None = None  # None → derived from source
    contested: bool = False  # peer claim overlaps but the mutation stays ours
    t_start: float | None = None  # write-interval lower bound (see docstring)
    t_end: float | None = None  # write-interval upper bound
    tool_operation_id: str | None = None  # stable tool occurrence, distinct from provider call_id
    settled: bool = False  # after endpoint is final (see docstring)
    # Restore all contributing sources before replacing or removing this entry.
    move_sources: tuple[str, ...] = ()
    copy_source: str | None = None
    read_inputs: dict[str, str] | None = None
    # Only a matching live output may pass its evidence to another command.
    output_revision: tuple[int, ...] = ()
    after_symlink: bool | None = False
    after_revision: tuple[int, ...] = ()
    after_parent: ParentChain | None = None
    restored_parent: ParentChain | None = None
    restored_endpoint: ShellEndpoint | None = None
    restored_source: ShellEndpoint | None = None
    # File tools publish regular files, even when replacing a symlink
    # whose target text has exactly the same digest as the new file.
    before_symlink: bool = False
    # The original publisher and its unique claim survive snapshots and forks.
    published_claim: str | None = None
    # Shell observations can be inherited even when they have no proven claim.
    inherited: bool = False
    # A failed atomic publication may release only the rollback baseline
    # this attempt introduced. This ownership ends before serialization.
    provisional_snapshot: FileSnapshot | None = field(default=None, repr=False, compare=False)
    # A checkpoint can capture a write before publication. Its missing hash is not a deletion.
    awaiting_after: bool = field(default=False, repr=False, compare=False)

    def __post_init__(self) -> None:
        if self.provenance is None:
            self.provenance = default_provenance(self.source)

    def rollback_endpoint(self, *, period_index: int | None = None, file_tool: bool = False) -> ShellEndpoint:
        """A revision substitutes for withheld bytes or proves a split output, never both."""
        return ShellEndpoint(
            self.after_hash,
            self.after_symlink,
            self.after_skip,
            self.after_revision if self.after_skip else (),
            period_index=period_index,
            output_revision=self.output_revision or (self.after_revision if self.after_hash else ()),
            file_tool=file_tool,
        )

    @property
    def endpoints_match(self) -> bool:
        """Whether both recorded endpoints are identical and no move took place: what the row shows, not proof."""
        return (
            self.old_path is None
            and self.before_hash == self.after_hash
            and (
                self.source in (MutationSource.SHELL, MutationSource.IMPLICIT)
                or self.before_symlink == self.after_symlink
            )
            and self.before_skip is None
            and self.after_skip is None
        )

    @property
    def proves_no_change(self) -> bool:
        """Whether the endpoints match and are final, so rollback may leave the path alone."""
        return self.settled and self.endpoints_match

    @property
    def changed_at(self) -> float | None:
        """Write-interval time for a possible change, absent for rows that show none."""
        return None if self.endpoints_match else self.t_end or self.timestamp

    def to_dict(self) -> dict[str, Any]:
        d: dict[str, Any] = {
            "path": self.path,
            "operation": self.operation.value,
            "source": self.source.value,
            "tool_call_id": self.tool_call_id,
            "timestamp": self.timestamp,
            # Always written — provenance is never "absent" semantically.
            "provenance": self.provenance.value if self.provenance else default_provenance(self.source).value,
        }
        if self.tool_operation_id is not None:
            d["tool_operation_id"] = self.tool_operation_id
        if self.after_parent is not None:
            d["after_parent"] = [list(pair) for pair in self.after_parent]
        if self.restored_parent is not None:
            d["restored_parent"] = [list(pair) for pair in self.restored_parent]
        if self.restored_endpoint is not None:
            d["restored_endpoint"] = [self.restored_endpoint.digest, self.restored_endpoint.is_symlink]
        if self.restored_source is not None:
            d["restored_source"] = [self.restored_source.digest, self.restored_source.is_symlink]
        if self.after_revision:
            d["after_revision"] = list(self.after_revision)
        if self.copy_source:
            d["copy_source"] = self.copy_source
        if self.read_inputs is not None:
            d["read_inputs"] = self.read_inputs
        if self.output_revision:
            d["output_revision"] = list(self.output_revision)
        if self.before_symlink:
            d["before_symlink"] = True
        if self.after_symlink or (
            self.after_symlink is not None and self.source in (MutationSource.SHELL, MutationSource.IMPLICIT)
        ):
            d["after_symlink"] = self.after_symlink
        if self.move_sources:
            d["move_sources"] = list(self.move_sources)
        if self.old_path is not None:
            d["old_path"] = self.old_path
        if self.before_hash is not None:
            d["before_hash"] = self.before_hash
        if self.after_hash is not None:
            d["after_hash"] = self.after_hash
        if self.before_skip is not None:
            d["before_skip"] = self.before_skip.value
        if self.after_skip is not None:
            d["after_skip"] = self.after_skip.value
        if self.inherited:
            d["inherited"] = True
        if self.published_claim:
            d["published_claim"] = self.published_claim
        if self.contested:
            d["contested"] = True
        if self.t_start is not None:
            d["t_start"] = self.t_start
        if self.t_end is not None:
            d["t_end"] = self.t_end
        if self.awaiting_after:
            d["awaiting_after"] = True
        if self.settled:
            d["settled"] = True
        return d

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> FileMutation:
        source = MutationSource(d["source"])
        return cls(
            path=d["path"],
            operation=MutationOp(d["operation"]),
            source=source,
            tool_call_id=d["tool_call_id"],
            tool_operation_id=d.get("tool_operation_id"),
            timestamp=d["timestamp"],
            old_path=d.get("old_path"),
            move_sources=tuple(d.get("move_sources") or ()),
            copy_source=d.get("copy_source"),
            # Legacy input scopes cannot certify individual input versions.
            read_inputs={"": ""} if "input_root" in d else d.get("read_inputs"),
            output_revision=tuple(d.get("output_revision") or ()),
            before_symlink=d.get("before_symlink") is True,
            after_symlink=d.get("after_symlink")
            if source in (MutationSource.SHELL, MutationSource.IMPLICIT)
            else d.get("after_symlink", False),
            after_revision=tuple(d.get("after_revision") or ()),
            after_parent=_recorded_parent(d, "after_parent"),
            restored_parent=_recorded_parent(d, "restored_parent"),
            restored_endpoint=ShellEndpoint(*d["restored_endpoint"]) if d.get("restored_endpoint") else None,
            restored_source=ShellEndpoint(*d["restored_source"]) if d.get("restored_source") else None,
            before_hash=d.get("before_hash"),
            after_hash=d.get("after_hash"),
            before_skip=parse_skip_reason(d.get("before_skip")),
            after_skip=parse_skip_reason(d.get("after_skip")),
            provenance=parse_provenance(d.get("provenance"), source),
            contested=bool(d.get("contested", False)),
            inherited=d.get("inherited") is True,
            published_claim=claim if isinstance(claim := d.get("published_claim"), str) else None,
            t_start=d.get("t_start"),
            t_end=d.get("t_end"),
            awaiting_after=d.get("awaiting_after") is True,
            settled=d.get("settled") is True,
        )


def _encode_mutations(rows: list[FileMutation]) -> list[dict[str, Any]]:
    """Store a shared pipeline input set once per period."""
    first: dict[int, int] = {}
    encoded = []
    for index, row in enumerate(rows):
        data = row.to_dict()
        if row.read_inputs:
            owner = first.setdefault(id(row.read_inputs), index)
            if owner != index:
                del data["read_inputs"]
                data["input_ref"] = owner
        encoded.append(data)
    return encoded


def _decode_mutations(data: list[dict[str, Any]]) -> list[FileMutation]:
    rows: list[FileMutation] = []
    for item in data:
        row = FileMutation.from_dict(item)
        if "input_ref" in item:
            ref = item["input_ref"]
            inputs = rows[ref].read_inputs if type(ref) is int and 0 <= ref < len(rows) else None
            row.read_inputs = inputs or {"": ""}
        rows.append(row)
    return rows


@dataclass
class TurnMutations:
    """All mutations within one agent turn.

    Every turn is recorded even if ``mutations`` is empty, so the
    timeline is continuous and multi-step rollback can enumerate turns.
    """

    turn_id: int
    mutations: list[FileMutation] = field(default_factory=list)
    detection_truncated: bool = False
    limited_roots: list[str] = field(default_factory=list)

    @property
    def period_index(self) -> int:
        """Chat's ledger index follows its durable turn identity."""
        return self.turn_id

    @property
    def scope(self) -> ChatTurnScope:
        return ChatTurnScope(self.turn_id)

    def to_dict(self) -> dict[str, Any]:
        return {
            "turn_id": self.turn_id,
            "mutations": _encode_mutations(self.mutations),
            "detection_truncated": self.detection_truncated,
            **({"limited_roots": self.limited_roots} if self.limited_roots else {}),
        }

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> TurnMutations:
        return cls(
            turn_id=d["turn_id"],
            mutations=_decode_mutations(d.get("mutations", [])),
            detection_truncated=bool(d.get("detection_truncated", False)),
            limited_roots=list(d.get("limited_roots", ()))[:8],
        )


@dataclass
class RunMutations:
    """All node/attempt mutations from one Workflow run.

    ``period_index`` orders the ledger and its snapshots. ``run_id`` is the
    stable identity used by queries, UI selection and rollback requests.
    """

    run_id: str
    period_index: int
    mutations: list[FileMutation] = field(default_factory=list)
    detection_truncated: bool = False
    limited_roots: list[str] = field(default_factory=list)

    @property
    def scope(self) -> WorkflowRunScope:
        return WorkflowRunScope(self.run_id)

    def to_dict(self) -> dict[str, Any]:
        return {
            "run_id": self.run_id,
            "period_index": self.period_index,
            "mutations": _encode_mutations(self.mutations),
            "detection_truncated": self.detection_truncated,
            **({"limited_roots": self.limited_roots} if self.limited_roots else {}),
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> RunMutations:
        run_id, index = data["run_id"], data["period_index"]
        if not isinstance(run_id, str) or not run_id or type(index) is not int or index < 1:
            raise ValueError("Invalid workflow mutation period")
        return cls(
            run_id=run_id,
            period_index=index,
            mutations=_decode_mutations(data.get("mutations", [])),
            detection_truncated=bool(data.get("detection_truncated", False)),
            limited_roots=list(data.get("limited_roots", ()))[:8],
        )


type MutationPeriod = TurnMutations | RunMutations


@dataclass
class MutationLog:
    """One session's ordered mutation periods and their file snapshots.

    Chat and Workflow sessions own distinct ledgers. Snapshots use a neutral
    period index; consumers select periods using typed execution identities.
    """

    periods: list[MutationPeriod] = field(default_factory=list)
    snapshots: dict[str, FileSnapshot] = field(default_factory=dict)
    # Publications accounted for by rollback, both the original writes
    # and the restores themselves. Later forks inherit this boundary.
    reverted_claims: set[str] = field(default_factory=set)

    def require_chat(self) -> None:
        """Reject Turn selectors against a Workflow ledger."""
        if any(not isinstance(period, TurnMutations) for period in self.periods):
            raise TypeError("Workflow mutations must be selected by run_id")

    @property
    def turns(self) -> list[TurnMutations]:
        """Chat-only view; never reinterpret a Run as a Turn."""
        self.require_chat()
        return cast("list[TurnMutations]", self.periods)

    @staticmethod
    def snapshot_key(path: str, period_index: int) -> str:
        """Canonical key for one file's snapshot at the period boundary."""
        return f"{os.path.normpath(os.path.abspath(path))}::{period_index}"
