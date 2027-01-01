# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Open and refresh Diff views on the main screen."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from dataclasses import replace
from typing import TYPE_CHECKING

from chrys.app.tui.screens.main.state import MainScreenServices
from chrys.app.tui.util.diff_comments import DiffComment
from chrys.app.tui.util.diff_content import PreviewCountCache, count_preview_entry
from chrys.app.tui.util.diff_entries import DiffFocus
from chrys.app.tui.util.file_diff import prepare_file_diff
from chrys.foundation.platform import get_platform
from chrys.service.mutations.diff import CurrentDiffLoad, DiffRequest, DiffSnapshots
from chrys.service.mutations.live_diff import (
    LiveDiffOwner,
    LiveDiffTracker,
)

if TYPE_CHECKING:
    from chrys.app.tui.screens.main.ports import DiffView
    from chrys.sdk import SessionDiff
    from chrys.service.mutations.diff_entries import DiffFileEntry, DiffLoadResult

logger = logging.getLogger(__name__)


class DiffController:
    """Open the full-screen diff viewer using persisted and live changes."""

    def __init__(
        self,
        *,
        services: MainScreenServices,
        live_diff: LiveDiffTracker,
        view: DiffView,
        workspace_cwd: Callable[[], str],
        run_generation: Callable[[], int],
        session_generation: Callable[[], int],
    ) -> None:
        self._services = services
        self._live_diff = live_diff
        self._view = view
        self._comments: list[DiffComment] = []
        self._comments_session_id: str | None = None
        self._workspace_cwd = workspace_cwd
        self._run_generation = run_generation
        self._session_generation = session_generation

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
        diffs = self._services.diffs
        request = self._capture_request(diffs)
        generation = self._session_generation()

        async def load_data() -> DiffLoadResult:
            from chrys.service.mutations.diff_entries import DiffLoadResult

            result = await diffs.load_current(request)
            if generation != self._session_generation() or request.session_id != self._view.current_chat_session_id():
                return DiffLoadResult.empty()
            return result.merged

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
            turn_prompt=diffs.turn_prompt,
        )

    def chat_session_changed(self, session_id: str) -> None:
        """Release comments only at a session boundary, preserving send/undo handles."""
        if session_id != self._comments_session_id:
            self._comments.clear()
            self._comments_session_id = session_id

    def _capture_request(self, diffs: SessionDiff) -> DiffRequest:
        session_id = self._view.current_chat_session_id()
        self.chat_session_changed(session_id)
        owner = LiveDiffOwner(session_id, self._session_generation(), self._run_generation())
        live = self._live_diff if self._live_diff.is_owned_by(owner) else None
        return diffs.capture(session_id, self._workspace_cwd(), live)

    async def load_current(
        self, *, persisted: DiffLoadResult | None = None, include_content: bool = True
    ) -> CurrentDiffLoad:
        diffs = self._services.diffs
        return await diffs.load_current(
            self._capture_request(diffs), persisted=persisted, include_content=include_content
        )

    def show_workflow_diff(self, session_id: str, cwd: str) -> None:
        self._view.open_diff_screen(
            {},
            cwd=cwd,
            subtitle_parts=(),
            session_id=session_id,
            all_entries=[],
            load_data=self._services.diffs.workflow(session_id, cwd),
        )

    def snapshots(self, session_id: str) -> DiffSnapshots:
        return self._services.diffs.snapshots(session_id)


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
                snapshots = cache.snapshots
                remember = True
                try:
                    counted = await count_preview_entry(entry, snapshots)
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
                if cache.accept(counted, snapshots, remember=remember) and self._visible():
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
                    entries = await asyncio.to_thread(sorted_preview_entries, result.merged)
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
                self._show(self._counts.fill(entries, self._diff.snapshots(owner[0])))
                self._resume_counts()
        finally:
            self._refreshing = False
