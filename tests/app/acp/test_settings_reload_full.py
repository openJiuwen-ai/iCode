# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""``settings/reload`` with ``scope: "full"``, from the real ACP server through real hosts and MCP processes."""

from __future__ import annotations

import asyncio
import subprocess
import sys
import threading
from collections.abc import AsyncIterator, Awaitable, Iterator
from dataclasses import dataclass, field, replace
from pathlib import Path
from types import ModuleType
from typing import Any

import psutil
import pytest
from acp import RequestError
from acp import schema as acp_schema
from acp.helpers import text_block

import chrys.app.acp.session_manager as session_manager_module
import chrys.orchestration.engine.build.builder as builder_module
from chrys.app.acp.server import ChrysAcpServer
from chrys.app.acp.session_manager import AcpSessionManager, ManagedSession
from chrys.foundation.config.runtime_pointer import (
    MODEL_POINTER_ENV,
    MODEL_POINTER_KEY,
    get_model_pointer,
    set_model_pointer,
)
from chrys.foundation.config.settings_store import persist
from chrys.foundation.config.spec import SettingOrigin, Source
from chrys.foundation.config.user_settings import user_settings_path
from chrys.foundation.events import types as ev
from chrys.orchestration.startup import bootstrap_runtime
from chrys.service.approval.policy import ApprovalMode
from chrys.service.llm.mock import MockResponse
from chrys.service.profiles.agents.registry import AgentProfileRegistry
from chrys.service.profiles.agents.schema import ApprovalConfig, MCPServerConfig
from chrys.service.profiles.agents.serializer import save_profile as save_agent
from chrys.service.profiles.models.registry import ModelProfileRegistry
from chrys.service.profiles.models.serializer import save_profile as save_model
from tests.app.acp._server_fakes import _FakeClient
from tests.app.tui.screens.test_prompt_shortcut_send import Builds, Hold, ScriptedModel, make_agent, mock_model
from tests.app.tui.screens.test_reload_live_settings import edit_key
from tests.app.tui.screens.test_reload_mcp import (
    PROBE_SERVER,
    calls,
    flag,
    port_written,
    starts,
    state_dir,
    stdio_server,
)
from tests.support.waiting import ENGINE_TURN_TIMEOUT, wait_for, wait_until

AGENT = "Probe"
A, B, C = "model-a", "model-b", "model-c"


@dataclass
class Acp:
    """The real server, manager and hosts of one ACP process, on real settings and profile files."""

    server: ChrysAcpServer
    manager: AcpSessionManager
    builds: Builds
    model: ScriptedModel
    settings: Path
    home: Path

    async def open(self, name: str) -> ManagedSession:
        cwd = self.home / name
        cwd.mkdir(exist_ok=True)
        response = await self.server.new_session(cwd=str(cwd), mcp_servers=[])
        return self.manager.get(response.session_id)

    def reload(self, session: ManagedSession, **params: Any) -> Awaitable[dict[str, Any]]:
        return self.server.ext_method("settings/reload", {"sessionId": session.session_id, **params})

    def full(self, session: ManagedSession) -> Awaitable[dict[str, Any]]:
        return self.reload(session, scope="full")

    def set_option(self, session: ManagedSession, key: str, value: Any) -> Awaitable[dict[str, Any]]:
        return self.server.ext_method(
            "session/set_config_option", {"sessionId": session.session_id, "key": key, "value": value}
        )

    async def use_tool(self, session: ManagedSession, label: str) -> str:
        """A real call through the session's tool loop; the MCP process it reached, by pid."""
        self.model.scripted = [
            MockResponse(tool_calls=[("probe", f"call-{label}", {"label": label})]),
            MockResponse(text="Done."),
        ]
        await asyncio.wait_for(
            self.server.prompt([text_block(f"call {label}")], session_id=session.session_id),
            ENGINE_TURN_TIMEOUT,
        )
        return label


def default_model(session: ManagedSession) -> str:
    return session.host.engine.settings_handle.base.settings.model_profile


def model_in_use(session: ManagedSession) -> str | None:
    active = session.host.engine.current.manifest.active_profile
    return active.id if active is not None else None


def model_source(session: ManagedSession) -> Source:
    return session.host.engine.loaded_settings.source_for(MODEL_POINTER_KEY).layer


@pytest.fixture
def state(tmp_path: Path) -> Path:
    return state_dir(tmp_path, "mcp")


@pytest.fixture
def servers(request: pytest.FixtureRequest, state: Path) -> list[MCPServerConfig]:
    """Only transport tests launch a real MCP server."""
    return [stdio_server(state)] if getattr(request, "param", None) == "stdio" else []


@pytest.fixture
async def acp(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, servers: list[MCPServerConfig]) -> AsyncIterator[Acp]:
    # Registered with monkeypatch even when absent, so bootstrap's pointer does not outlive the test.
    monkeypatch.setenv(MODEL_POINTER_ENV, "")
    monkeypatch.delenv(MODEL_POINTER_ENV)
    for model in (A, B, C):
        save_model(mock_model(model, model.upper()))
    agent = make_agent(AGENT)
    agent.approval = ApprovalConfig(default="auto", overrides={})
    agent.tools.mcp = list(servers)
    save_agent(agent)
    assert persist({MODEL_POINTER_KEY: A}).ok
    # As the server starts: this seeds the pointer from the file, credited to the file.
    loaded = bootstrap_runtime(apply_patches=False, setup_telemetry=False).loaded
    assert get_model_pointer()[0] == A
    model = ScriptedModel()
    builds = Builds(model)
    monkeypatch.setattr(builder_module, "create_client", builds.create_client)
    agents = AgentProfileRegistry()
    agents.load_all()
    models = ModelProfileRegistry()
    models.load_all()
    manager = AcpSessionManager(
        loaded_settings=loaded.overlay(Source.CLI, ask_user_timeout_seconds=None),
        profile_name=AGENT,
        approval_mode=ApprovalMode.BYPASS,
        process_cwd=str(tmp_path),
        agent_registry=agents,
        model_registry=models,
    )
    server = ChrysAcpServer(manager, initial_vision=False)
    server.on_connect(_FakeClient())
    try:
        yield Acp(server, manager, builds, model, user_settings_path(), tmp_path)
    finally:
        await manager.shutdown()


@pytest.mark.parametrize("servers", ["stdio"], indirect=True)
async def test_only_an_explicit_full_scope_reconnects_and_an_unknown_one_is_refused(acp: Acp, state: Path) -> None:
    session = await acp.open("one")
    assert len(starts(state)) == 1

    assert await acp.reload(session) == {}
    assert await acp.reload(session, scope=None) == {}
    assert (await acp.set_option(session, "rollback_snapshots_keep", "7"))["key"] == "rollback_snapshots_keep"
    assert len(starts(state)) == 1

    for scope in ("everything", "", "FULL", 1, ["full"]):
        with pytest.raises(RequestError):
            await acp.reload(session, scope=scope)
    assert len(starts(state)) == 1

    reply = await acp.full(session)
    assert len(starts(state)) == 2
    assert (reply["scope"], reply["installed"], reply["complete"]) == ("full", True, True)
    assert "detail" not in reply
    done = next(line for line in reply["report"] if line["key"] == "controls.reload_done")
    assert done["message"] == "Reloaded settings, profiles, memory, skills, hooks and MCP servers."

    await acp.use_tool(session, "after-full")
    assert calls(state)[-1] == f"{starts(state)[1]} after-full"


@pytest.mark.parametrize("servers", ["stdio"], indirect=True)
async def test_a_new_definition_reaches_the_session_that_reloaded_and_is_reported_in_english(
    acp: Acp, state: Path
) -> None:
    session = await acp.open("one")
    flag(state, "extra_parameter")

    reply = await acp.full(session)

    assert all(line["message"].isascii() for line in reply["report"])
    await acp.use_tool(session, "new-schema")
    _messages, options = acp.model.call_history[-2]
    (probe,) = [tool for tool in options["tools"] if tool.name == "probe"]
    assert "extra" in probe.parameters()["properties"]


