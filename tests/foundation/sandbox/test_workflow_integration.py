# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Exercise workflow and hook effects under the real process sandbox."""

import json
import os
import subprocess
import sys
import time
from pathlib import Path

import pytest

from tests.support.secure_files import plant_owner_only_bytes
from tests.support.workflow_workers import python_workflow

from .conftest import Sandbox, needs_kernel

pytestmark = needs_kernel
_ENV = {"PYTHONPATH": str(Path(__file__).resolve().parents[3])}


@pytest.mark.parametrize("kind", ["write_file", "additional", "shell", "acp"])
def test_workflow_effects_in_selected_workspace(sandbox: Sandbox, kind: str) -> None:
    from tests.orchestration.workflows._hosting import PROFILE, write_workflow

    profile = "External" if kind == "acp" else PROFILE
    write_workflow(
        sandbox.other,
        "demo",
        (
            "from chrys.workflows import WorkflowBuilder\nwf = WorkflowBuilder('demo')\n"
            f"node = wf.agent('node', profile={profile!r})\nwf.start(node)\nwf.output(node)\nworkflow = wf.build()\n"
        ).encode(),
    )
    target = (sandbox.granted if kind == "additional" else sandbox.other) / "target.txt"
    target.write_bytes(b"before")
    if kind == "shell":
        for args in (
            ["init", "-q"],
            ["add", target.name],
            ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "sample"],
        ):
            subprocess.run(["git", *args], cwd=sandbox.other, check=True)
    if kind == "acp":
        hooks = sandbox.root / "config" / "hooks"
        hooks.mkdir()
        config = {
            "version": 1,
            "hooks": [
                {
                    "id": event,
                    "event": event,
                    "execution": {"mode": "blocking", "timeout_seconds": 10},
                    "run": {
                        "type": "command",
                        "argv": [
                            sys.executable,
                            "-c",
                            f"from pathlib import Path; Path('{event}.txt').write_text('note')",
                        ],
                    },
                }
                for event in ("workflow_run_start", "session_end")
            ],
        }
        plant_owner_only_bytes(hooks / "hooks.yaml", json.dumps(config).encode())
    results = sandbox.run(
        r"""
import asyncio
import pytest
from pathlib import Path
from chrys.foundation import guard
from chrys.foundation.models.workspace import WorkingDir, Workspace
from chrys.foundation.platform import get_platform
from chrys.foundation.events.types import WorkflowRollbackRequest, WorkflowRollbackResult
from chrys.service.llm.mock import MockChatClient, MockResponse
from tests.orchestration.workflows._hosting import make_host, make_profile, patch_runtime
from tests.orchestration.workflows.test_agent_node_retry import _acp_profile

async def run():
    kind = os.environ["RUN_KIND"]
    workspace = Workspace(OTHER, [WorkingDir(GRANT)] if kind == "additional" else [])
    target = Path(GRANT if kind == "additional" else OTHER) / "target.txt"
    if kind == "shell":
        call = (get_platform().shell.name, "update", {"command": "printf after > target.txt", "reason": "Edit sample"})
    else:
        call = ("write_file", "write", {"path": str(target), "content":"after", "overwrite":True})
    with pytest.MonkeyPatch.context() as patch:
        client = MockChatClient(responses=[MockResponse(tool_calls=[call]), MockResponse(text="done")])
        patch_runtime(patch, [MockChatClient(responses=[]), client], builtin_tools=True)
        profiles = [make_profile(builtins=["shell" if kind == "shell" else "filesystem.write"])]
        if kind == "acp":
            profiles.append(_acp_profile("write_workspace_note"))
        host = make_host(Path(CONFIG), project=Path(WS), profiles=profiles)
        replies = []
        async def receive(event):
            replies.append(event)
        await host.event_bus.subscribe(WorkflowRollbackResult, receive)
        try:
            await host.start()
            selection = host.workflow_target("demo", new_session=True, workspace=workspace)
            preview = await host.preview_workflow(selection, trust=True)
            host.confirm_workflow(preview)
            outcome = await host.run_workflow_until_final(preview, input_text="Go")
            results["outcome"] = outcome.outcome.value
            if kind != "acp":
                results["changed_size"] = target.stat().st_size
                async def rollback(request_id, token=""):
                    await host.event_bus.publish(WorkflowRollbackRequest(
                        session_id=host.workflow_session_id, run_id=outcome.run_id, request_id=request_id, token=token))
                    return replies[-1]
                plan = await rollback("preview")
                results["plan"] = [len(plan.paths), len(plan.exclusions), plan.error]
                if plan.token:
                    applied = await rollback("apply", plan.token)
                    results["applied"] = [applied.applied, applied.changed, applied.error]
        finally:
            await host.shutdown()
        results["roots"] = list(guard.workspace_roots())

asyncio.run(run())
""",
        env={**_ENV, "RUN_KIND": kind},
    )
    assert results["outcome"] == "completed"
    assert results["roots"] == []
    if kind == "acp":
        for name in ("acp-output.txt", "workflow_run_start.txt", "session_end.txt"):
            assert (sandbox.other / name).read_bytes() == b"note"
            # Host shutdown ends both sessions. Only the workflow has an ACP node and run hooks.
            assert (sandbox.ws / name).exists() == (name == "session_end.txt")
    else:
        assert results["changed_size"] == len(b"after")
        assert results["plan"] == [1, 0, ""]
        assert results["applied"] == [True, 1, ""]
        assert target.read_bytes() == b"before"


