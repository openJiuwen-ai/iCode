# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for main-screen runtime/config action controller."""

from __future__ import annotations

import asyncio
import os
import threading
from collections.abc import Awaitable
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast
from unittest.mock import AsyncMock

import pytest
import yaml

from chrys.app.tui.screens.agents.config import AgentsConfigScreen
from chrys.app.tui.screens.dialogs.runtime_details import RuntimeDetailsDialog
from chrys.app.tui.screens.main.config_actions import (
    RuntimeConfigCallbacks,
    RuntimeConfigController,
)
from chrys.app.tui.screens.main.model_indicator import compute_model_indicator_state
from chrys.app.tui.screens.main.session_handlers import SessionCallbacks, SessionHandler
from chrys.app.tui.screens.main.state import MainScreenServices, MainScreenState
from chrys.app.tui.screens.main.view_adapter import MainScreenViewAdapter
from chrys.app.tui.screens.models.picker import ModelPickerAction, ModelsScreen
from chrys.app.tui.screens.models.screen import ModelConfigScreen
from chrys.foundation.config.settings import DEFAULT_LOCALE
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import (
    AgentRuntimeDetails,
    ProfileSwitched,
    RuntimeModelDetails,
    SettingsReload,
)
from chrys.foundation.i18n import Localizer
from chrys.service.profiles.agents.registry import AgentProfileRegistry
from chrys.service.profiles.models.registry import ModelProfileRegistry
from chrys.service.profiles.models.resolver import canonical_model_id
from chrys.service.profiles.models.schema import ModelProfile, is_model_profile_selectable
from tests.app.tui.screens._model_config_support import _model_config_result_events
from tests.support.event_capture import capture_event_sequence
from tests.support.tui_helpers import discard_worker
from tests.support.waiting import wait_for


@pytest.fixture(autouse=True)
def _isolate_chrys_config_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep model-pointer reads/writes away from the developer's real config."""
    from tests.support.platform_fakes import platform_with_config_dir

    fake_platform = platform_with_config_dir(tmp_path)
    monkeypatch.setattr("chrys.foundation.platform.get_platform", lambda: fake_platform)
    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "")
    monkeypatch.delenv("CHRYS_MODEL_PROFILE")


class _View:
    def __init__(self) -> None:
        self.chat_profiles: list[str] = []
        self.status_profiles: list[tuple[str, str]] = []
        self.pushed: list[tuple[object, object | None]] = []
        self.notifications: list[tuple[object, object, str, float | None]] = []
        self.focus_requests = 0
        self.worker_tasks: list[asyncio.Task[Any]] = []
        self.worker_groups: list[str] = []

    def set_chat_profile(self, profile: str) -> None:
        self.chat_profiles.append(profile)

    def set_status_profile(self, profile: str, *, description: str = "") -> None:
        self.status_profiles.append((profile, description))

    def push_screen(self, screen: object, callback: object | None = None) -> None:
        self.pushed.append((screen, callback))

    def focus_input(self) -> None:
        self.focus_requests += 1

    def run_worker(self, awaitable: Awaitable[Any], *, group: str) -> None:
        self.worker_groups.append(group)
        self.worker_tasks.append(asyncio.create_task(awaitable))

    async def drain_workers(self) -> None:
        tasks, self.worker_tasks = self.worker_tasks, []
        await asyncio.gather(*tasks)

    def notify(
        self,
        message: object,
        *,
        title: object,
        severity: str = "information",
        timeout: float | None = 3,
    ) -> None:
        self.notifications.append((message, title, severity, timeout))


class _ProfileDescriptions:
    def get_profile_description(self, profile_name: str) -> str:
        return f"description for {profile_name}"


def _notification_service() -> object:
    return object()


def _settings_coordinator() -> object:
    return object()


def _callbacks() -> RuntimeConfigCallbacks:
    return RuntimeConfigCallbacks(
        approvals=AsyncMock(),
        start_worker=discard_worker,
        set_profile_display=lambda _profile: None,
        update_subtitle=lambda: None,
        debug=lambda _key, _message="": None,
        notification_service=_notification_service,
        settings_coordinator=_settings_coordinator,
        user_picked=lambda: None,
    )


def test_agent_config_saved_uses_profile_description_port() -> None:
    view = _View()
    state = MainScreenState()
    state.runtime.profile = "Code"
    subtitle_updates: list[bool] = []
    profile_updates: list[str] = []
    controller = RuntimeConfigController(
        state=state,
        services=MainScreenServices(bus=EventBus()),
        view=cast(Any, view),
        callbacks=replace(
            _callbacks(),
            set_profile_display=profile_updates.append,
            update_subtitle=lambda: subtitle_updates.append(True),
        ),
        profile_descriptions=_ProfileDescriptions(),
    )

    state.runtime.profile_name = "CodeProfile"
    controller.on_agent_config_saved("Code Renamed", None)

    assert state.runtime.profile == "Code Renamed"
    assert state.runtime.pending_agent_edit is None
    assert profile_updates == ["Code Renamed"]
    assert subtitle_updates == [True]
    assert view.chat_profiles == ["Code Renamed"]
    assert view.status_profiles == [("Code Renamed", "description for CodeProfile")]


