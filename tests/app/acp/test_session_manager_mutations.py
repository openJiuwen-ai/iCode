# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for ACP session mutations: agent/model switch, inject, rollback, approval mode, workspace, reload."""

from __future__ import annotations

import asyncio

import pytest

from chrys.app.acp.server import ChrysAcpServer
from chrys.app.acp.session_manager import AcpSessionError, ManagedSession
from chrys.foundation.config.settings import Settings
from chrys.foundation.config.settings_store import LoadedSettings
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import (
    AgentLoadFailed,
    AgentProfileSwitch,
    ApprovalModeResult,
    ApprovalModeUpdated,
    Error,
    ModelProfileSwitched,
    ProfileSwitched,
    RollbackResult,
    SessionTransitionResult,
    SetApprovalMode,
    SetModelProfile,
    SettingsReload,
    SettingsReloaded,
    UserInject,
    UserMessage,
    UserRollback,
    Warning,
    WorkspaceChange,
)
from chrys.foundation.platform import get_platform
from chrys.sdk import ApprovalModes
from chrys.service.profiles.models.schema import ModelProfile
from tests.app.acp._server_fakes import _FakeClient
from tests.app.acp._session_manager_fakes import (
    _CloseHost,
    _InjectHost,
    _manager,
    _StaticListStore,
)
from tests.app.acp._workspace_fixtures import workspace_acp as workspace_acp
from tests.support.async_tasks import wait_for_completion
from tests.support.waiting import ENGINE_TURN_TIMEOUT


@pytest.mark.asyncio
async def test_set_workspace_rejects_nonexistent_dir(tmp_path) -> None:
    manager = _manager(str(tmp_path), _StaticListStore([]))
    bus = EventBus()
    published: list[WorkspaceChange] = []

    async def _capture(event: WorkspaceChange) -> None:
        published.append(event)

    await bus.subscribe(WorkspaceChange, _capture)
    manager._sessions["s1"] = ManagedSession(  # type: ignore[assignment]
        session_id="s1",
        cwd=str(tmp_path),
        host=_InjectHost(bus, is_turn_active=True),  # type: ignore[arg-type]
    )

    async with manager._sessions["s1"].mutation_lock:
        with pytest.raises((AcpSessionError, FileNotFoundError)):
            await asyncio.wait_for(manager.set_workspace("s1", str(tmp_path / "does-not-exist")), timeout=1)

    # Validation happens before publishing, so no broken workspace is rebuilt/persisted.
    assert published == []


@pytest.mark.asyncio
async def test_switch_agent_rejects_unknown_profile(tmp_path) -> None:
    manager = _manager(str(tmp_path), _StaticListStore([]))
    manager._sessions["s1"] = ManagedSession(  # type: ignore[assignment]
        session_id="s1",
        cwd=str(tmp_path),
        host=_CloseHost(),
    )

    with pytest.raises(AcpSessionError, match="Agent profile not found: Ghost"):
        await manager.switch_agent("s1", "Ghost")


@pytest.mark.asyncio
async def test_switch_agent_same_profile_is_noop(tmp_path) -> None:
    manager = _manager(str(tmp_path), _StaticListStore([]))
    host = _CloseHost()
    host.session_id = "s1"  # type: ignore[attr-defined]
    host.event_bus = EventBus()  # type: ignore[attr-defined]
    # The live engine snapshot carries the current runtime so the no-op response
    # does not blank out the client's model/tool/skill state.
    host.engine.agent_profile = manager._agent_registry.get("Code")
    host.engine.snapshot = ProfileSwitched(
        from_profile="Code",
        to_profile="Code",
        from_display_name="Code",
        to_display_name="Code",
        message_count=4,
        model_profile_id="gpt-5",
        max_context_tokens=200000,
        session_id="s1",
        tool_names=["shell", "read_file"],
        skill_names=["search"],
        sub_agent_tool_names=["explore"],
        memory_files=["AGENTS.md"],
    )
    seen: list[AgentProfileSwitch] = []

    async def _unexpected_backend_switch(event: AgentProfileSwitch) -> None:
        seen.append(event)

    await host.event_bus.subscribe(AgentProfileSwitch, _unexpected_backend_switch)  # type: ignore[attr-defined]
    manager._sessions["s1"] = ManagedSession(  # type: ignore[assignment]
        session_id="s1",
        cwd=str(tmp_path),
        host=host,
    )

    result = await wait_for_completion(manager.switch_agent("s1", "Code"))

    assert result.from_profile == "Code"
    assert result.to_profile == "Code"
    assert result.session_id == "s1"
    # Runtime fields must reflect the live engine, not dataclass blanks.
    assert result.model_profile_id == "gpt-5"
    assert result.max_context_tokens == 200000
    assert result.tool_names == ["shell", "read_file"]
    assert result.skill_names == ["search"]
    assert result.sub_agent_tool_names == ["explore"]
    assert result.memory_files == ["AGENTS.md"]
    assert seen == []
    assert result.message_count == 4


