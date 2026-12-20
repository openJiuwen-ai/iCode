# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""How MainScreen wires the settings queue to the panel coordinator."""

from __future__ import annotations

from types import SimpleNamespace
from typing import TYPE_CHECKING

import pytest
from textual.widgets import Checkbox, Static

from chrys.app.tui.screens.dialogs.approval.dialog import ApprovalDialog
from chrys.app.tui.screens.main import screen as screen_module
from chrys.app.tui.screens.main.settings_coordinator import SettingsCoordinator
from chrys.app.tui.screens.settings import SettingsDialog
from chrys.app.tui.screens.settings.rows import SettingRow
from chrys.app.tui.widgets.chrome.app_header import AppHeader
from chrys.foundation.config.process_env import freeze_process_env
from chrys.foundation.config.settings import Settings
from chrys.foundation.config.settings_store import PersistResult, load_settings
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import ApprovalRequest
from chrys.service.profiles.agents.registry import AgentProfileRegistry
from tests.support.tui_app_harness import make_chrys_app
from tests.support.tui_helpers import click_when_settled
from tests.support.waiting import ENGINE_TEST_WAIT_TIMEOUT, wait_for, with_wait_deadline

if TYPE_CHECKING:
    from pathlib import Path


class _Coordinator(SettingsCoordinator):
    """A coordinator double: records the feedback the screen forwards."""

    def __init__(self) -> None:  # bypasses the real ctor on purpose
        self.written: list[PersistResult] = []
        self.reloaded = 0
        self.failed = 0
        self.projected: dict[str, object] = {}

    def on_written(self, result: PersistResult) -> None:
        self.written.append(result)

    def on_reloaded(self) -> None:
        self.reloaded += 1

    def on_write_failed(self) -> None:
        self.failed += 1

    def projected_value(self, key: str) -> object:
        return self.projected[key]


def test_write_and_reload_feedback_reach_only_an_existing_coordinator(monkeypatch: pytest.MonkeyPatch) -> None:
    """Recording a write before the panel opens must not create its coordinator.
    The shared settings handle receives the receipt either way."""
    confirmed: list[object] = []
    app = SimpleNamespace(settings_handle=SimpleNamespace(confirm_written=confirmed.append))
    monkeypatch.setattr(screen_module.MainScreen, "app", property(lambda _self: app))
    screen = object.__new__(screen_module.MainScreen)
    result = PersistResult(written={"session.title.auto": False}, rejected={})

    assert screen._existing_settings_coordinator() is None
    screen._on_settings_written(result)
    screen._on_settings_reloaded_for_panel()
    assert screen._existing_settings_coordinator() is None

    coordinator = _Coordinator()
    screen.__dict__["_settings_coordinator_instance"] = coordinator
    screen._on_settings_written(result)
    screen._on_settings_reloaded_for_panel()

    assert coordinator.written == [result]
    assert coordinator.reloaded == 1
    assert confirmed == [result.written, result.written]


def test_save_failures_toast_and_snap_the_panel_back(monkeypatch) -> None:
    app = SimpleNamespace(exiting=False)
    monkeypatch.setattr(screen_module.MainScreen, "app", property(lambda _self: app))
    notifications: list[tuple[str, str]] = []
    screen = object.__new__(screen_module.MainScreen)
    screen.__dict__["_view_adapter"] = SimpleNamespace(
        notify=lambda message, *, title, severity="information", timeout=3: notifications.append(
            (str(message), severity)
        )
    )
    coordinator = _Coordinator()
    screen.__dict__["_settings_coordinator_instance"] = coordinator
    screen._quitting = False
    screen._settings_failures_reported = 0
    monkeypatch.setattr(screen, "set_timer", lambda _seconds, _callback: None)

    screen._notify_settings_failure(RuntimeError("disk full"))
    from chrys.foundation.config.coercion import CoerceReason, invalid

    screen._notify_settings_rejected(
        PersistResult(written={}, rejected={"ui.theme": invalid(None, CoerceReason.EXPECTED_TEXT)})
    )
    screen._notify_settings_rejected(
        PersistResult(
            written={},
            rejected={"storage.session_root_dir": invalid(None, CoerceReason.IDLE_CLEANUP_CONFIRMATION_REQUIRED)},
        )
    )

    assert [severity for _message, severity in notifications] == ["error", "error", "error"]
    assert notifications[0][0] == "disk full"
    assert "settings.save_idle_cleanup_confirmation_required" in notifications[-1][0]
    assert coordinator.failed == 3


