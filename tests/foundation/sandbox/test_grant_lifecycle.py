# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Real backend acceptance in confined subprocesses with isolated grant owners."""

import pytest

from chrys.foundation.util.session_ids import session_short_id
from tests.support.symlinks import symlink_or_skip

from .conftest import needs_kernel
from .test_tools_and_attacks import TOOLS

pytestmark = needs_kernel

WRITE_APPROVALS = r"""
# A sandbox grant covers path access, not the upstream per-call approval of
# writes outside the workspace. Keep both decisions independently observable.
CORE_ASKED = []
CORE_APPROVED = True
_access_response = _respond
async def _respond(event):
    if event.tool_kind != 'filesystem.write':
        await _access_response(event)
        return
    CORE_ASKED.append({'human_only': event.human_only, 'reuse_offer': event.reuse_offer is not None})
    await BUS.publish(ApprovalResponse(request_id=event.request_id, approved=CORE_APPROVED,
                                      remember_choice='EXACT_SESSION'))
"""

MATRIX = r"""
async def exercise(boundary):
    session = "sess-" + boundary
    path = os.path.join(GRANT, boundary + ".txt")
    tools = FilesystemTools(replace(env, session_id=session))
    TOOLSET.update({tool.name: tool for tool in tools.tools()})

    def make(owner=session, child=False):
        return ApprovalMiddleware(ApprovalPolicy(ApprovalConfig(default='skip',overrides={})),BUS,
            session_id=owner,workspace_roots=[WS],workspace_cwd=WS,sandbox_can_request=not child)

    async def access(mw, value):
        if KIND=='read':
            return await call(mw,'read_file',path=path)
        return await call(mw,'write_file',path=path,content=value,overwrite=True)

    mw=make()
    owners=[mw]
    CORE_ASKED.clear()
    ASKED.clear()
    try:
        sibling=make(child=boundary=='child-close') if boundary in ('sibling-close','child-close') else None
        if sibling is not None: owners.append(sibling)
        ANSWER.update(approved=True,remember={'call':'','turn':'EXACT_TURN','session':'EXACT_SESSION'}[LIFETIME])
        initial=await access(mw,'FIRST')
        initial_prompts=len(ASKED)
        ANSWER.update(approved=False,remember='')
        active=mw
        if boundary=='end-turn':
            mw.reset()
        elif boundary=='last-close':
            await mw.close()
            active=make(); owners.append(active)
        elif boundary=='sibling-close':
            await mw.close(); active=sibling
        elif boundary=='child-close':
            sibling.reset()
            await sibling.close()
        elif boundary=='other-session':
            active=make('other'); owners.append(active)
        following=await access(active,'SECOND')
        return dict(initial=initial, initial_prompts=initial_prompts, following=following,
                    new_prompts=len(ASKED)-initial_prompts, grants=[g.kind for g in RT.grants.entries(session)],
                    core_asked=CORE_ASKED[:])
    finally:
        for owner in owners: await owner.close()
        RT.grants.unload_session(session)

async def scenario():
    for boundary in BOUNDARIES:
        try:
            results[boundary]=await exercise(boundary)
        except Exception as exc:
            exc.add_note(f"grant boundary: {boundary}")
            raise
run(scenario)
"""


@pytest.mark.parametrize("kind", ["read", "write"])
@pytest.mark.parametrize("lifetime", ["call", "turn", "session"])
def test_grant_lifetime_and_ownership(sandbox, kind, lifetime, subtests):
    # Amortize interpreter startup. Each boundary gets a new session, owners,
    # file and tools. The first access must prompt even after an earlier grant.
    boundaries = ("end-turn", "last-close", "sibling-close", "child-close", "other-session")
    for boundary in boundaries:
        (sandbox.granted / f"{boundary}.txt").write_text(f"GRANTED-{boundary}", encoding="utf-8")
    inputs = f"KIND={kind!r}\nLIFETIME={lifetime!r}\nBOUNDARIES={boundaries!r}\n"
    result = sandbox.run(TOOLS + WRITE_APPROVALS + inputs + MATRIX)
    assert result["__status__"]["value"] == "active"
    for boundary in boundaries:
        with subtests.test(boundary=boundary):
            _check_grant(sandbox, kind, lifetime, boundary, result[boundary])


