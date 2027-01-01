# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Read session file changes and combine persisted and in-flight periods."""

from __future__ import annotations

import asyncio
import logging
import os
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, Any, Protocol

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
from chrys.service.mutations.git_state import entry_display_path
from chrys.service.mutations.live_diff import (
    LiveDiffTracker,
    LiveFileMutation,
    build_live_diff_entries,
    merge_live_entries_into_all,
)
from chrys.service.mutations.projection import MutationPathClassifier, project_mutation_endpoints
from chrys.service.mutations.types import FileHashDiff, MutationOp, MutationProvenance

if TYPE_CHECKING:
    from pathlib import Path

    from chrys.service.mutations.store import SnapshotStore
    from chrys.service.mutations.tracker import MutationTracker
    from chrys.service.mutations.types import MutationPeriod
    from chrys.service.state.store import StateStore

logger = logging.getLogger(__name__)


class _WorkflowDiff(Protocol):
    def mutation_snapshot(self, session_id: str) -> dict[str, Any] | None: ...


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

    @property
    def workflows(self) -> _WorkflowDiff: ...

    @property
    def turn_lifecycle_task(self) -> asyncio.Task[None] | None: ...

    @property
    def is_turn_active(self) -> bool: ...

    def was_turn_lifecycle_saved(self, task: asyncio.Task[None]) -> bool: ...


@dataclass(frozen=True)
class CurrentDiffLoad:
    """Keep the disk baseline separate from the live overlay so it can be reused."""

    persisted: DiffLoadResult
    merged: DiffLoadResult


@dataclass(frozen=True)
class DiffRequest:
    """The live overlay and its exact save boundary, captured before the first await."""

    session_id: str
    cwd: str
    _live: dict[str, LiveFileMutation]
    _period: int | None
    _scope: MutationScope | None
    _task: asyncio.Task[None] | None


async def _lifecycle_task_completed_successfully(
    task: asyncio.Task[None],
    *,
    timeout_seconds: float = 1.0,
) -> bool:
    """Bound one lifecycle wait without cancelling it or swallowing caller cancellation."""
    try:
        async with asyncio.timeout(timeout_seconds):
            await asyncio.shield(task)
    except TimeoutError:
        logger.debug("Timed out waiting for captured turn lifecycle; using live diff snapshot")
        return False
    except asyncio.CancelledError:
        waiter = asyncio.current_task()
        if waiter is not None and waiter.cancelling():
            raise
        if not task.cancelled():
            raise
        logger.debug("Captured turn lifecycle was cancelled before final persistence")
        return False
    except Exception:
        logger.debug("Captured turn lifecycle failed before final persistence", exc_info=True)
        return False
    return True


@dataclass(frozen=True)
class DiffSnapshots:
    """Read recorded endpoints in one snapshot namespace, without consulting the working tree."""

    _directory: Path | None

    def resolve(self, entry: DiffFileEntry) -> DiffFileEntry:
        from chrys.service.mutations.store import SnapshotStore

        if entry.content_omitted or entry.is_binary or not (entry.before_hash or entry.after_hash):
            return entry
        if self._directory is None:
            return replace(entry, content_omitted=CONTENT_OMITTED_BACKUP_REMOVED)
        content = read_diff_content(SnapshotStore(self._directory), entry.before_hash, entry.after_hash)
        if not content.available:
            return replace(entry, content_omitted=CONTENT_OMITTED_BACKUP_REMOVED)
        return replace(
            entry,
            before_text=content.before_text if entry.before_hash else entry.before_text,
            after_text=content.after_text if entry.after_hash else entry.after_text,
            before_available=content.before_available,
            is_binary=content.is_binary,
            encoding=content.encoding,
        )


class SessionDiff:
    """Capture live period identity before deferring file reads."""

    def __init__(self, store: StateStore | None, engine: DiffEngine | None = None) -> None:
        self._store = store
        self._engine = engine

    def capture(self, session_id: str, cwd: str, live: LiveDiffTracker | None) -> DiffRequest:
        mutations = live.snapshot_file_mutations() if live else {}
        engine = self._engine
        tracker = engine.mutation_tracker if mutations and engine else None
        period = tracker.current_period if tracker else None
        return DiffRequest(
            session_id,
            cwd,
            mutations,
            len(tracker.get_all_turns()) if tracker else None,
            period.scope if period else None,
            engine.turn_lifecycle_task if mutations and engine else None,
        )

    async def load_current(
        self, request: DiffRequest, *, persisted: DiffLoadResult | None = None, include_content: bool = True
    ) -> CurrentDiffLoad:
        """Recheck a racing final save, never waiting for a replacement turn."""
        if persisted is None:
            await self.refresh()
        engine, task = self._engine, request._task
        # A fresh read sees a completed save even while after-turn hooks are
        # running. A cached baseline may predate that save.
        saved = (
            task is not None
            and engine is not None
            and (persisted is None or task.done())
            and engine.was_turn_lifecycle_saved(task)
        )

        async def read() -> DiffLoadResult:
            return await asyncio.to_thread(self.load, request.session_id, request.cwd, include_content=include_content)

        if persisted is None:
            persisted = await read()
        if (
            task is not None
            and engine is not None
            and not saved
            and (engine.turn_lifecycle_task is not task or not engine.is_turn_active)
        ):
            await _lifecycle_task_completed_successfully(task)
            # Hooks can fail after a durable save. Only the save marker is authoritative.
            saved = engine.was_turn_lifecycle_saved(task)
            if saved:
                persisted = await read()
        merged = await asyncio.to_thread(
            self.merge_live,
            persisted,
            request.cwd,
            request._live,
            request._period,
            saved,
            request._scope,
            request.session_id,
        )
        return CurrentDiffLoad(persisted, merged)

    def workflow(self, session_id: str, cwd: str) -> Callable[[], Awaitable[DiffLoadResult]]:
        """Freeze the selected run before its viewer mounts."""
        snapshot = self._engine.workflows.mutation_snapshot(session_id) if self._engine and session_id else None

        async def load() -> DiffLoadResult:
            if not session_id or self._store is None:
                return DiffLoadResult.empty()
            return await asyncio.to_thread(
                load_diff_entries_by_period, self._store, session_id, cwd, mutations_data=snapshot
            )

        return load

    def snapshots(self, session_id: str) -> DiffSnapshots:
        return DiffSnapshots(self._store.session_dir(session_id) if session_id and self._store else None)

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
        """Capture the session here. Read the locked summary and its snapshots off the event loop."""
        await self.refresh()
        if self._engine is None or (tracker := self._engine.mutation_tracker) is None:
            return []
        cwd = self._engine.workspace_primary_cwd if path is not None else ""
        return await asyncio.to_thread(_read_entries, tracker, turn, path, cwd, max_bytes)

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
    tracker: MutationTracker, turn: int | None, path: str | None, cwd: str, max_bytes: int | None
) -> list[DiffFileEntry]:
    summary = tracker.get_turn_file_summary(turn) if turn is not None else tracker.get_session_file_summary()
    store = tracker.store
    if path is None:
        rows = list(summary.items())
    else:
        # ACP may have resolved the workspace while the client still uses its alias.
        # Prefer recorded names, then resolve only the parent as the tracker does.
        if path not in summary:
            path = os.path.normpath(os.path.join(cwd, path))
            if path not in summary:
                path = entry_display_path(path)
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
        bytes_changed=not diff.is_net_zero or (not standalone and bool(content_omitted)),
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
