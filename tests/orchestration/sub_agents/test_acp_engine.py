# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Full engine wiring for external ACP sub-agent profiles."""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from typing import Any
from unittest.mock import create_autospec

import pytest

import chrys.orchestration.engine.build.builder as builder_module
from chrys.foundation.config.settings import Settings
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import (
    ApprovalCancelled,
    ApprovalRequest,
    ApprovalResponse,
    InvocationAbortRequested,
    InvocationAnswerWithdrawn,
    InvocationCascadeAborted,
    InvocationContentDelta,
    InvocationMessage,
    InvocationPaused,
    InvocationProgress,
    InvocationResumed,
    InvocationRetryRequested,
    InvocationSettled,
    InvocationStarted,
    InvocationToolCallResult,
    QuestionToUser,
    UsageUpdate,
    UserInterrupt,
    UserMessage,
)
from chrys.foundation.models.workspace import Workspace
from chrys.orchestration.sub_agents.acp_policy import AcpSubAgentPolicy
from chrys.service.approval.policy import ApprovalMode
from chrys.service.llm.mock import MockChatClient, MockResponse
from chrys.service.profiles.agents.registry import AgentProfileRegistry
from chrys.service.profiles.agents.schema import (
    AcpAgentConfig,
    AgentProfile,
    ApprovalConfig,
    CompactionConfig,
    SubAgentRef,
    SubAgentsConfig,
    ToolsConfig,
)
from chrys.service.profiles.models.registry import ModelProfileRegistry
from chrys.service.profiles.models.schema import ModelProfile
from chrys.service.session import sub_agent_logs
from chrys.service.session.sub_agent_transcript import load_persisted_sub_agent_transcript
from chrys.service.state.store import JsonFileStateStore
from tests.orchestration.test_async_subagents import _reports, _results
from tests.support.acp_fixtures import STUB_SCRIPT
from tests.support.paths import SRC_ROOT
from tests.support.platform_fakes import platform_with_config_dir
from tests.support.waiting import ENGINE_TEST_WAIT_TIMEOUT, wait_for, with_wait_deadline
from tests.support.workspace_engine import select_workspace
from tests.support.workspace_registry import make_workdir_alias, retarget_workdir_alias


async def _start_acp_engine(
    *,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    agent_engine: Any,
    scenario: str,
    asynchronous: bool = True,
    flag_path: Path | None = None,
    expected_tools: list[str] | None = None,
    allow_user_interaction: bool = True,
    launch_fields: dict[str, Any] | None = None,
) -> tuple[Any, EventBus, MockChatClient, dict[type, list[Any]]]:
    # Both processes use the same isolated workspace; stub code/import paths
    # stay absolute so no repository checkout is needed as the working directory.
    workdir = tmp_path / "workspace"
    workdir.mkdir(exist_ok=True)
    bus = EventBus()
    captured: dict[type, list[Any]] = {}

    async def collect(event: Any) -> None:
        captured.setdefault(type(event), []).append(event)

    for event_type in (
        ApprovalRequest,
        InvocationMessage,
        InvocationContentDelta,
        InvocationAnswerWithdrawn,
        InvocationCascadeAborted,
        InvocationSettled,
        InvocationStarted,
        InvocationPaused,
        InvocationProgress,
        InvocationResumed,
        QuestionToUser,
        InvocationToolCallResult,
        UsageUpdate,
    ):
        await bus.subscribe(event_type, collect)

    prompt = "inspect the project"
    if asynchronous:
        responses = [
            MockResponse(
                tool_calls=[("sub_agent", "delegate-1", {"action": "start", "profile": "Explore", "prompt": prompt})]
            ),
            MockResponse(tool_calls=[("sleep", "wait", {"seconds": 30})]),
        ]
    else:
        # Legacy projection tests still exercise the synchronous per-profile API.
        responses = [MockResponse(tool_calls=[("Explore", "delegate-1", {"prompt": prompt})])]
    main_client = MockChatClient(responses=[*responses, MockResponse(text="Parent finished")])

    async def create_client(_profile: Any = None, **kwargs: Any) -> MockChatClient:
        main_client._on_intermediate_text = kwargs.get("on_intermediate_text")
        return main_client

    monkeypatch.setattr(builder_module, "create_client", create_client)
    monkeypatch.setattr(
        sub_agent_logs,
        "get_platform",
        lambda: platform_with_config_dir(tmp_path / "config"),
    )

    class FastAcpController(AcpSubAgentPolicy):
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            kwargs.setdefault("backoff_schedule", (0, 0, 0, 0, 0))
            super().__init__(*args, **kwargs)

    monkeypatch.setattr("chrys.orchestration.sub_agents.acp_policy.AcpSubAgentPolicy", FastAcpController)

    model_registry = ModelProfileRegistry()
    model_registry.register(
        ModelProfile(
            id="main-model",
            name="main",
            provider="mock",
            model_id="mock",
            stream=False,
            max_context_tokens=100_000,
        )
    )
    parent = AgentProfile(
        name="Parent",
        tools=ToolsConfig(),
        approval=ApprovalConfig(default="auto"),
        compaction=CompactionConfig(enabled=False),
        sub_agents=SubAgentsConfig(
            max_total_concurrency=2,
            agents=[SubAgentRef(profile="External", tool_name="Explore")],
        ),
    )
    env = {
        "PYTHONPATH": str(SRC_ROOT),
        "CHRYS_ACP_STUB_SCENARIO": scenario,
    }
    if flag_path is not None:
        env["CHRYS_ACP_STUB_FLAG_FILE"] = str(flag_path)
    external = AgentProfile(
        name="External",
        display_name="External",
        sub_agent_only=True,
        acp=AcpAgentConfig(
            **{
                "command": sys.executable,
                "args": [str(STUB_SCRIPT)],
                "env": env,
                "cwd": str(workdir),
                "handshake_timeout_seconds": 20,
                "idle_timeout_seconds": 2,
                **(launch_fields or {}),
            }
        ),
    )
    registry = AgentProfileRegistry()
    registry.register(parent)
    registry.register(external)
    engine = agent_engine(
        bus,
        settings=Settings(model_profile="main-model", workspace_change_notice=False),
        agent_registry=registry,
        model_registry=model_registry,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
        initial_workspace=Workspace(primary_cwd=str(workdir)),
        allow_user_interaction=allow_user_interaction,
        async_subagents=asynchronous,
    )
    await engine.start(parent)
    assert engine.current.loaded.sub_agent_tools is not None
    assert engine.current.loaded.sub_agent_tools.tool_names() == (
        ["Explore"] if expected_tools is None else expected_tools
    )
    return engine, bus, main_client, captured


