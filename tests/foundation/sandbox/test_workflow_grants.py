# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Actual workflow scheduling and file tools under the real process sandbox."""

from __future__ import annotations

from pathlib import Path

import pytest

from .conftest import Sandbox, needs_kernel
from .test_tools_and_attacks import TOOLS

pytestmark = needs_kernel

_WORKFLOW = r"""
from pathlib import Path
import pytest
from chrys.service.llm.mock import MockChatClient, MockResponse
from chrys.foundation.events.types import InvocationToolCallResult
from tests.orchestration.workflows._hosting import (
    make_workdir, patch_runtime, write_workflow, make_host, make_profile, confirm, run as run_workflow,
)
from tests.orchestration.workflows.test_agent_node_retry import _hold_node_deadline, _workflow, _NODE_TIMEOUT
from tests.support.waiting import wait_for, ENGINE_TURN_TIMEOUT

async def scenario():
    patch=pytest.MonkeyPatch()
    project=make_workdir(Path(WS))
    G=os.path.join(GRANT, 'f.txt')
    responses=[MockResponse(tool_calls=[('read_file','read-granted',{'path':G})])]
    if ENDING in ('stop','retry'):
        responses.append(MockResponse(text='never',delay=3600))
    if ENDING=='retry':
        responses.append(MockResponse(tool_calls=[('read_file','read-after-resume',{'path':G})]))
    responses.append(MockResponse(text='workflow complete'))
    model=MockChatClient(responses=responses)
    patch_runtime(patch,[MockChatClient(responses=[]),model],builtin_tools=True)
    expire=_hold_node_deadline(patch)
    write_workflow(project,'review',_workflow(max_attempts=2,timeout=_NODE_TIMEOUT))
    host=make_host(Path(CONFIG),project=project,profiles=[make_profile(builtins=['filesystem.read'])])
    task=None
    observed=[]
    async def tool_finished(event):
        if event.tool_name=='read_file':
            observed.append({'call':event.call_id,'attempt':event.origin.attempt,'result':event.result,
                             'grants':[g.id for g in RT.grants.entries(host.workflow_session_id) if g.kind=='turn']})
    await host.event_bus.subscribe(InvocationToolCallResult,tool_finished)
    try:
        await confirm(host,'review')
        task=asyncio.create_task(run_workflow(host,'review',input_text='Read @'+G))
        if ENDING in ('stop','retry'):
            await wait_for(lambda:len(model.call_history)==2 or task.done(),timeout=ENGINE_TURN_TIMEOUT)
            assert not task.done()
            scope=host.workflow_session_id
            results['during']={'ok':True,'value':[g.kind for g in RT.grants.entries(scope)]}
            if ENDING=='stop': await host.cancel_workflow()
            else: expire.set()
        outcome,events=await task
        scope=host.workflow_session_id
        results['observed']={'ok':True,'value':observed}
        results['outcome']={'ok':True,'value':outcome.outcome.value}
        results['scope']={'ok':True,'value':scope}
        results['model_calls']={'ok':True,'value':len(model.call_history)}
        messages=model.call_history[-1][0]
        results['read_results']={'ok':True,'value':json.dumps([m.to_dict() for m in messages if any(c.type=='function_result' for c in m.contents)])}
        results['after']={'ok':True,'value':[g.kind for g in RT.grants.entries(scope)]}
        # A new operation in the same workflow session cannot reuse the ended grant.
        fresh=middleware(session=scope)
        try:
            ANSWER.update(approved=False)
            before=len(ASKED)
            results['fresh_read']={'ok':True,'value':await call(fresh,'read_file',path=G)}
            results['fresh_prompts']={'ok':True,'value':len(ASKED)-before}
        finally: await fresh.close()
    finally:
        if task is not None and not task.done():
            task.cancel()
            await asyncio.gather(task,return_exceptions=True)
        await host.shutdown()
        await host.event_bus.unsubscribe(InvocationToolCallResult,tool_finished)
        patch.undo()
run(scenario)
"""


