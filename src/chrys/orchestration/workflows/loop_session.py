# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Loop-scoped persistent kernel session shared across iterations of one workflow agent node.

When a loop agent node opts into ``context_mode="loop"``, one :class:`LoopNodeSession`
owns its :class:`PreparedAgent`, :class:`KernelConversation`, :class:`AgentSession`,
:class:`ContextManager`, and tools for the lifetime of the enclosing loop activation.
Each iteration still runs through its own :class:`WorkflowAgentShell` (with its own
``activation_id``, ``invocation_id``, incremental usage stats, and per-iteration archive
slice) that temporarily binds to this session while its pass is active.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Mapping
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Protocol

from chrys.foundation.errors import (
    format_exception_log_summary,
    format_exception_traceback_for_log,
)
from chrys.foundation.models.execution_validity import ExecutionValidity, ExecutionValidityLatch
from chrys.foundation.trajectory.ids import new_analytics_id
from chrys.foundation.util.once_close import finish_close
from chrys.orchestration.invoker.acp import AcpInvocationCounters
from chrys.orchestration.invoker.acp_protocol import AcpUpdateTranslator
from chrys.orchestration.invoker.contracts import AbortCause, RunRequest, Unbind
from chrys.orchestration.invoker.kernel import KernelPassObserver
from chrys.orchestration.invoker.origin import BoundEmitter
from chrys.orchestration.invoker.resources import Conversation, OperationBinding, PassResources, PreparedAgent
from chrys.orchestration.workflows.agent_node_build import (
    AgentNodeCallbacks,
    AgentNodeResources,
    KernelNodeParts,
    build_kernel_node,
)
from chrys.service.context.compaction.spill import rollback_spill_records
from chrys.service.context.providers.history import CompressibleHistoryProvider
from chrys.service.session.sub_agent_logs import SubAgentLogStats

if TYPE_CHECKING:
    from pathlib import Path

    from chrys.foundation.models.invocations import InvocationOrigin
    from chrys.foundation.retry import HistorySnapshot
    from chrys.kernel import AgentResponse, ChatResponse
    from chrys.orchestration.invoker.content_projection import ContentProjector
    from chrys.service.approval.policy import ApprovalMode
    from chrys.service.workflows.admission import AgentBinding

logger = logging.getLogger(__name__)


class LoopPassHost(KernelPassObserver, OperationBinding, Protocol):
    """Activation-scoped shell ports routed through one persistent :class:`LoopNodeSession`."""

    @property
    def origin_emitter(self) -> BoundEmitter: ...

    @property
    def invocation_id(self) -> str: ...

    @property
    def stats(self) -> SubAgentLogStats: ...

    def current_projector(self) -> ContentProjector | None: ...

    async def response_ready(self, response: ChatResponse, final: bool) -> None: ...

    async def mark_dirty(self) -> None: ...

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
    ) -> None: ...

    def on_side_call_usage(self, usage_details: Mapping[str, Any]) -> None: ...

    def on_recall_usage(self, usage_details: Mapping[str, Any]) -> None: ...

    async def publish_wire_retry(
        self, message: str, attempt: int, max_attempts: int, delay_seconds: int, exc: BaseException
    ) -> None: ...

    async def publish_service_retry(
        self, message: str, attempt: int, max_attempts: int, delay_seconds: int, exc: BaseException
    ) -> None: ...

    async def interruptible_sleep(self, seconds: int) -> bool: ...


