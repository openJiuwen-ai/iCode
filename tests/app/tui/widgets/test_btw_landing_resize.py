# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Terminal /btw landings survive viewport sizing until the reader takes over."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest
from textual.scrollbar import ScrollTo

from chrys.app.tui.widgets.btw import BtwAnswer, BtwPage, BtwPanel, BtwQuestion
from chrys.foundation.models.side_questions import SideQuestionEntry
from tests.support.pilot_barrier import screen_is_settled
from tests.support.tui_app_harness import make_chrys_app
from tests.support.tui_helpers import resize_when_settled
from tests.support.waiting import wait_for

if TYPE_CHECKING:
    from pathlib import Path


def _at_answer_end(page: BtwPage, answer: BtwAnswer) -> bool:
    return page.scroll_y == min(
        max(answer.virtual_region.bottom - page.scrollable_content_region.height, 0), page.max_scroll_y
    )


@pytest.mark.parametrize("manual", [False, True], ids=["direct-scroll", "scrollbar"])
async def test_viewport_resize_preserves_landing_until_reader_scrolls_away(tmp_path: Path, manual: bool) -> None:
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        page = panel.query_one(BtwPage)
        await panel.show_record(
            "side", SideQuestionEntry("2026-12-10T00:00:00+00:00", "Why?", "\n\n".join(["Long answer."] * 40), "side")
        )
        answer = panel.query_one(BtwAnswer)
        await wait_for(
            lambda: screen_is_settled(app, app.screen) and page.max_scroll_y > 10 and _at_answer_end(page, answer),
            pilot=pilot,
            description="terminal answer initially landed",
        )
        previous_height = page.scrollable_content_region.height
        await resize_when_settled(pilot, 100, 40)
        await wait_for(
            lambda: (
                screen_is_settled(app, app.screen)
                and page.scrollable_content_region.height > previous_height
                and _at_answer_end(page, answer)
            ),
            pilot=pilot,
            description="landing corrected for the larger viewport",
        )

        if manual:
            page.post_message(ScrollTo(y=0))
        else:
            page.scroll_to(y=0, animate=False, immediate=True)
        await wait_for(lambda: page.scroll_y == 0, pilot=pilot, description="reader scrolled away")
        assert page._pull_target is None
        await resize_when_settled(pilot, 100, 34)
        await wait_for(lambda: screen_is_settled(app, app.screen), pilot=pilot)
        assert page.scroll_y == 0


async def test_new_reveal_replaces_terminal_landing(tmp_path: Path) -> None:
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        page = panel.query_one(BtwPage)
        await panel.show_thread(
            "side",
            (
                SideQuestionEntry("2026-12-10T00:00:00+00:00", "First?", "\n\n".join(["First answer."] * 40), "side"),
                SideQuestionEntry("2026-12-10T00:00:01+00:00", "Second?", "Second answer.", "side"),
            ),
            "side",
        )
        first, latest = panel.query(BtwAnswer)
        await wait_for(
            lambda: screen_is_settled(app, app.screen) and _at_answer_end(page, latest),
            pilot=pilot,
            description="latest answer landed",
        )
        page.reveal(first)
        assert page._pull_target is None
        await resize_when_settled(pilot, 100, 40)
        await wait_for(
            lambda: (
                screen_is_settled(app, app.screen)
                and page.scroll_y <= first.virtual_region.y < page.scroll_y + page.scrollable_content_region.height
            ),
            pilot=pilot,
            description="new reveal owns the viewport after resizing",
        )
        assert not _at_answer_end(page, latest)


async def test_new_landing_survives_viewport_clamp_before_its_first_callback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A new landing starts at the current scroll position, even after the reader displaced an older reveal."""
    app = make_chrys_app(tmp_path)
    async with app.run_test(size=(100, 30)) as pilot:
        panel = app.screen.query_one(BtwPanel)
        page = panel.query_one(BtwPage)
        await panel.show_record(
            "side", SideQuestionEntry("2026-12-10T00:00:00+00:00", "Why?", "\n\n".join(["Long answer."] * 40), "side")
        )
        answer = panel.query_one(BtwAnswer)
        await wait_for(
            lambda: screen_is_settled(app, app.screen) and page.max_scroll_y > 10 and _at_answer_end(page, answer),
            pilot=pilot,
            description="first terminal landing settled",
        )
        # Establish an older reveal at the top through the production API,
        # then have the reader displace it without changing that baseline.
        page.reveal(panel.query_one(BtwQuestion))
        await wait_for(lambda: page.scroll_y == 0 and screen_is_settled(app, app.screen), pilot=pilot)
        assert page._reveal_scroll_y == 0
        page.scroll_to(y=page.max_scroll_y, animate=False, immediate=True)
        assert page.scroll_y > page._reveal_scroll_y
        assert page._pull_target is None

        initial_scroll = page.scroll_y
        original_pull = page._pull_to_bottom
        held_callbacks = []

        def hold_pull() -> None:
            held_callbacks.append(None)

        with monkeypatch.context() as hold:
            hold.setattr(page, "_pull_to_bottom", hold_pull)
            page.pull_to_bottom(answer)
            await resize_when_settled(pilot, 100, 40)
            await wait_for(
                lambda: screen_is_settled(app, app.screen) and page.max_scroll_y < initial_scroll,
                pilot=pilot,
                description="larger viewport clamps the old scroll before the pull executes",
            )
            assert held_callbacks
            assert page.scroll_y == page.max_scroll_y
            assert page._pull_target is answer

        original_pull()
        await wait_for(
            lambda: screen_is_settled(app, app.screen) and _at_answer_end(page, answer),
            pilot=pilot,
            description="held landing applies after the viewport clamp",
        )
