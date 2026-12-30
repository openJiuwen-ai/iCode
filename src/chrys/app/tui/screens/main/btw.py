# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Frontend ownership and stale-result fences for the disposable /btw card and its threads."""

from __future__ import annotations

import asyncio
from datetime import datetime
from typing import TYPE_CHECKING
from uuid import uuid4

from chrys.app.tui.widgets.chrome.prompt_draft import ChatDraft
from chrys.foundation.events.types import (
    InvocationContentDelta,
    InvocationContentFinished,
    InvocationSideQuestionEnded,
    InvocationSideQuestionFailed,
    InvocationSideQuestionStarted,
    SideQuestionCancelled,
    SideQuestionHistoryRequested,
    SideQuestionRequested,
    SideQuestionsReset,
)
from chrys.foundation.i18n import msg
from chrys.foundation.util.once_close import OnceClose
from chrys.service.session.side_questions import entry_thread_id

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from chrys.app.tui.widgets.btw import BtwPanel
    from chrys.foundation.events.bus import EventBus
    from chrys.foundation.models.side_questions import SideQuestionEntry

BTW_BUSY = msg(
    "tui.btw.busy",
    fallback="A side question is still running. Wait for it to finish, or ask a follow-up inside the card.",
)


class BtwController:
    """The card has one identity; closing it invalidates answers before cancellation is sent."""

    def __init__(
        self,
        *,
        bus: EventBus,
        panel: BtwPanel,
        focus_input: Callable[[], None],
        current_session_id: Callable[[], str],
    ) -> None:
        self._bus = bus
        self._current_session_id = current_session_id
        self.panel = panel
        self._focus_input = focus_input
        self._session_id = ""
        self._warned_previous_save = False
        self._text = ""
        self._entries: tuple[SideQuestionEntry, ...] = ()
        self._threads: list[list[SideQuestionEntry]] = []
        self._index = -1
        self._tasks: set[asyncio.Task[None]] = set()
        self._close = OnceClose(self._shutdown)
        self._pending_id = ""
        self._pending_thread = ""
        self._pending_text = ""
        self._pending_draft: ChatDraft | None = None
        self._unadmitted_thread_id = ""

    async def subscribe(self) -> None:
        await self._bus.subscribe(InvocationSideQuestionStarted, self.on_started)
        await self._bus.subscribe(InvocationContentDelta, self.on_delta)
        await self._bus.subscribe(InvocationContentFinished, self.on_finished)
        await self._bus.subscribe(InvocationSideQuestionFailed, self.on_failed)
        await self._bus.subscribe(InvocationSideQuestionEnded, self.on_ended)
        await self._bus.subscribe(SideQuestionsReset, self.on_reset)

    def _start(self, coroutine: Awaitable[None]) -> None:
        task = asyncio.ensure_future(coroutine)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    @property
    def busy(self) -> bool:
        """A round running or queued holds the card: no new thread from the main bar meanwhile."""
        return self.panel.running or bool(self._pending_id)

    def ask(self, session_id: str, question: str) -> None:
        self._session_id = session_id
        self._text = ""
        unadmitted = self._unadmitted_thread_id
        self._unadmitted_thread_id = ""
        request_id = uuid4().hex
        self.panel.begin(request_id, question)
        if unadmitted:
            self.panel.discard_thread_draft(unadmitted)
        # A new question opens a thread the composer can continue: the card takes the keyboard.
        self.panel.focus_composer()
        self._start(
            self._request(SideQuestionRequested(session_id=session_id, request_id=request_id, question=question))
        )

    def submit_follow_up(self, thread_id: str, text: str, *, draft: ChatDraft | None = None) -> None:
        """Submit the composer's draft as a follow-up on the thread the card shows."""
        source_draft = draft if draft is not None else ChatDraft(text)
        sent = source_draft.sent_text() if draft is not None else text
        if not sent.strip() or not thread_id:
            self.panel.finish_follow_up_submit()
            return
        if self._pending_id:
            self.panel.finish_follow_up_submit()
            self.panel.notify_follow_up_pending()
            return
        request_id = uuid4().hex
        if thread_id == self._unadmitted_thread_id:
            # The initial question was refused before the engine registered its thread root:
            # retrying from the card starts a fresh thread instead of sending an unknown thread_id.
            unadmitted = self._unadmitted_thread_id
            self._unadmitted_thread_id = ""
            self.panel.begin(request_id, sent)
            self.panel.discard_thread_draft(unadmitted)
            self._start(
                self._request(
                    SideQuestionRequested(session_id=self._session_id, request_id=request_id, question=sent),
                    draft=source_draft,
                    from_composer=True,
                )
            )
            return
        if not self.panel.running:
            self.panel.begin(request_id, sent, thread_id=thread_id, append=self.panel.display)
        self._start(
            self._request(
                SideQuestionRequested(
                    session_id=self._session_id, request_id=request_id, question=sent, thread_id=thread_id
                ),
                draft=source_draft,
                from_composer=True,
            )
        )

    def open_history(self, session_id: str) -> None:
        if self.busy or (self.panel.display and self.panel.thread_id):
            return
        self._session_id = session_id
        unadmitted = self._unadmitted_thread_id
        self._unadmitted_thread_id = ""
        if unadmitted:
            self.panel.clear_composer_text()
            self.panel.discard_thread_draft(unadmitted)
        self._entries = ()
        self._threads = []
        self._index = -1
        request_id = uuid4().hex
        # A history lookup must not open an empty card while the read is in flight.
        self.panel.show_history_notice(request_id, loading=True, reveal=False)
        self._start(self._open_history(request_id))

    async def _read_entries(self, request_id: str) -> bool | None:
        event = SideQuestionHistoryRequested(session_id=self._session_id)
        await self._bus.publish(event)
        if self.panel.request_id != request_id or event.session_id != self._session_id:
            return None
        if not event.accepted:
            return None
        self._entries = event.entries
        self._rebuild_threads()
        return not event.failed

    def _rebuild_threads(self) -> None:
        """Group the flat entries into threads, ordered by each thread's first question."""
        groups: dict[str, list[SideQuestionEntry]] = {}
        for entry in self._entries:
            groups.setdefault(entry_thread_id(entry), []).append(entry)
        self._threads = sorted(
            groups.values(),
            key=lambda thread: datetime.fromisoformat(thread[0].created_at),
        )

    async def _open_history(self, request_id: str) -> None:
        loaded = await self._read_entries(request_id)
        if self.panel.request_id != request_id:
            return
        if loaded is None:
            self.panel.notify_history_unavailable()
            return
        if not loaded and not self._entries:
            self.panel.show_history_notice(request_id)
            return
        if not self._entries:
            self.panel.notify_empty_history()
            return
        if not loaded:
            self.panel.notify_history_read_failed()
        self._index = len(self._threads) - 1
        await self._show_current(request_id)

    async def _show_current(self, request_id: str) -> None:
        thread = self._threads[self._index]
        await self.panel.show_thread(request_id, thread, entry_thread_id(thread[0]))
        if self.panel.request_id == request_id:
            self.panel.set_history_position(self._index, len(self._threads), thread[0].created_at)
            # The shown thread is continuable: its composer takes the keyboard.
            self.panel.focus_composer()

    async def navigate(self, delta: int) -> None:
        index = self._index + delta
        if self.busy or not self.panel.request_id or not 0 <= index < len(self._threads):
            return
        self._unadmitted_thread_id = ""
        self._index = index
        await self._show_current(uuid4().hex)

    async def _request(
        self, event: SideQuestionRequested, *, draft: ChatDraft | None = None, from_composer: bool = False
    ) -> None:
        draft_to_restore = draft if draft is not None else ChatDraft(event.question)
        composer_submit = from_composer or bool(event.thread_id)
        try:
            await self._bus.publish(event)
            if event.thread_id:
                # A follow-up belongs to the thread the card shows; the running round's id is not its own.
                if self.panel.thread_id != event.thread_id:
                    await self._bus.publish(
                        SideQuestionCancelled(session_id=event.session_id, request_id=event.request_id)
                    )
                    return
            elif self.panel.request_id != event.request_id:
                # Closing before admission returned still cancels the admitted request.
                await self._bus.publish(SideQuestionCancelled(session_id=event.session_id, request_id=event.request_id))
                return
            if not event.accepted:
                if event.thread_id:
                    if self._pending_id:
                        # A second submit raced the queued receipt: keep the queued slot's indicator
                        # and read-only queued text untouched; only surface the pending notice.
                        self.panel.notify_follow_up_pending()
                    else:
                        # The follow-up never left: its draft returns to the composer it came from.
                        # The round it would have continued shows why it was refused; while one runs,
                        # the card keeps showing it, so the refusal lands as its own notice.
                        self.panel.return_pending_to_draft(draft_to_restore)
                        self.panel.unavailable(event.request_id)
                else:
                    # The initial question was refused before the engine registered its thread root:
                    # return its draft to the composer and mark the root unadmitted so retrying works.
                    self._unadmitted_thread_id = event.request_id
                    self.panel.return_pending_to_draft(draft_to_restore)
                    self.panel.unavailable(event.request_id)
                return
            if event.queued:
                # The single pending slot: keep the queued draft visible, muted and read-only.
                self._pending_id = event.request_id
                self._pending_thread = event.thread_id
                self._pending_text = event.question
                self._pending_draft = draft_to_restore
                self.panel.show_queued_text(draft_to_restore)
                return
            if composer_submit:
                self.panel.clear_composer_text()
                if event.thread_id and self.panel.request_id != event.request_id:
                    # The prior round finished between submit and admission so this follow-up
                    # started immediately instead of queueing: move the card onto it now.
                    self._text = ""
                    self.panel.begin(
                        event.request_id, event.question, thread_id=event.thread_id, append=self.panel.display
                    )
        finally:
            if composer_submit:
                self.panel.finish_follow_up_submit()

    def _take_pending(self) -> tuple[str, str, str, ChatDraft | None]:
        """Clear the local pending mirror and hide its indicator, returning the cleared tuple."""
        pending_id = self._pending_id
        pending_thread = self._pending_thread
        pending_text = self._pending_text
        pending_draft = self._pending_draft
        self._pending_id = ""
        self._pending_thread = ""
        self._pending_text = ""
        self._pending_draft = None
        self.panel.set_composer_queued(False)
        return pending_id, pending_thread, pending_text, pending_draft

    def _promote_pending(self, invocation_id: str) -> bool:
        """Move the card's identity onto the dequeued pending round when still showing its thread."""
        _pending_id, pending_thread, pending_text, _pending_draft = self._take_pending()
        if not self.panel.display or not pending_thread or pending_thread != self.panel.thread_id:
            return False
        self._text = ""
        self.panel.clear_composer_text()
        self.panel.begin(invocation_id, pending_text, thread_id=pending_thread, append=True)
        return True

    async def _cancel_requests(self, *request_ids: str) -> None:
        """Publish cancellations in order, skipping empty or duplicate ids."""
        seen: set[str] = set()
        for request_id in request_ids:
            if not request_id or request_id in seen:
                continue
            seen.add(request_id)
            await self._bus.publish(SideQuestionCancelled(session_id=self._session_id, request_id=request_id))

    def cancel_pending(self) -> bool:
        """Esc or the indicator cancelled the queued round; its draft returns to the composer."""
        if not self._pending_id:
            return False
        request_id, _thread_id, text, draft = self._take_pending()
        self.panel.return_pending_to_draft(draft if draft is not None else text)
        self._start(self._cancel_requests(request_id))
        return True

    def interrupt_running(self) -> bool:
        """Stop the round the card shows; a queued follow-up returns to the composer (design §4.4)."""
        if not self.panel.running:
            return False
        request_id = self.panel.request_id
        pending_id = ""
        if self._pending_id:
            pending_id, _thread_id, pending_text, pending_draft = self._take_pending()
            self.panel.return_pending_to_draft(pending_draft if pending_draft is not None else pending_text)
        # Cancel the pending slot before the running round so its finally never dequeues it.
        self._start(self._cancel_requests(pending_id, request_id))
        self.panel.interrupted(request_id)
        return True

    def handle_escape(self, *, composer_focused: bool) -> bool:
        """The Esc ladder over an open card (design §4.6); True when this key was consumed.

        Focused composer: clear the draft, then cancel the queue — both reversible steps that
        only exist there. From anywhere: interrupt the running round, then close the card.
        """
        if not self.panel.display:
            return False
        if composer_focused:
            if self._pending_id:
                return self.cancel_pending()
            if self.panel.composer_has_draft():
                self.panel.clear_composer_draft()
                return True
        if self.panel.running:
            return self.interrupt_running()
        if self.panel.request_id or self._pending_id:
            return self.close_question()
        return False

    def close_question(self, *, focus: bool = True) -> bool:
        request_id = self.panel.request_id
        pending_id = self._pending_id
        if not request_id and not pending_id:
            return False
        if pending_id:
            pending_id, pending_thread, pending_text, pending_draft = self._take_pending()
            # Closing returns a cancelled queued follow-up to that thread's draft before
            # panel.close_question() snapshots it for reopening (design §4.4/§4.8).
            if self.panel.display and pending_thread == self.panel.thread_id and pending_text:
                self.panel.return_pending_to_draft(pending_draft if pending_draft is not None else pending_text)
        if focus:
            self._focus_input()
        unadmitted = self._unadmitted_thread_id
        self._unadmitted_thread_id = ""
        self.panel.close_question()
        if unadmitted:
            self.panel.discard_thread_draft(unadmitted)
        self._text = ""
        self._entries = ()
        self._threads = []
        self._index = -1
        # Cancel pending before the running round so cancelling active cannot dequeue it.
        self._start(self._cancel_requests(pending_id, request_id))
        return True

    def _matches(
        self,
        event: InvocationSideQuestionStarted
        | InvocationContentDelta
        | InvocationContentFinished
        | InvocationSideQuestionFailed
        | InvocationSideQuestionEnded,
    ) -> bool:
        return (
            event.origin.kind == "side_question"
            and event.origin.session_id == self._session_id
            and event.origin.invocation_id == self.panel.request_id
        )

    def _matches_pending(
        self,
        event: InvocationSideQuestionStarted
        | InvocationContentDelta
        | InvocationContentFinished
        | InvocationSideQuestionFailed
        | InvocationSideQuestionEnded,
    ) -> bool:
        return (
            event.origin.kind == "side_question"
            and event.origin.session_id == self._session_id
            and bool(self._pending_id)
            and self._pending_id == event.origin.invocation_id
        )

    async def on_started(self, event: InvocationSideQuestionStarted) -> None:
        if self._matches_pending(event):
            self._promote_pending(event.origin.invocation_id)

    async def on_delta(self, event: InvocationContentDelta) -> None:
        if event.origin.kind != "side_question" or event.origin.session_id != self._session_id:
            return
        if self._matches(event):
            if event.channel == "answer":
                self._text += event.text
            return
        if event.channel != "answer":
            return
        # Fallback if a queued round's first delta arrives without an earlier started event.
        if self._matches_pending(event) and self._promote_pending(event.origin.invocation_id):
            self._text += event.text

    async def on_finished(self, event: InvocationContentFinished) -> None:
        if event.channel != "answer":
            return
        if self._matches(event):
            if event.status == "completed":
                request_id = event.origin.invocation_id
                answer = self._text
                self._text = ""
                await self.panel.finish(request_id, answer)
                if await self._read_entries(request_id) is not None and self._threads:
                    # The pager follows the thread the card shows. A follow-up adds a round to it
                    # without moving it; a new question's thread joins wherever its first question
                    # sorts it — the newest is last. A save still in flight hides the thread from
                    # this read: keep the page the pager has, the next read catches up.
                    shown = self.panel.thread_id
                    position = next(
                        (where for where, thread in enumerate(self._threads) if entry_thread_id(thread[0]) == shown),
                        None,
                    )
                    if position is not None:
                        self._index = position
                        thread = self._threads[position]
                        self.panel.set_history_position(position, len(self._threads), thread[0].created_at)
            else:
                self.panel.fail(event.origin.invocation_id)
        elif (
            self._matches_pending(event)
            and event.status != "completed"
            and self._promote_pending(event.origin.invocation_id)
        ):
            self.panel.fail(event.origin.invocation_id)

    async def on_ended(self, event: InvocationSideQuestionEnded) -> None:
        if self._matches(event):
            # A round the engine cancelled or the user interrupted: the card stays open on
            # its question (an interrupted state); a session-level Reset closes it after.
            self.panel.interrupted(event.origin.invocation_id)
        elif self._matches_pending(event):
            # Dropped before it began running (for instance, a dequeue gate refused it):
            # clear the queue state and give the unrun draft back to the composer.
            _pending_id, pending_thread, pending_text, pending_draft = self._take_pending()
            if self.panel.display and pending_thread == self.panel.thread_id and pending_text:
                self.panel.return_pending_to_draft(pending_draft if pending_draft is not None else pending_text)

    async def on_failed(self, event: InvocationSideQuestionFailed) -> None:
        if event.kind == "save":
            if event.origin.kind != "side_question":
                return
            if event.origin.session_id == self._current_session_id():
                self.panel.warn_unsaved()
            elif not self._warned_previous_save:
                self._warned_previous_save = True
                self.panel.warn_unsaved(previous=True)
        elif self._matches(event) or (
            self._matches_pending(event) and self._promote_pending(event.origin.invocation_id)
        ):
            self.panel.fail(
                event.origin.invocation_id, blocked_reason=event.reason if event.kind == "blocked" else None
            )

    async def on_reset(self, event: SideQuestionsReset) -> None:
        self._warned_previous_save = False
        if event.session_id == self._session_id:
            self._take_pending()
            self._unadmitted_thread_id = ""
            self._text = ""
            self.panel.clear_drafts()
            self.close_question(focus=False)

    async def shutdown(self) -> None:
        self.close_question(focus=False)
        await self._close()

    async def _shutdown(self) -> None:
        await self._bus.unsubscribe(InvocationSideQuestionStarted, self.on_started)
        await self._bus.unsubscribe(InvocationContentDelta, self.on_delta)
        await self._bus.unsubscribe(InvocationContentFinished, self.on_finished)
        await self._bus.unsubscribe(InvocationSideQuestionFailed, self.on_failed)
        await self._bus.unsubscribe(InvocationSideQuestionEnded, self.on_ended)
        await self._bus.unsubscribe(SideQuestionsReset, self.on_reset)
        tasks = tuple(self._tasks)
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
            self._tasks.difference_update(tasks)
