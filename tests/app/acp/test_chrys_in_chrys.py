# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Nested Chrys ACP frontend smoke test."""

from __future__ import annotations

import asyncio
import contextlib
import json
import shutil
import sys
from collections import defaultdict
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
import yaml
from acp import PROTOCOL_VERSION, RequestError, schema, text_block
from acp.core import DEFAULT_STDIO_BUFFER_LIMIT_BYTES
from acp.stdio import spawn_agent_process
from textual.app import App, ComposeResult

import chrys.orchestration.engine.build.builder as builder_module
from chrys.app.acp.client import SessionExtensions
from chrys.app.tui.theme import TuiVariableDefaultsMixin
from chrys.app.tui.widgets.chat.renderers.sub_agent import SubAgentToolCall
from chrys.foundation.config.settings import Settings
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import (
    ApprovalModeUpdated,
    ApprovalRequest,
    ApprovalResponse,
    AskUserResponse,
    Event,
    InvocationMessage,
    InvocationPaused,
    InvocationProgress,
    InvocationSettled,
    InvocationStarted,
    InvocationToolCallResult,
    InvocationToolCallStart,
    QuestionToUser,
    TurnStarted,
    UserMessage,
)
from chrys.foundation.models.ask_user import AskUserAnswer
from chrys.foundation.platform.files import atomic_write_owner_only_bytes, atomic_write_owner_only_text
from chrys.orchestration.engine.engine import AgentEngine
from chrys.orchestration.session_host import ChrysSessionHost
from chrys.sdk import Cancelled, EndTurn, SetModelProfile, list_workflows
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
from chrys.service.state.store import JsonFileStateStore
from tests.app.acp._server_fakes import _FakeClient
from tests.support import workspace_engine
from tests.support.platform_fakes import platform_with_config_dir
from tests.support.waiting import ENGINE_TEST_WAIT_TIMEOUT, wait_for, with_wait_deadline

_REPO_ROOT = Path(__file__).resolve().parents[3]


