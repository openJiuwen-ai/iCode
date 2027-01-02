# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Turn-specific recovery input and injection state, borrowing an ExecutionLease."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from datetime import datetime
from typing import TYPE_CHECKING, Any, Literal

from chrys.foundation.models.turns import UserMessageKind
from chrys.orchestration.engine.execution import ExecutionLease, PreAdmissionPreparationTracker, RunTaskDrainOutcome
from chrys.service.approval.auto_learning import AutoBaselineLearner
from chrys.service.session.history import SessionHistoryManager, shortcut_pin_from_contents

if TYPE_CHECKING:
    from chrys.foundation.models.plugins import ManagedComponentPin
    from chrys.orchestration.engine.execution import CurrentRunInjectionWindow, CurrentRunScope
    from chrys.orchestration.engine.run.bindings import TurnBindings
    from chrys.orchestration.invoker.kernel import KernelConversation
    from chrys.service.agent_middleware.system_reminder import CurrentRunReminderTarget, SystemReminderMiddleware
    from chrys.service.extension_state import HistoryEdit
    from chrys.service.hooks.operation import HookOperation


@dataclass
class CurrentTurnInput:
    """Current prompt data used by crash-recovery checkpoint writes.

    ``kind`` records how a recovery checkpoint must re-create the message
    (``"opener"`` unflagged, ``"injected"`` flagged mid-turn input) — see
    :func:`chrys.foundation.models.turns.user_text_matches`. Empty-input
    resumes clear this field; opener replay registers the popped anchor.
    """

    text: str = ""
    contents: list[Any] | None = None
    created_at: datetime | str | None = None
    kind: UserMessageKind = "opener"
    profile_switch_item_id: str | None = None


@dataclass(frozen=True)
class ActiveInjectionTarget:
    """Operation-local target captured before awaited active-injection work."""

    route: Literal["fsm_active", "executor_fallback"]
    session_id: str | None
    session_generation: int
    build_generation: int
    current_run_scope: CurrentRunScope
    run_task: asyncio.Task[None]
    bindings: TurnBindings
    conversation: KernelConversation
    reminder_middleware: SystemReminderMiddleware
    reminder_target: CurrentRunReminderTarget
    injection_window: CurrentRunInjectionWindow
    trajectory_turn_id: str | None = None


class PendingInputOperations:
    """Inputs awaiting plugin authorization or prompt checks, by the lifetimes that can end them.

    Every input entry (a new turn's message, an injected message, a retry
    with or without a note) tracks its operation here from its check to its commit, adding it
    before the check and discarding it where the entry ends, so each lifetime
    signal ends every input it outlives in one place: the user withdrawing a
    queued message or interrupting, and the session or build being replaced. A confirmation
    the input's hooks wait on ends with it.
    """

    def __init__(self) -> None:
        self._tracked: dict[str, tuple[HookOperation, str | None]] = {}

    def add(self, operation: HookOperation, *, injection_id: str | None = None) -> None:
        """Track *operation*; *injection_id* is the message the user can withdraw."""
        self._tracked[operation.operation_id] = (operation, injection_id)

    def discard(self, operation: HookOperation | None) -> None:
        """Stop tracking *operation* (None: nothing was tracked)."""
        if operation is not None:
            self._tracked.pop(operation.operation_id, None)

    def withdraw(self, injection_id: str) -> None:
        """The user withdrew message *injection_id*: end its input."""
        for operation, tracked_id in list(self._tracked.values()):
            if tracked_id == injection_id:
                operation.invalidate("withdrawn")

    def invalidate_all(self, reason: str) -> None:
        """End every tracked input: the user interrupted, or the session or build it belonged to is gone."""
        for operation, _ in list(self._tracked.values()):
            operation.invalidate(reason)


