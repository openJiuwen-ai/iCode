# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The follow-up composer: submission, the queue receipt, the Esc ladder and per-thread drafts."""

from __future__ import annotations

import asyncio
from typing import Any

import pytest
from rich.text import Text
from textual.widgets import Static

from chrys.app.tui.widgets.btw import BtwFollowUpInput, BtwPanel
from chrys.foundation.events.types import (
    InvocationContentDelta,
    InvocationContentFinished,
    InvocationSideQuestionEnded,
    SideQuestionCancelled,
    SideQuestionHistoryRequested,
    SideQuestionRequested,
)
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.foundation.models.side_questions import SideQuestionEntry
from tests.support.pilot_barrier import screen_is_settled
from tests.support.tui_app_harness import make_chrys_app
from tests.support.waiting import wait_for


class _AdmittingBus:
    """The engine-side receipts a test steers: every request is admitted, queued on demand;
    the saved entries a read returns are whatever the test last staged."""

    def __init__(self, *, queue_follow_ups: bool = False, entries: tuple[Any, ...] = ()) -> None:
        self.published: list[Any] = []
        self.queue_follow_ups = queue_follow_ups
        self.entries = entries

    async def publish(self, event: Any) -> None:
        self.published.append(event)
        if isinstance(event, SideQuestionRequested):
            event.accepted = True
            event.queued = self.queue_follow_ups and bool(event.thread_id)
        elif isinstance(event, SideQuestionHistoryRequested):
            event.accepted = True
            event.failed = False
            event.entries = self.entries

    async def subscribe(self, *_args: Any, **_kwargs: Any) -> None:
        return None

    async def unsubscribe(self, *_args: Any, **_kwargs: Any) -> None:
        return None


def _composer(panel: BtwPanel) -> BtwFollowUpInput:
    return panel.query_one(BtwFollowUpInput)


def _queued_note(panel: BtwPanel) -> Static:
    return panel.query_one("#btw-queued", Static)


def _shown_questions(panel: BtwPanel) -> list[str]:
    return [message.text for message in panel.query("BtwQuestion") if not message._pruning]


def _shown_answers(panel: BtwPanel) -> list[str]:
    return [message.text for message in panel.query("BtwAnswer") if not message._pruning and message.display]


def _swap_bus(controller: Any, bus: _AdmittingBus) -> None:
    """Tests drive the receipts directly; the real engine stays out of these runs."""
    controller._bus = bus


async def _settle(app: Any, pilot: Any) -> None:
    await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)


async def test_follow_up_submission_reaches_the_engine_and_appends_its_round(tmp_path: Any) -> None:
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        bus = _AdmittingBus()
        _swap_bus(controller, bus)

        first = SideQuestionEntry("2026-11-10T10:00:00+00:00", "First?", "First answer.", "t-1")
        await panel.show_thread("open", (first,), "t-1")
        await _settle(app, pilot)

        _composer(panel).load_text("And the second part?")
        controller.submit_follow_up("t-1", "And the second part?")
        await wait_for(lambda: any(isinstance(event, SideQuestionRequested) for event in bus.published), pilot=pilot)

        (request,) = [event for event in bus.published if isinstance(event, SideQuestionRequested)]
        assert request.thread_id == "t-1"
        assert request.question == "And the second part?"
        assert request.accepted is True
        assert _composer(panel).text == ""
        assert _shown_questions(panel) == ["First?", "And the second part?"]

        origin = InvocationOrigin(
            kind="side_question", session_id=controller._session_id, invocation_id=request.request_id, parent=None
        )
        await controller.on_delta(
            InvocationContentDelta(
                origin=origin, agent_name="", segment_id="s1", channel="answer", text="Second answer."
            )
        )
        await controller.on_finished(
            InvocationContentFinished(
                origin=origin, agent_name="", segment_id="s1", channel="answer", status="completed"
            )
        )
        await _settle(app, pilot)
        assert _shown_answers(panel) == ["First answer.", "Second answer."]
        assert not panel.running


