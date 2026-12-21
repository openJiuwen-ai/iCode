# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Rollback dialog input ordering, pressed feedback and cancellation."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from pathlib import Path
from time import monotonic
from types import SimpleNamespace

import pytest
from textual import events
from textual.app import App, AwaitComplete
from textual.geometry import Region
from textual.strip import Strip
from textual.widget import Widget
from textual.widgets import Button, OptionList, Select, Static
from textual.widgets._select import SelectCurrent

from chrys.app.tui.screens.dialogs.confirm import RollbackConfirmDialog, RollbackNoticeDialog
from chrys.app.tui.screens.diff.rollback_modal import RollbackModal
from chrys.app.tui.screens.diff.screen import CheckableTree, DiffPeriodPane
from chrys.app.tui.util.diff_entries import DiffFileEntry
from chrys.app.tui.widgets.checkbox import Checkbox
from chrys.app.tui.widgets.chrome.input_bar import InputBar
from chrys.app.tui.widgets.diff_view import DiffView
from chrys.service.mutations.store import SnapshotStore
from chrys.service.mutations.tracker import MutationTracker
from chrys.service.mutations.types import MutationOp, MutationSource
from tests.app.tui.screens.test_rollback_modal import (
    _make_tracker_with_two_changes,
    _ModalHostApp,
    _wait_for_content_ready,
)
from tests.app.tui.widgets.test_input_bar import _InputBarApp
from tests.support.pilot_barrier import screen_is_settled
from tests.support.tui_helpers import click_when_settled, resize_when_settled
from tests.support.waiting import wait_for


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
        assert str(footer.label) == ("Also restore 1 file" if paths else "Also restore all files")


async def test_tree_move_then_check_before_clicking_confirm(tmp_path: Path) -> None:
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path), available_turns=[0, 1], cwd=str(tmp_path), initial_selection=0
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 40)) as pilot:
        await _wait_for_content_ready(modal, pilot)
        tree = modal.query_one(CheckableTree)
        modal.set_focus(tree)
        await wait_for(lambda: tree.has_focus and screen_is_settled(host, modal), pilot=pilot)
        assert tree.cursor_line == 0
        button = modal.query_one("#btn-rollback", Button)
        host.post_message(events.Key("down", None))
        host.post_message(events.Key("x", "x"))
        _click(host, button.region.x + 1, button.region.y + 1)
        await wait_for(lambda: host.dismiss_result != "<unset>", pilot=pilot)
        assert host.dismiss_result == (0, True, [str(tmp_path / "a.txt")])


@pytest.mark.parametrize("switch_file", [False, True])
async def test_tab_uses_columns_of_requested_view(tmp_path: Path, switch_file: bool) -> None:
    """One terminal batch can change the number of columns before traversing them."""
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path), available_turns=[0, 1], cwd=str(tmp_path), initial_selection=0
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 36)) as pilot:
        await _wait_for_content_ready(modal, pilot)
        tree = modal.query_one(CheckableTree)
        modal.set_focus(tree)
        await wait_for(lambda: tree.has_focus and screen_is_settled(host, modal), pilot=pilot)
        footer = modal.query_one(Checkbox)
        assert footer.value and tree.cursor_line == 0
        host.post_message(events.Key("space", " "))
        if switch_file:
            host.post_message(events.Key("down", None))
            host.post_message(events.Key("enter", None))
        for key in ["tab"] * (3 if switch_file else 4) + ["enter"]:
            host.post_message(events.Key(key, None))
        if switch_file:
            await wait_for(
                lambda: host.dismiss_result != "<unset>" or (footer.has_focus and not footer.value), pilot=pilot
            )
            assert host.dismiss_result == "<unset>"
            assert modal._pane is not None and modal._pane._active_path == str(tmp_path / "b.txt")
            assert modal._pane.selected_paths() == []
        else:
            await wait_for(lambda: host.dismiss_result != "<unset>", pilot=pilot)
            assert host.dismiss_result is None


@pytest.mark.parametrize("region", ["code", "gutter", "padding"])
async def test_click_before_first_tab_uses_new_preview(tmp_path: Path, region: str) -> None:
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path), available_turns=[0, 1], cwd=str(tmp_path), initial_selection=0
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 36)) as pilot:
        await _wait_for_content_ready(modal, pilot)
        footer = modal.query_one(Checkbox)
        modal.set_focus(footer)
        await wait_for(lambda: footer.has_focus and screen_is_settled(host, modal), pilot=pilot)
        column = modal.query_one(".code-left")
        x, y = column.region.x + (5 if region == "code" else -1), column.region.y + 1
        if region == "padding":
            area = modal.query_one(".diff-content").region
            x, y = area.x + 3, area.bottom - 3
        assert (host.get_widget_at(x, y)[0] is column) == (region == "code")
        host.post_message(events.Key("space", " "))
        _click(host, x, y)
        # From the new column, Tab passes the checkbox and confirm. An
        # inert margin retains the checkbox focus, one stop closer to cancel.
        for key in ["tab"] * (3 if region == "code" else 2) + ["enter"]:
            host.post_message(events.Key(key, None))
        await wait_for(lambda: host.dismiss_result != "<unset>", pilot=pilot)
        assert host.dismiss_result is None


@pytest.mark.parametrize("followup", ["escape", "picker", "escape-after-queued-confirm"])
async def test_preview_tab_leaves_cancel_and_picker_responsive(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, followup: str
) -> None:
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path), available_turns=[0, 1], cwd=str(tmp_path), initial_selection=0
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 40)) as pilot:
        await _wait_for_content_ready(modal, pilot)
        tree = modal.query_one(CheckableTree)
        picker = modal.query_one(Select)
        modal.set_focus(tree)
        await wait_for(lambda: tree.has_focus and screen_is_settled(host, modal), pilot=pilot)
        started, release = asyncio.Event(), asyncio.Event()
        prepare = DiffView.prepare

        async def blocked_prepare(view: DiffView) -> None:
            started.set()
            await release.wait()
            await prepare(view)

        monkeypatch.setattr(DiffView, "prepare", blocked_prepare)
        try:
            for key in ("down", "enter", "tab"):
                host.post_message(events.Key(key, None))
            # A Pilot barrier would wait for the very pane held here.
            await wait_for(started.is_set)
            if followup != "picker":
                if followup == "escape-after-queued-confirm":
                    # The first Tab is already queued. Esc must not wait for the remaining traversal or Enter.
                    for key in ("tab", "tab", "tab", "enter"):
                        host.post_message(events.Key(key, None))
                host.post_message(events.Key("escape", None))
                await wait_for(lambda: host.screen is not modal)
            else:
                x, y = picker.region.center
                _click(host, int(x), int(y))
                await wait_for(lambda: picker.expanded and picker.query_one(OptionList).has_focus)
        finally:
            release.set()
        await pilot.pause()
        if followup != "picker":
            await wait_for(lambda: host.dismiss_result != "<unset>")
            assert host.dismiss_result is None
        else:
            assert picker.expanded and picker.query_one(OptionList).has_focus
            assert host.dismiss_result == "<unset>"


def _click(
    host: App, x: int, y: int, *, button: int = 1, when: float | None = None, up_when: float | None = None
) -> None:
    for event_type in (events.MouseDown, events.MouseUp):
        event = event_type(None, x, y, 0, 0, button, False, False, False)
        timestamp = up_when if event_type is events.MouseUp and up_when is not None else when
        if timestamp is not None:
            event.time = timestamp
        host.post_message(event)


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


async def _settle_rollback(host: _ModalHostApp, modal: RollbackModal, pilot) -> None:
    """Wait for queued input to settle, surfacing a handler failure instead of timing out."""
    await pilot.pause()
    await wait_for(
        lambda: host._exception is not None or host.dismiss_result != "<unset>" or screen_is_settled(host, modal),
        pilot=pilot,
        description="rollback dialog settles after input",
    )
    if host._exception is not None:
        raise host._exception


async def _focused_closed_picker(modal: RollbackModal, host: _ModalHostApp, pilot) -> Select:
    await _wait_for_content_ready(modal, pilot)
    picker = modal.query_one(Select)
    modal.set_focus(picker)
    await wait_for(
        lambda: picker.has_focus and not picker.expanded and screen_is_settled(host, modal),
        pilot=pilot,
        description="closed turn picker focused",
    )
    return picker


