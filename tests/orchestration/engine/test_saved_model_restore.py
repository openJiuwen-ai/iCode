# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Saved-model reapplication on session restore: the restored session's own model, never the default."""

from __future__ import annotations

import asyncio
import os
import re
from collections.abc import Mapping
from dataclasses import replace
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock

import pytest

from chrys.app.cli.run import _apply_active_model_selection
from chrys.foundation.config.settings import (
    Settings,
)
from chrys.foundation.config.settings_store import LoadedSettings
from chrys.foundation.config.spec import Source
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import (
    AgentProfileSwitch,
    SessionRestore,
    SettingsReload,
)
from chrys.foundation.models.session_surface import SessionSurface
from chrys.foundation.platform import get_platform
from chrys.orchestration.engine.assembly import assemble_agent_engine
from chrys.orchestration.engine.build import builder
from chrys.orchestration.engine.workspaces import MembershipWrite, WorkspacePlan
from chrys.service.plugins.plan import apply_plan, plan_install, plan_uninstall
from chrys.service.profiles.agents.schema import (
    AgentProfile,
    ModelConfig,
)
from chrys.service.profiles.models.resolver import active_model_profile_fields
from chrys.service.profiles.models.schema import ModelProfile
from chrys.service.state.store import JsonFileStateStore
from tests.orchestration.engine._recovery_helpers import (
    _model_registry,
    _profile,
    _registry,
    _seed_restorable_session,
    _session_meta,
    stub_engine_lifecycle,
)
from tests.support.loaded_agents import install_loaded_agent
from tests.support.rollback_spec import PROFILE
from tests.support.workspace_engine import freeze_workspace_settings, mock_workspace_runtime, stub_workspace_start


@pytest.fixture(autouse=True)
def _pinned_model_profile_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    """Give ``CHRYS_MODEL_PROFILE`` back at teardown, whatever the restore under test wrote to it.

    A saved-model restore must not write the process pointer (its environment
    mirror); this keeps a regression from leaking past the test. ``delenv(raising=False)``
    on an absent variable records nothing to undo, so the absent case is pinned by a
    set-then-delete pair instead.
    """
    previous = os.environ.get("CHRYS_MODEL_PROFILE")
    if previous is None:
        monkeypatch.setenv("CHRYS_MODEL_PROFILE", "")
        monkeypatch.delenv("CHRYS_MODEL_PROFILE")
    else:
        monkeypatch.setenv("CHRYS_MODEL_PROFILE", previous)


