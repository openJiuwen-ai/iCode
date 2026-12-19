# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Rollback dialog input ordering, pressed feedback and cancellation."""

from __future__ import annotations

import asyncio
from pathlib import Path

import pytest
from textual import events
from textual.geometry import Region
from textual.strip import Strip
from textual.widgets import Button, OptionList, Select, Tree

from chrys.app.tui.screens.diff.rollback_modal import RollbackModal
from chrys.app.tui.screens.diff.screen import CheckableTree
from chrys.app.tui.widgets.checkbox import Checkbox
from chrys.service.mutations.types import MutationOp, MutationSource
from tests.app.tui.screens.test_rollback_modal import (
    _make_tracker_with_two_changes,
    _ModalHostApp,
    _wait_for_content_ready,
)
from tests.support.pilot_barrier import screen_is_settled
from tests.support.tui_helpers import click_when_settled
from tests.support.waiting import wait_for


async def test_turn_change_does_not_start_a_preview_after_close(tmp_path: Path) -> None:
    previews = []

    async def refresh() -> bool:
        previews.append((modal._selected_turn, modal.dismiss_requested))
        return False

    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path),
        available_turns=[0, 1],
        cwd=str(tmp_path),
        initial_selection=0,
        attribution_refresh=refresh,
    )
    host = _ModalHostApp(modal)
    async with host.run_test() as pilot:
        await _wait_for_content_ready(modal, pilot)
        modal.query_one(Select).value = 1
        # A scheduled worker may not have started when Escape closes the dialog.
        host.post_message(events.Key("escape", None))
        await wait_for(lambda: host.dismiss_result is None and not modal.is_attached, description="dialog removed")
    assert previews[0] == (0, False)
    assert not any(closing for _, closing in previews)


async def test_rollback_cancel_does_not_wait_for_turn_preview(tmp_path: Path) -> None:
    started = asyncio.Event()
    release = asyncio.Event()
    cancelled = asyncio.Event()

    async def refresh() -> bool:
        if modal._content_ready:
            started.set()
            try:
                await release.wait()
            except asyncio.CancelledError:
                cancelled.set()
                raise
        return False

    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path),
        available_turns=[0, 1],
        cwd=str(tmp_path),
        initial_selection=0,
        attribution_refresh=refresh,
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 40)) as pilot:
        await _wait_for_content_ready(modal, pilot)
        modal.query_one(Select).value = 1
        try:
            await wait_for(started.is_set, description="turn preview started")
            await click_when_settled(pilot, "#btn-close")
            await wait_for(
                lambda: host.dismiss_result is None and cancelled.is_set(), description="cancel while loading"
            )
        finally:
            release.set()


@pytest.mark.parametrize("button_id", ["btn-rollback", "btn-close"])
@pytest.mark.parametrize("activation", ["click", "enter"])
async def test_rollback_button_paints_pressed_before_dismissal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, button_id: str, activation: str
) -> None:
    """The compositor must draw the pressed button while the dialog still owns the choice."""
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path), available_turns=[0, 1], cwd=str(tmp_path), initial_selection=0
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 40)) as pilot:
        await _wait_for_content_ready(modal, pilot)
        button = modal.query_one(f"#{button_id}", Button)
        render = button.render_lines
        painted = []
        picker = modal.query_one(Select)

        def record(crop: Region) -> list[Strip]:
            lines = render(crop)
            if lines and host.screen is modal and button.has_class("-active"):
                painted.append((button.id, picker.expanded))
            return lines

        monkeypatch.setattr(button, "render_lines", record)
        if activation == "click":
            await click_when_settled(pilot, button)
        else:
            modal.set_focus(button)
            for key in ("enter", "tab", "tab", "enter"):
                host.post_message(events.Key(key, None))
            await pilot.pause()
        await wait_for(lambda: host.dismiss_result != "<unset>", description="button dismissed the rollback dialog")
        assert painted and all(frame == (button.id, False) for frame in painted)
        assert not picker.expanded
        paths = [str(tmp_path / name) for name in ("a.txt", "b.txt")]
        assert host.dismiss_result == ((0, True, paths) if button_id == "btn-rollback" else None)


