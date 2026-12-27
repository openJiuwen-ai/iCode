# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A workflow agent node delegates to sub-agents, sees its skills and reads its memory like the chat agent."""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path
from typing import TYPE_CHECKING, Any
from unittest.mock import create_autospec

import pytest

import chrys.orchestration.sub_agents.tools as sub_agent_module
import chrys.orchestration.workflows.agent_node as agent_node_module
import chrys.orchestration.workflows.agent_node_build as agent_node_build_module
import chrys.service.mcp._connection as mcp_connection_module
from chrys.foundation.config.settings import Settings
from chrys.foundation.events.types import (
    ApprovalRequest,
    ApprovalResponse,
    InvocationDelegationsDrained,
    InvocationPaused,
    InvocationSettled,
    InvocationStarted,
    InvocationToolCallResult,
    InvocationToolCallStart,
    SetApprovalMode,
    Warning,
    WorkflowNodeRetryRequest,
    WorkflowNodeStateChanged,
    WorkflowRollbackRequest,
    WorkflowRollbackResult,
)
from chrys.foundation.platform import get_platform
from chrys.foundation.text.model_json import model_path
from chrys.foundation.tool_result_metadata import TOOL_RESULT_METADATA_KEY
from chrys.foundation.util.chrys_headers import RequestRole, RequestScope
from chrys.kernel import ChatResponseUpdate, Content, FunctionTool
from chrys.orchestration.invoker.resources import Conversation
from chrys.orchestration.invoker.runtime import ApprovalInputs
from chrys.orchestration.workflows.agent_node_build import KernelNodeParts
from chrys.service.agent_middleware.control.approval import ApprovalMiddleware
from chrys.service.approval.policy import ApprovalMode
from chrys.service.llm.mock import MockChatClient, MockResponse
from chrys.service.mutations.tracker import MutationTracker, ShellCapture
from chrys.service.profiles.agents.schema import (
    AgentProfile,
    MCPServerConfig,
    MemoryConfig,
    SkillsConfig,
    SubAgentRef,
    SubAgentsConfig,
    ToolsConfig,
)
from chrys.service.session.sub_agent_logs import pending_dir, sessions_dir
from chrys.service.workflows.layout import run_dir
from chrys.service.workflows.transcript import read_node_transcript
from tests.orchestration.sub_agents._pipeline import use_fast_sub_agent_policy
from tests.orchestration.workflows._hosting import (
    PROFILE,
    confirm,
    make_host,
    make_profile,
    make_workdir,
    patch_runtime,
    run,
    sleep_for_child,
    start_child,
    write_workflow,
)
from tests.orchestration.workflows._transcript_support import ArchiveClient
from tests.orchestration.workflows._transcript_support import source as archive_source
from tests.service.extensions.test_assembly import _extension_naming
from tests.service.mcp.test_cache import _FakeMCPTool
from tests.support.event_capture import capture_events
from tests.support.extensions import install_file_extension
from tests.support.scripted_clients import ErrorMockChatClient, FrameworkBoom
from tests.support.waiting import ENGINE_TEST_WAIT_TIMEOUT, ENGINE_TURN_TIMEOUT, wait_for, with_wait_deadline
from tests.support.workspace_engine import runtime_reminder, workspace_selection

if TYPE_CHECKING:
    from collections.abc import AsyncIterator

    from chrys.kernel import FinishReason, FinishReasonLiteral

_WORKFLOW = (
    "from chrys.workflows import WorkflowBuilder\nwf = WorkflowBuilder('agent')\n"
    f"node = wf.agent('node', profile={PROFILE!r})\nwf.start(node)\nwf.output(node)\nworkflow = wf.build()\n"
).encode()


def _delegating_profile() -> AgentProfile:
    profile = make_profile()
    profile.sub_agents = SubAgentsConfig(max_total_concurrency=1, agents=[SubAgentRef(profile="Child")])
    return profile


def _child_profile() -> AgentProfile:
    child = make_profile("Child")
    child.description = "Inspects on the node's behalf."
    child.sub_agent_only = True
    return child


def _hand_out_child_client(
    monkeypatch: pytest.MonkeyPatch, client: MockChatClient, *, scopes: list[RequestScope | None] | None = None
) -> None:
    """The node's sub-agent registration creates the child's client through the sub-agent module."""

    async def create_client(
        model_profile: Any,
        *,
        session_id: str,
        parent_session_id: str,
        use_route_session_context: bool,
        session_dir: Path,
        tool_result_ceiling_tokens: int | None,
        request_role: RequestRole,
        request_scope: RequestScope | None,
    ) -> MockChatClient:
        assert request_role is RequestRole.SUB_AGENT
        if scopes is not None:
            scopes.append(request_scope)
        return client

    monkeypatch.setattr(sub_agent_module, "create_client", create_client)