def test_inline_question_preference_follows_the_panel_before_the_reload_lands(monkeypatch) -> None:
    """A ticked checkbox is written at once but reaches the in-force settings only
    after the pending reload; a question arriving in between honours the tick."""
    screen = object.__new__(screen_module.MainScreen)
    fake_app = SimpleNamespace(settings_handle=SimpleNamespace(settings=SimpleNamespace(ask_user_inline=False)))
    monkeypatch.setattr(screen_module.MainScreen, "app", property(lambda self: fake_app))

    assert screen._question_inline_preferred() is False, "no panel yet: the in-force value"

    coordinator = _Coordinator()
    coordinator.projected = {"tools.ask_user.inline": True}
    screen.__dict__["_settings_coordinator_instance"] = coordinator

    assert screen._question_inline_preferred() is True


def test_settings_reload_reprojects_the_verify_command_word_list(monkeypatch) -> None:
    """The screen and the dashboard hold the word list as a projection taken at
    construction. A reload re-projects the value now in force — and must not
    record it as a runtime override, which would credit the reload to the
    layer nothing loads from and pin it over every later reload."""
    screen = object.__new__(screen_module.MainScreen)
    overridden: list[dict[str, object]] = []
    fake_app = SimpleNamespace(
        settings_handle=SimpleNamespace(
            settings=SimpleNamespace(trajectory_verify_commands="pytest,ruff check"),
            override=lambda **values: overridden.append(values),
        )
    )
    monkeypatch.setattr(screen_module.MainScreen, "app", property(lambda self: fake_app))
    applied: list[str] = []
    dashboard = SimpleNamespace(set_verify_commands=applied.append)
    monkeypatch.setattr(screen_module.MainScreen, "query_one", lambda self, *args, **kwargs: dashboard)
    screen._trajectory_verify_commands = "stale words"

    screen._refresh_trajectory_verify_commands()

    assert screen._trajectory_verify_commands == "pytest,ruff check"
    assert applied == ["pytest,ruff check"]
    assert overridden == []

    screen._refresh_trajectory_verify_commands()

    assert applied == ["pytest,ruff check"], "an unchanged value must not rebuild the projection"


def test_the_panel_locale_row_uses_the_shared_language_action() -> None:
    """Same path as the picker and ``/language``: a bundle that fails to load
    is reported through the navigation controller, not silently ignored."""
    screen = object.__new__(screen_module.MainScreen)
    requested: list[str] = []
    screen.__dict__["_navigation"] = SimpleNamespace(set_language=requested.append)

    screen._switch_locale_for_panel("zh-Hans")

    assert requested == ["zh-Hans"]


def test_the_settings_queue_is_built_once_and_shared_by_notifications() -> None:
    screen = object.__new__(screen_module.MainScreen)

    queue = screen._settings_persistence()

    assert screen._settings_persistence() is queue
    assert screen.__dict__["_settings_persistence_queue"] is queue