async def test_enter_does_not_toggle_a_still_focused_checkbox_after_confirm(tmp_path: Path) -> None:
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path), available_turns=[0, 1], cwd=str(tmp_path), initial_selection=0
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 40)) as pilot:
        await _wait_for_content_ready(modal, pilot)
        footer = modal.query_one("#revert-checkbox", Checkbox)
        modal.set_focus(footer)
        await wait_for(lambda: footer.has_focus, pilot=pilot, description="footer focused")
        modal.query_one("#btn-rollback", Button).press()
        host.post_message(events.Key("enter", None))
        await pilot.pause()
        await wait_for(lambda: host.dismiss_result != "<unset>", description="confirm before queued Enter")
        assert footer.value is True
        assert host.dismiss_result == (0, True, [str(tmp_path / name) for name in ("a.txt", "b.txt")])


@pytest.mark.parametrize(
    ("actions", "selected"),
    [
        ("footer,a,confirm", ["a.txt"]),
        ("a,footer,confirm", []),
        ("a,footer,b,confirm", ["b.txt"]),
        ("footer,a,footer,confirm", []),
        ("b,a,b,confirm", ["b.txt"]),
        ("footer,confirm,a", []),
        ("a,confirm,footer", ["b.txt"]),
        ("a,confirm,cancel", ["b.txt"]),
        ("a,confirm,escape", ["b.txt"]),
        ("cancel,confirm", None),
    ],
)
async def test_rollback_clicks_in_one_input_batch(tmp_path: Path, actions: str, selected: list[str] | None) -> None:
    """The last check must take effect before confirmation, even without an intervening paint."""
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path), available_turns=[0, 1], cwd=str(tmp_path), initial_selection=0
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 40)) as pilot:
        await _wait_for_content_ready(modal, pilot)
        await wait_for(lambda: screen_is_settled(host, modal), pilot=pilot, description="rollback layout settles")
        tree = modal.query_one(CheckableTree)
        footer = modal.query_one("#revert-checkbox", Checkbox)
        confirm = modal.query_one("#btn-rollback", Button)
        cancel = modal.query_one("#btn-close", Button)
        cells = {"cancel": (cancel, 1), "a": (tree, 0), "b": (tree, 1), "footer": (footer, 0), "confirm": (confirm, 1)}
        # Pilot.click waits between events. Send the same mouse input as a terminal burst.
        for action in actions.split(","):
            if action == "escape":
                host.post_message(events.Key("escape", None))
                continue
            widget, row = cells[action]
            x, y = widget.region.x + 1, widget.region.y + row
            assert host.get_widget_at(x, y)[0] is widget
            _click(host, x, y)
        await pilot.pause()
        await wait_for(lambda: host.dismiss_result != "<unset>", description="burst confirmed")
        if selected is None:
            assert host.dismiss_result is None
            return
        paths = [str(tmp_path / name) for name in selected]
        assert host.dismiss_result == (0, bool(paths), paths or None)
        assert footer.value is bool(paths)
        assert str(footer.label) == ("Also restore 1 checked file" if paths else "Also restore 0 checked files")


def _click(host: _ModalHostApp, x: int, y: int, *, button: int = 1) -> None:
    for event in (events.MouseDown, events.MouseUp):
        host.post_message(event(None, x, y, 0, 0, button, False, False, False))