def _delegate(prompt: str) -> MockResponse:
    return MockResponse(tool_calls=[start_child(prompt)])


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_child_skill_warnings_reach_chat_and_workflow_sessions(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    patch_runtime(monkeypatch, [MockChatClient(responses=[MockResponse(text="done")]) for _ in range(2)])
    _hand_out_child_client(monkeypatch, MockChatClient(responses=[]))
    project = make_workdir(tmp_path)
    write_workflow(project, "warnings", _WORKFLOW)
    child = _child_profile()
    missing = str(tmp_path / "missing-child-skills")
    child.skills = SkillsConfig(paths=[missing, missing])
    host = make_host(tmp_path, project=project, profiles=[_delegating_profile(), child])
    try:
        chat = await host.run_until_final("Go", keep_events=True)
        await confirm(host, "warnings")
        result, events = await run(host, "warnings", input_text="Go")
        assert result.outcome.value == "completed"
        workflow_session_id = host.workflow_session_id
    finally:
        await host.shutdown()

    assert chat.session_id and workflow_session_id and chat.session_id != workflow_session_id
    for session_id, stream in ((chat.session_id, chat.events), (workflow_session_id, events)):
        warnings = [e for e in stream if isinstance(e, Warning) and e.code == "skill_path_missing"]
        assert [warning.session_id for warning in warnings] == [session_id]
        assert missing in warnings[0].message


@pytest.mark.parametrize("delegate", [False, True], ids=["node", "node-child"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_workflow_git_write_preference_changes_without_rebuilding(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, git_repo_factory, delegate: bool
) -> None:
    project = await asyncio.to_thread(git_repo_factory, tmp_path / "workflow-writes")
    target = project / "notes.txt"
    writer = MockChatClient(
        responses=[
            MockResponse(tool_calls=[("write_file", "blocked", {"path": str(target), "content": "blocked"})]),
            MockResponse(tool_calls=[("write_file", "allowed", {"path": str(target), "content": "allowed"})]),
            MockResponse(text="written"),
        ]
    )
    node = (
        MockChatClient(responses=[_delegate("write twice"), sleep_for_child(), MockResponse(text="done")])
        if delegate
        else writer
    )
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node], builtin_tools=True)
    profile = _delegating_profile() if delegate else make_profile(builtins=["filesystem.write"])
    profiles = [profile]
    if delegate:
        profile.approval.overrides.update({"sub_agent": "auto", "sleep": "auto"})
        child = _child_profile()
        child.tools = ToolsConfig(builtins=["filesystem.write"])
        profiles.append(child)
        _hand_out_child_client(monkeypatch, writer)
    write_workflow(project, "write", _WORKFLOW)
    host = make_host(
        tmp_path, project=project, profiles=profiles, approval_mode=ApprovalMode.MANUAL, allow_user_interaction=True
    )
    requests = await capture_events(host.event_bus, ApprovalRequest)
    starts = await capture_events(host.event_bus, InvocationStarted)
    execution = None
    try:
        await confirm(host, "write")
        host.engine.settings_handle.override(approval_allow_git_writes=False)
        execution = asyncio.create_task(run(host, "write", input_text="write twice"))
        await wait_for(lambda: bool(requests) or execution.done(), timeout=ENGINE_TURN_TIMEOUT)
        if execution.done():
            await execution
        (request,) = requests
        assert not target.exists()
        running = list(starts)
        assert len(running) == (2 if delegate else 1)
        host.engine.settings_handle.override(approval_allow_git_writes=True)
        await host.event_bus.publish(ApprovalResponse(request_id=request.request_id, approved=False))
        await wait_for(execution.done, timeout=ENGINE_TURN_TIMEOUT)
        result, _events = await execution
        assert result.outcome.value == "completed"
        assert requests == [request]
        assert target.read_text(encoding="utf-8") == "allowed"
        assert starts == running
        assert writer.call_count == 3
    finally:
        if execution is not None and not execution.done():
            execution.cancel()
        if execution is not None:
            await asyncio.gather(execution, return_exceptions=True)
        await host.shutdown()


@pytest.mark.parametrize("saved", ["saved elsewhere\n", "now absent\n"], ids=["user-saves", "starts-to-match"])
@pytest.mark.parametrize("delegate", [False, True], ids=["node", "node-child"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_workflow_write_without_a_preview_writes_and_tracks_nothing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, delegate: bool, saved: str
) -> None:
    project = make_workdir(tmp_path)
    target = project / "notes.txt"
    target.write_text("original\n", encoding="utf-8")
    args = {"path": str(target), "old_string": "absent", "new_string": "edited"}
    writer = MockChatClient(
        responses=[MockResponse(tool_calls=[("edit_file", "edit", args)]), MockResponse(text="writer done")]
    )
    node = (
        MockChatClient(responses=[_delegate("edit"), sleep_for_child(), MockResponse(text="done")])
        if delegate
        else writer
    )
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node], builtin_tools=True)
    builtins = ["filesystem.write", "filesystem.read"]
    profile = _delegating_profile() if delegate else make_profile(builtins=builtins)
    profiles = [profile]
    if delegate:
        child = _child_profile()
        child.tools = ToolsConfig(builtins=builtins)
        profiles.append(child)
        _hand_out_child_client(monkeypatch, writer)
    for asked in profiles:
        asked.approval.default = "auto"
        asked.approval.overrides["filesystem.write"] = "require"
    write_workflow(project, "write", _WORKFLOW)
    host = make_host(
        tmp_path, project=project, profiles=profiles, approval_mode=ApprovalMode.MANUAL, allow_user_interaction=True
    )
    tool_results = await capture_events(host.event_bus, InvocationToolCallResult)
    rollbacks = await capture_events(host.event_bus, WorkflowRollbackResult)

    async def answer(request: ApprovalRequest) -> None:
        assert request.may_fail_unasked
        await asyncio.to_thread(target.write_text, saved, encoding="utf-8")
        await host.event_bus.publish(ApprovalResponse(request_id=request.request_id, approved=False, no_preview=True))

    await host.event_bus.subscribe(ApprovalRequest, answer)
    try:
        await confirm(host, "write")
        result, _events = await run(host, "write", input_text="edit")
        (edit,) = [event for event in tool_results if event.tool_name == "edit_file"]
        expected = "could not be previewed" if saved.startswith("now") else "old_string not found"
        assert edit.result.startswith("Error: ") and expected in edit.result
        assert target.read_text(encoding="utf-8") == saved
        await host.event_bus.publish(
            WorkflowRollbackRequest(session_id=host.workflow_session_id, run_id=result.run_id, request_id="preview")
        )
        (rollback,) = rollbacks
        assert not rollback.paths
    finally:
        await host.shutdown()