async def test_the_report_does_not_claim_which_settings_took_effect(acp: Acp) -> None:
    session = await acp.open("one")
    edit_key(acp.settings, "ui.theme", "nord")
    edit_key(acp.settings, "tools.ask_user.inline", False)
    edit_key(acp.settings, "context.warn_threshold_pct", 50)
    edit_key(acp.settings, "ui.chat.image_graphics", False)

    lines = {line["key"]: line["message"] for line in (await acp.full(session))["report"]}

    assert "controls.reload_done" in lines
    assert "controls.reload_applied" not in lines
    assert lines["controls.settings_restart_required"] == "Not applied by this reload: ui.chat.image_graphics"


async def test_sessions_can_reload_and_save_different_settings_concurrently(acp: Acp) -> None:
    one, two = await acp.open("one"), await acp.open("two")
    assert await asyncio.gather(acp.reload(one), acp.reload(two)) == [{}, {}]

    await asyncio.gather(
        acp.set_option(one, "theme", "nord"),
        acp.set_option(two, "rollback_snapshots_keep", "7"),
    )
    for session, key, expected in ((one, "theme", "nord"), (two, "rollback_snapshots_keep", "7")):
        options = acp.manager.get_config_options(session.session_id)["options"]
        option = next(row for row in options if row["key"] == key)
        assert option["value"] == option["sessionValue"] == expected


@pytest.mark.parametrize("change", ["replace", "rename", "rename-on-option"])
async def test_ordinary_reload_tracks_the_running_agent_until_an_explicit_pick(acp: Acp, change: str) -> None:
    session = await acp.open("one")
    engine = session.host.engine
    other = await acp.open("other")
    original = engine.agent_profile
    assert original is not None and original.id
    client = _FakeClient()
    acp.server.on_connect(client)

    expected = original
    if change != "replace":
        expected = replace(original, name="Renamed", display_name="Original", instructions="Stay active.")
        save_agent(expected)
    replacement = replace(original, id="c0ffee000002", instructions="Use the new agent.")
    save_agent(replacement)

    if change == "rename-on-option":
        await acp.set_option(session, "rollback_snapshots_keep", "7")
    else:
        await acp.reload(session)

    assert engine.agent_profile.id == original.id
    assert engine.current.manifest.profile_instructions == expected.instructions
    assert engine.current_profile_snapshot().to_profile == expected.name
    (update,) = [payload for method, payload in client.ext_notifications if method == "chrys/runtime_update"]
    assert update["sessionId"] == session.session_id
    assert update["runtime"]["agentProfile"] == session.profile_name == expected.name
    assert update["runtime"]["displayName"] == (expected.display_name or expected.name)

    reply = await acp.server.ext_method(
        "session/switch_agent", {"sessionId": session.session_id, "agentProfile": replacement.id}
    )
    assert reply["toProfile"] == session.profile_name == AGENT
    assert engine.agent_profile.id == replacement.id
    assert engine.current.manifest.profile_instructions == replacement.instructions
    runtime = acp.server._runtime_payload(session.session_id)
    assert runtime["agentProfile"] == runtime["displayName"] == AGENT
    assert other.host.engine.agent_profile.id == original.id
    assert acp.server._runtime_payload(other.session_id)["agentProfile"] == original.name


async def test_explicit_pick_applies_edits_and_child_removal_to_the_same_agent(acp: Acp) -> None:
    session = await acp.open("one")
    engine = session.host.engine
    original = engine.agent_profile
    acp.manager.write_agent_profile({"name": "Child", "sub_agent_only": True})
    data = acp.manager.read_agent_profile(AGENT)
    data["instructions"] = "Delegate the task."
    data["sub_agents"] = {"agents": [{"profile": "Child", "tool_name": "delegate"}]}
    acp.manager.write_agent_profile(data)
    await acp.manager.switch_agent(session.session_id, AGENT)
    assert engine.agent_profile.id == original.id
    assert engine.current.manifest.profile_instructions == "Delegate the task."
    assert "delegate" in engine.current_profile_snapshot().sub_agent_tool_names

    child = acp.manager.read_agent_profile("Child")
    child["instructions"] = "Review the changes."
    acp.manager.write_agent_profile(child)
    await acp.manager.switch_agent(session.session_id, AGENT)
    installed = engine.current.loaded
    assert installed.child_profiles.get("Child").instructions == "Review the changes."
    await acp.manager.switch_agent(session.session_id, AGENT)
    assert engine.current.loaded is installed

    acp.manager.delete_agent_profile("Child")
    assert "delegate" in engine.current_profile_snapshot().sub_agent_tool_names
    await acp.manager.switch_agent(session.session_id, AGENT)
    assert "delegate" not in engine.current_profile_snapshot().sub_agent_tool_names


async def test_deleted_child_stays_detached_from_builtin_override_after_name_reuse(acp: Acp) -> None:
    session = await acp.open("one")
    engine = session.host.engine
    acp.manager.write_agent_profile({"name": "Child", "sub_agent_only": True})
    code = acp.manager.read_agent_profile("Code")
    code["display_name"] = "My Code"
    code["sub_agents"] = {"agents": [{"profile": "Child", "tool_name": "delegate"}]}
    acp.manager.write_agent_profile(code)
    await acp.manager.switch_agent(session.session_id, "Code")
    assert "delegate" in engine.current_profile_snapshot().sub_agent_tool_names

    acp.manager.delete_agent_profile("Child")
    await acp.manager.switch_agent(session.session_id, "Code")
    assert "delegate" not in engine.current_profile_snapshot().sub_agent_tool_names

    acp.manager.write_agent_profile({"name": "Child", "sub_agent_only": True})
    await acp.reload(session)
    assert engine.agent_profile.name == "Code"
    assert engine.agent_profile.display_name == "My Code"
    assert "delegate" not in engine.current_profile_snapshot().sub_agent_tool_names


async def test_the_agent_a_full_reload_fell_back_to_is_the_one_the_client_is_told(acp: Acp) -> None:
    session = await acp.open("one")
    agent_file = acp.settings.parent / "agents" / f"{AGENT}.yaml"
    saved = agent_file.read_bytes()
    agent_file.unlink()

    await acp.full(session)
    payload = acp.server._runtime_payload(session.session_id)
    assert payload["agentProfile"] == session.host.engine.current_profile_snapshot().to_profile != AGENT

    agent_file.write_bytes(saved)
    await acp.full(session)
    await acp.manager.switch_agent(session.session_id, AGENT)
    assert session.host.engine.current_profile_snapshot().to_profile == AGENT


async def test_the_default_agent_and_approval_mode_are_reported_as_what_this_server_does_with_them(
    acp: Acp,
) -> None:
    session = await acp.open("one")
    edit_key(acp.settings, "approval.default_mode", "auto")

    lines = {line["key"]: line["message"] for line in (await acp.full(session))["report"]}

    assert lines["controls.reload_next_launch"] == (
        "Not used for new sessions, which start with the agent and approval mode this server was launched with: "
        "approval.default_mode"
    )
    assert session.host.engine.approval_mode is ApprovalMode.BYPASS


