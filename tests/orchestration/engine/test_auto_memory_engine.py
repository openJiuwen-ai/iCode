# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Main-engine requests for Auto Memory: reminder cadence, resets, rebuild withdrawal and approvals."""

from __future__ import annotations

from pathlib import Path
from typing import Any
from unittest.mock import create_autospec

import pytest

import chrys.orchestration.engine.build.builder as builder_module
import chrys.service.context.auto_memory as auto_memory_module
from chrys.foundation.auto_memory_paths import auto_memory_global_dir, auto_memory_index_path, auto_memory_project_dir
from chrys.foundation.config.process_env import freeze_process_env
from chrys.foundation.config.settings import Settings
from chrys.foundation.config.settings_store import persist
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import ApprovalRequest, ApprovalResponse, SettingsReload, UserInject, UserMessage
from chrys.foundation.models.workspace import Workspace
from chrys.service.agent_middleware.system_reminder import AUTO_MEMORY_GENTLE_REMINDER, AUTO_MEMORY_REMINDER_TURNS
from chrys.service.llm.mock import MockChatClient, MockResponse
from chrys.service.profiles.agents.registry import AgentProfileRegistry
from chrys.service.profiles.agents.schema import (
    AgentProfile,
    ApprovalConfig,
    CompactionConfig,
    ModelConfig,
    SkillsConfig,
    ToolsConfig,
)
from chrys.service.profiles.models.registry import ModelProfileRegistry
from chrys.service.profiles.models.schema import ModelProfile
from chrys.service.state.store import JsonFileStateStore
from tests.support.engines import AgentEngineFactory
from tests.support.secure_files import plant_owner_only_bytes
from tests.support.waiting import (
    ENGINE_TEST_WAIT_TIMEOUT,
    await_run_task_chain,
    with_wait_deadline,
)


