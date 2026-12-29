# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Drive the terminal over a real ACP connection without a local session host."""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

import pytest
from textual.pilot import Pilot
from textual.widget import Widget
from textual.widgets import Static

from chrys.app.tui.remote import RemoteApp, _Permission
from chrys.app.tui.screens.dialogs.ask_user import AskUserDialog
from chrys.app.tui.widgets.chat.messages import AgentMessage, InterruptedMessage, SystemMessage, UserMessage
from tests.app.acp.test_chrys_in_chrys import _ScriptedOpenAiServer, _workflow_workspace
from tests.support.waiting import ENGINE_TEST_WAIT_TIMEOUT, ENGINE_TURN_TIMEOUT, wait_for, with_wait_deadline


async def _cancel_during_mount(
    app: RemoteApp, pilot: Pilot, monkeypatch: pytest.MonkeyPatch, *, disconnect: bool = False
) -> None:
    mounting = asyncio.Event()
    release = asyncio.Event()
    mount = app.chat.mount_transcript_widget
    toc = app.chat.toc_items
    status = app.chat.failed_turn_status()
    draft = app.entry.text

    async def delayed_mount(widget: Widget) -> bool:
        mounted = await mount(widget)
        if isinstance(widget, UserMessage):
            mounting.set()
            await release.wait()
        return mounted

    with monkeypatch.context() as patch:
        patch.setattr(app.chat, "mount_transcript_widget", delayed_mount)
        await pilot.press("enter")
        await wait_for(mounting.is_set)
        if not disconnect:
            await pilot.press("ctrl+c")
        release.set()
        if disconnect:
            # Resume the worker ahead of the UI's disconnect handler.
            app.remote._state.reject_all_outgoing(ConnectionError("EOF"))
        await wait_for(lambda: not app._busy)
    assert app.entry.text == draft
    assert app.chat.toc_items == toc
    assert app.chat.failed_turn_status() is status
    assert all(m.text != draft for m in app.chat.query(UserMessage))


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_terminal_approves_asks_cancels_and_retries(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from chrys.foundation.platform.files import atomic_write_owner_only_text
    from tests.orchestration.test_session_host_hook_ask import _gate_on

    target = tmp_path / "workspace" / "result.txt"
    server = _ScriptedOpenAiServer(write_path=target)
    await server.start()
    try:
        home, workspace, config, _ = await asyncio.to_thread(
            _workflow_workspace, tmp_path, "remote", base_url=server.base_url
        )
        hooks = {"version": 1, "hooks": [_gate_on("needs confirmation", "ask")]}
        await asyncio.to_thread(atomic_write_owner_only_text, config / "hooks" / "hooks.json", json.dumps(hooks))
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
            assert isinstance(app.chat.failed_turn_status(), InterruptedMessage)
            app.entry.text = "never sent"
            await _cancel_during_mount(app, pilot, monkeypatch)
            # Neither a new prompt nor a retry note can replace the previous
            # interruption until the host actually accepts it.
            previous = app.chat.failed_turn_status()
            toc = app.chat.toc_items
            requests = len(server.main_requests)
            for draft, key in (
                ("needs confirmation", "ctrl+c"),
                ("needs confirmation", "enter"),
                ("/retry needs confirmation", "ctrl+c"),
                ("/retry needs confirmation", "enter"),
            ):
                app.entry.text = draft
                await pilot.press("enter")
                await wait_for(
                    lambda: isinstance(app.screen, _Permission) and app.screen.is_mounted,
                    timeout=ENGINE_TURN_TIMEOUT,
                    description="submit hook",
                )
                assert app.screen.call.tool_call_id.startswith("hook-confirm-")
                await pilot.press(key)
                await wait_for(lambda: not app._busy, timeout=ENGINE_TURN_TIMEOUT)
                assert len(server.main_requests) == requests
                assert app.entry.text == draft
                assert app.chat.toc_items == toc
                assert app.chat.failed_turn_status() is previous and previous.display
                assert [m.text for m in app.chat.query(UserMessage)] == ["write and ask"]
            (workspace / "shot.png").write_bytes(b"image")
            app.entry.text = "look @shot.png"
            await pilot.press("enter")
            await wait_for(lambda: not app._busy, timeout=ENGINE_TURN_TIMEOUT)
            assert app.entry.text == "look @shot.png"
            assert [m.text for m in app.chat.query(UserMessage)] == ["write and ask"]
            assert app.chat.failed_turn_status() is previous and previous.display
            assert sum("shot.png" in str(m.content) for m in app.chat.query(SystemMessage)) == 1
            draft = "/retry review @shot.png"
            app.entry.text = draft
            await pilot.press("enter")
            await wait_for(lambda: not app._busy, timeout=ENGINE_TURN_TIMEOUT)
            assert app.entry.text == draft
            assert app.chat.failed_turn_status() is previous and previous.display
            assert len(server.main_requests) == requests
            assert sum("shot.png" in str(m.content) for m in app.chat.query(SystemMessage)) == 2
            assert not any("shot.png" in m.text for m in app.chat.query(AgentMessage))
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
            messages = json.dumps(server.main_requests[-1]["messages"])
            assert "write and ask" in messages and "needs confirmation" not in messages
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
    from chrys.foundation.platform.files import atomic_write_owner_only_bytes
    from chrys.orchestration.workflows.catalog import WorkflowCatalog
    from tests.support.workflow_workers import python_workflow

    home, workspace, config, source = await asyncio.to_thread(_workflow_workspace, tmp_path, "question")
    await asyncio.to_thread(
        atomic_write_owner_only_bytes,
        source,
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


_PEER = """
import json, os, sys
def read():
    return json.loads(sys.stdin.readline())
def reply(request, **result):
    print(json.dumps(dict(jsonrpc="2.0", id=request["id"], result=result)), flush=True)
hello = read()
caps = {"_meta": {"chrys": {"apiVersion": 2, "methods": ["workflows/run", "session/retry"]}}}
reply(hello, protocolVersion=hello["params"]["protocolVersion"], agentCapabilities=caps)
reply(read(), sessionId=str(os.getpid()))
"""


@pytest.mark.parametrize(
    ("replay", "status", "label"),
    [
        (False, "completed", "Completed"),
        (True, "failed", "Failed"),
        (False, "cancelled", "Interrupted"),
        (True, "unknown", "Status unavailable"),
    ],
)
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_remote_report_unsent_survives_card_remount(replay: bool, status: str, label: str) -> None:
    from acp import schema, start_tool_call

    from chrys.app.acp.bridge import delegation_terminal_update
    from chrys.app.tui.widgets.chat.tool_call import ToolCall, ToolCardHeader, ToolGroup
    from tests.support.tui_helpers import open_process_for

    app = RemoteApp([sys.executable, "-u", "-c", _PEER + "reply(read())"], "/remote")
    async with app.run_test(size=(110, 36)) as pilot:
        await wait_for(lambda: app._online, timeout=ENGINE_TURN_TIMEOUT)
        for call_id in ("one", "two"):
            await app.update_session(start_tool_call(call_id, "Review", kind="other", status="in_progress"))
        await app.update_session(delegation_terminal_update("one", "r1", "Review", "completed", "First", ""))
        await app.update_session(
            delegation_terminal_update("two", "r2", "Review", status, "Second", "parent", unsent=replay)
        )
        group = app.chat.query_one(ToolGroup)
        open_process_for(group)
        group.collapsed = False
        await group.wait_for_replay_content()

        def check_cards(*, marked: bool) -> None:
            first, second = group.query(ToolCall)
            assert first.is_mounted and second.is_mounted
            assert first.status == "complete"
            assert second.canonical_status == ("interrupted" if status in {"cancelled", "unknown"} else status)
            assert str(first.query_one("#tc-body", Static).content) == "First"
            assert str(second.query_one("#tc-body", Static).content) == "Second"
            assert "Not included in reply" not in str(first.query_one(ToolCardHeader).content)
            header = str(second.query_one(ToolCardHeader).content)
            assert label in header
            assert header.count("Not included in reply") == int(marked)

        if not replay:

            def patch(call_id: str) -> schema.ToolCallProgress:
                return schema.ToolCallProgress(
                    sessionUpdate="tool_call_update",
                    toolCallId=call_id,
                    field_meta={"chrys": {"runId": "r2", "reportUnsent": True}},
                )

            await app.update_session(patch("one"))
            check_cards(marked=False)
            await app.update_session(patch("two"))
            await app.update_session(patch("two"))
        check_cards(marked=True)
        group.collapsed = True
        await wait_for(lambda: not group.query(ToolCall), pilot=pilot)
        group.collapsed = False
        await group.wait_for_replay_content()
        check_cards(marked=True)


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_peer_without_turn_metadata_keeps_cancelled_prompt_and_separates_retries() -> None:
    peer = (
        _PEER
        + """
reply(read(), stopReason="cancelled")
retry = read()
params = {"sessionId": str(os.getpid()), "code":"hook_blocked", "message":"Not permitted"}
print(json.dumps(dict(jsonrpc="2.0", method="_chrys/warning", params=params)), flush=True)
reply(retry, stopReason="refusal")
for text, reason in (("Refused.", "refusal"), ("Second answer.", "end_turn")):
    retry = read()
    chunk = {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}}
    params = {"sessionId": str(os.getpid()), "update": chunk}
    print(json.dumps(dict(jsonrpc="2.0", method="session/update", params=params)), flush=True)
    reply(retry, stopReason=reason)
reply(read())
"""
    )
    app = RemoteApp([sys.executable, "-u", "-c", peer], "/remote")
    async with app.run_test() as pilot:
        await wait_for(lambda: app._online, timeout=ENGINE_TURN_TIMEOUT)
        app.entry.text = "in progress"
        await pilot.press("enter")
        await wait_for(lambda: not app._busy)
        assert app.entry.text == ""
        assert app.chat.query_one(UserMessage).text == "in progress"
        interrupted = app.chat.failed_turn_status()
        assert isinstance(interrupted, InterruptedMessage)

        app.entry.text = "/retry blocked"
        await pilot.press("enter")
        await wait_for(lambda: not app._busy)
        assert app.chat.failed_turn_status() is interrupted
        assert app.entry.text == "/retry blocked"

        for text in ("/retry with a note", "/retry"):
            app.entry.text = text
            await pilot.press("enter")
            await wait_for(lambda: not app._busy)
        assert [m.format_agent_response_copy() for m in app.chat.query(AgentMessage)] == ["Refused.", "Second answer."]


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_terminal_snapshots_drafts_and_cancels_before_sending(monkeypatch: pytest.MonkeyPatch) -> None:
    from unittest.mock import AsyncMock, Mock

    from textual.events import Key

    peer = (
        _PEER
        + """
while True:
    req = read()
    if req["method"] == "session/close":
        reply(req)
        break
    reply(req, stopReason="end_turn")
"""
    )
    app = RemoteApp([sys.executable, "-u", "-c", peer], "/remote")
    async with app.run_test() as pilot:
        await wait_for(lambda: app._online and app.entry.has_focus, timeout=ENGINE_TURN_TIMEOUT)
        prompt = AsyncMock(wraps=app.remote.prompt)
        monkeypatch.setattr(app.remote, "prompt", prompt)
        for char in "hello\rnext":
            app.post_message(Key("enter" if char == "\r" else char, char))
        await wait_for(lambda: prompt.await_count and not app._busy and app.entry.text == "next")
        prompt.assert_awaited_once_with("hello")
        copy = Mock(return_value="ok")
        monkeypatch.setattr("chrys.app.tui.widgets.text_area.copy_text_area_or_screen_selection", copy)
        app.entry.select_all()
        await pilot.press("ctrl+c")
        copy.assert_called_once_with(app.entry)

        await _cancel_during_mount(app, pilot, monkeypatch)
        prompt.assert_awaited_once_with("hello")

        app.entry.text = " /retr note"
        await pilot.press("enter")
        await wait_for(lambda: not app._busy)
        prompt.assert_awaited_once_with("hello")

        code = "    // keep this comment\n    run();"
        app.entry.text = code
        await pilot.press("enter")
        await wait_for(lambda: not app._busy)
        prompt.assert_awaited_with(code)


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_ctrl_c_does_not_restore_a_dispatched_command(monkeypatch: pytest.MonkeyPatch) -> None:
    sent = asyncio.Event()
    release = asyncio.Event()

    async def list_workflows():
        sent.set()
        await release.wait()
        return [], ()

    app = RemoteApp([sys.executable, "-u", "-c", _PEER + "reply(read())"], "/remote")
    async with app.run_test() as pilot:
        await wait_for(lambda: app._online, timeout=ENGINE_TURN_TIMEOUT)
        monkeypatch.setattr(app.remote.extensions, "list_workflows", list_workflows)
        app.entry.text = "/workflows"
        await pilot.press("enter")
        await wait_for(sent.is_set)
        await pilot.press("ctrl+c")
        release.set()
        await wait_for(lambda: not app._busy)
        assert app.entry.text == ""


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_terminal_preserves_multiline_command_input() -> None:
    from chrys.app.tui.widgets.chat.messages import SystemMessage

    peer = (
        _PEER
        + """
run = read()
params = run["params"]
reply(run, outcome=params["workflowId"], outputs=[{"text": params["input"]}])
retry = read()
chunk = {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "retry:" + retry["params"]["text"]}}
print(json.dumps(dict(jsonrpc="2.0", method="session/update", params={"sessionId": str(os.getpid()), "update": chunk})), flush=True)
reply(retry, stopReason="end_turn")
blank = read()
reply(blank, stopReason="refusal" if "text" in blank["params"] else "end_turn")
reply(read())
"""
    )
    app = RemoteApp([sys.executable, "-u", "-c", peer], "/remote")
    async with app.run_test() as pilot:
        await wait_for(lambda: app._online, timeout=ENGINE_TURN_TIMEOUT)
        body = "  line one\n    line two"
        for command in ("  /workflow demo", "/retry"):
            app.entry.text = command
            app.entry.move_cursor(app.entry.document.end)
            await pilot.press("shift+enter")
            assert app.entry.text == f"{command}\n"
            app.entry.insert(body)
            await pilot.press("enter")
            await wait_for(lambda: not app._busy)
            assert app.entry.text == ""
        assert app.chat.query_one(AgentMessage).format_agent_response_copy() == f"retry:{body}"
        assert any(f"demo\n{body}" in str(row.content) for row in app.chat.query(SystemMessage))
        app.entry.text = "/retry  \n"
        await pilot.press("enter")
        await wait_for(lambda: not app._busy)
        assert app.entry.text == ""


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_terminal_quits_when_peer_stops_reading() -> None:
    import psutil

    peer = _PEER + "import threading; threading.Event().wait()"
    app = RemoteApp([sys.executable, "-u", "-c", peer], "/remote")
    async with asyncio.timeout(ENGINE_TEST_WAIT_TIMEOUT) as deadline, app.run_test() as pilot:
        await wait_for(lambda: app._online, timeout=ENGINE_TURN_TIMEOUT)
        pid = int(app.remote.session_id)
        app.entry.text = ("large input " * 10 + "\n") * 2400
        await pilot.press("enter")
        transport = app.remote._agent._conn._writer.transport
        await wait_for(lambda: transport.get_write_buffer_size() > transport.get_write_buffer_limits()[1])
        await pilot.press("ctrl+q")
    assert not deadline.expired()
    assert not psutil.pid_exists(pid)


@pytest.mark.parametrize("permission", [False, True])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_withdrawal_under_command_palette_leaves_only_the_chat(permission: bool) -> None:
    from acp import schema
    from textual.command import CommandPalette

    from chrys.foundation.models.ask_user import AskUserQuestion

    app = RemoteApp([sys.executable, "-u", "-c", _PEER + "reply(read())"], "/remote")
    async with app.run_test() as pilot:
        await wait_for(lambda: app._online, timeout=ENGINE_TURN_TIMEOUT)
        chat = app.screen
        if permission:
            call = schema.ToolCallUpdate(tool_call_id="pending", title="Write file")
            request = app.approve(call, [schema.PermissionOption(option_id="deny", name="Deny", kind="reject_once")])
        else:
            request = app.ask("pending", (AskUserQuestion(question="Continue?"),), "")
        async with asyncio.TaskGroup() as tasks:
            reply = tasks.create_task(request)
            await wait_for(lambda: isinstance(app.screen, (_Permission, AskUserDialog)) and app.screen.is_mounted)
            await pilot.press("ctrl+p")
            await wait_for(lambda: isinstance(app.screen, CommandPalette) and app.screen.is_mounted)
            app._withdraw("pending")
            await wait_for(reply.done)
            assert reply.result() is None
            assert isinstance(app.screen, CommandPalette)
            await pilot.press("escape")
            await wait_for(lambda: app.screen is chat, pilot=pilot)


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_permission_and_expiry_in_one_read_do_not_leave_a_dialog() -> None:
    peer = (
        _PEER
        + r"""
prompt = read()
sid = prompt["params"]["sessionId"]
tool = {"toolCallId":"write1", "title":"Write"}
request = dict(id=8, method="session/request_permission", params={"sessionId":sid,"toolCall":tool,
    "options":[{"optionId":"deny","kind":"reject_once","name":"Deny"}]})
expired = dict(method="session/update", params={"sessionId":sid,"update":{
    "sessionUpdate":"tool_call_update","toolCallId":"write1","status":"failed"}})
print("\n".join(json.dumps(dict(jsonrpc="2.0", **row)) for row in [request, expired]), flush=True)
assert read()["result"]["outcome"]["outcome"] == "cancelled"
reply(prompt, stopReason="end_turn")
reply(read())
"""
    )
    app = RemoteApp([sys.executable, "-u", "-c", peer], "/remote")
    async with app.run_test() as pilot:
        await wait_for(lambda: app._online)
        app.entry.text = "write"
        await pilot.press("enter")
        await wait_for(lambda: not app._busy)
        assert app._online and not app._dialogs and not isinstance(app.screen, _Permission)


@pytest.mark.parametrize("draft", ["not sent yet", "/retry with a note"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_disconnect_before_dispatch_restores_draft(monkeypatch: pytest.MonkeyPatch, draft: str) -> None:
    app = RemoteApp([sys.executable, "-u", "-c", _PEER + "sys.stdin.readline()"], "/remote")
    async with app.run_test() as pilot:
        await wait_for(lambda: app._online, timeout=ENGINE_TURN_TIMEOUT)
        app.entry.text = draft
        if draft.startswith("/retry"):
            app.action_submit()
            app.remote._state.reject_all_outgoing(ConnectionError("EOF"))
            await wait_for(lambda: not app._busy)
            assert app.entry.text == draft
        else:
            await _cancel_during_mount(app, pilot, monkeypatch, disconnect=True)


@pytest.mark.parametrize("draft", ["next question", "/retry with a note"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_disconnect_stops_submission_while_last_notice_renders(monkeypatch, draft: str) -> None:
    peer = (
        _PEER
        + """
reply(read(), stopReason="end_turn")
params = {"sessionId": str(os.getpid()), "code":"other", "message":"Last update"}
print(json.dumps(dict(jsonrpc="2.0", method="_chrys/warning", params=params)), flush=True)
"""
    )
    app = RemoteApp([sys.executable, "-u", "-c", peer], "/remote")
    rendering, release = asyncio.Event(), asyncio.Event()

    async def slow_notice(text):
        rendering.set()
        await release.wait()

    async with app.run_test():
        await wait_for(lambda: app._online, timeout=ENGINE_TURN_TIMEOUT)
        monkeypatch.setattr(app.chat, "add_system", slow_notice)
        app.entry.text = "first"
        app.action_submit()
        app.entry.text = draft
        await rendering.wait()
        await app.remote._agent._conn._recv_task
        await wait_for(lambda: not app._busy)
        app.action_submit()
        assert app.entry.text == draft
        assert app.entry.disabled
        release.set()
        await app._connection
        assert [m.text for m in app.chat.query(UserMessage)] == ["first"]


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_remote_refused_retry_keeps_draft_if_peer_exits_during_render(monkeypatch) -> None:
    peer = (
        _PEER
        + """
retry = read()
params = {"sessionId": str(os.getpid()), "code":"hook_blocked", "message":"Not permitted"}
print(json.dumps(dict(jsonrpc="2.0", method="_chrys/warning", params=params)), flush=True)
reply(retry, stopReason="refusal")
"""
    )
    app = RemoteApp([sys.executable, "-u", "-c", peer], "/remote")

    async def slow_warning(text):
        await asyncio.Event().wait()

    async with app.run_test() as pilot:
        await wait_for(lambda: app._online, timeout=ENGINE_TURN_TIMEOUT)
        monkeypatch.setattr(app.chat, "add_system", slow_warning)
        app.entry.text = "/retry change it"
        await pilot.press("enter")
        await wait_for(lambda: not app._online and not app._busy)
        assert app.entry.text == "/retry change it"


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_display_failure_ends_running_tools(monkeypatch) -> None:
    from chrys.app.tui.widgets.chat.tool_call import ToolGroup

    peer = (
        _PEER
        + """
prompt = read()
def update(kind, **fields):
    params = {"sessionId":prompt["params"]["sessionId"], "update":{"sessionUpdate":kind,"toolCallId":"t", **fields}}
    print(json.dumps(dict(jsonrpc="2.0", method="session/update", params=params)), flush=True)
update("tool_call", title="Read", status="in_progress")
update("tool_call_update", status="completed")
reply(prompt, stopReason="end_turn")
sys.stdin.read()
"""
    )
    app = RemoteApp([sys.executable, "-u", "-c", peer], "/remote")

    async def broken_result(*args, **kwargs):
        raise ValueError("cannot render tool result")

    async with app.run_test() as pilot:
        await wait_for(lambda: app._online, timeout=ENGINE_TURN_TIMEOUT)
        monkeypatch.setattr(app.chat, "add_tool_result", broken_result)
        app.entry.text = "read"
        await pilot.press("enter")
        await wait_for(lambda: not app._online and not app._busy and app.chat.failed_turn_status() is not None)
        assert app.chat.query_one(ToolGroup).all_complete
