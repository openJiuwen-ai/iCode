# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Engine-internal companion module for rollback orchestration.

Pure rollback-file helpers live in :mod:`chrys.service.mutations.snapshot_files`.
This module owns the engine-facing workflow: validate the requested
target, optionally revert file mutations, promote a saved snapshot, and
reload the session while suppressing stale in-memory saves.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from time import time
from typing import TYPE_CHECKING, Any
from uuid import uuid4

from chrys.foundation import guard
from chrys.foundation.config.errors import config_error_display
from chrys.foundation.events.types import Error, RollbackResult, SessionRestore, UserRollback, Warning
from chrys.foundation.i18n import DisplayBlock, DisplayJoined, DisplayPath, MessageRef, msg
from chrys.foundation.models.plugins import MANAGED_PLUGIN_HISTORY_KEY
from chrys.foundation.models.session_surface import SessionSurface
from chrys.foundation.util.async_tasks import await_task_quiescence
from chrys.foundation.util.lock import FileLock
from chrys.foundation.util.once_close import finish_close
from chrys.orchestration.engine.session_lifecycle import SESSION_RESTART_FAILED
from chrys.orchestration.engine.state.machine import EngineState
from chrys.orchestration.engine.transitions import (
    current_transition,
    transition_complete,
    transition_exception,
    transition_rollback,
)
from chrys.service.mutations.git_state import canonical_path, entry_path
from chrys.service.mutations.restore_view import RollbackFiles
from chrys.service.mutations.rollback_entries import render_plan_entries
from chrys.service.mutations.rollback_preview import FileEvidence, RollbackPreview, peer_check, preview_plan
from chrys.service.mutations.snapshot_files import (
    intermediate_rollback_notices,
    read_rollback_snapshot,
    rollback_snapshot_for_target,
    rollback_snapshot_paths,
    snapshot_target,
    snapshot_target_turn,
    snapshot_target_turns,
    write_rollback_snapshot,
)
from chrys.service.mutations.snapshot_files import (
    turn_prompt_previews as collect_turn_prompt_previews,
)
from chrys.service.mutations.store import SwapCleanup
from chrys.service.mutations.types import (
    RollbackFileWarning,
    recovery_notices,
    rollback_file_result_messages,
)
from chrys.service.mutations.workspace_changes import (
    RETAINED_CHANGES_FALLBACK_NOTICE,
    format_partial_revert_notice,
    format_retained_changes_notice,
)
from chrys.service.state._session_files import _atomic_write_text as write_checkpoint
from chrys.service.state.store import SESSION_BACKUP_FILE_NAME, SESSION_RECOVERY_FILE_NAME, recorded_surface
from chrys.service.trajectory.state import turn_records
from chrys.service.workspaces.paths import MissingWorkspacePrimary

if TYPE_CHECKING:
    from chrys.foundation.config.settings_store import SettingsHandle
    from chrys.foundation.events.bus import EventBus
    from chrys.orchestration.engine.run.turn_state import TurnRuntimeState
    from chrys.orchestration.engine.session_lifecycle import SessionLifecycle
    from chrys.orchestration.engine.state.active_session import ActiveSession
    from chrys.orchestration.engine.state.current_agent import CurrentAgent
    from chrys.orchestration.engine.state.lifecycle_permits import LifecyclePermits
    from chrys.orchestration.engine.state.machine import EngineStateMachine
    from chrys.orchestration.engine.state.session_writer import SessionWriter
    from chrys.orchestration.engine.trajectory import TrajectoryRecorder
    from chrys.service.mutations.diff_entries import DiffFileEntry
    from chrys.service.mutations.snapshot_files import RollbackSnapshot
    from chrys.service.mutations.store import SnapshotStore
    from chrys.service.mutations.tracker import MutationTracker
    from chrys.service.mutations.types import FileSnapshot, RollbackPlan, RollbackSelection
    from chrys.service.mutations.workspace_changes import RollbackReminders, WorkspaceChangeTracker
    from chrys.service.session.history import SessionHistoryManager
    from chrys.service.state.store import StateStore


logger = logging.getLogger(__name__)

_ROLLBACK_PRIMARY_MISSING = msg(
    "workspaces.rollback_primary_missing",
    fallback=(
        "The primary folder of workspace “{name}”, {path}, no longer exists. Restore the folder at its original path before "
        "rolling back, or reopen the session in another folder to leave the workspace."
    ),
)

_ROLLBACK_NO_SESSION = msg(
    "rollback.no_session",
    fallback="No active session to discard turns from.",
)
_ROLLBACK_CONVERSATION_CHANGED = msg(
    "rollback.conversation_changed",
    fallback="Discard cancelled because the conversation changed after the picker was loaded.",
)
_ROLLBACK_CONVERSATION_ADVANCED = msg(
    "rollback.conversation_advanced",
    fallback="Discard cancelled because the conversation advanced from turn {expected_turn} to turn {current_turn}.",
)
_ROLLBACK_PREVIEW_CHANGED = msg(
    "rollback.preview_changed",
    fallback="The discard preview is no longer valid. Reopen the picker and review the files before confirming.",
)
_ROLLBACK_RUNTIME_CHANGED = msg(
    "rollback.runtime_changed",
    fallback="Discard cancelled because the workspace or runtime changed after the picker was loaded.",
)
_ROLLBACK_RELATIVE_TURNS_INVALID = msg(
    "rollback.relative_turns_invalid",
    fallback="relative_turns must be positive.",
)
_ROLLBACK_TURNS_UNAVAILABLE = msg(
    "rollback.turns_unavailable",
    fallback="Cannot discard {requested_turns} turns; the session currently has {current_turns}.",
)
_ROLLBACK_TARGET_TURN_INVALID = msg(
    "rollback.target_turn_invalid",
    fallback="target_turn must be >= 0.",
)
_ROLLBACK_TURN_UNAVAILABLE = msg(
    "rollback.turn_unavailable",
    fallback="Cannot discard turns after turn {target_turn}; available targets: {available}",
)
_ROLLBACK_RESET_FAILED = msg(
    "rollback.reset_failed",
    fallback="Could not discard all turns because the session state is busy.",
)
_ROLLBACK_SNAPSHOT_MISSING = msg(
    "rollback.snapshot_missing",
    fallback="Snapshot for turn {target_turn} is missing.",
)
_ROLLBACK_SWAP_LOCKED = msg(
    "rollback.swap_locked",
    fallback="Timed out waiting for session lock: {detail}",
    multiline=True,
)
_ROLLBACK_SWAP_FAILED = msg(
    "rollback.swap_failed",
    fallback="Failed to restore snapshot: {detail}",
    multiline=True,
)
_ROLLBACK_FILE_RESULTS = msg(
    "rollback.file_results",
    fallback="File restoration results:\n{detail}",
    multiline=True,
)
_ROLLBACK_FINISH_FAILED = msg(
    "rollback.finish_failed",
    fallback="Rollback reached the target, but finishing it failed:\n{detail}",
    multiline=True,
)
_ROLLBACK_SESSION_CHANGED = msg(
    "rollback.session_changed",
    fallback="Discard cancelled because the active session changed.",
)
_ROLLBACK_BACKUP_REMOVED = msg(
    "rollback.backup_removed",
    fallback=(
        "The rollback range includes missing or unreadable backups, so files cannot be restored automatically. "
        "First roll back newer turns with intact backups, or discard only the conversation."
    ),
)
_ROLLBACK_REFUSED = msg(
    "rollback.refused",
    fallback="Cannot discard turns in state {state}.",
)


