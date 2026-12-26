# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The last step before a tool runs: take the right to run the version the hooks checked.

Innermost in every function-middleware chain whose outer event middleware
(``ToolEventMiddleware`` / ``SubAgentEventMiddleware``) checks calls with
``before_tool_call`` hooks. Everything before it prepares the call (file
locks, approval, an approval edit and its recheck); here the call's
``HookOperation`` is committed synchronously, so nothing changes between the
check and the state change. A call the hooks did not check through to the
end, whose arguments differ from that version, or whose operation ended
meanwhile, does not run. A call with no operation at all reached this chain
without the hook check: a wiring error, refused rather than run unchecked.
"""

from __future__ import annotations

import asyncio
import logging
from typing import TYPE_CHECKING

from chrys.kernel.middleware import FunctionMiddleware
from chrys.service.agent_middleware._metadata_keys import _APPROVAL_ATTEMPT_KEY, _HOOK_OPERATION_KEY, _SHELL_CAPTURE_KEY
from chrys.service.agent_middleware.events.hook_dispatch import is_mutable_tool_args, reject_tool_call
from chrys.service.approval.lifecycle import ApprovalAttempt
from chrys.service.hooks.operation import HookOperation
from chrys.service.mutations.tracker import ShellCapture

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from chrys.foundation.models.execution_validity import ExecutionValidity
    from chrys.kernel.middleware import FunctionInvocationContext
    from chrys.service.hooks.operation import CommitRefusal

logger = logging.getLogger(__name__)

_REFUSALS: dict[CommitRefusal, str] = {
    "unchecked": "Tool call was not run: the before_tool_call hooks did not finish checking it.",
    "changed": "Tool call was not run: its arguments changed after the before_tool_call hooks checked them.",
    "committed": "Tool call was not run: it already ran.",
}


def commit_tool_execution(
    context: FunctionInvocationContext,
    *,
    validity: ExecutionValidity | None = None,
    require_hook_operation: bool = True,
) -> CommitRefusal | None:
    """Synchronously validate execution lifetime, commit checked hook arguments, and claim approval execution.

    Shared by ``HookCommitMiddleware`` (all normal tools), ``SleepMiddleware``
    (short-circuit sleep execution), and ``AskUserMiddleware`` (short-circuit
    host interaction). Runs with zero ``await`` points:

    * An expired validity always raises ``asyncio.CancelledError`` (and
      finalizes any attached ``ApprovalAttempt`` as interrupted) rather than
      producing a normal tool rejection result.
    * Non-expired hook/commit refusals write the standard rejection result and
      finalize any attached ``ApprovalAttempt`` with ``reason_code="commit_refused"``.
    * On success, any attached ``ApprovalAttempt`` takes its one-shot execution
      permit and emits ``approval.resolved`` synchronously via ``emit_soon``.
    """
    metadata = context.metadata if isinstance(context.metadata, dict) else {}
    raw_attempt = metadata.get(_APPROVAL_ATTEMPT_KEY)
    attempt = raw_attempt if isinstance(raw_attempt, ApprovalAttempt) else None

    if attempt is not None and not attempt.validity.is_valid:
        attempt.finalize_expired()
        raise asyncio.CancelledError(attempt.validity.invalidation_reason or "execution invalidated")
    if validity is not None and not validity.is_valid:
        if attempt is not None:
            attempt.finalize_expired()
        raise asyncio.CancelledError(validity.invalidation_reason or "execution invalidated")

    operation = metadata.get(_HOOK_OPERATION_KEY)
    if isinstance(operation, HookOperation):
        arguments = context.arguments if is_mutable_tool_args(context.arguments) else {}
        refusal = operation.commit_arguments(arguments)
        if refusal is not None:
            if refusal == "invalidated":
                if attempt is not None:
                    attempt.finalize_blocked("commit_refused")
                reject_tool_call(
                    context, f"Tool call was dropped before it ran ({operation.end_reason or 'invalidated'})."
                )
            else:
                if attempt is not None:
                    attempt.finalize_blocked("commit_refused")
                reject_tool_call(context, _REFUSALS[refusal])
            return refusal
    elif require_hook_operation:
        logger.error("Tool %r reached the commit step without a hook check; refused", context.function.name)
        if attempt is not None:
            attempt.finalize_blocked("commit_refused")
        reject_tool_call(context, _REFUSALS["unchecked"])
        return "unchecked"

    if attempt is not None:
        if not attempt.try_commit_execution():
            if not attempt.validity.is_valid:
                attempt.finalize_expired()
                raise asyncio.CancelledError(attempt.validity.invalidation_reason or "execution invalidated")
            attempt.finalize_blocked("commit_refused")
            reject_tool_call(context, _REFUSALS["committed"])
            return "committed"
        attempt.finalize_approved_execution()

    capture = metadata.pop(_SHELL_CAPTURE_KEY, None)
    if isinstance(capture, ShellCapture):
        capture.accept()
    return None


async def prepare_and_commit_tool_execution(
    context: FunctionInvocationContext, *, validity: ExecutionValidity | None, require_hook_operation: bool
) -> CommitRefusal | None:
    """Observe only eligible calls. The synchronous commit repeats every check after the wait."""
    metadata = context.metadata if isinstance(context.metadata, dict) else {}
    capture = metadata.get(_SHELL_CAPTURE_KEY)
    if isinstance(capture, ShellCapture) and capture.prepare is not None:
        attempt = metadata.get(_APPROVAL_ATTEMPT_KEY)
        operation = metadata.get(_HOOK_OPERATION_KEY)
        arguments = dict(context.arguments) if is_mutable_tool_args(context.arguments) else {}
        if (
            (validity is None or validity.is_valid)
            and (not isinstance(attempt, ApprovalAttempt) or attempt.validity.is_valid)
            and (
                operation.check_arguments(arguments) is None
                if isinstance(operation, HookOperation)
                else not require_hook_operation
            )
        ):
            prepare, capture.prepare = capture.prepare, None
            await prepare(arguments)
            if not isinstance(operation, HookOperation) and arguments != context.arguments:
                if isinstance(attempt, ApprovalAttempt):
                    attempt.finalize_blocked("commit_refused")
                reject_tool_call(context, _REFUSALS["changed"])
                return "changed"
    return commit_tool_execution(context, validity=validity, require_hook_operation=require_hook_operation)


class HookCommitMiddleware(FunctionMiddleware):
    """Commit the call's checked version, then run the tool; refuse a call that may not run."""

    def __init__(self) -> None:
        self._validity: ExecutionValidity | None = None

    def bind_validity(self, validity: ExecutionValidity | None) -> None:
        """Bind the active pass's fixed execution validity; cleared when the pass ends."""
        self._validity = validity

    async def process(
        self,
        context: FunctionInvocationContext,
        call_next: Callable[[], Awaitable[None]],
    ) -> None:
        if (
            await prepare_and_commit_tool_execution(context, validity=self._validity, require_hook_operation=True)
            is not None
        ):
            return
        await call_next()
