# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Read session file changes and combine persisted and in-flight periods."""

from __future__ import annotations

import asyncio
import logging
import os
from dataclasses import replace
from pathlib import Path
from typing import TYPE_CHECKING, Protocol

from chrys.foundation.models.mutation_scope import MutationScope
from chrys.foundation.platform.paths import display_relpath
from chrys.service.mutations.diff_entries import (
    CONTENT_OMITTED_BACKUP_REMOVED,
    DiffContent,
    DiffFileEntry,
    DiffLoadResult,
    entry_has_visible_change,
    filter_diff_load_result,
    read_diff_content,
)
from chrys.service.mutations.diff_entries import (
    merge_mutation_source as _merge_source,
)
from chrys.service.mutations.live_diff import LiveFileMutation, build_live_diff_entries, merge_live_entries_into_all
from chrys.service.mutations.projection import MutationPathClassifier, project_mutation_endpoints
from chrys.service.mutations.types import FileHashDiff, MutationOp, MutationProvenance

if TYPE_CHECKING:
    from chrys.service.mutations.store import SnapshotStore
    from chrys.service.mutations.tracker import MutationTracker
    from chrys.service.mutations.types import MutationPeriod
    from chrys.service.state.store import StateStore

logger = logging.getLogger(__name__)


class DiffEngine(Protocol):
    """Engine state needed to identify a captured live turn."""

    @property
    def mutation_coordinator(self) -> object | None: ...

    @property
    def mutation_tracker(self) -> MutationTracker | None: ...

    @property
    def workspace_primary_cwd(self) -> str: ...

    async def refresh_mutation_attribution(self, *, force: bool = False) -> bool: ...

    def turn_prompt_previews(self) -> dict[int, str]: ...


