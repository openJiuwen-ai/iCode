# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Runtime boundary regressions from the sandbox review."""

from __future__ import annotations

import asyncio

import pytest

from chrys.foundation.events.types import UserInterrupt, UserMessage
from chrys.service.llm.mock import MockChatClient, MockResponse
from chrys.service.sandbox import tool_calls
from tests.orchestration.engine.run.test_steer import _STEER_EVENTS, _HeldTool, _start, _wait_entered
from tests.support.waiting import await_run_task_chain, wait_for


class RecordingCalls(tool_calls._NoToolCalls):
    def __init__(self):
        self.events = []

    async def run(self, context, proceed):
        self.events.append("tool")
        await super().run(context, proceed)

    def end_turn(self):
        self.events.append("end_turn")

    def close(self):
        self.events.append("close")


def record_calls(monkeypatch):
    owners = []

    def record(host):
        calls = RecordingCalls()
        owners.append(calls)
        return calls

    monkeypatch.setattr(tool_calls, "attach", record)
    return owners


@pytest.mark.parametrize("stop", [False, True], ids=["answer-completed", "user-stopped"])
async def test_turn_finishes_with_revocation(monkeypatch, tmp_path, agent_engine, stop):
    owners = record_calls(monkeypatch)
    held = _HeldTool()
    client = MockChatClient(
        responses=[MockResponse(tool_calls=[("hold", "c1", {"message": "x"})]), MockResponse(text="done")]
    )
    started = await _start(agent_engine, tmp_path, monkeypatch, client, event_types=_STEER_EVENTS, tools=[held.tool])
    try:
        await started.bus.publish(UserMessage(text="go"))
        await _wait_entered(started, held)
        owner = next(calls for calls in owners if "tool" in calls.events)
        boundary = len(owner.events)
        if stop:
            await started.bus.publish(UserInterrupt())
        else:
            held.release.set()
        await await_run_task_chain(started.engine, turn_state=started.engine.turns.turn_state)
        assert "end_turn" in owner.events[boundary:], (
            "completed/stopped turn must revoke before waiting for another message"
        )
    finally:
        held.release.set()


async def test_steer_keeps_grants_until_the_logical_turn_ends(monkeypatch, tmp_path, agent_engine):
    owners = record_calls(monkeypatch)
    first, second = _HeldTool(), _HeldTool()
    second.tool.name = "hold_again"
    client = MockChatClient(
        responses=[
            MockResponse(tool_calls=[("hold", "c1", {"message": "x"})]),
            MockResponse(tool_calls=[("hold_again", "c2", {"message": "y"})]),
            MockResponse(text="done"),
        ]
    )
    started = await _start(
        agent_engine, tmp_path, monkeypatch, client, event_types=_STEER_EVENTS, tools=[first.tool, second.tool]
    )
    try:
        await started.bus.publish(UserMessage(text="go"))
        await _wait_entered(started, first)
        owner = next(calls for calls in owners if "tool" in calls.events)
        ends_before = owner.events.count("end_turn")
        await started.bus.publish(UserMessage(text="change direction", steer=True))
        await _wait_entered(started, second)
        assert owner.events.count("tool") == 2
        assert owner.events.count("end_turn") == ends_before, "steer is not a new logical turn"
    finally:
        first.release.set()
        second.release.set()
        await await_run_task_chain(started.engine, turn_state=started.engine.turns.turn_state)


@pytest.mark.parametrize("retry", [False, True], ids=["workflow-complete", "workflow-timeout-resume"])
async def test_workflow_owns_adapter_until_its_attempt_chain_finishes(monkeypatch, tmp_path, retry):
    from tests.orchestration.workflows._hosting import (
        confirm,
        make_host,
        make_profile,
        make_workdir,
        patch_runtime,
        run,
        write_workflow,
    )
    from tests.orchestration.workflows.test_agent_node_retry import (
        _NODE_TIMEOUT,
        _hold_node_deadline,
        _workflow,
    )
    from tests.support.waiting import ENGINE_TURN_TIMEOUT

    owners = record_calls(monkeypatch)
    expire = _hold_node_deadline(monkeypatch)
    project = make_workdir(tmp_path)
    reference = project / "reference.txt"
    reference.write_text("reference", encoding="utf-8")
    responses = [MockResponse(tool_calls=[("read_file", "call_1", {"path": str(reference)})])]
    if retry:
        responses.append(MockResponse(text="never", delay=3600))
    responses.append(MockResponse(text="reviewed"))
    during_resume: list[list[str]] = []

    class _ObservingClient(MockChatClient):
        def _inner_get_response(self, *, messages, stream, options, **kwargs):
            if retry and self._call_index == 2:
                active = next(calls for calls in owners if "tool" in calls.events)
                during_resume.append(list(active.events))
            return super()._inner_get_response(messages=messages, stream=stream, options=options, **kwargs)

    client = _ObservingClient(responses=responses)
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), client], builtin_tools=True)
    write_workflow(project, "review", _workflow(max_attempts=2, timeout=_NODE_TIMEOUT))
    host = make_host(tmp_path, project=project, profiles=[make_profile(builtins=["filesystem.read"])])
    task = None
    try:
        await confirm(host, "review")
        task = asyncio.create_task(run(host, "review", input_text="Review the reference."))
        if retry:
            await wait_for(lambda: len(client.call_history) == 2 or task.done(), timeout=ENGINE_TURN_TIMEOUT)
            assert not task.done()
            owner = next(calls for calls in owners if "tool" in calls.events)
            before_retry = list(owner.events)
            assert "end_turn" not in before_retry
            assert "close" not in before_retry
            expire.set()
        result, _stream = await task
        assert result.outcome.value == "completed"
        assert result.outputs[0].value.text == "reviewed"
        tool_owners = [calls for calls in owners if "tool" in calls.events]
        assert len(tool_owners) == 1
        owner = tool_owners[0]
        assert owner.events.count("tool") == 1, "resume must not replay the completed file operation"
        assert owner.events[-2:] == ["end_turn", "close"], (
            "workflow completion must end temporary grants once, then release the adapter"
        )
        if retry:
            assert during_resume == [before_retry], "continuation must keep grants intact while resuming"
            assert owner.events == [*before_retry, "end_turn", "close"], (
                "workflow node must end turn once on final completion, followed by close"
            )
        else:
            assert owner.events == ["tool", "end_turn", "close"]
    finally:
        if task is not None and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        await host.shutdown()
