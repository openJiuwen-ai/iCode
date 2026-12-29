# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""SettingsCoordinator: projection, restart tracking and the close-time reload."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Iterable, Mapping
from pathlib import Path
from typing import Any, cast

import pytest

from chrys.app.tui.i18n import LocaleController
from chrys.app.tui.notifications.settings import NotificationSettings
from chrys.app.tui.screens.main import settings_persistence
from chrys.app.tui.screens.main.settings_coordinator import SettingsCoordinator, SettingsCoordinatorCallbacks
from chrys.app.tui.screens.main.settings_persistence import SettingsPersistenceQueue
from chrys.app.tui.screens.main.state import MainScreenServices
from chrys.app.tui.screens.settings import Suggestions
from chrys.foundation.config.settings import Settings
from chrys.foundation.config.settings_store import LoadedSettings, PersistResult, SettingsHandle
from chrys.foundation.config.spec import ChoiceProvider, SettingOrigin, Source
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import SettingsReload, SettingsReloaded
from chrys.foundation.i18n import msg
from chrys.foundation.i18n.formatting import format_message
from chrys.sdk import SessionSettings
from chrys.service.profiles.models.registry import ModelProfileRegistry
from chrys.service.profiles.models.schema import ModelProfile

_RELOAD_KEY = "session.title.auto"
_RESTART_KEY = "otel.enabled"
_LIVE_KEY = "ui.theme"


class _Recorder:
    def __init__(self) -> None:
        self.calls: list[tuple[dict[str, Any], tuple[str, ...]]] = []

    def persist(
        self, values: Mapping[str, Any], *, remove: Iterable[str] = (), lock_timeout: Any = None
    ) -> PersistResult:
        self.calls.append((dict(values), tuple(remove)))
        return PersistResult(written=dict(values), rejected={})


class _View:
    def __init__(self) -> None:
        self.pushed: list[tuple[object, object | None]] = []
        self.notifications: list[tuple[str, str]] = []

    def notify(self, message: Any, *, title: Any, severity: str = "information", timeout: float | None = 3) -> None:
        self.notifications.append((format_message(message), severity))

    def push_screen(self, screen: object, callback: object | None = None) -> object:
        self.pushed.append((screen, callback))
        return None

    def run_worker(self, awaitable: Any, *, group: str) -> None:
        raise AssertionError("not used")

    def open_runtime_details(self, details: object) -> None:
        raise AssertionError("not used")

    def set_chat_profile(self, profile: str) -> None:
        raise AssertionError("not used")

    def set_status_profile(self, profile: str, *, description: str = "") -> None:
        raise AssertionError("not used")

    def focus_input(self) -> None:
        raise AssertionError("not used")


class _Dialog:
    def __init__(self) -> None:
        self.reprojections = 0

    def reproject(self) -> None:
        self.reprojections += 1


class _NotificationService:
    def __init__(self) -> None:
        self.settings = NotificationSettings()
        self.updated: list[NotificationSettings] = []
        self.tested: list[NotificationSettings] = []

    def update_settings(self, settings: NotificationSettings) -> None:
        self.updated.append(settings)
        self.settings = settings

    async def test(self, settings: NotificationSettings) -> bool:
        self.tested.append(settings)
        return True


class _Harness:
    def __init__(
        self,
        monkeypatch: pytest.MonkeyPatch,
        settings: Settings | None = None,
        *,
        provenance: Mapping[str, SettingOrigin] | None = None,
        model_registry: ModelProfileRegistry | None = None,
    ) -> None:
        self.recorder = _Recorder()
        monkeypatch.setattr(settings_persistence, "persist", self.recorder.persist)
        self.bus = EventBus()
        self.handle = SettingsHandle(LoadedSettings(settings=settings or Settings(), provenance=dict(provenance or {})))
        self.locale_controller = LocaleController(Settings(locale="zh-Hans"))
        self.view = _View()
        self.themes: list[str] = []
        self.locales: list[str] = []
        self.verify_commands: list[str] = []
        self.defer_while_judging: list[bool] = []
        self.saved_notifications: list[NotificationSettings] = []
        self.notification_service = _NotificationService()
        self.turn_task: asyncio.Task[None] | None = None
        self.turn_running = False
        self.rejected: list[PersistResult] = []
        self.failures: list[Exception] = []
        self.queue = SettingsPersistenceQueue(
            notify_failure=self.failures.append,
            notify_rejected=self.rejected.append,
            logger=logging.getLogger(__name__),
            on_written=self._on_written,
            save_delay_seconds=60,
            flush_lock_timeout_seconds=0.2,
        )
        self.coordinator = SettingsCoordinator(
            services=MainScreenServices(bus=self.bus, model_registry=model_registry),
            settings_handle=self.handle,
            queue=self.queue,
            view=cast(Any, self.view),
            locale_controller=self.locale_controller,
            callbacks=SettingsCoordinatorCallbacks(
                apply_theme=self.themes.append,
                switch_locale=self.locales.append,
                apply_trajectory_verify_commands=self.verify_commands.append,
                apply_approval_defer_while_judging=self.defer_while_judging.append,
                apply_approval_allow_git_writes=lambda value: self.handle.override(approval_allow_git_writes=value),
                list_themes=lambda: ["textual-dark", "chrys", "chrys-legacy"],
                save_notifications=self.saved_notifications.append,
                notification_service=lambda: self.notification_service,
                reload_settings=SessionSettings(self.bus).apply,
                turn_lifecycle_task=lambda: self.turn_task,
                turn_in_progress=lambda: self.turn_running,
            ),
        )
        self.dialog = _Dialog()
        self.coordinator.attach_dialog(self.dialog)
        self.reloads = 0

    def _on_written(self, result: PersistResult) -> None:
        # The queue is built before the coordinator; resolve it late.
        result.confirm(self.handle)
        self.coordinator.on_written(result)

    async def install_engine(self, *, reject: bool = False, reinstall: Settings | None = None) -> None:
        """A stand-in for the engine: reload inline, then echo ``SettingsReloaded``."""

        async def _on_reload(event: SettingsReload) -> None:
            self.reloads += 1
            if reject:
                return
            if reinstall is not None:
                self.handle.install(LoadedSettings(settings=reinstall, provenance={}))
            event.applied = True
            await self.bus.publish(SettingsReloaded())

        async def _on_reloaded(_event: SettingsReloaded) -> None:
            self.coordinator.on_reloaded()

        await self.bus.subscribe(SettingsReload, _on_reload)
        await self.bus.subscribe(SettingsReloaded, _on_reloaded)

    async def close_and_settle(self) -> None:
        self.coordinator.on_dialog_closed()
        task = self.coordinator._finalize_task
        assert task is not None
        await task


