# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Ordering of ACP history updates, retractions and rollback receipts on one connection."""

from __future__ import annotations

from dataclasses import replace
from unittest.mock import create_autospec

import pytest
from acp import RequestError, text_block

from chrys.kernel import Message
from chrys.orchestration.engine.build import builder
from chrys.service.llm.clients import create_client
from tests.app.acp._workspace_fixtures import connected_acp as connected_acp
from tests.app.acp._workspace_fixtures import save_acp_chat as save_acp_chat
from tests.app.acp._workspace_fixtures import workspace_acp as workspace_acp
from tests.support.async_tasks import running_task, wait_for_started
from tests.support.rollback_spec import SpecClient, answer, ask
from tests.support.waiting import ENGINE_TURN_TIMEOUT, wait_for
from tests.support.workspace_engine import WorkspaceBoundary, before_await


@pytest.mark.parametrize("cold", [False, True], ids=["active", "cold"])
@pytest.mark.parametrize("operation", ["commit_rollback", "retry"])
async def test_slow_load_cannot_send_superseded_answers_after_a_receipt(
    workspace_acp, connected_acp, save_acp_chat, tmp_path, monkeypatch, cold, operation
):
    server, client = connected_acp
    model = SpecClient([answer("PARK:answer"), answer("replacement")])
    monkeypatch.setattr(builder, "create_client", create_autospec(create_client, return_value=model))
    registry = workspace_acp._model_registry
    registry.register(replace(registry.get("mock-profile"), stream=True))
    cwd = str(tmp_path)
    sid = (await server.new_session(cwd=cwd)).session_id
    async with running_task(server.prompt([text_block("question")], session_id=sid)) as turn:
        await wait_for(lambda: model.parked.is_set() or turn.done(), timeout=ENGINE_TURN_TIMEOUT)
        if turn.done():
            await turn
        assert model.parked.is_set() and not turn.done()
        await server.cancel(sid)
        assert (await turn).stop_reason == "cancelled"

    if cold:
        await server.close_session(sid)
    await save_acp_chat("other", tmp_path, messages=[Message("user", ["other question"])])
    client.updates.clear()
    client.ext_notifications.clear()
    slow = WorkspaceBoundary()
    send = client.session_update

    async def slow_send(session_id, update):
        await send(session_id, update)
        if session_id == sid and update.session_update == "user_message_chunk":
            await slow.wait()

    monkeypatch.setattr(client, "session_update", slow_send)

    def answers():
        return [
            n.update for n in client.updates if n.session_id == sid and n.update.session_update == "agent_message_chunk"
        ]

    async def request_params():
        if operation == "retry":
            return {"sessionId": sid}
        params = {"sessionId": sid, "targetTurn": 0}
        preview = await server.ext_method("session/preview_rollback", params)
        return {**params, "previewId": preview["previewId"]}

    params = None if cold else await request_params()
    async with running_task(server.load_session(sid, cwd=cwd)) as loading:
        await wait_for_started(slow.entered, loading, description="first replayed user message")
        await server.load_session("other", cwd=cwd)
        assert any(n.session_id == "other" and n.update.session_update == "user_message_chunk" for n in client.updates)
        assert not loading.done() and not answers()
        if params is None:
            params = await request_params()
        with pytest.raises(RequestError) as conflict:
            await server.ext_method(f"session/{operation}", params)
        assert conflict.value.code == -32602
        details = conflict.value.data["details"]
        assert "replay" in details and "try again" in details
        slow.open()
        await loading

    (old,) = answers()
    assert old.content.text == "partial answer A"
    receipt = await server.ext_method(f"session/{operation}", params)
    history = await server.ext_method("session/history", {"sessionId": sid, "cwd": cwd})
    if operation == "commit_rollback":
        assert receipt["synchronized"] is True
        assert history["messages"] == []
        assert not workspace_acp.get(sid).answer_message_ids
    else:
        assert receipt["stopReason"] == "end_turn"
        retracted = [p for method, p in client.ext_notifications if method == "chrys/messages_retracted"]
        assert retracted == [
            {"sessionId": sid, "turnId": old.field_meta["chrys"]["turnId"], "messageIds": [old.message_id]}
        ]
        replacement = answers()[1:]
        assert "".join(chunk.content.text for chunk in replacement) == "replacement"
        assert all(chunk.message_id != old.message_id for chunk in replacement)
        assert receipt["_meta"]["chrys"]["turnId"] == old.field_meta["chrys"]["turnId"]
        persisted = [row["message"] for row in history["messages"] if row["message"]["role"] == "assistant"]
        text = "".join(part["text"] for message in persisted for part in message["contents"] if part["type"] == "text")
        assert text == "replacement"


async def test_reload_cannot_start_while_rollback_is_synchronizing(workspace_acp, connected_acp, tmp_path, monkeypatch):
    server, client = connected_acp
    sid = (await server.new_session(cwd=str(tmp_path))).session_id
    session = workspace_acp.get(sid)
    await ask(session.host.engine, "first")
    await ask(session.host.engine, "second")
    sync = WorkspaceBoundary()
    before_await(monkeypatch, server, "_replay_rollback", sync.wait)
    async with running_task(server.ext_method("session/rollback", {"sessionId": sid, "targetTurn": 1})) as rollback:
        try:
            await wait_for_started(sync.entered, rollback, description="rollback synchronization")
            assert not session.turns_reserved and not rollback.done()
            with pytest.raises(RequestError) as conflict:
                await server.load_session(sid, cwd=str(tmp_path))
            assert conflict.value.code == -32602 and "try again" in conflict.value.data["details"]
            assert all(method != "chrys/session_restored" for method, _ in client.ext_notifications)
        finally:
            sync.open()
        await rollback
    assert [n.update.content.text for n in client.updates if n.update.session_update == "user_message_chunk"] == [
        "first"
    ]


async def test_cold_load_protects_the_checkpoint_before_observer_setup(
    connected_acp, save_acp_chat, tmp_path, monkeypatch
):
    server, client = connected_acp
    await save_acp_chat("saved", tmp_path, messages=[Message("user", ["saved question"])])
    setup = WorkspaceBoundary()
    before_await(monkeypatch, server, "_watch_session_titles", setup.wait)
    async with running_task(server.load_session("saved", cwd=str(tmp_path))) as loading:
        await wait_for_started(setup.entered, loading, description="cold host published before replay")
        assert not loading.done()
        with pytest.raises(RequestError) as conflict:
            await server.prompt([text_block("too early")], session_id="saved")
        assert conflict.value.code == -32602 and "replay" in conflict.value.data["details"]
        setup.open()
        await loading
    assert [n.update.content.text for n in client.updates if n.update.session_update == "user_message_chunk"] == [
        "saved question"
    ]
    assert (await server.prompt([text_block("continue")], session_id="saved")).stop_reason == "end_turn"