@pytest.mark.asyncio
async def test_switch_agent_surfaces_rebuild_failure(tmp_path) -> None:
    manager = _manager(str(tmp_path), _StaticListStore([]))
    bus = EventBus()

    async def _fail_rebuild(event: AgentProfileSwitch) -> None:
        # Mirror soft_restart: a valid profile whose rebuild fails publishes
        # AgentLoadFailed (then raises inside the handler, which the bus swallows).
        await bus.publish(AgentLoadFailed(session_id="s1", agent_profile=event.profile_name, message="rebuild boom"))

    await bus.subscribe(AgentProfileSwitch, _fail_rebuild)
    manager._sessions["s1"] = ManagedSession(  # type: ignore[assignment]
        session_id="s1",
        cwd=str(tmp_path),
        host=_InjectHost(bus, is_turn_active=False),  # type: ignore[arg-type]
    )

    with pytest.raises(AcpSessionError, match="rebuild boom"):
        await manager.switch_agent("s1", "Code")


@pytest.mark.asyncio
async def test_inject_rejects_when_no_active_turn(tmp_path) -> None:
    manager = _manager(str(tmp_path), _StaticListStore([]))
    manager._sessions["s1"] = ManagedSession(  # type: ignore[assignment]
        session_id="s1",
        cwd=str(tmp_path),
        host=_InjectHost(EventBus(), is_turn_active=False),  # type: ignore[arg-type]
    )

    with pytest.raises(AcpSessionError, match="No active turn"):
        await manager.inject("s1", "more context")


@pytest.mark.asyncio
async def test_inject_publishes_user_inject_when_active(tmp_path) -> None:
    manager = _manager(str(tmp_path), _StaticListStore([]))
    bus = EventBus()
    injects: list[UserInject] = []
    messages: list[UserMessage] = []

    async def _capture_inject(event: UserInject) -> None:
        injects.append(event)

    async def _capture_message(event: UserMessage) -> None:
        messages.append(event)

    await bus.subscribe(UserInject, _capture_inject)
    await bus.subscribe(UserMessage, _capture_message)
    manager._sessions["s1"] = ManagedSession(  # type: ignore[assignment]
        session_id="s1",
        cwd=str(tmp_path),
        host=_InjectHost(bus, is_turn_active=True),  # type: ignore[arg-type]
    )

    await manager.inject("s1", "more context")

    # UserInject (never starts a turn), not UserMessage (would start a stray turn).
    assert [e.text for e in injects] == ["more context"]
    assert injects[0].session_id == "s1"
    assert messages == []


@pytest.mark.asyncio
async def test_rollback_ignores_non_fatal_restore_warnings(tmp_path) -> None:
    manager = _manager(str(tmp_path), _StaticListStore([]))
    bus = EventBus()

    async def _on_rollback(event: UserRollback) -> None:
        # A successful rollback restores the session before publishing its result,
        # and restore can emit unrelated non-fatal warnings. These must not be
        # mistaken for a rollback refusal.
        await bus.publish(Warning(code="service_session_incompatible", message="local only", session_id="s1"))
        await bus.publish(Warning(code="sub_agents_reload_discarded", message="discarded", session_id="s1"))
        event.result = SessionTransitionResult(
            request_id=event.event_id,
            session_id="s1",
            committed=True,
            runtime_session_id="s1",
            rollback=RollbackResult(session_id="s1", target_turn=event.target_turn, reached_target=True),
        )

    await bus.subscribe(UserRollback, _on_rollback)
    manager._sessions["s1"] = ManagedSession(  # type: ignore[assignment]
        session_id="s1",
        cwd=str(tmp_path),
        host=_InjectHost(bus, is_turn_active=False),  # type: ignore[arg-type]
    )

    result = await manager.rollback("s1", target_turn=2, revert_changes=False, selected_paths=None)

    assert result.target_turn == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("code", ["rollback_refused", "rollback_backup_removed"])