class _ActivePassRouter:
    """Dynamic callback router forwarding persistent-session hooks to the active iteration shell."""

    def __init__(self, validity: ExecutionValidity) -> None:
        self._validity = validity
        self._host: LoopPassHost | None = None
        self._fallback_emitter: BoundEmitter | None = None

    def attach(self, host: LoopPassHost) -> None:
        self._host = host
        self._fallback_emitter = host.origin_emitter

    def detach(self, host: LoopPassHost) -> None:
        if self._host is host:
            self._host = None

    def _require_host(self) -> LoopPassHost:
        if self._host is None:
            raise RuntimeError("No active workflow agent shell is attached to this loop session.")
        return self._host

    # -- KernelPassObserver -------------------------------------------------

    async def begin(self, request: RunRequest, resources: PassResources) -> None:
        await self._require_host().begin(request, resources)

    async def succeeded(self, response: AgentResponse[Any], /) -> None:
        await self._require_host().succeeded(response)

    async def failed(self, error: Exception, /) -> None:
        await self._require_host().failed(error)

    async def finished(self) -> None:
        await self._require_host().finished()

    async def interrupt(self) -> None:
        if self._host is not None:
            await self._host.interrupt()

    def cancelled(self) -> None:
        if self._host is not None:
            self._host.cancelled()

    def abort_cause(self) -> AbortCause | None:
        if self._host is not None:
            return self._host.abort_cause()
        if not self._validity.is_valid:
            return AbortCause.CASCADE
        return None

    # -- AgentNodeCallbacks targets -----------------------------------------

    def content(self) -> ContentProjector | None:
        return self._host.current_projector() if self._host is not None else None

    async def response_ready(self, response: ChatResponse, final: bool) -> None:
        if self._host is not None:
            await self._host.response_ready(response, final)

    async def checkpoint(self) -> None:
        if self._host is not None:
            await self._host.mark_dirty()

    def usage(self, *args: Any, **kwargs: Any) -> None:
        if self._host is not None:
            self._host.on_usage(*args, **kwargs)

    def side_call_usage(self, usage_details: Mapping[str, Any]) -> None:
        if self._host is not None:
            self._host.on_side_call_usage(usage_details)

    def recall_usage(self, usage_details: Mapping[str, Any]) -> None:
        if self._host is not None:
            self._host.on_recall_usage(usage_details)

    async def wire_retry(
        self, message: str, attempt: int, max_attempts: int, delay_seconds: int, exc: BaseException
    ) -> None:
        if self._host is not None:
            await self._host.publish_wire_retry(message, attempt, max_attempts, delay_seconds, exc)

    async def service_retry(
        self, message: str, attempt: int, max_attempts: int, delay_seconds: int, exc: BaseException
    ) -> None:
        if self._host is not None:
            await self._host.publish_service_retry(message, attempt, max_attempts, delay_seconds, exc)

    async def interruptible_sleep(self, seconds: int) -> bool:
        if self._host is not None:
            return await self._host.interruptible_sleep(seconds)
        return not self._validity.is_valid

    def emitter(self) -> BoundEmitter:
        if self._host is not None:
            return self._host.origin_emitter
        if self._fallback_emitter is not None:
            return self._fallback_emitter
        raise RuntimeError("Loop session emitter requested before any activation attached.")


async def _noop_adopt_translator(_translator: AcpUpdateTranslator) -> None:
    return None


def _noop_acp_usage(*_args: Any, **_kwargs: Any) -> None:
    return None