def _judged_call(request_id: str) -> ApprovalRequest:
    return ApprovalRequest(
        request_id=request_id,
        call_id=f"call-{request_id}",
        tool_name="run_command",
        tool_kind="shell",
        args={"command": "icode --version"},
        judging=True,
    )


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_unticking_the_auto_review_deferral_opens_the_next_judged_call_at_once(tmp_path: Path) -> None:
    """The screen reads the in-force choice per request, and the panel's live apply moves it."""
    bus = EventBus()
    app = make_chrys_app(tmp_path, event_bus=bus)
    async with app.run_test(size=(120, 36)) as pilot:
        main = app._main_screen
        assert main is not None
        reviewing = main.query_one(AppHeader).query_one("#approval-reviewing", Static)

        await bus.publish(_judged_call("hidden"), raise_handler_errors=True)
        await wait_for(
            lambda: reviewing.visible and reviewing.render().plain.rstrip().endswith(" Reviewing"),
            pilot=pilot,
            description="the judged call counted",
        )
        assert app.screen is main

        main._settings_coordinator().apply_live("ui.approval.defer_while_judging", False)
        await bus.publish(_judged_call("shown"), raise_handler_errors=True)

        await wait_for(
            lambda: isinstance(app.screen, ApprovalDialog) and app.screen.is_mounted,
            pilot=pilot,
            description="the next judged call's dialog",
        )
        assert sum(isinstance(screen, ApprovalDialog) for screen in app.screen_stack) == 1
        assert reviewing.render().plain.rstrip().endswith(" Reviewing")


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
@pytest.mark.parametrize("width,locale", [(60, "zh-Hans"), (100, "en")])
async def test_git_write_checkbox_persists_live_and_reprojects_on_reopen(
    tmp_path: Path, frozen_earlier_heap, width: int, locale: str
) -> None:
    freeze_process_env()
    app = make_chrys_app(tmp_path, settings=Settings(locale=locale), agent_registry=AgentProfileRegistry())
    key = "approval.allow_git_writes"
    async with app.run_test(size=(width, 46)) as pilot:
        main = app._main_screen
        assert main is not None
        for desired in (False, True):
            main._open_settings("safety")
            await wait_for(
                lambda: isinstance(app.screen, SettingsDialog) and app.screen.is_mounted,
                pilot=pilot,
                description="settings dialog mounted",
            )
            dialog = app.screen
            await wait_for(
                lambda dialog=dialog: any(row.spec.key == key for row in dialog.rows()),
                pilot=pilot,
                description="Git write row projected",
            )
            row = next(row for row in dialog.query(SettingRow) if row.spec.key == key)
            checkbox = row.query_one(Checkbox)
            assert checkbox.value is not desired
            await click_when_settled(pilot, checkbox)
            await wait_for(
                lambda desired=desired: app.settings_handle.settings.approval_allow_git_writes is desired, pilot=pilot
            )
            assert app.screen is dialog
            await main._settings_persistence().flush()
            assert load_settings().settings.approval_allow_git_writes is desired
            assert "approval_allow_git_writes" in app.settings_handle.confirmed_overrides()
            dialog.reproject()
            assert checkbox.value is desired
            await pilot.press("escape")
            await wait_for(lambda: app.screen is main, pilot=pilot, description="settings closed")


async def test_human_approval_timeout_from_settings_rejects_and_closes_the_real_dialog(tmp_path: Path) -> None:
    from chrys.foundation.config.settings import Settings
    from chrys.foundation.events.types import ApprovalResponse

    bus = EventBus()
    responses: list[ApprovalResponse] = []

    async def collect(event: ApprovalResponse) -> None:
        responses.append(event)

    await bus.subscribe(ApprovalResponse, collect)
    app = make_chrys_app(tmp_path, event_bus=bus, settings=Settings(approval_timeout_seconds=1))
    async with app.run_test(size=(120, 36)) as pilot:
        main = app._main_screen
        assert main is not None
        await bus.publish(
            ApprovalRequest(request_id="timeout", tool_name="shell", args={"command": "pwd"}),
            raise_handler_errors=True,
        )
        await wait_for(
            lambda: isinstance(app.screen, ApprovalDialog) and app.screen.is_mounted,
            pilot=pilot,
            description="human approval dialog is shown",
        )
        await wait_for(lambda: bool(responses), pilot=pilot, description="configured human approval timeout")
        assert len(responses) == 1
        assert responses[0].request_id == "timeout"
        assert responses[0].approved is False
        assert responses[0].reason == "Human approval request timed out."
        assert responses[0].outcome == "timeout"
        await wait_for(lambda: app.screen is main, pilot=pilot, description="timed-out approval closes")
        assert main._events._approval()._timeouts == {}
        assert main._events._approval().open_dialogs == {}
    await bus.unsubscribe(ApprovalResponse, collect)