async def test_a_node_delegates_to_its_profile_sub_agents(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    node_client = MockChatClient(
        responses=[_delegate("inspect the tree"), sleep_for_child(), MockResponse(text="node done")]
    )
    child_client = MockChatClient(responses=[MockResponse(text="child says the tree is fine")])
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client], builtin_tools=True)
    scopes: list[RequestScope | None] = []
    _hand_out_child_client(monkeypatch, child_client, scopes=scopes)
    project = make_workdir(tmp_path)
    write_workflow(project, "delegate", _WORKFLOW)
    host = make_host(tmp_path, project=project, profiles=[_delegating_profile(), _child_profile()])
    starts = await capture_events(host.event_bus, InvocationStarted)
    tool_starts = await capture_events(host.event_bus, InvocationToolCallStart)
    tool_results = await capture_events(host.event_bus, InvocationToolCallResult)
    settlements = await capture_events(host.event_bus, InvocationSettled)
    drains = await capture_events(host.event_bus, InvocationDelegationsDrained)
    try:
        await confirm(host, "delegate")
        result, _events = await run(host, "delegate", input_text="Go")
        session_dir = host.workflow_session_dir
        assert session_dir is not None
    finally:
        await host.shutdown()

    assert result.outcome.value == "completed"
    assert scopes == [RequestScope.WORKFLOW]
    assert child_client.call_count == 1
    node_start, child_start = starts
    assert node_start.origin.kind == "workflow_node"
    assert child_start.origin.kind == "sub_agent"
    assert child_start.origin.parent == node_start.origin
    # The delegation is bound to the node's tool call exactly as a chat turn's would be.
    (delegation,) = [event for event in tool_starts if event.origin == node_start.origin and event.tool_name == "Child"]
    assert delegation.tool_name == "Child"
    assert child_start.parent_call_id == delegation.call_id
    (delegated,) = [event for event in tool_results if event.origin == node_start.origin and event.tool_name == "Child"]
    assert "child says the tree is fine" not in delegated.result
    assert delegated.metadata["sub_agent_invocation_id"] == child_start.origin.invocation_id
    assert delegated.metadata["sub_agent_async"] is True
    assert delegated.metadata["sub_agent_alias"] == "Child"
    initial, options = node_client.call_history[0]
    assert '"Child": Inspects on the node' in "\n".join(message.text for message in initial)
    names = {tool.name for tool in options["tools"]}
    assert "sub_agent" in names and "Child" not in names
    (settled,) = settlements
    assert settled.origin == child_start.origin
    assert settled.parent_call_id == delegation.call_id
    assert settled.status == "completed" and "child says the tree is fine" in settled.card_text
    (drained,) = drains
    assert drained.origin == node_start.origin and drained.settlements == (settled,) and not drained.unsent_ids
    assert result.outputs[0].value.text == "node done"
    # The child's identity persists in the node's transcript, where the audit reader resolves it.
    transcript = read_node_transcript(run_dir(session_dir, result.run_id), "node@iter#1", 1)
    assert transcript is not None
    (persisted,) = [
        content
        for message in transcript.replay.messages
        for content in message["contents"]
        if content["type"] == "function_result" and content["call_id"] == "call-1"
    ]
    persisted_metadata = persisted["additional_properties"][TOOL_RESULT_METADATA_KEY]
    assert persisted_metadata["sub_agent_invocation_id"] == child_start.origin.invocation_id
    assert (sessions_dir(session_dir) / persisted_metadata["sub_agent_log_file"]).is_file()
    # The finished child left no control record behind for a chat restore to find.
    assert not pending_dir(session_dir).exists() or list(pending_dir(session_dir).iterdir()) == []


async def test_a_node_has_sleep_though_its_profile_omits_it(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    pause = MockResponse(tool_calls=[("sleep", "call-1", {"seconds": 0, "reason": "pause"})])
    node_client = MockChatClient(responses=[pause, MockResponse(text="node done")])
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client], builtin_tools=True)
    project = make_workdir(tmp_path)
    write_workflow(project, "pause", _WORKFLOW)
    host = make_host(tmp_path, project=project, profiles=[make_profile()])
    try:
        await confirm(host, "pause")
        result, _events = await run(host, "pause", input_text="Go")
    finally:
        await host.shutdown()

    assert result.outcome.value == "completed"
    messages, _options = node_client.call_history[1]
    results = [
        content.result for message in messages for content in message.contents if content.type == "function_result"
    ]
    assert results == ["Slept for 0 seconds."]


async def test_workflow_can_shut_down_while_node_memory_is_blocked(tmp_path, monkeypatch):
    from tests.support.threads import HeldWorkspaceRead

    project = make_workdir(tmp_path)
    write_workflow(project, "skilled", _WORKFLOW)
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), MockChatClient(responses=[])])
    host = make_host(tmp_path, project=project, profiles=[make_profile()])
    held = HeldWorkspaceRead()
    try:
        await confirm(host, "skilled")
        await host.start()
        monkeypatch.setattr(agent_node_build_module, "load_memory_content", held)
        task = asyncio.create_task(run(host, "skilled", input_text="Go"))
        try:
            await held.wait_for_heartbeat()
            async with asyncio.timeout(5):
                await host.cancel_workflow()
                result, _ = await task
                assert result.outcome.value == "cancelled"
                await host.shutdown()
        finally:
            held.release.set()
            await asyncio.gather(task, return_exceptions=True)
    finally:
        await host.shutdown()


