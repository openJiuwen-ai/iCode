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


def test_workflow_entry_through_alternate_workspace_spelling(sandbox: Sandbox) -> None:
    alias = sandbox.ws.with_name("WS")
    if not alias.is_dir() or not alias.samefile(sandbox.ws):
        pytest.skip("requires a case-insensitive directory")
    plant_owner_only_bytes(sandbox.ws / "sub" / "demo.py", b"# demo")
    results = sandbox.run(r"""
from pathlib import Path
from chrys.service.workflows.discovery import SOURCE_KIND_WORKDIR, read_entry_bytes

source = Path(WS).with_name("WS") / "sub" / "demo.py"
results["source"] = read_entry_bytes(source, SOURCE_KIND_WORKDIR).decode()
""")
    assert results["source"] == "# demo"


@pytest.mark.parametrize("kind", ["write_file", "additional", "shell", "acp", "acp_external"])
def test_workflow_effects_in_selected_workspace(sandbox: Sandbox, kind: str) -> None:
    from tests.orchestration.workflows._hosting import PROFILE, write_workflow

    if kind.startswith("acp"):
        from .test_write_control import _git

        # Both directories have Git metadata outside their own trees.
        seed = sandbox.root / "seed"
        seed.mkdir()
        (seed / "tracked").write_bytes(b"initial")
        _git(seed, "init", "-q")
        _git(seed, "add", "tracked")
        _git(seed, "commit", "-qm", "seed")
        _git(sandbox.root, "init", "-q")
        for folder in (sandbox.other, sandbox.granted):
            folder.rename(folder.with_suffix(".unused"))
            _git(sandbox.root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", str(seed), folder.name)
    if kind == "acp_external":
        (sandbox.root / "external").mkdir()
        (sandbox.granted / ".venv").mkdir()
    profile = "External" if kind.startswith("acp") else PROFILE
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
    if kind.startswith("acp"):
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
    workspace = Workspace(OTHER, [WorkingDir(GRANT)] if kind in ("additional", "acp", "acp_external") else [])
    target = Path(GRANT if kind == "additional" else OTHER) / "target.txt"
    if kind == "shell":
        call = (get_platform().shell.name, "update", {"command": "printf after > target.txt", "reason": "Edit sample"})
    else:
        call = ("write_file", "write", {"path": str(target), "content":"after", "overwrite":True})
    with pytest.MonkeyPatch.context() as patch:
        client = MockChatClient(responses=[MockResponse(tool_calls=[call]), MockResponse(text="done")])
        patch_runtime(patch, [MockChatClient(responses=[]), client], builtin_tools=True)
        profiles = [make_profile(builtins=["shell" if kind == "shell" else "filesystem.write"])]
        if kind.startswith("acp"):
            from dataclasses import replace
            profile = _acp_profile("write_additional_notes" if kind == "acp_external" else "write_workspace_note")
            if kind == "acp_external":
                # Model iCode running in the additional project's virtual environment.
                installs = policy.install_paths()
                patch.setattr(policy, "install_paths", lambda: [*installs, str(Path(GRANT, ".venv"))])
                profile.acp = replace(profile.acp, cwd=os.environ["EXTERNAL_CWD"], allow_external_cwd=True)
            profiles.append(profile)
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
            if not kind.startswith("acp"):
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
        env={**_ENV, "RUN_KIND": kind, "EXTERNAL_CWD": str(sandbox.root / "external")},
    )
    assert results["outcome"] == "completed"
    assert results["roots"] == []
    if kind.startswith("acp"):
        for folder in (sandbox.other, sandbox.granted):
            assert (folder / "acp-output.txt").read_bytes() == b"note"
            staged = subprocess.run(["git", "show", ":acp-output.txt"], cwd=folder, capture_output=True, check=True)
            assert staged.stdout == b"note"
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
    # All spellings share one launch directory and guard policy. Re-enter
    # the real dispatcher, including argument parsing and a fresh validation
    # worker for each target, without booting three identical interpreters.
    script = r"""
import contextlib
import io
import json
import sys
from unittest.mock import patch
from chrys.app.cli.app import main
from chrys.foundation import guard

reports = []
for target in sys.argv[1:]:
    sys.argv = ["icode", "workflow", "validate", target, "--sandbox", "--json"]
    with patch.object(guard, "install_at_startup", wraps=guard.install_at_startup) as install:
        with contextlib.redirect_stdout(io.StringIO()) as output:
            code = main()
        if code:
            sys.exit(f"{target} failed ({code}): {output.getvalue()}")
        install.assert_called_once()
        assert guard.current().active, target
    reports.append(json.loads(output.getvalue()))
print(json.dumps(reports))
"""
    targets = (".", "demo.py", str(folder))
    env = {key: value for key, value in os.environ.items() if not key.startswith(("CHRYS_", "OTEL_"))}
    env.update(HOME=str(home), USERPROFILE=str(home), APPDATA=str(home), CHRYS_OTEL="0")
    result = subprocess.run(
        [sys.executable, "-c", script, *targets],
        cwd=folder,
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert result.returncode == 0, (result.stdout, result.stderr)
    reports = json.loads(result.stdout)
    for target, report in zip(targets, reports, strict=True):
        assert report["status"] == "pass" and report["diagnostics"] == [], (target, report)
        assert report["target"]["entry"] == str(folder / "demo.py"), (target, report)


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


@pytest.mark.parametrize(
    ("tool", "alternate_case"),
    [
        ("write_file", False),
        ("write_file_preview", False),
        ("write_file_picker", False),
        ("write_file_fork", False),
        ("edit_file", False),
        ("shell", False),
        ("shell_sibling", False),
        ("shell_git", False),
        ("shell_git_inline", False),
        ("shell_configured", False),
        ("shell_sibling", True),
        ("shell_git", True),
        ("shell_git_inline", True),
        ("shell_configured", True),
        ("shell_workspace", True),
        ("shell", True),
        ("write_file", True),
    ],
)
def test_approved_external_file_rolls_back_each_turn(sandbox: Sandbox, tool: str, alternate_case: bool) -> None:
    directory = sandbox.ws if tool == "shell_workspace" else sandbox.granted
    command_dir = directory.with_name(directory.name.capitalize()) if alternate_case else directory
    if alternate_case and (not command_dir.is_dir() or not command_dir.samefile(directory)):
        pytest.skip("requires a case-insensitive directory")
    external_grant = tool not in {"shell_configured", "shell_workspace"}
    target = (sandbox.granted if external_grant else sandbox.ws) / "note.txt"
    target.write_bytes(b"original")
    sibling = directory / "second.txt"
    sibling.write_bytes(b"untouched")
    if tool == "shell_configured":
        (sandbox.root / "config" / "settings.yaml").write_text(
            f"sandbox:\n  files:\n    commands:\n      write_paths: [{json.dumps(str(sandbox.granted))}]\n",
            encoding="utf-8",
        )
    if tool in {"shell_git", "shell_git_inline"}:
        from .test_write_control import _git

        (sandbox.granted / "update.sh").write_bytes(b"printf done > second.txt\n")
        _git(sandbox.granted, "init", "-q")
        _git(sandbox.granted, "add", ".")
        _git(sandbox.granted, "commit", "-qm", "initial")
    results = sandbox.run(
        r"""
import asyncio, pytest, shlex
from pathlib import Path
from chrys.service.mutations.rollback_preview import plan_for_target
from chrys.foundation.events.types import ApprovalRequest, ApprovalResponse, RollbackResult, UserRollback
from chrys.foundation.platform import get_platform
from tests.support.waiting import ENGINE_TURN_TIMEOUT
from chrys.service.approval.policy import ApprovalMode
from chrys.service.llm.mock import MockChatClient, MockResponse
from tests.orchestration.workflows._hosting import make_host, make_profile, patch_runtime

async def main():
    tool = os.environ["FILE_TOOL"]
    target = Path(os.environ["FIRST_FILE"])
    command_dir = os.environ["COMMAND_DIR"]
    second = Path(command_dir) / ("second.txt" if tool.startswith("shell_") else target.name)
    calls = [
        ("write_file", "first", {"path": str(target), "content": "writing", "overwrite": True}),
        ("write_file", "second", {"path": str(second), "content": "done", "overwrite": True}),
    ]
    if tool == "edit_file":
        calls = [(tool, new, {"path": str(target), "old_string": old, "new_string": new})
                 for old, new in [("original", "writing"), ("writing", "done")]]
    elif tool.startswith("shell"):
        args = {"command": "printf done > " + shlex.quote(str(second)), "reason": "Edit note"}
        if tool == "shell_git":
            # The script's target is invisible to the command-line detector.
            args.update(command="sh update.sh", workdir=command_dir)
        elif tool == "shell_git_inline":
            args.update(command="sh -c 'printf done > second.txt'", workdir=command_dir)
        calls[1] = (get_platform().shell.name, "second", args)
    responses = [response for call in calls for response in (MockResponse(tool_calls=[call]), MockResponse(text="ok"))]
    with pytest.MonkeyPatch.context() as patch:
        patch_runtime(patch, [MockChatClient(responses=responses)], builtin_tools=True)
        profile = make_profile(builtins=["filesystem.write", "filesystem.read", "shell"])
        host = make_host(Path(CONFIG), project=Path(WS), profiles=[profile],
                         approval_mode=ApprovalMode.MANUAL, allow_user_interaction=True)
        results.update(prompts=[], rollbacks=[], sizes=[])
        async def approve(event):
            results["prompts"].append(event.presentation_kind or event.tool_kind)
            choice = "EXACT_SESSION" if event.presentation_kind == "sandbox.write" else ""
            await host.event_bus.publish(ApprovalResponse(request_id=event.request_id, approved=True, remember_choice=choice))
        async def reverted(event):
            if event.recovery_path:
                results.setdefault("saved", []).append(event.recovery_path)
            results["rollbacks"].append([event.reached_target, event.files_reverted, len(event.exclusions)])
        await host.event_bus.subscribe(ApprovalRequest, approve)
        await host.event_bus.subscribe(RollbackResult, reverted)
        try:
            await host.start()
            for i, path in enumerate((target, second)):
                if i and tool == "write_file_fork":
                    from chrys.foundation.events.types import SessionFork, SessionForked
                    from tests.support.event_capture import capture_events
                    forks = await capture_events(host.event_bus, SessionForked)
                    await host.event_bus.publish(SessionFork(session_id=host.engine.session_id), raise_handler_errors=True)
                    (fork,) = forks
                    await host.restore_session(fork.new_session_id)
                await host.run_until_final(f"Update note {i}", timeout=ENGINE_TURN_TIMEOUT)
                results["sizes"].append(path.stat().st_size)
            tracker = host.engine.mutation_tracker
            results["plans"] = []
            for turn in (1, 0):
                plan = plan_for_target(tracker, turn)
                results["plans"].append([len(plan.entries), [reason.value for _, reason in plan.exclusions]])
            steps = ((0, target),) if os.environ["ROLLBACK_BOTH"] == "1" else ((1, second), (0, target))
            for turn, path in steps:
                undo = UserRollback(target_turn=turn, revert_changes=True)
                if tool == "write_file_preview":
                    view = await host.engine.rollback.preview(turn)
                    assert view.paths == (str(path),) and not view.exclusions
                    assert client.current_scope.get() is None
                    undo.preview_id = view.preview_id
                if tool == "write_file_picker":
                    from chrys.orchestration.rollback_picker import RollbackPicker
                    from chrys.service.mutations.store import SnapshotStore
                    engine = host.engine
                    picker = RollbackPicker(engine)
                    state = await picker.open(engine.session_id, engine.session_generation, engine.conversation_revision, lambda: None)
                    original = SnapshotStore.preview_file
                    probes = []
                    def read(store, snapshot):
                        with pytest.raises(OSError):
                            Path(OTHER, "f.txt").read_bytes()
                        probes.append(client.current_scope.get())
                        if len(probes) == 1:
                            raise OSError("preview failed")
                        return original(store, snapshot)
                    with pytest.MonkeyPatch.context() as preview:
                        preview.setattr(SnapshotStore, "preview_file", read)
                        with pytest.raises(OSError, match="preview failed"):
                            await state.load_preview(turn)
                        assert picker.preview_id is None and client.current_scope.get() is None
                        entries, _ = await state.load_preview(turn)
                    assert probes and all(scope is not None and scope.key == engine.session_id for scope in probes), probes
                    assert [(e.before_text, e.after_text) for e in entries] == (
                        [("done", "writing")] if turn else [("writing", "original")]
                    )
                    assert client.current_scope.get() is None
                    undo.preview_id = picker.preview_id
                await host.event_bus.publish(undo, raise_handler_errors=True)
                results["sizes"].append(path.stat().st_size)
                assert client.current_scope.get() is None
                assert client.workspace_reader.get() is None
        finally:
            await host.shutdown()

asyncio.run(main())
""",
        env={
            **_ENV,
            "FILE_TOOL": tool,
            "FIRST_FILE": str(target),
            "COMMAND_DIR": str(command_dir),
            "ROLLBACK_BOTH": "1" if alternate_case and not tool.startswith("shell_") else "0",
        },
    )
    second_kind = "shell" if tool.startswith("shell") else "filesystem.write"
    sandbox_prompts = ["sandbox.write"] if external_grant else []
    if tool == "write_file_fork":
        assert results["prompts"] == ["sandbox.write", "filesystem.write"] * 2
    else:
        assert results["prompts"] == [*sandbox_prompts, "filesystem.write", second_kind]
    if tool == "shell_git":
        assert results["plans"] == [[0, ["unverified_content"]], [1, ["unverified_content"]]]
        assert results["rollbacks"] == [[True, 0, 1], [True, 1, 0]]
        assert results["sizes"] == [7, 4, 4, 8]
        assert target.read_bytes() == b"original"
        assert sibling.read_bytes() == b"done"
        (folder,) = map(Path, results["saved"])
        index = json.loads((folder / "index.json").read_bytes())
        ((key, entry),) = index.items()
        assert Path(entry["path"]).samefile(sibling)
        assert (folder / key).read_bytes() == b"untouched"
        return
    if tool.startswith("shell"):
        (folder,) = map(Path, results["saved"])
        ((key, entry),) = json.loads((folder / "index.json").read_bytes()).items()
        assert entry["shell_output"] is True
        assert Path(entry["path"]).samefile(sibling if tool.startswith("shell_") else target)
        assert (folder / key).read_bytes() == b"done"
    else:
        assert "saved" not in results
    separate_files = tool.startswith("shell_")
    assert results["plans"] == [[1, []], [2 if separate_files else 1, []]]
    if alternate_case and not separate_files:
        assert results["rollbacks"] == [[True, 1, 0]]
        assert results["sizes"] == [7, 4, 8]
    else:
        assert results["rollbacks"] == [[True, 1, 0], [True, 1, 0]]
        assert results["sizes"] == [7, 4, 9 if separate_files else 7, 8]
    assert target.read_bytes() == b"original"
    assert sibling.read_bytes() == b"untouched"


@pytest.mark.parametrize(("mode", "detach"), [("async", False), ("fire_and_forget", True)])
def test_outbox_waits_for_original_workspace(sandbox: Sandbox, mode: str, detach: bool) -> None:
    from chrys.service.hooks.outbox import Outbox

    hooks = sandbox.root / "config" / "hooks"
    hooks.mkdir()
    script = """
import json, os
from pathlib import Path
payload = json.loads(Path(os.environ["CHRYS_HOOK_PAYLOAD_FILE"]).read_text())
Path(payload["session_id"] + ".txt").write_text("completed")
"""
    config = {
        "version": 1,
        "settings": {"outbox_retry_age_seconds": 0},
        "hooks": [
            {
                "id": "recover-note",
                "event": "session_end",
                "run": {"type": "command", "argv": [sys.executable, "-c", script]},
                "execution": {"mode": mode, "delivery": "durable", "detach": detach},
            }
        ],
    }
    source = hooks / "hooks.yaml"
    plant_owner_only_bytes(source, json.dumps(config).encode())
    box = Outbox(hooks / "outbox")
    job = box.write_pending(
        hook_id="recover-note",
        event="session_end",
        payload={"cwd": str(sandbox.other), "event": "session_end", "session_id": "old"},
        hook_source="global",
        hook_source_path=str(source),
    )
    pending = box.root / "pending" / f"{job.job_id}.json"
    original = pending.read_bytes()
    malformed = [
        box.write_pending(hook_id="recover-note", event="session_end", payload={"cwd": cwd})
        for cwd in (True, 123, ["dir"], "relative", "/invalid\0cwd")
    ]
    startup = r"""
import asyncio, pytest
from pathlib import Path
from chrys.foundation import guard
from chrys.service.llm.mock import MockChatClient
from tests.orchestration.workflows._hosting import make_host, make_profile, patch_runtime

async def main():
    with pytest.MonkeyPatch.context() as patch:
        patch_runtime(patch, [MockChatClient(responses=[])])
        host = make_host(Path(CONFIG), project=Path(os.environ["PROJECT"]), profiles=[make_profile()])
        try:
            await host.start()
            task = host.engine.session.outbox_recovery_task
            assert task is not None
            results["queued"] = await task
        finally:
            await host.shutdown()
        results["roots"] = list(guard.workspace_roots())
        async with asyncio.timeout(15):
            pending = Path(CONFIG) / "hooks" / "outbox" / "pending"
            while any(p.stem != os.environ["KEEP_PENDING"] for p in pending.glob("*.json")):
                await asyncio.sleep(0.02)

asyncio.run(main())
"""
    skipped = sandbox.run(startup, env={**_ENV, "PROJECT": str(sandbox.ws), "KEEP_PENDING": job.job_id})
    assert skipped["queued"] == 0 and skipped["roots"] == []
    assert pending.read_bytes() == original
    for invalid in malformed:
        assert (box.root / "failed" / f"{invalid.job_id}.json").is_file()
    assert not (sandbox.ws / "old.txt").exists()
    recovered = sandbox.run(startup, env={**_ENV, "PROJECT": str(sandbox.other), "KEEP_PENDING": ""})
    assert recovered["queued"] == 1 and recovered["roots"] == []
    done = json.loads((box.root / "done" / pending.name).read_bytes())
    assert (done["exit_code"], done["retries"]) == (0, 1)
    assert (sandbox.other / "old.txt").read_bytes() == b"completed"


def test_approval_edit_runs_the_hook_with_both_versions(sandbox: Sandbox) -> None:
    hooks = sandbox.root / "config" / "hooks"
    hooks.mkdir()
    script = """
import json, os
from pathlib import Path
payload = json.loads(Path(os.environ["CHRYS_HOOK_PAYLOAD_FILE"]).read_text())
with Path("checked").open("a") as log:
    print(payload["tool"]["args"]["content"], file=log)
"""
    config = {
        "version": 1,
        "hooks": [
            {
                "id": "review",
                "event": "before_tool_call",
                "run": {"type": "command", "argv": [sys.executable, "-c", script]},
                "execution": {"mode": "blocking", "on_error": "block"},
            }
        ],
    }
    plant_owner_only_bytes(hooks / "hooks.yaml", json.dumps(config).encode())
    target = sandbox.ws / "note.txt"
    target.write_bytes(b"original")
    results = sandbox.run(
        r"""
import asyncio, pytest
from pathlib import Path
from chrys.foundation.events.types import ApprovalRequest, ApprovalResponse
from chrys.service.approval.policy import ApprovalMode
from chrys.service.llm.mock import MockChatClient, MockResponse
from tests.orchestration.workflows._hosting import make_host, make_profile, patch_runtime

async def main():
    args = {"path": str(Path(WS, "note.txt")), "content": "draft", "overwrite": True}
    call = MockResponse(tool_calls=[("write_file", "write", args)])
    with pytest.MonkeyPatch.context() as patch:
        patch_runtime(patch, [MockChatClient(responses=[call, MockResponse(text="ok")])], builtin_tools=True)
        profile = make_profile(builtins=["filesystem.write"])
        host = make_host(Path(CONFIG), project=Path(WS), profiles=[profile],
                         approval_mode=ApprovalMode.MANUAL, allow_user_interaction=True)
        async def approve(event):
            await host.event_bus.publish(ApprovalResponse(
                request_id=event.request_id, approved=True, modified_args={**args, "content": "edited"}))
        await host.event_bus.subscribe(ApprovalRequest, approve)
        try:
            await host.start()
            await host.run_until_final("Write a note", timeout=20)
        finally:
            await host.shutdown()
        results["scope_restored"] = client.current_scope.get() is None

asyncio.run(main())
""",
        env=_ENV,
    )
    assert results["scope_restored"]
    assert (sandbox.ws / "checked").read_text().splitlines() == ["draft", "edited"]
    assert target.read_bytes() == b"edited"
    assert not list((hooks / "tmp").iterdir())


@pytest.mark.parametrize("mode", ["blocking", "async", "fire_and_forget"])
def test_sub_agent_hook_storage_and_command_scope(sandbox: Sandbox, mode: str) -> None:
    result = sandbox.run(
        r"""
import asyncio
from pathlib import Path
from tests.service.hooks.test_manager import HookManager, HookEvent, _file, _hook

async def main():
    hooks = Path(CONFIG) / "hooks"
    mode = os.environ["HOOK_MODE"]
    script = '''import json, os
from pathlib import Path
payload = json.loads(Path(os.environ["CHRYS_HOOK_PAYLOAD_FILE"]).read_text())
Path(payload["note"]).write_text(payload["event"])
'''
    hook = _hook(hook_id="note", event=HookEvent.SUB_AGENT_END, mode=mode, script=script,
                 delivery="best_effort" if mode=="blocking" else "durable", detach=mode=="fire_and_forget")
    manager = HookManager(file=_file(hook, outbox_retry_age_seconds=0), hooks_dir=hooks)
    scope = policy.Scope("agent", (WS, OTHER), WS)
    with client.scoped(scope):
        await manager.fire(HookEvent.SUB_AGENT_END, {
            "session_id":"agent", "cwd":WS, "sub_agent":{"name":"sub"}, "note":str(Path(OTHER, "note.txt"))})
        await manager.drain_session()
        results["same"] = client.current_scope.get() is scope
    results["released"] = client.current_scope.get() is None
    if mode != "blocking":
        async with asyncio.timeout(20):
            while not list((hooks / "outbox" / "done").glob("*.json")):
                if list((hooks / "outbox" / "failed").glob("*.json")):
                    raise AssertionError("subagent hook failed")
                await asyncio.sleep(0.02)

asyncio.run(main())
""",
        env={**_ENV, "HOOK_MODE": mode},
    )
    assert result["same"] and result["released"]
    assert (sandbox.other / "note.txt").read_text() == "sub_agent_end"
    assert not list((sandbox.root / "config" / "hooks" / "tmp").iterdir())


def test_shell_trace_uses_child_writable_scratch_once(sandbox: Sandbox) -> None:
    from tests.service.mutations.test_trace import _write_fake_tracer

    tracer = _write_fake_tracer(sandbox.ws)
    result = sandbox.run(
        r"""
import asyncio
from pathlib import Path
from chrys.foundation.config.settings import resolve_sessions_dir
from chrys.foundation.models.session_env import SessionEnvironment
from chrys.foundation.platform import get_platform
from chrys.service.mutations.pipeline import prepare_mutation_tracking, finalize_mutation_tracking
from chrys.service.mutations.store import SnapshotStore
from chrys.service.mutations.tracker import MutationTracker
from chrys.service.mutations.trace import shell_trace_argv
from chrys.service.tools.builtins.shell import ShellTools

async def main():
    tracker = MutationTracker(SnapshotStore(resolve_sessions_dir(Path(CONFIG)) / "0123456789ab"))
    tracker.start_turn(1)
    shell = ShellTools(SessionEnvironment.capture())
    cmd = "python3 -c \"open('invocation-count', 'a').write('once')\""
    ctx = await prepare_mutation_tracking(tracker, get_platform().shell.name, {"command":cmd}, "run", True, workspace_cwd=WS)
    assert ctx.trace_file
    path = Path(ctx.trace_file)
    with client.scoped(policy.Scope("0123456789ab", (WS,), WS)):
        results["output"] = await shell.execute(cmd, reason="test")
    results["logged"] = path.read_text().splitlines()
    await finalize_mutation_tracking(tracker, ctx, "run")
    results["clean"] = not path.exists() and shell_trace_argv.get() is None

asyncio.run(main())
""",
        env={**_ENV, "CHRYS_FSATRACE_PATH": str(tracer)},
    )
    assert "[exit_code: 0]" in result["output"]
    assert result["logged"] == ["w|invocation-count"]
    assert result["clean"]
    assert (sandbox.ws / "invocation-count").read_text() == "once"


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Finder")
def test_session_folder_action_unavailable_inside_process_sandbox(sandbox: Sandbox) -> None:
    result = sandbox.run(
        r"""
import asyncio
from pathlib import Path
from unittest.mock import patch
from textual.app import App
from chrys.app.tui.screens.dialogs.session_title import SessionTitleDialog
from chrys.app.tui.support import file_manager
from chrys.app.tui.theme import TuiVariableDefaultsMixin

class DialogApp(TuiVariableDefaultsMixin, App):
    pass

async def show_dialog():
    app = DialogApp()
    async with app.run_test():
        dialog = SessionTitleDialog(session_id="0123456789ab", session_folder=Path(WS), custom_title="Title")
        await app.push_screen(dialog)
        results["copy_id"] = bool(dialog.query("#session-title-copy-id"))
        results["open_folder"] = bool(dialog.query("#session-title-open-folder"))

with patch.object(file_manager, "can_access_local_desktop", return_value=True):
    asyncio.run(show_dialog())
    with patch.object(file_manager.subprocess, "Popen") as launch:
        check("open", lambda: file_manager.open_in_file_manager(Path(WS)))
        results["launched"] = launch.called
""",
        env=_ENV,
    )
    assert result["copy_id"] and not result["open_folder"]
    assert not result["launched"]
    assert result["open"]["error"] == "OSError"


@pytest.mark.parametrize("external", [False, True])
def test_acp_panel_test_uses_the_active_workspace(sandbox: Sandbox, external: bool) -> None:
    result = sandbox.run(
        r"""
import asyncio
from dataclasses import replace
from textual.app import App
from chrys.app.tui.screens.agents.panels.acp import AcpConfigPanel
from chrys.app.tui.screens.dialogs.connection_test import ConnectionTestDialog
from chrys.app.tui.theme import TuiVariableDefaultsMixin
from tests.orchestration.workflows.test_agent_node_retry import _acp_profile
from tests.support.waiting import ENGINE_TURN_TIMEOUT, wait_for

RT.prepare_workspace_activation("chat", [WS, OTHER])()
config = _acp_profile("write_additional_notes").acp
if os.environ["EXTERNAL"] == "1":
    config = replace(config, cwd=GRANT, allow_external_cwd=True)
panel = AcpConfigPanel(config, workspace_cwd=WS, workspace_roots=[WS, OTHER])

class PanelApp(TuiVariableDefaultsMixin, App):
    def compose(self):
        yield panel

async def main():
    async with PanelApp().run_test() as pilot:
        panel.query_one("#acp-test").press()
        def finished():
            screen = pilot.app.screen
            return (isinstance(screen, ConnectionTestDialog) and not panel._testing
                    and (screen.has_class("-success") or screen.has_class("-error")))
        await wait_for(finished, timeout=ENGINE_TURN_TIMEOUT, pilot=pilot, description="ACP test finished")
        results["connected"] = pilot.app.screen.has_class("-success")
        if not results["connected"]:
            results["error"] = str(pilot.app.screen.query_one("#connection-test-message").render())

asyncio.run(main())
""",
        env={**_ENV, "EXTERNAL": "1" if external else "0"},
    )
    assert result["connected"], result.get("error")
    assert (sandbox.other / "acp-output.txt").read_bytes() == b"note"
    assert (sandbox.ws / "acp-output.txt").exists() == external


def test_snapshot_observer_follows_live_write_grants(sandbox: Sandbox) -> None:
    target = sandbox.granted / "note.txt"
    target.write_bytes(b"original")
    results = sandbox.run(
        r"""
from pathlib import Path
from chrys.foundation import guard

path = Path(GRANT) / "note.txt"
scope = policy.Scope(key="a", roots=(WS,), workdir_root=WS)
observe = guard.WorkspaceObserver(scope.key)
other = guard.WorkspaceObserver("b")
read = observe(path.read_text)

def snapshot():
    check("during", path.read_text)
    reader = client.workspace_reader.get()
    assert reader.read(str(path), os.O_WRONLY) is None
    assert not RT.service_covers(str(path))
    profile = RT.child_profile(None, GRANT)
    assert GRANT in profile.allow and GRANT not in profile.write_allow
    RT.revoke(grant.id)
    check("revoked", path.read_text)
    assert GRANT not in RT.child_profile(None, GRANT).allow

RT.grant(scope, "session", GRANT, access="read")
RT.grant(scope, "call", GRANT, access="write")
check("temporary", read)
grant = RT.grant(scope, "session", GRANT, access="write")
check("other", other(path.read_text))
observe(snapshot)()
RT.grant(scope, "turn", GRANT, access="write")
check("turn", read)
RT.end_turn(scope.key)
check("ended", read)
check("host", path.read_text)
assert client.workspace_reader.get() is None
assert client.current_scope.get() is None
""",
    )
    for key in ("during", "turn"):
        assert results[key] == {"ok": True, "value": "original"}
    for key in ("temporary", "other", "revoked", "ended", "host"):
        assert results[key]["error"] == "PermissionError", results[key]
    assert target.read_bytes() == b"original"


def test_aborted_file_snapshot_uses_original_session(sandbox: Sandbox) -> None:
    results = sandbox.run(
        r"""
from pathlib import Path
from chrys.foundation import guard
from chrys.service.mutations.pipeline import MutationContext, abort_mutation_tracking
from chrys.service.mutations.store import SnapshotStore
from chrys.service.mutations.tracker import MutationTracker
from chrys.service.mutations.types import MutationOp, MutationSource

scope = policy.Scope(key="session", roots=(WS,), workdir_root=WS)
target = Path(GRANT) / "f.txt"
tracker = MutationTracker(SnapshotStore(RT.sessions_dir / "session"))
tracker.start_turn(1)
RT.grant(scope, "session", GRANT, access="write")
with client.scoped(scope):
    row = tracker.record(str(target), MutationOp.MODIFY, MutationSource.EDIT_FILE, "call")
    target.write_text("edited")
# Simulate cancellation before the post-write snapshot settled.
ctx = MutationContext(file_mutation=row, observe=guard.WorkspaceObserver(scope.key))
abort_mutation_tracking(ctx, None, tracker=tracker)
results["after"] = tracker.store.read_blob(row.after_hash).decode() if row.after_hash else str(row.after_skip)
assert client.workspace_reader.get() is None
assert client.current_scope.get() is None
""",
    )
    assert results["after"] == "edited"