@pytest.mark.parametrize("page_key", ["pagedown", "pageup"])
async def test_closed_picker_enter_page_batch_moves_like_separate_input(tmp_path: Path, page_key: str) -> None:
    initial_turn = 17
    turns = list(range(35))

    async def choose(*, batched: bool, run_dir: Path):
        run_dir.mkdir()
        modal = RollbackModal(
            tracker=_make_tracker_with_two_changes(run_dir),
            available_turns=turns,
            turn_prompts={i + 1: "long prompt " * (i % 10) for i in turns},
            cwd=str(run_dir),
            initial_selection=initial_turn,
        )
        host = _ModalHostApp(modal)
        async with host.run_test(size=(120, 40)) as pilot:
            picker = await _focused_closed_picker(modal, host, pilot)
            overlay = picker.query_one(OptionList)

            async def page():
                host.post_message(events.Key("enter", None))
                if not batched:
                    await _settle_rollback(host, modal, pilot)
                host.post_message(events.Key(page_key, None))
                await _settle_rollback(host, modal, pilot)
                assert picker.expanded and overlay.has_focus
                host.post_message(events.Key("enter", None))
                await _settle_rollback(host, modal, pilot)
                await wait_for(lambda: not picker.expanded and not modal._preview_refreshing, pilot=pilot)
                assert modal._selected_turn == picker.value
                return picker.value

            first = await page()
            await resize_when_settled(pilot, 84, 26)
            return first, await page()

    batched_value = await choose(batched=True, run_dir=tmp_path / "batched")
    separate_value = await choose(batched=False, run_dir=tmp_path / "separate")
    assert batched_value == separate_value
    assert batched_value[0] != initial_turn
    assert batched_value[1] != batched_value[0]


@pytest.mark.parametrize("reopen", [("enter", "enter"), ("tab", "shift+tab", "enter")])
async def test_open_picker_reopens_keeping_focus(tmp_path: Path, reopen: tuple[str, ...]) -> None:
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path),
        available_turns=[0, 1, 2],
        cwd=str(tmp_path),
        initial_selection=0,
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 40)) as pilot:
        picker = await _focused_closed_picker(modal, host, pilot)
        overlay = picker.query_one(OptionList)
        host.post_message(events.Key("enter", None))
        await _settle_rollback(host, modal, pilot)
        assert picker.expanded and overlay.has_focus
        if reopen[0] == "tab":
            # An uncommitted highlight must not survive leaving the picker.
            await pilot.press("up")
            assert overlay.highlighted == 1
        for key in reopen:
            host.post_message(events.Key(key, None))
        await _settle_rollback(host, modal, pilot)
        assert picker.expanded and overlay.has_focus
        assert picker.value == 0
        assert overlay.highlighted == 2


@pytest.mark.parametrize("direction", ["forward", "reverse"])
@pytest.mark.parametrize("stepwise", [True, False], ids=["stepwise", "burst"])
@pytest.mark.parametrize("with_tree", [True, False], ids=["tree", "no-tree"])
async def test_menu_tab_round_trip_uses_collapsed_focus_chain(
    tmp_path: Path, direction: str, stepwise: bool, with_tree: bool
) -> None:
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path),
        available_turns=[0, 1],
        cwd=str(tmp_path),
        initial_selection=0 if with_tree else 1,
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 40)) as pilot:
        picker = await _focused_closed_picker(modal, host, pilot)
        overlay = picker.query_one(OptionList)
        assert bool(list(modal.query(CheckableTree))) is with_tree
        chain = modal.focus_chain
        index = chain.index(picker)
        expected_first = chain[(index + (1 if direction == "forward" else -1)) % len(chain)]
        keys = ("tab", "shift+tab", "enter") if direction == "forward" else ("shift+tab", "tab", "enter")
        selected = picker.value
        host.post_message(events.Key("enter", None))
        await _settle_rollback(host, modal, pilot)
        assert picker.expanded and overlay.has_focus
        for position, key in enumerate(keys):
            host.post_message(events.Key(key, None))
            if stepwise:
                await _settle_rollback(host, modal, pilot)
                if position == 0:
                    assert not picker.expanded
                    assert modal.focused is expected_first
                elif position == 1:
                    assert modal.focused is picker
        await _settle_rollback(host, modal, pilot)
        assert host.dismiss_result == "<unset>"
        assert picker.value == selected
        assert picker.expanded and overlay.has_focus


@pytest.mark.parametrize("clicks", [3, 4], ids=["triple", "quad"])
@pytest.mark.parametrize("batched", [True, False], ids=["burst", "stepwise"])
async def test_menu_option_click_chain_never_confirms_exposed_button(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, clicks: int, batched: bool
) -> None:
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path),
        available_turns=list(range(11)),
        cwd=str(tmp_path),
        initial_selection=10,
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 20)) as pilot:
        picker = await _focused_closed_picker(modal, host, pilot)
        overlay = picker.query_one(OptionList)
        button = modal.query_one("#btn-rollback", Button)
        x, y = button.region.x + 6, button.region.y
        await pilot.press("enter")
        await wait_for(lambda: overlay.has_focus and screen_is_settled(host, modal), pilot=pilot)
        assert host.get_widget_at(x, y)[0] is overlay
        monkeypatch.setattr(host, "CLICK_CHAIN_TIME_THRESHOLD", 30)
        _click(host, x, y)
        await wait_for(
            lambda: not picker.expanded and not button.disabled and host.get_widget_at(x, y)[0] is button,
            pilot=pilot,
            description="option click closes menu and exposes confirm",
        )
        selected = picker.value
        assert selected != 10
        if batched:
            for _ in range(clicks - 1):
                _click(host, x, y)
            await wait_for(
                lambda: host._chained_clicks == clicks and screen_is_settled(host, modal),
                pilot=pilot,
                description="batched click chain processed",
            )
        else:
            for expected in range(2, clicks + 1):
                _click(host, x, y)
                await wait_for(
                    lambda expected=expected: host._chained_clicks == expected and screen_is_settled(host, modal),
                    pilot=pilot,
                    description="stepwise click chain processed",
                )
                assert host.dismiss_result == "<unset>"
                assert picker.has_focus and modal.focused is picker
        await _settle_rollback(host, modal, pilot)
        assert host.dismiss_result == "<unset>"
        assert host._chained_clicks == clicks
        assert picker.value == selected
        assert picker.has_focus and modal.focused is picker
        assert not button.has_focus
        assert not button.has_class("-active")


@pytest.mark.parametrize(
    "release", ["offset", "expired", "slow"], ids=["other-offset", "chain-window-expired", "slow-press"]
)
async def test_menu_option_click_chain_releases_independent_click(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, release: str
) -> None:
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path),
        available_turns=list(range(11)),
        cwd=str(tmp_path),
        initial_selection=10,
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 20)) as pilot:
        picker = await _focused_closed_picker(modal, host, pilot)
        overlay = picker.query_one(OptionList)
        button = modal.query_one("#btn-rollback", Button)
        x, y = button.region.x + 6, button.region.y
        await pilot.press("enter")
        await wait_for(lambda: overlay.has_focus and screen_is_settled(host, modal), pilot=pilot)
        assert host.get_widget_at(x, y)[0] is overlay
        monkeypatch.setattr(host, "CLICK_CHAIN_TIME_THRESHOLD", 30)
        _click(host, x, y)
        await wait_for(
            lambda: not picker.expanded and not button.disabled and host.get_widget_at(x, y)[0] is button,
            pilot=pilot,
            description="option click closes menu and exposes confirm",
        )
        selected = picker.value
        for expected in (2, 3):
            _click(host, x, y)
            await wait_for(
                lambda expected=expected: host._chained_clicks == expected and screen_is_settled(host, modal),
                pilot=pilot,
                description="option click chain processed",
            )
        assert host.dismiss_result == "<unset>"
        if release == "offset":
            fx, fy = button.region.x + 2, button.region.y + 1
            assert (fx, fy) != (x, y)
            assert host.get_widget_at(fx, fy)[0] is button
            _click(host, fx, fy)
        else:
            last_time = host._click_chain_last_time
            expired = last_time + host.CLICK_CHAIN_TIME_THRESHOLD + 1
            if release == "expired":
                _click(host, x, y, when=expired)
            else:
                _click(host, x, y, when=last_time + 1, up_when=expired)
        await wait_for(lambda: host.dismiss_result != "<unset>", pilot=pilot, description="independent click confirms")
        assert host.dismiss_result == (selected, False, None)