@pytest.mark.parametrize(("revert", "selection"), [(False, None), (True, None), (True, [])])
async def test_rollback_refusal_warning_fails_request(
    tmp_path, code: str, revert: bool, selection: list[str] | None
) -> None:
    manager = _manager(str(tmp_path), _StaticListStore([]))
    bus = EventBus()

    async def _on_rollback(event: UserRollback) -> None:
        assert event.revert_changes is revert
        assert event.selected_paths == selection
        # A genuine refusal (rollback_* code) emits no RollbackResult and must
        # surface as an error rather than hanging until the timeout.
        event.result = SessionTransitionResult(
            request_id=event.event_id,
            session_id="s1",
            runtime_session_id="s1",
            error=Warning(code=code, message="cannot roll back", session_id="s1"),
        )

    await bus.subscribe(UserRollback, _on_rollback)
    manager._sessions["s1"] = ManagedSession(  # type: ignore[assignment]
        session_id="s1",
        cwd=str(tmp_path),
        host=_InjectHost(bus, is_turn_active=False),  # type: ignore[arg-type]
    )

    with pytest.raises(AcpSessionError, match="cannot roll back"):
        await manager.rollback("s1", target_turn=1, revert_changes=revert, selected_paths=selection)


@pytest.mark.asyncio
async def test_set_approval_mode_publishes_session_scoped_event(tmp_path) -> None:
    manager = _manager(str(tmp_path), _StaticListStore([]))
    bus = EventBus()
    seen: list[SetApprovalMode] = []

    async def _echo(event: SetApprovalMode) -> None:
        seen.append(event)
        await bus.publish(ApprovalModeUpdated(mode=event.mode, session_id="s1"))
        event.result = ApprovalModeResult(mode=event.mode, session_id="s1")

    await bus.subscribe(SetApprovalMode, _echo)
    manager._sessions["s1"] = ManagedSession(  # type: ignore[assignment]
        session_id="s1",
        cwd=str(tmp_path),
        host=_InjectHost(bus, is_turn_active=True),  # type: ignore[arg-type]
    )

    result = await manager.set_approval_mode("s1", "auto")

    assert result.mode == "auto"
    assert len(seen) == 1
    assert seen[0].mode == "auto"
    assert seen[0].reserve_write is None
    assert seen[0].session_id == "s1"


@pytest.mark.asyncio
async def test_reentrant_sdk_change_keeps_acp_notifications_current(workspace_acp, tmp_path) -> None:
    session = await workspace_acp.new_session(cwd=str(tmp_path), mcp_servers=None)
    server = ChrysAcpServer(workspace_acp, initial_vision=False)
    client = _FakeClient()
    server.on_connect(client)
    bus = session.host.event_bus
    sdk = ApprovalModes(bus, session_id=session.session_id)

    async def change_again(event: ApprovalModeUpdated) -> None:
        if event.mode == "auto":
            await sdk.set_mode("manual")

    await bus.subscribe(ApprovalModeUpdated, change_again)
    await server._watch_approval_mode(session)
    await server.set_session_mode("auto", session.session_id)
    assert session.host.approval_mode.value == "manual"
    assert [item.update.current_mode_id for item in client.updates] == ["manual", "manual"]


