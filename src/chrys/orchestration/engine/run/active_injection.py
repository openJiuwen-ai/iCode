# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Active-turn user injection admission for main-agent turns."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import datetime
from typing import TYPE_CHECKING, Literal

from chrys.foundation.events.types import Error, UserInject, UserInjectResult, UserMessage
from chrys.orchestration.engine.run.prompt_content import PromptContentPreparer
from chrys.orchestration.engine.run.runtime_skills import (
    CommittedSkillRefresh,
    RuntimeSkillRefresher,
    StagedRuntimeSkillRefresh,
)
from chrys.orchestration.engine.run.turn_hooks import PromptSubmitGate
from chrys.orchestration.engine.run.turn_state import ActiveInjectionTarget
from chrys.service.trajectory.preparation import PreparationOutcome

if TYPE_CHECKING:
    from chrys.foundation.events.bus import EventBus
    from chrys.orchestration.engine.execution import PreAdmissionPreparationTracker
    from chrys.orchestration.engine.run.turn_state import TurnRuntimeState
    from chrys.orchestration.engine.state.active_session import ActiveSession
    from chrys.orchestration.engine.state.current_agent import CurrentAgent
    from chrys.orchestration.engine.state.lifecycle_permits import LifecyclePermits
    from chrys.orchestration.engine.state.machine import EngineStateMachine
    from chrys.orchestration.invoker.contracts import PassHandle
    from chrys.service.agent_middleware.injection import QueuedInjection
    from chrys.service.hooks.operation import HookOperation
    from chrys.service.hooks.schema import HookDecision


@dataclass(frozen=True, slots=True)
class _Queued:
    """A message queued for the running turn, and the pass that ran when it was queued."""

    injection: QueuedInjection
    pass_handle: PassHandle | None
    """The pass a steer aborts; None for a message that does not steer, or when no pass ran."""