async def test_queued_option_release_does_not_swallow_later_independent_click(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path),
        available_turns=list(range(11)),
        cwd=str(tmp_path),
        initial_selection=10,
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 20)) as pilot:
        picker = await _focused_closed_picker(modal, host, pilot)
        overlay = picker.query_one(OptionList)
        button = modal.query_one("#btn-rollback", Button)
        x, y = button.region.x + 6, button.region.y
        await pilot.press("enter")
        await wait_for(lambda: overlay.has_focus and screen_is_settled(host, modal), pilot=pilot)
        assert host.get_widget_at(x, y)[0] is overlay
        monkeypatch.setattr(host, "CLICK_CHAIN_TIME_THRESHOLD", 5.0)
        _click(host, x, y, when=monotonic() - 6.0)
        await wait_for(
            lambda: not picker.expanded and not button.disabled and host.get_widget_at(x, y)[0] is button,
            pilot=pilot,
            description="queued option release closes menu and enables exposed confirm",
        )
        selected = picker.value
        assert selected != 10
        _click(host, x, y)
        await wait_for(
            lambda: host.dismiss_result != "<unset>",
            pilot=pilot,
            description="later independent click confirms despite queued option release",
        )
        assert host.dismiss_result == (selected, False, None)


async def test_chain_disabled_second_click_keeps_third_click_protected(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    gates: list[asyncio.Event] = []
    blocking = False

    async def refresh() -> bool:
        if not blocking:
            return False
        gate = asyncio.Event()
        gates.append(gate)
        await gate.wait()
        return False

    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path),
        available_turns=list(range(11)),
        cwd=str(tmp_path),
        initial_selection=10,
        attribution_refresh=refresh,
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 20)) as pilot:
        try:
            picker = await _focused_closed_picker(modal, host, pilot)
            overlay = picker.query_one(OptionList)
            button = modal.query_one("#btn-rollback", Button)
            x, y = button.region.x + 6, button.region.y
            await pilot.press("enter")
            await wait_for(lambda: overlay.has_focus and screen_is_settled(host, modal), pilot=pilot)
            assert host.get_widget_at(x, y)[0] is overlay
            blocking = True
            base = monotonic() - 0.70
            _click(host, x, y, when=base)
            await wait_for(
                lambda: (
                    len(gates) >= 1
                    and not picker.expanded
                    and button.disabled
                    and host.get_widget_at(x, y)[0] is button
                ),
                pilot=pilot,
                description="option click closed menu and disabled confirm while preview loads",
            )
            selected = picker.value
            assert selected != 10
            _click(host, x, y, when=base + 0.35)
            await wait_for(lambda: host._chained_clicks == 2, pilot=pilot, description="disabled second click chained")
            assert button.disabled
            assert host.dismiss_result == "<unset>"
            gates[0].set()
            await wait_for(
                lambda: not button.disabled and screen_is_settled(host, modal),
                pilot=pilot,
                description="projection released and confirm enabled",
            )
            _click(host, x, y, when=base + 0.60)
            await wait_for(lambda: host._chained_clicks == 3, pilot=pilot, description="third click chained")
            await _settle_rollback(host, modal, pilot)
            assert host.dismiss_result == "<unset>"
            assert picker.has_focus and modal.focused is picker
        finally:
            for gate in gates:
                gate.set()


@pytest.mark.parametrize(
    ("down_dx", "up_dx"),
    [(0, 0), (0, 1), (1, 0), (1, 1)],
    ids=["same", "origin-to-offset", "offset-to-origin", "offset"],
)
async def test_chain_slow_press_across_threshold_keeps_valid_press_identity(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, down_dx: int, up_dx: int
) -> None:
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path),
        available_turns=list(range(11)),
        cwd=str(tmp_path),
        initial_selection=10,
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 20)) as pilot:
        picker = await _focused_closed_picker(modal, host, pilot)
        overlay = picker.query_one(OptionList)
        button = modal.query_one("#btn-rollback", Button)
        x, y = button.region.x + 6, button.region.y
        await pilot.press("enter")
        await wait_for(lambda: overlay.has_focus and screen_is_settled(host, modal), pilot=pilot)
        assert host.get_widget_at(x, y)[0] is overlay
        monkeypatch.setattr(host, "CLICK_CHAIN_TIME_THRESHOLD", 30)
        _click(host, x, y)
        await wait_for(
            lambda: not picker.expanded and not button.disabled and host.get_widget_at(x, y)[0] is button,
            pilot=pilot,
            description="option click closes menu and exposes confirm",
        )
        selected = picker.value
        assert selected != 10
        last_time = host._click_chain_last_time
        assert host.get_widget_at(x + down_dx, y)[0] is button
        assert host.get_widget_at(x + up_dx, y)[0] is button
        down = events.MouseDown(None, x + down_dx, y, 0, 0, 1, False, False, False)
        down.time = last_time + 1
        up = events.MouseUp(None, x + up_dx, y, 0, 0, 1, False, False, False)
        up.time = last_time + 31
        host.post_message(down)
        host.post_message(up)
        await wait_for(lambda: host.dismiss_result != "<unset>", pilot=pilot, description="slow press confirms")
        assert host.dismiss_result == (selected, False, None)


@pytest.mark.parametrize(
    ("down_dx", "up_dx"),
    [(0, 0), (0, 1), (1, 0), (1, 1)],
    ids=["same", "origin-to-offset", "offset-to-origin", "offset"],
)
async def test_disabled_confirm_press_released_after_unlock_and_chain_window_stays_inert(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, down_dx: int, up_dx: int
) -> None:
    gates: list[asyncio.Event] = []
    blocking = False

    async def refresh() -> bool:
        if not blocking:
            return False
        gate = asyncio.Event()
        gates.append(gate)
        await gate.wait()
        return False

    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path),
        available_turns=list(range(11)),
        cwd=str(tmp_path),
        initial_selection=10,
        attribution_refresh=refresh,
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 20)) as pilot:
        try:
            picker = await _focused_closed_picker(modal, host, pilot)
            overlay = picker.query_one(OptionList)
            button = modal.query_one("#btn-rollback", Button)
            x, y = button.region.x + 6, button.region.y
            await pilot.press("enter")
            await wait_for(lambda: overlay.has_focus and screen_is_settled(host, modal), pilot=pilot)
            assert host.get_widget_at(x, y)[0] is overlay
            monkeypatch.setattr(host, "CLICK_CHAIN_TIME_THRESHOLD", 30)
            blocking = True
            _click(host, x, y)
            await wait_for(
                lambda: (
                    len(gates) >= 1
                    and not picker.expanded
                    and button.disabled
                    and modal._preview_refreshing
                    and host.get_widget_at(x, y)[0] is button
                ),
                pilot=pilot,
                description="option click closed menu, blocked preview and disabled confirm",
            )
            selected = picker.value
            assert selected != 10
            last_time = host._click_chain_last_time
            seen: list[tuple[str, float]] = []
            handle = modal._handle_pointer

            def record(target: Widget, event: events.MouseDown | events.MouseUp | events.Click) -> bool:
                if isinstance(event, (events.MouseDown, events.MouseUp)):
                    seen.append((type(event).__name__, event.time))
                return handle(target, event)

            monkeypatch.setattr(modal, "_handle_pointer", record)
            down_time = last_time + 1
            assert host.get_widget_at(x + down_dx, y)[0] is button
            down = events.MouseDown(None, x + down_dx, y, 0, 0, 1, False, False, False)
            down.time = down_time
            host.post_message(down)
            await wait_for(
                lambda: ("MouseDown", down_time) in seen, pilot=pilot, description="disabled press processed"
            )
            await pilot.pause()
            assert button.disabled
            assert picker.has_focus and modal.focused is picker
            gates[0].set()
            await wait_for(
                lambda: (
                    not button.disabled
                    and not modal._preview_refreshing
                    and host.get_widget_at(x, y)[0] is button
                    and screen_is_settled(host, modal)
                ),
                pilot=pilot,
                description="projection released and confirm enabled",
            )
            up_time = last_time + 31
            assert host.get_widget_at(x + up_dx, y)[0] is button
            up = events.MouseUp(None, x + up_dx, y, 0, 0, 1, False, False, False)
            up.time = up_time
            host.post_message(up)
            await wait_for(lambda: ("MouseUp", up_time) in seen, pilot=pilot, description="release processed")
            await pilot.pause()
            await wait_for(
                lambda: host.dismiss_result != "<unset>" or screen_is_settled(host, modal),
                pilot=pilot,
                description="post-release state settled",
            )
            assert host.dismiss_result == "<unset>"
            assert host.screen is modal
            assert picker.has_focus and modal.focused is picker
            host.post_message(events.Key("enter", None))
            await _settle_rollback(host, modal, pilot)
            assert host.dismiss_result == "<unset>"
            assert picker.expanded and overlay.has_focus
        finally:
            for gate in gates:
                gate.set()