class SessionDiff:
    """Capture live period identity before deferring file reads."""

    def __init__(self, store: StateStore | None, engine: DiffEngine | None = None) -> None:
        self._store = store
        self._engine = engine

    def live_period(self) -> tuple[int | None, MutationScope | None]:
        tracker = self._engine.mutation_tracker if self._engine is not None else None
        if tracker is None:
            return None, None
        period = tracker.current_period
        return len(tracker.get_all_turns()), period.scope if period is not None else None

    def turn_prompt(self, turn: int) -> str | None:
        return self._engine.turn_prompt_previews().get(turn) if self._engine is not None else None

    async def refresh(self) -> None:
        if self._engine is not None and self._engine.mutation_coordinator is not None:
            try:
                await self._engine.refresh_mutation_attribution()
            except Exception:
                logger.debug("Pre-diff attribution refresh failed", exc_info=True)

    async def entries(
        self, *, path: str | None = None, turn: int | None = None, max_bytes: int | None = None
    ) -> list[DiffFileEntry]:
        """Read net changes for a chat turn or the session. Freeze endpoints before leaving the owning loop."""
        await self.refresh()
        if self._engine is None or (tracker := self._engine.mutation_tracker) is None:
            return []
        summary = tracker.get_turn_file_summary(turn) if turn is not None else tracker.get_session_file_summary()
        cwd = self._engine.workspace_primary_cwd if path is not None else ""
        return await asyncio.to_thread(_read_entries, tracker.store, summary, max_bytes, path, cwd)

    def load(self, session_id: str, cwd: str, *, include_content: bool = True) -> DiffLoadResult:
        """Load persisted entries; async callers run this method in a thread."""

        if session_id and self._store:
            if include_content:
                return load_diff_entries_by_period(self._store, session_id, cwd)
            return load_diff_entries_by_period(self._store, session_id, cwd, include_content=False)
        return DiffLoadResult.empty()

    def merge_live(
        self,
        diff_data: DiffLoadResult,
        cwd: str,
        live_mutations: dict[str, LiveFileMutation],
        live_tracker_turn_count: int | None,
        persistence_finalized: bool,
        live_scope: MutationScope | None = None,
        session_id: str = "",
    ) -> DiffLoadResult:
        """Merge a request-time live snapshot without duplicating a finalized turn."""
        from chrys.service.mutations.store import SnapshotStore
        from chrys.service.state.store import StateStore

        diff_data = filter_diff_load_result(diff_data)

        periods_data = dict(diff_data.per_period_entries)
        scopes = dict(diff_data.scopes)
        live_turn_id: int | None = None
        all_entries = list(diff_data.all_entries)
        live_files = build_live_diff_entries(live_mutations, cwd)
        if not live_files:
            return diff_data
        needs_store = any(entry.content_omitted == CONTENT_OMITTED_BACKUP_REMOVED for entry in all_entries) or any(
            entry.content_omitted == CONTENT_OMITTED_BACKUP_REMOVED for entry in live_files
        )
        state_store = self._store
        blob_store = (
            SnapshotStore(state_store.session_dir(session_id))
            if needs_store and session_id and isinstance(state_store, StateStore)
            else None
        )

        if live_tracker_turn_count is not None:
            if diff_data.total_periods > live_tracker_turn_count:
                # Persistence has advanced beyond the captured live turn, so
                # finalization definitely won the race and its rows are newer.
                return diff_data

            live_turn_id = live_tracker_turn_count
            if diff_data.total_periods == live_tracker_turn_count:
                if persistence_finalized:
                    # Finalization does not increment the tracker count. Disk
                    # rows become authoritative only after the exact captured
                    # run task has completed its save and after-turn hooks.
                    return diff_data
                # Persistence may still contain a coordination checkpoint.
                # Overlay the request-time snapshot while retaining
                # persisted-only paths from that turn.
                periods_data[live_turn_id] = _overlay_live_turn_entries(periods_data.get(live_turn_id, []), live_files)
            else:
                # The tracker count proves persistence ends at an earlier
                # turn. Always add the captured turn, even if it happens to be
                # content-identical to the preceding turn (a valid redo).
                periods_data[live_turn_id] = live_files
            all_entries = merge_live_entries_into_all(
                all_entries,
                live_files,
                live_mutations=live_mutations,
                store=blob_store,
                entries_filtered=True,
            )
        elif not _latest_persisted_turn_matches_live(periods_data, live_files):
            live_turn_id = diff_data.total_periods + 1
            periods_data[live_turn_id] = live_files
            all_entries = merge_live_entries_into_all(
                all_entries,
                live_files,
                live_mutations=live_mutations,
                store=blob_store,
                entries_filtered=True,
            )
        if live_turn_id is not None and live_scope is not None:
            scopes[live_turn_id] = live_scope
        return DiffLoadResult(
            all_entries=all_entries,
            per_period_entries=periods_data,
            total_periods=diff_data.total_periods,
            scopes=scopes,
        )


def _overlay_live_turn_entries(
    persisted_entries: list[DiffFileEntry],
    live_entries: list[DiffFileEntry],
) -> list[DiffFileEntry]:
    """Overlay live content while retaining persisted-only row metadata."""
    by_path = {entry.path: entry for entry in persisted_entries}
    for live_entry in live_entries:
        persisted_entry = by_path.get(live_entry.path)
        if persisted_entry is not None:
            live_entry = replace(
                live_entry,
                old_path=persisted_entry.old_path,
                is_binary=persisted_entry.is_binary,
                encoding=persisted_entry.encoding,
            )
        by_path[live_entry.path] = live_entry
    return sorted(by_path.values(), key=lambda entry: entry.rel_path)


def _latest_persisted_turn_matches_live(
    periods_data: dict[int, list[DiffFileEntry]],
    live_files: list[DiffFileEntry],
) -> bool:
    """Fallback duplicate guard for callers without an engine tracker count."""
    if not periods_data or not live_files:
        return False
    persisted = periods_data[max(periods_data)]
    persisted_keys = {_diff_entry_state_key(entry) for entry in persisted}
    live_keys = {_diff_entry_state_key(entry) for entry in live_files}
    return bool(live_keys) and live_keys <= persisted_keys


def _diff_entry_state_key(entry: DiffFileEntry) -> tuple[object, ...]:
    """Content identity used only to recognize an already-persisted live row."""
    return (
        entry.path,
        entry.operation,
        entry.old_path,
        entry.before_text,
        entry.after_text,
        entry.bytes_changed,
        entry.before_hash,
        entry.after_hash,
        entry.content_omitted,
    )


