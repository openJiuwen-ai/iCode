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

from chrys.app.tui.remote import RemoteApp, _Permission, _SessionPicker
from chrys.app.tui.screens.dialogs.ask_user import AskUserDialog
from chrys.app.tui.widgets.chat.messages import (
    AgentMessage,
    ErrorMessage,
    InterruptedMessage,
    SystemMessage,
    UserMessage,
)
from tests.app.acp.test_chrys_in_chrys import _ScriptedOpenAiServer, _workflow_workspace
from tests.support.tui_helpers import visible_widget_rows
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
            # Query the host's recorded file even after it has changed on disk.
            from chrys.app.tui.screens.diff import DiffScreen
            from chrys.app.tui.widgets.diff_view import DiffView

            target.write_text("later workspace edit", encoding="utf-8")
            requests = len(server.main_requests)
            app.entry.text = "/diff --turn 2"
            await pilot.press("enter")
            await wait_for(
                lambda: not app._busy and any("/diff" in str(m.content) for m in app.chat.query(SystemMessage))
            )
            assert app.entry.has_focus
            for command in ("/diff result.txt", "/diff"):
                app.entry.text = command
                await pilot.press("enter")
                await wait_for(
                    lambda: (
                        isinstance(app.screen, DiffScreen)
                        and app.screen.is_mounted
                        and bool(app.screen.query(DiffView))
                    ),
                    pilot=pilot,
                )
                diff = app.screen.query_one(DiffView)
                assert diff.code_after == "nested permission bridge"
                assert not diff.comments_enabled
                tree = app.screen.query_one(".workspace-tree")
                await wait_for(
                    lambda diff=diff, tree=tree: (
                        diff.is_mounted
                        and any("result.txt" in row.text for row in visible_widget_rows(tree))
                        and any(diff.code_after in row.text for row in visible_widget_rows(diff))
                    ),
                    pilot=pilot,
                    description=f"{command} file tree and recorded content on screen",
                )
                await pilot.press("escape")
                assert app.entry.has_focus
                assert len(server.main_requests) == requests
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
        assert all("/diff" not in str(m.content) for m in app.chat.query(SystemMessage))
        assert all("/model" not in str(m.content) for m in app.chat.query(SystemMessage))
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


_PEER_IO = """
import json, os, sys
def read():
    return json.loads(sys.stdin.readline())
def reply(request, **result):
    print(json.dumps(dict(jsonrpc="2.0", id=request["id"], result=result)), flush=True)
def send(**fields):
    print(json.dumps(dict(jsonrpc="2.0", **fields)), flush=True)
hello = read()
"""

_MODEL_PEER = (
    _PEER_IO
    + """
reply(hello, protocolVersion=hello["params"]["protocolVersion"], agentCapabilities={"loadSession": True})
start = read()
models = {"currentModelId": "one", "availableModels": [
    {"modelId":"one", "name":"Shared"}, {"modelId":"org/x:model/two", "name":"Shared"}]}
reply(start, models=models, **({"sessionId":"s"} if start["method"]=="session/new" else {}))
"""
)