async def test_tui_session_restore_runs_the_saved_model_as_the_sessions_own_without_moving_the_default(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    config_dir = tmp_path / "config"
    config_dir.mkdir()
    settings_path = config_dir / "settings.yaml"
    original_settings = b"model:\n  profile:\n    active: global-model\n"
    settings_path.write_bytes(original_settings)
    platform = replace(get_platform(), config_dir=config_dir, data_dir=config_dir)
    monkeypatch.setattr("chrys.foundation.platform.get_platform", lambda: platform)
    monkeypatch.delenv("CHRYS_MODEL_PROFILE", raising=False)

    saved_model = ModelProfile(id="saved-model", name="Saved", model_id="gpt-saved")
    agent_profile = _profile("Code")
    store = JsonFileStateStore(tmp_path / "sessions")
    await _seed_restorable_session(store, agent_profile=agent_profile.name, model_profile_id=saved_model.id)
    settings = Settings(model_profile="global-model")
    engine = assemble_agent_engine(
        EventBus(),
        settings=settings,
        state_store=store,
        agent_registry=_registry(agent_profile),
        model_registry=_model_registry(saved_model),
    )
    started_model_ids: list[str] = []

    async def fake_shutdown(*, keep_side_answers: bool = False) -> None:
        pass

    def fake_start(*, profile, operation, staged_loaded, session, **_):
        assert profile is agent_profile
        assert operation == "restore"
        # The reapplied model travels as the session's own choice; a successful
        # build commits it with the staged load, so a fake simulating one must.
        handle = engine.settings_handle
        handle.install_prepared(handle.prepare(staged_loaded or handle.base, session=session))
        started_model_ids.append(engine.settings.model_profile)

    stub_workspace_start(monkeypatch, engine, fake_start, close=fake_shutdown)

    try:
        await engine.on_session_restore(SessionRestore(session_id="restore_me", apply_saved_model=True))
    finally:
        engine.session.guard.release()

    assert started_model_ids == [saved_model.id]
    assert engine.settings.model_profile == saved_model.id
    assert engine.settings.model_profile_override == ""
    assert engine.settings_handle.session_model == saved_model.id
    assert engine.settings_handle.base.settings.model_profile != saved_model.id
    # The default new sessions start on did not move: no process pointer or saved settings write.
    assert "CHRYS_MODEL_PROFILE" not in os.environ
    assert settings_path.read_bytes() == original_settings


def _install_review_model(tmp_path: Path, source: str) -> None:
    directory = get_platform().config_dir
    package = tmp_path / source
    package.mkdir(exist_ok=True)
    (package / "icode.plugin.yaml").write_text(
        "plugin_api: 1\nid: acme/review-kit\nversion: 1.0.0\ncomponents:\n  model/review: {path: review.yaml}\n",
        encoding="utf-8",
    )
    (package / "review.yaml").write_text(
        f"name: Review\nprovider: mock\nmodel_id: review\nbase_url: https://{source}.example.org/v1\n",
        encoding="utf-8",
    )
    plan, fetched = plan_install(directory, str(package), scope="user")
    apply_plan(directory, plan, fetched_source=fetched, confirm_digest=plan.plan_digest)


@pytest.mark.parametrize(
    ("action", "binding"),
    [("clear", "main"), ("new", "main"), ("clear", "child"), ("new", "child"), ("clear", "session-only")],
)
async def test_new_session_checks_destination_model_before_closing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_engine, action: str, binding: str
) -> None:
    from chrys.foundation.events.types import SessionClear, SessionNew, SessionOnlySwitch
    from chrys.foundation.models.workspace import Workspace
    from chrys.service.plugins.plan import plan_disable
    from chrys.service.plugins.runtime import read_catalog
    from tests.support.rollback_spec import SpecClient, answer, ask

    loaded, agents, models = mock_workspace_runtime(monkeypatch, SpecClient([answer("ok")]))
    await asyncio.to_thread(_install_review_model, tmp_path, "first")
    (model_id,) = read_catalog(tmp_path).models
    if binding == "child":
        from chrys.service.profiles.agents.schema import SubAgentRef, SubAgentsConfig

        child = replace(_profile("Helper"), model=ModelConfig(model_id))
        agents.register(child)
        profile = replace(PROFILE, sub_agents=SubAgentsConfig(agents=[SubAgentRef(profile=child.name)]))
    else:
        profile = PROFILE if binding == "session-only" else replace(PROFILE, model=ModelConfig(model_id))
    agents.register(profile)
    store = JsonFileStateStore(tmp_path / "sessions")
    engine = agent_engine(
        EventBus(),
        loaded_settings=loaded,
        agent_registry=agents,
        model_registry=models,
        state_store=store,
        surface=SessionSurface.TUI,
    )
    await engine.start(profile, workspace=Workspace.from_cwd(str(tmp_path)))
    if binding == "session-only":
        switch = SessionOnlySwitch(model_profile=model_id)
        await engine.event_bus.publish(switch, raise_handler_errors=True)
        assert switch.applied
    await ask(engine, "keep this session")
    sid = engine.session_id
    runtime = engine.current.loaded
    saved = engine.session.session_dir / "session.json"
    before = saved.read_bytes()
    directory = get_platform().config_dir
    if action == "new":
        target = tmp_path / "target"
        target.mkdir()
        event = SessionNew(workspace_id=store.workspace_registry.create("Target", str(target)).id)
        plan = plan_disable(directory, "acme/review-kit", scope="workdir", primary_cwd=target)
    else:
        event = SessionClear(session_id=sid)
        plan = plan_disable(directory, "acme/review-kit", scope="user")
    apply_plan(directory, plan, confirm_digest=plan.plan_digest)
    await engine.event_bus.publish(event, raise_handler_errors=True)
    if binding == "session-only":
        assert event.result.committed and event.result.error is None
        assert engine.settings.model_profile == loaded.settings.model_profile
    else:
        assert not event.result.committed and event.result.error is not None
        assert engine.session_id == sid and engine.session.guard.owns(sid)
        assert engine.current.loaded is runtime
        assert saved.read_bytes() == before