async def test_a_node_sees_its_profile_skills_and_memory(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Profile skills and memory reach the node along with the installed reference folders."""
    node_client = MockChatClient(responses=[MockResponse(text="node done")])
    next_client = MockChatClient(responses=[MockResponse(text="node done again")])
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client, next_client])
    project = make_workdir(tmp_path)
    (project / "NOTES.md").write_text("Remember: the build is green.", encoding="utf-8")
    skill_dir = tmp_path / "skills" / "review"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        "---\nname: review\ndescription: Reviews a change.\n---\n\nLook at every hunk.\n", encoding="utf-8"
    )
    profile = make_profile()
    profile.skills = SkillsConfig(
        paths=[str(tmp_path / "skills")], auto_load_user_agents_skills=False, auto_load_cwd_agents_skills=False
    )
    profile.memory = MemoryConfig(files=["NOTES.md"])
    write_workflow(project, "skilled", _WORKFLOW)
    related = tmp_path / "related"
    related.mkdir()
    host = make_host(tmp_path, project=project, profiles=[profile])
    try:
        await confirm(host, "skilled")
        await host.start()
        registry = host.engine.lifecycle.workspaces.registry
        assert registry is not None
        selected = registry.create("Selected", str(project), [str(related)])
        change = workspace_selection(selected.id)
        await host.engine.event_bus.publish(change, raise_handler_errors=True)
        assert model_path(str(related)) in runtime_reminder(host.engine)
        result, _events = await run(host, "skilled", input_text="Go")
        (project / "NOTES.md").write_text("Remember: the build is paused.", encoding="utf-8")
        next_result, _events = await run(host, "skilled", input_text="Go again")
    finally:
        await host.shutdown()

    assert result.outcome.value == "completed"
    ((messages, options),) = node_client.call_history
    assert "Remember: the build is green." not in options["instructions"]
    assert "## System reminders" in options["instructions"]
    assert "## Memory" in options["instructions"]
    assert "## Context self-management" not in options["instructions"]
    assert (messages[-1].text or "").startswith("Go")
    assert "<system-reminder>\n# Auto-loaded memory\n" in (messages[-1].text or "")
    assert "## File: NOTES.md\n\nRemember: the build is green.\n\n</system-reminder>" in (messages[-1].text or "")
    assert "<name>review</name>" in (messages[-1].text or "")
    assert "Project:" not in (messages[-1].text or "")
    assert model_path(str(related)) in (messages[-1].text or "")
    assert {"load_skill", "read_skill_resource", "run_skill_script"} <= {tool.name for tool in options["tools"]}

    assert next_result.outcome.value == "completed"
    ((next_messages, next_options),) = next_client.call_history
    assert next_options["instructions"] == options["instructions"]
    assert next_messages[-1].role == "user"
    next_text = next_messages[-1].text or ""
    assert next_text.startswith("Go again")
    assert "## File: NOTES.md\n\nRemember: the build is paused.\n" in next_text
    assert "Remember: the build is green." not in next_text
    assert "These memory files replace" not in next_text


async def test_extension_contexts_follow_parallel_invocations_of_the_same_sub_agent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    install_file_extension(
        monkeypatch,
        "owners",
        """import asyncio
from chrys.extensions import ContextUpdate, Extension, ToolContext

extension = Extension()
turns = {}
requests = {}
calls = {}
both_children = asyncio.Barrier(2)
opened = {}
closed = []

class Owner:
    async def aclose(self):
        closed.append(self)

@extension.runtime
async def open_owner(ctx):
    assert ctx.runtime is None
    assert ctx.invocation_id not in opened
    opened[ctx.invocation_id] = Owner()
    return opened[ctx.invocation_id]

def identity(ctx):
    assert ctx.runtime is opened[ctx.invocation_id] and ctx.runtime not in closed
    return (ctx.session_id, ctx.agent_name, ctx.caller_name, ctx.invocation_type, ctx.invocation_id)

@extension.before_model
async def collect(request):
    ctx = request.context
    requests.setdefault(ctx.invocation_id, []).append(request.states)
    return ContextUpdate("owner", ctx.invocation_id)

@extension.context
async def remember(ctx):
    turns[ctx.prompt] = identity(ctx)

@extension.tool(requires_approval=False)
async def owner(ctx: ToolContext, label: str) -> str:
    if ctx.caller_name == "Child":
        await both_children.wait()
    calls[label].append(identity(ctx))
    return ctx.invocation_id

@extension.before_tool
async def before(call):
    if call.name == "owner":
        calls[call.arguments["label"]] = [identity(call.context)]

@extension.after_tool
async def after(call, result):
    if call.name == "owner":
        calls[call.arguments["label"]].append(identity(call.context))
""",
    )
    profile, child = _delegating_profile(), _child_profile()
    profile.extensions = child.extensions = ["owners"]
    profile.sub_agents.max_total_concurrency = 2
    profile.sub_agents.agents.append(SubAgentRef(profile=child.name, tool_name="Inspect"))

    def owner_call(label: str) -> MockResponse:
        return MockResponse(tool_calls=[("owner", label, {"label": label})])

    main_client = MockChatClient(
        responses=[
            owner_call("main"),
            MockResponse(
                tool_calls=[start_child("First", "call-1", "Child"), start_child("Second", "call-2", "Child")]
            ),
            sleep_for_child("await-first"),
            MockResponse(tool_calls=[start_child("Third", "call-3", "Inspect")]),
            sleep_for_child("await-second", seconds=1),
            sleep_for_child("await-third", seconds=1),
            MockResponse(text="Done"),
        ]
    )
    child_client = MockChatClient(
        responses=[
            owner_call("one"),
            owner_call("two"),
            MockResponse(text="Done"),
            MockResponse(text="Done"),
            owner_call("three"),
            MockResponse(text="Done"),
        ]
    )
    patch_runtime(monkeypatch, [main_client], builtin_tools=True)
    _hand_out_child_client(monkeypatch, child_client)
    host = make_host(tmp_path, project=make_workdir(tmp_path), profiles=[profile, child])
    starts = await capture_events(host.event_bus, InvocationStarted)
    tool_starts = await capture_events(host.event_bus, InvocationToolCallStart)
    results = await capture_events(host.event_bus, InvocationToolCallResult)
    try:
        await host.run_until_final("Go")
    finally:
        await host.shutdown()

    extension = sys.modules["_chrys_extension_owners"]
    delegated = {e.call_id: e for e in tool_starts if e.tool_name in ("Child", "Inspect")}
    children = [e for e in starts if e.origin.kind == "sub_agent"]
    assert len(children) == len({e.origin.invocation_id for e in children}) == 3
    main = next(e.origin for e in tool_starts if e.tool_name == "owner" and e.origin.kind == "turn")
    assert main.session_id
    expected_turns = {"Go": (main.session_id, profile.name, profile.name, "turn", main.invocation_id)}
    for child_start in children:
        call = delegated[child_start.parent_call_id]
        expected_turns[call.args["prompt"]] = (
            main.session_id,
            child.name,
            call.tool_name,
            "sub_agent",
            child_start.origin.invocation_id,
        )
    assert extension.turns == expected_turns
    assert set(extension.requests) == set(extension.opened)
    for invocation, snapshots in extension.requests.items():
        assert snapshots[0] == () and len(snapshots) >= 2
        assert all(
            len(states) == 1 and states[0].text == invocation and states[0].confirmed for states in snapshots[1:]
        )
    assert set(extension.opened) == {identity[-1] for identity in expected_turns.values()}
    assert len(extension.closed) == len(set(extension.closed)) == 4
    assert set(extension.closed) == set(extension.opened.values())
    owner_calls = [e for e in tool_starts if e.tool_name == "owner"]
    by_invocation = {identity[-1]: identity for identity in expected_turns.values()}
    assert {e.origin.invocation_id for e in owner_calls} == set(by_invocation)
    assert extension.calls == {e.args["label"]: [by_invocation[e.origin.invocation_id]] * 3 for e in owner_calls}
    owner_results = [e for e in results if e.tool_name == "owner"]
    assert len(owner_results) == 4
    assert all(e.result == e.origin.invocation_id for e in owner_results)


async def test_a_node_asks_its_extension_contexts_once_and_its_retry_keeps_their_text(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The user's Retry runs the next attempt from another task: it continues the read the failed attempt kept
    after the opener, which renders as the first attempt sent it, though the context would answer differently."""
    install_file_extension(
        monkeypatch,
        "acme_task",
        """from chrys.extensions import ContextUpdate, Extension
extension = Extension()
ASKED = []
events = []

class Resource:
    async def aclose(self):
        events.append("close")

@extension.runtime
async def create(ctx):
    events.append(("open", ctx.invocation_id))
    return Resource()

@extension.before_model
async def project(request):
    if request.messages[-1].results:
        return ContextUpdate("read", "verify retained work")

@extension.context
async def task(ctx):
    assert isinstance(ctx.runtime, Resource)
    ASKED.append((ctx.prompt, ctx.caller_name, ctx.invocation_type, ctx.invocation_id))
    return f'Asked {len(ASKED)} time(s) to: {ctx.prompt}'
""",
    )
    project = make_workdir(tmp_path)
    target = project / "input.txt"
    target.write_text("Retained work", encoding="utf-8")
    client = ArchiveClient(target, "failed")
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), client], builtin_tools=True)
    write_workflow(project, "archive", archive_source())
    profile = make_profile(builtins=["filesystem.read"])
    profile.extensions = ["acme_task"]
    host = make_host(tmp_path, project=project, profiles=[profile], allow_user_interaction=True)
    paused = await capture_events(host.event_bus, WorkflowNodeStateChanged)
    task = None
    try:
        await confirm(host, "archive")
        task = asyncio.create_task(run(host, "archive", input_text="Read twice"))
        await wait_for(
            lambda: any(event.state == "awaiting_retry" for event in paused) or task.done(),
            timeout=ENGINE_TURN_TIMEOUT,
            description="the failed attempt waiting for the user",
        )
        if task.done():
            await task
        (failed,) = [event for event in paused if event.state == "awaiting_retry"]
        client.outcome = "completed"
        await host.event_bus.publish(
            WorkflowNodeRetryRequest(
                run_id=failed.run_id,
                node_id=failed.node_id,
                activation_id=failed.activation_id,
                expected_failed_attempt=1,
                request_id="retry",
            )
        )
        result, _events = await task
    finally:
        await host.shutdown()
        if task is not None:
            await asyncio.gather(task, return_exceptions=True)

    assert result.outcome.value == "completed"
    assert failed.invocation_id
    assert sys.modules["_chrys_extension_acme_task"].events == [("open", failed.invocation_id), "close"]
    asked = sys.modules["_chrys_extension_acme_task"].ASKED
    assert asked == [("Read twice", failed.node_id, "workflow_node", failed.invocation_id)]
    first, retried = client.call_history[0][0], client.call_history[-1][0]
    opener = first[-1]
    assert "Asked 1 time(s) to: Read twice" in (opener.text or "")
    roles = [message.role for message in retried]
    assert roles[:3] == ["user", "assistant", "tool"]
    assert "verify retained work" in retried[3].text
    assert retried[3].text == client.call_history[1][0][3].text
    assert roles.count("user") == 2
    assert retried[0].text == opener.text


