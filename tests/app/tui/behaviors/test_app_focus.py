# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for the ChrysApp AppFocus/AppBlur handlers on the native and web hosts."""

from __future__ import annotations

from collections.abc import AsyncIterator, Awaitable, Callable
from pathlib import Path

import pytest
from textual import events
from textual._xterm_parser import XTermParser
from textual.pilot import Pilot
from textual.screen import Screen
from textual.widgets import Static, TextArea

from chrys.app.tui.screens.dialogs.editor import EditorDialog
from chrys.app.tui.terminal.widget import Terminal
from chrys.app.tui.widgets import EnhancedInput
from tests.app.tui.terminal._widget_harness import connect_stdin, post_mouse_event
from tests.support.pilot_barrier import screen_is_settled
from tests.support.tui_app_harness import make_chrys_app
from tests.support.waiting import wait_for, wait_until_quiet


async def test_native_app_focus_preserves_internal_focus_without_layout_or_binding_refresh(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """Native focus transitions must stay independent of mounted transcript size."""
    from chrys.app.tui.widgets.chrome.input_bar import InputBar

    monkeypatch.delenv("TEXTUAL_DRIVER", raising=False)
    app = make_chrys_app(tmp_path)

    async with app.run_test() as pilot:
        await app.screen.mount(*(Static("") for _ in range(64)))
        app.screen.query_one(InputBar).focus_input()
        await wait_for(
            lambda: app.screen.query_one(InputBar).query_one("#chat-input").has_focus,
            pilot=pilot,
            description="composer focus before interaction",
        )
        await pilot.pause()
        focused = app.screen.focused
        assert focused is not None
        assert len(app.screen.walk_children()) >= 64

        full_restyles: list[bool] = []
        binding_refreshes: list[None] = []
        layout_refreshes: list[None] = []
        monkeypatch.setattr(
            app.screen,
            "update_node_styles",
            lambda animate=True: full_restyles.append(animate),
        )
        monkeypatch.setattr(app.screen, "refresh_bindings", lambda: binding_refreshes.append(None))
        monkeypatch.setattr(app.screen, "_refresh_layout", lambda *_args, **_kwargs: layout_refreshes.append(None))

        # Deferred work from the 64-widget mount can land arbitrarily late on
        # loaded CI workers; drain it so anything recorded below is caused by
        # the focus events under test.
        await wait_until_quiet(
            lambda: (len(full_restyles), len(binding_refreshes), len(layout_refreshes)),
            description="initial focus refresh counters",
            pilot=pilot,
        )
        full_restyles.clear()
        binding_refreshes.clear()
        layout_refreshes.clear()

        await app.on_event(events.AppBlur())
        await pilot.pause()
        assert app.app_focus is False
        assert app.screen.focused is focused
        assert focused.has_focus is True
        assert app._last_focused_on_app_blur is None

        await app.on_event(events.AppFocus())
        await pilot.pause()
        assert app.app_focus is True
        assert app.screen.focused is focused
        assert focused.has_focus is True
        assert app._last_focused_on_app_blur is None
        assert full_restyles == []
        assert binding_refreshes == []
        assert layout_refreshes == []


async def test_native_app_focus_recovers_deferred_diff_footer_actions(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """A DiffScreen completed while unfocused must refresh its stock Footer."""
    import asyncio

    from chrys.app.tui.screens.diff.screen import DiffScreen
    from chrys.service.mutations.diff_entries import DiffFileEntry, DiffLoadResult
    from chrys.service.mutations.types import MutationOp

    load_started = asyncio.Event()
    release_load = asyncio.Event()
    entry = DiffFileEntry(
        path=str(tmp_path / "async.py"),
        rel_path="async.py",
        operation=MutationOp.MODIFY,
        old_path=None,
        before_text="before\n",
        after_text="after\n",
        is_binary=False,
        encoding="utf-8",
        bytes_changed=True,
    )

    async def load_data() -> DiffLoadResult:
        load_started.set()
        await release_load.wait()
        return DiffLoadResult(all_entries=[entry], per_period_entries={1: [entry]}, total_periods=1)

    monkeypatch.delenv("TEXTUAL_DRIVER", raising=False)
    app = make_chrys_app(tmp_path)

    async with app.run_test() as pilot:
        screen = DiffScreen({}, cwd=str(tmp_path), load_data=load_data)
        await app.push_screen(screen)
        # Generous deadline: a loaded CI worker can take >1s just to run
        # the deferred load worker; a short cap here only converts
        # scheduler contention into flakes (no cost on the happy path).
        await asyncio.wait_for(load_started.wait(), timeout=10)
        await app.on_event(events.AppBlur())
        release_load.set()

        await wait_for(
            lambda: screen._content_ready,
            timeout=10.0,
            pilot=pilot,
            description="diff screen content ready",
        )
        await wait_for(
            lambda: "go_back" in {key.action for key in screen.query("FooterKey")},
            pilot=pilot,
            description="blurred diff footer Back binding",
        )
        footer_actions = {key.action for key in screen.query("FooterKey")}
        assert "go_back" in footer_actions
        assert "toggle_view" not in footer_actions
        assert "toggle_change_list" not in footer_actions

        await app.on_event(events.AppFocus())
        await wait_for(
            lambda: (
                {"go_back", "toggle_view", "toggle_change_list"} <= {key.action for key in screen.query("FooterKey")}
            ),
            pilot=pilot,
            description="refocused diff footer full bindings",
        )


async def test_web_app_focus_retains_textual_full_style_refresh(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """The web host may visibly depend on Textual's App:focus/App:blur CSS."""
    monkeypatch.setenv("TEXTUAL_DRIVER", "textual.drivers.web_driver:WebDriver")
    app = make_chrys_app(tmp_path)

    async with app.run_test() as pilot:
        await pilot.pause()
        full_restyles: list[bool] = []
        monkeypatch.setattr(
            app.screen,
            "update_node_styles",
            lambda animate=True: full_restyles.append(animate),
        )

        await app.on_event(events.AppBlur())
        await app.on_event(events.AppFocus())

        assert full_restyles == [True, True]


@pytest.fixture(name="pilot")
async def native_pilot(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> AsyncIterator[Pilot]:
    monkeypatch.delenv("TEXTUAL_DRIVER", raising=False)
    async with make_chrys_app(tmp_path).run_test(size=(120, 36)) as pilot:
        yield pilot


def _terminal_input(pilot: Pilot) -> Callable[[str], Awaitable[None]]:
    """Deliver each batch through the App. Pilot.click would synthesize an independent Click."""
    parser = XTermParser()

    async def send(data: str) -> None:
        for event in parser.feed(data):
            pilot.app.post_message(event)
        await pilot.pause()

    return send


@pytest.mark.parametrize(
    "interruption",
    [
        "drag",
        "queued-press",
        "queued-repress",
        "missing-up-before-repress",
        "outside-release",
        "no-blur",
        "second-button",
        "mixed-release",
        "lost-blur",
        "immediate-click",
    ],
)
async def test_interrupted_composer_drag_does_not_steal_first_click_after_refocus(
    monkeypatch: pytest.MonkeyPatch, pilot: Pilot, interruption: str
) -> None:
    app = pilot.app
    send = _terminal_input(pilot)
    screen = app.screen
    await wait_for(lambda: screen_is_settled(app, screen), pilot=pilot, description="input bar laid out")
    composer = screen.query_one("#chat-input", TextArea)
    button = screen.query_one("#editor-btn")
    x, y = composer.content_region.offset
    bx, by = button.region.offset

    press = f"\x1b[<0;{x + 1};{y + 1}M"
    release = f"\x1b[<0;{x + 1};{y + 1}m"
    move = f"\x1b[<32;{bx + 1};{by + 1}M"
    button_up = f"\x1b[<0;{bx + 1};{by + 1}m"
    button_down = f"\x1b[<0;{bx + 1};{by + 1}M"
    click = button_down + button_up
    switch = "\x1b[O\x1b[I"
    await send("a")
    if interruption == "queued-press":
        await send(press + switch)
    elif interruption == "missing-up-before-repress":
        await send(press + move + button_down + switch + button_up)
    elif interruption in {"outside-release", "no-blur"}:
        await send(press + move + button_up + (switch if interruption == "outside-release" else ""))
    elif interruption in {"second-button", "mixed-release"}:
        middle = f"\x1b[<1;{bx + 1};{by + 1}M"
        await send(press + move + middle + (button_up if interruption == "mixed-release" else "") + switch)
    else:
        # Even if the first MouseRelease is still queued, a new drag must stay active.
        await send(press + release + press)
        assert app.mouse_captured is composer
        assert composer._selecting
        if interruption in {"lost-blur", "immediate-click"}:
            # Reporting stopped before either MouseUp or AppBlur reached iCode.
            monkeypatch.setenv("TERM_PROGRAM", "vscode")
            with monkeypatch.context() as patch:
                patch.setattr(type(app._driver), "is_headless", property(lambda self: False))
                await send("\x0c" + (click if interruption == "immediate-click" else "\x1b[I"))
        else:
            await send((release + press if interruption == "queued-repress" else "") + switch)
    assert composer.text == "a"
    assert app.mouse_captured is None
    assert not composer._selecting
    if interruption != "immediate-click":
        assert app.screen is screen
        await send(click)
    await wait_for(
        lambda: isinstance(app.screen, EditorDialog) and app.screen.is_mounted,
        pilot=pilot,
        description="first click opens editor",
    )


@pytest.mark.parametrize("start_on_thumb", [False, True], ids=["drag-onto-scrollbar", "click-thumb"])
async def test_queued_release_on_composer_scrollbar_ends_capture(pilot: Pilot, start_on_thumb: bool) -> None:
    app = pilot.app
    send = _terminal_input(pilot)
    composer = app.screen.query_one("#chat-input", TextArea)
    composer.load_text("line\n" * 80)
    await pilot.pause()
    bar = composer.vertical_scrollbar
    x, y = (bar if start_on_thumb else composer).content_region.offset
    bx, by = bar.region.offset
    assert app.get_widget_at(bx, by)[0] is bar
    await send(f"\x1b[<0;{x + 1};{y + 1}M\x1b[<0;{bx + 1};{by + 1}m\x1b[O\x1b[I")
    assert app.mouse_captured is None
    assert not composer._selecting and bar.grabbed is None
    assert app._realtime_animation_count == 0
    x, y = app.screen.query_one("#editor-btn").region.offset
    await send(f"\x1b[<0;{x + 1};{y + 1}M\x1b[<0;{x + 1};{y + 1}m")
    await wait_for(
        lambda: isinstance(app.screen, EditorDialog) and app.screen.is_mounted,
        pilot=pilot,
        description="first click opens editor after scrollbar release",
    )


@pytest.mark.parametrize("release_over_button", [False, True])
async def test_middle_release_does_not_trigger_or_cancel_a_pending_left_click(
    pilot: Pilot, release_over_button: bool
) -> None:
    clicks: list[int] = []

    class Target(Static):
        def on_click(self, event: events.Click) -> None:
            clicks.append(event.button)

    screen = Screen()
    await pilot.app.push_screen(screen)
    await screen.mount(Static("first row"), Target("second row"))
    await pilot.pause()
    send = _terminal_input(pilot)
    row = 2 if release_over_button else 1
    await send(f"\x1b[<1;1;1M\x1b[<0;1;2M\x1b[<1;1;{row}m")
    assert clicks == []
    await send("\x1b[<0;1;2m")
    assert clicks == [1]


async def test_late_release_after_blur_cannot_activate_a_button(pilot: Pilot) -> None:
    app = pilot.app
    send = _terminal_input(pilot)
    screen = app.screen
    await wait_for(lambda: screen_is_settled(app, screen), pilot=pilot, description="input bar laid out")
    x, y = screen.query_one("#editor-btn").region.offset
    press = f"\x1b[<0;{x + 1};{y + 1}M"
    release = f"\x1b[<0;{x + 1};{y + 1}m"
    await send(press + "\x1b[O\x1b[I" + release)
    assert app.screen is screen
    await send(press + release)
    await wait_for(
        lambda: isinstance(app.screen, EditorDialog) and app.screen.is_mounted,
        pilot=pilot,
        description="fresh click opens editor",
    )


@pytest.mark.parametrize("button", [0, 2], ids=["left", "right"])
@pytest.mark.parametrize("interruption", ["hover", "blur"])
async def test_vscode_interrupted_press_rearms_mouse_without_resetting_focus(
    monkeypatch: pytest.MonkeyPatch, pilot: Pilot, button: int, interruption: str
) -> None:
    app = pilot.app
    driver = app._driver
    assert driver is not None
    send = _terminal_input(pilot)
    composer = app.screen.query_one("#chat-input", TextArea)
    composer.focus()
    await send("a")
    x, y = composer.content_region.offset
    press = f"\x1b[<{button};{x + 2};{y + 1}M"
    hover = f"\x1b[<35;{x + 2};{y + 1}M"
    writes: list[str] = []
    monkeypatch.setenv("TERM_PROGRAM", "vscode")
    monkeypatch.setattr(type(driver), "is_headless", property(lambda self: False))
    monkeypatch.setattr(driver, "write", writes.append)

    await send(press)
    assert not any("?1003" in data for data in writes)
    await send(hover if interruption == "hover" else "\x1b[O\x1b[I")
    await send(hover)
    assert [data for data in writes if "?100" in data] == ["\x1b[?1003l\x1b[?1003h"]
    assert app.focused is composer
    await send("b")
    assert composer.text == "ab"
    bx, by = app.screen.query_one("#editor-btn").region.offset
    await send(f"\x1b[<0;{bx + 1};{by + 1}M\x1b[<0;{bx + 1};{by + 1}m")
    assert isinstance(app.screen, EditorDialog)


@pytest.mark.parametrize("host", ["vscode", "tmux", "ghostty", "Apple_Terminal", "Windows_Terminal"])
async def test_mouse_tracking_is_not_restarted_for_normal_clicks_or_other_terminals(
    monkeypatch: pytest.MonkeyPatch, pilot: Pilot, host: str
) -> None:
    driver = pilot.app._driver
    assert driver is not None
    monkeypatch.setenv("TERM_PROGRAM", host)
    monkeypatch.setattr(type(driver), "is_headless", property(lambda self: False))
    writes: list[str] = []
    monkeypatch.setattr(driver, "write", writes.append)
    send = _terminal_input(pilot)
    await send("\x1b[<2;8;8M\x1b[<2;8;8m\x1b[<35;9;8M\x1b[O\x1b[I")
    await send("\x1b[<0;8;8M\x1b[<32;10;8M\x1b[<0;10;8m\x1b[O\x1b[I")
    if host != "vscode":
        await send("\x1b[<2;8;8M\x1b[<35;9;8M\x1b[<2;8;8M\x1b[O\x1b[I")
    assert not any("?1003" in data for data in writes)


async def test_vscode_manual_mouse_recovery_is_scoped_to_the_composer(
    monkeypatch: pytest.MonkeyPatch, pilot: Pilot
) -> None:
    from textual.geometry import Size

    monkeypatch.setenv("TERM_PROGRAM", "vscode")
    app = pilot.app
    composer = app.screen.query_one("#chat-input", TextArea)
    composer.focus()
    await pilot.press("a")
    driver = app._driver
    assert driver is not None
    writes: list[str] = []
    with monkeypatch.context() as patch:

        def record_mode(data: str) -> None:
            if "\x1b[?100" in data:
                writes.append(data)

        patch.setattr(driver, "write", record_mode)
        await pilot.press("ctrl+l")
        assert not writes
        patch.setattr(type(driver), "is_headless", property(lambda self: False))
        await app.on_event(events.AppBlur())
        await app.on_event(events.AppFocus())
        await app.on_event(events.AppBlur())
        await app.on_event(events.Key("b", "b"))
        await app.on_event(events.Resize(Size(81, 25), Size(81, 25)))
        assert not writes
        await pilot.press("ctrl+l")
        assert writes == ["\x1b[?1003l\x1b[?1003h\x1b[?1006h\x1b[?1004h"]
        writes.clear()
        patch.setattr(driver, "_mouse_pixels", True, raising=False)
        await pilot.press("ctrl+l")
        assert writes == ["\x1b[?1003l\x1b[?1003h\x1b[?1016h\x1b[?1004h"]
        writes.clear()
        patch.setattr(driver, "_mouse", False)
        await pilot.press("ctrl+l")
        patch.setattr(driver, "_mouse", True)
        patch.setattr(type(driver), "is_web", property(lambda self: True))
        await pilot.press("ctrl+l")
        patch.setattr(type(driver), "is_web", property(lambda self: False))
        patch.setenv("TERM_PROGRAM", "other")
        await pilot.press("ctrl+l")
        assert not writes
    await pilot.pause()
    assert composer.text == "ab"


@pytest.mark.parametrize("graph", [False, True], ids=["input", "workflow"])
async def test_queued_blur_does_not_release_a_new_drag_on_the_same_widget(
    pilot: Pilot, graph: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    from chrys.app.tui.widgets.workflow.graph import WorkflowGraph

    monkeypatch.setenv("TERM_PROGRAM", "Apple_Terminal")
    app = pilot.app
    send = _terminal_input(pilot)
    screen = Screen()
    await app.push_screen(screen)
    widget = WorkflowGraph() if graph else EnhancedInput("abcdefghijk")
    await screen.mount(widget)
    await pilot.pause()
    x, y = widget.content_region.offset
    press = f"\x1b[<0;{x + 2};{y + 1}M"
    if graph:
        # A middle press on the same graph does not start a new pan.
        await send(press + "\x1b[O\x1b[I" + f"\x1b[<1;{x + 2};{y + 1}M")
        assert app.mouse_captured is None
        assert not widget._panning
        await send(f"\x1b[<1;{x + 2};{y + 1}m")
    await send(press + "\x1b[O\x1b[I" + press + f"\x1b[<32;{x + 5};{y + 1}M")
    assert app.mouse_captured is widget
    await send(f"\x1b[<32;{x + 8};{y + 1}M")
    if isinstance(widget, EnhancedInput):
        assert widget.selected_text == "bcdefg"
    else:
        assert widget._panning
    await send(f"\x1b[<0;{x + 8};{y + 1}m")
    assert app.mouse_captured is None


@pytest.mark.parametrize("scrollbar", [False, True], ids=["input", "scrollbar"])
async def test_interrupted_press_cannot_steal_capture_from_the_next_widget(pilot: Pilot, scrollbar: bool) -> None:
    from textual.containers import VerticalScroll

    app = pilot.app
    send = _terminal_input(pilot)
    screen = Screen()
    await app.push_screen(screen)
    first = VerticalScroll(Static("line\n" * 100)) if scrollbar else EnhancedInput("abcdefghij")
    second = EnhancedInput("abcdefghij")
    await screen.mount(first, second)
    await pilot.pause()
    target = first.vertical_scrollbar if scrollbar else first
    # Either queue may run first. Test both directions, including the
    # stock scrollbar which counts capture/release pairs for animation.
    for old, new in ((target, second), (second, target)):
        ox, oy = old.content_region.offset
        x, y = new.content_region.offset
        await send(f"\x1b[<0;{ox + 2};{oy + 1}M\x1b[O\x1b[I\x1b[<0;{x + 2};{y + 1}M")
        assert app.mouse_captured is new
        if isinstance(old, EnhancedInput):
            assert not old._selecting
        if isinstance(new, EnhancedInput):
            await send(f"\x1b[<32;{x + 8};{y + 1}M")
            assert new.selected_text == "bcdefg"
        await send(f"\x1b[<0;{x + 2};{y + 1}m")
        assert app.mouse_captured is None
        assert app._realtime_animation_count == 0


@pytest.mark.parametrize("release", [True, False], ids=["outside-release", "missing-release"])
async def test_nested_terminal_finishes_interrupted_drag_outside_panel(
    pilot: Pilot, monkeypatch: pytest.MonkeyPatch, release: bool
) -> None:
    monkeypatch.setenv("TERM_PROGRAM", "iTerm.app")
    app = pilot.app
    send = _terminal_input(pilot)
    screen = Screen()
    await app.push_screen(screen)
    terminal = Terminal()
    terminal.styles.height = 10
    await screen.mount(terminal)
    terminal.focus()
    await pilot.pause()
    stdin = connect_stdin(terminal)
    await terminal.write("\x1b[?1002h\x1b[?1006h")
    end = "\x1b[<0;7;15m" if release else "\x1b[<0;7;15M\x1b[<0;7;15m"
    for data in ("\x1b[<0;4;5M", "\x1b[<32;7;15M", "\x1b[O\x1b[I", "\x1b[<32;5;5M", end):
        await send(data)
    # A held button can move on the way back. No motion may follow the release.
    await terminal._flush_motion()
    assert stdin.writes == ["\x1b[<0;4;5M", "\x1b[<32;7;10M", "\x1b[<0;7;10m"]
    assert app.mouse_captured is None

    # A queued press interrupted inside the panel must not become a click.
    stdin.writes.clear()
    row = 15 if release else 6
    await send(f"\x1b[<0;4;5M\x1b[O\x1b[I\x1b[<0;7;{row}M\x1b[<0;7;{row}m")
    expected = ["\x1b[<0;4;5M"]
    if row == 6:
        expected.extend(["\x1b[<0;7;6M", "\x1b[<0;7;6m"])
    assert stdin.writes == expected
    assert app.mouse_captured is None


@pytest.mark.parametrize("interruption", ["blur", "hover"])
@pytest.mark.parametrize(
    ("modes", "report_focus"),
    [
        pytest.param("\x1b[?1003h\x1b[?1004h", True, id="all-motion"),
        pytest.param("\x1b[?1003h", False, id="no-focus-reports"),
        pytest.param("\x1b[?1002h\x1b[?1004h", False, id="drag-only"),
    ],
)
async def test_nested_terminal_focus_reports_only_bracket_interrupted_motion(
    pilot: Pilot, modes: str, report_focus: bool, interruption: str
) -> None:
    screen = Screen()
    await pilot.app.push_screen(screen)
    terminal = Terminal()
    await screen.mount(terminal)
    terminal.focus()
    await pilot.pause()
    stdin = connect_stdin(terminal)
    await terminal.write("\x1b[?1006h" + modes)
    press = "\x1b[<0;4;2M"
    release = "\x1b[<0;4;2m"
    hover = "\x1b[<35;7;2M"
    await _driver_input(pilot, press + release, hover, "\x1b[O\x1b[I")
    await terminal._flush_motion()
    assert stdin.text == press + release + (hover if "1003h" in modes else "")

    # A hover can be the only sign of a lost release. A second hover and
    # a late release must not repeat the recovery.
    stdin.writes.clear()
    loss = "\x1b[O\x1b[I" + release + hover if interruption == "blur" else hover + hover + release
    await _driver_input(pilot, press + loss + "z")
    await terminal._flush_motion()
    cancel = f"\x1b[O\x1b[<0;{terminal.width + 1};{terminal.height + 1}m\x1b[I" if report_focus else ""
    assert stdin.text == press + cancel + "z"
    assert pilot.app.focused is terminal


@pytest.mark.parametrize("split", [False, True], ids=["one-write", "split"])
@pytest.mark.parametrize(
    ("focus_reports", "before", "after"),
    [
        pytest.param(True, (), (), id="drag"),
        pytest.param(True, ("\x1b[O",), ("\x1b[I",), id="blur-before"),
        pytest.param(True, (), ("\x1b[O", "\x1b[I"), id="blur-after"),
        pytest.param(True, ("\x1b[O", "\x1b[I"), (), id="refocused"),
        pytest.param(False, (), (), id="focus-off"),
    ],
)
async def test_nested_terminal_tracking_restart_does_not_click_on_hover(
    pilot: Pilot, split: bool, focus_reports: bool, before: tuple[str, ...], after: tuple[str, ...]
) -> None:
    from textual.app import App
    from textual.widgets import Button

    screen = Screen()
    await pilot.app.push_screen(screen)
    terminal = Terminal()
    await screen.mount(terminal)
    await pilot.pause()
    stdin = connect_stdin(terminal)
    # tmux keeps the alternate screen during resize, even with focus-events off.
    await terminal.write("\x1b[?1049h\x1b[?1003h\x1b[?1006h" + ("\x1b[?1004h" if focus_reports else ""))
    await _driver_input(pilot, "\x1b[<35;4;2M\x1b[<0;4;2M")
    down = stdin.text
    stdin.writes.clear()

    await _driver_input(pilot, *before)
    stop, start = "\x1b[?1006l\x1b[?1003l", "\x1b[?1006h\x1b[?1003h"
    for chunk in (stop, start) if split else (stop + start,):
        await terminal.write(chunk)
    await _driver_input(pilot, *after)
    drag, release, hover = "\x1b[<32;32;2M", "\x1b[<0;32;2m", "\x1b[<35;50;12M"
    await _driver_input(pilot, drag, release, hover)
    await terminal._flush_motion()
    assert pilot.app.focused is terminal
    assert pilot.app.mouse_captured is None

    # tmux can consume a release outside the grid. A stock child that sees
    # only the hover would then infer a click at the last reported position.
    cancel = f"\x1b[<0;{terminal.width + 1};{terminal.height + 1}m"
    pressed: list[Button] = []

    class Child(App[None]):
        def on_button_pressed(self, event: Button.Pressed) -> None:
            pressed.append(event.button)

    async with Child().run_test(size=(terminal.width, terminal.height)) as child:
        button = Button("Send")
        await child.app.screen.mount(button)
        await child.pause()
        await _driver_input(child, down, stdin.text.replace(cancel, ""))
        assert pressed == []
        await _driver_input(child, "\x1b[<0;4;2M\x1b[<0;4;2m")
        assert pressed == [button]
    assert stdin.text == ("\x1b[O" + cancel + "\x1b[I" if before or after else drag + release + hover)


@pytest.mark.parametrize(
    ("mode_change", "expected"),
    [
        pytest.param("\x1b[?1003l", "\x1b[I", id="paused"),
        pytest.param("\x1b[?1003l\x1b[?1003h", "\x1b[I", id="restarted"),
        pytest.param("\x1b[?1004l", "", id="focus-disabled"),
        pytest.param("\x1b[?1003l\x1b[?1004l\x1b[?1003h\x1b[?1004h", "", id="both-restarted"),
        pytest.param("\x1bc\x1b[?1003h\x1b[?1006h\x1b[?1004h\x1b[?2004h", "", id="terminal-reset"),
    ],
)
async def test_nested_terminal_focus_before_paste_after_mode_change(
    pilot: Pilot, mode_change: str, expected: str
) -> None:
    screen = Screen()
    await pilot.app.push_screen(screen)
    terminal = Terminal()
    await screen.mount(terminal)
    terminal.focus()
    await pilot.pause()
    stdin = connect_stdin(terminal)
    await terminal.write("\x1b[?1003h\x1b[?1006h\x1b[?1004h\x1b[?2004h")
    await _driver_input(pilot, "\x1b[<0;4;2M", "\x1b[O")
    assert "\x1b[O" in stdin.text
    stdin.writes.clear()

    # tmux resets mouse tracking on resize while focus reporting stays on.
    await terminal.write(mode_change)
    paste = "\x1b[200~hello\x1b[201~"
    await _driver_input(pilot, "\x1b[I" + paste)
    assert stdin.text == expected + paste
    assert pilot.app.focused is terminal


@pytest.mark.parametrize("interruption", ["app-blur", "dialog", "dialog-outside", "web-timeout"])
async def test_nested_terminal_restores_focus_before_paste_after_dialog(
    pilot: Pilot, monkeypatch: pytest.MonkeyPatch, interruption: str
) -> None:
    from chrys.app.tui.screens.dialogs.ask_user import AskUserDialog
    from chrys.app.tui.terminal.panel import ShellPanel
    from chrys.foundation.models.ask_user import AskUserQuestion

    app = pilot.app
    web_timeout = interruption == "web-timeout"
    if web_timeout:
        monkeypatch.setenv("TEXTUAL_DRIVER", "textual.drivers.web_driver:WebDriver")
    panel = app.screen.query_one(ShellPanel)
    monkeypatch.setattr(panel, "_start_shell", lambda _cwd: None)
    app.screen.shell_mode_state = True
    terminal = panel.query_one(Terminal)
    await pilot.pause()
    assert app.focused is terminal
    stdin = connect_stdin(terminal)
    await terminal.write("\x1b[?1003h\x1b[?1006h\x1b[?1004h\x1b[?2004h")
    x, y = terminal.content_region.offset
    await _driver_input(pilot, f"\x1b[<0;{x + 1};{y + 1}M")
    if interruption == "app-blur":
        await _driver_input(pilot, "\x1b[O")
    else:
        column = x if interruption == "dialog-outside" else x + 5
        await _driver_input(pilot, f"\x1b[<32;{column};{y + 1}M")

    dialog = AskUserDialog("question", (AskUserQuestion("Continue?"),))
    await app.push_screen(dialog)
    await pilot.pause()
    cancel = f"\x1b[<0;{terminal.width + 1};{terminal.height + 1}m"
    assert stdin.text.endswith("\x1b[O" + cancel)
    stdin.writes.clear()
    if interruption == "app-blur":
        await _driver_input(pilot, "\x1b[I")
    await _driver_input(pilot, f"\x1b[<0;{x + 1};{y + 1}m")
    assert app.screen is dialog and app.focused is not terminal
    assert not stdin.writes
    if web_timeout:
        await _driver_input(pilot, "\x1b[O")
        dialog.dismiss_due_to_timeout()
    else:
        dialog.dismiss(None)
    await pilot.pause()
    assert app.focused is terminal
    if web_timeout:
        assert not stdin.writes
        await _driver_input(pilot, "\x1b[I")
    paste = "\x1b[200~hello\x1b[201~"
    await _driver_input(pilot, paste + "z")
    assert app.focused is terminal
    assert stdin.text == "\x1b[I" + paste + "z"


@pytest.mark.parametrize("focus_mode", ["", "\x1b[?1004h"], ids=["mouse-only", "focus-reports"])
async def test_nested_terminal_blur_does_not_send_child_draft(
    pilot: Pilot, monkeypatch: pytest.MonkeyPatch, focus_mode: str
) -> None:
    from chrys.app.tui.widgets.chrome.input_bar import InputBar

    app = pilot.app
    bar = app.screen.query_one(InputBar)
    sent: list[str] = []
    monkeypatch.setattr(bar, "submit_input", lambda: sent.append(bar.value))
    await pilot.press("a")
    x, y = bar.query_one("#send-btn").region.offset
    press = f"\x1b[<0;{x + 1};{y + 1}M"
    release = f"\x1b[<0;{x + 1};{y + 1}m"

    screen = Screen()
    await app.push_screen(screen)
    terminal = Terminal()
    await screen.mount(terminal)
    await pilot.pause()
    stdin = connect_stdin(terminal)
    await terminal.write("\x1b[?1003h\x1b[?1006h" + focus_mode)
    await _driver_input(pilot, press, "\x1b[O", "\x1b[I" + release)
    assert app.mouse_captured is None
    interrupted = stdin.text
    if not focus_mode:
        assert interrupted == press
    stdin.writes.clear()
    await _driver_input(pilot, press + release)

    # Replay the terminal's output on the underlying chat screen as the child.
    await app.pop_screen()
    await pilot.pause()
    await _driver_input(pilot, interrupted)
    assert sent == []
    assert bar.value == "a"
    await _driver_input(pilot, stdin.text)
    assert sent == ["a"]


@pytest.mark.parametrize("interruption", ["blur", "hover"])
@pytest.mark.parametrize(
    ("origin", "target", "expected", "outside_drag"),
    [
        pytest.param("4;2", "4;2", "first", None, id="same"),
        pytest.param("4;2", "4;2", "first", "focus-reports", id="drag-outside"),
        pytest.param("4;2", "4;2", "first", "mouse-only", id="drag-outside-mouse-only"),
        pytest.param("4;2", "5;2", "first", None, id="adjacent"),
        pytest.param("4;2", "4;5", "second", None, id="other"),
        pytest.param("4;9", "4;2", "first", None, id="text-selection"),
        pytest.param("35;2", "40;2", None, None, id="passive-click"),
    ],
)
async def test_nested_terminal_child_click_and_keyboard_focus_after_interruption(
    pilot: Pilot, origin: str, target: str, expected: str | None, outside_drag: str | None, interruption: str
) -> None:
    from textual.app import App
    from textual.widgets import Button

    pressed: list[str | None] = []

    class Child(App[None]):
        def on_button_pressed(self, event: Button.Pressed) -> None:
            pressed.append(event.button.id)

    screen = Screen()
    await pilot.app.push_screen(screen)
    terminal = Terminal()
    if outside_drag:
        terminal.styles.margin = (0, 0, 0, 1)
    await screen.mount(terminal)
    await pilot.pause()
    stdin = connect_stdin(terminal)
    focus_mode = "" if outside_drag == "mouse-only" else "\x1b[?1004h"
    await terminal.write("\x1b[?1003h\x1b[?1006h" + focus_mode)
    await _driver_input(pilot, f"\x1b[<35;{origin}M\x1b[<0;{origin}M")
    if outside_drag:
        # The button reaches the left edge. A release clamped to column one would click it.
        await _driver_input(pilot, "\x1b[<32;1;2M")
    down = stdin.text
    stdin.writes.clear()
    if interruption == "blur":
        await _driver_input(pilot, "\x1b[O", "\x1b[I\x1b[<32;25;9M\x1b[<0;25;9m")
    else:
        await _driver_input(pilot, f"\x1b[<35;{target}M")
    assert pilot.app.focused is terminal
    await pilot.press("z")
    resume = stdin.text
    stdin.writes.clear()

    # A busy child can read the entire click in a single batch.
    await _driver_input(pilot, f"\x1b[<35;{target}M\x1b[<0;{target}M\x1b[<0;{target}m")
    click = stdin.text
    stdin.writes.clear()
    await _driver_input(pilot, "\x1b[<35;30;10M")
    await terminal._flush_motion()
    await pilot.press("p")

    # Use the stock driver: it can synthesize another MouseUp on the final hover.
    async with Child().run_test(size=(terminal.width, terminal.height)) as child:
        buttons = [Button("First", id="first"), Button("Second", id="second")]
        for button in buttons:
            button.active_effect_duration = 0
        editor = TextArea()
        await child.app.screen.mount(*buttons, editor)
        editor.focus()
        await child.pause()
        await _driver_input(child, down, resume)
        assert pressed == []
        if origin == "4;9" or expected is None:
            assert child.app.focused is editor
            assert editor.text == "z"
        else:
            assert child.app.focused is buttons[0]
        await _driver_input(child, click)
        clicks = [] if expected is None else [expected]
        assert pressed == clicks
        await _driver_input(child, stdin.text)
        assert pressed == clicks
        if expected is None:
            assert child.app.focused is editor
            assert editor.text == "zp"
        else:
            assert child.app.focused is child.app.query_one(f"#{expected}")


@pytest.mark.parametrize("queued", [False, True], ids=["captured", "same-read"])
async def test_nested_terminal_real_release_outside_reaches_child_once(pilot: Pilot, queued: bool) -> None:
    screen = Screen()
    await pilot.app.push_screen(screen)
    terminal = Terminal()
    terminal.styles.height = 10
    await screen.mount(terminal)
    await pilot.pause()
    stdin = connect_stdin(terminal)
    await terminal.write("\x1b[?1003h\x1b[?1006h")
    press, drag, release = "\x1b[<0;4;5M", "\x1b[<32;7;15M", "\x1b[<0;7;15m"
    # In one read the pointer can leave the panel before the press captures it.
    if queued:
        await _driver_input(pilot, press + drag + release)
    else:
        await _driver_input(pilot, press, drag, release)
    hover = "\x1b[<35;8;3M"
    await _driver_input(pilot, hover)
    await terminal._flush_motion()
    assert stdin.text == press + ("" if queued else "\x1b[<32;7;10M") + "\x1b[<0;7;10m" + hover
    assert pilot.app.mouse_captured is None
    assert pilot.app.focused is terminal


async def test_nested_terminal_queued_outside_release_keeps_other_button_held(pilot: Pilot) -> None:
    app = pilot.app
    send = _terminal_input(pilot)
    screen = Screen()
    await app.push_screen(screen)
    terminal = Terminal()
    terminal.styles.height = 10
    await screen.mount(terminal)
    await pilot.pause()
    stdin = connect_stdin(terminal)
    await terminal.write("\x1b[?1002h\x1b[?1006h")
    presses = ["\x1b[<0;4;5M", "\x1b[<2;5;5M"]
    await send("".join(presses) + "\x1b[<2;7;15m")
    assert app.mouse_captured is terminal
    assert stdin.writes == [*presses, "\x1b[<2;7;10m"]
    await send("\x1b[<32;6;4M\x1b[<0;6;4m")
    assert stdin.writes == [*presses, "\x1b[<2;7;10m", "\x1b[<32;6;4M", "\x1b[<0;6;4m"]
    assert app.mouse_captured is None


@pytest.mark.parametrize("change", ["\x1b[?1006l", "\x1b[?1002l\x1b[?1002h", "\x1bc\x1b[?1002h\x1b[?1006h"])
async def test_nested_terminal_keeps_ctrl_l_and_does_not_release_into_another_protocol(
    pilot: Pilot, monkeypatch: pytest.MonkeyPatch, change: str
) -> None:
    monkeypatch.setenv("TERM_PROGRAM", "vscode")
    app = pilot.app
    screen = Screen()
    await app.push_screen(screen)
    terminal = Terminal()
    await screen.mount(terminal)
    terminal.focus()
    await pilot.pause()
    stdin = connect_stdin(terminal)
    await pilot.press("ctrl+l")
    assert stdin.writes == ["\x0c"]
    await terminal.write("\x1b[?1002h\x1b[?1006h")
    await post_mouse_event(pilot, terminal, events.MouseDown, 3, 4, button=1)
    assert app.mouse_captured is terminal
    await terminal.write(change)
    await app.on_event(events.AppBlur())
    await pilot.pause()
    assert app.mouse_captured is None
    assert stdin.writes == ["\x0c", "\x1b[<0;4;5M"]


async def _driver_input(pilot: Pilot, *batches: str) -> None:
    """Queue a whole read before dispatch so the child can't process half a batch."""
    driver = pilot.app._driver
    assert driver is not None
    parser = XTermParser()
    for data in batches:
        for event in parser.feed(data):
            driver.process_message(event)
        await pilot.pause()


@pytest.mark.parametrize("middle_held", [False, True], ids=["left", "middle-then-left"])
async def test_hover_after_missing_release_cannot_send_draft(
    pilot: Pilot, monkeypatch: pytest.MonkeyPatch, middle_held: bool
) -> None:
    from chrys.app.tui.widgets.chrome.input_bar import InputBar

    app = pilot.app
    bar = app.screen.query_one(InputBar)
    sent: list[str] = []
    monkeypatch.setattr(bar, "submit_input", lambda: sent.append(bar.value))
    await pilot.press("a")
    x, y = bar.query_one("#send-btn").region.offset
    button = f"{x + 1};{y + 1}"
    # The last reported motion was over Send. The terminal then lost the
    # drag and release reports and resumed with a hover elsewhere.
    move = f"\x1b[<1;1;1M\x1b[<33;{button}M" if middle_held else f"\x1b[<35;{button}M"
    press = f"\x1b[<0;{button}M"
    await _driver_input(pilot, move + press, "\x1b[<35;2;1M")
    assert sent == []
    assert bar.value == "a"
    await _driver_input(pilot, press + f"\x1b[<0;{button}m")
    assert sent == ["a"]


async def test_hover_after_missing_release_ends_composer_drag(pilot: Pilot) -> None:
    app = pilot.app
    composer = app.screen.query_one("#chat-input", TextArea)
    await pilot.press("a")
    x, y = composer.content_region.offset
    await _driver_input(pilot, f"\x1b[<0;{x + 1};{y + 1}M")
    assert app.mouse_captured is composer
    await _driver_input(pilot, "\x1b[<35;2;1M")
    assert app.mouse_captured is None
    assert not composer._selecting


async def test_driver_does_not_repeat_a_click_when_hover_follows_an_interrupted_press(pilot: Pilot) -> None:
    clicks: list[int] = []

    class Target(Static):
        def on_click(self, event: events.Click) -> None:
            clicks.append(event.chain)
            event.stop()

    app = pilot.app
    screen = Screen()
    await app.push_screen(screen)
    await screen.mount(Target("sample target for clicks"))
    await pilot.pause()
    press = "\x1b[<0;4;1M"
    await _driver_input(
        pilot, "\x1b[<35;4;1M" + press, "\x1b[O\x1b[I", press + "\x1b[<32;5;1M\x1b[<0;5;1m", "\x1b[<35;6;1M"
    )
    assert clicks == [1]
