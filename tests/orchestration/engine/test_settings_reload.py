# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Settings reload through the engine: staged loads, env re-reads, restart-scoped keys, and failure reporting."""

from __future__ import annotations

import threading
from collections.abc import Mapping
from pathlib import Path
from typing import Any

import pytest

from chrys.foundation.config.process_settings import install_process_settings, process_settings
from chrys.foundation.config.runtime_pointer import set_model_pointer
from chrys.foundation.config.settings import (
    DEFAULT_ROLLBACK_SNAPSHOTS_KEEP,
    Settings,
)
from chrys.foundation.config.settings_store import LoadedSettings, load_settings
from chrys.foundation.config.spec import SettingOrigin, Source
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import (
    Error,
    SettingsReload,
    SettingsReloaded,
    Warning,
)
from chrys.foundation.models.workspace import Workspace
from chrys.orchestration.engine.assembly import assemble_agent_engine
from chrys.orchestration.engine.state import controls as engine_controls
from chrys.orchestration.engine.workspaces import MembershipWrite, WorkspacePlan
from chrys.service.profiles.agents.schema import (
    AgentProfile,
)
from chrys.service.profiles.models.resolver import loaded_with_active_model_profile
from chrys.service.profiles.models.schema import ModelProfile
from tests.orchestration.engine._recovery_helpers import (
    _profile,
    _registry,
    stub_engine_start,
)
from tests.support.components import plan_workspace
from tests.support.event_capture import capture_events, collect_events
from tests.support.loaded_agents import install_loaded_agent


async def test_settings_reload_with_no_executor_uses_refreshed_profile(monkeypatch: pytest.MonkeyPatch) -> None:
    stale = _profile("Code", "Old Code")
    refreshed = _profile("Code", "Fresh Code")
    replacement_settings = Settings(default_approval_mode="auto")
    engine = assemble_agent_engine(EventBus(), settings=Settings(), agent_registry=_registry(refreshed))
    engine.session.agent_profile = stale
    monkeypatch.setattr(
        "chrys.orchestration.engine.state.controls.load_settings",
        lambda **kwargs: LoadedSettings(settings=replacement_settings, provenance={}),
    )
    start_calls = stub_engine_start(monkeypatch, engine)

    reload = SettingsReload()
    await engine._on_settings_reload(reload)

    assert reload.applied is True
    assert engine.settings is replacement_settings
    assert start_calls == [(refreshed, "settings_reload")]


async def test_settings_reload_disables_baseline_but_preserves_safety_notice(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, *, engine_services
) -> None:
    profile = _profile()
    workspace_root = tmp_path / "workspace"
    workspace_root.mkdir()
    engine = assemble_agent_engine(EventBus(), settings=Settings(workspace_change_notice=True))
    engine.session.agent_profile = profile
    engine.session.install_workspace(plan_workspace(Workspace.from_cwd(str(workspace_root))))
    tracker = engine_services(engine).workspace_change_tracker
    tracker.apply_retarget(tracker.resolve_retarget(engine.session.workspace))
    tracker.capture_baseline(1)
    tracker.queue_safety_notice("retained files")

    # The reload's real load reads the engine conftest's
    # ``CHRYS_WORKSPACE_CHANGE_NOTICE=0``, which is exactly the disabling
    # re-read this test needs.
    stub_engine_start(monkeypatch, engine, expect_operation="settings_reload")

    await engine._on_settings_reload(SettingsReload())

    assert tracker.baseline is None
    assert tracker.take_pending_notice() == "retained files"
    assert tracker.take_pending_notice() is None


async def test_failed_settings_reload_keeps_workspace_baseline(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, *, engine_services
) -> None:
    profile = _profile()
    workspace_root = tmp_path / "workspace"
    workspace_root.mkdir()
    engine = assemble_agent_engine(EventBus(), settings=Settings(workspace_change_notice=True))
    engine.session.agent_profile = profile
    engine.session.install_workspace(plan_workspace(Workspace.from_cwd(str(workspace_root))))
    tracker = engine_services(engine).workspace_change_tracker
    tracker.apply_retarget(tracker.resolve_retarget(engine.session.workspace))
    baseline = tracker.capture_baseline(1)

    async def failing_start(
        _profile: AgentProfile,
        *,
        operation: str = "startup",
        staged_loaded: LoadedSettings | None = None,
        session: Mapping[str, Any] | None = None,
        workspace_plan: WorkspacePlan | None = None,
        commit_workspace: MembershipWrite | None = None,
    ) -> None:
        _ = operation
        raise RuntimeError("rebuild failed")

    monkeypatch.setattr(engine.lifecycle, "start", failing_start)

    reload = SettingsReload()
    with pytest.raises(RuntimeError, match="rebuild failed"):
        await engine._on_settings_reload(reload)

    # The reload rolled back to the enabled settings; the live baseline must survive.
    assert reload.applied is False
    assert engine.settings.workspace_change_notice is True
    assert tracker.baseline == baseline


async def test_fork_selection_survives_rejected_reload_until_settings_are_installed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from chrys.foundation import guard
    from chrys.foundation.config.process_env import freeze_process_env
    from chrys.foundation.config.user_settings import user_settings_path
    from chrys.foundation.sandbox.selection import SandboxSelection
    from tests.support.secure_files import plant_owner_only_bytes

    path = user_settings_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    plant_owner_only_bytes(path, b"sandbox.backend: jiuwenbox\nsandbox.enabled: false\n")
    inherited = SandboxSelection("jiuwenbox", True)
    monkeypatch.setattr(guard, "_fork_selection", inherited)
    freeze_process_env()
    loaded = load_settings()
    install_process_settings(loaded)
    engine = assemble_agent_engine(EventBus(), loaded_settings=loaded)
    engine.session.agent_profile = _profile()
    assert engine.settings.sandbox_enabled is True

    async def reject_rebuild(*args: object, **kwargs: object) -> None:
        raise RuntimeError("rebuild failed before install")

    monkeypatch.setattr(engine.lifecycle, "start", reject_rebuild)
    event = SettingsReload(manual=True, session_id=engine.session_id)
    with pytest.raises(RuntimeError, match="rebuild failed before install"):
        await engine._on_settings_reload(event)

    assert engine.settings.sandbox_enabled is True
    assert load_settings(workdir=tmp_path).settings.sandbox_enabled is True

    stub_engine_start(monkeypatch, engine, expect_operation="settings_reload")
    await engine._on_settings_reload(event)

    assert engine.settings.sandbox_enabled is False
    assert load_settings(workdir=tmp_path).settings.sandbox_enabled is False


@pytest.mark.parametrize("backend", ["process", "invalid"])
async def test_settings_only_reload_keeps_fork_selection_if_backend_cannot_apply(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, backend: str
) -> None:
    from chrys.foundation import guard
    from chrys.foundation.config.process_env import freeze_process_env
    from chrys.foundation.config.user_settings import user_settings_path
    from chrys.foundation.sandbox.selection import SandboxSelection
    from tests.support.secure_files import plant_owner_only_bytes

    path = user_settings_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    plant_owner_only_bytes(path, b"sandbox.enabled: false\nsandbox.url: http://127.0.0.1:9876\n")
    inherited = SandboxSelection("jiuwenbox", True)
    monkeypatch.setattr(guard, "_fork_selection", inherited)
    freeze_process_env()
    loaded = load_settings()
    install_process_settings(loaded)
    bus = EventBus()
    warnings = await capture_events(bus, Warning)
    engine = assemble_agent_engine(bus, loaded_settings=loaded)
    path.write_text(f"sandbox.backend: {backend}\nsandbox.enabled: true\n", encoding="utf-8")
    event = SettingsReload(manual=True, session_id=engine.session_id)

    await engine._on_settings_reload(event)

    assert engine.settings.sandbox_enabled is True
    assert engine.settings.sandbox_url == "http://127.0.0.1:9876"
    assert guard.startup_fork_selection() == inherited
    assert load_settings(workdir=tmp_path).settings.sandbox_enabled is True
    if backend == "invalid":
        rejected = [event for event in warnings if event.code == "setting_rejected"]
        assert len(rejected) == 1
        assert all(text in rejected[0].message for text in ("sandbox.backend", "jiuwenbox", "process"))