@pytest.mark.parametrize("resume_id", [None, "s"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_remote_model_picker_uses_full_ids_and_keeps_last_confirmed_choice(resume_id: str | None) -> None:
    from textual.widgets import OptionList

    from chrys.app.tui.screens.models.picker import ModelsScreen

    peer = (
        _MODEL_PEER
        + """
reply(read(), stopReason="cancelled")
for target in ("org/x:model/two", "one"):
    change = read()
    assert change["method"] == "session/set_model"
    assert change["params"]["sessionId"] == "s" and change["params"]["modelId"] == target
    if target == "one":
        send(id=change["id"], error={"code":-32602, "message":"Model no longer available"})
    else:
        reply(change)
reply(read())
"""
    )
    app = RemoteApp([sys.executable, "-u", "-c", peer], "/remote", resume_id)
    async with app.run_test() as pilot:
        await wait_for(lambda: app._online)
        app.entry.text = "/help"
        await pilot.press("enter")
        await wait_for(lambda: not app._busy and any("/model" in str(m.content) for m in app.chat.query(SystemMessage)))
        app.entry.text = "unfinished task"
        await pilot.press("enter")
        await wait_for(lambda: not app._busy, pilot=pilot)
        interrupted = app.chat.failed_turn_status()
        assert isinstance(interrupted, InterruptedMessage)
        for key, current in (("escape", "one"), ("end", "one"), ("home", "org/x:model/two")):
            app.entry.text = "/model"
            await pilot.press("enter")
            await wait_for(lambda: isinstance(app.screen, ModelsScreen) and app.screen.is_mounted, pilot=pilot)
            choices = app.screen.query_one(OptionList)
            assert choices.option_count == 2
            assert choices.get_option(f"profile:{current}").disabled
            assert "Shared (org/x:model/two)" in choices.get_option("profile:org/x:model/two").prompt.plain
            await pilot.press(key)
            if key != "escape":
                await pilot.press("enter")
            await wait_for(lambda: not app._busy, pilot=pilot)
        assert app._online and "org/x:model/two" in str(app.status.content)
        assert app.chat.failed_turn_status() is interrupted
        assert any("Model no longer available" in str(m.content) for m in app.chat.query(SystemMessage))


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_remote_duplicate_model_ids_leave_chat_usable() -> None:
    peer = _MODEL_PEER.replace("org/x:model/two", "one") + "reply(read())\n"
    app = RemoteApp([sys.executable, "-u", "-c", peer], "/remote")
    async with app.run_test() as pilot:
        await wait_for(lambda: app._online)
        app.entry.text = "/model"
        await pilot.press("enter")
        await wait_for(
            lambda: (
                not app._busy and any("duplicate model IDs" in str(m.content) for m in app.chat.query(SystemMessage))
            ),
            pilot=pilot,
        )
        assert app._online


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_failed_runtime_update_does_not_confirm_model_change() -> None:
    from chrys.app.tui.screens.models.picker import ModelsScreen

    peer = (
        _MODEL_PEER
        + """
change = read()
send(method="_chrys/runtime_update", params={"sessionId":"s","runtime":None})
reply(change)
reply(read())
"""
    )
    app = RemoteApp([sys.executable, "-u", "-c", peer], "/remote")
    async with app.run_test() as pilot:
        await wait_for(lambda: app._online)
        app.entry.text = "/model"
        await pilot.press("enter")
        await wait_for(lambda: isinstance(app.screen, ModelsScreen) and app.screen.is_mounted, pilot=pilot)
        await pilot.press("end", "enter")
        await wait_for(lambda: not app._busy and not app._online, pilot=pilot)
        assert "Remote display failed" in app.remote._state.failure
        assert app.remote.models.current_model_id == "one"


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_model_picker_closes_on_disconnect() -> None:
    from chrys.app.tui.screens.models.picker import ModelsScreen

    peer = _MODEL_PEER + "read()\n"
    app = RemoteApp([sys.executable, "-u", "-c", peer], "/remote")
    async with app.run_test() as pilot:
        await wait_for(lambda: app._online)
        app.entry.text = "/model"
        await pilot.press("enter")
        await wait_for(lambda: isinstance(app.screen, ModelsScreen) and app.screen.is_mounted, pilot=pilot)
        await app.remote._agent.ext_notification("test/disconnect", {})
        await wait_for(lambda: not app._online and not app._busy and len(app.screen_stack) == 1, pilot=pilot)
        assert app.entry.disabled


_RESUME_PEER = (
    _PEER_IO
    + """
caps = {"loadSession": True, "sessionCapabilities": {"list": {}}}
reply(hello, protocolVersion=hello["params"]["protocolVersion"], agentCapabilities=caps)
listing = read()
assert listing["method"] == "session/list" and listing["params"]["cwd"] == "/remote"
row = {"sessionId":"shared-prefix-1", "cwd":"/remote", "title":"[red]Same title"}
"""
)


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_resume_pages_use_host_cursors_and_full_ids() -> None:
    peer = (
        _RESUME_PEER
        + """
for cursor in (None, "host-token", None, "host-token"):
    assert listing["method"] == "session/list" and listing["params"].get("cursor") == cursor
    if cursor:
        reply(listing, sessions=[row, dict(row, sessionId="shared-prefix-2")])
    else:
        reply(listing, sessions=[row], nextCursor="host-token")
    listing = read()
assert listing["method"] == "session/load" and listing["params"]["sessionId"] == "shared-prefix-2"
reply(listing)
reply(read())
"""
    )
    app = RemoteApp([sys.executable, "-u", "-c", peer], "/remote", resume=True)
    async with app.run_test() as pilot:
        for previous, key in ((False, "end"), (True, "end"), (False, "end"), (True, "down")):
            await wait_for(
                lambda previous=previous: (
                    isinstance(app.screen, _SessionPicker) and app.screen.is_mounted and app.screen.previous == previous
                ),
                pilot=pilot,
            )
            assert app.entry.disabled and not app._online
            await pilot.press(key, "enter")
        await wait_for(lambda: app._online)
        assert app.remote.session_id == "shared-prefix-2"


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_resume_unrepresentable_time_does_not_block_other_chats() -> None:
    peer = (
        _RESUME_PEER
        + """
reply(listing, sessions=[
    dict(row, sessionId="old", updatedAt="0001-01-01T00:00:00+14:00"),
    dict(row, sessionId="recent", updatedAt="2026-12-30T01:02:03Z"),
])
load = read()
assert load["method"] == "session/load" and load["params"]["sessionId"] == "recent"
reply(load)
reply(read())
"""
    )
    app = RemoteApp([sys.executable, "-u", "-c", peer], "/remote", resume=True)
    async with app.run_test() as pilot:
        await wait_for(lambda: isinstance(app.screen, _SessionPicker) and app.screen.is_mounted, pilot=pilot)
        await pilot.press("down", "enter")
        await wait_for(lambda: app._online)
        assert app.remote.session_id == "recent"


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_resume_preserves_list_error_when_peer_closes_stdout() -> None:
    peer = (
        _RESUME_PEER
        + """
send(id=listing["id"], error={"code":-32602, "message":"Workspace not found"})
os.close(1)
sys.stdin.read()
"""
    )
    app = RemoteApp([sys.executable, "-u", "-c", peer], "/remote", resume=True)
    async with app.run_test() as pilot:
        await wait_for(lambda: bool(app.chat.query(ErrorMessage)), pilot=pilot)
        assert any("Workspace not found" in str(row.content) for row in app.chat.query(Static))
        assert not app.remote.session_id and app.entry.disabled


@pytest.mark.parametrize("case", ["empty", "cancel", "disconnect"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_resume_leaves_unselected_sessions_alone(case: str, tmp_path: Path) -> None:
    peer = (
        _RESUME_PEER
        + """
from pathlib import Path
reply(listing, sessions=[] if sys.argv[1] == "empty" else [row])
if line := sys.stdin.readline():
    Path(sys.argv[2]).write_text(line)
"""
    )
    opened = tmp_path / "unwanted"
    app = RemoteApp([sys.executable, "-u", "-c", peer, case, str(opened)], "/remote", resume=True)
    async with app.run_test() as pilot:
        await wait_for(lambda: isinstance(app.screen, _SessionPicker) and app.screen.is_mounted, pilot=pilot)
        if case == "disconnect":
            app.remote._state.reject_all_outgoing(ConnectionError("EOF"))
            await wait_for(lambda: bool(app.chat.query(ErrorMessage)), pilot=pilot)
            assert not isinstance(app.screen, _SessionPicker)
            await pilot.press("ctrl+q")
        else:
            await pilot.press("escape")
            await wait_for(lambda: not app.is_running)
    assert app.return_value == (1 if case == "disconnect" else 0)
    assert not opened.exists()


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_resume_rejected_load_does_not_start_a_new_chat() -> None:
    peer = (
        _RESUME_PEER
        + """
reply(listing, sessions=[row])
load = read()
assert load["method"] == "session/load"
send(id=load["id"], error={"code":-32602,"message":"Session no longer available"})
if line := sys.stdin.readline():
    print("Unexpected fallback", file=sys.stderr, flush=True)
"""
    )
    app = RemoteApp([sys.executable, "-u", "-c", peer], "/remote", resume=True)
    async with app.run_test() as pilot:
        await wait_for(lambda: isinstance(app.screen, _SessionPicker) and app.screen.is_mounted, pilot=pilot)
        await pilot.press("enter")
        await wait_for(lambda: bool(app.chat.query(ErrorMessage)), pilot=pilot)
        assert app.entry.disabled and not app._online
        assert not app.remote.stderr_tail


_PEER = (
    _PEER_IO
    + """
caps = {"_meta": {"chrys": {"apiVersion": 2, "methods": ["workflows/run", "session/retry"]}}}
reply(hello, protocolVersion=hello["params"]["protocolVersion"], agentCapabilities=caps)
reply(read(), sessionId=str(os.getpid()))
"""
)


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


@pytest.fixture
async def remote_turns(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, outcome: str):
    """Run the real ACP host against a stream whose first turn stops at a controlled boundary."""
    import yaml
    from aiohttp import web
    from aiohttp.test_utils import TestServer

    requests = []
    release = asyncio.Event()

    async def reply(request: web.Request) -> web.StreamResponse:
        body = await request.json()
        if body.get("tools"):
            requests.append(body)
            result = outcome if len(requests) == 1 else "complete"
        else:
            result = "title"
        if result == "rejected":
            return web.json_response(
                {"error": {"message": "Invalid request", "type": "invalid_request_error"}}, status=400
            )
        text = "Checked." if result in ("cancel", "error") else "All checks passed."
        base = {"id": "chatcmpl-check", "model": "nested-mock", "created": 1}
        message = {"role": "assistant", "content": text}
        if not body.get("stream"):
            return web.json_response(
                {
                    **base,
                    "object": "chat.completion",
                    "choices": [{"index": 0, "message": message, "finish_reason": "stop"}],
                }
            )
        response = web.StreamResponse(headers={"Content-Type": "text/event-stream"})
        await response.prepare(request)
        chunk = {
            **base,
            "object": "chat.completion.chunk",
            "choices": [{"index": 0, "delta": message, "finish_reason": None}],
        }
        await response.write(f"data: {json.dumps(chunk)}\n\n".encode())
        if result == "cancel":
            await release.wait()
        elif result == "error":
            await response.write(b'data: {"error":{"message":"Stream failed","type":"invalid_request_error"}}\n\n')
        else:
            chunk["choices"] = [{"index": 0, "delta": {}, "finish_reason": "stop"}]
            await response.write(f"data: {json.dumps(chunk)}\n\ndata: [DONE]\n\n".encode())
        return response

    def setup(base_url: str):
        home, workspace, config, _ = _workflow_workspace(tmp_path, "remote", base_url=base_url)
        model = config / "models" / "nested-mock.yaml"
        profile = yaml.safe_load(model.read_text(encoding="utf-8"))
        profile["stream"] = True
        model.write_text(yaml.safe_dump(profile), encoding="utf-8")
        return home, workspace

    service = web.Application()
    service.router.add_post("/v1/chat/completions", reply)
    async with TestServer(service) as server:
        home, workspace = await asyncio.to_thread(setup, str(server.make_url("/v1")))
        monkeypatch.setenv("HOME", str(home))
        monkeypatch.setenv("USERPROFILE", str(home))
        monkeypatch.setenv("APPDATA", str(home / "appdata"))
        command = [sys.executable, "-m", "chrys.app.cli.app", "acp", "-a", "RemoteSmoke"]
        try:
            yield command, workspace, requests
        finally:
            release.set()


async def _send(app: RemoteApp, draft: str, *, interrupt: bool = False) -> None:
    app.entry.text = draft
    app.action_submit()
    assert app._busy
    if interrupt:
        await wait_for(
            lambda: any(m.text == "Checked." for m in app.chat.query(AgentMessage)), timeout=ENGINE_TURN_TIMEOUT
        )
        assert app._busy
        app.action_stop()
    await wait_for(lambda: not app._busy, timeout=ENGINE_TURN_TIMEOUT)


@pytest.mark.parametrize("outcome", ["complete"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_resume_chooses_once_then_continues_the_same_chat(remote_turns) -> None:
    command, workspace, requests = remote_turns
    first = RemoteApp(command, str(workspace))
    async with first.run_test():
        await wait_for(lambda: first._online, timeout=ENGINE_TURN_TIMEOUT)
        await _send(first, "Before resume")
        sid = first.remote.session_id

    app = RemoteApp(command, str(workspace), resume=True)
    async with app.run_test() as pilot:
        await wait_for(
            lambda: isinstance(app.screen, _SessionPicker) and app.screen.is_mounted,
            timeout=ENGINE_TURN_TIMEOUT,
            pilot=pilot,
        )
        await pilot.press("enter")
        await wait_for(lambda: app._online, timeout=ENGINE_TURN_TIMEOUT)
        assert app.remote.session_id == sid and len(requests) == 1
        assert [m.text for m in app.chat.query(UserMessage)] == ["Before resume"]
        await _send(app, "Continue here")
        assert len(requests) == 2 and "Before resume" in json.dumps(requests[-1]["messages"])


@pytest.mark.parametrize("outcome", ["complete"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_remote_retry_without_a_target_keeps_the_draft(remote_turns) -> None:
    command, workspace, requests = remote_turns
    app = RemoteApp(command, str(workspace))
    async with app.run_test():
        await wait_for(lambda: app._online, timeout=ENGINE_TURN_TIMEOUT)
        draft = "/retry keep this\n  note"
        await _send(app, draft)
        assert app.entry.text == draft
        assert not requests
        assert app.chat.failed_turn_status() is None
        assert any("no turn that can be retried" in str(m.content) for m in app.chat.query(SystemMessage))

        await _send(app, "check")
        await _send(app, draft)
        assert app.entry.text == draft
        app.action_submit()
        assert app._busy
        app.entry.text = "my next draft"
        await wait_for(lambda: not app._busy, timeout=ENGINE_TURN_TIMEOUT)
        assert app.entry.text == "my next draft"
        assert len(requests) == 1
        assert [m.text for m in app.chat.query(UserMessage)] == ["check"]
        assert app.chat.failed_turn_status() is None


@pytest.mark.parametrize("outcome", ["cancel", "rejected"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_remote_missing_workspace_refuses_input_before_admission(remote_turns, outcome: str) -> None:
    command, workspace, requests = remote_turns
    app = RemoteApp(command, str(workspace))
    async with app.run_test():
        await wait_for(lambda: app._online, timeout=ENGINE_TURN_TIMEOUT)
        await _send(app, "A check", interrupt=outcome == "cancel")
        previous = app.chat.failed_turn_status()
        assert isinstance(previous, InterruptedMessage if outcome == "cancel" else ErrorMessage)
        assert app.chat.query_one(UserMessage).history_item_id
        assert not app.entry.text
        toc = app.chat.toc_items
        moved = await asyncio.to_thread(workspace.rename, workspace.with_name("moved"))
        try:
            await _send(app, "B release")
            assert len(requests) == 1
            assert [m.text for m in app.chat.query(UserMessage)] == ["A check"]
            assert app.entry.text == "B release"
            assert app.chat.failed_turn_status() is previous and previous.display
            assert app.chat.toc_items == toc
            assert any("Working directory" in str(m.content) for m in app.chat.query(SystemMessage))
            await _send(app, "/retry B release")
            assert app.entry.text == "/retry B release"
            assert app.chat.failed_turn_status() is previous and previous.display
            assert len(requests) == 1
        finally:
            await asyncio.to_thread(moved.rename, workspace)
        if outcome == "cancel":
            await _send(app, "/retry")
            assert "A check" in json.dumps(requests[1]) and "B release" not in json.dumps(requests[1])
            await _send(app, "B release")
            expected = ["A check", "B release"]
        else:
            await _send(app, "C final")
            expected = ["C final"]
        assert [m.text for m in app.chat.query(UserMessage)] == expected
        history = await app.remote.extensions.history(str(workspace))
        assert [
            row["message"]["contents"][0]["text"] for row in history["messages"] if row["message"]["role"] == "user"
        ] == expected


@pytest.mark.parametrize("outcome", ["cancel", "error"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_remote_restore_partial_answer_and_retry(remote_turns, outcome: str) -> None:
    command, workspace, requests = remote_turns
    app = RemoteApp(command, str(workspace))
    status = InterruptedMessage if outcome == "cancel" else ErrorMessage
    async with app.run_test():
        await wait_for(lambda: app._online, timeout=ENGINE_TURN_TIMEOUT)
        await _send(app, "A check", interrupt=outcome == "cancel")
        assert isinstance(app.chat.failed_turn_status(), status)
        assert app.chat.query_one(AgentMessage).text == "Checked."
        sid = app.remote.session_id
        history = await app.remote.extensions.history(str(workspace))
        assert "_interrupted_by" in json.dumps(history["messages"])
    app = RemoteApp(command, str(workspace), sid)
    async with app.run_test():
        await wait_for(lambda: app._online, timeout=ENGINE_TURN_TIMEOUT)
        assert app.chat.query_one(AgentMessage).text == "Checked."
        assert isinstance(app.chat.failed_turn_status(), status)
        assert len(requests) == 1
        assert not any("unknown" in str(m.content) for m in app.chat.query(SystemMessage))
        await _send(app, "/retry")
        assert app.chat.failed_turn_status() is None
        assert app.chat.query_one(AgentMessage).text == "All checks passed."
        retried = await app.remote.extensions.history(str(workspace))
        assert retried["turns"] == history["turns"]
        assert "_interrupted_by" not in json.dumps(retried["messages"])
    app = RemoteApp(command, str(workspace), sid)
    async with app.run_test():
        await wait_for(lambda: app._online, timeout=ENGINE_TURN_TIMEOUT)
        assert app.chat.failed_turn_status() is None
        assert app.chat.query_one(AgentMessage).text == "All checks passed."
        assert len(requests) == 2
        assert not any("unknown" in str(m.content) for m in app.chat.query(SystemMessage))


@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_remote_distinguishes_rejected_started_and_unconfirmed_prompts() -> None:
    peer = (
        _PEER_IO
        + """
caps = {"_meta":{"chrys":{"apiVersion":2,"notifications":["chrys/turn_started"]}}}
reply(hello, protocolVersion=hello["params"]["protocolVersion"], agentCapabilities=caps)
reply(read(), sessionId="session")
def reject(req, data):
    send(id=req["id"], error={"code":-32603,"message":"Rejected","data":data})
def start(item):
    send(method="_chrys/turn_started", params={"sessionId":"session","turnNumber":1,"turnId":item,
        "isRetry":False,"openingItemId":item})
reject(read(), {"turnId":None, "code":"other"})
reject(read(), {"code":"working_dir_missing"})
req = read()
start("item-a")
reject(req, {"code":"working_dir_missing"})
reject(read(), {"code":"unknown"})
req = read()
send(method="_chrys/user_messages_dropped", params={"sessionId":"session","retiredTurnId":"item-a","itemIds":["item-a"]})
start("item-c")
reply(req, stopReason="end_turn")
reply(read(), stopReason="cancelled", _meta={"chrys":{}})
read()
"""
    )
    app = RemoteApp([sys.executable, "-u", "-c", peer], "/remote")
    async with app.run_test():
        await wait_for(lambda: app._online, timeout=ENGINE_TURN_TIMEOUT)
        app.entry.text = "rejected"
        app.action_submit()
        app.entry.text = "  newer draft\n "
        await wait_for(lambda: not app._busy)
        assert app.entry.text == "  newer draft\n "
        assert not app.chat.query(UserMessage)
        await _send(app, "old host")
        assert app.entry.text == "old host"
        assert not app.chat.query(UserMessage)
        for draft in ("A", "B"):
            await _send(app, draft)
            assert app.entry.text == ""
            assert isinstance(app.chat.failed_turn_status(), ErrorMessage)
        assert [(m.text, m.history_item_id) for m in app.chat.query(UserMessage)] == [("A", "item-a"), ("B", None)]
        await _send(app, "C")
        assert [(m.text, m.history_item_id) for m in app.chat.query(UserMessage)] == [("B", None), ("C", "item-c")]
        await _send(app, "D")
        assert isinstance(app.chat.failed_turn_status(), InterruptedMessage)
        assert app.entry.text == ""
        await _send(app, "E")
        assert not app._online
        assert app.entry.text == ""
        assert [m.text for m in app.chat.query(UserMessage)] == ["B", "C", "D", "E"]


@pytest.mark.parametrize("receipt", ["session", "turn", "retry", "legacy", "image", "mixed", "malformed"])
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_remote_matches_replay_status_to_the_last_turn(receipt: str) -> None:
    peer = (
        _PEER_IO
        + """
case = sys.argv[1]
reply(hello, protocolVersion=hello["params"]["protocolVersion"], agentCapabilities={"loadSession":True})
load = read()
def emit(kind, content):
    chunk = {"sessionUpdate":kind+"_message_chunk", "content":content,
             "_meta":{"chrys":{"turnId":"current"}}}
    if case == "malformed" and content["type"] == "image":
        chunk["_meta"]["chrys"] = None
    send(method="session/update", params={"sessionId":"session","update":chunk})
if case not in ("image", "malformed"):
    emit("user", {"type":"text","text":"question"})
if case in ("image", "mixed", "malformed"):
    emit("user", {"type":"image","mimeType":"image/png","data":"aQ=="})
emit("agent", {"type":"text","text":"answer"})
if case == "retry":
    send(method="_chrys/turn_started", params={"sessionId":"session","turnId":"current","turnNumber":1,"isRetry":True})
tail = {"status":"failed","reason":"stale failure", "sessionId":"other" if case=="session" else "session",
        "turnId":"other" if case=="turn" else "current"}
reply(load, _meta={"chrys":{"lastTurn":tail}} if case!="legacy" else {})
reply(read())
"""
    )
    app = RemoteApp([sys.executable, "-u", "-c", peer, receipt], "/remote", "session")
    async with app.run_test():
        await wait_for(lambda: app._online, timeout=ENGINE_TURN_TIMEOUT)
        if receipt == "malformed":
            # As with missing metadata, don't invent a turn for an unattached image.
            assert not app.chat.query(UserMessage)
            assert app.chat.failed_turn_status() is None
        elif receipt in ("image", "mixed"):
            assert isinstance(app.chat.failed_turn_status(), ErrorMessage)
            assert [m.text for m in app.chat.query(UserMessage)] == [
                "[image/png]" if receipt == "image" else "question"
            ]
        else:
            assert app.chat.failed_turn_status() is None
        assert app.chat.query_one(AgentMessage).text == "answer"
        unknown = any("unknown" in str(m.content) for m in app.chat.query(SystemMessage))
        assert unknown == (receipt in ("session", "turn", "legacy", "malformed"))