async def test_closed_picker_enter_a_batch_then_b_selects_ab_and_reopen_clears_query(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("textual.widgets._select.Timer", _SearchClock().timer)
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path),
        available_turns=[0, 1, 2],
        cwd=str(tmp_path),
        initial_selection=0,
        turn_prompts={1: "other", 2: "b first", 3: "zab turn"},
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 40)) as pilot:
        picker = await _focused_closed_picker(modal, host, pilot)
        overlay = picker.query_one(OptionList)
        host.post_message(events.Key("enter", None))
        host.post_message(events.Key("a", "a"))
        await _settle_rollback(host, modal, pilot)
        assert picker.expanded and overlay.has_focus
        host.post_message(events.Key("b", "b"))
        await _settle_rollback(host, modal, pilot)
        host.post_message(events.Key("enter", None))
        await _settle_rollback(host, modal, pilot)
        assert not picker.expanded and picker.has_focus
        assert picker.value == 2
        await wait_for(lambda: modal._selected_turn == 2 and not modal._preview_refreshing, pilot=pilot)
        # Reopening starts a fresh search: "b" alone must pick "b first", not extend "ab".
        host.post_message(events.Key("enter", None))
        await _settle_rollback(host, modal, pilot)
        assert picker.expanded and overlay.has_focus
        host.post_message(events.Key("b", "b"))
        await _settle_rollback(host, modal, pilot)
        host.post_message(events.Key("enter", None))
        await _settle_rollback(host, modal, pilot)
        assert not picker.expanded and picker.has_focus
        assert picker.value == 1


class _ControlledSearchTimer:
    """Deterministic stand-in for SelectOverlay's search-reset timer."""

    def __init__(self, clock: _SearchClock, interval: float, callback: Callable[[], None] | None) -> None:
        self._clock = clock
        self._interval = interval
        self._callback = callback
        self._deadline: float | None = None

    def _start(self) -> None:
        self._deadline = self._clock.now + self._interval

    def reset(self) -> None:
        self._deadline = self._clock.now + self._interval

    def stop(self) -> None:
        self._deadline = None

    def expire_if_due(self) -> None:
        if self._deadline is None or self._deadline > self._clock.now:
            return
        self._deadline = self._clock.now + self._interval
        if self._callback is not None:
            self._callback()


class _SearchClock:
    """Virtual time for the turn picker's search timer; only explicit steps advance it."""

    def __init__(self) -> None:
        self.now = 0.0
        self.timers: list[_ControlledSearchTimer] = []

    def timer(
        self,
        target: object,
        interval: float,
        *,
        callback: Callable[[], None] | None = None,
    ) -> _ControlledSearchTimer:
        timer = _ControlledSearchTimer(self, interval, callback)
        self.timers.append(timer)
        return timer

    def advance(self, seconds: float) -> None:
        self.now += seconds
        for timer in self.timers:
            timer.expire_if_due()


@pytest.mark.parametrize("batched", [False, True])
@pytest.mark.parametrize("navigation", ["up", "down", "home", "end", "pageup", "pagedown"])
async def test_picker_search_survives_navigation_key_with_controlled_timer(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, navigation: str, batched: bool
) -> None:
    """A navigation key restarts the search window, so "a" + navigation + "b" selects "ab"."""
    import textual.widgets._select as select_module

    clock = _SearchClock()
    monkeypatch.setattr(select_module, "Timer", clock.timer)
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path),
        available_turns=[0, 1],
        cwd=str(tmp_path),
        turn_prompts={1: "b first", 2: "ab test"},
        initial_selection=0,
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 40)) as pilot:
        picker = await _focused_closed_picker(modal, host, pilot)
        overlay = picker.query_one(OptionList)
        host.post_message(events.Key("enter", None))
        await _settle_rollback(host, modal, pilot)
        assert picker.expanded and overlay.has_focus
        for key, elapsed in (("a", 0.45), (navigation, 0.50), ("b", 0.52)):
            if not batched:
                clock.advance(elapsed)
            host.post_message(events.Key(key, key if len(key) == 1 else None))
            if not batched:
                await _settle_rollback(host, modal, pilot)
        clock.advance(0.08)
        host.post_message(events.Key("enter", None))
        await _settle_rollback(host, modal, pilot)
        assert not picker.expanded and picker.has_focus
        assert picker.value == 1
        await wait_for(
            lambda: modal._selected_turn == 1 and not modal._preview_refreshing,
            pilot=pilot,
            description="searched turn preview loads",
        )


