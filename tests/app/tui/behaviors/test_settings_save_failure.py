# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A failed settings save that the screen had no time to show is told in the terminal after the app ends."""

from __future__ import annotations

import asyncio
import contextlib
import signal
import sys
import threading
from collections.abc import Callable
from functools import partial
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import create_autospec

import pytest
from textual.widgets._toast import Toast

from chrys.app.tui import app as tui_app
from chrys.app.tui.app import ChrysApp
from chrys.app.tui.screens.main import MainScreen, settings_persistence
from chrys.app.tui.screens.main import screen as screen_module
from chrys.app.tui.screens.settings import SettingsDialog
from chrys.app.tui.widgets.editor import EditorMode
from chrys.foundation.config.settings_store import persist
from chrys.foundation.config.user_settings import user_settings_path
from chrys.foundation.config.yaml_store import lock_path_for
from chrys.foundation.util.lock import FileLock
from chrys.service.profiles.agents.registry import AgentProfileRegistry
from tests.support.tui_app_harness import SessionGenerationEngine, await_engine_startup, make_chrys_app
from tests.support.tui_helpers import click_when_settled
from tests.support.waiting import DEFAULT_WAIT_TIMEOUT, ENGINE_TEST_WAIT_TIMEOUT, wait_for, with_wait_deadline

pytestmark = pytest.mark.usefixtures("frozen_earlier_heap")

_EDIT = {"approval.allow_git_writes": False}
_SIGHUP = pytest.param(
    "closed terminal",
    marks=pytest.mark.skipif(sys.platform == "win32", reason="the event loop takes no signal handlers on Windows"),
)


def _app(tmp_path: Path) -> ChrysApp:
    return make_chrys_app(tmp_path, engine=SessionGenerationEngine(), agent_registry=AgentProfileRegistry())


def _main(app: ChrysApp) -> MainScreen:
    assert app._main_screen is not None
    return app._main_screen


def _printed(app: ChrysApp, capsys: pytest.CaptureFixture[str]) -> str:
    capsys.readouterr()
    tui_app._print_settings_save_failure(app)
    return capsys.readouterr().err


def _replace_persist(monkeypatch: pytest.MonkeyPatch, **behavior: Any) -> Any:
    replacement = create_autospec(persist, **behavior)
    monkeypatch.setattr(settings_persistence, "persist", replacement)
    return replacement


def _hold_failure_timers(monkeypatch: pytest.MonkeyPatch, main: MainScreen) -> list[Callable[[], None]]:
    """Keep the timers a failure starts from running, to run them when the test wants."""
    held: list[Callable[[], None]] = []
    set_timer = main.set_timer

    def hold(delay: float, callback: Any = None, *, name: str | None = None, pause: bool = False) -> Any:
        if isinstance(callback, partial) and callback.func == main._settings_failure_was_shown:
            held.append(callback)
            return None
        return set_timer(delay, callback, name=name, pause=pause)

    monkeypatch.setattr(main, "set_timer", hold)
    return held


def _crash(how: str) -> contextlib.AbstractContextManager[Any]:
    return pytest.raises(ZeroDivisionError) if how == "crash" else contextlib.nullcontext()


async def _end(app: ChrysApp, pilot: Any, how: str) -> None:
    if how == "ctrl+q":
        await pilot.press("ctrl+q")
    elif how == "command":
        _main(app).action_quit()
    elif how == "crash":
        app._handle_exception(ZeroDivisionError())
        return
    else:
        signal.raise_signal(signal.SIGHUP)
    await wait_for(lambda: app._exit, description="the app to end")