@pytest.mark.parametrize(
    "first,second",
    [("tab", "enter"), ("outside", "enter"), ("outside", "click"), ("click", "outside"), ("enter", "outside")],
)
async def test_rollback_first_action_wins(tmp_path: Path, first: str, second: str) -> None:
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path), available_turns=[0, 1], cwd=str(tmp_path), initial_selection=0
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 40)) as pilot:
        await _wait_for_content_ready(modal, pilot)
        button = modal.query_one("#btn-rollback", Button)
        modal.set_focus(button)
        await wait_for(lambda: button.has_focus and screen_is_settled(host, modal), pilot=pilot)
        assert host.get_widget_at(1, 1)[0] is modal
        for action in (first, second):
            if action == "outside":
                _click(host, 1, 1)
            elif action == "click":
                _click(host, button.region.x + 1, button.region.y + 1)
            else:
                host.post_message(events.Key(action, None))
        # Backdrop dismissal can deliver the result before the app dispatches the second input.
        await pilot.pause()
        await wait_for(lambda: host.dismiss_result != "<unset>", description="first action handled")
        paths = [str(tmp_path / name) for name in ("a.txt", "b.txt")]
        assert host.dismiss_result == (None if first in ("outside", "tab") else (0, True, paths))


@pytest.mark.parametrize("keyboard", [True, False])
@pytest.mark.parametrize("target", [0, 1])
async def test_rollback_picker_click_before_confirm(tmp_path: Path, target: int, keyboard: bool) -> None:
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path),
        available_turns=[0, 1],
        cwd=str(tmp_path),
        initial_selection=1 - target,
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 40)) as pilot:
        await _wait_for_content_ready(modal, pilot)
        select = modal.query_one(Select)
        modal.set_focus(select)
        await pilot.press("enter")
        overlay = select.query_one(OptionList)
        await wait_for(lambda: select.expanded and overlay.has_focus and screen_is_settled(host, modal), pilot=pilot)
        button = modal.query_one("#btn-rollback", Button)
        x, y = overlay.content_region.x + 1, overlay.content_region.y + 1 - target
        assert host.get_widget_at(x, y)[0] is overlay
        assert modal.get_style_at(x, y).meta.get("option") == 1 - target
        bx, by = button.region.x + 1, button.region.y + 1
        assert host.get_widget_at(bx, by)[0] is button
        assert button.disabled
        if keyboard:
            host.post_message(events.Key("down" if target == 0 else "up", None))
            host.post_message(events.Key("enter", None))
        else:
            _click(host, x, y)
        _click(host, bx, by)
        await wait_for(
            lambda: (
                host.dismiss_result != "<unset>"
                or (modal._selected_turn == target and not modal._preview_refreshing and not button.disabled)
            ),
            pilot=pilot,
        )
        assert host.dismiss_result == "<unset>"
        assert select.value == target
        await click_when_settled(pilot, button)
        await wait_for(lambda: host.dismiss_result != "<unset>")
        paths = [str(tmp_path / name) for name in ("a.txt", "b.txt")]
        assert host.dismiss_result == ((0, True, paths) if target == 0 else (1, False, None))


async def test_rollback_shift_tab_enter_checks_footer_instead_of_confirming(tmp_path: Path) -> None:
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path), available_turns=[0, 1], cwd=str(tmp_path), initial_selection=0
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 40)) as pilot:
        await _wait_for_content_ready(modal, pilot)
        button = modal.query_one("#btn-rollback", Button)
        footer = modal.query_one(Checkbox)
        modal.set_focus(button)
        await wait_for(lambda: button.has_focus and screen_is_settled(host, modal), pilot=pilot)
        host.post_message(events.Key("shift+tab", None))
        host.post_message(events.Key("enter", None))
        await wait_for(lambda: footer.has_focus and not footer.value, pilot=pilot)
        assert host.dismiss_result == "<unset>"
        host.post_message(events.Key("tab", None))
        host.post_message(events.Key("enter", None))
        await wait_for(lambda: host.dismiss_result != "<unset>")
        assert host.dismiss_result == (0, False, None)


