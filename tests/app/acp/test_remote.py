# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Remote frontend with a real ACP subprocess and a loopback model."""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from typing import Any
from uuid import UUID

import pytest
from acp import schema

from chrys.app.acp.remote import RemoteSession
from chrys.foundation.models.ask_user import AskUserAnswer, AskUserQuestion
from tests.app.acp.test_chrys_in_chrys import _ScriptedOpenAiServer, _workflow_workspace
from tests.support.waiting import ENGINE_TEST_WAIT_TIMEOUT


class _View:
    def __init__(self) -> None:
        self.updates: list[object] = []
        self.questions: list[str] = []

    async def update_session(self, update: object) -> None:
        self.updates.append(update)

    async def notice(self, method: str, params: dict[str, Any]) -> None:
        self.updates.append((method, params))

    async def approve(self, call: schema.ToolCallUpdate, options: list[schema.PermissionOption]) -> str:
        return next(o.option_id for o in options if o.kind == "allow_once")

    async def ask(
        self, request_id: str, questions: tuple[AskUserQuestion, ...], caller: str
    ) -> tuple[AskUserAnswer, ...]:
        self.questions.append(request_id)
        return tuple(AskUserAnswer(values=(value,)) for value in ("Blue", "TUI", "ready"))


async def test_remote_session_round_trip(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    target = tmp_path / "workspace" / "result.txt"
    server = _ScriptedOpenAiServer(write_path=target)
    await server.start()
    try:
        home, workspace, _, _ = await asyncio.to_thread(
            _workflow_workspace, tmp_path, "remote", base_url=server.base_url
        )
        monkeypatch.setenv("HOME", str(home))
        monkeypatch.setenv("USERPROFILE", str(home))
        monkeypatch.setenv("APPDATA", str(home / "appdata"))
        command = [sys.executable, "-m", "chrys.app.cli.app", "acp", "-a", "RemoteSmoke"]
        view = _View()
        session = RemoteSession(view, str(workspace))
        async with asyncio.timeout(ENGINE_TEST_WAIT_TIMEOUT):
            async with session.connect(command):
                receipt = await session.extensions.set_mode("manual")
                assert receipt and receipt.mode == "manual"
                assert await session.prompt("write and ask") == "end_turn"
                await session.drain()
                assert len(view.questions) == 1
                assert await asyncio.to_thread(target.read_text) == "nested permission bridge"
                assert any(isinstance(u, schema.AgentMessageChunk) for u in view.updates)
            replay = _View()
            # Use the other accepted spelling, then exercise both standard and extended requests.
            saved = UUID(session.session_id)
            alias = str(saved) if "-" not in session.session_id else saved.hex
            restored = RemoteSession(replay, str(workspace), alias.upper())
            async with restored.connect(command):
                assert any(isinstance(u, schema.UserMessageChunk) for u in replay.updates)
                assert any(isinstance(u, schema.AgentMessageChunk) for u in replay.updates)
                assert not replay.questions
                assert await restored.prompt("after restore") == "end_turn"
                receipt = await restored.extensions.set_mode("manual")
                assert receipt and receipt.session_id == session.session_id
    finally:
        await server.close()


@pytest.mark.parametrize(("version", "session_id"), [(999, None), (999, "restore"), (True, None), (1.0, "restore")])
async def test_incompatible_handshake_never_opens_a_session(tmp_path: Path, version, session_id) -> None:
    peer = """
import json, sys
from pathlib import Path
request = json.loads(sys.stdin.readline())
print(json.dumps({"jsonrpc":"2.0", "id": request["id"], "result":{
    "protocolVersion": json.loads(sys.argv[1]), "agentCapabilities":{"loadSession":True}
}}), flush=True)
line = sys.stdin.readline()
if line:
    Path(sys.argv[2]).write_text(line, encoding="utf-8")
"""
    attempted = tmp_path / "opened"
    session = RemoteSession(_View(), str(tmp_path), session_id)
    command = [sys.executable, "-u", "-c", peer, json.dumps(version), str(attempted)]
    with pytest.raises(ValueError, match="protocol version"):
        async with session.connect(command):
            pytest.fail("incompatible peer opened a session")
    assert not attempted.exists()