async def test_a_queued_follow_up_waits_and_returns_to_the_composer_on_esc(tmp_path: Any) -> None:
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        bus = _AdmittingBus(queue_follow_ups=True)
        _swap_bus(controller, bus)

        # A running round holds the card; the composer's submit queues behind it.
        panel.begin("run-1", "Running?", thread_id="t-1")
        await _settle(app, pilot)
        _composer(panel).load_text("Follow up?")
        controller.submit_follow_up("t-1", "Follow up?")
        await wait_for(lambda: any(isinstance(e, SideQuestionRequested) for e in bus.published), pilot=pilot)
        (request,) = [event for event in bus.published if isinstance(event, SideQuestionRequested)]
        assert request.queued is True
        await wait_for(lambda: controller._pending_id == request.request_id, pilot=pilot)
        assert _queued_note(panel).display
        assert _composer(panel).text == ""

        # Esc on the focused composer cancels the queue and gives the text back.
        _composer(panel).focus()
        assert controller.handle_escape(composer_focused=True) is True
        await _settle(app, pilot)
        assert controller._pending_id == ""
        assert not _queued_note(panel).display
        assert _composer(panel).text == "Follow up?"
        cancels = [event for event in bus.published if isinstance(event, SideQuestionCancelled)]
        assert any(event.request_id == request.request_id for event in cancels)


async def test_the_esc_ladder_interrupts_before_it_closes(tmp_path: Any) -> None:
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        panel.begin("run-1", "Running?", thread_id="t-1")
        await _settle(app, pilot)

        # A draft in the focused composer goes first.
        _composer(panel).load_text("a draft")
        _composer(panel).focus()
        assert controller.handle_escape(composer_focused=True) is True
        assert _composer(panel).text == ""

        # Then the running round interrupts: the card stays open with its question.
        assert controller.handle_escape(composer_focused=True) is True
        await _settle(app, pilot)
        assert not panel.running
        assert panel.display
        assert _shown_questions(panel) == ["Running?"]
        assert panel.query_one("#btw-error", Static).display

        # The next Esc closes the card.
        assert controller.handle_escape(composer_focused=False) is True
        assert not panel.display


async def test_the_round_that_starts_unannounced_takes_over_the_card(tmp_path: Any) -> None:
    """A queued round's first delta switches the card's identity to that round."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        controller._pending_id = "q2"
        controller._pending_thread = "t-1"
        controller._pending_text = "Queued question?"
        panel.begin("q1", "First?", thread_id="t-1")
        await _settle(app, pilot)

        origin = InvocationOrigin(
            kind="side_question", session_id=controller._session_id, invocation_id="q2", parent=None
        )
        await controller.on_delta(
            InvocationContentDelta(origin=origin, agent_name="", segment_id="s1", channel="answer", text="part")
        )
        await wait_for(
            lambda: (
                [message.text for message in panel.query("BtwQuestion") if not message._pruning]
                == ["First?", "Queued question?"]
            ),
            pilot=pilot,
            description="the queued round's question appends to the thread",
        )

        assert panel.request_id == "q2"
        assert controller._pending_id == ""
        assert not _queued_note(panel).display


async def test_drafts_stay_with_their_own_thread(tmp_path: Any) -> None:
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        first = SideQuestionEntry("2026-11-10T10:00:00+00:00", "First?", "First answer.", "t-1")
        second = SideQuestionEntry("2026-11-10T11:00:00+00:00", "Other?", "Other answer.", "t-2")
        await panel.show_thread("one", (first,), "t-1")
        await _settle(app, pilot)
        _composer(panel).load_text("draft for the first thread")

        await panel.show_thread("two", (second,), "t-2")
        await _settle(app, pilot)
        assert _composer(panel).text == ""

        await panel.show_thread("one", (first,), "t-1")
        await _settle(app, pilot)
        assert _composer(panel).text == "draft for the first thread"

        panel.clear_drafts()
        assert panel._drafts == {}


async def test_ended_round_shows_interrupted_and_reset_clears_the_card(tmp_path: Any) -> None:
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        panel.begin("run-1", "Running?", thread_id="t-1")
        await _settle(app, pilot)

        origin = InvocationOrigin(
            kind="side_question", session_id=controller._session_id, invocation_id="run-1", parent=None
        )
        await controller.on_ended(InvocationSideQuestionEnded(origin=origin))
        await _settle(app, pilot)
        assert panel.display
        assert not panel.running
        assert _shown_questions(panel) == ["Running?"]

        await asyncio.sleep(0)  # let any queued DOM work run
        assert panel.display
        panel.clear_drafts()
        controller._pending_id = "x"  # a reset clears the mirror too
        await controller.on_reset(type("Reset", (), {"session_id": controller._session_id})())
        await _settle(app, pilot)
        assert not panel.display
        assert controller._pending_id == ""


async def test_interrupting_the_running_round_returns_the_queued_follow_up_to_the_composer(
    tmp_path: Any,
) -> None:
    """Design §4.4: an interrupt hands the queued follow-up back to the composer, unrun."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        bus = _AdmittingBus(queue_follow_ups=True)
        _swap_bus(controller, bus)
        panel.begin("run-1", "Running?", thread_id="t-1")
        await _settle(app, pilot)
        _composer(panel).load_text("Follow up?")
        controller.submit_follow_up("t-1", "Follow up?")
        await wait_for(lambda: controller._pending_id != "", pilot=pilot)

        assert controller.interrupt_running() is True
        await _settle(app, pilot)
        assert controller._pending_id == ""
        assert not _queued_note(panel).display
        assert _composer(panel).text == "Follow up?"
        # Both cancels reached the engine: the running round first, then the queued one.
        cancels = [event.request_id for event in bus.published if isinstance(event, SideQuestionCancelled)]
        assert "run-1" in cancels
        assert len(cancels) == 2
        assert not panel.running
        assert panel.display
        assert _shown_questions(panel) == ["Running?"]