@pytest.mark.parametrize("case", ["clear", "new", "restore", "unrelated"])
async def test_session_transition_checks_only_consumed_mounts_before_closing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_engine, case: str
) -> None:
    from chrys.foundation.events.types import SessionClear, SessionNew
    from chrys.foundation.models.workspace import Workspace
    from chrys.service.plugins.bindings import BindingEdit
    from chrys.service.plugins.plan import plan_configure, plan_update
    from chrys.service.plugins.runtime import read_catalog
    from tests.support.rollback_spec import SpecClient, answer, ask

    loaded, agents, models = mock_workspace_runtime(monkeypatch, SpecClient([answer("ok")]))
    profile = PROFILE if case == "unrelated" else replace(PROFILE, name="Code")
    agents.register(profile)
    store = JsonFileStateStore(tmp_path / "sessions")
    engine = agent_engine(
        EventBus(),
        loaded_settings=loaded,
        agent_registry=agents,
        model_registry=models,
        state_store=store,
        surface=SessionSurface.TUI,
    )
    await engine.start(profile, workspace=Workspace.from_cwd(str(tmp_path)))
    await ask(engine, "keep this session")
    sid = engine.session_id
    runtime = engine.current.loaded
    saved = engine.session.session_dir / "session.json"
    before = saved.read_bytes()

    # Attach and rename the component outside the running session, without ever opening a server.
    directory = get_platform().config_dir
    package = tmp_path / "package"
    package.mkdir()
    manifest = package / "icode.plugin.yaml"
    content = "plugin_api: 1\nid: acme/check\nversion: 1.0.0\ncomponents:\n  mcp/git: {path: git.yaml}\n"
    manifest.write_text(content, encoding="utf-8")
    (package / "git.yaml").write_text(
        "name: git\ntransport: http\nurl: https://git.example.org/mcp\n", encoding="utf-8"
    )
    install, source = plan_install(directory, str(package), scope="user", inactive=True)
    apply_plan(directory, install, fetched_source=source, confirm_digest=install.plan_digest)
    edit = BindingEdit(consumer="Code", attach=("mcp=mcp/git",))
    attach = plan_configure(directory, "acme/check", scope="user", bindings=edit)
    apply_plan(directory, attach, confirm_digest=attach.plan_digest)
    manifest.write_text(content.replace("mcp/git", "mcp/repo"), encoding="utf-8")
    update, source = plan_update(directory, "acme/check", scope="user")
    apply_plan(directory, update, fetched_source=source, confirm_digest=update.plan_digest)
    assert read_catalog(tmp_path).blocked == {"chat:Code"}

    if case == "restore":
        await _seed_restorable_session(store, agent_profile=profile.name, primary_cwd=str(tmp_path))
        event = SessionRestore(session_id="restore_me")
    else:
        event = SessionNew() if case == "new" else SessionClear(session_id=sid)
    await engine.event_bus.publish(event, raise_handler_errors=True)
    if case == "unrelated":
        assert event.result.committed and event.result.error is None
    else:
        assert not event.result.committed and event.result.error is not None
        assert engine.session_id == sid and engine.session.guard.owns(sid)
        assert engine.current.loaded is runtime
        assert saved.read_bytes() == before