def _check_grant(sandbox, kind, lifetime, boundary, result):
    assert result["initial_prompts"] == 1
    assert not result["initial"].startswith("Error:")
    allowed = (
        lifetime != "call"
        and boundary != "other-session"
        and (lifetime == "session" or boundary in ("sibling-close", "child-close"))
    )
    value = result["following"]
    if allowed:
        assert result["new_prompts"] == 0
        assert not value.startswith("Error:")
    else:
        assert result["new_prompts"] == 1, "expired/foreign grant must require a fresh approval"
        assert value.startswith("Error: sandbox:"), "declined access must not execute the tool"
    operations = result["core_asked"]
    assert operations == [{"human_only": True, "reuse_offer": False}] * (
        (2 if allowed else 1) if kind == "write" else 0
    )
    if kind == "read":
        assert (f"GRANTED-{boundary}" in value) is allowed
    else:
        assert (sandbox.granted / f"{boundary}.txt").read_text() == ("SECOND" if allowed else "FIRST")
    if lifetime == "turn" and boundary in ("end-turn", "last-close"):
        assert "turn" not in result["grants"]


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


@pytest.mark.parametrize("mode", ["manual", "auto"])
def test_remembered_path_grant_does_not_approve_another_external_write(sandbox, mode):
    body = r"""
async def scenario():
    global CORE_APPROVED
    mw=middleware()
    path=os.path.join(GRANT,'f.txt')
    try:
        ANSWER.update(approved=True,remember='EXACT_SESSION')
        results['initial']={'ok':True,'value':await call(mw,'write_file',path=path,content='FIRST',overwrite=True)}
        CORE_APPROVED=False
        mw.set_approval_mode(ApprovalMode(MODE))
        before=len(ASKED)
        results['following']={'ok':True,'value':await call(mw,'write_file',path=path,content='SECOND',overwrite=True)}
        results['new_access_prompts']={'ok':True,'value':len(ASKED)-before}
        results['core_asked']={'ok':True,'value':CORE_ASKED[:]}
    finally:
        await mw.close()
run(scenario)
"""
    result = sandbox.run(TOOLS + WRITE_APPROVALS + f"MODE={mode!r}\n" + body)
    assert not result["initial"]["value"].startswith("Error:")
    assert result["new_access_prompts"]["value"] == 0
    assert result["core_asked"]["value"] == [{"human_only": True, "reuse_offer": False}] * 2
    assert (sandbox.granted / "f.txt").read_text() == "FIRST"


def test_mode_change_while_granting_does_not_bypass_the_current_external_write(sandbox):
    body = r"""
async def scenario():
    global CORE_APPROVED
    mw=middleware()
    # The subscribed handler remains the original dispatcher, so replace its
    # access-response callback while preserving the per-call core decision.
    global _access_response
    original_access=_access_response
    async def change_mode(event):
        mw.set_approval_mode(ApprovalMode.BYPASS)
        await original_access(event)
    _access_response=change_mode
    path=os.path.join(GRANT,'f.txt')
    try:
        ANSWER.update(approved=True,remember='EXACT_SESSION')
        CORE_APPROVED=False
        results['current']={'ok':True,'value':await call(mw,'write_file',path=path,content='WRONG',overwrite=True)}
        with client.scoped(policy.Scope(key='sess-1',roots=(WS,),workdir_root=WS)):
            with open(path) as stream:
                results['after_current']={'ok':True,'value':stream.read()}
        results['next']={'ok':True,'value':await call(mw,'write_file',path=path,content='NEXT',overwrite=True)}
        results['core_asked']={'ok':True,'value':CORE_ASKED[:]}
    finally:
        await mw.close()
run(scenario)
"""
    result = sandbox.run(TOOLS + WRITE_APPROVALS + body)
    assert result["after_current"]["value"] == "GRANTED"
    assert result["core_asked"]["value"] == [{"human_only": True, "reuse_offer": False}]
    assert not result["next"]["value"].startswith("Error:")
    assert (sandbox.granted / "f.txt").read_text() == "NEXT"


@pytest.mark.parametrize("remember", ["", "EXACT_SESSION"])
def test_external_write_approval_previews_existing_content(sandbox, remember):
    result = sandbox.run(
        TOOLS
        + f"REMEMBER = {remember!r}\n"
        + r"""
from chrys.app.tui.screens.dialogs.approval import create_approval_body
previews = []
async def _respond(event):
    if event.presentation_kind == "sandbox.write":
        await BUS.publish(ApprovalResponse(request_id=event.request_id, approved=True, remember_choice=REMEMBER))
        return
    body = await create_approval_body(event.tool_name, event.tool_kind, event.args,
                                     workspace_cwd=event.workspace_cwd, file_referent=event.file_referent)
    previews.append([event.tool_name, body.no_preview if body else "missing", bool(body and body.widgets)])
    await BUS.publish(ApprovalResponse(request_id=event.request_id, approved=True))

async def scenario():
    mw = middleware()
    path = os.path.join(GRANT, "f.txt")
    try:
        await call(mw, "edit_file", path=path, old_string="GRANTED", new_string="edited")
        await call(mw, "write_file", path=path, content="updated", overwrite=True)
        results["previews"] = previews
    finally:
        await mw.close()

run(scenario)
"""
    )
    assert result["previews"] == [["edit_file", "", True], ["write_file", "", True]], result
    assert (sandbox.granted / "f.txt").read_text() == "updated"


