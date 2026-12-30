# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Settle file changes, review tool output and stamp the completed call."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from chrys.foundation.io.result_content import extract_result_images
from chrys.foundation.tool_execution_stamp import write_execution_stamp
from chrys.foundation.tool_kinds import KIND_FILESYSTEM_WRITE
from chrys.foundation.tool_result_metadata import (
    SHELL_BACKGROUND_TASK_METADATA_KEY,
    TOOL_ERROR_KIND_METADATA_KEY,
    TOOL_ERRORED_METADATA_KEY,
    TOOL_INTERRUPTED_METADATA_KEY,
    tool_result_metadata_failure_state,
)
from chrys.foundation.util.sub_agent_context import (
    SUB_AGENT_PROGRESS_METADATA_KEY,
    SUB_AGENT_TRANSCRIPT_FINAL_TEXT_METADATA_KEY,
)
from chrys.service.agent_middleware._metadata_keys import _SLEEP_INTERRUPTED_KEY, _SLEEP_SKIPPED_KEY
from chrys.service.agent_middleware.events.hook_dispatch import fire_after_tool_hooks, tool_may_have_run
from chrys.service.agent_middleware.events.rejection_metadata import (
    hook_confirmation,
    rejection_result_metadata,
    rejection_source,
)
from chrys.service.agent_middleware.events.result_persistence import (
    RESULT_SLEEP_INTERRUPTED_METADATA_KEY,
    RESULT_SLEEP_SKIPPED_METADATA_KEY,
    RESULT_SUB_AGENT_AUDIT_COMPLETE_METADATA_KEY,
    RESULT_SUB_AGENT_INVOCATION_ID_METADATA_KEY,
    RESULT_SUB_AGENT_LOG_FILE_METADATA_KEY,
)
from chrys.service.mutations.pipeline import abort_mutation_tracking, finalize_mutation_tracking

if TYPE_CHECKING:
    from collections.abc import Mapping

    from chrys.foundation.util.sub_agent_context import SubAgentParentResultMetadata
    from chrys.kernel.middleware import FunctionInvocationContext
    from chrys.service.agent_middleware.events.extension_hooks import ExtensionToolHooks
    from chrys.service.agent_middleware.events.hook_dispatch import AfterToolCall
    from chrys.service.hooks.manager import HookManager
    from chrys.service.mutations.coordination import MutationCoordinator
    from chrys.service.mutations.pipeline import MutationContext
    from chrys.service.mutations.tracker import MutationTracker
    from chrys.service.tools.spill import DeferredSpill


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


@dataclass(frozen=True, slots=True)
class ReviewedToolResult:
    """The card and model can receive different text for the same completed call."""

    card_text: str
    model_text: str
    images: list[Any]
    metadata: dict[str, Any]


def _add_sub_agent_metadata(metadata: dict[str, Any], child: SubAgentParentResultMetadata) -> None:
    if child.sub_agent_invocation_id:
        metadata[RESULT_SUB_AGENT_INVOCATION_ID_METADATA_KEY] = child.sub_agent_invocation_id
    if child.sub_agent_log_file:
        metadata[RESULT_SUB_AGENT_LOG_FILE_METADATA_KEY] = child.sub_agent_log_file
    if child.sub_agent_audit_complete:
        metadata[RESULT_SUB_AGENT_AUDIT_COMPLETE_METADATA_KEY] = True
    if child.transcript_final_text is not None:
        metadata[SUB_AGENT_TRANSCRIPT_FINAL_TEXT_METADATA_KEY] = child.transcript_final_text
    if child.progress is not None and (progress := child.progress.to_metadata()):
        metadata[SUB_AGENT_PROGRESS_METADATA_KEY] = progress


async def review_tool_result(
    *,
    call: AfterToolCall,
    context: FunctionInvocationContext,
    invocation_metadata: dict[str, Any],
    metadata: dict[str, Any],
    sub_agent_metadata: SubAgentParentResultMetadata | None,
    deferred_spills: list[DeferredSpill],
    manager: HookManager | None,
    extension_hooks: ExtensionToolHooks | None,
    session_id: str | None,
    profile_name: str,
    workspace_cwd: str,
) -> ReviewedToolResult:
    """Review settled metadata and commit the execution stamp before publishing the card."""
    if call.rejected:
        metadata.update(rejection_result_metadata(invocation_metadata))
    if invocation_metadata.get(_SLEEP_SKIPPED_KEY):
        metadata[RESULT_SLEEP_SKIPPED_METADATA_KEY] = True
    if invocation_metadata.get(_SLEEP_INTERRUPTED_KEY):
        metadata[RESULT_SLEEP_INTERRUPTED_METADATA_KEY] = True
    if sub_agent_metadata is not None:
        _add_sub_agent_metadata(metadata, sub_agent_metadata)
    if call.terminated:
        metadata[TOOL_INTERRUPTED_METADATA_KEY] = True
    if call.errored:
        metadata[TOOL_ERRORED_METADATA_KEY] = True

    # Review can redact error details. Preserve the failure, but stamp only
    # the error kind that survives review.
    if metadata.get("sub_agent_async"):
        # The receipt is already committed. Its child owns the one review of the actual answer.
        write_execution_stamp(context.metadata, context.arguments, outcome="ok", error_kind=None)
        return ReviewedToolResult(call.result_text, call.result_text, [], metadata)
    structured_failed = tool_result_metadata_failure_state(metadata) is True
    # The requested path may have been redirected by a hook or approval.
    # Preserve the effective path independently of the capped execution stamp.
    # A withheld result drops it along with other output metadata.
    if call.kind == KIND_FILESYSTEM_WRITE and metadata.get("file_bytes_changed") is True and not structured_failed:
        path = call.args.get("path")
        if isinstance(path, str) and path:
            metadata["file_changed_path"] = path
    card_text, model_text, _ = await fire_after_tool_hooks(
        call=call,
        context=context,
        metadata=metadata,
        deferred_spills=deferred_spills,
        manager=manager,
        extension_hooks=extension_hooks,
        session_id=session_id,
        profile_name=profile_name,
        workspace_cwd=workspace_cwd,
        failed=structured_failed,
        rejection_source=rejection_source(invocation_metadata) if call.rejected else "",
        hook_confirmation=hook_confirmation(invocation_metadata),
    )
    if not isinstance(context.metadata, dict):
        context.metadata = {}
    if not call.terminated:
        error_kind = metadata.get(TOOL_ERROR_KIND_METADATA_KEY)
        write_execution_stamp(
            context.metadata,
            context.arguments,
            outcome="error" if call.errored or structured_failed else "ok",
            error_kind=call.raised_error_kind or (error_kind if isinstance(error_kind, str) else None),
        )
    return ReviewedToolResult(card_text, model_text, extract_result_images(context.result), metadata)