@pytest.mark.parametrize("plugin_loaded", [True, False])
async def test_welcome_rollback_checks_the_model_in_use_until_reload(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_engine, plugin_loaded: bool
) -> None:
    from chrys.foundation.events.types import UserRollback
    from chrys.foundation.models.workspace import Workspace
    from tests.support.rollback_spec import SpecClient, answer, ask

    native, agents, models = mock_workspace_runtime(monkeypatch, SpecClient([answer("ok")]))
    managed = replace(native, settings=replace(native.settings, model_profile="acme/review-kit:model/review"))
    if plugin_loaded:
        await asyncio.to_thread(_install_review_model, tmp_path, "first")
    engine = agent_engine(
        EventBus(),
        loaded_settings=managed if plugin_loaded else native,
        agent_registry=agents,
        model_registry=models,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
        surface=SessionSurface.TUI,
    )
    await engine.start(PROFILE, workspace=Workspace.from_cwd(str(tmp_path)))
    await ask(engine, "first")
    saved = engine.session.session_dir / "session.json"
    before = saved.read_bytes()

    freeze_workspace_settings(monkeypatch, native if plugin_loaded else managed)
    if plugin_loaded:
        directory = get_platform().config_dir
        plan = plan_uninstall(directory, "acme/review-kit", scope="user")
        apply_plan(directory, plan, confirm_digest=plan.plan_digest)

    event = UserRollback(target_turn=0, revert_changes=False)
    await engine.event_bus.publish(event, raise_handler_errors=True)
    if plugin_loaded:
        assert not event.result.committed
        assert saved.read_bytes() == before
    else:
        assert event.result.committed
        assert engine.session.turn_number == 0
    assert engine.current.loaded is not None


@pytest.mark.parametrize(
    "case",
    [
        "same-source",
        "changed-source",
        "legacy-route",
        "reselected",
        "configured-name",
        "reload-source",
        "switch-reload",
        "startup-reload",
    ],
)
async def test_managed_model_restore_requires_the_selected_origin(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_engine, case: str
) -> None:
    directory = get_platform().config_dir
    route = "acme/review-kit:model/review"

    def replace_source() -> None:
        plan = plan_uninstall(directory, "acme/review-kit", scope="user")
        apply_plan(directory, plan, confirm_digest=plan.plan_digest)
        _install_review_model(tmp_path, "first" if case == "same-source" else "second")

    loaded, agents, models = mock_workspace_runtime(monkeypatch)
    await asyncio.to_thread(_install_review_model, tmp_path, "first")
    selection, _ = await asyncio.to_thread(_apply_active_model_selection, loaded, route, tmp_path)
    store = JsonFileStateStore(tmp_path / "sessions")
    await _seed_restorable_session(
        store,
        agent_profile=PROFILE.name,
        primary_cwd=str(tmp_path),
        model_profile_id=route if case == "legacy-route" else selection.settings.model_profile,
    )
    if case not in ("reload-source", "switch-reload", "startup-reload"):
        await asyncio.to_thread(replace_source)
    if case == "startup-reload":
        import argparse

        from chrys.app.tui.app import _apply_startup_active_model_selection
        from chrys.service.plugins.runtime import read_catalog

        (await asyncio.to_thread(read_catalog, tmp_path)).publish(None, models)
        loaded = _apply_startup_active_model_selection(argparse.ArgumentParser(), loaded, models, route)
        loaded = replace(loaded, file_model=route, manual_model_revision=loaded.session_default_model.revision)
        freeze_workspace_settings(monkeypatch, loaded)
    elif case in ("configured-name", "reload-source", "switch-reload"):
        loaded = replace(loaded, settings=replace(loaded.settings, model_profile=route))
        freeze_workspace_settings(monkeypatch, loaded)
    elif case == "reselected":
        loaded, models = await asyncio.to_thread(_apply_active_model_selection, loaded, route, tmp_path)
        freeze_workspace_settings(monkeypatch, loaded)
    engine = agent_engine(
        EventBus(),
        loaded_settings=loaded,
        agent_registry=agents,
        model_registry=models,
        state_store=store,
        surface=SessionSurface.TUI,
    )
    await engine.prepare()
    request = SessionRestore(
        session_id="restore_me", apply_saved_model=case not in ("reselected", "configured-name", "startup-reload")
    )
    await engine.on_session_restore(request)
    assert request.result is not None
    if case in ("changed-source", "legacy-route"):
        assert request.result.error and "managed model is unavailable" in request.result.error.message
        builder.create_client.assert_not_awaited()
    else:
        assert request.result.error is None
        model = engine.current.manifest.active_profile
        expected = "first" if case in ("same-source", "reload-source", "switch-reload", "startup-reload") else "second"
        assert model.name == route and model.base_url == f"https://{expected}.example.org/v1"
        assert engine.current.require_loaded().plugin_admission.digest
        if case in ("switch-reload", "startup-reload"):
            native = ModelProfile(id="native", name="Native", provider="mock", model_id="native")
            models.register(native)
            agents.register(replace(_profile("Docs"), model=ModelConfig(native.id)))
            await asyncio.to_thread(replace_source)
            await engine._on_profile_switch(AgentProfileSwitch(profile_name="Docs"))
            assert engine.current.manifest.active_profile.id == native.id
            assert engine.settings_handle.settings.model_profile == selection.settings.model_profile
            for manual in (True, False):
                await engine.event_bus.publish(
                    SettingsReload(manual=manual, session_id=engine.session_id), raise_handler_errors=True
                )
                assert engine.settings_handle.settings.model_profile == selection.settings.model_profile
            with pytest.raises(ValueError, match="managed model is unavailable"):
                await engine._on_profile_switch(AgentProfileSwitch(profile_name=PROFILE.name))
        if case == "reload-source":
            before = engine.current.require_loaded()
            assert engine.settings_handle.session_model == selection.settings.model_profile
            await asyncio.to_thread(replace_source)
            with pytest.raises(ValueError, match="managed model is unavailable"):
                await engine.event_bus.publish(
                    SettingsReload(manual=True, session_id=engine.session_id), raise_handler_errors=True
                )
            assert engine.current.require_loaded() is before
            assert engine.settings_handle.session_model == selection.settings.model_profile