async def test_settings_reload_with_missing_registry_entry_reuses_active_profile(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    active = _profile("Code", "Code Agent")
    replacement_settings = Settings(default_approval_mode="auto")
    engine = assemble_agent_engine(EventBus(), settings=Settings(), agent_registry=_registry())
    engine.session.agent_profile = active
    install_loaded_agent(engine, bindings=object())  # type: ignore[assignment]
    calls: list[tuple[AgentProfile, str]] = []

    async def fake_soft_restart(profile: AgentProfile, **kwargs: Any) -> None:
        calls.append((profile, kwargs["operation"]))
        if kwargs.get("staged_loaded") is not None:
            engine.settings_handle.install(kwargs["staged_loaded"])

    monkeypatch.setattr(
        "chrys.orchestration.engine.state.controls.load_settings",
        lambda **kwargs: LoadedSettings(settings=replacement_settings, provenance={}),
    )
    monkeypatch.setattr(engine.lifecycle, "reload", fake_soft_restart)

    await engine._on_settings_reload(SettingsReload())

    assert engine.settings is replacement_settings
    assert calls == [(active, "settings_reload")]


async def test_settings_reload_derives_the_workdir_root_from_the_session_workspace(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The workdir trust domain is root-derived, and the pinned model plus the
    launch mode's retry policy travel *into* the load, not after it."""
    profile = _profile()
    root = tmp_path / "workspace"
    root.mkdir()
    engine = assemble_agent_engine(
        EventBus(),
        settings=Settings(model_profile="pinned-model", frontend_default_max_transient_retries=15),
    )
    engine.session.agent_profile = profile
    engine.session.install_workspace(plan_workspace(Workspace.from_cwd(str(root))))
    engine.pin_model_profile()
    load_kwargs: dict[str, Any] = {}

    def fake_load(**kwargs: Any) -> LoadedSettings:
        load_kwargs.update(kwargs)
        return LoadedSettings(settings=Settings(), provenance={})

    monkeypatch.setattr("chrys.orchestration.engine.state.controls.load_settings", fake_load)
    stub_engine_start(monkeypatch, engine)

    await engine._on_settings_reload(SettingsReload())

    assert load_kwargs["workdir"] == Path(engine.session.workspace.primary_cwd)
    assert load_kwargs["eval_context"].frontend_default_max_transient_retries == 15
    assert load_kwargs["model_profile"] == "pinned-model"


async def test_settings_reload_follows_env_without_per_session_model_override(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # TUI model switch path: writes CHRYS_MODEL_PROFILE to env, then reloads.
    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "env-model")
    engine = assemble_agent_engine(EventBus(), settings=Settings(model_profile="old-model"))
    engine.session.session_id = "sid"
    engine.session.agent_profile = _profile()
    install_loaded_agent(engine, loaded=None)

    stub_engine_start(monkeypatch, engine)

    await engine._on_settings_reload(SettingsReload())

    assert engine.settings.model_profile == "env-model"


async def test_settings_reload_preserves_frontend_retry_default_and_rereads_env(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("CHRYS_MAX_TRANSIENT_RETRIES", "7")
    engine = assemble_agent_engine(
        EventBus(),
        settings=Settings(
            max_transient_retries=None,
            frontend_default_max_transient_retries=10,
        ),
    )
    engine.session.session_id = "sid"
    engine.session.agent_profile = _profile()
    install_loaded_agent(engine, loaded=None)

    stub_engine_start(monkeypatch, engine)

    await engine._on_settings_reload(SettingsReload())

    assert engine.settings.frontend_default_max_transient_retries == 10
    assert engine.settings.max_transient_retries == 7
    assert engine.settings.effective_max_transient_retries() == 7


async def test_settings_reload_reports_a_value_it_had_to_reject(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A reload is when a user finds out their edit did not take.

    The reload used to truncate ``LoadedSettings`` to ``.settings``, so the
    same bad value went silent from the second read onwards — exactly when the
    user is looking for feedback.
    """
    monkeypatch.setenv("CHRYS_SESSION_TITLE_AUTO", "nonsense")
    bus = EventBus()
    warnings = await capture_events(bus, Warning)
    engine = assemble_agent_engine(bus, settings=Settings())
    engine.session.session_id = "sid"
    engine.session.agent_profile = _profile()
    install_loaded_agent(engine, loaded=None)

    stub_engine_start(monkeypatch, engine)

    await engine._on_settings_reload(SettingsReload())

    assert [warning.code for warning in warnings] == ["setting_rejected"]
    assert "CHRYS_SESSION_TITLE_AUTO" in warnings[0].message
    assert warnings[0].session_id == "sid"


async def test_settings_reload_does_not_claim_a_restart_value_took_effect(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The reload re-reads every key; the process re-reads none of these six.

    Raw HTTP capture is decided once, at bootstrap, and its consumers hold that
    answer for the process. A reload that wrote the new value into the live
    settings would have the engine — and the panel reading it — report capture
    as on while nothing was capturing.
    """
    monkeypatch.delenv("CHRYS_DEBUG_LLM_RAW_HTTP_LOG", raising=False)
    install_process_settings(load_settings())
    engine = assemble_agent_engine(EventBus(), settings=Settings())
    engine.session.agent_profile = _profile()
    install_loaded_agent(engine, loaded=None)

    stub_engine_start(monkeypatch, engine)
    monkeypatch.setenv("CHRYS_DEBUG_LLM_RAW_HTTP_LOG", "1")

    await engine._on_settings_reload(SettingsReload())

    assert engine.settings.raw_http_capture is False
    assert process_settings().raw_http_capture is False


async def test_settings_reload_still_applies_a_reload_scoped_change(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The other side of the freeze: it must not stop a reload from reloading."""
    monkeypatch.delenv("CHRYS_SESSION_TITLE_AUTO", raising=False)
    install_process_settings(load_settings())
    engine = assemble_agent_engine(EventBus(), settings=Settings())
    engine.session.agent_profile = _profile()
    install_loaded_agent(engine, loaded=None)

    stub_engine_start(monkeypatch, engine)
    monkeypatch.setenv("CHRYS_SESSION_TITLE_AUTO", "0")

    await engine._on_settings_reload(SettingsReload())

    assert engine.settings.session_title_auto is False


async def test_settings_reload_holds_a_routed_restart_field_and_says_so(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Otel has no snapshot slot; the routing itself holds it — and says so.

    Its readers decided at bootstrap whether telemetry exists, so a reload
    writing the new value into the live settings would only change what the
    process *reports*, not what it does. The user still deserves to hear that
    the edit was saved and what it is waiting on.
    """
    monkeypatch.delenv("CHRYS_OTEL", raising=False)
    install_process_settings(load_settings())
    bus = EventBus()
    warnings = await capture_events(bus, Warning)
    engine = assemble_agent_engine(bus, settings=Settings())
    engine.session.session_id = "sid"
    engine.session.agent_profile = _profile()
    install_loaded_agent(engine, loaded=None)

    stub_engine_start(monkeypatch, engine)
    monkeypatch.setenv("CHRYS_OTEL", "1")

    await engine._on_settings_reload(SettingsReload())

    assert engine.settings.otel_enabled is False
    assert [warning.code for warning in warnings] == ["settings_restart_required"]
    assert "otel.enabled" in warnings[0].message
    assert warnings[0].session_id == "sid"


async def test_settings_reload_applies_a_dev_mode_change_without_restart_noise(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """dev_mode's one consumer reads it during the rebuild a reload performs.

    So the reload genuinely applies it — and must not warn that a restart is
    needed for a value that just took effect.
    """
    monkeypatch.delenv("CHRYS_DEV_MODE", raising=False)
    install_process_settings(load_settings())
    bus = EventBus()
    warnings = await capture_events(bus, Warning)
    engine = assemble_agent_engine(bus, settings=Settings())
    engine.session.agent_profile = _profile()
    install_loaded_agent(engine, loaded=None)

    stub_engine_start(monkeypatch, engine)
    monkeypatch.setenv("CHRYS_DEV_MODE", "1")

    await engine._on_settings_reload(SettingsReload())

    assert engine.settings.dev_mode is True
    assert warnings == []


async def test_settings_reload_without_an_agent_reloads_instead_of_echoing_success(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A host with nothing built must reload for real, not report one it skipped.

    Startup before the first build, a first build that failed, and a host that
    only subscribed all reach this path. Echoing completion left the next build
    reading the configuration the user had just changed.
    """
    monkeypatch.delenv("CHRYS_SESSION_TITLE_AUTO", raising=False)
    install_process_settings(load_settings())
    bus = EventBus()
    reloaded: list[SettingsReloaded] = []
    await bus.subscribe(SettingsReloaded, lambda event: collect_events(reloaded, event))
    engine = assemble_agent_engine(bus, settings=Settings())
    engine.session.session_id = "sid"
    engine.session.agent_profile = None
    install_loaded_agent(engine, loaded=None)
    start_calls = stub_engine_start(monkeypatch, engine)
    monkeypatch.setenv("CHRYS_SESSION_TITLE_AUTO", "0")

    reload = SettingsReload()
    await engine._on_settings_reload(reload)

    assert reload.applied is True
    assert engine.settings.session_title_auto is False
    # Only the rebuild is skipped — there is no runtime to replace.
    assert start_calls == []
    assert len(reloaded) == 1


async def test_settings_reload_loads_off_the_event_loop_thread(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The load reads config files and waits on their lock.

    This handler runs inline on the bus, so loading on the event-loop thread
    would stall every other event for as long as the disk takes.
    """
    load_threads: list[int] = []
    real_load = engine_controls.load_settings

    def recording_load(**kwargs: Any) -> LoadedSettings:
        load_threads.append(threading.get_ident())
        return real_load(**kwargs)

    monkeypatch.setattr(engine_controls, "load_settings", recording_load)
    engine = assemble_agent_engine(EventBus(), settings=Settings())
    engine.session.agent_profile = _profile()
    install_loaded_agent(engine, loaded=None)

    stub_engine_start(monkeypatch, engine)

    await engine._on_settings_reload(SettingsReload())

    assert load_threads and threading.get_ident() not in load_threads


async def test_settings_reload_preserves_per_session_model_override(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # ACP set_session_model path: in-memory override must survive reload, not
    # revert to the global env default.
    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "env-model")
    engine = assemble_agent_engine(
        EventBus(),
        settings=Settings(
            model_profile="session-model",
            model_profile_override="session-model",
            model_profile_override_sub_agents=True,
        ),
    )
    engine.session.session_id = "sid"
    engine.session.agent_profile = _profile()
    install_loaded_agent(engine, loaded=None)
    engine.session.model_profile_pinned = True

    stub_engine_start(monkeypatch, engine)

    await engine._on_settings_reload(SettingsReload())

    assert engine.settings.model_profile == "session-model"
    assert engine.settings.model_profile_override == "session-model"
    assert engine.settings.model_profile_override_sub_agents is True


async def test_settings_reload_returns_the_model_label_to_the_command_line(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``--model`` parks its value in the environment so it survives reload.

    The reload reads it back from there, so without re-attribution the panel
    would claim the user configured ``CHRYS_MODEL_PROFILE`` — on the first
    reload and every one after.
    """
    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "cli-model")
    cli_model = ModelProfile(id="cli-model", name="Cli", model_id="gpt-cli")
    loaded = loaded_with_active_model_profile(load_settings(), cli_model, Source.CLI)
    engine = assemble_agent_engine(EventBus(), loaded_settings=loaded)
    engine.session.session_id = "sid"
    engine.session.agent_profile = _profile()
    install_loaded_agent(engine, loaded=None)

    stub_engine_start(monkeypatch, engine)

    for _ in range(2):
        await engine._on_settings_reload(SettingsReload())

        assert engine.settings.model_profile == "cli-model"
        assert engine.loaded_settings.source_for("model.profile.active").layer is Source.CLI


async def test_settings_reload_does_not_relabel_a_model_the_user_replaced(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Re-attribution only, never re-imposition.

    The model config screen replaces the parked environment value on purpose;
    the reload must let the new value win and credit the environment, not stamp
    the command line's label (or worse, its stale value) back on top.
    """
    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "cli-model")
    cli_model = ModelProfile(id="cli-model", name="Cli", model_id="gpt-cli")
    loaded = loaded_with_active_model_profile(load_settings(), cli_model, Source.CLI)
    engine = assemble_agent_engine(EventBus(), loaded_settings=loaded)
    engine.session.session_id = "sid"
    engine.session.agent_profile = _profile()
    install_loaded_agent(engine, loaded=None)

    stub_engine_start(monkeypatch, engine)
    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "screen-model")

    await engine._on_settings_reload(SettingsReload())

    assert engine.settings.model_profile == "screen-model"
    assert engine.loaded_settings.source_for("model.profile.active").layer is Source.ENV


async def test_settings_reload_does_not_relabel_a_runtime_pick_of_the_same_model(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Choosing the profile the flag already named is still the user choosing it.

    Nothing about the value distinguishes the two, so it is the carrier that
    decides: this one arrives registered as ``PROCESS_RUNTIME`` rather than
    read back out of the parked variable. Relabelling it would credit the flag
    for a live choice — for the rest of the session, since this reload's output
    is the next reload's ``previous``.
    """
    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "cli-model")
    cli_model = ModelProfile(id="cli-model", name="Cli", model_id="gpt-cli")
    loaded = loaded_with_active_model_profile(load_settings(), cli_model, Source.CLI)
    engine = assemble_agent_engine(EventBus(), loaded_settings=loaded)
    engine.session.session_id = "sid"
    engine.session.agent_profile = _profile()
    install_loaded_agent(engine, loaded=None)

    stub_engine_start(monkeypatch, engine)
    set_model_pointer("cli-model", origin=SettingOrigin(layer=Source.PROCESS_RUNTIME))

    for _ in range(2):
        await engine._on_settings_reload(SettingsReload())

        assert engine.settings.model_profile == "cli-model"
        assert engine.loaded_settings.source_for("model.profile.active").layer is Source.PROCESS_RUNTIME


async def test_settings_reload_preserves_pinned_ask_user_timeout_override(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # ACP injects ask_user_timeout_seconds via Settings (not env) and pins it;
    # reload must keep it (None = client owns timing) instead of reverting to env.
    monkeypatch.setenv("CHRYS_ASK_USER_TIMEOUT_SECONDS", "600")
    engine = assemble_agent_engine(EventBus(), settings=Settings(ask_user_timeout_seconds=None))
    engine.pin_ask_user_timeout()
    engine.session.session_id = "sid"
    engine.session.agent_profile = _profile()
    install_loaded_agent(engine, loaded=None)

    stub_engine_start(monkeypatch, engine)

    await engine._on_settings_reload(SettingsReload())

    assert engine.settings.ask_user_timeout_seconds is None


async def test_settings_reload_unpinned_ask_user_timeout_follows_env(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # TUI/CLI never pin the timeout: a changed CHRYS_ASK_USER_TIMEOUT_SECONDS must
    # take effect on reload instead of being frozen at the live in-memory value.
    monkeypatch.setenv("CHRYS_ASK_USER_TIMEOUT_SECONDS", "42")
    engine = assemble_agent_engine(EventBus(), settings=Settings(ask_user_timeout_seconds=999))
    engine.session.session_id = "sid"
    engine.session.agent_profile = _profile()
    install_loaded_agent(engine, loaded=None)

    stub_engine_start(monkeypatch, engine)

    await engine._on_settings_reload(SettingsReload())

    assert engine.settings.ask_user_timeout_seconds == 42


@pytest.mark.parametrize("has_agent", [True, False], ids=["with_agent", "without_agent"])
async def test_settings_reload_publishes_error_when_the_load_fails(
    has_agent: bool,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # A load that raises aborts before any rebuild publishes a completion event.
    # The handler must emit a failure event so a caller awaiting the reload
    # resolves instead of hanging, and must restore the previous live settings.
    # A host with nothing built (startup before the first build, a failed first
    # build) takes the same path and must not report a success it skipped.
    bus = EventBus()
    errors: list[Error] = []
    reloaded: list[SettingsReloaded] = []
    await bus.subscribe(Error, lambda event: collect_events(errors, event))
    await bus.subscribe(SettingsReloaded, lambda event: collect_events(reloaded, event))
    original = Settings(ask_user_timeout_seconds=123)
    engine = assemble_agent_engine(bus, settings=original)
    engine.session.session_id = "sid"
    engine.session.agent_profile = _profile() if has_agent else None
    install_loaded_agent(engine, loaded=None)

    def explode(**_kwargs: object) -> object:
        raise ValueError("settings store unavailable")

    monkeypatch.setattr("chrys.orchestration.engine.state.controls.load_settings", explode)

    with pytest.raises(ValueError):
        await engine._on_settings_reload(SettingsReload())

    assert engine.settings is original
    assert [e.code for e in errors] == ["settings_reload_failed"]
    assert errors[0].message == "settings store unavailable"
    assert errors[0].display_message is None
    assert errors[0].session_id == "sid"
    assert reloaded == []


async def test_settings_reload_survives_one_invalid_env_value(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A malformed variable is rejected on its own; the reload still completes.

    ``CHRYS_ROLLBACK_SNAPSHOTS_KEEP=abc`` used to raise out of the loader and
    take the whole reload with it.
    """
    bus = EventBus()
    engine = assemble_agent_engine(bus, settings=Settings(ask_user_timeout_seconds=123))
    engine.session.session_id = "sid"
    engine.session.agent_profile = _profile()
    install_loaded_agent(engine, loaded=None)

    stub_engine_start(monkeypatch, engine)
    monkeypatch.setenv("CHRYS_ROLLBACK_SNAPSHOTS_KEEP", "abc")

    await engine._on_settings_reload(SettingsReload())

    assert engine.settings.rollback_snapshots_keep == DEFAULT_ROLLBACK_SNAPSHOTS_KEEP


@pytest.mark.parametrize("style", ["chat_completions", "responses"])
async def test_manual_reload_next_provider_request(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_engine, style: str
) -> None:
    """Compare requests from identical history, then change memory and skills independently.

    The agent has a real MCP server and hooks file: the reload reconnects the one and reads the other,
    and neither may show in the request or disturb the running hooks when nothing was edited.
    """
    import json
    import sys
    from unittest.mock import create_autospec

    import httpx

    from chrys.foundation.config.user_settings import user_settings_path
    from chrys.foundation.events.types import UserMessage
    from chrys.orchestration.startup import bootstrap_runtime
    from chrys.service.agent_middleware.reminders.turn_line import TurnLineSource
    from chrys.service.llm import clients
    from chrys.service.profiles.agents.schema import MCPServerConfig, MemoryConfig
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from tests.support.waiting import await_run_task_chain

    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "")
    monkeypatch.setattr(TurnLineSource, "clock", staticmethod(lambda: "[Turn Start] fixed clock"))
    memory = tmp_path / "AGENTS.md"
    memory.write_text("manual-reload-memory-one", encoding="utf-8")
    path = user_settings_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("model.profile.active: sandbox-model\nsession.title.auto: false\n", encoding="utf-8")
    loaded = bootstrap_runtime(apply_patches=False, setup_telemetry=False).loaded
    registry = ModelProfileRegistry()
    registry.register(
        ModelProfile(
            id="sandbox-model",
            name="Sandbox",
            model_id="model",
            provider="openai",
            api_style=style,
            base_url="https://example.invalid/v1",
            api_key="test",
            chat_options='{"store": true}' if style == "responses" else "",
            stream=False,
            http_max_retries=0,
        )
    )
    profile = _profile()
    profile.memory = MemoryConfig(files=["AGENTS.md"])
    mcp_state = tmp_path / "mcp-state"
    mcp_state.mkdir()
    (mcp_state / "instructions").write_text("manual-reload-server-instructions", encoding="utf-8")
    probe_server = Path(__file__).parents[2] / "support" / "mcp_reload_probe_server.py"
    profile.tools.mcp = [
        MCPServerConfig(
            name="probe-server",
            transport="stdio",
            command=sys.executable,
            args=[str(probe_server), "--state-dir", str(mcp_state)],
        )
    ]
    hooks_file = path.parent / "hooks" / "hooks.json"
    hooks_file.parent.mkdir(parents=True)
    hook = {
        "id": "never-matches",
        "event": "before_tool_call",
        "run": {"type": "command", "argv": [sys.executable, "-c", "pass"]},
        "execution": {"mode": "blocking", "timeout_seconds": 30},
        "match": {"tool_name": "no_such_tool"},
    }
    hooks_file.write_text(json.dumps({"version": 1, "hooks": [hook]}), encoding="utf-8")
    sent: list[bytes] = []

    def reply(request: httpx.Request) -> httpx.Response:
        sent.append(request.content)
        if style == "responses":
            return httpx.Response(
                200,
                json={
                    "id": "resp_fixed",
                    "object": "response",
                    "created_at": 1,
                    "model": "model",
                    "status": "completed",
                    "output": [
                        {
                            "type": "message",
                            "id": "msg_1",
                            "role": "assistant",
                            "status": "completed",
                            "content": [{"type": "output_text", "text": "answer", "annotations": []}],
                        }
                    ],
                    "usage": {"input_tokens": 4, "output_tokens": 1, "total_tokens": 5},
                },
            )
        return httpx.Response(
            200,
            json={
                "id": "chatcmpl-1",
                "object": "chat.completion",
                "created": 1,
                "model": "model",
                "choices": [
                    {"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": "answer"}}
                ],
            },
        )

    # Each build owns its own transport, including the two branches' pre- and post-reload clients.
    clients_created = [httpx.AsyncClient(transport=httpx.MockTransport(reply)) for _ in range(8)]
    monkeypatch.setattr(
        clients,
        "_build_profile_http_client",
        create_autospec(clients._build_profile_http_client, side_effect=clients_created),
    )
    payloads = []

    async def ask(engine, text: str) -> bytes:
        before = len(sent)
        await engine.event_bus.publish(UserMessage(text=text), raise_handler_errors=True)
        await await_run_task_chain(engine, turn_state=engine.turns.turn_state, expect_installed=True)
        assert len(sent) == before + 1
        return sent[-1]

    try:
        for reload_first in (False, True):
            engine = agent_engine(
                EventBus(), loaded_settings=loaded, model_registry=registry, agent_registry=_registry(profile)
            )
            engine.session.session_id = "abcd01234567"
            await engine.start(profile, workspace=Workspace.from_cwd(str(tmp_path)))

            manual = SettingsReload(manual=True, session_id=engine.session.session_id)
            first = await ask(engine, "first turn")
            assert b"manual-reload-server-instructions" in first
            assert b"manual-reload-memory-one" in first
            if reload_first:
                hook_manager = engine.session.hook_manager
                assert hook_manager is not None
                connects = len((mcp_state / "starts").read_text(encoding="utf-8").split())
                await engine.event_bus.publish(manual, raise_handler_errors=True)
                assert engine.session.hook_manager is hook_manager
                assert len((mcp_state / "starts").read_text(encoding="utf-8").split()) == connects + 1
            payloads.append(await ask(engine, "second turn"))
            if reload_first:
                memory.write_text("manual-reload-memory-two", encoding="utf-8")
                await engine.event_bus.publish(manual, raise_handler_errors=True)
                updated = await ask(engine, "third turn")
                assert b"manual-reload-memory-two" in updated
                if style == "responses":
                    assert "previous_response_id" not in json.loads(updated)
                skill = path.parent / "skills" / "reload-example" / "SKILL.md"
                skill.parent.mkdir(parents=True)
                skill.write_text(
                    "---\nname: reload-example\ndescription: Inspect the reload example.\n---\nRead the example.",
                    encoding="utf-8",
                )
                completions = await capture_events(engine.event_bus, SettingsReloaded)
                await engine.event_bus.publish(manual, raise_handler_errors=True)
                details = completions[-1].runtime_details.skill_details
                assert "reload-example" in [detail.name for detail in details]
                assert b"reload-example" in await ask(engine, "fourth turn")
        control, refreshed = (json.loads(raw) for raw in payloads)
        assert b"probe" in payloads[1]
        if style == "chat_completions":
            assert b"manual-reload-server-instructions" in payloads[1]
            assert payloads[0] == payloads[1]
        else:
            for payload in (control, refreshed):
                payload["wire_system"] = [
                    item for item in payload["input"] if item.get("role") in ("system", "developer")
                ]
            assert control.get("instructions") == refreshed.get("instructions")
            assert control["wire_system"] == refreshed["wire_system"]
            assert control["tools"] == refreshed["tools"]
            assert control["previous_response_id"] == refreshed["previous_response_id"] == "resp_fixed"
            for marker in ("manual-reload-memory-one", "manual-reload-server-instructions", "[Runtime Environment]"):
                assert marker not in str(control["input"])
                assert marker not in str(refreshed["input"])
    finally:
        for client in clients_created:
            await client.aclose()


async def test_a_reload_after_a_failed_first_build_loads_the_hooks_it_can(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_engine
) -> None:
    import json
    import sys
    from unittest.mock import create_autospec

    from chrys.foundation.config.user_settings import user_settings_path
    from chrys.foundation.i18n.formatting import format_message
    from chrys.orchestration.engine.build import builder
    from chrys.orchestration.startup import bootstrap_runtime
    from chrys.service.profiles.models.registry import ModelProfileRegistry

    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "")
    path = user_settings_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("model.profile.active: mock-model\nsession.title.auto: false\n", encoding="utf-8")
    hooks_file = path.parent / "hooks" / "hooks.json"
    hooks_file.parent.mkdir()
    rule = {
        "event": "before_tool_call",
        "run": {"type": "command", "argv": [sys.executable, "-c", "pass"]},
        "execution": {"mode": "blocking", "timeout_seconds": 30},
    }
    skipped = {**rule, "id": "skipped", "match": {"args": {"path": {"regex": "("}}}}
    hooks_file.write_text(json.dumps({"version": 1, "hooks": [{**rule, "id": "guard"}, skipped]}), encoding="utf-8")
    loaded = bootstrap_runtime(apply_patches=False, setup_telemetry=False).loaded
    registry = ModelProfileRegistry()
    registry.register(ModelProfile(id="mock-model", name="Mock", model_id="model", provider="mock"))
    profile = _profile()
    create_client = builder.create_client
    attempts: list[None] = []

    async def fails_once(*args, **kwargs):
        attempts.append(None)
        if len(attempts) == 1:
            raise RuntimeError("cannot reach the model")
        return await create_client(*args, **kwargs)

    monkeypatch.setattr(builder, "create_client", create_autospec(create_client, side_effect=fails_once))
    engine = agent_engine(
        EventBus(), loaded_settings=loaded, model_registry=registry, agent_registry=_registry(profile)
    )
    engine.session.session_id = "abcd01234567"
    with pytest.raises(RuntimeError):
        await engine.start(profile, workspace=Workspace.from_cwd(str(tmp_path)))
    assert engine.session.hook_manager is None

    completions = await capture_events(engine.event_bus, SettingsReloaded)
    manual = SettingsReload(manual=True, session_id=engine.session.session_id)
    await engine.event_bus.publish(manual, raise_handler_errors=True)

    manager = engine.session.hook_manager
    assert manager is not None
    assert [hook.id for hook in manager.file.hooks] == ["guard"]
    report = [format_message(line) for line in completions[-1].report]
    assert [line for line in report if "Some hooks could not be loaded" in line and "skipped" in line]
    assert not [line for line in report if "previous rules" in line]


async def test_first_reload_selects_a_newly_enabled_plugin_model(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_engine
) -> None:
    from chrys.foundation.config.user_settings import user_settings_path
    from chrys.foundation.models.session_surface import SessionSurface
    from chrys.orchestration.startup import bootstrap_runtime
    from chrys.service.plugins.plan import apply_plan, plan_install
    from chrys.service.profiles.models.registry import ModelProfileRegistry

    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "")
    path = user_settings_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("model.profile.active: native\n", encoding="utf-8")
    loaded = bootstrap_runtime(apply_patches=False, setup_telemetry=False).loaded
    models = ModelProfileRegistry()
    models.register(ModelProfile(id="native", name="Native", provider="mock", model_id="native"))
    profile = _profile()
    bus = EventBus()
    engine = agent_engine(
        bus,
        loaded_settings=loaded,
        model_registry=models,
        agent_registry=_registry(profile),
        surface=SessionSurface.TUI,
    )
    await engine.start(profile, workspace=Workspace.from_cwd(str(tmp_path)))

    package = tmp_path / "package"
    package.mkdir()
    (package / "icode.plugin.yaml").write_text(
        "plugin_api: 1\nid: acme/review-kit\nversion: 1.0.0\ncomponents:\n  model/review: {path: review.yaml}\n",
        encoding="utf-8",
    )
    (package / "review.yaml").write_text("name: Review\nprovider: mock\nmodel_id: review\n", encoding="utf-8")
    plan, source = plan_install(path.parent, str(package), scope="user")
    apply_plan(path.parent, plan, fetched_source=source, confirm_digest=plan.plan_digest)
    route = "acme/review-kit:model/review"
    path.write_text(f"model.profile.active: {route}\n", encoding="utf-8")
    await bus.publish(SettingsReload(manual=True, session_id=engine.session.session_id), raise_handler_errors=True)
    assert engine.current_profile_snapshot().model_profile_id.startswith(f"{route}@")


@pytest.mark.parametrize("case", ["default-agent", "bound-model", "new", "clear", "delayed-new", "delayed-clear"])
async def test_first_reload_discovers_new_plugin_profiles_for_agent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_engine, case: str
) -> None:
    from chrys.foundation.config.user_settings import user_settings_path
    from chrys.foundation.events.types import SessionClear, SessionNew, SessionOnlySwitch
    from chrys.foundation.models.session_surface import SessionSurface
    from chrys.orchestration.startup import bootstrap_runtime
    from chrys.service.plugins.plan import apply_plan, plan_install
    from chrys.service.plugins.runtime import read_catalog
    from chrys.service.profiles.agents.registry import AgentProfileRegistry
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from chrys.service.state.store import JsonFileStateStore

    fallback = case != "bound-model"
    temporary = case.endswith(("new", "clear"))
    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "")
    default = "acme/review-kit:agent/reviewer" if fallback else "Code"
    path = user_settings_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f"agent.default_profile: {default}\n", encoding="utf-8")
    loaded = bootstrap_runtime(apply_patches=False, setup_telemetry=False).loaded
    agents = AgentProfileRegistry()
    local = agents.directory / "LocalReviewer.yaml"
    local.parent.mkdir(parents=True, exist_ok=True)
    definition = "id: local-reviewer\nname: LocalReviewer\nmodel:\n  profile_id: "
    local.write_text(definition + "native\n", encoding="utf-8")
    if temporary:
        (local.parent / "QA.yaml").write_text("id: qa\nname: QA\nmodel: {profile_id: native}\n", encoding="utf-8")
    agents.load_all()
    models = ModelProfileRegistry()
    models.register(ModelProfile(id="native", name="Native", provider="mock", model_id="native"))
    bus = EventBus()
    engine = agent_engine(
        bus,
        loaded_settings=loaded,
        model_registry=models,
        agent_registry=agents,
        surface=SessionSurface.TUI,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )
    await engine.start(agents.get("LocalReviewer"), workspace=Workspace.from_cwd(str(tmp_path)))
    assert engine.current_profile_snapshot().model_profile_id == "native"
    assert not engine.settings.model_profile and not engine.settings_handle.session_model

    if temporary:
        await bus.publish(SessionOnlySwitch(agent="QA"), raise_handler_errors=True)
        assert engine.session.agent_profile.name == "QA"
        assert engine.session.new_session_agent == "LocalReviewer"

    if fallback:
        local.unlink()
    if case.startswith("delayed-"):
        await bus.publish(SettingsReload(manual=True, session_id=engine.session_id), raise_handler_errors=True)
        assert engine.session.agent_profile.name == "QA"
        assert engine.lifecycle.new_session_profile() is None

    package = tmp_path / "package"
    package.mkdir()
    (package / "icode.plugin.yaml").write_text(
        "plugin_api: 1\nid: acme/review-kit\nversion: 1.0.0\ncomponents:\n"
        "  agent/reviewer: {path: reviewer.yaml}\n"
        f"  model/review: {{path: review.yaml, default_enabled: {str(not fallback).lower()}}}\n"
        "bindings:\n  agent/reviewer:\n    model: {ref: model/review}\n",
        encoding="utf-8",
    )
    (package / "reviewer.yaml").write_text("name: Reviewer\ninstructions: Review.\n", encoding="utf-8")
    (package / "review.yaml").write_text("name: Review\nprovider: mock\nmodel_id: review\n", encoding="utf-8")
    plan, source = plan_install(path.parent, str(package), scope="user")
    apply_plan(path.parent, plan, fetched_source=source, confirm_digest=plan.plan_digest)
    catalog = read_catalog(tmp_path)
    if fallback:
        (model_id,) = catalog.private_models
    else:
        (model_id,) = catalog.models
        local.write_text(definition + model_id + "\n", encoding="utf-8")

    await bus.publish(SettingsReload(manual=True, session_id=engine.session.session_id), raise_handler_errors=True)
    expected = default if fallback else "LocalReviewer"
    assert engine.session.new_session_agent == expected
    assert engine.lifecycle.new_session_profile().name == expected
    if temporary:
        assert engine.session.agent_profile.name == "QA"
        transition = SessionNew() if case.endswith("new") else SessionClear(session_id=engine.session_id)
        await bus.publish(transition, raise_handler_errors=True)
        assert transition.result is not None and transition.result.error is None
    assert engine.session.agent_profile.name == expected
    assert engine.current_profile_snapshot().model_profile_id == model_id
    assert (models.get(model_id) is None) == fallback


