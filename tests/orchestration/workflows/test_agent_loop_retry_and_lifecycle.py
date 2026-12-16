# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Scheduler retries, partial-answer withdrawal, fault cleanup, concurrency, and live approval switching for loop agents."""

from __future__ import annotations

import asyncio
import sys
import threading
from collections.abc import Iterable
from pathlib import Path
from types import ModuleType
from typing import Annotated, Any
from unittest.mock import create_autospec

import pytest

import chrys.orchestration.sub_agents.tools as sub_agent_module
import chrys.orchestration.workflows.agent_node as agent_node_module
import chrys.orchestration.workflows.loop_session as loop_session_module
from chrys.foundation.config.settings import Settings
from chrys.foundation.events.types import (
    ApprovalRequest,
    ApprovalResponse,
    InvocationAnswerWithdrawn,
    InvocationContentDelta,
    InvocationResumed,
    SetApprovalMode,
    WorkflowCancelRequest,
    WorkflowNodeRetryRequest,
    WorkflowNodeStateChanged,
)
from chrys.foundation.trajectory.event_types import EventType
from chrys.foundation.trajectory.reader import read_trajectory
from chrys.kernel import Content, FunctionTool, Message
from chrys.service.approval.policy import ApprovalMode
from chrys.service.llm.mock import MockChatClient, MockResponse
from chrys.service.profiles.agents.schema import SubAgentRef, SubAgentsConfig
from chrys.service.trajectory.session import trajectory_events_path
from chrys.service.workflows.layout import run_dir
from chrys.service.workflows.outcomes import RunOutcome
from chrys.service.workflows.store import WorkflowStorageFailed
from chrys.service.workflows.transcript import read_node_transcript
from tests.orchestration.workflows._hosting import (
    PROFILE,
    confirm,
    make_host,
    make_profile,
    make_workdir,
    of_type,
    patch_runtime,
    run,
    write_workflow,
)
from tests.support.event_capture import capture_event_sequence
from tests.support.extensions import install_file_extension
from tests.support.scripted_clients import ErrorMockChatClient, HostedMockChatClient, HostedMockResponse
from tests.support.tool_packs import install_tools
from tests.support.waiting import ENGINE_TURN_TIMEOUT, wait_for

_NODE_TIMEOUT = 3600.0


def _call_messages(entry: tuple[list[Message], Any]) -> list[Message]:
    return entry[0]


def _assistant_texts(entry: tuple[list[Message], Any]) -> list[str]:
    return [message.text for message in _call_messages(entry) if message.role == "assistant"]


def _hold_node_deadline(monkeypatch: pytest.MonkeyPatch) -> asyncio.Event:
    expire = asyncio.Event()
    real_wait = asyncio.wait

    async def wait(
        tasks: Iterable[asyncio.Future[Any]], *, timeout: float | None = None, return_when: str = asyncio.ALL_COMPLETED
    ) -> tuple[set[asyncio.Future[Any]], set[asyncio.Future[Any]]]:
        tasks = set(tasks)
        if timeout != _NODE_TIMEOUT:
            return await real_wait(tasks, timeout=timeout, return_when=return_when)
        expiry = asyncio.ensure_future(expire.wait())
        try:
            await real_wait({*tasks, expiry}, return_when=asyncio.FIRST_COMPLETED)
        finally:
            expiry.cancel()
            await asyncio.gather(expiry, return_exceptions=True)
        expire.clear()
        done = {task for task in tasks if task.done()}
        return done, tasks - done

    shadow = ModuleType("asyncio")
    shadow.__dict__.update(vars(asyncio))
    shadow.wait = wait  # type: ignore[attr-defined]
    monkeypatch.setattr(agent_node_module, "asyncio", shadow)
    return expire