@pytest.mark.asyncio
async def test_mode_delivery_reads_live_mode_before_the_next_update_reaches_acp(workspace_acp, tmp_path) -> None:
    session = await workspace_acp.new_session(cwd=str(tmp_path), mcp_servers=None)
    server = ChrysAcpServer(workspace_acp, initial_vision=False)
    client = _FakeClient()
    server.on_connect(client)
    bus = session.host.event_bus
    sdk = ApprovalModes(bus, session_id=session.session_id)
    # Leaving bypass produces a warning belonging to the first request.
    policy = get_platform().config_dir / "prejudge.yaml"
    policy.parent.mkdir(parents=True, exist_ok=True)
    policy.write_text("rules: [", encoding="utf-8")
    release = {"manual": asyncio.Event(), "bypass": asyncio.Event()}

    async def hold(event: ApprovalModeUpdated) -> None:
        await release[event.mode].wait()

    await bus.subscribe(ApprovalModeUpdated, hold)
    await server._watch_approval_mode(session)
    async with asyncio.timeout(ENGINE_TURN_TIMEOUT), asyncio.TaskGroup() as tasks:
        first = tasks.create_task(server.set_session_mode("manual", session.session_id), eager_start=True)
        assert session.host.approval_mode.value == "manual" and not first.done()
        second = tasks.create_task(sdk.set_mode("bypass"), eager_start=True)
        assert session.host.approval_mode.value == "bypass" and not second.done()
        release["manual"].set()
        await first
        assert not second.done()
        assert [item.update.current_mode_id for item in client.updates] == ["bypass"]
        release["bypass"].set()
    assert [item.update.current_mode_id for item in client.updates] == ["bypass", "bypass"]
    assert [notice["code"] for method, notice in client.ext_notifications if method == "chrys/warning"] == [
        "prejudge_unavailable"
    ]
    assert second.result().warning_codes == ()


@pytest.mark.asyncio
async def test_cancelling_mode_caller_interrupts_the_listener(workspace_acp, tmp_path) -> None:
    session = await workspace_acp.new_session(cwd=str(tmp_path), mcp_servers=None)
    bus = session.host.event_bus
    sdk = ApprovalModes(bus, session_id=session.session_id)
    blocked = asyncio.get_running_loop().create_future()

    async def hold(_event: ApprovalModeUpdated) -> None:
        await blocked

    await bus.subscribe(ApprovalModeUpdated, hold)
    async with asyncio.TaskGroup() as tasks:
        caller = tasks.create_task(sdk.set_mode("manual"), eager_start=True)
        assert session.host.approval_mode.value == "manual" and not caller.done()
        caller.cancel()
        with pytest.raises(asyncio.CancelledError):
            await caller
    assert blocked.cancelled()