async def _start_plugin_session(tmp_path: Path, monkeypatch, agent_engine, *, configured: str, picker: bool = False):
    from chrys.foundation.config.user_settings import user_settings_path
    from chrys.foundation.events.types import AgentProfileSwitch
    from chrys.foundation.models.session_surface import SessionSurface
    from chrys.orchestration.startup import bootstrap_runtime
    from chrys.service.plugins.plan import apply_plan, plan_install
    from chrys.service.plugins.runtime import discover_profiles
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from chrys.service.state.store import JsonFileStateStore

    plugin = "acme/review-kit"
    route = f"{plugin}:agent/reviewer"
    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "")
    path = user_settings_path()
    directory = path.parent
    directory.mkdir(parents=True, exist_ok=True)
    path.write_text(f"agent.default_profile: {configured}\nmodel.profile.active: native\n", encoding="utf-8")
    loaded = bootstrap_runtime(apply_patches=False, setup_telemetry=False).loaded

    def install(package: Path) -> None:
        package.mkdir()
        (package / "icode.plugin.yaml").write_text(
            f"plugin_api: 1\nid: {plugin}\nversion: 1.0.0\ncomponents:\n  agent/reviewer: {{path: reviewer.yaml}}\n",
            encoding="utf-8",
        )
        (package / "reviewer.yaml").write_text("name: Reviewer\ninstructions: Review.\n", encoding="utf-8")
        plan, source = plan_install(directory, str(package), scope="user")
        apply_plan(directory, plan, fetched_source=source, confirm_digest=plan.plan_digest)

    install(tmp_path / "original")
    agents = _registry(_profile("QA"), _profile("Code"))
    discover_profiles(tmp_path, agents, None)
    original = agents.get(route)
    models = ModelProfileRegistry()
    models.register(ModelProfile(id="native", name="Native", provider="mock", model_id="native"))
    bus = EventBus()
    store = JsonFileStateStore(tmp_path / "sessions")
    engine = agent_engine(
        bus,
        loaded_settings=loaded,
        model_registry=models,
        agent_registry=agents,
        surface=SessionSurface.TUI,
        state_store=store,
    )
    start = agents.get("Code") if picker else original
    await engine.start(start, workspace=Workspace.from_cwd(str(tmp_path)))
    if picker:
        await bus.publish(AgentProfileSwitch(profile_name=route), raise_handler_errors=True)
    return engine, store, agents, install