@pytest.mark.parametrize(
    "change", ["retire-fallback", "remove-override", "replace-spare", "swap", "ordinary-retire", "ordinary-rename"]
)
async def test_agent_config_switch_uses_a_current_main_agent(change: str) -> None:
    from chrys.foundation.events.types import AgentProfileSwitch
    from chrys.service.profiles.agents.edits import AgentProfileEdits
    from chrys.service.profiles.agents.schema import AgentProfile

    registry = AgentProfileRegistry()
    registry.save(AgentProfile(name="Spare", id="0123456789ab"))
    registry.load_all()
    bus = EventBus()
    state = MainScreenState()
    state.runtime.profile = "Spare" if change in {"remove-override", "swap"} else "Code"
    controller = RuntimeConfigController(
        state=state,
        services=MainScreenServices(bus=bus, agent_registry=registry),
        view=cast(Any, _View()),
        callbacks=_callbacks(),
    )
    switches = []

    async def capture(event: AgentProfileSwitch) -> None:
        target = registry.get(event.profile_name)
        switches.append((event.profile_name, event.source, target.sub_agent_only))

    await bus.subscribe(AgentProfileSwitch, capture)
    if change == "retire-fallback":
        fallback = AgentProfileEdits(registry).save([("Code", replace(registry.get("Code"), sub_agent_only=True))])
        assert fallback.name == "QA"
        controller.on_agent_config_saved(None, fallback)
        other = AgentProfileRegistry()
        other.load_all()
        AgentProfileEdits(other).save([("QA", replace(other.get("QA"), sub_agent_only=True))])
    elif change == "replace-spare":
        editor = AgentProfileEdits(registry)
        registry.save(replace(registry.get("QA"), sub_agent_only=True))
        registry.save(AgentProfile(name="Spare", id="fedcba987654"))
        fallback = editor.save([("Code", replace(registry.get("Code"), sub_agent_only=True))])
        assert fallback.id == "fedcba987654"
        controller.on_agent_config_saved(None, fallback)
    elif change == "swap":
        for name in ("Code", "QA"):
            registry.save(replace(registry.get(name), sub_agent_only=True))
        registry.save(AgentProfile(name="Alpha", id="aaaaaaaaaaaa"))
        registry.save(AgentProfile(name="Beta", id="bbbbbbbbbbbb"))
        registry.load_all()
        editor = AgentProfileEdits(registry)
        other = AgentProfileRegistry()
        other.load_all()
        AgentProfileEdits(other).save(
            [
                ("Alpha", replace(other.get("Alpha"), name="Beta")),
                ("Beta", replace(other.get("Beta"), name="Alpha")),
            ]
        )
        fallback = editor.delete("Spare")
        assert (fallback.name, fallback.id) == ("Alpha", "bbbbbbbbbbbb")
        controller.on_agent_config_saved(None, fallback)
    elif change.startswith("ordinary"):
        other = AgentProfileRegistry()
        other.load_all()
        if change == "ordinary-retire":
            AgentProfileEdits(other).save([("Code", replace(other.get("Code"), sub_agent_only=True))])
        else:
            AgentProfileEdits(other).save([("Spare", replace(other.get("Spare"), name="Changed"))])
        await controller.on_agent_config_result("updated")
        if change == "ordinary-retire":
            assert switches == [("QA", "fallback", False)]
        else:
            assert not switches
            assert registry.get("Spare") is None
            assert registry.get_by_id("0123456789ab").name == "Changed"
        return
    else:
        override = registry.save(replace(registry.get("Code"), sub_agent_only=True))
        registry.load_user_profiles()
        editor = AgentProfileEdits(registry)
        override.unlink()
        fallback = editor.delete("Spare")
        assert fallback.name == "Code"
        controller.on_agent_config_saved(None, fallback)

    await controller.on_agent_config_result("switched")
    expected = {"remove-override": "Code", "swap": "Alpha"}.get(change, "Spare")
    assert switches == [(expected, "fallback", False)]


def _models() -> ModelProfileRegistry:
    registry = ModelProfileRegistry()
    for key in ("local", "picked-id"):
        registry.register(ModelProfile(id=key, name=key, model_id=key))
    return registry


def _picker_services(bus: EventBus, registry: ModelProfileRegistry, **kwargs: Any) -> MainScreenServices:
    engine = SimpleNamespace(
        event_bus=bus,
        session_generation=1,
        session_id="current",
        model_registry=registry,
        execution_busy=lambda: False,
        permits=SimpleNamespace(rebuild_busy=False),
        current=SimpleNamespace(loaded=None),
    )
    return MainScreenServices(bus=bus, model_registry=registry, engine_provider=lambda: engine, **kwargs)


def _agent_editor() -> tuple[RuntimeConfigController, AgentProfileRegistry, EventBus, _View]:
    from tests.app.tui.screens._agent_config_support import make_profile

    registry = AgentProfileRegistry()
    registry.save(make_profile("Alpha", id="0123456789ab", display_name="Original", description="Original agent"))
    registry.load_all()
    state, bus, view = MainScreenState(), EventBus(), _View()
    state.runtime.profile_name = "Alpha"
    state.runtime.profile = "Original"
    controller = RuntimeConfigController(
        state=state,
        services=_picker_services(bus, _models(), agent_registry=registry),
        view=cast(Any, view),
        callbacks=_callbacks(),
    )
    return controller, registry, bus, view


@pytest.mark.parametrize("change", ["none", "session", "edit"])
async def test_agent_editor_close_yields_while_locked_and_applies_only_the_current_edit(change: str) -> None:
    from chrys.foundation.events.types import AgentProfileSwitch
    from chrys.foundation.util.lock import FileLock

    controller, registry, bus, view = _agent_editor()
    runtime = controller._state.runtime
    lock = FileLock(registry.directory / ".profiles.lock")

    async def resume() -> None:
        try:
            assert controller._state.transition_busy
            await controller.switch_agent_profile("QA")
            if change == "session":
                runtime.main_usage_source_id = "new-session"
            elif change == "edit":
                controller.on_agent_config_saved(None, registry.get("QA"))
        finally:
            lock.release()

    async with capture_event_sequence(bus, SettingsReload, AgentProfileSwitch) as requests:
        lock.acquire()
        await asyncio.gather(controller.on_agent_config_result("updated"), resume())
    assert not view.notifications or view.notifications[0][2] != "error"
    assert not controller._state.transition_busy
    assert [type(event) for event in requests] == ([SettingsReload] if change == "none" else [])
    if change == "edit":
        assert runtime.pending_agent_switch == registry.get("QA")


@pytest.mark.parametrize("rename", [True, False])
async def test_committed_edit_retries_on_close_after_a_lock_timeout(
    monkeypatch: pytest.MonkeyPatch, rename: bool
) -> None:
    from chrys.foundation.events.types import AgentProfileSwitch
    from chrys.service.profiles.agents import serializer
    from chrys.service.profiles.agents.edits import AgentProfileEdits

    controller, registry, bus, view = _agent_editor()
    edited = replace(registry.get("Alpha"), instructions="New instructions")
    if rename:
        edited = replace(edited, name="Beta", display_name="Beta")
    AgentProfileEdits(registry).save([("Alpha", edited)])
    if rename:
        controller.on_agent_config_saved(edited.display_name, edited)
        assert controller._state.runtime.profile == "Original"
    requests = []

    async def apply(event: AgentProfileSwitch | SettingsReload) -> None:
        requests.append(event.profile_name if isinstance(event, AgentProfileSwitch) else "reload")
        event.applied = True

    def busy(_directory):
        raise TimeoutError("profiles locked")

    await bus.subscribe(AgentProfileSwitch, apply)
    await bus.subscribe(SettingsReload, apply)
    with monkeypatch.context() as patch:
        patch.setattr(serializer, "async_profile_directory_lock", busy)
        await controller.on_agent_config_result("updated")
    assert not requests and view.notifications[0][2] == "error"
    # Closing retries the committed edit exactly once, even if F2 is opened again.
    await controller.on_agent_config_result("")
    await controller.on_agent_config_result("")
    assert requests == ["Beta" if rename else "reload"]