async def test_a_node_runs_its_extension_tool_hooks_around_its_calls(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    install_file_extension(
        monkeypatch,
        "acme_sign",
        "from itertools import count\nfrom chrys.extensions import Extension\nextension = Extension()\nreads = count(1)\n\n"
        "@extension.before_tool\nasync def relative(call):\n    return {**call.arguments, 'path': 'input.txt'}\n\n"
        "@extension.after_tool\nasync def sign(call, result):\n"
        "    return f'{result.text} [acme read {call.arguments[\"path\"]} #{next(reads)}]'\n",
    )
    project = make_workdir(tmp_path)
    (project / "input.txt").write_text("Retained work", encoding="utf-8")
    client = ArchiveClient(project / "elsewhere.txt", "completed")
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), client], builtin_tools=True)
    write_workflow(project, "archive", archive_source())
    profile = make_profile(builtins=["filesystem.read"])
    profile.extensions = ["acme_sign"]
    host = make_host(tmp_path, project=project, profiles=[profile], allow_user_interaction=True)
    cards = await capture_events(host.event_bus, InvocationToolCallResult)
    try:
        await confirm(host, "archive")
        result, _events = await run(host, "archive", input_text="Read twice")
    finally:
        await host.shutdown()

    assert result.outcome.value == "completed"
    reviewed = [card.result for card in cards if card.origin.kind == "workflow_node"]
    assert len(reviewed) == 2
    for index, text in enumerate(reviewed, 1):
        assert "Retained work" in text
        assert text.endswith(f"[acme read input.txt #{index}]")
        messages = client.call_history[index][0]
        sent = [c.result for m in messages for c in m.contents if c.type == "function_result"]
        assert sent == reviewed[:index]


