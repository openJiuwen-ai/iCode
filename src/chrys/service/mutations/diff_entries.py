# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Diff entry data models shared by session change projections."""

from __future__ import annotations

import os
from dataclasses import dataclass, field, replace
from io import BytesIO
from pathlib import PurePath
from typing import Literal

from chrys.foundation.models.mutation_scope import MutationScope
from chrys.foundation.text.encoding import EncodingDetector, decode_bytes
from chrys.service.mutations.projection import (
    MutationPathClassifier,
    is_reserved_mutation_path,
    project_mutation_endpoints,
)
from chrys.service.mutations.store import SnapshotStore
from chrys.service.mutations.types import MutationOp, MutationSource, RollbackExclusionReason, SnapshotSkipReason

CONTENT_OMITTED_BACKUP_REMOVED = RollbackExclusionReason.BACKUP_REMOVED.value


@dataclass(frozen=True)
class DiffContent:
    """Snapshot availability tracks readable bytes, including binary data."""

    before_text: str = ""
    after_text: str = ""
    is_binary: bool = False
    encoding: str = "utf-8"
    available: bool = True
    before_available: bool = True
    after_available: bool = True


def read_diff_content(store: SnapshotStore, before_hash: str | None, after_hash: str | None) -> DiffContent:
    """Decode exactly the same endpoints on every file-change surface."""
    before = store.read_blob(before_hash) if before_hash else None
    after = store.read_blob(after_hash) if after_hash else None
    return decode_diff_content(before_hash, after_hash, before, after)


def decode_diff_content(
    before_hash: str | None, after_hash: str | None, before: bytes | None, after: bytes | None
) -> DiffContent:
    before_available = before_hash is None or before is not None
    after_available = after_hash is None or after is not None
    available = before_available and after_available
    binary = bool(
        (before and EncodingDetector.looks_binary(before)) or (after and EncodingDetector.looks_binary(after))
    )
    encoding = "utf-8"
    sample = after or before
    if sample and not binary:
        encoding = EncodingDetector().detect_stream(BytesIO(sample)).encoding or "utf-8"
    return DiffContent(
        before_text="" if binary or before is None else decode_bytes(before),
        after_text="" if binary or after is None else decode_bytes(after),
        is_binary=binary,
        encoding=encoding,
        available=available,
        before_available=before_available,
        after_available=after_available,
    )


@dataclass
class DiffFileEntry:
    """One changed file to display in the diff viewer."""

    path: str  # absolute path
    rel_path: str  # relative to workspace cwd (for display)
    operation: MutationOp  # CREATE, MODIFY, DELETE, MOVE
    old_path: str | None  # source path for MOVE
    before_text: str  # "" if file didn't exist or binary
    after_text: str  # "" if file was deleted or binary
    is_binary: bool  # True if null bytes detected in content
    encoding: str  # detected encoding of the file content
    bytes_changed: bool = False  # True when before/after snapshot hashes differ
    before_hash: str | None = None
    after_hash: str | None = None
    source: str = ""  # mutation source, e.g. "implicit" for uncertain git-calibrated changes
    # SnapshotSkipReason value ("too_large" / "binary") when the file's
    # content backup was withheld by SnapshotPolicy — the entry is still
    # shown/actionable but has no diff content to render.  "" = content
    # available.
    content_omitted: str = ""
    # True when ``before_text`` was decoded from an available start endpoint
    # (allows cross-turn merge to reuse it even when the end backup is missing).
    # Metadata-only entries leave it false so the merge can fetch the endpoint.
    before_available: bool = field(default=False, compare=False)
    # Folded provenance badges: a peer
    # session also wrote this path / the net change includes window-diff
    # inference.
    contested: bool = False
    inferred: bool = False
    last_changed_at: float = 0.0
    # A numeric pair is known; every other outcome has no numeric payload.
    # Large files are unavailable only to the preview, not the full diff.
    line_count_result: tuple[int, int] | Literal["pending", "unavailable", "large"] = "unavailable"
    before_skip: SnapshotSkipReason | None = None
    after_available: bool = field(default=False, compare=False)
    # Remote hosts supply their own path components. An empty tuple means outside the workspace.
    host_parts: tuple[str, ...] | None = None

    @property
    def workspace_parts(self) -> tuple[str, ...]:
        if self.host_parts is not None:
            return self.host_parts
        return PurePath(self.rel_path).parts if is_within_cwd(self.rel_path) else ()

    @property
    def endpoint_key(self) -> tuple[str | None, str | None, str, str]:
        """Compare list rows with loaded rows, including live text that has no snapshot."""
        return (
            self.before_hash,
            self.after_hash,
            "" if self.before_hash else self.before_text,
            "" if self.after_hash else self.after_text,
        )

    @property
    def line_counts(self) -> tuple[int, int] | None:
        """Expose counts only when the preview has a known result."""
        return self.line_count_result if isinstance(self.line_count_result, tuple) else None