def _written(**values: Any) -> PersistResult:
    return PersistResult(written=dict(values), rejected={})


async def test_live_keys_route_to_their_writers_and_never_to_the_queue(monkeypatch: pytest.MonkeyPatch) -> None:
    h = _Harness(monkeypatch)

    h.coordinator.apply_live("ui.theme", "chrys-legacy")
    h.coordinator.apply_live("ui.locale", "zh-Hans")
    h.coordinator.apply_live("trajectory.verify_commands", "pytest,ruff")

    assert h.themes == ["chrys-legacy"]
    assert h.locales == ["zh-Hans"]
    assert h.verify_commands == ["pytest,ruff"]
    assert h.recorder.calls == []
    # The locale row is reprojected after the switch: a bundle that failed to
    # load keeps the old locale in force and the row must show that.
    assert h.dialog.reprojections == 1
    with pytest.raises(ValueError, match="no live writer"):
        h.coordinator.apply_live(_RELOAD_KEY, False)
    # A LIVE key the panel does not render has no writer here either.
    with pytest.raises(ValueError, match="no live writer"):
        h.coordinator.apply_live("ui.editor.keymap", "vim")


async def test_the_approval_deferral_choice_applies_at_once_and_saves_without_a_reload(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    h = _Harness(monkeypatch)
    await h.install_engine()

    h.coordinator.apply_live("ui.approval.defer_while_judging", False)

    assert h.defer_while_judging == [False]
    assert h.recorder.calls == []

    await h.close_and_settle()

    assert h.recorder.calls == [({"ui.approval.defer_while_judging": False}, ())]
    assert h.reloads == 0
    assert h.coordinator.reload_dirty() is False


async def test_baseline_interval_updates_the_running_handle_and_persists(monkeypatch: pytest.MonkeyPatch) -> None:
    h = _Harness(monkeypatch)
    await h.install_engine()
    h.coordinator.apply_live("approval.baseline_learning_interval_replies", 3)
    assert h.handle.settings.approval_baseline_learning_interval_replies == 3
    await h.close_and_settle()
    assert h.recorder.calls == [({"approval.baseline_learning_interval_replies": 3}, ())]
    assert h.reloads == 0


async def test_prompt_shortcut_direct_send_updates_the_running_handle_and_persists(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    h = _Harness(monkeypatch)
    await h.install_engine()
    h.coordinator.apply_live("ui.prompt_shortcuts.direct_send", True)
    assert h.handle.settings.prompt_shortcuts_direct_send is True
    await h.close_and_settle()
    assert h.recorder.calls == [({"ui.prompt_shortcuts.direct_send": True}, ())]
    assert h.reloads == 0


async def test_written_values_project_until_the_live_settings_catch_up(monkeypatch: pytest.MonkeyPatch) -> None:
    h = _Harness(monkeypatch)
    assert h.coordinator.projected_value(_RELOAD_KEY) is True

    h.coordinator.on_written(_written(**{_RELOAD_KEY: False}))

    assert h.coordinator.projected_value(_RELOAD_KEY) is False
    assert h.coordinator.reload_dirty() is True
    assert h.dialog.reprojections == 1

    # The reload installs the new document: desired is pruned, projection reads live.
    h.handle.install(LoadedSettings(settings=Settings(session_title_auto=False), provenance={}))
    h.coordinator.on_reloaded()
    assert h.coordinator._edits._desired == {}
    assert h.coordinator.projected_value(_RELOAD_KEY) is False


async def test_trust_switch_shows_the_effective_value_after_reload(monkeypatch: pytest.MonkeyPatch) -> None:
    key = "workdir.hooks_enabled"
    h = _Harness(monkeypatch)
    await h.install_engine(reinstall=Settings(workdir_hooks_enabled=False))
    h.coordinator.on_written(_written(**{key: True}))
    assert h.coordinator.projected_value(key) is True

    await h.close_and_settle()

    assert h.reloads == 1
    assert h.coordinator.projected_value(key) is False


async def test_search_ignore_setting_reloads_on_dialog_close(monkeypatch: pytest.MonkeyPatch) -> None:
    key = "tools.search.respect_gitignore"
    h = _Harness(monkeypatch)
    await h.install_engine(reinstall=Settings(search_respect_gitignore=False))
    h.coordinator.schedule_persist({key: False})
    try:
        await h.close_and_settle()
        assert h.reloads == 1
        assert h.handle.settings.search_respect_gitignore is False
        assert h.coordinator.projected_value(key) is False
    finally:
        await h.queue.flush()


async def test_closed_dialog_is_not_reprojected_when_reload_lands(monkeypatch: pytest.MonkeyPatch) -> None:
    h = _Harness(monkeypatch)
    h.coordinator.on_dialog_closed()
    finalize = h.coordinator._finalize_task
    assert finalize is not None

    h.coordinator.on_reloaded()
    await finalize

    assert h.dialog.reprojections == 0


async def test_greyed_layers_project_the_value_in_force_and_drop_desired(monkeypatch: pytest.MonkeyPatch) -> None:
    h = _Harness(
        monkeypatch, Settings(session_title_auto=True), provenance={_RELOAD_KEY: SettingOrigin(layer=Source.ENV)}
    )

    h.coordinator.on_written(_written(**{_RELOAD_KEY: False}))

    assert h.coordinator.projected_value(_RELOAD_KEY) is True
    assert h.coordinator._edits._desired == {}


async def test_restart_keys_are_pending_only_while_they_differ_from_the_process_value(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    h = _Harness(monkeypatch)
    assert h.coordinator._edits.restart_in_force[_RESTART_KEY] is False
    assert h.coordinator.restart_pending_keys() == frozenset()

    h.coordinator.on_written(_written(**{_RESTART_KEY: True}))
    assert h.coordinator.restart_pending_keys() == frozenset({_RESTART_KEY})
    # A RESTART write is not a reload.
    assert h.coordinator.reload_dirty() is False

    # Writing the process value back clears the pending badge again.
    h.coordinator.on_written(_written(**{_RESTART_KEY: False}))
    assert h.coordinator.restart_pending_keys() == frozenset()

    # Even a reload that installs the new value cannot make it "in force":
    # restart_in_force is captured once and never moves.
    h.coordinator.on_written(_written(**{_RESTART_KEY: True}))
    h.handle.install(LoadedSettings(settings=Settings(otel_enabled=True), provenance={}))
    h.coordinator.on_reloaded()
    assert h.coordinator._edits.restart_in_force[_RESTART_KEY] is False
    assert h.coordinator.projected_value(_RESTART_KEY) is True


async def test_default_writes_are_projected_and_live_keys_are_ignored(monkeypatch: pytest.MonkeyPatch) -> None:
    h = _Harness(monkeypatch)

    h.handle.note_approval_default_written("auto")
    h.coordinator.on_written(_written(**{"approval.default_mode": "auto"}))
    h.coordinator.on_written(_written(**{_LIVE_KEY: "chrys-legacy"}))

    assert h.coordinator.projected_value("approval.default_mode") == "auto"
    assert h.coordinator._edits._desired == {}  # the shared handle already matches the write
    assert h.dialog.reprojections == 2


async def test_closing_flushes_then_publishes_one_reload_and_acks_it(monkeypatch: pytest.MonkeyPatch) -> None:
    h = _Harness(monkeypatch)
    await h.install_engine(reinstall=Settings(session_title_auto=False))
    h.coordinator.schedule_persist({_RELOAD_KEY: False})
    assert h.recorder.calls == []

    await h.close_and_settle()

    assert h.recorder.calls == [({_RELOAD_KEY: False}, ())]
    assert h.reloads == 1
    assert h.coordinator.reload_dirty() is False
    assert h.coordinator._edits._desired == {}
    assert h.coordinator._finalize_task is None


async def test_closing_without_reload_edits_publishes_nothing(monkeypatch: pytest.MonkeyPatch) -> None:
    h = _Harness(monkeypatch)
    await h.install_engine()
    h.coordinator.schedule_persist({_RESTART_KEY: True})

    await h.close_and_settle()

    assert h.recorder.calls == [({_RESTART_KEY: True}, ())]
    assert h.reloads == 0
    assert h.coordinator.restart_pending_keys() == frozenset({_RESTART_KEY})


async def test_a_rejected_reload_keeps_the_dirty_flag_for_the_next_close(monkeypatch: pytest.MonkeyPatch) -> None:
    h = _Harness(monkeypatch)
    await h.install_engine(reject=True)
    h.coordinator.schedule_persist({_RELOAD_KEY: False})

    await h.close_and_settle()
    assert h.reloads == 1
    assert h.coordinator.reload_dirty() is True
    assert h.coordinator.projected_value(_RELOAD_KEY) is False

    # A reload the engine did not ack is retried the next time the dialog closes.
    await h.close_and_settle()
    assert h.reloads == 2


async def test_unrelated_event_during_a_rejected_reload_cannot_confirm_saved_edits(monkeypatch) -> None:
    h = _Harness(monkeypatch)
    await h.install_engine(reject=True)

    async def unrelated(_event: SettingsReload) -> None:
        await h.bus.publish(SettingsReloaded())

    await h.bus.subscribe(SettingsReload, unrelated)
    h.coordinator.schedule_persist({_RELOAD_KEY: False})
    await h.close_and_settle()
    h.coordinator.attach_dialog(h.dialog)
    assert h.coordinator.reload_dirty()
    assert h.coordinator.projected_value(_RELOAD_KEY) is False
    await h.close_and_settle()
    assert h.reloads == 2


async def test_applied_receipt_settles_without_inline_ui_notification(monkeypatch) -> None:
    h = _Harness(monkeypatch)

    async def apply(event: SettingsReload) -> None:
        event.applied = True

    await h.bus.subscribe(SettingsReload, apply)
    h.coordinator.schedule_persist({_RELOAD_KEY: False})
    await h.close_and_settle()
    assert not h.coordinator.reload_dirty()


@pytest.mark.parametrize("failure", [asyncio.CancelledError, RuntimeError])
async def test_reload_without_a_receipt_remains_pending(monkeypatch, failure) -> None:
    async def interrupt(self, _command: SettingsReload) -> None:
        raise failure()

    monkeypatch.setattr(SessionSettings, "apply", interrupt)
    h = _Harness(monkeypatch)
    h.coordinator.on_written(_written(**{_RELOAD_KEY: False}))
    with pytest.raises(failure):
        await h.close_and_settle()
    assert h.coordinator.reload_dirty()
    assert h.coordinator.projected_value(_RELOAD_KEY) is False


@pytest.mark.parametrize("first_applied", [True, False])
async def test_reopening_and_undoing_a_change_while_reload_is_pending(monkeypatch, first_applied) -> None:
    h = _Harness(monkeypatch)
    started = asyncio.Event()
    resume = asyncio.Event()

    async def reload(event: SettingsReload) -> None:
        h.reloads += 1
        if h.reloads == 1:
            started.set()
            await resume.wait()
            if not first_applied:
                return
        h.handle.install(LoadedSettings(settings=Settings(session_title_auto=h.reloads == 2), provenance={}))
        event.applied = True
        h.coordinator.on_reloaded()

    await h.bus.subscribe(SettingsReload, reload)
    h.coordinator.on_written(_written(**{_RELOAD_KEY: False}))
    h.coordinator.on_dialog_closed()
    task = h.coordinator._finalize_task
    assert task is not None
    await started.wait()
    h.coordinator.attach_dialog(h.dialog)
    h.coordinator.on_written(_written(**{_RELOAD_KEY: True}))
    assert h.coordinator.projected_value(_RELOAD_KEY) is True
    if not first_applied:
        h.coordinator.on_dialog_closed()
    resume.set()
    await task
    assert h.coordinator.projected_value(_RELOAD_KEY) is True
    if first_applied:
        await h.close_and_settle()
    assert h.reloads == 2
    assert not h.coordinator.reload_dirty()


async def test_finalize_waits_for_the_running_turn_before_reloading(monkeypatch: pytest.MonkeyPatch) -> None:
    h = _Harness(monkeypatch)
    await h.install_engine(reinstall=Settings(session_title_auto=False))
    release = asyncio.Event()

    async def _turn() -> None:
        await release.wait()

    h.turn_task = asyncio.create_task(_turn())
    h.turn_running = True
    h.coordinator.schedule_persist({_RELOAD_KEY: False})
    h.coordinator.on_dialog_closed()
    finalize = h.coordinator._finalize_task
    assert finalize is not None
    await asyncio.sleep(0.05)
    # The write already landed, the reload waits for the turn.
    assert h.recorder.calls == [({_RELOAD_KEY: False}, ())]
    assert h.reloads == 0
    assert h.coordinator.turn_in_progress() is True

    release.set()
    await finalize
    assert h.reloads == 1
    assert h.coordinator.reload_dirty() is False


async def test_a_reclose_during_finalize_reloads_again_when_more_edits_landed(monkeypatch: pytest.MonkeyPatch) -> None:
    h = _Harness(monkeypatch)
    await h.install_engine()
    release = asyncio.Event()

    async def _turn() -> None:
        await release.wait()

    h.turn_task = asyncio.create_task(_turn())
    h.coordinator.schedule_persist({_RELOAD_KEY: False})
    h.coordinator.on_dialog_closed()
    finalize = h.coordinator._finalize_task
    assert finalize is not None
    await asyncio.sleep(0.05)
    # The dialog was reopened and closed again with a second reload edit while
    # the first close still waited on the turn: still one finalize task.
    h.coordinator.schedule_persist({"workdir.config_enabled": True})
    h.coordinator.on_dialog_closed()
    assert h.coordinator._finalize_task is finalize

    release.set()
    await finalize
    assert h.recorder.calls == [({_RELOAD_KEY: False}, ()), ({"workdir.config_enabled": True}, ())]
    # Both edits were flushed before the reload, so one reload covered them.
    assert h.reloads == 1
    assert h.coordinator.reload_dirty() is False


async def test_undoing_default_agent_does_not_mask_a_later_reload(monkeypatch: pytest.MonkeyPatch) -> None:
    h = _Harness(monkeypatch, Settings(default_agent="Code"))
    key = "agent.default_profile"
    h.coordinator.schedule_persist({key: "Reviewer"})
    await h.queue.flush()
    h.coordinator.schedule_persist({key: "Code"})
    await h.close_and_settle()

    h.handle.install(LoadedSettings(settings=Settings(default_agent="Planner"), provenance={}))
    h.coordinator.on_reloaded()
    h.coordinator.attach_dialog(h.dialog)
    assert h.coordinator.projected_value(key) == "Planner"


async def test_startup_only_keys_are_written_but_never_trigger_a_reload(monkeypatch: pytest.MonkeyPatch) -> None:
    """The default agent and approval mode are read at startup: a rebuild would apply nothing."""
    h = _Harness(monkeypatch)
    await h.install_engine()
    h.coordinator.schedule_persist({"agent.default_profile": "reviewer"})
    h.coordinator.schedule_persist({"approval.default_mode": "auto"})

    await h.close_and_settle()

    assert h.recorder.calls == [({"agent.default_profile": "reviewer", "approval.default_mode": "auto"}, ())]
    assert h.reloads == 0
    assert h.coordinator.reload_dirty() is False
    # The saved values still project until a later reload lets ``loaded`` catch up.
    assert h.coordinator.projected_value("agent.default_profile") == "reviewer"
    assert h.coordinator.projected_value("approval.default_mode") == "auto"

    # Together with a real reload key they ride along in that reload.
    h.coordinator.schedule_persist({_RELOAD_KEY: False})
    await h.close_and_settle()
    assert h.reloads == 1


async def test_reopening_during_the_turn_defers_the_reload_to_the_next_close(monkeypatch: pytest.MonkeyPatch) -> None:
    """A finalize started by an earlier close must not reload under a reopened panel."""
    h = _Harness(monkeypatch)
    await h.install_engine()
    release = asyncio.Event()

    async def _turn() -> None:
        await release.wait()

    h.turn_task = asyncio.create_task(_turn())
    h.coordinator.schedule_persist({_RELOAD_KEY: False})
    h.coordinator.on_dialog_closed()
    finalize = h.coordinator._finalize_task
    assert finalize is not None
    await asyncio.sleep(0.05)
    # Reopened while the turn still runs, and edited again.
    h.coordinator.attach_dialog(h.dialog)
    h.coordinator.schedule_persist({"workdir.config_enabled": True})

    release.set()
    await finalize
    # The turn ended with the panel open: nothing was applied, the flag stays.
    assert h.reloads == 0
    assert h.coordinator.reload_dirty() is True
    assert h.coordinator._finalize_task is None

    # Closing the reopened panel reloads once, covering both edits.
    await h.close_and_settle()
    assert h.recorder.calls == [({_RELOAD_KEY: False}, ()), ({"workdir.config_enabled": True}, ())]
    assert h.reloads == 1
    assert h.coordinator.reload_dirty() is False


async def test_reopening_during_the_final_flush_defers_the_reload_too(monkeypatch: pytest.MonkeyPatch) -> None:
    """The flush before the reload can wait on disk; a reopen during it must still defer."""
    h = _Harness(monkeypatch)
    await h.install_engine()
    real_flush = h.coordinator._flush
    flushes = 0
    entered = asyncio.Event()
    gate = asyncio.Event()

    async def slow_flush() -> None:
        nonlocal flushes
        flushes += 1
        if flushes == 2:
            entered.set()
            await gate.wait()
        await real_flush()

    monkeypatch.setattr(h.coordinator, "_flush", slow_flush)
    h.coordinator.schedule_persist({_RELOAD_KEY: False})
    h.coordinator.on_dialog_closed()
    finalize = h.coordinator._finalize_task
    assert finalize is not None
    await entered.wait()
    # Reopened while the second flush is still waiting.
    h.coordinator.attach_dialog(h.dialog)
    gate.set()
    await finalize

    assert h.reloads == 0
    assert h.coordinator.reload_dirty() is True
    assert h.coordinator._finalize_task is None

    await h.close_and_settle()
    assert h.reloads == 1
    assert h.coordinator.reload_dirty() is False


async def test_confirm_pushes_a_warning_confirm_dialog_and_relays_the_answer(monkeypatch: pytest.MonkeyPatch) -> None:
    from chrys.app.tui.screens.dialogs.confirm import ConfirmDialog
    from chrys.app.tui.screens.settings.rows import confirm_message_for

    h = _Harness(monkeypatch)
    answers: list[bool] = []

    message = confirm_message_for("log.raw_http_capture")
    h.coordinator.confirm(message, answers.append)

    assert len(h.view.pushed) == 1
    dialog, callback = h.view.pushed[0]
    assert isinstance(dialog, ConfirmDialog)
    assert dialog._title == "确认设置"
    assert dialog._message == (
        "将以明文把提示词、输出及 URL/请求头/请求体凭据写入 <session>/llm_raw_http.jsonl。是否继续？"  # noqa: RUF001
    )
    assert dialog._confirm_label == "继续"
    assert dialog._cancel_label == "取消"
    assert callable(callback)
    callback(None)
    callback(True)
    assert answers == [False, True]


async def test_choices_and_notification_ports_come_from_the_callbacks(monkeypatch: pytest.MonkeyPatch) -> None:
    h = _Harness(monkeypatch)
    assert h.coordinator.resolve_choices(ChoiceProvider.THEMES) == [
        ("chrys", "chrys"),
        ("chrys-legacy", "chrys-legacy"),
        ("textual-dark", "textual-dark"),
    ]
    # No registries on the services: empty suggestion lists, never an error.
    assert h.coordinator.resolve_choices(Suggestions.AGENT_PROFILES) == []
    assert h.coordinator.resolve_choices(Suggestions.MODEL_PROFILES) == []

    ports = h.coordinator.notifications()
    edited = NotificationSettings(enabled=False)
    assert ports.current() == NotificationSettings()
    assert ports.save(edited) is True
    assert h.notification_service.updated == [edited]
    assert h.saved_notifications == [edited]
    assert ports.current() == edited
    assert await ports.test(edited) is True
    assert h.notification_service.tested == [edited]

    h.coordinator.notify_error(msg("tui.test.error", fallback="Nope").bind())
    assert h.view.notifications == [("Nope", "error")]


async def test_model_choices_come_from_the_registry_by_profile_id(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    registry = ModelProfileRegistry()
    registry.register(ModelProfile(id="p1", name="One", model_id="vendor/one"))
    registry.register(ModelProfile(id="p2", name="Two", model_id="vendor/two"))
    registry.register(ModelProfile(id="p3", name="Two again", model_id="vendor/two"))
    registry.register(ModelProfile(id="p4", name="Unfinished"))
    h = _Harness(monkeypatch, model_registry=registry)
    assert h.coordinator.resolve_choices(Suggestions.MODEL_PROFILES) == [
        ("p1", "One"),
        ("p2", "Two"),
        ("p3", "Two again"),
        ("p4", "Unfinished"),
    ]
    assert h.coordinator.resolve_choices(Suggestions.AGENT_PROFILES) == []


async def test_session_storage_port_probes_and_plans_through_the_foundation(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    h = _Harness(monkeypatch)
    storage = h.coordinator.session_storage()

    good = storage.probe_root(str(tmp_path / "root"))
    assert good == tmp_path / "root" / "sessions"
    assert good.is_dir()
    blocker = tmp_path / "file"
    blocker.write_text("x")
    assert storage.probe_root(str(blocker)) is None

    session_dir = tmp_path / "root" / "sessions" / "abc123"
    session_dir.mkdir()
    (session_dir / "session.json").write_text("{}")
    plan = storage.plan_migration(tmp_path / "root" / "sessions", tmp_path / "next" / "sessions")
    assert [item.session_id for item in plan.items] == ["abc123"]
    report = await storage.run_migration(plan)
    assert report.copied == ("abc123",)
    assert (tmp_path / "next" / "sessions" / "abc123").is_dir()


async def test_an_external_reload_prunes_desired_but_keeps_the_dirty_flag(monkeypatch: pytest.MonkeyPatch) -> None:
    """A ``SettingsReloaded`` the finalize task did not cause (a model pick, an
    ``/approval`` change) reprojects, but is no evidence our edit was reloaded."""
    h = _Harness(monkeypatch)
    h.coordinator.on_written(_written(**{_RELOAD_KEY: False}))
    assert h.coordinator.reload_dirty() is True

    h.handle.install(LoadedSettings(settings=Settings(session_title_auto=False), provenance={}))
    h.coordinator.on_reloaded()

    assert h.coordinator._edits._desired == {}
    assert h.coordinator.reload_dirty() is True
    assert h.dialog.reprojections == 2


async def test_projection_includes_debounced_cleanup_edit(monkeypatch: pytest.MonkeyPatch) -> None:
    harness = _Harness(monkeypatch)
    harness.coordinator.schedule_persist({"mutations.snapshot.max_idle_days": 7})
    assert harness.coordinator.projected_value("mutations.snapshot.max_idle_days") == 7
    await harness.queue.flush()


async def test_cleanup_edit_uses_write_receipt_and_rechecks_after_confirmation(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from chrys.foundation.config.settings_store import persist
    from chrys.foundation.config.user_settings import user_settings_path
    from chrys.foundation.config.yaml_store import lock_path_for
    from chrys.foundation.util.lock import FileLock

    h = _Harness(monkeypatch)
    monkeypatch.setattr(settings_persistence, "persist", persist)
    monkeypatch.delenv("CHRYS_SESSION_ROOT_DIR", raising=False)
    settings = user_settings_path()
    settings.parent.mkdir(parents=True, exist_ok=True)
    original = tmp_path / "old"
    replacement = tmp_path / "new"
    assert persist({"storage.session_root_dir": str(original)}).ok

    update = {"mutations.snapshot.max_idle_days": 7}
    receipts: list[PersistResult | None] = []
    with FileLock(lock_path_for(settings), timeout=0.1):
        h.coordinator.schedule_cleanup_edit(update, receipts.append)
        await asyncio.sleep(0)
        assert receipts == []
        assert h.failures == []

    assert await h.queue.flush()
    first = receipts[-1]
    assert first is not None
    expected = (7, str(original.resolve() / "sessions"))
    assert first.cleanup_confirmation == (expected,)
    assert "max_idle_days" not in settings.read_text(encoding="utf-8")

    # A different writer changes the target while the confirmation is visible.
    assert (await asyncio.to_thread(persist, {"storage.session_root_dir": str(replacement)})).ok
    h.coordinator.schedule_persist({"ui.theme": "textual-dark"})
    h.coordinator.schedule_cleanup_edit(update, receipts.append, confirmed=first.cleanup_confirmation)
    assert await h.queue.flush()
    second = receipts[-1]
    assert second is not None
    assert second.cleanup_confirmation == ((7, str(replacement.resolve() / "sessions")),)
    content = settings.read_text(encoding="utf-8")
    assert "textual-dark" in content
    assert "max_idle_days" not in content

    h.coordinator.schedule_cleanup_edit(update, receipts.append, confirmed=second.cleanup_confirmation)
    assert await h.queue.flush()
    saved = receipts[-1]
    assert saved is not None and saved.ok
    assert saved.written == update
    assert h.failures == [] and h.rejected == []


@pytest.mark.parametrize("submitted_before_close", [False, True])
async def test_cleanup_edit_that_needs_confirmation_reports_unsaved_on_close(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, submitted_before_close: bool
) -> None:
    from chrys.foundation.config.settings_store import persist
    from chrys.foundation.config.user_settings import user_settings_path

    h = _Harness(monkeypatch)
    monkeypatch.setattr(settings_persistence, "persist", persist)
    monkeypatch.delenv("CHRYS_SESSION_ROOT_DIR", raising=False)
    settings = user_settings_path()
    settings.parent.mkdir(parents=True, exist_ok=True)
    assert persist({"storage.session_root_dir": str(tmp_path / "sessions-root")}).ok
    original = settings.read_bytes()
    receipts: list[PersistResult | None] = []
    # The eager write may return a receipt before schedule_cleanup_edit returns.
    # Hold its transaction until the close epoch has advanced: this case owns
    # the receipt-after-close ordering, independent of disk-thread scheduling.
    async with h.queue._write_lock:
        h.coordinator.schedule_cleanup_edit(
            {"mutations.snapshot.max_idle_days": 7}, receipts.append, allow_confirm=submitted_before_close
        )
        assert receipts == []
        h.coordinator.on_dialog_closed()
        closing = h.coordinator._finalize_task
        assert closing is not None
    await closing

    [rejected] = h.rejected
    assert rejected.cleanup_confirmation_message() is not None
    assert receipts == [None]
    assert not h.view.pushed
    assert settings.read_bytes() == original


async def test_cleanup_receipt_before_close_remains_available_for_confirmation(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from chrys.foundation.config.settings_store import persist
    from chrys.foundation.config.user_settings import user_settings_path

    h = _Harness(monkeypatch)
    monkeypatch.setattr(settings_persistence, "persist", persist)
    monkeypatch.delenv("CHRYS_SESSION_ROOT_DIR", raising=False)
    settings = user_settings_path()
    settings.parent.mkdir(parents=True, exist_ok=True)
    assert persist({"storage.session_root_dir": str(tmp_path / "sessions-root")}).ok
    original = settings.read_bytes()
    receipts: list[PersistResult | None] = []
    h.coordinator.schedule_cleanup_edit({"mutations.snapshot.max_idle_days": 7}, receipts.append)
    assert await h.queue.flush()

    [receipt] = receipts
    assert receipt is not None and receipt.cleanup_confirmation
    await h.close_and_settle()
    assert receipts == [receipt]
    assert h.rejected == [] and h.failures == []
    assert settings.read_bytes() == original


@pytest.mark.parametrize("initial", ["", "process", "jiuwenbox"])
async def test_sandbox_changes_project_the_saved_choice_until_restart(monkeypatch, initial):
    h = _Harness(monkeypatch, Settings(sandbox_backend=initial))
    h.coordinator.on_written(_written(**{"sandbox.backend": "process", "sandbox.enabled": True}))
    assert h.coordinator.restart_pending_keys() == {"sandbox.backend"}
    assert not h.coordinator.reload_dirty()
    h.coordinator.on_reloaded()
    assert h.coordinator.projected_value("sandbox.enabled") is True
    assert h.coordinator.projected_value("sandbox.backend") == "process"
    assert not h.handle.loaded.settings.sandbox_enabled


@pytest.mark.parametrize("reverse", [False, True])
@pytest.mark.parametrize("workdir", [False, True])
async def test_sandbox_panel_follows_reloaded_selection_and_origin_as_a_unit(monkeypatch, reverse, workdir):
    from chrys.app.tui.screens.settings.provenance import provenance_view
    from chrys.foundation.config.process_settings import install_process_settings, route_restart_settings

    user = SettingOrigin(layer=Source.USER, path=Path("user/settings.yaml"))
    project = SettingOrigin(layer=Source.WORKDIR, path=Path("project/.chrys/settings.yaml"))
    old = LoadedSettings(
        settings=Settings(sandbox_files_enabled=True),
        provenance={"sandbox.files.enabled": project if workdir else user},
    )
    new = LoadedSettings(
        settings=Settings(sandbox_backend="process", sandbox_enabled=not workdir),
        provenance={"sandbox.backend": user, "sandbox.enabled": user},
    )
    current, candidate = (new, old) if reverse else (old, new)
    h = _Harness(monkeypatch, current.settings, provenance=current.provenance)
    install_process_settings(current)
    routed, _ = route_restart_settings(candidate, current)
    h.handle.install(routed)
    h.coordinator.on_reloaded()
    h.coordinator.attach_dialog(h.dialog)
    assert h.handle.settings.sandbox_selection() == current.settings.sandbox_selection()
    for key, expected in (
        ("sandbox.backend", candidate.settings.sandbox_backend),
        ("sandbox.enabled", candidate.settings.sandbox_enabled),
        ("sandbox.files.enabled", candidate.settings.sandbox_files_enabled),
    ):
        assert h.coordinator.projected_value(key) == expected
    assert bool(h.coordinator.restart_pending_keys()) is workdir
    assert provenance_view(routed, "sandbox.files.enabled").editable is not (workdir and reverse)


async def test_same_shell_backend_toggle_still_reloads(monkeypatch):
    h = _Harness(monkeypatch, Settings(sandbox_backend="jiuwenbox"))
    h.coordinator.on_written(_written(**{"sandbox.backend": "jiuwenbox", "sandbox.enabled": True}))
    assert not h.coordinator.restart_pending_keys()
    assert h.coordinator.reload_dirty()


async def test_undo_sandbox_reload_preserves_other_pending_edits(monkeypatch):
    h = _Harness(monkeypatch, Settings(sandbox_backend="jiuwenbox"))
    for other_edit in (False, True):
        if other_edit:
            h.coordinator.on_written(_written(**{_RELOAD_KEY: False}))
        for enabled in (True, False):
            h.coordinator.on_written(_written(**{"sandbox.backend": "jiuwenbox", "sandbox.enabled": enabled}))
            assert h.coordinator.reload_dirty() is (enabled or other_edit)
        assert not h.coordinator.restart_pending_keys()


@pytest.mark.parametrize("running,other", [("jiuwenbox", "process"), ("process", "jiuwenbox")])
async def test_reopening_after_undo_keeps_off_over_a_previous_reload(monkeypatch, running, other):
    from chrys.foundation.config.process_settings import install_process_settings, route_restart_settings

    h = _Harness(monkeypatch, Settings(sandbox_backend=running))
    initial = h.handle.loaded
    install_process_settings(initial)
    pending = LoadedSettings(settings=Settings(sandbox_backend=other, sandbox_enabled=True), provenance={})
    routed, _ = route_restart_settings(pending, initial)
    h.handle.install(routed)
    h.coordinator.on_reloaded()
    assert h.coordinator.restart_pending_keys()
    h.coordinator.on_written(
        _written(**{"sandbox.backend": running, "sandbox.enabled": False, "sandbox.files.enabled": False})
    )
    await h.close_and_settle()
    h.coordinator.attach_dialog(h.dialog)
    assert h.coordinator.projected_value("sandbox.backend") == running
    assert h.coordinator.projected_value("sandbox.enabled") is False
    assert not h.coordinator.restart_pending_keys()
    assert not h.coordinator.reload_dirty()
