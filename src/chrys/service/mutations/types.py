# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Mutation tracking data types — enums and dataclasses.

These types form the serialization-friendly schema for the mutation log.
All paths stored in these structures are absolute and normalized.
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from enum import Enum, StrEnum
from typing import TYPE_CHECKING, Any, cast

from chrys.foundation.i18n import DisplayJoined, DisplayPath, DisplaySequence, MessageDef, MessageRef, msg
from chrys.foundation.models.mutation_scope import ChatTurnScope, WorkflowRunScope
from chrys.foundation.platform.paths import display_relpath

if TYPE_CHECKING:
    from collections.abc import Iterable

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
_ERROR_REASON = msg("rollback.result.error_reason", fallback="error")
_MORE_SUFFIX = msg("rollback.result.more_suffix", fallback=" (+{extra_count} more)")
ROLLBACK_WARNING_NOTE = msg("rollback.warning_note", fallback="⚠ {message}")
_EXCLUSION_UNRESTORABLE = msg(
    "rollback.exclusion.unrestorable",
    fallback="no restorable backup",
)
_EXCLUSION_MOVE_POISONED = msg(
    "rollback.exclusion.move_poisoned",
    fallback="move source unrecoverable",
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
    MOVE_POISONED = "move_poisoned"  # move-atomicity conservation
    BACKUP_REMOVED = "backup_removed"  # a backup in the rollback window is missing or unreadable
    FOREIGN = "foreign"  # change attributed to a peer session
    CONTESTED = "contested"  # local + peer writes on the same path
    PEER_MODIFIED_SINCE = "peer_modified_since"  # peer claim newer than our last mutation


_EXCLUSION_LABELS: dict[RollbackExclusionReason, MessageDef] = {
    RollbackExclusionReason.UNRESTORABLE: _EXCLUSION_UNRESTORABLE,
    RollbackExclusionReason.MOVE_POISONED: _EXCLUSION_MOVE_POISONED,
    RollbackExclusionReason.BACKUP_REMOVED: _EXCLUSION_BACKUP_REMOVED,
    RollbackExclusionReason.FOREIGN: _EXCLUSION_FOREIGN,
    RollbackExclusionReason.CONTESTED: _EXCLUSION_CONTESTED,
    RollbackExclusionReason.PEER_MODIFIED_SINCE: _EXCLUSION_PEER_MODIFIED_SINCE,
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


def rollback_file_result_messages(result: RollbackResult, cwd: str) -> list[MessageRef]:
    """Summarize the same file outcomes after either a successful or a failed restart."""
    results, exclusions = result.restore_results, result.exclusions
    warnings = [w for w in result.warnings if not isinstance(w, RollbackFileWarning)]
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
                    reason=result.reason or _ERROR_REASON.bind(),
                )
                for result in failed[:_ROLLBACK_PREVIEW_LIMIT]
            )
            lines.append(
                _FAILED_PREVIEW.bind(
                    preview=DisplayJoined(preview, "; "),
                    suffix=_rollback_more_suffix(len(failed)),
                )
            )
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


@dataclass(frozen=True)
class RollbackMove:
    """Possible move endpoints within one tool operation."""

    sources: set[str] = field(default_factory=set)
    destinations: set[str] = field(default_factory=set)