def resolve_diff_entry(entry: DiffFileEntry, store: SnapshotStore | None) -> DiffFileEntry:
    """Read the two recorded endpoints. Live text survives removal of its backup."""
    if entry.content_omitted or entry.is_binary or not (entry.before_hash or entry.after_hash):
        return entry
    content = (
        read_diff_content(store, entry.before_hash, entry.after_hash)
        if store is not None
        else DiffContent(available=False, before_available=False, after_available=False)
    )
    if not content.available and not (
        (entry.before_available or content.before_available or not entry.before_hash)
        and (entry.after_available or content.after_available or not entry.after_hash)
    ):
        if entry.operation is MutationOp.MOVE:
            return entry
        return replace(entry, content_omitted=CONTENT_OMITTED_BACKUP_REMOVED, before_text="", after_text="")
    if content.is_binary:
        return replace(
            entry, is_binary=True, before_text="", after_text="", before_available=False, after_available=False
        )
    return replace(
        entry,
        before_text=content.before_text if entry.before_hash and content.before_available else entry.before_text,
        after_text=content.after_text if entry.after_hash and content.after_available else entry.after_text,
        before_available=True,
        after_available=True,
        encoding=content.encoding,
    )


@dataclass
class DiffLoadResult:
    """Result of loading diff data from a persisted session.

    ``all_entries`` — net session-wide changeset (for the "All" tab).
    Display numbers are 1-based and independent of execution identities.
    ``scopes`` maps each display number (including empty periods) to its real
    Chat Turn or Workflow Run. A rollback selector must use that identity,
    never the displayed ordinal. ``total_periods`` includes empty periods.
    """

    all_entries: list[DiffFileEntry]
    per_period_entries: dict[int, list[DiffFileEntry]]
    total_periods: int
    scopes: dict[int, MutationScope] = field(default_factory=dict)

    @classmethod
    def empty(cls) -> DiffLoadResult:
        return cls(all_entries=[], per_period_entries={}, total_periods=0)


def is_hidden_diff_path(path: str | None) -> bool:
    """Whether *path* lies under the reserved auto-memory directory."""
    return is_reserved_mutation_path(path)


def filter_diff_entry(
    entry: DiffFileEntry,
    *,
    classifier: MutationPathClassifier | None = None,
) -> DiffFileEntry | None:
    """Drop reserved entries while projecting a historical single-row move onto its ordinary endpoint."""
    projected = project_mutation_endpoints(
        entry.path,
        entry.operation,
        entry.old_path,
        before_hash=entry.before_hash,
        before_skip=entry.before_skip,
        classifier=classifier,
    )
    if projected is None:
        return None
    if projected.source_delete:
        return replace(
            entry,
            path=projected.path,
            rel_path=projected.path,
            operation=projected.operation,
            old_path=None,
            before_text="",
            after_text="",
            is_binary=False,
            bytes_changed=True,
            before_hash=None,
            after_hash=None,
            before_skip=None,
            content_omitted="",
            before_available=False,
            line_count_result="unavailable",
        )
    if projected.old_path == entry.old_path and projected.operation is entry.operation:
        return entry
    return replace(entry, old_path=projected.old_path, operation=projected.operation)


