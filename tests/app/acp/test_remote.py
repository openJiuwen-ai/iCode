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
import yaml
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

    async def pick_session(
        self, sessions: list[schema.SessionInfo], *, previous: bool, more: bool
    ) -> schema.SessionInfo:
        return sessions[0]

    async def approve(self, call: schema.ToolCallUpdate, options: list[schema.PermissionOption]) -> str:
        return next(o.option_id for o in options if o.kind == "allow_once")

    async def ask(
        self, request_id: str, questions: tuple[AskUserQuestion, ...], caller: str
    ) -> tuple[AskUserAnswer, ...]:
        self.questions.append(request_id)
        return tuple(AskUserAnswer(values=(value,)) for value in ("Blue", "TUI", "ready"))


@pytest.mark.parametrize("agent_bound", [False, True])
async def test_remote_model_override_is_session_only(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_bound: bool
) -> None:
    home, workspace, config, _ = _workflow_workspace(tmp_path, "remote")
    if not agent_bound:
        # An agent binding would mask a change to the process default in the next session.
        path = config / "agents" / "RemoteSmoke.yaml"
        agent = yaml.safe_load(path.read_text(encoding="utf-8"))
        del agent["model"]
        path.write_text(yaml.safe_dump(agent), encoding="utf-8")
    models = config / "models"
    second = yaml.safe_load((models / "nested-mock.yaml").read_text(encoding="utf-8"))
    second.update(id="second", name="Second", model_id="second")
    (models / "second.yaml").write_text(yaml.safe_dump(second), encoding="utf-8")
    settings = config / "settings.yaml"
    settings.write_text("model: {profile: {active: nested-mock}}\n", encoding="utf-8")
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    monkeypatch.setenv("APPDATA", str(home / "appdata"))
    command = [sys.executable, "-m", "chrys.app.cli.app", "acp", "-a", "RemoteSmoke"]
    session = RemoteSession(_View(), str(workspace))
    async with asyncio.timeout(ENGINE_TEST_WAIT_TIMEOUT), session.connect(command):
        # Startup migrations finish before the first choice.
        saved = settings.read_bytes()
        assert session.models and session.models.current_model_id == "nested-mock"
        assert "second" in {m.model_id for m in session.models.available_models}
        for target in ("second", "nested-mock"):
            await session.set_model(target)
            runtime = await session._agent.ext_method("chrys/session_runtime", {"sessionId": session.session_id})
            assert session.models.current_model_id == runtime["modelProfileId"] == target
            other = await session._agent.new_session(cwd=str(workspace), mcp_servers=[])
            assert other.models.current_model_id == "nested-mock"
            await session._agent.close_session(session_id=other.session_id)
            assert settings.read_bytes() == saved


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
                assert not session._state._incoming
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


@pytest.mark.parametrize(
    ("caps", "missing"),
    [({"loadSession": True}, "session/list"), ({"sessionCapabilities": {"list": {}}}, "session/load")],
)
async def test_resume_requires_both_capabilities(caps, missing) -> None:
    peer = """
import json, sys
hello = json.loads(sys.stdin.readline())
print(json.dumps({"jsonrpc":"2.0", "id":hello["id"], "result":{
    "protocolVersion":hello["params"]["protocolVersion"], "agentCapabilities":json.loads(sys.argv[1])
}}), flush=True)
"""
    session = RemoteSession(_View(), "/remote", resume=True)
    with pytest.raises(NotImplementedError, match=missing):
        async with session.connect([sys.executable, "-u", "-c", peer, json.dumps(caps)]):
            pytest.fail("resume opened a session without the required capabilities")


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


_PEER = """
import json, sys
def read():
    return json.loads(sys.stdin.readline())
def send(**message):
    print(json.dumps({"jsonrpc":"2.0", **message}), flush=True)
def chunk(index):
    update = {"sessionUpdate":"agent_message_chunk", "content":{"type":"text","text":str(index)}}
    send(method="session/update", params={"sessionId":"slow","update":update})
hello = read()
send(id=hello["id"], result={"protocolVersion":hello["params"]["protocolVersion"],"agentCapabilities":{"loadSession":True}})
opening = read()
"""


async def test_slow_display_preserves_order_without_delaying_withdrawal_or_cancel() -> None:
    peer = (
        _PEER
        + """
send(id=opening["id"], result={"sessionId":"slow"})
prompt = read()
for i in range(512):
    chunk(i)
send(method="_chrys/input_withdrawn", params={"sessionId":"slow","requestId":"q"})
assert read()["method"] == "session/cancel"
send(id=prompt["id"], result={"stopReason":"cancelled"})
chunk(512)
send(id=read()["id"], result={})
"""
    )
    release = asyncio.Event()
    withdrawn = asyncio.Event()
    report = asyncio.Event()
    finish = asyncio.Event()

    class Slow(_View):
        async def notice(self, method, params):
            assert method == "chrys/input_withdrawn" and params["requestId"] == "q"
            withdrawn.set()

        async def update_session(self, update):
            if update.content.text == "512":
                report.set()
                await finish.wait()
            else:
                await release.wait()
            self.updates.append(int(update.content.text))

    view = Slow()
    session = RemoteSession(view, "/workspace")
    async with asyncio.timeout(ENGINE_TEST_WAIT_TIMEOUT), session.connect([sys.executable, "-u", "-c", peer]):
        prompt = asyncio.create_task(session.prompt("go"))
        await withdrawn.wait()
        assert not view.updates
        await session.cancel()
        assert await prompt == "cancelled"
        drain = asyncio.create_task(session.drain())
        await asyncio.sleep(0)
        assert not drain.done()
        release.set()
        await report.wait()
        await drain
        assert view.updates == list(range(512))
        finish.set()
    assert not session._queue.sizes