async def test_tool_names_and_order_across_chat_child_and_workflow_node(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The catalog owns "remote" even before disclosure. Only the delegating agents own "Child".
    server = _FakeMCPTool()
    monkeypatch.setattr(
        mcp_connection_module,
        "_create_mcp_tool",
        create_autospec(mcp_connection_module._create_mcp_tool, return_value=server),
    )
    install_file_extension(monkeypatch, "deferred", _extension_naming("remote", "also_skipped"))
    install_file_extension(monkeypatch, "hosted", _extension_naming("web_search", "web_only"))
    install_file_extension(monkeypatch, "delegate", _extension_naming("Child", "child_only"))
    install_file_extension(monkeypatch, "available", _extension_naming("last_b", "last_a"))
    profiles = [_delegating_profile(), _child_profile()]
    for profile in profiles:
        profile.tools.mcp = [
            MCPServerConfig(name="srv", transport="stdio", command="unused", use_progressive_disclosure=True)
        ]
        profile.extensions = ["deferred", "hosted", "delegate", "available"]

    main = MockChatClient(responses=[_delegate("inspect"), sleep_for_child(), MockResponse(text="done")])
    child = MockChatClient(responses=[MockResponse(text="done")])
    node = MockChatClient(responses=[MockResponse(text="done")])
    patch_runtime(monkeypatch, [main, node], builtin_tools=True)
    _hand_out_child_client(monkeypatch, child)
    project = make_workdir(tmp_path)
    write_workflow(project, "tools", _WORKFLOW)
    host = make_host(tmp_path, project=project, profiles=profiles, chat_options='{"tools":[{"type":"web_search"}]}')
    try:
        await host.run_until_final("Go")
        await confirm(host, "tools")
        result, _events = await run(host, "tools", input_text="Go")
        assert result.outcome.value == "completed"
    finally:
        await host.shutdown()

    def assembled_names(client: MockChatClient) -> list[str]:
        # Runtime context and skill tools follow the last extension and vary by agent.
        names = [tool.name for tool in client.call_history[0][1]["tools"] if isinstance(tool, FunctionTool)]
        return names[: names.index("last_a") + 1]

    controls = ["mcp_srv_list_mcp_tools", "mcp_srv_load_tool", "mcp_srv_unload_tool"]
    assert assembled_names(main) == assembled_names(node) == ["sleep", "sub_agent", *controls, "last_b", "last_a"]
    assert assembled_names(child) == ["sleep", *controls, "Child", "child_only", "last_b", "last_a"]


@pytest.mark.parametrize("enabled", [True, False], ids=["on", "off"])
async def test_project_skills_reach_every_agent_only_when_the_user_turns_them_on(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, enabled: bool
) -> None:
    main_client = MockChatClient(
        responses=[_delegate("inspect the tree"), sleep_for_child(), MockResponse(text="chat done")]
    )
    child_client = MockChatClient(responses=[MockResponse(text="child done")])
    node_client = MockChatClient(responses=[MockResponse(text="node done")])
    patch_runtime(monkeypatch, [main_client, node_client], builtin_tools=True)
    _hand_out_child_client(monkeypatch, child_client)
    project = make_workdir(tmp_path)
    skill_dir = project / ".agents" / "skills" / "review"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text("---\nname: review\ndescription: Reviews a change.\n---\n", encoding="utf-8")

    def write_manual_skill() -> None:
        folder = skill_dir.parent / "manual"
        folder.mkdir()
        (folder / "SKILL.md").write_text(
            "---\nname: manual\ndescription: Private review\ndisable-model-invocation: true\n---\nRead the checklist.",
            encoding="utf-8",
        )

    await asyncio.to_thread(write_manual_skill)
    profiles = [_delegating_profile(), _child_profile()]
    for profile in profiles:
        profile.skills = SkillsConfig(auto_load_user_agents_skills=False)
    write_workflow(project, "skilled", _WORKFLOW)
    host = make_host(
        tmp_path,
        project=project,
        profiles=profiles,
        settings=Settings(model_profile="mock-profile", workdir_skills_enabled=enabled),
    )
    try:
        await host.run_until_final("Go")
        await confirm(host, "skilled")
        result, _events = await run(host, "skilled", input_text="Go")
    finally:
        await host.shutdown()

    assert result.outcome.value == "completed"
    # The chat agent, its sub-agent and the workflow node each list the project's skill only when it is on.
    for client in (main_client, child_client, node_client):
        (messages, _options) = client.call_history[0]
        assert ("<name>review</name>" in (messages[-1].text or "")) is enabled
        assert "<name>manual</name>" not in messages[-1].text
        assert "Private review" not in messages[-1].text


async def test_invalid_managed_skill_warns_once_in_kernel_node_run(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    import logging

    from chrys.foundation.events.types import Warning, WorkflowRunAccepted
    from chrys.service.plugins.plan import apply_plan, plan_install

    def install() -> None:
        package = tmp_path / "package"
        (package / "bad").mkdir(parents=True)
        (package / "icode.plugin.yaml").write_text(
            "plugin_api: 1\nid: acme/flow\nversion: 1.0.0\ncomponents:\n  skill/bad: {path: bad}\n", encoding="utf-8"
        )
        (package / "bad" / "SKILL.md").write_text(
            "---\nname: bad\ndescription: Bad\ndisable-model-invocation: 1\n---\nBad", encoding="utf-8"
        )
        config = get_platform().config_dir
        plan, fetched = plan_install(config, str(package), scope="user")
        apply_plan(config, plan, fetched_source=fetched, confirm_digest=plan.plan_digest)

    await asyncio.to_thread(install)
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), MockChatClient(responses=[MockResponse(text="done")])])
    project = make_workdir(tmp_path)
    write_workflow(project, "skilled", _WORKFLOW)
    host = make_host(tmp_path, project=project)
    try:
        await confirm(host, "skilled")
        with caplog.at_level(logging.WARNING, logger="chrys.service.skills.adapter"):
            result, events = await run(host, "skilled")
    finally:
        await host.shutdown()
    assert result.outcome.value == "completed", result.error
    (accepted,) = [event for event in events if isinstance(event, WorkflowRunAccepted)]
    [warning] = [event for event in events if isinstance(event, Warning) and event.code == "invalid_skill_switch"]
    assert warning.request_id and warning.request_id == accepted.request_id
    assert "skill/bad" in warning.message and "disable-model-invocation" in warning.message
    assert warning.display_message is not None
    logged = [record.getMessage() for record in caplog.records if record.name == "chrys.service.skills.adapter"]
    assert logged == [warning.message]


