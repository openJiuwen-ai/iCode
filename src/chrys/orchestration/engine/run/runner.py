# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Fresh and retry executor passes for main-agent turns."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable
from datetime import datetime
from typing import TYPE_CHECKING, Any

from chrys.foundation.errors import format_exception_log_summary
from chrys.foundation.events.types import Error, InvocationAnswerWithdrawn, RollbackSnapshotsChanged, TurnStarted
from chrys.foundation.models.approval_evidence import read_content_provenance, read_message_source
from chrys.foundation.models.history_markers import HistoryMarkerKind
from chrys.foundation.models.turns import current_turn_start, is_human_user_message
from chrys.foundation.trajectory.context import trajectory_scope
from chrys.foundation.trajectory.ids import new_analytics_id
from chrys.foundation.trajectory.metadata import read_analytics_item_id
from chrys.foundation.util.once_close import finish_close
from chrys.orchestration.engine import trajectory as trajectory_recorder
from chrys.orchestration.engine.execution import BARE_RETRY, RetryInput
from chrys.orchestration.engine.rollback import capture_snapshot_writer
from chrys.orchestration.engine.run.finalizer import PostRunOutcome, TurnFinalizer, _expire_current_run_scope
from chrys.orchestration.engine.run.prompt_content import PromptContentPreparer
from chrys.orchestration.engine.run.resume import user_input_properties
from chrys.orchestration.engine.run.retry import RetryCoordinator
from chrys.orchestration.engine.run.runtime_skills import RuntimeSkillRefresher
from chrys.orchestration.engine.run.turn_hooks import TurnHookDispatcher
from chrys.orchestration.engine.run.working_dir import publish_working_dir_missing
from chrys.orchestration.engine.state.machine import EngineState, Trigger
from chrys.orchestration.invoker.contracts import (
    AbortCause,
    Aborted,
    OverlappingRun,
    PreparedClosed,
    RunRequest,
    StaleContinuation,
    UnsupportedRequest,
)
from chrys.orchestration.invoker.runtime import prepare_extensions
from chrys.service.extension_runtime import ExtensionActivationError
from chrys.service.extension_state import HistoryEdit
from chrys.service.session.history import shortcut_pin_from_contents
from chrys.service.session.runtime_metadata import UNSENT_SUBAGENT_STATUSES_KEY
from chrys.service.trajectory.preparation import PreparationOutcome, PreparationScope, PreparationTrace
from chrys.service.trajectory.state import (
    TurnRecord,
    append_turn,
    approval_guidance,
    confirm_resumed_turn,
    legacy_turn_records,
    turn_records,
)

if TYPE_CHECKING:
    from chrys.foundation.config.settings_store import SettingsHandle
    from chrys.foundation.events.bus import EventBus
    from chrys.kernel import Message
    from chrys.orchestration.engine.execution import CurrentRunInjectionWindow, CurrentRunScope
    from chrys.orchestration.engine.loader import AgentLoader
    from chrys.orchestration.engine.run.turn_state import TurnRuntimeState
    from chrys.orchestration.engine.state.active_session import ActiveSession
    from chrys.orchestration.engine.state.current_agent import CurrentAgent
    from chrys.orchestration.engine.state.machine import EngineStateMachine
    from chrys.orchestration.engine.trajectory import TrajectoryRecorder
    from chrys.service.mutations.workspace_changes import WorkspaceChangeTracker
    from chrys.service.session.history import SessionHistoryManager


logger = logging.getLogger(__name__)


def _user_request_text(message: Message) -> str:
    """What the user asked in *message*: the text they typed when it was sent otherwise, else its text."""
    typed = message.additional_properties.get(HistoryMarkerKind.TYPED_TEXT_KEY)
    if isinstance(typed, str) and typed:
        return typed.strip()
    if read_message_source(message.additional_properties) == "system_generated" or any(
        (provenance := read_content_provenance(content.additional_properties)) is not None
        and provenance.source == "system_generated"
        for content in message.contents
        if content.type == "text"
    ):
        return ""
    return (message.text or "").strip()


def _resumed_turn(history_state: dict[str, Any], *, turn_number: int) -> TurnRecord | None:
    """The turn a retry pass resumes, or ``None`` when it resumes nothing.

    The append layout names turns the runtime can trust: every admitted fresh
    pass registered before it ran, so the turn a retry continues is the last
    entry, whatever ordinal either of them carries. Judging by the ordinal would
    refuse to resume the very turn the runtime recovered into — a failed turn
    moves the registry on without moving the save, and a reopen restores the
    saved counter.

    The legacy ordinal-keyed layout names no such thing: registration used to
    happen inside the trajectory writer, so the last question a session ran may
    never have been registered at all. Its last entry is therefore the turn only
    while the ordinal it carries is the ordinal running now; a mismatch means the
    registry predates the turn being retried, which is registered as a new turn
    instead of being handed the older turn's identity. This check also applies
    after a fork converts the legacy registry to the append layout.

    A registry holding no turn at all leaves the caller to mint one.
    """
    records = turn_records(history_state)
    if not records:
        return None
    if legacy_turn_records(history_state) is not None and records[-1].turn_number != turn_number:
        return None
    return records[-1]


