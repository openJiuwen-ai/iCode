# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The side question card itself: its one page, where it scrolls, what it copies, and its own update work."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING
from unittest.mock import patch

import pytest
import textual._compositor as compositor_module
from textual.selection import Selection
from textual.widget import Widget
from textual.widgets import Button, Static, TextArea

from chrys.app.tui import i18n as tui_i18n
from chrys.app.tui.widgets.btw import (
    BtwAnswer,
    BtwFollowUpInput,
    BtwPage,
    BtwPanel,
    BtwQuestion,
    BtwThinking,
    ChatColumn,
)
from chrys.app.tui.widgets.chat.messages import AgentMessage, MessageCopyButton, UserMessage
from chrys.app.tui.widgets.chat.panel import ChatPanel
from chrys.app.tui.widgets.markdown import VirtualizedMarkdown
from chrys.foundation.config.settings import Settings
from chrys.foundation.models.side_questions import SideQuestionEntry
from chrys.foundation.patches import textual_reflow_reuse
from tests.support.pilot_barrier import screen_is_settled
from tests.support.side_question_card import CLOSE_GLYPH, shown_answer, shown_question
from tests.support.tui_app_harness import make_chrys_app
from tests.support.tui_helpers import (
    BusyWidget,
    assert_app_handles_messages,
    click_when_settled,
    interrupt_removal,
    resize_when_settled,
    rich_plain,
)
from tests.support.waiting import (
    wait_for,
)

if TYPE_CHECKING:
    from pathlib import Path

    from textual._arrange import DockArrangeResult
    from textual.geometry import Size

    from chrys.app.tui.app import ChrysApp

pytestmark = pytest.mark.usefixtures("frozen_earlier_heap")


async def test_thinking_card_takes_half_of_the_column(tmp_path: Path) -> None:
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(120, 40)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        panel.begin("short", "Why?")
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        assert panel.running
        assert app.screen.query_one(ChatColumn).region.height == 34
        assert panel.region.height == 17
        assert app.screen.query_one(ChatPanel).region.height == 17


_BTW_THEMES = ("chrys", "monokai", "textual-light", "ansi-dark", "ansi-light")


async def _assert_card_paints_in_theme(panel: BtwPanel) -> None:
    """What the theme decides on the card: the close button's look, and the page drawn on the card's own background."""
    close = panel.query_one("#btw-close", Button)
    assert close.rich_style.bold
    assert close.styles.background.a > 0
    assert close.rich_style.bgcolor != panel.rich_style.bgcolor
    page = panel.query_one(BtwPage)
    assert page.styles.background.a == 0
    assert page.rich_style.bgcolor == panel.rich_style.bgcolor


def _shown_rows(app: ChrysApp, widget: Widget) -> str:
    """The screen rows *widget* paints, as text."""
    strips = app.screen._compositor.render_strips()
    shown = app.screen.find_widget(widget).visible_region
    return "\n".join(strips[y].crop(shown.x, shown.right).text for y in range(shown.y, shown.bottom))


def _in_view(page: BtwPage, widget: Widget) -> bool:
    """Whether *widget*'s first row is inside the page's visible rows."""
    return page.scroll_y <= widget.virtual_region.y < page.scroll_y + page.scrollable_content_region.height


def _lands_on_its_bottom(page: BtwPage, target: Widget) -> bool:
    """Whether the terminal landing shows *target*'s last row as the window's last visible row."""
    height = page.scrollable_content_region.height
    return page.scroll_y == min(max(target.virtual_region.bottom - height, 0), page.max_scroll_y)


@pytest.mark.parametrize("size", [(60, 30), (120, 42)])
async def test_one_page_shows_question_over_answer_as_chat_messages_and_keeps_close_visible(
    tmp_path: Path, size: tuple[int, int]
) -> None:
    """Each theme only colors the card: its paints are checked under every theme in one app per size, and
    the story the layout and the localized text decide runs once, under the last theme."""
    app = make_chrys_app(tmp_path, settings=Settings(locale="zh-Hans"))
    async with app.run_test(size=size) as pilot:
        panel = app.screen.query_one(BtwPanel)
        page = panel.query_one(BtwPage)
        question = "这个仓库的 list[int] 是什么?\n" + "请结合 Python 类型声明解释。\n" * 20
        panel.begin("question", question)
        close = panel.query_one("#btw-close", Button)
        await wait_for(
            lambda: panel.display and close.content_size.height == 1 and shown_question(panel) == question,
            pilot=pilot,
            description="side question close button has a visible text row",
        )
        for theme in _BTW_THEMES:
            app.theme = theme
            await wait_for(
                lambda theme=theme: app.current_theme.name == theme and screen_is_settled(app, app.screen),
                pilot=pilot,
                description=f"the card restyled for {theme}",
            )
            await _assert_card_paints_in_theme(panel)
        assert CLOSE_GLYPH in app.screen._compositor.render_strips()[close.region.y].text
        assert panel.border_title == "顺便问"
        assert not panel.border_subtitle
        assert str(close.tooltip) == "关闭（Esc）"  # noqa: RUF001 - localized punctuation
        assert close.region.width == 3
        assert close.region.right == panel.region.right - 2
        counter = panel.query_one("#btw-position", Static)
        assert counter.region.x == panel.query_one("#btw-previous").region.right
        assert panel.query_one("#btw-next").region.x == counter.region.right
        # The controls sit on the row under the card's title, above the page: the question's header keeps its row.
        assert close.region.y == panel.content_region.y == panel.region.y + 1
        assert page.region.y == close.region.y + 1
        # The composer owns the rows under the thread's page, inside the same card.
        assert page.region.bottom == panel.query_one("#btw-input-row").region.y - 1
        assert page.region.bottom < panel.content_region.bottom
        controls = panel.query_one("#btw-history-controls")
        row = app.screen._compositor.render_strips()[close.region.y].text
        # Nothing else on that row: it is the blank between the title and the question.
        assert row[panel.region.x + 1 : controls.region.x].strip() == ""

        # A question too long for the page leaves the thinking row under it in view.
        thinking = panel.query_one(BtwThinking)
        await wait_for(lambda: page.scroll_y > 0 and _in_view(page, thinking), pilot=pilot)
        # Scrolled, the controls stay where they were, above the page.
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        assert close.region.y == page.region.y - 1
        assert CLOSE_GLYPH in app.screen._compositor.render_strips()[close.region.y].text
        message = panel.query_one(BtwQuestion)
        page.scroll_home(animate=False)
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        header = _shown_rows(app, message).splitlines()[0]
        assert message.region.y == page.region.y
        # A plain label on the card's own background, as the answer's.
        assert header.split()[:3] == ["█", "问题", "复制"]
        assert "\u276f" not in header
        assert message.styles.background.a == 0
        assert "撤回" not in header
        assert "PM" not in header and "AM" not in header
        assert "list[int]" in _shown_rows(app, page)

        await panel.finish("question", "答案: 主要使用 **Python**。")
        assert shown_question(panel) == question
        assert shown_answer(panel) == "答案: 主要使用 **Python**。"
        answer = panel.query_one(BtwAnswer)
        # Read from the top while it waited, the page still brings the answer that lands into view once, as the
        # chat does for an answer that lands after its reader scrolled up; the question stays the same widget.
        await wait_for(lambda: _in_view(page, answer) and screen_is_settled(app, app.screen), pilot=pilot)
        assert page.scroll_y > 0
        assert panel.query_one(BtwQuestion) is message
        # As many blank rows between the question and the answer as between the card's title and the question.
        assert answer.virtual_region.y - message.virtual_region.bottom == page.region.y - panel.region.y - 1 == 1
        shown = _shown_rows(app, answer)
        header = shown.splitlines()[0]
        # The card's one answer never folds: no arrow, and clicking its header leaves it open.
        assert header.split()[:3] == ["█", "回答", "复制"]
        assert "答案: 主要使用 Python" in shown
        await click_when_settled(pilot, answer.query_one(".agent-header"))
        assert not answer.collapsed
        assert "答案: 主要使用 Python" in _shown_rows(app, answer)
        assert not thinking.display
        assert CLOSE_GLYPH in app.screen._compositor.render_strips()[close.region.y].text

        # A short question starts the page from its top, its answer still to come.
        panel.begin("next", "另一个问题")
        await wait_for(lambda: shown_question(panel) == "另一个问题" and shown_answer(panel) is None, pilot=pilot)
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        assert page.scroll_y == 0
        assert thinking.display
        await click_when_settled(pilot, "#btw-close")
        await wait_for(lambda: not panel.display, pilot=pilot, description="close works from the controls row")
        assert shown_question(panel) == "" and shown_answer(panel) is None