async def test_a_follow_up_round_starting_keeps_the_draft_typed_after_it_queued(tmp_path: Any) -> None:
    """The composer holds the thread's live draft: a round starting never loads an older one over it."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        bus = _AdmittingBus()
        _swap_bus(controller, bus)
        controller._pending_id = "q2"
        controller._pending_thread = "t-1"
        controller._pending_text = "Queued question?"
        panel.begin("q1", "First?", thread_id="t-1")
        await _settle(app, pilot)

        # The user types a new draft while the queued round waits.
        _composer(panel).load_text("typed while waiting")

        origin = InvocationOrigin(
            kind="side_question", session_id=controller._session_id, invocation_id="q2", parent=None
        )
        await controller.on_delta(
            InvocationContentDelta(origin=origin, agent_name="", segment_id="s1", channel="answer", text="part")
        )
        await _settle(app, pilot)

        assert panel.request_id == "q2"
        assert _composer(panel).text == "typed while waiting"


async def test_newline_shortcuts_insert_line_breaks_and_enter_submits(tmp_path: Any) -> None:
    """The composer's keys match the main bar's contract (P4): shortcuts newline, bare Enter submits."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        first = SideQuestionEntry("2026-11-10T10:00:00+00:00", "First?", "First answer.", "t-1")
        await panel.show_thread("open", (first,), "t-1")
        await _settle(app, pilot)
        composer = _composer(panel)
        composer.focus()
        await pilot.press("a")
        await pilot.press("ctrl+j")
        await pilot.press("b")
        await _settle(app, pilot)
        assert composer.text == "a\nb"

        controller = app.screen._btw
        submitted: list[str] = []
        # The harness app carries no model of its own; the submit path checks one.
        app.screen._model_unconfigured = lambda: False
        original = controller.submit_follow_up
        controller.submit_follow_up = lambda thread_id, text: submitted.append(text)
        try:
            await pilot.press("enter")
            await wait_for(lambda: bool(submitted), pilot=pilot)
        finally:
            controller.submit_follow_up = original
        assert submitted == ["a\nb"]


