# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shared fixtures for workspace-backed ACP sessions."""

from __future__ import annotations

from collections.abc import AsyncIterator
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
