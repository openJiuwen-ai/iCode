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