async def test_a_refused_follow_up_returns_its_text_and_says_unavailable(tmp_path: Any) -> None:
    """An admission refusal keeps the card open, hands the text back, and says it never ran."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw

        class _RefusingBus(_AdmittingBus):
            async def publish(self, event: Any) -> None:
                self.published.append(event)
                if isinstance(event, SideQuestionRequested):
                    event.accepted = False

        bus = _RefusingBus()
        _swap_bus(controller, bus)
        first = SideQuestionEntry("2026-11-10T10:00:00+00:00", "First?", "First answer.", "t-1")
        await panel.show_thread("open", (first,), "t-1")
        await _settle(app, pilot)
        _composer(panel).load_text("Refused?")
        controller.submit_follow_up("t-1", "Refused?")
        await _settle(app, pilot)

        assert _composer(panel).text == "Refused?"
        error = panel.query_one("#btw-error", Static)
        assert error.display
        assert "unavailable" in str(error.content)
        assert not panel.running


async def test_the_composer_matches_the_main_input_bars_shell(tmp_path: Any) -> None:
    """One bordered box holds the input and its button, the button carries the accent fill,
    and focusing the composer never changes its height."""
    from textual.containers import Horizontal

    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        first = SideQuestionEntry("2026-11-10T10:00:00+00:00", "First?", "First answer.", "t-1")
        await panel.show_thread("open", (first,), "t-1")
        await _settle(app, pilot)

        box = panel.query_one("#btw-input-box", Horizontal)
        composer = _composer(panel)
        button = panel.query_one("#btw-follow-up-send", object)
        # One border around both the text area and the button.
        assert box.styles.border
        assert box.region.contains_region(composer.region)
        assert box.region.contains_region(button.region)
        # The action button carries the accent fill, not the card's glyph-button transparency.
        assert button.styles.background is not None
        assert button.styles.background != "transparent"

        # The box wears the app's inner-box border, distinct from the card's accent frame.
        assert box.styles.border[1][1] != panel.styles.border[1][1]
        # Both state labels paint whole, over one shared width: the wider of the two,
        # plus the main bar's four-cell render slack — never a tight fit that clips.
        assert str(button.label) in app.screen._compositor.render_strips()[button.region.y].text
        idle_width = button.region.width
        assert idle_width == max(Text("Ask").cell_len, Text("Stop").cell_len) + 4
        panel.set_composer_sending(True)
        await _settle(app, pilot)
        assert str(button.label) in app.screen._compositor.render_strips()[button.region.y].text
        assert button.region.width == idle_width  # the swap paints; it never re-sizes
        panel.set_composer_sending(False)
        await _settle(app, pilot)
        # The button keeps a one-cell gap from the text area and from the box's right border.
        assert button.region.x == composer.region.right + 1
        assert button.region.right == box.content_region.right - 1

        height = box.region.height
        composer.focus()
        await _settle(app, pilot)
        # Focusing must not grow the box: the composer's focus border stays suppressed.
        assert box.region.height == height
        assert not composer.styles.border

        # Four lines is the composer's cap: more text scrolls instead of growing the box.
        composer.load_text("\n".join(f"line {index}" for index in range(10)))
        await _settle(app, pilot)
        assert box.region.height == 6  # the round border plus four text rows
        assert composer.show_vertical_scrollbar is True


async def test_composer_state_swaps_stay_paint_only_on_a_populated_screen(
    tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A run starting or ending must not re-lay or re-style MainScreen under a mounted
    transcript: the button swaps its label inside one shared width and paints."""
    from chrys.app.tui.widgets.chat.messages import AgentMessage, UserMessage
    from chrys.app.tui.widgets.chat.panel import ChatPanel

    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(120, 36)) as pilot:
        screen = app.screen
        panel = screen.query_one(BtwPanel)
        chat = screen.query_one(ChatPanel)
        transcript: list[Any] = []
        for index in range(24):
            transcript.extend(
                (
                    UserMessage(f"Question {index}\nsecond line"),
                    AgentMessage(f"## Answer {index}\n\nA paragraph with `code` and **emphasis**."),
                )
            )
        await chat.mount(*transcript)
        first = SideQuestionEntry("2026-11-10T10:00:00+00:00", "First?", "First answer.", "t-1")
        await panel.show_thread("open", (first,), "t-1")
        await wait_for(lambda: screen_is_settled(screen.app, screen) and len(chat.walk_children()) >= 96, pilot=pilot)

        layout_refreshes: list[None] = []
        style_updates: list[bool] = []
        monkeypatch.setattr(screen, "_refresh_layout", lambda *args, **kwargs: layout_refreshes.append(None))
        monkeypatch.setattr(screen, "update_node_styles", lambda animate=True: style_updates.append(animate))

        panel.set_composer_sending(True)
        await _settle(app, pilot)
        panel.set_composer_sending(False)
        await _settle(app, pilot)
        assert layout_refreshes == []
        assert style_updates == []

        # The queue note really changes the card's geometry: one relayout is its own work.
        panel.set_composer_queued(True)
        await _settle(app, pilot)
        assert len(layout_refreshes) == 1
        assert style_updates == []


