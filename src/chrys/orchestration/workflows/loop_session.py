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
import contextlib
import logging
from collections.abc import Callable, Generator, Mapping
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from chrys.foundation.errors import (
    format_exception_log_summary,
    format_exception_traceback_for_log,
)
from chrys.foundation.events.types import InvocationProgress
from chrys.foundation.models.execution_validity import ExecutionValidity, ExecutionValidityLatch
from chrys.foundation.trajectory.ids import new_analytics_id
from chrys.foundation.util.once_close import finish_close
from chrys.orchestration.invoker.contracts import AbortCause, RunRequest, Unbind
from chrys.orchestration.invoker.origin import BoundEmitter
from chrys.orchestration.invoker.resources import Conversation, OperationBinding, PassResources, PreparedAgent
from chrys.orchestration.workflows.agent_node_build import (
    AgentNodeResources,
    KernelNodeCallbacks,
    KernelNodeParts,
    LoopScope,
    build_kernel_node,
)
from chrys.service.context.compaction.spill import rollback_spill_records
from chrys.service.context.providers.history import CompressibleHistoryProvider
from chrys.service.session.sub_agent_logs import SubAgentLogStats
from chrys.service.workflows.store import WorkflowStorageFailed

if TYPE_CHECKING:
    from pathlib import Path

    from chrys.foundation.models.invocations import InvocationOrigin
    from chrys.foundation.retry import HistorySnapshot
    from chrys.kernel import AgentResponse, ChatResponse
    from chrys.orchestration.invoker.content_projection import ContentProjector
    from chrys.orchestration.workflows.agent_archive import AgentNodeArchive
    from chrys.service.agent_middleware.system_reminder import ServiceCatalogs
    from chrys.service.approval.policy import ApprovalMode
    from chrys.service.workflows.admission import AgentBinding

logger = logging.getLogger(__name__)


class _ActivationMetering:
    """Activation-scoped side-call metering that outlives pass detach until commit/discard.

    Only invoked when the active pass callbacks are detached (e.g. during post-attempt
    ``LOOP_NO_VALUE`` rollback), so ``_detached_usage_tokens`` tracks exactly the delta
    that has not yet been persisted in the activation's node archive.
    """

    __slots__ = ("_detached_usage_tokens", "_recall_usage", "_side_call_usage")

    def __init__(
        self,
        *,
        side_call_usage: Callable[[Mapping[str, Any]], None],
        recall_usage: Callable[[Mapping[str, Any]], None],
    ) -> None:
        self._side_call_usage = side_call_usage
        self._recall_usage = recall_usage
        self._detached_usage_tokens = 0

    def side_call_usage(self, usage_details: Mapping[str, Any]) -> None:
        self._side_call_usage(usage_details)
        self._detached_usage_tokens += max(0, int(usage_details.get("total_token_count") or 0))

    def recall_usage(self, usage_details: Mapping[str, Any]) -> None:
        self._recall_usage(usage_details)
        self._detached_usage_tokens += max(0, int(usage_details.get("total_token_count") or 0))

    def take_detached_usage_tokens(self) -> int:
        tokens = self._detached_usage_tokens
        self._detached_usage_tokens = 0
        return tokens