@pytest.mark.parametrize("long_question", [False, True])
async def test_reopened_side_question_lands_on_its_latest_round(tmp_path: Path, long_question: bool) -> None:
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(120, 36)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        question = "\n\n".join(f"Question line {index}" for index in range(30)) if long_question else "Short?"
        # Shown as it opens, as /btw reopens the latest answer: the page is placed after the answer arrives.
        await panel.show_record("reopened", SideQuestionEntry("2026-11-10T10:00:00+00:00", question, "The answer."))
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        page = panel.query_one(BtwPage)
        assert _in_view(page, panel.query_one(BtwAnswer))
        assert (page.scroll_y > 0) == long_question


@pytest.mark.parametrize("shown", ["notice", "question", "answered"])
async def test_side_card_takes_part_in_gc_freeze_whatever_it_shows(tmp_path: Path, shown: str) -> None:
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(120, 36)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        if shown == "notice":
            panel.show_history_notice("notice", loading=True)
        elif shown == "question":
            panel.begin("question", "Why?")
        else:
            await panel.show_record("answered", SideQuestionEntry("2026-11-10T10:00:00+00:00", "Why?", "Because."))
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        bodies = list(panel.query(VirtualizedMarkdown))
        assert len(bodies) == {"notice": 0, "question": 1, "answered": 2}[shown]
        prepared: list[VirtualizedMarkdown] = []
        renewed: list[VirtualizedMarkdown] = []
        with (
            patch.object(VirtualizedMarkdown, "prepare_for_gc_freeze", lambda body: prepared.append(body)),  # noqa: PLW0108 - a function binds to the body
            patch.object(VirtualizedMarkdown, "after_gc_freeze", lambda body: renewed.append(body)),  # noqa: PLW0108 - a function binds to the body
        ):
            panel.prepare_for_gc_freeze()
            panel.after_gc_freeze()
        assert prepared == renewed == bodies
        assert (panel.gc_freeze_block_reason() is not None) == (shown == "question")


async def test_browsing_side_questions_does_not_arrange_a_populated_transcript(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    textual_reflow_reuse.apply_runtime_patch()
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(120, 36)) as pilot:
        main = app.screen
        chat = main.query_one(ChatPanel)
        for index in range(24):
            await chat.mount(UserMessage(f"Question {index}"), AgentMessage(f"Answer {index} with **emphasis**."))
        panel = main.query_one(BtwPanel)
        await panel.show_record("first", SideQuestionEntry("2026-11-10T10:00:00+00:00", "First?", "First answer"))
        await wait_for(lambda: screen_is_settled(app, main), pilot=pilot, description="populated chat and card settled")
        transcript = {widget for entry in chat.children for widget in entry.walk_children(Widget, with_self=True)}
        chat_region, chat_scroll = chat.region, chat.scroll_y
        arranged: list[Widget] = []
        arrange = Widget.arrange

        def record_arrange(self: Widget, size: Size, optimal: bool = False) -> DockArrangeResult:
            arranged.append(self)
            return arrange(self, size, optimal)

        # The oracle's own from-scratch arrangement would show up in the spy.
        monkeypatch.setattr(compositor_module, "_VERIFY_REUSE", False)
        monkeypatch.setattr(Widget, "arrange", record_arrange)
        await panel.show_record(
            "second", SideQuestionEntry("2026-11-10T11:00:00+00:00", "Second?", "Second answer with **emphasis**.")
        )
        await wait_for(lambda: screen_is_settled(app, main), pilot=pilot, description="next side question shown")
        assert "Second answer with emphasis" in _shown_rows(app, panel)
        assert [widget for widget in arranged if widget in transcript] == []
        assert (chat.region, chat.scroll_y) == (chat_region, chat_scroll)

        # Positive control: the spy sees the transcript a from-scratch reflow arranges.
        arranged.clear()
        main._compositor.reflow(main, main.outer_size)
        assert len({widget for widget in arranged if widget in transcript}) >= 24