async def test_initial_preview_failure_locks_turn_and_allows_cancel(tmp_path: Path) -> None:
    modal = RollbackModal(tracker=None, available_turns=[0, 1], cwd=str(tmp_path), initial_selection=0)
    host = _ModalHostApp(modal)
    async with host.run_test() as pilot:
        await wait_for(lambda: list(modal.query("#rollback-load-error")), pilot=pilot)
        picker = modal.query_one(Select)
        assert picker.disabled and picker.value == modal._selected_turn == 0
        assert not modal.query_one("#rollback-diff-wrapper").is_disabled
        assert modal.query_one("#btn-rollback", Button).disabled
        await pilot.press("escape")
        await wait_for(lambda: host.dismiss_result is None)


@pytest.mark.parametrize("key", ["down", "pagedown", "end", "shift+down", "up", "pageup", "home", "shift+up", "click"])
async def test_cursor_step_before_toggle_and_confirm(tmp_path: Path, key: str) -> None:
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path), available_turns=[0, 1], cwd=str(tmp_path), initial_selection=0
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 40)) as pilot:
        await _wait_for_content_ready(modal, pilot)
        tree = modal.query_one(CheckableTree)
        button = modal.query_one("#btn-rollback", Button)
        modal.set_focus(tree)
        reverse = key in {"up", "pageup", "home", "shift+up"}
        tree.cursor_line = int(reverse)
        await wait_for(lambda: tree.has_focus and screen_is_settled(host, modal), pilot=pilot)
        if key == "click":
            _click(host, tree.content_region.x + 8, tree.content_region.y + 1)
        else:
            host.post_message(events.Key(key, None))
        host.post_message(events.Key("x", "x"))
        _click(host, button.region.x + 1, button.region.y + 1)
        await wait_for(lambda: host.dismiss_result != "<unset>")
        assert host.dismiss_result == (0, True, [str(tmp_path / ("b.txt" if reverse else "a.txt"))])


@pytest.mark.parametrize("before_refresh", [True, False])
@pytest.mark.parametrize("control", ["#revert-checkbox", "#btn-rollback"])
async def test_press_during_refresh_cannot_act_on_next_preview(
    tmp_path: Path, control: str, before_refresh: bool
) -> None:
    started, release = asyncio.Event(), asyncio.Event()

    async def refresh() -> bool:
        if modal._content_ready:
            started.set()
            await release.wait()
        return False

    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path),
        available_turns=[0, 1],
        cwd=str(tmp_path),
        initial_selection=0,
        attribution_refresh=refresh,
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 40)) as pilot:
        await _wait_for_content_ready(modal, pilot)
        picker = modal.query_one(Select)
        widget = modal.query_one(control)
        await wait_for(lambda: screen_is_settled(host, modal), pilot=pilot)
        x, y = widget.region.x + 1, widget.region.y
        assert host.get_widget_at(x, y)[0] is widget

        async def press() -> None:
            host.post_message(events.MouseDown(None, x, y, 0, 0, 1, False, False, False))
            await wait_for(lambda: host._mouse_down_widget is widget, pilot=pilot)

        if before_refresh:
            await press()
        picker.value = 1
        try:
            await wait_for(lambda: started.is_set() and screen_is_settled(host, modal), pilot=pilot)
            picker.value = 0
            assert widget.is_disabled
            if not before_refresh:
                await press()
        finally:
            release.set()
        await wait_for(lambda: not widget.is_disabled and screen_is_settled(host, modal), pilot=pilot)
        assert host.get_widget_at(x, y)[0] is widget
        host.post_message(events.MouseUp(None, x, y, 0, 0, 1, False, False, False))
        await wait_for(lambda: host._click_chain_last_offset == (x, y), pilot=pilot)
        assert not modal._finishing
        assert modal.query_one(Checkbox).value is True
        await click_when_settled(pilot, "#btn-rollback")
        await wait_for(lambda: host.dismiss_result != "<unset>")
        assert host.dismiss_result == (0, True, [str(tmp_path / name) for name in ("a.txt", "b.txt")])