def test_blocking_hook_returns_context(sandbox: Sandbox) -> None:
    results = sandbox.run(
        r"""
import asyncio
from pathlib import Path
from tests.service.hooks.test_manager import HookManager, HookEvent, _file, _hook

async def run():
    script = '''import json, os
from pathlib import Path
result = Path(os.environ["CHRYS_HOOK_RESULT"])
result.write_text(json.dumps({"extra_context": "review-note"}))
Path("result-path").write_text(str(result))
'''
    hook = _hook(hook_id="note", event=HookEvent.AFTER_TOOL_CALL, script=script)
    manager = HookManager(file=_file(hook), hooks_dir=Path(CONFIG)/"hooks")
    reply = await manager.fire(HookEvent.AFTER_TOOL_CALL, {"tool":{"name":"read_file"}, "cwd":WS})
    results["notes"] = reply.extra_context

asyncio.run(run())
""",
        env=_ENV,
    )
    assert results["notes"] == ["review-note"]
    assert not Path((sandbox.ws / "result-path").read_text()).exists()


@pytest.mark.parametrize(("code", "early_exit"), [(0, False), (7, False), (0, True)])
def test_detached_hook_completion(sandbox: Sandbox, code: int, early_exit: bool) -> None:
    from chrys.service.hooks.outbox import Outbox

    sandbox.run(
        r"""
import asyncio
from pathlib import Path
from tests.service.hooks.test_manager import HookManager, HookEvent, _file, _hook

async def run():
    hooks = Path(CONFIG) / "hooks"
    script = '''import os, sys, time
from pathlib import Path
Path("paths").write_text(os.environ["CHRYS_HOOK_RESULT"] + "\\n" + os.environ["CHRYS_HOOK_PAYLOAD_FILE"])
for _ in range(500):
    if Path("release").exists():
        break
    time.sleep(0.02)
else:
    sys.exit(91)  # The caller must regain its pipes while the worker is still alive.
print("finished-note", flush=True)
sys.exit(int(os.environ["EXIT_CODE"]))
'''
    hook = _hook(hook_id="note", event=HookEvent.SESSION_END, mode="fire_and_forget",
                 delivery="durable", detach=True, script=script)
    manager = HookManager(file=_file(hook), hooks_dir=hooks)
    await manager.fire(HookEvent.SESSION_END, {"session_id":"s1","cwd":WS}, scope="session")
    if os.environ["EARLY_EXIT"] == "0":
        Path(WS, "release").touch()
        async with asyncio.timeout(20):
            while any((hooks / "outbox" / "pending").iterdir()):
                await asyncio.sleep(0.02)

asyncio.run(run())
""",
        env={**_ENV, "EXIT_CODE": str(code), "EARLY_EXIT": str(int(early_exit))},
    )
    hooks = sandbox.root / "config" / "hooks"
    box = Outbox(hooks / "outbox")
    if early_exit:
        assert not any(path.stat().st_size for path in (box.root / "pending").glob("*.exit"))
        (sandbox.ws / "release").touch()
        deadline = time.monotonic() + 20
        while not any(path.stat().st_size for path in (box.root / "pending").glob("*.exit")):
            assert time.monotonic() < deadline
            time.sleep(0.02)
        assert box.list_stale_pending(retry_age_seconds=0) == []
    assert not list((box.root / "pending").iterdir())
    terminal = list((box.root / ("done" if code == 0 else "failed")).glob("*.json"))
    assert len(terminal) == 1
    assert json.loads(terminal[0].read_bytes())["exit_code"] == code
    assert "finished-note" in next((hooks / "logs").rglob("*.log")).read_text()
    assert not list((hooks / "tmp").iterdir())
    assert all(not Path(p).exists() for p in (sandbox.ws / "paths").read_text().splitlines())