async def test_workflow_uses_the_reloaded_default_even_after_a_chat_model_switch(acp: Acp) -> None:
    from tests.orchestration.workflows._hosting import confirm, write_workflow
    from tests.support.event_capture import capture_event_sequence

    session = await acp.open("work")
    edit_key(acp.settings, MODEL_POINTER_KEY, B)
    await acp.full(session)
    await acp.server.set_session_model(model_id=C, session_id=session.session_id)
    write_workflow(
        Path(session.cwd),
        "review",
        b"from chrys.workflows import WorkflowBuilder\nwf = WorkflowBuilder('review')\n"
        b"node = wf.agent('reviewer', profile='Probe')\nwf.start(node)\nwf.output(node)\nworkflow = wf.build()\n",
    )
    await confirm(session.host, "review")
    acp.model.scripted = [MockResponse(text="done")]
    async with capture_event_sequence(session.host.event_bus, ev.WorkflowRunStarted) as starts:
        result = await acp.server.ext_method("workflows/run", {"sessionId": session.session_id, "workflowId": "review"})
    assert result["outcome"] == "completed"
    [started] = starts
    assert isinstance(started, ev.WorkflowRunStarted)
    assert started.resolved_nodes[0]["model_profile_id"] == B
    assert model_in_use(session) == C


async def test_the_model_a_full_reload_selects_stays_with_that_session_through_every_later_reload(
    acp: Acp,
) -> None:
    session = await acp.open("adopter")
    other = await acp.open("other")
    await acp.server.set_session_model(model_id=C, session_id=other.session_id)
    pointer = get_model_pointer()
    other_runtime = other.host.engine.current.loaded
    other_cwd = other.host.engine.workspace_primary_cwd
    assert model_in_use(session) == A

    # Adopted from the file, and only here.
    edit_key(acp.settings, MODEL_POINTER_KEY, B)
    await acp.full(session)
    assert model_in_use(session) == B
    assert model_source(session) is Source.USER
    assert get_model_pointer() == pointer

    # Ordinary reloads, also running together, keep it even though the pointer still says A.
    results = await asyncio.gather(
        acp.reload(session),
        acp.set_option(session, "rollback_snapshots_keep", "9"),
        acp.reload(session),
    )
    assert results[0] == {} and results[2] == {}
    assert model_in_use(session) == B
    assert model_source(session) is Source.USER

    # So does a change of working directory.
    moved = acp.home / "moved"
    moved.mkdir()
    await acp.server.ext_method("session/set_workspace", {"sessionId": session.session_id, "primaryCwd": str(moved)})
    assert model_in_use(session) == B
    assert session.host.engine.workspace_primary_cwd == str(moved.resolve())

    # A later session starts from the file, not from what startup seeded, and stays there.
    newer = await acp.open("newer")
    assert model_in_use(newer) == B
    assert await acp.reload(newer) == {}
    assert model_in_use(newer) == B

    # The next full reload decides again from the file as it is then.
    edit_key(acp.settings, MODEL_POINTER_KEY, C)
    await acp.full(session)
    assert model_in_use(session) == C
    assert model_in_use(newer) == B

    # A removed key takes the default away: no load brings A back from the pointer.
    edit_key(acp.settings, MODEL_POINTER_KEY, None)
    await acp.full(session)
    assert default_model(session) == ""
    assert model_source(session) is Source.DEFAULT
    assert model_in_use(session) != A or model_in_use(session) is None
    in_use = model_in_use(session)
    await acp.reload(session)
    assert default_model(session) == ""
    assert model_in_use(session) == in_use
    latest = await acp.open("latest")
    assert default_model(latest) == ""
    await acp.reload(latest)
    assert default_model(latest) == ""

    # Nothing moved the pointer, or anything of the other session's.
    assert get_model_pointer() == pointer
    assert model_in_use(other) == C
    assert other.host.engine.current.loaded is other_runtime
    assert other.host.engine.workspace_primary_cwd == other_cwd


@pytest.mark.parametrize("servers", ["stdio"], indirect=True)
async def test_successful_full_reload_keeps_the_other_sessions_mcp_connection(acp: Acp, state: Path) -> None:
    session = await acp.open("adopter")
    other = await acp.open("other")
    session_pid, other_pid = starts(state)

    edit_key(acp.settings, MODEL_POINTER_KEY, B)
    assert (await acp.full(session))["complete"]
    assert model_in_use(session) == B
    original_pid, untouched_pid, replacement_pid = starts(state)
    assert (original_pid, untouched_pid) == (session_pid, other_pid)
    assert replacement_pid != session_pid

    await acp.use_tool(other, "other-untouched")
    assert calls(state)[-1] == f"{other_pid} other-untouched"