@pytest.mark.asyncio
async def test_sdk_rejects_mode_changes_while_acp_close_drains_a_prompt(workspace_acp, tmp_path) -> None:
    server = ChrysAcpServer(workspace_acp, initial_vision=False)
    client = _FakeClient()
    server.on_connect(client)
    sid = (await server.new_session(cwd=str(tmp_path))).session_id
    session = workspace_acp.get(sid)
    sdk = ApprovalModes(session.host.event_bus, session_id=sid)
    await server.set_session_mode("manual", sid)

    async with asyncio.timeout(ENGINE_TURN_TIMEOUT), asyncio.TaskGroup() as tasks, session.prompt_lock:
        closing = tasks.create_task(server.close_session(sid), eager_start=True)
        assert session.closing and not closing.done()
        assert session.host.engine.current.loaded is not None
        with pytest.raises(RuntimeError, match="active session"):
            await sdk.set_mode("bypass")
        assert session.host.approval_mode.value == "manual"

    assert session.host.engine.current.loaded is None
    assert [u.update.current_mode_id for u in client.updates if u.update.session_update == "current_mode_update"] == [
        "manual"
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("close_immediately", [True, False])
async def test_close_interrupts_mode_delivery_to_a_stalled_client(
    workspace_acp, tmp_path, close_immediately: bool
) -> None:
    modes: list[str] = []
    started = asyncio.Event()
    blocked = asyncio.Event()

    class Client(_FakeClient):
        async def session_update(self, **kwargs):
            modes.append(kwargs["update"].current_mode_id)
            started.set()
            if not close_immediately and len(modes) == 1:
                await blocked.wait()

    session = await workspace_acp.new_session(cwd=str(tmp_path), mcp_servers=None)
    sid = session.session_id
    server = ChrysAcpServer(workspace_acp, initial_vision=False)
    server.on_connect(Client())
    await server._watch_approval_mode(session)

    async with asyncio.timeout(ENGINE_TURN_TIMEOUT), asyncio.TaskGroup() as tasks:
        tasks.create_task(server.set_session_mode("auto", sid))
        if not close_immediately:
            await started.wait()
            assert session.mutation_lock.locked()
            await ApprovalModes(session.host.event_bus, session_id=sid).set_mode("bypass")
        tasks.create_task(server.close_session(sid))
    assert modes == (["auto"] if close_immediately else ["auto", "bypass"])
    assert session.host.engine.current.loaded is None


@pytest.mark.asyncio
async def test_concurrent_approval_mode_updates_resolve_independently(tmp_path) -> None:
    manager = _manager(str(tmp_path), _StaticListStore([]))
    bus = EventBus()
    seen: list[str] = []

    async def _echo(event: SetApprovalMode) -> None:
        await asyncio.sleep(0)
        seen.append(event.mode)
        event.result = ApprovalModeResult(mode=event.mode, session_id="s1")

    await bus.subscribe(SetApprovalMode, _echo)
    manager._sessions["s1"] = ManagedSession(  # type: ignore[assignment]
        session_id="s1",
        cwd=str(tmp_path),
        host=_InjectHost(bus, is_turn_active=True),  # type: ignore[arg-type]
    )

    results = await asyncio.gather(
        manager.set_approval_mode("s1", "auto"),
        manager.set_approval_mode("s1", "bypass"),
    )

    assert [result.mode for result in results] == ["auto", "bypass"]
    assert seen == ["auto", "bypass"]


@pytest.mark.asyncio
async def test_set_model_profile_surfaces_rebuild_failure(tmp_path) -> None:
    manager = _manager(str(tmp_path), _StaticListStore([]))
    bus = EventBus()

    async def _fail(event: SetModelProfile) -> None:
        await bus.publish(AgentLoadFailed(session_id="s1", message="model boom"))

    await bus.subscribe(SetModelProfile, _fail)
    manager._sessions["s1"] = ManagedSession(  # type: ignore[assignment]
        session_id="s1",
        cwd=str(tmp_path),
        host=_InjectHost(bus, is_turn_active=True),  # type: ignore[arg-type]
    )

    with pytest.raises(AcpSessionError, match="model boom"):
        await manager.set_model_profile("s1", "model")


@pytest.mark.asyncio
async def test_set_workspace_surfaces_rebuild_failure(tmp_path) -> None:
    manager = _manager(str(tmp_path), _StaticListStore([]))
    bus = EventBus()

    async def _fail(event: WorkspaceChange) -> None:
        await bus.publish(AgentLoadFailed(session_id="s1", message="unrelated workspace load failure"))
        event.result = SessionTransitionResult(
            session_id="s1", request_id=event.event_id, error=Error(message="workspace boom")
        )

    await bus.subscribe(WorkspaceChange, _fail)
    manager._sessions["s1"] = ManagedSession(  # type: ignore[assignment]
        session_id="s1",
        cwd=str(tmp_path),
        host=_InjectHost(bus, is_turn_active=True),  # type: ignore[arg-type]
    )

    with pytest.raises(AcpSessionError, match="workspace boom"):
        await manager.set_workspace("s1", str(tmp_path))


@pytest.mark.asyncio
async def test_reload_settings_keeps_the_shared_registry_until_a_renamed_child_is_readable(tmp_path) -> None:
    from chrys.service.profiles.agents.schema import AgentProfile, SubAgentRef, SubAgentsConfig
    from chrys.service.profiles.agents.serializer import save_profile

    manager = _manager(str(tmp_path), _StaticListStore([]))
    registry = manager._agent_registry
    directory = registry.directory

    def write_parent(target: str) -> None:
        agents = SubAgentsConfig(agents=[SubAgentRef(profile=target, tool_name="delegate")])
        save_profile(AgentProfile(name="Alpha", id="c0ffee000001", sub_agents=agents), target_dir=directory)

    write_parent("Child")
    path = save_profile(AgentProfile(name="Child", id="c0ffee000002"), target_dir=directory)
    registry.load_user_profiles(directory)
    before = registry.snapshot()
    bus = EventBus()
    manager._sessions["s1"] = ManagedSession(
        session_id="s1", cwd=str(tmp_path), host=_InjectHost(bus, is_turn_active=True)
    )
    builds = []

    async def capture(_event: SettingsReload) -> None:
        builds.append(registry.get("Alpha").sub_agents.agents[0].profile)
        await bus.publish(SettingsReloaded(session_id="s1"))

    await bus.subscribe(SettingsReload, capture)
    path.unlink()
    write_parent("Helper")
    (directory / "Helper.yaml").write_text("name: [", encoding="utf-8")
    with pytest.raises(AcpSessionError, match=r"Helper\.yaml"):
        await manager.reload_settings("s1")
    assert registry.snapshot() == before and not builds

    save_profile(AgentProfile(name="Helper", id="c0ffee000002"), target_dir=directory)
    await manager.reload_settings("s1")
    assert builds == ["Helper"]
    assert registry.get("Child") is None and registry.get("Helper").id == "c0ffee000002"


@pytest.mark.asyncio
async def test_reload_settings_surfaces_rebuild_failure(tmp_path) -> None:
    manager = _manager(str(tmp_path), _StaticListStore([]))
    bus = EventBus()

    async def _fail(_event: SettingsReload) -> None:
        # A reload whose soft-restart fails publishes AgentLoadFailed and then
        # raises inside the bus handler (swallowed) — the await must surface it
        # rather than report a silent success.
        await bus.publish(AgentLoadFailed(session_id="s1", message="reload boom"))

    await bus.subscribe(SettingsReload, _fail)
    manager._sessions["s1"] = ManagedSession(  # type: ignore[assignment]
        session_id="s1",
        cwd=str(tmp_path),
        host=_InjectHost(bus, is_turn_active=True),  # type: ignore[arg-type]
    )

    with pytest.raises(AcpSessionError, match="reload boom"):
        await manager.reload_settings("s1")


@pytest.mark.asyncio
async def test_reload_settings_surfaces_handler_error(tmp_path) -> None:
    manager = _manager(str(tmp_path), _StaticListStore([]))
    bus = EventBus()

    async def _fail(_event: SettingsReload) -> None:
        # Mirror a bad-env reload: the handler reports an Error then raises before
        # publishing any completion event. The bus swallows the raise, so the await
        # must resolve on the Error rather than hanging until the timeout.
        await bus.publish(Error(code="settings_reload_failed", message="bad env", session_id="s1"))
        raise ValueError("bad env")

    await bus.subscribe(SettingsReload, _fail)
    manager._sessions["s1"] = ManagedSession(  # type: ignore[assignment]
        session_id="s1",
        cwd=str(tmp_path),
        host=_InjectHost(bus, is_turn_active=True),  # type: ignore[arg-type]
    )

    with pytest.raises(AcpSessionError, match="bad env"):
        await manager.reload_settings("s1")


@pytest.mark.asyncio
async def test_reload_settings_awaits_completion_event(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    manager = _manager(str(tmp_path), _StaticListStore([]))
    manager._loaded_settings = LoadedSettings(
        settings=Settings(model_profile="old-model", ask_user_timeout_seconds=None),
        provenance={},
    )
    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "new-model")
    bus = EventBus()

    async def _succeed(_event: SettingsReload) -> None:
        await bus.publish(SettingsReloaded(session_id="s1"))

    await bus.subscribe(SettingsReload, _succeed)
    manager._sessions["s1"] = ManagedSession(  # type: ignore[assignment]
        session_id="s1",
        cwd=str(tmp_path),
        host=_InjectHost(bus, is_turn_active=True),  # type: ignore[arg-type]
    )

    result = await manager.reload_settings("s1")

    assert isinstance(result, SettingsReloaded)
    assert result.session_id == "s1"
    assert manager._loaded_settings.settings.model_profile == "new-model"
    assert manager._loaded_settings.settings.ask_user_timeout_seconds is None


@pytest.mark.asyncio
async def test_concurrent_model_switches_resolve_independently(tmp_path) -> None:
    # Two overlapping mutations of the same result type must not cross-resolve:
    # the per-session lock serializes them so each awaits its own completion.

    manager = _manager(str(tmp_path), _StaticListStore([]))
    bus = EventBus()
    seen: list[str] = []

    async def _echo(event: SetModelProfile) -> None:
        # Yield so a second request can interleave if the lock were absent, then
        # echo a result tagged with the profile that drove this rebuild.
        await asyncio.sleep(0)
        seen.append(event.profile_id)
        await bus.publish(ModelProfileSwitched(session_id="s1", model_profile_id=event.profile_id))

    await bus.subscribe(SetModelProfile, _echo)
    manager._sessions["s1"] = ManagedSession(  # type: ignore[assignment]
        session_id="s1",
        cwd=str(tmp_path),
        host=_InjectHost(bus, is_turn_active=True),  # type: ignore[arg-type]
    )
    manager._model_registry.register(ModelProfile(id="a", name="A"))
    manager._model_registry.register(ModelProfile(id="b", name="B"))

    results = await asyncio.gather(
        manager.set_model_profile("s1", "a"),
        manager.set_model_profile("s1", "b"),
    )

    # Each call resolved from its own echo, not whichever fired first.
    assert {r.model_profile_id for r in results} == {"a", "b"}
    assert sorted(seen) == ["a", "b"]


@pytest.mark.parametrize(("reached", "sync_failure"), [(False, False), (True, False), (True, True)])
async def test_rollback_error_contains_readable_files_and_syncs_only_a_reached_target(tmp_path, reached, sync_failure):
    from chrys.service.mutations.types import RestoreOutcome, RestoreResult

    manager = _manager(str(tmp_path), _StaticListStore([]))
    bus = EventBus()
    session = ManagedSession(session_id="s1", cwd=str(tmp_path), host=_InjectHost(bus, is_turn_active=False))
    manager._sessions["s1"] = session
    synchronized = []

    async def on_rollback(command):
        command.result = SessionTransitionResult(
            request_id=command.event_id,
            committed=True,
            runtime_session_id="s1",
            error=None if sync_failure else Error(code="session_restore_failed", message="late failure"),
            rollback=RollbackResult(
                target_turn=1,
                reached_target=reached,
                restore_results=[
                    RestoreResult("/file.txt", RestoreOutcome.FAILED, "blob missing"),
                    RestoreResult("/matched.txt", RestoreOutcome.NOOP),
                ],
                exclusions=[("/peer.txt", "peer_modified_since")],
                untouched_paths=["/kept.txt"],
                warnings=["Rollback recovery files remain in /recovery."],
            ),
        )

    async def synchronize(original, result):
        assert original is session
        synchronized.append(result)
        if sync_failure:
            raise OSError("notification failed")

    await bus.subscribe(UserRollback, on_rollback)
    with pytest.raises(RuntimeError if sync_failure else AcpSessionError) as caught:
        await manager.rollback("s1", target_turn=1, revert_changes=True, selected_paths=None, synchronize=synchronize)
    detail = str(caught.value)
    assert detail.startswith("Rolled back to turn 1, but") is reached
    if sync_failure:
        assert "notification failed" in detail
    assert "/recovery" in detail
    assert "/file.txt: failed — blob missing" in detail
    assert "/matched.txt: already matched" in detail
    assert "/kept.txt: left unchanged" in detail
    assert "/peer.txt: excluded —" in detail and "peer_modified_since" not in detail
    assert len(synchronized) == int(reached)


async def test_a_background_error_cannot_settle_a_model_change_in_the_same_session(tmp_path):
    manager = _manager(str(tmp_path), _StaticListStore([]))
    bus = EventBus()
    manager._sessions["s1"] = ManagedSession(
        session_id="s1", cwd=str(tmp_path), host=_InjectHost(bus, is_turn_active=False)
    )
    manager._model_registry.register(ModelProfile(id="chosen", name="Chosen"))
    entered, resume = asyncio.Event(), asyncio.Event()

    async def rebuild(event: SetModelProfile) -> None:
        entered.set()
        await resume.wait()
        await bus.publish(ModelProfileSwitched(session_id="s1", model_profile_id=event.profile_id))

    await bus.subscribe(SetModelProfile, rebuild)
    async with asyncio.TaskGroup() as tasks:
        switch = tasks.create_task(manager.set_model_profile("s1", "chosen"))
        await entered.wait()
        try:
            await bus.publish(Error(session_id="s1", message="unrelated background failure"))
        finally:
            resume.set()
    assert switch.result().model_profile_id == "chosen"