@dataclass(slots=True)
class LoopActivationCheckpoint:
    """Unified rollback boundary for one loop-node activation across history, spills, and extensions.

    Captured on :meth:`LoopNodeSession.acquire`, committed only after outgoing
    edges succeed, rolled back atomically when the activation restarts from
    scratch (``RunIntent.FRESH``), and kept intact across mid-activation
    continue/retry passes.
    """

    session: LoopNodeSession
    parts: KernelNodeParts
    resources: AgentNodeResources
    history_snapshot: HistorySnapshot
    spill_record_ids: frozenset[str] | None
    warning_armed: bool = True
    _active: bool = True
    _rollback_task: asyncio.Task[Any] | None = None

    @property
    def rollback_in_flight(self) -> bool:
        return self._rollback_task is not None and not self._rollback_task.done()

    async def drain_rollback(self) -> None:
        """Wait for any in-flight spill rollback thread to settle before releasing the session."""
        task = self._rollback_task
        if task is not None and not task.done():
            await finish_close(task)

    async def rollback(self, origin: InvocationOrigin, *, seed_item_id: str) -> None:
        """Restore history, discard failed folds, roll back Phase-4 spills cancel-safely, and invalidate extensions."""
        self.parts.backend.restore(self.history_snapshot, discard_published_folds=True)
        self.parts.history.recorder.reset()
        self.parts.reminder.sources.context_warning.restore_armed(self.warning_armed)
        self.parts.approval.end_turn()
        if (
            self.resources.spill_quota is not None
            and self.parts.spill_record_dir is not None
            and self.spill_record_ids is not None
        ):
            rollback_task = asyncio.create_task(
                asyncio.to_thread(
                    rollback_spill_records,
                    self.resources.session_dir,
                    self.resources.spill_quota,
                    directory_prefix=self.parts.spill_record_dir,
                    keep_record_ids=self.spill_record_ids,
                ),
                name=f"chrys.workflow.spill_rollback.{self.session.node_id}",
            )
            self._rollback_task = rollback_task
            try:
                await finish_close(rollback_task)
            finally:
                if self._rollback_task is rollback_task:
                    self._rollback_task = None
        if (scope := self.parts.backend.owner.extension_scope) is not None:
            await scope.rollback_activation(origin, inputs=(seed_item_id,))

    def stage(
        self,
        *,
        activation_id: str,
        usage: Mapping[str, Any],
        origin: InvocationOrigin,
        seed_item_id: str,
    ) -> StagedLoopCommit:
        """End this node's own temporary sandbox grants and stage multi-turn settlement for the loop barrier."""
        self.end_node_turn()
        return StagedLoopCommit(
            checkpoint=self,
            activation_id=activation_id,
            usage=dict(usage),
            origin=origin,
            seed_item_id=seed_item_id,
        )

    def end_node_turn(self) -> None:
        """End this node's own temporary sandbox grants upon node completion."""
        if not self._active:
            return
        self.parts.approval.end_turn()

    def commit(self, *, activation_id: str, usage: Mapping[str, Any]) -> None:
        """Finalize the activation after the loop iteration settles and advance multi-turn state."""
        if not self._active:
            return
        self._active = False
        self.parts.approval.end_turn()
        if (scope := self.parts.backend.owner.extension_scope) is not None:
            scope.end_activation()
        self.session.record_turn_completed(activation_id=activation_id, usage=usage)

    def discard(self) -> None:
        """Release checkpoint tracking when an activation closes without committing."""
        if not self._active:
            return
        self._active = False
        self.parts.approval.end_turn()
        if (scope := self.parts.backend.owner.extension_scope) is not None:
            scope.end_activation()


@dataclass(frozen=True, slots=True)
class StagedLoopCommit:
    """Completed loop-node activation staged until its loop iteration barrier settles.

    Node completion ends temporary sandbox grants immediately so parallel
    siblings do not leak grants, while multi-turn history, spill, and extension
    state commit only once the iteration produces a valid exit value
    (``EvaluateLoopUntil``) and roll back if ``LOOP_NO_VALUE`` triggers a retry.
    """

    checkpoint: LoopActivationCheckpoint
    activation_id: str
    usage: dict[str, Any]
    origin: InvocationOrigin
    seed_item_id: str

    def commit(self) -> None:
        self.checkpoint.commit(activation_id=self.activation_id, usage=self.usage)

    async def rollback(self) -> None:
        try:
            await self.checkpoint.rollback(self.origin, seed_item_id=self.seed_item_id)
        finally:
            self.checkpoint.discard()

    def discard(self) -> None:
        self.checkpoint.discard()