@pytest.mark.parametrize(
    "case", ["new", "clear", "fallback", "enabled-target", "disabled-target", "restore", "restore-target"]
)
async def test_session_transition_checks_plugin_in_destination(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_engine, case: str
) -> None:
    from chrys.foundation.config.user_settings import user_settings_path
    from chrys.foundation.events.types import SessionClear, SessionNew, SessionOnlySwitch, SessionRestore
    from chrys.service.plugins.plan import apply_plan, plan_disable
    from tests.orchestration.engine._recovery_helpers import _seed_restorable_session
    from tests.support.rollback_spec import ask

    route = "acme/review-kit:agent/reviewer"
    configured = "Code" if case == "fallback" else route
    engine, store, agents, _ = await _start_plugin_session(tmp_path, monkeypatch, agent_engine, configured=configured)
    original = agents.get(route)
    bus = engine.event_bus
    target = tmp_path / "target"
    target.mkdir()
    if case not in ("new", "clear"):
        await bus.publish(SessionOnlySwitch(agent="QA"), raise_handler_errors=True)
    await ask(engine, "keep this session")
    sid = engine.session_id
    saved = engine.session.session_dir / "session.json"
    directory = user_settings_path().parent
    if case in ("new", "clear", "fallback"):
        disable = plan_disable(directory, "acme/review-kit", scope="user")
    else:
        masked = target if case == "disabled-target" else tmp_path
        disable = plan_disable(directory, "acme/review-kit", scope="workdir", primary_cwd=masked)
    apply_plan(directory, disable, confirm_digest=disable.plan_digest)
    if case in ("enabled-target", "restore", "restore-target"):
        await bus.publish(SettingsReload(manual=True, session_id=sid), raise_handler_errors=True)
        assert agents.get(route) is None

    if case.startswith("restore"):
        cwd = target if case == "restore-target" else tmp_path
        await _seed_restorable_session(store, agent_profile="Deleted", agent_profile_id="removed", primary_cwd=str(cwd))
        request = SessionRestore(session_id="restore_me")
    elif case in ("enabled-target", "disabled-target"):
        workspace = store.workspace_registry.create("Target", str(target))
        request = SessionNew(workspace_id=workspace.id)
    else:
        request = SessionClear(session_id=sid) if case == "clear" else SessionNew()
    installed = agents.get(route)
    before = saved.read_bytes()
    runtime = engine.current.loaded
    await bus.publish(request, raise_handler_errors=True)
    assert request.result is not None
    if case == "fallback":
        assert request.result.error is None and request.result.committed
        assert engine.session.agent_profile.name == "Code"
        assert engine.session.new_session_agent == route
    elif case in ("enabled-target", "restore-target"):
        assert request.result.error is None and request.result.committed
        assert engine.session.agent_profile.id == original.id
        assert Path(engine.session.workspace.primary_cwd).samefile(target)
    else:
        assert request.result.error is not None and not request.result.committed
        assert engine.session_id == sid and engine.session.guard.owns(sid)
        assert agents.get(route) is installed
        assert engine.current.loaded is runtime
        assert saved.read_bytes() == before