@pytest.mark.parametrize("same_turn", [True, False], ids=["current", "other"])
@pytest.mark.parametrize("repaint", [False, True])
async def test_double_click_turn_option_keeps_picker_focus_and_enter_reopens(
    tmp_path: Path, same_turn: bool, repaint: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A second click in the same burst may still hit the closed overlay; it must not steal focus."""
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path),
        available_turns=[0, 1],
        cwd=str(tmp_path),
        turn_prompts={1: "first prompt", 2: "second prompt"},
        initial_selection=1,
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(100, 36)) as pilot:
        picker = await _focused_closed_picker(modal, host, pilot)
        overlay = picker.query_one(OptionList)
        host.post_message(events.Key("enter", None))
        await _settle_rollback(host, modal, pilot)
        assert picker.expanded and overlay.has_focus
        monkeypatch.setattr(host, "CLICK_CHAIN_TIME_THRESHOLD", 30)
        expected = 1 if same_turn else 0
        row = 1 - expected
        x, y = overlay.content_region.x + 1, overlay.content_region.y + row
        assert host.get_widget_at(x, y)[0] is overlay
        assert modal.get_style_at(x, y).meta.get("option") == row
        _click(host, x, y)
        if repaint:
            await _settle_rollback(host, modal, pilot)
            assert host.get_widget_at(x, y)[0] is not overlay
        _click(host, x, y)
        await _settle_rollback(host, modal, pilot)
        await wait_for(
            lambda: picker.value == expected and not picker.expanded and not modal._preview_refreshing,
            pilot=pilot,
            description="double-clicked turn option commits",
        )
        await wait_for(lambda: screen_is_settled(host, modal), pilot=pilot, description="rollback dialog settles")
        assert picker.has_focus
        host.post_message(events.Key("enter", None))
        await _settle_rollback(host, modal, pilot)
        assert picker.expanded and overlay.has_focus


@pytest.mark.parametrize(
    ("down", "up", "enter"),
    [(1, 0, True), (1, 0, False), (0, 1, False), (0, 1, True), (0, 0, True), (1, 1, False), (1, -1, False)],
)
async def test_menu_second_press_cannot_arm_exposed_confirm(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, down: int, up: int, enter: bool
) -> None:
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path),
        available_turns=list(range(11)),
        cwd=str(tmp_path),
        initial_selection=10,
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 20)) as pilot:
        picker = await _focused_closed_picker(modal, host, pilot)
        button = modal.query_one("#btn-rollback", Button)
        overlay = picker.query_one(OptionList)
        x, y = button.region.x + 6, button.region.y
        await pilot.press("enter")
        await wait_for(lambda: overlay.has_focus and screen_is_settled(host, modal), pilot=pilot)
        assert host.get_widget_at(x, y)[0] is overlay
        monkeypatch.setattr(host, "CLICK_CHAIN_TIME_THRESHOLD", 30)
        _click(host, x, y)
        await wait_for(
            lambda: not picker.expanded and not button.disabled and host.get_widget_at(x, y)[0] is button, pilot=pilot
        )
        selected = picker.value
        assert selected != 10 and picker.has_focus
        assert host.get_widget_at(x + down, y)[0] is button
        end = x + up if up >= 0 else button.region.right + 1
        host.post_message(events.MouseDown(None, x + down, y, 0, 0, 1, False, False, False))
        if enter:
            host.post_message(events.Key("enter", None))
        if end != x + down:
            host.post_message(events.MouseMove(None, end, y, end - x - down, 0, 1, False, False, False))
        host.post_message(events.MouseUp(None, end, y, 0, 0, 1, False, False, False))
        await _settle_rollback(host, modal, pilot)
        if down == up == 1:
            await wait_for(lambda: host.dismiss_result != "<unset>", pilot=pilot)
            assert host.dismiss_result == (selected, False, None)
            return
        assert host.dismiss_result == "<unset>"
        assert picker.expanded is enter
        assert overlay.has_focus if enter else picker.has_focus
        if up < 0:
            # A drag out produces no Click. The next press stands alone.
            _click(host, x, y)
            await wait_for(lambda: host.dismiss_result != "<unset>", pilot=pilot)
            assert host.dismiss_result == (selected, False, None)


@pytest.mark.parametrize("draft", ["draft", "/rollback 2"])
@pytest.mark.parametrize("focus_target", ["input", "send_button"])
async def test_backdrop_cancel_keeps_draft_and_accepts_next_fresh_enter(draft: str, focus_target: str) -> None:
    app = _InputBarApp()
    async with app.run_test(size=(90, 24)) as pilot:
        main = app.screen
        bar = app.query_one(InputBar)
        bar.value = draft
        bar.focus_input()
        await wait_for(lambda: bar.query_one("#chat-input").has_focus and bar.value == draft, pilot=pilot)
        if focus_target == "send_button":
            await pilot.press("tab")
            await wait_for(lambda: app.focused is not None and app.focused.id == "send-btn", pilot=pilot)
        dialog = RollbackConfirmDialog()
        results: list[bool | None] = []
        await app.push_screen(dialog, results.append)
        await wait_for(lambda: dialog.is_mounted and screen_is_settled(app, dialog), pilot=pilot)
        assert app.get_widget_at(1, 1)[0] is dialog
        late_enter = events.Key("enter", None)
        app.post_message(events.MouseDown(None, 1, 1, 0, 0, 1, False, False, False))
        app.post_message(events.Key("enter", None))
        app.post_message(events.MouseUp(None, 1, 1, 0, 0, 1, False, False, False))
        app.post_message(events.Key("enter", None))
        await wait_for(lambda: app.screen is main and screen_is_settled(app, main) and bool(results), pilot=pilot)
        assert results == [False]
        expected_focus = "send-btn" if focus_target == "send_button" else "chat-input"
        assert app.focused is not None and app.focused.id == expected_focus
        app.post_message(late_enter)
        await pilot.pause()
        assert app.submitted == []
        assert bar.value == draft
        await pilot.press("enter")
        await wait_for(lambda: app.submitted == [draft], pilot=pilot, description="fresh Enter submits the draft")
        assert bar.value == ""


@pytest.mark.parametrize("dialog_type", [RollbackConfirmDialog, RollbackNoticeDialog])
@pytest.mark.parametrize("first", ["tab", "right", "click", "outside", "enter"])
async def test_rollback_confirm_first_decision_wins(dialog_type: type[RollbackConfirmDialog], first: str) -> None:
    """A later activation cannot change a rejection into consent or vice versa."""
    dialog = dialog_type()
    results: list[bool | None] = []

    class Host(App):
        def on_mount(self) -> None:
            self.push_screen(dialog, results.append)

    async with Host().run_test(size=(90, 24)) as pilot:
        app = pilot.app
        await wait_for(
            lambda: (
                dialog.is_mounted
                and dialog.focused is not None
                and dialog.focused.id == "confirm-yes"
                and screen_is_settled(app, dialog)
            ),
            pilot=pilot,
        )
        container = dialog.query_one("#confirm-container").region
        assert container.width == (64 if dialog_type is RollbackNoticeDialog else 43)
        assert container.center == pytest.approx(dialog.region.center, abs=1)
        if first == "outside":
            assert app.get_widget_at(1, 1)[0] is dialog
            _click(app, 1, 1)
            app.post_message(events.Key("enter", None))
        elif first == "click":
            for name in ("confirm-no", "confirm-yes"):
                button = dialog.query_one(f"#{name}", Button)
                _click(app, button.region.x + 1, button.region.y + 1)
        else:
            for key in (first, "enter", "right", "enter"):
                app.post_message(events.Key(key, None))
        await wait_for(lambda: bool(results), pilot=pilot)
        assert results == [first == "enter"]


# ---------------------------------------------------------------------------
# Turn selection during asynchronous preview loading
# ---------------------------------------------------------------------------


def _make_tracker_with_three_turns(tmp_path: Path) -> MutationTracker:
    """Build a tracker with one distinct file change in each of three turns.

    Targets ``2``, ``1`` and ``0`` revert ``[c]``, ``[b, c]`` and
    ``[a, b, c]`` respectively, so every turn choice has its own preview.
    """
    store = SnapshotStore(tmp_path)
    tracker = MutationTracker(store)
    for turn, name in ((1, "a.txt"), (2, "b.txt"), (3, "c.txt")):
        path = tmp_path / name
        path.write_text(f"{name}-original", encoding="utf-8")
        tracker.start_turn(turn)
        mutation = tracker.record(str(path), MutationOp.MODIFY, MutationSource.EDIT_FILE, f"call-{name}")
        assert mutation is not None
        path.write_text(f"{name}-changed", encoding="utf-8")
        tracker.record_after(mutation)
    tracker.start_turn(4)
    return tracker


@pytest.mark.asyncio
async def test_late_old_pane_selection_message_cannot_change_new_turn_selection(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A queued selection message from the replaced pane must not alter
    the new turn's checked files or footer state."""
    tracker = _make_tracker_with_three_turns(tmp_path)
    gates: list[asyncio.Event] = []
    blocking = False

    async def refresh() -> bool:
        if not blocking:
            return False
        gate = asyncio.Event()
        gates.append(gate)
        await gate.wait()
        return False

    modal = RollbackModal(
        tracker=tracker,
        available_turns=[0, 1, 2],
        cwd=str(tmp_path),
        initial_selection=0,
        attribution_refresh=refresh,
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 40)) as pilot:
        try:
            await _wait_for_content_ready(modal, pilot)
            old_pane = modal.query_one(DiffPeriodPane)
            assert old_pane.selected_paths() == [
                str(tmp_path / "a.txt"),
                str(tmp_path / "b.txt"),
                str(tmp_path / "c.txt"),
            ]
            captured: list[DiffPeriodPane.SelectionChanged] = []
            original_post = old_pane.post_message

            def capture(message: object) -> bool:
                if isinstance(message, DiffPeriodPane.SelectionChanged):
                    captured.append(message)
                    return True
                return original_post(message)

            monkeypatch.setattr(old_pane, "post_message", capture)
            blocking = True
            select = modal.query_one("#rollback-turn-select", Select)
            select.value = 2
            await wait_for(lambda: len(gates) >= 1, description="new turn preview blocked")

            # The old pane changes while the new turn is loading; hold its
            # notification until the replacement pane is on screen.
            old_pane.set_all_checked(False)
            gates[0].set()
            await wait_for(
                lambda: (
                    modal.query_one(DiffPeriodPane) is not old_pane
                    and modal.query_one("#btn-rollback", Button).disabled is False
                ),
                pilot=pilot,
                description="new turn preview ready",
            )
            new_pane = modal.query_one(DiffPeriodPane)
            new_paths = [str(tmp_path / "c.txt")]
            cb = modal.query_one("#revert-checkbox", Checkbox)
            assert new_pane.selected_paths() == new_paths
            assert cb.value is True
            assert "Also restore 1 file" in str(cb.label)

            for message in captured:
                modal.post_message(message)
            await pilot.pause()
            assert new_pane.selected_paths() == new_paths
            assert cb.value is True
            assert "Also restore 1 file" in str(cb.label)

            modal.query_one("#btn-rollback", Button).press()
            await wait_for(
                lambda: host.dismiss_result != "<unset>",
                pilot=pilot,
                description="new turn confirmed",
            )
        finally:
            for gate in gates:
                gate.set()
    assert host.dismiss_result == (2, True, new_paths)


