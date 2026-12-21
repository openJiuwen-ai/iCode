# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Settle tool mutations before result hooks review the output."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from chrys.foundation.tool_result_metadata import SHELL_BACKGROUND_TASK_METADATA_KEY, tool_result_metadata_failure_state
from chrys.service.agent_middleware.events.hook_dispatch import tool_may_have_run
from chrys.service.mutations.pipeline import abort_mutation_tracking, finalize_mutation_tracking

if TYPE_CHECKING:
    from collections.abc import Mapping

    from chrys.kernel.middleware import FunctionInvocationContext
    from chrys.service.mutations.coordination import MutationCoordinator
    from chrys.service.mutations.pipeline import MutationContext
    from chrys.service.mutations.tracker import MutationTracker


def abort_unexecuted_mutations(
    context: FunctionInvocationContext,
    mut_ctx: MutationContext | None,
    *,
    rejected: bool,
    terminated: bool,
    tracker: MutationTracker | None,
    coordinator: MutationCoordinator | None,
) -> MutationContext | None:
    """Close a skipped call's observation window, or keep its context for finalization."""
    if mut_ctx is None:
        return None

    capture = mut_ctx.shell_capture
    unexecuted_shell = capture is not None and not capture.accepted
    writes_file = mut_ctx.file_mutation is not None
    if rejected or unexecuted_shell or ((terminated or writes_file) and not tool_may_have_run(context)):
        abort_mutation_tracking(mut_ctx, coordinator, tracker=tracker, may_have_run=False)
        return None
    return mut_ctx


async def settle_tool_mutations(
    *,
    generic_metadata: Mapping[str, object],
    shell_metadata: Mapping[str, object] | None,
    tracker: MutationTracker | None,
    coordinator: MutationCoordinator | None,
    mut_ctx: MutationContext | None,
    call_id: str,
    errored: bool,
) -> dict[str, Any]:
    """Merge result metadata and finalize any observation the caller has left open."""
    metadata: dict[str, Any] = dict(generic_metadata)
    if shell_metadata:
        metadata.update(shell_metadata)
    if mut_ctx is None:
        return metadata

    # A structured failure can return without raising. A concurrent writer
    # could own the observed change, so the failed tool must not claim it.
    tool_failed = errored or tool_result_metadata_failure_state(metadata) is True
    try:
        result = await finalize_mutation_tracking(
            tracker,
            mut_ctx,
            call_id,
            coordinator=coordinator,
            tool_errored=tool_failed,
            allow_literal_proof=not tool_failed and SHELL_BACKGROUND_TASK_METADATA_KEY not in metadata,
        )
    except BaseException:
        # Cancellation can propagate after completed shell records have drained.
        # Release remaining resources and truncate only unfinished detection.
        abort_mutation_tracking(mut_ctx, coordinator, tracker=tracker)
        raise

    if result.file_snapshot is not None:
        metadata["file_snapshot"] = result.file_snapshot
    if result.file_before_missing or result.file_after_missing:
        metadata["file_snapshot_missing"] = (result.file_before_missing, result.file_after_missing)
    if result.file_operation is not None:
        metadata["file_mutation_op"] = result.file_operation
    if result.file_bytes_changed is not None:
        metadata["file_bytes_changed"] = result.file_bytes_changed
    if result.file_hashes is not None:
        metadata["file_mutation_hashes"] = result.file_hashes
    if result.file_changed_at is not None:
        metadata["file_changed_at"] = result.file_changed_at
    if result.shell_snapshots:
        metadata["shell_file_snapshots"] = result.shell_snapshots
    return metadata