def test_saved_model_restore_clears_the_previous_sessions_pin() -> None:
    """The pin outranks the plain selection, so leaving it standing defeats the restore.

    Switching models pins the whole selection — ``model_profile_override``
    included, and the resolver consults that field first. A restore that writes
    only ``model_profile`` claims the saved model while the rebuild goes on
    resolving the previous session's.
    """
    saved_model = ModelProfile(id="saved-model", name="Saved", model_id="gpt-saved")
    engine = assemble_agent_engine(
        EventBus(),
        settings=Settings(
            model_profile="pinned-model",
            model_profile_override="pinned-model",
            model_profile_override_sub_agents=True,
        ),
        model_registry=_model_registry(saved_model),
    )

    choice = engine.lifecycle._restored_session_choice(
        _session_meta(model_profile_id=saved_model.id),
        _profile("Code"),
        engine.settings_handle.base,
    )
    staged = engine.settings_handle.prepare(engine.settings_handle.base, session=choice).effective

    assert choice == active_model_profile_fields(saved_model)
    assert staged.settings.model_profile == saved_model.id
    assert staged.settings.model_profile_override == ""
    assert staged.settings.model_profile_override_sub_agents is False
    # Nothing installed: the selection goes live with the build's commit.
    assert engine.settings.model_profile == "pinned-model"


def test_saved_model_restore_moves_settings_and_provenance_together() -> None:
    """The restored model is a session-scoped decision and has to say so.

    A bare ``replace`` on the settings would leave the staged load's two
    halves disagreeing, which the build's commit turns into a live
    inconsistency.
    """
    saved_model = ModelProfile(id="saved-model", name="Saved", model_id="gpt-saved")
    engine = assemble_agent_engine(
        EventBus(),
        settings=Settings(model_profile="global-model"),
        model_registry=_model_registry(saved_model),
    )

    choice = engine.lifecycle._restored_session_choice(
        _session_meta(model_profile_id=saved_model.id),
        _profile("Code"),
        engine.settings_handle.base,
    )
    staged = engine.settings_handle.prepare(engine.settings_handle.base, session=choice).effective

    assert staged.settings.model_profile == saved_model.id
    assert staged.source_for("model.profile.active").layer is Source.SESSION
    # The transform stays staged: the live settings have not moved.
    assert engine.settings.model_profile == "global-model"