@pytest.mark.parametrize("phase", ["parse", "remove"])
async def test_cancelled_finish_leaves_card_responsive_and_no_orphan_messages(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, phase: str
) -> None:
    """Cancel the publisher while DOM work is in flight, rather than before or after it."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(80, 24)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        panel.begin("old", "Old question")
        await wait_for(
            lambda: shown_question(panel) == "Old question" and screen_is_settled(app, app.screen), pilot=pilot
        )
        old = panel.query_one(BtwQuestion)
        entered, release = asyncio.Event(), asyncio.Event()
        show_text = BtwAnswer.show_text

        async def hold_parse(reply: BtwAnswer, text: str) -> None:
            entered.set()
            await release.wait()
            await show_text(reply, text)

        task: asyncio.Task[None] | None = None
        if phase == "parse":
            monkeypatch.setattr(BtwAnswer, "show_text", hold_parse)
            task = asyncio.create_task(panel.finish("old", "Complete answer"))
        else:
            busy = BusyWidget()
            await old.mount(busy)

        try:
            if phase == "parse":
                parse = task
                assert parse is not None
                await wait_for(lambda: entered.is_set() or parse.done(), pilot=pilot)
                assert entered.is_set() and not parse.done()
                # While it parses, the answer is not shown at all: no header over an empty body.
                assert not panel.query_one(BtwAnswer).display
                parse.cancel()
                # The cancelled wait still owns completion; the card's parse must continue.
                await asyncio.sleep(0)
                assert not parse.done()
            else:

                def start_replacement() -> None:
                    nonlocal task
                    panel.begin("next", "Next question")
                    task = asyncio.create_task(panel.finish("next", "Complete answer"))

                def cancel_finish() -> None:
                    assert task is not None and not task.done()
                    task.cancel()

                await interrupt_removal(busy, start_replacement, cancel_finish)
        finally:
            release.set()
            if task is not None:
                with pytest.raises(asyncio.CancelledError):
                    await task
        assert not panel.running
        assert len(panel.query(BtwQuestion)) == len(panel.query(BtwAnswer)) == 1
        assert shown_answer(panel) == "Complete answer"
        if phase == "parse":
            assert panel.query_one(BtwQuestion) is old
        else:
            assert not old.is_attached and not busy.is_attached
        await assert_app_handles_messages(app)
        panel.begin("again", "Still responsive")
        await wait_for(lambda: shown_question(panel) == "Still responsive" and shown_answer(panel) is None, pilot=pilot)
        await click_when_settled(pilot, "#btw-close")
        await wait_for(
            lambda: not panel.display and not panel.query(BtwQuestion) and not panel.query(BtwAnswer), pilot=pilot
        )
        await assert_app_handles_messages(app)


@pytest.mark.parametrize("parse", ["ends", "fails"])
@pytest.mark.parametrize("move_on", ["ask", "close", "answer again"])
async def test_content_replacement_retires_an_answer_still_parsing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, move_on: str, parse: str
) -> None:
    """What replaces the answer shows at once, not after the old answer's parse; that parse then changes nothing.
    Closing stops it: whoever waits on it no longer does."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(80, 24)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        panel.begin("old", "Old question")
        entered, release = asyncio.Event(), asyncio.Event()
        show_text = BtwAnswer.show_text

        async def hold_parse(reply: BtwAnswer, text: str) -> None:
            if text != "Old answer":
                await show_text(reply, text)
                return
            entered.set()
            await release.wait()
            if parse == "fails":
                raise ValueError("parse failed")
            await show_text(reply, text)

        monkeypatch.setattr(BtwAnswer, "show_text", hold_parse)
        task = asyncio.create_task(panel.finish("old", "Old answer"))
        expected = {
            "ask": ("New question", None),
            "close": ("", None),
            "answer again": ("Old question", "New answer"),
        }[move_on]
        try:
            await wait_for(lambda: entered.is_set() or task.done(), pilot=pilot)
            assert entered.is_set() and not task.done()
            if move_on == "ask":
                panel.begin("next", "New question")
            elif move_on == "close":
                panel.close_question()
            else:
                await panel.finish("old", "New answer")
            await wait_for(
                lambda: (shown_question(panel), shown_answer(panel)) == expected,
                pilot=pilot,
                description="the replacement shows while the old answer still parses",
            )
            assert task.done() == (move_on == "close")
        finally:
            release.set()
            await task
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        assert (shown_question(panel), shown_answer(panel)) == expected
        assert panel.running == (move_on == "ask")
        assert not panel.query_one("#btw-error").display
        await assert_app_handles_messages(app)


async def test_an_old_parse_failing_while_its_answer_is_removed_does_not_fail_the_new_answer(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A repeated completion replaces the answer; the old parse failing during that removal is not this record's failure."""
    import chrys.app.tui.widgets.btw as btw_module

    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(80, 24)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        panel.begin("same", "Why?")
        entered, release = asyncio.Event(), asyncio.Event()
        show_text = BtwAnswer.show_text

        async def fail_old_parse(reply: BtwAnswer, text: str) -> None:
            if text != "Old answer":
                await show_text(reply, text)
                return
            entered.set()
            await release.wait()
            raise ValueError("parse failed")

        old_finish: asyncio.Task[None] | None = None
        window: list[bool] = []
        remove = btw_module.remove_all_shielded

        async def fail_during_removal(messages) -> None:
            # Runs inside the card's own update, so it polls the loop rather than waiting through the pilot.
            removal = asyncio.ensure_future(remove(messages))
            if not window:  # Once only: the old parse may itself remove its answer after failing.
                async with asyncio.timeout(5):
                    # Nothing signals the removal starting: give the loop turns until it has.
                    while not all(message._pruning for message in messages):  # noqa: ASYNC110
                        await asyncio.sleep(0)
                window.append(all(message._pruning and message.is_attached for message in messages))
                release.set()
                await asyncio.wait_for(asyncio.shield(old_finish), timeout=5)
            await removal

        failures: list[str] = []
        fail = BtwPanel.fail

        def record_fail(card: BtwPanel, request_id: str, **kwargs) -> None:
            failures.append(request_id)
            fail(card, request_id, **kwargs)

        monkeypatch.setattr(BtwAnswer, "show_text", fail_old_parse)
        monkeypatch.setattr(btw_module, "remove_all_shielded", fail_during_removal)
        monkeypatch.setattr(BtwPanel, "fail", record_fail)
        old_finish = asyncio.create_task(panel.finish("same", "Old answer"))
        await wait_for(entered.is_set, pilot=pilot)

        await panel.finish("same", "New answer")
        await old_finish
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)

        assert window == [True]  # The old parse failed while its answer was being removed, still attached.
        assert failures == []
        assert (shown_question(panel), shown_answer(panel)) == ("Why?", "New answer")
        assert not panel.query_one("#btw-error").display
        await assert_app_handles_messages(app)