async def test_model_pick_after_lock_timeout_does_not_replace_the_directory_rescan(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from chrys.foundation.events.types import AgentProfileSwitch
    from chrys.service.profiles.agents import serializer
    from chrys.service.profiles.agents.edits import AgentProfileEdits

    controller, registry, bus, view = _agent_editor()
    running = registry.get("Alpha")
    renamed = replace(running, name="Beta")
    AgentProfileEdits(registry).save([("Alpha", renamed)])
    controller.on_agent_config_saved(None, renamed)
    other = AgentProfileRegistry()
    other.load_all()
    AgentProfileEdits(other).save([("Beta", replace(renamed, sub_agent_only=True))])

    def busy(_directory):
        raise TimeoutError("profiles locked")

    with monkeypatch.context() as patch:
        patch.setattr(serializer, "async_profile_directory_lock", busy)
        await controller.on_agent_config_result("updated")
    assert view.notifications[0][2] == "error"

    async def refresh(event: SettingsReload) -> None:
        active = registry.match_main(running)
        event.refreshed_agent = (active.name, active.id)
        event.applied = True

    monkeypatch.setattr("chrys.service.profiles.models.env_bridge.activate_model_profile", lambda _: None)
    await bus.subscribe(SettingsReload, refresh)
    async with capture_event_sequence(bus, SettingsReload) as reloads:
        await controller.on_model_picked("local")
    assert [e.refreshed_agent for e in reloads] == [("Beta", running.id)]
    async with capture_event_sequence(bus, AgentProfileSwitch) as switches:
        await controller.on_agent_config_result("")
    assert [(e.source, e.profile_name) for e in switches] == [("fallback", "Code")]


async def test_rejected_reload_retries_until_confirmed_and_notifies_once() -> None:
    controller, _, bus, view = _agent_editor()
    requests = []

    async def respond(event: SettingsReload) -> None:
        requests.append(event)
        event.applied = len(requests) > 1

    await bus.subscribe(SettingsReload, respond)
    await controller.on_agent_config_result("updated")
    assert not view.notifications
    # Inspecting the settings during a running turn must not retry a rebuild.
    controller._state.run.agent_running = True
    controller.open_agent_config()
    assert view.pushed[-1][1] is None
    controller._state.run.agent_running = False
    await controller.on_agent_config_result("")
    await controller.on_agent_config_result("")
    assert len(requests) == 2
    assert len(view.notifications) == 1


@pytest.mark.parametrize("applied", [True, False])
async def test_manual_pick_after_rejected_rename_only_retries_if_the_pick_failed(applied: bool) -> None:
    from chrys.foundation.events.types import AgentProfileSwitch
    from chrys.service.profiles.agents.edits import AgentProfileEdits

    controller, registry, bus, _ = _agent_editor()
    renamed = replace(registry.get("Alpha"), name="Beta")
    AgentProfileEdits(registry).save([("Alpha", renamed)])
    controller.on_agent_config_saved(None, renamed)
    sessions = _confirmation_session_handler(controller._state, controller._services)
    await bus.subscribe(ProfileSwitched, sessions.on_profile_switched)

    async def respond(event: AgentProfileSwitch) -> None:
        if event.source == "user" and applied:
            await bus.publish(
                ProfileSwitched(from_profile="Alpha", to_profile=event.profile_name), raise_handler_errors=True
            )
            event.applied = True

    await bus.subscribe(AgentProfileSwitch, respond)
    async with capture_event_sequence(bus, AgentProfileSwitch, SettingsReload) as requests:
        await controller.on_agent_config_result("updated")
        await controller.switch_agent_profile("Beta")
        await controller.on_agent_config_result("")
    expected = [("fallback", "Beta"), ("user", "Beta")]
    if not applied:
        expected.append(("fallback", "Beta"))
    assert [(e.source, e.profile_name) if isinstance(e, AgentProfileSwitch) else "reload" for e in requests] == expected


async def test_settings_reload_can_finish_an_ordinary_edit_after_the_first_rebuild_failed() -> None:
    controller, _, bus, _ = _agent_editor()
    calls = []

    async def respond(command: SettingsReload) -> None:
        calls.append(command)
        if len(calls) == 2:
            command.applied = True
            command.refreshed_agent = ("Alpha", "0123456789ab")

    await bus.subscribe(SettingsReload, respond)
    await controller.on_agent_config_result("updated")
    receipt = await controller.reload_settings(SettingsReload())
    assert receipt.applied and receipt.refreshed_agent == ("Alpha", "0123456789ab")
    await controller.on_agent_config_result("")
    assert len(calls) == 2


async def test_manual_pick_cannot_clear_an_edit_saved_while_waiting_for_confirmation() -> None:
    from chrys.foundation.events.types import AgentProfileSwitch

    controller, registry, bus, _ = _agent_editor()
    controller.on_agent_config_saved(None, registry.get("QA"))
    sessions = _confirmation_session_handler(controller._state, controller._services)
    await bus.subscribe(ProfileSwitched, sessions.on_profile_switched)

    async def respond(event: AgentProfileSwitch) -> None:
        controller.on_agent_config_saved(None, registry.get("Code"))
        await bus.publish(ProfileSwitched(from_profile="Alpha", to_profile="QA"), raise_handler_errors=True)
        event.applied = True

    await bus.subscribe(AgentProfileSwitch, respond)
    await controller.switch_agent_profile("QA")
    assert controller._state.runtime.pending_agent_switch is registry.get("Code")


@pytest.mark.parametrize("refreshed", [None, ("Beta", "other"), ("Beta", "0123456789ab")])
async def test_model_pick_only_confirms_the_agent_it_refreshed(
    monkeypatch: pytest.MonkeyPatch, refreshed: tuple[str, str] | None
) -> None:
    from chrys.service.profiles.agents.edits import AgentProfileEdits

    controller, registry, bus, _ = _agent_editor()
    target = replace(registry.get("Alpha"), name="Beta")
    AgentProfileEdits(registry).save([("Alpha", target)])
    controller.on_agent_config_saved(None, target)
    # The directory scan succeeded, but no engine confirmed the switch.
    await controller.on_agent_config_result("updated")
    target = registry.get("Beta")
    monkeypatch.setattr("chrys.service.profiles.models.env_bridge.activate_model_profile", lambda _: None)

    async def respond(event: SettingsReload) -> None:
        event.applied = True
        event.refreshed_agent = refreshed

    await bus.subscribe(SettingsReload, respond)
    await controller.on_model_picked("local")
    expected = None if refreshed == (target.name, target.id) else target
    assert controller._state.runtime.pending_agent_switch is expected


@pytest.mark.parametrize("local_rename", [True, False])
async def test_reopen_after_rejected_switch_follows_profile_id(local_rename: bool) -> None:
    from textual.widgets import Button, Input, OptionList

    from chrys.foundation.events.types import AgentProfileSwitch
    from chrys.service.profiles.agents.edits import AgentProfileEdits
    from tests.app.tui.screens._agent_config_support import _wait_for_hydrated, _wait_for_selectors
    from tests.support.tui_helpers import PlaceholderHostApp

    controller, registry, bus, view = _agent_editor()
    saved = replace(registry.get("Alpha"), name="Beta" if local_rename else "Alpha", instructions="Edited")
    AgentProfileEdits(registry).save([("Alpha", saved)])
    if local_rename:
        controller.on_agent_config_saved(None, saved)
    other = AgentProfileRegistry()
    other.load_all()
    replacement = replace(saved, id="0123456789ac", display_name="Replacement")
    AgentProfileEdits(other).save([(saved.name, replace(saved, name="Gamma")), (None, replacement)])
    switches = []

    async def respond(event: AgentProfileSwitch) -> None:
        switches.append((event.profile_name, registry.get(event.profile_name).id))
        event.applied = len(switches) > 1

    await bus.subscribe(AgentProfileSwitch, respond)
    await controller.on_agent_config_result("updated")
    assert switches == [("Gamma", saved.id)]
    if not local_rename:
        # The picker must still offer the new owner of the running agent's old name.
        controller.on_profile_tag_clicked()
        picker, _ = view.pushed[-1]
        assert picker._current_profile != replacement.name
    controller.open_agent_config()
    screen, _ = view.pushed[-1]
    assert isinstance(screen, AgentsConfigScreen)
    app = PlaceholderHostApp()
    async with app.run_test(size=(120, 40)) as pilot:
        await app.push_screen(screen)
        await _wait_for_selectors(screen, pilot, "#bc-name")
        await _wait_for_hydrated(screen, pilot)
        selected = screen._drafts[screen._selected_draft_key]
        assert selected.profile.id == saved.id
        option = screen.query_one("#ac-list", OptionList).get_option(selected.key)
        assert str(option.prompt).splitlines()[0] == "◦ Original"
        screen.query_one("#bc-name", Input).value = "Delta"
        save = screen.query_one("#ac-save", Button)
        await wait_for(lambda: not save.disabled, pilot=pilot, description="rename ready")
        save.press()
        await wait_for(lambda: registry.get("Delta") is not None, pilot=pilot, description="rename saved")
    await controller.on_agent_config_result("updated")
    assert switches == [("Gamma", saved.id), ("Delta", saved.id)]
    assert registry.get(saved.name).id == replacement.id


@pytest.mark.parametrize("applied", [True, False])
async def test_fallback_success_notification_requires_engine_confirmation(applied: bool) -> None:
    from chrys.foundation.events.types import AgentProfileSwitch

    registry = AgentProfileRegistry()
    registry.load_all()
    state, bus, view = MainScreenState(), EventBus(), _View()
    state.runtime.profile_name = "Code"
    controller = RuntimeConfigController(
        state=state,
        services=MainScreenServices(bus=bus, agent_registry=registry),
        view=cast(Any, view),
        callbacks=_callbacks(),
    )
    registry.save(replace(registry.get("Code"), sub_agent_only=True))
    switches = []

    async def respond(event: AgentProfileSwitch) -> None:
        switches.append(event.profile_name)
        event.applied = applied

    await bus.subscribe(AgentProfileSwitch, respond)
    await controller.on_agent_config_result("updated")
    assert switches == ["QA"]
    assert len(view.notifications) == int(applied)


@pytest.mark.asyncio
async def test_select_model_tag_opens_picker_and_routes_results(monkeypatch: pytest.MonkeyPatch) -> None:
    registry = ModelProfileRegistry()
    registry.register(ModelProfile(id="current-id", name="Current", model_id="current-wire"))
    registry.register(ModelProfile(id="picked-id", name="Picked", model_id="picked-wire"))
    state = MainScreenState()
    state.runtime.details_confirmed = True
    state.runtime.details.model = RuntimeModelDetails(profile_id="current-id")
    view = _View()
    controller = RuntimeConfigController(
        state=state,
        services=MainScreenServices(bus=EventBus(), model_registry=registry),
        view=cast(Any, view),
        callbacks=_callbacks(),
    )
    picked: list[str] = []
    managed: list[None] = []

    async def record_pick(profile_id: str) -> None:
        picked.append(profile_id)

    monkeypatch.setattr(controller, "on_model_picked", record_pick)
    monkeypatch.setattr(controller, "open_model_config", lambda: managed.append(None))

    controller.on_model_tag_clicked("select")

    assert len(view.pushed) == 1
    picker, callback = view.pushed[0]
    assert isinstance(picker, ModelsScreen)
    assert picker._current_profile_id == "current-id"
    assert callable(callback)

    await cast(Any, callback)("picked-id")
    await cast(Any, callback)(ModelPickerAction.MANAGE)
    await cast(Any, callback)(None)

    assert picked == ["picked-id"]
    assert managed == [None]
    # Pick and dismissal hand focus back; MANAGE defers to the config screen.
    assert view.focus_requests == 2


@pytest.mark.asyncio
async def test_model_pick_activates_then_publishes_one_settings_reload(monkeypatch: pytest.MonkeyPatch) -> None:
    bus = EventBus()
    published: list[SettingsReload] = []

    async def capture(event: SettingsReload) -> None:
        published.append(event)

    await bus.subscribe(SettingsReload, capture)
    activated: list[tuple[str, int]] = []

    def record_activation(profile_id: str) -> None:
        activated.append((profile_id, threading.get_ident()))

    monkeypatch.setattr("chrys.service.profiles.models.env_bridge.activate_model_profile", record_activation)
    controller = RuntimeConfigController(
        state=MainScreenState(),
        services=_picker_services(bus, _models()),
        view=cast(Any, _View()),
        callbacks=_callbacks(),
    )

    await controller.on_model_picked("picked-id")

    assert activated == [("picked-id", activated[0][1])]
    assert activated[0][1] != threading.get_ident()
    assert len(published) == 1
    assert published[0].model_chosen and not published[0].bound_profiles


@pytest.mark.asyncio
async def test_model_pick_write_failure_notifies_error_without_reload(monkeypatch: pytest.MonkeyPatch) -> None:
    bus = EventBus()
    published: list[SettingsReload] = []

    async def capture(event: SettingsReload) -> None:
        published.append(event)

    await bus.subscribe(SettingsReload, capture)

    def fail_activation(_profile_id: str) -> None:
        raise OSError("disk full")

    monkeypatch.setattr("chrys.service.profiles.models.env_bridge.activate_model_profile", fail_activation)
    view = _View()
    controller = RuntimeConfigController(
        state=MainScreenState(),
        services=_picker_services(bus, _models()),
        view=cast(Any, view),
        callbacks=_callbacks(),
    )

    await controller.on_model_picked("picked-id")

    assert published == []
    assert len(view.notifications) == 1
    assert view.notifications[0][0] == "disk full"
    assert view.notifications[0][2] == "error"


@pytest.mark.asyncio
async def test_failed_settings_reload_keeps_confirmed_runtime_and_cache_without_success_toast(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake_platform = SimpleNamespace(config_dir=tmp_path)
    monkeypatch.setattr("chrys.foundation.platform.get_platform", lambda: fake_platform)
    monkeypatch.delenv("CHRYS_MODEL_PROFILE", raising=False)
    (tmp_path / ".env").write_text("CHRYS_MODEL_PROFILE=old-id\n", encoding="utf-8")
    bus = EventBus()

    async def fail_reload(_event: SettingsReload) -> None:
        raise RuntimeError("backend rebuild failed")

    await bus.subscribe(SettingsReload, fail_reload)
    registry = ModelProfileRegistry()
    registry.register(ModelProfile(id="old-id", name="Old Model", model_id="old-wire"))
    registry.register(ModelProfile(id="new-id", name="New Model", model_id="new-wire"))
    state = MainScreenState()
    state.runtime.details_confirmed = True
    state.runtime.details.model = RuntimeModelDetails(profile_id="old-id", name="Old Model", selection_source="active")
    services = _picker_services(bus, registry, active_model_profile_id="old-id")
    view = _View()
    controller = RuntimeConfigController(
        state=state,
        services=services,
        view=cast(Any, view),
        callbacks=_callbacks(),
    )

    await controller.on_model_picked("new-id")

    # Saving the default writes settings.yaml and preserves any legacy .env file.
    doc = yaml.safe_load((tmp_path / "settings.yaml").read_text(encoding="utf-8"))
    assert doc["model"]["profile"]["active"] == "new-id"
    assert (tmp_path / ".env").read_text(encoding="utf-8") == "CHRYS_MODEL_PROFILE=old-id\n"
    assert state.runtime.details.model.profile_id == "old-id"
    assert services.active_model_profile_id == "old-id"
    assert view.notifications == []
    # No confirmation event arrived, so the screen's indicator read path
    # (confirmed details + registry selectability) must still render the
    # old model's label.
    assert state.runtime.details_confirmed is True
    indicator = compute_model_indicator_state(
        state.runtime.details.model if state.runtime.details_confirmed else None,
        any(is_model_profile_selectable(profile) for profile in registry.list_profiles()),
        state.runtime.profile,
        Localizer(DEFAULT_LOCALE),
    )
    assert indicator.label == "Old Model"
    assert indicator.profile_id == "old-id"
    assert indicator.mode == "select"
    os.environ.pop("CHRYS_MODEL_PROFILE", None)


@pytest.mark.asyncio
async def test_model_config_result_requests_reload_without_preconfirm_cache_or_success_toast() -> None:
    bus = EventBus()
    published: list[SettingsReload] = []

    async def capture(event: SettingsReload) -> None:
        published.append(event)

    await bus.subscribe(SettingsReload, capture)
    services = MainScreenServices(bus=bus, active_model_profile_id="confirmed-id")
    view = _View()
    controller = RuntimeConfigController(
        state=MainScreenState(),
        services=services,
        view=cast(Any, view),
        callbacks=_callbacks(),
    )

    await controller.on_model_config_result("deleted")

    assert len(published) == 1
    assert services.active_model_profile_id == "confirmed-id"
    assert view.notifications == []


@pytest.mark.asyncio
async def test_model_config_result_updated_still_notifies_profile_updated() -> None:
    bus = EventBus()
    published: list[SettingsReload] = []

    async def capture(event: SettingsReload) -> None:
        published.append(event)

    await bus.subscribe(SettingsReload, capture)
    view = _View()
    controller = RuntimeConfigController(
        state=MainScreenState(),
        services=MainScreenServices(bus=bus),
        view=cast(Any, view),
        callbacks=_callbacks(),
    )

    await controller.on_model_config_result("updated")

    assert len(published) == 1
    assert len(view.notifications) == 1
    message, _title, severity, _timeout = view.notifications[0]
    assert message.definition.key == "tui.config.model.updated"
    assert severity == "information"


@pytest.mark.asyncio
async def test_config_screens_receive_file_default_and_runtime_effective_pointers(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        "chrys.foundation.platform.get_platform",
        lambda: SimpleNamespace(config_dir=tmp_path),
    )
    (tmp_path / "settings.yaml").write_text(
        yaml.safe_dump({"model": {"profile": {"active": "model-a"}}}),
        encoding="utf-8",
    )
    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "model-b")
    model_registry = ModelProfileRegistry()
    model_registry.register(ModelProfile(id="model-a", name="Model A", model_id="global-wire"))
    model_registry.register(ModelProfile(id="model-b", name="Model B", model_id="runtime-wire"))
    services = MainScreenServices(
        bus=EventBus(),
        agent_registry=AgentProfileRegistry(),
        model_registry=model_registry,
        active_model_profile_id="model-b",
    )
    view = _View()
    controller = RuntimeConfigController(
        state=MainScreenState(),
        services=services,
        view=cast(Any, view),
        callbacks=_callbacks(),
    )

    controller.open_model_config()
    await view.drain_workers()
    controller.open_agent_config()

    model_screen, _model_callback = view.pushed[0]
    agent_screen, _agent_callback = view.pushed[1]
    assert isinstance(model_screen, ModelConfigScreen)
    assert model_screen._global_default_profile_id == "model-a"
    assert isinstance(agent_screen, AgentsConfigScreen)
    assert agent_screen._active_model_profile_id == "model-b"


@pytest.mark.asyncio
async def test_open_model_config_keeps_the_event_loop_responsive_while_the_pointer_read_waits(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    registry = ModelProfileRegistry()
    registry.register(ModelProfile(id="model-a", name="Model A", model_id="wire-a"))
    view = _View()
    controller = RuntimeConfigController(
        state=MainScreenState(),
        services=MainScreenServices(bus=EventBus(), model_registry=registry),
        view=cast(Any, view),
        callbacks=_callbacks(),
    )
    read_started = threading.Event()
    release_read = threading.Event()
    read_threads: list[int] = []

    def blocked_read() -> str:
        read_threads.append(threading.get_ident())
        read_started.set()
        assert release_read.wait(10)
        return "model-a"

    monkeypatch.setattr(
        "chrys.service.profiles.models.env_bridge.get_global_default_profile_id",
        blocked_read,
    )

    controller.open_model_config()
    try:
        assert await asyncio.to_thread(read_started.wait, 2)
        loop_advanced = asyncio.Event()
        asyncio.get_running_loop().call_soon(loop_advanced.set)
        await wait_for(loop_advanced.is_set, description="loop advanced")
        assert view.pushed == []
    finally:
        release_read.set()
        await view.drain_workers()

    assert read_threads and threading.get_ident() not in read_threads
    assert len(view.pushed) == 1


def test_canonical_model_profile_id_does_not_fall_back_to_process_env(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from chrys.service.profiles.models.env_bridge import get_global_default_profile_id

    monkeypatch.setattr(
        "chrys.foundation.platform.get_platform",
        lambda: SimpleNamespace(config_dir=tmp_path),
    )
    (tmp_path / ".env").write_text("CHRYS_THEME=dark\n", encoding="utf-8")
    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "model-b")
    registry = ModelProfileRegistry()
    registry.register(ModelProfile(id="model-b", name="Model B", model_id="runtime-wire"))

    file_selector = get_global_default_profile_id()

    assert file_selector == ""
    assert canonical_model_id(registry, file_selector) == ""


def test_tui_canonical_active_model_profile_id_resolves_explicit_profile_name() -> None:
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from chrys.service.profiles.models.schema import ModelProfile

    registry = ModelProfileRegistry()
    registry.register(ModelProfile(id="model-id", name="Friendly Model"))

    assert canonical_model_id(registry, "friendly model") == "model-id"


def test_tui_canonical_active_model_profile_id_prefers_explicit_active_profile(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from chrys.service.profiles.models.schema import ModelProfile

    registry = ModelProfileRegistry()
    registry.register(ModelProfile(id="env-model", name="Env Model"))
    registry.register(ModelProfile(id="active-model", name="Active Model"))
    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "env-model")

    assert canonical_model_id(registry, "active-model") == "active-model"


def test_select_model_tag_ignores_unconfirmed_runtime_profile() -> None:
    registry = ModelProfileRegistry()
    registry.register(ModelProfile(id="stale-id", name="Stale", model_id="stale-wire"))
    state = MainScreenState()
    state.runtime.details.model = RuntimeModelDetails(profile_id="stale-id")
    view = _View()
    controller = RuntimeConfigController(
        state=state,
        services=MainScreenServices(bus=EventBus(), model_registry=registry),
        view=cast(Any, view),
        callbacks=_callbacks(),
    )

    controller.on_model_tag_clicked("select")

    picker, _callback = view.pushed[0]
    assert isinstance(picker, ModelsScreen)
    assert picker._current_profile_id == ""


class _BusyEngine:
    def execution_busy(self) -> bool:
        return True


@pytest.mark.parametrize(
    ("source", "expected"),
    [
        (
            "agent",
            (
                "Code [Agent] is bound to the model Bound [模型], so the model cannot be switched here. "
                "To change it, press F2 and edit the agent's model on its Basic tab."
            ),
        ),
        ("override", "This session is pinned to this model."),
        ("inherited", "Model selection is locked."),
    ],
)
def test_locked_model_tag_explains_its_lock_even_while_a_run_is_busy(source: str, expected: str) -> None:
    state = MainScreenState()
    state.runtime.profile = "Code [Agent]"
    state.runtime.details_confirmed = True
    state.runtime.details.model = RuntimeModelDetails(
        profile_id="bound", name="Bound [模型]", selection_source=cast(Any, source)
    )
    view = _View()
    controller = RuntimeConfigController(
        state=state,
        services=MainScreenServices(bus=EventBus(), engine_provider=cast(Any, _BusyEngine)),
        view=cast(Any, view),
        callbacks=_callbacks(),
    )

    controller.on_model_tag_clicked("locked")

    assert view.pushed == []
    assert len(view.notifications) == 1
    message, title, severity, timeout = view.notifications[0]
    assert Localizer("en").render(cast(Any, message)) == expected
    assert title.definition.key == "tui.config.title.model_locked"
    assert severity == "warning"
    assert timeout == 6


def test_agent_model_lock_notice_is_translated() -> None:
    state = MainScreenState()
    state.runtime.profile = "Code"
    state.runtime.details_confirmed = True
    state.runtime.details.model = RuntimeModelDetails(profile_id="bound", name="Bound", selection_source="agent")
    view = _View()
    controller = RuntimeConfigController(
        state=state,
        services=MainScreenServices(bus=EventBus()),
        view=cast(Any, view),
        callbacks=_callbacks(),
    )

    controller.on_model_tag_clicked("locked")

    message = view.notifications[0][0]
    expected = (
        "智能体“Code”绑定了模型“Bound”，无法在此切换模型。"  # noqa: RUF001
        "如需更改，请按 F2，在该智能体的“基本”标签页中修改模型配置。"  # noqa: RUF001
    )
    assert Localizer("zh-Hans").render(cast(Any, message)) == expected


@pytest.mark.parametrize(
    ("selector", "expected"),
    [
        ("profile", "Cannot switch agents while the agent is busy"),
        ("model", "Cannot switch models while the agent is busy"),
    ],
)
def test_busy_selector_click_names_the_selector_it_blocked(selector: str, expected: str) -> None:
    view = _View()
    controller = RuntimeConfigController(
        state=MainScreenState(),
        services=MainScreenServices(bus=EventBus()),
        view=cast(Any, view),
        callbacks=_callbacks(),
    )

    controller.on_selector_busy(cast(Any, selector))

    assert view.pushed == []
    assert len(view.notifications) == 1
    message, title, severity, _timeout = view.notifications[0]
    assert Localizer("en").render(cast(Any, message)) == expected
    assert Localizer("en").render(cast(Any, title)) == "Busy"
    assert severity == "warning"


def test_view_adapter_open_runtime_details_pushes_runtime_details_dialog() -> None:
    pushed: list[object] = []

    def push_screen(dialog: object) -> None:
        pushed.append(dialog)

    def load_shortcuts() -> list[object]:
        return []

    def shortcut_model_text(spec: str) -> str:
        return spec

    screen = SimpleNamespace(
        app=SimpleNamespace(push_screen=push_screen),
        prompt_shortcut_sources_loader=lambda: load_shortcuts,
        shortcut_model_text=shortcut_model_text,
    )
    details = AgentRuntimeDetails()

    MainScreenViewAdapter(cast(Any, screen), state=MainScreenState()).open_runtime_details(details)

    assert len(pushed) == 1
    assert isinstance(pushed[0], RuntimeDetailsDialog)
    assert pushed[0]._details is details
    assert pushed[0]._load_shortcuts is load_shortcuts
    assert pushed[0]._shortcut_model_text is shortcut_model_text


class _CoordinatorStub:
    def __init__(self) -> None:
        self.attached: list[object] = []

    def attach_dialog(self, dialog: object) -> None:
        self.attached.append(dialog)


def test_open_settings_pushes_the_dialog_on_the_requested_tab_and_attaches_it() -> None:
    from chrys.app.tui.screens.settings import NOTIFICATIONS_TAB_ID, SettingsDialog

    coordinator = _CoordinatorStub()
    view = _View()
    controller = RuntimeConfigController(
        state=MainScreenState(),
        services=MainScreenServices(bus=EventBus()),
        view=cast(Any, view),
        callbacks=replace(_callbacks(), settings_coordinator=lambda: cast(Any, coordinator)),
    )

    controller.open_settings(NOTIFICATIONS_TAB_ID)

    assert len(view.pushed) == 1
    dialog = view.pushed[0][0]
    assert isinstance(dialog, SettingsDialog)
    assert dialog._initial_tab == NOTIFICATIONS_TAB_ID
    assert coordinator.attached == [dialog]


@pytest.mark.parametrize("requested", ["manual", "auto", "bypass"])
async def test_set_approval_mode_requests_one_ordered_write_and_reports_env_override(requested: str) -> None:
    from chrys.sdk import ApprovalDefaultWrite, ApprovalModeResult

    view = _View()
    callbacks = _callbacks()
    callbacks.approvals.set_mode.return_value = ApprovalModeResult(
        mode=requested,
        session_id="s1",
        default_write=ApprovalDefaultWrite(saved=True, effective_mode="auto", from_env=True),
    )
    controller = RuntimeConfigController(
        state=MainScreenState(),
        services=MainScreenServices(bus=EventBus()),
        view=cast(Any, view),
        callbacks=callbacks,
    )
    await controller.set_approval_mode(requested)
    callbacks.approvals.set_mode.assert_awaited_once_with(requested, save_default=True)
    assert [severity for _, _, severity, _ in view.notifications] == ["warning"]


async def test_closed_approval_binding_reports_an_error_without_crashing_the_worker() -> None:
    callbacks = _callbacks()
    callbacks.approvals.set_mode.side_effect = RuntimeError("session is closed")
    view = _View()
    controller = RuntimeConfigController(
        state=MainScreenState(),
        services=MainScreenServices(bus=EventBus()),
        view=cast(Any, view),
        callbacks=callbacks,
    )
    await controller.set_approval_mode("auto")
    assert [severity for _, _, severity, _ in view.notifications] == ["error"]


async def test_unknown_approval_mode_warns_without_switching_or_saving() -> None:
    from chrys.service.approval.policy import ApprovalMode

    state = MainScreenState()
    state.runtime.approval_mode = ApprovalMode.AUTO
    view = _View()
    bus = EventBus()
    controller = RuntimeConfigController(
        state=state, services=MainScreenServices(bus=bus), view=cast(Any, view), callbacks=_callbacks()
    )
    await controller.set_approval_mode("manuall")
    controller._callbacks.approvals.set_mode.assert_not_awaited()
    assert [severity for _, _, severity, _ in view.notifications] == ["warning"]


# The close-adoption tests below, the profile-switch confirmation test, and the
# SessionHandler double they share moved here from
# tests/app/tui/screens/test_model_config.py: all four exercise this module's
# controller and handler without ever mounting the model configuration screen.


def _confirmation_session_handler(state: MainScreenState, services: MainScreenServices) -> SessionHandler:
    """Build a SessionHandler wired to sync the process-effective cache on confirmation."""

    def _noop(*_args: object, **_kwargs: object) -> None:
        return None

    def _set_active_model_profile_id(value: str) -> None:
        services.active_model_profile_id = value

    handler = SessionHandler(
        state=state,
        services=services,
        view=cast(Any, SimpleNamespace()),
        callbacks=SessionCallbacks(
            set_agent_loading=_noop,
            set_has_messages=_noop,
            set_creating_new_session=_noop,
            set_restoring_session=_noop,
            set_profile_display=_noop,
            set_active_model_profile_id=_set_active_model_profile_id,
            set_workspace_cwd=_noop,
            update_subtitle=_noop,
            update_toc=_noop,
            discard_suggestion_file_index=_noop,
            start_worker=discard_worker,
            post_gc_message=_noop,
            debug=_noop,
            refresh_model_indicator=_noop,
        ),
        agent_load=cast(
            Any,
            SimpleNamespace(
                begin_session_restore_load=_noop,
                cancel_agent_load=_noop,
                finish_agent_load=_noop,
            ),
        ),
    )
    handler._presenter = cast(
        Any,
        SimpleNamespace(
            set_tool_info=_noop,
            clear_status=_noop,
            flash_status=_noop,
            set_chat_profile=_noop,
            set_status_profile=_noop,
            update_welcome=_noop,
        ),
    )
    return handler


async def test_close_reports_unreadable_model_directory_without_announcing_success(tmp_path: Path) -> None:
    directory = tmp_path / "models"
    registry = ModelProfileRegistry()
    registry.load_all(directory)
    directory.write_text("not a directory", encoding="utf-8")
    view = _View()
    controller = RuntimeConfigController(
        state=MainScreenState(),
        services=MainScreenServices(bus=EventBus(), model_registry=registry),
        view=cast(Any, view),
        callbacks=_callbacks(),
    )

    await controller.on_model_config_result("updated")

    assert [severity for _, _, severity, _ in view.notifications] == ["error"]


async def test_close_keeps_existing_process_pointer(monkeypatch: pytest.MonkeyPatch) -> None:
    from chrys.service.profiles.models.env_bridge import set_global_default_profile_id

    registry = ModelProfileRegistry()
    registry.register(ModelProfile(id="model-a", name="Model A", model_id="first-wire"))
    registry.register(ModelProfile(id="model-b", name="Model B", model_id="active-wire"))
    set_global_default_profile_id("model-a")
    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "model-b")

    published = await _model_config_result_events("updated", registry)

    assert len(published) == 1
    assert os.environ["CHRYS_MODEL_PROFILE"] == "model-b"


async def test_close_repoints_dangling_process_pointer(monkeypatch: pytest.MonkeyPatch) -> None:
    """A process pointer whose profile no longer exists preserves nothing;
    closing the modal adopts the valid file default instead of leaving the
    runtime stuck on the built-in placeholder."""
    from chrys.service.profiles.models.env_bridge import set_global_default_profile_id

    registry = ModelProfileRegistry()
    registry.register(ModelProfile(id="model-a", name="Model A", model_id="first-wire"))
    set_global_default_profile_id("model-a")
    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "ghost-id")

    published = await _model_config_result_events("updated", registry)

    assert len(published) == 1
    assert os.environ["CHRYS_MODEL_PROFILE"] == "model-a"


