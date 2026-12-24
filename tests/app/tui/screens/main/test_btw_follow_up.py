# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The follow-up composer: submission, the queue receipt, the Esc ladder and per-thread drafts."""

from __future__ import annotations

import asyncio
from typing import Any

import pytest
from rich.text import Text
from textual import events
from textual.widgets import Button, Static

from chrys.app.tui import i18n as tui_i18n
from chrys.app.tui.screens.dialogs.reference_preview import ReferencePreviewDialog
from chrys.app.tui.widgets.btw import BtwAnswer, BtwFollowUpInput, BtwInputRow, BtwPage, BtwPanel, BtwThinking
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
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.foundation.models.side_questions import SideQuestionEntry
from chrys.foundation.text.draft_references import DraftReference
from tests.support.pilot_barrier import screen_is_settled
from tests.support.tui_app_harness import make_chrys_app
from tests.support.tui_helpers import click_when_settled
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
        composer = _composer(panel)
        composer.load_text("Follow up?")
        controller.submit_follow_up("t-1", "Follow up?")
        await wait_for(lambda: any(isinstance(e, SideQuestionRequested) for e in bus.published), pilot=pilot)
        (request,) = [event for event in bus.published if isinstance(event, SideQuestionRequested)]
        assert request.queued is True
        await wait_for(lambda: controller._pending_id == request.request_id, pilot=pilot)
        assert _queued_note(panel).display
        # Queued text stays visible in muted read-only state; editing and Enter are blocked.
        assert composer.text == "Follow up?"
        assert composer.read_only is True
        assert composer.has_class("-locked")

        composer.focus()
        await pilot.press("x", "enter")
        composer.post_message(events.Paste("pasted"))
        await _settle(app, pilot)
        assert composer.text == "Follow up?"
        assert len([event for event in bus.published if isinstance(event, SideQuestionRequested)]) == 1

        # First Esc cancels the queue and unlocks the text for editing; second Esc clears the draft.
        assert controller.handle_escape(composer_focused=True) is True
        await _settle(app, pilot)
        assert controller._pending_id == ""
        assert not _queued_note(panel).display
        assert composer.read_only is False
        assert not composer.has_class("-locked")
        assert composer.text == "Follow up?"
        cancels = [event for event in bus.published if isinstance(event, SideQuestionCancelled)]
        assert any(event.request_id == request.request_id for event in cancels)

        assert controller.handle_escape(composer_focused=True) is True
        await _settle(app, pilot)
        assert composer.text == ""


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


async def test_a_follow_up_round_starting_clears_and_unlocks_the_queued_composer(tmp_path: Any) -> None:
    """While queued the composer displays the queued text read-only; once the round starts it unlocks and clears."""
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
        panel.show_queued_text("Queued question?")
        await _settle(app, pilot)

        composer = _composer(panel)
        assert composer.text == "Queued question?"
        assert composer.read_only is True
        assert composer.has_class("-locked")

        origin = InvocationOrigin(
            kind="side_question", session_id=controller._session_id, invocation_id="q2", parent=None
        )
        await controller.on_started(InvocationSideQuestionStarted(origin=origin))
        await _settle(app, pilot)

        assert panel.request_id == "q2"
        assert composer.text == ""
        assert composer.read_only is False
        assert not composer.has_class("-locked")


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
        controller.submit_follow_up = lambda thread_id, text, *, draft=None: submitted.append(text)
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


def _side_origin(session_id: str, request_id: str, *, thread_id: str = "") -> InvocationOrigin:
    parent = (
        InvocationOrigin(kind="side_question", session_id=session_id, invocation_id=thread_id, parent=None)
        if thread_id
        else None
    )
    return InvocationOrigin(kind="side_question", session_id=session_id, invocation_id=request_id, parent=parent)


@pytest.mark.parametrize(
    ("kind", "reason", "expected"), [("blocked", "no secrets", "no secrets"), ("answer", "", "could not finish")]
)
async def test_queued_follow_up_promoted_by_started_shows_failure_and_clears_busy(
    tmp_path: Any, kind: Any, reason: str, expected: str
) -> None:
    """T1.3: a dequeued follow-up promoted via Started surfaces its failure and unlocks future asks."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        controller._session_id = "s1"
        bus = _AdmittingBus()
        _swap_bus(controller, bus)

        panel.begin("r1", "First?", thread_id="t-1")
        controller._pending_id = "r2"
        controller._pending_thread = "t-1"
        controller._pending_text = "Queued?"
        panel.set_composer_queued(True)
        await _settle(app, pilot)

        await controller.on_started(InvocationSideQuestionStarted(origin=_side_origin("s1", "r2", thread_id="t-1")))
        await _settle(app, pilot)
        assert panel.request_id == "r2"
        assert panel.running
        assert controller._pending_id == ""
        assert not _queued_note(panel).display
        assert _shown_questions(panel) == ["First?", "Queued?"]

        await controller.on_failed(
            InvocationSideQuestionFailed(origin=_side_origin("s1", "r2", thread_id="t-1"), kind=kind, reason=reason)
        )
        await _settle(app, pilot)
        error = panel.query_one("#btw-error", Static)
        assert error.display
        assert expected in str(error.content)
        assert not panel.running
        assert not controller.busy

        controller.submit_follow_up("t-1", "Retry follow-up?")
        await wait_for(lambda: any(isinstance(e, SideQuestionRequested) for e in bus.published), pilot=pilot)


@pytest.mark.parametrize(
    ("kind", "reason", "expected"), [("blocked", "hook refused", "hook refused"), ("answer", "", "could not finish")]
)
async def test_pending_follow_up_failed_without_started_or_delta_clears_queue(
    tmp_path: Any, kind: Any, reason: str, expected: str
) -> None:
    """T1.4: even without Started or Delta, a Failed event for the pending id clears queue state and shows reason."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        controller._session_id = "s1"
        bus = _AdmittingBus()
        _swap_bus(controller, bus)

        first = SideQuestionEntry("2026-11-10T10:00:00+00:00", "First?", "Answer.", "t-1")
        await panel.show_thread("r1", (first,), "t-1")
        controller._pending_id = "r2"
        controller._pending_thread = "t-1"
        controller._pending_text = "Queued?"
        panel.set_composer_queued(True)
        await _settle(app, pilot)

        await controller.on_failed(
            InvocationSideQuestionFailed(origin=_side_origin("s1", "r2", thread_id="t-1"), kind=kind, reason=reason)
        )
        await _settle(app, pilot)
        error = panel.query_one("#btw-error", Static)
        assert error.display
        assert expected in str(error.content)
        assert _shown_questions(panel) == ["First?", "Queued?"]
        assert controller._pending_id == ""
        assert not _queued_note(panel).display
        assert not controller.busy

        controller.submit_follow_up("t-1", "Another follow-up?")
        await wait_for(lambda: any(isinstance(e, SideQuestionRequested) for e in bus.published), pilot=pilot)