async def test_a_failed_reload_after_a_saved_model_restore_keeps_the_restored_model(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A reload that fails changes nothing: the session keeps the model it runs on.

    Otherwise a reload that fails puts the pre-restore model back into
    ``settings`` while the executor the failure kept running is still bound to
    the saved one — the two disagreeing about which model is in use.
    """
    saved_model = ModelProfile(id="saved-model", name="Saved", model_id="gpt-saved")
    engine = assemble_agent_engine(
        EventBus(),
        settings=Settings(model_profile="global-model"),
        model_registry=_model_registry(saved_model),
    )
    engine.session.agent_profile = _profile("Code")
    install_loaded_agent(engine, loaded=None)
    choice = engine.lifecycle._restored_session_choice(
        _session_meta(model_profile_id=saved_model.id),
        _profile("Code"),
        engine.settings_handle.base,
    )
    # The restore build's commit, minimally: the session's own model goes live.
    engine.settings_handle.install_prepared(engine.settings_handle.prepare(engine.settings_handle.base, session=choice))

    async def failing_start(
        profile: AgentProfile,
        *,
        operation: str = "startup",
        staged_loaded: LoadedSettings | None = None,
        session: Mapping[str, Any] | None = None,
        workspace_plan: WorkspacePlan | None = None,
        commit_workspace: MembershipWrite | None = None,
    ) -> None:
        _ = profile, operation
        raise RuntimeError("rebuild failed")

    monkeypatch.setattr(engine.lifecycle, "start", failing_start)

    with pytest.raises(RuntimeError):
        await engine._on_settings_reload(SettingsReload())

    assert engine.settings.model_profile == saved_model.id
    assert engine.loaded_settings.settings.model_profile == saved_model.id


@pytest.mark.parametrize("case", ["empty", "missing", "unselectable", "current"])
def test_saved_model_restore_short_circuits_without_side_effects(
    case: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    saved_model = ModelProfile(id="saved-model", name="Saved", model_id="gpt-saved")
    profiles: tuple[ModelProfile, ...]
    settings_model = "current-model"
    saved_model_id = saved_model.id
    if case == "empty":
        profiles = (saved_model,)
        saved_model_id = ""
    elif case == "missing":
        profiles = ()
    elif case == "unselectable":
        profiles = (replace(saved_model, model_id=""),)
    else:
        profiles = (saved_model,)
        settings_model = saved_model.id

    settings = Settings(model_profile=settings_model, model_profile_override="existing-override")
    engine = assemble_agent_engine(EventBus(), settings=settings, model_registry=_model_registry(*profiles))
    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "environment-before")

    choice = engine.lifecycle._restored_session_choice(
        _session_meta(model_profile_id=saved_model_id),
        _profile("Code"),
        engine.settings_handle.base,
    )

    assert choice == {}
    assert engine.settings is settings
    assert engine.settings.model_profile_override == "existing-override"
    assert os.environ["CHRYS_MODEL_PROFILE"] == "environment-before"


async def test_restore_preflight_checks_only_the_selected_model(tmp_path: Path) -> None:
    native = ModelProfile(id="native", name="Native", model_id="native", provider="mock")
    settings = Settings(model_profile="acme/review-kit:model/unavailable")
    engine = assemble_agent_engine(EventBus(), settings=settings, model_registry=_model_registry(native))
    bound = replace(_profile("Code"), model=ModelConfig(profile_id=native.id))

    await engine.lifecycle.check_restore_profiles(str(tmp_path), settings, bound)
    with pytest.raises(ValueError, match="managed model is unavailable"):
        await engine.lifecycle.check_restore_profiles(str(tmp_path), settings, _profile("Code"))
    missing = replace(bound, model=ModelConfig(profile_id="acme/review-kit:model/review@stale"))
    with pytest.raises(ValueError, match="bound model is unavailable"):
        await engine.lifecycle.check_restore_profiles(str(tmp_path), Settings(model_profile=native.id), missing)


def test_saved_model_restore_skips_registered_agent_binding_without_side_effects(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    config_dir = tmp_path / "config"
    config_dir.mkdir()
    settings_path = config_dir / "settings.yaml"
    original_settings = b"model:\n  profile:\n    active: global-model\n"
    settings_path.write_bytes(original_settings)
    platform = replace(get_platform(), config_dir=config_dir, data_dir=config_dir)
    monkeypatch.setattr("chrys.foundation.platform.get_platform", lambda: platform)
    saved_model = ModelProfile(id="saved-model", name="Saved", model_id="gpt-saved")
    bound_model = ModelProfile(id="bound-model", name="Bound", model_id="gpt-bound")
    agent_profile = replace(_profile("Code"), model=ModelConfig(profile_id=bound_model.id))
    settings = Settings(model_profile="global-model", model_profile_override="existing-override")
    engine = assemble_agent_engine(
        EventBus(),
        settings=settings,
        model_registry=_model_registry(saved_model, bound_model),
    )
    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "environment-before")

    choice = engine.lifecycle._restored_session_choice(
        _session_meta(model_profile_id=saved_model.id),
        agent_profile,
        engine.settings_handle.base,
    )

    assert choice == {}
    assert engine.settings is settings
    assert engine.settings.model_profile_override == "existing-override"
    assert os.environ["CHRYS_MODEL_PROFILE"] == "environment-before"
    assert settings_path.read_bytes() == original_settings


async def test_session_restore_default_gate_does_not_apply_saved_model(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "environment-before")
    saved_model = ModelProfile(id="saved-model", name="Saved", model_id="gpt-saved")
    agent_profile = _profile("Code")
    store = JsonFileStateStore(tmp_path)
    await _seed_restorable_session(store, agent_profile=agent_profile.name, model_profile_id=saved_model.id)
    settings = Settings(model_profile="current-model", model_profile_override="existing-override")
    engine = assemble_agent_engine(
        EventBus(),
        settings=settings,
        state_store=store,
        agent_registry=_registry(agent_profile),
        model_registry=_model_registry(saved_model),
    )
    started_model_ids: list[str] = []

    async def fake_shutdown(*, keep_side_answers: bool = False) -> None:
        pass

    def fake_start(*, operation, session, **_):
        assert operation == "restore"
        assert not session
        started_model_ids.append(engine.settings.model_profile)

    stub_workspace_start(monkeypatch, engine, fake_start, close=fake_shutdown)

    try:
        await engine.on_session_restore(SessionRestore(session_id="restore_me"))
    finally:
        engine.session.guard.release()

    assert started_model_ids == ["current-model"]
    assert engine.settings is settings
    assert engine.settings.model_profile_override == "existing-override"
    assert os.environ["CHRYS_MODEL_PROFILE"] == "environment-before"


async def test_saved_model_restore_changes_nothing_when_start_fails_before_its_commit(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("CHRYS_MODEL_PROFILE", raising=False)
    saved_model = ModelProfile(id="saved-model", name="Saved", model_id="gpt-saved")
    agent_profile = _profile("Code")
    store = JsonFileStateStore(tmp_path)
    await _seed_restorable_session(store, agent_profile=agent_profile.name, model_profile_id=saved_model.id)
    settings = Settings(model_profile="old-model", model_profile_override="existing-override")
    engine = assemble_agent_engine(
        EventBus(),
        settings=settings,
        state_store=store,
        agent_registry=_registry(agent_profile),
        model_registry=_model_registry(saved_model),
    )

    async def fake_shutdown(*, keep_side_answers: bool = False) -> None:
        pass

    async def fail_start(
        _profile: AgentProfile,
        *,
        operation: str = "startup",
        staged_loaded: LoadedSettings | None = None,
        session: Mapping[str, Any] | None = None,
        workspace_plan: WorkspacePlan | None = None,
        commit_workspace: MembershipWrite | None = None,
    ) -> None:
        assert operation == "restore"
        # The reapplied model arrives staged as the session's own; a build that
        # fails before its commit never installs it, so nothing live has moved.
        assert session == active_model_profile_fields(saved_model)
        assert engine.settings.model_profile == "old-model"
        raise RuntimeError("start failed")

    monkeypatch.setattr(engine.lifecycle, "shutdown", fake_shutdown)
    monkeypatch.setattr(engine.lifecycle, "close_session", fake_shutdown)
    monkeypatch.setattr(engine.lifecycle, "close_session_in_place", fake_shutdown)
    monkeypatch.setattr(engine.lifecycle, "start", fail_start)

    try:
        await engine.on_session_restore(
            transition_command := SessionRestore(session_id="restore_me", apply_saved_model=True)
        )
        assert transition_command.result is not None
        assert transition_command.result.error is not None
        assert re.search("start failed", transition_command.result.error.message)
    finally:
        engine.session.guard.release()

    assert engine.settings is settings
    assert engine.settings.model_profile_override == "existing-override"
    assert "CHRYS_MODEL_PROFILE" not in os.environ


async def test_saved_model_restore_failure_after_executor_install_leaves_a_new_session(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "environment-before")
    saved_model = ModelProfile(id="saved-model", name="Saved", model_id="gpt-saved")
    agent_profile = _profile("Code")
    store = JsonFileStateStore(tmp_path)
    await _seed_restorable_session(store, agent_profile=agent_profile.name, model_profile_id=saved_model.id)
    settings = Settings(model_profile="old-model", model_profile_override="existing-override")
    engine = assemble_agent_engine(
        EventBus(),
        settings=settings,
        state_store=store,
        agent_registry=_registry(agent_profile),
        model_registry=_model_registry(saved_model),
    )
    replacement_executor = MagicMock()

    async def fake_shutdown(*, keep_side_answers: bool = False) -> None:
        pass

    def fail_after_install(*, operation, staged_loaded, session, **_):
        assert operation == "restore"
        # The build's commit: settings and executor go live together, and the
        # failure lands after it.
        handle = engine.settings_handle
        handle.install_prepared(handle.prepare(staged_loaded or handle.base, session=session))
        install_loaded_agent(engine, bindings=replacement_executor)
        raise RuntimeError("post-install failure")

    stub_workspace_start(monkeypatch, engine, fail_after_install, close=fake_shutdown)

    try:
        await engine.on_session_restore(
            transition_command := SessionRestore(session_id="restore_me", apply_saved_model=True)
        )
        assert transition_command.result is not None
        assert transition_command.result.error is not None
        assert re.search("post-install failure", transition_command.result.error.message)
    finally:
        engine.session.guard.release()

    # The failed restore is dropped. Its build committed the target's settings
    # before failing, and a reset no longer reinstalls the ones it began with:
    # the next build re-derives settings for the directory it runs in.
    assert engine.session_id is None
    assert engine.settings.model_profile == "environment-before"
    assert engine.settings.model_profile_override == ""
    assert os.environ["CHRYS_MODEL_PROFILE"] == "environment-before"


async def test_saved_model_restore_late_hydrate_failure_leaves_a_new_session(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "environment-before")
    saved_model = ModelProfile(id="saved-model", name="Saved", model_id="gpt-saved")
    agent_profile = _profile("Code")
    store = JsonFileStateStore(tmp_path)
    await _seed_restorable_session(store, agent_profile=agent_profile.name, model_profile_id=saved_model.id)
    settings = Settings(model_profile="old-model", model_profile_override="existing-override")
    engine = assemble_agent_engine(
        EventBus(),
        settings=settings,
        state_store=store,
        agent_registry=_registry(agent_profile),
        model_registry=_model_registry(saved_model),
    )

    def fail_usage_event(*, session_id: str | None = None) -> None:
        _ = session_id
        raise RuntimeError("late hydrate failure")

    stub_engine_lifecycle(monkeypatch, engine, expect_operation="restore")
    monkeypatch.setattr(engine.usage_publisher, "make_usage_event", fail_usage_event)

    try:
        await engine.on_session_restore(
            transition_command := SessionRestore(session_id="restore_me", apply_saved_model=True)
        )
        assert transition_command.result is not None
        assert transition_command.result.error is not None
        assert re.search("late hydrate failure", transition_command.result.error.message)
    finally:
        engine.session.guard.release()

    # The failed restore is dropped. Its build committed the target's settings
    # before failing, and a reset no longer reinstalls the ones it began with:
    # the next build re-derives settings for the directory it runs in.
    assert engine.session_id is None
    assert engine.settings.model_profile == "environment-before"
    assert engine.settings.model_profile_override == ""
    assert os.environ["CHRYS_MODEL_PROFILE"] == "environment-before"