async def test_close_does_not_adopt_unresolvable_file_default(monkeypatch: pytest.MonkeyPatch) -> None:
    """When the file default is itself hollow, adoption stands down rather
    than swapping one unusable pointer for another."""
    from chrys.service.profiles.models.env_bridge import set_global_default_profile_id

    registry = ModelProfileRegistry()
    registry.register(ModelProfile(id="hollow-id", name="Hollow"))
    set_global_default_profile_id("hollow-id")
    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "ghost-id")

    published = await _model_config_result_events("updated", registry)

    assert len(published) == 1
    assert os.environ["CHRYS_MODEL_PROFILE"] == "ghost-id"


async def test_profile_switch_confirmation_lands_promoted_model_on_runtime_cache() -> None:
    """A backend profile-switch confirmation lands runtime details and the process cache on the promoted model."""
    registry = ModelProfileRegistry()
    promoted = ModelProfile(id="model-a", name="Model A", model_id="global-wire")
    registry.register(promoted)

    state = MainScreenState()
    services = MainScreenServices(
        bus=EventBus(),
        model_registry=registry,
        active_model_profile_id="model-b",
    )
    handler = _confirmation_session_handler(state, services)

    await handler.on_profile_switched(
        ProfileSwitched(
            from_profile="Code",
            to_profile="Code",
            runtime_details=AgentRuntimeDetails(
                model=RuntimeModelDetails(
                    profile_id=promoted.id,
                    name=promoted.name,
                    selection_source="active",
                )
            ),
        )
    )

    assert services.active_model_profile_id == promoted.id
    assert state.runtime.details_confirmed is True
    assert state.runtime.details.model.profile_id == promoted.id