@pytest.mark.parametrize("ending", ["complete", "stop", "retry"])
def test_real_workflow_grants_end_after_completion_stop_or_retry(sandbox: Sandbox, ending: str) -> None:
    result = sandbox.run(
        TOOLS + f"ENDING={ending!r}\n" + _WORKFLOW, env={"PYTHONPATH": str(Path(__file__).resolve().parents[3])}
    )
    assert result["__status__"]["value"] == "active", result
    assert result["outcome"]["value"] == ("cancelled" if ending == "stop" else "completed"), result
    assert "GRANTED" in str(result["read_results"]["value"]), result
    if ending != "complete":
        assert "turn" in result["during"]["value"], result
    assert result["model_calls"]["value"] == (4 if ending == "retry" else 2), result
    observed = result["observed"]["value"]
    assert len(observed) == (2 if ending == "retry" else 1), result
    assert len({item["call"] for item in observed}) == len(observed), "resumption must not replay a completed call"
    assert all("GRANTED" in item["result"] for item in observed), result
    assert observed[0]["grants"], result
    if ending == "retry":
        assert [item["attempt"] for item in observed] == [1, 2], result
        assert observed[1]["grants"] == observed[0]["grants"], (
            "resume must retain the existing grant, not silently regrant it"
        )
    assert "turn" not in result["after"]["value"], result
    assert result["fresh_prompts"]["value"] == 1, result
    assert result["fresh_read"]["value"].startswith("Error: sandbox:"), result


@pytest.mark.parametrize("folder", [False, True])
def test_shell_first_sees_user_mentions_for_the_current_turn(sandbox: Sandbox, folder: bool) -> None:
    (sandbox.granted / "more.txt").write_text("SECOND", encoding="utf-8")
    result = sandbox.run(
        TOOLS
        + f"\nFOLDER={folder!r}\n"
        + r"""
import shlex
async def scenario():
    mw = middleware(mode=ApprovalMode.BYPASS)
    path = os.path.join(GRANT, "f.txt")
    other = os.path.join(GRANT, "more.txt")
    selected = GRANT if FOLDER else path
    async def read(name):
        return await call(mw, SHELL, command="cat " + shlex.quote(name), reason="Read requested file")
    try:
        mw.set_user_messages([f'Please read @"{selected}"'])
        results["first"] = await read(path)
        results["again"] = await call(mw, "read_file", path=path)
        results["other"] = await read(other)
        results["grants"] = [(g.path, g.access, g.kind) for g in RT.grants.entries("sess-1")]
        mw.reset()
        results["next"] = await read(path)
        results["requests"] = ASKED[:]
    finally:
        await mw.close()
run(scenario)
"""
    )
    assert "GRANTED" in result["first"] and "GRANTED" in result["again"], result
    assert ("SECOND" in result["other"]) is folder
    assert result["grants"] == [[str(sandbox.granted if folder else sandbox.granted / "f.txt"), "read", "turn"]]
    assert "GRANTED" not in result["next"]
    assert result["requests"] == []


def test_hard_link_mention_does_not_disrupt_other_reads(sandbox: Sandbox) -> None:
    (sandbox.granted / "copy.txt").hardlink_to(sandbox.granted / "f.txt")
    (sandbox.granted / "more.txt").write_text("SECOND", encoding="utf-8")
    result = sandbox.run(
        TOOLS
        + r"""
async def scenario():
    mw = middleware(mode=ApprovalMode.BYPASS)
    linked = os.path.join(GRANT, "f.txt")
    other = os.path.join(GRANT, "more.txt")
    try:
        mw.set_user_messages([f'Read @"{linked}" and @"{other}"'])
        results["workspace"] = await call(mw, "read_file", path=os.path.join(WS, "f.txt"))
        results["other"] = await call(mw, "read_file", path=other)
        results["grants"] = [g.path for g in RT.grants.entries("sess-1")]
    finally:
        await mw.close()
run(scenario)
"""
    )
    assert "WS" in result["workspace"], result
    assert "SECOND" in result["other"], result
    assert result["grants"] == [str(sandbox.granted / "more.txt")]