@dataclass(slots=True)
class _RollbackLockLease:
    """Idempotent owner for a pre-commit rollback write lock."""

    lock: FileLock | None = None

    @property
    def held(self) -> bool:
        """Return whether the lease still owns its lock."""
        return self.lock is not None

    def release(self) -> None:
        """Release the lock once, tolerating defensive cleanup paths."""
        lock = self.lock
        self.lock = None
        if lock is not None:
            lock.release()


def _forget_recovery(result: RollbackResult, directory: Path) -> None:
    """Keep ACP warnings and TUI paths aligned with the copies still on disk."""
    for warning in recovery_notices([], str(directory)):
        result.warnings.remove(warning)
    if result.recovery_path == str(directory):
        result.recovery_path = result.swap_recovery_path
    result.swap_recovery_path = ""


@dataclass(frozen=True, slots=True)
class _SelectionWork:
    """Plan selection and output protection computed off the event loop."""

    recovery_group: list[FileSnapshot]
    guarded: list[FileSnapshot]
    swap_group: list[FileSnapshot]
    paths: set[str]
    untouched_paths: list[str]
    selected: set[str]


def _prepare_selection_work(plan: RollbackPlan, only_paths: set[str] | None) -> _SelectionWork:
    """Select the plan's targets and protect displaced outputs in one worker call."""
    selection: RollbackSelection = plan.select(only_paths)
    outputs, source_backups = selection.output_protection()
    recovery_group = [*plan.recovery_snapshots, *outputs]
    guarded = selection.guarded_backups()
    protected = {(snapshot.path, snapshot.content_hash): snapshot for snapshot in guarded}
    for sources in source_backups.values():
        for source in sources:
            protected.setdefault((source.path, source.content_hash), source)
    paths = plan.paths
    return _SelectionWork(
        recovery_group=recovery_group,
        guarded=guarded,
        swap_group=list(protected.values()),
        paths=paths,
        untouched_paths=sorted(paths),
        selected=selection.targets,
    )


async def _stage_recovery(
    store: SnapshotStore,
    group: list[FileSnapshot],
    contents: dict[str, bytes],
    result: RollbackResult,
    pending: contextlib.ExitStack,
) -> Path:
    """Withdraw a provisional recovery notice only when cleanup removes its copies."""
    export = asyncio.get_running_loop().run_in_executor(None, store.preserve_swap, group, contents)
    try:
        directory = await asyncio.shield(export)
    except asyncio.CancelledError:

        def discard_cancelled(done: asyncio.Future[Path]) -> None:
            if not done.cancelled() and done.exception() is None:
                store.clear_swap(done.result(), len(group))

        export.add_done_callback(discard_cancelled)
        raise

    def discard_uncommitted() -> None:
        if store.clear_swap(directory, len(group)) is not SwapCleanup.COPIES_REMAIN:
            _forget_recovery(result, directory)

    pending.callback(discard_uncommitted)
    if result.recovery_path:
        result.swap_recovery_path = str(directory)
    else:
        result.recovery_path = str(directory)
    result.warnings.extend(recovery_notices([], str(directory)))
    return directory


def _read_envelope_meta(path: Path) -> dict[str, Any]:
    """The envelope's ``meta``; empty when the file is missing or unreadable."""
    try:
        envelope = json.loads(path.read_text(encoding="utf-8"))
    except OSError, ValueError:
        return {}
    meta = envelope.get("meta") if isinstance(envelope, dict) else None
    return meta if isinstance(meta, dict) else {}


def _read_session_overlays(session_file: Path) -> dict[str, str]:
    """Capture session-scoped meta before a snapshot overwrites ``session.json``.

    These describe the session, not the turns it holds, so the current
    value wins over whatever the snapshot carried: ``custom_title`` is the
    user's pin (or explicit clear — an empty string must survive too, or a
    pre-clear snapshot would resurrect the pin), and ``last_surface`` names
    the surface whose turn last worked in the session, which a rollback,
    not being a turn, never changes.  That turn may be one a crash cut
    short. Its surface may exist only in the newer sidecar that publication
    will discard, so read it as the store would before replacing the primary.
    ``generated_title`` is deliberately NOT preserved: it summarizes the
    conversation, and after a rollback the snapshot's own value is the one
    that describes the restored turns — the newer title describes history
    that no longer exists.  Each value is captured verbatim; one the files
    never recorded (or an unreadable envelope) yields nothing for it.
    """
    meta = _read_envelope_meta(session_file)
    overlays = {"custom_title": value} if isinstance(value := meta.get("custom_title"), str) else {}
    surface = recorded_surface(meta, _read_envelope_meta(session_file.with_name(SESSION_RECOVERY_FILE_NAME)))
    if surface is not None:
        overlays["last_surface"] = surface
    return overlays


def capture_snapshot_writer(session: ActiveSession, settings_handle: SettingsHandle) -> Callable[[], None]:
    """Freeze snapshot metadata while deferring path resolution and file I/O."""
    session_id = session.session_id
    turn_number = session.turn_number
    keep = settings_handle.settings.rollback_snapshots_keep
    session_dir_for = session.session_dir_for
    lock_path_for = session.session_write_lock_path

    def write() -> None:
        session_dir = session_dir_for(session_id) if session_id else None
        lock_path = lock_path_for(session_id) if session_id else None
        write_rollback_snapshot(
            session_dir=session_dir,
            session_id=session_id,
            turn_number=turn_number,
            keep=keep,
            lock_path=lock_path,
        )

    return write


@dataclass(frozen=True)
class _PendingRollback:
    view: RollbackPreview
    version: tuple[int, int, int, int, str]
    files: FileEvidence


type _FileScope = tuple[str | None, list[str], str]


def _scoped_read[**P, T](scope: _FileScope, read: Callable[P, T]) -> Callable[P, T]:
    """Probe files with the grants used for restoration, including approved external paths."""

    def run(*args: P.args, **kwargs: P.kwargs) -> T:
        with guard.current().session_scope(*scope):
            return read(*args, **kwargs)

    return run


