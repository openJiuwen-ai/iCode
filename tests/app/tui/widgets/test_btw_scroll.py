# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for BtwPage immediate manual scrolling, auto-positioning handoff, and gesture GC protection."""

from __future__ import annotations

from collections.abc import Callable
from typing import TYPE_CHECKING

import pytest
from textual import events as textual_events
from textual.geometry import Offset
from textual.scrollbar import ScrollDown, ScrollTo, ScrollUp

from chrys.app.tui.support.gc_freeze import GcFreezeBlockReason
from chrys.app.tui.widgets.btw import BtwAnswer, BtwPage, BtwPanel, BtwQuestion
from chrys.app.tui.widgets.chat.panel import ChatPanel
from chrys.foundation.models.side_questions import SideQuestionEntry
from tests.app.tui.widgets._scroll_gc import install_fake_chat_panel_gc
from tests.support.pilot_barrier import screen_is_settled
from tests.support.tui_app_harness import make_chrys_app
from tests.support.waiting import wait_for

if TYPE_CHECKING:
    from pathlib import Path

    from chrys.app.tui.app import ChrysApp

_LONG_ANSWER = "\n\n".join(f"Side answer paragraph {index}: detailed explanation line." for index in range(45))


def _entry(question: str, answer: str = _LONG_ANSWER, *, thread_id: str = "t-1") -> SideQuestionEntry:
    return SideQuestionEntry("2026-11-10T10:00:00+00:00", question, answer, thread_id)


async def _open_scrollable_card(
    pilot: object, app: ChrysApp, *, request_id: str = "r-1", question: str = "Why?", answer: str = _LONG_ANSWER
) -> tuple[BtwPanel, BtwPage]:
    panel = app.screen.query_one(BtwPanel)
    page = panel.query_one(BtwPage)
    await panel.show_record(request_id, _entry(question, answer, thread_id=request_id))
    await wait_for(
        lambda: panel.display and page.max_scroll_y > 10 and screen_is_settled(app, app.screen),
        pilot=pilot,
        description="scrollable /btw card settled",
    )
    return panel, page