async def test_pending_follow_up_ended_before_start_clears_queue_and_returns_draft(tmp_path: Any) -> None:
    """T1.5: an Ended event for an unstarted pending round clears the queue and restores its text to draft."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        controller._session_id = "s1"

        first = SideQuestionEntry("2026-11-10T10:00:00+00:00", "First?", "Answer.", "t-1")
        await panel.show_thread("r1", (first,), "t-1")
        controller._pending_id = "r2"
        controller._pending_thread = "t-1"
        controller._pending_text = "Dropped by gate?"
        panel.set_composer_queued(True)
        await _settle(app, pilot)

        await controller.on_ended(InvocationSideQuestionEnded(origin=_side_origin("s1", "r2", thread_id="t-1")))
        await _settle(app, pilot)
        assert controller._pending_id == ""
        assert not _queued_note(panel).display
        assert not controller.busy
        assert _composer(panel).text == "Dropped by gate?"


async def test_pending_follow_up_finished_with_failed_status_clears_queue(tmp_path: Any) -> None:
    """T1.6: a non-completed Finished event for the pending id promotes, fails, and clears busy."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        controller._session_id = "s1"

        first = SideQuestionEntry("2026-11-10T10:00:00+00:00", "First?", "Answer.", "t-1")
        await panel.show_thread("r1", (first,), "t-1")
        controller._pending_id = "r2"
        controller._pending_thread = "t-1"
        controller._pending_text = "Queued?"
        panel.set_composer_queued(True)
        await _settle(app, pilot)

        await controller.on_finished(
            InvocationContentFinished(
                origin=_side_origin("s1", "r2", thread_id="t-1"),
                agent_name="",
                segment_id="s1",
                channel="answer",
                status="failed",
            )
        )
        await _settle(app, pilot)
        assert controller._pending_id == ""
        assert not _queued_note(panel).display
        assert not controller.busy
        assert panel.query_one("#btw-error", Static).display


async def test_close_question_cancels_pending_before_active_and_preserves_draft(tmp_path: Any) -> None:
    """T2.3: closing a card with a queued follow-up cancels pending before active and saves its draft."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        controller._session_id = "s1"
        bus = _AdmittingBus()
        _swap_bus(controller, bus)

        panel.begin("r1", "First?", thread_id="t-1")
        controller._pending_id = "r2"
        controller._pending_thread = "t-1"
        controller._pending_text = "Queued text?"
        panel.set_composer_queued(True)
        await _settle(app, pilot)

        assert controller.close_question() is True
        await wait_for(
            lambda: len([e for e in bus.published if isinstance(e, SideQuestionCancelled)]) == 2,
            pilot=pilot,
        )
        cancelled_ids = [e.request_id for e in bus.published if isinstance(e, SideQuestionCancelled)]
        assert cancelled_ids == ["r2", "r1"]
        assert controller._pending_id == ""
        assert not controller.busy
        assert panel._drafts.get("t-1") == ChatDraft("Queued text?")


async def test_escape_from_main_bar_interrupts_dequeued_round_after_started(tmp_path: Any) -> None:
    """T2.4: once Started promotes a dequeued round, main-bar Esc interrupts it before closing."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        controller._session_id = "s1"
        bus = _AdmittingBus()
        _swap_bus(controller, bus)

        first = SideQuestionEntry("2026-11-10T10:00:00+00:00", "First?", "Answer.", "t-1")
        await panel.show_thread("r1", (first,), "t-1")
        controller._pending_id = "r2"
        controller._pending_thread = "t-1"
        controller._pending_text = "Second?"
        panel.set_composer_queued(True)
        await controller.on_started(InvocationSideQuestionStarted(origin=_side_origin("s1", "r2", thread_id="t-1")))
        await _settle(app, pilot)

        assert controller.handle_escape(composer_focused=False) is True
        await wait_for(lambda: any(isinstance(e, SideQuestionCancelled) for e in bus.published), pilot=pilot)
        assert [e.request_id for e in bus.published if isinstance(e, SideQuestionCancelled)] == ["r2"]
        assert panel.display and not panel.running
        assert _shown_questions(panel) == ["First?", "Second?"]

        assert controller.handle_escape(composer_focused=False) is True
        await _settle(app, pilot)
        assert not panel.display
        assert not controller.busy


async def test_close_and_main_bar_escape_cancel_pending_even_before_started(tmp_path: Any) -> None:
    """T2.5: if R1 finished and Started(R2) has not landed yet, main-bar Esc still cancels R2 and clears busy."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        controller._session_id = "s1"
        bus = _AdmittingBus()
        _swap_bus(controller, bus)

        first = SideQuestionEntry("2026-11-10T10:00:00+00:00", "First?", "Answer.", "t-1")
        await panel.show_thread("r1", (first,), "t-1")
        controller._pending_id = "r2"
        controller._pending_thread = "t-1"
        controller._pending_text = "Queued?"
        panel.set_composer_queued(True)
        await _settle(app, pilot)

        assert controller.handle_escape(composer_focused=False) is True
        await wait_for(
            lambda: len([e for e in bus.published if isinstance(e, SideQuestionCancelled)]) == 2,
            pilot=pilot,
        )
        assert [e.request_id for e in bus.published if isinstance(e, SideQuestionCancelled)] == ["r2", "r1"]
        assert not panel.display
        assert not controller.busy


async def test_interrupt_running_cancels_pending_strictly_before_active(tmp_path: Any) -> None:
    """T2.6: interrupting a running round with a queued follow-up cancels pending before active."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        controller._session_id = "s1"
        bus = _AdmittingBus()
        _swap_bus(controller, bus)

        panel.begin("r1", "Running?", thread_id="t-1")
        controller._pending_id = "r2"
        controller._pending_thread = "t-1"
        controller._pending_text = "Queued?"
        panel.set_composer_queued(True)
        await _settle(app, pilot)

        assert controller.interrupt_running() is True
        await wait_for(
            lambda: len([e for e in bus.published if isinstance(e, SideQuestionCancelled)]) == 2,
            pilot=pilot,
        )
        assert [e.request_id for e in bus.published if isinstance(e, SideQuestionCancelled)] == ["r2", "r1"]
        assert controller._pending_id == ""
        assert _composer(panel).text == "Queued?"


async def test_pending_only_busy_blocks_open_history_navigate_and_takeover(tmp_path: Any) -> None:
    """T2.7: a pending follow-up blocks history reads, navigation, and session takeover even while not running."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        controller._session_id = "s1"
        bus = _AdmittingBus(entries=_entries("t-1", "t-2"))
        _swap_bus(controller, bus)

        controller._entries = bus.entries
        controller._rebuild_threads()
        controller._index = 0
        await controller._show_current("r1")
        controller._pending_id = "r2"
        controller._pending_thread = "t-1"
        controller._pending_text = "Queued?"
        panel.set_composer_queued(True)
        await _settle(app, pilot)

        assert not panel.running
        assert controller.busy
        assert not app.screen.idle_for_takeover()

        await controller.navigate(1)
        assert controller._index == 0
        assert panel.thread_id == "t-1"

        controller.open_history("s1")
        await _settle(app, pilot)
        assert not any(isinstance(e, SideQuestionHistoryRequested) for e in bus.published)


async def test_draft_survives_card_close_and_reopen_including_edits(tmp_path: Any) -> None:
    """T4.1: a draft typed in a thread survives closing and reopening the card, including later edits."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        first = SideQuestionEntry("2026-11-10T10:00:00+00:00", "First?", "Answer.", "t-1")
        await panel.show_thread("open-1", (first,), "t-1")
        await _settle(app, pilot)

        _composer(panel).load_text("initial draft")
        panel.close_question()
        await _settle(app, pilot)
        assert panel._drafts.get("t-1") == ChatDraft("initial draft")

        await panel.show_thread("open-2", (first,), "t-1")
        await _settle(app, pilot)
        assert _composer(panel).text == "initial draft"

        _composer(panel).load_text("edited draft")
        panel.close_question()
        await _settle(app, pilot)

        other = SideQuestionEntry("2026-11-10T11:00:00+00:00", "Other?", "Answer 2.", "t-2")
        await panel.show_thread("open-other", (other,), "t-2")
        await _settle(app, pilot)
        assert _composer(panel).text == ""

        await panel.show_thread("open-3", (first,), "t-1")
        await _settle(app, pilot)
        assert _composer(panel).text == "edited draft"