class RollbackController:
    """Validates rollback requests and restores session and workspace state."""

    def __init__(
        self,
        *,
        session: ActiveSession,
        current: CurrentAgent,
        permits: LifecyclePermits,
        writer: SessionWriter,
        state_store: StateStore | None,
        turn_state: TurnRuntimeState,
        lifecycle: SessionLifecycle,
        bus: EventBus,
        history: SessionHistoryManager,
        fsm: EngineStateMachine,
        workspace_change_tracker: WorkspaceChangeTracker,
        trajectory_recorder: TrajectoryRecorder,
        settings_handle: SettingsHandle,
    ) -> None:
        self._session = session
        self._current = current
        self._permits = permits
        self._writer = writer
        self._state_store = state_store
        self._turn_state = turn_state
        self._lifecycle = lifecycle
        self._bus = bus
        self._history = history
        self._fsm = fsm
        self._workspace_change_tracker = workspace_change_tracker
        self._trajectory_recorder = trajectory_recorder
        self._settings_handle = settings_handle
        self._preview: _PendingRollback | None = None

    async def begin_rollback_projection(
        self,
        *,
        session_id: str | None,
        session_generation: int,
    ) -> str | None:
        """Fence prompt admission while the TUI projects live rollback state."""
        if self._permits.session_generation != session_generation:
            return None
        if session_id is not None and self._session.session_id != session_id:
            return None
        return await self._permits.prepare_session_transition_if_current(
            "rollback_projection",
            session_id=self._session.session_id,
            session_generation=session_generation,
        )

    def finish_rollback_projection(self, owner: str) -> None:
        """Release a read-only rollback projection fence without committing it."""
        self._permits.finish_session_transition(owner)

    def write_snapshot(self) -> None:
        """Copy the current ``session.json`` to ``snapshots/turn_N.json``."""
        capture_snapshot_writer(self._session, self._settings_handle)()

    def turn_prompt_previews(self, *, for_draft: bool = False) -> dict[int, str]:
        """Return ``{turn_number: first_user_prompt}`` for every known turn."""
        if not self._history.is_bound:
            return {}
        blocks = self._history.state.get("compressed_msgs", []) or []
        return collect_turn_prompt_previews(list(self._history.messages), blocks, for_draft=for_draft)

    def first_rolled_back_user_text(self, target_turn: int) -> str:
        """Return the first user prompt that rollback to ``target_turn`` discards."""
        previews = self.turn_prompt_previews(for_draft=True)
        discarded_turns = [turn for turn in previews if turn > target_turn]
        return previews[min(discarded_turns)] if discarded_turns else ""

    def available_turns(self) -> list[int]:
        """Return turn-counts that can be targeted by a rollback."""
        session_dir = self._session.session_dir
        if session_dir is None:
            return []
        turns = snapshot_target_turns(session_dir)
        current_turn = self._session.turn_number
        if current_turn > 0:
            turns = {turn for turn in turns if turn < current_turn}
        has_history = bool(
            (self._history.is_bound and (self._history.messages or self._history.state.get("compressed_msgs")))
            or (self._session.mutation_tracker is not None and self._session.mutation_tracker.get_all_turns())
        )
        if not has_history:
            return []
        # Back to the session start needs no snapshot: it stays reachable after pruning.
        turns.add(0)
        return sorted(turns)

    def _version(self) -> tuple[int, int, int, int, str]:
        return (
            self._permits.session_generation,
            self._session.turn_number,
            self._turn_state.lease.conversation_revision,
            self._permits.build_generation,
            self._session.workspace_cwd(),
        )

    def _file_scope(self) -> _FileScope:
        """Keep the same workspace and session grants for probes and deferred writes."""
        workspace = self._session.workspace
        roots = [workspace.primary_cwd, *(wd.path for wd in workspace.working_dirs)] if workspace else []
        return self._session.session_id, roots, self._session.workspace_cwd()

    def _project_files(
        self, target: int, *, render: bool
    ) -> tuple[FileEvidence, list[DiffFileEntry], RollbackPlan | None]:
        tracker = self._session.mutation_tracker
        if tracker is None:
            return FileEvidence(), [], None
        augment = peer_check(tracker, self._session.mutation_coordinator, self._session.session_id)
        with guard.current().session_scope(*self._file_scope()):
            cwd = self._session.workspace_cwd()
            files, plan = FileEvidence.capture(tracker, preview_plan(tracker, target, cwd, augment))
            # Rendering probes the live file too. Keep it in this same session
            # scope and worker, without loading bodies for SDK previews or confirmation.
            entries = render_plan_entries(tracker, target, cwd, plan)[0] if render else []
            return files, entries, plan

    async def _files_under_permit(
        self, target: int, *, render: bool = False
    ) -> tuple[FileEvidence, list[DiffFileEntry], RollbackPlan | None]:
        await finish_close(asyncio.create_task(self._lifecycle.refresh_mutation_attribution(force=True)))
        # A cancelled worker still reads the live ledger. Keep the permit until it exits.
        return await finish_close(asyncio.create_task(asyncio.to_thread(self._project_files, target, render=render)))

    async def preview(self, target_turn: int) -> RollbackPreview:
        """Keep only the newest preview. Never hold the permit while a user decides."""
        sid = self._session.session_id
        if not sid or self._fsm.state not in (EngineState.IDLE, EngineState.INTERRUPTED, EngineState.FAILED):
            raise RuntimeError("Rollback preview requires an idle session.")
        owner = await self.begin_rollback_projection(
            session_id=sid, session_generation=self._permits.session_generation
        )
        if owner is None:
            raise RuntimeError("Rollback preview is unavailable during a session transition.")
        try:
            await await_task_quiescence(self._turn_state.lease.run_task)
            if type(target_turn) is not int or target_turn not in await finish_close(
                asyncio.create_task(asyncio.to_thread(self.available_turns))
            ):
                raise ValueError("The requested rollback turn is unavailable.")
            view, _ = await self.project_files(target_turn)
            return view
        finally:
            self.finish_rollback_projection(owner)

    async def project_files(self, target_turn: int) -> tuple[RollbackPreview, RollbackPlan | None]:
        """Pin a plan without reading the diff bodies."""
        view, _, plan = await self._project_preview(target_turn, render=False)
        return view, plan

    async def project_entries(
        self, target_turn: int
    ) -> tuple[RollbackPreview, list[DiffFileEntry], RollbackPlan | None]:
        """Pin and render one plan under the caller's projection permit."""
        return await self._project_preview(target_turn, render=True)

    async def _project_preview(
        self, target_turn: int, *, render: bool
    ) -> tuple[RollbackPreview, list[DiffFileEntry], RollbackPlan | None]:
        sid = self._session.session_id
        if not sid:
            raise RuntimeError("No active session.")
        version = self._version()
        files, entries, plan = await self._files_under_permit(target_turn, render=render)
        if self._version() != version or self._session.session_id != sid:
            raise RuntimeError("Session changed while preparing rollback.")
        view = RollbackPreview(
            preview_id=uuid4().hex,
            session_id=sid,
            target_turn=target_turn,
            paths=tuple(row[0] for row in files.entries),
            recovery_only=files.recovery_only,
            exclusions=files.exclusions,
            warnings=files.warnings,
            blocked=files.blocked,
        )
        self._preview = _PendingRollback(view, version, files)
        return view, entries, plan

    async def _confirm_preview(self, event: UserRollback, sid: str, target: int) -> FileEvidence | None:
        pending = self._preview
        if pending is None or pending.view.preview_id != event.preview_id:
            return None
        self._preview = None
        view = pending.view
        if (view.session_id, view.target_turn, pending.version) != (sid, target, self._version()):
            return None
        if not event.revert_changes:
            return pending.files if event.selected_paths is None else None
        selected = list(view.paths) if event.selected_paths is None else event.selected_paths
        requested = set(selected)
        if view.blocked or len(requested) != len(selected) or not requested.issubset(view.paths):
            return None
        # The picker can demote a checked destination to a copy when its
        # source is unchecked. Preserve that promise without expanding writes.
        copies = set(event.recovery_only).difference(view.recovery_only)
        if not copies.issubset(set(view.paths) - requested):
            return None
        files, _, _ = await self._files_under_permit(target)
        if files != pending.files or self._version() != pending.version:
            return None
        # Explicitly pin the write set. A later peer check may narrow it but
        # can never promote an unselected or export-only file to a write.
        event.selected_paths = selected
        event.recovery_only = view.recovery_only + tuple(sorted(copies))
        return files

    async def on_user_rollback(
        self,
        event: UserRollback,
        *,
        lock_timeout_seconds: float,
    ) -> None:
        """Handle rollback under an exclusive prompt/session-transition boundary."""
        sid = self._session.session_id
        session_generation = self._permits.session_generation
        if sid is None:
            transition_complete(
                Warning(
                    code="rollback_no_session",
                    message="No active session to roll back.",
                    display_message=_ROLLBACK_NO_SESSION.bind(),
                ),
            )
            return
        if self._cancel_if_rollback_owner_changed(event, sid, session_generation):
            return
        if self._refuse_if_rollback_state_invalid(sid):
            return

        transition_owner = await self._permits.prepare_session_transition_if_current(
            "rollback",
            session_id=sid,
            session_generation=session_generation,
        )
        if transition_owner is None:
            self._cancel_if_rollback_owner_changed(event, sid, session_generation)
            return
        try:
            prepared = await self._prepare_user_rollback_with_permit(
                event,
                sid=sid,
                session_generation=session_generation,
            )
            if prepared is None:
                return
            target_turn, rolled_back_user_text, evidence = prepared
            await self._execute_user_rollback_with_permit(
                event,
                sid=sid,
                session_generation=session_generation,
                transition_owner=transition_owner,
                target_turn=target_turn,
                rolled_back_user_text=rolled_back_user_text,
                evidence=evidence,
                lock_timeout_seconds=lock_timeout_seconds,
            )
        finally:
            self._permits.finish_session_transition(transition_owner)

    async def _prepare_user_rollback_with_permit(
        self,
        event: UserRollback,
        *,
        sid: str,
        session_generation: int,
    ) -> tuple[int, str, FileEvidence | None] | None:
        """Quiesce and validate rollback without invalidating the current generation."""
        lifecycle_task = self._turn_state.lease.run_task
        await self._permits.wait_for_agent_load_idle()
        target_turn = event.target_turn
        if self._cancel_if_rollback_owner_changed(event, sid, session_generation):
            return None
        if self._refuse_if_rollback_state_invalid(sid):
            return None

        # IDLE is reached before final persistence and after-turn hooks finish.
        # New admission is fenced and older reserved admissions have drained, so
        # this task cannot be replaced while rollback waits for durable quiescence.
        await await_task_quiescence(lifecycle_task)
        if self._cancel_if_rollback_owner_changed(event, sid, session_generation):
            return None
        if self._refuse_if_rollback_state_invalid(sid):
            return None

        if (
            event.expected_conversation_revision is not None
            and self._turn_state.lease.conversation_revision != event.expected_conversation_revision
        ):
            transition_complete(
                Warning(
                    code="rollback_conversation_changed",
                    message="Rollback cancelled because the conversation changed after the picker was loaded.",
                    display_message=_ROLLBACK_CONVERSATION_CHANGED.bind(),
                    session_id=sid,
                ),
            )
            return None

        if event.expected_current_turn is not None and self._session.turn_number != event.expected_current_turn:
            transition_complete(
                Warning(
                    code="rollback_conversation_changed",
                    message=(
                        "Rollback cancelled because the conversation advanced "
                        f"from turn {event.expected_current_turn} to turn {self._session.turn_number}."
                    ),
                    display_message=_ROLLBACK_CONVERSATION_ADVANCED.bind(
                        expected_turn=event.expected_current_turn,
                        current_turn=self._session.turn_number,
                    ),
                    session_id=sid,
                ),
            )
            return None

        if (
            event.expected_build_generation is not None
            and self._permits.build_generation != event.expected_build_generation
        ) or (
            event.expected_workspace_cwd is not None and self._session.workspace_cwd() != event.expected_workspace_cwd
        ):
            transition_complete(
                Warning(
                    code="rollback_runtime_changed",
                    message="Rollback cancelled because the workspace or runtime changed after the picker was loaded.",
                    display_message=_ROLLBACK_RUNTIME_CHANGED.bind(),
                    session_id=sid,
                ),
            )
            return None

        if event.relative_turns is not None:
            if event.relative_turns <= 0:
                transition_complete(
                    Warning(
                        code="rollback_invalid_turn",
                        message="relative_turns must be positive.",
                        display_message=_ROLLBACK_RELATIVE_TURNS_INVALID.bind(),
                        session_id=sid,
                    ),
                )
                return None
            target_turn = self._session.turn_number - event.relative_turns
            if target_turn < 0:
                transition_complete(
                    Warning(
                        code="rollback_unavailable",
                        message=(
                            f"Cannot roll back {event.relative_turns} turns; "
                            f"the session currently has {self._session.turn_number}."
                        ),
                        display_message=_ROLLBACK_TURNS_UNAVAILABLE.bind(
                            requested_turns=event.relative_turns,
                            current_turns=self._session.turn_number,
                        ),
                        session_id=sid,
                    ),
                )
                return None

        if target_turn < 0:
            transition_complete(
                Warning(
                    code="rollback_invalid_turn",
                    message="target_turn must be >= 0.",
                    display_message=_ROLLBACK_TARGET_TURN_INVALID.bind(),
                    session_id=sid,
                ),
            )
            return None

        available = self.available_turns()
        if target_turn not in available:
            transition_complete(
                Warning(
                    code="rollback_unavailable",
                    message=f"Cannot roll back to turn {target_turn}; available turns: {available}",
                    display_message=_ROLLBACK_TURN_UNAVAILABLE.bind(
                        target_turn=target_turn,
                        available=str(available),
                    ),
                    session_id=sid,
                ),
            )
            return None

        evidence = await self._confirm_preview(event, sid, target_turn) if event.preview_id is not None else None
        if event.preview_id is not None and evidence is None:
            transition_complete(
                Warning(
                    code="rollback_preview_changed",
                    message=_ROLLBACK_PREVIEW_CHANGED.fallback,
                    display_message=_ROLLBACK_PREVIEW_CHANGED.bind(),
                    session_id=sid,
                )
            )
            return None
        return target_turn, self.first_rolled_back_user_text(target_turn), evidence

    async def _execute_user_rollback_with_permit(
        self,
        event: UserRollback,
        *,
        sid: str,
        session_generation: int,
        transition_owner: str,
        target_turn: int,
        rolled_back_user_text: str,
        evidence: FileEvidence | None,
        lock_timeout_seconds: float,
    ) -> None:
        """Secure rollback resources, then commit immediately before mutation."""

        welcome_reset_lock: FileLock | None = None
        if target_turn == 0:
            await self._writer.flush()
            reset_lock_acquired, welcome_reset_lock = self._acquire_welcome_reset_write_lock(sid, lock_timeout_seconds)
            if not reset_lock_acquired:
                transition_complete(
                    Error(
                        code="rollback_reset_failed",
                        message="Rollback to welcome could not reset the session because the session state is busy.",
                        display_message=_ROLLBACK_RESET_FAILED.bind(),
                        session_id=sid,
                    ),
                )
                return

        welcome_lock_lease = _RollbackLockLease(welcome_reset_lock)
        pending = contextlib.ExitStack()
        try:
            await self._execute_user_rollback_after_resource_preflight(
                event,
                sid=sid,
                session_generation=session_generation,
                transition_owner=transition_owner,
                target_turn=target_turn,
                rolled_back_user_text=rolled_back_user_text,
                evidence=evidence,
                lock_timeout_seconds=lock_timeout_seconds,
                welcome_lock_lease=welcome_lock_lease,
                pending=pending,
            )
        finally:
            welcome_lock_lease.release()
            pending.close()

    async def _execute_user_rollback_after_resource_preflight(
        self,
        event: UserRollback,
        *,
        sid: str,
        session_generation: int,
        transition_owner: str,
        target_turn: int,
        rolled_back_user_text: str,
        evidence: FileEvidence | None,
        lock_timeout_seconds: float,
        welcome_lock_lease: _RollbackLockLease,
        pending: contextlib.ExitStack,
    ) -> None:
        """Build the rollback plan and mutate only after secured preflight resources."""

        discarded_turn_count = self._session.turn_number - target_turn

        result = RollbackResult(
            session_id=sid,
            target_turn=target_turn,
            rolled_back_user_text=rolled_back_user_text,
            discarded_turn_count=discarded_turn_count,
        )
        transition_rollback(result)
        retained_notice = None
        tracker = self._session.mutation_tracker
        try:
            retained_notice = (
                format_retained_changes_notice(
                    tracker,
                    cwd=self._session.workspace_cwd(),
                    max_entries=self._settings_handle.settings.workspace_change_notice_max_entries,
                )
                if target_turn == 0 and not event.revert_changes
                else None
            )
        except Exception:
            logger.exception("Failed to prepare retained changes notice")
            retained_notice = RETAINED_CHANGES_FALLBACK_NOTICE
        apply_file_rollback: Callable[[], None] | None = None
        files = None
        workspace_cwd = self._session.workspace_cwd()
        reminders = self._workspace_change_tracker.pending_rollback(workspace_cwd)
        if discarded_turn_count > 1:
            checkpoints = intermediate_rollback_notices(
                self._session.session_dir, sid, target_turn, self._session.turn_number
            )
            await asyncio.to_thread(reminders.recover_deliveries, workspace_cwd, checkpoints)
        if event.revert_changes and tracker is not None:
            try:
                turns = [turn for turn in tracker.get_all_turns() if turn.turn_id > target_turn]
            except Exception as exc:
                logger.exception("Failed to prepare rollback files")
                transition_complete(transition_exception(exc, code="rollback_files_failed", session_id=sid))
                return
            if turns:
                rollback_turn_ids = {turn.turn_id for turn in turns}
                only_paths = set(event.selected_paths) if event.selected_paths is not None else None
                # Truncated detection means the rolled-back turns may hold
                # writes that never became plan candidates; the flag lives on
                # the turns rollback_turns removes, so capture it here.
                try:
                    if any(turn.detection_truncated for turn in turns):
                        result.warnings.append(RollbackFileWarning.DETECTION_INCOMPLETE)
                    # Authoritative peer re-check before the only destructive
                    # consumer acts: force-reclassify against the coordination
                    # registry (a peer's claim may have landed after our
                    # finalize), then let the coordinator exclude paths a peer
                    # modified since and warn about in-flight peer commands.
                    coordinator = self._session.mutation_coordinator
                    loop = asyncio.get_running_loop()
                    # The workspace cwd doubles as the registry fallback root:
                    # outside a git repo, claims were published under it, and
                    # the destructive rollback-time check must rediscover the
                    # same peer files.
                    if coordinator is not None:
                        await loop.run_in_executor(
                            None, lambda: coordinator.reclassify(tracker, force=True, fallback_root=workspace_cwd)
                        )
                    # Build the plan FIRST: rollback_turns removes the turns
                    # it rolls back, so exclusions/warnings cannot be
                    # reconstructed afterwards — execute from the pre-built
                    # plan and thread its report into the result event.
                    plan = await loop.run_in_executor(None, tracker.get_rollback_plan_for_turns, rollback_turn_ids)
                    # Pin direct writes before the final peer check. A picker already
                    # pinned the versions the user confirmed, including its omissions.
                    file_scope = self._file_scope()
                    if evidence is None:
                        evidence = await asyncio.to_thread(
                            _scoped_read(file_scope, FileEvidence.for_direct_writes), tracker, plan, only_paths
                        )
                    local_plan = plan
                    augment = peer_check(tracker, coordinator, self._session.session_id)
                    plan = await loop.run_in_executor(None, augment, plan, workspace_cwd)
                    if any(end.file_tool for end in plan.endpoints.values()):
                        # Direct rollback skips the picker. Report stale inherited files
                        # before committing, then recheck at the actual write boundary.
                        plan = await asyncio.to_thread(_scoped_read(file_scope, tracker.preview_rollback), plan)
                    confirmed_plan = plan
                    plan = await loop.run_in_executor(
                        None,
                        lambda: confirmed_plan.for_confirmation(
                            only_paths, event.recovery_only, before_peer_check=local_plan
                        ),
                    )
                    # Selection only limits workspace writes. Even an empty selection
                    # can discard the last usable backup when the checkpoint changes.
                    blob_contents = await loop.run_in_executor(None, tracker.prepare_rollback, plan, only_paths)
                    result.exclusions = [(path, reason.value) for path, reason in plan.exclusions]
                    if blob_contents is None:
                        transition_complete(
                            Warning(
                                code="rollback_backup_removed",
                                message=(
                                    "The rollback range includes missing or unreadable backups. File rollback was refused. "
                                    "First roll back newer turns with intact backups, or discard only the conversation."
                                ),
                                display_message=_ROLLBACK_BACKUP_REMOVED.bind(),
                                session_id=sid,
                            )
                        )
                        return
                    # Even an empty selection drops the ledger. Export displaced
                    # versions before either checkpoint publication or welcome reset.
                    # Keep permanent recovery exports separate from temporary swap
                    # guards so restored files never pollute the user's recovery folder.
                    work = await loop.run_in_executor(None, _prepare_selection_work, plan, only_paths)
                    recovery_group = work.recovery_group
                    guarded = work.guarded
                    swap_group = work.swap_group
                    paths = work.paths
                    selected = work.selected
                    store = tracker.store if recovery_group or swap_group else None
                    swap_directory: Path | None = None
                    if recovery_group and store is not None:
                        await _stage_recovery(store, recovery_group, blob_contents, result, pending)
                    if swap_group and store is not None:
                        swap_directory = await _stage_recovery(store, swap_group, blob_contents, result, pending)
                    # Recovery is settled, even if there was nothing to export.
                    # Later write guards must not trigger a second export.
                    plan = plan.without_recovery_snapshots()
                    for w in plan.warnings:
                        if (
                            w.message is RollbackFileWarning.DETECTION_INCOMPLETE
                            and RollbackFileWarning.DETECTION_INCOMPLETE.reported_in(result.warnings)
                        ):
                            continue
                        result.warnings.append(w.message)
                    entries = (
                        await asyncio.to_thread(
                            _scoped_read(file_scope, tracker.projected_restores), plan, only_paths, blob_contents
                        )
                        if selected and plan.endpoints
                        else [(path, snap) for path, snap in plan.entries if path in selected]
                    )
                    if entries:
                        files = RollbackFiles(entries, blob_contents, tracker.store.read_content)
                    result.untouched_paths = work.untouched_paths

                    def _apply_file_rollback() -> None:
                        result.untouched_paths = sorted(paths - selected)
                        try:
                            # Restore files under the same scope as the tool calls.
                            with guard.current().session_scope(*file_scope):
                                try:
                                    reminders.capture(tracker, turns, plan)
                                except Exception:
                                    # Advisory evidence must never stop an approved restore.
                                    reminders.targets.clear()
                                    logger.warning("Could not capture prior rollback targets", exc_info=True)
                                started = time()
                                result.restore_results = tracker.rollback_turns(
                                    rollback_turn_ids,
                                    only_paths=only_paths,
                                    plan=evidence.guard_writes(plan),
                                    blob_contents=blob_contents,
                                )
                                if coordinator is not None:
                                    claims = coordinator.publish_restores(
                                        plan, result.restore_results, started=started, fallback_root=workspace_cwd
                                    )
                                    # Older forks must see these writes. New forks inherit their effects.
                                    tracker.with_locked_log(lambda log: log.reverted_claims.update(claims))
                                if swap_group and swap_directory is not None and store is not None:
                                    restored = {row.path for row in result.restore_results if row.ok}
                                    if all(s.path in restored for s in guarded) and store.release_restored_swap(
                                        swap_directory, swap_group
                                    ):
                                        _forget_recovery(result, swap_directory)
                                result.warnings.extend(recovery_notices(result.restore_results))
                                if selected.difference(row.path for row in result.restore_results):
                                    result.warnings.append(RollbackFileWarning.RESTORE_UNKNOWN)
                                if event.preview_id is not None and result.untouched_paths:
                                    matched = evidence.matched_omissions(tracker, plan)
                                    result.untouched_paths = [p for p in result.untouched_paths if p not in matched]
                        except Exception as exc:
                            transition_complete(transition_exception(exc, code="rollback_files_failed", session_id=sid))
                            logger.exception("Rollback file-restore failed (target_turn=%d)", target_turn)
                            result.warnings.append(RollbackFileWarning.RESTORE_UNKNOWN)

                    apply_file_rollback = _apply_file_rollback
                except Exception as exc:
                    transition_complete(transition_exception(exc, code="rollback_files_failed", session_id=sid))
                    logger.exception("Failed to prepare rollback files (target_turn=%d)", target_turn)
                    return

        # Even a native session may have gained bindings since the last build.
        restart_settings = None
        if target_turn == 0 and self._session.surface in (SessionSurface.CLI, SessionSurface.TUI):
            try:
                restart_settings = await self._lifecycle.check_rollback_bindings(
                    None, reset_to_welcome=True, files=files
                )
            except (OSError, ValueError) as exc:
                transition_complete(transition_exception(exc, code="rollback_reset_failed", session_id=sid))
                return

        if self._cancel_if_rollback_owner_changed(event, sid, session_generation):
            return
        if (
            target_turn > 0
            and self._session.workspace_id is not None
            and await self._refuse_missing_workspace_primary(sid)
        ):
            return

        session_dir = self._session.session_dir
        # Which turns this rollback supersedes is a matter of identity, not of
        # ordinals: the registry is append-ordered, and a snapshot's is an
        # earlier state of it, so the superseded turns are the tail it does not
        # name. Ordinals cannot stand in for them — after a failed or cancelled
        # turn the running counter is ahead of the saved one, and subtraction
        # would then retire a turn that never ran.
        record_rollback = self._trajectory_recorder.rollback

        def failure_hint() -> MessageRef | None:
            lines = rollback_file_result_messages(result, workspace_cwd)
            if not lines:
                return None
            return _ROLLBACK_FILE_RESULTS.bind(detail=DisplayJoined(tuple(lines), "\n"))

        async def restore_working_files() -> None:
            # The checkpoint has changed. Discarded commands must stop before
            # their files come back, or they could write them again.
            if (tasks := self._session.background_tasks) is not None:
                await tasks.stop_turns_after(target_turn)
            if apply_file_rollback is not None:
                # Both callers drain the committed session step before restart.
                # Propagate the guard context without blocking the event loop.
                await asyncio.to_thread(apply_file_rollback)
                result.files_reverted = sum(row.changed for row in result.restore_results)
            elif target_turn > 0 and not event.revert_changes and tracker is not None:
                # A subsequent file rollback can invalidate the restored workspace
                # baseline before any model request has seen these changes.
                try:
                    await asyncio.to_thread(reminders.retain_conversation_changes, tracker, target_turn)
                except Exception:
                    logger.warning("Could not verify retained conversation changes", exc_info=True)
                    reminders.warnings.add(RollbackFileWarning.DETECTION_INCOMPLETE)

        if target_turn == 0:
            # Keep the old registry for the audit record: a successful reset
            # replaces the live history before the rollback event is committed.
            rollback_history_state = self._history.state if self._history.is_bound else None
            rollback_turns = turn_records(rollback_history_state)
            superseded_turn_ids = [record.turn_id for record in rollback_turns]
            self._permits.commit_session_transition(transition_owner)
            deferred_cleanups = pending.pop_all()

            async def finish_welcome_rollback() -> None:
                try:
                    reset_succeeded = await self._lifecycle.reset_session_to_welcome(
                        sid,
                        write_lock_held=welcome_lock_lease.held,
                        restart_settings=restart_settings,
                        after_delete=restore_working_files,
                        before_restart=welcome_lock_lease.release,
                        failure_hint=failure_hint,
                    )
                finally:
                    welcome_lock_lease.release()
                if not reset_succeeded:
                    deferred_cleanups.close()
                    transition_complete(
                        Error(
                            code="rollback_reset_failed",
                            message="Rollback to welcome could not reset the session because the session state is busy.",
                            display_message=_ROLLBACK_RESET_FAILED.bind(),
                            session_id=sid,
                        ),
                    )
                    return
                # The reset has committed and released the welcome write lock. Its
                # restarted recorder is bound lazily to the same log, so activation
                # recovers the old branch and this event atomically opens the new one.
                # A failed reset never reaches here and therefore never supersedes the
                # branch of the session that was restored.
                result.reached_target = True
                result.superseded_turn_ids = superseded_turn_ids
                transition_complete()
                await record_rollback(
                    superseded_turns=rollback_turns,
                    target_turns=[],
                )
                if retained_notice:
                    self._workspace_change_tracker.queue_safety_notice(
                        retained_notice, cwd=self._session.workspace_cwd()
                    )
                await self._queue_partial_revert_notice(result, reminders, workspace_cwd, tracker)

            try:
                await self._permits.finish_committed_session_step(finish_welcome_rollback)
            finally:
                if result.reached_target:
                    await self._bus.publish(result)
            return

        live_turns = turn_records(self._history.state if self._history.is_bound else None)

        resume_at = await self._lifecycle._restore_resume()
        try:
            snapshot = await self._publish_rollback_snapshot(
                session_dir, sid, target_turn, transition_owner, lock_timeout_seconds, files, pending
            )
        except (OSError, ValueError) as exc:
            # Releasing the write lock can fail after the primary was published.
            if self._permits.session_generation != session_generation:
                failure = exc
                await self._permits.finish_committed_session_step(
                    lambda: self._lifecycle._report_failed_session_restart(
                        sid,
                        failure,
                        resume_at=resume_at,
                        fallback_display=SESSION_RESTART_FAILED,
                        failure_hint=failure_hint,
                    )
                )
                return
            if isinstance(exc, TimeoutError):
                transition_complete(
                    Error(
                        code="rollback_swap_locked",
                        message=f"Timed out waiting for session lock: {exc}",
                        display_message=_ROLLBACK_SWAP_LOCKED.bind(detail=DisplayBlock(str(exc))),
                        session_id=sid,
                    ),
                )
                return
            detail = config_error_display(exc)
            transition_complete(
                Error(
                    code="rollback_swap_failed",
                    message=f"Failed to restore snapshot: {exc}",
                    display_message=_ROLLBACK_SWAP_FAILED.bind(
                        detail=DisplayBlock(detail) if isinstance(detail, str) else detail
                    ),
                    session_id=sid,
                ),
            )
            return

        if snapshot is None:
            transition_complete(
                Warning(
                    code="rollback_snapshot_missing",
                    message=f"Snapshot for turn {target_turn} is missing.",
                    display_message=_ROLLBACK_SNAPSHOT_MISSING.bind(target_turn=target_turn),
                    session_id=sid,
                ),
            )
            return

        target_turns = snapshot.turns

        # The rollback opens a new trajectory branch: recorded on the outgoing
        # runtime (the restore below closes it and the restored session resumes
        # on the new branch), after the swap lock is released — activation
        # takes the same lock — and while the live registry still names the
        # first superseded turn.
        async def restore_committed_snapshot() -> None:
            with self._session.saves_suppressed():
                try:
                    await restore_working_files()
                    self._settle_checkpoint_moves(snapshot, result, sid, lock_timeout_seconds)
                    for path in rollback_snapshot_paths(session_dir):
                        turn = snapshot_target_turn(path)
                        if turn is not None and turn > target_turn:
                            try:
                                path.unlink()
                            except OSError:
                                logger.debug("Failed to prune stale snapshot %s", path, exc_info=True)

                    kept_turn_ids = {record.turn_id for record in target_turns}
                    audit_cancelled = False
                    try:
                        await record_rollback(
                            superseded_turns=[record for record in live_turns if record.turn_id not in kept_turn_ids],
                            target_turns=target_turns,
                        )
                    except asyncio.CancelledError:
                        audit_cancelled = True
                    except Exception:
                        logger.warning("Failed to record rollback of session %s", sid, exc_info=True)
                    await self._lifecycle.on_session_restore(
                        SessionRestore(session_id=sid, ignore_recovery=True),
                        for_rollback=True,
                    )
                except (Exception, asyncio.CancelledError) as exc:
                    failure = (
                        RuntimeError("Rollback restore was cancelled.")
                        if isinstance(exc, asyncio.CancelledError)
                        else exc
                    )
                    await self._lifecycle._report_failed_session_restart(
                        sid,
                        failure,
                        resume_at=resume_at,
                        fallback_display=SESSION_RESTART_FAILED,
                        failure_hint=failure_hint,
                    )
                    raise

            # Use the restored registry to report which turns were actually retired.
            retained_ids = {
                record.turn_id for record in turn_records(self._history.state if self._history.is_bound else None)
            }
            superseded_turns = [record for record in live_turns if record.turn_id not in retained_ids]
            superseded_turn_ids = [record.turn_id for record in superseded_turns]

            result.reached_target = True
            result.superseded_turn_ids = superseded_turn_ids
            transition_complete()
            reverted = event.revert_changes and (event.selected_paths != [] or apply_file_rollback is not None)
            if reverted:
                self._workspace_change_tracker.invalidate()
            if reverted or reminders.paths or reminders.warnings:
                # After the invalidate: the stale baseline can never rediscover
                # files the revert retained, so they must be reported directly.
                await self._queue_partial_revert_notice(result, reminders, workspace_cwd, tracker)
                try:
                    result.save_succeeded = False
                    result.save_succeeded = await self._writer.save_current_session()
                    if not result.save_succeeded:
                        raise RuntimeError("Failed to save the rolled-back session.")
                except Exception as exc:
                    if (transition := current_transition.get()) is not None and (prior := transition.error) is not None:
                        transition_complete(
                            Error(
                                code="rollback_failed",
                                message=f"{prior.message}\n\n{exc}",
                                display_message=_ROLLBACK_FINISH_FAILED.bind(
                                    detail=DisplayJoined((prior.display_message or prior.message, str(exc)), "\n\n")
                                ),
                                display_hint=prior.display_hint,
                                session_id=sid,
                            )
                        )
                    raise

            if audit_cancelled:
                raise asyncio.CancelledError

        try:
            await self._permits.finish_committed_session_step(restore_committed_snapshot)
        finally:
            if result.reached_target:
                await self._bus.publish(result)

    async def _publish_rollback_snapshot(
        self,
        session_dir: Path | None,
        sid: str,
        target_turn: int,
        owner: str,
        timeout: float,
        files: RollbackFiles | None,
        pending: contextlib.ExitStack,
    ) -> RollbackSnapshot | None:
        """Publish the complete positive-turn checkpoint while holding the session write lock."""
        if session_dir is None or (chosen := rollback_snapshot_for_target(session_dir, target_turn)) is None:
            return None
        _, agent = snapshot_target(chosen)
        await self._lifecycle.check_rollback_bindings(agent, files=files)
        lock_path = self._session.session_write_lock_path(sid)
        if lock_path is None:
            raise OSError("session state store is unavailable")
        primary = session_dir / "session.json"
        with FileLock(lock_path, timeout=timeout):
            snapshot = read_rollback_snapshot(
                chosen,
                target_turn,
                sid,
                _read_session_overlays(primary),
                tracker=self._session.mutation_tracker,
                managed_plugin_influence=self._history.is_bound
                and bool(self._history.state.get(MANAGED_PLUGIN_HISTORY_KEY)),
            )
            if snapshot is None:
                return None
            if snapshot.agent != agent:
                raise ValueError("The snapshot agent changed during rollback.")
            write_checkpoint(primary, snapshot.payload)
            pending.pop_all()
            self._permits.commit_session_transition(owner)
            if self._state_store is not None:
                with contextlib.suppress(OSError):
                    self._state_store.discard_ignored_recovery_under_write_lock(sid)
            self._refresh_rollback_backup(primary, snapshot.payload)
            return snapshot

    @staticmethod
    def _refresh_rollback_backup(primary: Path, payload: str) -> None:
        backup = primary.with_name(SESSION_BACKUP_FILE_NAME)
        try:
            write_checkpoint(backup, payload)
        except OSError:
            with contextlib.suppress(OSError):
                backup.unlink()
            logger.warning("Failed to update rollback backup %s", backup, exc_info=True)

    def _settle_checkpoint_moves(
        self,
        snapshot: RollbackSnapshot,
        result: RollbackResult,
        sid: str,
        timeout: float,
    ) -> None:
        if RollbackFileWarning.RESTORE_UNKNOWN.reported_in(result.warnings):
            return
        try:
            keys = snapshot.moves.released_keys(result.restore_results)
            tracker = self._session.mutation_tracker
            parents = tracker.restored_chat_parents() if tracker else {}
            reverted = tracker.with_locked_log(lambda log: sorted(log.reverted_claims)) if tracker else []
            if not keys and not parents and not reverted:
                return
            directory = self._session.session_dir
            lock = self._session.session_write_lock_path(sid)
            if directory is None or lock is None:
                raise OSError("session state store is unavailable")
            primary = directory / "session.json"
            with FileLock(lock, timeout=timeout):
                payload = snapshot.release_payload(primary, keys, parents, reverted)
                write_checkpoint(primary, payload)
                self._refresh_rollback_backup(primary, payload)
        except Exception:
            # The guarded checkpoint already committed. Reload it even if
            # we cannot safely make earlier snapshots actionable again.
            logger.warning("Failed to settle checkpoint move guards", exc_info=True)
            result.warnings.append(RollbackFileWarning.RESTORE_UNKNOWN)

    async def _queue_partial_revert_notice(
        self, result: RollbackResult, reminders: RollbackReminders, prior_cwd: str, tracker: MutationTracker | None
    ) -> None:
        """Report known retained paths separately from an incomplete batch result."""
        cwd = self._session.workspace_cwd()
        retained = [*result.untouched_paths, *(path for path, _ in result.exclusions)]
        checkpoint = self._workspace_change_tracker.pending_rollback(cwd)
        warnings = {w for w in RollbackFileWarning if w.reported_in(result.warnings)}
        if cwd == prior_cwd or canonical_path(cwd) == canonical_path(prior_cwd):
            warnings.update(reminders.warnings)
            restored = {entry_path(row.path) for row in result.restore_results if row.ok}
            retained.extend(
                path
                for path in reminders.paths
                if path in reminders.delivered_after or entry_path(path) not in restored
            )
            # A checkpoint can retain a file without knowing its target.
            # A later edit's pre-image cannot fill that gap.
            for path in reminders.targets.keys() - set(checkpoint.paths):
                checkpoint.targets[path] = reminders.targets[path]
        # Undoing the turn that received a reminder also undoes its delivery.
        # Restoring a later edit can put back the very version it warned about.
        retained.extend(checkpoint.paths)
        warnings.update(checkpoint.warnings)
        if retained and tracker is not None:
            checkpoint.paths = tuple(dict.fromkeys(retained))
            try:
                await asyncio.to_thread(checkpoint.check_prior, tracker, cwd)
            except Exception:
                logger.warning("Could not verify prior rollback targets", exc_info=True)
            matched = {entry_path(path) for path in checkpoint.matched}
            retained = [path for path in retained if entry_path(path) not in matched]
        self._workspace_change_tracker.discard_rollback_notices()
        retained.extend(row.path for row in result.restore_results if not row.ok)
        retained = list(dict.fromkeys(retained))
        notice = format_partial_revert_notice(
            retained,
            cwd=cwd,
            max_entries=self._settings_handle.settings.workspace_change_notice_max_entries,
            detection_incomplete=RollbackFileWarning.DETECTION_INCOMPLETE in warnings,
        )
        if RollbackFileWarning.RESTORE_UNKNOWN in warnings:
            notice = "\n".join(filter(None, (notice, RollbackFileWarning.RESTORE_UNKNOWN)))
        if notice:
            self._workspace_change_tracker.queue_safety_notice(
                notice,
                cwd=cwd,
                retained_paths=retained,
                retained_targets=checkpoint.targets,
                rollback_warnings=sorted(warnings),
            )

    async def _refuse_missing_workspace_primary(self, session_id: str) -> bool:
        workspace = self._session.session_workspace
        if workspace is None or (missing := workspace.missing_primary()) is None:
            return False
        transition_complete(
            Error(
                code="workspace_primary_missing",
                message=str(MissingWorkspacePrimary(missing, workspace_name=workspace.name)),
                display_message=_ROLLBACK_PRIMARY_MISSING.bind(name=workspace.name, path=DisplayPath(missing)),
                session_id=session_id,
            )
        )
        return True

    def _cancel_if_rollback_owner_changed(
        self,
        event: UserRollback,
        session_id: str,
        session_generation: int,
    ) -> bool:
        """Reject a deferred rollback that no longer belongs to its requester."""
        if (
            self._session.session_id == session_id
            and self._permits.session_generation == session_generation
            and (event.session_id is None or event.session_id == session_id)
        ):
            return False
        transition_complete(
            Warning(
                code="rollback_session_changed",
                message="Rollback cancelled because the active session changed.",
                display_message=_ROLLBACK_SESSION_CHANGED.bind(),
                session_id=session_id,
            )
        )
        return True

    def _refuse_if_rollback_state_invalid(self, session_id: str) -> bool:
        """Preserve the immediate refusal contract for a genuinely active turn."""
        if self._fsm.state in (EngineState.IDLE, EngineState.INTERRUPTED, EngineState.FAILED):
            return False
        transition_complete(
            Warning(
                code="rollback_refused",
                message=f"Rollback is not allowed in state {self._fsm.state.name}.",
                display_message=_ROLLBACK_REFUSED.bind(state=self._fsm.state.name),
                session_id=session_id,
            ),
        )
        return True

    def _acquire_welcome_reset_write_lock(
        self,
        session_id: str,
        timeout: float,
    ) -> tuple[bool, FileLock | None]:
        lock_path = self._session.session_write_lock_path(session_id)
        if lock_path is None:
            return True, None
        lock = FileLock(lock_path, timeout=timeout)
        try:
            lock.acquire()
            return True, lock
        except TimeoutError:
            logger.warning("Timed out acquiring session lock for welcome rollback %s", session_id, exc_info=True)
            return False, None
        except OSError:
            logger.warning("Failed to acquire session lock for welcome rollback %s", session_id, exc_info=True)
            return False, None