def visible_summary(
    rows: list[tuple[str, FileHashDiff]], classifier: MutationPathClassifier
) -> list[tuple[str, FileHashDiff]]:
    """A withheld backup must not look like a file creation or deletion."""
    return sorted(
        (path, diff) for path, diff in rows if not diff.content_unavailable and not classifier.is_reserved(path)
    )


def _read_entries(
    store: SnapshotStore, summary: dict[str, FileHashDiff], max_bytes: int | None, path: str | None, cwd: str
) -> list[DiffFileEntry]:
    if path is None:
        rows = list(summary.items())
    else:
        # Match the recorded name first. Resolve only the workspace alias, never the file
        # itself: the entry may have been deleted or replaced since the turn.
        if path not in summary:
            path = os.path.normpath(os.path.join(cwd, path))
            if path not in summary and Path(path).is_relative_to(cwd):
                path = os.path.join(os.path.realpath(cwd), os.path.relpath(path, cwd))
        rows = [(path, summary[path])] if path in summary else []
    visible = visible_summary(rows, MutationPathClassifier())
    if max_bytes is not None:
        # Reject the whole request before decoding any blob. The transport checks the final encoded frame.
        for _, diff in visible:
            max_bytes -= sum(store.blob_size(key) for key in (diff.before, diff.after) if key)
            if max_bytes < 0:
                raise ValueError("Diff exceeds the output limit. Request one path at a time.")
    return [
        _entry(store, path, diff, cwd, net_operation(diff), None, "", 0.0, include_content=True, standalone=True)
        for path, diff in visible
    ]


def net_operation(diff: FileHashDiff) -> MutationOp:
    """A withheld endpoint still exists. A delete followed by a create is a net edit."""
    if not diff.before_exists and diff.after_exists:
        return MutationOp.CREATE
    if diff.before_exists and not diff.after_exists:
        return MutationOp.DELETE
    return MutationOp.MODIFY


def _entry(
    store: SnapshotStore,
    file_path: str,
    diff: FileHashDiff,
    cwd: str,
    op: MutationOp,
    old_path: str | None,
    source: str,
    changed_at: float,
    *,
    include_content: bool,
    standalone: bool = False,
) -> DiffFileEntry:
    content_omitted = ""
    if diff.content_unavailable and op is not MutationOp.MOVE:
        skip = diff.after_skip or diff.before_skip
        content_omitted = skip.value if skip else ""

    content = (
        read_diff_content(store, diff.before, diff.after)
        if include_content
        else DiffContent(available=False, before_available=False)
    )
    if include_content and not content.available and not content_omitted and op is not MutationOp.MOVE:
        content_omitted = CONTENT_OMITTED_BACKUP_REMOVED

    # A standalone diff cannot show half a backup as an insertion or deletion.
    # Period views retain readable endpoints until the live merge is complete.
    if standalone and not content.available:
        content = replace(content, before_text="", after_text="", before_available=False)

    rel = display_relpath(file_path, cwd) if cwd else file_path

    return DiffFileEntry(
        path=file_path,
        rel_path=rel,
        operation=op,
        old_path=old_path,
        before_text=content.before_text,
        after_text=content.after_text,
        is_binary=content.is_binary,
        encoding=content.encoding,
        bytes_changed=diff.before != diff.after if standalone else not diff.is_net_zero or bool(content_omitted),
        before_hash=diff.before,
        after_hash=diff.after,
        before_skip=diff.before_skip,
        source=source,
        content_omitted=content_omitted,
        before_available=content.before_available,
        contested=diff.contested,
        inferred=diff.inferred,
        last_changed_at=changed_at,
    )


def _build_period_entries(
    tracker: MutationTracker, turn: MutationPeriod, cwd: str, *, include_content: bool = True
) -> list[DiffFileEntry]:
    return _build_entries(tracker, cwd, turn, include_content=include_content)


def _build_session_entries(tracker: MutationTracker, cwd: str, *, include_content: bool = True) -> list[DiffFileEntry]:
    return _build_entries(tracker, cwd, None, include_content=include_content)


