# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""One cancellable side question alongside a session's main execution lease."""

from __future__ import annotations

import asyncio
import copy
import logging
import threading
from dataclasses import dataclass
from typing import TYPE_CHECKING

from chrys.foundation.events.types import (
    InvocationSideQuestionEnded,
    InvocationSideQuestionFailed,
    RollbackResult,
    SessionSaved,
    SideQuestionCancelled,
    SideQuestionHistoryRequested,
    SideQuestionRequested,
    SideQuestionsReset,
)
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.foundation.models.side_questions import SideQuestionEntry, SideQuestionPosition
from chrys.foundation.models.turns import completed_turn_count, has_unclosed_turn
from chrys.foundation.models.workspace import session_workdirs
from chrys.foundation.trajectory.context import side_call_scope
from chrys.foundation.trajectory.envelope import ActorRole
from chrys.foundation.util.abandonable import run_abandonable
from chrys.orchestration.engine.run.turn_hooks import usage_payload
from chrys.orchestration.invoker.content_projection import ContentProjector
from chrys.orchestration.invoker.origin import BoundEmitter
from chrys.service.hooks.events import HookEvent
from chrys.service.hooks.manager import check_operation
from chrys.service.hooks.operation import HookOperation
from chrys.service.llm.side_question import (
    answer_side_question,
    conversation_snapshot_with_anchor,
    side_question_instructions,
)
from chrys.service.session.side_questions import SideQuestionSessionSeed, load_side_questions, order_side_questions

if TYPE_CHECKING:
    from pathlib import Path

    from chrys.foundation.events.bus import EventBus
    from chrys.foundation.trajectory.context import TrajectoryContext
    from chrys.orchestration.engine.build.loaded import LoadedAgent
    from chrys.orchestration.engine.execution import ExecutionLease
    from chrys.orchestration.engine.state.active_session import ActiveSession
    from chrys.orchestration.engine.state.current_agent import CurrentAgent
    from chrys.orchestration.engine.state.lifecycle_permits import LifecyclePermits
    from chrys.orchestration.engine.trajectory import TrajectoryRecorder
    from chrys.service.profiles.models.schema import ModelProfile
    from chrys.service.session.history import SessionHistoryManager
    from chrys.service.state.store import StateStore

logger = logging.getLogger(__name__)
_CLEANUP_TIMEOUT_SECONDS = 0.25


@dataclass(frozen=True, slots=True)
class SideQuestionCapture:
    """One immutable snapshot of the conversation reference and its request-time position."""

    context: str
    position: SideQuestionPosition


@dataclass
class _Question:
    emitter: BoundEmitter
    created_at: str
    seed: SideQuestionSessionSeed
    operation: HookOperation
    writes_cancelled: threading.Event
    position: SideQuestionPosition
    task: asyncio.Task[None] | None = None
    cancelled: bool = False


