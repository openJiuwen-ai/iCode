# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The workflow shell around one agent-node activation.

One shell per activation: :meth:`WorkflowAgentShell.open` builds a private
kernel or ACP conversation for the node's agent and model binding, :meth:`run`
executes one pass per scheduler attempt, :meth:`abort` converges the in-flight
pass with a caller cause, and :meth:`close` unbinds and releases everything in
reverse. The shell is the third caller of the invoker contract after the main
turn and the sub-agent tool. Inside a pass a kernel node retries a failed
request as the chat agent does, in place on the wire or as a whole run under
service-side storage; across passes the scheduler decides from the
:class:`FailureReport` each attempt yields, and the shell resumes what the
failed pass left: a kernel pass continues its repaired history, an ACP pass
starts a new session.

Every scheduler attempt publishes under its own origin, so a presentation
never folds one attempt's late facts into another.

Kernel nodes are built like the chat agent — builtin, sub-agent, MCP and skill
tools plus the profile's auto-loaded memory — and the ``ask_user`` tool is
dropped whenever the run is headless. No workflow surface shows a per-child
card, so a failed child ends at once instead of pausing; the shell routes the
engine's approval mode and the run's abort to the node's own sub-agents.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Mapping, Sequence
from contextvars import ContextVar
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, Any, Final, Literal

from chrys.foundation.errors import (
    ErrorKind,
    classify_error,
    clean_error_message,
    format_exception_diagnostic,
    format_exception_log_summary,
    format_exception_traceback_for_log,
    is_retryable,
    redact_single_line_log_text,
)
from chrys.foundation.errors.display import display_fields
from chrys.foundation.events.types import (
    InvocationAnswerWithdrawn,
    InvocationMessage,
    InvocationResumed,
    InvocationRetryAttempt,
    InvocationStarted,
)
from chrys.foundation.hosted_tools import HostedToolStatus
from chrys.foundation.i18n.formatting import format_message
from chrys.foundation.models.approval_evidence import stamp_message_source
from chrys.foundation.models.execution_validity import ExecutionValidity, ExecutionValidityLatch
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.foundation.trajectory.context import (
    TRAJECTORY_CONTEXT_KWARG,
    TrajectoryContext,
    trajectory_scope,
    workflow_node_actor,
)
from chrys.foundation.trajectory.ids import new_analytics_id
from chrys.foundation.trajectory.metadata import ensure_analytics_item_id
from chrys.foundation.util.once_close import finish_close
from chrys.kernel import AgentResponse, Message
from chrys.orchestration.invoker.acp import AcpConversation, AcpInvocationCounters
from chrys.orchestration.invoker.acp_protocol import AcpUpdateTranslator
from chrys.orchestration.invoker.attempts import drop_continuation_token, has_live_continuation_token
from chrys.orchestration.invoker.child_history import (
    active_input_message,
    anchor_index,
    resolve_pass_insert_index,
)
from chrys.orchestration.invoker.content_projection import ContentProjector
from chrys.orchestration.invoker.contracts import (
    AbortCause,
    Aborted,
    ContinuationTicket,
    Failed,
    FailureCategory,
    InvocationOutcome,
    Ok,
    OverlappingRun,
    PreparedClosed,
    RunIntent,
    RunRequest,
    StaleContinuation,
    Unbind,
    UnsupportedRequest,
)
from chrys.orchestration.invoker.evidence import InvocationEvidence
from chrys.orchestration.invoker.kernel import KernelConversation
from chrys.orchestration.invoker.origin import BoundEmitter
from chrys.orchestration.invoker.resources import Conversation, PassResources, PreparedAgent
from chrys.orchestration.invoker.runtime import prepare_extensions
from chrys.orchestration.workflows.agent_archive import CoalescedCheckpoint
from chrys.orchestration.workflows.agent_node_build import (
    AcpNodeParts,
    AgentNodeCallbacks,
    AgentNodeResources,
    KernelNodeParts,
    build_acp_node,
    build_kernel_node,
)
from chrys.service.agent_middleware.events.hosted_tools import FinalSegment
from chrys.service.context.compaction.strategy import CompactionRetrySnapshot
from chrys.service.session.history import SessionHistoryManager, stamp_history_item_ids
from chrys.service.session.sub_agent_logs import SubAgentLogStats
from chrys.service.tools.background import TaskScope
from chrys.service.workflows.graph import CONTEXT_MODE_LOOP
from chrys.service.workflows.scheduler import ErrorClass, FailureReport
from chrys.service.workflows.store import WorkflowStorageFailed

if TYPE_CHECKING:
    from chrys.foundation.models.invocations import ContentStatus
    from chrys.kernel import ChatResponse, Content
    from chrys.orchestration.workflows.agent_archive import AgentNodeArchive
    from chrys.orchestration.workflows.loop_session import LoopActivationCheckpoint, LoopNodeSession, StagedLoopCommit
    from chrys.service.approval.policy import ApprovalMode
    from chrys.service.workflows.admission import AgentBinding

logger = logging.getLogger(__name__)

# The shell whose pass the current task runs under; every task the kernel starts for a pass inherits it.
_PASS_SHELL: ContextVar[WorkflowAgentShell | None] = ContextVar("chrys.workflow.pass_shell", default=None)

ABORT_GRACE: Final = 10.0
"""Seconds a timed-out pass may take to converge after its abort before the run task is cancelled."""
_TERMINAL_CAUSES: Final = frozenset({AbortCause.USER_CANCEL, AbortCause.RUN_TERMINAL, AbortCause.OWNER_CLOSE})
# ACP failure categories a new session can overturn; the rest end the same way again.
_RETRYABLE_ACP_CATEGORIES: Final = frozenset({FailureCategory.TRANSPORT, FailureCategory.REMOTE_ERROR})

AttemptKind = Literal["completed", "failed", "cancelled"]


@dataclass(frozen=True, slots=True)
class AgentAttemptResult:
    """How one pass ended: ``completed`` with the response text, ``failed`` with a report, or ``cancelled``."""

    kind: AttemptKind
    text: str = ""
    failure: FailureReport | None = None


