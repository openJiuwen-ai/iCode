# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Event-facing turn coordination for main-agent turns."""

from __future__ import annotations

import asyncio
import logging
from collections import Counter
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime
from typing import TYPE_CHECKING, Any

from chrys.foundation.config.settings_store import SettingsHandle
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import (
    Error,
    InvocationAborted,
    InvocationAbortRequested,
    InvocationCascadeAborted,
    InvocationPaused,
    InvocationResumed,
    InvocationRetryRequested,
    RetryWaitSkip,
    UnansweredInputDropped,
    UserInject,
    UserInjectCancel,
    UserInjectResult,
    UserInjectSteer,
    UserInterrupt,
    UserMessage,
    UserRetry,
    Warning,
)
from chrys.foundation.i18n import msg
from chrys.foundation.models.approval_evidence import stamp_content_provenance
from chrys.foundation.models.execution import ExecutionSnapshot
from chrys.foundation.models.history_markers import HistoryMarkerKind
from chrys.foundation.models.plugins import (
    MANAGED_PLUGIN_HISTORY_KEY,
    MANAGED_SHORTCUT_RETRY_PIN_KEY,
    ManagedComponentPin,
    same_pin_data,
)
from chrys.foundation.text.mentions import iter_mention_tokens
from chrys.foundation.trajectory.context import trajectory_scope
from chrys.foundation.util.async_tasks import await_task_quiescence
from chrys.foundation.util.once_close import finish_close
from chrys.foundation.util.session_ids import interrupt_targets_session, same_session_id
from chrys.kernel import Content
from chrys.orchestration.engine.execution import (
    BARE_RETRY,
    CurrentRunInjectionWindow,
    CurrentRunScope,
    PreAdmissionPreparationEntry,
    PreAdmissionPreparationTracker,
    PromptAdmissionScope,
    RetryInput,
    RunSubmission,
)
from chrys.orchestration.engine.loader import AgentLoader
from chrys.orchestration.engine.run import sub_agent_coordination
from chrys.orchestration.engine.run.active_injection import ActiveTurnInjector
from chrys.orchestration.engine.run.attachments import (
    AttachmentDiscoveryResult,
    discover_image_mentions,
    discover_image_references,
    load_image_attachments,
    with_message_text,
)
from chrys.orchestration.engine.run.finalizer import TurnFinalizer, _expire_current_run_scope
from chrys.orchestration.engine.run.prompt_content import PromptContentPreparer, fresh_turn_cleanup_required
from chrys.orchestration.engine.run.retry import RetryCoordinator
from chrys.orchestration.engine.run.runner import TurnRunner
from chrys.orchestration.engine.run.runtime_skills import RuntimeSkillRefresher
from chrys.orchestration.engine.run.shortcut_commands import ShortcutCommands
from chrys.orchestration.engine.run.turn_hooks import PromptSubmitGate, TurnHookDispatcher
from chrys.orchestration.engine.run.turn_state import CurrentTurnInput, TurnRuntimeState
from chrys.orchestration.engine.run.working_dir import refuse_while_working_dir_missing
from chrys.orchestration.engine.state.machine import EngineState, EngineStateMachine, Trigger
from chrys.orchestration.engine.state.profile_switch import pending_origin
from chrys.orchestration.engine.state.session_writer import SessionWriter
from chrys.orchestration.engine.trajectory import TrajectoryRecorder
from chrys.orchestration.invoker.contracts import AbortCause
from chrys.orchestration.invoker.resources import TurnTaskBinding
from chrys.service.hooks.schema import HookDecision
from chrys.service.mutations.workspace_changes import WorkspaceChangeTracker
from chrys.service.prompt_shortcuts.shell import shell_commands
from chrys.service.session.history import SessionHistoryManager
from chrys.service.session.persistence import SessionPersistence
from chrys.service.trajectory.preparation import (
    PreparationOutcome,
    PreparationScope,
    PreparationTrace,
    input_admission_wait,
)
from chrys.service.trajectory.state import TurnRecord, discard_last_turn, turn_records

if TYPE_CHECKING:
    from chrys.foundation.trajectory.context import TrajectoryContext
    from chrys.orchestration.engine.state.active_session import ActiveSession
    from chrys.orchestration.engine.state.current_agent import CurrentAgent
    from chrys.orchestration.engine.state.lifecycle_permits import LifecyclePermits
    from chrys.service.hooks.operation import HookOperation
    from chrys.service.mutations.types import MutationLog


_IMAGE_COMPRESSION_TIMEOUT_SECONDS = 30.0

logger = logging.getLogger(__name__)

_COORDINATOR_ENGINE_NOT_STARTED = msg(
    "coordinator.engine_not_started",
    fallback="Engine not started",
)
_COORDINATOR_INTERRUPT_IGNORED_LOADING = msg(
    "coordinator.interrupt_ignored_loading",
    fallback="Interrupt ignored while agent infrastructure is loading.",
)
_COORDINATOR_PROMPT_SHORTCUT_BUSY = msg(
    "coordinator.prompt_shortcut_busy",
    fallback="This shortcut starts a new turn. Send it when the current task ends.",
)
_COORDINATOR_PROMPT_ADMISSION_CONFLICT = msg(
    "coordinator.prompt_admission_conflict",
    fallback="Prompt could not be admitted because another turn started.",
)


@dataclass(frozen=True)
class _FreshTurnCleanup:
    """Committed ledger edits to settle before the next turn is registered."""

    retired_previous_turn: bool
    retired_turn: TurnRecord | None
    removed_item_ids: tuple[str, ...]
    removed_input_ids: tuple[str, ...]
    removed_notices: tuple[str, ...]


def _shortcut_attachment_text(invocation: str, draft: str) -> str:
    """Attach mentions in draft order, limited to occurrences in the user's invocation."""
    remaining = Counter(token.value for token in iter_mention_tokens(invocation))
    retained = []
    for token in iter_mention_tokens(draft):
        if remaining[token.value]:
            remaining[token.value] -= 1
            retained.append(token.mention)
    return "\n".join(retained)