@pytest.mark.parametrize("split", [True, False])
async def test_open_picker_allows_one_click_to_clear_files(tmp_path: Path, split: bool) -> None:
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path), available_turns=[0, 1], cwd=str(tmp_path), initial_selection=0
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 40)) as pilot:
        await _wait_for_content_ready(modal, pilot)
        picker = modal.query_one(Select)
        footer = modal.query_one(Checkbox)
        button = modal.query_one("#btn-rollback", Button)
        modal.set_focus(picker)
        await pilot.press("enter")
        await wait_for(lambda: picker.expanded and screen_is_settled(host, modal), pilot=pilot)
        assert button.disabled and footer.value and not footer.is_disabled
        x, y = footer.region.x + 1, footer.region.y
        assert host.get_widget_at(x, y)[0] is footer
        host.post_message(events.MouseDown(None, x, y, 0, 0, 1, False, False, False))
        if split:
            await wait_for(lambda: not picker.expanded and footer.has_focus, pilot=pilot)
        host.post_message(events.MouseUp(None, x, y, 0, 0, 1, False, False, False))
        await pilot.pause()
        await wait_for(lambda: not picker.expanded and not button.disabled, pilot=pilot)
        assert not footer.value
        assert str(footer.label) == "Also restore 0 checked files"
        await click_when_settled(pilot, button)
        await wait_for(lambda: host.dismiss_result != "<unset>")
        assert host.dismiss_result == (0, False, None)


@pytest.mark.parametrize(
    "focus,keys,expected",
    [
        ("#rollback-turn-select", ["shift+tab", "enter"], "cancel"),
        ("#rollback-turn-select", ["tab"] * 4 + ["enter"], "clear"),
        (".workspace-tree", ["tab"] * 4 + ["enter"], "confirm"),
        (".workspace-tree", ["tab", "down"], "scroll"),
    ],
)
async def test_navigation_from_preview_in_one_batch(tmp_path: Path, focus: str, keys: list[str], expected: str) -> None:
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path, lines=60),
        available_turns=[0, 1],
        cwd=str(tmp_path),
        initial_selection=0,
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 40)) as pilot:
        await _wait_for_content_ready(modal, pilot)
        start = modal.query_one(focus)
        tree = modal.query_one(CheckableTree)
        tree.cursor_line = 0
        modal.set_focus(start)
        await wait_for(lambda: start.has_focus and screen_is_settled(host, modal), pilot=pilot)
        for key in keys:
            host.post_message(events.Key(key, None))
        if expected == "scroll":
            column = modal.query_one(".code-left")
            await wait_for(lambda: column.has_focus and column.scroll_y > 0, pilot=pilot)
            assert tree.cursor_line == 0
        elif expected == "clear":
            footer = modal.query_one(Checkbox)
            await wait_for(lambda: footer.has_focus and not footer.value, pilot=pilot)
            assert host.dismiss_result == "<unset>"
        else:
            await wait_for(lambda: host.dismiss_result != "<unset>")
            paths = [str(tmp_path / name) for name in ("a.txt", "b.txt")]
            assert host.dismiss_result == (None if expected == "cancel" else (0, True, paths))


@pytest.mark.parametrize("opener", ["enter", "click"])
async def test_open_picker_before_tab_enter_cannot_confirm(tmp_path: Path, opener: str) -> None:
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path), available_turns=[0, 1], cwd=str(tmp_path), initial_selection=1
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 40)) as pilot:
        await _wait_for_content_ready(modal, pilot)
        picker = modal.query_one(Select)
        modal.set_focus(picker)
        await wait_for(lambda: picker.has_focus and screen_is_settled(host, modal), pilot=pilot)
        assert not picker.expanded and not modal.query_one(Checkbox).display
        if opener == "click":
            _click(host, picker.region.x + 3, picker.region.y + 1)
        else:
            host.post_message(events.Key("enter", None))
        host.post_message(events.Key("tab", None))
        host.post_message(events.Key("enter", None))
        await pilot.pause()
        # The open menu disables confirmation. Tab skips it and reaches Cancel.
        await wait_for(lambda: host.dismiss_result != "<unset>")
        assert host.dismiss_result is None