@pytest.mark.parametrize("queue_follow_ups", [False, True])
async def test_submitted_draft_does_not_reappear_after_thread_switch_or_reopen(
    tmp_path: Any, queue_follow_ups: bool
) -> None:
    """T4.2: once a cached draft is sent (immediately or queued), switching threads or reopening never resurrects it."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        controller._session_id = "s1"
        bus = _AdmittingBus(queue_follow_ups=queue_follow_ups)
        _swap_bus(controller, bus)

        first = SideQuestionEntry("2026-11-10T10:00:00+00:00", "First?", "Answer 1.", "t-1")
        second = SideQuestionEntry("2026-11-10T11:00:00+00:00", "Second?", "Answer 2.", "t-2")
        await panel.show_thread("open-1", (first,), "t-1")
        await _settle(app, pilot)
        _composer(panel).load_text("cached draft")
        # Switch away and back so _drafts["t-1"] is populated.
        await panel.show_thread("open-2", (second,), "t-2")
        await panel.show_thread("open-3", (first,), "t-1")
        await _settle(app, pilot)
        assert panel._drafts.get("t-1") == ChatDraft("cached draft")

        if queue_follow_ups:
            panel.begin("running", "Running?", thread_id="t-1", append=True)
        controller.submit_follow_up("t-1", "cached draft")
        if queue_follow_ups:
            await wait_for(lambda: bool(controller._pending_id), pilot=pilot)
            assert _composer(panel).text == "cached draft"
            assert _composer(panel).read_only is True
            assert "t-1" not in panel._drafts
            pending_id = controller._pending_id
            await controller.on_started(
                InvocationSideQuestionStarted(origin=_side_origin("s1", pending_id, thread_id="t-1"))
            )
            await _settle(app, pilot)
            assert _composer(panel).text == ""
            assert _composer(panel).read_only is False
            panel.running = False
        else:
            await wait_for(lambda: _composer(panel).text == "", pilot=pilot)
            assert "t-1" not in panel._drafts
        await panel.show_thread("open-4", (second,), "t-2")
        await panel.show_thread("open-5", (first,), "t-1")
        await _settle(app, pilot)
        assert _composer(panel).text == ""

        panel.close_question()
        await panel.show_thread("open-6", (first,), "t-1")
        await _settle(app, pilot)
        assert _composer(panel).text == ""


@pytest.mark.parametrize("clear_mode", ["escape", "manual_empty", "manual_whitespace"])
async def test_cleared_draft_does_not_reappear_after_thread_switch_or_reopen(tmp_path: Any, clear_mode: str) -> None:
    """T4.3 & T4.4: clearing a cached draft via Esc or manual deletion removes it from _drafts."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        first = SideQuestionEntry("2026-11-10T10:00:00+00:00", "First?", "Answer 1.", "t-1")
        second = SideQuestionEntry("2026-11-10T11:00:00+00:00", "Second?", "Answer 2.", "t-2")

        await panel.show_thread("open-1", (first,), "t-1")
        _composer(panel).load_text("stale draft")
        await panel.show_thread("open-2", (second,), "t-2")
        await panel.show_thread("open-3", (first,), "t-1")
        await _settle(app, pilot)
        assert panel._drafts.get("t-1") == ChatDraft("stale draft")

        if clear_mode == "escape":
            assert controller.handle_escape(composer_focused=True) is True
        elif clear_mode == "manual_empty":
            _composer(panel).load_text("")
        else:
            _composer(panel).load_text("   \n ")

        await panel.show_thread("open-4", (second,), "t-2")
        await panel.show_thread("open-5", (first,), "t-1")
        await _settle(app, pilot)
        assert _composer(panel).text == ""
        assert "t-1" not in panel._drafts

        panel.close_question()
        await panel.show_thread("open-6", (first,), "t-1")
        await _settle(app, pilot)
        assert _composer(panel).text == ""


async def test_reset_discards_drafts_and_pending_without_saving_on_close(tmp_path: Any) -> None:
    """T4.5: SideQuestionsReset clears both cached drafts and pending text rather than preserving them."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        controller._session_id = "s1"
        first = SideQuestionEntry("2026-11-10T10:00:00+00:00", "First?", "Answer.", "t-1")
        await panel.show_thread("r1", (first,), "t-1")
        _composer(panel).load_text("unsent draft")
        controller._pending_id = "r2"
        controller._pending_thread = "t-1"
        controller._pending_text = "queued text"
        panel.set_composer_queued(True)
        await _settle(app, pilot)

        await controller.on_reset(SideQuestionsReset(session_id="s1"))
        await _settle(app, pilot)
        assert not panel.display
        assert panel._drafts == {}
        assert controller._pending_id == ""
        assert not controller.busy

        await panel.show_thread("r3", (first,), "t-1")
        await _settle(app, pilot)
        assert _composer(panel).text == ""


@pytest.mark.parametrize("outcome", ["completed", "failed", "interrupted"])
async def test_follow_up_locks_pager_buttons_while_running_and_restores_on_end(tmp_path: Any, outcome: str) -> None:
    """T5.1: an appended follow-up visually disables prev/next while running and restores them on end."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        controller._session_id = "s1"
        bus = _AdmittingBus(entries=_entries("t-1", "t-2"))
        _swap_bus(controller, bus)

        controller._entries = bus.entries
        controller._rebuild_threads()
        controller._index = 0
        await controller._show_current("open")
        await _settle(app, pilot)

        prev_btn = panel.query_one("#btw-previous", Button)
        next_btn = panel.query_one("#btw-next", Button)
        counter = panel.query_one("#btw-position", Static)
        initial_tooltip = counter.tooltip
        assert str(counter.content) == "1/2"
        assert prev_btn.disabled is True
        assert next_btn.disabled is False

        panel.begin("run-1", "Follow up on one?", thread_id="t-1", append=True)
        await _settle(app, pilot)
        assert prev_btn.disabled is True
        assert next_btn.disabled is True

        if outcome == "completed":
            controller._text = "Done."
            await controller.on_finished(_finished("s1", "run-1"))
        elif outcome == "failed":
            panel.fail("run-1")
        else:
            panel.interrupted("run-1")
        await _settle(app, pilot)

        assert str(counter.content) == "1/2"
        assert counter.tooltip == initial_tooltip
        assert prev_btn.disabled is True
        assert next_btn.disabled is False