@pytest.mark.parametrize("how", ["ctrl+q", "command", "crash", _SIGHUP])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_an_edit_the_last_save_could_not_write_is_told(
    tmp_path: Path, how: str, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    app = _app(tmp_path)
    timers: list[Callable[[], None]] = []
    path = user_settings_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    with FileLock(lock_path_for(path)), _crash(how):  # Another iCode holds the file.
        async with app.run_test() as pilot:
            timers = _hold_failure_timers(monkeypatch, _main(app))
            _main(app)._settings_coordinator().schedule_persist(_EDIT)
            await _end(app, pilot, how)
    assert _printed(app, capsys) == f"Saving settings failed: Timed out acquiring lock {lock_path_for(path)}\n"
    assert not timers  # Started on a screen already taken down, a timer is never stopped.


@pytest.mark.parametrize("how", ["exit", "crash"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_an_edit_autosave_was_already_writing_when_the_app_ended_is_told(
    tmp_path: Path, how: str, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    ended = threading.Event()

    def full_disk(*_args: object, **_kwargs: object) -> None:
        assert ended.wait(DEFAULT_WAIT_TIMEOUT)
        raise OSError("disk full")

    _replace_persist(monkeypatch, side_effect=full_disk)
    app = _app(tmp_path)
    with _crash(how):
        async with app.run_test():
            workflow = _main(app)._workflow
            queue = _main(app)._settings_persistence()
            close = workflow.close

            async def close_after_the_write_failed() -> None:  # Runs before the screen's own last save.
                ended.set()
                await wait_for(lambda: queue.failures, description="the write to fail")
                await close()

            monkeypatch.setattr(workflow, "close", close_after_the_write_failed)
            _main(app)._settings_coordinator().schedule_persist(_EDIT)
            await wait_for(lambda: queue.save_persisting, description="autosave to start writing")
            if how == "exit":
                app.exit()
            else:
                app._handle_exception(ZeroDivisionError())
    assert _printed(app, capsys) == "Saving settings failed: disk full\n"


@pytest.mark.parametrize("error", [None, OSError("disk full")], ids=["saved", "failed"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_a_save_that_ends_after_settings_was_taken_down_does_not_refresh_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture, error: OSError | None
) -> None:
    ended = threading.Event()

    def write(*args: Any, **kwargs: Any) -> Any:
        assert ended.wait(DEFAULT_WAIT_TIMEOUT)
        if error is not None:
            raise error
        return persist(*args, **kwargs)

    _replace_persist(monkeypatch, side_effect=write)
    app = _app(tmp_path)
    async with app.run_test(size=(100, 46)) as pilot:
        main = _main(app)
        workflow = main._workflow
        queue = main._settings_persistence()
        close = workflow.close
        dialogs: list[SettingsDialog] = []

        async def close_after_the_write() -> None:  # Runs once the dialog is gone, before the last save.
            assert not dialogs[0].query("#settings-container")
            ended.set()
            await wait_for(lambda: not queue.save_persisting, description="the write to end")
            await close()

        monkeypatch.setattr(workflow, "close", close_after_the_write)
        main._open_settings("safety")
        await wait_for(lambda: isinstance(app.screen, SettingsDialog) and app.screen.is_mounted, pilot=pilot)
        assert isinstance(app.screen, SettingsDialog)
        dialogs.append(app.screen)
        await wait_for(lambda: any(row.spec.key in _EDIT for row in dialogs[0].rows()), pilot=pilot)
        main._settings_coordinator().schedule_persist(_EDIT)
        await wait_for(lambda: queue.save_persisting, description="autosave to start writing")
        app.exit()
    assert ended.is_set()
    assert "Settings dialog reprojection failed" not in caplog.text


@pytest.mark.parametrize("how", ["ctrl+q", "command"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_a_saved_edit_prints_nothing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, how: str, capsys: pytest.CaptureFixture[str]
) -> None:
    save = _replace_persist(monkeypatch, side_effect=persist)
    app = _app(tmp_path)
    async with app.run_test() as pilot:
        _main(app)._settings_coordinator().schedule_persist(_EDIT)
        await _end(app, pilot, how)
    assert [call.args[0] for call in save.call_args_list] == [_EDIT]
    assert _printed(app, capsys) == ""


def _shown(app: ChrysApp) -> Toast | None:
    return next((toast for toast in app.screen.query(Toast) if "disk full" in str(toast.render())), None)


@pytest.mark.parametrize("toast", ["up", "dismissed", "retried", "expired"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_quitting_tells_the_failure_again_until_its_time_on_screen_is_over(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], toast: str
) -> None:
    monkeypatch.setattr(screen_module, "_SETTINGS_FAILURE_SECONDS", 0.1 if toast == "expired" else 60)
    _replace_persist(monkeypatch, side_effect=OSError("disk full"))
    app = _app(tmp_path)
    async with app.run_test(size=(100, 46), notifications=True) as pilot:
        queue = _main(app)._settings_persistence()
        await await_engine_startup(app)  # It shows a toast of its own here, which could push ours away under the click.
        _main(app)._settings_coordinator().schedule_persist(_EDIT)
        if toast == "expired":
            await wait_for(lambda: queue.failures and app.settings_save_failure is None, pilot=pilot)
        else:
            await wait_for(lambda: _shown(app), pilot=pilot, description="the error on screen")
        if toast == "dismissed":
            shown = _shown(app)
            assert shown is not None
            await click_when_settled(pilot, shown)
        if toast == "retried":
            save = _replace_persist(monkeypatch, side_effect=persist)
            _main(app)._settings_coordinator().schedule_persist(_EDIT)
            assert await queue.flush()
            assert save.called
        if toast in {"dismissed", "expired"}:
            await wait_for(lambda: _shown(app) is None, pilot=pilot, description="the error to leave the screen")
        await pilot.press("ctrl+q")
    assert _printed(app, capsys) == ("" if toast == "expired" else "Saving settings failed: disk full\n")


@pytest.mark.parametrize(("earlier", "later"), [("panel", "keymap"), ("keymap", "panel")])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_an_earlier_failure_leaving_the_screen_does_not_clear_the_one_still_shown(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], earlier: str, later: str
) -> None:
    app = _app(tmp_path)
    async with app.run_test() as pilot:
        main = _main(app)
        timers = _hold_failure_timers(monkeypatch, main)

        async def fail(source: str, error: OSError) -> None:
            if source == "panel":
                _replace_persist(monkeypatch, side_effect=error)
                main._settings_coordinator().schedule_persist(_EDIT)
                await main._settings_persistence().flush()
            else:  # F3 in the message editor writes the file itself, past the panel's queue.
                monkeypatch.setattr(screen_module, "persist_editor_keymap", lambda _mode: error)
                main._remember_editor_mode(EditorMode.VIM, EditorMode.STANDARD)

        await fail(earlier, OSError("disk full"))
        await fail(later, OSError("read-only"))
        timers[0]()
        await pilot.press("ctrl+q")
    assert _printed(app, capsys) == "Saving settings failed: read-only\n"


@pytest.mark.parametrize("ending", ["saving", "exited"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_a_failure_leaving_the_screen_while_the_app_ends_is_still_told(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], ending: str
) -> None:
    app = _app(tmp_path)
    async with app.run_test():
        main = _main(app)
        timers = _hold_failure_timers(monkeypatch, main)
        main._notify_settings_failure(OSError("disk full"))
        if ending == "saving":
            ended = threading.Event()

            def write(*args: Any, **kwargs: Any) -> Any:
                assert ended.wait(DEFAULT_WAIT_TIMEOUT)
                return persist(*args, **kwargs)

            save = _replace_persist(monkeypatch, side_effect=write)
            main._settings_coordinator().schedule_persist(_EDIT)
            last_save = asyncio.create_task(main._flush_settings_save())
            await wait_for(lambda: save.called, description="the last save to start writing")
            timers[0]()
            ended.set()
            await last_save
        else:
            app.exit()
            timers[0]()
    assert _printed(app, capsys) == "Saving settings failed: disk full\n"


@pytest.mark.parametrize(
    "error",
    [OSError(5, "Input/output error"), ValueError("I/O operation on closed file")],
    ids=["terminal", "stderr"],
)
def test_a_closed_terminal_takes_no_line(error: Exception, monkeypatch: pytest.MonkeyPatch) -> None:
    def gone(_text: str) -> None:
        raise error

    app = object.__new__(ChrysApp)
    app.settings_save_failure = "disk full"
    monkeypatch.setattr(ChrysApp, "localizer", property(lambda _self: tui_app.Localizer("en")))
    monkeypatch.setattr(sys, "stderr", SimpleNamespace(write=gone, flush=lambda: None))
    tui_app._print_settings_save_failure(app)