def _write_memory(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        path.unlink()
    plant_owner_only_bytes(path, text.encode("utf-8"))


def _profile(*, approval: str = "require", tools: list[str] | None = None) -> AgentProfile:
    return AgentProfile(
        name="AutoMemory",
        instructions="Use tools.",
        model=ModelConfig(profile_id="mock-profile"),
        tools=ToolsConfig(builtins=tools or ["filesystem.read", "filesystem.write"]),
        skills=SkillsConfig(auto_load_user_agents_skills=False, auto_load_cwd_agents_skills=False),
        approval=ApprovalConfig(
            default=approval,
            overrides={"filesystem.write": "skip"} if approval == "skip" else {"filesystem.write": "require"},
        ),
        compaction=CompactionConfig(enabled=False),
    )


def _settings(*, memory_enabled: bool = True) -> Settings:
    return Settings(
        model_profile="mock-profile",
        workspace_change_notice=False,
        mutation_coordination=False,
        memory_enabled=memory_enabled,
    )


def _models() -> ModelProfileRegistry:
    models = ModelProfileRegistry()
    models.register(ModelProfile(id="mock-profile", name="mock", provider="mock", model_id="mock", stream=False))
    return models


def _responses_models(*, store: bool) -> ModelProfileRegistry:
    models = ModelProfileRegistry()
    models.register(
        ModelProfile(
            id="mock-profile",
            name="mock",
            provider="openai",
            api_style="responses",
            model_id="test",
            base_url="https://example.invalid/v1",
            chat_options='{"store":true}' if store else '{"store":false}',
            stream=False,
        )
    )
    return models


def _message_text(message: Any) -> str:
    return "\n".join(content.text for content in message.contents if content.type == "text" and content.text)


def _last_user_text(messages: Any) -> str:
    user = [message for message in messages if message.role == "user"]
    return _message_text(user[-1])


def _all_request_text(messages: Any) -> str:
    return "\n".join(_message_text(message) for message in messages)


def _tool_result_text(messages: Any) -> str:
    parts: list[str] = []
    for message in messages:
        for content in message.contents:
            if content.type == "function_result" and isinstance(content.result, str):
                parts.append(content.result)
    return "\n".join(parts)


async def _turn(engine: Any, client: MockChatClient, text: str) -> str:
    before = len(client.call_history)
    await engine.event_bus.publish(UserMessage(text=text), raise_handler_errors=True)
    await await_run_task_chain(engine, turn_state=engine.turns.turn_state, expect_installed=True)
    assert len(client.call_history) > before
    return _last_user_text(client.call_history[before][0])


def _write_response(call_id: str, path: Path, content: str) -> MockResponse:
    return MockResponse(
        tool_calls=[("write_file", call_id, {"path": str(path), "content": content, "overwrite": True})]
    )


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_real_requests_show_writable_gentle_reminder_once_on_turn_eleven(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_engine: AgentEngineFactory
) -> None:
    freeze_process_env()
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    memory = auto_memory_index_path(auto_memory_global_dir())
    _write_memory(memory, "Global preference\n")
    client = MockChatClient(responses=[MockResponse(text=f"reply {index}") for index in range(12)])
    monkeypatch.setattr(
        builder_module, "create_client", create_autospec(builder_module.create_client, return_value=client)
    )
    profile = _profile()
    engine = agent_engine(
        EventBus(),
        settings=_settings(),
        model_registry=_models(),
        agent_registry=_agent_registry(profile),
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )
    await engine.start(profile, workspace=Workspace.from_cwd(str(workspace)))

    requests = [await _turn(engine, client, f"turn {index}") for index in range(1, 13)]

    assert "# Auto memory" in requests[0]
    assert "Global preference" in requests[0]
    for index, request in enumerate(requests, start=1):
        assert (AUTO_MEMORY_GENTLE_REMINDER in request) is (index == 11), f"turn {index}"


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
@pytest.mark.parametrize("tool_name", ["read_file", "write_file"])
async def test_real_read_or_write_memory_hit_resets_the_reminder_streak(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    agent_engine: AgentEngineFactory,
    tool_name: str,
) -> None:
    freeze_process_env()
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    memory = auto_memory_index_path(auto_memory_global_dir())
    _write_memory(memory, "Global preference\n- [topic](topic.md)\n")
    topic = auto_memory_global_dir() / "topic.md"
    _write_memory(topic, "UNIQUE_TOPIC_SECRET\n")
    args: dict[str, Any] = {"path": str(topic if tool_name == "read_file" else memory)}
    if tool_name == "write_file":
        args.update(content="Updated preference\n", overwrite=True)
    responses = [MockResponse(text=f"plain {index}") for index in range(5)]
    responses.extend(
        [
            MockResponse(tool_calls=[(tool_name, "memory-hit", args)]),
            MockResponse(text="used memory"),
            *[MockResponse(text=f"after {index}") for index in range(10)],
        ]
    )
    responses.append(MockResponse(text="reminded turn"))
    client = MockChatClient(responses=responses)
    monkeypatch.setattr(
        builder_module, "create_client", create_autospec(builder_module.create_client, return_value=client)
    )
    profile = _profile(approval="skip")
    engine = agent_engine(
        EventBus(),
        settings=_settings(),
        model_registry=_models(),
        agent_registry=_agent_registry(profile),
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )
    await engine.start(profile, workspace=Workspace.from_cwd(str(workspace)))

    async def approve(event: ApprovalRequest) -> None:
        await engine.event_bus.publish(ApprovalResponse(request_id=event.request_id, approved=True))

    await engine.event_bus.subscribe(ApprovalRequest, approve)
    requests: list[str] = []
    try:
        for index in range(1, 18):
            before = len(client.call_history)
            text = await _turn(engine, client, f"turn {index}")
            requests.append(text)
            if index == 6:
                if tool_name == "write_file":
                    assert memory.read_text(encoding="utf-8") == "Updated preference\n"
                else:
                    first_request = client.call_history[before][0]
                    tool_followup = client.call_history[before + 1][0]
                    assert "UNIQUE_TOPIC_SECRET" not in _all_request_text(first_request)
                    assert "UNIQUE_TOPIC_SECRET" in _tool_result_text(tool_followup)
    finally:
        await engine.event_bus.unsubscribe(ApprovalRequest, approve)

    for index, request in enumerate(requests[:16], start=1):
        assert AUTO_MEMORY_GENTLE_REMINDER not in request, f"turn {index}"
    assert AUTO_MEMORY_GENTLE_REMINDER in requests[16]
    if tool_name == "write_file":
        assert memory.read_text(encoding="utf-8") == "Updated preference\n"
    else:
        assert memory.read_text(encoding="utf-8") == "Global preference\n- [topic](topic.md)\n"
        assert topic.read_text(encoding="utf-8") == "UNIQUE_TOPIC_SECRET\n"


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_real_rebuild_withdraws_old_memory_body_and_changes_fingerprint(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_engine: AgentEngineFactory
) -> None:
    freeze_process_env()
    persist({"memory.enabled": True})
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    memory = auto_memory_index_path(auto_memory_global_dir())
    _write_memory(memory, "Old memory body\n")
    client = MockChatClient(responses=[MockResponse(text="before reload"), MockResponse(text="after reload")])
    monkeypatch.setattr(
        builder_module, "create_client", create_autospec(builder_module.create_client, return_value=client)
    )
    profile = _profile()
    engine = agent_engine(
        EventBus(),
        settings=_settings(),
        model_registry=_models(),
        agent_registry=_agent_registry(profile),
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )
    engine.pin_model_profile()
    await engine.start(profile, workspace=Workspace.from_cwd(str(workspace)))
    loaded_before = engine.current.require_loaded()
    fingerprint_before = engine.current.manifest.agent_profile_fingerprint

    before_request = await _turn(engine, client, "remember this")
    assert "Old memory body" in before_request

    _write_memory(memory, "New memory body\n")
    await engine.event_bus.publish(SettingsReload(), raise_handler_errors=True)

    loaded_after = engine.current.require_loaded()
    assert loaded_after is not loaded_before
    assert engine.current.manifest.agent_profile_fingerprint != fingerprint_before
    assert engine.settings.memory_enabled is True

    before = len(client.call_history)
    await engine.event_bus.publish(UserMessage(text="use refreshed memory"), raise_handler_errors=True)
    await await_run_task_chain(engine, turn_state=engine.turns.turn_state, expect_installed=True)
    messages = client.call_history[before][0]
    assert "Old memory body" not in _all_request_text(messages)
    refreshed = _last_user_text(messages)
    assert "These memory files replace all previously provided memory files." in refreshed
    assert "# Auto memory" in refreshed
    assert "New memory body" in refreshed


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_real_ordinary_write_file_denial_and_approval_landing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_engine: AgentEngineFactory
) -> None:
    freeze_process_env()
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    memory = auto_memory_index_path(auto_memory_global_dir())
    _write_memory(memory, "Global preference\n")
    target = workspace / "code.py"
    client = MockChatClient(
        responses=[
            _write_response("denied-write", target, "denied\n"),
            MockResponse(text="denied"),
            _write_response("approved-write", target, "approved\n"),
            MockResponse(text="approved"),
        ]
    )
    monkeypatch.setattr(
        builder_module, "create_client", create_autospec(builder_module.create_client, return_value=client)
    )
    profile = _profile(approval="require", tools=["filesystem.read", "filesystem.write"])
    engine = agent_engine(
        EventBus(),
        settings=_settings(),
        model_registry=_models(),
        agent_registry=_agent_registry(profile),
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )
    await engine.start(profile, workspace=Workspace.from_cwd(str(workspace)))
    requests: list[ApprovalRequest] = []

    async def decide(event: ApprovalRequest) -> None:
        requests.append(event)
        await engine.event_bus.publish(ApprovalResponse(request_id=event.request_id, approved=len(requests) == 2))

    await engine.event_bus.subscribe(ApprovalRequest, decide)
    try:
        await _turn(engine, client, "write once")
        assert not target.exists()
        await _turn(engine, client, "write again")
    finally:
        await engine.event_bus.unsubscribe(ApprovalRequest, decide)

    assert [event.tool_name for event in requests] == ["write_file", "write_file"]
    assert [event.tool_kind for event in requests] == ["filesystem.write", "filesystem.write"]
    assert [event.args.get("path") for event in requests] == [str(target), str(target)]
    assert target.read_text(encoding="utf-8") == "approved\n"
    assert memory.read_text(encoding="utf-8") == "Global preference\n"


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_real_memory_write_denial_with_read_write_tools_keeps_original_bytes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_engine: AgentEngineFactory
) -> None:
    freeze_process_env()
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    memory = auto_memory_index_path(auto_memory_global_dir())
    _write_memory(memory, "Original memory\n")
    client = MockChatClient(
        responses=[
            _write_response("denied-memory-write", memory, "Denied update\n"),
            MockResponse(text="denied"),
        ]
    )
    monkeypatch.setattr(
        builder_module, "create_client", create_autospec(builder_module.create_client, return_value=client)
    )
    profile = _profile(approval="require", tools=["filesystem.read", "filesystem.write"])
    engine = agent_engine(
        EventBus(),
        settings=_settings(),
        model_registry=_models(),
        agent_registry=_agent_registry(profile),
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )
    await engine.start(profile, workspace=Workspace.from_cwd(str(workspace)))
    requests: list[ApprovalRequest] = []

    async def decide(event: ApprovalRequest) -> None:
        requests.append(event)
        await engine.event_bus.publish(ApprovalResponse(request_id=event.request_id, approved=False))

    await engine.event_bus.subscribe(ApprovalRequest, decide)
    try:
        request_text = await _turn(engine, client, "save this memory")
    finally:
        await engine.event_bus.unsubscribe(ApprovalRequest, decide)

    assert "# Auto memory" in request_text
    assert "Original memory" in request_text
    assert "Maintain memory only with the approved `read_file`, `write_file`, and `edit_file` tools" in (
        engine.current.manifest.instructions
    )
    assert len(requests) == 1
    assert requests[0].tool_name == "write_file"
    assert requests[0].tool_kind == "filesystem.write"
    assert requests[0].args.get("path") == str(memory)
    assert memory.read_text(encoding="utf-8") == "Original memory\n"


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_real_failed_memory_tool_preserves_delivered_reminder_lock(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_engine: AgentEngineFactory
) -> None:
    freeze_process_env()
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    memory = auto_memory_index_path(auto_memory_global_dir())
    _write_memory(memory, "Global preference\n")
    missing_topic = auto_memory_global_dir() / "missing-topic.md"
    responses = [MockResponse(text=f"plain {index}") for index in range(10)]
    responses.extend(
        [
            MockResponse(text="reminded turn"),
            MockResponse(tool_calls=[("read_file", "failed-memory-read", {"path": str(missing_topic)})]),
            MockResponse(text="handled failure"),
        ]
    )
    client = MockChatClient(responses=responses)
    monkeypatch.setattr(
        builder_module, "create_client", create_autospec(builder_module.create_client, return_value=client)
    )
    profile = _profile(approval="skip")
    engine = agent_engine(
        EventBus(),
        settings=_settings(),
        model_registry=_models(),
        agent_registry=_agent_registry(profile),
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )
    await engine.start(profile, workspace=Workspace.from_cwd(str(workspace)))

    requests = [await _turn(engine, client, f"turn {index}") for index in range(1, 13)]

    assert AUTO_MEMORY_GENTLE_REMINDER in requests[10]
    assert AUTO_MEMORY_GENTLE_REMINDER not in requests[11]
    middleware = engine.current.require_loaded().reminder_middleware
    assert middleware._auto_memory_streak == AUTO_MEMORY_REMINDER_TURNS
    assert middleware._auto_memory_reminded is True
    assert not missing_topic.exists()


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_real_failed_memory_read_then_successful_write_in_same_turn_resets_count(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_engine: AgentEngineFactory
) -> None:
    freeze_process_env()
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    memory = auto_memory_index_path(auto_memory_global_dir())
    _write_memory(memory, "Original memory\n")
    missing_topic = auto_memory_global_dir() / "missing-topic.md"
    responses = [MockResponse(text=f"plain {index}") for index in range(10)]
    responses.extend(
        [
            MockResponse(text="reminded turn"),
            MockResponse(tool_calls=[("read_file", "failed-memory-read", {"path": str(missing_topic)})]),
            MockResponse(
                tool_calls=[
                    (
                        "write_file",
                        "ok-memory-write",
                        {"path": str(memory), "content": "Updated memory\n", "overwrite": True},
                    ),
                ]
            ),
            MockResponse(text="updated"),
        ]
    )
    client = MockChatClient(responses=responses)
    monkeypatch.setattr(
        builder_module, "create_client", create_autospec(builder_module.create_client, return_value=client)
    )
    profile = _profile(approval="skip")
    engine = agent_engine(
        EventBus(),
        settings=_settings(),
        model_registry=_models(),
        agent_registry=_agent_registry(profile),
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )
    await engine.start(profile, workspace=Workspace.from_cwd(str(workspace)))

    async def approve(event: ApprovalRequest) -> None:
        await engine.event_bus.publish(ApprovalResponse(request_id=event.request_id, approved=True))

    await engine.event_bus.subscribe(ApprovalRequest, approve)
    try:
        requests = [await _turn(engine, client, f"turn {index}") for index in range(1, 13)]
    finally:
        await engine.event_bus.unsubscribe(ApprovalRequest, approve)

    assert AUTO_MEMORY_GENTLE_REMINDER in requests[10]
    assert AUTO_MEMORY_GENTLE_REMINDER not in requests[11]
    assert memory.read_text(encoding="utf-8") == "Updated memory\n"
    assert not missing_topic.exists()
    middleware = engine.current.require_loaded().reminder_middleware
    assert middleware._auto_memory_streak == 0
    assert middleware._auto_memory_reminded is False


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_real_user_memory_write_denial_resets_reminder_counters(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_engine: AgentEngineFactory
) -> None:
    freeze_process_env()
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    memory = auto_memory_index_path(auto_memory_global_dir())
    _write_memory(memory, "Original memory\n")
    responses = [MockResponse(text=f"plain {index}") for index in range(10)]
    responses.extend(
        [
            MockResponse(text="reminded turn"),
            _write_response("denied-memory-write", memory, "Denied update\n"),
            MockResponse(text="denied"),
        ]
    )
    client = MockChatClient(responses=responses)
    monkeypatch.setattr(
        builder_module, "create_client", create_autospec(builder_module.create_client, return_value=client)
    )
    profile = _profile(approval="require", tools=["filesystem.read", "filesystem.write"])
    engine = agent_engine(
        EventBus(),
        settings=_settings(),
        model_registry=_models(),
        agent_registry=_agent_registry(profile),
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )
    await engine.start(profile, workspace=Workspace.from_cwd(str(workspace)))
    requests_seen: list[ApprovalRequest] = []

    async def decide(event: ApprovalRequest) -> None:
        requests_seen.append(event)
        await engine.event_bus.publish(ApprovalResponse(request_id=event.request_id, approved=False))

    await engine.event_bus.subscribe(ApprovalRequest, decide)
    try:
        requests = [await _turn(engine, client, f"turn {index}") for index in range(1, 13)]
    finally:
        await engine.event_bus.unsubscribe(ApprovalRequest, decide)

    assert AUTO_MEMORY_GENTLE_REMINDER in requests[10]
    assert len(requests_seen) == 1
    assert requests_seen[0].args.get("path") == str(memory)
    assert memory.read_text(encoding="utf-8") == "Original memory\n"
    middleware = engine.current.require_loaded().reminder_middleware
    assert middleware._auto_memory_streak == 0
    assert middleware._auto_memory_reminded is False