async def test_loop_agent_iter2_timeout_after_tool_and_partial_answer_resumes_without_reexecuting_tool(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """TC-RETRY-02 (E-C2 / E-C3): Iter 2 timeout after tool + partial answer withdraws ONLY Iter 2's partial and never re-runs tool."""
    expire = _hold_node_deadline(monkeypatch)
    project = make_workdir(tmp_path)
    profile = make_profile(builtins=[])

    tool_runs = 0

    async def _side_effect_tool() -> str:
        nonlocal tool_runs
        tool_runs += 1
        return f"tool-output-{tool_runs}"

    counting_tool = FunctionTool(name="side_effect", description="Run once", func=_side_effect_tool)
    node_client = MockChatClient(
        responses=[
            # Iter 1 completes normally.
            MockResponse(text="iter1-complete"),
            # Iter 2 attempt 1: runs side_effect once, then streams partial text and stalls until CALLER_TIMEOUT.
            MockResponse(tool_calls=[("side_effect", "c-se", {})]),
            MockResponse(text="Partial2. never-finish", chunk_size=10, chunk_delay=3600),
            # Iter 2 attempt 2: resumes after tool result and finishes cleanly.
            MockResponse(text="iter2-final-after-resume"),
        ]
    )
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client], builtin_tools=True)
    install_tools(monkeypatch, [counting_tool])

    write_workflow(
        project,
        "timeout_resume",
        (
            "from chrys.workflows import Retry, WorkflowBuilder\n"
            "step = 0\n"
            "def stop(value):\n"
            "    global step\n"
            "    step += 1\n"
            "    return step >= 2\n"
            "wf = WorkflowBuilder('timeout resume')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop', timeout={_NODE_TIMEOUT!r}, retry=Retry(max_attempts=2))\n"
            "    return coder, coder\n"
            "loop = wf.loop('L', body=body, until=stop, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(tmp_path, project=project, stream=True, profiles=[profile])
    try:
        await confirm(host, "timeout_resume")
        async with capture_event_sequence(
            host.event_bus,
            InvocationContentDelta,
            InvocationResumed,
            InvocationAnswerWithdrawn,
        ) as events:
            task = asyncio.create_task(run(host, "timeout_resume", input_text="start"))
            await wait_for(
                lambda: any("Partial2." in e.text for e in of_type(events, InvocationContentDelta)) or task.done(),
                timeout=ENGINE_TURN_TIMEOUT,
                description="Iter 2 partial answer streamed",
            )
            assert not task.done()
            expire.set()
            result, _stream = await asyncio.wait_for(task, timeout=ENGINE_TURN_TIMEOUT)
    finally:
        await host.shutdown()

    assert result.outcome is RunOutcome.COMPLETED
    assert result.outputs[0].value.text == "iter2-final-after-resume"
    # Tool executed strictly once across attempt 1 + attempt 2!
    assert tool_runs == 1
    # InvocationAnswerWithdrawn emitted strictly for Iter 2's partial segment, never Iter 1's!
    iter2_partial = next(e for e in of_type(events, InvocationContentDelta) if "Partial2." in e.text)
    withdrawn = of_type(events, InvocationAnswerWithdrawn)
    assert [(e.origin.attempt, e.segment_ids) for e in withdrawn] == [(2, (iter2_partial.segment_id,))]
    # Iter 1 answer is still intact in attempt 2's request!
    resumed_msgs = _call_messages(node_client.call_history[-1])
    assert "iter1-complete" in _assistant_texts(node_client.call_history[-1])
    assert not any("Partial2." in m.text for m in resumed_msgs)


async def test_loop_agent_iter3_fold_then_tool_then_failure_resumes_accurately_via_anchor(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """TC-RETRY-04 (E-C6): Iter 3 folds Iter 1-2 (shifting indices), runs tool T1, fails, then attempt 2 resumes via anchor."""
    project = make_workdir(tmp_path)
    profile = make_profile(builtins=[])

    t1_calls = 0

    async def _t1() -> str:
        nonlocal t1_calls
        t1_calls += 1
        return f"t1-result-{t1_calls}"

    t1_tool = FunctionTool(name="t1_work", description="Work tool", func=_t1)

    class _FailAfterFoldAndToolClient(MockChatClient):
        def __init__(self) -> None:
            super().__init__(
                responses=[
                    # Iter 1
                    MockResponse(text="iter1-body"),
                    # Iter 2
                    MockResponse(text="iter2-body"),
                    # Iter 3 attempt 1: fold turns 1-2, then invoke t1_work, then crash!
                    MockResponse(
                        tool_calls=[
                            ("compress_context", "c-fold", {"marker_id": "turn_2", "summary": "Folded iter 1 and 2."})
                        ]
                    ),
                    MockResponse(tool_calls=[("t1_work", "c-t1", {})]),
                    # Iter 3 attempt 2 (after failure): completes cleanly
                    MockResponse(text="iter3-recovered-after-fold-and-t1"),
                ]
            )
            self._failed_once = False

        def _call_model(self, messages: Any, **kwargs: Any) -> Any:
            if self._call_index == 4 and not self._failed_once:
                self._failed_once = True
                raise ConnectionError("network drop right after fold + t1")
            return super()._call_model(messages, **kwargs)

    node_client = _FailAfterFoldAndToolClient()
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client], builtin_tools=True)
    install_tools(monkeypatch, [t1_tool])

    write_workflow(
        project,
        "fold_tool_retry",
        (
            "from chrys.workflows import Retry, WorkflowBuilder\n"
            "step = 0\n"
            "def stop(value):\n"
            "    global step\n"
            "    step += 1\n"
            "    return step >= 3\n"
            "wf = WorkflowBuilder('fold tool retry')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop', retry=Retry(max_attempts=2))\n"
            "    return coder, coder\n"
            "loop = wf.loop('L', body=body, until=stop, max_iterations=3)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(
        tmp_path,
        project=project,
        profiles=[profile],
        settings=Settings(model_profile="mock-profile", max_transient_retries=0),
    )
    try:
        await confirm(host, "fold_tool_retry")
        result, _events = await asyncio.wait_for(
            run(host, "fold_tool_retry", input_text="seed"), timeout=ENGINE_TURN_TIMEOUT
        )
        assert host.workflow_session_dir is not None
        session_dir = host.workflow_session_dir
    finally:
        await host.shutdown()

    assert result.outcome is RunOutcome.COMPLETED
    assert result.outputs[0].value.text == "iter3-recovered-after-fold-and-t1"
    # T1 ran strictly once; attempt 2 kept both the folded summary and T1's result!
    assert t1_calls == 1
    attempt2_msgs = _call_messages(node_client.call_history[-1])
    assert any("Folded iter 1 and 2." in m.text for m in attempt2_msgs)
    assert any(
        "t1-result-1" in str(c.result)
        for m in attempt2_msgs
        if m.role == "tool"
        for c in m.contents
        if c.type == "function_result"
    )
    # Iter 3 attempt 2 archived cleanly as a sliced transcript containing Iter 3's prompt and final answer.
    directory = run_dir(session_dir, result.run_id)
    t3_a2 = read_node_transcript(directory, "coder@iter#3", 2)
    assert t3_a2 is not None
    assert t3_a2.turn_index == 2
    assert t3_a2.replay.messages[0]["role"] == "user"
    assert t3_a2.replay.messages[-1]["role"] == "assistant"


async def test_loop_agent_initial_open_failure_recovers_cleanly_on_manual_retry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """TC-RETRY-05 (E-C5): First LoopNodeSession build failure recovers cleanly on manual retry and completes loop."""
    project = make_workdir(tmp_path)
    profile = make_profile(builtins=[])
    node_client = MockChatClient(responses=[MockResponse(text="R1"), MockResponse(text="R2")])
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])

    orig_build = loop_session_module.build_kernel_node
    build_attempts = 0

    async def _fail_first_open(*args: Any, **kwargs: Any) -> Any:
        nonlocal build_attempts
        build_attempts += 1
        if build_attempts == 1:
            raise RuntimeError("transient build failure on first open")
        return await orig_build(*args, **kwargs)

    monkeypatch.setattr(loop_session_module, "build_kernel_node", _fail_first_open)

    write_workflow(
        project,
        "open_fail_retry",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "step = 0\n"
            "def stop(value):\n"
            "    global step\n"
            "    step += 1\n"
            "    return step >= 2\n"
            "wf = WorkflowBuilder('open fail retry')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    return coder, coder\n"
            "loop = wf.loop('L', body=body, until=stop, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(tmp_path, project=project, profiles=[profile], allow_user_interaction=True)

    async def _retry_on_awaiting(event: WorkflowNodeStateChanged) -> None:
        if event.state == "awaiting_retry" and event.node_id == "coder":
            await host.event_bus.publish(
                WorkflowNodeRetryRequest(
                    run_id=event.run_id,
                    node_id=event.node_id,
                    activation_id=event.activation_id,
                    request_id="retry-open-fail",
                    expected_failed_attempt=event.attempt,
                    session_id=event.session_id,
                )
            )

    await host.event_bus.subscribe(WorkflowNodeStateChanged, _retry_on_awaiting)
    try:
        await confirm(host, "open_fail_retry")
        result, _events = await asyncio.wait_for(
            run(host, "open_fail_retry", input_text="go"), timeout=ENGINE_TURN_TIMEOUT
        )
    finally:
        await host.event_bus.unsubscribe(WorkflowNodeStateChanged, _retry_on_awaiting)
        await host.shutdown()

    assert result.outcome is RunOutcome.COMPLETED
    assert result.outputs[0].value.text == "R2"
    # Attempt 1 failed build, Attempt 2 built once and was reused for Iter 2!
    assert build_attempts == 2
    assert "R1" in _assistant_texts(node_client.call_history[1])


async def test_loop_agent_until_failure_keeps_loop_session_alive_for_iter2_after_retry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """TC-RETRY-06 (E-C7): until predicate failing on Iter 1 keeps LoopNodeSession alive so Iter 2 inherits Iter 1."""
    project = make_workdir(tmp_path)
    profile = make_profile(builtins=[])
    node_client = MockChatClient(responses=[MockResponse(text="ITER1_SECRET"), MockResponse(text="ITER2_DONE")])
    close_count = 0
    orig_close = node_client.aclose

    async def _track_close() -> None:
        nonlocal close_count
        close_count += 1
        await orig_close()

    node_client.aclose = _track_close  # type: ignore[method-assign]
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])

    write_workflow(
        project,
        "until_retry",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "until_calls = 0\n"
            "def flaky_until(value):\n"
            "    global until_calls\n"
            "    until_calls += 1\n"
            "    if until_calls == 1:\n"
            "        raise RuntimeError('transient until check error')\n"
            "    return until_calls >= 3\n"
            "wf = WorkflowBuilder('until retry')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    return coder, coder\n"
            "loop = wf.loop('L', body=body, until=flaky_until, max_iterations=3)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(tmp_path, project=project, profiles=[profile], allow_user_interaction=True)
    saw_until_awaiting = False

    async def _retry_until(event: WorkflowNodeStateChanged) -> None:
        nonlocal saw_until_awaiting
        if event.state == "awaiting_retry" and event.node_id == "L":
            saw_until_awaiting = True
            # Loop session must still be alive (NOT closed yet) while until awaits retry!
            assert close_count == 0
            await host.event_bus.publish(
                WorkflowNodeRetryRequest(
                    run_id=event.run_id,
                    node_id=event.node_id,
                    activation_id=event.activation_id,
                    request_id="retry-until",
                    expected_failed_attempt=event.attempt,
                    session_id=event.session_id,
                )
            )

    await host.event_bus.subscribe(WorkflowNodeStateChanged, _retry_until)
    try:
        await confirm(host, "until_retry")
        result, _events = await asyncio.wait_for(run(host, "until_retry", input_text="go"), timeout=ENGINE_TURN_TIMEOUT)
    finally:
        await host.event_bus.unsubscribe(WorkflowNodeStateChanged, _retry_until)
        await host.shutdown()

    assert result.outcome is RunOutcome.COMPLETED
    assert result.outputs[0].value.text == "ITER2_DONE"
    assert saw_until_awaiting is True
    assert "ITER1_SECRET" in _assistant_texts(node_client.call_history[1])
    assert close_count == 1


async def test_loop_cancel_cascades_to_inflight_subagent_and_closes_idle_and_active_loop_sessions(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """TC-FAIL-01 (E-G1): Cancelling while loop node B runs an in-flight sub-agent cascades abort & closes A and B."""
    project = make_workdir(tmp_path)
    parent_profile = make_profile(builtins=[])
    parent_profile.sub_agents = SubAgentsConfig(max_total_concurrency=1, agents=[SubAgentRef(profile="Child")])
    child_profile = make_profile("Child", builtins=[])
    child_profile.description = "Helper child agent."
    child_profile.sub_agent_only = True

    closed: list[str] = []
    child_in_flight = asyncio.Event()
    child_cancelled = asyncio.Event()
    release_child = asyncio.Event()

    class _HoldingSubAgentClient(MockChatClient):
        async def get_response(self, messages: Any, **kwargs: Any) -> Any:
            child_in_flight.set()
            try:
                await release_child.wait()
            except asyncio.CancelledError:
                child_cancelled.set()
                raise
            return await super().get_response(messages, **kwargs)

    client_a = MockChatClient(responses=[MockResponse(text="A1")])
    client_b = MockChatClient(
        responses=[
            MockResponse(tool_calls=[("Child", "sub-1", {"prompt": "work forever"})]),
            MockResponse(text="B-never"),
        ]
    )
    sub_client = _HoldingSubAgentClient(responses=[MockResponse(text="child-never")])

    orig_a_close = client_a.aclose
    orig_b_close = client_b.aclose
    orig_sub_close = sub_client.aclose

    async def _close_a() -> None:
        closed.append("a")
        await orig_a_close()

    async def _close_b() -> None:
        closed.append("b")
        await orig_b_close()

    async def _close_sub() -> None:
        closed.append("child")
        await orig_sub_close()

    client_a.aclose = _close_a  # type: ignore[method-assign]
    client_b.aclose = _close_b  # type: ignore[method-assign]
    sub_client.aclose = _close_sub  # type: ignore[method-assign]

    patch_runtime(monkeypatch, [MockChatClient(responses=[]), client_a, client_b])

    async def _create_sub_client(*_args: Any, **_kwargs: Any) -> MockChatClient:
        return sub_client

    monkeypatch.setattr(sub_agent_module, "create_client", _create_sub_client)

    write_workflow(
        project,
        "cancel_subagent_loop",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "wf = WorkflowBuilder('cancel subagent loop')\n"
            "def body(scope):\n"
            f"    a = scope.agent('a', profile={PROFILE!r}, context_mode='loop')\n"
            f"    b = scope.agent('b', profile={PROFILE!r}, context_mode='loop')\n"
            "    scope.edge(a, b)\n"
            "    return a, b\n"
            "loop = wf.loop('L', body=body, until=lambda _v: True, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(tmp_path, project=project, profiles=[parent_profile, child_profile])
    try:
        await confirm(host, "cancel_subagent_loop")
        run_task = asyncio.create_task(run(host, "cancel_subagent_loop", input_text="go"))
        await wait_for(child_in_flight.is_set, timeout=ENGINE_TURN_TIMEOUT, description="sub-agent in flight")
        active_run_id = host.engine.workflows.active_run_id
        assert active_run_id is not None
        await host.event_bus.publish(WorkflowCancelRequest(run_id=active_run_id, session_id=host.workflow_session_id))
        result, _events = await asyncio.wait_for(run_task, timeout=ENGINE_TURN_TIMEOUT)
    finally:
        release_child.set()
        await host.shutdown()

    assert result.outcome is RunOutcome.CANCELLED
    assert child_cancelled.is_set()
    assert {"a", "b", "child"}.issubset(set(closed))


async def test_loop_worker_lost_storage_failure_and_max_iterations_all_close_sessions(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """TC-FAIL-02 (E-G2 / E-G4 / E-B5): WORKER_LOST, WorkflowStorageFailed, and max_iterations(continue|fail) close every session."""
    import chrys.orchestration.workflows.agent_archive as agent_archive_module

    project = make_workdir(tmp_path)
    profile = make_profile(builtins=[])

    closed: list[str] = []

    def _tracked_client(tag: str, responses: list[MockResponse]) -> MockChatClient:
        c = MockChatClient(responses=responses)
        orig = c.aclose

        async def _close() -> None:
            closed.append(tag)
            await orig()

        c.aclose = _close  # type: ignore[method-assign]
        return c

    c_worker_lost = _tracked_client("worker_lost", [MockResponse(text="wl-1")])
    c_storage_fail = _tracked_client("storage_fail", [MockResponse(text="sf-1")])
    c_exhaust_cont = _tracked_client("exhaust_cont", [MockResponse(text="ec-1"), MockResponse(text="ec-2")])
    c_exhaust_fail = _tracked_client("exhaust_fail", [MockResponse(text="ef-1"), MockResponse(text="ef-2")])

    patch_runtime(
        monkeypatch,
        [MockChatClient(responses=[]), c_worker_lost, c_storage_fail, c_exhaust_cont, c_exhaust_fail],
    )

    write_workflow(
        project,
        "wl_loop",
        (
            "import os\n"
            "from chrys.workflows import WorkflowBuilder\n"
            "wf = WorkflowBuilder('wl loop')\n"
            "def die(v):\n"
            "    os._exit(3)\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    boom = scope.python('boom', die)\n"
            "    scope.edge(coder, boom)\n"
            "    return coder, boom\n"
            "loop = wf.loop('L', body=body, until=lambda _v: False, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )
    write_workflow(
        project,
        "sf_loop",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "wf = WorkflowBuilder('sf loop')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    return coder, coder\n"
            "loop = wf.loop('L', body=body, until=lambda _v: True, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )
    write_workflow(
        project,
        "exhaust_continue",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "wf = WorkflowBuilder('exhaust continue')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    return coder, coder\n"
            "loop = wf.loop('L', body=body, until=lambda _v: False, max_iterations=2, on_exhausted='continue')\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )
    write_workflow(
        project,
        "exhaust_fail",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "wf = WorkflowBuilder('exhaust fail')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    return coder, coder\n"
            "loop = wf.loop('L', body=body, until=lambda _v: False, max_iterations=2, on_exhausted='fail')\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(tmp_path, project=project, profiles=[profile])
    try:
        # 1. WORKER_LOST
        await confirm(host, "wl_loop")
        res_wl, _ = await asyncio.wait_for(run(host, "wl_loop", input_text="go"), timeout=ENGINE_TURN_TIMEOUT)
        assert res_wl.outcome is RunOutcome.WORKER_LOST
        assert "worker_lost" in closed

        # 2. WorkflowStorageFailed during archive write
        preview_sf = await host.preview_workflow(host.workflow_target("sf_loop", new_session=True), trust=True)
        host.confirm_workflow(preview_sf)
        orig_write = agent_archive_module.AgentNodeArchive.write
        with monkeypatch.context() as mp:
            mp.setattr(
                agent_archive_module.AgentNodeArchive,
                "write",
                create_autospec(orig_write, side_effect=WorkflowStorageFailed("disk full")),
            )
            res_sf, _ = await asyncio.wait_for(
                run(host, "sf_loop", input_text="go", new_session=True), timeout=ENGINE_TURN_TIMEOUT
            )
        assert res_sf.outcome is RunOutcome.STORAGE_FAILED
        assert "storage_fail" in closed

        # 3. max_iterations exhausted with on_exhausted='continue'
        preview_ec = await host.preview_workflow(host.workflow_target("exhaust_continue", new_session=True), trust=True)
        host.confirm_workflow(preview_ec)
        res_ec, _ = await asyncio.wait_for(
            run(host, "exhaust_continue", input_text="go", new_session=True), timeout=ENGINE_TURN_TIMEOUT
        )
        assert res_ec.outcome is RunOutcome.COMPLETED
        assert res_ec.outputs[0].value.text == "ec-2"
        assert "exhaust_cont" in closed

        # 4. max_iterations exhausted with on_exhausted='fail'
        preview_ef = await host.preview_workflow(host.workflow_target("exhaust_fail", new_session=True), trust=True)
        host.confirm_workflow(preview_ef)
        res_ef, _ = await asyncio.wait_for(
            run(host, "exhaust_fail", input_text="go", new_session=True), timeout=ENGINE_TURN_TIMEOUT
        )
        assert res_ef.outcome is RunOutcome.LOOP_EXHAUSTED
        assert "exhaust_fail" in closed
    finally:
        await host.shutdown()


async def test_loop_six_parallel_loop_agents_exceeding_concurrency_cap_complete_without_deadlock(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """TC-FAIL-03 (E-G3): 6 parallel context_mode='loop' branches (> MAX_CONCURRENT_AGENT_ATTEMPTS=4) across 3 iters."""
    project = make_workdir(tmp_path)
    profile = make_profile(builtins=[])

    # Build clients dynamically per node_id so creation order among parallel branches is irrelevant!
    clients_by_node: dict[str, MockChatClient] = {}
    orig_build = loop_session_module.build_kernel_node
    main_client = MockChatClient(responses=[])
    import chrys.orchestration.engine.build.builder as builder_module
    import chrys.orchestration.workflows.agent_node_build as agent_node_build_module

    async def _main_client(*_a: Any, **_kw: Any) -> MockChatClient:
        return main_client

    monkeypatch.setattr(builder_module, "create_client", _main_client)
    install_tools(monkeypatch)

    # Track per-node MockChatClient created inside agent_node_build.create_client.
    current_node_id: list[str] = []

    async def _capture_node_build(*args: Any, **kwargs: Any) -> Any:
        node_id = str(kwargs.get("node_id", ""))
        current_node_id.append(node_id)
        try:
            return await orig_build(*args, **kwargs)
        finally:
            current_node_id.pop()

    async def _node_client(*_a: Any, **kwargs: Any) -> MockChatClient:
        nid = current_node_id[-1]
        client = MockChatClient(
            responses=[
                MockResponse(text=f"{nid}-r1"),
                MockResponse(text=f"{nid}-r2"),
                MockResponse(text=f"{nid}-r3"),
            ]
        )
        client._on_intermediate_text = kwargs.get("on_intermediate_text")
        clients_by_node[nid] = client
        return client

    monkeypatch.setattr(loop_session_module, "build_kernel_node", _capture_node_build)
    monkeypatch.setattr(agent_node_build_module, "create_client", _node_client)

    write_workflow(
        project,
        "six_parallel",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "step = 0\n"
            "def merge(value):\n"
            "    global step\n"
            "    step += 1\n"
            "    return f'step-{step}:{value.text}'\n"
            "wf = WorkflowBuilder('six parallel')\n"
            "def body(scope):\n"
            "    fan = scope.python('fan', lambda v: v)\n"
            f"    branches = [scope.agent(f'b{{i}}', profile={PROFILE!r}, context_mode='loop') for i in range(6)]\n"
            "    for b in branches:\n"
            "        scope.edge(fan, b)\n"
            "    joiner = scope.python('joiner', merge)\n"
            "    scope.join(branches, joiner)\n"
            "    return fan, joiner\n"
            "loop = wf.loop('L', body=body, until=lambda _v: step >= 3, max_iterations=3)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(tmp_path, project=project, profiles=[profile])
    try:
        await confirm(host, "six_parallel")
        result, _events = await asyncio.wait_for(
            run(host, "six_parallel", input_text="go"), timeout=ENGINE_TURN_TIMEOUT
        )
    finally:
        await host.shutdown()

    assert result.outcome is RunOutcome.COMPLETED
    assert len(clients_by_node) == 6
    for i in range(6):
        nid = f"b{i}"
        c = clients_by_node[nid]
        assert len(c.call_history) == 3
        # Branch i remembers its own r1 and r2 in r3, and never sees another branch's assistant message.
        r3_asst = _assistant_texts(c.call_history[2])
        assert f"{nid}-r1" in r3_asst and f"{nid}-r2" in r3_asst
        other = f"b{(i + 1) % 6}-r1"
        assert other not in r3_asst


async def test_loop_agent_live_approval_mode_switch_while_idle_takes_effect_on_next_iteration(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """TC-FAIL-04 (E-G5): Switching ApprovalMode MANUAL -> BYPASS while loop node A is idle applies to A's Iter 2."""
    project = make_workdir(tmp_path)
    profile = make_profile(builtins=[])

    async def _guarded_op(label: str) -> str:
        return f"ran-{label}"

    guarded_tool = FunctionTool(name="guarded_op", description="Requires approval in MANUAL", func=_guarded_op)
    node_client = MockChatClient(
        responses=[
            # Iter 1 (MANUAL): invokes guarded_op -> must emit ApprovalRequest
            MockResponse(tool_calls=[("guarded_op", "g1", {"label": "iter1"})]),
            MockResponse(text="iter1-ok"),
            # Iter 2 (after switching to BYPASS while idle): invokes guarded_op -> must NOT prompt!
            MockResponse(tool_calls=[("guarded_op", "g2", {"label": "iter2"})]),
            MockResponse(text="iter2-ok"),
        ]
    )
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client], builtin_tools=True)
    install_tools(monkeypatch, [guarded_tool])

    write_workflow(
        project,
        "live_approval",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "step = 0\n"
            "def gate(value):\n"
            "    global step\n"
            "    step += 1\n"
            "    return f'r{step}:{value.text}'\n"
            "wf = WorkflowBuilder('live approval')\n"
            "def body(scope):\n"
            f"    a = scope.agent('a', profile={PROFILE!r}, context_mode='loop')\n"
            "    g = scope.python('g', gate)\n"
            "    scope.edge(a, g)\n"
            "    return a, g\n"
            "loop = wf.loop('L', body=body, until=lambda _v: step >= 2, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(
        tmp_path,
        project=project,
        profiles=[profile],
        approval_mode=ApprovalMode.MANUAL,
        allow_user_interaction=True,
    )
    approvals_seen: list[ApprovalRequest] = []
    switched = False

    async def _on_approval(event: ApprovalRequest) -> None:
        approvals_seen.append(event)
        await host.event_bus.publish(
            ApprovalResponse(request_id=event.request_id, approved=True, session_id=event.session_id)
        )

    async def _switch_to_bypass_while_idle(event: WorkflowNodeStateChanged) -> None:
        nonlocal switched
        if not switched and event.node_id == "a" and event.activation_id == "a@iter#1" and event.state == "completed":
            switched = True
            await host.event_bus.publish(SetApprovalMode(mode="bypass", persist=False), raise_handler_errors=True)

    await host.event_bus.subscribe(ApprovalRequest, _on_approval)
    await host.event_bus.subscribe(WorkflowNodeStateChanged, _switch_to_bypass_while_idle)
    try:
        await confirm(host, "live_approval")
        result, _events = await asyncio.wait_for(
            run(host, "live_approval", input_text="go"), timeout=ENGINE_TURN_TIMEOUT
        )
    finally:
        await host.event_bus.unsubscribe(ApprovalRequest, _on_approval)
        await host.event_bus.unsubscribe(WorkflowNodeStateChanged, _switch_to_bypass_while_idle)
        await host.shutdown()

    assert result.outcome is RunOutcome.COMPLETED
    assert result.outputs[0].value.text == "r2:iter2-ok"
    assert switched is True
    # Strictly ONE approval prompt (for Iter 1); Iter 2 ran under BYPASS without prompting!
    assert len(approvals_seen) == 1
    assert approvals_seen[0].args == {"label": "iter1"}


@pytest.mark.parametrize("trigger", ["run_timeout", "engine_shutdown"])
async def test_loop_iter2_inflight_subagent_run_timeout_and_engine_shutdown_close_all_sessions(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, trigger: str
) -> None:
    """TC-FAIL-01 (E-G1): Iter 2 in-flight sub-agent under run timeout or engine shutdown cascades cancel and closes all sessions."""
    from chrys.service.workflows.outcomes import REASON_DEADLINE_EXCEEDED
    from tests.orchestration.workflows._hosting import hold_workflow_deadline

    project = make_workdir(tmp_path)
    parent_profile = make_profile(builtins=[])
    parent_profile.sub_agents = SubAgentsConfig(max_total_concurrency=1, agents=[SubAgentRef(profile="Child")])
    child_profile = make_profile("Child", builtins=[])
    child_profile.description = "Helper child agent."
    child_profile.sub_agent_only = True

    closed: list[str] = []
    child_iter2_in_flight = asyncio.Event()
    child_cancelled = asyncio.Event()
    release_child = asyncio.Event()

    class _HoldingOnIter2SubClient(MockChatClient):
        def __init__(self) -> None:
            super().__init__(responses=[MockResponse(text="child-iter1-ok"), MockResponse(text="child-iter2-never")])
            self._calls = 0

        async def get_response(self, messages: Any, **kwargs: Any) -> Any:
            self._calls += 1
            if self._calls == 2:
                child_iter2_in_flight.set()
                try:
                    await release_child.wait()
                except asyncio.CancelledError:
                    child_cancelled.set()
                    raise
            return await super().get_response(messages, **kwargs)

    client_a = MockChatClient(responses=[MockResponse(text="A1"), MockResponse(text="A2")])
    client_b = MockChatClient(
        responses=[
            # Iter 1 completes delegation normally.
            MockResponse(tool_calls=[("Child", "sub-i1", {"prompt": "iter 1 work"})]),
            MockResponse(text="B1"),
            # Iter 2 delegates to blocking child.
            MockResponse(tool_calls=[("Child", "sub-i2", {"prompt": "iter 2 hang"})]),
            MockResponse(text="B2-never"),
        ]
    )
    sub_client = _HoldingOnIter2SubClient()

    def _wrap_close(client: MockChatClient, tag: str) -> None:
        orig = client.aclose

        async def _close() -> None:
            closed.append(tag)
            await orig()

        client.aclose = _close  # type: ignore[method-assign]

    _wrap_close(client_a, "a")
    _wrap_close(client_b, "b")
    _wrap_close(sub_client, "child")

    patch_runtime(monkeypatch, [MockChatClient(responses=[]), client_a, client_b])

    async def _create_sub_client(*_args: Any, **_kwargs: Any) -> MockChatClient:
        return sub_client

    monkeypatch.setattr(sub_agent_module, "create_client", _create_sub_client)
    expire = hold_workflow_deadline(monkeypatch, 3600) if trigger == "run_timeout" else None

    write_workflow(
        project,
        "iter2_sub_cancel",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "rounds = 0\n"
            "def stop(v):\n"
            "    global rounds\n"
            "    rounds += 1\n"
            "    return rounds >= 2\n"
            "wf = WorkflowBuilder('iter2 sub cancel')\n"
            "def body(scope):\n"
            f"    a = scope.agent('a', profile={PROFILE!r}, context_mode='loop')\n"
            f"    b = scope.agent('b', profile={PROFILE!r}, context_mode='loop')\n"
            "    scope.edge(a, b)\n"
            "    return a, b\n"
            "loop = wf.loop('L', body=body, until=stop, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(tmp_path, project=project, profiles=[parent_profile, child_profile])
    try:
        await confirm(host, "iter2_sub_cancel")
        run_kwargs: dict[str, Any] = {"input_text": "go"}
        if trigger == "run_timeout":
            run_kwargs["timeout"] = 3600
        run_task = asyncio.create_task(run(host, "iter2_sub_cancel", **run_kwargs))
        await wait_for(
            child_iter2_in_flight.is_set, timeout=ENGINE_TURN_TIMEOUT, description="iter2 sub-agent in flight"
        )
        if trigger == "run_timeout":
            assert expire is not None
            expire.set()
            result, _events = await asyncio.wait_for(run_task, timeout=ENGINE_TURN_TIMEOUT)
            assert result.outcome is RunOutcome.CANCELLED
            assert result.reason == REASON_DEADLINE_EXCEEDED
        else:
            await asyncio.wait_for(host.shutdown(), timeout=ENGINE_TURN_TIMEOUT)
            await asyncio.gather(run_task, return_exceptions=True)
    finally:
        release_child.set()
        if trigger == "run_timeout":
            await host.shutdown()

    assert child_cancelled.is_set()
    assert {"a", "b", "child"}.issubset(set(closed))


async def test_loop_iter2_worker_lost_and_storage_failure_close_loop_sessions(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """TC-FAIL-02 (E-G2 / E-G4): Faults injected specifically on Iter 2 (after Iter 1 commits) still close loop sessions."""
    import chrys.orchestration.workflows.agent_archive as agent_archive_module

    project = make_workdir(tmp_path)
    profile = make_profile(builtins=[])
    closed: list[str] = []

    def _tracked(tag: str, responses: list[MockResponse]) -> MockChatClient:
        c = MockChatClient(responses=responses)
        orig = c.aclose

        async def _close() -> None:
            closed.append(tag)
            await orig()

        c.aclose = _close  # type: ignore[method-assign]
        return c

    c_wl = _tracked("wl_iter2", [MockResponse(text="i1-ok"), MockResponse(text="i2-ok")])
    c_sf = _tracked("sf_iter2", [MockResponse(text="i1-ok"), MockResponse(text="i2-ok")])
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), c_wl, c_sf])

    write_workflow(
        project,
        "wl_iter2",
        (
            "import os\n"
            "from chrys.workflows import WorkflowBuilder\n"
            "rounds = 0\n"
            "def boom_iter2(v):\n"
            "    global rounds\n"
            "    rounds += 1\n"
            "    if rounds == 2:\n"
            "        os._exit(3)\n"
            "    return f'r{rounds}:{v.text}'\n"
            "wf = WorkflowBuilder('wl iter2')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    chk = scope.python('chk', boom_iter2)\n"
            "    scope.edge(coder, chk)\n"
            "    return coder, chk\n"
            "loop = wf.loop('L', body=body, until=lambda _v: rounds >= 2, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )
    write_workflow(
        project,
        "sf_iter2",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "rounds = 0\n"
            "def stop(v):\n"
            "    global rounds\n"
            "    rounds += 1\n"
            "    return rounds >= 2\n"
            "wf = WorkflowBuilder('sf iter2')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    return coder, coder\n"
            "loop = wf.loop('L', body=body, until=stop, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(tmp_path, project=project, profiles=[profile])
    try:
        # 1. WORKER_LOST on Iter 2 (after Iter 1 completed and kept LoopNodeSession warm).
        await confirm(host, "wl_iter2")
        res_wl, _ = await asyncio.wait_for(run(host, "wl_iter2", input_text="go"), timeout=ENGINE_TURN_TIMEOUT)
        assert res_wl.outcome is RunOutcome.WORKER_LOST
        assert "wl_iter2" in closed
        assert len(c_wl.call_history) == 2

        # 2. WorkflowStorageFailed on Iter 2's terminal archive write (Iter 1 wrote cleanly).
        preview_sf = await host.preview_workflow(host.workflow_target("sf_iter2", new_session=True), trust=True)
        host.confirm_workflow(preview_sf)
        orig_write = agent_archive_module.AgentNodeArchive.write

        async def _fail_on_iter2(self: Any, *args: Any, **kwargs: Any) -> Any:
            if self._activation_id == "coder@iter#2" and kwargs.get("status") != "running":
                raise WorkflowStorageFailed("disk full on iter 2")
            return await orig_write(self, *args, **kwargs)

        with monkeypatch.context() as mp:
            mp.setattr(agent_archive_module.AgentNodeArchive, "write", _fail_on_iter2)
            res_sf, _ = await asyncio.wait_for(
                run(host, "sf_iter2", input_text="go", new_session=True), timeout=ENGINE_TURN_TIMEOUT
            )
        assert res_sf.outcome is RunOutcome.STORAGE_FAILED
        assert "sf_iter2" in closed
        assert len(c_sf.call_history) == 2
    finally:
        await host.shutdown()


async def test_loop_agent_hosted_tool_with_folded_prior_turns_allows_timeout_retry_and_blocks_if_unkept(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Folding earlier turns shifts indices left of _pass_start_index; anchor slicing keeps retry working without weakening unkept detection."""
    expire = _hold_node_deadline(monkeypatch)
    entered = asyncio.Event()

    async def _hold(reason: Annotated[str, "Reason to pause"]) -> str:
        entered.set()
        await asyncio.Event().wait()
        return reason

    hold_tool = FunctionTool(name="hold", description="Block until cancelled", func=_hold)
    hosted_kept = [
        Content.from_mcp_server_tool_call("mc-kept", "create_issue"),
        Content.from_mcp_server_tool_result("mc-kept", output=[Content.from_text("issue 42")]),
    ]

    # Case A: Iter 1 & Iter 2 complete -> Iter 3 folds Iter 1-2 via marker_id='turn_2' (indices shift left!),
    # then returns a hosted call+result alongside a local tool call that times out -> automatic retry MUST be
    # allowed and carry the hosted result forward.
    client_kept = HostedMockChatClient(
        responses=[
            MockResponse(text="iter1-done"),
            MockResponse(text="iter2-done"),
            MockResponse(
                tool_calls=[("compress_context", "fold-12", {"marker_id": "turn_2", "summary": "folded turns 1 and 2"})]
            ),
            HostedMockResponse(hosted=hosted_kept, tool_calls=[("hold", "local-1", {"reason": "slow"})]),
            MockResponse(text="iter3-resumed-after-fold"),
        ]
    )

    # Case B: Same real fold of Iter 1-2 via marker_id='turn_2', then hosted call fails mid-stream so result is
    # genuinely unkept -> MUST still block retry.
    client_unkept = HostedMockChatClient(
        responses=[
            MockResponse(text="iter1-done"),
            MockResponse(text="iter2-done"),
            MockResponse(
                tool_calls=[
                    ("compress_context", "fold-12b", {"marker_id": "turn_2", "summary": "folded turns 1 and 2"})
                ]
            ),
            HostedMockResponse(
                hosted=[Content.from_mcp_server_tool_call("mc-lost", "create_issue")],
                error_after_hosted=ConnectionResetError("connection reset after hosted call"),
            ),
            MockResponse(text="must-not-run"),
        ]
    )

    def _assert_real_fold(pre_fold_msgs: list[Message], post_fold_msgs: list[Message], fold_call_id: str) -> None:
        # 1. compress_context tool result succeeded (did not fail argument validation).
        fold_results = [
            str(c.result)
            for m in post_fold_msgs
            for c in m.contents
            if c.type == "function_result" and c.call_id == fold_call_id
        ]
        assert fold_results and not fold_results[0].startswith("Error:"), f"fold failed: {fold_results}"
        # 2. A real summary text message (not just function_call arguments) replaced Iter 1-2.
        assert any(
            c.type == "text" and "folded turns 1 and 2" in (c.text or "") for m in post_fold_msgs for c in m.contents
        )
        # 3. Original Iter 1 and Iter 2 assistant replies were evicted from visible history.
        post_assistant_texts = [
            c.text or "" for m in post_fold_msgs if m.role == "assistant" for c in m.contents if c.type == "text"
        ]
        assert "iter1-done" not in post_assistant_texts
        assert "iter2-done" not in post_assistant_texts
        # 4. Folding actually shifted the current turn's index left relative to pre-fold history length.
        pre_iter3_idx = max(
            i for i, m in enumerate(pre_fold_msgs) if m.role == "user" and "iter2-done" in (m.text or "")
        )
        post_iter3_idx = max(
            i for i, m in enumerate(post_fold_msgs) if m.role == "user" and "iter2-done" in (m.text or "")
        )
        assert post_iter3_idx < pre_iter3_idx, (
            f"expected fold to shift Iter 3 index left: pre={pre_iter3_idx}, post={post_iter3_idx}"
        )

    patch_runtime(
        monkeypatch,
        [MockChatClient(responses=[]), client_kept, client_unkept],
        builtin_tools=True,
    )
    install_tools(monkeypatch, [hold_tool])

    project = make_workdir(tmp_path)
    wf_source = (
        "from chrys.workflows import Retry, WorkflowBuilder\n"
        "rounds = 0\n"
        "def stop(v):\n"
        "    global rounds\n"
        "    rounds += 1\n"
        "    return rounds >= 3\n"
        "wf = WorkflowBuilder('hosted fold retry')\n"
        "def body(scope):\n"
        f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop', "
        f"retry=Retry(max_attempts=2, backoff=0), timeout={_NODE_TIMEOUT!r})\n"
        "    return coder, coder\n"
        "loop = wf.loop('L', body=body, until=stop, max_iterations=3)\n"
        "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
    ).encode()
    write_workflow(project, "hosted_fold_kept", wf_source)
    write_workflow(project, "hosted_fold_unkept", wf_source)

    host = make_host(tmp_path, project=project, profiles=[make_profile(builtins=[])], stream=True)
    try:
        await confirm(host, "hosted_fold_kept")
        async with capture_event_sequence(host.event_bus, WorkflowNodeStateChanged, InvocationResumed) as events_a:
            task = asyncio.create_task(run(host, "hosted_fold_kept", input_text="go"))
            await wait_for(
                lambda: entered.is_set() or task.done(),
                timeout=ENGINE_TURN_TIMEOUT,
                description="local hold tool entered after fold",
            )
            assert not task.done()
            expire.set()
            res_a, _ = await asyncio.wait_for(task, timeout=ENGINE_TURN_TIMEOUT)
        assert res_a.outcome is RunOutcome.COMPLETED
        assert res_a.outputs[0].value.text == "iter3-resumed-after-fold"
        assert [e.origin.attempt for e in of_type(events_a, InvocationResumed)] == [2]
        assert len(client_kept.call_history) == 5
        _assert_real_fold(
            _call_messages(client_kept.call_history[2]),
            _call_messages(client_kept.call_history[3]),
            "fold-12",
        )
        resumed_msgs = _call_messages(client_kept.call_history[4])
        assert [(c.type, c.call_id) for m in resumed_msgs for c in m.contents if c.provider_hosted] == [
            ("mcp_server_tool_call", "mc-kept"),
            ("mcp_server_tool_result", "mc-kept"),
        ]
        resumed_assistant_texts = [
            c.text or "" for m in resumed_msgs if m.role == "assistant" for c in m.contents if c.type == "text"
        ]
        assert "iter1-done" not in resumed_assistant_texts
        assert "iter2-done" not in resumed_assistant_texts

        preview_b = await host.preview_workflow(
            host.workflow_target("hosted_fold_unkept", new_session=True), trust=True
        )
        host.confirm_workflow(preview_b)
        res_b, _ = await asyncio.wait_for(
            run(host, "hosted_fold_unkept", input_text="go", new_session=True), timeout=ENGINE_TURN_TIMEOUT
        )
        assert res_b.outcome is RunOutcome.NODE_FAILED
        # Attempt 2 must NOT run when the hosted call was genuinely unkept, even after real folding.
        assert len(client_unkept.call_history) == 4
        _assert_real_fold(
            _call_messages(client_unkept.call_history[2]),
            _call_messages(client_unkept.call_history[3]),
            "fold-12b",
        )
    finally:
        await host.shutdown()


async def test_loop_agent_outgoing_edge_retry_invalidates_all_activation_extension_events_across_passes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Outgoing-edge rollback invalidates UserInput, ModelReply, and ObservedResult across all passes of the failed activation while keeping prior iterations."""
    install_file_extension(
        monkeypatch,
        "loop_observer",
        """from chrys.extensions import ContextUpdate, Extension

extension = Extension()
recorded_events = []
invalidated_batches = []
live_events = {}
injected_snapshots = []

class Runtime:
    async def aclose(self):
        pass

@extension.runtime
async def create(ctx):
    return Runtime()

@extension.on_user_input
async def on_input(event):
    entry = ("input", event.event_id, event.text)
    recorded_events.append(entry)
    live_events[event.event_id] = entry

@extension.after_model
async def on_reply(event):
    entry = ("reply", event.event_id, event.text)
    recorded_events.append(entry)
    live_events[event.event_id] = entry

@extension.on_tool_result
async def on_result(event):
    entry = ("result", event.event_id, event.text)
    recorded_events.append(entry)
    live_events[event.event_id] = entry

@extension.on_history_change
async def on_change(event):
    invalidated_batches.append((event.reason, tuple(event.invalidated_ids)))
    for eid in event.invalidated_ids:
        live_events.pop(eid, None)

@extension.before_model
async def on_request(request):
    snapshot = sorted((kind, text) for kind, _eid, text in live_events.values())
    injected_snapshots.append(snapshot)
    return ContextUpdate("live_tracker", repr(snapshot))
""",
    )
    project = make_workdir(tmp_path)
    profile = make_profile(builtins=[])
    profile.extensions = ["loop_observer"]

    async def _ping(label: Annotated[str, "Label"]) -> str:
        return f"pong:{label}"

    ping_tool = FunctionTool(name="ping", description="Ping", func=_ping)

    # Iter 1: tool + reply -> committed!
    # Iter 2 attempt 1 (pass 1): tool succeeds, then next call fails with transient error -> triggers automatic retry (pass 2)!
    # Iter 2 attempt 2 (pass 2): completes with final reply -> outgoing edge FAILS!
    # Manual retry -> Iter 2 attempt 3 (fresh): all Iter 2 pass 1 + pass 2 events invalidated, Iter 1 intact -> succeeds!
    node_client = ErrorMockChatClient(
        outcomes=[
            # Iter 1
            MockResponse(tool_calls=[("ping", "c1", {"label": "iter1"})]),
            MockResponse(text="iter1-committed-reply"),
            # Iter 2 pass 1: tool succeeds, then transient error
            MockResponse(tool_calls=[("ping", "c2", {"label": "iter2-pass1"})]),
            ConnectionError("transient drop mid-iter2"),
            # Iter 2 pass 2 (auto-retry CONTINUE): succeeds body, then outgoing edge fails!
            MockResponse(text="iter2-pass2-doomed-reply"),
            # Iter 2 attempt 3 (manual retry FRESH after outgoing edge failure)
            MockResponse(text="iter2-fresh-clean-reply"),
        ]
    )
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client], builtin_tools=True)
    install_tools(monkeypatch, [ping_tool])

    write_workflow(
        project,
        "ext_edge_rollback",
        (
            "from chrys.workflows import Retry, WorkflowBuilder\n"
            "edge_calls = 0\n"
            "done_rounds = 0\n"
            "def edge_cond(v):\n"
            "    global edge_calls\n"
            "    edge_calls += 1\n"
            "    if edge_calls == 2:\n"
            "        raise RuntimeError('iter2 outgoing condition boom')\n"
            "    return True\n"
            "def stop(v):\n"
            "    global done_rounds\n"
            "    done_rounds += 1\n"
            "    return done_rounds >= 2\n"
            "wf = WorkflowBuilder('ext edge rollback')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop', "
            "retry=Retry(max_attempts=2, backoff=0))\n"
            "    sink = scope.python('sink', lambda v: v.text)\n"
            "    scope.edge(coder, sink, when=edge_cond)\n"
            "    return coder, sink\n"
            "loop = wf.loop('L', body=body, until=stop, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(
        tmp_path,
        project=project,
        profiles=[profile],
        settings=Settings(model_profile="mock", max_transient_retries=0),
        allow_user_interaction=True,
    )
    try:
        await confirm(host, "ext_edge_rollback")
        retried = False

        async def _retry_on_iter2_edge_fail(event: WorkflowNodeStateChanged) -> None:
            nonlocal retried
            if event.node_id == "coder" and event.state == "awaiting_retry" and not retried:
                retried = True
                await host.event_bus.publish(
                    WorkflowNodeRetryRequest(
                        run_id=event.run_id,
                        node_id=event.node_id,
                        activation_id=event.activation_id,
                        request_id="retry-ext-iter2",
                        expected_failed_attempt=event.attempt,
                    )
                )

        await host.event_bus.subscribe(WorkflowNodeStateChanged, _retry_on_iter2_edge_fail)
        try:
            result, _ = await asyncio.wait_for(
                run(host, "ext_edge_rollback", input_text="start"), timeout=ENGINE_TURN_TIMEOUT
            )
        finally:
            await host.event_bus.unsubscribe(WorkflowNodeStateChanged, _retry_on_iter2_edge_fail)

        assert result.outcome is RunOutcome.COMPLETED
        assert result.outputs[0].value.text == "iter2-fresh-clean-reply"
        assert retried is True

        ext_mod = sys.modules["_chrys_extension_loop_observer"]
        recorded: list[tuple[str, str, str]] = ext_mod.recorded_events
        invalidated_ids = {eid for _reason, batch in ext_mod.invalidated_batches for eid in batch}

        iter1_ids = {
            eid
            for kind, eid, text in recorded
            if (kind, text) in {("input", "start"), ("result", "pong:iter1"), ("reply", "iter1-committed-reply")}
        }
        iter2_input_ids = [eid for kind, eid, text in recorded if kind == "input" and text == "iter1-committed-reply"]
        iter2_doomed_result_ids = [
            eid for kind, eid, text in recorded if kind == "result" and text == "pong:iter2-pass1"
        ]
        iter2_doomed_reply_ids = [
            eid for kind, eid, text in recorded if kind == "reply" and text == "iter2-pass2-doomed-reply"
        ]
        assert len(iter1_ids) == 3
        assert len(iter2_input_ids) >= 1
        assert len(iter2_doomed_result_ids) == 1
        assert len(iter2_doomed_reply_ids) == 1
        # Iter 2's UserInput, pass 1 tool result, AND pass 2 final reply MUST all be invalidated!
        assert iter2_input_ids[0] in invalidated_ids
        assert iter2_doomed_result_ids[0] in invalidated_ids
        assert iter2_doomed_reply_ids[0] in invalidated_ids
        # Iter 1 committed events MUST remain completely untouched!
        assert iter1_ids.isdisjoint(invalidated_ids)
        # On Iter 2's fresh retry before_model call (last snapshot), doomed Iter 2 outputs are completely absent while Iter 1 stays live!
        final_live_snapshot = ext_mod.injected_snapshots[-1]
        assert ("result", "pong:iter1") in final_live_snapshot
        assert ("reply", "iter1-committed-reply") in final_live_snapshot
        assert ("result", "pong:iter2-pass1") not in final_live_snapshot
        assert ("reply", "iter2-pass2-doomed-reply") not in final_live_snapshot
    finally:
        await host.shutdown()


async def test_loop_agent_cancel_during_spill_rollback_waits_for_thread_before_session_release(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Cancelling while rollback_spill_records runs in a worker thread waits for finish_close before releasing the loop session."""
    timeline: list[str] = []
    entered = threading.Event()
    release = threading.Event()
    orig_rollback = loop_session_module.rollback_spill_records
    orig_session_close = loop_session_module.LoopNodeSession.close

    def _blocking_rollback(*args: Any, **kwargs: Any) -> Any:
        timeline.append("rollback_start")
        entered.set()
        assert release.wait(timeout=10.0), "test timed out waiting to release blocked spill rollback"
        try:
            return orig_rollback(*args, **kwargs)
        finally:
            timeline.append("rollback_finished")

    async def _tracked_session_close(self: Any) -> None:
        try:
            await orig_session_close(self)
        finally:
            timeline.append("session_closed")

    monkeypatch.setattr(loop_session_module, "rollback_spill_records", _blocking_rollback)
    monkeypatch.setattr(loop_session_module.LoopNodeSession, "close", _tracked_session_close)

    project = make_workdir(tmp_path)
    node_client = MockChatClient(
        responses=[
            MockResponse(text="iter1-body-ok"),
            MockResponse(text="iter1-retry-unreachable"),
        ]
    )
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])

    write_workflow(
        project,
        "cancel_rollback",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "def always_fail(v):\n"
            "    raise RuntimeError('force outgoing failure')\n"
            "wf = WorkflowBuilder('cancel rollback')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    sink = scope.python('sink', lambda v: v.text)\n"
            "    scope.edge(coder, sink, when=always_fail)\n"
            "    return coder, sink\n"
            "loop = wf.loop('L', body=body, until=lambda _v: True, max_iterations=1)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(tmp_path, project=project, profiles=[make_profile()], allow_user_interaction=True)
    try:
        await confirm(host, "cancel_rollback")
        failed_event: list[WorkflowNodeStateChanged] = []

        async def _on_state(event: WorkflowNodeStateChanged) -> None:
            if event.node_id == "coder" and event.state == "awaiting_retry" and not failed_event:
                failed_event.append(event)
                await host.event_bus.publish(
                    WorkflowNodeRetryRequest(
                        run_id=event.run_id,
                        node_id=event.node_id,
                        activation_id=event.activation_id,
                        request_id="retry-cancel-rollback",
                        expected_failed_attempt=event.attempt,
                    )
                )

        await host.event_bus.subscribe(WorkflowNodeStateChanged, _on_state)
        try:
            run_task = asyncio.create_task(run(host, "cancel_rollback", input_text="go"))
            await wait_for(
                lambda: entered.is_set() or run_task.done(),
                timeout=ENGINE_TURN_TIMEOUT,
                description="blocked rollback_spill_records thread entered",
            )
            assert entered.is_set() and not run_task.done()
            ev = failed_event[0]
            await host.event_bus.publish(WorkflowCancelRequest(session_id=ev.session_id, run_id=ev.run_id))
            # Give the event loop a few ticks: session MUST NOT close while the rollback thread is still blocked!
            for _ in range(5):
                await asyncio.sleep(0.02)
            assert "session_closed" not in timeline
            release.set()
            result, _ = await asyncio.wait_for(run_task, timeout=ENGINE_TURN_TIMEOUT)
        finally:
            release.set()
            await host.event_bus.unsubscribe(WorkflowNodeStateChanged, _on_state)

        assert result.outcome is RunOutcome.CANCELLED
        assert timeline.index("rollback_start") < timeline.index("rollback_finished") < timeline.index("session_closed")
    finally:
        await host.shutdown()


async def test_loop_agent_trajectory_resets_attempt_index_per_iteration_and_tracks_intra_activation_retry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P3: Each new loop iteration starts trajectory attempt_index at 0 with previous_run_operation_id=None, while intra-activation retries keep linkage."""
    project = make_workdir(tmp_path)
    node_client = ErrorMockChatClient(
        outcomes=[
            # Iter 1 attempt 1: transient failure -> scheduler retries Iter 1 attempt 2
            ConnectionError("iter1 first try failed"),
            MockResponse(text="iter1-recovered"),
            # Iter 2 attempt 1: succeeds on first try!
            MockResponse(text="iter2-first-try"),
        ]
    )
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])

    write_workflow(
        project,
        "loop_traj",
        (
            "from chrys.workflows import Retry, WorkflowBuilder\n"
            "rounds = 0\n"
            "def stop(v):\n"
            "    global rounds\n"
            "    rounds += 1\n"
            "    return rounds >= 2\n"
            "wf = WorkflowBuilder('loop traj')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop', "
            "retry=Retry(max_attempts=2, backoff=0))\n"
            "    return coder, coder\n"
            "loop = wf.loop('L', body=body, until=stop, max_iterations=2)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(
        tmp_path,
        project=project,
        profiles=[make_profile()],
        settings=Settings(model_profile="mock", max_transient_retries=0),
    )
    try:
        await confirm(host, "loop_traj")
        result, _ = await asyncio.wait_for(run(host, "loop_traj", input_text="go"), timeout=ENGINE_TURN_TIMEOUT)
        assert result.outcome is RunOutcome.COMPLETED
        assert result.outputs[0].value.text == "iter2-first-try"
        session_dir = host.workflow_session_dir
        assert session_dir is not None
    finally:
        await host.shutdown()

    read = read_trajectory(trajectory_events_path(session_dir))
    assert not read.corrupt_lines
    node_starts = [
        e for e in read.events if e.event_type == EventType.WORKFLOW_NODE_STARTED and e.payload["node"] == "coder"
    ]
    model_starts = [e for e in read.events if e.event_type == EventType.MODEL_RUN_STARTED]
    assert len(node_starts) == 3
    assert len(model_starts) == 3

    iter1_a1, iter1_a2, iter2_a1 = model_starts
    # Intra-activation retry (Iter 1 attempt 1 -> attempt 2) preserves attempt_index=1 and linkage.
    assert iter1_a1.payload["attempt_index"] == 0
    assert iter1_a1.payload.get("previous_run_operation_id") is None
    assert iter1_a2.payload["attempt_index"] == 1
    assert iter1_a2.payload.get("previous_run_operation_id") == iter1_a1.operation_id
    # New loop iteration (Iter 2) starts fresh at attempt_index=0 with no previous_run_operation_id!
    assert iter2_a1.payload["attempt_index"] == 0
    assert iter2_a1.payload.get("previous_run_operation_id") is None


async def test_loop_resume_phase1_compaction_preserves_tool_call_and_result_order(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P2-1: Retaining T1, then running Phase-1 compaction during resume before T2 fails, preserves T1->T2 order."""
    from chrys.kernel import UsageDetails
    from chrys.orchestration.workflows import loop_session as loop_session_module
    from chrys.service.context.compaction.budgets import derive_compaction_budgets
    from chrys.service.profiles.agents.schema import AgentProfile, ApprovalConfig, CompactionConfig, ToolsConfig
    from chrys.service.profiles.models.schema import ModelProfile
    from chrys.service.workflows.layout import run_dir
    from chrys.service.workflows.transcript import read_node_transcript
    from tests.support.phase4_stubs import StubLastWordsGenerator

    project = make_workdir(tmp_path)
    profile = AgentProfile(
        name=PROFILE,
        instructions="You are a test assistant.",
        tools=ToolsConfig(builtins=[]),
        approval=ApprovalConfig(default="require", overrides={}),
        compaction=CompactionConfig(enabled=True),
    )
    tight_model = ModelProfile(
        id="tight-phase1-resume",
        name="tight",
        provider="mock",
        model_id="mock",
        stream=False,
        max_context_tokens=64000,
        max_output_tokens=1000,
    )
    budgets = derive_compaction_budgets(tight_model)
    big_iter1_blob = "ITER1_LARGE_BLOB_" + ("alpha " * 28000)

    t1_calls = 0
    t2_calls = 0

    async def _fetch_blob() -> str:
        return big_iter1_blob

    async def _t1() -> str:
        nonlocal t1_calls
        t1_calls += 1
        return f"t1-result-{t1_calls}"

    async def _t2() -> str:
        nonlocal t2_calls
        t2_calls += 1
        return f"t2-result-{t2_calls}"

    tools = [
        FunctionTool(name="fetch_blob", description="Fetch iter1 blob", func=_fetch_blob),
        FunctionTool(name="t1_work", description="First iter3 tool", func=_t1),
        FunctionTool(name="t2_work", description="Second iter3 tool", func=_t2),
    ]

    phase1_shifts: list[tuple[int, int]] = []
    orig_build = loop_session_module.build_kernel_node

    async def _observe_build(*args: Any, **kwargs: Any) -> Any:
        parts = await orig_build(*args, **kwargs)
        parts.compaction.set_last_words_generator(StubLastWordsGenerator(text="stub summary"))
        orig_compact_group = parts.compaction._compact_group

        def _spy_compact_group(messages: list[Any], group_id: str, group_msgs: list[Any]) -> list[str] | None:
            before_len = len(parts.history.messages())
            res = orig_compact_group(messages, group_id, group_msgs)
            after_len = len(parts.history.messages())
            if res is not None:
                phase1_shifts.append((before_len, after_len))
            return res

        parts.compaction._compact_group = _spy_compact_group  # type: ignore[method-assign]
        return parts

    monkeypatch.setattr(loop_session_module, "build_kernel_node", _observe_build)

    class _ResumePhase1Client(MockChatClient):
        def __init__(self) -> None:
            super().__init__(
                responses=[
                    # Iter 1: fetch a large blob so Phase 1 later has a prior turn to summarize.
                    MockResponse(
                        tool_calls=[("fetch_blob", "c-blob", {})],
                        usage_details=UsageDetails(input_token_count=2000, output_token_count=20),
                    ),
                    MockResponse(
                        text="iter1-done",
                        usage_details=UsageDetails(input_token_count=20000, output_token_count=30),
                    ),
                    # Iter 2: completes cleanly below compaction threshold.
                    MockResponse(
                        text="iter2-done",
                        usage_details=UsageDetails(input_token_count=25000, output_token_count=30),
                    ),
                    # Iter 3 attempt 1: executes t1_work, then crashes before final reply.
                    MockResponse(
                        tool_calls=[("t1_work", "c-t1", {})],
                        usage_details=UsageDetails(input_token_count=26000, output_token_count=20),
                    ),
                    # Iter 3 attempt 2 (resume): executes t2_work with high usage so Phase 1 compacts
                    # Iter 1 before the next model call, shifting Iter 3's anchor right, then crashes again!
                    MockResponse(
                        tool_calls=[("t2_work", "c-t2", {})],
                        usage_details=UsageDetails(
                            input_token_count=budgets.trigger_tokens + 2000, output_token_count=20
                        ),
                    ),
                    # Iter 3 attempt 3 (second resume): finishes cleanly.
                    MockResponse(
                        text="iter3-recovered-ordered",
                        usage_details=UsageDetails(input_token_count=12000, output_token_count=30),
                    ),
                ]
            )
            self._failed_after_t1 = False
            self._failed_after_t2 = False

        def _call_model(self, messages: Any, **kwargs: Any) -> Any:
            if self._call_index == 4 and not self._failed_after_t1:
                self._failed_after_t1 = True
                raise ConnectionError("attempt 1 drop right after T1")
            if self._call_index == 5 and not self._failed_after_t2:
                self._failed_after_t2 = True
                raise ConnectionError("attempt 2 drop right after Phase 1 + T2")
            return super()._call_model(messages, **kwargs)

    node_client = _ResumePhase1Client()
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client], builtin_tools=True)
    install_tools(monkeypatch, tools)

    write_workflow(
        project,
        "resume_phase1_order",
        (
            "from chrys.workflows import Retry, WorkflowBuilder\n"
            "step = 0\n"
            "def next_round(v):\n"
            "    global step\n"
            "    step += 1\n"
            "    return f'round-{step}:{v.text}'\n"
            "wf = WorkflowBuilder('resume phase1 order')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop', "
            "retry=Retry(max_attempts=3, backoff=0))\n"
            "    bump = scope.python('bump', next_round)\n"
            "    scope.edge(coder, bump)\n"
            "    return coder, bump\n"
            "loop = wf.loop('L', body=body, until=lambda _v: step >= 3, max_iterations=3)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(
        tmp_path,
        project=project,
        profiles=[profile],
        models=[tight_model],
        settings=Settings(model_profile="tight-phase1-resume", max_transient_retries=0),
    )
    try:
        await confirm(host, "resume_phase1_order")
        result, _ = await asyncio.wait_for(
            run(host, "resume_phase1_order", input_text="start"), timeout=ENGINE_TURN_TIMEOUT
        )
        assert host.workflow_session_dir is not None
        session_dir = host.workflow_session_dir
    finally:
        await host.shutdown()

    assert result.outcome is RunOutcome.COMPLETED
    assert result.outputs[0].value.text == "round-3:iter3-recovered-ordered"
    assert t1_calls == 1
    assert t2_calls == 1
    # Verify Phase-1 compaction actually ran and inserted a summary (right-shifting history length).
    assert any(after > before for before, after in phase1_shifts), f"Expected Phase-1 right-shift, got {phase1_shifts}"

    # Inspect Attempt 3's actual model request: after Iter 3's user prompt, T1 call/result precedes T2 call/result.
    attempt3_messages = node_client.call_history[-1][0]
    iter3_idx = next(i for i, m in enumerate(attempt3_messages) if m.role == "user" and "round-2:iter2-done" in m.text)
    iter3_events: list[tuple[str, str]] = []
    for msg in attempt3_messages[iter3_idx + 1 :]:
        for c in msg.contents:
            if c.type == "function_call":
                iter3_events.append(("call", str(c.name)))
            elif c.type == "function_result":
                iter3_events.append(("result", str(c.result)))
    assert iter3_events == [
        ("call", "t1_work"),
        ("result", "t1-result-1"),
        ("call", "t2_work"),
        ("result", "t2-result-1"),
    ]

    # Inspect both Attempt 2's failed archive and Attempt 3's completed archive: T1 and T2 appear once in exact order.
    rdir = run_dir(session_dir, result.run_id)
    for attempt_no in (2, 3):
        transcript = read_node_transcript(rdir, "coder@iter#3", attempt_no)
        assert transcript is not None
        archive_events: list[tuple[str, str]] = []
        for msg in transcript.replay.messages:
            for c in msg["contents"]:
                if c.get("type") == "function_call":
                    archive_events.append(("call", str(c["name"])))
                elif c.get("type") == "function_result":
                    archive_events.append(("result", str(c["result"])))
        assert archive_events == [
            ("call", "t1_work"),
            ("result", "t1-result-1"),
            ("call", "t2_work"),
            ("result", "t2-result-1"),
        ]


async def test_loop_no_value_manual_retry_rolls_back_failed_iteration_and_keeps_until_retry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P2-2: LOOP_NO_VALUE manual retry discards the skipped-exit iteration; until retry keeps the committed body."""
    from chrys.service.workflows.layout import run_dir
    from chrys.service.workflows.transcript import read_node_transcript

    project = make_workdir(tmp_path)
    profile = make_profile(builtins=[])

    node_client = MockChatClient(
        responses=[
            MockResponse(text="iter1-committed"),
            MockResponse(text="iter2-skipped-exit-reply"),
            MockResponse(text="iter2-retry-success"),
        ]
    )
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), node_client])

    write_workflow(
        project,
        "loop_no_value_retry",
        (
            "from chrys.workflows import WorkflowBuilder\n"
            "edge_evals = 0\n"
            "until_evals = 0\n"
            "def allow_exit(v):\n"
            "    global edge_evals\n"
            "    edge_evals += 1\n"
            "    # Iter 1 succeeds; Iter 2 first try closes every edge into exit -> LOOP_NO_VALUE;\n"
            "    # Iter 2 manual retry opens the edge and succeeds.\n"
            "    return edge_evals != 2\n"
            "def stop(v):\n"
            "    global until_evals\n"
            "    until_evals += 1\n"
            "    if until_evals == 1:\n"
            "        return False\n"
            "    if until_evals == 2:\n"
            "        raise RuntimeError('transient until boom')\n"
            "    return True\n"
            "wf = WorkflowBuilder('loop no value retry')\n"
            "def body(scope):\n"
            f"    coder = scope.agent('coder', profile={PROFILE!r}, context_mode='loop')\n"
            "    sink = scope.python('sink', lambda v: f'out:{v.text}')\n"
            "    scope.edge(coder, sink, when=allow_exit)\n"
            "    return coder, sink\n"
            "loop = wf.loop('L', body=body, until=stop, max_iterations=3)\n"
            "wf.start(loop)\nwf.output(loop)\nworkflow = wf.build()\n"
        ).encode(),
    )

    host = make_host(
        tmp_path,
        project=project,
        profiles=[profile],
        settings=Settings(model_profile="mock", max_transient_retries=0),
        allow_user_interaction=True,
    )
    loop_retries: list[tuple[str, str]] = []

    async def _retry_loop(event: WorkflowNodeStateChanged) -> None:
        if event.node_id == "L" and event.state == "awaiting_retry":
            loop_retries.append((event.error_class, event.failure_phase))
            await host.event_bus.publish(
                WorkflowNodeRetryRequest(
                    run_id=event.run_id,
                    node_id=event.node_id,
                    activation_id=event.activation_id,
                    request_id=f"retry-L-{len(loop_retries)}",
                    expected_failed_attempt=event.attempt,
                )
            )

    try:
        await confirm(host, "loop_no_value_retry")
        await host.event_bus.subscribe(WorkflowNodeStateChanged, _retry_loop)
        try:
            result, _ = await asyncio.wait_for(
                run(host, "loop_no_value_retry", input_text="seed-input"), timeout=ENGINE_TURN_TIMEOUT
            )
        finally:
            await host.event_bus.unsubscribe(WorkflowNodeStateChanged, _retry_loop)
        assert host.workflow_session_dir is not None
        session_dir = host.workflow_session_dir
    finally:
        await host.shutdown()

    assert result.outcome is RunOutcome.COMPLETED
    assert result.outputs[0].value.text == "out:iter2-retry-success"
    # First loop pause is LOOP_NO_VALUE (body phase); second pause is until-phase failure.
    assert loop_retries == [("loop_no_value", "body"), ("evaluation_error", "until")]
    # Model ran exactly 3 times: Iter 1, Iter 2 (skipped exit), Iter 2 (manual retry) — until retry did NOT rerun body.
    assert len(node_client.call_history) == 3

    # On Iter 2 manual retry (3rd call): Iter 1 history is retained, failed Iter 2 reply is absent,
    # and the Iter 2 prompt ("out:iter1-committed") appears only once.
    retry_messages = node_client.call_history[2][0]
    retry_user_texts = [m.text for m in retry_messages if m.role == "user"]
    retry_assistant_texts = [m.text for m in retry_messages if m.role == "assistant"]
    assert any("seed-input" in text for text in retry_user_texts)
    assert sum("out:iter1-committed" in text for text in retry_user_texts) == 1
    assert "iter1-committed" in retry_assistant_texts
    assert "iter2-skipped-exit-reply" not in retry_assistant_texts

    # Turn index advanced only once for Iter 2 (turn_index=1 on retried activation, inherited from coder@iter#1).
    rdir = run_dir(session_dir, result.run_id)
    t_iter1 = read_node_transcript(rdir, "coder@iter#1", 1)
    t_iter2_retry = read_node_transcript(rdir, "coder@iter#3", 1)
    assert t_iter1 is not None and t_iter2_retry is not None
    assert (t_iter1.turn_index, t_iter1.inherited_from_activation) == (0, "")
    assert (t_iter2_retry.turn_index, t_iter2_retry.inherited_from_activation) == (1, "coder@iter#1")