class MoveDependencies:
    """Follow each move once, even when a destination was vacated first."""

    def __init__(self, moves: list[RollbackMove], *, reverse: bool = False) -> None:
        self._by_path: dict[str, list[int]] = {}
        self._targets: dict[int, set[str]] = {}
        for index, move in enumerate(moves):
            self._targets[index] = move.sources if reverse else move.destinations
            for path in move.destinations if reverse else move.sources:
                self._by_path.setdefault(path, []).append(index)

    def follow(self, paths: Iterable[str]) -> set[str]:
        """Consume reachable edges and return the newly reached endpoints."""
        reached: set[str] = set()
        pending = list(paths)
        while pending:
            for index in self._by_path.pop(pending.pop(), ()):
                if targets := self._targets.pop(index, None):
                    pending.extend(targets - reached)
                    reached.update(targets)
        return reached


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
    moves: list[RollbackMove] = field(default_factory=list)

    def path_for(self, path: str) -> str:
        """The spelling shared by preview, peer checks and restoration in this window."""
        return self.aliases.get(path, path)

    def selected_entries(self, only_paths: set[str] | None) -> list[tuple[str, FileSnapshot]]:
        """A selection may use any recorded spelling for a planned entry."""
        if only_paths is None:
            return self.entries
        selected = {self.path_for(path) for path in only_paths}
        return [(path, snap) for path, snap in self.entries if path in selected]

    @property
    def paths(self) -> set[str]:
        """Paths the plan will act on."""
        return {path for path, _snap in self.entries}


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
    independent_edit: bool = False  # explicit edit outside the command's move operands
    # A scanner MOVE has separate rows for both endpoints. Unlike old_path,
    # this link is only for rollback and never attributes both rows to one writer.
    move_origin: str | None = None

    def __post_init__(self) -> None:
        if self.provenance is None:
            self.provenance = default_provenance(self.source)

    @property
    def endpoints_match(self) -> bool:
        """Whether both recorded endpoints are identical and no move took place: what the row shows, not proof."""
        return (
            self.old_path is None
            and self.before_hash == self.after_hash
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
        if self.contested:
            d["contested"] = True
        if self.t_start is not None:
            d["t_start"] = self.t_start
        if self.t_end is not None:
            d["t_end"] = self.t_end
        if self.settled:
            d["settled"] = True
        if self.independent_edit:
            d["independent_edit"] = True
        if self.move_origin is not None:
            d["move_origin"] = self.move_origin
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
            before_hash=d.get("before_hash"),
            after_hash=d.get("after_hash"),
            before_skip=parse_skip_reason(d.get("before_skip")),
            after_skip=parse_skip_reason(d.get("after_skip")),
            provenance=parse_provenance(d.get("provenance"), source),
            contested=bool(d.get("contested", False)),
            t_start=d.get("t_start"),
            t_end=d.get("t_end"),
            settled=d.get("settled") is True,
            independent_edit=d.get("independent_edit") is True,
            move_origin=d.get("move_origin"),
        )


@dataclass
class TurnMutations:
    """All mutations within one agent turn.

    Every turn is recorded even if ``mutations`` is empty, so the
    timeline is continuous and multi-step rollback can enumerate turns.
    """

    turn_id: int
    mutations: list[FileMutation] = field(default_factory=list)
    detection_truncated: bool = False
    protected_move_destinations: dict[str, int] = field(default_factory=dict)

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
            **_protected_moves(self.protected_move_destinations),
            "mutations": [m.to_dict() for m in self.mutations],
            "detection_truncated": self.detection_truncated,
        }

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> TurnMutations:
        return cls(
            turn_id=d["turn_id"],
            protected_move_destinations=_read_protected_moves(d),
            mutations=[FileMutation.from_dict(m) for m in d.get("mutations", [])],
            detection_truncated=bool(d.get("detection_truncated", False)),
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
    protected_move_destinations: dict[str, int] = field(default_factory=dict)

    @property
    def scope(self) -> WorkflowRunScope:
        return WorkflowRunScope(self.run_id)

    def to_dict(self) -> dict[str, Any]:
        return {
            "run_id": self.run_id,
            "period_index": self.period_index,
            **_protected_moves(self.protected_move_destinations),
            "mutations": [mutation.to_dict() for mutation in self.mutations],
            "detection_truncated": self.detection_truncated,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> RunMutations:
        run_id, index = data["run_id"], data["period_index"]
        if not isinstance(run_id, str) or not run_id or type(index) is not int or index < 1:
            raise ValueError("Invalid workflow mutation period")
        return cls(
            run_id=run_id,
            period_index=index,
            protected_move_destinations=_read_protected_moves(data),
            mutations=[FileMutation.from_dict(item) for item in data.get("mutations", [])],
            detection_truncated=bool(data.get("detection_truncated", False)),
        )


type MutationPeriod = TurnMutations | RunMutations


def _protected_moves(paths: dict[str, int]) -> dict[str, dict[str, int]]:
    """Each unpaired destination starts protecting later moves at a row boundary."""
    return {"protected_move_destinations": paths.copy()} if paths else {}


def _read_protected_moves(data: dict[str, Any]) -> dict[str, int]:
    paths = data.get("protected_move_destinations", {})
    if isinstance(paths, list):
        return dict.fromkeys(paths, 0)
    return dict(paths)


@dataclass
class MutationLog:
    """One session's ordered mutation periods and their file snapshots.

    Chat and Workflow sessions own distinct ledgers. Snapshots use a neutral
    period index; consumers select periods using typed execution identities.
    """

    periods: list[MutationPeriod] = field(default_factory=list)
    snapshots: dict[str, FileSnapshot] = field(default_factory=dict)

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