def _agent_registry(profile: AgentProfile) -> AgentProfileRegistry:
    registry = AgentProfileRegistry()
    registry.register(profile)
    return registry


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_responses_rebuild_keeps_handle_when_omitted_index_gains_content(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_engine: AgentEngineFactory
) -> None:
    freeze_process_env()
    persist({"memory.enabled": True})
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    global_path = auto_memory_index_path(auto_memory_global_dir())
    _write_memory(global_path, "visible")
    # Allow exactly Global and the omission notice.
    budget = auto_memory_module._units(
        f"# Auto memory\n\n## Global\nPath: {global_path}\nvisible\n\n{auto_memory_module._OMITTED_LAYERS}"
    )
    monkeypatch.setattr(
        auto_memory_module,
        "_token_budget_units",
        create_autospec(auto_memory_module._token_budget_units, return_value=budget),
    )
    client = MockChatClient(responses=[])
    monkeypatch.setattr(
        builder_module, "create_client", create_autospec(builder_module.create_client, return_value=client)
    )
    models = _responses_models(store=True)
    profile = _profile()
    engine = agent_engine(
        EventBus(),
        settings=_settings(),
        model_registry=models,
        agent_registry=_agent_registry(profile),
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )
    engine.pin_model_profile()
    await engine.start(profile, workspace=Workspace.from_cwd(str(workspace)))
    before = engine.current.require_loaded()
    before.bindings.backend.service_session_id = "resp_stored"
    fingerprint = engine.current.manifest.agent_profile_fingerprint
    scope = auto_memory_module.directory_scope_id(workspace.resolve())
    _write_memory(auto_memory_index_path(auto_memory_project_dir(scope)), "invisible")
    await engine.event_bus.publish(SettingsReload(), raise_handler_errors=True)
    after = engine.current.require_loaded()
    assert after is not before
    assert engine.current.manifest.agent_profile_fingerprint == fingerprint
    assert after.bindings.backend.service_session_id == "resp_stored"
    _write_memory(global_path, "changed")
    await engine.event_bus.publish(SettingsReload(), raise_handler_errors=True)
    assert engine.current.manifest.agent_profile_fingerprint != fingerprint
    assert engine.current.require_loaded().bindings.backend.service_session_id == ""


