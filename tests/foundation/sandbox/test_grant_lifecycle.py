# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Real backend acceptance; every parameter runs in a fresh confined process."""

import pytest

from .conftest import needs_kernel
from .test_tools_and_attacks import TOOLS

pytestmark = needs_kernel

MATRIX = r"""
def make(session='sess-1', child=False):
    return ApprovalMiddleware(ApprovalPolicy(ApprovalConfig(default='skip',overrides={})),BUS,
        session_id=session,workspace_roots=[WS],workspace_cwd=WS,sandbox_can_request=not child)

async def access(mw, value):
    path=os.path.join(GRANT,'f.txt')
    if KIND=='read':
        return await call(mw,'read_file',path=path)
    return await call(mw,'write_file',path=path,content=value,overwrite=True)

async def scenario():
    mw=make()
    owners=[mw]
    sibling=make(child=BOUNDARY=='child-close') if BOUNDARY in ('sibling-close','child-close') else None
    if sibling is not None: owners.append(sibling)
    ANSWER.update(approved=True,remember={'call':'','turn':'EXACT_TURN','session':'EXACT_SESSION'}[LIFETIME])
    results['initial']={'ok':True,'value':await access(mw,'FIRST')}
    ANSWER.update(approved=False,remember='')
    active=mw
    if BOUNDARY=='end-turn':
        mw.reset()
    elif BOUNDARY=='last-close':
        await mw.close()
        active=make(); owners.append(active)
    elif BOUNDARY=='sibling-close':
        await mw.close(); active=sibling
    elif BOUNDARY=='child-close':
        sibling.reset()
        await sibling.close()
    elif BOUNDARY=='other-session':
        active=make('sess-2'); owners.append(active)
    before=len(ASKED)
    try:
        results['following']={'ok':True,'value':await access(active,'SECOND')}
        results['new_prompts']={'ok':True,'value':len(ASKED)-before}
        results['grants']={'ok':True,'value':[g.kind for g in RT.grants.entries('sess-1')]}
    finally:
        for owner in owners: await owner.close()
run(scenario)
"""


@pytest.mark.parametrize("kind", ["read", "write"])
@pytest.mark.parametrize("lifetime", ["call", "turn", "session"])
@pytest.mark.parametrize("boundary", ["end-turn", "last-close", "sibling-close", "child-close", "other-session"])
def test_grant_lifetime_and_ownership(sandbox, kind, lifetime, boundary):
    inputs = f"KIND={kind!r}\nLIFETIME={lifetime!r}\nBOUNDARY={boundary!r}\n"
    result = sandbox.run(TOOLS + inputs + MATRIX)
    assert result["__status__"]["value"] == "active"
    assert not result["initial"]["value"].startswith("Error:")
    allowed = (
        lifetime != "call"
        and boundary != "other-session"
        and (lifetime == "session" or boundary in ("sibling-close", "child-close"))
    )
    value = result["following"]["value"]
    if allowed:
        assert result["new_prompts"]["value"] == 0
        assert not value.startswith("Error:")
    else:
        assert result["new_prompts"]["value"] == 1, "expired/foreign grant must require a fresh approval"
        assert value.startswith("Error: sandbox:"), "declined access must not execute the tool"
    if kind == "read":
        assert ("GRANTED" in value) is allowed
    else:
        assert (sandbox.granted / "f.txt").read_text() == ("SECOND" if allowed else "FIRST")
    if lifetime == "turn" and boundary in ("end-turn", "last-close"):
        assert "turn" not in result["grants"]["value"]


@pytest.mark.parametrize("kind", ["read", "write"])
def test_stopped_execution_cannot_use_an_existing_grant(sandbox, kind):
    body = r"""
from chrys.foundation.models.execution_validity import ExecutionValidityLatch, PassExecutionBinding
async def scenario():
    mw=ApprovalMiddleware(ApprovalPolicy(ApprovalConfig(default='skip',overrides={})),BUS,
        session_id='sess-1',workspace_roots=[WS],workspace_cwd=WS)
    latch=ExecutionValidityLatch()
    mw.bind_pass(PassExecutionBinding(validity=latch.validity,pass_handle=latch.pass_handle))
    async def access(value):
        if KIND=='read': return await call(mw,'read_file',path=os.path.join(GRANT,'f.txt'))
        return await call(mw,'write_file',path=os.path.join(GRANT,'f.txt'),content=value,overwrite=True)
    try:
        ANSWER.update(approved=True,remember='EXACT_TURN')
        results['initial']={'ok':True,'value':await access('FIRST')}
        latch.invalidate('user_stopped')
        before=len(ASKED)
        try:
            value=await access('SECOND')
        except asyncio.CancelledError:
            value='cancelled'
        results['after_stop']={'ok':True,'value':value}
        results['new_prompts']={'ok':True,'value':len(ASKED)-before}
    finally: await mw.close()
run(scenario)
"""
    result = sandbox.run(TOOLS + f"KIND={kind!r}\n" + body)
    assert result["__status__"]["value"] == "active"
    assert not result["initial"]["value"].startswith("Error:")
    assert result["after_stop"]["value"] == "cancelled"
    assert result["new_prompts"]["value"] == 0
    if kind == "write":
        assert (sandbox.granted / "f.txt").read_text() == "FIRST"