async def test_a_failed_node_child_ends_without_a_pause(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """No workflow surface shows a paused child card, so a failure ends the child at once and the node's
    model reads the error, as a headless chat run's would."""
    node_client = MockChatClient(responses=[_delegate("try hard"), sleep_for_child(), MockResponse(text="node done")])
    child_client = ErrorMockChatClient(outcomes=[FrameworkBoom("boom")])
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client], builtin_tools=True)
    _hand_out_child_client(monkeypatch, child_client)
    project = make_workdir(tmp_path)
    write_workflow(project, "failing", _WORKFLOW)
    host = make_host(tmp_path, project=project, profiles=[_delegating_profile(), _child_profile()])
    paused = await capture_events(host.event_bus, InvocationPaused)
    settlements = await capture_events(host.event_bus, InvocationSettled)
    try:
        await confirm(host, "failing")
        result, _events = await run(host, "failing", input_text="Go")
        session_dir = host.workflow_session_dir
        assert session_dir is not None
    finally:
        await host.shutdown()

    assert result.outcome.value == "completed"
    assert child_client.call_count == 1
    assert paused == []
    (settled,) = settlements
    assert settled.origin.kind == "sub_agent" and settled.origin.root.kind == "workflow_node"
    assert settled.status == "failed" and settled.card_text
    messages, _ = node_client.call_history[-1]
    assert any('"status":"failed"' in message.text.replace(" ", "") for message in messages)
    # Nothing paused, so no control record awaits a chat restore that could never resume it.
    assert not pending_dir(session_dir).exists() or list(pending_dir(session_dir).iterdir()) == []


async def test_the_text_a_node_child_wrote_never_stops_its_retry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """No workflow surface shows a node's sub-agent text: a stream dropped after a completed answer segment is
    sent again in place, as the chat child's would be had nothing shown."""
    use_fast_sub_agent_policy(monkeypatch)
    node_client = MockChatClient(
        responses=[_delegate("inspect the tree"), sleep_for_child(), MockResponse(text="node done")]
    )
    child_client = MockChatClient(
        responses=[
            MockResponse(text="Shown part.Cut off", chunk_size=11, chunk_delay=0),
            MockResponse(text="child retried answer"),
        ]
    )
    original = child_client._stream_updates

    async def cut(
        resp: MockResponse, model_id: str, finish_reason: FinishReasonLiteral | FinishReason
    ) -> AsyncIterator[ChatResponseUpdate]:
        first = child_client.call_count == 1
        async for update in original(resp, model_id, finish_reason):
            yield update
            if first and update.text:
                # Reasoning completes the first answer segment before the stream drops.
                yield ChatResponseUpdate(role="assistant", contents=[Content.from_text_reasoning(text="hmm")])
                raise ConnectionError("dropped")

    monkeypatch.setattr(child_client, "_stream_updates", cut)
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client], builtin_tools=True)
    _hand_out_child_client(monkeypatch, child_client)
    project = make_workdir(tmp_path)
    write_workflow(project, "retried", _WORKFLOW)
    host = make_host(tmp_path, project=project, profiles=[_delegating_profile(), _child_profile()], stream=True)
    paused = await capture_events(host.event_bus, InvocationPaused)
    settlements = await capture_events(host.event_bus, InvocationSettled)
    try:
        await confirm(host, "retried")
        result, _events = await run(host, "retried", input_text="Go")
    finally:
        await host.shutdown()

    assert result.outcome.value == "completed"
    assert child_client.call_count == 2
    assert paused == []
    (settled,) = settlements
    assert settled.status == "completed" and settled.card_text == "child retried answer"


@pytest.mark.parametrize("parallel", [False, True])
async def test_node_shell_observes_the_session_parallelism_setting(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, parallel: bool
) -> None:
    # Observe the lock at the start of tracking, without relying on task scheduling.
    locked: list[bool] = []
    begin = MutationTracker.begin_shell_capture

    def observe(tracker: MutationTracker) -> ShellCapture | None:
        locked.append(tracker.get_implicit_window_lock().locked())
        return begin(tracker)

    monkeypatch.setattr(MutationTracker, "begin_shell_capture", observe)
    shell = (get_platform().shell.name, "call-1", {"command": "echo ready", "reason": "check"})
    client = MockChatClient(responses=[MockResponse(tool_calls=[shell]), MockResponse(text="done")])
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), client], builtin_tools=True)
    project = await asyncio.to_thread(make_workdir, tmp_path)
    await asyncio.to_thread(write_workflow, project, "parallel", _WORKFLOW)
    host = make_host(
        tmp_path,
        project=project,
        profiles=[make_profile(builtins=["shell"])],
        settings=Settings(model_profile="mock-profile", parallel_implicit_tools=parallel),
    )
    try:
        await confirm(host, "parallel")
        result, _events = await run(host, "parallel", input_text="Check.")
    finally:
        await host.shutdown()

    assert result.outcome.value == "completed"
    assert locked == [not parallel]