@pytest.mark.parametrize("case", ["new", "clear", "changed-source", "explicit-new", "picker-clear", "auto-fallback"])
async def test_reload_preserves_plugin_launch_choice_across_disable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_engine, case: str
) -> None:
    from chrys.foundation.config.user_settings import user_settings_path
    from chrys.foundation.events.types import AgentProfileSwitch, SessionClear, SessionNew, SessionOnlySwitch
    from chrys.service.plugins.plan import apply_plan, plan_disable, plan_enable, plan_uninstall
    from tests.support.rollback_spec import ask

    plugin = "acme/review-kit"
    route = f"{plugin}:agent/reviewer"
    directory = user_settings_path().parent
    configured = route if case in ("new", "clear", "changed-source") else "Code"
    engine, _, agents, install = await _start_plugin_session(
        tmp_path, monkeypatch, agent_engine, configured=configured, picker=case == "picker-clear"
    )
    bus = engine.event_bus
    original = agents.get(route)
    await bus.publish(SessionOnlySwitch(agent="QA"), raise_handler_errors=True)
    assert engine.session.new_session_agent == route
    if configured == route:
        await ask(engine, "keep this session")
    # A native profile carrying the same ID cannot satisfy the plugin choice while it is disabled.
    agents.register(AgentProfile(name="Unrelated", id=original.id))
    disable = plan_disable(directory, plugin, scope="user")
    apply_plan(directory, disable, confirm_digest=disable.plan_digest)
    await bus.publish(SettingsReload(manual=True, session_id=engine.session_id), raise_handler_errors=True)
    assert engine.session.agent_profile.name == "QA"
    if configured == "Code":
        assert engine.lifecycle.new_session_profile().name == "Code"
    else:
        assert engine.lifecycle.new_session_profile() is None

    async def assert_refused(action: str) -> None:
        sid = engine.session_id
        loaded = engine.current.loaded
        saved = engine.session.session_dir / "session.json"
        before = saved.read_bytes()
        request = SessionNew() if action == "new" else SessionClear(session_id=sid)
        await bus.publish(request, raise_handler_errors=True)
        assert request.result is not None and not request.result.committed
        assert request.result.error is not None and request.result.error.code == f"session_{action}_failed"
        assert request.result.error.display_message.definition.key == "engine.new_session_agent_unavailable"
        assert engine.session_id == sid and engine.session.guard.owns(sid)
        assert engine.current.loaded is loaded and engine.session.agent_profile.name == "QA"
        assert saved.read_bytes() == before

    if case in ("new", "clear"):
        await assert_refused(case)
    if case == "auto-fallback":
        await bus.publish(AgentProfileSwitch(profile_name="QA", source="fallback"), raise_handler_errors=True)

    if case == "changed-source":
        remove = plan_uninstall(directory, plugin, scope="user")
        apply_plan(directory, remove, confirm_digest=remove.plan_digest)
        install(tmp_path / "replacement")
    else:
        enable = plan_enable(directory, plugin, scope="user")
        apply_plan(directory, enable, confirm_digest=enable.plan_digest)
    await bus.publish(SettingsReload(manual=True, session_id=engine.session_id), raise_handler_errors=True)
    assert engine.session.agent_profile.name == "QA"
    if case == "changed-source":
        assert agents.get(route).id != original.id
        await assert_refused("new")
        await assert_refused("clear")
        assert engine.lifecycle.new_session_profile() is None
        await bus.publish(AgentProfileSwitch(profile_name=route), raise_handler_errors=True)
        assert engine.lifecycle.new_session_profile().id == agents.get(route).id
        return
    transition = SessionClear(session_id=engine.session_id) if case.endswith("clear") else SessionNew()
    await bus.publish(transition, raise_handler_errors=True)
    assert transition.result is not None and transition.result.error is None
    assert engine.session.agent_profile.id == original.id


