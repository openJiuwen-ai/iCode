# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Open and refresh Diff views on the main screen."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING

from chrys.app.tui.screens.main.state import MainScreenServices
from chrys.app.tui.util.diff_comments import DiffComment
from chrys.app.tui.util.diff_content import PreviewCountCache, count_preview_entry
from chrys.app.tui.util.diff_entries import DiffFocus
from chrys.app.tui.util.file_diff import prepare_file_diff
from chrys.foundation.models.mutation_scope import MutationScope
from chrys.foundation.platform import get_platform
from chrys.sdk import SessionDiff
from chrys.service.mutations.live_diff import (
    LiveDiffOwner,
    LiveDiffTracker,
    LiveFileMutation,
)

if TYPE_CHECKING:
    from pathlib import Path

    from chrys.app.tui.screens.main.ports import DiffView
    from chrys.service.mutations.diff_entries import DiffFileEntry, DiffLoadResult

logger = logging.getLogger(__name__)

_LIFECYCLE_WAIT_TIMEOUT_SECONDS = 1.0


@dataclass(frozen=True)
class DiffRequest:
    """One request-time snapshot shared by the modal and sidebar loader."""

    diffs: SessionDiff
    cwd: str
    session_id: str
    live_mutations: dict[str, LiveFileMutation]
    live_tracker_turn_count: int | None
    live_scope: MutationScope | None
    live_run_generation: int | None
    lifecycle_task: asyncio.Task[None] | None


@dataclass(frozen=True)
class CurrentDiffLoad:
    """The disk baseline and its live overlay; only an accepted result may be cached."""

    persisted: DiffLoadResult
    merged: DiffLoadResult