async def test_after_a_timeout_the_next_approval_still_delivers_the_users_answer(tmp_path: Path) -> None:
    from chrys.foundation.config.settings import Settings
    from chrys.foundation.events.types import ApprovalResponse

    bus = EventBus()
    responses: list[ApprovalResponse] = []

    async def collect(event: ApprovalResponse) -> None:
        responses.append(event)

    await bus.subscribe(ApprovalResponse, collect)
    app = make_chrys_app(tmp_path, event_bus=bus, settings=Settings(approval_timeout_seconds=1))
    try:
        async with app.run_test(size=(120, 36)) as pilot:
            main = app._main_screen
            assert main is not None
            controller = main._events._approval()
            # Only the first request expires: the user must not race a deadline.
            controller._timeout_seconds = lambda: 1 if "expires" in controller.open_dialogs else 3600
            for request_id in ("expires", "answered", "next"):
                await bus.publish(
                    ApprovalRequest(request_id=request_id, tool_name="shell", args={"command": "pwd"}),
                    raise_handler_errors=True,
                )

            def showing(request_id: str) -> bool:
                screen = app.screen
                return (
                    isinstance(screen, ApprovalDialog)
                    and screen.is_mounted
                    and screen is controller.open_dialogs.get(request_id)
                )

            await wait_for(lambda: bool(responses), pilot=pilot, description="first approval times out")
            assert [(event.request_id, event.approved) for event in responses] == [("expires", False)]
            await wait_for(lambda: showing("answered"), pilot=pilot, description="second approval is shown")
            await pilot.press("y")
            await wait_for(lambda: len(responses) == 2, pilot=pilot, description="answer to the second approval")
            assert [(event.request_id, event.approved) for event in responses] == [
                ("expires", False),
                ("answered", True),
            ]
            assert [event.outcome for event in responses] == ["timeout", "user"]
            await wait_for(lambda: showing("next"), pilot=pilot, description="third approval is shown")
    finally:
        await bus.unsubscribe(ApprovalResponse, collect)


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_reload_command_flushes_panel_before_publishing_and_refuses_failed_save(tmp_path: Path) -> None:
    from chrys.foundation.config.user_settings import user_settings_path
    from chrys.foundation.events.types import SettingsReload
    from tests.support.tui_app_harness import SessionGenerationEngine

    bus = EventBus()
    seen = []
    path = user_settings_path()

    async def observe(event: SettingsReload) -> None:
        assert event.session_id == "started-but-not-ready"
        seen.append((event.manual, path.read_text(encoding="utf-8")))

    await bus.subscribe(SettingsReload, observe)

    class BeforeSessionReady(SessionGenerationEngine):
        session_id = "started-but-not-ready"

    app = make_chrys_app(tmp_path, event_bus=bus, engine=BeforeSessionReady())
    async with app.run_test(size=(120, 36)):
        main = app._main_screen
        assert main is not None
        main._settings_persistence().schedule({"trajectory.verify_commands": "my-test-command"})
        assert main._suggestions.dispatch_slash_command("/reload")
        await main.workers.wait_for_complete()
        assert len(seen) == 1
        assert seen[0][0] and "my-test-command" in seen[0][1]
        path.write_text("ui: [broken", encoding="utf-8")
        main._settings_persistence().schedule({"trajectory.verify_commands": "rejected"})
        assert main._suggestions.dispatch_slash_command("/reload")
        await main.workers.wait_for_complete()
        assert len(seen) == 1
        assert path.read_text(encoding="utf-8") == "ui: [broken"