async def test_btw_scroll_to_applies_immediately_without_animation_and_stops_base_handler(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Vertical ScrollTo applies synchronously without animation, pauses GC first, and blocks Widget._on_scroll_to."""
    scroll_controller_module, fake_gc = install_fake_chat_panel_gc(monkeypatch)
    monkeypatch.setattr(scroll_controller_module, "_MANUAL_SCROLL_GC_RESUME_SECONDS", 0.01)

    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel, page = await _open_scrollable_card(pilot, app)
        page.scroll_to(y=0, animate=False, immediate=True)
        assert page.scroll_y == 0

        calls: list[tuple[float | None, float | None, object, object, bool]] = []
        original_scroll_to = page.scroll_to
        bubbled_scroll_to: list[ScrollTo] = []
        original_panel_post = panel.post_message

        def scroll_to_spy(x: float | None = None, y: float | None = None, **kwargs: object) -> None:
            calls.append((x, y, kwargs.get("animate"), kwargs.get("immediate"), fake_gc.enabled))
            original_scroll_to(x=x, y=y, **kwargs)  # type: ignore[arg-type]

        def panel_post_spy(msg: object) -> bool:
            if isinstance(msg, ScrollTo):
                bubbled_scroll_to.append(msg)
            return original_panel_post(msg)  # type: ignore[arg-type]

        monkeypatch.setattr(page, "scroll_to", scroll_to_spy)
        monkeypatch.setattr(panel, "post_message", panel_post_spy)

        message = ScrollTo(y=12, animate=True)
        await page._on_message(message)

        assert calls == [(None, 12, False, True, False)]
        assert bubbled_scroll_to == []
        assert page.scroll_y == 12
        assert fake_gc.enabled is False
        assert scroll_controller_module.scroll_gc_paused() is True

        await wait_for(
            lambda: not scroll_controller_module.scroll_gc_paused(),
            pilot=pilot,
            description="/btw scroll GC pause released after debounce",
        )
        assert fake_gc.enabled is True
        assert fake_gc.collect_generations == [0]


async def test_btw_scroll_to_applies_trailing_message_after_thumb_release(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A trailing ScrollTo delivered after ScrollBar clears grabbed still lands on the final coordinate."""
    scroll_controller_module, fake_gc = install_fake_chat_panel_gc(monkeypatch)
    monkeypatch.setattr(scroll_controller_module, "_MANUAL_SCROLL_GC_RESUME_SECONDS", 0.05)

    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        _panel, page = await _open_scrollable_card(pilot, app)
        page.scroll_to(y=0, animate=False, immediate=True)

        page.vertical_scrollbar.grabbed = Offset(0, 0)
        await pilot.pause()
        await page._on_message(ScrollTo(y=8, animate=True))
        assert page.scroll_y == 8
        assert fake_gc.enabled is False

        # Release thumb and immediately deliver the queued trailing ScrollTo within the debounce window.
        page.vertical_scrollbar.grabbed = None
        await page._on_message(ScrollTo(y=14, animate=True))
        assert page.scroll_y == 14
        assert fake_gc.enabled is False

        await wait_for(
            lambda: not scroll_controller_module.scroll_gc_paused(),
            pilot=pilot,
            description="trailing drag ScrollTo releases GC after debounce",
        )
        assert fake_gc.enabled is True
        assert fake_gc.collect_generations == [0]


async def test_btw_scrollbar_grab_holds_gc_without_debounce_until_release(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Holding the scrollbar thumb keeps cyclic GC paused without arming the debounce timer until release."""
    scroll_controller_module, fake_gc = install_fake_chat_panel_gc(monkeypatch)
    monkeypatch.setattr(scroll_controller_module, "_MANUAL_SCROLL_GC_RESUME_SECONDS", 0.01)

    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        _panel, page = await _open_scrollable_card(pilot, app)
        timers: list[object] = []
        real_set_timer = page.set_timer

        def set_timer_spy(delay: float, callback: Callable[[], None]) -> object:
            timer = real_set_timer(delay, callback)
            timers.append(timer)
            return timer

        monkeypatch.setattr(page, "set_timer", set_timer_spy)

        page.vertical_scrollbar.grabbed = Offset(0, 0)
        await pilot.pause()
        assert fake_gc.enabled is False
        assert scroll_controller_module.scroll_gc_paused() is True
        assert timers == []

        await page._on_message(ScrollTo(y=6, animate=True))
        await page._on_message(ScrollTo(y=10, animate=True))
        assert timers == []
        assert fake_gc.enabled is False

        page.vertical_scrollbar.grabbed = None
        await pilot.pause()
        assert len(timers) == 1

        await wait_for(
            lambda: not scroll_controller_module.scroll_gc_paused(),
            pilot=pilot,
            description="GC pause resumed after scrollbar release",
        )
        assert fake_gc.enabled is True
        assert fake_gc.collect_generations == [0]


async def test_btw_mouse_wheel_pauses_gc_before_scroll_and_cancels_pending_auto_positioning(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Vertical wheel input pauses GC before scrolling and drops pending reveal/bottom-pull callbacks."""
    scroll_controller_module, fake_gc = install_fake_chat_panel_gc(monkeypatch)
    monkeypatch.setattr(scroll_controller_module, "_MANUAL_SCROLL_GC_RESUME_SECONDS", 0.01)

    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel, page = await _open_scrollable_card(pilot, app)
        answer = panel.query_one(BtwAnswer)
        page.reveal(answer)
        page.pull_to_bottom(answer)

        gc_enabled_during_scroll: list[bool] = []
        original_scroll_up = page._scroll_up_for_pointer

        def scroll_up_spy(**kwargs: object) -> bool:
            gc_enabled_during_scroll.append(fake_gc.enabled)
            return original_scroll_up(**kwargs)  # type: ignore[arg-type]

        monkeypatch.setattr(page, "_scroll_up_for_pointer", scroll_up_spy)

        before_y = page.scroll_y
        await page._on_message(
            textual_events.MouseScrollUp(
                page, x=1, y=1, delta_x=0, delta_y=-1, button=0, shift=False, meta=False, ctrl=False
            )
        )

        assert gc_enabled_during_scroll == [False]
        assert page.scroll_y < before_y
        assert page._reveal_target is None
        assert page._reveal_row is None
        assert page._pull_target is None

        scrolled_y = page.scroll_y
        page.watch_virtual_size(page.virtual_size, page.virtual_size)
        await pilot.pause()
        assert page.scroll_y == scrolled_y

        await wait_for(
            lambda: not scroll_controller_module.scroll_gc_paused(),
            pilot=pilot,
            description="wheel scroll GC pause released",
        )
        assert fake_gc.enabled is True


async def test_btw_scroll_to_cancels_pending_auto_positioning_until_next_answer(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Manual drag cancels armed reveal/pull callbacks, while a newer answer can still land normally."""
    scroll_controller_module, _fake_gc = install_fake_chat_panel_gc(monkeypatch)
    monkeypatch.setattr(scroll_controller_module, "_MANUAL_SCROLL_GC_RESUME_SECONDS", 0.01)

    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel, page = await _open_scrollable_card(pilot, app)
        question = panel.query_one(BtwQuestion)
        answer = panel.query_one(BtwAnswer)
        page.reveal(question)
        page.pull_to_bottom(answer)

        await page._on_message(ScrollTo(y=3, animate=True))
        assert page.scroll_y == 3
        assert page._reveal_target is None
        assert page._reveal_row is None
        assert page._pull_target is None

        page.on_resize()
        page.watch_virtual_size(page.virtual_size, page.virtual_size)
        await pilot.pause()
        assert page.scroll_y == 3

        # A new follow-up answer still auto-positions to the newest content.
        panel.begin("r-2", "Follow-up?", thread_id="r-1", append=True)
        await panel.finish("r-2", "Follow-up answer.\n\n" + _LONG_ANSWER)
        await wait_for(
            lambda: screen_is_settled(app, app.screen) and page.scroll_y > 3,
            pilot=pilot,
            description="next round answer auto-positions",
        )
        assert page.scroll_y > 3


async def test_btw_programmatic_positioning_does_not_pause_gc(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Automatic reveal, bottom-pull, and record load never claim the manual-scroll GC pause."""
    scroll_controller_module, fake_gc = install_fake_chat_panel_gc(monkeypatch)

    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel, page = await _open_scrollable_card(pilot, app)
        panel.begin("r-live", "Another question?")
        await panel.finish("r-live", _LONG_ANSWER)
        await wait_for(
            lambda: screen_is_settled(app, app.screen) and page.scroll_y > 0,
            pilot=pilot,
            description="live answer landed programmatically",
        )

        assert fake_gc.disable_calls == 0
        assert scroll_controller_module.scroll_gc_paused() is False


async def test_btw_close_mid_grab_releases_gc_and_discards_queued_scroll_to(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Closing the card during an active thumb drag releases GC, mouse capture, and stale queued ScrollTo."""
    scroll_controller_module, fake_gc = install_fake_chat_panel_gc(monkeypatch)

    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel, page = await _open_scrollable_card(pilot, app)
        page.scroll_to(y=0, animate=False, immediate=True)

        page.vertical_scrollbar.grabbed = Offset(0, 0)
        await pilot.pause()
        assert scroll_controller_module.scroll_gc_paused() is True
        assert fake_gc.enabled is False
        assert app.screen.gc_freeze_block_reason() is GcFreezeBlockReason.SCROLL_GC_PAUSED

        # Queue drag, track-click, and wheel messages before closing: none may re-arm GC pause.
        timers_during_close: list[object] = []
        real_set_timer = page.set_timer

        def set_timer_spy(delay: float, callback: Callable[[], None]) -> object:
            timer = real_set_timer(delay, callback)
            timers_during_close.append(timer)
            return timer

        monkeypatch.setattr(page, "set_timer", set_timer_spy)
        page.post_message(ScrollTo(y=15, animate=True))
        page.post_message(ScrollDown())
        panel.close_question()
        await page._on_message(
            textual_events.MouseScrollDown(
                page, x=1, y=1, delta_x=0, delta_y=1, button=0, shift=False, meta=False, ctrl=False
            )
        )

        assert timers_during_close == []
        assert panel.display is False
        assert page.vertical_scrollbar.grabbed is None
        assert scroll_controller_module.scroll_gc_paused() is False
        assert fake_gc.enabled is True
        assert fake_gc.collect_generations == []
        assert app.screen.gc_freeze_block_reason() is not GcFreezeBlockReason.SCROLL_GC_PAUSED

        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        assert page.scroll_y == 0
        assert timers_during_close == []
        assert scroll_controller_module.scroll_gc_paused() is False
        assert fake_gc.enabled is True


async def test_btw_record_switch_releases_gc_and_discards_stale_scroll_to(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Switching records drops GC holds and stale queued ScrollTo from the previous record, then allows new drags."""
    scroll_controller_module, fake_gc = install_fake_chat_panel_gc(monkeypatch)
    monkeypatch.setattr(scroll_controller_module, "_MANUAL_SCROLL_GC_RESUME_SECONDS", 0.01)

    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel, page = await _open_scrollable_card(pilot, app, request_id="rec-1", question="First?")
        page.scroll_to(y=0, animate=False, immediate=True)

        page.vertical_scrollbar.grabbed = Offset(0, 0)
        await pilot.pause()
        assert scroll_controller_module.scroll_gc_paused() is True

        # Queue a ScrollTo for rec-1 before switching to rec-2.
        seen_scroll_ys: list[float | None] = []
        original_scroll_to = page.scroll_to

        def scroll_to_spy(x: float | None = None, y: float | None = None, **kwargs: object) -> None:
            seen_scroll_ys.append(y)
            original_scroll_to(x=x, y=y, **kwargs)  # type: ignore[arg-type]

        monkeypatch.setattr(page, "scroll_to", scroll_to_spy)
        page.post_message(ScrollTo(y=2, animate=True))
        await panel.show_record("rec-2", _entry("Second?", _LONG_ANSWER, thread_id="rec-2"))
        await wait_for(
            lambda: screen_is_settled(app, app.screen) and page.scroll_y > 20,
            pilot=pilot,
            description="second record settled away from top without stale rec-1 scroll",
        )

        assert 2 not in seen_scroll_ys
        assert page.vertical_scrollbar.grabbed is None
        assert scroll_controller_module.scroll_gc_paused() is False
        assert fake_gc.enabled is True

        # Subsequent drags on rec-2 still apply immediately.
        await page._on_message(ScrollTo(y=5, animate=True))
        assert page.scroll_y == 5
        assert scroll_controller_module.scroll_gc_paused() is True

        await wait_for(
            lambda: not scroll_controller_module.scroll_gc_paused(),
            pilot=pilot,
            description="rec-2 manual scroll GC pause released",
        )


async def test_btw_shared_gc_ownership_with_chat_panel(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Closing /btw while ChatPanel also holds the shared GC pause keeps GC paused until ChatPanel releases."""
    scroll_controller_module, fake_gc = install_fake_chat_panel_gc(monkeypatch)

    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        chat = app.screen.query_one(ChatPanel)
        panel, page = await _open_scrollable_card(pilot, app)

        chat._scroll_controller.on_scrollbar_grab()
        page.vertical_scrollbar.grabbed = Offset(0, 0)
        await pilot.pause()
        assert fake_gc.disable_calls == 1
        assert scroll_controller_module.scroll_gc_paused() is True

        panel.close_question()
        assert scroll_controller_module.scroll_gc_paused() is True
        assert fake_gc.enabled is False

        chat._scroll_controller.stop()
        assert scroll_controller_module.scroll_gc_paused() is False
        assert fake_gc.enabled is True


async def test_btw_track_clicks_unmount_and_short_card_boundaries(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Track clicks page immediately with GC pause; unmount releases cleanly; short cards do not pause GC."""
    scroll_controller_module, fake_gc = install_fake_chat_panel_gc(monkeypatch)
    monkeypatch.setattr(scroll_controller_module, "_MANUAL_SCROLL_GC_RESUME_SECONDS", 0.01)

    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 44)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        page = panel.query_one(BtwPage)

        # Short non-scrollable card must not claim GC pause on wheel or ScrollTo.
        await panel.show_record("short", _entry("Short?", "Yes.", thread_id="short"))
        await wait_for(
            lambda: panel.display and page.max_scroll_y == 0 and screen_is_settled(app, app.screen),
            pilot=pilot,
            description="short card settled",
        )
        await page._on_message(
            textual_events.MouseScrollDown(
                page, x=1, y=1, delta_x=0, delta_y=1, button=0, shift=False, meta=False, ctrl=False
            )
        )
        await page._on_message(ScrollTo(y=5, animate=True))
        assert fake_gc.disable_calls == 0
        assert scroll_controller_module.scroll_gc_paused() is False

        # Scrollable card: track clicks page immediately without animation and pause GC.
        await _open_scrollable_card(pilot, app, request_id="long")
        base_page_calls: list[str] = []
        monkeypatch.setattr(page, "scroll_page_up", lambda **_kwargs: base_page_calls.append("up"))
        monkeypatch.setattr(page, "scroll_page_down", lambda **_kwargs: base_page_calls.append("down"))

        start_y = page.scroll_y
        await page._on_message(ScrollUp())
        assert page.scroll_y < start_y
        assert base_page_calls == []
        assert scroll_controller_module.scroll_gc_paused() is True

        after_up_y = page.scroll_y
        await page._on_message(ScrollDown())
        assert page.scroll_y > after_up_y
        assert base_page_calls == []

        # Unmount releases any active hold and drops auto-positioning refs without running gc.collect.
        answer = panel.query_one(BtwAnswer)
        page.reveal(answer)
        page.pull_to_bottom(answer)
        fake_gc.collect_generations.clear()
        page.on_unmount()
        assert page._reveal_target is None
        assert page._reveal_row is None
        assert page._pull_target is None
        assert scroll_controller_module.scroll_gc_paused() is False
        assert fake_gc.enabled is True
        assert fake_gc.collect_generations == []


async def test_btw_focused_page_keyboard_scroll_actions_cancel_auto_positioning_and_pause_gc(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """When BtwPage has focus, Up/Down/Home/End scroll immediately without animation, drop pull/reveal, and pause GC."""
    scroll_controller_module, fake_gc = install_fake_chat_panel_gc(monkeypatch)
    monkeypatch.setattr(scroll_controller_module, "_MANUAL_SCROLL_GC_RESUME_SECONDS", 0.05)

    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel, page = await _open_scrollable_card(pilot, app)
        page.scroll_to(y=10, animate=False, immediate=True)
        page.focus()
        await wait_for(lambda: app.focused is page, pilot=pilot, description="BtwPage focused")

        scroll_calls: list[tuple[float | None, object, object, bool]] = []
        original_scroll_to = page.scroll_to

        def scroll_to_spy(x: float | None = None, y: float | None = None, **kwargs: object) -> None:
            scroll_calls.append((y, kwargs.get("animate"), kwargs.get("immediate"), fake_gc.enabled))
            original_scroll_to(x=x, y=y, **kwargs)  # type: ignore[arg-type]

        monkeypatch.setattr(page, "scroll_to", scroll_to_spy)

        answer = panel.query_one(BtwAnswer)
        page.reveal(answer)
        page.pull_to_bottom(answer)

        # Trigger action_scroll_up before the armed call_later callbacks run: pull/reveal must be cancelled.
        page.action_scroll_up()
        assert page.scroll_y == 9
        assert page._reveal_target is None
        assert page._reveal_row is None
        assert page._pull_target is None

        await pilot.pause()
        assert page.scroll_y == 9

        await pilot.press("down")
        assert page.scroll_y == 10

        await pilot.press("home")
        assert page.scroll_y == 0

        await pilot.press("end")
        assert page.scroll_y == page.max_scroll_y

        assert scroll_calls == [
            (9, False, True, False),
            (10, False, True, False),
            (0, False, True, False),
            (page.max_scroll_y, False, True, False),
        ]

        await wait_for(
            lambda: not scroll_controller_module.scroll_gc_paused(),
            pilot=pilot,
            description="keyboard scroll GC pause released",
        )
        assert fake_gc.enabled is True


async def test_btw_ancestor_column_hidden_blocks_manual_scroll_gc_pause(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Hiding an ancestor container (#chat-column) immediately blocks manual scroll updates and GC holds."""
    scroll_controller_module, fake_gc = install_fake_chat_panel_gc(monkeypatch)

    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel, page = await _open_scrollable_card(pilot, app)
        page.scroll_to(y=0, animate=False, immediate=True)

        # Simulate mode switch (workflow/dashboard/shell) hiding #chat-column while BtwPanel.display stays True.
        app.screen.query_one("#chat-column").display = False
        assert panel.display is True

        await page._on_message(ScrollTo(y=10, animate=True))
        await page._on_message(ScrollDown())
        assert page.scroll_y == 0

        await page._on_message(
            textual_events.MouseScrollDown(
                page, x=1, y=1, delta_x=0, delta_y=1, button=0, shift=False, meta=False, ctrl=False
            )
        )

        assert fake_gc.disable_calls == 0
        assert scroll_controller_module.scroll_gc_paused() is False