class DiffController:
    """Open the full-screen diff viewer using persisted and live changes."""

    def __init__(
        self,
        *,
        services: MainScreenServices,
        live_diff: LiveDiffTracker,
        view: DiffView,
        workspace_cwd: Callable[[], str],
        is_agent_running: Callable[[], bool],
        run_generation: Callable[[], int],
        session_generation: Callable[[], int],
        turn_lifecycle_task: Callable[[], asyncio.Task[None] | None] | None = None,
        turn_lifecycle_saved: Callable[[asyncio.Task[None]], bool] | None = None,
    ) -> None:
        self._services = services
        self._live_diff = live_diff
        self._view = view
        self._comments: list[DiffComment] = []
        self._comments_session_id: str | None = None
        self._workspace_cwd = workspace_cwd
        self._is_agent_running = is_agent_running
        self._run_generation = run_generation
        self._session_generation = session_generation
        self._turn_lifecycle_task = turn_lifecycle_task or (lambda: None)
        self._turn_lifecycle_saved = turn_lifecycle_saved or (lambda _task: False)

    def show_file_diff(self, argument: str) -> bool:
        load = prepare_file_diff(argument, self._services.diffs.entries)
        if load is None:
            return False
        session_id = self._view.current_chat_session_id()
        generation = self._session_generation()

        def current() -> bool:
            return generation == self._session_generation() and session_id == self._view.current_chat_session_id()

        async def load_data() -> DiffLoadResult:
            from chrys.service.mutations.diff_entries import DiffLoadResult

            if not current():
                return DiffLoadResult.empty()
            result = await load()
            return result if current() else DiffLoadResult.empty()

        self._view.open_diff_screen(
            {}, cwd=self._workspace_cwd(), subtitle_parts=(), session_id=session_id, all_entries=[], load_data=load_data
        )
        return True

    def show_diff(self, *, focus: DiffFocus | None = None) -> None:
        """Push the loading shell before reading persisted or live changes."""
        request = self._capture_request()

        async def load_data() -> DiffLoadResult:
            return (await self.load_current(request=request)).merged

        diffs = request.diffs

        def turn_prompt(turn: int) -> str | None:
            # Read when a comment is added, so a turn that ended after the Diff opened is named too. The history
            # numbers turns as the change log the Diff tabs come from does: both count every turn and drop the same.
            return diffs.turn_prompt(turn)

        platform_label = get_platform().display_label
        self._view.open_diff_screen(
            {},
            cwd=request.cwd,
            subtitle_parts=(platform_label,) if platform_label else (),
            session_id=request.session_id,
            all_entries=[],
            load_data=load_data,
            focus=focus,
            draft=self._view.diff_draft(),
            comments=self._comments,
            turn_prompt=turn_prompt,
        )

    def chat_session_changed(self, session_id: str) -> None:
        """Release comments only at a session boundary, preserving send/undo handles."""
        if session_id != self._comments_session_id:
            self._comments.clear()
            self._comments_session_id = session_id

    def _capture_request(self) -> DiffRequest:
        diffs = self._services.diffs
        cwd = self._workspace_cwd()
        session_id = self._view.current_chat_session_id()
        self.chat_session_changed(session_id)
        live_mutations: dict[str, LiveFileMutation] = {}
        live_tracker_turn_count: int | None = None
        live_scope: MutationScope | None = None
        live_run_generation: int | None = None
        captured_lifecycle_task: asyncio.Task[None] | None = None
        request_owner = LiveDiffOwner(
            session_id=session_id,
            session_generation=self._session_generation(),
            run_generation=self._run_generation(),
        )
        if self._live_diff.has_live_entries() and self._live_diff.is_owned_by(request_owner):
            # Capture one coherent request-time view. The generation token
            # later distinguishes finalization and a next-run reset without
            # rereading this mutable tracker after the deferred disk load.
            live_mutations = self._live_diff.snapshot_file_mutations()
            live_run_generation = self._run_generation()
            captured_lifecycle_task = self._turn_lifecycle_task()
            live_tracker_turn_count, live_scope = diffs.live_period()

        return DiffRequest(
            diffs,
            cwd,
            session_id,
            live_mutations,
            live_tracker_turn_count,
            live_scope,
            live_run_generation,
            captured_lifecycle_task,
        )

    async def load_current(
        self,
        *,
        request: DiffRequest | None = None,
        persisted: DiffLoadResult | None = None,
        include_content: bool = True,
    ) -> CurrentDiffLoad:
        """Load the current session, or merge a cached disk result with a fresh live snapshot."""
        request = request or self._capture_request()
        diffs, cwd, session_id = request.diffs, request.cwd, request.session_id
        live_mutations = request.live_mutations
        live_tracker_turn_count = request.live_tracker_turn_count
        live_scope = request.live_scope
        live_run_generation = request.live_run_generation
        captured_lifecycle_task = request.lifecycle_task
        if persisted is None:
            await diffs.refresh()
        # A save already completed before the read cannot race that read.
        # Keep cached-only refreshes in memory after the turn has finished.
        persistence_finalized = (
            captured_lifecycle_task is not None
            and captured_lifecycle_task.done()
            and self._turn_lifecycle_saved(captured_lifecycle_task)
        )
        diff_data = (
            persisted
            if persisted is not None
            else await asyncio.to_thread(diffs.load, session_id, cwd, include_content=include_content)
        )
        live_turn_still_active = (
            live_run_generation is not None
            and self._is_agent_running()
            and self._run_generation() == live_run_generation
        )
        if captured_lifecycle_task is not None and not live_turn_still_active and not persistence_finalized:
            await _lifecycle_task_completed_successfully(captured_lifecycle_task)
            # The exact task's successful final save is the authority
            # boundary. After-turn hooks may fail after the durable write;
            # that must not make an older live snapshot override disk.
            persistence_finalized = self._turn_lifecycle_saved(captured_lifecycle_task)
            if persistence_finalized:
                # The first read may have raced the exact task's final
                # save. Re-read after observing its save outcome.
                diff_data = await asyncio.to_thread(diffs.load, session_id, cwd, include_content=include_content)
        merged = await asyncio.to_thread(
            diffs.merge_live,
            diff_data,
            cwd,
            live_mutations,
            live_tracker_turn_count,
            persistence_finalized,
            live_scope,
            session_id,
        )
        return CurrentDiffLoad(persisted=diff_data, merged=merged)

    def show_workflow_diff(self, session_id: str, cwd: str) -> None:
        """Read one workflow ledger, including a stable snapshot of its active run."""
        from chrys.app.tui.screens.diff import DiffLoadResult
        from chrys.service.mutations.diff import load_diff_entries_by_period

        provider = self._services.engine_provider
        snapshot = provider().workflows.mutation_snapshot(session_id) if provider is not None and session_id else None
        store = self._services.state_store

        async def load_data() -> DiffLoadResult:
            if store is None or not session_id:
                return DiffLoadResult.empty()
            return await asyncio.to_thread(load_diff_entries_by_period, store, session_id, cwd, mutations_data=snapshot)

        self._view.open_diff_screen(
            {},
            cwd=cwd,
            subtitle_parts=(),
            session_id=session_id,
            all_entries=[],
            load_data=load_data,
        )

    def preview_entries(self, data: DiffLoadResult, session_id: str) -> tuple[DiffFileEntry, ...]:
        """Sort metadata off the UI thread, without waiting for line counts."""
        return sorted_preview_entries(data)

    def preview_directory(self, session_id: str) -> Path | None:
        """Snapshot namespace captured along with the current preview entries."""
        store = self._services.state_store
        return store.session_dir(session_id) if store is not None and session_id else None