@pytest.mark.asyncio
@pytest.mark.parametrize("has_workspace, allow_external_cwd", [(False, False), (True, False), (True, True)])
async def test_acp_child_uses_opened_workspace_roots_or_live_unspecified_cwd(
    tmp_path, monkeypatch, agent_engine, has_workspace, allow_external_cwd
):
    from chrys.orchestration.invoker import acp_spec
    from tests.support.symlinks import symlink_or_skip

    original, moved, alias = make_workdir_alias(tmp_path, "original", "moved", "workspace")
    engine, bus, _client, captured = await _start_acp_engine(
        tmp_path=tmp_path,
        monkeypatch=monkeypatch,
        agent_engine=agent_engine,
        scenario="usage_gauge",
        launch_fields={"cwd": "", "allow_external_cwd": allow_external_cwd},
    )
    reference, reference_before, reference_after = (
        tmp_path / name for name in ("reference", "reference-before", "reference-after")
    )
    reference_before.mkdir()
    reference_after.mkdir()
    symlink_or_skip(reference, reference_before, target_is_directory=True)
    if has_workspace:
        registry = engine.lifecycle.workspaces.registry
        assert registry is not None
        workspace = registry.create("Team", str(alias), [str(reference)])
        await select_workspace(bus, workspace.id)
        assert engine.workspace.id == workspace.id
    specs = []
    resolve_spec = acp_spec.resolve_acp_spec

    def record_spec(*args, **kwargs):
        spec = resolve_spec(*args, **kwargs)
        specs.append(spec)
        return spec

    monkeypatch.setattr(acp_spec, "resolve_acp_spec", record_spec)
    retarget_workdir_alias(alias, moved)
    retarget_workdir_alias(reference, reference_after)

    await bus.publish(UserMessage(text="Delegate after the link moved"))
    await engine.wait_for_run_task()

    (settled,) = captured[InvocationSettled]
    assert settled.status == "completed" and settled.card_text == "stub response"
    assert specs
    assert {spec.cwd for spec in specs} == {str((original if has_workspace else moved).resolve())}
    assert {spec.additional_directories for spec in specs} == {
        ((str(reference_before.resolve()),) if has_workspace else ())
    }


