# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Retry admission and pending-retry dispatch for main-agent turns."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, Protocol

from chrys.foundation.events.types import Error, UserRetry, Warning
from chrys.foundation.i18n import msg
from chrys.foundation.models.history_markers import HistoryMarkerKind
from chrys.foundation.models.turns import current_turn_start, is_human_user_message
from chrys.orchestration.engine.execution import (
    BARE_RETRY,
    CurrentRunInjectionWindow,
    CurrentRunScope,
    PreAdmissionPreparationEntry,
    PreAdmissionPreparationTracker,
    PromptAdmissionScope,
    RetryInput,
)
from chrys.orchestration.engine.run.active_injection import ActiveTurnInjector
from chrys.orchestration.engine.run.prompt_content import PromptContentPreparer
from chrys.orchestration.engine.run.runtime_skills import (
    CommittedSkillRefresh,
    RuntimeSkillRefresher,
    StagedRuntimeSkillRefresh,
)
from chrys.orchestration.engine.run.turn_hooks import PromptSubmitGate
from chrys.orchestration.engine.run.turn_state import ActiveInjectionTarget
from chrys.orchestration.engine.run.working_dir import refuse_while_working_dir_missing
from chrys.orchestration.engine.state.machine import EngineState, Trigger
from chrys.service.trajectory.preparation import (
    PreparationOutcome,
    PreparationScope,
    PreparationTrace,
    input_admission_wait,
)

if TYPE_CHECKING:
    from chrys.foundation.events.bus import EventBus
    from chrys.orchestration.engine.run.bindings import TurnBindings
    from chrys.orchestration.engine.run.turn_state import TurnRuntimeState
    from chrys.orchestration.engine.state.active_session import ActiveSession
    from chrys.orchestration.engine.state.current_agent import CurrentAgent
    from chrys.orchestration.engine.state.lifecycle_permits import LifecyclePermits
    from chrys.orchestration.engine.state.machine import EngineStateMachine
    from chrys.orchestration.engine.trajectory import TrajectoryRecorder
    from chrys.orchestration.invoker.kernel import KernelConversation
    from chrys.service.agent_middleware.system_reminder import (
        CurrentRunReminderTarget,
        SystemReminderMiddleware,
    )
    from chrys.service.hooks.operation import HookOperation
    from chrys.service.session.history import SessionHistoryManager


_RETRY_MISSING_USER_ANCHOR = msg(
    "retry.missing_user_anchor",
    fallback="Cannot retry without a real user message in history.",
)
_RETRY_SUB_AGENT_PAUSED = msg(
    "retry.sub_agent_paused",
    fallback="Resolve paused sub-agent(s) first (Retry/Abort on the card) before retrying the main run.",
)


@dataclass(frozen=True)
class _CurrentRunSideEffectTarget:
    """Captured current-run owner for non-injection retry-note side effects."""

    session_id: str | None
    session_generation: int
    build_generation: int
    current_run_scope: CurrentRunScope
    conversation: KernelConversation
    reminder_middleware: SystemReminderMiddleware
    reminder_target: CurrentRunReminderTarget


@dataclass(frozen=True)
class _RetryNoteOwner:
    """Session/build/current-run owner captured before retry-note hook awaits."""

    session_id: str | None
    session_generation: int
    build_generation: int
    current_run_scope: CurrentRunScope | None
    run_task: asyncio.Task[None] | None
    bindings: TurnBindings
    conversation: KernelConversation
    reminder_middleware: SystemReminderMiddleware | None


@dataclass(frozen=True)
class _PreparedRetryNoteSideEffects:
    """Staged skill refresh and input commit for a concrete run scope."""

    staged: StagedRuntimeSkillRefresh | None
    operation: HookOperation | None = None
    """The note's input operation, committed where the note's side effects are."""


class RetryPassRunner(Protocol):
    """Execute an admitted retry and save its terminal state."""

    async def __call__(
        self,
        retry: RetryInput = BARE_RETRY,
        *,
        run_scope: CurrentRunScope | None = None,
        injection_window: CurrentRunInjectionWindow | None = None,
        admission_preparation: PreparationTrace | None = None,
    ) -> None: ...