async def _lifecycle_task_completed_successfully(
    task: asyncio.Task[None],
    *,
    timeout_seconds: float = _LIFECYCLE_WAIT_TIMEOUT_SECONDS,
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


def sorted_preview_entries(data: DiffLoadResult) -> tuple[DiffFileEntry, ...]:
    """Newest observed change first, with a stable display-path tie break."""
    from chrys.app.tui.util.diff_labels import entry_display_key, filter_and_dedupe_entries

    return tuple(
        sorted(
            filter_and_dedupe_entries(data.all_entries),
            key=lambda entry: (-entry.last_changed_at, entry_display_key(entry)),
        )
    )


class DiffPreviewController:
    """Coalesce refreshes and publish serial progress while the current owner stays valid."""

    def __init__(
        self,
        *,
        diff: DiffController,
        owner: Callable[[], tuple[str, int, str]],
        visible: Callable[[], bool],
        show: Callable[[tuple[DiffFileEntry, ...]], None],
        start_worker: Callable[[Callable[[], Awaitable[object]]], object],
    ) -> None:
        self._diff = diff
        self._owner = owner
        self._visible = visible
        self._show = show
        self._start_worker = start_worker
        self._cached: DiffLoadResult | None = None
        self._cached_owner: tuple[str, int, str] | None = None
        self._seq = 0
        self._reread_seq = 0
        self._reread_needed = True
        self._stale = True
        self._refreshing = False
        self._counts = PreviewCountCache()
        self._counting = False

    def request_refresh(self, *, reread: bool = False) -> None:
        owner = self._owner()
        if owner != self._cached_owner:
            previous = self._cached_owner
            self._cached = None
            self._cached_owner = owner
            self._counts = PreviewCountCache()
            self._reread_needed = True
            if previous is None or (previous[0], previous[2]) != (owner[0], owner[2]):
                self._show(())
        if reread:
            self._reread_seq += 1
        self._reread_needed |= reread
        self._seq += 1
        self._stale = True
        self.screen_resumed()

    def screen_resumed(self) -> None:
        """Resume deferred work when Chat is visible, including after an overlay."""
        if self._owner() != self._cached_owner:
            self.request_refresh(reread=True)
            return
        if self._stale and not self._refreshing and self._visible():
            self._refreshing = True
            self._start_worker(self._refresh)
        elif not self._stale and self._visible() and self._counts.entries:
            self._show(self._counts.entries)
        self._resume_counts()

    def _resume_counts(self) -> None:
        if not self._counting and self._visible() and self._counts.next_pending() is not None:
            self._counting = True
            self._start_worker(self._count)

    async def _count(self) -> None:
        """One independent worker follows the latest list after every file."""
        try:
            while self._visible():
                cache, owner = self._counts, self._cached_owner
                entry = cache.next_pending()
                if entry is None:
                    return
                directory = cache.directory
                remember = True
                try:
                    counted = await count_preview_entry(entry, directory)
                except Exception:
                    logger.debug("Unable to count sidebar file changes", exc_info=True)
                    counted = replace(entry, line_count_result="unavailable")
                    # A failed file must not hold up other rows. Retry transient
                    # errors on the next list refresh, without another state.
                    remember = False
                if cache is not self._counts:
                    continue
                if owner != self._owner():
                    # The session moved on before its event arrived: refetch
                    # for the new owner, whose refresh resumes counting.
                    self.request_refresh(reread=True)
                    return
                if cache.accept(counted, directory, remember=remember) and self._visible():
                    self._show(cache.entries)
        finally:
            self._counting = False

    async def _refresh(self) -> None:
        try:
            while self._stale and self._visible():
                if self._owner() != self._cached_owner:
                    self.request_refresh(reread=True)
                seq, owner = self._seq, self._owner()
                reread, reread_seq = self._reread_needed, self._reread_seq
                try:
                    result = await self._diff.load_current(
                        persisted=None if reread else self._cached, include_content=False
                    )
                    entries = await asyncio.to_thread(self._diff.preview_entries, result.merged, owner[0])
                except Exception:
                    logger.debug("Unable to refresh sidebar file changes", exc_info=True)
                    if seq == self._seq:
                        self._stale = False
                        return
                    continue
                if owner != self._owner():
                    continue
                if not self._visible():
                    return
                self._cached = result.persisted
                self._cached_owner = owner
                if reread and reread_seq == self._reread_seq:
                    self._reread_needed = False
                # One worker computes serially: even with newer requests pending,
                # this result advances the display. Only an owner change invalidates it.
                self._stale = seq != self._seq
                self._show(self._counts.fill(entries, self._diff.preview_directory(owner[0])))
                self._resume_counts()
        finally:
            self._refreshing = False