async def test_manual_model_edit_is_validated_before_installing_or_syncing_the_pointer(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_engine
) -> None:
    from chrys.foundation.config.runtime_pointer import get_model_pointer
    from chrys.foundation.config.user_settings import user_settings_path
    from chrys.orchestration.startup import bootstrap_runtime
    from chrys.service.profiles.models.registry import ModelProfileRegistry

    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "")
    path = user_settings_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("model.profile.active: A\n", encoding="utf-8")
    loaded = bootstrap_runtime(apply_patches=False, setup_telemetry=False).loaded
    models = ModelProfileRegistry()
    for name in ("A", "B"):
        models.register(ModelProfile(id=name, name=name, model_id=name, provider="mock"))
    profile = _profile()
    bus = EventBus()
    engine = agent_engine(bus, loaded_settings=loaded, model_registry=models, agent_registry=_registry(profile))
    await engine.start(profile, workspace=Workspace.from_cwd(str(tmp_path)))
    results = await capture_events(bus, SettingsReloaded)
    models.register(ModelProfile(id="empty", name="Empty", model_id="", provider="openai"))
    from chrys.service.profiles.models.serializer import save_profile

    save_profile(ModelProfile(id="on-disk", name="On disk", model_id="new", provider="mock"))
    for choice, expected in (("unknown", "A"), ("empty", "A"), ("on-disk", "on-disk"), ("B", "B")):
        path.write_text(f"model.profile.active: {choice}\n", encoding="utf-8")
        await bus.publish(SettingsReload(manual=True, session_id=engine.session.session_id), raise_handler_errors=True)
        assert engine.current_profile_snapshot().model_profile_id == expected
        assert get_model_pointer()[0] == expected
        if expected == "A":
            assert any(ref.definition.key == "controls.reload_kept_model" for ref in results[-1].report)
        await bus.publish(SettingsReload(), raise_handler_errors=True)
        assert engine.current_profile_snapshot().model_profile_id == expected

    before = engine.current.require_loaded()
    path.write_text("ui: [unclosed", encoding="utf-8")
    errors = await capture_events(bus, Error)
    await bus.publish(SettingsReload(manual=True, session_id=engine.session.session_id))
    assert errors[-1].code == "manual_settings_reload_failed"
    assert engine.current.require_loaded() is before
    assert path.read_text(encoding="utf-8") == "ui: [unclosed"