class ActiveTurnInjector:
    """Admit active-turn user text and commit it to the captured executor."""

    def __init__(
        self,
        *,
        turn_state: TurnRuntimeState,
        current: CurrentAgent,
        permits: LifecyclePermits,
        session: ActiveSession,
        fsm: EngineStateMachine,
        bus: EventBus,
        gate: PromptSubmitGate,
        content: PromptContentPreparer,
        skills: RuntimeSkillRefresher,
    ) -> None:
        self._turn_state = turn_state
        self._current = current
        self._permits = permits
        self._session = session
        self._fsm = fsm
        self._bus = bus
        self._gate = gate
        self._content = content
        self._skills = skills

    async def inject(
        self,
        event: UserMessage | UserInject,
        *,
        route: Literal["fsm_active", "executor_fallback"],
        tracker: PreAdmissionPreparationTracker,
    ) -> bool:
        """Queue a message for the active turn. The coordinator owns cleanup until the queue takes over."""
        text, injection_id = event.text, event.injection_id
        preparation = tracker.preparation
        if self._is_cancelled(injection_id):
            await self.publish_abandoned(None, text, event.timestamp, injection_id=injection_id)
            if preparation is not None:
                await preparation.finished(outcome=PreparationOutcome.CANCELLED)
            return False
        target = self.capture_target(route=route)
        if target is None:
            if isinstance(event, UserMessage) and await self._reject_injected_images(text):
                if preparation is not None:
                    await preparation.finished(outcome=PreparationOutcome.IMAGE_REJECTED)
                return False
            await self.publish_abandoned(target, text, event.timestamp, injection_id=injection_id)
            if preparation is not None:
                await preparation.finished(outcome=PreparationOutcome.ABANDONED_NO_TARGET)
            return False

        from_local_shortcut = isinstance(event, UserMessage) and event.prompt_shortcut is not None
        if not from_local_shortcut and (error := self._skills.unavailable_route_error(text, refused_input="injection")):
            await self._bus.publish(error)
            if preparation is not None:
                await preparation.finished(outcome=PreparationOutcome.REJECTED)
            return False

        operation = self._gate.new_operation(text)
        self._turn_state.input_operations.add(operation, injection_id=injection_id)

        def _target_ended(_task: asyncio.Task[None]) -> None:
            operation.invalidate("turn_ended")

        # The message joins the run it targets or none: once that run ends, its check (and any
        # question to the user) is over too.
        target.run_task.add_done_callback(_target_ended)
        try:
            return await self._admit_checked(target, operation, event, tracker)
        finally:
            target.run_task.remove_done_callback(_target_ended)
            self._turn_state.input_operations.discard(operation)

    async def _admit_checked(
        self,
        target: ActiveInjectionTarget,
        operation: HookOperation,
        event: UserMessage | UserInject,
        tracker: PreAdmissionPreparationTracker,
    ) -> bool:
        """Check the prompt hooks before committing this input to the running turn."""
        text, injection_id = event.text, event.injection_id
        preparation = tracker.preparation
        decision = await self._gate.evaluate(
            operation,
            injected=True,
            target_operation_id=preparation.committed_operation_id if preparation is not None else None,
            trajectory_context=preparation.context if preparation is not None else None,
        )
        if self._is_cancelled(injection_id):
            await self.publish_abandoned(target, text, event.timestamp, injection_id=injection_id)
            if preparation is not None:
                await preparation.finished(outcome=PreparationOutcome.CANCELLED)
            return False
        if await self.abandon_if_target_stale(target, text, event.timestamp, injection_id=injection_id):
            if preparation is not None:
                await preparation.finished(outcome=PreparationOutcome.TARGET_STALE)
            return False
        if decision.invalidated:
            # Ended while its hooks checked it for a reason the checks above did not see
            # (the hook manager closed): it goes back like any message that missed its run.
            await self.publish_abandoned(target, text, event.timestamp, injection_id=injection_id)
            if preparation is not None:
                await preparation.finished(outcome=PreparationOutcome.TARGET_STALE)
            return False
        if await self._gate.handle_decision(
            decision,
            refused_input="injection",
            session_id=target.session_id,
        ):
            if preparation is not None:
                await preparation.finished(outcome=PreparationOutcome.REJECTED)
            return False
        if await self._reject_injected_images(text, session_id=target.session_id):
            if preparation is not None:
                await preparation.finished(outcome=PreparationOutcome.IMAGE_REJECTED)
            return False
        result = await self._commit_side_effects(target, event, decision, operation=operation, tracker=tracker)
        if isinstance(result, _Queued):
            if event.steer:
                await self._steer(target, result)
            return True
        if preparation is not None:
            if self._is_cancelled(injection_id):
                await preparation.finished(outcome=PreparationOutcome.CANCELLED)
            else:
                await preparation.finished(outcome=result)
        return False

    async def steer_pending(self, injection_id: str) -> bool:
        """Promote the pending message against the pass producing now, without repeating admission."""
        target = self.capture_target(route="fsm_active")
        if target is None or not injection_id:
            return False
        injection = target.bindings.pending_injection(injection_id)
        if injection is None:
            return False
        return await self._steer(target, _Queued(injection, target.conversation.active_handle))

    async def _steer(self, target: ActiveInjectionTarget, queued: _Queued) -> bool:
        """Abort the pass *queued* was bound to while its message still waits, as Stop does.

        Nothing is aborted once the message no longer waits (a model call took
        it, or it was cancelled), once that pass can no longer be steered (it
        has not started producing, its answer is complete, or it is already
        stopping) or once another pass runs: the message then reaches the next
        model call, or misses the run. The check and the backend's acceptance
        run with no ``await`` between; once accepted, the steer stands, and
        running subagents are aborted first, as for Stop, so none is left
        paused on a decision. A message cancelled after that is just not sent:
        the next pass goes on without it.
        """
        handle = queued.pass_handle
        if handle is None:
            return False
        if not (
            self.target_is_current(target)
            and target.bindings.injection_pending(queued.injection)
            and target.conversation.can_steer(handle)
        ):
            return False
        loaded = self._current.loaded
        sub_agent_tools = loaded.sub_agent_tools if loaded is not None else None

        async def _cascade() -> None:
            if sub_agent_tools is not None:
                await sub_agent_tools.cascade_abort_all()

        await target.conversation.steer(handle, before_abort=_cascade)
        return True

    def _is_cancelled(self, injection_id: str | None) -> bool:
        """Return whether the user cancelled this injection during admission."""
        return self._turn_state.is_injection_cancelled(injection_id)

    def capture_target(
        self,
        *,
        route: Literal["fsm_active", "executor_fallback"],
    ) -> ActiveInjectionTarget | None:
        """Capture the current active-injection owner before awaited admission work."""
        scope = self._turn_state.lease.current_run_scope
        task = self._turn_state.lease.run_task
        executor = self._current.loaded.bindings if self._current.loaded is not None else None
        reminder_middleware = self._current.loaded.reminder_middleware if self._current.loaded is not None else None
        if scope is None or task is None or executor is None or reminder_middleware is None:
            return None
        if (
            scope.session_generation != self._permits.session_generation
            or scope.build_generation != self._permits.build_generation
        ):
            return None
        if task.done():
            return None
        window = self._turn_state.lease.capture_current_injection_window(scope)
        if window is None:
            return None
        reminder_target = reminder_middleware.capture_current_run_target(scope.reminder_scope)
        if reminder_target is None:
            return None
        if route == "fsm_active":
            if not self._fsm.is_running():
                return None
        elif route == "executor_fallback":
            if not executor.state.running:
                return None
        else:
            return None
        return ActiveInjectionTarget(
            route=route,
            session_id=self._session.session_id,
            session_generation=self._permits.session_generation,
            build_generation=self._permits.build_generation,
            current_run_scope=scope,
            run_task=task,
            bindings=executor,
            conversation=executor.backend,
            reminder_middleware=reminder_middleware,
            reminder_target=reminder_target,
            injection_window=window,
            trajectory_turn_id=(
                executor.trajectory_context.turn_id if executor.trajectory_context is not None else None
            ),
        )

    def target_is_current(self, target: ActiveInjectionTarget) -> bool:
        """Return whether the captured active-injection owner is still current."""
        if self._session.session_id != target.session_id:
            return False
        if (
            self._permits.session_generation != target.session_generation
            or self._permits.build_generation != target.build_generation
        ):
            return False
        if self._turn_state.lease.current_run_scope != target.current_run_scope:
            return False
        if self._turn_state.lease.run_task is not target.run_task or target.run_task.done():
            return False
        if (
            self._current.loaded is None or self._current.loaded.bindings.backend is not target.conversation
        ) or self._current.loaded.reminder_middleware is not target.reminder_middleware:
            return False
        if not self._turn_state.lease.is_injection_admission_current(target.injection_window):
            return False
        if target.route == "fsm_active":
            return self._fsm.is_running()
        return target.bindings.state.running

    async def abandon_if_target_stale(
        self,
        target: ActiveInjectionTarget | None,
        text: str,
        created_at: datetime | str | None,
        *,
        injection_id: str | None = None,
    ) -> bool:
        """Publish abandonment and return True when a captured injection owner is stale."""
        if target is not None and self.target_is_current(target):
            return False
        await self.publish_abandoned(target, text, created_at, injection_id=injection_id)
        return True

    async def publish_abandoned(
        self,
        target: ActiveInjectionTarget | None,
        text: str,
        created_at: datetime | str | None,
        *,
        injection_id: str | None = None,
    ) -> None:
        """Publish a same-session abandoned injection result, suppressing stale owners."""
        if self._turn_state.withdrawn_from_prior_session(injection_id) or (
            self._session.session_id is None and self._is_cancelled(injection_id)
        ):
            return
        if self._session.shutting_down or self._is_stale_session(target):
            return
        await self._bus.publish(
            UserInjectResult(
                text=text,
                consumed=False,
                created_at=created_at,
                injection_id=injection_id,
                session_id=target.session_id if target is not None else self._session.session_id,
            ),
            isolate_handler_cancellation=True,
        )

    async def _commit_side_effects(
        self,
        target: ActiveInjectionTarget,
        event: UserMessage | UserInject,
        decision: HookDecision | None,
        *,
        operation: HookOperation,
        tracker: PreAdmissionPreparationTracker,
    ) -> _Queued | str:
        """Return the queued input or the preparation outcome that prevented admission."""
        text, injection_id = event.text, event.injection_id

        async def _abandon(outcome: str = PreparationOutcome.TARGET_STALE) -> str:
            await self.publish_abandoned(target, text, event.timestamp, injection_id=injection_id)
            return outcome

        if not self.target_is_current(target) or self._is_cancelled(injection_id):
            return await _abandon()

        staged = await self._stage_runtime_skills()
        skill_reference = self._skills.reference_reminder(
            text,
            skill_details=staged.skill_details if staged is not None else None,
        )
        reminders = PromptSubmitGate.reminder_texts(decision)

        # The running pass may finish under its original grant. New input must still be authorized.
        authorized = await self._skills.verify_managed_pins(self._turn_state.active_shortcut_pin)
        # Re-check after the authorization await; from here to ``executor.inject``
        # everything is synchronous, so a cancel cannot interleave past this
        # point before the text is queued.
        if not self.target_is_current(target) or self._is_cancelled(injection_id) or not operation.pending:
            return await _abandon()
        if not authorized:
            await self._bus.publish(
                Error(
                    code="plugin_build_stale",
                    message="Managed plugin content or authorization changed. Reload the agent and try again.",
                    session_id=target.session_id,
                    refused_input="injection",
                )
            )
            return PreparationOutcome.REJECTED
        # The submit point, in the same synchronous stretch as the inject: the text the
        # hooks checked, still wanted, is the one queued.
        if operation.commit_input(text) is not None:
            return await _abandon()
        if not self._turn_state.lease.begin_active_injection_commit(target):
            return await _abandon()
        try:
            if not target.reminder_middleware.is_current_run_target_valid(target.reminder_target):
                return await _abandon()
            committed = None
            if staged is not None:
                committed = self._skills.commit_for_input(staged, target.reminder_middleware, target.reminder_target)
                if committed is None:
                    return await _abandon(PreparationOutcome.PREPARATION_FAILED)
            # The reminders travel with the injection and join the turn's
            # reminders only when a model call drains it, so they land on the
            # injected message and a cancelled injection leaves none behind.
            injection = target.bindings.inject(
                text,
                created_at=event.timestamp,
                injection_id=injection_id,
                reminders=(*reminders, skill_reference) if skill_reference else tuple(reminders),
                preparation=tracker.preparation,
                target_turn_id=target.trajectory_turn_id,
            )
            # Once queued, only removal from the queue can win a withdrawal.
            # Publish the receipt before any notification can suspend or fail.
            event.queued = True
            self._turn_state.finish_inflight_injection(injection_id)
            if tracker.preparation is not None:
                tracker.preparation_handed_off = True
                self._turn_state.lease.deregister_pre_admission_preparation(tracker.current)
            # Bound in the same synchronous stretch: a steer aborts the pass
            # its message joined, never one that started after it.
            queued = _Queued(injection, target.conversation.active_handle if event.steer else None)
            target.bindings.approval.append_user_message(text)
            await self._publish_staged_runtime_skill_refresh(
                committed,
                session_id=target.session_id,
            )
        finally:
            self._turn_state.lease.finish_active_injection_commit()
        return queued

    def _is_stale_session(self, target: ActiveInjectionTarget | None) -> bool:
        """Return True when a stale target belongs to an abandoned session owner."""
        if target is None:
            return False
        return (
            self._session.session_id != target.session_id
            or self._permits.session_generation != target.session_generation
        )

    async def _reject_injected_images(
        self,
        text: str,
        *,
        session_id: str | None = None,
    ) -> bool:
        """Publish a non-fatal rejection for image mentions while a run is active."""
        return await self._content.reject_injected_images(text, session_id=session_id)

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