_PARALLEL_LOOP_WORKFLOW = r"""
from pathlib import Path
from dataclasses import replace as dc_replace
import pytest
from chrys.foundation.events.types import (
    ApprovalRequest,
    ApprovalResponse,
    InvocationToolCallResult,
    WorkflowNodeRetryRequest,
    WorkflowNodeStateChanged,
)
from chrys.foundation.sandbox.process.runtime import confine
from chrys.orchestration.engine.build import builder as builder_module
from chrys.orchestration.workflows import agent_node_build as agent_node_module
from chrys.service.llm.mock import MockChatClient, MockResponse
from chrys.service.profiles.agents.schema import ApprovalConfig, ModelConfig
from chrys.service.profiles.models.schema import ModelProfile
from tests.orchestration.workflows._hosting import (
    make_workdir, write_workflow, make_host, make_profile, confirm, run as run_workflow,
)

async def scenario():
    patch = pytest.MonkeyPatch()
    project = make_workdir(Path(WS))
    if LAYOUT == "disjoint":
        dir_a = Path(GRANT) / "a_dir"
        file_a = str(dir_a / "a.txt")
        file_b = str(Path(GRANT) / "b_dir" / "b.txt")
    elif LAYOUT == "shared_dir":
        dir_a = Path(GRANT) / "shared"
        file_a = str(dir_a / "a.txt")
        file_b = str(dir_a / "b.txt")
    else:
        dir_a = Path(GRANT) / "shared"
        file_a = str(dir_a / "a.txt")
        file_b = str(dir_a / "sub" / "b.txt")
    dir_a_real = str(dir_a.resolve())
    file_b_real = str(Path(file_b).resolve())

    a_first_read_done = asyncio.Event()
    b_first_read_done = asyncio.Event()
    a_turn_ended = asyncio.Event()
    b_iter2_started = asyncio.Event()
    turn_end_observations = []

    orig_end_turn = RT.end_turn

    def tracked_end_turn(scope_key, *, owner=None):
        before = {g.path for g in RT.grants.entries(scope_key) if g.kind == "turn"}
        orig_end_turn(scope_key, owner=owner)
        after = {g.path for g in RT.grants.entries(scope_key) if g.kind == "turn"}
        revoked = before - after
        if b_first_read_done.is_set() and not a_turn_ended.is_set() and before:
            turn_end_observations.append({
                "revoked_a": dir_a_real in revoked,
                "b_still_covered": any(confine.is_within(file_b_real, p) for p in after),
            })
            a_turn_ended.set()

    patch.setattr(RT, "end_turn", tracked_end_turn)

    class _ClientA(MockChatClient):
        def __init__(self):
            responses = [
                MockResponse(tool_calls=[("read_file", "a-read-1", {"path": file_a})]),
                MockResponse(text="a-iter1-attempt1"),
            ]
            if A_OUTCOME == "outgoing_rollback":
                responses.append(MockResponse(text="a-iter1-attempt2"))
            responses.append(MockResponse(text="a-iter2"))
            super().__init__(responses=responses)

        def _inner_get_response(self, *, messages, stream, options, **kwargs):
            call_no = self._call_index
            inner = super()._inner_get_response(messages=messages, stream=stream, options=options, **kwargs)

            async def _gated():
                if LAYOUT == "disjoint":
                    if call_no == 0:
                        await b_first_read_done.wait()
                else:
                    if call_no == 1:
                        a_first_read_done.set()
                        await b_first_read_done.wait()
                return await inner

            return _gated()

    class _ClientB(MockChatClient):
        def __init__(self):
            super().__init__(responses=[
                MockResponse(tool_calls=[("read_file", "b-read-1", {"path": file_b})]),
                MockResponse(tool_calls=[("read_file", "b-read-2", {"path": file_b})]),
                MockResponse(text="b-iter1"),
                MockResponse(tool_calls=[("read_file", "b-read-iter2", {"path": file_b})]),
                MockResponse(text="b-iter2"),
            ])

        def _inner_get_response(self, *, messages, stream, options, **kwargs):
            call_no = self._call_index
            inner = super()._inner_get_response(messages=messages, stream=stream, options=options, **kwargs)

            async def _gated():
                if LAYOUT != "disjoint" and call_no == 0:
                    await a_first_read_done.wait()
                elif call_no == 1:
                    b_first_read_done.set()
                    await a_turn_ended.wait()
                elif call_no == 3:
                    b_iter2_started.set()
                return await inner

            return _gated()

    main_client = MockChatClient(responses=[])
    client_a = _ClientA()
    client_b = _ClientB()

    async def _main_client(*_args, **kwargs):
        main_client._on_intermediate_text = kwargs.get("on_intermediate_text")
        return main_client

    async def _create_client(*args, **kwargs):
        model = args[0] if args else kwargs.get("profile")
        chosen = client_a if getattr(model, "id", "") == "model-a" else client_b
        chosen._on_intermediate_text = kwargs.get("on_intermediate_text")
        return chosen

    patch.setattr(builder_module, "create_client", _main_client)
    patch.setattr(agent_node_module, "create_client", _create_client)

    edge_body = (
        "_edge_calls = 0\n"
        "def check_a(v):\n"
        "    global _edge_calls\n"
        "    _edge_calls += 1\n"
        "    if _edge_calls == 1:\n"
        "        raise RuntimeError('transient outgoing failure')\n"
        "    return True\n"
        if A_OUTCOME == "outgoing_rollback"
        else "def check_a(v):\n    return True\n"
    )
    script = (
        "from chrys.workflows import Retry, WorkflowBuilder\n"
        "step = 0\n"
        "def merge(value):\n"
        "    global step\n"
        "    step += 1\n"
        "    return f'step-{step}'\n"
        + edge_body
        + "wf = WorkflowBuilder('parallel_grants')\n"
        "def body(scope):\n"
        "    fan = scope.python('fan', lambda v: v)\n"
        "    a = scope.agent('node_a', profile='p_a', context_mode='loop',\n"
        "                    retry=Retry(max_attempts=2, backoff=0))\n"
        "    b = scope.agent('node_b', profile='p_b', context_mode='loop')\n"
        "    a_gate = scope.python('a_gate', lambda v: v.text)\n"
        "    joiner = scope.python('join', merge)\n"
        "    scope.edge(fan, a)\n"
        "    scope.edge(fan, b)\n"
        "    scope.edge(a, a_gate, when=check_a)\n"
        "    scope.join([a_gate, b], joiner)\n"
        "    return fan, joiner\n"
        "loop = wf.loop('work', body=body, until=lambda _v: step >= 2, max_iterations=2)\n"
        "wf.start(loop)\n"
        "wf.output(loop)\n"
        "workflow = wf.build()\n"
    )
    write_workflow(project, "parallel_grants", script.encode("utf-8"))

    prof_main = dc_replace(make_profile("main", builtins=["filesystem.read"]), approval=ApprovalConfig(default="skip"))
    prof_a = dc_replace(
        make_profile("p_a", builtins=["filesystem.read"]),
        approval=ApprovalConfig(default="skip"),
        model=ModelConfig(profile_id="model-a"),
    )
    prof_b = dc_replace(
        make_profile("p_b", builtins=["filesystem.read"]),
        approval=ApprovalConfig(default="skip"),
        model=ModelConfig(profile_id="model-b"),
    )
    host = make_host(
        Path(CONFIG),
        project=project,
        profiles=[prof_main, prof_a, prof_b],
        models=[
            ModelProfile(id="model-a", name="mock-a", provider="mock", model_id="mock", stream=False),
            ModelProfile(id="model-b", name="mock-b", provider="mock", model_id="mock", stream=False),
        ],
        profile_name="main",
        allow_user_interaction=True,
        approval_mode=ApprovalMode.MANUAL,
    )

    prompts = []
    tool_results = []
    retried_a = False

    async def on_approval(event):
        if event.presentation_kind != "sandbox.read":
            await host.event_bus.publish(ApprovalResponse(request_id=event.request_id, approved=True))
            return
        approve = not b_iter2_started.is_set()
        prompts.append({"tool": event.tool_name, "intent": event.intent_summary, "approved": approve})
        await host.event_bus.publish(
            ApprovalResponse(
                request_id=event.request_id,
                approved=approve,
                remember_choice="EXACT_TURN" if approve else "",
            )
        )

    async def on_tool_result(event):
        if event.tool_name == "read_file":
            tool_results.append(event.result)

    async def on_node_state(event):
        nonlocal retried_a
        if event.node_id == "node_a" and event.state == "awaiting_retry" and not retried_a:
            retried_a = True
            await host.event_bus.publish(
                WorkflowNodeRetryRequest(
                    run_id=event.run_id,
                    node_id=event.node_id,
                    activation_id=event.activation_id,
                    request_id="retry-node-a",
                    expected_failed_attempt=event.attempt,
                )
            )

    await host.event_bus.subscribe(ApprovalRequest, on_approval)
    await host.event_bus.subscribe(InvocationToolCallResult, on_tool_result)
    await host.event_bus.subscribe(WorkflowNodeStateChanged, on_node_state)
    try:
        await confirm(host, "parallel_grants")
        outcome, _events = await asyncio.wait_for(
            run_workflow(host, "parallel_grants", input_text="start"), timeout=20
        )
        results["outcome"] = outcome.outcome.value
        results["prompts"] = prompts
        results["tool_results"] = tool_results
        results["retried_a"] = retried_a
        results["turn_end_observations"] = turn_end_observations
        results["remaining_turn_grants"] = [
            g.path for g in RT.grants.entries(host.workflow_session_id) if g.kind == "turn"
        ]
    finally:
        await host.shutdown()
        await host.event_bus.unsubscribe(ApprovalRequest, on_approval)
        await host.event_bus.unsubscribe(InvocationToolCallResult, on_tool_result)
        await host.event_bus.unsubscribe(WorkflowNodeStateChanged, on_node_state)
        patch.undo()

run(scenario)
"""