# -- a prompt shortcut's pending switch gives way only to the user's own pick --


def _picks_controller(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, *, busy: bool = False, running: bool = False
) -> tuple[RuntimeConfigController, list[str], MainScreenState]:
    monkeypatch.setattr("chrys.service.profiles.models.env_bridge.activate_model_profile", lambda _profile_id: None)
    registry = AgentProfileRegistry()
    registry.load_all(user_dir=tmp_path / "agents")
    state = MainScreenState()
    state.runtime.profile = "Code"
    state.run.agent_running = running
    picks: list[str] = []

    services = _picker_services(EventBus(), _models(), agent_registry=registry)
    monkeypatch.setattr(services, "execution_busy", lambda: busy)
    controller = RuntimeConfigController(
        state=state,
        services=services,
        view=cast(Any, _View()),
        callbacks=replace(_callbacks(), user_picked=lambda: picks.append("picked")),
    )
    return controller, picks, state


@pytest.mark.parametrize("pick", ["agent_picker", "model_picker"])
async def test_users_own_agent_or_model_pick_tells_the_prompt_card(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, pick: str
) -> None:
    controller, picks, _state = _picks_controller(monkeypatch, tmp_path)

    if pick == "agent_picker":
        await controller.switch_agent_profile("QA")
    else:
        await controller.on_model_picked("picked-id")

    assert picks == ["picked"]