async def test_follow_up_submitted_while_running_that_starts_immediately_takes_over_card(tmp_path: Any) -> None:
    """Audit: if R1 finishes between submit and admission so R2 starts immediately, the card moves onto R2."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        controller._session_id = "s1"
        bus = _AdmittingBus(queue_follow_ups=False)
        _swap_bus(controller, bus)

        panel.begin("r1", "First?", thread_id="t-1")
        await _settle(app, pilot)
        _composer(panel).load_text("Second?")
        # Submit while panel.running is True; the bus admits immediately (queued=False), simulating
        # R1 completing right before admission.
        controller.submit_follow_up("t-1", "Second?")
        await wait_for(lambda: any(isinstance(e, SideQuestionRequested) for e in bus.published), pilot=pilot)
        (request,) = [e for e in bus.published if isinstance(e, SideQuestionRequested)]
        await wait_for(lambda: panel.request_id == request.request_id, pilot=pilot)
        assert panel.running
        assert _composer(panel).text == ""
        assert _shown_questions(panel) == ["First?", "Second?"]


async def test_raced_second_follow_up_refusal_keeps_existing_queued_indicator(tmp_path: Any) -> None:
    """Audit: a refused second submit while a slot is already queued must not hide the queued indicator."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        controller._session_id = "s1"

        class _RejectingBus(_AdmittingBus):
            async def publish(self, event: Any) -> None:
                self.published.append(event)
                if isinstance(event, SideQuestionRequested):
                    event.accepted = False

        bus = _RejectingBus()
        _swap_bus(controller, bus)

        panel.begin("r1", "First?", thread_id="t-1")
        controller._pending_id = "r2"
        controller._pending_thread = "t-1"
        controller._pending_text = "Already queued?"
        panel.show_queued_text("Already queued?")
        await _settle(app, pilot)

        raced = SideQuestionRequested(session_id="s1", request_id="r3", question="Too late?", thread_id="t-1")
        await controller._request(raced)
        await _settle(app, pilot)

        assert controller._pending_id == "r2"
        assert _queued_note(panel).display
        assert _composer(panel).text == "Already queued?"
        assert _composer(panel).read_only is True
        assert _composer(panel).has_class("-locked")
        assert "t-1" not in panel._drafts