class _ScriptedOpenAiServer:
    """Small loopback Chat Completions server used by the nested process."""

    def __init__(self, *, write_path: Path) -> None:
        self._write_path = write_path
        self.waiting = asyncio.Event()
        self.release: asyncio.Event | None = None
        self.requests: list[dict[str, Any]] = []
        self.main_requests: list[dict[str, Any]] = []
        self.errors: list[BaseException] = []
        self._server: asyncio.Server | None = None

    @property
    def base_url(self) -> str:
        server = self._server
        assert server is not None
        socket = server.sockets[0]
        return f"http://127.0.0.1:{socket.getsockname()[1]}/v1"

    async def start(self) -> None:
        self._server = await asyncio.start_server(self._handle, "127.0.0.1", 0)

    async def close(self) -> None:
        server = self._server
        if server is None:
            return
        server.close()
        await server.wait_closed()
        self._server = None

    async def _handle(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            header = await reader.readuntil(b"\r\n\r\n")
            lines = header.decode("ascii").split("\r\n")
            request_line = lines[0].split()
            assert request_line[0] == "POST"
            assert request_line[1].endswith("/chat/completions")
            headers = {
                key.strip().casefold(): value.strip()
                for line in lines[1:]
                if ":" in line
                for key, value in [line.split(":", 1)]
            }
            body = await reader.readexactly(int(headers["content-length"]))
            request = json.loads(body)
            self.requests.append(request)
            if request.get("tools"):
                self.main_requests.append(request)
                if self.release is None:
                    payload = self._response_payload(request, len(self.main_requests))
                else:
                    self.waiting.set()
                    await self.release.wait()
                    payload = self._side_response_payload(len(self.requests))
            else:
                payload = self._side_response_payload(len(self.requests))
            encoded = json.dumps(payload, separators=(",", ":")).encode()
            writer.write(
                b"HTTP/1.1 200 OK\r\n"
                b"Content-Type: application/json\r\n"
                + f"Content-Length: {len(encoded)}\r\n".encode()
                + b"Connection: close\r\n\r\n"
                + encoded
            )
            await writer.drain()
        except BaseException as exc:
            self.errors.append(exc)
        finally:
            writer.close()
            with contextlib.suppress(ConnectionError):
                await writer.wait_closed()

    def _response_payload(self, request: dict[str, Any], index: int) -> dict[str, Any]:
        content: str | None = None
        tool_calls: list[dict[str, Any]] | None = None
        finish_reason = "tool_calls"
        tools = request.get("tools", [])
        names = [tool.get("function", {}).get("name", "") for tool in tools]
        if index == 1:
            write_name = next(
                (
                    tool.get("function", {}).get("name", "")
                    for tool in tools
                    if {"path", "content"}
                    <= tool.get("function", {}).get("parameters", {}).get("properties", {}).keys()
                ),
                "",
            )
            assert write_name
            tool_calls = [
                {
                    "id": "nested-write",
                    "type": "function",
                    "function": {
                        "name": write_name,
                        "arguments": json.dumps(
                            {
                                "path": str(self._write_path),
                                "content": "nested permission bridge",
                            }
                        ),
                    },
                }
            ]
        elif index == 2:
            assert "ask_user" in names
            tool_calls = [
                {
                    "id": "nested-question",
                    "type": "function",
                    "function": {
                        "name": "ask_user",
                        "arguments": json.dumps(
                            {
                                "questions": [
                                    {
                                        "question": "Which color should nested Chrys use?",
                                        "header": "Color",
                                        "options": [
                                            {"label": "Blue", "description": "Use the blue theme."},
                                            {"label": "Green", "description": "Use the green theme."},
                                        ],
                                    },
                                    {
                                        "question": "Which interfaces should be covered?",
                                        "header": "Interfaces",
                                        "options": [{"label": "TUI"}, {"label": "ACP"}],
                                        "multi_select": True,
                                    },
                                    {
                                        "question": "What rollout note should be recorded?",
                                        "header": "Rollout",
                                    },
                                ],
                            }
                        ),
                    },
                }
            ]
        else:
            content = "child result from nested Chrys"
            finish_reason = "stop"

        message: dict[str, Any] = {"role": "assistant", "content": content}
        if tool_calls is not None:
            message["tool_calls"] = tool_calls
        usage_total = (7, 11, 13)[min(index, 3) - 1]
        return {
            "id": f"chatcmpl-nested-{index}",
            "object": "chat.completion",
            "created": 1,
            "model": "nested-mock",
            "choices": [{"index": 0, "message": message, "finish_reason": finish_reason}],
            "usage": {
                "prompt_tokens": usage_total - 2,
                "completion_tokens": 2,
                "total_tokens": usage_total,
            },
        }

    @staticmethod
    def _side_response_payload(index: int) -> dict[str, Any]:
        return {
            "id": f"chatcmpl-side-{index}",
            "object": "chat.completion",
            "created": 1,
            "model": "nested-mock",
            "choices": [
                {
                    "index": 0,
                    "message": {"role": "assistant", "content": "Nested Chrys session"},
                    "finish_reason": "stop",
                }
            ],
            "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
        }


def _write_nested_profiles(config_dir: Path, *, base_url: str) -> None:
    models_dir = config_dir / "models"
    agents_dir = config_dir / "agents"
    models_dir.mkdir(parents=True)
    agents_dir.mkdir(parents=True)
    (models_dir / "nested-mock.yaml").write_text(
        yaml.safe_dump(
            {
                "id": "nested-mock",
                "name": "Nested Mock",
                "provider": "openai",
                "api_style": "chat_completions",
                "model_id": "nested-mock",
                "max_context_tokens": 100_000,
                "max_output_tokens": 1_000,
                "base_url": base_url,
                "api_key": "test-key",
                "stream": False,
            },
            sort_keys=False,
        ),
        encoding="utf-8",
    )
    (agents_dir / "RemoteSmoke.yaml").write_text(
        yaml.safe_dump(
            {
                "id": "remote-smoke",
                "name": "RemoteSmoke",
                "display_name": "Remote Smoke",
                "description": "Nested ACP smoke agent",
                "instructions": "Use the requested tools, then return the final nested result.",
                "model": {"profile_id": "nested-mock"},
                "tools": {"builtins": ["filesystem.write", "ask_user"]},
                "approval": {
                    "default": "require",
                    "overrides": {"ask_user": "skip"},
                    "user_can_override": False,
                },
            },
            sort_keys=False,
        ),
        encoding="utf-8",
    )


@contextlib.asynccontextmanager
async def _remote_session(client: _FakeClient, home: Path, workspace: Path):
    async with spawn_agent_process(
        client,
        sys.executable,
        "-m",
        "chrys.app.cli.app",
        "acp",
        "-a",
        "RemoteSmoke",
        cwd=workspace,
        env={
            "CHRYS_SESSION_TITLE_AUTO": "0",
            "HOME": str(home),
            "USERPROFILE": str(home),
            "APPDATA": str(home / "appdata"),
        },
        transport_kwargs={"stderr": asyncio.subprocess.DEVNULL, "limit": DEFAULT_STDIO_BUFFER_LIMIT_BYTES},
    ) as (agent, _):
        hello = await agent.initialize(
            protocol_version=PROTOCOL_VERSION,
            client_capabilities=schema.ClientCapabilities(field_meta={"chrys": {"modeResult": True}}),
        )
        yield agent, hello


def _workflow_workspace(
    tmp_path: Path, name: str, *, base_url: str = "http://127.0.0.1:1/v1"
) -> tuple[Path, Path, Path, Path]:
    home, workspace = tmp_path / "child", tmp_path / "workspace"
    config = home / "appdata" / "chrys" if sys.platform == "win32" else home / ".chrys"
    _write_nested_profiles(config, base_url=base_url)
    source = workspace / ".chrys" / "workflows" / f"{name}.py"
    source.parent.mkdir(parents=True)
    return home, workspace, config, source


@pytest.mark.asyncio
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_workflow_run_matches_sdk_over_real_stdio(tmp_path: Path) -> None:
    from chrys.orchestration.workflows.catalog import WorkflowCatalog
    from chrys.sdk import workflow_result_payload
    from tests.support.waiting import ENGINE_TURN_TIMEOUT
    from tests.support.workflow_workers import python_workflow

    home, workspace, config, source = _workflow_workspace(tmp_path, "demo")
    atomic_write_owner_only_bytes(
        source,
        python_workflow(
            """import asyncio
async def echo(value, ctx):
    if value.text == 'ask':
        return await ctx.ask('Colour?')
    if value.text == 'wait':
        await asyncio.sleep(3600)
    if value.text == 'fail':
        raise ValueError('expected failure')
    return value.text.upper() * 14000
""",
            "echo",
        ),
    )
    host = ChrysSessionHost(
        profile_name="RemoteSmoke",
        cwd=str(workspace),
        settings=Settings(model_profile="nested-mock"),
        state_store=JsonFileStateStore(tmp_path / "local-sessions"),
    )
    client = _FakeClient()

    def progress():
        return [data for method, data in client.ext_notifications if method == "chrys/workflow_event"]

    try:
        async with _remote_session(client, home, workspace) as (agent, hello):
            sid = (await agent.new_session(cwd=str(workspace))).session_id
            remote = SessionExtensions(agent, hello, sid)
            with pytest.raises(RequestError) as refused:
                await remote.run_workflow("demo")
            assert refused.value.data["code"] == "not_confirmed"
            with pytest.raises(RequestError):
                await agent.ext_method("workflows/run", {"sessionId": sid, "workflowId": "demo", "trust": True})
            assert not progress()

            prepared = await host.preview_workflow(host.workflow_target("demo"), trust=True)
            host.confirm_workflow(prepared)
            # The remote host has its own confirmation ledger.
            WorkflowCatalog(config_dir=config, workdir=workspace).confirm(prepared.preview)
            result = await host.run_workflow_until_final(prepared, input_text="hello")
            local = workflow_result_payload(result, await host.workflow_diagnostics(result), duration=0)
            reply = await remote.run_workflow("demo", input_text="hello")
            assert reply["session_id"] != sid
            assert reply["outputs"][0]["text"] == "HELLO" * 14000  # Exceeds the default 64 KiB pipe reader.
            for key in ("outputs", "diagnostics", "outcome", "reason", "error"):
                assert reply[key] == local[key]
            assert progress()[0]["kind"] == "accepted"
            assert all(
                item["sessionId"] == sid
                and item["workflowSessionId"] == reply["session_id"]
                and item["runId"] == reply["run_id"]
                for item in progress()
            )
            assert any(item.get("state") == "running" for item in progress())
            answered = await remote.run_workflow("demo", input_text="ask")
            assert answered["outputs"][0]["text"] == "ok"
            assert (await remote.run_workflow("demo", input_text="fail"))["outcome"] == "node_failed"

            client.ext_notifications.clear()
            running = asyncio.create_task(remote.run_workflow("demo", input_text="wait"))
            await wait_for(
                lambda: progress() or running.done(), timeout=ENGINE_TURN_TIMEOUT, description="workflow accepted"
            )
            assert not await remote.cancel_workflow(reply["run_id"])
            with pytest.raises(RequestError):
                await remote.run_workflow("demo")
            assert await remote.cancel_workflow(progress()[0]["runId"])
            assert (await running)["outcome"] == "cancelled"
            assert not client.updates or all(
                row.update.session_update != "agent_message_chunk" for row in client.updates
            )
            other = workspace / "other"
            other.mkdir()
            await remote.set_workspace(str(other))
            assert "demo" not in {row.id for row in (await remote.list_workflows())[0]}
            await agent.close_session(session_id=sid)
    finally:
        await host.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("stop", ["", "permission", "question"], ids=["approve", "cancel", "question"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_workflow_permission_settles_over_real_stdio(tmp_path: Path, stop: str) -> None:
    from chrys.orchestration.workflows.catalog import WorkflowCatalog
    from tests.support.waiting import ENGINE_TURN_TIMEOUT

    path = tmp_path / "workspace" / "new.txt"
    model = _ScriptedOpenAiServer(write_path=path)
    release = asyncio.Event()

    async def pending(_session_id, _tool_call):
        await release.wait()
        return schema.RequestPermissionResponse(outcome=schema.DeniedOutcome(outcome="cancelled"))

    async def pending_question(_method, _params):
        await release.wait()
        return {"cancelled": True}

    await model.start()
    try:
        home, workspace, config, source = _workflow_workspace(tmp_path, "check", base_url=model.base_url)
        atomic_write_owner_only_text(
            source,
            "from chrys.workflows import WorkflowBuilder\nwf = WorkflowBuilder('check')\n"
            "node = wf.agent('review', profile='RemoteSmoke')\nwf.start(node)\nwf.output(node)\nworkflow = wf.build()\n",
        )
        catalog = WorkflowCatalog(config_dir=config, workdir=workspace)
        catalog.confirm(await catalog.preview("check", trust=True))
        client = _FakeClient(
            permission_responder=pending if stop == "permission" else None,
            input_responder=pending_question if stop == "question" else None,
        )
        async with _remote_session(client, home, workspace) as (agent, hello):
            sid = (await agent.new_session(cwd=str(workspace))).session_id
            await agent.set_session_mode(mode_id="manual", session_id=sid)
            remote = SessionExtensions(agent, hello, sid)
            running = asyncio.create_task(remote.run_workflow("check", input_text="hi"))
            if stop:
                requests = client.input_requests if stop == "question" else client.permission_requests
                await wait_for(
                    lambda: requests or running.done(),
                    timeout=ENGINE_TURN_TIMEOUT,
                    description=f"node {stop}",
                )
                await agent.cancel(session_id=sid)
            result = await asyncio.wait_for(running, ENGINE_TURN_TIMEOUT)
            assert result["outcome"] == ("cancelled" if stop else "completed")
            assert path.exists() == (stop != "permission")
            [request] = client.permission_requests
            card = request.tool_call
            assert [
                entry.update.status
                for entry in client.updates
                if entry.update.session_update == "tool_call_update" and entry.update.tool_call_id == card.tool_call_id
            ] == ["failed" if stop == "permission" else "completed"]
            assert card.field_meta["chrys"]["workflowSessionId"] == result["session_id"]
            [node] = [
                payload
                for method, payload in client.ext_notifications
                if method == "chrys/workflow_event" and payload.get("state") == "running"
            ]
            assert node["invocationId"] == card.field_meta["chrys"]["invocationId"]
            assert card.tool_call_id != card.field_meta["chrys"]["originalCallId"]
            if stop == "question":
                [withdrawn] = [
                    data
                    for name, data in client.ext_notifications
                    if name == "chrys/workflow_event" and data["kind"] == "input_withdrawn"
                ]
                assert withdrawn["requestId"] == client.input_requests[0][1]["requestId"]
                assert withdrawn["runId"] == result["run_id"]
            await agent.close_session(session_id=sid)
    finally:
        release.set()
        await model.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("stop", ["cancel", "close", "dismiss"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_workflow_input_releases_the_session_on_stop(tmp_path: Path, stop: str) -> None:
    from chrys.orchestration.workflows.catalog import WorkflowCatalog
    from tests.support.waiting import ENGINE_TURN_TIMEOUT
    from tests.support.workflow_workers import python_workflow

    home, workspace, config, source = _workflow_workspace(tmp_path, "question")
    atomic_write_owner_only_bytes(
        source, python_workflow("async def ask(value, ctx):\n    return await ctx.ask('Colour?')\n", "ask")
    )
    catalog = WorkflowCatalog(config_dir=config, workdir=workspace)
    catalog.confirm(await catalog.preview("question", trust=True))
    client = _FakeClient()
    release = asyncio.Event()

    async def answer(method, params):
        if stop != "dismiss":
            await release.wait()
        return {"cancelled": True}

    client.input_responder = answer
    async with _remote_session(client, home, workspace) as (agent, hello):
        sid = (await agent.new_session(cwd=str(workspace))).session_id
        remote = SessionExtensions(agent, hello, sid)
        running = asyncio.create_task(remote.run_workflow("question"))
        try:
            await wait_for(
                lambda: client.input_requests or running.done(), timeout=ENGINE_TURN_TIMEOUT, description="question"
            )
            if stop == "close":
                await asyncio.wait_for(agent.close_session(session_id=sid), ENGINE_TURN_TIMEOUT)
            elif stop == "cancel":
                await agent.cancel(session_id=sid)
            reply = await asyncio.wait_for(running, ENGINE_TURN_TIMEOUT)
            assert reply["outcome"] == "cancelled"
            withdrawn = [
                payload["requestId"]
                for method, payload in client.ext_notifications
                if method == "chrys/workflow_event" and payload["kind"] == "input_withdrawn"
            ]
            assert withdrawn == ([] if stop == "dismiss" else [client.input_requests[0][1]["requestId"]])
            if stop != "close":
                assert "question" in {item.id for item in (await remote.list_workflows())[0]}
                await agent.close_session(session_id=sid)
        finally:
            release.set()


@pytest.mark.asyncio
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_configuration_matches_local_sdk_over_real_stdio(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from chrys.foundation.config.process_env import freeze_process_env
    from chrys.foundation.config.settings_store import load_settings
    from chrys.sdk import (
        ModelProfileEdits,
        SessionDefaults,
        UserAgentProfiles,
        agent_profile_summary,
        model_profile_summary,
    )
    from chrys.service.profiles.models.serializer import profile_to_dict

    home, workspace = tmp_path / "child", tmp_path / "workspace"
    workspace.mkdir()
    for config in (home / ".chrys", home / "appdata" / "chrys"):
        _write_nested_profiles(config, base_url="http://127.0.0.1:1/v1")
    platform = platform_with_config_dir(tmp_path / "local")
    monkeypatch.setattr("chrys.foundation.platform.get_platform", lambda: platform)
    freeze_process_env()  # Opt in to user settings, as the ACP child does at startup.
    defaults = SessionDefaults(load_settings())
    models = ModelProfileEdits(ModelProfileRegistry())
    registry = AgentProfileRegistry()
    registry.load_all()
    profiles = UserAgentProfiles(registry)

    async with _remote_session(_FakeClient(), home, workspace) as (agent, hello):
        sid = (await agent.new_session(cwd=str(workspace))).session_id
        remote = SessionExtensions(agent, hello, sid)
        key = "rollback.snapshots_keep"
        initial = defaults.read([key])[key].base
        for value in (5, None):
            stored = defaults.write(key, value)
            result = await remote.set_config_option("rollback_snapshots_keep", value)
            snapshot = defaults.read([key], session=defaults.for_workspace(str(workspace)))[key]
            row = next(item for item in await remote.settings_options() if item["settingKey"] == key)
            assert stored == snapshot.stored == value
            assert snapshot.session == snapshot.base == (initial if value is None else value)
            assert result["value"] == row["value"] == ("" if stored is None else str(stored))
            assert row["baseValue"] == str(snapshot.base)
            assert row["baseSource"] == snapshot.base_source.name.lower()
            assert row["sessionValue"] == str(snapshot.session)
            assert snapshot.session_source is not None
            assert row["sessionSource"] == snapshot.session_source.name.lower()

        model = ModelProfile(
            id="alt", name="Alternative", model_id="model-2", api_key="private", http_headers='{"X-Token":"private"}'
        )
        local_path = models.save(model)
        saved = await agent.ext_method("profiles/models/write", {"profile": profile_to_dict(model)})
        summary = model_profile_summary(model)
        assert saved["profile"] == summary
        assert {"api_key", "http_headers", "chat_options", "base_url"}.isdisjoint(summary)
        assert summary in (await agent.ext_method("profiles/models/list", {}))["models"]

        data = {"id": "second", "name": "Second", "model": {"profile_id": model.id}, "instructions": "private  \nnotes"}
        local = profiles.write(data)
        saved = await agent.ext_method("profiles/agents/write", {"profile": data})
        assert saved["profile"] == {**agent_profile_summary(local.profile), "builtin": False}
        assert "instructions" not in saved["profile"]
        assert saved["profile"] in (await agent.ext_method("profiles/agents/list", {}))["agents"]
        edit = {**data, "id": "", "description": "Edited"}
        local = profiles.write(edit)
        saved = await agent.ext_method("profiles/agents/write", {"profile": edit})
        assert local.profile.id == saved["profile"]["id"] == "second"
        deleted = await agent.ext_method("profiles/agents/delete", {"name": "Second"})
        assert profiles.delete("Second") == deleted["deleted"] is True
        deleted = await agent.ext_method("profiles/models/delete", {"id": model.id})
        assert models.delete(model.id).deleted == deleted["deleted"] is True
        assert not local.path.exists() and not local_path.exists()
        await agent.close_session(session_id=sid)


@pytest.mark.asyncio
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_rollback_preview_and_commit_match_local_sdk_over_real_stdio(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home, workspace = tmp_path / "child", tmp_path / "workspace"
    workspace.mkdir()
    model = _ScriptedOpenAiServer(write_path=workspace / "unused")
    model.release = asyncio.Event()
    model.release.set()
    loaded, profiles, models = workspace_engine.mock_workspace_runtime(
        monkeypatch,
        client=MockChatClient(responses=[MockResponse(text="Nested Chrys session") for _ in range(2)]),
    )
    host = ChrysSessionHost(
        profile_name=workspace_engine.PROFILE.name,
        cwd=str(workspace),
        loaded_settings=loaded,
        agent_registry=profiles,
        model_registry=models,
        state_store=JsonFileStateStore(tmp_path / "local-sessions"),
        allow_user_interaction=True,
        approval_mode=None,
    )
    client = _FakeClient()
    await model.start()
    try:
        for config in (home / ".chrys", home / "appdata" / "chrys"):
            _write_nested_profiles(config, base_url=model.base_url)
        async with _remote_session(client, home, workspace) as (agent, hello):
            sid = (await agent.new_session(cwd=str(workspace))).session_id
            extensions = SessionExtensions(agent, hello, sid)
            for prompt in ("first", "second"):
                assert isinstance(await host.turns.prompt(prompt), EndTurn)
                assert (await agent.prompt(prompt=[text_block(prompt)], session_id=sid)).stop_reason == "end_turn"
            local_id = models.list_ids()[0]
            update = await host.session_settings.apply(SetModelProfile(profile_id=local_id))
            assert update.applied
            await agent.set_session_model(model_id="nested-mock", session_id=sid)

            marker = workspace / "unexpected"
            source = workspace / ".chrys" / "workflows" / "workshop.py"
            source.parent.mkdir(parents=True, exist_ok=True)
            atomic_write_owner_only_text(source, f"open({str(marker)!r}, 'w').close()")
            local_rows, _ = await asyncio.to_thread(list_workflows, host.workflow_catalog)
            remote_rows, _ = await extensions.list_workflows()
            local_row = next(row for row in local_rows if row.id == "workshop")
            assert next(row for row in remote_rows if row.id == "workshop") == local_row
            assert not marker.exists()
            args = {"sessionId": sid, "targetTurn": 1}
            here = await host.rollbacks.preview(1)
            remote = await extensions.preview_rollback(1)
            assert here.paths == remote.paths == ()
            assert here.target_turn == remote.target_turn == 1
            with pytest.raises(ValueError, match="different session"):
                await extensions.commit_rollback(here)
            with pytest.raises(ValueError, match="different session"):
                await host.rollbacks.commit(remote)
            with pytest.raises(RequestError):
                await agent.ext_method("session/commit_rollback", args)
            for first in (True, False):
                receipt = await host.rollbacks.commit(here)
                wire = await extensions.commit_rollback(remote)
                assert receipt.committed is wire["committed"] is first
                assert wire["synchronized"] is wire["reachedTarget"] is first
                assert (receipt.error.code if receipt.error else None) == wire["errorCode"]
                assert host.engine.current_turn_number == 1
            assert sum(m == "chrys/rollback_result" for m, _ in client.ext_notifications) == 1
            await agent.close_session(session_id=sid)
            await agent.load_session(cwd=str(workspace), session_id=sid)
            history = await extensions.history(str(workspace))
            local_history = await host.history()
            assert local_history is not None
            assert (
                [turn.turn_number for turn in local_history.turns]
                == [row["turnNumber"] for row in history["turns"]]
                == [1]
            )
            assert [item["role"] for item in local_history.messages] == [
                row["message"]["role"] for row in history["messages"]
            ]
            from chrys.sdk import WorkspaceChange

            new_cwd = workspace / "subdir"
            new_cwd.mkdir()
            changed = await host.transitions.apply(
                WorkspaceChange(session_id=host.session_id, primary_cwd=str(new_cwd))
            )
            wire_change = await extensions.set_workspace(str(new_cwd))
            assert changed is not None and changed.workspace_update is not None and changed.error is None
            assert Path(changed.workspace_update.primary_cwd) == Path(wire_change["primaryCwd"]) == new_cwd.resolve()
            assert len(model.main_requests) == 2
            await agent.close_session(session_id=sid)
    finally:
        await host.shutdown()
        await model.close()


@pytest.mark.asyncio
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_local_and_stdio_restore_only_the_confirmed_file_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home, workspace = tmp_path / "child", tmp_path / "workspace"
    workspace.mkdir()
    here, there = workspace / "here.txt", workspace / "there.txt"

    class WriteOnSecondTurn(_ScriptedOpenAiServer):
        def _response_payload(self, request: dict[str, Any], index: int) -> dict[str, Any]:
            return super()._response_payload(request, 1 if index == 2 else 3)

    model = WriteOnSecondTurn(write_path=there)
    profile = replace(workspace_engine.PROFILE, tools=ToolsConfig(builtins=["filesystem.write"]))
    monkeypatch.setattr(workspace_engine, "PROFILE", profile)
    loaded, profiles, models = workspace_engine.mock_workspace_runtime(
        monkeypatch,
        client=MockChatClient(
            responses=[
                MockResponse(text="first"),
                MockResponse(
                    tool_calls=[("write_file", "write", {"path": str(here), "content": "nested permission bridge"})]
                ),
                MockResponse(text="second"),
            ]
        ),
    )
    host = ChrysSessionHost(
        profile_name=profile.name,
        cwd=str(workspace),
        loaded_settings=loaded,
        agent_registry=profiles,
        model_registry=models,
        state_store=JsonFileStateStore(tmp_path / "local"),
    )
    client = _FakeClient()
    await model.start()
    try:
        for config in (home / ".chrys", home / "appdata" / "chrys"):
            _write_nested_profiles(config, base_url=model.base_url)
        async with _remote_session(client, home, workspace) as (agent, hello):
            sid = (await agent.new_session(cwd=str(workspace))).session_id
            remote = SessionExtensions(agent, hello, sid)
            for prompt in ("first", "second"):
                assert isinstance(await host.turns.prompt(prompt), EndTurn)
                assert (await agent.prompt(prompt=[text_block(prompt)], session_id=sid)).stop_reason == "end_turn"
            assert here.read_bytes() == there.read_bytes() == b"nested permission bridge"
            local_entries = await host.diffs.entries(path=str(here), turn=2)
            remote_entries = (await remote.diff(path=str(there), turn=2))["entries"]
            assert len(local_entries) == len(remote_entries) == 1
            local_entry, remote_entry = local_entries[0], remote_entries[0]
            assert local_entry.after_text == remote_entry["afterText"] == "nested permission bridge"
            assert local_entry.operation.value == remote_entry["operation"] == "create"
            assert local_entry.after_hash == remote_entry["afterHash"]

            from chrys.app.tui.util.file_diff import prepare_file_diff

            load_local = prepare_file_diff("--turn 2 here.txt", host.diffs.entries)
            load_remote = prepare_file_diff("--turn 2 there.txt", remote.diff_entries)
            assert load_local is not None and load_remote is not None
            local_file = await load_local()
            remote_file = await load_remote()
            [left] = local_file.per_period_entries[2]
            [right] = remote_file.per_period_entries[2]
            assert (left.rel_path, right.rel_path) == ("here.txt", "there.txt")
            assert left.after_text == right.after_text == local_entry.after_text
            assert left.operation == right.operation == local_entry.operation
            assert left.encoding == right.encoding
            assert left.after_hash == right.after_hash == local_entry.after_hash
            local_view = await host.rollbacks.preview(1)
            remote_view = await remote.preview_rollback(1)
            assert local_view.paths == (str(here),)
            assert remote_view.paths == (str(there),)
            for first in (True, False):
                local = await host.rollbacks.commit(local_view, revert_changes=True, selected_paths=[str(here)])
                assert there.exists() is first
                wire = await remote.commit_rollback(remote_view, revert_changes=True, selected_paths=[str(there)])
                assert local.committed is wire["committed"] is first
                if first:
                    assert local.rollback is not None
                    assert local.rollback.files_reverted == wire["result"]["filesReverted"] == 1
                    assert local.rollback.save_succeeded is wire["saveSucceeded"] is True
                    assert wire["synchronized"]
                assert not here.exists() and not there.exists()
            assert len(model.main_requests) == 3
            assert sum(m == "chrys/rollback_result" for m, _ in client.ext_notifications) == 1
            await agent.close_session(session_id=sid)
    finally:
        await host.shutdown()
        await model.close()


@pytest.mark.asyncio
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_approval_modes_match_local_sdk_over_real_stdio(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Exercise the same choices while idle, waiting for permission and retrying."""
    home, workspace = tmp_path / "child", tmp_path / "workspace"
    workspace.mkdir()
    local_path, remote_path = workspace / "local.txt", workspace / "remote.txt"
    profile = replace(
        workspace_engine.PROFILE,
        tools=ToolsConfig(builtins=["filesystem.write"]),
        approval=ApprovalConfig(default="require", user_can_override=False),
    )
    monkeypatch.setattr(workspace_engine, "PROFILE", profile)
    loaded, profiles, models = workspace_engine.mock_workspace_runtime(
        monkeypatch,
        client=MockChatClient(
            responses=[
                MockResponse(tool_calls=[("write_file", "first", {"path": str(local_path), "content": "test"})]),
                MockResponse(text="Nested Chrys session"),
            ]
        ),
    )
    host = ChrysSessionHost(
        profile_name=profile.name,
        cwd=str(workspace),
        loaded_settings=loaded,
        agent_registry=profiles,
        model_registry=models,
        state_store=JsonFileStateStore(tmp_path / "local-sessions"),
        allow_user_interaction=True,
        approval_mode=None,
    )
    await host.start()
    local = host.engine
    sdk = host.approval_modes
    generation = local.build_generation
    initial_default = local.settings.default_approval_mode
    model = _ScriptedOpenAiServer(write_path=remote_path)
    local_asked, remote_asked = asyncio.Event(), asyncio.Event()
    local_retry, release_retry, cancelled = asyncio.Event(), asyncio.Event(), asyncio.Event()
    observed: list[str] = []

    async def record(event: ApprovalModeUpdated) -> None:
        observed.append(event.mode)

    async def on_request(_event: ApprovalRequest) -> None:
        local_asked.set()

    async def on_remote_request(_session_id, _tool_call):
        remote_asked.set()
        await cancelled.wait()
        return schema.RequestPermissionResponse(outcome=schema.DeniedOutcome(outcome="cancelled"))

    async def hold_retry(event: TurnStarted) -> None:
        if event.is_retry:
            local_retry.set()
            await release_retry.wait()

    await local.event_bus.subscribe(ApprovalModeUpdated, record)
    await local.event_bus.subscribe(ApprovalRequest, on_request)
    await local.event_bus.subscribe(TurnStarted, hold_retry)
    await model.start()
    try:
        for config in (home / ".chrys", home / "appdata" / "chrys"):
            _write_nested_profiles(config, base_url=model.base_url)
        client = _FakeClient(permission_responder=on_remote_request)
        async with _remote_session(client, home, workspace) as (agent, hello):
            sid = (await agent.new_session(cwd=str(workspace))).session_id
            extensions = SessionExtensions(agent, hello, sid)
            other = (await agent.new_session(cwd=str(workspace))).session_id

            def settings_snapshot() -> dict[Path, bytes]:
                return {path: path.read_bytes() for path in home.rglob("settings.yaml")}

            initial = settings_snapshot()

            async def switch(mode: str) -> None:
                result = await sdk.set_mode(mode)
                assert result.default_write is None
                assert result.mode == local.approval_mode.value == mode
                remote = await extensions.set_mode(mode)
                assert remote is not None
                assert remote == replace(result, session_id=sid)
                assert settings_snapshot() == initial

            await switch("manual")
            with pytest.raises(ValueError):
                await sdk.set_mode("invalid")
            with pytest.raises(RequestError) as invalid:
                await agent.set_session_mode(mode_id="invalid", session_id=sid)
            assert invalid.value.code == -32602
            # A pending decision belongs to its request even after switching to bypass.
            async with asyncio.TaskGroup() as tasks:
                prompt = tasks.create_task(agent.prompt(prompt=[text_block("hello")], session_id=sid))
                local_prompt = tasks.create_task(host.turns.prompt("hello"))
                await local_asked.wait()
                await remote_asked.wait()
                for mode in ("manual", "bypass", "bypass"):
                    await switch(mode)
                assert not prompt.done() and local.is_turn_active
                model.release = release_retry
                await host.turns.cancel()
                await agent.cancel(session_id=sid)
            cancelled.set()
            assert isinstance(local_prompt.result(), Cancelled)
            assert prompt.result().stop_reason == "cancelled" and local.can_retry

            # Hold the retry open while two sessions share the same settings file.
            async with asyncio.TaskGroup() as tasks:
                retry = tasks.create_task(extensions.retry())
                local_result = tasks.create_task(host.turns.retry())
                await local_retry.wait()
                await model.waiting.wait()
                try:
                    await switch("bypass")
                    await asyncio.gather(switch("auto"), agent.set_session_mode(mode_id="bypass", session_id=other))
                    await switch("auto")
                finally:
                    release_retry.set()
            assert local_result.result() == EndTurn(final_text="Nested Chrys session")
            assert (
                "".join(
                    item.update.content.text
                    for item in client.updates
                    if item.session_id == sid and item.update.session_update == "agent_message_chunk"
                )
                == local_result.result().final_text
            )
            assert len(model.main_requests) == 2
            assert retry.result()["stopReason"] == "end_turn"
            restored = await agent.load_session(session_id=sid, cwd=str(workspace))
            assert restored.modes.current_mode_id == local.approval_mode.value == "auto"
            peer = await agent.load_session(session_id=other, cwd=str(workspace))
            assert peer.modes.current_mode_id == "bypass"
            await switch("manual")
            await agent.close_session(session_id=other)
            await agent.close_session(session_id=sid)
            with pytest.raises(RequestError):
                await agent.set_session_mode(mode_id="auto", session_id=sid)
        assert not model.errors

        def modes(session_id: str) -> list[str]:
            return [
                item.update.current_mode_id
                for item in client.updates
                if item.session_id == session_id and item.update.session_update == "current_mode_update"
            ]

        assert modes(sid) == observed == ["manual", "manual", "bypass", "bypass", "bypass", "auto", "auto", "manual"]
        assert modes(other) == ["bypass"]
        assert settings_snapshot() == initial
        assert local.build_generation == generation
        assert local.settings.default_approval_mode == initial_default
        assert not local_path.exists() and not remote_path.exists()
    finally:
        cancelled.set()
        release_retry.set()
        await model.close()
        await host.shutdown()


@pytest.mark.integration
@pytest.mark.parametrize("delegated", [True, False], ids=["async", "legacy-sync"])
@pytest.mark.asyncio
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_chrys_acp_sub_agent_bridges_card_permission_question_result_and_usage_once(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    agent_engine: Any,
    delegated: bool,
) -> None:
    chrys = shutil.which("icode", path=str(Path(sys.executable).parent))
    assert chrys is not None
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    write_path = workspace / "nested-smoke.txt"
    mock_server = _ScriptedOpenAiServer(write_path=write_path)
    await mock_server.start()
    child_home = tmp_path / "child-home"
    child_config = child_home / ".chrys"
    child_appdata = tmp_path / "child-appdata"
    _write_nested_profiles(child_config, base_url=mock_server.base_url)
    _write_nested_profiles(child_appdata / "chrys", base_url=mock_server.base_url)

    bus = EventBus()
    captured: dict[type[Event], list[Event]] = defaultdict(list)

    async def collect(event: Event) -> None:
        captured[type(event)].append(event)

    for event_type in (
        InvocationMessage,
        ApprovalModeUpdated,
        ApprovalRequest,
        QuestionToUser,
        InvocationStarted,
        InvocationSettled,
        InvocationPaused,
        InvocationProgress,
        InvocationToolCallResult,
        InvocationToolCallStart,
    ):
        await bus.subscribe(event_type, collect)

    async def approve_nested_tool(event: ApprovalRequest) -> None:
        await bus.publish(
            ApprovalResponse(
                request_id=event.request_id,
                approved=True,
                reason="integration approval",
                session_id=event.session_id,
            )
        )

    async def answer_nested_question(event: QuestionToUser) -> None:
        assert len(event.questions) == 3
        await bus.publish(
            AskUserResponse(
                request_id=event.request_id,
                answers=(
                    AskUserAnswer(values=("Blue",)),
                    AskUserAnswer(values=("TUI", "ACP")),
                    AskUserAnswer(values=("Canary first",)),
                ),
                session_id=event.session_id,
            )
        )

    await bus.subscribe(ApprovalRequest, approve_nested_tool)
    await bus.subscribe(QuestionToUser, answer_nested_question)

    prompt = "run the nested smoke"
    calls = (
        [
            MockResponse(
                tool_calls=[("sub_agent", "delegate-1", {"action": "start", "profile": "Explore", "prompt": prompt})]
            ),
            MockResponse(tool_calls=[("sleep", "pause", {"seconds": 30})]),
        ]
        if delegated
        else [MockResponse(tool_calls=[("Explore", "delegate-1", {"prompt": prompt})])]
    )
    parent_client = MockChatClient(responses=[*calls, MockResponse(text="parent finished")])

    async def create_parent_client(_profile: Any = None, **kwargs: Any) -> MockChatClient:
        parent_client._on_intermediate_text = kwargs.get("on_intermediate_text")
        return parent_client

    monkeypatch.setattr(builder_module, "create_client", create_parent_client)
    monkeypatch.setattr(
        sub_agent_logs,
        "get_platform",
        lambda: platform_with_config_dir(tmp_path / "parent-config"),
    )

    model_registry = ModelProfileRegistry()
    model_registry.register(
        ModelProfile(
            id="parent-mock",
            name="Parent Mock",
            provider="mock",
            model_id="parent-mock",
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
            agents=[SubAgentRef(profile="Nested Chrys", tool_name="Explore")],
        ),
    )
    child_env = {
        "HOME": str(child_home),
        "USERPROFILE": str(child_home),
        "APPDATA": str(child_appdata),
        "CHRYS_MODEL_PROFILE": "nested-mock",
        "CHRYS_SESSION_ROOT_DIR": str(tmp_path / "child-sessions"),
        "OPENAI_API_KEY": "test-key",
        "NO_PROXY": "127.0.0.1,localhost",
        "no_proxy": "127.0.0.1,localhost",
    }
    external = AgentProfile(
        name="Nested Chrys",
        display_name="Nested Chrys",
        sub_agent_only=True,
        acp=AcpAgentConfig(
            command=chrys,
            args=[
                "acp",
                "--agent",
                "RemoteSmoke",
                "--approval",
                "manual",
                "-C",
                str(workspace),
            ],
            env=child_env,
            cwd=str(_REPO_ROOT),
            allow_external_cwd=True,
            handshake_timeout_seconds=20,
            idle_timeout_seconds=30,
        ),
    )
    agent_registry = AgentProfileRegistry()
    agent_registry.register(parent)
    agent_registry.register(external)
    engine: AgentEngine = agent_engine(
        bus,
        async_subagents=delegated,
        settings=Settings(model_profile="parent-mock", default_approval_mode="manual"),
        agent_registry=agent_registry,
        model_registry=model_registry,
        state_store=JsonFileStateStore(tmp_path / "parent-sessions"),
    )

    class CardApp(TuiVariableDefaultsMixin, App[None]):
        def compose(self) -> ComposeResult:
            yield SubAgentToolCall("delegate-1", "Explore", args={"prompt": "run the nested smoke"})

    try:
        await engine.start(parent)
        async with CardApp().run_test() as pilot:
            card = pilot.app.query_one(SubAgentToolCall)

            async def show_inner_start(event: InvocationToolCallStart) -> None:
                if event.origin.kind != "sub_agent":
                    return
                await card.add_inner_tool_start(
                    event.call_id,
                    event.tool_name,
                    event.args,
                    tool_kind=event.tool_kind,
                )

            async def show_inner_result(event: InvocationToolCallResult) -> None:
                if event.origin.kind != "sub_agent":
                    return
                card.complete_inner_tool(
                    event.call_id,
                    event.result,
                    event.duration_ms,
                    event.image_contents,
                    metadata=event.metadata,
                )

            async def show_progress(event: InvocationProgress) -> None:
                if event.origin.kind != "sub_agent":
                    return
                card.update_progress(
                    event.tool_call_count,
                    event.total_tokens,
                    event.total_usage_tokens,
                    event.usage_unreported_attempts,
                )

            async def show_parent_result(event: InvocationToolCallResult) -> None:
                if not delegated and event.origin.kind == "turn" and event.tool_name == "Explore":
                    card.set_complete(
                        event.result,
                        event.duration_ms,
                        metadata=event.metadata,
                    )

            async def show_settled(event: InvocationSettled) -> None:
                card.set_complete(event.card_text, event.duration_ms)

            await bus.subscribe(InvocationSettled, show_settled)
            await bus.subscribe(InvocationToolCallStart, show_inner_start)
            await bus.subscribe(InvocationToolCallResult, show_inner_result)
            await bus.subscribe(InvocationProgress, show_progress)
            await bus.subscribe(InvocationToolCallResult, show_parent_result)

            await bus.publish(UserMessage(text="Delegate to nested Chrys"))
            try:
                await wait_for(
                    lambda: parent_client.call_count == len(calls) + 1 or bool(captured[InvocationPaused]),
                    timeout=40,
                    description="nested ACP parent completion or pause",
                )
            except AssertionError as wait_error:
                controllers = (
                    list(engine.current.loaded.sub_agent_tools._controllers.values())
                    if engine.current.loaded.sub_agent_tools
                    else []
                )
                stderr = ""
                if controllers and controllers[0].last_spec is not None:
                    stderr_path = controllers[0].last_spec.stderr_log_path
                    if stderr_path.is_file():
                        stderr = stderr_path.read_text(encoding="utf-8", errors="replace")
                pytest.fail(
                    "nested ACP turn did not complete: "
                    f"parent_calls={parent_client.call_count}, "
                    f"http_requests={len(mock_server.requests)}, "
                    f"events={{{', '.join(f'{kind.__name__}: {len(events)}' for kind, events in captured.items())}}}, "
                    f"stderr={stderr}; wait={wait_error}"
                )
            pauses = [
                event
                for event in captured[InvocationPaused]
                if (isinstance(event, InvocationPaused) and event.origin.kind == "sub_agent")
            ]
            diagnostic = ""
            if pauses and pauses[-1].diagnostic_path:
                diagnostic = Path(pauses[-1].diagnostic_path).read_text(encoding="utf-8", errors="replace")
            assert not pauses, f"{pauses[-1].last_error}\n{diagnostic}"
            await engine.wait_for_run_task()
            await wait_for(lambda: card.status == "complete", description="completed nested subagent card")

            results = [
                event
                for event in captured[InvocationToolCallResult]
                if (isinstance(event, InvocationToolCallResult) and event.origin.kind == "turn")
                and event.tool_name == "Explore"
            ]
            assert len(results) == 1
            expected = "child result from nested Chrys"
            if delegated:
                (settlement,) = captured[InvocationSettled]
                assert settlement.status == "completed" and settlement.card_text == expected
                assert json.loads(results[0].result) == {"run_id": settlement.origin.invocation_id}
                assert any(expected in message.text for message in parent_client.call_history[-1][0])
            else:
                assert results[0].result == expected
            assert card.result_text == expected
            assert card._total_inner_calls == 2
            assert card._completed_inner_calls == 2
            assert card._progress_total_usage_tokens == 31

        approvals = [event for event in captured[ApprovalRequest] if isinstance(event, ApprovalRequest)]
        questions = [event for event in captured[QuestionToUser] if isinstance(event, QuestionToUser)]
        assert len(approvals) == 1
        assert approvals[0].tool_kind == ""
        assert approvals[0].tool_name.startswith("acp:")
        assert approvals[0].args["path"] == str(write_path)
        if delegated:
            assert not questions
        else:
            assert len(questions) == 1
            assert tuple(question.question for question in questions[0].questions) == (
                "Which color should nested Chrys use?",
                "Which interfaces should be covered?",
                "What rollout note should be recorded?",
            )
            assert [option.label for option in questions[0].questions[0].options] == ["Blue", "Green"]

        assert len(mock_server.main_requests) == 3
        nested_messages = json.dumps(mock_server.main_requests[2]["messages"])
        if delegated:
            assert "Canary first" not in nested_messages
        else:
            assert "responses" in nested_messages
            assert "Canary first" in nested_messages
        assert not mock_server.errors
        assert write_path.read_text(encoding="utf-8") == "nested permission bridge"
        progress = [
            event
            for event in captured[InvocationProgress]
            if (isinstance(event, InvocationProgress) and event.origin.kind == "sub_agent")
        ]
        assert progress[-1].total_usage_tokens == 31
        assert progress[-1].usage_unreported_attempts == 0
        # The child reports a cumulative 7 + 11 + 13 token snapshot. The
        # external-usage callback must add that authoritative total once.
        assert engine.session.runtime_meta.total_session_tokens == 31
    finally:
        await mock_server.close()
