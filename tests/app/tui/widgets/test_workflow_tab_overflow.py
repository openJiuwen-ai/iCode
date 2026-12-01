# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Workflow strips that fill in or empty out keep their overflow marks truthful without a manual sync."""

from __future__ import annotations

import gc
import weakref

import pytest
from textual.app import App, ComposeResult
from textual.widgets import Tab, Tabs

from chrys.app.tui.screens.dialogs.workflow_node import WorkflowNodeDialog
from chrys.app.tui.theme import TuiVariableDefaultsMixin
from chrys.app.tui.widgets.tab_overflow import OverflowTabbedContent, TabOverflowMark
from chrys.app.tui.widgets.workflow.panel import WorkflowPanel
from chrys.app.tui.widgets.workflow.projector import WorkflowProjector
from chrys.foundation.events import types as events
from tests.support.pilot_barrier import screen_is_settled
from tests.support.waiting import wait_for


class _PanelApp(TuiVariableDefaultsMixin, App):
    CSS = "WorkflowPanel { display: block; width: 36; height: 20; }"

    def compose(self) -> ComposeResult:
        panel = WorkflowPanel()
        panel.display = True
        yield panel


def _marks(host: OverflowTabbedContent | Tabs) -> dict[str, TabOverflowMark]:
    return {mark.direction: mark for mark in host.query(TabOverflowMark)}


@pytest.mark.usefixtures("frozen_earlier_heap")
async def test_a_run_tab_row_emptying_takes_its_marks_away_and_releases_its_tabs() -> None:
    async with _PanelApp().run_test(size=(36, 24)) as pilot:
        panel = pilot.app.query_one(WorkflowPanel)
        tabs = panel.query_one("#workflow-run-tabs", Tabs)
        marks = _marks(tabs)
        panel.run_id = "run-0"
        await panel.show_runs([f"run-{number}" for number in range(12)])
        await wait_for(
            lambda: (
                tabs.display
                and marks["right"].shown
                and not marks["left"].shown
                and screen_is_settled(pilot.app, pilot.app.screen)
            ),
            pilot=pilot,
            description="the run tabs overflow to the right",
        )
        strip = tabs.query_one("#tabs-scroll")
        assert strip.styles.margin == (0, 1, 0, 0)
        removed = weakref.ref(tabs.query(Tab).first())

        await panel.show_runs([])
        await wait_for(
            lambda: not tabs.display and not any(mark.shown for mark in marks.values()),
            pilot=pilot,
            description="the hidden run row drops its marks",
        )
        assert strip.styles.margin == (0, 0, 0, 0)
        await wait_for(lambda: screen_is_settled(pilot.app, pilot.app.screen), pilot=pilot)
        gc.collect()
        assert removed() is None

        await panel.show_runs([f"run-{number}" for number in range(12)])
        await wait_for(
            lambda: tabs.display and marks["right"].shown and strip.styles.margin == (0, 1, 0, 0),
            pilot=pilot,
            description="the run tabs overflow again",
        )


def _projector(attempts: int) -> WorkflowProjector:
    projector = WorkflowProjector()
    projector.record(events.WorkflowRunStarted(run_id="run"))
    for attempt in range(1, attempts + 1):
        projector.record(
            events.WorkflowNodeStateChanged(
                run_id="run", node_id="fn", activation_id="fn#1", iteration=1, attempt=attempt, state="completed"
            )
        )
    return projector


@pytest.mark.usefixtures("frozen_earlier_heap")
async def test_an_attempt_row_appearing_later_reports_its_overflow_at_once() -> None:
    projector = _projector(1)
    dialog = WorkflowNodeDialog(
        {"id": "fn", "kind": "python"},
        run=projector.current,
        directory=None,
        history=list,
        retry=lambda _: False,
        retry_pending=lambda _: False,
    )

    class _NodeApp(TuiVariableDefaultsMixin, App):
        def on_mount(self) -> None:
            self.push_screen(dialog)

    async with _NodeApp().run_test(size=(60, 40)) as pilot:
        attempts = dialog.query_one("#workflow-attempt-tabs", Tabs)
        marks = _marks(attempts)
        await wait_for(lambda: dialog.selected is not None, pilot=pilot, description="the first attempt is shown")
        assert not attempts.display and not any(mark.shown for mark in marks.values())

        # A second and further attempts arrive while the dialog is open.
        for attempt in range(2, 14):
            projector.record(
                events.WorkflowNodeStateChanged(
                    run_id="run", node_id="fn", activation_id="fn#1", iteration=1, attempt=attempt, state="completed"
                )
            )
        dialog.refresh_run()
        await wait_for(
            lambda: attempts.display and len(attempts.query("Tab")) == 13,
            pilot=pilot,
            description="the new attempts appear",
        )
        strip = attempts.query_one("#tabs-scroll")
        active = attempts.get_tab("workflow-attempt-12")
        # The new attempt becomes the selected tab and the strip brings it whole into view.
        await wait_for(
            lambda: strip.scrollable_content_region.contains_region(active.region),
            pilot=pilot,
            description="the strip reveals the newest attempt",
        )
        assert attempts.active == "workflow-attempt-12"
        assert strip.max_scroll_x > 0
        assert marks["left"].shown and not marks["right"].shown
        assert strip.styles.margin == (0, 0, 0, 1)


@pytest.mark.parametrize("selected", [0, 6], ids=["first", "middle"])
@pytest.mark.usefixtures("frozen_earlier_heap")
async def test_new_attempts_do_not_hide_the_old_attempt_selected_in_the_same_frame(selected: int) -> None:
    projector = _projector(13)
    dialog = WorkflowNodeDialog(
        {"id": "fn", "kind": "python"},
        run=projector.current,
        directory=None,
        history=list,
        retry=lambda _: False,
        retry_pending=lambda _: False,
    )

    class NodeApp(TuiVariableDefaultsMixin, App):
        def on_mount(self) -> None:
            self.push_screen(dialog)

    async with NodeApp().run_test(size=(60, 40)) as pilot:
        await wait_for(
            lambda: (
                dialog.selected is not None
                and len(dialog.query_one("#workflow-attempt-tabs", Tabs).query("Tab")) == 13
                and screen_is_settled(pilot.app, pilot.app.screen)
            ),
            pilot=pilot,
        )
        projector.record(
            events.WorkflowNodeStateChanged(
                run_id="run", node_id="fn", activation_id="fn#1", iteration=1, attempt=14, state="completed"
            )
        )
        dialog.refresh_run()
        dialog.select_attempt(selected)
        tabs = dialog.query_one("#workflow-attempt-tabs", Tabs)
        strip = tabs.query_one("#tabs-scroll")
        await wait_for(
            lambda: (
                len(tabs.query("Tab")) == 14
                and screen_is_settled(pilot.app, pilot.app.screen)
                and not pilot.app.animator.is_being_animated(strip, "scroll_x")
            ),
            pilot=pilot,
        )
        active = tabs.active_tab
        assert active is not None
        assert tabs.active == f"workflow-attempt-{selected}"
        assert strip.content_region.contains_region(active.region)