@pytest.mark.parametrize("store", [True, False])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_turn_eleven_injections_during_three_approvals(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_engine: AgentEngineFactory, store: bool
) -> None:
    freeze_process_env()
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    responses = [MockResponse(text=f"plain {index}") for index in range(10)]
    responses.extend(_write_response(f"call-{i}", workspace / f"out-{i}", "content") for i in range(3))
    responses.append(MockResponse(text="done"))
    if store:
        for index, response in enumerate(responses):
            response.conversation_id = f"resp_{index}"
    client = MockChatClient(responses=responses)
    monkeypatch.setattr(
        builder_module, "create_client", create_autospec(builder_module.create_client, return_value=client)
    )
    profile = _profile()
    engine = agent_engine(
        EventBus(),
        settings=_settings(),
        model_registry=_responses_models(store=store),
        agent_registry=_agent_registry(profile),
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )
    await engine.start(profile, workspace=Workspace.from_cwd(str(workspace)))
    for index in range(10):
        await _turn(engine, client, f"turn {index + 1}")
    injections: list[str] = []

    async def approve(event: ApprovalRequest) -> None:
        note = f"additional request {len(injections)}"
        injections.append(note)
        await engine.event_bus.publish(UserInject(text=note, injection_id=event.request_id), raise_handler_errors=True)
        await engine.event_bus.publish(
            ApprovalResponse(request_id=event.request_id, approved=True), raise_handler_errors=True
        )

    await engine.event_bus.subscribe(ApprovalRequest, approve)
    try:
        first = await _turn(engine, client, "turn 11")
    finally:
        await engine.event_bus.unsubscribe(ApprovalRequest, approve)
    assert first.count(AUTO_MEMORY_GENTLE_REMINDER) == 1
    assert len(injections) == 3
    for index, (note, (messages, options)) in enumerate(zip(injections, client.call_history[11:], strict=True)):
        assert note in _last_user_text(messages)
        assert AUTO_MEMORY_GENTLE_REMINDER not in _last_user_text(messages)
        assert _all_request_text(messages).count(AUTO_MEMORY_GENTLE_REMINDER) == (0 if store else 1)
        if store:
            assert options["conversation_id"] == f"resp_{10 + index}"