@dataclass
class TurnRuntimeState:
    """Turn product state; lease owns the unique task and all lifetime fences."""

    lease: ExecutionLease = field(default_factory=ExecutionLease)
    # Inputs waiting for admission have no hook operation to invalidate yet.
    interrupt_revision: int = 0
    current_input: CurrentTurnInput = field(default_factory=CurrentTurnInput)
    # A guided retry replaces the recovery input, but still runs under the opener's grant.
    active_shortcut_pin: ManagedComponentPin | None = field(default=None, repr=False)
    pass_started_at: datetime | str | None = None
    """When the user asked for the running pass: sent its message, or pressed Continue or Retry.

    Its turn marker keeps it.
    """

    paused_sub_agents: set[str] = field(default_factory=set)
    shutdown_used_cancel_fallback: bool = False

    history_start_index: int = 0
    extension_edit: HistoryEdit | None = None

    _inflight_injections: dict[str, set[PreAdmissionPreparationTracker]] = field(default_factory=dict)

    baseline_learner: AutoBaselineLearner = field(default_factory=AutoBaselineLearner)

    input_operations: PendingInputOperations = field(default_factory=PendingInputOperations)

    async def drain_for_boundary(self) -> RunTaskDrainOutcome:
        """Observe the active run-task chain for a rebuild/session boundary."""
        return await self.lease.observe_run_task_chain(propagate_inner_cancel=False)

    @property
    def inflight_injection_ids(self) -> dict[str, int]:
        """Count pending submissions by frontend ID."""
        return {key: len(group) for key, group in self._inflight_injections.items()}

    def begin_inflight_injection(
        self, injection_id: str | None, *, closing: bool = False
    ) -> PreAdmissionPreparationTracker:
        """Use the frontend ID for lookup only. Each submit owns its receipt."""
        tracker = PreAdmissionPreparationTracker(injection_id=injection_id, prior_session=closing)
        if injection_id:
            self._inflight_injections.setdefault(injection_id, set()).add(tracker)
        return tracker

    def finish_inflight_injection(self, tracker: PreAdmissionPreparationTracker) -> None:
        """Retire only this submit when it exits or hands over to the queue."""
        if (key := tracker.injection_id) and (group := self._inflight_injections.get(key)):
            group.discard(tracker)
            if not group:
                del self._inflight_injections[key]

    def is_injection_inflight(self, injection_id: str) -> bool:
        """Return whether any admission for this ID is still in flight."""
        return injection_id in self._inflight_injections

    def mark_injection_cancelled(self, injection_id: str) -> None:
        """Withdraw every current submit without reserving the ID for future ones."""
        for tracker in self._inflight_injections.get(injection_id, ()):
            tracker.withdrawn = True
        self.input_operations.withdraw(injection_id)

    def retry_shortcut_pin(self, history: SessionHistoryManager) -> object:
        """Before persistence, Stop/Retry must check the opener held by this run."""
        opener = self.current_input
        if opener.kind == "opener" and (opener.text or opener.contents):
            return shortcut_pin_from_contents(opener.contents or ())
        return history.retry_shortcut_pin()

    def set_current_input(
        self,
        text: str,
        contents: list[Any] | None,
        created_at: datetime | str | None,
        kind: UserMessageKind = "opener",
    ) -> None:
        """Set current prompt data for recovery checkpointing."""
        self.current_input = CurrentTurnInput(text=text, contents=contents, created_at=created_at, kind=kind)

    def clear_current_input(self) -> None:
        """Clear current prompt data after run finalization."""
        self.current_input = CurrentTurnInput()

    def reset_after_session_shutdown(self, *, prompt_admission_owner: str | None = None) -> CurrentRunScope | None:
        """Reset Turn-only data after the execution owner has drained and reset."""
        old_scope = self.lease.reset_after_session_shutdown(prompt_admission_owner=prompt_admission_owner)
        self.active_shortcut_pin = None
        self.current_input = CurrentTurnInput()
        self.pass_started_at = None
        self.history_start_index = 0
        self.extension_edit = None
        # Submits waiting for the admission gate can outlive this session. Only
        # finish_inflight_injection may retire their IDs and withdrawal marks.
        for group in self._inflight_injections.values():
            for tracker in group:
                tracker.prior_session = True
        self.input_operations.invalidate_all("session_ended")
        return old_scope