@pytest.mark.asyncio
@pytest.mark.parametrize("final_target", [2, 0], ids=["back-to-a", "new-c"])
async def test_turn_picker_continues_selecting_during_blocked_load_and_publishes_latest(
    tmp_path: Path,
    final_target: int,
) -> None:
    """While a turn's preview load is blocked, confirmation is impossible,
    another turn can still be chosen (including back to the same turn), and
    only the newest selection is published and confirmed."""
    tracker = _make_tracker_with_three_turns(tmp_path)
    gates: list[asyncio.Event] = []
    blocking = False

    async def refresh() -> bool:
        if not blocking:
            return False
        gate = asyncio.Event()
        gates.append(gate)
        await gate.wait()
        return False

    modal = RollbackModal(
        tracker=tracker,
        available_turns=[0, 1, 2],
        cwd=str(tmp_path),
        initial_selection=2,
        attribution_refresh=refresh,
    )
    host = _ModalHostApp(modal)
    initial_paths = [str(tmp_path / "c.txt")]
    expected_final = {
        2: initial_paths,
        0: [str(tmp_path / "a.txt"), str(tmp_path / "b.txt"), str(tmp_path / "c.txt")],
    }[final_target]
    async with host.run_test(size=(120, 40)) as pilot:
        try:
            await _wait_for_content_ready(modal, pilot)
            initial_pane = modal.query_one(DiffPeriodPane)
            assert initial_pane.selected_paths() == initial_paths
            select = modal.query_one("#rollback-turn-select", Select)
            button = modal.query_one("#btn-rollback", Button)
            cb = modal.query_one("#revert-checkbox", Checkbox)

            blocking = True
            select.value = 1
            await wait_for(lambda: len(gates) >= 1, description="blocked turn preview starts")
            assert button.disabled is True
            assert cb.disabled is True
            assert modal.query_one(DiffPeriodPane).is_disabled is True
            button.press()
            await asyncio.sleep(0)
            assert host.dismiss_result == "<unset>"
            assert modal.check_action("toggle_check", ()) is False

            select.value = final_target
            assert select.value == final_target
            gates[0].set()
            await wait_for(lambda: len(gates) >= 2, description="latest turn preview starts")

            # The superseded preview must not replace the displayed pane
            # while the newest request is still loading.
            mounted_panes = list(modal.query(DiffPeriodPane))
            assert len(mounted_panes) == 1
            assert mounted_panes[0].selected_paths() == initial_paths
            assert button.disabled is True

            gates[1].set()
            await wait_for(
                lambda: (
                    not button.disabled
                    and not cb.disabled
                    and not modal.query_one(DiffPeriodPane).is_disabled
                    and modal.query_one(DiffPeriodPane).selected_paths() == expected_final
                ),
                pilot=pilot,
                description="latest turn preview published",
            )
            assert select.value == final_target
            await click_when_settled(pilot, "#btn-rollback")
            await wait_for(
                lambda: host.dismiss_result != "<unset>",
                pilot=pilot,
                description="latest turn confirmed",
            )
        finally:
            for gate in gates:
                gate.set()
    assert host.dismiss_result == (final_target, True, expected_final)