class SideQuestions:
    """Own disposable side work without making main-session operations wait for it."""

    def __init__(
        self,
        *,
        bus: EventBus,
        session: ActiveSession,
        current: CurrentAgent,
        permits: LifecyclePermits,
        history: SessionHistoryManager,
        recorder: TrajectoryRecorder,
        state_store: StateStore | None,
        lease: ExecutionLease,
    ) -> None:
        self._bus = bus
        self._session = session
        self._current = current
        self._permits = permits
        self._history = history
        self._recorder = recorder
        self._store = state_store
        self._lease = lease
        self._memory_session = ""
        self._unsaved_answer_session_id: str | None = None
        self._memory_entries: tuple[SideQuestionEntry, ...] = ()
        self._active: _Question | None = None
        self._run_tasks: set[asyncio.Task[None]] = set()
        self._commit_tasks: dict[asyncio.Task[None], threading.Event] = {}
        self._closed = False
        self._writes_cancelled = threading.Event()

    @property
    def blocks_takeover(self) -> bool:
        """An answer can outlive its failed save as the only copy in this window."""
        return (
            bool(self._run_tasks)
            or self._writes_cancelled in self._commit_tasks.values()
            or (
                self._unsaved_answer_session_id is not None
                and self._unsaved_answer_session_id == self._session.session_id
            )
        )

    async def subscribe(self) -> None:
        await self._bus.subscribe(SideQuestionRequested, self.request)
        await self._bus.subscribe(SideQuestionCancelled, self.cancel)
        await self._bus.subscribe(SideQuestionHistoryRequested, self.read_history)
        await self._bus.subscribe(RollbackResult, self.reset)

    def _capture_context(self, loaded: LoadedAgent) -> SideQuestionCapture:
        """Freeze the reference transcript and turn position in one synchronous pass."""
        messages = list(self._history.messages)
        has_active_pass = loaded.bindings.backend.active_handle is not None
        # The history provider commits a run at its end. The recorder already holds the current
        # input and landed exchanges in chronological order, never the response still on the wire.
        if has_active_pass:
            messages.extend(loaded.loop_recorder.live_messages())
        # ``has_started_wire_call`` stays true once the active pass has entered its first wire
        # call (covering Responses store=True incremental calls and whole-run retry backoff).
        is_mid_turn = has_unclosed_turn(messages) or (has_active_pass and loaded.loop_recorder.has_started_wire_call)
        state = self._history.state
        compressed_msgs = state.get("compressed_msgs")
        completed = completed_turn_count(
            state.get("turn_counter"),
            (message.additional_properties for message in self._history.messages),
            (block.turn_range for block in (compressed_msgs if isinstance(compressed_msgs, list) else ())),
        )
        context, last_item_id = conversation_snapshot_with_anchor(messages)
        return SideQuestionCapture(
            context=context,
            position=SideQuestionPosition(
                turn_number=completed + (1 if is_mid_turn else 0),
                is_mid_turn=is_mid_turn,
                last_item_id=last_item_id,
            ),
        )

    async def request(self, event: SideQuestionRequested) -> None:
        session_id = self._session.session_id
        profile = self._current.manifest.active_profile
        if (
            self._closed
            or self._session.shutting_down
            or self._permits.agent_loading
            or self._lease.session_operations
            or self._lease.workflow is not None
            or not session_id
            or event.session_id != session_id
            or not event.request_id
            or not event.question.strip()
            or profile is None
            or self._current.loaded is None
            or self._active is not None
            or (self._store is not None and not self._session.guard.owns(session_id))
        ):
            return
        origin = InvocationOrigin(
            kind="side_question", session_id=session_id, invocation_id=event.request_id, parent=None
        )
        agent = self._session.agent_profile
        workspace = self._session.workspace
        seed = SideQuestionSessionSeed(
            agent_profile=agent.name if agent else "",
            agent_display_name=agent.display_name if agent else "",
            agent_profile_id=agent.id if agent else "",
            primary_cwd=workspace.primary_cwd if workspace else "",
            working_dirs=tuple(directory.path for directory in session_workdirs(workspace)) if workspace else (),
            model_provider=profile.provider,
            model_api_style=profile.api_style or "",
            model_id=profile.model_id,
            model_profile_id=profile.id,
            last_surface=self._session.surface,
        )
        capture = self._capture_context(self._current.require_loaded())
        active = _Question(
            BoundEmitter(self._bus, origin),
            event.timestamp.isoformat(),
            seed,
            HookOperation(subject="input", session_id=session_id, origin=origin, input_text=event.question),
            self._writes_cancelled,
            capture.position,
        )
        profile = copy.deepcopy(profile)
        self._active = active
        event.accepted = True
        task = asyncio.create_task(
            self._run(
                active,
                profile,
                event.question,
                capture.context,
                self._session.session_dir,
                self._recorder.context(),
            ),
            name=f"chrys.side-question.{event.request_id}",
        )
        active.task = task
        self._run_tasks.add(task)
        task.add_done_callback(self._run_tasks.discard)

    def _is_current(self, active: _Question) -> bool:
        return (
            self._active is active
            and not active.cancelled
            and not active.writes_cancelled.is_set()
            and not self._closed
            and active.emitter.origin.session_id == self._session.session_id
        )

    async def _run(
        self,
        active: _Question,
        profile: ModelProfile,
        question: str,
        context: str,
        session_dir: Path | None,
        trajectory: TrajectoryContext | None,
    ) -> None:
        delivered = False
        try:
            if not self._is_current(active):
                return
            decision = await check_operation(
                self._session.hook_manager,
                HookEvent.USER_PROMPT_SUBMIT,
                active.operation,
                lambda: {
                    "session_id": active.emitter.origin.session_id,
                    "profile": active.seed.agent_profile,
                    "cwd": active.seed.primary_cwd,
                    "text": question,
                    "injected": False,
                    "side_question": True,
                    # The fields every ``user_prompt_submit`` payload carries: a hook reads
                    # them without asking which kind of input it was handed.
                    "usage": usage_payload(self._session),
                    # What this call itself puts at the top, not the main agent's instructions:
                    # a side question answers with no tools, from a prompt of its own. Built
                    # without this check's reminders, which do not exist yet and reach the call
                    # the way a main turn's do, after the decision.
                    "system_prompt": side_question_instructions(),
                },
                scope="session",
                trajectory_context=trajectory,
                origin=active.emitter.origin,
            )
            if not self._is_current(active):
                return
            failure = None
            if decision.blocked:
                failure = InvocationSideQuestionFailed(
                    origin=active.emitter.origin, kind="blocked", reason=decision.block_reason
                )
            elif decision.invalidated or active.operation.commit_input(question) is not None:
                failure = InvocationSideQuestionFailed(origin=active.emitter.origin)
            if failure is not None:
                self._active = None
                await active.emitter.publish(failure)
                delivered = True
                return
            with side_call_scope(ActorRole.SIDE_QUESTION, context=trajectory):
                answer = await answer_side_question(
                    profile,
                    session_id=active.emitter.origin.session_id,
                    session_dir=session_dir,
                    question=question,
                    context=context,
                    reminders=decision.system_reminders,
                )
            if self._is_current(active):
                entry = SideQuestionEntry(active.created_at, question, answer, position=active.position)
                session_id = active.emitter.origin.session_id
                if self._memory_session != session_id:
                    self._memory_session, self._memory_entries = session_id, ()
                self._memory_entries = order_side_questions((*self._memory_entries, entry))
                # Present the answer independently of disk I/O. Completed answers remain available
                # in this session even if best-effort persistence fails.
                commit = asyncio.create_task(self._persist(active, entry))
                self._commit_tasks[commit] = active.writes_cancelled
                commit.add_done_callback(self._commit_tasks.pop)
                projector = ContentProjector(active.emitter, shows_whole_segments=True)
                await projector.publish_text("answer", answer)
                if self._is_current(active):
                    # A completion handler may show the answer and then await history I/O.
                    # Admit the next question as soon as the frontend observes completion.
                    self._active = None
                    await projector.finish("completed")
                    delivered = True
        except Exception:
            logger.debug("Side question failed", exc_info=True)
            if self._is_current(active):
                self._active = None
                await active.emitter.publish(
                    InvocationSideQuestionFailed(
                        origin=active.emitter.origin, session_id=active.emitter.origin.session_id
                    )
                )
                delivered = True
        finally:
            active.operation.invalidate("side_question_ended")
            if self._active is active:
                self._active = None
            if not delivered:
                await active.emitter.publish(InvocationSideQuestionEnded(origin=active.emitter.origin))

    async def _persist(self, active: _Question, entry: SideQuestionEntry) -> None:
        if self._store is None or active.writes_cancelled.is_set():
            return
        try:
            created_archive = await self._store.save_side_question(
                active.emitter.origin.session_id, entry, active.seed, cancelled=active.writes_cancelled
            )
        except Exception:
            logger.warning("Failed to save side question history", exc_info=True)
            if not active.writes_cancelled.is_set():
                self._unsaved_answer_session_id = active.emitter.origin.session_id
                await active.emitter.publish(InvocationSideQuestionFailed(origin=active.emitter.origin, kind="save"))
        else:
            if created_archive:
                await self._bus.publish(SessionSaved(session_id=active.emitter.origin.session_id))

    async def read_history(self, event: SideQuestionHistoryRequested) -> None:
        session_id = self._session.session_id
        if self._closed or self._session.shutting_down or not session_id or event.session_id != session_id:
            return
        event.accepted = True
        memory = self._memory_entries if self._memory_session == session_id else ()
        if event.presence_only and memory:
            event.entries = memory[:1]
            return
        generation = self._writes_cancelled
        entries: tuple[SideQuestionEntry, ...] = ()
        try:
            if self._store is not None:
                directory = self._store.session_dir(session_id)
                entries = await run_abandonable("icode-workspace-folders", load_side_questions, directory, session_id)
        except Exception:
            logger.warning("Failed to read side question history", exc_info=True)
            event.failed = True
        if generation.is_set():
            event.accepted = False
            return
        memory = self._memory_entries if self._memory_session == session_id else ()
        if event.presence_only:
            event.entries = (entries or memory)[:1]
            return
        event.entries = order_side_questions((*entries, *(entry for entry in memory if entry not in entries)))

    async def has_history(self) -> bool:
        event = SideQuestionHistoryRequested(session_id=self._session.session_id, presence_only=True)
        await self.read_history(event)
        return bool(event.entries)

    def _cancel_active(self) -> _Question | None:
        active, self._active = self._active, None
        if active is not None and not active.cancelled:
            active.cancelled = True
            active.operation.invalidate("side_question_cancelled")
            if active.task is not None and not active.task.done():
                active.task.cancel()
            return active
        return None

    async def cancel(self, event: SideQuestionCancelled) -> None:
        active = self._active
        if active is not None and (
            event.session_id == active.emitter.origin.session_id
            and event.request_id == active.emitter.origin.invocation_id
        ):
            # Keep cleanup owned for session teardown, while immediately admitting a replacement.
            self._cancel_active()

    async def reset(self, event: RollbackResult) -> None:
        if event.session_id == self._session.session_id:
            await self.stop_running()

    async def stop_running(self) -> None:
        """Stop running questions and close the card, keeping answers and queued writes."""
        await self._stop(tuple(self._run_tasks))

    async def quiesce(self) -> None:
        """End this session's side work, forgetting answers and invalidating queued writes.

        Store workers check the invalidation under the existing session write lock. A worker
        already holding it finishes before deletion; a queued one cannot recreate a deleted session.
        On a session change, stop running questions and let commits finish in the background.
        A commit already holding the lock can then report that it created an archive. Closing
        the engine cancels commit tasks as well.
        """
        self._writes_cancelled.set()
        self._writes_cancelled = threading.Event()
        self._memory_session, self._memory_entries = "", ()
        self._unsaved_answer_session_id = None
        tasks = self._run_tasks | self._commit_tasks.keys() if self._closed else self._run_tasks
        await self._stop(tuple(tasks))

    async def _stop(self, tasks: tuple[asyncio.Task[None], ...]) -> None:
        cancelled = self._cancel_active()
        for task in tasks:
            task.cancel()
        if cancelled is not None:
            # A task cancelled before its first step never enters _run's terminal-event finally.
            await cancelled.emitter.publish(InvocationSideQuestionEnded(origin=cancelled.emitter.origin))
        await self._bus.publish(SideQuestionsReset(session_id=self._session.session_id))
        if tasks:
            _, pending = await asyncio.wait(tasks, timeout=_CLEANUP_TIMEOUT_SECONDS)
            for task in pending:
                task.cancel()
            if pending:
                logger.warning("Side question cleanup exceeded its grace period; continuing session operation")

    async def close(self) -> None:
        self._closed = True
        await self.quiesce()