async def test_a_mistyped_model_edit_fails_by_name_when_no_earlier_model_works(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_engine
) -> None:
    from chrys.foundation.config.runtime_pointer import get_model_pointer
    from chrys.foundation.config.user_settings import user_settings_path
    from chrys.orchestration.startup import bootstrap_runtime
    from chrys.service.profiles.models.registry import ModelProfileRegistry

    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "")
    path = user_settings_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("model.profile.active: typo-one\n", encoding="utf-8")
    loaded = bootstrap_runtime(apply_patches=False, setup_telemetry=False).loaded
    models = ModelProfileRegistry()
    models.register(ModelProfile(id="A", name="A", model_id="A", provider="mock"))
    profile = _profile()
    bus = EventBus()
    engine = agent_engine(bus, loaded_settings=loaded, model_registry=models, agent_registry=_registry(profile))
    await engine.start(profile, workspace=Workspace.from_cwd(str(tmp_path)))
    before = engine.current_profile_snapshot().model_profile_id
    errors = await capture_events(bus, Error)

    path.write_text("model.profile.active: typo-two\n", encoding="utf-8")
    await bus.publish(SettingsReload(manual=True, session_id=engine.session.session_id))

    assert [(error.code, error.message) for error in errors] == [
        ("manual_settings_reload_failed", "Model profile is unavailable: typo-two")
    ]
    assert engine.current_profile_snapshot().model_profile_id == before != "A"
    assert get_model_pointer()[0] != "A"


