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
    InvocationSideQuestionStarted,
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
from chrys.foundation.util.session_ids import same_session_id, session_id_key
from chrys.orchestration.engine.run.turn_hooks import usage_payload
from chrys.orchestration.invoker.content_projection import ContentProjector
from chrys.orchestration.invoker.origin import BoundEmitter
from chrys.service.hooks.events import HookEvent
from chrys.service.hooks.manager import check_operation
from chrys.service.hooks.operation import HookOperation
from chrys.service.llm.side_question import (
    answer_side_question,
    conversation_snapshot_with_anchor,
    side_question_call_preview,
)
from chrys.service.session.history import merge_consumed_injections
from chrys.service.session.side_questions import (
    SideQuestionSessionSeed,
    SideQuestionWriteGuard,
    entry_thread_id,
    load_side_questions,
    order_side_questions,
)

if TYPE_CHECKING:
    from collections.abc import Iterable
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
    """One immutable snapshot of the conversation reference and its run-start position."""

    context: str
    position: SideQuestionPosition


@dataclass
class _Question:
    emitter: BoundEmitter
    created_at: str
    operation: HookOperation
    writes_cancelled: threading.Event
    position: SideQuestionPosition | None = None
    """Captured at run-start time (same instant as the context snapshot) so queued follow-ups stay consistent."""
    task: asyncio.Task[None] | None = None
    cancelled: bool = False
    question: str = ""
    """The round's text, kept so a queued round can run unchanged at dequeue time."""
    thread_id: str = ""
    """The thread this round belongs to; equals the round's own id for a first question."""
    follow_up: bool = False
    """True when the user submitted this round as a follow-up on an existing thread."""
    started: bool = False
    """True once ``_run`` has entered its ``try``/``finally`` cleanup boundary."""
    generation: int = 0
    """Monotonic run generation assigned when this round starts."""
    queued_behind_generation: int = 0
    """Run generation of the active round this pending follow-up was queued behind."""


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
        self._memory_entries: tuple[SideQuestionEntry, ...] = ()
        self._active: _Question | None = None
        self._pending: _Question | None = None
        self._generation = 0
        self._known_thread_session = ""
        self._known_thread_roots: set[str] = set()
        self._run_tasks: set[asyncio.Task[None]] = set()
        self._commit_tasks: dict[asyncio.Task[None], threading.Event] = {}
        self._closed = False
        self._writes_cancelled = threading.Event()
        self._saving: dict[asyncio.Task[bool], SideQuestionWriteGuard] = {}
        self._failed_answers: dict[str, list[SideQuestionEntry]] = {}

    @property
    def blocks_takeover(self) -> bool:
        """An answer can outlive its failed save as the only copy in this window."""
        return (
            bool(self._run_tasks)
            or self._writes_cancelled in self._commit_tasks.values()
            or self._pending is not None
            or session_id_key(self._session.session_id or "") in self._failed_answers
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
            merge_consumed_injections(messages, loaded.consumed_injections)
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
            or self._pending is not None
            or (self._store is not None and not self._session.guard.owns(session_id))
        ):
            return
        follow_up = bool(event.thread_id.strip())
        if follow_up and not self._thread_known(event.thread_id.strip()):
            return
        thread_id = event.thread_id.strip() or event.request_id
        origin = (
            InvocationOrigin(
                kind="side_question",
                session_id=session_id,
                invocation_id=event.request_id,
                parent=InvocationOrigin(
                    kind="side_question", session_id=session_id, invocation_id=thread_id, parent=None
                ),
            )
            if follow_up
            else InvocationOrigin(
                kind="side_question", session_id=session_id, invocation_id=event.request_id, parent=None
            )
        )
        active = _Question(
            BoundEmitter(self._bus, origin),
            event.timestamp.isoformat(),
            HookOperation(subject="input", session_id=session_id, origin=origin, input_text=event.question),
            self._writes_cancelled,
            question=event.question,
            thread_id=thread_id,
            follow_up=follow_up,
        )
        if self._active is not None:
            if not follow_up:
                # The main bar never queues: a new thread waits for the user to resubmit.
                return
            # A follow-up queues in the single pending slot. Zero snapshot work happens
            # here (design D2): the dequeue captures context and position at its own run-start moment.
            active.queued_behind_generation = self._active.generation
            self._pending = active
            event.accepted = True
            event.queued = True
            return
        self._start(active, profile)
        event.accepted = True

    def _start(self, active: _Question, profile: ModelProfile) -> None:
        """Admit a round to run now; the snapshot and position capture share this run-start moment."""
        capture = self._capture_context(self._current.require_loaded())
        active.position = capture.position
        profile = copy.deepcopy(profile)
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
        self._remember_thread_roots((active.thread_id,))
        self._generation += 1
        active.generation = self._generation
        self._active = active
        task = asyncio.create_task(
            self._run(
                active,
                profile,
                seed,
                active.question,
                capture.context,
                self._session.session_dir,
                self._recorder.context(),
            ),
            name=f"chrys.side-question.{active.emitter.origin.invocation_id}",
        )
        active.task = task
        self._run_tasks.add(task)
        task.add_done_callback(self._run_tasks.discard)

    def _remember_thread_roots(self, thread_ids: Iterable[str]) -> None:
        """Record thread roots admitted or shown for this session; a session switch clears them."""
        session_id = self._session.session_id
        if not session_id or self._known_thread_session != session_id:
            self._known_thread_session = session_id
            self._known_thread_roots = set()
        self._known_thread_roots.update(thread_ids)

    def _thread_known(self, thread_id: str) -> bool:
        """A thread is known when this session admitted, showed, or completed one of its rounds."""
        session_id = self._session.session_id
        if self._known_thread_session == session_id and thread_id in self._known_thread_roots:
            return True
        return self._memory_session == session_id and any(
            entry_thread_id(entry) == thread_id for entry in self._memory_entries
        )

    def _answers_in_memory(self, session_id: str) -> tuple[SideQuestionEntry, ...]:
        if same_session_id(self._memory_session, session_id):
            return self._memory_entries
        return tuple(self._failed_answers.get(session_id_key(session_id), ()))

    async def _load_thread_history(self, thread_id: str) -> tuple[SideQuestionEntry, ...]:
        """Assemble a thread's completed turns from disk and memory, newest last.

        Memory leads so the round a dequeue follows sees the turn that just
        finished even while its best-effort save is still in flight; the disk
        read covers threads restored from earlier runs.
        """
        if not thread_id:
            return ()
        session_id = self._session.session_id
        if not session_id:
            return ()
        entries: tuple[SideQuestionEntry, ...] = ()
        if self._store is not None:
            try:
                directory = self._store.session_dir(session_id)
                entries = await asyncio.to_thread(load_side_questions, directory, session_id)
            except Exception:
                logger.warning("Failed to read side question history", exc_info=True)
        memory = self._answers_in_memory(session_id)
        merged = (*entries, *(entry for entry in memory if entry not in entries))
        return tuple(entry for entry in order_side_questions(merged) if entry_thread_id(entry) == thread_id)

    async def _drop_pending(self, *, notify: bool, owner_generation: int | None = None) -> None:
        """Clear the pending slot (scoped to *owner_generation* when given); ``notify`` ends it without running."""
        pending = self._pending
        if pending is None:
            return
        if owner_generation is not None and pending.queued_behind_generation != owner_generation:
            return
        self._pending = None
        if notify:
            await pending.emitter.publish(InvocationSideQuestionEnded(origin=pending.emitter.origin))

    async def _dequeue_pending(self, *, owner_generation: int) -> None:
        """Start the queued round once its owning running round completed successfully.

        Called from ``_run``'s finally only after a completed answer: the
        terminal event has been published and the slot is still held, so a
        main-bar submission in between saw the pending round as busy (design
        D4). Scoping by ``owner_generation`` guarantees a finishing earlier
        round never dequeues or drops a follow-up queued behind a newer round.
        Any other gate failing here drops the round with an ``Ended`` receipt
        instead of stranding a queued indicator no later trigger would clear.
        """
        pending = self._pending
        if pending is None or self._active is not None or pending.queued_behind_generation != owner_generation:
            return
        session_id = self._session.session_id
        profile = self._current.manifest.active_profile
        if (
            self._closed
            or self._session.shutting_down
            or self._permits.agent_loading
            or self._lease.session_operations
            or self._lease.workflow is not None
            or not session_id
            or pending.emitter.origin.session_id != session_id
            or profile is None
            or self._current.loaded is None
            or (self._store is not None and not self._session.guard.owns(session_id))
        ):
            await self._drop_pending(notify=True, owner_generation=owner_generation)
            return
        self._pending = None
        self._start(pending, profile)
        await pending.emitter.publish(InvocationSideQuestionStarted(origin=pending.emitter.origin))

    def _is_current(self, active: _Question) -> bool:
        return (
            self._active is active
            and not active.cancelled
            and not active.writes_cancelled.is_set()
            and not self._closed
            and not self._session.shutting_down
            and active.emitter.origin.session_id == self._session.session_id
        )

    async def _run(
        self,
        active: _Question,
        profile: ModelProfile,
        seed: SideQuestionSessionSeed,
        question: str,
        context: str,
        session_dir: Path | None,
        trajectory: TrajectoryContext | None,
    ) -> None:
        active.started = True
        delivered = False
        completed = False
        try:
            if not self._is_current(active):
                return
            # A first question opens its own thread: its id is minted for the round, so
            # nothing can sit under it — the thread read is a follow-up's cost alone.
            thread_history = await self._load_thread_history(active.thread_id) if active.follow_up else ()
            if not self._is_current(active):
                return
            # Even a native model can gain a managed submit hook after the agent was built.
            # Check at run time so queued follow-ups use the bindings in force at dequeue.
            loaded = self._current.require_loaded()
            if loaded.plugin_admission is not None:
                from chrys.service.plugins.resolver import verify_managed_admission

                valid = await run_abandonable(
                    "icode-plugin-authorization",
                    verify_managed_admission,
                    loaded.runtime.platform.config_dir,
                    loaded.runtime.cwd,
                    skill_pins=None,
                    shortcut_pin=None,
                    admission=loaded.plugin_admission,
                )
                if not self._is_current(active):
                    return
                if not valid or self._current.loaded is not loaded:
                    self._active = None
                    await active.emitter.publish(
                        InvocationSideQuestionFailed(
                            origin=active.emitter.origin,
                            kind="blocked",
                            reason="Plugin bindings changed. Reload the agent and try again.",
                        )
                    )
                    delivered = True
                    return
            decision = await check_operation(
                self._session.hook_manager,
                HookEvent.USER_PROMPT_SUBMIT,
                active.operation,
                lambda: {
                    "session_id": active.emitter.origin.session_id,
                    "profile": seed.agent_profile,
                    "cwd": seed.primary_cwd,
                    "text": question,
                    "injected": False,
                    "side_question": True,
                    # A follow-up round says so; a first question omits the field
                    # (a missing value reads as false, like every kind marker).
                    **({"side_question_follow_up": True} if active.follow_up else {}),
                    # The fields every ``user_prompt_submit`` payload carries: a hook reads
                    # them without asking which kind of input it was handed.
                    "usage": usage_payload(self._session),
                    # What this call itself puts at the top, not the main agent's instructions:
                    # a side question answers with no tools, from a prompt of its own. Built
                    # without this check's reminders, which do not exist yet and reach the call
                    # the way a main turn's do, after the decision. With thread history the
                    # base is the multi-turn variant, including any dropped-turns note.
                    "system_prompt": side_question_call_preview(
                        profile, question=question, context=context, thread_history=thread_history
                    ),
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
                    thread_history=thread_history,
                )
            if self._is_current(active):
                entry = SideQuestionEntry(
                    active.created_at, question, answer, active.thread_id, position=active.position
                )
                session_id = active.emitter.origin.session_id
                self._memory_entries = order_side_questions((*self._answers_in_memory(session_id), entry))
                self._memory_session = session_id
                # Present the answer independently of disk I/O. Completed answers remain available
                # in this session even if best-effort persistence fails.
                if self._store is not None:
                    guard = SideQuestionWriteGuard(session_id)
                    save = asyncio.create_task(self._store.save_side_question(session_id, entry, seed, cancelled=guard))
                    self._saving[save] = guard
                    # Custom stores and failures before taking the lock have
                    # no earlier handoff point than completion.
                    save.add_done_callback(lambda _: guard.protected.set())
                    commit = asyncio.create_task(self._persist(active, entry, save))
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
                    completed = True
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
            if completed:
                await self._dequeue_pending(owner_generation=active.generation)
            else:
                # A failed or cancelled round never auto-runs its own queued follow-up: return it
                # to the composer so the user can inspect the failure and edit or resubmit, without
                # touching any follow-up queued behind a newer round.
                await self._drop_pending(notify=True, owner_generation=active.generation)

    async def _persist(self, active: _Question, entry: SideQuestionEntry, save: asyncio.Task[bool]) -> None:
        guard = self._saving[save]
        try:
            created_archive = await save
        except Exception:
            logger.warning("Failed to save side question history", exc_info=True)
            if not guard.is_set():
                self._failed_answers.setdefault(session_id_key(guard.session_id), []).append(entry)
                # The original session may have been reopened and asked another question
                # while the old worker still held the lock.
                if same_session_id(self._memory_session, guard.session_id) and entry not in self._memory_entries:
                    self._memory_entries = order_side_questions((*self._memory_entries, entry))
                await active.emitter.publish(InvocationSideQuestionFailed(origin=active.emitter.origin, kind="save"))
        else:
            if created_archive:
                await self._bus.publish(SessionSaved(session_id=active.emitter.origin.session_id))
        finally:
            self._saving.pop(save, None)

    async def read_history(self, event: SideQuestionHistoryRequested) -> None:
        session_id = self._session.session_id
        if self._closed or self._session.shutting_down or not session_id or event.session_id != session_id:
            return
        event.accepted = True
        memory = self._answers_in_memory(session_id)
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
        memory = self._answers_in_memory(session_id)
        if event.presence_only:
            event.entries = (entries or memory)[:1]
            return
        event.entries = order_side_questions((*entries, *(entry for entry in memory if entry not in entries)))
        # Every thread the frontend just saw is follow-up-able: recording the roots here
        # keeps admission synchronous (no disk read inside request), matching the single
        # capture rule for immediately-running rounds.
        self._remember_thread_roots(entry_thread_id(entry) for entry in event.entries)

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
            cancelled = self._cancel_active()
            if cancelled is not None and not cancelled.started:
                # A task cancelled before its first step never enters _run's finally: emit its
                # terminal event and drop any queued follow-up back to the composer without running it.
                await cancelled.emitter.publish(InvocationSideQuestionEnded(origin=cancelled.emitter.origin))
                await self._drop_pending(notify=True, owner_generation=cancelled.generation)
            return
        pending = self._pending
        if (
            pending is not None
            and event.session_id == pending.emitter.origin.session_id
            and event.request_id == pending.emitter.origin.invocation_id
        ):
            # The controller asked for this itself and already returned the text to the
            # input row; clearing the slot here is the whole effect.
            self._pending = None

    async def reset(self, event: RollbackResult) -> None:
        if event.session_id == self._session.session_id:
            await self.stop_running()

    async def stop_running(self) -> None:
        """Stop running questions and close the card, keeping answers and queued writes.

        A queued round is dropped without running: session switches, restores and
        rollbacks never resurrect submitted-but-unstarted side work.
        """
        await self._drop_pending(notify=False)
        await self._stop(tuple(self._run_tasks))

    def forget_deleted(self, session_id: str) -> None:
        self._failed_answers.pop(session_id_key(session_id), None)
        for guard in self._saving.values():
            if same_session_id(guard.session_id, session_id):
                # A worker can release the disk lock before its failure is delivered.
                guard.set()

    async def hand_off_answers(self) -> None:
        """Only queued writes need the old session lease. Never wait on a SessionSaved subscriber."""
        if self._saving:
            await asyncio.gather(*(guard.protected.wait() for guard in self._saving.values() if not guard.is_set()))

    async def quiesce(self) -> None:
        """End this session's side work, forgetting answers and invalidating queued writes.

        Store workers check the invalidation under the existing session write lock. A worker
        already holding it finishes before deletion; a queued one cannot recreate a deleted session.
        On a session change, stop running questions and let commits finish in the background.
        A commit already holding the lock can then report that it created an archive. Closing
        the engine cancels commit tasks as well.
        """
        for guard in self._saving.values():
            if not guard.protected.is_set():
                guard.set()
        self._writes_cancelled.set()
        self._writes_cancelled = threading.Event()
        self._memory_session, self._memory_entries = "", ()
        self._known_thread_session, self._known_thread_roots = "", set()
        await self._drop_pending(notify=False)
        # A session change lets in-flight commits finish in the background (they hold the
        # retired write-cancel event); only closing the engine cancels them with it.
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
        if self._saving:
            await asyncio.gather(*(asyncio.shield(save) for save in tuple(self._saving)), return_exceptions=True)
        await self.quiesce()