def test_read_approval_for_a_file_whose_parent_cannot_be_remembered(sandbox) -> None:
    result = sandbox.run(
        TOOLS
        + r"""
RT.settings.floor_extra = [os.path.join(GRANT, "excluded")]
respond = _respond
async def _respond(event):
    results["offer"] = event.reuse_offer is not None
    await respond(event)

async def scenario():
    mw = middleware()
    path = os.path.join(GRANT, "f.txt")
    try:
        ANSWER.update(approved=True, remember="EXACT_SESSION")
        results["read"] = await call(mw, "read_file", path=path)
        ANSWER.update(approved=False, remember="")
        await call(mw, "read_file", path=path)
        results["prompts"] = len(ASKED)
    finally:
        await mw.close()
run(scenario)
"""
    )
    assert result["offer"] is False, result
    assert "GRANTED" in result["read"], result
    assert result["prompts"] == 2, result


def test_hard_link_cannot_be_approved_by_name(sandbox) -> None:
    (sandbox.granted / "another").hardlink_to(sandbox.granted / "f.txt")
    result = sandbox.run(
        TOOLS
        + r"""
async def scenario():
    mw = middleware()
    try:
        ANSWER.update(approved=True)
        results["message"] = await call(mw, "read_file", path=os.path.join(GRANT, "f.txt"))
        results["prompts"] = len(ASKED)
    finally:
        await mw.close()
run(scenario)
"""
    )
    assert result["prompts"] == 0, result
    assert "hard link" in result["message"] and "credentials" not in result["message"], result


@pytest.mark.parametrize("tool", ["edit_file", "write_file"])
def test_write_replaces_an_external_link_after_approval_of_its_directory(sandbox, tool):
    link = sandbox.granted / "linked.txt"
    link.symlink_to(sandbox.ws / "f.txt")
    result = sandbox.run(
        TOOLS
        + f"TOOL = {tool!r}\n"
        + r"""
dialogs = []
async def _respond(event):
    dialogs.append(event.presentation_kind)
    await BUS.publish(ApprovalResponse(request_id=event.request_id, approved=True))

async def scenario():
    mw = middleware()
    try:
        path = os.path.join(GRANT, "linked.txt")
        args = dict(old_string="WS", new_string="edited") if TOOL == "edit_file" else dict(content="edited", overwrite=True)
        results["outcome"] = await call(mw, TOOL, path=path, **args)
        results["dialogs"] = dialogs
    finally:
        await mw.close()
run(scenario)
"""
    )
    assert result["dialogs"] == ["sandbox.write", ""], result
    assert not link.is_symlink(), result
    assert link.read_text() == "edited"
    assert (sandbox.ws / "f.txt").read_text() == "WS"