async def test_the_card_takes_the_keyboard_when_it_opens_and_esc_walks_the_ladder(tmp_path: Any) -> None:
    """A new question hands the keyboard to the composer, and Esc peels draft, interrupt, close."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        _swap_bus(controller, _AdmittingBus())

        controller.ask("s1", "Why?")
        await wait_for(
            lambda: app.focused is _composer(panel) and panel.display,
            pilot=pilot,
            description="the card takes the keyboard when it opens",
        )

        _composer(panel).load_text("a draft")
        await pilot.press("escape")
        assert _composer(panel).text == ""
        assert panel.display

        await pilot.press("escape")
        await wait_for(lambda: not panel.running, pilot=pilot, description="the second Esc interrupts the round")
        assert panel.display
        assert panel.query_one("#btw-error", Static).display

        await pilot.press("escape")
        await wait_for(lambda: not panel.display, pilot=pilot, description="the third Esc closes the card")


def _finished(session_id: str, request_id: str) -> InvocationContentFinished:
    return InvocationContentFinished(
        origin=InvocationOrigin(kind="side_question", session_id=session_id, invocation_id=request_id, parent=None),
        agent_name="",
        segment_id="s1",
        channel="answer",
        status="completed",
    )


def _entries(*threads: str) -> tuple[SideQuestionEntry, ...]:
    """One completed first question per thread, ordered by their distinct creation times."""
    return tuple(
        SideQuestionEntry(f"2026-11-{10 + index:02d}T10:00:00+00:00", f"Q{index}?", f"A{index}.", thread)
        for index, thread in enumerate(threads, 1)
    )


async def test_a_completed_round_keeps_the_pager_on_the_thread_it_shows(tmp_path: Any) -> None:
    """A follow-up adds a round to its thread without moving it: the pager keeps its page."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        controller._session_id = "s1"
        _swap_bus(controller, _AdmittingBus(entries=_entries("t-1", "t-2", "t-3")))

        panel.begin("run", "More on two?", thread_id="t-2", append=True)
        controller._text = "The follow-up answer."
        await controller.on_finished(_finished("s1", "run"))
        await _settle(app, pilot)

        assert str(panel.query_one("#btw-position", Static).content) == "2/3"


async def test_a_new_thread_lands_on_its_own_page_and_a_late_save_keeps_the_pager(tmp_path: Any) -> None:
    """A first question's thread sorts last; a read that misses the shown thread keeps the pager."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        controller._session_id = "s1"
        bus = _AdmittingBus(entries=_entries("t-1", "t-2", "t-3"))
        _swap_bus(controller, bus)

        panel.begin("new", "A new thread?", thread_id="t-3")
        controller._text = "The new answer."
        await controller.on_finished(_finished("s1", "new"))
        await _settle(app, pilot)
        assert str(panel.query_one("#btw-position", Static).content) == "3/3"

        # A read that cannot see the shown thread (its save still in flight) keeps the pager's page.
        bus.entries = _entries("t-1", "t-2")
        panel.begin("again", "More?", thread_id="t-3", append=True)
        controller._text = "Another answer."
        await controller.on_finished(_finished("s1", "again"))
        await _settle(app, pilot)
        assert str(panel.query_one("#btw-position", Static).content) == "3/3"