@pytest.mark.parametrize(
    "change",
    [
        "model_settings_updated",
        # A model deleted: the reload drops whatever is gone; nobody picked anything.
        "model_settings_deleted",
        "agent_config_rename",
        "agent_config_fallback",
        "agent_config_saved",
        "agent_picker_while_running",
        "model_picker_while_busy",
        "model_pick_failed",
    ],
)
async def test_changes_that_are_not_the_users_pick_leave_the_prompt_card_alone(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, change: str
) -> None:
    controller, picks, state = _picks_controller(
        monkeypatch,
        tmp_path,
        busy=change == "model_picker_while_busy",
        running=change == "agent_picker_while_running",
    )
    if change == "model_pick_failed":

        def fail(_profile_id: str) -> None:
            raise OSError("disk full")

        monkeypatch.setattr("chrys.service.profiles.models.env_bridge.activate_model_profile", fail)

    if change == "model_settings_updated":
        await controller.on_model_config_result("updated")
    elif change == "model_settings_deleted":
        await controller.on_model_config_result("deleted")
    elif change in {"agent_config_rename", "agent_config_fallback"}:
        from chrys.foundation.events.types import AgentProfileSwitch

        async def confirm(event: AgentProfileSwitch) -> None:
            event.applied = True

        await controller._services.bus.subscribe(AgentProfileSwitch, confirm)
        if change == "agent_config_rename":
            controller.on_agent_config_saved("Code Renamed", controller._services.agent_registry.get("QA"))
        await controller.on_agent_config_result("switched" if change == "agent_config_fallback" else "")
    elif change == "agent_config_saved":
        controller.on_agent_config_saved("Code Renamed", None)
    elif change == "agent_picker_while_running":
        await controller.switch_agent_profile("QA")
    else:
        await controller.on_model_picked("picked-id")

    assert picks == []
    assert state.runtime.pending_agent_edit is None