class TurnCoordinator:
    """Event-facing facade for one main-agent turn lifecycle.

    Current queries re-read live values through current and session at each use.
    Admission captures retain identities such as ActiveInjectionTarget,
    CurrentRunScope, and RebuildControlToken across awaits and compare them
    at their validation checkpoints.
    """

    def __init__(
        self,
        *,
        turn_state: TurnRuntimeState,
        current: CurrentAgent,
        session: ActiveSession,
        permits: LifecyclePermits,
        writer: SessionWriter,
        loader: AgentLoader,
        hooks: TurnHookDispatcher,
        bus: EventBus,
        fsm: EngineStateMachine,
        history: SessionHistoryManager,
        trajectory_recorder: TrajectoryRecorder,
        workspace_change_tracker: WorkspaceChangeTracker,
        settings_handle: SettingsHandle,
        persistence: SessionPersistence,
        on_successful_turn: Callable[[], None],
        on_turn_started: Callable[[], None],
        prompt_content_preparer: PromptContentPreparer | None = None,
    ) -> None:
        self._turn_state = turn_state
        self._current = current
        self._session = session
        self._permits = permits
        self._writer = writer
        self._loader = loader
        self._hooks = hooks
        self._bus = bus
        self._fsm = fsm
        self._history = history
        self._trajectory_recorder = trajectory_recorder
        self._workspace_change_tracker = workspace_change_tracker
        self._settings_handle = settings_handle
        self._persistence = persistence
        self._on_successful_turn = on_successful_turn
        self._on_turn_started = on_turn_started
        self._gate = PromptSubmitGate(session=self._session, current=self._current, bus=self._bus, fsm=self._fsm)
        self._content = prompt_content_preparer or PromptContentPreparer(
            session=self._session,
            current=self._current,
            bus=self._bus,
            history=self._history,
            fsm=self._fsm,
            discover_mentions=discover_image_mentions,
            discover_references=discover_image_references,
            load_attachments=load_image_attachments,
            compression_timeout_seconds=_IMAGE_COMPRESSION_TIMEOUT_SECONDS,
            image_send_limit=self._image_send_limit,
        )
        self._skills = RuntimeSkillRefresher(
            current=self._current, loader=self._loader, session=self._session, bus=self._bus
        )
        self._shortcut_commands = ShortcutCommands(
            bus=self._bus,
            session=self._session,
            lease=lambda: self._turn_state.lease,
        )
        self._injector = ActiveTurnInjector(
            turn_state=self._turn_state,
            current=self._current,
            permits=self._permits,
            session=self._session,
            fsm=self._fsm,
            bus=self._bus,
            gate=self._gate,
            content=self._content,
            skills=self._skills,
        )
        self._finalizer = TurnFinalizer(
            current=self._current,
            session=self._session,
            turn_state=self._turn_state,
            writer=self._writer,
            history=self._history,
            trajectory_recorder=self._trajectory_recorder,
            fsm=self._fsm,
            workspace_change_tracker=self._workspace_change_tracker,
            settings_handle=self._settings_handle,
            bus=self._bus,
            persistence=self._persistence,
            on_successful_turn=self._on_successful_turn,
            hooks=self._hooks,
        )

    def _image_send_limit(self) -> int:
        """Read the send limit as the settings stand now: a reload may have changed it."""
        return self._settings_handle.settings.image_send_limit_bytes()

    def _runner(self) -> TurnRunner:
        """Create the service for one execution attempt."""
        return TurnRunner(
            current=self._current,
            loader=self._loader,
            session=self._session,
            turn_state=self._turn_state,
            history=self._history,
            workspace_change_tracker=self._workspace_change_tracker,
            settings_handle=self._settings_handle,
            trajectory_recorder=self._trajectory_recorder,
            bus=self._bus,
            fsm=self._fsm,
            on_turn_started=self._on_turn_started,
            finalizer=self._finalizer,
            hooks=self._hooks,
            skills=self._skills,
            content=self._content,
            retry_factory=self._retry,
        )

    def _retry(self) -> RetryCoordinator:
        """Create the service for one execution attempt."""
        return RetryCoordinator(
            turn_state=self._turn_state,
            current=self._current,
            permits=self._permits,
            session=self._session,
            fsm=self._fsm,
            history=self._history,
            bus=self._bus,
            trajectory_recorder=self._trajectory_recorder,
            gate=self._gate,
            injector=self._injector,
            content=self._content,
            skills=self._skills,
            retry_and_save=self.retry_and_save,
        )

    @property
    def turn_state(self) -> TurnRuntimeState:
        """The runtime state shared with lifecycle operations."""
        return self._turn_state

    @property
    def run_task(self) -> asyncio.Task[None] | None:
        """Current run task, including a retry task installed during finalization."""
        return self._turn_state.lease.run_task

    @property
    def current_input(self) -> CurrentTurnInput:
        """Current prompt data used by crash-recovery checkpoint writes."""
        return self._turn_state.current_input

    @property
    def is_turn_active(self) -> bool:
        """Return whether the FSM currently admits active-turn injection."""
        return self._fsm.is_running()

    @property
    def is_turn_lifecycle_active(self) -> bool:
        """Return whether execution or post-run finalization is still in flight."""
        return self._turn_state.lease.execution_busy()

    def was_run_task_finally_saved(self, task: asyncio.Task[None]) -> bool:
        """Return whether *task* completed the durable final session save."""
        return self._turn_state.lease.was_run_task_finally_saved(task)

    def clear_run_task(self) -> None:
        """Clear the visible run task after shutdown has drained or cancelled it."""
        self._turn_state.lease.release_run_task()

    async def wait_for_run_task(self, submission: RunSubmission | None = None) -> None:
        """Wait for the active or submitted run-task chain, preserving task failure semantics."""
        await self._turn_state.lease.observe_run_task_chain(propagate_inner_cancel=True, submission=submission)
        await self._turn_state.lease.settle_notifications()

    @property
    def can_retry(self) -> bool:
        """Return whether the engine may start an immediate retry right now."""
        return self._retry().can_retry()

    async def run_fresh(
        self,
        text: str,
        created_at: datetime | str | None = None,
        contents: list[Any] | None = None,
        *,
        run_scope: CurrentRunScope | None = None,
        injection_window: CurrentRunInjectionWindow | None = None,
        admission_preparation: PreparationTrace | None = None,
        binding_failure: Exception | None = None,
        user_message_id: str | None = None,
        typed_text: str | None = None,
        skip_rollback_snapshot: bool = False,
    ) -> None:
        """Execute a fresh agent pass against the current engine state."""

        await self._runner().run_fresh(
            text,
            created_at=created_at,
            contents=contents,
            run_scope=run_scope,
            injection_window=injection_window,
            admission_preparation=admission_preparation,
            binding_failure=binding_failure,
            user_message_id=user_message_id,
            typed_text=typed_text,
            skip_rollback_snapshot=skip_rollback_snapshot,
        )

    async def run_retry(
        self,
        retry: RetryInput = BARE_RETRY,
        *,
        run_scope: CurrentRunScope | None = None,
        injection_window: CurrentRunInjectionWindow | None = None,
        admission_preparation: PreparationTrace | None = None,
        binding_failure: Exception | None = None,
    ) -> None:
        """Execute a retry/resume pass against the current engine state."""

        expected = retry.shortcut_pin.to_dict() if retry.shortcut_pin is not None else None
        managed_stale = (
            (retry.binding_pin is not None and retry.binding_pin != self._skills.binding_pin())
            or not await self._skills.verify_managed_pins(retry.shortcut_pin)
            or not same_pin_data(self._turn_state.retry_shortcut_pin(self._history), expected)
        )
        if not managed_stale:
            self._turn_state.active_shortcut_pin = retry.shortcut_pin
            if injection_window is not None:
                self._turn_state.lease.admit_retry_injections(injection_window)
        await self._runner().run_retry(
            retry,
            run_scope=run_scope,
            injection_window=injection_window,
            admission_preparation=admission_preparation,
            binding_failure=binding_failure,
            managed_stale=managed_stale,
        )

    async def finalize_current_run(self) -> None:
        """Finalize the current executor pass against the current engine state."""

        await self._runner().finalize_current_run()

    async def on_user_message(self, event: UserMessage) -> None:
        """Handle a user message by running the executor as an async task.

        On accepted fresh turns, mutates ``event.prepared_contents`` before
        returning so sequential ``EventBus.publish`` callers can render the exact
        multimodal payload that will be sent to the model.
        """
        event.started_turn = event.queued = False
        event.admission_cancelled = False
        if event.cancel_requested:
            return
        interrupt_revision = self._turn_state.interrupt_revision
        if await self._turn_state.lease.refuse_while_workflow_active(self._bus, self._session.session_id):
            return
        # Track injection-identified submits so a concurrent cancel knows an
        # admission is still in flight to observe its mark (no-op for None).
        turn_state = self._turn_state
        preparation_tracker = turn_state.begin_inflight_injection(
            event.injection_id, closing=self._session.shutting_down
        )
        handed_off = False
        try:
            await self._start_pre_admission_preparation(preparation_tracker)
            handed_off = await self._admit_user_message(
                event, interrupt_revision, preparation_tracker=preparation_tracker
            )
            if not handed_off and (
                turn_state.interrupt_revision != interrupt_revision or preparation_tracker.withdrawn
            ):
                event.admission_cancelled = True
        except asyncio.CancelledError:
            preparation = preparation_tracker.preparation
            if (
                preparation is not None
                and not preparation_tracker.preparation_handed_off
                and not preparation.finished_state
            ):
                preparation.finished_soon(outcome=PreparationOutcome.CANCELLED)
            raise
        except BaseException:
            preparation = preparation_tracker.preparation
            if (
                preparation is not None
                and not preparation_tracker.preparation_handed_off
                and not preparation.finished_state
            ):
                preparation.finished_soon(outcome=PreparationOutcome.PREPARATION_FAILED)
            raise
        finally:
            turn_state.lease.deregister_pre_admission_preparation(preparation_tracker.current)
            if not event.queued:
                turn_state.finish_inflight_injection(preparation_tracker)
            preparation = preparation_tracker.preparation
            if (
                preparation is not None
                and not handed_off
                and not preparation_tracker.preparation_handed_off
                and not preparation.finished_state
            ):
                await preparation.finished(outcome=PreparationOutcome.PREPARATION_FAILED)

    async def _admit_user_message(
        self,
        event: UserMessage,
        interrupt_revision: int,
        *,
        preparation_tracker: PreAdmissionPreparationTracker,
    ) -> bool:
        """Admit one message and report whether its preparation changed owners."""
        admission: PromptAdmissionScope | None = None
        admission_released = False
        operation: HookOperation | None = None
        while True:
            await self._wait_for_pre_admission_gate(self._permits.wait_for_agent_load_idle, preparation_tracker)
            preparation = preparation_tracker.preparation
            if await self._finish_waiting_withdrawal(event, preparation_tracker):
                return False
            if self._current.loaded is None or (
                self._session.session_id is None and self._permits.active_session_deleted
            ):
                if self._turn_state.lease.prompt_admission_closed:
                    await self._wait_for_pre_admission_gate(
                        self._turn_state.lease.wait_for_prompt_admission_open,
                        preparation_tracker,
                    )
                    continue
                await self._bus.publish(
                    Error(
                        code="not_ready",
                        message="Engine not started",
                        display_message=_COORDINATOR_ENGINE_NOT_STARTED.bind(),
                        session_id=self._session.session_id,
                        refused_input="prompt",
                    )
                )
                if preparation is not None:
                    await preparation.finished(outcome=PreparationOutcome.NOT_READY)
                return False

            # A run is in-flight — FSM covers RUNNING, PENDING_RETRY, and
            # AWAITING_SUB_AGENTS (parent task pinned on a subagent's
            # ``pending_decision`` future). Gate on the FSM so the intent
            # travels with the state contract, not with the executor's
            # ``_running`` implementation detail — a new state that should
            # also inject only has to be added to
            # :meth:`EngineStateMachine.is_running` to be covered here.
            if self._fsm.is_running():
                if await self._refuse_shortcut_injection(event, preparation):
                    return False
                return await self._injector.inject(event, route="fsm_active", tracker=preparation_tracker)

            # If a previous run task is still cleaning up (e.g., interrupt teardown),
            # wait for it to finish before starting a new run. Without this, the
            # message would be injected into the dying run and then drained/lost.
            if self._turn_state.lease.run_task is not None and not self._turn_state.lease.run_task.done():
                if self._current.loaded.bindings.state.running:
                    # TurnBindings is actively running (not just cleaning up) — inject
                    if await self._refuse_shortcut_injection(event, preparation):
                        return False
                    return await self._injector.inject(event, route="executor_fallback", tracker=preparation_tracker)
                # TurnBindings finished but _post_run() is still running (session
                # save, FSM transition). Wait for cleanup to complete so the
                # new run starts from a clean state.
                await self._wait_for_pre_admission_gate(self._wait_for_existing_run_task, preparation_tracker)
                preparation = preparation_tracker.preparation
                if await self._finish_waiting_withdrawal(event, preparation_tracker):
                    return False
                # Recheck readiness only if the runtime is unavailable. A fresh
                # submit must not be rerouted into a replacement turn.
                if self._current.loaded is None or self._permits.agent_loading or self._session.session_id is None:
                    continue

            if self._turn_state.lease.prompt_admission_closed:
                await self._wait_for_pre_admission_gate(
                    self._turn_state.lease.wait_for_prompt_admission_open,
                    preparation_tracker,
                )
                continue
            if self._turn_state.lease.active_admission_count() > 0:
                await self._wait_for_pre_admission_gate(
                    self._turn_state.lease.wait_for_active_admissions_idle,
                    preparation_tracker,
                )
                continue
            if await refuse_while_working_dir_missing(self._bus, self._session):
                if preparation is not None:
                    await preparation.finished(outcome=PreparationOutcome.REJECTED)
                return False
            # A workflow run may have taken the lease while this message was preparing.
            if await self._turn_state.lease.refuse_while_workflow_active(self._bus, self._session.session_id):
                if preparation is not None:
                    await preparation.finished(outcome=PreparationOutcome.REJECTED)
                return False
            admission = self._turn_state.lease.reserve_prompt_admission(
                kind="fresh",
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
            # A locked-input submit can outlive its run and arrive here as a
            # fresh turn; honor a cancel that landed while it waited so Esc
            # never lets the withdrawn text start a new turn.
            if (
                await self._abandon_cancelled_injection_submit(event, preparation_tracker)
                or interrupt_revision != self._turn_state.interrupt_revision
            ):
                if preparation is not None:
                    await preparation.finished(outcome=PreparationOutcome.CANCELLED)
                return False
            admission_session_id = self._session.session_id
            shortcut = event.prompt_shortcut
            shortcut_pin = shortcut.plugin_pin if shortcut is not None else None
            typed_text = event.text
            if shortcut is not None and shortcut_pin is not None:
                typed_text = shortcut.typed_text or f"/{shortcut.name}"
            elif shortcut is None and (
                error := self._skills.unavailable_route_error(event.text, refused_input="prompt")
            ):
                await self._bus.publish(error)
                if preparation is not None:
                    await preparation.finished(outcome=PreparationOutcome.REJECTED)
                return False
            operation = self._gate.new_operation(typed_text)
            self._turn_state.input_operations.add(operation, injection_id=event.injection_id)
            if not await self._check_managed_input(
                event, admission, shortcut_pin, preparation_tracker, operation=operation
            ):
                return False
            decision = await self._evaluate_user_prompt_submit(
                operation,
                injected=False,
                target_operation_id=preparation.committed_operation_id if preparation is not None else None,
                trajectory_context=preparation.context if preparation is not None else None,
            )
            if decision.invalidated:
                # Withdrawn, or its session or build replaced, while its hooks checked it.
                if preparation is not None:
                    await preparation.finished(outcome=PreparationOutcome.CANCELLED)
                return False
            if not self._admission_owner_is_current(admission):
                if preparation is not None:
                    await preparation.finished(outcome=PreparationOutcome.OWNER_CHANGED)
                return False
            if await self._gate.handle_decision(decision, refused_input="prompt"):
                if preparation is not None:
                    await preparation.finished(outcome=PreparationOutcome.REJECTED)
                return False

            if event.prepared_contents is not None and shortcut_pin is None:
                contents = list(event.prepared_contents)
                if await self.reject_text_only_prepared_contents(
                    typed_text,
                    contents,
                    admission=admission,
                    event_session_id=admission_session_id,
                ):
                    if preparation is not None:
                        await preparation.finished(outcome=PreparationOutcome.IMAGE_REJECTED)
                    return False
            else:
                attachment_text = _shortcut_attachment_text(typed_text, event.text) if shortcut_pin else typed_text
                contents = await self.prepare_user_contents(
                    attachment_text,
                    admission=admission,
                    event_session_id=admission_session_id,
                )
                if contents is None:
                    if preparation is not None:
                        await preparation.finished(outcome=PreparationOutcome.PREPARATION_FAILED)
                    return False
                event.prepared_contents = contents
            if not self._admission_owner_is_current(admission):
                if preparation is not None:
                    await preparation.finished(outcome=PreparationOutcome.OWNER_CHANGED)
                return False
            # A prompt shortcut's commands: the last step that can refuse with no side
            # effects left behind it — the hooks and the images were checked first.
            expanded = await self._shortcut_commands.expand(
                event,
                operation,
                admission=admission,
                preparation=preparation,
                should_publish=self._publication_guard_for_admission(admission),
            )
            if expanded.text is None:
                if preparation is not None:
                    await preparation.finished(outcome=expanded.outcome)
                return False
            send_text = expanded.text
            if send_text != event.text:
                # Only a message whose commands ran says something else; the rest keep their contents.
                contents = with_message_text(contents, send_text)
                event.prepared_contents = contents
            if shortcut_pin is not None:
                generated = Content.from_text(send_text)
                generated.additional_properties[MANAGED_SHORTCUT_RETRY_PIN_KEY] = shortcut_pin.to_dict()
                generated.additional_properties[HistoryMarkerKind.TYPED_TEXT_KEY] = typed_text
                stamp_content_provenance(generated.additional_properties, source="system_generated", transformed=True)
                contents = [generated, *contents[1:]]
                event.prepared_contents = contents
            if not await self._check_managed_input(
                event, admission, shortcut_pin, preparation_tracker, operation=operation
            ):
                return False
            if not self._fresh_prompt_fsm_accepts():
                await self._publish_prompt_admission_conflict()
                if preparation is not None:
                    await preparation.finished(outcome=PreparationOutcome.CONFLICT)
                return False
            if self._turn_state.lease.run_task is not None and not self._turn_state.lease.run_task.done():
                await self._publish_prompt_admission_conflict()
                if preparation is not None:
                    await preparation.finished(outcome=PreparationOutcome.CONFLICT)
                return False
            # The submit point: nothing below awaits before the run task exists, so the input
            # the hooks checked is the one this turn takes.
            if operation.commit_input(typed_text) is not None:
                if preparation is not None:
                    await preparation.finished(outcome=PreparationOutcome.CANCELLED)
                return False
            _expire_current_run_scope(self._turn_state, self._current, self._turn_state.lease.current_run_scope)

            # Promotion may still refuse this prompt. Remember only the old
            # terminal state; the admitted run owns every ledger edit.
            cleanup_required = fresh_turn_cleanup_required(self._fsm, self._history)

            reminder_middleware = self._current.loaded.reminder_middleware if self._current.loaded is not None else None
            if reminder_middleware is None:
                self._turn_state.lease.release_prompt_admission(admission)
                admission_released = True
                self._fsm.try_transition(Trigger.USER_MESSAGE)
                self._turn_state.lease.run_task = asyncio.create_task(
                    self.run_and_save(
                        send_text,
                        created_at=event.timestamp,
                        contents=contents,
                        admission_preparation=preparation,
                        user_message_id=event.client_message_id,
                        typed_text=typed_text,
                        cleanup_required=cleanup_required,
                    )
                )
                self._record_managed_shortcut(shortcut_pin)
                # Record the opener synchronously with its task: a Stop followed by
                # Retry must find it even before preparation has populated history.
                self._turn_state.set_current_input(send_text, contents, event.timestamp)
                self._queue_prompt_hook_reminders(decision, injected=False)
                self._turn_state.lease.record_admitted_task(event)
                event.started_turn = True
                return True

            reminder_scope = reminder_middleware.create_current_run_scope()
            promotion = self._turn_state.lease.promote_fresh_admission_to_run(
                admission,
                reminder_scope=reminder_scope,
                make_task=lambda scope, window: asyncio.create_task(
                    self.run_and_save(
                        send_text,
                        created_at=event.timestamp,
                        contents=contents,
                        run_scope=scope,
                        injection_window=window,
                        admission_preparation=preparation,
                        user_message_id=event.client_message_id,
                        typed_text=typed_text,
                        cleanup_required=cleanup_required,
                    )
                ),
            )
            if not promotion.promoted:
                reminder_middleware.expire_current_run_scope(reminder_scope)
                if promotion.conflict:
                    await self._publish_prompt_admission_conflict()
                if preparation is not None:
                    await preparation.finished(
                        outcome=PreparationOutcome.CONFLICT if promotion.conflict else PreparationOutcome.OWNER_CHANGED
                    )
                return False
            admission_released = True
            self._record_managed_shortcut(shortcut_pin)
            # Record the opener synchronously with its task: a Stop followed by
            # Retry must find it even before preparation has populated history.
            self._turn_state.set_current_input(send_text, contents, event.timestamp)
            self._fsm.try_transition(Trigger.USER_MESSAGE)
            self._queue_prompt_hook_reminders(decision, injected=False)
            self._turn_state.lease.record_admitted_task(event)
            event.started_turn = True
            return True
        finally:
            self._turn_state.input_operations.discard(operation)
            if admission is not None and not admission_released:
                self._turn_state.lease.release_prompt_admission(admission)
            if admission is not None:
                # After the turn started (or the message was refused): the execution
                # goes from the commands straight to the turn, never through idle.
                self._turn_state.lease.end_prompt_commands(admission)

    async def _check_managed_input(
        self,
        event: UserMessage,
        admission: PromptAdmissionScope,
        shortcut_pin: ManagedComponentPin | None,
        preparation_tracker: PreAdmissionPreparationTracker,
        *,
        operation: HookOperation,
    ) -> bool:
        preparation = preparation_tracker.preparation
        active = await self._skills.verify_managed_pins(shortcut_pin)
        if not self._admission_owner_is_current(admission):
            if preparation is not None:
                await preparation.finished(outcome=PreparationOutcome.OWNER_CHANGED)
            return False
        if await self._abandon_cancelled_injection_submit(event, preparation_tracker) or not operation.pending:
            if preparation is not None:
                await preparation.finished(outcome=PreparationOutcome.CANCELLED)
            return False
        if active:
            return True
        await self._bus.publish(
            Error(
                code="plugin_build_stale",
                message="Managed plugin content or authorization changed. Reload the agent and try again.",
                session_id=self._session.session_id,
            )
        )
        if preparation is not None:
            await preparation.finished(outcome=PreparationOutcome.REJECTED)
        return False

    def _record_managed_shortcut(self, shortcut_pin: ManagedComponentPin | None) -> None:
        self._turn_state.active_shortcut_pin = shortcut_pin
        # Even an interrupted opener can persist its expanded text for Retry.
        if shortcut_pin is not None and self._history.is_bound:
            self._history.state[MANAGED_PLUGIN_HISTORY_KEY] = True

    async def on_user_interrupt(self, event: UserInterrupt) -> None:
        """Handle user interrupt.

        Cascades to every live subagent controller first so paused
        subagents resolve via the cascade-abort branch (otherwise their
        ``pending_decision`` future would keep their ``_invoke``
        coroutine pinned forever and the subsequent task cancel below
        would leak). The interrupt is bound to the exact run task before that
        cascade, so no pass starts after it; the active executor's pass is
        then aborted. ``run_and_save`` detects ``was_interrupted`` and rolls
        back history.

        An input still being checked has no run task yet: the interrupt ends
        it, and any confirmation its hooks wait on, before anything else.
        """
        session_id = self._session.session_id
        if not interrupt_targets_session(event.session_id, session_id):
            return
        generation = self._permits.session_generation
        validity = self._session.execution_validity

        def still_current() -> bool:
            # An accepted interrupt can outlive even a restore of the same ID.
            return (
                self._session.session_id == session_id
                and self._permits.session_generation == generation
                and validity.is_valid
            )

        self._turn_state.interrupt_revision += 1
        self._turn_state.input_operations.invalidate_all("interrupted")
        if self._permits.agent_loading:
            await self._bus.publish(
                Warning(
                    code="agent_loading_interrupt_ignored",
                    message="Interrupt ignored while agent infrastructure is loading.",
                    display_message=_COORDINATOR_INTERRUPT_IGNORED_LOADING.bind(),
                    session_id=self._session.session_id,
                )
            )
            return
        executor = self._current.loaded.bindings if self._current.loaded is not None else None
        interrupt_task = self._turn_state.lease.run_task
        event.accepted = True
        lease = self._turn_state.lease
        withdrawn_note = None
        if lease.pending_retry.owner_admission_id is not None:
            withdrawn_note = lease.clear_pending_retry(outcome=PreparationOutcome.DROPPED).retry.note_message_id
            self._fsm.try_transition(Trigger.RETRY_WITHDRAWN)
        self._trajectory_recorder.interrupt_requested_soon()
        if executor is not None:
            # Latched for the run task before any wait: a pass not yet running never starts, and
            # one a steer gives up meanwhile (its cause stays STEER) ends the turn instead of going on.
            self._turn_state.lease.request_pre_executor_interrupt(interrupt_task)
            # Invalidate the active parent pass synchronously BEFORE awaiting subagent cascade,
            # preserving any already-latched STEER cause while blocking all descendant commits.
            executor.backend.invalidate_active(AbortCause.USER_CANCEL.value)
        if self._current.loaded is not None and self._current.loaded.sub_agent_tools is not None:
            await self._current.loaded.sub_agent_tools.cascade_abort_all()
            if not still_current():
                return
        if (
            executor is not None
            and interrupt_task is not None
            and self._turn_state.lease.run_task is interrupt_task
            and executor.state.running
            and (handle := executor.backend.active_handle) is not None
        ):
            await executor.backend.abort(handle, AbortCause.USER_CANCEL)
            if not still_current():
                return
        if withdrawn_note is not None:
            await self._bus.publish(
                Error(
                    code="retry_withdrawn",
                    message="Queued retry cancelled.",
                    session_id=session_id,
                    note_message_id=withdrawn_note,
                )
            )
        if still_current():
            self.schedule_user_interrupt_hook()

    async def on_user_retry(self, event: UserRetry) -> None:
        """Handle retry requests and route them to immediate or pending execution."""
        await self._retry().handle_user_retry(event)

    async def on_user_inject(self, event: UserInject) -> None:
        """Handle user injection: delivered before the next model call, or steering (``UserInject.steer``)."""
        event.queued = False
        session_id = self._session.session_id
        if not session_id or (event.session_id is not None and not same_session_id(session_id, event.session_id)):
            return
        generation = self._permits.session_generation
        # Restore advances the generation before replacing the old session, possibly with the same ID.
        validity = self._session.execution_validity
        preparation_tracker = self._turn_state.begin_inflight_injection(
            event.injection_id, closing=self._session.shutting_down
        )
        handed_off = False
        try:
            # A closing session may already have settled all of its pending preparations.
            if validity.is_valid:
                await self._start_pre_admission_preparation(preparation_tracker)
            preparation = preparation_tracker.preparation
            # Direct injections cannot move to the next session, including its preparation trace.
            await input_admission_wait(self._permits.wait_for_agent_load_idle, preparation, preparation_tracker.current)
            if (
                self._session.session_id != session_id
                or self._permits.session_generation != generation
                or not validity.is_valid
            ):
                if preparation is not None and not preparation.finished_state:
                    await preparation.finished(outcome=PreparationOutcome.OWNER_CHANGED)
                return
            if self._current.loaded is None:
                if preparation is not None:
                    await preparation.finished(outcome=PreparationOutcome.NOT_READY)
                return
            handed_off = await self._injector.inject(event, route="fsm_active", tracker=preparation_tracker)
        except asyncio.CancelledError:
            preparation = preparation_tracker.preparation
            if (
                preparation is not None
                and not preparation_tracker.preparation_handed_off
                and not preparation.finished_state
            ):
                preparation.finished_soon(outcome=PreparationOutcome.CANCELLED)
            raise
        except BaseException:
            preparation = preparation_tracker.preparation
            if (
                preparation is not None
                and not preparation_tracker.preparation_handed_off
                and not preparation.finished_state
            ):
                preparation.finished_soon(outcome=PreparationOutcome.PREPARATION_FAILED)
            raise
        finally:
            self._turn_state.lease.deregister_pre_admission_preparation(preparation_tracker.current)
            if not event.queued:
                self._turn_state.finish_inflight_injection(preparation_tracker)
            preparation = preparation_tracker.preparation
            if (
                preparation is not None
                and not handed_off
                and not preparation_tracker.preparation_handed_off
                and not preparation.finished_state
            ):
                await preparation.finished(outcome=PreparationOutcome.PREPARATION_FAILED)

    def on_retry_wait_skip(self, event: RetryWaitSkip) -> None:
        """End the wait before the current turn's retry that *event* names; a wait that is over is left alone."""
        executor = self._current.loaded.bindings if self._current.loaded is not None else None
        if executor is not None:
            executor.skip_retry_wait(event.wait_id)

    async def on_user_inject_steer(self, event: UserInjectSteer) -> None:
        """Steer only with a message that still belongs to the running turn's queue."""
        event.accepted = await self._injector.steer_pending(event.injection_id)

    async def on_user_inject_cancel(self, event: UserInjectCancel) -> None:
        """Withdraw all matching admissions and queue entries before notifying observers."""
        injection_id = event.injection_id
        if not injection_id:
            return
        if self._turn_state.is_injection_inflight(injection_id):
            self._turn_state.mark_injection_cancelled(injection_id)
            event.accepted = True
        executor = self._current.loaded.bindings if self._current.loaded is not None else None
        generation = self._permits.session_generation
        results = []
        while executor is not None and (removed := executor.cancel_injection(injection_id)) is not None:
            event.accepted = True
            executor.approval.remove_user_message(removed.text)
            if removed.preparation is not None:
                removed.preparation.finished_soon(
                    outcome=PreparationOutcome.CANCELLED,
                    target_turn_id=removed.target_turn_id,
                )
            results.append(
                UserInjectResult(
                    text=removed.text,
                    consumed=False,
                    created_at=removed.created_at,
                    injection_id=injection_id,
                    session_id=self._session.session_id,
                )
            )
        # Observers can submit another message with this ID or switch sessions.
        for result in results:
            if self._permits.session_generation != generation or result.session_id != self._session.session_id:
                break
            await self._bus.publish(result, isolate_handler_cancellation=True)

    async def _refuse_shortcut_injection(self, event: UserMessage, preparation: PreparationTrace | None) -> bool:
        """Refuse a shortcut that needs its own turn if it would join the running turn.

        A managed shortcut or a native shortcut with commands needs its own turn.
        This covers a turn that started while the draft was on its way.
        """
        ref = event.prompt_shortcut
        if ref is None or (ref.plugin_pin is None and not shell_commands(event.text)):
            return False
        await self._bus.publish(
            Error(
                code="prompt_shortcut_busy",
                message="This shortcut requires a new turn. Send it when the current task ends.",
                display_message=_COORDINATOR_PROMPT_SHORTCUT_BUSY.bind(),
                session_id=self._session.session_id,
            )
        )
        if preparation is not None:
            await preparation.finished(outcome=PreparationOutcome.REJECTED)
        return True

    async def _finish_waiting_withdrawal(self, event: UserMessage, tracker: PreAdmissionPreparationTracker) -> bool:
        """Return a withdrawn draft to its owner before reporting admission errors."""
        if not await self._abandon_cancelled_injection_submit(event, tracker):
            return False
        preparation = tracker.preparation
        if preparation is not None and not preparation.finished_state:
            await preparation.finished(outcome=PreparationOutcome.CANCELLED)
        return True

    async def _abandon_cancelled_injection_submit(
        self, event: UserMessage, tracker: PreAdmissionPreparationTracker
    ) -> bool:
        """A withdrawn submit gets its own receipt even after a session switch."""
        if not tracker.withdrawn:
            return False
        event.admission_cancelled = True
        await self._injector.publish_abandoned(None, event.text, event.timestamp, tracker=tracker)
        return True

    def check_pending_retry(self) -> None:
        """If a retry was queued while the executor was running, start it now."""
        self._retry().start_pending_retry_if_due()

    async def prepare_user_contents(
        self,
        text: str,
        *,
        discovered: AttachmentDiscoveryResult | None = None,
        admission: PromptAdmissionScope | None = None,
        event_session_id: str | None = None,
    ) -> list[Any] | None:
        """Return user-message contents or publish a recoverable attachment error."""
        result = await self._content.prepare_fresh(
            text,
            discovered=discovered,
            event_session_id=event_session_id,
            should_publish=self._publication_guard_for_admission(admission),
        )
        return None if result is None else result.contents

    async def reject_text_only_prepared_contents(
        self,
        text: str,
        contents: list[Any],
        *,
        admission: PromptAdmissionScope,
        event_session_id: str | None,
    ) -> bool:
        """Reject prebuilt image contents before a fresh prompt is promoted."""
        return await self._content.reject_text_only_prepared_contents(
            text,
            contents,
            event_session_id=event_session_id,
            should_publish=self._publication_guard_for_admission(admission),
        )

    async def _wait_for_existing_run_task(self) -> None:
        """The submitter observes the previous turn's save but does not own its cancellation."""
        await await_task_quiescence(self._turn_state.lease.run_task)

    def _admission_owner_is_current(self, admission: PromptAdmissionScope) -> bool:
        """Return whether *admission* still belongs to the live session/build owner."""
        return (
            self._permits.session_generation == admission.session_generation
            and self._permits.build_generation == admission.build_generation
        )

    def _publication_guard_for_admission(
        self,
        admission: PromptAdmissionScope | None,
    ) -> Callable[[], bool] | None:
        """Return a prompt-preparation side-effect guard for an exact admission."""
        if admission is None:
            return None
        return lambda: self._admission_owner_is_current(admission)

    def _fresh_prompt_fsm_accepts(self) -> bool:
        """Return whether the current FSM state can start a fresh user turn."""
        return self._fsm.state in (
            EngineState.UNINITIALIZED,
            EngineState.IDLE,
            EngineState.INTERRUPTED,
            EngineState.FAILED,
        )

    async def _publish_prompt_admission_conflict(self) -> None:
        """Publish a deterministic conflict when a fresh prompt cannot promote."""
        await self._bus.publish(
            Error(
                code="prompt_admission_conflict",
                message="Prompt could not be admitted because another turn started.",
                display_message=_COORDINATOR_PROMPT_ADMISSION_CONFLICT.bind(),
                session_id=self._session.session_id,
            )
        )

    async def _evaluate_user_prompt_submit(
        self,
        operation: HookOperation,
        *,
        injected: bool | None,
        target_operation_id: str | None = None,
        trajectory_context: TrajectoryContext | None = None,
    ) -> HookDecision:
        """Run ``user_prompt_submit`` hooks on *operation*'s input without applying reminder side effects."""
        return await self._gate.evaluate(
            operation,
            injected=injected,
            target_operation_id=target_operation_id,
            trajectory_context=trajectory_context,
        )

    def _open_pre_turn_preparation(self) -> PreparationTrace | None:
        """Open a session-root preparation scope before prompt admission awaits."""
        context = self._trajectory_recorder.context()
        if context is not None:
            context = context.with_turn(None).with_run(None)
        return PreparationTrace.open(
            scope=PreparationScope.PRE_TURN,
            phase="input_admission",
            context=context,
        )

    async def _start_pre_admission_preparation(self, tracker: PreAdmissionPreparationTracker) -> None:
        """Start and register a preparation against the current session context."""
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
        wait_for_gate: Callable[[], Awaitable[Any]],
        tracker: PreAdmissionPreparationTracker,
    ) -> None:
        """Wait at one gate and rebind a preparation swept by a session boundary."""
        entry = tracker.current
        preparation = tracker.preparation
        await input_admission_wait(wait_for_gate, preparation, entry)
        if preparation is None or not preparation.finished_state:
            return
        self._turn_state.lease.deregister_pre_admission_preparation(entry)
        if tracker.withdrawn:
            tracker.current = None
            return
        await self._start_pre_admission_preparation(tracker)

    def _queue_prompt_hook_reminders(
        self,
        decision: HookDecision | None,
        *,
        injected: bool | None,
    ) -> None:
        """Apply non-blocking prompt-submit hook reminders after prompt validation passes."""
        self._gate.queue_reminders(decision, injected=injected)

    def schedule_user_interrupt_hook(self) -> None:
        """Schedule the asynchronous user-interrupt lifecycle hook."""
        self._hooks.schedule_user_interrupt()

    @property
    def conversation_revision(self) -> int:
        """Monotonic fresh/retry lifecycle revision for stale projections."""
        return self._turn_state.lease.conversation_revision

    def execution(self) -> ExecutionSnapshot:
        """What the execution lease is running right now."""
        return self._turn_state.lease.execution()

    def execution_busy(self) -> bool:
        """Existing lifecycle busy predicate, including preparation and final save."""
        return self._turn_state.lease.execution_busy()

    def turn_accepts_injection(self) -> bool:
        """Existing FSM is_running predicate, including pending retry and child waits."""
        return self._fsm.is_running()

    @property
    def turn_lifecycle_task(self) -> asyncio.Task[None] | None:
        """Return the currently owned execution/finalization task.

        Callers that need a boundary for one captured turn should retain this
        exact task instead of later awaiting the replaceable run-task chain.
        """
        return self.run_task

    def was_turn_lifecycle_saved(self, task: asyncio.Task[None]) -> bool:
        """Return whether *task* completed its final session save successfully."""
        return self.was_run_task_finally_saved(task)

    async def run_and_save(
        self,
        text: str,
        created_at: datetime | str | None = None,
        contents: list[Any] | None = None,
        *,
        run_scope: CurrentRunScope | None = None,
        injection_window: CurrentRunInjectionWindow | None = None,
        admission_preparation: PreparationTrace | None = None,
        user_message_id: str | None = None,
        typed_text: str | None = None,
        cleanup_required: bool = False,
    ) -> None:
        """Execute the agent and auto-save the session afterward."""
        task = asyncio.current_task()
        unbind = None
        binding_failure: Exception | None = None
        try:
            if self._current.loaded is not None and task is not None:
                unbind = self._current.loaded.conversation.bind_operation(
                    TurnTaskBinding(
                        task,
                        self._current.loaded.bindings.backend.latch_abort if self._current.loaded is not None else None,
                    )
                )
        except Exception as exc:
            # Promotion already owns the Turn. Let its ordinary admission
            # failure path preserve input, finalize, save, and release it.
            binding_failure = exc
        try:
            skip_snapshot = False
            if cleanup_required:
                cleanup = self._prepare_fresh_turn()
                skip_snapshot = True
                try:
                    skip_snapshot = not await finish_close(asyncio.create_task(self._settle_fresh_cleanup(cleanup)))
                    if skip_snapshot:
                        logger.warning("Skipping rollback snapshot because fresh-turn cleanup was not saved")
                except asyncio.CancelledError:
                    # Admission already owns this prompt. Finish its interrupted
                    # lifecycle even when shutdown cancelled the cleanup waiter.
                    self._turn_state.lease.request_pre_executor_interrupt(task)
                    if task is not None:
                        task.uncancel()
                except Exception:
                    # Never snapshot stale disk after the cleanup save failed.
                    skip_snapshot = True
                    logger.warning(
                        "Skipping rollback snapshot because fresh-turn cleanup could not be saved", exc_info=True
                    )
            await self.run_fresh(
                text,
                created_at=created_at,
                contents=contents,
                run_scope=run_scope,
                injection_window=injection_window,
                admission_preparation=admission_preparation,
                binding_failure=binding_failure,
                user_message_id=user_message_id,
                typed_text=typed_text,
                skip_rollback_snapshot=skip_snapshot,
            )
        finally:
            if unbind is not None:
                unbind()

    def _prepare_fresh_turn(self) -> _FreshTurnCleanup:
        """Decide from both ledgers before retiring a no-work turn."""
        tracker = self._session.mutation_tracker

        def clean(_log: MutationLog | None = None) -> _FreshTurnCleanup:
            # Finalized tools may have recorded from executor threads. Keep
            # their ledger locked from the emptiness check through retirement.
            # The finalizer closed the previous turn with its marker; a turn
            # restored in flight was closed when it was restored.
            result = self._history.prepare_fresh_turn(
                other_records_present=tracker.has_turn_work(self._session.turn_number) if tracker is not None else False
            )
            if result.retained_other_records:
                logger.warning(
                    "Retaining turn %s because its mutation tracker contains work (history counter %s)",
                    self._session.turn_number,
                    self._history.state.get("turn_counter", 0),
                )
            # Stopping after the first reasoning update can drop the only
            # handoff, on the opener or on a retry note after tool results.
            if result.removed_profile_switch and (profile := self._session.agent_profile) is not None:
                middleware = self._current.require_loaded().reminder_middleware
                if middleware.sources.profile_switch.snapshot_pending_switch() is None and (
                    origin := pending_origin(self._history.state, profile.name, profile.id, notice_dropped=True)
                ):
                    middleware.sources.profile_switch.set_profile_switch(*origin, profile.display_name or profile.name)
            retired = None
            if result.retired_previous_turn:
                retired = discard_last_turn(self._history.state, turn_number=self._session.turn_number)
                if retired is None:
                    logger.warning(
                        "Retiring empty turn %s without a matching trajectory record", self._session.turn_number
                    )
                if tracker is not None:
                    tracker.discard_empty_turn(self._session.turn_number)
                self._session.turn_number = max(0, self._session.turn_number - 1)
            return _FreshTurnCleanup(
                retired_previous_turn=result.retired_previous_turn,
                retired_turn=retired,
                removed_item_ids=result.removed_item_ids,
                removed_input_ids=result.removed_input_ids,
                removed_notices=result.removed_notices,
            )

        return tracker.with_locked_log(clean) if tracker is not None else clean()

    async def _settle_fresh_cleanup(self, cleanup: _FreshTurnCleanup) -> bool:
        """Drain the owned cleanup's trajectory, save, and frontend result together."""
        try:
            loaded = self._current.loaded
            if loaded is not None and (cleanup.retired_previous_turn or cleanup.removed_item_ids):
                # Restore may have seen a replacement or withdrawal on the
                # unanswered input we just retired. Only surviving records count.
                loaded.reminder_middleware.note_archived_memory(self._history.state)
            if loaded is not None and (cleanup.removed_input_ids or cleanup.removed_notices):
                scope = loaded.conversation.extension_scope
                if scope is not None:
                    with trajectory_scope(self._trajectory_recorder.context()):
                        await scope.withdraw(
                            loaded.bindings.inputs.origin,
                            inputs=cleanup.removed_input_ids,
                            notices=cleanup.removed_notices,
                        )
            # Snapshot capture reads disk, so commit the cleaned boundary first.
            saved = await self._writer.save_current_session(raise_on_error=True)
            if cleanup.retired_turn is not None:
                try:
                    await self._trajectory_recorder.retire_turn(
                        retired_turn=cleanup.retired_turn,
                        target_turns=turn_records(self._history.state),
                    )
                except Exception:
                    logger.warning("Failed to record fresh-turn retirement", exc_info=True)
            return saved
        finally:
            # A save failure leaves the in-memory cleanup committed. The next
            # turn still runs, and its frontend must follow those same edits.
            await self._bus.publish(
                UnansweredInputDropped(
                    session_id=self._session.session_id,
                    retired_previous_turn=cleanup.retired_previous_turn,
                    removed_item_ids=cleanup.removed_item_ids,
                    retired_turn_id=cleanup.retired_turn.turn_id if cleanup.retired_turn is not None else None,
                )
            )

    async def retry_and_save(
        self,
        retry: RetryInput = BARE_RETRY,
        *,
        run_scope: CurrentRunScope | None = None,
        injection_window: CurrentRunInjectionWindow | None = None,
        admission_preparation: PreparationTrace | None = None,
    ) -> None:
        """Resume the agent from current state and auto-save afterward.

        When *retry* carries guidance, the executor uses it as the mid-turn
        continuation prompt (instead of the placeholder ``"continue"``) and
        preserves it in history as a real user turn.
        """
        task = asyncio.current_task()
        unbind = None
        binding_failure: Exception | None = None
        try:
            if self._current.loaded is not None and task is not None:
                unbind = self._current.loaded.conversation.bind_operation(
                    TurnTaskBinding(
                        task,
                        self._current.loaded.bindings.backend.latch_abort if self._current.loaded is not None else None,
                    )
                )
        except Exception as exc:
            # Promotion already owns the Turn. Let its ordinary admission
            # failure path preserve input, finalize, save, and release it.
            binding_failure = exc
        try:
            await self.run_retry(
                retry,
                run_scope=run_scope,
                injection_window=injection_window,
                admission_preparation=admission_preparation,
                binding_failure=binding_failure,
            )
        finally:
            if unbind is not None:
                unbind()

    async def on_sub_agent_retry(self, event: InvocationRetryRequested) -> None:
        """Route a user's per-card Retry click to the owning controller."""
        await sub_agent_coordination.on_sub_agent_retry(self._current, event)

    async def on_sub_agent_abort(self, event: InvocationAbortRequested) -> None:
        """Route a user's per-card Abort click to the owning controller."""
        await sub_agent_coordination.on_sub_agent_abort(self._current, event)

    async def on_sub_agent_paused(self, event: InvocationPaused) -> None:
        """Track a newly paused subagent and drive FSM / marker.

        Idempotent on the paused set — if the same id arrives twice
        (controller re-publishes after retry exhaustion, for example)
        the FSM transition only fires on the 0→1 edge.

        Defensive FSM guard: if the parent run has already terminated
        (e.g. the bus is dispatching a stale pause event that was queued
        before the parent's task was cancelled and ``_post_run`` ran),
        drop the event silently rather than re-inserting a marker on top
        of an already-terminal ``interrupted``/``error`` marker.  The
        parent invariant ("parent run ends only after all subagents
        resolve") should make this unreachable, but defense in depth
        keeps history well-formed if that invariant ever breaks.
        """
        await sub_agent_coordination.on_sub_agent_paused(
            self._turn_state, self._history, self._fsm, self._trajectory_recorder, event
        )

    async def on_sub_agent_unpaused(
        self,
        event: InvocationResumed | InvocationAborted | InvocationCascadeAborted,
    ) -> None:
        """Common handler — retry/abort/cascade all remove the invocation from the paused set.

        FSM transitions only on the N→0 edge (last paused subagent
        resolved).  Marker is updated or stripped accordingly.
        """
        await sub_agent_coordination.on_sub_agent_unpaused(
            self._turn_state, self._history, self._fsm, self._trajectory_recorder, event
        )