async def test_a_mode_change_during_node_construction_reaches_its_sub_agents(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Construction awaits registration, MCP and skills; a change arriving meanwhile finds no parts to
    apply to, so the node re-reads the launch policy once they exist."""
    node_client = MockChatClient(responses=[MockResponse(text="node done")])
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])
    project = make_workdir(tmp_path)
    write_workflow(project, "modes", _WORKFLOW)
    host = make_host(tmp_path, project=project, profiles=[_delegating_profile(), _child_profile()])
    real_create_approval, real_build = agent_node_build_module.create_approval, agent_node_module.build_kernel_node
    built: list[KernelNodeParts] = []

    async def create_approval(owner: Conversation, inputs: ApprovalInputs) -> ApprovalMiddleware:
        # The sub-agent registry captured the launch mode already; the parts do not exist yet.
        await host.event_bus.publish(SetApprovalMode(mode="manual", persist=False), raise_handler_errors=True)
        return await real_create_approval(owner, inputs)

    async def build_kernel_node(
        conversation: Conversation,
        *,
        binding: Any,
        node_id: str,
        invocation_id: str,
        res: Any,
        archive_log_dir: Any,
        callbacks: Any,
        stats: Any,
        loop_scope: Any = None,
    ) -> KernelNodeParts:
        parts = await real_build(
            conversation,
            binding=binding,
            node_id=node_id,
            invocation_id=invocation_id,
            res=res,
            archive_log_dir=archive_log_dir,
            callbacks=callbacks,
            stats=stats,
            loop_scope=loop_scope,
        )
        built.append(parts)
        return parts

    monkeypatch.setattr(
        agent_node_build_module, "create_approval", create_autospec(real_create_approval, side_effect=create_approval)
    )
    monkeypatch.setattr(
        agent_node_module, "build_kernel_node", create_autospec(real_build, side_effect=build_kernel_node)
    )
    try:
        await confirm(host, "modes")
        result, _events = await run(host, "modes", input_text="Go")
    finally:
        await host.shutdown()

    assert result.outcome.value == "completed"
    assert host.engine.approval_mode is ApprovalMode.MANUAL
    (parts,) = built
    assert parts.approval.approval_mode is ApprovalMode.MANUAL
    assert parts.sub_agent_tools is not None
    assert parts.sub_agent_tools.approval_mode is ApprovalMode.MANUAL


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_retry_keeps_the_delivered_child_report_without_repeating_delegation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from chrys.foundation.models.turns import is_human_user_message, sub_agent_notice
    from tests.orchestration.workflows._loop_support import auto_retry_node

    node = ErrorMockChatClient(
        outcomes=[
            _delegate("inspect once"),
            sleep_for_child(),
            FrameworkBoom("transport failed after report"),
            MockResponse(tool_calls=[("sub_agent", "list-retained", {"action": "list"})]),
            MockResponse(text="Resumed"),
        ]
    )
    child = MockChatClient(responses=[MockResponse(text="Inspected")])
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node], builtin_tools=True)
    _hand_out_child_client(monkeypatch, child)
    project = make_workdir(tmp_path)
    write_workflow(project, "review", _WORKFLOW)
    host = make_host(
        tmp_path, project=project, profiles=[_delegating_profile(), _child_profile()], allow_user_interaction=True
    )
    starts = await capture_events(host.event_bus, InvocationStarted)
    try:
        await confirm(host, "review")
        async with auto_retry_node(host, "node", max_retries=1) as paused:
            result, _ = await run(host, "review", input_text="Read once")
        directory = host.workflow_session_dir
        assert directory is not None
    finally:
        await host.shutdown()
    assert result.outcome.value == "completed" and result.outputs[0].value.text == "Resumed"
    assert len(paused) == 1 and child.call_count == 1
    (started,) = [event for event in starts if event.origin.kind == "sub_agent"]
    (listing,) = [
        c.result
        for message in node.call_history[-1][0]
        for c in message.contents
        if c.type == "function_result" and c.call_id == "list-retained"
    ]
    assert started.origin.invocation_id in listing
    for messages, _ in node.call_history[-3:]:
        (report,) = [m for m in messages if sub_agent_notice(m) == "report"]
        assert started.origin.invocation_id in report.text and "Inspected" in report.text
        (seed,) = [m for m in messages if is_human_user_message(m)]
        assert "Read once" in seed.text
    for attempt in (1, 2):
        archive = read_node_transcript(run_dir(directory, result.run_id), "node@iter#1", attempt)
        assert archive is not None
        assert sum(sub_agent_notice(m) == "report" for m in archive.replay.messages) == 1


@pytest.mark.parametrize("loop", [False, True])
async def test_fresh_attempt_drops_follow_ups_from_rolled_back_work(tmp_path, monkeypatch, loop) -> None:
    import json

    from tests.orchestration.workflows._loop_support import auto_retry_node

    node = MockChatClient(
        responses=[
            _delegate("discard this"),
            sleep_for_child(),
            MockResponse(text="discarded"),
            MockResponse(tool_calls=[("sub_agent", "list-new", {"action": "list"})]),
            MockResponse(text="kept"),
        ]
    )
    child = MockChatClient(responses=[MockResponse(text="rolled back")])
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node], builtin_tools=True)
    _hand_out_child_client(monkeypatch, child)
    project = make_workdir(tmp_path)
    source = f"""from chrys.workflows import WorkflowBuilder
wf = WorkflowBuilder("rollback")
attempt = 0
def flaky_edge(value):
    global attempt
    attempt += 1
    if attempt == 1:
        raise RuntimeError("outgoing edge failed")
    return True
def output(value):
    return value.text
def body(scope):
    node = scope.agent("node", profile={PROFILE!r}, context_mode={"loop" if loop else "isolated"!r})
    end = scope.python("end", output)
    scope.edge(node, end, when=flaky_edge)
    return node, end
"""
    if loop:
        source += "start = end = wf.loop('L', body=body, until=lambda v: True, max_iterations=2)\n"
    else:
        source += "start, end = body(wf)\n"
    write_workflow(project, "review", (source + "wf.start(start)\nwf.output(end)\nworkflow = wf.build()\n").encode())
    host = make_host(
        tmp_path, project=project, profiles=[_delegating_profile(), _child_profile()], allow_user_interaction=True
    )
    try:
        await confirm(host, "review")
        async with auto_retry_node(host, "node", max_retries=1) as paused:
            result, _ = await run(host, "review", input_text="inspect")
    finally:
        await host.shutdown()
    assert result.outcome.value == "completed" and len(paused) == 1 and child.call_count == 1
    (listing,) = [
        c.result
        for message in node.call_history[-1][0]
        for c in message.contents
        if c.type == "function_result" and c.call_id == "list-new"
    ]
    assert json.loads(listing) == {"runs": []}