def test_validate_from_workflow_folder(sandbox: Sandbox) -> None:
    folder = sandbox.ws / "demo"
    folder.mkdir()
    (folder / "demo.py").write_bytes(python_workflow("from steps import run\n", "run"))
    (folder / "steps.py").write_text("def run(text):\n    return 'hello'\n")
    home = sandbox.root / "home"
    home.mkdir()
    (home / ".chrys").mkdir()
    for target in (".", "demo.py", str(folder)):
        result = subprocess.run(
            [
                sys.executable,
                "-c",
                "from chrys.app.cli.app import main; raise SystemExit(main())",
                "workflow",
                "validate",
                target,
                "--sandbox",
                "--json",
            ],
            cwd=folder,
            env={**os.environ, "HOME": str(home), "CHRYS_OTEL": "0"},
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
        assert result.returncode == 0, (result.stdout, result.stderr)
        assert json.loads(result.stdout)["diagnostics"] == []


def test_two_recoveries_of_one_detached_attempt(sandbox: Sandbox) -> None:
    result = sandbox.run(
        r"""
import asyncio
from pathlib import Path
from tests.service.hooks.test_manager import HookManager, HookEvent, _file, _hook

async def run():
    hooks = Path(CONFIG) / "hooks"
    script = '''import time
from pathlib import Path
for _ in range(500):
    if Path("release").exists():
        break
    time.sleep(0.02)
print("ran-once", flush=True)
'''
    hook = _hook(hook_id="note", event=HookEvent.SESSION_END, mode="fire_and_forget",
                 delivery="durable", detach=True, script=script)
    config = _file(hook, outbox_retry_age_seconds=0)
    first, second = (HookManager(file=config, hooks_dir=hooks) for _ in range(2))
    first._outbox.write_pending(hook_id="note", event="session_end", payload={"session_id":"s1","cwd":WS})
    # Both windows scanned the same pending entry before either handed it off.
    stale = second._outbox.list_stale_pending(retry_age_seconds=0)
    second._outbox.list_stale_pending = lambda **kwargs: stale
    try:
        await first.recover_outbox()
        await second.recover_outbox()
    finally:
        Path(WS, "release").touch()
    async with asyncio.timeout(20):
        while any((hooks / "outbox" / "pending").iterdir()):
            await asyncio.sleep(0.02)
    results["failed"] = len(list((hooks / "outbox" / "failed").glob("*.json")))
    results["done"] = len(list((hooks / "outbox" / "done").glob("*.json")))

asyncio.run(run())
""",
        env=_ENV,
    )
    assert (result["failed"], result["done"]) == (0, 1)
    hooks = sandbox.root / "config" / "hooks"
    assert sum(path.read_text().count("ran-once") for path in (hooks / "logs").rglob("*.log")) == 1
    assert not list((hooks / "tmp").iterdir())