class RetryCoordinator:
    """Own retry admission, pending retry state, and retry task creation."""

    def __init__(
        self,
        *,
        turn_state: TurnRuntimeState,
        current: CurrentAgent,
        permits: LifecyclePermits,
        session: ActiveSession,
        fsm: EngineStateMachine,
        history: SessionHistoryManager,
        bus: EventBus,
        trajectory_recorder: TrajectoryRecorder,
        gate: PromptSubmitGate,
        injector: ActiveTurnInjector,
        content: PromptContentPreparer,
        skills: RuntimeSkillRefresher,
        retry_and_save: RetryPassRunner,
    ) -> None:
        self._turn_state = turn_state
        self._current = current
        self._permits = permits
        self._session = session
        self._fsm = fsm
        self._history = history
        self._bus = bus
        self._trajectory_recorder = trajectory_recorder
        self._gate = gate
        self._injector = injector
        self._content = content
        self._skills = skills
        self._retry_and_save = retry_and_save

    def _open_pre_turn_preparation(self) -> PreparationTrace | None:
        """Open a session-root preparation scope before retry admission awaits."""
        context = self._trajectory_recorder.context()
        if context is not None:
            context = context.with_turn(None).with_run(None)
        return PreparationTrace.open(
            scope=PreparationScope.PRE_TURN,
            phase="input_admission",
            context=context,
        )

    async def _start_pre_admission_preparation(self, tracker: PreAdmissionPreparationTracker) -> None:
        """Start and register a retry preparation against the current session."""
        preparation = self._open_pre_turn_preparation()
        if preparation is None:
            tracker.current = None
            return
        entry = PreAdmissionPreparationEntry(preparation=preparation)
        tracker.current = entry
        await preparation.started()
        self._turn_state.lease.register_pre_admission_preparation(entry)

    async def _wait_for_pre_admission_gate(
        self,
        wait_for_gate: Callable[[], Awaitable[object]],
        tracker: PreAdmissionPreparationTracker,
    ) -> None:
        """Wait at one gate and rebind a preparation swept by a session boundary."""
        entry = tracker.current
        preparation = tracker.preparation
        await input_admission_wait(wait_for_gate, preparation, entry)
        if preparation is None or not preparation.finished_state:
            return
        self._turn_state.lease.deregister_pre_admission_preparation(entry)
        await self._start_pre_admission_preparation(tracker)

    @staticmethod
    async def _finish_preparation(preparation: PreparationTrace | None, outcome: str) -> None:
        if preparation is not None:
            await preparation.finished(outcome=outcome)

    def _retry_pass_is_current(self, event: UserRetry) -> bool:
        # Only the streaming host binds a particular pass before dispatch.
        # Interactive clients can also queue behind an in-flight prompt.
        if event.retry_owner is None:
            return True
        lease = self._turn_state.lease
        current = (self._permits.session_generation, lease.next_run_generation, lease.conversation_revision)
        # A streaming retry may target a pass started through TurnInputs
        # that is still unwinding. It queues on that exact pass.
        can_queue = (
            self._pending_retry_request_still_accepted()
            and self._current.loaded is not None
            and self._current.loaded.bindings.state.running
            and lease.turn_busy()
        )
        return event.retry_owner == current and (self.can_retry() or can_queue)

    async def _refuse_changed_retry_owner(self, event: UserRetry, origin: tuple[str | None, int]) -> bool:
        current_session = (self._session.session_id, self._permits.session_generation)
        if origin == current_session and self._retry_pass_is_current(event):
            return False
        await self._bus.publish(
            Error(
                code="retry_owner_changed",
                message="The retry target changed. Retry in the original session.",
                refused_input="retry_note",
                session_id=origin[0],
            )
        )
        return True

    async def handle_user_retry(self, event: UserRetry) -> None:
        """Handle retry requests and route them to immediate or pending execution."""
        event.accepted = False
        event.admission_cancelled = False
        if event.cancel_requested:
            return
        # Pin even an unaddressed interactive retry before admission can wait.
        # Keep this local so reusing a command starts a new submission.
        session_id = event.session_id if event.session_id is not None else self._session.session_id
        origin = (session_id, self._permits.session_generation)
        interrupt_revision = self._turn_state.interrupt_revision
        if await self._refuse_changed_retry_owner(event, origin):
            return
        if await self._turn_state.lease.refuse_while_workflow_active(self._bus, self._session.session_id):
            return
        preparation_tracker = PreAdmissionPreparationTracker()
        try:
            await self._start_pre_admission_preparation(preparation_tracker)
            await self._handle_user_retry(
                event, interrupt_revision, origin=origin, preparation_tracker=preparation_tracker
            )
            if not event.accepted and self._turn_state.interrupt_revision != interrupt_revision:
                event.admission_cancelled = True
        except asyncio.CancelledError:
            preparation = preparation_tracker.preparation
            pending_owns_preparation = self._turn_state.lease.pending_retry.preparation_trace is preparation
            if (
                preparation is not None
                and not preparation_tracker.preparation_handed_off
                and not pending_owns_preparation
                and not preparation.finished_state
            ):
                preparation.finished_soon(outcome=PreparationOutcome.CANCELLED)
            raise
        except BaseException:
            preparation = preparation_tracker.preparation
            pending_owns_preparation = self._turn_state.lease.pending_retry.preparation_trace is preparation
            if (
                preparation is not None
                and not preparation_tracker.preparation_handed_off
                and not pending_owns_preparation
                and not preparation.finished_state
            ):
                preparation.finished_soon(outcome=PreparationOutcome.PREPARATION_FAILED)
            raise
        finally:
            self._turn_state.lease.deregister_pre_admission_preparation(preparation_tracker.current)
            preparation = preparation_tracker.preparation
            pending_owns_preparation = self._turn_state.lease.pending_retry.preparation_trace is preparation
            if (
                preparation is not None
                and not preparation_tracker.preparation_handed_off
                and not pending_owns_preparation
                and not preparation.finished_state
            ):
                await preparation.finished(outcome=PreparationOutcome.PREPARATION_FAILED)

    async def _handle_user_retry(
        self,
        event: UserRetry,
        interrupt_revision: int,
        *,
        origin: tuple[str | None, int],
        preparation_tracker: PreAdmissionPreparationTracker,
    ) -> None:
        """Execute one retry admission under its pre-turn preparation scope."""
        admission: PromptAdmissionScope | None = None
        admission_released = False
        # Read by the ``finally`` below on every exit, the earliest returns included.
        operation: HookOperation | None = None
        while True:
            await self._wait_for_pre_admission_gate(self._permits.wait_for_agent_load_idle, preparation_tracker)
            preparation = preparation_tracker.preparation
            if await self._refuse_changed_retry_owner(event, origin):
                await self._finish_preparation(preparation, PreparationOutcome.OWNER_CHANGED)
                return
            if self._current.loaded is None or (
                self._session.session_id is None and self._permits.active_session_deleted
            ):
                if self._turn_state.lease.prompt_admission_closed:
                    await self._wait_for_pre_admission_gate(
                        self._turn_state.lease.wait_for_prompt_admission_open,
                        preparation_tracker,
                    )
                    continue
                await self._finish_preparation(preparation, PreparationOutcome.NOT_READY)
                return
            if self._turn_state.lease.prompt_admission_closed:
                await self._wait_for_pre_admission_gate(
                    self._turn_state.lease.wait_for_prompt_admission_open,
                    preparation_tracker,
                )
                continue
            if self._turn_state.lease.has_active_admission_kind("fresh"):
                await self._wait_for_pre_admission_gate(
                    self._turn_state.lease.wait_for_active_admissions_idle,
                    preparation_tracker,
                )
                continue
            if await refuse_while_working_dir_missing(self._bus, self._session):
                await self._finish_preparation(preparation, PreparationOutcome.REJECTED)
                return
            # A workflow run may have taken the lease while this retry was preparing.
            if await self._turn_state.lease.refuse_while_workflow_active(self._bus, self._session.session_id):
                await self._finish_preparation(preparation, PreparationOutcome.REJECTED)
                return
            if not self._has_real_user_anchor():
                await self._bus.publish(
                    Error(
                        code="retry_missing_user_anchor",
                        message="Cannot retry without a real user message in history.",
                        display_message=_RETRY_MISSING_USER_ANCHOR.bind(),
                        recoverable=True,
                        session_id=self._session.session_id,
                    )
                )
                await self._finish_preparation(preparation, PreparationOutcome.REJECTED)
                return
            admission = self._turn_state.lease.reserve_prompt_admission(
                kind="retry",
                session_generation=self._permits.session_generation,
                build_generation=self._permits.build_generation,
                preparation_trace=preparation,
            )
            if admission is None:
                await self._wait_for_pre_admission_gate(
                    self._turn_state.lease.wait_for_prompt_admission_open,
                    preparation_tracker,
                )
                continue
            self._turn_state.lease.deregister_pre_admission_preparation(preparation_tracker.current)
            break

        try:
            if interrupt_revision != self._turn_state.interrupt_revision:
                await self._finish_preparation(preparation, PreparationOutcome.CANCELLED)
                return
            if self._fsm.state is EngineState.PENDING_RETRY:
                await self._finish_preparation(preparation, PreparationOutcome.CONFLICT)
                return
            if self._fsm.is_awaiting_sub_agents():
                await self._bus.publish(
                    Warning(
                        code="sub_agent_paused",
                        message=(
                            "Resolve paused sub-agent(s) first (Retry/Abort on the card) before retrying the main run."
                        ),
                        display_message=_RETRY_SUB_AGENT_PAUSED.bind(),
                        session_id=self._session.session_id,
                    )
                )
                await self._finish_preparation(preparation, PreparationOutcome.CONFLICT)
                return
            if not event.from_local_shortcut and (
                error := self._skills.unavailable_route_error(event.text, refused_input="retry_note")
            ):
                await self._bus.publish(error)
                await self._finish_preparation(preparation, PreparationOutcome.REJECTED)
                return
            # Stop must reach even a bare retry while plugin verification waits on disk.
            operation = self._gate.new_operation(event.text)
            self._turn_state.input_operations.add(operation)
            requested_pass = self._turn_state.lease.run_task
            retry = RetryInput.of(event, shortcut_pin=self._turn_state.retry_shortcut_pin(self._history))
            if retry is not None:
                retry = replace(retry, binding_pin=self._skills.binding_pin())
                if not await self._skills.verify_managed_pins(retry.shortcut_pin):
                    retry = None
            if not self._admission_owner_is_current(admission, requested_pass):
                await self._finish_preparation(preparation, PreparationOutcome.OWNER_CHANGED)
                return
            if not operation.pending:
                await self._finish_preparation(preparation, PreparationOutcome.CANCELLED)
                return
            if self._fsm.state is EngineState.PENDING_RETRY:
                await self._finish_preparation(preparation, PreparationOutcome.CONFLICT)
                return
            if retry is None:
                await self._bus.publish(
                    Error(
                        code="plugin_build_stale",
                        message="Managed plugin content or authorization changed. Reload the agent before retrying.",
                        session_id=self._session.session_id,
                    )
                )
                await self._finish_preparation(preparation, PreparationOutcome.REJECTED)
                return
            retry_note_owner = self._capture_retry_note_owner() if event.text else None
            active_retry_target = (
                self._injector.capture_target(route="fsm_active")
                if event.text and self._current.loaded is not None and self._current.loaded.bindings.state.running
                else None
            )

            def _queue_retry() -> None:
                """Transfer admission before publishing any refresh that might yield to finalization."""
                nonlocal admission_released
                self._turn_state.lease.upsert_pending_retry_from_admission(admission, retry)
                self._turn_state.lease.record_admitted_task(event)
                preparation_tracker.preparation_handed_off = True
                self._turn_state.lease.release_prompt_admission(admission)
                admission_released = True
                self._fsm.try_transition(Trigger.RETRY_REQUESTED)

            if event.text:
                decision = await self._gate.evaluate(
                    operation,
                    injected=True,
                    target_operation_id=preparation.committed_operation_id if preparation is not None else None,
                    trajectory_context=preparation.context if preparation is not None else None,
                )
                if (
                    decision.invalidated
                    or not self._admission_owner_is_current(admission, requested_pass)
                    or retry_note_owner is None
                    or self._retry_note_owner_invalid(retry_note_owner)
                ):
                    await self._finish_preparation(preparation, PreparationOutcome.OWNER_CHANGED)
                    self._clear_pending_retry_for_admission_or_unowned(admission)
                    return
                retry_note_session_id = retry_note_owner.session_id
                if await self._gate.handle_decision(
                    decision,
                    refused_input="retry_note",
                    session_id=retry_note_session_id,
                ):
                    await self._finish_preparation(preparation, PreparationOutcome.REJECTED)
                    self._clear_pending_retry_for_admission_or_unowned(admission)
                    return
                if await self._reject_retry_images(event.text, session_id=retry_note_session_id):
                    await self._finish_preparation(preparation, PreparationOutcome.IMAGE_REJECTED)
                    self._clear_pending_retry_for_admission_or_unowned(admission)
                    return
                retry = replace(retry, hook_reminders=tuple(PromptSubmitGate.reminder_texts(decision)))
            if not self._admission_owner_is_current(admission, requested_pass):
                await self._finish_preparation(preparation, PreparationOutcome.OWNER_CHANGED)
                return
            if await self._reject_text_only_active_history():
                await self._finish_preparation(preparation, PreparationOutcome.IMAGE_REJECTED)
                self._clear_pending_retry_for_admission_or_unowned(admission)
                return
            deferred_retry_note: _PreparedRetryNoteSideEffects | None = None
            if event.text:
                accepted, deferred_retry_note = await self._commit_retry_note_side_effects(
                    retry_note_owner,
                    active_retry_target,
                    before_commit=_queue_retry,
                    operation=operation,
                )
                if not accepted:
                    # The previous pass can finish during trace settlement. Withdraw
                    # our failed reservation before it can dispatch the note.
                    if self._turn_state.lease.pending_retry.updated_by_admission_id == admission.admission_id:
                        self._turn_state.lease.clear_pending_retry(outcome=PreparationOutcome.PREPARATION_FAILED)
                        self._fsm.try_transition(Trigger.RETRY_WITHDRAWN)
                    await self._finish_preparation(preparation, PreparationOutcome.PREPARATION_FAILED)
                    return
            if admission_released:
                event.accepted = True
                return
            if (
                self._current.loaded is not None
                and not self._current.loaded.bindings.state.running
                and self._turn_state.lease.run_task is None
                and not self.can_retry()
            ):
                await self._finish_preparation(preparation, PreparationOutcome.CONFLICT)
                return
            if self._current.loaded is not None and self._current.loaded.bindings.state.running:
                owner_current = self._admission_owner_is_current(admission, requested_pass)
                if (
                    owner_current
                    and self._pending_retry_request_still_accepted()
                    and (deferred_retry_note is None or _commit_note(deferred_retry_note))
                ):
                    _queue_retry()
                    event.accepted = True
                else:
                    outcome = PreparationOutcome.CONFLICT if owner_current else PreparationOutcome.OWNER_CHANGED
                    await self._finish_preparation(preparation, outcome)
                    self._clear_pending_retry_for_admission_or_unowned(admission)
                return
            wait_entry = PreAdmissionPreparationEntry(preparation=preparation) if preparation is not None else None
            if wait_entry is not None:
                self._turn_state.lease.register_pre_admission_preparation(wait_entry)
            try:
                await input_admission_wait(self._wait_for_existing_run_task, preparation, wait_entry)
            finally:
                self._turn_state.lease.deregister_pre_admission_preparation(wait_entry)
            if not self._admission_owner_is_current(admission, requested_pass):
                await self._finish_preparation(preparation, PreparationOutcome.OWNER_CHANGED)
                return
            if self._turn_state.lease.run_task is not None and not self._turn_state.lease.run_task.done():
                await self._finish_preparation(preparation, PreparationOutcome.CONFLICT)
                return
            # The run this retry waited for can end because its directory was deleted.
            if await refuse_while_working_dir_missing(self._bus, self._session):
                await self._finish_preparation(preparation, PreparationOutcome.REJECTED)
                return
            if not operation.pending:
                await self._finish_preparation(preparation, PreparationOutcome.CANCELLED)
                return
            if not self.can_retry():
                await self._finish_preparation(preparation, PreparationOutcome.CONFLICT)
                return
            promotion = self._turn_state.lease.promote_retry_admission(
                admission,
                make_reminder_scope=self._current.require_loaded().reminder_middleware.create_current_run_scope,
                make_task=lambda scope, window: asyncio.create_task(
                    self._retry_and_save(
                        retry,
                        run_scope=scope,
                        injection_window=window,
                        admission_preparation=preparation,
                    )
                ),
            )
            if promotion.outcome == "task":
                self._turn_state.lease.record_admitted_task(event)
                admission_released = True
                preparation_tracker.preparation_handed_off = True
                # A guided retry can still be refused until its note commits.
                if self._fsm.state in (EngineState.INTERRUPTED, EngineState.FAILED):
                    self._fsm.try_transition(Trigger.RETRY_STARTED)
                if deferred_retry_note is None:
                    self._history.remove_trailing_markers()
                else:
                    scope = self._turn_state.lease.current_run_scope
                    if scope is None or scope.owner_admission_id != admission.admission_id:
                        self._discard_promoted_retry_task(promotion.task, scope)
                        await self._finish_preparation(preparation, PreparationOutcome.OWNER_CHANGED)
                        self._clear_pending_retry_for_admission_or_unowned(admission)
                        return
                    if not await self._commit_deferred_retry_note_side_effects(deferred_retry_note, scope):
                        self._discard_promoted_retry_task(promotion.task, scope)
                        await self._finish_preparation(preparation, PreparationOutcome.PREPARATION_FAILED)
                        self._clear_pending_retry_for_admission_or_unowned(admission)
                        return
                event.accepted = True
            else:
                await self._finish_preparation(
                    preparation,
                    PreparationOutcome.OWNER_CHANGED if promotion.outcome == "stale" else PreparationOutcome.CONFLICT,
                )
        finally:
            self._turn_state.input_operations.discard(operation)
            if admission is not None and not admission_released:
                self._turn_state.lease.release_prompt_admission(admission)

    def start_pending_retry_if_due(self) -> str | None:
        """Start a queued retry when post-run state allows retry dispatch.

        Return the working directory only when a due retry was dropped because
        that directory is gone, else None. The finished pass left the FSM
        RUNNING for that retry, so the caller settles it to the pass's own
        terminal state and then reports the drop with its note id.
        """
        if self._session.shutting_down:
            self._turn_state.lease.clear_pending_retry(outcome=PreparationOutcome.DROPPED)
            return None
        if self._fsm.state != EngineState.RUNNING:
            self._turn_state.lease.clear_pending_retry(outcome=PreparationOutcome.DROPPED)
            return None
        if self._turn_state.lease.pending_retry.dispatch_disabled:
            self._turn_state.lease.clear_pending_retry(outcome=PreparationOutcome.DROPPED)
            return None
        pending = self._turn_state.lease.pending_retry
        scope = self._turn_state.lease.current_run_scope
        if pending.owner_admission_id is None:
            self._turn_state.lease.clear_pending_retry(outcome=PreparationOutcome.DROPPED)
            return None
        if pending.session_generation != self._permits.session_generation:
            self._turn_state.lease.clear_pending_retry(outcome=PreparationOutcome.DROPPED)
            return None
        if pending.run_generation == 0:
            if scope is not None:
                self._turn_state.lease.clear_pending_retry(outcome=PreparationOutcome.DROPPED)
                return None
        elif scope is None or pending.run_generation != scope.run_generation:
            self._turn_state.lease.clear_pending_retry(outcome=PreparationOutcome.DROPPED)
            return None
        if self._turn_state.lease.pending_retry_dispatch_disabled_for_session_generation == pending.session_generation:
            self._turn_state.lease.clear_pending_retry(outcome=PreparationOutcome.DROPPED)
            return None
        workspace = self._session.workspace
        if workspace is not None and (missing := workspace.missing_primary()) is not None:
            self._turn_state.lease.clear_pending_retry(outcome=PreparationOutcome.DROPPED)
            return missing
        self._history.remove_trailing_markers()
        dispatched = self._turn_state.lease.clear_pending_retry(outcome=PreparationOutcome.RETRY_TURN)
        self._turn_state.lease.install_pending_retry(
            self._create_retry_run_task(dispatched.retry, admission_preparation=dispatched.preparation_trace)
        )
        return None

    async def _wait_for_existing_run_task(self) -> None:
        """Wait for current run-task cleanup, if any."""
        task = self._turn_state.lease.run_task
        if task is not None and not task.done():
            await task

    def _reuse_or_create_retry_scope_and_window(self) -> tuple[CurrentRunScope, CurrentRunInjectionWindow] | None:
        """Reserve a retry injection window, preserving the current logical scope when valid."""
        scope = self._turn_state.lease.current_run_scope
        if (
            scope is not None
            and scope.session_generation == self._permits.session_generation
            and scope.build_generation == self._permits.build_generation
        ):
            return scope, self._turn_state.lease.reserve_injection_window(scope)
        return None

    def _create_retry_run_task(
        self, retry: RetryInput, *, admission_preparation: PreparationTrace | None = None
    ) -> asyncio.Task[None]:
        """Create a retry task, preserving the validated current retry scope."""
        # The previous run unbinds in its finally, just after dispatch.
        # Textual installs an eager task factory, so explicitly defer entry.
        scope_window = self._reuse_or_create_retry_scope_and_window()
        if scope_window is None:
            return asyncio.create_task(
                self._retry_and_save(retry, admission_preparation=admission_preparation), eager_start=False
            )
        scope, window = scope_window
        return asyncio.create_task(
            self._retry_and_save(
                retry, run_scope=scope, injection_window=window, admission_preparation=admission_preparation
            ),
            eager_start=False,
        )

    def _discard_promoted_retry_task(
        self,
        task: asyncio.Task[None] | None,
        scope: CurrentRunScope | None,
    ) -> None:
        """Cancel a just-promoted retry task when its deferred admission side effects fail."""
        if task is not None and not task.done():
            task.cancel()
        if self._turn_state.lease.run_task is task:
            self._turn_state.lease.run_task = None
        if scope is not None:
            self._turn_state.lease.clear_current_run_scope(scope)
            if self._current.loaded is not None:
                self._current.loaded.reminder_middleware.expire_current_run_scope(scope.reminder_scope)
        self._fsm.try_transition(Trigger.RUN_FAILED)

    def _admission_owner_is_current(
        self, admission: PromptAdmissionScope, requested_pass: asyncio.Task[None] | None
    ) -> bool:
        """The requested pass may finish, but another retry can reuse its scope with a new task."""
        return (
            self._permits.session_generation == admission.session_generation
            and self._permits.build_generation == admission.build_generation
            and not self._pass_replaced(requested_pass)
        )

    def _pass_replaced(self, requested_pass: asyncio.Task[None] | None) -> bool:
        task = self._turn_state.lease.run_task
        return task is not None and task is not requested_pass

    def _has_real_user_anchor(self) -> bool:
        """Return whether the marker-ignoring current logical turn has user input."""
        current_input = self._turn_state.current_input
        if current_input.kind != "continuation" and (current_input.text or current_input.contents):
            # Fresh input may not have landed in provider history yet, but it
            # is the same real anchor crash recovery would synthesize.
            return True
        messages = self._history.messages
        logical_end = len(messages)
        while logical_end:
            kind = messages[logical_end - 1].additional_properties.get(HistoryMarkerKind.KEY)
            if kind not in HistoryMarkerKind.SESSION_COUNT_EXCLUDED:
                break
            logical_end -= 1
        logical_messages = messages[:logical_end]
        start = current_turn_start(logical_messages)
        return any(is_human_user_message(message) for message in logical_messages[start:])

    def can_retry(self) -> bool:
        """Return whether the current state may start an immediate retry.

        Admission rechecks this read-only predicate just before installing the task.
        """
        if self._session.shutting_down or self._current.loaded is None:
            return False
        if self._fsm.state in (EngineState.INTERRUPTED, EngineState.FAILED):
            return True
        return (
            self._fsm.state is EngineState.RUNNING
            and self._turn_state.lease.run_task is not None
            and self._turn_state.lease.run_task.done()
            and not self._current.loaded.bindings.state.running
        )

    def _retry_request_still_accepted(self, *, queued: bool = False) -> bool:
        """Only the request that installed a pending retry may finish its commit."""
        if self._session.shutting_down:
            return False
        if self._fsm.state is EngineState.PENDING_RETRY:
            return queued
        return self._fsm.state in (EngineState.RUNNING, EngineState.INTERRUPTED, EngineState.FAILED)

    def _pending_retry_request_still_accepted(self) -> bool:
        """Return whether a retry request may be queued for the active executor."""
        return not self._session.shutting_down and self._fsm.state is EngineState.RUNNING

    def _clear_pending_retry_for_admission_or_unowned(self, admission: PromptAdmissionScope) -> None:
        """Clear retry state only when it is unowned or belongs to *admission*."""
        pending = self._turn_state.lease.pending_retry
        if pending.owner_admission_id is None or pending.updated_by_admission_id == admission.admission_id:
            self._turn_state.lease.clear_pending_retry(outcome=PreparationOutcome.DROPPED)

    def _capture_retry_note_owner(self) -> _RetryNoteOwner | None:
        """Capture the retry-note owner before awaited prompt-submit hooks run."""
        executor = self._current.loaded.bindings if self._current.loaded is not None else None
        if executor is None:
            return None
        return _RetryNoteOwner(
            session_id=self._session.session_id,
            session_generation=self._permits.session_generation,
            build_generation=self._permits.build_generation,
            current_run_scope=self._turn_state.lease.current_run_scope,
            run_task=self._turn_state.lease.run_task,
            bindings=executor,
            conversation=executor.backend,
            reminder_middleware=self._current.loaded.reminder_middleware if self._current.loaded is not None else None,
        )

    def _retry_note_owner_invalid(self, owner: _RetryNoteOwner) -> bool:
        """Return whether the pre-hook retry-note owner changed."""
        scope = self._turn_state.lease.current_run_scope
        return (
            self._session.session_id != owner.session_id
            or self._permits.session_generation != owner.session_generation
            or self._permits.build_generation != owner.build_generation
            or self._pass_replaced(owner.run_task)
            or (scope is not None and scope != owner.current_run_scope)
            or (self._current.loaded is None or self._current.loaded.bindings.backend is not owner.conversation)
            or self._current.loaded.reminder_middleware is not owner.reminder_middleware
        )

    def _capture_current_run_side_effect_target(self, scope: CurrentRunScope) -> _CurrentRunSideEffectTarget | None:
        """Capture a current-run reminder target for scoped retry-note side effects."""
        executor = self._current.loaded.bindings if self._current.loaded is not None else None
        reminder_middleware = self._current.loaded.reminder_middleware if self._current.loaded is not None else None
        if executor is None or reminder_middleware is None:
            return None
        if (
            scope.session_generation != self._permits.session_generation
            or scope.build_generation != self._permits.build_generation
        ):
            return None
        if self._turn_state.lease.current_run_scope != scope:
            return None
        reminder_target = reminder_middleware.capture_current_run_target(scope.reminder_scope)
        if reminder_target is None:
            return None
        return _CurrentRunSideEffectTarget(
            session_id=self._session.session_id,
            session_generation=self._permits.session_generation,
            build_generation=self._permits.build_generation,
            current_run_scope=scope,
            conversation=executor.backend,
            reminder_middleware=reminder_middleware,
            reminder_target=reminder_target,
        )

    def _current_run_side_effect_target_is_current(
        self, target: _CurrentRunSideEffectTarget | ActiveInjectionTarget
    ) -> bool:
        """Return whether a scoped retry-note side-effect owner remains current."""
        if isinstance(target, ActiveInjectionTarget):
            return self._injector.target_is_current(target)
        return (
            self._session.session_id == target.session_id
            and self._permits.session_generation == target.session_generation
            and self._permits.build_generation == target.build_generation
            and self._turn_state.lease.current_run_scope == target.current_run_scope
            and self._current.loaded is not None
            and self._current.loaded.bindings.backend is target.conversation
            and self._current.loaded.reminder_middleware is target.reminder_middleware
        )

    async def _commit_retry_note_side_effects(
        self,
        owner: _RetryNoteOwner | None,
        active_retry_target: ActiveInjectionTarget | None,
        *,
        before_commit: Callable[[], None] | None = None,
        operation: HookOperation | None = None,
    ) -> tuple[bool, _PreparedRetryNoteSideEffects | None]:
        """Commit retry-note side effects, or defer them until retry promotion creates a scope."""
        if owner is None or self._retry_note_owner_invalid(owner) or not self._retry_request_still_accepted():
            return False, None

        staged = await self._stage_runtime_skills()
        if self._retry_note_owner_invalid(owner) or not self._retry_request_still_accepted():
            return False, None

        side_effects = _PreparedRetryNoteSideEffects(staged=staged, operation=operation)

        # A finished pass may retain its reminder scope. Its successor must still
        # wait for cleanup, and Stop can withdraw the note until promotion.
        if active_retry_target is None or not owner.bindings.state.running:
            return True, side_effects
        if not self._pending_retry_request_still_accepted():
            return False, None

        if not await self._commit_retry_note_side_effects_to_target(
            side_effects,
            active_retry_target,
            before_commit=before_commit,
        ):
            return False, None
        return True, None

    async def _commit_retry_note_side_effects_to_target(
        self,
        side_effects: _PreparedRetryNoteSideEffects,
        target: _CurrentRunSideEffectTarget | ActiveInjectionTarget,
        *,
        before_commit: Callable[[], None] | None = None,
    ) -> bool:
        """Commit prepared retry-note side effects to a captured current-run target."""
        if not self._retry_request_still_accepted() or not self._current_run_side_effect_target_is_current(target):
            return False
        if not target.reminder_middleware.is_current_run_target_valid(target.reminder_target):
            return False
        if side_effects.operation is not None and not side_effects.operation.pending:
            return False
        if before_commit is not None:
            before_commit()
            if not (
                self._retry_request_still_accepted(queued=True)
                and self._current_run_side_effect_target_is_current(target)
            ):
                return False
            if not target.reminder_middleware.is_current_run_target_valid(target.reminder_target):
                return False

        # The reservation passed its final checks. Commit the note and catalog
        # together before yielding to the running pass.
        if not _commit_note(side_effects):
            return False
        staged = side_effects.staged
        committed = None
        if staged is not None:
            committed = self._skills.commit_for_input(staged, target.reminder_middleware, target.reminder_target)
            if committed is None:
                return False
        if isinstance(target, _CurrentRunSideEffectTarget):
            # Only an immediate retry owns history here. A queued one edits it at
            # dispatch. Publishing the refresh can already yield to the new task.
            self._history.remove_trailing_markers()
        await self._publish_staged_runtime_skill_refresh(
            committed,
            session_id=target.session_id,
        )
        return True

    async def _commit_deferred_retry_note_side_effects(
        self,
        side_effects: _PreparedRetryNoteSideEffects,
        scope: CurrentRunScope,
    ) -> bool:
        """Commit deferred retry-note side effects after retry admission owns a real scope."""
        target = self._capture_current_run_side_effect_target(scope)
        if target is None:
            return False
        return await self._commit_retry_note_side_effects_to_target(side_effects, target)

    async def _reject_retry_images(self, text: str, *, session_id: str | None = None) -> bool:
        """Publish a non-fatal rejection for retry notes containing image mentions."""
        return await self._content.reject_retry_images(text, session_id=session_id)

    async def _reject_text_only_active_history(self) -> bool:
        """Publish a text-only model rejection when active history contains image content."""
        return await self._content.reject_text_only_active_history()

    async def _stage_runtime_skills(self) -> StagedRuntimeSkillRefresh | None:
        """Discover runtime skills without mutating live provider or host runtime state."""
        return await self._skills.stage_refresh()

    async def _publish_staged_runtime_skill_refresh(
        self,
        committed: CommittedSkillRefresh | None,
        *,
        session_id: str | None,
    ) -> None:
        """Publish warning/runtime update events for a committed staged refresh."""
        await self._skills.publish_committed_refresh(committed, session_id=session_id)


def _commit_note(side_effects: _PreparedRetryNoteSideEffects) -> bool:
    """Take the right to submit the retry note; False when its input ended or changed since its hooks passed it."""
    operation = side_effects.operation
    return operation is None or operation.commit_input(operation.input_text) is None