@pytest.mark.parametrize("managed", [True, False])
async def test_model_pick_shares_submit_claim_and_only_native_persists(
    monkeypatch: pytest.MonkeyPatch, managed: bool
) -> None:
    from chrys.foundation.events.types import SessionOnlySwitch

    bus, state, registry = EventBus(), MainScreenState(), _models()
    picked, saved, switched = [], [], []
    key = "picked-id"
    if managed:
        key = "acme/review:model/fast"
        registry.managed[key] = ModelProfile(id=key, name="Fast", model_id="fast")
    monkeypatch.setattr("chrys.service.profiles.models.env_bridge.activate_model_profile", saved.append)

    async def switch(event: SessionOnlySwitch) -> None:
        assert state.submit.in_publish()
        switched.append(event.model_profile)
        event.applied = True

    await bus.subscribe(SessionOnlySwitch, switch)
    controller = RuntimeConfigController(
        state=state,
        services=_picker_services(bus, registry),
        view=cast(Any, _View()),
        callbacks=replace(_callbacks(), user_picked=lambda: picked.append(key)),
    )
    state.submit.begin("pending")
    await controller.on_model_picked(key)
    assert state.submit.text == "pending"
    state.submit.clear()
    state.pending_injection.begin("1", "draft")
    await controller.on_model_picked(key)
    state.pending_injection.clear()
    await controller.on_model_picked(key)
    assert saved == ([] if managed else [key])
    assert switched == ([key] if managed else [])
    assert picked == [key]
    assert not state.submit.active


async def test_status_picker_rechecks_live_agent_binding_before_saving(monkeypatch: pytest.MonkeyPatch) -> None:
    registry, state, view = _models(), MainScreenState(), _View()
    saved = []
    monkeypatch.setattr("chrys.service.profiles.models.env_bridge.activate_model_profile", saved.append)
    engine = SimpleNamespace(
        session_generation=1,
        session_id="current",
        model_registry=registry,
        execution_busy=lambda: False,
        current=SimpleNamespace(loaded=object()),
        runtime_details=SimpleNamespace(model=RuntimeModelDetails()),
    )
    controller = RuntimeConfigController(
        state=state,
        services=MainScreenServices(bus=EventBus(), model_registry=registry, engine_provider=lambda: engine),
        view=cast(Any, view),
        callbacks=_callbacks(),
    )
    controller.on_model_tag_clicked("select")
    engine.runtime_details.model = RuntimeModelDetails(profile_id="picked-id", selection_source="agent")
    await cast(Any, view.pushed[0][1])("picked-id")
    assert saved == []