@pytest.mark.parametrize("layout", ["disjoint", "shared_dir", "parent_child"])
@pytest.mark.parametrize("a_outcome", ["commit", "outgoing_rollback"])
def test_parallel_loop_node_end_turn_keeps_sibling_turn_grant(sandbox: Sandbox, layout: str, a_outcome: str) -> None:
    if layout == "disjoint":
        dir_a = sandbox.granted / "a_dir"
        dir_b = sandbox.granted / "b_dir"
        dir_a.mkdir()
        dir_b.mkdir()
        (dir_a / "a.txt").write_text("GRANTED-A", encoding="utf-8")
        (dir_b / "b.txt").write_text("GRANTED-B", encoding="utf-8")
    elif layout == "shared_dir":
        shared = sandbox.granted / "shared"
        shared.mkdir()
        (shared / "a.txt").write_text("GRANTED-A", encoding="utf-8")
        (shared / "b.txt").write_text("GRANTED-B", encoding="utf-8")
    else:
        shared = sandbox.granted / "shared"
        nested = shared / "sub"
        nested.mkdir(parents=True)
        (shared / "a.txt").write_text("GRANTED-A", encoding="utf-8")
        (nested / "b.txt").write_text("GRANTED-B", encoding="utf-8")

    result = sandbox.run(
        TOOLS + f"\nLAYOUT={layout!r}\nA_OUTCOME={a_outcome!r}\n" + _PARALLEL_LOOP_WORKFLOW,
        env={"PYTHONPATH": str(Path(__file__).resolve().parents[3])},
    )
    assert result["__status__"]["value"] == "active", result
    assert result["outcome"] == "completed", result
    assert result["retried_a"] is (a_outcome == "outgoing_rollback"), result
    assert result["turn_end_observations"] == [{"revoked_a": layout == "disjoint", "b_still_covered": True}], result
    tool_results = result["tool_results"]
    assert len(tool_results) == 4, tool_results
    assert sum("GRANTED-A" in item for item in tool_results) == 1, tool_results
    assert sum("GRANTED-B" in item for item in tool_results) == 2, tool_results
    assert tool_results[-1].startswith("Error: sandbox:"), tool_results
    prompts = result["prompts"]
    if layout == "disjoint":
        # Iter 1 B grant, iter 1 A grant, and iter 2 B re-prompt after B's own turn ended.
        assert [p["approved"] for p in prompts] == [True, True, False], prompts
    else:
        # Iter 1 A grants the shared folder once; B reuses it before and after A ends; iter 2 B must re-prompt.
        assert [p["approved"] for p in prompts] == [True, False], prompts
    assert result["remaining_turn_grants"] == [], result