@pytest.mark.asyncio
async def test_acp_profile_runs_through_agent_engine_with_usage_and_audit(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    agent_engine: Any,
) -> None:
    engine, bus, main_client, captured = await _start_acp_engine(
        tmp_path=tmp_path,
        monkeypatch=monkeypatch,
        agent_engine=agent_engine,
        scenario="usage_gauge",
    )
    await bus.publish(UserMessage(text="Delegate this"))
    await wait_for(lambda: main_client.call_count == 3, timeout=20, description="parent completion")
    await wait_for(
        lambda: any(event.text == "Parent finished" for event in captured.get(InvocationMessage, [])),
        timeout=20,
        description="final agent message",
    )
    await engine.wait_for_run_task()

    (settled,) = captured[InvocationSettled]
    assert settled.status == "completed" and settled.card_text == "stub response"
    (opening,) = captured[InvocationStarted]
    assert settled.origin == opening.origin and opening.asynchronous

    assert json.loads(_results(main_client)["delegate-1"]) == {"run_id": opening.origin.invocation_id}
    (report,) = _reports(main_client)
    assert report["text"] == "stub response" and not report["can_follow_up"]
    assert engine.session.runtime_meta.total_session_tokens == 8
    assert engine.session.runtime_meta.total_session_input_tokens == 3
    assert engine.session.runtime_meta.total_session_output_tokens == 5
    assert engine.session.runtime_meta.total_session_cache_hit_tokens == 1
    usages = [event for event in captured.get(UsageUpdate, []) if event.agent_profile == "External"]
    assert usages[-1].total_tokens == 120
    assert usages[-1].max_context_tokens == 1_000

    session_dir = engine.session.session_dir
    assert session_dir is not None
    audit_paths = list((session_dir / "sub_agents" / "sessions").glob("*.json"))
    assert len(audit_paths) == 1
    envelope = json.loads(audit_paths[0].read_text(encoding="utf-8"))
    assert envelope["meta"]["runner"] == "acp"
    assert envelope["meta"]["card_text"] == "stub response"
    assert "stub response" not in str(envelope["acp_state"])
    assert envelope["acp_state"]["stop_reason"] == "end_turn"
    assert envelope["acp_state"]["launch"]["args"] == ["<redacted>"]
    if os.name != "nt":
        assert audit_paths[0].stat().st_mode & 0o777 == 0o600


@pytest.mark.parametrize(
    "launch_fields",
    [
        {"command": "{{!tool --password hunter2}}"},
        {"command": "{{CHRYS_TEST_NOT_SET}}", "args": ["--header {{!tool --password hunter2}}"]},
    ],
    ids=["refused_command", "another_field_unresolved"],
)
@pytest.mark.asyncio
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_a_launch_that_never_resolved_records_no_command_text_in_the_audit(
    launch_fields: dict[str, Any],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    agent_engine: Any,
) -> None:
    engine, bus, main_client, captured = await _start_acp_engine(
        tmp_path=tmp_path,
        monkeypatch=monkeypatch,
        agent_engine=agent_engine,
        scenario="usage_gauge",
        launch_fields=launch_fields,
    )

    await bus.publish(UserMessage(text="Delegate this"))
    await wait_for(lambda: main_client.call_count == 3, timeout=20, description="parent completion")
    await engine.wait_for_run_task()

    (settled,) = captured[InvocationSettled]
    assert settled.status == "failed"
    assert "hunter2" not in settled.card_text
    session_dir = engine.session.session_dir
    assert session_dir is not None
    audit_paths = list((session_dir / "sub_agents" / "sessions").glob("*.json"))
    assert len(audit_paths) == 1
    assert "hunter2" not in audit_paths[0].read_text(encoding="utf-8")
    assert json.loads(audit_paths[0].read_text(encoding="utf-8"))["acp_state"]["launch"]["command"] == ""


@pytest.mark.asyncio
@pytest.mark.parametrize("interactive", [True, False])
async def test_delegated_acp_suppresses_request_input(
    interactive: bool,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    agent_engine: Any,
) -> None:
    engine, bus, main_client, captured = await _start_acp_engine(
        tmp_path=tmp_path,
        monkeypatch=monkeypatch,
        agent_engine=agent_engine,
        scenario="ask_user",
        allow_user_interaction=interactive,
    )

    await bus.publish(UserMessage(text="Delegate this"))
    await wait_for(lambda: main_client.call_count == 3, timeout=20, description="parent completion")
    await engine.wait_for_run_task()

    (settled,) = captured[InvocationSettled]
    assert settled.status == "completed" and settled.card_text == "answer:"
    assert captured.get(QuestionToUser, []) == []