def _build_entries(
    tracker: MutationTracker, cwd: str, period: MutationPeriod | None, *, include_content: bool
) -> list[DiffFileEntry]:
    """A period shows the last operation. The session shows the net effect across all periods."""
    summary = tracker.get_period_file_summary(period.scope) if period else tracker.get_session_file_summary()
    if not summary:
        return []
    periods = [period] if period else sorted(tracker.get_all_periods(), key=lambda item: item.period_index)
    last_op: dict[str, MutationOp] = {}
    old_paths: dict[str, str | None] = {}
    sources: dict[str, str] = {}
    changed_at: dict[str, float] = {}
    classifier = MutationPathClassifier()
    for item in periods:
        for m in item.mutations:
            # Use the same ownership and path rules as the summary fold.
            if m.provenance is MutationProvenance.FOREIGN:
                continue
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
            path, old = projected.path, projected.old_path
            for endpoint in (path, old) if old else (path,):
                if (change_time := m.changed_at) is not None:
                    changed_at[endpoint] = max(changed_at.get(endpoint, 0.0), change_time)
                sources[endpoint] = _merge_source(sources.get(endpoint, ""), m.source.value)
            if period is not None:
                last_op[path] = projected.operation
                old_paths[path] = old
            elif old or (m.old_path and not projected.source_delete):
                # A subsequent edit retains the original move in the session view.
                old_paths[path] = old

    # Only a period MOVE card represents both paths. Session summaries show each endpoint.
    moved_sources = {
        old for path, old in old_paths.items() if old and path in summary and last_op.get(path) is MutationOp.MOVE
    }
    entries: list[DiffFileEntry] = []
    for path, diff in summary.items():
        if classifier.is_reserved(path) or (path in moved_sources and not diff.after_exists):
            continue
        op = last_op.get(path, MutationOp.MODIFY) if period else net_operation(diff)
        if diff.is_net_zero and not diff.content_unavailable and op is not MutationOp.MOVE:
            continue
        entry = _entry(
            tracker.store,
            path,
            diff,
            cwd,
            op,
            old_paths.get(path),
            sources.get(path, ""),
            changed_at.get(path, 0.0),
            include_content=include_content,
        )
        if entry_has_visible_change(entry):
            entries.append(entry)
    entries.sort(key=lambda e: e.rel_path)
    return entries


def load_diff_entries_by_period(
    state_store: StateStore,
    session_id: str,
    cwd: str,
    *,
    mutations_data: dict | None = None,
    include_content: bool = True,
) -> DiffLoadResult:
    """Build execution-scoped and session-wide diffs from persisted state."""
    import json

    from chrys.service.mutations.store import SnapshotStore
    from chrys.service.mutations.tracker import MutationTracker
    from chrys.service.state.store import SESSION_FILE_NAME

    try:
        path = state_store.session_dir(session_id) / SESSION_FILE_NAME
        if mutations_data is None:
            if not path.exists():
                return DiffLoadResult.empty()
            raw = json.loads(path.read_text(encoding="utf-8"))
            state = raw.get("state", {})
            mutations_data = state.get("chrys_mutations")
        if not mutations_data:
            return DiffLoadResult.empty()

        # ``path`` came from ``state_store._session_file(session_id)``, so
        # ``path.parent`` is already the canonical session folder.  No
        # need to rederive it — which would re-sanitize the id and break
        # for canonical (dashed) UUIDs whose folder name is the 12-char
        # dashless projection, not the raw id.
        tracker = MutationTracker.deserialize(mutations_data, SnapshotStore(path.parent))
    except Exception:
        return DiffLoadResult.empty()

    periods = sorted(tracker.get_all_periods(), key=lambda period: period.period_index)
    entries_by_period: dict[int, list[DiffFileEntry]] = {}
    scopes: dict[int, MutationScope] = {}
    for number, period in enumerate(periods, start=1):
        scopes[number] = period.scope
        entries = (
            _build_period_entries(tracker, period, cwd, include_content=include_content) if period.mutations else []
        )
        if entries:
            entries_by_period[number] = entries

    return DiffLoadResult(
        all_entries=_build_session_entries(tracker, cwd, include_content=include_content),
        per_period_entries=entries_by_period,
        total_periods=len(periods),
        scopes=scopes,
    )
