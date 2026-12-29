# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Drive the terminal over a real ACP connection without a local session host."""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

import pytest
from textual.widgets import Static

from chrys.app.tui.remote import RemoteApp, _Permission
from chrys.app.tui.screens.dialogs.ask_user import AskUserDialog
from chrys.app.tui.widgets.chat.messages import AgentMessage, InterruptedMessage, UserMessage
from tests.app.acp.test_chrys_in_chrys import _ScriptedOpenAiServer, _workflow_workspace
from tests.support.waiting import ENGINE_TEST_WAIT_TIMEOUT, ENGINE_TURN_TIMEOUT, wait_for, with_wait_deadline


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_terminal_approves_asks_cancels_and_retries(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    target = tmp_path / "workspace" / "result.txt"
    server = _ScriptedOpenAiServer(write_path=target)
    await server.start()
    try:
        home, workspace, config, _ = await asyncio.to_thread(
            _workflow_workspace, tmp_path, "remote", base_url=server.base_url
        )
        monkeypatch.setenv("HOME", str(home))
        monkeypatch.setenv("USERPROFILE", str(home))
        monkeypatch.setenv("APPDATA", str(home / "appdata"))
        app = RemoteApp([sys.executable, "-m", "chrys.app.cli.app", "acp", "-a", "RemoteSmoke"], str(workspace))
        async with app.run_test(size=(110, 36)) as pilot:
            await wait_for(lambda: app._online, timeout=ENGINE_TURN_TIMEOUT, description="ACP ready")
            app.entry.text = "/approval manual"
            await pilot.press("enter")
            await wait_for(lambda: not app._busy and app._mode == "manual")
            app.entry.text = "write and ask"
            await pilot.press("enter")
            await wait_for(
                lambda: isinstance(app.screen, _Permission) and app.screen.is_mounted,
                timeout=ENGINE_TURN_TIMEOUT,
                description="approval",
            )
            await pilot.press("home", "enter")
            await wait_for(
                lambda: isinstance(app.screen, AskUserDialog) and app.screen.is_mounted,
                timeout=ENGINE_TURN_TIMEOUT,
                description="question",
            )
            assert await asyncio.to_thread(target.read_text) == "nested permission bridge"
            await pilot.press("ctrl+c")
            await wait_for(
                lambda: not app._busy and not app._dialogs, timeout=ENGINE_TURN_TIMEOUT, description="cancel"
            )
            app.entry.text = "/retry"
            await pilot.press("enter")
            await wait_for(
                lambda: any("child result" in m.text for m in app.chat.query(AgentMessage)),
                timeout=ENGINE_TURN_TIMEOUT,
                description="retry answer",
            )
            assert [m.text for m in app.chat.query(UserMessage)] == ["write and ask"]
            await wait_for(lambda: not app._busy)
            assert not list(app.chat.query(InterruptedMessage))
            # Escaping a slash sends literal text, even if ACP recognizes a workspace command.
            requests = len(server.main_requests)
            app.entry.text = "//workspace new demo"
            await pilot.press("enter")
            await wait_for(lambda: not app._busy and not app.entry.text, timeout=ENGINE_TURN_TIMEOUT)
            assert not (config / "workspaces.json").exists()
            assert len(server.main_requests) == requests + 1
            assert "/workspace new demo" in json.dumps(server.main_requests[-1]["messages"])
    finally:
        await server.close()


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_remote_workflow_replaces_withdrawn_question(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from textual.widgets import Button

    from chrys.app.tui.widgets.chat.messages import SystemMessage
    from chrys.app.tui.widgets.text_area import EnhancedTextArea
    from chrys.orchestration.workflows.catalog import WorkflowCatalog
    from tests.support.workflow_workers import python_workflow

    home, workspace, config, source = await asyncio.to_thread(_workflow_workspace, tmp_path, "question")
    await asyncio.to_thread(
        source.write_bytes,
        python_workflow(
            """import asyncio
async def ask(value, ctx):
    old = asyncio.create_task(ctx.ask('old'))
    await asyncio.sleep(0)
    old.cancel()
    await asyncio.gather(old, return_exceptions=True)
    return await ctx.ask('Colour?')
""",
            "ask",
        ),
    )
    catalog = WorkflowCatalog(config_dir=config, workdir=workspace)
    catalog.confirm(await catalog.preview("question", trust=True))
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    monkeypatch.setenv("APPDATA", str(home / "appdata"))
    app = RemoteApp([sys.executable, "-m", "chrys.app.cli.app", "acp", "-a", "RemoteSmoke"], str(workspace))
    async with app.run_test(size=(110, 36)) as pilot:
        await wait_for(lambda: app._online, timeout=ENGINE_TURN_TIMEOUT, description="ACP ready")
        app.entry.text = "/workflow question"
        await pilot.press("enter")
        await wait_for(
            lambda: (
                isinstance(app.screen, AskUserDialog)
                and app.screen._questions[0].question == "Colour?"
                and app.screen.is_mounted
            ),
            timeout=ENGINE_TURN_TIMEOUT,
            description="second question",
        )
        area = app.screen.query_one("#askuser-input", EnhancedTextArea)
        await wait_for(lambda: area.has_focus, pilot=pilot)
        area.insert("blue")
        submit = app.screen.query_one("#askuser-submit", Button)
        await wait_for(lambda: not submit.disabled, pilot=pilot)
        submit.focus()
        await pilot.press("enter")
        await wait_for(lambda: not app._busy, timeout=ENGINE_TURN_TIMEOUT, description="workflow result")
        assert any("blue" in str(m.content) for m in app.chat.query(SystemMessage))
        assert not app._dialogs


@pytest.mark.parametrize("quit_at_approval", [False, True])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_terminal_handles_replay_refusal_and_disconnect(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, quit_at_approval: bool
) -> None:
    """After a replay and refusal, either side may close with a dialog open."""
    from chrys.app.tui.widgets.chat.messages import SystemMessage

    for var in ("HOME", "USERPROFILE", "APPDATA"):
        monkeypatch.setenv(var, str(tmp_path))
    peer = """
import json, sys
def read():
    return json.loads(sys.stdin.readline())
def send(**fields):
    print(json.dumps(dict(jsonrpc="2.0", **fields)), flush=True)
hello = read()
caps = {"loadSession": True, "_meta": {"chrys": {"apiVersion": 2, "sandbox": {"requested": True, "state": "inactive"}}}}
send(id=hello["id"], result={"protocolVersion": hello["params"]["protocolVersion"], "agentCapabilities": caps})
load = read()
sid = load["params"]["sessionId"]
for item in ["opener", "note"]:
    chunk = {"sessionUpdate": "user_message_chunk", "content": {"type": "text", "text": item},
             "_meta": {"chrys": {"turnId": "t1", "itemId": item}}}
    send(method="session/update", params={"sessionId": sid, "update": chunk})
send(id=load["id"], result={})
request = read()
send(method="_chrys/user_messages_dropped", params={"sessionId": sid, "retiredTurnId": None, "itemIds": ["note"]})
text = request["params"]["prompt"][0]["text"]
send(method="session/update", params={"sessionId": sid, "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}}})
send(id=request["id"], result={"stopReason": "refusal"})
request = read()
tool = {"toolCallId": "write1", "title": "Update config", "rawOutput": "Requires review",
        "_meta": {"chrys": {"toolName": "WriteFile"}}}
send(id=9, method="session/request_permission", params={"toolCall": tool, "sessionId": sid,
     "options": [{"optionId": "deny", "name": "Deny", "kind": "reject_once"}]})
reply = read()
if reply.get("method") == "session/close":
    send(id=reply["id"], result={})
    sys.exit(0)
send(id=10, method="_chrys/request_input", params={"sessionId": sid, "requestId": "q", "questions": [{"question": "Continue?"}]})
read()
"""
    app = RemoteApp([sys.executable, "-u", "-c", peer], "/remote", "session-1")
    async with asyncio.timeout(ENGINE_TURN_TIMEOUT) as deadline, app.run_test() as pilot:
        await wait_for(lambda: app._online, timeout=ENGINE_TURN_TIMEOUT)
        assert "Sandbox NOT active" in str(app.status.content)
        assert [m.is_injection for m in app.chat.query(UserMessage)] == [False, True]
        app.entry.text = "/help"
        await pilot.press("enter")
        await wait_for(lambda: any("/help" in str(m.content) for m in app.chat.query(SystemMessage)))
        assert all("/retry" not in str(m.content) for m in app.chat.query(SystemMessage))
        await pilot.press("a", "l", "l", "x", "backspace", ":", "shift+enter")
        app.entry.insert("\t@echo ok")
        source = "all:\n\t@echo ok"
        assert app.entry.text == source
        await pilot.press("enter")
        await wait_for(lambda: not app._busy and app.entry.text == source)
        assert app.chat.query_one(AgentMessage).format_agent_response_copy() == source
        assert [m.text for m in app.chat.query(UserMessage)] == ["opener", source]
        await pilot.press("enter")
        await wait_for(lambda: isinstance(app.screen, _Permission) and app.screen.is_mounted)
        details = str(app.screen.query_one(Static).content)
        assert "WriteFile" in details and "Requires review" in details
        if quit_at_approval:
            await pilot.press("ctrl+q")
        else:
            await pilot.press("enter")
            await wait_for(lambda: isinstance(app.screen, AskUserDialog) and app.screen.is_mounted)
            await pilot.press("ctrl+c")
            await wait_for(lambda: not app._online and not app._dialogs, description="disconnected")
            assert app.entry.disabled
            assert "session-1" in str(app.status.content)
            assert app.is_running
    # App shutdown can swallow the cancellation raised by the timeout.
    assert not deadline.expired()


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_terminal_shows_connect_error_and_exits_unsuccessfully() -> None:
    command = [sys.executable, "-c", "import sys; sys.exit('Cannot connect to host')"]
    app = RemoteApp(command, "/remote")
    async with app.run_test() as pilot:
        await wait_for(lambda: any("Cannot connect to host" in str(row.content) for row in app.chat.query(Static)))
        await pilot.press("ctrl+q")
    assert app.return_value == 1