@pytest.mark.asyncio
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_acp_retry_from_engine_starts_fresh_attempt_and_discards_partial_result(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    agent_engine: Any,
) -> None:
    engine, bus, main_client, captured = await _start_acp_engine(
        tmp_path=tmp_path,
        monkeypatch=monkeypatch,
        agent_engine=agent_engine,
        scenario="text_then_crash_once",
        flag_path=tmp_path / "crashed.flag",
    )
    await bus.publish(UserMessage(text="Delegate this"))
    await wait_for(
        lambda: bool(captured.get(InvocationPaused)),
        timeout=20,
        description="ACP transport pause",
    )
    pause = captured[InvocationPaused][-1]
    assert pause.reason == "acp_transport"
    assert not pause.diagnostic_path
    session_dir = engine.session.session_dir
    assert session_dir is not None
    pending = list((session_dir / "sub_agents" / "pending").glob("*.json"))
    assert pending == []
    assert pause.parent_call_id == captured[InvocationStarted][0].parent_call_id
    # The paused audit envelope must reflect the live controller, not the
    # zero-initialized stats snapshot: a crash while paused is the last write.
    audit_paths = list((session_dir / "sub_agents" / "sessions").glob("*.json"))
    assert len(audit_paths) == 1
    paused_envelope = json.loads(audit_paths[0].read_text(encoding="utf-8"))
    assert paused_envelope["meta"]["status"] == "paused"
    assert paused_envelope["meta"]["failure_reason"] == "acp_transport"
    assert paused_envelope["meta"]["last_error"]
    assert paused_envelope["meta"]["usage_unreported_attempts"] == 1

    await bus.publish(InvocationRetryRequested(invocation_id=pause.origin.invocation_id))
    await wait_for(lambda: bool(captured.get(InvocationResumed)), description="ACP resume")
    await wait_for(lambda: main_client.call_count == 3, timeout=20, description="parent completion")
    await engine.wait_for_run_task()
    assert "discarded partial" not in str(captured)
    assert "discarded partial" not in str(paused_envelope)
    assert not captured.get(InvocationAnswerWithdrawn)
    (settled,) = captured[InvocationSettled]
    assert settled.origin == pause.origin and settled.card_text == "stub response"
    progress = captured[InvocationProgress][-1]
    assert progress.total_usage_tokens == 8
    assert progress.usage_unreported_attempts == 1
    await wait_for(
        lambda: not list((session_dir / "sub_agents" / "pending").glob("*.json")),
        description="post-save pending cleanup",
    )
    # The reviewed answer is stored once, outside the tool transcript.
    envelope = json.loads(audit_paths[0].read_text(encoding="utf-8"))
    assert envelope["meta"]["card_text"] == "stub response"
    assert "discarded partial" not in str(envelope)
    transcript = await load_persisted_sub_agent_transcript(session_dir, audit_paths[0].name)
    assert transcript is not None and not transcript.messages


@pytest.mark.asyncio
async def test_user_interrupt_cascades_through_live_acp_controller(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    agent_engine: Any,
) -> None:
    engine, bus, _main_client, captured = await _start_acp_engine(
        tmp_path=tmp_path,
        monkeypatch=monkeypatch,
        agent_engine=agent_engine,
        scenario="permission_then_stall",
    )
    engine.current.loaded.sub_agent_tools.set_approval_mode(ApprovalMode.MANUAL)
    cancel = create_autospec(AcpSubAgentPolicy.cancel_active, side_effect=AcpSubAgentPolicy.cancel_active)
    monkeypatch.setattr(AcpSubAgentPolicy, "cancel_active", cancel)
    await bus.publish(UserMessage(text="Delegate this"))
    await wait_for(
        lambda: any(r.tool_name.startswith("acp:") for r in captured.get(ApprovalRequest, [])),
        timeout=20,
        description="remote permission request",
    )
    await bus.publish(UserInterrupt())
    await wait_for(
        lambda: bool(captured.get(InvocationSettled)),
        timeout=20,
        description="ACP cancellation",
    )
    await engine.wait_for_run_task()
    (settled,) = captured[InvocationSettled]
    assert settled.status == "cancelled" and settled.cancel_source == "parent"
    cancel.assert_awaited_once()
    assert not captured.get(InvocationCascadeAborted)


@pytest.mark.asyncio
async def test_builder_skips_acp_registration_at_recursion_depth_limit(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    agent_engine: Any,
) -> None:
    monkeypatch.setenv("CHRYS_ACP_SUBAGENT_DEPTH", "3")
    engine, _bus, main_client, _captured = await _start_acp_engine(
        tmp_path=tmp_path,
        monkeypatch=monkeypatch,
        agent_engine=agent_engine,
        scenario="happy",
        expected_tools=[],
    )
    assert engine.current.loaded.sub_agent_tools is not None
    assert engine.current.loaded.sub_agent_tools.tool_names() == []
    assert main_client.call_count == 0