async def test_a_removed_launch_model_falls_back_to_the_edited_file_model(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_engine
) -> None:
    from chrys.foundation.config.user_settings import user_settings_path
    from chrys.orchestration.startup import bootstrap_runtime
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from chrys.service.profiles.models.serializer import save_profile

    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "X")
    path = user_settings_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("model.profile.active: A\n", encoding="utf-8")
    for name in ("X", "A", "B"):
        save_profile(ModelProfile(id=name, name=name, model_id=name, provider="mock"))
    loaded = bootstrap_runtime(apply_patches=False, setup_telemetry=False).loaded
    models = ModelProfileRegistry()
    models.load_all()
    profile = _profile()
    bus = EventBus()
    engine = agent_engine(bus, loaded_settings=loaded, model_registry=models, agent_registry=_registry(profile))
    await engine.start(profile, workspace=Workspace.from_cwd(str(tmp_path)))
    assert engine.current_profile_snapshot().model_profile_id == "X"
    results = await capture_events(bus, SettingsReloaded)
    errors = await capture_events(bus, Error)

    (path.parent / "models" / "X.yaml").unlink()
    path.write_text("model.profile.active: B\n", encoding="utf-8")
    await bus.publish(SettingsReload(manual=True, session_id=engine.session.session_id))

    assert [error.code for error in errors] == []
    assert "controls.reload_model_fallback" in [ref.definition.key for ref in results[-1].report]
    assert engine.current_profile_snapshot().model_profile_id == "B"


async def test_a_manual_reload_with_no_usable_model_anywhere_still_reloads(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_engine
) -> None:
    from chrys.foundation.config.user_settings import user_settings_path
    from chrys.orchestration.startup import bootstrap_runtime
    from chrys.service.profiles.models.registry import ModelProfileRegistry

    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "")
    path = user_settings_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("model.profile.active: missing\n", encoding="utf-8")
    loaded = bootstrap_runtime(apply_patches=False, setup_telemetry=False).loaded
    profile = _profile()
    bus = EventBus()
    engine = agent_engine(
        bus, loaded_settings=loaded, model_registry=ModelProfileRegistry(), agent_registry=_registry(profile)
    )
    await engine.start(profile, workspace=Workspace.from_cwd(str(tmp_path)))
    results = await capture_events(bus, SettingsReloaded)
    errors = await capture_events(bus, Error)

    await bus.publish(SettingsReload(manual=True, session_id=engine.session.session_id), raise_handler_errors=True)

    assert [error.code for error in errors] == []
    assert [ref.definition.key for ref in results[-1].report] == ["controls.reload_done"]


@pytest.mark.parametrize(
    ("reason", "notice"),
    [
        ("busy", "controls.reload_busy"),
        ("load_active", "controls.reload_loading"),
        ("not_ready", "controls.reload_loading"),
        ("shutdown", "controls.reload_shutdown"),
        ("session_changed", "controls.reload_session_changed"),
        ("superseded", "controls.reload_superseded"),
    ],
)
async def test_all_manual_permit_refusals_have_their_own_localized_non_turn_error(
    monkeypatch, agent_engine, reason, notice
):
    from chrys.foundation.i18n import Localizer
    from chrys.orchestration.engine.state.lifecycle_permits import RebuildPermitDenied

    bus = EventBus()
    engine = agent_engine(bus, settings=Settings())
    errors = await capture_events(bus, Error)

    async def refuse(token, *, reject_running):
        assert reject_running
        return RebuildPermitDenied(reason=reason, code=f"runtime_mutation_{reason}", message="Raw permit diagnostic")

    monkeypatch.setattr(engine.permits, "acquire_rebuild_permit", refuse)
    reload = SettingsReload(manual=True, session_id=engine.session_id)
    await engine._on_settings_reload(reload)
    assert reload.applied is False
    (error,) = errors
    assert error.code == "manual_settings_reload_denied"
    assert error.display_message.definition.key == notice
    assert Localizer("zh-Hans").render(error.display_message) != Localizer("en").render(error.display_message)