class WorkflowAgentShell:
    """One agent activation: a private conversation, one pass per attempt, and the caller's abort latch.

    The shell is both the conversation's operation binding (``request_close`` /
    ``drained``) and the kernel's pass observer; both interfaces are small and
    keep the cancel story in one place.
    """

    def __init__(
        self,
        *,
        binding: AgentBinding,
        node_id: str,
        invocation_id: str,
        resources: AgentNodeResources,
        archive: AgentNodeArchive,
        run_validity: ExecutionValidity | None = None,
        loop_session: LoopNodeSession | None = None,
    ) -> None:
        self._binding = binding
        self._node_id = node_id
        self._invocation_id = invocation_id
        self._resources = resources
        self._archive = archive
        self._loop_session = loop_session
        self._activation_latch = ExecutionValidityLatch(
            loop_session.validity if loop_session is not None else run_validity,
            resources.parent_validity,
        )
        self._archive_attempt = 1
        self._checkpoint: CoalescedCheckpoint | None = None
        self._stats = SubAgentLogStats()
        # The kernel pass's only publisher of model text, and how its open segment ends.
        self._projector: ContentProjector | None = None
        self._pass_status: ContentStatus = "completed"
        self._acp_translators: list[AcpUpdateTranslator] = []
        self._acp_counters = AcpInvocationCounters()
        self._display_name = binding.agent.display_name or binding.agent.name
        self.origin = InvocationOrigin("workflow_node", resources.session_id, invocation_id, None, attempt=1)
        """The origin of the current scheduler attempt; every pass and fact of that attempt carries it."""
        self._emitter = BoundEmitter(resources.bus, self.origin)
        self._prepared = PreparedAgent()
        self._unbind: Unbind | None = None
        self._parts: KernelNodeParts | AcpNodeParts | None = None
        self._is_prepared = False
        self._abort_cause: AbortCause | None = None
        self._run_task: asyncio.Task[InvocationOutcome] | None = None
        self._close_task: asyncio.Task[None] | None = None
        self._ticket: ContinuationTicket | None = None
        self._resume = False
        """Whether the last pass left kernel history for the next attempt to continue."""
        self._withdrawn: tuple[str, ...] = ()
        """The segments of the answer the next attempt's retry input dropped, for its views to withdraw."""
        self._evidence = InvocationEvidence(invocation_id)
        self._passes = 0
        self._usage_total = 0
        self._last_usage_details: dict[str, Any] = {}
        self._turn_index = 0
        self._inherited_from_activation = ""
        self._activation_checkpoint: LoopActivationCheckpoint | None = None
        self._seed_item_id = new_analytics_id()
        self._prompt = ""
        self._active_run_input: list[Any] = []
        self._pass_start_index = 0
        self._pass_anchor_offset: int | None = None

    # ------------------------------------------------------------------ identity

    @property
    def is_prepared(self) -> bool:
        """Whether this activation opened, even if its backend retired before retry."""
        return self._is_prepared

    @property
    def _backend(self) -> KernelConversation | AcpConversation | None:
        return self._parts.backend if self._parts is not None else None

    @property
    def invocation_id(self) -> str:
        return self._invocation_id

    @property
    def loop_session(self) -> LoopNodeSession | None:
        return self._loop_session

    @property
    def origin_emitter(self) -> BoundEmitter:
        return self._emitter

    @property
    def stats(self) -> SubAgentLogStats:
        return self._stats

    @property
    def last_turn_usage(self) -> Mapping[str, Any]:
        return self._last_usage_details

    def current_projector(self) -> ContentProjector | None:
        return self._projector

    async def mark_dirty(self) -> None:
        await self._mark_dirty()

    def on_usage(
        self,
        total: int,
        input_tokens: int = 0,
        output_tokens: int = 0,
        local_tokens: int = 0,
        calibration_ratio: float = 1.0,
        system_overhead_tokens: int = 0,
        cache_hit_tokens: int | None = None,
        _calibration_initialized: bool = False,
        use_local_context_estimate: bool = False,
        *_rest: Any,
    ) -> None:
        self._on_usage(
            total,
            input_tokens,
            output_tokens,
            local_tokens,
            calibration_ratio,
            system_overhead_tokens,
            cache_hit_tokens,
            _calibration_initialized,
            use_local_context_estimate,
            *_rest,
        )

    def on_side_call_usage(self, usage_details: Mapping[str, Any]) -> None:
        self._on_side_call_usage(usage_details, source_kind="last_words")

    def on_recall_usage(self, usage_details: Mapping[str, Any]) -> None:
        self._on_side_call_usage(usage_details, source_kind="context_recall")

    async def publish_wire_retry(
        self, message: str, attempt: int, max_attempts: int, delay_seconds: int, exc: BaseException
    ) -> None:
        await self._publish_wire_retry(message, attempt, max_attempts, delay_seconds, exc)

    async def publish_service_retry(
        self, message: str, attempt: int, max_attempts: int, delay_seconds: int, exc: BaseException
    ) -> None:
        await self._publish_service_retry(message, attempt, max_attempts, delay_seconds, exc)

    async def interruptible_sleep(self, seconds: int) -> bool:
        return await self._interruptible_sleep(seconds)

    def abort_cause(self) -> AbortCause | None:
        """The latched caller cause; also the kernel observer's abort-cause port."""
        if self._abort_cause is not None:
            return self._abort_cause
        if not self._activation_latch.is_valid:
            return AbortCause.CASCADE
        return None

    @property
    def evidence(self) -> InvocationEvidence:
        """Every converged pass of this activation, accumulated."""
        return self._evidence

    # ------------------------------------------------------------------ lifecycle

    async def open(self, prompt: str, *, attempt: int = 1) -> None:
        """Build the conversation, bind this shell as its operation, and announce the invocation."""
        self._bind_attempt(attempt)
        await self._open_backend()
        self._is_prepared = True
        await self._emitter.publish(
            InvocationStarted(
                origin=self.origin,
                agent_name=self._display_name,
                tool_name=self._node_id,
                session_id=self._session_id,
                opening_prompt=self._user_prompt(prompt),
            )
        )

    def _bind_attempt(self, attempt: int) -> None:
        """Publish everything from here on as *attempt*; the previous attempt's pass has drained."""
        if attempt != self.origin.attempt:
            self.origin = replace(self.origin, attempt=attempt)
            self._emitter = BoundEmitter(self._resources.bus, self.origin)

    async def _open_backend(self) -> None:
        if self._loop_session is not None:
            self._parts, self._activation_checkpoint, self._unbind = await self._loop_session.acquire(
                self, archive_log_dir=self._archive.log_dir
            )
            self._turn_index = self._loop_session.turn_index
            self._inherited_from_activation = self._loop_session.last_completed_activation
            return
        conversation = await self._prepared.open(self._open_conversation)
        self._unbind = conversation.bind_operation(self)

    async def _reopen_backend(self) -> FailureReport | None:
        """Open a backend for a retry after the last one was retired; a failure fails only this attempt."""
        try:
            await self._open_backend()
        except WorkflowStorageFailed:
            raise
        except Exception as exc:
            summary = format_exception_log_summary(exc)
            logger.warning("workflow node %s: agent could not reopen: %s", self._node_id, summary)
            if logger.isEnabledFor(logging.DEBUG):
                logger.debug(
                    "workflow node %s: agent reopen traceback:\n%s",
                    self._node_id,
                    format_exception_traceback_for_log(exc, summary=summary),
                )
            # A partial open may have left parts over a rolled-back conversation; the next attempt reopens.
            await self._retire_backend()
            return FailureReport(ErrorClass.AGENT_NON_TRANSIENT, format_exception_diagnostic(exc))
        return None

    async def _retire_backend(self) -> None:
        """End a backend lifetime without ending the activation or its accounting.

        A teardown failure is only logged: the attempt's own result stands, and the next attempt opens anew.
        """
        if self._backend is not None:
            self._backend.invalidate_active("retire_backend")
        self._prepared.invalidate_conversations("retire_backend")
        unbind, self._unbind = self._unbind, None
        if unbind is not None:
            unbind()
        try:
            await self._prepared.aclose()
        except Exception as exc:
            summary = format_exception_log_summary(exc)
            logger.warning("workflow node %s: retired agent did not close cleanly: %s", self._node_id, summary)
            if logger.isEnabledFor(logging.DEBUG):
                logger.debug(
                    "workflow node %s: retired agent close traceback:\n%s",
                    self._node_id,
                    format_exception_traceback_for_log(exc, summary=summary),
                )
        finally:
            self._prepared = PreparedAgent()
            self._parts = None
            self._ticket = None
            self._resume = False

    def stage_loop_activation(self, *, activation_id: str) -> StagedLoopCommit | None:
        """End this node's turn grants now and hand off multi-turn settlement to the loop barrier."""
        checkpoint, self._activation_checkpoint = self._activation_checkpoint, None
        if checkpoint is not None:
            return checkpoint.stage(
                activation_id=activation_id,
                usage=self._last_usage_details,
                origin=self.origin,
                seed_item_id=self._seed_item_id,
            )
        return None

    def release_loop_binding(self) -> None:
        """Synchronously detach from a shared loop session before the next iteration activates."""
        unbind, self._unbind = self._unbind, None
        if unbind is not None:
            unbind()

    async def close(self) -> None:
        """Release the conversation, then drain the session's usage tail (including other publishers).

        Safe to call more than once. The shared drain keeps session persistence behind usage delivery.
        """
        self._activation_latch.invalidate(AbortCause.OWNER_CLOSE.value)
        if self._loop_session is not None:
            rollback_busy = self._activation_checkpoint is not None and self._activation_checkpoint.rollback_in_flight
            if (self._run_task is None or self._run_task.done()) and not rollback_busy:
                self.release_loop_binding()
            else:
                if self._backend is not None:
                    self._backend.invalidate_active(AbortCause.OWNER_CLOSE.value)
                self.request_close(AbortCause.OWNER_CLOSE)
        elif self._backend is not None:
            self._backend.invalidate_active(AbortCause.OWNER_CLOSE.value)
        if self._close_task is None:
            self._close_task = asyncio.create_task(self._close(), name="chrys.workflow.agent.close")
        await finish_close(self._close_task)

    async def _close(self) -> None:
        _PASS_SHELL.set(self)
        self._activation_latch.invalidate(AbortCause.OWNER_CLOSE.value)
        if self._loop_session is not None:
            # Let an in-flight pass or spill rollback unwind before detaching the shared router.
            await self._drain()
            self.release_loop_binding()
        else:
            if self._backend is not None:
                self._backend.invalidate_active(AbortCause.OWNER_CLOSE.value)
            self._prepared.invalidate_conversations(AbortCause.OWNER_CLOSE.value)
            unbind, self._unbind = self._unbind, None
            if unbind is not None:
                unbind()
        await self._flush_progress()
        try:
            if self._loop_session is None:
                if isinstance(self._parts, KernelNodeParts):
                    self._parts.approval.end_turn()
                await self._prepared.aclose()
            if self._checkpoint is not None:
                await self._checkpoint.close()
        finally:
            if self._activation_checkpoint is not None:
                self._activation_checkpoint.discard()
                self._activation_checkpoint = None
            await self._resources.usage_publisher.drain()

    async def _flush_progress(self) -> None:
        if isinstance(self._parts, KernelNodeParts):
            try:
                await self._parts.events.flush_progress()
            except Exception as exc:
                logger.debug(
                    "workflow node %s: progress flush failed: %s", self._node_id, format_exception_log_summary(exc)
                )

    async def run(
        self,
        prompt: str,
        *,
        timeout: float | None,
        trajectory_context: TrajectoryContext | None,
        attempt: int = 1,
    ) -> AgentAttemptResult:
        """Archive this attempt after its pass has drained, including cancellation."""
        self._bind_attempt(attempt)
        self._checkpoint = CoalescedCheckpoint(self._save_transcript)
        self._archive_attempt = attempt
        self._acp_translators.clear()
        result: AgentAttemptResult | None = None
        error = ""
        try:
            if self._backend is None and (failure := await self._reopen_backend()) is not None:
                result = AgentAttemptResult("failed", failure=failure)
                return result
            if trajectory_context is not None:
                trajectory_context = trajectory_context.with_actor(
                    workflow_node_actor(self._resources.session_id, self._invocation_id)
                )
            # Preparation, withdrawals and the pass task all belong to this node attempt.
            with trajectory_scope(trajectory_context):
                result = await self._run(prompt, timeout=timeout, trajectory_context=trajectory_context)
            return result
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            error = format_exception_diagnostic(exc)
            raise
        finally:
            await finish_close(asyncio.create_task(self._finish_attempt(result, error)))

    async def _finish_attempt(self, result: AgentAttemptResult | None, error: str) -> None:
        # Delivery belongs to the pass boundary, even while the activation is
        # retained for outgoing-condition evaluation and possible retries.
        _PASS_SHELL.set(self)
        # The attempt's background commands end with it; a sleep of the next
        # attempt, which shares their scope, says so.
        if (tasks := self._resources.background_tasks) is not None:
            await tasks.wait_stopped(tasks.stop_scope(TaskScope.of(self.origin)))
        await self._flush_progress()
        await self._resources.usage_publisher.drain()
        await self._require_checkpoint().close()
        await self._save_transcript(
            status=result.kind if result is not None else "failed" if error else "cancelled",
            error=result.failure.message if result is not None and result.failure is not None else error,
        )
        if (
            isinstance(self._backend, AcpConversation)
            and result is not None
            and result.failure is not None
            and result.failure.error_class is ErrorClass.AGENT_TIMEOUT
        ):
            await self._retire_backend()

    async def _run(
        self, prompt: str, *, timeout: float | None, trajectory_context: TrajectoryContext | None
    ) -> AgentAttemptResult:
        """Execute one pass for *prompt*; a retry pass resumes what the failed pass left when it can."""
        backend = self._backend
        if backend is None:
            raise RuntimeError("WorkflowAgentShell.run before open")
        if self._run_task is not None and not self._run_task.done():
            raise RuntimeError("an agent pass is already running for this activation")
        if self._abort_cause is not None or not self._activation_latch.is_valid:
            return AgentAttemptResult("cancelled")
        self._prompt = prompt
        if isinstance(self._parts, KernelNodeParts):
            self._parts.trace.context = trajectory_context
        if isinstance(backend, AcpConversation):
            backend.bind_trajectory(
                trajectory_context,
                boundary_operation_id=trajectory_context.innermost_model_operation_id
                if trajectory_context is not None
                else None,
            )
        if trajectory_context is not None and isinstance(self._parts, KernelNodeParts):
            self._parts.run_kwargs["client_kwargs"] = {
                **self._parts.run_kwargs.get("client_kwargs", {}),
                TRAJECTORY_CONTEXT_KWARG: trajectory_context,
            }
        intent = self._next_intent(backend)
        if isinstance(self._parts, KernelNodeParts):
            if intent is RunIntent.FRESH:
                await self._prepare_fresh_pass(self._parts)
            # Prepare outside the pass deadline. A resumed pass keeps the original reminders;
            # a fresh loop iteration or outgoing-edge restart refreshes extension context for the new prompt.
            keep_extension_context = (intent is not RunIntent.FRESH) if self._loop_session is not None else True
            warnings = await prepare_extensions(
                self._parts.backend.owner, self.origin, self._parts.reminder, prompt, keep=keep_extension_context
            )
            for warning in warnings:
                await self._resources.bus.publish(warning)
            if self._abort_cause is not None or not self._activation_latch.is_valid:
                return AgentAttemptResult("cancelled")
        # The pass's begin() withdraws what the retry input dropped, once its views carry the transcript on.
        request, self._withdrawn = self._next_request(backend, intent)
        if self._withdrawn and isinstance(self._parts, KernelNodeParts) and self._parts.backend.owner.extension_scope:
            await self._parts.backend.owner.extension_scope.withdraw(self.origin, self._withdrawn)
        self._passes += 1
        run_task = asyncio.create_task(self._pass(backend, request))
        self._run_task = run_task
        timed_out = False
        try:
            if timeout is None:
                outcome = await run_task
            else:
                done, _pending = await asyncio.wait({run_task}, timeout=timeout)
                if run_task not in done:
                    timed_out = True
                    await self.abort(AbortCause.CALLER_TIMEOUT)
                    done, _pending = await asyncio.wait({run_task}, timeout=ABORT_GRACE)
                    if run_task not in done:
                        run_task.cancel()
                outcome = await run_task
        except asyncio.CancelledError:
            # The runner's attempt task was cancelled around us: converge the pass before leaving.
            if self._abort_cause is None:
                self._abort_cause = AbortCause.RUN_TERMINAL
            backend.latch_abort(self._abort_cause)
            run_task.cancel()
            await asyncio.gather(run_task, return_exceptions=True)
            raise
        except (StaleContinuation, UnsupportedRequest, OverlappingRun, PreparedClosed) as exc:
            self._ticket = None
            return AgentAttemptResult(
                "failed", failure=FailureReport(ErrorClass.AGENT_NON_TRANSIENT, format_exception_diagnostic(exc))
            )
        finally:
            if timed_out and self._abort_cause is AbortCause.CALLER_TIMEOUT:
                self._abort_cause = None  # a timeout ends the pass, not the activation
        return await self._project(outcome, timeout=timeout)

    async def _pass(self, backend: KernelConversation | AcpConversation, request: RunRequest) -> InvocationOutcome:
        """Run the pass marked as this shell's: the kernel's tasks for it inherit the mark with the context."""
        _PASS_SHELL.set(self)
        return await backend.run(request)

    def holds(self, task: asyncio.Task[Any] | None) -> bool:
        """True when *task* is the live pass or one started under it: the run waits for all of them.

        The kernel runs the pass's attempt and each of its tool calls on tasks of its own, and the usage
        callback schedules the progress publishes on others; an event published from any of them reaches
        its subscribers on that task.
        """
        if task is None:
            return False
        return task is self._run_task or task.get_context().get(_PASS_SHELL) is self

    def set_approval_mode(self, mode: ApprovalMode) -> None:
        """Apply the engine's launch policy to the live pass's subsequent tool calls, sub-agents included."""
        if isinstance(self._parts, KernelNodeParts):
            self._parts.approval.set_approval_mode(mode)
            if self._parts.sub_agent_tools is not None:
                self._parts.sub_agent_tools.set_approval_mode(mode)

    def _latch(self, cause: AbortCause) -> None:
        if self._abort_cause is None or self._abort_cause not in _TERMINAL_CAUSES:
            self._abort_cause = cause

    async def abort(self, cause: AbortCause) -> None:
        """Latch *cause* and converge the in-flight pass, if any, tearing its live sub-agents down first."""
        self._latch(cause)
        if cause in _TERMINAL_CAUSES:
            self._activation_latch.invalidate(cause.value)
        backend = self._backend
        if backend is None:
            return
        # Synchronously invalidate the active pass BEFORE awaiting sub-agent
        # cascade so neither the node nor its children can commit during teardown.
        backend.invalidate_active(cause.value)
        if isinstance(self._parts, KernelNodeParts) and self._parts.sub_agent_tools is not None:
            # Running children cancel their attempt, so long inner tool calls stop before the pass
            # task itself is cancelled.
            await self._parts.sub_agent_tools.cascade_abort_all()
        backend.latch_abort(cause)
        handle = backend.active_handle
        if handle is not None:
            await backend.abort(handle, cause)

    # ------------------------------------------------------------------ OperationBinding

    def request_close(self, cause: AbortCause) -> None:
        self._latch(cause)
        self._activation_latch.invalidate(cause.value)
        if self._backend is not None:
            self._backend.latch_abort(cause)
        if self._run_task is not None and not self._run_task.done():
            self._run_task.cancel()

    @property
    def drained(self) -> Awaitable[None]:
        return self._drain()

    async def _drain(self) -> None:
        task = self._run_task
        if task is not None and not task.done():
            await asyncio.gather(task, return_exceptions=True)
        if self._activation_checkpoint is not None:
            await self._activation_checkpoint.drain_rollback()

    # ------------------------------------------------------------------ KernelPassObserver

    async def begin(self, request: RunRequest, resources: PassResources) -> None:
        parts = self._require_kernel_parts()
        withdrawn, self._withdrawn = self._withdrawn, ()
        if request.intent is not RunIntent.FRESH and (not request.messages or self._has_live_continuation_token()):
            # An admitted pass that continues retained work, or polls the response an earlier pass left
            # running, carries the previous attempt's transcript on; the first fact of the attempt, so a
            # presentation starts from that transcript. Delivered whole with the withdrawal of the answer
            # its retry input dropped: a timeout may cancel this pass, and a later attempt carries on
            # from what the views hold by then. Any other pass starts its views anew, with nothing to withdraw.
            await finish_close(asyncio.create_task(self._resume_transcript(request.origin, withdrawn)))
        # Bound before the start hooks, which open the pass's hosted presentation under this origin.
        parts.approval.bind_publisher(self._emitter)
        parts.approval.bind_pass(resources.execution_binding)
        if parts.ask_user is not None:
            parts.ask_user.bind_validity(resources.execution_binding.validity)
        if parts.sleep is not None:
            parts.sleep.bind_validity(resources.execution_binding.validity)
        if parts.hook_commit is not None:
            parts.hook_commit.bind_validity(resources.execution_binding.validity)
        parts.events.bind_origin(request.origin)
        self._projector = ContentProjector(self._emitter, agent_name=self._display_name)
        parts.events.bind_text_segments(self._projector.end_segment)
        self._pass_status = "completed"
        history_messages = parts.history.messages()
        self._pass_start_index = len(history_messages)
        if self._loop_session is not None:
            found = self._activation_slice_start(history_messages)
            self._pass_anchor_offset = (len(history_messages) - found) if found is not None else 1
        else:
            self._pass_anchor_offset = None
        resources.begin()
        self._active_run_input = list(request.messages)
        await self._save_transcript()

    async def succeeded(self, response: AgentResponse[Any], /) -> None:
        if isinstance(self._parts, KernelNodeParts):
            await self._parts.events.reconcile_hosted_response(response.messages)

    async def failed(self, error: Exception, /) -> None:
        self._pass_status = "failed"
        parts = self._require_kernel_parts()
        parts.history.repair_after_failure(
            self._active_run_input,
            self._pass_start_index,
            self._take_unlanded_answer(),
            activation_anchor_id=self._seed_item_id if self._loop_session is not None else None,
            pass_anchor_offset=self._pass_anchor_offset if self._loop_session is not None else None,
        )
        if self._abort_cause is None:
            # An aborted pass can still end in an error; finished() settles its cards as interrupted.
            await parts.events.reject_hosted_attempt(clean_error_message(error), status=HostedToolStatus.FAILED)

    async def finished(self) -> None:
        try:
            if isinstance(self._parts, KernelNodeParts) and (
                self._abort_cause is not None or self._pass_status == "interrupted"
            ):
                # A cut-off pass saved no history: keep its completed tool work and the answer it showed, so the
                # archive shows them and a resumed attempt continues after the work instead of running it again.
                self._parts.history.repair_after_failure(
                    self._active_run_input,
                    self._pass_start_index,
                    self._take_unlanded_answer(),
                    activation_anchor_id=self._seed_item_id if self._loop_session is not None else None,
                    pass_anchor_offset=self._pass_anchor_offset if self._loop_session is not None else None,
                )
            # The pass's open segment ends with it, keeping the text it showed.
            if self._projector is not None:
                await self._projector.finish("interrupted" if self._abort_cause is not None else self._pass_status)
            if isinstance(self._parts, KernelNodeParts) and self._abort_cause is not None:
                # An aborted pass settles no hosted card; a resumed attempt would carry it on still running.
                await self._parts.events.reject_hosted_attempt("Execution interrupted")
        finally:
            if isinstance(self._parts, KernelNodeParts):
                self._parts.approval.bind_pass(None)
                if self._parts.ask_user is not None:
                    self._parts.ask_user.bind_validity(None)
                if self._parts.sleep is not None:
                    self._parts.sleep.bind_validity(None)
                if self._parts.hook_commit is not None:
                    self._parts.hook_commit.bind_validity(None)

    async def interrupt(self) -> None:
        pass

    def cancelled(self) -> None:
        self._pass_status = "interrupted"

    async def response_ready(self, response: ChatResponse, final: bool) -> None:
        """The kernel landed a response: the pass projector shows what it did not stream."""
        del final
        if self._projector is not None:
            shown = self._parts.events.hosted_text_shown if isinstance(self._parts, KernelNodeParts) else None
            await self._projector.response_ready(response, shown=shown)

    def _take_unlanded_answer(self) -> tuple[Content, ...]:
        return self._projector.take_unlanded_answer() if self._projector is not None else ()

    # ------------------------------------------------------------------ construction

    async def _open_conversation(self, conversation: Conversation) -> Conversation:
        conversation.attach_parent_validity(self._activation_latch.validity)
        callbacks = AgentNodeCallbacks(
            observer=self,
            content=lambda: self._projector,
            response_ready=self.response_ready,
            checkpoint=self._mark_dirty,
            usage=self._on_usage,
            side_call_usage=self.on_side_call_usage,
            recall_usage=self.on_recall_usage,
            wire_retry=self._publish_wire_retry,
            service_retry=self._publish_service_retry,
            interruptible_sleep=self._interruptible_sleep,
            emitter=lambda: self._emitter,
            acp_usage=self._on_acp_usage,
            adopt_translator=self._adopt_acp_translator,
            acp_counters=self._acp_counters,
        )
        if self._binding.agent.acp is not None:
            self._parts = build_acp_node(
                conversation,
                binding=self._binding,
                node_id=self._node_id,
                invocation_id=self._invocation_id,
                res=self._resources,
                archive=self._archive,
                callbacks=callbacks,
                parent_validity=conversation.validity,
            )
        else:
            self._parts = await build_kernel_node(
                conversation,
                binding=self._binding,
                node_id=self._node_id,
                invocation_id=self._invocation_id,
                res=self._resources,
                archive=self._archive,
                callbacks=callbacks,
                stats=self._stats,
            )
        # Construction awaits sub-agent registration, MCP connection and skill discovery; a mode
        # change that arrived meanwhile found no parts to apply to, so the launch policy is re-read.
        self.set_approval_mode(self._resources.approval_mode())
        return conversation

    def _on_acp_usage(
        self,
        total: int,
        input_tokens: int,
        output_tokens: int,
        local_tokens: int,
        calibration_ratio: float,
        system_overhead_tokens: int,
        cache_hit_tokens: int | None,
        max_context_tokens: int | None,
        agent_profile: str,
        usage_source_id: str,
        total_usage_tokens: int,
    ) -> None:
        # ACP reports each transport once; the archive and graph summarize the whole activation.
        self._usage_total += total_usage_tokens
        self._stats.record_usage(total, self._usage_total)
        self._resources.usage_publisher.accumulate_invocation_usage(
            total,
            input_tokens=input_tokens,
            output_tokens=output_tokens,
            local_tokens=local_tokens,
            calibration_ratio=calibration_ratio,
            system_overhead_tokens=system_overhead_tokens,
            cache_hit_tokens=cache_hit_tokens,
            max_context_tokens=max_context_tokens,
            agent_profile=agent_profile,
            usage_source_id=usage_source_id,
            authoritative_total=total_usage_tokens,
        )

    async def _resume_transcript(self, origin: InvocationOrigin, withdrawn: tuple[str, ...]) -> None:
        await self._emitter.publish(
            InvocationResumed(origin=origin, agent_name=self._display_name, session_id=self._session_id)
        )
        if withdrawn:
            await self._emitter.publish(
                InvocationAnswerWithdrawn(
                    origin=origin, agent_name=self._display_name, session_id=self._session_id, segment_ids=withdrawn
                )
            )

    # ------------------------------------------------------------------ passes

    def _next_intent(self, backend: KernelConversation | AcpConversation) -> RunIntent:
        """Choose once for both extension preparation and request construction."""
        if self._ticket is not None and (
            isinstance(backend, AcpConversation) or backend.continuation_is_live(self._ticket, self.origin)
        ):
            return RunIntent.RETRY
        if isinstance(backend, KernelConversation) and self._resume:
            return RunIntent.CONTINUE
        return RunIntent.FRESH

    async def _prepare_fresh_pass(self, parts: KernelNodeParts) -> None:
        self._drop_continuation_token()
        if self._loop_session is not None:
            if self._passes and self._activation_checkpoint is not None:
                self._active_run_input = []
                self._pass_start_index = 0
                self._last_usage_details = {}
                await self._activation_checkpoint.rollback(self.origin, seed_item_id=self._seed_item_id)
            parts.reminder.prepare_turn(
                usage=self._loop_session.last_turn_usage,
                preserve_last_words=False,
                preserve_turn_reminders=False,
            )
            return
        if not self._passes:
            return
        # An outgoing edge can fail after the body completed. Retire both the
        # transcript and its recovery buffers before any cancellable setup:
        # even an attempt that fails before begin() writes a terminal archive.
        parts.backend.restart_history()
        parts.history.recorder.reset()
        self._active_run_input = []
        self._pass_start_index = 0
        scope = parts.backend.owner.extension_scope
        if scope is not None:
            await scope.restart()
        parts.reminder.prepare_turn()

    def _next_request(
        self, backend: KernelConversation | AcpConversation, intent: RunIntent
    ) -> tuple[RunRequest, tuple[str, ...]]:
        """Consume the ticket and repair retry input only after preparation succeeds."""
        ticket, self._ticket = self._ticket, None
        if isinstance(backend, KernelConversation) and intent is not RunIntent.FRESH:
            anchor_id = self._seed_item_id if self._loop_session is not None else None
            messages, withdrawn = self._require_kernel_parts().history.retry_input(
                self._seed_input, activation_anchor_id=anchor_id
            )
        else:
            # ACP starts a new session from the prompt even when retrying a failed transport.
            messages, withdrawn = self._seed_input(), ()
        return RunRequest(messages, intent, self.origin, ticket if intent is RunIntent.RETRY else None), withdrawn

    async def _project(self, outcome: InvocationOutcome, *, timeout: float | None) -> AgentAttemptResult:
        self._evidence = self._evidence.add(outcome.effects)
        self._resume = False
        if isinstance(outcome, Ok):
            self._ticket = None
            self._invalidate_service_session_if_prefix_rewritten()
            if isinstance(outcome.backend_payload, AgentResponse):
                # The node's value is the final segment, as a sub-agent's result is; what the agent wrote
                # between tool calls is already in the transcript.
                segment = FinalSegment.of(outcome.backend_payload)
                value, transcript = segment.result, segment.transcript
            else:
                # An ACP result is left alone, since the profile's result mode already chose its extent.
                value = transcript = _response_text(outcome)
                if isinstance(self._backend, AcpConversation) and self._backend.transcript_final_text is not None:
                    transcript = self._backend.transcript_final_text
            await self._emitter.publish(
                InvocationMessage(
                    origin=self.origin,
                    agent_name=self._display_name,
                    text=transcript,
                    is_final=True,
                    session_id=self._session_id,
                )
            )
            return AgentAttemptResult("completed", text=value)
        if isinstance(outcome, Failed):
            self._ticket = outcome.continuation
            self._resume = isinstance(self._parts, KernelNodeParts)
            transient = self._retryable(outcome)
            approved = transient and not self._repeats_hosted_work(outcome)
            error_class = ErrorClass.AGENT_TRANSIENT if transient else ErrorClass.AGENT_NON_TRANSIENT
            return AgentAttemptResult(
                "failed",
                failure=FailureReport(error_class, self._format_failure_message(outcome), backend_approved=approved),
            )
        if not isinstance(outcome, Aborted):
            raise TypeError("Expected an aborted agent outcome after handling success and failure.")
        self._ticket = None
        # An aborted request is abandoned, never polled again: its retry creates a new one. A response
        # still running at the provider may yet run hosted tools that the new request would repeat.
        abandoned_response = self._has_live_continuation_token()
        self._drop_continuation_token()
        if outcome.cause is AbortCause.CALLER_TIMEOUT:
            # The pass's end repaired what the deadline cut off: the next attempt continues from it.
            self._resume = isinstance(self._parts, KernelNodeParts)
            limit = f"{timeout:g}s" if timeout is not None else "its deadline"
            return AgentAttemptResult(
                "failed",
                failure=FailureReport(
                    ErrorClass.AGENT_TIMEOUT,
                    f"no response within {limit}",
                    backend_approved=not abandoned_response and not self._repeats_hosted_work(outcome),
                ),
            )
        return AgentAttemptResult("cancelled")

    def _invalidate_service_session_if_prefix_rewritten(self) -> None:
        """Drop Responses service-side handle when local compaction/folding rewrote history prefix."""
        if (
            self._loop_session is None
            or not isinstance(self._parts, KernelNodeParts)
            or self._activation_checkpoint is None
            or not self._parts.backend.service_session_id
        ):
            return
        before = self._activation_checkpoint.history_snapshot.caller_state
        if not isinstance(before, CompactionRetrySnapshot):
            return
        after = self._parts.compaction.snapshot_retry_state()
        if (
            after.published_fold_count > before.published_fold_count
            or len(after.anchors) > len(before.anchors)
            or after.phase4 != before.phase4
        ):
            self._parts.backend.service_session_id = ""

    def _format_failure_message(self, outcome: Failed) -> str:
        message = redact_single_line_log_text(outcome.error)
        exc = outcome.exception
        if exc is not None and classify_error(exc).kind is ErrorKind.CONTEXT_OVERFLOW:
            max_ctx = self._binding.model.max_context_tokens if self._binding.model is not None else None
            display_message, _ = display_fields(exc, max_context_tokens=max_ctx)
            guidance = (
                redact_single_line_log_text(format_message(display_message)) if display_message is not None else ""
            )
            if max_ctx is not None and "Max Context Window" not in guidance and "max_context_tokens" not in guidance:
                config_hint = f'Check "Max Context Window" (max_context_tokens={max_ctx}) in the model profile.'
                guidance = f"{guidance} {config_hint}".strip()
            if guidance and guidance not in message:
                message = f"{message} ({guidance})" if message else guidance
        return message

    def _retryable(self, outcome: Failed) -> bool:
        """Whether repeating the failed pass can succeed: a clear refusal, quota or configuration error cannot."""
        if outcome.category is not FailureCategory.UNCLASSIFIED:
            return outcome.category in _RETRYABLE_ACP_CATEGORIES
        exception = outcome.exception
        if exception is None:
            return False
        # A stall already outlasted the in-pass retries; a later attempt may find the stream moving again.
        return is_retryable(exception) or classify_error(exception).kind is ErrorKind.STREAM_STALLED

    def _activation_slice_start(self, messages: Sequence[Any]) -> int | None:
        """Locate where this loop activation begins in *messages*, surviving compaction of earlier turns."""
        if self._loop_session is None:
            return None
        return anchor_index(messages, self._seed_item_id)

    def _repeats_hosted_work(self, outcome: Failed | Aborted) -> bool:
        """Whether resuming would run provider-hosted tool calls a second time.

        Resumed history keeps every completed exchange, so only the last request's hosted work is at risk
        — named by the middleware's probe unless the repaired history kept the response that ran it. Under
        service-side storage the history may hold none of the pass, so any hosted work of the pass counts. A
        live continuation token makes the retry a poll of the response already created.
        """
        parts = self._parts
        if not isinstance(parts, KernelNodeParts) or self._has_live_continuation_token():
            return False
        if parts.backend.service_session_storage_enabled:
            return outcome.effects.hosted_observed.observed > 0
        messages = parts.history.messages()
        found = self._activation_slice_start(messages)
        start = found if found is not None else self._pass_start_index
        return bool(parts.hosted_unkept(messages[start:]))

    def _has_live_continuation_token(self) -> bool:
        return isinstance(self._parts, KernelNodeParts) and has_live_continuation_token(self._parts.run_kwargs)

    def _drop_continuation_token(self) -> None:
        if isinstance(self._parts, KernelNodeParts):
            drop_continuation_token(
                self._parts.run_kwargs,
                session=self._backend.session if isinstance(self._backend, KernelConversation) else None,
            )

    async def _interruptible_sleep(self, seconds: int) -> bool:
        for _ in range(max(0, seconds)):
            if self._abort_cause is not None or not self._activation_latch.is_valid:
                return True
            await asyncio.sleep(1)
        return self._abort_cause is not None or not self._activation_latch.is_valid

    # ------------------------------------------------------------------ history

    def _require_checkpoint(self) -> CoalescedCheckpoint:
        if self._checkpoint is None:
            raise RuntimeError("The agent node checkpoint has not been opened.")
        return self._checkpoint

    def _require_kernel_parts(self) -> KernelNodeParts:
        if not isinstance(self._parts, KernelNodeParts):
            raise TypeError("A kernel agent pass requires kernel node resources.")
        return self._parts

    async def _mark_dirty(self) -> None:
        self._require_checkpoint().changed()

    async def _adopt_acp_translator(self, translator: AcpUpdateTranslator) -> None:
        self._acp_translators.append(translator)
        if self._checkpoint is not None:
            translator.on_audit_changed = self._checkpoint.changed
        await self._save_transcript()

    async def _save_transcript(self, *, status: str = "running", error: str = "") -> None:
        state = None
        acp_state = None
        if isinstance(self._backend, AcpConversation):
            acp_state = {
                "prompt": self._user_prompt(self._prompt),
                "translated_updates": [
                    {**item, "attempt": translator.attempt}
                    for translator in self._acp_translators
                    for item in translator.translated_updates
                ],
                "successful_attempt": self._backend.transport_ordinal if status == "completed" else None,
            }
            self._stats.tool_call_count = max(
                (self._backend.completed_tool_calls, *(t.completed_count for t in self._acp_translators))
            )
            self._stats.usage_unreported_attempts = self._backend.usage_unreported_attempts
        elif isinstance(self._parts, KernelNodeParts):
            # Keep message identities while merging into a detached list. This
            # reuses the same recovery merge as Chat without mutating the
            # active model history or deduplicating repeated provider call IDs.
            if self._loop_session is not None:
                full_messages = self._parts.history.messages()
                found = self._activation_slice_start(full_messages)
                if found is not None:
                    sliced_messages = list(full_messages[found:])
                    full_insert = resolve_pass_insert_index(
                        full_messages,
                        pass_start_index=self._pass_start_index,
                        activation_anchor_id=self._seed_item_id,
                        pass_anchor_offset=self._pass_anchor_offset,
                    )
                    insert_index = max(1, min(full_insert - found, len(sliced_messages)))
                else:
                    sliced_messages = []
                    input_message = active_input_message(self._active_run_input)
                    if input_message is not None:
                        sliced_messages.append(input_message)
                    insert_index = len(sliced_messages)
                state = {"messages": sliced_messages}
            else:
                state = dict(self._parts.history.state())
                state["messages"] = list(state.get("messages", []))
                input_message = active_input_message(self._active_run_input)
                if not state["messages"] and input_message is not None:
                    state["messages"].append(input_message)
                insert_index = self._pass_start_index
            manager = SessionHistoryManager()
            manager.bind(state)
            manager.merge_loop_messages(self._parts.history.recorder, insert_index=insert_index)
            stamp_history_item_ids(state)
        extra_meta = (
            {
                "context_mode": CONTEXT_MODE_LOOP,
                "loop_id": self._loop_session.loop_id,
                "turn_index": self._turn_index,
                "inherited_from_activation": self._inherited_from_activation,
            }
            if self._loop_session is not None
            else None
        )
        await self._archive.write(
            attempt=self._archive_attempt,
            status=status,
            error=error,
            state=state,
            acp_state=acp_state,
            stats=self._stats,
            extra_meta=extra_meta,
        )
        if status != "running" and isinstance(self._parts, KernelNodeParts) and self._parts.sub_agent_tools is not None:
            # Children's control records go once the attempt's terminal transcript is on disk, as after
            # a chat turn's save; a running checkpoint is best-effort and may predate a child's result.
            self._parts.sub_agent_tools.finalize_pending_cleanups()

    def _user_prompt(self, prompt: str) -> str:
        """The same user text feeds the conversation and its live presentation."""
        if self._binding.agent.acp is not None and self._binding.instructions_suffix:
            return f"{prompt}\n\n{self._binding.instructions_suffix}"
        return prompt

    def _seed_input(self) -> list[Any]:
        message = Message("user", [self._user_prompt(self._prompt)])
        ensure_analytics_item_id(message.additional_properties, item_id=self._seed_item_id)
        stamp_message_source(message.additional_properties, "workflow_generated")
        return [message]

    # ------------------------------------------------------------------ events

    @property
    def _session_id(self) -> str | None:
        return self._resources.session_id or None

    async def _publish_wire_retry(
        self, message: str, attempt: int, max_attempts: int, delay_seconds: int, exc: BaseException
    ) -> None:
        await self._publish_retry(message, attempt, max_attempts, delay_seconds, exc, scope="wire")

    async def _publish_service_retry(
        self, message: str, attempt: int, max_attempts: int, delay_seconds: int, exc: BaseException
    ) -> None:
        await self._publish_retry(message, attempt, max_attempts, delay_seconds, exc, scope="run")

    async def _publish_retry(
        self,
        message: str,
        attempt: int,
        max_attempts: int,
        delay_seconds: int,
        exc: BaseException,
        *,
        scope: Literal["wire", "run"],
    ) -> None:
        emitter = self._emitter
        if isinstance(self._parts, KernelNodeParts) and not self._has_live_continuation_token():
            # The retried request's hosted cards will not finish; a poll of a created response still may.
            await self._parts.events.reject_hosted_attempt(message)
        max_ctx = self._binding.model.max_context_tokens if self._binding.model is not None else None
        display_message, display_hint = display_fields(exc, retry_notice=True, max_context_tokens=max_ctx)
        await emitter.publish(
            InvocationRetryAttempt(
                scope=scope,
                origin=emitter.origin,
                agent_name=self._display_name,
                message=message,
                attempt=attempt,
                max_attempts=max_attempts,
                delay_seconds=delay_seconds,
                session_id=self._session_id,
                display_message=display_message,
                display_hint=display_hint,
            )
        )

    def _on_side_call_usage(self, usage_details: Mapping[str, Any], *, source_kind: str = "last_words") -> None:
        """Charge side-call spend (last-words summary or context recall) without replacing context window."""
        self._resources.usage_publisher.accumulate_side_call_usage(
            usage_details,
            agent_profile=self._binding.agent.name,
            usage_source_id=f"{self._invocation_id}:{source_kind}",
            max_context_tokens=self._binding.model.max_context_tokens if self._binding.model is not None else None,
        )
        self._usage_total += int(usage_details.get("total_token_count") or 0)
        if isinstance(self._parts, KernelNodeParts):
            self._parts.events.record_usage(self._stats.total_tokens, self._usage_total)

    # Positional args mirror UsageTrackingMiddleware._fire_callback. New fields must be named and
    # forwarded here as well: *_rest tolerates extra arguments but does not account for their values.
    def _on_usage(
        self,
        total: int,
        input_tokens: int = 0,
        output_tokens: int = 0,
        local_tokens: int = 0,
        calibration_ratio: float = 1.0,
        system_overhead_tokens: int = 0,
        cache_hit_tokens: int | None = None,
        _calibration_initialized: bool = False,
        use_local_context_estimate: bool = False,
        *_rest: Any,
    ) -> None:
        self._usage_total += total
        window_input_tokens = local_tokens if use_local_context_estimate else input_tokens
        window_total_tokens = window_input_tokens + output_tokens if use_local_context_estimate else total
        self._last_usage_details = {
            "input_token_count": window_input_tokens,
            "output_token_count": output_tokens,
            "total_token_count": window_total_tokens,
        }
        if isinstance(self._parts, KernelNodeParts):
            self._parts.events.record_usage(window_total_tokens, self._usage_total)
        self._resources.usage_publisher.accumulate_invocation_usage(
            total,
            input_tokens=input_tokens,
            output_tokens=output_tokens,
            local_tokens=local_tokens,
            calibration_ratio=calibration_ratio,
            system_overhead_tokens=system_overhead_tokens,
            cache_hit_tokens=cache_hit_tokens,
            max_context_tokens=self._binding.model.max_context_tokens if self._binding.model is not None else None,
            agent_profile=self._binding.agent.name,
            usage_source_id=self._invocation_id,
            use_local_context_estimate=use_local_context_estimate,
        )


def _response_text(outcome: Ok) -> str:
    return "".join(
        segment.text for segment in outcome.segments if segment.type == "text" and isinstance(segment.text, str)
    ).strip()