async def test_tree_enter_activates_before_cursor_moves(tmp_path: Path) -> None:
    selected = []

    class Host(_ModalHostApp):
        def on_tree_node_selected(self, event: Tree.NodeSelected) -> None:
            selected.append(event.node)

    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path), available_turns=[0, 1], cwd=str(tmp_path), initial_selection=0
    )
    host = Host(modal)
    async with host.run_test(size=(120, 40)) as pilot:
        await _wait_for_content_ready(modal, pilot)
        tree = modal.query_one(CheckableTree)
        modal.set_focus(tree)
        tree.cursor_line = 0
        await wait_for(lambda: tree.has_focus and screen_is_settled(host, modal), pilot=pilot)
        selected.clear()
        host.post_message(events.Key("enter", None))
        host.post_message(events.Key("down", None))
        await pilot.pause()
        assert selected == [tree.get_node_at_line(0)]
        assert tree.cursor_line == 1


@pytest.mark.parametrize("method", ["click", "arrow", "search"])
@pytest.mark.parametrize("control", ["#revert-checkbox", ".workspace-tree"])
async def test_picker_commit_locks_previous_preview_before_next_click(
    tmp_path: Path, method: str, control: str
) -> None:
    tracker = _make_tracker_with_two_changes(tmp_path)
    path = tmp_path / "c.txt"
    path.write_text("before", encoding="utf-8")
    change = tracker.record(str(path), MutationOp.MODIFY, MutationSource.EDIT_FILE, "call-c")
    path.write_text("after", encoding="utf-8")
    tracker.record_after(change)
    loading, release = asyncio.Event(), asyncio.Event()

    async def refresh() -> bool:
        if modal._content_ready:
            loading.set()
            await release.wait()
        return False

    modal = RollbackModal(
        tracker=tracker,
        available_turns=[0, 1],
        cwd=str(tmp_path),
        initial_selection=0,
        turn_prompts={2: "zebra"},
        attribution_refresh=refresh,
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 40)) as pilot:
        await _wait_for_content_ready(modal, pilot)
        picker = modal.query_one(Select)
        modal.set_focus(picker)
        await pilot.press("enter")
        overlay = picker.query_one(OptionList)
        await wait_for(lambda: overlay.has_focus and screen_is_settled(host, modal), pilot=pilot)
        old = modal._pane
        assert old is not None
        original = old.selected_paths()
        widget = modal.query_one(control)
        x, y = widget.region.x + 1, widget.region.y + (2 if control == ".workspace-tree" else 0)
        assert host.get_widget_at(x, y)[0] is widget
        button = modal.query_one("#btn-rollback", Button)
        try:
            if method != "click":
                host.post_message(events.Key("up", None) if method == "arrow" else events.Key("z", "z"))
                host.post_message(events.Key("enter", None))
            else:
                _click(host, overlay.content_region.x + 1, overlay.content_region.y)
            _click(host, x, y)
            _click(host, button.region.x + 1, button.region.y + 1)
            await wait_for(loading.is_set, pilot=pilot)
            await pilot.pause()
            assert old.selected_paths() == original
            assert widget.is_disabled and button.disabled and not modal._finishing
        finally:
            release.set()
        await wait_for(lambda: modal._selected_turn == 1 and not button.disabled, pilot=pilot)
        assert host.dismiss_result == "<unset>"
        await click_when_settled(pilot, button)
        await wait_for(lambda: host.dismiss_result != "<unset>")
        assert host.dismiss_result == (1, True, [str(path)])


