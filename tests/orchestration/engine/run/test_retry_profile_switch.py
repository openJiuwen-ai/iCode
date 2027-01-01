# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Bare retries after rebuilding the agent that received a handoff."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest

from chrys.foundation.events.types import (
    AgentProfileSwitch,
    SessionRestore,
    SettingsReload,
    UserInterrupt,
    UserMessage,
    UserRetry,
)
from chrys.orchestration.engine.state.machine import EngineState
from chrys.service.llm.mock import MockChatClient, MockResponse
from chrys.service.state.store import JsonFileStateStore
from tests.orchestration.engine.build.test_profile_switch import _CODE, _complete_turn, _make_registry, _switched_to
from tests.orchestration.engine.run._streaming_helpers import _HeldStreamClient, _Started, _wait_shown
from tests.orchestration.engine.run.test_retry_integration import started_retry_engine
from tests.orchestration.engine.run.test_steer import _HeldTool, _wait_entered
from tests.support.pipeline_helpers import echo_tool
from tests.support.tool_packs import install_tools
from tests.support.waiting import ENGINE_TEST_WAIT_TIMEOUT, with_wait_deadline

if TYPE_CHECKING:
    from pathlib import Path


@pytest.mark.parametrize("rebuild", ["restore", "reload"])
@pytest.mark.parametrize("stop_again", [False, True], ids=["finish", "stop-again"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_bare_retry_retains_profile_handoff(
    tmp_path: Path, agent_engine, monkeypatch: pytest.MonkeyPatch, rebuild: str, stop_again: bool
) -> None:
    """A rebuilt agent replays the recorded handoff without consuming another switch."""
    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "mock-profile")
    store = JsonFileStateStore(tmp_path / "sessions")
    thinking = MockResponse(reasoning_text="thinking", text="Explore answer")
    first = _HeldStreamClient([thinking], hold_after="text_reasoning")
    retry = _HeldStreamClient([thinking, MockResponse(text="New answer")], hold_after="text_reasoning")
    clients = iter([MockChatClient([MockResponse(text="Code answer")]), first, retry, MockChatClient()])
    started = await started_retry_engine(
        agent_engine,
        tmp_path,
        monkeypatch,
        client_factory=lambda: next(clients),
        profile=_CODE,
        agent_registry=_make_registry(),
        state_store=store,
    )
    engine, bus = started.engine, started.bus
    sid = engine.session_id

    async def stop(client: _HeldStreamClient) -> None:
        try:
            await _wait_shown(_Started(engine, bus, started.events, store), client)
            await bus.publish(UserInterrupt(), raise_handler_errors=True)
            await _complete_turn(engine)
        finally:
            client.release.set()
        assert engine.state == EngineState.INTERRUPTED

    await bus.publish(UserMessage(text="baseline"), raise_handler_errors=True)
    await _complete_turn(engine)
    await bus.publish(AgentProfileSwitch(profile_name="Explore", session_id=sid), raise_handler_errors=True)
    await bus.publish(UserMessage(text="review"), raise_handler_errors=True)
    await stop(first)
    rebuild_event = (
        SessionRestore(session_id=sid, apply_saved_model=True)
        if rebuild == "restore"
        else SettingsReload(manual=True, session_id=sid)
    )
    await bus.publish(rebuild_event, raise_handler_errors=True)
    assert started.clients[-1] is retry
    if not stop_again:
        retry.release.set()
    request = UserRetry()
    await bus.publish(request, raise_handler_errors=True)
    assert request.accepted
    if stop_again:
        await stop(retry)
        await bus.publish(UserMessage(text="fresh"), raise_handler_errors=True)
    await _complete_turn(engine)
    assert retry.call_count == (2 if stop_again else 1)
    restore = SessionRestore(session_id=sid)
    await bus.publish(restore, raise_handler_errors=True)
    assert restore.result is not None and restore.result.error is None
    users = [(m.text, _switched_to(m)) for m in engine.history_messages if m.role == "user"]
    assert users == [("baseline", None), ("fresh" if stop_again else "review", "Explore Agent")]
    answer = "New answer" if stop_again else "Explore answer"
    assert any(m.role == "assistant" and m.text == answer for m in engine.history_messages)
    for messages, _ in retry.call_history:
        assert sum(m.text.count("[Agent profile switched from 'Code Agent' to 'Explore Agent']") for m in messages) == 1


@pytest.mark.parametrize("steer", [False, True], ids=["direct", "steered"])
@pytest.mark.parametrize("keep_tool", [False, True], ids=["resend-prompt", "continue-after-tool"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_retry_checkpoint_records_the_agent_that_resumed(
    tmp_path: Path, agent_engine, monkeypatch: pytest.MonkeyPatch, keep_tool: bool, steer: bool
) -> None:
    """A crash after a tool result must retain the same handoff as the final save."""
    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "mock-profile")
    held = _HeldTool()
    install_tools(monkeypatch, [echo_tool, held.tool])
    store = JsonFileStateStore(tmp_path / "sessions")
    thinking = MockResponse(reasoning_text="thinking", text="answer")
    work = MockResponse(tool_calls=[("echo", "first", {"message": "prior work"})])
    first = _HeldStreamClient(
        [work, thinking] if keep_tool else [thinking], hold_after="text_reasoning", hold_stream=2 if keep_tool else 1
    )
    resumed = MockResponse(tool_calls=[("echo", "second", {"message": "new work"})])
    responses = [resumed, thinking]
    if steer:
        responses.insert(0, MockResponse(tool_calls=[("hold", "steered", {"message": "wait"})]))
    retry = _HeldStreamClient(responses, hold_after="text_reasoning", hold_stream=len(responses))
    clients = iter([MockChatClient([MockResponse(text="Code answer")]), first, retry])
    started = await started_retry_engine(
        agent_engine,
        tmp_path,
        monkeypatch,
        client_factory=lambda: next(clients),
        profile=_CODE,
        agent_registry=_make_registry(),
        state_store=store,
    )
    engine, bus = started.engine, started.bus
    sid = engine.session_id
    running = _Started(engine, bus, started.events, store)
    await bus.publish(UserMessage(text="baseline"), raise_handler_errors=True)
    await _complete_turn(engine)
    await bus.publish(AgentProfileSwitch(profile_name="Explore", session_id=sid), raise_handler_errors=True)
    await bus.publish(UserMessage(text="review"), raise_handler_errors=True)
    try:
        await _wait_shown(running, first)
        await bus.publish(UserInterrupt(), raise_handler_errors=True)
        await _complete_turn(engine)
    finally:
        first.release.set()
    await bus.publish(AgentProfileSwitch(profile_name="Code", session_id=sid), raise_handler_errors=True)
    await bus.publish(UserRetry(), raise_handler_errors=True)
    try:
        if steer:
            await _wait_entered(running, held)
            await bus.publish(UserMessage(text="change direction", steer=True), raise_handler_errors=True)
            held.release.set()
        await _wait_shown(running, retry)
        await engine.writer.flush()
        snapshot = await store.load_recovery_session(sid)
    finally:
        held.release.set()
        retry.release.set()
    await _complete_turn(engine)
    assert snapshot is not None
    expected = [("user", None), ("user", "Explore Agent" if keep_tool else "Code Agent")]
    if keep_tool:
        expected.append(("tool", "Code Agent"))
    if steer:
        expected.extend([("tool", None), ("user", None)])
    expected.append(("tool", None))
    for messages in (snapshot["messages"], engine.history_messages):
        assert [(m.role, _switched_to(m)) for m in messages if m.role in ("user", "tool")] == expected