class LoopNodeSession:
    """Persistent kernel runtime shared by one loop agent node across all iterations of a loop."""

    def __init__(
        self,
        *,
        run_id: str,
        loop_id: str,
        loop_activation_id: str,
        node_id: str,
        binding: AgentBinding,
        resources: AgentNodeResources,
        loop_validity: ExecutionValidity | None = None,
    ) -> None:
        if binding.agent.acp is not None:
            raise RuntimeError(f"External ACP agent node {node_id!r} cannot open a loop-persistent session.")
        self._run_id = run_id
        self._loop_id = loop_id
        self._loop_activation_id = loop_activation_id
        self._node_id = node_id
        self._binding = binding
        self._resources = resources
        self._session_scope_id = new_analytics_id()
        self._latch = ExecutionValidityLatch(loop_validity, resources.parent_validity)
        self._router = _ActivePassRouter(self._latch.validity)
        self._prepared = PreparedAgent()
        self._conversation: Conversation | None = None
        self._parts: KernelNodeParts | None = None
        self._turn_index = 0
        self._last_completed_activation = ""
        self._last_turn_usage: dict[str, Any] = {}
        self._close_task: asyncio.Task[None] | None = None

    @property
    def loop_id(self) -> str:
        return self._loop_id

    @property
    def loop_activation_id(self) -> str:
        return self._loop_activation_id

    @property
    def node_id(self) -> str:
        return self._node_id

    @property
    def session_scope_id(self) -> str:
        return self._session_scope_id

    @property
    def is_open(self) -> bool:
        return self._parts is not None and self._conversation is not None

    @property
    def validity(self) -> ExecutionValidity:
        return self._latch.validity

    @property
    def turn_index(self) -> int:
        return self._turn_index

    @property
    def last_completed_activation(self) -> str:
        return self._last_completed_activation

    @property
    def last_turn_usage(self) -> Mapping[str, Any]:
        return self._last_turn_usage

    def set_approval_mode(self, mode: ApprovalMode) -> None:
        """Apply a live approval-mode change whether this loop node is running or idle between iterations."""
        if self._parts is not None:
            self._parts.approval.set_approval_mode(mode)
            if self._parts.sub_agent_tools is not None:
                self._parts.sub_agent_tools.set_approval_mode(mode)

    def record_turn_completed(self, *, activation_id: str, usage: Mapping[str, Any]) -> None:
        """Advance multi-turn accounting and mark the turn boundary once an iteration settles."""
        self._turn_index += 1
        self._last_completed_activation = activation_id
        if usage:
            self._last_turn_usage = dict(usage)
        if self._parts is not None:
            history_state = self._parts.backend.history_state
            if history_state.get("messages"):
                CompressibleHistoryProvider.insert_marker(history_state, self._turn_index)

    async def acquire(
        self,
        host: LoopPassHost,
        *,
        archive_log_dir: Path,
    ) -> tuple[KernelNodeParts, LoopActivationCheckpoint, Unbind]:
        """Open the shared kernel runtime on first use and bind *host* for the active iteration."""
        self._router.attach(host)
        try:
            if self._parts is None or self._conversation is None:
                await self._open_runtime(host, archive_log_dir=archive_log_dir)
            parts = self._parts
            conversation = self._conversation
            if parts is None or conversation is None:
                raise RuntimeError("LoopNodeSession failed to initialize its kernel runtime.")
            parts.trace.reset()
            parts.events.rebind_activation(
                origin=host.origin_emitter.origin,
                invocation_id=host.invocation_id,
                stats=host.stats,
            )
            self.set_approval_mode(self._resources.approval_mode())
            history_snapshot = parts.backend.checkpoint()
            spill_record_ids = (
                frozenset(
                    record.record_id
                    for record in self._resources.spill_quota.catalog_records_under(parts.spill_record_dir)
                )
                if self._resources.spill_quota is not None and parts.spill_record_dir is not None
                else None
            )
            if (scope := parts.backend.owner.extension_scope) is not None:
                scope.begin_activation()
            checkpoint = LoopActivationCheckpoint(
                session=self,
                parts=parts,
                resources=self._resources,
                history_snapshot=history_snapshot,
                spill_record_ids=spill_record_ids,
                warning_armed=parts.reminder.sources.context_warning.armed,
            )
            conversation_unbind = conversation.bind_operation(host)
        except BaseException:
            if self._parts is not None and (scope := self._parts.backend.owner.extension_scope) is not None:
                scope.end_activation()
            self._router.detach(host)
            raise

        def unbind() -> None:
            try:
                conversation_unbind()
            finally:
                self._router.detach(host)

        return parts, checkpoint, unbind

    async def _open_runtime(self, host: LoopPassHost, *, archive_log_dir: Path) -> None:
        async def _open_conversation(conversation: Conversation) -> Conversation:
            conversation.attach_parent_validity(self._latch.validity)
            callbacks = AgentNodeCallbacks(
                observer=self._router,
                content=self._router.content,
                response_ready=self._router.response_ready,
                checkpoint=self._router.checkpoint,
                usage=self._router.usage,
                side_call_usage=self._router.side_call_usage,
                recall_usage=self._router.recall_usage,
                wire_retry=self._router.wire_retry,
                service_retry=self._router.service_retry,
                interruptible_sleep=self._router.interruptible_sleep,
                emitter=self._router.emitter,
                acp_usage=_noop_acp_usage,
                adopt_translator=_noop_adopt_translator,
                acp_counters=AcpInvocationCounters(),
            )
            self._parts = await build_kernel_node(
                conversation,
                binding=self._binding,
                node_id=self._node_id,
                invocation_id=host.invocation_id,
                res=self._resources,
                archive_log_dir=archive_log_dir,
                callbacks=callbacks,
                stats=host.stats,
                persistent_loop_session=True,
                session_scope_id=self._session_scope_id,
                run_id=self._run_id,
            )
            return conversation

        try:
            self._conversation = await self._prepared.open(_open_conversation)
        except BaseException:
            await self._reset_failed_open()
            raise

    async def _reset_failed_open(self) -> None:
        self._prepared.invalidate_conversations("loop_session_open_failed")
        try:
            await self._prepared.aclose()
        except Exception as exc:
            summary = format_exception_log_summary(exc)
            logger.warning("workflow loop node %s: partial session cleanup failed: %s", self._node_id, summary)
            if logger.isEnabledFor(logging.DEBUG):
                logger.debug(
                    "workflow loop node %s: partial session cleanup traceback:\n%s",
                    self._node_id,
                    format_exception_traceback_for_log(exc, summary=summary),
                )
        finally:
            self._prepared = PreparedAgent()
            self._conversation = None
            self._parts = None

    async def close(self) -> None:
        """Close the shared kernel runtime and drain all owned resources; idempotent."""
        self._latch.invalidate(AbortCause.OWNER_CLOSE.value)
        if self._parts is not None:
            self._parts.backend.invalidate_active(AbortCause.OWNER_CLOSE.value)
        if self._close_task is None:
            self._close_task = asyncio.create_task(self._close(), name=f"chrys.workflow.loop_session.{self._node_id}")
        await finish_close(self._close_task)

    async def _close(self) -> None:
        self._latch.invalidate(AbortCause.OWNER_CLOSE.value)
        if self._parts is not None:
            self._parts.backend.invalidate_active(AbortCause.OWNER_CLOSE.value)
        self._prepared.invalidate_conversations(AbortCause.OWNER_CLOSE.value)
        if self._parts is not None:
            try:
                await self._parts.events.flush_progress()
            except Exception as exc:
                logger.debug(
                    "workflow loop node %s: progress flush failed during close: %s",
                    self._node_id,
                    format_exception_log_summary(exc),
                )
        try:
            await self._prepared.aclose()
        finally:
            self._conversation = None
            self._parts = None
            await self._resources.usage_publisher.drain()