@pytest.mark.parametrize("split", [True, False])
async def test_picker_header_closes_once(tmp_path: Path, split: bool) -> None:
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path), available_turns=[0, 1], cwd=str(tmp_path), initial_selection=0
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 40)) as pilot:
        await _wait_for_content_ready(modal, pilot)
        picker = modal.query_one(Select)
        modal.set_focus(picker)
        await pilot.press("enter")
        await wait_for(lambda: picker.expanded and screen_is_settled(host, modal), pilot=pilot)
        x, y = picker.region.x + 3, picker.region.y + 1
        host.post_message(events.MouseDown(None, x, y, 0, 0, 1, False, False, False))
        if split:
            await wait_for(lambda: not picker.expanded, pilot=pilot)
        host.post_message(events.MouseUp(None, x, y, 0, 0, 1, False, False, False))
        await pilot.pause()
        assert not picker.expanded and picker.has_focus
        assert not modal.query_one("#btn-rollback", Button).disabled


@pytest.mark.parametrize("keyboard", [True, False])
async def test_selection_does_not_reclaim_later_focus(tmp_path: Path, keyboard: bool) -> None:
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path), available_turns=[0, 1], cwd=str(tmp_path), initial_selection=0
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 40)) as pilot:
        await _wait_for_content_ready(modal, pilot)
        picker = modal.query_one(Select)
        tree = modal.query_one(CheckableTree)
        modal.set_focus(picker)
        await pilot.press("enter")
        overlay = picker.query_one(OptionList)
        await wait_for(lambda: overlay.has_focus and screen_is_settled(host, modal), pilot=pilot)
        if keyboard:
            host.post_message(events.Key("enter", None))
            host.post_message(events.Key("tab", None))
        else:
            _click(host, overlay.content_region.x + 1, overlay.content_region.y + 1)
            x, y = tree.region.x + 1, tree.region.y + 1
            assert host.get_widget_at(x, y)[0] is tree
            _click(host, x, y)
        await pilot.pause()
        assert picker.value == 0 and not picker.expanded
        assert tree.has_focus


async def test_tab_leaves_highlighted_option_uncommitted(tmp_path: Path) -> None:
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path), available_turns=[0, 1], cwd=str(tmp_path), initial_selection=0
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 40)) as pilot:
        await _wait_for_content_ready(modal, pilot)
        picker = modal.query_one(Select)
        modal.set_focus(picker)
        await pilot.press("enter")
        overlay = picker.query_one(OptionList)
        await wait_for(lambda: overlay.has_focus and screen_is_settled(host, modal), pilot=pilot)
        for key in ("up", "tab", "enter"):
            host.post_message(events.Key(key, None))
        await pilot.pause()
        assert picker.value == 0 and not picker.expanded
        assert modal.query_one(CheckableTree).has_focus
        assert not modal._finishing


@pytest.mark.parametrize("button", [2, 3])
async def test_non_primary_click_preserves_rollback_scope(tmp_path: Path, button: int) -> None:
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path), available_turns=[0, 1], cwd=str(tmp_path), initial_selection=0
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 40)) as pilot:
        await _wait_for_content_ready(modal, pilot)
        tree = modal.query_one(CheckableTree)
        picker = modal.query_one(Select)
        await wait_for(lambda: screen_is_settled(host, modal), pilot=pilot)
        x, y = tree.region.x + 1, tree.region.y
        assert host.get_widget_at(x, y)[0] is tree
        assert modal.get_style_at(x, y).meta.get("chrys_check_toggle")
        _click(host, x, y, button=button)
        await pilot.pause()
        assert str(modal.query_one(Checkbox).label) == "Also restore 2 checked files"
        modal.set_focus(picker)
        await pilot.press("enter")
        overlay = picker.query_one(OptionList)
        await wait_for(lambda: overlay.has_focus and screen_is_settled(host, modal), pilot=pilot)
        x, y = overlay.content_region.x + 1, overlay.content_region.y
        assert modal.get_style_at(x, y).meta.get("option") == 0
        _click(host, x, y, button=button)
        await pilot.pause()
        assert picker.value == 0 and picker.expanded
        _click(host, x, y)
        await wait_for(lambda: picker.value == 1 and not modal._preview_refreshing, pilot=pilot)