@pytest.mark.asyncio
async def test_stale_preview_failure_does_not_replace_newer_turn_selection(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A failure from a superseded turn request must not show an error or
    clear the preview while the newest selection is loading."""
    import chrys.app.tui.screens.diff.rollback_modal as rollback_module

    tracker = _make_tracker_with_three_turns(tmp_path)
    original_build = rollback_module._build_preview_state

    def fail_stale_turn(tracker: MutationTracker, target_turn: int, cwd: str, augment=None):
        if target_turn == 1:
            raise RuntimeError("stale turn preview failed")
        return original_build(tracker, target_turn, cwd, augment)

    monkeypatch.setattr(rollback_module, "_build_preview_state", fail_stale_turn)
    gates: list[asyncio.Event] = []
    blocking = False

    async def refresh() -> bool:
        if not blocking:
            return False
        gate = asyncio.Event()
        gates.append(gate)
        await gate.wait()
        return False

    modal = RollbackModal(
        tracker=tracker,
        available_turns=[0, 1, 2],
        cwd=str(tmp_path),
        initial_selection=2,
        attribution_refresh=refresh,
    )
    host = _ModalHostApp(modal)
    initial_paths = [str(tmp_path / "c.txt")]
    latest_paths = [str(tmp_path / "a.txt"), str(tmp_path / "b.txt"), str(tmp_path / "c.txt")]
    async with host.run_test(size=(120, 40)) as pilot:
        try:
            await _wait_for_content_ready(modal, pilot)
            select = modal.query_one("#rollback-turn-select", Select)
            button = modal.query_one("#btn-rollback", Button)

            blocking = True
            select.value = 1
            await wait_for(lambda: len(gates) >= 1, description="stale turn preview blocked")
            select.value = 0
            gates[0].set()
            await wait_for(lambda: len(gates) >= 2, description="latest turn preview blocked")

            # The stale turn already failed while the newest request is queued.
            assert list(modal.query("#rollback-preview-error")) == []
            assert modal.query_one(DiffPeriodPane).selected_paths() == initial_paths
            assert button.disabled is True

            gates[1].set()
            await wait_for(
                lambda: not button.disabled and modal.query_one(DiffPeriodPane).selected_paths() == latest_paths,
                pilot=pilot,
                description="latest turn preview recovers",
            )
            assert list(modal.query("#rollback-preview-error")) == []
            await click_when_settled(pilot, "#btn-rollback")
            await wait_for(
                lambda: host.dismiss_result != "<unset>",
                pilot=pilot,
                description="latest turn confirmed after stale failure",
            )
        finally:
            for gate in gates:
                gate.set()
    assert host.dismiss_result == (0, True, latest_paths)


@pytest.mark.asyncio
async def test_cancel_during_blocked_turn_preview_releases_fenced_work(
    tmp_path: Path,
) -> None:
    """Cancelling while a turn preview is loading dismisses at once and
    leaves no fenced projection or late result behind."""
    tracker = _make_tracker_with_three_turns(tmp_path)
    gates: list[asyncio.Event] = []
    blocking = False

    async def refresh() -> bool:
        if not blocking:
            return False
        gate = asyncio.Event()
        gates.append(gate)
        await gate.wait()
        return False

    acquired: list[str] = []
    released: list[str] = []

    async def acquire_projection() -> str:
        owner = f"preview-{len(acquired)}"
        acquired.append(owner)
        return owner

    def release_projection(owner: str) -> None:
        released.append(owner)

    modal = RollbackModal(
        tracker=tracker,
        available_turns=[0, 1, 2],
        cwd=str(tmp_path),
        initial_selection=2,
        attribution_refresh=refresh,
    )
    modal._projection_acquire = acquire_projection
    modal._projection_release = release_projection
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 40)) as pilot:
        try:
            await _wait_for_content_ready(modal, pilot)
            assert acquired == released
            baseline = len(acquired)
            select = modal.query_one("#rollback-turn-select", Select)

            blocking = True
            select.value = 1
            await wait_for(
                lambda: len(gates) >= 1 and len(acquired) == baseline + 1,
                description="turn preview blocked under fence",
            )
            assert len(released) == baseline

            host.post_message(events.Key("escape", None))
            await wait_for(
                lambda: host.screen is not modal and not modal.is_attached,
                description="modal dismisses while turn preview is blocked",
            )
            assert host.dismiss_result is None
            assert len(released) == baseline

            gates[0].set()
            await wait_for(
                lambda: len(released) == baseline + 1,
                description="cancelled turn preview releases its projection",
            )
            await pilot.pause()
            assert acquired == released
            assert len(gates) == 1
            assert host.screen is not modal
            assert host.dismiss_result is None
            assert list(modal.query("#rollback-preview-error")) == []
        finally:
            for gate in gates:
                gate.set()


# ---------------------------------------------------------------------------
# Input ordering across deferred loads, tree folders and picker clicks
# ---------------------------------------------------------------------------


def _make_tracker_with_nested_changes(tmp_path: Path) -> MutationTracker:
    """Create a folder with two files plus a root file, all changed in turn 1."""
    tracker = MutationTracker(SnapshotStore(tmp_path))
    (tmp_path / "a").mkdir()
    tracker.start_turn(1)
    for name in ("a/a.txt", "a/b.txt", "z.txt"):
        path = tmp_path / name
        path.write_text("old", encoding="utf-8")
        mutation = tracker.record(str(path), MutationOp.MODIFY, MutationSource.EDIT_FILE, name)
        assert mutation is not None
        path.write_text("new", encoding="utf-8")
        tracker.record_after(mutation)
    tracker.start_turn(2)
    return tracker


def _make_tracker_with_sibling_folders(tmp_path: Path) -> MutationTracker:
    """Create two sibling folders and a root file, all changed in turn 1."""
    tracker = MutationTracker(SnapshotStore(tmp_path))
    (tmp_path / "a").mkdir()
    (tmp_path / "c").mkdir()
    tracker.start_turn(1)
    for name in ("a/a.txt", "a/b.txt", "c/c.txt", "z.txt"):
        path = tmp_path / name
        path.write_text("old", encoding="utf-8")
        mutation = tracker.record(str(path), MutationOp.MODIFY, MutationSource.EDIT_FILE, name)
        assert mutation is not None
        path.write_text("new", encoding="utf-8")
        tracker.record_after(mutation)
    tracker.start_turn(2)
    return tracker


def _deferred_rollback_modal(
    tmp_path: Path, tracker: MutationTracker, *, available_turns: list[int], initial_selection: int = 0
) -> RollbackModal:
    async def load_state() -> object:
        return SimpleNamespace(
            tracker=tracker,
            available_turns=available_turns,
            current_turn=2,
            workspace_cwd=str(tmp_path),
            turn_prompts={},
            plan_augment=None,
            attribution_refresh=None,
            projection_acquire=None,
            projection_release=None,
        )

    return RollbackModal(
        tracker=None,
        available_turns=[],
        cwd=str(tmp_path),
        initial_selection=initial_selection,
        load_state=load_state,
    )


async def _wait_for_rollback_ready(modal: RollbackModal, host: App, pilot) -> CheckableTree:
    await wait_for(
        lambda: (
            bool(modal.query(CheckableTree))
            and bool(modal.query(DiffPeriodPane))
            and not modal.query_one("#btn-rollback", Button).disabled
            and screen_is_settled(host, modal)
        ),
        pilot=pilot,
        description="rollback preview ready",
    )
    tree = modal.query_one(CheckableTree)
    await wait_for(lambda: bool(tree.root.children) and screen_is_settled(host, modal), pilot=pilot)
    return tree


def _fail_initial_preview_for_zero_turn(monkeypatch: pytest.MonkeyPatch) -> None:
    import chrys.app.tui.screens.diff.rollback_modal as rollback_module

    original_build = rollback_module._build_preview_state

    def fail_initial_preview(tracker: MutationTracker, target_turn: int, cwd: str, augment: object) -> object:
        if target_turn == 0:
            raise RuntimeError("injected initial preview projection failure")
        return original_build(tracker, target_turn, cwd, augment)

    monkeypatch.setattr(rollback_module, "_build_preview_state", fail_initial_preview)


@pytest.mark.parametrize("keyboard", [True, False], ids=["keyboard", "mouse"])
async def test_initial_preview_error_recovers_through_real_picker_and_confirms_latest(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, keyboard: bool
) -> None:
    tracker = _make_tracker_with_two_changes(tmp_path)
    _fail_initial_preview_for_zero_turn(monkeypatch)
    modal = _deferred_rollback_modal(tmp_path, tracker, available_turns=[0, 1], initial_selection=0)
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 40)) as pilot:
        await wait_for(
            lambda: (
                modal._content_ready and bool(modal.query("#rollback-preview-error")) and screen_is_settled(host, modal)
            ),
            pilot=pilot,
            description="mounted rollback preview failure is recoverable",
        )
        picker = modal.query_one("#rollback-turn-select", Select)
        button = modal.query_one("#btn-rollback", Button)
        assert not modal.query("#rollback-load-error")
        assert (
            modal.query_one("#rollback-preview-error", Static)
            .render()
            .plain.startswith("Error: unable to load this discard preview")
        )
        assert button.disabled
        button.press()
        await pilot.pause()
        assert host.dismiss_result == "<unset>"
        overlay = picker.query_one(OptionList)
        if keyboard:
            modal.set_focus(picker)
            await wait_for(lambda: picker.has_focus and screen_is_settled(host, modal), pilot=pilot)
            host.post_message(events.Key("enter", None))
            await wait_for(
                lambda: picker.expanded and overlay.has_focus and screen_is_settled(host, modal),
                pilot=pilot,
                description="turn menu opens for keyboard retry",
            )
            host.post_message(events.Key("up", None))
            host.post_message(events.Key("enter", None))
        else:
            title = picker.query_one("#label")
            x, y = title.region.center
            _click(host, int(x), int(y))
            await wait_for(
                lambda: picker.expanded and overlay.has_focus and screen_is_settled(host, modal),
                pilot=pilot,
                description="turn menu opens for mouse retry",
            )
            x = overlay.content_region.x + 1
            y = overlay.content_region.y
            assert host.get_widget_at(x, y)[0] is overlay
            assert modal.get_style_at(x, y).meta.get("option") == 0
            _click(host, x, y)
        await wait_for(
            lambda: (
                bool(modal.query("#rollback-diff-placeholder"))
                and not modal.query("#rollback-preview-error")
                and not button.disabled
                and screen_is_settled(host, modal)
            ),
            pilot=pilot,
            description="valid turn preview becomes confirmable",
        )
        assert picker.value == 1
        await click_when_settled(pilot, button)
        await wait_for(lambda: host.dismiss_result != "<unset>", pilot=pilot, description="rollback decision")
    assert host.dismiss_result == (1, False, None)


async def test_initial_preview_error_can_cancel_before_retry(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    tracker = _make_tracker_with_two_changes(tmp_path)
    _fail_initial_preview_for_zero_turn(monkeypatch)
    modal = _deferred_rollback_modal(tmp_path, tracker, available_turns=[0, 1], initial_selection=0)
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 40)) as pilot:
        await wait_for(
            lambda: (
                modal._content_ready and bool(modal.query("#rollback-preview-error")) and screen_is_settled(host, modal)
            ),
            pilot=pilot,
            description="mounted rollback preview failure is recoverable",
        )
        assert not modal.query("#rollback-load-error")
        assert modal.query_one("#btn-rollback", Button).disabled
        await pilot.press("escape")
        await wait_for(lambda: host.screen is not modal, pilot=pilot, description="cancel closes preview error")
    assert host.dismiss_result is None


async def test_deferred_file_switch_view_toggle_batch_cancels_and_toggles_new_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    tracker = _make_tracker_with_nested_changes(tmp_path)
    modal = _deferred_rollback_modal(tmp_path, tracker, available_turns=[0, 1])
    views_at_dismiss: dict[str, bool] = {}
    dismiss = modal.dismiss

    def record_dismiss(result: object | None = None) -> AwaitComplete:
        views_at_dismiss.update({view.path_after: view.split for view in modal.query(DiffView)})
        return dismiss(result)

    monkeypatch.setattr(modal, "dismiss", record_dismiss)
    host = _ModalHostApp(modal)
    old_file = str(tmp_path / "a" / "a.txt")
    new_file = str(tmp_path / "a" / "b.txt")
    async with host.run_test(size=(120, 40)) as pilot:
        tree = await _wait_for_rollback_ready(modal, host, pilot)
        modal.set_focus(tree)
        await wait_for(lambda: tree.has_focus and screen_is_settled(host, modal), pilot=pilot)
        assert tree.cursor_node is not None and tree.cursor_node.data.path == old_file
        for key in ("down", "enter", "space", "tab", "tab", "tab", "tab", "enter"):
            host.post_message(events.Key(key, " " if key == "space" else None))
        await _settle_rollback(host, modal, pilot)
        await wait_for(lambda: host.dismiss_result != "<unset>", pilot=pilot, description="rollback decision")
    assert host.dismiss_result is None
    assert views_at_dismiss == {old_file: True, new_file: False}


@pytest.mark.parametrize("deferred", [False, True], ids=["direct", "deferred"])
async def test_picker_title_click_then_up_enter_selects_kept_turn(tmp_path: Path, deferred: bool) -> None:
    tracker = _make_tracker_with_two_changes(tmp_path)
    modal = (
        _deferred_rollback_modal(tmp_path, tracker, available_turns=[0, 1])
        if deferred
        else RollbackModal(tracker=tracker, available_turns=[0, 1], cwd=str(tmp_path), initial_selection=0)
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 40)) as pilot:
        tree = await _wait_for_rollback_ready(modal, host, pilot)
        modal.set_focus(tree)
        await wait_for(lambda: tree.has_focus and screen_is_settled(host, modal), pilot=pilot)
        picker = modal.query_one(Select)
        x, y = picker.region.x + 5, picker.region.y + 1
        assert host.get_widget_at(x, y)[0].id == "label"
        _click(host, x, y)
        host.post_message(events.Key("up", None))
        host.post_message(events.Key("enter", None))
        await _settle_rollback(host, modal, pilot)
        assert not picker.expanded
        assert picker.value == 1
        button = modal.query_one("#btn-rollback", Button)
        await wait_for(
            lambda: not button.disabled and screen_is_settled(host, modal),
            pilot=pilot,
            description="previous turn preview ready",
        )
        await click_when_settled(pilot, button)
        await wait_for(lambda: host.dismiss_result != "<unset>", pilot=pilot, description="rollback decision")
    assert host.dismiss_result == (1, False, None)


@pytest.mark.parametrize("start_expanded", [True, False], ids=["menu-open", "menu-closed"])
@pytest.mark.parametrize("hit", ["blank-left", "blank-right", "label", "arrow"])
async def test_picker_title_hit_part_controls_click_behavior(tmp_path: Path, start_expanded: bool, hit: str) -> None:
    modal = RollbackModal(
        tracker=_make_tracker_with_two_changes(tmp_path),
        available_turns=list(range(35)),
        cwd=str(tmp_path),
        initial_selection=17,
    )
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 32)) as pilot:
        await _wait_for_content_ready(modal, pilot)
        picker = modal.query_one(Select)
        overlay = picker.query_one(OptionList)
        modal.set_focus(picker)
        await _settle_rollback(host, modal, pilot)
        if start_expanded:
            await pilot.press("enter")
            await _settle_rollback(host, modal, pilot)
            assert picker.expanded and overlay.has_focus
        else:
            assert not picker.expanded and picker.has_focus
        if hit in ("blank-left", "blank-right"):
            target = picker.query_one(SelectCurrent)
            rows: dict[int, list[int]] = {}
            for row_y in range(picker.region.y, picker.region.bottom):
                xs = [
                    xx
                    for xx in range(picker.region.x, picker.region.right)
                    if host.get_widget_at(xx, row_y)[0] is target
                ]
                if xs:
                    rows[row_y] = xs
            assert rows
            row_y = max(rows, key=lambda key: len(rows[key]))
            x = rows[row_y][0] if hit == "blank-left" else rows[row_y][-1]
            y = row_y
        else:
            if hit == "label":
                target = picker.query_one("#label")
            else:
                target = picker.query_one(".up-arrow" if picker.expanded else ".down-arrow")
            points = [
                (xx, yy)
                for yy in range(picker.region.y, picker.region.bottom)
                for xx in range(picker.region.x, picker.region.right)
                if host.get_widget_at(xx, yy)[0] is target
            ]
            assert points
            x, y = points[len(points) // 2]
        assert host.get_widget_at(x, y)[0] is target
        _click(host, x, y)
        await _settle_rollback(host, modal, pilot)
        assert host.dismiss_result == "<unset>"
        expected = not start_expanded
        assert picker.expanded is expected
        if expected:
            assert overlay.has_focus
        else:
            assert picker.has_focus and modal.focused is picker


@pytest.mark.parametrize("expanded", [True, False], ids=["collapse", "expand"])
async def test_folder_toggle_then_down_check_restores_checked_paths(tmp_path: Path, expanded: bool) -> None:
    tracker = _make_tracker_with_nested_changes(tmp_path)
    modal = RollbackModal(tracker=tracker, available_turns=[0, 1, 2], cwd=str(tmp_path), initial_selection=0)
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 40)) as pilot:
        tree = await _wait_for_rollback_ready(modal, host, pilot)
        modal.set_focus(tree)
        await wait_for(lambda: tree.has_focus and screen_is_settled(host, modal), pilot=pilot)
        folder = tree.root.children[0]
        await pilot.press("home")
        await wait_for(
            lambda: tree.cursor_line == 0 and folder.is_expanded and screen_is_settled(host, modal), pilot=pilot
        )
        if not expanded:
            host.post_message(events.Key("enter", None))
            await wait_for(lambda: not folder.is_expanded and screen_is_settled(host, modal), pilot=pilot)
        for key in ("enter", "down", "x"):
            host.post_message(events.Key(key, "x" if key == "x" else None))
        await _settle_rollback(host, modal, pilot)
        assert folder.is_expanded is not expanded
        expected = (
            [str(tmp_path / "a" / "a.txt"), str(tmp_path / "a" / "b.txt")]
            if expanded
            else [str(tmp_path / "a" / "b.txt"), str(tmp_path / "z.txt")]
        )
        assert modal.query_one(DiffPeriodPane).selected_paths() == expected
        await click_when_settled(pilot, "#btn-rollback")
        await wait_for(lambda: host.dismiss_result != "<unset>", pilot=pilot, description="rollback decision")
    assert host.dismiss_result == (0, True, expected)


@pytest.mark.parametrize("stepwise", [True, False], ids=["stepwise", "batched"])
async def test_tree_shift_space_down_enter_previews_next_file_after_refresh(tmp_path: Path, stepwise: bool) -> None:
    tracker = _make_tracker_with_nested_changes(tmp_path)
    modal = RollbackModal(tracker=tracker, available_turns=[0, 1, 2], cwd=str(tmp_path), initial_selection=0)
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 40)) as pilot:
        tree = await _wait_for_rollback_ready(modal, host, pilot)
        modal.set_focus(tree)
        await wait_for(lambda: tree.has_focus and screen_is_settled(host, modal), pilot=pilot)
        folder = tree.root.children[0]
        await pilot.press("home")
        await wait_for(
            lambda: tree.cursor_line == 0 and folder.is_expanded and screen_is_settled(host, modal), pilot=pilot
        )
        for key in ("shift+space", "down", "enter"):
            host.post_message(events.Key(key, None))
            if stepwise:
                await _settle_rollback(host, modal, pilot)
        await _settle_rollback(host, modal, pilot)
        target = str(tmp_path / "z.txt")
        await wait_for(
            lambda: modal._pane is not None and modal._pane._active_path == target and screen_is_settled(host, modal),
            pilot=pilot,
            description="shift+space downward preview settles",
        )
        await pilot.pause()
        assert not folder.is_expanded
        assert tree.has_focus
        assert tree.cursor_node is not None and isinstance(tree.cursor_node.data, DiffFileEntry)
        assert tree.cursor_node.data.path == target
        assert tree.cursor_line == 1


async def test_tree_shift_space_batch_collapses_and_expands_sibling_folders(tmp_path: Path) -> None:
    tracker = _make_tracker_with_sibling_folders(tmp_path)
    modal = RollbackModal(tracker=tracker, available_turns=[0, 1, 2], cwd=str(tmp_path), initial_selection=0)
    host = _ModalHostApp(modal)
    async with host.run_test(size=(120, 40)) as pilot:
        tree = await _wait_for_rollback_ready(modal, host, pilot)
        modal.set_focus(tree)
        await wait_for(lambda: tree.has_focus and screen_is_settled(host, modal), pilot=pilot)
        folders = [node for node in tree.root.children if node.allow_expand]
        assert len(folders) == 2 and all(node.is_expanded for node in folders)
        await pilot.press("home")
        await wait_for(lambda: tree.cursor_line == 0 and screen_is_settled(host, modal), pilot=pilot)
        for key in ("shift+space", "down", "x"):
            host.post_message(events.Key(key, "x" if key == "x" else None))
        await _settle_rollback(host, modal, pilot)
        assert [node.is_expanded for node in folders] == [False, False]
        assert tree.cursor_node is folders[1] and tree.cursor_line == 1
        pane = modal.query_one(DiffPeriodPane)
        assert pane.selected_paths() == [str(tmp_path / name) for name in ("a/a.txt", "a/b.txt", "z.txt")]
        for key in ("shift+space", "down"):
            host.post_message(events.Key(key, None))
        await _settle_rollback(host, modal, pilot)
        assert [node.is_expanded for node in folders] == [True, True]
        assert tree.cursor_node is folders[1].children[0] and tree.cursor_line == 4
        for key in ("end", "shift+space", "x"):
            host.post_message(events.Key(key, "x" if key == "x" else None))
        await _settle_rollback(host, modal, pilot)
        assert [node.is_expanded for node in folders] == [False, False]
        assert tree.cursor_node is tree.root.children[-1] and tree.cursor_line == 2
        assert pane.selected_paths() == [str(tmp_path / name) for name in ("a/a.txt", "a/b.txt")]
