# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""File-only Workflow rollback under the caller's execution and session fences."""

from __future__ import annotations

import asyncio
import hashlib
import json
from dataclasses import asdict, replace
from pathlib import Path
from time import time
from typing import TYPE_CHECKING, Any

from chrys.foundation import guard
from chrys.foundation.events.types import WorkflowRollbackRequest, WorkflowRollbackResult
from chrys.foundation.models.mutation_scope import WorkflowRunScope
from chrys.service.mutations.coordination import ATTRIBUTION_DIR_NAME, MutationCoordinator
from chrys.service.mutations.store import SnapshotPolicy, SnapshotStore
from chrys.service.mutations.tracker import MutationTracker
from chrys.service.mutations.types import (
    FileMutation,
    MutationOp,
    MutationProvenance,
    MutationSource,
    recovery_notices,
)

if TYPE_CHECKING:
    from chrys.foundation.config.settings import Settings
    from chrys.orchestration.workflows.session import WorkflowSessionOwner


def _file_revision(path: str) -> tuple[int, ...] | None:
    """Fence editor writes and endpoint replacements without reading large files."""
    try:
        entry = Path(path).lstat()
    except FileNotFoundError, NotADirectoryError:
        return None
    return (entry.st_dev, entry.st_ino, entry.st_mode, entry.st_size, entry.st_mtime_ns, entry.st_ctime_ns)


async def rollback_files(
    owner: WorkflowSessionOwner, request: WorkflowRollbackRequest, *, settings: Settings
) -> WorkflowRollbackResult:
    """Reload and recheck the plan on both preview and commit; keep Run history intact."""
    if request.session_id is None:
        raise ValueError("Select a workflow session.")
    state = owner.require_state()
    directory, workspace = owner.require_session_dir(), owner.require_workspace()
    if state.mutations is None:
        raise ValueError("This session has no recorded file changes.")
    mutations = state.mutations
    coordinator = MutationCoordinator(
        registry_root=directory.parent / ATTRIBUTION_DIR_NAME, session_id=request.session_id
    )

    roots = workspace.roots

    def apply() -> tuple[WorkflowRollbackResult, dict[str, Any] | None]:
        with guard.workspace_context(roots), guard.current().workspace_reads(roots):
            return apply_in_workspace()

    def apply_in_workspace() -> tuple[WorkflowRollbackResult, dict[str, Any] | None]:
        snapshots = SnapshotStore(directory, policy=SnapshotPolicy.from_settings(settings))
        tracker = MutationTracker.deserialize(mutations, snapshots)
        cwd = workspace.primary_cwd
        scope_paths = list(roots)
        reclassified = coordinator.reclassify(tracker, force=True, fallback_root=cwd)
        periods = tracker.get_all_periods()
        target = tracker.get_period(WorkflowRunScope(request.run_id))
        scopes = {period.scope for period in periods if period.period_index >= target.period_index}
        plan = coordinator.augment_rollback_plan(
            tracker, tracker.get_rollback_plan_for_periods(scopes), scope_paths=scope_paths, fallback_root=cwd
        )
        # The rollback may remove a copy only while its source still holds
        # the recorded version. Bind each shared input once to the preview,
        # including it in the final pre-write revision check below.
        revisions = {path: _file_revision(path) for path, _ in plan.entries}
        sources = {source for path in revisions for source in plan.live_copies.get(path, {})}
        if sources:
            revisions.update((source, _file_revision(source)) for source in sources)
        plan = tracker.preview_rollback(plan)
        # An excluded output no longer authorizes any writes. Keep shared
        # dependencies if another selected output needs them.
        active = plan.paths
        active.update(source for path, _ in plan.entries for source in plan.live_copies.get(path, {}))
        revisions = {path: revisions[path] for path in active}
        blob_contents = tracker.prepare_rollback(plan)
        if blob_contents is None:
            return WorkflowRollbackResult(
                session_id=request.session_id,
                request_id=request.request_id,
                run_id=request.run_id,
                error="The rollback window includes missing or unreadable backups. File rollback was refused.",
            ), None
        token = hashlib.sha256(
            json.dumps(
                {
                    "ledger": tracker.serialize(),
                    # The ledger already binds every input version. Repeating
                    # each shared set per output makes the token quadratic.
                    "plan": asdict(replace(plan, live_copies={})),
                    "checked_outputs": sorted(plan.live_copies),
                    "session": request.session_id,
                    "run": request.run_id,
                    "files": revisions,
                },
                sort_keys=True,
                default=str,
            ).encode()
        ).hexdigest()
        result = WorkflowRollbackResult(
            session_id=request.session_id,
            request_id=request.request_id,
            run_id=request.run_id,
            token=token,
            paths=tuple(path for path, _ in plan.entries),
            exclusions=tuple((path, reason.value) for path, reason in plan.exclusions),
            warnings=tuple(warning.message for warning in plan.warnings),
        )
        if request.token:
            if request.token != token:
                raise ValueError("The rollback plan changed. Review the updated plan before confirming.")
            # An open window makes concurrent peers aware of the explicit user operation.
            window = coordinator.open_window(scope_paths, fallback_root=cwd)
            try:
                started = time()
                # Capture the pre-image and restore in the same workflow workspace.
                with guard.current().session_scope(request.session_id, scope_paths, cwd):
                    before = {path: snapshots.probe(path) for path, _ in plan.entries}
                    if any(_file_revision(path) != revision for path, revision in revisions.items()):
                        raise ValueError(
                            "Files changed while preparing rollback. Review the updated plan before confirming."
                        )
                    recovery_paths: list[str] = []
                    restored = tracker.restore_files(plan, blob_contents=blob_contents, recovery_paths=recovery_paths)
                    # A late failure can report the same export both for the batch and for a file.
                    recovery_paths.extend(item.recovery_path for item in restored if item.recovery_path)
                    for path in dict.fromkeys(recovery_paths):
                        result.warnings += tuple(recovery_notices([], path))
                finished = time()
                restored_paths = {item.path for item in restored if item.changed}
                coordinator.publish_claims(
                    [
                        FileMutation(
                            path=path,
                            operation=(
                                MutationOp.DELETE
                                if not snapshot.existed
                                else MutationOp.MODIFY
                                if before[path].existed
                                else MutationOp.CREATE
                            ),
                            source=MutationSource.IMPLICIT,
                            provenance=MutationProvenance.PROVEN,
                            tool_call_id=request.request_id,
                            timestamp=finished,
                            t_start=started,
                            t_end=finished,
                            before_hash=before[path].content_hash,
                            before_skip=before[path].skip_reason,
                            after_hash=snapshot.content_hash,
                            after_skip=snapshot.skip_reason,
                        )
                        for path, snapshot in plan.entries
                        if path in restored_paths
                    ],
                    fallback_root=cwd,
                )
            finally:
                coordinator.close_window(window)
            result.applied = True
            result.changed = sum(item.changed for item in restored)
            result.error = "\n".join(
                [
                    *(f"{item.path}: {item.reason}" for item in restored if not item.ok),
                    *recovery_notices([item for item in restored if item.recovery_error]),
                ]
            )
        return result, tracker.serialize() if reclassified or result.applied else None

    # The coordinator drains this operation before releasing the session
    # lock and retains the completed result even on caller cancellation.
    try:
        result, updated = await asyncio.to_thread(apply)
        if updated is not None:
            try:
                await owner.save_mutations(updated)
            except OSError as exc:
                result.error = "\n".join(part for part in (result.error, f"Session checkpoint failed: {exc}") if part)
        return result
    finally:
        await asyncio.to_thread(coordinator.close)