class TurnRunner:
    """Execute fresh and retry passes while preserving turn-layer ordering."""

    def __init__(
        self,
        *,
        current: CurrentAgent,
        loader: AgentLoader,
        session: ActiveSession,
        turn_state: TurnRuntimeState,
        history: SessionHistoryManager,
        workspace_change_tracker: WorkspaceChangeTracker,
        settings_handle: SettingsHandle,
        trajectory_recorder: TrajectoryRecorder,
        bus: EventBus,
        fsm: EngineStateMachine,
        on_turn_started: Callable[[], None],
        finalizer: TurnFinalizer,
        hooks: TurnHookDispatcher,
        skills: RuntimeSkillRefresher,
        content: PromptContentPreparer,
        retry_factory: Callable[[], RetryCoordinator],
    ) -> None:
        self._current = current
        self._loader = loader
        self._session = session
        self._turn_state = turn_state
        self._history = history
        self._workspace_change_tracker = workspace_change_tracker
        self._settings_handle = settings_handle
        self._trajectory_recorder = trajectory_recorder
        self._bus = bus
        self._fsm = fsm
        self._on_turn_started = on_turn_started
        self._finalizer = finalizer
        self._hooks = hooks
        self._skills = skills
        self._content = content
        self._retry_factory = retry_factory
        # Identity of the opening message, allocated before the message exists.
        self._opening_item_id: str | None = None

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
        """Execute a fresh agent turn and finalize it.

        *text* is the message as sent; *typed_text* what the user typed, when
        that differs (a prompt shortcut's commands spliced in): hooks, the skill
        reference and the approval judge read the typed text — command output
        is data, not the user's request.
        """
        _ = injection_window
        typed = typed_text if typed_text is not None else text
        self._turn_state.pass_started_at = created_at
        self._current.require_loaded().bindings.inputs.begin_invocation(
            typed_text=typed_text if typed_text is not None and typed_text != text else None
        )
        if contents is None:
            contents = await self._prepare_user_contents(text)
            if contents is None:
                if admission_preparation is not None:
                    await admission_preparation.finished(outcome=PreparationOutcome.PREPARATION_FAILED)
                return

        try:
            await self.pre_run(
                reset_batch_id=True,
                user_message_id=user_message_id,
                preparation_scope_operation_id=self._preparation_operation_id(admission_preparation),
            )
            if admission_preparation is not None:
                await admission_preparation.finished(outcome=PreparationOutcome.FRESH_TURN)
        except asyncio.CancelledError:
            if admission_preparation is not None:
                admission_preparation.finished_soon(outcome=PreparationOutcome.CANCELLED)
            raise
        except BaseException:
            if admission_preparation is not None:
                admission_preparation.finished_soon(outcome=PreparationOutcome.PREPARATION_FAILED)
            raise
        preamble = self._open_turn_preamble()
        try:
            if preamble is not None:
                await preamble.started()
                self._bind_turn_preamble(preamble)
            await self._fire_before_turn(
                typed,
                target_operation_id=preamble.operation_id
                if preamble is not None and preamble.start_committed
                else None,
            )
            await self._compute_workspace_notice(is_retry=False)
            if not skip_rollback_snapshot:
                write_rollback_snapshot = capture_snapshot_writer(self._session, self._settings_handle)
                await asyncio.to_thread(write_rollback_snapshot)
                await self._bus.publish(RollbackSnapshotsChanged(session_id=self._session.session_id))
            await self._refresh_runtime_skills(update_active_turn=False)
            # A shortcut explicitly chosen from completion can share its alias with a skill.
            if shortcut_pin_from_contents(contents) is None:
                self._queue_skill_reference_reminder(typed, for_next_turn=True)
            if self._current.loaded is not None:
                if run_scope is not None:
                    self._current.require_loaded().reminder_middleware.prepare_turn(
                        reminder_scope=run_scope.reminder_scope,
                        usage=self._session.runtime_meta.last_usage_details or None,
                    )
                else:
                    self._current.require_loaded().reminder_middleware.prepare_turn(
                        usage=self._session.runtime_meta.last_usage_details or None
                    )
                binding_failure = binding_failure or await self._prepare_request_context(typed)
            self._current.require_loaded().bindings.approval.set_user_messages([typed] if typed else [])
            self._turn_state.set_current_input(text, contents, created_at)
            if preamble is not None:
                await preamble.finished(outcome=PreparationOutcome.HANDOFF)
        except asyncio.CancelledError:
            if preamble is not None:
                preamble.finished_soon(outcome=PreparationOutcome.INTERRUPTED)
            raise
        except BaseException:
            if preamble is not None:
                preamble.finished_soon(outcome=PreparationOutcome.FAILED)
            raise
        try:
            # Stop may arrive while pre-executor work (notably the rollback
            # snapshot) is awaiting worker I/O.  Consume only a cancellation
            # bound to this exact run task so a late Stop from an older task
            # cannot suppress the next turn.
            if binding_failure is not None:
                self._record_admission_failure(binding_failure)
            elif self._turn_state.lease.consume_pre_executor_interrupt():
                self._current.require_loaded().bindings.record_pre_run_interrupt()
            else:
                await self._run_passes(
                    self._current.require_loaded().bindings.inputs.fresh_request(
                        contents, created_at=created_at, typed_text=typed_text
                    )
                )
        except (StaleContinuation, OverlappingRun, PreparedClosed, UnsupportedRequest) as exc:
            self._record_admission_failure(exc)
            binding_failure = exc
        finally:
            if run_scope is not None:
                self._turn_state.lease.close_injection_admission(run_scope)
            # The tracker was drained at prepare_turn; any pass ending before
            # a model request carried the notice (Stop, load/hook failure,
            # cancellation) must hand it back for the next turn.
            self._requeue_undelivered_file_change()
        if (
            self._current.require_loaded().bindings.state.run_failed
            or self._current.require_loaded().bindings.state.was_interrupted
        ):
            self._history.ensure_user_message(
                text,
                created_at=created_at,
                contents=contents,
                item_id=self._opening_item_id,
                reminder_source=self._current.require_loaded().bindings.inputs.input_properties,
            )
        if binding_failure is not None and self._current.require_loaded().bindings.state.run_failed:
            self._current.require_loaded().bindings.state.was_interrupted = False
        self._tag_consumed_profile_switch()
        await self.finalize_current_run()
        if binding_failure is not None:
            await self._bus.publish(
                Error(code="turn_admission_failed", message=str(binding_failure), session_id=self._session.session_id)
            )

    async def run_retry(
        self,
        retry: RetryInput = BARE_RETRY,
        *,
        run_scope: CurrentRunScope | None = None,
        injection_window: CurrentRunInjectionWindow | None = None,
        admission_preparation: PreparationTrace | None = None,
        binding_failure: Exception | None = None,
        managed_stale: bool = False,
    ) -> None:
        """Resume the agent from current state and finalize it."""
        _ = injection_window
        additional_text, created_at = retry.text, retry.created_at
        self._turn_state.pass_started_at = created_at
        # Retry keeps the invocation, not its input: until retry_request binds
        # this pass's message, a recovery checkpoint must not lend the previous
        # input's reminder record to unsent guidance.
        self._current.require_loaded().bindings.inputs.input_properties = None
        try:
            await self.pre_run(
                reset_batch_id=False,
                is_retry=True,
                has_opening_input=retry.guided and not managed_stale,
                note_message_id=retry.note_message_id,
                preparation_scope_operation_id=self._preparation_operation_id(admission_preparation),
            )
            if admission_preparation is not None:
                await admission_preparation.finished(outcome=PreparationOutcome.RETRY_TURN)
        except asyncio.CancelledError:
            if admission_preparation is not None:
                admission_preparation.finished_soon(outcome=PreparationOutcome.CANCELLED)
            raise
        except BaseException:
            if admission_preparation is not None:
                admission_preparation.finished_soon(outcome=PreparationOutcome.PREPARATION_FAILED)
            raise
        if managed_stale:
            # No backend pass begins to clear the prior interrupt or report a terminal
            # error. TurnStarted already returned any unsent note to the frontend.
            message = "Managed plugin content or authorization changed. Reload the agent before retrying."
            self._current.require_loaded().bindings.state.was_interrupted = False
            self._record_admission_failure(RuntimeError(message))
            if run_scope is not None:
                self._turn_state.lease.close_injection_admission(run_scope)
            error = Error(code="plugin_build_stale", message=message, session_id=self._session.session_id)
            await self.finalize_current_run()
            await self._bus.publish(error)
            return
        preamble = self._open_turn_preamble()
        try:
            if preamble is not None:
                await preamble.started()
                self._bind_turn_preamble(preamble)
            await self._fire_before_turn(
                additional_text,
                is_retry=True,
                target_operation_id=preamble.operation_id
                if preamble is not None and preamble.start_committed
                else None,
            )
            await self._compute_workspace_notice(is_retry=True)
            if self._current.loaded is not None:
                if run_scope is not None:
                    self._current.require_loaded().reminder_middleware.prepare_turn(
                        reminder_scope=run_scope.reminder_scope,
                        usage=self._session.runtime_meta.last_usage_details or None,
                        preserve_last_words=True,
                        preserve_turn_reminders=True,
                    )
                else:
                    self._current.require_loaded().reminder_middleware.prepare_turn(
                        usage=self._session.runtime_meta.last_usage_details or None,
                        preserve_last_words=True,
                        preserve_turn_reminders=True,
                    )
                # A queued note can be dropped or refused at dispatch. Its reminders
                # belong to the accepted retry, never to the pass still running.
                if retry.hook_reminders:
                    self._current.loaded.reminder_middleware.queue_hook_reminders(list(retry.hook_reminders))
                if retry.guided:
                    self._queue_skill_reference_reminder(additional_text, for_next_turn=False)
                # What the turn's opener asked; a retry that kept the turn's reminders keeps their text.
                binding_failure = binding_failure or await self._prepare_request_context(
                    next(iter(self._current_turn_user_messages()), ""), keep=True
                )
            approval_context = self._retry_approval_context_messages(additional_text)
            if approval_context:
                self._current.require_loaded().bindings.approval.set_user_messages(approval_context)
            if retry.guided:
                # Recovery and Stop can precede request creation. Give the new
                # guidance its own identity before registering it as mid-turn input.
                inputs = self._current.require_loaded().bindings.inputs
                inputs.input_properties = user_input_properties(self._opening_item_id)
                self._turn_state.set_current_input(additional_text, None, created_at, kind="injected")
            else:
                # Empty-input continuation has no current input. The opener-replay
                # branch re-registers its popped anchor at pop time.
                self._turn_state.clear_current_input()
            if preamble is not None:
                await preamble.finished(outcome=PreparationOutcome.HANDOFF)
        except asyncio.CancelledError:
            if preamble is not None:
                preamble.finished_soon(outcome=PreparationOutcome.INTERRUPTED)
            raise
        except BaseException:
            if preamble is not None:
                preamble.finished_soon(outcome=PreparationOutcome.FAILED)
            raise
        resume_after: Message | None = None
        try:
            if self._turn_state.lease.consume_pre_executor_interrupt():
                self._current.require_loaded().bindings.record_pre_run_interrupt()
            else:
                async with self._current.require_loaded().bindings.inputs.retry_request(
                    additional_text=additional_text, created_at=created_at, withdraw=self._withdraw_answer
                ) as request:
                    if request is not None:
                        try:
                            if binding_failure is not None:
                                self._record_admission_failure(binding_failure)
                            elif self._turn_state.lease.consume_pre_executor_interrupt():
                                # Stopped while frontends heard the dropped answer's withdrawal.
                                self._current.require_loaded().bindings.record_pre_run_interrupt()
                            else:
                                # Only an empty continuation starts after retained work.
                                # A bare retry can also resend a popped user message.
                                if (
                                    (kept := self._history.messages)
                                    and kept[-1].role == "tool"
                                    and not request.messages
                                ):
                                    resume_after = kept[-1]
                                await self._run_passes(request, resume_after=resume_after)
                        except (StaleContinuation, OverlappingRun, PreparedClosed, UnsupportedRequest) as exc:
                            # Exit normally so retry_request restores a bare
                            # retry's popped prompt after its yield.
                            self._record_admission_failure(exc)
                            binding_failure = exc
        except (StaleContinuation, OverlappingRun, PreparedClosed, UnsupportedRequest) as exc:
            self._record_admission_failure(exc)
            binding_failure = exc
        finally:
            if run_scope is not None:
                self._turn_state.lease.close_injection_admission(run_scope)
            self._requeue_undelivered_file_change()
        bindings = self._current.require_loaded().bindings
        # Preserve the previous interruption through retry_request's prompt
        # restoration. Only the new failure owns the final receipt.
        if binding_failure is not None and bindings.state.run_failed:
            bindings.state.was_interrupted = False
        if retry.guided and (bindings.state.run_failed or bindings.state.was_interrupted):
            # The one place guidance that history has not stored is kept, so
            # the next retry sees it: stopped before it was sent, refused at
            # admission, or failed after. A note the request sent carries the
            # reminder record it went out with. Unsent guidance has only its identity.
            self._history.ensure_user_message(
                additional_text,
                created_at=created_at,
                kind="injected",
                item_id=self._opening_item_id,
                reminder_source=bindings.inputs.input_properties,
            )
        self._tag_consumed_profile_switch(resume_after)
        await self.finalize_current_run()
        if binding_failure is not None:
            await self._bus.publish(
                Error(code="turn_admission_failed", message=str(binding_failure), session_id=self._session.session_id)
            )

    async def _run_passes(self, request: RunRequest, *, resume_after: Message | None = None) -> None:
        """Run the turn's pass and, after each steer, the next one, all in this run task.

        A steer aborts the running pass: what it committed is settled into
        history and the next pass goes on from there, delivering the steer
        message at its first model call. Only the last pass's outcome ends
        the turn.
        """
        # The handoff belongs to this input or retained tool even after a
        # steer clears the live input for the next pass.
        self._turn_state.current_input.profile_switch_item_id = read_analytics_item_id(
            resume_after.additional_properties
            if resume_after is not None
            else self._current.require_loaded().bindings.inputs.input_properties
        )
        while True:
            bindings = self._current.require_loaded().bindings
            # Input and settlement callbacks can call the model outside any attempt.
            with trajectory_scope(bindings.trajectory_context):
                outcome = await bindings.backend.run(request)
            bindings.record_outcome(outcome)
            # The pass gave its output up for the steer: settle it so, even when an owner closing took over its cause.
            if not isinstance(outcome, Aborted) or not bindings.state.steered:
                return
            await self._finalizer.settle_steered_pass(request.messages, withdraw=self._withdraw_answer)
            stopped = self._turn_state.lease.consume_pre_executor_interrupt()
            if stopped or outcome.cause is not AbortCause.STEER or self._session.shutting_down:
                # Stopped or closing since the steer: the turn ends interrupted, keeping what the steer settled.
                self._current.require_loaded().bindings.record_pre_run_interrupt()
                return
            request = self._current.require_loaded().bindings.inputs.steer_request()

    def _record_admission_failure(self, error: Exception) -> None:
        """Reject once, then use the ordinary Turn finalizer/save/lease release."""
        state = self._current.require_loaded().bindings.state
        state.run_failed = True
        state.last_error = str(error)
        logger.error("Turn admission failed: %s", format_exception_log_summary(error))

    async def finalize_current_run(self) -> PostRunOutcome:
        """Finalize the just-ended executor pass and close the terminal boundary."""
        loaded = self._current.loaded
        try:
            try:
                outcome = await self._finalizer.finalize()
            finally:
                # Steer settlement never enters this terminal boundary. Revoke
                # before a queued retry/new turn can acquire the execution lease.
                if loaded is not None:
                    loaded.bindings.approval.end_turn()
            # Dispatch consumes the queued request, including the id of any unsent note.
            note_id = self._turn_state.lease.pending_retry.retry.note_message_id
            dropped_retry_cwd = self._complete_finalized_run(outcome)
        except BaseException:
            self._clear_current_input()
            raise
        if dropped_retry_cwd is not None:
            await publish_working_dir_missing(
                self._bus, self._session.session_id, dropped_retry_cwd, note_message_id=note_id
            )
        return outcome

    async def pre_run(
        self,
        *,
        reset_batch_id: bool,
        is_retry: bool = False,
        has_opening_input: bool = True,
        user_message_id: str | None = None,
        note_message_id: str | None = None,
        preparation_scope_operation_id: str | None = None,
    ) -> None:
        """Common Turn setup before submitting a request to KernelConversation.

        ``has_opening_input`` says whether this pass sends a user-authored
        message (a fresh prompt or retry guidance) — only then does the pass
        have an opening item to name in its ``turn.started`` event.
        *user_message_id* is the frontend's own id for that message, recorded
        with the turn so a replay can hand the same id back.
        *note_message_id* is a guided retry's frontend id for its guidance,
        published with the pass's ``TurnStarted``.
        """
        self._turn_state.lease.advance_conversation_revision()
        self._session.pending_conversation_save = object()
        # Fresh and retry turns alike make this launch's surface the session's last one.
        self._session.mark_surface()
        self._fire_turn_started()
        self._current.require_loaded().consumed_injections.clear()
        self._current.require_loaded().intermediate_texts.clear()
        history_state = self._current.require_loaded().bindings.backend.history_state
        if not is_retry:
            self._session.turn_number += 1
            # Stop can interrupt a new turn before its first kernel request.
            history_state.pop(UNSENT_SUBAGENT_STATUSES_KEY, None)
        turn_counter = history_state.get("turn_counter", 0)
        self._turn_state.history_start_index = len(self._history.messages)
        self._turn_state.extension_edit = None
        logger.debug(
            "pre_run: is_retry=%s turn_number=%d turn_counter=%d fsm=%s",
            is_retry,
            self._session.turn_number,
            turn_counter,
            self._fsm.state.name,
        )
        self._current.require_loaded().bindings.reset_counters(reset_batch_id=reset_batch_id)
        if self._current.loaded is not None and self._current.require_loaded().loop_recorder is not None:
            self._current.require_loaded().loop_recorder.reset()
        if self._session.mutation_tracker is not None:
            if is_retry and self._session.mutation_tracker.current_turn is not None:
                self._session.mutation_tracker.reset_file_cache()
            else:
                self._session.mutation_tracker.start_turn(self._session.turn_number)
        turn_id, turn_number, event_user_message_id = await self._record_trajectory_turn_started(
            is_retry=is_retry,
            has_opening_input=has_opening_input,
            user_message_id=user_message_id,
            preparation_scope_operation_id=preparation_scope_operation_id,
        )
        # Admission can stop on either side of extension activation.
        scope = self._current.require_loaded().conversation.extension_scope
        self._turn_state.extension_edit = (
            HistoryEdit(self._history.state, opening_id=self._opening_item_id, scope=scope) if scope else None
        )
        # After the trajectory start, so a subscriber sees a turn whose identity
        # is already registered and, when the runtime records, whose opening
        # line has taken its sequence.
        await self._bus.publish(
            TurnStarted(
                session_id=self._session.session_id,
                turn_id=turn_id,
                turn_number=turn_number,
                is_retry=is_retry,
                user_message_id=event_user_message_id,
                opening_item_id=self._opening_item_id,
                note_message_id=note_message_id,
            )
        )

    async def _withdraw_answer(self, segment_ids: tuple[str, ...]) -> None:
        """History dropped the answer these segments showed: every frontend withdraws it.

        Delivered whole even when the turn is cancelled meanwhile, since the drop is already done.
        """
        loaded = self._current.require_loaded()
        scope = loaded.conversation.extension_scope
        if (edit := self._turn_state.extension_edit) is not None:
            edit.withdrawn_segments += segment_ids
        event = InvocationAnswerWithdrawn(
            origin=loaded.bindings.inputs.origin,
            session_id=self._session.session_id,
            segment_ids=segment_ids,
        )

        async def deliver() -> None:
            await self._bus.publish(event)
            if scope is not None:
                with trajectory_scope(loaded.bindings.trajectory_context):
                    await scope.withdraw(event.origin, segment_ids)

        await finish_close(asyncio.create_task(deliver()))

    async def _record_trajectory_turn_started(
        self,
        *,
        is_retry: bool,
        has_opening_input: bool,
        user_message_id: str | None,
        preparation_scope_operation_id: str | None,
    ) -> tuple[str, int, str | None]:
        """Open the pass's trajectory turn and register the logical turn.

        Returns the logical turn's id, its ordinal and the opening message id
        to publish. The turn id is minted here rather than in the log, so a
        runtime that records nothing still has an identity to publish,
        register and name in a retry. A fresh pass's id *is* the turn's; a
        retry pass mints an id of its own and joins the turn whose registry
        entry is last, taking that turn's ordinal too: every admitted pass
        registered before running, though a reopen can leave the running
        counter behind the registry.
        """
        recorder = self._trajectory_recorder
        history_state = self._current.require_loaded().bindings.backend.history_state
        self._opening_item_id = new_analytics_id() if has_opening_input else None
        pass_id = new_analytics_id()
        if is_retry:
            resumed = _resumed_turn(history_state, turn_number=self._session.turn_number)
            if resumed is None:
                # Nothing the retry could be resuming: it opens a turn of its own,
                # registered like a fresh pass so its identity outlives the pass.
                turn_id = pass_id
                turn_number = self._session.turn_number
                append_turn(
                    history_state,
                    TurnRecord(turn_number=turn_number, turn_id=turn_id, opening_item_id=self._opening_item_id),
                )
            else:
                # A retry resumes the turn the registry names last and reports
                # that turn's ordinal: the running counter can have been
                # reopened behind it (a failed turn moves the registry on
                # without moving the save), and the resumed turn's own ordinal
                # is the one clients were told. Its opener is the one the retry
                # belongs to, so that is the id the event carries.
                turn_id = resumed.turn_id
                turn_number = resumed.turn_number
                user_message_id = resumed.user_message_id
                confirm_resumed_turn(history_state)
        else:
            turn_id = pass_id
            turn_number = self._session.turn_number
            append_turn(
                history_state,
                TurnRecord(
                    turn_number=turn_number,
                    turn_id=turn_id,
                    opening_item_id=self._opening_item_id,
                    user_message_id=user_message_id,
                ),
            )
        await recorder.turn_started(
            turn_id=pass_id,
            logical_turn_id=turn_id,
            turn_number=turn_number,
            is_retry=is_retry,
            agent_profile_fingerprint=self._current.manifest.agent_profile_fingerprint,
            model_profile_fingerprint=self._current.manifest.model_profile_fingerprint,
            primary_cwd=self._session.workspace.primary_cwd if self._session.workspace is not None else "",
            history_state=history_state,
            opening_item_id=self._opening_item_id,
            preparation_scope_operation_id=preparation_scope_operation_id,
        )
        context = recorder.context()
        if context is not None:
            context = context.with_exchange_facts(
                trajectory_recorder.exchange_facts(
                    agent_profile_name=self._session.agent_profile.name
                    if self._session.agent_profile is not None
                    else "",
                    agent_profile_fingerprint=self._current.manifest.agent_profile_fingerprint,
                    model_profile=self._current.manifest.active_profile,
                    model_profile_fingerprint=self._current.manifest.model_profile_fingerprint,
                )
            )
        bindings = self._current.require_loaded().bindings
        bindings.approval.bind_guidance(
            turn_id, approval_guidance(history_state, turn_id, self._opening_item_id, resumed=is_retry)
        )
        bindings.trajectory_context = context
        self._current.require_loaded().bindings.inputs.set_opening_item_id(self._opening_item_id)
        return turn_id, turn_number, user_message_id

    @staticmethod
    def _preparation_operation_id(preparation: PreparationTrace | None) -> str | None:
        """Return a committed pre-turn operation id for the turn-start join."""
        if preparation is None or not preparation.start_committed:
            return None
        return preparation.operation_id

    async def _prepare_user_contents(self, text: str) -> list[Any] | None:
        """Return prepared user-message contents or publish a recoverable attachment error."""
        result = await self._content.prepare_fresh(text)
        return None if result is None else result.contents

    def _fire_turn_started(self) -> None:
        """Run the turn-started callback; failures never block the run."""
        try:
            self._on_turn_started()
        except Exception as exc:
            logger.debug("Failed to run turn started callback: %s", format_exception_log_summary(exc))

    def _open_turn_preamble(self) -> PreparationTrace | None:
        return PreparationTrace.open(
            scope=PreparationScope.TURN_PREAMBLE,
            phase="turn_dispatch",
            context=self._current.require_loaded().bindings.trajectory_context,
        )

    def _bind_turn_preamble(self, preamble: PreparationTrace) -> None:
        if not preamble.start_committed:
            return
        context = self._current.require_loaded().bindings.trajectory_context
        if context is not None:
            self._current.require_loaded().bindings.trajectory_context = context.with_turn_preamble(
                preamble.operation_id
            )

    async def _fire_before_turn(
        self,
        user_text: str,
        *,
        is_retry: bool = False,
        target_operation_id: str | None = None,
    ) -> None:
        """Publish a ``before_turn`` hook event."""
        await self._hooks.fire_before_turn(
            user_text,
            is_retry=is_retry,
            target_operation_id=target_operation_id,
        )

    async def _compute_workspace_notice(self, *, is_retry: bool) -> None:
        """Compute advisory boundary state before reminder preparation."""
        if not self._settings_handle.settings.workspace_change_notice:
            return
        turn_id = self._session.turn_number
        previous_turn = None if is_retry else turn_id - 1
        overlap_turn = turn_id if is_retry else turn_id - 1
        latest_agent_turn = turn_id if is_retry else turn_id - 1
        cwd = self._session.workspace.primary_cwd if self._session.workspace is not None else ""
        try:
            await asyncio.wait_for(
                asyncio.to_thread(
                    self._workspace_change_tracker.compute_turn_notice,
                    turn_id=turn_id,
                    mutation_tracker=self._session.mutation_tracker,
                    agent_turn_id=previous_turn,
                    overlap_turn_id=overlap_turn,
                    cwd=cwd,
                    max_entries=self._settings_handle.settings.workspace_change_notice_max_entries,
                    recovered=self._session.recovered_from_sidecar,
                    latest_agent_turn=latest_agent_turn,
                ),
                timeout=15.0,
            )
        except asyncio.CancelledError:
            self._workspace_change_tracker.notice_cancelled()
            raise
        except TimeoutError:
            # The turn continues to finalization, whose fresh baseline
            # capture absorbs whatever this comparison would have
            # reported — leave a persistent caveat, never absorb silently.
            self._workspace_change_tracker.notice_timed_out()
            logger.debug("Workspace notice computation exceeded its deadline")
        except Exception as exc:
            self._workspace_change_tracker.clear_boundary_notice()
            logger.debug("Workspace notice computation failed: %s", format_exception_log_summary(exc))

    def _requeue_undelivered_file_change(self) -> None:
        """Return a drained notice that no model request received."""
        if self._current.loaded is None:
            return
        notice = self._current.require_loaded().reminder_middleware.take_undelivered_file_change()
        if notice:
            self._workspace_change_tracker.requeue_notice(
                notice,
                cwd=self._session.workspace.primary_cwd if self._session.workspace is not None else None,
            )

    async def _prepare_request_context(self, prompt: str, *, keep: bool = False) -> ExtensionActivationError | None:
        """Restore extension state before adapting history for the outgoing request."""
        loaded = self._current.require_loaded()
        try:
            with trajectory_scope(loaded.bindings.trajectory_context):
                warnings = await prepare_extensions(
                    loaded.conversation,
                    loaded.bindings.inputs.origin,
                    loaded.reminder_middleware,
                    prompt,
                    keep=keep,
                    history=loaded.bindings.backend.history_state,
                    history_edit=self._turn_state.extension_edit,
                )
        except ExtensionActivationError as exc:
            return exc
        scope = loaded.conversation.extension_scope
        if (
            scope is not None
            and scope.failures
            and self._current.loaded is loaded
            and (manifest := self._loader.apply_extension_failures(scope.failures))
        ):
            await self._bus.publish(manifest.runtime_update(self._session.session_id))
        for warning in warnings:
            await self._bus.publish(warning)
        pin = self._turn_state.active_shortcut_pin
        if pin is not None and scope and scope.failures and not await self._skills.verify_managed_pins(pin):
            return ExtensionActivationError("A tool required by this shortcut is unavailable.")
        # Restore extensions against the saved image bytes first. A lower
        # send limit rewrites those bytes in place for both new turns and retries.
        await self._content.shrink_history_images()
        return None

    async def _refresh_runtime_skills(self, *, update_active_turn: bool = False) -> None:
        """Refresh runtime skills and optionally update the active reminder snapshot."""
        await self._skills.refresh(update_active_turn=update_active_turn)

    def _retry_approval_context_messages(self, additional_text: str) -> list[str]:
        """Return current-turn user texts approval should see during a retry."""
        messages = self._current_turn_user_messages()
        stripped = additional_text.strip()
        if stripped:
            messages.append(stripped)
        if messages:
            return messages
        latest = self._latest_user_message()
        return [latest] if latest else []

    def _current_turn_user_messages(self) -> list[str]:
        """Return user messages after the last turn marker.

        The approval judge sees user input, including injections and retry
        guidance. Internal nudges and delegation reports carry no authorization.
        """
        history_messages = self._history.messages
        start = current_turn_start(history_messages)

        messages: list[str] = []
        for message in history_messages[start:]:
            if is_human_user_message(message):
                text = _user_request_text(message)
                if text:
                    messages.append(text)
        return messages

    def _latest_user_message(self) -> str:
        """Return the latest REAL user message in the full history.

        Fallback leg of the approval-judge context: skips synthetic
        ``continue`` nudges so a synthetic-only current region surfaces the
        last real user message (typically the interrupted turn's opener)
        instead of a fabricated ``continue`` request.
        """
        for message in reversed(self._history.messages):
            if is_human_user_message(message):
                text = _user_request_text(message)
                if text:
                    return text
        return ""

    def _tag_consumed_profile_switch(self, resume_after: Message | None = None) -> None:
        """Mark where the new agent's part of the transcript begins."""
        if self._current.loaded is None:
            return
        switched_to = self._current.require_loaded().reminder_middleware.sources.profile_switch.consumed_switch_to
        if not switched_to:
            return
        if resume_after is not None:
            resume_after.additional_properties[HistoryMarkerKind.PROFILE_SWITCH_TO_KEY] = switched_to
        else:
            self._history.tag_last_user_message(HistoryMarkerKind.PROFILE_SWITCH_TO_KEY, switched_to)

    def _queue_skill_reference_reminder(self, text: str, *, for_next_turn: bool) -> None:
        """Queue a system reminder when *text* starts with a loaded skill reference."""
        if self._current.loaded is None:
            return
        reminder = self._skills.reference_reminder(text)
        if reminder is None:
            return
        self._current.require_loaded().reminder_middleware.queue_hook_reminders(
            [reminder],
            for_next_turn=for_next_turn,
        )

    def _complete_finalized_run(self, outcome: PostRunOutcome) -> str | None:
        """Synchronously finish retry dispatch, scope expiry, and recovery cleanup.

        Return the missing working directory when it made a queued retry drop.
        """
        task_before_pending_retry = self._turn_state.lease.run_task
        dropped_retry_cwd = self._retry_factory().start_pending_retry_if_due()
        self._turn_state.lease.discard_pre_executor_interrupt(task_before_pending_retry)
        task_after_pending_retry = self._turn_state.lease.run_task
        retry_dispatched = (
            task_after_pending_retry is not None
            and task_after_pending_retry is not task_before_pending_retry
            and not task_after_pending_retry.done()
        )
        if (
            (dropped_retry_cwd is not None or task_before_pending_retry is not None)
            and not retry_dispatched
            and self._fsm.state == EngineState.RUNNING
        ):
            # The pass moved PENDING_RETRY to RUNNING for a retry that will not
            # start; end in the state the pass itself reached.
            self._fsm.try_transition(Trigger.RUN_INTERRUPTED if outcome.interrupted else Trigger.RUN_COMPLETED)
        if not retry_dispatched and not outcome.failed:
            _expire_current_run_scope(self._turn_state, self._current, outcome.completed_scope)
        self._clear_current_input()
        return dropped_retry_cwd

    def _clear_current_input(self) -> None:
        """Clear current-turn recovery input, and when its pass began, after run finalization."""
        self._turn_state.clear_current_input()
        self._turn_state.active_shortcut_pin = None
        self._turn_state.pass_started_at = None