@pytest.mark.parametrize(("hard_links", "linked"), [(True, False), (False, False), (True, True)])
def test_session_tmp_tools_and_command_read_only_access(sandbox, hard_links, linked):
    body = r"""
import errno
from chrys.foundation.platform.files import directory_ignores_case
from chrys.foundation.sandbox.process import patches
from chrys.foundation.util.session_ids import session_short_id
def no_links(*args, **kwargs):
    raise OSError(errno.ENOTSUP, "Hard links unavailable")
if not HARD_LINKS:
    patches._original_link = no_links
session = RT.sessions_dir / session_short_id(env.session_id)
if LINKED:
    archive = RT.sessions_dir / 'archive'
    archive.mkdir(parents=True)
    session.symlink_to(archive, target_is_directory=True)
session.mkdir(parents=True,exist_ok=True)
(session/'session.json').write_text('INTERNAL')
other = RT.sessions_dir / 'other' / 'tmp'
other.mkdir(parents=True)
(other/'secret').write_text('OTHER')
fs = FilesystemTools(env, session_dir=session, session_id=env.session_id)
TOOLSET.update({tool.name:tool for tool in [*fs.tools(), *ShellTools(env, session_dir=session).tools()]})
async def scenario():
    mw = middleware()
    path = str(session / 'tmp' / 'main' / 'check.sh')
    try:
        results['create'] = await call(mw,'write_file',path=path,content="#!/bin/sh\necho HELLO")
        if directory_ignores_case(str(session)):
            path = str(session / 'TMP' / 'main' / 'check.sh')
        results['edit'] = await call(mw,'edit_file',path=path,old_string="HELLO",new_string="DONE")
        results['read'] = await call(mw,'read_file',path=path)
        results['asked'] = list(ASKED)
        results['run'] = await call(mw,SHELL,command=f'"{path}"',reason='run')
        results['write'] = await call(mw,SHELL,command=f'echo replaced > "{path}"',reason='check read only')
        results['private'] = await call(mw,SHELL,command=f'cat "{session}/session.json" "{other}/secret"',reason='check scope')
        results['file'] = await call(mw,'read_file',path=path)
        results['denied'] = await call(mw,'write_file',path=str(other/'secret'),content='BAD',overwrite=True)
        ANSWER.update(approved=True)
        results['delete'] = await call(mw,'delete_session_tmp',path=path)
        results['gone'] = not os.path.exists(path)
    finally:
        await mw.close()
run(scenario)
"""
    result = sandbox.run(TOOLS + f"HARD_LINKS={hard_links!r}\nLINKED={linked!r}\n" + body)
    assert result["__status__"]["value"] == "active"
    assert result["asked"] == []
    assert "Written" in result["create"], result
    assert "Replaced" in result["edit"], result
    assert "DONE" in result["read"]
    assert "DONE" in result["run"], result
    assert "DONE" in result["file"]
    assert "INTERNAL" not in result["private"] and "OTHER" not in result["private"]
    assert result["denied"].startswith("Error:")
    assert result["gone"], result


@pytest.mark.parametrize("alternate_case", [False, True])
def test_linked_session_tmp_access_follows_storage_identity(sandbox, alternate_case):
    sessions = sandbox.root / "config" / "sessions"
    sessions.mkdir()
    archive = sandbox.other
    if alternate_case:
        archive = sessions.with_name("Sessions") / "archive"
        archive.mkdir(parents=True)
    internal = archive.parent.samefile(sessions)
    symlink_or_skip(sessions / session_short_id("sess-1"), archive, target_is_directory=True)
    scratch = archive / "tmp"
    scratch.mkdir()
    (scratch / "note.txt").write_text("ARCHIVE_NOTE", encoding="utf-8")
    result = sandbox.run(
        TOOLS
        + r"""
from chrys.foundation.util.session_ids import session_short_id
session = RT.sessions_dir / session_short_id(env.session_id)
fs = FilesystemTools(env, session_dir=session, session_id=env.session_id)
TOOLSET.update({t.name: t for t in fs.write_tools()})
TOOLSET.update({t.name: t for t in ShellTools(env, session_dir=session).tools()})

async def scenario():
    mw = middleware()
    path = str(session / "tmp" / "note.txt")
    command = f'cat "{path}"'
    try:
        results["initial"] = await call(mw, SHELL, command=command, reason="read note")
        ANSWER.update(approved=True, remember="EXACT_TURN")
        results["grant"] = await call(mw, "read_file", path=path)
        ANSWER.update(approved=False)
        results["allowed"] = await call(mw, SHELL, command=command, reason="read note")
        mw.reset()
        results["expired"] = await call(mw, SHELL, command=command, reason="read note")
        ASKED.clear()
        script = str(session / "tmp" / "main" / "check.py")
        results["create"] = await call(mw, "write_file", path=script, content="print(1)")
        if "Written" in results["create"]:
            results["edit"] = await call(mw, "edit_file", path=script, old_string="1", new_string="2")
            ANSWER.update(approved=True, remember="")
            results["delete"] = await call(mw, "delete_session_tmp", path=script)
        results["asked"] = [request["tool"] for request in ASKED]
    finally:
        await mw.close()
run(scenario)
"""
    )
    assert result["__status__"]["value"] == "active"
    assert ("ARCHIVE_NOTE" in result["initial"]) is internal, result
    assert "ARCHIVE_NOTE" in result["grant"] and "ARCHIVE_NOTE" in result["allowed"], result
    assert ("ARCHIVE_NOTE" in result["expired"]) is internal, result
    if internal:
        assert "Written" in result["create"] and "Replaced" in result["edit"], result
        assert "Removed" in result["delete"] and result["asked"] == ["delete_session_tmp"], result
    else:
        assert result["create"].startswith("Error: sandbox:"), result
    assert not (scratch / "main" / "check.py").exists()