async def test_a_failed_answer_cleaned_up_after_a_newer_answer_showed_does_not_fail_the_card(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The other order: the old parse fails first, and its cleanup returns only after a repeated completion showed."""
    import chrys.app.tui.widgets.btw as btw_module

    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(80, 24)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        panel.begin("same", "Why?")
        show_text = BtwAnswer.show_text

        async def fail_old_parse(reply: BtwAnswer, text: str) -> None:
            if text == "Old answer":
                raise ValueError("parse failed")
            await show_text(reply, text)

        held, release = asyncio.Event(), asyncio.Event()
        remove = btw_module.remove_all_shielded

        async def hold_old_cleanup(messages) -> None:
            await remove(messages)
            if not held.is_set():  # The failed answer's removal: hold its return.
                held.set()
                await release.wait()

        failures: list[str] = []
        fail = BtwPanel.fail

        def record_fail(card: BtwPanel, request_id: str, **kwargs) -> None:
            failures.append(request_id)
            fail(card, request_id, **kwargs)

        monkeypatch.setattr(BtwAnswer, "show_text", fail_old_parse)
        monkeypatch.setattr(btw_module, "remove_all_shielded", hold_old_cleanup)
        monkeypatch.setattr(BtwPanel, "fail", record_fail)
        old_finish = asyncio.create_task(panel.finish("same", "Old answer"))
        await wait_for(held.is_set, pilot=pilot, description="the failed answer's cleanup is held")

        await panel.finish("same", "New answer")
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        assert (shown_question(panel), shown_answer(panel)) == ("Why?", "New answer")
        assert not panel.query_one("#btw-error").display

        release.set()
        await old_finish
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        assert failures == []
        assert (shown_question(panel), shown_answer(panel)) == ("Why?", "New answer")
        assert not panel.query_one("#btw-error").display
        await assert_app_handles_messages(app)


async def test_card_leaving_lets_every_finish_return_even_one_whose_answer_was_replaced(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Unmounting stops every update still running, not only the newest, so no earlier caller waits on an old parse."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(80, 24)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        panel.begin("old", "Old question")
        entered = asyncio.Event()
        show_text = BtwAnswer.show_text

        async def hold_old_parse(reply: BtwAnswer, text: str) -> None:
            if text != "Old answer":
                await show_text(reply, text)
                return
            entered.set()
            await asyncio.Event().wait()

        monkeypatch.setattr(BtwAnswer, "show_text", hold_old_parse)
        old_finish = asyncio.create_task(panel.finish("old", "Old answer"))
        await wait_for(entered.is_set, pilot=pilot)
        panel.begin("next", "New question")
        await wait_for(lambda: shown_question(panel) == "New question", pilot=pilot)

        panel.on_unmount()

        await asyncio.wait_for(old_finish, timeout=5)
        assert old_finish.exception() is None


async def test_closing_the_card_lets_every_finish_return_and_empties_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Closing by its button stops every update still parsing, a replaced one included, as leaving does."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(80, 24)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        entered: list[str] = []

        async def hold_parse(_reply: BtwAnswer, text: str) -> None:
            entered.append(text)
            await asyncio.Event().wait()

        monkeypatch.setattr(BtwAnswer, "show_text", hold_parse)
        panel.begin("old", "Old question")
        old_finish = asyncio.create_task(panel.finish("old", "Old answer"))
        await wait_for(lambda: entered == ["Old answer"], pilot=pilot)
        panel.begin("next", "New question")
        new_finish = asyncio.create_task(panel.finish("next", "New answer"))
        await wait_for(lambda: entered == ["Old answer", "New answer"], pilot=pilot)

        await click_when_settled(pilot, "#btw-close")

        _done, waiting = await asyncio.wait({old_finish, new_finish}, timeout=5)
        assert not waiting
        assert not any(task.cancelled() or task.exception() for task in (old_finish, new_finish))
        await wait_for(
            lambda: not panel.display and not panel.query(BtwQuestion) and not panel.query(BtwAnswer), pilot=pilot
        )


@pytest.mark.parametrize("update", ["finish", "show_record"])
async def test_closing_before_an_update_starts_lets_its_caller_return(tmp_path: Path, update: str) -> None:
    """The card cancelling an update it has only queued ends the caller's wait as well: no cancellation reaches it."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(80, 24)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        panel.begin("queued", "Why?")
        await wait_for(lambda: shown_question(panel) == "Why?", pilot=pilot)
        if update == "finish":
            caller = asyncio.create_task(panel.finish("queued", "Answer"))
        else:
            entry = SideQuestionEntry("2026-11-10T10:00:00+00:00", "Why?", "Answer")
            caller = asyncio.create_task(panel.show_record("queued", entry))
        # One turn: the caller queues the update and waits on it, which has not run yet.
        await asyncio.sleep(0)
        assert not caller.done()

        panel.close_question()

        _done, waiting = await asyncio.wait({caller}, timeout=5)
        assert not waiting
        assert not caller.cancelled() and caller.exception() is None
        await wait_for(
            lambda: not panel.display and not panel.query(BtwQuestion) and not panel.query(BtwAnswer), pilot=pilot
        )


async def test_closing_while_an_answer_is_mounted_lets_its_finish_return(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Closing while the page still mounts the answer stops that update too; the card is left empty and works on."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(80, 24)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        panel.begin("mounting", "Why?")
        await wait_for(lambda: shown_question(panel) == "Why?", pilot=pilot)
        entered, release = asyncio.Event(), asyncio.Event()
        mount = BtwPage.mount

        def held_mount(page: BtwPage, *widgets: Widget, **options):
            mounted = mount(page, *widgets, **options)
            if not any(isinstance(widget, BtwAnswer) for widget in widgets):
                return mounted

            async def held() -> None:
                entered.set()
                await release.wait()
                await mounted

            return held()

        with monkeypatch.context() as patch:
            patch.setattr(BtwPage, "mount", held_mount)
            finish = asyncio.create_task(panel.finish("mounting", "Answer"))
            await wait_for(entered.is_set, pilot=pilot)

            panel.close_question()

            # The mount is still held: the caller no longer waits on it.
            _done, waiting = await asyncio.wait({finish}, timeout=5)
            assert not waiting
            assert not finish.cancelled() and finish.exception() is None
            release.set()
            await wait_for(
                lambda: not panel.display and not panel.query(BtwQuestion) and not panel.query(BtwAnswer), pilot=pilot
            )
        panel.begin("next", "Next?")
        await panel.finish("next", "Next answer")
        await wait_for(lambda: (shown_question(panel), shown_answer(panel)) == ("Next?", "Next answer"), pilot=pilot)
        assert len(panel.query(BtwAnswer)) == 1


async def test_closing_while_a_failed_answer_is_taken_away_lets_its_finish_return(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The card closing stops the update in its cleanup too: whoever waits on it returns, not cancelled."""
    import chrys.app.tui.widgets.btw as btw_module

    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(80, 24)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        panel.begin("failing", "Why?")
        cleanup, release = asyncio.Event(), asyncio.Event()

        async def failing_parse(_reply: BtwAnswer, _text: str) -> None:
            raise ValueError("parse failed")

        remove = btw_module.remove_all_shielded

        async def held_removal(messages) -> None:
            if any(isinstance(message, BtwAnswer) for message in messages):
                cleanup.set()
                await release.wait()
            await remove(messages)

        monkeypatch.setattr(BtwAnswer, "show_text", failing_parse)
        monkeypatch.setattr(btw_module, "remove_all_shielded", held_removal)
        finish = asyncio.create_task(panel.finish("failing", "Answer"))
        await wait_for(cleanup.is_set, pilot=pilot)

        panel.close_question()
        release.set()

        _done, waiting = await asyncio.wait({finish}, timeout=5)
        assert not waiting
        assert not finish.cancelled() and finish.exception() is None
        await wait_for(
            lambda: not panel.display and not panel.query(BtwQuestion) and not panel.query(BtwAnswer), pilot=pilot
        )


@pytest.mark.parametrize("size", [(60, 32), (80, 32)])
@pytest.mark.parametrize("outcome", ["waiting", "failed", "answer", "record"])
@pytest.mark.parametrize("long_question", [False, True])
async def test_wrapped_chinese_question_reveals_output_after_layout_settles(
    tmp_path: Path, size: tuple[int, int], outcome: str, long_question: bool
) -> None:
    app = make_chrys_app(tmp_path, settings=Settings(locale="zh-Hans"))
    initial_size = (size[0] + 20, size[1]) if outcome == "failed" else size
    async with app.run_test(size=initial_size) as pilot:
        panel = app.screen.query_one(BtwPanel)
        page = panel.query_one(BtwPage)
        question = "请结合仓库中的类型声明解释这个问题以及它的使用方式。" * (12 if long_question else 1)
        if outcome == "record":
            await panel.show_record("shown", SideQuestionEntry("2026-11-10T10:00:00+00:00", question, "完整回答。"))
        else:
            panel.begin("shown", question)
            await wait_for(
                lambda: shown_question(panel) == question and screen_is_settled(app, app.screen), pilot=pilot
            )
            if outcome == "failed":
                # The notice lands on the geometry a resize leaves, as it would after one.
                await resize_when_settled(pilot, *size)
                panel.fail("shown")
            elif outcome == "answer":
                await panel.finish("shown", "完整回答。")
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        target = panel.query_one(
            BtwThinking if outcome == "waiting" else "#btw-error" if outcome == "failed" else BtwAnswer
        )
        if outcome == "waiting":
            # The interim row keeps reveal's anchoring: its first row stays in view.
            assert _in_view(page, target), (page.scroll_y, target.virtual_region, page.scrollable_content_region)
            assert (page.scroll_y > 0) == long_question
        else:
            # Terminal content lands on its own end, wherever its reader was.
            assert target.display
            assert _lands_on_its_bottom(page, target)


async def test_a_repeated_completion_shows_one_answer(tmp_path: Path) -> None:
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(80, 24)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        panel.begin("same", "Why?")
        await panel.finish("same", "First completion")
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        # Text selected in the first answer goes with it: nothing left on the page to quote.
        app.screen.selections = {panel.query_one(BtwAnswer).query_one(VirtualizedMarkdown): Selection(None, None)}
        await panel.finish("same", "Second completion")
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        assert [answer.text for answer in panel.query(BtwAnswer) if not answer._pruning] == ["Second completion"]
        assert shown_question(panel) == "Why?"
        assert not app.screen.selections


async def test_card_leaving_mid_parse_lets_its_finish_return(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """The card cancels its own work as it unmounts; whoever awaited it just stops waiting.

    Calls the unmount handler itself: the contract under test is that cancellation, which a real removal
    reaches only through the screen's teardown.
    """
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(80, 24)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        panel.begin("leaving", "Why?")
        await wait_for(lambda: shown_question(panel) == "Why?", pilot=pilot)
        entered = asyncio.Event()

        async def hold_parse(_reply: BtwAnswer, _text: str) -> None:
            entered.set()
            await asyncio.Event().wait()

        monkeypatch.setattr(BtwAnswer, "show_text", hold_parse)
        finish = asyncio.create_task(panel.finish("leaving", "Answer"))
        await wait_for(entered.is_set, pilot=pilot)

        panel.on_unmount()

        await asyncio.wait_for(finish, timeout=5)
        assert finish.exception() is None


async def test_copying_the_answer_gives_it_as_written(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    copied: list[str] = []
    monkeypatch.setattr(
        "chrys.app.tui.widgets.chat.messages.copy_text_to_clipboards", lambda _app, text: copied.append(text)
    )
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(120, 44)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        written = "```make\nall:\n\t@echo ok\n```\n"
        await panel.show_record("tabs", SideQuestionEntry("2026-11-10T10:00:00+00:00", "How?", written))
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        answer = panel.query_one(BtwAnswer)
        await click_when_settled(pilot, answer.query_one(MessageCopyButton))
        await wait_for(lambda: bool(copied), pilot=pilot)
        assert copied == [written]
        # Shown made safe for the terminal: the tab is spaced out on the page.
        assert "\t" not in answer.text


@pytest.mark.parametrize("outcome", ["answer", "failed"])
async def test_what_lands_after_the_reader_scrolled_up_pulls_the_page_to_its_bottom(
    tmp_path: Path, outcome: str
) -> None:
    """Scrolled back up to the question while it waited, the landing still reaches the page's bottom once."""
    app = make_chrys_app(tmp_path, settings=Settings(locale="zh-Hans"))
    async with app.run_test(size=(80, 24)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        page = panel.query_one(BtwPage)
        question = "请结合仓库中的类型声明解释这个问题以及它的使用方式。" * 12
        panel.begin("waiting", question)
        await wait_for(lambda: page.scroll_y > 0 and screen_is_settled(app, app.screen), pilot=pilot)
        page.scroll_to(y=0, animate=False)
        await wait_for(lambda: page.scroll_y == 0 and screen_is_settled(app, app.screen), pilot=pilot)

        if outcome == "answer":
            await panel.finish("waiting", "完整回答。")
        else:
            panel.fail("waiting")

        target = panel.query_one(BtwAnswer if outcome == "answer" else "#btw-error")
        # The landing shows the target's end, even after the reader scrolled up.
        await wait_for(
            lambda: target.display and _lands_on_its_bottom(page, target) and page.scroll_y > 0,
            pilot=pilot,
            description="the landing shows the target's end at the page's bottom",
        )
        # One-shot: scrolling away afterwards is the reader's own.
        page.scroll_to(y=0, animate=False)
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        assert page.scroll_y == 0


async def test_terminal_content_lands_on_the_newest_rounds_end(tmp_path: Path) -> None:
    """Answers, notices and reopened threads land on their own end, once, wherever the reader was."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(80, 24)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        page = panel.query_one(BtwPage)
        tall = "\n\n".join(f"Paragraph {index} of a tall turn." for index in range(30))
        entries = (
            SideQuestionEntry("2026-11-10T10:00:00+00:00", "First?", tall, "t-1"),
            SideQuestionEntry("2026-11-11T10:00:00+00:00", "Second?", "A short second answer.", "t-1"),
        )
        await panel.show_thread("shown", entries, "t-1")
        await wait_for(
            lambda: (
                screen_is_settled(app, app.screen)
                and page.max_scroll_y > 0
                and _lands_on_its_bottom(page, panel.query(BtwAnswer)[-1])
            ),
            pilot=pilot,
            description="the reopened thread lands on its newest round's end",
        )

        # The reader scrolled back up; a follow-up round's answer still lands on its end.
        page.scroll_to(y=0, animate=False)
        await wait_for(lambda: page.scroll_y == 0 and screen_is_settled(app, app.screen), pilot=pilot)
        panel.begin("round", "Third?", thread_id="t-1", append=True)
        await panel.finish("round", f"A third answer.\n\n{tall}")
        await wait_for(
            lambda: _lands_on_its_bottom(page, panel.query(BtwAnswer)[-1]) and page.scroll_y > 0,
            pilot=pilot,
            description="the landed answer fills the page's bottom",
        )
        # One-shot: the reader who scrolls away afterwards keeps their place.
        page.scroll_to(y=0, animate=False)
        await wait_for(lambda: page.scroll_y == 0 and screen_is_settled(app, app.screen), pilot=pilot)

        # A landing notice is terminal content too: it lands on its own end.
        panel.begin("again", "Fourth?", thread_id="t-1", append=True)
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        panel.fail("again")
        notice = panel.query_one("#btw-error", Static)
        await wait_for(
            lambda: _lands_on_its_bottom(page, notice) and page.scroll_y > 0,
            pilot=pilot,
            description="the landing notice fills the page's bottom",
        )


async def test_labels_switched_to_a_wider_language_paint_whole(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Opened in Chinese, the labels are two cells wide; in English each takes its own width, painted whole."""
    monkeypatch.setattr(tui_i18n, "persist_locale", lambda _locale: None)
    app = make_chrys_app(tmp_path, settings=Settings(locale="zh-Hans"))
    async with app.run_test(size=(80, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        await panel.show_record("shown", SideQuestionEntry("2026-11-10T10:00:00+00:00", "为什么?", "因为。"))
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        # The record lands on its answer's end; this test paints both headers, so read from the top.
        panel.query_one(BtwPage).scroll_home(animate=False)
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        # Chinese first, so the switch below is a real one.
        assert rich_plain(panel.query_one(BtwQuestion).query_one(".message-header", Static).render()) == "问题"

        app.locale_controller.switch_locale("en")

        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        rows = [strip.text for strip in app.screen._compositor.render_strips()]
        for message, label in [(panel.query_one(BtwQuestion), "Question"), (panel.query_one(BtwAnswer), "Answer")]:
            assert rows[message.region.y].split("█", 1)[1].split()[:2] == [label, "Copy"]


@pytest.mark.parametrize(
    ("size", "locale", "position", "labels"),
    [
        ((76, 30), "en", (0, 1), ["Question", "Copy"]),
        ((80, 30), "en", (122, 456), ["Question", "Copy"]),
        ((80, 30), "zh-Hans", (122, 456), ["问题", "复制"]),
        ((60, 30), "zh-Hans", (0, 1), ["问题", "复制"]),
    ],
)
async def test_the_question_header_paints_whole_under_the_controls(
    tmp_path: Path, size: tuple[int, int], locale: str, position: tuple[int, int], labels: list[str]
) -> None:
    """The controls sit at the right of the row above the question's header, which keeps its whole row."""
    app = make_chrys_app(tmp_path, settings=Settings(locale=locale))
    async with app.run_test(size=size) as pilot:
        panel = app.screen.query_one(BtwPanel)
        await panel.show_record("shown", SideQuestionEntry("2026-11-10T10:00:00+00:00", "Why?", "Because."))
        panel.set_history_position(*position, "2026-11-10T10:00:00+00:00")
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        # The record lands on its answer's end; this test paints the question's header, so read from the top.
        panel.query_one(BtwPage).scroll_home(animate=False)
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        strips = app.screen._compositor.render_strips()
        y = panel.query_one(BtwQuestion).region.y
        assert strips[y].text.split("█", 1)[1].split()[:2] == labels
        assert CLOSE_GLYPH not in strips[y].text
        assert f"{position[0] + 1}/{position[1]}" in strips[y - 1].text
        assert CLOSE_GLYPH in strips[y - 1].text


@pytest.mark.parametrize(("height", "draft_lines"), [(12, 1), (18, 7)])
async def test_a_card_of_one_row_gives_up_the_blank_row_and_keeps_its_controls(
    tmp_path: Path, height: int, draft_lines: int
) -> None:
    """A short terminal, or a tall draft, leaves the card one row inside its border: the row under the title goes,
    the controls stay."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(80, height)) as pilot:
        app.screen.query_one("#chat-input", TextArea).load_text("\n".join(["draft"] * draft_lines))
        panel = app.screen.query_one(BtwPanel)
        page = panel.query_one(BtwPage)
        close = panel.query_one("#btw-close", Button)
        await panel.show_record("shown", SideQuestionEntry("2026-11-10T10:00:00+00:00", "Why?", "Because."))
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        assert panel.region.height == 3
        assert close.region.y == page.region.y == panel.region.y + 1
        assert app.screen.get_widget_at(close.region.x + 1, close.region.y)[0] is close
        row = app.screen._compositor.render_strips()[close.region.y].text
        # Too short to show the question over its answer, the card brings the answer's text in, beside the controls.
        assert row.split("█", 1)[1].split()[0] == "Because."
        assert CLOSE_GLYPH in row

        await resize_when_settled(pilot, 80, height + 12)
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        assert panel.region.height >= 4
        assert close.region.y == panel.region.y + 1
        assert page.region.y == panel.region.y + 2

        await resize_when_settled(pilot, 80, height)
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        assert close.region.y == page.region.y == panel.region.y + 1
        await click_when_settled(pilot, close)
        await wait_for(lambda: not panel.display, pilot=pilot, description="close works on a card of one row")


@pytest.mark.parametrize("move_on", ["ask", "notice"])
async def test_the_pager_shows_only_while_the_card_shows_a_saved_record(tmp_path: Path, move_on: str) -> None:
    """A question still on its way, or a notice, is no saved record: no pager, only the close button."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        pager = [panel.query_one(selector) for selector in ("#btw-previous", "#btw-position", "#btw-next")]
        close = panel.query_one("#btw-close", Button)
        await panel.show_record("shown", SideQuestionEntry("2026-11-10T10:00:00+00:00", "Why?", "Because."))
        panel.set_history_position(0, 1, "2026-11-10T10:00:00+00:00")
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        assert all(widget.region.width for widget in pager)
        assert "‹ 1/1 ›" in app.screen._compositor.render_strips()[close.region.y].text  # noqa: RUF001 - navigation glyph

        if move_on == "ask":
            panel.begin("next", "And then?")
        else:
            panel.show_history_notice("next", loading=True, reveal=False)
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        assert not any(widget.region.width for widget in pager)
        row = app.screen._compositor.render_strips()[close.region.y].text
        assert "0/0" not in row and "‹" not in row  # noqa: RUF001 - navigation glyph
        assert CLOSE_GLYPH in row

        panel.set_history_position(1, 2, "2026-11-10T11:00:00+00:00")
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        assert "‹ 2/2 ›" in app.screen._compositor.render_strips()[close.region.y].text  # noqa: RUF001 - navigation glyph


@pytest.mark.parametrize("outcome", ["answer", "failed"])
@pytest.mark.parametrize("lines", [4, 5, 6, 7, 8])
async def test_what_lands_under_a_long_question_shows_its_text_without_a_jump(
    tmp_path: Path, outcome: str, lines: int
) -> None:
    """The page moves straight down to what landed, never back to its top on the way, and its text shows."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        page = panel.query_one(BtwPage)
        panel.begin("long", "\n".join(f"question line {index}" for index in range(lines)))
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        waited_at = page.scroll_y
        painted: list[float] = []
        watch_scroll_y = page.watch_scroll_y

        def record(old: float, new: float) -> None:
            painted.append(new)
            watch_scroll_y(old, new)

        monkeypatch_target = page
        monkeypatch_target.watch_scroll_y = record  # type: ignore[method-assign]
        if outcome == "answer":
            await panel.finish("long", "the answer text")
            landed = "the answer text"
        else:
            panel.fail("long")
            landed = rich_plain(panel.query_one("#btw-error", Static).render()).split()[0]
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)

        assert all(position >= waited_at for position in painted), (waited_at, painted)
        assert landed in _shown_rows(app, page)


async def test_tab_reaches_the_card_controls_and_clicking_its_text_hands_typing_to_the_composer(
    tmp_path: Path,
) -> None:
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 24)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        await panel.show_record("shown", SideQuestionEntry("2026-11-10T10:00:00+00:00", "Why?", "Because."))
        panel.set_history_position(0, 1, "2026-11-10T10:00:00+00:00")
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        page = panel.query_one(BtwPage)
        close = panel.query_one("#btw-close", Button)
        composer = panel.query_one(BtwFollowUpInput)

        visited: list[Widget | None] = []
        for _ in range(len(app.screen.focus_chain) + 1):
            await pilot.press("tab")
            visited.append(app.focused)
            if app.focused is close:
                break
        assert close in visited
        # The page is a stop, to scroll it from the keyboard; its text is not.
        assert page in visited
        assert not [widget for widget in visited if widget is not None and page in widget.ancestors]

        await click_when_settled(pilot, panel.query_one(BtwAnswer).query_one(VirtualizedMarkdown), offset=(1, 0))
        await wait_for(
            lambda: app.focused is composer,
            pilot=pilot,
            description="clicking the card's text hands typing to its composer",
        )


async def test_focus_composer_hands_the_keyboard_to_the_cards_input(tmp_path: Path) -> None:
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 24)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        composer = panel.query_one(BtwFollowUpInput)

        panel.begin("focus", "Why?")

        # Widget.focus() lands on the next pump: the hand-off is awaited, not assumed.
        assert panel.focus_composer() is True
        await wait_for(lambda: app.focused is composer, pilot=pilot, description="the composer takes the keyboard")


async def test_focus_composer_leaves_a_hidden_card_alone(tmp_path: Path) -> None:
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 24)):
        panel = app.screen.query_one(BtwPanel)

        assert panel.focus_composer() is False


async def test_focus_composer_leaves_a_disabled_composer_alone(tmp_path: Path) -> None:
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 24)) as _pilot:
        panel = app.screen.query_one(BtwPanel)
        composer = panel.query_one(BtwFollowUpInput)
        panel.begin("focus", "Why?")
        panel.set_composer_enabled(False)

        assert panel.focus_composer() is False
        assert app.focused is not composer


async def test_the_card_and_chat_subtrees_stay_disjoint(tmp_path: Path) -> None:
    """The focus guard routes by these subtrees: a layout that nests one in the other breaks it."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 24)):
        chat = app.screen.query_one(ChatPanel)
        panel = app.screen.query_one(BtwPanel)
        page = panel.query_one(BtwPage)

        assert panel not in chat.walk_children(with_self=True)
        assert chat not in panel.walk_children(with_self=True)
        assert any(node is panel for node in page.ancestors_with_self)
        assert not any(isinstance(node, ChatPanel) for node in page.ancestors_with_self)


@pytest.mark.parametrize("position", [(None, 0), (0, 1), (122, 456)])
async def test_a_card_of_one_row_keeps_its_text_clear_of_the_controls(
    tmp_path: Path, position: tuple[int | None, int]
) -> None:
    """Every line of a card one row tall passes that row: none of it may sit under the controls, however wide."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(80, 12)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        page = panel.query_one(BtwPage)
        controls = panel.query_one("#btw-history-controls")
        answer = " ".join(f"word{index}" for index in range(40))
        await panel.show_record("shown", SideQuestionEntry("2026-11-10T10:00:00+00:00", "Why?", answer))
        panel.set_history_position(*position, "2026-11-10T10:00:00+00:00")
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        assert panel.has_class("-cramped")
        assert page.content_region.right <= controls.region.x
        # The page's scrollbar still shows, beside them.
        assert page.show_vertical_scrollbar
        assert page.vertical_scrollbar.region.right == controls.region.x
        # Each word shows whole at some scroll position.
        seen = ""
        for y in range(int(page.max_scroll_y) + 1):
            page.scroll_to(y=y, animate=False)
            await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
            seen += app.screen._compositor.render_strips()[page.region.y].text + "\n"
        assert all(f"word{index}" in seen for index in range(40))

        # Grown, the controls take the row above the page again and the text takes the card's width.
        await resize_when_settled(pilot, 80, 30)
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        assert not panel.has_class("-cramped")
        assert page.region.y == controls.region.bottom
        assert page.content_region.right > controls.region.x
        # And shrunk back, clear of them again.
        await resize_when_settled(pilot, 80, 12)
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        assert panel.has_class("-cramped")
        assert page.content_region.right <= controls.region.x


@pytest.mark.parametrize("focus_target", ["composer", "page"])
async def test_page_keys_scroll_the_side_card_while_it_has_focus(tmp_path: Path, focus_target: str) -> None:
    """PageUp, PageDown and Ctrl+End scroll the card — not the main chat — while focus is inside the card."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        chat = app.screen.query_one(ChatPanel)
        panel = app.screen.query_one(BtwPanel)
        page = panel.query_one(BtwPage)
        composer = panel.query_one(BtwFollowUpInput)

        for index in range(25):
            await chat.add_user_message(f"chat line {index}\n" * 3)
        await wait_for(lambda: chat.max_scroll_y > 0 and screen_is_settled(app, app.screen), pilot=pilot)
        chat.scroll_end(animate=False)

        answer = "\n\n".join(f"side line {index}" for index in range(40))
        await panel.show_record("shown", SideQuestionEntry("2026-11-10T10:00:00+00:00", "Why?", answer))
        await wait_for(
            lambda: page.max_scroll_y > 0 and page.scroll_y > 0 and screen_is_settled(app, app.screen),
            pilot=pilot,
            description="side card overflows and lands near bottom",
        )

        if focus_target == "composer":
            assert panel.focus_composer() is True
            await wait_for(lambda: app.focused is composer, pilot=pilot)
        else:
            page.focus()
            await wait_for(lambda: app.focused is page, pilot=pilot)

        chat_y = chat.scroll_y
        card_y = page.scroll_y
        await pilot.press("pageup")
        await wait_for(lambda: page.scroll_y < card_y, pilot=pilot, description="PageUp scrolled the side card")
        assert chat.scroll_y == chat_y

        after_up = page.scroll_y
        await pilot.press("pagedown")
        await wait_for(lambda: page.scroll_y > after_up, pilot=pilot, description="PageDown scrolled the side card")
        assert chat.scroll_y == chat_y

        page.scroll_home(animate=False)
        await wait_for(lambda: page.scroll_y == 0, pilot=pilot)
        await pilot.press("ctrl+end")
        await wait_for(
            lambda: page.scroll_y == page.max_scroll_y,
            pilot=pilot,
            description="Ctrl+End jumped the side card to the bottom",
        )
        assert chat.scroll_y == chat_y

        # Returning focus to the main input restores PageUp to the main chat.
        app.screen.query_one("#chat-input", TextArea).focus()
        await wait_for(lambda: app.focused is app.screen.query_one("#chat-input", TextArea), pilot=pilot)
        card_bottom = page.scroll_y
        await pilot.press("pageup")
        await wait_for(lambda: chat.scroll_y < chat_y, pilot=pilot, description="PageUp scrolled the main chat")
        assert page.scroll_y == card_bottom


async def test_page_keys_in_a_short_side_card_do_not_scroll_the_main_chat(tmp_path: Path) -> None:
    """When the focused card fits without scrolling, PageUp stays a no-op instead of scrolling the chat behind it."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 44)) as pilot:
        chat = app.screen.query_one(ChatPanel)
        panel = app.screen.query_one(BtwPanel)
        page = panel.query_one(BtwPage)
        composer = panel.query_one(BtwFollowUpInput)

        for index in range(25):
            await chat.add_user_message(f"chat line {index}\n" * 3)
        await wait_for(lambda: chat.max_scroll_y > 0 and screen_is_settled(app, app.screen), pilot=pilot)
        chat.scroll_end(animate=False)

        await panel.show_record("shown", SideQuestionEntry("2026-11-10T10:00:00+00:00", "Short?", "Yes."))
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        assert page.max_scroll_y == 0
        assert panel.focus_composer() is True
        await wait_for(lambda: app.focused is composer, pilot=pilot)

        chat_y = chat.scroll_y
        await pilot.press("pageup")
        await pilot.pause()
        assert chat.scroll_y == chat_y


async def test_multiline_follow_up_clear_and_queued_dequeue_do_not_cancel_reveal_scroll(tmp_path: Path) -> None:
    """Viewport growth clamping scroll_y (hiding #btw-queued or shrinking a multi-line composer) must not cancel reveal."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        page = panel.query_one(BtwPage)
        thinking = panel.query_one(BtwThinking)
        long_answer = "\n\n".join(f"Line {index}: long first answer body." for index in range(25))
        first = SideQuestionEntry("2026-11-10T10:00:00+00:00", "First?", long_answer, "t-1")
        await panel.show_thread("r1", (first,), "t-1")
        await wait_for(lambda: screen_is_settled(app, app.screen) and page.max_scroll_y > 0, pilot=pilot)

        # Simulate a queued note or multi-line composer shrinking the page, then clearing as Q2 starts.
        panel.show_queued_text("Queued line 1\nQueued line 2\nQueued line 3")
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        # Re-land on A1's bottom while the composer is tall/queued.
        page.pull_to_bottom(panel.query_one(BtwAnswer))
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)

        panel.set_composer_queued(False)
        panel.clear_composer_text()
        panel.begin("r2", "Follow-up after long answer?", thread_id="t-1", append=True)
        await wait_for(
            lambda: (
                screen_is_settled(app, app.screen) and page.scroll_y == page.max_scroll_y and _in_view(page, thinking)
            ),
            pilot=pilot,
            description="page scrolls to bottom for new follow-up despite composer shrinking",
        )