async def test_history_replay_waits_for_last_chunk(monkeypatch) -> None:
    # Loading a long session must work even when the first render yields to the reader.
    monkeypatch.setattr("chrys.app.acp.remote._MAX_PENDING", 8)

    class Replay(_View):
        async def update_session(self, update):
            await asyncio.sleep(0)
            await super().update_session(update)

    peer = (
        _PEER
        + """
for i in range(2048):
    chunk(i)
send(id=opening["id"], result={})
send(id=read()["id"], result={"stopReason":"end_turn"})
send(id=read()["id"], result={})
"""
    )
    view = Replay()
    session = RemoteSession(view, "/workspace", "slow")
    async with asyncio.timeout(ENGINE_TEST_WAIT_TIMEOUT), session.connect([sys.executable, "-u", "-c", peer]):
        assert [int(u.content.text) for u in view.updates if isinstance(u, schema.AgentMessageChunk)] == list(
            range(2048)
        )
        assert session._queue.pending_bytes == 0
        assert await session.prompt("continue") == "end_turn"


@pytest.mark.parametrize(("limit", "value"), [("_MAX_PENDING", 3), ("DEFAULT_STDIO_BUFFER_LIMIT_BYTES", 480)])
async def test_display_overload_disconnects_without_waiting_for_render(monkeypatch, limit, value) -> None:
    peer = (
        _PEER
        + """
send(id=opening["id"], result={"sessionId":"slow"})
read()
for i in range(4):
    chunk(i)
sys.stdin.read()
"""
    )

    class Blocked(_View):
        async def update_session(self, update):
            await asyncio.Event().wait()

    session = RemoteSession(Blocked(), "/workspace")
    async with asyncio.timeout(ENGINE_TEST_WAIT_TIMEOUT):
        with pytest.raises(ConnectionError, match="exceeded the display buffer"):
            async with session.connect([sys.executable, "-u", "-c", peer]):
                monkeypatch.setattr("chrys.app.acp.remote." + limit, value)
                await session.prompt("go")
    assert not session._queue.sizes


async def test_display_failure_stops_the_replay() -> None:
    class Broken(_View):
        async def update_session(self, update):
            self.updates.append(update)
            raise ValueError("cannot mount")

    view = Broken()
    peer = (
        _PEER
        + """
chunk(0)
chunk(1)
send(id=opening["id"], result={})
sys.stdin.read()
"""
    )
    async with asyncio.timeout(ENGINE_TEST_WAIT_TIMEOUT):
        with pytest.raises(ConnectionError, match="cannot mount"):
            async with RemoteSession(view, "/workspace", "slow").connect([sys.executable, "-u", "-c", peer]):
                pytest.fail("incomplete replay accepted")
    assert len(view.updates) == 1


async def test_workflow_cancel_does_not_move_the_run_reply_boundary() -> None:
    from chrys.app.acp.remote import _ConnectionState

    state = _ConnectionState()
    state.register_outgoing(1, "_workflows/run")
    state.register_outgoing(2, "_workflows/cancel")
    state.received = 1
    state.resolve_outgoing(1, {"outcome": "cancelled"})
    state.received = 2
    state.resolve_outgoing(2, {"cancelled": True})
    assert state.reply_boundary == 1


async def test_disconnect_during_prompt_waits_for_received_updates() -> None:
    from chrys.app.acp.remote import _ConnectionState

    state = _ConnectionState()
    state.register_outgoing(1, "session/prompt")
    state.received = 1
    state.reject_all_outgoing(ConnectionError("lost connection"))
    assert state.reply_boundary == 1
    state.displayed()
    assert state.closed.is_set()


async def test_completed_reply_survives_peer_exit() -> None:
    peer = (
        _PEER
        + """
send(id=opening["id"], result={"sessionId":"slow"})
prompt = read()
chunk(0)
send(id=prompt["id"], result={"stopReason":"refusal"})
chunk(1)
"""
    )

    class Slow(_View):
        async def update_session(self, update):
            await release[int(update.content.text)].wait()
            self.updates.append(update.content.text)

    release = [asyncio.Event(), asyncio.Event()]
    view = Slow()
    session = RemoteSession(view, "/workspace")
    async with (
        asyncio.timeout(ENGINE_TEST_WAIT_TIMEOUT),
        session.connect([sys.executable, "-u", "-c", peer]) as disconnected,
    ):
        assert await session.prompt("go") == "refusal"
        reader = session._agent._conn._recv_task
        assert reader is not None
        await reader
        assert disconnected.is_set()
        release[0].set()
        await session.drain()
        # The reply is complete, but EOF must also drain the later notification.
        assert view.updates == ["0"]
        release[1].set()
    assert view.updates == ["0", "1"]


async def test_broken_sender_stops_render_before_discarding_updates(monkeypatch) -> None:
    from acp.task import MessageSender

    async def broken_close(self):
        raise BrokenPipeError

    monkeypatch.setattr(MessageSender, "close", broken_close)
    started = asyncio.Event()
    stopped = asyncio.Event()

    class Slow(_View):
        async def update_session(self, update):
            started.set()
            try:
                await asyncio.Event().wait()
            finally:
                stopped.set()

    peer = (
        _PEER
        + """
send(id=opening["id"], result={"sessionId":"slow"})
chunk(0)
send(id=read()["id"], result={})
sys.stdin.read()
"""
    )
    session = RemoteSession(Slow(), "/workspace")
    async with asyncio.timeout(ENGINE_TEST_WAIT_TIMEOUT), session.connect([sys.executable, "-u", "-c", peer]):
        await started.wait()
    assert stopped.is_set()