@pytest.mark.asyncio
async def test_engine_main_build_rejects_acp_profile_before_client_construction(
    tmp_path: Path,
    agent_engine: Any,
) -> None:
    profile = AgentProfile(
        name="External",
        sub_agent_only=True,
        acp=AcpAgentConfig(command="agent"),
    )
    engine = agent_engine(
        EventBus(),
        settings=Settings(),
        state_store=JsonFileStateStore(tmp_path / "sessions"),
    )
    with pytest.raises(ValueError, match="cannot be launched as the main agent"):
        await engine.start(profile)


@pytest.mark.parametrize("stop", [False, True])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_acp_permission_is_owned_by_one_delegation(tmp_path, monkeypatch, agent_engine, stop):
    engine, bus, _, captured = await _start_acp_engine(
        tmp_path=tmp_path, monkeypatch=monkeypatch, agent_engine=agent_engine, scenario="permission"
    )
    tools = engine.current.loaded.sub_agent_tools
    tools.set_approval_mode(ApprovalMode.MANUAL)
    from tests.support.event_capture import capture_events

    requests = await capture_events(bus, ApprovalRequest)
    cancellations = await capture_events(bus, ApprovalCancelled)
    await bus.publish(UserMessage(text="inspect only"))
    await wait_for(lambda: any(r.tool_name.startswith("acp:") for r in requests), timeout=20)
    (request,) = [r for r in requests if r.tool_name.startswith("acp:")]
    (opening,) = captured[InvocationStarted]
    assert request.origin == opening.origin
    assert request.user_message == "inspect only"
    assert not request.call_id
    if stop:
        await bus.publish(InvocationAbortRequested(invocation_id=opening.origin.invocation_id))
    else:
        await bus.publish(ApprovalResponse(request_id=request.request_id, approved=True))
    await engine.wait_for_run_task()
    (settled,) = captured[InvocationSettled]
    assert settled.origin == opening.origin
    if stop:
        assert settled.status == "cancelled" and settled.cancel_source == "user"
        assert [c.request_id for c in cancellations] == [request.request_id]
    else:
        assert settled.status == "completed" and settled.card_text == "permission:allow"
        assert not cancellations
    (audit,) = (engine.session.session_dir / "sub_agents" / "sessions").glob("*.json")
    updates = json.loads(audit.read_text())["acp_state"]["translated_updates"]
    assert any(row["update"]["sessionUpdate"] == "permission_request" for row in updates)


@pytest.mark.parametrize("audit_failure", [False, True])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_acp_review_once_even_if_the_terminal_audit_fails(tmp_path, monkeypatch, agent_engine, audit_failure):
    from chrys.extensions import Extension
    from tests.service.agent_middleware.test_extension_tool_hooks import _hooks

    reviews = []
    extension = Extension()

    @extension.after_tool
    async def redact(call, result):
        if call.kind == "sub_agent":
            reviews.append((call.name, result.text))
            return "edited"
        return None

    engine, bus, parent, captured = await _start_acp_engine(
        tmp_path=tmp_path, monkeypatch=monkeypatch, agent_engine=agent_engine, scenario="error_prefix"
    )
    engine.current.require_loaded().bindings.tool_events._extension_hooks = _hooks(tmp_path, ("review", extension))
    write = sub_agent_logs.SubAgentSessionLogWriter.write

    async def fail_on_end(self, **kwargs):
        if kwargs.get("ended"):
            raise OSError("terminal audit unavailable")
        return await write(self, **kwargs)

    if audit_failure:
        monkeypatch.setattr(sub_agent_logs.SubAgentSessionLogWriter, "write", fail_on_end)
    await bus.publish(UserMessage(text="inspect"))
    await engine.wait_for_run_task()
    (settled,) = captured[InvocationSettled]
    (report,) = _reports(parent)
    assert reviews == [("Explore", "Error: is the literal prefix requested in this example.")]
    assert settled.status == "completed" and settled.card_text == report["text"] == "edited"
    assert "literal prefix" not in str(captured) and "literal prefix" not in str(parent.call_history)
    (audit,) = (engine.session.session_dir / "sub_agents" / "sessions").glob("*.json")
    logged = audit.read_text()
    assert "literal prefix" not in logged
    if not audit_failure:
        assert json.loads(logged)["meta"]["card_text"] == "edited"