class _ActivePassRouter:
    """Dynamic callback router forwarding persistent-session hooks to the active iteration callbacks."""

    def __init__(self, validity: ExecutionValidity) -> None:
        self._validity = validity
        self._callbacks: KernelNodeCallbacks | None = None
        self._metering: _ActivationMetering | None = None
        self._fallback_emitter: BoundEmitter | None = None
        self._inflight = 0
        self._idle = asyncio.Event()
        self._idle.set()

    def attach(self, callbacks: KernelNodeCallbacks) -> None:
        self._callbacks = callbacks
        self._fallback_emitter = callbacks.emitter()

    def detach(self, callbacks: KernelNodeCallbacks) -> None:
        if self._callbacks is callbacks:
            self._fallback_emitter = callbacks.emitter()
            self._callbacks = None

    def attach_metering(self, metering: _ActivationMetering) -> None:
        self._metering = metering

    def detach_metering(self, metering: _ActivationMetering) -> None:
        if self._metering is metering:
            self._metering = None

    def clear_metering(self) -> None:
        self._metering = None

    async def drain(self) -> None:
        """Wait for any in-flight forwarded router call to finish."""
        await self._idle.wait()

    @contextlib.contextmanager
    def _track_call(self) -> Generator[None]:
        self._inflight += 1
        self._idle.clear()
        try:
            yield
        finally:
            self._inflight -= 1
            if self._inflight == 0:
                self._idle.set()

    def _require_callbacks(self) -> KernelNodeCallbacks:
        if self._callbacks is None:
            raise RuntimeError("No active workflow agent shell is attached to this loop session.")
        return self._callbacks

    def callbacks(self) -> KernelNodeCallbacks:
        """Build the single persistent callback bundle wired into the shared kernel runtime."""
        return KernelNodeCallbacks(
            observer=self,
            content=self.content,
            response_ready=self.response_ready,
            checkpoint=self.checkpoint,
            usage=self.usage,
            side_call_usage=self.side_call_usage,
            recall_usage=self.recall_usage,
            wire_retry=self.wire_retry,
            service_retry=self.service_retry,
            interruptible_sleep=self.interruptible_sleep,
            emitter=self.emitter,
        )

    # -- KernelPassObserver -------------------------------------------------

    async def begin(self, request: RunRequest, resources: PassResources) -> None:
        callbacks = self._require_callbacks()
        with self._track_call():
            await callbacks.observer.begin(request, resources)

    async def succeeded(self, response: AgentResponse[Any], /) -> None:
        callbacks = self._require_callbacks()
        with self._track_call():
            await callbacks.observer.succeeded(response)

    async def failed(self, error: Exception, /) -> None:
        callbacks = self._require_callbacks()
        with self._track_call():
            await callbacks.observer.failed(error)

    async def finished(self) -> None:
        callbacks = self._require_callbacks()
        with self._track_call():
            await callbacks.observer.finished()

    async def interrupt(self) -> None:
        if (callbacks := self._callbacks) is None:
            return
        with self._track_call():
            await callbacks.observer.interrupt()

    def cancelled(self) -> None:
        if self._callbacks is not None:
            self._callbacks.observer.cancelled()

    def abort_cause(self) -> AbortCause | None:
        if self._callbacks is not None:
            return self._callbacks.observer.abort_cause()
        if not self._validity.is_valid:
            return AbortCause.CASCADE
        return None

    # -- KernelNodeCallbacks targets ----------------------------------------

    def content(self) -> ContentProjector | None:
        return self._callbacks.content() if self._callbacks is not None else None

    async def response_ready(self, response: ChatResponse, final: bool) -> None:
        if (callbacks := self._callbacks) is None:
            return
        with self._track_call():
            await callbacks.response_ready(response, final)

    async def checkpoint(self) -> None:
        if (callbacks := self._callbacks) is None:
            return
        with self._track_call():
            await callbacks.checkpoint()

    def usage(self, *args: Any, **kwargs: Any) -> None:
        if self._callbacks is not None:
            self._callbacks.usage(*args, **kwargs)

    def side_call_usage(self, usage_details: Mapping[str, Any]) -> None:
        if self._callbacks is not None:
            self._callbacks.side_call_usage(usage_details)
        elif self._metering is not None:
            self._metering.side_call_usage(usage_details)

    def recall_usage(self, usage_details: Mapping[str, Any]) -> None:
        if self._callbacks is not None:
            target = self._callbacks.recall_usage or self._callbacks.side_call_usage
            target(usage_details)
        elif self._metering is not None:
            self._metering.recall_usage(usage_details)

    async def wire_retry(
        self, message: str, attempt: int, max_attempts: int, delay_seconds: int, exc: BaseException
    ) -> None:
        if (callbacks := self._callbacks) is None:
            return
        with self._track_call():
            await callbacks.wire_retry(message, attempt, max_attempts, delay_seconds, exc)

    async def service_retry(
        self, message: str, attempt: int, max_attempts: int, delay_seconds: int, exc: BaseException
    ) -> None:
        if (callbacks := self._callbacks) is None:
            return
        with self._track_call():
            await callbacks.service_retry(message, attempt, max_attempts, delay_seconds, exc)

    async def interruptible_sleep(self, seconds: int) -> bool:
        if (callbacks := self._callbacks) is None:
            return not self._validity.is_valid
        with self._track_call():
            return await callbacks.interruptible_sleep(seconds)

    def emitter(self) -> BoundEmitter:
        callbacks = self._callbacks
        if callbacks is not None:
            current = callbacks.emitter()
            self._fallback_emitter = current
            return current
        if self._fallback_emitter is not None:
            return self._fallback_emitter
        raise RuntimeError("Loop session emitter requested before any activation attached.")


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
    spill_record_keys: frozenset[tuple[str, str]] | None
    warning_armed: bool = True
    service_catalogs: ServiceCatalogs | None = None
    detach_metering: Callable[[], None] | None = None
    take_detached_usage_tokens: Callable[[], int] | None = None
    _active: bool = True
    _turn_open: bool = True
    _rollback_task: asyncio.Task[None] | None = None

    @property
    def is_active(self) -> bool:
        return self._active

    @property
    def rollback_in_flight(self) -> bool:
        return self._rollback_task is not None and not self._rollback_task.done()

    async def drain_rollback(self) -> None:
        """Wait for any in-flight spill or extension rollback to settle before releasing the session."""
        task = self._rollback_task
        if task is not None and not task.done():
            with contextlib.suppress(Exception):
                await finish_close(task)

    def end_turn(self) -> None:
        """End this activation's current temporary sandbox grants once per attempt; idempotent."""
        if not self._turn_open:
            return
        self._turn_open = False
        self.parts.approval.end_turn()

    async def _run_async_rollback(
        self,
        origin: InvocationOrigin,
        *,
        seed_item_id: str,
        archive: AgentNodeArchive | None = None,
        archive_attempt: int | None = None,
        agent_name: str = "",
        context_tokens: int = 0,
    ) -> None:
        primary_error: Exception | None = None
        if (
            self.resources.spill_quota is not None
            and self.parts.spill_record_dir is not None
            and self.spill_record_keys is not None
        ):
            try:
                await asyncio.to_thread(
                    rollback_spill_records,
                    self.resources.session_dir,
                    self.resources.spill_quota,
                    directory_prefix=self.parts.spill_record_dir,
                    keep_record_keys=self.spill_record_keys,
                )
            except Exception as exc:
                primary_error = exc
        if (scope := self.parts.backend.owner.extension_scope) is not None:
            try:
                await scope.rollback_activation(origin, inputs=(seed_item_id,))
            except Exception as exc:
                if primary_error is None:
                    primary_error = exc
                else:
                    summary = format_exception_log_summary(exc)
                    logger.warning(
                        "workflow loop node %s: extension rollback failed after spill rollback error: %s",
                        self.session.node_id,
                        summary,
                    )
                    if logger.isEnabledFor(logging.DEBUG):
                        logger.debug(
                            "workflow loop node %s: extension rollback traceback:\n%s",
                            self.session.node_id,
                            format_exception_traceback_for_log(exc, summary=summary),
                        )
            finally:
                await self.resources.usage_publisher.drain()
                delta_tokens = self.take_detached_usage_tokens() if self.take_detached_usage_tokens is not None else 0
                if archive is not None and archive_attempt is not None and delta_tokens > 0:
                    updated_usage = None
                    try:
                        updated_usage = await archive.add_usage_tokens(archive_attempt, delta_tokens)
                    except Exception as exc:
                        if primary_error is None:
                            primary_error = exc
                        elif isinstance(exc, WorkflowStorageFailed) and not isinstance(
                            primary_error, WorkflowStorageFailed
                        ):
                            summary = format_exception_log_summary(primary_error)
                            logger.warning(
                                "workflow loop node %s: rollback error superseded by archive usage storage failure: %s",
                                self.session.node_id,
                                summary,
                            )
                            primary_error = exc
                        else:
                            summary = format_exception_log_summary(exc)
                            logger.warning(
                                "workflow loop node %s: failed to record rollback extension usage in node archive: %s",
                                self.session.node_id,
                                summary,
                            )
                            if logger.isEnabledFor(logging.DEBUG):
                                logger.debug(
                                    "workflow loop node %s: archive usage update traceback:\n%s",
                                    self.session.node_id,
                                    format_exception_traceback_for_log(exc, summary=summary),
                                )
                    if updated_usage is not None:
                        try:
                            await self.resources.bus.publish(
                                InvocationProgress(
                                    origin=origin,
                                    agent_name=agent_name,
                                    tool_call_count=updated_usage.tool_calls,
                                    total_tokens=context_tokens,
                                    total_usage_tokens=updated_usage.usage_tokens,
                                    usage_unreported_attempts=updated_usage.unreported_attempts,
                                    session_id=self.resources.session_id or None,
                                )
                            )
                        except Exception as exc:
                            summary = format_exception_log_summary(exc)
                            logger.warning(
                                "workflow loop node %s: failed to publish rollback progress update: %s",
                                self.session.node_id,
                                summary,
                            )
                            if logger.isEnabledFor(logging.DEBUG):
                                logger.debug(
                                    "workflow loop node %s: rollback progress publish traceback:\n%s",
                                    self.session.node_id,
                                    format_exception_traceback_for_log(exc, summary=summary),
                                )
        if primary_error is not None:
            raise primary_error

    async def rollback(
        self,
        origin: InvocationOrigin,
        *,
        seed_item_id: str,
        reopen_attempt: bool = False,
        archive: AgentNodeArchive | None = None,
        archive_attempt: int | None = None,
        agent_name: str = "",
        context_tokens: int = 0,
    ) -> None:
        """Restore history, discard failed folds, roll back Phase-4 spills cancel-safely, and invalidate extensions.

        When *reopen_attempt* is true (an outgoing-edge failure restarting the
        same activation from scratch), temporary grants from the failed attempt
        are revoked now and the fresh retry attempt gets its own cleanup window.
        """
        if not self._active:
            return
        self.end_turn()
        self.parts.backend.restore(self.history_snapshot, discard_published_folds=True)
        self.parts.history.recorder.reset()
        self.parts.reminder.sources.context_warning.restore_armed(self.warning_armed)
        self.parts.reminder.clear_service_catalogs()
        if self.service_catalogs is not None:
            self.parts.reminder.restore_prefix(self.service_catalogs)
        task = asyncio.create_task(
            self._run_async_rollback(
                origin,
                seed_item_id=seed_item_id,
                archive=archive,
                archive_attempt=archive_attempt,
                agent_name=agent_name,
                context_tokens=context_tokens,
            ),
            name=f"chrys.workflow.activation_rollback.{self.session.node_id}",
        )
        self._rollback_task = task
        try:
            await finish_close(task)
        finally:
            if self._rollback_task is task:
                self._rollback_task = None
        if reopen_attempt and self._active:
            self._turn_open = True

    def stage(
        self,
        *,
        activation_id: str,
        usage: Mapping[str, Any],
        origin: InvocationOrigin,
        seed_item_id: str,
        archive: AgentNodeArchive | None = None,
        archive_attempt: int | None = None,
        agent_name: str = "",
        context_tokens: int = 0,
    ) -> StagedLoopCommit:
        """End this node's own temporary sandbox grants and stage multi-turn settlement for the loop barrier."""
        self.end_turn()
        return StagedLoopCommit(
            checkpoint=self,
            activation_id=activation_id,
            usage=dict(usage),
            origin=origin,
            seed_item_id=seed_item_id,
            archive=archive,
            archive_attempt=archive_attempt,
            agent_name=agent_name,
            context_tokens=context_tokens,
        )

    def _finish_activation(self) -> bool:
        """Close the activation boundary once, revoking grants, ending extension scope, and detaching metering."""
        if not self._active:
            return False
        self._active = False
        self.end_turn()
        try:
            if (scope := self.parts.backend.owner.extension_scope) is not None:
                scope.end_activation()
        finally:
            if self.detach_metering is not None:
                self.detach_metering()
        return True

    def commit(self, *, activation_id: str, usage: Mapping[str, Any]) -> None:
        """Finalize the activation after the loop iteration settles and advance multi-turn state."""
        if not self._finish_activation():
            return
        self.session.record_turn_completed(activation_id=activation_id, usage=usage)

    def discard(self) -> None:
        """Release checkpoint tracking when an activation closes without committing."""
        self._finish_activation()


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
    archive: AgentNodeArchive | None = None
    archive_attempt: int | None = None
    agent_name: str = ""
    context_tokens: int = 0

    def commit(self) -> None:
        self.checkpoint.commit(activation_id=self.activation_id, usage=self.usage)

    async def rollback(self) -> None:
        if not self.checkpoint.is_active:
            return
        try:
            await self.checkpoint.rollback(
                self.origin,
                seed_item_id=self.seed_item_id,
                archive=self.archive,
                archive_attempt=self.archive_attempt,
                agent_name=self.agent_name,
                context_tokens=self.context_tokens,
            )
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

    def _make_activation_metering(self, invocation_id: str) -> _ActivationMetering:
        """Build activation-scoped side-call metering that stays live through post-detach rollback."""
        agent_profile = self._binding.agent.name
        max_context_tokens = self._binding.model.max_context_tokens if self._binding.model is not None else None
        usage_publisher = self._resources.usage_publisher

        def _record(usage_details: Mapping[str, Any], *, source_kind: str) -> None:
            usage_publisher.accumulate_side_call_usage(
                usage_details,
                agent_profile=agent_profile,
                usage_source_id=f"{invocation_id}:{source_kind}",
                max_context_tokens=max_context_tokens,
            )

        return _ActivationMetering(
            side_call_usage=lambda usage: _record(usage, source_kind="last_words"),
            recall_usage=lambda usage: _record(usage, source_kind="context_recall"),
        )

    async def acquire(
        self,
        operation: OperationBinding,
        *,
        callbacks: KernelNodeCallbacks,
        invocation_id: str,
        stats: SubAgentLogStats,
        archive_log_dir: Path,
    ) -> tuple[KernelNodeParts, LoopActivationCheckpoint, Unbind]:
        """Open the shared kernel runtime on first use and bind *operation* and *callbacks* for the active iteration."""
        metering = self._make_activation_metering(invocation_id)
        self._router.attach(callbacks)
        self._router.attach_metering(metering)
        activation_started = False
        try:
            if self._parts is None or self._conversation is None:
                await self._open_runtime(
                    invocation_id=invocation_id,
                    stats=stats,
                    archive_log_dir=archive_log_dir,
                )
            parts = self._parts
            conversation = self._conversation
            if parts is None or conversation is None:
                raise RuntimeError("LoopNodeSession failed to initialize its kernel runtime.")
            parts.trace.reset()
            parts.approval.drain_decisions()
            parts.events.rebind_activation(
                origin=callbacks.emitter().origin,
                invocation_id=invocation_id,
                stats=stats,
            )
            self.set_approval_mode(self._resources.approval_mode())
            history_snapshot = parts.backend.checkpoint()
            spill_record_keys = (
                frozenset(
                    (record.record_id, record.relative_path)
                    for record in self._resources.spill_quota.catalog_records_under(parts.spill_record_dir)
                )
                if self._resources.spill_quota is not None and parts.spill_record_dir is not None
                else None
            )
            if (scope := parts.backend.owner.extension_scope) is not None:
                scope.begin_activation()
                activation_started = True
            checkpoint = LoopActivationCheckpoint(
                session=self,
                parts=parts,
                resources=self._resources,
                history_snapshot=history_snapshot,
                spill_record_keys=spill_record_keys,
                warning_armed=parts.reminder.sources.context_warning.armed,
                service_catalogs=parts.reminder.confirmed_prefix(parts.backend.service_session_id),
                detach_metering=lambda: self._router.detach_metering(metering),
                take_detached_usage_tokens=metering.take_detached_usage_tokens,
            )
            conversation_unbind = conversation.bind_operation(operation)
        except BaseException:
            if (
                activation_started
                and self._parts is not None
                and (scope := self._parts.backend.owner.extension_scope) is not None
            ):
                scope.end_activation()
            self._router.detach_metering(metering)
            self._router.detach(callbacks)
            raise

        def unbind() -> None:
            try:
                conversation_unbind()
            finally:
                self._router.detach(callbacks)

        return parts, checkpoint, unbind

    async def _open_runtime(self, *, invocation_id: str, stats: SubAgentLogStats, archive_log_dir: Path) -> None:
        loop_scope = LoopScope(run_id=self._run_id, session_scope_id=self._session_scope_id)

        async def _open_conversation(conversation: Conversation) -> Conversation:
            conversation.attach_parent_validity(self._latch.validity)
            self._parts = await build_kernel_node(
                conversation,
                binding=self._binding,
                node_id=self._node_id,
                invocation_id=invocation_id,
                res=self._resources,
                archive_log_dir=archive_log_dir,
                callbacks=self._router.callbacks(),
                stats=stats,
                loop_scope=loop_scope,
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
        try:
            if self._parts is not None:
                # Revoke this loop node's own temporary sandbox grants before ApprovalMiddleware.close()
                # detaches its host while the parent chat session may still hold the shared scope.
                self._parts.approval.end_turn()
            await self._prepared.aclose()
        finally:
            await self._router.drain()
            self._router.clear_metering()
            if self._parts is not None:
                try:
                    await self._parts.events.flush_progress()
                except Exception as exc:
                    logger.debug(
                        "workflow loop node %s: progress flush failed during close: %s",
                        self._node_id,
                        format_exception_log_summary(exc),
                    )
            self._conversation = None
            self._parts = None
            await self._resources.usage_publisher.drain()
