# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shared fixtures for workspace-backed ACP sessions."""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from functools import partial
from pathlib import Path
from unittest.mock import create_autospec

import pytest

from chrys.app.acp.server import ChrysAcpServer
from chrys.app.acp.session_manager import AcpSessionManager
from chrys.orchestration import session_defaults
from chrys.service.approval.policy import ApprovalMode
from chrys.service.state.store import JsonFileStateStore
from chrys.service.workspaces.registry import WorkspaceRegistry
from tests.app.acp._server_fakes import _FakeClient
from tests.support.rollback_spec import PROFILE
from tests.support.workspace_engine import mock_workspace_runtime, running_acp_manager
from tests.support.workspace_registry import save_chat_session


@pytest.fixture
async def workspace_acp(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> AsyncIterator[AcpSessionManager]:
    loaded, profiles, models = mock_workspace_runtime(monkeypatch)
    monkeypatch.setattr(
        session_defaults, "load_settings", create_autospec(session_defaults.load_settings, return_value=loaded)
    )
    async with running_acp_manager(
        loaded,
        profiles,
        models,
        JsonFileStateStore(tmp_path / "sessions", workspace_registry=WorkspaceRegistry()),
        profile_name=PROFILE.name,
        approval_mode=ApprovalMode.BYPASS,
        process_cwd=str(tmp_path),
    ) as manager:
        yield manager


@pytest.fixture
def save_acp_chat(workspace_acp):
    return partial(save_chat_session, workspace_acp.state_store, profile=PROFILE.name)


@pytest.fixture
def connected_acp(workspace_acp):
    server = ChrysAcpServer(workspace_acp, initial_vision=False)
    client = _FakeClient()
    server.on_connect(client)
    return server, client


@pytest.fixture
async def acp_wire(workspace_acp, monkeypatch):
    async with _acp_connection(workspace_acp, monkeypatch) as connection:
        yield connection


@asynccontextmanager
async def _acp_connection(workspace_acp, monkeypatch):
    """Run the production ACP transport over a local stream pair."""
    import asyncio
    import socket

    from chrys.app.cli import acp as acp_cli
    from tests.support.async_tasks import running_task

    agent_socket, client_socket = socket.socketpair()
    agent_input, agent_output = await asyncio.open_connection(sock=agent_socket)
    client_input, client_output = await asyncio.open_connection(sock=client_socket)

    async def streams(**kwargs):
        return agent_input, agent_output

    monkeypatch.setattr(acp_cli, "stdio_streams", streams)
    server = ChrysAcpServer(workspace_acp, initial_vision=False)
    next_id = 0

    async def request(method, **params):
        nonlocal next_id
        next_id += 1
        frame = {"jsonrpc": "2.0", "id": next_id, "method": method, "params": params}
        client_output.write(json.dumps(frame).encode() + b"\n")
        await client_output.drain()
        notices = []
        async with asyncio.timeout(10):
            while line := await client_input.readline():
                message = json.loads(line)
                if message.get("id") == next_id:
                    return message, notices
                notices.append(message)
        pytest.fail(f"ACP stream closed before answering {method}")

    try:
        async with running_task(acp_cli._serve_agent(server)):
            initialized, _ = await request("initialize", protocolVersion=1)
            assert "result" in initialized
            yield server, request
    finally:
        for writer in (client_output, agent_output):
            writer.close()
        await asyncio.gather(client_output.wait_closed(), agent_output.wait_closed())