@pytest.fixture
def client_server(tmp_path: Path) -> Iterator[tuple[Path, Path]]:
    """A real Streamable HTTP server, for a client to name when it opens a session."""
    served = state_dir(tmp_path, "served")
    (served / "token").write_text("Bearer client-token", encoding="utf-8")
    port_file = served / "port"
    process = subprocess.Popen(
        [sys.executable, str(PROBE_SERVER), "--state-dir", str(served), "--port-file", str(port_file)],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        yield served, port_file
    finally:
        process.kill()
        process.wait()


async def test_what_belongs_to_the_session_outlasts_a_full_reload_with_the_servers_its_client_supplied(
    acp: Acp, client_server: tuple[Path, Path], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("NO_PROXY", "*")
    served, port_file = client_server
    await wait_for(lambda: port_written(port_file), timeout=ENGINE_TURN_TIMEOUT, description="the server is listening")
    workdir = tmp_path / "workdir"
    workdir.mkdir()
    response = await acp.server.new_session(
        cwd=str(workdir),
        mcp_servers=[
            acp_schema.HttpMcpServer(
                name="client-server",
                url=f"http://127.0.0.1:{port_file.read_text(encoding='utf-8')}/mcp",
                headers=[acp_schema.HttpHeader(name="Authorization", value="Bearer client-token")],
                type="http",
            )
        ],
    )
    session = acp.manager.get(response.session_id)
    await acp.use_tool(session, "before")
    assert calls(served)[-1].endswith(" before")

    assert (await acp.full(session))["complete"]

    await acp.use_tool(session, "after")
    assert calls(served)[-1].endswith(" after")
    assert session.host.engine.workspace_primary_cwd == str(workdir.resolve())
    assert session.host.engine.loaded_settings.settings.ask_user_timeout_seconds is None
    assert session.host.engine.loaded_settings.source_for("tools.ask_user.timeout_seconds").layer is not Source.ENV


async def test_a_file_back_on_the_value_startup_saw_is_followed(acp: Acp) -> None:
    session = await acp.open("one")
    edit_key(acp.settings, MODEL_POINTER_KEY, B)
    await acp.full(session)
    assert model_in_use(session) == B

    edit_key(acp.settings, MODEL_POINTER_KEY, A)
    await acp.full(session)
    assert model_in_use(session) == A


async def default_model_for_new_sessions(acp: Acp) -> str:
    options = await asyncio.to_thread(acp.manager.get_config_options)
    (model,) = [option for option in options["options"] if option["key"] == "model_profile"]
    return model["baseValue"]


async def test_a_full_reload_refreshes_what_future_sessions_are_told_and_survives_failing_to(acp: Acp) -> None:
    session = await acp.open("one")
    edit_key(acp.settings, MODEL_POINTER_KEY, B)

    await acp.full(session)
    assert await default_model_for_new_sessions(acp) == B

    good = acp.settings.read_bytes()
    bus = session.host.event_bus

    async def broken_after_the_reloads_own_read(_event: ev.SettingsReloaded) -> None:
        acp.settings.write_text("{: not yaml", encoding="utf-8")

    await bus.subscribe(ev.SettingsReloaded, broken_after_the_reloads_own_read)
    try:
        assert (await acp.full(session))["complete"]
    finally:
        await bus.unsubscribe(ev.SettingsReloaded, broken_after_the_reloads_own_read)
    acp.settings.write_bytes(good)
    assert await default_model_for_new_sessions(acp) == B


async def test_after_a_process_wide_choice_new_sessions_are_told_what_they_will_get(acp: Acp) -> None:
    session = await acp.open("one")
    await acp.set_option(session, "model_profile", C)
    edit_key(acp.settings, MODEL_POINTER_KEY, B)

    await acp.full(session)

    assert model_in_use(session) == B
    assert await default_model_for_new_sessions(acp) == C
    assert model_in_use(await acp.open("two")) == C


async def test_a_later_process_wide_choice_reaches_sessions_that_settled_on_the_file_before_it(acp: Acp) -> None:
    edit_key(acp.settings, MODEL_POINTER_KEY, B)
    opened_after_the_edit = await acp.open("late")
    reloaded = await acp.open("full")
    await acp.full(reloaded)
    assert (model_in_use(opened_after_the_edit), model_in_use(reloaded)) == (B, B)

    await acp.set_option(await acp.open("chooser"), "model_profile", C)
    await acp.reload(opened_after_the_edit)
    await acp.reload(reloaded)

    assert (model_in_use(opened_after_the_edit), model_in_use(reloaded)) == (C, C)


async def test_a_choice_set_back_to_what_it_was_still_reaches_a_session_that_settled_in_between(acp: Acp) -> None:
    chooser = await acp.open("chooser")
    await acp.set_option(chooser, "model_profile", C)
    session = await acp.open("one")
    edit_key(acp.settings, MODEL_POINTER_KEY, B)
    await acp.full(session)
    assert model_in_use(session) == B

    await acp.set_option(chooser, "model_profile", A)
    await acp.set_option(chooser, "model_profile", C)
    await acp.reload(session)

    assert model_in_use(session) == C


@pytest.mark.parametrize("first_change", ["full", "reload", "option", "workspace"])
async def test_a_display_name_passed_to_another_model_leaves_the_session_on_the_one_it_meant(
    acp: Acp, first_change: str
) -> None:
    one = await acp.open("one")
    save_model(mock_model(A, "Shared"))
    edit_key(acp.settings, MODEL_POINTER_KEY, "Shared")
    await acp.full(one)
    two = await acp.open("two")  # Starts on the name, with no previous full reload.
    assert model_in_use(one) == model_in_use(two) == A

    save_model(mock_model(A, "Renamed"))
    save_model(mock_model(C, "Shared"))
    await acp.full(one)
    if first_change == "full":
        await acp.full(two)
    elif first_change == "reload":
        await acp.reload(two)
    elif first_change == "option":
        await acp.set_option(two, "rollback_snapshots_keep", "9")
    else:
        moved = acp.home / "moved"
        moved.mkdir()
        await acp.server.ext_method("session/set_workspace", {"sessionId": two.session_id, "primaryCwd": str(moved)})
    assert model_in_use(one) == model_in_use(two) == A
    await acp.full(two)
    assert model_in_use(two) == A
    await acp.full(one)
    assert model_in_use(one) == A

    # Ordinary reload reads the file but does not adopt the new choice until a full reload.
    edit_key(acp.settings, MODEL_POINTER_KEY, B)
    await acp.reload(one)
    assert model_in_use(one) == A
    await acp.full(one)
    assert model_in_use(one) == B
    assert model_in_use(two) == A


@pytest.mark.parametrize("alias", [None, C, C.upper(), "Model-c"])
async def test_a_model_the_user_chose_whose_file_is_gone_gives_way_on_a_full_reload(
    acp: Acp, alias: str | None
) -> None:
    session = await acp.open("one")
    await acp.server.set_session_model(model_id=C, session_id=session.session_id)
    (acp.settings.parent / "models" / f"{C}.yaml").unlink()
    if alias is not None:
        save_model(mock_model(B, alias))
    assert (await acp.full(await acp.open("peer")))["complete"]
    with pytest.raises(RequestError):
        await acp.reload(session)
    assert model_in_use(session) == C

    reply = await acp.full(session)

    assert reply["complete"]
    assert "controls.reload_session_model_removed" in {line["key"] for line in reply["report"]}
    assert model_in_use(session) == A
    edit_key(acp.settings, MODEL_POINTER_KEY, B)
    await acp.full(session)
    assert model_in_use(session) == B


@pytest.mark.parametrize(
    ("default", "alias"), [(C, C), (C, C.upper()), (A, C), (A, C.upper()), (A, A.upper()), (None, A.upper())]
)
async def test_removed_pin_cannot_be_reinterpreted_as_a_name_when_the_default_is_gone(
    acp: Acp, alias: str, default: str | None
) -> None:
    session = await acp.open("one")
    await acp.server.ext_method("profiles/models/write", {"profile": {"id": C, "name": "Chosen"}})
    await acp.server.ext_method("profiles/models/write", {"profile": {"id": A, "name": "Primary"}})
    await acp.server.ext_method("profiles/models/write", {"profile": {"id": B, "name": alias}})
    if default is not None:
        await acp.set_option(session, "model_profile", default)
    else:
        # A fresh ACP process loaded this ID from the saved settings.
        assert model_in_use(session) == A
        assert model_source(session) is Source.USER
    await acp.server.set_session_model(model_id=C, session_id=session.session_id)
    if default != C:
        await acp.server.ext_method("profiles/models/delete", {"id": A})
    await acp.server.ext_method("profiles/models/delete", {"id": C})

    for _ in range(2):
        with pytest.raises(RequestError):
            await acp.full(session)
        assert model_in_use(session) == C
        assert session.host.engine.session.model_profile_pinned
        assert B not in acp.builds.profiles

    # An independently selected default can still be a display name.
    if default != C:
        save_model(mock_model(A, "Primary"))
    edit_key(acp.settings, MODEL_POINTER_KEY, "Primary")
    assert (await acp.full(session))["complete"]
    assert model_in_use(session) == A
    assert not session.host.engine.session.model_profile_pinned


async def test_removing_a_pin_preserves_a_default_saved_by_display_name(acp: Acp) -> None:
    edit_key(acp.settings, MODEL_POINTER_KEY, A.upper())
    set_model_pointer(A.upper(), origin=SettingOrigin(layer=Source.USER, path=acp.settings))
    session = await acp.open("one")
    assert model_in_use(session) == A
    await acp.server.set_session_model(model_id=C, session_id=session.session_id)
    await acp.server.ext_method("profiles/models/delete", {"id": C})

    assert (await acp.full(session))["complete"]
    assert model_in_use(session) == A


@pytest.mark.parametrize(("key", "value"), [("model_profile", B), ("theme", "dark")])
@pytest.mark.parametrize("external", [False, True])
async def test_removed_pin_rejects_config_changes_before_persisting_them(
    acp: Acp, key: str, value: str, external: bool
) -> None:
    session = await acp.open("one")
    await acp.server.set_session_model(model_id=C, session_id=session.session_id)
    if external:
        (acp.settings.parent / "models" / f"{C}.yaml").unlink()
        save_model(mock_model(B, C.upper()))
    else:
        await acp.server.ext_method("profiles/models/delete", {"id": C})
        await acp.server.ext_method("profiles/models/write", {"profile": {"id": B, "name": C.upper()}})
    before = acp.settings.read_bytes()

    with pytest.raises(RequestError):
        await acp.set_option(session, key, value)

    assert acp.settings.read_bytes() == before
    assert get_model_pointer()[0] == A
    assert model_in_use(await acp.open("other")) == A
    assert model_in_use(session) == C
    assert session.host.engine.session.model_profile_pinned
    assert B not in acp.builds.profiles

    assert (await acp.full(session))["complete"]
    assert (await acp.set_option(session, key, value))["value"] == value


@pytest.mark.parametrize("alias", [None, C.upper()])
async def test_removed_pin_without_a_default_keeps_the_previous_runtime(acp: Acp, alias: str | None) -> None:
    session = await acp.open("one")
    await acp.server.set_session_model(model_id=C, session_id=session.session_id)
    assert persist({}, remove=(MODEL_POINTER_KEY,)).ok
    (acp.settings.parent / "models" / f"{C}.yaml").unlink()
    if alias is not None:
        save_model(mock_model(B, alias))
    with pytest.raises(RequestError):
        await acp.full(session)
    assert model_in_use(session) == C
    assert session.host.engine.session.model_profile_pinned


@pytest.mark.parametrize("pause_at_model", [False, True])
async def test_model_removed_by_peer_during_rebuild_cannot_transfer_its_pin_to_a_display_name(
    acp: Acp, pause_at_model: bool
) -> None:
    session = await acp.open("one")
    peer = await acp.open("peer")
    await acp.server.set_session_model(model_id=C, session_id=session.session_id)
    entered, release = asyncio.Event(), asyncio.Event()

    async def pause(event: ev.AgentLoadStarted | ev.AgentLoadProgress) -> None:
        if isinstance(event, ev.AgentLoadProgress) and event.phase != ev.AGENT_LOAD_PHASE_MODEL:
            return
        entered.set()
        await release.wait()

    await session.host.event_bus.subscribe(ev.AgentLoadProgress if pause_at_model else ev.AgentLoadStarted, pause)
    reload_task = asyncio.create_task(acp.reload(session))
    try:
        await wait_for(lambda: entered.is_set() or reload_task.done(), description="rebuilding the pinned session")
        assert entered.is_set()
        (acp.settings.parent / "models" / f"{C}.yaml").unlink()
        save_model(mock_model(B, C.upper()))
        assert (await acp.full(peer))["complete"]
    finally:
        release.set()
    with pytest.raises(RequestError):
        await reload_task
    assert model_in_use(session) == C
    assert B not in acp.builds.profiles
    assert (await acp.full(session))["complete"]
    assert model_in_use(session) == A


async def test_a_removed_model_gives_way_after_another_session_already_reloaded(acp: Acp) -> None:
    edit_key(acp.settings, MODEL_POINTER_KEY, C)
    one = await acp.open("one")
    two = await acp.open("two")
    await acp.server.set_session_model(model_id=C, session_id=two.session_id)
    assert model_in_use(one) == model_in_use(two) == C
    (acp.settings.parent / "models" / f"{C}.yaml").unlink()

    assert (await acp.full(one))["complete"]
    reply = await acp.full(two)

    assert reply["complete"]
    assert "controls.reload_session_model_removed" in {line["key"] for line in reply["report"]}
    assert model_in_use(one) == model_in_use(two) == A


async def test_a_removed_default_gives_way_in_a_session_whose_agent_binds_another_model(
    acp: Acp, servers: list[MCPServerConfig]
) -> None:
    edit_key(acp.settings, MODEL_POINTER_KEY, C)
    agent = make_agent(AGENT, model=B)
    agent.approval = ApprovalConfig(default="auto", overrides={})
    agent.tools.mcp = list(servers)
    save_agent(agent)
    one = await acp.open("one")
    await acp.full(one)
    two = await acp.open("two")
    assert (model_in_use(two), default_model(two)) == (B, C)
    (acp.settings.parent / "models" / f"{C}.yaml").unlink()

    await acp.full(one)
    reply = await acp.full(two)

    assert "controls.reload_model_fallback" in {line["key"] for line in reply["report"]}
    assert (model_in_use(two), default_model(two)) == (B, A)


async def test_a_default_that_fell_back_falls_back_again_when_its_stand_in_goes(acp: Acp) -> None:
    session = await acp.open("one")
    (acp.settings.parent / "models" / f"{A}.yaml").unlink()
    await acp.full(session)
    assert default_model(session) == B
    (acp.settings.parent / "models" / f"{B}.yaml").unlink()

    reply = await acp.full(session)

    assert reply["complete"]
    assert (default_model(session), model_in_use(session)) == (C, C)


async def test_a_model_the_user_chose_for_the_session_outlasts_a_full_reload(acp: Acp) -> None:
    session = await acp.open("one")
    await acp.server.set_session_model(model_id=C, session_id=session.session_id)
    edit_key(acp.settings, MODEL_POINTER_KEY, B)

    await acp.full(session)
    assert model_in_use(session) == C

    await acp.reload(session)
    assert model_in_use(session) == C
    assert session.host.engine.settings_handle.base.session_default_model is None


async def test_setting_the_default_model_option_is_followed_by_a_session_that_had_settled_on_another(acp: Acp) -> None:
    session = await acp.open("one")
    edit_key(acp.settings, MODEL_POINTER_KEY, B)
    await acp.full(session)
    assert model_in_use(session) == B

    await acp.set_option(session, "model_profile", C)

    assert model_in_use(session) == C
    assert get_model_pointer() == (C, SettingOrigin(layer=Source.PROCESS_RUNTIME))
    await acp.reload(session)
    assert model_in_use(session) == C


async def test_saving_a_named_default_uses_the_current_owner_after_an_external_rename(acp: Acp) -> None:
    session = await acp.open("one")
    await acp.server.ext_method("profiles/models/write", {"profile": {"id": B, "name": "Production"}})
    # A second editor moved the name while this ACP session stayed open.
    save_model(mock_model(B, "Development"))
    save_model(mock_model(C, "Production"))

    saved = await acp.set_option(session, "model_profile", "Production")

    assert saved["value"] == get_model_pointer()[0] == C
    assert session.host.engine.settings_handle.base.file_model == C
    assert model_in_use(session) == model_in_use(await acp.open("two")) == C


@pytest.mark.parametrize("reuse_name", [False, True])
async def test_saving_a_named_default_keeps_the_model_after_rename(acp: Acp, reuse_name: bool) -> None:
    session = await acp.open("one")
    await acp.server.ext_method("profiles/models/write", {"profile": {"id": B, "name": "Project model"}})
    saved = await acp.set_option(session, "model_profile", "Project model")
    assert model_in_use(session) == B

    await acp.server.ext_method("profiles/models/write", {"profile": {"id": B, "name": "Renamed"}})
    if reuse_name:
        await acp.server.ext_method("profiles/models/write", {"profile": {"id": C, "name": "Project model"}})
    await acp.set_option(session, "rollback_snapshots_keep", "9")

    assert model_in_use(session) == B
    assert model_in_use(await acp.open("two")) == B
    assert saved["value"] == get_model_pointer()[0] == B
    assert session.host.engine.settings_handle.base.file_model == B


async def test_a_new_session_keeps_a_process_wide_choice_and_a_pointer_it_cannot_check(acp: Acp) -> None:
    set_model_pointer(C, origin=SettingOrigin(layer=Source.PROCESS_RUNTIME))
    edit_key(acp.settings, MODEL_POINTER_KEY, B)
    assert model_in_use(await acp.open("chosen")) == C

    set_model_pointer(A, origin=SettingOrigin(layer=Source.USER, path=acp.settings))
    acp.settings.write_text("{: not yaml", encoding="utf-8")
    assert model_in_use(await acp.open("unreadable")) == A


@pytest.mark.parametrize("servers", ["stdio"], indirect=True)
async def test_a_failed_full_reload_commits_nothing_and_leaves_the_other_session_working(acp: Acp, state: Path) -> None:
    session = await acp.open("one")
    other = await acp.open("other")
    (session_pid, other_pid) = starts(state)
    base = session.host.engine.settings_handle.base
    runtime = session.host.engine.current.loaded
    pointer = get_model_pointer()

    edit_key(acp.settings, MODEL_POINTER_KEY, B)
    acp.builds.failing.add(B)
    with pytest.raises(RequestError):
        await acp.full(session)

    assert session.host.engine.settings_handle.base is base
    assert session.host.engine.current.loaded is runtime
    assert model_in_use(session) == A
    assert get_model_pointer() == pointer
    await acp.use_tool(session, "kept")
    assert calls(state)[-1] == f"{session_pid} kept"
    await acp.use_tool(other, "other-after-failure")
    assert calls(state)[-1] == f"{other_pid} other-after-failure"

    # The failure left no selection behind to follow, and the next one starts clean.
    await acp.reload(session)
    assert model_in_use(session) == A
    acp.builds.failing.clear()
    assert (await acp.full(session))["complete"]
    assert model_in_use(session) == B


@pytest.mark.parametrize("servers", ["stdio"], indirect=True)
async def test_an_unreadable_file_fails_a_full_reload_but_not_an_ordinary_one(acp: Acp, state: Path) -> None:
    session = await acp.open("one")
    acp.settings.write_text("{: not yaml", encoding="utf-8")

    with pytest.raises(RequestError):
        await acp.full(session)

    assert len(starts(state)) == 1
    assert model_in_use(session) == A
    assert await acp.reload(session) == {}


@dataclass
class Budget:
    """A full reload's real deadlines, which the test expires once the request is where it wants it."""

    deadlines: list[asyncio.Timeout] = field(default_factory=list)

    def expire(self) -> None:
        self.deadlines[-1].reschedule(asyncio.get_running_loop().time())

    async def expire_once_stalled(self, request: asyncio.Task[Any]) -> None:
        await wait_for(
            lambda: self.deadlines or request.done(),
            timeout=ENGINE_TURN_TIMEOUT,
            description="the request started its deadline",
        )
        assert not await wait_until(request.done, timeout=0.2)
        self.expire()


@pytest.fixture
def budget(monkeypatch: pytest.MonkeyPatch) -> Budget:
    budget = Budget()

    def recorded(when: float | None) -> asyncio.Timeout:
        budget.deadlines.append(asyncio.timeout_at(when))
        return budget.deadlines[-1]

    shadow = ModuleType("asyncio")
    vars(shadow).update(vars(asyncio))
    vars(shadow)["timeout_at"] = recorded
    monkeypatch.setattr(session_manager_module, "asyncio", shadow)
    return budget


async def expect_timed_out(request: Awaitable[dict[str, Any]]) -> None:
    with pytest.raises(RequestError) as caught:
        await asyncio.wait_for(request, ENGINE_TURN_TIMEOUT)
    assert "Timed out" in str(caught.value.data)
    assert "Nothing was changed" in str(caught.value.data)


@pytest.mark.parametrize("servers", ["stdio"], indirect=True)
async def test_the_budget_counts_the_wait_for_the_sessions_lock(acp: Acp, state: Path, budget: Budget) -> None:
    session = await acp.open("one")

    async with session.mutation_lock:
        request = asyncio.create_task(acp.full(session))
        await budget.expire_once_stalled(request)
        await expect_timed_out(request)

    assert len(starts(state)) == 1
    assert (await acp.full(session))["complete"]


async def test_the_budget_counts_a_turn_being_finished_and_never_cancels_it(
    acp: Acp, monkeypatch: pytest.MonkeyPatch, budget: Budget
) -> None:
    session = await acp.open("one")
    store = acp.manager.state_store
    real_save = store.save_session
    hold = Hold()

    async def held_save(*args: Any, **kwargs: Any) -> Any:
        await hold.pass_through()
        return await real_save(*args, **kwargs)

    monkeypatch.setattr(store, "save_session", held_save)
    turn = asyncio.create_task(acp.server.prompt([text_block("hello")], session_id=session.session_id))
    await wait_for(hold.entered.is_set, timeout=ENGINE_TURN_TIMEOUT, description="the turn is saving")

    try:
        request = asyncio.create_task(acp.full(session))
        await budget.expire_once_stalled(request)
        await expect_timed_out(request)

        assert not turn.done()
        assert not session.mutation_lock.locked()
    finally:
        hold.release()
    response = await asyncio.wait_for(turn, ENGINE_TURN_TIMEOUT)
    assert response.stop_reason == "end_turn"
    assert (await acp.full(session))["complete"]


@pytest.mark.parametrize("servers", ["stdio"], indirect=True)
async def test_the_budget_counts_a_connection_and_closes_what_it_opened(acp: Acp, state: Path, budget: Budget) -> None:
    session = await acp.open("one")
    (old_pid,) = starts(state)
    flag(state, "hold")

    request = asyncio.create_task(acp.full(session))
    await wait_for(
        lambda: len(starts(state)) == 2 or request.done(),
        timeout=ENGINE_TURN_TIMEOUT,
        description="the reconnect started its process",
    )
    assert not request.done()
    candidate = psutil.Process(starts(state)[1])
    budget.expire()
    await expect_timed_out(request)

    assert not session.mutation_lock.locked()
    assert not session.host.engine._loader._mcp_cache.refreshing
    (state / "hold").unlink()
    await wait_for(lambda: not candidate.is_running(), timeout=ENGINE_TURN_TIMEOUT, description="the candidate closed")
    await acp.use_tool(session, "old-connection")
    assert calls(state)[-1] == f"{old_pid} old-connection"


async def test_the_budget_counts_the_completion_event_and_the_reply_says_what_was_installed(
    acp: Acp, budget: Budget
) -> None:
    session = await acp.open("one")
    edit_key(acp.settings, MODEL_POINTER_KEY, B)
    hold = Hold()
    bus = session.host.event_bus

    async def held(_event: ev.SettingsReloaded) -> None:
        await hold.pass_through()

    await bus.subscribe(ev.SettingsReloaded, held)
    request = asyncio.create_task(acp.full(session))
    try:
        await wait_for(
            lambda: hold.entered.is_set() or request.done(),
            timeout=ENGINE_TURN_TIMEOUT,
            description="the completion event was published",
        )
        assert not request.done()
        budget.expire()
        reply = await asyncio.wait_for(request, ENGINE_TURN_TIMEOUT)
    finally:
        hold.release()
        await bus.unsubscribe(ev.SettingsReloaded, held)

    assert (reply["installed"], reply["complete"]) == (True, False)
    assert "Timed out" in reply["detail"]
    assert reply["report"] == []
    assert model_in_use(session) == B
    assert not session.mutation_lock.locked()
    assert (await acp.full(session))["complete"]


async def test_the_budget_counts_refreshing_the_defaults_after_the_install(acp: Acp, budget: Budget) -> None:
    session = await acp.open("one")
    edit_key(acp.settings, MODEL_POINTER_KEY, B)
    locked, unlock = threading.Event(), threading.Event()

    def another_writer() -> None:
        with acp.manager._defaults._lock:
            locked.set()
            unlock.wait()

    writer = threading.Thread(target=another_writer)
    writer.start()
    try:
        await wait_for(locked.is_set, timeout=ENGINE_TURN_TIMEOUT, description="the other writer holds the lock")
        request = asyncio.create_task(acp.full(session))
        await wait_for(
            lambda: len(budget.deadlines) == 2 or request.done(),
            timeout=ENGINE_TURN_TIMEOUT,
            description="the reload was installed and went on to the defaults",
        )
        assert not request.done()
        assert not session.mutation_lock.locked()
        budget.expire()
        reply = await asyncio.wait_for(request, ENGINE_TURN_TIMEOUT)
    finally:
        unlock.set()
        await asyncio.to_thread(writer.join)

    assert reply["complete"]
    assert model_in_use(session) == B


async def test_a_failure_after_the_install_answers_what_was_installed(acp: Acp) -> None:
    session = await acp.open("one")
    edit_key(acp.settings, MODEL_POINTER_KEY, B)
    bus = session.host.event_bus

    async def later_step_fails(_event: ev.SettingsReloaded) -> None:
        await bus.publish(ev.Error(session_id=session.host.session_id, message="A later step failed."))

    await bus.subscribe(ev.SettingsReloaded, later_step_fails)
    try:
        reply = await acp.full(session)
    finally:
        await bus.unsubscribe(ev.SettingsReloaded, later_step_fails)

    assert (reply["installed"], reply["complete"]) == (True, False)
    assert reply["detail"] == "A later step failed."
    assert model_in_use(session) == B


async def test_reload_settings_keeps_the_shared_registry_until_a_renamed_child_is_readable(acp: Acp) -> None:
    from chrys.service.profiles.agents.schema import AgentProfile, SubAgentRef, SubAgentsConfig

    session = await acp.open("one")
    registry = acp.manager._agent_registry
    directory = registry.directory

    def write_parent(target: str) -> None:
        agents = SubAgentsConfig(agents=[SubAgentRef(profile=target, tool_name="delegate")])
        save_agent(AgentProfile(name="Alpha", id="c0ffee000001", sub_agents=agents), target_dir=directory)

    write_parent("Child")
    path = save_agent(AgentProfile(name="Child", id="c0ffee000002"), target_dir=directory)
    registry.load_user_profiles(directory)
    before = registry.snapshot()
    before_build = session.host.engine.current.loaded
    path.unlink()
    write_parent("Helper")
    (directory / "Helper.yaml").write_text("name: [", encoding="utf-8")
    with pytest.raises(RequestError, match=r"Helper\.yaml"):
        await acp.reload(session)
    assert registry.snapshot() == before and session.host.engine.current.loaded is before_build

    save_agent(AgentProfile(name="Helper", id="c0ffee000002"), target_dir=directory)
    await acp.reload(session)
    assert session.host.engine.current.loaded is not before_build
    assert registry.get("Alpha").sub_agents.agents[0].profile == "Helper"
    assert registry.get("Child") is None and registry.get("Helper").id == "c0ffee000002"


async def test_sdk_ordinary_reload_reads_edited_profiles(acp: Acp) -> None:
    host = (await acp.open("one")).host
    original = host.engine.agent_profile
    save_agent(replace(original, instructions="Edited outside the session."))
    receipt = await host.session_settings.apply(ev.SettingsReload())
    assert receipt.applied and receipt.refreshed_agent == (original.name, original.id)
    assert host.engine.current.manifest.profile_instructions == "Edited outside the session."


async def test_cancelled_input_listener_does_not_release_an_active_turn(acp: Acp) -> None:
    host = (await acp.open("one")).host
    acp.model.scripted = [MockResponse(text="First"), MockResponse(text="Second")]

    async def listener(_event: ev.UserMessage) -> None:
        dependency = asyncio.get_running_loop().create_future()
        dependency.cancel()
        await dependency

    await host.event_bus.subscribe(ev.UserMessage, listener)
    try:
        first = await host.turns.prompt("first")
    finally:
        await host.event_bus.unsubscribe(ev.UserMessage, listener)
    assert first.final_text == "First"
    assert not host.engine.is_turn_lifecycle_active
    assert (await host.turns.prompt("second")).final_text == "Second"
    assert acp.model.call_count == 2


async def test_sdk_settings_bind_manual_reload_to_the_current_session(acp: Acp) -> None:
    session = await acp.open("one")
    other = await acp.open("two")
    pointer = get_model_pointer()
    edit_key(acp.settings, MODEL_POINTER_KEY, B)
    controls = session.host.session_settings
    command = ev.SettingsReload(manual=True)
    receipt = await controls.apply(command)
    assert isinstance(receipt.result, ev.SettingsReloaded)
    assert receipt.result.session_id == session.session_id
    assert receipt.applied and not command.applied
    assert model_in_use(session) == B
    await acp.reload(other)
    assert model_in_use(other) == A
    assert get_model_pointer() == pointer
    with pytest.raises(ValueError, match="session"):
        await controls.apply(ev.SettingsReload(session_id="other"))


@pytest.mark.parametrize("retry", [False, True])
async def test_stop_while_waiting_for_model_load_does_not_start_a_prompt(acp: Acp, monkeypatch, retry: bool) -> None:
    session = await acp.open("one")
    host = session.host
    if retry:
        acp.model.failures.append(ValueError("first attempt failed"))
        assert (await host.turns.prompt("first")).kind == "error"
    calls = acp.model.call_count
    loading, release, waiting = asyncio.Event(), asyncio.Event(), asyncio.Event()
    idle = host.engine.permits.wait_for_agent_load_idle

    async def observe_gate() -> None:
        waiting.set()
        await idle()

    async def pause(_event: ev.AgentLoadStarted) -> None:
        loading.set()
        await release.wait()

    await host.event_bus.subscribe(ev.AgentLoadStarted, pause)
    async with asyncio.TaskGroup() as tasks:
        switch = tasks.create_task(host.session_settings.apply(ev.SetModelProfile(profile_id=B)))
        try:
            await wait_for(lambda: loading.is_set() or switch.done(), description="model switch in progress")
            assert loading.is_set()
            monkeypatch.setattr(host.engine.permits, "wait_for_agent_load_idle", observe_gate)
            prompt = tasks.create_task(host.turns.retry() if retry else host.turns.prompt("do not execute"))
            await wait_for(lambda: waiting.is_set() or prompt.done(), description="prompt waiting for model")
            assert waiting.is_set() and not prompt.done()
            await host.turns.cancel()
        finally:
            release.set()
    assert switch.result().applied
    assert prompt.result().kind == "cancelled"
    assert acp.model.call_count == calls


async def test_denied_settings_request_does_not_fail_the_running_prompt(acp: Acp) -> None:
    session = await acp.open("one")
    hold = acp.model.hold = Hold()
    async with asyncio.TaskGroup() as tasks:
        prompt = tasks.create_task(acp.server.prompt([text_block("hello")], session_id=session.session_id))
        try:
            await wait_for(
                lambda: hold.entered.is_set() or prompt.done(),
                timeout=ENGINE_TURN_TIMEOUT,
                description="model processing the prompt",
            )
            assert hold.entered.is_set()
            with pytest.raises(RequestError):
                await acp.full(session)
        finally:
            hold.release()
    assert prompt.result().stop_reason == "end_turn"
    assert acp.model.call_count == 1


@pytest.mark.parametrize("child_task", [False, True])
async def test_turn_observer_cannot_wait_for_its_own_rebuild(acp: Acp, child_task: bool) -> None:
    session = await acp.open("one")
    host = session.host
    receipts = []

    async def observe(event: ev.Event) -> None:
        if isinstance(event, ev.TurnStarted):
            change = host.session_settings.apply(ev.SetModelProfile(profile_id=B))
            receipts.append((await asyncio.gather(change))[0] if child_task else await change)

    async with asyncio.timeout(ENGINE_TURN_TIMEOUT):
        outcome = await host.turns.prompt("hello", on_event=observe)
    assert outcome.kind == "end_turn"
    (receipt,) = receipts
    assert not receipt.applied and receipt.result.code == "runtime_mutation_busy"
    assert model_in_use(session) == A
    assert (await host.session_settings.apply(ev.SetModelProfile(profile_id=B))).applied


@pytest.mark.parametrize("observer", [ev.Error, ev.SessionReady, ev.TurnStarted, "stream", "after-session-change"])
async def test_observer_cannot_change_chat_model_or_default(acp: Acp, observer: type[ev.Event] | str) -> None:
    from chrys.kernel import Content
    from chrys.sdk import EventSubscription, SessionEvents, TurnInputs, pick_chat_model
    from tests.support.images import image_bytes

    session = await acp.open("one")
    host = session.host
    managed_id = "acme/review:model/fast@origin"
    host.engine.model_registry.managed[managed_id] = mock_model(managed_id, "Fast")
    before = acp.settings.read_bytes()
    results = []

    async def observe(event: ev.Event) -> None:
        if isinstance(observer, str) and not isinstance(event, ev.TurnStarted):
            return
        if isinstance(event, ev.Error):
            assert event.code == "vision_unsupported"
        if observer == "after-session-change":
            await host.engine.wait_for_run_task()
            await host.transitions.apply(ev.SessionNew())
            assert host.session_id != event.session_id
        for target in (B, managed_id):
            results.append(await pick_chat_model(host.engine, target))

    async with asyncio.timeout(ENGINE_TURN_TIMEOUT):
        if isinstance(observer, str):
            assert (await host.turns.prompt("hello", on_event=observe)).kind == "end_turn"
        else:
            events = SessionEvents(host.event_bus)
            await events.observe(EventSubscription(observer, observe))
            try:
                if observer is ev.Error:
                    image = Content.from_data(image_bytes(), "image/png")
                    command = ev.UserMessage(text="describe", prepared_contents=["describe", image])
                    assert (await TurnInputs(host.event_bus).submit(command)).status == "refused"
                elif observer is ev.SessionReady:
                    result = await host.transitions.apply(ev.SessionNew())
                    assert result is not None and result.committed and result.error is None
                else:
                    assert (await host.turns.prompt("hello")).kind == "end_turn"
            finally:
                await events.close()
    assert results == [None, None]
    assert model_in_use(session) == get_model_pointer()[0] == A
    assert acp.settings.read_bytes() == before
    assert not host.event_bus.in_stream_callback()
    assert (await pick_chat_model(host.engine, B)) is not None
    assert model_in_use(session) == B


async def test_model_pick_during_shutdown_leaves_the_default_unchanged(
    acp: Acp, monkeypatch: pytest.MonkeyPatch
) -> None:
    from chrys.sdk import pick_chat_model

    host = (await acp.open("one")).host
    assert (await host.turns.prompt("hello")).kind == "end_turn"
    before = acp.settings.read_bytes()
    store = acp.manager.state_store
    save = store.save_session
    picks = []

    async def final_save(*args: Any, **kwargs: Any) -> Any:
        picks.append(await pick_chat_model(host.engine, B))
        return await save(*args, **kwargs)

    monkeypatch.setattr(store, "save_session", final_save)
    async with asyncio.timeout(ENGINE_TURN_TIMEOUT):
        await host.shutdown()
    assert picks == [None]
    assert get_model_pointer()[0] == A
    assert acp.settings.read_bytes() == before


async def test_legacy_reader_cannot_await_its_own_rebuild(acp: Acp) -> None:
    session = await acp.open("one")
    host = session.host
    receipts = []
    async for event in host.iter_turn_events("hello"):
        if isinstance(event, ev.TurnStarted):
            change = host.session_settings.apply(ev.SetModelProfile(profile_id=B))
            receipts.extend(await asyncio.gather(change))
    (receipt,) = receipts
    assert not receipt.applied and receipt.result.code == "runtime_mutation_busy"
    assert model_in_use(session) == A


async def test_stale_settings_binding_cannot_change_the_active_session(acp: Acp) -> None:
    from chrys.sdk import SessionSettings

    session = await acp.open("one")
    stale = SessionSettings(session.host.event_bus, session_id="another-session")
    for command in (ev.SetModelProfile(profile_id=B), ev.AgentProfileSwitch(profile_name=AGENT), ev.SettingsReload()):
        receipt = await stale.apply(command)
        assert not receipt.applied and receipt.result.code == "runtime_mutation_session_changed"
    assert model_in_use(session) == A


async def test_turn_observer_cannot_wait_for_rollback_quiescence(acp: Acp) -> None:
    host = (await acp.open("one")).host
    await host.turns.prompt("first")
    preview = await host.rollbacks.preview(0)
    seen = []

    async def observe(event: ev.Event) -> None:
        if isinstance(event, ev.TurnStarted):
            with pytest.raises(RuntimeError, match="turn to finish"):
                await host.rollbacks.preview(0)
            with pytest.raises(RuntimeError, match="turn to finish"):
                await asyncio.gather(host.rollbacks.commit(preview))
            seen.append(event.turn_number)

    assert (await host.turns.prompt("second", on_event=observe)).kind == "end_turn"
    assert seen == [2]
    assert (await host.rollbacks.preview(1)).target_turn == 1


async def test_missing_model_is_refused_before_pinning_in_both_clients(acp: Acp) -> None:
    session = await acp.open("one")
    host = session.host
    before = host.engine.settings_handle.base
    with pytest.raises(RequestError):
        await acp.server.set_session_model(model_id="deleted-model", session_id=session.session_id)
    receipt = await host.session_settings.apply(ev.SetModelProfile(profile_id="deleted-model"))
    assert not receipt.applied and receipt.result.code == "model_profile_not_found"
    assert host.engine.settings_handle.base is before
    assert model_in_use(session) == A


async def test_rollback_waits_for_the_last_prompt_event_to_be_consumed(acp: Acp) -> None:
    host = (await acp.open("one")).host
    await host.turns.prompt("first")
    prior = await host.rollbacks.preview(0)
    hold = Hold()

    async def observe(event: ev.Event) -> None:
        if isinstance(event, ev.TurnStarted):
            await hold.pass_through()

    async with asyncio.TaskGroup() as tasks:
        prompt = tasks.create_task(host.turns.prompt("second", on_event=observe))
        try:
            await wait_for(lambda: hold.entered.is_set() or prompt.done(), description="observer rendering turn")
            assert hold.entered.is_set()
            await host.engine.wait_for_run_task()
            assert not host.engine.execution_busy()
            with pytest.raises(RuntimeError, match="turn to finish"):
                await host.rollbacks.preview(1)
            with pytest.raises(RuntimeError, match="turn to finish"):
                await host.rollbacks.commit(prior)
        finally:
            hold.release()
    assert prompt.result().kind == "end_turn"
    assert (await host.rollbacks.preview(1)).target_turn == 1


@pytest.mark.parametrize("route", ["sdk", "preview", "legacy"])
async def test_rollback_restores_the_workspace_for_subsequent_commands(acp: Acp, route: str) -> None:
    session = await acp.open("original")
    sid = session.session_id
    original = session.cwd
    for text in ("one", "two"):
        await acp.server.prompt([text_block(text)], session_id=sid)
    moved = acp.home / "moved"
    moved.mkdir()
    await acp.server.ext_method("session/set_workspace", {"sessionId": sid, "primaryCwd": str(moved)})
    assert session.cwd == str(moved.resolve())
    args = {"sessionId": sid, "targetTurn": 1}
    if route == "sdk":
        rollbacks = session.host.rollbacks
        assert (await rollbacks.commit(await rollbacks.preview(1))).committed
    elif route == "preview":
        preview = await acp.server.ext_method("session/preview_rollback", args)
        receipt = await acp.server.ext_method("session/commit_rollback", {**args, "previewId": preview["previewId"]})
        assert receipt["synchronized"]
    else:
        await acp.server.ext_method("session/rollback", args)
    assert session.host.engine.workspace_primary_cwd == original
    assert session.cwd == original
    assert session.host.workflow_catalog.workdir == Path(original)
    await acp.server.prompt([text_block("/workspace new TestWorkspace")], session_id=sid)
    created = next(
        w for w in acp.manager.state_store.workspace_registry.snapshot().workspaces if w.name == "TestWorkspace"
    )
    assert created.primary_cwd == original


async def test_incomplete_models_are_editable_but_not_offered_for_selection(acp: Acp) -> None:
    from chrys.service.profiles.models.schema import ModelProfile

    save_model(ModelProfile(id="draft", name="Profile 1"))
    session = await acp.open("one")
    await acp.reload(session)
    profiles = await acp.server.ext_method("profiles/models/list", {})
    assert "draft" in {row["id"] for row in profiles["models"]}
    available = acp.server._session_model_state(session.session_id).available_models
    assert {item.model_id for item in available} == {A, B, C}
