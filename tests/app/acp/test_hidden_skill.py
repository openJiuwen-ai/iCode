# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""ACP keeps hidden skills out of model catalogs while slash and prose calls still load them."""

from __future__ import annotations

import asyncio
from unittest.mock import create_autospec

import pytest
from acp.helpers import text_block

from chrys.app.acp.server import ChrysAcpServer
from chrys.orchestration import session_defaults
from chrys.service.approval.policy import ApprovalMode
from tests.app import _hidden_skill_support as hidden
from tests.app.acp._server_fakes import _FakeClient
from tests.support.waiting import ENGINE_TURN_TIMEOUT
from tests.support.workspace_engine import running_acp_manager


@pytest.mark.parametrize(("prompt", "slash"), hidden.CASES)
async def test_acp_can_explicitly_invoke_a_hidden_skill(tmp_path, monkeypatch, prompt, slash) -> None:
    skill_root = await asyncio.to_thread(hidden.write_hidden_skill, tmp_path / "skills")
    name, loaded, profiles, models, client, store = hidden.hidden_skill_runtime(tmp_path, monkeypatch, skill_root)
    monkeypatch.setattr(
        session_defaults, "load_settings", create_autospec(session_defaults.load_settings, return_value=loaded)
    )
    async with running_acp_manager(
        loaded,
        profiles,
        models,
        store,
        profile_name=name,
        approval_mode=ApprovalMode.BYPASS,
        process_cwd=str(tmp_path),
    ) as manager:
        server = ChrysAcpServer(manager, initial_vision=False)
        server.on_connect(_FakeClient())
        session = await server.new_session(cwd=str(tmp_path), mcp_servers=[])
        response = await asyncio.wait_for(
            server.prompt([text_block(prompt)], session_id=session.session_id), ENGINE_TURN_TIMEOUT
        )
        assert response.stop_reason == "end_turn"
        hidden.assert_hidden_skill_requests(client, prompt=prompt, slash=slash)
