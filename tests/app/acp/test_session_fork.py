# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Exercise exact and complete forks over the real ACP wire and model pipeline."""

from __future__ import annotations

import asyncio
import json
import socket
from unittest.mock import create_autospec

from acp.agent.connection import AgentSideConnection

from chrys.app.acp.fork_wire import configure_fork_wire
from chrys.app.acp.server import ChrysAcpServer
from chrys.foundation.models.history_markers import ANSWER_SEGMENT_KEY, HistoryMarkerKind
from chrys.foundation.trajectory.metadata import ANALYTICS_ITEM_ID_KEY
from chrys.orchestration.engine.build import builder
from chrys.service.llm.clients import create_client
from chrys.service.state.fork_cursor import cut_fork_state, reply_cursor_id
from chrys.service.trajectory.state import TurnRecord, append_turn
from tests.app.acp._workspace_fixtures import workspace_acp as workspace_acp
from tests.support.rollback_spec import SpecClient, answer


async def test_fork_wire_preserves_only_selected_context(workspace_acp, tmp_path, monkeypatch) -> None:
    model = SpecClient([answer(text) for text in ("first answer", "second answer", "new answer")] * 3)
    monkeypatch.setattr(builder, "create_client", create_autospec(create_client, return_value=model))
    server = ChrysAcpServer(workspace_acp, initial_vision=False)
    agent_sock, client_sock = socket.socketpair()
    reader, writer = await asyncio.open_connection(sock=agent_sock)
    peer_reader, peer_writer = await asyncio.open_connection(sock=client_sock)
    connection = AgentSideConnection(server, writer, reader, listening=False, use_unstable_protocol=True)
    configure_fork_wire(connection, server)
    listening = asyncio.create_task(connection.listen())
    sent = 0

    async def rpc(method, **params):
        nonlocal sent
        sent += 1
        peer_writer.write(
            json.dumps({"jsonrpc": "2.0", "id": sent, "method": method, "params": params}).encode() + b"\n"
        )
        await peer_writer.drain()
        updates = []
        async with asyncio.timeout(15):
            while line := await peer_reader.readline():
                packet = json.loads(line)
                if packet.get("id") == sent:
                    return packet, updates
                if packet.get("method") == "session/update":
                    updates.append(packet["params"])
        raise AssertionError(f"ACP closed before answering {method}")

    def text(prompt):
        return [{"type": "text", "text": prompt}]

    async def prompt(session_id, message):
        result, updates = await rpc("session/prompt", sessionId=session_id, prompt=text(message))
        assert result.get("result", {}).get("stopReason") == "end_turn", result
        return [entry["update"] for entry in updates if entry["sessionId"] == session_id]

    def cursor(updates):
        return next(entry["cursorId"] for entry in updates if entry["sessionUpdate"] == "cursor_update")

    try:
        init, _ = await rpc("initialize", protocolVersion=1, clientCapabilities={"session": {"cursors": {}}})
        assert init["result"]["agentCapabilities"]["sessionCapabilities"]["fork"] == {
            "_meta": {"io.openjiuwen.icode/forkAtCursor": True}
        }
        options = {"cwd": str(tmp_path), "mcpServers": []}
        created, _ = await rpc("session/new", **options)
        assert "result" in created, created
        source = created["result"]["sessionId"]
        first = cursor(await prompt(source, "seed-early"))
        await prompt(source, "seed-later")

        source_session = workspace_acp.get(source)
        assert source_session.reserve_turn()
        try:
            rejected, _ = await rpc("session/fork", sessionId=source, cursorId=first, **options)
            assert rejected["error"]["code"] == -32602
        finally:
            source_session.release_turn()

        full, _ = await rpc("session/fork", sessionId=source, **options)
        cut, fork_updates = await rpc("session/fork", sessionId=source, cursorId=first, **options)
        assert "result" in full, full
        assert "result" in cut, cut
        full_id, cut_id = full["result"]["sessionId"], cut["result"]["sessionId"]
        assert len({source, full_id, cut_id}) == 3
        assert all(not entry["update"]["sessionUpdate"].endswith("_message_chunk") for entry in fork_updates)
        invalid, _ = await rpc("session/fork", sessionId=cut_id, cursorId=first, **options)
        assert invalid["error"]["code"] == -32602

        replay, updates = await rpc("session/load", sessionId=cut_id, **options)
        assert "result" in replay, replay
        assert "seed-early" in json.dumps(updates)
        assert "seed-later" not in json.dumps(updates)
        assert all(entry["sessionId"] == cut_id for entry in updates)

        for session_id, message in ((cut_id, "after-cut"), (full_id, "after-full"), (source, "after-source")):
            previous_calls = len(model.call_history)
            await prompt(session_id, message)
            inputs = [
                "\n".join(entry.text for entry in messages)
                for messages, _ in model.call_history[previous_calls:]
                if any(entry.role == "user" and message in entry.text for entry in messages)
            ]
            assert inputs
            assert all("seed-early" in value for value in inputs)
            assert all(("seed-later" in value) == (session_id != cut_id) for value in inputs)

        closed, _ = await rpc("session/close", sessionId=source)
        assert "result" in closed, closed
        cold, _ = await rpc("session/fork", sessionId=source, **options)
        assert "result" in cold, cold
        assert cold["result"]["sessionId"] not in {source, full_id, cut_id}
    finally:
        await connection.close()
        peer_writer.close()
        await asyncio.gather(listening, peer_writer.wait_closed(), return_exceptions=True)


def test_fork_never_inherits_a_later_summary_moved_before_the_reply() -> None:
    def fold(context_id):
        return {
            "role": "user",
            "additional_properties": {HistoryMarkerKind.KEY: HistoryMarkerKind.SUMMARY, "_block_id": context_id},
        }

    user = {"role": "user", "additional_properties": {ANALYTICS_ITEM_ID_KEY: "user-2"}}
    reply = {
        "role": "assistant",
        "contents": [{"type": "text", "text": "answer", "additional_properties": {ANSWER_SEGMENT_KEY: "segment"}}],
        "additional_properties": {ANALYTICS_ITEM_ID_KEY: "reply-2"},
    }
    earlier, later = fold("earlier"), fold("later")
    earlier_block = {"compressed_context_id": "earlier", "turn_range": [1, 1]}
    later_block = {"compressed_context_id": "later", "turn_range": [3, 3]}
    state = {"messages": [earlier, later, user, reply], "compressed_msgs": [earlier_block, later_block]}
    append_turn(state, TurnRecord(2, "turn-2", opening_item_id="user-2"))
    fork = cut_fork_state(state, "source", reply_cursor_id("source", "reply-2"))
    assert fork["messages"] == [earlier, user, reply]
    assert fork["compressed_msgs"] == [earlier_block]
    assert state["messages"] == [earlier, later, user, reply]