async def test_follow_up_started_while_prior_answer_parses_keeps_thinking_and_stop_state(
    tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """T1: R1 finishing markdown parse after R2 started reveals A1 without clearing R2's thinking/running state."""
    r1_parse_entered = asyncio.Event()
    r1_parse_release = asyncio.Event()
    original_show_text = BtwAnswer.show_text

    async def gated_show_text(self: BtwAnswer, text: str) -> None:
        if text == "Answer 1.":
            r1_parse_entered.set()
            await r1_parse_release.wait()
        await original_show_text(self, text)

    monkeypatch.setattr(BtwAnswer, "show_text", gated_show_text)

    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        controller._session_id = "s1"
        bus = _AdmittingBus(entries=_entries("t-1", "t-2"))
        _swap_bus(controller, bus)

        controller._entries = bus.entries
        controller._rebuild_threads()
        controller._index = 0
        await controller._show_current("open")
        await _settle(app, pilot)

        # Start R1 and begin finishing it while its markdown parse pauses.
        panel.begin("r1", "First?", thread_id="t-1", append=True)
        controller._text = "Answer 1."
        finish_r1 = asyncio.create_task(controller.on_finished(_finished("s1", "r1")))
        await wait_for(r1_parse_entered.is_set, pilot=pilot, description="R1 answer entered markdown parse")

        # User submits R2 right as R1 is finishing; engine admits immediately (queued=False).
        _composer(panel).load_text("Second?")
        controller.submit_follow_up("t-1", "Second?")
        await wait_for(
            lambda: any(isinstance(e, SideQuestionRequested) for e in bus.published),
            pilot=pilot,
        )
        (r2_req,) = [e for e in bus.published if isinstance(e, SideQuestionRequested)]
        await wait_for(lambda: panel.request_id == r2_req.request_id, pilot=pilot)

        # Let R1 finish parsing and exit on_finished(R1).
        r1_parse_release.set()
        await finish_r1
        await _settle(app, pilot)

        thinking = panel.query_one(BtwThinking)
        input_row = panel.query_one(BtwInputRow)
        prev_btn = panel.query_one("#btw-previous", Button)
        next_btn = panel.query_one("#btw-next", Button)

        # R1's answer appeared, while R2's running state, thinking indicator, Stop button and pager lock survive.
        assert _shown_answers(panel) == ["A1.", "Answer 1."]
        assert _shown_questions(panel) == ["Q1?", "First?", "Second?"]
        dom_order = [
            (type(child).__name__, getattr(child, "text", ""))
            for child in panel.query_one(BtwPage).children
            if type(child).__name__ in {"BtwQuestion", "BtwAnswer"} and not child._pruning
        ]
        assert dom_order == [
            ("BtwQuestion", "Q1?"),
            ("BtwAnswer", "A1."),
            ("BtwQuestion", "First?"),
            ("BtwAnswer", "Answer 1."),
            ("BtwQuestion", "Second?"),
        ]
        assert thinking.display is True
        assert thinking._running is True
        assert panel.running is True
        assert panel.request_id == r2_req.request_id
        assert controller.busy is True
        assert input_row._sending is True
        assert prev_btn.disabled is True
        assert next_btn.disabled is True

        # Completing R2 later lands cleanly and clears the running state.
        r2_origin = _side_origin("s1", r2_req.request_id, thread_id="t-1")
        await controller.on_delta(
            InvocationContentDelta(origin=r2_origin, agent_name="", segment_id="s2", channel="answer", text="Answer 2.")
        )
        await controller.on_finished(
            InvocationContentFinished(
                origin=r2_origin, agent_name="", segment_id="s2", channel="answer", status="completed"
            )
        )
        await _settle(app, pilot)
        assert _shown_answers(panel) == ["A1.", "Answer 1.", "Answer 2."]
        assert thinking.display is False
        assert panel.running is False
        assert input_row._sending is False
        assert next_btn.disabled is False


async def test_prior_finish_returning_after_next_delta_does_not_wipe_next_answer_text(
    tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """T2: on_finished(R1) clears controller._text before awaiting finish() so R2's early delta is preserved."""
    r1_parse_entered = asyncio.Event()
    r1_parse_release = asyncio.Event()
    original_show_text = BtwAnswer.show_text

    async def gated_show_text(self: BtwAnswer, text: str) -> None:
        if text == "Answer 1.":
            r1_parse_entered.set()
            await r1_parse_release.wait()
        await original_show_text(self, text)

    monkeypatch.setattr(BtwAnswer, "show_text", gated_show_text)

    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        controller._session_id = "s1"
        bus = _AdmittingBus()
        _swap_bus(controller, bus)

        panel.begin("r1", "First?", thread_id="t-1")
        controller._text = "Answer 1."
        finish_r1 = asyncio.create_task(controller.on_finished(_finished("s1", "r1")))
        await wait_for(r1_parse_entered.is_set, pilot=pilot)

        controller.submit_follow_up("t-1", "Second?")
        await wait_for(lambda: any(isinstance(e, SideQuestionRequested) for e in bus.published), pilot=pilot)
        (r2_req,) = [e for e in bus.published if isinstance(e, SideQuestionRequested)]
        await wait_for(lambda: panel.request_id == r2_req.request_id, pilot=pilot)

        # R2 receives its answer delta BEFORE R1 finishes parsing.
        r2_origin = _side_origin("s1", r2_req.request_id, thread_id="t-1")
        await controller.on_delta(
            InvocationContentDelta(origin=r2_origin, agent_name="", segment_id="s2", channel="answer", text="Answer 2.")
        )

        # Now R1 finishes parsing and on_finished(R1) returns.
        r1_parse_release.set()
        await finish_r1

        await controller.on_finished(
            InvocationContentFinished(
                origin=r2_origin, agent_name="", segment_id="s2", channel="answer", status="completed"
            )
        )
        await _settle(app, pilot)
        assert _shown_answers(panel) == ["Answer 1.", "Answer 2."]
        assert not panel.running
        assert not panel.query_one(BtwThinking).display


async def test_slow_first_answer_still_reveals_even_when_follow_up_completes_first(
    tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """T3: if first-question R1 (append=False) finishes parsing after R2 already finished, A1 still displays."""
    r1_parse_entered = asyncio.Event()
    r1_parse_release = asyncio.Event()
    original_show_text = BtwAnswer.show_text

    async def gated_show_text(self: BtwAnswer, text: str) -> None:
        if text == "Slow first answer.":
            r1_parse_entered.set()
            await r1_parse_release.wait()
        await original_show_text(self, text)

    monkeypatch.setattr(BtwAnswer, "show_text", gated_show_text)

    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        controller._session_id = "s1"
        bus = _AdmittingBus()
        _swap_bus(controller, bus)

        # R1 is a first question (append=False).
        panel.begin("r1", "First?", thread_id="t-1", append=False)
        controller._text = "Slow first answer."
        finish_r1 = asyncio.create_task(controller.on_finished(_finished("s1", "r1")))
        await wait_for(r1_parse_entered.is_set, pilot=pilot)

        # R2 starts AND finishes completely while R1 is still parsing.
        controller.submit_follow_up("t-1", "Second?")
        await wait_for(lambda: any(isinstance(e, SideQuestionRequested) for e in bus.published), pilot=pilot)
        (r2_req,) = [e for e in bus.published if isinstance(e, SideQuestionRequested)]
        await wait_for(lambda: panel.request_id == r2_req.request_id, pilot=pilot)
        r2_origin = _side_origin("s1", r2_req.request_id, thread_id="t-1")
        await controller.on_delta(
            InvocationContentDelta(
                origin=r2_origin, agent_name="", segment_id="s2", channel="answer", text="Fast second answer."
            )
        )
        await controller.on_finished(
            InvocationContentFinished(
                origin=r2_origin, agent_name="", segment_id="s2", channel="answer", status="completed"
            )
        )
        await _settle(app, pilot)
        assert _shown_answers(panel) == ["Fast second answer."]

        # Now R1 finishes parsing: A1 reveals cleanly without disturbing R2's settled state.
        r1_parse_release.set()
        await finish_r1
        await _settle(app, pilot)
        assert _shown_questions(panel) == ["First?", "Second?"]
        assert _shown_answers(panel) == ["Slow first answer.", "Fast second answer."]
        assert not panel.running
        assert not panel.query_one(BtwThinking).display


async def test_batched_enter_events_do_not_duplicate_follow_up_submission(
    tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P3: two Enter events or Ask clicks in the same batch only submit once, and refused submits unlock."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        monkeypatch.setattr(app.screen, "_model_unconfigured", lambda: False)
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        controller._session_id = "s1"
        bus = _AdmittingBus()
        _swap_bus(controller, bus)

        first = SideQuestionEntry("2026-11-10T10:00:00+00:00", "First?", "Answer 1.", "t-1")
        await panel.show_thread("open", (first,), "t-1")
        await _settle(app, pilot)

        composer = _composer(panel)
        composer.focus()
        composer.load_text("Same question?")
        # Post two Enter keys in the exact same message batch before admission runs.
        composer.post_message(events.Key("enter", "\r"))
        composer.post_message(events.Key("enter", "\r"))
        await wait_for(lambda: any(isinstance(e, SideQuestionRequested) for e in bus.published), pilot=pilot)
        await _settle(app, pilot)
        requests = [event for event in bus.published if isinstance(event, SideQuestionRequested)]
        assert len(requests) == 1
        assert requests[0].question == "Same question?"
        assert composer.text == ""

        # A submit blocked by MainScreen (e.g. agent_loading) keeps the draft and releases the submit lock.
        panel.running = False
        app.screen._state.run.agent_loading = True
        composer.load_text("Retry after load?")
        composer.post_message(events.Key("enter", "\r"))
        await _settle(app, pilot)
        assert composer.text == "Retry after load?"
        assert len([event for event in bus.published if isinstance(event, SideQuestionRequested)]) == 1

        app.screen._state.run.agent_loading = False
        # Batched Ask button presses also collapse to one submission.
        send_btn = panel.query_one("#btw-follow-up-send", Button)
        send_btn.post_message(Button.Pressed(send_btn))
        send_btn.post_message(Button.Pressed(send_btn))
        await wait_for(
            lambda: len([event for event in bus.published if isinstance(event, SideQuestionRequested)]) == 2,
            pilot=pilot,
        )
        await _settle(app, pilot)
        requests = [event for event in bus.published if isinstance(event, SideQuestionRequested)]
        assert [req.question for req in requests] == ["Same question?", "Retry after load?"]


async def test_follow_up_quote_expands_on_submit_and_undo_restores_live_label(tmp_path: Any) -> None:
    """Submitting a follow-up with [Quote #1] sends a Markdown block quote and Ctrl+Z restores the live draft."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        controller._session_id = "s1"
        app.screen._model_unconfigured = lambda: False
        bus = _AdmittingBus()
        _swap_bus(controller, bus)

        first = SideQuestionEntry("2026-11-10T10:00:00+00:00", "First?", "Line A\nLine B", "t-1")
        await panel.show_thread("open", (first,), "t-1")
        await _settle(app, pilot)

        composer = _composer(panel)
        assert panel.insert_quote("Line A\nLine B") == "[Quote #1]"
        await pilot.press(*"why?")
        assert composer.text == "[Quote #1] why?"
        assert panel.draft().references.get("quote", 1) == DraftReference("quote", 1, "Line A\nLine B")

        await pilot.press("enter")
        await wait_for(lambda: any(isinstance(e, SideQuestionRequested) for e in bus.published), pilot=pilot)
        await _settle(app, pilot)

        (req,) = [e for e in bus.published if isinstance(e, SideQuestionRequested)]
        expected_expanded = "> Line A\n> Line B\n\n why?"
        assert req.question == expected_expanded
        assert _shown_questions(panel)[-1] == expected_expanded
        assert composer.text == ""
        assert not panel.draft().references

        # Ctrl+Z brings the sent draft back whole with its live reference table.
        await pilot.press("ctrl+z")
        await _settle(app, pilot)
        assert composer.text == "[Quote #1] why?"
        assert panel.draft().references.get("quote", 1) == DraftReference("quote", 1, "Line A\nLine B")


async def test_queued_follow_up_preserves_quote_label_on_cancel_and_expands_on_dequeue(tmp_path: Any) -> None:
    """Queued follow-ups keep compact [Quote #1] labels, restore them on cancel, and expand them when run."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        controller._session_id = "s1"
        app.screen._model_unconfigured = lambda: False
        bus = _AdmittingBus(queue_follow_ups=True)
        _swap_bus(controller, bus)

        panel.begin("r1", "Initial?")
        await _settle(app, pilot)
        composer = _composer(panel)
        assert panel.insert_quote("quoted excerpt") == "[Quote #1]"
        await pilot.press(*"explain")
        await pilot.press("enter")
        await wait_for(lambda: panel.query_one(BtwInputRow).queued, pilot=pilot, description="follow-up queued")

        # While queued, the composer stays compact and read-only, while the backend received expanded text.
        (queued_req,) = [e for e in bus.published if isinstance(e, SideQuestionRequested)]
        assert queued_req.question == "> quoted excerpt\n\n explain"
        assert composer.text == "[Quote #1] explain"
        assert composer.read_only is True
        assert panel.draft().references.get("quote", 1) == DraftReference("quote", 1, "quoted excerpt")

        # Clicking the queued label still opens its preview dialog.
        await click_when_settled(pilot, composer, offset=(2, 0))
        await wait_for(lambda: isinstance(app.screen, ReferencePreviewDialog) and app.screen.is_mounted, pilot=pilot)
        await pilot.press("escape")
        await wait_for(
            lambda: app.screen is not None and not isinstance(app.screen, ReferencePreviewDialog), pilot=pilot
        )

        # Cancelling via Esc returns the live [Quote #1] draft untouched.
        await pilot.press("escape")
        await wait_for(lambda: not panel.query_one(BtwInputRow).queued, pilot=pilot, description="queue cancelled")
        assert composer.text == "[Quote #1] explain"
        assert composer.read_only is False
        assert panel.draft().references.get("quote", 1) == DraftReference("quote", 1, "quoted excerpt")

        # Re-queue and let the engine dequeue it: BtwQuestion shows the expanded block quote.
        await pilot.press("enter")
        await wait_for(lambda: panel.query_one(BtwInputRow).queued, pilot=pilot)
        reqs = [e for e in bus.published if isinstance(e, SideQuestionRequested)]
        second_req = reqs[-1]
        await controller.on_started(
            InvocationSideQuestionStarted(origin=_side_origin("s1", second_req.request_id, thread_id="r1"))
        )
        await _settle(app, pilot)
        assert _shown_questions(panel)[-1] == "> quoted excerpt\n\n explain"
        assert composer.text == ""


async def test_thread_switching_and_session_reset_manage_quote_references(tmp_path: Any) -> None:
    """Each thread keeps its own [Quote #n] references across switches; session reset clears text, refs and undo."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        t1 = SideQuestionEntry("2026-11-10T10:00:00+00:00", "Q1?", "A1.", "t-1")
        t2 = SideQuestionEntry("2026-11-10T10:01:00+00:00", "Q2?", "A2.", "t-2")
        await panel.show_thread("open-1", (t1,), "t-1")
        await _settle(app, pilot)
        composer = _composer(panel)
        assert panel.insert_quote("from thread 1") == "[Quote #1]"
        await pilot.press(*"check")
        assert composer.text == "[Quote #1] check"

        await panel.show_thread("open-2", (t2,), "t-2")
        await _settle(app, pilot)
        assert composer.text == ""
        assert not panel.draft().references
        assert panel.insert_quote("from thread 2") == "[Quote #1]"
        assert panel.draft().references.get("quote", 1) == DraftReference("quote", 1, "from thread 2")

        # Switching back restores thread 1's exact draft and reference table.
        await panel.show_thread("open-1b", (t1,), "t-1")
        await _settle(app, pilot)
        assert composer.text == "[Quote #1] check"
        assert panel.draft().references.get("quote", 1) == DraftReference("quote", 1, "from thread 1")

        first_entry = panel.draft().references.entries[0]
        await panel.show_thread("open-2b", (t2,), "t-2")
        await _settle(app, pilot)
        panel.clear_composer_text()
        assert panel.insert_quote("from thread 1") == "[Quote #1]"
        await pilot.press(*"check")
        second_entry = panel.draft().references.entries[0]
        assert second_entry == first_entry and second_entry.identity is not first_entry.identity
        await panel.show_thread("open-1c", (t1,), "t-1")
        await _settle(app, pilot)
        assert composer.text == "[Quote #1] check"
        assert panel.draft().references.entries[0].identity is first_entry.identity
        await panel.show_thread("open-2c", (t2,), "t-2")
        await _settle(app, pilot)
        assert panel.draft().references.entries[0].identity is second_entry.identity

        # Session reset clears drafts and undo history so Ctrl+Z cannot revive a prior session's quote.
        panel.clear_drafts()
        await _settle(app, pilot)
        assert composer.text == ""
        assert not panel.draft().references
        await pilot.press("ctrl+z")
        await _settle(app, pilot)
        assert composer.text == ""
        assert not panel.draft().references

        # Switching threads after a submitted draft (leave_draft) clears undo across the thread boundary,
        # and parking a draft prunes quote payloads whose labels were deleted from the text.
        await panel.show_thread("open-3", (t1,), "t-1")
        await _settle(app, pilot)
        assert panel.insert_quote("temporary quote") == "[Quote #1]"
        await pilot.press("backspace", "backspace")
        await pilot.press(*"plain note")
        assert composer.text == "plain note"
        await panel.show_thread("open-4", (t2,), "t-2")
        await _settle(app, pilot)
        cached = panel._drafts.get("t-1")
        assert cached is not None
        assert cached.text == "plain note"
        assert not cached.references

        assert panel.insert_quote("sent on t2") == "[Quote #1]"
        panel.clear_composer_text()
        await panel.show_thread("open-5", (t1,), "t-1")
        await _settle(app, pilot)
        composer.focus()
        await pilot.press("ctrl+z")
        await _settle(app, pilot)
        assert composer.text == "plain note"
        assert not panel.draft().references

        # Switching to a thread with an empty draft after leave_draft also resets undo.
        panel.clear_composer_text()
        await panel.show_thread("open-6", (t2,), "t-2")
        await _settle(app, pilot)
        composer.focus()
        await pilot.press("ctrl+z")
        await _settle(app, pilot)
        assert composer.text == ""
        assert not panel.draft().references


async def test_follow_up_quote_units_language_switch_and_inline_paste_rules(
    tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Quote labels are atomic, survive locale changes, and long/image pastes stay plain text (no folding/images)."""
    monkeypatch.setattr(tui_i18n, "persist_locale", lambda _locale: None)
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        first = SideQuestionEntry("2026-11-10T10:00:00+00:00", "Q1?", "A1.", "t-1")
        await panel.show_thread("open", (first,), "t-1")
        await _settle(app, pilot)
        composer = _composer(panel)

        assert panel.insert_quote("english quote") == "[Quote #1]"
        assert composer.text == "[Quote #1] "
        # Switching locale keeps [Quote #1] live and labels the next quote in Chinese.
        app.locale_controller.switch_locale("zh-Hans")
        assert panel.insert_quote("chinese quote") == "[引用 #2]"
        assert composer.text == "[Quote #1] [引用 #2] "
        assert panel.draft().sent_text() == "> english quote\n\n \n> chinese quote"

        # Backspace at the end of a label removes the trailing space, then deletes the entire label atomically.
        await pilot.press("backspace")
        await pilot.press("backspace")
        assert composer.text == "[Quote #1] "

        # Long pastes stay inline (FOLD_PASTES=False) and image file paths stay plain text.
        img = tmp_path / "shot.png"
        img.write_bytes(b"\x89PNG\r\n\x1a\n")
        long_text = "x" * 1000
        composer.post_message(events.Paste(long_text))
        await _settle(app, pilot)
        assert long_text in composer.text
        assert all(entry.kind == "quote" for entry in panel.draft().references.entries)

        composer.load_text("")
        composer.post_message(events.Paste(str(img)))
        await _settle(app, pilot)
        assert composer.text == str(img)
        assert not panel.draft().references


async def test_short_80x24_card_keeps_multiline_composer_border_and_queued_note_unclipped(tmp_path: Any) -> None:
    """On an 80x24 terminal, multi-line follow-ups and the queued notice stay inside the card's bottom frame."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(80, 24)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        first = SideQuestionEntry("2026-11-10T10:00:00+00:00", "First?", "First answer.", "t-1")
        await panel.show_thread("open", (first,), "t-1")
        await _settle(app, pilot)

        assert panel.has_class("-compact-input")
        assert not panel.has_class("-cramped")
        box = panel.query_one("#btw-input-box")
        composer = _composer(panel)
        queued_note = panel.query_one("#btw-queued", Static)

        composer.load_text("\n".join(f"line {index}" for index in range(6)))
        await _settle(app, pilot)
        assert box.region.height == 4  # round border plus 2 text rows
        assert box.region.bottom <= panel.content_region.bottom
        assert composer.show_vertical_scrollbar is True

        panel.show_queued_text("queued line 1\nqueued line 2\nqueued line 3")
        await _settle(app, pilot)
        assert box.region.height == 3  # round border plus 1 text row while queued note shows
        assert queued_note.display is True
        assert box.region.bottom <= panel.content_region.bottom
        assert queued_note.region.bottom <= panel.content_region.bottom


async def test_follow_up_composer_enforces_message_editor_paste_token_cap(tmp_path: Any) -> None:
    """BtwFollowUpInput caps huge pastes at MESSAGE_EDITOR_PASTE_MAX_TOKENS, matching the main input bar."""
    from chrys.app.tui.widgets.text_area import MESSAGE_EDITOR_PASTE_MAX_TOKENS

    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)):
        panel = app.screen.query_one(BtwPanel)
        composer = _composer(panel)
        assert composer._max_paste_tokens == MESSAGE_EDITOR_PASTE_MAX_TOKENS


async def test_escape_clearing_quoted_draft_preserves_one_step_undo_and_resets_across_threads(tmp_path: Any) -> None:
    """Esc clears a quoted draft via leave_draft so Ctrl+Z restores text + live references on the same thread."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        t1 = SideQuestionEntry("2026-11-10T10:00:00+00:00", "Q1?", "Answer 1.", "t-1")
        t2 = SideQuestionEntry("2026-11-10T10:01:00+00:00", "Q2?", "Answer 2.", "t-2")
        await panel.show_thread("open-1", (t1,), "t-1")
        await _settle(app, pilot)
        composer = _composer(panel)

        assert panel.insert_quote("quoted detail") == "[Quote #1]"
        await pilot.press(*"explain this")
        assert composer.text == "[Quote #1] explain this"
        assert panel.draft().references.get("quote", 1) == DraftReference("quote", 1, "quoted detail")

        # Esc clears both text and active reference table while keeping one-step undo.
        await pilot.press("escape")
        await _settle(app, pilot)
        assert panel.display is True
        assert composer.text == ""
        assert not panel.draft().references

        # Ctrl+Z restores the full draft and live quote reference in one step.
        await pilot.press("ctrl+z")
        await _settle(app, pilot)
        assert composer.text == "[Quote #1] explain this"
        assert panel.draft().references.get("quote", 1) == DraftReference("quote", 1, "quoted detail")
        assert panel.draft().sent_text() == "> quoted detail\n\n explain this"

        # Clearing again and inserting a fresh quote re-numbers from #1; switching threads resets undo.
        await pilot.press("escape")
        await _settle(app, pilot)
        assert panel.insert_quote("fresh quote") == "[Quote #1]"
        await pilot.press("escape")
        await _settle(app, pilot)
        await panel.show_thread("open-2", (t2,), "t-2")
        await _settle(app, pilot)
        composer.focus()
        await pilot.press("ctrl+z")
        await _settle(app, pilot)
        assert composer.text == ""
        assert not panel.draft().references


@pytest.mark.parametrize("outcome", ["interrupted", "failed", "blocked", "unavailable"])
async def test_submitting_next_follow_up_clears_previous_unanswered_question(tmp_path: Any, outcome: str) -> None:
    """An unanswered round stays visible while typing, and is cleared atomically when the next follow-up is submitted."""
    from textual.selection import Selection

    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        controller._session_id = "s1"
        bus = _AdmittingBus()
        _swap_bus(controller, bus)

        first = SideQuestionEntry("2026-11-10T10:00:00+00:00", "First?", "First answer.", "t-1")
        await panel.show_thread("open", (first,), "t-1")
        await _settle(app, pilot)

        panel.begin("r2", "Unanswered?", thread_id="t-1", append=True)
        await _settle(app, pilot)
        if outcome == "interrupted":
            panel.interrupted("r2")
        elif outcome == "failed":
            panel.fail("r2")
        elif outcome == "blocked":
            panel.fail("r2", blocked_reason="blocked by policy")
        else:
            panel.unavailable("r2")
        await _settle(app, pilot)

        # Typing into the composer does not clear the unanswered question or its error notice yet.
        composer = _composer(panel)
        composer.focus()
        composer.load_text("Retry?")
        await _settle(app, pilot)
        assert _shown_questions(panel) == ["First?", "Unanswered?"]
        assert panel.query_one("#btw-error", Static).display is True

        # Selecting text inside the unanswered question must be cleared safely when the next submit removes it.
        unanswered_widget = [w for w in panel.query("BtwQuestion") if not w._pruning][-1]
        app.screen.selections = {unanswered_widget: Selection((0, 0), (0, 4))}

        controller.submit_follow_up("t-1", "Retry?")
        await wait_for(lambda: any(isinstance(e, SideQuestionRequested) for e in bus.published), pilot=pilot)
        await _settle(app, pilot)
        assert _shown_questions(panel) == ["First?", "Retry?"]
        assert unanswered_widget not in app.screen.selections
        assert panel._discarded_question_ids == set()

        (req,) = [e for e in bus.published if isinstance(e, SideQuestionRequested)]
        origin = _side_origin("s1", req.request_id, thread_id="t-1")
        await controller.on_delta(
            InvocationContentDelta(
                origin=origin, agent_name="", segment_id="s1", channel="answer", text="Retry answer."
            )
        )
        await controller.on_finished(
            InvocationContentFinished(
                origin=origin, agent_name="", segment_id="s1", channel="answer", status="completed"
            )
        )
        await _settle(app, pilot)
        assert _shown_questions(panel) == ["First?", "Retry?"]
        assert _shown_answers(panel) == ["First answer.", "Retry answer."]


async def test_interrupted_first_question_clears_and_resets_scroll_on_resubmit(tmp_path: Any) -> None:
    """Retrying after an interrupted first question replaces it cleanly and resets scroll when no earlier turns exist."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        controller._session_id = "s1"
        bus = _AdmittingBus()
        _swap_bus(controller, bus)

        long_first = "\n\n".join(f"Long question line {index}" for index in range(25))
        panel.begin("r1", long_first)
        await _settle(app, pilot)
        panel.interrupted("r1")
        await _settle(app, pilot)
        page = panel.query_one(BtwPage)
        assert page.scroll_y > 0
        assert _shown_questions(panel) == [long_first]

        controller.submit_follow_up("r1", "Short retry?")
        await wait_for(lambda: any(isinstance(e, SideQuestionRequested) for e in bus.published), pilot=pilot)
        await _settle(app, pilot)
        assert _shown_questions(panel) == ["Short retry?"]
        assert page.scroll_y == 0


async def test_rapid_consecutive_interrupts_before_mount_leave_only_latest_question(tmp_path: Any) -> None:
    """Interrupting and resubmitting repeatedly before intermediate mounts finish leaves no orphaned questions."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        panel.begin("r1", "First?", thread_id="t-1")
        await _settle(app, pilot)

        panel.interrupted("r1")
        panel.begin("r2", "Second?", thread_id="t-1", append=True)
        # Interrupt r2 and start r3 on the same tick before r2's DOM mount runs.
        panel.interrupted("r2")
        panel.begin("r3", "Third?", thread_id="t-1", append=True)
        await _settle(app, pilot)

        assert _shown_questions(panel) == ["Third?"]
        assert panel._discarded_question_ids == set()


async def test_interrupt_during_answer_markdown_parse_does_not_discard_answered_question(
    tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Once finish() has received an answer, a late interrupt during markdown parsing must not discard its question."""
    r1_parse_entered = asyncio.Event()
    r1_parse_release = asyncio.Event()
    original_show_text = BtwAnswer.show_text

    async def gated_show_text(self: BtwAnswer, text: str) -> None:
        if text == "Answer 1.":
            r1_parse_entered.set()
            await r1_parse_release.wait()
        await original_show_text(self, text)

    monkeypatch.setattr(BtwAnswer, "show_text", gated_show_text)

    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw
        controller._session_id = "s1"
        bus = _AdmittingBus()
        _swap_bus(controller, bus)

        panel.begin("r1", "First?", thread_id="t-1")
        await _settle(app, pilot)
        controller._text = "Answer 1."
        finish_r1 = asyncio.create_task(controller.on_finished(_finished("s1", "r1")))
        await wait_for(r1_parse_entered.is_set, pilot=pilot)

        # User clicks Stop while A1 is still parsing markdown, then immediately submits R2.
        panel.interrupted("r1")
        controller.submit_follow_up("t-1", "Second?")
        await wait_for(lambda: any(isinstance(e, SideQuestionRequested) for e in bus.published), pilot=pilot)
        (r2_req,) = [e for e in bus.published if isinstance(e, SideQuestionRequested)]

        r1_parse_release.set()
        await finish_r1

        r2_origin = _side_origin("s1", r2_req.request_id, thread_id="t-1")
        await controller.on_delta(
            InvocationContentDelta(origin=r2_origin, agent_name="", segment_id="s2", channel="answer", text="Answer 2.")
        )
        await controller.on_finished(
            InvocationContentFinished(
                origin=r2_origin, agent_name="", segment_id="s2", channel="answer", status="completed"
            )
        )
        await _settle(app, pilot)
        assert _shown_questions(panel) == ["First?", "Second?"]
        assert _shown_answers(panel) == ["Answer 1.", "Answer 2."]


async def test_interrupted_during_old_question_removal_skips_redundant_mount(
    tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P2 #1: if r2 is interrupted and superseded by r3 while removing r1, r2 never mounts at all."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        page = panel.query_one(BtwPage)
        panel.begin("r1", "First?", thread_id="t-1")
        await _settle(app, pilot)
        panel.interrupted("r1")

        removal_entered = asyncio.Event()
        removal_release = asyncio.Event()
        original_remove = panel._remove_messages
        mounted_questions: list[str] = []
        original_mount = page.mount

        async def gated_remove(messages: list[Any]) -> None:
            if any(getattr(widget, "request_id", "") == "r1" for widget in messages):
                removal_entered.set()
                await removal_release.wait()
            await original_remove(messages)

        def spy_mount(*widgets: Any, **kwargs: Any) -> Any:
            for widget in widgets:
                if type(widget).__name__ == "BtwQuestion":
                    mounted_questions.append(widget.text)
            return original_mount(*widgets, **kwargs)

        monkeypatch.setattr(panel, "_remove_messages", gated_remove)
        monkeypatch.setattr(page, "mount", spy_mount)

        panel.begin("r2", "Second?", thread_id="t-1", append=True)
        await wait_for(removal_entered.is_set, pilot=pilot, description="r2 paused inside _remove_messages(r1)")

        # Interrupt r2 and submit r3 while r2 is suspended removing r1.
        panel.interrupted("r2")
        panel.begin("r3", "Third?", thread_id="t-1", append=True)
        removal_release.set()
        await _settle(app, pilot)

        assert mounted_questions == ["Third?"]
        assert _shown_questions(panel) == ["Third?"]
        assert panel._discarded_question_ids == set()


async def test_refused_first_question_shows_unavailable_and_can_retry_in_card(tmp_path: Any) -> None:
    """P2 #2: a refused first question shows unavailable, returns text to the composer, and retries as a fresh thread."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        controller = app.screen._btw

        class _ToggleBus(_AdmittingBus):
            def __init__(self) -> None:
                super().__init__()
                self.accept = False

            async def publish(self, event: Any) -> None:
                self.published.append(event)
                if isinstance(event, SideQuestionRequested):
                    event.accepted = self.accept

        bus = _ToggleBus()
        _swap_bus(controller, bus)

        controller.ask("s1", "Initial?")
        await wait_for(lambda: any(isinstance(e, SideQuestionRequested) for e in bus.published), pilot=pilot)
        await _settle(app, pilot)

        (first_req,) = [e for e in bus.published if isinstance(e, SideQuestionRequested)]
        error = panel.query_one("#btw-error", Static)
        assert error.display is True
        assert "unavailable" in str(error.content)
        assert not panel.running
        assert _composer(panel).text == "Initial?"
        assert controller._unadmitted_thread_id == first_req.request_id

        # Once the engine is ready, retrying directly from the card starts a fresh thread (empty thread_id).
        bus.accept = True
        composer = _composer(panel)
        composer.focus()
        assert panel.query_one(BtwInputRow).begin_submit() is not None
        controller.submit_follow_up(panel.thread_id, "Initial?")
        await wait_for(
            lambda: len([e for e in bus.published if isinstance(e, SideQuestionRequested)]) == 2,
            pilot=pilot,
        )
        await _settle(app, pilot)

        second_req = [e for e in bus.published if isinstance(e, SideQuestionRequested)][-1]
        assert second_req.thread_id == ""
        assert controller._unadmitted_thread_id == ""
        assert first_req.request_id not in panel._drafts
        assert _composer(panel).text == ""
        assert panel.query_one(BtwInputRow)._submitting is False
        assert _shown_questions(panel) == ["Initial?"]

        origin = _side_origin("s1", second_req.request_id)
        await controller.on_delta(
            InvocationContentDelta(
                origin=origin, agent_name="", segment_id="s1", channel="answer", text="Ready answer."
            )
        )
        await controller.on_finished(
            InvocationContentFinished(
                origin=origin, agent_name="", segment_id="s1", channel="answer", status="completed"
            )
        )
        await _settle(app, pilot)
        assert _shown_questions(panel) == ["Initial?"]
        assert _shown_answers(panel) == ["Ready answer."]
        assert not panel.running