def _filter_entry_list(
    entries: list[DiffFileEntry],
    classifier: MutationPathClassifier,
) -> tuple[list[DiffFileEntry], bool]:
    """Filter one entry list, keeping its identity when nothing changed."""
    filtered_entries: list[DiffFileEntry] = []
    changed = False
    for entry in entries:
        filtered = filter_diff_entry(entry, classifier=classifier)
        if filtered is None:
            changed = True
            continue
        changed = changed or filtered is not entry
        filtered_entries.append(filtered)
    return (filtered_entries if changed else entries), changed


def filter_diff_load_result(data: DiffLoadResult) -> DiffLoadResult:
    """Filter persisted entries, dropping empty period keys and preserving unchanged objects."""
    classifier = MutationPathClassifier()
    all_entries, changed = _filter_entry_list(data.all_entries, classifier)
    per_period_entries: dict[int, list[DiffFileEntry]] = {}
    for number, entries in data.per_period_entries.items():
        filtered_entries, entries_changed = _filter_entry_list(entries, classifier)
        changed = changed or entries_changed or not filtered_entries
        if filtered_entries:
            per_period_entries[number] = filtered_entries
    if not changed:
        return data
    return DiffLoadResult(
        all_entries=all_entries,
        per_period_entries=per_period_entries,
        total_periods=data.total_periods,
        scopes=data.scopes,
    )


def entry_has_visible_change(entry: DiffFileEntry) -> bool:
    """Return whether a diff entry should appear in the tree."""
    return entry.bytes_changed or entry.before_text != entry.after_text or entry.operation is MutationOp.MOVE


def merge_mutation_source(current: str, source: str) -> str:
    """Merge mutation provenance while preserving any implicit marker."""
    if current == MutationSource.IMPLICIT.value or source == MutationSource.IMPLICIT.value:
        return MutationSource.IMPLICIT.value
    return source or current


def is_within_cwd(rel_path: str) -> bool:
    """Check if a relative path stays within the CWD (doesn't escape with ..)."""
    return not rel_path.startswith("..") and not os.path.isabs(rel_path)


def entry_display_key(entry: DiffFileEntry) -> str:
    """Key matching where an entry renders in the change-list tree."""
    display_path = entry.rel_path if is_within_cwd(entry.rel_path) else entry.path
    return os.path.normpath(display_path)


def filter_and_dedupe_entries(entries: list[DiffFileEntry]) -> list[DiffFileEntry]:
    """Collapse duplicate tree rows and drop entries with no visible change."""
    latest_by_key: dict[str, DiffFileEntry] = {}
    key_order: list[str] = []
    for entry in entries:
        # Only the host can normalize remote paths. Display labels can collide.
        key = entry.path if entry.host_parts is not None else entry_display_key(entry)
        if key not in latest_by_key:
            key_order.append(key)
            latest_by_key[key] = entry
            continue
        # Builders should already aggregate by file. If an older session
        # or live source still hands us duplicates, the later entry reflects
        # the newest net state for that tree row.  Badges are sticky
        # across the collapse (any contested/inferred row marks the key).
        prev = latest_by_key[key]
        latest_by_key[key] = replace(
            entry,
            source=merge_mutation_source(prev.source, entry.source),
            contested=prev.contested or entry.contested,
            inferred=prev.inferred or entry.inferred,
            last_changed_at=max(prev.last_changed_at, entry.last_changed_at),
        )
    return [latest_by_key[key] for key in key_order if entry_has_visible_change(latest_by_key[key])]
