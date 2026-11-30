# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Frontend ownership and stale-result fences for the disposable /btw card and its threads."""

from __future__ import annotations

import asyncio
from datetime import datetime
from typing import TYPE_CHECKING
from uuid import uuid4

from chrys.foundation.events.types import (
    InvocationContentDelta,
    InvocationContentFinished,
    InvocationSideQuestionEnded,
    InvocationSideQuestionFailed,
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

BTW_BUSY = msg("tui.btw.busy", fallback="A side question is running. Close it before asking another.")


class BtwController:
    """The card has one identity; closing it invalidates answers before cancellation is sent."""

    def __init__(self, *, bus: EventBus, panel: BtwPanel, focus_input: Callable[[], None]) -> None:
        self._bus = bus
        self.panel = panel
        self._focus_input = focus_input
        self._session_id = ""
        self._text = ""
        self._entries: tuple[SideQuestionEntry, ...] = ()
        self._threads: list[list[SideQuestionEntry]] = []
        self._index = -1
        self._tasks: set[asyncio.Task[None]] = set()
        self._close = OnceClose(self._shutdown)
        self._pending_id = ""
        self._pending_thread = ""
        self._pending_text = ""

    async def subscribe(self) -> None:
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
        request_id = uuid4().hex
        self.panel.begin(request_id, question)
        # A new question opens a thread the composer can continue: the card takes the keyboard.
        self.panel.focus_composer()
        self._start(
            self._request(SideQuestionRequested(session_id=session_id, request_id=request_id, question=question))
        )

    def submit_follow_up(self, thread_id: str, text: str) -> None:
        """Submit the composer's text as a follow-up on the thread the card shows."""
        if not text.strip() or not thread_id:
            return
        if self._pending_id:
            self.panel.notify_follow_up_pending()
            return
        request_id = uuid4().hex
        if not self.panel.running:
            self.panel.begin(request_id, text, thread_id=thread_id, append=self.panel.display)
        self._start(
            self._request(
                SideQuestionRequested(
                    session_id=self._session_id, request_id=request_id, question=text, thread_id=thread_id
                )
            )
        )

    def open_history(self, session_id: str) -> None:
        if self.panel.running:
            return
        self._session_id = session_id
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
        if self.panel.running or not self.panel.request_id or not 0 <= index < len(self._threads):
            return
        self._index = index
        await self._show_current(uuid4().hex)

    async def _request(self, event: SideQuestionRequested) -> None:
        await self._bus.publish(event)
        if event.thread_id:
            # A follow-up belongs to the thread the card shows; the running round's id is not its own.
            if self.panel.thread_id != event.thread_id:
                await self._bus.publish(SideQuestionCancelled(session_id=event.session_id, request_id=event.request_id))
                return
        elif self.panel.request_id != event.request_id:
            # Closing before admission returned still cancels the admitted request.
            await self._bus.publish(SideQuestionCancelled(session_id=event.session_id, request_id=event.request_id))
            return
        if not event.accepted:
            if event.thread_id:
                # The follow-up never left: its text returns to the composer it came from.
                self.panel.return_pending_to_draft(event.question)
                if self._pending_id:
                    # A second submit raced the queued receipt: say the slot is taken.
                    self.panel.notify_follow_up_pending()
                else:
                    # The round it would have continued shows why it was refused; while one runs,
                    # the card keeps showing it, so the refusal lands as its own notice.
                    self.panel.unavailable(event.request_id)
            else:
                self.panel.fail(event.request_id)
            return
        if event.queued:
            # The single pending slot: the queued round keeps its text; the composer clears.
            self._pending_id = event.request_id
            self._pending_thread = event.thread_id
            self._pending_text = event.question
            self.panel.set_composer_queued(True)
            self.panel.clear_composer_text()
            return
        if event.thread_id:
            self.panel.clear_composer_text()

    def cancel_pending(self) -> bool:
        """Esc or the indicator cancelled the queued round; its text returns to the composer."""
        if not self._pending_id:
            return False
        request_id = self._pending_id
        text = self._pending_text
        self._pending_id = ""
        self._pending_thread = ""
        self._pending_text = ""
        self.panel.return_pending_to_draft(text)
        self._start(self._bus.publish(SideQuestionCancelled(session_id=self._session_id, request_id=request_id)))
        return True

    def interrupt_running(self) -> bool:
        """Stop the round the card shows; a queued follow-up returns to the composer (design §4.4)."""
        if not self.panel.running:
            return False
        request_id = self.panel.request_id
        self._start(self._bus.publish(SideQuestionCancelled(session_id=self._session_id, request_id=request_id)))
        if self._pending_id:
            self.cancel_pending()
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
            if self.panel.composer_has_draft():
                self.panel.clear_composer_draft()
                return True
            if self._pending_id:
                return self.cancel_pending()
        if self.panel.running:
            return self.interrupt_running()
        if self.panel.request_id:
            return self.close_question()
        return False

    def close_question(self, *, focus: bool = True) -> bool:
        request_id = self.panel.request_id
        if not request_id:
            return False
        if focus:
            self._focus_input()
        self.panel.close_question()
        self._text = ""
        self._entries = ()
        self._threads = []
        self._index = -1
        self._start(self._bus.publish(SideQuestionCancelled(session_id=self._session_id, request_id=request_id)))
        return True

    def _matches(
        self,
        event: InvocationContentDelta
        | InvocationContentFinished
        | InvocationSideQuestionFailed
        | InvocationSideQuestionEnded,
    ) -> bool:
        return (
            event.origin.kind == "side_question"
            and event.origin.session_id == self._session_id
            and event.origin.invocation_id == self.panel.request_id
        )

    async def on_delta(self, event: InvocationContentDelta) -> None:
        if event.origin.kind != "side_question" or event.origin.session_id != self._session_id:
            return
        if self._matches(event):
            if event.channel == "answer":
                self._text += event.text
            return
        if event.channel != "answer":
            return
        # A queued round began running: the card's identity moves to its own round.
        if self._pending_id == event.origin.invocation_id and self._pending_thread == self.panel.thread_id:
            pending_text = self._pending_text
            self._pending_id = ""
            self._pending_thread = ""
            self._pending_text = ""
            self._text = ""
            self.panel.set_composer_queued(False)
            self.panel.begin(event.origin.invocation_id, pending_text, thread_id=self.panel.thread_id, append=True)
            self._text += event.text

    async def on_finished(self, event: InvocationContentFinished) -> None:
        if self._matches(event) and event.channel == "answer":
            if event.status == "completed":
                request_id = event.origin.invocation_id
                await self.panel.finish(request_id, self._text)
                self._text = ""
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

    async def on_ended(self, event: InvocationSideQuestionEnded) -> None:
        if self._matches(event):
            # A round the engine cancelled or the user interrupted: the card stays open on
            # its question (an interrupted state); a session-level Reset closes it after.
            self.panel.interrupted(event.origin.invocation_id)

    async def on_failed(self, event: InvocationSideQuestionFailed) -> None:
        if event.kind == "save":
            if event.origin.kind == "side_question" and event.origin.session_id == self._session_id:
                self.panel.warn_unsaved()
        elif self._matches(event):
            self.panel.fail(
                event.origin.invocation_id, blocked_reason=event.reason if event.kind == "blocked" else None
            )

    async def on_reset(self, event: SideQuestionsReset) -> None:
        if event.session_id == self._session_id:
            self._pending_id = ""
            self._pending_thread = ""
            self._pending_text = ""
            self._text = ""
            self.panel.clear_drafts()
            self.close_question(focus=False)

    async def shutdown(self) -> None:
        self.close_question(focus=False)
        await self._close()

    async def _shutdown(self) -> None:
        await self._bus.unsubscribe(InvocationContentDelta, self.on_delta)
        await self._bus.unsubscribe(InvocationContentFinished, self.on_finished)
        await self._bus.unsubscribe(InvocationSideQuestionFailed, self.on_failed)
        await self._bus.unsubscribe(InvocationSideQuestionEnded, self.on_ended)
        await self._bus.unsubscribe(SideQuestionsReset, self.on_reset)
        tasks = tuple(self._tasks)
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
            self._tasks.difference_update(tasks)
